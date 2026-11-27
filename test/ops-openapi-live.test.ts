/**
 * ops: the OpenAPI document against what the server really answers. Each response (the core's GET endpoints, a query
 * result and its stored commitment, a contract, the jobs, the ops routes) is walked against the schema the document
 * gives for it: a field the server sends that the schema does not list, a value of another type or outside an enum,
 * or a required field that is missing, fails the test. It keeps the hand-written core schemas honest while the core
 * changes (QueryResult.partial, the features listing, contract fields).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { FIXTURE_FEATURES, bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'ops', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);
const { loadFeatures } = await import('../src/core/features.ts');
assert.ok((await loadFeatures({ dir: FIXTURE_FEATURES, only: ['demo'] })).find((f) => f.name === 'demo')?.ok, 'demo fixture loaded');

const A = '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511';
const B = '0x00000000000000000000000000000000000000b2';
seedContract(d, { chain: 1, address: A, name: 'Vyper_contract', version: '0.3.0', sources: 's1', code: 'c1' });
seedContract(d, { chain: 1, address: B, name: 'Vyper_contract', version: '0.3.0', sources: 's1', code: 'c1' });
d.prepare("INSERT INTO features(chain_id, address, feature) VALUES (1, ?, 'vy:nonreentrant-shared-key')").run(A);
d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 17802130, 10, 0, ?, 1)').run(A, '[{"symbol":"ETH","amount":1,"usd":10}]');

const { startServer } = await import('../src/server/server.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { etherscan } = await import('../src/sources/etherscan.ts');
const { chainIds } = await import('../src/chains.ts');

// The doctor's network checks never leave the machine.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL) => {
  const u = String(url);
  if (u.includes('coins.llama.fi')) return new Response(JSON.stringify({ coins: { 'coingecko:ethereum': { price: 3000 } } }), { status: 200 });
  if (u.includes('/api/v2/stats')) return new Response(JSON.stringify({ total_blocks: '123' }), { status: 200 });
  return new Response('no', { status: 500 });
}) as typeof fetch;
for (const id of chainIds()) {
  rpc(id).batch = async () => [{ result: `0x${id.toString(16)}` }, { result: '0x10' }];
  rpc(id).call = (async () => '0x6001') as never;
}
etherscan(1).call = (async () => ({ status: '1', message: 'OK', result: '0x1234' })) as never;
after(() => {
  globalThis.fetch = realFetch;
});

const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
const port = (server.address() as AddressInfo).port;

function call(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: payload ? { 'content-type': 'application/json' } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        let json: any = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/* ------------------------------------------------------------------ the walker */

type Schema = Record<string, any>;

function resolve(doc: any, ref: string): Schema {
  let cur = doc;
  for (const raw of ref.slice(2).split('/')) cur = cur?.[raw.replace(/~1/g, '/').replace(/~0/g, '~')];
  assert.ok(cur && typeof cur === 'object', `unresolved ${ref}`);
  return cur;
}

const jsonType = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const isType = (t: string, v: unknown) =>
  t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' : t === 'null' ? v === null : t === 'array' ? Array.isArray(v) : t === 'object' ? !!v && typeof v === 'object' && !Array.isArray(v) : typeof v === t;

/** Properties a schema documents for an object: its own and those of its allOf members ($refs followed). */
function documented(doc: any, s: Schema): { props: Record<string, Schema> | null; extra: unknown; required: string[] } {
  let props: Record<string, Schema> | null = s.properties ? { ...s.properties } : null;
  let extra = s.additionalProperties;
  const required = [...(Array.isArray(s.required) ? s.required : [])];
  for (const m of Array.isArray(s.allOf) ? s.allOf : []) {
    const sub = documented(doc, m.$ref ? resolve(doc, m.$ref) : m);
    if (sub.props) props = { ...(props ?? {}), ...sub.props };
    extra ??= sub.extra;
    required.push(...sub.required);
  }
  return { props, extra, required };
}

