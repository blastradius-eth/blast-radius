import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { prepareEnv } from './helpers.ts';

const env = prepareEnv({ features: 'none', env: { BLAST_EVM_BIN: '', BLAST_DECOMPILE_TIMEOUT_MS: '8000' } });
const network = globalThis.fetch;
globalThis.fetch = (async () => { throw new Error('Live network is forbidden in incident code fixtures.'); }) as typeof fetch;
const { rpc } = await import('../src/sources/rpc.ts');
const { EIP1967_IMPL_SLOT, EIP1967_BEACON_SLOT, ZOS_IMPL_SLOT } = await import('../src/analyze/bytecode.ts');
const service = await import('../src/features/incident/code.ts');
const runner = await import('../src/features/bytecode/decompile-run.ts');
const pool = rpc(1);
const originalCall = pool.call;
const originalBatch = pool.batch;
const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const word = (a: string) => `0x${a.slice(2).padStart(64, '0')}`;
const ZERO = `0x${'0'.repeat(64)}`;
const HASH = `0x${'ab'.repeat(32)}`;
const A = address(1), I = address(2), B = address(3);
const DIRECT = '0x60006000f3';
const SHELL = `0x363d3d373d3d3d363d73${I.slice(2)}5af43d82803e903d91602b57fd5bf3`;
const DELEGATE = '0x60006000f4';
let headerHash = HASH;
let code = new Map<string, string>();
let slots = new Map<string, string>();
let missingCode = new Set<string>();
let missingSlot = new Set<string>();
let beacon: string | null = I;
let requests: { method: string; params: unknown[] }[] = [];

function reset() {
  headerHash = HASH; code = new Map([[A, DIRECT], [I, DIRECT]]); slots = new Map();
  missingCode = new Set(); missingSlot = new Set(); beacon = I; requests = [];
}
function answer(method: string, params: unknown[]): unknown {
  requests.push({ method, params });
  if (method === 'eth_getBlockByNumber') return { number: '0x64', timestamp: '0x65', hash: headerHash };
  if (method === 'eth_getCode') return missingCode.has(String(params[0])) ? undefined : code.get(String(params[0])) ?? '0x';
  if (method === 'eth_getStorageAt') return missingSlot.has(String(params[1])) ? undefined : slots.get(String(params[1])) ?? ZERO;
  if (method === 'eth_call') return beacon === null ? undefined : word(beacon);
  throw new Error(`Unexpected fixture request ${method}`);
}
pool.call = async function <T>(method: string, params: unknown[]): Promise<T> {
  const got = answer(method, params);
  if (got === undefined) throw new Error('Fixture unavailable');
  return got as T;
};
pool.batch = async (items) => items.map((item) => {
  const result = answer(item.method, item.params);
  return result === undefined ? { error: { code: -32000, message: 'Fixture unavailable' } } : { result };
});
after(() => {
  pool.call = originalCall; pool.batch = originalBatch; globalThis.fetch = network;
  runner.dropSpareForTests(); env.cleanup();
});

test('pinned code snapshots preserve raw hashes and perform no header reads for a caller-owned assessment', async () => {
  reset();
  const at = await service.readAssessmentBlock(1, 100n);
  const snapshot = await service.readDeploymentSnapshot(1, A, at);
  assert.equal(at.statePosition, 'end-of-block');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.executable?.code, DIRECT);
  assert.equal(snapshot.deployment?.codeHash, snapshot.executable?.codeHash);
  assert.match(snapshot.executable!.codeHash, /^[0-9a-f]{64}$/);
  assert.match(snapshot.executable!.keccak256, /^0x[0-9a-f]{64}$/);
  assert.equal(requests.filter((r) => r.method === 'eth_getBlockByNumber').length, 1);
  assert.equal(requests.find((r) => r.method === 'eth_getCode')?.params[1], '0x64');
  await service.assertAssessmentBlock(at);
});

test('confirmed empty code is distinct from a missing code read', async () => {
  reset(); code.set(A, '0x');
  const empty = await service.readDeploymentSnapshot(1, A, 100n);
  assert.equal(empty.status, 'no-code');
  assert.equal(empty.deployment?.size, 0);
  assert.equal(empty.executable, null);
  missingCode.add(A);
  const unknown = await service.readDeploymentSnapshot(1, A, 100n);
  assert.equal(unknown.status, 'incomplete');
  assert.equal(unknown.complete, false);
  assert.equal(unknown.deployment, null);
  assert.equal(unknown.executable, null);
});

