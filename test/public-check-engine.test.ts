// runQuery's match-only option (RunOptions.matchOnly, src/query/engine.ts), which the public check's index builder
// uses: the same matches, counts and coverage as the normal path with value: false, but no result enricher, no
// valuation and nothing stored. And the normal path is unchanged: it still enriches, values and stores its commitment.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv } from './helpers.ts';
import { ADDR, seed } from './fixtures/public-check/seed.ts';

const env = prepareEnv(); // the fixture features: the demo enricher and valuation adapter are registered
after(env.cleanup);
const { d } = await bootTest(env);
seed(d);
const engine = await import('../src/query/engine.ts');

const VYPER = { chains: [1, 42161, 10, 8453], language: 'vyper' as const, compiler: '0.2.15 || 0.2.16 || 0.3.0', features: ['vy:nonreentrant-shared-key'], limit: 1000 };
const commitments = () => Number((d.prepare('SELECT COUNT(*) n FROM commitments').get() as { n: number }).n);
const rowsOf = (r: Awaited<ReturnType<typeof engine.runQuery>>) => r.results.map(({ extras: _e, ...row }) => row);

test('the normal path is unchanged: value false still runs the enrichers and stores its commitment', async () => {
  const before = commitments();
  const r = await engine.runQuery({ ...VYPER, value: false });
  assert.ok(r.commitment, 'a commitment');
  assert.ok(engine.readCommitment(r.commitment!.id), 'stored');
  assert.equal(commitments(), before + 1);
  assert.ok(r.results.length > 0 && r.results.every((x) => x.extras.demo !== undefined), 'the demo enricher filled every row');
});

test('matchOnly: the same rows, match kinds, counts and coverage as value: false, with no enricher and nothing stored', async () => {
  const normal = await engine.runQuery({ ...VYPER, value: false });
  // a clean table: a stored match-only list would show (the same query in the same second has the same id)
  d.exec('DELETE FROM commitments');
  const m = await engine.runQuery({ ...VYPER, value: false }, { matchOnly: true });
  assert.equal(commitments(), 0, 'nothing stored');
  assert.equal(m.commitment, null);
  assert.ok(m.results.every((x) => Object.keys(x.extras).length === 0), 'no enricher ran');
  assert.deepEqual(rowsOf(m), rowsOf(normal));
  assert.deepEqual(m.counts, normal.counts);
  assert.deepEqual(m.byChain, normal.byChain);
  assert.deepEqual(m.coverage, normal.coverage);
  assert.deepEqual(
    m.results.map((x) => [x.chainId, x.address, x.match]).sort(),
    [
      [1, ADDR.clone, 'clone'],
      [1, ADDR.proxy, 'proxy'],
      [1, ADDR.twin, 'same-code'],
      [1, ADDR.vyper, 'direct'],
      [42161, ADDR.arbVyper, 'direct'],
    ].sort(),
  );
});

test('matchOnly values nothing even when the query asks for values (no valuation adapter, no block)', async () => {
  const m = await engine.runQuery({ ...VYPER }, { matchOnly: true });
  assert.deepEqual(m.blocks, { '1': null, '42161': null, '10': null, '8453': null });
  assert.equal(m.totalUsd, 0);
  assert.ok(m.results.every((x) => x.totalUsd === 0 && x.topAssets.length === 0), 'the demo adapter, which values every row, never ran');
  // it is a run option, never a query field: a client cannot send it
  assert.match(engine.validateQuery({ ...VYPER, matchOnly: true } as never).join(' '), /unknown query field "matchOnly"/);
});
