/**
 * bytecode:backfill: analyze the runtime code of every indexed contract that has not been checked yet.
 *
 *  1. Codes analyzed by an older analyzer version are re-analyzed from their stored blobs (no RPC), and the features
 *     of the addresses running them refreshed.
 *  2. Per chain, every fetched contract (status other than 'queued') without a bytecode_addresses row (all of them with
 *     `force`) is fetched with eth_getCode through the shared, paced RPC pool, in batches of 100 at one block. The
 *     sha256 of what comes back is checked against contracts.code_hash: equal is 'ok'; different is 'mismatch' (also
 *     when the index recorded no code at all, which happens when its own code fetch failed); empty is 'nocode'
 *     (self-destructed; before EIP-6780 a contract could also be redeployed with other code). Items a provider drops
 *     under its rate limit are asked again a few times. The code is analyzed once per distinct hash. Each batch
 *     commits on its own, so a cancelled or crashed run resumes where it stopped (rows with status 'error' are
 *     retried).
 *  3. Codes with no compiler in their metadata and no verified twin get a compiler inferred from the most similar
 *     code that has one (Jaccard >= 0.9), for the bytecodeCompiler condition; again when newer reference code was
 *     indexed since (store.ts inferenceDue), so an unverified copy analyzed before its verified original gets it.
 *
 * One backfill runs at a time per database: a lease in kv (owner, expiry; refreshed after every batch) is taken by
 * the job and by the CLI alike, so a CLI run next to a server job, or two servers on one file, never fetch the same
 * addresses twice. A run that finds the lease held stops at once and says by whom (`skipped`).
 */
import crypto from 'node:crypto';
import { getChain, isChainId } from '../../chains.ts';
import { errText, redact } from '../../config.ts';
import { submitJob, waitForJob } from '../../core/jobs.ts';
import { kvGet, kvSet, now, stmt, tx } from '../../db/db.ts';
import { rpc } from '../../sources/rpc.ts';
import { mapLimit, sleep } from '../../util/async.ts';
import { ANALYZER_VERSION, analyzeBytes } from './analyze.ts';
import { hexToBytes } from './evm.ts';
import {
  SETTLED_SQL,
  chainsWithData,
  codeBytes,
  codeHashOf,
  ensureCode,
  getCodeById,
  inferCompiler,
  linkAddress,
  referenceAt,
  storeAnalysis,
  verifiedCompiler,
  writeFeatures,
  type CodeRow,
} from './store.ts';

export type BackfillParams = { chainId?: number; limit?: number; force?: boolean };
export type BackfillCtx = { log: (m: string) => void; progress: (done: number, total?: number, note?: string) => void; signal: AbortSignal };
export type ChainSummary = {
  chainId: number;
  todo: number;
  checked: number;
  ok: number;
  mismatch: number;
  nocode: number;
  errors: number;
  newCodes: number;
  rpcCalls: number;
  /** Items asked again after the provider dropped them (rate limits). */
  retried: number;
  /** Indexed with a code hash, no code now (self-destructed). Counted in nocode too. */
  destroyed: number;
  /** Indexed without code (the index's code fetch failed), but there is code: analyzed, status 'mismatch'. */
  foundCode: number;
  batches: number;
  block: number | null;
  /**
   * Set when the chain could not be worked on this run, and why (its head block could not be read: its RPC is down or
   * throttled; or the chain is indexed but not in the chain registry, so there is no RPC to ask). Counted as one error;
   * its contracts stay pending, and the run goes on with the other chains.
   */
  error?: string;
};
export type BackfillSummary = {
  reanalyzed: number;
  chains: ChainSummary[];
  inferred: number;
  inferChecked: number;
  aborted: boolean;
  ms: number;
  /** Set when another backfill held the lease: nothing was done. */
  skipped?: string;
  /**
   * Indexed contracts still not checked after this run, on every chain (totalPending: what the next runs have to do).
   * The ops feature's background-work convention (docs/features/ops.md): the doctor warns while it is above 0, and a
   * dataset export records it, since the code:* features of those contracts are not written until then. Not the
   * bytecode feature's "not analyzed" count (analysisCoverage().unanalyzed: code never analyzed): a clone whose code is
   * analyzed already is still to check here until its own address is.
   */
  remaining: number;
  /** What `remaining` means for readers of the index (shown next to it by the doctor and an export). */
  remainingNote: string;
};

