import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

// The query engine with the newer hooks: code:* features judge minimal proxies by what they run and ask the code
// analyzers how complete they are, the list total without one row's holdings of another row's token (distinctUsd),
// settled, the caller's cost context for conditions and enrichers, progress, and INDEXED BY on the expansion.
const env = prepareEnv({ features: 'none', env: { BLAST_ADAPTER_TIMEOUT_MS: '2000' } });
after(env.cleanup);
const { db, d } = await bootTest(env);

const reg = await import('../src/core/registry.ts');
const engine = await import('../src/query/engine.ts');
const { rpc } = await import('../src/sources/rpc.ts');

const pool = rpc(1);
const real = { batch: pool.batch, block: pool.block, blockNumber: pool.blockNumber };
pool.batch = async () => {
  throw new Error('unexpected RPC: every value here comes from the cache');
};
after(() => Object.assign(pool, real));

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const IMPL = addr(1); // unverified implementation that self-destructs
const CLONE = addr(2); // an EIP-1167 clone of it: its shell's own DELEGATECALL is all it does
const OTHER_CLONE = addr(3); // a clone of code that matches nothing
const FWD = addr(4); // unverified code that really uses DELEGATECALL
const BLOCK = 15_000_000;
const TS = 1_656_000_000;

seedContract(d, { chain: 1, address: IMPL, name: 'Impl', verified: 0, status: 'unverified', code: 'H-impl' });
seedContract(d, { chain: 1, address: CLONE, name: '', verified: 0, status: 'clone', code: 'H-clone', implementation: IMPL, proxyKind: 'eip1167' });
seedContract(d, { chain: 1, address: OTHER_CLONE, name: '', verified: 0, status: 'clone', code: 'H-clone2', implementation: addr(99), proxyKind: 'eip1167' });
seedContract(d, { chain: 1, address: FWD, name: 'Forwarder', verified: 0, status: 'unverified', code: 'H-fwd' });
d.exec("UPDATE contracts SET name = NULL, language = NULL, compiler_version = NULL WHERE status = 'clone'");
const feature = d.prepare('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, ?)');
feature.run(IMPL, 'code:selfdestruct');
for (const a of [CLONE, OTHER_CLONE, FWD]) feature.run(a, 'code:delegatecall'); // what a code analyzer writes for each shell

let pending = 0;
reg.registerCodeAnalyzer({
  id: 'opcodes',
  analyze: () => {},
  coverage: (_chainId, features) => (pending && features.some((f) => f.startsWith('code:')) ? { pending, message: `opcodes: ${pending} contract(s) not analyzed yet` } : null),
});

test('code:* features: a minimal proxy is judged by the code it runs, never by its own DELEGATECALL shell', async () => {
  const dc = await engine.runQuery({ features: ['code:delegatecall'], value: false });
  assert.deepEqual(
    dc.results.map((r) => [r.address, r.match]),
    [[FWD, 'direct']],
    'the clones are not direct matches for code:delegatecall',
  );
  const sd = await engine.runQuery({ features: ['code:selfdestruct'], value: false });
  assert.deepEqual(
    sd.results.map((r) => [r.address, r.match, r.name]).sort(),
    [
      [IMPL, 'direct', 'Impl'],
      [CLONE, 'clone', 'Impl'],
    ].sort(),
    "the clone comes back through the expansion, with its implementation's name",
  );
  assert.equal((await engine.runQuery({ features: ['code:selfdestruct'], value: false, includeProxies: false })).results.length, 1, 'includeProxies: false leaves it out');
});

