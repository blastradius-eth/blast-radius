/**
 * The code view's run slots (decompile-run.ts): a run with more time than the server's limit (the decompile route's one
 * longer level, ?timeout=30000) has one run slot of its own, so such runs never take every decompile slot; a request
 * reuses a result made with at least its time limit, cached or in flight; a request turned away names the pool that
 * was busy; and what the route's OpenAPI entry says about it. Stub decompilers and disassemblers (file: modules the
 * worker loads) stand in for the real ones. No network.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const env = prepareEnv({
  features: 'bytecode,ops',
  featuresDir: fileURLToPath(new URL('../src/features', import.meta.url)),
  env: { BLAST_DECOMPILE_TIMEOUT_MS: '', BLAST_DECOMPILE_MEMORY_MB: '', BLAST_DECOMPILE_CONCURRENCY: '', BLAST_DECOMPILE_CACHE_MB: '', BLAST_SIGNATURE_DB: '', BLAST_EVM_BIN: '' },
});
after(env.cleanup);
const { d } = await bootTest(env);
const store = await import('../src/features/bytecode/store.ts');
const run = await import('../src/features/bytecode/decompile-run.ts');
const openapi = await import('../src/features/ops/openapi.ts');
after(() => run.setWorkerModulesForTests(null));

const sha = (hex: string) => crypto.createHash('sha256').update(Buffer.from(hex.slice(2), 'hex')).digest('hex');
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
/** A small stored code of its own per n. */
function seed(n: number): string {
  const hex = `0x6001600201${n.toString(16).padStart(2, '0').replace(/^/, '60')}5000`;
  seedContract(d, { chain: 1, address: addr(n), name: `C${n}`, verified: 1, status: 'fetched', code: sha(hex) });
  store.analyzeFetched(1, addr(n), hex, sha(hex));
  return sha(hex);
}
const [X, Y, Z] = [seed(1), seed(2), seed(3)];

const LOG = path.join(env.dir, 'calls.log');
const stubDir = path.join(env.dir, 'stubs');
fs.mkdirSync(stubDir);
const stub = (name: string, src: string) => {
  const f = path.join(stubDir, `${name}.mjs`);
  fs.writeFileSync(f, src);
  return pathToFileURL(f).href;
};
const RESULT = `{ language: 'unknown', functions: [{ selector: '0x00000001', name: 'f', entry: 5, payable: false, view: true, startLine: 1, endLine: 1 }], storage: [], events: [], warnings: [], stats: { blocks: 1, ms: 1 } }`;
const STUBS = {
  // half a second of work, then out of steps (it says the budget it had): a run with more time gets more steps
  steps: stub(
    'steps',
    `import fs from 'node:fs';
     export function decompile(code, opts) {
       fs.appendFileSync(${JSON.stringify(LOG)}, code.slice(0, 20) + '\\n');
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
       return { ...${RESULT}, text: '// steps ' + (opts.maxSteps ?? 'default') + '\\n', complete: false, reasons: ['step budget of ' + (opts.maxSteps ?? 3000000) + ' instructions used up'] };
     }`,
  ),
  // never answers: the worker is stopped at the hard time limit
  sleep: stub('sleep', `export function decompile() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000); return null; }`),
  // a disassembler whose listing never returns (the CFG it builds in the real one is the costly part)
  disasmBusy: stub('disasm-busy', `export function evmAsm() { for (;;) {} } export function listing() { for (;;) {} }`),
};
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).length : 0);
const clearCache = () => d.prepare('DELETE FROM bytecode_decompiled').run();
const withEnv = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};
/** Until a worker runs a job (the run before has its slot). */
async function untilRunning(n: number): Promise<void> {
  const t0 = Date.now();
  while (run.liveWorkers() < n && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 10));
  assert.ok(run.liveWorkers() >= n, 'the run started');
}

