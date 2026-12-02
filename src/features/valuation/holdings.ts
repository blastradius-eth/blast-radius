/**
 * 'holdings' valuation adapter: what else does an address hold? The core reads ~40 major tokens; long-tail tokens
 * (alETH, msETH, protocol tokens, LP and vault shares) are invisible to it.
 *
 *  1. Look at most N addresses per query (BLAST_VALUATION_HOLDINGS_MAX, default 200) that need a Blockscout lookup,
 *     skipping Curve pools, V2 pairs and vaults (the structural adapters value those), ranked by the value the core
 *     already found at this block, then verified non-clone contracts first. Addresses whose lookup is cached are
 *     answered on top of that (up to CACHED_FACTOR x N: they cost balance reads only). Members of a clone family whose
 *     looked-up members (BARREN_SAMPLE of them, in this query or an earlier one) hold no ERC-20 at all are not looked
 *     up. The rest are left for later, never answered as "holds nothing".
 *  2. Discover the ERC-20s each one holds from Blockscout (GET /api/v2/addresses/<address>/token-balances through the
 *     core client, src/sources/blockscout.ts: the chain's keyless instance or the PRO API, whichever route the chain
 *     takes; saved as 'blockscout' or 'blockscout-pro' after the route that answered), cached per address for 6 hours.
 *     A list larger than 4 MB is not asked for again for an hour (on any route) and the address stays "not looked at".
 *     Blockscout reports current balances, so a token held at the query's block but sold since is a known miss. In the
 *     server a query looks up for about INLINE_DISCOVERY_MS only, ahead of the background service, and hands every
 *     other address it wanted (left for later included) to that service, so the next query answers from the cache.
 *  3. Read balanceOf(address) of each discovered token at the query's block through Multicall3, and price the
 *     non-zero ones (DefiLlama, LP / vault derivation, DEX pools). Unpriced tokens (spam, dust) stay at $0.
 *
 * Being bounded (N per query, a time budget, Blockscout's rate), it leaves addresses for later on almost every query,
 * so it registers as bounded (ValuationAdapter.bounded): a replay does not run its query again to wait for it, and
 * reports what it did not get to apart.
 * The core caches an address missing from a complete answer as holding nothing, so the adapter needs the core's
 * ctx.skip() to say "not looked at": it is registered by default only when the core has it (see holdingsOn). Without
 * it, BLAST_VALUATION_HOLDINGS_MAX=N turns it on anyway, and queries then wait for the adapter deadline whenever
 * addresses are left for later (the core keeps the answer as partial).
 *
 * Cost: a lookup through the PRO API (api.blockscout.com: about 20 of the key's credits) for a caller who is not exempt
 * from cost limits (an API-token reader's query or explain; the core's ctx.cost) is taken from that caller's budget
 * 'valuation:holdings-pro' (BLAST_VALUATION_HOLDINGS_PRO_PER_MINUTE a minute): before it when the chain's route starts
 * at PRO (Arbitrum always), after it when a fallback answered there. Once the budget says no, the query looks nothing
 * more up: the rest is left for later (skip), never "holds nothing". Exempt callers (the CLI, jobs, the admin, a plain
 * local server) are not counted.
 */
import { redact } from '../../config.ts';
import { getChain } from '../../chains.ts';
import { BlockscoutError, blockscoutGet, blockscoutRoute, type BlockscoutPriority } from '../../sources/blockscout.ts';
import { stmt } from '../../db/db.ts';
import { log } from '../../util/log.ts';
import { chunk, mapLimit, Pacer, sleep } from './async.ts';
import { call, cleanSymbol, encAddr, isAddress, multicall, scale, SEL, tokenMeta, word } from './evm.ts';
import { priceTokens, valueOf } from './pricing.ts';
import { AdapterUnavailable, baseCounted, coreValues, groupKeys, type AdapterImpl, type RunMode, type RunResult } from './runner.ts';
import { groupHoldings, HOLDINGS_TTL_SEC, loadHoldings, saveHoldings, structuralAddresses, type HeldToken } from './store.ts';
import { debugOn, type AssetDetail, type At, type Budget } from './types.ts';

