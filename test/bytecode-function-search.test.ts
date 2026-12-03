/**
 * ABI/interface search over a realistically sized local index. These are fabricated deployments and runtime
 * dispatchers, not incident or vulnerability fixtures. The route must neither fetch code/signature names nor value
 * anything: all remote fetches and RPC calls fail the test, and the HTTP client uses node:http directly.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { toFunctionSelector } from 'viem';
import { bootTest, prepareEnv } from './helpers.ts';

const chainIds = [1, 10, 137, 8453, 42161];
const env = prepareEnv({
  features: 'bytecode',
  featuresDir: fileURLToPath(new URL('../src/features', import.meta.url)),
  env: { BLAST_BYTECODE_CATCH_UP: 'off' },
});
const { d, db } = await bootTest(env);
// Every statement prepared from here on (stmt() prepares on this connection), so the plan test can check the lookups
// the code really runs, not only the SQL builders it exports.
const preparedSql = new Set<string>();
const prepare = d.prepare.bind(d);
Object.assign(d, { prepare: (...args: Parameters<typeof prepare>) => { preparedSql.add(args[0]); return prepare(...args); } });
const { analyzeHex } = await import('../src/features/bytecode/analyze.ts');
const { storeAnalysis } = await import('../src/features/bytecode/store.ts');
const { filterIndexedDeployments } = await import('../src/features/bytecode/function-search.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { startServer } = await import('../src/server/server.ts');
const { stopJobs } = await import('../src/core/jobs.ts');

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (code: string) => crypto.createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
const selector = (signature: string) => toFunctionSelector(signature);
const action = 'fixtureAction(uint256)';
const overload = 'fixtureAction(address)';
const collision = ['burn(uint256)', 'collate_propagate_storage(bytes16)'];
assert.equal(selector(collision[0]), selector(collision[1]), 'the interface collision fixture is real');
const unknownSignature = 'fixtureNotInDictionary(bytes32)';
const indexedSelectors = [action, overload, 'transfer(address,uint256)', collision[0], unknownSignature].map(selector);
// Small, ordinary Solidity dispatcher shapes are analyzed through the production analyzer once per distinct code.
const entry = (6 + indexedSelectors.length * 11 + 1).toString(16).padStart(4, '0');
const runtime = `0x60003560e01c${indexedSelectors.map((sel) => `8063${sel.slice(2)}1461${entry}57`).join('')}005b00`;
const shell = (target: string) => `0x363d3d373d3d3d363d73${target.slice(2)}5af43d82803e903d91602b57fd5bf3`;
function saveCode(code: string): string {
  const analysis = analyzeHex(code);
  assert.ok(analysis);
  const codeHash = hash(code);
  storeAnalysis(codeHash, Buffer.from(code.slice(2), 'hex'), analysis);
  return codeHash;
}
const mainHash = saveCode(runtime);
assert.deepEqual(analyzeHex(runtime).selectors, [...indexedSelectors].map((sel) => parseInt(sel.slice(2), 16)).sort((a, b) => a - b));
const cloneHash = saveCode(shell(address(1)));
const unrelatedHash = saveCode('0x600160005500');
const proxyHash = saveCode('0x60006000f4');
const blueprintHash = saveCode(`0xfe7100${runtime.slice(2)}`);
assert.equal(analyzeHex(`0xfe7100${runtime.slice(2)}`).proxy?.kind, 'blueprint');
const outerCloneHash = saveCode(shell(address(2002)));
const staleCloneHintHash = saveCode(shell(address(2005)));
const unknownHash = 'f'.repeat(64); // Indexed code not yet analyzed: coverage must remain incomplete.

const insertContract = d.prepare(`INSERT INTO contracts
  (chain_id,address,status,discovered_at,verified,name,code_hash,implementation,proxy_kind)
  VALUES (?,?,?,0,?,?,?,?,?)`);
const insertChecked = d.prepare(`INSERT INTO bytecode_addresses
  (chain_id,address,code_hash,status,indexed_hash,source,block,checked_at)
  VALUES (?,?,?,'ok',?,'fixture',100,1)`);
type Hit = { chainId: number; address: string; name: string | null; match: 'direct' | 'clone' | 'proxy'; implementation: string | null };
const expected: Hit[] = [];
function deployment(chainId: number, n: number, codeHash: string | null, opts: {
  name?: string | null; implementation?: string; proxyKind?: string; match?: Hit['match']; expectedImplementation?: string;
} = {}) {
  const account = address(n);
  const name = opts.name === undefined ? `Fixture ${chainId}/${n}` : opts.name;
  insertContract.run(chainId, account, opts.proxyKind === 'eip1167' ? 'clone' : 'fetched', n % 2, name,
    codeHash, opts.implementation ?? null, opts.proxyKind ?? null);
  if (codeHash !== null && codeHash !== unknownHash) insertChecked.run(chainId, account, codeHash, codeHash);
  if (opts.match) expected.push({ chainId, address: account, name, match: opts.match,
    implementation: opts.expectedImplementation ?? opts.implementation ?? null });
}
const cacheSignature = d.prepare('INSERT OR REPLACE INTO bytecode_signatures(selector,names,source,fetched_at) VALUES (?,?,?,1)');
function cacheNames(signatures: string[]) {
  cacheSignature.run(parseInt(selector(signatures[0]).slice(2), 16), JSON.stringify(signatures), 'fixture-local-cache');
}
d.exec('BEGIN');
try {
  // Reverse insertion makes result ordering an explicit contract rather than a side effect of insertion order.
  for (const chainId of [...chainIds].reverse())
    for (let n = 1001; n >= 1; n--) deployment(chainId, n, mainHash, { match: 'direct' });
  deployment(1, 2001, cloneHash, { implementation: address(1), proxyKind: 'eip1167', match: 'clone' });
  deployment(1, 2002, unrelatedHash, { implementation: address(1), proxyKind: 'eip1967', match: 'proxy' });
  deployment(1, 2003, cloneHash, { match: 'clone', expectedImplementation: address(1) });
  // Its own dispatcher matches too. It is returned once, with direct evidence taking precedence.
  deployment(1, 2004, mainHash, { implementation: address(1), proxyKind: 'eip1967', match: 'direct' });
  deployment(1, 2005, unrelatedHash);
  deployment(1, 2006, unknownHash);
  deployment(10, 2007, null);
  deployment(1, 2008, mainHash);
  deployment(1, 2009, mainHash);
  deployment(1, 2010, unrelatedHash, { implementation: address(2008), proxyKind: 'eip1967' });
  deployment(1, 2011, blueprintHash);
  deployment(1, 2012, proxyHash, { implementation: address(2002), proxyKind: 'eip1967' });
  deployment(1, 2013, outerCloneHash);
  deployment(1, 2014, staleCloneHintHash, { implementation: address(1), proxyKind: 'eip1167' });
  deployment(1, 2015, 'e'.repeat(64)); // Confirmed runtime observation whose local analysis is missing.
  deployment(1, 2016, proxyHash, { implementation: address(1), proxyKind: 'eip1967' });
  d.prepare("UPDATE bytecode_addresses SET status = 'nocode', code_hash = NULL WHERE chain_id = 1 AND address = ?").run(address(2008));
  d.prepare("UPDATE bytecode_addresses SET status = 'mismatch', code_hash = ? WHERE chain_id = 1 AND address = ?").run(unrelatedHash, address(2009));
  d.prepare("UPDATE bytecode_addresses SET status = 'mismatch', code_hash = ? WHERE chain_id = 1 AND address = ?").run(unrelatedHash, address(2016));
  cacheNames([action]);
  cacheNames([overload]);
  cacheNames(collision);
  // Two kinds of invalid local cache entries must not create fabricated interface names.
  cacheSignature.run(parseInt(selector('fixtureWrongHash(uint256)').slice(2), 16),
    JSON.stringify(['fixtureAction(bytes32)', 'fixtureAction(<script>)']), 'fixture-local-cache');
  for (let bits = 8; bits <= 256; bits += 8) cacheNames([`fixtureMany(uint${bits})`]);
  for (let size = 1; size <= 22; size++) cacheNames([`fixtureMany(uint256[${size}])`]);
  d.exec('COMMIT');
} catch (error) {
  d.exec('ROLLBACK');
  throw error;
}
expected.sort((a, b) => a.chainId - b.chainId || a.address.localeCompare(b.address));
assert.equal(expected.length, 5009);

let remoteCalls = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { remoteCalls++; throw new Error('function search must use only the local index'); };
const restores: (() => void)[] = [];
for (const chainId of chainIds) {
  const pool = rpc(chainId);
  const original = { call: pool.call, batch: pool.batch, block: pool.block, blockNumber: pool.blockNumber };
  const forbidden = async (): Promise<never> => { remoteCalls++; throw new Error('function search must not query RPC'); };
  pool.call = forbidden;
  pool.batch = forbidden;
  pool.block = forbidden;
  pool.blockNumber = forbidden;
  restores.push(() => Object.assign(pool, original));
}
const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
const port = (server.address() as AddressInfo).port;
after(async () => {
  stopJobs('function-search test finished');
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  globalThis.fetch = originalFetch;
  for (const restore of restores) restore();
  db.closeDb();
  env.cleanup();
  assert.equal(remoteCalls, 0, 'all matching and name resolution stayed offline');
});
async function request(q: string | null, extra: Record<string, string> = {}) {
  const params = new URLSearchParams(extra);
  if (q !== null) params.set('q', q);
  const path = `/api/bytecode/function-search?${params}`;
  return await new Promise<{ status: number; body: any }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { text += part; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }); }
        catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}
function rowsOnly(rows: Hit[]): Hit[] {
  return rows.map(({ chainId, address: account, name, match, implementation }) => ({ chainId, address: account, name, match, implementation }));
}

test('a canonical signature searches all 5,009 indexed deployments with stable 50-row pagination', async () => {
  const first = await request(' function fixtureAction(uint amount) external returns (bool) ');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.kind, 'matches');
  assert.equal(first.body.signature, action);
  assert.equal(first.body.selector, selector(action));
  assert.equal(first.body.total, expected.length);
  assert.equal(first.body.page, 1);
  assert.equal(first.body.pageSize, 50);
  assert.deepEqual(first.body.byChain, chainIds.map((chainId) => ({ chainId, count: chainId === 1 ? 1005 : 1001 })));
  assert.deepEqual(rowsOnly(first.body.rows), expected.slice(0, 50));
  const repeat = await request(action);
  assert.deepEqual(repeat.body.rows, first.body.rows, 'repeating a query has the same stable ordering');
  for (const page of [2, 21, 101, 102]) {
    const result = await request(action, { page: String(page) });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.page, page);
    assert.equal(result.body.total, expected.length, 'pagination never caps the reported match count');
    assert.deepEqual(rowsOnly(result.body.rows), expected.slice((page - 1) * 50, page * 50));
  }
});

test('chain filtering keeps exact counts, stable paging, and deployments sharing the same address on different chains', async () => {
  for (const chainId of [1, 42161]) {
    const scoped = expected.filter((row) => row.chainId === chainId);
    const result = await request(action, { chainId: String(chainId), page: '21' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.total, scoped.length);
    assert.deepEqual(result.body.byChain, [{ chainId, count: scoped.length }]);
    assert.deepEqual(rowsOnly(result.body.rows), scoped.slice(1000, 1050));
  }
  const result = await request(` ${selector(action).toUpperCase()} `, { chainId: '10' });
  assert.equal(result.status, 200);
  assert.equal(result.body.kind, 'matches');
  assert.equal(result.body.selector, selector(action));
  assert.equal(result.body.signature, action, 'one valid known signature can label a selector');
  assert.equal(result.body.rows[0].address, address(1));
  assert.equal(result.body.rows[0].chainId, 10);
});

test('direct, linked clone/proxy, and unlinked minimal-proxy matches are deduplicated per deployment', async () => {
  const result = await request(action, { chainId: '1', page: '21' });
  assert.equal(result.status, 200);
  const special = result.body.rows.filter((row: Hit) => row.address >= address(2001));
  assert.deepEqual(rowsOnly(special), expected.filter((row) => row.chainId === 1 && row.address >= address(2001)));
  assert.deepEqual(special.map((row: Hit) => row.match), ['clone', 'proxy', 'clone', 'direct']);
  assert.equal(new Set(result.body.rows.map((row: Hit) => `${row.chainId}:${row.address}`)).size, result.body.rows.length);
  assert.equal(result.body.rows.some((row: Hit) => row.address >= address(2005)), false,
    'unrelated/unknown code, confirmed no-code, changed bytecode and a proxy linked to absent code cannot match');
});

test('bare names require choosing a locally known overload, with valid, sorted, bounded suggestions', async () => {
  const result = await request('fixtureAction', { chainId: '137' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { kind: 'signatures', name: 'fixtureAction',
    signatures: [overload, action].sort().map((signature) => ({ signature, selector: selector(signature) })), truncated: false });
  assert.deepEqual((await request('fixtureAction')).body, result.body, 'the local name dictionary is independent of chain filtering');
  assert.deepEqual((await request('FixtureAction')).body.signatures, [], 'ABI function names are case-sensitive');
  assert.deepEqual((await request('fixtureNoSuchFunction')).body, {
    kind: 'signatures', name: 'fixtureNoSuchFunction', signatures: [], truncated: false,
  });
  const builtin = await request('transfer');
  assert.ok(builtin.body.signatures.some((item: { signature: string }) => item.signature === 'transfer(address,uint256)'));
  const many = (await request('fixtureMany')).body;
  assert.equal(many.kind, 'signatures');
  assert.equal(many.signatures.length, 50);
  assert.equal(many.truncated, true);
  assert.deepEqual(many.signatures.map((item: { signature: string }) => item.signature),
    [...many.signatures.map((item: { signature: string }) => item.signature)].sort());
});

test('blueprint contents and second-hop/stale implementation hints cannot become callable interface evidence', async () => {
  const result = await request(action, { chainId: '1', page: '21' });
  assert.equal(result.status, 200);
  const accounts = new Set(result.body.rows.map((row: Hit) => row.address));
  for (const n of [2011, 2012, 2013, 2014, 2016]) assert.equal(accounts.has(address(n)), false, `excluded fixture ${n}`);
  assert.equal(result.body.total, 1005);
});

test('selector collisions remain ambiguous and explicit signatures match the shared interface selector', async () => {
  const ambiguous = await request(selector(collision[0]));
  assert.equal(ambiguous.status, 200);
  assert.equal(ambiguous.body.signature, null, 'a hex selector must not select one colliding name as authoritative');
  assert.equal(ambiguous.body.total, expected.length);
  const typed = await request(collision[1]);
  assert.equal(typed.status, 200);
  assert.equal(typed.body.signature, collision[1]);
  assert.equal(typed.body.selector, ambiguous.body.selector);
  assert.deepEqual(typed.body.rows, ambiguous.body.rows);
  const name = (await request('collate_propagate_storage')).body;
  assert.deepEqual(name.signatures, [{ signature: collision[1], selector: selector(collision[1]) }],
    'valid cached names remain visible when the selector also has a builtin name');
});

test('an uncached signature is hashed locally, and missing index analysis is reported without fetching', async () => {
  const result = await request(unknownSignature);
  assert.equal(result.status, 200);
  assert.equal(result.body.total, expected.length);
  assert.equal(result.body.signature, unknownSignature);
  assert.equal((await request(selector(unknownSignature))).body.signature, null);
  assert.equal(result.body.coverage.complete, false);
  assert.equal(result.body.coverage.unanalyzed, 2, 'both unsettled code and checked-but-unanalyzed code remain coverage gaps');
  assert.ok(result.body.coverage.unchecked >= 1);
  const completeChain = (await request(action, { chainId: '137' })).body.coverage;
  assert.equal(completeChain.complete, true, 'unknown code on another chain does not taint the selected chain');
  assert.deepEqual(completeChain.byChain.map((row: { chainId: number }) => row.chainId), [137]);
  const absent = await request('fixtureAbsent(bytes32)');
  assert.equal(absent.status, 200);
  assert.equal(absent.body.kind, 'matches');
  assert.equal(absent.body.total, 0);
  assert.deepEqual(absent.body.rows, []);
  assert.equal(remoteCalls, 0);
  for (const row of result.body.rows) {
    assert.equal('valueUsd' in row || 'valuedAt' in row || 'vulnerable' in row || 'similarity' in row, false,
      'an interface match makes no valuation or behavioral/vulnerability claim');
  }
});

test('malformed input and invalid paging/chain filters return 400 instead of broadening the search', async () => {
  for (const [q, params] of [
    [null, {}], ['', {}], [' ', {}], ['x'.repeat(301), {}], ['fixtureAction(', {}],
    ['0x', {}], ['0x1234', {}], ['0X70A0823100', {}], ['0x70a0823g', {}],
    [action, { page: '0' }], [action, { page: '-1' }], [action, { page: '1.5' }],
    [action, { page: '9007199254740991' }], [action, { chainId: '' }], [action, { chainId: '999999' }],
    [action, { chainId: '1.0' }], [action, { chainId: 'ethereum' }],
  ] as [string | null, Record<string, string>][]) {
    const result = await request(q, params);
    assert.equal(result.status, 400, JSON.stringify({ q, params, body: result.body }));
    assert.equal(typeof result.body.error, 'string');
    if (q && /^0x/i.test(q)) assert.match(result.body.error, /exactly 8 hex digits/);
  }
  assert.equal(remoteCalls, 0);
});

test('inventory filtering preserves direct and one-hop interface matches within the supplied addresses', () => {
  const scope = [1, 2001, 2002, 2003, 2008, 2009, 2011, 2012, 2013, 2014, 2016, 3009].map(address);
  assert.deepEqual([...filterIndexedDeployments(1, scope, selector(action))].sort(), [1, 2001, 2002, 2003].map(address));
  assert.deepEqual([...filterIndexedDeployments(10, [address(1), address(2001)], selector(action))], [address(1)]);
  assert.deepEqual([...filterIndexedDeployments(1, [address(1)], 'invalid')], []);
});

test('each lookup names its index: the live server\'s sampled statistics cannot turn a search into chain scans', async () => {
  const { functionSearchSql, clearFunctionSearchCache } = await import('../src/features/bytecode/function-search.ts');
  const { addressesWithCodeSql } = await import('../src/features/bytecode/store.ts');
  const { mismatchRowsSql } = await import('../src/features/bytecode/conditions.ts');
  const { linkedToSql, selectorReport } = await import('../src/features/bytecode/report.ts');
  const hashes = Array.from({ length: 400 }, (_, i) => i.toString(16).padStart(64, '0'));
  const accounts = Array.from({ length: 400 }, (_, i) => address(i + 1));
  const plan = (sql: string, params: unknown[]) =>
    (d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as string[])) as { detail: string }[]).map((r) => r.detail).join(' | ');
  // The live server's sqlite_stat1 (2026-12-02; PRAGMA optimize with analysis_limit 1000 samples each index's first
  // rows): a chain looks like 1,001 contracts, and one code hash or implementation like the whole chain.
  d.exec('ANALYZE');
  d.exec(`DELETE FROM sqlite_stat1 WHERE tbl IN ('contracts', 'bytecode_addresses');
    INSERT INTO sqlite_stat1(tbl, idx, stat) VALUES ('contracts', 'contracts', '231248 1001 1'),
      ('contracts', 'contracts_code', '231248 1001 1001'), ('contracts', 'contracts_impl', '231248 1001 1001'),
      ('contracts', 'contracts_status', '231248 1001 1001 501'), ('bytecode_addresses', 'bytecode_addresses', '36350 1001 1'),
      ('bytecode_addresses', 'bytecode_addresses_code', '36350 4'), ('bytecode_addresses', 'bytecode_addresses_status', '36350 1001 667');
    ANALYZE sqlite_schema`);
  try {
    assert.match(plan(functionSearchSql.checkedByCode(400).replace(' INDEXED BY bytecode_addresses_code', ''), [1, ...hashes]),
      /USING PRIMARY KEY \(chain_id=\?\)/, 'without its hint the lookup reads every row of the chain, once per chunk');
    const cases: [string, string, unknown[], RegExp][] = [
      ['function search: checked code', functionSearchSql.checkedByCode(400), [1, ...hashes],
        /^SEARCH bytecode_addresses USING INDEX bytecode_addresses_code \(code_hash=\?( AND chain_id=\?)?\)$/],
      ['function search: linked clones and proxies', functionSearchSql.linkedTo(400), [1, ...accounts],
        /^SEARCH contracts USING (COVERING )?INDEX contracts_impl \(chain_id=\? AND implementation=\?\)$/],
      ['contracts by indexed code', addressesWithCodeSql(400), [1, ...hashes],
        /^SEARCH contracts USING (COVERING )?INDEX contracts_code \(chain_id=\? AND code_hash=\?\)$/],
      ['selector report: linked clones and proxies', linkedToSql(400), [1, ...accounts],
        /^SEARCH contracts USING INDEX contracts_impl \(chain_id=\? AND implementation=\?\)$/],
      ['code that changed since indexing', mismatchRowsSql(400), [1, ...hashes],
        /^SEARCH a USING INDEX bytecode_addresses_status \(chain_id=\? AND status=\?\) \| SEARCH c USING PRIMARY KEY \(chain_id=\? AND address=\?\)$/],
    ];
    for (const [label, sql, params, want] of cases) assert.match(plan(sql, params), want, label);
    clearFunctionSearchCache();
    const result = await request(action);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.total, expected.length, 'the same answer with those statistics in place');
    assert.deepEqual(rowsOnly(result.body.rows), expected.slice(0, 50));
    // The lookups the search and the selector report prepared (here and in the tests above), with their IN lists at
    // full chunk size: a call site that goes back to unhinted SQL fails here even if its builder is still exported.
    // Each must have been prepared on this connection: one moved to another connection would not be checked at all.
    selectorReport(parseInt(selector(action).slice(2), 16));
    const lookups = [...preparedSql].filter((sql) => /\bIN \(\?/.test(sql) && /\b(contracts|bytecode_addresses)\b/.test(sql) && !/^\s*EXPLAIN/i.test(sql));
    const shape = (sql: string) => sql.replace(/IN \((?:\?,)*\?\)/g, 'IN (?)');
    const shapes = new Set(lookups.map(shape));
    for (const build of [functionSearchSql.checkedByCode, functionSearchSql.linkedTo, addressesWithCodeSql, linkedToSql, mismatchRowsSql])
      assert.ok(shapes.has(shape(build(1))), `the code prepares its builder's SQL on this connection: ${build(1).replace(/\s+/g, ' ').slice(0, 80)}`);
    assert.ok(lookups.some((sql) => /FROM contracts c LEFT JOIN bytecode_addresses a\b/.test(sql)), 'the code prepares rowsByAddress on this connection');
    // A chain-only constraint anywhere in a plan, including on a LEFT JOIN's right-hand table ('... LEFT-JOIN').
    const scans = lookups.map((sql) => [sql.replace(/\s+/g, ' ').slice(0, 140), plan(sql.replace(/IN \((?:\?,)*\?\)/g, `IN (${hashes.map(() => '?').join(',')})`), [])])
      .filter(([, p]) => /USING (COVERING )?(INDEX \w+|PRIMARY KEY) \(chain_id=\?\)|\bSCAN (contracts|bytecode_addresses|[a-z])\b/.test(p));
    assert.deepEqual(scans, [], 'no lookup reads a whole chain once per chunk');
  } finally {
    d.exec('DELETE FROM sqlite_stat1; ANALYZE sqlite_schema');
    clearFunctionSearchCache();
  }
});

test('a search keeps each chain\'s matches and coverage for ttlMs, within its row and list limits, never evicting its own', async () => {
  const { clearFunctionSearchCache, configureFunctionSearch } = await import('../src/features/bytecode/function-search.ts');
  const added: [number, number][] = [];
  const add = (chainId: number, n: number, codeHash = mainHash) => {
    insertContract.run(chainId, address(n), 'fetched', 0, `Late ${chainId}/${n}`, codeHash, null, null);
    if (codeHash !== unknownHash) insertChecked.run(chainId, address(n), codeHash, codeHash);
    added.push([chainId, n]);
  };
  const remove = (chainId: number, n: number) => {
    d.prepare('DELETE FROM contracts WHERE chain_id = ? AND address = ?').run(chainId, address(n));
    d.prepare('DELETE FROM bytecode_addresses WHERE chain_id = ? AND address = ?').run(chainId, address(n));
  };
  const search = async (chainId: number, page = 1) => {
    const result = await request(action, { chainId: String(chainId), page: String(page) });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const total = async (chainId: number, page = 1) => (await search(chainId, page)).total as number;
  const base = (chainId: number) => expected.filter((row) => row.chainId === chainId).length;
  clearFunctionSearchCache();
  const defaults = configureFunctionSearch({});
  try {
    // Within ttlMs every page of a search is answered from what was kept: matches and coverage alike.
    assert.equal((await search(137)).coverage.complete, true);
    add(137, 3001);
    add(137, 3002, unknownHash);
    assert.equal(await total(137), base(137));
    assert.equal(await total(137, 3), base(137));
    assert.equal((await search(137)).coverage.complete, true);
    clearFunctionSearchCache();
    const fresh = await search(137);
    assert.equal(fresh.total, base(137) + 1, 'cleared: the new deployment is found');
    assert.deepEqual([fresh.coverage.complete, fresh.coverage.byChain[0].unanalyzed], [false, 1], 'and the unanalyzed one counted');
    assert.equal(fresh.rows.length, 50);

    // A chain's matches longer than maxRows are not kept; shorter ones are.
    configureFunctionSearch({ maxRows: 1004 });
    assert.equal(await total(1), base(1));
    assert.equal(await total(10), base(10));
    add(1, 3003);
    add(10, 3004);
    assert.equal(await total(1), base(1) + 1, '1,005 matches: matched again');
    assert.equal(await total(10), base(10), '1,001 matches: kept');

    // Past maxEntries the least recently used list goes first.
    configureFunctionSearch({ maxRows: 100_000, maxEntries: 1 });
    assert.equal(await total(10), base(10) + 1);
    remove(10, 3004);
    assert.equal(await total(42161), base(42161));
    assert.equal(await total(10), base(10), 'chain 10 went out when chain 42161 came in');

    // ttlMs after they were matched, not after their last use, a list and the coverage counts are matched again: a
    // selector searched every few minutes still shows new deployments.
    configureFunctionSearch({ ttlMs: 3000, maxEntries: 500 });
    assert.equal(await total(1), base(1) + 1);
    const unanalyzed = async () => (await search(137)).coverage.byChain[0].unanalyzed as number;
    const before = await unanalyzed();
    remove(1, 3003);
    add(137, 3005, unknownHash);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await total(1), base(1) + 1, 'kept');
    assert.equal(await unanalyzed(), before, 'coverage kept');
    await new Promise((resolve) => setTimeout(resolve, 2300)); // past ttlMs since they were matched, not since this use
    assert.equal(await total(1), base(1), 'expired');
    assert.equal(await unanalyzed(), before + 1, 'coverage counted again');

    // ttlMs 0 keeps nothing.
    configureFunctionSearch({ ttlMs: 0 });
    assert.equal(await total(137), base(137) + 1);
    remove(137, 3001);
    assert.equal(await total(137), base(137));

    // Past maxRows the least recently used list goes first.
    configureFunctionSearch({ ttlMs: defaults.ttlMs, maxRows: 2100 }); // room for two lists of 1,001 rows, not three
    await total(10);
    await total(42161);
    await total(10);
    add(10, 3006);
    add(42161, 3007);
    await total(8453);
    assert.equal(await total(10), base(10), 'chain 10, used last, stayed');
    assert.equal(await total(42161), base(42161) + 1, 'chain 42161 went when chain 8453 came in');
    remove(10, 3006);
    remove(42161, 3007);

    // Many evictions later the row count is still right: the two lists used last are both kept.
    configureFunctionSearch({ maxRows: 2100 });
    for (let i = 0; i < 3; i++) for (const chainId of chainIds) await total(chainId);
    add(8453, 3008);
    add(42161, 3009);
    assert.deepEqual([await total(8453), await total(42161)], [base(8453), base(42161)], 'both kept');
    remove(8453, 3008);
    remove(42161, 3009);

    // A search whose chains together pass maxRows keeps its first chains instead of evicting them for its last ones,
    // which would match every chain again on every page. Nor does it evict another search's list for a chain it then
    // cannot keep.
    configureFunctionSearch({ maxRows: 2100 }); // one row, then chains 1 (1,005 matches) and 10 (1,001), then no room
    const solo = selector('fixtureSolo()');
    const soloHash = saveCode(`0x60003560e01c8063${solo.slice(2)}1461001257005b00`);
    const soloTotal = async () => {
      const result = await request('fixtureSolo()', { chainId: '137' });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.total as number;
    };
    add(137, 3012, soloHash);
    assert.equal(await soloTotal(), 1);
    const counts = async (page = 1) => {
      const result = await request(action, { page: String(page) });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return (result.body.byChain as { count: number }[]).map((c) => c.count);
    };
    assert.deepEqual(await counts(), chainIds.map(base));
    add(1, 3010);
    add(42161, 3011);
    add(137, 3013, soloHash);
    const firstKept = [base(1), base(10), base(137), base(8453), base(42161) + 1];
    assert.deepEqual(await counts(2), firstKept, 'chains 1 and 10 kept, the rest matched again');
    assert.deepEqual(await counts(3), firstKept, 'and still kept on the page after');
    assert.equal(await soloTotal(), 1, 'the other selector\'s list was not evicted');

    // Nor more lists than maxEntries: with room for two, a search keeps its first two chains and nothing else.
    configureFunctionSearch({ maxRows: 100_000, maxEntries: 2 });
    assert.deepEqual(await counts(), [base(1) + 1, base(10), base(137), base(8453), base(42161) + 1]);
    add(1, 3014);
    add(137, 3015);
    assert.deepEqual(await counts(2), [base(1) + 1, base(10), base(137) + 1, base(8453), base(42161) + 1], 'chains 1 and 10 kept, 137 matched again');
  } finally {
    for (const [chainId, n] of added) remove(chainId, n);
    configureFunctionSearch(defaults);
  }
  assert.equal(remoteCalls, 0);
});
