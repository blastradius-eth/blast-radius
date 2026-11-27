import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const env = prepareEnv({ features: 'none', env: { BLAST_REGEX_BUDGET_MS: '600' } });
after(env.cleanup);
const { db, d } = await bootTest(env);
const engine = await import('../src/query/engine.ts');

// Three verified contracts, scanned in address order: a quick match, a pathological input, a quick non-match.
const FIRST = `0x${'0'.repeat(39)}1`;
const EVIL = `0x${'0'.repeat(39)}2`;
const LAST = `0x${'0'.repeat(39)}3`;
const file = (address: string, p: string, content: string) =>
  d.prepare('INSERT INTO files(chain_id, address, path, hash) VALUES (1, ?, ?, ?)').run(address, p, db.putBlob(content));
seedContract(d, { chain: 1, address: FIRST, name: 'First', sources: 'S1' });
seedContract(d, { chain: 1, address: EVIL, name: `${'a'.repeat(40)}!`, sources: 'S2' });
seedContract(d, { chain: 1, address: LAST, name: 'Last', sources: 'S3' });
file(FIRST, 'contracts/First.vy', 'aaaa\nneedle here');
file(EVIL, 'contracts/Evil.vy', `${'a'.repeat(40)}!`);
file(LAST, 'contracts/Last.vy', 'b');

test('a normal source regex scans everything and adds evidence', async () => {
  const res = await engine.runQuery({ sourceRegex: 'needle', value: false });
  assert.deepEqual(
    res.results.map((r) => r.address),
    [FIRST],
  );
  assert.deepEqual(res.results[0].evidence, ['source matches /needle/ in First.vy']);
  assert.deepEqual(res.warnings, []);
});

test('a catastrophic source regex stops at the budget: refused (422) unless the caller accepts a partial list', async () => {
  const t0 = Date.now();
  await assert.rejects(engine.runQuery({ sourceRegex: '^(a+)+$', value: false }), (e: Error & { status?: number }) => {
    assert.equal(e.status, 422);
    assert.match(e.message, /The list would be partial\. Source regex stopped at the 600 ms budget on Ethereum: 1 of 3 sources checked.*allowPartial/);
    return true;
  });
  assert.ok(Date.now() - t0 < 5_000);
  const before = (d.prepare('SELECT COUNT(*) n FROM commitments').get() as { n: number }).n;
  const res = await engine.runQuery({ sourceRegex: '^(a+)+$', value: false }, { allowPartial: true });
  const ms = Date.now() - t0;
  assert.ok(ms < 5_000, `took ${ms} ms`);
  assert.equal(res.partial, true);
  const stored = engine.readCommitment(res.commitment!.id)!;
  assert.equal(JSON.parse(stored.canonical).partial, true, 'the commitment says the list is partial');
  assert.equal((d.prepare('SELECT COUNT(*) n FROM commitments').get() as { n: number }).n, before + 1, 'only the accepted run was committed');
  assert.match(engine.toCsv(res).split('\n').at(-1)!, / partial yes version 3$/);
  assert.deepEqual(
    res.results.map((r) => r.address),
    [FIRST],
    'what matched before the deadline still counts',
  );
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /Source regex stopped at the 600 ms budget on Ethereum: 1 of 3 sources checked/);
  // the server is still responsive afterwards
  const again = await engine.runQuery({ sourceRegex: 'needle', value: false });
  assert.equal(again.results.length, 1);
});

test('a catastrophic name regex stops at the budget too', async () => {
  const t0 = Date.now();
  await assert.rejects(engine.runQuery({ nameRegex: '^(a|aa)+$', value: false }), (e: Error & { status?: number }) => e.status === 422);
  const res = await engine.runQuery({ nameRegex: '^(a|aa)+$', value: false }, { allowPartial: true });
  assert.ok(Date.now() - t0 < 5_000);
  assert.match(res.warnings.join(), /Name regex stopped at the 600 ms budget/);
  const ok = await engine.runQuery({ nameRegex: '^Fir', value: false });
  assert.deepEqual(
    ok.results.map((r) => r.address),
    [FIRST],
  );
  assert.deepEqual(ok.warnings, []);
});

