import { isChainId } from '../../chains.ts';
import type { Pool, Ranking } from '../lp-pools/cache.ts';
import { loadPublicPools } from '../lp-pools/market.ts';
import { infuraReader } from '../lp-pools/reserves.ts';
import { call, encAddr, multicall, SEL, word, type Call, type Res } from '../valuation/evm.ts';
import { ADDRESS, MAX_DEPLOYMENTS } from './inventory.ts';

type Deployment = { chainId: number; address: string };
type Position = {
  token: string;
  backingPool: string;
  heldRaw: string;
  knownUsd: number;
  lpTokenMeta?: { symbol: string; decimals: number };
};
export type ManagedMarketRow = Deployment & {
  block: string | null;
  recordedAt: number | null;
  exposureStatus: 'ready' | 'unavailable';
  matchedPoolUsd: number | null;
  heldLpUsd: number | null;
  positions?: Position[];
  partial: boolean;
  stale?: boolean;
};

type Coverage = Ranking['coverage'][number];
type ReadCalls = (chainId: number, calls: Call[], block: number) => Promise<Res[]>;
type LpToken = { token: string; pool: Pool; symbol: string; micros: bigint };
type ChainValues = { rows: ManagedMarketRow[]; retry: boolean };
const MILLION = 1_000_000;
const COOLDOWN_MS = 60_000;
// Canonical Ethereum 3pool and its separate 3CRV ERC-20.
// https://github.com/curvefi/curve-js/blob/master/src/constants/pools/ethereum.ts
const CURVE_POOL = '0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7';
const CURVE_LP = '0x6c3f90f043a72fa612cbac8115ee7e52bde6e490';

const unavailable = (entry: Deployment): ManagedMarketRow => ({
  ...entry, block: null, recordedAt: null, exposureStatus: 'unavailable', matchedPoolUsd: null, heldLpUsd: null, partial: true,
});

function finishedWord(res: Res): bigint | null {
  return res?.ok && /^0x[0-9a-f]{64}$/i.test(res.data) ? word(res) : null;
}

function poolMicros(pool: Pool): bigint | null {
  const scale = Math.round(pool.liquidityUsd * MILLION);
  return Number.isFinite(scale) && scale >= 0 ? BigInt(scale) : null;
}

function fungibleLp(pool: Pool, micros: bigint): LpToken | null {
  if (pool.dex === 'Uniswap V2') return { token: pool.id, pool, symbol: 'UNI-V2', micros };
  if (pool.chainId === 1 && pool.id === CURVE_POOL && pool.dex === 'Curve')
    return { token: CURVE_LP, pool, symbol: '3CRV', micros };
  return null;
}

async function measureChain(entries: Deployment[], coverage: Coverage | undefined, allPools: readonly Pool[], read: ReadCalls): Promise<ChainValues> {
  const block = coverage?.block;
  const fetchedAt = coverage?.fetchedAt;
  if (!coverage || block == null || !Number.isSafeInteger(block) || block <= 0 || fetchedAt == null || !Number.isFinite(fetchedAt))
    return { rows: entries.map(unavailable), retry: true };

  const chainId = entries[0].chainId;
  const pools = new Map<string, { pool: Pool; micros: bigint }>();
  for (const pool of allPools) {
    if (pool.chainId !== chainId || pool.block !== block || !ADDRESS.test(pool.id)) continue;
    const micros = poolMicros(pool);
    if (micros !== null) pools.set(pool.id, { pool, micros });
  }
  const tokens = [...pools.values()].flatMap(({ pool, micros }) => fungibleLp(pool, micros) ?? []);
  const calls = tokens.flatMap(({ token }) => [
    call(token, SEL.totalSupply), call(token, SEL.decimals),
    ...entries.map((entry) => call(token, SEL.balanceOf, encAddr(entry.address))),
  ]);

  const responses = calls.length ? await read(chainId, calls, block).catch(() => [] as Res[]) : [];
  let retry = false;
  const rows = entries.map((entry, addressIndex): ManagedMarketRow => {
    const matchedPoolUsd = pools.get(entry.address)?.pool.liquidityUsd ?? null;
    const positions: Position[] = [];
    let completeBalances = tokens.length > 0;
    let lostMetadata = false;
    let micros = 0n;
    for (const [poolIndex, { token, pool, symbol, micros: poolValue }] of tokens.entries()) {
      const offset = poolIndex * (2 + entries.length);
      const balance = finishedWord(responses[offset + 2 + addressIndex]);
      if (balance === 0n) continue;
      const supply = finishedWord(responses[offset]);
      if (balance === null || supply === null || supply <= 0n || balance > supply) {
        completeBalances = false;
        retry = true;
        continue;
      }
      const claim = poolValue * balance / supply;
      const decimals = finishedWord(responses[offset + 1]);
      const lpTokenMeta = decimals !== null && decimals <= 77n ? { symbol, decimals: Number(decimals) } : undefined;
      if (!lpTokenMeta) { lostMetadata = true; retry = true; }
      micros += claim;
      positions.push({
        token, backingPool: pool.id, heldRaw: balance.toString(), knownUsd: Number(claim) / MILLION,
        ...(lpTokenMeta ? { lpTokenMeta } : {}),
      });
    }
    const estimate = Number(micros) / MILLION;
    const heldLpUsd = (positions.length || completeBalances) && Number.isFinite(estimate) ? estimate : null;
    return {
      ...entry, block: String(block), recordedAt: Math.floor(fetchedAt / 1000),
      exposureStatus: matchedPoolUsd !== null || heldLpUsd !== null ? 'ready' : 'unavailable',
      matchedPoolUsd, heldLpUsd, positions,
      partial: coverage.partial || coverage.stale || !completeBalances || lostMetadata || (estimate > 0 && heldLpUsd === null),
      ...(coverage.stale ? { stale: true } : {}),
    };
  });
  return { rows, retry };
}

