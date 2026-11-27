/**
 * bytecode feature, control-flow graph (src/features/bytecode/cfg.ts): hand-made shapes (loops, internal calls from
 * several sites, nested calls, recursion, jump tables, invalid jumps, code ending inside a PUSH, Vyper 0.1/0.2 memory
 * returns, solc's try/catch), real codes of every compiler generation, and soundness against execution: the jumps
 * wjmelements/evm's interpreter took on compiled and real contracts (test/fixtures/evm-disasm/cfg-traces.json) must
 * all be CFG edges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { buildCfg, DEFAULT_MAX_STEPS } = await import('../src/features/bytecode/cfg.ts');
const { validJumpdests, disassemble2 } = await import('../src/features/bytecode/disasm.ts');
const { hexToBytes, opName, isAssigned, pushSize } = await import('../src/features/bytecode/evm.ts');
type Cfg = ReturnType<typeof buildCfg>;

const fixture = (f: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/evm-disasm/${f}`, import.meta.url), 'utf8'));

/* ------------------------------------------------------------------ a tiny assembler with labels */

const OPS = new Map<string, number>();
for (let o = 0; o < 256; o++) if (isAssigned(o)) OPS.set(opName(o), o);

/**
 * Space- or newline-separated items: a mnemonic, 'PUSHn 0x..' (data left-padded), 'name:' (a JUMPDEST named name),
 * '@name' (PUSH2 of that label's pc), '.hex 0x..' (raw bytes), '.label2 name' (a label's pc as 2 raw bytes).
 * Returns the code and the labels' pcs.
 */
function asm(src: string): { code: Uint8Array; at: Record<string, number> } {
  const items = src.split(/\s+/).filter(Boolean);
  const at: Record<string, number> = {};
  const emit = (resolve: boolean): number[] => {
    const out: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.endsWith(':')) {
        at[it.slice(0, -1)] = out.length;
        out.push(0x5b);
      } else if (it.startsWith('@')) {
        const pc = resolve ? at[it.slice(1)] : 0;
        if (resolve && pc === undefined) throw new Error(`no label ${it}`);
        out.push(0x61, pc >> 8, pc & 0xff);
      } else if (it === '.hex') {
        const h = items[++i].replace(/^0x/, '');
        for (let k = 0; k < h.length; k += 2) out.push(parseInt(h.slice(k, k + 2), 16));
      } else if (it === '.label2') {
        const pc = resolve ? at[items[++i]] : (i++, 0);
        out.push(pc >> 8, pc & 0xff);
      } else {
        const op = OPS.get(it.toUpperCase());
        if (op === undefined) throw new Error(`unknown mnemonic ${it}`);
        out.push(op);
        const n = pushSize(op);
        if (n) {
          const h = items[++i].replace(/^0x/, '').padStart(n * 2, '0');
          for (let k = 0; k < n; k++) out.push(parseInt(h.slice(k * 2, k * 2 + 2), 16));
        }
      }
    }
    return out;
  };
  emit(false);
  return { code: Uint8Array.from(emit(true)), at };
}