test('pattern length: the HTTP API caps it (300 / 200); trusted callers (CLI, runQuery) are not capped below 10000', async () => {
  const { sanitizeQuery } = await import('../src/server/routes-core.ts');
  assert.throws(() => sanitizeQuery({ sourceRegex: 'a'.repeat(301) }), /sourceRegex: at most 300 characters \(got 301\)/);
  assert.throws(() => sanitizeQuery({ nameRegex: 'a'.repeat(201) }), /nameRegex: at most 200 characters/);
  assert.deepEqual(engine.validateQuery({ sourceRegex: 'a'.repeat(301) }), []);
  assert.deepEqual(engine.validateQuery({ sourceRegex: `def (${Array.from({ length: 40 }, (_, i) => `f${i}`).join('|')})\\(` }), [], 'a long alternation of function names');
  assert.match(engine.validateQuery({ sourceRegex: 'a'.repeat(10_001) }).join(), /at most 10000 characters/);
  assert.match(engine.validateQuery({ sourceRegex: '(' }).join(), /sourceRegex: Invalid regular expression/);
});

/* ------------------------------------------------------------------ partial lists over HTTP and the CLI */

test('the CLI refuses a partial list unless --allow-partial, and then says so on stderr (CSV/JSON stdout stays clean)', async () => {
  const { runCliChild } = await import('./helpers.ts');
  const refused = runCliChild(['query', '--source', '^(a+)+$', '--no-value', '--csv']);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /The list would be partial/);
  const ok = runCliChild(['query', '--source', '^(a+)+$', '--no-value', '--csv', '--allow-partial']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout.trim().split('\n').at(-1)!, / partial yes version 3$/);
  assert.match(ok.stderr, /Source regex stopped at the 600 ms budget/);
});

test('over HTTP: 422 for a partial list unless the body sets allowPartial; then partial: true', async () => {
  const http = await import('node:http');
  const { startServer } = await import('../src/server/server.ts');
  const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
  const port = (server.address() as import('node:net').AddressInfo).port;
  const post = (body: unknown) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/query', headers: { 'content-type': 'application/json' } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(b) }));
      });
      r.on('error', reject);
      r.end(JSON.stringify(body));
    });
  try {
    const refused = await post({ sourceRegex: '^(a+)+$', value: false });
    assert.equal(refused.status, 422);
    assert.match(refused.json.error, /The list would be partial.*allowPartial: true/);
    const accepted = await post({ sourceRegex: '^(a+)+$', value: false, allowPartial: true });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.partial, true);
    assert.equal(accepted.json.query.allowPartial, undefined, 'a request option, not part of the committed query');
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('regex scans share a process-wide cap: a query that cannot get a slot in time is a 503, not a silently empty list', async () => {
  const saved = { c: process.env.BLAST_REGEX_CONCURRENCY, b: process.env.BLAST_REGEX_BUDGET_MS };
  process.env.BLAST_REGEX_CONCURRENCY = '1';
  try {
    process.env.BLAST_REGEX_BUDGET_MS = '1500';
    const holder = engine.runQuery({ sourceRegex: '^(a+)+$', value: false }, { allowPartial: true });
    process.env.BLAST_REGEX_BUDGET_MS = '300';
    await assert.rejects(engine.runQuery({ sourceRegex: '^(a+)+$', value: false }, { allowPartial: true }), (e: Error & { status?: number; headers?: Record<string, string> }) => {
      assert.equal(e.status, 503);
      assert.equal(e.headers?.['retry-after'], '5');
      return true;
    });
    assert.equal((await holder).partial, true);
  } finally {
    process.env.BLAST_REGEX_CONCURRENCY = saved.c;
    process.env.BLAST_REGEX_BUDGET_MS = saved.b;
  }
});

test('one client may have at most 4 queries running at once (non-local servers)', async () => {
  const http = await import('node:http');
  const { startServer } = await import('../src/server/server.ts');
  const token = 't'.repeat(40);
  const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: token, adminToken: undefined });
  const port = (server.address() as import('node:net').AddressInfo).port;
  const post = () =>
    new Promise<number>((resolve, reject) => {
      const r = http.request(
        { host: '127.0.0.1', port, method: 'POST', path: '/api/query', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      r.on('error', reject);
      r.end(JSON.stringify({ sourceRegex: '^(a+)+$', value: false, allowPartial: true }));
    });
  try {
    const codes = await Promise.all([post(), post(), post(), post(), post()]);
    assert.equal(codes.filter((c) => c === 429).length, 1, codes.join(','));
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
