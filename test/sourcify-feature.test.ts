// sourcify feature: the HTTP routes (auth, Sourcify off and on, cache-first lookups, the per-client budget), the
// verify-similar guardrails (off by default, admin only, confirm, the 75-byte check, 202/409/429, cooldown, daily cap),
// the CLI, the drawer's data and its escaping, and the row badge built from stored data only.
// No network: the core client's calls are replaced through the feature's `io` (src/features/sourcify/client.ts), the
// way the shared clients are mocked, and globalThis.fetch fails the test if anything reaches it.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO, bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'sourcify', featuresDir, env: { BLAST_SOURCIFY_VERIFY: '' } });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const { startServer } = await import('../src/server/server.ts');
const registry = await import('../src/core/registry.ts');
const client = await import('../src/features/sourcify/client.ts');
const verify = await import('../src/features/sourcify/verify.ts');
const store = await import('../src/features/sourcify/store.ts');
const cli = await import('../src/features/sourcify/cli.ts');
const { runQuery } = await import('../src/query/engine.ts');
const { io, SourcifyError } = client;
// the browser module's pure markup helpers run under Node (web/ is plain browser JavaScript)
const webUrl = (p: string) => pathToFileURL(path.join(REPO, 'web', p)).href;
const lib: any = await import(webUrl('lib.js'));
const R: any = await import(webUrl('features/sourcify/render.js'));
lib.store.set('chains', [
  { id: 1, key: 'ethereum', name: 'Ethereum', short: 'ETH', explorer: 'https://etherscan.io' },
  { id: 8453, key: 'base', name: 'Base', short: 'BASE', explorer: 'https://basescan.org' },
]);

/* ------------------------------------------------------------------ fixtures */

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const MULTICALL = '0xca11bde05977b3631167028862be2a173976ca11';
const UNVERIFIED = A(0xbad);
const CLONE = A(0xc10e);
const IMPL = A(0x1111);
const NOT_INDEXED = A(0xfeed);
const UUID = '0d3c2b1a-1111-4222-8333-944455556666';
const NOW = Math.floor(Date.now() / 1000);

const SOURCIFY_MULTICALL = {
  matchId: '7',
  chainId: 1,
  address: MULTICALL,
  match: 'exact_match',
  creationMatch: 'exact_match',
  runtimeMatch: 'exact_match',
  verifiedAt: '2024-05-01T10:00:00Z',
  compilation: { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.12+commit.f00d7308', name: 'Multicall3', fullyQualifiedName: 'contracts/Multicall3.sol:Multicall3' },
  deployment: { transactionHash: `0x${'ab'.repeat(32)}`, blockNumber: 14353601, transactionIndex: 12, deployer: '0x05f32b3cc3888453ff71b01135b34ff8e41263f2' },
  proxyResolution: { isProxy: false, proxyType: null, implementations: [] },
};

for (const [address, name, version, verified] of [
  [MULTICALL, 'Multicall3', '0.8.12', 1],
  [UNVERIFIED, null, null, 0],
] as const)
  seedContract(d, { chain: 1, address, name: name ?? '', language: 'solidity', version: version ?? undefined, verified, status: verified ? 'fetched' : 'unverified', code: `0x${'cd'.repeat(32)}` });
d.prepare('UPDATE contracts SET code_size = 2000 WHERE chain_id = 1 AND address IN (?, ?)').run(MULTICALL, UNVERIFIED);
seedContract(d, { chain: 1, address: CLONE, name: '', verified: 0, status: 'clone', code: `0x${'ce'.repeat(32)}`, implementation: IMPL, proxyKind: 'eip1167' });
d.prepare('UPDATE contracts SET code_size = 45 WHERE chain_id = 1 AND address = ?').run(CLONE);

/* ------------------------------------------------------------------ the core client, replaced */

type Entry = { c: any | null; fetchedAt: number; fields: string[] };
const cache = new Map<string, Entry>();
/** What "Sourcify" holds: address -> contract (absent: 404). */
const sourcify = new Map<string, any>([[`1:${MULTICALL}`, SOURCIFY_MULTICALL]]);
const allChains = new Map<string, any[]>([
  [
    MULTICALL,
    [
      { chainId: '999', match: 'exact_match' },
      { chainId: '8453', match: 'exact_match' },
      { chainId: '1', match: 'exact_match' },
      { chainId: '5', match: 'match' },
    ],
  ],
]);
const calls = { contract: [] as { chainId: number; address: string; fields: string[]; opts: any }[], network: 0, allChains: 0, verifySimilar: 0, verification: 0, getCode: 0 };
const knobs = {
  enabled: true,
  contractError: null as unknown,
  verifySimilar: async (): Promise<{ verificationId: string }> => ({ verificationId: UUID }),
  jobs: [] as any[],
  code: '0x',
};
const real = { ...io };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: unknown) => {
  throw new Error(`unexpected network call in a test: ${String(u).slice(0, 80)}`);
}) as typeof fetch;

io.enabled = () => knobs.enabled;
io.supports = (id: number) => [1, 10, 137, 8453, 42161].includes(id);
io.repoUrl = (id: number, a: string) => `https://repo.sourcify.dev/${id}/${a}`;
io.cached = ((id: number, a: string) => {
  const e = cache.get(`${id}:${a}`);
  if (!e) return null;
  if (e.c === null) return 'not_found';
  return { ...e.c, fetchedAt: e.fetchedAt, fields: e.fields };
}) as typeof io.cached;
io.checkedAt = (id: number, a: string) => cache.get(`${id}:${a}`)?.fetchedAt ?? null;
io.contract = (async (id: number, a: string, fields: string[], opts: any) => {
  calls.contract.push({ chainId: id, address: a, fields, opts });
  if (knobs.contractError) throw knobs.contractError;
  const k = `${id}:${a}`;
  const e = cache.get(k);
  if (e && !opts?.refresh && (e.c === null || fields.every((f) => e.fields.includes(f)))) return e.c;
  calls.network++;
  const v = sourcify.get(k) ?? null;
  cache.set(k, { c: v ? { ...v } : null, fetchedAt: NOW, fields: v ? [...new Set([...(e?.fields ?? []), ...fields])] : [] });
  return v;
}) as typeof io.contract;
/** What the core's all-chains cache holds: address -> answer (the stand-in for io.allChains fills it, like the core). */
const allChainsCache = new Map<string, any[]>();
io.allChains = (async (a: string) => {
  calls.allChains++;
  if (knobs.contractError) throw knobs.contractError;
  const results = (allChains.get(a) ?? []).map((r) => ({ ...r, chainId: Number(r.chainId), address: a, creationMatch: r.match, runtimeMatch: r.match, verifiedAt: null, matchId: null }));
  allChainsCache.set(a, results);
  return results;
}) as typeof io.allChains;
io.cachedAllChains = (a: string) => allChainsCache.get(a) ?? null;
io.status = () => ({
  enabled: knobs.enabled,
  baseUrl: 'https://sourcify.dev/server',
  userAgent: 'blast-radius/test (+https://example.org)',
  contactSet: true,
  rps: 2,
  breaker: { open: false, until: null, reason: null },
  today: { lookups: calls.network, cap: 2000, listPages: 0, background: 0, backgroundCap: 1800, interactive: calls.network, interactiveCap: 200, listCap: 400, listBackfill: 0, listBackfillCap: 100 },
  lastError: null,
  problem: knobs.enabled ? null : 'Sourcify is turned off (BLAST_SOURCIFY=off)',
});
io.verifySimilar = (async () => {
  calls.verifySimilar++;
  return knobs.verifySimilar();
}) as typeof io.verifySimilar;
io.verification = (async () => {
  calls.verification++;
  return knobs.jobs.length > 1 ? knobs.jobs.shift() : knobs.jobs[0];
}) as typeof io.verification;
io.getCode = async () => {
  calls.getCode++;
  return knobs.code;
};

/** A SourcifyError as the core raises it (status null: nothing reached Sourcify; code: Sourcify's customCode). */
const sfError = (kind: ConstructorParameters<typeof SourcifyError>[0], message: string, status: number | null = null, retryAfterMs: number | null = null, code: string | null = null) =>
  new SourcifyError(kind, message, status, retryAfterMs, code);

verify.VERIFY.pollDelaysMs = [5, 5, 10];
verify.VERIFY.pollBudgetMs = 2000;

/* ------------------------------------------------------------------ servers */

