/**
 * Read-only asset evidence for ONE already-confirmed managed exact-code match. Authorization and code matching
 * belong to the caller. This module does not search for vulnerabilities, rank deployments or send transactions.
 *
 * Every state read, including configured-factory lookups, uses the caller's exact block. Discovery is deliberately
 * bounded: a current cached holdings list is only a list of candidates, never a historical inventory. Market pools
 * are associations, not affected contracts. The three categories overlap and MUST NOT be added together.
 */
import { getChain } from '../../chains.ts';
import { tokensFor } from '../../value/tokens.ts';
import { blockTimestamp } from '../../value/valuation.ts';
import { blockTag, rpc } from '../../sources/rpc.ts';
import { poolConfidence } from '../valuation/curve.ts';
import { FACTORIES, factoryName, quotesFor, V3_FEES, type Factory } from '../valuation/dex.ts';
import { call, encAddr, encUint, isAddress, multicall, nativeBalances, NATIVE_PLACEHOLDERS, nonZeroAddr, scale, SEL, tokenMeta, word, type Call, type Res } from '../valuation/evm.ts';
import { TOKENS_PER_ADDRESS } from '../valuation/holdings.ts';
import { llamaPrices } from '../valuation/llama.ts';
import { valueOf } from '../valuation/pricing.ts';
import { ADAPTER_BUDGET_MS } from '../valuation/runner.ts';
import { loadHoldings } from '../valuation/store.ts';
import { levelOf, type PriceInfo } from '../valuation/types.ts';
import { MAX_MARKET_QUOTE_TOKENS } from './inventory.ts';

export type ExposureStatus = 'complete' | 'partial' | 'unknown' | 'not-applicable';
export type ExposureCategoryKey = 'matchedPool' | 'heldLp' | 'associatedPools';
export type ExposureAsset = {
  token: string;
  symbol: string;
  decimals: number | null;
  /** Amount counted, bounded by the actual balance; LP positions contain only the holder's pro-rata share. */
  rawAmount: string | null;
  rawBalance: string | null;
  rawReserve?: string;
  amount: number | null;
  usd: number | null;
  price: PriceInfo | null;
  capped?: boolean;
  provenance: string[];
  notes: string[];
};
export type ExposurePool = {
  address: string;
  kind: 'v2' | 'v3' | 'curve';
  venue: string;
  block: number;
  assets: ExposureAsset[];
  knownUsd: number | null;
  status: ExposureStatus;
  unknowns: string[];
  provenance: string[];
};
export type ExposurePosition = {
  token: string;
  backingPool: string;
  kind: 'v2' | 'curve';
  heldRaw: string;
  /** Optional display metadata; heldRaw remains the authoritative token amount when metadata is unavailable. */
  lpTokenMeta?: { symbol: string; decimals: number };
  supplyRaw: string;
  /** Capped at 1; an inconsistent balance/supply report is called out in unknowns. */
  share: number;
  assets: ExposureAsset[];
  knownUsd: number | null;
  status: ExposureStatus;
  unknowns: string[];
  provenance: string[];
};
export type ExposureCategory = {
  status: ExposureStatus;
  knownUsd: number | null;
  assets: ExposureAsset[];
  pools: ExposurePool[];
  positions: ExposurePosition[];
  unknowns: string[];
  evidence: {
    finding: 'assets-observed' | 'none-observed' | 'unresolved' | 'not-applicable';
    checkedCandidates: number;
    nonzeroCandidates: number;
    excludedNotDeployed: number;
    unresolvedCandidates: number;
    unsupportedCandidates: number;
    unpricedAssets: number;
    scopeIncomplete: boolean;
    knownUsdIsLowerBound: boolean;
    notes: string[];
  };
};
export type IncidentExposure = {
  chainId: number;
  address: string;
  block: number;
  timestamp: number;
  categories: Record<ExposureCategoryKey, ExposureCategory>;
  coverage: {
    scope: string;
    heldCandidateSource: string;
    heldCandidates: number;
    heldCandidatesChecked: number;
    heldCandidatesTruncated: number;
    factories: Factory[];
    defaultQuoteTokens: string[];
    marketQuoteTokens: string[];
    quoteTokens: string[];
    v3Fees: number[];
    associatedPoolsFound: number;
    associatedPoolsChecked: number;
    associatedPoolsTruncated: number;
    limits: { heldTokens: number; marketQuoteTokens: number; pools: number; coinsPerPool: number; budgetMs: number };
    complete: false;
  };
  overlaps: { pool: string; categories: ExposureCategoryKey[]; note: string }[];
  notes: string[];
};
export type ExposureInput = {
  chainId: number;
  address: string;
  block: number;
  blockTimestamp?: number;
  /** Optional inventory candidates; balances and backing are always checked on chain at block. */
  heldTokens?: string[];
  /** Optional pairing assets from this managed deployment's saved inventory, in addition to default quotes. */
  marketQuoteTokens?: string[];
  signal?: AbortSignal;
  deadline?: number;
};

