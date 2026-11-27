/**
 * bytecode feature, disassembly (src/features/bytecode/disasm.ts): the TypeScript port of wjmelements/evm's
 * disassembler checked against what the C tool printed (test/fixtures/evm-disasm/, made by building `make bin/evm`
 * and running `evm -d` on every disassembly input of its tst/ folder, hand-made edge cases and real runtime codes),
 * the instruction list, and the listing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

const { evmAsm, disassemble2, listing, decodeRange, validJumpdests, pushValue, mnemonic, POPS, PUSHES, DEFINED, EVMD_OPS } = await import('../src/features/bytecode/disasm.ts');
const { buildCfg } = await import('../src/features/bytecode/cfg.ts');
const { parseMetadata } = await import('../src/features/bytecode/metadata.ts');
const { hexToBytes } = await import('../src/features/bytecode/evm.ts');

type Vec = { name: string; input: string; expected?: string; expectedSha256?: string; expectedLines?: number; rawExact: boolean; codeHash?: string };
const fixture = (f: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/evm-disasm/${f}`, import.meta.url), 'utf8'));
const vectors = (f: string): Vec[] => fixture(f).vectors;
const sha256 = (s: string) => createHash('sha256').update(s, 'latin1').digest('hex');

function check(v: Vec) {
  const out = evmAsm(v.input);
  if (v.expected !== undefined) assert.equal(out, v.expected, v.name);
  else {
    assert.equal(sha256(out), v.expectedSha256, v.name);
    assert.equal(out.split('\n').length - 1, v.expectedLines, v.name);
  }
}

/* ------------------------------------------------------------------ evm -d, byte for byte */

test('evmAsm: the README examples of wjmelements/evm', () => {
  assert.equal(evmAsm('33ff'), 'SELFDESTRUCT(CALLER)\n');
  assert.equal(evmAsm('383d3d39383df3'), 'CODECOPY(RETURNDATASIZE,RETURNDATASIZE,CODESIZE)\nRETURN(RETURNDATASIZE,CODESIZE)\n');
  // add.evm assembles to this; the disassembler prints PUSH1 0x20 as 32 (decimal: no leading zero byte)
  assert.equal(evmAsm('6020353d35013d5260203df3'), 'MSTORE(RETURNDATASIZE,ADD(CALLDATALOAD(RETURNDATASIZE),CALLDATALOAD(32)))\nRETURN(RETURNDATASIZE,32)\n');
  assert.equal(evmAsm(Uint8Array.from([0x33, 0xff])), 'SELFDESTRUCT(CALLER)\n');
  assert.equal(evmAsm(''), '');
  assert.equal(evmAsm(new Uint8Array(0)), '');
});

test("evmAsm: the tool's opcode tables are include/ops.h's (dumped from the compiled C)", () => {
  const ops = fixture('ops.json');
  assert.deepEqual([...EVMD_OPS.names], ops.opString);
  assert.deepEqual([...EVMD_OPS.argCount], ops.argCount);
  assert.deepEqual([...EVMD_OPS.retCount], ops.retCount);
  // the tool's own names: SHA3, CLZ, ASSERT_0xNN for bytes it does not define
  assert.equal(EVMD_OPS.names[0x20], 'SHA3');
  assert.equal(EVMD_OPS.names[0x1e], 'CLZ');
  assert.equal(EVMD_OPS.names[0x0c], 'ASSERT_0x0c');
  assert.equal(EVMD_OPS.argCount[0xa5], 7);
  assert.equal(EVMD_OPS.retCount[0x90], 0); // SWAP1 flushes
});

test("evmAsm: every disassembly input of the tool's tst/ folder (tst/disassemble.c, tst/out, tst/*.json)", () => {
  const vs = vectors('tst-vectors.json');
  assert.ok(vs.length >= 140, `${vs.length} vectors`);
  // tst/disassemble.c's own expectations are among them
  const unit = vs.filter((v) => v.name.startsWith('tst/disassemble.c#'));
  assert.equal(unit.length, 25);
  assert.equal(unit.find((v) => v.input === '6201')!.expected, '65536\n');
  assert.equal(unit.find((v) => v.input === '0x61\n0xff\n0x00')!.expected, '65280\n');
  for (const v of vs) check(v);
});

test('evmAsm: hand-made edge cases (every opcode, PUSH cut off at the end, odd digits, whitespace, 0x, NUL)', () => {
  const vs = vectors('edge-vectors.json');
  assert.ok(vs.length >= 700, `${vs.length} vectors`);
  for (const v of vs) check(v);
});

