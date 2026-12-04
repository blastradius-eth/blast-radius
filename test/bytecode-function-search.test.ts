/**
 * ABI/interface search over a realistically sized local index. These are fabricated deployments and runtime
 * dispatchers, not incident or vulnerability fixtures. The route must neither fetch code/signature names nor value
 * anything: all remote fetches and RPC calls fail the test, and the HTTP client uses node:http directly. rank=holdings
 * reads balances and prices through the fakes the tests give holdings.ts (configureHoldings), never the network.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi, parseUnits, toFunctionSelector, type Hex } from 'viem';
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
// Imported before the first test() so every test is registered before any runs (a top-level await after a test lets the
// file's after() hook run first when that test finishes early, as it does alone).
const { configureHoldings, heldAssets, holdingsCalls, holdingsOf, holdingsStatus } = await import('../src/features/bytecode/holdings.ts');
const { getChain } = await import('../src/chains.ts');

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

// rank=holdings: a fake Infura reader that answers Multicall3 aggregate3 posts from fixture balances, and fake prices.
const MC_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const HEAD = 500_000_000; // above every chain's Multicall3 deploy block, as a real head is
const PRICE: Record<string, number> = { ETH: 3000, POL: 0.5, WETH: 3000, WPOL: 0.5, USDC: 1, 'USDC.e': 1, USDbC: 1, USDT: 1, USDT0: 1, DAI: 1, WBTC: 60_000 };
const asset = (chainId: number, symbol: string) => {
  const a = heldAssets(chainId).find((x) => x.symbol === symbol);
  assert.ok(a, `${symbol} is read on chain ${chainId}`);
  return a;
};
/** Fixture balances: `${chainId}:${token address | 'native'}:${holder}` → raw amount. */
function holding(balances: Map<string, bigint>, chainId: number, n: number, symbol: string, amount: string): string {
  const a = asset(chainId, symbol);
  const key = `${chainId}:${a.address ?? 'native'}:${address(n)}`;
  balances.set(key, parseUnits(amount, a.decimals));
  return key;
}
type Fake = { calls: number; posts: number; tags: Set<string> };
/** What a pool's gate (PostGate) does to a post it holds: batch() answers its items 'not sent', call() throws. */
type Gated = { gate?: (items: number) => boolean };
const NOT_SENT = { error: { code: -1, message: 'not sent' } };
const notSent = () => Object.assign(new Error('not sent'), { notSent: true });
/**
 * A fake Infura pool: like RpcPool, each post asks the read's gate first (counted in `seen` only when sent). `hold`
 * delays every post until it resolves; `head` and `batch` replace the answers.
 */
