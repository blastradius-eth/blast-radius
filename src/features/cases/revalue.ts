/**
 * cases:revalue: value every target of a case now (or at a block), store the latest values, and flag funds-moved
 * candidates: targets whose value fell by more than 90% since the case opened. A flag is only a suggestion; the
 * user confirms it (status mitigated, mitigation funds-moved) or dismisses it, and a dismissal sticks until the value
 * moves again (nextFlag). Nothing is mitigated automatically: a 90% drop can just as well mean the contract was drained.
 *
 * Values come from the core valuation per chain (native coin, the chain's major tokens, the contract's own token
 * supply when priced) plus the registered valuation adapters, combined the way a query values its rows (value at
 * risk: the larger of held and issued, valueAtRisk), so the value at open (from the committed list) and the value
 * now are comparable. The core's valueChain() does both, with its caches;
 * on a core without it, valueAt() plus the adapters run here. Every value on a chain is taken at one block: 'latest'
 * is resolved once per chain and every later chunk of that chain is valued at the same block.
 *
 * Responders keep working while the values are fetched. The results are written in one transaction that re-reads
 * the case and each target first, so a target mitigated or a flag dismissed meanwhile is respected, and a case closed
 * meanwhile gets nothing written (the run fails, saying so).
 *
 * Incomplete values are never taken for values. A value the core itself could not complete (a balance, balanceOf or
 * totalSupply read the RPC did not answer, an own-supply price or cap it could not get: the core's ValueGap), or one
 * some registered valuation adapter did not answer for (it skipped the address: a bounded adapter's budget ran out; it
 * timed out; it failed this time: an HTTP 5xx, the network, a rate limit, credits, a budget), is only part of the
 * address's value: it is not stored, it raises no flag, and the target is counted as `incomplete` (the next revalue
 * asks again). Only an adapter that cannot run on the chain at all, as configured (the core's `unavailable`: holdings
 * with no Blockscout route there), is left out of that check: it answers nobody there, ever. A list row whose committed
 * value was incomplete has no value at open (model.ts) but keeps the list's block: the revalue values it at that block
 * first, so its value at open is what it held when the list was committed; while that value is still incomplete there,
 * the row stays `openPending`.
 */
import { redact } from '../../config.ts';
import { valuationAdapters, type ValuationAdapter } from '../../core/registry.ts';
import { now, stmt, tx } from '../../db/db.ts';
import { getChain } from '../../chains.ts';
import * as valuation from '../../value/valuation.ts';
import { chunk } from '../../util/async.ts';
import { CASE_ID_RE, appendLog, getCase, targetKey, type TargetStatus } from './model.ts';
import { coreCounted, missingAnswers, unavailableAdapters, valueAtRisk } from './stored.ts';

/** A target whose value fell below this share of its value at open is a funds-moved candidate. */
export const FUNDS_MOVED_RATIO = 0.1;
/** Values under $1 at open are noise, never flagged. */
export const MIN_OPEN_USD = 1;
const CHUNK = 100;
const ADAPTER_TIMEOUT_MS = 30_000;
/** 'latest' values whose block is younger than this are reused from the valuation cache. */
const LATEST_MAX_AGE_SEC = 300;

export const CLOSED_MESSAGE = 'This case is closed; reopen it to revalue';
export const MULTI_CHAIN_MESSAGE = 'A block number applies to one chain, and this case has targets on several. Use "latest".';

/** One chain's values at one block: the core value per address plus the adapters' extra assets. */
export type ChainValue = {
  block: number | null;
  values: Map<string, { block: number; heldUsd: number; tokenUsd: number }>;
  extras: Map<string, { usd: number }[]>;
  warnings: string[];
  /** Addresses whose value lacks some valuation adapter's answer (it skipped them, timed out or failed): only part of their value. */
  incomplete?: Set<string>;
};
export type RevalueDeps = { value: (chainId: number, addresses: string[], block: number | 'latest', opts: { tokenSelf: boolean; maxAgeSec: number }) => Promise<ChainValue> };

const msg = (e: unknown) => redact(e instanceof Error ? e.message : e).slice(0, 200);

