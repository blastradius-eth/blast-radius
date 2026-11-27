/**
 * Feature: valuation. Better value-at-risk numbers, so the ranking calls the right teams first.
 *
 * The core counts a contract's native coin, ~40 major tokens and (for priced tokens) its own supply. It misses the
 * long-tail tokens pools hold (alETH, pETH, msETH in the July 2023 Curve pools), LP and vault positions, and any token
 * DefiLlama does not price (the TIME token was worth $0 although its Uniswap pool was drained). This feature adds:
 *
 *  - valuation adapters 'curve', 'univ2', 'erc4626', 'holdings' (registered in that order), each batching through
 *    Multicall3 at the query's block, caching in valuation_* tables and never taking a query down;
 *  - a DEX price source (Uniswap V2 / SushiSwap / Uniswap V3 pools, minimum quote-side liquidity, confidence), used by
 *    the adapters and, through the core's registerPriceSource hook, by the core's own-supply valuation;
 *  - result enricher 'valuation' (row.extras.valuation: adapter value, DEX-priced value, low-confidence flag, which
 *    adapters did not look at the row this time, own supply a Curve pool's balances do not back);
 *  - GET /api/valuation/<chain>/<address>?block= and GET /api/valuation/price/<chain>/<token>?block=;
 *  - CLI 'valuation explain', 'valuation price'; job 'valuation:warm' (fill the caches for a large result set).
 */
import * as registry from '../../core/registry.ts';
import { httpError, registerCommands, registerJob, registerMigration, registerResultEnricher, registerRoutes, registerValuationAdapter, type JobCtx } from '../../core/registry.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { chainIds, getChain, parseChains } from '../../chains.ts';
import { kvGet, now } from '../../db/db.ts';
import { readCommitment } from '../../query/engine.ts';
import { blockTimestamp } from '../../value/valuation.ts';
import { log } from '../../util/log.ts';
import { redact } from '../../config.ts';
import { lpCaps } from './backing.ts';
import { ADAPTERS, explain, explainPrice, formatExplanation, formatPrice, jsonSafe, parseBlock, readerGuard, resolveAt, type BlockSpec } from './explain.ts';
import { headBlock, isAddress, tokenMeta } from './evm.ts';
import { discoveryLoop, holdingsOn, setHoldingsOff } from './holdings.ts';
import { priceTokens } from './pricing.ts';
import { atFor, baseCounted, coreSupportsSkip, replay, runAdapter } from './runner.ts';
import { answeredBy, curvePools, loadPrices, migrate, migrateExactBlocks, migrateRetryUnfinished } from './store.ts';
import { isThin, LIVE_SEC, SOURCE_ID, SOURCE_SINCE_KEY, thinDrop, thinMaterial, UNBACKED_RATIO, unbackedOwnSupply, type AssetDetail, type PriceInfo } from './types.ts';

const isChainId = (id: number) => chainIds().includes(id);

/* ------------------------------------------------------------------------------------------------- schema */

registerMigration({ id: '150-valuation-tables', up: (db) => migrate(db) });
registerMigration({ id: '151-valuation-exact-blocks', up: (db) => migrateExactBlocks(db) });
registerMigration({ id: '152-valuation-retry-unfinished', up: (db) => migrateRetryUnfinished(db) });
// When this database first ran with this feature as the core's price source: own-supply values the core stored at a
// block before that never asked it (explain says so). Only recorded once the core has the hook.
if (typeof (registry as unknown as { registerPriceSource?: unknown }).registerPriceSource === 'function')
  registerMigration({
    id: '153-valuation-price-source-since',
    up: (db) => void db.prepare('INSERT OR IGNORE INTO kv(k, v, updated_at) VALUES (?, ?, ?)').run(SOURCE_SINCE_KEY, JSON.stringify(now()), now()),
  });

/* ------------------------------------------------------------------------------------------------- adapters */

