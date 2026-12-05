/**
 * bytecode feature, against a database: the code analyzer hook (through the core fetch), the bytecode:backfill job
 * (mismatches, self-destructed code, contracts indexed without code, dropped RPC items, cancel and resume, a chain whose
 * head block cannot be read, a chain the registry does not know), the three
 * query conditions alone and combined with core conditions, partial lists, compiler inference, the result enricher,
 * and the remote signature lookup (cached, bounded, verified). No network: RPC, Etherscan and fetch are mocked.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'bytecode', featuresDir });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const engine = await import('../src/query/engine.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { etherscan } = await import('../src/sources/etherscan.ts');
const { fetchAddresses } = await import('../src/ingest/fetch.ts');
const jobs = await import('../src/core/jobs.ts');
const store = await import('../src/features/bytecode/store.ts');
const backfill = await import('../src/features/bytecode/backfill.ts');
const sigs = await import('../src/features/bytecode/signatures.ts');
const { clearExamples } = await import('../src/features/bytecode/example.ts');
const { analyzeHex } = await import('../src/features/bytecode/analyze.ts');
const reg = await import('../src/core/registry.ts');
const report = await import('../src/features/bytecode/report.ts');

/* ------------------------------------------------------------------ synthetic codes */

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** A function body: n random instructions (PUSH data from its own seed), ending in STOP. */
function body(n: number, seed: number, pushSeed = seed, mutate = 0, mutSeed = 1): string {
  const r = rng(seed);
  const rp = rng(pushSeed + 1000);
  const rm = rng(mutSeed + 5000);
  const pool = [0x01, 0x02, 0x03, 0x04, 0x10, 0x11, 0x14, 0x15, 0x16, 0x17, 0x18, 0x1b, 0x1c, 0x35, 0x51, 0x52, 0x54, 0x55, 0x80, 0x81, 0x82, 0x90, 0x91, 0x50, 0x5b, 0x33, 0x34, 0x36, 0x20];
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    let op: number;
    const data: number[] = [];
    if (r() < 0.25) {
      const k = 1 + Math.floor(r() * 4);
      op = 0x5f + k;
      for (let j = 0; j < k; j++) data.push(Math.floor(rp() * 256));
    } else op = pool[Math.floor(r() * pool.length)];
    if (mutate && rm() < mutate) out.push([0x19, 0x1a, 0x30, 0x42][Math.floor(rm() * 4)]);
    else out.push(op, ...data);
  }
  out.push(0x00);
  return Buffer.from(out).toString('hex');
}
const hex8 = (s: string) => s.replace(/^0x/, '');
/** Vyper 0.3.x: PUSH4 sel DUP2 XOR PUSH2 dest JUMPI per function, a body, optional {"vyper": [0, 3, x]} map + suffix. */
const vyper03 = (sels: string[], b: string, meta?: number) =>
  `0x5f3560e01c${sels.map((s) => `63${hex8(s)}811861000057`).join('')}${b}${meta === undefined ? '' : `a1657679706572830003${meta.toString(16).padStart(2, '0')}000b`}`;
/** Vyper 0.2.x: PUSH4 sel DUP2 EQ ISZERO PUSH2 dest JUMPI, no metadata. */
const vyper02 = (sels: string[], b: string) => `0x600436101561000d575f3560e01c${sels.map((s) => `63${hex8(s)}81141561000057`).join('')}${b}`;
/** Solidity 0.8: DUP1 PUSH4 sel EQ PUSH2 dest JUMPI per function, a body, INVALID, ipfs + solc metadata. */
const solc08 = (sels: string[], b: string, minor = 19) =>
  `0x60806040525f3560e01c${sels.map((s) => `8063${hex8(s)}1461000057`).join('')}${b}fea2646970667358221220${'ab'.repeat(32)}64736f6c63430008${minor.toString(16).padStart(2, '0')}0033`;
const clone = (target: string) => `0x363d3d373d3d3d363d73${target.slice(2)}5af43d82803e903d91602b57fd5bf3`;
const codeHash = (code: string) => crypto.createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');

const S = {
  transfer: '0xa9059cbb',
  approve: '0x095ea7b3',
  balanceOf: '0x70a08231',
  exchange: '0x3df02124',
  getDy: '0x5e0d443f',
  old: '0xa87df06c',
  multicall: '0xac9650d8',
  trusted: '0x572b6c05',
};
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const A = addr(0xa1); // verified vyper 0.3.7 pool, metadata in its bytecode
const A2 = addr(0xa2); // unverified copy: same opcodes, other constants (immutables)
const B = addr(0xb1); // unverified modified fork of A, no metadata: compiler inferred
const C = addr(0xc1); // verified vyper 0.2.15 (no metadata)
const C1 = addr(0xc2); // EIP-1167 clone of C (linked)
const C2 = addr(0xc3); // unverified, byte-identical to C
const D = addr(0xd1); // verified solc 0.8.19, multicall + ERC-2771
const E = addr(0xe1); // clone of D the index recorded without code and without its implementation link
const F = addr(0xf1); // verified, indexed with code, self-destructed since
const G = addr(0x61); // unrelated unverified code
const X = addr(0x99); // not indexed at all (an example fetched on the fly)

const poolSels = [S.transfer, S.approve, S.balanceOf, S.exchange, S.getDy];
const CODES: Record<string, string> = {
  [A]: vyper03(poolSels, body(2500, 1), 7),
  [A2]: vyper03(poolSels, body(2500, 1, 2), 7),
  [B]: vyper03(poolSels, body(2500, 1, 1, 0.004, 3)),
  [C]: vyper02([S.transfer, S.old], body(2500, 7)),
  [D]: solc08([S.multicall, S.trusted, S.transfer], body(1500, 11)),
  [F]: vyper02([S.old], body(800, 13)),
  [G]: vyper03([S.balanceOf], body(2500, 50)),
  [X]: vyper03(poolSels, body(2500, 1, 9), 7),
};
CODES[C1] = clone(C);
CODES[C2] = CODES[C];
CODES[E] = clone(D);

seedContract(d, { chain: 1, address: A, name: 'PoolA', language: 'vyper', version: '0.3.7', sources: 'SA', code: codeHash(CODES[A]) });
seedContract(d, { chain: 1, address: C, name: 'OldPool', language: 'vyper', version: '0.2.15', sources: 'SC', code: codeHash(CODES[C]) });
seedContract(d, { chain: 1, address: D, name: 'TokenERC20', language: 'solidity', version: '0.8.19', sources: 'SD', code: codeHash(CODES[D]) });
seedContract(d, { chain: 1, address: F, name: 'Gone', language: 'vyper', version: '0.2.15', sources: 'SF', code: codeHash(CODES[F]) });
for (const [a, extra] of [
  [A2, {}],
  [B, {}],
  [C1, { implementation: C, proxyKind: 'eip1167', status: 'clone' }],
  [C2, {}],
  [G, {}],
] as const)
  seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: codeHash(CODES[a]), ...extra });
// E: "verified" by an explorer's similar match, but the index's own code fetch failed: no code hash, no implementation
seedContract(d, { chain: 1, address: E, name: 'TokenERC20', language: 'solidity', version: '0.8.19', sources: 'SE', code: undefined });
d.prepare("UPDATE contracts SET name = NULL, language = NULL, compiler_version = NULL WHERE verified = 0").run();

const pool = rpc(1);
const realBatch = pool.batch;
const realBlock = pool.blockNumber;
let calls: { method: string; params: unknown[] }[] = [];
let dropOnce = new Set<string>();
function mockRpc(codes: Record<string, string>) {
  calls = [];
  pool.blockNumber = async () => 4242;
  pool.batch = async (reqs) =>
    reqs.map((r) => {
      calls.push(r);
      const a = String(r.params[0]).toLowerCase();
      if (r.method === 'eth_getCode') {
        if (dropOnce.has(a)) {
          dropOnce.delete(a);
          return { error: { code: -1, message: 'missing response' } };
        }
        return { result: codes[a] ?? '0x' };
      }
      if (r.method === 'eth_getStorageAt') return { result: `0x${'0'.repeat(64)}` };
      return { error: { code: -1, message: `not mocked: ${r.method}` } };
    });
}
function restoreRpc() {
  pool.batch = realBatch;
  pool.blockNumber = realBlock;
}
after(restoreRpc);

const q = async (query: Record<string, unknown>, opts: { allowPartial?: boolean } = {}) => engine.runQuery({ value: false, limit: 5000, ...query } as never, opts as never);
const addrs = (res: { results: { address: string }[] }) => res.results.map((r) => r.address).sort();
const ev = (res: { results: { address: string; evidence: string[] }[] }, a: string) => res.results.find((r) => r.address === a)?.evidence ?? [];

/* ------------------------------------------------------------------ tests */

test('the feature loads with its migrations, analyzer, job, conditions, enricher, routes, commands and health check', () => {
  assert.deepEqual(
    loaded.map((f) => [f.name, f.ok]),
    [['bytecode', true]],
  );
  // Routes include Function Search and the disassembly and decompiler endpoints.
  assert.deepEqual(loaded[0].registered, { routes: 7, commands: 7, conditions: 4, resultEnrichers: 1, codeAnalyzers: 1, sourceAnalyzers: 1, migrations: 5, jobs: 1, services: 1, schedules: 1, healthChecks: 1 });
  for (const t of ['bytecode_code', 'bytecode_selectors', 'bytecode_lsh', 'bytecode_addresses', 'bytecode_signatures', 'bytecode_decompiled', 'bytecode_event_signatures'])
    assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t);
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'bytecode_code_proxy_target'").get());
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'bytecode_lsh_target'").get(), 'migration 144');
});

test('before any analysis, bytecode conditions refuse to return a list that would be partial (422), or flag it', async () => {
  await assert.rejects(q({ selectors: [S.transfer] }), (e: Error & { status?: number }) => e.status === 422 && /not analyzed yet/.test(e.message) && /bytecode backfill/.test(e.message));
  const res = await q({ selectors: [S.transfer] }, { allowPartial: true });
  assert.equal((res as { partial?: boolean }).partial, true);
  assert.ok(res.warnings.some((w) => /not analyzed yet/.test(w)));
  assert.equal(res.results.length, 0);
});

test('the code analyzer runs inside the core fetch: one analysis per distinct code, features per address', async () => {
  const V = addr(0x7001);
  const K = addr(0x7002);
  const codes = { [V]: CODES[A], [K]: clone(V) };
  mockRpc(codes);
  const es = etherscan(1);
  const realSource = es.getSourceCode;
  es.getSourceCode = async () => ({ verified: false, name: '', compiler: '', optimization: null, runs: null, evmVersion: '', license: '', proxy: '0', implementation: '', sourceCode: '', abi: '', similarMatch: '' }) as never;
  try {
    await fetchAddresses(1, [V, K]);
  } finally {
    es.getSourceCode = realSource;
    restoreRpc();
  }
  const v = store.getAddress(1, V)!;
  assert.deepEqual([v.status, v.source, v.code_hash], ['ok', 'fetch', codeHash(CODES[A])]);
  const row = store.getCode(v.code_hash!)!;
  assert.deepEqual([row.meta_compiler, row.meta_version, row.dispatch, row.selector_count], ['vyper', '0.3.7', 'vyper-linear', 5]);
  assert.ok(row.minhash && row.blob, 'signature and code blob stored');
  const feats = (a: string) => (d.prepare("SELECT feature FROM features WHERE address = ? AND feature LIKE 'code:%' ORDER BY feature").all(a) as { feature: string }[]).map((f) => f.feature);
  assert.deepEqual(feats(V), ['code:vyper:0.3.7']);
  assert.deepEqual(feats(K), [], 'the clone itself only delegates: no code:* rows of its own (it is judged by its implementation)');
  assert.equal(store.getCode(codeHash(clone(V)))?.proxy, 'eip1167');
  // a known code is not analyzed again
  const before = row.analyzed_at;
  store.analyzeFetched(1, addr(0x7003), CODES[A], codeHash(CODES[A]));
  assert.equal(store.getCode(codeHash(CODES[A]))!.analyzed_at, before);
  assert.equal(store.getAddress(1, addr(0x7003))?.status, 'ok');
  // empty code from the core (no code, or its eth_getCode failed) is recorded as 'empty', not as a settled check:
  // the backfill (and its schedule) verifies it
  store.analyzeFetched(1, addr(0x7003), '0x', null);
  assert.deepEqual([store.getAddress(1, addr(0x7003))?.status, store.getAddress(1, addr(0x7003))?.code_hash], ['empty', null]);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM features WHERE address = ? AND feature LIKE 'code:%'").get(addr(0x7003))!.n, 0);
  // leave the index as the other tests expect it
  for (const a of [V, K, addr(0x7003)]) for (const t of ['bytecode_addresses', 'features', 'contracts']) d.prepare(`DELETE FROM ${t} WHERE address = ?`).run(a);
});

test('bytecode:backfill checks every fetched contract: ok, self-destructed, indexed without code, dropped items retried', async () => {
  const codes = { ...CODES, [F]: '0x' }; // F self-destructed after it was indexed
  dropOnce = new Set([A, G]); // the provider drops these items once (rate limit): they are asked again
  mockRpc(codes);
  try {
    const id = jobs.startJob('bytecode:backfill', { chainId: 'ethereum', limit: '3' });
    const first = await jobs.waitForJob(id, 20_000);
    assert.equal(first.status, 'done', first.error ?? '');
    const r1 = first.result as { chains: { checked: number; retried: number; block: number }[]; remaining: number; remainingNote: string };
    assert.equal(r1.chains[0].checked, 3, 'limit');
    assert.equal(r1.chains[0].block, 4242);
    // What is left, in the job result, for the ops feature's doctor and dataset export (docs/features/ops.md).
    assert.equal(r1.remaining, 7, 'the backlog after the run, every chain');
    assert.equal(r1.remainingNote, 'indexed contracts not checked yet: their code:* features are not written yet');
    const rest = await jobs.waitForJob(jobs.startJob('bytecode:backfill', {}), 20_000);
    assert.equal(rest.status, 'done', rest.error ?? '');
    const r = rest.result as { chains: { checked: number; ok: number; nocode: number; destroyed: number; foundCode: number; errors: number }[]; inferred: number; remaining: number };
    assert.equal(r.chains[0].checked, 7, 'resumes: only the ones the first run did not check');
    assert.equal(r.chains[0].errors, 0);
    assert.equal(r.remaining, 0, 'nothing left');
  } finally {
    restoreRpc();
    dropOnce = new Set();
  }
  const status = Object.fromEntries((d.prepare("SELECT address, status FROM bytecode_addresses WHERE address NOT LIKE '0x0000000000000000000000000000000000007%'").all() as { address: string; status: string }[]).map((x) => [x.address, x.status]));
  assert.equal(status[F], 'nocode');
  assert.equal(status[E], 'mismatch', 'indexed without code, but there is code');
  for (const a of [A, A2, B, C, C1, C2, D, G]) assert.equal(status[a], 'ok', a);
  assert.equal(store.getAddress(1, E)!.code_hash, codeHash(CODES[E]));
  assert.equal(backfill.pendingCount(1), 0);
  assert.deepEqual(store.coverage(1), { unanalyzed: 0, unchecked: 0, stale: 0 });
  // E's clone code points at D: a "verified" contract whose real code is a minimal proxy
  assert.equal(store.getCode(codeHash(CODES[E]))!.proxy_target, D);
  // the inference pass gave B (no metadata, unverified) A's compiler
  const b = store.getCode(codeHash(CODES[B]))!;
  assert.deepEqual([b.inferred_compiler, b.inferred_version, b.inferred_from], ['vyper', '0.3.7', codeHash(CODES[A])]);
  assert.ok(b.inferred_similarity! >= 0.9);
  // a third run has nothing to do and makes no RPC call
  mockRpc(codes);
  try {
    const again = await backfill.runBackfill({}, { log: () => {}, progress: () => {}, signal: new AbortController().signal });
    assert.equal(again.chains[0].checked, 0);
    assert.equal(calls.filter((c) => c.method === 'eth_getCode').length, 0);
  } finally {
    restoreRpc();
  }
});

test('backfill: cancel stops between batches, force re-checks everything, bad params are refused', async () => {
  mockRpc({ ...CODES, [F]: '0x' });
  try {
    const ac = new AbortController();
    const r = await backfill.runBackfill({ force: true }, { log: () => {}, progress: (_d, _t, note) => (/checked/.test(note ?? '') ? ac.abort() : undefined), signal: ac.signal }, { batch: 2 });
    assert.equal(r.aborted, true);
    assert.ok(r.chains[0].checked < 10);
    const all = await backfill.runBackfill({ force: true }, { log: () => {}, progress: () => {}, signal: new AbortController().signal });
    assert.equal(all.chains[0].checked, 10);
    assert.ok(all.reanalyzed >= 9, 'force re-analyzes stored codes from their blobs (no RPC for that)');
  } finally {
    restoreRpc();
  }
  assert.throws(() => jobs.submitJob('bytecode:backfill', { limit: 0 }), /limit must be a whole number/);
  assert.throws(() => jobs.submitJob('bytecode:backfill', { force: 'yes' }), /force must be true or false/);
  assert.throws(() => jobs.submitJob('bytecode:backfill', { chainId: 'atlantis' }), /chain/i);
  assert.throws(() => jobs.submitJob('bytecode:backfill', { sneaky: 1 }), /unknown param/);
});

