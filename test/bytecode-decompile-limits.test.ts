/**
 * The decompiler (decompile/) together with the shared CFG (cfg.ts), on the shapes that broke them apart: what the
 * integration of the three parts fixed, each pinned by a hand-made contract (assembled below) or a real code.
 *
 *   - solc's try/catch tests a call's success flag twice: the exploration refines the tested value on each JUMPI edge
 *     (as cfg.ts does), so the failure path never reaches the success code one stack item short
 *   - a return address saved at a constant offset (Vyper 0.1/0.2) outlives a write at a symbolic address on one side
 *     of a branch: the walker's merges and loops keep it as the exploration's joins do (node keys are made of them)
 *   - a loop that grows the stack is unrolled one context per iteration: the structured printer stops at a nesting
 *     depth and prints labelled blocks with goto instead of text that grows with the square of the depth
 *   - a jump the decompiler cannot resolve in its context says what the listing's analysis resolved it to
 *   - the real Vyper 0.2.3 contract whose frame-push loops did all of that at once (once 53 MB of text past its
 *     deadline, or a stack overflow): bounded text, on time, incomplete and saying why
 *   - names from signatures.ts: a static array parameter takes one calldata word per element, so the body names each
 *     word as the element it is (the header and the body agree on what varg1 is)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toFunctionSelector } from 'viem';
import { prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'bytecode', featuresDir });
after(env.cleanup);

const { decompile } = await import('../src/features/bytecode/decompile/index.ts');
const { buildCfg } = await import('../src/features/bytecode/cfg.ts');
const evm = await import('../src/features/bytecode/evm.ts');

type Decompiled = ReturnType<typeof decompile>;

const OPS = new Map<string, number>();
for (let o = 0; o < 256; o++) if (evm.isAssigned(o)) OPS.set(evm.opName(o), o);

/** Labels: 'name:' is a JUMPDEST, 'PUSH2 @name' its address, 'PUSHn 0x..' a value, anything else a mnemonic. */
function asm(src: string): { hex: string; at: Record<string, number> } {
  const toks = src.split(/\s+/).filter(Boolean);
  const out: number[] = [];
  const at: Record<string, number> = {};
  const fix: { pos: number; name: string; n: number }[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.endsWith(':')) {
      at[t.slice(0, -1)] = out.length;
      out.push(0x5b);
      continue;
    }
    const m = /^PUSH(\d+)$/.exec(t);
    if (m && m[1] !== '0') {
      const n = Number(m[1]);
      const a = toks[++i];
      out.push(0x5f + n);
      if (a.startsWith('@')) {
        fix.push({ pos: out.length, name: a.slice(1), n });
        for (let j = 0; j < n; j++) out.push(0);
      } else {
        const hex = a.replace(/^0x/, '').padStart(n * 2, '0');
        for (let j = 0; j < n; j++) out.push(parseInt(hex.slice(2 * j, 2 * j + 2), 16));
      }
      continue;
    }
    const op = OPS.get(t);
    assert.ok(op !== undefined, `unknown mnemonic ${t}`);
    out.push(op);
  }
  for (const f of fix) for (let j = 0; j < f.n; j++) out[f.pos + j] = (at[f.name] >> (8 * (f.n - 1 - j))) & 0xff;
  return { hex: `0x${Buffer.from(out).toString('hex')}`, at };
}

const hex = (n: number) => `0x${n.toString(16)}`;
/** The deepest indentation of the text, in levels of four spaces. */
const depth = (r: Decompiled) => Math.max(...r.text.split('\n').map((l) => /^ */.exec(l)![0].length / 4));

