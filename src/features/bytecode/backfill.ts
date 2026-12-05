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
 *     code that has one (Jaccard >= 0.9), for the bytecodeCompiler condition: the due ones (never inferred, or marked
 *     by a similar reference code indexed since: store.ts markReference), so an unverified copy analyzed before its
 *     verified original gets it; and every one once a day (INFER_FULL_SEC), for changes no reference marks.
 *
 * The run shares the server's thread with requests: every step works in time slices (util/async.ts slicing), each a
 * transaction or one inference of its own, with a turn of the event loop in between, so no request waits for a pass.
 *
 * One backfill runs at a time per database: a lease in kv (owner, expiry; refreshed after every batch of step 2 and
 * every KEEP_MS in steps 1 and 3) is taken by
 * the job and by the CLI alike, so a CLI run next to a server job, or two servers on one file, never fetch the same
 * addresses twice. A run that finds the lease held stops at once and says by whom (`skipped`).
 */
import crypto from 'node:crypto';
import { getChain, isChainId } from '../../chains.ts';
import { errText, redact } from '../../config.ts';
import { submitJob, waitForJob } from '../../core/jobs.ts';
import { kvGet, kvSet, now, stmt, tx } from '../../db/db.ts';
import { rpc } from '../../sources/rpc.ts';
import { mapLimit, pacer, sleep, slicing, yieldNow } from '../../util/async.ts';
import { ANALYZER_VERSION, analyzeBytes } from './analyze.ts';
import { hexToBytes } from './evm.ts';
import {
  SETTLED_SQL,
  chainsWithData,
  codeBytes,
  codeHashOf,
  ensureCode,
  getCodeById,
  inferCompilerPaced,
  inferenceDue,
  linkAddress,
  staleInFlight,
  stampVerifiedTwin,
  storeAnalysis,
  VERIFIED_TWIN,
  verifiedCompiler,
  writeFeatures,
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
  /**
   * Step 3 re-checked every inference, not only the due ones, to the end: the daily re-check (INFER_FULL_SEC), the
   * first one after a re-analysis or after a version before 0.2.6 ran, or `force`. A re-check that stopped part-way is
   * false here (and the next run starts it again).
   */
  inferFull: boolean;
  aborted: boolean;
  ms: number;
  /**
   * The longest the server's event loop was held while this run went on, in ms (holdWatch: how late a timer due every
   * 10 ms fired, at most; any work counts, this run's included; within about a slice of the longest hold). A run yields
   * to requests, so how long it took (`ms`) says nothing about how long a request waited: this does, and is what a
   * watcher of the server's load judges a run by.
   */
  loopMaxMs: number;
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
/**
 * Seconds a lease lasts without a refresh (a run refreshes it after every batch of step 2 and every KEEP_MS in steps 1
 * and 3; a crashed run's lease expires).
 */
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

/** How often a run in progress refreshes its lease (LEASE_SEC) while it works through a step in time slices. */
const KEEP_MS = 5000;

/**
 * Work through `items` in transactions of about slicing.ms each (at least one item), with a turn of the event loop
 * between them. Before each transaction (outside it) `go(done)` says whether to go on. Returns how many were done.
 */
async function inSlices<T>(items: readonly T[], each: (item: T) => void, go: (done: number) => boolean): Promise<number> {
  let i = 0;
  while (i < items.length && go(i)) {
    const t0 = performance.now();
    tx(() => {
      do each(items[i++]);
      while (i < items.length && performance.now() - t0 < slicing.ms);
    });
    if (i < items.length) await yieldNow();
  }
  return i;
}

/** keep() at most every KEEP_MS: a lease refresh is a write, and slices come every few milliseconds. */
function keeper(keep: () => boolean): () => boolean {
  let last = 0;
  return () => {
    if (Date.now() - last < KEEP_MS) return true;
    last = Date.now();
    return keep();
  };
}

/**
 * Step 1: re-analyze codes made by an older analyzer version, from their blobs. New signatures and metadata can change
 * any inference, and requests run between the slices (a query may infer against a half re-analyzed index): the
 * record of the last complete inference pass goes first, so step 3 re-checks every inference, in this run or, if it
 * stops, the next. The re-analysis itself marks nothing (that would be one similarity lookup per code for nothing).
 */
async function reanalyze(ctx: BackfillCtx, force: boolean, keep: () => boolean): Promise<number> {
  const rows = stmt(`SELECT id FROM bytecode_code WHERE version < ? ${force ? 'OR 1' : ''} ORDER BY id`).all(force ? Number.MAX_SAFE_INTEGER : ANALYZER_VERSION) as { id: number }[];
  if (!rows.length) return 0;
  stmt('DELETE FROM kv WHERE k = ?').run(INFER_FULL_KEY);
  let n = 0;
  let shown = 0;
  const note = `re-analyzing stored codes (analyzer v${ANALYZER_VERSION})`;
  const kept = keeper(keep);
  let done = 0;
  try {
    done = await inSlices(
      rows,
      ({ id }) => {
        const row = getCodeById(id);
        if (!row) return;
        const bytes = codeBytes(row);
        if (!bytes) return; // no blob: the next fetch of one of its addresses analyzes it again
        const fresh = storeAnalysis(row.code_hash, bytes, analyzeBytes(bytes), { mark: false });
        for (const a of stmt("SELECT chain_id, address FROM bytecode_addresses WHERE code_hash = ? AND status != 'error'").all(row.code_hash) as { chain_id: number; address: string }[])
          writeFeatures(a.chain_id, a.address, fresh);
        n++;
      },
      (at) => {
        if (at - shown >= 200) ctx.progress((shown = at), rows.length, note);
        return !ctx.signal.aborted && kept();
      },
    );
  } finally {
    // a query's inference still in progress may have read codes before their re-analysis: it stores nothing (step 3's
    // complete re-check stores every answer instead), also when a slice failed. No other work ran since the last slice.
    if (n) staleInFlight();
  }
  ctx.progress(done, rows.length, note);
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

/** totalPending, paced between the chains (each count reads a chain's contracts): a run's end. */
async function totalPendingPaced(pace: () => Promise<boolean>): Promise<number> {
  let n = 0;
  for (const c of chainsWithData()) {
    await pace();
    n += pendingCount(c);
  }
  return n;
}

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
  // One answer of eth_getCode, recorded (a link of the address, a code analysis when the code is new).
  const record = ({ r, got }: { r: { address: string; code_hash: string | null }; got: Awaited<ReturnType<typeof pool.batch>>[number] | undefined }) => {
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
  };
  // The eth_getCode calls of up to CONCURRENCY batches overlap, their recording does not: batches recording at once
  // would each run a slice in the same turn of the event loop (three slices back to back before a request is answered).
  let recording: Promise<unknown> = Promise.resolve();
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
      // Recorded in time slices, each committing on its own (a batch of new codes is a lot of analysis), one batch at a
      // time, and all of it even when the run is stopped meanwhile: the answers are paid for.
      const items = batch.map((r, i) => ({ r, got: res[i] }));
      const mine = recording.then(() => inSlices(items, record, () => true));
      recording = mine.catch(() => {});
      await mine;
      s.checked += batch.length;
      ctx.progress(s.checked, total, `${name}: ${s.checked}/${total} checked, ${s.newCodes} new codes`);
    });
  }
  ctx.log(
    `${name}: ${s.checked} checked (${s.ok} ok, ${s.mismatch} changed since indexing, ${s.foundCode} indexed without code but have code, ${s.nocode} without code, ${s.errors} errors), ${s.newCodes} new codes, ${s.rpcCalls} RPC calls (${s.retried} re-asked)`,
  );
  return s;
}