test('selectors: alone (all / any, hex or signature), and narrowing a core condition', async () => {
  const all = await q({ selectors: ['transfer(address,uint256)', S.exchange] });
  assert.deepEqual(addrs(all), [A, A2, B].sort());
  assert.match(ev(all, A).join(' '), /has transfer\(address,uint256\), exchange\(int128,int128,uint256,uint256\)/);
  const any = await q({ selectors: [S.old], selectorsMode: 'any' });
  assert.deepEqual(addrs(any), [C, C1, C2].sort(), 'C1 (clone) and C2 (byte-identical) come through the core expansion');
  assert.equal(any.results.find((r) => r.address === C1)?.match, 'clone');
  const unlinked = await q({ selectors: ['multicall(bytes[])', 'isTrustedForwarder(address)'] });
  assert.deepEqual(addrs(unlinked), [D, E].sort(), 'E: a clone of D the index never linked, found through its bytecode');
  assert.match(ev(unlinked, E).join(' '), /minimal proxy of 0x0000…00d1 \(not linked in the index\)/);
  const narrowed = await q({ language: 'vyper', compiler: '0.3.7', selectors: [S.transfer] });
  assert.deepEqual(addrs(narrowed), [A]);
  await assert.rejects(q({ selectors: Array.from({ length: 33 }, (_, i) => `0x${(i + 1).toString(16).padStart(8, '0')}`) }), /at most 32/);
  await assert.rejects(q({ selectors: ['transfer'] }), /neither 0x followed by 8 hex digits nor a function signature/);
  await assert.rejects(q({ selectors: [S.transfer], selectorsMode: 'some' }), /"all" or "any"/);
});

test('similarTo: modified forks and unverified copies, through a proxy example, and narrowing a core condition', async () => {
  clearExamples();
  const res = await q({ similarTo: A });
  assert.deepEqual(addrs(res), [A, A2, B].sort());
  assert.deepEqual(ev(res, A), ['bytecode identical to 0x0000…00a1']);
  assert.match(ev(res, A2)[0], /^bytecode 100% similar to 0x0000…00a1$/, 'only constants differ');
  assert.match(ev(res, B)[0], /^bytecode (8[5-9]|9\d)% similar to 0x0000…00a1$/);
  const strict = await q({ similarTo: A, similarity: 0.99 });
  assert.deepEqual(addrs(strict), [A, A2].sort());
  const viaClone = await q({ similarTo: C1 });
  assert.deepEqual(addrs(viaClone), [C, C1, C2].sort(), 'a clone example is compared through its implementation');
  const narrowed = await q({ language: 'vyper', compiler: '0.2.15 || 0.3.7', similarTo: A });
  assert.deepEqual(addrs(narrowed), [A]);
  await assert.rejects(q({ similarTo: A, similarity: 0.3 }), /similarity: a number from 0.5 to 1/);
  await assert.rejects(q({ similarTo: '0x1234' }), /similarTo: not an address/);
});

test('similarTo: an example that is not indexed is fetched once by RPC, analyzed in memory only, and remembered', async () => {
  clearExamples();
  mockRpc(CODES);
  const codesBefore = d.prepare('SELECT COUNT(*) n FROM bytecode_code').get()!.n;
  const lshBefore = d.prepare('SELECT COUNT(*) n FROM bytecode_lsh').get()!.n;
  try {
    const res = await q({ similarTo: X });
    assert.deepEqual(addrs(res), [A, A2, B].sort(), 'X itself is not indexed, so it is not in the list');
    assert.match(ev(res, A)[0], /^bytecode 100% similar to 0x0000…0099$/, 'exact Jaccard from the in-memory code');
    const fetched = calls.filter((c) => c.method === 'eth_getCode').length;
    assert.equal(fetched, 1);
    await q({ similarTo: X, similarity: 0.9 });
    assert.equal(calls.filter((c) => c.method === 'eth_getCode').length, 1, 'memoized');
    // a query is not a write: nothing about a contract outside the index is stored (no code, signature, LSH bands,
    // selectors or blob), so callers cannot grow the database or plant code that later lends its compiler
    assert.equal(store.getCode(codeHash(CODES[X])), undefined, 'the example code is not stored');
    assert.equal(d.prepare('SELECT COUNT(*) n FROM bytecode_code').get()!.n, codesBefore);
    assert.equal(d.prepare('SELECT COUNT(*) n FROM bytecode_lsh').get()!.n, lshBefore);
    assert.equal(store.getAddress(1, X), undefined, 'and no address row for a contract that is not indexed');
    // as a filter too (with a core condition), compared exactly against the in-memory example
    const narrowed = await q({ language: 'vyper', compiler: '0.3.7', similarTo: X });
    assert.deepEqual(addrs(narrowed), [A]);
    assert.match(ev(narrowed, A).join(' '), /bytecode 100% similar to 0x0000…0099/);
  } finally {
    restoreRpc();
  }
  clearExamples();
  mockRpc({});
  try {
    await assert.rejects(q({ similarTo: addr(0x98) }), (e: Error & { status?: number }) => /has no code/.test(e.message) && e.status === 404);
  } finally {
    restoreRpc();
  }
});

test('bytecodeCompiler: metadata, verified twins, inferred forks, unlinked clones; filter with a core condition', async () => {
  const v37 = await q({ bytecodeCompiler: 'vyper:0.3.7' });
  assert.deepEqual(addrs(v37), [A, A2, B].sort());
  assert.deepEqual(ev(v37, A2), ['bytecode metadata: vyper 0.3.7']);
  assert.match(ev(v37, B)[0], /^vyper 0\.3\.7 inferred: bytecode 9\d% similar to verified 0x0000…00a1 \(no compiler metadata\)$/);
  const v215 = await q({ bytecodeCompiler: 'vyper:0.2.15 || 0.2.16 || 0.3.0' });
  assert.deepEqual(addrs(v215), [C, C1, C2, F].sort(), 'F still counts, as for the core compiler condition, with a note that its code is gone');
  assert.deepEqual(ev(v215, F).slice(-1), ['no code at this address any more (checked at block 4242): self-destructed']);
  assert.match(ev(v215, C)[0], /vyper 0\.2\.15 \(verified source; no version in the bytecode metadata\)/);
  const sol = await q({ bytecodeCompiler: 'solc:^0.8.0' });
  assert.deepEqual(addrs(sol), [D, E].sort());
  const core = await q({ compiler: '0.3.7', language: 'vyper' });
  assert.deepEqual(addrs(core), [A], 'the core compiler condition sees only the verified contract');
  const narrowed = await q({ language: 'vyper', compiler: '>=0.2.0', bytecodeCompiler: 'vyper:>=0.3.0' });
  assert.deepEqual(addrs(narrowed), [A], 'the core compiler condition (verified C, A, F) narrowed by the bytecode compiler');
  const byFeature = await q({ features: ['code:vyper:0.3.7'], bytecodeCompiler: 'vyper:>=0.3.0' });
  assert.ok(addrs(byFeature).includes(A) && addrs(byFeature).every((a) => [A, A2].includes(a)), 'A (and A2 once the core searches unverified code:* features)');
  await assert.rejects(q({ bytecodeCompiler: 'rust:1.0' }), /should look like "vyper:/);
  await assert.rejects(q({ bytecodeCompiler: 'vyper:>=banana' }), /bytecodeCompiler: Bad version comparator/);
  const kindOnly = await q({ bytecodeCompiler: 'solidity' });
  assert.deepEqual(addrs(kindOnly), [D, E].sort(), '"solidity" alone means any solc version');
});

test('code:* features land in the core features table for verified and unverified contracts', () => {
  const f = (a: string) => (d.prepare("SELECT feature FROM features WHERE address = ? AND feature LIKE 'code:%' ORDER BY feature").all(a) as { feature: string }[]).map((x) => x.feature);
  assert.deepEqual(f(A2), ['code:vyper:0.3.7']);
  assert.deepEqual(f(D), ['code:solc:0.8.19']);
  assert.deepEqual(f(C1), [], 'a minimal proxy has no code:* rows of its own: its DELEGATECALL shell says nothing about what it runs');
  assert.deepEqual(f(F), [], 'no code, no code features');
});

test('the core features condition and code:* features: verified rows today, unverified too with core.patch', async (t) => {
  const res = await q({ features: ['code:vyper:0.3.7'] });
  assert.ok(addrs(res).includes(A));
  if (!addrs(res).includes(A2)) {
    t.skip('the core features condition still searches verified contracts only (see core.patch: engine.ts sourceMatches)');
    return;
  }
  assert.deepEqual(addrs(res), [A, A2].sort(), 'with the patch, the unverified copy (metadata vyper 0.3.7) is found by the core condition');
});

test('the result enricher adds the bytecode compiler (and where it comes from) to each row', async () => {
  const res = await q({ bytecodeCompiler: 'vyper:0.3.7' });
  const b = res.results.find((r) => r.address === B)!.extras.bytecode as Record<string, unknown>;
  assert.equal(b.compiler, 'vyper 0.3.7');
  assert.equal(b.compilerSource, 'inferred');
  assert.ok((b.similarity as number) >= 0.9);
  const a2 = res.results.find((r) => r.address === A2)!.extras.bytecode as Record<string, unknown>;
  assert.deepEqual([a2.compiler, a2.compilerSource, a2.selectors], ['vyper 0.3.7', 'metadata', 5]);
  const clones = await q({ selectors: [S.old], selectorsMode: 'any' });
  const c1 = clones.results.find((r) => r.address === C1)!.extras.bytecode as Record<string, unknown>;
  assert.deepEqual([c1.compiler, c1.compilerSource, c1.via], ['vyper 0.2.15', 'verified', C], 'a clone reports its implementation');
});

test('similarity search: LSH candidates confirmed exactly, best first', () => {
  const a = store.getCode(codeHash(CODES[A]))!;
  const { list, candidates } = store.similarCodes(a, 0.5);
  assert.ok(candidates >= 2);
  assert.deepEqual(
    list.slice(0, 2).map((s) => s.codeHash),
    [codeHash(CODES[A2]), codeHash(CODES[B])],
  );
  assert.equal(list.find((s) => s.codeHash === codeHash(CODES[X])), undefined, 'the not-indexed example of a query was never stored');
  assert.ok(list.every((s) => s.exact && s.similarity >= 0.5));
  assert.equal(list.find((s) => s.codeHash === codeHash(CODES[G])), undefined, 'unrelated code is not similar');
});

test('remote signature lookup: opt-in, batched, verified, cached (names forever, unknown for a day), bounded', async () => {
  const realFetch = globalThis.fetch;
  const asked: string[][] = [];
  globalThis.fetch = (async (url: string) => {
    const u = new URL(url);
    const list = (u.searchParams.get('function') ?? '').split(',');
    asked.push(list);
    const fn: Record<string, unknown> = {};
    for (const s of list)
      fn[s] =
        s === '0x12345678'
          ? [{ name: 'evil()' }, { name: 'set_trigger(uint256)' }] // only names that hash to the selector are kept
          : s === '0x3e6f8b5c'
            ? [{ name: '<script>' }]
            : [];
    return new Response(JSON.stringify({ ok: true, result: { function: fn, event: {} } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const want = [0xa9059cbb, 0x12345678, 0x3e6f8b5c, 0xdeadbeef];
    const r = await sigs.lookupRemote(want);
    assert.deepEqual(r, { asked: 3, named: 0, failed: 0 }, 'transfer is built in; nothing here hashes right');
    assert.equal(asked.length, 1);
    assert.ok(!asked[0].includes('0xa9059cbb'));
    const again = await sigs.lookupRemote(want);
    assert.equal(again.asked, 0, 'unknown answers are cached for a day');
    d.prepare('UPDATE bytecode_signatures SET fetched_at = fetched_at - 90000').run();
    const many = Array.from({ length: 150 }, (_, i) => 0x10000000 + i);
    const bounded = await sigs.lookupRemote(many, { max: 100 });
    assert.equal(bounded.asked, 100);
    assert.equal(asked.slice(1).reduce((n, l) => n + l.length, 0), 100);
    assert.ok(asked.slice(1).every((l) => l.length <= sigs.LOOKUP_BATCH));
  } finally {
    globalThis.fetch = realFetch;
  }
  // a name that does hash to its selector is kept and served from the cache
  const claim = sigs.parseSelectorInput('claim_tokens()')!;
  const claimHex = `0x${claim.toString(16).padStart(8, '0')}`;
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, result: { function: { [claimHex]: [{ name: 'claim_tokens()' }, { name: 'nope()' }] } } }), { status: 200 })) as typeof fetch;
  try {
    const got = await sigs.lookupRemote([claim]);
    assert.deepEqual(got, { asked: 1, named: 1, failed: 0 });
    assert.deepEqual(sigs.namesFor([claim]).get(claim), { names: ['claim_tokens()'], source: 'sourcify-4byte' }, 'labelled by where it came from');
  } finally {
    globalThis.fetch = realFetch;
  }
  // Rows stored before the label keep their old one.
  d.prepare("UPDATE bytecode_signatures SET source = 'openchain' WHERE selector = ?").run(claim);
  assert.equal(sigs.namesFor([claim]).get(claim)?.source, 'openchain');
  assert.equal(sigs.sourceLabel('https://api.openchain.xyz/signature-database/v1/lookup'), 'api.openchain.xyz');
  // The Sourcify client's descriptive User-Agent, no redirects; a 429 stops the batch until its Retry-After.
  const seen: { ua: string | null; redirect: string | undefined }[] = [];
  let status = 429;
  globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
    seen.push({ ua: new Headers(init?.headers).get('user-agent'), redirect: init?.redirect });
    return new Response(status === 200 ? JSON.stringify({ ok: true, result: { function: {} } }) : 'slow down', { status, headers: { 'retry-after': '120' } });
  }) as typeof fetch;
  try {
    const many = Array.from({ length: 90 }, (_, i) => 0x20000000 + i);
    const r1 = await sigs.lookupRemote(many);
    assert.deepEqual([r1.asked, r1.failed, seen.length], [90, 90, 1], 'the first 429 stops the batch loop: one request, not three');
    const { sourcifyStatus } = await import('../src/sources/sourcify.ts');
    assert.equal(seen[0].ua, sourcifyStatus().userAgent, 'the Sourcify client’s descriptive User-Agent, not Node’s');
    assert.equal(seen[0].redirect, 'manual', 'a redirect is never followed');
    status = 200;
    const r2 = await sigs.lookupRemote(many);
    assert.deepEqual([r2.failed, seen.length], [90, 1], 'within Retry-After nothing is asked');
    sigs.resetSignatureBackoff();
    const r3 = await sigs.lookupRemote(many);
    assert.deepEqual([r3.failed, seen.length > 1], [0, true]);
    status = 302;
    sigs.resetSignatureBackoff();
    d.prepare('DELETE FROM bytecode_signatures WHERE selector >= ? AND selector < ?').run(0x20000000, 0x20000000 + 90);
    const r4 = await sigs.lookupRemote(many.slice(0, 1));
    assert.deepEqual(r4, { asked: 1, named: 0, failed: 1 }, 'a 3xx answer is a failure, not followed');
  } finally {
    globalThis.fetch = realFetch;
    sigs.resetSignatureBackoff();
  }
  globalThis.fetch = (async () => {
    throw new Error('offline');
  }) as typeof fetch;
  try {
    const failed = await sigs.lookupRemote([0xfeedface]);
    assert.deepEqual(failed, { asked: 1, named: 0, failed: 1 });
    assert.equal(d.prepare('SELECT 1 FROM bytecode_signatures WHERE selector = ?').get(0xfeedface), undefined, 'failures are not cached');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sigs.namesFor([0xa9059cbb]).get(0xa9059cbb), { names: ['transfer(address,uint256)'], source: 'builtin' });
});

test('analysis helpers agree with the stored rows', () => {
  const a = analyzeHex(CODES[D]);
  const row = store.getCode(codeHash(CODES[D]))!;
  assert.equal(row.selector_count, a.selectors.length);
  assert.deepEqual(store.selectorsOf(row.id), a.selectors);
  assert.equal(store.verifiedCompiler(codeHash(CODES[C]))?.version, '0.2.15');
  assert.deepEqual(store.compilerOf(store.getCode(codeHash(CODES[C1]))!), null, 'a minimal proxy has no compiler of its own');
});

/* ------------------------------------------------------------------ fixes after review */

