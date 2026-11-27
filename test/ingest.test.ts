import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv } from './helpers.ts';

// Ingest: queue claims (no row fetched twice by concurrent fetchers), chains Etherscan cannot serve, error rows,
// factory claims and rescans, incremental discovery, and discovery failures. Network mocked throughout.
const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const { db, d } = await bootTest(env);

const { fetchQueued, releaseStaleClaims, CLAIM_LEASE_SEC } = await import('../src/ingest/fetch.ts');
const { expandFactories, rescanFactory, discoverNewest, discoverBlockscout, newestCursor } = await import('../src/ingest/discover.ts');
const { ingestLanguage } = await import('../src/ingest/pipeline.ts');
const { EtherscanError, etherscan } = await import('../src/sources/etherscan.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const jobs = await import('../src/core/jobs.ts');

const now = () => Math.floor(Date.now() / 1000);
const addr = (prefix: string, i: number) => `0x${prefix}${String(i).padStart(40 - prefix.length, '0')}`;
const queue = (chain: number, a: string) => d.prepare("INSERT OR REPLACE INTO contracts(chain_id, address, status, discovered_at, priority) VALUES (?, ?, 'queued', 0, 0)").run(chain, a);
const status = (chain: number, a: string) => (d.prepare('SELECT status, error FROM contracts WHERE chain_id = ? AND address = ?').get(chain, a) as { status: string; error: string | null }) ?? null;
const tick = () => new Promise((r) => setTimeout(r, 1));

// RPC: plain (non-proxy) code for everyone; a head block. Etherscan: verified Vyper source, counted per address.
const calls = new Map<string, number>();
for (const chain of [1, 137]) {
  rpc(chain).batch = async (reqs) => reqs.map((r) => (r.method === 'eth_getCode' ? { result: '0x6080604052' } : { error: { code: -1, message: 'not mocked' } }));
  rpc(chain).blockNumber = async () => 5_000_000;
}
let sourceFor: (chain: number, address: string) => Promise<unknown> = async () => ({
  verified: true,
  name: 'Pool',
  compiler: 'vyper:0.3.0',
  optimization: null,
  runs: null,
  evmVersion: '',
  license: '',
  proxy: '0',
  implementation: '',
  sourceCode: '@external\ndef f(): pass\n',
  abi: '',
  similarMatch: '',
});
for (const chain of [1, 137])
  etherscan(chain).getSourceCode = async (address: string) => {
    calls.set(`${chain}:${address}`, (calls.get(`${chain}:${address}`) ?? 0) + 1);
    await tick();
    return (await sourceFor(chain, address)) as never;
  };

beforeEach(() => {
  d.exec('DELETE FROM contracts; DELETE FROM factory_scans; DELETE FROM deployments; DELETE FROM cursors');
  calls.clear();
});

test('two fetchers working at once never fetch (or pay for) the same queued row', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => addr('aa', i));
  for (const a of rows) queue(1, a);
  const [n1, n2] = await Promise.all([fetchQueued({ chainId: 1, batch: 5, concurrency: 3 }), fetchQueued({ batch: 7, concurrency: 2 })]);
  assert.equal(n1 + n2, 40);
  assert.ok(n1 > 0 && n2 > 0, `both worked (${n1} + ${n2})`);
  assert.equal(calls.size, 40);
  assert.deepEqual([...new Set(calls.values())], [1], 'every address fetched exactly once');
  assert.ok(rows.every((a) => status(1, a).status === 'fetched'));
});

test('claims: an aborted fetch gives its rows back; a claim left by a dead fetcher expires', async () => {
  for (let i = 0; i < 10; i++) queue(1, addr('ab', i));
  const ctl = new AbortController();
  sourceFor = async (chain, address) => {
    if (address === addr('ab', 2)) ctl.abort();
    return {
      verified: true,
      name: 'Pool',
      compiler: 'vyper:0.3.0',
      optimization: null,
      runs: null,
      evmVersion: '',
      license: '',
      proxy: '0',
      implementation: '',
      sourceCode: '@external\ndef f(): pass\n',
      abi: '',
      similarMatch: '',
    };
  };
  const n = await fetchQueued({ chainId: 1, concurrency: 1, signal: ctl.signal });
  assert.ok(n < 10);
  assert.equal((d.prepare("SELECT COUNT(*) n FROM contracts WHERE status = 'fetching'").get() as { n: number }).n, 0, 'nothing left claimed');
  assert.equal((d.prepare("SELECT COUNT(*) n FROM contracts WHERE status = 'queued'").get() as { n: number }).n, 10 - n);

  d.prepare("UPDATE contracts SET status = 'fetching', claimed_at = ? WHERE address = ?").run(now() - CLAIM_LEASE_SEC - 5, addr('ab', 9));
  d.prepare("UPDATE contracts SET status = 'fetching', claimed_at = ? WHERE address = ?").run(now(), addr('ab', 8));
  assert.equal(releaseStaleClaims(), 1);
  assert.equal(status(1, addr('ab', 9)).status, 'queued', 'the dead fetcher\'s claim expired');
  assert.equal(status(1, addr('ab', 8)).status, 'fetching', 'a live fetcher\'s claim is left alone');
});

