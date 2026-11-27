/**
 * What really backs a Curve LP token's supply: the coins its pool holds, read and priced at the block exactly as the
 * 'curve' adapter values the pool (balanceOf the pool for each coin, the native balance for ETH; DefiLlama, LP /
 * vault derivation, DEX pools, and for a coin nothing prices, the pool itself: get_dy against its most valuable
 * priced coin, at most that coin's value in the pool).
 *
 * The core prices a token's own supply with DefiLlama when DefiLlama has a price. DefiLlama's Curve LP prices assume
 * the coins at par, so a pool whose coin depegged keeps an LP price its balances no longer back (USDM3CRV-f at block
 * 17,802,130: $1.12 per LP token, $21.9M of supply, while the pool held $366k). Through the core's price-source
 * caps() hook this module caps such a supply at its backing, when the supply at DefiLlama's price is more than
 * UNBACKED_RATIO times it (a margin for this module's own pricing gaps: a coin priced only by the pool is counted at
 * most at the other side's value).
 *
 *  - New-style pools are their own LP token (get_virtual_price() on the token); an old-style LP token names its pool
 *    through minter(), and the pool must name the token back (lp_token() or token()), so a token cannot borrow a real
 *    pool's balances.
 *  - Only a backing in which every coin the pool holds got a price bounds anything: a pool with a coin nothing prices
 *    is left uncapped (its backing is not known, not zero).
 *  - What could not be read this time (an RPC failure, the budget) is reported in `unknown`.
 */
import { curveAdapter, type CurveShape } from './curve.ts';
import { call, multicall, nativeBalances, NATIVE_PLACEHOLDERS, nonZeroAddr, scale, SEL, tokenMeta, word, wordAddr } from './evm.ts';
import { llamaPrices, nativeUsd } from './llama.ts';
import { classify, judgeWith } from './runner.ts';
import { loadShapes, saveAssets } from './store.ts';
import { llamaTime, UNBACKED_RATIO, type At, type Budget } from './types.ts';

/** LP token -> the Curve pool behind it (the token itself for a new-style pool). */
export async function curveLpPools(at: At, tokens: string[], budget: Budget): Promise<{ pools: Map<string, string>; unknown: Set<string> }> {
  const pools = new Map<string, string>();
  const unknown = new Set<string>();
  const cls = await classify(
    at,
    'lp-vault',
    tokens,
    (t) => [call(t, SEL.getVirtualPrice), call(t, SEL.minter), call(t, SEL.asset)],
    judgeWith((r) => r.some((x) => !!x?.ok && x.data.length >= 66)),
    budget,
  );
  for (const t of cls.unknown) unknown.add(t);
  const members = tokens.filter((t) => cls.members.has(t));
  if (!members.length || budget.signal?.aborted) return { pools, unknown };
  const probe = await multicall(at.chainId, members.flatMap((t) => [call(t, SEL.getVirtualPrice), call(t, SEL.minter)]), at.block, { signal: budget.signal });
  const old: { token: string; pool: string }[] = [];
  members.forEach((t, i) => {
    if (probe[2 * i] === null || probe[2 * i + 1] === null) {
      unknown.add(t);
      return;
    }
    const vp = word(probe[2 * i]);
    const minter = nonZeroAddr(probe[2 * i + 1]);
    if (vp && vp > 0n) pools.set(t, t);
    else if (minter && minter !== t) old.push({ token: t, pool: minter });
  });
  if (old.length) {
    const back = await multicall(at.chainId, old.flatMap((o) => [call(o.pool, SEL.lpToken), call(o.pool, SEL.token)]), at.block, { signal: budget.signal });
    old.forEach((o, i) => {
      if (back[2 * i] === null && back[2 * i + 1] === null) unknown.add(o.token);
      else if ([wordAddr(back[2 * i]), wordAddr(back[2 * i + 1])].includes(o.token)) pools.set(o.token, o.pool);
    });
  }
  return { pools, unknown };
}