const servers: http.Server[] = [];
after(async () => {
  verify.stopFollowing();
  Object.assign(io, real);
  globalThis.fetch = realFetch;
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: Parameters<typeof startServer>[0] & object = {}) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir: env.dir, ...opts });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}
type Res = { status: number; headers: http.IncomingHttpHeaders; json: any };
function call(port: number, method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(payload !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers };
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
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
    });
    r.on('error', reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

const port = await serve();
const READ = 'sourcify-read-token-0123456789abcdef';
const ADMIN = 'sourcify-admin-token-0123456789abcdef';
const locked = await serve({ apiToken: READ, adminToken: ADMIN });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

beforeEach(() => {
  knobs.enabled = true;
  knobs.contractError = null;
  knobs.verifySimilar = async () => ({ verificationId: UUID });
  knobs.jobs = [];
  knobs.code = '0x';
  process.env.BLAST_SOURCIFY_VERIFY = '';
});

const waitFor = async (fn: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/* ------------------------------------------------------------------ the feature registers through the contract */

test('the feature loads alone and registers its routes, commands, enricher, service and migration 190', () => {
  assert.ok(loaded.some((f: { name: string; ok: boolean }) => f.name === 'sourcify' && f.ok));
  const mine = registry.routes().filter((r) => registry.ownerOf(r) === 'feature:sourcify');
  assert.deepEqual(mine.map((r) => r.method).sort(), ['GET', 'GET', 'GET', 'GET', 'POST']);
  assert.ok(mine.every((r) => r.describe && r.summary));
  assert.deepEqual(
    registry
      .commands()
      .filter((c) => c.name.startsWith('sourcify '))
      .map((c) => c.name)
      .sort(),
    ['sourcify chains', 'sourcify lookup', 'sourcify status', 'sourcify verify-similar'],
  );
  assert.ok(registry.resultEnrichers().some((e) => e.id === 'sourcify'));
  assert.ok(registry.services().some((s) => s.id === 'sourcify:verify-jobs'));
  assert.ok(d.prepare("SELECT 1 FROM schema_migrations WHERE id = '190-sourcify-verifications'").get());
  assert.equal(registry.jobs().filter((j) => registry.ownerOf(j) === 'feature:sourcify').length, 0, 'verify-similar is never a job');
  assert.equal(registry.schedules().filter((s) => registry.ownerOf(s) === 'feature:sourcify').length, 0, 'and never scheduled');
});

/* ------------------------------------------------------------------ lookups */

test('GET /api/sourcify/<chain>/<address>: a verified contract with its meaning, compiler, deployment, proxy, links; asked once', async () => {
  cache.clear();
  const before = calls.network;
  const r = await call(port, 'GET', `/api/sourcify/1/${MULTICALL.toUpperCase().replace('0X', '0x')}`);
  assert.equal(r.status, 200);
  const j = r.json;
  assert.equal(j.state, 'verified');
  assert.equal(j.match, 'exact_match');
  assert.match(j.meaning, /same sources and metadata as deployed/);
  assert.equal(j.compilation.compilerVersion, '0.8.12+commit.f00d7308');
  assert.equal(j.deployment.blockNumber, 14353601);
  assert.equal(j.proxyResolution.isProxy, false);
  assert.equal(j.repoUrl, `https://repo.sourcify.dev/1/${MULTICALL}`);
  assert.equal(j.links.block, 'https://etherscan.io/block/14353601');
  assert.equal(j.links.transaction, `https://etherscan.io/tx/0x${'ab'.repeat(32)}`);
  assert.equal(j.links.deployer, 'https://etherscan.io/address/0x05f32b3cc3888453ff71b01135b34ff8e41263f2');
  assert.deepEqual([j.compare.verification, j.compare.compiler, j.compare.language], ['both', 'agree', 'agree']);
  assert.equal(j.lookup.ran, true);
  assert.equal(j.verify.eligible, false, 'already verified: nothing to verify');
  assert.deepEqual(calls.contract.at(-1)!.fields, ['compilation', 'deployment', 'proxyResolution'], 'only the fields shown');
  assert.equal(calls.contract.at(-1)!.opts.priority, 'interactive');
  assert.equal(calls.network, before + 1);
  const again = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}`);
  assert.equal(again.json.lookup.ran, false, 'the second time it comes from the cache');
  assert.equal(calls.network, before + 1, 'a verified contract is never fetched twice');
});

test('a contract Sourcify does not have: not_verified (cached), the index-only note, and what verify-similar would do', async () => {
  cache.clear();
  const r = await call(port, 'GET', `/api/sourcify/1/${UNVERIFIED}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.state, 'not_verified');
  assert.equal(r.json.match, null);
  assert.match(r.json.meaning, /not verified on Sourcify/);
  assert.equal(r.json.compare.verification, 'neither');
  assert.deepEqual([r.json.verify.enabled, r.json.verify.eligible, r.json.verify.codeSize, r.json.verify.minBytes], [false, true, 2000, 75]);
  const n = calls.network;
  const again = await call(port, 'GET', `/api/sourcify/1/${UNVERIFIED}`);
  assert.equal(again.json.state, 'not_verified');
  assert.equal(calls.network, n, 'the 404 is cached');
  const clone = await call(port, 'GET', `/api/sourcify/1/${CLONE}`);
  assert.equal(clone.json.verify.eligible, false);
  assert.match(clone.json.verify.reason, /only 45 bytes long[\s\S]*EIP-1167 minimal proxy running the code of 0x0+1111: verify that contract instead/);
});

test('?cached=1 never asks Sourcify; unknown chains and fields are refused; refresh needs the admin token', async () => {
  cache.clear();
  const n = calls.contract.length;
  const r = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}?cached=1`);
  assert.equal(r.json.state, 'unknown');
  assert.equal(r.json.lookup.ran, false);
  assert.equal(calls.contract.length, n, 'no call at all');
  assert.equal((await call(port, 'GET', `/api/sourcify/56/${MULTICALL}`)).status, 400);
  const bad = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}?fields=all`);
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /never all, metadata or the standard JSON/);
  assert.equal((await call(port, 'GET', `/api/sourcify/1/${MULTICALL}?fields=metadata`)).status, 400);
  const abi = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}?fields=abi`);
  assert.equal(abi.status, 200);
  assert.deepEqual(calls.contract.at(-1)!.fields, ['abi']);
  assert.equal((await call(locked, 'GET', `/api/sourcify/1/${MULTICALL}?refresh=1`, { headers: bearer(READ) })).status, 403);
  const fresh = await call(locked, 'GET', `/api/sourcify/1/${MULTICALL}?refresh=1`, { headers: bearer(ADMIN) });
  assert.equal(fresh.status, 200);
  assert.equal(calls.contract.at(-1)!.opts.refresh, true);
});

test('Sourcify turned off, the daily cap and the breaker are states of a 200 answer, with what the cache holds', async () => {
  cache.clear();
  knobs.enabled = false;
  const off = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}`);
  assert.equal(off.status, 200);
  assert.equal(off.json.state, 'disabled');
  assert.equal(off.json.enabled, false);
  assert.equal(off.json.lookup.error.kind, 'disabled', 'the drawer can say why');
  const offAll = await call(port, 'GET', `/api/sourcify/all-chains/${MULTICALL}`);
  assert.equal(offAll.json.state, 'disabled');
  knobs.enabled = true;
  knobs.contractError = sfError('cap', 'the daily cap of 2000 Sourcify lookups is used up');
  const capped = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}`);
  assert.equal(capped.json.state, 'unknown');
  assert.equal(capped.json.lookup.error.kind, 'cap');
  assert.match(capped.json.lookup.error.message, /daily cap/);
  knobs.contractError = null;
  await call(port, 'GET', `/api/sourcify/1/${MULTICALL}`); // now cached
  knobs.enabled = false;
  const n = calls.network;
  const offCached = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}`);
  assert.deepEqual([offCached.json.state, offCached.json.lookup.error.kind], ['verified', 'disabled'], 'turned off: the cached answer shows, and why it was not asked again');
  assert.equal(offCached.json.proxyResolution.isProxy, false, 'the full cached answer, proxy resolution included');
  const cachedOnly = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}?cached=1`);
  assert.deepEqual([cachedOnly.json.state, cachedOnly.json.proxyResolution?.isProxy, cachedOnly.json.lookup.error], ['verified', false, null]);
  assert.equal(calls.network, n, 'no request for either');
  knobs.enabled = true;
  knobs.contractError = sfError('rate', 'paused after HTTP 429', null, 30_000);
  const paused = await call(port, 'GET', `/api/sourcify/1/${MULTICALL}?refresh=1`);
  assert.equal(paused.json.state, 'verified', 'the cached answer still shows');
  assert.equal(paused.json.lookup.error.kind, 'rate');
  assert.equal(paused.json.lookup.error.retryAfterMs, 30_000);
});

test('a reader looks up indexed contracts within a per-minute budget; an address the index lacks needs the admin token, for the cache too', async () => {
  cache.clear();
  const deny = await call(locked, 'GET', `/api/sourcify/1/${NOT_INDEXED}`, { headers: bearer(READ) });
  assert.equal(deny.status, 403);
  assert.match(deny.json.error, /not indexed/);
  assert.equal((await call(locked, 'GET', `/api/sourcify/1/${NOT_INDEXED}`, { headers: bearer(ADMIN) })).status, 200);
  // What the cache now holds about it is the admin's lookup: a reader learns nothing from it, ?cached=1 included.
  const cachedRead = await call(locked, 'GET', `/api/sourcify/1/${NOT_INDEXED}?cached=1`, { headers: bearer(READ) });
  assert.equal(cachedRead.status, 403);
  assert.doesNotMatch(JSON.stringify(cachedRead.json), /checkedAt|not_verified/);
  assert.equal((await call(locked, 'GET', `/api/sourcify/all-chains/${NOT_INDEXED}`, { headers: bearer(READ) })).status, 403);
  assert.equal((await call(locked, 'GET', `/api/sourcify/1/${MULTICALL}`)).status, 401, 'a token is needed at all');
  // 30 fresh lookups per minute for a cost-limited client, then the cache only
  const many = Array.from({ length: 31 }, (_, i) => A(0x50000 + i));
  for (const a of many) seedContract(d, { chain: 1, address: a, name: 'X', verified: 0, status: 'unverified' });
  const states: string[] = [];
  for (const a of many) {
    const r = await call(locked, 'GET', `/api/sourcify/1/${a}`, { headers: bearer(READ) });
    states.push(r.json.lookup.error?.kind ?? r.json.state);
  }
  assert.equal(states.filter((s) => s === 'not_verified').length, 30);
  assert.equal(states.at(-1), 'client_rate');
  const cached = await call(locked, 'GET', `/api/sourcify/1/${many[0]}`, { headers: bearer(READ) });
  assert.equal(cached.json.state, 'not_verified', 'a cached answer costs nothing');
  assert.equal(cached.json.lookup.error, null);
});

test('GET /api/sourcify/all-chains/<address>: the indexed chains first, then the rest by id', async () => {
  const r = await call(port, 'GET', `/api/sourcify/all-chains/${MULTICALL}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.count, 4);
  assert.deepEqual(
    r.json.results.map((x: { chainId: number; known: boolean }) => [x.chainId, x.known]),
    [
      [1, true],
      [8453, true],
      [5, false],
      [999, false],
    ],
  );
  assert.equal(r.json.results[1].name, 'Base');
  const none = await call(port, 'GET', `/api/sourcify/all-chains/${UNVERIFIED}`);
  assert.deepEqual([none.json.state, none.json.count], ['ok', 0]);
});

