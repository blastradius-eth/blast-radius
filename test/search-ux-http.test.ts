/**
 * search-ux over HTTP (every route, its errors, auth and rate limits) and through the CLI, on a temp database with
 * only this feature loaded and a real server on an ephemeral port.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO, bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'search-ux', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const reg = await import('../src/core/registry.ts');
const { startServer } = await import('../src/server/server.ts');
const store = await import('../src/features/search-ux/store.ts');

const API = 'api-token-0123456789abcdef-0123456789';
const ADMIN = 'admin-token-0123456789abcdef-0123456789';
const servers: http.Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: Parameters<typeof startServer>[0] & object = {}) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, ...opts });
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

/**
 * Run the real CLI in a child process on this test's database (the test runner owns this process's stdout).
 * Resolves with the exit code, stdout and stderr.
 */
function run(argv: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.ts'), ...argv], {
    encoding: 'utf8',
    env: { ...process.env, BLAST_FEATURES_DIR: featuresDir, BLAST_FEATURES: 'search-ux', BLAST_DB: env.dbFile },
    timeout: 30_000,
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

const A1 = '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511';
const A2 = '0xc4c319e2d4d66cca4464c0c2b32c9bd23ebe784e';
const A3 = '0x9848482da3ee3076165ce6497eda906e66bb85c5';
function seedRun(id: string, createdAt: number, query: Record<string, unknown>, rows: [string, number][], block: number) {
  const results = rows.map(([address, usd], i) => ({ rank: i + 1, chainId: 1, address, name: `\u001b[2J<img src=x onerror=alert(${i})>`, match: 'direct', role: 'deployment', totalUsd: usd }));
  const result = {
    query,
    chains: [1],
    blocks: { '1': block },
    block,
    generatedAt: createdAt,
    counts: { sourceMatches: rows.length, deployments: rows.length, withValue: rows.length, returned: rows.length },
    totalUsd: rows.reduce((s, r) => s + r[1], 0),
    commitment: { id, listHash: id.repeat(4), version: 2 },
    results,
  };
  d.prepare('INSERT INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    createdAt,
    JSON.stringify(query),
    block,
    rows.length,
    result.totalUsd,
    id.repeat(4),
    JSON.stringify({ canonical: '{}', result }),
  );
}
const VYPER = { chains: [1], language: 'vyper', compiler: '0.2.15 || 0.2.16 || 0.3.0', features: ['vy:nonreentrant-shared-key'] };
seedRun('a000000000000001', 1_700_000_000, { ...VYPER, block: 17802130, label: 'exploit morning' }, [[A1, 60e6], [A2, 20e6], [A3, 5e5]], 17802130);
seedRun('b000000000000002', 1_800_000_000, { ...VYPER, block: 'latest' }, [[A2, 1e3], [A3, 4e5]], 23_000_000);
seedContract(d, { chain: 1, address: A1, name: 'Curve CRV/ETH', version: '0.3.0' });
d.prepare('INSERT INTO features(chain_id, address, feature) VALUES (1, ?, ?), (1, ?, ?)').run(A1, 'vy:nonreentrant-shared-key', A1, 'inherits:Owned');

const open = await serve();

test('every search-ux route lives under /api/search-ux/ and is documented', () => {
  const mine = reg.routes().filter((r) => reg.ownerOf(r) === 'feature:search-ux');
  assert.equal(mine.length, 11);
  for (const r of mine) {
    assert.match(r.path.source, /search-ux/, r.path.source);
    assert.doesNotMatch(r.path.flags, /[gy]/);
    assert.ok(r.describe && r.describe.length > 10, `${r.method} ${r.path.source} has a describe`);
    assert.ok(r.summary, `${r.method} ${r.path.source} has a summary`);
    assert.ok(r.rateLimit && r.rateLimit > 0, `${r.method} ${r.path.source} is rate-limited`);
  }
  const cmds = reg.commands().filter((c) => reg.ownerOf(c) === 'feature:search-ux');
  assert.deepEqual(cmds.map((c) => c.name).sort(), ['search-ux compare', 'search-ux fields', 'search-ux runs', 'search-ux saved add', 'search-ux saved list', 'search-ux saved rm', 'search-ux saved run', 'search-ux suggest']);
  for (const c of cmds) {
    assert.ok(c.group && c.usage, c.name);
    for (const [k, o] of Object.entries(c.options ?? {})) assert.ok(o.describe, `${c.name} --${k}`);
  }
});

test('saved searches over HTTP: create, read, update, list, delete', async () => {
  const created = await call(open, 'POST', '/api/search-ux/saved', { body: { name: 'Vyper lock', query: { ...VYPER, block: 17802130 }, notes: '<b>not markup</b>' } });
  assert.equal(created.status, 201);
  const s = created.json.saved;
  assert.equal(s.name, 'Vyper lock');
  assert.equal(s.notes, '<b>not markup</b>', 'stored as text; the web app escapes it');
  assert.equal(s.lastRunId, 'a000000000000001', 'linked to the stored run of the same search');
  assert.equal(s.lastRun.label, 'exploit morning');
  assert.equal((await call(open, 'GET', `/api/search-ux/saved/${s.id}`)).json.saved.id, s.id);
  const patched = await call(open, 'PATCH', `/api/search-ux/saved/${s.id}`, { body: { pinned: true, name: 'Vyper lock (exploit day)' } });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.saved.pinned, true);
  await call(open, 'POST', '/api/search-ux/saved', { body: { name: 'Second', query: { compiler: '0.3.0' } } });
  const list = await call(open, 'GET', '/api/search-ux/saved');
  assert.deepEqual(
    list.json.saved.map((x: { name: string }) => x.name),
    ['Vyper lock (exploit day)', 'Second'],
  );

  const errors: [string, string, unknown, number, RegExp][] = [
    ['POST', '/api/search-ux/saved', { name: 'x', query: { language: 'vyper' } }, 400, /Add at least one condition/],
    ['POST', '/api/search-ux/saved', { name: 'VYPER LOCK (exploit day)', query: { compiler: '0.3.0' } }, 409, /already exists/],
    ['POST', '/api/search-ux/saved', [1, 2], 400, /Send/],
    ['PATCH', `/api/search-ux/saved/${s.id}`, { query: { feature: ['x'] } }, 400, /unknown query field/],
    ['PATCH', '/api/search-ux/saved/99999', { pinned: false }, 404, /No saved search/],
    ['DELETE', '/api/search-ux/saved/99999', undefined, 404, /No such saved search/],
    ['GET', '/api/search-ux/saved/99999', undefined, 404, /No such saved search/],
  ];
  for (const [method, p, body, status, re] of errors) {
    const r = await call(open, method, p, { body });
    assert.equal(r.status, status, `${method} ${p}`);
    assert.match(r.json.error, re, `${method} ${p}`);
  }
  assert.equal((await call(open, 'GET', '/api/search-ux/saved/abc')).status, 404, 'non-numeric ids never reach the handler');
  assert.equal((await call(open, 'PUT', '/api/search-ux/saved')).status, 405);
  const form = await call(open, 'POST', '/api/search-ux/saved', { raw: 'name=x', headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' } });
  assert.equal(form.status, 415, 'a browser must send JSON (no form CSRF)');
  const del = await call(open, 'DELETE', `/api/search-ux/saved/${s.id}`);
  assert.deepEqual(del.json, { deleted: true, id: s.id });
});

test('runs, one run, and compare (JSON and CSV) over HTTP', async () => {
  const runs = await call(open, 'GET', '/api/search-ux/runs?limit=1');
  assert.equal(runs.status, 200);
  assert.deepEqual(
    runs.json.runs.map((r: { id: string }) => r.id),
    ['b000000000000002'],
  );
  assert.equal(runs.json.next, 'b000000000000002');
  assert.equal(runs.json.pending, 0, 'every stored run is indexed');
  assert.equal(runs.json.runs[0].prevId, null, '"latest" and block 17802130 are different searches');
  assert.ok(!('results' in runs.json.runs[0]), 'no rows in listings');
  const page2 = await call(open, 'GET', `/api/search-ux/runs?limit=1&before=${runs.json.next}`);
  assert.deepEqual(
    page2.json.runs.map((r: { id: string }) => r.id),
    ['a000000000000001'],
  );
  assert.equal(page2.json.next, null);
  const one = await call(open, 'GET', '/api/search-ux/runs/a000000000000001');
  assert.equal(one.json.run.label, 'exploit morning');
  assert.equal(one.json.pending, 0);
  assert.equal((await call(open, 'GET', '/api/search-ux/runs/ffffffffffffffff')).status, 404);
  for (const bad of ['/api/search-ux/runs?limit=0', '/api/search-ux/runs?limit=201', '/api/search-ux/runs?before=xyz', '/api/search-ux/runs?sameAs=' + 'a'.repeat(17)])
    assert.equal((await call(open, 'GET', bad)).status, 400, bad);

  const c = await call(open, 'GET', '/api/search-ux/compare?a=a000000000000001&b=b000000000000002');
  assert.equal(c.status, 200);
  assert.deepEqual([c.json.counts.added, c.json.counts.removed, c.json.counts.changed, c.json.counts.unchanged, c.json.counts.drained], [0, 1, 2, 0, 1]);
  assert.equal(c.json.removed[0].address, A1);
  assert.equal(c.json.drained[0].address, A2, '$20M to $1k');
  assert.equal(c.json.totals.deltaUsd, 401_000 - 80_500_000);
  const csv = await call(open, 'GET', '/api/search-ux/compare.csv?a=a000000000000001&b=b000000000000002&minPct=50');
  assert.equal(csv.status, 200);
  assert.match(String(csv.headers['content-type']), /^text\/csv/);
  assert.equal(csv.headers['content-disposition'], 'attachment; filename="blast-radius-diff-a000000000000001-b000000000000002.csv"');
  assert.equal(csv.body.split('\n')[0].split(',')[0], 'change');
  assert.equal(csv.body.split('\n').filter((l) => l.startsWith('changed,')).length, 1, 'minPct=50 leaves only the $20M drop');
  assert.match(csv.body, /\| rows written: added 0, removed 1, changed 1, drained below the change thresholds 0, valued only in B 0, valued only in A 0\n$/, 'streamed to the end, footer last');
  assert.equal(csv.headers['content-security-policy']?.includes("default-src 'self'"), true, 'a streamed answer carries the security headers');
  const csvAll = await call(open, 'GET', '/api/search-ux/compare.csv?a=a000000000000001&b=b000000000000002&limit=1');
  assert.equal(csvAll.body.split('\n').filter((l) => /^(added|removed|changed|drained),/.test(l)).length, 3, 'limit does not cut the CSV');
  const errs: [string, number][] = [
    ['/api/search-ux/compare?a=a000000000000001', 400],
    ['/api/search-ux/compare?a=a000000000000001&b=zzzz', 400],
    ['/api/search-ux/compare?a=a000000000000001&b=ffffffffffffffff', 404],
    ['/api/search-ux/compare?a=a000000000000001&b=b000000000000002&minPct=500', 400],
    ['/api/search-ux/compare?a=a000000000000001&b=b000000000000002&limit=9999', 400],
    ['/api/search-ux/compare.csv?b=b000000000000002', 400],
  ];
  for (const [p, status] of errs) assert.equal((await call(open, 'GET', p)).status, status, p);
});

test('suggest and fields over HTTP', async () => {
  const f = await call(open, 'GET', '/api/search-ux/suggest?field=features&prefix=vy%3Anon&chain=ethereum&limit=5');
  assert.equal(f.status, 200);
  assert.deepEqual(f.json.items, [{ value: 'vy:nonreentrant-shared-key', count: 1 }]);
  assert.equal(f.json.chainId, 1);
  assert.deepEqual((await call(open, 'GET', '/api/search-ux/suggest?field=inherits&prefix=own')).json.items, [{ value: 'Owned', count: 1 }]);
  assert.deepEqual((await call(open, 'GET', '/api/search-ux/suggest?field=names&prefix=crv')).json.items, [{ value: 'Curve CRV/ETH', count: 1 }], 'word match after a space');
  assert.deepEqual((await call(open, 'GET', '/api/search-ux/suggest?field=names&chain=8453')).json.items, []);
  const errs: [string, RegExp][] = [
    ['/api/search-ux/suggest', /field is required|field must be one of/],
    ['/api/search-ux/suggest?field=owners', /field must be one of/],
    [`/api/search-ux/suggest?field=names&prefix=${'x'.repeat(121)}`, /prefix: at most 120/],
    ['/api/search-ux/suggest?field=names&chain=nowhere', /Unknown chain/],
    ['/api/search-ux/suggest?field=names&limit=51', /limit must be/],
  ];
  for (const [p, re] of errs) {
    const r = await call(open, 'GET', p);
    assert.equal(r.status, 400, p);
    assert.match(r.json.error, re, p);
  }
  const saved = await call(open, 'GET', '/api/search-ux/saved');
  assert.equal(saved.json.pending, 0);
  const h = await call(open, 'GET', '/api/search-ux/fields');
  assert.equal(h.status, 200);
  assert.ok(h.json.fields.some((x: { key: string }) => x.key === 'compiler'));
  assert.ok(h.json.examples.length >= 8);
});

test('the background indexer (a service, server only) works through a backlog in slices, without reads, and the event loop keeps turning', async () => {
  const features = await call(open, 'GET', '/api/features');
  const svc = (features.json.services as { id: string; running: boolean; error: string | null; owner: string }[]).find((x) => x.id === 'search-ux:runs-index');
  assert.ok(svc, 'listed by GET /api/features');
  assert.deepEqual([svc.running, svc.error, svc.owner], [true, null, 'feature:search-ux']);

  // A backlog like the one an install or an upgrade leaves: 80 compressed 2,000-row results the index has not read.
  const rows = Array.from({ length: 2_000 }, (_, i) => ({ rank: i + 1, chainId: 1, address: `0x${(i + 1).toString(16).padStart(40, '0')}`, name: 'Vyper_contract', match: 'direct', totalUsd: i }));
  const result = { query: VYPER, chains: [1], blocks: { '1': 20_000_000 }, generatedAt: 1, counts: { sourceMatches: 2_000, deployments: 2_000, withValue: 2_000, returned: 2_000 }, totalUsd: 1, commitment: { id: 'x', listHash: 'x', version: 3 }, partial: false, results: rows };
  const br = zlib.brotliCompressSync(Buffer.from(JSON.stringify({ canonical: '{}', result })), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
  const ids = Array.from({ length: 80 }, (_, i) => `c${String(i).padStart(15, '0')}`);
  const ins = d.prepare("INSERT INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results, results_br, stored_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)");
  for (const [i, id] of ids.entries()) ins.run(id, 1_600_000_000 + i, JSON.stringify({ ...VYPER, block: 20_000_000 + i }), 20_000_000 + i, 2_000, 1, id.repeat(4), br, br.length);

  store.configureRunIndex({ readSliceMs: 0 });
  try {
    const first = await call(open, 'GET', '/api/search-ux/runs?limit=1');
    assert.equal(first.status, 200);
    assert.equal(first.json.pending, 79, 'a read answers after one slice (here one run) and says what is left');
    // The read woke the indexer. Watch it from here without reading: the event loop must keep turning while it works.
    const seen: number[] = [];
    let lag = 0;
    let last = performance.now();
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000) {
      await new Promise((r) => setTimeout(r, 5));
      const now = performance.now();
      lag = Math.max(lag, now - last - 5);
      last = now;
      const n = store.pendingRuns();
      seen.push(n);
      if (!n) break;
    }
    assert.equal(seen.at(-1), 0, 'done without another read');
    assert.ok(
      seen.some((n) => n > 0 && n < 79),
      `the work was spread over several slices with the loop turning in between (pending seen: ${[...new Set(seen)].join(', ')})`,
    );
    assert.ok(lag < 400, `no turn of the event loop waited long (worst ${lag.toFixed(0)} ms)`);
    const all = await call(open, 'GET', '/api/search-ux/runs?limit=200');
    assert.equal(all.json.pending, 0);
    assert.equal(all.json.runs.filter((r: { id: string }) => r.id.startsWith('c')).length, 80);
  } finally {
    store.configureRunIndex({ readSliceMs: 50 });
    for (const id of ids) d.prepare('DELETE FROM commitments WHERE id = ?').run(id);
    assert.equal(store.syncRuns().removed, 80);
  }
});

test('writes need the admin token when one is set; reads need the API token only', async () => {
  const port = await serve({ apiToken: API, adminToken: ADMIN });
  const reader = { authorization: `Bearer ${API}` };
  const body = { name: 'Admin only', query: { compiler: '0.3.0' } };
  assert.equal((await call(port, 'GET', '/api/search-ux/saved')).status, 401, 'no token, no read');
  assert.equal((await call(port, 'GET', '/api/search-ux/saved', { headers: reader })).status, 200);
  assert.equal((await call(port, 'GET', '/api/search-ux/compare?a=a000000000000001&b=b000000000000002', { headers: reader })).status, 200);
  assert.equal((await call(port, 'GET', '/api/search-ux/suggest?field=features', { headers: reader })).status, 200);
  const denied = await call(port, 'POST', '/api/search-ux/saved', { body, headers: reader });
  assert.equal(denied.status, 403);
  assert.match(denied.json.error, /admin token/);
  assert.equal((await call(port, 'DELETE', '/api/search-ux/saved/1', { headers: reader })).status, 403);
  assert.equal((await call(port, 'PATCH', '/api/search-ux/saved/1', { body: { pinned: true }, headers: reader })).status, 403);
  const ok = await call(port, 'POST', '/api/search-ux/saved', { body, headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(ok.status, 201);
});

test('expensive routes are rate-limited per client (when limits are on)', async () => {
  const port = await serve();
  const saved = process.env.BLAST_RATE_LIMITS;
  process.env.BLAST_RATE_LIMITS = 'on'; // a plain local server has them off by default
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await call(port, 'GET', '/api/search-ux/compare?a=a000000000000001&b=a000000000000001')).status);
    assert.equal(statuses.filter((s) => s === 200).length, 30, 'compare allows 30 a minute');
    assert.equal(statuses.at(-1), 429);
  } finally {
    process.env.BLAST_RATE_LIMITS = saved;
  }
});

test('CLI: saved add/list/run/rm, runs, compare, suggest and fields', () => {
  let r = run(['search-ux', 'saved', 'add', 'CLI', 'vyper', '--preset', 'vyper-2023', '--pin', '--notes', 'from the CLI']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^saved #\d+ "CLI vyper": vyper · compiler 0\.2\.15 \|\| 0\.2\.16 \|\| 0\.3\.0 · vy:nonreentrant-shared-key · Ethereum @ 17,802,130 \(last run a000000000000001\)/);
  r = run(['search-ux', 'saved', 'add', 'From run', '--from-run', 'b000000000000002', '--json']);
  assert.equal(JSON.parse(r.out).lastRunId, 'b000000000000002');
  r = run(['search-ux', 'saved', 'add', 'Two sources', '--preset', 'vyper-2023', '--query', '{}']);
  assert.equal(r.code, 1);
  assert.match(r.err, /exactly one of/);
  assert.match(run(['search-ux', 'saved', 'add', 'Bad JSON', '--query', '{nope']).err, /must be JSON/);
  assert.match(run(['search-ux', 'saved', 'add', 'Bad query', '--query', '{"language":"Vyper"}']).err, /language must be/);
  assert.match(run(['search-ux', 'saved', 'add', 'x', '--bogus']).err, /Unknown option '--bogus'/, 'options are strict');
  r = run(['search-ux', 'saved', 'list']);
  assert.match(r.out.split('\n')[1], /^ +\d+ +\* +CLI vyper /, 'pinned first, marked with *');

  // `saved run` runs the query through the core engine (valuation off: no network in tests) and records the run.
  assert.equal(run(['search-ux', 'saved', 'add', 'No value', '--query', JSON.stringify({ ...VYPER, value: false })]).code, 0);
  r = run(['search-ux', 'saved', 'run', 'no VALUE']);
  assert.equal(r.code, 0, r.err);
  const runId = r.out.match(/run ([0-9a-f]{16})/)?.[1];
  assert.ok(runId, r.out);
  r = run(['search-ux', 'saved', 'list', '--json']);
  assert.equal(JSON.parse(r.out).find((s: { name: string }) => s.name === 'No value').lastRunId, runId);

  r = run(['search-ux', 'runs', '--limit', '2']);
  assert.match(r.out, /^id {16}created \(UTC\)/);
  assert.match(r.out, new RegExp(`^${runId}`, 'm'));
  assert.match(r.out, /more: search-ux runs --before/);
  assert.match(run(['search-ux', 'runs', '--limit', '0']).err, /--limit must be/);
  r = run(['search-ux', 'compare', 'a000000000000001', 'b000000000000002']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /rows {3}0 added · 1 removed · 2 changed/);
  assert.match(r.out, /drained 1 of the 2 rows in both lists worth >= \$1\.0k in A lost >= 90%/);
  assert.ok(r.out.includes('<img src=x onerror=alert(0)>'), 'names are printed');
  assert.ok(!r.out.includes('\u001b'), 'terminal escape sequences in names are not');
  r = run(['search-ux', 'compare', 'a000000000000001', 'b000000000000002', '--csv']);
  assert.match(r.out, /^change,chain,address/);
  assert.match(run(['search-ux', 'compare', 'a000000000000001']).err, /compare which runs/);
  assert.match(run(['search-ux', 'compare', 'a000000000000001', 'nope']).err, /b must be a 16-character commitment id/);
  assert.match(run(['search-ux', 'suggest', 'features', 'vy']).out, /vy:nonreentrant-shared-key/);
  r = run(['search-ux', 'fields']);
  assert.match(r.out, /^Query fields/);
  assert.match(r.out, /\nExamples\n/);
  assert.match(run(['search-ux', 'saved', 'rm', 'From run']).out, /^deleted #\d+ "From run"/);
  assert.match(run(['search-ux', 'saved', 'rm', 'From run']).err, /no saved search/);
  assert.match(run(['search-ux', 'compare', '--help']).out, /--min-usd <value> +changed: value moved/);
});
