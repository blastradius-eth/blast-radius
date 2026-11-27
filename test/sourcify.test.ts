import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { REPO, bootTest, prepareEnv } from './helpers.ts';

// The Sourcify client (src/sources/sourcify.ts): URLs and fields, the User-Agent, pacing, retries with Retry-After,
// the breaker, the cache (404 TTL, permanent positives, only the missing fields), the daily cap and its interactive
// margin, the off switch, the size cap, aborts and timeouts, all-chains, the verify endpoints. fetch is mocked: no
// request leaves the process.
const SF_ENV = {
  BLAST_SOURCIFY: '',
  BLAST_SOURCIFY_URL: '',
  BLAST_SOURCIFY_CONTACT: '',
  BLAST_SOURCIFY_USER_AGENT: '',
  BLAST_SOURCIFY_RPS: '1000',
  BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY: '',
  BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY: '',
  BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY: '',
  BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS: '',
  BLAST_SOURCIFY_MAX_BYTES: '',
  BLAST_SOURCIFY_TIMEOUT_MS: '',
};
const env = prepareEnv({ features: 'none', env: SF_ENV });
after(env.cleanup);
const { d } = await bootTest(env);
const sf = await import('../src/sources/sourcify.ts');
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version as string;

type Call = { url: URL; method: string; headers: Record<string, string>; body: string | null; at: number };
const calls: Call[] = [];
let handler: (c: Call, init: RequestInit) => Response | Promise<Response> = () => {
  throw new Error('no handler');
};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(String(input));
  const c: Call = { url, method: init.method ?? 'GET', headers: Object.fromEntries(new Headers(init.headers).entries()), body: typeof init.body === 'string' ? init.body : null, at: Date.now() };
  calls.push(c);
  return handler(c, init);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const MC = '0xcA11bde05977b3631167028862bE2a173976CA11';
const UUID = '0d3c2b1a-1111-4222-8333-944455556666';
const minimal = (chainId: number, address: string, match = 'exact_match', matchId = '59985490') => ({
  matchId,
  creationMatch: match,
  runtimeMatch: match,
  verifiedAt: '2026-11-26T08:25:00Z',
  match,
  chainId: String(chainId),
  address,
});
const notFound = (chainId: number, address: string) => json(404, { match: null, creationMatch: null, runtimeMatch: null, chainId: String(chainId), address });
const COMP = { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.12+commit.f00d7308', compilerSettings: { optimizer: { enabled: true, runs: 200 } }, name: 'Token', fullyQualifiedName: 'contracts/Token.sol:Token' };
const SRC = { 'contracts/Token.sol': { content: 'pragma solidity 0.8.12;\ncontract Token {}\n' } };
const DEP = { transactionHash: `0x${'ab'.repeat(32)}`, blockNumber: '14353601', transactionIndex: '3', deployer: '0x05F32B3cC3888453ff71B01135B34FF8e41263F2' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const kindIs = (kind: string, extra: (e: any) => boolean = () => true) => (e: any) => e instanceof sf.SourcifyError && e.kind === kind && extra(e);

beforeEach(() => {
  calls.length = 0;
  handler = () => {
    throw new Error('no handler');
  };
  sf.resetSourcifyState();
  Object.assign(sf.sourcifyTuning, { maxRps: 1000, retries: 3, backoffBaseMs: 5, backoffMaxMs: 50, maxInlineWaitMs: 30_000, breakerThreshold: 5, breakerBaseMs: 60_000, breakerMaxMs: 900_000 });
  Object.assign(process.env, SF_ENV);
  d.exec("DELETE FROM sourcify_contracts; DELETE FROM kv WHERE k >= 'sourcify:' AND k < 'sourcify;'");
});

test('requests: only the fields asked for, in a fixed order; minimal without fields; anything else is refused before a request', async () => {
  handler = () => json(200, { ...minimal(1, A(1)), compilation: COMP, sources: SRC });
  const c = await sf.sourcifyContract(1, A(1), ['sources', 'compilation', 'sources']);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url.origin + calls[0].url.pathname, `https://sourcify.dev/server/v2/contract/1/${A(1)}`);
  assert.equal(calls[0].url.searchParams.get('fields'), 'sources,compilation');
  assert.equal(calls[0].headers.accept, 'application/json');
  assert.equal(c?.chainId, 1, 'chainId comes as a number');
  assert.equal(c?.compilation?.compilerVersion, '0.8.12+commit.f00d7308');

  handler = () => json(200, minimal(8453, MC));
  const m = await sf.sourcifyContract(8453, MC, []);
  assert.equal(calls[1].url.search, '', 'no fields: the minimal object');
  assert.equal(calls[1].url.pathname, `/server/v2/contract/8453/${MC.toLowerCase()}`, 'addresses are sent lower-case');
  assert.deepEqual(m, { chainId: 8453, address: MC.toLowerCase(), match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: '2026-11-26T08:25:00Z', matchId: '59985490' });

  for (const bad of ['all', 'stdJsonInput', 'stdJsonOutput', 'metadata'])
    await assert.rejects(sf.sourcifyContract(1, A(2), [bad as never]), kindIs('bad_request', (e) => e.status === null && /not one this client requests/.test(e.message)), bad);
  await assert.rejects(sf.sourcifyContract(1, '0x1234', []), kindIs('bad_request'));
  await assert.rejects(sf.sourcifyContract(424242, A(2), []), kindIs('unsupported', (e) => e.status === null));
  assert.equal(calls.length, 2, 'nothing refused reached Sourcify');

  handler = () => json(200, { results: [minimal(8453, A(3), 'match', '12'), { junk: true }] });
  const page = await sf.sourcifyList(8453, { limit: 50, afterMatchId: '123' });
  assert.equal(calls[2].url.pathname, '/server/v2/contracts/8453');
  assert.equal(calls[2].url.search, '?sort=desc&limit=50&afterMatchId=123');
  assert.deepEqual(
    page.map((x) => [x.address, x.match, x.matchId]),
    [[A(3), 'match', '12']],
    'malformed entries are dropped',
  );
  await assert.rejects(sf.sourcifyList(8453, { limit: 201 }), kindIs('bad_request'));
  await assert.rejects(sf.sourcifyList(8453, { afterMatchId: '12; drop' }), kindIs('bad_request'));

  handler = () => notFound(1, A(4));
  assert.deepEqual(await sf.sourcifyAllChains(A(4)), []);
  assert.equal(calls[3].url.pathname, `/server/v2/contract/all-chains/${A(4)}`);
  assert.equal(sf.sourcifyRepoUrl(8453, MC), `https://repo.sourcify.dev/8453/${MC.toLowerCase()}`);
  assert.equal(sf.sourcifySupports(8453), true);
  assert.equal(sf.sourcifySupports(424242), false);
});

test('BLAST_SOURCIFY_URL: https, or http for localhost only; a trailing slash is dropped', async () => {
  process.env.BLAST_SOURCIFY_URL = 'https://staging.sourcify.dev/server/';
  handler = () => notFound(1, A(5));
  await sf.sourcifyContract(1, A(5), []);
  assert.equal(calls[0].url.href, `https://staging.sourcify.dev/server/v2/contract/1/${A(5)}`);
  assert.equal(sf.sourcifyStatus().baseUrl, 'https://staging.sourcify.dev/server');

  process.env.BLAST_SOURCIFY_URL = 'http://127.0.0.1:4555';
  await sf.sourcifyContract(1, A(6), []);
  assert.equal(calls[1].url.href, `http://127.0.0.1:4555/v2/contract/1/${A(6)}`);

  for (const bad of ['http://sourcify.example/server', 'ftp://sourcify.dev', 'https://user:pw@sourcify.dev/server', 'https://sourcify.dev/server?x=1', 'not a url']) {
    process.env.BLAST_SOURCIFY_URL = bad;
    assert.equal(sf.sourcifyEnabled(), false, bad);
    const st = sf.sourcifyStatus();
    assert.equal(st.enabled, false);
    assert.ok(!JSON.stringify(st).includes('pw@'), 'the status never echoes the URL');
    await assert.rejects(sf.sourcifyContract(1, A(7), []), kindIs('disabled', (e) => /BLAST_SOURCIFY_URL/.test(e.message)));
  }
  assert.equal(calls.length, 2);
});

test('User-Agent: blast-radius/<version>, plus the contact when set; BLAST_SOURCIFY_USER_AGENT as it is', async () => {
  handler = (c) => notFound(1, c.url.pathname.split('/').pop()!);
  await sf.sourcifyContract(1, A(10), []);
  assert.equal(calls[0].headers['user-agent'], `blast-radius/${VERSION}`);
  assert.equal(sf.sourcifyStatus().contactSet, false);

  process.env.BLAST_SOURCIFY_CONTACT = 'https://example.org/security; ops@example.org';
  await sf.sourcifyContract(1, A(11), []);
  assert.equal(calls[1].headers['user-agent'], `blast-radius/${VERSION} (+https://example.org/security; ops@example.org)`);
  assert.equal(sf.sourcifyStatus().contactSet, true);

  process.env.BLAST_SOURCIFY_USER_AGENT = 'evm-code-research/0.1';
  await sf.sourcifyContract(1, A(12), []);
  assert.equal(calls[2].headers['user-agent'], 'evm-code-research/0.1', 'sent as it is, nothing appended');
  assert.equal(sf.sourcifyStatus().contactSet, false);

  process.env.BLAST_SOURCIFY_USER_AGENT = 'tool/1\r\nX-Injected: 1';
  await sf.sourcifyContract(1, A(13), []);
  assert.equal(calls[3].headers['user-agent'], 'tool/1 X-Injected: 1', 'one clean line');
});

test('pacing: one pacer for the process, BLAST_SOURCIFY_RPS at most 5 per second', async () => {
  sf.sourcifyTuning.maxRps = 5;
  process.env.BLAST_SOURCIFY_RPS = '50';
  assert.equal(sf.sourcifyStatus().rps, 5, 'clamped to 5');
  handler = (c) => notFound(1, c.url.pathname.split('/').pop()!);
  await Promise.all([A(20), A(21), A(22), A(23)].map((a) => sf.sourcifyContract(1, a, [])));
  const at = calls.map((c) => c.at).sort((x, y) => x - y);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 185, `gap ${at[i] - at[i - 1]} ms`);
  process.env.BLAST_SOURCIFY_RPS = 'nope';
  assert.equal(sf.sourcifyStatus().rps, 2, 'default 2 per second');
});

