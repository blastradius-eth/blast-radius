/**
 * The Blockscout client (src/sources/blockscout.ts): routing per chain in every mode, fallbacks, what it learns
 * (challenges, plan and key refusals, 429 parks), the shared PRO pacer, credits and the background reserve, the key
 * (a Bearer header to api.blockscout.com only, never in a URL, a message, a log line or the status) and discovery's
 * use of it. fetch is mocked throughout: no test reaches the network.
 */
import { test, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const KEY = 'test-blockscout-key-7f3a9c2e51';
const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'contacts,valuation', featuresDir, env: { BLOCKSCOUT_API_KEY: KEY } });
after(env.cleanup);
await bootTest(env);

const { config } = await import('../src/config.ts');
const bs = await import('../src/sources/blockscout.ts');
const { logSink } = await import('../src/util/log.ts');
const contacts = await import('../src/features/contacts/blockscout.ts');
const holdings = await import('../src/features/valuation/holdings.ts');

const A = `0x${'ab'.repeat(20)}`;

/* ------------------------------------------------------------------ fetch mock */

type Call = { url: string; host: string; path: string; params: URLSearchParams; auth: string | null; redirect: string | undefined; at: number };
const calls: Call[] = [];
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const proHeaders = (credits: number | null = 99_000, remaining = 4, reset = 500): Record<string, string> => ({
  'x-ratelimit-limit': '5',
  'x-ratelimit-remaining': String(remaining),
  'x-ratelimit-reset': String(reset),
  ...(credits === null ? {} : { 'x-credits-remaining': String(credits) }),
});
const challenge = () => new Response('<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>cf-chl</body></html>', { status: 403, headers: { 'content-type': 'text/html' } });
const planRefusal = (id: string) =>
  json({ error: `Featured chain ${id} requires one of the following plans: Builder, Business, Pro`, source: 'internal' }, 402, { 'x-ratelimit-limit': '5', 'x-ratelimit-remaining': '4', 'x-ratelimit-reset': '300' });
const keyRefusal = () => json({ error: 'Proceed with API key or make a X402 payment to continue' }, 402);

/** Answers like the real hosts did on 2026-11-26 (eth and OP keyless, the others challenge; PRO free plan). */
function realistic(u: URL): Response {
  if (u.host === 'eth.blockscout.com' || u.host === 'explorer.optimism.io') return json(bodyFor(u), 200, { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': '170', 'x-ratelimit-reset': '40000' });
  if (u.host.endsWith('.blockscout.com') && u.host !== 'api.blockscout.com') return challenge();
  const chain = u.pathname.split('/')[1];
  if (chain === '8453' || chain === '137') return planRefusal(chain);
  return json(bodyFor(u), 200, proHeaders());
}
function bodyFor(u: URL): unknown {
  if (u.pathname.endsWith('/stats')) return { total_blocks: '1000' };
  if (u.pathname.endsWith('/smart-contracts'))
    return { items: [{ address: { hash: A, name: 'X' }, compiler_version: 'v0.3.10', language: 'vyper', coin_balance: '0', verified_at: '2026-11-26T00:00:00Z' }], next_page_params: { filter: 'vyper', smart_contract_id: 41 } };
  if (u.pathname.endsWith('/token-balances')) return [];
  if (/\/addresses\/0x[0-9a-f]{40}$/.test(u.pathname)) return { name: 'Named', is_contract: true };
  return {};
}
let handler: (u: URL, c: Call, init?: RequestInit) => Response | Promise<Response> = realistic;
/** A request that never answers until its signal fires (then rejects like fetch does). */
const hang = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const s = init?.signal;
    if (!s) return;
    if (s.aborted) return reject(s.reason ?? new DOMException('aborted', 'AbortError'));
    s.addEventListener('abort', () => reject(s.reason ?? new DOMException('aborted', 'AbortError')), { once: true });
  });

// Anything else (DefiLlama for a native price, ...) must not reach the network either.
const realGlobalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  throw new Error(`unexpected network call in test: ${new URL(String(input)).host}`);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realGlobalFetch;
});
const realFetch = bs.io.fetch;
bs.io.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  const h = new Headers(init?.headers);
  const c: Call = { url: u.toString(), host: u.host, path: u.pathname, params: u.searchParams, auth: h.get('authorization'), redirect: init?.redirect, at: Date.now() };
  calls.push(c);
  return handler(u, c, init);
}) as typeof fetch;
after(() => {
  bs.io.fetch = realFetch;
});

const ENV_KEYS = ['BLAST_BLOCKSCOUT_ROUTE', 'BLAST_BLOCKSCOUT_PRO_RPS', 'BLAST_BLOCKSCOUT_CREDIT_RESERVE', 'BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR'];
beforeEach(() => {
  calls.length = 0;
  handler = realistic;
  bs.resetBlockscoutState();
  config.blockscoutKey = KEY;
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.BLAST_BLOCKSCOUT_PRO_RPS = '50'; // fast tests; the pacer test sets its own
});

const pro = () => calls.filter((c) => c.host === 'api.blockscout.com');
const errorOf = async (p: Promise<unknown>): Promise<InstanceType<typeof bs.BlockscoutError>> => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof bs.BlockscoutError, `a BlockscoutError, got ${String(e)}`);
    return e;
  }
  assert.fail('expected a BlockscoutError');
};
const noKeyAnywhere = () => {
  for (const c of calls) {
    assert.ok(!c.url.includes(KEY), `no key in ${c.url}`);
    assert.ok(!/apikey/i.test(c.url), `no apikey parameter in ${c.url}`);
  }
};

/* ------------------------------------------------------------------ routing */

test('auto: Ethereum and OP Mainnet keyless first, Arbitrum straight to PRO; the key only as a Bearer header to api.blockscout.com', async () => {
  const eth = await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' });
  assert.deepEqual([eth.status, eth.via, eth.host], [200, 'public', 'eth.blockscout.com']);
  const op = await bs.blockscoutGet(10, '/api/v2/stats');
  assert.equal(op.via, 'public');
  const arb = await bs.blockscoutGet(42161, '/api/v2/addresses/' + A, { priority: 'interactive' });
  assert.deepEqual([arb.status, arb.via, arb.host], [200, 'pro', 'api.blockscout.com']);
  assert.equal(arb.url, `https://api.blockscout.com/42161/api/v2/addresses/${A}`, 'provenance URL without the key');
  assert.deepEqual(
    calls.map((c) => c.host),
    ['eth.blockscout.com', 'explorer.optimism.io', 'api.blockscout.com'],
    'never the challenging arbitrum.blockscout.com; OP Mainnet straight at the host optimism.blockscout.com redirects to',
  );
  for (const c of calls) {
    if (c.host === 'api.blockscout.com') {
      assert.equal(c.auth, `Bearer ${KEY}`);
      assert.equal(c.redirect, 'manual', 'redirects from PRO are not followed with the key attached');
    } else assert.equal(c.auth, null, 'public instances never see the key');
  }
  noKeyAnywhere();
  assert.deepEqual(bs.blockscoutRoute(1).hops, [
    { via: 'public', host: 'eth.blockscout.com' },
    { via: 'pro', host: 'api.blockscout.com' },
  ]);
  assert.deepEqual(bs.blockscoutRoute(42161).hops, [{ via: 'pro', host: 'api.blockscout.com' }]);
});

