import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const headerHash = (chain: number, block: number) => `0x${(BigInt(chain) * 1_000_000n + BigInt(block)).toString(16).padStart(64, '0')}`;
const runtime = (selector: string) => `0x60003560e01c8063${selector.slice(2)}14601457600080fd5b600160005260206000f3`;
const hash = (code: string) => crypto.createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
const TRANSFER = '0xa9059cbb';
const BALANCE = '0x70a08231';
const withTransfer = runtime(TRANSFER), withBalance = runtime(BALANCE);
const A = address(1), B = address(2), C = address(3), D = address(4), OUTSIDE = address(5), F = address(6);
const admin = 'saved-function-liquidity-admin-0123456789';
const reader = 'saved-function-liquidity-reader-0123456789';
const lpViewer = 'saved-function-liquidity-lp-viewer-0123456789';
const env = prepareEnv({ features: 'incident,bytecode,valuation', featuresDir: fileURLToPath(new URL('../src/features', import.meta.url)),
  env: { BLAST_BYTECODE_CATCH_UP: 'off', BLAST_VALUATION_HOLDINGS_MAX: '0', INFURA_PROJECT_IDS: '',
    ...Object.fromEntries([1, 10, 137, 8453, 42161].map((id) => [`RPC_URLS_${id}`, 'https://fixture-rpc.invalid'])) } });
const { db, d } = await bootTest(env);
const { saveInventory } = await import('../src/features/incident/inventory.ts');
saveInventory([{ chainId: 1, address: A }, { chainId: 8453, address: B }, { chainId: 1, address: C }, { chainId: 137, address: D }, { chainId: 10, address: F }]);