/**
 * The bounded holdings adapter is registered only when it can say "not looked at this time" (the core's ctx.skip(),
 * announced in ADAPTER_CTX_FIELDS) or when BLAST_VALUATION_HOLDINGS_MAX asks for it explicitly; otherwise the core
 * would either cache the addresses it had no time for as holding nothing, or every query would wait for the adapter
 * deadline.
 */
const coreSkips = coreSupportsSkip(registry as unknown as Record<string, unknown>);
const holdingsRegistered = holdingsOn(coreSkips);
setHoldingsOff(
  holdingsRegistered
    ? null
    : process.env.BLAST_VALUATION_HOLDINGS_MAX?.trim() === '0'
      ? 'BLAST_VALUATION_HOLDINGS_MAX=0 turns the holdings adapter off'
      : 'the holdings adapter is off: this core does not pass ctx.skip() to valuation adapters; BLAST_VALUATION_HOLDINGS_MAX=200 turns it on anyway, at the cost of queries waiting for the adapter deadline while lookups are pending',
);
/** The adapters this feature registered with the core, in order. */
export const REGISTERED = ADAPTERS.filter((impl) => impl.id !== 'holdings' || holdingsRegistered);
for (const impl of REGISTERED)
  registerValuationAdapter({ id: impl.id, ...(impl.bounded ? { bounded: true } : {}), value: (chainId, addresses, block, ctx) => runAdapter(impl, chainId, addresses, block, ctx) });

/* ------------------------------------------------------------------------------------------------- enricher */

const isDexLike = (p: PriceInfo | null | undefined) => !!p && (p.source === 'dex' || p.source === 'pool');

export type RowOpts = {
  /** The own-supply value itself was priced by this feature's price source with low confidence. */
  ownThin?: boolean;
  /** Registered adapters of this feature that have no stored answer for the row at its block (not looked at this time). */
  incomplete?: string[];
  /** Registered adapters of this feature that cannot run on the row's chain at all, as configured (no answer, ever, there). */
  unavailable?: string[];
  /** Own supply (a Curve pool's, at DefiLlama's LP price) that the pool's real balances do not back. */
  unbackedUsd?: number;
};

/**
 * Per-row summary of what this feature added, for the row badge and exports. `thinUsd` is how much of the row's
 * value at risk (max(held, own supply)) rests on low-confidence prices, or on an own-supply value the pool's own
 * balances do not back (`unbackedUsd`); the badge shows when that is material. `incomplete` names the adapters that
 * did not look at the row this time (they skipped it, timed out, or failed this time): its value can rise when the same
 * query runs again at the same block. `unavailable` names the ones that cannot run on the row's chain at all, as
 * configured (holdings with no Blockscout route there): the value leaves out what they would add, and running again
 * does not change that. (A boolean third argument is the older `ownThin`.)
 */
export function rowSummary(list: AssetDetail[], row: { heldUsd: number; tokenUsd: number; totalUsd: number }, opts: boolean | RowOpts = {}) {
  const o: RowOpts = typeof opts === 'boolean' ? { ownThin: opts } : opts;
  const adapterUsd = list.reduce((s, d) => s + d.usd, 0);
  const dexUsd = list.filter((d) => isDexLike(d.price)).reduce((s, d) => s + d.usd, 0);
  const lowUsd = list.filter((d) => isThin(d.price)).reduce((s, d) => s + d.usd, 0);
  const unbackedUsd = Math.max(0, o.unbackedUsd ?? 0);
  const thinHeld = o.ownThin ? Math.max(0, row.totalUsd - Math.max(0, row.heldUsd - lowUsd)) : thinDrop(row.heldUsd, row.tokenUsd, lowUsd);
  const thinUsd = Math.max(thinHeld, unbackedUsd);
  const claimedUsd = list.reduce((s, d) => s + (d.claimed && d.claimed.usd > d.usd ? d.claimed.usd - d.usd : 0), 0);
  const bySource: Record<string, number> = {};
  for (const d of list) bySource[d.adapter] = (bySource[d.adapter] ?? 0) + d.usd;
  return {
    adapterUsd,
    dexUsd,
    lowConfidenceUsd: lowUsd,
    thinUsd,
    /** The value at risk would drop by a material amount (at least $1k and 1%) without its low-confidence or unbacked prices. */
    lowConfidence: thinMaterial(thinUsd, row.totalUsd),
    /** Own supply counted at an LP price the pool's real balances do not back (shown, the ranking counts it). */
    unbackedUsd,
    /** What contracts report about themselves beyond what is counted (not in the value). */
    claimedUsd,
    /** Adapters that did not look at this row this time (machine-readable; [] when every one answered). */
    incomplete: o.incomplete ?? [],
    /** Adapters that cannot run on this row's chain at all, as configured ([] when none): asking again does not fill them in. */
    unavailable: o.unavailable ?? [],
    bySource,
    top: list
      .filter((d) => d.usd > 0)
      .sort((a, b) => b.usd - a.usd)
      .slice(0, 3)
      .map((d) => ({ symbol: d.symbol, usd: d.usd, adapter: d.adapter, price: d.price?.source ?? null, level: d.price?.level ?? null })),
  };
}