export const DEFAULT_HOLDINGS_MAX = 200;
/** Tokens kept per address from Blockscout (the ones it knows a market for first, then by holder count). */
export const TOKENS_PER_ADDRESS = 50;
/** Without the background service (CLI, tests): share of the adapter's time budget spent on Blockscout discovery. */
const DISCOVERY_SHARE = 0.65;
/**
 * With the background service (the server): how long a query looks up holdings itself before it answers from the
 * cache and leaves the rest to the service (lookups share Blockscout's per-IP rate with it, so waiting longer mostly
 * waits for the rate limit).
 */
export const INLINE_DISCOVERY_MS = 2_000;
/** Members of one code group checked before an all-empty group is skipped (this query, or remembered from earlier ones). */
export const BARREN_SAMPLE = 5;
/** Addresses whose lookup is cached are answered on top of the top N, up to this many times N (balance reads only). */
const CACHED_FACTOR = 5;

/** BLAST_VALUATION_HOLDINGS_MAX: addresses per query (0..5,000), and whether it was set at all. */
export function holdingsSetting(): { max: number; explicit: boolean } {
  const raw = process.env.BLAST_VALUATION_HOLDINGS_MAX;
  if (raw === undefined || raw.trim() === '') return { max: DEFAULT_HOLDINGS_MAX, explicit: false };
  const v = Number(raw);
  return Number.isInteger(v) && v >= 0 ? { max: Math.min(v, 5_000), explicit: true } : { max: DEFAULT_HOLDINGS_MAX, explicit: false };
}

export const holdingsMax = (): number => holdingsSetting().max;

/**
 * Whether the holdings adapter is registered with the core: BLAST_VALUATION_HOLDINGS_MAX=0 turns it off, a positive
 * value on; unset, it is on only when the core passes ctx.skip() (otherwise every query with addresses left for later
 * would wait for the adapter deadline).
 */
export function holdingsOn(coreSkips: boolean): boolean {
  const s = holdingsSetting();
  return s.explicit ? s.max > 0 : coreSkips;
}

/** Why holdings is not registered (set by index.ts at load), shown in explanations; null when it is registered. */
let offReason: string | null = null;
export const holdingsOffReason = (): string | null => offReason;
export function setHoldingsOff(reason: string | null): void {
  offReason = reason;
}

/**
 * Why holdings cannot look anything up on a chain right now, or null when it can: the core client's route for the
 * chain (no network call), so explanations and select() never spend a request on it. `lasting`: never there, as
 * configured (blockscoutRoute's `lasting`: no route configured at all, or the key's plan lacks the chain), rather than
 * only for now (a rate-limit park, a failing host, a refused key, the credit reserve, the background budget).
 */
export function holdingsRoute(chainId: number, priority: BlockscoutPriority = 'interactive'): { reason: string; lasting: boolean } | null {
  const r = blockscoutRoute(chainId, priority);
  if (r.available) return null;
  const name = getChain(chainId).name;
  return r.lasting
    ? { reason: `the other tokens held on ${name} cannot be found: ${r.reason}`, lasting: true }
    : { reason: `the other tokens held on ${name} cannot be looked up right now: ${r.reason}`, lasting: false };
}

/** holdingsRoute's reason alone: why holdings cannot look anything up on a chain right now, or null when it can. */
export function holdingsUnavailable(chainId: number, priority: BlockscoutPriority = 'interactive'): string | null {
  return holdingsRoute(chainId, priority)?.reason ?? null;
}

/** Why holdings cannot run on a chain at all, as configured (turned off, or no Blockscout route there for good); null otherwise. */
export function holdingsNever(chainId: number): string | null {
  if (!holdingsMax()) return 'holdings is off (BLAST_VALUATION_HOLDINGS_MAX=0)';
  const r = holdingsRoute(chainId);
  return r?.lasting ? r.reason : null;
}

/** The error select() and run() throw when Blockscout is out of reach (lasting or not: see AdapterUnavailable). */
const unreachable = (r: { reason: string; lasting: boolean }) => new AdapterUnavailable(r.reason, { lasting: r.lasting });

