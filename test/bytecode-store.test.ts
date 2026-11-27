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
  // routes and commands include the code view's (disasm, decompile), migrations its cache (143-bytecode-decompiled); the health check is the native disassembler's
  assert.deepEqual(loaded[0].registered, { routes: 6, commands: 7, conditions: 4, resultEnrichers: 1, codeAnalyzers: 1, sourceAnalyzers: 1, migrations: 4, jobs: 1, services: 1, schedules: 1, healthChecks: 1 });
  for (const t of ['bytecode_code', 'bytecode_selectors', 'bytecode_lsh', 'bytecode_addresses', 'bytecode_signatures', 'bytecode_decompiled', 'bytecode_event_signatures'])
    assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t);
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'bytecode_code_proxy_target'").get());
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

test('compiler inference: "nothing similar" is asked again once newer reference code is indexed (an unverified copy analyzed before its original)', async () => {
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
  // the original arrives (a code with a metadata version: a reference), and the copy is found
  const t0 = Math.floor(Date.now() / 1000);
  seedContract(d, { chain: 1, address: V, name: '', verified: 0, status: 'unverified', code: codeHash(codeV) });
  store.analyzeFetched(1, V, codeV, codeHash(codeV));
  assert.ok(store.referenceAt() >= t0, 'storing a code with a metadata version marks a new reference');
  const found = await q({ bytecodeCompiler: 'vyper:0.3.9' });
  assert.deepEqual(addrs(found), [U, V].sort());
  assert.match(ev(found, U)[0], /^vyper 0\.3\.9 inferred: bytecode 9\d% similar to 0x0000…7102 \(no compiler metadata\)$/);
  const u = store.getCode(codeHash(codeU))!;
  assert.deepEqual([u.inferred_compiler, u.inferred_version, u.inferred_from], ['vyper', '0.3.9', codeHash(codeV)], 'the new answer is stored');
  // a stored "nothing" newer than every reference is trusted (no work per query) ...
  d.prepare('UPDATE bytecode_code SET inferred_compiler = NULL, inferred_version = NULL, inferred_from = NULL, inferred_similarity = NULL, inferred_at = ? WHERE id = ?').run(4_000_000_000, u.id);
  assert.ok(!addrs(await q({ bytecodeCompiler: 'vyper:0.3.9' })).includes(U));
  // ... until a reference appears after it: then the condition (and the backfill's inference pass) asks again
  d.prepare("INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES ('bytecode:reference-at', ?, 0)").run(JSON.stringify(4_000_000_001));
  assert.ok(addrs(await q({ bytecodeCompiler: 'vyper:0.3.9' })).includes(U));
  d.prepare('UPDATE bytecode_code SET inferred_compiler = NULL, inferred_version = NULL, inferred_from = NULL, inferred_similarity = NULL, inferred_at = 1 WHERE id = ?').run(u.id);
  mockRpc(CODES);
  try {
    const r = await backfill.runBackfill({}, quiet());
    assert.ok(r.inferChecked >= 1 && r.inferred >= 1, JSON.stringify(r));
  } finally {
    restoreRpc();
  }
  assert.equal(store.getCode(codeHash(codeU))!.inferred_version, '0.3.9');
  // a verified contract with code is a reference too (the source analyzer marks it)
  d.prepare("DELETE FROM kv WHERE k = 'bytecode:reference-at'").run();
  const analyzer = reg.sourceAnalyzers().find((x) => x.id === 'bytecode')!;
  analyzer.analyze({ chainId: 1, address: A, files: [], language: 'vyper', analysis: {} as never });
  assert.ok(store.referenceAt() >= t0);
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
    d.prepare('UPDATE bytecode_code SET inferred_compiler = NULL, inferred_version = NULL, inferred_from = NULL, inferred_similarity = NULL, inferred_at = 1 WHERE id = ?').run(u2.id);
    d.prepare("DELETE FROM kv WHERE k = 'bytecode:reference-at'").run();
  };
  // control: the same code, but run by an unverified contract only: no reference, the stored "nothing" stands
  reset();
  seedContract(d, { chain: 1, address: W2, name: '', verified: 0, status: 'unverified', code: codeHash(codeV2) });
  mockRpc({ [W2]: codeV2 });
  try {
    await backfill.runBackfill({}, quiet());
  } finally {
    restoreRpc();
  }
  assert.equal(store.referenceAt(), 0, 'an unverified code without metadata is no reference');
  assert.ok(!addrs(await q({ bytecodeCompiler: 'vyper:0.2.16' })).includes(U2));
  forget(W2);
  // forget that code too, so the original below brings it into the analysis for the first time
  const w2 = store.getCode(codeHash(codeV2))!;
  for (const t of ['bytecode_selectors', 'bytecode_lsh']) d.prepare(`DELETE FROM ${t} WHERE code_id = ?`).run(w2.id);
  d.prepare('DELETE FROM bytecode_code WHERE id = ?').run(w2.id);
  // the verified original's code enters the analysis through the backfill: a reference, and the copy is found
  reset();
  seedContract(d, { chain: 1, address: V2, name: 'Pool', language: 'vyper', version: '0.2.16', sources: 'SV2', code: codeHash(codeV2) });
  mockRpc({ [V2]: codeV2 });
  try {
    await backfill.runBackfill({ limit: 1 }, quiet());
  } finally {
    restoreRpc();
  }
  assert.ok(store.referenceAt() > 1, 'marked when the verified code was analyzed');
  const found = await q({ bytecodeCompiler: 'vyper:0.2.16' });
  assert.ok(addrs(found).includes(U2), 'the unverified copy, analyzed before its original, gets its compiler');
  assert.match(ev(found, U2)[0], /^vyper 0\.2\.16 inferred: bytecode 9\d% similar to verified 0x0000…7112/);
  forget(U2, V2);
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
  assert.equal(store.inferCompiler(store.getCode(codeHash(codeW))!)?.version, '0.3.8', 'once an indexed contract runs it, it does');
  forget(W, N2);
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