function exposure(chainId: number, account: string, block: number, usd = 2000): any {
  const asset = { token: 'native', symbol: 'ETH', decimals: 18, rawAmount: '1000000000000000000', rawBalance: '1000000000000000000',
    amount: 1, usd, price: { usd, source: 'defillama', confidence: 0.99, level: 'high' }, provenance: ['saved fixture balance'], notes: [] };
  const empty = () => ({ status: 'partial', knownUsd: 0, assets: [], pools: [], positions: [], unknowns: [] });
  return { chainId, address: account, block, timestamp: 1_700_000_000,
    categories: { matchedPool: { status: 'complete', knownUsd: usd, assets: [asset],
      pools: [{ address: account, block, kind: 'curve', venue: 'Saved fixture pool', knownUsd: usd, status: 'complete', assets: [asset], unknowns: [], provenance: [] }], positions: [], unknowns: [] },
    heldLp: empty(), associatedPools: empty() }, coverage: { complete: false }, overlaps: [], notes: ['Recorded fixture only'] };
}
type Entry = { chainId: number; address: string; exposureStatus?: string; malformedExposure?: boolean };
function savedReview(n: number, code: string, entries: Entry[], opts: { jobStatus?: string; malformedCode?: boolean; phase?: string } = {}) {
  const id = `ir_${n.toString(16).padStart(24, '0')}`;
  const block = 100 + n;
  const codeHash = hash(code);
  const seed = { chainId: 1, address: address(100), block: '10', blockHash: headerHash(1, 10), codeHash,
    functionEntry: 20, functionSignature: 'fixture()', implementation: null, evidence: 'private historical analyst note' };
  const snapshot = { complete: true, status: 'ok', executable: { code, codeHash: opts.malformedCode ? '0'.repeat(64) : codeHash } };
  const matches = entries.map((entry) => {
    const savedExposure = exposure(entry.chainId, entry.address, block);
    if (entry.malformedExposure) savedExposure.categories.heldLp.knownUsd = -1;
    return { chainId: entry.chainId, address: entry.address, block: String(block), blockHash: headerHash(entry.chainId, block), codeHash,
      exposureStatus: entry.exposureStatus ?? 'ready', ...(entry.exposureStatus ? {} : { exposure: savedExposure }) };
  });
  const chains = [...new Set(entries.map((entry) => entry.chainId))].map((chainId) => ({ chainId, block: String(block), blockHash: headerHash(chainId, block), status: 'complete' }));
  const jobId = `job-fixture-${n}`;
  d.prepare('INSERT INTO jobs(id,type,key,params,status,created_at,finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(jobId, 'incident:review', id, '{}', opts.jobStatus ?? 'done', n * 10, n * 10 + 1);
  d.prepare('INSERT INTO incident_reviews(id,job_id,created_at,seed,inventory,result,snapshot) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, jobId, n * 10, JSON.stringify(seed), JSON.stringify(entries), JSON.stringify({ phase: opts.phase ?? 'complete', matches, chains }), JSON.stringify(snapshot));
  return id;
}
const old = savedReview(1, withTransfer, [{ chainId: 1, address: A }, { chainId: 8453, address: B }, { chainId: 1, address: C }, { chainId: 137, address: D }, { chainId: 1, address: OUTSIDE }, { chainId: 10, address: F }]);
const changed = savedReview(2, withBalance, [{ chainId: 1, address: A }]);
const unavailable = savedReview(3, withTransfer, [{ chainId: 8453, address: B, exposureStatus: 'pending' }]);
savedReview(4, withBalance, [{ chainId: 1, address: C }], { jobStatus: 'failed' });
savedReview(5, withBalance, [{ chainId: 1, address: C }], { phase: 'valuing' });
savedReview(6, withTransfer, [{ chainId: 137, address: D }], { malformedCode: true });
savedReview(7, withTransfer, [{ chainId: 10, address: F, malformedExposure: true }]);

let remoteCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { remoteCalls++; throw new Error('saved LP lookup must not fetch'); };
const { rpc } = await import('../src/sources/rpc.ts');
const restores: (() => void)[] = [];
for (const chainId of [1, 10, 137, 8453, 42161]) {
  const pool = rpc(chainId);
  const methods = { call: pool.call, batch: pool.batch, block: pool.block, blockNumber: pool.blockNumber };
  const forbidden = async (): Promise<never> => { remoteCalls++; throw new Error('saved LP lookup must not query RPC'); };
  pool.call = forbidden; pool.batch = forbidden; pool.block = forbidden; pool.blockNumber = forbidden;
  restores.push(() => Object.assign(pool, methods));
}
const { startServer } = await import('../src/server/server.ts');
const { stopServices } = await import('../src/core/services.ts');
const { stopJobs } = await import('../src/core/jobs.ts');
const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: reader, adminToken: admin, lpViewerToken: lpViewer });
await stopServices('read-only saved-history fixture');
const port = (server.address() as AddressInfo).port;
after(async () => {
  stopJobs('saved LP fixture complete'); server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  globalThis.fetch = realFetch; for (const restore of restores) restore();
  db.closeDb(); env.cleanup(); assert.equal(remoteCalls, 0);
});
async function access(path: string, token: string | null = admin, method = 'GET', body?: unknown, cookie?: string) {
  return await new Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (part) => { text += part; });
      res.on('end', () => { try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(text), headers: res.headers }); } catch (error) { reject(error); } });
    }); req.on('error', reject); req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}
const request = (params: Record<string, string>, token: string | null = admin, method = 'GET') =>
  access(`/api/incident/function-liquidity?${new URLSearchParams(params)}`, token, method);

test('saved LP history is private and accepts only selectors and supported numeric chain filters', async () => {
  assert.equal((await request({ selector: TRANSFER }, null)).status, 401);
  const blocked = await request({ selector: TRANSFER }, reader);
  assert.equal(blocked.status, 403);
  assert.equal(JSON.stringify(blocked.body).includes('historical analyst'), false);
  assert.equal((await request({ selector: TRANSFER }, admin, 'POST')).status, 405);
  for (const params of [{}, { selector: 'transfer(address,uint256)' }, { selector: '0x1234' }, { selector: TRANSFER, chainId: '' },
    { selector: TRANSFER, chainId: '31337' }, { selector: TRANSFER, chainId: 'ethereum' }] as Record<string, string>[])
    assert.equal((await request(params)).status, 400);
});

