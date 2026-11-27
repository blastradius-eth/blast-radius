import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { bootTest, prepareEnv } from './helpers.ts';

const env = prepareEnv({ features: 'demo' });
after(env.cleanup);
await bootTest(env);

// A web directory of our own, with a secret next to it that must never be served.
const webDir = path.join(env.dir, 'web');
fs.mkdirSync(path.join(webDir, 'features', 'sub'), { recursive: true });
fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>shell</title>');
fs.writeFileSync(path.join(webDir, 'app.js'), 'export const app = 1;');
for (const f of ['b.js', 'a.js', 'demo.js', 'README.md', '.hidden.js', 'sub/c.js', 'notes.txt']) fs.writeFileSync(path.join(webDir, 'features', f), '// module');
fs.writeFileSync(path.join(env.dir, 'secret.txt'), 'TOP-SECRET');
fs.symlinkSync(path.join(env.dir, 'secret.txt'), path.join(webDir, 'link.txt'));

const { startServer } = await import('../src/server/server.ts');
const { isLoopbackHost, tokenEquals, parseCookies } = await import('../src/server/security.ts');

const API = 'api-token-0123456789abcdef-0123456789';
const ADMIN = 'admin-token-0123456789abcdef-0123456789';
const servers: http.Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: Parameters<typeof startServer>[0] & object) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir, ...opts });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}

type Res = { status: number; headers: http.IncomingHttpHeaders; body: string; json: any };
function call(port: number, method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown; raw?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    const headers: Record<string, string> = { ...(payload !== undefined && opts.raw === undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers };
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
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
      });
    });
    r.on('error', reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}
const until = async (cond: () => Promise<boolean>, ms = 5000) => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const open = await serve({ allowedHosts: ['blast.test'] });