/**
 * BackfillSummary.remainingNote: what `remaining` counts, in the words analysisCoverage().pending is documented with
 * ("not checked yet"), never "not analyzed", which is the other count (code never analyzed).
 */
export const REMAINING_NOTE = 'indexed contracts not checked yet: their code:* features are not written yet';

/* ------------------------------------------------------------------ the lease: one backfill at a time per database */

export const LEASE_KEY = 'bytecode:backfill-lease';
/** Seconds a lease lasts without a refresh (a run refreshes it after every batch; a crashed run's lease expires). */
export const LEASE_SEC = 120;
export type Lease = { owner: string; via: string; pid: number; startedAt: number; expires: number };

/** Take the lease (BEGIN IMMEDIATE: atomic across processes). Returns the holder when someone else has it. */
export function acquireLease(owner: string, via: string): { ok: true } | { ok: false; holder: Lease } {
  return tx(() => {
    const cur = kvGet<Lease>(LEASE_KEY);
    const t = now();
    if (cur && cur.owner !== owner && cur.expires > t) return { ok: false as const, holder: cur };
    kvSet(LEASE_KEY, { owner, via, pid: process.pid, startedAt: cur?.owner === owner ? cur.startedAt : t, expires: t + LEASE_SEC } satisfies Lease);
    return { ok: true as const };
  });
}

/** Extend our lease. False when it is not ours any more (it expired and another run took it): stop. */
export function refreshLease(owner: string): boolean {
  return tx(() => {
    const cur = kvGet<Lease>(LEASE_KEY);
    if (!cur || cur.owner !== owner) return false;
    kvSet(LEASE_KEY, { ...cur, expires: now() + LEASE_SEC });
    return true;
  });
}

export function releaseLease(owner: string): void {
  tx(() => {
    if (kvGet<Lease>(LEASE_KEY)?.owner === owner) stmt('DELETE FROM kv WHERE k = ?').run(LEASE_KEY);
  });
}

/** The lease holder in words, for "already running" messages. */
export const leaseText = (l: Lease): string =>
  `${l.via} (pid ${l.pid}), running since ${new Date(l.startedAt * 1000).toISOString().replace('.000Z', 'Z')}, lease until ${new Date(l.expires * 1000).toISOString().replace('.000Z', 'Z')}`;

export const BATCH = 100;
const PAGE = 2000;
const CONCURRENCY = 3;
const RETRIES = 4;
const RETRY_MS = 750;

const posInt = (v: unknown, max: number) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max;

export function validateParams(p: Record<string, unknown>): string[] {
  const errs = Object.keys(p)
    .filter((k) => !['chainId', 'limit', 'force'].includes(k))
    .map((k) => `unknown param ${JSON.stringify(k.slice(0, 40))} (allowed: chainId, limit, force)`);
  if (p.chainId !== undefined && !posInt(p.chainId, 2 ** 40)) errs.push('chainId must be a chain id or name');
  if (p.limit !== undefined && !posInt(p.limit, 10_000_000)) errs.push('limit must be a whole number from 1 to 10000000');
  if (p.force !== undefined && typeof p.force !== 'boolean') errs.push('force must be true or false');
  return errs;
}