/** The graph's invariants, which every CFG must satisfy. */
function checkGraph(cfg: Cfg, code: Uint8Array, name = '') {
  const jd = validJumpdests(code);
  assert.deepEqual([...cfg.jumpdests].sort((a, b) => a - b), [...jd].sort((a, b) => a - b), `${name}: jumpdests`);
  for (const blk of cfg.blocks.values()) {
    const where = `${name}: block ${blk.start.toString(16)}`;
    if (blk.instrs.length) {
      assert.equal(blk.instrs[0].pc, blk.start, where);
      assert.equal(blk.instrs[blk.instrs.length - 1].pc, blk.last, where);
      for (let i = 1; i < blk.instrs.length; i++) {
        assert.equal(blk.instrs[i].pc, blk.instrs[i - 1].pc + blk.instrs[i - 1].size, where);
        assert.ok(blk.instrs[i].op !== 0x5b, `${where}: a JUMPDEST inside a block`);
      }
    } else assert.equal(blk.start, code.length, `${where}: only the end of the code has no instructions`);
    for (const t of blk.targets) assert.ok(jd.has(t), `${where}: target ${t} is a JUMPDEST`);
    for (const s of blk.succ) {
      assert.ok(cfg.blocks.has(s), `${where}: successor ${s} is a block`);
      assert.ok(cfg.blocks.get(s)!.preds.includes(blk.start), `${where}: successor ${s} lists it as a predecessor`);
    }
    for (const p of blk.preds) assert.ok(cfg.blocks.get(p)!.succ.includes(blk.start), `${where}: predecessor ${p}`);
    if (blk.end !== 'jump' && blk.end !== 'jumpi') assert.deepEqual(blk.targets, [], where);
    if (blk.end === 'fallthrough') assert.equal(blk.succ.length <= 1, true, where);
  }
  for (const pc of cfg.unresolved) assert.ok([...cfg.blocks.values()].some((b) => b.last === pc), `${name}: unresolved ${pc} ends a block`);
}
const block = (cfg: Cfg, pc: number) => {
  const b = cfg.blocks.get(pc);
  assert.ok(b, `no block at ${pc}`);
  return b;
};
/** The block whose last instruction is at pc. */
const endingAt = (cfg: Cfg, pc: number) => [...cfg.blocks.values()].find((b) => b.last === pc)!;

/* ------------------------------------------------------------------ hand-made shapes */

test('blocks: split at JUMPDEST and after jumps and terminators; fallthrough into a JUMPDEST; code ending inside a PUSH', () => {
  const { code, at } = asm('PUSH1 0x01 PUSH1 0x02 ADD next: PUSH1 0x03 POP @end JUMP INVALID end: CALLVALUE .hex 0x61ab');
  const cfg = buildCfg(code);
  checkGraph(cfg, code);
  assert.equal(cfg.complete, true);
  assert.deepEqual(cfg.unresolved, []);
  assert.deepEqual([...cfg.blocks.keys()], [0, at.next, at.end]);
  assert.equal(block(cfg, 0).end, 'fallthrough');
  assert.deepEqual(block(cfg, 0).succ, [at.next]);
  assert.equal(block(cfg, at.next).end, 'jump');
  assert.deepEqual(block(cfg, at.next).targets, [at.end]);
  assert.equal(block(cfg, at.next).jumpFrom, 'push');
  const last = block(cfg, at.end);
  assert.equal(last.end, 'stop'); // the code runs off its end inside PUSH2: an implicit STOP
  assert.deepEqual(last.instrs.map((i) => [i.name, i.push, i.truncated]), [['JUMPDEST', undefined, undefined], ['CALLVALUE', undefined, undefined], ['PUSH2', 'ab00', true]]);
  assert.equal(cfg.metadataStart, null);
  // the INVALID after the JUMP is never reached, so it is in no block
  assert.ok(![...cfg.blocks.values()].some((b) => b.instrs.some((i) => i.op === 0xfe)));
});

test('blocks: every terminator, and a JUMPI whose fallthrough is the end of the code', () => {
  for (const [op, end] of [['STOP', 'stop'], ['RETURN', 'return'], ['REVERT', 'revert'], ['INVALID', 'invalid'], ['SELFDESTRUCT', 'selfdestruct']] as const) {
    const { code } = asm(`PUSH0 PUSH0 ${op}`);
    assert.equal(block(buildCfg(code), 0).end, end, op);
  }
  assert.equal(block(buildCfg(Uint8Array.from([0x0c])), 0).end, 'invalid'); // an undefined opcode
  const { code, at } = asm('CALLVALUE @t JUMPI t: STOP');
  // fallthrough of the JUMPI is the JUMPDEST t itself: one successor
  assert.deepEqual(block(buildCfg(code), 0).succ, [at.t]);
  const tail = asm('t: CALLVALUE @t JUMPI').code; // the JUMPI is the last instruction
  const cfg = buildCfg(tail);
  checkGraph(cfg, tail);
  assert.deepEqual(block(cfg, 0).succ, [0, tail.length]);
  assert.deepEqual(block(cfg, tail.length), { start: tail.length, last: tail.length, instrs: [], end: 'stop', succ: [], preds: [0], targets: [], contexts: 1 });
});