test('latest completed observations are selected before selector filtering and intersect the current managed inventory', async () => {
  const before = (d.prepare('SELECT total_changes() n').get() as { n: number }).n;
  const result = await request({ selector: TRANSFER.toUpperCase() });
  assert.equal(result.status, 200);
  assert.equal(result.body.selector, TRANSFER);
  assert.equal(result.body.reviewLimit, 25);
  assert.equal(result.body.canOpenReview, true);
  assert.deepEqual(result.body.rows.map((row: any) => [row.chainId, row.address]), [[1, C], [10, F], [8453, B]]);
  assert.equal(result.body.rows[0].reviewId, old);
  assert.equal(result.body.rows[0].recordedAt, 11);
  assert.equal(result.body.rows[0].exposure.categories.matchedPool.knownUsd, 2000);
  assert.equal(result.body.rows[0].blockHash, headerHash(1, 101));
  assert.equal(result.body.rows.some((row: any) => row.address === A), false, 'newer different code hides the old selector observation');
  assert.equal(result.body.rows.some((row: any) => row.address === D), false, 'malformed newest code does not resurrect older code');
  assert.equal(result.body.rows.some((row: any) => row.address === OUTSIDE), false, 'public/arbitrary search matches are not consulted');
  const missing = result.body.rows.find((row: any) => row.address === B);
  assert.equal(missing.reviewId, unavailable);
  assert.equal(missing.exposureStatus, 'unavailable');
  assert.equal('exposure' in missing, false, 'a newer unavailable observation does not reuse older dollar values');
  const malformed = result.body.rows.find((row: any) => row.address === F);
  assert.equal(malformed.exposureStatus, 'unavailable');
  assert.equal('exposure' in malformed, false);
  const different = await request({ selector: BALANCE });
  assert.deepEqual(different.body.rows.map((row: any) => [row.address, row.reviewId]), [[A, changed]]);
  const filtered = await request({ selector: TRANSFER, chainId: '8453' });
  assert.deepEqual(filtered.body.rows.map((row: any) => row.address), [B]);
  assert.equal((d.prepare('SELECT total_changes() n').get() as { n: number }).n, before, 'GET performs no database writes or analysis-cache fills');
  assert.equal(remoteCalls, 0);
});

