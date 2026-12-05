import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

// What clients act on without parsing error text: machine-readable error fields (a same-code example that is not
// fetched yet, a partial list), the fetch state and names the contract drawer shows, per-chain status counts, the
// code-feature vocabulary, and the sanitizer's limits (a condition is never cut short, which would widen the list).
const env = prepareEnv({ features: 'none', env: { BLAST_REGEX_BUDGET_MS: '400' } });
after(env.cleanup);
const { db, d } = await bootTest(env);

const { startServer, errorDetails } = await import('../src/server/server.ts');
const { sanitizeQuery, QUERY_LIMITS } = await import('../src/server/routes-core.ts');
const { CODE_FEATURES } = await import('../src/analyze/features.ts');

const IMPL = `0x${'1'.repeat(40)}`;
const CLONE = `0x${'2'.repeat(40)}`;
const QUEUED = `0x${'3'.repeat(40)}`;
const EVIL = `0x${'4'.repeat(40)}`;
seedContract(d, { chain: 1, address: IMPL, name: 'TokenERC721', sources: 'S-IMPL', code: 'H-IMPL' });
seedContract(d, { chain: 1, address: CLONE, name: '', verified: 0, status: 'clone', code: 'H-CLONE', implementation: IMPL, proxyKind: 'eip1167' });
d.prepare("UPDATE contracts SET name = NULL WHERE address = ?").run(CLONE);
d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at) VALUES (1, ?, 'queued', 0)").run(QUEUED);
seedContract(d, { chain: 8453, address: QUEUED, name: 'OnBase', verified: 0, status: 'error', code: 'H-B' });
seedContract(d, { chain: 1, address: EVIL, name: 'Evil', sources: 'S-EVIL' });
d.prepare('INSERT INTO files(chain_id, address, path, hash) VALUES (1, ?, ?, ?)').run(EVIL, 'Evil.vy', db.putBlob(`${'a'.repeat(40)}!`));

const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
after(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
const port = (server.address() as AddressInfo).port;

function call(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: payload ? { 'content-type': 'application/json' } : {} }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: s ? JSON.parse(s) : null }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

test('a same-code example that is not fetched yet is a 404 with machine-readable fields, never a one-row list', async () => {
  const r = await call('POST', '/api/query', { chains: [1, 8453], sameCodeAs: QUEUED, value: false });
  assert.equal(r.status, 404);
  assert.equal(r.json.unfetched, true);
  assert.equal(r.json.address, QUEUED);
  assert.deepEqual(r.json.chains, [1, 8453]);
  assert.deepEqual(r.json.states, { '1': 'queued', '8453': 'error' });
  assert.match(r.json.error, /Ethereum: queued, not fetched yet; Base: its last fetch failed/);
  const fresh = await call('POST', '/api/query', { chains: [10], sameCodeAs: `0x${'9'.repeat(40)}`, value: false });
  assert.equal(fresh.status, 404);
  assert.deepEqual(fresh.json.states, {});
  assert.match(fresh.json.error, /not in the index yet on OP Mainnet\. Index it first/);
});

