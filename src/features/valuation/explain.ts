/**
 * "Why is this address worth that much?" for the routes and the CLI: the core valuation (native coin, the core token
 * list, the address's own token supply) plus every adapter's assets, each with its price provenance, and, for a
 * token DefiLlama does not price, what its supply is worth at the DEX / LP / vault price, with why the core's stored
 * valuation at that block counts it or not (tokenSelf.reason).
 */
import { getChain } from '../../chains.ts';
import * as registry from '../../core/registry.ts';
import { httpError, type AssetOut, type CostCtx, type Ctx } from '../../core/registry.ts';
import { getContract, kvGet } from '../../db/db.ts';
import * as coreValuation from '../../value/valuation.ts';
import { blockTimestamp, storedValuation, valueAt } from '../../value/valuation.ts';
import { tokensFor } from '../../value/tokens.ts';
import { curveAdapter } from './curve.ts';
import { dexPrices, minLiquidityUsd, stripCandidates, type Candidate } from './dex.ts';
import { erc4626Adapter } from './erc4626.ts';
import { call, evmStats, headBlock, multicall, resetEvmStats, SEL, tokenMeta, word } from './evm.ts';
import { holdingsAdapter, holdingsMax, holdingsOffReason, holdingsUnavailable } from './holdings.ts';
import { llamaPrices } from './llama.ts';
import { priceTokens, valueOf } from './pricing.ts';
import { AdapterUnavailable, atFor, baseCounted, replay, runAdapter, type AdapterImpl } from './runner.ts';
import { answeredBy, curvePools, loadPrices, loadTokenMeta, structuralAddresses } from './store.ts';
import { univ2Adapter } from './univ2.ts';
import { isThin, llamaTime, SOURCE_ID, SOURCE_SINCE_KEY, thinDrop, thinMaterial, UNBACKED_RATIO, unbackedOwnSupply, type AssetDetail, type At, type PriceInfo } from './types.ts';

export const ADAPTERS: readonly AdapterImpl[] = [curveAdapter, univ2Adapter, erc4626Adapter, holdingsAdapter];

export type BlockSpec = number | 'latest';

/** ?block= / --block: 'latest' (or empty), or a block number. Anything else is a 400. */
export function parseBlock(v: string | null | undefined): BlockSpec {
  const s = String(v ?? '').trim().replace(/[,_]/g, '');
  if (!s || s === 'latest') return 'latest';
  if (!/^\d{1,10}$/.test(s)) throw httpError(400, 'block must be "latest" or a block number');
  return Number(s);
}

/** The block (and its time) a request asks for; a block past the chain head is a 400. */
export async function resolveAt(chainId: number, spec: BlockSpec): Promise<At> {
  const head = await headBlock(chainId);
  const block = spec === 'latest' ? head : spec;
  if (block > head + 2) throw httpError(400, `block ${block} is past the chain head (${head + 2})`);
  return atFor(chainId, block, await blockTimestamp(chainId, block));
}

/**
 * Who may make the server compute, and cache, a valuation through the two GET routes (they cost RPC calls, and
 * every answer at a historical block is kept):
 *  - never a cross-site or same-site browser request (Sec-Fetch-Site): a page elsewhere could otherwise make a local
 *    server without a token spend RPC calls and grow its database with GETs whose answers it cannot even read;
 *  - a reader (not admin, on a server with an admin token): an indexed contract, or a token this server already
 *    knows, at 'latest' or at a block a stored valuation or search already used. So a reader's GETs grow the caches
 *    only within what the index and the stored searches already span (POST /api/query has the core's cost limits).
 * Admins (and everyone on a server without an admin token) are not limited beyond the routes' rate limits.
 */