/** Rows between event-loop yields in the enricher (a 5,000-row result must not hold up other requests). */
const YIELD_EVERY = 250;
const yieldNow = () => new Promise<void>((r) => setImmediate(r));

registerResultEnricher({
  id: 'valuation',
  enrich: async (rows, ctx) => {
    const byChain = new Map<number, typeof rows>();
    for (const r of rows) {
      const list = byChain.get(r.chainId);
      if (list) list.push(r);
      else byChain.set(r.chainId, [r]);
    }
    const ours = REGISTERED.map((a) => a.id as string);
    for (const [chainId, list] of byChain) {
      if (ctx.signal.aborted) return;
      const block = ctx.blocks[String(chainId)];
      if (typeof block !== 'number') continue;
      const ts = kvGet<number>(`blockts:${chainId}:${block}`) ?? (await blockTimestamp(chainId, block));
      const at = atFor(chainId, block, ts);
      const addrs = list.map((r) => r.address);
      const rep = replay(at, addrs);
      // Own-supply values the core priced through this feature's price source sit in its price cache.
      const own = loadPrices(at, list.filter((r) => r.tokenUsd > 0).map((r) => r.address));
      // Which of our adapters answered each row at this block (the core stores every answer it keeps; an address an
      // adapter skipped, timed out on or failed for has none), and which rows are Curve pools (own token = LP token).
      const answered = answeredBy(chainId, block, addrs, ours);
      const pools = curvePools(chainId, list.filter((r) => r.tokenUsd > 0).map((r) => r.address));
      // An adapter that cannot run on this chain at all, as configured (holdings with no Blockscout route here: the
      // core's "cannot run on"), is no gap a later run fills in: its rows are marked `unavailable`, not `incomplete`.
      const never = new Set(REGISTERED.filter((impl) => impl.unavailableOn?.(chainId)).map((impl) => impl.id as string));
      const notLooked = new Map<string, number>();
      let unbackedRows = 0;
      for (const [i, r] of list.entries()) {
        if (i && i % YIELD_EVERY === 0) {
          await yieldNow();
          if (ctx.signal.aborted) return;
        }
        const assets = rep.get(r.address) ?? [];
        const ownThin = r.tokenUsd > 0 && isThin(own.get(r.address));
        const got = answered.get(r.address);
        const missing = ours.filter((id) => !got?.has(id));
        const incomplete = missing.filter((id) => !never.has(id));
        const unavailable = missing.filter((id) => never.has(id));
        for (const id of incomplete) notLooked.set(id, (notLooked.get(id) ?? 0) + 1);
        // A Curve pool's own supply is backed by its coins (its held value), as far as the curve answer is in. A row
        // whose core value is incomplete (a balance read got no answer: results[i].valueIncomplete) says nothing about
        // its backing: its held value may lack what the RPC did not answer, so it is never flagged unbacked.
        const coreGap = !!(r as { valueIncomplete?: unknown }).valueIncomplete;
        const unbackedUsd = !coreGap && pools.has(r.address) && got?.has('curve') ? unbackedOwnSupply(r.heldUsd, r.tokenUsd) : 0;
        const material = unbackedUsd > 0 && thinMaterial(unbackedUsd, r.totalUsd);
        if (material) unbackedRows++;
        if (assets.length || ownThin || incomplete.length || unavailable.length || material)
          r.extras.valuation = rowSummary(assets, r, { ownThin, incomplete, unavailable, unbackedUsd: material ? unbackedUsd : 0 });
      }
      const chain = getChain(chainId).name;
      for (const [id, n] of notLooked)
        ctx.warn(
          `Valuation: ${id} did not look at ${n} of ${list.length} rows on ${chain} at block ${block} this time (extras.valuation.incomplete), so their value may be understated; running the same query at this block again (or the valuation:warm job) fills them in.`,
        );
      if (unbackedRows)
        ctx.warn(
          `Valuation: ${unbackedRows} Curve pool row(s) on ${chain} rank on an own-supply value (DefiLlama's LP price) that is more than ${UNBACKED_RATIO}x what the pool's real balances are worth (extras.valuation.unbackedUsd, marked thin).`,
        );
    }
  },
});

