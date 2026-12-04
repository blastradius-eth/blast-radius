import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { REGISTRY_CHAIN_IDS, prepareEnv } from './helpers.ts';

// The RPC pool: pacing counts request items (a provider meters each one), items a provider drops or rate-limits are
// asked again, a post with drops halves the endpoint's rate and shrinks the posts, and what is still unanswered comes
// back as an error, never as an answer. The network is a fetch stub standing in for one Infura project and, for the
// public tier, for public endpoints on made-up *.test hosts (prepareEnv turns the real public defaults off).
const env = prepareEnv({ features: 'none' });
after(env.cleanup);

const { Pacer } = await import('../src/util/async.ts');
const rpcMod = await import('../src/sources/rpc.ts');
const { RpcPool, resetRpcRates, isRateLimited, rpc, rpcStats } = rpcMod;
const { config } = await import('../src/config.ts');

type Item = { id: number; method: string; params: unknown[] };
type Reply = Record<string, unknown> | Record<string, unknown>[] | { status: number; body?: unknown } | Error;
/** What the stub answers each Infura post with; `posts` records every post's items. */
let answer: (items: Item[], post: number) => Reply = () => ({ status: 500 });
const posts: Item[][] = [];
/**
 * What each test host answers (`single`: the post was one request, not an array; `signal`: the post's abort signal):
 * an answer, an Error (thrown as a network failure), or a promise of either. `log` records every post, with its body's
 * size in bytes.
 */
let pub: Record<string, (items: Item[], single: boolean, signal: AbortSignal | undefined) => Reply | Promise<Reply>> = {};
const log: { host: string; items: Item[]; single: boolean; bytes: number }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body));
  const single = !Array.isArray(body);
  const items: Item[] = single ? [body] : body;
  const host = new URL(String(url)).host;
  const bytes = String(init?.body).length;
  let r: Reply;
  if (String(url).startsWith('https://mainnet.infura.io/v3/')) {
    posts.push(items);
    log.push({ host: 'infura', items, single, bytes });
    r = answer(items, posts.length);
  } else if (pub[host]) {
    log.push({ host, items, single, bytes });
    r = await pub[host](items, single, init?.signal ?? undefined);
  } else throw new Error(`unexpected fetch ${url}`);
  if (r instanceof Error) throw r;
  if (r && typeof r === 'object' && 'status' in r && typeof r.status === 'number') {
    const b = (r as { body?: unknown }).body;
    return new Response(b === undefined ? 'busy' : typeof b === 'string' ? b : JSON.stringify(b), { status: r.status });
  }
  return new Response(JSON.stringify(Array.isArray(body) ? r : (r as Record<string, unknown>[])[0] ?? r), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

/** The chain's head as every stub reports it. */
const HEAD = 20_000_000;
/** An answer: the address's last 4 hex digits for a state read, the head for eth_blockNumber. */
const ok = (it: Item) => ({ jsonrpc: '2.0', id: it.id, result: it.method === 'eth_blockNumber' ? `0x${HEAD.toString(16)}` : `0x${(it.params[0] as string).slice(-4)}` });
const balances = (n: number) => Array.from({ length: n }, (_, i) => ({ method: 'eth_getBalance', params: [`0x${String(i).padStart(40, '0')}`, 'latest'] }));
const fresh = () => {
  resetRpcRates();
  posts.length = 0;
  log.length = 0;
  return new RpcPool(1);
};

beforeEach(() => {
  answer = (items) => items.map(ok);
  pub = {};
});

test('Pacer: take(n) takes n slots, so the caller after it waits n intervals', async () => {
  const p = new Pacer(100); // 10 ms a slot
  await p.take(30);
  const t0 = Date.now();
  await p.take();
  assert.ok(Date.now() - t0 >= 250, `waited ${Date.now() - t0} ms for 30 slots`);
  p.slowDown(2, 1000);
  assert.equal(Math.round(p.perSecond), 50);
  p.speedUp(5, 52);
  assert.equal(Math.round(p.perSecond), 52, 'never past the maximum');
  p.speedUp(5, 52);
  assert.equal(Math.round(p.perSecond), 52);
});

test('a post of n items takes n slots of its endpoint: a batch is paced by items, not posts', async () => {
  const pool = fresh();
  const t0 = Date.now();
  // 40 items a second at the start: 80 items in posts of 20 cannot all go out in less than about a second and a half.
  const res = await pool.batch(balances(80), 20);
  assert.equal(res.length, 80);
  assert.ok(res.every((r) => typeof r.result === 'string'));
  assert.equal(posts.length, 4);
  assert.ok(Date.now() - t0 >= 1_400, `took ${Date.now() - t0} ms`);
  assert.deepEqual(
    pool.stats().map((s) => [s.calls, s.items]),
    [[4, 80]],
  );
});

test('items the provider drops or rate-limits are asked again; the post with drops halves the rate and shrinks the next posts', async () => {
  const pool = fresh();
  answer = (items, n) =>
    n === 1
      ? // Infura over its per-second credit limit: id-less -32005 errors for some items, and one rate-limited by id.
        [ok(items[0]), { jsonrpc: '2.0', id: items[1].id, error: { code: -32005, message: 'project ID request rate exceeded' } }, ok(items[2]), { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'rate limited' } }]
      : items.map(ok);
  const before = pool.stats()[0].ratePerSec;
  const res = await pool.batch(balances(10), 10);
  assert.ok(res.every((r, i) => r.result === `0x${String(i).padStart(4, '0')}`), JSON.stringify(res));
  assert.equal(posts[1].length, 8, 'the 7 dropped items and the rate-limited one, asked again in one post');
  assert.equal(before, 40);
  // Halved once (40 -> 20), then one whole post: +1.
  assert.equal(pool.stats()[0].ratePerSec, 21);
  assert.deepEqual(pool.postLimits(), { postSize: 50, postsInFlight: 1 });
});

test('a pool whose posts come back whole again grows back: larger posts, more of them at once, a faster rate', async () => {
  const pool = fresh();
  answer = (items, n) => (n === 1 ? [ok(items[0])] : items.map(ok));
  await pool.batch(balances(4), 4);
  assert.deepEqual(pool.postLimits(), { postSize: 50, postsInFlight: 1 });
  for (let i = 0; i < 3; i++) await pool.batch(balances(2), 2);
  assert.deepEqual(pool.postLimits(), { postSize: 100, postsInFlight: 2 }, 'three whole posts in a row');
  assert.ok(pool.stats()[0].ratePerSec > 20);
});

test('what is still unanswered after the re-asks comes back as an error, never as an answer', async () => {
  const pool = fresh();
  // The provider never answers the third item.
  answer = (items) => items.filter((it) => it.params[0] !== balances(3)[2].params[0]).map(ok);
  const res = await pool.batch(balances(3), 3);
  assert.equal(res[0].result, '0x0000');
  assert.equal(res[1].result, '0x0001');
  assert.deepEqual(res[2], { error: { code: -1, message: 'missing response' } });
  assert.equal(posts.length, 4, 'asked 3 more times');
});

