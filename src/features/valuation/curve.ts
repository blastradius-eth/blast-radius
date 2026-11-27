/**
 * 'curve' valuation adapter: Curve pools hold their coins themselves, and the core only counts the coins on its own
 * token list. This adapter finds Curve pools (coins(uint256), or coins(int128) on older pools), lists up to 8 coins,
 * reads the pool's real holding of each (balanceOf(pool), not the internal balances() the pool reports about itself)
 * at the block, and prices them:
 *   DefiLlama -> Curve LP derivation (metapool base-LP tokens: base pool get_virtual_price() x underlying price)
 *   -> ERC-4626 share -> DEX pools -> the pool itself: get_dy(coin -> a priced coin of the same pool), capped at the
 *   priced coin's balance in the pool, with low-to-medium confidence.
 * ETH held as 0xeeee… is the core's (native balance), so it is never reported here.
 */
import { getChain } from '../../chains.ts';
import { call, encAddr, encInt, encUint, multicall, nativeBalances, NATIVE_PLACEHOLDERS, nonZeroAddr, scale, SEL, tokenMeta, word, wordAddr, type Call } from './evm.ts';
import { nativeUsd } from './llama.ts';
import { priceTokens, valueOf } from './pricing.ts';
import { classify, judgeWith, type AdapterImpl, type RunResult } from './runner.ts';
import { loadShapes, saveShapes } from './store.ts';
import { debugOn, levelOf, type AssetDetail, type At, type Budget, type PriceInfo } from './types.ts';
import { log } from '../../util/log.ts';

export type CurveShape = { v: 'u' | 'i'; coins: string[] };

/** Confidence of a price implied by one pool, from the USD depth of the side it is quoted against. */
export const poolConfidence = (liquidityUsd: number) => (liquidityUsd >= 250_000 ? 0.6 : liquidityUsd >= 25_000 ? 0.4 : 0.2);

async function shapesFor(at: At, addrs: string[], budget: Budget): Promise<{ shapes: Map<string, CurveShape>; unknown: Set<string> }> {
  const shapes = loadShapes<CurveShape>(at.chainId, 'curve', addrs);
  const rest = addrs.filter((a) => !shapes.has(a));
  const { members, unknown } = await classify(
    at,
    'curve',
    rest,
    (a) => [call(a, SEL.coinsU, encUint(0)), call(a, SEL.coinsI, encInt(0))],
    judgeWith((r) => (wordAddr(r[0]) ? 'u' : wordAddr(r[1]) ? 'i' : false)),
    budget,
  );
  const list = [...members].map(([a, v]) => ({ a, v: (v === 'i' ? 'i' : 'u') as 'u' | 'i' }));
  if (!list.length) return { shapes, unknown };
  const res = await multicall(
    at.chainId,
    list.flatMap(({ a, v }) => Array.from({ length: 8 }, (_, i) => call(a, v === 'i' ? SEL.coinsI : SEL.coinsU, v === 'i' ? encInt(i) : encUint(i)))),
    at.block,
    { signal: budget.signal },
  );
  const fresh = new Map<string, CurveShape>();
  list.forEach(({ a, v }, k) => {
    const coins: string[] = [];
    let gap = false;
    for (let i = 0; i < 8; i++) {
      const r = res[k * 8 + i];
      if (r === null) {
        gap = true;
        break;
      }
      const c = nonZeroAddr(r);
      if (!c) break;
      coins.push(c);
    }
    if (gap) unknown.add(a);
    if (coins.length >= 2) {
      shapes.set(a, { v, coins });
      if (!gap) fresh.set(a, { v, coins });
    }
  });
  saveShapes(at.chainId, 'curve', fresh);
  return { shapes, unknown };
}

