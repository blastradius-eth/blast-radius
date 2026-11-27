/**
 * 'erc4626' valuation adapter: tokenized vaults (asset(), totalAssets()). A vault usually deploys its assets
 * elsewhere (a lending market, a strategy, the DSR), so the balanceOf reads of the core and of the holdings adapter
 * miss them. totalAssets() is the vault's own report, though, and anyone can deploy a contract that reports any
 * number (or a vault that reports in the wrong decimals), so the position counts only what something the vault cannot
 * forge backs:
 *  - DefiLlama prices the vault's share: up to the share's market value (share supply x DefiLlama price);
 *  - always: what the vault itself holds of its asset (balanceOf), priced like any token.
 * The rest of totalAssets() is shown in the breakdown as reported (`claimed`), never counted. The position is
 * reported without a token, so it is never mistaken for a balance of a token the core lists (sDAI itself is on that
 * list). When the core already counts the asset (DAI for sDAI, USDC, WETH ...), the vault's idle balance of it is
 * subtracted, so the same tokens are never counted twice.
 *
 * Under the core rule totalUsd = max(heldUsd, tokenUsd), a vault whose share DefiLlama prices shows about the same
 * value either way (supply x share price ~ totalAssets x asset price); the breakdown shows where it comes from.
 */
import { call, encAddr, multicall, nonZeroAddr, scale, SEL, tokenMeta, word, wordAddr } from './evm.ts';
import { llamaPrices, type LlamaPrice } from './llama.ts';
import { priceTokens, valueOf } from './pricing.ts';
import { classify, judgeWith, type AdapterImpl, type RunResult } from './runner.ts';
import { loadShapes, saveShapes } from './store.ts';
import { llamaTime, type AssetDetail, type At, type Budget } from './types.ts';

export type VaultShape = { asset: string };

async function shapesFor(at: At, addrs: string[], budget: Budget): Promise<{ shapes: Map<string, VaultShape>; unknown: Set<string> }> {
  const shapes = loadShapes<VaultShape>(at.chainId, 'erc4626', addrs);
  const rest = addrs.filter((a) => !shapes.has(a));
  const { members, unknown } = await classify(
    at,
    'erc4626',
    rest,
    (a) => [call(a, SEL.asset), call(a, SEL.totalAssets)],
    judgeWith((r) => !!wordAddr(r[0]) && word(r[1]) !== null),
    budget,
  );
  const list = [...members.keys()];
  if (!list.length) return { shapes, unknown };
  const res = await multicall(at.chainId, list.map((a) => call(a, SEL.asset)), at.block, { signal: budget.signal });
  const fresh = new Map<string, VaultShape>();
  list.forEach((a, k) => {
    if (res[k] === null) unknown.add(a);
    const asset = nonZeroAddr(res[k]);
    if (!asset || asset === a) return;
    shapes.set(a, { asset });
    fresh.set(a, { asset });
  });
  saveShapes(at.chainId, 'erc4626', fresh);
  return { shapes, unknown };
}

/** Per vault, read at the block: totalAssets(), the vault's own balance of its asset, its share supply, the asset's supply. */
const READS = 4;

async function run(at: At, addrs: string[], budget: Budget): Promise<RunResult> {
  const out: RunResult = new Map();
  const { shapes, unknown } = await shapesFor(at, addrs, budget);
  for (const a of unknown) if (!shapes.has(a)) out.set(a, { assets: [], complete: false });
  const vaults = [...shapes];
  if (!vaults.length) return out;
  if (budget.signal?.aborted) {
    for (const [a] of vaults) out.set(a, { assets: [], complete: false }); // found but not valued: ask again
    return out;
  }

  const res = await multicall(
    at.chainId,
    vaults.flatMap(([v, s]) => [call(v, SEL.totalAssets), call(s.asset, SEL.balanceOf, encAddr(v)), call(v, SEL.totalSupply), call(s.asset, SEL.totalSupply)]),
    at.block,
    { signal: budget.signal },
  );
  const assets = [...new Set(vaults.map(([, s]) => s.asset))];
  const metaUnknown = new Set<string>();
  const meta = await tokenMeta(at.chainId, [...assets, ...vaults.map(([v]) => v)], at.block, { signal: budget.signal, unknown: metaUnknown });
  const holding = vaults.filter((_, i) => (word(res[READS * i]) ?? 0n) > 0n);
  const prices = await priceTokens(at, [...new Set(holding.map(([, s]) => s.asset))], { signal: budget.signal, deadline: budget.deadline });
  // The market's view of the vault: DefiLlama's price of the share (not this feature's derived price, which rests on
  // the vault's own reports).
  let shareLlama: Map<string, LlamaPrice> | null = null;
  try {
    shareLlama = holding.length ? await llamaPrices(at.chainId, holding.map(([v]) => v), llamaTime(at)) : new Map();
  } catch {
    shareLlama = null; // DefiLlama down: unknown, so these answers are not cached
  }

  vaults.forEach(([v, s], i) => {
    const r = res.slice(READS * i, READS * i + READS);
    const m = meta.get(s.asset);
    if (r[0] === null || !m) {
      out.set(v, { assets: [], complete: r[0] !== null && !metaUnknown.has(s.asset) });
      return;
    }
    const total = word(r[0]);
    if (!total || total <= 0n) {
      out.set(v, { assets: [], complete: true });
      return;
    }
    const price = prices.get(s.asset);
    const assetSupply = word(r[3]);
    // Never more than the asset's whole supply (a vault reporting in the wrong decimals, or simply lying).
    const claimedAmount = assetSupply !== null && assetSupply > 0n && total > assetSupply ? scale(assetSupply, m.decimals) : scale(total, m.decimals);
    const idleAmount = Math.min(claimedAmount, scale(word(r[1]) ?? 0n, m.decimals));
    const shares = word(r[2]);
    const sp = shareLlama?.get(v);
    const shareDecimals = typeof sp?.decimals === 'number' ? sp.decimals : meta.get(v)?.decimals;
    const marketUsd = sp && sp.price > 0 && shares !== null && shares > 0n && shareDecimals !== undefined ? scale(shares, shareDecimals) * sp.price : 0;
    const assetUsd = price?.usd ?? 0;
    const backedAmount = Math.max(idleAmount, assetUsd > 0 ? marketUsd / assetUsd : 0);
    const amount = Math.min(claimedAmount, backedAmount);
    const { usd, capped } = valueOf(amount, price);
    const corroborated = marketUsd > 0 && assetUsd > 0;
    const shortfall = claimedAmount > amount * 1.001;
    const a: AssetDetail = {
      adapter: 'erc4626',
      token: v,
      symbol: m.symbol,
      decimals: m.decimals,
      amount,
      usd,
      price: price ?? null,
      underlying: s.asset,
      idle: { token: s.asset, amount: Math.min(idleAmount, amount) },
      note: corroborated
        ? `totalAssets() under management, backed by DefiLlama's price of the vault share`
        : shortfall
          ? `only what the vault itself holds of its asset is counted: DefiLlama has no price for the share, so assets reported as deployed elsewhere cannot be checked`
          : 'totalAssets() under management, held by the vault itself',
      position: true,
      ...(shortfall ? { claimed: { amount: claimedAmount, usd: valueOf(claimedAmount, price).usd } } : {}),
      ...(capped ? { capped } : {}),
    };
    const complete = price !== undefined && r[1] !== null && r[2] !== null && r[3] !== null && shareLlama !== null;
    out.set(v, { assets: [a], complete });
  });
  return out;
}

export const erc4626Adapter: AdapterImpl = { id: 'erc4626', run };