test('a batch answered with one rate-limit error object is asked again; any other error object is the answer', async () => {
  const pool = fresh();
  answer = (items, n) => (n === 1 ? { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Too Many Requests' } } : items.map(ok));
  const res = await pool.batch(balances(2), 2);
  assert.deepEqual(
    res.map((r) => r.result),
    ['0x0000', '0x0001'],
  );
  const other = fresh();
  answer = () => ({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
  const bad = await other.batch(balances(2), 2);
  assert.deepEqual(bad[0], { error: { code: -32600, message: 'invalid request' } });
  assert.equal(posts.length, 1, 'not asked again');
});

test('call(): a rate-limited answer is asked again; an HTTP 429 cools the endpoint, halves its rate and is tried again', async () => {
  const pool = fresh();
  answer = (items, n) => (n === 1 ? [{ jsonrpc: '2.0', id: items[0].id, error: { code: -32005, message: 'daily request count exceeded, request rate limited' } }] : items.map(ok));
  assert.equal(await pool.call('eth_getBalance', ['0x00000000000000000000000000000000000000aa', 'latest']), '0x00aa');
  assert.equal(posts.length, 2);
  const busy = fresh();
  answer = (items, n) => (n === 1 ? { status: 429 } : items.map(ok));
  assert.equal(await busy.call('eth_getBalance', ['0x00000000000000000000000000000000000000bb', 'latest']), '0x00bb');
  assert.equal(busy.stats()[0].ratePerSec, 21, 'halved by the 429, then +1 for the answer');
  // A refusal as a bare {code, message} (no JSON-RPC error wrapper) is a rate limit too, never a missing result.
  const bare = fresh();
  answer = (items, n) => (n === 1 ? [{ code: -32005, message: 'Too Many Requests', data: { see: 'https://infura.io/dashboard' } }] : items.map(ok));
  assert.equal(await bare.call('eth_getBalance', ['0x00000000000000000000000000000000000000cc', 'latest']), '0x00cc');
  const odd = fresh();
  answer = () => [{ jsonrpc: '2.0', id: 1 }];
  await assert.rejects(odd.call('eth_blockNumber', []), /eth_blockNumber: no result in the answer/);
});

test('a gate is asked before every post, re-sends and head re-checks included: the items of a post it holds come back unanswered and are not asked again; a call it holds throws; postRetries bounds whole-post retries', async () => {
  /**
   * A gate that lets `n` items through in all, then holds every post; `asked` records what it was asked: each post
   * asks twice, with 0 before any wait and with its items right before it is sent.
   */
  const gateFor = (n: number) => {
    const asked: number[] = [];
    return { asked, gate: (items: number) => { asked.push(items); if (items > n) return false; n -= items; return true; } };
  };
  const pool = fresh();
  const some = gateFor(5);
  const res = await pool.batch(balances(8), 5, { gate: some.gate });
  assert.deepEqual(some.asked.filter(Boolean), [5, 3]);
  assert.equal(some.asked.filter((n) => n === 0).length, 2, 'each post asks first with 0');
  assert.equal(posts.length, 1, 'the held post was not sent');
  assert.deepEqual(res.slice(0, 5).map((r) => r.result), ['0x0000', '0x0001', '0x0002', '0x0003', '0x0004']);
  for (const r of res.slice(5)) assert.deepEqual(r, { error: { code: -1, message: 'not sent: the caller stopped the read' } });

  // A post the provider refused (HTTP 429) is sent again only through the gate.
  const resend = fresh();
  const both = gateFor(100);
  answer = (items, n) => (n === 1 ? { status: 429 } : items.map(ok));
  assert.deepEqual((await resend.batch(balances(4), 4, { gate: both.gate })).map((r) => r.result), ['0x0000', '0x0001', '0x0002', '0x0003']);
  assert.deepEqual([both.asked.filter(Boolean), posts.length], [[4, 4], 2]);
  const stopped = fresh();
  const once = gateFor(4);
  answer = (items, n) => (n === 1 ? { status: 429 } : items.map(ok));
  const held = await stopped.batch(balances(4), 4, { gate: once.gate });
  assert.deepEqual([once.asked.filter(Boolean), posts.length, held.every((r) => r.error?.message.startsWith('not sent'))], [[4, 4], 1, true]);
  // A read stopped meanwhile is held before the endpoint's cool-down, not after waiting it out.
  const cooling = fresh();
  let going = true;
  answer = (items, n) => { if (n === 1) { going = false; return { status: 429 }; } return items.map(ok); };
  const started = performance.now();
  const cut = await cooling.batch(balances(2), 2, { gate: () => going });
  assert.deepEqual([posts.length, cut.every((r) => r.error?.message.startsWith('not sent'))], [1, true]);
  assert.ok(performance.now() - started < 1500, `held at once, not after the cool-down (${Math.round(performance.now() - started)} ms)`);

  answer = (items) => items.map(ok);
  const calls = fresh();
  await assert.rejects(calls.blockNumber({ gate: () => false }), (e: { notSent?: boolean }) => e.notSent === true);
  assert.equal(posts.length, 0);
  const counted = gateFor(1);
  assert.equal(await calls.blockNumber({ gate: counted.gate }), HEAD);
  assert.deepEqual([counted.asked, posts.length], [[0, 1], 1]);

  // The head re-check a gated read needs ("header not found" for a block past the head it knows) passes its gate too.
  const past = [{ method: 'eth_getBalance', params: [`0x${'0'.repeat(40)}`, `0x${(HEAD + 5).toString(16)}`] }];
  answer = (items) => items.map((it) => (it.method === 'eth_blockNumber' ? ok(it) : { jsonrpc: '2.0', id: it.id, error: { code: -32000, message: 'header not found' } }));
  const checking = fresh();
  const open = gateFor(100);
  await checking.batch(past, 1, { gate: open.gate });
  assert.deepEqual([open.asked.filter(Boolean), posts.map((p) => p[0].method)], [[1, 1], ['eth_getBalance', 'eth_blockNumber']]);
  const shut = fresh();
  const just = gateFor(1);
  await shut.batch(past, 1, { gate: just.gate });
  assert.deepEqual([just.asked.filter(Boolean), posts.length], [[1, 1], 1], 'the re-check was asked for, and held');
  answer = (items) => items.map(ok);

  // postRetries: a post that keeps failing as a whole is sent 1 + postRetries times, then the batch throws.
  resetRpcRates();
  posts.length = 0;
  const brief = new RpcPool(1, { postRetries: 1 });
  answer = () => ({ status: 502 });
  await assert.rejects(brief.batch(balances(2), 2), /failed/);
  assert.equal(posts.length, 2);
});

test('isRateLimited: limits are asked again; an answer about the request (too many log results) is not', () => {
  assert.equal(isRateLimited({ error: { code: -32005, message: 'project ID request rate exceeded' } }), true);
  assert.equal(isRateLimited({ error: { code: 429, message: 'Too Many Requests' } }), true);
  assert.equal(isRateLimited({ error: { code: -32005, message: 'query returned more than 10000 results' } }), false);
  assert.equal(isRateLimited({ error: { code: -32000, message: 'execution reverted' } }), false);
  assert.equal(isRateLimited({ result: '0x1' }), false);
  assert.equal(isRateLimited(undefined), false);
});

test("isRateLimited: Base's -32007 is a rate limit; a refusal of the batch's size is not", () => {
  assert.equal(isRateLimited({ error: { code: -32007, message: '25/second request limit reached' } }), true);
  assert.equal(isRateLimited({ error: { code: -32005, message: 'Too many requests in a batch. Max allowed: 10' } }), false);
});

/* ------------------------------------------------------------------ the public tier */

type PublicRpc = import('../src/chains.ts').PublicRpc;
const { chainIds } = await import('../src/chains.ts');

/** A node at the head that answers everything (as ok() does). */
const node = ok;
const serve = (items: Item[]) => items.map(node);
const hex = (n: number) => `0x${n.toString(16)}`;
const P = (host: string, more: Partial<PublicRpc> = {}): PublicRpc => ({ url: `https://${host}/rpc`, archive: true, maxBatch: 10, ...more });
/** A fresh pool for Ethereum: the test Infura project (unless keyed: false), these keyed URLs, these public endpoints. */
const poolOf = (mode: 'fallback' | 'on' | 'off', pubs: PublicRpc[], opts: { keyed?: boolean; urls?: string[]; timeoutMs?: number } = {}) => {
  resetRpcRates();
  posts.length = 0;
  log.length = 0;
  const saved = { ids: config.infuraIds, urls: config.rpcUrls };
  if (opts.keyed === false) config.infuraIds = [];
  if (opts.urls) config.rpcUrls = opts.urls;
  try {
    return new RpcPool(1, { publicRpc: mode, publicRpcs: pubs, publicTimeoutMs: opts.timeoutMs });
  } finally {
    config.infuraIds = saved.ids;
    config.rpcUrls = saved.urls;
  }
};
type Pool = InstanceType<typeof RpcPool>;
/** Let the pool see the head (a 'latest' read sent to a public endpoint is pinned below it), then forget the posts. */
const withHead = async (pool: Pool) => {
  assert.equal(await pool.blockNumber(), HEAD);
  posts.length = 0;
  log.length = 0;
};
/** n balance reads at a block. */
const at = (block: number, n = 1) => Array.from({ length: n }, (_, i) => ({ method: 'eth_getBalance', params: [`0x${String(i).padStart(40, '0')}`, hex(block)] }));
/** The hosts of the posts, head checks (a lone eth_blockNumber) left out. */
const hosts = () => log.filter((p) => !(p.items.length === 1 && p.items[0].method === 'eth_blockNumber')).map((p) => p.host);
const statOf = (pool: Pool, label: string) => pool.stats().find((s) => s.endpoint === label)!;
const results = (res: { result?: unknown }[]) => res.map((r) => r.result);
const rateLimited = (it: Item) => ({ jsonrpc: '2.0', id: it.id, error: { code: -32005, message: 'project ID request rate exceeded' } });
/** The answers balances(n) gets from ok(). */
const okResults = (n: number) => Array.from({ length: n }, (_, i) => `0x${String(i).padStart(4, '0')}`);

test("fallback: a public endpoint gets a post only when the keyed ones are cooling down or rate-limited, never for the pool's own pacing", async () => {
  const pool = poolOf('fallback', [P('pub-a.test')]);
  pub['pub-a.test'] = serve;
  await withHead(pool);
  const infura = pool.endpoints[0];
  assert.equal(infura.tier, 'keyed');
  let res = await pool.batch(balances(3), 3);
  assert.deepEqual(hosts(), ['infura'], 'the keyed endpoint is free: everything goes there');
  assert.deepEqual(results(res), okResults(3));
  // Infura's pacer would hold the next post 1.2 s, past BLAST_PUBLIC_RPC_AFTER_MS (1 s), but Infura refused nothing:
  // that is the pool pacing itself, so the post waits for it.
  infura.pacer.next = Date.now() + 1_200;
  const t0 = Date.now();
  await pool.batch(balances(2), 2);
  assert.deepEqual(hosts(), ['infura', 'infura']);
  assert.ok(Date.now() - t0 >= 1_000, `waited ${Date.now() - t0} ms`);
  // Infura rate-limited lately, and its pacer 5 s ahead: the public one, free now, takes it.
  infura.rate.cutAt = Date.now();
  infura.pacer.next = Date.now() + 5_000;
  res = await pool.batch(balances(2), 2);
  assert.equal(hosts().at(-1), 'pub-a.test');
  assert.deepEqual(results(res), okResults(2));
  assert.ok(statOf(pool, 'infura#1').rateLimitedMs! > 25_000);
  // Held less than BLAST_PUBLIC_RPC_AFTER_MS: it waits for Infura.
  infura.pacer.next = Date.now() + 300;
  await pool.batch(balances(1), 1);
  assert.equal(hosts().at(-1), 'infura');
  // Every keyed endpoint cooling down: the public one.
  infura.coolUntil = Date.now() + 60_000;
  await pool.batch(balances(1), 1);
  assert.equal(hosts().at(-1), 'pub-a.test');
  infura.coolUntil = 0;
  const s = statOf(pool, 'pub-a.test/rpc');
  assert.deepEqual(s.why, { busy: 2, cooling: 1 });
  assert.deepEqual([s.tier, s.calls, s.items], ['public', 2, 3]);
});

test('fallback: items a keyed endpoint dropped go to a keyed endpoint that was not rate-limited lately; to a public one when every keyed one was', async () => {
  const pool = poolOf('fallback', [P('pub-a.test')], { urls: ['https://mine.test/rpc'] });
  pub['pub-a.test'] = serve;
  pub['mine.test'] = serve;
  await withHead(pool);
  const [infura, mine] = pool.endpoints;
  assert.deepEqual([infura.tier, mine.tier, mine.label], ['keyed', 'keyed', 'rpc#1']);
  // Infura rate-limits the second item of its post and drops the third.
  let limit = true;
  answer = (items) => {
    if (!limit) return items.map(ok);
    limit = false;
    return [ok(items[0]), rateLimited(items[1])];
  };
  mine.pacer.next = Date.now() + 300; // the first post goes to Infura
  let res = await pool.batch(balances(3), 3);
  assert.deepEqual(results(res), okResults(3));
  assert.deepEqual(hosts(), ['infura', 'mine.test'], 'the other keyed endpoint is not rate-limited: it takes them');
  assert.deepEqual(
    log[1].items.map((it) => it.params[0]),
    [balances(3)[1].params[0], balances(3)[2].params[0]],
  );
  // Now both keyed endpoints were rate-limited lately: the public one, free, takes what Infura drops.
  limit = true;
  mine.rate.cutAt = Date.now();
  mine.pacer.next = Date.now() + 300;
  log.length = 0;
  res = await pool.batch(balances(3), 3);
  assert.deepEqual(results(res), okResults(3));
  assert.deepEqual(hosts(), ['infura', 'pub-a.test']);
  assert.deepEqual(statOf(pool, 'pub-a.test/rpc').why, { reask: 2 });
});

test('fallback: an item keyed endpoints dropped twice goes to a public endpoint first, even while a keyed one is calm (a spent quota)', async () => {
  /** A keyed endpoint whose quota is spent: it rate-limits its first post, then answers. */
  const once = () => {
    let first = true;
    return (items: Item[]) => {
      if (!first) return serve(items);
      first = false;
      return items.map(rateLimited);
    };
  };
  const keyedHosts = ['infura', 'mine.test', 'spare.test'];
  for (const run of ['call', 'batch'] as const) {
    const pool = poolOf('fallback', [P('pub-a.test')], { urls: ['https://mine.test/rpc', 'https://spare.test/rpc'] });
    pub['pub-a.test'] = serve;
    await withHead(pool);
    answer = once();
    pub['mine.test'] = once();
    pub['spare.test'] = once();
    if (run === 'call') assert.equal(await pool.call('eth_getBalance', [`0x${'0'.repeat(36)}00aa`, 'latest']), '0x00aa');
    else assert.deepEqual(results(await pool.batch(balances(2), 2)), okResults(2));
    const h = hosts();
    assert.equal(h.length, 3, `${run}: ${JSON.stringify(h)}`);
    assert.ok(keyedHosts.includes(h[0]) && keyedHosts.includes(h[1]) && h[0] !== h[1], `${run}: two keyed endpoints first: ${JSON.stringify(h)}`);
    assert.equal(h[2], 'pub-a.test', `${run}: then the public one, though a keyed one is still calm`);
    assert.deepEqual(statOf(pool, 'pub-a.test/rpc').why, { reask: run === 'call' ? 1 : 2 }, run);
  }
});

test('on: public endpoints are peers of the keyed ones; off: never used (the test environment is off)', async () => {
  const on = poolOf('on', [P('pub-a.test')]);
  pub['pub-a.test'] = serve;
  await withHead(on);
  await on.batch(balances(1), 1);
  await on.batch(balances(1), 1);
  assert.deepEqual(hosts().sort(), ['infura', 'pub-a.test'], 'in turn, both free');
  assert.deepEqual(statOf(on, 'pub-a.test/rpc').why, { peer: 1 });
  const off = poolOf('off', [P('pub-a.test')]);
  assert.deepEqual(
    off.endpoints.map((e) => e.tier),
    ['keyed'],
  );
  off.endpoints[0].coolUntil = Date.now() + 300;
  await off.batch(balances(1), 1);
  assert.deepEqual(hosts(), ['infura'], 'it waits for the keyed endpoint to cool down');
  assert.equal(config.publicRpc, 'off');
  assert.ok(rpc(1).endpoints.every((e) => e.tier === 'keyed'));
  assert.deepEqual([...REGISTRY_CHAIN_IDS], chainIds(), 'prepareEnv blanks RPC_URLS_<chainId> for every registry chain');
});

test('a chain with no keyed endpoint uses the public ones (fallback acts as on); with off it has no RPC', async () => {
  const pool = poolOf('fallback', [P('pub-a.test'), P('pub-b.test')], { keyed: false });
  pub['pub-a.test'] = serve;
  pub['pub-b.test'] = serve;
  assert.deepEqual(
    pool.endpoints.map((e) => e.tier),
    ['public', 'public'],
  );
  assert.deepEqual(results(await pool.batch(balances(2), 2)), okResults(2));
  assert.equal(await pool.blockNumber(), HEAD);
  const why = pool.stats().map((s) => s.why!);
  assert.ok(
    why.every((w) => Object.keys(w).every((k) => k === 'only')),
    JSON.stringify(why),
  );
  assert.throws(() => poolOf('off', [P('pub-a.test')], { keyed: false }), /No RPC configured for Ethereum .*BLAST_PUBLIC_RPC is off/);
});

test('history: a state read at an old block skips endpoints without its state; recent and latest reads may use them', async () => {
  const pool = poolOf('on', [P('arch.test'), P('full.test', { archive: false }), P('nitro.test', { historyFrom: 1_000_000 })], { keyed: false });
  for (const h of ['arch.test', 'full.test', 'nitro.test']) pub[h] = serve;
  // No head seen yet: any numbered block counts as old.
  assert.deepEqual(results(await pool.batch(at(500_000, 2), 2)), okResults(2));
  assert.deepEqual(hosts(), ['arch.test'], 'neither the full node nor the one whose state starts at block 1,000,000');
  await pool.blockNumber();
  // The head known: a block within 128 of it is recent (any endpoint), an older one is history. Each round starts with
  // every pacer free, so the posts go round the endpoints that may take them.
  const round = async (reqs: { method: string; params: unknown[] }[]) => {
    for (const e of pool.endpoints) e.pacer.next = 0;
    log.length = 0;
    for (let i = 0; i < 3; i++) await pool.batch(reqs, 1);
  };
  await round(at(HEAD - 10));
  assert.deepEqual(new Set(hosts()), new Set(['arch.test', 'full.test', 'nitro.test']));
  await round(at(HEAD - 5_000));
  assert.deepEqual(new Set(hosts()), new Set(['arch.test', 'nitro.test']));
  await round(balances(1));
  assert.ok(hosts().includes('full.test'), "'latest' goes to any endpoint");
  assert.equal(statOf(pool, 'full.test/rpc').archive, false);
  assert.equal(statOf(pool, 'nitro.test/rpc').historyFrom, 1_000_000);
});

/** What nodes answer when they lack the state asked for (2026-11-26 probes, and the clients' own texts). */
const NO_STATE_SHAPES: { name: string; error: { code: number; message: string }; status?: number }[] = [
  { name: 'geth', error: { code: -32000, message: 'missing trie node 2d8eda6d04a39349cfcce5608835f9720e96e0624454723e7b084148b69c2ac4 (path ) state 0x2d8eda6d04a' } },
  { name: 'tenderly: the revert code', error: { code: 3, message: 'missing trie node 0000000000000000000000000000000000000000000000000000000000000000 (path ) <nil>' } },
  { name: 'arb1, path scheme', error: { code: -32000, message: 'historical state 2f47f2cf4b8b0c834b51befc629d082d4b314f8571ecf07cdb9a7edfe4711f45 is not available' } },
  { name: 'nodies (reth)', error: { code: -32603, message: 'state at block #107000001 is pruned' } },
  { name: 'tenderly on OP before Bedrock', error: { code: -32603, message: 'no state found for block 0x0000000000000000000000000000000000000000000000000000000000000000' } },
  { name: 'drpc', error: { code: 27, message: 'Unknown state. First available state is 1' } },
  { name: 'publicnode, HTTP 403', error: { code: -32602, message: 'Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode' }, status: 403 },
  { name: 'header not found for a block that exists', error: { code: -32000, message: 'header not found' } },
];

test('history: an answer saying the node lacks the state is asked elsewhere and teaches the pool (each shape)', async () => {
  const B = 17_802_130;
  for (const s of NO_STATE_SHAPES) {
    const pool = poolOf('on', [P('lacks.test'), P('keeps.test')], { keyed: false });
    pub['lacks.test'] = (items, single) => {
      if (items[0].method === 'eth_blockNumber') return serve(items);
      const errs = items.map((it) => ({ jsonrpc: '2.0', id: it.id, error: s.error }));
      return s.status ? { status: s.status, body: single ? errs[0] : errs } : errs;
    };
    pub['keeps.test'] = serve;
    assert.deepEqual(results(await pool.batch(at(B, 2), 2)), okResults(2), s.name);
    const reads = log.filter((p) => p.items[0].method === 'eth_getBalance').map((p) => p.host);
    assert.deepEqual(reads, ['lacks.test', 'keeps.test'], s.name);
    const st = statOf(pool, 'lacks.test/rpc');
    assert.equal(st.archive, false, s.name);
    assert.equal(st.noStateTo, B, s.name);
    assert.equal(st.cooldowns, 0, `${s.name}: no cool-down, the endpoint answers`);
    // Learned: the next read at that block goes straight to the other one; a single request (call) too.
    log.length = 0;
    await pool.batch(at(B, 1), 1);
    assert.equal(await pool.call('eth_getBalance', [`0x${'0'.repeat(36)}abcd`, hex(B - 7)]), '0xabcd', s.name);
    assert.deepEqual(hosts(), ['keeps.test', 'keeps.test'], s.name);
  }
});

test('history: a revert stays an answer; an item no endpoint can serve comes back as code -32002, never 3', async () => {
  const B = 17_802_130;
  const revert = { code: 3, message: 'execution reverted: missing trie node' };
  const pool = poolOf('on', [P('a.test'), P('b.test')], { keyed: false });
  pub['a.test'] = (items) => items.map((it) => ({ jsonrpc: '2.0', id: it.id, error: revert }));
  pub['b.test'] = serve;
  const [r] = await pool.batch([{ method: 'eth_call', params: [{ to: `0x${'1'.repeat(40)}`, data: '0x18160ddd' }, hex(B)] }], 1);
  assert.deepEqual(r.error, revert, 'a revert whose reason quotes a state error is an answer about the contract');
  assert.deepEqual(hosts(), ['a.test']);
  assert.equal(statOf(pool, 'a.test/rpc').archive, true, 'nothing learned');
  // Neither endpoint keeps it (tenderly says so with code 3, the revert code): no answer, as -32002.
  const missing = (items: Item[]) => items.map((it) => (it.method === 'eth_blockNumber' ? node(it) : { jsonrpc: '2.0', id: it.id, error: { code: 3, message: 'missing trie node 00 (path ) <nil>' } }));
  const none = poolOf('on', [P('a.test'), P('b.test')], { keyed: false });
  pub['a.test'] = missing;
  pub['b.test'] = missing;
  const [g] = await none.batch(at(B), 1);
  assert.equal(g.error?.code, -32002);
  assert.match(g.error!.message, /missing trie node/);
  assert.deepEqual(hosts(), ['a.test', 'b.test']);
  // Both learned it: the next read at that block is not sent at all.
  log.length = 0;
  const [again] = await none.batch(at(B - 100), 1);
  assert.equal(again.error?.code, -32002);
  assert.deepEqual(hosts(), []);
  const fresh2 = poolOf('on', [P('a.test'), P('b.test')], { keyed: false });
  await assert.rejects(fresh2.call('eth_getBalance', [`0x${'2'.repeat(40)}`, hex(B)]), /^Error: eth_getBalance: missing trie node/);
  // A keyed endpoint that lacks it is not asked for that block for a while either: the public archive endpoint answers.
  const k = poolOf('fallback', [P('b.test')]);
  answer = (items) => items.map((it) => ({ jsonrpc: '2.0', id: it.id, error: { code: -32000, message: 'missing trie node abc (path ) <nil>' } }));
  pub['b.test'] = serve;
  assert.deepEqual(results(await k.batch(at(B, 2), 2)), okResults(2));
  assert.equal(statOf(k, 'infura#1').archive, false);
  assert.equal(statOf(k, 'infura#1').noStateTo, B);
  log.length = 0;
  await k.batch(at(B, 1), 1);
  assert.deepEqual(hosts(), ['b.test']);
  assert.deepEqual(statOf(k, 'b.test/rpc').why, { only: 3 });
});

test('"header not found" for a block past the head: the answer from a keyed endpoint; a public one is asked once more elsewhere, at no cost to it', async () => {
  const notFound = (items: Item[]) => items.map((it) => (it.method === 'eth_blockNumber' ? node(it) : { jsonrpc: '2.0', id: it.id, error: { code: -32000, message: 'header not found' } }));
  const keyed = poolOf('off', []);
  answer = notFound;
  const [h] = await keyed.batch(at(HEAD + 1_000), 1);
  assert.deepEqual(h.error, { code: -32000, message: 'header not found' });
  assert.equal(statOf(keyed, 'infura#1').archive, null);
  assert.deepEqual(hosts(), ['infura']);
  // No keyed endpoint: each public endpoint says it once, none cools down or counts as lagging, and the next read goes out at once.
  const pool = poolOf('fallback', [P('a.test'), P('b.test'), P('c.test')], { keyed: false });
  for (const x of ['a.test', 'b.test', 'c.test']) pub[x] = notFound;
  await withHead(pool);
  const [p] = await pool.batch(at(HEAD + 1_000_000), 1);
  assert.deepEqual(p.error, { code: -32002, message: 'header not found' });
  assert.deepEqual(hosts().sort(), ['a.test', 'b.test', 'c.test']);
  for (const s of pool.stats()) assert.deepEqual([s.cooldowns, s.coolingMs, 'laggingMs' in s], [0, 0, false], s.endpoint);
  for (const x of ['a.test', 'b.test', 'c.test']) pub[x] = serve;
  const t0 = Date.now();
  assert.deepEqual(results(await pool.batch(balances(1), 1)), okResults(1));
  assert.ok(Date.now() - t0 < 1_000, `took ${Date.now() - t0} ms`);
});

/* ------------------------------------------------------------------ public failures never cost the keyed tier */

for (const [label, down] of [
  ['HTTP 502', () => ({ status: 502, body: 'Bad Gateway' })],
  ['a network error', () => new TypeError('fetch failed')],
  ['an HTML page with HTTP 200', () => ({ status: 200, body: '<html>Just a moment...</html>' })],
] as [string, () => Reply][])
  test(`fallback: public endpoints that fail (${label}) never cost the keyed tier its retries: Infura answers, nothing throws`, async () => {
    const hostsOf = ['a.test', 'b.test', 'c.test', 'd.test', 'e.test'];
    const pool = poolOf(
      'fallback',
      hostsOf.map((h) => P(h)),
    );
    for (const h of hostsOf) pub[h] = down;
    await withHead(pool);
    // Infura rate-limits one item of its first post, then answers everything: the item is asked again on a public
    // endpoint first (Infura, the only keyed one, was just rate-limited), which fails; then Infura answers it.
    let limit = true;
    answer = (items) => {
      if (!limit) return items.map(ok);
      limit = false;
      return items.map((it, i) => (i === 0 ? rateLimited(it) : ok(it)));
    };
    const res = await pool.batch(balances(20), 50);
    assert.deepEqual(results(res), okResults(20));
    const publicPosts = log.filter((p) => p.host !== 'infura');
    assert.equal(publicPosts.length, 1, JSON.stringify(log.map((p) => p.host)));
    assert.equal(statOf(pool, publicPosts[0].host + '/rpc').cooldowns, 1);
    // call(): the same, and the endpoint that failed is cooling down, so another public one is tried, then Infura.
    limit = true;
    log.length = 0;
    assert.equal(await pool.call('eth_getBalance', [`0x${'0'.repeat(36)}00aa`, 'latest']), '0x00aa');
    assert.deepEqual(
      log.map((p) => p.host === 'infura'),
      [true, false, true],
    );
    assert.equal(log[1].items[0].params[1], hex(HEAD - 2), "a 'latest' read sent to a public endpoint is pinned below the head");
  });

test('a public endpoint that hangs gives up after the public timeout, cools down longer than that, gets one post at a time; Infura answers, nothing throws', async () => {
  const pool = poolOf('fallback', [P('hang-a.test'), P('hang-b.test')], { timeoutMs: 150 });
  const open: Record<string, number> = {};
  const most: Record<string, number> = {};
  const hang = (host: string) => (_items: Item[], _single: boolean, signal: AbortSignal | undefined) =>
    new Promise<Reply>((resolve) => {
      open[host] = (open[host] ?? 0) + 1;
      most[host] = Math.max(most[host] ?? 0, open[host]);
      signal?.addEventListener('abort', () => {
        open[host]--;
        resolve(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
      });
    });
  pub['hang-a.test'] = hang('hang-a.test');
  pub['hang-b.test'] = hang('hang-b.test');
  await withHead(pool);
  // Infura rate-limits every item of the first three posts (three batches at once), then answers.
  let limited = 3;
  answer = (items) => (limited-- > 0 ? items.map(rateLimited) : items.map(ok));
  const all = await Promise.all([pool.batch(balances(5), 5), pool.batch(balances(5), 5), pool.batch(balances(5), 5)]);
  for (const res of all) assert.deepEqual(results(res), okResults(5));
  assert.ok(Object.values(most).every((n) => n === 1) && Object.keys(most).length >= 1, `posts in flight at once: ${JSON.stringify(most)}`);
  for (const host of Object.keys(most)) {
    const s = statOf(pool, `${host}/rpc`);
    assert.equal(s.cooldowns, 1, host);
    assert.ok(s.coolingMs > 20_000, `${host}: cooling ${s.coolingMs} ms after a 150 ms timeout`);
  }
});

/* ------------------------------------------------------------------ lag */

/** A node at head h: blocks up to h; state reads up to h ("header not found" past it); code from block codeFrom on. */
const nodeAt =
  (h: number, codeFrom = 0) =>
  (items: Item[]) =>
    items.map((it) => {
      if (it.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: it.id, result: hex(h) };
      if (it.method === 'eth_getBlockByNumber') {
        const n = it.params[0] === 'latest' ? h : Number(it.params[0]);
        return { jsonrpc: '2.0', id: it.id, result: n <= h ? { number: hex(n), timestamp: hex(1_700_000_000 + n) } : null };
      }
      const b = it.params[1];
      const n = b === 'latest' ? h : Number(b);
      if (n > h) return { jsonrpc: '2.0', id: it.id, error: { code: -32000, message: 'header not found' } };
      if (it.method === 'eth_getCode') return { jsonrpc: '2.0', id: it.id, result: n >= codeFrom ? '0x6080604052' : '0x' };
      return ok(it);
    });

test('a node behind the head: a block lookup it answers null for, though the pool knows the block exists, is asked elsewhere; a block past the head is not found', async () => {
  // No keyed endpoint: one public node at the head, one 3 blocks behind. Valuation and the controls probe resolve
  // 'latest' as the head, then the block 2 below it, from whichever endpoint each call lands on.
  const pool = poolOf('fallback', [P('ahead.test'), P('behind.test')], { keyed: false });
  pub['ahead.test'] = nodeAt(HEAD);
  pub['behind.test'] = nodeAt(HEAD - 3);
  for (let i = 0; i < 6; i++) {
    for (const e of pool.endpoints) {
      e.pacer.next = 0;
      e.lagUntil = 0;
    }
    const head = await pool.blockNumber();
    assert.equal((await pool.block(head - 2)).number, head - 2);
    assert.equal((await pool.block(HEAD - 1)).number, HEAD - 1);
  }
  await assert.rejects(pool.block(HEAD + 1_000), (e: { notFound?: boolean }) => e.notFound === true);
  // Fallback with Infura: Infura rate-limits the lookup, the re-ask lands on the public node behind, which answers null
  // for a block the pool knows: Infura answers it.
  const fb = poolOf('fallback', [P('behind.test')]);
  answer = (items) => nodeAt(HEAD)(items);
  await withHead(fb);
  let limit = true;
  answer = (items) => {
    if (!limit) return nodeAt(HEAD)(items);
    limit = false;
    return items.map(rateLimited);
  };
  assert.equal((await fb.block(HEAD - 2)).number, HEAD - 2);
  assert.deepEqual(hosts(), ['infura', 'behind.test', 'infura']);
  assert.ok(statOf(fb, 'behind.test/rpc').laggingMs! > 0, 'the node behind counts as lagging for a while');
});

test("lag: 'latest' reads sent to a public endpoint are pinned below the head, so a stuck node's stale answers never come back; it gets only old reads for a while and its rate does not climb", async () => {
  // A contract deployed at HEAD - 100: a node stuck 5,000 blocks behind has no code for it.
  answer = (items) => nodeAt(HEAD, HEAD - 100)(items);
  pub['stuck.test'] = nodeAt(HEAD - 5_000, HEAD - 100);
  const pool = poolOf('on', [P('stuck.test')]);
  await withHead(pool); // Infura's head: the stuck node was not asked
  const rate0 = statOf(pool, 'stuck.test/rpc').ratePerSec;
  const code = { method: 'eth_getCode', params: [`0x${'c'.repeat(40)}`, 'latest'] };
  for (let i = 0; i < 10; i++) {
    for (const e of pool.endpoints) e.pacer.next = 0;
    const [r] = await pool.batch([code], 1);
    assert.equal(r.result, '0x6080604052', `read ${i}`);
    assert.equal(await pool.call('eth_getCode', code.params), '0x6080604052', `call ${i}`);
  }
  // The first read went to the stuck node (a peer, free), pinned 2 blocks below the head: "header not found", asked of
  // Infura instead, and the stuck node counts as lagging, so it got no other.
  const stuck = log.filter((p) => p.host === 'stuck.test');
  assert.equal(stuck.length, 1, `the stuck node got ${stuck.length} 'latest' reads`);
  assert.equal(stuck[0].items[0].params[1], hex(HEAD - 2), 'pinned');
  const s = statOf(pool, 'stuck.test/rpc');
  assert.ok(s.ratePerSec <= rate0, `rate ${rate0} -> ${s.ratePerSec}`);
  assert.ok(s.laggingMs! > 0);
  // Reads at old blocks still go to it while it lags (their state does not change): Infura cooling down, it answers.
  pool.endpoints[0].coolUntil = Date.now() + 60_000;
  log.length = 0;
  assert.deepEqual(results(await pool.batch(at(17_802_130, 2), 2)), okResults(2));
  assert.deepEqual(hosts(), ['stuck.test']);
  // Its head, 5,000 blocks behind the pool's, is no answer either: blockNumber() asks Infura (once it cools down).
  pool.endpoints[0].coolUntil = Date.now() + 200;
  pool.endpoints[1].lagUntil = 0;
  log.length = 0;
  assert.equal(await pool.blockNumber(), HEAD);
  assert.deepEqual(
    log.map((p) => p.host),
    ['stuck.test', 'infura'],
  );
  assert.ok(statOf(pool, 'stuck.test/rpc').laggingMs! > 0);
});

/* ------------------------------------------------------------------ limits */

/** How endpoints refuse a post for its size (2026-11-26 probes, and the shapes providers document). */
const CAP_SHAPES: { name: string; limit: number; refuse: (items: Item[]) => Reply; send: number; sizes: number[] }[] = [
  { name: 'HTTP 413 naming it (Blockscout)', limit: 5, refuse: () => ({ status: 413, body: 'Payload Too Large. Max batch size is 5' }), send: 12, sizes: [12, 5, 5, 2] },
  {
    name: 'every item refused (drpc)',
    limit: 3,
    refuse: (items) => items.map((it) => ({ jsonrpc: '2.0', id: it.id, error: { code: 31, message: 'Batch of more than 3 requests are not allowed on free plan, to use this feature register paid account at drpc.' } })),
    send: 7,
    sizes: [7, 3, 3, 1],
  },
  {
    name: 'every item refused, with HTTP 400 (drpc, live)',
    limit: 3,
    refuse: (items) => ({ status: 400, body: items.map((it) => ({ jsonrpc: '2.0', id: it.id, error: { code: 31, message: 'Batch of more than 3 requests are not allowed on free plan' } })) }),
    send: 7,
    sizes: [7, 3, 3, 1],
  },
  {
    name: 'one error object (mainnet.optimism.io)',
    limit: 10,
    refuse: () => ({ jsonrpc: '2.0', id: null, error: { code: -32014, message: 'To send batches over 10 items, consider using a dedicated API provider: https://community.optimism.io/docs/useful-tools/providers/' } }),
    send: 12,
    sizes: [12, 10, 2],
  },
  {
    name: 'one error object, HTTP 200 (nodies, live)',
    limit: 10,
    refuse: () => ({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch too large: maximum allowed is 10 requests per batch on your current plan. Split the batch, or upgrade your subscription.' } }),
    send: 12,
    sizes: [12, 10, 2],
  },
  {
    name: 'jsonrpsee (reth): the limit in its data',
    limit: 10,
    refuse: () => ({ jsonrpc: '2.0', id: null, error: { code: -32010, message: 'The batch request was too large', data: 'Exceeded max limit of 10' } }),
    send: 12,
    sizes: [12, 10, 2],
  },
  { name: 'Too many requests in a batch, code -32005', limit: 4, refuse: () => ({ jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Too many requests in a batch. Max allowed: 4' } }), send: 6, sizes: [6, 4, 2] },
  { name: 'no number: halved', limit: 4, refuse: () => ({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch size exceeds the limit' } }), send: 8, sizes: [8, 4, 4] },
  { name: 'HTTP 413 alone: halved', limit: 3, refuse: () => ({ status: 413 }), send: 6, sizes: [6, 3, 3] },
];

test('batch caps: learned from a 413 or an answer naming a limit (each shape), respected after; refused posts are never answers', async () => {
  for (const c of CAP_SHAPES) {
    // A keyed endpoint, and a public one (whose refusal must not cool it down either).
    for (const tier of ['keyed', 'public'] as const) {
      const pool = tier === 'keyed' ? poolOf('off', []) : poolOf('on', [P('cap.test', { maxBatch: 100 })], { keyed: false });
      pool.endpoints[0].pacer.interval = 2; // 500 items a second: this test is about sizes, not pace
      const handler = (items: Item[]) => (items.length > c.limit ? c.refuse(items) : items.map(ok));
      answer = handler;
      pub['cap.test'] = handler;
      const name = `${c.name} (${tier})`;
      const res = await pool.batch(at(HEAD - 10, c.send), 50);
      assert.deepEqual(results(res), okResults(c.send), name);
      assert.deepEqual(
        log.map((p) => p.items.length).sort((a, b) => b - a),
        c.sizes,
        name,
      );
      const s = pool.stats()[0];
      assert.deepEqual([s.maxBatch, s.maxBatchLearned, s.cooldowns], [c.sizes[1], true, 0], name);
      log.length = 0;
      await pool.batch(at(HEAD - 10, c.sizes[1] + 1), 50);
      assert.deepEqual(
        log.map((p) => p.items.length).sort((a, b) => b - a),
        [c.sizes[1], 1],
        `${name}: no post past the cap`,
      );
    }
  }
});

test('batch caps: a revert whose reason names a batch limit is an answer and teaches nothing; only a whole refusal teaches a cap; a lesson expires', async () => {
  const call = (to: string) => ({ method: 'eth_call', params: [{ to, data: '0x18160ddd' }, 'latest'] });
  const bad = `0x${'b'.repeat(40)}`;
  const callOk = (it: Item) => ({ jsonrpc: '2.0', id: it.id, result: `0x${(it.params[0] as { to: string }).to.slice(-4)}` });
  for (const reason of ['execution reverted: Exceeds max batch size', 'execution reverted: Batch limit reached', 'execution reverted: batch too large']) {
    const pool = poolOf('off', []);
    answer = (items) => items.map((it) => ((it.params[0] as { to: string }).to === bad ? { jsonrpc: '2.0', id: it.id, error: { code: 3, message: reason } } : callOk(it)));
    const reqs = [...Array.from({ length: 30 }, (_, i) => call(`0x${String(i).padStart(40, '0')}`)), call(bad)];
    const res = await pool.batch(reqs, 50);
    assert.deepEqual(res.at(-1)!.error, { code: 3, message: reason }, 'the revert is the answer');
    assert.deepEqual(
      log.map((p) => p.items.length),
      [31],
      reason,
    );
    assert.deepEqual([pool.stats()[0].maxBatch, pool.stats()[0].maxBatchLearned], [100, false], reason);
  }
  // Some items of a post refused for its size while others were answered: sent again, no cap learned from them.
  const pool = poolOf('off', []);
  answer = (items) => items.map((it, i) => (i < 10 ? ok(it) : { jsonrpc: '2.0', id: it.id, error: { code: -32600, message: 'Max batch size is 10' } }));
  assert.deepEqual(results(await pool.batch(balances(15), 50)), okResults(15));
  assert.deepEqual(
    log.map((p) => p.items.length),
    [15, 5],
  );
  assert.equal(pool.stats()[0].maxBatchLearned, false);
  // A whole refusal teaches the cap; after LEARNED_FOR_MS the endpoint's defaults are back.
  answer = (items) => (items.length > 4 ? { status: 413, body: 'Payload Too Large. Max batch size is 4' } : items.map(ok));
  await pool.batch(balances(6), 50);
  assert.deepEqual([pool.stats()[0].maxBatch, pool.stats()[0].maxBatchLearned], [4, true]);
  pool.endpoints[0].learnedUntil = Date.now() - 1;
  assert.deepEqual([pool.stats()[0].maxBatch, pool.stats()[0].maxBatchLearned], [100, false]);
});

test("an endpoint with a cap of 1 gets single requests, never an array", async () => {
  const one = poolOf('on', [P('single.test', { maxBatch: 1 })], { keyed: false });
  pub['single.test'] = (items, single) => (single ? serve(items) : { status: 400, body: 'no batches' });
  await withHead(one);
  assert.deepEqual(results(await one.batch(balances(3), 3)), okResults(3));
  assert.deepEqual(
    log.map((p) => p.single),
    [true, true, true],
    'never an array',
  );
});

test("request size (nodies): a 403 page to a body larger than any the endpoint answered teaches its limit, with no cool-down; posts that fit still go there, a larger request goes elsewhere", async () => {
  const LIMIT = 3_000;
  const page = { status: 403, body: '<html><body><h1>403 Forbidden</h1> Request forbidden by administrative rules. </body></html>' };
  const waf = (items: Item[], single: boolean): Reply => (JSON.stringify(single ? items[0] : items).length > LIMIT ? page : serve(items));
  const pool = poolOf('on', [P('waf.test', { maxBatch: 100 }), P('big.test', { maxBatch: 100 })], { keyed: false });
  pub['waf.test'] = waf;
  pub['big.test'] = serve;
  for (const e of pool.endpoints) e.pacer.interval = 2; // this test is about sizes, not pace
  const bigEp = pool.endpoints[1];
  bigEp.coolUntil = Date.now() + 60_000; // everything goes to waf.test first
  // 40 balance reads, about 4.8 KB in one post: refused, the limit learned (half the body), sent again in posts that fit.
  assert.deepEqual(results(await pool.batch(at(HEAD - 10, 40), 50)), okResults(40));
  assert.deepEqual(
    log.map((p) => [p.host, p.items.length, p.bytes > LIMIT ? 'refused' : 'answered']),
    [
      ['waf.test', 40, 'refused'],
      ['waf.test', 20, 'answered'],
      ['waf.test', 20, 'answered'],
    ],
  );
  let s = statOf(pool, 'waf.test/rpc');
  assert.deepEqual([s.maxBatch, s.maxBatchLearned, s.maxBody, s.maxBodyLearned, s.cooldowns], [100, false, Math.floor(log[0].bytes / 2), true, 0]);
  assert.ok(log.slice(1).every((p) => p.bytes <= s.maxBody!), 'no post past the learned limit');
  // A single request larger than that (a Multicall3 aggregate3 of many calls) never goes there: the other endpoint answers.
  bigEp.coolUntil = 0;
  log.length = 0;
  const big = { method: 'eth_call', params: [{ to: `0x${'ca11'.repeat(10)}`, data: `0x82ad56cb${'00'.repeat(2_500)}` }, hex(HEAD - 10)] };
  pub['big.test'] = (items) => items.map((it) => ({ jsonrpc: '2.0', id: it.id, result: '0x01' }));
  for (let i = 0; i < 3; i++) {
    for (const e of pool.endpoints) e.pacer.next = 0;
    assert.deepEqual(results(await pool.batch([big], 1)), ['0x01']);
  }
  assert.deepEqual(hosts(), ['big.test', 'big.test', 'big.test']);
  // A default limit is respected from the start: nothing larger is ever sent.
  const nodies = poolOf('on', [P('nodies.test', { maxBody: 4_700 }), P('big.test')], { keyed: false });
  for (const e of nodies.endpoints) e.pacer.interval = 2;
  pub['nodies.test'] = waf;
  for (let i = 0; i < 3; i++) {
    for (const e of nodies.endpoints) e.pacer.next = 0;
    await nodies.batch([big], 1);
  }
  assert.ok(!hosts().includes('nodies.test'));
  assert.deepEqual([statOf(nodies, 'nodies.test/rpc').maxBody, statOf(nodies, 'nodies.test/rpc').maxBodyLearned], [4_700, false]);
  // A 403 page to a small body is a refusal, not a size limit: it cools down.
  const deny = poolOf('on', [P('deny.test'), P('big.test')], { keyed: false });
  pub['deny.test'] = () => page;
  pub['big.test'] = serve;
  assert.deepEqual(results(await deny.batch(at(HEAD - 10, 2), 2)), okResults(2));
  s = statOf(deny, 'deny.test/rpc');
  assert.deepEqual([s.cooldowns, s.maxBody, s.coolingMs > 50_000], [1, undefined, true]);
});

test("a public endpoint's error that is not about the request is asked elsewhere and cools it down; a keyed one's is the answer", async () => {
  const goneErr = { code: -32000, message: "Blast API is no longer available. Please update your integration to use Alchemy's API instead" };
  const pool = poolOf('on', [P('gone.test'), P('ok.test')], { keyed: false });
  pub['gone.test'] = (items) => items.map((it) => ({ jsonrpc: '2.0', id: it.id, error: goneErr }));
  pub['ok.test'] = serve;
  assert.deepEqual(results(await pool.batch(at(HEAD - 10, 2), 2)), okResults(2));
  assert.deepEqual(hosts(), ['gone.test', 'ok.test']);
  const gone = statOf(pool, 'gone.test/rpc');
  assert.equal(gone.cooldowns, 1);
  assert.ok(gone.coolingMs > 50_000, `cooling ${gone.coolingMs} ms`);
  // Another such post right after: twice as long (the answers that came back were no answers, so the streak goes on).
  pool.endpoints[0].coolUntil = 0;
  pool.endpoints[1].coolUntil = Date.now() + 100;
  log.length = 0;
  assert.deepEqual(results(await pool.batch(at(HEAD - 10, 1), 1)), okResults(1));
  assert.deepEqual(hosts(), ['gone.test', 'ok.test']);
  assert.equal(statOf(pool, 'gone.test/rpc').cooldowns, 2);
  assert.ok(statOf(pool, 'gone.test/rpc').coolingMs > 110_000, `cooling ${statOf(pool, 'gone.test/rpc').coolingMs} ms`);
  // An HTTP 429 cools a public endpoint down for 15 s (doubling with each in a row); a keyed one for 2 s.
  const busy = poolOf('on', [P('busy.test'), P('ok.test')], { keyed: false });
  pub['busy.test'] = () => ({ status: 429 });
  assert.deepEqual(results(await busy.batch(at(HEAD - 10, 1), 1)), okResults(1));
  assert.deepEqual(hosts(), ['busy.test', 'ok.test']);
  assert.ok(statOf(busy, 'busy.test/rpc').coolingMs > 10_000);
  // The same error from a keyed endpoint is its answer, as before.
  const keyed = poolOf('off', []);
  answer = (items) => items.map((it) => ({ jsonrpc: '2.0', id: it.id, error: goneErr }));
  const [k] = await keyed.batch(balances(1), 1);
  assert.deepEqual(k.error, goneErr);
  assert.equal(posts.length, 1);
});

test('a public default the user listed (RPC_URLS) is keyed, their choice, with the limits the defaults know', () => {
  const pool = poolOf('fallback', [P('pub-a.test', { maxBatch: 7, maxBody: 4_700 }), P('pub-b.test')], { urls: ['https://pub-a.test/rpc/'] });
  assert.deepEqual(
    pool.stats().map((s) => [s.endpoint, s.tier, s.maxBatch, s.maxBody]),
    [
      ['infura#1', 'keyed', 100, undefined],
      ['rpc#1', 'keyed', 7, 4_700],
      ['pub-b.test/rpc', 'public', 10, undefined],
    ],
  );
});

test('rpcStats: per endpoint its tier, posts and items, archive (default or learned), limits, cool-downs, and why for public ones', () => {
  rpc(1);
  const k = rpcStats().find((x) => x.chainId === 1 && x.endpoint === 'infura#1')!;
  assert.deepEqual(Object.keys(k).sort(), ['archive', 'calls', 'chainId', 'coolingMs', 'cooldowns', 'endpoint', 'items', 'maxBatch', 'maxBatchLearned', 'ratePerSec', 'tier'].sort());
  assert.deepEqual([k.tier, k.archive, k.maxBatch, k.maxBatchLearned], ['keyed', null, 100, false]);
  const p = poolOf('on', [P('arch.test', { historyFrom: 22_207_817 }), P('full.test', { archive: false, maxBatch: 50, maxBody: 4_700 })], { keyed: false });
  assert.deepEqual(
    p.stats().map(({ ratePerSec, ...rest }) => [ratePerSec, rest]),
    [
      [5, { chainId: 1, endpoint: 'arch.test/rpc', tier: 'public', calls: 0, items: 0, archive: true, historyFrom: 22_207_817, maxBatch: 10, maxBatchLearned: false, coolingMs: 0, cooldowns: 0, why: {} }],
      [
        5,
        { chainId: 1, endpoint: 'full.test/rpc', tier: 'public', calls: 0, items: 0, archive: false, maxBatch: 50, maxBatchLearned: false, maxBody: 4_700, maxBodyLearned: false, coolingMs: 0, cooldowns: 0, why: {} },
      ],
    ],
  );
  // Learned states: a keyed endpoint rate-limited lately, a public one lagging.
  const q = poolOf('fallback', [P('lag.test')]);
  q.endpoints[0].rate.cutAt = Date.now();
  q.endpoints[1].lagUntil = Date.now() + 5_000;
  const [ks, ps] = q.stats();
  assert.ok(ks.rateLimitedMs! > 25_000 && ks.rateLimitedMs! <= 30_000, String(ks.rateLimitedMs));
  assert.ok(ps.laggingMs! > 4_000 && ps.laggingMs! <= 5_000, String(ps.laggingMs));
});
