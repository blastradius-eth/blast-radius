/**
 * The shared CFG (cfg.ts) keeps its deadline between the successors of a jump too, not only between blocks and inside
 * one: a jump to a set of 1,024 code addresses has 1,024 successors, and each costs a context key and a join as deep as
 * the stack. Crafted codes of 2-9 KB once ran 11-14 s on a 4.8 s deadline, so every listing and decompile of them was
 * killed at the 8 s hard limit with nothing kept:
 *
 *   setStack      one set of 1,024 JUMPDESTs DUPed 1,000 times, then a jump to it (the set is worked out once per set
 *                 now, so it finishes)
 *   setStackLoop  the same, and every target jumps to the whole set again: a million edges, stopped at the deadline
 *   setJumps      a table of 1,024 code addresses read with CODECOPY (Vyper 0.3.10's shape), each entry jumping to the
 *                 whole table twice
 *
 * And its memory: every context keeps its own stack, so fanoutDeep (2.7 KB: 920 items, then 100 functions that each
 * call the next from two places) once filled the code view's 512 MB heap in 2 s, before the deadline (a 500 for every
 * listing of it); the contexts now keep at most MAX_CELLS cells. A cell was a stack item or a memory write, until
 * the same calls on a short stack filled the heap as fast with what those hold: fanoutSet (3.1 KB) passes each call a
 * new set of 1,024 values (32 KB in one stack item), fanoutCopy (11.7 KB) copies code from such a set 8 times per call
 * (8 KB in each write), fanoutMem (5.7 KB) writes two new sets to memory in each call (a set held by a memory write).
 * The values of sets, on the stack and in memory writes, and the offsets of code copies count too now.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

const { buildCfg, MAX_CELLS } = await import('../src/features/bytecode/cfg.ts');
const { listing } = await import('../src/features/bytecode/disasm.ts');
const { decompile } = await import('../src/features/bytecode/decompile/index.ts');

const h = (n: number, w: number) => n.toString(16).padStart(2 * w, '0');

/** PUSH0 CALLDATALOAD PUSH2 (k-1) AND PUSH2 base ADD PUSH0 OR (a set of k JUMPDESTs), n x DUP1, JUMP, k x JUMPDEST. */
function setStack(n: number, k = 1024): string {
  const base = 13 + n;
  return `0x5f3561${h(k - 1, 2)}1661${h(base, 2)}015f17${'80'.repeat(n)}56${'5b'.repeat(k)}00`;
}
/** The same set (stride 3), and every target is JUMPDEST DUP1 JUMP: it jumps to the whole set again. */
function setStackLoop(n: number, k = 1024): string {
  const base = 16 + n;
  return `0x5f3561${h(k - 1, 2)}16600302${'61' + h(base, 2)}015f17${'80'.repeat(n)}56${'5b8056'.repeat(k)}`;
}
/** A table of n code addresses read with CODECOPY(0, base + (sel % n) * 2, 2); each body JUMPIs and JUMPs to the table. */
function setJumps(n: number): string {
  const head = (base: number) => `5f3560e01c61${h(n, 2)}900660011b61${h(base, 2)}016002905f395f5160f01c8056`;
  const base = head(0).length / 2;
  const bodyStart = base + 2 * n;
  let table = '';
  for (let b = 0; b < n; b++) table += h(bodyStart + b * 7, 2);
  return `0x${head(base)}${table}${'5b5f3581578056'.repeat(n)}`;
}

/** n functions after `base` PUSH0s: f_i calls f_i+1 from two places (2^n calling contexts at the deepest), f_n stores. */
function fanoutDeep(n: number, base: number): string {
  const p2 = (v: number) => `61${h(v, 2)}`;
  const f = (i: number) => base + 9 + 18 * i;
  let s = `${'5f'.repeat(base)}${p2(base + 7)}${p2(f(0))}565b00`;
  for (let i = 0; i < n; i++) s += `5b${p2(f(i) + 8)}${p2(f(i + 1))}565b${p2(f(i) + 16)}${p2(f(i + 1))}565b56`;
  return `0x${s}5b60015f5556`;
}
/**
 * fanoutDeep's calls on a short stack, each passing on a new set of 1,024 values: 0x10000 | (calldata & 0x3ff), ORed
 * with 0x10000 again for every call (not code addresses, so they make no contexts of their own).
 */
