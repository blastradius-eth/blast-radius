/**
 * Token prices with provenance, at a block. In order, for each token:
 *  1. the feature's price cache (per exact block), including known misses;
 *  2. DefiLlama (the core's getPrices: at the block's timestamp; current prices only at the chain head);
 *  3. derived prices, bounded by what really backs them (a contract can report anything about itself):
 *     - a Curve LP token: the pool's real coin balances (balanceOf / the native balance) x their prices, divided by
 *       the LP token's supply; an old-style LP token must name its pool (minter()) and the pool must name it back
 *       (lp_token() or token()). get_virtual_price() is only shown, never used;
 *     - an ERC-4626 share: convertToAssets(one share) x the asset price, but at most what the vault itself holds of
 *       the asset per share (assets it says it deployed elsewhere cannot be checked);
 *  4. the DEX price source (dex.ts), within a token budget.
 * Every price but DefiLlama's carries capUsd (the real money behind it), which valueOf() caps an amount at.
 * Only definitive answers are cached: a token skipped for budget or an RPC failure is simply absent from the result,
 * and a token whose LP / vault derivation could not finish (an RPC failure, the budget, a coin it had no time to
 * price) is never cached as "no price": the derivation is tried again next time.
 */
import { getChain } from '../../chains.ts';
import { log } from '../../util/log.ts';
import { redact } from '../../config.ts';
import { chunk } from './async.ts';
import { dexPrices, stripCandidates } from './dex.ts';
import { llamaPrices, nativeUsd, type LlamaPrice } from './llama.ts';
import { call, encAddr, encUint, isAddress, multicall, nativeBalances, NATIVE_PLACEHOLDERS, nonZeroAddr, scale, SEL, tokenMeta, word, wordAddr, type Call } from './evm.ts';
import { classify, judgeWith } from './runner.ts';
import { loadPrices, savePrices } from './store.ts';
import { debugOn, levelOf, llamaTime, type At, type PriceInfo } from './types.ts';

export type PriceOpts = {
  signal?: AbortSignal;
  /** ms epoch: no DEX work is started after it. */
  deadline?: number;
  /** Use the DEX price source for what is still unpriced (default true). */
  dex?: boolean;
  /** At most this many tokens go to the DEX source per call (default 5,000; the deadline usually stops it first). */
  maxDex?: number;
  /** Try Curve LP and ERC-4626 share derivation (default true; false inside a derivation, so it never recurses). */
  derive?: boolean;
  /**
   * Ask DefiLlama (default true). false: the caller already knows DefiLlama has no price for these tokens (the core's
   * getPrices hands its price sources only the tokens DefiLlama did not price), so only derivation and DEX run; their
   * misses are then not cached (this call did not see DefiLlama's answer itself). Underlying coins are still priced
   * through DefiLlama.
   */
  llama?: boolean;
};

const llamaId = (chainId: number, token: string) => `${getChain(chainId).llama}:${token}`;

/** Tokens per DefiLlama slice (3 requests of the core client) and per DEX batch; the deadline is checked between them. */
const LLAMA_SLICE = 180;
const DEX_SLICE = 250;
/** Most tokens one priceTokens call sends to the DEX source. */
const DEX_MAX = 5_000;
/** A derived price is read from on-chain state, not a market: at most medium confidence. */
const DERIVED_CONFIDENCE = 0.75;
/** A self-reported price this much above the backed one is shown as claimedUsd. */
const CLAIM_SHOWN = 1.02;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Curve LP tokens and ERC-4626 shares among `tokens`, priced from what really backs them. `prices` holds the priced
 * tokens; `unknown` the tokens whose derivation could not finish (an RPC failure, the budget, a coin or asset it had
 * no time to price): a later lookup must try again, so their misses are never cached.
 * New-style Curve pools are their own LP token (get_virtual_price() on the token); old-style LP tokens name their
 * pool through minter(), and the pool must name the token back.
 */
