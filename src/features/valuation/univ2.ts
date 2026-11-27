/**
 * 'univ2' valuation adapter: Uniswap-V2-style pairs (token0(), token1(), getReserves()), forks included; factory()
 * names the fork for provenance (Uniswap V2, SushiSwap, QuickSwap, or "V2 fork"). Both sides are reported (the
 * dedupe drops the side the core already counts, usually WETH or a stablecoin). getReserves() is the pair's own
 * report, so each side counts at most what the pair really holds (the token's balanceOf(pair)); a reserve above that
 * is shown as reported, never counted. Each side is priced by DefiLlama, LP/vault derivation or the DEX source;
 * failing that, it is implied by the pair against its priced side (a constant-product pool holds equal value on both
 * sides), capped at that side's real value, with low-to-medium confidence.
 */
import { call, encAddr, multicall, nonZeroAddr, scale, SEL, tokenMeta, word, wordAddr } from './evm.ts';
import { factoryName } from './dex.ts';
import { poolConfidence } from './curve.ts';
import { priceTokens, valueOf } from './pricing.ts';
import { classify, judgeWith, type AdapterImpl, type RunResult } from './runner.ts';
import { loadShapes, saveShapes } from './store.ts';
import { levelOf, type AssetDetail, type At, type Budget, type PriceInfo } from './types.ts';

export type PairShape = { t0: string; t1: string; factory: string | null };

async function shapesFor(at: At, addrs: string[], budget: Budget): Promise<{ shapes: Map<string, PairShape>; unknown: Set<string> }> {
  const shapes = loadShapes<PairShape>(at.chainId, 'univ2', addrs);
  const rest = addrs.filter((a) => !shapes.has(a));
  const { members, unknown } = await classify(
    at,
    'univ2',
    rest,
    (a) => [call(a, SEL.token0), call(a, SEL.token1), call(a, SEL.getReserves)],
    judgeWith((r) => !!wordAddr(r[0]) && !!wordAddr(r[1]) && !!r[2]?.ok && r[2].data.length >= 2 + 64 * 3),
    budget,
  );
  const list = [...members.keys()];
  if (!list.length) return { shapes, unknown };
  const res = await multicall(
    at.chainId,
    list.flatMap((a) => [call(a, SEL.token0), call(a, SEL.token1), call(a, SEL.factory)]),
    at.block,
    { signal: budget.signal },
  );
  const fresh = new Map<string, PairShape>();
  list.forEach((a, k) => {
    const t0 = nonZeroAddr(res[3 * k]);
    const t1 = nonZeroAddr(res[3 * k + 1]);
    if (res[3 * k] === null || res[3 * k + 1] === null) unknown.add(a);
    if (!t0 || !t1) return;
    const s = { t0, t1, factory: nonZeroAddr(res[3 * k + 2]) };
    shapes.set(a, s);
    if (res[3 * k + 2] !== null) fresh.set(a, s);
  });
  saveShapes(at.chainId, 'univ2', fresh);
  return { shapes, unknown };
}

async function run(at: At, addrs: string[], budget: Budget): Promise<RunResult> {
  const out: RunResult = new Map();
  const { shapes, unknown } = await shapesFor(at, addrs, budget);
  for (const a of unknown) if (!shapes.has(a)) out.set(a, { assets: [], complete: false });
  const pairs = [...shapes];
  if (!pairs.length) return out;
  if (budget.signal?.aborted) {
    for (const [a] of pairs) out.set(a, { assets: [], complete: false }); // found but not valued: ask again
    return out;
  }

  // Per pair: getReserves(), and what the pair really holds of each token.
  const reads = await multicall(
    at.chainId,
    pairs.flatMap(([p, s]) => [call(p, SEL.getReserves), call(s.t0, SEL.balanceOf, encAddr(p)), call(s.t1, SEL.balanceOf, encAddr(p))]),
    at.block,
    { signal: budget.signal },
  );
  const tokens = [...new Set(pairs.flatMap(([, s]) => [s.t0, s.t1]))];
  const metaUnknown = new Set<string>();
  const meta = await tokenMeta(at.chainId, tokens, at.block, { signal: budget.signal, unknown: metaUnknown });
  const live = pairs.filter((_, i) => (word(reads[3 * i], 0) ?? 0n) > 0n || (word(reads[3 * i], 1) ?? 0n) > 0n);
  const prices = await priceTokens(at, [...new Set(live.flatMap(([, s]) => [s.t0, s.t1]))], { signal: budget.signal, deadline: budget.deadline });

  pairs.forEach(([p, s], i) => {
    const r = reads[3 * i];
    if (r === null || reads[3 * i + 1] === null || reads[3 * i + 2] === null) {
      out.set(p, { assets: [], complete: false });
      return;
    }
    const r0 = word(r, 0);
    const r1 = word(r, 1);
    if (r0 === null || r1 === null) {
      out.set(p, { assets: [], complete: true }); // no reserves at this block (not deployed yet, or not a pair after all)
      return;
    }
    const m0 = meta.get(s.t0);
    const m1 = meta.get(s.t1);
    if (!m0 || !m1) {
      out.set(p, { assets: [], complete: !metaUnknown.has(s.t0) && !metaUnknown.has(s.t1) }); // a side that is no ERC-20
      return;
    }
    // A balanceOf that reverts proves nothing is held: count 0 of that side.
    const held = (k: number) => word(reads[3 * i + 1 + k]) ?? 0n;
    const side = [
      { token: s.t0, reserve: r0, held: held(0), m: m0, price: prices.get(s.t0) },
      { token: s.t1, reserve: r1, held: held(1), m: m1, price: prices.get(s.t1) },
    ].map((x) => {
      const raw = x.reserve < x.held ? x.reserve : x.held;
      return { ...x, raw, amount: scale(raw, x.m.decimals), reported: scale(x.reserve, x.m.decimals) };
    });
    let complete = true;
    const assets: AssetDetail[] = [];
    side.forEach((x, k) => {
      if (x.raw <= 0n && x.reserve <= 0n) return;
      const other = side[1 - k];
      let price: PriceInfo | null | undefined = x.price;
      if (!price && other.price && other.amount > 0 && x.amount > 0) {
        const liquidityUsd = other.amount * other.price.usd;
        const confidence = poolConfidence(liquidityUsd);
        price = {
          usd: liquidityUsd / x.amount,
          source: 'pool',
          pool: p,
          dex: factoryName(at.chainId, s.factory) ?? (s.factory ? 'V2 fork' : 'V2 pair'),
          quote: other.token,
          quoteSymbol: other.m.symbol,
          liquidityUsd,
          capUsd: liquidityUsd,
          confidence,
          level: levelOf(confidence),
        };
      }
      if (price === undefined && x.amount > 0) complete = false; // not priced this time (budget): ask again
      const { usd, capped } = valueOf(x.amount, price);
      const over = x.reported > x.amount * 1.01 && x.reserve - x.raw > 1n;
      assets.push({
        adapter: 'univ2',
        token: x.token,
        symbol: x.m.symbol,
        decimals: x.m.decimals,
        amount: x.amount,
        usd,
        price: price ?? null,
        ...(capped ? { capped } : {}),
        ...(over ? { claimed: { amount: x.reported, usd: valueOf(x.reported, price).usd }, note: 'getReserves() reports more than the pair holds: its real balance is counted' } : {}),
      });
    });
    out.set(p, { assets: assets.sort((a, b) => b.usd - a.usd), complete });
  });
  return out;
}

export const univ2Adapter: AdapterImpl = { id: 'univ2', run };