/* ------------------------------------------------------------------------------------------------- price source hook */

/**
 * Without a deadline from the core, new work stops this long after the core asked (older cores dropped a source's
 * whole answer after 15 s). With one, new work stops SOURCE_MARGIN_MS before it, so the answer arrives in time.
 */
export const SOURCE_BUDGET_MS = 9_000;
export const SOURCE_MARGIN_MS = 4_000;

/** What the core passes a price source (older cores: timestamp, block and signal only). */
export type SourceCtx = { timestamp?: number; block?: number; signal?: AbortSignal; deadline?: number; skip?: (tokens: string[]) => void };

/** The block (and its time) a price-source call is about, and its budget. Null for a past time without its block. */
async function sourceAt(chainId: number, c: SourceCtx) {
  const deadline = typeof c.deadline === 'number' && Number.isFinite(c.deadline) ? Math.max(Date.now() + 1_000, c.deadline - SOURCE_MARGIN_MS) : Date.now() + SOURCE_BUDGET_MS;
  // The chain head's pools say nothing about an old block: a past time without its block is not priced at all.
  if (typeof c.block !== 'number' && typeof c.timestamp === 'number' && now() - c.timestamp > LIVE_SEC) return null;
  const block = typeof c.block === 'number' ? c.block : await headBlock(chainId);
  const ts = typeof c.timestamp === 'number' ? c.timestamp : await blockTimestamp(chainId, block);
  return { at: atFor(chainId, block, ts), budget: { signal: c.signal, deadline } };
}

/**
 * The DEX / LP / vault prices as a core price source, for tokens DefiLlama does not price (the core's own-supply
 * valuation). Registered when the core has registerPriceSource. By the hook's contract every token handed over is a
 * DefiLlama miss, so DefiLlama is not asked again; only ERC-20s with a supply at the block reach the DEX discovery
 * (dex.ts suppliedErc20), and their decimals are read before the answer is built. Tokens this call could not settle
 * (the budget ran out, an RPC failure) go to the core's skip(), so the core does not take them as unpriced.
 * Re-entrant calls (the core asking again while this source is pricing) answer nothing, so pricing never recurses.
 */