async function derive(at: At, all: string[], opts: PriceOpts): Promise<{ prices: Map<string, PriceInfo>; unknown: Set<string> }> {
  const out = new Map<string, PriceInfo>();
  const unknown = new Set<string>();
  /** Past the caller's deadline (or aborted): no new round starts. */
  const late = () => !!opts.signal?.aborted || (!!opts.deadline && Date.now() > opts.deadline);
  let cut = false;
  const done = () => {
    // Stopped part-way (the signal, or the deadline before a round): whatever is not priced was not looked at to the end.
    if (cut || opts.signal?.aborted) for (const t of all) if (!out.has(t)) unknown.add(t);
    return { prices: out, unknown };
  };
  const stop = () => {
    cut = true;
    return done();
  };
  if (!all.length) return done();
  const t0 = Date.now();
  const lap = (what: string) => debugOn() && log.info(`valuation derive: ${what} at ${Date.now() - t0} ms`);
  // Only tokens whose code has one of the three functions (one probe per code group: 10,000 clones of a plain
  // ERC-20 cost one probe, not 30,000 calls).
  const cls = await classify(
    at,
    'lp-vault',
    all,
    (t) => [call(t, SEL.getVirtualPrice), call(t, SEL.minter), call(t, SEL.asset)],
    judgeWith((r) => r.some((x) => !!x?.ok && x.data.length >= 66)),
    { signal: opts.signal, deadline: opts.deadline ?? Date.now() + 60_000 },
  );
  for (const t of cls.unknown) unknown.add(t);
  const tokens = all.filter((t) => cls.members.has(t));
  lap(`${tokens.length} of ${all.length} have the LP / vault interface`);
  if (!tokens.length) return done();
  if (late()) return stop();
  const metaUnknown = new Set<string>();
  const meta = await tokenMeta(at.chainId, tokens, at.block, { signal: opts.signal, unknown: metaUnknown });
  const probe = await multicall(
    at.chainId,
    tokens.flatMap((t) => [call(t, SEL.getVirtualPrice), call(t, SEL.minter), call(t, SEL.asset)]),
    at.block,
    { signal: opts.signal },
  );
  type Lp = { token: string; pool: string; vp: bigint | null; linked: boolean };
  type Vault = { token: string; asset: string };
  const lps: Lp[] = [];
  const vaults: Vault[] = [];
  tokens.forEach((t, i) => {
    if (!meta.has(t)) {
      if (metaUnknown.has(t)) unknown.add(t); // decimals() not answered (RPC failure): ask again
      return; // no decimals(): its supply cannot be scaled
    }
    if (probe.slice(3 * i, 3 * i + 3).some((r) => r === null)) {
      unknown.add(t);
      return;
    }
    const vp = word(probe[3 * i]);
    const minter = nonZeroAddr(probe[3 * i + 1]);
    const asset = nonZeroAddr(probe[3 * i + 2]);
    if (vp && vp > 0n) lps.push({ token: t, pool: t, vp, linked: true });
    else if (minter && minter !== t) lps.push({ token: t, pool: minter, vp: null, linked: false });
    else if (asset && asset !== t) vaults.push({ token: t, asset });
  });
  lap(`${lps.length} LP tokens, ${vaults.length} vaults`);
  if (!lps.length && !vaults.length) return done();
  if (late()) return stop();

  // Round 2: pool coins (both coins() flavours), the pool's virtual price (shown only), the LP supply and, for an
  // old-style pool, its link back to the LP token; vault share values, share supply and the vault's own asset balance.
  const calls: Call[] = [];
  const lpAt = lps.map((lp) => {
    const start = calls.length;
    for (let i = 0; i < 8; i++) calls.push(call(lp.pool, SEL.coinsU, encUint(i)));
    for (let i = 0; i < 8; i++) calls.push(call(lp.pool, SEL.coinsI, encUint(i)));
    calls.push(call(lp.pool, SEL.getVirtualPrice), call(lp.token, SEL.totalSupply), call(lp.pool, SEL.lpToken), call(lp.pool, SEL.token));
    return start;
  });
  const vaultAt = vaults.map((v) => {
    const start = calls.length;
    calls.push(call(v.token, SEL.convertToAssets, encUint(10n ** BigInt(meta.get(v.token)!.decimals))), call(v.token, SEL.totalSupply), call(v.asset, SEL.balanceOf, encAddr(v.token)));
    return start;
  });
  const res = await multicall(at.chainId, calls, at.block, { signal: opts.signal });
  const lpInfo = lps.map((lp, k) => {
    const s = lpAt[k];
    let lost = false;
    const pick = (off: number) => {
      const coins: string[] = [];
      for (let i = 0; i < 8; i++) {
        const r = res[s + off + i];
        if (r === null) lost = true; // the list may go on: an RPC failure, not the end of the coins
        const c = nonZeroAddr(r);
        if (!c) break;
        coins.push(c);
      }
      return coins;
    };
    const u = pick(0);
    const coins = u.length ? u : pick(8);
    const back = [wordAddr(res[s + 18]), wordAddr(res[s + 19])];
    // The supply, and (old-style) the pool's link back to the token: unknown when their reads failed.
    if (res[s + 17] === null || (!lp.linked && (res[s + 18] === null || res[s + 19] === null))) lost = true;
    if (lost) unknown.add(lp.token);
    return { ...lp, coins, vp: lp.vp ?? word(res[s + 16]), supply: word(res[s + 17]), linked: lp.linked || back.includes(lp.token), lost };
  });
  const live = lpInfo.filter((l) => !l.lost && l.linked && l.coins.length >= 2 && l.supply !== null && l.supply > 0n);
  lap(`${live.length} live pools read`);
  if (late()) return stop();

  // Round 3, all at once: the pools' real holdings of each coin, and the prices and decimals of what backs them.
  const balCalls: Call[] = [];
  const balAt = live.map((l) => {
    const start = balCalls.length;
    for (const c of l.coins) if (!NATIVE_PLACEHOLDERS.has(c)) balCalls.push(call(c, SEL.balanceOf, encAddr(l.pool)));
    return start;
  });
  const nativePools = live.filter((l) => l.coins.some((c) => NATIVE_PLACEHOLDERS.has(c))).map((l) => l.pool);
  const vaultInfo = vaults.map((v, k) => {
    const s = vaultAt[k];
    if (res[s] === null || res[s + 1] === null || res[s + 2] === null) unknown.add(v.token);
    return { ...v, perShare: word(res[s]), supply: word(res[s + 1]), idle: word(res[s + 2]) };
  });
  const underlying = [...new Set([...live.flatMap((l) => l.coins.filter((c) => !NATIVE_PLACEHOLDERS.has(c))), ...vaultInfo.map((v) => v.asset)])];
  const umetaUnknown = new Set<string>();
  const [bal, nat, up, eth, umeta] = await Promise.all([
    multicall(at.chainId, balCalls, at.block, { signal: opts.signal }),
    nativePools.length ? nativeBalances(at.chainId, nativePools, at.block, opts.signal) : Promise.resolve([] as (bigint | null)[]),
    // the coins themselves: DefiLlama first, whatever the caller asked for its own tokens
    priceTokens(at, underlying, { ...opts, derive: false, llama: true }),
    nativePools.length ? nativeUsd(at) : Promise.resolve(null),
    tokenMeta(at.chainId, underlying, at.block, { signal: opts.signal, unknown: umetaUnknown }),
  ]);
  const natOf = new Map(nativePools.map((p, i) => [p, nat[i]]));
  lap(`balances, ${underlying.length} coins priced (${[...up.values()].filter(Boolean).length} with a price, ${underlying.filter((c) => !up.has(c)).length} not looked at)`);

  live.forEach((l, k) => {
    const lpDec = meta.get(l.token)!.decimals;
    const supply = scale(l.supply!, lpDec);
    let tvl = 0;
    let unpriced = 0;
    let lost = false;
    let minConf = 1;
    let minUsd = Infinity;
    let j = balAt[k];
    for (const c of l.coins) {
      if (NATIVE_PLACEHOLDERS.has(c)) {
        const wei = natOf.get(l.pool);
        if (wei === null || wei === undefined) lost = true;
        else if (wei > 0n && eth) {
          tvl += scale(wei, 18) * eth;
          minConf = Math.min(minConf, 0.99);
          minUsd = Math.min(minUsd, eth);
        } else if (wei > 0n) lost = true; // the native price is missing (a DefiLlama failure): not a coin without a price
        continue;
      }
      const r = bal[j++];
      if (r === null) {
        lost = true;
        continue;
      }
      const raw = word(r) ?? 0n;
      const p = up.get(c);
      const m = umeta.get(c);
      if (p && p.usd > 0) {
        minUsd = Math.min(minUsd, p.usd);
        if (raw > 0n && m) {
          tvl += scale(raw, m.decimals) * p.usd;
          minConf = Math.min(minConf, p.confidence);
        } else if (raw > 0n && umetaUnknown.has(c)) lost = true;
      } else if (raw > 0n && p === undefined) lost = true; // not priced this time (budget, RPC failure): not "no price"
      else if (raw > 0n) unpriced++;
    }
    if (lost) unknown.add(l.token);
    if (lost || !(tvl > 0) || !(supply > 0)) return; // an RPC failure, or nothing real behind it: no price
    const usd = tvl / supply;
    const confidence = round2(minConf * DERIVED_CONFIDENCE * (unpriced ? 0.7 : 1));
    const claimed = l.vp && Number.isFinite(minUsd) ? (Number(l.vp) / 1e18) * minUsd : null;
    out.set(l.token, {
      usd,
      source: 'curve-lp',
      via: l.pool,
      capUsd: tvl,
      confidence,
      level: levelOf(confidence),
      ...(claimed !== null && claimed > usd * CLAIM_SHOWN ? { claimedUsd: claimed } : {}),
      note: `the pool's real balances${unpriced ? ` without ${unpriced} unpriced coin${unpriced > 1 ? 's' : ''}` : ''} ÷ LP supply`,
    });
  });
  for (const v of vaultInfo) {
    const ap = up.get(v.asset);
    const am = umeta.get(v.asset);
    const sm = meta.get(v.token)!;
    // the asset not priced this time (budget, RPC failure), or its decimals not answered: ask again later
    if (ap === undefined || (!am && umetaUnknown.has(v.asset))) unknown.add(v.token);
    if (!ap || !am || v.perShare === null || v.supply === null || v.idle === null || v.supply <= 0n) continue;
    const claimed = scale(v.perShare, am.decimals) * ap.usd;
    const idleUsd = scale(v.idle, am.decimals) * ap.usd;
    const backed = idleUsd / scale(v.supply, sm.decimals);
    const usd = Math.min(claimed, backed);
    if (!(usd > 0)) continue;
    const confidence = round2(ap.confidence * DERIVED_CONFIDENCE);
    out.set(v.token, {
      usd,
      source: 'vault',
      via: v.asset,
      capUsd: idleUsd,
      confidence,
      level: levelOf(confidence),
      ...(claimed > usd * CLAIM_SHOWN ? { claimedUsd: claimed, note: 'only what the vault itself holds of its asset is counted' } : {}),
    });
  }
  return done();
}