test('evmAsm: real runtime codes of every compiler version, dispatcher and proxy kind (string and bytes alike)', () => {
  const vs = vectors('real.json');
  assert.ok(vs.length >= 50, `${vs.length} vectors`);
  for (const v of vs) {
    check(v);
    assert.equal(evmAsm(hexToBytes(v.input)), evmAsm(v.input), `${v.name}: Uint8Array input`);
  }
  const names = vs.map((v) => v.name).join('\n');
  for (const want of ['eip1167', 'vyper-dense', 'vyper-sparse', 'vyper 0.1.0', 'vyper 0.2.', 'vyper 0.3.10', 'vyper 0.4.', 'blueprint', 'solc 0.5', 'solc 0.8']) assert.match(names, new RegExp(want.replace('.', '\\.')));
});

test('evmAsm: the 24 KB contract, byte for byte and fast', () => {
  const [v] = vectors('large.json');
  const bytes = hexToBytes(v.input);
  assert.ok(bytes.length >= 24000);
  check(v);
  const t = performance.now();
  for (let i = 0; i < 3; i++) evmAsm(bytes);
  const ms = (performance.now() - t) / 3;
  assert.ok(ms < 200, `evmAsm took ${ms.toFixed(1)} ms`);
});

test('evmAsm: how it reads a string, like the tool reads its input', () => {
  // non-hex characters and 0x prefixes are skipped between instructions and inside PUSH data
  assert.equal(evmAsm('0x61 00 01'), '0x0001\n');
  assert.equal(evmAsm('  0x6001 0x6002\n01'), 'ADD(2,1)\n');
  // upper-case PUSH data is copied as written
  assert.equal(evmAsm('63ABCDEF01'), '0xABCDEF01\n');
  // reading stops at a NUL
  assert.equal(evmAsm('6001\u00006002'), '1\n');
  // an odd last digit pairs with the terminator (value 0xff): "6" is (6 * 16 + 0xff) & 0xff = 0x5f, PUSH0
  assert.equal(evmAsm('6'), 'PUSH0\n');
  assert.equal(evmAsm('600'), '0\n'); // PUSH1 with half a byte, whose first byte reads as nonzero: decimal
  // too few pending statements: the opcode takes none
  assert.equal(evmAsm('01'), 'ADD\n');
  assert.equal(evmAsm('600101'), '1\nADD\n');
});

test('evmAsm: a PUSH cut off by the end of the code is zero-padded, decimal only for PUSH1-3 with a nonzero first byte', () => {
  assert.equal(evmAsm('60'), '0x00\n');
  assert.equal(evmAsm('6201'), '65536\n');
  assert.equal(evmAsm('6301'), '0x01000000\n');
  assert.equal(evmAsm('7f'), `0x${'00'.repeat(32)}\n`);
  assert.equal(evmAsm(Uint8Array.from([0x61, 0xab])), '43776\n'); // 0xab00
});

test('evmAsm: deliberate differences from the C tool (c-bugs.json)', () => {
  const bugs = fixture('c-bugs.json');
  // 1. a bare hex constant whose buffer is full (PUSH7/15/23/31) has no NUL in the tool, which then prints heap
  //    bytes after it; the port prints the constant alone, as the tool does when the next heap byte is zero
  for (const c of bugs.heapBytesAfterFullBuffers.cases) {
    assert.equal(evmAsm(c.input), c.port);
    assert.equal(c.port, c.patchedTool);
    for (const raw of c.rawSamples as string[]) {
      const text = Buffer.from(raw, 'hex').toString('latin1');
      const constant = c.port.split('\n')[0];
      assert.ok(text.startsWith(constant), 'the tool prints the constant first');
    }
  }
  // 2. a JUMPDEST at pc >= 1,000,000: the tool's 8-byte label buffer drops the colon; the port prints the label
  const lb = bugs.labelBuffer;
  const input = '00'.repeat(lb.input.zeros) + lb.input.then;
  const last = evmAsm(input).split('\n').slice(-2)[0];
  assert.equal(last, '1000000:');
  assert.equal(last, lb.portLastLine);
  assert.equal(lb.rawLastLine, '1000000');
  assert.equal(evmAsm('00'.repeat(999_999) + '5b').split('\n').slice(-2)[0], '999999:'); // 6 digits fit
});

test('evmAsm: deep nesting and long inputs stay linear', () => {
  // 20,000 nested ISZEROs: one statement of 140,000 characters
  const deep = evmAsm('33' + '15'.repeat(20_000));
  assert.equal(deep.length, 'ISZERO('.length * 20_000 + 'CALLER'.length + 20_000 + 1);
  const t = performance.now();
  evmAsm('6001'.repeat(12_000)); // 12,000 pending statements, printed once at the end
  assert.ok(performance.now() - t < 500);
});

