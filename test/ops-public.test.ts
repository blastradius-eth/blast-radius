/**
 * ops with BLAST_OPS_PUBLIC_EXPORTS=1: on a server that needs a token, the export listing and downloads become
 * public (an instance publishing its dataset), while starting, deleting, the doctor and the OpenAPI document do not.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'ops', featuresDir, env: { BLAST_OPS_PUBLIC_EXPORTS: '1' } });
after(env.cleanup);
const { d } = await bootTest(env);
d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at, verified, name) VALUES (1, ?, 'fetched', 0, 1, 'Pub')").run(`0x${'1'.repeat(40)}`);

const { startServer } = await import('../src/server/server.ts');
const { runExport } = await import('../src/features/ops/export.ts');
const registry = await import('../src/core/registry.ts');

const API = 'api-token-0123456789abcdef0123456789';
const ADMIN = 'admin-token-0123456789abcdef0123456789';
const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: API, adminToken: ADMIN });
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
const port = (server.address() as AddressInfo).port;

function call(method: string, p: string, token?: string): Promise<{ status: number; json: any; length: number }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const b = Buffer.concat(chunks);
        let json: any = null;
        try {
          json = JSON.parse(b.toString('utf8'));
        } catch {
          /* binary */
        }
        resolve({ status: res.statusCode ?? 0, json, length: b.length });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

test('the routes say they are public', () => {
  const pub = registry
    .routes()
    .filter((r) => registry.ownerOf(r) === 'feature:ops' && r.public)
    .map((r) => r.method);
  assert.deepEqual(pub, ['GET', 'GET', 'GET'], 'listing, one export, download');
});

test('anonymous visitors may list and download exports, and nothing else', async () => {
  const { id } = await runExport({ format: 'jsonl', tables: ['contracts'] });
  const list = await call('GET', '/api/ops/exports');
  assert.equal(list.status, 200);
  assert.equal(list.json.exports[0].id, id);
  assert.deepEqual(list.json.jobs, [], 'job details are not shown to anonymous visitors');
  assert.equal(list.json.publicDownloads, true);
  assert.equal((await call('GET', `/api/ops/exports/${id}`)).status, 200);
  const dl = await call('GET', `/api/ops/exports/${id}/contracts.jsonl.gz`);
  assert.equal(dl.status, 200);
  assert.ok(dl.length > 0);
  assert.equal((await call('GET', `/api/ops/exports/${id}/LICENSE`)).status, 200);

  assert.equal((await call('POST', '/api/ops/exports')).status, 401);
  assert.equal((await call('DELETE', `/api/ops/exports/${id}`)).status, 401);
  assert.equal((await call('POST', '/api/ops/doctor')).status, 401);
  assert.equal((await call('GET', '/api/ops/openapi.json')).status, 401);
  const withToken = await call('GET', '/api/ops/exports', API);
  assert.equal(withToken.json.exports[0].id, id);
});

test('an export that holds query-derived data is never public: valuations or addresses added by hand need the token', async () => {
  const open = await runExport({ format: 'csv', tables: ['contracts'] });
  const withValuations = await runExport({ format: 'jsonl', tables: ['contracts', 'valuations'] });
  const withManual = await runExport({ format: 'jsonl', includeManual: true });
  const anon = await call('GET', '/api/ops/exports');
  const ids = anon.json.exports.map((x: { id: string }) => x.id);
  assert.ok(ids.includes(open.id), 'a publishable export is listed');
  assert.ok(!ids.includes(withValuations.id) && !ids.includes(withManual.id), 'sensitive exports are not listed for anonymous visitors');
  assert.deepEqual(anon.json.viewer, { anonymous: true, canStart: false });
  for (const id of [withValuations.id, withManual.id]) {
    assert.equal((await call('GET', `/api/ops/exports/${id}`)).status, 404, 'the same answer as for a missing export');
    for (const f of ['contracts.jsonl.gz', 'manifest.json', 'LICENSE']) assert.equal((await call('GET', `/api/ops/exports/${id}/${f}`)).status, 404, `${id}/${f}`);
    assert.equal((await call('GET', `/api/ops/exports/${id}`, API)).status, 200, 'with the token it is there');
    assert.equal((await call('GET', `/api/ops/exports/${id}/contracts.jsonl.gz`, API)).status, 200);
  }
  assert.equal((await call('GET', `/api/ops/exports/${withValuations.id}/valuations.jsonl.gz`, API)).status, 200);
  const signedIn = await call('GET', '/api/ops/exports', API);
  const mine = signedIn.json.exports.find((x: { id: string }) => x.id === withValuations.id);
  assert.deepEqual([mine.sensitive, mine.publishable], [['valuations'], false]);
  assert.deepEqual(signedIn.json.viewer, { anonymous: false, canStart: false }, 'the API token alone does not start exports');
  assert.equal((await call('GET', `/api/ops/exports/${open.id}/contracts.csv.gz`)).status, 200);
});