function fakeInfura(balances: Map<string, bigint>, opts: { fail?: Set<string>; hold?: Promise<void>; head?: () => Promise<number>; batch?: () => Promise<never> } = {}) {
  const seen: Fake = { calls: 0, posts: 0, tags: new Set() };
  const reader = (chainId: number) => ({
    async blockNumber(o: Gated = {}) {
      if (o.gate && !o.gate(1)) throw notSent();
      seen.calls++;
      return opts.head ? await opts.head() : HEAD;
    },
    async batch(reqs: { method: string; params: unknown[] }[], _size?: number, o: Gated = {}) {
      if (o.gate && !o.gate(reqs.length)) return reqs.map(() => NOT_SENT);
      seen.posts++;
      seen.calls += reqs.length;
      await opts.hold;
      if (opts.batch) {
        const answer = await opts.batch();
        if (answer !== undefined) return answer;
      }
      return reqs.map((req) => {
        assert.equal(req.method, 'eth_call');
        const [call, tag] = req.params as [{ to: string; data: Hex }, string];
        seen.tags.add(`${chainId}:${tag}`);
        assert.equal(call.to.toLowerCase(), getChain(chainId).multicall3.address.toLowerCase());
        const { args } = decodeFunctionData({ abi: MC_ABI, data: call.data });
        const results = args[0].map(({ target, callData }) => {
          const holder = `0x${callData.slice(-40)}`.toLowerCase();
          const native = callData.startsWith('0x4d2301cc');
          if (native) assert.equal(target.toLowerCase(), getChain(chainId).multicall3.address.toLowerCase());
          else assert.ok(callData.startsWith('0x70a08231'), 'only balanceOf and getEthBalance are read');
          const key = `${chainId}:${native ? 'native' : target.toLowerCase()}:${holder}`;
          if (opts.fail?.has(key)) return { success: false, returnData: '0x' as Hex };
          return { success: true, returnData: encodeAbiParameters([{ type: 'uint256' }], [balances.get(key) ?? 0n]) };
        });
        return { result: encodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', result: results }) };
      });
    },
  });
  return { reader, seen };
}
function fakePrices(unpriced: string[] = []) {
  const asked: number[] = [];
  const prices = async (chainId: number, keys: string[]) => {
    asked.push(chainId);
    const assets = heldAssets(chainId);
    return new Map(keys.flatMap((key): [string, { price: number }][] => {
      const a = assets.find((x) => (x.address ?? 'native') === key);
      return a && !unpriced.includes(`${chainId}:${a.symbol}`) ? [[key, { price: PRICE[a.symbol] }]] : [];
    }));
  };
  return { prices, asked };
}
const counts = Object.fromEntries(chainIds.map((chainId) => [chainId, expected.filter((row) => row.chainId === chainId).length]));
const allChainsCost = chainIds.reduce((n, chainId) => n + holdingsCalls(chainId, counts[chainId]), 0);
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 1000 && !ok(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(ok(), what);
}
type Ranked = Hit & { heldUsd: number | null; heldAt: number | null; heldAssets: { symbol: string; usd: number }[]; heldUnpriced: string[]; heldStatus: 'read' | 'failed' | 'unread' };

test('rank=holdings ranks every match in scope by what it holds now: the largest first, then none held, then failed reads', async () => {
  const { clearFunctionSearchCache } = await import('../src/features/bytecode/function-search.ts');
  const balances = new Map<string, bigint>();
  holding(balances, 1, 11, 'USDC', '2000000');
  holding(balances, 1, 5, 'WBTC', '1');
  holding(balances, 1, 5, 'DAI', '1000');
  holding(balances, 8453, 4, 'USDbC', '61000'); // the same figure as 1:5: chain 1 first
  holding(balances, 10, 7, 'ETH', '5');
  for (const symbol of ['ETH', 'WETH', 'USDC', 'USDT']) holding(balances, 1, 13, symbol, '1'); // four assets: its three largest are shown
  holding(balances, 1, 2001, 'USDC', '0.5'); // a clone; under $1: counted, not listed as an asset
  holding(balances, 137, 3, 'WPOL', '100'); // no price now: not counted, named
  const failed = new Set([holding(balances, 42161, 9, 'USDC', '5000000')]); // its read reverts: unknown, never $0
  const fake = fakeInfura(balances, { fail: failed });
  const prices = fakePrices(['137:WPOL']);
  clearFunctionSearchCache();
  const previous = configureHoldings({ reader: fake.reader, prices: prices.prices, infura: () => true, callsPerHour: 600 });
  try {
    const at = HEAD - 2;
    const key = (row: { chainId: number; address: string }) => `${row.chainId}:${row.address}`;
    const figures = new Map<string, [number, { symbol: string; usd: number }[], string[]]>([
      [`1:${address(11)}`, [2_000_000, [{ symbol: 'USDC', usd: 2_000_000 }], []]],
      [`1:${address(5)}`, [61_000, [{ symbol: 'WBTC', usd: 60_000 }, { symbol: 'DAI', usd: 1000 }], []]],
      [`8453:${address(4)}`, [61_000, [{ symbol: 'USDbC', usd: 61_000 }], []]],
      [`10:${address(7)}`, [15_000, [{ symbol: 'ETH', usd: 15_000 }], []]],
      [`1:${address(13)}`, [6002, [{ symbol: 'ETH', usd: 3000 }, { symbol: 'WETH', usd: 3000 }, { symbol: 'USDC', usd: 1 }], []]],
      [`1:${address(2001)}`, [0.5, [], []]],
      [`137:${address(3)}`, [0, [], ['WPOL']]],
    ]);
    const top = [...figures.keys()].slice(0, 6);
    const failedKey = `42161:${address(9)}`;
    const ranked = [...top.map((k) => expected.find((row) => key(row) === k)!),
      ...expected.filter((row) => !top.includes(key(row)) && key(row) !== failedKey), expected.find((row) => key(row) === failedKey)!];
    assert.equal(ranked.length, expected.length);
    const shaped = (row: Hit): Ranked => key(row) === failedKey ? { ...row, heldUsd: null, heldAt: null, heldAssets: [], heldUnpriced: [], heldStatus: 'failed' }
      : { ...row, heldUsd: figures.get(key(row))?.[0] ?? 0, heldAt: at, heldAssets: figures.get(key(row))?.[1] ?? [], heldUnpriced: figures.get(key(row))?.[2] ?? [], heldStatus: 'read' };

    const first = await request(action, { rank: 'holdings' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.rank, 'holdings');
    assert.equal(first.body.total, expected.length, 'ranking reorders the matches, it does not drop any');
    assert.deepEqual(first.body.byChain, chainIds.map((chainId) => ({ chainId, count: counts[chainId] })));
    assert.deepEqual(first.body.rows, ranked.slice(0, 50).map(shaped));
    assert.match(first.body.holdings.basis, /native coin/);
    assert.deepEqual({ ...first.body.holdings, basis: undefined }, { basis: undefined, held: 6, none: expected.length - 7, unavailable: 1, unread: 0, stopped: null,
      chains: chainIds.map((chainId) => ({ chainId, assets: heldAssets(chainId).map((a) => a.symbol), unpriced: chainId === 137 ? ['WPOL'] : [] })) });
    assert.equal(allChainsCost, 45, 'one eth_call per 1,000 balance reads, and one head block per chain');
    assert.equal(fake.seen.calls, allChainsCost);
    assert.deepEqual([...fake.seen.tags].sort(), chainIds.map((chainId) => `${chainId}:0x${at.toString(16)}`).sort(), 'one block per chain: its head minus 2');
    assert.deepEqual(prices.asked.sort((a, b) => a - b), [...chainIds].sort((a, b) => a - b));
    assert.equal(holdingsStatus().spentThisHour, allChainsCost);

    for (const page of [2, 41, 101, 102]) {
      const result = await request(action, { rank: 'holdings', page: String(page) });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(result.body.rows, ranked.slice((page - 1) * 50, page * 50).map(shaped), `page ${page}`);
    }
    assert.equal((await request(action, { rank: 'holdings', page: '41' })).body.rows[9].heldUnpriced[0], 'WPOL');
    assert.equal((await request(action, { rank: 'holdings', page: '101' })).body.rows.at(-1).heldUsd, null, 'the failed read comes last');
    const chain = await request(selector(action), { rank: 'holdings', chainId: '1' });
    assert.equal(chain.status, 200, JSON.stringify(chain.body));
    assert.equal(chain.body.total, counts[1]);
    assert.deepEqual(chain.body.rows.slice(0, 4).map((row: Ranked) => [row.address, row.heldUsd]), [[address(11), 2_000_000], [address(5), 61_000], [address(13), 6002], [address(2001), 0.5]]);
    assert.deepEqual(chain.body.holdings.chains.map((c: { chainId: number }) => c.chainId), [1]);
    assert.equal(fake.seen.calls, allChainsCost, 'every later page and scope used the kept figures');
    assert.equal(prices.asked.length, chainIds.length);

    const plain = await request(action);
    assert.equal(plain.body.rank, 'address');
    assert.equal('holdings' in plain.body, false);
    assert.deepEqual(plain.body.rows, expected.slice(0, 50), 'the default order is unchanged and carries no figures');
    assert.deepEqual((await request(action, { rank: 'address' })).body, plain.body);

    for (const rank of ['', 'HOLDINGS', 'value', 'holdings ']) {
      const result = await request(action, { rank });
      assert.equal(result.status, 400, JSON.stringify({ rank, body: result.body }));
      assert.match(result.body.error, /rank must be address or holdings/);
    }
    const name = await request('fixtureAction', { rank: 'holdings' });
    assert.equal(name.body.kind, 'signatures', 'a bare name still lists its overloads');
    assert.equal(fake.seen.calls, allChainsCost);
  } finally {
    configureHoldings({ ...previous, reader: null, prices: null, infura: null });
    clearFunctionSearchCache();
  }
  assert.equal(remoteCalls, 0, 'the fakes answered every read');
});

test('rank=holdings stays within its limits: one read at a time, the hourly budget, the deployment cap, and refusals that spend nothing', async () => {
  const balances = new Map<string, bigint>();
  holding(balances, 1, 1, 'USDC', '10');
  const prices = fakePrices();
  const fake = fakeInfura(balances);
  const previous = configureHoldings({ reader: fake.reader, prices: prices.prices, infura: () => true, ttlMs: 0, failedTtlMs: 0, callsPerHour: 60, headRetryMs: 0, retryMs: 0 });
  const rank = (extra: Record<string, string> = {}) => request(action, { rank: 'holdings', ...extra });
  try {
    // Nothing kept (ttl 0): each ranking reads again, within what is left of the hour's budget.
    assert.equal((await rank()).status, 200);
    assert.equal(fake.seen.calls, allChainsCost);
    const spent = await rank();
    assert.equal(spent.status, 503, JSON.stringify(spent.body));
    assert.equal(spent.body.error, "What is left of this hour's live holdings budget does not cover this many deployments. Choose one chain, try again later, or rank by chain and address.");
    assert.equal(fake.seen.calls, allChainsCost, 'a refused ranking reads nothing');
    assert.equal((await rank({ chainId: '1' })).status, 200, 'a smaller ranking still fits');
    assert.equal(fake.seen.calls, allChainsCost + holdingsCalls(1, counts[1]));
    const base = await rank({ chainId: '8453' });
    assert.equal(base.status, 503);
    assert.match(base.body.error, /does not cover this many deployments\. Try again later, or rank by chain and address\.$/, 'one chain already: no advice to choose one');
    // configureHoldings forgets what was spent: one Ethereum ranking, then 1 eth_call left, less than any read.
    configureHoldings({ callsPerHour: holdingsCalls(1, counts[1]) + 1 });
    assert.equal((await rank({ chainId: '1' })).status, 200);
    assert.equal((await rank({ chainId: '1' })).body.error, 'The live holdings budget for this hour is used up. Try again later, or rank by chain and address.');
    configureHoldings({ callsPerHour: 60 });
    assert.equal((await request(action)).status, 200, 'the address order needs no budget');

    configureHoldings({ callsPerHour: allChainsCost - 1 });
    const large = await rank();
    assert.equal(large.status, 503);
    assert.match(large.body.error, /more than this server's hourly budget allows/);
    configureHoldings({ callsPerHour: 0 });
    assert.match((await rank({ chainId: '1' })).body.error, /turned off on this server/);
    configureHoldings({ callsPerHour: 600, maxDeployments: expected.length - 1 });
    const capped = await rank();
    assert.equal(capped.status, 400);
    assert.match(capped.body.error, /^5,009 indexed deployments share this selector on all chains: more than the 5,008 a live holdings ranking reads/);
    assert.equal((await rank({ chainId: '1' })).status, 200);
    configureHoldings({ maxDeployments: 50_000, infura: () => false });
    assert.match((await rank({ chainId: '1' })).body.error, /needs Infura on this server/);
    configureHoldings({ infura: () => true, prices: async () => new Map() });
    const before = fake.seen.calls;
    const unpriced = await rank({ chainId: '1' });
    assert.equal(unpriced.status, 503);
    assert.match(unpriced.body.error, /USD prices are not available/);
    assert.equal(fake.seen.calls, before, 'no prices: nothing is read');

    // Infura down: no head block is a 503; batches that fail leave every figure unknown, ranked by chain and address.
    const down = fakeInfura(balances, { head: async () => { throw new Error('connection refused'); } });
    configureHoldings({ reader: down.reader, prices: prices.prices });
    const head = await rank({ chainId: '1' });
    assert.equal(head.status, 503);
    assert.match(head.body.error, /Infura did not answer/);
    assert.equal(holdingsStatus().spentThisHour, 3, 'three tries at the head block, each counted');
    const everywhere = await rank();
    assert.equal(everywhere.status, 503, JSON.stringify(everywhere.body));
    assert.equal(holdingsStatus().spentThisHour, 6, 'the first chain\'s three tries, then no other chain is asked');
    const broken = fakeInfura(balances, { batch: async () => { throw new Error('connection reset'); } });
    configureHoldings({ reader: broken.reader });
    const unknown = await rank({ chainId: '8453' });
    assert.equal(unknown.status, 200, JSON.stringify(unknown.body));
    assert.deepEqual({ held: unknown.body.holdings.held, none: unknown.body.holdings.none, unavailable: unknown.body.holdings.unavailable }, { held: 0, none: 0, unavailable: counts[8453] });
    assert.deepEqual(unknown.body.rows, expected.filter((row) => row.chainId === 8453).slice(0, 50).map((row) => ({ ...row, heldUsd: null, heldAt: null, heldAssets: [], heldUnpriced: [], heldStatus: 'failed' })));
    const posts = holdingsCalls(8453, counts[8453]) - 1; // eth_calls, without the head block
    assert.equal(holdingsStatus().spentThisHour, 1 + 2 * posts, 'the failed posts and their one retry are counted too');
    // A busy provider: the reads it did not answer are asked once more, for those deployments only.
    let refusals = 1;
    const flaky = fakeInfura(balances, { batch: async () => { if (refusals-- > 0) throw new Error('HTTP 429'); return undefined as never; } });
    configureHoldings({ reader: flaky.reader });
    const retried = await rank({ chainId: '1' });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.holdings.unavailable, 0, 'the second try answered every read');
    assert.equal(retried.body.rows[0].heldUsd, 10);
    assert.equal(flaky.seen.calls, 1 + 2 * (holdingsCalls(1, counts[1]) - 1));

    // One read at a time: four more rankings wait for it, the next is told to come back; the address order runs meanwhile.
    let open!: () => void;
    const hold = new Promise<void>((resolve) => { open = resolve; });
    const slow = fakeInfura(balances, { hold });
    configureHoldings({ reader: slow.reader, ttlMs: 30 * 60_000, failedTtlMs: 2 * 60_000 });
    const reading = rank({ chainId: '1' });
    await until(() => slow.seen.posts > 0, 'the first ranking is reading');
    const waiting = [1, 2, 3, 4].map(() => rank({ chainId: '1' }));
    await until(() => holdingsStatus().waiting === 4, 'four rankings wait');
    const busy = await rank({ chainId: '1' });
    assert.equal(busy.status, 503);
    assert.match(busy.body.error, /being read for other searches/);
    assert.equal((await request(action, { chainId: '1' })).status, 200, 'the address order is not held up');
    open();
    const answers = await Promise.all([reading, ...waiting]);
    assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200, 200]);
    for (const a of answers.slice(1)) assert.deepEqual(a.body.rows, answers[0].body.rows);
    assert.deepEqual(answers[0].body.rows[0], { ...expected.find((row) => row.chainId === 1 && row.address === address(1))!, heldUsd: 10, heldAt: HEAD - 2, heldAssets: [{ symbol: 'USDC', usd: 10 }], heldUnpriced: [], heldStatus: 'read' });
    assert.equal(slow.seen.calls, holdingsCalls(1, counts[1]), 'the waiting rankings used the first one\'s figures');
    assert.deepEqual(holdingsStatus().waiting, 0);
  } finally {
    configureHoldings({ ...previous, reader: null, prices: null, infura: null });
  }
  assert.equal(remoteCalls, 0);
});