test('a partial list is a 422 marked partial: true, and allowPartial (a request option) accepts it', async () => {
  const q = { sourceRegex: '^(a+)+$', value: false };
  const r = await call('POST', '/api/query', q);
  assert.equal(r.status, 422);
  assert.equal(r.json.partial, true);
  assert.equal(r.json.reasons.length, 1);
  assert.match(r.json.reasons[0], /Source regex stopped at the 400 ms budget/);
  const ok = await call('POST', '/api/query', { ...q, allowPartial: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.partial, true);
  assert.equal('allowPartial' in ok.json.query, false, 'a request option, never part of the committed query');
});

test('error details are plain JSON, redacted, and cannot replace the message', () => {
  assert.deepEqual(errorDetails({ details: { partial: true, error: 'spoofed', ref: 'x', note: 'key test-etherscan-key' } }), { partial: true, note: 'key ‹redacted›' });
  assert.deepEqual(errorDetails({ details: [1, 2] }), {});
  assert.deepEqual(errorDetails(new Error('plain')), {});
  assert.deepEqual(errorDetails({ details: { big: 'x'.repeat(9000) } }), {}, 'oversized details are dropped');
});

test('conditions past their limits are a 400 that names the limit, never cut short (which would widen the list)', () => {
  const sig = { language: 'vyper' };
  const range = Array.from({ length: 40 }, (_, i) => `0.2.${i}`).join(' || ');
  assert.ok(range.length > QUERY_LIMITS.compiler);
  assert.throws(() => sanitizeQuery({ ...sig, compiler: range }), new RegExp(`compiler: at most ${QUERY_LIMITS.compiler} characters \\(got ${range.length}\\)`));
  assert.equal(sanitizeQuery({ ...sig, compiler: range.slice(0, 150) }).compiler, range.slice(0, 150).trim(), 'within the limit it is kept whole');
  const libs = Array.from({ length: QUERY_LIMITS.libraries.items + 1 }, () => ({ file: 'utils/Multicall.sol' }));
  assert.throws(() => sanitizeQuery({ ...sig, libraries: libs }), /libraries: at most 10 conditions \(got 11\)/);
  assert.throws(() => sanitizeQuery({ ...sig, libraries: [{ file: 'a.sol' }, { version: '<4.9.4' }] }), /libraries\[1\]: file is required/);
  assert.throws(() => sanitizeQuery({ ...sig, libraries: [{ file: `${'x'.repeat(201)}.sol` }] }), /libraries\[0\]\.file: at most 200 characters/);
  assert.throws(() => sanitizeQuery({ ...sig, features: Array.from({ length: 21 }, (_, i) => `f${i}`) }), /features: at most 20 conditions \(got 21\)/);
  assert.throws(() => sanitizeQuery({ ...sig, features: ['vy:raw-call', 7] }), /features\[1\]: must be a string/);
  assert.throws(() => sanitizeQuery({ ...sig, inherits: ['A|B', 'x'.repeat(301)] }), /inherits\[1\]: at most 300 characters/);
  assert.throws(() => sanitizeQuery({ compiler: '0.3.0', language: 'Vyper' }), /language must be "vyper" or "solidity"/);
  assert.throws(() => sanitizeQuery({ compiler: '0.3.0', sameCodeAs: '0x1234' }), /sameCodeAs: not a 0x address/);
  const q = sanitizeQuery({ ...sig, features: ['vy:raw-call', ' '], libraries: [{ file: ' utils/Multicall.sol ', version: '<4.9.4' }] });
  assert.deepEqual(q.features, ['vy:raw-call'], 'blank items are no condition');
  assert.deepEqual(q.libraries, [{ lib: undefined, file: 'utils/Multicall.sol', version: '<4.9.4' }]);
});

test('GET /api/contract: fetch state, the implementation a clone runs, and 404 for unknown addresses', async () => {
  const queued = await call('GET', `/api/contract/1/${QUEUED}`);
  assert.equal(queued.status, 200);
  assert.equal(queued.json.fetched, false, 'queued: indexing it now is what it needs');
  assert.equal(queued.json.status, 'queued');
  assert.equal((await call('GET', `/api/contract/8453/${QUEUED}`)).json.fetched, false, 'a failed fetch too');
  const clone = await call('GET', `/api/contract/1/${CLONE}`);
  assert.equal(clone.json.fetched, true);
  assert.equal(clone.json.name, null);
  assert.equal(clone.json.implementationName, 'TokenERC721');
  assert.equal((await call('GET', `/api/contract/1/${IMPL}`)).json.implementationName, null);
  assert.equal((await call('GET', `/api/contract/1/${IMPL}?block=-3`)).status, 400);
  assert.equal((await call('GET', `/api/contract/1/0x${'8'.repeat(40)}`)).status, 404);
});

test('GET /api/chains and /api/stats count rows per status and proxies on every chain', async () => {
  const chains = (await call('GET', '/api/chains')).json as { id: number; byStatus: Record<string, number>; proxies: number }[];
  const eth = chains.find((c) => c.id === 1)!;
  assert.deepEqual(eth.byStatus, { clone: 1, fetched: 2, queued: 1 });
  assert.equal(eth.proxies, 1);
  const base = chains.find((c) => c.id === 8453)!;
  assert.deepEqual([base.byStatus, base.proxies], [{ error: 1 }, 0]);
  assert.deepEqual(chains.find((c) => c.id === 10)!.byStatus, {});
  const stats = (await call('GET', '/api/stats')).json;
  assert.deepEqual(stats.byChain['8453'].byStatus, { error: 1 });
  assert.equal(stats.byChain['1'].proxies, 1);
});

test("GET /api/stats and /api/chains show a write at once (a small index is counted again every time) and agree on Ethereum's counts", async () => {
  const before = (await call('GET', '/api/stats')).json;
  assert.deepEqual(
    [before.indexed, before.verified, before.byLanguage, before.byStatus, before.proxies],
    [before.byChain['1'].indexed, before.byChain['1'].verified, before.byChain['1'].byLanguage, before.byChain['1'].byStatus, before.byChain['1'].proxies],
    'the top level is Ethereum',
  );
  const key = db.changeKey();
  const extra = `0x${'5'.repeat(40)}`;
  d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at) VALUES (1, ?, 'queued', 0)").run(extra);
  assert.notEqual(db.changeKey(), key, 'a write changes the key');
  try {
    const stats = (await call('GET', '/api/stats')).json;
    assert.equal(stats.indexed, before.indexed + 1);
    assert.equal(stats.byStatus.queued, before.byStatus.queued + 1);
    const eth = ((await call('GET', '/api/chains')).json as { id: number; queued: number; indexed: number }[]).find((c) => c.id === 1)!;
    assert.deepEqual([eth.queued, eth.indexed], [stats.byStatus.queued, stats.indexed]);
  } finally {
    d.prepare('DELETE FROM contracts WHERE chain_id = 1 AND address = ?').run(extra);
  }
  assert.deepEqual((await call('GET', '/api/stats')).json.byStatus, before.byStatus, 'and the delete too');
  for (const p of ['/api/stats', '/api/chains'])
    assert.match((await fetch(`http://127.0.0.1:${port}${p}`)).headers.get('server-timing') ?? '', /^counts;dur=\d+\.\d$/, `${p} says how long counting took`);
});

