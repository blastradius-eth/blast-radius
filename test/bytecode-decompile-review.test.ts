/**
 * The decompiler (decompile/) and the shared CFG (cfg.ts) on what the reviews of the code view found, each pinned by a
 * hand-made contract (assembled below) or a real code (test/fixtures/decompile/, listed in fixtures.json):
 *
 *   accuracy    nothing printed after a loop's break; storage read as what it is (a mapping's struct array, an array
 *               index plus one, a Vyper DynArray, packed fields that never overlap); a packed field read before a write
 *               of its slot prints as that read; indices without definitions never get a name; a shared ABI decoder
 *               gives the arguments; Vyper 0.4's unaligned MCOPY keeps memory; a word written on one path is printed
 *               there; the identity precompile is a memory copy; varg0 == address(varg0) keeps its cast
 *   robustness  a JUMPI into PUSH data halts only when taken; the stack limit and RETURNDATACOPY's bounds; a loop that
 *               grows the stack stays bounded and says so; a deep expression is printed (no stack overflow); the CFG
 *               keeps its deadline inside one expensive block, and a listing it cut short says so
 *   reporting   functions never analyzed claim nothing; an incomplete result says why (reasons); memory offsets read
 *               alike (memory addresses and storage slots in hex)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { toEventSelector, toFunctionSelector } from 'viem';
import { prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'bytecode', featuresDir });
after(env.cleanup);

const { decompile } = await import('../src/features/bytecode/decompile/index.ts');
const { buildCfg } = await import('../src/features/bytecode/cfg.ts');
const { listing } = await import('../src/features/bytecode/disasm.ts');
const evm = await import('../src/features/bytecode/evm.ts');

type Decompiled = ReturnType<typeof decompile>;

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
        assert.equal(hex.length, n * 2, `PUSH${n} data too long: ${a}`);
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

/** Vyper 0.3.7's metadata (the decompiler then reads the code as Vyper: HashMaps, DynArrays, locks). */
const VYPER = 'a165767970657283000307000b';
const MASK = '0xffffffffffffffffffffffffffffffffffffffff';
/** A dispatcher with one function at label f. */
const one = (sel: string) => `PUSH0 CALLDATALOAD PUSH1 0xe0 SHR PUSH4 ${sel} EQ PUSH2 @f JUMPI PUSH0 PUSH0 REVERT f:`;
/** The code lines of the text (no header comments). */
const body = (r: Decompiled) => r.text.split('\n').filter((l) => !/^\s*\/\//.test(l));

/** Statements printed after a break, continue or other jump at the same depth (unreachable as printed). */
function afterJump(text: string): string[] {
  const JUMP = /^(break;|continue;|return\b.*;|revert\(.*\);|exit;|goto [^;]+;|selfdestruct\(.*\);)$/;
  const lines = text.split('\n');
  const ind = (s: string) => /^ */.exec(s)![0].length;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!JUMP.test(lines[i].trim())) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const u = lines[j];
      if (!u.trim()) continue;
      if (ind(u) < ind(lines[i])) break;
      if (ind(u) > ind(lines[i])) continue;
      const s = u.trim();
      if (s.startsWith('}') || s.startsWith('//') || /^[A-Za-z_0-9]+:$/.test(s)) break;
      if (!JUMP.test(s)) out.push(`${j + 1}: after "${lines[i].trim()}": ${s}`);
    }
  }
  return out;
}

/** vN names a function uses but never assigns (on a line of its own, or among a call's results). */
function undefinedNames(text: string): string[] {
  const out: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^function /.test(lines[i])) continue;
    const fn: string[] = [];
    for (let j = i + 1; j < lines.length && lines[j] !== '}'; j++) fn.push(lines[j].replace(/\/\/.*$/, ''));
    const defs = new Set<string>();
    for (const l of fn) {
      const m = /^\s*((?:v\d+|varg[\w[\].]*)(?:, (?:v\d+|varg[\w[\].]*))*) = /.exec(l);
      if (m) for (const v of m[1].split(', ')) defs.add(v);
    }
    for (const l of fn) for (const m of l.matchAll(/\bv\d+\b/g)) if (!defs.has(m[0])) out.push(`${lines[i]}: ${l.trim()}`);
  }
  return out;
}

