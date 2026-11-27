/**
 * DEX price source: price any ERC-20 at a block from on-chain pools, for tokens DefiLlama does not price.
 *
 *  1. Discovery (at the chain head, cached in valuation_pools): Uniswap V2-style getPair(token, quote) on every V2
 *     factory of the chain, and Uniswap V3 getPool(token, quote, fee) for fees 500 / 3000 / 10000, against the chain's
 *     quote tokens (WETH, USDC, USDT, DAI and their bridged variants). Pools are created once and never removed, so a
 *     list found at the head is valid for every earlier block; for recent blocks it is refreshed after 6 hours.
 *  2. State at the query's block: V2 getReserves(); V3 slot0() (sqrtPriceX96), liquidity() and the quote token's
 *     balance in the pool. A pool with no code at that block (created later) simply yields nothing.
 *  3. Price per pool in the quote token, times the quote's DefiLlama price at the block's time (current prices only at
 *     the chain head). Quote-side liquidity:
 *     V2 the quote reserve; V3 the smaller of the pool's real quote balance and the in-range virtual quote reserve
 *     (L x sqrtP or L / sqrtP), so liquidity parked far out of range does not count.
 *  4. Pools under the minimum quote-side liquidity (default $25k) are ignored; the deepest remaining pool sets the
 *     price. Confidence grows with depth and with agreement between pools, and drops when they disagree.
 *  Before any of that, only ERC-20s with a supply at the block go on (suppliedErc20): one decimals() / totalSupply()
 *  probe per group of identical code, then each token's totalSupply() at the block. NFT drops, splits and
 *  marketplaces (most of a large clone list) have no decimals(), so they never cost the ~20 discovery calls a token
 *  does.
 *
 * Factory addresses were verified on-chain on 2026-11-25 (eth_getCode non-empty, allPairsLength() / a WETH-USDC pool
 * from getPair / getPool and feeAmountTickSpacing(500) = 10 on every chain): see docs/features/valuation.md.
 */
import { tokensFor } from '../../value/tokens.ts';
import { call, encAddr, encUint, headBlock, isAddress, multicall, NATIVE_PLACEHOLDERS, nonZeroAddr, scale, SEL, tokenMeta, word, type Call, type Res } from './evm.ts';
import { llamaPrices } from './llama.ts';
import { classify, judgeWith } from './runner.ts';
import { loadPools, savePools, type PoolRef } from './store.ts';
import { levelOf, llamaTime, type At, type Budget, type PriceInfo } from './types.ts';

export type Factory = { name: string; kind: 'v2' | 'v3'; address: string };