test('429 with Retry-After: waits at least that long, then retries; a long Retry-After fails at once and pauses every call', async () => {
  let n = 0;
  handler = (c) => (++n === 1 ? json(429, { customCode: 'too_many_requests', message: 'You are sending too many requests' }, { 'retry-after': '1' }) : json(200, minimal(1, A(30))));
  const c = await sf.sourcifyContract(1, A(30), [], { priority: 'interactive' });
  assert.equal(c?.match, 'exact_match');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 990, `waited ${calls[1].at - calls[0].at} ms`);

  handler = () => json(429, { customCode: 'too_many_requests', message: 'You are sending too many requests' }, { 'retry-after': '120' });
  await assert.rejects(
    sf.sourcifyContract(1, A(31), []),
    kindIs('rate', (e) => e.status === 429 && e.retryAfterMs >= 119_000 && e.headers?.['retry-after'] === '120' && e.code === 'too_many_requests'),
  );
  assert.equal(calls.length, 3, 'not waited out inside the call');
  const st = sf.sourcifyStatus();
  assert.equal(st.breaker.open, true);
  assert.match(st.breaker.reason ?? '', /Retry-After 120 s: Sourcify calls are paused/);
  await assert.rejects(sf.sourcifyContract(1, A(32), []), kindIs('rate', (e) => e.status === null && e.retryAfterMs > 100_000), 'refused without a request');
  await assert.rejects(sf.sourcifyList(1, {}), kindIs('rate'));
  assert.equal(calls.length, 3);
  assert.ok(sf.sourcifyBlocked('interactive'));
});

test('5xx and network errors: retried with backoff (3 retries), then they fail; failures in a row open the breaker until its cooldown', async () => {
  sf.sourcifyTuning.breakerBaseMs = 80;
  let n = 0;
  handler = () => (++n <= 2 ? json(503, '<html>busy</html>') : json(200, minimal(1, A(40))));
  assert.equal((await sf.sourcifyContract(1, A(40), []))?.match, 'exact_match');
  assert.equal(calls.length, 3);

  handler = () => json(502, { customCode: 'internal_error', message: 'Something went wrong' });
  await assert.rejects(sf.sourcifyContract(1, A(41), []), kindIs('unavailable', (e) => e.status === 502 && /4 attempts/.test(e.message)));
  assert.equal(calls.length, 7, 'one try and 3 retries');
  assert.equal(sf.sourcifyStatus().breaker.open, false);
  await assert.rejects(sf.sourcifyContract(1, A(42), []), kindIs('unavailable', (e) => e.status === 502));
  assert.equal(calls.length, 8, 'the fifth failure in a row opened the breaker: no retry');
  assert.equal(sf.sourcifyStatus().breaker.open, true);
  await assert.rejects(sf.sourcifyContract(1, A(43), []), kindIs('unavailable', (e) => e.status === null && /paused/.test(e.message)));
  assert.equal(calls.length, 8);
  await sleep(100);
  handler = () => json(200, minimal(1, A(43)));
  assert.equal((await sf.sourcifyContract(1, A(43), []))?.match, 'exact_match', 'the cooldown passed');
  assert.equal(sf.sourcifyStatus().breaker.open, false);

  handler = () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  };
  await assert.rejects(sf.sourcifyContract(1, A(44), []), kindIs('network', (e) => e.status === null && /could not be reached .*ECONNREFUSED/.test(e.message)));
  assert.equal(calls.length, 9 + 4);
  assert.match(sf.sourcifyStatus().lastError ?? '', /ECONNREFUSED/);
});

test('other 4xx answers are not retried', async () => {
  handler = () => json(400, { customCode: 'invalid_param', message: 'bad address' });
  await assert.rejects(sf.sourcifyContract(1, A(50), []), kindIs('bad_request', (e) => e.status === 400 && e.code === 'invalid_param'));
  handler = () => json(400, { customCode: 'unsupported_chain', message: 'The chain with chainId 1 is not supported' });
  await assert.rejects(sf.sourcifyContract(1, A(51), []), kindIs('unsupported', (e) => e.status === 400));
  handler = () => json(403, '<html>denied</html>');
  await assert.rejects(sf.sourcifyContract(1, A(52), []), kindIs('http', (e) => e.status === 403));
  handler = () => json(200, { unexpected: true });
  await assert.rejects(sf.sourcifyContract(1, A(53), []), kindIs('http', (e) => e.status === 200 && /unexpected body/.test(e.message)));
  handler = () => json(200, minimal(1, A(99)));
  await assert.rejects(sf.sourcifyContract(1, A(54), []), kindIs('http'), 'an answer about another contract is not stored');
  assert.equal(calls.length, 5);
  assert.equal(sf.cachedSourcifyContract(1, A(54)), null);
});

