import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { prepareEnv, REPO } from './helpers.ts';

const env = prepareEnv({ featuresDir: path.join(REPO, 'src', 'features'), features: 'lp-pools', env: { INFURA_PROJECT_IDS: '' } });
after(env.cleanup);
const { CHAINS, createRankingCache, SUCCESS_TTL_MS } = await import('../src/features/lp-pools/cache.ts');
const { liquidityUsd } = await import('../src/features/lp-pools/market.ts');

test('liquidity requires a fresh quote for every reserve and uses quoted stablecoin values', () => {
  const reserves = [{ symbol: 'USDC', amount: '100.000001' }, { symbol: 'WETH', amount: '0.5' }];
  const quotes = new Map([
    ['USDC', { decimals: 8, answer: 98_000_000n }],
    ['WETH', { decimals: 8, answer: 250_000_000_000n }],
  ]);
  assert.equal(liquidityUsd(reserves, quotes), 1348);
  assert.equal(liquidityUsd([], quotes), null);
  quotes.delete('USDC');
  assert.equal(liquidityUsd(reserves, quotes), null);
});

test('anonymous snapshot callers share refresh work and keep stale data if Infura fails', async () => {
  let now = 100;
  let calls = 0;
  let fail = false;
  const ranking = createRankingCache({ source: 'Infura', limitPerChain: 100, now: () => now, load: async ({ chainId }) => {
    calls++;
    if (fail) throw new Error('RPC unavailable');
    return { block: 1000 + chainId, partial: false, pools: [{ chainId, id: String(chainId), dex: 'pool', tokens: [], liquidityUsd: chainId }] };
  } });
  const [first, second] = await Promise.all([ranking(), ranking()]);
  assert.deepEqual(first, second);
  assert.equal(calls, CHAINS.length);
  assert.deepEqual(first.pools.map((p) => p.chainId), CHAINS.map((c) => c.chainId).sort((a, b) => b - a));
  assert.ok(first.coverage.every((c) => c.block === 1000 + c.chainId && !c.stale));
  now += SUCCESS_TTL_MS;
  fail = true;
  const stale = await ranking();
  assert.deepEqual(stale.pools, first.pools);
  assert.ok(stale.coverage.every((c) => c.stale && c.fetchedAt === 100));
  assert.deepEqual(await ranking(), stale);
  assert.equal(calls, 2 * CHAINS.length);
});

test('the private app registers anonymous ranking endpoints with a fixed query scope', async () => {
  const { startServer } = await import('../src/server/server.ts');
  const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: 'reader'.repeat(8), adminToken: 'admin'.repeat(8) });
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = (path: string) => fetch(url + path);
    const snapshot = await get('/api/lp-pools/ranking');
    assert.equal(snapshot.status, 502, 'an anonymous visitor reaches the ranking even when Infura is unconfigured');
    const data = await snapshot.json() as { source: string; coverage: { fetchedAt: number | null }[] };
    assert.equal(data.source, 'Infura');
    assert.equal(data.coverage.length, 5);
    assert.ok(data.coverage.every((c) => c.fetchedAt === null));
    assert.equal((await get('/api/lp-pools/ranking?selector=0x70a08231')).status, 400);
    assert.equal((await get('/api/lp-pools/reserves?chainId=1&poolId=0x1234')).status, 400);
    assert.equal((await get('/api/stats')).status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