export function readerGuard(ctx: Pick<Ctx, 'req' | 'auth'>, chainId: number, spec: BlockSpec, what: { address?: string; token?: string }): void {
  const site = String(ctx.req?.headers?.['sec-fetch-site'] ?? '').toLowerCase();
  if (site === 'cross-site' || site === 'same-site') throw httpError(403, `Cross-site requests are refused here (Sec-Fetch-Site: ${site}): valuing costs RPC calls and its answers are stored.`);
  if (ctx.auth?.admin) return;
  const a = (what.address ?? what.token ?? '').toLowerCase();
  const indexed = !!getContract(chainId, a);
  if (what.address && !indexed) throw httpError(403, `${a} is not indexed on ${getChain(chainId).name}: explaining it needs the admin token (index it first).`);
  if (what.token && !indexed && !loadTokenMeta(chainId, [a]).has(a) && !tokensFor(chainId).some((t) => t.address.toLowerCase() === a))
    throw httpError(403, `${a} is neither indexed nor a token this server has priced before: pricing it needs the admin token.`);
  if (spec !== 'latest' && kvGet<number>(`blockts:${chainId}:${spec}`) === null)
    throw httpError(403, `No stored valuation or search used block ${spec} on ${getChain(chainId).name} yet: valuing at a new block needs the admin token (or run a search at that block first).`);
}