const quiet = () => ({ log: () => {}, progress: () => {}, signal: new AbortController().signal });
const bytesOf = (code: string) => Uint8Array.from(Buffer.from(code.slice(2), 'hex'));
const forget = (...list: string[]) => {
  for (const a of list) for (const t of ['bytecode_addresses', 'features', 'contracts', 'valuations']) d.prepare(`DELETE FROM ${t} WHERE address = ?`).run(a);
};

test('an address the index recorded without code is a warning, not a partial list, until the backfill (and its schedule) settles it', async () => {
  const Z = addr(0xdead);
  seedContract(d, { chain: 1, address: Z, name: '', verified: 0, status: 'nocode', code: undefined });
  store.analyzeFetched(1, Z, '0x', null); // what the core's fetch hands over: no code, or a failed eth_getCode
  assert.equal(store.getAddress(1, Z)?.status, 'empty');
  assert.deepEqual(store.coverage(1), { unanalyzed: 0, unchecked: 1, stale: 0 });
  for (const query of [{ selectors: [S.transfer] }, { similarTo: A }, { bytecodeCompiler: 'vyper:0.3.7' }, { bytecodeFlags: ['selfdestruct'] }]) {
    const res = await q(query);
    assert.equal(res.partial, false, JSON.stringify(query));
    assert.equal(res.warnings.filter((w) => /1 indexed contract\(s\) on Ethereum were recorded without bytecode/.test(w)).length, 1, 'one note per chain and query');
  }
  // code the index recorded but nobody analyzed is still a gap: the list would be partial
  const P = addr(0x7777);
  seedContract(d, { chain: 1, address: P, name: '', verified: 0, status: 'unverified', code: 'ab'.repeat(32) });
  await assert.rejects(q({ selectors: [S.transfer] }), (e: Error & { status?: number }) => e.status === 422 && /1 indexed contract\(s\) on Ethereum have bytecode that is not analyzed yet/.test(e.message));
  forget(P);
  // an analysis made by an older analyzer is a warning until the backfill re-analyzes it from its stored code
  d.prepare('UPDATE bytecode_code SET version = 1 WHERE code_hash = ?').run(codeHash(CODES[G]));
  const stale = await q({ selectors: [S.transfer] });
  assert.ok(stale.warnings.some((w) => /1 code\(s\) that contracts on Ethereum run were analyzed by an older version of the analyzer/.test(w)));
  // the server runs the backfill on a schedule; what it submits checks the address (no code there, settled) and
  // re-analyzes the stale code without RPC
  const sch = reg.schedules().find((x) => x.id === 'bytecode:pending')!;
  assert.deepEqual([sch.job, sch.everyMs, sch.params], ['bytecode:backfill', 600_000, { limit: 2000 }]);
  assert.deepEqual(backfill.validateParams(sch.params as Record<string, unknown>), []);
  mockRpc(CODES);
  try {
    const r = await backfill.runBackfill(sch.params as never, quiet());
    assert.deepEqual([r.chains[0].checked, r.chains[0].nocode, r.reanalyzed], [1, 1, 1]);
    assert.equal(calls.filter((c) => c.method === 'eth_getCode').length, 1, 'only the pending address');
  } finally {
    restoreRpc();
  }
  assert.equal(store.getAddress(1, Z)?.status, 'nocode');
  assert.deepEqual(store.coverage(1), { unanalyzed: 0, unchecked: 0, stale: 0 });
  const after = await q({ selectors: [S.transfer] });
  assert.ok(!after.warnings.some((w) => /recorded without bytecode/.test(w)));
  // a filter says the same about such a candidate (a core condition found it)
  store.analyzeFetched(1, Z, '0x', null);
  const filtered = await q({ sameCodeAs: A, selectors: [S.transfer] } as never);
  assert.equal(filtered.partial, false);
  forget(Z);
});

/** The daily re-check of every inference ran just now: backfill runs infer the due codes only. */
const recentFullPass = (at = Math.floor(Date.now() / 1000)) => d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, 0)').run(backfill.INFER_FULL_KEY, JSON.stringify(at));
const kvValue = (k: string) => (d.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v;
/** Store "nothing similar enough" for a code, inferred at `at` (0: marked due). */
const storeNothing = (id: number, at: number) =>
  d.prepare('UPDATE bytecode_code SET inferred_compiler = NULL, inferred_version = NULL, inferred_from = NULL, inferred_similarity = NULL, inferred_at = ? WHERE id = ?').run(at, id);
const inferredAt = (code: string) => store.getCode(codeHash(code))!.inferred_at;
/** Check every pending contract (the fixtures' codes, '0x' for anything else), so a `limit: 1` run checks the next one. */
const settleAll = async () => {
  mockRpc(CODES);
  try {
    await backfill.runBackfill({}, quiet());
  } finally {
    restoreRpc();
  }
};

test('compiler inference: "nothing similar" is asked again once similar reference code is indexed (an unverified copy analyzed before its original)', async () => {
  const sels = [S.balanceOf, S.approve];
  const U = addr(0x7101); // unverified copy without metadata: analyzed first
  const V = addr(0x7102); // its original, metadata vyper 0.3.9: indexed later
  const codeU = vyper03(sels, body(2500, 77, 77, 0.004, 5));
  const codeV = vyper03(sels, body(2500, 77), 9);
  seedContract(d, { chain: 1, address: U, name: '', verified: 0, status: 'unverified', code: codeHash(codeU) });
  store.analyzeFetched(1, U, codeU, codeHash(codeU));
  assert.equal(store.inferCompiler(store.getCode(codeHash(codeU))!), null, 'nothing similar with a compiler yet');
  const none = await q({ bytecodeCompiler: 'vyper:0.3.9' });
  assert.ok(!addrs(none).includes(U));
  assert.ok(inferredAt(codeU)! > 0, '"nothing" is stored, and not due');
  // the original arrives (a code with a metadata version: a reference): the copy's inference is marked due, and found
  seedContract(d, { chain: 1, address: V, name: '', verified: 0, status: 'unverified', code: codeHash(codeV) });
  store.analyzeFetched(1, V, codeV, codeHash(codeV));
  assert.equal(inferredAt(codeU), 0, 'storing similar code with a metadata version marks the copy due');
  const found = await q({ bytecodeCompiler: 'vyper:0.3.9' });
  assert.deepEqual(addrs(found), [U, V].sort());
  assert.match(ev(found, U)[0], /^vyper 0\.3\.9 inferred: bytecode 9\d% similar to 0x0000…7102 \(no compiler metadata\)$/);
  const u = store.getCode(codeHash(codeU))!;
  assert.deepEqual([u.inferred_compiler, u.inferred_version, u.inferred_from], ['vyper', '0.3.9', codeHash(codeV)], 'the new answer is stored');
  assert.ok(u.inferred_at! > 0, 'and is not due any more');
  // a stored "nothing" that no reference marked since is trusted (no work per query) ...
  storeNothing(u.id, 1);
  assert.ok(!addrs(await q({ bytecodeCompiler: 'vyper:0.3.9' })).includes(U));
  // ... until a similar reference marks it: then the condition asks again
  assert.equal(store.markReference(store.getCode(codeHash(codeV))), 1, 'one inference marked: the copy');
  assert.ok(addrs(await q({ bytecodeCompiler: 'vyper:0.3.9' })).includes(U));
  // and the backfill's next run re-infers a marked one, without the daily re-check of every code
  storeNothing(u.id, 0);
  recentFullPass();
  mockRpc(CODES);
  try {
    const r = await backfill.runBackfill({}, quiet());
    assert.equal(r.inferFull, false, 'only the due codes');
    assert.ok(r.inferChecked >= 1 && r.inferred >= 1, JSON.stringify(r));
  } finally {
    restoreRpc();
  }
  assert.equal(store.getCode(codeHash(codeU))!.inferred_version, '0.3.9');
  // a verified contract with code is a reference too: the source analyzer marks what its code can change, no more
  storeNothing(u.id, 1);
  const analyzer = reg.sourceAnalyzers().find((x) => x.id === 'bytecode')!;
  analyzer.analyze({ chainId: 1, address: A, files: [], language: 'vyper', analysis: {} as never });
  assert.equal(inferredAt(codeU), 1, 'verified source for code that is not similar marks nothing');
  analyzer.analyze({ chainId: 1, address: V, files: [], language: 'vyper', analysis: {} as never });
  assert.equal(inferredAt(codeU), 0, 'verified source for the similar code marks the copy');
  forget(U, V);
});

test('compiler inference: a verified original analyzed later by the backfill (no metadata) is a new reference too', async () => {
  const sels = [S.getDy, S.exchange];
  const U2 = addr(0x7111); // unverified copy, no metadata, analyzed first
  const V2 = addr(0x7112); // verified vyper 0.2.16 original without metadata, indexed but analyzed later by the backfill
  const W2 = addr(0x7113); // the control: an unverified code like V2 (no metadata, not verified) lends nothing
  const codeU2 = vyper02(sels, body(2500, 66, 66, 0.004, 9));
  const codeV2 = vyper02(sels, body(2500, 66));
  seedContract(d, { chain: 1, address: U2, name: '', verified: 0, status: 'unverified', code: codeHash(codeU2) });
  store.analyzeFetched(1, U2, codeU2, codeHash(codeU2));
  assert.equal(store.inferCompiler(store.getCode(codeHash(codeU2))!), null);
  const u2 = store.getCode(codeHash(codeU2))!;
  const reset = () => {
    storeNothing(u2.id, 1);
    recentFullPass();
  };
  // control: the same code, but run by an unverified contract only: no reference, the stored "nothing" stands
  reset();
  seedContract(d, { chain: 1, address: W2, name: '', verified: 0, status: 'unverified', code: codeHash(codeV2) });
  mockRpc({ [W2]: codeV2 });
  try {
    const r = await backfill.runBackfill({}, quiet());
    assert.equal(r.inferFull, false);
  } finally {
    restoreRpc();
  }
  assert.equal(inferredAt(codeU2), 1, 'an unverified code without metadata is no reference: the copy is not marked, nor asked again');
  assert.ok(!addrs(await q({ bytecodeCompiler: 'vyper:0.2.16' })).includes(U2));
  forget(W2);
  // forget that code too, so the original below brings it into the analysis for the first time
  const w2 = store.getCode(codeHash(codeV2))!;
  for (const t of ['bytecode_selectors', 'bytecode_lsh']) d.prepare(`DELETE FROM ${t} WHERE code_id = ?`).run(w2.id);
  d.prepare('DELETE FROM bytecode_code WHERE id = ?').run(w2.id);
  // the verified original's code enters the analysis through the backfill: a reference, and the same run re-infers the
  // copy it marked
  reset();
  seedContract(d, { chain: 1, address: V2, name: 'Pool', language: 'vyper', version: '0.2.16', sources: 'SV2', code: codeHash(codeV2) });
  mockRpc({ [V2]: codeV2 });
  try {
    const r = await backfill.runBackfill({ limit: 1 }, quiet());
    assert.equal(r.inferFull, false);
    assert.ok(r.inferChecked >= 1 && r.inferred >= 1, JSON.stringify(r));
  } finally {
    restoreRpc();
  }
  const u2now = store.getCode(codeHash(codeU2))!;
  assert.deepEqual([u2now.inferred_compiler, u2now.inferred_version, u2now.inferred_from], ['vyper', '0.2.16', codeHash(codeV2)]);
  const found = await q({ bytecodeCompiler: 'vyper:0.2.16' });
  assert.ok(addrs(found).includes(U2), 'the unverified copy, analyzed before its original, gets its compiler');
  assert.match(ev(found, U2)[0], /^vyper 0\.2\.16 inferred: bytecode 9\d% similar to verified 0x0000…7112/);
  forget(U2, V2);
});

test('a reference marks exactly the inferences it can change: near code (a shared LSH band, an estimate within the lookup cut), nothing else', async () => {
  const mh = await import('../src/features/bytecode/minhash.ts');
  const sels = [S.trusted, S.old];
  const N1 = addr(0x7a01); // unverified, no metadata, near R
  const N2 = addr(0x7a02); // unverified, no metadata, other code
  const R = addr(0x7a03); // metadata vyper 0.3.9: the reference
  const N3 = addr(0x7a04); // shares LSH bands with R, MinHash estimate under the lookup's cut: R's lookup cannot find it
  const N4 = addr(0x7a05); // shares LSH bands with R, estimate between the cut and INFER_MIN: the lookup can find it
  const codeN1 = vyper03(sels, body(2500, 91, 91, 0.004, 4));
  const codeN2 = vyper03(sels, body(2500, 92));
  const codeR = vyper03(sels, body(2500, 91), 9);
  const codeN3 = vyper03(sels, body(2500, 91, 91, 0.04, 4));
  const codeN4 = vyper03(sels, body(2500, 91, 91, 0.02, 4));
  for (const [a, c] of [
    [N1, codeN1],
    [N2, codeN2],
    [N3, codeN3],
    [N4, codeN4],
  ]) {
    seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: codeHash(c) });
    store.analyzeFetched(1, a, c, codeHash(c));
    assert.equal(store.inferCompiler(store.getCode(codeHash(c))!), null);
  }
  assert.ok([codeN1, codeN2, codeN3, codeN4].every((c) => inferredAt(c)! > 0), 'all inferred ("nothing"), none due');
  seedContract(d, { chain: 1, address: R, name: '', verified: 0, status: 'unverified', code: codeHash(codeR) });
  store.analyzeFetched(1, R, codeR, codeHash(codeR));
  // what the cut is measured on: N3 and N4 share bands with R (LSH candidates), on either side of the estimate cut
  const sigOf = (c: string) => mh.blobToSig(store.getCode(codeHash(c))!.minhash)!;
  const bandsWithR = (c: string) => mh.bandKeys(sigOf(c)).filter((k) => mh.bandKeys(sigOf(codeR)).includes(k)).length;
  const cut = store.INFER_MIN - store.ESTIMATE_MARGIN;
  assert.ok(bandsWithR(codeN3) > 0 && mh.estimate(sigOf(codeN3), sigOf(codeR)) < cut, `N3: ${bandsWithR(codeN3)} bands, ${mh.estimate(sigOf(codeN3), sigOf(codeR))}`);
  assert.ok(bandsWithR(codeN4) > 0 && mh.estimate(sigOf(codeN4), sigOf(codeR)) >= cut && mh.estimate(sigOf(codeN4), sigOf(codeR)) < store.INFER_MIN, `N4: ${mh.estimate(sigOf(codeN4), sigOf(codeR))}`);
  assert.equal(inferredAt(codeN1), 0, 'near code: due');
  assert.equal(inferredAt(codeN4), 0, 'within the cut: due (its lookup can find R)');
  assert.ok(inferredAt(codeN3)! > 0, 'a shared band but under the cut: untouched (its lookup prunes R)');
  assert.ok(inferredAt(codeN2)! > 0, 'other code: untouched');
  assert.equal(store.inferenceDue(store.getCode(codeHash(codeN1))!), true);
  assert.equal(store.inferenceDue(store.getCode(codeHash(codeN2))!), false);
  // marking again changes nothing (already due), and there is nothing to mark without a reference or its signature
  assert.equal(store.markReference(store.getCode(codeHash(codeR))), 0);
  assert.equal(store.markReference(null), 0);
  assert.equal(store.markReference({ id: 1, minhash: null }), 0);
  // a stored positive inference is marked too: the new reference may be the better match
  d.prepare("UPDATE bytecode_code SET inferred_compiler = 'vyper', inferred_version = '0.3.8', inferred_similarity = 0.95, inferred_at = 1 WHERE id = ?").run(store.getCode(codeHash(codeN1))!.id);
  assert.ok(store.markReference(store.getCode(codeHash(codeR)))! >= 1);
  assert.equal(inferredAt(codeN1), 0, 'a positive answer is due again as well');
  storeNothing(store.getCode(codeHash(codeN1))!.id, 0);
  // an inference computed from a signature the row no longer has (a new analysis replaced it meanwhile) is not stored
  const n1 = store.getCode(codeHash(codeN1))!;
  const other = store.getCode(codeHash(codeN2))!.minhash;
  d.prepare('UPDATE bytecode_code SET minhash = ? WHERE id = ?').run(other, n1.id);
  assert.equal(store.inferCompiler(n1)?.version, '0.3.9', 'the answer for the signature it was given');
  assert.equal(inferredAt(codeN1), 0, 'not stored: still due');
  d.prepare('UPDATE bytecode_code SET minhash = ? WHERE id = ?').run(n1.minhash, n1.id);
  assert.equal(store.inferCompiler(n1)?.version, '0.3.9');
  assert.ok(inferredAt(codeN1)! > 0, 'stored once the row has that signature');
  // the lookup reads the LSH rows of possible targets only (migration 144): not R's (a metadata version), N1's yes; a
  // row a version before 0.2.6 wrote (no flag, e.g. after a rollback) is a possible target too
  const flags = (c: string) => (d.prepare('SELECT DISTINCT target FROM bytecode_lsh WHERE code_id = ?').all(store.getCode(codeHash(c))!.id) as { target: number | null }[]).map((x) => x.target);
  assert.deepEqual(flags(codeR), [0]);
  assert.deepEqual(flags(codeN1), [1]);
  d.prepare('UPDATE bytecode_lsh SET target = NULL WHERE code_id = ?').run(n1.id);
  storeNothing(n1.id, 1);
  assert.ok(store.markReference(store.getCode(codeHash(codeR)))! >= 1);
  assert.equal(inferredAt(codeN1), 0, 'no flag: marked');
  d.prepare('UPDATE bytecode_lsh SET target = 0 WHERE code_id = ?').run(n1.id);
  storeNothing(n1.id, 1);
  store.markReference(store.getCode(codeHash(codeR)));
  assert.equal(inferredAt(codeN1), 1, 'flagged as no target: not read');
  d.prepare('UPDATE bytecode_lsh SET target = 1 WHERE code_id = ?').run(n1.id);
  // a code a verified contract runs is stamped by the backfill, not inferred (its compiler is the verified one): no
  // reference marks it
  store.stampVerifiedTwin(store.getCode(codeHash(codeN1))!);
  assert.equal(store.getCode(codeHash(codeN1))!.inferred_from, store.VERIFIED_TWIN);
  store.markReference(store.getCode(codeHash(codeR)));
  assert.ok(inferredAt(codeN1)! > 0, 'a verified twin: not marked');
  storeNothing(n1.id, 1);
  store.markReference(store.getCode(codeHash(codeR)));
  assert.equal(inferredAt(codeN1), 0, 'the same code with an inference: marked');
  forget(N1, N2, N3, N4, R);
});