/** Seconds between re-checks of every inference (step 3), for changes no reference marks (store.ts markReference). */
export const INFER_FULL_SEC = 24 * 3600;
/** kv: unix seconds at which the last complete re-check of every inference started. */
export const INFER_FULL_KEY = 'bytecode:inference-full-at';
/**
 * kv of versions before 0.2.6: when the newest reference code anywhere appeared, which made every inference due on
 * every run. The first complete re-check of every inference removes it; while it is there (an upgrade, or a version
 * before 0.2.6 ran since: references it saw marked nothing per code), every run re-checks every inference.
 */
export const LEGACY_REFERENCE_KEY = 'bytecode:reference-at';
/** Ids per read of the inference candidates, so one read stays short even when the table is not in the page cache. */
export const TODO_WINDOW = 5000;

/**
 * Ids of codes that may need a compiler inference: no metadata version, not a proxy, a signature; with `all` every
 * one, else the due ones (store.ts inferenceDue). Read in id windows, with a turn of the event loop between them.
 */
async function inferenceTodo(all: boolean, pace: () => Promise<boolean>): Promise<number[]> {
  const max = (stmt('SELECT MAX(id) m FROM bytecode_code').get() as { m: number | null }).m ?? 0;
  const out: number[] = [];
  for (let lo = 0; lo < max; lo += TODO_WINDOW) {
    for (const r of stmt(
      `SELECT id FROM bytecode_code WHERE id > ? AND id <= ? AND meta_version IS NULL AND proxy IS NULL AND minhash IS NOT NULL ${all ? '' : 'AND (inferred_at IS NULL OR inferred_at <= 0)'} ORDER BY id`,
    ).all(lo, lo + TODO_WINDOW) as { id: number }[])
      out.push(r.id);
    await pace();
  }
  return out;
}

