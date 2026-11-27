/**
 * watch over HTTP: every /api/watch route through a real server (ephemeral port): validation, bounds, auth, rate
 * limits, secrets never listed, and the route metadata the ops feature turns into OpenAPI. No network: the scheduler
 * is off (BLAST_WATCH_SCHEDULER=off), values are cached, and the one webhook that is sent goes to a local receiver.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'watch', featuresDir, env: { BLAST_WATCH_SCHEDULER: 'off', BLAST_WATCH_WEBHOOK_BACKOFF_MS: '1' } });
after(env.cleanup);
const { d } = await bootTest(env);

const { startServer } = await import('../src/server/server.ts');
const services = await import('../src/core/services.ts');
const jobs = await import('../src/core/jobs.ts');
const store = await import('../src/features/watch/store.ts');
const hooks = await import('../src/features/watch/webhooks.ts');
const { rpc } = await import('../src/sources/rpc.ts');

// Webhook host names are resolved once when saved: answer from a table here (no network).
const DNS: Record<string, string[]> = { 'hooks.example.org': ['93.184.216.34'], 'inside.example.org': ['10.1.2.3'] };
hooks.setResolverForTests(async (host) => {
  const a = DNS[host];
  if (!a) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return a;
});
after(() => hooks.setResolverForTests(null));

const pool = rpc(1);
const realRpc = { batch: pool.batch, block: pool.block, blockNumber: pool.blockNumber };
const realFetch = globalThis.fetch;
const fail = (what: string) => async () => {
  throw new Error(`${what}: not mocked`);
};
pool.batch = fail('rpc batch');
pool.block = fail('rpc block');
pool.blockNumber = fail('rpc blockNumber');
globalThis.fetch = (async () => {
  throw new Error('fetch: not mocked');
}) as typeof fetch;

const NOW = Math.floor(Date.now() / 1000);
const A = `0x${'a'.repeat(40)}`;
const B = `0x${'b'.repeat(40)}`;
for (const [a, name, usd] of [
  [A, 'PoolA', 10_000],
  [B, '<script>alert(1)</script>', 20_000],
] as const) {
  seedContract(d, { chain: 1, address: a, name, sources: `S-${a}`, code: `H-${a}` });
  d.prepare("INSERT INTO features(chain_id, address, feature) VALUES (1, ?, 'test:http')").run(a);
  d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, 20000000, ?, 0, ?, ?, ?)').run(a, usd, '[]', NOW, NOW - 60);
}

const API = 'api-token-0123456789abcdef-0123456789';
const ADMIN = 'admin-token-0123456789abcdef-0123456789';
const servers: http.Server[] = [];
after(async () => {
  await services.stopServices('test over');
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  Object.assign(pool, realRpc);
  globalThis.fetch = realFetch;
});
async function serve(opts: Record<string, unknown> = {}) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, ...opts });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}

type Res = { status: number; headers: http.IncomingHttpHeaders; json: any; body: string };
function call(port: number, method: string, p: string, opts: { body?: unknown; token?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(payload ? { 'content-type': 'application/json' } : {}), ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers };
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let json: any = null;
        try {
          json = JSON.parse(body);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json, body });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

let port = 0;
let listId = 0;

test('watchlists: create (validated), read, change, run now, runs, delete', async () => {
  port = await serve();
  const bad: [unknown, RegExp][] = [
    [{}, /name is required/],
    [{ name: 'x' }, /query is required/],
    [{ name: 'x', query: { features: ['test:http'] }, interval: '1m' }, /at least 5m/],
    [{ name: 'x', query: { features: ['test:http'] }, interval: 'soon' }, /duration like/],
    [{ name: 'x', query: { features: ['test:http'], mystery: true } }, /Unknown query field/],
    [{ name: 'x', query: { compiler: 'x'.repeat(201) } }, /at most 200 characters/],
    [{ name: 'x', query: {} }, /Add at least one condition/],
    [{ name: 'x', query: { features: ['test:http'] }, rules: { minUsd: -5 } }, /rules.minUsd/],
    [{ name: 'x', query: { features: ['test:http'] }, webhookIds: [42] }, /no webhook 42/],
    [{ name: 'x'.repeat(121), query: { features: ['test:http'] } }, /at most 120/],
    [{ name: 'x', query: { features: ['test:http'] }, admin: true }, /unknown field "admin"/],
    [[1, 2], /JSON object/],
  ];
  for (const [body, re] of bad) {
    const r = await call(port, 'POST', '/api/watch/lists', { body });
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(r.json.error, re);
  }
  const created = await call(port, 'POST', '/api/watch/lists', { body: { name: 'HTTP pools', query: { features: ['test:http'], minUsd: 500, block: 17802130 } } });
  assert.equal(created.status, 201);
  const l = created.json.list;
  listId = l.id;
  assert.deepEqual([l.name, l.interval, l.enabled, l.rules.minUsd, l.query.block, l.chains, l.unread, l.lastStatus], ['HTTP pools', '6h', true, 500, undefined, [1], 0, null]);
  assert.equal(created.json.job, null, 'runNow not asked');

  const all = await call(port, 'GET', '/api/watch/lists');
  assert.deepEqual(
    all.json.lists.map((x: { id: number }) => x.id),
    [listId],
  );
  assert.equal(all.json.limits.minIntervalSec, 300);
  const one = await call(port, 'GET', `/api/watch/lists/${listId}`);
  assert.deepEqual([one.status, one.json.runs], [200, []]);
  for (const p of ['/api/watch/lists/999', '/api/watch/lists/abc', '/api/watch/lists/1/2', `/api/watch/lists/${'9'.repeat(10)}`, '/api/watch/runs/77']) assert.equal((await call(port, 'GET', p)).status, 404, p);

  const changed = await call(port, 'PATCH', `/api/watch/lists/${listId}`, { body: { name: 'Renamed', interval: '1h', rules: { changePct: 'off' } } });
  assert.equal(changed.status, 200);
  assert.deepEqual([changed.json.list.name, changed.json.list.interval, changed.json.list.rules.changePct, changed.json.list.rules.minUsd], ['Renamed', '1h', null, 500]);
  assert.equal((await call(port, 'PATCH', `/api/watch/lists/${listId}`, { body: { runNow: true } })).status, 400);
  assert.equal((await call(port, 'PATCH', '/api/watch/lists/999', { body: { name: 'x' } })).status, 404);

  const started = await call(port, 'POST', `/api/watch/lists/${listId}/run`, { body: {} });
  assert.equal(started.status, 202);
  assert.equal(started.json.job.type, 'watch:run');
  const done = await jobs.waitForJob(started.json.job.id, 10_000);
  assert.deepEqual([done.status, (done.result as { status: string }).status], ['done', 'baseline']);
  const runs = await call(port, 'GET', `/api/watch/lists/${listId}/runs?limit=5`);
  assert.equal(runs.json.runs.length, 1);
  const r0 = runs.json.runs[0];
  assert.deepEqual([r0.status, r0.trigger, r0.deployments, r0.jobId], ['baseline', 'manual', 2, started.json.job.id]);
  assert.match(r0.commitmentId, /^[0-9a-f]{16}$/);
  const detail = await call(port, 'GET', `/api/watch/runs/${r0.id}`);
  assert.deepEqual([detail.json.run.id, detail.json.alerts, detail.json.deliveries], [r0.id, [], []]);
  assert.equal((await call(port, 'GET', `/api/watch/lists/${listId}/runs?limit=0`)).status, 400);
  assert.equal((await call(port, 'GET', `/api/watch/lists/${listId}/runs?limit=101`)).status, 400);
  assert.equal((await call(port, 'GET', `/api/watch/lists/${listId}/runs?before=x`)).status, 400);
  assert.equal((await call(port, 'POST', '/api/watch/lists/999/run', { body: {} })).status, 404);

  const withRun = await call(port, 'POST', '/api/watch/lists', { body: { name: 'Run at once', query: { features: ['test:http'] }, runNow: true, enabled: true } });
  assert.equal(withRun.json.job.type, 'watch:run');
  await jobs.waitForJob(withRun.json.job.id, 10_000);
  const del = await call(port, 'DELETE', `/api/watch/lists/${withRun.json.list.id}`);
  assert.deepEqual([del.status, del.json], [200, { ok: true }]);
  assert.equal((await call(port, 'DELETE', `/api/watch/lists/${withRun.json.list.id}`)).status, 404);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM watch_runs WHERE watch_id = ?').get(withRun.json.list.id)!.n, 0, 'its runs went too');

  // "Run it now" is an explicit request: honoured when the list does not run on a schedule too.
  const paused = await call(port, 'POST', '/api/watch/lists', { body: { name: 'Paused, run once', query: { features: ['test:http'] }, runNow: true, enabled: false } });
  assert.equal(paused.status, 201);
  assert.equal(paused.json.list.enabled, false);
  assert.equal(paused.json.job?.type, 'watch:run', 'the baseline run started although the schedule is off');
  await jobs.waitForJob(paused.json.job.id, 10_000);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM watch_runs WHERE watch_id = ? AND status = 'baseline'").get(paused.json.list.id)!.n, 1);
  assert.equal((await call(port, 'DELETE', `/api/watch/lists/${paused.json.list.id}`)).status, 200);
});

test('alerts: unread first, filters, bounded pages, mark read, count', async () => {
  const ids: number[] = [];
  for (let i = 0; i < 7; i++) ids.push(store.insertAlert({ watchId: listId, runId: null, kind: i % 2 ? 'gone' : 'new-match', chainId: 1, address: i % 2 ? A : B, details: { usd: i, name: '<b>x</b>' } }));
  ids.push(store.insertAlert({ watchId: null, runId: null, kind: 'discovery', chainId: 1, address: null, details: { newVerified: 1 } }));
  const count = await call(port, 'GET', '/api/watch/alerts/count');
  assert.deepEqual(count.json, { unread: 8, byKind: { 'new-match': 4, gone: 3, discovery: 1 } });

  assert.equal((await call(port, 'POST', '/api/watch/alerts/read', { body: { ids: [ids[7], ids[6]] } })).json.updated, 2);
  const page = await call(port, 'GET', '/api/watch/alerts?limit=3');
  assert.deepEqual([page.json.total, page.json.unread, page.json.alerts.length], [8, 6, 3]);
  assert.ok(page.json.alerts.every((a: { readAt: number | null }) => a.readAt === null), 'unread first');
  assert.equal(page.json.alerts[0].details.name, '<b>x</b>', 'JSON keeps text as it is; the web module escapes it');
  const last = await call(port, 'GET', '/api/watch/alerts?limit=3&offset=6');
  assert.ok(last.json.alerts.every((a: { readAt: number | null }) => a.readAt !== null), 'read ones last');
  const kind = await call(port, 'GET', `/api/watch/alerts?kind=gone&unread=1&watch=${listId}`);
  assert.deepEqual(
    [kind.json.total, [...new Set(kind.json.alerts.map((a: { kind: string }) => a.kind))]],
    [3, ['gone']],
  );
  assert.equal((await call(port, 'GET', `/api/watch/alerts?address=${A}&chain=ethereum`)).json.total, 3);
  for (const q of ['kind=bogus', 'limit=0', 'limit=201', 'offset=100001', 'offset=-1', 'watch=x', 'unread=maybe', 'address=0x12'])
    assert.equal((await call(port, 'GET', `/api/watch/alerts?${q}`)).status, 400, q);

  for (const body of [{}, { ids: 'x' }, { ids: [0] }, { ids: Array.from({ length: 501 }, (_, i) => i + 1) }, { ids: [1], all: true }, { all: true, kind: 'bogus' }, { all: false }, { what: 1 }])
    assert.equal((await call(port, 'POST', '/api/watch/alerts/read', { body })).status, 400, JSON.stringify(body).slice(0, 60));
  const readGone = await call(port, 'POST', '/api/watch/alerts/read', { body: { all: true, kind: 'gone', watch: listId } });
  assert.deepEqual([readGone.json.updated, readGone.json.unread], [3, 3]);
  const readAll = await call(port, 'POST', '/api/watch/alerts/read', { body: { all: true } });
  assert.deepEqual([readAll.json.updated, readAll.json.unread], [3, 0]);
  assert.deepEqual((await call(port, 'GET', '/api/watch/alerts/count')).json, { unread: 0, byKind: {} });
  const list = (await call(port, 'GET', '/api/watch/lists')).json.lists.find((x: { id: number }) => x.id === listId);
  assert.equal(list.unread, 0);
});

test('webhooks: https only, the secret shown once (create, rotate) and never listed, URL masked; test send; deliveries', async () => {
  for (const url of [
    'http://hooks.example.org/x',
    'https://127.0.0.1/x',
    'https://user:pw@hooks.example.org/',
    'not a url',
    'https://localhost/x',
    'https://localhost./x',
    'https://metadata.google.internal./computeMetadata/v1/',
    'https://inside.example.org/x',
    'https://nowhere.example.org/x',
  ])
    assert.equal((await call(port, 'POST', '/api/watch/webhooks', { body: { url } })).status, 400, url);
  assert.equal((await call(port, 'POST', '/api/watch/webhooks', { body: { url: 'https://hooks.example.org/x', secret: 'mine' } })).status, 400, 'no unknown fields (no caller-chosen secret)');
  const created = await call(port, 'POST', '/api/watch/webhooks', { body: { url: 'https://hooks.example.org/services/T0/B0/TOKENabcd', name: 'Team', watchIds: [listId] } });
  assert.equal(created.status, 201);
  const { webhook, secret, signing } = created.json;
  assert.match(secret, /^whsec_/);
  assert.equal(webhook.url, 'https://hooks.example.org/…abcd');
  assert.equal(webhook.host, 'hooks.example.org');
  assert.deepEqual(webhook.watchIds, [listId]);
  assert.match(signing.signature, /HMAC-SHA256\(secret, "<X-Blast-Delivery>.<X-Blast-Timestamp>.<raw body>"\)/);
  const listed = await call(port, 'GET', '/api/watch/webhooks');
  assert.ok(!listed.body.includes(secret) && !listed.body.includes('TOKENabcd'), 'no secret, no full URL');
  assert.ok(!JSON.stringify(d.prepare('SELECT * FROM watch_webhooks').all()).includes('TOKENabcd'), 'the database holds the URL encrypted, not in clear');
  assert.equal((await call(port, 'PATCH', `/api/watch/webhooks/${webhook.id}`, { body: { url: 'https://inside.example.org/x' } })).status, 400, 'a new URL is checked too');
  assert.deepEqual((await call(port, 'GET', `/api/watch/lists/${listId}`)).json.list.webhookIds, [webhook.id]);

  const rotated = await call(port, 'POST', `/api/watch/webhooks/${webhook.id}/rotate`, { body: {} });
  assert.match(rotated.json.secret, /^whsec_/);
  assert.notEqual(rotated.json.secret, secret);
  const patched = await call(port, 'PATCH', `/api/watch/webhooks/${webhook.id}`, { body: { name: 'Team 2', enabled: false } });
  assert.deepEqual([patched.json.webhook.name, patched.json.webhook.enabled], ['Team 2', false]);
  assert.equal((await call(port, 'PATCH', `/api/watch/webhooks/${webhook.id}`, { body: { secret: 'x' } })).status, 400);
  assert.equal((await call(port, 'PATCH', '/api/watch/webhooks/999', { body: { name: 'x' } })).status, 404);
  assert.equal((await call(port, 'POST', '/api/watch/webhooks', { body: { url: 'https://hooks.example.invalid/y', watchIds: [999] } })).status, 404);

  // A test send to a local receiver (private targets allowed for this test only).
  const got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ headers: req.headers, body });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', () => r()));
  process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE = '1';
  try {
    const local = await call(port, 'POST', '/api/watch/webhooks', { body: { url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/in` } });
    assert.equal(local.status, 201);
    const sent = await call(port, 'POST', `/api/watch/webhooks/${local.json.webhook.id}/test`, { body: {} });
    assert.deepEqual([sent.status, sent.json.delivery.status, sent.json.delivery.httpStatus, sent.json.delivery.event], [200, 'ok', 204, 'blast-radius.test']);
    assert.equal(got.length, 1);
    const crypto = await import('node:crypto');
    const ts = String(got[0].headers['x-blast-timestamp']);
    const id = String(got[0].headers['x-blast-delivery']);
    assert.equal(got[0].headers['x-blast-signature'], `sha256=${crypto.createHmac('sha256', local.json.secret).update(`${id}.${ts}.${got[0].body}`).digest('hex')}`);
    assert.equal(JSON.parse(got[0].body).delivery, id);
    const log = await call(port, 'GET', `/api/watch/deliveries?webhook=${local.json.webhook.id}`);
    assert.deepEqual(
      log.json.deliveries.map((x: { status: string; event: string }) => [x.status, x.event]),
      [['ok', 'blast-radius.test']],
    );
    assert.ok(!log.body.includes(local.json.secret));
    assert.equal((await call(port, 'DELETE', `/api/watch/webhooks/${local.json.webhook.id}`)).status, 200);
  } finally {
    delete process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE;
    await new Promise((r) => receiver.close(r));
  }
  for (const q of ['webhook=x', 'limit=0', 'limit=500', 'run=-1']) assert.equal((await call(port, 'GET', `/api/watch/deliveries?${q}`)).status, 400, q);
  assert.equal((await call(port, 'POST', '/api/watch/webhooks/999/test', { body: {} })).status, 404);
  assert.equal((await call(port, 'DELETE', `/api/watch/webhooks/${webhook.id}`)).status, 200);
  assert.deepEqual((await call(port, 'GET', `/api/watch/lists/${listId}`)).json.list.webhookIds, [], 'deleting unlinks');
});

test('settings: discovery is off everywhere by default; PUT merges one chain and validates', async () => {
  const s = await call(port, 'GET', '/api/watch/settings');
  assert.ok(Object.values(s.json.discovery.chains).every((c: any) => c.enabled === false));
  assert.deepEqual(s.json.scheduler, { tickMs: 60_000, off: true });
  // Where each chain's discovery would list contracts now: Blockscout on Ethereum, Sourcify on Base (no key here).
  assert.deepEqual([s.json.sources['1'].via, s.json.sources['8453'].via, s.json.sources['8453'].everyMin], ['blockscout', 'sourcify', 60]);
  const put = await call(port, 'PUT', '/api/watch/settings', { body: { discovery: { chains: { base: { enabled: true, maxFetch: 5 } } } } });
  assert.equal(put.status, 200);
  assert.deepEqual([put.json.discovery.chains['8453'].enabled, put.json.discovery.chains['8453'].maxFetch, put.json.discovery.chains['1'].enabled], [true, 5, false]);
  for (const body of [{ discovery: { chains: { 1: { maxPages: 99 } } } }, { discovery: { chains: { nowhere: {} } } }, { other: 1 }, { discovery: { chains: { 1: { enabled: 1 } } } }])
    assert.equal((await call(port, 'PUT', '/api/watch/settings', { body })).status, 400, JSON.stringify(body));
});

test('names: control, zero-width and bidi characters are stored as spaces (watchlists, webhooks, and names an earlier version stored)', async () => {
  const evil = 'evil‮RTL\u009bname\u001b[31m⁦x⁩';
  const l = await call(port, 'POST', '/api/watch/lists', { body: { name: evil, query: { features: ['test:http'] }, enabled: false } });
  assert.equal(l.status, 201);
  assert.equal(l.json.list.name, 'evil RTL name [31m x');
  const renamed = await call(port, 'PATCH', `/api/watch/lists/${l.json.list.id}`, { body: { name: '‭‮' } });
  assert.equal(renamed.json.list.name, 'evil RTL name [31m x', 'a name that is nothing but controls is no name: kept');
  const h = await call(port, 'POST', '/api/watch/webhooks', { body: { url: 'https://hooks.example.org/n', name: `Team‮​42` } });
  assert.equal(h.json.webhook.name, 'Team 42');
  // Names stored before this rule: migration 132 rewrites them the same way.
  d.prepare('UPDATE watch_lists SET name = ? WHERE id = ?').run(evil, l.json.list.id);
  d.prepare('UPDATE watch_webhooks SET name = ? WHERE id = ?').run('‮', h.json.webhook.id);
  store.migratePlainNames(d);
  assert.equal((await call(port, 'GET', `/api/watch/lists/${l.json.list.id}`)).json.list.name, 'evil RTL name [31m x');
  assert.equal((await call(port, 'GET', '/api/watch/webhooks')).json.webhooks.find((x: { id: number }) => x.id === h.json.webhook.id).name, `webhook ${h.json.webhook.id}`);
  await call(port, 'DELETE', `/api/watch/webhooks/${h.json.webhook.id}`);
  await call(port, 'DELETE', `/api/watch/lists/${l.json.list.id}`);
});

test('auth: reads need the API token, writes the admin token', async () => {
  const p = await serve({ apiToken: API, adminToken: ADMIN });
  assert.equal((await call(p, 'GET', '/api/watch/lists')).status, 401);
  assert.equal((await call(p, 'GET', '/api/watch/alerts/count')).status, 401, 'not public');
  assert.equal((await call(p, 'GET', '/api/watch/lists', { token: API })).status, 200);
  const body = { name: 'Tokened', query: { features: ['test:http'] } };
  assert.equal((await call(p, 'POST', '/api/watch/lists', { body, token: API })).status, 403);
  assert.equal((await call(p, 'PUT', '/api/watch/settings', { body: {}, token: API })).status, 403);
  assert.equal((await call(p, 'POST', `/api/watch/lists/${listId}/run`, { body: {}, token: API })).status, 403);
  const ok = await call(p, 'POST', '/api/watch/lists', { body, token: ADMIN });
  assert.equal(ok.status, 201);
  assert.equal((await call(p, 'DELETE', `/api/watch/lists/${ok.json.list.id}`, { token: ADMIN })).status, 200);
  // Cross-site writes are refused whatever the token.
  assert.equal((await call(p, 'POST', '/api/watch/alerts/read', { body: { all: true }, token: ADMIN, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
});

test('rate limits apply to the expensive write routes on servers others can reach', async () => {
  const p = await serve({ trustProxy: true });
  const statuses: number[] = [];
  for (let i = 0; i < 21; i++) statuses.push((await call(p, 'POST', '/api/watch/webhooks', { body: {}, headers: { 'x-forwarded-for': '203.0.113.9' } })).status);
  assert.deepEqual([statuses.slice(0, 20).every((s) => s === 400), statuses[20]], [true, 429]);
});

test('route metadata: every watch route is documented (describe + schemas) for GET /api/features and the OpenAPI export', async () => {
  const f = await call(port, 'GET', '/api/features');
  const mine = f.json.routes.filter((r: { owner: string }) => r.owner === 'feature:watch');
  assert.ok(mine.length >= 20, `${mine.length} routes`);
  for (const r of mine) {
    assert.ok(r.describe, r.path);
    assert.ok(r.response || r.body, `${r.method} ${r.path} has a schema`);
    assert.equal(r.write, r.method !== 'GET', `${r.method} ${r.path}`);
    assert.equal(r.public, false);
    assert.match(r.path, /^\^\(\?=\\\/api\\\/watch/);
  }
  const jobTypes = f.json.jobTypes.filter((t: { type: string }) => t.type.startsWith('watch:'));
  assert.deepEqual(jobTypes.map((t: { type: string }) => t.type).sort(), ['watch:deliver', 'watch:discover', 'watch:run', 'watch:tick']);
  assert.ok(jobTypes.every((t: { paramsSchema: unknown }) => t.paramsSchema));
  const mineSvc = f.json.services.filter((s: { owner: string }) => s.owner === 'feature:watch');
  assert.deepEqual(
    mineSvc.map((s: { id: string; kind: string }) => [s.id, s.kind]).sort(),
    [
      ['watch:scheduler', 'service'],
      ['watch:sender', 'service'],
    ],
    'the scheduler is a service: no schedule waits for the shared scheduled lane',
  );
});
