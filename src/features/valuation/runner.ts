/**
 * What every valuation adapter of this feature shares:
 *
 *  - runAdapter(): the registered value() function. It reads this feature's own cache (valuation_assets, by exact
 *    block, which also keeps the price provenance the core does not store), runs the adapter for the rest, caches
 *    complete results, then drops tokens already counted for each address and converts to the core's AssetOut. It
 *    never throws (except AdapterUnavailable: the adapter cannot run on this chain at all): an adapter failure is
 *    logged and whatever is cached is still returned. Addresses it did not get to are never handed to the core as
 *    "holds nothing" (see runAdapter).
 *  - classify(): "does this address answer the adapter's interface?", probed once per group of identical code (the
 *    contracts table's code hash, plus the implementation for storage-based proxies) instead of once per address.
 *  - replay(): what the adapters reported for an address at a block, rebuilt from the cache in adapter order with the
 *    same dedupe the core applies (used by the 'valuation' enricher and the explain route).
 *
 * Works with both adapter contexts: { countedTokens, timestamp, signal } and the newer one that adds
 * countedFor(address) (per-address dedupe) and deadline.
 */
import type { AssetOut, CostCtx } from '../../core/registry.ts';
import { now, stmt } from '../../db/db.ts';
import { redact } from '../../config.ts';
import { tokensFor } from '../../value/tokens.ts';
import { log } from '../../util/log.ts';
import { chunk } from './async.ts';
import { isAddress, multicall, NATIVE_PLACEHOLDERS, type Call, type Res } from './evm.ts';
import { loadAssets, loadProbes, pruneRecent, RECENT_SEC, saveAssets, saveProbes, type Probe } from './store.ts';
import { ADAPTER_IDS, debugOn, LIVE_SEC, type AdapterId, type AssetDetail, type At, type Budget } from './types.ts';

export type RunResult = Map<string, { assets: AssetDetail[]; complete: boolean }>;

/**
 * How an adapter run was asked for: a query (bounded) or the warm job (exhaustive: look at every address); and who
 * waits for it (the core's AdapterCtx.priority: 'background' for jobs, schedules and replays, so their lookups leave
 * shared reserves such as the Blockscout PRO credit reserve alone; an older core that does not say is taken as a query,
 * 'interactive').
 */
export type RunMode = {
  exhaustive?: boolean;
  priority?: 'interactive' | 'background';
  /**
   * What the caller may spend (the core's AdapterCtx.cost; absent: exempt, as for the CLI, jobs and an older core). A
   * lookup that spends a shared quota for a caller who is not exempt is taken from it first (holdings: PRO lookups).
   */
  cost?: CostCtx;
};

export type AdapterImpl = {
  id: AdapterId;
  /**
   * Bounded by design (registered with the core as ValuationAdapter.bounded): it looks at a limited number of addresses
   * per query and leaves the rest for later on most queries of a large list (holdings). A caller that runs a query again
   * until its values settle (replays) does not wait for it, and reports what it did not get to apart.
   */
  bounded?: boolean;
  /**
   * Narrow the addresses this adapter looks at. `chosen` are looked at now; `later` are left for another time (holdings:
   * past the top N of a query); every other address is deliberately not valued by this adapter (holdings: pools,
   * pairs and vaults, which their own adapters value) and answered as holding nothing. Default: all chosen.
   */
  select?: (at: At, addresses: string[], mode: RunMode) => { chosen: string[]; later: string[] };
  /**
   * Value addresses that have no cached output. Leave out addresses that are not of this kind; mark an address
   * incomplete (complete: false) when part of its answer is missing (RPC failure, budget, not looked at), so it is
   * neither cached nor handed to the core as holding nothing.
   */
  run: (at: At, addresses: string[], budget: Budget, mode: RunMode) => Promise<RunResult>;
  /**
   * Why this adapter cannot run on a chain at all, as configured (no network): what its AdapterUnavailable would say
   * with `unavailable` set; null when it can, or when it is only out for now. The enricher and explain leave such an
   * adapter out of "not looked at this time" (asking again does not fill it in).
   */
  unavailableOn?: (chainId: number) => string | null;
};