test("solc's try/catch shape: the tested flag is refined on each edge, so no path reaches the success code a stack item short", () => {
  // the flag x is tested twice; the success path pushes a value the success code then pops before it returns
  const { hex: code } = asm(`
    PUSH2 @ret PUSH0 CALLDATALOAD DUP1 ISZERO PUSH2 @fail JUMPI
    PUSH1 0x01
    fail: PUSH2 @ok JUMPI PUSH0 PUSH0 REVERT
    ok: POP JUMP
    ret: PUSH1 0x01 PUSH0 SSTORE STOP`);
  const r = decompile(code);
  assert.equal(r.complete, true, r.text);
  assert.deepEqual(r.warnings, []);
  assert.doesNotMatch(r.text, /stack underflow|invalid\(\)/);
  assert.match(r.text, / = 1;/);
  // the shared CFG agrees: ok is reached from the success path only
  assert.deepEqual(buildCfg(code).unresolved, []);
});

test('a return address saved in memory survives a write at a symbolic address on one side of a branch (Vyper 0.1/0.2)', () => {
  const { hex: code, at } = asm(`
    PUSH2 @ret PUSH2 0x0100 MSTORE
    PUSH1 0x04 CALLDATALOAD PUSH2 @skip JUMPI
    PUSH1 0x2a PUSH1 0x24 CALLDATALOAD MSTORE
    skip: PUSH2 0x0100 MLOAD JUMP
    ret: PUSH1 0x01 PUSH0 SSTORE STOP`);
  const r = decompile(code);
  assert.equal(r.complete, true, r.text);
  assert.doesNotMatch(r.text, /not explored|could not be resolved/);
  // the write at the symbolic address is printed on its side; the return lands on ret and stores 1
  assert.match(r.text, /MEM\[msg\.data\[36\]\] = 42;/);
  assert.match(r.text, / = 1;/);
  assert.deepEqual(buildCfg(code).blocks.get(at.skip)?.targets, [at.ret]);
});

test('a loop that grows the stack: unrolled per context, printed with goto past the nesting limit, never thousands deep', () => {
  // each round pushes one more item, so each visit of top is a new context (the exploration unrolls it)
  const { hex: code } = asm(`
    PUSH0 CALLDATALOAD
    top: DUP1 PUSH2 @body JUMPI
      PUSH1 0x01 PUSH0 SSTORE STOP
    body: PUSH1 0x01 SWAP1 SUB PUSH1 0x07 SWAP1 PUSH2 @top JUMP`);
  // 1 to 4 s here; the deadline is generous because the suite runs files in parallel on machines that may be busy,
  // and a run cut short by it would never reach the nesting limit this test is about
  const t = Date.now();
  const r = decompile(code, { deadline: Date.now() + 60_000 });
  assert.ok(Date.now() - t < 70_000, `took ${Date.now() - t} ms`);
  assert.ok(!r.warnings.some((w) => w.startsWith('internal error')), r.warnings.join('\n'));
  assert.match(r.text, /control flow could not be structured \(branches nest too deep\): labelled blocks with goto/);
  assert.ok(depth(r) <= 50, `nested ${depth(r)} levels deep`);
  assert.ok(r.text.length < 4_000_000, `${r.text.length} characters`);
  // the exploration stopped at its context limit, and the result says it is not complete
  assert.equal(r.complete, false);
  assert.match(r.text, /\/\/ decompilation incomplete: /);
});

test("a jump the decompiler cannot resolve in its context says what the listing's analysis resolved it to", () => {
  // two paths bring different computed (not pushed) destinations to the same jump: the decompiler joins them to an
  // unknown, the CFG keeps the set {t1, t2}
  const { hex: code, at } = asm(`
    PUSH0 CALLDATALOAD PUSH2 @a JUMPI
    PUSH2 @t1 PUSH0 ADD PUSH2 @j JUMP
    a: PUSH2 @t2 PUSH0 ADD
    j: JUMP
    t1: STOP
    t2: PUSH1 0x01 PUSH0 SSTORE STOP`);
  const cfg = buildCfg(code);
  assert.deepEqual(cfg.blocks.get(at.j)?.targets, [at.t1, at.t2]);
  const jump = at.j + 1;
  const r = decompile(code);
  assert.equal(r.complete, false);
  const says = `the listing's analysis resolves it, over every context, to ${hex(at.t1)}, ${hex(at.t2)}`;
  assert.ok(r.warnings.includes(`jump target not resolved at ${hex(jump)} (${says})`), r.warnings.join('\n'));
  assert.match(r.text, new RegExp(`// jump at ${hex(jump)} to a target that could not be resolved \\(${says.replace(/[()]/g, '\\$&')}\\)`));
  // never the old cross-check, which said "too" of jumps the decompiler had resolved
  assert.ok(!r.warnings.some((w) => /shared CFG too/.test(w)));
});