/** Step 1: re-analyze codes made by an older analyzer version, from their blobs. */
function reanalyze(ctx: BackfillCtx, force: boolean, keep: () => boolean): number {
  const rows = stmt(`SELECT id FROM bytecode_code WHERE version < ? ${force ? 'OR 1' : ''} ORDER BY id`).all(force ? Number.MAX_SAFE_INTEGER : ANALYZER_VERSION) as { id: number }[];
  let n = 0;
  for (let i = 0; i < rows.length; i += 200) {
    if (ctx.signal.aborted || !keep()) break;
    tx(() => {
      for (const { id } of rows.slice(i, i + 200)) {
        const row = getCodeById(id);
        if (!row) continue;
        const bytes = codeBytes(row);
        if (!bytes) continue; // no blob: the next fetch of one of its addresses analyzes it again
        const fresh = storeAnalysis(row.code_hash, bytes, analyzeBytes(bytes));
        for (const a of stmt("SELECT chain_id, address FROM bytecode_addresses WHERE code_hash = ? AND status != 'error'").all(row.code_hash) as { chain_id: number; address: string }[])
          writeFeatures(a.chain_id, a.address, fresh);
        n++;
      }
    });
    ctx.progress(Math.min(i + 200, rows.length), rows.length, `re-analyzing stored codes (analyzer v${ANALYZER_VERSION})`);
  }
  if (n) ctx.log(`re-analyzed ${n} stored code(s) with analyzer v${ANALYZER_VERSION}`);
  return n;
}

/**
 * Rows still to check: never checked, or not settled (the core handed over no code: 'empty'; the last check failed:
 * 'error'). With `force`, every row (the page cursor moves the run forward).
 */
const pending = (force: boolean) =>
  force ? '1' : `NOT EXISTS (SELECT 1 FROM bytecode_addresses b WHERE b.chain_id = c.chain_id AND b.address = c.address AND b.status IN ${SETTLED_SQL})`;

/** How many contracts on a chain still need a check. */
export function pendingCount(chainId: number, force = false): number {
  return (stmt(`SELECT COUNT(*) n FROM contracts c WHERE c.chain_id = ? AND c.status != 'queued' AND ${pending(force)}`).get(chainId) as { n: number }).n;
}

/** Contracts still to check on every chain with indexed contracts. */
export const totalPending = (): number => chainsWithData().reduce((s, c) => s + pendingCount(c), 0);

/**
 * The live backlog for the ops doctor and exports (docs/features/ops.md, the background-work convention): kv
 * `remaining:<schedule id>` = {remaining, remainingNote, at}, written at the server's start (before any run finished: an
 * upgraded index nobody analyzed yet) and after every backfill run, cancelled and cut-short ones included, so the doctor
 * never says "has not run yet" over 24,000 contracts nobody analyzed.
 */
export const BACKLOG_KEY = 'remaining:bytecode:pending';
export function publishBacklog(remaining = totalPending()): number {
  try {
    kvSet(BACKLOG_KEY, { remaining, remainingNote: REMAINING_NOTE, at: now() });
  } catch {
    /* the database closed under us (shutdown): the next run writes it */
  }
  return remaining;
}

/** Addresses each catch-up run checks at most (one bounded job at a time, so progress shows and a stop is quick). */
export const CATCH_UP_LIMIT = 10_000;
/** What one scheduled run checks (the schedule's limit): below this many pending contracts the schedule alone keeps up. */
export const CATCH_UP_THRESHOLD = 2_000;
/**
 * BLAST_BYTECODE_CATCH_UP=off (or 0) keeps the server from running the whole backlog at start (one eth_getCode per
 * pending contract, about 80 Infura credits each: a metered RPC plan may prefer the schedule's pace). Default on.
 */
export const catchUpOn = (): boolean => !/^(0|off|false|no)$/i.test(String(process.env.BLAST_BYTECODE_CATCH_UP ?? '').trim());

/**
 * The server's catch-up (service 'bytecode:catch-up'): when more than `threshold` contracts are pending at start (an
 * index from before this feature, a large ingest), submit bytecode:backfill in the scheduled lane, wait for it, and
 * again, while that leaves fewer pending each time. It stops when none is pending, when a run makes no progress (every
 * remaining check fails: the schedule keeps retrying every 10 minutes), or when the service stops. A run that found
 * another backfill holding the lease waits a minute and tries again.
 */