/**
 * Holdings' own share of the Blockscout rate, requests per second (BLAST_VALUATION_BLOCKSCOUT_RPS, default 2.5, at most
 * 20), so the background service leaves room for contacts and discovery. Every request also goes through the core
 * client's pacer, shared by every caller (api.blockscout.com at BLAST_BLOCKSCOUT_PRO_RPS, a public instance at 3/s),
 * which also holds an endpoint whose rate-limit window is spent (for background lookups, nearly spent).
 */
export function blockscoutRps(): number {
  const v = Number(process.env.BLAST_VALUATION_BLOCKSCOUT_RPS);
  return Number.isFinite(v) && v > 0 ? Math.min(v, 20) : 2.5;
}

const MAX_BODY = 4_000_000;
const pacers = new Map<string, Pacer>();

/** The per-client budget (the core's CostCtx.take) a cost-limited caller's PRO lookups are taken from. */
export const HOLDINGS_PRO_BUDGET = 'valuation:holdings-pro';
/**
 * BLAST_VALUATION_HOLDINGS_PRO_PER_MINUTE: Blockscout PRO lookups one cost-limited caller may start a minute (default
 * 30, at most 10,000; 0: none, so such a caller gets cached and keyless answers only).
 */
export function holdingsProPerMinute(): number {
  const raw = process.env.BLAST_VALUATION_HOLDINGS_PRO_PER_MINUTE;
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isInteger(v) && v >= 0 ? Math.min(v, 10_000) : 30;
}

/** A lookup's tokens and the source label of the route that answered. */
export type HeldLookup = { tokens: HeldToken[]; source: 'blockscout' | 'blockscout-pro' };
/** Refusals the core client already reported when it learned them, or that say nothing about the address: not logged per address. */
const QUIET = new Set(['plan', 'key', 'challenge', 'credits', 'rate', 'aborted']);
/** An address whose token list is larger than MAX_BODY is not asked again for this long (every route sends the same list). */
export const TOO_LARGE_MS = 60 * 60_000;
/** `${chainId}:${address}` -> until when its token list is known to be too large (left for later, never "holds nothing"). */
const tooLarge = new Map<string, number>();
/** Until when the last lookup was turned away by a rate limit (the background service waits for it). */
let rateLimitedUntil = 0;

/**
 * ERC-20s Blockscout lists for an address (null: unavailable or failed). Everything in the answer is untrusted:
 * only well-formed addresses and decimals are kept, symbols are cleaned, tokens Blockscout flags are dropped.
 * `priority`: 'interactive' for a query, 'background' (default) for the warm job and the background service.
 */
export async function fetchHeldTokens(chainId: number, address: string, priority: BlockscoutPriority = 'background'): Promise<HeldLookup | null> {
  if (!isAddress(address)) return null;
  const route = blockscoutRoute(chainId, priority);
  if (!route.available) return null;
  const big = `${chainId}:${address}`;
  if ((tooLarge.get(big) ?? 0) > Date.now()) return null;
  const host = route.host ?? 'none';
  let pacer = pacers.get(host);
  if (!pacer) pacers.set(host, (pacer = new Pacer(blockscoutRps())));
  await pacer.take();
  try {
    const r = await blockscoutGet(chainId, `/api/v2/addresses/${address}/token-balances`, { priority, timeoutMs: 10_000, maxBytes: MAX_BODY });
    const source = r.via === 'pro' ? 'blockscout-pro' : 'blockscout';
    if (r.status === 404) return { tokens: [], source };
    if (r.status === 200 && Array.isArray(r.body)) return { tokens: parseBalances(r.body), source };
    log.warn(`valuation holdings: Blockscout ${r.host} answered HTTP ${r.status}`);
    return null;
  } catch (e) {
    if (e instanceof BlockscoutError && e.kind === 'rate') rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + (e.retryInMs ?? 5_000));
    if (e instanceof BlockscoutError && e.final && e.status === 413) {
      // Not asked again for a while, on any route: the answer would be as large (and the address stays "not looked at").
      if (!((tooLarge.get(big) ?? 0) > Date.now())) log.warn(`valuation holdings: ${redact(e.message).slice(0, 160)} for ${address}; not asked again for ${TOO_LARGE_MS / 60_000} min`);
      tooLarge.set(big, Date.now() + TOO_LARGE_MS);
      if (tooLarge.size > 10_000) for (const [k, until] of tooLarge) if (until <= Date.now()) tooLarge.delete(k);
      return null;
    }
    if (!(e instanceof BlockscoutError) || !QUIET.has(e.kind)) log.warn(`valuation holdings: Blockscout: ${redact((e as Error)?.message ?? e).slice(0, 200)}`);
    return null;
  }
}