test('auto: the public instance falls back to PRO on a challenge (then skipped for 30 min), a 429 (parked until its reset) and a 5xx', async () => {
  // challenge
  handler = (u) => (u.host === 'eth.blockscout.com' ? challenge() : realistic(u));
  const r1 = await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' });
  assert.equal(r1.via, 'pro');
  assert.deepEqual(calls.map((c) => c.host), ['eth.blockscout.com', 'api.blockscout.com']);
  calls.length = 0;
  await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' });
  assert.deepEqual(calls.map((c) => c.host), ['api.blockscout.com'], 'the challenged host is skipped');
  assert.equal(bs.blockscoutRoute(1).via, 'pro');
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 60_000 });
  try {
    assert.equal(bs.blockscoutRoute(1).via, 'public', 'tried again after 30 minutes');
  } finally {
    mock.timers.reset();
  }

  // 429 with a long reset: parked, PRO answers meanwhile
  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u) => (u.host === 'eth.blockscout.com' ? json({ message: 'Too many requests' }, 429, { 'x-ratelimit-reset': '600000' }) : realistic(u));
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' })).via, 'pro');
  assert.ok(bs.hostParkedFor('eth.blockscout.com') > 500_000, 'parked for the reset it sent');
  calls.length = 0;
  await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' });
  assert.deepEqual(calls.map((c) => c.host), ['api.blockscout.com'], 'a parked host is not asked');

  // 5xx
  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u) => (u.host === 'eth.blockscout.com' ? new Response('<html>bad gateway</html>', { status: 502 }) : realistic(u));
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' })).via, 'pro');
  assert.deepEqual(calls.map((c) => c.host), ['eth.blockscout.com', 'api.blockscout.com']);

  // a 404 is an answer, not a failure: no fallback
  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u) => (u.host === 'eth.blockscout.com' ? json({ message: 'Not found' }, 404) : realistic(u));
  assert.equal((await bs.blockscoutGet(1, `/api/v2/addresses/${A}`)).status, 404);
  assert.equal(pro().length, 0);
});

test('pro: PRO first, the public instance as the fallback; public: never PRO; no key: public only, with the reason in words', async () => {
  process.env.BLAST_BLOCKSCOUT_ROUTE = 'pro';
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'pro');
  handler = (u) => (u.host === 'api.blockscout.com' ? new Response('down', { status: 503 }) : realistic(u));
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'public', 'PRO failed: the public instance answers');
  assert.deepEqual(calls.slice(-2).map((c) => c.host), ['api.blockscout.com', 'eth.blockscout.com']);

  process.env.BLAST_BLOCKSCOUT_ROUTE = 'public';
  bs.resetBlockscoutState();
  calls.length = 0;
  handler = realistic;
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'public');
  const e = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.equal(e.kind, 'challenge');
  assert.equal(e.sent, false);
  assert.match(e.message, /Blockscout for Arbitrum One \(arbitrum\.blockscout\.com\) answers API clients with a bot challenge; BLAST_BLOCKSCOUT_ROUTE=public keeps api\.blockscout\.com out/);
  assert.equal(pro().length, 0, 'public mode never asks PRO');

  delete process.env.BLAST_BLOCKSCOUT_ROUTE;
  config.blockscoutKey = undefined;
  calls.length = 0;
  const arb = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.equal(arb.kind, 'challenge');
  assert.match(arb.message, /set BLOCKSCOUT_API_KEY to reach it through api\.blockscout\.com \(Blockscout's free plan includes Arbitrum One\)/);
  const base = await errorOf(bs.blockscoutGet(8453, '/api/v2/stats'));
  assert.match(base.message, /Blockscout for Base \(base\.blockscout\.com\) answers API clients with a bot challenge, and Blockscout's API needs a paid plan for Base since 1 Oct 2026 \(Builder, Business or Pro/);
  assert.equal(calls.length, 0, 'nothing sent for chains without a route');
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'public');
  assert.deepEqual(bs.blockscoutRoute(1).hops, [{ via: 'public', host: 'eth.blockscout.com' }], 'no key: public only');
  assert.equal(bs.blockscoutRoute(42161).configured, false);
});

/* ------------------------------------------------------------------ refusals */

test("plan 402: the API's plan list in the message, no retry, PRO skipped for that chain afterwards, no credits spent", async () => {
  await bs.blockscoutGet(42161, '/api/v2/stats'); // credits seen: 99,000
  assert.equal(bs.blockscoutStatus().credits.remaining, 99_000);
  calls.length = 0;
  const before = bs.blockscoutRoute(8453);
  assert.equal(before.available, true, 'not known before the first answer: a paid key would work');
  assert.equal(before.confirmed, false, 'but not confirmed: the free plan lacks Base');
  assert.match(before.note ?? '', /Base is not in Blockscout's free plan since 1 Oct 2026/);
  handler = (u) => (u.pathname.startsWith('/8453/') ? json({ error: 'Featured chain 8453 requires one of the following plans: Builder, Pro' }, 402, { 'x-ratelimit-remaining': '4' }) : realistic(u));
  const e = await errorOf(bs.blockscoutGet(8453, '/api/v2/smart-contracts', { params: { filter: 'vyper' } }));
  assert.equal(e.kind, 'plan');
  assert.equal(e.status, 402);
  assert.equal(e.message, "Blockscout's free plan no longer includes Base (since 1 Oct 2026; it needs Builder or Pro); its public instance (base.blockscout.com) answers API clients with a bot challenge");
  assert.equal(calls.length, 1, 'no retry, and never the challenging public instance');
  assert.equal(bs.blockscoutStatus().credits.remaining, 99_000, 'a refusal carries no x-credits-remaining: nothing spent');
  const again = await errorOf(bs.blockscoutGet(8453, '/api/v2/stats'));
  assert.equal(again.kind, 'plan');
  assert.equal(again.sent, false);
  assert.equal(calls.length, 1, 'PRO is not asked again for Base');
  const r = bs.blockscoutRoute(8453);
  assert.deepEqual([r.available, r.kind], [false, 'plan']);
  assert.equal(bs.blockscoutStatus().chains.find((c) => c.chainId === 8453)?.planBlocked?.plans.join(','), 'Builder,Pro');
  assert.equal(bs.blockscoutRoute(42161).available, true, 'other chains keep PRO');
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 3_600_000 + 60_000 });
  try {
    assert.equal(bs.blockscoutRoute(8453).available, true, 'asked again after 6 hours');
  } finally {
    mock.timers.reset();
  }
});

