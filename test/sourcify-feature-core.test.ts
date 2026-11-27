// sourcify feature, end to end through the core client (src/sources/sourcify.ts) with Sourcify's HTTP API mocked at
// globalThis.fetch: the requests the feature causes (only the fields it shows, the User-Agent, nothing fetched twice),
// how Sourcify's answers reach the routes (strings normalized), verify-similar's 202 / poll / 429 through the core,
// and the cap, the breaker and BLAST_SOURCIFY=off as states of an answer. No request leaves the process.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const UA = 'blast-radius-test/1 (+https://example.org/contact)';
const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({
  features: 'sourcify',
  featuresDir,
  env: {
    BLAST_SOURCIFY: '',
    BLAST_SOURCIFY_URL: '',
    BLAST_SOURCIFY_CONTACT: '',
    BLAST_SOURCIFY_USER_AGENT: UA,
    BLAST_SOURCIFY_RPS: '5',
    BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY: '',
    BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS: '',
    BLAST_SOURCIFY_TIMEOUT_MS: '',
    BLAST_SOURCIFY_MAX_BYTES: '',
    BLAST_SOURCIFY_VERIFY: '',
  },
});
after(env.cleanup);
const { d } = await bootTest(env);

const { startServer } = await import('../src/server/server.ts');
const core = await import('../src/sources/sourcify.ts');
const verify = await import('../src/features/sourcify/verify.ts');
const store = await import('../src/features/sourcify/store.ts');
const { runQuery } = await import('../src/query/engine.ts');

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const MULTICALL = '0xca11bde05977b3631167028862be2a173976ca11';
const UNVERIFIED = A(0xbad);
const TARGET = A(0x7a7a);
const COOL = A(0xc001);
const FLAKY = A(0xf1a);
const JOB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
verify.VERIFY.pollDelaysMs = [20, 20, 50];

for (const [address, verified] of [
  [MULTICALL, 1],
  [UNVERIFIED, 0],
  [TARGET, 0],
  [COOL, 0],
  [FLAKY, 0],
] as const) {
  seedContract(d, { chain: 1, address, name: verified ? 'Multicall3' : '', language: 'solidity', version: '0.8.12', verified, status: verified ? 'fetched' : 'unverified', code: `0x${address.slice(-4).repeat(16)}` });
  d.prepare('UPDATE contracts SET code_size = 3000 WHERE chain_id = 1 AND address = ?').run(address);
}
seedContract(d, { chain: 8453, address: MULTICALL, name: 'Multicall3', language: 'solidity', version: '0.8.12', verified: 1, status: 'fetched', code: `0x${'ca11'.repeat(16)}` });

/* ------------------------------------------------------------------ Sourcify, mocked at fetch */

type Seen = { method: string; url: URL; ua: string | null };
const seen: Seen[] = [];
let jobPolls = 0;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  const headers = new Headers(init?.headers);
  seen.push({ method, url, ua: headers.get('user-agent') });
  if (url.origin !== 'https://sourcify.dev') throw new Error(`unexpected host ${url.origin}`);
  const p = url.pathname;
  if (p === `/server/v2/contract/1/${MULTICALL}`)
    return json({
      matchId: '1234567',
      chainId: '1',
      address: '0xcA11bde05977b3631167028862bE2a173976CA11',
      match: 'exact_match',
      creationMatch: 'exact_match',
      runtimeMatch: 'exact_match',
      verifiedAt: '2024-05-01T10:00:00Z',
      compilation: { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.12+commit.f00d7308', name: 'Multicall3', fullyQualifiedName: 'contracts/Multicall3.sol:Multicall3' },
      deployment: { transactionHash: `0x${'AB'.repeat(32)}`, blockNumber: '14353601', transactionIndex: '12', deployer: '0x05f32B3cC3888453ff71B01135B34FF8e41263F2' },
      proxyResolution: { isProxy: false, proxyType: null, implementations: [] },
    });
  if (p === `/server/v2/contract/1/${TARGET}`)
    return json({ matchId: '99', chainId: '1', address: TARGET, match: 'match', creationMatch: 'match', runtimeMatch: 'match', verifiedAt: '2026-11-26T09:00:00Z', compilation: { language: 'Vyper', compiler: 'vyper', compilerVersion: '0.3.10+commit.91361694', name: 'Pool', fullyQualifiedName: 'Pool.vy:Pool' }, deployment: {}, proxyResolution: { isProxy: false, implementations: [] } });
  if (p === `/server/v2/contract/1/${FLAKY}`) return json({ message: 'upstream down' }, 503);
  if (p.startsWith('/server/v2/contract/1/')) return json({ match: null, creationMatch: null, runtimeMatch: null, chainId: '1', address: p.split('/').pop() }, 404);
  if (p === `/server/v2/contract/all-chains/${MULTICALL}`)
    return json({
      results: [
        { matchId: '1', chainId: '1', address: MULTICALL, match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: null },
        { matchId: '2', chainId: '8453', address: MULTICALL, match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: null },
        { matchId: '3', chainId: '100', address: MULTICALL, match: 'match', creationMatch: 'match', runtimeMatch: 'match', verifiedAt: null },
      ],
    });
  if (p.startsWith('/server/v2/contract/all-chains/')) return json({ message: 'not found' }, 404);
  if (method === 'POST' && p === `/server/v2/verify/similarity/1/${TARGET}`) return json({ verificationId: JOB }, 202);
  if (method === 'POST' && p === `/server/v2/verify/similarity/1/${COOL}`)
    return json({ customCode: 'similarity_recently_failed', message: 'Similarity verification for this contract recently found no match.', errorId: 'x' }, 429, { 'retry-after': '540' });
  if (p === `/server/v2/verify/${JOB}`) {
    jobPolls++;
    return jobPolls < 2
      ? json({ isJobCompleted: false, verificationId: JOB })
      : json({ isJobCompleted: true, verificationId: JOB, contract: { chainId: '1', address: TARGET, match: 'match', creationMatch: 'match', runtimeMatch: 'match', verifiedAt: '2026-11-26T09:00:00Z', matchId: '99' } });
  }
  return json({ message: `no mock for ${method} ${p}` }, 500);
}) as typeof fetch;