function withTimeout<T>(p: Promise<T>, ms: number, controller: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error('timed out'));
        reject(new Error(`timed out after ${ms / 1000} s`));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The registered adapters' extra assets per address (each asset dropped when its token is already counted for it), for
 * a core without valueChain(). An adapter that fails (it throws, or runs out of time) leaves every address it was asked
 * about in `incomplete`, as a skip does: its part of their value is unknown this time. Only one that says it cannot run
 * on the chain at all (an error with `unavailable: true`, as the core reads it) is left out: the value is then what the
 * other sources give.
 */
export async function adapterExtras(
  chainId: number,
  addresses: string[],
  block: number,
  warnings: string[],
  adapters: ValuationAdapter[] = valuationAdapters(),
  blockTimestamp: (chainId: number, block: number) => Promise<number> = valuation.blockTimestamp,
  incomplete: Set<string> = new Set(),
): Promise<Map<string, { usd: number }[]>> {
  const out = new Map<string, { usd: number }[]>();
  if (!adapters.length || !addresses.length) return out;
  let timestamp: number;
  try {
    timestamp = await blockTimestamp(chainId, block);
  } catch (e) {
    warnings.push(`valuation adapters skipped on chain ${chainId}: block time unavailable (${msg(e)})`);
    for (const a of addresses) incomplete.add(a);
    return out;
  }
  const core = coreCounted(chainId);
  const perAddress = new Map<string, Set<string>>();
  const countedFor = (addr: string): ReadonlySet<string> => perAddress.get(String(addr).toLowerCase()) ?? core;
  const wanted = new Set(addresses);
  for (const a of adapters) {
    const controller = new AbortController();
    const skipped = new Set<string>();
    const skip = (list: string[]) => {
      for (const x of Array.isArray(list) ? list : []) skipped.add(String(x).toLowerCase());
    };
    try {
      const deadline = Date.now() + ADAPTER_TIMEOUT_MS;
      const res = await withTimeout(
        Promise.resolve(a.value(chainId, [...addresses], block, { countedTokens: new Set(core), countedFor, timestamp, signal: controller.signal, deadline, skip })),
        ADAPTER_TIMEOUT_MS,
        controller,
      );
      if (!(res instanceof Map)) throw new Error('value() did not return a Map');
      for (const x of skipped) {
        res.delete(x);
        if (wanted.has(x)) incomplete.add(x);
      }
      for (const [addr, assets] of res) {
        const key = String(addr).toLowerCase();
        if (!wanted.has(key) || !Array.isArray(assets)) continue;
        const seen = new Set(countedFor(key));
        for (const x of assets) {
          if (!x || typeof x.usd !== 'number' || !Number.isFinite(x.usd) || x.usd <= 0) continue;
          const token = typeof x.token === 'string' ? x.token.toLowerCase() : undefined;
          if (token && seen.has(token)) continue;
          out.set(key, [...(out.get(key) ?? []), { usd: x.usd }]);
          if (token) seen.add(token);
        }
        perAddress.set(key, seen);
      }
    } catch (e) {
      if ((e as { unavailable?: unknown } | null)?.unavailable === true) {
        // It cannot run on this chain at all (it would fail here every time): the value is what the other sources give.
        warnings.push(`valuation adapter ${a.id} cannot run on chain ${chainId}: ${msg(e)}`);
      } else {
        // A failure of this call (a 5xx, the network, a rate limit, its time): its part of every value is unknown now.
        warnings.push(`valuation adapter ${a.id} failed on chain ${chainId}: ${msg(e)}; its targets are valued again next time`);
        for (const x of addresses) incomplete.add(x);
      }
    }
  }
  return out;
}

/** For a core without valueChain(): valueAt() plus the adapters, at the block valueAt chose. */
export async function fallbackValue(chainId: number, addresses: string[], block: number | 'latest', opts: { tokenSelf: boolean; maxAgeSec: number }): Promise<ChainValue> {
  const values = await valuation.valueAt(chainId, addresses, block, opts);
  const first = values.values().next().value;
  const b = first?.block ?? null;
  const warnings: string[] = [];
  const incomplete = new Set<string>();
  const extras = b === null ? new Map<string, { usd: number }[]>() : await adapterExtras(chainId, [...values.keys()], b, warnings, valuationAdapters(), valuation.blockTimestamp, incomplete);
  return { block: b, values, extras, warnings, incomplete };
}