test('a 404 says when it was checked; a cached all-chains answer costs no budget, needs no admin token, and still shows while Sourcify is off', async () => {
  cache.clear();
  allChainsCache.clear();
  const nv = await call(port, 'GET', `/api/sourcify/1/${UNVERIFIED}`);
  assert.deepEqual([nv.json.state, nv.json.checkedAt, nv.json.lookup.ran], ['not_verified', NOW, true], 'when Sourcify answered 404');
  const again = await call(port, 'GET', `/api/sourcify/1/${UNVERIFIED}`);
  assert.deepEqual([again.json.lookup.ran, again.json.checkedAt], [false, NOW]);
  assert.match(cli.formatAnswer(again.json), /sourcify: {5}not verified \(checked \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)/);
  const { rowExtra } = await import('../src/features/sourcify/enrich.ts');
  assert.deepEqual(rowExtra(1, UNVERIFIED), { match: null, language: null, compiler: null, checkedAt: NOW, origin: null, check: null }, 'the row extra carries it too');

  // all-chains: the first answer is asked for, the cached one is free
  const n = calls.allChains;
  const first = await call(port, 'GET', `/api/sourcify/all-chains/${MULTICALL}`);
  assert.deepEqual([first.json.state, first.json.cached, first.json.count], ['ok', false, 4]);
  assert.equal(calls.allChains, n + 1);
  // a reader whose per-minute budget may already be spent: the cache answers for an indexed address; for one the
  // index does not hold, what the cache holds is the admin's lookup and stays the admin's
  await call(port, 'GET', `/api/sourcify/all-chains/${NOT_INDEXED}`);
  const indexed = await call(locked, 'GET', `/api/sourcify/all-chains/${MULTICALL}`, { headers: bearer(READ) });
  assert.deepEqual([indexed.status, indexed.json.state, indexed.json.cached, indexed.json.lookup.error], [200, 'ok', true, null]);
  assert.equal((await call(locked, 'GET', `/api/sourcify/all-chains/${NOT_INDEXED}`, { headers: bearer(READ) })).status, 403);
  assert.equal((await call(locked, 'GET', `/api/sourcify/all-chains/${NOT_INDEXED}`, { headers: bearer(ADMIN) })).json.cached, true);
  assert.equal(calls.allChains, n + 2, 'only the two first answers were asked for');

  // turned off: the cached list still shows, with the reason nothing new is asked
  knobs.enabled = false;
  const off = await call(port, 'GET', `/api/sourcify/all-chains/${MULTICALL}`);
  assert.deepEqual([off.json.state, off.json.cached, off.json.count, off.json.lookup.error.kind], ['ok', true, 4, 'disabled']);
  assert.match(String(R.chainsBody({ chainId: 1, address: MULTICALL }, off.json)), /verified on 3 other chains[\s\S]*from the cache: Sourcify lookups are turned off on this server/);
  const out: string[] = [];
  const write = cli.out.write;
  cli.out.write = (s: string) => void out.push(s);
  try {
    await registry.commands().find((c) => c.name === 'sourcify chains')!.run({ values: {}, positionals: [MULTICALL] } as never);
  } finally {
    cli.out.write = write;
  }
  assert.match(out.join(''), /verified on Sourcify on 4 chains[\s\S]*\(from the cache: Sourcify is turned off \(BLAST_SOURCIFY=off\)\)/);
  const none = await call(port, 'GET', `/api/sourcify/all-chains/${UNVERIFIED}`);
  assert.deepEqual([none.json.state, none.json.cached], ['disabled', false], 'nothing cached: turned off');
  assert.equal(calls.allChains, n + 2);
});

test('GET /api/sourcify/status: the client, the chains, verify-similar settings, a health check and the fair-use rules', async () => {
  const r = await call(port, 'GET', '/api/sourcify/status');
  assert.equal(r.status, 200);
  assert.equal(r.json.enabled, true);
  assert.equal(r.json.chains.length, 5);
  assert.ok(r.json.chains.every((c: { supported: boolean }) => c.supported));
  assert.deepEqual([r.json.verify.enabled, r.json.verify.minBytes, r.json.verify.dailyCap], [false, 75, 20]);
  assert.equal(r.json.check.status, 'ok');
  assert.match(r.json.fairUse.bulk, /Parquet export[\s\S]*BigQuery/);
  knobs.enabled = false;
  assert.equal((await call(port, 'GET', '/api/sourcify/status')).json.check.status, 'skip');
});

/* ------------------------------------------------------------------ verify-similar */

const post = (p: number, address: string, body: unknown = { confirm: true }, headers: Record<string, string> = {}) =>
  call(p, 'POST', `/api/sourcify/1/${address}/verify-similar`, { body, headers });

