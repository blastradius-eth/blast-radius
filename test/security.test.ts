import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { REPO, bootTest, prepareEnv } from './helpers.ts';

// Route-based auth, feature route namespaces, public routes, sign-in throttling, the rate limiter, feature
// middleware isolation, streamed responses, 5xx bodies and the process guards.
const env = prepareEnv({ features: 'none' });
after(env.cleanup);
await bootTest(env);

const reg = await import('../src/core/registry.ts');
const { startServer, MIN_PUBLIC_TOKEN } = await import('../src/server/server.ts');
const { RateLimiter, ipKey } = await import('../src/server/security.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { etherscan } = await import('../src/sources/etherscan.ts');
const { isEntryPoint } = await import('../src/cli.ts');

const webDir = path.join(env.dir, 'web');
fs.mkdirSync(webDir, { recursive: true });
fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>shell</title>');

const API = 'a'.repeat(40);
const ADMIN = 'b'.repeat(40);

// A feature's routes and middleware, registered the way its index.ts would (owner feature:zzsec).
reg.beginOwner('feature:zzsec');
try {
  reg.registerRoutes([
    { method: 'GET', path: /^\/api\/zzsec\/secret$/, handler: (ctx) => ctx.send(200, { data: 'feature-only data', auth: ctx.auth }) },
    { method: 'POST', path: /^\/api\/zzsec\/write$/, handler: (ctx) => ctx.send(200, { wrote: true }) },
    // A top-level alternation: stored so that both alternatives stay under /api/zzsec.
    { method: 'GET', path: /^\/api\/zzsec\/a|\/zzsec-b$/, handler: (ctx) => ctx.send(200, { alt: true, path: ctx.url.pathname }) },
    { method: 'GET', path: /^\/api\/zzsec\/public-log$/, public: true, handler: (ctx) => ctx.send(200, { publicLog: [], via: ctx.auth.via }) },
    // A GET that spends a shared quota (like a doctor's live check): a write route.
    { method: 'GET', path: /^\/api\/zzsec\/spend$/, write: true, handler: (ctx) => ctx.send(200, { spent: true }) },
    {
      method: 'GET',
      path: /^\/api\/zzsec\/cost$/,
      handler: (ctx) => ctx.send(200, { exempt: ctx.cost.exempt, first: ctx.cost.take('zzsec:probes', 3, 5), second: ctx.cost.take('zzsec:probes', 3, 5) }),
    },
    { method: 'GET', path: /^\/api\/zzsec\/boom$/, handler: () => Promise.reject(new Error(`boom at ${REPO}/src/secret/path.ts:1:1`)) },
    { method: 'GET', path: /^\/api\/zzsec\/upstream$/, handler: () => Promise.reject(reg.httpError(502, 'rpc request on chain 1 failed: HTTP 503', { 'retry-after': '7' })) },
    {
      method: 'GET',
      path: /^\/api\/zzsec\/stream$/,
      handler: (ctx) => {
        const res = ctx.stream(200, 'application/x-ndjson');
        res.write('{"a":1}\n');
        res.end('{"a":2}\n');
      },
    },
    {
      method: 'GET',
      path: /^\/api\/zzsec\/raw$/,
      handler: (ctx) => {
        ctx.res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        ctx.res.end('{}\n');
      },
    },
  ]);
  reg.registerMiddleware({
    id: 'zzsec:mw',
    order: 100,
    handle: (ctx) => {
      if (ctx.req.headers['x-zz-throw']) throw new Error('zz-probe middleware bug');
      return true;
    },
  });
} finally {
  reg.endOwner();
}

const servers: http.Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: Parameters<typeof startServer>[0] & object = {}) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir, ...opts });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}
type Res = { status: number; headers: http.IncomingHttpHeaders; body: string; json: any };
function call(port: number, method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        let json: any = null;
        try {
          json = JSON.parse(b);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b, json });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

test('LP access requires a separate strong credential and admin protection', async () => {
  const lpViewerToken = 'c'.repeat(40);
  await assert.rejects(serve({ lpViewerToken }), /requires BLAST_ADMIN_TOKEN/);
  await assert.rejects(serve({ adminToken: ADMIN, lpViewerToken: ADMIN }), /requires BLAST_ADMIN_TOKEN/);
  await assert.rejects(serve({ apiToken: API, adminToken: ADMIN, lpViewerToken: API }), /requires BLAST_ADMIN_TOKEN/);
  await assert.rejects(serve({ adminToken: ADMIN, lpViewerToken: 'short' }), /requires BLAST_ADMIN_TOKEN/);
});

