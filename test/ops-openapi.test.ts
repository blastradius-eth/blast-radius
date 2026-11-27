/**
 * ops: the OpenAPI 3.1 document (regex -> path templates, generation from the live registry, structural validation,
 * the CLI command). Loads the ops feature and, from the test fixtures, the demo feature (one of each hook).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { FIXTURE_FEATURES, bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'ops', featuresDir });
after(env.cleanup);
await bootTest(env);
const { loadFeatures } = await import('../src/core/features.ts');
const demo = await loadFeatures({ dir: FIXTURE_FEATURES, only: ['demo'] });
assert.ok(demo.find((f) => f.name === 'demo')?.ok, 'demo fixture loaded');

const oa = await import('../src/features/ops/openapi.ts');
const registry = await import('../src/core/registry.ts');

/* ------------------------------------------------------------------ templates */

const paths = (re: RegExp) => oa.routeTemplates(re)?.map((t) => t.path) ?? null;

test('literal routes', () => {
  assert.deepEqual(paths(/^\/api\/health$/), ['/api/health']);
  assert.deepEqual(paths(/^\/api\/ops\/openapi\.json$/), ['/api/ops/openapi.json']);
  assert.deepEqual(paths(/^\/login$/), ['/login']);
});

test('the contract route: optional chain, optional /file, readable names, capture indexes', () => {
  const t = oa.routeTemplates(/^\/api\/contract\/(?:([A-Za-z0-9-]{1,24})\/)?(0x[0-9a-fA-F]{40})(\/file)?$/)!;
  assert.deepEqual(
    t.map((x) => x.path),
    ['/api/contract/{address}', '/api/contract/{address}/file', '/api/contract/{chain}/{address}', '/api/contract/{chain}/{address}/file'],
  );
  const full = t.find((x) => x.path === '/api/contract/{chain}/{address}/file')!;
  assert.deepEqual(full.params, [
    { name: 'chain', pattern: '[A-Za-z0-9-]{1,24}', index: 0 },
    { name: 'address', pattern: '0x[0-9a-fA-F]{40}', index: 1 },
  ]);
  assert.deepEqual(t[0].params, [{ name: 'address', pattern: '0x[0-9a-fA-F]{40}', index: 1 }], 'ctx.params index survives a skipped group');
});

test('literal alternatives become separate paths; ids take their name from the path', () => {
  assert.deepEqual(paths(/^\/api\/commitments\/([0-9a-f]{16})(\.csv|\.json)?$/), [
    '/api/commitments/{commitmentId}',
    '/api/commitments/{commitmentId}.csv',
    '/api/commitments/{commitmentId}.json',
  ]);
  assert.deepEqual(paths(/^\/api\/jobs\/([0-9a-f]{16})\/cancel$/), ['/api/jobs/{jobId}/cancel']);
  assert.deepEqual(paths(/^\/api\/replays\/([\w-]+)$/), ['/api/replays/{replayId}']);
  assert.deepEqual(paths(/^\/api\/cases\/(\d+)\/notes$/), ['/api/cases/{caseId}/notes']);
  assert.deepEqual(paths(/^\/api\/valuation\/(\d+)\/(0x[0-9a-fA-F]{40})$/), ['/api/valuation/{chainId}/{address}']);
  assert.deepEqual(paths(/^\/api\/x\/(?:a|b)\/y$/), ['/api/x/a/y', '/api/x/b/y']);
});

test('named groups name the parameter; a group with inner alternation stays one parameter', () => {
  const t = oa.routeTemplates(/^\/api\/ops\/exports\/(?<exportId>\d{8}T\d{6}Z-[0-9a-f]{8})\/(?<file>(?:a|b)\.gz|LICENSE)$/)!;
  assert.deepEqual(t, [
    {
      path: '/api/ops/exports/{exportId}/{file}',
      params: [
        { name: 'exportId', pattern: '\\d{8}T\\d{6}Z-[0-9a-f]{8}', index: 0 },
        { name: 'file', pattern: '(?:a|b)\\.gz|LICENSE', index: 1 },
      ],
    },
  ]);
  const same = oa.routeTemplates(/^\/api\/x\/(\d+)\/(\d+)$/)!;
  assert.deepEqual(
    same[0].params.map((p) => p.name),
    ['xId', 'param'],
  );
});