/* ------------------------------------------------------------------ instructions */

test('disassemble2: instructions of the program proper and where the metadata starts', () => {
  const v = vectors('real.json').find((x) => x.name.startsWith('solc 0.8.18'))!;
  const b = hexToBytes(v.input);
  const { instrs, metadataStart } = disassemble2(v.input);
  assert.equal(metadataStart, parseMetadata(b)!.offset);
  assert.ok(metadataStart! < b.length);
  assert.equal(instrs[0].pc, 0);
  for (let i = 1; i < instrs.length; i++) assert.equal(instrs[i].pc, instrs[i - 1].pc + instrs[i - 1].size);
  const last = instrs[instrs.length - 1];
  assert.ok(last.pc < metadataStart!);
  assert.equal(last.name, 'INVALID'); // solc ends the program with 0xfe before the CBOR map
  // the same through bytes
  assert.deepEqual(disassemble2(b), { instrs, metadataStart });
  // no metadata: everything (an EIP-1167 clone)
  const clone = disassemble2('0x363d3d373d3d3d363d73bebebebebebebebebebebebebebebebebebebebe5af43d82803e903d91602b57fd5bf3');
  assert.equal(clone.metadataStart, null);
  assert.equal(clone.instrs.length, 24);
  assert.deepEqual(clone.instrs[9], { pc: 9, op: 0x73, name: 'PUSH20', size: 21, push: 'be'.repeat(20) });
});

test('disassemble2: PUSH data, PUSH0, a PUSH cut off by the end, undefined opcodes, CLZ', () => {
  const { instrs } = disassemble2('0x5f61abcd1e0c62ff');
  assert.deepEqual(instrs, [
    { pc: 0, op: 0x5f, name: 'PUSH0', size: 1 },
    { pc: 1, op: 0x61, name: 'PUSH2', size: 3, push: 'abcd' },
    { pc: 4, op: 0x1e, name: 'CLZ', size: 1 },
    { pc: 5, op: 0x0c, name: 'INVALID_0c', size: 1 },
    { pc: 6, op: 0x62, name: 'PUSH3', size: 4, push: 'ff0000', truncated: true },
  ]);
  assert.equal(pushValue(instrs[0]), 0n);
  assert.equal(pushValue(instrs[1]), 0xabcdn);
  assert.equal(pushValue(instrs[4]), 0xff0000n);
  assert.equal(pushValue(instrs[2]), null);
  assert.equal(mnemonic(0x20), 'KECCAK256');
  assert.deepEqual(disassemble2('not hex'), { instrs: [], metadataStart: null });
  // decodeRange reads a PUSH past `end`, as the EVM does
  assert.deepEqual(decodeRange(hexToBytes('0x0061abcd'), 0, 2).map((i) => i.push ?? i.name), ['STOP', 'abcd']);
});

test('validJumpdests: 0x5b bytes that are opcodes, not PUSH data', () => {
  assert.deepEqual([...validJumpdests(hexToBytes('0x5b605b5b615b5b5b'))], [0, 3, 7]);
});

test('stack effects: the EVM opcodes', () => {
  assert.deepEqual([POPS[0x01], PUSHES[0x01]], [2, 1]);
  assert.deepEqual([POPS[0x80], PUSHES[0x80]], [1, 2]); // DUP1
  assert.deepEqual([POPS[0x8f], PUSHES[0x8f]], [16, 17]); // DUP16
  assert.deepEqual([POPS[0x9f], PUSHES[0x9f]], [17, 17]); // SWAP16
  assert.deepEqual([POPS[0xa4], PUSHES[0xa4]], [6, 0]); // LOG4
  assert.deepEqual([POPS[0xf1], PUSHES[0xf1]], [7, 1]); // CALL
  assert.deepEqual([POPS[0xfa], PUSHES[0xfa]], [6, 1]); // STATICCALL
  assert.deepEqual([POPS[0x49], PUSHES[0x49]], [1, 1]); // BLOBHASH (the tool's argCount says 0)
  assert.deepEqual([POPS[0x1e], PUSHES[0x1e]], [1, 1]); // CLZ
  assert.equal(DEFINED.reduce((n, d) => n + d, 0), 150); // Prague's 149 opcodes and Osaka's CLZ
  assert.equal(DEFINED[0x0c], 0);
});

/* ------------------------------------------------------------------ the listing */