test('auth follows the route that answers: /API/... or a regex alternation cannot reach a feature route without the token', async () => {
  const port = await serve({ apiToken: API, adminToken: ADMIN });
  assert.equal((await call(port, 'GET', '/api/zzsec/secret')).status, 401);
  for (const p of ['/API/zzsec/secret', '/Api/ZZSEC/Secret', '/API/stats']) {
    const r = await call(port, 'GET', p);
    assert.equal(r.status, 401, p);
    assert.doesNotMatch(r.body, /feature-only data/);
  }
  assert.equal((await call(port, 'GET', '/API/zzsec/secret', bearer(API))).status, 404, 'paths are matched exactly: no route answers /API/...');
  assert.equal((await call(port, 'POST', '/API/zzsec/write', { 'content-type': 'application/json' }, '{}')).status, 401);
  assert.equal((await call(port, 'POST', '/api/zzsec/write', { 'content-type': 'application/json', ...bearer(API) }, '{}')).status, 403, 'a feature POST is a write');
  assert.equal((await call(port, 'POST', '/api/zzsec/write', { 'content-type': 'application/json', ...bearer(ADMIN) }, '{}')).status, 200);
  // The alternation's second branch no longer matches outside /api/zzsec.
  const outside = await call(port, 'GET', '/anything/zzsec-b');
  assert.doesNotMatch(outside.body, /"alt":true/);
  assert.equal((await call(port, 'GET', '/api/zzsec/a')).status, 401);
  assert.deepEqual((await call(port, 'GET', '/api/zzsec/a', bearer(API))).json, { alt: true, path: '/api/zzsec/a' });
  assert.equal((await call(port, 'GET', '/api/zzsec/zzsec-b', bearer(API))).status, 404, 'confined: /api/zzsec + the second branch is not a path either');
});

test('feature routes: their own /api/<name> namespace, exact matching, no core names, POST always a write', () => {
  reg.beginOwner('feature:zzns');
  try {
    assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/zzns\/x$/i, handler: () => {} }), /only the s, u, v and d flags are allowed/);
    assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/zzns\/x$/m, handler: () => {} }), /only the s, u, v and d flags/);
    assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/stats$/, handler: () => {} }), /must live under \/api\/zzns\//);
    assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/zznsother\/x$/, handler: () => {} }), /must live under \/api\/zzns\//, 'another feature\'s namespace');
    assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/zzns\/x\$/, handler: () => {} }), /anchored/, 'an escaped $ is not an anchor');
    assert.throws(() => reg.registerRoutes({ method: 'POST', path: /^\/api\/zzns\/x$/, write: false, handler: () => {} }), /always writes/);
    assert.throws(() => reg.registerRoutes({ method: 'POST', path: /^\/api\/zzns\/x$/, public: true, handler: () => {} }), /only GET routes that are not writes can be public/);
    reg.registerRoutes({ method: 'GET', path: /^\/api\/zzns\/?x$/u, handler: () => {} });
    const r = reg.routes().find((x) => reg.ownerOf(x) === 'feature:zzns')!;
    assert.equal(r.path.test('/api/zzns/x'), true);
    assert.equal(r.path.test('/api/zznsx'), false, 'an optional slash cannot escape the namespace');
    reg.registerRoutes({ method: 'GET', path: /^\/api\/zzns\/pub$/, public: true, handler: () => {} });
    assert.equal(reg.routes().find((x) => x.path.test('/api/zzns/pub'))!.rateLimit, 60, 'public feature routes are rate limited by default');
  } finally {
    reg.endOwner();
  }
  reg.beginOwner('feature:jobs');
  try {
    assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/jobs\/mine$/, handler: () => {} }), /\/api\/jobs belongs to the core/);
  } finally {
    reg.endOwner();
  }
});

test('a feature route marked public answers without the token (and is listed as public)', async () => {
  const port = await serve({ apiToken: API });
  const r = await call(port, 'GET', '/api/zzsec/public-log');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { publicLog: [], via: 'none' });
  assert.equal((await call(port, 'GET', '/api/zzsec/public-log', bearer(API))).json.via, 'bearer', 'a valid token is still recognized');
  const feats = await call(port, 'GET', '/api/features', bearer(API));
  const listed = feats.json.routes.find((x: { path: string }) => x.path.includes('public-log'));
  assert.equal(listed.public, true);
  assert.equal(listed.owner, 'feature:zzsec');
  assert.equal(listed.rateLimit, 60);
  assert.ok(feats.json.routes.some((x: { path: string; public: boolean }) => x.path === '^\\/api\\/health$' && x.public));
});