test('a request shares a run in flight that has at least its time limit, once that run has its slot; never one with less', async () => {
  run.setWorkerModulesForTests({ decompile: STUBS.steps });
  clearCache();
  const before = calls();
  // a run with more time is in flight: a request with the server's limit takes its answer, no run of its own
  const long = run.decompileCached(Y, { timeoutMs: run.MAX_REQUEST_TIMEOUT_MS });
  await untilRunning(1);
  const plain = await run.decompileCached(Y);
  const l = await long;
  assert.equal(calls(), before + 1, 'one run for both');
  assert.deepEqual([plain.text, plain.timeoutMs, plain.stoppedBy, plain.cached], ['// steps 11250000\n', run.MAX_REQUEST_TIMEOUT_MS, 'steps', false]);
  assert.equal(l.text, plain.text);
  // and then from the cache, made with more time than it asks for
  const again = await run.decompileCached(Y);
  assert.deepEqual([again.cached, again.timeoutMs, again.text], [true, run.MAX_REQUEST_TIMEOUT_MS, '// steps 11250000\n']);
  // the other way round: a run with the server's limit in flight never answers a request for more time
  clearCache();
  const short = run.decompileCached(Z);
  await untilRunning(1);
  const more = await run.decompileCached(Z, { timeoutMs: run.MAX_REQUEST_TIMEOUT_MS });
  const s = await short;
  assert.equal(calls(), before + 3, 'a run of its own');
  assert.deepEqual([s.text, s.timeoutMs], ['// steps default\n', run.decompileTimeoutMs()]);
  assert.deepEqual([more.text, more.timeoutMs], ['// steps 11250000\n', run.MAX_REQUEST_TIMEOUT_MS]);
});

test('runs with more time than the server limit have one slot of their own: they never take every decompile slot', async () => {
  run.setWorkerModulesForTests({ decompile: STUBS.sleep });
  clearCache();
  await withEnv({ BLAST_DECOMPILE_TIMEOUT_MS: '1000', BLAST_DECOMPILE_CONCURRENCY: '1' }, async () => {
    // one run with more time holds the slot of such runs (the stub never answers: it is stopped at 3 s)
    const longX = run.decompileCached(X, { timeoutMs: 3000 });
    await untilRunning(1);
    // a second one waits for that slot, and is turned away when it does not free up within its time limit
    const longY = run.decompileCached(Y, { timeoutMs: 1500 }).then(
      () => assert.fail('the slot of runs with more time was busy'),
      (e: Error & { status?: number; headers?: Record<string, string> }) => e,
    );
    // the one decompile slot is still free for a run with the server's limit, which does not wait for the run of the
    // same code that waits for its slot (it would be answered busy with it)
    const plainY = await run.decompileCached(Y);
    assert.deepEqual([plainY.timedOut, plainY.timeoutMs, plainY.cached], [true, 1000, false], 'its own run, stopped at its own limit');
    const busy = await longY;
    assert.equal(busy.status, 503);
    assert.equal(busy.headers?.['Retry-After'], '5');
    assert.match(busy.message, /^The decompiler is busy \(1 run with more time at once on this server\): try again in a few seconds\.$/);
    const x = await longX;
    assert.deepEqual([x.timedOut, x.timeoutMs], [true, 3000]);
  });
  assert.equal(run.liveWorkers(), 0);
});

test('a request turned away names the pool that was busy: a listing says the disassembler, not the decompiler', async () => {
  run.setWorkerModulesForTests({ disasm: STUBS.disasmBusy });
  run.clearDisasmCacheForTests();
  await withEnv({ BLAST_DECOMPILE_CONCURRENCY: '1' }, async () => {
    const hold = run.disasmText(X, 'listing', { timeoutMs: 1500 }).then(
      () => null,
      (e: Error & { status?: number }) => e,
    );
    await untilRunning(1);
    await assert.rejects(run.disasmText(Y, 'listing', { timeoutMs: 300 }), (e: Error & { status?: number; headers?: Record<string, string> }) => {
      assert.equal(e.status, 503);
      assert.equal(e.headers?.['Retry-After'], '5');
      assert.equal(e.message, 'The disassembler is busy (1 run at once on this server): try again in a few seconds.');
      return true;
    });
    assert.equal((await hold)?.status, 503, 'stopped at its own limit');
  });
  assert.equal(run.liveWorkers(), 0);
});

test("the decompile route's OpenAPI entry: timeout takes 30000 only; stoppedBy lists steps; timeoutMs says the run's limit", () => {
  const doc: any = openapi.buildOpenApi();
  assert.deepEqual(openapi.validateOpenApi(doc), []);
  const dec = doc.paths['/api/bytecode/{chainId}/{address}/decompile'].get;
  assert.deepEqual(dec.parameters.find((p: { name: string }) => p.name === 'timeout').schema.enum, ['30000']);
  const props = dec.responses['200'].content['application/json'].schema.properties;
  assert.deepEqual(props.stoppedBy.enum, ['time', 'steps', 'memory']);
  assert.equal(props.timeoutMs.type, 'integer');
  assert.match(dec.responses['200'].content['application/json'].schema.description, /stoppedBy\? \(time \| steps \| memory/);
});
