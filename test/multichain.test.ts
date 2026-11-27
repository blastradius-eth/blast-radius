import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// A throwaway database: set before any src module loads config, so nothing here can touch the live index.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-multichain-'));
const file = path.join(dir, 'test.sqlite');
process.env.BLAST_DATA_DIR = dir;
process.env.BLAST_DB = file;
// No real keys either (values already in the environment win over .env): a stray network call fails here
// instead of spending a shared key's budget.
process.env.ETHERSCAN_PRO_API_KEY = 'test-etherscan-key';
process.env.ETHERSCAN_API_KEYS = 'test-free-key';
process.env.INFURA_PROJECT_IDS = 'test-infura-id-1,test-infura-id-2';
process.env.RPC_URLS = '';
for (const id of [1, 42161, 10, 8453, 137]) process.env[`RPC_URLS_${id}`] = '';
// No public RPC endpoints: nothing here may reach a public node.
process.env.BLAST_PUBLIC_RPC = 'off';
process.env.BLOCKSCOUT_API_KEY = '';
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// An index written by the Ethereum-only version: legacy cursor names, before the rest of the schema exists.
{
  const pre = new DatabaseSync(file);
  pre.exec('CREATE TABLE cursors (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID');
  pre.prepare('INSERT INTO cursors VALUES (?, ?, ?)').run('blockscout:vyper', '"done"', 100);
  pre.prepare('INSERT INTO cursors VALUES (?, ?, ?)').run('blockscout:solidity', '{"smart_contract_id":"5"}', 100);
  pre.close();
}

const db = await import('../src/db/db.ts');
const engine = await import('../src/query/engine.ts');
const { getPrices } = await import('../src/sources/prices.ts');
const { valueAt } = await import('../src/value/valuation.ts');
const { blockscoutCursor, priorityFromWei } = await import('../src/ingest/discover.ts');
const { DB_PATH } = await import('../src/config.ts');
assert.equal(DB_PATH, file, 'tests must run on the temp database');
const d = db.openDb(file);

// Synthetic index on Ethereum (1) and Base (8453).
const A = `0x${'a'.repeat(40)}`; // verified Vyper 0.3.0 with a shared lock, on both chains (same address, as CREATE2 allows)
const A_CLONE = `0x${'a'.repeat(38)}01`; // Ethereum: EIP-1167 clone of A
const B = `0x${'b'.repeat(40)}`; // Ethereum: Vyper 0.3.1, outside the range
const U = `0x${'e'.repeat(40)}`; // Ethereum: unverified, byte-identical to A
const GHOST = `0x${'d'.repeat(40)}`; // Ethereum: points at C's address, but C lives on Base only
const C = `0x${'c'.repeat(40)}`; // Base: Vyper 0.2.15 with a shared lock
const C_CLONE = `0x${'c'.repeat(38)}01`; // Base: clone of C made by factory F
const F = `0x${'f'.repeat(40)}`;