const servers: http.Server[] = [];
after(async () => {
  verify.stopFollowing();
  globalThis.fetch = realFetch;
  core.resetSourcifyState();
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir: env.dir });
servers.push(server);
const port = (server.address() as AddressInfo).port;
function call(method: string, p: string, body?: unknown): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: payload ? { 'content-type': 'application/json' } : {} }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, json: s ? JSON.parse(s) : null }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

beforeEach(() => {
  process.env.BLAST_SOURCIFY = '';
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '';
  process.env.BLAST_SOURCIFY_VERIFY = '';
});

test('a lookup asks Sourcify once, for the shown fields only, with the User-Agent; Sourcify\'s strings arrive normalized', async () => {
  const n = seen.length;
  const r = await call('GET', `/api/sourcify/1/${MULTICALL}`);
  assert.equal(r.status, 200);
  assert.equal(seen.length, n + 1);
  const req = seen.at(-1)!;
  assert.equal(req.url.pathname, `/server/v2/contract/1/${MULTICALL}`);
  assert.equal(req.url.searchParams.get('fields'), 'compilation,deployment,proxyResolution');
  assert.equal(req.ua, UA);
  const j = r.json;
  assert.deepEqual([j.state, j.match, j.matchId, j.deployment.blockNumber, j.deployment.transactionIndex], ['verified', 'exact_match', '1234567', 14353601, 12]);
  assert.equal(j.deployment.deployer, '0x05f32b3cc3888453ff71b01135b34ff8e41263f2');
  assert.equal(j.deployment.transactionHash, `0x${'ab'.repeat(32)}`);
  assert.equal(j.compare.compiler, 'agree');
  assert.equal(j.lookup.ran, true);
  assert.ok(j.checkedAt > 0);
  const again = await call('GET', `/api/sourcify/1/${MULTICALL}`);
  assert.equal(seen.length, n + 1, 'never fetched twice');
  assert.equal(again.json.lookup.ran, false);
  // a field not held yet is fetched alone
  await call('GET', `/api/sourcify/1/${MULTICALL}?fields=abi`);
  assert.equal(seen.at(-1)!.url.searchParams.get('fields'), 'abi');
  const nf = await call('GET', `/api/sourcify/1/${UNVERIFIED}`);
  assert.equal(nf.json.state, 'not_verified');
  const m = seen.length;
  assert.equal((await call('GET', `/api/sourcify/1/${UNVERIFIED}`)).json.state, 'not_verified');
  assert.equal(seen.length, m, 'the 404 is cached');
});

test('all-chains through the core: the registry chains first, and the cache it primes feeds the row badge (no request)', async () => {
  const r = await call('GET', `/api/sourcify/all-chains/${MULTICALL}`);
  assert.deepEqual(
    r.json.results.map((x: { chainId: number; known: boolean }) => [x.chainId, x.known]),
    [
      [1, true],
      [8453, true],
      [100, false],
    ],
  );
  const n = seen.length;
  const res = await runQuery({ chains: [8453], compiler: '0.8.12', value: false });
  assert.equal(seen.length, n, 'a query never asks Sourcify');
  const row = res.results.find((x) => x.address === MULTICALL)!;
  assert.equal((row.extras.sourcify as { match: string }).match, 'exact_match', 'Base: known from the all-chains answer');
});