test('loops: a counter loop converges, with its back edge', () => {
  const { code, at } = asm('PUSH0 loop: PUSH1 0x0a DUP2 LT ISZERO @done JUMPI PUSH1 0x01 ADD @loop JUMP done: POP STOP');
  const cfg = buildCfg(code);
  checkGraph(cfg, code);
  assert.equal(cfg.complete, true);
  assert.deepEqual(cfg.unresolved, []);
  const head = block(cfg, at.loop);
  assert.deepEqual(head.succ, [at.done, head.last + 1]);
  const body = block(cfg, head.last + 1);
  assert.deepEqual(body.succ, [at.loop]);
  assert.deepEqual(head.preds, [0, body.start]);
  assert.ok(head.contexts <= 2, `the counter joins to unknown: ${head.contexts} contexts`);
  assert.ok(cfg.stats.steps < 200);
});

test('internal calls: a function called from three places returns to each of them', () => {
  // main calls f(1), f(2), f(3); f doubles its argument and returns: SWAP1 JUMP
  const { code, at } = asm(`
    @r1 PUSH1 0x01 @f JUMP r1: POP
    @r2 PUSH1 0x02 @f JUMP r2: POP
    @r3 PUSH1 0x03 @f JUMP r3: POP STOP
    f: DUP1 ADD SWAP1 JUMP`);
  const cfg = buildCfg(code);
  checkGraph(cfg, code);
  assert.deepEqual(cfg.unresolved, []);
  const ret = endingAt(cfg, code.length - 1);
  assert.equal(ret.start, at.f);
  assert.deepEqual(ret.targets, [at.r1, at.r2, at.r3]);
  assert.equal(ret.jumpFrom, 'stack');
  assert.equal(ret.slot, 1); // the return address is below the argument when f starts
  assert.equal(ret.contexts, 3);
  // context-sensitive: each return site continues to the next call only
  assert.deepEqual(block(cfg, at.r1).succ, [at.f]);
  assert.deepEqual(block(cfg, at.f).preds, [0, at.r1, at.r2]);
});

test('internal calls: nested calls return precisely (no return-to-every-caller merging)', () => {
  // main: f(), f(); f: g(), g(); main also calls g() directly
  const { code, at } = asm(`
    @m1 @f JUMP m1: @m2 @f JUMP m2: @m3 @g JUMP m3: STOP
    f: @f1 @g JUMP f1: @f2 @g JUMP f2: JUMP
    g: JUMP`);
  const cfg = buildCfg(code);
  checkGraph(cfg, code);
  assert.deepEqual(cfg.unresolved, []);
  assert.deepEqual(block(cfg, at.g).targets, [at.m3, at.f1, at.f2]);
  assert.deepEqual(block(cfg, at.f2).targets, [at.m1, at.m2]); // f returns to main only
  assert.equal(block(cfg, at.g).contexts, 5); // g from f1 (twice: f called twice), f2 (twice), m3
});

test('recursion: a function that calls itself stays resolved and bounded', () => {
  // r(n): if n != 0 r(n - 1); return  (the recursive call returns to r's own epilogue)
  const { code, at } = asm(`
    @done PUSH0 CALLDATALOAD @r JUMP done: STOP
    r: DUP1 ISZERO @base JUMPI @base PUSH1 0x01 DUP3 SUB @r JUMP base: POP JUMP`);
  const cfg = buildCfg(code);
  checkGraph(cfg, code);
  assert.equal(cfg.complete, true);
  assert.deepEqual(cfg.unresolved, []);
  assert.deepEqual(block(cfg, at.base).targets, [at.done, at.base]);
  assert.ok(cfg.stats.contexts < 50, `${cfg.stats.contexts} contexts`);
});