/** JSON for a terminal: the same data, with bidi overrides, zero-width and C1 control characters escaped. */
export function jsonSafe(v: unknown): string {
  return JSON.stringify(v, null, 2).replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export type CoreAsset = { symbol: string; amount: number; usd: number; token: string; price: PriceInfo | null };

export type Explanation = {
  chainId: number;
  chain: string;
  address: string;
  block: number;
  timestamp: number;
  core: { heldUsd: number; tokenUsd: number; assets: CoreAsset[] };
  adapters: { id: string; usd: number; assets: AssetDetail[] }[];
  /**
   * The address's own token. `counted`: the core's valuation at this block counts its supply (the ranking includes
   * it). `reason` when it does not although this feature prices it:
   *   no-source         this core prices own supply through DefiLlama only (no price-source hook)
   *   predates-source   the core's stored valuation at this block was computed before this feature was its price
   *                     source, and the core reuses stored valuations of a historical block as they are
   *   not-priced-then   the core asked this feature's price source, which had no price for it then (none found in
   *                     time, or the pool state needed was not readable)
   * `unbackedUsd`: own supply a Curve pool's real balances do not back (see totals).
   */
  tokenSelf: {
    counted: boolean;
    usd: number;
    supply: number | null;
    price: PriceInfo | null;
    note: string;
    reason?: 'no-source' | 'predates-source' | 'not-priced-then';
    /** When the core's stored valuation at this block was computed (unix seconds), when there is one. */
    storedAt?: number | null;
    /** Counted, but capped: what supply x DefiLlama's price would be (reported by the price, not counted). */
    listedUsd?: number;
  } | null;
  /**
   * lowConfidenceUsd: held value priced with low confidence (DEX, pool-implied or derived); thinUsd: how much of the
   * value at risk rests on it, or on an unbacked own supply (what totalUsd would drop by without it: 0 when the
   * own-supply value is larger anyway); unbackedUsd: a Curve pool's own supply (supply x the core's LP price) beyond
   * what its real coin balances are worth, when more than UNBACKED_RATIO x them; claimedUsd: what contracts report
   * about themselves beyond what is counted (shown, never counted).
   */
  totals: { heldUsd: number; tokenUsd: number; totalUsd: number; lowConfidenceUsd: number; thinUsd: number; unbackedUsd: number; dexUsd: number; claimedUsd: number };
  /**
   * Adapters of this feature with no stored answer for the address at this block (not looked at this time). One that
   * cannot run on the chain at all, as configured (holdings with no Blockscout route there), is not listed: asking
   * again does not fill it in, and the notes say why.
   */
  incomplete: string[];
  /**
   * The core's own valuation of the address is incomplete this time (it is a lower bound, never a measured $0):
   * 'read' (a balance or supply read got no answer), 'price' (its own-supply price did not answer: left out) or 'cap'
   * (its own-supply cap is unknown); null when it is complete. From the core's per-address gaps, or its warnings.
   */
  coreGap: 'read' | 'price' | 'cap' | null;
  notes: string[];
  stats: { ms: number; httpPosts: number; ethCalls: number; subcalls: number };
};

const isDexLike = (p: PriceInfo | null | undefined) => !!p && (p.source === 'dex' || p.source === 'pool');

/** Core asset rows with the DefiLlama id they were priced through (the core prices native + its token list only). */
function coreAssets(chainId: number, assets: { symbol: string; amount: number; usd: number }[]): CoreAsset[] {
  const chain = getChain(chainId);
  const bySymbol = new Map(tokensFor(chainId).map((t) => [t.symbol, t.address.toLowerCase()]));
  return assets.map((a) => {
    const native = a.symbol === chain.native.symbol;
    const token = native ? 'native' : (bySymbol.get(a.symbol) ?? '');
    const id = native ? chain.native.llamaId : token ? `${chain.llama}:${token}` : undefined;
    return { ...a, token, price: a.amount > 0 ? { usd: a.usd / a.amount, source: 'defillama', id, confidence: 0.99, level: 'high' } : null };
  });
}

type CoreValue = { heldUsd: number; tokenUsd: number; assets: { symbol: string; amount: number; usd: number }[] };
type ChainValuationLike = { block: number | null; values: Map<string, CoreValue>; extras: Map<string, AssetOut[]>; warnings: string[]; incomplete?: unknown };

/** The core's gap for one address: from its per-address map (valueChain's `incomplete`), else from its warnings (one address asked). */
function coreGapOf(cv: ChainValuationLike, addr: string): Explanation['coreGap'] {
  const g = cv.incomplete instanceof Map ? cv.incomplete.get(addr) : undefined;
  if (g === 'read' || g === 'price' || g === 'cap') return g;
  if (cv.incomplete instanceof Map) return null;
  if (cv.warnings.some((w) => /^Balance or supply reads got no answer/.test(w))) return 'read';
  if (cv.warnings.some((w) => /^Own-supply value left out/.test(w))) return 'price';
  return null;
}
/**
 * The core's valueChain (core value + registered adapters, with the core's adapter-answer cache), when it has one.
 * `priority` and `cost` reach the adapters as ctx.priority and ctx.cost (a core that does not know them ignores them).
 */
const valueChain = (
  coreValuation as unknown as {
    valueChain?: (c: number, a: string[], b: BlockSpec, o: { tokenSelf?: boolean; priority?: 'interactive' | 'background'; cost?: CostCtx }) => Promise<ChainValuationLike>;
  }
).valueChain;

/**
 * Who asks for an explanation: `priority` (default 'interactive': a person waits on the drawer and the CLI, so the
 * holdings lookups behind it may use the Blockscout routes kept for people) and what the caller may spend (`cost`, the
 * route's ctx.cost: a reader's PRO lookups are taken from its budget; default exempt, as for the CLI).
 */
export type ExplainOpts = { priority?: 'interactive' | 'background'; cost?: CostCtx };

/**
 * Adapter assets for one address with provenance. With the core's valueChain the amounts are exactly what the
 * ranking counted; provenance comes from this feature's cache (replay). Assets the adapters found but could not
 * price are listed too, at $0.
 */
function withProvenance(at: At, addr: string, extras: AssetOut[]): Explanation['adapters'] {
  const rep = replay(at, [addr]).get(addr) ?? [];
  const byId = new Map<string, AssetDetail[]>();
  const push = (id: string, d: AssetDetail) => {
    const l = byId.get(id);
    if (l) l.push(d);
    else byId.set(id, [d]);
  };
  const used = new Set<AssetDetail>();
  for (const x of extras) {
    const id = x.source ?? 'adapter';
    const d = rep.find((r) => r.adapter === id && !used.has(r) && (x.token ? r.token === x.token && !r.position : !!r.position));
    if (d) used.add(d);
    push(id, d ? { ...d, amount: x.amount, usd: x.usd } : { adapter: id, token: x.token ?? '', symbol: x.symbol, decimals: 18, amount: x.amount, usd: x.usd, price: null, note: 'no provenance cached' });
  }
  for (const d of rep) if (!used.has(d) && !(d.usd > 0)) push(d.adapter, d);
  const order = [...ADAPTERS.map((a) => a.id as string), ...[...byId.keys()].filter((k) => !ADAPTERS.some((a) => a.id === k))];
  return order.filter((id) => byId.has(id)).map((id) => ({ id, usd: byId.get(id)!.reduce((s, d) => s + d.usd, 0), assets: byId.get(id)!.sort((a, b) => b.usd - a.usd) }));
}

/** Older cores (no valueChain): run this feature's adapters directly, deduplicating per address in adapter order. */
async function adaptersDirect(at: At, addr: string, signal: AbortSignal | undefined, opts: ExplainOpts): Promise<Explanation['adapters']> {
  const counted = baseCounted(at.chainId);
  const out: Explanation['adapters'] = [];
  for (const impl of ADAPTERS) {
    if (signal?.aborted) break;
    const details = new Map<string, AssetDetail[]>();
    try {
      await runAdapter(
        impl,
        at.chainId,
        [addr],
        at.block,
        { countedTokens: baseCounted(at.chainId), countedFor: () => counted, timestamp: at.timestamp, signal, priority: opts.priority ?? 'interactive', cost: opts.cost },
        { details, holdPartial: false, budgetMs: 20_000 },
      );
    } catch (e) {
      if (!(e instanceof AdapterUnavailable)) throw e;
      continue; // explained by holdingsSkipReason
    }
    const list = details.get(addr) ?? [];
    for (const d of list) if (!d.position) counted.add(d.token);
    if (list.length) out.push({ id: impl.id, usd: list.filter((d) => d.usd > 0).reduce((s, d) => s + d.usd, 0), assets: list });
  }
  return out;
}

/** Why the holdings adapter does not look at this address, or null when it does. */
function holdingsSkipReason(at: At, addr: string): string | null {
  const off = holdingsOffReason();
  if (off) return off;
  if (!holdingsMax()) return 'BLAST_VALUATION_HOLDINGS_MAX=0 turns the holdings adapter off';
  // The Blockscout client's route right now (no network call): a key's plan, a challenge, the credits.
  const unavailable = holdingsUnavailable(at.chainId, 'interactive');
  if (unavailable) return unavailable;
  if (structuralAddresses(at.chainId, [addr]).size) return 'it is a pool, pair or vault, valued by its own adapter';
  return null;
}

/** One address at a block: the core's valuation and every adapter's assets with provenance. */
export async function explain(chainId: number, address: string, spec: BlockSpec, signal?: AbortSignal, opts: ExplainOpts = {}): Promise<Explanation> {
  const t0 = Date.now();
  resetEvmStats();
  const addr = address.toLowerCase();
  const notes: string[] = [];
  let at: At;
  let v: CoreValue | undefined;
  let adapters: Explanation['adapters'];
  let coreGap: Explanation['coreGap'] = null;
  if (valueChain) {
    if (spec !== 'latest') await resolveAt(chainId, spec); // a block past the head is a 400 before anything is valued
    const cv = await valueChain(chainId, [addr], spec, { tokenSelf: true, priority: opts.priority ?? 'interactive', ...(opts.cost ? { cost: opts.cost } : {}) });
    const block = cv.block ?? (await resolveAt(chainId, spec)).block;
    at = atFor(chainId, block, await blockTimestamp(chainId, block));
    v = cv.values.get(addr);
    adapters = withProvenance(at, addr, cv.extras.get(addr) ?? []);
    coreGap = coreGapOf(cv, addr);
    for (const w of cv.warnings) notes.push(w);
  } else {
    at = await resolveAt(chainId, spec);
    v = (await valueAt(chainId, [addr], at.block, { tokenSelf: true })).get(addr);
    adapters = await adaptersDirect(at, addr, signal, opts);
  }
  const core = { heldUsd: v?.heldUsd ?? 0, tokenUsd: v?.tokenUsd ?? 0, assets: coreAssets(chainId, v?.assets ?? []) };
  const skipped = holdingsSkipReason(at, addr);
  if (skipped) notes.push(`Other tokens held: not looked up (${skipped}).`);
  // Adapters (registered with the core) that have no stored answer at this block: not looked at this time. One that
  // cannot run on this chain at all, as configured, is not among them (asking again does not fill it in; the note on
  // holdings above says why).
  const registeredIds = registry.valuationAdapters().map((a) => a.id).filter((id) => ADAPTERS.some((x) => x.id === id));
  const answered = valueChain ? (answeredBy(chainId, at.block, [addr], registeredIds).get(addr) ?? new Set<string>()) : new Set(registeredIds);
  const never = (id: string) => !!ADAPTERS.find((x) => x.id === id)?.unavailableOn?.(chainId);
  const incomplete = registeredIds.filter((id) => !answered.has(id) && !never(id));

  // The address's own token: counted when the core's valuation at this block priced its supply (DefiLlama, or this
  // feature's price source for a token DefiLlama misses); otherwise the DEX / LP / vault estimate and why it is not.
  let tokenSelf: Explanation['tokenSelf'] = null;
  const ownPrice = loadPrices(at, [addr]).get(addr);
  if (core.tokenUsd > 0 && ownPrice && ownPrice.source !== 'defillama')
    tokenSelf = { counted: true, usd: core.tokenUsd, supply: null, price: ownPrice, note: `totalSupply x ${ownPrice.source} price (core, through this feature's price source)` };
  else if (core.tokenUsd > 0) {
    // DefiLlama's price: say so when the core counted less than supply x that price (a cap on what really backs it).
    const [sup] = await multicall(chainId, [call(addr, SEL.totalSupply)], at.block, { signal });
    const meta = (await tokenMeta(chainId, [addr], at.block, { signal })).get(addr);
    const lp = (await llamaPrices(chainId, [addr], llamaTime(at))).get(addr);
    const raw = word(sup);
    const listed = raw !== null && meta && lp && lp.price > 0 ? (Number(raw) / 10 ** meta.decimals) * lp.price : null;
    const capped = listed !== null && listed > core.tokenUsd * 1.01 + 1;
    tokenSelf = {
      counted: true,
      usd: core.tokenUsd,
      supply: raw !== null && meta ? Number(raw) / 10 ** meta.decimals : null,
      price: null,
      ...(capped ? { listedUsd: listed } : {}),
      note: capped
        ? `totalSupply x DefiLlama's price would be ${usd(listed)}; the core counts ${usd(core.tokenUsd)}, capped at what really backs the supply (for a Curve LP token: the pool's coins)`
        : 'totalSupply x price (core)',
    };
  } else {
    const p = (await priceTokens(at, [addr], { signal, maxDex: 1 })).get(addr);
    if (p) {
      const [sup] = await multicall(chainId, [call(addr, SEL.totalSupply)], at.block, { signal });
      const meta = (await tokenMeta(chainId, [addr], at.block, { signal })).get(addr);
      const raw = word(sup);
      if (raw !== null && meta) {
        const supply = Number(raw) / 10 ** meta.decimals;
        const { usd } = valueOf(supply, p);
        const why = notCounted(chainId, addr, at.block);
        tokenSelf = {
          counted: false,
          usd,
          supply,
          price: p,
          reason: why.reason,
          storedAt: why.storedAt,
          note: `totalSupply x ${p.source} price${isDexLike(p) ? ', capped at the pools\u2019 quote-side liquidity' : ', capped at the money behind the price'}; ${why.text}`,
        };
      }
    }
  }

  const adapterUsd = adapters.reduce((s, a) => s + a.usd, 0);
  const heldUsd = core.heldUsd + adapterUsd;
  const all = adapters.flatMap((a) => a.assets);
  const lowConfidenceUsd = all.filter((d) => isThin(d.price)).reduce((s, d) => s + d.usd, 0);
  // The own-supply value may rest on this feature's low-confidence price (the core's price-source hook).
  const ownThin = core.tokenUsd > 0 && isThin(ownPrice);
  const totalUsd = Math.max(heldUsd, core.tokenUsd);
  // A Curve pool is its own LP token: its coins (the held value) are what that supply claims. DefiLlama's LP price
  // assumes the coins at par, so a depegged pool can rank on a supply value its balances do not back.
  const unbacked = curvePools(chainId, [addr]).has(addr) && answered.has('curve') ? unbackedOwnSupply(heldUsd, core.tokenUsd) : 0;
  const unbackedUsd = thinMaterial(unbacked, totalUsd) ? unbacked : 0;
  if (unbackedUsd)
    notes.push(
      `Own supply not backed: the core counts ${usd(core.tokenUsd)} (supply x its LP price), more than ${UNBACKED_RATIO}x the ${usd(heldUsd)} the pool's real balances are worth here; ${usd(unbackedUsd)} of the value at risk rests on that price alone.`,
    );
  if (incomplete.length) notes.push(`Not looked at this time by ${incomplete.join(', ')} at this block: its value may be understated until they answer (a later query or explain at this block asks again).`);
  const thinHeld = ownThin ? Math.max(0, totalUsd - Math.max(0, heldUsd - lowConfidenceUsd)) : thinDrop(heldUsd, core.tokenUsd, lowConfidenceUsd);
  return {
    chainId,
    chain: getChain(chainId).name,
    address: addr,
    block: at.block,
    timestamp: at.timestamp,
    core,
    adapters,
    tokenSelf,
    totals: {
      heldUsd,
      tokenUsd: core.tokenUsd,
      totalUsd,
      dexUsd: all.filter((d) => isDexLike(d.price)).reduce((s, d) => s + d.usd, 0),
      lowConfidenceUsd,
      thinUsd: Math.max(thinHeld, unbackedUsd),
      unbackedUsd,
      claimedUsd: all.reduce((s, d) => s + (d.claimed && d.claimed.usd > d.usd ? d.claimed.usd - d.usd : 0), 0),
    },
    incomplete,
    coreGap,
    notes,
    stats: { ms: Date.now() - t0, httpPosts: evmStats.posts, ethCalls: evmStats.ethCalls, subcalls: evmStats.subcalls },
  };
}

/**
 * Why the core's valuation of `address` at `block` counts no own supply although this feature prices the token:
 * the core has no price-source hook; or the stored valuation it reuses at that block was computed without this
 * feature as its price source (the price sources the core recorded with it, or, when it recorded none, before this
 * database first ran with the source: kv SOURCE_SINCE_KEY, migration 153); or the core asked the source and it had no
 * price in time (a core that values such a row again, and caches nothing the source did not answer, lands here).
 */
export function notCounted(chainId: number, address: string, block: number): { reason: 'no-source' | 'predates-source' | 'not-priced-then'; storedAt: number | null; text: string } {
  const sources = (registry as unknown as { priceSources?: () => { id: string }[] }).priceSources;
  // stale: also a row the core would not reuse (computed under older rules or without a source registered now)
  const stored = storedValuation(chainId, address, block, { stale: true }) as (ReturnType<typeof storedValuation> & { current?: boolean; price_sources?: string[] | null }) | null;
  const storedAt = stored?.computed_at ?? null;
  if (typeof sources !== 'function' || !sources().some((s) => s.id === SOURCE_ID))
    return { reason: 'no-source', storedAt, text: 'not counted by the ranking: this core prices a contract\u2019s own supply through DefiLlama only' };
  const since = kvGet<number>(SOURCE_SINCE_KEY);
  const hadSource = Array.isArray(stored?.price_sources) ? stored!.price_sources.includes(SOURCE_ID) : null;
  const reused = !!stored && stored.current !== false; // an older core has no `current`: it reuses every stored row
  if (reused && (hadSource === false || (hadSource === null && (since === null || stored!.computed_at < since))))
    return {
      reason: 'predates-source',
      storedAt,
      text: `not counted by the ranking: the core\u2019s stored valuation at this block (computed ${new Date(stored.computed_at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC) predates this DEX / LP / vault price source, and the core reuses it as it is`,
    };
  return { reason: 'not-priced-then', storedAt, text: 'not counted by the ranking: when the core valued this address at this block, this feature\u2019s price source had no price for it in time' };
}

export type PriceExplanation = {
  chainId: number;
  token: string;
  block: number;
  timestamp: number;
  symbol: string | null;
  decimals: number | null;
  /** What the adapters use (DefiLlama, else LP / vault derivation, else DEX). */
  price: PriceInfo | null;
  defillama: { usd: number; id: string; confidence: number } | null;
  dex: (PriceInfo & { candidates: Candidate[] }) | null;
  /** Every pool looked at, deepest first (also when none met the minimum liquidity). */
  candidates: Candidate[];
  minLiquidityUsd: number;
};

/** One token's price at a block, from every source, with the DEX pools considered. */
export async function explainPrice(chainId: number, token: string, spec: BlockSpec, signal?: AbortSignal): Promise<PriceExplanation> {
  const t = token.toLowerCase();
  const at = await resolveAt(chainId, spec);
  const meta = (await tokenMeta(chainId, [t], at.block, { signal })).get(t) ?? null;
  const llama = (await llamaPrices(chainId, [t], llamaTime(at))).get(t);
  const candidates = new Map<string, Candidate[]>();
  const dq = (await dexPrices(at, [t], { signal, maxTokens: 1, candidatesOut: candidates })).get(t) ?? null;
  const chosen = (await priceTokens(at, [t], { signal, maxDex: 1 })).get(t) ?? null;
  const conf = typeof llama?.confidence === 'number' && llama.confidence > 0 ? Math.min(1, llama.confidence) : 0.99;
  return {
    chainId,
    token: t,
    block: at.block,
    timestamp: at.timestamp,
    symbol: meta?.symbol ?? (llama?.symbol ? String(llama.symbol).slice(0, 24) : null),
    decimals: meta?.decimals ?? null,
    price: chosen,
    defillama: llama && llama.price > 0 ? { usd: llama.price, id: `${getChain(chainId).llama}:${t}`, confidence: conf } : null,
    dex: dq ? { ...stripCandidates(dq), candidates: dq.candidates } : null,
    candidates: candidates.get(t) ?? [],
    minLiquidityUsd: minLiquidityUsd(),
  };
}

/* ------------------------------------------------------------------------------------------------- text output */

const usd = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(2)}`);
/** A unit price: small prices keep 4 significant digits ($0.00001234). */
const unit = (n: number) => (n > 0 && n < 0.01 ? `$${n.toPrecision(4)}` : usd(n));
const amt = (n: number) => (n === 0 ? '0' : n >= 1e6 ? n.toExponential(3) : n >= 1 ? n.toFixed(2) : n.toPrecision(3));
const short = (a?: string) => (a && a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-4)}` : (a ?? ''));
/** Terminal output: strip anything that could drive the terminal (escape sequences come from chain data). */
const tty = (s: unknown) => String(s ?? '').replace(/[\p{C}]/gu, '');

