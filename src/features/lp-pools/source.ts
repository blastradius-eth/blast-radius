/**
 * Infura-reader-only discovery of a fixed public LP sample. There are no market HTTP APIs, user-selected assets,
 * index lookups or incident dependencies. The caller supplies one block and an already configured RPC reader.
 *
 * Deployment addresses: https://developers.uniswap.org/deployments.json (checked 2026-12-03).
 * V4 IDs: https://github.com/Uniswap/v4-core/blob/main/src/types/PoolId.sol
 * V4 state ABI: https://github.com/Uniswap/v4-periphery/blob/main/src/lens/StateView.sol
 *
 * Scope: every unordered pair of canonical CRV / USDC / DAI / WETH / WBTC entries in tokensFor; V3 fee tiers
 * 100 / 500 / 3000 / 10000; V4 no-hook fee/tick-spacing pairs 100/1, 500/10, 3000/60, 10000/200. V4 also checks
 * native ETH against those assets on ETH-native chains. Other assets, V4 hooks/custom tiers and Curve are outside
 * this sample. There is no address-based truncation: all discovered members of this bounded sample are returned.
 */
import { decodeAbiParameters, encodeAbiParameters, keccak256, toFunctionSelector, type Hex } from 'viem';
import type { RpcReq, RpcRes } from '../../sources/rpc.ts';
import { tokensFor } from '../../value/tokens.ts';
import type { PublicPool } from './cache.ts';

export const V3_FEES = [100, 500, 3000, 10000] as const;
export const V4_TIERS = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
] as const;
const TRACKED_SYMBOLS = ['crv', 'usdc', 'dai', 'weth', 'wbtc'] as const;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const ZERO = '0x0000000000000000000000000000000000000000';
const ETH_NATIVE = new Set([1, 10, 8453, 42161]);