const inSource = new AsyncLocalStorage<boolean>();
export async function dexPriceSource(chainId: number, tokens: string[], c: SourceCtx = {}) {
  const out = new Map<string, { price: number; decimals?: number; symbol?: string; confidence: number; source: string; liquidityUsd?: number; capUsd?: number }>();
  if (inSource.getStore()) return out;
  return inSource.run(true, async () => {
    const where = await sourceAt(chainId, c);
    if (!where) return out;
    const { at, budget } = where;
    const toks = [...new Set(tokens.map((t) => String(t).toLowerCase()))].filter(isAddress);
    const prices = await priceTokens(at, toks, { signal: budget.signal, deadline: budget.deadline, maxDex: 2_000, llama: false });
    const priced = [...prices].filter(([, p]) => !!p && p.source !== 'defillama');
    // Read already by the pricing (cached): the core scales the supply with these decimals.
    const metaUnknown = new Set<string>();
    const meta = await tokenMeta(chainId, priced.map(([t]) => t), at.block, { signal: budget.signal, unknown: metaUnknown });
    for (const [t, p] of priced) {
      const m = meta.get(t);
      if (!p || !m) continue; // no decimals(): the supply could not be scaled
      out.set(t, { price: p.usd, decimals: m.decimals, symbol: m.symbol, confidence: p.confidence, source: p.source, liquidityUsd: p.liquidityUsd, capUsd: p.capUsd });
    }
    // Not looked at this time (absent from the pricing), or decimals not readable now: the core asks again next time.
    const unsettled = toks.filter((t) => !prices.has(t) || metaUnknown.has(t));
    if (unsettled.length) c.skip?.(unsettled);
    return out;
  });
}

/**
 * caps() for the core (when it has the hook): for tokens DefiLlama prices, the backing of Curve LP tokens whose supply
 * at DefiLlama's price is more than UNBACKED_RATIO times what their pool holds (backing.ts).
 */
export async function dexPriceCaps(chainId: number, tokens: string[], c: SourceCtx = {}): Promise<Map<string, number>> {
  if (inSource.getStore()) return new Map();
  return inSource.run(true, async () => {
    const where = await sourceAt(chainId, c);
    if (!where) return new Map();
    const toks = [...new Set(tokens.map((t) => String(t).toLowerCase()))].filter(isAddress);
    const { caps, unknown } = await lpCaps(where.at, toks, where.budget);
    if (unknown.size) c.skip?.([...unknown]);
    return caps;
  });
}

const reg = registry as unknown as {
  registerPriceSource?: (s: { id: string; prices: typeof dexPriceSource; caps?: typeof dexPriceCaps }) => void;
  registerService?: (s: { id: string; describe?: string; start: (ctx: { signal: AbortSignal; log: (m: string) => void }) => void }) => void;
};
/** Whether this feature prices own supply for the core (the core has registerPriceSource). */
export const PRICE_SOURCE = typeof reg.registerPriceSource === 'function';
if (PRICE_SOURCE) reg.registerPriceSource!({ id: SOURCE_ID, prices: dexPriceSource, caps: dexPriceCaps });

/* ------------------------------------------------------------------------------------------------- service */

// Server only: finish Blockscout discovery for the addresses a query had no time for (the next query is then fast).
// Only with the holdings adapter registered: nothing else queues work for it.
if (typeof reg.registerService === 'function' && holdingsRegistered)
  reg.registerService({
    id: 'valuation:holdings-discovery',
    describe: 'look up, in the background and at the Blockscout pace, the token holdings a query had no time to discover',
    start: (ctx) => {
      void discoveryLoop(ctx.signal, ctx.log).catch((e) => ctx.log(`stopped: ${redact((e as Error)?.message ?? e).slice(0, 200)}`));
    },
  });

/* ------------------------------------------------------------------------------------------------- routes */

/** At most this many explain / price computations at once (each costs RPC calls); more wait or get a 429. */
const MAX_INFLIGHT = 4;
let inflight = 0;
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (inflight >= MAX_INFLIGHT) throw httpError(429, 'Valuation is busy; try again in a few seconds.', { 'Retry-After': '5' });
  inflight++;
  try {
    return await fn();
  } catch (e) {
    if ((e as { status?: number })?.status) throw e;
    const msg = redact((e as Error)?.message ?? e).slice(0, 200);
    if (/not found|header not found|unknown block/i.test(msg)) throw httpError(400, `Block not available: ${msg}`);
    log.warn(`valuation route: ${msg}`);
    throw httpError(502, `Valuation failed upstream: ${msg}`);
  } finally {
    inflight--;
  }
}

const chainParam = (s: string): number => {
  const id = Number(s);
  if (!isChainId(id)) throw httpError(400, `Unknown chain id ${String(s).slice(0, 12)}`);
  return id;
};

