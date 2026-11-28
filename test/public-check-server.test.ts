// The public check's server (src/features/public-check/server/; docs/public-check.md): the one handler the local serve
// command and the Vercel function both run. Its routes and methods, the input it accepts and how it refuses the rest
// (never echoing it), the answers, the headers, the per-client limit, that it records nothing (no output, no file, no
// escaped error, on any path: checked in a process of its own), and that its files import only node: builtins and each
// other and make no logging, file-writing or network call.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { prepareEnv, REPO } from './helpers.ts';
import { ADDR } from './fixtures/public-check/seed.ts';
import { childEnv, fixtureIndex, node } from './fixtures/public-check/build-fixture.ts';

const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const fx = fixtureIndex(path.join(env.dir, 'fx'));
const SERVER_DIR = path.join(REPO, 'src', 'features', 'public-check', 'server');
const { createHandler, CHECKS_PER_MINUTE, MAX_BODY_BYTES, MESSAGES } = await import('../src/features/public-check/server/handler.ts');
const { createLimiter } = await import('../src/features/public-check/server/limit.ts');
const { parseIndex } = await import('../src/features/public-check/server/lookup.ts');
const { pageAssets, startServer } = await import('../src/features/public-check/server/serve.ts');
const { ALLOWED_BUILTINS, FORBIDDEN_CALLS, functionFile, functionFileProblems, importsOf } = await import('../src/features/public-check/stage.ts');

const index = parseIndex(fs.readFileSync(fx.file));
// the serve command's server (serve.ts) for the routes; for the rest, the same handler with room for many checks
let served: http.Server;
let server: http.Server;
let base = '';
let servedBase = '';
before(async () => {
  served = await startServer({ data: fx.file, port: 0 });
  servedBase = `http://127.0.0.1:${(served.address() as net.AddressInfo).port}`;
  server = http.createServer(createHandler({ index, assets: pageAssets(index), limiter: createLimiter({ perWindow: 1_000_000 }) }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
});
after(() => {
  served?.close();
  server?.close();
});

const post = (body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }, url = `${base}/api/check`) =>
  fetch(url, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
/** A raw request (no fetch defaults: any method, chunked bodies, no content type). */
function raw(opts: { method: string; path: string; headers?: Record<string, string>; body?: string; chunked?: boolean }, at = base) {
  const u = new URL(at);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: Number(u.port), method: opts.method, path: opts.path, headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body !== undefined && opts.chunked) {
      // no Content-Length: the size is only known by reading
      for (let i = 0; i < opts.body.length; i += 100) req.write(opts.body.slice(i, i + 100));
      req.end();
    } else req.end(opts.body);
  });
}

test('routes (the serve command): the page and its files for GET and HEAD, POST /api/check, 404 for anything else, 405 for other methods', async () => {
  const base = servedBase;
  for (const [p, type] of [
    ['/', /^text\/html/],
    ['/index.html', /^text\/html/],
    ['/page.js', /^text\/javascript/],
    ['/page.css', /^text\/css/],
    ['/favicon.svg', /^image\/svg\+xml/],
  ] as const) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type') ?? '', type, p);
    await r.arrayBuffer();
  }
  const head = await raw({ method: 'HEAD', path: '/' }, base);
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  for (const p of ['/nope', '/api/check/', '/API/CHECK', '/api/check.json', '/api%2Fcheck', `/api/${ADDR.vyper}`, '/page.js/', '//']) {
    const r = await raw({ method: 'GET', path: p }, base);
    assert.equal(r.status, 404, p);
    assert.equal(JSON.parse(r.body).error, MESSAGES.notFound);
  }
  for (const m of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    const r = await raw({ method: m, path: '/' }, base);
    assert.equal(r.status, 405, `${m} /`);
    assert.equal(r.headers.allow, 'GET, HEAD');
  }
  assert.equal((await post({ address: ADDR.vyper }, undefined, `${base}/api/check`)).status, 200);
});

