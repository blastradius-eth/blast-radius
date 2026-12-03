/**
 * EVM reads for the valuation adapters: Multicall3 at a block, hand-rolled calldata for the handful of view functions
 * the adapters need, word decoders, and ERC-20 metadata (cached forever).
 *
 * multicall() differs from the core helper in three ways the adapters rely on:
 *  - each result says whether the call reverted ({ok: false}), succeeded ({ok: true, data}) or is unknown (null, the
 *    RPC request itself failed), so a transport error is never cached as "this contract has no such function";
 *  - a Multicall3 chunk the node answered with a failure as a whole (out of gas, an undecodable answer) is split in
 *    halves and retried, down to plain JSON-RPC batches of 8, so one hostile contract cannot cost a full chunk of plain
 *    calls; a chunk that got no answer (dropped, rate-limited, node trouble) is left unknown, never split;
 *  - HTTP posts run with bounded concurrency across the RPC pool's endpoints.
 */
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { getChain } from '../../chains.ts';
import { blockTag, rpc, type RpcPool, type RpcRes } from '../../sources/rpc.ts';
import { callAnswer } from '../../value/valuation.ts';
import { chunk, mapLimit } from './async.ts';
import { loadTokenMeta, saveTokenMeta, type TokenMeta } from './store.ts';

export type Call = { target: string; data: string };
/** ok=false: reverted. ok=true with data '0x': no code at the target (or a fallback that returned nothing). null: unknown (RPC failure). */
export type Res = { ok: boolean; data: string } | null;

/** Function selectors (keccak of the signature, first 4 bytes), checked against viem's toFunctionSelector. */
export const SEL = {
  coinsU: '0xc6610657', // coins(uint256)
  coinsI: '0x23746eb8', // coins(int128)
  getVirtualPrice: '0xbb7b8b80', // get_virtual_price()
  minter: '0x07546172', // minter()
  token: '0xfc0c546a', // token(): an old Curve pool's LP token
  lpToken: '0x82c63066', // lp_token(): an old Curve pool's LP token
  getDyI: '0x5e0d443f', // get_dy(int128,int128,uint256)
  getDyU: '0x556d6e9f', // get_dy(uint256,uint256,uint256)
  token0: '0x0dfe1681', // token0()
  token1: '0xd21220a7', // token1()
  getReserves: '0x0902f1ac', // getReserves()
  factory: '0xc45a0155', // factory()
  asset: '0x38d52e0f', // asset()
  totalAssets: '0x01e1d114', // totalAssets()
  convertToAssets: '0x07a2d13a', // convertToAssets(uint256)
  convertToShares: '0xc6e6f592', // convertToShares(uint256)
  balanceOf: '0x70a08231', // balanceOf(address)
  decimals: '0x313ce567', // decimals()
  symbol: '0x95d89b41', // symbol()
  totalSupply: '0x18160ddd', // totalSupply()
  getPair: '0xe6a43905', // getPair(address,address)
  getPool: '0x1698ee82', // getPool(address,address,uint24)
  slot0: '0x3850c7bd', // slot0()
  liquidity: '0x1a686502', // liquidity()
} as const;

export const ZERO = '0x0000000000000000000000000000000000000000';
export const NATIVE_PLACEHOLDERS = new Set(['native', ZERO, '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee']);
export const isAddress = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-f]{40}$/.test(s);

const pad = (hex: string) => hex.padStart(64, '0');
export const encAddr = (a: string) => pad(a.slice(2).toLowerCase());
export const encUint = (n: bigint | number) => pad(BigInt(n).toString(16));
export const encInt = (n: number) => (n >= 0 ? encUint(n) : pad(((1n << 256n) + BigInt(n)).toString(16)));
export const call = (target: string, sel: string, ...args: string[]): Call => ({ target, data: sel + args.join('') });

/** The i-th 32-byte word of ABI-encoded return data, or null when the data is too short. */
export function word(r: Res, i = 0): bigint | null {
  if (!r || !r.ok) return null;
  const s = 2 + i * 64;
  if (r.data.length < s + 64) return null;
  try {
    return BigInt(`0x${r.data.slice(s, s + 64)}`);
  } catch {
    return null;
  }
}

/** The i-th word as an address (lower case), or null unless it is a well-formed address word. Zero is returned as ZERO. */
export function wordAddr(r: Res, i = 0): string | null {
  if (!r || !r.ok) return null;
  const w = r.data.slice(2 + i * 64, 2 + (i + 1) * 64);
  if (w.length !== 64 || !/^0{24}[0-9a-fA-F]{40}$/.test(w)) return null;
  return `0x${w.slice(24).toLowerCase()}`;
}

/** A non-zero address in word i, else null. */
export const nonZeroAddr = (r: Res, i = 0): string | null => {
  const a = wordAddr(r, i);
  return a && a !== ZERO ? a : null;
};

