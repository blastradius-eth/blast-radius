/**
 * The decompiler's storage section (decompile/storage.ts) on what the check of the review fixes found:
 *
 *   A1  a whole stored word read back from memory at another offset (Vyper <= 0.3's raw_call concat after a 4-byte
 *       selector, EIP-712's 2-byte prefix) reads as v >> 32 and uint32(v) << 224: those are memory.ts's shifts and
 *       masks, not the program's, and once declared the slot as two packed fields (uint32 + uint224)
 *   A2  Vyper folds base_coins[i - 1] at slot 5 into slot 4 + i: with the bounds check require(i - 1 < 4) just before,
 *       it is element i - 1 of the array at 5, not coins[i + 1] of the array at 3
 *   A3  keccak256(...) + i * 2 + 1 is not an array at slot 1 (the hash is in the index): STORAGE[...], never _array1
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { toEventSelector, toFunctionSelector } from 'viem';

const { decompile } = await import('../src/features/bytecode/decompile/index.ts');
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

/** Vyper 0.3.7's metadata (the decompiler then reads the code as Vyper). */
const VYPER = 'a165767970657283000307000b';
/** A dispatcher with one function at label f. */
const one = (sel: string) => `PUSH0 CALLDATALOAD PUSH1 0xe0 SHR PUSH4 ${sel} EQ PUSH2 @f JUMPI PUSH0 PUSH0 REVERT f:`;
const slots = (r: ReturnType<typeof decompile>) => r.storage.map((v) => `${v.slot} ${v.kind} ${v.type}`);

test('A1: a stored word read back from memory at another offset is not a packed slot (memory.ts shifts it, not the code)', () => {
  // MEM[0x104] = SLOAD(0); SSTORE(1, MLOAD(0x100)); SSTORE(2, MLOAD(0x120)): v >> 32 and uint32(v) << 224
  const r = decompile('0x5f5461010452610100516001556101205160025500');
  assert.deepEqual(slots(r), ['0x0 value uint256', '0x1 value uint256', '0x2 value uint256']);
  assert.match(r.text, /v0 = _var0;\n {4}_var1 = v0 >> 32;\n {4}_var2 = uint32\(v0\) << 224;/);
  // EIP-712's 2-byte prefix: keccak256(0x1901 . DOMAIN_SEPARATOR . hash), and a getter of the separator
  const eip712 = decompile(
    asm(`${one('0x3644e515')} PUSH2 0x1901 PUSH1 0xf0 SHL PUSH1 0x80 MSTORE PUSH1 0x14 SLOAD PUSH1 0x82 MSTORE
      PUSH1 0x04 CALLDATALOAD PUSH1 0xa2 MSTORE PUSH1 0x42 PUSH1 0x80 KECCAK256 PUSH0 SSTORE PUSH1 0x14 SLOAD PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN`) + VYPER,
  );
  assert.ok(!eip712.storage.some((v) => v.kind === 'packed'), slots(eip712).join('; '));
  assert.ok(eip712.storage.some((v) => v.slot === '0x14' && v.kind === 'value' && v.type === 'uint256'), slots(eip712).join('; '));
  // the code's own shifts and masks of a slot still make packed fields (Curve packs two uint128 by hand)
  const own = decompile('0x5f546fffffffffffffffffffffffffffffffff1660015f5460801c60025500');
  assert.deepEqual(slots(own).slice(0, 2), ['0x0 packed uint128', '0x0 packed uint128']);
});

test("A1: the Fee Distributor's recover_balance copies emergency_return after a selector: it stays one word, named by its getter", () => {
  const FIX = new URL('./fixtures/decompile/', import.meta.url);
  const fixtures = JSON.parse(fs.readFileSync(new URL('fixtures.json', FIX), 'utf8'));
  const functions: Record<string, string> = {};
  const events: Record<string, string> = {};
  for (const s of fixtures['vyper027-fee-distributor.hex'].signatures as string[]) {
    if (s.startsWith('event ')) events[toEventSelector(s.slice(6))] = s.slice(6);
    else functions[toFunctionSelector(s)] = s;
  }
  const r = decompile(fs.readFileSync(new URL('vyper027-fee-distributor.hex', FIX), 'utf8').trim(), { names: { functions, events }, deadline: Date.now() + 30_000 });
  assert.deepEqual(
    r.storage.filter((v) => v.slot === '0xe').map((v) => `${v.kind} ${v.type} ${v.name}`),
    ['value uint256 _emergency_return'],
  );
  assert.match(r.text, /^uint256 _emergency_return; \/\/ STORAGE\[0xe\]$/m);
  assert.match(r.text, /function emergency_return\(\) public nonPayable view \{ {2}\/\/ 0x2c3f531e\n {4}return _emergency_return;\n\}/);
  assert.match(r.text, /\n {4}v2 = _emergency_return;\n {4}v3 = v2 >> 32 \| 0xa9059cbb0{56};\n/);
});

test("A2: an index checked as i - 1 < 4 just before is element i - 1 of the array at 5, not the array at 3's i + 1", () => {
  // Zap: if i < 1: coin = coins[i] (slot 3 + i) else: coin = base_coins[i - 1] (slot 5 + (i - 1), folded to 4 + i)
  const zap = decompile(
    asm(`${one('0x1a4d01d2')} PUSH1 0x24 CALLDATALOAD
      PUSH1 0x01 DUP2 SLT PUSH2 @lo JUMPI
      PUSH1 0x01 DUP2 SUB PUSH1 0x04 DUP2 LT PUSH2 @ok2 JUMPI PUSH0 PUSH0 REVERT
      ok2: PUSH1 0x05 ADD SLOAD PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN
      lo: PUSH1 0x02 DUP2 LT PUSH2 @ok1 JUMPI PUSH0 PUSH0 REVERT
      ok1: PUSH1 0x03 ADD SLOAD PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN`) + VYPER,
  );
  assert.match(zap.text, /require\(varg1 < 2\);\n {8}return _array3\[varg1\];/);
  assert.match(zap.text, /v0 = varg1 - 1;\n {4}require\(v0 < 4\);\n {4}return _array5\[v0\];/);
  assert.doesNotMatch(zap.text, /_array3\[varg1 \+ 1\]|_array4/);
  assert.deepEqual(slots(zap), ['0x3 array uint256[1+]', '0x5 array uint256[1+]']);
});

test('A3: keccak256(...) + i * 2 + 1 (TieredDrop) is not element i * 2 + keccak256(...) of an array at slot 1', () => {
  const r = decompile(asm(`${one('0x12345678')} PUSH1 0x24 CALLDATALOAD PUSH0 MSTORE PUSH1 0x20 PUSH0 KECCAK256 PUSH1 0x02 PUSH1 0x04 CALLDATALOAD MUL ADD PUSH1 0x01 ADD SLOAD PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN`));
  assert.doesNotMatch(r.text, /_array1|uint256\[1\+\]/);
  assert.match(r.text, /return STORAGE\[varg0 \* 2 \+ keccak256\(varg1\) \+ 0x1\];/);
  assert.deepEqual(r.storage, []);
});