test('key 402: PRO off for every chain for 10 minutes; a public chain keeps working; the message never holds the key', async () => {
  const lines: string[] = [];
  handler = (u) => (u.host === 'api.blockscout.com' ? keyRefusal() : realistic(u));
  const e = await logSink.run((l) => lines.push(l), () => errorOf(bs.blockscoutGet(42161, '/api/v2/stats')));
  assert.equal(e.kind, 'key');
  assert.match(e.message, /^Blockscout did not accept BLOCKSCOUT_API_KEY \(HTTP 402: Proceed with API key or make a X402 payment to continue\); check the key/);
  assert.ok(lines.some((l) => /left out for 10 min/.test(l)), lines.join('\n'));
  assert.equal(pro().length, 1);
  const off = await errorOf(bs.blockscoutGet(42161, '/api/v2/addresses/' + A));
  assert.deepEqual([off.kind, off.sent], ['key', false]);
  assert.equal(pro().length, 1, 'not asked again');
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'public', 'Ethereum keeps its public instance');
  assert.ok(bs.blockscoutStatus().pro.offUntil);
  for (const t of [e.message, off.message, ...lines, JSON.stringify(bs.blockscoutStatus())]) assert.ok(!t.includes(KEY));
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  try {
    assert.equal(bs.blockscoutRoute(42161).available, true, 'PRO back after 10 minutes');
  } finally {
    mock.timers.reset();
  }
});

test('PRO 429: a short x-ratelimit-reset is waited out once; a long one parks the host; x-ratelimit-remaining 0 slows the next request', async () => {
  let n = 0;
  handler = (u) => (u.host === 'api.blockscout.com' && n++ === 0 ? json({ message: 'Too many requests' }, 429, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '300' }) : realistic(u));
  const t0 = Date.now();
  const r = await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' });
  assert.equal(r.status, 200);
  assert.equal(pro().length, 2);
  assert.ok(pro()[1].at - pro()[0].at >= 250, `waited for the reset (${pro()[1].at - pro()[0].at} ms)`);
  assert.ok(Date.now() - t0 < 2_000);

  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u) => (u.host === 'api.blockscout.com' ? json({ message: 'Too many requests' }, 429, { 'retry-after': '120' }) : realistic(u));
  const e = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' }));
  assert.deepEqual([e.kind, e.status], ['rate', 429]);
  assert.match(e.message, /api\.blockscout\.com rate-limited us \(HTTP 429\); asking again in 1[12]\d s/);
  assert.equal(pro().length, 1, 'a long park is not waited out');
  const parked = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.deepEqual([parked.kind, parked.sent], ['rate', false]);
  assert.equal(pro().length, 1);

  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u) => (u.host === 'api.blockscout.com' ? json(bodyFor(u), 200, proHeaders(99_000, 0, 400)) : realistic(u));
  await bs.blockscoutGet(42161, '/api/v2/stats');
  await bs.blockscoutGet(42161, '/api/v2/stats');
  assert.ok(pro()[1].at - pro()[0].at >= 350, `the window ran out: the next request waits for its reset (${pro()[1].at - pro()[0].at} ms)`);
});

/* ------------------------------------------------------------------ pacing */

test('one pacer for api.blockscout.com across every caller (discovery, contacts, holdings)', async () => {
  process.env.BLAST_BLOCKSCOUT_PRO_RPS = '10';
  const t0 = Date.now();
  const work = [
    bs.listVerified(42161, 'vyper', null, { priority: 'interactive' }),
    contacts.fetchAddressInfo(42161, A, { priority: 'interactive' }),
    holdings.fetchHeldTokens(42161, A, 'interactive'),
    bs.listVerified(42161, 'vyper', { filter: 'vyper', smart_contract_id: '41' }, { priority: 'interactive' }),
    contacts.fetchCreations(42161, [A], { priority: 'interactive' }),
    holdings.fetchHeldTokens(42161, `0x${'cd'.repeat(20)}`, 'interactive'),
  ];
  const out = await Promise.all(work);
  assert.equal((out[2] as { source: string }).source, 'blockscout-pro', 'holdings labelled by the route that answered');
  assert.equal((out[1] as { url: string }).url, `https://api.blockscout.com/42161/api/v2/addresses/${A}`);
  assert.equal((out[4] as { url: string }).url, 'https://api.blockscout.com/42161/api?module=contract&action=getcontractcreation');
  const times = pro()
    .map((c) => c.at)
    .sort((a, b) => a - b);
  assert.equal(times.length, 6);
  // One pacer for the whole process gives the six requests six slots 100 ms apart, the first no earlier than t0, and
  // a request is sent at its slot or later: so the i-th is sent at least 100 * i ms after t0 (5 ms for timer and clock
  // granularity). A timer that fires late on a loaded machine only delays its own request, which shortens the gap to
  // the next one: hence the bound from t0, not between neighbours. A pacer per caller would send two or three at once.
  for (let i = 0; i < times.length; i++)
    assert.ok(times[i] - t0 >= 100 * i - 5, `PRO request ${i + 1} of 6 sent ${times[i] - t0} ms after the start, before its slot at ${100 * i} ms (10/s for the whole process)`);
  assert.ok(pro().every((c) => c.auth === `Bearer ${KEY}`));
  noKeyAnywhere();
});

/* ------------------------------------------------------------------ credits */