/**
 * Thrown by an adapter that cannot look anything up on a chain: the core shows the message. `lasting`: it cannot run
 * there at all as configured (holdings with no Blockscout route to the chain: no key and a public instance that
 * challenges API clients, or the key's plan lacks the chain; or holdings turned off), so the error carries the core's
 * `unavailable: true` (ValuationAdapter.value): the core lists it in ChainValuation.unavailable and readers comparing
 * values over time leave it out there. Otherwise it is out only for now (a rate-limit park, a failing host, the credit
 * reserve, the background budget, a refused key): a failure of this call, whose addresses are valued again next time.
 */
export class AdapterUnavailable extends Error {
  /** The core's marker: the adapter cannot run on this chain at all, as configured (see the class comment). */
  unavailable: boolean;
  constructor(message: string, opts: { lasting?: boolean } = {}) {
    super(message);
    this.name = 'AdapterUnavailable';
    this.unavailable = opts.lasting === true;
  }
}

/** The adapter context, old or new shape. */
export type Ctx = {
  countedTokens: Set<string>;
  countedFor?: (address: string) => ReadonlySet<string>;
  timestamp: number;
  signal?: AbortSignal;
  deadline?: number;
  /** The core's AdapterCtx.skip(): addresses not looked at this time, so the core does not cache them. */
  skip?: (addresses: string[]) => void;
  /** The core's AdapterCtx.priority: who waits for the values (see RunMode). */
  priority?: 'interactive' | 'background';
  /** The core's AdapterCtx.cost: what the caller may spend (holdings takes its PRO lookups from it; see RunMode.cost). */
  cost?: CostCtx;
};

/**
 * Does the core pass ctx.skip() to valuation adapters? Read from the registry's capability list (ADAPTER_CTX_FIELDS);
 * false on an older core without it. Decides at load time whether the bounded holdings adapter is on by default (see
 * holdings.ts).
 */
export function coreSupportsSkip(registry: Record<string, unknown>): boolean {
  const fields = registry.ADAPTER_CTX_FIELDS;
  return Array.isArray(fields) && fields.includes('skip');
}

/** Without a deadline from the core, each adapter stops starting new work after this long (the core allows 30 s). */
export const ADAPTER_BUDGET_MS = 24_000;
/** Stop starting new work this long before the core's deadline, to answer in time. */
const DEADLINE_MARGIN_MS = 4_000;

export const atFor = (chainId: number, block: number, timestamp: number): At => {
  const age = now() - timestamp;
  return { chainId, block, timestamp, recent: age < RECENT_SEC, live: age <= LIVE_SEC };
};

/** Tokens the core values itself on a chain (native placeholders and the core token list). */
export function baseCounted(chainId: number): Set<string> {
  return new Set([...NATIVE_PLACEHOLDERS, ...tokensFor(chainId).map((t) => t.address.toLowerCase())]);
}

/* ------------------------------------------------------------------------------------------------- reporting */

/** An adapter asset as it should be counted, given what is already counted for the address; null when nothing new. */
export function reportable(d: AssetDetail, counted: ReadonlySet<string>): AssetDetail | null {
  if (!d.position && counted.has(d.token)) return null;
  if (d.idle && d.idle.amount > 0 && counted.has(d.idle.token) && d.amount > 0) {
    const amount = Math.max(0, d.amount - d.idle.amount);
    const usd = d.usd * (amount / d.amount);
    return { ...d, amount, usd, note: `${d.note ? `${d.note}; ` : ''}idle balance counted by the core` };
  }
  return d;
}

export const toAssetOut = (d: AssetDetail): AssetOut =>
  d.position ? { symbol: d.symbol, amount: d.amount, usd: d.usd, source: d.adapter } : { symbol: d.symbol, amount: d.amount, usd: d.usd, token: d.token, source: d.adapter };