test('jump tables: a Vyper 0.3.10+ sparse dispatcher codecopy(30, table + (sel % 3) * 2, 2), mload(0), jump', () => {
  const { code, at } = asm(`
    PUSH0 CALLDATALOAD PUSH1 0xe0 SHR
    PUSH1 0x02 PUSH1 0x03 DUP3 MOD PUSH1 0x01 SHL @table ADD PUSH1 0x1e CODECOPY PUSH0 MLOAD JUMP
    b0: STOP b1: PUSH0 PUSH0 RETURN b2: PUSH0 PUSH0 REVERT
    table: .label2 b0 .label2 b1 .label2 b2`);
  // @table pushes the label's pc; the table bytes start one byte after it (the JUMPDEST the label emits)
  const fixed = Uint8Array.from(code);
  const pc = fixed.indexOf(0x61, 4); // the PUSH2 @table
  const base = at.table + 1;
  fixed[pc + 1] = base >> 8;
  fixed[pc + 2] = base & 0xff;
  const cfg = buildCfg(fixed);
  checkGraph(cfg, fixed);
  assert.deepEqual(cfg.unresolved, []);
  assert.deepEqual(block(cfg, 0).targets, [at.b0, at.b1, at.b2]);
  assert.equal(block(cfg, 0).jumpFrom, 'memory');
});

test('jumps to bytes that are not JUMPDESTs: into PUSH data, onto an opcode, past the end', () => {
  // PUSH1 4 JUMP | PUSH1 0x5b (the 0x5b at pc 4 is PUSH data)
  let cfg = buildCfg(hexToBytes('0x60045660 5b'.replace(' ', '')));
  assert.equal(cfg.jumpdests.has(4), false);
  assert.deepEqual(block(cfg, 0).badTargets, [4]);
  assert.deepEqual(block(cfg, 0).succ, []);
  assert.deepEqual(cfg.unresolved, []);
  cfg = buildCfg(hexToBytes('0x6003565f00')); // onto PUSH0
  assert.deepEqual(block(cfg, 0).badTargets, [3]);
  cfg = buildCfg(hexToBytes('0x61ffff56')); // past the end
  assert.deepEqual(block(cfg, 0).badTargets, [0xffff]);
});

test('JUMPI: constant conditions take one edge; the tested value is refined on each edge', () => {
  let { code, at } = asm('PUSH1 0x01 @a JUMPI STOP a: STOP');
  assert.deepEqual(block(buildCfg(code), 0).succ, [at.a]);
  ({ code, at } = asm('PUSH0 @a JUMPI STOP a: STOP'));
  assert.deepEqual(block(buildCfg(code), 0).succ, [5]);
  // solc's try/catch: success = CALL(...); if !success goto fail; ...; ok: success-path; fail: JUMPI on success again
  ({ code, at } = asm(`
    PUSH0 CALLDATALOAD DUP1 ISZERO @fail JUMPI
    PUSH1 0x01 fail: @ok JUMPI PUSH0 PUSH0 REVERT ok: STOP`));
  const cfg = buildCfg(code);
  checkGraph(cfg, code);
  // from the failure path the flag is 0 at `fail`, from the other path the pushed 1: no edge leads to ok with a
  // stack one item short, and ok is reached from the success path only
  const fail = block(cfg, at.fail);
  assert.equal(fail.contexts, 2);
  assert.deepEqual(block(cfg, at.ok).preds, [at.fail]);
  // EQ with a constant: on the taken edge the value is that constant (it then selects the jump)
  ({ code, at } = asm(`PUSH0 CALLDATALOAD DUP1 PUSH1 0x2a EQ @hit JUMPI STOP hit: @x ADD PUSH1 0x2a SWAP1 SUB JUMP x: STOP`));
  const eq = buildCfg(code);
  assert.deepEqual(eq.unresolved, []);
  assert.deepEqual(block(eq, at.hit).targets, [at.x]);
});

test('computed destinations: PC-relative, arithmetic on tags, CODESIZE', () => {
  let { code, at } = asm('PC PUSH1 0x06 ADD JUMP STOP t: STOP');
  assert.deepEqual(block(buildCfg(code), 0).targets, [at.t]);
  assert.equal(block(buildCfg(code), 0).jumpFrom, 'push');
  ({ code, at } = asm('PUSH1 0x02 CODESIZE SUB JUMP STOP t: STOP'));
  assert.deepEqual(block(buildCfg(code), 0).targets, [at.t]);
});