test('no GET form of the check: GET, HEAD, PUT and OPTIONS on /api/check are 405 (Allow: POST), and a query string is never read', async () => {
  for (const m of ['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    const r = await raw({ method: m, path: `/api/check?address=${ADDR.vyper}&chain=1` });
    assert.equal(r.status, 405, m);
    assert.equal(r.headers.allow, 'POST');
    assert.equal(r.body.includes(ADDR.vyper), false);
  }
});

test('the answer, per chain: in the index or not, checkable or not and why, each matching signature with how it matched and its counts', async () => {
  const r = await post({ address: ADDR.proxy });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const a = await r.json();
  assert.equal(a.snapshotAt, index.meta.snapshotAt);
  assert.deepEqual(a.chains.map((c: { chainId: number }) => c.chainId), [1, 42161, 10, 8453], 'all four chains when none is given');
  assert.deepEqual(a.chains[0], {
    chainId: 1,
    chain: 'Ethereum',
    inIndex: true,
    checkable: true,
    how: 'implementation',
    matches: [{ signature: 'vyper-2023', title: 'Vyper reentrancy lock bug', kind: 'proxy', deployments: { total: 5, onChain: 4 } }],
  });
  assert.equal(JSON.stringify(a).includes(ADDR.vyper), false, 'never another address (the implementation it points at)');
  const one = async (address: string, chain: unknown) => (await (await post({ address, chain })).json()).chains;
  assert.deepEqual(await one(ADDR.plain, 1), [{ chainId: 1, chain: 'Ethereum', inIndex: true, checkable: true, how: 'source', matches: [] }]);
  assert.deepEqual(await one(ADDR.unverified, 'ethereum'), [{ chainId: 1, chain: 'Ethereum', inIndex: true, checkable: false, reason: 'unverified', matches: [] }]);
  assert.deepEqual(await one(ADDR.absent, 'Base'), [{ chainId: 8453, chain: 'Base', inIndex: false, checkable: false, matches: [] }]);
  // the address in any case, the chain by id, numeric string, key, short code, name or alias
  assert.equal((await one(ADDR.arbVyper.toUpperCase().replace('0X', '0x'), 'arb'))[0].matches[0].signature, 'vyper-2023');
  for (const c of [42161, '42161', 'arbitrum', 'ARB', 'Arbitrum One', 'arb1']) assert.equal((await one(ADDR.arbPlain, c))[0].chainId, 42161, String(c));
  for (const c of [10, 'op', 'optimism', 'OP Mainnet', 8453, 'base', 1, 'mainnet', 'eth']) assert.equal((await post({ address: ADDR.plain, chain: c })).status, 200, String(c));
});

test('input: JSON only, at most 1 KB, exactly 0x and 40 hex digits, one of the four chains; every refusal is a fixed sentence that never echoes the input', async () => {
  const a = ADDR.vyper;
  const cases: [string, Promise<Response> | Promise<{ status: number; body: string }>, number][] = [
    ['text/plain', post(JSON.stringify({ address: a }), { 'content-type': 'text/plain' }), 415],
    ['form', post(`address=${a}`, { 'content-type': 'application/x-www-form-urlencoded' }), 415],
    ['json with another charset', post({ address: a }, { 'content-type': 'application/json; charset=latin1' }), 415],
    ['no content type', raw({ method: 'POST', path: '/api/check', body: JSON.stringify({ address: a }) }), 415],
    ['over 1 KB, declared', post({ address: a, pad: 'x'.repeat(MAX_BODY_BYTES) }), 413],
    ['over 1 KB, chunked', raw({ method: 'POST', path: '/api/check', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: a, pad: 'y'.repeat(2000) }), chunked: true }), 413],
    ['not JSON', post(`{"address": "${a}"`), 400],
    ['an array', post([a]), 400],
    ['a string', post(JSON.stringify(a)), 400],
    ['another field', post({ address: a, [a]: true }), 400],
    ['no address', post({ chain: 1 }), 400],
    ['39 digits', post({ address: a.slice(0, 41) }), 400],
    ['41 digits', post({ address: `${a}0` }), 400],
    ['no 0x', post({ address: a.slice(2) }), 400],
    ['0X', post({ address: `0X${a.slice(2)}` }), 400],
    ['not hex', post({ address: `0x${'g'.repeat(40)}` }), 400],
    ['spaces', post({ address: ` ${a} ` }), 400],
    ['a number', post({ address: 1234 }), 400],
    ['Polygon PoS', post({ address: a, chain: 137 }), 400],
    ['polygon by name', post({ address: a, chain: 'polygon' }), 400],
    ['an unknown chain', post({ address: a, chain: a }), 400],
    ['a fractional chain', post({ address: a, chain: 1.5 }), 400],
    ['a boolean chain', post({ address: a, chain: true }), 400],
  ];
  for (const [name, p, status] of cases) {
    const r = await p;
    const body = r instanceof Response ? await r.text() : r.body;
    assert.equal(r.status, status, name);
    const error = JSON.parse(body).error as string;
    assert.ok((Object.values(MESSAGES) as string[]).includes(error) || /^chain must be one of 1 \(Ethereum\), 42161 \(Arbitrum One\), 10 \(OP Mainnet\), 8453 \(Base\)/.test(error), `${name}: a fixed sentence`);
    for (const piece of [a.slice(2, 14), a.slice(-12), 'x'.repeat(20), 'y'.repeat(20), 'polygon', '1234']) assert.equal(body.includes(piece), false, `${name} does not echo ${piece}`);
  }
});