export async function catchUp(
  signal: AbortSignal,
  say: (m: string) => void,
  opts: { threshold?: number; limit?: number; leaseWaitMs?: number; jobTimeoutMs?: number } = {},
): Promise<{ runs: number; pending: number }> {
  const threshold = opts.threshold ?? CATCH_UP_THRESHOLD;
  let before = publishBacklog();
  let runs = 0;
  if (before <= threshold) return { runs, pending: before };
  if (!catchUpOn()) {
    say(`${before} indexed contract(s) are not checked yet; BLAST_BYTECODE_CATCH_UP=off leaves them to the schedule (${threshold} per 10 minutes) or to "bytecode backfill"`);
    return { runs, pending: before };
  }
  say(`${before} indexed contract(s) are not checked yet: running the bytecode backfill until none is pending`);
  const aborted = new Promise<'aborted'>((resolve) => {
    if (signal.aborted) resolve('aborted');
    else signal.addEventListener('abort', () => resolve('aborted'), { once: true });
  });
  while (!signal.aborted && before > 0) {
    const { id } = submitJob('bytecode:backfill', { limit: opts.limit ?? CATCH_UP_LIMIT }, { lane: 'scheduled' });
    const job = await Promise.race([waitForJob(id, opts.jobTimeoutMs ?? 6 * 3600_000).catch(() => null), aborted]);
    if (job === 'aborted' || signal.aborted) break;
    runs++;
    if (job?.status === 'cancelled') {
      // someone cancelled the run on purpose: leave the rest to the schedule (or to a backfill started by hand)
      say(`stopped: job ${id} was cancelled; ${totalPending()} still pending`);
      return { runs, pending: totalPending() };
    }
    if ((job?.result as { skipped?: string } | undefined)?.skipped) {
      // another backfill (a CLI run, another server) holds the lease: let it work, then look again
      await Promise.race([sleep(opts.leaseWaitMs ?? 60_000), aborted]);
      before = totalPending();
      continue;
    }
    const after = totalPending();
    if (after >= before) {
      say(`stopped with ${after} still pending: the last run checked none of them (the schedule tries again every 10 minutes)`);
      return { runs, pending: after };
    }
    before = after;
  }
  if (!signal.aborted) say(before ? `${before} still pending` : 'every indexed contract is checked');
  return { runs, pending: before };
}

/** A chain's name for the log: 'chain <id>' for one the index holds rows of but the chain registry does not know. */
const chainName = (chainId: number): string => (isChainId(chainId) ? getChain(chainId).name : `chain ${chainId}`);