const FIX = fileURLToPath(new URL('./fixtures/decompile/', import.meta.url));
const fixtures = JSON.parse(fs.readFileSync(`${FIX}fixtures.json`, 'utf8')) as Record<string, { address: string; signatures: string[] }>;
const code = (f: string): string => (f.endsWith('.br') ? zlib.brotliDecompressSync(fs.readFileSync(FIX + f)).toString('utf8') : fs.readFileSync(FIX + f, 'utf8')).trim();
function names(sigs: string[]) {
  const functions: Record<string, string> = {};
  const events: Record<string, string> = {};
  for (const s of sigs) {
    if (s.startsWith('event ')) events[toEventSelector(s.slice(6))] = s.slice(6);
    else functions[toFunctionSelector(s)] = s;
  }
  return { functions, events };
}
const real = (f: string) => decompile(code(f), { names: names(fixtures[f].signatures), deadline: Date.now() + 30_000 });

/* ------------------------------------------------------------------ accuracy */

test("a loop's exits: what each exit assigns and writes is printed before its break, never after it", () => {
  // the loop leaves when the counter reaches the argument or when a word is zero, with the word written either way
  const r = decompile(
    asm(`${one('0x12345678')} PUSH0
      top: DUP1 PUSH1 0x04 CALLDATALOAD GT ISZERO PUSH2 @done JUMPI
        DUP1 PUSH1 0x05 SHL PUSH1 0x24 ADD CALLDATALOAD DUP1 DUP3 PUSH1 0x05 SHL PUSH2 0x0100 ADD MSTORE
        ISZERO PUSH2 @done JUMPI
        PUSH1 0x01 ADD PUSH2 @top JUMP
      done: PUSH0 SSTORE PUSH1 0x40 PUSH2 0x0100 RETURN`),
  );
  assert.equal(r.complete, true, r.text);
  assert.deepEqual(afterJump(r.text), []);
  assert.match(r.text, /if \(v\d+ == 0\) \{\n\s+MEM\[v\d+ \+ 0x100\] = v\d+;\n\s+break;\n\s+\}/);
  // and on real code: a Vyper 0.3.1 string getter (its last word was once written after the break) and the Vyper
  // 0.2.7 Fee Distributor (whose binary search assigned its result after the break)
  for (const f of ['vyper031-lp-token.hex', 'vyper027-fee-distributor.hex']) {
    const d = real(f);
    assert.equal(d.complete, true, f);
    assert.deepEqual(afterJump(d.text), [], f);
    assert.deepEqual(undefinedNames(d.text), [], f);
  }
  const name = real('vyper031-lp-token.hex');
  const getter = name.text.split('\n').slice(name.functions.find((x) => x.name === 'name')!.startLine - 1);
  assert.match(getter.join('\n'), /MEM\[v\d+ \+ 0x100\] = v\d+;\n\s+break;/);
});