export function provenance(p: PriceInfo | null | undefined): string {
  if (!p) return 'unpriced';
  if (p.source === 'defillama') return `DefiLlama ${p.id ?? ''}`.trim();
  const claimed = p.claimedUsd ? `; it reports ${unit(p.claimedUsd)}, not counted` : '';
  if (p.source === 'curve-lp') return `Curve LP: pool ${short(p.via)} holds ${usd(p.capUsd ?? 0)} (${tty(p.note ?? 'real balances ÷ LP supply')})${claimed}`;
  if (p.source === 'vault') return `ERC-4626 share of ${short(p.via)}, backed by ${usd(p.capUsd ?? 0)} the vault holds${claimed}`;
  const fee = p.fee ? ` ${p.fee / 10_000}%` : '';
  return `${p.source === 'dex' ? 'DEX' : 'pool'} ${tty(p.dex)}${fee} ${short(p.pool)} vs ${tty(p.quoteSymbol)}, liquidity ${usd(p.liquidityUsd ?? 0)}`;
}

/** What a core gap means, in words. */
export const coreGapText = (g: NonNullable<Explanation['coreGap']>): string =>
  g === 'read'
    ? 'the RPC did not answer some balance or supply reads at this block'
    : g === 'price'
      ? 'no price source answered for its own supply this time, so it is left out'
      : 'the cap of its own supply is unknown, so it is counted only up to what it holds';