test('token guessing is throttled: 20 wrong bearer tokens a minute, then 429 for any token from that client', async () => {
  const port = await serve({ apiToken: API });
  for (let i = 0; i < 20; i++) assert.equal((await call(port, 'GET', '/api/stats', bearer(`wrong-${i}`))).status, 401, `guess ${i}`);
  const blocked = await call(port, 'GET', '/api/stats', bearer('wrong-again'));
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers['retry-after']) >= 1);
  assert.equal((await call(port, 'GET', '/api/stats', bearer(API))).status, 429, 'even the right token: no oracle while blocked');
  assert.equal((await call(port, 'GET', '/api/health')).status, 200, 'public routes stay up');
  const login = await call(port, 'POST', '/login', { 'content-type': 'application/x-www-form-urlencoded' }, `token=${API}`);
  assert.equal(login.status, 429, 'sign-in attempts share the budget');
  // another server, another budget; failed sign-ins count there too
  const other = await serve({ apiToken: API });
  for (let i = 0; i < 20; i++) await call(other, 'POST', '/login', { 'content-type': 'application/x-www-form-urlencoded' }, `token=wrong${i}`);
  assert.equal((await call(other, 'GET', '/api/stats', bearer('wrong'))).status, 429);
});

test('a server reachable from other machines refuses short tokens', async () => {
  await assert.rejects(startServer({ port: 0, host: '0.0.0.0', apiToken: 'x', webDir }), new RegExp(`BLAST_API_TOKEN is 1 characters; a server reachable from other machines needs ${MIN_PUBLIC_TOKEN}`));
  await assert.rejects(startServer({ port: 0, host: '0.0.0.0', apiToken: API, adminToken: 'short-admin', webDir }), /BLAST_ADMIN_TOKEN is 11 characters/);
});

