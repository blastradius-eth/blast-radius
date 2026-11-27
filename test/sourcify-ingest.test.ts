import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { REPO, bootTest, prepareEnv } from './helpers.ts';

// Sourcify in the ingest pipeline: the fetch fallback stores Sourcify sources exactly as Etherscan ones (multi-file
// Solidity, Vyper, proxies), clones and code-less addresses are never asked, a chain Etherscan cannot serve is walked
// through Sourcify once, and discovery's newest/backfill cursors, page budget, job type and CLI. Network mocked:
// fetch (Sourcify), rpc(chain).batch and etherscan(chain).getSourceCode; the CLI child talks to a local server.
const SF_ENV = {
  BLAST_SOURCIFY: '',
  BLAST_SOURCIFY_FALLBACK: '',
  BLAST_SOURCIFY_URL: '',
  BLAST_SOURCIFY_CONTACT: '',
  BLAST_SOURCIFY_USER_AGENT: '',
  BLAST_SOURCIFY_RPS: '1000',
  BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY: '',
  BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY: '',
  BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY: '',
  BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS: '',
  BLAST_SOURCIFY_MAX_BYTES: '',
  BLAST_SOURCIFY_TIMEOUT_MS: '',
};
const env = prepareEnv({ features: 'none', env: SF_ENV });
after(env.cleanup);
const { d } = await bootTest(env);
const sf = await import('../src/sources/sourcify.ts');
const ing = await import('../src/ingest/sourcify.ts');
const { fetchAddresses, fetchQueued } = await import('../src/ingest/fetch.ts');
const { EtherscanError, etherscan } = await import('../src/sources/etherscan.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const reg = await import('../src/core/registry.ts');
const jobs = await import('../src/core/jobs.ts');

const A = (prefix: string, i: number) => `0x${prefix}${String(i).padStart(40 - prefix.length, '0')}`;
const CODE = '0x6080604052348015600f57600080fd5b50';
const cloneOf = (impl: string) => `0x363d3d373d3d3d363d73${impl.slice(2)}5af43d82803e903d91602b57fd5bf3`;
const UNVERIFIED = { verified: false, name: '', compiler: '', optimization: null, runs: null, evmVersion: '', license: '', proxy: '0', implementation: '', sourceCode: '', abi: '', similarMatch: '' };

/* ------------------------------------------------------------------ mocks */

const codeOf = new Map<string, string>();
/** ok; throw: the whole batch fails; entry-error: every item answers an error (Infura's 'missing response'). */
let rpcMode: 'ok' | 'throw' | 'entry-error' = 'ok';
for (const chain of [1, 137, 8453])
  rpc(chain).batch = async (reqs) => {
    if (rpcMode === 'throw') throw new Error('rpc down');
    return reqs.map((r) =>
      rpcMode === 'entry-error'
        ? { error: { code: -1, message: 'missing response' } }
        : r.method === 'eth_getCode'
          ? { result: codeOf.get(String(r.params[0])) ?? CODE }
          : { result: `0x${'0'.repeat(64)}` },
    );
  };

const esCalls: string[] = [];
let esAnswer: (chain: number, address: string) => unknown = () => UNVERIFIED;
for (const chain of [1, 137, 8453])
  etherscan(chain).getSourceCode = async (address: string) => {
    esCalls.push(`${chain}:${address}`);
    return esAnswer(chain, address) as never;
  };

type SfEntry = Record<string, unknown>;
const sfContracts = new Map<string, SfEntry>();
/** The listing "Sourcify" serves: entries (bad: a malformed address), at most serverMax a page, or `fixed` whatever is asked. */
let listing: { chainId: number; entries: { matchId: number; address: string; bad?: boolean }[]; serverMax?: number; fixed?: unknown[] } = { chainId: 8453, entries: [] };
const sfCalls: URL[] = [];
const realFetch = globalThis.fetch;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  if (u.host !== 'sourcify.dev') throw new Error(`unexpected fetch ${u.host}`);
  sfCalls.push(u);
  let m = u.pathname.match(/^\/server\/v2\/contract\/(\d+)\/(0x[0-9a-f]{40})$/);
  if (m) {
    const e = sfContracts.get(`${m[1]}:${m[2]}`);
    if (!e) return json(404, { match: null, creationMatch: null, runtimeMatch: null, chainId: m[1], address: m[2] });
    const fields = (u.searchParams.get('fields') ?? '').split(',').filter(Boolean);
    const out: SfEntry = { matchId: '9', match: e.match ?? 'exact_match', creationMatch: e.match ?? 'exact_match', runtimeMatch: e.match ?? 'exact_match', verifiedAt: '2026-11-26T08:00:00Z', chainId: m[1], address: m[2] };
    for (const f of fields) if (f in e) out[f] = e[f];
    return json(200, out);
  }
  m = u.pathname.match(/^\/server\/v2\/contracts\/(\d+)$/);
  if (m) {
    const after = u.searchParams.get('afterMatchId');
    const limit = Math.min(Number(u.searchParams.get('limit') ?? 200), listing.serverMax ?? 200);
    assert.equal(u.searchParams.get('sort'), 'desc');
    if (listing.fixed) return json(200, { results: listing.fixed });
    const sorted = listing.entries.filter(() => Number(m![1]) === listing.chainId).sort((a, b) => b.matchId - a.matchId);
    const page = sorted.filter((e) => after === null || e.matchId < Number(after)).slice(0, limit);
    return json(200, {
      results: page.map((e) => ({
        matchId: String(e.matchId),
        match: 'exact_match',
        creationMatch: 'exact_match',
        runtimeMatch: 'match',
        verifiedAt: '2026-11-26T08:25:00Z',
        chainId: m![1],
        address: e.bad ? 'not-an-address' : e.address,
      })),
    });
  }
  throw new Error(`unexpected Sourcify path ${u.pathname}`);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const sfAsked = (address: string) => sfCalls.filter((u) => u.pathname.endsWith(`/${address}`)).length;
const row = (chain: number, a: string) => d.prepare('SELECT * FROM contracts WHERE chain_id = ? AND address = ?').get(chain, a) as Record<string, any>;
const files = (chain: number, a: string) => d.prepare('SELECT path, hash, lib, lib_file, lib_version FROM files WHERE chain_id = ? AND address = ? ORDER BY path').all(chain, a);
const features = (chain: number, a: string) => (d.prepare('SELECT feature FROM features WHERE chain_id = ? AND address = ? ORDER BY feature').all(chain, a) as { feature: string }[]).map((r) => r.feature);
const queue = (chain: number, a: string, priority = 0) => d.prepare("INSERT OR REPLACE INTO contracts(chain_id, address, status, discovered_at, priority) VALUES (?, ?, 'queued', 0, ?)").run(chain, a, priority);
const status = (chain: number, a: string) => (row(chain, a) ?? {}).status;

const seenBySourceAnalyzer: { address: string; language: string; paths: string[] }[] = [];
reg.registerSourceAnalyzer({
  id: 'test-sourcify-seen',
  analyze: ({ address, language, files: fs }) => void seenBySourceAnalyzer.push({ address, language, paths: fs.map((f) => f.path).sort() }),
});

beforeEach(() => {
  d.exec("DELETE FROM contracts; DELETE FROM files; DELETE FROM features; DELETE FROM sourcify_contracts; DELETE FROM cursors; DELETE FROM kv WHERE k >= 'sourcify:' AND k < 'sourcify;'");
  Object.assign(process.env, SF_ENV);
  sf.resetSourcifyState();
  Object.assign(sf.sourcifyTuning, { maxRps: 1000, backoffBaseMs: 5, backoffMaxMs: 50 });
  sfContracts.clear();
  sfCalls.length = 0;
  esCalls.length = 0;
  codeOf.clear();
  rpcMode = 'ok';
  seenBySourceAnalyzer.length = 0;
  esAnswer = () => UNVERIFIED;
});

/* ------------------------------------------------------------------ fixtures */

const SOL_FILES = {
  'contracts/Vault.sol': {
    content:
      '// SPDX-License-Identifier: MIT\npragma solidity 0.8.12;\nimport "@openzeppelin/contracts/token/ERC20/ERC20.sol";\n/// @custom:security-contact security@vault.example\ncontract Vault is ERC20 {\n  constructor() ERC20("V", "V") {}\n  function run(address t, bytes calldata d) external { (bool ok,) = t.delegatecall(d); require(ok); }\n}\n',
  },
  '@openzeppelin/contracts/token/ERC20/ERC20.sol': {
    content: '// SPDX-License-Identifier: MIT\n// OpenZeppelin Contracts (last updated v4.9.0) (token/ERC20/ERC20.sol)\npragma solidity ^0.8.0;\ncontract ERC20 { constructor(string memory, string memory) {} }\n',
  },
};
const SOL_SETTINGS = { optimizer: { enabled: true, runs: 200 }, evmVersion: 'london', outputSelection: { '*': { '*': ['abi'] } } };
const VY_FILES = {
  'contracts/Pool.vy': {
    content: '# @version 0.3.10\n@external\n@nonreentrant("lock")\ndef withdraw():\n    raw_call(msg.sender, b"", value=self.balance)\n',
  },
};
const VY_SETTINGS = { evmVersion: 'shanghai', optimize: 'gas' };
const etherscanJson = (language: string, f: object, settings: object) => `{${JSON.stringify({ language, sources: f, settings })}}`;

/** The columns both paths fill (license: Sourcify's API has no license field). */
const COMPARED = ['status', 'verified', 'name', 'language', 'compiler_raw', 'compiler_version', 'optimization', 'runs', 'evm_version', 'sources_hash', 'file_count', 'security_contact', 'is_factory', 'proxy_kind', 'implementation', 'code_hash', 'code_size'];
const pick = (r: Record<string, any>) => Object.fromEntries(COMPARED.map((k) => [k, r[k]]));

test('fallback: a multi-file Solidity contract from Sourcify is stored exactly as the Etherscan path stores it', async () => {
  const E = A('e1', 1);
  const S = A('51', 1);
  esAnswer = (_c, a) =>
    a === E
      ? { verified: true, name: 'Vault', compiler: 'v0.8.12+commit.f00d7308', optimization: true, runs: 200, evmVersion: 'london', license: 'MIT', proxy: '0', implementation: '', sourceCode: etherscanJson('Solidity', SOL_FILES, SOL_SETTINGS), abi: '[]', similarMatch: '' }
      : UNVERIFIED;
  sfContracts.set(`1:${S}`, {
    compilation: { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.12+commit.f00d7308', compilerSettings: SOL_SETTINGS, name: 'Vault', fullyQualifiedName: 'contracts/Vault.sol:Vault' },
    sources: SOL_FILES,
    deployment: { transactionHash: `0x${'cd'.repeat(32)}`, blockNumber: '19000000', transactionIndex: '4', deployer: '0x05f32b3cc3888453ff71b01135b34ff8e41263f2' },
    proxyResolution: { isProxy: false, proxyType: null, implementations: [] },
    abi: [{ type: 'function', name: 'never-asked-for' }],
  });
  queue(1, E, 5);
  queue(1, S, 5);
  assert.equal(await fetchQueued({ chainId: 1 }), 2);

  assert.equal(sfAsked(E), 0, 'Etherscan had it: Sourcify is not asked');
  assert.equal(sfAsked(S), 1);
  const req = sfCalls.find((u) => u.pathname.endsWith(S))!;
  assert.equal(req.searchParams.get('fields'), 'sources,compilation,deployment,proxyResolution', 'no abi: the core keeps none');

  const e = row(1, E);
  const s = row(1, S);
  assert.deepEqual(pick(s), pick(e));
  assert.equal(s.status, 'fetched');
  assert.equal(s.language, 'solidity');
  assert.equal(s.compiler_version, '0.8.12');
  assert.equal(s.compiler_raw, 'v0.8.12+commit.f00d7308');
  assert.equal(s.file_count, 2);
  assert.equal(s.security_contact, 'security@vault.example');
  assert.deepEqual([e.source_origin, e.source_match], ['etherscan', null]);
  assert.deepEqual([s.source_origin, s.source_match], ['sourcify', 'exact_match']);
  assert.deepEqual(files(1, S), files(1, E), 'same paths, blobs and library detection');
  const oz = { ...(files(1, S).find((f: any) => f.path.startsWith('@openzeppelin')) as Record<string, unknown>) };
  assert.deepEqual([oz.lib, oz.lib_file, oz.lib_version], ['@openzeppelin/contracts', 'token/ERC20/ERC20.sol', '4.9.0'], 'library detection');
  assert.deepEqual(features(1, S), features(1, E));
  assert.ok(features(1, S).includes('sol:delegatecall'));
  assert.deepEqual(
    seenBySourceAnalyzer.map((x) => x.address).sort(),
    [E, S].sort(),
    'source analyzers ran on both',
  );
  // The files are the blobs the Sourcify cache holds: stored once.
  const cached = JSON.parse((d.prepare('SELECT sources FROM sourcify_contracts WHERE address = ?').get(S) as { sources: string }).sources);
  assert.equal(cached['contracts/Vault.sol'], (files(1, S).find((f: any) => f.path === 'contracts/Vault.sol') as any).hash);
  const c = sf.cachedSourcifyContract(1, S);
  assert.ok(c && c !== 'not_found' && c.deployment?.deployer === '0x05f32b3cc3888453ff71b01135b34ff8e41263f2', 'the deployment is kept for features');
});

test('fallback: a Vyper contract from Sourcify gets the language, the normalized version and the features of the Etherscan path', async () => {
  const E = A('e2', 1);
  const S = A('52', 1);
  esAnswer = (_c, a) =>
    a === E
      ? { verified: true, name: 'Pool', compiler: 'vyper:0.3.10', optimization: true, runs: null, evmVersion: 'shanghai', license: 'None', proxy: '0', implementation: '', sourceCode: etherscanJson('Vyper', VY_FILES, VY_SETTINGS), abi: '', similarMatch: '' }
      : UNVERIFIED;
  sfContracts.set(`1:${S}`, {
    match: 'match',
    compilation: { language: 'Vyper', compiler: 'vyper', compilerVersion: '0.3.10+commit.91361694', compilerSettings: VY_SETTINGS, name: 'Pool', fullyQualifiedName: 'contracts/Pool.vy:Pool' },
    sources: VY_FILES,
    deployment: { transactionHash: null, blockNumber: '1', transactionIndex: '0', deployer: null },
    proxyResolution: { isProxy: false, proxyType: null, implementations: [] },
  });
  await fetchAddresses(1, [E, S], 'test');
  const s = row(1, S);
  assert.deepEqual(pick(s), pick(row(1, E)));
  assert.equal(s.language, 'vyper');
  assert.equal(s.compiler_version, '0.3.10');
  assert.equal(s.compiler_raw, 'vyper:0.3.10', "as Etherscan writes it: no '+commit' build suffix");
  assert.equal(s.optimization, 1);
  assert.equal(s.evm_version, 'shanghai');
  assert.deepEqual([s.source_origin, s.source_match], ['sourcify', 'match']);
  assert.deepEqual(files(1, S), files(1, E));
  assert.deepEqual(features(1, S), features(1, E));
  assert.ok(features(1, S).some((f) => f.startsWith('vy:')), features(1, S).join(','));
  assert.deepEqual(seenBySourceAnalyzer.find((x) => x.address === S), { address: S, language: 'vyper', paths: ['contracts/Pool.vy'] });
});

test("fallback: Sourcify's '<unknown>' name is no name, and its '<unknown>' path is kept: the same files as Etherscan's twin get the same sources_hash", async () => {
  const U = A('5c', 1);
  const E = A('5e', 1);
  const content = '# pragma version 0.4.3\n# @title Twocrypto\n@external\n@nonreentrant\ndef f():\n    pass\n';
  sfContracts.set(`1:${U}`, {
    match: 'match',
    compilation: { language: 'Vyper', compiler: 'vyper', compilerVersion: '0.4.3+commit.bff19ea2', compilerSettings: { search_paths: ['.'] }, name: '<unknown>', fullyQualifiedName: '<unknown>:<unknown>' },
    sources: { '<unknown>': { content } },
    proxyResolution: { isProxy: false, proxyType: null, implementations: [] },
  });
  // What Etherscan's getsourcecode gives for such a verification (Curve Twocrypto 0xfc99…98dc on Ethereum): standard
  // JSON whose single file is named '<unknown>', and the compiler without its build suffix.
  esAnswer = (_c, a) =>
    a === E
      ? { ...UNVERIFIED, verified: true, name: 'Twocrypto', compiler: 'vyper:0.4.3', sourceCode: etherscanJson('Vyper', { '<unknown>': { content } }, { search_paths: ['.'] }) }
      : UNVERIFIED;
  await fetchAddresses(1, [U, E], 'test');
  const r = row(1, U);
  assert.deepEqual([r.status, r.name, r.language, r.compiler_raw, r.compiler_version, r.optimization, r.evm_version, r.source_match], ['fetched', null, 'vyper', 'vyper:0.4.3', '0.4.3', null, null, 'match']);
  assert.deepEqual(
    files(1, U).map((f: any) => f.path),
    ['<unknown>'],
    "Sourcify's path, as Etherscan serves it",
  );
  assert.equal(r.sources_hash, row(1, E).sources_hash, 'identical source, identical sources_hash: "who else runs this code" finds both');
  assert.deepEqual(files(1, U), files(1, E));
  const src = ing.toEtherscanSource({
    chainId: 1,
    address: U,
    match: 'match',
    creationMatch: null,
    runtimeMatch: 'match',
    verifiedAt: null,
    matchId: '1',
    compilation: { language: 'Solidity', compiler: 'solc', compilerVersion: 'v0.8.20+commit.a1b79de6', name: '<unknown>', fullyQualifiedName: 'src/Vault.sol:Vault' },
    sources: { '<unknown>': { content: 'contract Vault {}' }, 'Vault.sol': { content: 'contract Other {}' } },
  });
  assert.equal(src?.name, 'Vault', 'the name from the fully qualified name');
  assert.equal(src?.compiler, 'v0.8.20+commit.a1b79de6', 'Solidity keeps its build, as Etherscan writes it');
  assert.deepEqual(Object.keys(JSON.parse(src!.sourceCode.slice(1, -1)).sources).sort(), ['<unknown>', 'Vault.sol'], 'every path as Sourcify has it');
  assert.equal(ing.toEtherscanSource({ chainId: 1, address: U, match: 'match', creationMatch: null, runtimeMatch: 'match', verifiedAt: null, matchId: '1', compilation: { language: 'Fe', compiler: 'fe', compilerVersion: '0.26.0', name: 'X', fullyQualifiedName: 'x.fe:X' }, sources: { 'x.fe': { content: 'x' } } }), null, 'Fe is not indexed');
});

test('fallback: a proxy Sourcify resolves to one implementation is linked to it (proxy_kind sourcify); a diamond is not', async () => {
  const P = A('53', 1);
  const IMPL = A('54', 1);
  const DIAMOND = A('55', 1);
  const base = {
    compilation: { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.20+commit.a1b79de6', compilerSettings: { optimizer: { enabled: false, runs: 200 } }, name: 'Proxy', fullyQualifiedName: 'Proxy.sol:Proxy' },
    sources: { 'Proxy.sol': { content: 'pragma solidity 0.8.20;\ncontract Proxy {}\n' } },
  };
  sfContracts.set(`1:${P}`, { ...base, proxyResolution: { isProxy: true, proxyType: 'EIP1967Proxy', implementations: [{ address: IMPL.toUpperCase().replace('0X', '0x') }] } });
  sfContracts.set(`1:${DIAMOND}`, { ...base, proxyResolution: { isProxy: true, proxyType: 'DiamondProxy', implementations: [{ address: A('56', 1) }, { address: A('57', 1) }] } });
  esAnswer = (_c, a) => (a === IMPL ? { ...UNVERIFIED, verified: true, name: 'Impl', compiler: 'v0.8.20+commit.a1b79de6', sourceCode: 'pragma solidity 0.8.20;\ncontract Impl {}\n' } : UNVERIFIED);
  queue(1, P, 9);
  queue(1, DIAMOND, 9);
  await fetchQueued({ chainId: 1, limit: 2 });
  assert.deepEqual([row(1, P).proxy_kind, row(1, P).implementation, row(1, P).optimization, row(1, P).runs], ['sourcify', IMPL, 0, 200]);
  assert.equal(status(1, IMPL), 'queued', 'the implementation is queued');
  assert.match(row(1, IMPL).discovered_via, /implementation/);
  assert.deepEqual([row(1, DIAMOND).proxy_kind, row(1, DIAMOND).implementation], [null, null]);
});

test('clones stay clones and code-less addresses stay code-less, with no Sourcify call; Etherscan-verified contracts are never asked', async () => {
  const IMPL = A('61', 1);
  const CLONE = A('62', 1);
  const EMPTY = A('63', 1);
  const VERIFIED = A('64', 1);
  codeOf.set(CLONE, cloneOf(IMPL));
  codeOf.set(EMPTY, '0x');
  esAnswer = (_c, a) => (a === VERIFIED ? { ...UNVERIFIED, verified: true, name: 'X', compiler: 'v0.8.1+commit.df193b15', sourceCode: 'contract X {}' } : UNVERIFIED);
  for (const a of [CLONE, EMPTY, VERIFIED]) queue(1, a, 50);
  assert.equal(await fetchQueued({ chainId: 1, limit: 3 }), 3);
  assert.equal(status(1, CLONE), 'clone');
  assert.equal(row(1, CLONE).implementation, IMPL);
  assert.equal(status(1, EMPTY), 'nocode');
  assert.equal(status(1, VERIFIED), 'fetched');
  assert.equal(row(1, CLONE).source_origin, null);
  assert.equal(sfCalls.length, 0);
  assert.ok(!esCalls.includes(`1:${CLONE}`), 'the clone skipped Etherscan too');
});

test('fallback: a 404 is stored as unverified and cached (fetching again asks nothing); an Etherscan failure is rescued when Sourcify has the source', async () => {
  const U = A('71', 1);
  const FAILS = A('72', 1);
  const FAILS_TOO = A('73', 1);
  sfContracts.set(`1:${FAILS}`, {
    compilation: { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.12+commit.f00d7308', compilerSettings: {}, name: 'Rescued', fullyQualifiedName: 'R.sol:Rescued' },
    sources: { 'R.sol': { content: 'contract Rescued {}' } },
  });
  esAnswer = (_c, a) => {
    if (a === U) return UNVERIFIED;
    throw new Error('etherscan contract.getsourcecode on chain 1 failed: HTTP 503');
  };
  for (const a of [U, FAILS, FAILS_TOO]) queue(1, a);
  await fetchQueued({ chainId: 1 });
  assert.equal(status(1, U), 'unverified');
  assert.equal(sf.cachedSourcifyContract(1, U), 'not_found');
  assert.deepEqual([status(1, FAILS), row(1, FAILS).name, row(1, FAILS).source_origin], ['fetched', 'Rescued', 'sourcify']);
  assert.deepEqual([status(1, FAILS_TOO), row(1, FAILS_TOO).error], ['error', 'etherscan contract.getsourcecode on chain 1 failed: HTTP 503']);
  const asked = sfCalls.length;
  d.prepare("UPDATE contracts SET status = 'queued' WHERE address = ?").run(U);
  await fetchQueued({ chainId: 1 });
  assert.equal(sfCalls.length, asked, 'the cached 404 answered');
  assert.equal(status(1, U), 'unverified');
});

test('fallback: once the daily cap (or the breaker) stops Sourcify, contracts keep Etherscan\'s answer; BLAST_SOURCIFY_FALLBACK=off asks nothing', async () => {
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '2';
  for (let i = 0; i < 4; i++) queue(1, A('81', i));
  await fetchQueued({ chainId: 1, concurrency: 1 });
  assert.equal(sfCalls.length, 1, '90% of 2 is 1 background lookup');
  for (let i = 0; i < 4; i++) assert.equal(status(1, A('81', i)), 'unverified');

  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '';
  process.env.BLAST_SOURCIFY_FALLBACK = 'off';
  for (let i = 0; i < 3; i++) queue(1, A('82', i));
  await fetchQueued({ chainId: 1 });
  assert.equal(sfCalls.length, 1);
  assert.equal(ing.sourcifyFallbackEnabled(1), false);
  process.env.BLAST_SOURCIFY_FALLBACK = '';
  process.env.BLAST_SOURCIFY = 'off';
  assert.equal(ing.sourcifyFallbackEnabled(1), false);
});

test('a chain Etherscan cannot serve: Sourcify becomes its source; its queue is walked once, each contract asked once; the rest stay queued', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => A('9a', i));
  const verified = new Set([rows[2], rows[5], rows[11]]);
  for (const a of verified)
    sfContracts.set(`137:${a}`, {
      compilation: { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.19+commit.7dd6d404', compilerSettings: {}, name: `C${a.slice(-2)}`, fullyQualifiedName: 'C.sol:C' },
      sources: { 'C.sol': { content: `contract C${a.slice(-2)} {}` } },
    });
  codeOf.set(rows[7], cloneOf(A('9b', 1)));
  rows.forEach((a, i) => queue(137, a, 100 - i));
  esAnswer = (chain) => {
    if (chain === 137) throw new EtherscanError("etherscan: no configured key's plan covers Polygon PoS (137)", true, true);
    return UNVERIFIED;
  };
  const n = await fetchQueued({ chainId: 137, batch: 4 });
  assert.equal(n, 4, 'three from Sourcify and one clone');
  for (const a of rows) {
    if (verified.has(a)) assert.deepEqual([status(137, a), row(137, a).source_origin, row(137, a).source_match], ['fetched', 'sourcify', 'exact_match'], a);
    else if (a === rows[7]) assert.equal(status(137, a), 'clone');
    else assert.equal(status(137, a), 'queued', a);
  }
  assert.ok(esCalls.length <= 4, `Etherscan was tried for the first batch only (${esCalls.length})`);
  for (const a of rows) assert.ok(sfAsked(a) <= 1, `${a} asked ${sfAsked(a)} times`);
  assert.equal(sfAsked(rows[7]), 0, 'the clone was not asked');
  assert.equal((d.prepare("SELECT COUNT(*) n FROM contracts WHERE status = 'fetching'").get() as { n: number }).n, 0, 'no claim left behind');

  const asked = sfCalls.length;
  assert.equal(await fetchQueued({ chainId: 137, batch: 4 }), 0);
  assert.equal(sfCalls.length, asked, 'a second run asks nothing: the 404s are cached');
  // The 8 rows Sourcify does not have, and the clone's implementation (queued by the clone, asked once by the walk).
  assert.equal((d.prepare("SELECT COUNT(*) n FROM contracts WHERE chain_id = 137 AND status = 'queued'").get() as { n: number }).n, 9);
  assert.equal(sfAsked(A('9b', 1)), 1);
});

/* ------------------------------------------------------------------ discovery */

const fill = (chainId: number, from: number, to: number) => {
  listing.chainId = chainId;
  for (let id = from; id <= to; id++) listing.entries.push({ matchId: id, address: A('d0', id) });
};
const cursor = (name: string) => JSON.parse((d.prepare('SELECT value FROM cursors WHERE name = ?').get(name) as { value: string } | undefined)?.value ?? 'null');
const afters = () => sfCalls.map((u) => u.searchParams.get('afterMatchId'));

test('discover newest: the first run sets both cursors; a walk cut short resumes and moves the mark only once caught up', async () => {
  listing = { chainId: 8453, entries: [] };
  fill(8453, 1, 1000);
  const first = await ing.discoverSourcify(8453, { pages: 2 });
  assert.deepEqual(first, { chainId: 8453, mode: 'newest', pages: 2, seen: 400, added: 400, caughtUp: true, done: false, aborted: false });
  assert.deepEqual(afters(), [null, '801']);
  assert.ok(sfCalls.every((u) => u.searchParams.get('limit') === '200'));
  assert.deepEqual(cursor(ing.sourcifyNewestCursor(8453)), { mark: '1000' });
  assert.equal(cursor(ing.sourcifyBackfillCursor(8453)), '601');
  assert.equal(row(8453, A('d0', 1000)).discovered_via, 'sourcify');
  assert.equal(row(8453, A('d0', 1000)).priority, 0);
  assert.equal(row(8453, A('d0', 600)), undefined);
  const c = sf.cachedSourcifyContract(8453, A('d0', 999));
  assert.ok(c && c !== 'not_found' && c.match === 'exact_match' && c.runtimeMatch === 'match' && c.matchId === '999', 'the listing primes the cache (no fields)');

  fill(8453, 1001, 1450);
  sfCalls.length = 0;
  const second = await ing.discoverSourcify(8453, { pages: 2 });
  assert.deepEqual([second.pages, second.added, second.caughtUp], [2, 400, false]);
  assert.deepEqual(cursor(ing.sourcifyNewestCursor(8453)), { mark: '1000', resume: { after: '1051', top: '1450' } });

  sfCalls.length = 0;
  const third = await ing.discoverSourcify(8453, { pages: 2 });
  assert.deepEqual([third.pages, third.added, third.seen, third.caughtUp], [1, 50, 50, true]);
  assert.deepEqual(afters(), ['1051']);
  assert.deepEqual(cursor(ing.sourcifyNewestCursor(8453)), { mark: '1450' });
  assert.equal((d.prepare("SELECT COUNT(*) n FROM contracts WHERE chain_id = 8453 AND discovered_via = 'sourcify'").get() as { n: number }).n, 850, 'nothing between runs was skipped');

  sfCalls.length = 0;
  // The shape of discoverNewest, `addresses` included (the ones this call queued: watch's discovery alerts list them).
  assert.deepEqual(await ing.discoverSourcifyNewest(8453, 'vyper', { maxPages: 3 }), { pages: 1, added: 0, caughtUp: true, aborted: false, addresses: [] }, 'the shape of discoverNewest');
  assert.deepEqual(afters(), [null]);
});

test('discover backfill: continues below the lowest seen until the listing ends; with no cursors it starts at the head and hands newest its mark', async () => {
  listing = { chainId: 8453, entries: [] };
  fill(8453, 1, 1000);
  await ing.discoverSourcify(8453, { pages: 2 });
  sfCalls.length = 0;
  const b1 = await ing.discoverSourcify(8453, { mode: 'backfill', pages: 2 });
  assert.deepEqual([b1.pages, b1.added, b1.done], [2, 400, false]);
  assert.deepEqual(afters(), ['601', '401']);
  assert.equal(cursor(ing.sourcifyBackfillCursor(8453)), '201');
  const b2 = await ing.discoverSourcify(8453, { mode: 'backfill' });
  assert.deepEqual([b2.pages, b2.added, b2.done, b2.caughtUp], [2, 200, true, true], 'a full last page, then an empty one');
  assert.equal(cursor(ing.sourcifyBackfillCursor(8453)), 'done');
  assert.equal((d.prepare("SELECT COUNT(*) n FROM contracts WHERE chain_id = 8453").get() as { n: number }).n, 1000);
  sfCalls.length = 0;
  assert.deepEqual((await ing.discoverSourcify(8453, { mode: 'backfill' })).pages, 0);
  assert.equal(sfCalls.length, 0);

  d.exec('DELETE FROM cursors; DELETE FROM contracts');
  listing = { chainId: 1, entries: [] };
  fill(1, 1, 300);
  const fresh = await ing.discoverSourcify(1, { mode: 'backfill', pages: 1 });
  assert.deepEqual([fresh.pages, fresh.added, fresh.done], [1, 200, false]);
  assert.equal(cursor(ing.sourcifyBackfillCursor(1)), '101');
  assert.deepEqual(cursor(ing.sourcifyNewestCursor(1)), { mark: '300' });
});

test('discovery budget: 5 pages per run by default, never more than 50; an abort keeps what was walked', async () => {
  listing = { chainId: 10, entries: [] };
  fill(10, 1, 20_000);
  assert.equal((await ing.discoverSourcify(10, { mode: 'backfill' })).pages, 5);
  sfCalls.length = 0;
  assert.equal((await ing.discoverSourcify(10, { mode: 'backfill', pages: 500 })).pages, 50);
  assert.equal(sfCalls.length, 50);
  assert.equal(ing.SOURCIFY_MAX_PAGES, 50);

  const ctl = new AbortController();
  const r = await ing.discoverSourcify(10, {
    mode: 'backfill',
    pages: 10,
    signal: ctl.signal,
    onProgress: (done) => {
      if (done === 2) ctl.abort(new Error('cancelled'));
    },
  });
  assert.deepEqual([r.pages, r.aborted], [2, true]);
  assert.equal(cursor(ing.sourcifyBackfillCursor(10)), String(20_000 - 1000 - 10_000 - 400 + 1), 'the cursor is where it stopped');
  await assert.rejects(ing.discoverSourcify(424242, {}), /Unknown chain id/);
});

test('job discover-sourcify: validated params, one job per chain, runs the walk', async () => {
  for (const [params, msg] of [
    [{ chainId: 'base', pages: 51 }, /pages must be a whole number from 1 to 50/],
    [{ chainId: true }, /chainId must be a chain id or name/],
    [{ chainId: 'base', backfill: 'yes' }, /backfill must be true or false/],
    [{ chainId: 'base', language: 'vyper' }, /unknown param "language"/],
    [{}, /chainId is required/],
  ] as const)
    assert.throws(() => jobs.submitJob('discover-sourcify', params), (e: Error & { status?: number }) => e.status === 400 && msg.test(e.message), JSON.stringify(params));
  listing = { chainId: 8453, entries: [] };
  fill(8453, 1, 50);
  const { id } = jobs.submitJob('discover-sourcify', { chainId: 'base', pages: '1' });
  const done = await jobs.waitForJob(id, 10_000);
  assert.equal(done.status, 'done', done.error ?? '');
  assert.deepEqual(done.params, { chainId: 8453, pages: 1 });
  // One page of 50 within a budget of one page: caught up from the head, but the end is known only from an empty page.
  assert.deepEqual(done.result, { chainId: 8453, mode: 'newest', pages: 1, seen: 50, added: 50, caughtUp: true, done: false, aborted: false });
  assert.ok(jobs.jobTypesInfo().find((t) => t.type === 'discover-sourcify')?.paramsSchema);
});

/* ------------------------------------------------------------------ the CLI, against a local server */

function runCli(args: string[], extraEnv: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  delete childEnv.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.ts'), ...args], { env: childEnv as NodeJS.ProcessEnv });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (b) => (stdout += b));
    p.stderr.on('data', (b) => (stderr += b));
    const t = setTimeout(() => p.kill(), 60_000);
    p.on('close', (status) => {
      clearTimeout(t);
      resolve({ status, stdout, stderr });
    });
  });
}

test('CLI: discover sourcify --chain base [--pages N] [--backfill]', async () => {
  const seen: { url: string; ua: string | undefined }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', ua: req.headers['user-agent'] });
    const u = new URL(req.url ?? '/', 'http://x');
    const after = u.searchParams.get('afterMatchId');
    const all = Array.from({ length: 250 }, (_, k) => 250 - k).map((i) => ({ matchId: String(i), match: 'match', creationMatch: null, runtimeMatch: 'match', verifiedAt: '2026-11-26T08:25:00Z', chainId: '8453', address: A('cc', i) }));
    const results = u.pathname === '/v2/contracts/8453' ? all.filter((x) => after === null || Number(x.matchId) < Number(after)).slice(0, Number(u.searchParams.get('limit'))) : [];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const extra = { BLAST_SOURCIFY_URL: url, BLAST_FEATURES: 'none', BLAST_SOURCIFY_RPS: '' };

  const r = await runCli(['discover', 'sourcify', '--chain', 'base', '--pages', '1'], extra);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /sourcify newest on Base: added 200 of 200 listed from 1 page\(s\); caught up \(queue: 200\)/);
  assert.equal(seen[0].url, '/v2/contracts/8453?sort=desc&limit=200');
  assert.match(seen[0].ua ?? '', /^blast-radius\/\d+\.\d+\.\d+$/);
  assert.equal(row(8453, A('cc', 250)).discovered_via, 'sourcify');

  const b = await runCli(['discover', 'sourcify', '--chain', 'base', '--backfill'], extra);
  assert.equal(b.status, 0, b.stderr);
  // A short page is not the end of the listing: an empty one is.
  assert.match(b.stderr, /sourcify backfill on Base: added 50 of 50 listed from 2 page\(s\); the listing is walked to its end \(queue: 250\)/);
  assert.equal(seen[1].url, '/v2/contracts/8453?sort=desc&limit=200&afterMatchId=51');
  assert.equal(seen[2].url, '/v2/contracts/8453?sort=desc&limit=200&afterMatchId=1');

  const bad = await runCli(['discover', 'sourcify', '--chain', 'base', '--pages', '51'], extra);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--pages must be a whole number from 1 to 50/);
  const off = await runCli(['discover', 'sourcify', '--chain', 'base'], { ...extra, BLAST_SOURCIFY: 'off' });
  assert.equal(off.status, 1);
  assert.match(off.stderr, /Sourcify is turned off \(BLAST_SOURCIFY=off\)/);
  assert.equal(seen.length, 3, 'the refused runs sent nothing');
});