test('404s are cached for BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS, then asked again', async () => {
  handler = () => notFound(1, A(60));
  assert.equal(await sf.sourcifyContract(1, A(60), ['sources']), null);
  assert.equal(await sf.sourcifyContract(1, A(60), ['sources', 'compilation', 'deployment']), null);
  assert.equal(calls.length, 1);
  assert.equal(sf.cachedSourcifyContract(1, A(60)), 'not_found');
  const age = (days: number) => d.prepare('UPDATE sourcify_contracts SET fetched_at = fetched_at - ? WHERE address = ?').run(Math.round(days * 86_400), A(60));
  age(6.5);
  assert.equal(await sf.sourcifyContract(1, A(60), []), null);
  assert.equal(calls.length, 1, 'six and a half days later: still cached');
  age(1);
  assert.equal(sf.cachedSourcifyContract(1, A(60)), null, 'an expired 404 says nothing');
  process.env.BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS = '30';
  assert.equal(sf.cachedSourcifyContract(1, A(60)), 'not_found', 'the TTL is configurable');
  process.env.BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS = '';
  assert.equal(await sf.sourcifyContract(1, A(60), []), null);
  assert.equal(calls.length, 2, 'asked again after the TTL');
  assert.equal(await sf.sourcifyContract(1, A(60), [], { refresh: true }), null);
  assert.equal(calls.length, 3, 'refresh asks again');
});