test('rank=holdings stops cleanly and shares fairly: a visitor who leaves, the time limit, the budget as posted, a failing chain, per-client shares, figures kept per address', async () => {
  const { clearFunctionSearchCache, configureFunctionSearch } = await import('../src/features/bytecode/function-search.ts');
  const { ROUTES } = await import('../src/features/bytecode/routes.ts');
  const { EventEmitter } = await import('node:events');
  const balances = new Map<string, bigint>();
  // Deployments outside the fixture, for holdingsOf directly: 200 on Ethereum holding 1..200 ETH, 100 more holding 1 USDC.
  const many = Array.from({ length: 200 }, (_, i) => { holding(balances, 1, 100_000 + i, 'ETH', String(i + 1)); return address(100_000 + i); });
  const more = Array.from({ length: 100 }, (_, i) => { holding(balances, 1, 200_000 + i, 'USDC', '1'); return address(200_000 + i); });
  const eth = (list: string[]) => [{ chainId: 1, addresses: list }];
  const unpriced: string[] = [];
  const prices = fakePrices(unpriced);
  let onPost: () => Promise<undefined> = async () => undefined;
  let onHead: () => Promise<number> = async () => HEAD;
  const fake = fakeInfura(balances, { batch: () => onPost() as Promise<never>, head: () => onHead() });
  // chunk 10: an Ethereum slice (6 assets) is 53 deployments, 32 eth_calls in 4 posts of 8.
  const previous = configureHoldings({ reader: fake.reader, prices: prices.prices, infura: () => true, callsPerHour: 600, chunk: 10, headRetryMs: 0, retryMs: 0 });
  try {
    assert.equal(holdingsCalls(1, 200), 1 + 32 + 32 + 32 + 25, 'the estimate counts each slice\'s batches');
    let calls = fake.seen.calls;
    const whole = await holdingsOf(eth(many));
    assert.equal(fake.seen.calls - calls, holdingsCalls(1, 200), 'the estimate is what a read posts when every post is answered');
    assert.deepEqual([whole.unread, whole.stopped, whole.values.get(1)!.get(many[199])!.usd], [0, null, 200 * 3000]);

    // The visitor leaves during the second post: nothing more is sent; what was read is kept, the rest is not (nor is the
    // slice's unanswered rest, perhaps never asked), and the next ranking reads only that.
    configureHoldings({});
    const leaving = new AbortController();
    let posts = 0;
    onPost = async () => { if (++posts === 2) leaving.abort(); return undefined; };
    calls = fake.seen.calls;
    await assert.rejects(holdingsOf(eth(many), { signal: leaving.signal }), (e: { status?: number }) => e.status === 499);
    assert.equal(fake.seen.calls - calls, 1 + 8 + 8, 'the head block and the two posts sent before the visitor left');
    assert.deepEqual(holdingsStatus(), { reading: false, waiting: 0, spentThisHour: 17, kept: 26 });
    onPost = async () => undefined;
    calls = fake.seen.calls;
    const rest = await holdingsOf(eth(many));
    assert.equal(fake.seen.calls - calls, holdingsCalls(1, 200 - 26));
    assert.equal(rest.unread, 0);

    // The time limit: no post starts after it; nothing read, nothing kept, nothing spent; the answer says why.
    configureHoldings({ readMs: 0 });
    calls = fake.seen.calls;
    const late = await holdingsOf(eth(many));
    assert.equal(fake.seen.calls, calls);
    assert.equal(late.unread, 200);
    assert.equal(late.stopped, 'time');
    assert.deepEqual(holdingsStatus(), { reading: false, waiting: 0, spentThisHour: 0, kept: 0 });
    configureHoldings({ readMs: 5 * 60_000 });

    // The budget counts every post, the pool's re-sends included (here each request is posted twice: dropped, then
    // answered), and no post passes it: a read admitted on its estimate stops at the budget, to the eth_call.
    const twice = (chainId: number) => {
      const inner = fake.reader(chainId);
      return {
        blockNumber: (o: Gated = {}) => (o.gate && !o.gate(1) ? Promise.reject(notSent()) : inner.blockNumber(o)),
        batch: (reqs: { method: string; params: unknown[] }[], size?: number, o: Gated = {}) =>
          (o.gate && !o.gate(reqs.length) ? Promise.resolve(reqs.map(() => NOT_SENT)) : inner.batch(reqs, size, o)),
      };
    };
    configureHoldings({ reader: twice as never, callsPerHour: holdingsCalls(1, 200) });
    const capped = await holdingsOf(eth(many));
    assert.equal(capped.stopped, 'budget');
    assert.equal(capped.unread, 200 - 53 - 40, 'a slice, then the deployments of three of the next slice\'s four posts');
    assert.equal(holdingsStatus().spentThisHour, holdingsCalls(1, 200), 'the whole budget, never more');

    // Infura answering nothing: the first slice is asked twice and fails, and nothing more is read, on any chain.
    configureHoldings({ reader: fake.reader, callsPerHour: 600 });
    onPost = async () => { throw new Error('HTTP 502'); };
    const down = await holdingsOf([...eth(many), { chainId: 10, addresses: more }]);
    const got = [...down.values.get(1)!.values()];
    assert.deepEqual([got.length, got.every((v) => v === null), down.unread, down.stopped], [53, true, 200 - 53 + 100, 'infura']);
    assert.equal(holdingsStatus().spentThisHour, 1 + 32 + 32);
    onPost = async () => undefined;
    // Then no head block either: the first chain's three tries, no other chain asked, and a 503, though the scope
    // holds the kept failed reads (they are no figures).
    onHead = async () => { throw new Error('HTTP 429'); };
    await assert.rejects(holdingsOf([...eth(many), { chainId: 10, addresses: more }]), (e: { status?: number; message: string }) => e.status === 503 && /Infura did not answer/.test(e.message));
    assert.equal(holdingsStatus().spentThisHour, 1 + 32 + 32 + 3);
    onHead = async () => HEAD;

    // Per client: after its first read in an hour, a client may spend at most clientShare of the budget.
    configureHoldings({ callsPerHour: 300 }); // a share of 150
    assert.equal((await holdingsOf(eth(many), { client: 'a' })).unread, 0, 'a first read in the hour');
    calls = fake.seen.calls;
    await assert.rejects(holdingsOf(eth(more), { client: 'a' }), (e: { status?: number; message: string }) => e.status === 503
      && e.message === "What is left of your share of this hour's live holdings budget does not cover this many deployments (only a visitor's first ranking in an hour may go over the share). Try again later, or rank by chain and address.");
    assert.equal(fake.seen.calls, calls, 'a refused read sends nothing');
    assert.equal((await holdingsOf(eth(more), { client: 'b' })).unread, 0, 'another client is not held back');
    assert.equal((await holdingsOf(eth(more), { client: 'a' })).unread, 0, 'kept figures need no budget');
    // A client's first read is bounded too: by its share, or by its estimate when that is larger. Stopped there by
    // re-sent posts, it says so ('resent', not 'share'): the allowance it keeps lets a search right away read the rest,
    // and that search does.
    let resend = true;
    const sometimesTwice = (chainId: number) => {
      const both = twice(chainId);
      const once = fake.reader(chainId);
      return {
        blockNumber: (o: Gated = {}) => (resend ? both.blockNumber(o) : once.blockNumber(o)),
        batch: (reqs: { method: string; params: unknown[] }[], size?: number, o: Gated = {}) => (resend ? both.batch(reqs, size, o) : once.batch(reqs, size, o)),
      };
    };
    configureHoldings({ reader: sometimesTwice as never }); // the estimate 122, each request posted twice; a share of 150
    const first = await holdingsOf(eth(many), { client: 'c' });
    assert.deepEqual([first.stopped, first.unread, holdingsStatus().spentThisHour], ['resent', 200 - 53 - 53 - 13, 146]);
    resend = false;
    assert.deepEqual([(await holdingsOf(eth(many), { client: 'c' })).unread, holdingsStatus().spentThisHour], [0, 146 + holdingsCalls(1, 200 - 53 - 53 - 13)]);
    // When the hour's budget would not cover that search, the stop is the budget's: the estimate 122 is allowed, the
    // re-sends use it after 93 deployments, and reading the other 107 (66) does not fit what is left of 150.
    resend = true;
    configureHoldings({ callsPerHour: 150 });
    const tight = await holdingsOf(eth(many), { client: 'e' });
    assert.deepEqual([tight.stopped, tight.unread, holdingsStatus().spentThisHour], ['budget', 107, 122]);
    assert.equal(holdingsCalls(1, 107), 66);
    await assert.rejects(holdingsOf(eth(many), { client: 'e' }), (e: { status?: number; message: string }) => e.status === 503 && /What is left of this hour's live holdings budget does not cover/.test(e.message));
    configureHoldings({ reader: fake.reader, callsPerHour: 300 });
    // A first ranking that needs more than the share may be finished in the hour: its allowance becomes what it posted
    // plus the estimate of the rest. Here its visitor leaves after two posts; the next search reads the rest, exactly
    // that allowance, and the one after it is over.
    configureHoldings({ callsPerHour: 200 }); // a share of 100, under the estimate 122
    const going = new AbortController();
    posts = 0;
    onPost = async () => { if (++posts === 2) going.abort(); return undefined; };
    await assert.rejects(holdingsOf(eth(many), { client: 'd', signal: going.signal }), (e: { status?: number }) => e.status === 499);
    onPost = async () => undefined;
    assert.equal(holdingsStatus().spentThisHour, 17);
    assert.equal((await holdingsOf(eth(many), { client: 'd' })).unread, 0, 'the rest fits the allowance the first left');
    assert.equal(holdingsStatus().spentThisHour, 17 + holdingsCalls(1, 200 - 26));
    await assert.rejects(holdingsOf(eth(more), { client: 'd' }), (e: { status?: number; message: string }) => e.status === 503 && /your share/.test(e.message));
    // A limit reached at a chain's head block is that limit, not Infura failing: here Ethereum's re-sent posts spend the
    // budget to the last eth_call, so Optimism's head is held, and the ranking stops for the budget.
    const resent = (chainId: number) => {
      const inner = fake.reader(chainId);
      return {
        blockNumber: (o: Gated = {}) => inner.blockNumber(o),
        batch: (reqs: { method: string; params: unknown[] }[], size?: number, o: Gated = {}) =>
          (chainId === 1 && o.gate && !o.gate(reqs.length) ? Promise.resolve(reqs.map(() => NOT_SENT)) : inner.batch(reqs, size, o)),
      };
    };
    const op = Array.from({ length: 38 }, (_, i) => address(500_000 + i));
    const both = [{ chainId: 1, addresses: many.slice(0, 53) }, { chainId: 10, addresses: op }];
    assert.equal(holdingsCalls(1, 53) + holdingsCalls(10, 38), 33 + 32);
    configureHoldings({ reader: resent as never, callsPerHour: 65 }); // Ethereum posts 1 + 2 × 32
    const atHead = await holdingsOf(both);
    assert.deepEqual([atHead.stopped, atHead.unread, holdingsStatus().spentThisHour], ['budget', 38, 65]);
    configureHoldings({ reader: fake.reader });

    // A ranking the budget cannot cover is refused at once, not after waiting for another's read.
    configureHoldings({ callsPerHour: 130 });
    await holdingsOf(eth(many));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    onPost = async () => { await held; return undefined; };
    const busyRead = holdingsOf(eth([address(400_000)]));
    await until(() => holdingsStatus().reading, 'another read holds the lock');
    await assert.rejects(holdingsOf(eth(more)), (e: { status?: number; message: string }) => e.status === 503 && /What is left of this hour's live holdings budget does not cover/.test(e.message));
    assert.equal(holdingsStatus().waiting, 0, 'it took no waiting place');
    release();
    await busyRead;
    onPost = async () => undefined;
    configureHoldings({ callsPerHour: 300 });

    // Figures are kept per address: one that left out an asset for want of a price is read again after failedTtlMs,
    // complete ones after ttlMs; each answer names only the unpriced assets its own figures hold.
    const polygon = [1, 2, 3].map((n) => address(300_000 + n));
    holding(balances, 137, 300_001, 'WPOL', '100');
    holding(balances, 137, 300_002, 'USDC', '5');
    unpriced.push('137:WPOL');
    configureHoldings({ chunk: 1000, failedTtlMs: 0, ttlMs: 30 * 60_000 });
    const pol = [{ chainId: 137, addresses: polygon }];
    let p = await holdingsOf(pol);
    assert.deepEqual(p.chains, [{ chainId: 137, assets: heldAssets(137).map((a) => a.symbol), unpriced: ['WPOL'] }]);
    assert.deepEqual(p.values.get(137)!.get(polygon[0]), { usd: 0, block: HEAD - 2, assets: [], unpriced: ['WPOL'] });
    calls = fake.seen.calls;
    p = await holdingsOf(pol);
    assert.equal(fake.seen.calls - calls, holdingsCalls(137, 1), 'only the figure missing a price is read again');
    unpriced.length = 0;
    p = await holdingsOf(pol);
    assert.deepEqual(p.values.get(137)!.get(polygon[0])!.assets, [{ symbol: 'WPOL', usd: 50 }]);
    assert.deepEqual(p.chains[0].unpriced, []);
    unpriced.push('137:WPOL');
    holding(balances, 137, 300_009, 'WPOL', '1');
    assert.deepEqual((await holdingsOf([{ chainId: 137, addresses: [address(300_009)] }])).chains[0].unpriced, ['WPOL']);
    calls = fake.seen.calls;
    p = await holdingsOf(pol);
    assert.equal(fake.seen.calls, calls, 'complete figures are kept');
    assert.deepEqual(p.chains[0].unpriced, [], 'not the last read\'s unpriced assets: these figures counted WPOL');
    unpriced.length = 0;

    // The route: a visitor is a client by IP address, IPv6 by /64, unless exempt from cost limits (a plain local server,
    // or the admin when the server has an admin token; without one every caller counts as admin, and is still a client);
    // a chain already chosen is not told to choose one.
    const route = ROUTES.find((r) => String(r.path) === String(/^\/api\/bytecode\/function-search$/))!;
    const ask = async (params: Record<string, string>, ip: string, who: { admin?: boolean; exempt?: boolean } = {}) => {
      const res = Object.assign(new EventEmitter(), { writableFinished: false });
      let sent: { status: number; body: any } | null = null;
      const ctx = { url: new URL(`http://localhost/api/bytecode/function-search?${new URLSearchParams({ q: action, rank: 'holdings', ...params })}`),
        auth: { via: 'none', admin: who.admin ?? false }, cost: { exempt: who.exempt ?? false, take: () => true }, ip, res,
        send: (status: number, body: unknown) => { sent = { status, body }; } };
      try { await route.handler(ctx as never); } catch (e) { return { status: (e as { status: number }).status, body: { error: (e as Error).message } }; }
      return sent!;
    };
    clearFunctionSearchCache();
    configureHoldings({ chunk: 1000, failedTtlMs: 2 * 60_000, callsPerHour: 600 });
    configureHoldings({ clientShare: (holdingsCalls(1, counts[1]) + 0.5) / 600 }); // a share of one Ethereum ranking
    assert.equal((await ask({ chainId: '1' }, '203.0.113.7')).status, 200);
    const share = await ask({ chainId: '8453' }, '203.0.113.7');
    assert.equal(share.status, 503, JSON.stringify(share.body));
    assert.match(share.body.error, /your share of this hour's live holdings budget/);
    assert.equal((await ask({ chainId: '8453' }, '203.0.113.8')).status, 200, 'another address');
    assert.equal((await ask({ chainId: '10' }, '203.0.113.7', { admin: true })).status, 503, 'admin, not exempt');
    assert.equal((await ask({ chainId: '10' }, '203.0.113.7', { admin: true, exempt: true })).status, 200, 'exempt from cost limits');
    assert.equal((await ask({ chainId: '1' }, '203.0.113.7')).status, 200, 'kept figures');
    assert.equal((await ask({ chainId: '137' }, '2001:db8:1:2::1')).status, 200);
    assert.equal((await ask({ chainId: '42161' }, '2001:db8:1:2::ffff')).status, 503, 'the same /64');
    configureHoldings({ clientShare: 0.5, maxDeployments: counts[1] - 1 });
    const one = await ask({ chainId: '1' }, '203.0.113.9');
    assert.equal(one.status, 400);
    assert.equal(one.body.error, `${counts[1].toLocaleString('en-US')} indexed deployments share this selector on Ethereum: more than the ${(counts[1] - 1).toLocaleString('en-US')} a live holdings ranking reads. Rank by chain and address instead.`);
    configureHoldings({ maxDeployments: 50_000, callsPerHour: 1 });
    assert.match((await ask({ chainId: '1' }, '203.0.113.9')).body.error, /hourly budget allows\. Rank by chain and address instead\.$/);

    // Over HTTP: a ranking waiting for another's read whose visitor leaves gives up its place, and reads nothing.
    configureHoldings({ callsPerHour: 600 });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    posts = 0;
    onPost = async () => { posts++; await gate; return undefined; };
    calls = fake.seen.calls;
    const reading = request(action, { rank: 'holdings', chainId: '1' });
    await until(() => posts > 0, 'the first ranking is reading');
    const leaver = http.get({ host: '127.0.0.1', port, path: `/api/bytecode/function-search?${new URLSearchParams({ q: action, rank: 'holdings', chainId: '8453' })}` });
    leaver.on('error', () => {});
    await until(() => holdingsStatus().waiting === 1, 'the second ranking waits');
    leaver.destroy();
    await until(() => holdingsStatus().waiting === 0, 'its visitor left, so it gave up its place');
    open();
    assert.equal((await reading).status, 200);
    assert.equal(fake.seen.calls - calls, holdingsCalls(1, counts[1]), 'the ranking whose visitor left read nothing');
    assert.deepEqual(holdingsStatus().reading, false);

    // Paging a partial ranking: a later page is a page of the first page's ranking (its figures and its account of what
    // was not read) and reads nothing, even with the budget used up; without that ranking, a later page ranks the
    // figures kept now and says so.
    clearFunctionSearchCache();
    configureHoldings({ reader: twice as never, chunk: 10 });
    configureHoldings({ callsPerHour: holdingsCalls(1, counts[1]) }); // at chunk 10
    const page1 = await request(action, { rank: 'holdings', chainId: '1' });
    assert.equal(page1.status, 200, JSON.stringify(page1.body));
    const partial = page1.body.holdings;
    assert.equal(partial.stopped, 'budget');
    assert.ok(partial.unread > 50 && partial.unread < counts[1], `${partial.unread} of ${counts[1]} not read`);
    const left = holdingsCalls(1, counts[1]) - holdingsStatus().spentThisHour;
    assert.ok(left >= 0 && left < 8, `${left} eth_calls left: less than the next post, never below 0`);
    calls = fake.seen.calls;
    const pages = Math.ceil(counts[1] / 50);
    const page2 = await request(action, { rank: 'holdings', chainId: '1', page: '2' });
    assert.equal(page2.status, 200, JSON.stringify(page2.body));
    assert.deepEqual(page2.body.holdings, partial);
    const lastPage = await request(action, { rank: 'holdings', chainId: '1', page: String(pages) });
    assert.deepEqual([lastPage.body.rows.at(-1).heldStatus, lastPage.body.holdings], ['unread', partial]);
    // Back to page 1 as the pager asks (read=0): the same page of the same ranking.
    const back = await request(action, { rank: 'holdings', chainId: '1', read: '0' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.deepEqual([back.body.holdings, back.body.rows], [partial, page1.body.rows]);
    assert.equal((await request(action, { rank: 'holdings', chainId: '1', read: 'no' })).status, 400);
    assert.equal(fake.seen.calls, calls, 'later pages read nothing');
    clearFunctionSearchCache(); // the first page's ranking is gone
    const cold = await request(action, { rank: 'holdings', chainId: '1', page: '2' });
    assert.equal(cold.status, 200, JSON.stringify(cold.body));
    assert.deepEqual({ ...cold.body.holdings, stopped: partial.stopped }, partial, 'the same kept figures');
    assert.equal(cold.body.holdings.stopped, 'kept');
    assert.deepEqual(cold.body.rows, page2.body.rows);
    assert.equal(fake.seen.calls, calls);
    const again = await request(action, { rank: 'holdings', chainId: '1' });
    assert.equal(again.status, 503, 'a first page reads, and the budget is used up');
    assert.match(again.body.error, left < holdingsCalls(1, 1) ? /used up/ : /What is left of this hour's live holdings budget does not cover/);
    const kept = await request(action, { rank: 'holdings', chainId: '1', read: '0' });
    assert.deepEqual([kept.status, kept.body.holdings?.stopped], [200, 'kept'], 'going back to page 1 reads nothing, so no budget refuses it');

    // A ranking is kept for its own time, not its match lists': with no list kept at all, page 2 is still a page of
    // page 1's ranking, its figures included, though the figures themselves are gone.
    const listSettings = configureFunctionSearch({ maxRows: 0 });
    try {
      configureHoldings({ reader: fake.reader, chunk: 1000, callsPerHour: 600 });
      const one = await request(action, { rank: 'holdings', chainId: '1' });
      assert.equal(one.status, 200, JSON.stringify(one.body));
      assert.equal(one.body.holdings.unread, 0);
      configureHoldings({}); // forgets every figure
      calls = fake.seen.calls;
      const two = await request(action, { rank: 'holdings', chainId: '1', page: '2' });
      assert.deepEqual([two.status, two.body.holdings], [200, one.body.holdings]);
      assert.ok(two.body.rows.length && two.body.rows.every((r: Ranked) => r.heldStatus === 'read'));
      assert.equal(fake.seen.calls, calls);
      // Without it a page ranks the figures kept now (none here), or is refused while the ranking is turned off.
      clearFunctionSearchCache();
      const none = await request(action, { rank: 'holdings', chainId: '1', page: '2' });
      assert.deepEqual([none.status, none.body.holdings?.stopped, none.body.holdings?.unread], [200, 'kept', counts[1]]);
      configureHoldings({ callsPerHour: 0 });
      clearFunctionSearchCache();
      const off = await request(action, { rank: 'holdings', chainId: '1', page: '2' });
      assert.equal(off.status, 503);
      assert.match(off.body.error, /turned off/);
      assert.equal(fake.seen.calls, calls);
    } finally {
      configureFunctionSearch(listSettings);
    }
  } finally {
    configureHoldings({ ...previous, reader: null, prices: null, infura: null });
    clearFunctionSearchCache();
  }
  assert.equal(remoteCalls, 0);
});

test('a saved ranking is the one a read made for this client, selector and scope, for ttlMs; at most 32, the least recently used going first', async () => {
  const { clearFunctionSearchCache, configureFunctionSearch } = await import('../src/features/bytecode/function-search.ts');
  const { ROUTES } = await import('../src/features/bytecode/routes.ts');
  const { EventEmitter } = await import('node:events');
  const balances = new Map<string, bigint>();
  holding(balances, 1, 1, 'USDC', '10');
  const fake = fakeInfura(balances);
  const prices = fakePrices();
  const holdingsBefore = configureHoldings({ reader: fake.reader, prices: prices.prices, infura: () => true, callsPerHour: 1_000_000 });
  const listBefore = configureFunctionSearch({});
  const route = ROUTES.find((r) => String(r.path) === String(/^\/api\/bytecode\/function-search$/))!;
  // A visitor by IP address (not exempt from cost limits), as the route sees one.
  const ask = async (params: Record<string, string>, ip: string) => {
    const res = Object.assign(new EventEmitter(), { writableFinished: false });
    let sent: { status: number; body: any } | null = null;
    const ctx = { url: new URL(`http://localhost/api/bytecode/function-search?${new URLSearchParams({ q: action, rank: 'holdings', ...params })}`),
      auth: { via: 'none', admin: false }, cost: { exempt: false, take: () => true }, ip, res,
      send: (status: number, body: unknown) => { sent = { status, body }; } };
    try { await route.handler(ctx as never); } catch (e) { return { status: (e as { status: number }).status, body: { error: (e as Error).message } }; }
    return sent!;
  };
  const rank = (extra: Record<string, string> = {}) => request(action, { rank: 'holdings', ...extra });
  // Forgets every kept figure (not the saved rankings): a page then shows a saved ranking's figures, or none ('kept').
  const forget = () => configureHoldings({});
  const notKept = (b: any) => [b.holdings?.stopped, b.holdings?.unread];
  try {
    clearFunctionSearchCache();
    // For ttlMs after it was made.
    configureFunctionSearch({ ttlMs: 1000 });
    const one = await rank({ chainId: '1' });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.deepEqual(notKept(one.body), [null, 0]);
    forget();
    assert.deepEqual((await rank({ chainId: '1', page: '2' })).body.holdings, one.body.holdings, 'within ttlMs: a page of the saved ranking');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.deepEqual(notKept((await rank({ chainId: '1', page: '2' })).body), ['kept', counts[1]], 'past ttlMs: the ranking is gone');
    configureFunctionSearch(listBefore);

    // Per scope: the all-chains ranking is not chain 1's.
    forget();
    assert.equal((await rank()).body.total, expected.length);
    const chain1 = await rank({ chainId: '1', page: '2' });
    assert.deepEqual([chain1.body.total, chain1.body.byChain], [counts[1], [{ chainId: 1, count: counts[1] }]]);

    // Per selector: another selector's page is not this ranking.
    forget();
    assert.equal((await rank({ chainId: '1' })).status, 200);
    forget();
    assert.deepEqual(notKept((await request('transfer(address,uint256)', { rank: 'holdings', chainId: '1', page: '2' })).body), ['kept', counts[1]]);
    const absent = await request('fixtureAbsent(bytes32)', { rank: 'holdings', chainId: '1', page: '2' });
    assert.deepEqual([absent.body.total, absent.body.rows.length], [0, 0]);

    // Per client: another visitor's page is not this visitor's ranking; a page that read nothing is not kept.
    forget();
    const x = await ask({ chainId: '1' }, '203.0.113.20');
    assert.equal(x.status, 200, JSON.stringify(x.body));
    forget();
    assert.deepEqual(notKept((await ask({ chainId: '1', page: '2' }, '203.0.113.21')).body), ['kept', counts[1]]);
    assert.deepEqual((await ask({ chainId: '1', page: '2' }, '203.0.113.20')).body.holdings, x.body.holdings);

    // At most 32, the least recently used going first; pages that read nothing push none out.
    clearFunctionSearchCache();
    forget();
    const first = await ask({ chainId: '1' }, '198.51.100.200');
    await ask({ chainId: '1' }, '198.51.100.201');
    for (let i = 1; i <= 30; i++) await ask({ chainId: '1' }, `198.51.100.${i}`); // 32 kept now
    forget();
    for (let i = 101; i <= 140; i++) await ask({ chainId: '1', page: '2' }, `198.51.100.${i}`); // read nothing: none kept
    assert.deepEqual((await ask({ chainId: '1', page: '2' }, '198.51.100.201')).body.holdings?.stopped, null, 'still kept');
    assert.deepEqual((await ask({ chainId: '1', page: '2' }, '198.51.100.200')).body.holdings, first.body.holdings, 'used: now the most recent');
    await ask({ chainId: '1' }, '198.51.100.31'); // a 33rd ranking: the least recently used (.1) goes
    forget();
    assert.deepEqual(notKept((await ask({ chainId: '1', page: '2' }, '198.51.100.1')).body), ['kept', counts[1]], 'the least recently used went');
    assert.deepEqual((await ask({ chainId: '1', page: '2' }, '198.51.100.200')).body.holdings, first.body.holdings, 'the one used stayed');
  } finally {
    configureHoldings({ ...holdingsBefore, reader: null, prices: null, infura: null });
    configureFunctionSearch(listBefore);
    clearFunctionSearchCache();
  }
  assert.equal(remoteCalls, 0);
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