/** What the core's valueChain() answers, as read here: its per-address gaps are checked before they are used. */
type CoreChainValue = Omit<ChainValue, 'incomplete'> & { incomplete?: unknown; unanswered?: unknown; unavailable?: unknown };

/**
 * The core's valueChain() (core value plus the registered adapters, cached), with every address whose value is
 * incomplete at the block it used:
 *  - the core's own gaps (ChainValuation.incomplete, a Map address -> 'read' | 'price' | 'cap'): a balance, balanceOf or
 *    totalSupply read the RPC did not answer, an own-supply price or cap it could not get. That value is what was read
 *    ($0 for a dropped eth_getBalance), not the address's value;
 *  - the adapters the core says did not answer for it this time (ChainValuation.unanswered: failed, timed out, skipped);
 *  - the adapters with no stored answer at that block: the core stores every answer an adapter gives, so a missing one
 *    is a skip, a timeout or a failure (stored.ts missingAnswers; it also serves a core that does not report
 *    `unanswered`).
 * A failure is a gap like a skip: an adapter that failed this time (a 5xx, the network, a rate limit, used-up credits,
 * the background budget, a refused key) may answer next time, and its part may be most of the value (a $50,000 holding
 * read as $0 would be flagged as funds moved). Only an adapter the core says cannot run on this chain at all, as
 * configured (ChainValuation.unavailable, or its "cannot run on" warning: stored.ts unavailableAdapters) is left out of
 * both adapter checks: it answers nobody here, ever, so holding it to answering would leave every value on the chain
 * unstored for good. The core's own gaps are never left out.
 */
async function coreValue(chainId: number, addresses: string[], block: number | 'latest', opts: { tokenSelf: boolean; maxAgeSec: number }): Promise<ChainValue> {
  const v = (await (valuation as unknown as { valueChain: (...a: Parameters<RevalueDeps['value']>) => Promise<CoreChainValue> }).valueChain(chainId, addresses, block, opts)) as CoreChainValue;
  const at = v.block ?? [...v.values.values()].find((x) => typeof x.block === 'number')?.block ?? null;
  const never = unavailableAdapters(v.warnings, valuationAdapters(), v.unavailable);
  const adapters = valuationAdapters().filter((a) => !never.has(a.id));
  const incomplete = at === null ? new Set<string>() : missingAnswers(chainId, [...v.values.keys()], at, adapters);
  if (v.incomplete instanceof Map || v.incomplete instanceof Set) for (const a of v.incomplete.keys()) incomplete.add(String(a).toLowerCase());
  if (v.unanswered instanceof Map)
    for (const [a, ids] of v.unanswered as Map<unknown, unknown>)
      if (!Array.isArray(ids) || ids.some((id) => !never.has(String(id)))) incomplete.add(String(a).toLowerCase());
  return { ...v, incomplete };
}

const valueChain = (valuation as Record<string, unknown>).valueChain;
export const DEFAULT_DEPS: RevalueDeps = { value: typeof valueChain === 'function' ? coreValue : fallbackValue };

export type RevalueCtx = { signal?: AbortSignal; progress?: (done: number, total?: number, note?: string) => void; log?: (m: string) => void; actor?: string };

export type RevalueResult = {
  caseId: string;
  targets: number;
  revalued: number;
  failed: number;
  /** Targets flagged as funds-moved candidates after this run (among those it valued). */
  flagged: number;
  /** Of those, the ones that were not flagged before. */
  newlyFlagged: number;
  /** Candidates left unflagged because a responder dismissed their flag (and the value has not moved again). */
  dismissed: number;
  /** Targets that had no value at open (added by address with no complete recent value, or a list row whose committed value was incomplete): this run set it. */
  openFilled: number;
  /**
   * Targets whose value this run got only in part (a balance or supply read, an own-supply price or cap the core did not
   * get, or a valuation adapter that did not answer for them): left as they were.
   */
  incomplete: number;
  /** List rows whose value at the list's block is still incomplete: their value at open stays empty. */
  openPending: number;
  openUsd: number;
  nowUsd: number;
  blocks: Record<string, number | null>;
  aborted: boolean;
  warnings: string[];
};