/** Step 2 for one chain. `keep()` refreshes the lease (false: lost it, stop). */
async function backfillChain(chainId: number, p: BackfillParams, ctx: BackfillCtx, budget: { left: number }, size: number, keep: () => boolean): Promise<ChainSummary> {
  const s: ChainSummary = { chainId, todo: pendingCount(chainId, !!p.force), checked: 0, ok: 0, mismatch: 0, nocode: 0, errors: 0, newCodes: 0, rpcCalls: 0, retried: 0, destroyed: 0, foundCode: 0, batches: 0, block: null };
  const total = Math.min(s.todo, budget.left);
  if (!total) return s;
  const name = chainName(chainId);
  if (!isChainId(chainId)) {
    // Indexed under a chain id the registry does not know (one dropped from src/chains.ts, or rows another build
    // wrote): there is no RPC to ask. One error in this chain's summary, its contracts stay pending, and the run goes on
    // with the other chains instead of failing as a whole.
    s.errors++;
    s.error = 'not in the chain registry: there is no RPC to check its contracts with';
    ctx.log(`${name}: not in the chain registry, so its ${total} contract(s) cannot be checked; the other chains go on`);
    return s;
  }
  let pool: ReturnType<typeof rpc>;
  try {
    pool = rpc(chainId);
    s.block = await pool.blockNumber();
  } catch (e) {
    // The pool already tried every endpoint: this chain's RPC is down or throttled right now (or none is configured for
    // it). Without a block there is nothing to ask eth_getCode at, so nothing is checked here this run: one error in
    // this chain's summary, its contracts stay pending (the next run, the schedule's at most 10 minutes away, asks
    // again), and the run goes on with the other chains instead of failing as a whole.
    const why = redact(errText(e)).slice(0, 200);
    s.errors++;
    s.error = `head block could not be read: ${why}`;
    ctx.log(`${name}: the head block could not be read (${why}); ${total} contract(s) left for the next run`);
    return s;
  }
  s.rpcCalls++;
  const tag = `0x${s.block.toString(16)}`;
  ctx.log(`${name}: checking ${total} contract(s) at block ${s.block}`);
  let cursor = '';
  while (budget.left > 0 && !ctx.signal.aborted && keep()) {
    const page = stmt(
      `SELECT c.address, c.code_hash FROM contracts c WHERE c.chain_id = ? AND c.status != 'queued' AND c.address > ? AND ${pending(!!p.force)} ORDER BY c.address LIMIT ?`,
    ).all(chainId, cursor, Math.min(PAGE, budget.left)) as { address: string; code_hash: string | null }[];
    if (!page.length) break;
    cursor = page[page.length - 1].address;
    budget.left -= page.length;
    const batches: { address: string; code_hash: string | null }[][] = [];
    for (let i = 0; i < page.length; i += size) batches.push(page.slice(i, i + size));
    await mapLimit(batches, CONCURRENCY, async (batch) => {
      if (ctx.signal.aborted || !keep()) return;
      let res: Awaited<ReturnType<typeof pool.batch>>;
      try {
        res = await pool.batch(
          batch.map((r) => ({ method: 'eth_getCode', params: [r.address, tag] })),
          size,
        );
      } catch (e) {
        // The pool already retried; leave these rows unchecked (a later run picks them up) and go on.
        s.errors += batch.length;
        s.checked += batch.length;
        ctx.log(`${name}: a batch of ${batch.length} failed and will be retried by the next run: ${(e as Error).message ?? e}`);
        return;
      }
      s.rpcCalls += batch.length;
      s.batches++;
      // Infura answers items over its per-second credit limit with an id-less -32005 error, which the pool reports as
      // a missing response: ask again for just those, a few times, with a growing pause.
      for (let attempt = 0; attempt < RETRIES && !ctx.signal.aborted; attempt++) {
        const missing = batch.map((_, i) => i).filter((i) => typeof res[i]?.result !== 'string');
        if (!missing.length) break;
        await sleep(RETRY_MS * 2 ** attempt);
        try {
          const again = await pool.batch(
            missing.map((i) => ({ method: 'eth_getCode', params: [batch[i].address, tag] })),
            25,
          );
          s.rpcCalls += missing.length;
          s.retried += missing.length;
          missing.forEach((i, k) => {
            if (typeof again[k]?.result === 'string') res[i] = again[k];
          });
        } catch {
          /* leave them missing: recorded as errors below and retried by the next run */
        }
      }
      tx(() => {
        batch.forEach((r, i) => {
          const got = res[i];
          if (!got || typeof got.result !== 'string') {
            s.errors++;
            linkAddress(chainId, r.address, { codeHash: null, row: null, status: 'error', source: 'backfill', block: s.block, error: String(got?.error?.message ?? 'no result') });
            return;
          }
          const bytes = hexToBytes(got.result);
          const hash = codeHashOf(bytes);
          if (!hash) {
            s.nocode++;
            if (r.code_hash) s.destroyed++;
            linkAddress(chainId, r.address, { codeHash: null, row: null, status: 'nocode', indexedHash: r.code_hash, source: 'backfill', block: s.block });
            return;
          }
          const { row, analyzed } = ensureCode(hash, bytes);
          if (analyzed) s.newCodes++;
          // r.code_hash null: indexed as code-less (the index's own code fetch failed), but there is code
          const same = hash === r.code_hash;
          if (same) s.ok++;
          else if (r.code_hash) s.mismatch++;
          else s.foundCode++;
          linkAddress(chainId, r.address, { codeHash: hash, row, status: same ? 'ok' : 'mismatch', indexedHash: same ? null : r.code_hash, source: 'backfill', block: s.block, fresh: analyzed });
        });
      });
      s.checked += batch.length;
      ctx.progress(s.checked, total, `${name}: ${s.checked}/${total} checked, ${s.newCodes} new codes`);
    });
  }
  ctx.log(
    `${name}: ${s.checked} checked (${s.ok} ok, ${s.mismatch} changed since indexing, ${s.foundCode} indexed without code but have code, ${s.nocode} without code, ${s.errors} errors), ${s.newCodes} new codes, ${s.rpcCalls} RPC calls (${s.retried} re-asked)`,
  );
  return s;
}