function fanoutSet(n: number): string {
  const p2 = (v: number) => `61${h(v, 2)}`;
  const f = (i: number) => 21 + 31 * i;
  let s = `5f3561${h(0x3ff, 2)}166201000017${p2(19)}90${p2(f(0))}565b00`;
  for (let i = 0; i < n; i++) s += `5b${p2(f(i) + 14)}816201000017${p2(f(i + 1))}565b${p2(f(i) + 28)}816201000017${p2(f(i + 1))}565b5056`;
  return `0x${s}5b5056`;
}
/** The same calls passing that set on as it is, each body first copying a code byte from it to each of `copies` scratch bytes. */
function fanoutCopy(n: number, copies: number): string {
  const p2 = (v: number) => `61${h(v, 2)}`;
  const body = 9 + 6 * copies;
  const f = (i: number) => 21 + (2 * body + 3) * i;
  const copy = Array.from({ length: copies }, (_, j) => `600181${'60' + h(j, 1)}39`).join(''); // CODECOPY(j, set, 1)
  let s = `5f3561${h(0x3ff, 2)}166201000017${p2(19)}90${p2(f(0))}565b00`;
  for (let i = 0; i < n; i++) s += `5b${copy}${p2(f(i) + body)}81${p2(f(i + 1))}565b${copy}${p2(f(i) + 2 * body)}81${p2(f(i + 1))}565b5056`;
  return `0x${s}5b5056`;
}

/** The same calls, each body first storing `stores` new sets (the set | 0x10000) to the scratch words 0x00 and 0x20: sets held by memory writes. */
function fanoutMem(n: number, stores: number): string {
  const p2 = (v: number) => `61${h(v, 2)}`;
  const body = 9 + 9 * stores;
  const f = (i: number) => 21 + (2 * body + 3) * i;
  const st = Array.from({ length: stores }, (_, j) => `806201000017${'60' + h((j % 2) * 32, 1)}52`).join(''); // MSTORE((j % 2) * 32, set | 0x10000)
  let s = `5f3561${h(0x3ff, 2)}166201000017${p2(19)}90${p2(f(0))}565b00`;
  for (let i = 0; i < n; i++) s += `5b${st}${p2(f(i) + body)}81${p2(f(i + 1))}565b${st}${p2(f(i) + 2 * body)}81${p2(f(i + 1))}565b5056`;
  return `0x${s}5b5056`;
}