const PARAMS = {
  type: 'array',
  prefixItems: [
    { type: 'string', pattern: '^\\d{1,7}$', description: 'chain id' },
    { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: 'address' },
  ],
};
const BLOCK_QUERY = {
  type: 'object',
  properties: { block: { type: 'string', pattern: '^(latest|\\d{1,10})$', description: 'block number, or latest (default)' } },
  additionalProperties: false,
};

registerRoutes([
  {
    method: 'GET',
    path: /^\/api\/valuation\/(\d{1,7})\/(0x[0-9a-fA-F]{40})$/,
    rateLimit: 30,
    describe:
      'Value breakdown of one address at a block: core valuation plus every adapter asset, with price provenance (?block=latest|N). Readers (not admin, when an admin token is set): indexed contracts only, at latest or a block a stored valuation used. Cross-site browser requests are refused.',
    summary: 'Explain an address value',
    params: PARAMS,
    query: BLOCK_QUERY,
    response: {
      type: 'object',
      properties: {
        chainId: { type: 'integer' },
        address: { type: 'string' },
        block: { type: 'integer' },
        timestamp: { type: 'integer' },
        core: { type: 'object' },
        adapters: { type: 'array' },
        tokenSelf: { type: ['object', 'null'] },
        totals: { type: 'object' },
        notes: { type: 'array' },
        stats: { type: 'object' },
      },
    },
    handler: async (ctx) => {
      const chainId = chainParam(ctx.params[0]);
      const address = ctx.params[1].toLowerCase();
      const block = parseBlock(ctx.url.searchParams.get('block'));
      readerGuard(ctx, chainId, block, { address });
      // A person waits on the drawer: interactive, and a reader's PRO lookups are taken from its own budget.
      ctx.send(200, await limited(() => explain(chainId, address, block, undefined, { priority: 'interactive', cost: ctx.cost })));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/valuation\/price\/(\d{1,7})\/(0x[0-9a-fA-F]{40})$/,
    rateLimit: 30,
    describe:
      'Price of one token at a block from DefiLlama, LP / vault derivation and DEX pools, with the pools considered (?block=latest|N). Readers (not admin, when an admin token is set): indexed or already known tokens only, at latest or a block a stored valuation used. Cross-site browser requests are refused.',
    summary: 'Price a token',
    params: PARAMS,
    query: BLOCK_QUERY,
    response: {
      type: 'object',
      properties: {
        token: { type: 'string' },
        block: { type: 'integer' },
        price: { type: ['object', 'null'] },
        defillama: { type: ['object', 'null'] },
        dex: { type: ['object', 'null'] },
        candidates: { type: 'array' },
        minLiquidityUsd: { type: 'number' },
      },
    },
    handler: async (ctx) => {
      const chainId = chainParam(ctx.params[0]);
      const token = ctx.params[1].toLowerCase();
      const block = parseBlock(ctx.url.searchParams.get('block'));
      readerGuard(ctx, chainId, block, { token });
      ctx.send(200, await limited(() => explainPrice(chainId, token, block)));
    },
  },
]);

/* ------------------------------------------------------------------------------------------------- CLI */

function cliChain(values: Record<string, any>): number {
  const ids = parseChains(values.chain ?? []);
  if (ids.length > 1) throw new Error('pass a single --chain');
  return ids[0] ?? 1;
}
function cliAddress(positionals: string[], what: string): string {
  const a = String(positionals[0] ?? '').trim().toLowerCase();
  if (!isAddress(a)) throw new Error(`${what} must be a 0x address (40 hex digits)`);
  return a;
}
const cliBlock = (values: Record<string, any>): BlockSpec => parseBlock(values.block);

registerCommands([
  {
    name: 'valuation explain',
    group: 'Valuation',
    summary: 'value breakdown of one address: core valuation plus every adapter asset, with price provenance',
    usage: 'valuation explain <address> [--chain C] [--block N|latest] [--json]',
    options: {
      chain: { type: 'string', multiple: true, describe: 'chain id, key or alias (default ethereum)' },
      block: { type: 'string', describe: 'block number, or latest (default)' },
      json: { type: 'boolean', describe: 'print the full explanation as JSON' },
    },
    run: async ({ values, positionals }) => {
      const e = await explain(cliChain(values), cliAddress(positionals, 'address'), cliBlock(values), undefined, { priority: 'interactive' });
      process.stdout.write(values.json ? `${jsonSafe(e)}\n` : formatExplanation(e));
    },
  },
  {
    name: 'valuation price',
    group: 'Valuation',
    summary: 'price of one token at a block: DefiLlama, LP / vault derivation and DEX pools (with liquidity and confidence)',
    usage: 'valuation price <token> [--chain C] [--block N|latest] [--json]',
    options: {
      chain: { type: 'string', multiple: true, describe: 'chain id, key or alias (default ethereum)' },
      block: { type: 'string', describe: 'block number, or latest (default)' },
      json: { type: 'boolean', describe: 'print the full answer as JSON' },
    },
    run: async ({ values, positionals }) => {
      const p = await explainPrice(cliChain(values), cliAddress(positionals, 'token'), cliBlock(values));
      process.stdout.write(values.json ? `${jsonSafe(p)}\n` : formatPrice(p));
    },
  },
]);

/* ------------------------------------------------------------------------------------------------- job */

type WarmParams = { chainId: number; block: number | 'latest'; addresses?: string[]; commitment?: string; adapters?: string[] };

/**
 * The addresses of a stored result on one chain, in rank order (at most 10,000), and the block it valued that chain
 * at. Read through the core's readCommitment (stored results are brotli-compressed; every commitment version).
 */
export function commitmentAddresses(id: string, chainId: number): { addresses: string[]; block: number | null } {
  let stored: ReturnType<typeof readCommitment>;
  try {
    stored = readCommitment(id);
  } catch {
    throw httpError(400, `Stored result ${id} is unreadable`);
  }
  if (!stored) throw httpError(404, `No stored result ${id} (unknown, or pruned)`);
  const res = stored.result as unknown as { results?: unknown; blocks?: Record<string, unknown>; block?: unknown };
  const rows = (Array.isArray(res?.results) ? res.results : []) as { chainId?: unknown; address?: unknown }[];
  const addresses = rows
    .filter((r) => (r?.chainId ?? 1) === chainId && isAddress(String(r?.address ?? '').toLowerCase()))
    .map((r) => String(r.address).toLowerCase())
    .slice(0, 10_000);
  const b = res?.blocks?.[String(chainId)] ?? (chainId === 1 ? res?.block : null);
  return { addresses, block: typeof b === 'number' ? b : null };
}

registerJob({
  type: 'valuation:warm',
  describe: 'run the valuation adapters over a large result set without the per-query time limit, so the next query is answered from cache',
  paramsSchema: {
    type: 'object',
    properties: {
      chainId: { type: 'integer', description: 'chain id (default 1)' },
      block: { description: 'block number or "latest" (default: the stored result’s block, else latest)' },
      commitment: { type: 'string', pattern: '^[0-9a-f]{16}$', description: 'a stored result id: warm its addresses' },
      addresses: { type: 'array', items: { type: 'string' }, maxItems: 10000 },
      adapters: { type: 'array', items: { enum: REGISTERED.map((a) => a.id) } },
    },
  },
  normalize: (p: any) => ({
    chainId: p?.chainId === undefined ? 1 : parseChains([p.chainId])[0],
    block: p?.block === undefined || p?.block === 'latest' ? 'latest' : Number(p.block),
    ...(typeof p?.commitment === 'string' ? { commitment: p.commitment.toLowerCase() } : {}),
    ...(Array.isArray(p?.addresses) ? { addresses: p.addresses.slice(0, 10_001).map((a: unknown) => String(a).toLowerCase()) } : {}),
    ...(Array.isArray(p?.adapters) ? { adapters: p.adapters.map(String) } : {}),
  }),
  validate: (p: WarmParams) => {
    const errs: string[] = [];
    if (!isChainId(p.chainId)) errs.push('chainId: unknown chain');
    if (p.block !== 'latest' && !(Number.isInteger(p.block) && p.block > 0)) errs.push('block must be a positive whole number or "latest"');
    if (!p.commitment && !p.addresses?.length) errs.push('give a commitment id or a list of addresses');
    if (p.commitment && !/^[0-9a-f]{16}$/.test(p.commitment)) errs.push('commitment must be 16 hex characters');
    if (p.addresses && (p.addresses.length > 10_000 || !p.addresses.every(isAddress))) errs.push('addresses: at most 10,000 0x addresses');
    if (p.adapters && !p.adapters.every((a) => REGISTERED.some((x) => x.id === a))) errs.push(`adapters: ${REGISTERED.map((a) => a.id).join(', ')}`);
    return errs;
  },
  key: (p: WarmParams) => `${p.chainId}:${p.block}:${p.commitment ?? `${p.addresses?.length ?? 0}:${(p.addresses ?? []).slice(0, 3).join(',')}`}`,
  run: async (p: WarmParams, ctx: JobCtx) => {
    let addresses = p.addresses ?? [];
    let block: BlockSpec = p.block;
    if (p.commitment) {
      const c = commitmentAddresses(p.commitment, p.chainId);
      addresses = c.addresses;
      if (block === 'latest' && c.block !== null) block = c.block;
    }
    const at = await resolveAt(p.chainId, block);
    const impls = REGISTERED.filter((a) => !p.adapters || p.adapters.includes(a.id));
    const summary: Record<string, { addresses: number; withValue: number; usd: number; ms: number; unavailable?: string }> = {};
    // Exhaustive: every address is looked at (holdings has no top N and no clone-group sampling here), in parts small
    // enough for one budget each (holdings is Blockscout-bound: 500 lookups take about 3.5 minutes at the keyless pace).
    const partSize = (id: string) => (id === 'holdings' ? 500 : 2_000);
    const total = impls.reduce((s, impl) => s + Math.ceil(addresses.length / partSize(impl.id)), 0);
    let done = 0;
    for (const impl of impls) {
      const t0 = Date.now();
      let withValue = 0;
      let usd = 0;
      const size = partSize(impl.id);
      for (let i = 0; i < addresses.length; i += size) {
        if (ctx.signal.aborted) return { aborted: true, block: at.block, summary };
        const part = addresses.slice(i, i + size);
        let res: Map<string, { usd: number }[]>;
        try {
          res = await runAdapter(
            impl,
            p.chainId,
            part,
            at.block,
            { countedTokens: baseCounted(p.chainId), timestamp: at.timestamp, signal: ctx.signal },
            { budgetMs: 10 * 60_000, holdPartial: false, mode: { exhaustive: true } },
          );
        } catch (e) {
          // AdapterUnavailable (holdings on a chain without Blockscout): nothing to warm for this adapter.
          summary[impl.id] = { addresses: addresses.length, withValue: 0, usd: 0, ms: Date.now() - t0, unavailable: redact((e as Error)?.message ?? e).slice(0, 200) };
          ctx.log(`${impl.id}: not available: ${summary[impl.id].unavailable}`);
          done += Math.ceil((addresses.length - i) / size);
          break;
        }
        for (const list of res.values()) {
          withValue++;
          usd += list.reduce((s, x) => s + x.usd, 0);
        }
        ctx.progress(++done, total, `${impl.id}: ${Math.min(i + size, addresses.length)}/${addresses.length}`);
      }
      if (summary[impl.id]?.unavailable) continue;
      summary[impl.id] = { addresses: addresses.length, withValue, usd, ms: Date.now() - t0 };
      ctx.log(`${impl.id}: ${withValue} of ${addresses.length} addresses with value, $${Math.round(usd).toLocaleString('en-US')} in ${Date.now() - t0} ms`);
    }
    return { chainId: p.chainId, block: at.block, warmedAt: now(), summary };
  },
});
