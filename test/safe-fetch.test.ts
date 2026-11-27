import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { prepareEnv } from './helpers.ts';

const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const { safeFetch, isPublicIp, SafeFetchError } = await import('../src/util/safe-fetch.ts');

let server: http.Server;
let base = '';
let hits = 0;

before(async () => {
  server = http.createServer((req, res) => {
    hits++;
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/ok') {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-test': 'yes' });
      res.end('hello');
    } else if (u.pathname === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"a":1}');
    } else if (u.pathname === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(5000));
    } else if (u.pathname === '/big-chunked') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      for (let i = 0; i < 10; i++) res.write('y'.repeat(1000));
      res.end();
    } else if (u.pathname === '/gzip-bomb') {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(Buffer.alloc(100_000)));
    } else if (u.pathname === '/gzip') {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync('compressed'));
    } else if (u.pathname === '/hang') {
      /* never answers */
    } else if (u.pathname === '/redirect') {
      const n = Number(u.searchParams.get('n') ?? 0);
      res.writeHead(302, { location: n > 1 ? `/redirect?n=${n - 1}` : '/ok' });
      res.end();
    } else if (u.pathname === '/loop') {
      res.writeHead(301, { location: '/loop' });
      res.end();
    } else if (u.pathname === '/to-localhost') {
      res.writeHead(302, { location: `http://localhost:${(server.address() as AddressInfo).port}/ok` });
      res.end();
    } else if (u.pathname === '/to-localhost-echo') {
      res.writeHead(307, { location: `http://localhost:${(server.address() as AddressInfo).port}/echo` });
      res.end();
    } else if (u.pathname === '/see-other') {
      res.writeHead(303, { location: '/echo' });
      res.end();
    } else if (u.pathname === '/echo') {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, body: b, auth: req.headers.authorization ?? null, sig: req.headers['x-sig'] ?? null }));
      });
    } else {
      res.writeHead(404);
      res.end('nope');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const local = { allowHttp: true, allowPrivate: true } as const;
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    assert.ok(e instanceof SafeFetchError, `expected SafeFetchError, got ${e}`);
    return (e as InstanceType<typeof SafeFetchError>).code;
  }
}

test('isPublicIp: public and non-public IPv4', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '11.0.0.1', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.0', '192.169.0.1', '198.20.0.1', '223.255.255.255']) {
    assert.equal(isPublicIp(ip), true, ip);
  }
  for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '100.100.100.200', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
});

test('isPublicIp: IPv6, mapped and NAT64 forms, junk', () => {
  for (const ip of ['2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8', '64:ff9b::808:808', '[2606:4700:4700::1111]']) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of ['::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1', 'fe80::1', 'fe80::1%en0', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '2001:db8::1', '2001::1', '2002:c000:204::1', '::127.0.0.1', '100::1']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  for (const junk of ['', 'localhost', '1.2.3', '1.2.3.4.5', '256.1.1.1', '1::2::3', 'example.com', '01.2.3.4x']) assert.equal(isPublicIp(junk), false, junk);
});

test('refuses non-https, credentials and bad URLs', async () => {
  assert.equal(await code(safeFetch(`${base}/ok`)), 'bad-url'); // http without allowHttp
  assert.equal(await code(safeFetch('ftp://example.com/x')), 'bad-url');
  assert.equal(await code(safeFetch('https://user:pass@example.com/')), 'bad-url');
  assert.equal(await code(safeFetch('not a url')), 'bad-url');
  assert.equal(await code(safeFetch('javascript:alert(1)')), 'bad-url');
});

test('refuses loopback and private targets, by literal and by name, before connecting', async () => {
  const before = hits;
  assert.equal(await code(safeFetch(`${base}/ok`, { allowHttp: true })), 'blocked');
  const port = (server.address() as AddressInfo).port;
  assert.equal(await code(safeFetch(`http://localhost:${port}/ok`, { allowHttp: true })), 'blocked');
  assert.equal(await code(safeFetch(`http://[::1]:${port}/ok`, { allowHttp: true })), 'blocked');
  assert.equal(await code(safeFetch(`http://[::ffff:127.0.0.1]:${port}/ok`, { allowHttp: true })), 'blocked');
  assert.equal(await code(safeFetch(`http://2130706433:${port}/ok`, { allowHttp: true })), 'blocked'); // 127.0.0.1 as a number
  assert.equal(await code(safeFetch(`http://0x7f.1:${port}/ok`, { allowHttp: true })), 'blocked');
  assert.equal(await code(safeFetch('https://169.254.169.254/latest/meta-data/')), 'blocked');
  assert.equal(hits, before, 'no request reached the server');
});

test('fetches when private addresses are allowed: status, headers, text, json', async () => {
  const r = await safeFetch(`${base}/ok`, local);
  assert.equal(r.status, 200);
  assert.equal(r.ok, true);
  assert.equal(r.text(), 'hello');
  assert.equal(r.headers['x-test'], 'yes');
  assert.equal(r.redirected, false);
  assert.deepEqual((await safeFetch(`${base}/json`, local)).json(), { a: 1 });
  const nf = await safeFetch(`${base}/missing`, local);
  assert.equal(nf.status, 404);
  assert.equal(nf.ok, false);
});

