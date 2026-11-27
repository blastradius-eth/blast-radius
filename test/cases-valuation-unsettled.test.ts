// cases: a list from a core that lists its incomplete rows (QueryResult.unsettled). A row the list does not name had
// every part of its value answered and keeps its committed value at open, even when no row of the list carries the
// core's own mark (valueIncomplete) and the core cached nothing to tell by (tokenSelf: false, or prune-caches removed
// the valuation since). A row the list names has no value at open. Its own process: it registers a valuation adapter
// that skips one address, which the other cases tests must not see.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'cases', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const reg = await import('../src/core/registry.ts');
const engine = await import('../src/query/engine.ts');
const model = await import('../src/features/cases/model.ts');
const { rpc } = await import('../src/sources/rpc.ts');

const X = `0x${'1'.repeat(40)}`;
const Y = `0x${'2'.repeat(40)}`;
const E18 = 10n ** 18n;
const BLOCK = 13_000_000;
const TS = 1_628_000_000;

// The chain: every address holds 5 ETH at $2,000 (X and Y are worth $10,000 each); nothing else answers.
const pool = rpc(1);
const saved = { blockNumber: pool.blockNumber, block: pool.block, batch: pool.batch, fetch: globalThis.fetch };
pool.blockNumber = async () => BLOCK + 10;
pool.block = async (tag) => ({ number: tag === 'latest' ? BLOCK + 10 : (tag as number), timestamp: TS }) as never;
pool.batch = async (reqs) => reqs.map((r) => (r.method === 'eth_getBalance' ? { result: `0x${(5n * E18).toString(16)}` } : { result: '0x' })) as never;
globalThis.fetch = (async (url: string | URL) => {
  const ids = decodeURIComponent(String(url).split('/').at(-1)!.split('?')[0]).split(',');
  const coins: Record<string, unknown> = {};
  for (const id of ids) if (id === 'coingecko:ethereum') coins[id] = { price: 2000, symbol: 'ETH', decimals: 18 };
  return new Response(JSON.stringify({ coins }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
after(() => {
  Object.assign(pool, { blockNumber: saved.blockNumber, block: saved.block, batch: saved.batch });
  globalThis.fetch = saved.fetch;
});

// An adapter that never gets to Y (a bounded one's budget ran out): the list is unsettled because of Y alone.
reg.registerValuationAdapter({
  id: 'skips-y',
  value: async (_c, addresses, _b, ctx) => {
    ctx.skip?.(addresses.filter((a) => a === Y));
    return new Map();
  },
});
seedContract(d, { chain: 1, address: X, name: 'Ex', sources: 'src-x', code: 'code-x' });
seedContract(d, { chain: 1, address: Y, name: 'Why', sources: 'src-y', code: 'code-y' });

for (const [tokenSelf, prune] of [
  [false, false],
  [true, true],
] as const)
  test(`a row the list does not name as incomplete keeps its value at open (tokenSelf ${tokenSelf}${prune ? ', its cached valuation pruned since' : ''}); a named row has none`, async () => {
    const res = await engine.runQuery({ chains: [1], nameRegex: '^(Ex|Why)$', block: BLOCK, ...(tokenSelf ? {} : { tokenSelf: false }) });
    assert.equal(res.settled, false, 'the adapter skipped Y');
    assert.deepEqual(res.unsettled, { '1': [Y] }, 'the core lists Y alone');
    assert.ok(!res.results.some((r) => 'valueIncomplete' in r), 'no row is core-incomplete');
    assert.deepEqual(
      res.results.map((r) => [r.address, r.totalUsd]),
      [
        [X, 10_000],
        [Y, 10_000],
      ],
    );
    if (prune) d.prepare('DELETE FROM valuations WHERE address = ?').run(X); // as prune-caches does with an old valuation
    const picked = model.pickFromCommitment(res.commitment!.id);
    const seed = (a: string) => picked.seeds.find((s) => s.address === a)!;
    assert.deepEqual([seed(X).valueOpenUsd, seed(X).openIncomplete], [10_000, false], 'X had a complete value: it keeps it');
    assert.deepEqual([seed(Y).valueOpenUsd, seed(Y).openIncomplete, seed(Y).valueOpenBlock], [null, true, BLOCK], 'Y is unvalued at open, at the list block');
  });
