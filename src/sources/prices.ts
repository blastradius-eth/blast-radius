import { AsyncLocalStorage } from 'node:async_hooks';
import { chunk, fetchJson, mapLimit, withRetry } from '../util/async.ts';
import { kvGet, kvSet, tx } from '../db/db.ts';
import { getChain, type Chain } from '../chains.ts';
import { errText, redact } from '../config.ts';
import { priceSources, type PriceQuote, type PriceSource, type PriceSourceCtx } from '../core/registry.ts';
import { log } from '../util/log.ts';

/**
 * DefiLlama coin prices (no key). Historical lookups are cached forever; current ones for 15 minutes. A coin DefiLlama
 * has no price for is cached the same way, as a miss ({"miss": 1}), so it is not asked again.
 * Addresses are token contracts on `chainId`. 'native' (or the legacy 'eth') means the chain's native coin, priced
 * through the registry's DefiLlama id and then its fallback ids (POL has no price under its new id before 2024).
 * The returned map is keyed by the lowercased inputs. Cache keys include the chain: price:<chainId>:<bucket>:<address|native>.
 *
 * Tokens DefiLlama does not price go to the registered price sources (feature hooks, src/core/registry.ts), once per
 * call, in registration order, each with one deadline (BLAST_PRICE_SOURCE_TIMEOUT_MS, default 30 s). Tokens a source
 * could not answer for (it failed, timed out, or skip()ped them) are reported by priceReport() in `unknown`, so a
 * caller never takes "not looked at" for "worth nothing". A getPrices call made while a source is answering (a source
 * pricing through the core) asks DefiLlama only, so sources never recurse.
 */
export type Price = { price: number; decimals?: number; symbol: string; confidence?: number; source?: string; capUsd?: number };

/** What priceReport learned besides the prices. */
export type PriceReport = {
  prices: Map<string, Price>;
  /** Tokens a registered source was asked about and could not answer for (failed, timed out, skipped), by source id. */
  unknown: Map<string, Set<string>>;
  /** With opts.caps: the lowest cap the sources gave for tokens DefiLlama priced (USD: the most their supply is worth). */
  caps: Map<string, number>;
  /**
   * Added, with opts.caps: tokens DefiLlama priced whose cap a source with caps() could not give this time (it failed,
   * timed out or skipped them). They are in `unknown` too; their DefiLlama price is known, their real backing is not.
   */
  capUnknown: Set<string>;
  /** Why tokens are unknown: one line per source and reason (redacted). */
  notes: string[];
};

/** After its deadline a source has this long to return a partial answer. */
const GRACE_MS = 2_000;
/** DefiLlama requests in flight per call. */
const LLAMA_IN_FLIGHT = 3;
/** A price above this (USD per whole token) is refused as nonsense, so no supply × price can overflow. */
const MAX_PRICE = 1e15;
/** Token decimals the core accepts in a quote (uint8 in ERC-20; past 77 one whole token exceeds 2^256 base units). */
const okDecimals = (d: unknown): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 77;
const okPrice = (p: unknown): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0 && p <= MAX_PRICE;