/** Raw integer amount -> number of whole tokens. */
export const scale = (raw: bigint, decimals: number): number => Number(raw) / 10 ** decimals;

/** Strip control and format characters (bidi overrides, zero-width) and bound the length: symbols are attacker-controlled. */
export function cleanSymbol(s: unknown): string {
  const t = [...String(s ?? '').replace(/\p{C}/gu, '')].slice(0, 24).join('').trim();
  return t || '?';
}

/** symbol() returns a string on most tokens and bytes32 on a few old ones (MKR, SAI). */
export function decodeSymbol(r: Res): string | null {
  if (!r || !r.ok || r.data.length < 66) return null;
  const hex = r.data.slice(2);
  try {
    if (hex.length >= 128 && BigInt(`0x${hex.slice(0, 64)}`) === 32n) {
      const len = Number(BigInt(`0x${hex.slice(64, 128)}`));
      if (len > 256 || hex.length < 128 + len * 2) return null;
      return cleanSymbol(Buffer.from(hex.slice(128, 128 + len * 2), 'hex').toString('utf8'));
    }
    return cleanSymbol(Buffer.from(hex.slice(0, 64), 'hex').toString('utf8').replace(/\0+$/, ''));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------------------------------- multicall */

const MC_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);

/** Counters for cost reports (`valuation explain --stats`, the live checks). */
export const evmStats = { posts: 0, ethCalls: 0, subcalls: 0, splits: 0, failures: 0 };
export const resetEvmStats = () => Object.assign(evmStats, { posts: 0, ethCalls: 0, subcalls: 0, splits: 0, failures: 0 });

const CHUNK = 250;
const PER_POST = 8;
const PLAIN_MIN = 8;

const isRevert = (e: RpcRes['error']) => !!e && (e.code === 3 || /revert/i.test(String(e.message ?? '')));

async function plainCalls(client: RpcPool, calls: Call[], block: number, out: Res[], offset: number, signal?: AbortSignal): Promise<void> {
  for (const part of chunk(calls.map((c, i) => [c, i] as const), 40)) {
    if (signal?.aborted) return;
    let res: RpcRes[];
    try {
      evmStats.posts++;
      evmStats.ethCalls += part.length;
      res = await client.batch(
        part.map(([c]) => ({ method: 'eth_call', params: [{ to: c.target, data: c.data }, blockTag(block)] })),
        part.length,
      );
    } catch {
      evmStats.failures++;
      continue;
    }
    res.forEach((r, k) => {
      const i = offset + part[k][1];
      if (typeof r.result === 'string') out[i] = { ok: true, data: r.result };
      else out[i] = isRevert(r.error) ? { ok: false, data: '0x' } : null;
    });
  }
}

function encodeAgg(calls: Call[]): string {
  return encodeFunctionData({
    abi: MC_ABI,
    functionName: 'aggregate3',
    args: [calls.map((c) => ({ target: c.target as Hex, allowFailure: true, callData: c.data as Hex }))],
  });
}

function decodeAgg(r: RpcRes | undefined, n: number): Res[] | null {
  if (!r || typeof r.result !== 'string' || r.result === '0x') return null;
  try {
    const d = decodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', data: r.result as Hex }) as readonly { success: boolean; returnData: Hex }[];
    if (d.length !== n) return null;
    return d.map((x) => ({ ok: x.success, data: x.returnData }));
  } catch {
    return null;
  }
}

async function runRanges(client: RpcPool, mc: string, calls: Call[], block: number, ranges: [number, number][], out: Res[], signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const reqs = ranges.map(([s, e]) => ({ method: 'eth_call', params: [{ to: mc, data: encodeAgg(calls.slice(s, e)) }, blockTag(block)] }));
  let res: RpcRes[] | null = null;
  try {
    evmStats.posts++;
    evmStats.ethCalls += reqs.length;
    res = await client.batch(reqs, reqs.length);
  } catch {
    evmStats.failures++;
    res = null;
  }
  const retry: [number, number][] = [];
  ranges.forEach(([s, e], k) => {
    const dec = res ? decodeAgg(res[k], e - s) : null;
    if (dec) dec.forEach((d, j) => (out[s + j] = d));
    // A whole-chunk failure the node answered (a sub-call burned the gas, an answer that does not decode): split it. One
    // that got no answer (dropped or rate-limited even after the pool asked again, node trouble) stays unknown like a
    // transport failure: splitting it would multiply the load exactly when the provider is throttling.
    else if (res && callAnswer(res[k]) !== undefined) retry.push([s, e]);
  });
  for (const [s, e] of retry) {
    evmStats.splits++;
    if (e - s <= PLAIN_MIN) await plainCalls(client, calls.slice(s, e), block, out, s, signal);
    else {
      const m = (s + e) >> 1;
      await runRanges(client, mc, calls, block, [
        [s, m],
        [m, e],
      ], out, signal);
    }
  }
}

/**
 * Run view calls at `block`: Multicall3 (allowFailure) in chunks of 250, 8 chunks per HTTP post, `concurrency` posts
 * at once; plain eth_call batches before the chain's Multicall3 deploy block. Never throws: unknown results are null.
 */
export async function multicall(chainId: number, calls: Call[], block: number, opts: { signal?: AbortSignal; concurrency?: number; chunk?: number; rpcPool?: RpcPool } = {}): Promise<Res[]> {
  const out: Res[] = new Array<Res>(calls.length).fill(null);
  if (!calls.length) return out;
  evmStats.subcalls += calls.length;
  const mc = getChain(chainId).multicall3;
  const client = opts.rpcPool ?? rpc(chainId);
  if (block < mc.deployBlock) {
    await plainCalls(client, calls, block, out, 0, opts.signal);
    return out;
  }
  const size = Math.max(1, opts.chunk ?? CHUNK);
  const ranges: [number, number][] = [];
  for (let i = 0; i < calls.length; i += size) ranges.push([i, Math.min(calls.length, i + size)]);
  await mapLimit(chunk(ranges, PER_POST), opts.concurrency ?? 4, (group) => runRanges(client, mc.address, calls, block, group, out, opts.signal));
  return out;
}

/**
 * Native coin balances at `block` (eth_getBalance, batched): works before the chain's Multicall3 existed too. Each
 * answer is the balance in wei, or null when the RPC request failed (unknown, never mistaken for zero).
 */
export async function nativeBalances(chainId: number, addresses: string[], block: number, signal?: AbortSignal): Promise<(bigint | null)[]> {
  const out: (bigint | null)[] = new Array<bigint | null>(addresses.length).fill(null);
  for (const [k, part] of chunk(addresses, 100).entries()) {
    if (signal?.aborted) break;
    try {
      evmStats.posts++;
      const res = await rpc(chainId).batch(part.map((a) => ({ method: 'eth_getBalance', params: [a, blockTag(block)] })));
      res.forEach((r, i) => {
        if (typeof r.result !== 'string') return;
        try {
          out[k * 100 + i] = BigInt(r.result);
        } catch {
          /* malformed: unknown */
        }
      });
    } catch {
      evmStats.failures++;
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------- head block */

const heads = new Map<number, { block: number; at: number }>();
/** The chain head minus 2 (what the core values 'latest' at), cached for 30 s. */
export async function headBlock(chainId: number): Promise<number> {
  const h = heads.get(chainId);
  if (h && Date.now() - h.at < 30_000) return h.block;
  const n = (await rpc(chainId).blockNumber()) - 2;
  heads.set(chainId, { block: n, at: Date.now() });
  return n;
}

/* ------------------------------------------------------------------------------------------------- ERC-20 metadata */

/**
 * symbol() and decimals() for tokens (cached forever once decimals answered). Tokens whose decimals() fails are
 * left out: their amounts cannot be scaled. `fallback` supplies decimals from another source (DefiLlama, Blockscout).
 * `unknown` collects tokens left out because the RPC call itself failed (worth retrying), not because they reverted.
 */
export async function tokenMeta(
  chainId: number,
  tokens: string[],
  block: number,
  opts: { signal?: AbortSignal; fallback?: Map<string, Partial<TokenMeta>>; unknown?: Set<string> } = {},
): Promise<Map<string, TokenMeta>> {
  const uniq = [...new Set(tokens.filter(isAddress))];
  const out = loadTokenMeta(chainId, uniq);
  const missing = uniq.filter((t) => !out.has(t));
  if (!missing.length) return out;
  const res = await multicall(chainId, missing.flatMap((t) => [call(t, SEL.decimals), call(t, SEL.symbol)]), block, { signal: opts.signal });
  const fresh = new Map<string, TokenMeta>();
  missing.forEach((t, i) => {
    if (res[2 * i] === null) opts.unknown?.add(t); // RPC failure: try again later (a revert is final: not a usable ERC-20)
    const d = word(res[2 * i]);
    const fb = opts.fallback?.get(t);
    const decimals = d !== null && d <= 77n ? Number(d) : typeof fb?.decimals === 'number' && fb.decimals >= 0 && fb.decimals <= 77 ? fb.decimals : null;
    if (decimals === null) return;
    const symbol = decodeSymbol(res[2 * i + 1]) ?? (fb?.symbol ? cleanSymbol(fb.symbol) : '?');
    const m = { symbol, decimals };
    out.set(t, m);
    if (d !== null) fresh.set(t, m);
  });
  saveTokenMeta(chainId, fresh);
  return out;
}
