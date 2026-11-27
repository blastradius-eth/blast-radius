import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv } from './helpers.ts';

// The core around Sourcify: a source taken from Sourcify on a chain Etherscan cannot be asked about is marked so (fetch
// --retry-errors asks Etherscan again), discoverSourcifyNewest returns the addresses it queued and why it stopped, the
// ingest job lists through Sourcify, the back-off is shared with every process on the database, GET /api/chains says
// where Sourcify lists, and the CLI hints name it. Network mocked: fetch (sourcify.dev), rpc and Etherscan.
const SF_ENV = {
  BLAST_SOURCIFY: '',
  BLAST_SOURCIFY_FALLBACK: '',
  BLAST_SOURCIFY_URL: '',
  BLAST_SOURCIFY_CONTACT: '',
  BLAST_SOURCIFY_USER_AGENT: 'evm-code-research/0.1',
  BLAST_SOURCIFY_RPS: '1000',
  BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY: '',
  BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY: '',
};
const env = prepareEnv({ features: 'none', env: SF_ENV });
after(env.cleanup);
const { d, db } = await bootTest(env);
const sf = await import('../src/sources/sourcify.ts');
const ing = await import('../src/ingest/sourcify.ts');
const { fetchQueued, requeueErrors } = await import('../src/ingest/fetch.ts');
const { ingestLanguage, queueByHandHint } = await import('../src/ingest/pipeline.ts');
const { EtherscanError, etherscan } = await import('../src/sources/etherscan.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { logSink } = await import('../src/util/log.ts');
const jobs = await import('../src/core/jobs.ts');
const { chainsInfo } = await import('../src/server/routes-core.ts');

const A = (prefix: string, i: number) => `0x${prefix}${String(i).padStart(40 - prefix.length, '0')}`;
const CODE = '0x6080604052348015600f57600080fd5b50';
const UNVERIFIED = { verified: false, name: '', compiler: '', optimization: null, runs: null, evmVersion: '', license: '', proxy: '0', implementation: '', sourceCode: '', abi: '', similarMatch: '' };
const POOL = {
  compilation: {
    language: 'Vyper',
    compiler: 'vyper',
    compilerVersion: '0.3.10+commit.91361694',
    compilerSettings: { evmVersion: 'shanghai' },
    name: 'Pool',
    fullyQualifiedName: 'contracts/Pool.vy:Pool',
  },
  sources: { 'contracts/Pool.vy': { content: '# @version 0.3.10\n@external\ndef f():\n    pass\n' } },
  deployment: { transactionHash: null, blockNumber: null, transactionIndex: null, deployer: null },
  proxyResolution: { isProxy: false, proxyType: null, implementations: [] },
};

for (const chain of [137, 8453]) rpc(chain).batch = async (reqs) => reqs.map((r) => (r.method === 'eth_getCode' ? { result: CODE } : { result: `0x${'0'.repeat(64)}` }));
let etherscanOn137: 'unavailable' | 'unverified' = 'unavailable';
etherscan(137).getSourceCode = async () => {
  if (etherscanOn137 === 'unavailable') throw new EtherscanError("etherscan: no configured key's plan covers Polygon PoS (137)", true, true);
  return UNVERIFIED as never;
};
etherscan(8453).getSourceCode = async () => UNVERIFIED as never;

const verified = new Map<string, typeof POOL>();
let listing: { chainId: number; ids: number[] } = { chainId: 8453, ids: [] };
const sfCalls: { url: URL; at: number }[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  if (u.host !== 'sourcify.dev') throw new Error(`unexpected fetch ${u.host}`);
  sfCalls.push({ url: u, at: Date.now() });
  let m = u.pathname.match(/^\/server\/v2\/contract\/(\d+)\/(0x[0-9a-f]{40})$/);
  if (m) {
    const e = verified.get(`${m[1]}:${m[2]}`);
    if (!e) return json(404, { match: null, creationMatch: null, runtimeMatch: null, chainId: m[1], address: m[2] });
    const out: Record<string, unknown> = { matchId: '9', match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: '2026-11-26T08:00:00Z', chainId: m[1], address: m[2] };
    for (const f of (u.searchParams.get('fields') ?? '').split(',').filter(Boolean)) if (f in e) out[f] = e[f as keyof typeof POOL];
    return json(200, out);
  }
  m = u.pathname.match(/^\/server\/v2\/contracts\/(\d+)$/);
  if (m) {
    const after = u.searchParams.get('afterMatchId');
    const ids = Number(m[1]) === listing.chainId ? [...listing.ids].sort((a, b) => b - a) : [];
    const page = ids.filter((id) => after === null || id < Number(after)).slice(0, 200);
    return json(200, {
      results: page.map((id) => ({ matchId: String(id), match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'match', verifiedAt: '2026-11-26T08:25:00Z', chainId: m![1], address: A('d0', id) })),
    });
  }
  throw new Error(`unexpected Sourcify path ${u.pathname}`);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const row = (chain: number, a: string) => d.prepare('SELECT * FROM contracts WHERE chain_id = ? AND address = ?').get(chain, a) as Record<string, any>;
const queue = (chain: number, a: string) => d.prepare("INSERT OR REPLACE INTO contracts(chain_id, address, status, discovered_at, priority) VALUES (?, ?, 'queued', 0, 0)").run(chain, a);

beforeEach(() => {
  d.exec("DELETE FROM contracts; DELETE FROM files; DELETE FROM features; DELETE FROM sourcify_contracts; DELETE FROM cursors; DELETE FROM kv WHERE k >= 'sourcify:' AND k < 'sourcify;'");
  Object.assign(process.env, SF_ENV);
  sf.resetSourcifyState();
  Object.assign(sf.sourcifyTuning, { maxRps: 1000, backoffBaseMs: 5, backoffMaxMs: 50 });
  verified.clear();
  sfCalls.length = 0;
  listing = { chainId: 8453, ids: [] };
  etherscanOn137 = 'unavailable';
});

test("a chain Etherscan cannot be asked about: a source from Sourcify is marked 'etherscan-error' (not \"Etherscan has none\"), and fetch --retry-errors asks Etherscan again", async () => {
  const P = A('aa', 1);
  queue(137, P);
  verified.set(`137:${P}`, POOL);
  const lines: string[] = [];
  await logSink.run(
    (l) => lines.push(l),
    () => fetchQueued({ chainId: 137 }),
  );
  const r = row(137, P);
  assert.deepEqual([r.status, r.source_origin, r.source_check], ['fetched', 'sourcify', 'etherscan-error'], 'Etherscan was never asked: the row says so');
  assert.ok(
    lines.some((l) => /came from Sourcify because Etherscan could not be asked on their chain/.test(l)),
    lines.join('\n'),
  );
  assert.ok(!lines.some((l) => /came from Sourcify \(Etherscan had none\)/.test(l)), 'never worded as "Etherscan had none"');
  // A key whose plan covers the chain now: --retry-errors queues it again and Etherscan is asked.
  assert.equal(requeueErrors(137), 1);
  assert.equal(row(137, P).status, 'queued');
  etherscanOn137 = 'unverified';
  await fetchQueued({ chainId: 137 });
  assert.deepEqual([row(137, P).source_origin, row(137, P).source_check], ['sourcify', null], 'Etherscan answered "not verified": Sourcify served it, nothing left to check');
});

test('discoverSourcifyNewest returns the addresses it queued and, when the daily listing budget stops it, why; once spent it refuses before any page', async () => {
  process.env.BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY = '2';
  listing = { chainId: 8453, ids: Array.from({ length: 1000 }, (_, i) => i + 1) };
  const r = await ing.discoverSourcifyNewest(8453, null, { maxPages: 5 });
  assert.equal(r.pages, 2);
  assert.equal(r.added, 400);
  assert.equal(r.addresses.length, 400, 'the addresses it queued, for a watcher to alert on');
  assert.equal(r.addresses[0], A('d0', 1000), 'newest first');
  assert.match(r.stopped ?? '', /daily budget of Sourcify listing pages is used up/);
  assert.equal(r.caughtUp, true, 'a first walk counts what it walked as covered (older ones are backfill\'s)');
  assert.ok(sf.sourcifyListBlocked('newest'), 'a scheduled caller can skip the walk without a throw');
  await assert.rejects(ing.discoverSourcifyNewest(8453, null, { maxPages: 1 }), (e: unknown) => e instanceof sf.SourcifyError && e.kind === 'cap');
  const again = await ing.discoverSourcify(8453, { pages: 1 }).catch((e) => e);
  assert.ok(again instanceof sf.SourcifyError, 'discoverSourcify keeps its own result shape and errors');
});

test("the ingest job lists through Sourcify where asked (every language, pages of 200), then fetches what it queued", async () => {
  listing = { chainId: 8453, ids: [1, 2, 3] };
  const schema = jobs.jobTypesInfo().find((t) => t.type === 'ingest')!.paramsSchema as { required: string[]; properties: Record<string, unknown> };
  assert.deepEqual(schema.required, ['chainId'], 'language is required with Blockscout only');
  assert.ok(schema.properties.source);
  // Invalid params are refused before anything is queued.
  const errs = (params: Record<string, unknown>) => {
    try {
      jobs.submitJob('ingest', params);
      return 'queued';
    } catch (e) {
      return (e as Error).message;
    }
  };
  assert.match(errs({ chainId: 8453, source: 'elsewhere' }), /source must be "blockscout" or "sourcify"/);
  assert.match(errs({ chainId: 8453, source: 'sourcify', pages: 51 }), /pages must be a whole number from 1 to 50 with source "sourcify"/);
  assert.match(errs({ chainId: 8453 }), /language must be "vyper" or "solidity"/, 'Blockscout lists one language: still required there');
  const s = await ingestLanguage(8453, 'vyper', { source: 'sourcify', pages: 1, rounds: 1 });
  assert.deepEqual([s.source, s.language, s.discovered, s.pages], ['sourcify', 'any', 3, 1]);
  assert.equal(s.fetched, 3);
  assert.deepEqual(
    (d.prepare("SELECT status FROM contracts WHERE chain_id = 8453 AND discovered_via = 'sourcify' ORDER BY address").all() as { status: string }[]).map((x) => x.status),
    ['unverified', 'unverified', 'unverified'],
  );
});

test('the back-off is shared through the database: a hold or an open breaker another process recorded holds this one too', async () => {
  const P = A('bb', 1);
  verified.set(`8453:${P}`, POOL);
  db.kvSet('sourcify:pause', { holdUntil: Date.now() + 700 });
  const t0 = Date.now();
  await sf.sourcifyContract(8453, P, ['compilation'], { priority: 'interactive' });
  assert.ok(sfCalls[0].at - t0 >= 600, `waited out the other process's hold (${sfCalls[0].at - t0} ms)`);
  sfCalls.length = 0;
  db.kvSet('sourcify:pause', { breakerUntil: Date.now() + 60_000, reason: 'Sourcify answered HTTP 429 (too many requests) (5 failures in a row): Sourcify calls are paused for 60 s', kind: 'rate' });
  assert.match(sf.sourcifyBlocked('background') ?? '', /Sourcify calls are paused/);
  assert.equal(sf.sourcifyStatus().breaker.open, true, 'the status shows it too');
  await assert.rejects(sf.sourcifyContract(8453, A('bb', 2), ['compilation'], { priority: 'interactive' }), (e: unknown) => e instanceof sf.SourcifyError && e.kind === 'rate');
  assert.equal(sfCalls.length, 0, 'no request while the shared breaker is open');
  // This process's own failures are shared the same way.
  sf.resetSourcifyState();
  assert.equal(db.kvGet('sourcify:pause'), null, 'reset clears it');
});

test("GET /api/chains says where Sourcify lists (keyless, every language) and why it would not right now; hints name it", async () => {
  listing = { chainId: 8453, ids: [5, 6] };
  await ing.discoverSourcify(8453, { pages: 1 });
  const base = chainsInfo().find((c) => c.id === 8453)!;
  assert.deepEqual(
    { supported: base.sourcify.supported, enabled: base.sourcify.enabled, blocked: base.sourcify.blocked, newestMark: base.sourcify.newestMark },
    { supported: true, enabled: true, blocked: null, newestMark: '6' },
  );
  assert.match(queueByHandHint(8453), /^list it keylessly with: discover sourcify --chain base .*or queue known addresses with: discover addresses --chain base <file>$/);
  process.env.BLAST_SOURCIFY = 'off';
  assert.equal(chainsInfo().find((c) => c.id === 8453)!.sourcify.enabled, false);
  assert.equal(queueByHandHint(8453), 'queue known addresses with: discover addresses --chain base <file>', 'no Sourcify suggestion while it is turned off');
});