test('unresolved jumps are listed; the JUMPDESTs they may reach are explored as orphans', () => {
  const { code, at } = asm('PUSH0 CALLDATALOAD JUMP a: PUSH1 0x01 STOP b: @a JUMP');
  const cfg = buildCfg(code);
  checkGraph(cfg, code);
  assert.equal(cfg.complete, true);
  assert.deepEqual(cfg.unresolved, [2]);
  assert.deepEqual(block(cfg, 0).succ, []);
  assert.equal(block(cfg, at.a).orphan, true);
  assert.equal(block(cfg, at.b).orphan, true);
  assert.deepEqual(block(cfg, at.b).targets, [at.a]);
  assert.equal(block(cfg, 0).orphan, undefined);
});

test('a stack underflow halts the path', () => {
  const { code } = asm('POP @x JUMP x: STOP');
  const cfg = buildCfg(code);
  assert.deepEqual(block(cfg, 0).succ, []);
  assert.deepEqual(cfg.unresolved, []);
  assert.equal(cfg.blocks.size, 1);
});

test('Vyper 0.1/0.2 returns through memory: PUSH2 0x0160 MLOAD JUMP, from two call sites, around a frame-push loop', () => {
  // f saves its return address at 0x160; main calls it twice; f's body runs a loop whose counter is in memory (0x180)
  const { code, at } = asm(`
    @r1 @f JUMP r1: @r2 @f JUMP r2: STOP
    f: PUSH2 0x0160 MSTORE PUSH0 PUSH2 0x0180 MSTORE
    loop: PUSH1 0x03 PUSH2 0x0180 MLOAD LT ISZERO @exit JUMPI
      PUSH2 0x0180 MLOAD PUSH1 0x01 ADD PUSH2 0x0180 MSTORE CALLVALUE @loop JUMP
    exit: PUSH2 0x0160 MLOAD JUMP`);
  const cfg = buildCfg(code);
  checkGraph(cfg, code);
  assert.deepEqual(cfg.unresolved, []);
  const ret = endingAt(cfg, code.length - 1);
  assert.deepEqual(ret.targets, [at.r1, at.r2]);
  assert.equal(ret.jumpFrom, 'memory');
  assert.deepEqual(block(cfg, at.r1).succ, [at.f]); // returns stay apart: r1 continues to the second call only
  // a write at an unknown offset (as an array copy does) keeps the saved return address
  const { code: c2, at: a2 } = asm(`@r1 @f JUMP r1: STOP f: PUSH2 0x0160 MSTORE PUSH0 PUSH0 CALLDATALOAD MSTORE PUSH2 0x0160 MLOAD JUMP`);
  assert.deepEqual(endingAt(buildCfg(c2), c2.length - 1).targets, [a2.r1]);
});

test('budgets: maxSteps and the deadline stop the analysis and say so', () => {
  const { code } = asm('PUSH0 loop: PUSH1 0x01 ADD DUP1 CALLDATALOAD @loop JUMPI STOP');
  let cfg = buildCfg(code, { maxSteps: 3 });
  assert.equal(cfg.complete, false);
  assert.equal(cfg.stats.stoppedBy, 'maxSteps');
  cfg = buildCfg(fixture('large.json').vectors[0].input, { deadline: Date.now() - 1 });
  assert.equal(cfg.complete, false);
  assert.equal(cfg.stats.stoppedBy, 'deadline');
  assert.ok(cfg.stats.ms < 1000);
  cfg = buildCfg(code);
  assert.equal(cfg.complete, true);
  assert.equal(cfg.stats.stoppedBy, undefined);
  assert.equal(DEFAULT_MAX_STEPS, 2_000_000);
});

test('hostile input: empty code, a lone JUMPDEST, data, all 256 opcodes', () => {
  assert.equal(buildCfg('0x').blocks.size, 1);
  assert.equal(buildCfg(Uint8Array.from([0x5b])).blocks.get(0)!.end, 'stop');
  for (let op = 0; op < 256; op++) {
    const code = Uint8Array.from([0x60, 0x01, 0x60, 0x02, 0x60, 0x03, op, 0x5b, 0x00]);
    checkGraph(buildCfg(code), code, `op ${op}`);
  }
  const noise = Uint8Array.from({ length: 4096 }, (_, i) => (i * 2654435761) >>> 24);
  const cfg = buildCfg(noise);
  checkGraph(cfg, noise, 'noise');
});