/** BLAST_PRICE_SOURCE_TIMEOUT_MS: the time one registered price source has per call (default 30 s). */
export function priceSourceTimeoutMs(): number {
  const n = Number(process.env.BLAST_PRICE_SOURCE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

const isNative = (a: string) => a === 'native' || a === 'eth';
const coinIds = (chain: Chain, a: string): string[] => (isNative(a) ? [chain.native.llamaId, ...chain.native.llamaFallbackIds] : [`${chain.llama}:${a}`]);
type Cached = Price | { miss: 1 } | null;
const isMiss = (c: Cached): c is { miss: 1 } => !!c && typeof c === 'object' && 'miss' in c;

/** Set while a registered source answers: the getPrices calls it makes (directly or through the core) ask DefiLlama only. */
const inSource = new AsyncLocalStorage<string>();

/** True while a registered price source answers (its prices are DefiLlama only then: see getPrices). */
export const insidePriceSource = (): boolean => inSource.getStore() !== undefined;

/**
 * `opts.block` is the block the prices are for (registered price sources read on-chain pools there; default: their
 * own idea of "now"). `opts.sources: false` asks DefiLlama only.
 */
export async function getPrices(chainId: number, addresses: string[], timestamp?: number, opts: { block?: number; sources?: boolean } = {}): Promise<Map<string, Price>> {
  return (await priceReport(chainId, addresses, timestamp, opts)).prices;
}

/** DefiLlama's prices for `addresses` (lower-case token addresses or 'native'), through the kv cache. */
async function llama(chain: Chain, addresses: string[], timestamp: number | undefined): Promise<Map<string, Price>> {
  const out = new Map<string, Price>();
  const bucket = timestamp ? `hist:${timestamp}` : `now:${Math.floor(Date.now() / 900_000)}`;
  const cacheKey = (a: string) => `price:${chain.id}:${bucket}:${isNative(a) ? 'native' : a}`;
  const missing: string[] = [];
  for (const a of addresses) {
    const cached = kvGet<Cached>(cacheKey(a));
    if (cached === null) missing.push(a);
    else if (!isMiss(cached)) out.set(a, cached);
  }
  await mapLimit(chunk(missing, 60), LLAMA_IN_FLIGHT, async (part) => {
    const coins = [...new Set(part.flatMap((a) => coinIds(chain, a)))].join(',');
    const url = timestamp ? `https://coins.llama.fi/prices/historical/${timestamp}/${coins}?searchWidth=6h` : `https://coins.llama.fi/prices/current/${coins}?searchWidth=6h`;
    const { body } = await withRetry(async () => {
      const r = await fetchJson(url, { timeoutMs: 30_000 });
      if (r.status !== 200) throw new Error(`defillama HTTP ${r.status}`);
      return r;
    });
    const got: [string, Price | null][] = part.map((a) => {
      const c = coinIds(chain, a)
        .map((id) => body?.coins?.[id])
        .find((x) => x && okPrice(x.price));
      return [a, c ? { price: c.price, decimals: okDecimals(c.decimals) ? c.decimals : undefined, symbol: String(c.symbol ?? '').slice(0, 40), confidence: c.confidence } : null];
    });
    // One transaction per answer. A miss is stored as {"miss": 1}: kvGet returns null only for "never asked".
    tx(() => {
      for (const [a, p] of got) kvSet(cacheKey(a), p ?? { miss: 1 });
    });
    for (const [a, p] of got) if (p) out.set(a, p);
  });
  return out;
}

/**
 * One hook of a registered source, with its deadline: `signal` aborts at the deadline, and an answer returned within
 * GRACE_MS after that is kept as partial. Null when it failed or never answered (the reason is in notes).
 */
async function askSource<T>(
  s: PriceSource,
  what: 'prices' | 'caps',
  chainId: number,
  call: (ctx: PriceSourceCtx) => Promise<T> | T,
  base: { timestamp?: number; block?: number },
  skipped: Set<string>,
  notes: string[],
): Promise<{ value: T; partial: boolean } | null> {
  const chain = getChain(chainId).name;
  const timeout = priceSourceTimeoutMs();
  const deadline = Date.now() + timeout;
  const ctl = new AbortController();
  const skip = (list: string[]) => {
    for (const x of Array.isArray(list) ? list : []) skipped.add(String(x).toLowerCase());
  };
  const p = inSource.run(s.id, () => Promise.resolve().then(() => call({ ...base, signal: ctl.signal, deadline, skip })));
  p.catch(() => undefined); // settled below; never an unhandled rejection
  let timer: NodeJS.Timeout | undefined;
  const within = (ms: number) =>
    Promise.race([p.then((value) => ({ value })), new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), Math.max(0, ms))))]).finally(() => clearTimeout(timer));
  const label = `Price source ${s.id}${what === 'caps' ? ' (caps)' : ''} on ${chain}`;
  try {
    const first = await within(deadline - Date.now());
    if (first !== 'timeout') return { value: first.value, partial: false };
    ctl.abort(new Error(`price source ${s.id} timed out`));
    const late = await within(GRACE_MS);
    if (late === 'timeout') throw new Error(`timed out after ${timeout / 1000} s`);
    notes.push(`${label} timed out after ${timeout / 1000} s; kept the partial answer it returned.`);
    return { value: late.value, partial: true };
  } catch (e) {
    const msg = redact(errText(e)).slice(0, 200);
    log.warn(`price source ${s.id} (${what}) on chain ${chainId}: ${msg}`);
    notes.push(`${label} failed: ${msg}`);
    return null;
  } finally {
    if (!ctl.signal.aborted) ctl.abort(new Error('answered'));
  }
}

/** Add tokens to the unknown set of one source. */
function markUnknown(report: PriceReport, id: string, tokens: Iterable<string>) {
  const set = report.unknown.get(id) ?? new Set<string>();
  for (const t of tokens) set.add(t);
  if (set.size) report.unknown.set(id, set);
}

/**
 * Prices plus what could not be learned. DefiLlama first (cached); the tokens it does not price go to the registered
 * sources' prices() (unless opts.sources is false). With opts.caps, the tokens DefiLlama priced go to the sources'
 * caps() (the most a token's whole supply is worth by its real backing), for the core's own-supply value.
 * A quote is taken only with a finite price in (0, 1e15] and decimals that are absent or an integer 0..77.
 */
