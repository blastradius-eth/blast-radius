/**
 * ops over HTTP: OpenAPI, exports (start, follow, list, download, delete), the doctor, auth and admin rules, headers,
 * the file allow-list and traversal attempts, rate limits, and the download fallback without a streaming core.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'ops', featuresDir, env: { BLAST_RATE_LIMITS: 'on' } });
after(env.cleanup);
const { d } = await bootTest(env);

for (let i = 1; i <= 5; i++)
  d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at, verified, name, language) VALUES (1, ?, 'fetched', 0, 1, ?, 'vyper')").run(
    `0x${i.toString(16).padStart(40, '0')}`,
    `Pool, "number" ${i}`,
  );
d.prepare("INSERT INTO features(chain_id, address, feature) VALUES (1, '0x0000000000000000000000000000000000000001', 'vy:raw-call')").run();

const webDir = path.join(env.dir, 'web');
fs.mkdirSync(webDir, { recursive: true });
fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>shell</title>');

const { startServer } = await import('../src/server/server.ts');
const { validateOpenApi } = await import('../src/features/ops/openapi.ts');
const { sendExportFile } = await import('../src/features/ops/index.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { etherscan } = await import('../src/sources/etherscan.ts');
const { CHAINS } = await import('../src/chains.ts');

// The doctor's network checks never leave the machine: every client is mocked.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL) => {
  const u = String(url);
  if (u.includes('coins.llama.fi')) return new Response(JSON.stringify({ coins: { 'coingecko:ethereum': { price: 3000 } } }), { status: 200 });
  if (u.includes('/api/v2/stats')) return new Response(JSON.stringify({ total_blocks: '123' }), { status: 200 });
  return new Response('no', { status: 500 });
}) as typeof fetch;
for (const c of CHAINS) {
  rpc(c.id).batch = async () => [{ result: `0x${c.id.toString(16)}` }, { result: '0x10' }];
  rpc(c.id).call = (async () => '0x6001') as never;
}
let etherscanCalls = 0;
etherscan(1).call = (async () => {
  etherscanCalls++;
  return { status: '1', message: 'OK', result: '0x1234' };
}) as never;
after(() => {
  globalThis.fetch = realFetch;
});

const API = 'api-token-0123456789abcdef';
const ADMIN = 'admin-token-0123456789abcdef';
const servers: http.Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: { apiToken?: string; adminToken?: string } = {}) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir, ...opts });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}

type Res = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; text: string; json: any };
function call(port: number, method: string, p: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...opts.headers };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text, json });
      });
    });
    r.on('error', reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

async function waitJob(port: number, id: string, token?: string) {
  for (let i = 0; i < 400; i++) {
    const j = await call(port, 'GET', `/api/jobs/${id}`, { token });
    if (j.json && !['queued', 'running'].includes(j.json.status)) return j.json;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('job did not finish');
}

const open = await serve();

test('GET /api/ops/openapi.json: valid OpenAPI 3.1 of this server, with its auth settings', async () => {
  const r = await call(open, 'GET', '/api/ops/openapi.json');
  assert.equal(r.status, 200);
  assert.match(String(r.headers['content-type']), /^application\/json/);
  assert.deepEqual(validateOpenApi(r.json), []);
  assert.deepEqual(r.json['x-blast-server'], { authRequired: false, adminRequired: false });
  for (const p of ['/api/ops/exports', '/api/ops/exports/{exportId}', '/api/ops/exports/{exportId}/{file}', '/api/ops/doctor', '/api/ops/openapi.json', '/api/query', '/api/health'])
    assert.ok(r.json.paths[p], p);
});

test('exports: start, follow the job, list, download every file with the right headers, delete', async () => {
  const empty = await call(open, 'GET', '/api/ops/exports');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.exports, []);
  assert.deepEqual(
    empty.json.tables.map((t: { name: string }) => t.name),
    ['contracts', 'features', 'files', 'deployments', 'valuations'],
  );
  assert.equal(empty.json.license.spdx, 'CC0-1.0');
  assert.deepEqual(empty.json.defaultTables, ['contracts', 'features', 'files', 'deployments'], 'valuations are opt-in');
  assert.equal(empty.json.tables.find((t: { name: string }) => t.name === 'valuations').default, false);
  assert.deepEqual(empty.json.viewer, { anonymous: false, canStart: true }, 'a plain local server: anyone may start exports');

  const start = await call(open, 'POST', '/api/ops/exports', { body: { format: 'csv' } });
  assert.equal(start.status, 202, start.text);
  assert.equal(start.json.deduped, false);
  assert.equal(start.json.job.type, 'ops:export');
  const job = await waitJob(open, start.json.job.id);
  assert.equal(job.status, 'done', job.error);
  const id = job.result.id;

  const list = await call(open, 'GET', '/api/ops/exports');
  const x = list.json.exports.find((e: { id: string }) => e.id === id);
  assert.ok(x, 'listed');
  assert.equal(list.json.jobs[0].id, start.json.job.id, 'recent export jobs are listed');
  const one = await call(open, 'GET', `/api/ops/exports/${id}`);
  assert.deepEqual(one.json, x);
  assert.ok(!list.text.includes(env.dir), 'no server paths in the listing');

  const types: Record<string, RegExp> = {
    'contracts.csv.gz': /^application\/gzip$/,
    'manifest.json': /^application\/json; charset=utf-8$/,
    'README.md': /^text\/markdown; charset=utf-8$/,
    LICENSE: /^text\/plain; charset=utf-8$/,
    SHA256SUMS: /^text\/plain; charset=utf-8$/,
  };
  const files = [...x.tables, ...x.files, { file: 'manifest.json' }, { file: 'SHA256SUMS' }];
  assert.equal(files.length, 8, 'the default set (no valuations), README, LICENSE, manifest, SHA256SUMS');
  assert.deepEqual([x.sensitive, x.publishable], [[], true]);
  for (const f of files) {
    const r = await call(open, 'GET', `/api/ops/exports/${id}/${f.file}`);
    assert.equal(r.status, 200, f.file);
    if (types[f.file]) assert.match(String(r.headers['content-type']), types[f.file], f.file);
    assert.equal(r.headers['content-disposition'], `attachment; filename="blast-radius-${id}-${f.file}"`);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.match(String(r.headers['content-security-policy']), /default-src 'self'/);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(Number(r.headers['content-length']), r.body.length);
    if (f.sha256) assert.equal(sha(r.body), f.sha256, `${f.file} matches its listed sha256`);
  }
  const sums = (await call(open, 'GET', `/api/ops/exports/${id}/SHA256SUMS`)).text;
  const manifest = await call(open, 'GET', `/api/ops/exports/${id}/manifest.json`);
  assert.ok(sums.includes(`${sha(manifest.body)}  manifest.json`), 'SHA256SUMS covers the manifest');

  const head = await call(open, 'HEAD', `/api/ops/exports/${id}/contracts.csv.gz`);
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers['content-length']), x.tables.find((t: { file: string }) => t.file === 'contracts.csv.gz').bytes);

  for (const bad of [
    `/api/ops/exports/${id}/contracts.jsonl.gz`, // allowed name, not in this export
    `/api/ops/exports/${id}/kv.csv.gz`,
    `/api/ops/exports/${id}/..%2Fmanifest.json`,
    `/api/ops/exports/${id}/%2e%2e%2fLICENSE`,
    `/api/ops/exports/${id}/LICENSE%00`,
    `/api/ops/exports/${id}/.hidden`,
    '/api/ops/exports/..%2F..%2Fetc/LICENSE',
    '/api/ops/exports/20990101T000000Z-zzzzzzzz/LICENSE',
    '/api/ops/exports/20990101T000000Z-00000000/LICENSE',
    '/api/ops/exports/20990101T000000Z-00000000',
  ]) {
    const r = await call(open, 'GET', bad);
    assert.equal(r.status, 404, bad);
    assert.ok(!r.text.includes('Statement of Purpose'), bad);
  }

  const del = await call(open, 'DELETE', `/api/ops/exports/${id}`);
  assert.deepEqual([del.status, del.json], [200, { deleted: id }]);
  assert.equal((await call(open, 'GET', `/api/ops/exports/${id}`)).status, 404);
  assert.equal((await call(open, 'GET', `/api/ops/exports/${id}/LICENSE`)).status, 404);
  assert.equal((await call(open, 'DELETE', `/api/ops/exports/${id}`)).status, 404);
});

test('POST /api/ops/exports rejects bad requests with the reason', async () => {
  // Servers of their own (each has its own rate limiter): at most 6 POSTs per minute per client on one server.
  const ports = [await serve(), await serve()];
  const cases: [unknown, RegExp][] = [
    [{ format: 'xml' }, /format must be jsonl or csv/],
    [{ format: 'csv', tables: ['kv'] }, /unknown table "kv"/],
    [{ format: 'csv', tables: ['commitments'] }, /unknown table "commitments"/],
    [{ format: 'csv', chains: ['nowhere'] }, /Unknown chain/],
    [{ format: 'csv', chains: [{}] }, /chains must be chain ids or names/],
    [{ format: 'csv', out: '/etc' }, /unknown param "out"/],
    [['csv'], /Send \{"format"/],
  ];
  for (const [i, [body, re]] of cases.entries()) {
    const r = await call(ports[i % 2], 'POST', '/api/ops/exports', { body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, re);
  }
});

test('POST /api/ops/doctor answers the report; {"etherscan": true} spends exactly one call', async () => {
  const r = await call(open, 'POST', '/api/ops/doctor', { body: {} });
  assert.equal(r.status, 200);
  const ids = r.json.checks.map((c: { id: string }) => c.id);
  for (const id of ['node', 'env', 'sqlite', 'migrations', 'wal', 'disk', 'data-dir', 'jobs', 'background', 'features', 'rpc:1', 'etherscan', 'blockscout:1', 'defillama'])
    assert.ok(ids.includes(id), id);
  assert.equal(r.json.checks.find((c: { id: string }) => c.id === 'etherscan').status, 'skip');
  assert.equal(etherscanCalls, 0);
  assert.equal((await call(open, 'POST', '/api/ops/doctor')).status, 200, 'an empty body is {}');
  const withKey = await call(open, 'POST', '/api/ops/doctor', { body: { etherscan: true } });
  assert.equal(withKey.json.checks.find((c: { id: string }) => c.id === 'etherscan').status, 'ok');
  assert.equal(etherscanCalls, 1);
  for (const secret of ['test-infura-id-1', 'test-etherscan-key', 'test-free-key', env.dir]) assert.ok(!withKey.text.includes(secret), `the report never shows ${secret}`);
  // The rate limit (6 a minute per client and server) is on in these tests: a fresh server for the bad bodies.
  const other = await serve();
  for (const body of [{ etherscan: 'yes' }, { etherscan: 1 }, { verbose: true }, [1]]) assert.equal((await call(other, 'POST', '/api/ops/doctor', { body })).status, 400, JSON.stringify(body));
  assert.equal(etherscanCalls, 1);
});

test('the doctor cannot be triggered by another web page: it is a POST, and cross-site POSTs are refused', async () => {
  const open = await serve();
  const get = await call(open, 'GET', '/api/ops/doctor?etherscan=1');
  assert.equal(get.status, 405, 'no GET form (an <img> or a no-cors fetch could fire it)');
  assert.match(String(get.headers.allow), /POST/);
  const before = etherscanCalls;
  for (const site of ['cross-site', 'same-site']) {
    const r = await call(open, 'POST', '/api/ops/doctor', { body: { etherscan: true }, headers: { 'sec-fetch-site': site, 'sec-fetch-mode': 'no-cors', origin: 'https://evil.example' } });
    assert.equal(r.status, 403, site);
  }
  assert.equal(etherscanCalls, before, 'nothing was spent');
  assert.equal((await call(open, 'POST', '/api/ops/doctor', { body: {}, headers: { 'sec-fetch-site': 'same-origin' } })).status, 200, 'the app itself may');
});

test('with tokens: reads need the API token, exports and the doctor need the admin token', async () => {
  const port = await serve({ apiToken: API, adminToken: ADMIN });
  assert.equal((await call(port, 'GET', '/api/ops/openapi.json')).status, 401);
  const spec = await call(port, 'GET', '/api/ops/openapi.json', { token: API });
  assert.equal(spec.status, 200);
  assert.deepEqual(spec.json['x-blast-server'], { authRequired: true, adminRequired: true });
  assert.equal((await call(port, 'GET', '/api/ops/exports')).status, 401);
  const asReader = await call(port, 'GET', '/api/ops/exports', { token: API });
  assert.equal(asReader.status, 200);
  assert.deepEqual(asReader.json.viewer, { anonymous: false, canStart: false }, 'an API reader may not start exports');
  assert.deepEqual((await call(port, 'GET', '/api/ops/exports', { token: ADMIN })).json.viewer, { anonymous: false, canStart: true });
  assert.equal((await call(port, 'POST', '/api/ops/exports', { token: API, body: { format: 'jsonl' } })).status, 403);
  assert.equal((await call(port, 'POST', '/api/ops/doctor', { token: API, body: {} })).status, 403);
  assert.equal((await call(port, 'POST', '/api/ops/doctor', { token: ADMIN, body: {} })).status, 200);

  const start = await call(port, 'POST', '/api/ops/exports', { token: ADMIN, body: { format: 'jsonl', tables: ['features'] } });
  assert.equal(start.status, 202, start.text);
  const job = await waitJob(port, start.json.job.id, API);
  assert.equal(job.status, 'done');
  const dl = await call(port, 'GET', `/api/ops/exports/${job.result.id}/features.jsonl.gz`, { token: API });
  assert.equal(dl.status, 200, 'API readers may download');
  assert.equal((await call(port, 'GET', `/api/ops/exports/${job.result.id}/features.jsonl.gz`)).status, 401, 'not public by default');
  assert.equal((await call(port, 'DELETE', `/api/ops/exports/${job.result.id}`, { token: API })).status, 403);
  assert.equal((await call(port, 'DELETE', `/api/ops/exports/${job.result.id}`, { token: ADMIN })).status, 200);
});

test('starting exports is rate limited (6 per minute per client)', async () => {
  const port = await serve({ apiToken: API, adminToken: ADMIN });
  const statuses: number[] = [];
  for (let i = 0; i < 7; i++) statuses.push((await call(port, 'POST', '/api/ops/exports', { token: ADMIN, body: { format: 'csv', tables: ['deployments'] } })).status);
  assert.ok(statuses.slice(0, 6).every((s) => s === 202 || s === 200), statuses.join());
  const last = await call(port, 'POST', '/api/ops/exports', { token: ADMIN, body: { format: 'csv' } });
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers['retry-after']) > 0);
});

test('without the core streaming helper, a download is read into memory and sent through ctx.send', async () => {
  const port = await serve();
  const start = await call(port, 'POST', '/api/ops/exports', { body: { format: 'jsonl', tables: ['contracts'] } });
  const job = await waitJob(port, start.json.job.id);
  const sent: { status: number; body: unknown; type?: string; headers?: Record<string, unknown> }[] = [];
  const ctx = { method: 'GET', send: (status: number, body: unknown, type?: string, headers?: Record<string, unknown>) => sent.push({ status, body, type, headers }) };
  await sendExportFile(ctx as never, job.result.id, 'contracts.jsonl.gz');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].type, 'application/gzip');
  assert.ok(Buffer.isBuffer(sent[0].body));
  const list = await call(port, 'GET', `/api/ops/exports/${job.result.id}`);
  assert.equal(sha(sent[0].body as Buffer), list.json.tables[0].sha256);
  await assert.rejects(sendExportFile(ctx as never, job.result.id, 'files.jsonl.gz'), /No such export file/);
});
