import { decodeAbiParameters, encodeAbiParameters, formatUnits, keccak256, toFunctionSelector, type Hex } from 'viem';
import { getChain } from '../../chains.ts';
import { config } from '../../config.ts';
import { RpcPool, toHex, type RpcReq, type RpcRes } from '../../sources/rpc.ts';
import type { PublicPool } from './cache.ts';

type Protocol = 'v2' | 'v3' | 'v4' | 'curve';
type Asset = { symbol: string; amount: string };
export type ReserveSnapshot = {
  status: 'ready' | 'unsupported' | 'unavailable';
  protocol: Protocol | null;
  block: number | null;
  assets: Asset[];
  activeLiquidity?: string;
  sqrtPriceX96?: string;
  message: string;
};
type Reader = Pick<RpcPool, 'blockNumber' | 'batch'>;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const POOL_ID = /^0x[0-9a-f]{64}$/i;
const ZERO = '0x0000000000000000000000000000000000000000';
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const uint = (value: number) => value.toString(16).padStart(64, '0');
const select = toFunctionSelector;
const unavailable = (message: string): ReserveSnapshot => ({ status: 'unavailable', protocol: null, block: null, assets: [], message });
const unsupported = (message: string): ReserveSnapshot => ({ status: 'unsupported', protocol: null, block: null, assets: [], message });