test('a verified contract that newly runs a code is a reference however it gets there; the same code seen again is not', async () => {
  const sels = [S.exchange, S.old];
  const U = addr(0x7d01); // unverified, runs P
  const V = addr(0x7d02); // verified vyper 0.2.16, runs P (indexed with it)
  const X = addr(0x7d03); // unverified near copy of P without metadata: the inference that can change
  const W = addr(0x7d04); // verified vyper 0.2.16, indexed without code: the backfill finds P there
  const codeP = vyper02(sels, body(2500, 96));
  const codeX = vyper02(sels, body(2500, 96, 96, 0.004, 7));
  seedContract(d, { chain: 1, address: X, name: '', verified: 0, status: 'unverified', code: codeHash(codeX) });
  store.analyzeFetched(1, X, codeX, codeHash(codeX));
  const x = store.getCode(codeHash(codeX))!;
  const nothing = () => {
    storeNothing(x.id, 1);
    recentFullPass();
  };
  await settleAll();
  seedContract(d, { chain: 1, address: U, name: '', verified: 0, status: 'unverified', code: codeHash(codeP) });
  seedContract(d, { chain: 1, address: V, name: 'Pool', language: 'vyper', version: '0.2.16', sources: 'SV', code: codeHash(codeP) });
  // (V checked already, as far as the backfill knows: so the run below checks U alone, and V's own link comes later)
  d.prepare("INSERT INTO bytecode_addresses(chain_id, address, code_hash, status, source, checked_at) VALUES (1, ?, ?, 'ok', 'test', 0)").run(V, codeHash(codeP));
  // 1. P enters the analysis through U (unverified), while verified V already runs it: P can lend now
  nothing();
  mockRpc({ [U]: codeP });
  try {
    const r = await backfill.runBackfill({ limit: 1 }, quiet());
    assert.equal(r.chains[0]?.checked, 1, JSON.stringify(r.chains));
    assert.equal(r.inferFull, false);
  } finally {
    restoreRpc();
  }
  assert.equal(store.getCode(codeHash(codeX))!.inferred_version, '0.2.16', 'the copy was marked and re-inferred in the same run');
  // 2. V linked to P, already analyzed (the core's code re-read of a verified contract whose code could not be read
  //    goes this way: an analysis that is not new, status ok)
  nothing();
  d.prepare('DELETE FROM bytecode_addresses WHERE chain_id = 1 AND address = ?').run(V);
  store.analyzeFetched(1, V, codeP, codeHash(codeP));
  assert.equal(inferredAt(codeX), 0, "a verified contract's first link to the code marks the copy");
  // 3. the same code at the same address again (a re-fetch, a forced re-check) marks nothing
  nothing();
  store.analyzeFetched(1, V, codeP, codeHash(codeP));
  assert.equal(inferredAt(codeX), 1, 'nothing new: not marked');
  // 4. verified W, indexed without code: the backfill finds P (already analyzed) there, a mismatch
  nothing();
  seedContract(d, { chain: 1, address: W, name: 'Pool', language: 'vyper', version: '0.2.16', sources: 'SW', code: undefined });
  mockRpc({ [W]: codeP });
  try {
    const r = await backfill.runBackfill({ limit: 1 }, quiet());
    assert.equal(r.chains[0]?.foundCode, 1, JSON.stringify(r.chains));
    assert.ok(r.inferChecked >= 1 && !r.inferFull, JSON.stringify(r));
  } finally {
    restoreRpc();
  }
  assert.equal(store.getAddress(1, W)?.status, 'mismatch');
  const xNow = store.getCode(codeHash(codeX))!;
  assert.ok(xNow.inferred_at! > 1 && xNow.inferred_version === '0.2.16', 'marked by the mismatch link, and re-inferred');
  forget(U, V, X, W);
});

test('verified source for an address whose code the backfill found (a mismatch) marks what that code can change', async () => {
  const sels = [S.getDy, S.old];
  const M = addr(0x7e01); // indexed without code (the index's fetch failed), unverified when the backfill checks it
  const Y = addr(0x7e02); // unverified near copy without metadata
  const codeH = vyper02(sels, body(2500, 99));
  const codeY = vyper02(sels, body(2500, 99, 99, 0.004, 8));
  await settleAll();
  seedContract(d, { chain: 1, address: Y, name: '', verified: 0, status: 'unverified', code: codeHash(codeY) });
  store.analyzeFetched(1, Y, codeY, codeHash(codeY));
  seedContract(d, { chain: 1, address: M, name: '', verified: 0, status: 'unverified', code: undefined });
  mockRpc({ [M]: codeH });
  try {
    await backfill.runBackfill({ limit: 1 }, quiet());
  } finally {
    restoreRpc();
  }
  assert.equal(store.getAddress(1, M)?.status, 'mismatch');
  storeNothing(store.getCode(codeHash(codeY))!.id, 1);
  // M gets verified source: its code is the one the backfill found, not an indexed one (contracts.code_hash is NULL)
  d.prepare("UPDATE contracts SET verified = 1, status = 'fetched', name = 'Pool', language = 'vyper', compiler_version = '0.2.16' WHERE chain_id = 1 AND address = ?").run(M);
  const analyzer = reg.sourceAnalyzers().find((x) => x.id === 'bytecode')!;
  analyzer.analyze({ chainId: 1, address: M, files: [], language: 'vyper', analysis: {} as never });
  assert.equal(inferredAt(codeY), 0, 'the copy of the code found at M is marked');
  assert.equal(store.inferCompiler(store.getCode(codeHash(codeY))!)?.version, '0.2.16');
  forget(M, Y);
});

test('verified source for a contract whose code the index lost: the link is dropped, and the read that finds the code again marks', async () => {
  const sels = [S.exchange, S.getDy];
  const X = addr(0x7e11); // indexed with code P while unverified; re-fetched when verified, and its code read failed
  const Y = addr(0x7e12); // unverified near copy of P without metadata
  const codeP = vyper02(sels, body(2500, 89));
  const codeY = vyper02(sels, body(2500, 89, 89, 0.004, 8));
  seedContract(d, { chain: 1, address: X, name: '', verified: 0, status: 'unverified', code: codeHash(codeP) });
  store.analyzeFetched(1, X, codeP, codeHash(codeP));
  seedContract(d, { chain: 1, address: Y, name: '', verified: 0, status: 'unverified', code: codeHash(codeY) });
  store.analyzeFetched(1, Y, codeY, codeHash(codeY));
  assert.equal(store.inferCompiler(store.getCode(codeHash(codeY))!), null, 'P lends nothing: no verified contract runs it');
  storeNothing(store.getCode(codeHash(codeY))!.id, 1);
  // X is verified now, and the index has no code for it (contracts.code_hash NULL); the link still names P
  d.prepare("UPDATE contracts SET code_hash = NULL, verified = 1, status = 'fetched', name = 'Pool', language = 'vyper', compiler_version = '0.2.16' WHERE chain_id = 1 AND address = ?").run(X);
  assert.equal(store.getAddress(1, X)?.status, 'ok');
  const analyzer = reg.sourceAnalyzers().find((x) => x.id === 'bytecode')!;
  analyzer.analyze({ chainId: 1, address: X, files: [], language: 'vyper', analysis: {} as never });
  assert.deepEqual([store.getAddress(1, X)?.status, store.getAddress(1, X)?.code_hash], ['empty', null], 'the link is dropped: checked again');
  assert.equal(inferredAt(codeY), 1, 'nothing marked while the index has no code for it');
  // the core reads the code again (or the backfill checks the address): a verified contract newly linked to P
  d.prepare('UPDATE contracts SET code_hash = ? WHERE chain_id = 1 AND address = ?').run(codeHash(codeP), X);
  store.analyzeFetched(1, X, codeP, codeHash(codeP));
  assert.equal(inferredAt(codeY), 0, 'the copy of P is marked');
  assert.equal(store.inferCompiler(store.getCode(codeHash(codeY))!)?.version, '0.2.16');
  forget(X, Y);
});

test('the shingle-set cache: a code analyzed again has its old set dropped; the bytes the cache counts are the bytes its sets hold', async () => {
  const { analyzeBytes } = await import('../src/features/bytecode/analyze.ts');
  const H = addr(0x7e21);
  const half = body(1200, 72);
  const code = vyper03([S.transfer, S.trusted], half + half); // repeated shingles: fewer distinct keys than shingles
  seedContract(d, { chain: 1, address: H, name: '', verified: 0, status: 'unverified', code: codeHash(code) });
  store.analyzeFetched(1, H, code, codeHash(code));
  const row = store.getCode(codeHash(code))!;
  store.storeAnalysis(row.code_hash, bytesOf(code), analyzeBytes(bytesOf(code)));
  const base = store.shingleCacheStats();
  const set = store.shingleSetOf(row)!;
  const cached = store.shingleCacheStats();
  assert.deepEqual([cached.size - base.size, cached.bytes - base.bytes], [1, set.byteLength], 'counted');
  assert.equal(set.buffer.byteLength, set.byteLength, 'its own keys only (not a view of every shingle, repeats included)');
  assert.equal(cached.held, cached.bytes, 'the cache holds what it counts');
  // re-analyzed (an analyzer upgrade): the set made from the old analysis goes, with its bytes
  store.storeAnalysis(row.code_hash, bytesOf(code), analyzeBytes(bytesOf(code)));
  assert.deepEqual(store.shingleCacheStats(), base);
  forget(H);
});

test('one inference works in steps: paced, it lets other work in; a near reference stored meanwhile keeps its answer from being stored', async () => {
  const { slicing, pacer } = await import('../src/util/async.ts');
  const ms = slicing.ms;
  const sels = [S.exchange, S.trusted];
  const T = addr(0x7c01); // unverified, no metadata: the code inferred
  const T2 = addr(0x7c02); // unverified near twins without metadata: compared exactly, lend nothing
  const T3 = addr(0x7c03);
  const U = addr(0x7c04); // metadata vyper 0.3.9, other code: a reference far from T
  const R = addr(0x7c05); // metadata vyper 0.3.9, T's original: a reference that changes its answer
  const codeT = vyper03(sels, body(2500, 97, 97, 0.004, 3));
  const codeT2 = vyper03(sels, body(2500, 97, 97, 0.004, 12));
  const codeT3 = vyper03(sels, body(2500, 97, 97, 0.004, 13));
  const codeU = vyper03(sels, body(2500, 98), 9);
  const codeR = vyper03(sels, body(2500, 97), 9);
  const index = (a: string, c: string) => {
    seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: codeHash(c) });
    store.analyzeFetched(1, a, c, codeHash(c));
  };
  index(T, codeT);
  index(T2, codeT2);
  index(T3, codeT3);
  const t = () => store.getCode(codeHash(codeT))!;
  const never = () => d.prepare('UPDATE bytecode_code SET inferred_at = NULL WHERE id = ?').run(t().id);
  let ticks = 0;
  let on = false;
  const tick = () => {
    ticks++;
    if (on) setImmediate(tick);
  };
  slicing.ms = 0;
  try {
    // other callbacks run between its steps (candidate reads, exact comparisons, lender checks)
    on = true;
    setImmediate(tick);
    const first = await store.inferCompilerPaced(t(), pacer());
    on = false;
    assert.equal(first, null, 'nothing similar with a compiler');
    assert.ok(ticks >= 3, `the event loop ran between its steps (${ticks})`);
    assert.ok(inferredAt(codeT)! > 0, 'its answer is stored');
    assert.equal(store.inferencesInFlight(), 0);
    // a step for every piece of work: one per 500 candidate ids, one before its own shingle set, one per exact
    // comparison, one per lender checked (here every near twin: none has a compiler)
    let steps = 0;
    assert.equal(await store.inferCompilerPaced(t(), async () => (steps++, true)), null);
    const sim = store.similarCodes(t(), store.INFER_MIN, { exactLimit: 200 });
    assert.ok(sim.list.length >= 2, `T2 and T3 are near twins (${JSON.stringify(sim)})`);
    assert.equal(steps, Math.ceil(sim.candidates / 500) + 1 + Math.min(sim.estimated, 200) + sim.list.length, JSON.stringify(sim));
    // a reference stored meanwhile that is not near it changes nothing
    never();
    const far = store.inferCompilerPaced(t(), pacer());
    index(U, codeU);
    assert.equal(await far, null);
    assert.ok(inferredAt(codeT)! > 0, 'stored');
    // a near reference stored meanwhile: the lookup read its candidates before it existed, so the answer is not stored
    never();
    const near = store.inferCompilerPaced(t(), pacer());
    assert.equal(store.inferencesInFlight(), 1);
    index(R, codeR);
    assert.equal(await near, null, 'computed without the new reference');
    assert.equal(inferredAt(codeT), null, 'not stored: still due');
    assert.equal(store.inferencesInFlight(), 0);
    // the next inference finds it (and a stored inference marked meanwhile stays due the same way)
    assert.equal((await store.inferCompilerPaced(t(), pacer()))?.version, '0.3.9');
    assert.ok(inferredAt(codeT)! > 0);
    const marked = store.inferCompilerPaced(t(), pacer());
    store.markReference(store.getCode(codeHash(codeR)));
    assert.equal((await marked)?.version, '0.3.9');
    assert.equal(inferredAt(codeT), 0, 'the mark stands: due');
  } finally {
    on = false;
    slicing.ms = ms;
  }
  forget(T, T2, T3, U, R);
});

test('an inference in progress while the backfill re-analyzes stored codes stores nothing: the complete re-check after it does', async () => {
  const sels = [S.balanceOf, S.trusted];
  const T = addr(0x7c11); // unverified, no metadata: the code inferred
  const T2 = addr(0x7c12); // its near twin: a candidate, re-analyzed by the backfill meanwhile
  const codeT = vyper03(sels, body(2500, 87, 87, 0.004, 3));
  const codeT2 = vyper03(sels, body(2500, 87, 87, 0.004, 12));
  for (const [a, c] of [
    [T, codeT],
    [T2, codeT2],
  ]) {
    seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: codeHash(c) });
    store.analyzeFetched(1, a, c, codeHash(c));
  }
  await settleAll();
  const t = store.getCode(codeHash(codeT))!;
  d.prepare('UPDATE bytecode_code SET inferred_at = NULL WHERE id = ?').run(t.id);
  // a query's inference, held between two of its steps until the backfill below is through step 1
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const held = store.inferCompilerPaced(t, async () => {
    await gate;
    return true;
  });
  assert.equal(store.inferencesInFlight(), 1);
  d.prepare('UPDATE bytecode_code SET version = version - 1 WHERE code_hash = ?').run(codeHash(codeT2));
  const ac = new AbortController();
  mockRpc(CODES);
  try {
    // stopped as step 3 starts: what it would store for T is not what is checked here
    const r = await backfill.runBackfill({}, { ...quiet(), signal: ac.signal, progress: (_d: number, _t?: number, note?: string) => (/inferring compilers/.test(note ?? '') ? ac.abort() : undefined) });
    assert.equal(r.reanalyzed, 1);
    release();
    assert.equal(await held, null, 'the answer is returned to its caller');
    assert.equal(inferredAt(codeT), null, 'not stored (it may have read code the re-analysis replaced): still due');
    assert.equal(kvValue(backfill.INFER_FULL_KEY), undefined, 'and the next run re-checks every code');
    const next = await backfill.runBackfill({}, quiet());
    assert.equal(next.inferFull, true);
  } finally {
    release();
    restoreRpc();
  }
  assert.ok(inferredAt(codeT)! > 0, 'stored by the complete re-check');
  forget(T, T2);
});