test('LP-only bearer and cookie access returns a held-LP display projection without private review or pool-wide data', async () => {
  const marker = 'private-analyst-internal-data-must-not-leak';
  const stored = d.prepare('SELECT result FROM incident_reviews WHERE id = ?').get(old) as { result: string };
  const result = JSON.parse(stored.result);
  const target = result.matches.find((match: any) => match.address === C);
  const saved = target.exposure;
  const sourceAsset = saved.categories.matchedPool.assets[0];
  const heldAsset = { ...sourceAsset, rawAmount: '100000000000000000', amount: 0.1, usd: 200,
    provenance: [marker], notes: [marker], internalDebug: marker,
    price: { ...sourceAsset.price, note: marker, internalDebug: marker } };
  saved.categories.heldLp = { status: 'partial', knownUsd: 200, pools: [], assets: [heldAsset], unknowns: [marker], internalDebug: marker,
    positions: [{ token: address(88), backingPool: address(75), kind: 'v2', heldRaw: '10000000000000000000', supplyRaw: '100000000000000000000', share: 0.1,
      knownUsd: 200, status: 'partial', assets: [heldAsset], unknowns: [marker], provenance: [marker], internalDebug: marker,
      lpTokenMeta: { symbol: 'FIXTURE-LP', decimals: 18, internalDebug: marker } }],
    evidence: { finding: 'assets-observed', checkedCandidates: 35, nonzeroCandidates: 1, excludedNotDeployed: 5,
      unresolvedCandidates: 0, unsupportedCandidates: 0, unpricedAssets: 0, scopeIncomplete: true, knownUsdIsLowerBound: true,
      notes: [marker], internalDebug: marker } };
  saved.coverage = { complete: false, heldCandidates: 40, heldCandidatesChecked: 35, heldCandidatesTruncated: 0,
    limits: { heldTokens: 50, internalDebug: marker }, factories: [{ address: OUTSIDE, name: marker }], quoteTokens: [OUTSIDE], internalDebug: marker };
  saved.notes = [marker]; saved.overlaps = [{ reviewId: old, note: marker }]; saved.internalDebug = marker;
  d.prepare('UPDATE incident_reviews SET result = ? WHERE id = ?').run(JSON.stringify(result), old);

  const before = (d.prepare('SELECT total_changes() n').get() as { n: number }).n;
  const viewed = await request({ selector: TRANSFER }, lpViewer);
  assert.equal(viewed.status, 200);
  assert.equal(viewed.body.canOpenReview, false);
  const row = viewed.body.rows.find((entry: any) => entry.address === C);
  assert.deepEqual(Object.keys(row).sort(), ['address', 'block', 'chainId', 'exposure', 'exposureStatus', 'recordedAt']);
  assert.equal(row.exposureStatus, 'ready');
  assert.deepEqual(Object.keys(row.exposure.categories), ['heldLp']);
  assert.equal(row.exposure.categories.heldLp.knownUsd, 200);
  const position = row.exposure.categories.heldLp.positions[0];
  assert.equal(position.heldRaw, '10000000000000000000');
  assert.deepEqual(position.lpTokenMeta, { symbol: 'FIXTURE-LP', decimals: 18 });
  assert.equal(position.assets[0].rawAmount, '100000000000000000');
  assert.equal('rawBalance' in position.assets[0], false, 'full backing-pool balances are not part of the LP-only display projection');
  assert.equal(row.exposure.coverage.heldCandidatesChecked, 35);
  assert.deepEqual(Object.keys(row.exposure.coverage).sort(), ['complete', 'heldCandidates', 'heldCandidatesChecked', 'heldCandidatesTruncated', 'limits']);
  const serialized = JSON.stringify(viewed.body);
  assert.equal(serialized.includes(marker), false);
  assert.equal(serialized.includes(old), false);
  assert.equal(serialized.includes('blockHash'), false);
  assert.equal(serialized.includes('matchedPool'), false);
  assert.equal(serialized.includes('associatedPools'), false);
  assert.equal((d.prepare('SELECT total_changes() n').get() as { n: number }).n, before, 'LP viewer GET is also database read-only');
  const full = (await request({ selector: TRANSFER })).body;
  assert.equal(full.canOpenReview, true);
  assert.equal(full.rows.find((entry: any) => entry.address === C).reviewId, old);
  assert.equal(full.rows.find((entry: any) => entry.address === C).exposure.categories.matchedPool.knownUsd, 2000);

  for (const [path, method, body] of [
    ['/api/incident/inventory', 'GET'], ['/api/incident/reviews', 'GET'], [`/api/incident/reviews/${old}`, 'GET'],
    [`/api/incident/reviews/${old}/code`, 'GET'], ['/api/incident/inventory', 'PUT', { entries: [] }],
    ['/api/incident/reviews', 'POST', {}], [`/api/incident/reviews/${old}/matches/1/${C}`, 'PATCH', { status: 'applicable' }],
  ] as [string, string, unknown?][]) assert.ok([401, 403].includes((await access(path, lpViewer, method, body)).status), path);

  const login = await access('/login', null, 'POST', { token: lpViewer });
  assert.equal(login.status, 200);
  assert.deepEqual(login.body, { ok: true, admin: false, lpViewer: true });
  const cookie = login.headers['set-cookie']?.[0]?.split(';')[0];
  assert.ok(cookie);
  const cookieResponse = await access(`/api/incident/function-liquidity?selector=${TRANSFER}`, null, 'GET', undefined, cookie);
  assert.equal(cookieResponse.status, 200);
  assert.equal(cookieResponse.body.canOpenReview, false);
  assert.equal(JSON.stringify(cookieResponse.body).includes(marker), false);
  assert.ok([401, 403].includes((await access(`/api/incident/reviews/${old}`, null, 'GET', undefined, cookie)).status));
  assert.equal(remoteCalls, 0);
});