test('headers on every answer: CSP default-src self with no other source, no referrer, nosniff, no framing, no-store, never a cookie', async () => {
  for (const r of [await fetch(`${base}/`), await post({ address: ADDR.vyper }), await post('nope'), await raw({ method: 'GET', path: '/x' })]) {
    const h = (k: string) => (r instanceof Response ? r.headers.get(k) : (r.headers[k] as string | undefined)) ?? null;
    const csp = h('content-security-policy') ?? '';
    assert.match(csp, /^default-src 'self';/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.doesNotMatch(csp, /unsafe-|https?:|\*|data:/, 'no inline code, no other origin');
    assert.equal(h('referrer-policy'), 'no-referrer');
    assert.equal(h('x-content-type-options'), 'nosniff');
    assert.equal(h('x-frame-options'), 'DENY');
    assert.equal(h('cache-control'), 'no-store');
    assert.equal(h('set-cookie'), null);
    if (r instanceof Response) await r.arrayBuffer();
  }
});

test(`a per-client limit in memory: ${CHECKS_PER_MINUTE} checks a minute, then 429 with Retry-After; on Vercel the client is X-Forwarded-For, elsewhere the socket`, async () => {
  const h = createHandler({ index });
  const s = http.createServer(h);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${(s.address() as net.AddressInfo).port}`;
  try {
    for (let i = 0; i < CHECKS_PER_MINUTE; i++) assert.equal((await post({ address: ADDR.plain }, undefined, `${at}/api/check`)).status, 200, `check ${i + 1}`);
    const r = await post({ address: ADDR.plain }, undefined, `${at}/api/check`);
    assert.equal(r.status, 429);
    const retry = Number(r.headers.get('retry-after'));
    assert.ok(retry >= 1 && retry <= 60);
    assert.doesNotMatch(await r.text(), /127\.0\.0\.1|::1/, 'the refusal does not name the client');
    // without trustProxy, X-Forwarded-For is ignored: it cannot be used to get round the limit
    assert.equal((await post({ address: ADDR.plain }, { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.1' }, `${at}/api/check`)).status, 429);
  } finally {
    s.close();
  }
  // behind the proxy, each forwarded client has its own window
  const limiter = createLimiter({ perWindow: 2 });
  const p = http.createServer(createHandler({ index, trustProxy: true, limiter }));
  await new Promise<void>((r) => p.listen(0, '127.0.0.1', r));
  const pat = `http://127.0.0.1:${(p.address() as net.AddressInfo).port}/api/check`;
  try {
    const from = (ip: string) => post({ address: ADDR.plain }, { 'content-type': 'application/json', 'x-forwarded-for': ip }, pat).then((r) => r.status);
    assert.deepEqual([await from('198.51.100.1'), await from('198.51.100.1'), await from('198.51.100.1'), await from('198.51.100.2')], [200, 200, 429, 200]);
    assert.equal(limiter.size(), 2);
  } finally {
    p.close();
  }
  // windows end, and their entries go
  const l = createLimiter({ perWindow: 1, windowMs: 1000 });
  assert.equal(l.take('a', 0).ok, true);
  assert.deepEqual(l.take('a', 500), { ok: false, retryAfter: 1 });
  assert.equal(l.take('a', 1000).ok, true);
  l.take('b', 1000);
  assert.equal(l.size(), 2);
  l.take('c', 5000);
  assert.equal(l.size(), 1, 'passed windows are dropped');
  // as the page says: an entry goes at the first check after its window is up, whoever makes that check (not only
  // at the next sweep a minute after the last one)
  const g = createLimiter({ perWindow: 5, windowMs: 60_000 });
  g.take('203.0.113.5', 10_000);
  g.take('198.51.100.7', 60_000);
  assert.equal(g.size(), 2);
  g.take('198.51.100.8', 70_001);
  assert.equal(g.size(), 2, 'the first window was up at 70,000 ms: the next check, from anyone, dropped it');
  // and nothing runs in between: on a quiet instance it stays until that check (or until the instance stops)
  const quiet = createLimiter({ perWindow: 5, windowMs: 60_000 });
  quiet.take('203.0.113.5', 0);
  assert.equal(quiet.size(), 1);
  quiet.take('198.51.100.7', 3_600_000);
  assert.equal(quiet.size(), 1, 'dropped by the next check, an hour later');
  // a full table refuses newcomers instead of growing
  const full = createLimiter({ perWindow: 5, maxClients: 2 });
  assert.equal(full.take('a').ok, true);
  assert.equal(full.take('b').ok, true);
  assert.equal(full.take('c').ok, false);
});

test('no record, on any path: nothing printed, no file written, nothing thrown out of the handler (a process of its own)', () => {
  const findings = path.join(env.dir, 'findings.json');
  const r = node([path.join(REPO, 'test', 'fixtures', 'public-check', 'quiet-harness.ts'), fx.file, findings, ADDR.vyper], childEnv(), 60_000);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '', 'the process printed nothing');
  assert.equal(r.stderr, '', 'nor on stderr');
  const f = JSON.parse(fs.readFileSync(findings, 'utf8')) as {
    printed: string[];
    written: string[];
    escaped: string[];
    answers: { name: string; status: number; body: string; headers: Record<string, string> }[];
    raw: Record<string, string>;
  };
  assert.deepEqual(f.printed, [], 'no console or process output');
  assert.deepEqual(f.written, [], 'no file written');
  assert.deepEqual(f.escaped, [], 'no uncaught exception or unhandled rejection');
  const status = Object.fromEntries(f.answers.map((a) => [a.name, a.status]));
  assert.deepEqual(status, {
    page: 200,
    'page HEAD': 200,
    script: 200,
    'page POST': 405,
    unknown: 404,
    'GET check': 405,
    check: 200,
    'check one chain': 200,
    'text/plain': 415,
    form: 415,
    oversize: 413,
    'bad JSON': 400,
    'extra field': 400,
    'bad address': 400,
    'bad chain': 400,
    'proxied check': 200,
    'limited 1': 200,
    'limited 2': 429,
    'internal error': 500,
  });
  for (const a of f.answers) {
    if (a.name === 'check' || a.name === 'check one chain' || a.name === 'proxied check') continue;
    assert.equal(a.body.toLowerCase().includes(ADDR.vyper.slice(2)), false, `${a.name}: the address is not in the answer`);
  }
  for (const a of f.answers) assert.equal(JSON.stringify(a).includes('203.0.113.77') || a.body.includes('127.0.0.1'), false, `${a.name}: no IP in the answer`);
  assert.equal(JSON.parse(f.answers.find((a) => a.name === 'internal error')!.body).error, MESSAGES.internal);
  assert.match(f.raw.garbage, /^HTTP\/1\.1 400/, 'malformed HTTP is refused by node:http');
  assert.equal(f.raw.cut, '', 'a body cut off gets no answer');
  assert.match(f.raw.slow, /^HTTP\/1\.1 408/, 'a body that never finishes arriving: 408');
  for (const v of Object.values(f.raw)) assert.equal(v.toLowerCase().includes(ADDR.vyper.slice(2, 12)), false);
});