test('regexes outside the subset are not turned into templates', () => {
  for (const re of [
    /^\/api\/a|\/api\/b$/, // top-level alternation
    /^\/api\/(?=x)x$/, // lookahead
    /^\/api\/(\d+)+$/, // repeated group
    /^\/api\/.+$/, // wildcard outside a capture
    /^\/api\/a+$/, // quantified literal
    /^\/api\/x/, // not anchored
    /^\/api\/x$/i, // case-insensitive
    /^\/api\/\d+$/, // class escape outside a capture
    /^([\w/]+)$/, // the whole path is a parameter: nothing literal to start with
  ])
    assert.equal(oa.routeTemplates(re), null, String(re));
  assert.deepEqual(paths(/^\/api\/x$/su), ['/api/x'], 'the s and u flags do not change paths');
  assert.deepEqual(paths(/^(\/api)$/), ['/api'], 'a capture of literal text is just that text');
});

test('feature routes are unwrapped from the core namespace guard', () => {
  const ops = registry.routes().find((r) => registry.ownerOf(r) === 'feature:ops' && r.method === 'DELETE')!;
  assert.match(ops.path.source, /^\^\(\?=/, 'the core stores feature routes wrapped');
  const p = oa.routePattern(ops);
  assert.equal(p.source, '^\\/api\\/ops\\/exports\\/(?<exportId>\\d{8}T\\d{6}Z-[0-9a-f]{8})$');
  const core = registry.routes().find((r) => registry.ownerOf(r) === 'core')!;
  assert.equal(oa.routePattern(core), core.path);
});

/* ------------------------------------------------------------------ the document */

const doc = oa.buildOpenApi({ server: { authRequired: false, adminRequired: false } }) as any;
const ops = Object.entries(doc.paths).flatMap(([p, item]: [string, any]) => Object.entries(item).map(([m, op]: [string, any]) => ({ path: p, method: m, op })));

test('the generated document is structurally valid OpenAPI 3.1', () => {
  assert.deepEqual(oa.validateOpenApi(doc), []);
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(doc.jsonSchemaDialect, 'https://spec.openapis.org/oas/3.1/dialect/base');
  assert.equal(doc.info.title, 'Blast Radius API');
  assert.equal(doc.info.license.identifier, 'MIT');
  assert.deepEqual(doc['x-blast-server'], { authRequired: false, adminRequired: false });
  assert.ok(JSON.parse(JSON.stringify(doc)), 'plain JSON');
});

test('every registered route is documented, by template or by pattern', () => {
  const unmapped = doc['x-blast-unmapped-routes'] ?? [];
  for (const r of registry.routes()) {
    const pattern = oa.routePattern(r).source;
    const found = ops.some((o) => o.method === r.method.toLowerCase() && o.op['x-blast-pattern'] === pattern) || unmapped.some((u: any) => u.method === r.method && u.pattern === pattern);
    assert.ok(found, `${r.method} ${pattern}`);
  }
  assert.deepEqual(unmapped, [], 'core, ops and demo routes all have templates');
  const tags = doc.tags.map((t: { name: string }) => t.name);
  assert.equal(tags[0], 'core');
  assert.ok(tags.includes('ops') && tags.includes('demo'));
  const ping = doc.paths['/api/demo/ping'].get;
  assert.deepEqual(ping.tags, ['demo']);
  assert.equal(ping['x-blast-owner'], 'feature:demo');
  assert.equal(ping['x-blast-pattern'], '^\\/api\\/demo\\/ping$');
});

test('auth: public routes need nothing, reads take the API token, writes the admin token', () => {
  const sec = (p: string, m: string) => doc.paths[p][m].security;
  assert.deepEqual(sec('/api/health', 'get'), []);
  assert.deepEqual(sec('/login', 'get'), []);
  assert.deepEqual(sec('/api/stats', 'get'), [{ bearerAuth: [] }, { cookieAuth: [] }]);
  assert.deepEqual(sec('/api/query', 'post'), [{ bearerAuth: [] }, { cookieAuth: [] }], 'the query is not a write');
  for (const [p, m] of [
    ['/api/jobs', 'post'],
    ['/api/index', 'post'],
    ['/api/ops/exports', 'post'],
    ['/api/ops/exports/{exportId}', 'delete'],
    ['/api/ops/doctor', 'post'],
    ['/api/demo/echo', 'post'],
  ]) {
    assert.deepEqual(sec(p, m), [{ adminBearerAuth: [] }, { cookieAuth: [] }], `${m} ${p}`);
    assert.equal(doc.paths[p][m]['x-blast-write'], true);
    assert.ok(doc.paths[p][m].responses['403']);
  }
  assert.equal(doc.components.securitySchemes.cookieAuth.name, 'blast_session');
  for (const o of ops) assert.equal(!o.op.security.length, !!registry.routes().find((r) => oa.routePattern(r).source === o.op['x-blast-pattern'] && r.method.toLowerCase() === o.method)?.public);
});

test('rate limits, path parameters and examples', () => {
  const echo = doc.paths['/api/demo/echo'].post;
  assert.deepEqual(echo['x-blast-rate-limit'], { requests: 3, per: 'minute', scope: 'client IP' });
  assert.ok(echo.responses['429'].headers['Retry-After']);
  assert.equal(doc.paths['/api/query'].post['x-blast-rate-limit'].requests, 60);
  const c = doc.paths['/api/contract/{chain}/{address}'].get;
  const addr = c.parameters.find((p: any) => p.name === 'address');
  assert.deepEqual(addr.schema, { type: 'string', pattern: '^(?:0x[0-9a-fA-F]{40})$' });
  assert.match(addr.example, new RegExp(addr.schema.pattern));
  for (const o of ops)
    for (const p of o.op.parameters ?? [])
      if (p.in === 'path' && p.example !== undefined) assert.match(String(p.example), new RegExp(p.schema.pattern), `${o.method} ${o.path} ${p.name}`);
  const file = doc.paths['/api/ops/exports/{exportId}/{file}'].get.parameters.find((p: any) => p.name === 'file');
  assert.ok(new RegExp(file.schema.pattern).test('contracts.csv.gz') && !new RegExp(file.schema.pattern).test('kv.csv.gz'), 'the allow-list is the documented pattern');
  assert.deepEqual(doc.paths['/api/contract/{address}/file'].get.parameters.find((p: any) => p.in === 'query'), {
    name: 'path',
    in: 'query',
    required: true,
    schema: { type: 'string' },
    description: "Source file path, as listed in the contract's files",
  });
});

test('core schemas: Query with registered condition fields, ResultRow extras per enricher, job params', () => {
  const s = doc.components.schemas;
  for (const name of ['Query', 'QueryResult', 'ResultRow', 'Commitment', 'Job', 'Chain', 'Stats', 'Contract', 'ExportSummary', 'DoctorReport']) assert.ok(s[name], name);
  assert.equal(s.Query.properties.demoPrefix['x-blast-condition'].owner, 'feature:demo');
  assert.equal(s.Query.properties.demoPrefix['x-blast-condition'].seeds, true);
  assert.equal(s.Query.properties.demoNot['x-blast-condition'].seeds, false);
  assert.ok(s.ResultRow.properties.extras.properties.demo, 'the demo enricher is listed');
  assert.equal(doc.paths['/api/query'].post.requestBody.content['application/json'].schema.$ref, '#/components/schemas/QueryRequest');
  assert.equal(s['JobParams.ops.export'].properties.format.enum.join(), 'jsonl,csv');
  assert.ok(s.JobRequest.properties.params.anyOf.some((x: any) => x.$ref === '#/components/schemas/JobParams.ops.export'));
  assert.ok(s.JobRequest.properties.type.enum.includes('demo:count'));
});

test('route metadata from the registry: summary, params, query, body and response schemas', async () => {
  registry.registerRoutes({
    method: 'GET',
    path: /^\/api\/zzmeta\/(\d+)\/(0x[0-9a-fA-F]{40})$/,
    summary: 'A documented route',
    describe: 'one-liner',
    params: { type: 'array', prefixItems: [{ description: 'the chain', examples: ['8453'] }, { description: 'the contract' }] },
    query: { type: 'object', properties: { limit: { type: 'integer', description: 'how many', maximum: 9 } }, required: ['limit'] },
    response: { type: 'object', properties: { x: { type: 'string' } } },
    handler: (ctx) => ctx.send(200, {}),
  });
  registry.registerRoutes({ method: 'PUT', path: /^\/api\/zzmeta\/thing$/, body: { type: 'object', properties: { n: { type: 'integer' } } }, handler: (ctx) => ctx.send(200, {}) });
  const d2 = oa.buildOpenApi() as any;
  assert.deepEqual(oa.validateOpenApi(d2), []);
  const g = d2.paths['/api/zzmeta/{chainId}/{address}'].get;
  assert.equal(g.summary, 'A documented route');
  assert.equal(g['x-blast-describe'], 'one-liner');
  const [chain, address, limit] = g.parameters;
  assert.equal(chain.description, 'the chain');
  assert.equal(chain.example, '8453');
  assert.equal(chain.schema.pattern, '^(?:\\d+)$', 'the route regex wins over documented patterns');
  assert.equal(address.description, 'the contract');
  assert.deepEqual(limit, { name: 'limit', in: 'query', required: true, schema: { type: 'integer', maximum: 9 }, description: 'how many' });
  assert.deepEqual(g.responses['200'].content['application/json'].schema, { type: 'object', properties: { x: { type: 'string' } } });
  assert.deepEqual(d2.paths['/api/zzmeta/thing'].put.requestBody.content['application/json'].schema, { type: 'object', properties: { n: { type: 'integer' } } });
  assert.equal(d2['x-blast-server'], undefined, 'no server facts when generated outside a request');
});

test('the validator finds broken documents', () => {
  const base = () => JSON.parse(JSON.stringify(doc));
  const broken: [string, (d: any) => void, RegExp][] = [
    ['version', (d) => (d.openapi = '3.0.3'), /openapi must be "3\.1\.x"/],
    ['no responses', (d) => (d.paths['/api/stats'].get.responses = {}), /responses are required/],
    ['undeclared template param', (d) => (d.paths['/api/jobs/{jobId}'].get.parameters = []), /template \{jobId\} has no path parameter/],
    ['optional path param', (d) => (d.paths['/api/jobs/{jobId}'].get.parameters[0].required = false), /must be required/],
    ['dangling ref', (d) => (d.paths['/api/stats'].get.responses['200'].content['application/json'].schema = { $ref: '#/components/schemas/Nope' }), /unresolved \$ref/],
    ['duplicate operationId', (d) => (d.paths['/api/chains'].get.operationId = d.paths['/api/stats'].get.operationId), /duplicate operationId/],
    ['identical templates', (d) => (d.paths['/api/jobs/{other}'] = { get: { responses: { 200: { description: 'x' } }, parameters: [{ name: 'other', in: 'path', required: true, schema: {} }] } }), /identical templates/],
    ['undeclared scheme', (d) => (d.paths['/api/stats'].get.security = [{ nope: [] }]), /undeclared scheme nope/],
    ['undeclared tag', (d) => (d.paths['/api/stats'].get.tags = ['ghost']), /tag ghost is not declared/],
    ['bad status code', (d) => (d.paths['/api/stats'].get.responses['999'] = { description: 'x' }), /bad response code 999/],
  ];
  for (const [what, mutate, re] of broken) {
    const d = base();
    mutate(d);
    const errs = oa.validateOpenApi(d);
    assert.ok(
      errs.some((e) => re.test(e)),
      `${what}: ${errs.join(' | ')}`,
    );
  }
});

test('CLI: ops openapi prints the document; --check validates it', async () => {
  const cmd = registry.commands().find((c) => c.name === 'ops openapi')!;
  const chunks: string[] = [];
  const write = process.stdout.write;
  // Keep what the command prints (strings); pass the test runner's own (binary) messages through.
  process.stdout.write = ((s: unknown, ...rest: unknown[]) => (typeof s === 'string' ? (chunks.push(s), true) : (write as (...a: unknown[]) => boolean).call(process.stdout, s, ...rest))) as typeof process.stdout.write;
  try {
    await cmd.run({ values: {}, positionals: [] });
    await cmd.run({ values: { check: true }, positionals: [] });
  } finally {
    process.stdout.write = write;
  }
  const printed = JSON.parse(chunks.join(''));
  assert.equal(printed.openapi, '3.1.0');
  assert.ok(printed.paths['/api/ops/openapi.json']);
  assert.ok(!process.exitCode, '--check passes');
});

test('the published Query limits are the server’s (QUERY_LIMITS): a client validating against them never refuses a query the server takes', async () => {
  const { QUERY_LIMITS } = await import('../src/server/routes-core.ts');
  const q = doc.components.schemas.Query.properties;
  assert.equal(q.compiler.maxLength, QUERY_LIMITS.compiler);
  assert.deepEqual([q.features.maxItems, q.features.items.maxLength], [QUERY_LIMITS.features.items, QUERY_LIMITS.features.length]);
  assert.deepEqual([q.inherits.maxItems, q.inherits.items.maxLength], [QUERY_LIMITS.inherits.items, QUERY_LIMITS.inherits.length]);
  assert.equal(q.libraries.maxItems, QUERY_LIMITS.libraries.items);
  const lib = doc.components.schemas.LibraryCondition.properties;
  assert.deepEqual([lib.file.maxLength, lib.version.maxLength, lib.lib.maxLength], [QUERY_LIMITS.libraries.file, QUERY_LIMITS.libraries.version, QUERY_LIMITS.libraries.lib]);
});
