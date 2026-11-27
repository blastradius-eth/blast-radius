/**
 * Disassembly for people and for the decompiler:
 *
 *   disassemble2  the instruction list (pc, opcode, mnemonic, size, push data) of the program proper, and where the
 *                 compiler metadata starts. cfg.ts and the decompiler build on it.
 *   evmAsm        a faithful port of the disassembler of wjmelements/evm (`evm -d`, public domain): "function syntax"
 *                 assembly that its assembler accepts again, e.g. 33ff -> SELFDESTRUCT(CALLER). Checked byte for byte
 *                 against the C tool (test/bytecode-disasm.test.ts, fixtures in test/fixtures/evm-disasm/). The app
 *                 runs the C tool itself for the evm view where it is built (evm-native.ts, a fenced child process),
 *                 and this port everywhere else; the C code is never linked in.
 *   listing       a classic listing: pc in hex, mnemonic, push data, a label on every JUMPDEST, the targets of each
 *                 JUMP/JUMPI as the CFG resolved them, unreached code marked, and the metadata tail shown as data.
 *
 * Everything here is synchronous and safe on hostile input (truncated PUSHes, undefined opcodes, data that only looks
 * like code); nothing throws on a string that is not hex.
 */
import { hexToBytes, opName } from './evm.ts';
import { parseMetadata } from './metadata.ts';
import { buildCfg, type Cfg } from './cfg.ts';

/* ------------------------------------------------------------------ the EVM's opcodes */

/**
 * One instruction. `push` is the immediate of PUSH1..PUSH32 as hex without 0x, zero-padded to its full width the way
 * the EVM reads a PUSH cut off by the end of the code (PUSH0 has no `push`: its value is 0). `size` is 1 + the push
 * width even then (pc + size is the next instruction), and `truncated` marks that case.
 */
export type Instr = { pc: number; op: number; name: string; size: number; push?: string; truncated?: true };

/** Mnemonic for every opcode: evm.ts's names (KECCAK256, INVALID_xx for undefined bytes), plus CLZ (0x1e, Osaka). */
export const mnemonic = (op: number): string => (op === 0x1e ? 'CLZ' : opName(op));

/**
 * Stack inputs and outputs of every opcode as the EVM executes it (Prague + Osaka's CLZ). Undefined opcodes and
 * INVALID halt, and have 0/0 here.
 */
export const POPS = new Uint8Array(256);
export const PUSHES = new Uint8Array(256);
/** Opcodes the EVM defines (0xfe INVALID included, which is defined to halt). */
export const DEFINED = new Uint8Array(256);
{
  const def = (op: number, pops: number, pushes: number) => {
    POPS[op] = pops;
    PUSHES[op] = pushes;
    DEFINED[op] = 1;
  };
  def(0x00, 0, 0);
  for (let op = 0x01; op <= 0x07; op++) def(op, 2, 1);
  def(0x08, 3, 1); // ADDMOD
  def(0x09, 3, 1); // MULMOD
  def(0x0a, 2, 1); // EXP
  def(0x0b, 2, 1); // SIGNEXTEND
  for (let op = 0x10; op <= 0x14; op++) def(op, 2, 1);
  def(0x15, 1, 1); // ISZERO
  for (let op = 0x16; op <= 0x18; op++) def(op, 2, 1);
  def(0x19, 1, 1); // NOT
  for (let op = 0x1a; op <= 0x1d; op++) def(op, 2, 1);
  def(0x1e, 1, 1); // CLZ
  def(0x20, 2, 1); // KECCAK256
  const zeroIn = [0x30, 0x32, 0x33, 0x34, 0x36, 0x38, 0x3a, 0x3d, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x4a, 0x58, 0x59, 0x5a, 0x5f];
  for (const op of zeroIn) def(op, 0, 1);
  for (const op of [0x31, 0x35, 0x3b, 0x3f, 0x40, 0x49, 0x51, 0x54, 0x5c]) def(op, 1, 1);
  def(0x37, 3, 0); // CALLDATACOPY
  def(0x39, 3, 0); // CODECOPY
  def(0x3c, 4, 0); // EXTCODECOPY
  def(0x3e, 3, 0); // RETURNDATACOPY
  def(0x50, 1, 0); // POP
  def(0x52, 2, 0); // MSTORE
  def(0x53, 2, 0); // MSTORE8
  def(0x55, 2, 0); // SSTORE
  def(0x56, 1, 0); // JUMP
  def(0x57, 2, 0); // JUMPI
  def(0x5b, 0, 0); // JUMPDEST
  def(0x5d, 2, 0); // TSTORE
  def(0x5e, 3, 0); // MCOPY
  for (let op = 0x60; op <= 0x7f; op++) def(op, 0, 1);
  for (let n = 1; n <= 16; n++) {
    def(0x7f + n, n, n + 1); // DUPn
    def(0x8f + n, n + 1, n + 1); // SWAPn
  }
  for (let n = 0; n <= 4; n++) def(0xa0 + n, n + 2, 0); // LOGn
  def(0xf0, 3, 1); // CREATE
  def(0xf1, 7, 1); // CALL
  def(0xf2, 7, 1); // CALLCODE
  def(0xf3, 2, 0); // RETURN
  def(0xf4, 6, 1); // DELEGATECALL
  def(0xf5, 4, 1); // CREATE2
  def(0xfa, 6, 1); // STATICCALL
  def(0xfd, 2, 0); // REVERT
  def(0xfe, 0, 0); // INVALID
  def(0xff, 1, 0); // SELFDESTRUCT
}