test('code:* features: contracts a code analyzer has not handled yet make the list partial (422 unless allowPartial)', async () => {
  pending = 7;
  try {
    await assert.rejects(engine.runQuery({ features: ['code:delegatecall'], value: false }), (e: Error & { status?: number }) => e.status === 422 && /opcodes: 7 contract\(s\) not analyzed yet/.test(e.message));
    const r = await engine.runQuery({ features: ['code:delegatecall'], value: false }, { allowPartial: true });
    assert.equal(r.partial, true);
    assert.ok(r.warnings.includes('opcodes: 7 contract(s) not analyzed yet'));
    // Source features do not depend on the code analyzers.
    feature.run(FWD, 'sol:delegatecall');
    d.prepare('UPDATE contracts SET verified = 1 WHERE address = ?').run(FWD);
    assert.equal((await engine.runQuery({ features: ['sol:delegatecall'], value: false })).partial, false);
  } finally {
    pending = 0;
    d.prepare('UPDATE contracts SET verified = 0 WHERE address = ?').run(FWD);
  }
});

/* ------------------------------------------------------------------ value: distinct total, settled */

const GAUGE = addr(10); // holds the pool's LP token (through an adapter)
const POOL = addr(11); // holds ETH and WETH (core assets)
const META = addr(12); // holds the pool's LP and some USDC
for (const [a, name] of [
  [GAUGE, 'Gauge'],
  [POOL, 'Pool'],
  [META, 'MetaPool'],
] as const) {
  seedContract(d, { chain: 1, address: a, name, sources: `S-${a}`, code: `H-${a}` });
  feature.run(a, 'test:layer');
}
const putValue = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, ?, ?, ?, ?)');
db.kvSet(`blockts:1:${BLOCK}`, TS);
putValue.run(POOL, BLOCK, 1_000_000, 0, JSON.stringify([{ symbol: 'ETH', amount: 300, usd: 600_000 }, { symbol: 'WETH', amount: 200, usd: 400_000 }]), 1, TS);
putValue.run(GAUGE, BLOCK, 0, 0, '[]', 1, TS);
putValue.run(META, BLOCK, 100_000, 0, JSON.stringify([{ symbol: 'USDC', amount: 100_000, usd: 100_000 }]), 1, TS);

let skipMeta = false;
reg.registerValuationAdapter({
  id: 'lp',
  value: async (_c, addresses, _b, ctx) => {
    const out = new Map<string, { symbol: string; amount: number; usd: number; token: string }[]>();
    if (addresses.includes(GAUGE)) out.set(GAUGE, [{ symbol: 'POOL-LP', amount: 900_000, usd: 900_000, token: POOL }]);
    if (addresses.includes(META)) {
      if (skipMeta) ctx.skip?.([META]);
      else out.set(META, [{ symbol: 'POOL-LP', amount: 100_000, usd: 100_000, token: POOL }]);
    }
    return out;
  },
});

test("distinctUsd leaves out what a row holds in another listed row's token; totalUsd still adds up the rows", async () => {
  const r = await engine.runQuery({ features: ['test:layer'], block: BLOCK });
  const by = Object.fromEntries(r.results.map((x) => [x.address, x.totalUsd]));
  assert.deepEqual([by[POOL], by[GAUGE], by[META]], [1_000_000, 900_000, 200_000]);
  assert.equal(r.totalUsd, 2_100_000);
  // The gauge's LP and half the metapool are claims on the pool's funds: counted once.
  assert.equal(r.distinctUsd, 1_100_000);
  assert.equal(r.byChain['1'].distinctUsd, 1_100_000);
  assert.equal(r.settled, true);
  assert.equal(JSON.parse(engine.readCommitment(r.commitment!.id)!.canonical).list.length, 3, 'the commitment lists every row, as before');
  // Without the pool in the list, nothing it issued is double counted.
  const alone = await engine.runQuery({ features: ['test:layer'], block: BLOCK, minUsd: 150_000, limit: 1 });
  assert.equal(alone.distinctUsd, alone.totalUsd - 900_000 - 100_000, 'rows filtered out by minUsd are not in the list, so the limit does not matter');
});

test('settled is false when an adapter skips addresses (a later run values them)', async () => {
  d.exec(`DELETE FROM valuation_extras WHERE address = '${META}'`);
  skipMeta = true;
  try {
    const r = await engine.runQuery({ features: ['test:layer'], block: BLOCK });
    assert.equal(r.settled, false);
    assert.ok(r.warnings.some((w) => /did not get to 1 of 1 addresses/.test(w)));
  } finally {
    skipMeta = false;
  }
  assert.equal((await engine.runQuery({ features: ['test:layer'], block: BLOCK })).settled, true, 'asked again, and answered');
});