test('a chain no Etherscan key can serve is skipped with its rows left queued, not marked error; other chains go on', async () => {
  for (let i = 0; i < 5; i++) queue(137, addr('cc', i));
  for (let i = 0; i < 3; i++) queue(1, addr('cd', i));
  sourceFor = async (chain) => {
    if (chain === 137) throw new EtherscanError("etherscan: no configured key's plan covers Polygon PoS (137)", true, true);
    return { verified: false, name: '', compiler: '', optimization: null, runs: null, evmVersion: '', license: '', proxy: '0', implementation: '', sourceCode: '', abi: '', similarMatch: '' };
  };
  const n = await fetchQueued({});
  assert.equal(n, 3);
  for (let i = 0; i < 5; i++) assert.equal(status(137, addr('cc', i)).status, 'queued');
  for (let i = 0; i < 3; i++) assert.equal(status(1, addr('cd', i)).status, 'unverified');
});

test('a failed fetch stores the message (no stack, no local paths); fetch --retry-errors queues error rows again', async () => {
  queue(1, addr('dd', 1));
  sourceFor = async () => {
    throw new Error('etherscan contract.getsourcecode on chain 1 failed: HTTP 503');
  };
  await fetchQueued({ chainId: 1 });
  const s = status(1, addr('dd', 1));
  assert.equal(s.status, 'error');
  assert.equal(s.error, 'etherscan contract.getsourcecode on chain 1 failed: HTTP 503');
  assert.equal(await fetchQueued({ chainId: 1 }), 0, 'error rows are not retried by themselves');
  sourceFor = async () => ({ verified: false, name: '', compiler: '', optimization: null, runs: null, evmVersion: '', license: '', proxy: '0', implementation: '', sourceCode: '', abi: '', similarMatch: '' });
  assert.equal(await fetchQueued({ chainId: 1, retryErrors: true }), 1);
  assert.equal(status(1, addr('dd', 1)).status, 'unverified');
});

/* ------------------------------------------------------------------ factories */

const scans: { factory: string; from: number; to: number | undefined }[] = [];
let childrenOf: (factory: string) => { address: string; block: number }[] = () => [];
etherscan(1).createdContracts = async (factory: string, opts: { fromBlock?: number; toBlock?: number } = {}) => {
  scans.push({ factory, from: opts.fromBlock ?? 0, to: opts.toBlock });
  await tick();
  return childrenOf(factory).filter((c) => c.block >= (opts.fromBlock ?? 0) && c.block <= (opts.toBlock ?? Infinity));
};
const factory = (a: string) => d.prepare("INSERT OR REPLACE INTO contracts(chain_id, address, status, discovered_at, priority, is_factory, verified) VALUES (1, ?, 'fetched', 0, 5, 1, 1)").run(a);

test('two factory expanders at once scan each factory once, and record the head block they covered', async () => {
  scans.length = 0;
  const fs = [addr('f0', 1), addr('f0', 2), addr('f0', 3)];
  for (const f of fs) factory(f);
  childrenOf = (f) => [{ address: `0x${f.slice(4, 42)}01`, block: 100 }];
  await Promise.all([expandFactories({ chainId: 1 }), expandFactories({})]);
  assert.deepEqual(scans.map((s) => s.factory).sort(), fs, 'one scan per factory');
  const rows = d.prepare('SELECT address, to_block, children, claimed_at FROM factory_scans ORDER BY address').all() as { to_block: number; children: number; claimed_at: number | null }[];
  assert.deepEqual(
    rows.map((r) => [r.to_block, r.children, r.claimed_at]),
    [
      [5_000_000, 1, null],
      [5_000_000, 1, null],
      [5_000_000, 1, null],
    ],
  );
});

