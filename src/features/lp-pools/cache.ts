import type { Hex } from 'viem';

/** A bounded, process-local market snapshot. This module has no database, RPC or incident dependencies. */
export const CHAINS = [
  { chainId: 1, network: 'ethereum' },
  { chainId: 42161, network: 'arbitrum' },
  { chainId: 10, network: 'optimism' },
  { chainId: 8453, network: 'base' },
  { chainId: 137, network: 'polygon' },
] as const;
export type MarketChain = (typeof CHAINS)[number];
export type Pool = {
  chainId: number;
  id: string;
  dex: string;
  tokens: { symbol: string; address?: string }[];
  liquidityUsd: number;
  block?: number;
  v4?: true;
  v4Key?: { currency0: Hex; currency1: Hex; fee: number; tickSpacing: number; hooks: Hex };
};
export type PublicPool = Pool;
export type Ranking = {
  source: 'Infura';
  limitPerChain: number;
  pools: Pool[];
  coverage: { chainId: number; fetchedAt: number | null; block: number | null; stale: boolean; partial: boolean }[];
};

export const SUCCESS_TTL_MS = 15 * 60 * 1000;
export const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;

export class SourceFailure extends Error {
  retryAfterMs: number;
  constructor(retryAfterMs = FAILURE_COOLDOWN_MS) {
    super('Market data source is unavailable');
    this.name = 'SourceFailure';
    this.retryAfterMs = retryAfterMs;
  }
}

export class RankingUnavailable extends Error {
  ranking: Ranking;
  constructor(ranking: Ranking) {
    super('LP pool market data is temporarily unavailable for every supported chain');
    this.name = 'RankingUnavailable';
    this.ranking = ranking;
  }
}

export type ChainSnapshot = { pools: Pool[]; partial: boolean; block?: number; retryAfterMs?: number };
type State = { pools: Pool[]; fetchedAt: number | null; block: number | null; retryAt: number; failed: boolean; partial: boolean; inFlight?: Promise<void> };

/**
 * Five fixed cache slots, at most limitPerChain pools each. Concurrent callers share the same per-chain refresh.
 * A failed refresh never substitutes an empty success for an older valid snapshot.
 */
export function createRankingCache(opts: {
  source: 'Infura';
  limitPerChain: number;
  load: (chain: MarketChain) => Promise<ChainSnapshot>;
  now?: () => number;
}) {
  const now = opts.now ?? Date.now;
  const states = new Map<number, State>(CHAINS.map(({ chainId }) => [chainId, { pools: [], fetchedAt: null, block: null, retryAt: 0, failed: false, partial: false }]));

  function refresh(chain: MarketChain): Promise<void> {
    const state = states.get(chain.chainId)!;
    if (state.inFlight) return state.inFlight;
    if (now() < state.retryAt) return Promise.resolve();
    const work = (async () => {
      try {
        const snapshot = await opts.load(chain);
        // The source adapter validates each row. Keep this boundary defensive against an unbounded adapter result.
        state.pools = snapshot.pools.slice(0, opts.limitPerChain);
        state.fetchedAt = now();
        state.block = snapshot.block ?? null;
        state.failed = false;
        state.partial = snapshot.partial;
        state.retryAt = state.fetchedAt + Math.max(SUCCESS_TTL_MS, snapshot.retryAfterMs ?? 0);
      } catch (error) {
        state.failed = true;
        const requested = error instanceof SourceFailure && Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0;
        state.retryAt = now() + Math.max(FAILURE_COOLDOWN_MS, requested);
      }
    })();
    state.inFlight = work.finally(() => { state.inFlight = undefined; });
    return state.inFlight;
  }

  return async function ranking(): Promise<Ranking> {
    await Promise.all(CHAINS.map(refresh));
    const pools = CHAINS.flatMap(({ chainId }) => states.get(chainId)!.pools);
    pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd || a.chainId - b.chainId || a.id.localeCompare(b.id, 'en'));
    const result: Ranking = {
      source: opts.source,
      limitPerChain: opts.limitPerChain,
      pools,
      coverage: CHAINS.map(({ chainId }) => {
        const state = states.get(chainId)!;
        return { chainId, fetchedAt: state.fetchedAt, block: state.block, stale: state.failed || state.fetchedAt === null || now() >= state.fetchedAt + SUCCESS_TTL_MS, partial: state.partial };
      }),
    };
    if (result.coverage.every((entry) => entry.fetchedAt === null)) throw new RankingUnavailable(result);
    return result;
  };
}