/* ------------------------------------------------------------------ cost context, progress */

const seen: { condition?: boolean; enricher?: boolean; took?: boolean } = {};
reg.registerCondition({
  key: 'costProbe',
  label: 'cost probe',
  active: (q) => q.costProbe === true,
  filter: (rows, _q, ctx) => {
    seen.condition = ctx.cost.exempt;
    seen.took = ctx.cost.take('test:probes', 5, 10);
    return rows;
  },
});
reg.registerResultEnricher({
  id: 'costseen',
  enrich: async (_rows, ctx) => {
    seen.enricher = ctx.cost.exempt;
  },
});

test("conditions and enrichers get the caller's cost context (exempt by default, as for the CLI and jobs)", async () => {
  await engine.runQuery({ features: ['test:layer'], costProbe: true, value: false } as never);
  assert.deepEqual(seen, { condition: true, enricher: true, took: true });
  const limited = { exempt: false, take: (name: string, n: number, perMinute: number) => name === 'test:probes' && n <= perMinute && false };
  await engine.runQuery({ features: ['test:layer'], costProbe: true, value: false } as never, { cost: limited });
  assert.deepEqual(seen, { condition: false, enricher: false, took: false });
  assert.ok(reg.CONDITION_CTX_FIELDS.includes('cost') && reg.ENRICHER_CTX_FIELDS.includes('cost'));
});

test('progress: the stages a query goes through, with the fresh valuations computed so far', async () => {
  const stages: string[] = [];
  await engine.runQuery({ features: ['test:layer'], block: BLOCK }, { progress: (p) => stages.push(p.stage) });
  assert.deepEqual([...new Set(stages)], ['matching', 'adapters', 'enriching'], 'every value was cached: no "valuing" step');
  const failing: string[] = [];
  await engine.runQuery({ features: ['test:layer'], value: false }, { progress: () => failing.push('x') && (() => { throw new Error('listener bug'); })() });
  assert.ok(failing.length > 0, 'a throwing listener never fails the query');
});

test('the clone and byte-identical expansion name their indexes: skewed sampled statistics cannot turn them into chain scans', async () => {
  // PRAGMA optimize samples the first rows of an index: on a real index those are all one chain with no
  // implementation, so one implementation looks as common as the chain and the planner scans the chain instead.
  const plan = (sql: string) => (d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((x) => x.detail).join(' | ');
  d.exec('ANALYZE');
  d.exec(`DELETE FROM sqlite_stat1 WHERE tbl = 'contracts';
    INSERT INTO sqlite_stat1(tbl, idx, stat) VALUES ('contracts', 'contracts', '24471 1001 1'), ('contracts', 'contracts_impl', '24471 1001 1001'),
      ('contracts', 'contracts_code', '24471 1001 1001');
    ANALYZE sqlite_schema`);
  try {
    const impl = `SELECT * FROM contracts WHERE chain_id = 1 AND implementation IN ('${IMPL}', '${POOL}')`;
    assert.match(plan(impl), /USING PRIMARY KEY \(chain_id=\?\)/, 'without a hint: a scan of the chain');
    assert.match(plan(impl.replace('FROM contracts', 'FROM contracts INDEXED BY contracts_impl')), /USING (COVERING )?INDEX contracts_impl/);
    const code = `SELECT * FROM contracts WHERE chain_id = 1 AND (verified IS NULL OR verified = 0) AND code_hash IN ('a', 'b')`;
    assert.match(plan(code.replace('FROM contracts', 'FROM contracts INDEXED BY contracts_code')), /USING (COVERING )?INDEX contracts_code/);
    // and the engine still answers with those statistics in place
    assert.equal((await engine.runQuery({ features: ['code:selfdestruct'], value: false })).results.length, 2);
  } finally {
    d.exec('DELETE FROM sqlite_stat1; ANALYZE sqlite_schema');
  }
});