/* ------------------------------------------------------------------ review fixes: discovery */

const listedCount = (chain: number) => (d.prepare("SELECT COUNT(*) n FROM contracts WHERE chain_id = ? AND discovered_via = 'sourcify'").get(chain) as { n: number }).n;

test('discovery: a malformed entry is left out, not taken for the end of the listing; newest and backfill queue every valid entry', async () => {
  listing = { chainId: 8453, entries: [] };
  fill(8453, 1, 1000);
  listing.entries.find((e) => e.matchId === 850)!.bad = true;
  const first = await ing.discoverSourcify(8453, { pages: 2 });
  assert.deepEqual([first.pages, first.added, first.done], [2, 399, false]);
  assert.equal(cursor(ing.sourcifyBackfillCursor(8453)), '601', 'backfill continues below what newest walked, not "done"');
  const back = await ing.discoverSourcify(8453, { mode: 'backfill', pages: 10 });
  assert.deepEqual([back.added, back.done], [600, true]);
  assert.equal(listedCount(8453), 999);
});

test('discovery: with a mark set, a malformed entry on the way down does not move the mark past contracts never walked', async () => {
  listing = { chainId: 8453, entries: [] };
  fill(8453, 1, 200);
  await ing.discoverSourcify(8453, { pages: 1 });
  fill(8453, 201, 1000);
  listing.entries.find((e) => e.matchId === 900)!.bad = true;
  const r = await ing.discoverSourcify(8453, { pages: 5 });
  assert.deepEqual([r.added, r.caughtUp], [799, true]);
  assert.deepEqual(cursor(ing.sourcifyNewestCursor(8453)), { mark: '1000' });
  assert.equal(listedCount(8453), 999, 'no gap between the runs');
});