test('storage: a mapping of struct arrays past a huge array, not the lock at slot 1; an index plus one; a DynArray', () => {
  // Vyper's user_point_history: HashMap[address, Point[10**9]] at a slot past point_history: Point[10**29]
  const ve = decompile(
    asm(`${one('0x28d09d47')}
      PUSH1 0x01 SLOAD ISZERO PUSH2 @ok JUMPI PUSH0 PUSH0 REVERT ok: PUSH1 0x01 PUSH1 0x01 SSTORE
      PUSH13 0x050c783eb9b5c840000000000a PUSH0 MSTORE PUSH1 0x04 CALLDATALOAD PUSH1 0x20 MSTORE PUSH1 0x40 PUSH0 KECCAK256
      PUSH1 0x04 PUSH1 0x24 CALLDATALOAD MUL ADD
      DUP1 SLOAD PUSH0 MSTORE DUP1 PUSH1 0x01 ADD SLOAD PUSH1 0x20 MSTORE DUP1 PUSH1 0x02 ADD SLOAD PUSH1 0x40 MSTORE PUSH1 0x03 ADD SLOAD PUSH1 0x60 MSTORE
      PUSH0 PUSH1 0x01 SSTORE PUSH1 0x80 PUSH0 RETURN`) + VYPER,
  );
  assert.equal(ve.language, 'vyper');
  for (let f = 0; f < 4; f++) assert.match(ve.text, new RegExp(`v${f} = _map_50c783eb\\[varg0\\]\\[varg1\\]\\.field${f};`));
  assert.match(ve.text, /uint256 _lock; \/\/ STORAGE\[0x1\], @nonreentrant lock/);
  assert.doesNotMatch(ve.text.slice(ve.text.indexOf('\nfunction ')), /_lock\w*\[|_array|STORAGE\[/, 'no member read as an element of the lock (or of a phantom array)');
  // LiquidityGaugeV6: period_timestamp[period + 1] = block.timestamp (the + 1 folded into the slot: 0x24 = 0x23 + 1)
  const gauge = decompile(
    asm(`${one('0x12345678')}
      PUSH1 0x1a SLOAD DUP1 PUSH1 0x23 ADD SLOAD PUSH0 MSTORE
      DUP1 PUSH1 0x01 ADD PUSH1 0x1a SSTORE
      TIMESTAMP SWAP1 PUSH1 0x24 ADD SSTORE PUSH1 0x20 PUSH0 RETURN`) + VYPER,
  );
  assert.match(gauge.text, /_array23\[v0 \+ 1\] = block\.timestamp;/);
  assert.doesNotMatch(gauge.text, /_array24/, 'no phantom array at 0x24');
  // CurveStableSwapNG: a DynArray at 0x10 (its length there, item i at 0x11 + i): checked, read, written, appended
  const dyn = decompile(
    asm(`${one('0x12345678')}
      PUSH1 0x10 SLOAD PUSH1 0x04 CALLDATALOAD LT PUSH2 @in JUMPI PUSH0 PUSH0 REVERT
      in: PUSH1 0x04 CALLDATALOAD PUSH1 0x11 ADD DUP1 SLOAD PUSH1 0x01 ADD SWAP1 SSTORE
      PUSH1 0x24 CALLDATALOAD PUSH1 0x10 SLOAD PUSH1 0x11 ADD SSTORE PUSH1 0x10 SLOAD PUSH1 0x01 ADD PUSH1 0x10 SSTORE STOP`) + VYPER,
  );
  assert.match(dyn.text, /uint256\[\] _array10; \/\/ STORAGE\[0x10\], a DynArray: its length, then its items/);
  assert.match(dyn.text, /require\(varg0 < _array10\.length\);\n\s+_array10\[varg0\] = _array10\[varg0\] \+ 1;\n\s+_array10\[_array10\.length\] = varg1;\n\s+_array10\.length = _array10\.length \+ 1;/);
  assert.doesNotMatch(dyn.text, /_array11/);
  assert.deepEqual(
    dyn.storage.map((v) => [v.slot, v.kind, v.type]),
    [['0x10', 'array', 'uint256[]']],
  );
  // an index this module builds (i + 1) has no definition: it is printed inline, never named
  const synth = decompile(asm(`${one('0x12345678')} PUSH1 0x03 PUSH0 MSTORE PUSH1 0x20 PUSH0 KECCAK256 PUSH1 0x04 CALLDATALOAD ADD PUSH1 0x01 ADD DUP1 SLOAD PUSH1 0x01 ADD SWAP1 SSTORE STOP`));
  assert.match(synth.text, /_array3\[varg0 \+ 1\] = _array3\[varg0 \+ 1\] \+ 1;/);
  assert.deepEqual(undefinedNames(synth.text), []);
});

test('packed fields: a read made before a write of its slot prints as that read; widths are the masks, never overlapping', () => {
  // x = sload(0); mem[0x20] = x >> 24; f = (x >> 8) & 0xffff; sstore(0, 5); mem[0] = f; log0(0, 0x40)
  const r = decompile(asm('PUSH0 SLOAD DUP1 PUSH1 0x18 SHR PUSH1 0x20 MSTORE PUSH1 0x08 SHR PUSH2 0xffff AND PUSH1 0x05 PUSH0 SSTORE PUSH0 MSTORE PUSH1 0x40 PUSH0 LOG0 STOP'));
  assert.match(r.text, /v0 = _var0;\n\s+_var0 = 5;\n\s+log0\(uint16\(v0 >> 8\), v0 >> 24\);/);
  assert.doesNotMatch(r.text, /log0\(.*_var0_/, 'never the field name after the write');
  // thirdweb's Initializable + Ownable slot: uint8 _initialized, bool _initializing, address _owner
  const p = decompile(
    asm(`PUSH0 SLOAD PUSH1 0xff AND PUSH0 MSTORE PUSH0 SLOAD PUSH1 0x08 SHR PUSH1 0xff AND PUSH1 0x20 MSTORE
      PUSH0 SLOAD PUSH1 0x10 SHR PUSH20 ${MASK} AND PUSH1 0x40 MSTORE PUSH1 0x60 PUSH0 RETURN`),
  );
  assert.deepEqual(
    p.storage.map((v) => [v.offset, v.bytes, v.type]),
    [
      [0, 1, 'uint8'],
      [1, 1, 'uint8'],
      [2, 20, 'address'],
    ],
  );
  assert.match(p.text, /return \(_var0, _var0_1, _var0_2\);/);
});

test('a shared ABI decoder (solc abi_decode_tuple as a private function) gives the arguments: the header and the body', () => {
  const pad = 'PUSH1 0x00 POP '.repeat(12);
  const hex = asm(`PUSH0 CALLDATALOAD PUSH1 0xe0 SHR
    DUP1 PUSH4 0x11111111 EQ PUSH2 @f1 JUMPI DUP1 PUSH4 0x22222222 EQ PUSH2 @f2 JUMPI PUSH0 PUSH0 REVERT
    f1: PUSH2 @r1 CALLDATASIZE PUSH1 0x04 PUSH2 @dec JUMP
    r1: SWAP1 SSTORE STOP
    f2: PUSH2 @r2 CALLDATASIZE PUSH1 0x04 PUSH2 @dec JUMP
    r2: ADD PUSH0 SSTORE STOP
    dec: DUP2 DUP2 SWAP1 SUB PUSH1 0x40 SWAP1 SLT ISZERO PUSH2 @dok JUMPI PUSH0 PUSH0 REVERT
    dok: DUP1 CALLDATALOAD DUP1 PUSH20 ${MASK} AND DUP2 EQ PUSH2 @aok JUMPI PUSH0 PUSH0 REVERT
    aok: DUP2 PUSH1 0x20 ADD CALLDATALOAD ${pad} SWAP2 POP SWAP2 POP SWAP1 SWAP2 JUMP`);
  const r = decompile(hex);
  assert.match(r.text, /function 0x11111111\(address varg0, uint256 varg1\) public payable \{/, 'its words, typed by the checks the decoder makes');
  assert.match(r.text, /varg0, varg1 = 0x[0-9a-f]+\(msg\.data\.length, 4\); \/\/ decodes the arguments\n\s+STORAGE\[varg0\] = varg1;/);
  assert.match(r.text, /_var0 = varg1 \+ varg0;/);
  // with a signature the header is the signature's, and the body uses its parameters too
  const named = decompile(hex, { names: { functions: { '0x11111111': 'setValue(address,uint256)' } } });
  assert.match(named.text, /function setValue\(address varg0, uint256 varg1\)[^\n]*\n\s+varg0, varg1 = 0x[0-9a-f]+\(msg\.data\.length, 4\);/);
  // a word the decoder adds to headStart is the offset of a dynamic parameter; a result that is no word stays a value
  const dyn = decompile(
    asm(`PUSH0 CALLDATALOAD PUSH1 0xe0 SHR
      DUP1 PUSH4 0x11111111 EQ PUSH2 @f1 JUMPI DUP1 PUSH4 0x22222222 EQ PUSH2 @f2 JUMPI PUSH0 PUSH0 REVERT
      f1: PUSH2 @r1 CALLDATASIZE PUSH1 0x04 PUSH2 @dec JUMP
      r1: POP SWAP1 SSTORE STOP
      f2: PUSH2 @r2 CALLDATASIZE PUSH1 0x04 PUSH2 @dec JUMP
      r2: ADD ADD PUSH0 SSTORE STOP
      dec: DUP2 DUP2 SWAP1 SUB PUSH1 0x60 SWAP1 SLT ISZERO PUSH2 @dok JUMPI PUSH0 PUSH0 REVERT
      dok: DUP1 CALLDATALOAD DUP1 PUSH20 ${MASK} AND DUP2 EQ PUSH2 @aok JUMPI PUSH0 PUSH0 REVERT
      aok: DUP2 PUSH1 0x20 ADD CALLDATALOAD DUP3 PUSH1 0x40 ADD CALLDATALOAD DUP4 ADD CALLDATALOAD ${pad} SWAP3 POP SWAP3 POP SWAP3 JUMP`),
  );
  assert.match(dyn.text, /function 0x11111111\(address varg0, uint256 varg1, bytes varg2\) public payable \{[^\n]*\n\s+varg0, varg1, v0 = 0x[0-9a-f]+\(msg\.data\.length, 4\);/);
  // a public body that checks an offset fits 64 bits and hands offset + 4 to a private decoder (solc 0.7.6-0.8:
  // `require(varg2 <= 0xffffffffffffffff); v0, v1 = 0x36dd(msg.data.length, varg2 + 4);`) has a dynamic parameter
  // there; a word only checked against type(uint64).max (SafeCast) stays a number
  const off = decompile(
    asm(`PUSH0 CALLDATALOAD PUSH1 0xe0 SHR
      DUP1 PUSH4 0x33333333 EQ PUSH2 @f3 JUMPI DUP1 PUSH4 0x44444444 EQ PUSH2 @f4 JUMPI DUP1 PUSH4 0x55555555 EQ PUSH2 @f5 JUMPI PUSH0 PUSH0 REVERT
      f3: PUSH1 0x04 CALLDATALOAD PUSH8 0xffffffffffffffff DUP2 GT ISZERO PUSH2 @o3 JUMPI PUSH0 PUSH0 REVERT
      o3: PUSH2 @r3 CALLDATASIZE DUP3 PUSH1 0x04 ADD PUSH2 @rd JUMP
      r3: PUSH0 SSTORE POP STOP
      f4: PUSH1 0x24 CALLDATALOAD PUSH8 0xffffffffffffffff DUP2 GT ISZERO PUSH2 @o4 JUMPI PUSH0 PUSH0 REVERT
      o4: PUSH2 @r4 CALLDATASIZE DUP3 PUSH1 0x04 ADD PUSH2 @rd JUMP
      r4: PUSH1 0x01 SSTORE POP STOP
      f5: PUSH1 0x04 CALLDATALOAD PUSH8 0xffffffffffffffff DUP2 GT ISZERO PUSH2 @o5 JUMPI PUSH0 PUSH0 REVERT
      o5: PUSH1 0x02 SSTORE STOP
      rd: CALLDATALOAD ${pad}${pad} SWAP1 POP SWAP1 JUMP`),
  );
  assert.match(off.text, /function 0x33333333\(bytes varg0\) public payable \{[^\n]*\n\s+require\(varg0 <= 0xffffffffffffffff\);\n\s+v0 = 0x[0-9a-f]+\(msg\.data\.length, varg0 \+ 4\);/);
  assert.match(off.text, /function 0x44444444\(uint256 varg0, bytes varg1\) public payable \{/);
  assert.match(off.text, /function 0x55555555\(uint256 varg0\) public payable \{/);
});

test("memory: Vyper 0.4's unaligned MCOPY (a string's len + 32 bytes) keeps the reason and the rest of memory", () => {
  const r = decompile(
    asm(`PUSH1 0x07 PUSH2 0x0200 MSTORE PUSH1 0x0f PUSH1 0x40 MSTORE PUSH32 0x6665652065786365656473204250530000000000000000000000000000000000 PUSH1 0x60 MSTORE
      PUSH0 CALLDATALOAD PUSH2 @bad JUMPI PUSH2 0x0200 MLOAD PUSH1 0x01 SSTORE STOP
      bad: PUSH4 0x08c379a0 PUSH1 0xe0 SHL PUSH1 0x80 MSTORE PUSH1 0x20 PUSH1 0x84 MSTORE PUSH1 0x2f PUSH1 0x40 PUSH1 0xa4 MCOPY PUSH1 0x64 PUSH1 0x80 REVERT`),
  );
  assert.match(r.text, /require\(msg\.data\[0\] == 0, Error\("fee exceeds BPS"\)\);\n\s+_var1 = 7;/);
  // a copy whose source is not known: only its destination is unknown, and it is printed where it happens
  const u = decompile(asm('PUSH1 0x07 PUSH2 0x0200 MSTORE PUSH0 CALLDATALOAD PUSH0 MLOAD PUSH2 0x0300 MCOPY PUSH2 0x0200 MLOAD PUSH0 SSTORE STOP'));
  assert.match(u.text, /MEM\[0x300:0x300 \+ msg\.data\[0\]\] = MEM\[0:0 \+ msg\.data\[0\]\];/);
  assert.match(u.text, /_var0 = 7;/);
  // a word written at an address of one path only is printed on that path
  const s = decompile(asm('PUSH0 SLOAD PUSH0 CALLDATALOAD PUSH2 @t JUMPI PUSH2 @j JUMP t: PUSH1 0x05 DUP2 PUSH1 0x60 ADD MSTORE j: PUSH1 0x80 PUSH1 0x60 KECCAK256 PUSH1 0x01 SSTORE STOP'));
  assert.match(s.text, /if \(msg\.data\[0\]\) \{\n\s+MEM\[v0 \+ 0x60\] = 5;\n\s+\}\n\s+_var1 = keccak256/);
  assert.deepEqual(undefinedNames(s.text), []);
  // the offsets of one layout read alike: memory addresses are hex (never MEM[2720] next to MEM[0xac0], nor MEM[992]
  // next to MEM[0x400], nor an array's base in decimal next to its first word in hex); arithmetic keeps its decimals
  const h = decompile(
    asm(`PUSH1 0x01 PUSH2 0x0aa0 MSTORE PUSH1 0x02 PUSH2 0x0ac0 MSTORE PUSH1 0x05 PUSH2 0x03e0 MSTORE PUSH1 0x06 PUSH2 0x0400 MSTORE
      PUSH1 0x07 PUSH1 0x24 CALLDATALOAD PUSH1 0x05 SHL PUSH2 0x01e0 ADD MSTORE PUSH1 0x08 PUSH2 0x01e0 MSTORE PUSH1 0x09 PUSH0 MSTORE
      PUSH1 0x03 PUSH1 0x40 MSTORE PUSH0 CALLDATALOAD MLOAD PUSH0 SSTORE STOP`),
  );
  assert.match(h.text, /MEM\[0xaa0\] = 1;\n\s+MEM\[0xac0\] = 2;\n\s+MEM\[0x3e0\] = 5;\n\s+MEM\[0x400\] = 6;\n\s+MEM\[\(msg\.data\[36\] << 5\) \+ 0x1e0\] = 7;\n\s+MEM\[0x1e0\] = 8;\n\s+MEM\[0\] = 9;/);
  assert.match(h.text, /MEM\[0x40\] = 3;/);
  // no memory address has a decimal constant of two or more digits (what is inside its own brackets is not the address)
  const addrs = [...h.text.matchAll(/MEM8?\[((?:[^[\]]|\[[^[\]]*\])*)\]/g)].map((m) => m[1].replace(/\[[^[\]]*\]/g, '[]'));
  assert.ok(addrs.length >= 8, h.text);
  assert.deepEqual(addrs.filter((a) => /(?<!\w)\d{2,}(?!\w)/.test(a)), []);
});

test('the identity precompile (address 4) is a memory copy, not a call: no fake external call, and view stays view', () => {
  const r = decompile(asm(`${one('0x12345678')} PUSH1 0x2a PUSH1 0x80 MSTORE PUSH1 0x20 PUSH2 0x0100 PUSH1 0x20 PUSH1 0x80 PUSH0 PUSH1 0x04 GAS CALL POP PUSH1 0x20 PUSH2 0x0100 RETURN`), {
    names: { functions: { '0x12345678': 'apiVersion()', '0x0000002a': 'transfer()' } },
  });
  assert.match(r.text, /function apiVersion\(\) public payable view \{ {2}\/\/ 0x12345678\n\s+return 42;/);
  assert.doesNotMatch(r.text, /address\(4\)|\.transfer\(/);
  // another precompile is named for what it computes, never from the selector map, and changes no state either
  const e = decompile(asm(`${one('0x12345678')} PUSH1 0x80 PUSH0 PUSH1 0x80 PUSH0 PUSH1 0x01 GAS STATICCALL POP PUSH0 MLOAD PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN`));
  assert.match(e.text, /= ecrecover\(/);
  assert.match(e.text, /public payable view/);
});

test('the ABI check of an address argument keeps its cast: varg0 == address(varg0), never varg0 == varg0', () => {
  const r = decompile(asm(`${one('0x13af4035')} PUSH1 0x04 CALLDATALOAD DUP1 PUSH20 ${MASK} AND DUP2 EQ PUSH2 @ok JUMPI PUSH0 PUSH0 REVERT ok: PUSH0 SSTORE STOP`), {
    names: { functions: { '0x13af4035': 'setOwner(address)' } },
  });
  assert.match(r.text, /require\(varg0 == address\(varg0\)\);\n\s+_var0 = varg0;/);
  assert.doesNotMatch(r.text, /varg0 == varg0/);
});

/* ------------------------------------------------------------------ robustness */

test('a JUMPI into PUSH data fails the call only when taken: the code after it is shown (require), and the views agree', () => {
  // PUSH1 0x20 CALLDATALOAD PUSH2 0x0001 JUMPI CALLER SELFDESTRUCT: any call with msg.data[32] == 0 self-destructs it
  const r = decompile('0x6020356100015733ff');
  assert.match(r.text, /require\(msg\.data\[32\] == 0\); \/\/ otherwise a jump to 0x1 \(not a JUMPDEST\) fails the call\n\s+selfdestruct\(msg\.sender\);/);
  assert.equal(r.complete, true);
  assert.match(listing('0x6020356100015733ff'), /CALLER/);
  // a constant condition: the block faults as before
  assert.match(decompile('0x600161000157').text, /conditional jump to 0x1, which is not a JUMPDEST/);
});

test('the stack limit and RETURNDATACOPY past the return data halt the EVM: the code after them is not shown as running', () => {
  // withdraw(): 1,025 PUSH0, then CALL(gas, caller, selfbalance, 0, 0, 0, 0): every call reverts at the 1,025th push
  const pushes = '5f'.repeat(1025);
  const r = decompile(`0x5f3560e01c80633ccfd60b146100125700fe5b${pushes}5f5f5f5f47335af100`, { names: { functions: { '0x3ccfd60b': 'withdraw()' } } });
  assert.match(r.text, /function withdraw\(\) public payable view \{ {2}\/\/ 0x3ccfd60b\n\s+invalid\(\); \/\/ stack overflow: more than 1,024 items, so the call fails here\n\}/);
  assert.doesNotMatch(r.text, /\.call\(/);
  assert.equal(r.complete, true, 'a straight line of pushes: the halt is certain');
  // RETURNDATACOPY(0, 0, 1) before any call: the return data is empty, so it halts
  const c = decompile('0x60015f5f3e5f5f5f5f47335af100');
  assert.match(c.text, /invalid\(\); \/\/ RETURNDATACOPY past the end of the return data \(no call made yet\), so the call fails here/);
  assert.doesNotMatch(c.text, /\.call\(/);
  // after a call it is the call's data, copied: the word it returned
  const after = decompile('0x5f5f5f5f5f335af15060205f5f3e5f515f5500');
  assert.match(after.text, /v0, v1 = msg\.sender\.call\(\);\n\s+_var0 = v1;/);
  assert.doesNotMatch(after.text, /invalid\(\)/);
});

test('a loop that grows the stack is bounded by the stack limit, and says the analysis lost track of the stack', () => {
  // JUMPDEST, 17 x PUSH0, JUMP back: 17 items more per round (it once kept 35,000-item stacks, 2.5 GB)
  for (const hex of [`0x5b${'5f'.repeat(16)}5f56`, '0x5b5f3580015f56']) {
    const t = Date.now();
    const r = decompile(hex, { deadline: Date.now() + 20_000 });
    assert.ok(Date.now() - t < 15_000, `took ${Date.now() - t} ms`);
    assert.equal(r.complete, false);
    assert.match(r.reasons?.join('\n') ?? '', /lost track of the stack \(it grew past 1,024 items in a loop at 0x0\)/);
  }
});

test('a deep expression (7,000 nested additions in 21 KB) is printed, cut at a depth it can print, not an internal error', () => {
  const r = decompile(`0x5f35${'5f3501'.repeat(7000)}5f55`, { deadline: Date.now() + 20_000 });
  assert.ok(!r.warnings.some((w) => w.startsWith('internal error')), r.warnings.join('\n'));
  assert.equal(r.complete, false);
  assert.match(r.text, /\/\/ decompilation incomplete: an expression nested more than 512 levels deep was cut short \(printed as \?\)/);
  assert.match(r.text, /_var0 = /, 'the function is there');
  assert.ok(Math.max(...r.text.split('\n').map((l) => l.length)) < 20_000, 'broken into named parts');
  // the same chain behind a branch hides nothing of the rest
  const hidden = decompile(`0x5f3563deadbeef1461000e5733ff5b5f35${'5f3501'.repeat(7000)}5f5500`, { deadline: Date.now() + 20_000 });
  assert.match(hidden.text, /selfdestruct\(msg\.sender\);/);
});

test('the CFG keeps its deadline inside one expensive block; a listing it cut short says so instead of partial targets', () => {
  // PUSH32 ~0; CALLDATALOAD(0) & 0x3ff (1,024 values); 200 x (DUP2 SWAP1 EXP): once 1,024 modpows an instruction
  const exp = `0x7f${'ff'.repeat(32)}5f356103ff16${'81900a'.repeat(200)}5f5260205ff3`;
  let t = Date.now();
  const c = buildCfg(exp, { deadline: Date.now() + 500 });
  assert.ok(Date.now() - t < 1500, `buildCfg took ${Date.now() - t} ms on a 500 ms deadline`);
  assert.equal(c.complete, true, 'EXP over a set is unknown: nothing to resolve there');
  // 6,000 unaligned MLOADs of a word that holds a set of 1,024 values, in one block
  const mload = `0x5f356103ff165f52${'60015150'.repeat(6000)}00`;
  t = Date.now();
  const m = buildCfg(mload, { deadline: Date.now() + 300 });
  assert.ok(Date.now() - t < 1500, `buildCfg took ${Date.now() - t} ms on a 300 ms deadline`);
  assert.equal(m.complete, false);
  assert.equal(m.stats.stoppedBy, 'deadline');
  const text = listing(mload, { deadline: Date.now() + 300 });
  assert.match(text.split('\n')[0], /^; jump targets and unreached code are not shown: the analysis that finds them stopped at its deadline/);
  assert.doesNotMatch(text, / ; ->|~ /, 'no targets and no unreached marks from a cut-short analysis');
});

/* ------------------------------------------------------------------ reporting */

test('functions cut short before they were analyzed claim nothing, and an incomplete result says why', () => {
  const r = real('curve-vyper0215.hex.br');
  assert.equal(r.complete, true);
  assert.equal(r.reasons, undefined);
  const cut = decompile(code('curve-vyper0215.hex.br'), { deadline: Date.now() - 1 });
  assert.equal(cut.complete, false);
  const pub = cut.functions.filter((f) => f.kind === 'public');
  assert.ok(pub.length > 10 && pub.every((f) => f.analyzed === false && !f.payable && !f.view), 'not analyzed: neither payable nor view is claimed');
  for (const f of pub) assert.match(cut.text.split('\n')[f.startLine - 1], /^function \S+ public \/\* not analyzed \*\/ \{/);
  assert.equal(cut.reasons?.[0], 'deadline reached');
  assert.match(cut.reasons?.[1] ?? '', new RegExp(`^${pub.length + cut.functions.filter((f) => f.kind === 'private').length} of \\d+ functions were not analyzed \\(deadline reached\\)$`));
  // a function the analysis lost track of is named in the reasons
  const lost = decompile(asm(`${one('0xa9059cbb')} PUSH0 loop: ${'PUSH0 '.repeat(16)} PUSH2 @loop JUMP`), { names: { functions: { '0xa9059cbb': 'transfer(address,uint256)' } }, deadline: Date.now() + 20_000 });
  assert.equal(lost.complete, false);
  assert.ok(lost.reasons?.some((w) => /^function transfer: the analysis lost track of the stack/.test(w)), JSON.stringify(lost.reasons));
});