/**
 * Step 3: the due inferences, or every one once INFER_FULL_SEC passed since the last complete re-check (and with
 * `force`). One inference at a time, each in steps (store.ts inferCompilerPaced: about 4 ms in all for most codes, a
 * few hundred for code with thousands of near twins), with a turn of the event loop once a slice is used up. Its
 * answer is one statement of its own, so no write transaction is held open across the similarity reads. A code a
 * verified contract runs needs no inference (compilerOf names its verified compiler): it is stamped checked
 * (inferred_at), so it is read again only when a reference marks it or at the next re-check of every inference.
 */
async function inferAll(ctx: BackfillCtx, force: boolean, keep: () => boolean, pace: () => Promise<boolean> = pacer()): Promise<{ inferred: number; checked: number; full: boolean }> {
  const startedAt = now();
  const last = kvGet<number>(INFER_FULL_KEY);
  const legacy = !!stmt('SELECT 1 FROM kv WHERE k = ?').get(LEGACY_REFERENCE_KEY);
  const full = force || legacy || typeof last !== 'number' || !Number.isFinite(last) || startedAt - last >= INFER_FULL_SEC;
  const kept = keeper(keep);
  const todo = await inferenceTodo(full, pace);
  const chains = chainsWithData();
  const why = force ? 'force' : legacy ? 'a version before 0.2.6 ran since the last one' : typeof last !== 'number' || !Number.isFinite(last) ? 'none recorded since the codes were analyzed' : 'the daily one';
  const what = full ? `every code (a re-check of all: ${why})` : 'the due codes';
  const note = (at: number) => `inferring compilers of unverified code without metadata, ${what}: ${at}/${todo.length}`;
  let inferred = 0;
  let checked = 0;
  let at = 0;
  if (todo.length) ctx.progress(0, todo.length, note(0));
  for (const id of todo) {
    await pace();
    if (ctx.signal.aborted || !kept()) break;
    if (++at % 25 === 0) ctx.progress(at, todo.length, note(at));
    // read now: other work ran meanwhile (a query inferred it, a reference marked it, a new analysis replaced it)
    const row = getCodeById(id);
    if (!row || row.meta_version !== null || row.proxy !== null || !row.minhash || (!full && !inferenceDue(row))) continue;
    if (verifiedCompiler(row.code_hash, chains)) {
      // its compiler is the verified one (compilerOf): stamped instead of inferred, and no reference marks it again
      if (inferenceDue(row) || row.inferred_from !== VERIFIED_TWIN) stampVerifiedTwin(row);
      continue;
    }
    if (await inferCompilerPaced(row, pace)) inferred++;
    checked++;
  }
  const complete = at === todo.length && !ctx.signal.aborted;
  if (todo.length) {
    ctx.progress(at, todo.length, note(at));
    ctx.log(`compiler inference, ${what}: ${inferred} of ${checked} code(s) without metadata matched a known compiler at >= 90% similarity`);
  }
  if (full && complete) {
    kvSet(INFER_FULL_KEY, startedAt);
    stmt('DELETE FROM kv WHERE k = ?').run(LEGACY_REFERENCE_KEY);
  }
  return { inferred, checked, full: full && complete };
}