test('core endpoints answer on an open (loopback, no token) server', async () => {
  const health = await call(open, 'GET', '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true, authRequired: false });
  assert.equal(health.headers['x-content-type-options'], 'nosniff');
  assert.equal(health.headers['cache-control'], 'no-store');
  assert.match(String(health.headers['content-security-policy']), /default-src 'self'.*frame-ancestors 'none'/);

  const chains = await call(open, 'GET', '/api/chains');
  assert.equal(chains.status, 200);
  assert.deepEqual(
    chains.json.map((c: { id: number }) => c.id),
    [1, 42161, 10, 8453, 137],
  );

  const stats = await call(open, 'GET', '/api/stats');
  assert.equal(stats.status, 200);
  assert.equal(stats.json.chainId, 1);
  assert.deepEqual(Object.keys(stats.json.byChain).sort(), ['1', '10', '137', '42161', '8453']);

  const presets = await call(open, 'GET', '/api/presets');
  assert.ok(presets.json.some((p: { id: string }) => p.id === 'vyper-2023'));

  const mods = await call(open, 'GET', '/api/web-modules');
  assert.deepEqual(mods.json, { modules: ['/features/demo.js'] }, 'BLAST_FEATURES=demo: only the demo module');
  const saved = process.env.BLAST_FEATURES;
  process.env.BLAST_FEATURES = '';
  try {
    const all = await call(open, 'GET', '/api/web-modules');
    assert.deepEqual(all.json, { modules: ['/features/a.js', '/features/b.js', '/features/demo.js'] }, 'sorted .js files only: no README, no subfolder, no dotfile');
  } finally {
    process.env.BLAST_FEATURES = saved;
  }

  const feats = await call(open, 'GET', '/api/features');
  assert.deepEqual(
    feats.json.features.map((f: { name: string; ok: boolean }) => [f.name, f.ok]),
    [['demo', true]],
  );
  assert.ok(feats.json.conditions.some((c: { key: string }) => c.key === 'demoPrefix'));
  assert.ok(!('file' in feats.json.features[0]), 'no server paths in the listing');
  // Documentation metadata for the query builder, job forms and an OpenAPI description.
  const demo = feats.json.conditions.find((c: { key: string }) => c.key === 'demoPrefix');
  assert.deepEqual([demo.fields, demo.help], [{ demoPrefix: {} }, null]);
  assert.equal(feats.json.jobTypes.find((t: { type: string }) => t.type === 'fetch').paramsSchema.type, 'object');
  const query = feats.json.routes.find((r: { method: string; path: string }) => r.method === 'POST' && r.path === '^\\/api\\/query$');
  assert.deepEqual([query.owner, query.write, query.rateLimit], ['core', false, 60]);
  assert.ok(feats.json.routes.some((r: { owner: string; path: string }) => r.owner === 'feature:demo' && r.path.includes('demo')));
  assert.deepEqual(
    feats.json.services.map((x: { id: string; kind: string; owner: string; job?: string; everyMs?: number }) => [x.id, x.kind, x.owner, x.job, x.everyMs]),
    [['core:prune-caches', 'schedule', 'core', 'prune-caches', 6 * 3600_000]],
    'the core keeps its caches bounded; the demo feature registers no service',
  );
  assert.deepEqual(feats.json.features[0].dependsOn, []);
});

test('POST /api/query: 400 on an empty query, 200 on a valid one, registered conditions accepted from the body', async () => {
  const empty = await call(open, 'POST', '/api/query', { body: {} });
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /Add at least one condition/);
  const none = await call(open, 'POST', '/api/query');
  assert.equal(none.status, 400, 'no body at all');
  const ok = await call(open, 'POST', '/api/query', { body: { compiler: '0.3.0', value: false } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.results, []);
  assert.deepEqual(ok.json.warnings, []);
  const viaFeature = await call(open, 'POST', '/api/query', { body: { demoPrefix: 'Nothing', value: false } });
  assert.equal(viaFeature.status, 200, 'a query whose only condition is registered');
  assert.equal(viaFeature.json.query.demoPrefix, 'Nothing');
  const bad = await call(open, 'POST', '/api/query', { body: { demoPrefix: 'N0pe', value: false } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /letters only/);
  const longRegex = await call(open, 'POST', '/api/query', { body: { sourceRegex: 'a'.repeat(301), value: false } });
  assert.equal(longRegex.status, 400);
  assert.match(longRegex.json.error, /sourceRegex: at most 300 characters/);
});

test('bodies must be JSON and small; wrong methods and unknown endpoints are clean errors', async () => {
  // Browser requests (Origin / Sec-Fetch-Site) must label JSON as JSON: a cross-site form can never reach a handler.
  const same = { origin: `http://127.0.0.1:${open}` };
  const form = await call(open, 'POST', '/api/query', { raw: 'compiler=0.3.0', headers: { 'content-type': 'application/x-www-form-urlencoded', ...same } });
  assert.equal(form.status, 415);
  const plain = await call(open, 'POST', '/api/query', { raw: '{"compiler":"0.3.0","value":false}', headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' } });
  assert.equal(plain.status, 415);
  // Scripts (neither header, e.g. curl -d) may send JSON under any Content-Type, or none.
  const curl = await call(open, 'POST', '/api/query', { raw: '{"compiler":"0.3.0","value":false}', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(curl.status, 200);
  assert.equal((await call(open, 'POST', '/api/query', { raw: '{"compiler":"0.3.0","value":false}' })).status, 200, 'no Content-Type at all');
  assert.equal((await call(open, 'POST', '/api/query', { raw: 'compiler=0.3.0', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 400, 'still has to be JSON');
  const big = await call(open, 'POST', '/api/query', { raw: JSON.stringify({ label: 'x'.repeat(300_000) }), headers: { 'content-type': 'application/json' } });
  assert.equal(big.status, 413);
  const broken = await call(open, 'POST', '/api/query', { raw: '{nope', headers: { 'content-type': 'application/json' } });
  assert.equal(broken.status, 400);
  const wrongMethod = await call(open, 'GET', '/api/query');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'POST');
  const unknown = await call(open, 'GET', '/api/nope');
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: 'No such endpoint' });
});

test('jobs over HTTP: start, poll to done, list, cancel, 404', async () => {
  const start = await call(open, 'POST', '/api/jobs', { body: { type: 'demo:count', params: { n: 3 } } });
  assert.equal(start.status, 202);
  const id = start.json.job.id;
  assert.match(id, /^[0-9a-f]{16}$/);
  await until(async () => (await call(open, 'GET', `/api/jobs/${id}`)).json.status === 'done');
  const job = (await call(open, 'GET', `/api/jobs/${id}`)).json;
  assert.deepEqual(job.result, { counted: 3 });
  assert.deepEqual(job.progress, { done: 3, total: 3, note: 'at 3' });
  const list = await call(open, 'GET', '/api/jobs?limit=5');
  assert.ok(list.json.jobs.some((j: { id: string }) => j.id === id));
  assert.ok(list.json.types.some((t: { type: string }) => t.type === 'fetch'));
  const cancel = await call(open, 'POST', `/api/jobs/${id}/cancel`);
  assert.equal(cancel.status, 200);
  assert.equal(cancel.json.job.status, 'done', 'a finished job stays finished');
  assert.equal((await call(open, 'GET', '/api/jobs/ffffffffffffffff')).status, 404);
  const invalid = await call(open, 'POST', '/api/jobs', { body: { type: 'fetch', params: { limit: -5 } } });
  assert.equal(invalid.status, 400);
  assert.match(invalid.json.error, /limit must be/);
  assert.equal((await call(open, 'POST', '/api/jobs', { body: { type: 'nope' } })).status, 400);
});

test('static files: the app shell, modules, SPA fallback, and no way out of web/', async () => {
  const shell = await call(open, 'GET', '/');
  assert.equal(shell.status, 200);
  assert.match(shell.body, /<title>shell<\/title>/);
  assert.match(String(shell.headers['content-type']), /text\/html/);
  const mod = await call(open, 'GET', '/features/a.js');
  assert.equal(mod.status, 200);
  assert.match(String(mod.headers['content-type']), /text\/javascript/);
  assert.equal((await call(open, 'GET', '/features/sub/c.js')).status, 200, 'subfolders are served (views/, drawer/, features/)');
  assert.match((await call(open, 'GET', '/some/app/route')).body, /shell/, 'paths without an extension get the app');
  assert.equal((await call(open, 'GET', '/missing.js')).status, 404, 'missing assets are a 404, not the app');
  assert.equal((await call(open, 'HEAD', '/app.js')).status, 200);
  for (const p of [
    '/../secret.txt',
    '/..%2fsecret.txt',
    '/%2e%2e/secret.txt',
    '/%2e%2e%2fsecret.txt',
    '/features/..%2f..%2f..%2fsecret.txt',
    '/features/%2e%2e/%2e%2e/secret.txt',
    '/..%5csecret.txt',
    '/link.txt',
    '/features/.hidden.js',
    '/%00',
    '/%E0%A4%A',
  ]) {
    const r = await call(open, 'GET', p);
    assert.doesNotMatch(r.body, /TOP-SECRET/, `${p} leaked the secret`);
    assert.ok([400, 404].includes(r.status) || /shell/.test(r.body), `${p}: ${r.status}`);
  }
  assert.equal((await call(open, 'POST', '/app.js')).status, 405);
});

test('feature routes and middleware run inside the core pipeline', async () => {
  const r = await call(open, 'GET', '/api/demo/ping');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { pong: true, via: 'none', stamped: 'yes' });
  assert.equal(r.headers['x-demo'], '1');
});

test('rate limits: 429 JSON with Retry-After, per route and per IP', async () => {
  // A plain local server (loopback, no proxy, no token) has none by default: one user on their own machine.
  for (let i = 0; i < 25; i++) assert.equal((await call(open, 'POST', '/api/index', { body: {} })).status, 400, `local request ${i + 1}`);
  // Behind a proxy (or with a token, or on a public address) they apply.
  const port = await serve({ trustProxy: true });
  for (let i = 0; i < 20; i++) assert.equal((await call(port, 'POST', '/api/index', { body: {} })).status, 400, `request ${i + 1}`);
  const limited = await call(port, 'POST', '/api/index', { body: {} });
  assert.equal(limited.status, 429);
  assert.match(limited.json.error, /at most 20 per minute for POST \/api\/index/);
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  assert.equal((await call(port, 'POST', '/api/query', { body: {} })).status, 400, 'other routes keep their own budget');
  for (let i = 0; i < 3; i++) assert.equal((await call(port, 'POST', '/api/demo/echo', { body: { i } })).status, 200);
  assert.equal((await call(port, 'POST', '/api/demo/echo', { body: {} })).status, 429, 'a feature route declares its own limit');
  const other = await serve({ trustProxy: true });
  assert.equal((await call(other, 'POST', '/api/demo/echo', { body: {} })).status, 200, 'limits are per server');
  // BLAST_RATE_LIMITS=on forces them on a local server too.
  const saved = process.env.BLAST_RATE_LIMITS;
  process.env.BLAST_RATE_LIMITS = 'on';
  try {
    const local = await serve({});
    for (let i = 0; i < 3; i++) await call(local, 'POST', '/api/demo/echo', { body: {} });
    assert.equal((await call(local, 'POST', '/api/demo/echo', { body: {} })).status, 429);
  } finally {
    process.env.BLAST_RATE_LIMITS = saved;
  }
});

/** Sign in through the form post; returns the session cookie (name=value). */
async function signIn(port: number, token: string): Promise<string> {
  const r = await call(port, 'POST', '/login', { raw: `token=${encodeURIComponent(token)}`, headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${port}` } });
  assert.equal(r.status, 303, r.body);
  const set = ([] as string[]).concat(r.headers['set-cookie'] ?? []);
  const session = set.find((c) => c.startsWith('blast_session='));
  assert.ok(session, 'a session cookie');
  return session.split(';')[0];
}

test('API token: bearer, session cookie from POST /login, health stays open, the app shell loads', async () => {
  const port = await serve({ apiToken: API });
  assert.equal((await call(port, 'GET', '/api/health')).status, 200);
  const anon = await call(port, 'GET', '/api/stats');
  assert.equal(anon.status, 401);
  assert.match(String(anon.headers['www-authenticate']), /^Bearer/);
  assert.match(anon.json.error, /sign in at \/login/);
  assert.equal((await call(port, 'GET', '/api/stats', { headers: { authorization: 'Bearer wrong-token' } })).status, 401);
  assert.equal((await call(port, 'GET', '/api/stats', { headers: { authorization: `Bearer ${API}` } })).status, 200);
  assert.equal((await call(port, 'GET', '/api/stats', { headers: { cookie: `blast_token=${API}` } })).status, 401, 'a cookie holding the raw token is not accepted any more');
  assert.equal((await call(port, 'GET', '/api/nope')).status, 401, 'unknown API paths need the token too');
  assert.equal((await call(port, 'GET', '/')).status, 200, 'static files are public');

  // GET /login is a form; a token in the URL is never used and is redirected out of the address bar.
  const form = await call(port, 'GET', '/login');
  assert.equal(form.status, 200);
  assert.match(form.body, /<form method="post" action="\/login">/);
  const inUrl = await call(port, 'GET', `/login?token=${API}`);
  assert.equal(inUrl.status, 303);
  assert.equal(inUrl.headers.location, '/login?moved=1');
  assert.equal(inUrl.headers['set-cookie'], undefined, 'no session from a URL token');
  const bad = await call(port, 'POST', '/login', { raw: 'token=nope', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(bad.status, 401);
  assert.doesNotMatch(bad.body, /nope/, 'the input is not reflected');

  const login = await call(port, 'POST', '/login', { raw: `token=${API}`, headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' } });
  assert.equal(login.status, 303);
  assert.equal(login.headers.location, '/');
  const cookies = ([] as string[]).concat(login.headers['set-cookie'] ?? []);
  const session = cookies.find((c) => c.startsWith('blast_session='))!;
  assert.ok(session);
  assert.doesNotMatch(session, new RegExp(API), 'the cookie never holds the token');
  for (const attr of ['HttpOnly', 'SameSite=Strict', 'Path=/']) assert.ok(session.includes(attr), attr);
  assert.ok(cookies.some((c) => /^blast_token=; .*Max-Age=0/.test(c)), 'the old raw-token cookie is cleared');
  const cookie = session.split(';')[0];
  assert.equal((await call(port, 'GET', '/api/stats', { headers: { cookie: `other=1; ${cookie}` } })).status, 200);
  const json = await call(port, 'POST', '/login', { body: { token: API } });
  assert.equal(json.status, 200, 'scripts may post JSON');
  assert.deepEqual(json.json, { ok: true, admin: true });

  // /logout revokes the session on the server: the cookie stops working even if a copy is replayed.
  const out = await call(port, 'GET', '/logout', { headers: { cookie } });
  assert.match(String(out.headers['set-cookie']), /blast_session=; .*Max-Age=0/);
  const replay = await call(port, 'GET', '/api/stats', { headers: { cookie } });
  assert.equal(replay.status, 401);
  assert.match(replay.json.error, /session expired or was signed out/);

  // Sessions belong to the token they were made with: another server (another token) does not take them.
  const other = await serve({ apiToken: `${API}-rotated` });
  assert.equal((await call(other, 'GET', '/api/stats', { headers: { cookie: await signIn(port, API) } })).status, 401);
});

test('cookie-authenticated state changes must be same-origin; cross-site writes are refused for everyone', async () => {
  const port = await serve({ apiToken: API });
  const q = { compiler: '0.3.0', value: false };
  const cookie = await signIn(port, API);
  assert.equal((await call(port, 'POST', '/api/query', { body: q, headers: { cookie } })).status, 403, 'no evidence of origin');
  assert.equal((await call(port, 'POST', '/api/query', { body: q, headers: { cookie, 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await call(port, 'POST', '/api/query', { body: q, headers: { cookie, origin: `http://127.0.0.1:${port}` } })).status, 200);
  assert.equal((await call(port, 'POST', '/api/query', { body: q, headers: { cookie, referer: `http://127.0.0.1:${port}/` } })).status, 200);
  assert.equal((await call(port, 'POST', '/api/query', { body: q, headers: { cookie, origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call(port, 'POST', '/api/query', { body: q, headers: { cookie, 'sec-fetch-site': 'same-site' } })).status, 403);
  assert.equal((await call(port, 'POST', '/api/query', { body: q, headers: { authorization: `Bearer ${API}` } })).status, 200, 'bearer clients need no origin');
  assert.equal(
    (await call(port, 'POST', '/api/query', { body: q, headers: { authorization: `Bearer ${API}`, 'sec-fetch-site': 'cross-site' } })).status,
    403,
    'a browser request from another site is refused even with a token',
  );
  assert.equal((await call(open, 'POST', '/api/query', { body: q, headers: { origin: 'http://evil.example' } })).status, 403, 'and on servers without a token');
  assert.equal(
    (await call(open, 'POST', '/api/query', { body: q, headers: { 'sec-fetch-site': 'same-origin', origin: `https://127.0.0.1:${open}` } })).status,
    200,
    'Sec-Fetch-Site decides when present (an https proxy in front changes the scheme the browser sees)',
  );
  assert.equal((await call(open, 'GET', '/api/health', { headers: { origin: 'http://evil.example' } })).status, 200, 'reads are not affected');
});

test('admin token: write routes need it; queries and reads do not', async () => {
  const port = await serve({ apiToken: API, adminToken: ADMIN });
  const job = { type: 'demo:count', params: { n: 1 } };
  const api = { authorization: `Bearer ${API}` };
  const admin = { authorization: `Bearer ${ADMIN}` };
  const denied = await call(port, 'POST', '/api/jobs', { body: job, headers: api });
  assert.equal(denied.status, 403);
  assert.match(denied.json.error, /admin token/);
  assert.equal((await call(port, 'POST', '/api/index', { body: {}, headers: api })).status, 403);
  assert.equal((await call(port, 'POST', '/api/query', { body: { compiler: '0.3.0', value: false }, headers: api })).status, 200, 'POST /api/query is not a write');
  assert.equal((await call(port, 'GET', '/api/jobs', { headers: api })).status, 200);
  assert.equal((await call(port, 'POST', '/api/jobs', { body: job, headers: admin })).status, 202, 'the admin token writes');
  assert.equal((await call(port, 'GET', '/api/stats', { headers: admin })).status, 200, 'and also reads');
  const viaCookie = await call(port, 'POST', '/api/jobs', { body: { type: 'demo:count', params: { n: 2 } }, headers: { cookie: await signIn(port, ADMIN), 'sec-fetch-site': 'same-origin' } });
  assert.equal(viaCookie.status, 202);
  const apiSession = await signIn(port, API);
  assert.equal((await call(port, 'POST', '/api/jobs', { body: job, headers: { cookie: apiSession, 'sec-fetch-site': 'same-origin' } })).status, 403, 'an API-token session cannot write');
  const adminOnly = await serve({ adminToken: ADMIN });
  assert.equal((await call(adminOnly, 'GET', '/api/stats')).status, 200, 'without an API token, reads stay open');
  assert.equal((await call(adminOnly, 'POST', '/api/jobs', { body: job })).status, 401, 'but writes need the admin token');
});

test('DNS rebinding guard: a loopback server answers only to loopback Host names (and allowed ones)', async () => {
  assert.equal((await call(open, 'GET', '/api/health', { headers: { host: 'evil.example:8080' } })).status, 403);
  assert.equal((await call(open, 'GET', '/', { headers: { host: 'evil.example' } })).status, 403);
  for (const host of [`localhost:${open}`, `127.0.0.1:${open}`, `[::1]:${open}`, 'app.localhost', 'blast.test:80']) assert.equal((await call(open, 'GET', '/api/health', { headers: { host } })).status, 200, host);
});

test('binding beyond loopback without a token is refused', async () => {
  await assert.rejects(startServer({ port: 0, host: '0.0.0.0', apiToken: undefined, webDir }), /Refusing to listen on 0\.0\.0\.0.*BLAST_API_TOKEN/s);
  await assert.rejects(startServer({ port: 0, host: '::', apiToken: undefined, webDir }), /Refusing to listen/);
  for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['0.0.0.0', '::', '192.168.1.10', 'example.com', '10.0.0.1']) assert.equal(isLoopbackHost(h), false, h);
});

test('helpers: constant-time token compare and cookie parsing', () => {
  assert.equal(tokenEquals('abc', 'abc'), true);
  assert.equal(tokenEquals('abc', 'abd'), false);
  assert.equal(tokenEquals('abc', 'abcd'), false);
  assert.deepEqual(parseCookies('a=1; blast_token=x%3Dy; junk'), { a: '1', blast_token: 'x=y' });
});