test('a verified answer is kept for good; a later call fetches only the fields it lacks; refresh asks again and keeps the rest', async () => {
  handler = (c) => {
    const f = (c.url.searchParams.get('fields') ?? '').split(',').filter(Boolean);
    return json(200, {
      ...minimal(1, A(70)),
      ...(f.includes('compilation') ? { compilation: COMP } : {}),
      ...(f.includes('sources') ? { sources: SRC } : {}),
      ...(f.includes('deployment') ? { deployment: DEP } : {}),
      ...(f.includes('proxyResolution') ? { proxyResolution: { isProxy: true, proxyType: 'EIP1967Proxy', implementations: [{ address: MC, name: 'Multicall3' }] } } : {}),
      ...(f.includes('abi') ? { abi: [{ type: 'function', name: 'f' }] } : {}),
    });
  };
  const c1 = await sf.sourcifyContract(1, A(70), ['compilation']);
  assert.deepEqual(c1?.compilation, COMP);
  assert.equal(c1?.sources, undefined, 'only what was asked for');
  const c2 = await sf.sourcifyContract(1, A(70), ['sources', 'compilation', 'deployment']);
  assert.equal(calls[1].url.searchParams.get('fields'), 'sources,deployment', 'only the missing fields');
  assert.deepEqual(c2?.sources, SRC);
  assert.deepEqual(c2?.compilation, COMP);
  assert.deepEqual(c2?.deployment, { transactionHash: DEP.transactionHash, blockNumber: 14353601, transactionIndex: 3, deployer: DEP.deployer.toLowerCase() });

  d.prepare('UPDATE sourcify_contracts SET fetched_at = 0 WHERE address = ?').run(A(70));
  const c3 = await sf.sourcifyContract(1, A(70), ['deployment', 'sources', 'compilation']);
  assert.equal(calls.length, 2, 'positive answers do not expire');
  assert.deepEqual(c3, c2);

  const cached = sf.cachedSourcifyContract(1, A(70));
  assert.ok(cached && cached !== 'not_found');
  assert.deepEqual(cached.fields, ['sources', 'compilation', 'deployment']);
  assert.equal(cached.match, 'exact_match');
  assert.equal(cached.deployment?.blockNumber, 14353601);
  assert.deepEqual(cached.compilation, { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.12+commit.f00d7308', name: 'Token', fullyQualifiedName: 'contracts/Token.sol:Token' }, 'the summary, without settings');

  const p = await sf.sourcifyContract(1, A(70), ['proxyResolution', 'abi']);
  assert.deepEqual(p?.proxyResolution, { isProxy: true, proxyType: 'EIP1967Proxy', implementations: [{ address: MC.toLowerCase(), name: 'Multicall3' }] });
  assert.deepEqual(p?.abi, [{ type: 'function', name: 'f' }]);

  await sf.sourcifyContract(1, A(70), ['compilation'], { refresh: true });
  assert.equal(calls.length, 4);
  assert.equal(calls[3].url.searchParams.get('fields'), 'compilation');
  assert.deepEqual((await sf.sourcifyContract(1, A(70), ['sources', 'abi']))?.sources, SRC, 'refresh kept the fields it did not ask for');
  assert.equal(calls.length, 4);
});

test('two callers asking for one contract at once share one request; source files are stored once, in blobs', async () => {
  handler = async () => {
    await sleep(30);
    return json(200, { ...minimal(1, A(80)), sources: SRC, compilation: COMP });
  };
  const [x, y] = await Promise.all([sf.sourcifyContract(1, A(80), ['sources']), sf.sourcifyContract(1, A(80), ['sources'])]);
  assert.equal(calls.length, 1);
  assert.deepEqual(x, y);

  handler = () => json(200, { ...minimal(1, A(81)), sources: SRC });
  await sf.sourcifyContract(1, A(81), ['sources']);
  const maps = (d.prepare('SELECT sources FROM sourcify_contracts WHERE address IN (?, ?)').all(A(80), A(81)) as { sources: string }[]).map((r) => JSON.parse(r.sources));
  const h = maps[0]['contracts/Token.sol'];
  assert.equal(maps[1]['contracts/Token.sol'], h);
  assert.equal((d.prepare('SELECT COUNT(*) n FROM blobs WHERE hash = ?').get(h) as { n: number }).n, 1);
  // A blob that went away is fetched again rather than answered empty.
  d.prepare('DELETE FROM blobs WHERE hash = ?').run(h);
  await sf.sourcifyContract(1, A(81), ['sources']);
  assert.equal(calls.length, 3);
});

test('the daily cap: background work stops at its 90%, interactive lookups have the rest as their own allowance; counted in the database', async () => {
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '10';
  handler = (c) => notFound(1, c.url.pathname.split('/').pop()!);
  for (let i = 0; i < 9; i++) await sf.sourcifyContract(1, A(100 + i), []);
  await assert.rejects(
    sf.sourcifyContract(1, A(110), []),
    kindIs('cap', (e) => e.status === null && e.retryAfterMs > 0 && /^This install's daily budget of Sourcify lookups for background work is used up \(9 of 10/.test(e.message)),
  );
  assert.equal(calls.length, 9);
  assert.match(sf.sourcifyBlocked('background') ?? '', /used up/);
  assert.equal(sf.sourcifyBlocked('interactive'), null);
  assert.equal(await sf.sourcifyContract(1, A(111), [], { priority: 'interactive' }), null);
  // The install's own budget, not a limit Sourcify set: the message says so.
  await assert.rejects(
    sf.sourcifyContract(1, A(112), [], { priority: 'interactive' }),
    kindIs('cap', (e) => /^This install's daily allowance of interactive Sourcify lookups is used up \(1 today/.test(e.message) && !/Sourcify's daily/.test(e.message)),
  );
  assert.equal(calls.length, 10);
  assert.equal(await sf.sourcifyContract(1, A(100), []), null, 'cached answers cost nothing');
  handler = () => json(200, { results: [] });
  assert.deepEqual(await sf.sourcifyList(1, {}), [], 'listing pages are not lookups');
  assert.deepEqual(sf.sourcifyStatus().today, {
    lookups: 10,
    cap: 10,
    listPages: 1,
    background: 9,
    backgroundCap: 9,
    interactive: 1,
    interactiveCap: 1,
    listCap: 400,
    listBackfill: 0,
    listBackfillCap: 100,
  });
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(JSON.parse((d.prepare('SELECT v FROM kv WHERE k = ?').get(`sourcify:day:${day}`) as { v: string }).v).lookups, 10, 'shared by every process on the database');
});

test('BLAST_SOURCIFY=off: every call fails with kind disabled and sends nothing', async () => {
  process.env.BLAST_SOURCIFY = 'off';
  assert.equal(sf.sourcifyEnabled(), false);
  for (const p of [
    sf.sourcifyContract(1, A(120), []),
    sf.sourcifyAllChains(A(120)),
    sf.sourcifyList(1, {}),
    sf.sourcifyVerifySimilar(1, A(120)),
    sf.sourcifyVerification(UUID),
  ])
    await assert.rejects(p, kindIs('disabled', (e) => e.status === null && /BLAST_SOURCIFY=off/.test(e.message)));
  assert.equal(calls.length, 0);
  const st = sf.sourcifyStatus();
  assert.equal(st.enabled, false);
  assert.match(st.problem ?? '', /BLAST_SOURCIFY=off/);
  assert.equal(sf.cachedSourcifyContract(1, A(120)), null, 'the cache still answers');
});

test('answers over BLAST_SOURCIFY_MAX_BYTES fail with kind too_large, are not retried, and those fields are not asked for again for a day', async () => {
  process.env.BLAST_SOURCIFY_MAX_BYTES = '2048';
  const big = JSON.stringify({ ...minimal(1, A(130)), sources: { 'A.sol': { content: 'x'.repeat(5000) } } });
  handler = () => new Response(big, { status: 200, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(big)) } });
  await assert.rejects(sf.sourcifyContract(1, A(130), ['sources']), kindIs('too_large', (e) => e.status === 200 && /larger than/.test(e.message)));
  assert.equal(calls.length, 1);
  handler = () =>
    new Response(
      new ReadableStream({
        start(ctl) {
          for (let i = 0; i < 5; i++) ctl.enqueue(new TextEncoder().encode('x'.repeat(1000)));
          ctl.close();
        },
      }),
      { status: 200 },
    );
  await assert.rejects(sf.sourcifyContract(1, A(131), ['sources']), kindIs('too_large'), 'no Content-Length: counted while reading');
  assert.equal(calls.length, 2);
  await assert.rejects(sf.sourcifyContract(1, A(131), ['sources', 'compilation']), kindIs('too_large', (e) => /kept for a day/.test(e.message)));
  assert.equal(calls.length, 2, 'not asked again');
  handler = () => json(200, { ...minimal(1, A(131)), compilation: COMP });
  assert.equal((await sf.sourcifyContract(1, A(131), ['compilation']))?.compilation?.name, 'Token', 'other fields still work');
});

test("a caller's AbortSignal stops a call at once; a request that takes too long fails as a network error", async () => {
  const stopped = new AbortController();
  stopped.abort(new Error('stopped before'));
  await assert.rejects(sf.sourcifyContract(1, A(140), [], { signal: stopped.signal }), /stopped before/);
  assert.equal(calls.length, 0);

  const hang = (_c: Call, init: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    });
  handler = hang;
  const ctl = new AbortController();
  const p = sf.sourcifyContract(1, A(141), [], { signal: ctl.signal });
  setTimeout(() => ctl.abort(new Error('user cancelled')), 30);
  const t0 = Date.now();
  await assert.rejects(p, /user cancelled/);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(calls.length, 1, 'an abort is not retried');

  process.env.BLAST_SOURCIFY_TIMEOUT_MS = '60';
  sf.sourcifyTuning.retries = 1;
  await assert.rejects(sf.sourcifyContract(1, A(142), []), kindIs('network', (e) => e.status === null && /did not answer for .* within/.test(e.message)));
  assert.equal(calls.length, 3, 'a timeout is retried like a network error');
  assert.equal(sf.cachedSourcifyContract(1, A(141)), null);
  assert.equal(sf.cachedSourcifyContract(1, A(142)), null, 'nothing cached for calls that got no answer');

  // A caller waiting for another's request to the same contract stops waiting when its own signal aborts.
  process.env.BLAST_SOURCIFY_TIMEOUT_MS = '';
  handler = hang;
  const first = new AbortController();
  const second = new AbortController();
  const p1 = sf.sourcifyContract(1, A(143), [], { signal: first.signal });
  const p2 = sf.sourcifyContract(1, A(143), [], { signal: second.signal });
  second.abort(new Error('second gave up'));
  await assert.rejects(p2, /second gave up/);
  first.abort(new Error('first gave up'));
  await assert.rejects(p1, /first gave up/);
});

test('all chains: every chain the address is verified on, cached about a day; registry chains get their match level cached', async () => {
  handler = () => json(200, { results: [minimal(1, MC), minimal(42161, MC), minimal(59144, MC), minimal(8453, A(1))] });
  const r = await sf.sourcifyAllChains(MC);
  assert.deepEqual(
    r.map((x) => x.chainId),
    [1, 42161, 59144],
    'every chain Sourcify lists (an entry for another address is dropped)',
  );
  assert.deepEqual(await sf.sourcifyAllChains(MC.toLowerCase()), r);
  assert.equal(calls.length, 1, 'cached');
  const c = sf.cachedSourcifyContract(42161, MC);
  assert.ok(c && c !== 'not_found' && c.match === 'exact_match' && c.fields.length === 0);
  assert.equal(sf.cachedSourcifyContract(59144, MC), null, 'chains outside the registry are not cached per contract');
  d.prepare("UPDATE kv SET v = json_set(v, '$.at', 0) WHERE k = ?").run(`sourcify:allchains:${MC.toLowerCase()}`);
  await sf.sourcifyAllChains(MC);
  assert.equal(calls.length, 2, 'asked again after a day');
});