/** The route supplies its complete verified inventory; the measurement never looks for matching deployments. */
export function createManagedLiquidityMeasurer(loadRanking: () => Promise<Ranking>, read: ReadCalls, now = Date.now) {
  type Snapshot = { inventory: string; blocks: string; rows: ManagedMarketRow[]; retry: boolean; recheckAt: number };
  let cache: Snapshot | undefined;
  let active: { inventory: string; work: Promise<ManagedMarketRow[]> } | undefined;

  return async (verified: ReadonlyArray<Deployment>): Promise<ManagedMarketRow[]> => {
    if (!verified.length) return [];
    if (verified.length > MAX_DEPLOYMENTS || verified.some(({ chainId, address }) => !isChainId(chainId) || !ADDRESS.test(address)))
      throw new Error('Invalid verified deployment scope');
    const entries = [...new Map(verified.map(({ chainId, address }) => {
      const normalized = address.toLowerCase();
      return [`${chainId}:${normalized}`, { chainId, address: normalized }] as const;
    })).entries()].sort(([a], [b]) => a.localeCompare(b, 'en'));
    const inventory = entries.map(([key]) => key).join(',');
    const scope = entries.map(([, entry]) => entry);
    if (cache?.inventory === inventory && now() < cache.recheckAt) return cache.rows;
    if (active) return active.inventory === inventory ? active.work : scope.map(unavailable);
    const work = (async () => {
      let ranking: Ranking;
      try {
        ranking = await loadRanking();
      } catch {
        const previous = cache?.inventory === inventory ? cache.rows : [];
        const rows = previous.length ? previous.map((entry) => entry.block === null ? entry : ({ ...entry, stale: true, partial: true })) : scope.map(unavailable);
        cache = { inventory, rows, blocks: '', retry: true, recheckAt: now() + COOLDOWN_MS };
        return rows;
      }
      const chainIds = [...new Set(scope.map(({ chainId }) => chainId))];
      const coverage = chainIds.map((id) => ranking.coverage.find(({ chainId }) => id === chainId));
      const blocks = JSON.stringify(coverage.map((entry) => entry && [entry.block, entry.fetchedAt, entry.stale, entry.partial]));
      if (cache?.inventory === inventory && cache.blocks === blocks && !cache.retry) {
        cache.recheckAt = now() + COOLDOWN_MS;
        return cache.rows;
      }
      const values = await Promise.all(chainIds.map((id, i) =>
        measureChain(scope.filter(({ chainId }) => id === chainId), coverage[i], ranking.pools, read)));
      const rows = values.flatMap((item) => item.rows);
      cache = { inventory, rows, blocks, retry: values.some((item) => item.retry), recheckAt: now() + COOLDOWN_MS };
      return rows;
    })().finally(() => { active = undefined; });
    active = { inventory, work };
    return work;
  };
}

export const measureManagedLiquidity = createManagedLiquidityMeasurer(loadPublicPools, (chainId, calls, block) =>
  multicall(chainId, calls, block, { rpcPool: infuraReader(chainId), chunk: 48, concurrency: 2 }));