/** Wait until the signal aborts (or, as a fallback, `until` passes). */
function waitForAbort(signal: AbortSignal | undefined, until: number): Promise<void> {
  return new Promise((resolve) => {
    if (!signal || signal.aborted) return resolve();
    const t = setTimeout(done, Math.max(0, until - Date.now()));
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * The value() the core calls: cache, run, dedupe, convert. `details` (optional) receives what was reported per
 * address, with provenance.
 *
 * The core caches a complete answer for every address it asked, an absent address meaning "holds nothing", forever
 * for a historical block. So an address this adapter did not get to (left for later by select(), not finished in the
 * time budget, an RPC failure) must never be in a complete answer:
 *  - with the core's ctx.skip(), those addresses are handed to skip() and the answer is returned at once;
 *  - without it, under a core deadline, the answer is held until the core gives up waiting (its abort), so the core
 *    takes it as partial and stores only the addresses in it (the cost: the query waits for the deadline);
 *  - without a core deadline (the warm job, direct calls), the answer is returned as it is (nothing is cached for
 *    those addresses here either).
 */
export async function runAdapter(
  impl: AdapterImpl,
  chainId: number,
  addresses: string[],
  block: number,
  ctx: Ctx,
  opts: { budgetMs?: number; details?: Map<string, AssetDetail[]>; holdPartial?: boolean; mode?: RunMode } = {},
): Promise<Map<string, AssetOut[]>> {
  const out = new Map<string, AssetOut[]>();
  const tStart = Date.now();
  const at = atFor(chainId, block, ctx.timestamp);
  const mode: RunMode = {
    ...opts.mode,
    priority: opts.mode?.priority ?? (ctx.priority === 'background' || ctx.priority === 'interactive' ? ctx.priority : undefined),
    cost: opts.mode?.cost ?? (ctx.cost && typeof ctx.cost.take === 'function' ? ctx.cost : undefined),
  };
  const coreDeadline = typeof ctx.deadline === 'number' && Number.isFinite(ctx.deadline) ? ctx.deadline : null;
  const deadline = coreDeadline !== null ? coreDeadline - DEADLINE_MARGIN_MS : Date.now() + (opts.budgetMs ?? ADAPTER_BUDGET_MS);
  const budget: Budget = { signal: ctx.signal, deadline };
  const addrs = [...new Set(addresses.map((a) => String(a).toLowerCase()))].filter(isAddress);
  if (!addrs.length) return out;
  try {
    pruneRecent();
  } catch {
    /* housekeeping only */
  }
  let cached = new Map<string, AssetDetail[]>();
  let fresh: RunResult = new Map();
  let failed = false;
  let chosen: string[] = [];
  let later: string[] = [];
  // Every address until select() and the cache read say otherwise: a run that fails before then (a database error in
  // select) leaves every address unfinished, never answered as holding nothing.
  let missing: string[] = addrs;
  try {
    const sel = impl.select ? impl.select(at, addrs, mode) : { chosen: addrs, later: [] };
    chosen = sel.chosen;
    later = sel.later;
    cached = loadAssets(at, impl.id, chosen);
    missing = chosen.filter((a) => !cached.has(a));
    if (missing.length && ctx.signal?.aborted) failed = true;
    else if (missing.length) fresh = await impl.run(at, missing, budget, mode);
  } catch (e) {
    if (e instanceof AdapterUnavailable) throw e;
    failed = true;
    log.warn(`valuation adapter ${impl.id} on chain ${chainId}: ${redact((e as Error)?.message ?? e).slice(0, 300)}`);
  }
  try {
    saveAssets(at, impl.id, new Map([...fresh].filter(([, r]) => r.complete).map(([a, r]) => [a, r.assets])));
  } catch (e) {
    log.warn(`valuation adapter ${impl.id}: cache write failed: ${redact((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  const all = new Map<string, AssetDetail[]>(cached);
  for (const [a, r] of fresh) all.set(a, r.assets);
  for (const [a, list] of all) {
    const counted = new Set(ctx.countedFor ? ctx.countedFor(a) : ctx.countedTokens);
    const reported: AssetDetail[] = [];
    for (const d of list) {
      const r = reportable(d, counted);
      if (!r) continue;
      reported.push(r);
      if (!r.position) counted.add(r.token); // one asset per token per address
    }
    if (!reported.length) continue;
    opts.details?.set(a, reported);
    const priced = reported.filter((d) => d.usd > 0);
    if (priced.length) out.set(a, priced.map(toAssetOut));
  }
  // Not looked at, or not finished: left for later. A failed run leaves every address it was given unfinished.
  const unfinished = failed ? missing.filter((a) => !fresh.get(a)?.complete) : missing.filter((a) => fresh.get(a)?.complete === false);
  const gaps = [...new Set([...later, ...unfinished])];
  if (debugOn())
    log.info(
      `valuation adapter ${impl.id}: ${addrs.length} asked, ${chosen.length} chosen (${later.length} left for later), ${cached.size} cached, ${fresh.size} run (${unfinished.length} unfinished), ${out.size} with value, ${Date.now() - tStart} ms${gaps.length ? `; e.g. ${gaps.slice(0, 3).join(', ')}` : ''}`,
    );
  if (!gaps.length) return out;
  for (const a of gaps) out.delete(a);
  if (typeof ctx.skip === 'function') {
    // The core is told which addresses were not finished: answer now, and those are asked again next time.
    ctx.skip(gaps);
  } else if (coreDeadline !== null && opts.holdPartial !== false) {
    // Answer only after the core gave up waiting (its abort), so it takes this as a partial answer and stores just
    // the addresses returned: the unfinished ones are asked again next time instead of being cached as "nothing".
    await waitForAbort(ctx.signal, coreDeadline + 1_000);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------- replay */

/**
 * What this feature's adapters count for each address at `at`, rebuilt from the cache in adapter order with the
 * core's dedupe (its own tokens first, then each adapter's per address). Addresses with nothing are left out.
 */
export function replay(at: At, addresses: string[], order: readonly string[] = ADAPTER_IDS): Map<string, AssetDetail[]> {
  const out = new Map<string, AssetDetail[]>();
  const base = baseCounted(at.chainId);
  const counted = new Map<string, Set<string>>();
  for (const id of order) {
    for (const [a, list] of loadAssets(at, id, addresses)) {
      const seen = counted.get(a) ?? new Set(base);
      counted.set(a, seen);
      for (const d of list) {
        const r = reportable(d, seen);
        if (!r) continue;
        if (!r.position) seen.add(r.token);
        const prev = out.get(a);
        if (prev) prev.push(r);
        else out.set(a, [r]);
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------- classification */

/**
 * Group key per address: its code hash, with the implementation for storage-based proxies (EIP-1967, beacon, ...),
 * whose identical bytecode runs different code. EIP-1167 clones embed their target, so the hash alone is enough.
 * Addresses the index does not know (or without a code hash) are their own group.
 */
export function groupKeys(chainId: number, addresses: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of chunk(addresses, 400)) {
    const rows = stmt(`SELECT address, code_hash, proxy_kind, implementation FROM contracts WHERE chain_id = ? AND address IN (${part.map(() => '?').join(',')})`).all(
      chainId,
      ...part,
    ) as { address: string; code_hash: string | null; proxy_kind: string | null; implementation: string | null }[];
    for (const r of rows)
      if (r.code_hash) out.set(r.address, r.proxy_kind && r.proxy_kind !== 'eip1167' ? `${r.code_hash}|${r.implementation ?? ''}` : r.code_hash);
  }
  for (const a of addresses) if (!out.has(a)) out.set(a, `addr:${a}`);
  return out;
}

/**
 * Core value at risk of addresses at a block (max(held, own supply), from the core's valuation cache), used to pick
 * probe samples and the addresses holdings looks at first.
 */
export function coreValues(chainId: number, block: number, addresses: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of chunk(addresses, 400)) {
    const rows = stmt(
      `SELECT address, MAX(MAX(held_usd, token_usd)) AS v FROM valuations WHERE chain_id = ? AND block = ? AND address IN (${part.map(() => '?').join(',')}) GROUP BY address`,
    ).all(chainId, block, ...part) as { address: string; v: number }[];
    for (const r of rows) out.set(r.address, r.v);
  }
  return out;
}

/** A probe verdict: ok (with an optional detail), not (definitive: the code lacks the interface), or null (cannot tell). */
export type Verdict = { ok: true; detail?: string } | { ok: false } | null;

/**
 * Members of `addresses` that implement an adapter's interface, with the probe detail. One sample per group answers
 * for the group; a sample that cannot tell (no code at this block, or a fallback that returns nothing) is followed by
 * up to two more samples. Definitive answers are cached per group. `unknown` lists addresses whose group could not
 * be probed (RPC failure): their answer is incomplete. `rejected` lists addresses whose group definitively lacks the
 * interface (a group no sample could tell about is in neither set).
 */
export async function classify(
  at: At,
  adapter: string,
  addresses: string[],
  probe: (address: string) => Call[],
  judge: (res: Res[]) => Verdict,
  budget: Budget,
): Promise<{ members: Map<string, string | null>; unknown: Set<string>; rejected: Set<string> }> {
  const members = new Map<string, string | null>();
  const unknown = new Set<string>();
  const rejected = new Set<string>();
  if (!addresses.length) return { members, unknown, rejected };
  const tc = Date.now();
  const keys = groupKeys(at.chainId, addresses);
  const groups = new Map<string, string[]>();
  for (const a of addresses) {
    const k = keys.get(a)!;
    const g = groups.get(k);
    if (g) g.push(a);
    else groups.set(k, [a]);
  }
  const verdicts = loadProbes(at.chainId, adapter, [...groups.keys()]);
  let pending = [...groups.keys()].filter((k) => !verdicts.has(k));
  const failedGroups = new Set<string>();
  if (pending.length) {
    // Samples: addresses the core found value at this block first (they exist at this block), then the rest.
    const value = coreValues(at.chainId, at.block, pending.flatMap((k) => groups.get(k)!.slice(0, 50)));
    const samples = new Map(pending.map((k) => [k, [...groups.get(k)!].sort((x, y) => (value.get(y) ?? 0) - (value.get(x) ?? 0)).slice(0, 3)]));
    const n = probe(addresses[0]).length;
    const fresh = new Map<string, Probe>();
    for (let round = 0; round < 3 && pending.length && !budget.signal?.aborted; round++) {
      const asked = pending.filter((k) => samples.get(k)![round]);
      const res = await multicall(at.chainId, asked.flatMap((k) => probe(samples.get(k)![round])), at.block, { signal: budget.signal });
      const still: string[] = [];
      asked.forEach((k, i) => {
        const slice = res.slice(i * n, (i + 1) * n);
        if (slice.some((r) => r === null)) {
          failedGroups.add(k);
          return;
        }
        const v = judge(slice);
        if (v === null) still.push(k);
        else {
          const p: Probe = { ok: v.ok, detail: v.ok ? (v.detail ?? null) : null };
          verdicts.set(k, p);
          fresh.set(k, p);
        }
      });
      pending = still;
    }
    // Stopped before every group was asked: those groups are unknown (asked again), never "not of this kind".
    if (budget.signal?.aborted) for (const k of pending) failedGroups.add(k);
    saveProbes(at.chainId, adapter, fresh);
    if (debugOn()) log.info(`valuation ${adapter}: probed ${fresh.size} code groups (${groups.size} groups, ${addresses.length} addresses) in ${Date.now() - tc} ms`);
  }
  for (const [k, list] of groups) {
    const v = verdicts.get(k);
    if (v?.ok) for (const a of list) members.set(a, v.detail);
    else if (v) for (const a of list) rejected.add(a);
    else if (failedGroups.has(k)) for (const a of list) unknown.add(a);
  }
  return { members, unknown, rejected };
}

/** The usual judge: ok() decides; otherwise any success with empty data means "cannot tell", and the rest "not". */
export function judgeWith(ok: (res: Res[]) => string | true | false): (res: Res[]) => Verdict {
  return (res) => {
    if (res.some((r) => r === null)) return null;
    const v = ok(res);
    if (v !== false) return v === true ? { ok: true } : { ok: true, detail: v };
    if (res.some((r) => r!.ok && r!.data === '0x')) return null;
    return { ok: false };
  };
}

/** Lists of `size` addresses at most, so one adapter never builds an unbounded call list. */
export const batches = <T>(items: T[], size: number): T[][] => chunk(items, size);