/** Is this target a funds-moved candidate, given its value at open and now? */
export function isFundsMovedCandidate(status: TargetStatus, openUsd: number | null, nowUsd: number): boolean {
  if (status === 'mitigated' || status === 'not-affected') return false;
  if (openUsd === null || openUsd < MIN_OPEN_USD) return false;
  return nowUsd < openUsd * FUNDS_MOVED_RATIO;
}

/** What nextFlag reads: a target's current status, value at open and dismissal. */
export type FlagInput = { status: TargetStatus; value_open_usd: number | null; funds_moved_dismissed_at: number | null; funds_moved_dismissed_usd: number | null };
export type FlagState = { flag: 0 | 1; dismissedAt: number | null; dismissedUsd: number | null; keptDismissed: boolean };

/**
 * The funds-moved flag after a revaluation at `nowUsd`, from the target's current state:
 *  - never raised for mitigated or not-affected targets, or under $1 at open (a dismissal is kept as it is);
 *  - a value back at 10% of open or more clears it and lifts a dismissal, so a later fall raises it again;
 *  - a value under 10% of open raises it, unless a responder dismissed it: then it comes back only when the value
 *    falls by more than 90% from its value at dismissal (another move of funds), which lifts the dismissal.
 */
export function nextFlag(t: FlagInput, nowUsd: number): FlagState {
  const kept = { dismissedAt: t.funds_moved_dismissed_at ?? null, dismissedUsd: t.funds_moved_dismissed_usd ?? null };
  if (t.status === 'mitigated' || t.status === 'not-affected' || t.value_open_usd === null || t.value_open_usd < MIN_OPEN_USD) return { flag: 0, ...kept, keptDismissed: false };
  if (!isFundsMovedCandidate(t.status, t.value_open_usd, nowUsd)) return { flag: 0, dismissedAt: null, dismissedUsd: null, keptDismissed: false };
  if (kept.dismissedAt === null) return { flag: 1, ...kept, keptDismissed: false };
  const ref = kept.dismissedUsd;
  if (ref !== null && ref >= MIN_OPEN_USD && nowUsd < ref * FUNDS_MOVED_RATIO) return { flag: 1, dismissedAt: null, dismissedUsd: null, keptDismissed: false };
  return { flag: 0, ...kept, keptDismissed: true };
}

type Current = FlagInput & { funds_moved_flag: number; value_open_block: number | null };

/**
 * Value the case's targets at `block` ('latest' or a block number, which needs a single-chain case), store the
 * values and flags, and append one 'revalue' entry. Chains that fail are reported and skipped; a cancelled run
 * stores what it valued before it stopped. A value the core could not complete, or that some valuation adapter did not
 * answer for, is incomplete: not stored, never flagged (`incomplete`). A target with no value at open gets one here: a
 * list row whose committed value was incomplete from its value at the list's block (valued first, at that block;
 * flagged against this run's value; still incomplete there: `openPending`), a target added by address from this run's
 * value (not flagged by this run).
 */