test('an inference in progress stores nothing also when a step-1 slice fails after earlier slices committed re-analyses', async () => {
  const { slicing } = await import('../src/util/async.ts');
  const ms = slicing.ms;
  const sels = [S.getDy, S.trusted];
  const T = addr(0x7a61); // the code a query infers, held between two of its steps
  const T2 = addr(0x7a62); // its near twin: re-analyzed (and committed) in a slice of its own
  const T3 = addr(0x7a63); // re-analyzed next: that slice fails (the database)
  const codeT = vyper03(sels, body(2500, 311, 311, 0.004, 3));
  const codeT2 = vyper03(sels, body(2500, 311, 311, 0.004, 12));
  const codeT3 = vyper03(sels, body(2500, 312));
  try {
    for (const [a, c] of [
      [T, codeT],
      [T2, codeT2],
      [T3, codeT3],
    ]) {
      seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: codeHash(c) });
      store.analyzeFetched(1, a, c, codeHash(c));
    }
    await settleAll();
    const t = store.getCode(codeHash(codeT))!;
    const t2 = store.getCode(codeHash(codeT2))!;
    const t3 = store.getCode(codeHash(codeT3))!;
    assert.ok(t2.id < t3.id, 'step 1 reads in id order');
    d.prepare('UPDATE bytecode_code SET inferred_at = NULL WHERE id = ?').run(t.id);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const held = store.inferCompilerPaced(t, async () => {
      await gate;
      return true;
    });
    assert.equal(store.inferencesInFlight(), 1);
    d.prepare('UPDATE bytecode_code SET version = version - 1 WHERE id IN (?, ?)').run(t2.id, t3.id);
    d.exec(`CREATE TEMP TRIGGER step1_fails BEFORE UPDATE ON bytecode_code WHEN OLD.id = ${t3.id} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
    slicing.ms = 0; // a code per slice
    try {
      await assert.rejects(backfill.runBackfill({}, quiet()), /disk I\/O error/);
    } finally {
      slicing.ms = ms;
      d.exec('DROP TRIGGER IF EXISTS temp.step1_fails');
      release();
    }
    assert.equal(store.getCode(codeHash(codeT2))!.version, t2.version, "T2's re-analysis committed before the failure");
    assert.equal(store.getCode(codeHash(codeT3))!.version, t3.version - 1, "T3's slice rolled back");
    assert.equal(await held, null, 'the answer is returned to its caller');
    assert.equal(inferredAt(codeT), null, 'not stored (it may have read code the failed run re-analyzed): still due');
    assert.equal(kvValue(backfill.INFER_FULL_KEY), undefined, 'and the next complete run re-checks every code');
  } finally {
    d.exec('DROP TRIGGER IF EXISTS temp.step1_fails');
    await settleAll();
    forget(T, T2, T3);
  }
});

test('the inference pass: the due codes each run; every code once a day, after a re-analysis, after an older version ran, and with force; a verified twin needs none', async () => {
  const K1 = addr(0x7b01); // unverified copy, no metadata
  const L1 = addr(0x7b02); // its original, metadata vyper 0.3.8
  const codeK1 = vyper03([S.multicall], body(2500, 93, 93, 0.004, 6));
  const codeL1 = vyper03([S.multicall], body(2500, 93), 8);
  seedContract(d, { chain: 1, address: K1, name: '', verified: 0, status: 'unverified', code: codeHash(codeK1) });
  store.analyzeFetched(1, K1, codeK1, codeHash(codeK1));
  seedContract(d, { chain: 1, address: L1, name: '', verified: 0, status: 'unverified', code: codeHash(codeL1) });
  store.analyzeFetched(1, L1, codeL1, codeHash(codeL1));
  // a stored "nothing" no event marked (a change only the daily re-check catches)
  const k1 = store.getCode(codeHash(codeK1))!;
  const l1 = store.getCode(codeHash(codeL1))!;
  storeNothing(k1.id, 1);
  const hourAgo = Math.floor(Date.now() / 1000) - 3600;
  recentFullPass(hourAgo);
  const abortAtStep3 = () => {
    const ac = new AbortController();
    return { ...quiet(), signal: ac.signal, progress: (_d: number, _t?: number, note?: string) => (/inferring compilers/.test(note ?? '') ? ac.abort() : undefined) };
  };
  mockRpc(CODES);
  try {
    const due = await backfill.runBackfill({}, quiet());
    assert.equal(due.inferFull, false);
    assert.equal(inferredAt(codeK1), 1, 'not due: not asked again');
    assert.equal(kvValue(backfill.INFER_FULL_KEY), JSON.stringify(hourAgo), 'a run of the due codes does not count as a complete pass');
    // a day later every code is asked again
    const dayAgo = Math.floor(Date.now() / 1000) - backfill.INFER_FULL_SEC;
    recentFullPass(dayAgo);
    const daily = await backfill.runBackfill({}, quiet());
    assert.equal(daily.inferFull, true);
    assert.ok(daily.inferChecked > due.inferChecked, JSON.stringify([daily.inferChecked, due.inferChecked]));
    assert.equal(store.getCode(codeHash(codeK1))!.inferred_version, '0.3.8', 'the daily re-check found its compiler');
    assert.ok(Number(kvValue(backfill.INFER_FULL_KEY)) > dayAgo, 'recorded');
    // the marker of versions before 0.2.6 (an upgrade, or a rollback and upgrade again): every code, then it goes; a
    // re-check stopped part-way leaves it (and is no complete one: inferFull false)
    storeNothing(k1.id, 1);
    d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, 0)').run(backfill.LEGACY_REFERENCE_KEY, JSON.stringify(5));
    recentFullPass();
    const cutShort = await backfill.runBackfill({}, abortAtStep3());
    assert.deepEqual([cutShort.aborted, cutShort.inferFull], [true, false]);
    assert.equal(kvValue(backfill.LEGACY_REFERENCE_KEY), JSON.stringify(5), 'the marker stays until a re-check of every code is through');
    const legacy = await backfill.runBackfill({}, quiet());
    assert.equal(legacy.inferFull, true, 'references an older version saw marked nothing per code');
    assert.equal(store.getCode(codeHash(codeK1))!.inferred_version, '0.3.8');
    assert.equal(kvValue(backfill.LEGACY_REFERENCE_KEY), undefined, 'the marker of versions before 0.2.6 is gone');
    assert.equal((await backfill.runBackfill({}, quiet())).inferFull, false, 'and the next run is back to the due codes');
    // force re-checks every inference as well; a stopped re-check is not recorded (the next run starts it again)
    storeNothing(k1.id, 1);
    const forced = await backfill.runBackfill({ force: true }, quiet());
    assert.equal(forced.inferFull, true);
    assert.equal(store.getCode(codeHash(codeK1))!.inferred_version, '0.3.8');
    recentFullPass(dayAgo);
    const stopped = await backfill.runBackfill({}, abortAtStep3());
    assert.deepEqual([stopped.aborted, stopped.inferFull], [true, false]);
    assert.equal(kvValue(backfill.INFER_FULL_KEY), JSON.stringify(dayAgo), 'not recorded');
    // a re-analysis (an analyzer upgrade) can change any inference, and marks nothing itself: every code is re-checked,
    // in the same run, or in the next one when it stops before step 3 is through
    storeNothing(k1.id, 1);
    recentFullPass();
    d.prepare('UPDATE bytecode_code SET version = version - 1 WHERE id = ?').run(l1.id);
    const cut = await backfill.runBackfill({}, abortAtStep3());
    assert.equal(cut.reanalyzed, 1);
    assert.equal(inferredAt(codeK1), 1, 'the re-analysis of its original marked nothing');
    assert.equal(kvValue(backfill.INFER_FULL_KEY), undefined, 'no complete pass since the re-analysis');
    const after = await backfill.runBackfill({}, quiet());
    assert.equal(after.reanalyzed, 0);
    assert.equal(after.inferFull, true, 'the next run re-checks every code');
    assert.equal(store.getCode(codeHash(codeK1))!.inferred_version, '0.3.8');
    storeNothing(k1.id, 1);
    d.prepare('UPDATE bytecode_code SET version = version - 1 WHERE id = ?').run(l1.id);
    const same = await backfill.runBackfill({}, quiet());
    assert.equal(same.reanalyzed, 1);
    assert.equal(same.inferFull, true, 'or the run that re-analyzed, when it gets there');
    assert.equal(store.getCode(codeHash(codeK1))!.inferred_version, '0.3.8');
    assert.ok(Number(kvValue(backfill.INFER_FULL_KEY)) > 0, 'recorded');
  } finally {
    restoreRpc();
  }
  // C's code (no metadata) is run by a verified contract: no inference, stamped checked so later runs skip it
  const c = store.getCode(codeHash(CODES[C]))!;
  assert.deepEqual([c.inferred_compiler, c.inferred_from], [null, store.VERIFIED_TWIN], 'stamped as a verified twin, not inferred');
  assert.ok(c.inferred_at! > 0, 'stamped');
  assert.equal(store.inferenceDue(c), false);
  // inferred before its contract was verified (or kept by a version before 0.2.6): not due, not stamped yet; a complete
  // pass stamps it, and a reference no longer marks it
  d.prepare('UPDATE bytecode_code SET inferred_compiler = ?, inferred_version = ?, inferred_from = ?, inferred_similarity = 0.95, inferred_at = 1 WHERE id = ?').run('vyper', '0.2.15', 'f'.repeat(64), c.id);
  assert.equal(store.inferenceDue(store.getCode(codeHash(CODES[C]))!), false);
  recentFullPass(Math.floor(Date.now() / 1000) - backfill.INFER_FULL_SEC);
  mockRpc(CODES);
  try {
    assert.equal((await backfill.runBackfill({}, quiet())).inferFull, true);
  } finally {
    restoreRpc();
  }
  const restamped = store.getCode(codeHash(CODES[C]))!;
  assert.deepEqual([restamped.inferred_compiler, restamped.inferred_version, restamped.inferred_from], [null, null, store.VERIFIED_TWIN], 'stamped by the complete pass');
  assert.ok(restamped.inferred_at! > 1);
  store.markReference({ id: 0, minhash: restamped.minhash }); // a reference with its very signature
  assert.equal(store.getCode(codeHash(CODES[C]))!.inferred_at, restamped.inferred_at, 'no reference marks a verified twin');
  await settleAll(); // what else that reference marked
  forget(K1, L1);
});

test('the inference pass reads its codes in id windows: codes past the first window are inferred too', async () => {
  const { ANALYZER_VERSION } = await import('../src/features/bytecode/analyze.ts');
  // a placeholder code row (no signature: never a target) moves the next codes' ids into a later window
  d.prepare('INSERT INTO bytecode_code(id, code_hash, size, version, analyzed_at) VALUES (12000, ?, 0, ?, 0)').run('window-placeholder', ANALYZER_VERSION);
  const T8 = addr(0x7f01); // unverified copy, no metadata
  const O8 = addr(0x7f02); // its original, metadata vyper 0.3.8
  const codeT8 = vyper03([S.getDy], body(2500, 94, 94, 0.004, 6));
  const codeO8 = vyper03([S.getDy], body(2500, 94), 8);
  seedContract(d, { chain: 1, address: T8, name: '', verified: 0, status: 'unverified', code: codeHash(codeT8) });
  store.analyzeFetched(1, T8, codeT8, codeHash(codeT8));
  const t8 = store.getCode(codeHash(codeT8))!;
  assert.ok(t8.id > 10000, `in the third window (${t8.id})`);
  storeNothing(t8.id, 1);
  seedContract(d, { chain: 1, address: O8, name: '', verified: 0, status: 'unverified', code: codeHash(codeO8) });
  store.analyzeFetched(1, O8, codeO8, codeHash(codeO8));
  assert.equal(inferredAt(codeT8), 0, 'marked due');
  recentFullPass();
  mockRpc(CODES);
  try {
    const r = await backfill.runBackfill({}, quiet());
    assert.equal(r.inferFull, false);
    assert.ok(r.inferChecked >= 1, JSON.stringify(r));
    assert.equal(store.getCode(codeHash(codeT8))!.inferred_version, '0.3.8', 'a due code past the first window');
    storeNothing(t8.id, 1);
    recentFullPass(Math.floor(Date.now() / 1000) - backfill.INFER_FULL_SEC);
    assert.equal((await backfill.runBackfill({}, quiet())).inferFull, true);
    assert.equal(store.getCode(codeHash(codeT8))!.inferred_version, '0.3.8', 'and in a complete pass');
  } finally {
    restoreRpc();
    d.prepare("DELETE FROM bytecode_code WHERE code_hash = 'window-placeholder'").run();
  }
  forget(T8, O8);
});

test('the backfill and the bytecodeCompiler and similarTo conditions yield to the event loop between slices (no pass holds the server)', async () => {
  const { slicing } = await import('../src/util/async.ts');
  const ms = slicing.ms;
  let ticks = 0;
  let inside = 0;
  let on = false;
  const tick = () => {
    ticks++;
    if (store.inferencesInFlight() > 0) inside++;
    if (on) setImmediate(tick);
  };
  /** fn's result, the turns of the event loop while it ran, and how many of them came while an inference was in progress */
  const count = async <T>(fn: () => Promise<T>): Promise<[T, number, number]> => {
    ticks = 0;
    inside = 0;
    on = true;
    setImmediate(tick);
    try {
      return [await fn(), ticks, inside];
    } finally {
      on = false;
      await new Promise((r) => setImmediate(r));
    }
  };
  mockRpc({ ...CODES, [F]: '0x' });
  try {
    // never cut: a whole step in one go (the control)
    slicing.ms = 1e9;
    const [, still] = await count(() => backfill.runBackfill({ force: true }, quiet()));
    // a yield at every step: one turn of the event loop per code re-analyzed, per code recorded and per inference,
    // counted per step (a step left in one piece is not made up for by the others' turns)
    slicing.ms = 0;
    const at: Record<string, number> = {};
    const reached = (k: string) => {
      if (!(k in at)) at[k] = ticks;
    };
    const ctx = {
      log: (m: string) => {
        if (/re-analyzed \d+ stored code/.test(m)) reached('reanalyzed');
        if (/checking \d+ contract/.test(m)) reached('checking');
      },
      progress: (_done: number, _total?: number, note?: string) => {
        if (note && / checked, /.test(note)) reached('checked');
        if (note && /inferring compilers/.test(note)) reached('inferring');
      },
      signal: new AbortController().signal,
    };
    const [r, turns, rinside] = await count(() => backfill.runBackfill({ force: true }, ctx));
    assert.ok(r.reanalyzed >= 9 && r.inferChecked >= 3 && r.inferFull, JSON.stringify(r));
    assert.ok(rinside >= 3, `step 3: turns between the steps of one inference too (${rinside})`);
    assert.ok(still <= 2, `without slicing nothing else ran (${still})`);
    const firstBatch = Math.min(r.chains.find((c) => c.checked > 0)!.checked, backfill.BATCH);
    assert.ok(at.reanalyzed >= r.reanalyzed - 1, `step 1: a turn per code re-analyzed (${at.reanalyzed} for ${r.reanalyzed})`);
    assert.ok(firstBatch >= 5 && at.checked - at.checking >= firstBatch - 1, `step 2: a turn per code recorded (${at.checked - at.checking} for ${firstBatch})`);
    assert.ok(turns - at.inferring >= r.inferChecked, `step 3: a turn per inference (${turns - at.inferring} for ${r.inferChecked})`);
    // the condition: every unverified code without metadata on the chain, a yield between them
    d.prepare('UPDATE bytecode_code SET inferred_at = 0 WHERE inferred_at > 0 AND inferred_compiler IS NULL AND meta_version IS NULL AND proxy IS NULL').run();
    // B's too (a fork of A: candidates to compare), so the query infers it again
    storeNothing(store.getCode(codeHash(CODES[B]))!.id, 0);
    const [res, qturns, qinside] = await count(() => q({ bytecodeCompiler: 'vyper:0.3.7' }));
    assert.ok(addrs(res).includes(B), 'the answer is the same');
    assert.ok(qturns >= 3, `the query yielded too (${qturns})`);
    assert.ok(qinside >= 1, `and between the steps of one inference (${qinside})`);
    // and as the filter of a core condition's rows (narrowing): a turn between rows too
    const narrowing = { language: 'vyper', compiler: '>=0.2.0', bytecodeCompiler: 'vyper:>=0.2.0' };
    slicing.ms = 1e9;
    const [fctl, fstill] = await count(() => q(narrowing));
    slicing.ms = 0;
    const [fres, fturns] = await count(() => q(narrowing));
    assert.ok(fres.results.length > 0);
    assert.deepEqual(addrs(fres), addrs(fctl), 'the same answer');
    assert.ok(fturns > fstill, `the compiler filter yielded (${fturns} turns, ${fstill} unsliced)`);
    // a run with nothing to check (some inferences due): each chain's backlog count, a read of its contracts, is paced
    // before step 3 and at the end as well (a chain with nothing to check returns without a turn of its own)
    d.prepare('UPDATE bytecode_code SET inferred_at = 0 WHERE id = (SELECT MIN(id) FROM bytecode_code WHERE inferred_at > 0 AND meta_version IS NULL AND proxy IS NULL AND minhash IS NOT NULL)').run();
    const windows = Math.ceil((d.prepare('SELECT MAX(id) m FROM bytecode_code').get() as { m: number }).m / backfill.TODO_WINDOW);
    for (const k of Object.keys(at)) delete at[k];
    ctx.log = (m: string) => {
      if (/compiler inference, /.test(m)) reached('inferred');
    };
    const [idle, iturns] = await count(() => backfill.runBackfill({}, ctx));
    const n = idle.chains.length;
    assert.ok(n >= 1 && idle.chains.every((c) => c.checked === 0) && idle.inferChecked >= 1, JSON.stringify(idle));
    assert.ok(at.inferring >= n + 1 + windows, `turns before step 3: one per chain, one more, one per window (${at.inferring} for ${n} chain(s), ${windows} window(s))`);
    assert.ok(iturns - at.inferred >= n, `turns between the counts at the end (${iturns - at.inferred} for ${n} chain(s))`);
    // similarTo: its lookup (exact comparisons) and its filter (one comparison per row) in steps as well
    clearExamples();
    const [sim, sturns] = await count(() => q({ similarTo: A }));
    assert.deepEqual(addrs(sim), [A, A2, B].sort(), 'the same answer');
    assert.ok(sturns >= 3, `the similarity query yielded (${sturns})`);
    const [narrow, nturns] = await count(() => q({ language: 'vyper', compiler: '0.2.15 || 0.3.7', similarTo: A }));
    assert.deepEqual(addrs(narrow), [A]);
    assert.ok(nturns >= 1, `the similarity filter yielded (${nturns})`);
  } finally {
    slicing.ms = ms;
    restoreRpc();
  }
});

test('the eth_getCode calls of up to three batches overlap, their recording does not: one batch is recorded at a time', async () => {
  const { slicing } = await import('../src/util/async.ts');
  const ms = slicing.ms;
  mockRpc({ ...CODES, [F]: '0x' });
  const mocked = pool.batch;
  const sent: string[][] = [];
  pool.batch = async (reqs, size) => {
    if (reqs[0]?.method === 'eth_getCode') sent.push(reqs.map((x) => String(x.params[0]).toLowerCase()));
    return mocked(reqs, size);
  };
  d.exec(`CREATE TEMP TABLE link_order(n INTEGER PRIMARY KEY, address TEXT);
    CREATE TEMP TRIGGER link_ins AFTER INSERT ON bytecode_addresses BEGIN INSERT INTO link_order(address) VALUES (NEW.address); END;
    CREATE TEMP TRIGGER link_upd AFTER UPDATE ON bytecode_addresses BEGIN INSERT INTO link_order(address) VALUES (NEW.address); END;`);
  try {
    slicing.ms = 0; // a turn of the event loop after every code recorded: where batches recording at once would interleave
    const r = await backfill.runBackfill({ force: true }, quiet(), { batch: 2 });
    assert.ok(sent.length >= 4 && r.chains.reduce((n, c) => n + c.batches, 0) === sent.length, `several batches (${sent.length})`);
    const batchOf = new Map(sent.flatMap((list, i) => list.map((a) => [a, i] as const)));
    const runs: number[] = [];
    for (const { address } of d.prepare('SELECT address FROM link_order ORDER BY n').all() as { address: string }[]) {
      const b = batchOf.get(address);
      assert.ok(b !== undefined, `linked by a batch: ${address}`);
      if (runs[runs.length - 1] !== b) runs.push(b);
    }
    assert.equal(runs.length, sent.length, `each batch recorded in one run, not interleaved: ${runs.join(' ')}`);
  } finally {
    slicing.ms = ms;
    d.exec('DROP TRIGGER temp.link_ins; DROP TRIGGER temp.link_upd; DROP TABLE temp.link_order;');
    restoreRpc();
  }
});

test('compiler inference never borrows from code that no indexed contract runs', () => {
  const W = addr(0x7201); // unverified, no metadata
  const N2 = addr(0x7202);
  const codeW = vyper03([S.trusted], body(2500, 88, 88, 0.004, 6));
  const codeN = vyper03([S.trusted], body(2500, 88), 8);
  // stored by an admin's lookup of an address outside the index (GET /api/bytecode/<chain>/<address>): metadata 0.3.8
  store.storeAnalysis(codeHash(codeN), bytesOf(codeN), analyzeHex(codeN));
  seedContract(d, { chain: 1, address: W, name: '', verified: 0, status: 'unverified', code: codeHash(codeW) });
  store.analyzeFetched(1, W, codeW, codeHash(codeW));
  const w = store.getCode(codeHash(codeW))!;
  assert.ok(store.similarCodes(w, 0.9).list.some((x) => x.codeHash === codeHash(codeN)), 'it is similar enough');
  assert.equal(store.isIndexedCode(codeHash(codeN)), false);
  assert.equal(store.inferCompiler(w), null, 'but nobody in the index runs it: its (attacker-chosen) metadata lends nothing');
  seedContract(d, { chain: 1, address: N2, name: '', verified: 0, status: 'unverified', code: codeHash(codeN) });
  store.analyzeFetched(1, N2, codeN, codeHash(codeN));
  assert.equal(store.isIndexedCode(codeHash(codeN)), true);
  assert.ok(store.inferenceDue(store.getCode(codeHash(codeW))!), 'its first indexed contract marks the inferences it can change');
  assert.equal(store.inferCompiler(store.getCode(codeHash(codeW))!)?.version, '0.3.8', 'once an indexed contract runs it, it does');
  // a second contract running it marks nothing: the code lends already
  const N3 = addr(0x7203);
  seedContract(d, { chain: 1, address: N3, name: '', verified: 0, status: 'unverified', code: codeHash(codeN) });
  store.analyzeFetched(1, N3, codeN, codeHash(codeN));
  assert.equal(store.inferenceDue(store.getCode(codeHash(codeW))!), false, 'a second runner marks nothing');
  forget(W, N2, N3);
});

test('a metadata code first run by a contract linked as a mismatch marks (backfill, drawer view, other code than indexed); its sole runner seen again, or a second one, marks nothing', async () => {
  async function scenario(how: 'backfill' | 'view' | 'other', n: number) {
    const sels = [S.getDy, S.approve];
    const Q = addr(0x7901 + n * 4); // not indexed: an admin's lookup of it stores M
    const W = addr(0x7902 + n * 4); // unverified, no metadata, near M
    const R = addr(0x7903 + n * 4); // unverified, indexed without code ('backfill', 'view') or with other code ('other'); runs M
    const codeW = vyper03(sels, body(2500, 611 + n, 611 + n, 0.004, 6));
    const codeM = vyper03(sels, body(2500, 611 + n), 8);
    const codeH = vyper03([S.balanceOf], body(600, 631 + n)); // ('other') the code the index recorded for R
    const w = () => store.getCode(codeHash(codeW))!;
    try {
      await settleAll();
      seedContract(d, { chain: 1, address: W, name: '', verified: 0, status: 'unverified', code: codeHash(codeW) });
      store.analyzeFetched(1, W, codeW, codeHash(codeW));
      mockRpc({ [Q]: codeM });
      try {
        await report.bytecodeDetail(1, Q, {});
      } finally {
        restoreRpc();
      }
      assert.ok(store.getCode(codeHash(codeM))?.meta_version, `${how}: M stored with its metadata version`);
      assert.equal(store.getAddress(1, Q), undefined, `${how}: not linked`);
      assert.equal(store.inferCompiler(w()), null, `${how}: M lends nothing yet`);
      assert.equal(store.inferenceDue(w()), false, `${how}: a stored "nothing"`);
      recentFullPass();
      if (how === 'other') seedContract(d, { chain: 1, address: R, name: '', verified: 0, status: 'unverified', code: codeHash(codeH) });
      else {
        seedContract(d, { chain: 1, address: R, name: '', verified: 0, status: 'unverified', code: undefined });
        store.analyzeFetched(1, R, '0x', null); // the core's code read failed: 'empty'
      }
      mockRpc({ [R]: codeM });
      try {
        if (how === 'view') await report.bytecodeDetail(1, R, {});
        else await backfill.runBackfill({}, quiet());
      } finally {
        restoreRpc();
      }
      const l = store.getAddress(1, R)!;
      assert.deepEqual([l.status, l.code_hash, l.indexed_hash], ['mismatch', codeHash(codeM), how === 'other' ? codeHash(codeH) : null], `${how}: linked as a mismatch`);
      if (how === 'view') assert.ok(store.inferenceDue(w()), `${how}: the first runner marked W`);
      else assert.equal(w().inferred_version, '0.3.8', `${how}: marked by the first runner, and re-inferred in the same run`);
      assert.equal(store.inferCompiler(w())?.version, '0.3.8', how);
    } finally {
      forget(Q, W, R);
    }
  }
  await scenario('backfill', 0);
  await scenario('view', 1);
  await scenario('other', 2);

  const lookup = (code: string) => store.storeAnalysis(codeHash(code), bytesOf(code), analyzeHex(code)); // an admin's lookup
  // the first runner known by its link only (indexed without code: 'mismatch'); then by the index only (no link)
  const W = addr(0x7a51);
  const R1 = addr(0x7a52);
  const R2 = addr(0x7a53);
  const codeW = vyper03([S.getDy, S.multicall], body(2500, 301, 301, 0.004, 6));
  const codeM = vyper03([S.getDy, S.multicall], body(2500, 301), 8);
  const W2 = addr(0x7a54);
  const R3 = addr(0x7a55);
  const R4 = addr(0x7a56);
  const codeW2 = vyper03([S.exchange, S.multicall], body(2500, 302, 302, 0.004, 6));
  const codeM2 = vyper03([S.exchange, S.multicall], body(2500, 302), 9);
  try {
    lookup(codeM);
    seedContract(d, { chain: 1, address: W, name: '', verified: 0, status: 'unverified', code: codeHash(codeW) });
    store.analyzeFetched(1, W, codeW, codeHash(codeW));
    const w = () => store.getCode(codeHash(codeW))!;
    assert.equal(store.inferCompiler(w()), null);
    seedContract(d, { chain: 1, address: R1, name: '', verified: 0, status: 'unverified', code: undefined });
    const link = () => store.linkAddress(1, R1, { codeHash: codeHash(codeM), row: store.getCode(codeHash(codeM))!, status: 'mismatch', indexedHash: null, source: 'on-demand' });
    link();
    assert.ok(store.inferenceDue(w()), 'the first runner marks');
    assert.equal(store.inferCompiler(w())?.version, '0.3.8');
    link();
    assert.equal(store.inferenceDue(w()), false, 'the sole runner seen again marks nothing');
    seedContract(d, { chain: 1, address: R2, name: '', verified: 0, status: 'unverified', code: codeHash(codeM) });
    store.analyzeFetched(1, R2, codeM, codeHash(codeM));
    assert.equal(store.inferenceDue(w()), false, 'a second runner (the first known by its link only) marks nothing');
    lookup(codeM2);
    seedContract(d, { chain: 1, address: R3, name: '', verified: 0, status: 'unverified', code: codeHash(codeM2) }); // no link
    seedContract(d, { chain: 1, address: W2, name: '', verified: 0, status: 'unverified', code: codeHash(codeW2) });
    store.analyzeFetched(1, W2, codeW2, codeHash(codeW2));
    const w2 = () => store.getCode(codeHash(codeW2))!;
    assert.equal(store.inferCompiler(w2())?.version, '0.3.9', 'R3 runs it (indexed), so it lends');
    seedContract(d, { chain: 1, address: R4, name: '', verified: 0, status: 'unverified', code: codeHash(codeM2) });
    store.analyzeFetched(1, R4, codeM2, codeHash(codeM2));
    assert.equal(store.inferenceDue(w2()), false, 'a second runner (the first known by the index only) marks nothing');
  } finally {
    forget(W, R1, R2, W2, R3, R4);
  }
});

test('the selector report counts clones and proxies like a query does, and ranks by stored value at risk', () => {
  // C1 is a linked clone of C (both run S.old); E an unlinked clone of D (multicall); C2 a byte-identical copy of C
  d.prepare("INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 500, 7000000, 0, '[]', 1)").run(C1);
  d.prepare("INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 400, 1000, 2000000, '[]', 1)").run(C2);
  const r = report.selectorReport(parseInt(S.old.slice(2), 16));
  const by = Object.fromEntries(r.top.map((h) => [h.address, h]));
  assert.ok(by[C1], 'the linked clone is in the report');
  assert.deepEqual([by[C1].match, by[C1].implementation, by[C1].codeHash], ['clone', C, codeHash(CODES[C])]);
  assert.deepEqual([r.top[0].address, r.top[0].valueUsd, r.top[0].valuedAt], [C1, 7_000_000, 500], 'the most valuable deployment first');
  assert.deepEqual([r.top[1].address, r.top[1].valueUsd], [C2, 2_000_000], 'value at risk: the larger of held and issued value');
  assert.equal(r.contracts, r.direct + r.clones + r.proxies);
  assert.ok(r.clones >= 1 && r.direct >= 2);
  assert.match(r.valuation, /newest stored valuation/);
  // a query for the same selector finds the same deployments
  const fromQuery = engine.runQuery({ value: false, limit: 5000, selectors: [S.old], selectorsMode: 'any' } as never, { allowPartial: true } as never);
  return fromQuery.then((res) => {
    assert.deepEqual(addrs(res), r.top.map((h) => h.address).sort());
    const m = report.selectorReport(parseInt(S.multicall.slice(2), 16));
    const e = m.top.find((h) => h.address === E)!;
    assert.deepEqual([e.match, e.implementation], ['clone', D], 'an unlinked minimal proxy is found through its bytecode');
    d.prepare('DELETE FROM valuations WHERE address IN (?, ?)').run(C1, C2);
  });
});

test('one backfill at a time per database: a lease that the job and the CLI both honour', async () => {
  assert.equal(backfill.acquireLease('other-process', 'cli').ok, true);
  const second = backfill.acquireLease('me', 'job 1');
  assert.equal(second.ok, false);
  mockRpc(CODES);
  try {
    const r = await backfill.runBackfill({ force: true }, quiet());
    assert.match(r.skipped ?? '', /^another bytecode backfill is running: cli \(pid \d+\), running since /);
    assert.equal(calls.length, 0, 'nothing fetched twice');
    const job = await jobs.waitForJob(jobs.startJob('bytecode:backfill', { force: true }), 10_000);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.match(String((job.result as { skipped?: string }).skipped), /another bytecode backfill is running/);
    const left = job.result as { remaining?: number; remainingNote?: string };
    assert.deepEqual([left.remaining, left.remainingNote], [backfill.totalPending(), backfill.REMAINING_NOTE], 'a run that did nothing still says what is left');
  } finally {
    restoreRpc();
  }
  const cli = runCliChild(['bytecode', 'backfill', '--limit', '1']);
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /another bytecode backfill is running: cli \(pid \d+\).*Wait for it to finish/s);
  // a lease whose process died expires, and the next run takes it (and gives it back when done)
  d.prepare("UPDATE kv SET v = json_set(v, '$.expires', 1) WHERE k = ?").run(backfill.LEASE_KEY);
  mockRpc(CODES);
  try {
    const r = await backfill.runBackfill({}, quiet());
    assert.equal(r.skipped, undefined);
  } finally {
    restoreRpc();
  }
  assert.equal(d.prepare('SELECT 1 FROM kv WHERE k = ?').get(backfill.LEASE_KEY), undefined, 'released at the end');
  // a run whose lease is taken over (it stalled past the expiry) stops at the next batch
  mockRpc({ ...CODES, [F]: '0x' });
  try {
    let stolen = false;
    const steal = () => {
      if (stolen) return;
      stolen = true;
      d.prepare('UPDATE kv SET v = ? WHERE k = ?').run(JSON.stringify({ owner: 'thief', via: 'cli', pid: 1, startedAt: 1, expires: 4_000_000_000 }), backfill.LEASE_KEY);
    };
    const r = await backfill.runBackfill({ force: true }, { log: () => {}, progress: (_d, _t, note) => (/checked/.test(note ?? '') ? steal() : undefined), signal: new AbortController().signal }, { batch: 2 });
    assert.equal(r.aborted, true);
    assert.ok(r.chains[0].checked < 10, String(r.chains[0].checked));
    assert.equal(JSON.parse((d.prepare('SELECT v FROM kv WHERE k = ?').get(backfill.LEASE_KEY) as { v: string }).v).owner, 'thief', 'the new holder keeps it');
  } finally {
    restoreRpc();
    d.prepare('DELETE FROM kv WHERE k = ?').run(backfill.LEASE_KEY);
  }
});

/** Hold the thread for `ms` in one piece, as a long synchronous task would. */
const busy = (ms: number) => {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) Math.sqrt(t0);
};

test('a run that is stopped, or whose lease is taken over, stops in each step; a batch already answered is recorded in full', async () => {
  const { slicing } = await import('../src/util/async.ts');
  const ms = slicing.ms;
  const thief = () => d.prepare('UPDATE kv SET v = ? WHERE k = ?').run(JSON.stringify({ owner: 'thief', via: 'cli', pid: 1, startedAt: 1, expires: 4_000_000_000 }), backfill.LEASE_KEY);
  const unlease = () => d.prepare('DELETE FROM kv WHERE k = ?').run(backfill.LEASE_KEY);
  const stored = (d.prepare('SELECT COUNT(*) n FROM bytecode_code WHERE blob IS NOT NULL').get() as { n: number }).n;
  assert.ok(stored >= 10, String(stored));
  const realNow = Date.now;
  await settleAll();
  mockRpc({ ...CODES, [F]: '0x' });
  try {
    // step 1, a code per slice: stopped (a cancelled job) after its first slices
    slicing.ms = 0;
    d.prepare('UPDATE bytecode_code SET version = version - 1 WHERE blob IS NOT NULL').run();
    const ac = new AbortController();
    const run1 = backfill.runBackfill({}, { ...quiet(), signal: ac.signal });
    setImmediate(() => ac.abort());
    const r1 = await run1;
    assert.ok(r1.aborted && r1.reanalyzed >= 1 && r1.reanalyzed < stored, `cancelled: ${r1.reanalyzed} of ${stored} re-analyzed`);
    assert.equal(r1.inferChecked, 0);
    // its lease taken over (the run stalled past the expiry): it stops at its next look at the lease, KEEP_MS on
    const run2 = backfill.runBackfill({}, quiet());
    setImmediate(() => {
      thief();
      Date.now = () => realNow() + 10_000;
    });
    const r2 = await run2.finally(() => (Date.now = realNow));
    assert.ok(r2.aborted && r2.reanalyzed >= 1 && r2.reanalyzed < stored - r1.reanalyzed, `lease lost: ${r2.reanalyzed} of ${stored - r1.reanalyzed} re-analyzed`);
    unlease();
    // step 3: the lease taken over as it starts: no inference (step 1 re-analyzes the rest first)
    let stolen = false;
    const r3 = await backfill.runBackfill(
      {},
      {
        ...quiet(),
        progress: (_d: number, _t?: number, note?: string) => {
          if (!stolen && /inferring compilers/.test(note ?? '')) {
            stolen = true;
            thief();
          }
        },
      },
    );
    assert.equal(r1.reanalyzed + r2.reanalyzed + r3.reanalyzed, stored, 'every code re-analyzed once in the end');
    assert.deepEqual([r3.aborted, r3.inferChecked, r3.inferFull], [true, 0, false]);
    unlease();
    // step 2: the batches the provider answered before the stop are recorded in full (their answers are paid for),
    // over several slices (still one item per slice)
    const ac4 = new AbortController();
    const mocked = pool.batch;
    pool.blockNumber = async () => 9999;
    pool.batch = async (reqs, size) => {
      const r = await mocked(reqs, size);
      ac4.abort();
      return r;
    };
    const r4 = await backfill.runBackfill({ force: true }, { ...quiet(), signal: ac4.signal }, { batch: 2 });
    const checked = r4.chains.reduce((n, c) => n + c.checked, 0);
    const recorded = (d.prepare('SELECT COUNT(*) n FROM bytecode_addresses WHERE block = 9999').get() as { n: number }).n;
    assert.ok(r4.aborted && checked >= 2, JSON.stringify(r4.chains));
    assert.equal(recorded, checked, 'every address of every batch answered');
  } finally {
    Date.now = realNow;
    slicing.ms = ms;
    restoreRpc();
    unlease();
  }
  await settleAll();
});

test('a backfill run says how long the event loop was held at most while it ran (loopMaxMs), whatever held it', async () => {
  await settleAll();
  mockRpc({ ...CODES, [F]: '0x' });
  const mocked = pool.batch;
  pool.batch = async (reqs, size) => {
    const r = await mocked(reqs, size);
    // a wait that does not hold the thread, then a hold: the run lasts much longer than its longest hold
    await new Promise((res) => setTimeout(res, 300));
    busy(120);
    return r;
  };
  try {
    const r = await backfill.runBackfill({ force: true, limit: 2 }, quiet());
    assert.equal(r.chains[0].checked, 2);
    assert.ok(r.loopMaxMs >= 100, `held ${r.loopMaxMs} ms`);
    assert.ok(r.loopMaxMs < r.ms - 200, `the longest hold, not the run's length: held ${r.loopMaxMs} of ${r.ms} ms`);
  } finally {
    restoreRpc();
  }
  // the watch on its own: a wait does not count, a hold at the very end does
  const t0 = performance.now();
  const w = backfill.holdWatch();
  await new Promise((res) => setTimeout(res, 200));
  busy(60);
  const held = w.stop();
  const elapsed = performance.now() - t0;
  assert.ok(held >= 45 && held < elapsed - 120, JSON.stringify({ held, elapsed }));
  assert.equal(w.stop(), held, 'stopped once');
  // several holds: the longest one, not their sum (ten: their sum, 300 ms or more, stays far above one hold plus the
  // scheduler stalls of a loaded machine)
  const w2 = backfill.holdWatch();
  for (let i = 0; i < 10; i++) {
    busy(40);
    await new Promise((res) => setTimeout(res, 40));
  }
  const longest = w2.stop();
  assert.ok(longest >= 25 && longest < 250, `the longest of ten 40 ms holds, not their sum: ${longest}`);
});