test('rescans continue from the last scanned block (new children only), so watchers need no core-table writes', async () => {
  scans.length = 0;
  const f = addr('fa', 1);
  factory(f);
  const kids = [{ address: addr('c1', 1), block: 100 }];
  childrenOf = () => kids;
  await expandFactories({ chainId: 1 });
  assert.deepEqual(await expandFactories({ chainId: 1 }), { factories: 0, children: 0, aborted: false }, 'a plain expand skips scanned factories');
  kids.push({ address: addr('c1', 2), block: 4_999_500 });
  rpc(1).blockNumber = async () => 5_100_000;
  const fresh = await rescanFactory(1, f);
  assert.deepEqual(fresh, [addr('c1', 2)]);
  assert.deepEqual(scans.at(-1), { factory: f, from: 5_000_000 - 1_000, to: 5_100_000 });
  const s = d.prepare('SELECT to_block, children FROM factory_scans WHERE address = ?').get(f) as { to_block: number; children: number };
  assert.deepEqual([s.to_block, s.children], [5_100_000, 2]);
  assert.equal((d.prepare("SELECT COUNT(*) n FROM contracts WHERE discovered_via LIKE '%factory-child%'").get() as { n: number }).n, 2, 'children queued');
  // expandFactories({ rescan: true }) does the same for every scanned factory
  rpc(1).blockNumber = async () => 5_200_000;
  const r = await expandFactories({ chainId: 1, rescan: true });
  assert.equal(r.factories, 1);
  assert.deepEqual(scans.at(-1), { factory: f, from: 5_100_000 - 1_000, to: 5_200_000 });
  rpc(1).blockNumber = async () => 5_000_000;
});

test('a failed factory scan gives its claim back (the factory stays unscanned, retried next time)', async () => {
  const f = addr('fb', 1);
  factory(f);
  const real = etherscan(1).createdContracts;
  etherscan(1).createdContracts = async () => {
    throw new Error('etherscan account.txlistinternal on chain 1 failed: HTTP 503');
  };
  try {
    await expandFactories({ chainId: 1 });
  } finally {
    etherscan(1).createdContracts = real;
  }
  assert.equal(d.prepare('SELECT 1 FROM factory_scans WHERE address = ?').get(f), undefined);
  childrenOf = () => [];
  assert.equal((await expandFactories({ chainId: 1 })).factories, 1);
});

/* ------------------------------------------------------------------ discovery */

type Item = { hash: string; at: string };
let pages: Record<string, { items: Item[]; next: number | null }> = {};
let blockscoutMode: 'pages' | 'challenge' = 'pages';
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL) => {
  const u = new URL(String(url));
  if (!u.host.endsWith('blockscout.com')) throw new Error(`unexpected fetch ${u}`);
  if (blockscoutMode === 'challenge') return new Response('<html>Just a moment... cloudflare</html>', { status: 403 });
  const p = pages[u.searchParams.get('smart_contract_id') ?? ''];
  const body = {
    items: p.items.map((x) => ({ address: { hash: x.hash, name: 'X' }, compiler_version: 'v0.3.10', language: 'vyper', coin_balance: '0', verified_at: x.at })),
    next_page_params: p.next === null ? null : { filter: 'vyper', smart_contract_id: p.next },
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});
const at = (h: number) => `2026-11-25T${String(h).padStart(2, '0')}:00:00.000000Z`;
const known = (a: string) => d.prepare("INSERT OR REPLACE INTO contracts(chain_id, address, status, discovered_at) VALUES (1, ?, 'fetched', 0)").run(a);