async function run(at: At, addrs: string[], budget: Budget): Promise<RunResult> {
  const out: RunResult = new Map();
  const t0 = Date.now();
  const lap = (what: string) => debugOn() && log.info(`valuation curve: ${what} at ${Date.now() - t0} ms`);
  /** Past the budget: no new step starts (each one is a round of RPC calls at the block). */
  const late = () => !!budget.signal?.aborted || Date.now() > budget.deadline;
  const { shapes, unknown } = await shapesFor(at, addrs, budget);
  lap(`${shapes.size} pools found`);
  for (const a of unknown) if (!shapes.has(a)) out.set(a, { assets: [], complete: false });
  const pools = [...shapes]; // keys are a subset of addrs
  if (!pools.length) return out;
  const unfinished = () => {
    for (const [a] of pools) out.set(a, { assets: [], complete: false }); // found but not valued: ask again
    return out;
  };
  if (late()) return unfinished();

  // Holdings at the block: balanceOf(pool) per ERC-20 coin; the native balance for ETH (pool-implied prices only).
  const calls: Call[] = [];
  const idx = new Map<string, number>();
  for (const [p, s] of pools)
    for (const c of s.coins) {
      if (NATIVE_PLACEHOLDERS.has(c)) continue;
      idx.set(`${p}:${c}`, calls.length);
      calls.push(call(c, SEL.balanceOf, encAddr(p)));
    }
  const natPools = pools.filter(([, s]) => s.coins.some((c) => NATIVE_PLACEHOLDERS.has(c))).map(([p]) => p);
  const coins = [...new Set(pools.flatMap(([, s]) => s.coins.filter((c) => !NATIVE_PLACEHOLDERS.has(c))))];
  const metaUnknown = new Set<string>();
  const [bal, nat, meta] = await Promise.all([
    multicall(at.chainId, calls, at.block, { signal: budget.signal }),
    natPools.length ? nativeBalances(at.chainId, natPools, at.block, budget.signal) : Promise.resolve([] as (bigint | null)[]),
    tokenMeta(at.chainId, coins, at.block, { signal: budget.signal, unknown: metaUnknown }),
  ]);
  const natOf = new Map(natPools.map((p, i) => [p, nat[i]]));
  lap('balances and metadata read');
  if (late()) return unfinished();
  const held = coins.filter((c) => pools.some(([p]) => idx.has(`${p}:${c}`) && (word(bal[idx.get(`${p}:${c}`)!]) ?? 0n) > 0n));
  const [prices, ethUsd] = await Promise.all([priceTokens(at, held, { signal: budget.signal, deadline: budget.deadline }), natPools.length ? nativeUsd(at) : Promise.resolve(null)]);
  lap(`${held.length} coins priced`);

  type Row = { pool: string; v: 'u' | 'i'; i: number; coin: string; raw: bigint | null; lost: boolean; amount: number; decimals: number; symbol: string; price: PriceInfo | null | undefined };
  const rows = new Map<string, Row[]>();
  for (const [p, s] of pools) {
    rows.set(
      p,
      s.coins.map((c, i) => {
        const native = NATIVE_PLACEHOLDERS.has(c);
        const res = native ? null : bal[idx.get(`${p}:${c}`)!];
        const raw = native ? (natOf.get(p) ?? null) : word(res);
        const lost = native ? raw === null : res === null;
        const m = native ? { decimals: getChain(at.chainId).native.decimals, symbol: getChain(at.chainId).native.symbol } : meta.get(c);
        const price: PriceInfo | null | undefined = native
          ? ethUsd
            ? { usd: ethUsd, source: 'defillama', id: getChain(at.chainId).native.llamaId, confidence: 0.99, level: 'high' }
            : null
          : prices.get(c);
        return { pool: p, v: s.v, i, coin: c, raw, lost, amount: raw !== null && m ? scale(raw, m.decimals) : 0, decimals: m?.decimals ?? 18, symbol: m?.symbol ?? '?', price };
      }),
    );
  }

  // Pool-implied prices for coins nothing else priced: get_dy(i -> j) against the priced coin with the most USD in the
  // pool. The index type of get_dy does not follow coins(): factory plain pools take coins(uint256) but
  // get_dy(int128, int128, uint256), crypto pools get_dy(uint256, ...), so both are asked.
  const implied: { row: Row; ref: Row; dx: bigint; at: number }[] = [];
  const dyCalls: Call[] = [];
  for (const list of rows.values()) {
    const ref = list.filter((r) => r.price && r.amount > 0).sort((x, y) => y.amount * y.price!.usd - x.amount * x.price!.usd)[0];
    if (!ref) continue;
    for (const r of list) {
      if (r.price || !r.raw || r.raw <= 0n || NATIVE_PLACEHOLDERS.has(r.coin) || !meta.has(r.coin)) continue;
      const dx = r.raw / 10_000n > 0n ? r.raw / 10_000n : 1n;
      implied.push({ row: r, ref, dx, at: dyCalls.length });
      dyCalls.push(call(r.pool, SEL.getDyI, encInt(r.i), encInt(ref.i), encUint(dx)), call(r.pool, SEL.getDyU, encUint(r.i), encUint(ref.i), encUint(dx)));
    }
  }
  const dy = dyCalls.length && !late() ? await multicall(at.chainId, dyCalls, at.block, { signal: budget.signal }) : [];
  /** Pools where a pool-implied price was needed but not read (no time, or an RPC failure): not "no price". */
  const impliedUnread = new Set<string>();
  for (const x of implied) {
    if ((dy[x.at] ?? null) === null && (dy[x.at + 1] ?? null) === null) {
      impliedUnread.add(x.row.pool);
      continue;
    }
    const got = word(dy[x.at]) || word(dy[x.at + 1]);
    if (!got || got <= 0n) continue;
    const rate = scale(got, x.ref.decimals) / scale(x.dx, x.row.decimals);
    const liquidityUsd = x.ref.amount * x.ref.price!.usd;
    const confidence = poolConfidence(liquidityUsd);
    x.row.price = {
      usd: rate * x.ref.price!.usd,
      source: 'pool',
      pool: x.row.pool,
      dex: 'Curve',
      quote: x.ref.coin,
      quoteSymbol: x.ref.symbol,
      liquidityUsd,
      capUsd: liquidityUsd,
      confidence,
      level: levelOf(confidence),
    };
  }

  for (const [p, list] of rows) {
    let complete = !unknown.has(p) && !impliedUnread.has(p);
    const assets: AssetDetail[] = [];
    for (const r of list) {
      if (r.lost) complete = false; // the RPC call failed: ask again next time (a reverting balanceOf is final)
      if (NATIVE_PLACEHOLDERS.has(r.coin) || r.raw === null || r.raw <= 0n) continue;
      if (!meta.has(r.coin)) {
        if (metaUnknown.has(r.coin)) complete = false;
        continue;
      }
      if (r.price === undefined) complete = false; // not looked at (budget): retry next time
      const { usd, capped } = valueOf(r.amount, r.price);
      assets.push({ adapter: 'curve', token: r.coin, symbol: r.symbol, decimals: r.decimals, amount: r.amount, usd, price: r.price ?? null, ...(capped ? { capped } : {}) });
    }
    out.set(p, { assets: assets.sort((x, y) => y.usd - x.usd), complete });
  }
  return out;
}

export const curveAdapter: AdapterImpl = { id: 'curve', run };
