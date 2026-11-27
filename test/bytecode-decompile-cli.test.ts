/**
 * `bytecode decompile` on stderr: why a result is incomplete. The line about the result names the limit that stopped
 * the run, or else the first reason; the reasons it does not give follow, the first 10 and how many more. A cached
 * result stands in for a run (the CLI in a child process reads it). No network.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

const env = prepareEnv({
  features: 'bytecode,ops',
  featuresDir: fileURLToPath(new URL('../src/features', import.meta.url)),
  env: { BLAST_DECOMPILE_TIMEOUT_MS: '', BLAST_DECOMPILE_MEMORY_MB: '', BLAST_DECOMPILE_CONCURRENCY: '', BLAST_DECOMPILE_CACHE_MB: '', BLAST_SIGNATURE_DB: '', BLAST_EVM_BIN: '' },
});
after(env.cleanup);
const { d } = await bootTest(env);
const store = await import('../src/features/bytecode/store.ts');
const run = await import('../src/features/bytecode/decompile-run.ts');
const { reasonLines } = await import('../src/features/bytecode/commands.ts');

const HEX = '0x6001600201600750600a5000';
const HASH = crypto.createHash('sha256').update(Buffer.from(HEX.slice(2), 'hex')).digest('hex');
const ADDR = `0x${'c1'.repeat(20)}`;
seedContract(d, { chain: 1, address: ADDR, name: 'Cut', verified: 1, status: 'fetched', code: HASH });
store.analyzeFetched(1, ADDR, HEX, HASH);

/** Cache a result for the code, as a run stopped by `timedOut` (1: the clock, 0: no limit) would have stored it. */
function cache(reasons: string[], timedOut: number): void {
  const names = run.namesForCode(store.getCode(HASH)!, Buffer.from(HEX.slice(2), 'hex'));
  const result = {
    language: 'vyper',
    text: '// what the run got to\n',
    functions: [{ selector: '0x00000001', name: 'f', entry: 1, payable: false, view: false, startLine: 1, endLine: 1, analyzed: false }],
    storage: [],
    events: [],
    warnings: [],
    complete: false,
    stats: { blocks: 1, ms: 1 },
    reasons,
  };
  const data = zlib.brotliCompressSync(Buffer.from(JSON.stringify(result)));
  d.prepare(
    'INSERT OR REPLACE INTO bytecode_decompiled(code_hash, version, names_hash, complete, timed_out, timeout_ms, ms, size, stored, data, created_at) VALUES (?, ?, ?, 0, ?, 8000, 1, 1, ?, ?, ?)',
  ).run(HASH, run.decompilerVersion(), run.namesHash(names), timedOut, data.byteLength, data, Math.floor(Date.now() / 1000));
}

test('cut short by the clock: the reason for the whole result is printed under the line that names the limit', () => {
  const more = Array.from({ length: 12 }, (_, i) => `function f${i}: deadline reached`);
  cache(['more than 6,000 blocks in context', '1 of 1 functions were not analyzed (deadline reached)', ...more], 1);
  const r = runCliChild(['bytecode', 'decompile', ADDR]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /INCOMPLETE: cut short by the time limit \(--timeout gives it more\) \(cached\)/);
  assert.match(r.stderr, /incomplete: more than 6,000 blocks in context\n/, 'the first reason, which the line above does not give');
  assert.match(r.stderr, /incomplete: 1 of 1 functions were not analyzed \(deadline reached\)\n/);
  assert.match(r.stderr, /incomplete: function f7: deadline reached\n/);
  assert.doesNotMatch(r.stderr, /function f8:/, 'the first 10');
  assert.match(r.stderr, /\(\+4 more reasons: --json lists them all\)/);
});

test('incomplete with no limit: the first reason is in the line, and not repeated under it', () => {
  cache(['some code was not explored', 'function transfer: some code was not explored'], 0);
  const r = runCliChild(['bytecode', 'decompile', ADDR]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /INCOMPLETE: some code was not explored \(cached\)/);
  assert.equal(r.stderr.match(/some code was not explored/g)?.length, 2, 'once in the line, once for the function');
  assert.match(r.stderr, /incomplete: function transfer: some code was not explored/);
});

test('reasonLines: a bare "deadline reached" after the time limit says nothing more; a step or memory stop gives every reason', () => {
  assert.deepEqual(reasonLines({ reasons: ['deadline reached', 'the dispatcher: deadline reached'], timedOut: true, stoppedBy: 'time' }), ['incomplete: the dispatcher: deadline reached']);
  assert.deepEqual(reasonLines({ reasons: ['step budget of 3,000,000 instructions used up'], timedOut: false, stoppedBy: 'steps' }), ['incomplete: step budget of 3,000,000 instructions used up']);
  assert.deepEqual(reasonLines({ reasons: ['some code was not explored'], timedOut: false }), []);
  assert.deepEqual(reasonLines({ timedOut: false }), []);
});
