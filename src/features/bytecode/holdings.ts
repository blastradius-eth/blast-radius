/**
 * Function Search's rank=holdings: what each matching deployment holds now, read on chain and priced in USD.
 *
 * Per chain, the native coin (Multicall3 getEthBalance) and those of the core token list's (src/value/tokens.ts) main
 * assets named in HELD_DECIMALS that the chain has (heldAssets: the wrapped native coin, WETH, USDC with its main bridged
 * forms, USDT or USDT0, DAI and WBTC; Base has no WBTC there). Each is read with balanceOf at one recent block (the head
 * minus 2) in Multicall3 batches of 1,000 calls, through INFURA_PROJECT_IDS only (no RPC_URLS, no public endpoints), on
 * this module's own pools (POOL: fewer re-sends and a shorter timeout than the server's), while Infura's per-project
 * pacing stays shared with the server's other reads. USD prices are the core's current prices (getPrices: DefiLlama,
 * kept 15 minutes in the core's price cache, this module's only database write). Other tokens, LP and vault positions
 * and a token's own supply are not counted, so a deployment can hold more than its figure.
 *
 * The reads spend the operator's Infura quota for anonymous visitors, so they are bounded. Every post a ranking's reads
 * send, the pool's own re-sends included, first passes the ranking's gate (gateOf), which counts it and holds it, and
 * every post after it, once a limit below is reached:
 * - at most callsPerHour eth_calls (BLAST_FUNCTION_HOLDINGS_CALLS_PER_HOUR, default 600; 0 turns the ranking off) are
 *   posted in any hour;
 * - one client (an IP address, IPv6 by /64; the route does not limit a caller exempt from cost limits) posts at most
 *   its allowance in an hour: clientShare of that budget or, when its first ranking in the hour needs more, what that
 *   ranking posted plus the estimate of reading what it left without a figure (so a search can finish it);
 * - a ranking posts nothing after readMs (a post already on its way may take up to the pool's 30 s timeout), after its
 *   visitor has left, or after Infura left a chain's head block or a whole slice of reads unanswered (its limits are
 *   per project, across chains);
 * - a ranking whose estimate (holdingsCalls: every post answered) does not fit the hour's budget left or the client's
 *   allowance left is refused before it reads or waits;
 * - one ranking reads at a time across visitors, one chain and one post (up to 8 eth_calls) at a time; at most
 *   maxWaiting more rankings wait (the rest get a 503), and one whose visitor has left gives up its place;
 * - a ranking covers at most maxDeployments deployments;
 * - each address's figure is kept ttlMs (30 minutes), or failedTtlMs (2 minutes) when its read failed or it holds an
 *   asset without a price now, and serves every selector the address matches.
 * What a ranking did not read is left out of its answer's figures (stopped says why) and not kept, so the next one reads it.
 */
import { getChain } from '../../chains.ts';
import { config } from '../../config.ts';
import { httpError } from '../../core/registry.ts';
import { getPrices } from '../../sources/prices.ts';
import { RpcPool, type PostGate } from '../../sources/rpc.ts';
import { sleep } from '../../util/async.ts';
import { log } from '../../util/log.ts';
import { tokensFor } from '../../value/tokens.ts';
import { encAddr, multicall, SEL, type Call, type Res } from '../valuation/evm.ts';

/** The assets read besides the native coin, by the core token list's symbols, with their decimals. */
const HELD_DECIMALS: Readonly<Record<string, number>> = {
  WETH: 18, WPOL: 18, USDC: 6, 'USDC.e': 6, USDbC: 6, USDT: 6, USDT0: 6, DAI: 18, WBTC: 8,
};
/** Multicall3's getEthBalance(address): the native coin balance, inside the same batch as the token reads. */
const GET_ETH_BALANCE = '0x4d2301cc';
/** Multicall3 batches per slice of addresses: one slice's calls and answers are in memory at a time. */
const SLICE_BATCHES = 32;
/** Tries at a chain's head block before that chain is given up. */
const HEAD_TRIES = 3;
const HOUR_MS = 3_600_000;
/** Clients whose spending is remembered (the least recent is forgotten first). */
const MAX_CLIENTS = 10_000;
/** What a ranking says it is (the answer's holdings.basis). */
export const HOLDINGS_BASIS = 'what each deployment holds now in its chain\'s native coin and main assets (those of the wrapped native coin, WETH, USDC and its main bridged forms, USDT or USDT0, DAI and WBTC the chain has: chains[].assets), read through Infura at a recent block and priced in USD with current prices; other tokens, LP and vault positions and a token\'s own supply are not counted';