test('no hold-watch timer outlives a run: one that cannot take the lease (the write lock is held), one another run skips, one that goes through, one that fails after taking it', async () => {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const live = new Set<unknown>();
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const t = realSet(...args);
    live.add(t);
    return t;
  }) as typeof setInterval;
  globalThis.clearInterval = ((t?: Parameters<typeof clearInterval>[0]) => {
    live.delete(t);
    return realClear(t);
  }) as typeof clearInterval;
  const { DatabaseSync } = await import('node:sqlite');
  const other = new DatabaseSync(env.dbFile);
  const wait = (d.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout;
  const F = addr(0x7a81); // the code whose re-analysis fails
  try {
    d.exec('PRAGMA busy_timeout = 0');
    other.exec('BEGIN IMMEDIATE');
    await assert.rejects(backfill.runBackfill({}, quiet()), /database is locked/);
    other.exec('ROLLBACK');
    d.exec(`PRAGMA busy_timeout = ${wait}`);
    assert.equal(live.size, 0, 'a run that could not take the lease stopped its watch');
    assert.equal(backfill.acquireLease('other-process', 'cli').ok, true);
    assert.match((await backfill.runBackfill({}, quiet())).skipped ?? '', /^another bytecode backfill is running/);
    assert.equal(live.size, 0, 'a skipped run stopped its watch');
    d.prepare('DELETE FROM kv WHERE k = ?').run(backfill.LEASE_KEY);
    mockRpc(CODES);
    try {
      await backfill.runBackfill({}, quiet());
    } finally {
      restoreRpc();
    }
    assert.equal(live.size, 0, 'a run that went through stopped its watch');
    // one that fails after taking the lease (the database, in step 1): only the run's own finally stops its watch
    const codeF = vyper03([S.getDy], body(2500, 313));
    seedContract(d, { chain: 1, address: F, name: '', verified: 0, status: 'unverified', code: codeHash(codeF) });
    store.analyzeFetched(1, F, codeF, codeHash(codeF));
    await settleAll();
    const f = store.getCode(codeHash(codeF))!;
    d.prepare('UPDATE bytecode_code SET version = version - 1 WHERE id = ?').run(f.id);
    d.exec(`CREATE TEMP TRIGGER leak_step1_fails BEFORE UPDATE ON bytecode_code WHEN OLD.id = ${f.id} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
    try {
      await assert.rejects(backfill.runBackfill({}, quiet()), /disk I\/O error/);
    } finally {
      d.exec('DROP TRIGGER IF EXISTS temp.leak_step1_fails');
      d.prepare('UPDATE bytecode_code SET version = ? WHERE id = ?').run(f.version, f.id);
    }
    assert.equal(live.size, 0, 'a run that failed after taking the lease stopped its watch');
    assert.equal(kvValue(backfill.LEASE_KEY), undefined, 'and gave the lease back');
  } finally {
    d.exec('DROP TRIGGER IF EXISTS temp.leak_step1_fails');
    forget(F);
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    d.exec(`PRAGMA busy_timeout = ${wait}`);
    d.prepare('DELETE FROM kv WHERE k = ?').run(backfill.LEASE_KEY);
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test('a drawer view or a similarTo example that reads the code of a contract indexed without it links it as the backfill would: its verified compiler lends at once', async () => {
  const { codeRecheck } = await import('../src/ingest/fetch.ts');
  const verifiedSrc = { verified: true, name: 'Pool', compiler: 'vyper:0.2.16', optimization: null, runs: null, evmVersion: '', license: '', proxy: '0', implementation: '', sourceCode: '@external\ndef f(): pass\n', abi: '', similarMatch: '' };
  /** The core fetches V with its eth_getCode rate-limited, Etherscan answering verified source. */
  async function fetchWithFailedCodeRead(a: string) {
    pool.blockNumber = async () => 4242;
    pool.batch = async (reqs) => reqs.map(() => ({ error: { code: -32005, message: 'rate limited' } })) as never;
    const es = etherscan(1);
    const realSource = es.getSourceCode;
    es.getSourceCode = async () => verifiedSrc as never;
    try {
      await fetchAddresses(1, [a]);
    } finally {
      es.getSourceCode = realSource;
      restoreRpc();
    }
  }
  async function scenario(how: 'view' | 'similarTo' | 'new', n: number) {
    const V = addr(0x7651 + n * 2); // verified vyper 0.2.16, runs P (no metadata)
    const Y = addr(0x7652 + n * 2); // unverified near copy of P: borrows P's verified compiler
    const U = addr(0x7661 + n); // ('new') an unverified contract running P
    const codeP = vyper02([S.approve, S.trusted], body(2500, 140 + n));
    const codeY = vyper02([S.approve, S.trusted], body(2500, 140 + n, 140 + n, 0.004, 8));
    const y = () => store.getCode(codeHash(codeY))!;
    const lends = () => store.verifiedCompiler(codeHash(codeP))?.version ?? null;
    await settleAll();
    seedContract(d, { chain: 1, address: Y, name: '', verified: 0, status: 'unverified', code: codeHash(codeY) });
    store.analyzeFetched(1, Y, codeY, codeHash(codeY));
    try {
      if (how === 'new') {
        // P is stored already (U runs it); V is new to the index, and its first fetch cannot read its code
        seedContract(d, { chain: 1, address: U, name: '', verified: 0, status: 'unverified', code: codeHash(codeP) });
        store.analyzeFetched(1, U, codeP, codeHash(codeP));
        store.inferCompiler(y());
        d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at, priority, discovered_via) VALUES (1, ?, 'queued', 0, 0, 'test')").run(V);
        recentFullPass();
        await fetchWithFailedCodeRead(V);
        assert.equal(y().inferred_version, null, `${how}: nothing lends a compiler yet`);
      } else {
        seedContract(d, { chain: 1, address: V, name: 'Pool', language: 'vyper', version: '0.2.16', sources: 'SV', code: codeHash(codeP) });
        store.analyzeFetched(1, V, codeP, codeHash(codeP));
        store.inferCompiler(y());
        assert.equal(y().inferred_version, '0.2.16', `${how}: Y borrows V's compiler through P`);
        recentFullPass();
        // a re-fetch whose code read failed: the index lost V's code, and the link is dropped (forgetLink)
        await fetchWithFailedCodeRead(V);
      }
      // no link yet (a first fetch), or the dropped one; either way P lends nothing while the index holds no code for V
      assert.deepEqual([store.getAddress(1, V)?.status ?? 'none', lends()], [how === 'new' ? 'none' : 'empty', null], how);
      // before the backfill checks V: its drawer (GET /api/bytecode, fetch on), or a query with V as the example
      mockRpc({ [V]: codeP });
      try {
        if (how === 'similarTo') {
          clearExamples();
          await q({ similarTo: V });
        } else await report.bytecodeDetail(1, V, {});
      } finally {
        restoreRpc();
      }
      const l = store.getAddress(1, V)!;
      assert.deepEqual([l.status, l.code_hash, l.indexed_hash], ['mismatch', codeHash(codeP), null], `${how}: linked as code the index has none of`);
      assert.equal(lends(), '0.2.16', `${how}: P lends V's compiler again`);
      assert.ok(store.inferenceDue(y()), `${how}: the new link marked Y`);
      assert.ok(addrs(await q({ selectors: [S.trusted, S.approve] })).includes(V), `${how}: V is found by its code`);
      mockRpc({ [V]: codeP });
      try {
        await backfill.runBackfill({ limit: 2000 }, quiet());
      } finally {
        restoreRpc();
      }
      assert.equal(y().inferred_version, '0.2.16', `${how}: Y has the verified compiler before the core reads V's code again`);
      assert.ok(addrs(await q({ bytecodeCompiler: 'vyper:0.2.16' })).includes(Y), how);
      // the core reads V's code again (the next fetch run): the link is 'ok', and P lends the same
      mockRpc({ [V]: codeP });
      try {
        assert.equal(await codeRecheck(1, { max: 500 }), 1);
      } finally {
        restoreRpc();
      }
      assert.deepEqual([store.getAddress(1, V)?.status, lends()], ['ok', '0.2.16'], how);
    } finally {
      forget(V, Y, U);
    }
  }
  await scenario('view', 1);
  await scenario('similarTo', 2);
  await scenario('new', 3);
  // the core reads V2's code again while a similarTo example's own read of it is in flight: the example links what the
  // index holds then ('ok'), so V2 counts once
  {
    const { codeRecheck } = await import('../src/ingest/fetch.ts');
    await settleAll();
    const V1 = addr(0x7a71); // verified vyper 0.2.15, runs P (indexed with it)
    const V2 = addr(0x7a72); // verified vyper 0.2.16, indexed without code: codeRecheck's target
    const codeP = vyper02([S.approve, S.balanceOf], body(2400, 4401));
    const P = codeHash(codeP);
    try {
      seedContract(d, { chain: 1, address: V1, name: 'P1', language: 'vyper', version: '0.2.15', sources: 'S1', code: P });
      store.analyzeFetched(1, V1, codeP, P);
      seedContract(d, { chain: 1, address: V2, name: 'P2', language: 'vyper', version: '0.2.16', sources: 'S2', code: undefined });
      d.prepare('UPDATE contracts SET fetched_at = 1, code_size = NULL WHERE chain_id = 1 AND address = ?').run(V2);
      clearExamples();
      let reread = -1;
      let raced = false;
      pool.blockNumber = async () => 4242;
      pool.batch = (async (reqs: { method: string; params: unknown[] }[]) => {
        if (!raced && reqs.some((r) => r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === V2)) {
          raced = true;
          reread = await codeRecheck(1, { max: 500 });
        }
        return reqs.map((r) => (r.method === 'eth_getCode' ? { result: [V1, V2].includes(String(r.params[0]).toLowerCase()) ? codeP : '0x' } : { result: `0x${'0'.repeat(64)}` }));
      }) as never;
      try {
        await q({ similarTo: V2 }, { allowPartial: true });
      } finally {
        restoreRpc();
      }
      assert.equal(reread, 1, 'the core read the code meanwhile');
      const l = store.getAddress(1, V2)!;
      assert.deepEqual([l.status, l.code_hash, l.indexed_hash], ['ok', P, null], 'linked as the code the index holds now');
      assert.equal(store.verifiedCompiler(P)?.version, '0.2.15', 'V2 counted once (a tie, 0.2.15 first)');
    } finally {
      forget(V1, V2);
    }
  }
  // a contract the core has not fetched yet is linked 'ok' (its fetch links it next)
  for (const status of ['queued', 'fetching']) assert.deepEqual(store.onDemandLink({ code_hash: null, status }, 'h1'), { status: 'ok', indexedHash: null });
  assert.deepEqual(store.onDemandLink({ code_hash: null, status: 'error' }, 'h1'), { status: 'mismatch', indexedHash: null });
  assert.deepEqual(store.onDemandLink({ code_hash: 'h0', status: 'unverified' }, 'h1'), { status: 'mismatch', indexedHash: 'h0' });
  assert.deepEqual(store.onDemandLink({ code_hash: 'h1', status: 'unverified' }, 'h1'), { status: 'ok', indexedHash: null });
});