export const DISCOVERY_DEPLOYMENTS: Readonly<Record<number, { v2Factory: Hex; v3Factory: Hex; v4State: Hex }>> = {
  1: { v2Factory: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f', v3Factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984', v4State: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227' },
  42161: { v2Factory: '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9', v3Factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984', v4State: '0x76fd297e2d437cd7f76d50f01afe6160f86e9990' },
  10: { v2Factory: '0x0c3c1c532f1e39edf36be9fe0be1410313e074bf', v3Factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984', v4State: '0xc18a3169788f4f75a170290584eca6395c75ecdb' },
  8453: { v2Factory: '0x8909dc15e40173ff4699343b6eb8132c65e18ec6', v3Factory: '0x33128a8fc17869897dce68ed026d694621f6fdfd', v4State: '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71' },
  137: { v2Factory: '0x9e5a52f57b3038f1b8eee45f28b3c1967e22799c', v3Factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984', v4State: '0x5ea1bd7974c8a611cbab0bdcafcb1d9cc9b3ba5a' },
};

type V4Key = NonNullable<PublicPool['v4Key']>;
export type DiscoveryResult = { pools: PublicPool[]; partial: boolean };
export type DiscoveryReader = { batch(requests: RpcReq[]): Promise<RpcRes[]> };
type Asset = { symbol: string; address: Hex };
type Candidate = { pool: PublicPool; request: RpcReq; kind: 'address' | 'v4' };
const ADDRESS_ARGS = [{ type: 'address' }, { type: 'address' }] as const;
const V3_ARGS = [...ADDRESS_ARGS, { type: 'uint24' }] as const;
const KEY_ARGS = [...ADDRESS_ARGS, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }] as const;
const SLOT_ARGS = [{ type: 'uint160' }, { type: 'int24' }, { type: 'uint24' }, { type: 'uint24' }] as const;

export function trackedAssets(chainId: number): Asset[] {
  const tokens = tokensFor(chainId);
  return TRACKED_SYMBOLS.flatMap((symbol) => {
    const token = tokens.find((entry) => entry.symbol.toLowerCase() === symbol && ADDRESS.test(entry.address));
    return token ? [{ symbol: token.symbol, address: token.address.toLowerCase() as Hex }] : [];
  });
}

function pairs(assets: Asset[]): [Asset, Asset][] {
  const result: [Asset, Asset][] = [];
  for (let i = 0; i < assets.length; i++) for (let j = i + 1; j < assets.length; j++) {
    const a = assets[i], b = assets[j];
    if (a.address !== b.address) result.push(a.address < b.address ? [a, b] : [b, a]);
  }
  return result;
}

function call(target: Hex, data: Hex, block: number): RpcReq {
  return { method: 'eth_call', params: [{ to: target, data, gas: '0x1d4c0' }, `0x${block.toString(16)}`] };
}

function v4PoolId(key: V4Key): Hex {
  return keccak256(encodeAbiParameters(KEY_ARGS, [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
}

function candidates(chainId: number, block: number): Candidate[] {
  const deployment = DISCOVERY_DEPLOYMENTS[chainId];
  const assets = trackedAssets(chainId);
  const erc20Pairs = pairs(assets);
  const result: Candidate[] = [];
  const pool = (dex: string, tokens: Asset[], id = ZERO): PublicPool => ({ chainId, id, dex, tokens, liquidityUsd: 0 });
  for (const [a, b] of erc20Pairs) {
    result.push({ kind: 'address', pool: pool('Uniswap V2', [a, b]),
      request: call(deployment.v2Factory, `${toFunctionSelector('getPair(address,address)')}${encodeAbiParameters(ADDRESS_ARGS, [a.address, b.address]).slice(2)}`, block) });
    for (const fee of V3_FEES) result.push({ kind: 'address', pool: pool('Uniswap V3', [a, b]),
      request: call(deployment.v3Factory, `${toFunctionSelector('getPool(address,address,uint24)')}${encodeAbiParameters(V3_ARGS, [a.address, b.address, fee]).slice(2)}`, block) });
  }
  const currencies: Asset[] = ETH_NATIVE.has(chainId) ? [{ symbol: 'ETH', address: ZERO }, ...assets] : assets;
  for (const [a, b] of pairs(currencies)) for (const { fee, tickSpacing } of V4_TIERS) {
    const key: V4Key = { currency0: a.address, currency1: b.address, fee, tickSpacing, hooks: ZERO };
    const id = v4PoolId(key);
    result.push({ kind: 'v4', pool: { ...pool('Uniswap V4', [a, b], id), v4: true, v4Key: key },
      request: call(deployment.v4State, `${toFunctionSelector('getSlot0(bytes32)')}${id.slice(2)}`, block) });
  }
  return result;
}

/** A canonical address word, including zero as a successfully observed absence. */
function addressResult(response: RpcRes | undefined): string | null {
  const data = response?.result;
  return !response?.error && typeof data === 'string' && /^0x0{24}[0-9a-f]{40}$/i.test(data) ? `0x${data.slice(-40).toLowerCase()}` : null;
}

function initialized(response: RpcRes | undefined): boolean | null {
  const data = response?.result;
  if (response?.error || typeof data !== 'string' || !/^0x[0-9a-f]{256}$/i.test(data)) return null;
  try {
    const values = decodeAbiParameters(SLOT_ARGS, data as Hex);
    if (encodeAbiParameters(SLOT_ARGS, values).toLowerCase() !== data.toLowerCase()) return null;
    const [price, tick, protocolFee, lpFee] = values;
    if (tick < -887272 || tick > 887272) return null;
    if (price === 0n) return tick === 0 && protocolFee === 0 && lpFee === 0 ? false : null;
    return true;
  } catch { return null; }
}

/**
 * At most 110 fixed lookups per chain (70 on Base; 90 on Polygon). Batch chunks are at most 40 requests. Every read
 * uses the caller's exact numeric block. Failures are incomplete coverage, never proof that a pool does not exist.
 */
export async function discoverPublicPools(chainId: number, block: number, reader: DiscoveryReader): Promise<DiscoveryResult> {
  if (!Number.isSafeInteger(chainId) || !Object.hasOwn(DISCOVERY_DEPLOYMENTS, chainId) || !Number.isSafeInteger(block) || block <= 0)
    throw new Error('Public LP discovery requires a supported chain and a positive pinned block');
  const sample = candidates(chainId, block);
  const found = new Map<string, PublicPool>();
  let partial = false;
  for (let offset = 0; offset < sample.length; offset += 40) {
    const group = sample.slice(offset, offset + 40);
    let responses: RpcRes[];
    try { responses = await reader.batch(group.map((candidate) => candidate.request)); }
    catch { partial = true; continue; }
    if (!Array.isArray(responses)) { partial = true; continue; }
    if (responses.length !== group.length) partial = true;
    for (const [index, candidate] of group.entries()) {
      if (candidate.kind === 'v4') {
        const exists = initialized(responses[index]);
        if (exists === null) partial = true;
        else if (exists && !found.has(candidate.pool.id)) found.set(candidate.pool.id, candidate.pool);
      } else {
        const address = addressResult(responses[index]);
        if (address === null) partial = true;
        else if (address !== ZERO && !found.has(address)) found.set(address, { ...candidate.pool, id: address });
      }
    }
  }
  return { pools: [...found.values()], partial };
}