export type HeldAsset = { symbol: string; usd: number };
/**
 * One deployment's figure: USD of the assets read, the block they were read at, its largest assets worth $1 or more (at
 * most 3), and the assets it holds that had no price now (not counted, so the figure is a floor).
 */
export type Held = { usd: number; block: number; assets: HeldAsset[]; unpriced: string[] };
/** What a ranking covered on one chain: the assets read there, and those its figures hold without a price (not counted). */
export type ChainHoldings = { chainId: number; assets: string[]; unpriced: string[] };
/**
 * Why a ranking stopped before reading everything: its time limit, Infura not answering, the hour's budget, this
 * client's share of it, or ('resent') the posts Infura made it send again used what the client's first ranking in the
 * hour was allowed, which still lets a search right away read the rest.
 */
export type HoldingsStop = 'time' | 'infura' | 'budget' | 'share' | 'resent';
/**
 * A ranking's figures per chain and address (null: its read failed; absent: not read this time), how many in scope were
 * not read, and why (null when everything was).
 */
export type Holdings = { values: Map<number, Map<string, Held | null>>; chains: ChainHoldings[]; unread: number; stopped: HoldingsStop | null };

/** What a read uses of a pool: both ask the gate before each post (RpcPool does; a test's reader must too). */
type Reader = Pick<RpcPool, 'batch' | 'blockNumber'>;
type Prices = (chainId: number, keys: string[]) => Promise<Map<string, { price: number }>>;

const envBudget = (): number => {
  const raw = process.env.BLAST_FUNCTION_HOLDINGS_CALLS_PER_HOUR?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : 600;
};
const settings = {
  ttlMs: 30 * 60_000,
  failedTtlMs: 2 * 60_000,
  maxKept: 200_000,
  chunk: 1000,
  concurrency: 1,
  callsPerHour: envBudget(),
  clientShare: 0.5,
  maxDeployments: 50_000,
  maxWaiting: 4,
  readMs: 5 * 60_000,
  headRetryMs: 1000,
  retryMs: 2000,
};

/** Infura only; a post that fails as a whole is tried twice more (not five times), a slow one given up after 30 s (not 60). */
const POOL = { infuraOnly: true, postRetries: 2, keyedTimeoutMs: 30_000 } as const;
const pools = new Map<number, RpcPool>();
/** This module's own pool per chain, created on first use. */
function ownReader(chainId: number): RpcPool {
  let pool = pools.get(chainId);
  if (!pool) pools.set(chainId, (pool = new RpcPool(chainId, POOL)));
  return pool;
}
const defaultPrices: Prices = (chainId, keys) => getPrices(chainId, keys, undefined, { sources: false });
const defaultInfura = () => config.infuraIds.length > 0;
const deps: { reader: (chainId: number) => Reader; prices: Prices; infura: () => boolean } = {
  reader: ownReader,
  prices: defaultPrices,
  infura: defaultInfura,
};

/** Each address's figure (null: its read failed), until `until` (performance.now()), least recently set first. */
const kept = new Map<string, { until: number; held: Held | null }>();
/**
 * eth_calls posted in the last hour, [performance.now(), count]: in all, and per client with the allowance its first
 * ranking in the hour left it ([performance.now(), eth_calls]: what it posted and what finishing it takes, or its
 * share; it lapses an hour after that ranking).
 */
let spent: [number, number][] = [];
const spentBy = new Map<string, { list: [number, number][]; allowed: [number, number] | null }>();
let busy: Promise<void> | null = null;
let waiting = 0;

/** The assets read on a chain: its native coin first, then the token list's assets named in HELD_DECIMALS. */
export function heldAssets(chainId: number): { symbol: string; address: string | null; decimals: number }[] {
  const chain = getChain(chainId);
  return [{ symbol: chain.native.symbol, address: null, decimals: chain.native.decimals },
    ...tokensFor(chainId).filter((t) => Object.hasOwn(HELD_DECIMALS, t.symbol))
      .map((t) => ({ symbol: t.symbol, address: t.address.toLowerCase(), decimals: HELD_DECIMALS[t.symbol] }))];
}