test('similarity verification: 202 gives the job id; 409, 400 and per-contract 429 come back with status and code; one attempt only', async () => {
  handler = () => json(202, { verificationId: UUID.toUpperCase() });
  assert.deepEqual(await sf.sourcifyVerifySimilar(1, A(150)), { verificationId: UUID });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url.pathname, `/server/v2/verify/similarity/1/${A(150)}`);
  assert.equal(calls[0].body, '{}');
  assert.equal(calls[0].headers['content-type'], 'application/json');

  handler = () => notFound(1, A(151));
  await sf.sourcifyContract(1, A(151), []);
  handler = () => json(409, { customCode: 'already_verified', message: 'Contract is already verified', errorId: UUID });
  await assert.rejects(sf.sourcifyVerifySimilar(1, A(151)), kindIs('http', (e) => e.status === 409 && e.code === 'already_verified'));
  assert.equal(sf.cachedSourcifyContract(1, A(151)), null, 'a stale cached 404 is dropped');

  handler = () => json(400, { customCode: 'bytecode_too_short_for_similarity', message: 'only 45 bytes long' });
  await assert.rejects(sf.sourcifyVerifySimilar(1, A(152)), kindIs('bad_request', (e) => e.status === 400 && e.code === 'bytecode_too_short_for_similarity'));
  handler = () => json(429, { customCode: 'similarity_recently_failed', message: 'recently found no match' }, { 'retry-after': '540' });
  await assert.rejects(sf.sourcifyVerifySimilar(1, A(153)), kindIs('rate', (e) => e.status === 429 && e.retryAfterMs === 540_000 && e.code === 'similarity_recently_failed'));
  assert.equal(sf.sourcifyStatus().breaker.open, false, 'a per-contract 429 does not pause other calls');
  handler = () => json(500, { customCode: 'internal_error', message: 'Something went wrong' });
  await assert.rejects(sf.sourcifyVerifySimilar(1, A(154)), kindIs('unavailable', (e) => e.status === 500));
  assert.equal(calls.length, 6, 'never retried');

  handler = () => json(200, { isJobCompleted: true, verificationId: UUID, contract: minimal(1, A(155), 'match', '777') });
  const s = await sf.sourcifyVerification(UUID);
  assert.equal(s.isJobCompleted, true);
  assert.equal(s.contract?.match, 'match');
  assert.equal(calls[6].url.pathname, `/server/v2/verify/${UUID}`);
  const c = sf.cachedSourcifyContract(1, A(155));
  assert.ok(c && c !== 'not_found' && c.match === 'match' && c.matchId === '777', 'the cache learned of the verification');
  handler = () => json(200, { isJobCompleted: true, verificationId: UUID, error: { customCode: 'no_similar_match_found', message: 'none', recompiledRuntimeCode: '0x00' } });
  assert.deepEqual(await sf.sourcifyVerification(UUID), { isJobCompleted: true, error: { customCode: 'no_similar_match_found', message: 'none' } });
  handler = () => json(404, { customCode: 'job_not_found', message: 'not found' });
  await assert.rejects(sf.sourcifyVerification(UUID), kindIs('http', (e) => e.status === 404 && e.code === 'job_not_found'));
  await assert.rejects(sf.sourcifyVerification('not-a-uuid'), kindIs('bad_request'));
  assert.equal(calls.length, 9);
  assert.equal(
    calls.some((c) => /verify\/etherscan/.test(c.url.pathname)),
    false,
  );
});

test('status: what the doctor shows', async () => {
  const st = sf.sourcifyStatus();
  assert.deepEqual(Object.keys(st).sort(), ['baseUrl', 'breaker', 'contactSet', 'enabled', 'lastError', 'problem', 'rps', 'today', 'userAgent'].sort());
  assert.deepEqual(st.breaker, { open: false, until: null, reason: null });
  assert.equal(st.baseUrl, 'https://sourcify.dev/server');
  assert.equal(st.enabled, true);
  assert.equal(st.problem, null);
  assert.equal(st.lastError, null);
  assert.deepEqual(st.today, { lookups: 0, cap: 2000, listPages: 0, background: 0, backgroundCap: 1800, interactive: 0, interactiveCap: 200, listCap: 400, listBackfill: 0, listBackfillCap: 100 });
});

test('cache first: held fields, a cached 404 and a cached all-chains answer come back with no request while Sourcify is off, capped or paused', async () => {
  const PROXY = { isProxy: false, proxyType: null, implementations: [] };
  handler = (c) => {
    if (c.url.pathname.includes('/all-chains/')) return json(200, { results: [minimal(1, A(160)), minimal(137, A(160))] });
    if (c.url.pathname.endsWith(A(160))) return json(200, { ...minimal(1, A(160)), compilation: COMP, deployment: DEP, proxyResolution: PROXY });
    if (c.url.pathname.endsWith(A(164))) return json(503, { message: 'down' });
    return notFound(1, c.url.pathname.split('/').pop()!);
  };
  const t0 = Math.floor(Date.now() / 1000);
  await sf.sourcifyContract(1, A(160), ['compilation', 'deployment', 'proxyResolution']);
  assert.equal(await sf.sourcifyContract(1, A(161), []), null);
  assert.equal(sf.cachedSourcifyAllChains(A(160)), null, 'no all-chains answer cached yet');
  await sf.sourcifyAllChains(A(160));
  assert.equal(calls.length, 3);

  // When Sourcify last answered: a verified answer, or a 404 within its TTL.
  assert.ok((sf.sourcifyCheckedAt(1, A(160)) ?? 0) >= t0);
  assert.ok((sf.sourcifyCheckedAt(1, A(161)) ?? 0) >= t0, 'a cached 404 says when it was checked');
  assert.equal(sf.sourcifyCheckedAt(1, A(162)), null, 'never asked');
  assert.equal(sf.sourcifyCheckedAt(1, '0x1234'), null);
  assert.deepEqual(
    sf.cachedSourcifyAllChains(A(160).replace(/a/g, 'A').replace(/^0X/, '0x'))?.map((x) => x.chainId),
    [1, 137],
    'the cached all-chains answer, by any spelling of the address',
  );
  assert.equal(sf.cachedSourcifyAllChains('0x12'), null);

  const fromCache = async (label: string, requests: number) => {
    const c = await sf.sourcifyContract(1, A(160), ['deployment', 'compilation', 'proxyResolution'], { priority: 'interactive' });
    assert.deepEqual(c?.proxyResolution, PROXY, `${label}: the full held answer`);
    assert.equal(c?.deployment?.blockNumber, 14353601);
    assert.equal(await sf.sourcifyContract(1, A(161), ['compilation']), null, `${label}: the cached 404`);
    assert.equal((await sf.sourcifyAllChains(A(160))).length, 2, `${label}: all-chains from the cache`);
    assert.equal(calls.length, requests, `${label}: no request`);
  };
  process.env.BLAST_SOURCIFY = 'off';
  await fromCache('turned off', 3);
  await assert.rejects(sf.sourcifyContract(1, A(160), ['sources']), kindIs('disabled'), 'a field not held needs a request: refused');
  process.env.BLAST_SOURCIFY = '';

  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '1';
  await fromCache('the cap used up', 3);
  await assert.rejects(sf.sourcifyContract(1, A(163), [], { priority: 'interactive' }), kindIs('cap'));
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '';

  Object.assign(sf.sourcifyTuning, { retries: 0, breakerThreshold: 1 });
  await assert.rejects(sf.sourcifyContract(1, A(164), []), kindIs('unavailable', (e) => e.status === 503));
  assert.equal(sf.sourcifyStatus().breaker.open, true);
  await fromCache('the breaker open', 4);
  await assert.rejects(sf.sourcifyContract(1, A(165), []), kindIs('unavailable', (e) => e.status === null), 'anything needing a request waits for the breaker');
  assert.equal(calls.length, 4);

  // Old answers say nothing: an all-chains answer over a day old, a 404 past its TTL.
  d.prepare("UPDATE kv SET v = json_set(v, '$.at', 0) WHERE k = ?").run(`sourcify:allchains:${A(160)}`);
  assert.equal(sf.cachedSourcifyAllChains(A(160)), null);
  d.prepare('UPDATE sourcify_contracts SET fetched_at = fetched_at - ? WHERE address = ?').run(8 * 86_400, A(161));
  assert.equal(sf.sourcifyCheckedAt(1, A(161)), null);
});