export async function revalueCase(caseId: string, block: 'latest' | number, ctx: RevalueCtx = {}, deps: RevalueDeps = DEFAULT_DEPS): Promise<RevalueResult> {
  const c = getCase(caseId);
  if (!c) throw new Error('No such case');
  if (c.status === 'closed') throw new Error(CLOSED_MESSAGE);
  const rows = stmt('SELECT chain_id, address, value_open_usd, value_open_block FROM cases_targets WHERE case_id = ? ORDER BY chain_id, rank IS NULL, rank, address').all(caseId) as {
    chain_id: number;
    address: string;
    value_open_usd: number | null;
    value_open_block: number | null;
  }[];
  const byChain = new Map<number, string[]>();
  for (const r of rows) byChain.set(r.chain_id, [...(byChain.get(r.chain_id) ?? []), r.address]);
  if (typeof block === 'number' && byChain.size > 1) throw new Error(MULTI_CHAIN_MESSAGE);
  // List rows whose committed value was incomplete: valued at the list's block for their value at open.
  const openAt = new Map<string, string[]>();
  for (const r of rows)
    if (r.value_open_usd === null && r.value_open_block !== null) openAt.set(`${r.chain_id}:${r.value_open_block}`, [...(openAt.get(`${r.chain_id}:${r.value_open_block}`) ?? []), r.address]);

  const warnings: string[] = [];
  const values = new Map<string, { usd: number; block: number }>();
  const openValues = new Map<string, { usd: number; block: number }>();
  const incompleteNow = new Set<string>();
  const blocks: Record<string, number | null> = {};
  const total = rows.length + [...openAt.values()].reduce((n, l) => n + l.length, 0);
  let done = 0;
  let failed = 0;
  ctx.progress?.(0, total, 'valuing targets');

  /** Value `addrs` of a chain at `at` in chunks; complete values go to `into`, incomplete ones to `partial`. */
  const valueInto = async (
    chainId: number,
    addrs: string[],
    at0: number | 'latest',
    into: Map<string, { usd: number; block: number }>,
    partial: Set<string>,
    count: { failed: number },
  ): Promise<{ at: number | 'latest'; stored: number }> => {
    // One block per chain: the first chunk that gets values resolves 'latest', and every later chunk of this chain is
    // valued at that same block (otherwise each chunk could land on a newer head).
    let at = at0;
    let stored = 0;
    let offBlock = 0;
    for (const part of chunk(addrs, CHUNK)) {
      if (ctx.signal?.aborted) break;
      try {
        const v = await deps.value(chainId, part, at, { tokenSelf: true, maxAgeSec: LATEST_MAX_AGE_SEC });
        for (const w of v.warnings) if (!warnings.includes(w)) warnings.push(w);
        if (at === 'latest') {
          const first = v.block ?? part.map((a) => v.values.get(a)?.block).find((b) => typeof b === 'number') ?? null;
          if (first !== null) at = first;
        }
        for (const a of part) {
          const x = v.values.get(a);
          if (!x || x.block !== at) {
            count.failed++;
            if (x) offBlock++;
            continue;
          }
          if (v.incomplete?.has(a)) {
            partial.add(targetKey(chainId, a));
            continue;
          }
          // The query's rule for a row's totalUsd (the value at open): adapters' assets count as held value, and value
          // at risk is the larger of held and issued.
          const extra = (v.extras.get(a) ?? []).reduce((s, e) => s + e.usd, 0);
          into.set(targetKey(chainId, a), { usd: valueAtRisk(x.heldUsd + extra, x.tokenUsd), block: x.block });
          stored++;
        }
      } catch (e) {
        count.failed += part.length;
        warnings.push(`valuation failed for ${part.length} targets on chain ${chainId}: ${msg(e)}`);
      }
      done += part.length;
      ctx.progress?.(done, total, `chain ${chainId}`);
    }
    if (offBlock) warnings.push(`${offBlock} values on chain ${chainId} came back at another block than ${String(at)}; those targets were left as they were`);
    return { at, stored };
  };

  const mainCount = { failed: 0 };
  const resolved = new Map<number, number>();
  for (const [chainId, addrs] of byChain) {
    blocks[String(chainId)] = null;
    try {
      getChain(chainId);
    } catch {
      warnings.push(`chain ${chainId} is not in the chain registry; ${addrs.length} targets skipped`);
      mainCount.failed += addrs.length;
      done += addrs.length;
      continue;
    }
    const r = await valueInto(chainId, addrs, block, values, incompleteNow, mainCount);
    if (r.stored && typeof r.at === 'number') {
      blocks[String(chainId)] = r.at;
      resolved.set(chainId, r.at);
    } else if (typeof r.at === 'number') resolved.set(chainId, r.at);
  }
  failed = mainCount.failed;

  // Values at open at the list's block, for list rows whose committed value was incomplete (the same values when this
  // run is at that block).
  const openIncomplete = new Set<string>();
  for (const [k, addrs] of openAt) {
    if (ctx.signal?.aborted) break;
    const chainId = Number(k.slice(0, k.indexOf(':')));
    const at = Number(k.slice(k.indexOf(':') + 1));
    if (resolved.get(chainId) === at) {
      for (const a of addrs) {
        const key = targetKey(chainId, a);
        const v = values.get(key);
        if (v) openValues.set(key, v);
        else openIncomplete.add(key);
      }
      done += addrs.length;
      continue;
    }
    try {
      getChain(chainId);
    } catch {
      done += addrs.length;
      continue;
    }
    const partial = new Set<string>();
    await valueInto(chainId, addrs, at, openValues, partial, { failed: 0 });
    for (const a of addrs) if (!openValues.has(targetKey(chainId, a))) openIncomplete.add(targetKey(chainId, a));
  }
  const aborted = !!ctx.signal?.aborted;

  let revalued = 0;
  let flagged = 0;
  let newlyFlagged = 0;
  let dismissed = 0;
  let openFilled = 0;
  let openPending = 0;
  let openUsd = 0;
  let nowUsd = 0;
  const at = now();
  tx(() => {
    // Re-read the case and every target here, inside the write transaction: responders keep working while the values
    // are fetched, and their changes (a target mitigated, a flag dismissed, the case closed) win over the state this
    // run started from.
    const cur = getCase(caseId);
    if (!cur) throw new Error('No such case');
    if (cur.status === 'closed') throw new Error('The case was closed while it was being revalued, so nothing was stored. Reopen it to revalue.');
    const sel = stmt(
      'SELECT status, value_open_usd, value_open_block, funds_moved_flag, funds_moved_dismissed_at, funds_moved_dismissed_usd FROM cases_targets WHERE case_id = ? AND chain_id = ? AND address = ?',
    );
    const upd = stmt(
      `UPDATE cases_targets SET value_latest_usd = ?, value_latest_block = ?, value_latest_at = ?, funds_moved_flag = ?, funds_moved_dismissed_at = ?, funds_moved_dismissed_usd = ?,
         value_open_usd = ?, value_open_block = ?
       WHERE case_id = ? AND chain_id = ? AND address = ?`,
    );
    const updOpen = stmt('UPDATE cases_targets SET value_open_usd = ?, value_open_block = ? WHERE case_id = ? AND chain_id = ? AND address = ? AND value_open_usd IS NULL');
    for (const r of rows) {
      const key = targetKey(r.chain_id, r.address);
      const v = values.get(key);
      const o = openValues.get(key);
      const t = sel.get(caseId, r.chain_id, r.address) as Current | undefined;
      if (!t) continue;
      // The value at open, when the target has none yet: at the list's block for a list row (from the open pass),
      // from this run for a target added by address (which this run then does not flag).
      let open = t.value_open_usd;
      let openBlock = t.value_open_block;
      let fromThisRun = false;
      if (open === null) {
        if (openBlock !== null) {
          if (o) open = o.usd;
          else openPending++;
        } else if (v) {
          open = v.usd;
          openBlock = v.block;
          fromThisRun = true;
        }
        if (open !== null) openFilled++;
      }
      if (!v) {
        // Nothing stored for now (failed, or incomplete), but a value at open found at the list's block is kept.
        if (open !== null && t.value_open_usd === null) updOpen.run(open, openBlock, caseId, r.chain_id, r.address);
        continue;
      }
      const f: FlagState =
        open === null || fromThisRun
          ? { flag: 0, dismissedAt: t.funds_moved_dismissed_at ?? null, dismissedUsd: t.funds_moved_dismissed_usd ?? null, keptDismissed: false }
          : nextFlag({ ...t, value_open_usd: open }, v.usd);
      revalued++;
      if (f.flag) flagged++;
      if (f.flag && !t.funds_moved_flag) newlyFlagged++;
      if (f.keptDismissed) dismissed++;
      if (open !== null) {
        openUsd += open;
        nowUsd += v.usd;
      }
      upd.run(v.usd, v.block, at, f.flag, f.dismissedAt, f.dismissedUsd, open, openBlock, caseId, r.chain_id, r.address);
    }
    appendLog(caseId, {
      kind: 'revalue',
      actor: ctx.actor ?? 'job:cases:revalue',
      at,
      body: {
        requested: block,
        blocks,
        targets: rows.length,
        revalued,
        failed,
        // value at open vs now, over the targets valued in this run that have a value at open
        openUsd: Math.round(openUsd),
        nowUsd: Math.round(nowUsd),
        fundsMovedCandidates: flagged,
        dismissedCandidates: dismissed || undefined,
        openValuesSet: openFilled || undefined,
        // values only partly known (a read, price or cap the core did not get, or an adapter that did not answer): not
        // stored, asked again next time
        incomplete: incompleteNow.size || undefined,
        openPending: openPending || undefined,
        aborted: aborted || undefined,
      },
    });
  });
  if (incompleteNow.size)
    warnings.push(
      `${incompleteNow.size} targets' values were incomplete (a balance or supply read the RPC did not answer, an own-supply price or cap, or a valuation adapter that did not answer for them this time): they were left as they were and are asked again by the next revalue`,
    );
  if (openPending)
    warnings.push(
      `${openPending} targets still have no value at open: their value at the list's block is incomplete or could not be read (a balance or supply read the RPC did not answer, or a valuation adapter that did not answer for them); the next revalue tries again`,
    );
  ctx.log?.(
    `revalued ${revalued} of ${rows.length} targets; ${flagged} funds-moved candidates (${newlyFlagged} new${dismissed ? `, ${dismissed} more dismissed` : ''})${openFilled ? `; value at open set for ${openFilled}` : ''}${incompleteNow.size ? `; ${incompleteNow.size} incomplete` : ''}${openPending ? `; ${openPending} still without a value at open` : ''}${failed ? `; ${failed} failed` : ''}`,
  );
  return { caseId, targets: rows.length, revalued, failed, flagged, newlyFlagged, dismissed, openFilled, incomplete: incompleteNow.size, openPending, openUsd, nowUsd, blocks, aborted, warnings };
}