/** Addresses per slice on a chain that reads `assets` assets: SLICE_BATCHES batches of `chunk` reads at most. */
const sliceOf = (assets: number) => Math.max(1, Math.floor((settings.chunk * SLICE_BATCHES) / assets));

/**
 * How many eth_calls reading `n` deployments takes on a chain when every post is answered: its head block, then one per
 * batch of up to `chunk` balance reads, slice by slice.
 */
export function holdingsCalls(chainId: number, n: number): number {
  if (!n) return 0;
  const assets = heldAssets(chainId).length;
  const per = sliceOf(assets);
  let calls = 1;
  for (let s = 0; s < n; s += per) calls += Math.ceil((Math.min(per, n - s) * assets) / settings.chunk);
  return calls;
}

const inHour = (list: [number, number][], t: number) => list.filter(([at]) => t - at < HOUR_MS);
const total = (list: [number, number][]) => list.reduce((sum, [, n]) => sum + n, 0);
const spentThisHour = (t: number) => total((spent = inHour(spent, t)));
/** What a client posted in the last hour, and the allowance its first ranking in that hour got (0: none). */
function clientSpent(client: string, t: number): { mine: number; granted: number } {
  const entry = spentBy.get(client);
  const list = inHour(entry?.list ?? [], t);
  const allowed = entry?.allowed && t - entry.allowed[0] < HOUR_MS ? entry.allowed : null;
  if (list.length) spentBy.set(client, { list, allowed });
  else spentBy.delete(client);
  return { mine: total(list), granted: list.length && allowed ? allowed[1] : 0 };
}
/** Count `n` eth_calls posted at `t`; `allowance`: what the client's first ranking in the hour was allowed. */
function record(client: string | undefined, t: number, n: number, allowance: number | null): void {
  spent.push([t, n]);
  if (client === undefined) return;
  const entry = spentBy.get(client);
  const list = inHour(entry?.list ?? [], t);
  list.push([t, n]);
  const allowed = allowance !== null ? [t, allowance] as [number, number] : entry?.allowed ?? null;
  spentBy.delete(client);
  spentBy.set(client, { list, allowed });
  while (spentBy.size > MAX_CLIENTS) spentBy.delete(spentBy.keys().next().value!);
}

/** The visitor left before the answer: nobody reads it (499, never logged as a server error). */
const closed = () => httpError(499, 'The request was closed before it was answered.');

/** `p`, or a rejection once `signal` fires. */
function unlessGone(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(closed());
  return new Promise<void>((resolve, reject) => {
    const gone = () => reject(closed());
    signal.addEventListener('abort', gone, { once: true });
    void p.then(() => {
      signal.removeEventListener('abort', gone);
      resolve();
    });
  });
}

/** One read at a time across all visitors; a few more wait (unless their visitor leaves), others are told to come back. */
async function oneAtATime<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  while (busy) {
    if (waiting >= settings.maxWaiting) throw httpError(503, 'Live holdings are being read for other searches. Try again in a minute, or rank by chain and address.');
    waiting++;
    try { await unlessGone(busy, signal); } finally { waiting--; }
  }
  if (signal?.aborted) throw closed();
  let release!: () => void;
  busy = new Promise<void>((resolve) => { release = resolve; });
  try { return await work(); } finally { busy = null; release(); }
}

function keep(key: string, held: Held | null, ttl: number): void {
  kept.delete(key);
  kept.set(key, { until: performance.now() + ttl, held });
  while (kept.size > settings.maxKept) kept.delete(kept.keys().next().value!);
}

const amount = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;
const balance = (r: Res): bigint | null => (r?.ok && /^0x[0-9a-f]{64}$/i.test(r.data) ? BigInt(r.data) : null);