export function formatExplanation(e: Explanation): string {
  const lines: string[] = [];
  lines.push(`${e.address} on ${e.chain} at block ${e.block} (${new Date(e.timestamp * 1000).toISOString()})`);
  lines.push(`  held ${usd(e.totals.heldUsd)} · own token supply ${usd(e.totals.tokenUsd)} · at risk max(held, supply) ${usd(e.totals.totalUsd)}`);
  if (e.coreGap) lines.push(`  VALUE INCOMPLETE: ${coreGapText(e.coreGap)}; the figures are a lower bound, not a measured value (try again)`);
  if (e.totals.thinUsd >= 1) lines.push(`  thin price: ${usd(e.totals.thinUsd)} of the value at risk rests on low-confidence prices`);
  if (e.totals.claimedUsd >= 1) lines.push(`  reported by the contracts themselves and not counted: ${usd(e.totals.claimedUsd)}`);
  lines.push('');
  const row = (src: string, sym: string, amount: number, value: number, prov: string, conf: string) =>
    `  ${src.padEnd(9)} ${tty(sym).slice(0, 14).padEnd(14)} ${amt(amount).padStart(12)} ${usd(value).padStart(10)}  ${conf.padEnd(6)} ${prov}`;
  lines.push(`  ${'source'.padEnd(9)} ${'asset'.padEnd(14)} ${'amount'.padStart(12)} ${'usd'.padStart(10)}  ${'conf'.padEnd(6)} price from`);
  for (const a of e.core.assets) lines.push(row('core', a.symbol, a.amount, a.usd, provenance(a.price), 'high'));
  for (const ad of e.adapters)
    for (const a of ad.assets)
      lines.push(
        row(
          ad.id,
          a.symbol,
          a.amount,
          a.usd,
          `${provenance(a.price)}${a.capped ? ' (capped at the money behind the price)' : ''}${a.claimed ? ` (reported ${amt(a.claimed.amount)}, ${usd(a.claimed.usd)}: not counted)` : ''}${a.note ? ` [${tty(a.note)}]` : ''}`,
          a.price?.level ?? '-',
        ),
      );
  if (!e.core.assets.length && !e.adapters.length) lines.push('  (nothing held)');
  if (e.tokenSelf) {
    lines.push('');
    const s = e.tokenSelf;
    const supply = s.supply === null ? '' : s.price ? ` (supply ${amt(s.supply)} at ${unit(s.price.usd)}, ${provenance(s.price)})` : ` (supply ${amt(s.supply)})`;
    lines.push(`  own token: ${usd(s.usd)}${supply} — ${tty(s.note)}`);
  }
  for (const n of e.notes) lines.push(`  note: ${n}`);
  lines.push('');
  lines.push(`  ${e.stats.ms} ms, ${e.stats.httpPosts} RPC posts, ${e.stats.subcalls} contract calls`);
  return `${lines.join('\n')}\n`;
}