/** Bytes of immediate data after the opcode (PUSH1..PUSH32; 0 for everything else, PUSH0 included). */
const immediate = (op: number): number => (op >= 0x60 && op <= 0x7f ? op - 0x5f : 0);

/** The value of a PUSH as a bigint (PUSH0 is 0n), or null for any other instruction. */
export function pushValue(i: Instr): bigint | null {
  if (i.op === 0x5f) return 0n;
  return i.push !== undefined ? BigInt(`0x${i.push}`) : null;
}

const toBytes = (code: string | Uint8Array): Uint8Array => (typeof code === 'string' ? hexToBytes(code) : code);
const hex = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');

/**
 * Every instruction that starts in [from, end), decoded the way the EVM does: a PUSH may read past `end` (into the
 * metadata, say), and one cut off by the end of the code reads zeros.
 */
export function decodeRange(code: Uint8Array, from = 0, end = code.length): Instr[] {
  const out: Instr[] = [];
  const stop = Math.min(end, code.length);
  for (let pc = Math.max(0, from); pc < stop; ) {
    const op = code[pc];
    const k = immediate(op);
    const ins: Instr = { pc, op, name: mnemonic(op), size: 1 + k };
    if (k) {
      const have = Math.max(0, Math.min(k, code.length - pc - 1));
      ins.push = hex(code.subarray(pc + 1, pc + 1 + have)) + '00'.repeat(k - have);
      if (have < k) ins.truncated = true;
    }
    out.push(ins);
    pc += 1 + k;
  }
  return out;
}

/** JUMPDESTs the EVM accepts as jump destinations: 0x5b bytes that are opcodes (not PUSH data), over the whole code. */
export function validJumpdests(code: Uint8Array): Set<number> {
  const out = new Set<number>();
  for (let pc = 0; pc < code.length; pc += 1 + immediate(code[pc])) if (code[pc] === 0x5b) out.add(pc);
  return out;
}

/**
 * The instructions of the program proper (everything that starts before the compiler metadata, or the whole code when
 * there is none) and where the metadata starts (metadata.ts: Solidity's CBOR trailer, Vyper 0.3.4-0.3.9's map).
 */
export function disassemble2(code: string | Uint8Array): { instrs: Instr[]; metadataStart: number | null } {
  const b = toBytes(code);
  const meta = parseMetadata(b);
  const metadataStart = meta ? meta.offset : null;
  return { instrs: decodeRange(b, 0, metadataStart ?? b.length), metadataStart };
}