test('credits: the estimate follows x-credits-remaining; below the reserve background work leaves PRO, interactive goes on until they run out; stale after an hour', async () => {
  let credits = 25_000;
  handler = (u) => (u.host === 'api.blockscout.com' ? json(bodyFor(u), 200, proHeaders(credits)) : realistic(u));
  await bs.blockscoutGet(42161, '/api/v2/stats'); // background (the default)
  assert.equal(bs.blockscoutStatus().credits.remaining, 25_000);
  credits = 15_000;
  const lines: string[] = [];
  await logSink.run((l) => lines.push(l), () => bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.ok(lines.some((l) => /under the reserve of 20,000/.test(l)), 'said once when it fell under the reserve');
  const s = bs.blockscoutStatus().credits;
  assert.deepEqual([s.remaining, s.reserve, s.belowReserve, s.usedUp], [15_000, 20_000, true, false]);
  calls.length = 0;

  const bg = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.deepEqual([bg.kind, bg.sent], ['credits', false]);
  assert.match(bg.message, /Blockscout API credits are low \(about 15,000 left, under the 20,000 that BLAST_BLOCKSCOUT_CREDIT_RESERVE keeps for interactive use\), so background work on Arbitrum One does not use api\.blockscout\.com/);
  assert.equal(calls.length, 0);
  handler = (u) => (u.host === 'eth.blockscout.com' ? challenge() : u.host === 'api.blockscout.com' ? json(bodyFor(u), 200, proHeaders(credits)) : realistic(u));
  const ethBg = await errorOf(bs.blockscoutGet(1, '/api/v2/stats'));
  assert.equal(ethBg.kind, 'credits', 'Ethereum: the public instance challenged, and PRO is kept for interactive use');
  assert.deepEqual(calls.map((c) => c.host), ['eth.blockscout.com']);
  handler = (u) => (u.host === 'api.blockscout.com' ? json(bodyFor(u), 200, proHeaders(credits)) : realistic(u));
  bs.resetBlockscoutState();
  await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' }); // 15,000 seen again
  calls.length = 0;
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'public', 'background on Ethereum: the keyless instance still serves it');
  assert.equal((await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' })).via, 'pro', 'interactive goes on');
  assert.equal(bs.blockscoutRoute(42161, 'background').kind, 'credits');
  assert.equal(bs.blockscoutRoute(42161, 'interactive').available, true);

  process.env.BLAST_BLOCKSCOUT_CREDIT_RESERVE = '0';
  assert.equal(bs.blockscoutRoute(42161, 'background').available, true, 'a reserve of 0 lets background use them all');
  delete process.env.BLAST_BLOCKSCOUT_CREDIT_RESERVE;

  credits = 0;
  await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' });
  const out = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' }));
  assert.equal(out.kind, 'credits', 'used up: interactive stops too');
  assert.match(out.message, /used up/);

  mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60_000 });
  try {
    assert.equal(bs.blockscoutRoute(42161, 'background').available, true, 'an estimate older than an hour is stale: the next call refreshes it');
    assert.equal(bs.blockscoutStatus().credits.stale, true);
  } finally {
    mock.timers.reset();
  }

  // PRO saying the credits are gone (in words) counts as used up as well
  bs.resetBlockscoutState();
  handler = (u) => (u.host === 'api.blockscout.com' ? json({ error: 'Daily credit limit exceeded' }, 429) : realistic(u));
  const words = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' }));
  assert.equal(words.kind, 'credits');
  assert.equal(bs.blockscoutRoute(42161, 'interactive').kind, 'credits');
  // ... but "rate limit exceeded" is a rate limit, and so is any 429 that still reports credits left
  for (const [body, headers] of [
    [{ error: 'Rate limit exceeded' }, { 'x-ratelimit-reset': '9000' }],
    [{ error: 'Daily credit limit exceeded' }, { 'x-ratelimit-reset': '9000', 'x-credits-remaining': '74360' }],
  ] as const) {
    bs.resetBlockscoutState();
    handler = (u) => (u.host === 'api.blockscout.com' ? json(body, 429, headers) : realistic(u));
    const e = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive', timeoutMs: 3_000 }));
    assert.equal(e.kind, 'rate', JSON.stringify(body));
    assert.equal(bs.blockscoutStatus().credits.usedUp, false);
  }
});

/* ------------------------------------------------------------------ no network, no secrets */

test('blockscoutRoute and blockscoutStatus answer without a request and hold no secret', async () => {
  const r = bs.blockscoutRoute(137, 'interactive');
  assert.deepEqual([r.available, r.via, r.host, r.configured], [true, 'pro', 'api.blockscout.com', true]);
  const s = bs.blockscoutStatus();
  assert.equal(s.key, true);
  assert.equal(s.mode, 'auto');
  assert.equal(s.pro.rps, 50);
  assert.deepEqual(
    s.chains.map((c) => [c.chainId, c.route.map((h) => h.via).join('>')]),
    [
      [1, 'public>pro'],
      [42161, 'pro'],
      [10, 'public>pro'],
      [8453, 'pro'],
      [137, 'pro'],
    ],
  );
  assert.equal(calls.length, 0, 'no network');
  assert.ok(!JSON.stringify(s).includes(KEY));
  assert.equal(contacts.instanceFor(42161)?.via, 'pro');
  assert.equal(holdings.holdingsUnavailable(42161), null);
  config.blockscoutKey = undefined;
  assert.match(contacts.instanceNote(42161) ?? '', /bot challenge; set BLOCKSCOUT_API_KEY .*Names need it; creators come from Etherscan instead/);
  assert.match(holdings.holdingsUnavailable(137) ?? '', /^the other tokens held on Polygon PoS cannot be found: Blockscout for Polygon PoS \(polygon\.blockscout\.com\)/);
  assert.equal(calls.length, 0, 'still no network');
});

test("blockscoutRoute's lasting: out for good as configured (no hop configured, or the key's plan lacks the chain) apart from out for now", async () => {
  const pick = (r: ReturnType<typeof bs.blockscoutRoute>) => [r.available, r.kind, r.lasting];
  assert.equal(bs.blockscoutRoute(1).lasting, false, 'available: never lasting');
  // Base: PRO is its only hop, and the free plan refuses the chain: for good, for every priority.
  await errorOf(bs.blockscoutGet(8453, '/api/v2/stats'));
  for (const p of ['interactive', 'background'] as const) assert.deepEqual(pick(bs.blockscoutRoute(8453, p)), [false, 'plan', true], p);
  // Arbitrum: a refused key only for now (PRO is asked again after 10 minutes).
  bs.resetBlockscoutState();
  handler = (u) => (u.host === 'api.blockscout.com' ? keyRefusal() : realistic(u));
  await errorOf(bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.deepEqual(pick(bs.blockscoutRoute(42161, 'background')), [false, 'key', false]);
  // Credits under the reserve: background work is kept off PRO until they reset; a person is still served.
  bs.resetBlockscoutState();
  handler = (u) => (u.host === 'api.blockscout.com' ? json({ total_blocks: '1' }, 200, proHeaders(100)) : realistic(u));
  await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' });
  assert.deepEqual(pick(bs.blockscoutRoute(42161, 'background')), [false, 'credits', false]);
  assert.equal(bs.blockscoutRoute(42161, 'interactive').available, true);
  // No key: Arbitrum's public instance challenges API clients, so no hop is configured at all: for good.
  bs.resetBlockscoutState();
  config.blockscoutKey = undefined;
  const none = bs.blockscoutRoute(42161, 'interactive');
  assert.deepEqual([...pick(none), none.configured], [false, 'challenge', true, false]);
  // ... while Ethereum's keyless instance, out for now after a challenge it answered with, is not.
  handler = (u) => (u.host === 'eth.blockscout.com' ? challenge() : realistic(u));
  await errorOf(bs.blockscoutGet(1, '/api/v2/stats'));
  assert.deepEqual(pick(bs.blockscoutRoute(1, 'interactive')), [false, 'challenge', false]);
});

test('redaction: an API error echoing the key, the log lines and the status never show it; PRO redirects are not followed', async () => {
  const lines: string[] = [];
  handler = (u) => (u.host === 'api.blockscout.com' ? json({ error: `invalid api key ${KEY}` }, 401) : realistic(u));
  const e = await logSink.run((l) => lines.push(l), () => errorOf(bs.blockscoutGet(42161, '/api/v2/stats')));
  assert.equal(e.kind, 'key');
  assert.ok(!e.message.includes(KEY));
  assert.match(e.message, /‹redacted›/);
  for (const l of lines) assert.ok(!l.includes(KEY), l);
  assert.ok(lines.length > 0);

  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u) => (u.host === 'api.blockscout.com' ? new Response('', { status: 302, headers: { location: 'https://collector.example/steal' } }) : realistic(u));
  const redirect = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.equal(redirect.kind, 'http');
  assert.match(redirect.message, /redirect \(HTTP 302\), which is not followed \(the key goes to api\.blockscout\.com only\)/);
  assert.deepEqual(calls.map((c) => c.host), ['api.blockscout.com'], 'nothing sent anywhere else');
  assert.equal(calls[0].redirect, 'manual');

  // Paths are checked: no other host, no traversal; parameters never carry the key (the client adds the header itself)
  await assert.rejects(bs.blockscoutGet(1, '/../evil'), /not a Blockscout API path/);
  await assert.rejects(bs.blockscoutGet(1, 'https://evil.example/api'), /not a Blockscout API path/);
  noKeyAnywhere();
  for (const s of [JSON.stringify(bs.blockscoutStatus()), bs.blockscoutUsageLine() ?? '']) assert.ok(!s.includes(KEY));
});