/** Current USD prices of a chain's assets (null: none now). Throws a 503 when none has a price: nothing is read then. */
async function pricesOf(chainId: number): Promise<(number | null)[]> {
  const assets = heldAssets(chainId);
  const priceOf = await deps.prices(chainId, assets.map((a) => a.address ?? 'native')).catch(() => new Map<string, { price: number }>());
  const price = assets.map((a) => {
    const p = priceOf.get(a.address ?? 'native')?.price;
    return typeof p === 'number' && Number.isFinite(p) && p > 0 ? p : null;
  });
  if (price.every((p) => p === null)) throw httpError(503, 'USD prices are not available right now, so live holdings cannot be ranked. Try again shortly, or rank by chain and address.');
  return price;
}

/**
 * One ranking's read: its visitor's signal, when it stops posting, what the hour's budget and the client's share still
 * allow, what it posted, why it stopped posting ('left': the visitor left), notes for the log, and its gate.
 */
type Run = {
  signal?: AbortSignal;
  deadline: number;
  budgetLeft: () => number;
  shareLeft: () => number;
  sent: number;
  stopped: HoldingsStop | 'left' | null;
  notes: string[];
  gate: PostGate;
};

/**
 * The gate of a run's posts (see the header): a post is sent, and counted, only while the visitor is there, the time
 * limit has not passed and both the hour's budget and the client's share have room for it; once one of these fails,
 * nothing more is sent.
 */
function gateOf(run: Omit<Run, 'gate'>): PostGate {
  return (n) => {
    run.stopped ??= run.signal?.aborted ? 'left' : performance.now() >= run.deadline ? 'time'
      : run.budgetLeft() < n ? 'budget' : run.shareLeft() < n ? 'share' : null;
    if (run.stopped) return false;
    run.sent += n;
    return true;
  };
}

/**
 * Read the figures of `addresses` at the chain's head minus 2, at these prices, slice by slice, into `into` and the kept
 * figures. A deployment whose read got no answer (after one more try), reverted or did not decode for any asset is
 * unknown (null), kept failedTtlMs: never a smaller figure that would rank it too low. Left out (not read, not kept):
 * what the run stopped before reading. Returns 'no-head' when the head block was asked for and not given, 'silent' when
 * a whole slice got no answer even asked twice (Infura is failing: the run stops), 'skipped' when the run stopped
 * before the head block was read, else 'read'.
 */