/* ------------------------------------------------------------------ wjmelements/evm `evm -d` */

/*
 * include/ops.h of wjmelements/evm (commit 4c832fe, 2026-10-30): the tool's names (SHA3 for 0x20, ASSERT_0xNN for
 * bytes it does not define, CLZ for 0x1e) and the argCount/retCount it nests with. They are the tool's, not the EVM's:
 * DUPn and SWAPn take no arguments, SWAPn returns nothing (so it flushes), BLOBHASH takes none, and the undefined
 * 0xa5-0xef take 7. A row is 16 opcodes, one digit each.
 */
const EVMD_NAMED: Record<number, string> = {
  0x00: 'STOP', 0x01: 'ADD', 0x02: 'MUL', 0x03: 'SUB', 0x04: 'DIV', 0x05: 'SDIV', 0x06: 'MOD', 0x07: 'SMOD', 0x08: 'ADDMOD', 0x09: 'MULMOD', 0x0a: 'EXP', 0x0b: 'SIGNEXTEND',
  0x10: 'LT', 0x11: 'GT', 0x12: 'SLT', 0x13: 'SGT', 0x14: 'EQ', 0x15: 'ISZERO', 0x16: 'AND', 0x17: 'OR', 0x18: 'XOR', 0x19: 'NOT', 0x1a: 'BYTE', 0x1b: 'SHL', 0x1c: 'SHR', 0x1d: 'SAR', 0x1e: 'CLZ',
  0x20: 'SHA3',
  0x30: 'ADDRESS', 0x31: 'BALANCE', 0x32: 'ORIGIN', 0x33: 'CALLER', 0x34: 'CALLVALUE', 0x35: 'CALLDATALOAD', 0x36: 'CALLDATASIZE', 0x37: 'CALLDATACOPY', 0x38: 'CODESIZE', 0x39: 'CODECOPY',
  0x3a: 'GASPRICE', 0x3b: 'EXTCODESIZE', 0x3c: 'EXTCODECOPY', 0x3d: 'RETURNDATASIZE', 0x3e: 'RETURNDATACOPY', 0x3f: 'EXTCODEHASH',
  0x40: 'BLOCKHASH', 0x41: 'COINBASE', 0x42: 'TIMESTAMP', 0x43: 'NUMBER', 0x44: 'PREVRANDAO', 0x45: 'GASLIMIT', 0x46: 'CHAINID', 0x47: 'SELFBALANCE', 0x48: 'BASEFEE', 0x49: 'BLOBHASH', 0x4a: 'BLOBBASEFEE',
  0x50: 'POP', 0x51: 'MLOAD', 0x52: 'MSTORE', 0x53: 'MSTORE8', 0x54: 'SLOAD', 0x55: 'SSTORE', 0x56: 'JUMP', 0x57: 'JUMPI', 0x58: 'PC', 0x59: 'MSIZE', 0x5a: 'GAS', 0x5b: 'JUMPDEST',
  0x5c: 'TLOAD', 0x5d: 'TSTORE', 0x5e: 'MCOPY', 0x5f: 'PUSH0',
  0xf0: 'CREATE', 0xf1: 'CALL', 0xf2: 'CALLCODE', 0xf3: 'RETURN', 0xf4: 'DELEGATECALL', 0xf5: 'CREATE2', 0xfa: 'STATICCALL', 0xfd: 'REVERT', 0xfe: 'INVALID', 0xff: 'SELFDESTRUCT',
};
const EVMD_ARGC_ROWS = [
  '0222222233222222', // 0x00
  '2222212221222212', // 0x10
  '2222222222222222', // 0x20
  '0100010303014031', // 0x30
  '1000000000000000', // 0x40
  '1122121200001230', // 0x50
  '0000000000000000', // 0x60
  '0000000000000000', // 0x70
  '0000000000000000', // 0x80
  '0000000000000000', // 0x90
  '2345677777777777', // 0xa0
  '7777777777777777', // 0xb0
  '7777777777777777', // 0xc0
  '7777777777777777', // 0xd0
  '7777777777777777', // 0xe0
  '3772644866666201', // 0xf0
];
const EVMD_RETC_ROWS = [
  '0111111111111111', // 0x00
  '1111111111111111', // 0x10
  '1111111111111111', // 0x20
  '1111111010110101', // 0x30
  '1111111111111111', // 0x40
  '0100100011101001', // 0x50
  '1111111111111111', // 0x60
  '1111111111111111', // 0x70
  '1111111111111111', // 0x80
  '0000000000000000', // 0x90
  '0000000000000000', // 0xa0
  '0000000000000000', // 0xb0
  '0000000000000000', // 0xc0
  '0000000000000000', // 0xd0
  '0000000000000000', // 0xe0
  '1110111111111000', // 0xf0
];
const digits = (rows: string[]) => Uint8Array.from(rows.join(''), (c) => c.charCodeAt(0) - 48);
/** The tool's opString, argCount and retCount (exported for the fixture check in the tests). */
export const EVMD_OPS: { names: readonly string[]; argCount: Uint8Array; retCount: Uint8Array } = {
  names: Array.from({ length: 256 }, (_, op) => {
    if (EVMD_NAMED[op]) return EVMD_NAMED[op];
    if (op >= 0x60 && op <= 0x7f) return `PUSH${op - 0x5f}`;
    if (op >= 0x80 && op <= 0x8f) return `DUP${op - 0x7f}`;
    if (op >= 0x90 && op <= 0x9f) return `SWAP${op - 0x8f}`;
    if (op >= 0xa0 && op <= 0xa4) return `LOG${op - 0xa0}`;
    return `ASSERT_0x${op.toString(16).padStart(2, '0')}`;
  }),
  argCount: digits(EVMD_ARGC_ROWS),
  retCount: digits(EVMD_RETC_ROWS),
};