test('bytecodeFlags: opcodes the code uses, verified or not, minimal proxies judged by their target; alone and narrowing', async () => {
  const H = addr(0x7301); // unverified, a live SELFDESTRUCT after a JUMPDEST
  const H1 = addr(0x7302); // its linked clone
  const codeH = `${vyper03([S.balanceOf], body(400, 91))}5b33ff`;
  seedContract(d, { chain: 1, address: H, name: '', verified: 0, status: 'unverified', code: codeHash(codeH) });
  seedContract(d, { chain: 1, address: H1, name: '', verified: 0, status: 'clone', code: codeHash(clone(H)), implementation: H, proxyKind: 'eip1167' });
  store.analyzeFetched(1, H, codeH, codeHash(codeH));
  store.analyzeFetched(1, H1, clone(H), codeHash(clone(H)));
  const feats = (a: string) => (d.prepare("SELECT feature FROM features WHERE address = ? AND feature LIKE 'code:%' ORDER BY feature").all(a) as { feature: string }[]).map((f) => f.feature);
  assert.deepEqual(feats(H), ['code:selfdestruct']);
  const sd = await q({ bytecodeFlags: ['selfdestruct'] });
  assert.deepEqual(addrs(sd), [H, H1].sort(), 'the clone runs code that can self-destruct (delegated)');
  assert.deepEqual(ev(sd, H), ['bytecode uses SELFDESTRUCT']);
  assert.equal(sd.results.find((r) => r.address === H1)?.match, 'clone');
  const dc = await q({ bytecodeFlags: ['delegatecall'] });
  assert.ok(!addrs(dc).includes(H1), 'a minimal proxy is not a DELEGATECALL user of its own: it is judged by its target');
  const any = await q({ bytecodeFlags: ['code:SELFDESTRUCT', 'create'], bytecodeFlagsMode: 'any' });
  assert.deepEqual(addrs(any), [H, H1].sort());
  assert.deepEqual(ev(any, H), ['bytecode uses SELFDESTRUCT (1 of 2)']);
  // from an HTTP body or CLI --where they are stored canonical (so the commitment does not depend on spelling)
  const cond = reg.conditions().find((c) => c.key === 'bytecodeFlags')!;
  assert.deepEqual(cond.sanitize!({ bytecodeFlags: 'code:SELFDESTRUCT, create create', bytecodeFlagsMode: 'any' }), { bytecodeFlags: ['selfdestruct', 'create'], bytecodeFlagsMode: 'any' });
  assert.deepEqual(addrs(await q({ bytecodeFlags: ['selfdestruct', 'create'] })), [], 'all of them');
  // narrowing a core condition (filter): the same code, then the flags
  const same = await q({ sameCodeAs: H, bytecodeFlags: ['selfdestruct'] } as never);
  assert.ok(addrs(same).includes(H));
  assert.deepEqual(addrs(await q({ sameCodeAs: H, bytecodeFlags: ['create'] } as never)), []);
  await assert.rejects(q({ bytecodeFlags: ['jump'] }), /bytecodeFlags: "jump" is not one of delegatecall/);
  await assert.rejects(q({ bytecodeFlags: ['create'], bytecodeFlagsMode: 'most' }), /bytecodeFlagsMode: "all" or "any"/);
  forget(H, H1);
});