/** Job params: { caseId, block?: 'latest' | number } (numeric strings accepted). */
export function normalizeRevalueParams(p: any): { caseId: unknown; block: unknown } {
  const b = p?.block;
  const block = b === undefined || b === null || b === '' || b === 'latest' ? 'latest' : typeof b === 'string' && /^\d+$/.test(b.trim()) ? Number(b.trim()) : b;
  return { ...p, caseId: p?.caseId, block };
}

/**
 * Checked when the job is submitted (so the API and the CLI answer at once instead of queueing a job that fails):
 * the params, the case exists and is not closed, it has targets, and a block number goes with a single-chain case.
 */
export function validateRevalueParams(p: any): string[] {
  const errs: string[] = [];
  for (const k of Object.keys(p ?? {})) if (k !== 'caseId' && k !== 'block') errs.push('unknown param (allowed: caseId, block)');
  const blockOk = p?.block === 'latest' || (Number.isInteger(p?.block) && p.block >= 0 && p.block <= 1e10);
  if (!blockOk) errs.push('block must be "latest" or a block number');
  if (typeof p?.caseId !== 'string' || !CASE_ID_RE.test(p.caseId)) errs.push('caseId must be a case id (case_ + 16 characters)');
  else {
    const c = getCase(p.caseId);
    if (!c) errs.push('No such case');
    else {
      if (c.status === 'closed') errs.push(CLOSED_MESSAGE);
      const t = stmt('SELECT COUNT(*) n, COUNT(DISTINCT chain_id) chains FROM cases_targets WHERE case_id = ?').get(c.id) as { n: number; chains: number };
      if (!t.n) errs.push('This case has no targets to revalue yet');
      else if (blockOk && typeof p.block === 'number' && t.chains > 1) errs.push(MULTI_CHAIN_MESSAGE);
    }
  }
  return [...new Set(errs)];
}

/** 'the latest block' or 'block N'. */
export const blockLabel = (b: unknown): string => (b === undefined || b === null || b === 'latest' ? 'the latest block' : `block ${String(b)}`);

/**
 * One revalue runs per case at a time (the job key is the case id). When a request was deduplicated onto the job
 * already queued or running, this is the conflict to report if that job values another block than the one asked
 * for (null when it is the same request).
 */
export function dedupeConflict(job: { id: string; status: string; params: unknown } | null, block: unknown): string | null {
  if (!job) return null;
  const other = (job.params as { block?: unknown } | null)?.block ?? 'latest';
  if (String(other) === String(block ?? 'latest')) return null;
  return `A revalue of this case at ${blockLabel(other)} is already ${job.status} (job ${job.id}). Wait for it or cancel it, then revalue at ${blockLabel(block)}.`;
}