/** hexString8ToUint8: a hex digit's value; anything else is 0xff (the C tool also warns on stderr). */
const NIBBLE = new Uint8Array(256).fill(0xff);
for (let i = 0; i < 10; i++) NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) {
  NIBBLE[97 + i] = 10 + i;
  NIBBLE[65 + i] = 10 + i;
}
const isHexChar = (c: number) => NIBBLE[c] !== 0xff;

/**
 * Exactly what `evm -d` (wjmelements/evm, src/disassemble.c) prints for this input, with the deliberate differences
 * below. A string is read the way the tool reads its input: any non-hex character and every "0x" are skipped, between
 * instructions and between the digits of PUSH data alike (not between an opcode's two digits), and reading stops at a
 * NUL. A Uint8Array is the code itself (the same as its lowercase hex).
 *
 * The algorithm: each opcode takes argCount[op] earlier statements as arguments (the most recent first) when that many
 * are pending, else none, and becomes a statement itself; an opcode whose retCount is not 1 prints every pending
 * statement, one per line. PUSH1-3 with a nonzero first byte print in decimal, every other PUSH as 0x-hex of its full
 * width (zero-padded when the code ends inside it); a JUMPDEST prints as "<pc>:".
 *
 * Deliberate differences, where the C tool's output is not sane (tested):
 *  - a JUMPDEST at pc >= 1,000,000 prints as "1000000:"; the tool's 8-byte label buffer cuts it to its first 7
 *    characters ("1000000", no colon). Deployed code is never that long.
 *  - a hex PUSH constant (2 * width + 2 characters) and a statement whose length lands exactly on its buffer size
 *    (15, 30, 60, ... characters) have no NUL terminator in the tool, which can print bytes of the heap after them;
 *    this port prints the statement alone.
 * An odd number of digits is read as the tool reads it from stdin: the lone last digit pairs with the terminator,
 * whose value is 0xff, so "6" is the opcode (6 * 16 + 0xff) & 0xff = 0x5f.
 */