/**
 * Codes that need a compiler inference: no metadata version, not a proxy, a signature, no verified twin, and the
 * inference is due (never made, or made no later than the newest reference code; every one with `force`).
 */
function inferenceTodo(force: boolean): CodeRow[] {
  const chains = chainsWithData();
  const rows = stmt(
    `SELECT * FROM bytecode_code WHERE meta_version IS NULL AND proxy IS NULL AND minhash IS NOT NULL ${force ? '' : 'AND (inferred_at IS NULL OR inferred_at <= ?)'} ORDER BY id`,
  ).all(...(force ? [] : [referenceAt()])) as CodeRow[];
  return rows.filter((r) => !verifiedCompiler(r.code_hash, chains));
}

/** Step 3. Each inference is its own statement (no long write transaction around the similarity reads). */
function inferAll(ctx: BackfillCtx, force: boolean, keep: () => boolean): { inferred: number; checked: number } {
  const todo = inferenceTodo(force);
  let inferred = 0;
  let checked = 0;
  for (const row of todo) {
    if (ctx.signal.aborted || (checked % 25 === 0 && !keep())) break;
    if (inferCompiler(row)) inferred++;
    checked++;
    if (checked % 25 === 0 || checked === todo.length) ctx.progress(checked, todo.length, `inferring compilers of unverified code without metadata: ${checked}/${todo.length}`);
  }
  if (todo.length) ctx.log(`compiler inference: ${inferred} of ${checked} code(s) without metadata matched a known compiler at >= 90% similarity`);
  return { inferred, checked };
}

/**
 * The whole backfill (steps 1-3) under the lease. `opts.batch` (addresses per eth_getCode batch, default BATCH)
 * exists for tests; `opts.via` names the run in the lease ('job <id>', 'cli').
 */
export async function runBackfill(p: BackfillParams, ctx: BackfillCtx, opts: { batch?: number; via?: string } = {}): Promise<BackfillSummary> {
  const t0 = Date.now();
  const owner = crypto.randomBytes(8).toString('hex');
  const got = acquireLease(owner, opts.via ?? 'backfill');
  if (!got.ok) {
    const skipped = `another bytecode backfill is running: ${leaseText(got.holder)}`;
    ctx.log(`not started: ${skipped}`);
    return { reanalyzed: 0, chains: [], inferred: 0, inferChecked: 0, aborted: false, ms: Date.now() - t0, skipped, remaining: publishBacklog(), remainingNote: REMAINING_NOTE };
  }
  let lost = false;
  const keep = () => {
    if (lost) return false;
    if (!refreshLease(owner)) {
      lost = true;
      ctx.log('stopping: the backfill lease was taken over by another run (this one stalled for longer than the lease)');
    }
    return !lost;
  };
  try {
    const reanalyzed = reanalyze(ctx, !!p.force, keep);
    const chains = p.chainId !== undefined ? [p.chainId] : chainsWithData();
    const budget = { left: p.limit ?? Number.POSITIVE_INFINITY };
    const out: ChainSummary[] = [];
    for (const c of chains) {
      if (ctx.signal.aborted || budget.left <= 0 || lost) break;
      out.push(await backfillChain(c, p, ctx, budget, Math.max(1, Math.min(BATCH, opts.batch ?? BATCH)), keep));
    }
    const inf = ctx.signal.aborted || lost ? { inferred: 0, checked: 0 } : inferAll(ctx, !!p.force, keep);
    const remaining = publishBacklog();
    if (remaining) ctx.log(`${remaining} indexed contract(s) still to check (the schedule and the server's catch-up go on with them)`);
    return {
      reanalyzed,
      chains: out,
      inferred: inf.inferred,
      inferChecked: inf.checked,
      aborted: ctx.signal.aborted || lost,
      ms: Date.now() - t0,
      remaining,
      remainingNote: REMAINING_NOTE,
    };
  } catch (e) {
    // A run that failed (the database; a chain whose head cannot be read is only an error in its own summary) still
    // leaves the backlog where it is: say so.
    publishBacklog();
    throw e;
  } finally {
    if (!lost) releaseLease(owner);
  }
}