async function readChain(chainId: number, addresses: string[], price: (number | null)[], run: Run, into: Map<string, Held | null>): Promise<'read' | 'no-head' | 'silent' | 'skipped'> {
  const assets = heldAssets(chainId);
  const pool = deps.reader(chainId);
  const asked = run.sent;
  let head = NaN;
  // A busy provider (HTTP 429 after the pool's own retries) gets two more tries, headRetryMs and 3 × headRetryMs later.
  for (let attempt = 0; attempt < HEAD_TRIES && !(Number.isSafeInteger(head) && head > 2) && !run.stopped; attempt++) {
    if (attempt) await sleep(settings.headRetryMs * (attempt === 1 ? 1 : 3));
    head = await pool.blockNumber({ gate: run.gate }).catch(() => NaN);
  }
  // Unanswered tries are Infura's failure, unless the gate ended them (the time limit, the budget or the share): then
  // that is why this chain was not read.
  if (!Number.isSafeInteger(head) || head < 3) return !run.stopped && run.sent > asked ? 'no-head' : 'skipped';
  const block = head - 2;
  const mc = getChain(chainId).multicall3.address;
  const per = sliceOf(assets.length);
  const callsOf = (list: string[]): Call[] => list.flatMap((address) => assets.map((a): Call => (a.address === null
    ? { target: mc, data: GET_ETH_BALANCE + encAddr(address) } : { target: a.address, data: SEL.balanceOf + encAddr(address) })));
  // multicall() posts through batch() only: every post of it passes the run's gate.
  const client = { batch: (reqs: Parameters<RpcPool['batch']>[0], size?: number) => pool.batch(reqs, size, { gate: run.gate }) } as RpcPool;
  const read = (calls: Call[]) => multicall(chainId, calls, block, { rpcPool: client, chunk: settings.chunk, concurrency: settings.concurrency });
  const answered = (res: Res[], k: number) => res.slice(k * assets.length, (k + 1) * assets.length).every((r) => r !== null);
  for (let s = 0; s < addresses.length && !run.stopped; s += per) {
    const part = addresses.slice(s, s + per);
    const res = await read(callsOf(part));
    // Reads that got no answer (a busy provider, after the pool's own retries; a revert is an answer) are asked once
    // more, retryMs later, for those deployments only.
    const again = part.map((_, k) => k).filter((k) => !answered(res, k));
    if (again.length && !run.stopped) {
      await sleep(settings.retryMs);
      const retried = await read(callsOf(again.map((k) => part[k])));
      again.forEach((k, j) => {
        for (let i = 0; i < assets.length; i++) if (res[k * assets.length + i] === null) res[k * assets.length + i] = retried[j * assets.length + i];
      });
    }
    // Stopped during this slice: a read still without an answer was perhaps never sent, so it is not a failure.
    const cut = run.stopped !== null;
    let got = 0;
    part.forEach((address, k) => {
      if (!answered(res, k)) {
        if (cut) return;
        into.set(address, null);
        keep(`${chainId}:${address}`, null, settings.failedTtlMs);
        return;
      }
      got++;
      const parts: HeldAsset[] = [];
      const notPriced: string[] = [];
      let usd = 0;
      for (const [i, a] of assets.entries()) {
        const raw = balance(res[k * assets.length + i]);
        if (raw === null) {
          into.set(address, null);
          keep(`${chainId}:${address}`, null, settings.failedTtlMs);
          return;
        }
        if (raw === 0n) continue;
        const p = price[i];
        if (p === null) { notPriced.push(a.symbol); continue; }
        const value = amount(raw, a.decimals) * p;
        if (!Number.isFinite(value)) continue;
        usd += value;
        if (value >= 1) parts.push({ symbol: a.symbol, usd: value });
      }
      parts.sort((x, y) => y.usd - x.usd);
      const held = { usd, block, assets: parts.slice(0, 3), unpriced: notPriced };
      into.set(address, held);
      // A figure that leaves out an asset for want of a price is read again sooner; the others are complete.
      keep(`${chainId}:${address}`, held, notPriced.length ? settings.failedTtlMs : settings.ttlMs);
    });
    if (!got && !cut) {
      // Not one deployment of the slice answered, even asked twice: Infura is failing now, and its limits are per
      // project across chains. Nothing more is read (each slice would cost as much for nothing); the next ranking tries.
      run.notes.push(`chain ${chainId}: a slice of ${part.length} got no answer, ${addresses.length - s - part.length} not read`);
      return 'silent';
    }
  }
  return 'read';
}

/**
 * The estimate of reading `missing`, with what the hour and this client have spent and the client's allowance (see the
 * header: a first ranking in the hour is allowed its estimate when that is more than the share, and later ones what it
 * kept to finish it). Throws the 503 that refuses the ranking when the estimate does not fit what is left of the hour's
 * budget or of the allowance.
 */
function admit(missing: { chainId: number; addresses: string[] }[], client: string | undefined, chains: number, t: number) {
  const cost = missing.reduce((n, m) => n + holdingsCalls(m.chainId, m.addresses.length), 0);
  // The smallest read there is (a head block and one post): with less left, nothing can be read at all.
  const least = Math.min(...missing.map((m) => holdingsCalls(m.chainId, 1)));
  const advice = chains > 1 ? 'Choose one chain, try again later, or rank by chain and address.' : 'Try again later, or rank by chain and address.';
  const all = spentThisHour(t);
  if (all + cost > settings.callsPerHour)
    throw httpError(503, cost > settings.callsPerHour
      ? `Reading the live holdings of this many deployments takes more than this server's hourly budget allows. ${chains > 1 ? 'Choose one chain, or rank by chain and address.' : 'Rank by chain and address instead.'}`
      : settings.callsPerHour - all < least ? 'The live holdings budget for this hour is used up. Try again later, or rank by chain and address.'
        : `What is left of this hour's live holdings budget does not cover this many deployments. ${advice}`);
  const { mine, granted } = client === undefined ? { mine: 0, granted: 0 } : clientSpent(client, t);
  const share = Math.floor(settings.callsPerHour * settings.clientShare);
  const first = mine === 0;
  const allowance = first ? Math.max(share, cost) : Math.max(share, granted);
  if (client !== undefined && mine + cost > allowance)
    throw httpError(503, allowance - mine < least
      ? 'You have used your share of this hour\'s live holdings budget, which other visitors share too. Try again later, or rank by chain and address.'
      : `What is left of your share of this hour's live holdings budget does not cover this many deployments (only a visitor's first ranking in an hour may go over the share). ${advice}`);
  return { cost, all, mine, allowance, first };
}