test("sourcifyCheck: the doctor's and the feature's health check, from the client's state alone", async () => {
  const fresh = sf.sourcifyCheck();
  assert.equal(fresh.status, 'warn', fresh.detail);
  assert.match(fresh.detail, /^the User-Agent names no contact \(Sourcify asks API clients for one: set BLAST_SOURCIFY_CONTACT/);
  assert.match(fresh.detail, /https:\/\/sourcify\.dev\/server, 0 of 2,000 lookups today \(UTC\), 0 listing page\(s\), \d+ request\(s\)\/s, User-Agent "blast-radius\//);
  process.env.BLAST_SOURCIFY_CONTACT = 'https://example.org/security';
  const ok = sf.sourcifyCheck();
  assert.equal(ok.status, 'ok', ok.detail);
  assert.match(ok.detail, /User-Agent "blast-radius\/[^ ]+ \(\+https:\/\/example\.org\/security\)"$/);
  assert.deepEqual(
    [ok.data.enabled, ok.data.contactSet, ok.data.cap, ok.data.backgroundCap, ok.data.breakerOpen, ok.data.unsupportedChains],
    [true, true, 2000, 1800, false, []],
  );
  assert.deepEqual(sf.sourcifyCheck(sf.sourcifyStatus()), ok, 'a pure function of the status');

  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '10';
  handler = (c) => notFound(1, c.url.pathname.split('/').pop()!);
  for (let i = 0; i < 9; i++) await sf.sourcifyContract(1, A(170 + i), []);
  const background = sf.sourcifyCheck();
  assert.equal(background.status, 'warn');
  assert.match(background.detail, /^the background part of the daily cap is used up until 00:00 UTC/);
  await sf.sourcifyContract(1, A(180), [], { priority: 'interactive' });
  assert.match(sf.sourcifyCheck().detail, /^the daily lookup cap is used up until 00:00 UTC; .*10 of 10 lookups today/);
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '0';
  assert.match(sf.sourcifyCheck().detail, /^BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY is 0: no contract lookups/);
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '';

  Object.assign(sf.sourcifyTuning, { retries: 0, breakerThreshold: 1 });
  handler = () => json(503, { message: 'down' });
  await assert.rejects(sf.sourcifyContract(1, A(181), []), kindIs('unavailable'));
  const paused = sf.sourcifyCheck();
  assert.deepEqual([paused.status, paused.data.breakerOpen], ['warn', true]);
  assert.match(paused.detail, /^paused after errors \(Sourcify answered HTTP 503 .*Sourcify calls are paused for 60 s/);
  const requests = calls.length;

  process.env.BLAST_SOURCIFY = 'off';
  assert.deepEqual([sf.sourcifyCheck().status, sf.sourcifyCheck().detail], ['skip', 'Sourcify is turned off (BLAST_SOURCIFY=off)']);
  process.env.BLAST_SOURCIFY = '';
  process.env.BLAST_SOURCIFY_URL = 'http://sourcify.example/server';
  const bad = sf.sourcifyCheck();
  assert.equal(bad.status, 'fail', 'a BLAST_SOURCIFY_URL the client refuses is a misconfiguration');
  assert.match(bad.detail, /must be https/);
  assert.equal(calls.length, requests, 'a check never sends a request');
});

/* ------------------------------------------------------------------ review fixes */

test('Retry-After holds back every caller, also those already waiting for their turn at the pacer', async () => {
  sf.sourcifyTuning.maxRps = 5;
  process.env.BLAST_SOURCIFY_RPS = '5';
  let first429 = 0;
  handler = (c) => {
    if (!first429) {
      first429 = Date.now();
      return json(429, { customCode: 'too_many_requests', message: 'slow down' }, { 'retry-after': '1' });
    }
    return notFound(1, c.url.pathname.split('/').pop()!);
  };
  await Promise.all(Array.from({ length: 6 }, (_, i) => sf.sourcifyContract(1, A(0x2000 + i), [])));
  const inWindow = calls.filter((c) => c.at > first429 && c.at < first429 + 990).map((c) => c.at - first429);
  assert.deepEqual(inWindow, [], 'nobody sent inside the Retry-After window');
  assert.equal(calls.length, 7, 'six lookups, the refused one retried once');
});

test('a 5xx or a network failure without Retry-After also makes every caller wait (the backoff), not only the one that got it', async () => {
  sf.sourcifyTuning.maxRps = 5;
  process.env.BLAST_SOURCIFY_RPS = '5';
  Object.assign(sf.sourcifyTuning, { backoffBaseMs: 600, backoffMaxMs: 5_000 });
  let firstFail = 0;
  handler = (c) => {
    if (!firstFail) {
      firstFail = Date.now();
      return json(503, { message: 'busy' });
    }
    return notFound(1, c.url.pathname.split('/').pop()!);
  };
  await Promise.all(Array.from({ length: 3 }, (_, i) => sf.sourcifyContract(1, A(0x2050 + i), [])));
  const next = calls.filter((c) => c.at > firstFail).map((c) => c.at - firstFail);
  assert.ok(next.length && Math.min(...next) >= 590, `the next request left ${Math.min(...next)} ms after the 503`);
});

test('a waiting caller that gives up keeps the contract locked until the first request ends: no duplicate request', async () => {
  let inflight = 0;
  let most = 0;
  handler = async () => {
    inflight++;
    most = Math.max(most, inflight);
    await sleep(120);
    inflight--;
    return json(200, { ...minimal(1, A(0x2100)), compilation: COMP });
  };
  const first = sf.sourcifyContract(1, A(0x2100), ['compilation']);
  await sleep(10);
  const ctl = new AbortController();
  const second = sf.sourcifyContract(1, A(0x2100), ['compilation'], { signal: ctl.signal });
  await sleep(10);
  ctl.abort(new Error('gave up'));
  await assert.rejects(second, /gave up/);
  const third = sf.sourcifyContract(1, A(0x2100), ['compilation']);
  const [a, c] = await Promise.all([first, third]);
  assert.equal(calls.length, 1, 'one request for one contract');
  assert.equal(most, 1);
  assert.deepEqual(a, c);
});

test('a re-verified contract (a new matchId): the fields held for the old verification are asked for again, so the answer has every field asked for', async () => {
  let matchId = '10';
  handler = (c) => {
    const f = (c.url.searchParams.get('fields') ?? '').split(',').filter(Boolean);
    return json(200, {
      ...minimal(1, A(0x2200), 'match', matchId),
      ...(f.includes('abi') ? { abi: [{ type: 'function', name: 'f' }] } : {}),
      ...(f.includes('compilation') ? { compilation: COMP } : {}),
    });
  };
  await sf.sourcifyContract(1, A(0x2200), ['abi']);
  matchId = '11';
  const b = await sf.sourcifyContract(1, A(0x2200), ['abi', 'compilation']);
  assert.deepEqual(
    calls.map((c) => c.url.searchParams.get('fields')),
    ['abi', 'compilation', 'abi'],
    'the abi held for matchId 10 is asked for again',
  );
  assert.deepEqual(b?.abi, [{ type: 'function', name: 'f' }]);
  assert.equal(b?.compilation?.name, 'Token');
  assert.equal(b?.matchId, '11');
  // A listing that reports another verification drops the fields held for the old one.
  sf.primeSourcifyCache([{ chainId: 1, address: A(0x2200), match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: null, matchId: '12' }]);
  const cached = sf.cachedSourcifyContract(1, A(0x2200));
  assert.ok(cached && cached !== 'not_found' && cached.fields.length === 0 && cached.matchId === '12', JSON.stringify(cached));
});

test('a field the answer lacks is held for a day only, then asked again; a column that does not parse is asked again at once', async () => {
  handler = (c) => {
    const f = (c.url.searchParams.get('fields') ?? '').split(',').filter(Boolean);
    return json(200, { ...minimal(1, A(0x2300)), ...(f.includes('sources') ? { sources: SRC } : {}) }); // never a compilation
  };
  const a = await sf.sourcifyContract(1, A(0x2300), ['sources', 'compilation']);
  assert.equal(a?.compilation, undefined);
  assert.deepEqual(a?.sources, SRC);
  await sf.sourcifyContract(1, A(0x2300), ['sources', 'compilation']);
  assert.equal(calls.length, 1, 'within the day: not asked again');
  d.prepare('UPDATE sourcify_contracts SET fetched_at = fetched_at - ? WHERE address = ?').run(86_401, A(0x2300));
  await sf.sourcifyContract(1, A(0x2300), ['sources', 'compilation']);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.searchParams.get('fields'), 'compilation', 'a day later: only the missing field');
  handler = () => json(200, { ...minimal(1, A(0x2300)), compilation: COMP });
  d.prepare('UPDATE sourcify_contracts SET compilation = ? WHERE address = ?').run('{not json', A(0x2300));
  assert.equal((await sf.sourcifyContract(1, A(0x2300), ['compilation']))?.compilation?.name, 'Token');
  assert.equal(calls.length, 3, 'the unreadable column was asked for again');
});

test("Sourcify's proxy-resolution error is unknown, not 'not a proxy': nothing is stored as isProxy false, and it is asked again after a day", async () => {
  handler = () =>
    json(200, { ...minimal(1, A(0x2400)), proxyResolution: { proxyResolutionError: { customCode: 'proxy_resolution_error', message: 'RPC failed', errorId: UUID } } });
  const a = await sf.sourcifyContract(1, A(0x2400), ['proxyResolution']);
  assert.equal(a?.proxyResolution, undefined);
  assert.equal((d.prepare('SELECT proxy FROM sourcify_contracts WHERE address = ?').get(A(0x2400)) as { proxy: string | null }).proxy, null);
  await sf.sourcifyContract(1, A(0x2400), ['proxyResolution']);
  assert.equal(calls.length, 1, 'not asked again the same day');
  d.prepare('UPDATE sourcify_contracts SET fetched_at = fetched_at - ? WHERE address = ?').run(86_401, A(0x2400));
  const NONE = { isProxy: false, proxyType: null, implementations: [] };
  handler = () => json(200, { ...minimal(1, A(0x2400)), proxyResolution: NONE });
  assert.deepEqual((await sf.sourcifyContract(1, A(0x2400), ['proxyResolution']))?.proxyResolution, NONE);
  assert.equal(calls.length, 2);
  handler = () => json(200, { ...minimal(1, A(0x2401)), proxyResolution: { proxyType: 'EIP1967Proxy', implementations: [] } });
  assert.equal((await sf.sourcifyContract(1, A(0x2401), ['proxyResolution']))?.proxyResolution, undefined, 'no isProxy: unknown too');
});

test('the pacer: a caller that gives up frees its turn, and an interactive lookup goes ahead of waiting background ones', async () => {
  sf.sourcifyTuning.maxRps = 5;
  process.env.BLAST_SOURCIFY_RPS = '5';
  handler = (c) => notFound(1, c.url.pathname.split('/').pop()!);
  await sf.sourcifyContract(1, A(0x2500), []);
  const ctl = new AbortController();
  const queued = Array.from({ length: 6 }, (_, i) => sf.sourcifyContract(1, A(0x2501 + i), [], { signal: ctl.signal }).catch(() => 'aborted'));
  ctl.abort();
  assert.deepEqual(await Promise.all(queued), Array(6).fill('aborted'));
  const t0 = Date.now();
  await sf.sourcifyContract(1, A(0x2510), [], { priority: 'interactive' });
  assert.ok(Date.now() - t0 < 450, `waited ${Date.now() - t0} ms behind callers that gave up`);
  const order: string[] = [];
  const bg = Array.from({ length: 4 }, (_, i) => sf.sourcifyContract(1, A(0x2520 + i), []).then(() => void order.push(`bg${i}`)));
  await sleep(10);
  const fg = sf.sourcifyContract(1, A(0x2530), [], { priority: 'interactive' }).then(() => void order.push('interactive'));
  await Promise.all([...bg, fg]);
  assert.ok(order.indexOf('interactive') <= 1, order.join(' '));
  assert.equal(calls.length, 1 + 1 + 4 + 1, 'the callers that gave up sent nothing');
});

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

test('redirects are never followed: a 3xx is an error for lookups, listings and the verify POST, and its target is never reached', async () => {
  // Real local servers: the request goes through the platform's fetch with the client's own options.
  const hits: string[] = [];
  const elsewhere = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"secret": "internal"}');
  });
  const target = `http://127.0.0.1:${await listen(elsewhere)}`;
  const base = http.createServer((req, res) => {
    res.writeHead(req.method === 'POST' ? 307 : 302, { location: `${target}/latest/meta-data${req.url}` });
    res.end();
  });
  process.env.BLAST_SOURCIFY_URL = `http://127.0.0.1:${await listen(base)}`;
  handler = (c, init) => realFetch(c.url, init);
  try {
    await assert.rejects(
      sf.sourcifyContract(1, A(0x2600), ['compilation']),
      kindIs('http', (e) => e.status === 302 && /with a redirect \(HTTP 302\); redirects are not followed/.test(e.message) && !/internal|meta-data/.test(e.message)),
    );
    await assert.rejects(sf.sourcifyVerifySimilar(1, A(0x2601)), kindIs('http', (e) => e.status === 307));
    await assert.rejects(sf.sourcifyList(1, {}), kindIs('http', (e) => e.status === 302));
    assert.deepEqual(hits, [], 'the redirect target was never reached');
    assert.equal(calls.length, 3, 'a redirect is not retried');
    assert.equal(sf.sourcifyStatus().breaker.open, false);
  } finally {
    elsewhere.close();
    base.close();
  }
});