test('discovery: a server that answers fewer entries than asked for (100 a page) is paged on, not taken for the end', async () => {
  listing = { chainId: 8453, entries: [], serverMax: 100 };
  fill(8453, 1, 1000);
  const first = await ing.discoverSourcify(8453, { pages: 5 });
  assert.deepEqual([first.pages, first.added, first.done], [5, 500, false]);
  const back = await ing.discoverSourcify(8453, { mode: 'backfill', pages: 10 });
  assert.deepEqual([back.pages, back.added, back.done], [6, 500, true], 'five pages of 100, then an empty one');
  assert.equal(listedCount(8453), 1000);
});

test('discovery: a page is checked, not trusted: entries past the limit are not queued, and a matchId far above the head stops nothing for good', async () => {
  const entry = (id: string, n: number) => ({ matchId: id, match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: null, chainId: '1', address: A('ef', n) });
  listing = { chainId: 1, entries: [], fixed: [entry('99999999999999999999', 1), ...Array.from({ length: 10 }, (_, i) => entry(String(1000 - i), 100 + i))] };
  assert.equal((await ing.discoverSourcify(1, { pages: 1 })).added, 11);
  assert.deepEqual(cursor(ing.sourcifyNewestCursor(1)), { mark: '99999999999999999999' }, 'an answer that could not be right');
  listing.fixed = Array.from({ length: 250 }, (_, i) => entry(String(2000 - i), 5000 + i));
  const r = await ing.discoverSourcify(1, { pages: 1 });
  assert.equal(r.added, 200, 'the head below the mark: walked again from the head, and no more than the 200 asked for');
  assert.deepEqual(cursor(ing.sourcifyNewestCursor(1)), { mark: '2000' });
  assert.equal(listedCount(1), 211);
});

