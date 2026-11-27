import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { FIXTURE_FEATURES, bootTest, prepareEnv, seedContract } from './helpers.ts';

// Every fixture feature: demo (one of each extension type) and zz-broken (fails while loading).
const env = prepareEnv({ featuresDir: FIXTURE_FEATURES, features: '' });
after(env.cleanup);
const { loaded, d } = await bootTest(env);

const reg = await import('../src/core/registry.ts');
const features = await import('../src/core/features.ts');
const engine = await import('../src/query/engine.ts');
const jobs = await import('../src/core/jobs.ts');
const cli = await import('../src/cli.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { etherscan } = await import('../src/sources/etherscan.ts');
const { fetchAddresses } = await import('../src/ingest/fetch.ts');
const { DEMO_TOKEN, said } = await import('./fixtures/features/demo/index.ts');

const P1 = `0x${'a1'.repeat(20)}`; // DemoPool, vyper 0.3.0, uses @nonreentrant
const P2 = `0x${'a2'.repeat(20)}`; // DemoVault, vyper 0.2.15
const P3 = `0x${'a3'.repeat(20)}`; // OtherPool, vyper 0.3.0, uses @nonreentrant
const C1 = `0x${'c1'.repeat(20)}`; // EIP-1167 clone of P1
seedContract(d, { chain: 1, address: P1, name: 'DemoPool', sources: 'S1', code: 'H1' });
seedContract(d, { chain: 1, address: P2, name: 'DemoVault', version: '0.2.15', sources: 'S2', code: 'H2' });
seedContract(d, { chain: 1, address: P3, name: 'OtherPool', sources: 'S3', code: 'H3' });
seedContract(d, { chain: 1, address: C1, name: '', verified: 0, status: 'clone', code: 'HC', implementation: P1, proxyKind: 'eip1167', language: '', version: '' });
d.prepare("UPDATE contracts SET name = NULL, language = NULL, compiler_version = NULL WHERE address = ?").run(C1);
for (const a of [P1, P3]) d.prepare("INSERT INTO features(chain_id, address, feature) VALUES (1, ?, 'vy:nonreentrant')").run(a);

const keys = (res: { results: { address: string }[] }) => res.results.map((r) => r.address).sort();

test('loadFeatures: the fixture loads, the broken feature is skipped and rolled back, and loading is idempotent', async () => {
  assert.deepEqual(
    loaded.map((f) => [f.name, f.ok]),
    [
      ['demo', true],
      ['zz-broken', false],
    ],
  );
  assert.match(loaded[1].error ?? '', /fails on purpose/);
  assert.deepEqual(loaded[0].registered, {
    routes: 2,
    middlewares: 1,
    commands: 1,
    conditions: 2,
    valuationAdapters: 1,
    resultEnrichers: 1,
    codeAnalyzers: 1,
    sourceAnalyzers: 1,
    migrations: 1,
    jobs: 1,
  });
  assert.ok(!reg.commands().some((c) => c.name === 'broken-thing'), 'rolled back');
  assert.ok(!reg.routes().some((r) => r.path.source.includes('broken')), 'rolled back');
  assert.deepEqual(await features.loadFeatures(), loaded, 'second call: same outcome, nothing re-imported');
  assert.ok(reg.commands().some((c) => c.name === 'query') && reg.jobs().some((j) => j.type === 'fetch'), 'core registrations are there too');
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'demo_seen'").get(), 'the feature migration ran at openDb');
  assert.equal(reg.ownerOf(reg.conditions()[0]), 'feature:demo');
  assert.deepEqual(
    features.loadedFeatures().map((f) => f.name),
    ['demo', 'zz-broken'],
  );
});

test('web modules of a feature that failed to load are not offered to the browser', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { webModules } = await import('../src/server/routes-core.ts');
  const web = path.join(env.dir, 'web');
  fs.mkdirSync(path.join(web, 'features'), { recursive: true });
  for (const f of ['demo.js', 'zz-broken.js', 'theme.js']) fs.writeFileSync(path.join(web, 'features', f), '');
  assert.deepEqual(webModules(web), ['/features/demo.js', '/features/theme.js']);
  assert.deepEqual(webModules(path.join(env.dir, 'no-such-web')), []);
});

test('BLAST_FEATURES restricts what loads; "none" loads nothing', async () => {
  const saved = process.env.BLAST_FEATURES;
  try {
    process.env.BLAST_FEATURES = 'demo, other';
    assert.deepEqual([...(features.featureFilter() ?? [])], ['demo', 'other']);
    process.env.BLAST_FEATURES = 'none';
    assert.deepEqual([...(features.featureFilter() ?? [])], []);
    process.env.BLAST_FEATURES = '';
    assert.equal(features.featureFilter(), null);
  } finally {
    process.env.BLAST_FEATURES = saved;
  }
  assert.deepEqual(await features.loadFeatures({ only: ['missing-feature'] }), []);
});