test('the server files import only node: builtins and each other, and make no logging, file-writing or network call', () => {
  const files = fs.readdirSync(SERVER_DIR).filter((f) => f.endsWith('.ts'));
  assert.deepEqual(files.sort(), ['handler.ts', 'limit.ts', 'lookup.ts', 'page.ts', 'serve.ts', 'vercel.ts']);
  for (const f of files) {
    const code = fs.readFileSync(path.join(SERVER_DIR, f), 'utf8');
    const { specifiers, dynamic } = importsOf(code);
    assert.equal(dynamic, false, `${f}: no dynamic import or require`);
    for (const s of specifiers) assert.ok(ALLOWED_BUILTINS.includes(s) || (/^\.\/[a-z]+\.ts$/.test(s) && files.includes(s.slice(2))), `${f} imports ${s}`);
    for (const [re, what] of FORBIDDEN_CALLS) assert.equal(re.test(code), false, `${f} makes ${what}`);
  }
  // the checks would see these (they are not vacuous)
  assert.equal(importsOf("import x from '../../core/registry.ts';").specifiers[0], '../../core/registry.ts');
  assert.equal(importsOf("import {\n  a,\n} from 'viem';").specifiers[0], 'viem');
  assert.equal(importsOf('const m = await import("node:net")').dynamic, true);
  for (const bad of ["console.log('x')", 'process.stderr.write(x)', "fs.writeFileSync('f', x)", 'fs.writeSync(1, x)', 'fs.writev(fd, [b])', "fetch('https://x')", 'https.request(u)', 'net.connect(1)', 'process.env.KEY'])
    assert.ok(FORBIDDEN_CALLS.some(([re]) => re.test(bad)), bad);
  // the function's files are held to more (stage.ts functionFileProblems): only node:fs's readFileSync and node:crypto's
  // createHmac and randomBytes, and no way round that through the process, the global object, an alias or an import
  // placed mid-line. Each of these, added to the staged limit.mjs, is refused (the first three passed the stage once, and
  // so did the aliases of Function and WebSocket, a global of Node 24 that connects out with no import).
  const limit = functionFile('limit.ts');
  assert.deepEqual(functionFileProblems('limit.mjs', limit), []);
  for (const bad of [
    'process.getBuiltinModule("node:http").request("x")',
    'import fs2 from "node:fs"; fs2.writeSync(1, "leak")',
    'import h from "node:http"; h.request("https://x")',
    'import f from "node:fs"; f.cpSync("a", "b")',
    'import { promises } from "node:fs"; promises.cp("a", "b")',
    ';import n from "node:net"; n.connect(1)',
    'globalThis.fetch("https://x")',
    'const log = console["log"]; log("x")',
    'const x = \\u0070rocess.env',
    'const F = Function; F("return this")()',
    'const F = Function; const g = F("return this")(); g["pro" + "cess"]["getBuiltin" + "Module"]("node:" + "net").connect(1)',
    'const W = WebSocket; new W("wss://x")',
    'new (WebSocket)("wss://x")',
    'Reflect.construct(WebSocket, ["wss://x"])',
  ])
    assert.notDeepEqual(functionFileProblems('limit.mjs', `${limit}\n${bad}\n`), [], bad);
  assert.equal(typeof WebSocket, 'function', 'WebSocket is a global of Node 24, the function’s runtime');
  // the page assets come from the folder too: nothing else is read
  assert.deepEqual(Object.keys(pageAssets(index)).sort(), ['/', '/favicon.svg', '/index.html', '/page.css', '/page.js']);
});

test('the index file is refused, with a fixed message, when it is not exactly what the builder writes', () => {
  const good = JSON.parse(fs.readFileSync(fx.file, 'utf8'));
  const bad = (mutate: (f: Record<string, any>) => void) => {
    const f = structuredClone(good);
    mutate(f);
    return () => parseIndex(JSON.stringify(f));
  };
  assert.throws(() => parseIndex(`{"format": "${ADDR.vyper}`), (e: Error) => e.message === 'the public check index is not valid: not JSON');
  assert.throws(bad((f) => (f.source = 'text')), /must hold exactly/, 'another field');
  assert.throws(bad((f) => (f.chains[0].names = ['ETH'])), /lower-case/);
  assert.throws(bad((f) => (f.chains[0].statuses = Buffer.from([1]).toString('base64'))), /one byte per address/);
  assert.throws(bad((f) => (f.signatures[0].deployments.total += 1)), /add up/);
  assert.throws(bad((f) => (f.signatures[0].sources[0].url = 'http://insecure.example')), /https URL/);
  assert.throws(bad((f) => (f.code.commit = 'nope')), /commit hash/);
  assert.throws(bad((f) => f.chains[0].matches.push([0, 0, 0])), /once|order/);
});