/**
 * Watches how long the event loop is held while a run goes on: a timer every `everyMs`, and how late it fired, at most
 * (at stop(), the time since its last turn counts too, so a hold at the very end is not missed). Any work counts, not
 * only the run's. Approximate: up to `everyMs` short of the longest hold (one that starts just after a turn of the
 * timer), or about one slice over it (Node's timers can let a due timer wait one more turn of the loop, as when it is
 * set up inside a timer callback that goes on working). Measured on a copy of the live index: within 15 ms of a 1 ms
 * probe's longest gap.
 */
export function holdWatch(everyMs = 10): { stop: () => number } {
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    const t = performance.now();
    max = Math.max(max, t - last - everyMs);
    last = t;
  }, everyMs);
  timer.unref();
  let stopped: number | null = null;
  return {
    stop: () => {
      if (stopped === null) {
        clearInterval(timer);
        stopped = Math.max(0, Math.round(Math.max(max, performance.now() - last - everyMs)));
      }
      return stopped;
    },
  };
}

/**
 * The whole backfill (steps 1-3) under the lease. `opts.batch` (addresses per eth_getCode batch, default BATCH)
 * exists for tests; `opts.via` names the run in the lease ('job <id>', 'cli').
 */
export async function runBackfill(p: BackfillParams, ctx: BackfillCtx, opts: { batch?: number; via?: string } = {}): Promise<BackfillSummary> {
  const t0 = Date.now();
  // from the start: taking the lease waits for the database's write lock when another process holds it
  const watch = holdWatch();
  const owner = crypto.randomBytes(8).toString('hex');
  try {
    const got = acquireLease(owner, opts.via ?? 'backfill');
    if (!got.ok) {
      const skipped = `another bytecode backfill is running: ${leaseText(got.holder)}`;
      ctx.log(`not started: ${skipped}`);
      const remaining = publishBacklog();
      return { reanalyzed: 0, chains: [], inferred: 0, inferChecked: 0, inferFull: false, aborted: false, ms: Date.now() - t0, loopMaxMs: watch.stop(), skipped, remaining, remainingNote: REMAINING_NOTE };
    }
  } catch (e) {
    watch.stop(); // taking the lease failed (the database): the run ends here, and so does its watch
    throw e;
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
    const reanalyzed = await reanalyze(ctx, !!p.force, keep);
    const chains = p.chainId !== undefined ? [p.chainId] : chainsWithData();
    const budget = { left: p.limit ?? Number.POSITIVE_INFINITY };
    const out: ChainSummary[] = [];
    // Paced between the chains and into step 3 as well: a chain with nothing to check returns without a turn of the
    // event loop, so its count (a read of the chain's contracts) would run back to back with the next chain's and with
    // step 3's first reads.
    const pace = pacer();
    for (const c of chains) {
      if (ctx.signal.aborted || budget.left <= 0 || lost) break;
      await pace();
      out.push(await backfillChain(c, p, ctx, budget, Math.max(1, Math.min(BATCH, opts.batch ?? BATCH)), keep));
    }
    await pace();
    const inf = ctx.signal.aborted || lost ? { inferred: 0, checked: 0, full: false } : await inferAll(ctx, !!p.force, keep, pace);
    const remaining = publishBacklog(await totalPendingPaced(pace));
    if (remaining) ctx.log(`${remaining} indexed contract(s) still to check (the schedule and the server's catch-up go on with them)`);
    return {
      reanalyzed,
      chains: out,
      inferred: inf.inferred,
      inferChecked: inf.checked,
      inferFull: inf.full,
      aborted: ctx.signal.aborted || lost,
      ms: Date.now() - t0,
      loopMaxMs: watch.stop(),
      remaining,
      remainingNote: REMAINING_NOTE,
    };
  } catch (e) {
    // A run that failed (the database; a chain whose head cannot be read is only an error in its own summary) still
    // leaves the backlog where it is: say so.
    publishBacklog();
    throw e;
  } finally {
    watch.stop();
    if (!lost) releaseLease(owner);
  }
}