test('Vyper 0.2.3 frame-push loops (0xfe83…d0dd): its identity-precompile copies are memory copies, so it comes back whole', () => {
  const fix = fileURLToPath(new URL('./fixtures/decompile/vyper023-frame-loop.hex', import.meta.url));
  const code = fs.readFileSync(fix, 'utf8').trim();
  for (const ms of [800, 3000]) {
    const t = Date.now();
    const r = decompile(code, { deadline: t + ms });
    const took = Date.now() - t;
    // the deadline is checked as it goes; what remains after it (structuring and printing what it has) is bounded (the
    // text and depth checks below are what caught the old behaviour: 53 MB of text, 290 levels deep)
    assert.ok(took < ms + 10_000, `${ms} ms deadline: took ${took} ms`);
    assert.ok(!r.warnings.some((w) => w.startsWith('internal error')), r.warnings.join('\n'));
    assert.ok(depth(r) <= 50, `nested ${depth(r)} levels deep`);
    assert.ok(r.text.length < 2_000_000, `${r.text.length} characters`);
    // Vyper 0.2 copies memory with CALL(gas, 4, 0, ...), the identity precompile: once read as a call that may write
    // anywhere, it lost the loop counters kept in memory, and the exploration unrolled each loop context by context
    // (incomplete: more than 6,000 blocks, a function too large to print). Read as the copy it is, the loops close
    if (r.complete) {
      assert.doesNotMatch(r.text, /address\(4\)|identity\(/);
      assert.match(r.text, /MEM\[0x480:0x480 \+ v\d+ \+ 32\] = MEM\[0x680:0x680 \+ v\d+ \+ 32\];/);
      assert.ok(r.text.split('\n').length < 400, `${r.text.split('\n').length} lines`);
    } else assert.match(r.text, /\/\/ decompilation incomplete: deadline reached/);
    // its five entries are all there, cut short or not
    assert.equal(r.functions.filter((f) => f.kind === 'public').length, 4);
    assert.ok(r.functions.some((f) => f.kind === 'dispatcher'));
  }
  assert.equal(decompile(code, { deadline: Date.now() + 30_000 }).complete, true);
});

test('names from a signature with a static array: each calldata word prints as the element it is (varg0[1]), not as the next parameter', () => {
  // f(uint256[2],uint256): words 0 and 1 are the array, word 2 the second parameter (Curve's add_liquidity shape)
  const sel = toFunctionSelector('f(uint256[2],uint256)');
  const { hex: code } = asm(`
    PUSH1 0x00 CALLDATALOAD PUSH1 0xe0 SHR PUSH4 ${sel} EQ PUSH2 @f JUMPI PUSH0 PUSH0 REVERT
    f: PUSH1 0x44 CALLDATALOAD PUSH1 0x24 CALLDATALOAD PUSH1 0x04 CALLDATALOAD ADD ADD PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN`);
  const r = decompile(code, { names: { functions: { [sel]: 'f(uint256[2],uint256)' } } });
  const f = r.functions.find((x) => x.name === 'f')!;
  const text = r.text.split('\n').slice(f.startLine - 1, f.endLine).join('\n');
  assert.match(text, /^function f\(uint256\[2\] varg0, uint256 varg1\)/);
  assert.match(text, /return varg0\[0\] \+ varg0\[1\] \+ varg1;/);
  assert.doesNotMatch(text, /varg2/);
  // without names every word is an argument of its own
  const anon = decompile(code);
  assert.match(anon.text, /function 0x[0-9a-f]{8}\(uint256 varg0, uint256 varg1, uint256 varg2\)/);
  assert.match(anon.text, /return varg0 \+ varg1 \+ varg2;/);
});