/**
 * The figures of each chain's deployments: kept ones as they are, the others read now (one ranking reads at a time,
 * within the hourly budget), unless `read` is false. Throws a 503 when the ranking is off or Infura is not configured
 * (and something in scope is not kept), Infura answers no head block (and nothing in scope has a figure), other reads
 * keep it busy, the budget (or this client's allowance) cannot cover the read or no USD price is available, and a 499
 * when `signal` fires (the visitor left) before the answer. The budget is checked before waiting and again before
 * reading, and every chain's prices are fetched before reading, so a refused ranking spends nothing on Infura.
 */
export async function holdingsOf(requests: { chainId: number; addresses: string[] }[], opts: { signal?: AbortSignal; client?: string; read?: boolean } = {}): Promise<Holdings> {
  const values = new Map<number, Map<string, Held | null>>();
  for (const { chainId } of requests) if (!values.has(chainId)) values.set(chainId, new Map());
  const take = () => {
    const t = performance.now();
    const missing: { chainId: number; addresses: string[] }[] = [];
    for (const { chainId, addresses } of requests) {
      const got = values.get(chainId)!;
      const left: string[] = [];
      for (const address of addresses) {
        if (got.has(address)) continue;
        const hit = kept.get(`${chainId}:${address}`);
        if (hit && hit.until > t) got.set(address, hit.held);
        else left.push(address);
      }
      if (left.length) missing.push({ chainId, addresses: left });
    }
    return missing;
  };
  let stopped: HoldingsStop | null = null;
  const pending = take();
  if (pending.length) {
    if (settings.callsPerHour === 0) throw httpError(503, 'Ranking by live holdings is turned off on this server. Rank by chain and address instead.');
    if (!deps.infura()) throw httpError(503, 'Ranking by live holdings needs Infura on this server (INFURA_PROJECT_IDS). Rank by chain and address instead.');
  }
  if (pending.length && opts.read !== false) {
    // A ranking the budget cannot cover now does not take a waiting place; it is checked again once it may read.
    admit(pending, opts.client, requests.length, performance.now());
    await oneAtATime(opts.signal, async () => {
      const missing = take(); // another visitor's read may have covered them meanwhile
      if (!missing.length) return;
      const { cost, all, mine, allowance, first } = admit(missing, opts.client, requests.length, performance.now());
      // DefiLlama, not Infura: every chain's prices (side by side) before anything is spent.
      const prices = await Promise.all(missing.map((m) => pricesOf(m.chainId)));
      const state: Omit<Run, 'gate'> = { signal: opts.signal, deadline: performance.now() + settings.readMs, sent: 0, stopped: null, notes: [],
        budgetLeft: () => settings.callsPerHour - all - state.sent,
        shareLeft: () => (opts.client === undefined ? Infinity : allowance - mine - state.sent) };
      const run: Run = Object.assign(state, { gate: gateOf(state) });
      // The estimate of reading what this ranking leaves without a figure.
      const restOf = () => missing.reduce((sum, m) => sum + holdingsCalls(m.chainId, m.addresses.filter((a) => !values.get(m.chainId)!.get(a)).length), 0);
      // One chain after another, one post at a time: Infura meters a project's (an account's) requests per second
      // across every chain, and other work on the server shares it.
      const started = performance.now();
      let outcome = 'done';
      try {
        let infura = false;
        let heads = 0;
        for (const [i, m] of missing.entries()) {
          const r = await readChain(m.chainId, m.addresses, prices[i], run, values.get(m.chainId)!);
          if (r === 'read' || r === 'silent') heads++;
          if (r === 'no-head') run.notes.push(`chain ${m.chainId}: no head block`);
          if (r === 'no-head' || r === 'silent') {
            infura = true;
            break;
          }
          if (run.stopped) break;
        }
        if (opts.signal?.aborted) throw closed();
        if (infura && !heads && requests.every(({ chainId, addresses }) => addresses.every((a) => !values.get(chainId)!.get(a))))
          throw httpError(503, 'Infura did not answer, so live holdings cannot be read now. Try again shortly, or rank by chain and address.');
        stopped = infura ? 'infura' : run.stopped === 'left' ? null : run.stopped;
        // A first ranking stops at its allowance only when re-sent posts used it: the allowance it keeps (below) lets a
        // search right away read the rest, unless the hour's budget no longer covers that.
        if (stopped === 'share' && first && opts.client !== undefined)
          stopped = spentThisHour(performance.now()) + run.sent + restOf() <= settings.callsPerHour ? 'resent' : 'budget';
        if (stopped) outcome = `stopped (${stopped})`;
      } catch (e) {
        outcome = `stopped: ${(e as Error).message}`;
        throw e;
      } finally {
        const t = performance.now();
        // A client's first ranking in the hour keeps an allowance to finish it: what it posted and what the rest takes.
        const rest = first && opts.client !== undefined ? restOf() : 0;
        if (run.sent) record(opts.client, t, run.sent, first ? Math.max(allowance, run.sent + rest) : null);
        const n = missing.reduce((sum, m) => sum + m.addresses.length, 0);
        let unknown = 0;
        let unread = 0;
        for (const m of missing) {
          const got = values.get(m.chainId)!;
          for (const a of m.addresses) {
            if (!got.has(a)) unread++;
            else if (got.get(a) === null) unknown++;
          }
        }
        log.info(`function holdings: read ${n} deployment(s) on chain(s) ${missing.map((m) => m.chainId).join(',')}: ${run.sent} eth_call(s) posted (estimate ${cost}) in ${Math.round(t - started)} ms, ${unknown} unknown, ${unread} not read; ${spentThisHour(t)} of ${settings.callsPerHour} this hour; ${outcome}${run.notes.length ? `; ${run.notes.join('; ')}` : ''}`);
      }
    });
  }
  let unread = 0;
  const chains = [...values.keys()].map((chainId) => {
    const got = values.get(chainId)!;
    const unpriced = new Set<string>();
    for (const { chainId: c, addresses } of requests) {
      if (c !== chainId) continue;
      for (const a of addresses) {
        if (!got.has(a)) unread++;
        for (const symbol of got.get(a)?.unpriced ?? []) unpriced.add(symbol);
      }
    }
    const assets = heldAssets(chainId).map((a) => a.symbol);
    return { chainId, assets, unpriced: assets.filter((symbol) => unpriced.has(symbol)) };
  });
  return { values, chains, unread, stopped: unread ? stopped : null };
}