export function formatPrice(p: PriceExplanation): string {
  const lines: string[] = [];
  lines.push(`${p.token} (${tty(p.symbol ?? '?')}, ${p.decimals ?? '?'} decimals) on chain ${p.chainId} at block ${p.block} (${new Date(p.timestamp * 1000).toISOString()})`);
  lines.push(`  price used: ${p.price ? `${unit(p.price.usd)} (${p.price.level}, ${provenance(p.price)})` : 'none'}`);
  lines.push(`  DefiLlama:  ${p.defillama ? `${unit(p.defillama.usd)} (${p.defillama.id})` : 'no price'}`);
  if (p.dex) lines.push(`  DEX:        ${unit(p.dex.usd)} (${p.dex.level} ${p.dex.confidence}, ${provenance(p.dex)}, ${p.dex.pools} pool(s) over ${usd(p.minLiquidityUsd)})`);
  else lines.push(`  DEX:        no pool with at least ${usd(p.minLiquidityUsd)} of quote-side liquidity`);
  for (const c of p.candidates)
    lines.push(`              ${tty(c.dex)}${c.fee ? ` ${c.fee / 10_000}%` : ''} ${c.pool} vs ${tty(c.quoteSymbol)}: ${unit(c.usd)}, liquidity ${usd(c.liquidityUsd)}${c.liquidityUsd < p.minLiquidityUsd ? ' (below minimum)' : ''}`);
  return `${lines.join('\n')}\n`;
}

