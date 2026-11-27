/**
 * The code view's disassembler runs (decompile-run.ts) remember a code whose disassembly was stopped at the hard time
 * limit, as evm-native.ts remembers the codes the native tool ran out of time on: for ten minutes a request that gives
 * it no more time gets the 503 at once, without a worker or a run slot (nothing of such a run is kept to serve again,
 * so each repeat once held a disassembly slot for the whole limit). A stub disassembler that never returns stands in
 * for crafted code. One that ran out of the worker's memory is remembered likewise (its 500 was not, so every repeat
 * ran it again in a slot until it failed), until the server gives a run more memory.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({
  features: 'bytecode',
  featuresDir,
  // (no native tool: the evm view goes to the port, here the stub)
  env: { BLAST_DECOMPILE_TIMEOUT_MS: '', BLAST_DECOMPILE_MEMORY_MB: '', BLAST_DECOMPILE_CONCURRENCY: '1', BLAST_DECOMPILE_CACHE_MB: '', BLAST_EVM_BIN: '/nonexistent/evm' },
});
after(env.cleanup);
const { d } = await bootTest(env);
const store = await import('../src/features/bytecode/store.ts');
const run = await import('../src/features/bytecode/decompile-run.ts');
after(() => run.setWorkerModulesForTests(null));

const sha = (hex: string) => crypto.createHash('sha256').update(Buffer.from(hex.slice(2), 'hex')).digest('hex');
const SLOW = '0x6001600201600055';
const OTHER = '0x6002600301600055';
for (const [i, c] of [SLOW, OTHER].entries()) {
  const a = `0x${(0xa0 + i).toString(16).padStart(40, '0')}`;
  seedContract(d, { chain: 1, address: a, name: `C${i}`, verified: 1, status: 'fetched', code: sha(c) });
  store.analyzeFetched(1, a, c, sha(c));
}
const stub = path.join(env.dir, 'disasm-busy.mjs');
fs.writeFileSync(stub, 'export function evmAsm() { for (;;) {} } export function listing() { for (;;) {} }');
const hog = path.join(env.dir, 'disasm-hog.mjs');
fs.writeFileSync(hog, 'export function evmAsm() { return "STOP"; } export function listing() { const keep = []; for (;;) keep.push(new Array(1e6).fill(Math.random())); }');
const withMemory = async <T>(mb: string, fn: () => Promise<T>): Promise<T> => {
  const old = process.env.BLAST_DECOMPILE_MEMORY_MB;
  process.env.BLAST_DECOMPILE_MEMORY_MB = mb;
  try {
    return await fn();
  } finally {
    if (old === undefined) delete process.env.BLAST_DECOMPILE_MEMORY_MB;
    else process.env.BLAST_DECOMPILE_MEMORY_MB = old;
  }
};

type HttpErr = Error & { status?: number; headers?: Record<string, string> };

test('a listing stopped at the hard limit is remembered: a repeat gets the 503 at once, without a run slot', async () => {
  run.setWorkerModulesForTests({ disasm: pathToFileURL(stub).href });
  run.clearDisasmCacheForTests();
  let t = Date.now();
  await assert.rejects(run.disasmText(sha(SLOW), 'listing', { timeoutMs: 1000 }), (e: HttpErr) => {
    assert.equal(e.status, 503);
    assert.equal(e.message, 'The disassembler did not finish within 1 s.');
    return true;
  });
  assert.ok(Date.now() - t >= 900, 'the first run takes its time limit');
  // the only run slot is busy with another code's listing: the remembered code does not wait for it
  const other = run.disasmText(sha(OTHER), 'listing', { timeoutMs: 1000 }).catch((e: HttpErr) => e);
  await new Promise((r) => setTimeout(r, 100));
  const started = run.workerStats.fresh + run.workerStats.spare;
  t = Date.now();
  await assert.rejects(run.disasmText(sha(SLOW), 'listing', { timeoutMs: 1000 }), (e: HttpErr) => {
    assert.equal(e.status, 503);
    assert.equal(e.message, 'The disassembler did not finish within 1 s on this code before, so it is not run on it again for ten minutes.');
    assert.ok(Number(e.headers?.['Retry-After']) > 590 && Number(e.headers?.['Retry-After']) <= 600, e.headers?.['Retry-After']);
    return true;
  });
  assert.ok(Date.now() - t < 200, `answered in ${Date.now() - t} ms`);
  assert.equal(run.workerStats.fresh + run.workerStats.spare, started, 'no worker started for it');
  assert.equal(((await other) as HttpErr).status, 503);
  // the other view of the code is its own run; a request that gives it more time runs it again
  await assert.rejects(run.disasmText(sha(SLOW), 'evm', { timeoutMs: 1000 }), (e: HttpErr) => /^The disassembler did not finish within 1 s\. \(wjmelements\/evm not used: /.test(e.message));
  t = Date.now();
  await assert.rejects(run.disasmText(sha(SLOW), 'listing', { timeoutMs: 1500 }), (e: HttpErr) => e.message === 'The disassembler did not finish within 2 s.');
  assert.ok(Date.now() - t >= 1400, 'run again with more time');
  // the real disassembler is another version: its runs are not refused for the stub's
  run.setWorkerModulesForTests(null);
  assert.match(await run.disasmText(sha(SLOW), 'listing', { timeoutMs: 5000 }), /^0000 {2}PUSH1 0x01/);
  assert.equal(run.liveWorkers(), 0);
});

test('a listing that ran out of memory is remembered: a repeat gets the 500 at once, until a run is given more memory', async () => {
  run.setWorkerModulesForTests({ disasm: pathToFileURL(hog).href });
  run.clearDisasmCacheForTests();
  await withMemory('64', async () => {
    await assert.rejects(run.disasmText(sha(SLOW), 'listing', { timeoutMs: 20_000 }), (e: HttpErr) => {
      assert.equal(e.status, 500);
      assert.equal(e.message, 'The disassembler failed on this code: stopped at the 64 MB memory limit');
      return true;
    });
    const started = run.workerStats.fresh + run.workerStats.spare;
    // more time does not help it
    const t = Date.now();
    await assert.rejects(run.disasmText(sha(SLOW), 'listing', { timeoutMs: 30_000 }), (e: HttpErr) => {
      assert.equal(e.status, 500);
      assert.equal(e.message, 'The disassembler ran out of memory (64 MB) on this code before, so it is not run on it again for ten minutes.');
      return true;
    });
    assert.ok(Date.now() - t < 200, `answered in ${Date.now() - t} ms`);
    assert.equal(run.workerStats.fresh + run.workerStats.spare, started, 'no worker started for it');
  });
  // more memory: run again
  const started = run.workerStats.fresh + run.workerStats.spare;
  await withMemory('96', () =>
    assert.rejects(run.disasmText(sha(SLOW), 'listing', { timeoutMs: 20_000 }), (e: HttpErr) => e.message === 'The disassembler failed on this code: stopped at the 96 MB memory limit'),
  );
  assert.equal(run.workerStats.fresh + run.workerStats.spare, started + 1);
  run.setWorkerModulesForTests(null);
  assert.equal(run.liveWorkers(), 0);
});