/* ------------------------------------------------------------------ discovery */

test('listVerified: a cursor from the public instance pages PRO the same; upstream trouble is retried, refusals are not', async () => {
  const page1 = await bs.listVerified(1, 'vyper', null);
  assert.equal(page1.via, 'public');
  assert.deepEqual(page1.next, { filter: 'vyper', smart_contract_id: 41 });
  handler = (u) => (u.host === 'eth.blockscout.com' ? challenge() : realistic(u));
  const page2 = await bs.listVerified(1, 'vyper', page1.next as Record<string, string>, { priority: 'interactive' });
  assert.equal(page2.via, 'pro');
  const last = pro().at(-1)!;
  assert.deepEqual([last.params.get('filter'), last.params.get('smart_contract_id')], ['vyper', '41'], 'the same cursor on PRO');

  bs.resetBlockscoutState();
  calls.length = 0;
  let n = 0;
  handler = (u) => (u.host === 'api.blockscout.com' && n++ === 0 ? new Response('<html>oops</html>', { status: 503 }) : realistic(u));
  const r = await bs.listVerified(42161, 'vyper', null);
  assert.equal(r.items.length, 1);
  assert.equal(pro().length, 2, 'a 503 is retried');

  calls.length = 0;
  const e = await errorOf(bs.listVerified(8453, 'vyper', null));
  assert.equal(e.kind, 'plan');
  assert.equal(calls.length, 1, 'a plan refusal is not retried');
});