/* ------------------------------------------------------------------------------------------------- background discovery */

/**
 * Addresses a query wanted but had no time to look up, discovered in the background by the server's
 * 'valuation:holdings-discovery' service at the Blockscout pace, so the next query finds them cached. Only filled
 * while the service runs (never in CLI runs or tests that merely load the feature).
 */
const pending = new Map<string, { chainId: number; address: string }>();
const PENDING_MAX = 5_000;
let serviceOn = false;
let wake: (() => void) | null = null;
/** Queries looking up holdings right now: the background loop waits while there are any (queries go first). */
let foreground = 0;

/**
 * Queue addresses for the background service. Nothing is queued while background work has no Blockscout route to the
 * chain (no key, the key's plan, or PRO credits under the reserve or the hourly background budget): the service would
 * only drop them, and a later query queues them again.
 */
export function queueDiscovery(chainId: number, addresses: string[]): number {
  if (!serviceOn) return 0;
  if (!blockscoutRoute(chainId, 'background').available) return 0;
  let n = 0;
  for (const a of addresses) {
    if (pending.size >= PENDING_MAX) break;
    const k = `${chainId}:${a}`;
    if (!pending.has(k)) {
      pending.set(k, { chainId, address: a });
      n++;
    }
  }
  if (n) wake?.();
  return n;
}
export const pendingDiscovery = () => pending.size;

/** The service loop: look up queued addresses one at a time (paced per Blockscout host) until the signal aborts. */
export async function discoveryLoop(signal: AbortSignal, say: (m: string) => void = () => undefined): Promise<void> {
  serviceOn = true;
  let done = 0;
  // One abort listener for the whole loop (not one per idle wait): it ends whichever wait is current.
  const onAbort = () => wake?.();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (!signal.aborted) {
      const next = pending.entries().next();
      if (next.done) {
        if (done) say(`discovered holdings of ${done} addresses`);
        done = 0;
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            wake = null;
            resolve();
          }, 30_000);
          t.unref(); // an idle service never keeps a process alive by itself
          wake = () => {
            clearTimeout(t);
            wake = null;
            resolve();
          };
          if (signal.aborted) wake();
        });
        continue;
      }
      // A query is looking up holdings itself: let it have the Blockscout rate first.
      while (foreground > 0 && !signal.aborted) await sleep(200);
      if (signal.aborted) break;
      const [k, { chainId, address }] = next.value;
      pending.delete(k);
      if (loadHoldings(chainId, [address]).has(address)) continue;
      const list = await fetchHeldTokens(chainId, address, 'background');
      if (list) {
        saveHoldings(chainId, new Map([[address, list.tokens]]), list.source);
        done++;
      } else if (rateLimitedUntil > Date.now()) {
        // Turned away by a rate limit (background work waits for the keyless instance rather than spend PRO credits):
        // keep the address and wait for the window, instead of dropping the rest of the queue one refusal at a time.
        if (pending.size < PENDING_MAX) pending.set(k, { chainId, address });
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            wake = null;
            resolve();
          }, Math.min(30_000, rateLimitedUntil - Date.now()));
          t.unref();
          // The loop's one abort listener (and new work) end this wait like an idle one.
          wake = () => {
            clearTimeout(t);
            wake = null;
            resolve();
          };
          if (signal.aborted) wake();
        });
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    wake = null;
    serviceOn = false;
    pending.clear();
  }
}

