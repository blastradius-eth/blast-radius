import { config } from '../../config.ts';
import { toHex, type RpcPool, type RpcReq, type RpcRes } from '../../sources/rpc.ts';
import { chunk, mapLimit } from '../valuation/async.ts';
import { multicall } from '../valuation/evm.ts';
import { createRankingCache, SourceFailure, type ChainSnapshot, type PublicPool } from './cache.ts';
import { readUsdQuotes } from './quotes.ts';
import { infuraReader, inspectPublicPool, type ReserveSnapshot } from './reserves.ts';
import { discoverPublicPools } from './source.ts';

const LIMIT_PER_CHAIN = 100;
// Full-range tick scans use more gas than factory, token and oracle reads.
const V4_LIMIT_PER_CHAIN = 12;

// Curve's published Ethereum 3pool. Read every coin and balance from the pool before including it.
// https://docs.curve.finance/developer/integration/metaregistry/
const CURVE_3POOL: PublicPool = {
  chainId: 1,
  id: '0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7',
  dex: 'Curve',
  tokens: [
    { symbol: 'DAI', address: '0x6b175474e89094c44da98b954eedeac495271d0f' },
    { symbol: 'USDC', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
    { symbol: 'USDT', address: '0xdac17f958d2ee523a2206206994597c13d831ec7' },
  ],
  liquidityUsd: 0,
};

type ContractCall = { to: string; data: string; gas?: string };
const failedRead = { error: { code: -1, message: 'Infura read unavailable' } };
const revertedRead = { error: { code: 3, message: 'execution reverted' } };

/** Coalesce the inexpensive reads scheduled by discovery, quotes and pools at this block. */
function blockReader(chainId: number, block: number, client: RpcPool) {
  type Pending = { request: RpcReq; call: ContractCall; resolve: (res: RpcRes) => void };
  const memo = new Map<string, Promise<RpcRes>>();
  let pending: Pending[] = [];

  async function flush() {
    const queue = pending;
    pending = [];
    const aggregate = queue.filter(({ call }) => !call.gas || Number(call.gas) <= 250_000);
    const direct = queue.filter(({ call }) => call.gas && Number(call.gas) > 250_000);
    await Promise.all([
      multicall(chainId, aggregate.map(({ call }) => ({ target: call.to, data: call.data })), block, { rpcPool: client, chunk: 48, concurrency: 2 })
        .then((responses) => aggregate.forEach(({ resolve }, i) => {
          const res = responses[i];
          resolve(res?.ok ? { result: res.data } : res ? revertedRead : failedRead);
        }), () => aggregate.forEach(({ resolve }) => resolve(failedRead))),
      mapLimit(chunk(direct, 2), 2, async (group) => {
        try {
          const responses = await client.batch(group.map(({ request }) => request), group.length);
          group.forEach(({ resolve }, i) => resolve(responses[i] ?? failedRead));
        } catch {
          group.forEach(({ resolve }) => resolve(failedRead));
        }
      }),
    ]);
  }

  async function read(request: RpcReq): Promise<RpcRes> {
    const [call, tag] = request.params as [ContractCall, string];
    if (request.method !== 'eth_call' || tag !== toHex(block)) return failedRead;
    const key = `${call.to}:${call.data}:${call.gas ?? ''}`;
    const cached = memo.get(key);
    if (cached) return cached;
    const result = new Promise<RpcRes>((resolve) => {
      if (!pending.length) queueMicrotask(() => { void flush(); });
      pending.push({ request, call, resolve });
    });
    memo.set(key, result);
    return result;
  }

  return {
    blockNumber: async () => block,
    batch: (requests: RpcReq[]) => Promise.all(requests.map(read)),
  };
}

export function liquidityUsd(assets: ReserveSnapshot['assets'], quotes: ReadonlyMap<string, { answer: bigint; decimals: number }>): number | null {
  if (assets.length < 2) return null;
  let microdollars = 0n;
  for (const { symbol, amount } of assets) {
    const quote = quotes.get(symbol.toUpperCase());
    const [whole, fraction = ''] = amount.split('.');
    if (!quote || !/^\d+(?:\.\d+)?$/.test(amount)) return null;
    microdollars += BigInt(whole + fraction) * quote.answer * 1_000_000n / 10n ** BigInt(fraction.length + quote.decimals);
  }
  const value = Number(microdollars) / 1_000_000;
  return Number.isFinite(value) ? value : null;
}

async function loadChain(chainId: number): Promise<ChainSnapshot> {
  if (!config.infuraIds.length) throw new SourceFailure();
  const client = infuraReader(chainId);
  const { number: block, timestamp } = await client.block('latest');
  if (!Number.isSafeInteger(block) || block <= 0 || !Number.isSafeInteger(timestamp) || timestamp <= 0) throw new SourceFailure();
  const reader = blockReader(chainId, block, client);
  const [discovery, quotes] = await Promise.all([
    discoverPublicPools(chainId, block, reader),
    readUsdQuotes(chainId, block, timestamp, reader),
  ]);
  if (!quotes.size || discovery.partial && !discovery.pools.length) throw new SourceFailure();
  const candidates = [...discovery.pools];
  if (chainId === CURVE_3POOL.chainId) candidates.push(CURVE_3POOL);
  const priced = candidates.filter((pool) => pool.tokens.every(({ symbol }) => quotes.has(symbol.toUpperCase())));
  const selected = [...priced.filter((pool) => !pool.v4), ...priced.filter((pool) => pool.v4).slice(0, V4_LIMIT_PER_CHAIN)];
  const measurements = await Promise.all(selected.map(async (pool) => {
    const snapshot = await inspectPublicPool(pool, reader);
    const usd = snapshot.status === 'ready' ? liquidityUsd(snapshot.assets, quotes) : null;
    return usd === null ? null : { ...pool, block, liquidityUsd: usd };
  }));
  const pools = measurements.filter((pool) => pool !== null);
  if (selected.length && !pools.length) throw new SourceFailure();
  pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd || a.id.localeCompare(b.id, 'en'));
  return { pools, block, partial: discovery.partial || pools.length !== candidates.length || pools.length > LIMIT_PER_CHAIN };
}

export const loadPublicPools = createRankingCache({ source: 'Infura', limitPerChain: LIMIT_PER_CHAIN, load: ({ chainId }) => loadChain(chainId) });