/** Injectable boundaries keep fixture tests offline and make the pinned-block contract observable. */
export type ExposureDeps = {
  timestamp: (chainId: number, block: number) => Promise<number>;
  read: (chainId: number, calls: Call[], block: number, signal?: AbortSignal) => Promise<Res[]>;
  /** Historical existence check for unresolved holding candidates only; null means the read failed. */
  code: (chainId: number, addresses: string[], block: number, signal?: AbortSignal) => Promise<Map<string, string | null>>;
  native: (chainId: number, addresses: string[], block: number, signal?: AbortSignal) => Promise<(bigint | null)[]>;
  meta: (chainId: number, tokens: string[], block: number, signal?: AbortSignal) => Promise<Map<string, { decimals: number; symbol: string }>>;
  prices: (chainId: number, tokens: string[], timestamp: number) => Promise<Map<string, PriceInfo>>;
  cachedTokens: (chainId: number, address: string) => string[];
  factories: (chainId: number) => Factory[];
  quotes: (chainId: number) => string[];
};

const MAX_POOLS = 100;
const MAX_COINS = 8; // Same bound as the existing Curve/LP valuation adapters.
const MAX_HOLDING_CODE_CHECKS = 5;
const defaults: ExposureDeps = {
  timestamp: blockTimestamp,
  read: (chainId, calls, block, signal) => multicall(chainId, calls, block, { signal }),
  code: async (chainId, addresses, block, signal) => {
    const out = new Map<string, string | null>(addresses.map((a) => [a, null]));
    if (signal?.aborted) return out;
    const results = await rpc(chainId).batch(addresses.map((a) => ({ method: 'eth_getCode', params: [a, blockTag(block)] })));
    addresses.forEach((a, i) => { const value = results[i]?.result; if (typeof value === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(value)) out.set(a, value); });
    return out;
  },
  native: nativeBalances,
  meta: (chainId, tokens, block, signal) => tokenMeta(chainId, tokens, block, { signal }),
  prices: async (chainId, tokens, timestamp) => {
    // Explicit block time even near head: this path never discovers/prices pools at a different block.
    const got = await llamaPrices(chainId, tokens, timestamp);
    const out = new Map<string, PriceInfo>();
    for (const [t, p] of got) if (typeof p.price === 'number' && p.price > 0 && Number.isFinite(p.price)) {
      const confidence = typeof p.confidence === 'number' && p.confidence > 0 ? Math.min(1, p.confidence) : 0.99;
      out.set(t, { usd: p.price, source: 'defillama', id: t === 'native' ? getChain(chainId).native.llamaId : `${getChain(chainId).llama}:${t}`, confidence, level: levelOf(confidence) });
    }
    return out;
  },
  cachedTokens: (chainId, address) => loadHoldings(chainId, [address]).get(address)?.map((t) => t.token) ?? [],
  factories: (chainId) => FACTORIES[chainId] ?? [],
  quotes: (chainId) => quotesFor(chainId).map((q) => q.address),
};

type Shape = { address: string; kind: ExposurePool['kind']; tokens: string[]; reserves?: bigint[]; factory: string | null; unknowns: string[] };
type ShapeRead = { shape: Shape | null; unknowns: string[] };
const unique = (xs: string[]) => [...new Set(xs)];
const validTokens = (xs: string[]) => unique(xs.map((x) => String(x).toLowerCase()).filter((x) => isAddress(x) && !NATIVE_PLACEHOLDERS.has(x)));
const knownSum = (xs: { usd: number | null }[]): number | null => xs.length && xs.every((x) => x.usd === null) ? null : xs.reduce((sum, x) => sum + (x.usd ?? 0), 0);
const category = (): ExposureCategory => ({ status: 'not-applicable', knownUsd: null, assets: [], pools: [], positions: [], unknowns: [],
  evidence: { finding: 'not-applicable', checkedCandidates: 0, nonzeroCandidates: 0, excludedNotDeployed: 0, unresolvedCandidates: 0, unsupportedCandidates: 0, unpricedAssets: 0, scopeIncomplete: false, knownUsdIsLowerBound: false, notes: [] } });
const state = (known: boolean, gaps: string[]): ExposureStatus => gaps.length ? known ? 'partial' : 'unknown' : 'complete';

