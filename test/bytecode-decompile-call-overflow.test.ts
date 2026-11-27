/**
 * The EVM's stack limit across a call to a private function (robustness review R2). A callee analyzed on its own
 * (summarized) counts only its own items against the 1,024-item limit; on top of a caller that already holds 1,000
 * items its 30 pushes overflow, so every call fails there, and the code after the call never runs. A call whose
 * callee could take the stack past the limit is now followed instead, so each path halts where it overflows: the
 * honeypot's drain behind such a call once printed as working code (complete, no warning), while the listing marked
 * it unreached.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { decompile } = await import('../src/features/bytecode/decompile/index.ts');
const { listing } = await import('../src/features/bytecode/disasm.ts');
const evm = await import('../src/features/bytecode/evm.ts');

const OPS = new Map<string, number>();
for (let o = 0; o < 256; o++) if (evm.isAssigned(o)) OPS.set(evm.opName(o), o);

/** Labels: 'name:' is a JUMPDEST, 'PUSHn @name' its address, 'PUSHn 0x..' a value, anything else a mnemonic. */
function asm(src: string): string {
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
  return `0x${Buffer.from(out).toString('hex')}`;
}

const DISPATCH = 'PUSH0 CALLDATALOAD PUSH1 0xe0 SHR DUP1 PUSH4 0x3ccfd60b EQ PUSH2 @f JUMPI STOP INVALID';
const DRAIN = 'PUSH0 PUSH0 PUSH0 PUSH0 SELFBALANCE CALLER GAS CALL STOP';
const pushes = (n: number) => 'PUSH0 '.repeat(n);
/** withdraw(): n pushes, then the private function g twice, then CALL(gas, caller, selfbalance, 0, 0, 0, 0). */
const honeypot = (n: number, g: string) => asm(`${DISPATCH} f: ${pushes(n)} PUSH2 @ret PUSH2 @g JUMP ret: PUSH2 @ret2 PUSH2 @g JUMP ret2: ${DRAIN} g: ${g}`);
const G30 = `${pushes(30)} ${'POP '.repeat(30)} JUMP`;
const names = { functions: { '0x3ccfd60b': 'withdraw()' } };
/** The text of withdraw(), from its header to its closing brace. */
function withdraw(hex: string): { text: string; complete: boolean } {
  const r = decompile(hex, { names });
  const lines = r.text.split('\n');
  const i = lines.findIndex((l) => l.startsWith('function withdraw()'));
  const j = lines.findIndex((l, k) => k > i && l === '}');
  assert.ok(i >= 0 && j > i, r.text);
  return { text: lines.slice(i, j + 1).join('\n'), complete: r.complete };
}