/**
 * Prices for tokens at `at`. Each entry is a PriceInfo, or null when the token is known to have no price (DefiLlama,
 * derivation and the DEX source all came back empty). Tokens not looked at (budget, RPC failure) are absent.
 */
export async function priceTokens(at: At, tokens: string[], opts: PriceOpts = {}): Promise<Map<string, PriceInfo | null>> {
  const toks = [...new Set(tokens.map((t) => String(t).toLowerCase()))].filter((t) => isAddress(t) && !NATIVE_PLACEHOLDERS.has(t));
  const out = loadPrices(at, toks);
  const need = toks.filter((t) => !out.has(t));
  if (!need.length) return out;
  const fresh = new Map<string, PriceInfo | null>();
  /** Tokens whose answer this call could not settle (a derivation that did not finish): returned, never cached. */
  const unsure = new Set<string>();

  // DefiLlama in slices (the core client asks 60 coins per request, one request at a time), checking the deadline.
  const t0 = Date.now();
  let rest: string[] = [];
  let asked = 0;
  if (opts.llama === false) rest = need;
  else
    for (const part of chunk(need, LLAMA_SLICE)) {
      if (opts.signal?.aborted || (opts.deadline && Date.now() > opts.deadline)) break;
      let llama: Map<string, LlamaPrice>;
      try {
        llama = await llamaPrices(at.chainId, part, llamaTime(at));
      } catch (e) {
        log.warn(`valuation: DefiLlama prices failed on chain ${at.chainId}: ${redact((e as Error).message ?? e).slice(0, 200)}`);
        break;
      }
      asked += part.length;
      for (const t of part) {
        const p = llama.get(t);
        if (p && typeof p.price === 'number' && p.price > 0) {
          const confidence = typeof p.confidence === 'number' && p.confidence > 0 ? Math.min(1, p.confidence) : 0.99;
          fresh.set(t, { usd: p.price, source: 'defillama', id: llamaId(at.chainId, t), confidence, level: levelOf(confidence) });
        } else rest.push(t);
      }
    }
  if (debugOn()) log.info(`valuation: DefiLlama ${asked} of ${need.length} tokens in ${Date.now() - t0} ms (${fresh.size} priced)`);

  if (rest.length && opts.derive !== false && !opts.signal?.aborted) {
    try {
      const t1 = Date.now();
      const d = await derive(at, rest, opts);
      if (debugOn()) log.info(`valuation: LP/vault derivation of ${rest.length} tokens in ${Date.now() - t1} ms (${d.prices.size} priced, ${d.unknown.size} unfinished)`);
      for (const [t, p] of d.prices) fresh.set(t, p);
      for (const t of d.unknown) unsure.add(t);
      rest = rest.filter((t) => !d.prices.has(t));
    } catch (e) {
      log.warn(`valuation: LP/vault pricing failed on chain ${at.chainId}: ${redact((e as Error).message ?? e).slice(0, 200)}`);
      rest = [];
    }
  }

  if (rest.length && opts.dex !== false) {
    // DEX pools in batches until done, the token cap, or the deadline.
    const t2 = Date.now();
    let priced = 0;
    let answered = 0;
    for (const part of chunk(rest.slice(0, opts.maxDex ?? DEX_MAX), DEX_SLICE)) {
      if (opts.signal?.aborted || (opts.deadline && Date.now() > opts.deadline)) break;
      try {
        const d = await dexPrices(at, part, { signal: opts.signal, maxTokens: part.length, deadline: opts.deadline });
        for (const [t, q] of d) {
          fresh.set(t, q ? stripCandidates(q) : null);
          answered++;
          if (q) priced++;
        }
      } catch (e) {
        log.warn(`valuation: DEX pricing failed on chain ${at.chainId}: ${redact((e as Error).message ?? e).slice(0, 200)}`);
        break;
      }
    }
    if (debugOn()) log.info(`valuation: DEX ${answered} of ${rest.length} tokens answered in ${Date.now() - t2} ms (${priced} priced)`);
  }

  // A token whose derivation did not finish has no answer yet, so it is absent ("not looked at"), never null ("no
  // price"): an adapter would otherwise count it at $0 and keep that as a complete answer.
  for (const t of unsure) if (fresh.get(t) === null) fresh.delete(t);
  // A miss is only final when every step ran and finished: inside a derivation (derive: false) or without DefiLlama
  // (llama: false) misses are not cached, so a later full lookup still tries every route; and nothing is cached for a
  // token whose derivation did not finish (a DEX price found for it now is used now, not kept in place of the LP one).
  const keepMisses = opts.derive !== false && opts.llama !== false;
  savePrices(at, new Map([...fresh].filter(([t, p]) => !unsure.has(t) && (p !== null || keepMisses))));
  for (const [t, p] of fresh) out.set(t, p);
  return out;
}

/**
 * usd for `amount` at `price`, capped at the real money behind any price that is not DefiLlama's (capUsd: the pool
 * liquidity a DEX or pool-implied price can be sold into, an LP pool's real balances, a vault's own holdings).
 */
export function valueOf(amount: number, price: PriceInfo | null | undefined): { usd: number; capped: boolean } {
  if (!price || !(amount > 0)) return { usd: 0, capped: false };
  const raw = amount * price.usd;
  if (price.source !== 'defillama' && typeof price.capUsd === 'number' && raw > price.capUsd) return { usd: Math.max(0, price.capUsd), capped: true };
  return { usd: Number.isFinite(raw) ? raw : 0, capped: false };
}