/* ------------------------------------------------------------------ integration fixes */

test('code:* features through the core: a minimal proxy is no direct match of its own; contracts not linked yet make the list partial (422)', async () => {
  const H = addr(0x7311); // unverified, a live SELFDESTRUCT (and so code:selfdestruct)
  const H1 = addr(0x7312); // its linked clone: code:delegatecall would match its shell, never code:selfdestruct
  const codeH = `${vyper03([S.balanceOf], body(400, 92))}5b33ff`;
  seedContract(d, { chain: 1, address: H, name: '', verified: 0, status: 'unverified', code: codeHash(codeH) });
  seedContract(d, { chain: 1, address: H1, name: '', verified: 0, status: 'clone', code: codeHash(clone(H)), implementation: H, proxyKind: 'eip1167' });
  store.analyzeFetched(1, H, codeH, codeHash(codeH));
  store.analyzeFetched(1, H1, clone(H), codeHash(clone(H)));
  try {
    const sd = await q({ features: ['code:selfdestruct'] });
    assert.ok(addrs(sd).includes(H) && addrs(sd).includes(H1));
    assert.equal(sd.results.find((r) => r.address === H)?.match, 'direct');
    assert.equal(sd.results.find((r) => r.address === H1)?.match, 'clone', 'the clone comes back through the expansion, as a clone of the match');
    const dc = await q({ features: ['code:delegatecall'] });
    assert.ok(!addrs(dc).includes(H1), 'its DELEGATECALL shell does not make a clone a code:delegatecall match');
    assert.equal(sd.partial, false);

    // An indexed contract with code that nothing linked yet (fetched before the feature, say): its code:* rows are
    // missing, so the core reports the list as partial and names the fix (the Index page among them).
    const P = addr(0x7313);
    seedContract(d, { chain: 1, address: P, name: '', verified: 0, status: 'unverified', code: codeHash(codeH) });
    await assert.rejects(
      q({ features: ['code:selfdestruct'] }),
      (e: Error & { status?: number }) =>
        e.status === 422 && /Code features: 1 indexed contract\(s\) on Ethereum are not checked by the bytecode feature yet/.test(e.message) && /#\/index/.test(e.message),
    );
    const partial = await q({ features: ['code:selfdestruct'] }, { allowPartial: true });
    assert.equal(partial.partial, true);
    assert.equal(store.featureCoverage(1, ['code:foo']), null, 'a feature another analyzer writes is not this one to vouch for');
    assert.equal(store.featureCoverage(1, ['vy:nonreentrant']), null);
    assert.equal(store.featureCoverage(1, ['code:solc:0.8.19'])?.pending, 1);
    store.analyzeFetched(1, P, codeH, codeHash(codeH)); // what the backfill does
    const done = await q({ features: ['code:selfdestruct'] });
    assert.equal(done.partial, false);
    assert.ok(addrs(done).includes(P));
    forget(P);
  } finally {
    forget(H, H1);
  }
});

test('migration 142: code:* rows written for a minimal proxy shell before are removed, other rows stay', () => {
  const H = addr(0x7321);
  const H1 = addr(0x7322);
  const codeH = `${vyper03([S.balanceOf], body(400, 93))}5b33ff`;
  seedContract(d, { chain: 1, address: H, name: '', verified: 0, status: 'unverified', code: codeHash(codeH) });
  seedContract(d, { chain: 1, address: H1, name: '', verified: 0, status: 'clone', code: codeHash(clone(H)), implementation: H, proxyKind: 'eip1167' });
  store.analyzeFetched(1, H, codeH, codeHash(codeH));
  store.analyzeFetched(1, H1, clone(H), codeHash(clone(H)));
  d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'code:delegatecall'), (1, ?, 'inherits:Proxy')").run(H1, H1); // as an older analyzer wrote
  const m = store.MIGRATIONS.find((x) => x.id === '142-bytecode-no-proxy-shell-features')!;
  d.exec(m.sql);
  const feats = (a: string) => (d.prepare('SELECT feature FROM features WHERE address = ? ORDER BY feature').all(a) as { feature: string }[]).map((f) => f.feature);
  assert.deepEqual(feats(H1), ['inherits:Proxy']);
  assert.deepEqual(feats(H), ['code:selfdestruct']);
  forget(H, H1);
});

test('catch-up (server start): with more pending than one scheduled run checks, the backfill runs again and again until none is pending', async () => {
  const extra = Array.from({ length: 5 }, (_, i) => addr(0x7400 + i));
  const codes: Record<string, string> = { ...CODES };
  for (const [i, a] of extra.entries()) {
    codes[a] = vyper03([S.balanceOf], body(300, 200 + i));
    seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'unverified', code: codeHash(codes[a]) });
  }
  const notes: string[] = [];
  try {
    assert.equal(backfill.totalPending(), 5);
    const idle = await backfill.catchUp(new AbortController().signal, (m) => notes.push(m));
    assert.deepEqual(idle, { runs: 0, pending: 5 }, 'no more than the schedule checks in one run: nothing to catch up');
    mockRpc(codes);
    const r = await backfill.catchUp(new AbortController().signal, (m) => notes.push(m), { threshold: 1, limit: 2 });
    assert.deepEqual(r, { runs: 3, pending: 0 }, '2 + 2 + 1');
    assert.ok(notes.some((n) => /5 indexed contract\(s\) are not checked yet/.test(n)));
    const lanes = d.prepare("SELECT COUNT(*) n FROM jobs WHERE type = 'bytecode:backfill' AND params LIKE '%\"limit\":2%'").get() as { n: number };
    assert.equal(lanes.n, 3, 'three scheduled-lane jobs');
    // every remaining check fails: it stops instead of spinning
    for (const a of extra) d.prepare('DELETE FROM bytecode_addresses WHERE address = ?').run(a);
    pool.batch = async (reqs) => reqs.map(() => ({ error: { code: -32005, message: 'rate limited' } }));
    const stuck = await backfill.catchUp(new AbortController().signal, (m) => notes.push(m), { threshold: 1, limit: 10 });
    assert.equal(stuck.runs, 1);
    assert.equal(stuck.pending, 5);
    assert.ok(notes.some((n) => /stopped with 5 still pending/.test(n)));
    // a stopped service stops waiting
    const ac = new AbortController();
    ac.abort();
    assert.deepEqual(await backfill.catchUp(ac.signal, () => undefined, { threshold: 1 }), { runs: 0, pending: 5 });
    // BLAST_BYTECODE_CATCH_UP=off leaves the backlog to the schedule
    process.env.BLAST_BYTECODE_CATCH_UP = 'off';
    try {
      assert.deepEqual(await backfill.catchUp(new AbortController().signal, (m) => notes.push(m), { threshold: 1 }), { runs: 0, pending: 5 });
      assert.ok(notes.some((n) => /BLAST_BYTECODE_CATCH_UP=off leaves them to the schedule/.test(n)));
    } finally {
      delete process.env.BLAST_BYTECODE_CATCH_UP;
    }
    // someone cancels the run: the catch-up does not start another one
    mockRpc(codes);
    const fast = pool.batch;
    pool.batch = async (reqs) => {
      await new Promise((r) => setTimeout(r, 150));
      return fast(reqs);
    };
    const running = backfill.catchUp(new AbortController().signal, (m) => notes.push(m), { threshold: 1, limit: 1 });
    let job: { id: string } | undefined;
    for (let i = 0; i < 100 && !job; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = jobs.listJobs({ type: 'bytecode:backfill', status: 'running' })[0];
    }
    assert.ok(job, 'the catch-up started a backfill');
    jobs.cancelJob(job!.id);
    const cancelled = await running;
    assert.equal(cancelled.runs, 1, 'no second run after a cancel');
    assert.ok(notes.some((n) => /was cancelled/.test(n)));
  } finally {
    restoreRpc();
    forget(...extra);
  }
  assert.ok(reg.services().some((s) => s.id === 'bytecode:catch-up'), 'registered as a service (server only)');
});

test('the result enricher yields to other work every few hundred rows (a 5,000-row result must not block the server)', async () => {
  const enricher = reg.resultEnrichers().find((e) => e.id === 'bytecode')!;
  const rows = Array.from({ length: 900 }, (_, i) => ({ chainId: 1, address: addr(0x90000 + i), extras: {} as Record<string, unknown> }));
  let ticks = 0;
  const tick = () => {
    ticks++;
    if (ticks < 50) setImmediate(tick);
  };
  setImmediate(tick);
  await enricher.enrich(rows as never, { query: {}, chains: [1], blocks: { '1': null }, signal: new AbortController().signal, warn: () => undefined } as never);
  assert.ok(ticks >= 2, `other callbacks ran while it worked (${ticks})`);
});

test("backfill: a chain whose head block cannot be read is an error in that chain's summary, and the run goes on with the other chains", async () => {
  const [OP, BASE] = [10, 8453];
  const onOp = addr(0x7700);
  const onBase = addr(0x7701);
  const codes: Record<string, string> = { [onOp]: vyper03([S.transfer], body(220, 950)), [onBase]: vyper03([S.approve], body(220, 951)) };
  seedContract(d, { chain: OP, address: onOp, name: '', verified: 0, status: 'unverified', code: codeHash(codes[onOp]) });
  seedContract(d, { chain: BASE, address: onBase, name: '', verified: 0, status: 'unverified', code: codeHash(codes[onBase]) });
  const op = rpc(OP);
  const base = rpc(BASE);
  const saved = [op, base].map((p) => ({ p, blockNumber: p.blockNumber, batch: p.batch }));
  // OP's RPC is down (the pool already tried every endpoint); Base answers. Ethereum is served by mockRpc.
  op.blockNumber = async () => {
    throw new Error('rpc request on chain 10 failed: HTTP 503');
  };
  op.batch = async () => {
    throw new Error('not expected: no eth_getCode without a block');
  };
  base.blockNumber = async () => 777;
  base.batch = async (reqs) => reqs.map((r) => (r.method === 'eth_getCode' ? { result: codes[String(r.params[0]).toLowerCase()] ?? '0x' } : { error: { code: -1, message: 'not mocked' } }));
  mockRpc(codes);
  try {
    const job = await jobs.waitForJob(jobs.startJob('bytecode:backfill', {}), 20_000);
    assert.equal(job.status, 'done', `the run is not failed as a whole: ${job.error ?? ''}`);
    const r = job.result as { chains: { chainId: number; todo: number; checked: number; ok: number; errors: number; rpcCalls: number; block: number | null; error?: string }[]; remaining: number };
    const opSum = r.chains.find((c) => c.chainId === OP)!;
    assert.deepEqual([opSum.todo, opSum.checked, opSum.errors, opSum.block], [1, 0, 1, null], 'one error: its head block');
    assert.match(opSum.error ?? '', /head block could not be read: rpc request on chain 10 failed: HTTP 503/);
    const baseSum = r.chains.find((c) => c.chainId === BASE)!;
    assert.deepEqual([baseSum.checked, baseSum.ok, baseSum.errors, baseSum.block], [1, 1, 0, 777], 'the next chain is checked');
    assert.equal(store.getAddress(BASE, onBase)?.status, 'ok');
    assert.equal(store.getAddress(OP, onOp), undefined, "OP's contract is left for the next run, not marked as failed");
    assert.ok(r.remaining >= 1 && r.remaining === backfill.totalPending(), 'and it is still counted as left to check');
    assert.ok(job.log.some((l) => /OP Mainnet: the head block could not be read .*HTTP 503.*1 contract\(s\) left for the next run/.test(l)), job.log.join('\n'));
  } finally {
    for (const s of saved) Object.assign(s.p, { blockNumber: s.blockNumber, batch: s.batch });
    restoreRpc();
    forget(onOp, onBase);
  }
});

test("backfill: contracts indexed on a chain the registry does not know are an error in that chain's summary, and the run goes on with the other chains", async () => {
  const [UNKNOWN, BASE] = [5, 8453]; // 5 sorts before 8453: the run must go on past it
  const lost = addr(0x7702);
  const onBase = addr(0x7703);
  const codes: Record<string, string> = { [onBase]: vyper03([S.transfer], body(220, 952)) };
  // Rows under a chain id no longer in src/chains.ts (or written by another build): no RPC to check them with.
  seedContract(d, { chain: UNKNOWN, address: lost, name: '', verified: 0, status: 'unverified', code: codeHash(vyper03([S.approve], body(220, 953))) });
  seedContract(d, { chain: BASE, address: onBase, name: '', verified: 0, status: 'unverified', code: codeHash(codes[onBase]) });
  const base = rpc(BASE);
  const saved = { blockNumber: base.blockNumber, batch: base.batch };
  base.blockNumber = async () => 778;
  base.batch = async (reqs) => reqs.map((r) => (r.method === 'eth_getCode' ? { result: codes[String(r.params[0]).toLowerCase()] ?? '0x' } : { error: { code: -1, message: 'not mocked' } }));
  mockRpc(codes);
  try {
    const job = await jobs.waitForJob(jobs.startJob('bytecode:backfill', {}), 20_000);
    assert.equal(job.status, 'done', `the run is not failed as a whole: ${job.error ?? ''}`);
    const r = job.result as { chains: { chainId: number; todo: number; checked: number; ok: number; errors: number; block: number | null; error?: string }[]; remaining: number };
    const lostSum = r.chains.find((c) => c.chainId === UNKNOWN)!;
    assert.deepEqual([lostSum.todo, lostSum.checked, lostSum.errors, lostSum.block], [1, 0, 1, null], 'one error: no RPC to ask');
    assert.match(lostSum.error ?? '', /^not in the chain registry/);
    const baseSum = r.chains.find((c) => c.chainId === BASE)!;
    assert.deepEqual([baseSum.checked, baseSum.ok, baseSum.errors, baseSum.block], [1, 1, 0, 778], 'the other chains are checked');
    assert.equal(store.getAddress(BASE, onBase)?.status, 'ok');
    assert.equal(store.getAddress(UNKNOWN, lost), undefined, 'left as it was');
    assert.ok(job.log.some((l) => /chain 5: not in the chain registry, so its 1 contract\(s\) cannot be checked/.test(l)), job.log.join('\n'));
  } finally {
    Object.assign(base, saved);
    restoreRpc();
    forget(lost, onBase);
  }
});