export async function priceReport(chainId: number, addresses: string[], timestamp?: number, opts: { block?: number; sources?: boolean; caps?: boolean } = {}): Promise<PriceReport> {
  const chain = getChain(chainId);
  const report: PriceReport = { prices: new Map(), unknown: new Map(), caps: new Map(), capUnknown: new Set(), notes: [] };
  // Only token addresses go into the URL.
  const wanted = [...new Set(addresses.map((x) => String(x).toLowerCase()))].filter((a) => isNative(a) || /^0x[0-9a-f]{40}$/.test(a));
  if (!wanted.length) return report;
  const fromLlama = await llama(chain, wanted, timestamp);
  for (const [a, p] of fromLlama) report.prices.set(a, p);
  if (opts.sources === false || inSource.getStore() !== undefined) return report;
  const base = { timestamp, block: opts.block };
  const sources = priceSources();

  // Tokens DefiLlama has no price for: the registered price sources, in order, each asked once for what is left.
  const unpriced = wanted.filter((a) => !isNative(a) && !report.prices.has(a));
  for (const s of sources) {
    const left = unpriced.filter((a) => !report.prices.has(a));
    if (!left.length) break;
    const skipped = new Set<string>();
    const got = await askSource(s, 'prices', chainId, (ctx) => s.prices(chainId, [...left], ctx), base, skipped, report.notes);
    if (got === null) {
      markUnknown(report, s.id, left);
      continue;
    }
    if (!(got.value instanceof Map)) {
      report.notes.push(`Price source ${s.id} on ${chain.name}: prices() must resolve to a Map; its answer was ignored.`);
      markUnknown(report, s.id, left);
      continue;
    }
    const answer = got.value as Map<string, PriceQuote>;
    // A partial answer (returned after the deadline) covers only the tokens in it; skipped tokens are never answered.
    const unknown = left.filter((a) => skipped.has(a) || (got.partial && !answer.has(a)));
    const unk = new Set(unknown);
    for (const a of left) {
      if (unk.has(a)) continue;
      const p = answer.get(a);
      if (!p || !okPrice(p.price) || (p.decimals !== undefined && !okDecimals(p.decimals))) continue;
      report.prices.set(a, {
        price: p.price,
        decimals: p.decimals,
        symbol: String(p.symbol ?? '').slice(0, 40),
        confidence: typeof p.confidence === 'number' && Number.isFinite(p.confidence) ? p.confidence : undefined,
        source: `${s.id}${p.source ? `:${String(p.source).slice(0, 40)}` : ''}`,
        capUsd: typeof p.capUsd === 'number' && Number.isFinite(p.capUsd) && p.capUsd >= 0 ? p.capUsd : undefined,
      });
    }
    markUnknown(report, s.id, unknown);
    if (skipped.size && !got.partial) report.notes.push(`Price source ${s.id} on ${chain.name} did not get to ${unknown.length} of ${left.length} tokens this time.`);
  }

  // Caps for the tokens DefiLlama priced: a DefiLlama price can stand for more than a token's real backing (an LP
  // token priced at par while the pool's coins depegged). Every source that has caps() is asked; the lowest cap counts.
  const priced = [...fromLlama.keys()].filter((a) => !isNative(a));
  if (opts.caps && priced.length)
    for (const s of sources) {
      if (typeof s.caps !== 'function') continue;
      const skipped = new Set<string>();
      const got = await askSource(s, 'caps', chainId, (ctx) => s.caps!(chainId, [...priced], ctx), base, skipped, report.notes);
      if (got === null || !(got.value instanceof Map)) {
        if (got !== null) report.notes.push(`Price source ${s.id} on ${chain.name}: caps() must resolve to a Map; its answer was ignored.`);
        markUnknown(report, s.id, priced);
        for (const a of priced) report.capUnknown.add(a);
        continue;
      }
      const answer = got.value as Map<string, number>;
      const unknown = priced.filter((a) => skipped.has(a) || (got.partial && !answer.has(a)));
      const unk = new Set(unknown);
      for (const a of priced) {
        const cap = answer.get(a);
        if (unk.has(a) || typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0) continue;
        report.caps.set(a, Math.min(cap, report.caps.get(a) ?? Infinity));
      }
      markUnknown(report, s.id, unknown);
      for (const a of unknown) report.capUnknown.add(a);
      if (skipped.size && !got.partial) report.notes.push(`Price source ${s.id} (caps) on ${chain.name} did not get to ${unknown.length} of ${priced.length} tokens this time.`);
    }
  return report;
}