test('BLAST_SAFE_FETCH_ALLOW_PRIVATE=1 lifts the address check under the test runner only; anywhere else it is ignored and the server says so', async () => {
  const { privateFetchEnvNote } = await import('../src/util/safe-fetch.ts');
  const ctx = process.env.NODE_TEST_CONTEXT;
  process.env.BLAST_SAFE_FETCH_ALLOW_PRIVATE = '1';
  try {
    process.env.NODE_TEST_CONTEXT = ctx || 'child';
    assert.equal((await safeFetch(`${base}/ok`, { allowHttp: true })).text(), 'hello');
    assert.equal(privateFetchEnvNote(), null, 'honoured here: nothing to warn about');
    delete process.env.NODE_TEST_CONTEXT; // a server or CLI run
    assert.equal(await code(safeFetch(`${base}/ok`, { allowHttp: true })), 'blocked', 'security.txt lookups from chain data never reach loopback');
    assert.match(privateFetchEnvNote() ?? '', /honoured only by the test runner.*BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1/);
    assert.equal((await safeFetch(`${base}/ok`, { allowHttp: true, allowPrivate: true })).text(), 'hello', 'a scoped caller still passes allowPrivate itself');
  } finally {
    delete process.env.BLAST_SAFE_FETCH_ALLOW_PRIVATE;
    if (ctx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = ctx;
  }
  assert.equal(await code(safeFetch(`${base}/ok`, { allowHttp: true })), 'blocked');
  assert.equal(privateFetchEnvNote(), null);
});

test('body size limits, declared and streamed, and decompression bombs', async () => {
  assert.equal(await code(safeFetch(`${base}/big`, { ...local, maxBytes: 1000 })), 'too-large');
  assert.equal(await code(safeFetch(`${base}/big-chunked`, { ...local, maxBytes: 2500 })), 'too-large');
  assert.equal((await safeFetch(`${base}/big`, { ...local, maxBytes: 5000 })).body.length, 5000);
  // truncate: the status with the first maxBytes, instead of too-large (a caller that needs the status line).
  const cut = await safeFetch(`${base}/big`, { ...local, maxBytes: 1000, truncate: true });
  assert.deepEqual([cut.status, cut.ok, cut.truncated, cut.body.length], [200, true, true, 1000]);
  const cutChunked = await safeFetch(`${base}/big-chunked`, { ...local, maxBytes: 2500, truncate: true });
  assert.deepEqual([cutChunked.truncated, cutChunked.text()], [true, 'y'.repeat(2500)]);
  assert.equal((await safeFetch(`${base}/big`, { ...local, maxBytes: 5000, truncate: true })).truncated, undefined, 'nothing cut');
  assert.equal(await code(safeFetch(`${base}/gzip-bomb`, { ...local, maxBytes: 10_000 })), 'too-large');
  assert.equal((await safeFetch(`${base}/gzip`, local)).text(), 'compressed');
});

test('timeout and caller abort', async () => {
  const t0 = Date.now();
  assert.equal(await code(safeFetch(`${base}/hang`, { ...local, timeoutMs: 150 })), 'timeout');
  assert.ok(Date.now() - t0 < 2000);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 50);
  assert.equal(await code(safeFetch(`${base}/hang`, { ...local, signal: ctl.signal })), 'aborted');
  const pre = new AbortController();
  pre.abort();
  assert.equal(await code(safeFetch(`${base}/ok`, { ...local, signal: pre.signal })), 'aborted');
});

test('redirects: followed and reported, capped, re-checked per hop, or returned when maxRedirects is 0', async () => {
  const r = await safeFetch(`${base}/redirect?n=3`, local);
  assert.equal(r.text(), 'hello');
  assert.equal(r.redirected, true);
  assert.equal(new URL(r.url).pathname, '/ok');
  assert.equal(await code(safeFetch(`${base}/loop`, local)), 'redirects');
  assert.equal(await code(safeFetch(`${base}/redirect?n=5`, { ...local, maxRedirects: 2 })), 'redirects');
  const raw = await safeFetch(`${base}/redirect?n=1`, { ...local, maxRedirects: 0 });
  assert.equal(raw.status, 302);
  assert.equal(raw.headers.location, '/ok');
  // A hop to another host is checked again: here localhost is reachable only because private targets are allowed.
  assert.equal((await safeFetch(`${base}/to-localhost`, local)).text(), 'hello');
});

test('POST sends the body; 303 switches to GET; credentials do not follow a cross-origin redirect', async () => {
  const r = await safeFetch(`${base}/echo`, { ...local, method: 'POST', body: '{"x":1}', headers: { 'content-type': 'application/json', 'X-Sig': 'abc' } });
  assert.deepEqual(r.json(), { method: 'POST', body: '{"x":1}', auth: null, sig: 'abc' });
  const s = await safeFetch(`${base}/see-other`, { ...local, method: 'POST', body: 'data' });
  assert.deepEqual(s.json(), { method: 'GET', body: '', auth: null, sig: null });
  // 307 keeps the method and body; the new origin (localhost vs 127.0.0.1) does not get the Authorization header.
  const x = await safeFetch(`${base}/to-localhost-echo`, { ...local, method: 'POST', body: 'b', headers: { authorization: 'Bearer secret' } });
  assert.deepEqual(x.json(), { method: 'POST', body: 'b', auth: null, sig: null });
  const same = await safeFetch(`${base}/echo`, { ...local, headers: { authorization: 'Bearer secret' } });
  assert.equal((same.json() as { auth: string }).auth, 'Bearer secret');
  assert.equal(await code(safeFetch(`${base}/ok`, { ...local, method: 'DELETE' as 'GET' })), 'bad-url');
});

test('unresolvable names fail with dns, refused connections with network', async () => {
  assert.equal(await code(safeFetch('https://does-not-exist.invalid/')), 'dns');
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  assert.equal(await code(safeFetch(`http://127.0.0.1:${port}/`, local)), 'network');
});