/** Keep ERC-20 rows with a positive balance, valid address and decimals; known-market tokens first, then by holders. */
export function parseBalances(items: unknown[]): HeldToken[] {
  const rows: { t: HeldToken; rank: number; holders: number }[] = [];
  const seen = new Set<string>();
  for (const it of items.slice(0, 5_000)) {
    const x = it as { value?: unknown; token?: Record<string, unknown> } | null;
    const tok = x?.token;
    if (!tok || typeof tok !== 'object') continue;
    if (tok.type !== 'ERC-20') continue;
    if (typeof tok.reputation === 'string' && tok.reputation !== 'ok') continue;
    const address = String(tok.address_hash ?? tok.address ?? '').toLowerCase();
    if (!isAddress(address) || seen.has(address)) continue;
    const decimals = Number(tok.decimals);
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) continue;
    let raw = 0n;
    try {
      raw = BigInt(String(x?.value ?? '0'));
    } catch {
      continue;
    }
    if (raw <= 0n) continue;
    seen.add(address);
    const rate = Number(tok.exchange_rate);
    const holders = Number(tok.holders_count ?? tok.holders) || 0;
    rows.push({ t: { token: address, symbol: cleanSymbol(tok.symbol), decimals }, rank: Number.isFinite(rate) && rate > 0 ? scale(raw, decimals) * rate : -1, holders });
  }
  rows.sort((a, b) => b.rank - a.rank || b.holders - a.holders);
  return rows.slice(0, TOKENS_PER_ADDRESS).map((r) => r.t);
}

/** The Blockscout priority of a run's lookups: background for the warm job and for queries the core says no one waits for. */
export const lookupPriority = (mode: RunMode): BlockscoutPriority => (mode.exhaustive || mode.priority === 'background' ? 'background' : 'interactive');

/** A clone family whose looked-up members hold no ERC-20 at all (BARREN_SAMPLE of them at least). */
const barren = (g: { checked: number; holding: number } | undefined) => !!g && g.checked >= BARREN_SAMPLE && g.holding === 0;

/**
 * At most N addresses that need a Blockscout lookup now, most valuable first, plus (up to CACHED_FACTOR x N) the ones
 * whose lookup is cached; every one in exhaustive mode (the warm job). Members of clone families already shown to
 * hold nothing (barren) are not looked up. The rest are left for later; in the server they go to the background
 * discovery service, so a later query answers them from the cache. Structural ones (pools, pairs, vaults) are not
 * valued here at all: their own adapters value them.
 */
function select(at: At, addrs: string[], mode: RunMode): { chosen: string[]; later: string[] } {
  const max = holdingsMax();
  if (!max) throw new AdapterUnavailable('holdings is off (BLAST_VALUATION_HOLDINGS_MAX=0)', { lasting: true });
  // No route for this priority: for good as configured (the core leaves holdings out on this chain), or only for now
  // (the credit reserve, the hourly background budget, a park: a failure of this call, asked again next time).
  const off = holdingsRoute(at.chainId, lookupPriority(mode));
  if (off) throw unreachable(off);
  const structural = structuralAddresses(at.chainId, addrs);
  const pool = addrs.filter((a) => !structural.has(a));
  const value = coreValues(at.chainId, at.block, pool);
  const plain = new Set<string>();
  for (const part of chunk(pool, 400)) {
    const rows = stmt(
      `SELECT address FROM contracts WHERE chain_id = ? AND verified = 1 AND proxy_kind IS NULL AND address IN (${part.map(() => '?').join(',')})`,
    ).all(at.chainId, ...part) as { address: string }[];
    for (const r of rows) plain.add(r.address);
  }
  // Valuable first (by core value), then verified non-clone contracts, then the rest.
  const tier = (v: number, a: string) => (v >= 1 ? 0 : plain.has(a) ? 1 : 2);
  const ranked = pool
    .map((a) => ({ a, v: value.get(a) ?? 0 }))
    .sort((x, y) => tier(x.v, x.a) - tier(y.v, y.a) || y.v - x.v || (x.a < y.a ? -1 : x.a > y.a ? 1 : 0))
    .map((x) => x.a);
  if (mode.exhaustive) return { chosen: ranked, later: [] };
  const cached = loadHoldings(at.chainId, ranked);
  const groups = groupKeys(at.chainId, ranked);
  const known = groupHoldings(at.chainId, groups.values());
  const chosen: string[] = [];
  const later: string[] = [];
  const queue: string[] = [];
  let lookups = 0;
  let free = 0;
  for (const a of ranked) {
    if (cached.has(a)) {
      // no lookup needed: balance reads only
      if (free < CACHED_FACTOR * max) {
        chosen.push(a);
        free++;
      } else later.push(a);
      continue;
    }
    if (barren(known.get(groups.get(a)!))) {
      later.push(a); // a clone family whose looked-up members hold nothing: not looked up, not queued (the warm job does)
      continue;
    }
    if (lookups < max) {
      chosen.push(a);
      lookups++;
    } else {
      later.push(a);
      queue.push(a);
    }
  }
  // In the server: the background service looks up what this query has no room for (at most its queue size).
  const queued = queueDiscovery(at.chainId, queue);
  if (queued && debugOn()) log.info(`valuation holdings: ${queued} addresses past the top ${max} left to the background discovery service`);
  return { chosen, later };
}