/** buildCfg, then the listing, as the code view runs the listing: in a worker with a 512 MB heap (BLAST_DECOMPILE_MEMORY_MB's default). */
async function in512(code: string): Promise<{ complete: boolean; stoppedBy?: string; cells: number; first: string }> {
  const w = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     Promise.all([import(workerData.cfg), import(workerData.disasm)]).then(([{ buildCfg }, { listing }]) => {
       const { complete, stats } = buildCfg(workerData.code, { deadline: Date.now() + 20000 });
       const first = listing(workerData.code, { deadline: Date.now() + 20000 }).split('\\n')[0];
       parentPort.postMessage({ complete, stoppedBy: stats.stoppedBy, cells: stats.cells, first });
     });`,
    {
      eval: true,
      workerData: { cfg: new URL('../src/features/bytecode/cfg.ts', import.meta.url).href, disasm: new URL('../src/features/bytecode/disasm.ts', import.meta.url).href, code },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    },
  );
  try {
    return await new Promise((resolve, reject) => {
      w.once('message', resolve);
      w.once('error', reject);
    });
  } finally {
    await w.terminate();
  }
}

test('a set of 1,024 code addresses copied 1,000 times on the stack: each set is worked out once, so the CFG finishes', () => {
  const code = setStack(1000);
  assert.equal(code.length, 2 + 2 * 2038);
  let t = Date.now();
  const c = buildCfg(code, { deadline: Date.now() + 10_000 });
  assert.ok(Date.now() - t < 3000, `buildCfg took ${Date.now() - t} ms (once 14 s)`);
  assert.equal(c.complete, true);
  assert.equal(c.blocks.size, 1025);
  assert.equal(c.blocks.get(0)!.targets.length, 1024);
  // the listing shows the targets; the decompiler's CFG pre-pass leaves it its time
  t = Date.now();
  assert.match(listing(code, { deadline: Date.now() + 10_000 }), /^0000 {2}PUSH0\n/);
  const r = decompile(code, { deadline: Date.now() + 10_000 });
  assert.ok(Date.now() - t < 5000, `listing and decompile took ${Date.now() - t} ms`);
  assert.match(r.warnings.join('\n'), /the listing's analysis resolves it, over every context, to 0x3f5, 0x3f6/);
});

test('a million edges between deep stacks: the clock is read between the successors of a jump, so the deadline holds', () => {
  for (const [name, code] of [
    ['setStackLoop', setStackLoop(1000)],
    ['setJumps', setJumps(1024)],
  ]) {
    const t = Date.now();
    const c = buildCfg(code, { deadline: Date.now() + 300 });
    assert.ok(Date.now() - t < 1500, `${name}: buildCfg took ${Date.now() - t} ms on a 300 ms deadline`);
    assert.equal(c.complete, false, name);
    assert.equal(c.stats.stoppedBy, 'deadline', name);
    // a listing it cut short says so (no partial targets)
    const t2 = Date.now();
    const text = listing(code, { deadline: Date.now() + 300 });
    assert.ok(Date.now() - t2 < 1500, `${name}: listing took ${Date.now() - t2} ms on a 300 ms deadline`);
    assert.match(text.split('\n')[0], /^; jump targets and unreached code are not shown: the analysis that finds them stopped at its deadline/);
  }
});

test('a listing whose jumps have a million targets says how many each has instead of listing them (once 21 MB)', () => {
  const code = setJumps(1024);
  const text = listing(code, { deadline: Date.now() + 30_000 });
  assert.ok(text.startsWith('0000  PUSH0\n'), 'the CFG finished');
  assert.ok(text.length < 1_000_000, `${text.length} chars`);
  const line = /^[0-9a-f]{4} {2}JUMPI +; -> 1,024 targets \(not listed: the jumps of this code have 2,098,176 in all\)$/m;
  assert.ok(line.test(text), 'a JUMPI says how many targets it has');
  // every one of the 2,048 jumps of the bodies, and the table's own jump
  assert.equal(text.match(/; -> 1,024 targets \(not listed/g)?.length, 2049);
});

test('contexts that each keep a deep stack: the analysis stops at its memory budget, within the code view\'s heap', async () => {
  const code = fanoutDeep(100, 920);
  assert.equal(code.length, 2 + 2 * 2735);
  let t = Date.now();
  const c = buildCfg(code, { deadline: Date.now() + 20_000 });
  assert.ok(Date.now() - t < 5000, `buildCfg took ${Date.now() - t} ms`);
  assert.deepEqual([c.complete, c.stats.stoppedBy], [false, 'maxCells']);
  assert.ok(c.stats.cells > MAX_CELLS && c.stats.cells < MAX_CELLS + 4096, `${c.stats.cells} cells`);
  t = Date.now();
  assert.match(listing(code, { deadline: Date.now() + 20_000 }).split('\n')[0], /^; jump targets and unreached code are not shown: the analysis that finds them stopped at its memory budget before it finished$/);
  assert.ok(Date.now() - t < 5000, `listing took ${Date.now() - t} ms`);
  // the listing as the code view runs it: a worker with a 512 MB heap (BLAST_DECOMPILE_MEMORY_MB's default)
  const w = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     import(workerData.url).then(({ listing }) => parentPort.postMessage(listing(workerData.code, { deadline: Date.now() + 20000 }).split('\\n')[0]));`,
    { eval: true, workerData: { url: new URL('../src/features/bytecode/disasm.ts', import.meta.url).href, code }, resourceLimits: { maxOldGenerationSizeMb: 512 } },
  );
  const first = await new Promise<string>((resolve, reject) => {
    w.once('message', resolve);
    w.once('error', reject);
  });
  await w.terminate();
  assert.match(first, /stopped at its memory budget/);
  // without the deep stack the same functions fit: complete, every jump resolved
  const shallow = buildCfg(fanoutDeep(100, 0), { deadline: Date.now() + 20_000 });
  assert.deepEqual([shallow.complete, shallow.unresolved.length], [true, 0]);
});

test('contexts whose stack items and memory writes hold sets of 1,024 values: those count too, so the analysis stops at its memory budget within the code view\'s heap', async () => {
  for (const [name, code, bytes] of [
    ['fanoutSet', fanoutSet(100), 3124],
    ['fanoutCopy', fanoutCopy(100, 8), 11724],
    ['fanoutMem', fanoutMem(100, 2), 5724],
  ] as const) {
    assert.equal(code.length, 2 + 2 * bytes, name);
    // each once ran the worker out of memory in 1-3 s, before the deadline (a 500 for every listing of it)
    const r = await in512(code);
    assert.deepEqual([r.complete, r.stoppedBy], [false, 'maxCells'], name);
    // past the budget by one state at most: its stack, its writes and the new sets it holds
    assert.ok(r.cells > MAX_CELLS && r.cells < MAX_CELLS + 8192, `${name}: ${r.cells} cells`);
    assert.match(r.first, /^; jump targets and unreached code are not shown: the analysis that finds them stopped at its memory budget before it finished$/, name);
  }
});