test('managed history requires a scoped credential and an independently configured deployment scope', async () => {
  const request = (params: Record<string, string>, token: string | null = lpViewer, cookie?: string) =>
    access(`/api/incident/managed-liquidity?${new URLSearchParams(params)}`, token, 'GET', undefined, cookie);
  const previous = process.env.BLAST_MANAGED_LP_SCOPE;
  try {
    delete process.env.BLAST_MANAGED_LP_SCOPE;
    assert.equal((await request({ selector: TRANSFER }, null)).status, 401);
    assert.equal((await request({ selector: TRANSFER }, reader)).status, 403);
    const unconfigured = { selector: TRANSFER, scopeStatus: 'unconfigured', rows: [] };
    const missing = await request({ selector: TRANSFER });
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.body, unconfigured);
    assert.deepEqual((await request({ selector: TRANSFER }, admin)).body, unconfigured);
    for (const invalid of ['[]', '{', JSON.stringify([{ chainId: 1, address: C }, { chainId: 999, address: F }]),
      JSON.stringify([{ chainId: 1, address: C }, { chainId: 1, address: C }])]) {
      process.env.BLAST_MANAGED_LP_SCOPE = invalid;
      assert.deepEqual((await request({ selector: TRANSFER })).body, unconfigured);
    }

    process.env.BLAST_MANAGED_LP_SCOPE = JSON.stringify([
      { chainId: 1, address: C.toUpperCase() },
      { chainId: 1, address: B }, // B is in the saved inventory on Base only.
      { chainId: 1, address: OUTSIDE }, // This recorded deployment is absent from the current inventory.
    ]);
    const result = await request({ selector: TRANSFER });
    assert.equal(result.status, 200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.body.scopeStatus, 'ready');
    assert.deepEqual(result.body.rows.map((row: any) => [row.chainId, row.address]), [[1, C]]);
    const [row] = result.body.rows;
    assert.equal(row.block, '101');
    assert.equal(row.recordedAt, 11);
    assert.equal(row.matchedPoolUsd, 2000);
    assert.equal(row.heldLpUsd, 200);
    assert.equal(row.exposureStatus, 'ready');
    assert.equal(row.positions[0].lpTokenMeta.symbol, 'FIXTURE-LP');
    assert.equal(row.positions[0].knownUsd, 200);
    assert.equal('rawBalance' in row.positions[0].assets[0], false);
    assert.equal('blockHash' in row, false);
    assert.equal('reviewId' in row, false);
    assert.equal('exposure' in row, false);
    assert.equal(JSON.stringify(result.body).includes('private-analyst-internal-data-must-not-leak'), false);
    assert.deepEqual((await request({ selector: TRANSFER }, admin)).body, result.body);
    assert.deepEqual((await request({ selector: TRANSFER, chainId: '8453' })).body,
      { selector: TRANSFER, scopeStatus: 'ready', rows: [] });
    assert.equal((await request({ selector: TRANSFER, address: F })).status, 400);
    assert.equal((await request({ selector: TRANSFER, chainId: '31337' })).status, 400);
    assert.equal((await request({ selector: 'not-a-selector' })).status, 400);

    const login = await access('/login', null, 'POST', { token: lpViewer });
    const cookie = login.headers['set-cookie']?.[0]?.split(';')[0];
    assert.ok(cookie);
    assert.deepEqual((await request({ selector: TRANSFER }, null, cookie)).body, result.body);
    assert.equal(remoteCalls, 0);
  } finally {
    if (previous === undefined) delete process.env.BLAST_MANAGED_LP_SCOPE;
    else process.env.BLAST_MANAGED_LP_SCOPE = previous;
  }
});

test('removing a managed deployment hides its saved observations, and a saved empty inventory returns no rows', async () => {
  saveInventory([{ chainId: 1, address: C }]);
  assert.deepEqual((await request({ selector: TRANSFER })).body.rows.map((row: any) => row.address), [C]);
  saveInventory([]);
  assert.deepEqual((await request({ selector: TRANSFER })).body.rows, []);
});

test('history lookup is bounded to the recent 25 completed reviews and safely skips malformed legacy JSON', async () => {
  d.prepare('DELETE FROM incident_reviews').run();
  d.prepare('DELETE FROM jobs').run();
  saveInventory([{ chainId: 1, address: C }]);
  savedReview(100, withTransfer, [{ chainId: 1, address: C }]);
  for (let n = 101; n <= 125; n++) savedReview(n, withTransfer, []);
  const broken = savedReview(126, withTransfer, []);
  d.prepare('UPDATE incident_reviews SET result = ? WHERE id = ?').run('{malformed legacy JSON', broken);
  const result = await request({ selector: TRANSFER });
  assert.equal(result.status, 200);
  assert.equal(result.body.reviewLimit, 25);
  assert.deepEqual(result.body.rows, []);
  assert.equal(remoteCalls, 0);
});