export function evmAsm(code: string | Uint8Array): string {
  const text = typeof code === 'string' ? Buffer.from(code, 'utf8') : Buffer.from(hex(code), 'latin1');
  const nul = text.indexOf(0);
  const len = nul >= 0 ? nul : text.length;
  // Past the end the tool reads its buffer's zero bytes (stdin is read into a calloc'd buffer with at least 2 to spare).
  const ch = (i: number): number => (i < len ? text[i] : 0);
  const byteAt = (i: number): number => (NIBBLE[ch(i)] * 16 + NIBBLE[ch(i + 1)]) & 0xff; // hexString16ToUint8
  const { names, argCount, retCount } = EVMD_OPS;

  let it = 0;
  let pc = 0;
  let pending: string[] = [];
  const lines: string[] = [];
  const flush = () => {
    for (const s of pending) lines.push(s);
    pending = [];
  };
  // disassembleWaste: skip non-hex characters, then a "0x" (and whatever follows it), repeatedly.
  const waste = () => {
    for (;;) {
      while (ch(it) && !isHexChar(ch(it))) it++;
      if (ch(it) === 0x30 && ch(it + 1) === 0x78) {
        it += 2;
        continue;
      }
      return;
    }
  };
  const pushConstant = (op: number) => {
    let n = op - 0x5f;
    waste();
    if (n <= 3 && ch(it) && byteAt(it)) {
      // decimal: a leading zero byte would be lost, so only without one
      let v = 0;
      while (n--) {
        for (let half = 0; half < 2; half++) {
          v *= 16;
          if (ch(it)) v += NIBBLE[ch(it++)];
          waste();
        }
        pc++;
      }
      pending.push(String(v));
    } else {
      let s = '0x';
      while (n--) {
        for (let half = 0; half < 2; half++) {
          s += ch(it) ? String.fromCharCode(ch(it++)) : '0';
          waste();
        }
        pc++;
      }
      pending.push(s);
    }
  };

  for (;;) {
    waste(); // disassembleValid
    if (!ch(it)) break;
    const op = byteAt(it);
    it += 2;
    if (op >= 0x60 && op <= 0x7f) {
      pc++;
      pushConstant(op);
      continue;
    }
    let s = op === 0x5b ? `${pc}:` : names[op];
    const argc = argCount[op];
    if (argc && argc <= pending.length) {
      s += '(';
      for (let k = 0; k < argc; k++) s += (k ? ',' : '') + pending.pop();
      s += ')';
    }
    pending.push(s);
    if (retCount[op] !== 1) flush();
    pc++;
  }
  flush(); // disassembleFinalize
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/* ------------------------------------------------------------------ the listing */

export type ListingOpts = {
  /** Names for JUMPDESTs (say, the decompiler's function names); others are loc_<pc>. */
  labels?: Map<number, string>;
  /** A CFG already built for this code (else one is built, within maxSteps); null shows no jump targets. */
  cfg?: Cfg | null;
  maxSteps?: number;
  deadline?: number;
};

/**
 * Jump targets a listing spells out in all. Past it, a jump with more than LIST_FEW targets says how many instead:
 * crafted code can give a thousand jumps a thousand targets each (setJumps: 21 MB of labels, more text than the code
 * view takes from a run). Real codes stay far below it: at most 1,541 in all and 180 for one jump, on 5,920 stored codes.
 */
const LIST_TARGETS = 20_000;
const LIST_FEW = 16;

/**
 * One line per instruction:   <pc hex>  <mnemonic> [0x<push data>]   [; -> <targets>]
 * with "<label>:" on its own line before every JUMPDEST, "~" after the pc of code the CFG never reached (only when
 * the CFG is complete and resolved every jump), "; never taken" on a JUMPI whose condition is always zero, and the
 * compiler metadata and anything after the program as ".data" lines of 32 bytes.
 */
export function listing(code: string | Uint8Array, opts: ListingOpts = {}): string {
  const b = toBytes(code);
  const { instrs, metadataStart } = disassemble2(b);
  const cfg = opts.cfg === undefined ? buildCfg(b, { maxSteps: opts.maxSteps, deadline: opts.deadline }) : opts.cfg;
  const width = Math.max(4, b.length.toString(16).length);
  const at = (pc: number) => pc.toString(16).padStart(width, '0');
  const label = (pc: number) => opts.labels?.get(pc) ?? `loc_${at(pc)}`;
  const jumpdests = cfg?.jumpdests ?? validJumpdests(b);
  // Which pcs the CFG reached, and the targets it found for each jump. A CFG cut short by its deadline, step or memory
  // budget shows none: what it found so far may lack targets of contexts it never ran, so the listing would mislead
  const reached = new Set<number>();
  const targets = new Map<number, { ok: number[]; bad: number[]; unknown: boolean }>();
  const cut = !!cfg && !cfg.complete;
  if (cfg && !cut) {
    const unresolved = new Set(cfg.unresolved);
    for (const blk of cfg.blocks.values()) {
      for (const i of blk.instrs) reached.add(i.pc);
      if (blk.end === 'jump' || blk.end === 'jumpi') targets.set(blk.last, { ok: blk.targets, bad: blk.badTargets ?? [], unknown: unresolved.has(blk.last) });
    }
  }
  const markDead = !!cfg && cfg.complete && cfg.unresolved.length === 0;
  let total = 0;
  for (const t of targets.values()) total += t.ok.length + t.bad.length;
  const terse = total > LIST_TARGETS;
  const lines: string[] = [];
  if (cut) {
    const by = cfg!.stats.stoppedBy;
    lines.push(`; jump targets and unreached code are not shown: the analysis that finds them stopped at its ${by === 'maxSteps' ? 'step budget' : by === 'maxCells' ? 'memory budget' : 'deadline'} before it finished`);
  }
  let end = 0;
  for (const i of instrs) {
    if (i.op === 0x5b && jumpdests.has(i.pc)) lines.push(`${label(i.pc)}:`);
    let line = `${at(i.pc)}${markDead && !reached.has(i.pc) ? '~' : ' '} ${i.name}`;
    if (i.push !== undefined) line += ` 0x${i.push}${i.truncated ? ' (cut off by the end of the code)' : ''}`;
    const t = targets.get(i.pc);
    if (t) {
      const n = t.ok.length + t.bad.length;
      const parts: string[] = [];
      if (terse && n > LIST_FEW) parts.push(`${n.toLocaleString('en-US')} targets (not listed: the jumps of this code have ${total.toLocaleString('en-US')} in all)`);
      else {
        parts.push(...t.ok.map(label));
        for (const x of t.bad) parts.push(`0x${x.toString(16)} (not a JUMPDEST)`);
      }
      if (t.unknown) parts.push('?');
      // a JUMPI whose condition the CFG found to be zero in every context it ran in
      if (parts.length || i.op === 0x57) line = `${line.padEnd(40)} ; ${parts.length ? `-> ${parts.join(', ')}` : 'never taken'}`;
    }
    lines.push(line);
    end = i.pc + i.size;
  }
  // the tail: the metadata, then whatever follows it (Vyper 0.3.4-0.3.9 append immutables after their map)
  const data = (from: number, to: number, what: string) => {
    if (from >= to) return;
    lines.push(`; ${what}: ${to - from} bytes at 0x${from.toString(16)}`);
    for (let p = from; p < to; p += 32) lines.push(`${at(p)}  .data 0x${hex(b.subarray(p, Math.min(to, p + 32)))}`);
  };
  const dataStart = Math.min(b.length, Math.max(end, metadataStart ?? b.length));
  const meta = metadataStart !== null && dataStart === metadataStart ? parseMetadata(b) : null;
  if (meta) {
    const metaEnd = Math.min(b.length, meta.offset + meta.length);
    data(dataStart, metaEnd, `compiler metadata (${meta.compiler}${meta.version ? ` ${meta.version}` : ''}${meta.hashKind ? `, ${meta.hashKind}` : ''})`);
    data(metaEnd, b.length, 'data after the metadata');
  } else data(dataStart, b.length, 'data');
  return lines.join('\n');
}