test('discoverNewest: only what was verified since the last run, on its own cursor (a finished full listing stays finished)', async () => {
  blockscoutMode = 'pages';
  db.setCursor('blockscout:1:vyper', JSON.stringify('done'));
  const A = (i: number) => addr('ee', i);
  for (const i of [4, 5, 6]) known(A(i));
  pages = {
    '': { items: [A(1), A(2), A(3)].map((hash, i) => ({ hash, at: at(10 - i) })), next: 100 },
    '100': { items: [A(4), A(5)].map((hash, i) => ({ hash, at: at(7 - i) })), next: 50 },
    '50': { items: [{ hash: A(6), at: at(5) }], next: null },
  };
  const first = await discoverNewest(1, 'vyper', { stopAfterKnown: 2 });
  assert.deepEqual(first, { pages: 2, added: 3, caughtUp: true, aborted: false, addresses: [A(1), A(2), A(3)] }, 'stopped after 2 known in a row');
  assert.deepEqual(JSON.parse(db.getCursor(newestCursor(1, 'vyper'))!), { mark: at(10) });
  assert.equal(db.getCursor('blockscout:1:vyper'), '"done"', 'the full listing cursor is untouched');
  assert.deepEqual(await discoverBlockscout(1, 'vyper'), { pages: 0, added: 0, done: true, aborted: false });

  pages[''] = { items: [{ hash: A(0), at: at(11) }, ...pages[''].items], next: 100 };
  assert.deepEqual(await discoverNewest(1, 'vyper'), { pages: 1, added: 1, caughtUp: true, aborted: false, addresses: [A(0)] }, 'stops at the mark');

  // Cut short by maxPages: resumes where it stopped and only then moves the mark.
  pages = {
    '': { items: [A(21), A(22)].map((hash, i) => ({ hash, at: at(14 - i) })), next: 100 },
    '100': { items: [{ hash: A(23), at: at(12) }, { hash: A(0), at: at(11) }], next: 50 },
    '50': { items: [], next: null },
  };
  assert.deepEqual(await discoverNewest(1, 'vyper', { maxPages: 1 }), { pages: 1, added: 2, caughtUp: false, aborted: false, addresses: [A(21), A(22)] });
  assert.equal(JSON.parse(db.getCursor(newestCursor(1, 'vyper'))!).mark, at(11), 'mark unchanged until caught up');
  assert.deepEqual(await discoverNewest(1, 'vyper'), { pages: 1, added: 1, caughtUp: true, aborted: false, addresses: [A(23)] });
  assert.deepEqual(JSON.parse(db.getCursor(newestCursor(1, 'vyper'))!), { mark: at(14) });

  // A first walk (no mark yet) cut short keeps its count of known addresses in a row: one page per run catches up.
  db.setCursor(newestCursor(1, 'vyper'), 'null');
  pages = {
    '': { items: [A(31), A(4)].map((hash, i) => ({ hash, at: at(20 - i) })), next: 100 },
    '100': { items: [A(5), A(6)].map((hash, i) => ({ hash, at: at(18 - i) })), next: 50 },
    '50': { items: [{ hash: A(32), at: at(16) }], next: null },
  };
  assert.deepEqual(await discoverNewest(1, 'vyper', { maxPages: 1, stopAfterKnown: 3 }), { pages: 1, added: 1, caughtUp: false, aborted: false, addresses: [A(31)] });
  assert.equal(JSON.parse(db.getCursor(newestCursor(1, 'vyper'))!).resume.known, 1);
  assert.deepEqual(await discoverNewest(1, 'vyper', { maxPages: 1, stopAfterKnown: 3 }), { pages: 1, added: 0, caughtUp: true, aborted: false, addresses: [] }, '1 + 2 known in a row');
  assert.deepEqual(JSON.parse(db.getCursor(newestCursor(1, 'vyper'))!), { mark: at(20) });
});

test('ingest fails when discovery fails on a chain where it should work; continues where discovery is known to be blocked', async () => {
  blockscoutMode = 'challenge';
  await assert.rejects(ingestLanguage(1, 'vyper', { pages: 1 }), /discovery on Ethereum \(1\) failed: Blockscout for Ethereum .* bot challenge/);
  const base = await ingestLanguage(8453, 'vyper', { pages: 1 });
  assert.match(base.discoveryError ?? '', /bot challenge/);
  assert.equal(base.aborted, false);
});

test('core job params: a chainId that is not a chain id or name is a 400 at submit, never passed to SQL', () => {
  for (const [type, params] of [
    ['fetch', { chainId: true, limit: 1 }],
    ['ingest', { chainId: {}, language: 'vyper', pages: 1 }],
    ['expand-factories', { chainId: [], limit: 1 }],
    ['discover-newest', { chainId: { a: 1 }, language: 'vyper' }],
  ] as const)
    assert.throws(
      () => jobs.submitJob(type, params),
      (e: Error & { status?: number }) => e.status === 400 && /chainId must be a chain id or name/.test(e.message),
      type,
    );
  assert.throws(() => jobs.submitJob('fetch', { retryErrors: 'yes' }), /retryErrors must be true or false/);
  assert.throws(() => jobs.submitJob('expand-factories', { chainId: 1, rescan: 1 }), /rescan must be true or false/);
  assert.ok(jobs.jobTypesInfo().find((t) => t.type === 'fetch')?.paramsSchema, 'job types document their params');
});

/* ------------------------------------------------------------------ code reads and source fingerprints */