test('condition seed: a query whose only condition is a registered one', async () => {
  assert.deepEqual(engine.validateQuery({ demoPrefix: 'Demo' } as never), []);
  const res = await engine.runQuery({ demoPrefix: 'Demo', value: false } as never);
  assert.deepEqual(keys(res), [P1, P2, C1].sort(), 'seeded rows, expanded to the clone');
  const row = (a: string) => res.results.find((r) => r.address === a)!;
  assert.deepEqual(row(P1).evidence, ['seeded: name starts with Demo']);
  assert.equal(row(C1).match, 'clone');
  assert.equal(row(P1).role, 'implementation');
  assert.equal(res.counts.sourceMatches, 2);
  const lang = await engine.runQuery({ demoPrefix: 'Demo', language: 'solidity', value: false } as never);
  assert.equal(lang.results.length, 0, 'language still applies to seeded rows');
});

test('condition filter: narrows the core candidates when a core condition is present', async () => {
  const res = await engine.runQuery({ features: ['vy:nonreentrant'], demoPrefix: 'Demo', value: false } as never);
  assert.deepEqual(keys(res), [P1, C1].sort(), 'OtherPool filtered out; DemoVault lacks the feature');
  assert.deepEqual(res.results.find((r) => r.address === P1)!.evidence, ['uses @nonreentrant', 'filtered: name starts with Demo']);
});

test('filter-only conditions narrow but cannot start a search; validate() errors surface', async () => {
  assert.match(engine.validateQuery({ demoNot: P1 } as never).join(), /demo exclusion can only narrow a search/);
  assert.match(engine.validateQuery({} as never).join(), /Add at least one condition \(.*demo name prefix, demo exclusion\)/);
  assert.deepEqual(engine.validateQuery({ demoPrefix: 'D3mo' } as never), ['demoPrefix: letters only']);
  const res = await engine.runQuery({ demoPrefix: 'Demo', demoNot: P2, value: false } as never);
  assert.deepEqual(keys(res), [P1, C1].sort());
  await assert.rejects(engine.runQuery({ demoNot: P1, value: false } as never), (e: Error & { status?: number }) => e.status === 400);
});

test('sanitize: registered fields come from untrusted bodies, core fields never do', () => {
  assert.deepEqual(engine.conditionFields({ demoPrefix: ' Demo ', compiler: '0.3.0', demoNot: 7, junk: 1 }), { demoPrefix: 'Demo' });
  assert.deepEqual(engine.conditionFields(null), {});
});

test('valuation adapter adds held value and skips counted tokens; enrichers fill extras after ranking', async () => {
  const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 100, ?, 0, ?, 1)');
  put.run(P1, 10, JSON.stringify([{ symbol: 'ETH', amount: 0.004, usd: 10 }]));
  put.run(P2, 0, '[]');
  put.run(C1, 5_000, JSON.stringify([{ symbol: 'ETH', amount: 2, usd: 5_000 }]));
  const pool = rpc(1);
  const realBlock = pool.block;
  pool.block = async (tag) => ({ number: tag as number, timestamp: 1_690_000_003 }); // timestamp % 10 = 3
  try {
    const res = await engine.runQuery({ demoPrefix: 'Demo', block: 100, value: true, label: 'L' } as never);
    const row = (a: string) => res.results.find((r) => r.address === a)!;
    assert.equal(row(P1).heldUsd, 10 + 1_003, 'core ETH plus the adapter LP position; the WETH it also reported is dropped');
    assert.equal(row(P1).totalUsd, 1_013);
    assert.deepEqual(row(P1).topAssets, [
      { symbol: 'DEMO-LP', usd: 1_003, source: 'demo-lp' },
      { symbol: 'ETH', usd: 10 },
    ]);
    assert.deepEqual(
      res.results.map((r) => [r.rank, r.address]),
      [
        [1, C1],
        [2, P1],
        [3, P2],
      ],
    );
    assert.deepEqual(row(P2).extras, { demo: { rank: 3, label: 'L' } }, 'enricher ran on the ranked rows');
    assert.deepEqual(res.warnings, []);
    const stored = engine.readCommitment(res.commitment!.id)!;
    assert.deepEqual(JSON.parse(stored.canonical).list, [
      [1, C1, 6_003],
      [1, P1, 1_013],
      [1, P2, 1_003],
    ]);
    assert.deepEqual(stored.result.results[0].extras, { demo: { rank: 1, label: 'L' } }, 'stored result carries the extras');
    assert.ok(!JSON.stringify(res).includes('999999'), 'counted token never added');
    assert.ok(DEMO_TOKEN);
  } finally {
    pool.block = realBlock;
  }
});