test('listing: pcs, push data, labels, jump targets, unreached code', () => {
  // PUSH1 4 JUMP | INVALID | JUMPDEST CALLVALUE PUSH1 0x0a JUMPI STOP | JUMPDEST STOP
  const code = '0x600456fe5b34600a57005b00';
  const jump = (line: string, to: string) => `${line.padEnd(40)} ; -> ${to}`;
  assert.equal(
    listing(code),
    [
      '0000  PUSH1 0x04',
      jump('0002  JUMP', 'loc_0004'),
      '0003~ INVALID',
      'loc_0004:',
      '0004  JUMPDEST',
      '0005  CALLVALUE',
      '0006  PUSH1 0x0a',
      jump('0008  JUMPI', 'loc_000a'),
      '0009  STOP',
      'loc_000a:',
      '000a  JUMPDEST',
      '000b  STOP',
    ].join('\n'),
  );
  // names for labels, and no CFG (no targets, no unreached marks)
  const named = listing(code, { labels: new Map([[4, 'start'], [10, 'paid']]), cfg: null });
  assert.match(named, /^start:$/m);
  assert.match(named, /^paid:$/m);
  assert.doesNotMatch(named, /;/);
  assert.doesNotMatch(named, /~/);
  // targets name the labels given
  assert.match(listing(code, { labels: new Map([[4, 'start']]) }), /; -> start$/m);
});

test('listing: compiler metadata and data after the program, unresolved and invalid jump targets, a cut-off PUSH', () => {
  const v = vectors('real.json').find((x) => x.name.startsWith('solc 0.8.18'))!;
  const b = hexToBytes(v.input);
  const meta = parseMetadata(b)!;
  const text = listing(b);
  assert.match(text, new RegExp(`^; compiler metadata \\(solc 0\\.8\\.18, ipfs\\): ${b.length - meta.offset} bytes at 0x${meta.offset.toString(16)}$`, 'm'));
  const data = text.split('\n').filter((l) => l.includes('.data'));
  assert.equal(data.map((l) => l.split('0x')[1]).join(''), Buffer.from(b.subarray(meta.offset)).toString('hex'));
  // Vyper 0.3.4-0.3.9: the metadata map, then the immutables appended after it
  const vy = vectors('real.json').find((x) => / vyper 0\.3\.[4-9] \(metadata\)/.test(` ${x.name}`) || /^vyper 0\.3\.[4-9] /.test(x.name))!;
  const vb = hexToBytes(vy.input);
  const vm = parseMetadata(vb)!;
  const vtext = listing(vb);
  assert.match(vtext, new RegExp(`^; compiler metadata \\(vyper ${vm.version!.replace(/\./g, '\\.')}\\): ${vm.length} bytes at 0x${vm.offset.toString(16)}$`, 'm'));
  if (vm.offset + vm.length < vb.length) assert.match(vtext, new RegExp(`^; data after the metadata: ${vb.length - vm.offset - vm.length} bytes`, 'm'));
  // a jump to a byte that is not a JUMPDEST, one whose destination is unknown, and the code ending inside a PUSH:
  // PUSH0 CALLDATALOAD PUSH1 8 JUMPI | PUSH1 0x0b JUMP | JUMPDEST PUSH0 CALLDATALOAD JUMP | PUSH1 0x5b | PUSH2 (cut off)
  const odd = listing('0x5f35600857600b565b5f3556605b61').split('\n');
  assert.ok(odd.includes(`${'0007  JUMP'.padEnd(40)} ; -> 0xb (not a JUMPDEST)`), odd.join('\n'));
  assert.ok(odd.includes(`${'000b  JUMP'.padEnd(40)} ; -> ?`));
  assert.ok(odd.includes('000e  PUSH2 0x0000 (cut off by the end of the code)'));
  assert.ok(!odd.some((l) => l.includes('~')), 'nothing is marked unreached while a jump is unresolved');
});

test('listing: a CFG built once can be passed in', () => {
  const [v] = vectors('large.json');
  const b = hexToBytes(v.input);
  const cfg = buildCfg(b);
  const text = listing(b, { cfg });
  // every jump the CFG reached is resolved (a few JUMPIs never jump: their condition is a known nonzero value)
  const jumps = text.split('\n').filter((l) => /^[0-9a-f]{4} {2}JUMPI?\b/.test(l));
  assert.ok(jumps.length > 500);
  assert.ok(jumps.every((l) => l.includes('; -> loc_') || l.endsWith('; never taken')), 'every reached jump of the 24 KB contract resolved');
  assert.ok(jumps.filter((l) => l.endsWith('; never taken')).length <= 4);
  assert.ok(text.split('\n').some((l) => /^[0-9a-f]{4}~ JUMP/.test(l)), 'dead code is marked');
});