const plainCode = (chain: number) => async (reqs: { method: string; params: unknown[] }[]) =>
  reqs.map((r) => (r.method === 'eth_getCode' ? { result: '0x6080604052' } : { error: { code: -1, message: `not mocked on ${chain}` } }));

test('a verified contract whose code read failed is stored with its code unknown (not 0 bytes), and the next fetch reads its code', async () => {
  const P = addr('cf', 1);
  queue(1, P);
  sourceFor = async () => ({ verified: true, name: 'Pool', compiler: 'vyper:0.3.0', optimization: null, runs: null, evmVersion: '', license: '', proxy: '0', implementation: '', sourceCode: '@external\ndef f(): pass\n', abi: '', similarMatch: '' });
  // Infura answers this item with an error inside an otherwise fine batch.
  rpc(1).batch = async (reqs) => reqs.map((r) => (r.method === 'eth_getCode' ? { error: { code: -32005, message: 'rate limited' } } : { error: { code: -1, message: 'not mocked' } }));
  try {
    await fetchQueued({ chainId: 1 });
    const r = d.prepare('SELECT status, verified, code_hash, code_size FROM contracts WHERE address = ?').get(P) as Record<string, unknown>;
    assert.deepEqual({ ...r }, { status: 'fetched', verified: 1, code_hash: null, code_size: null }, 'verified, its code unknown: never "0 bytes"');
    rpc(1).batch = plainCode(1) as never;
    await fetchQueued({ chainId: 1 });
    const again = d.prepare('SELECT code_hash, code_size FROM contracts WHERE address = ?').get(P) as { code_hash: string | null; code_size: number | null };
    assert.equal(again.code_size, 5, 'read again: 5 bytes');
    assert.match(again.code_hash ?? '', /^[0-9a-f]{64}$/);
    assert.equal(calls.get(`1:${P}`), 1, 'Etherscan is not asked again');
  } finally {
    rpc(1).batch = plainCode(1) as never;
  }
});

test('source fingerprint: the same file from Etherscan (CRLF, explorer header) and from Sourcify (LF, another path) is "the same source" to query-by-example and the drawer', async () => {
  const E = addr('e7', 1);
  const S = addr('e7', 2);
  const O = addr('e7', 3);
  for (const a of [E, S, O]) queue(1, a);
  const text = '# @version 0.3.0\n@external\ndef f():   \n    pass\n';
  sourceFor = async (_chain, address) => ({
    verified: true,
    name: 'Pool',
    compiler: 'vyper:0.3.0',
    optimization: null,
    runs: null,
    evmVersion: '',
    license: '',
    proxy: '0',
    implementation: '',
    sourceCode:
      address === E
        ? `/**\n *Submitted for verification at Etherscan.io on 2021-05-01\n*/\n${text.replace(/\n/g, '\r\n')}`
        : address === S
          ? `{${JSON.stringify({ language: 'Vyper', sources: { '<unknown>': { content: text } }, settings: {} })}}`
          : '# @version 0.3.0\n@external\ndef g():\n    pass\n',
    abi: '',
    similarMatch: '',
  });
  // Different runtime code for each, so only the source can match them.
  let n = 0;
  rpc(1).batch = async (reqs) => reqs.map((r) => (r.method === 'eth_getCode' ? { result: `0x60806040${(++n).toString(16).padStart(2, '0')}` } : { error: { code: -1, message: 'not mocked' } }));
  try {
    await fetchQueued({ chainId: 1 });
  } finally {
    rpc(1).batch = plainCode(1) as never;
  }
  const fp = (a: string) => d.prepare('SELECT sources_hash, source_fingerprint FROM contracts WHERE address = ?').get(a) as { sources_hash: string; source_fingerprint: string };
  assert.notEqual(fp(E).sources_hash, fp(S).sources_hash, 'sources_hash stays byte-exact');
  assert.equal(fp(E).source_fingerprint, fp(S).source_fingerprint, 'one fingerprint');
  assert.notEqual(fp(O).source_fingerprint, fp(E).source_fingerprint);
  const { runQuery } = await import('../src/query/engine.ts');
  const res = await runQuery({ chains: [1], sameCodeAs: E, value: false });
  const twin = res.results.find((r) => r.address === S);
  assert.ok(twin, 'query-by-example finds the twin');
  assert.match(twin!.evidence[0], /^the same verified source as 0xe700…0001 \(up to line endings and file names\)$/);
  assert.ok(!res.results.some((r) => r.address === O));
  const { contractDetail } = await import('../src/server/routes-core.ts');
  assert.equal(contractDetail(1, E)!.sameSource, 1, 'the drawer counts it');
});