test('a request that never reached Sourcify (the connection failed) is not counted; the breaker names no contract', async () => {
  Object.assign(sf.sourcifyTuning, { retries: 0, breakerThreshold: 2 });
  handler = () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  };
  await assert.rejects(sf.sourcifyContract(1, A(0x2700), []), kindIs('network'));
  await assert.rejects(sf.sourcifyAllChains(A(0x2701)), kindIs('network'));
  const st = sf.sourcifyStatus();
  assert.deepEqual([st.today.lookups, st.today.background], [0, 0], 'nothing reached Sourcify: nothing counted');
  assert.equal(st.breaker.open, true);
  assert.match(st.breaker.reason ?? '', /^Sourcify could not be reached \(ECONNREFUSED\) \(2 failures in a row\): Sourcify calls are paused for 60 s/);
  assert.doesNotMatch(st.breaker.reason ?? '', /0x[0-9a-f]{40}|every chain/, 'the reason names no contract');
  await assert.rejects(sf.sourcifyContract(1, A(0x2702), []), kindIs('unavailable', (e) => e.status === null && !e.message.includes('every chain')));
  sf.resetSourcifyState();
  handler = (c) => notFound(1, c.url.pathname.split('/').pop()!);
  await sf.sourcifyContract(1, A(0x2703), []);
  assert.equal(sf.sourcifyStatus().today.lookups, 1, 'an answer is counted');
});