test('verify-similar is off unless BLAST_SOURCIFY_VERIFY=on, needs the admin token and an explicit confirm, and never asks Sourcify then', async () => {
  const n = calls.verifySimilar;
  const off = await post(port, UNVERIFIED);
  assert.equal(off.status, 403);
  assert.match(off.json.error, /BLAST_SOURCIFY_VERIFY=on/);
  assert.equal(off.json.code, 'verify_disabled');
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  const noConfirm = await post(port, UNVERIFIED, {});
  assert.equal(noConfirm.status, 400);
  assert.match(noConfirm.json.error, /public database[\s\S]*\{"confirm": true\}/);
  assert.equal((await post(port, UNVERIFIED, { confirm: 'yes' })).status, 400);
  const reader = await post(locked, UNVERIFIED, { confirm: true }, bearer(READ));
  assert.equal(reader.status, 403, 'a write route: the admin token');
  assert.equal((await post(port, UNVERIFIED, { confirm: true }, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).status, 403, 'never cross-site');
  assert.equal(calls.verifySimilar, n, 'nothing reached Sourcify');
});

test('verify-similar refuses code under 75 bytes before any Sourcify call, with Sourcify\'s reason (index or eth_getCode)', async () => {
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  cache.clear();
  const n = calls.verifySimilar;
  const clone = await post(port, CLONE);
  assert.equal(clone.status, 400);
  assert.equal(clone.json.code, 'bytecode_too_short_for_similarity');
  assert.match(clone.json.error, /is only 45 bytes long\. Similarity verification requires at least 75 bytes\. It is an EIP-1167 minimal proxy/);
  // not indexed: one eth_getCode tells the length (an EIP-1167 shell pointing at IMPL)
  knobs.code = `0x363d3d373d3d3d363d73${IMPL.slice(2)}5af43d82803e903d91602b57fd5bf3`;
  const g = calls.getCode;
  const shell = await post(port, NOT_INDEXED);
  assert.equal(shell.status, 400);
  assert.equal(calls.getCode, g + 1);
  assert.match(shell.json.error, new RegExp(`running the code of ${IMPL}: verify that contract instead`));
  knobs.code = '0x';
  const empty = await post(port, A(0xe0e0));
  assert.equal(empty.status, 400);
  assert.equal(empty.json.code, 'no_code');
  assert.equal(calls.verifySimilar, n);
  // The CLI's "asking Sourcify to verify … (this publishes …)" line is said only once the local checks passed: an
  // attempt refused here never claims it asked.
  let sent = 0;
  await assert.rejects(verify.submitSimilarity(1, CLONE, 'cli', { onSend: () => sent++ }), (e: Error & { code?: string }) => e.code === 'bytecode_too_short_for_similarity');
  assert.equal(sent, 0);
  const cliSrc = (await import('node:fs')).readFileSync(new URL('../src/features/sourcify/cli.ts', import.meta.url), 'utf8');
  assert.match(cliSrc, /onSend: \(\) => log\.info\(`sourcify: asking Sourcify to verify/);
  assert.equal(cliSrc.match(/asking Sourcify to verify/g)?.length, 1, 'not before submitSimilarity');
});

test('verify-similar 202: the job is followed with backoff until Sourcify verifies it, then the cache is refreshed', async () => {
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  cache.clear();
  const target = A(0x7a7a);
  seedContract(d, { chain: 1, address: target, name: '', verified: 0, status: 'unverified', code: `0x${'71'.repeat(32)}` });
  d.prepare('UPDATE contracts SET code_size = 3000 WHERE chain_id = 1 AND address = ?').run(target);
  knobs.verifySimilar = async () => ({ verificationId: '11111111-2222-4333-8444-555555555555' });
  knobs.jobs = [
    { isJobCompleted: false },
    { isJobCompleted: false },
    { isJobCompleted: true, contract: { chainId: 1, address: target, match: 'match', creationMatch: 'match', runtimeMatch: 'match', verifiedAt: null, matchId: '9' } },
  ];
  sourcify.set(`1:${target}`, { ...SOURCIFY_MULTICALL, address: target, match: 'match', creationMatch: 'match', runtimeMatch: 'match' });
  const r = await post(port, target);
  assert.equal(r.status, 202);
  assert.equal(r.json.status, 'pending');
  assert.equal(r.json.verificationId, '11111111-2222-4333-8444-555555555555');
  // while it runs, a second request is refused (one attempt at a time), without asking Sourcify
  const n = calls.verifySimilar;
  const dup = await post(port, target);
  if (dup.status === 409) {
    assert.equal(dup.json.code, 'in_progress');
    assert.equal(dup.json.record.id, r.json.id);
  }
  assert.equal(calls.verifySimilar, n);
  await waitFor(() => store.getVerification(r.json.id)?.status !== 'pending');
  const rec = (await call(port, 'GET', `/api/sourcify/verifications/${r.json.id}`)).json.record;
  assert.equal(rec.status, 'verified');
  assert.equal(rec.match, 'match');
  assert.ok(calls.verification >= 3, 'polled until the job completed');
  assert.ok(calls.contract.some((c) => c.address === target && c.opts?.refresh === true), 'the cache was refreshed');
  const now = await call(port, 'GET', `/api/sourcify/1/${target}?cached=1`);
  assert.equal(now.json.state, 'verified');
  assert.equal((await call(port, 'GET', '/api/sourcify/verifications/999999')).status, 404);
});

test("verify-similar: Sourcify's 409 means already verified (cache refreshed); its 429 cooldown is honored and recorded", async () => {
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  const a409 = A(0x4090);
  const a429 = A(0x4290);
  for (const a of [a409, a429]) {
    seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: `0x${'42'.repeat(32)}` });
    d.prepare('UPDATE contracts SET code_size = 900 WHERE chain_id = 1 AND address = ?').run(a);
  }
  knobs.verifySimilar = async () => {
    throw sfError('http', 'Contract is already verified', 409, null, 'already_verified');
  };
  sourcify.set(`1:${a409}`, { ...SOURCIFY_MULTICALL, address: a409 });
  const done = await post(port, a409);
  assert.equal(done.status, 200);
  assert.deepEqual([done.json.status, done.json.match, done.json.record.status], ['already_verified', 'exact_match', 'already_verified']);
  assert.equal(calls.contract.at(-1)!.opts.refresh, true);

  knobs.verifySimilar = async () => {
    throw sfError('rate', 'Similarity verification for this contract recently found no match.', 429, 540_000, 'similarity_recently_failed');
  };
  const n = calls.verifySimilar;
  const cool = await post(port, a429);
  assert.equal(cool.status, 429);
  assert.equal(cool.headers['retry-after'], '540');
  assert.equal(cool.json.code, 'similarity_recently_failed');
  assert.match(cool.json.error, /found no match; it accepts another after/);
  assert.equal(calls.verifySimilar, n + 1);
  const again = await post(port, a429);
  assert.equal(again.status, 429);
  assert.equal(again.json.code, 'cooldown', 'refused locally during the cooldown');
  assert.equal(calls.verifySimilar, n + 1, 'without asking Sourcify again');
  const info = await call(port, 'GET', `/api/sourcify/1/${a429}`);
  assert.equal(info.json.verify.eligible, false);
  assert.match(info.json.verify.reason, /refuses another similarity attempt/);
});

test('verify-similar: a job that finds no match starts the local cooldown; the daily cap and the core cap refuse before sending', async () => {
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  const a = A(0x6060);
  seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: `0x${'60'.repeat(32)}` });
  d.prepare('UPDATE contracts SET code_size = 900 WHERE chain_id = 1 AND address = ?').run(a);
  knobs.verifySimilar = async () => ({ verificationId: '22222222-2222-4333-8444-555555555555' });
  knobs.jobs = [{ isJobCompleted: true, error: { customCode: 'no_similar_match_found', message: 'No similar verified contract found' } }];
  const r = await post(port, a);
  assert.equal(r.status, 202);
  await waitFor(() => store.getVerification(r.json.id)?.status !== 'pending');
  const rec = store.getVerification(r.json.id)!;
  assert.deepEqual([rec.status, rec.code], ['failed', 'no_similar_match_found']);
  assert.ok(rec.retryAt! > NOW + 500, 'the 10-minute cooldown');
  assert.equal((await post(port, a)).json.code, 'cooldown');

  const b = A(0x6161);
  seedContract(d, { chain: 1, address: b, name: '', verified: 0, status: 'unverified', code: `0x${'61'.repeat(32)}` });
  d.prepare('UPDATE contracts SET code_size = 900 WHERE chain_id = 1 AND address = ?').run(b);
  const cap = verify.VERIFY.dailyCap;
  verify.VERIFY.dailyCap = store.attemptsSince(Math.floor(Date.now() / 86_400_000) * 86400);
  const n = calls.verifySimilar;
  try {
    const capped = await post(port, b);
    assert.equal(capped.status, 429);
    assert.equal(capped.json.code, 'daily_cap');
    assert.ok(Number(capped.headers['retry-after']) > 0);
  } finally {
    verify.VERIFY.dailyCap = cap;
  }
  knobs.verifySimilar = async () => {
    throw sfError('cap', 'the daily cap of Sourcify requests is used up');
  };
  const rows = store.listVerifications(500).length;
  const coreCap = await post(port, b);
  assert.equal(coreCap.status, 429);
  assert.match(coreCap.json.error, /Not sent to Sourcify/);
  assert.equal(store.listVerifications(500).length, rows, 'nothing reached Sourcify: nothing recorded');
  assert.equal(calls.verifySimilar, n + 1);
});

test('two verify-similar requests for one contract at once: only one reaches Sourcify', async () => {
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  const a = A(0x2b2b);
  seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: `0x${'2b'.repeat(32)}` });
  d.prepare('UPDATE contracts SET code_size = 900 WHERE chain_id = 1 AND address = ?').run(a);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  knobs.verifySimilar = async () => {
    await gate;
    return { verificationId: '44444444-2222-4333-8444-555555555555' };
  };
  knobs.jobs = [{ isJobCompleted: false }];
  const n = calls.verifySimilar;
  const first = post(port, a);
  await waitFor(() => calls.verifySimilar === n + 1);
  const second = await post(port, a);
  assert.equal(second.status, 409);
  assert.equal(second.json.code, 'in_progress');
  release();
  assert.equal((await first).status, 202);
  assert.equal(calls.verifySimilar, n + 1);
  verify.stopFollowing();
});

test('verify-similar answers already_verified from the cache, or from the index when its source came from Sourcify, without any request', async () => {
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  cache.clear();
  await call(port, 'GET', `/api/sourcify/1/${MULTICALL}`);
  const n = calls.verifySimilar;
  const r = await post(port, MULTICALL);
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.status, r.json.match, r.json.record], ['already_verified', 'exact_match', null]);
  const viaIndex = A(0x5005);
  seedContract(d, { chain: 1, address: viaIndex, name: 'FromSourcify', verified: 1, status: 'fetched', code: `0x${'50'.repeat(32)}` });
  d.prepare("UPDATE contracts SET code_size = 900, source_origin = 'sourcify', source_match = 'match' WHERE chain_id = 1 AND address = ?").run(viaIndex);
  const r2 = await post(port, viaIndex);
  assert.deepEqual([r2.status, r2.json.status, r2.json.match], [200, 'already_verified', 'match']);
  assert.equal((await call(port, 'GET', `/api/sourcify/1/${viaIndex}?cached=1`)).json.verify.eligible, false);
  assert.equal(calls.verifySimilar, n);
});

/* ------------------------------------------------------------------ CLI */

async function runCmd(args: string[]): Promise<{ out: string; error: string | null }> {
  const [, sub, ...rest] = args;
  const cmd = registry.commands().find((c) => c.name === `sourcify ${sub}`)!;
  const { parseArgs } = await import('node:util');
  const parsed = parseArgs({ args: rest, options: cmd.options as any, allowPositionals: true, strict: true });
  let out = '';
  const realWrite = cli.out.write;
  cli.out.write = (s: string) => void (out += s);
  const exit = process.exitCode;
  try {
    await cmd.run({ values: parsed.values as Record<string, any>, positionals: parsed.positionals });
    return { out, error: null };
  } catch (e) {
    return { out, error: (e as Error).message };
  } finally {
    cli.out.write = realWrite;
    process.exitCode = exit;
  }
}

test('CLI: sourcify lookup and chains print the meaning, compiler, deployment and repository; status prints the client', async () => {
  cache.clear();
  const one = await runCmd(['sourcify', 'lookup', 'ethereum', MULTICALL]);
  assert.equal(one.error, null);
  assert.match(one.out, /^0xca11bde05977b3631167028862be2a173976ca11 on Ethereum$/m);
  assert.match(one.out, /sourcify: +exact_match +\(runtime exact_match, creation exact_match\), verified 2024-05-01/);
  assert.match(one.out, /meaning: +the same sources and metadata as deployed/);
  assert.match(one.out, /compiler: +Solidity, solc 0\.8\.12\+commit\.f00d7308/);
  assert.match(one.out, /block: +14,353,601  https:\/\/etherscan\.io\/block\/14353601/);
  assert.match(one.out, /proxy: +Sourcify detected no known proxy pattern$/m);
  assert.match(one.out, /index: +verified source in the index \(solidity 0\.8\.12\); compiler agrees/);
  assert.match(one.out, /repository: +https:\/\/repo\.sourcify\.dev\/1\/0xca11/);
  const cached = await runCmd(['sourcify', 'lookup', 'base', MULTICALL, '--cached']);
  assert.match(cached.out, /sourcify: +unknown: not looked up yet/);
  const json = JSON.parse((await runCmd(['sourcify', 'lookup', '1', UNVERIFIED, '--json'])).out);
  assert.equal(json.state, 'not_verified');
  const chains = await runCmd(['sourcify', 'chains', MULTICALL]);
  assert.match(chains.out, /verified on Sourcify on 4 chains\n {2}Ethereum \(1\) +exact_match\s*\n {2}Base \(8453\) +exact_match/);
  assert.match(chains.out, /and 2 chains Blast Radius does not index: 5, 999/);
  const status = await runCmd(['sourcify', 'status']);
  assert.match(status.out, /Sourcify: enabled/);
  assert.match(status.out, /verify: +off \(BLAST_SOURCIFY_VERIFY=on allows verify-similar/);
  assert.match(status.out, /Parquet export/);
  const bad = await runCmd(['sourcify', 'lookup', '1', '0x1234']);
  assert.match(bad.error ?? '', /give a 0x address/);
  assert.match((await runCmd(['sourcify', 'lookup', 'nochain', MULTICALL])).error ?? '', /Unknown chain/);
});

test('CLI: verify-similar refuses without --yes (and when off), then publishes, follows the job and prints the outcome', async () => {
  const a = A(0x7c7c);
  seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: `0x${'7c'.repeat(32)}` });
  d.prepare('UPDATE contracts SET code_size = 900 WHERE chain_id = 1 AND address = ?').run(a);
  const n = calls.verifySimilar;
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  const noYes = await runCmd(['sourcify', 'verify-similar', '1', a]);
  assert.match(noYes.error ?? '', /public database, which cannot be undone\. Run it again with --yes/);
  process.env.BLAST_SOURCIFY_VERIFY = '';
  const off = await runCmd(['sourcify', 'verify-similar', '1', a, '--yes']);
  assert.match(off.error ?? '', /^verify_disabled: /);
  assert.equal(calls.verifySimilar, n);
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  knobs.verifySimilar = async () => ({ verificationId: '33333333-2222-4333-8444-555555555555' });
  knobs.jobs = [{ isJobCompleted: false }, { isJobCompleted: true, contract: { chainId: 1, address: a, match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: null, matchId: '3' } }];
  const ok = await runCmd(['sourcify', 'verify-similar', '1', a, '--yes']);
  assert.equal(ok.error, null);
  assert.match(ok.out, /verified on Sourcify \(exact_match\) by similarity; attempt #\d+/);
  assert.equal(calls.verifySimilar, n + 1);
  assert.equal(store.latestVerification(1, a)!.via, 'cli');
});

test('CLI in a child process: --help and a refused verify-similar make no request', () => {
  const help = runCliChild(['sourcify', 'verify-similar', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /WRITES to Sourcify's public database and cannot be undone/);
  const refused = runCliChild(['sourcify', 'verify-similar', '1', MULTICALL], { BLAST_SOURCIFY_VERIFY: 'on' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Run it again with --yes/);
});

/* ------------------------------------------------------------------ the row badge reads stored data only */

test('the result enricher fills extras.sourcify from the cache only: a query never asks Sourcify', async () => {
  cache.clear();
  await call(port, 'GET', `/api/sourcify/1/${MULTICALL}`); // verified, cached
  await call(port, 'GET', `/api/sourcify/1/${UNVERIFIED}`); // 404, cached
  seedContract(d, { chain: 1, address: A(0x9999), name: 'NeverLookedUp', verified: 1, status: 'fetched' });
  // the core took this one's source from Sourcify (Etherscan had none): that alone says it is verified there
  seedContract(d, { chain: 1, address: A(0x9998), name: 'FromSourcify', verified: 1, status: 'fetched' });
  d.prepare("UPDATE contracts SET source_origin = 'sourcify', source_match = 'match' WHERE chain_id = 1 AND address = ?").run(A(0x9998));
  const before = { contract: calls.contract.length, all: calls.allChains, verify: calls.verifySimilar };
  const res = await runQuery({ chains: [1], compiler: '>=0.0.0', value: false, limit: 500 });
  const byAddr = new Map(res.results.map((r) => [r.address, r.extras.sourcify]));
  assert.deepEqual(byAddr.get(MULTICALL), { match: 'exact_match', language: 'Solidity', compiler: 'solc 0.8.12+commit.f00d7308', checkedAt: NOW, origin: null, check: null });
  assert.deepEqual((byAddr.get(UNVERIFIED) as { match: unknown }).match, null);
  assert.equal(byAddr.get(A(0x9999)), undefined, 'rows nobody looked up get nothing');
  assert.deepEqual(byAddr.get(A(0x9998)), { match: 'match', language: null, compiler: null, checkedAt: null, origin: 'sourcify', check: null });
  assert.match(String(R.rowBadge({ verified: true, extras: { sourcify: byAddr.get(A(0x9998)) } })), /class="badge info sf-badge" title="[^"]*Etherscan has no verified source for it: the index took it from Sourcify\.[^"]*">source from Sourcify</);
  assert.deepEqual({ contract: calls.contract.length, all: calls.allChains, verify: calls.verifySimilar }, before, 'no request while enriching');
});

/* ------------------------------------------------------------------ the web module */

const EVIL = '<img src=x onerror=alert(1)>"\'`';

test('drawer markup: every string from Sourcify is escaped, and links are built from checked parts only', async () => {
  cache.clear();
  const answer = (await call(port, 'GET', `/api/sourcify/1/${MULTICALL}`)).json;
  const evil = {
    ...answer,
    compilation: { language: EVIL, compiler: EVIL, compilerVersion: EVIL, name: EVIL, fullyQualifiedName: EVIL },
    proxyResolution: { isProxy: true, proxyType: EVIL, implementations: [{ address: IMPL, name: EVIL }, { address: 'javascript:alert(1)', name: 'x' }] },
    deployment: { deployer: 'javascript:alert(1)', transactionHash: '"><script>alert(1)</script>', blockNumber: EVIL },
    compare: { ...answer.compare, note: EVIL },
    repoUrl: 'javascript:alert(1)',
  };
  const out = String(R.mainBody({ chainId: 1, address: MULTICALL }, evil));
  assert.doesNotMatch(out, /<img|<script|onerror=alert\(1\)>|href="javascript:/i);
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&#96;/);
  assert.match(out, new RegExp(`href="https://repo\\.sourcify\\.dev/1/${MULTICALL}"`), 'the repository link is rebuilt from the chain and address');
  assert.match(out, new RegExp(`href="#/contract/1/${IMPL}"`), 'the implementation opens in Blast Radius');
  assert.doesNotMatch(out, /javascript:alert/, 'a bad address or hash never becomes a link');
  const good = String(R.mainBody({ chainId: 1, address: MULTICALL }, answer));
  assert.match(good, /The same sources and metadata as deployed/);
  assert.match(good, /href="https:\/\/etherscan\.io\/tx\/0x(ab){32}"/);
  assert.match(good, /href="https:\/\/etherscan\.io\/block\/14353601"/);
  assert.match(good, /class="badge ok">exact match</);
  const all = (await call(port, 'GET', `/api/sourcify/all-chains/${MULTICALL}`)).json;
  const chains = String(R.chainsBody({ chainId: 1, address: MULTICALL }, all));
  assert.match(chains, /verified on 3 other chains/);
  assert.match(chains, new RegExp(`href="#/contract/8453/${MULTICALL}"`));
  assert.match(chains, /2 chains Blast Radius does not index[\s\S]*5, 999/);
  const evilChains = String(R.chainsBody({ chainId: 1, address: MULTICALL }, { state: 'ok', results: [{ chainId: EVIL, known: true }], count: 1 }));
  const cap = { kind: 'cap', message: 'cap 2000' };
  assert.match(String(R.chainsBody({ chainId: 1, address: MULTICALL }, { state: 'unknown', lookup: { error: cap } }, { lookup: { error: cap } })), /not looked up, for the same reason/, 'the reason is said once');
  assert.match(String(R.chainsBody({ chainId: 1, address: MULTICALL }, { state: 'unknown', lookup: { error: cap } }, { lookup: { error: null } })), /daily cap of Sourcify lookups/);
  assert.doesNotMatch(evilChains, /<img/);
});

test('drawer markup: loading, not verified, disabled, cap and breaker states say what happened; verify sits behind a confirmation', () => {
  const c = { chainId: 1, address: UNVERIFIED };
  assert.match(String(R.loadingBody()), /aria-busy="true"[\s\S]*Looking this contract up on Sourcify/);
  const base = { state: 'not_verified', index: { verified: false }, compare: {}, lookup: { ran: true, error: null }, verify: { enabled: true, eligible: true, minBytes: 75, last: null } };
  const nv = String(R.mainBody(c, base));
  assert.match(nv, /Sourcify has no verified source for this contract on Ethereum/);
  assert.match(nv, /data-sf-verify aria-expanded="false" aria-controls="sf-confirm-1-/);
  assert.match(nv, /role="group"[\s\S]*tabindex="-1" hidden[\s\S]*publishes this contract as verified in its public database[\s\S]*It cannot be undone/);
  assert.match(nv, /data-sf-publish>Publish to Sourcify</);
  const off = String(R.mainBody(c, { ...base, verify: { ...base.verify, enabled: false } }));
  assert.doesNotMatch(off, /data-sf-publish/);
  assert.match(off, /Similarity verification is off on this server/);
  const short = String(R.mainBody(c, { ...base, verify: { ...base.verify, eligible: false, reason: 'The bytecode … is only 45 bytes long.' } }));
  assert.doesNotMatch(short, /data-sf-publish/);
  assert.match(short, /only 45 bytes long/);
  assert.match(String(R.mainBody(c, { state: 'disabled' })), /Sourcify lookups are turned off on this server\. Nothing is cached/);
  assert.match(String(R.mainBody(c, { state: 'disabled', lookup: { error: { kind: 'disabled', message: 'Sourcify is turned off (BLAST_SOURCIFY=off)' } } })), /<p class="muted">Sourcify is turned off \(BLAST_SOURCIFY=off\)\. Nothing is cached for this contract\.<\/p>/);
  assert.match(String(R.mainBody(c, { state: 'unknown', lookup: { error: { kind: 'cap', message: 'cap 2000' } } })), /daily cap of Sourcify lookups is used up/);
  assert.match(String(R.mainBody(c, { state: 'unknown', lookup: { error: { kind: 'rate', message: 'HTTP 429', retryAfterMs: 120_000 } } })), /lookups are paused for a while\. Try again in 2\u00a0min/);
  assert.match(String(R.mainBody(c, { state: 'unsupported' })), /does not verify contracts on Ethereum/);
  const pending = String(R.mainBody(c, { ...base, verify: { ...base.verify, last: { id: 4, status: 'pending', requestedAt: NOW } } }));
  assert.match(pending, /data-sf-follow="4"[\s\S]*Sourcify is verifying this contract by similarity \(attempt #4/);
  const failed = String(R.attemptLine({ id: 5, status: 'failed', code: EVIL, message: EVIL, requestedAt: NOW, retryAt: NOW + 600 }));
  assert.doesNotMatch(failed, /<img/);
  assert.match(failed, /found no match[\s\S]*Sourcify accepts another attempt in 10\u00a0min/);
});

test("drawer markup: a pause of the server's breaker and an answer Sourcify just gave are told apart; the turned-off state still lists other chains", () => {
  assert.match(String(R.lookupProblem({ kind: 'unavailable', status: 503, message: 'Sourcify answered HTTP 503' })), /^Sourcify could not answer this lookup \(HTTP 503\)\./);
  assert.match(String(R.lookupProblem({ kind: 'rate', status: 429, message: 'x', retryAfterMs: 60_000 })), /^Sourcify answered this lookup with HTTP 429 \(too many requests\)\. Try again in 1\u00a0min/);
  assert.match(String(R.lookupProblem({ kind: 'unavailable', status: null, message: 'paused' })), /so lookups are paused for a while/);
  assert.match(String(R.mainBody({ chainId: 1, address: UNVERIFIED }, { state: 'disabled' })), /Nothing is cached for this contract\.<\/p>\s*<div class="sf-chains">/);
});

test('the row badge is built from row.extras.sourcify alone (escaped), and the module never calls the API to render it', () => {
  assert.equal(String(R.rowBadge({ verified: true, extras: {} })), '');
  assert.equal(String(R.rowBadge({ verified: true, extras: { sourcify: { match: null } } })), '', 'not verified: no badge');
  // Not "Sourcify match": the results table also says "source match" (why a row matches), which means something else.
  assert.match(String(R.rowBadge({ verified: true, extras: { sourcify: { match: 'exact_match' } } })), /class="badge ok sf-badge"[^>]*>Sourcify ✓ exact</);
  assert.match(String(R.rowBadge({ verified: true, extras: { sourcify: { match: 'match' } } })), />Sourcify ✓ bytecode</);
  assert.doesNotMatch(String(R.rowBadge({ verified: true, extras: { sourcify: { match: 'match' } } })), />[^<]*match</i);
  const only = String(R.rowBadge({ verified: false, extras: { sourcify: { match: 'exact_match', compiler: EVIL } } }));
  assert.match(only, /class="badge warn sf-badge" title="Sourcify: The same sources[^"]*The index has no verified source for it; Sourcify has\. Compiler: &lt;img[^"]*">source on Sourcify</);
  assert.doesNotMatch(only, /<img/);
  const js = fs.readFileSync(path.join(REPO, 'web/features/sourcify.js'), 'utf8');
  assert.match(js, /registerRowBadge\(\{ id: 'sourcify:match', order: 35, render: rowBadge \}\)/);
  const render = fs.readFileSync(path.join(REPO, 'web/features/sourcify/render.js'), 'utf8');
  assert.doesNotMatch(render, /\bapi\(|\bfetch\(|XMLHttpRequest|document\.|window\./, 'render.js is pure: no requests, no DOM');
});

test('the module files follow the static web rules: no inline handlers, styles or scripts; only lib.js and own files; ids named after the feature', () => {
  const dir = path.join(REPO, 'web/features');
  const js = fs.readFileSync(path.join(dir, 'sourcify.js'), 'utf8');
  const render = fs.readFileSync(path.join(dir, 'sourcify/render.js'), 'utf8');
  const css = fs.readFileSync(path.join(dir, 'sourcify.css'), 'utf8');
  for (const [name, src] of [
    ['sourcify.js', js],
    ['sourcify/render.js', render],
  ] as const) {
    assert.doesNotMatch(src, /\son[a-z]+\s*=\s*["'`$]/i, `${name}: no on…= attributes`);
    assert.doesNotMatch(src, /\sstyle\s*=\s*["'`$]/i, `${name}: no style attributes`);
    assert.doesNotMatch(src, /<script/i, `${name}: no script tags`);
    assert.doesNotMatch(src, /\binnerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, `${name}: markup only through setHTML(html\`…\`)`);
    assert.doesNotMatch(src, /\braw\(/, `${name}: no raw()`);
    const imports = [...src.matchAll(/^import\s[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);
    for (const i of imports) assert.ok(i === '../lib.js' || i === '../../lib.js' || i.startsWith('./sourcify/'), `${name} imports ${i}`);
  }
  assert.doesNotMatch(css, /@import|url\(/, 'the stylesheet loads nothing else');
  for (const m of js.matchAll(/register\w+\(\{\s*id:\s*'([^']+)'/g)) assert.match(m[1], /^sourcify(:|$)/, m[1]);
  assert.match(css, /@media \(max-width: 640px\)/, 'a phone layout');
  assert.doesNotMatch(css, /#[0-9a-f]{3,6}\b/i, 'colors come from the design tokens (light and dark)');
});

/* ------------------------------------------------------------------ review fixes */

const routesMod = await import('../src/features/sourcify/routes.ts');
const tokenOnly = await serve({ apiToken: READ });

test("verify-similar needs the admin token for real: on a server with only BLAST_API_TOKEN every caller is refused, the drawer offers nothing, and the server says so at start", async () => {
  process.env.BLAST_SOURCIFY_VERIFY = 'on';
  const n = calls.verifySimilar;
  const r = await post(tokenOnly, UNVERIFIED, { confirm: true }, bearer(READ));
  assert.deepEqual([r.status, r.json.code], [403, 'admin_token_required']);
  assert.match(r.json.error, /cannot be undone, so it needs the admin token: set BLAST_ADMIN_TOKEN/);
  assert.equal(calls.verifySimilar, n, 'nothing reached Sourcify');
  cache.clear();
  const look = await call(tokenOnly, 'GET', `/api/sourcify/1/${UNVERIFIED}`, { headers: bearer(READ) });
  assert.deepEqual([look.json.verify.enabled, look.json.verify.eligible, look.json.verify.allowed], [true, true, false]);
  const html = String(R.mainBody({ chainId: 1, address: UNVERIFIED }, look.json));
  assert.doesNotMatch(html, /data-sf-verify|data-sf-publish/);
  assert.match(html, /Publishing a verification to Sourcify needs the admin token \(BLAST_ADMIN_TOKEN\) on this server/);
  // a plain local server (loopback, no tokens) and the admin token's holder may publish
  assert.equal((await call(port, 'GET', `/api/sourcify/1/${UNVERIFIED}`)).json.verify.allowed, true);
  assert.equal((await call(locked, 'GET', `/api/sourcify/1/${UNVERIFIED}`, { headers: bearer(ADMIN) })).json.verify.allowed, true);
  assert.equal((await call(locked, 'GET', `/api/sourcify/1/${UNVERIFIED}`, { headers: bearer(READ) })).json.verify.allowed, false);
  // the startup warning
  const svc = registry.services().find((x) => x.id === 'sourcify:verify-jobs')!;
  const said: string[] = [];
  const ctl = new AbortController();
  const info = { host: '0.0.0.0', port: 1, loopback: false, trustProxy: false, authRequired: true, adminRequired: false, webDir: env.dir };
  await svc.start({ signal: ctl.signal, server: info, log: (m: string) => void said.push(m) });
  await svc.start({ signal: ctl.signal, server: { ...info, adminRequired: true }, log: (m: string) => void said.push(m) });
  await svc.start({ signal: ctl.signal, server: { ...info, host: '127.0.0.1', loopback: true, authRequired: false }, log: (m: string) => void said.push(m) });
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0], /BLAST_SOURCIFY_VERIFY=on, but this server has no BLAST_ADMIN_TOKEN: verify-similar .* is refused for every caller/);
});

test('readers see no trace of what an admin looked up: the status without addresses or contact, and attempts for addresses the index does not hold', async () => {
  const realStatus = io.status;
  io.status = () => ({
    ...realStatus(),
    userAgent: 'blast-radius/1.0 (+security@example.org)',
    lastError: `2026-11-26T10:00:00Z Sourcify answered HTTP 503 for Ethereum (1) ${NOT_INDEXED} (4 attempts)`,
    breaker: { open: true, until: Date.now() + 60_000, reason: `Sourcify answered HTTP 503 for ${NOT_INDEXED} (5 failures in a row): paused` },
  });
  try {
    const reader = (await call(locked, 'GET', '/api/sourcify/status', { headers: bearer(READ) })).json;
    const text = JSON.stringify(reader);
    assert.doesNotMatch(text, new RegExp(NOT_INDEXED.slice(2)), 'no address');
    assert.doesNotMatch(text, /security@example\.org/, 'no contact');
    assert.match(reader.lastError, /HTTP 503 for Ethereum \(1\) 0x… \(4 attempts\)/);
    assert.equal(reader.userAgent, 'blast-radius/1.0 (+contact)');
    const admin = (await call(locked, 'GET', '/api/sourcify/status', { headers: bearer(ADMIN) })).json;
    assert.match(admin.lastError, new RegExp(NOT_INDEXED));
    assert.match(admin.userAgent, /security@example\.org/);
  } finally {
    io.status = realStatus;
  }
  const rec = store.insertVerification({ chainId: 1, address: NOT_INDEXED, status: 'refused', code: 'similarity_recently_failed', message: 'no match', via: 'http' });
  assert.equal((await call(locked, 'GET', `/api/sourcify/verifications/${rec.id}`, { headers: bearer(READ) })).status, 404, 'an admin attempt for an address the index lacks');
  assert.equal((await call(locked, 'GET', `/api/sourcify/verifications/${rec.id}`, { headers: bearer(ADMIN) })).json.record.address, NOT_INDEXED);
  const own = store.insertVerification({ chainId: 1, address: UNVERIFIED, status: 'refused', code: 'x', message: 'y', via: 'http' });
  assert.equal((await call(locked, 'GET', `/api/sourcify/verifications/${own.id}`, { headers: bearer(READ) })).status, 200, 'an indexed contract');
  // the discovery cursors and the pending checks per chain are in the status
  const st = (await call(port, 'GET', '/api/sourcify/status')).json;
  assert.deepEqual(Object.keys(st.chains[0]).sort(), ['chainId', 'discovery', 'name', 'pendingChecks', 'supported']);
  assert.deepEqual(Object.keys(st.chains[0].discovery).sort(), ['backfill', 'newestMark', 'resumeAfter']);
});

test('a reader may start only so many lookups a day: then the cached answer, with why', async () => {
  const saved = { ...routesMod.readerLimits };
  routesMod.readerLimits.perDay = 2;
  routesMod.resetReaderBudgets();
  try {
    cache.clear();
    const fresh = Array.from({ length: 3 }, (_, i) => A(0x60000 + i));
    for (const a of fresh) seedContract(d, { chain: 1, address: a, name: 'Y', verified: 0, status: 'unverified' });
    const states: string[] = [];
    // a server of its own, so the per-minute budget other tests spent does not count here
    for (const a of fresh) states.push((await call(tokenOnly, 'GET', `/api/sourcify/1/${a}`, { headers: bearer(READ) })).json.lookup.error?.message ?? 'looked up');
    assert.deepEqual(states.slice(0, 2), ['looked up', 'looked up']);
    assert.match(states[2], /already started 2 Sourcify lookups today \(UTC\); showing what is cached/);
    assert.equal((await call(locked, 'GET', `/api/sourcify/1/${fresh[2]}`, { headers: bearer(ADMIN) })).json.lookup.error, null, 'the admin token lifts it');
  } finally {
    Object.assign(routesMod.readerLimits, saved);
  }
});

test("wording: 'match' does not claim the metadata differs; Sourcify's null creation match, '<unknown>' names and 'no known proxy pattern' are said as what they are", async () => {
  assert.doesNotMatch(R.MEANING.match, /metadata differs|are not the ones/);
  assert.match(R.MEANING.match, /could not confirm they are the exact original files/);
  // The Vyper sentence is said for Vyper contracts only (Solidity records a hash of its sources).
  assert.match(R.meaning('match', 'Vyper'), /could not confirm they are the exact original files[\s\S]*Vyper before 0\.4\.1/);
  assert.doesNotMatch(R.meaning('match', 'Solidity'), /Vyper/);
  assert.doesNotMatch(R.meaning('match', null), /Vyper/);
  const text = await import('../src/features/sourcify/text.ts');
  assert.doesNotMatch(text.MEANING.match, /metadata differs/);
  assert.match(text.meaningOf('match', 'vyper'), /; for Vyper before 0\.4\.1/);
  assert.doesNotMatch(text.meaningOf('match', 'Solidity'), /Vyper/);
  assert.doesNotMatch(String(R.rowBadge({ verified: true, language: 'solidity', extras: { sourcify: { match: 'match', language: 'Solidity', origin: 'etherscan' } } })), /Vyper/);
  assert.match(String(R.rowBadge({ verified: true, language: 'vyper', extras: { sourcify: { match: 'match', language: null, origin: 'etherscan' } } })), /Vyper before 0\.4\.1/);
  const c = { chainId: 1, address: MULTICALL };
  const base = {
    state: 'verified',
    match: 'match',
    runtimeMatch: 'match',
    creationMatch: null,
    compilation: { language: 'Vyper', compiler: 'vyper', compilerVersion: '0.4.3+commit.bff19ea2', name: '<unknown>', fullyQualifiedName: '<unknown>:<unknown>' },
    proxyResolution: { isProxy: false, proxyType: null, implementations: [] },
    index: { indexed: true, verified: true, name: 'Twocrypto', delegates: true },
    compare: {},
    lookup: { ran: false, error: null },
  };
  const html = String(R.mainBody(c, base));
  assert.match(html, /creation code: not verified by Sourcify/);
  assert.doesNotMatch(html, /no match|&lt;unknown&gt;/);
  assert.match(html, /Twocrypto <span class="faint">\(the index's name; Sourcify recorded none\)/);
  assert.match(html, /Sourcify detected no known proxy pattern\.[\s\S]*The bytecode delegates \(DELEGATECALL\): check where it delegates/);
  assert.doesNotMatch(html, /Not a proxy/);
  const unknownProxy = String(R.mainBody(c, { ...base, proxyResolution: null }));
  assert.match(unknownProxy, /Sourcify could not resolve it\./);
  assert.doesNotMatch(String(R.mainBody(c, { ...base, proxyResolution: null, index: { ...base.index, delegates: false } })), /<dt>Proxy<\/dt>/);
  // the network message is not prefixed twice
  const net = String(R.lookupProblem({ kind: 'network', message: `Sourcify could not be reached for Ethereum (1) ${MULTICALL} (ECONNREFUSED)` }));
  assert.equal(net.match(/could not be reached/g)?.length, 1, net);
  // the CLI says the same
  const out = cli.formatAnswer({
    ...base,
    chainId: 1,
    address: MULTICALL,
    meaning: R.MEANING.match,
    verifiedAt: null,
    deployment: null,
    links: { deployer: null, transaction: null, block: null },
    repoUrl: null,
    checkedAt: null,
    verify: { enabled: false, eligible: false, reason: null, minBytes: 75, codeSize: 1, retryAt: null, last: null, dailyCap: 20 },
    index: { indexed: true, status: 'fetched', verified: true, sourceOrigin: 'etherscan', sourceCheck: null, name: 'Twocrypto', language: 'vyper', compilerVersion: '0.4.3', codeSize: 1, proxyKind: null, implementation: null, delegates: true },
    compare: { verification: 'both', compiler: 'agree', language: 'agree', note: null },
  } as never);
  assert.match(out, /\(runtime match, creation not verified by Sourcify\)/);
  assert.match(out, /contract: +Twocrypto {2}\(the index's name; Sourcify recorded none\)/);
  assert.match(out, /proxy: +Sourcify detected no known proxy pattern; the bytecode delegates \(DELEGATECALL\): check where it delegates/);
  assert.doesNotMatch(out, /<unknown>/);
});

test('an Etherscan failure and a pending Sourcify check are worded as such in the note, the badge and the row extra', async () => {
  const RESCUED = A(0x7171);
  const PENDING = A(0x7172);
  seedContract(d, { chain: 1, address: RESCUED, name: 'Rescued', language: 'solidity', version: '0.8.12', verified: 1, status: 'fetched', code: `0x${'71'.repeat(32)}` });
  d.prepare("UPDATE contracts SET source_origin = 'sourcify', source_match = 'match', source_check = 'etherscan-error' WHERE chain_id = 1 AND address = ?").run(RESCUED);
  seedContract(d, { chain: 1, address: PENDING, name: '', verified: 0, status: 'unverified', code: `0x${'72'.repeat(32)}` });
  d.prepare("UPDATE contracts SET source_check = 'sourcify-pending' WHERE chain_id = 1 AND address = ?").run(PENDING);
  sourcify.set(`1:${RESCUED}`, { ...SOURCIFY_MULTICALL, address: RESCUED, match: 'match' });
  sourcify.set(`1:${PENDING}`, { ...SOURCIFY_MULTICALL, address: PENDING });
  cache.clear();
  const r = (await call(port, 'GET', `/api/sourcify/1/${RESCUED}`)).json;
  assert.equal(r.index.sourceCheck, 'etherscan-error');
  assert.match(r.compare.note, /^Etherscan could not be asked about this contract when it was indexed \(it failed, or no configured key’s plan covers this chain\), so the index took its source from Sourcify \(fetch --retry-errors asks Etherscan again\)/);
  const p = (await call(port, 'GET', `/api/sourcify/1/${PENDING}`)).json;
  assert.match(p.compare.note, /its Sourcify check waits for this server's daily budget/);
  const { rowExtra } = await import('../src/features/sourcify/enrich.ts');
  const extra = rowExtra(1, RESCUED);
  assert.equal(extra?.check, 'etherscan-error');
  assert.match(String(R.rowBadge({ verified: true, extras: { sourcify: extra } })), /title="[^"]*Etherscan could not be asked when it was indexed \(it failed, or no configured key’s plan covers this chain\): the index took its source from Sourcify\.[^"]*">source from Sourcify</);
  assert.match(String(R.rowBadge({ verified: false, extras: { sourcify: rowExtra(1, PENDING) } })), /its Sourcify check waits for this server&#39;s daily budget/);
});

test('the drawer: an EIP-1167 clone is not looked up (it points to its implementation); otherwise all chains are asked first, then the contract', () => {
  assert.equal(R.isClone({ status: 'clone', proxy_kind: 'eip1167', implementation: IMPL }), true);
  assert.equal(R.isClone({ status: 'clone', proxy_kind: 'eip1967', implementation: IMPL }), false);
  const body = String(R.cloneBody({ chainId: 1, address: CLONE, implementation: IMPL }));
  assert.match(body, /An EIP-1167 clone: the code it runs is[\s\S]*0x0000…1111[\s\S]*Nothing is looked up for the clone itself/);
  assert.match(body, new RegExp(`href="https://repo\\.sourcify\\.dev/1/${CLONE}"`));
  const js = fs.readFileSync(path.join(REPO, 'web/features/sourcify.js'), 'utf8');
  assert.match(js, /if \(isClone\(c\)\) \{[\s\S]*setHTML\(body, cloneBody\(c\)\);\s*return;/);
  const allChains = js.indexOf('await api(`/api/sourcify/all-chains/');
  const contract = js.indexOf('d = await api(`/api/sourcify/${chainId}/${address}`)');
  assert.ok(allChains > 0 && contract > allChains, 'all chains is awaited before the contract lookup');
});

test('the Sourcify view: discovery per chain from the status alone (cursors, pending checks, budgets), with buttons that start discover-sourcify', async () => {
  const st = (await call(port, 'GET', '/api/sourcify/status')).json;
  const html = String(R.discoveryBody(st));
  assert.match(html.replace(/\s+/g, ' '), /Today \(UTC\): <b>\d+<\/b> of 2,000 contract lookups \(background \d+ of 1,800, interactive \d+ of 200\), <b>0<\/b> of 400 listing pages \(backfill 0 of 100\)/);
  assert.equal((html.match(/data-sf-discover="\d+" data-sf-mode="newest"/g) ?? []).length, 5, 'one per chain');
  assert.match(html, /not walked yet/);
  const later = String(
    R.discoveryBody({
      ...st,
      chains: [{ chainId: 8453, name: 'Base', supported: true, pendingChecks: 7, discovery: { newestMark: '59985490', resumeAfter: '59985001', backfill: 'done' } }],
    }),
  );
  // The mark is the top of what the newest walk covered (the highest matchId), not a floor.
  assert.match(later, /reached matchId <span class="mono">59985490<\/span>; newer contracts are picked up next; an unfinished walk continues below <span class="mono">59985001<\/span>/);
  assert.doesNotMatch(later, /covered down to/);
  // Accessible names begin with the visible label (WCAG 2.5.3), and name the chain.
  assert.match(later, /aria-label="Discover newest on Base">Discover newest</);
  assert.match(later, /aria-label="Backfill on Base">Backfill</);
  assert.match(later, /walked to the end of the listing/);
  assert.match(later, /<td>7<\/td>/);
  assert.match(later, /data-sf-mode="backfill" disabled/, 'nothing left to backfill');
  assert.match(String(R.discoveryBody({ ...st, enabled: false })), /Sourcify is turned off on this server/);
  const js = fs.readFileSync(path.join(REPO, 'web/features/sourcify.js'), 'utf8');
  assert.match(js, /registerView\(\{ id: 'sourcify', title: 'Sourcify', nav: 'Sourcify'/);
  assert.match(js, /api\('\/api\/jobs', \{ method: 'POST', body: \{ type: 'discover-sourcify', params: \{ chainId, backfill \} \} \}\)/);
});