/**
 * The USD value of each pool's coins at the block, when every coin it holds got a price (else the pool is left out:
 * its backing is not known). The curve answers computed on the way are complete answers of the 'curve' adapter for
 * these pools at this block, so they are stored as such (the adapter, which runs after the core's valuation in the
 * same query, then reads them instead of computing them again).
 */
export async function poolBacking(at: At, pools: string[], budget: Budget): Promise<{ backing: Map<string, number>; unknown: Set<string> }> {
  const backing = new Map<string, number>();
  const unknown = new Set<string>();
  if (!pools.length) return { backing, unknown };
  const run = await curveAdapter.run(at, pools, budget, {});
  saveAssets(at, 'curve', new Map([...run].filter(([, r]) => r.complete).map(([p, r]) => [p, r.assets])));
  const shapes = loadShapes<CurveShape>(at.chainId, 'curve', pools);
  const withNative = pools.filter((p) => shapes.get(p)?.coins.some((c) => NATIVE_PLACEHOLDERS.has(c)));
  const [nat, ethUsd] = withNative.length ? await Promise.all([nativeBalances(at.chainId, withNative, at.block, budget.signal), nativeUsd(at)]) : [[] as (bigint | null)[], null];
  const natOf = new Map(withNative.map((p, i) => [p, nat[i]]));
  for (const p of pools) {
    const r = run.get(p);
    if (!shapes.has(p)) {
      if (!r || !r.complete) unknown.add(p); // not classified this time; otherwise: not a Curve pool, nothing to bound
      continue;
    }
    if (!r || !r.complete) {
      unknown.add(p);
      continue;
    }
    if (r.assets.some((a) => a.amount > 0 && !a.price)) continue; // a coin nothing prices: the backing is not known
    let usd = r.assets.reduce((s, a) => s + a.usd, 0);
    if (natOf.has(p)) {
      const wei = natOf.get(p);
      if (wei === null || wei === undefined || (wei > 0n && !ethUsd)) {
        unknown.add(p);
        continue;
      }
      usd += scale(wei, 18) * (ethUsd ?? 0);
    }
    backing.set(p, usd);
  }
  return { backing, unknown };
}

/**
 * caps() for the core: for Curve LP tokens DefiLlama prices, the backing of their supply (the pool's coins) when the
 * supply at DefiLlama's price is more than UNBACKED_RATIO times it. Tokens that are not Curve LP tokens, whose pool
 * has a coin nothing prices, or whose supply is within the margin are left out (not capped); `unknown` lists the
 * tokens this call could not settle (to hand to the core's skip()).
 */
export async function lpCaps(at: At, tokens: string[], budget: Budget): Promise<{ caps: Map<string, number>; unknown: Set<string> }> {
  const caps = new Map<string, number>();
  const { pools, unknown } = await curveLpPools(at, tokens, budget);
  if (!pools.size || budget.signal?.aborted) return { caps, unknown };
  const lp = [...pools.keys()];
  const [{ backing, unknown: poolUnknown }, supplies, llama, meta] = await Promise.all([
    poolBacking(at, [...new Set(pools.values())], budget),
    multicall(at.chainId, lp.map((t) => call(t, SEL.totalSupply)), at.block, { signal: budget.signal }),
    llamaPrices(at.chainId, lp, llamaTime(at)),
    tokenMeta(at.chainId, lp, at.block, { signal: budget.signal }),
  ]);
  lp.forEach((t, i) => {
    const pool = pools.get(t)!;
    if (poolUnknown.has(pool) || supplies[i] === null) {
      unknown.add(t);
      return;
    }
    const b = backing.get(pool);
    const raw = word(supplies[i]);
    const m = meta.get(t);
    const price = llama.get(t)?.price;
    if (b === undefined || raw === null || !m || typeof price !== 'number' || !(price > 0)) return;
    const claimed = scale(raw, m.decimals) * price;
    if (claimed > UNBACKED_RATIO * b) caps.set(t, b);
  });
  return { caps, unknown };
}