test('the interactive allowance is its own: spending it leaves background work its part; BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY sets it; a day counted before the split is background work', async () => {
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '10';
  process.env.BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY = '4';
  handler = (c) => notFound(1, c.url.pathname.split('/').pop()!);
  for (let i = 0; i < 4; i++) await sf.sourcifyContract(1, A(0x2900 + i), [], { priority: 'interactive' });
  await assert.rejects(sf.sourcifyContract(1, A(0x2910), [], { priority: 'interactive' }), kindIs('cap', (e) => /interactive Sourcify lookups is used up \(4 today/.test(e.message)));
  assert.equal(sf.sourcifyBlocked('background'), null, 'background work keeps its 6');
  for (let i = 0; i < 6; i++) await sf.sourcifyContract(1, A(0x2920 + i), []);
  await assert.rejects(sf.sourcifyContract(1, A(0x2930), []), kindIs('cap', (e) => /\(6 of 10 today, UTC; 4 are kept for interactive lookups\)/.test(e.message)));
  assert.equal(calls.length, 10);
  process.env.BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY = '';
  const day = new Date().toISOString().slice(0, 10);
  d.prepare('UPDATE kv SET v = ? WHERE k = ?').run(JSON.stringify({ lookups: 9, listPages: 0, verifications: 0 }), `sourcify:day:${day}`);
  assert.match(sf.sourcifyBlocked('background') ?? '', /background work is used up \(9 of 10/, 'a day counted before the split');
  assert.equal(sf.sourcifyBlocked('interactive'), null);
});

test("the listing budget: backfill may use a quarter of the day's pages, newest the rest; a refusal points to the bulk dataset and sends nothing", async () => {
  process.env.BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY = '8';
  handler = () => json(200, { results: [] });
  await sf.sourcifyList(1, { purpose: 'backfill' });
  await sf.sourcifyList(1, { purpose: 'backfill' });
  await assert.rejects(
    sf.sourcifyList(1, { purpose: 'backfill' }),
    kindIs('cap', (e) => /listing pages for backfill is used up \(2 of 8 today/.test(e.message) && /Parquet export or BigQuery dataset/.test(e.message)),
  );
  assert.match(sf.sourcifyListBlocked('backfill') ?? '', /backfill/);
  assert.equal(sf.sourcifyListBlocked('newest'), null);
  for (let i = 0; i < 6; i++) await sf.sourcifyList(1, {});
  await assert.rejects(sf.sourcifyList(1, {}), kindIs('cap', (e) => /listing pages is used up \(8 today/.test(e.message)));
  assert.equal(calls.length, 8, 'refused pages are never sent');
  assert.deepEqual([sf.sourcifyStatus().today.listPages, sf.sourcifyStatus().today.listBackfill], [8, 2]);
  assert.match(sf.sourcifyCheck().detail, /the daily listing budget is used up/);
  assert.equal(sf.sourcifyBlocked('background'), null, 'lookups are a budget of their own');
});

test('a listing page is checked, not trusted: at most limit entries, matchIds below the cursor and in order, an address once; the raw count and the cursor come back', async () => {
  const e = (id: string, n: number) => minimal(1, A(n), 'exact_match', id);
  handler = () =>
    json(200, {
      results: [e('99', 1), e('120', 2), e('98', 3), e('98', 4), { matchId: '97', address: 'not-an-address' }, e('96', 1), e('95', 5), e('94', 6)],
    });
  const p = await sf.sourcifyListPage(1, { afterMatchId: '100', limit: 7 });
  assert.deepEqual(
    p.results.map((r) => [r.matchId, r.address]),
    [
      ['99', A(1)],
      ['98', A(3)],
      ['95', A(5)],
    ],
  );
  assert.deepEqual([p.raw, p.lastMatchId, p.dropped], [7, '95', 5]);
  handler = () => json(200, { results: [e('50', 7), { matchId: '49', address: 'not-an-address' }] });
  const q = await sf.sourcifyListPage(1, {});
  assert.deepEqual([q.results.length, q.raw, q.lastMatchId], [1, 2, '49'], 'a left-out entry still moves the cursor on');
  handler = () => json(200, { results: [{ address: A(8) }, { matchId: 'x', address: A(9) }] });
  const r = await sf.sourcifyListPage(1, {});
  assert.deepEqual([r.results.length, r.raw, r.lastMatchId], [0, 2, null], 'no usable matchId: nothing to continue from');
});

test('all chains: a registry chain the answer does not list is recorded as not verified there, so the per-chain lookup that follows costs no request', async () => {
  handler = (c) => (c.url.pathname.includes('/all-chains/') ? json(200, { results: [minimal(1, A(0x2800)), minimal(59144, A(0x2800))] }) : json(200, minimal(1, A(0x2800))));
  sf.primeSourcifyCache([{ chainId: 8453, address: A(0x2800), match: 'match', creationMatch: null, runtimeMatch: 'match', verifiedAt: null, matchId: '5' }]);
  await sf.sourcifyAllChains(A(0x2800));
  for (const id of [10, 137, 42161]) assert.equal(sf.cachedSourcifyContract(id, A(0x2800)), 'not_found', String(id));
  assert.equal(await sf.sourcifyContract(137, A(0x2800), ['compilation']), null);
  assert.equal(calls.length, 1, 'the per-chain lookup came from the cache');
  const base = sf.cachedSourcifyContract(8453, A(0x2800));
  assert.ok(base && base !== 'not_found' && base.match === 'match', 'a verified row is left alone');
  handler = () => notFound(1, A(0x2801));
  await sf.sourcifyAllChains(A(0x2801));
  for (const id of [1, 10, 137, 8453, 42161]) assert.equal(sf.cachedSourcifyContract(id, A(0x2801)), 'not_found', `verified nowhere: not on ${id}`);
});

test('the pacer runs on the monotonic clock: a wall clock set back (or frozen) does not stall calls', async () => {
  sf.sourcifyTuning.maxRps = 5;
  process.env.BLAST_SOURCIFY_RPS = '5';
  handler = (c) => notFound(1, c.url.pathname.split('/').pop()!);
  await sf.sourcifyContract(1, A(0x2a00), []);
  const realNow = Date.now;
  const frozen = realNow() - 3_600_000;
  Date.now = () => frozen; // set back an hour, and stopped there
  try {
    const t0 = performance.now();
    for (let i = 1; i <= 3; i++) await sf.sourcifyContract(1, A(0x2a00 + i), []);
    const took = performance.now() - t0;
    assert.ok(took < 1500, `three calls at 5/s took ${Math.round(took)} ms`);
  } finally {
    Date.now = realNow;
  }
  assert.equal(calls.length, 4);
});