test('a summarized call that always takes the stack past 1,024 items: the drain after it is not printed as running', () => {
  // 1 (selector) + 1,000 + the return address + 30 = 1,032 items in g: every withdraw() fails at g's 23rd push
  const hex = honeypot(1000, G30);
  assert.equal(hex.length, 2 + 2 * 1106);
  const w = withdraw(hex);
  assert.doesNotMatch(w.text, /\.call\(/);
  assert.match(w.text, /^function withdraw\(\) public payable view \{ {2}\/\/ 0x3ccfd60b\n {4}invalid\(\); \/\/ stack overflow: more than 1,024 items, so the call fails here\n\}$/);
  assert.equal(w.complete, true, 'the halt is certain');
  // the listing's analysis agrees: the drain is unreached
  assert.match(listing(hex), /^[0-9a-f]{4}~ SELFBALANCE$/m);
  // through a callee of the callee too (g calls h, which pushes 30)
  const nested = withdraw(honeypot(1000, `PUSH2 @gr PUSH2 @h JUMP gr: JUMP h: ${G30}`));
  assert.doesNotMatch(nested.text, /\.call\(/);
  assert.match(nested.text, /invalid\(\); \/\/ stack overflow/);
});

test('below the limit the call is printed as a call; a callee that overflows on one path only leaves the other', () => {
  // 900 pushes: g peaks at 932 items, so withdraw() runs to the end
  const w = withdraw(honeypot(900, G30));
  assert.match(w.text, /\n {4}(0x[0-9a-f]+)\(\);\n {4}\1\(\);\n {4}v0 = msg\.sender\.call\(\)\.value\(this\.balance\);\n/);
  assert.doesNotMatch(w.text, /invalid\(\)/);
  // g overflows only when msg.data[4] is not zero: the drain runs when it is
  const one = withdraw(honeypot(1000, `PUSH1 4 CALLDATALOAD PUSH2 @deep JUMPI JUMP deep: ${G30}`));
  assert.match(one.text, /require\(msg\.data\[4\] == 0\);\n {4}require\(msg\.data\[4\] == 0\);\n {4}v0 = msg\.sender\.call\(\)\.value\(this\.balance\);/);
});

/**
 * Recursion: a call made while its callee was still being analyzed once counted none of the callee's items, so a
 * recursive function's peak left out its own recursive frames, and a call to one at a stack its recursion always
 * overflows read as fitting.
 * r(x): 15 pushes; unless x, r(1); return. withdraw() calls r(0) twice after n pushes: with 1,000, r(0) holds items
 * 1,002 to 1,018, r(1)'s frame takes 1,020, and its 5th push is the 1,025th item, so every withdraw() fails.
 */
const R = `r: ${pushes(15)} DUP16 PUSH2 @rskip JUMPI PUSH2 @rr PUSH1 1 PUSH2 @r JUMP rr: rskip: ${'POP '.repeat(16)} JUMP`;
const twice = (fn: string) => `PUSH2 @ret PUSH0 PUSH2 @${fn} JUMP ret: PUSH2 @ret2 PUSH0 PUSH2 @${fn} JUMP ret2:`;
const recursive = (n: number) => asm(`${DISPATCH} f: ${pushes(n)} ${twice('r')} ${DRAIN} ${R}`);
/** a(x): 15 pushes; unless x, b(1); return. b(y): a(y); return. */
const A = `a: ${pushes(15)} DUP16 PUSH2 @askip JUMPI PUSH2 @ar PUSH1 1 PUSH2 @b JUMP ar: askip: ${'POP '.repeat(16)} JUMP`;
const mutual = (n: number) => asm(`${DISPATCH} f: ${pushes(n)} ${twice('a')} ${DRAIN} ${A} b: PUSH2 @br SWAP1 PUSH2 @a JUMP br: JUMP`);
/**
 * The same cycle entered through its other function: g() (selector 0x11111111, analyzed first) calls a, so a is the
 * function marked recursive and b, analyzed inside it, once had a peak without a's items; withdraw() calls b(0)
 * (padded to be printed as a private function), which calls a(0).
 */
const B = `b: ${'PUSH0 POP '.repeat(20)} DUP1 PUSH2 @bret JUMPI PUSH2 @br DUP2 PUSH2 @a JUMP br: bret: POP JUMP`;
const DISPATCH2 = 'PUSH0 CALLDATALOAD PUSH1 0xe0 SHR DUP1 PUSH4 0x11111111 EQ PUSH2 @g JUMPI DUP1 PUSH4 0x3ccfd60b EQ PUSH2 @f JUMPI STOP INVALID';
const throughB = (n: number) => asm(`${DISPATCH2} g: PUSH2 @gr PUSH1 1 PUSH2 @a JUMP gr: STOP f: ${pushes(n)} ${twice('b')} ${DRAIN} ${A} ${B}`);
const OVERFLOWS = /^function withdraw\(\) public payable view \{ {2}\/\/ 0x3ccfd60b\n {4}invalid\(\); \/\/ stack overflow: more than 1,024 items, so the call fails here\n\}$/;

test('a recursive callee whose recursion always overflows the stack: the drain after the call is not printed as running', () => {
  for (const [name, hex] of [
    ['recursion', recursive(1000)],
    ['mutual recursion', mutual(1000)],
    ['mutual recursion through its other function', throughB(1010)],
  ] as const) {
    const w = withdraw(hex);
    assert.doesNotMatch(w.text, /\.call\(/, name);
    assert.match(w.text, OVERFLOWS, name);
    assert.equal(w.complete, true, name);
    assert.match(listing(hex), /^[0-9a-f]{4}~ SELFBALANCE$/m, `${name}: the listing agrees`);
  }
  // r(x) with x from calldata: the r(1) inside overflows, so only a non-zero x gets past
  const cd = withdraw(asm(`${DISPATCH} f: ${pushes(1000)} PUSH2 @ret PUSH1 4 CALLDATALOAD PUSH2 @r JUMP ret: ${DRAIN} ${R}`));
  assert.match(cd.text, /\n {4}require\(msg\.data\[4\]\);\n {4}v0 = msg\.sender\.call\(\)\.value\(this\.balance\);\n/);
});

test('a recursive callee with room for its recursion is still a call, the drain after it running', () => {
  for (const [name, hex] of [
    ['recursion', recursive(960)],
    ['mutual recursion', mutual(960)],
    ['mutual recursion through its other function', throughB(960)],
  ] as const) {
    const w = withdraw(hex);
    assert.match(w.text, /\n {4}(0x[0-9a-f]+)\(0\);\n {4}\1\(0\);\n {4}v0 = msg\.sender\.call\(\)\.value\(this\.balance\);\n/, name);
    assert.doesNotMatch(w.text, /invalid\(\)/, name);
    assert.doesNotMatch(listing(hex), /^[0-9a-f]{4}~ SELFBALANCE$/m, `${name}: the listing agrees`);
  }
});
