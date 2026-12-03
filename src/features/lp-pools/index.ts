/** Public market data and bounded reserve reads for the configured market pool universe. */
import { isChainId } from '../../chains.ts';
import { httpError, registerRoutes } from '../../core/registry.ts';
import { RankingUnavailable } from './cache.ts';
import { loadPublicPools } from './market.ts';
import { readPublicPoolReserves } from './reserves.ts';

registerRoutes({
  method: 'GET',
  path: /^\/api\/lp-pools\/ranking$/,
  public: true,
  rateLimit: 60,
  describe: 'Cached Infura USD liquidity estimates for public pools of fixed tracked assets on five chains',
  summary: 'public LP pool liquidity',
  query: { type: 'object', additionalProperties: false },
  response: {
    type: 'object',
    description: 'source, limitPerChain, measured pools sorted by liquidityUsd, and per-chain coverage {chainId, fetchedAt Unix milliseconds or null, block, stale, partial}',
  },
  handler: async (ctx) => {
    if (ctx.url.searchParams.size) throw httpError(400, 'This market snapshot endpoint accepts no query parameters');
    try { ctx.send(200, await loadPublicPools()); }
    catch (error) {
      if (error instanceof RankingUnavailable) throw httpError(502, error.message, undefined, { ...error.ranking });
      throw error;
    }
  },
});

registerRoutes({
  method: 'GET',
  path: /^\/api\/lp-pools\/reserves$/,
  public: true,
  rateLimit: 12,
  describe: 'Read reserves at a pinned block for a pool already listed in the public LP market snapshot',
  query: { type: 'object', additionalProperties: false, required: ['chainId', 'poolId'], properties: {
    chainId: { type: 'string', pattern: '^\\d{1,5}$' }, poolId: { type: 'string', pattern: '^0x(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$' },
  } },
  handler: async (ctx) => {
    const query = ctx.url.searchParams;
    const chain = query.get('chainId') ?? '';
    const id = (query.get('poolId') ?? '').toLowerCase();
    const chainId = Number(chain);
    if (query.size !== 2 || !/^\d{1,5}$/.test(chain) || !isChainId(chainId) || !/^0x(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))
      throw httpError(400, 'Choose a supported chain and a pool from the public ranking');
    try {
      const { pools } = await loadPublicPools();
      const pool = pools.find((row) => row.chainId === chainId && row.id === id);
      if (!pool) throw httpError(404, 'This pool is unavailable in the public ranking snapshot');
      ctx.send(200, await readPublicPoolReserves(pool));
    } catch (error) {
      if (error instanceof RankingUnavailable) throw httpError(502, error.message);
      throw error;
    }
  },
});