test('verify-similar through the core: 202, the job followed to its end, the cache refreshed; a 429 cooldown keeps the breaker closed', async () => {
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  const before = seen.length;
  const r = await call('POST', `/api/sourcify/1/${TARGET}/verify-similar`, { confirm: true });
  assert.equal(r.status, 202);
  assert.equal(r.json.verificationId, JOB);
  const t0 = Date.now();
  while (store.getVerification(r.json.id)?.status === 'pending' && Date.now() - t0 < 20_000) await new Promise((res) => setTimeout(res, 50));
  assert.equal(store.getVerification(r.json.id)!.status, 'verified');
  const sent = seen.slice(before).map((s) => `${s.method} ${s.url.pathname}${s.url.search}`);
  assert.equal(sent[0], `POST /server/v2/verify/similarity/1/${TARGET}`);
  assert.ok(sent.filter((s) => s === `GET /server/v2/verify/${JOB}`).length >= 2, 'polled until completed');
  assert.equal(sent.at(-1), `GET /server/v2/contract/1/${TARGET}?fields=compilation,deployment,proxyResolution`, 'then the cache was refreshed');
  const now = await call('GET', `/api/sourcify/1/${TARGET}?cached=1`);
  assert.deepEqual([now.json.state, now.json.match, now.json.compilation.compilerVersion], ['verified', 'match', '0.3.10+commit.91361694']);

  const cool = await call('POST', `/api/sourcify/1/${COOL}/verify-similar`, { confirm: true });
  assert.equal(cool.status, 429);
  assert.equal(cool.headers['retry-after'], '540');
  assert.equal(cool.json.code, 'similarity_recently_failed');
  assert.equal(core.sourcifyStatus().breaker.open, false, 'a per-contract cooldown is not a rate limit');
  const n = seen.length;
  assert.equal((await call('POST', `/api/sourcify/1/${COOL}/verify-similar`, { confirm: true })).json.code, 'cooldown');
  assert.equal(seen.length, n, 'refused locally until the cooldown ends');
  assert.ok(!seen.some((s) => /verify\/etherscan|fields=all|stdJson|metadata/.test(`${s.url.pathname}${s.url.search}`)), 'never an Etherscan import, never fields=all');
  assert.ok(seen.every((s) => s.ua === UA));
});

test('the daily cap, an open breaker and BLAST_SOURCIFY=off are states of the answer, with what the cache holds', async () => {
  // the cap: no request once today's lookups reach it
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '1';
  const n = seen.length;
  const capped = await call('GET', `/api/sourcify/1/${A(0xcab)}?refresh=0`);
  // A(0xcab) is not indexed, but a plain local server is the admin
  assert.equal(capped.json.state, 'unknown');
  assert.equal(capped.json.lookup.error.kind, 'cap');
  assert.equal(seen.length, n);
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '';
  // the breaker: 503s in a row stop every call for a while
  const tuning = { ...core.sourcifyTuning };
  Object.assign(core.sourcifyTuning, { retries: 0, backoffBaseMs: 1, backoffMaxMs: 2, breakerThreshold: 2, breakerBaseMs: 60_000 });
  try {
    const first = await call('GET', `/api/sourcify/1/${FLAKY}`);
    assert.deepEqual([first.json.state, first.json.lookup.error.kind, first.json.lookup.error.status], ['unknown', 'unavailable', 503]);
    await call('GET', `/api/sourcify/1/${FLAKY}`);
    assert.equal(core.sourcifyStatus().breaker.open, true);
    const m = seen.length;
    const paused = await call('GET', `/api/sourcify/1/${UNVERIFIED}?refresh=1`);
    assert.equal(seen.length, m, 'no request while the breaker is open');
    assert.deepEqual([paused.json.state, paused.json.lookup.error.kind, paused.json.lookup.error.status], ['not_verified', 'unavailable', null], 'the cached 404 still shows');
    assert.ok(paused.json.lookup.error.retryAfterMs > 50_000);
    const status = await call('GET', '/api/sourcify/status');
    assert.equal(status.json.check.status, 'warn');
    assert.match(status.json.check.detail, /paused after errors/);
  } finally {
    Object.assign(core.sourcifyTuning, tuning);
    core.resetSourcifyState();
  }
  // turned off
  process.env.BLAST_SOURCIFY = 'off';
  const off = await call('GET', `/api/sourcify/1/${A(0x0ff)}`);
  assert.deepEqual([off.json.state, off.json.enabled], ['disabled', false]);
  assert.match(off.json.lookup.error.message, /BLAST_SOURCIFY=off/);
  const cached = await call('GET', `/api/sourcify/1/${MULTICALL}`);
  assert.deepEqual([cached.json.state, cached.json.enabled], ['verified', false], 'what is cached still shows');
  assert.equal((await call('GET', '/api/sourcify/status')).json.check.status, 'skip');
});