test('discovery: the daily listing budget stops a walk where it is (the cursors kept, the reason said); a walk refused before its first page fails with it', async () => {
  process.env.BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY = '3';
  listing = { chainId: 8453, entries: [] };
  fill(8453, 1, 2000);
  const r = await ing.discoverSourcify(8453, { pages: 5 });
  assert.deepEqual([r.pages, r.added], [3, 600]);
  assert.match(r.stopped ?? '', /daily budget of Sourcify listing pages is used up \(3 today/);
  assert.deepEqual(cursor(ing.sourcifyNewestCursor(8453)), { mark: '2000' }, 'the first run covered the head');
  assert.equal(cursor(ing.sourcifyBackfillCursor(8453)), '1401', 'backfill continues below where it stopped');
  await assert.rejects(ing.discoverSourcify(8453, { mode: 'backfill' }), (e: any) => e.kind === 'cap' && /backfill is used up/.test(e.message) && /Parquet export/.test(e.message));
  assert.equal(sfCalls.length, 3, 'refused pages are never sent');
});

/* ------------------------------------------------------------------ review fixes: the fetch fallback */

const SOL = (name: string) => ({
  compilation: { language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.19+commit.7dd6d404', compilerSettings: {}, name, fullyQualifiedName: `C.sol:${name}` },
  sources: { 'C.sol': { content: `contract ${name} {}` } },
});

test('a chain Etherscan cannot serve: --limit N bounds the contracts asked about, and the rows past it are left for the next run, not skipped', async () => {
  const rows = Array.from({ length: 450 }, (_, i) => A('9c', i));
  rows.forEach((a) => queue(137, a, 0));
  esAnswer = (chain) => {
    if (chain === 137) throw new EtherscanError("etherscan: no configured key's plan covers Polygon PoS (137)", true, true);
    return UNVERIFIED;
  };
  await fetchQueued({ chainId: 137, limit: 3 });
  assert.equal(sfCalls.length, 3, 'three Sourcify lookups for --limit 3');
  await fetchQueued({ chainId: 137, limit: 3 });
  assert.equal(sfCalls.length, 6, 'the next run asks three more: the cached 404s cost nothing');
  assert.equal(new Set(sfCalls.map((u) => u.pathname)).size, 6, 'each contract once');
  await fetchQueued({ chainId: 137 });
  assert.equal(sfCalls.length, 450, 'without a limit every row is asked once, none skipped');
  assert.equal(new Set(sfCalls.map((u) => u.pathname)).size, 450);
});

test('when the code read fails, clones and accounts are not sent to Sourcify and the row is an error fetch --retry-errors retries (not "no code"); a contract Sourcify lists is still asked', async () => {
  const CLONE = A('c1', 1);
  const EOA = A('e0', 1);
  const LISTED = A('1d', 1);
  codeOf.set(CLONE, cloneOf(A('c2', 1)));
  codeOf.set(EOA, '0x');
  sfContracts.set(`1:${LISTED}`, SOL('Listed'));
  sf.primeSourcifyCache([{ chainId: 1, address: LISTED, match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: null, matchId: '9' }]);
  rpcMode = 'throw';
  await fetchAddresses(1, [CLONE, EOA, LISTED], 'test');
  assert.equal(sfAsked(CLONE) + sfAsked(EOA), 0, 'a clone or an account cannot be told apart without the code: not asked');
  assert.deepEqual([status(1, CLONE), status(1, EOA)], ['error', 'error']);
  assert.match(row(1, EOA).error, /contract code could not be read \(the RPC batch failed\); fetch --retry-errors fetches it again/);
  assert.deepEqual([sfAsked(LISTED), status(1, LISTED), row(1, LISTED).source_origin], [1, 'fetched', 'sourcify'], 'Sourcify is known to have it: asked');
  // One item of the batch failing ('missing response') is the same as the whole batch failing.
  const ANOTHER = A('e1', 1);
  rpcMode = 'entry-error';
  await fetchAddresses(1, [ANOTHER], 'test');
  assert.deepEqual([status(1, ANOTHER), sfAsked(ANOTHER)], ['error', 0]);
  assert.match(row(1, ANOTHER).error, /could not be read \(missing response\)/);
  // Once the code can be read, --retry-errors stores them as they are.
  rpcMode = 'ok';
  codeOf.set(ANOTHER, '0x');
  await fetchQueued({ chainId: 1, retryErrors: true });
  assert.deepEqual([status(1, CLONE), status(1, EOA), status(1, ANOTHER)], ['clone', 'nocode', 'nocode']);
});

test("a contract whose Sourcify check the day's budget stopped keeps Etherscan's answer with the check pending; a later fetch takes its source from Sourcify, without asking Etherscan again", async () => {
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '10';
  listing = { chainId: 8453, entries: [] };
  fill(8453, 1, 5);
  await ing.discoverSourcify(8453, { pages: 1 }); // queued, and the cache lists them as verified
  for (let i = 1; i <= 4; i++) sfContracts.set(`8453:${A('d0', i)}`, SOL(`C${i}`)); // the fifth is not verified after all
  const key = `sourcify:day:${new Date().toISOString().slice(0, 10)}`;
  d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, 0)').run(key, JSON.stringify({ lookups: 9, background: 9, interactive: 0, listPages: 1, listBackfill: 0, verifications: 0 }));
  await fetchQueued({ chainId: 8453 });
  for (let i = 1; i <= 5; i++) assert.deepEqual([status(8453, A('d0', i)), row(8453, A('d0', i)).source_check], ['unverified', 'sourcify-pending'], String(i));
  assert.equal(sfCalls.filter((u) => u.pathname.includes('/v2/contract/')).length, 0, 'the background budget was used up: nothing asked');
  assert.equal(ing.pendingSourcifyCount(8453), 5);
  const etherscanCalls = esCalls.length;
  d.prepare('DELETE FROM kv WHERE k = ?').run(key); // the next UTC day
  assert.equal(await fetchQueued({ chainId: 8453, limit: 2 }), 2, 'the re-check counts against --limit');
  assert.equal(ing.pendingSourcifyCount(8453), 3);
  await fetchQueued({ chainId: 8453 });
  for (let i = 1; i <= 4; i++)
    assert.deepEqual(
      [status(8453, A('d0', i)), row(8453, A('d0', i)).source_origin, row(8453, A('d0', i)).source_match, row(8453, A('d0', i)).source_check],
      ['fetched', 'sourcify', 'exact_match', null],
      String(i),
    );
  assert.deepEqual([status(8453, A('d0', 5)), row(8453, A('d0', 5)).source_check], ['unverified', null], "Sourcify said no: Etherscan's answer stands, nothing pending");
  assert.equal(esCalls.length, etherscanCalls, 'Etherscan was not asked again');
  assert.equal(ing.pendingSourcifyCount(), 0);
});

test("an Etherscan failure is not 'Etherscan has no source': the row says Etherscan could not be asked, --retry-errors asks it again, and Etherscan's own source is never replaced from Sourcify", async () => {
  const R = A('ea', 7);
  const HELD = A('ea', 8);
  sfContracts.set(`1:${R}`, SOL('Rescued'));
  sfContracts.set(`1:${HELD}`, { ...SOL('Held'), compilation: { ...SOL('Held').compilation, name: '<unknown>', fullyQualifiedName: '<unknown>:<unknown>' } });
  const fromEtherscan = (name: string) => ({ ...UNVERIFIED, verified: true, name, compiler: 'v0.8.19+commit.7dd6d404', sourceCode: `pragma solidity 0.8.19;\ncontract ${name} {}\n` });
  esAnswer = (_c, a) => (a === HELD ? fromEtherscan('Held') : UNVERIFIED);
  queue(1, HELD);
  await fetchQueued({ chainId: 1 });
  assert.deepEqual([status(1, HELD), row(1, HELD).source_origin], ['fetched', 'etherscan']);
  esAnswer = () => {
    throw new Error('etherscan contract.getsourcecode on chain 1 failed: HTTP 503');
  };
  queue(1, R);
  d.prepare("UPDATE contracts SET status = 'queued' WHERE address = ?").run(HELD); // fetched again
  await fetchQueued({ chainId: 1 });
  assert.deepEqual([status(1, R), row(1, R).name, row(1, R).source_origin, row(1, R).source_check], ['fetched', 'Rescued', 'sourcify', 'etherscan-error']);
  assert.deepEqual([status(1, HELD), row(1, HELD).name, sfAsked(HELD)], ['error', 'Held', 0], "Etherscan's source is not replaced by Sourcify's");
  esAnswer = (_c, a) => (a === R ? fromEtherscan('FromEtherscan') : a === HELD ? fromEtherscan('Held') : UNVERIFIED);
  await fetchQueued({ chainId: 1, retryErrors: true });
  assert.deepEqual([status(1, R), row(1, R).name, row(1, R).source_origin, row(1, R).source_check], ['fetched', 'FromEtherscan', 'etherscan', null], 'asked Etherscan again');
  assert.deepEqual([status(1, HELD), row(1, HELD).source_origin], ['fetched', 'etherscan']);
});