test('rate limiter: IPv6 clients are keyed per /64; keys are bounded and pruned without walking the whole map', () => {
  assert.equal(ipKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(ipKey('2001:db8:1:2:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64');
  assert.equal(ipKey('::ffff:10.0.0.1'), '10.0.0.1');
  assert.equal(ipKey('203.0.113.9'), '203.0.113.9');
  assert.equal(ipKey('::1'), '0:0:0:0::/64');

  const l = new RateLimiter(1_000);
  for (let i = 0; i < 5_000; i++) l.hit(`k${i}`, 10);
  assert.equal(l.size, 1_000, 'least recently seen keys are evicted');
  assert.equal(l.hit('a', 2).ok, true);
  assert.equal(l.hit('a', 2).ok, true);
  const no = l.hit('a', 2);
  assert.equal(no.ok, false);
  assert.ok(no.retryAfterSec >= 1);
  assert.equal(l.peek('a', 2).ok, false);
  assert.equal(l.hit('w', 10, 60_000, 7).ok, true, 'weighted');
  assert.equal(l.hit('w', 10, 60_000, 4).ok, false);

  // 80k distinct keys within one window: each hit stays cheap (the old limiter scanned every key per hit past 20k).
  const big = new RateLimiter(100_000);
  const t0 = Date.now();
  for (let i = 0; i < 80_000; i++) big.hit(`ip${i}`, 20);
  assert.ok(Date.now() - t0 < 3_000, `${Date.now() - t0} ms`);
});

test('a throwing feature middleware is skipped for everything but its own feature routes', async () => {
  const port = await serve({});
  const h = { 'x-zz-throw': '1' };
  assert.equal((await call(port, 'GET', '/api/health', h)).status, 200);
  assert.equal((await call(port, 'GET', '/api/stats', h)).status, 200);
  assert.equal((await call(port, 'GET', '/', h)).status, 200);
  const own = await call(port, 'GET', '/api/zzsec/secret', h);
  assert.equal(own.status, 500);
  assert.match(own.json.error, /zzsec failed/);
  assert.equal((await call(port, 'GET', '/api/zzsec/secret')).status, 200);
});

test('streamed responses carry the security headers; 5xx bodies never carry a stack or a local path', async () => {
  const port = await serve({});
  for (const p of ['/api/zzsec/stream', '/api/zzsec/raw']) {
    const r = await call(port, 'GET', p);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers['x-content-type-options'], 'nosniff', p);
    assert.equal(r.headers['cache-control'], 'no-store', p);
    assert.match(String(r.headers['content-security-policy']), /default-src 'self'/, p);
  }
  assert.equal((await call(port, 'GET', '/api/zzsec/stream')).body, '{"a":1}\n{"a":2}\n');
  const boom = await call(port, 'GET', '/api/zzsec/boom');
  assert.equal(boom.status, 500);
  assert.match(boom.json.error, /^Internal error \(ref [0-9a-f]{8}\): the server log has the details\.$/);
  assert.doesNotMatch(boom.body, new RegExp(REPO.replace(/[/.]/g, '\\$&')));
  const up = await call(port, 'GET', '/api/zzsec/upstream');
  assert.equal(up.status, 502);
  assert.equal(up.json.error, 'rpc request on chain 1 failed: HTTP 503', 'an error raised on purpose keeps its message');
  assert.equal(up.headers['retry-after'], '7');
});

test('upstream failures are reported by message, never with the inner stack', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('busy', { status: 503 })) as typeof fetch;
  try {
    const pool = rpc(1) as unknown as { post: (b: unknown, retries: number) => Promise<unknown> };
    await assert.rejects(pool.post({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }, 0), (e: Error & { status?: number }) => {
      assert.equal(e.message, 'rpc request on chain 1 failed: HTTP 503');
      assert.equal(e.status, 502);
      return true;
    });
    await assert.rejects(etherscan(1).call({ module: 'contract', action: 'getsourcecode', address: '0x0' }, 0), (e: Error) => {
      assert.equal(e.message, 'etherscan contract.getsourcecode on chain 1 failed: HTTP 503');
      return true;
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('process guards: a feature\'s stray rejection or throw is logged and the process lives on; a core throw is fatal', () => {
  const script = path.join(env.dir, 'guard-child.ts');
  const featureDir = path.join(env.dir, 'guard-features', 'boomer');
  fs.mkdirSync(featureDir, { recursive: true });
  fs.writeFileSync(
    path.join(featureDir, 'index.ts'),
    "export function strayRejection() { void Promise.reject(new Error('a stray promise rejection in feature code')); }\nexport function throwLater() { setTimeout(() => { throw new Error('feature timer threw'); }, 5); }\n",
  );
  fs.writeFileSync(
    script,
    `const { installProcessGuards } = await import(${JSON.stringify(pathToFileURL(path.join(REPO, 'src/server/server.ts')).href)});
const f = await import(${JSON.stringify(pathToFileURL(path.join(featureDir, 'index.ts')).href)});
installProcessGuards((reason) => { process.stdout.write('FATAL ' + reason + '\\n'); process.exit(3); });
f.strayRejection();
f.throwLater();
setTimeout(() => {
  process.stdout.write('ALIVE\\n');
  if (process.env.CORE_THROW) setTimeout(() => { throw new Error('core bug'); }, 1);
  else process.exit(0);
}, 100);
`,
  );
  const run = (extra: Record<string, string>) =>
    spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
      env: { ...process.env, BLAST_FEATURES_DIR: path.join(env.dir, 'guard-features'), NODE_TEST_CONTEXT: '', ...extra },
      encoding: 'utf8',
      timeout: 20_000,
    });
  const ok = run({});
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /ALIVE/);
  assert.match(ok.stderr, /unhandled promise rejection in feature "boomer" \(ignored, server keeps running\)/);
  assert.match(ok.stderr, /uncaught exception in feature "boomer"/);
  const fatal = run({ CORE_THROW: '1' });
  assert.equal(fatal.status, 3, fatal.stderr);
  assert.match(fatal.stdout, /FATAL core bug/);
});

test('the CLI entry check works without import.meta.main (Node 24.0 and 24.1)', () => {
  const file = path.join(REPO, 'src', 'cli.ts');
  const url = pathToFileURL(file).href;
  assert.equal(isEntryPoint({ url }, file), true);
  assert.equal(isEntryPoint({ url }, path.join(REPO, 'bin', 'blast-radius')), false);
  assert.equal(isEntryPoint({ url }, undefined), false);
  assert.equal(isEntryPoint({ url, main: false }, file), false, 'import.meta.main wins when Node has it');
  // A symlinked launcher resolves to the real file.
  const link = path.join(env.dir, 'cli-link.ts');
  fs.symlinkSync(file, link);
  assert.equal(isEntryPoint({ url }, link), true);
});

test('DNS rebinding guard: a server without an API token answers only to its address, loopback names and allowed hosts, wherever it binds', async () => {
  // HOST=127.1 is not a loopback name to the server (so it counts as public), but it listens on 127.0.0.1 only.
  const open = await serve({ host: '127.1', allowPublic: true, allowedHosts: ['blast.lan'] });
  const host = (h: string) => call(open, 'GET', '/api/health', { host: h });
  assert.equal((await host('rebind.attacker.example:8882')).status, 403, 'a rebinding page is refused');
  assert.match((await host('rebind.attacker.example')).json.error, /DNS rebinding guard: a server without BLAST_API_TOKEN/);
  assert.equal((await call(open, 'GET', '/api/zzsec/secret', { host: 'rebind.attacker.example' })).status, 403);
  for (const h of [`127.0.0.1:${open}`, `localhost:${open}`, '192.168.1.5:8787', '[fd00::5]:8787', '127.1', 'blast.lan:8787']) assert.equal((await host(h)).status, 200, h);
  // With a token the page cannot authenticate anyway: no Host check, unless BLAST_ALLOWED_HOSTS is set.
  const tokened = await serve({ host: '127.1', apiToken: API, adminToken: ADMIN });
  assert.equal((await call(tokened, 'GET', '/api/health', { host: 'any.example' })).status, 200);
  const listed = await serve({ host: '127.1', apiToken: API, adminToken: ADMIN, allowedHosts: ['blast.example.com'] });
  assert.equal((await call(listed, 'GET', '/api/health', { host: 'any.example' })).status, 403, 'BLAST_ALLOWED_HOSTS applies to every server when set');
  assert.equal((await call(listed, 'GET', '/api/health', { host: 'blast.example.com' })).status, 200);
});

test('cross-site: write routes are refused whatever the method, and so are API requests that are not top-level navigations; links still open', async () => {
  const port = await serve();
  const xs = (mode: string, dest?: string) => ({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': mode, ...(dest ? { 'sec-fetch-dest': dest } : {}) });
  assert.equal((await call(port, 'GET', '/api/zzsec/spend', xs('no-cors', 'image'))).status, 403, 'an <img> cannot spend the quota');
  assert.match((await call(port, 'GET', '/api/zzsec/spend', xs('navigate', 'document'))).json.error, /Cross-site GET refused \(Sec-Fetch-Site: cross-site\)/, 'nor a link');
  assert.equal((await call(port, 'GET', '/api/zzsec/spend', { origin: 'https://evil.example' })).status, 403, 'a foreign Origin without Sec-Fetch-Site');
  assert.match((await call(port, 'GET', '/api/zzsec/secret', xs('no-cors', 'image'))).json.error, /Cross-site API request refused/);
  assert.equal((await call(port, 'GET', '/api/zzsec/secret', xs('cors', 'empty'))).status, 403);
  assert.equal((await call(port, 'GET', '/api/zzsec/secret', xs('navigate', 'document'))).status, 200, 'a link to a read (an export) opens');
  // a page's frames navigate too, as often as it likes and out of sight: only the user's own tab (a document) passes
  for (const dest of ['iframe', 'frame', 'embed', 'object', undefined]) {
    const r = await call(port, 'GET', '/api/zzsec/secret', xs('navigate', dest));
    assert.equal(r.status, 403, `Sec-Fetch-Dest: ${dest ?? '(none)'}`);
    assert.match(r.json.error, /Cross-site API request refused \(Sec-Fetch-Site: cross-site\)/);
  }
  assert.equal((await call(port, 'GET', '/api/zzsec/secret', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' })).status, 200, 'same-origin, whatever the destination');
  assert.equal((await call(port, 'GET', '/api/zzsec/public-log', xs('no-cors'))).status, 200, 'public routes are for everyone');
  assert.equal((await call(port, 'GET', '/api/health', xs('no-cors'))).status, 200);
  const fromApp: Record<string, string>[] = [{ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' }, {}];
  for (const h of fromApp) {
    assert.equal((await call(port, 'GET', '/api/zzsec/spend', h)).status, 200, 'the app itself, and scripts');
    assert.equal((await call(port, 'GET', '/api/zzsec/secret', h)).status, 200);
  }
});

test('ctx.cost: exempt on a plain local server and for the admin; a per-client budget for everyone else', async () => {
  const local = await serve();
  assert.deepEqual((await call(local, 'GET', '/api/zzsec/cost')).json, { exempt: true, first: true, second: true });
  const port = await serve({ apiToken: API, adminToken: ADMIN });
  assert.deepEqual((await call(port, 'GET', '/api/zzsec/cost', bearer(API))).json, { exempt: false, first: true, second: false }, '3 + 3 is more than 5 per minute');
  assert.deepEqual((await call(port, 'GET', '/api/zzsec/cost', bearer(ADMIN))).json, { exempt: true, first: true, second: true });
});