async function run(at: At, addrs: string[], budget: Budget, mode: RunMode): Promise<RunResult> {
  const out: RunResult = new Map();
  const held = loadHoldings(at.chainId, addrs, HOLDINGS_TTL_SEC);
  const need = addrs.filter((a) => !held.has(a));
  const skipped = new Set<string>();
  if (need.length) {
    // In the server a query looks up for a short while only, ahead of the background service, which then takes the
    // rest; elsewhere (CLI, tests) nothing else will look them up, so discovery gets ~65% of the budget instead. Either
    // way it leaves time for the balance reads and pricing (and at least 1 s).
    const inline = serviceOn && !mode.exhaustive ? INLINE_DISCOVERY_MS : Math.max(1_000, (budget.deadline - Date.now()) * DISCOVERY_SHARE);
    const stopAt = Date.now() + Math.min(inline, Math.max(1_000, budget.deadline - Date.now()));
    // Clone families: once BARREN_SAMPLE members of one code group hold no ERC-20 at all (counting members looked up by
    // earlier queries), the rest of that group is left for later (10,000 clones of one token contract cost a handful of
    // lookups, not 10,000). They are not looked at, so they are never answered as holding nothing; the warm job looks
    // at every one.
    const groups = groupKeys(at.chainId, addrs);
    const seen = groupHoldings(at.chainId, groups.values());
    const found = new Map<string, HeldToken[]>();
    // A query someone waits for is interactive; the warm job, and queries no one waits for (scheduled watch runs,
    // case revaluations, replays: the core's ctx.priority), are background work (the credit reserve applies to them).
    const priority = lookupPriority(mode);
    // A caller who is not exempt from cost limits pays for the PRO lookups made for it (see the module comment).
    const payer = mode.cost && !mode.cost.exempt && !mode.exhaustive ? mode.cost : null;
    let unpaid = false;
    const pay = () => {
      if (!payer || unpaid) return !unpaid;
      if (payer.take(HOLDINGS_PRO_BUDGET, 1, holdingsProPerMinute())) return true;
      unpaid = true;
      if (debugOn()) log.info(`valuation holdings: this caller's PRO lookups (${holdingsProPerMinute()} a minute) are used up; the rest is left for later`);
      return false;
    };
    foreground++;
    const work = mapLimit(need, 4, async (a) => {
      if (budget.signal?.aborted || Date.now() > stopAt || unpaid) return;
      const k = groups.get(a)!;
      const g = seen.get(k) ?? { checked: 0, holding: 0 };
      seen.set(k, g);
      if (!mode.exhaustive && !k.startsWith('addr:') && barren(g)) {
        skipped.add(a);
        return;
      }
      // A route that starts at PRO is paid for before the lookup; a keyless one only if a fallback took it to PRO.
      const prepaid = !!payer && blockscoutRoute(at.chainId, priority).via === 'pro';
      if (prepaid && !pay()) return;
      const list = await fetchHeldTokens(at.chainId, a, priority);
      if (!list) return;
      if (payer && !prepaid && list.source === 'blockscout-pro') pay(); // spent already: counted, and no more after a refusal
      // Saved as each answer arrives, labelled by the route that answered: a lookup that finishes after the cutoff still serves the next query.
      saveHoldings(at.chainId, new Map([[a, list.tokens]]), list.source);
      found.set(a, list.tokens);
      g.checked++;
      if (list.tokens.length) g.holding++;
    }).finally(() => {
      foreground--;
    });
    // Stop waiting at the cutoff: one slow lookup must not eat the time the balance reads and pricing need.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, stopAt - Date.now()))))]);
    clearTimeout(timer);
    work.catch(() => undefined);
    for (const [a, list] of [...found]) held.set(a, list);
    // Blockscout turned out to be out of reach for this chain (the key's plan lacks it, credits, a challenge) and
    // nothing is known: fail like select() would have, so the core shows why instead of a partial answer (for good,
    // or only for now: see holdingsRoute).
    const off = held.size ? null : holdingsRoute(at.chainId, priority);
    if (off) throw unreachable(off);
  }
  // Sampled-out clone-group members and addresses not discovered in time: not looked at, so not complete.
  for (const a of addrs) if (skipped.has(a)) out.set(a, { assets: [], complete: false });
  if (skipped.size && debugOn()) log.info(`valuation holdings: left ${skipped.size} members of clone groups that hold no ERC-20 for later`);
  const undiscovered = addrs.filter((a) => !held.has(a) && !skipped.has(a));
  for (const a of undiscovered) out.set(a, { assets: [], complete: false });
  const queued = queueDiscovery(at.chainId, undiscovered);
  if (queued && debugOn()) log.info(`valuation holdings: ${queued} addresses left to the background discovery service`);
  if (budget.signal?.aborted) {
    for (const a of held.keys()) out.set(a, { assets: [], complete: false });
    return out;
  }

  const base = baseCounted(at.chainId);
  const pairs: { a: string; t: HeldToken }[] = [];
  for (const [a, list] of held) for (const t of list) if (!base.has(t.token) && t.token !== a) pairs.push({ a, t });
  const bal = await multicall(at.chainId, pairs.map((p) => call(p.t.token, SEL.balanceOf, encAddr(p.a))), at.block, { signal: budget.signal });
  const positive = pairs.map((p, i) => ({ ...p, raw: word(bal[i]), res: bal[i] }));
  const tokens = [...new Set(positive.filter((p) => (p.raw ?? 0n) > 0n).map((p) => p.t.token))];
  const meta = await tokenMeta(at.chainId, tokens, at.block, { signal: budget.signal, fallback: new Map(pairs.map((p) => [p.t.token, p.t])) });
  const prices = await priceTokens(at, tokens, { signal: budget.signal, deadline: budget.deadline });

  const byAddr = new Map<string, { assets: AssetDetail[]; complete: boolean }>();
  for (const a of held.keys()) byAddr.set(a, { assets: [], complete: true });
  for (const p of positive) {
    const entry = byAddr.get(p.a)!;
    if (p.res === null) {
      entry.complete = false;
      continue;
    }
    if (!p.raw || p.raw <= 0n) continue;
    const m = meta.get(p.t.token) ?? { symbol: p.t.symbol, decimals: p.t.decimals };
    const price = prices.get(p.t.token);
    if (price === undefined) entry.complete = false;
    const amount = scale(p.raw, m.decimals);
    const { usd, capped } = valueOf(amount, price);
    entry.assets.push({ adapter: 'holdings', token: p.t.token, symbol: m.symbol, decimals: m.decimals, amount, usd, price: price ?? null, ...(capped ? { capped } : {}) });
  }
  for (const [a, e] of byAddr) out.set(a, { assets: e.assets.sort((x, y) => y.usd - x.usd), complete: e.complete });
  return out;
}

export const holdingsAdapter: AdapterImpl = { id: 'holdings', bounded: true, select, run, unavailableOn: holdingsNever };