/* ------------------------------------------------------------------ real codes and execution */

test('real codes of every compiler generation: complete, every jump resolved, graph invariants hold', () => {
  const codes: { name: string; input: string }[] = [
    ...fixture('real.json').vectors,
    ...fixture('large.json').vectors,
    { name: 'WETH9 (solc 0.4.19, tst/weth.json)', input: fixture('tst-vectors.json').vectors.find((v: { name: string }) => v.name === 'tst/weth.json:code').input },
    ...fixture('cfg-traces.json').contracts.filter((c: { code?: string }) => c.code).map((c: { name: string; code: string }) => ({ name: c.name, input: c.code })),
  ];
  assert.ok(codes.length >= 55);
  for (const v of codes) {
    const b = hexToBytes(v.input);
    const cfg = buildCfg(b);
    checkGraph(cfg, b, v.name);
    assert.equal(cfg.complete, true, v.name);
    assert.deepEqual(cfg.unresolved, [], v.name);
    assert.equal(cfg.metadataStart, disassemble2(b).metadataStart, v.name);
  }
});

test('Vyper 0.3.10+ dispatchers: the sparse and dense tables resolve to every function', () => {
  for (const v of fixture('real.json').vectors.filter((x: { name: string }) => / vyper-(dense|sparse) /.test(x.name))) {
    const b = hexToBytes(v.input);
    const cfg = buildCfg(b);
    // the dispatcher's table jump: the first block whose destination comes from memory, or the dense record's label
    const table = [...cfg.blocks.values()].filter((x) => x.start < 0x80 && x.end === 'jump' && x.targets.length > 1);
    assert.ok(table.length >= 1, `${v.name}: a table jump in the prologue`);
    assert.ok(table[0].targets.length >= 2, v.name);
  }
});

test('soundness: every jump the interpreter took on compiled and real contracts is a CFG edge', () => {
  const traces = fixture('cfg-traces.json');
  const real = new Map<string, string>();
  for (const f of ['real.json', 'large.json']) for (const v of fixture(f).vectors) real.set(v.codeHash, v.input);
  let edges = 0;
  for (const c of traces.contracts) {
    const code = c.code ?? real.get(c.codeHash);
    assert.ok(code, c.name);
    const cfg = buildCfg(code);
    const ending = new Map<number, number[]>();
    for (const b of cfg.blocks.values()) ending.set(b.last, b.succ);
    for (const [from, to] of c.edges) {
      assert.ok(ending.get(from)?.includes(to), `${c.name}: executed ${from.toString(16)} -> ${to.toString(16)} is not in the CFG`);
      edges++;
    }
  }
  assert.ok(traces.contracts.length >= 40);
  assert.ok(edges >= 1000, `${edges} executed edges`);
  // the compiled test contract (solc 0.8.28): legacy, optimized, via-IR, with recursion, try/catch, function pointers
  const shapes = traces.contracts.filter((c: { name: string }) => c.name.startsWith('Shapes.sol'));
  assert.deepEqual(shapes.map((c: { name: string }) => c.name.split(' ').pop()), ['legacy', 'legacy-opt', 'viair']);
});

test('performance: the 24 KB contract converges within the default budget; disassembly is fast', () => {
  const b = hexToBytes(fixture('large.json').vectors[0].input);
  let t = performance.now();
  disassemble2(b);
  assert.ok(performance.now() - t < 200, 'disassembly of 24 KB under 200 ms');
  t = performance.now();
  const cfg = buildCfg(b);
  const ms = performance.now() - t;
  assert.equal(cfg.complete, true);
  assert.ok(cfg.stats.steps < DEFAULT_MAX_STEPS / 10, `${cfg.stats.steps} steps`);
  assert.ok(ms < 10_000, `${ms.toFixed(0)} ms`);
  assert.ok(cfg.blocks.size > 1000);
});