/** The most deployments one ranking reads (a larger ranking is refused before anything is read). */
export const maxRankedDeployments = () => settings.maxDeployments;

/** Whether a read runs now, how many rankings wait for it, the eth_calls counted in the last hour and the figures kept. */
export function holdingsStatus(): { reading: boolean; waiting: number; spentThisHour: number; kept: number } {
  return { reading: busy !== null, waiting, spentThisHour: spentThisHour(performance.now()), kept: kept.size };
}

/** Forget the kept figures and the hour's spending (tests; an operator). */
export function clearHoldings(): void {
  kept.clear();
  spent = [];
  spentBy.clear();
}

/**
 * Change the limits and, for tests, where reads and prices come from. Clears what is kept; returns the previous limits.
 * reader/prices/infura: null restores the defaults (this module's Infura pools, DefiLlama, INFURA_PROJECT_IDS).
 */
export function configureHoldings(o: Partial<typeof settings> & { reader?: ((chainId: number) => Reader) | null; prices?: Prices | null; infura?: (() => boolean) | null } = {}): typeof settings {
  const previous = { ...settings };
  for (const k of Object.keys(settings) as (keyof typeof settings)[]) {
    const v = o[k];
    if (v !== undefined && Number.isFinite(v) && v >= (k === 'chunk' || k === 'concurrency' || k === 'maxKept' ? 1 : 0)) settings[k] = v;
  }
  if (o.reader !== undefined) deps.reader = o.reader ?? ownReader;
  if (o.prices !== undefined) deps.prices = o.prices ?? defaultPrices;
  if (o.infura !== undefined) deps.infura = o.infura ?? defaultInfura;
  clearHoldings();
  return previous;
}