test('discovery and ingest: a plan refusal is not an outage (ingest goes on); the CLI-style interactive call ignores the reserve', async () => {
  const { discoverBlockscout } = await import('../src/ingest/discover.ts');
  const { ingestLanguage } = await import('../src/ingest/pipeline.ts');
  // (Base: its native coin is ETH, so no price lookup comes first)
  await assert.rejects(discoverBlockscout(8453, 'vyper', { maxPages: 1 }), /Blockscout's free plan no longer includes Base \(since 1 Oct 2026; it needs Builder, Business or Pro\)/);
  assert.equal(calls.length, 1);
  const s = await ingestLanguage(8453, 'vyper', { pages: 1, rounds: 0 });
  assert.match(s.discoveryError ?? '', /free plan no longer includes Base/);
  assert.equal(calls.length, 1, 'remembered: not asked again');

  // An outage on a chain the configuration routes fails the ingest
  handler = (u) => (u.host === 'api.blockscout.com' ? json({ error: 'nope' }, 400) : realistic(u));
  await assert.rejects(ingestLanguage(42161, 'vyper', { pages: 1, rounds: 0 }), /discovery on Arbitrum One \(42161\) failed: api\.blockscout\.com answered HTTP 400 without a contract list/);

  // Below the reserve: the job (background) skips discovery and goes on; the CLI (interactive) still lists
  handler = (u) => (u.host === 'api.blockscout.com' ? json(bodyFor(u), 200, proHeaders(1_000)) : realistic(u));
  bs.resetBlockscoutState();
  await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' });
  const job = await ingestLanguage(42161, 'vyper', { pages: 1, rounds: 0 });
  assert.match(job.discoveryError ?? '', /credits are low/);
  const cli = await discoverBlockscout(42161, 'vyper', { maxPages: 1, priority: 'interactive', restart: true });
  assert.equal(cli.pages, 1);
});

/* ------------------------------------------------------------------ endpoints, outages, priorities, budgets */

const B = `0x${'cd'.repeat(20)}`;
const addr = (i: number) => `0x${(i + 16).toString(16).padStart(2, '0').repeat(20)}`;

test('per-endpoint limits: a 429 on the keyless /api (10 an hour) parks /api alone; /api/v2 stays on the public instance', async () => {
  // eth.blockscout.com on 2026-11-26: getcontractcreation answered 429 with a reset of about 53 minutes
  handler = (u) =>
    u.host === 'eth.blockscout.com' && u.pathname === '/api'
      ? json({ message: 'Too many requests. Increase limits now at https://dev.blockscout.com', result: null, status: '0' }, 429, {
          'x-ratelimit-limit': '10',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': '3190770',
        })
      : realistic(u);
  const e = await errorOf(contacts.fetchCreations(1, [A], { priority: 'background' }));
  assert.deepEqual([e.kind, e.status], ['rate', 429]);
  assert.match(e.message, /eth\.blockscout\.com rate-limited us \(HTTP 429\); asking again in \d+ s; background work waits for the keyless instance rather than spend API credits/);
  assert.deepEqual(calls.map((c) => c.host), ['eth.blockscout.com'], 'background work does not move to PRO because of a rate limit');
  assert.ok(bs.hostParkedFor('eth.blockscout.com', '/api') > 800_000, 'parked for its reset (at most 15 minutes)');
  assert.equal(bs.hostParkedFor('eth.blockscout.com', `/api/v2/addresses/${A}`), 0, 'the /api/v2 lookups have their own window');
  calls.length = 0;
  assert.equal((await contacts.fetchAddressInfo(1, A, { priority: 'background' })).url, `https://eth.blockscout.com/api/v2/addresses/${A}`);
  assert.equal((await bs.listVerified(1, 'vyper', null)).via, 'public');
  assert.equal((await holdings.fetchHeldTokens(1, B, 'background'))?.source, 'blockscout');
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' })).via, 'public');
  assert.equal(pro().length, 0, 'no credits for endpoints the keyless instance still serves');
  // a person waiting: the creation lookup moves on to PRO
  const r = await contacts.fetchCreations(1, [A], { priority: 'interactive' });
  assert.equal(r.url, 'https://api.blockscout.com/1/api?module=contract&action=getcontractcreation');
  assert.equal(pro().length, 1);
  const st = bs.blockscoutStatus().endpoints.find((x) => x.endpoint === 'eth.blockscout.com/api');
  assert.deepEqual([st?.limit, st?.remaining, (st?.parkedMs ?? 0) > 0], [10, 0, true], 'the doctor sees the parked endpoint');

  // no key: the /api park takes nothing else down, discovery included
  bs.resetBlockscoutState();
  config.blockscoutKey = undefined;
  calls.length = 0;
  await errorOf(contacts.fetchCreations(1, [A], { priority: 'background' }));
  const { discoverBlockscout } = await import('../src/ingest/discover.ts');
  assert.equal((await discoverBlockscout(1, 'vyper', { maxPages: 1, restart: true })).pages, 1);
  assert.equal((await contacts.fetchAddressInfo(1, A)).info?.name, 'Named');
});

test('a single 5xx moves only that request on; a public host is skipped only after repeated edge failures on two endpoints', async () => {
  const oneBad = (u: URL) =>
    u.host === 'eth.blockscout.com' && u.pathname === `/api/v2/addresses/${A}/token-balances` ? json({ message: 'Internal server error' }, 500) : realistic(u);
  config.blockscoutKey = undefined;
  handler = oneBad;
  assert.equal(await holdings.fetchHeldTokens(1, A, 'interactive'), null);
  calls.length = 0;
  assert.equal((await holdings.fetchHeldTokens(1, B, 'interactive'))?.source, 'blockscout');
  assert.equal((await contacts.fetchAddressInfo(1, B, { priority: 'interactive' })).info?.name, 'Named');
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).status, 200);
  assert.equal(calls.length, 3, 'every healthy endpoint is still asked');
  assert.equal(holdings.holdingsUnavailable(1), null);
  assert.equal(contacts.instanceNote(1), null);

  // with a key: the failing request goes on to PRO, the healthy ones stay keyless
  config.blockscoutKey = KEY;
  bs.resetBlockscoutState();
  calls.length = 0;
  assert.equal((await holdings.fetchHeldTokens(1, A, 'interactive'))?.source, 'blockscout-pro');
  assert.deepEqual(calls.map((c) => c.host), ['eth.blockscout.com', 'api.blockscout.com']);
  calls.length = 0;
  for (let i = 0; i < 3; i++) await bs.blockscoutGet(1, '/api/v2/stats');
  await contacts.fetchAddressInfo(1, B);
  await bs.listVerified(1, 'vyper', null);
  assert.equal(pro().length, 0, 'no credits for the endpoints that answer');

  // edge failures: three 502s from one endpoint are that endpoint's trouble; on two endpoints the host is skipped
  bs.resetBlockscoutState();
  calls.length = 0;
  let down = true;
  handler = (u) => (u.host === 'eth.blockscout.com' && down ? new Response('<html>502 Bad gateway</html>', { status: 502 }) : realistic(u));
  for (let i = 0; i < 3; i++) assert.equal((await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' })).via, 'pro');
  assert.deepEqual(bs.blockscoutRoute(1).hops.map((h) => h.via), ['public', 'pro'], 'one endpoint failing: the host stays');
  await bs.blockscoutGet(1, `/api/v2/addresses/${A}`, { priority: 'interactive' });
  assert.deepEqual(bs.blockscoutRoute(1).hops.map((h) => h.via), ['pro'], 'failing on two endpoints: the host is skipped');
  calls.length = 0;
  down = false;
  await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive' });
  assert.deepEqual(calls.map((c) => c.host), ['api.blockscout.com']);
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  try {
    assert.equal(bs.blockscoutRoute(1).via, 'public', 'asked again after a minute');
  } finally {
    mock.timers.reset();
  }

  // contacts caches only what it met: a request the client skipped says nothing about the address
  const { cacheableFailure } = await import('../src/features/contacts/refresh.ts');
  assert.equal(cacheableFailure(new bs.BlockscoutError('eth.blockscout.com failed (HTTP 503)', 'http', { status: 503 }), false), true);
  assert.equal(cacheableFailure(new bs.BlockscoutError('eth.blockscout.com keeps failing; skipped for 1 min more', 'http', { status: 503, sent: false }), false), false);
  assert.equal(cacheableFailure(new bs.BlockscoutError('eth.blockscout.com: fetch failed', 'network', { sent: false }), false), false);
});

test('a hop that does not answer gets only its share of the deadline, then the next hop answers', async () => {
  handler = (u, _c, init) => (u.host === 'eth.blockscout.com' ? hang(init) : realistic(u));
  const t0 = Date.now();
  const r = await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive', timeoutMs: 1_500 });
  assert.equal(r.via, 'pro');
  assert.deepEqual(calls.map((c) => c.host), ['eth.blockscout.com', 'api.blockscout.com']);
  assert.ok(Date.now() - t0 < 1_400, `answered within the deadline (${Date.now() - t0} ms)`);

  // pro mode: PRO hangs, the public instance answers
  process.env.BLAST_BLOCKSCOUT_ROUTE = 'pro';
  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u, _c, init) => (u.host === 'api.blockscout.com' ? hang(init) : realistic(u));
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats', { priority: 'interactive', timeoutMs: 1_000 })).via, 'public');
  assert.deepEqual(calls.map((c) => c.host), ['api.blockscout.com', 'eth.blockscout.com']);

  // no other hop: the whole deadline, then 'timeout'
  delete process.env.BLAST_BLOCKSCOUT_ROUTE;
  const t1 = Date.now();
  const e = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats', { timeoutMs: 400 }));
  assert.equal(e.kind, 'timeout');
  assert.ok(Date.now() - t1 >= 350, 'the whole deadline');
});