export async function incidentExposure(input: ExposureInput, overrides: Partial<ExposureDeps> = {}): Promise<IncidentExposure> {
  const address = String(input.address).toLowerCase();
  if (!isAddress(address)) throw new Error('Exposure address must be an EVM address');
  if (!Number.isSafeInteger(input.block) || input.block <= 0) throw new Error('Exposure requires a pinned positive block number');
  getChain(input.chainId);
  const deps = { ...defaults, ...overrides };
  const requestedDeadline = typeof input.deadline === 'number' && Number.isFinite(input.deadline) ? input.deadline : Infinity;
  const deadline = Math.min(requestedDeadline, Date.now() + ADAPTER_BUDGET_MS);
  const late = () => !!input.signal?.aborted || Date.now() >= deadline;
  const categories = { matchedPool: category(), heldLp: category(), associatedPools: category() };
  const factories = deps.factories(input.chainId).filter((f) => isAddress(f.address));
  const defaultQuoteTokens = validTokens(deps.quotes(input.chainId));
  const marketQuoteTokens = validTokens((input.marketQuoteTokens ?? []).slice(0, MAX_MARKET_QUOTE_TOKENS));
  const quotes = validTokens([...defaultQuoteTokens, ...marketQuoteTokens]);
  const result: IncidentExposure = {
    chainId: input.chainId, address, block: input.block, timestamp: 0, categories,
    coverage: {
      scope: 'One confirmed managed match; supported pool interfaces and configured market venues only',
      heldCandidateSource: 'Explicit inventory candidates, cached current holdings and core token list; no exhaustive historical discovery',
      heldCandidates: 0, heldCandidatesChecked: 0, heldCandidatesTruncated: 0,
      factories, defaultQuoteTokens, marketQuoteTokens, quoteTokens: quotes, v3Fees: [...V3_FEES], associatedPoolsFound: 0, associatedPoolsChecked: 0, associatedPoolsTruncated: 0,
      limits: { heldTokens: TOKENS_PER_ADDRESS, marketQuoteTokens: MAX_MARKET_QUOTE_TOKENS, pools: MAX_POOLS, coinsPerPool: MAX_COINS, budgetMs: ADAPTER_BUDGET_MS }, complete: false,
    },
    overlaps: [],
    notes: [
      'Categories describe different relationships and must not be added into one exposure total.',
      'Associated trading pools are market relationships, not evidence that those pools share a vulnerability.',
      'Known USD counts priced, measured assets and preserves missing evidence. Pool-derived values are estimates; missing reads or prices are never a measured zero.',
      'Balances are state evidence, not an estimate of exploitable loss or money that can be rescued.',
      'V3 values use actual token balances; virtual reserves and price depth are not counted as assets.',
      'Prices are timestamped DefiLlama quotes or explicitly labelled Curve pool-implied estimates capped by actual quote-side backing; no token peg is assumed.',
    ],
  };
  const gap = (c: ExposureCategory, message: string) => { c.unknowns.push(message); c.evidence.finding = 'unresolved'; c.evidence.knownUsdIsLowerBound = true; c.status = state(c.pools.length > 0 || c.positions.length > 0, c.unknowns); };
  if (late()) {
    for (const c of Object.values(categories)) gap(c, 'Exposure was cancelled or its read budget elapsed');
    return result;
  }
  try { result.timestamp = input.blockTimestamp ?? await deps.timestamp(input.chainId, input.block); }
  catch { for (const c of Object.values(categories)) gap(c, 'Block timestamp could not be read; no valuation was attempted'); return result; }
  if (!Number.isSafeInteger(result.timestamp) || result.timestamp <= 0) {
    for (const c of Object.values(categories)) gap(c, 'Block timestamp was invalid; no valuation was attempted');
    return result;
  }
  const read = async (calls: Call[]): Promise<Res[]> => {
    if (late()) return calls.map(() => null);
    try { const xs = await deps.read(input.chainId, calls, input.block, input.signal); return calls.map((_, i) => xs[i] ?? null); }
    catch { return calls.map(() => null); }
  };
  const shapeCache = new Map<string, Promise<ShapeRead>>();
  const shapeAt = (pool: string): Promise<ShapeRead> => {
    const cached = shapeCache.get(pool);
    if (cached) return cached;
    const p = (async (): Promise<ShapeRead> => {
      const first = await read([call(pool, SEL.token0), call(pool, SEL.token1), call(pool, SEL.getReserves), call(pool, SEL.slot0), call(pool, SEL.factory)]);
      const t0 = nonZeroAddr(first[0]);
      const t1 = nonZeroAddr(first[1]);
      const factory = nonZeroAddr(first[4]);
      const r0 = word(first[2], 0);
      const r1 = word(first[2], 1);
      if (t0 && t1 && t0 !== t1 && r0 !== null && r1 !== null)
        return { shape: { address: pool, kind: 'v2', tokens: [t0, t1], reserves: [r0, r1], factory, unknowns: [] }, unknowns: [] };
      if (t0 && t1 && t0 !== t1 && word(first[3]) !== null)
        return { shape: { address: pool, kind: 'v3', tokens: [t0, t1], factory, unknowns: [] }, unknowns: [] };
      const coins = await read([SEL.coinsU, SEL.coinsI].flatMap((sel) => Array.from({ length: MAX_COINS }, (_, i) => call(pool, sel, encUint(i)))));
      const lists = [0, MAX_COINS].map((start) => {
        const tokens: string[] = [];
        let incomplete = false;
        for (let i = 0; i < MAX_COINS; i++) {
          const r = coins[start + i];
          if (r === null) { incomplete = true; break; }
          const token = nonZeroAddr(r);
          if (!token) break;
          if (tokens.includes(token)) { incomplete = true; break; }
          tokens.push(token);
        }
        return { tokens, incomplete: incomplete || tokens.length === MAX_COINS };
      });
      const list = lists.find((x) => x.tokens.length >= 2);
      if (list) {
        const unknowns = list.incomplete ? ['Pool coin enumeration was interrupted or reached the eight-coin bound'] : [];
        return { shape: { address: pool, kind: 'curve', tokens: list.tokens, factory, unknowns }, unknowns };
      }
      return { shape: null, unknowns: first.slice(0, 4).some((r) => r === null) || lists.some((l) => l.incomplete) ? ['Supported pool interfaces could not be fully read'] : [] };
    })();
    shapeCache.set(pool, p);
    return p;
  };

  const poolCache = new Map<string, Promise<ExposurePool>>();
  const poolAssets = (shape: Shape): Promise<ExposurePool> => {
    const existing = poolCache.get(shape.address);
    if (existing) return existing;
    const pending = (async (): Promise<ExposurePool> => {
      const unknowns = [...shape.unknowns];
      const erc20 = shape.tokens.filter((t) => !NATIVE_PLACEHOLDERS.has(t));
      const hasNative = erc20.length !== shape.tokens.length;
      // Some Curve pools declare WETH in coins() while holding native ETH. Declared coins are not a complete
      // custody inventory: independently check the actual native balance at the same pinned block.
      const readNative = hasNative || shape.kind === 'curve';
      const balances = await read(erc20.map((t) => call(t, SEL.balanceOf, encAddr(shape.address))));
      let native: bigint | null = null;
      let meta = new Map<string, { decimals: number; symbol: string }>();
      let prices = new Map<string, PriceInfo>();
      if (!late()) {
        const reads = await Promise.allSettled([
          deps.meta(input.chainId, erc20, input.block, input.signal),
          deps.prices(input.chainId, [...erc20, ...(readNative ? ['native'] : [])], result.timestamp),
          readNative ? deps.native(input.chainId, [shape.address], input.block, input.signal) : Promise.resolve([]),
        ]);
        if (reads[0].status === 'fulfilled') meta = reads[0].value;
        if (reads[1].status === 'fulfilled') prices = reads[1].value;
        if (reads[2].status === 'fulfilled') native = reads[2].value[0] ?? null;
      }
      if (shape.kind === 'curve' && !hasNative && native === null)
        unknowns.push('Native pool balance could not be read independently of the declared coins');
      let bi = 0;
      const observedNative = shape.kind === 'curve' && !hasNative && native !== null && native > 0n;
      const assetTokens = [...shape.tokens, ...(observedNative ? ['native'] : [])];
      const assets: ExposureAsset[] = assetTokens.map((t, i) => {
        const isNative = NATIVE_PLACEHOLDERS.has(t);
        const raw = isNative ? native : word(balances[bi++]);
        const m = isNative ? getChain(input.chainId).native : meta.get(t);
        const price = prices.get(isNative ? 'native' : t) ?? null;
        const reserve = shape.reserves?.[i];
        const counted = raw === null ? null : reserve !== undefined && reserve < raw ? reserve : raw;
        const amount = counted !== null && m ? scale(counted, m.decimals) : null;
        const notes: string[] = [];
        if (observedNative && t === 'native') notes.push('Native coin is held in addition to the declared ERC-20 coins; a wrapped-native coin declaration does not describe the actual native custody balance');
        if (raw === null) unknowns.push(`${t}: actual pool balance could not be read`);
        if (!m) unknowns.push(`${t}: token decimals could not be read`);
        if (counted !== null && counted > 0n && !price) unknowns.push(`${t}: no timestamped USD price`);
        if (reserve !== undefined && raw !== null && reserve > raw) notes.push('Reported reserve exceeds the actual balance; only the real balance is counted');
        if (reserve !== undefined && raw !== null && raw > reserve) notes.push('Actual balance exceeds the reported reserve; only the reserve is counted');
        const valued = amount !== null && price ? valueOf(amount, price) : null;
        return {
          token: isNative ? 'native' : t, symbol: m?.symbol ?? '?', decimals: m?.decimals ?? null,
          rawAmount: counted?.toString() ?? null, rawBalance: raw?.toString() ?? null,
          ...(reserve !== undefined ? { rawReserve: reserve.toString() } : {}), amount,
          usd: counted === 0n ? 0 : valued?.usd ?? null, ...(valued?.capped ? { capped: true } : {}),
          price, provenance: [isNative ? 'eth_getBalance(pool)' : 'token.balanceOf(pool)', ...(isNative && shape.kind === 'curve' ? ['observed native pool balance'] : []), ...(reserve !== undefined ? ['min(getReserves(), actual balance)'] : [])], notes,
        };
      });
      // Reuse the Curve adapter's final fallback: a small get_dy quote at this exact block against a priced
      // declared coin, capped by that coin's actual USD backing. This is pool-specific evidence, never a peg or a
      // reusable market price. An observed native balance absent from coins() has no quote index and is excluded.
      if (shape.kind === 'curve' && !late()) {
        const declared = assets.slice(0, shape.tokens.length);
        const reference = declared.map((a, i) => ({ a, i })).filter(({ a }) => a.price && a.amount !== null && a.amount > 0 && a.usd !== null && a.usd > 0)
          .sort((a, b) => b.a.usd! - a.a.usd!)[0];
        if (reference) {
          const implied = declared.map((a, i) => ({ a, i })).filter(({ a }) => !a.price && a.rawAmount !== null && BigInt(a.rawAmount) > 0n && a.decimals !== null && a.token !== 'native')
            .map((x) => ({ ...x, dx: BigInt(x.a.rawAmount!) / 10_000n > 0n ? BigInt(x.a.rawAmount!) / 10_000n : 1n }));
          const quotes = await read(implied.flatMap((x) => [call(shape.address, SEL.getDyI, encUint(x.i), encUint(reference.i), encUint(x.dx)), call(shape.address, SEL.getDyU, encUint(x.i), encUint(reference.i), encUint(x.dx))]));
          implied.forEach((x, i) => {
            const got = word(quotes[2 * i]) || word(quotes[2 * i + 1]);
            if (!got || got <= 0n || reference.a.decimals === null || !reference.a.price) return;
            const usd = scale(got, reference.a.decimals) / scale(x.dx, x.a.decimals!) * reference.a.price.usd;
            if (!(usd > 0) || !Number.isFinite(usd)) return;
            const liquidityUsd = reference.a.usd!;
            const confidence = poolConfidence(liquidityUsd);
            x.a.price = { usd, source: 'pool', pool: shape.address, dex: 'Curve', quote: shape.tokens[reference.i], quoteSymbol: reference.a.symbol,
              liquidityUsd, capUsd: liquidityUsd, confidence, level: levelOf(confidence),
              note: `Pool-implied get_dy quote at block ${input.block}, capped by the priced coin's actual backing; not an independent market price` };
            const valued = valueOf(x.a.amount!, x.a.price);
            x.a.usd = valued.usd;
            if (valued.capped) x.a.capped = true;
            x.a.provenance.push(`get_dy(${x.i}, ${reference.i}, ${x.dx}) at the pinned block`, 'Pool-specific implied price bounded by actual quote-side backing');
            x.a.notes.push(x.a.price.note!);
            const missing = `${shape.tokens[x.i]}: no timestamped USD price`;
            const index = unknowns.indexOf(missing);
            if (index >= 0) unknowns.splice(index, 1);
          });
        }
      }
      return { address: shape.address, kind: shape.kind, venue: factoryName(input.chainId, shape.factory) ?? (shape.kind === 'curve' ? 'Curve-style pool' : `${shape.kind.toUpperCase()} pool`), block: input.block,
        assets, knownUsd: knownSum(assets), status: state(assets.some((a) => a.rawAmount !== null), unknowns), unknowns: unique(unknowns), provenance: ['Supported pool interface read at the pinned block', 'Actual backing balances at the pinned block'] };
    })();
    poolCache.set(shape.address, pending);
    return pending;
  };
  const finish = (c: ExposureCategory) => {
    c.assets = c.pools.flatMap((p) => p.assets).concat(c.positions.flatMap((p) => p.assets));
    c.unknowns = unique([...c.unknowns, ...c.pools.flatMap((p) => p.unknowns), ...c.positions.flatMap((p) => p.unknowns)]);
    const positionGroups = new Map<string, ExposurePosition[]>();
    for (const p of c.positions) positionGroups.set(p.backingPool, [...(positionGroups.get(p.backingPool) ?? []), p]);
    for (const [pool, ps] of positionGroups) if (ps.length > 1)
      c.unknowns.push(`${pool}: multiple LP tokens name the same backing pool; only the largest observed claim enters this category's known value`);
    const rows = [...c.pools, ...c.positions];
    const measured = rows.length > 0 || c.evidence.checkedCandidates > 0;
    if (c.status !== 'not-applicable' || rows.length || c.unknowns.length)
      c.status = c.unknowns.length || c.evidence.scopeIncomplete ? measured ? 'partial' : 'unknown' : 'complete';
    const knownPositions = [...positionGroups.values()].map((ps) => ({ usd: ps.every((p) => p.knownUsd === null) ? null : Math.max(...ps.map((p) => p.knownUsd ?? 0)) }));
    const observedNoSupportedValue = measured && (c.evidence.nonzeroCandidates === 0 || (c.evidence.unresolvedCandidates === 0 && c.evidence.unsupportedCandidates >= c.evidence.nonzeroCandidates));
    c.knownUsd = rows.length ? knownSum([...c.pools.map((p) => ({ usd: p.knownUsd })), ...knownPositions]) : c.status !== 'not-applicable' && observedNoSupportedValue ? 0 : null;
    c.evidence.unpricedAssets = c.assets.filter((a) => a.rawAmount !== null && BigInt(a.rawAmount) > 0n && !a.price).length;
    c.evidence.finding = c.status === 'not-applicable' ? 'not-applicable'
      : c.assets.some((a) => a.rawAmount !== null && BigInt(a.rawAmount) > 0n) ? 'assets-observed'
      : rows.length && !c.assets.some((a) => a.rawAmount !== null) ? 'unresolved'
      : observedNoSupportedValue ? 'none-observed' : 'unresolved';
    c.evidence.knownUsdIsLowerBound = c.evidence.scopeIncomplete || c.unknowns.length > 0 || c.evidence.unpricedAssets > 0 || c.assets.some((a) => !!a.capped || a.rawAmount === null);
    if (c.assets.some((a) => a.price?.source === 'pool')) c.evidence.notes.push('Includes pool-implied estimates, not independent market prices; source, confidence and backing caps are recorded per asset');
    c.evidence.notes = unique(c.evidence.notes);
  };

  const matched = await shapeAt(address);
  if (matched.shape) {
    categories.matchedPool.evidence.checkedCandidates = 1;
    categories.matchedPool.pools.push(await poolAssets(matched.shape));
  } else {
    categories.matchedPool.unknowns.push(...matched.unknowns);
    if (matched.unknowns.length) categories.matchedPool.evidence.unresolvedCandidates = 1;
    else categories.matchedPool.evidence.checkedCandidates = 1;
  }
  finish(categories.matchedPool);

  // Holders are checked before LP probes; only positive candidates cost backing reads. No fresh Blockscout lookup.
  let cached: string[] = [];
  try { cached = deps.cachedTokens(input.chainId, address); }
  catch { categories.heldLp.unknowns.push('Cached holding candidates were unavailable'); }
  const allHeld = validTokens([...(input.heldTokens ?? []), ...cached, ...tokensFor(input.chainId).map((t) => t.address)]).filter((t) => t !== address);
  const held = allHeld.slice(0, TOKENS_PER_ADDRESS);
  result.coverage.heldCandidates = allHeld.length;
  result.coverage.heldCandidatesTruncated = allHeld.length - held.length;
  categories.heldLp.status = 'complete';
  categories.heldLp.evidence.scopeIncomplete = true;
  categories.heldLp.evidence.notes.push('Holding candidates are bounded and may omit LP tokens held at this historical block');
  if (allHeld.length > held.length) categories.heldLp.evidence.notes.push('Holding candidates exceeded the token bound');
  const heldReads = await read(held.map((t) => call(t, SEL.balanceOf, encAddr(address))));
  const existenceCandidates = held.filter((_, i) => word(heldReads[i]) === null).slice(0, MAX_HOLDING_CODE_CHECKS);
  let existence = new Map<string, string | null>();
  if (existenceCandidates.length && !late()) {
    try { existence = await deps.code(input.chainId, existenceCandidates, input.block, input.signal); }
    catch { /* Missing existence evidence stays unresolved, never an empty-code conclusion. */ }
  }
  const unresolvedHeld = new Set<string>();
  const unsupportedHeld = new Set<string>();
  result.coverage.heldCandidatesChecked = heldReads.filter((r) => word(r) !== null).length;
  categories.heldLp.evidence.checkedCandidates = result.coverage.heldCandidatesChecked;
  for (let i = 0; i < held.length; i++) {
    const token = held[i];
    const amount = word(heldReads[i]);
    if (amount === null) {
      if (existence.get(token) === '0x') {
        categories.heldLp.evidence.excludedNotDeployed++;
        categories.heldLp.evidence.notes.push(`${token}: no runtime code at the pinned block; excluded from historical holding candidates`);
      } else {
        unresolvedHeld.add(token);
        categories.heldLp.unknowns.push(`${token}: candidate balance could not be read`);
      }
      continue;
    }
    if (amount === 0n) continue;
    categories.heldLp.evidence.nonzeroCandidates++;
    if (late()) { unresolvedHeld.add(token); categories.heldLp.unknowns.push('LP backing reads stopped at the read budget'); continue; }
    let linked: Shape | null = null;
    const direct = await shapeAt(token);
    if (direct.shape?.kind === 'v2') linked = direct.shape;
    else {
      const lp = await read([call(token, SEL.getVirtualPrice), call(token, SEL.minter)]);
      const own = word(lp[0]);
      const minter = nonZeroAddr(lp[1]);
      if (own !== null && own > 0n && direct.shape?.kind === 'curve') linked = direct.shape;
      else if (minter && minter !== token) {
        const back = await read([call(minter, SEL.lpToken), call(minter, SEL.token)]);
        if (back.some((r) => nonZeroAddr(r) === token)) {
          const pool = await shapeAt(minter);
          if (pool.shape?.kind === 'curve') linked = pool.shape;
          else { if (pool.unknowns.length) unresolvedHeld.add(token); categories.heldLp.unknowns.push(...pool.unknowns.map((s) => `${token}: ${s}`)); }
        } else if (back.some((r) => r === null)) { unresolvedHeld.add(token); categories.heldLp.unknowns.push(`${token}: reciprocal LP/pool link could not be read`); }
      } else if (lp.some((r) => r === null)) { unresolvedHeld.add(token); categories.heldLp.unknowns.push(`${token}: LP classification could not be read`); }
    }
    if (!linked || linked.kind === 'v3') {
      if (direct.unknowns.length) unresolvedHeld.add(token);
      if (!unresolvedHeld.has(token)) unsupportedHeld.add(token);
      categories.heldLp.unknowns.push(...direct.unknowns.map((s) => `${token}: ${s}`)); continue;
    }
    const supply = word((await read([call(token, SEL.totalSupply)]))[0]);
    if (supply === null || supply <= 0n) { unresolvedHeld.add(token); categories.heldLp.unknowns.push(`${token}: LP supply is missing or zero`); continue; }
    const backing = await poolAssets(linked);
    const bounded = amount > supply ? supply : amount;
    const share = Number(bounded * 10n ** 18n / supply) / 1e18;
    const unknowns = [...backing.unknowns];
    if (amount > supply) unknowns.push('Reported LP balance exceeds total supply; the ownership share was capped at 100%');
    const assets = backing.assets.map((a): ExposureAsset => {
      const raw = a.rawAmount === null ? null : BigInt(a.rawAmount) * bounded / supply;
      return { ...a, rawAmount: raw?.toString() ?? null,
        amount: raw !== null && a.decimals !== null ? scale(raw, a.decimals) : null,
        usd: a.usd === null ? null : a.usd * share, provenance: [...a.provenance, 'LP balance / totalSupply, capped at 100%'], notes: [...a.notes, 'Pro-rata backing; not an estimate of immediately redeemable liquidity'] };
    });
    categories.heldLp.positions.push({ token, backingPool: linked.address, kind: linked.kind, heldRaw: amount.toString(), supplyRaw: supply.toString(), share,
      assets, knownUsd: knownSum(assets), status: state(true, unknowns), unknowns, provenance: [linked.address === token ? 'LP token is the backing pool' : 'LP minter points to pool and pool token()/lp_token() points back', 'Holder balance and LP supply read at the pinned block'] });
  }
  categories.heldLp.evidence.unresolvedCandidates = unresolvedHeld.size;
  categories.heldLp.evidence.unsupportedCandidates = unsupportedHeld.size;
  if (unsupportedHeld.size) categories.heldLp.evidence.notes.push(`${unsupportedHeld.size} positive holding candidate(s) did not validate as a supported LP position`);
  finish(categories.heldLp);

  // Related venues are a bounded factory query for the matched address as an asset, not a vulnerability search.
  const associated = categories.associatedPools;
  associated.status = 'complete';
  associated.evidence.scopeIncomplete = true;
  associated.evidence.notes.push('Market coverage is limited to the configured factories, default quotes plus saved optional pairing assets, and V3 fees; no pools observed here does not establish no liquidity elsewhere');
  const plan: { factory: Factory; quote: string; fee?: number }[] = [];
  for (const factory of factories) for (const quote of quotes) if (quote !== address) {
    if (factory.kind === 'v2') plan.push({ factory, quote });
    else for (const fee of V3_FEES) plan.push({ factory, quote, fee });
  }
  if (!plan.length) gap(associated, 'No supported factories and quote tokens are configured for this chain');
  const candidates = await read(plan.map((p) => call(p.factory.address, p.factory.kind === 'v2' ? SEL.getPair : SEL.getPool, encAddr(address), encAddr(p.quote), ...(p.fee === undefined ? [] : [encUint(p.fee)]))));
  const found = new Map<string, { factory: Factory; quote: string; fee?: number }[]>();
  plan.forEach((p, i) => {
    if (candidates[i] === null) { associated.evidence.unresolvedCandidates++; associated.unknowns.push(`${p.factory.name}: configured market lookup was unavailable`); }
    else if (word(candidates[i]) !== null) associated.evidence.checkedCandidates++;
    else { associated.evidence.unsupportedCandidates++; associated.unknowns.push(`${p.factory.name}: configured market lookup did not return a usable address`); }
    const pool = nonZeroAddr(candidates[i]);
    if (pool) found.set(pool, [...(found.get(pool) ?? []), p]);
  });
  associated.evidence.nonzeroCandidates = found.size;
  result.coverage.associatedPoolsFound = found.size;
  result.coverage.associatedPoolsTruncated = Math.max(0, found.size - MAX_POOLS);
  if (found.size > MAX_POOLS) associated.unknowns.push('Associated pools exceeded the pool bound');
  for (const [pool, refs] of [...found].slice(0, MAX_POOLS)) {
    if (late()) { associated.unknowns.push('Associated pool reads stopped at the read budget'); break; }
    const seen = await shapeAt(pool);
    const shape = seen.shape;
    result.coverage.associatedPoolsChecked++;
    const ref = shape && refs.find((r) => r.factory.kind === shape.kind && r.factory.address === shape.factory && shape.tokens.length === 2 && shape.tokens.includes(address) && shape.tokens.includes(r.quote));
    if (!shape || !ref) { associated.evidence.unresolvedCandidates++; associated.unknowns.push(`${pool}: factory and token relationship could not be validated`); continue; }
    const evidence = await poolAssets(shape);
    associated.pools.push({ ...evidence, venue: ref.factory.name, provenance: [...evidence.provenance, `Configured factory ${ref.factory.address}: ${ref.factory.kind === 'v2' ? 'getPair' : `getPool fee ${ref.fee}`}`, 'Pool factory() and both tokens matched the factory lookup'] });
  }
  finish(associated);

  const memberships = new Map<string, Set<ExposureCategoryKey>>();
  for (const [key, c] of Object.entries(categories) as [ExposureCategoryKey, ExposureCategory][]) {
    for (const pool of [...c.pools.map((p) => p.address), ...c.positions.map((p) => p.backingPool)]) {
      const keys = memberships.get(pool) ?? new Set<ExposureCategoryKey>(); keys.add(key); memberships.set(pool, keys);
    }
  }
  for (const [pool, keys] of memberships) if (keys.size > 1) result.overlaps.push({ pool, categories: [...keys], note: 'Same backing pool appears in multiple categories; do not add these amounts' });
  for (const pool of unique(categories.heldLp.positions.map((p) => p.backingPool)))
    if (categories.heldLp.positions.filter((p) => p.backingPool === pool).length > 1)
      result.overlaps.push({ pool, categories: ['heldLp'], note: 'Multiple LP tokens claim the same backing pool; only the largest claim is counted in known held-LP value' });
  // Display metadata runs last so its optional read cannot consume the budget for financial evidence. One batch
  // covers only validated positions; missing metadata never changes measured holdings, USD values or coverage.
  const lpTokens = unique(categories.heldLp.positions.map((position) => position.token)).slice(0, TOKENS_PER_ADDRESS);
  if (lpTokens.length && !late()) {
    try {
      const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - Date.now())));
      const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
      const metadata = await deps.meta(input.chainId, lpTokens, input.block, signal);
      for (const position of categories.heldLp.positions) {
        const meta = metadata.get(position.token);
        if (meta && typeof meta.symbol === 'string' && meta.symbol.length <= 128
          && Number.isInteger(meta.decimals) && meta.decimals >= 0 && meta.decimals <= 77)
          position.lpTokenMeta = { symbol: meta.symbol, decimals: meta.decimals };
      }
    } catch { /* Optional display metadata cannot invalidate the measured holding or its backing. */ }
  }
  return result;
}