function walk(doc: any, schema: Schema | undefined, value: unknown, at: string, out: string[], depth = 0): void {
  if (!schema || typeof schema !== 'object' || depth > 40) return;
  if (schema.$ref) return walk(doc, resolve(doc, schema.$ref), value, at, out, depth + 1);
  for (const k of ['anyOf', 'oneOf']) {
    if (!Array.isArray(schema[k])) continue;
    const tries = schema[k].map((b: Schema) => {
      const o: string[] = [];
      walk(doc, b, value, at, o, depth + 1);
      return o;
    });
    if (!tries.some((t: string[]) => !t.length)) out.push(...tries.sort((a: string[], b: string[]) => a.length - b.length)[0]);
  }
  const types = schema.type === undefined ? null : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types && !types.some((t: string) => isType(t, value))) return void out.push(`${at}: ${jsonType(value)} where the schema says ${types.join(' | ')}`);
  if (schema.const !== undefined && value !== schema.const) out.push(`${at}: ${JSON.stringify(value)} is not ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) out.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (isType('object', value)) {
    const { props, extra, required } = documented(doc, schema);
    for (const r of required) if (!(r in (value as object))) out.push(`${at}: required ${r} is missing`);
    for (const [k, v] of Object.entries(value as object)) {
      if (props && k in props) walk(doc, props[k], v, `${at}.${k}`, out, depth + 1);
      else if (extra && typeof extra === 'object') walk(doc, extra as Schema, v, `${at}.${k}`, out, depth + 1);
      else if (props && extra !== true) out.push(`${at}: undocumented field ${k}`);
    }
  }
  if (Array.isArray(value) && schema.items) value.slice(0, 50).forEach((v, i) => walk(doc, schema.items, v, `${at}[${i}]`, out, depth + 1));
}

/** The documented schema of a route's success answer, and the problems walking `value` against it finds. */
function check(doc: any, method: string, template: string, code: string, value: unknown): string[] {
  const op = doc.paths[template]?.[method];
  assert.ok(op, `${method} ${template} is documented`);
  const schema = op.responses?.[code]?.content?.['application/json']?.schema;
  assert.ok(schema && Object.keys(schema).length, `${method} ${template} documents its ${code} body`);
  const out: string[] = [];
  walk(doc, schema, value, `${method.toUpperCase()} ${template}`, out);
  return out;
}

/* ------------------------------------------------------------------ the answers */

test('every answer matches its documented schema: no undocumented fields, types and enums as documented', async () => {
  const doc = (await call('GET', '/api/ops/openapi.json')).json;
  assert.equal(doc.openapi, '3.1.0');
  const problems: string[] = [];
  const get = async (p: string) => {
    const r = await call('GET', p);
    assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.json)?.slice(0, 200)}`);
    return r.json;
  };

  // a query (value: false needs no network) and the commitment it stored
  const q = await call('POST', '/api/query', { chains: [1], language: 'vyper', compiler: '0.3.0', value: false, label: 'schema walk' });
  assert.equal(q.status, 200, JSON.stringify(q.json));
  assert.ok(q.json.results.length >= 2, 'the query found the seeded contracts');
  problems.push(...check(doc, 'post', '/api/query', '200', q.json));
  problems.push(...check(doc, 'get', '/api/commitments/{commitmentId}', '200', await get(`/api/commitments/${q.json.commitment.id}`)));

  // an export, its job and the listings
  const start = await call('POST', '/api/ops/exports', { format: 'jsonl', tables: ['contracts', 'valuations'] });
  assert.equal(start.status, 202);
  problems.push(...check(doc, 'post', '/api/ops/exports', '202', start.json));
  let job = start.json.job;
  for (let i = 0; i < 400 && ['queued', 'running'].includes(job.status); i++) {
    await new Promise((r) => setTimeout(r, 25));
    job = await get(`/api/jobs/${job.id}`);
  }
  assert.equal(job.status, 'done', job.error);
  problems.push(...check(doc, 'get', '/api/jobs/{jobId}', '200', job));
  problems.push(...check(doc, 'get', '/api/jobs', '200', await get('/api/jobs')));
  problems.push(...check(doc, 'get', '/api/ops/exports', '200', await get('/api/ops/exports')));
  problems.push(...check(doc, 'get', '/api/ops/exports/{exportId}', '200', await get(`/api/ops/exports/${job.result.id}`)));

  for (const [p, template] of [
    ['/api/health', '/api/health'],
    ['/api/stats', '/api/stats'],
    ['/api/chains', '/api/chains'],
    ['/api/presets', '/api/presets'],
    ['/api/features', '/api/features'],
    ['/api/web-modules', '/api/web-modules'],
    ['/api/replays', '/api/replays'],
    [`/api/contract/1/${A}?block=17802130`, '/api/contract/{chain}/{address}'],
    [`/api/contract/${A}`, '/api/contract/{address}'],
  ])
    problems.push(...check(doc, 'get', template, '200', await get(p)));
  const doctor = await call('POST', '/api/ops/doctor', {});
  assert.equal(doctor.status, 200, JSON.stringify(doctor.json));
  problems.push(...check(doc, 'post', '/api/ops/doctor', '200', doctor.json));

  assert.deepEqual(problems, [], `the server answers what the OpenAPI document does not say:\n${problems.join('\n')}`);
});

test('the walker itself catches an undocumented field, a wrong type, a bad enum value and a missing required field', () => {
  const doc = { components: { schemas: { T: { type: 'object', properties: { a: { type: 'integer' }, e: { enum: ['x'] } }, required: ['a'] } } } };
  const out: string[] = [];
  walk(doc, { $ref: '#/components/schemas/T' }, { a: 'no', e: 'y', extra: 1 }, 'v', out);
  walk(doc, { $ref: '#/components/schemas/T' }, {}, 'w', out);
  assert.deepEqual(out, ['v.a: string where the schema says integer', 'v.e: "y" is not one of ["x"]', 'v: undocumented field extra', 'w: required a is missing']);
});