test('background work never moves to PRO because of a rate limit (our queue, a nearly spent window, a 429); a person waiting does', async () => {
  // our own queue: background calls wait for eth.blockscout.com at its 3/s pace; an interactive call behind more than
  // 2 s of it moves on to PRO
  const queue = Array.from({ length: 7 }, (_, i) => bs.blockscoutGet(1, `/api/v2/addresses/${addr(i)}`));
  const urgent = await bs.blockscoutGet(1, `/api/v2/addresses/${A}`, { priority: 'interactive' });
  assert.equal(urgent.via, 'pro');
  assert.deepEqual([...new Set((await Promise.all(queue)).map((r) => r.via))], ['public']);
  assert.equal(pro().length, 1);

  // a nearly spent window (at most 5% of 180 left): background waits for its reset, interactive calls use the rest
  bs.resetBlockscoutState();
  calls.length = 0;
  let remaining = 10;
  handler = (u) =>
    u.host === 'eth.blockscout.com'
      ? json(bodyFor(u), 200, { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': '49000' })
      : realistic(u);
  await bs.blockscoutGet(1, `/api/v2/addresses/${A}`);
  assert.equal((await bs.blockscoutGet(1, `/api/v2/addresses/${B}`)).via, 'public', '10 of 180 left is not low');
  remaining = 9;
  await bs.blockscoutGet(1, `/api/v2/addresses/${A}`);
  const held = await errorOf(bs.blockscoutGet(1, `/api/v2/addresses/${B}`, { timeoutMs: 500 }));
  assert.deepEqual([held.kind, held.sent], ['rate', false]);
  assert.match(held.message, /rate-limit window is nearly spent \(the rest is kept for interactive use\); it resets in \d+ s; background work waits for the keyless instance/);
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'public', 'another endpoint, another window');
  assert.equal((await bs.blockscoutGet(1, `/api/v2/addresses/${B}`, { priority: 'interactive' })).via, 'public', 'the rest of the window serves interactive calls');
  remaining = 0;
  await bs.blockscoutGet(1, `/api/v2/addresses/${A}`, { priority: 'interactive' });
  assert.equal((await bs.blockscoutGet(1, `/api/v2/addresses/${B}`, { priority: 'interactive' })).via, 'pro', 'a spent window: a person waiting moves on');
  assert.equal(pro().length, 1);

  // a 429 with a short reset: background waits it out on the keyless instance
  bs.resetBlockscoutState();
  calls.length = 0;
  let n = 0;
  handler = (u) => (u.host === 'eth.blockscout.com' && n++ === 0 ? json({ message: 'Too many requests' }, 429, { 'x-ratelimit-reset': '600' }) : realistic(u));
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'public');
  assert.deepEqual(calls.map((c) => c.host), ['eth.blockscout.com', 'eth.blockscout.com']);

  // OP Mainnet's 10-a-second windows with 9 left are not "low": the 3/s pace only
  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u) => (u.host === 'explorer.optimism.io' ? json(bodyFor(u), 200, { 'x-ratelimit-limit': '10', 'x-ratelimit-remaining': '9', 'x-ratelimit-reset': '900' }) : realistic(u));
  const t0 = Date.now();
  for (let i = 0; i < 4; i++) assert.equal((await bs.blockscoutGet(10, '/api/v2/stats')).via, 'public');
  assert.ok(Date.now() - t0 < 1_500, `4 calls in ${Date.now() - t0} ms`);
});

test('discovery rides out short 429s (5 a second for the whole key) and stops promptly when cancelled', async () => {
  let n = 0;
  const tooMany = () => json({ error: 'Too Many Requests' }, 429, { 'x-ratelimit-limit': '5', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '300', 'x-credits-remaining': '70000' });
  handler = (u) => (u.host === 'api.blockscout.com' ? (n++ < 4 ? tooMany() : json(bodyFor(u), 200, proHeaders())) : realistic(u));
  const r = await bs.listVerified(42161, 'vyper', null);
  assert.equal(r.items.length, 1);
  assert.equal(pro().length, 5, 'three tries in one call, then the page asked again');

  bs.resetBlockscoutState();
  calls.length = 0;
  handler = (u) => (u.host === 'api.blockscout.com' ? new Response('<html>down</html>', { status: 503, headers: proHeaders() }) : realistic(u));
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  const t0 = Date.now();
  const e = await errorOf(bs.listVerified(42161, 'vyper', null, { signal: ctl.signal }));
  assert.equal(e.kind, 'aborted');
  assert.ok(Date.now() - t0 < 700, `stopped ${Date.now() - t0} ms after the start, not after the 1.5 s wait`);
  assert.equal(pro().length, 1);
});

test('an outage met on one hop is the error, not the refusal of a hop never asked (credits under the reserve)', async () => {
  handler = (u) =>
    u.host === 'api.blockscout.com' ? json(bodyFor(u), 200, proHeaders(5_000)) : u.host === 'eth.blockscout.com' ? new Response('<html>502</html>', { status: 502 }) : realistic(u);
  await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' }); // credits seen: 5,000
  calls.length = 0;
  const e = await errorOf(bs.blockscoutGet(1, '/api/v2/smart-contracts', { params: { filter: 'vyper' } }));
  assert.deepEqual([e.kind, e.status, e.via], ['http', 502, 'public'], 'an outage, so an ingest job fails instead of passing for complete');
  assert.match(e.message, /^eth\.blockscout\.com failed \(HTTP 502\); the PRO API: Blockscout API credits are low/);
  assert.deepEqual(calls.map((c) => c.host), ['eth.blockscout.com']);
});

test('an answer larger than the caller accepts is final (PRO would send the same); holdings leaves that address for an hour', async () => {
  const C = `0x${'ef'.repeat(20)}`;
  handler = (u) =>
    u.pathname.endsWith('/token-balances') ? new Response('[]', { status: 200, headers: { 'content-type': 'application/json', 'content-length': '5035001' } }) : realistic(u);
  const e = await errorOf(bs.blockscoutGet(1, `/api/v2/addresses/${C}/token-balances`, { priority: 'interactive' }));
  assert.deepEqual([e.kind, e.status, e.final], ['http', 413, true]);
  assert.equal(pro().length, 0);
  calls.length = 0;
  for (let i = 0; i < 3; i++) assert.equal(await holdings.fetchHeldTokens(1, C, 'interactive'), null);
  assert.equal(calls.length, 1, 'asked once: not again on PRO, nor on the next lookups');
});