test('held LP values require recorded balances and exclude pool-wide reserves and duplicate claims', async () => {
  const entries = [A, B, C, D].map((account) => ({ chainId: 1, address: account }));
  saveInventory(entries);
  const id = savedReview(127, withTransfer, entries);
  const stored = d.prepare('SELECT result FROM incident_reviews WHERE id = ?').get(id) as { result: string };
  const result = JSON.parse(stored.result);
  const [wholePool, duplicate, valid, missingBalance] = result.matches.map((match: any) => match.exposure.categories);
  wholePool.heldLp = wholePool.matchedPool;
  const positions = [30, 60].map((knownUsd, i) => ({ token: address(88 + i), backingPool: address(75), kind: 'v2',
    heldRaw: '1', supplyRaw: '10', share: 0.1, assets: [], knownUsd, status: 'complete', unknowns: [], provenance: [] }));
  duplicate.heldLp = { ...duplicate.heldLp, positions, knownUsd: 90 };
  valid.heldLp = { ...valid.heldLp, positions, knownUsd: 60 };
  missingBalance.heldLp = { ...valid.heldLp, positions: [{ ...positions[1], heldRaw: '0' }] };
  d.prepare('UPDATE incident_reviews SET result = ? WHERE id = ?').run(JSON.stringify(result), id);
  const got = await request({ selector: TRANSFER });
  const rows = new Map<string, any>(got.body.rows.map((row: any) => [row.address, row]));
  assert.equal(rows.get(A)?.exposureStatus, 'unavailable');
  assert.equal(rows.get(B)?.exposureStatus, 'unavailable');
  assert.equal(rows.get(C)?.exposure.categories.heldLp.knownUsd, 60);
  assert.equal(rows.get(D)?.exposureStatus, 'unavailable');
});

test('live managed liquidity applies auth, the current verified scope and indexed selector before measuring', async () => {
  const { analyzeHex } = await import('../src/features/bytecode/analyze.ts');
  const { storeAnalysis } = await import('../src/features/bytecode/store.ts');
  const analysis = analyzeHex(withTransfer);
  assert.ok(analysis);
  const codeHash = hash(withTransfer);
  storeAnalysis(codeHash, Buffer.from(withTransfer.slice(2), 'hex'), analysis);
  const index = d.prepare("INSERT INTO contracts (chain_id,address,status,discovered_at,verified,name,code_hash) VALUES (?,?,'fetched',0,0,'Fixture',?)");
  for (const [chain, addr] of [[1, A], [1, C], [1, OUTSIDE], [8453, B]] as const) index.run(chain, addr, codeHash);
  saveInventory([{ chainId: 1, address: A }, { chainId: 1, address: C }, { chainId: 8453, address: B }]);
  const read = (params: Record<string, string>, token: string | null = lpViewer) =>
    access(`/api/incident/managed-liquidity-live?${new URLSearchParams(params)}`, token);
  const previous = process.env.BLAST_MANAGED_LP_SCOPE;
  try {
    delete process.env.BLAST_MANAGED_LP_SCOPE;
    assert.equal((await read({ selector: TRANSFER }, null)).status, 401);
    assert.equal((await read({ selector: TRANSFER }, reader)).status, 403);
    assert.deepEqual((await read({ selector: TRANSFER })).body, { source: 'Infura', selector: TRANSFER, scopeStatus: 'unconfigured', rows: [] });
    process.env.BLAST_MANAGED_LP_SCOPE = JSON.stringify([
      { chainId: 1, address: A }, { chainId: 1, address: OUTSIDE }, { chainId: 8453, address: B },
    ]);
    const result = await read({ selector: TRANSFER, chainId: '1' });
    assert.equal(result.status, 200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.body.source, 'Infura');
    assert.deepEqual(result.body.rows.map(({ chainId, address, heldLpUsd, matchedPoolUsd }: any) =>
      [chainId, address, heldLpUsd, matchedPoolUsd]), [[1, A, null, null]]);
    assert.deepEqual((await read({ selector: BALANCE })).body.rows, []);
    assert.equal((await read({ selector: TRANSFER, address: OUTSIDE })).status, 400);
    assert.equal(remoteCalls, 0, 'unconfigured Infura remains unavailable without other provider calls');
  } finally {
    if (previous === undefined) delete process.env.BLAST_MANAGED_LP_SCOPE;
    else process.env.BLAST_MANAGED_LP_SCOPE = previous;
  }
});