test('GET /api/features lists the code-feature vocabulary of the analyzer, and /logout is rate-limited like /login', async () => {
  const f = (await call('GET', '/api/features')).json;
  assert.deepEqual(f.codeFeatures, JSON.parse(JSON.stringify(CODE_FEATURES)));
  const ids = f.codeFeatures.map((x: { id: string }) => x.id);
  for (const id of ['vy:ecrecover', 'vy:raw-revert', 'vy:create-copy', 'sol:msg-value-loop', 'vy:nonreentrant-shared-key', 'factory']) assert.ok(ids.includes(id), id);
  assert.ok(f.codeFeatures.every((x: { id: string; label: string }) => x.label && x.label !== x.id), 'every id has a label');
  const route = (p: string) => f.routes.find((r: { method: string; path: string }) => r.method === 'GET' && r.path === p);
  assert.equal(route('^\\/login$').rateLimit, 20);
  assert.equal(route('^\\/logout$').rateLimit, 20);
});

test('GET /api/query/progress/<id>: where a query sent with that progressId is, for the client that sent it; never part of the query', async () => {
  const reg = await import('../src/core/registry.ts');
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  reg.registerCondition({
    key: 'slowGate',
    label: 'slow gate',
    active: (q) => q.slowGate === true,
    filter: async (rows) => {
      await gate;
      return rows;
    },
  });
  const id = 'abcdef0123456789';
  assert.deepEqual((await call('GET', `/api/query/progress/${id}`)).json, { running: false }, 'nothing before it starts');
  const running = call('POST', '/api/query', { compiler: '0.3.0', slowGate: true, value: false, progressId: id });
  let seen: any = null;
  for (let i = 0; i < 50 && !seen?.running; i++) {
    seen = (await call('GET', `/api/query/progress/${id}`)).json;
    if (!seen.running) await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(seen.running, true);
  assert.equal(seen.stage, 'matching');
  assert.equal(typeof seen.startedAt, 'number');
  release();
  const done = await running;
  assert.equal(done.status, 200);
  assert.equal('progressId' in done.json.query, false, 'a request option, not a query field (never committed)');
  assert.deepEqual((await call('GET', `/api/query/progress/${id}`)).json, { running: false }, 'gone once it answered');
  assert.equal((await call('GET', '/api/query/progress/short')).status, 404, 'ids are 8 to 64 of A-Z a-z 0-9 _ -');
});