// Published Uniswap v4 deployments: https://developers.uniswap.org/docs/protocols/v4/deployments
const V4 = new Map<number, { manager: Hex; positions: Hex; state: Hex }>([
  [1, { manager: '0x000000000004444c5dc75cb358380d2e3de08a90', positions: '0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e', state: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227' }],
  [10, { manager: '0x9a13f98cb987694c9f086b1f5eb990eea8264ec3', positions: '0x3c3ea4b57a46241e54610e5f022e5c45859a1017', state: '0xc18a3169788f4f75a170290584eca6395c75ecdb' }],
  [137, { manager: '0x67366782805870060151383f4bbff9dab53e5cd6', positions: '0x1ec2ebf4f37e7363fdfe3551602425af0b3ceef9', state: '0x5ea1bd7974c8a611cbab0bdcafcb1d9cc9b3ba5a' }],
  [8453, { manager: '0x498581ff718922c3f8e6a244956af099b2652b2b', positions: '0x7c5f5a4bbd8fd63184577525326123b519429bdc', state: '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71' }],
  [42161, { manager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32', positions: '0xd88f38f930b7952f2db2432cb002e7abbf3dd869', state: '0x76fd297e2d437cd7f76d50f01afe6160f86e9990' }],
]);
const RESERVES_LENS = '0x0000001b173c3bbf3984d417d8614e3eed34865b';
const POOL_KEY = [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }] as const;
const POOL_LENS_SELECTOR = select('getPoolTVL(address,(address,address,uint24,int24,address))');

function call(target: string, data: string, block: number, gas = 250_000): RpcReq {
  return { method: 'eth_call', params: [{ to: target, data, gas: toHex(gas) }, toHex(block)] };
}

function hex(response: RpcRes | undefined): Hex | null {
  const data = response?.result;
  return !response?.error && typeof data === 'string' && data.length <= 2048 && /^0x(?:[\da-f]{2})+$/i.test(data) ? data as Hex : null;
}

function word(response: RpcRes | undefined, index = 0): bigint | null {
  const chunk = hex(response)?.slice(2 + 64 * index, 2 + 64 * (index + 1));
  return chunk?.length === 64 ? BigInt(`0x${chunk}`) : null;
}

const hasWords = (response: RpcRes | undefined, count: number) => hex(response)?.length === 2 + 64 * count;
const scalar = (response: RpcRes | undefined) => hasWords(response, 1) ? word(response) : null;

function returnedAddress(response: RpcRes | undefined): string | null {
  const data = hex(response);
  return /^0x0{24}[\da-f]{40}$/i.test(data ?? '') ? `0x${data!.slice(-40).toLowerCase()}` : null;
}

const marketAddress = (address?: string) => address && ADDRESS.test(address) ? address.toLowerCase() : null;
const nativeAddress = (address: string) => address === ZERO || address === NATIVE;

function matchingPair(pool: PublicPool, a: string, b: string): boolean {
  const assets = pool.tokens.map((token) => marketAddress(token.address)).map((address) => address === NATIVE ? ZERO : address);
  return a !== b && assets.includes(a) && assets.includes(b);
}

async function assetsAt(reader: Reader, pool: PublicPool, addresses: string[], amounts: bigint[], block: number): Promise<Asset[] | null> {
  const decimals = await reader.batch(addresses.filter((a) => !nativeAddress(a)).map((a) => call(a, select('decimals()'), block)));
  const chain = getChain(pool.chainId);
  let index = 0;
  const assets: Asset[] = [];
  for (const [i, address] of addresses.entries()) {
    const native = nativeAddress(address);
    const places = native ? BigInt(chain.native.decimals) : scalar(decimals[index++]);
    if (places === null || places > 77n) return null;
    const symbol = native ? chain.native.symbol
      : pool.tokens.find((token) => marketAddress(token.address) === address)?.symbol ?? `${address.slice(0, 6)}…${address.slice(-4)}`;
    assets.push({ symbol, amount: formatUnits(amounts[i], Number(places)) });
  }
  return assets;
}

async function pairAt(reader: Reader, pool: PublicPool, block: number): Promise<ReserveSnapshot> {
  const [first, second, reserves, slot] = await reader.batch(['token0()', 'token1()', 'getReserves()', 'slot0()'].map((sig) => call(pool.id, select(sig), block)));
  const a = returnedAddress(first);
  const b = returnedAddress(second);
  if (!a || !b || nativeAddress(a) || nativeAddress(b) || !matchingPair(pool, a, b))
    return unsupported('This pool did not return a compatible pair matching the market snapshot.');
  const firstReserve = word(reserves);
  const secondReserve = word(reserves, 1);
  const timestamp = word(reserves, 2);
  if (hasWords(reserves, 3) && firstReserve !== null && secondReserve !== null && timestamp !== null
    && firstReserve < 2n ** 112n && secondReserve < 2n ** 112n && timestamp < 2n ** 32n) {
    const assets = await assetsAt(reader, pool, [a, b], [firstReserve, secondReserve], block);
    return assets ? { status: 'ready', protocol: 'v2', block, assets, message: 'Token reserves from the pool’s getReserves call.' }
      : unavailable('Could not read the V2 tokens’ decimals.');
  }

  const price = word(slot);
  if (!hasWords(slot, 7) || price === null || price <= 0n || price >= 2n ** 160n)
    return unsupported('A supported V2 or V3 reserve interface was unavailable.');
  const addressWord = pool.id.slice(2).padStart(64, '0');
  const [amountA, amountB, active] = await reader.batch([
    call(a, select('balanceOf(address)') + addressWord, block), call(b, select('balanceOf(address)') + addressWord, block),
    call(pool.id, select('liquidity()'), block),
  ]);
  const measuredA = scalar(amountA);
  const measuredB = scalar(amountB);
  if (measuredA === null || measuredB === null) return unavailable('Could not read both token balances at this block.');
  const assets = await assetsAt(reader, pool, [a, b], [measuredA, measuredB], block);
  const liquidity = scalar(active);
  return assets ? { status: 'ready', protocol: 'v3', block, assets, sqrtPriceX96: price.toString(),
    ...(liquidity !== null && liquidity < 2n ** 128n ? { activeLiquidity: liquidity.toString() } : {}),
    message: 'ERC-20 balances held by the pool, including any fees and donations. Active liquidity is shown in raw protocol units.' }
    : unavailable('Could not read the V3 tokens’ decimals.');
}

function curveCoins(reads: RpcRes[]): string[] | null {
  const addresses: string[] = [];
  let end = false;
  for (const row of reads) {
    const address = returnedAddress(row);
    if (address && address !== ZERO) {
      if (end || addresses.includes(address)) return null;
      addresses.push(address);
    } else {
      // Out-of-range access usually reverts. A timeout or a missing provider item cannot establish the end.
      if (address !== ZERO && row.result !== '0x' && row.error?.code !== 3 && !/execution reverted/i.test(row.error?.message ?? '')) return null;
      end = true;
    }
  }
  return end && addresses.length >= 2 ? addresses : null;
}

async function curveAt(reader: Reader, pool: PublicPool, block: number): Promise<ReserveSnapshot> {
  const maxCoins = 8;
  const indices = Array.from({ length: maxCoins }, (_, i) => uint(i));
  for (const type of ['uint256', 'int128']) {
    const coins = select(`coins(${type})`);
    const balances = select(`balances(${type})`);
    const reads = await reader.batch([
      ...[...indices, uint(maxCoins)].map((i) => call(pool.id, coins + i, block)),
      ...indices.map((i) => call(pool.id, balances + i, block)),
    ]);
    if (reads.length !== 2 * maxCoins + 1) continue;
    const addresses = curveCoins(reads.slice(0, maxCoins + 1));
    if (!addresses) continue;
    if (!pool.tokens.every((token) => {
      const address = marketAddress(token.address);
      return address !== null && addresses.some((coin) => coin === address || nativeAddress(coin) && nativeAddress(address));
    })) continue;
    const amounts = addresses.map((_, i) => scalar(reads[maxCoins + 1 + i]));
    if (amounts.some((amount) => amount === null)) continue;
    const assets = await assetsAt(reader, pool, addresses, amounts as bigint[], block);
    if (assets) return { status: 'ready', protocol: 'curve', block, assets, message: 'Token balances recorded by the Curve pool.' };
  }
  return unavailable('The Curve pool did not yield a complete supported balance snapshot.');
}

async function v4At(reader: Reader, pool: PublicPool, block: number, deployment: NonNullable<ReturnType<typeof V4.get>>): Promise<ReserveSnapshot> {
  const poolId = pool.id.toLowerCase();
  const known = pool.v4Key;
  let keyData: Hex | null;
  if (known) {
    keyData = encodeAbiParameters(POOL_KEY, [known.currency0, known.currency1, known.fee, known.tickSpacing, known.hooks]);
  } else {
    // The canonical PositionManager indexes keys by the first 25 bytes.
    const prefix = poolId.slice(2, 52).padEnd(64, '0');
    const [lookup] = await reader.batch([call(deployment.positions, select('poolKeys(bytes25)') + prefix, block)]);
    keyData = hex(lookup);
  }
  if (keyData?.length === 322) {
    const key = decodeAbiParameters(POOL_KEY, keyData);
    if (key[3] > 0 && keccak256(encodeAbiParameters(POOL_KEY, key)) === poolId && matchingPair(pool, key[0].toLowerCase(), key[1].toLowerCase())) {
      // PoolKey is a static tuple. Encoding its fields after the manager gives the exact tuple calldata layout.
      const args = encodeAbiParameters([{ type: 'address' }, ...POOL_KEY], [deployment.manager, ...key]);
      const [lens] = await reader.batch([call(RESERVES_LENS, POOL_LENS_SELECTOR + args.slice(2), block, 8_000_000)]);
      const first = word(lens);
      const second = word(lens, 1);
      const price = word(lens, 6);
      const active = word(lens, 8);
      if (hex(lens)?.length === 898 && first !== null && second !== null && price && price < 2n ** 160n
        && active !== null && active < 2n ** 128n && word(lens, 9) === BigInt(block)) {
        const assets = await assetsAt(reader, pool, [key[0].toLowerCase(), key[1].toLowerCase()], [first, second], block);
        if (assets) return { status: 'ready', protocol: 'v4', block, assets, sqrtPriceX96: price.toString(), activeLiquidity: active.toString(),
          message: word(lens, 12) === 1n ? 'ReservesLens core principal is approximate for this pool’s custom hook. Hook assets and uncollected fees are excluded.'
            : 'ReservesLens core principal, excluding hook assets and uncollected fees.' };
      }
    }
  }
  const suffix = poolId.slice(2);
  const [slot, liquidity] = await reader.batch([
    call(deployment.state, select('getSlot0(bytes32)') + suffix, block), call(deployment.state, select('getLiquidity(bytes32)') + suffix, block),
  ]);
  const price = word(slot);
  const active = scalar(liquidity);
  if (!hasWords(slot, 4) || !price || price >= 2n ** 160n || active === null || active >= 2n ** 128n)
    return unavailable('The canonical V4 StateView did not return initialized pool state.');
  return { status: 'ready', protocol: 'v4', block, assets: [], sqrtPriceX96: price.toString(), activeLiquidity: active.toString(),
    message: 'V4 active liquidity and price state. Per-pool reserves require a verified key and a complete ReservesLens read.' };
}

export async function inspectPublicPool(pool: PublicPool, reader: Reader): Promise<ReserveSnapshot> {
  const v4 = V4.get(pool.chainId);
  const singleton = POOL_ID.test(pool.id);
  if (singleton && !(pool.v4 && v4)) return unsupported('This singleton pool has no supported reserve reader.');
  if (!singleton && !ADDRESS.test(pool.id)) return unsupported('This pool has no supported contract address.');
  try {
    const block = await reader.blockNumber();
    if (!Number.isSafeInteger(block) || block <= 0) return unavailable('Could not pin a block for the reserve check.');
    const result = await (singleton && v4 ? v4At(reader, pool, block, v4)
      : /curve/i.test(pool.dex) ? curveAt(reader, pool, block) : pairAt(reader, pool, block));
    return result.block === null ? { ...result, block } : result;
  } catch {
    return unavailable('Infura could not complete the on-chain reserve check.');
  }
}

const readers = new Map<number, RpcPool>();

export function infuraReader(chainId: number): RpcPool {
  const reader = readers.get(chainId) ?? new RpcPool(chainId, { infuraOnly: true });
  readers.set(chainId, reader);
  return reader;
}
const inFlight = new Map<string, Promise<ReserveSnapshot>>();
const cache = new Map<string, { expiresAt: number; snapshot: ReserveSnapshot }>();
let recentStarts: number[] = [];

/** Bound paid RPC work across all visitors. The route first resolves the ID against its public market snapshot. */
export function readPublicPoolReserves(pool: PublicPool): Promise<ReserveSnapshot> {
  if (!config.infuraIds.length) return Promise.resolve(unavailable('On-chain reserve checks require Infura on this server.'));
  const key = `${pool.chainId}:${pool.id}`;
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return Promise.resolve(cached.snapshot);
  const existing = inFlight.get(key);
  if (existing) return existing;
  recentStarts = recentStarts.filter((time) => now - time < 60_000);
  if (inFlight.size >= 3 || recentStarts.length >= 12) return Promise.resolve(unavailable('Reserve checks are busy. Try again shortly.'));
  recentStarts.push(now);
  const work = inspectPublicPool(pool, infuraReader(pool.chainId)).then((snapshot) => {
    cache.delete(key);
    cache.set(key, { expiresAt: Date.now() + (snapshot.status === 'ready' ? 5 * 60_000 : 60_000), snapshot });
    while (cache.size > 200) cache.delete(cache.keys().next().value!);
    return snapshot;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
}