/** Canonical factories per chain (lower case), each verified on-chain (see the module comment). */
export const FACTORIES: Record<number, Factory[]> = {
  1: [
    { name: 'Uniswap V2', kind: 'v2', address: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f' },
    { name: 'SushiSwap', kind: 'v2', address: '0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac' },
    { name: 'Uniswap V3', kind: 'v3', address: '0x1f98431c8ad98523631ae4a59f267346ea31f984' },
  ],
  42161: [
    { name: 'Uniswap V2', kind: 'v2', address: '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9' },
    { name: 'SushiSwap', kind: 'v2', address: '0xc35dadb65012ec5796536bd9864ed8773abc74c4' },
    { name: 'Uniswap V3', kind: 'v3', address: '0x1f98431c8ad98523631ae4a59f267346ea31f984' },
  ],
  10: [
    { name: 'Uniswap V2', kind: 'v2', address: '0x0c3c1c532f1e39edf36be9fe0be1410313e074bf' },
    { name: 'SushiSwap', kind: 'v2', address: '0xfbc12984689e5f15626bad03ad60160fe98b303c' },
    { name: 'Uniswap V3', kind: 'v3', address: '0x1f98431c8ad98523631ae4a59f267346ea31f984' },
  ],
  8453: [
    { name: 'Uniswap V2', kind: 'v2', address: '0x8909dc15e40173ff4699343b6eb8132c65e18ec6' },
    { name: 'SushiSwap', kind: 'v2', address: '0x71524b4f93c58fcbf659783284e38825f0622859' },
    { name: 'Uniswap V3', kind: 'v3', address: '0x33128a8fc17869897dce68ed026d694621f6fdfd' },
  ],
  137: [
    { name: 'QuickSwap', kind: 'v2', address: '0x5757371414417b8c6caad45baef941abc7d3ab32' },
    { name: 'Uniswap V2', kind: 'v2', address: '0x9e5a52f57b3038f1b8eee45f28b3c1967e22799c' },
    { name: 'SushiSwap', kind: 'v2', address: '0xc35dadb65012ec5796536bd9864ed8773abc74c4' },
    { name: 'Uniswap V3', kind: 'v3', address: '0x1f98431c8ad98523631ae4a59f267346ea31f984' },
  ],
};

/** A V2-style factory label for provenance ("Uniswap V2"), or null for an unknown fork. */
export function factoryName(chainId: number, address: string | null | undefined): string | null {
  if (!address) return null;
  return FACTORIES[chainId]?.find((f) => f.address === address.toLowerCase())?.name ?? null;
}

export const V3_FEES = [500, 3000, 10000] as const;
const QUOTE_SYMBOLS = ['WETH', 'USDC', 'USDT', 'DAI', 'USDC.e', 'USDT0', 'USDbC', 'WPOL'];

/** The chain's quote tokens, taken from the core token list (addresses there were checked against DefiLlama). */
export function quotesFor(chainId: number): { address: string; symbol: string }[] {
  const toks = tokensFor(chainId);
  return QUOTE_SYMBOLS.map((s) => toks.find((t) => t.symbol === s))
    .filter((t): t is { symbol: string; address: string } => !!t)
    .map((t) => ({ address: t.address.toLowerCase(), symbol: t.symbol }));
}

export const DEFAULT_MIN_LIQUIDITY_USD = 25_000;
export function minLiquidityUsd(): number {
  const v = Number(process.env.BLAST_VALUATION_DEX_MIN_LIQUIDITY);
  return Number.isFinite(v) && v >= 1_000 ? v : DEFAULT_MIN_LIQUIDITY_USD;
}

export type Candidate = { pool: string; dex: string; kind: 'v2' | 'v3'; quote: string; quoteSymbol: string; fee?: number; usd: number; liquidityUsd: number };
export type DexQuote = PriceInfo & { candidates: Candidate[] };

/**
 * Confidence from the chosen pool's quote-side depth, nudged up when another qualifying pool agrees within 3% and
 * down when one disagrees by more than 10%.
 */
export function dexConfidence(liquidityUsd: number, agree: boolean, disagree: boolean): number {
  let c = liquidityUsd >= 1e6 ? 0.85 : liquidityUsd >= 250e3 ? 0.7 : liquidityUsd >= 100e3 ? 0.55 : 0.4;
  if (agree) c = Math.min(0.9, c + 0.05);
  if (disagree) c = Math.max(0.1, c - 0.15);
  return Math.round(c * 100) / 100;
}

const Q96 = 2 ** 96;

/**
 * Which of `tokens` are ERC-20s with a supply at the block: their code group answers decimals() and totalSupply()
 * (one probe per group of identical code, cached), and their own totalSupply() at the block is above zero.
 *  live     worth pricing
 *  none     definitively nothing to price at this block (no decimals() or totalSupply(), no code yet, zero supply)
 *  (others) not known this time (an RPC failure, the budget): neither priced nor ruled out
 */
export async function suppliedErc20(at: At, tokens: string[], budget: Budget): Promise<{ live: string[]; none: string[] }> {
  const toks = [...new Set(tokens)];
  if (!toks.length) return { live: [], none: [] };
  const { members, rejected } = await classify(
    at,
    'erc20',
    toks,
    (t) => [call(t, SEL.decimals), call(t, SEL.totalSupply)],
    judgeWith((r) => {
      const d = word(r[0]);
      return d !== null && d <= 77n && word(r[1]) !== null;
    }),
    budget,
  );
  const none = toks.filter((t) => rejected.has(t));
  const cand = toks.filter((t) => members.has(t));
  if (!cand.length || budget.signal?.aborted) return { live: [], none };
  const sup = await multicall(at.chainId, cand.map((t) => call(t, SEL.totalSupply)), at.block, { signal: budget.signal });
  const live: string[] = [];
  cand.forEach((t, i) => {
    const r = sup[i];
    if (r === null) return; // RPC failure: unknown
    const s = word(r);
    if (s !== null && s > 0n) live.push(t);
    else none.push(t); // no code at this block yet, a revert, or nothing issued: nothing to price here
  });
  return { live, none };
}

/** Find pools for tokens at the chain head (cached). `unknown`: tokens whose discovery hit an RPC failure (list may be partial). */
async function discover(
  at: At,
  tokens: string[],
  quotes: { address: string; symbol: string }[],
  signal?: AbortSignal,
): Promise<{ pools: Map<string, PoolRef[]>; unknown: Set<string> }> {
  const out = loadPools(at.chainId, tokens, at.block, at.recent);
  const need = tokens.filter((t) => !out.has(t));
  const unknown = new Set<string>();
  if (!need.length) return { pools: out, unknown };
  const factories = FACTORIES[at.chainId] ?? [];
  const head = await headBlock(at.chainId);
  const plan: { token: string; ref: Omit<PoolRef, 'pool'> }[] = [];
  const calls: Call[] = [];
  for (const t of need)
    for (const f of factories)
      for (const q of quotes) {
        if (q.address === t) continue;
        if (f.kind === 'v2') {
          plan.push({ token: t, ref: { dex: f.name, kind: 'v2', quote: q.address } });
          calls.push(call(f.address, SEL.getPair, encAddr(t), encAddr(q.address)));
        } else
          for (const fee of V3_FEES) {
            plan.push({ token: t, ref: { dex: f.name, kind: 'v3', quote: q.address, fee } });
            calls.push(call(f.address, SEL.getPool, encAddr(t), encAddr(q.address), encUint(fee)));
          }
      }
  const res = await multicall(at.chainId, calls, head, { signal });
  const found = new Map<string, PoolRef[]>(need.map((t) => [t, []]));
  plan.forEach((p, i) => {
    if (res[i] === null) unknown.add(p.token);
    const pool = nonZeroAddr(res[i]);
    if (pool) found.get(p.token)!.push({ ...p.ref, pool });
  });
  const complete = new Map([...found].filter(([t]) => !unknown.has(t)));
  savePools(at.chainId, complete, head);
  for (const [t, pools] of found) out.set(t, pools);
  return { pools: out, unknown };
}

/**
 * DEX prices at `at` for tokens (lower-case addresses). Result: a DexQuote, null when no pool meets the minimum
 * liquidity (a definitive answer), or absent when the token was not looked at (budget, RPC failure).
 */
export async function dexPrices(
  at: At,
  tokens: string[],
  opts: { signal?: AbortSignal; minLiquidityUsd?: number; maxTokens?: number; deadline?: number; candidatesOut?: Map<string, Candidate[]> } = {},
): Promise<Map<string, DexQuote | null>> {
  const out = new Map<string, DexQuote | null>();
  const quotes = quotesFor(at.chainId);
  const quoteSet = new Set(quotes.map((q) => q.address));
  let toks = [...new Set(tokens.map((t) => t.toLowerCase()))].filter((t) => isAddress(t) && !NATIVE_PLACEHOLDERS.has(t) && !quoteSet.has(t));
  if (!toks.length) return out;
  if (!quotes.length || !FACTORIES[at.chainId]?.length) {
    for (const t of toks) out.set(t, null);
    return out;
  }
  toks = toks.slice(0, Math.max(0, opts.maxTokens ?? 400));
  const minLiq = opts.minLiquidityUsd ?? minLiquidityUsd();

  // Only ERC-20s with a supply at this block are worth the discovery calls (about 20 per token).
  const sup = await suppliedErc20(at, toks, { signal: opts.signal, deadline: opts.deadline ?? Date.now() + 60_000 });
  for (const t of sup.none) out.set(t, null);
  toks = sup.live;
  if (!toks.length || opts.signal?.aborted) return out;

  const qp = await llamaPrices(at.chainId, quotes.map((q) => q.address), llamaTime(at));
  const qUsd = new Map<string, number>();
  for (const q of quotes) {
    const p = qp.get(q.address)?.price;
    if (typeof p === 'number' && p > 0) qUsd.set(q.address, p);
  }
  if (!qUsd.size) return out; // no quote price: unknown, not "unpriced"

  if (opts.deadline && Date.now() > opts.deadline) return out;
  const { pools, unknown } = await discover(at, toks, quotes, opts.signal);
  if (opts.signal?.aborted || (opts.deadline && Date.now() > opts.deadline)) return out;

  // State at the block.
  type Read = { token: string; ref: PoolRef; at: number };
  const reads: Read[] = [];
  const calls: Call[] = [];
  for (const t of toks) {
    for (const ref of pools.get(t) ?? []) {
      if (!qUsd.has(ref.quote)) continue;
      reads.push({ token: t, ref, at: calls.length });
      if (ref.kind === 'v2') calls.push(call(ref.pool, SEL.getReserves), call(ref.pool, SEL.token0));
      else calls.push(call(ref.pool, SEL.slot0), call(ref.pool, SEL.liquidity), call(ref.pool, SEL.token0), call(ref.quote, SEL.balanceOf, encAddr(ref.pool)));
    }
  }
  const res: Res[] = calls.length ? await multicall(at.chainId, calls, at.block, { signal: opts.signal }) : [];
  const metaUnknown = new Set<string>();
  const meta = await tokenMeta(at.chainId, [...toks, ...quotes.map((q) => q.address)], at.block, {
    signal: opts.signal,
    unknown: metaUnknown,
    fallback: new Map(quotes.map((q) => [q.address, { decimals: qp.get(q.address)?.decimals, symbol: q.symbol }])),
  });

  const cands = new Map<string, Candidate[]>(toks.map((t) => [t, []]));
  for (const r of reads) {
    const dt = meta.get(r.token)?.decimals;
    const dq = meta.get(r.ref.quote)?.decimals;
    const quoteUsd = qUsd.get(r.ref.quote)!;
    const quoteSymbol = quotes.find((q) => q.address === r.ref.quote)?.symbol ?? '?';
    if (dt === undefined || dq === undefined) continue;
    let usd = 0;
    let liqRaw = 0n;
    if (r.ref.kind === 'v2') {
      const rr = res[r.at];
      if (rr === null || res[r.at + 1] === null) unknown.add(r.token);
      const r0 = word(rr, 0);
      const r1 = word(rr, 1);
      const t0 = nonZeroAddr(res[r.at + 1]);
      if (r0 === null || r1 === null || !t0 || r0 === 0n || r1 === 0n) continue;
      const [rt, rq] = t0 === r.token ? [r0, r1] : [r1, r0];
      usd = (scale(rq, dq) / scale(rt, dt)) * quoteUsd;
      liqRaw = rq;
    } else {
      if (res.slice(r.at, r.at + 4).some((x) => x === null)) unknown.add(r.token);
      const sqrtP = word(res[r.at], 0);
      const L = word(res[r.at + 1], 0);
      const t0 = nonZeroAddr(res[r.at + 2]);
      const bal = word(res[r.at + 3], 0);
      if (!sqrtP || !L || !t0 || bal === null) continue;
      const tokenIs0 = t0 === r.token;
      const [d0, d1] = tokenIs0 ? [dt, dq] : [dq, dt];
      const p01 = (Number(sqrtP) / Q96) ** 2 * 10 ** (d0 - d1); // token0 in token1, whole units
      if (!Number.isFinite(p01) || p01 <= 0) continue;
      usd = (tokenIs0 ? p01 : 1 / p01) * quoteUsd;
      const virtual = tokenIs0 ? (L * sqrtP) >> 96n : (L << 96n) / sqrtP; // quote = token1 : token0
      liqRaw = bal < virtual ? bal : virtual;
    }
    const liquidityUsd = scale(liqRaw, dq) * quoteUsd;
    if (!Number.isFinite(usd) || usd <= 0 || !Number.isFinite(liquidityUsd)) continue;
    cands.get(r.token)!.push({ pool: r.ref.pool, dex: r.ref.dex, kind: r.ref.kind, quote: r.ref.quote, quoteSymbol, fee: r.ref.fee, usd, liquidityUsd });
  }

  for (const t of toks) {
    const all = cands.get(t)!.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
    opts.candidatesOut?.set(t, all.slice(0, 12));
    const ok = all.filter((c) => c.liquidityUsd >= minLiq);
    if (!ok.length) {
      if (!unknown.has(t) && !metaUnknown.has(t)) out.set(t, null); // no decimals() at all: not a priceable ERC-20
      continue;
    }
    const best = ok[0];
    const agree = ok.slice(1).some((c) => Math.abs(c.usd / best.usd - 1) <= 0.03);
    const disagree = ok.slice(1).some((c) => Math.abs(c.usd / best.usd - 1) > 0.1);
    const confidence = dexConfidence(best.liquidityUsd, agree, disagree);
    out.set(t, {
      usd: best.usd,
      source: 'dex',
      confidence,
      level: levelOf(confidence),
      pool: best.pool,
      dex: best.dex,
      quote: best.quote,
      quoteSymbol: best.quoteSymbol,
      fee: best.fee,
      liquidityUsd: best.liquidityUsd,
      capUsd: ok.reduce((s, c) => s + c.liquidityUsd, 0),
      pools: ok.length,
      candidates: all.slice(0, 8),
    });
  }
  return out;
}

/** A DexQuote without its candidate list (what gets cached and attached to assets). */
export function stripCandidates(q: DexQuote): PriceInfo {
  const { candidates: _c, ...rest } = q;
  return rest;
}