test('a failing enricher or adapter becomes a warning, not a failed query', async () => {
  reg.registerResultEnricher({
    id: 'test-throws',
    enrich: async () => {
      throw new Error('enricher boom');
    },
  });
  reg.registerValuationAdapter({ id: 'test-bad-shape', value: async () => ({}) as never });
  const res = await engine.runQuery({ demoPrefix: 'Demo', block: 100, value: true } as never);
  assert.equal(res.results.length, 3);
  assert.ok(res.warnings.some((w) => /Enricher test-throws failed: enricher boom/.test(w)));
  assert.ok(res.warnings.some((w) => /Valuation adapter test-bad-shape failed/.test(w)));
  assert.deepEqual(res.results[0].extras.demo, { rank: 1, label: null }, 'the other enricher still ran');
});

test('code and source analyzers run inside store(), clones included; a throwing analyzer is isolated', async () => {
  const V = `0x${'f1'.repeat(20)}`;
  const K = `0x${'f2'.repeat(20)}`;
  const codes: Record<string, string> = {
    [V]: '0x6080604052348015600f57600080fd5b50',
    [K]: `0x363d3d373d3d3d363d73${V.slice(2)}5af43d82803e903d91602b57fd5bf3`,
  };
  const vyper = '# @version 0.3.0\n@external\n@nonreentrant("lock")\ndef a(): pass\n\n@external\n@nonreentrant("lock")\ndef b(): pass\n';
  reg.registerCodeAnalyzer({
    id: 'test-throws',
    analyze: ({ chainId, address }) => {
      d.prepare("INSERT INTO demo_seen(chain_id, address, kind, detail) VALUES (?, ?, 'must-roll-back', '')").run(chainId, address);
      throw new Error('analyzer boom');
    },
  });
  const pool = rpc(1);
  const es = etherscan(1);
  const realBatch = pool.batch;
  const realSource = es.getSourceCode;
  pool.batch = async (reqs) => reqs.map((r) => (r.method === 'eth_getCode' ? { result: codes[String(r.params[0])] ?? '0x' } : { error: { code: -1, message: 'not mocked' } }));
  es.getSourceCode = async (address: string) => {
    assert.equal(address, V, 'the clone never reaches Etherscan');
    return { verified: true, name: 'DemoTarget', compiler: 'vyper:0.3.0', optimization: null, runs: null, evmVersion: '', license: '', proxy: '0', implementation: '', sourceCode: vyper, abi: '', similarMatch: '' };
  };
  try {
    await fetchAddresses(1, [V, K]);
  } finally {
    pool.batch = realBatch;
    es.getSourceCode = realSource;
  }
  const seen = d.prepare('SELECT address, kind, detail FROM demo_seen WHERE address IN (?, ?) ORDER BY address, kind').all(V, K) as { address: string; kind: string; detail: string }[];
  assert.deepEqual(
    seen.map((r) => [r.address, r.kind]),
    [
      [V, 'code'],
      [V, 'source'],
      [K, 'code'],
    ],
  );
  assert.match(seen[1].detail, /^vyper:1:\d+$/, 'source analyzer saw the parsed files and the analysis');
  assert.match(seen[0].detail, /^[0-9a-f]{64}:\d+$/, 'code analyzer saw the code hash and code');
  const status = (a: string) => (d.prepare('SELECT status FROM contracts WHERE chain_id = 1 AND address = ?').get(a) as { status: string }).status;
  assert.equal(status(V), 'fetched', 'the contract row is stored even though an analyzer threw');
  assert.equal(status(K), 'clone');
  assert.ok(d.prepare("SELECT 1 FROM features WHERE address = ? AND feature = 'vy:nonreentrant-shared-key'").get(V), 'core analysis stored too');
});

test('commands: the feature command is listed, in help, dispatched by its two words', async () => {
  assert.ok(reg.commands().some((c) => c.name === 'demo hello'));
  assert.match(cli.generalHelp(), /\nFeatures\n {2}demo hello +say hello \(fixture\)/);
  const found = cli.findCommand(['demo', 'hello', 'world', '--loud']);
  assert.equal(found?.cmd.name, 'demo hello');
  assert.deepEqual(found?.args, ['world', '--loud']);
  assert.equal(cli.findCommand(['--chain', 'base', 'fetch'])?.cmd.name, 'fetch', 'options may come first');
  assert.equal(await cli.runCli(['demo', 'hello', 'world', '--loud']), 0);
  assert.deepEqual(said, ['HELLO world']);
});

test('jobs: the feature job runs through the runner', async () => {
  const id = jobs.startJob('demo:count', { n: 5 });
  const done = await jobs.waitForJob(id, 5_000);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.result, { counted: 5 });
  assert.deepEqual(done.progress, { done: 5, total: 5, note: 'at 5' });
  assert.ok(done.log.some((l) => l.endsWith('counted to 5')));
  assert.throws(() => jobs.startJob('demo:count', { n: -1 }), /n must be a whole number/);
});

test('routes and middleware: the feature route answers through the server', async () => {
  const { startServer } = await import('../src/server/server.ts');
  const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/api/demo/ping' }, (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body }));
        })
        .on('error', reject);
    });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { pong: true, via: 'none', stamped: 'yes' });
    assert.equal(res.headers['x-demo'], '1', 'feature middleware ran');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