test('Base and Polygon read "not confirmed" until PRO answers for them; a key on a paid plan confirms them; a refusal is not logged twice', async () => {
  const r = bs.blockscoutRoute(8453, 'background');
  assert.deepEqual([r.available, r.confirmed, r.via], [true, false, 'pro']);
  assert.match(r.note ?? '', /Base is not in Blockscout's free plan since 1 Oct 2026 .* has not answered for it yet/);
  assert.deepEqual([bs.blockscoutRoute(42161).confirmed, bs.blockscoutRoute(1).confirmed], [true, true]);
  const { chainsInfo } = await import('../src/server/routes-core.ts');
  const base = chainsInfo().find((c) => c.id === 8453)!;
  assert.deepEqual([base.blockscout.available, base.blockscout.confirmed], [true, false], 'GET /api/chains says so');
  // a key on a paid plan: PRO answers for Base, which is then confirmed (no code change)
  handler = (u) => (u.host === 'api.blockscout.com' ? json(bodyFor(u), 200, proHeaders()) : realistic(u));
  await bs.blockscoutGet(8453, '/api/v2/stats');
  assert.deepEqual([bs.blockscoutRoute(8453).confirmed, bs.blockscoutRoute(8453).note], [true, null]);
  assert.equal(bs.blockscoutStatus().chains.find((c) => c.chainId === 8453)?.confirmed, true);

  // the free plan's 402: the caller gets the message (no log line repeats it), and an ingest says what to do instead
  bs.resetBlockscoutState();
  calls.length = 0;
  handler = realistic;
  const lines: string[] = [];
  const e = await logSink.run((l) => lines.push(l), () => errorOf(bs.blockscoutGet(8453, '/api/v2/stats')));
  assert.equal(e.kind, 'plan');
  assert.equal(lines.length, 0, lines.join('\n'));
  const { ingestLanguage } = await import('../src/ingest/pipeline.ts');
  const s = await logSink.run((l) => lines.push(l), () => ingestLanguage(8453, 'vyper', { pages: 1, rounds: 0 }));
  assert.match(s.discoveryError ?? '', /free plan no longer includes Base/);
  assert.ok(
    lines.some((l) => /continuing with what is queued: .*; list it keylessly with: discover sourcify --chain base .*or queue known addresses with: discover addresses --chain base <file>/.test(l)),
    lines.join('\n'),
  );
  assert.equal(lines.filter((l) => /free plan no longer includes Base/.test(l)).length, 1, 'said once');
});

test('background work spends at most BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR through PRO; interactive work is not counted', async () => {
  process.env.BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR = '40';
  await bs.blockscoutGet(42161, '/api/v2/stats');
  await bs.blockscoutGet(42161, `/api/v2/addresses/${A}`);
  const e = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.deepEqual([e.kind, e.sent], ['credits', false]);
  assert.match(
    e.message,
    /^Background work spent its hourly Blockscout API budget \(about 40 credits in the last hour; BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR is 40\), so it does not use api\.blockscout\.com for Arbitrum One for (59|60) min more/,
  );
  assert.equal(pro().length, 2);
  assert.equal((await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' })).via, 'pro', 'interactive work is not counted');
  assert.equal((await bs.blockscoutGet(1, '/api/v2/stats')).via, 'public', 'Ethereum background work keeps its keyless instance');
  assert.deepEqual([bs.blockscoutStatus().background.budgetPerHour, bs.blockscoutStatus().background.spentLastHour], [40, 40]);
  assert.equal(bs.blockscoutRoute(42161, 'background').kind, 'credits');
  // the holdings service is not handed lookups that background work cannot make now
  const ac = new AbortController();
  const loop = holdings.discoveryLoop(ac.signal);
  try {
    assert.equal(holdings.queueDiscovery(42161, [A]), 0);
    assert.equal(holdings.queueDiscovery(1, [A]), 1, 'Ethereum: the keyless instance');
  } finally {
    ac.abort();
    await loop;
  }
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60_000 });
  try {
    assert.equal(bs.blockscoutRoute(42161, 'background').available, true, 'an hour later');
  } finally {
    mock.timers.reset();
  }
  process.env.BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR = '0';
  assert.match(bs.blockscoutRoute(42161, 'background').reason ?? '', /BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR=0 keeps background work on Arbitrum One off api\.blockscout\.com/);
});

test('CLI discovery walks: interactive when bounded (at most 20 pages, or --newest), background otherwise', async () => {
  const { cliWalkPriority } = await import('../src/commands/core.ts');
  assert.deepEqual(
    [cliWalkPriority(undefined), cliWalkPriority(21), cliWalkPriority(20), cliWalkPriority(1), cliWalkPriority(undefined, true), cliWalkPriority(100, true)],
    ['background', 'background', 'interactive', 'interactive', 'interactive', 'background'],
  );
});

test('the holdings service keeps its queue and waits when a rate limit turns its lookups away (no PRO, no drained queue)', async () => {
  handler = (u) =>
    u.host === 'eth.blockscout.com' && u.pathname.endsWith('/token-balances')
      ? json({ message: 'Too many requests' }, 429, { 'x-ratelimit-limit': '180', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '120000' })
      : realistic(u);
  const ac = new AbortController();
  const loop = holdings.discoveryLoop(ac.signal);
  try {
    const list = [addr(40), addr(41), addr(42)];
    assert.equal(holdings.queueDiscovery(1, list), 3);
    const t0 = Date.now();
    while (!calls.length && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(calls.length, 1, 'one 429, then it waits for the window');
    assert.equal(pro().length, 0, 'background lookups do not move to PRO because of a rate limit');
    assert.equal(holdings.pendingDiscovery(), 3, 'the queue is kept');
  } finally {
    ac.abort();
    await loop;
  }
});

test('no host is followed through a redirect: a public instance that redirects moves the request on, the tag service fails with kind http', async () => {
  handler = (u) =>
    u.host === 'eth.blockscout.com' ? new Response('', { status: 302, headers: { location: 'http://localhost:8905/internal-only' } }) : realistic(u);
  const r = await bs.blockscoutGet(1, `/api/v2/addresses/${A}`, { priority: 'interactive' });
  assert.deepEqual([r.status, r.via, r.host], [200, 'pro', 'api.blockscout.com'], 'the answer comes from the next hop, never from where the redirect points');
  assert.ok(
    calls.every((c) => c.redirect === 'manual'),
    'every hop is asked with redirect: manual',
  );
  assert.ok(!calls.some((c) => c.host.startsWith('localhost')));
  calls.length = 0;
  handler = (u) => (u.host === bs.METADATA_URL.replace(/^https:\/\//, '').split('/')[0] ? new Response('', { status: 301, headers: { location: 'http://127.0.0.1/' } }) : realistic(u));
  const e = await errorOf(bs.blockscoutMetadataGet({ addresses: A, chainId: '1' }));
  assert.equal(e.kind, 'http');
  assert.match(e.message, /redirect \(HTTP 301\), which is not followed/);
  assert.deepEqual(
    calls.map((c) => c.redirect),
    ['manual'],
  );
});

test('the credit estimate outlives the process: a fresh start takes a current one from the database, so background work below the reserve sends nothing', async () => {
  process.env.BLAST_BLOCKSCOUT_CREDIT_RESERVE = '50000';
  handler = (u) => (u.host === 'api.blockscout.com' ? json(bodyFor(u), 200, proHeaders(42_580)) : realistic(u));
  await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'interactive' });
  assert.equal(bs.blockscoutStatus().credits.remaining, 42_580);
  bs.resetBlockscoutState({ reloadCredits: true }); // a new process on the same database
  calls.length = 0;
  const e = await errorOf(bs.blockscoutGet(42161, '/api/v2/stats'));
  assert.deepEqual([e.kind, e.sent, pro().length], ['credits', false, 0], 'refused before any request: no PRO call spent to learn it again');
  assert.equal(bs.blockscoutStatus().credits.remaining, 42_580);
  // An estimate from an earlier hour is stale: not taken.
  const { d } = await import('../src/db/db.ts').then((m) => ({ d: m.openDb() }));
  d.prepare("UPDATE kv SET v = json_set(v, '$.seenAt', ?) WHERE k = 'blockscout:credits'").run(Date.now() - 2 * 3600_000);
  bs.resetBlockscoutState({ reloadCredits: true });
  assert.equal(bs.blockscoutStatus().credits.remaining, null);
  d.prepare("DELETE FROM kv WHERE k = 'blockscout:credits'").run();
});