const insert = d.prepare(
  `INSERT INTO contracts(chain_id, address, status, discovered_at, verified, name, language, compiler_version, sources_hash, code_hash, implementation, proxy_kind, security_contact)
   VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const verified = (chain: number, addr: string, name: string, version: string, sources: string, code: string, contact: string | null = null) =>
  insert.run(chain, addr, 'fetched', 1, name, 'vyper', version, sources, code, null, null, contact);
const clone = (chain: number, addr: string, impl: string) => insert.run(chain, addr, 'clone', 0, null, null, null, null, `clone-${impl}`, impl, 'eip1167', null);
const feature = d.prepare('INSERT INTO features(chain_id, address, feature) VALUES (?, ?, ?)');

verified(1, A, 'Pool', '0.3.0', 'S-A', 'H-A');
clone(1, A_CLONE, A);
verified(1, B, 'NewPool', '0.3.1', 'S-B', 'H-B');
insert.run(1, U, 'unverified', 0, null, null, null, null, 'H-A', null, null, null);
clone(1, GHOST, C);
verified(8453, A, 'Pool', '0.3.0', 'S-A', 'H-A8');
verified(8453, C, 'BasePool', '0.2.15', 'S-C', 'H-C', 'security@example.org');
clone(8453, C_CLONE, C);
d.prepare('INSERT INTO deployments(chain_id, child, factory, block) VALUES (?, ?, ?, ?)').run(8453, C_CLONE, F, 123);
for (const [chain, addr] of [
  [1, A],
  [1, B],
  [8453, A],
  [8453, C],
] as const) {
  feature.run(chain, addr, 'vy:nonreentrant');
  feature.run(chain, addr, 'vy:nonreentrant-shared-key');
}

const SIGNATURE = { language: 'vyper' as const, compiler: '0.2.15 || 0.2.16 || 0.3.0', features: ['vy:nonreentrant-shared-key'], value: false, limit: 100 };
const keys = (res: { results: { chainId: number; address: string }[] }) => res.results.map((r) => `${r.chainId}:${r.address}`).sort();

test('legacy discovery cursors move to the Ethereum names, idempotently', () => {
  assert.equal(db.getCursor('blockscout:1:vyper'), '"done"');
  assert.equal(db.getCursor('blockscout:1:solidity'), '{"smart_contract_id":"5"}');
  assert.equal(db.getCursor('blockscout:vyper'), null);
  assert.equal(db.getCursor('blockscout:solidity'), null);
  assert.equal(blockscoutCursor(8453, 'vyper'), 'blockscout:8453:vyper');

  // running it again changes nothing
  assert.equal(db.migrateLegacyCursors(d), 0);
  assert.equal(db.getCursor('blockscout:1:vyper'), '"done"');

  // an older process wrote the legacy name again: the newer value wins, the legacy row goes away
  d.prepare('INSERT INTO cursors(name, value, updated_at) VALUES (?, ?, ?)').run('blockscout:vyper', '"stale"', 50);
  assert.equal(db.migrateLegacyCursors(d), 1);
  assert.equal(db.getCursor('blockscout:1:vyper'), '"done"');
  d.prepare('INSERT INTO cursors(name, value, updated_at) VALUES (?, ?, ?)').run('blockscout:vyper', '{"smart_contract_id":"9"}', 9_999_999_999);
  assert.equal(db.migrateLegacyCursors(d), 1);
  assert.equal(db.getCursor('blockscout:1:vyper'), '{"smart_contract_id":"9"}');
  assert.equal(db.getCursor('blockscout:vyper'), null);
  db.setCursor('blockscout:1:vyper', '"done"');
});

test('two-chain query: matching and proxy expansion stay within each chain', async () => {
  const res = await engine.runQuery({ chains: [1, 8453], ...SIGNATURE });
  assert.deepEqual(keys(res), [`1:${A}`, `1:${A_CLONE}`, `1:${U}`, `8453:${A}`, `8453:${C}`, `8453:${C_CLONE}`].sort());
  assert.ok(!keys(res).includes(`1:${GHOST}`), 'a proxy on Ethereum must not match an implementation that only exists on Base');
  assert.ok(!keys(res).includes(`1:${B}`), 'compiler range still applies');
  const row = (chain: number, a: string) => res.results.find((r) => r.chainId === chain && r.address === a)!;
  assert.equal(row(1, A).match, 'direct');
  assert.equal(row(1, A).role, 'implementation');
  assert.equal(row(8453, A).role, 'deployment', 'nothing on Base points at A');
  assert.equal(row(1, A_CLONE).match, 'clone');
  assert.equal(row(1, U).match, 'same-code');
  assert.equal(row(8453, C_CLONE).match, 'clone');
  assert.equal(row(8453, C_CLONE).factory, F);
  assert.equal(row(8453, C_CLONE).securityContact, 'security@example.org', 'contact inherited from the implementation');
  for (const r of res.results) assert.deepEqual(r.extras, {});
  assert.deepEqual(res.chains, [1, 8453]);
  assert.deepEqual(res.blocks, { '1': null, '8453': null });
  assert.equal(res.block, null);
  assert.deepEqual(res.counts, { sourceMatches: 3, deployments: 6, withValue: 0, returned: 6 });
  assert.deepEqual(res.byChain, {
    '1': { sourceMatches: 1, deployments: 3, withValue: 0, totalUsd: 0, distinctUsd: 0 },
    '8453': { sourceMatches: 2, deployments: 3, withValue: 0, totalUsd: 0, distinctUsd: 0 },
  });
  assert.equal(res.coverage.indexed, 8);
  assert.equal(res.coverage.verified, 4);
  assert.deepEqual(res.coverage.byChain['1'], { indexed: 5, verified: 2, byLanguage: { vyper: 2 } });
  assert.deepEqual(res.coverage.byChain['8453'], { indexed: 3, verified: 2, byLanguage: { vyper: 2 } });
  assert.deepEqual(
    res.results.map((r) => r.rank),
    res.results.map((_, i) => i + 1),
  );
});

test('chains default to Ethereum, and the old single-chain shape still holds', async () => {
  const res = await engine.runQuery({ ...SIGNATURE });
  assert.deepEqual(keys(res), [`1:${A}`, `1:${A_CLONE}`, `1:${U}`].sort());
  assert.deepEqual(res.chains, [1]);
  assert.deepEqual(Object.keys(res.coverage.byChain), ['1']);
  assert.equal(res.coverage.indexed, 5);
});

test('values from each chain at its own block, ranked together', async () => {
  const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const usd = new Map<string, number>([
    [`1:${A}`, 46_500_000],
    [`1:${A_CLONE}`, 0],
    [`1:${U}`, 0.4],
    [`8453:${A}`, 10],
    [`8453:${C}`, 0],
    [`8453:${C_CLONE}`, 5_000_000],
  ]);
  for (const [k, v] of usd) {
    const [chain, a] = k.split(':');
    put.run(Number(chain), a, chain === '1' ? 100 : 777, v, 0, JSON.stringify(v ? [{ symbol: 'ETH', amount: 1, usd: v }] : []), 1);
  }
  // every row is cached at its block (and the blocks were resolved before), so no RPC call is made
  db.kvSet('blockts:1:100', 1_600_000_000);
  db.kvSet('blockts:8453:777', 1_600_000_100);
  const cached = await valueAt(8453, [C_CLONE], 777);
  assert.equal(cached.get(C_CLONE)?.heldUsd, 5_000_000);

  const res = await engine.runQuery({ chains: [1, 8453], blocks: { '1': 100, '8453': 777 }, ...SIGNATURE, value: true, minUsd: 1 });
  assert.deepEqual(
    res.results.map((r) => [r.rank, r.chainId, r.address, r.totalUsd]),
    [
      [1, 1, A, 46_500_000],
      [2, 8453, C_CLONE, 5_000_000],
      [3, 8453, A, 10],
    ],
  );
  assert.deepEqual(res.blocks, { '1': 100, '8453': 777 });
  assert.equal(res.block, 100);
  assert.equal(res.counts.withValue, 3);
  assert.equal(res.byChain['1'].totalUsd, 46_500_000);
  assert.equal(res.byChain['8453'].totalUsd, 5_000_010);
  assert.equal(res.totalUsd, 51_500_010);

  // the commitment is version 3 over [chainId, address, usd] rows, and re-hashes from its stored canonical form
  const stored = engine.readCommitment(res.commitment!.id)!;
  assert.equal(crypto.createHash('sha256').update(stored.canonical).digest('hex'), res.commitment!.listHash);
  assert.equal(res.commitment!.version, 3);
  const canon = JSON.parse(stored.canonical);
  assert.equal(canon.version, 3);
  assert.equal(canon.partial, false);
  assert.equal(res.partial, false);
  assert.deepEqual(canon.chains, [1, 8453]);
  assert.deepEqual(canon.blocks, { '1': 100, '8453': 777 });
  assert.deepEqual(canon.list, [
    [1, A, 46_500_000],
    [8453, C_CLONE, 5_000_000],
    [8453, A, 10],
  ]);
  assert.ok(stored.canonical.startsWith('{"blocks":{"1":100,"8453":777},"chains":[1,8453],"generatedAt":'), 'keys are sorted');

  // CSV columns keep their original positions (address second); chain comes last.
  const csv = engine.toCsv(res).split('\n');
  assert.equal(csv[0].split(',').slice(0, 3).join(','), 'rank,address,name');
  assert.equal(csv[0].split(',').at(-1), 'chain');
  assert.equal(csv[2].split(',').slice(0, 2).join(','), `2,${C_CLONE}`);
  assert.equal(csv[2].split(',').at(-1), '8453');
  assert.match(csv.at(-1)!, /^# list_hash [0-9a-f]{64} block 100 generated_at \S+ chains 1 8453 blocks 1:100 8453:777 partial no version 3$/);
});

test('query by example looks for the same code on every chain of the query', async () => {
  const res = await engine.runQuery({ chains: [1, 8453], sameCodeAs: A, value: false });
  assert.deepEqual(keys(res), [`1:${A}`, `1:${A_CLONE}`, `1:${U}`, `8453:${A}`].sort());
  const onBase = res.results.find((r) => r.chainId === 8453)!;
  assert.equal(onBase.match, 'direct');
  assert.match(onBase.evidence[0], /identical verified source to 0xaaaa…aaaa on Ethereum/);
  assert.equal(res.results.find((r) => r.chainId === 1 && r.address === U)!.match, 'same-code');

  // the example can live on a chain the query does not search
  const baseOnly = await engine.runQuery({ chains: [8453], sameCodeAs: A, sameCodeChain: 1, value: false });
  assert.deepEqual(keys(baseOnly), [`8453:${A}`]);

  await assert.rejects(engine.runQuery({ chains: [8453], sameCodeAs: GHOST, value: false }), (e: Error & { status?: number; details?: Record<string, unknown> }) => {
    assert.equal(e.status, 404);
    assert.match(e.message, /not in the index yet on Base\. Index it first, then query again\./);
    assert.deepEqual(e.details, { unfetched: true, address: GHOST, chains: [8453], states: {} });
    return true;
  });
});

test('query by example: only a fetched row with code or source is the example; anything else is a 404 that says why', async () => {
  const Q = `0x${'5'.repeat(40)}`; // queued on Ethereum: nothing fetched yet
  const N = `0x${'6'.repeat(40)}`; // no code on Ethereum, the real contract on Base (same bytecode as A on Base)
  const E = `0x${'7'.repeat(40)}`; // its last fetch failed on Ethereum (the code was stored, the source was not)
  d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at) VALUES (1, ?, 'queued', 0)").run(Q);
  d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at, verified, code_size) VALUES (1, ?, 'nocode', 0, 0, 0)").run(N);
  insert.run(8453, N, 'unverified', 0, null, null, null, null, 'H-A8', null, null, null);
  d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at, code_hash, error) VALUES (1, ?, 'error', 0, 'H-A', 'rate limited')").run(E);
  try {
    // A queued row used to be taken as the example: the "list" was the example alone.
    await assert.rejects(engine.runQuery({ chains: [1], sameCodeAs: Q, value: false }), (e: Error & { status?: number; details?: Record<string, unknown> }) => {
      assert.equal(e.status, 404);
      assert.match(e.message, /has no fetched code or source to compare \(Ethereum: queued, not fetched yet\)\. Index it on the chain it is deployed on/);
      assert.deepEqual(e.details, { unfetched: true, address: Q, chains: [1], states: { '1': 'queued' } });
      return true;
    });
    await assert.rejects(engine.runQuery({ chains: [1], sameCodeAs: E, value: false }), (e: Error & { details?: { states?: unknown } }) => {
      assert.deepEqual(e.details?.states, { '1': 'error' });
      assert.match(e.message, /its last fetch failed/);
      return true;
    });
    // "Any picked chain": the chain where the address has code, not the first chain that has a row for it.
    const res = await engine.runQuery({ chains: [1, 8453], sameCodeAs: N, value: false });
    assert.deepEqual(keys(res), [`8453:${A}`, `8453:${N}`].sort());
    assert.deepEqual(res.results.find((r) => r.address === N)!.evidence, ['the example contract']);
    assert.ok(!keys(res).includes(`1:${N}`), 'the empty Ethereum address is not on the list');
    // Pinned to the chain where it has no code: a 404, never a list holding just the empty address.
    await assert.rejects(engine.runQuery({ chains: [1, 8453], sameCodeAs: N, sameCodeChain: 1, value: false }), (e: Error & { status?: number; details?: { states?: unknown } }) => {
      assert.equal(e.status, 404);
      assert.match(e.message, /Ethereum: no code at this address/);
      assert.deepEqual(e.details?.states, { '1': 'nocode' });
      return true;
    });
  } finally {
    d.prepare('DELETE FROM contracts WHERE address IN (?, ?, ?)').run(Q, N, E);
  }
});

test('validation: a block number belongs to one chain', async () => {
  const sig = { compiler: '0.3.0' };
  assert.deepEqual(engine.validateQuery({ ...sig, block: 17_802_130 }), []);
  assert.deepEqual(engine.validateQuery({ ...sig, chains: [8453], block: 5 }), []);
  assert.match(engine.validateQuery({ ...sig, chains: [1, 8453], block: 17_802_130 }).join(), /block: a block number belongs to one chain/);
  assert.deepEqual(engine.validateQuery({ ...sig, chains: [1, 8453], block: 17_802_130, blocks: { '8453': 'latest' } }), []);
  assert.deepEqual(engine.queryBlocks({ ...sig, chains: [1, 8453], block: 17_802_130, blocks: { '8453': 'latest' } }), { '1': 17_802_130, '8453': 'latest' });
  assert.deepEqual(engine.queryBlocks({ ...sig, chains: [1, 8453] }), { '1': 'latest', '8453': 'latest' });
  assert.deepEqual(engine.queryBlocks({ ...sig, chains: [1, 8453], block: 'latest', blocks: { '1': 100 } }), { '1': 100, '8453': 'latest' });
  assert.match(engine.validateQuery({ ...sig, chains: [1, 8453, 10], block: 5, blocks: { '8453': 1 } }).join(), /belongs to one chain/);
  assert.match(engine.validateQuery({ ...sig, chains: [56] }).join(), /chains: unknown chain 56/);
  assert.match(engine.validateQuery({ ...sig, chains: [] }).join(), /pick at least one chain/);
  assert.match(engine.validateQuery({ ...sig, blocks: { '999': 1 } }).join(), /blocks: unknown chain 999/);
  assert.match(engine.validateQuery({ ...sig, blocks: { '1': -3 } }).join(), /blocks\.1: must be/);
  assert.match(engine.validateQuery({ ...sig, sameCodeChain: 56 }).join(), /sameCodeChain: unknown chain 56/);
  await assert.rejects(engine.runQuery({ ...sig, chains: [1, 8453], block: 1 }), (e: Error & { status?: number }) => e.status === 400);
});

test('canonical JSON sorts keys at every level and drops undefined', () => {
  assert.equal(engine.canonicalJson({ b: 1, a: [{ d: 1, c: undefined }, undefined], c: 'x' }), '{"a":[{"d":1},null],"b":1,"c":"x"}');
  assert.equal(engine.canonicalJson({ z: { y: 2, x: [3, { b: null, a: true }] } }), '{"z":{"x":[3,{"a":true,"b":null}],"y":2}}');
});

test('CSV export still reads results stored before multi-chain', () => {
  const legacy = {
    query: {},
    block: 5,
    generatedAt: 0,
    tookMs: 1,
    counts: { sourceMatches: 1, deployments: 1, withValue: 0, returned: 1 },
    totalUsd: 0,
    commitment: { id: 'x', listHash: 'abc' },
    coverage: { indexed: 1, verified: 1, byLanguage: {} },
    results: [{ rank: 1, address: A, name: 'Pool', match: 'direct', role: 'deployment', language: 'vyper', compilerVersion: '0.3.0', heldUsd: 0, tokenUsd: 0, totalUsd: 0, implementation: null, factory: null, securityContact: null, evidence: [] }],
  } as unknown as Parameters<typeof engine.toCsv>[0];
  const csv = engine.toCsv(legacy).split('\n');
  assert.equal(csv[0], 'rank,address,name,match,role,language,compiler,value_usd,held_usd,token_usd,implementation,factory,security_contact,evidence,chain');
  assert.equal(csv[1].split(',').slice(0, 3).join(','), `1,${A},Pool`);
  assert.equal(csv[1].split(',').at(-1), '1');
  assert.match(csv.at(-1)!, /^# list_hash abc block 5 generated_at 1970-01-01T00:00:00.000Z chains 1 blocks 1:5 partial unknown version 1$/);
});

test('prices are cached per chain, and "eth" still means the native coin', async () => {
  db.kvSet('price:8453:hist:123:native', { price: 2000, symbol: 'ETH' });
  db.kvSet('price:1:hist:123:native', { price: 1999, symbol: 'ETH' });
  db.kvSet(`price:8453:hist:123:${C}`, { price: 3, symbol: 'POOL', decimals: 18 });
  const base = await getPrices(8453, ['native', C], 123);
  assert.equal(base.get('native')?.price, 2000);
  assert.equal(base.get(C)?.price, 3);
  const eth = await getPrices(1, ['eth'], 123);
  assert.equal(eth.get('eth')?.price, 1999);
});

test('balance priorities compare across chains', () => {
  const thousand = String(10n ** 21n);
  assert.ok(priorityFromWei(thousand, 1 / 20_000) < priorityFromWei(thousand));
  assert.equal(priorityFromWei(thousand, 1), priorityFromWei(thousand));
});

test('one Etherscan key pool for every chain; one RPC pool per chain with per-project pacers', async () => {
  const { etherscan } = await import('../src/sources/etherscan.ts');
  const { rpc } = await import('../src/sources/rpc.ts');
  assert.equal(etherscan(), etherscan(1), 'facades are cached per chain');
  assert.equal(etherscan(8453).chainId, 8453);
  assert.equal(etherscan(8453).keys, etherscan(1).keys, 'chains share the key pool, so pacing is per key');
  assert.deepEqual(
    etherscan(10).keys.map((k) => k.label),
    ['pro', 'free#1'],
  );
  assert.throws(() => etherscan(56), /Unknown chain id 56/);
  assert.match(rpc(8453).endpoints[0].url, /^https:\/\/base-mainnet\.infura\.io\/v3\//);
  assert.match(rpc(137).endpoints[1].url, /^https:\/\/polygon-mainnet\.infura\.io\/v3\//);
  assert.match(rpc().endpoints[0].url, /^https:\/\/mainnet\.infura\.io\/v3\//);
  assert.equal(rpc(8453).endpoints[0].pacer, rpc(1).endpoints[0].pacer, 'one Infura project, one pacer across chains');
  assert.notEqual(rpc(8453).endpoints[0].pacer, rpc(8453).endpoints[1].pacer);
  assert.equal(rpc(42161), rpc(42161));
  assert.throws(() => rpc(56), /Unknown chain id 56/);
});

test('long-running jobs stop cleanly on an aborted signal', async () => {
  const { fetchQueued } = await import('../src/ingest/fetch.ts');
  const { discoverBlockscout, expandFactories } = await import('../src/ingest/discover.ts');
  const { ingestLanguage, queued } = await import('../src/ingest/pipeline.ts');
  const Q = `0x${'9'.repeat(40)}`;
  d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at, priority) VALUES (8453, ?, 'queued', 0, 5)").run(Q);
  d.prepare('UPDATE contracts SET is_factory = 1 WHERE chain_id = 8453 AND address = ?').run(C);
  try {
    const signal = AbortSignal.abort();
    const progress: unknown[] = [];
    assert.equal(await fetchQueued({ signal, onProgress: (...a) => progress.push(a) }), 0);
    assert.equal(db.getContract(8453, Q)?.status, 'queued', 'unfetched rows stay queued');
    assert.equal(queued(8453), 1);
    assert.equal(queued(), 1, 'all chains');
    assert.deepEqual(await discoverBlockscout(8453, 'vyper', { signal }), { pages: 0, added: 0, done: false, aborted: true });
    assert.equal(db.getCursor('blockscout:8453:vyper'), null, 'no cursor written');
    assert.deepEqual(await expandFactories({ chainId: 8453, signal }), { factories: 0, children: 0, aborted: true });
    const s = await ingestLanguage(8453, 'vyper', { signal });
    assert.equal(s.aborted, true);
    assert.equal(s.fetched, 0);
    assert.equal(s.chainId, 8453);
    assert.deepEqual(progress, []);
  } finally {
    d.prepare('DELETE FROM contracts WHERE chain_id = 8453 AND address = ?').run(Q);
    d.prepare('UPDATE contracts SET is_factory = 0 WHERE chain_id = 8453 AND address = ?').run(C);
  }
});