test('an exact minimal proxy labels deployment bytes separately from executable implementation bytes', async () => {
  reset(); code.set(A, SHELL);
  const snapshot = await service.readDeploymentSnapshot(1, A, 100n);
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.proxy.kind, 'eip1167');
  assert.equal(snapshot.proxy.implementation, I);
  assert.equal(snapshot.deployment?.role, 'deployment');
  assert.equal(snapshot.executable?.role, 'implementation');
  assert.equal(snapshot.executable?.address, I);
  assert.notEqual(snapshot.deployment?.codeHash, snapshot.executable?.codeHash);
});

test('supported storage proxy reads are pinned and an unanswered slot never becomes direct-code evidence', async () => {
  reset(); code.set(A, DELEGATE); slots.set(EIP1967_IMPL_SLOT, word(I));
  const resolved = await service.readDeploymentSnapshot(1, A, 100n);
  assert.equal(resolved.proxy.kind, 'eip1967');
  assert.equal(resolved.executable?.address, I);
  assert.equal(resolved.status, 'ok');
  assert.ok(requests.filter((r) => r.method === 'eth_getStorageAt').every((r) => r.params[2] === '0x64'));
  missingSlot.add(ZOS_IMPL_SLOT);
  const partial = await service.readDeploymentSnapshot(1, A, 100n);
  assert.equal(partial.status, 'incomplete');
  assert.equal(partial.executable, null);
  assert.equal(partial.complete, false);
});

test('an unresolved beacon is not substituted for its implementation', async () => {
  reset(); code.set(A, DELEGATE); slots.set(EIP1967_BEACON_SLOT, word(B)); beacon = null;
  const snapshot = await service.readDeploymentSnapshot(1, A, 100n);
  assert.equal(snapshot.status, 'incomplete');
  assert.equal(snapshot.proxy.kind, 'beacon');
  assert.equal(snapshot.proxy.beacon, B);
  assert.equal(snapshot.proxy.implementation, null);
  assert.equal(snapshot.executable, null);
});

test('unrecognized delegatecall and cyclic proxies remain unresolved', async () => {
  reset(); code.set(A, DELEGATE);
  const unsupported = await service.readDeploymentSnapshot(1, A, 100n);
  assert.equal(unsupported.status, 'unsupported-proxy');
  assert.equal(unsupported.executable, null);
  code.set(A, `0x363d3d373d3d3d363d73${A.slice(2)}5af43d82803e903d91602b57fd5bf3`);
  const cycle = await service.readDeploymentSnapshot(1, A, 100n);
  assert.equal(cycle.complete, false);
  assert.equal(cycle.executable, null);
  assert.match(cycle.warnings.join(' '), /cycle/);
});

test('a changed block hash rejects a completed assessment', async () => {
  reset(); const at = await service.readAssessmentBlock(1, 100n);
  headerHash = `0x${'cd'.repeat(32)}`;
  await assert.rejects(service.assertAssessmentBlock(at), /block changed/);
});

test('raw local decompilation and listing preserve worker bounds without creating an index/database', async () => {
  reset();
  assert.equal(fs.existsSync(env.dbFile), false);
  const decompiled = await service.renderRuntimeCode(DIRECT);
  assert.equal(decompiled.engine, 'local-decompiler');
  assert.ok(decompiled.decompiled);
  assert.ok(Array.isArray(decompiled.decompiled.functions));
  assert.equal(decompiled.decompiled.cached, false);
  const listing = await service.renderRuntimeCode(DIRECT, 'listing');
  assert.equal(listing.engine, 'typescript-port');
  assert.match(listing.text, /RETURN/);
  assert.equal(fs.existsSync(env.dbFile), false);
  await assert.rejects(service.renderRuntimeCode('0x0'), /even-length/);
  await assert.rejects(service.renderRuntimeCode(`0x${'00'.repeat(runner.MAX_RUNTIME_CODE + 1)}`), /limit/);
});

test('a raw decompiler failure stays incomplete without writing or consulting an address record', async () => {
  const modulePath = `${env.dir}/failed-decompiler.ts`;
  fs.writeFileSync(modulePath, "export function decompile() { throw new Error('fixture failure'); }\n");
  runner.setWorkerModulesForTests({ decompile: pathToFileURL(modulePath).href });
  try {
    const result = await service.renderRuntimeCode(DIRECT);
    assert.equal(result.complete, false);
    assert.equal(result.decompiled?.complete, false);
    assert.match(result.text, /NOT COMPLETE/);
    assert.match(result.warnings.join(' '), /fixture failure/);
    assert.equal(fs.existsSync(env.dbFile), false);
  } finally {
    runner.setWorkerModulesForTests(null);
  }
});
