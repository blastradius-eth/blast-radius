/**
 * EVM bytecode primitives: hex decoding, a linear disassembler that skips PUSH data, opcode names, and liveness
 * (which instructions sit in code that can run, as opposed to data appended after a terminator).
 *
 * Everything here is synchronous, allocation-light and safe on hostile input: bytecode comes from the chain, so it
 * may be truncated (a PUSH running past the end), contain undefined opcodes, or be data that only looks like code.
 */

/** Mnemonics for every assigned opcode (Cancun + Prague); unassigned bytes are reported as INVALID_xx. */
const NAMES: Record<number, string> = {
  0x00: 'STOP', 0x01: 'ADD', 0x02: 'MUL', 0x03: 'SUB', 0x04: 'DIV', 0x05: 'SDIV', 0x06: 'MOD', 0x07: 'SMOD', 0x08: 'ADDMOD', 0x09: 'MULMOD', 0x0a: 'EXP', 0x0b: 'SIGNEXTEND',
  0x10: 'LT', 0x11: 'GT', 0x12: 'SLT', 0x13: 'SGT', 0x14: 'EQ', 0x15: 'ISZERO', 0x16: 'AND', 0x17: 'OR', 0x18: 'XOR', 0x19: 'NOT', 0x1a: 'BYTE', 0x1b: 'SHL', 0x1c: 'SHR', 0x1d: 'SAR',
  0x20: 'KECCAK256',
  0x30: 'ADDRESS', 0x31: 'BALANCE', 0x32: 'ORIGIN', 0x33: 'CALLER', 0x34: 'CALLVALUE', 0x35: 'CALLDATALOAD', 0x36: 'CALLDATASIZE', 0x37: 'CALLDATACOPY', 0x38: 'CODESIZE', 0x39: 'CODECOPY',
  0x3a: 'GASPRICE', 0x3b: 'EXTCODESIZE', 0x3c: 'EXTCODECOPY', 0x3d: 'RETURNDATASIZE', 0x3e: 'RETURNDATACOPY', 0x3f: 'EXTCODEHASH',
  0x40: 'BLOCKHASH', 0x41: 'COINBASE', 0x42: 'TIMESTAMP', 0x43: 'NUMBER', 0x44: 'PREVRANDAO', 0x45: 'GASLIMIT', 0x46: 'CHAINID', 0x47: 'SELFBALANCE', 0x48: 'BASEFEE', 0x49: 'BLOBHASH', 0x4a: 'BLOBBASEFEE',
  0x50: 'POP', 0x51: 'MLOAD', 0x52: 'MSTORE', 0x53: 'MSTORE8', 0x54: 'SLOAD', 0x55: 'SSTORE', 0x56: 'JUMP', 0x57: 'JUMPI', 0x58: 'PC', 0x59: 'MSIZE', 0x5a: 'GAS', 0x5b: 'JUMPDEST',
  0x5c: 'TLOAD', 0x5d: 'TSTORE', 0x5e: 'MCOPY', 0x5f: 'PUSH0',
  0xa0: 'LOG0', 0xa1: 'LOG1', 0xa2: 'LOG2', 0xa3: 'LOG3', 0xa4: 'LOG4',
  0xf0: 'CREATE', 0xf1: 'CALL', 0xf2: 'CALLCODE', 0xf3: 'RETURN', 0xf4: 'DELEGATECALL', 0xf5: 'CREATE2', 0xfa: 'STATICCALL', 0xfd: 'REVERT', 0xfe: 'INVALID', 0xff: 'SELFDESTRUCT',
};
for (let i = 1; i <= 32; i++) NAMES[0x5f + i] = `PUSH${i}`;
for (let i = 1; i <= 16; i++) {
  NAMES[0x7f + i] = `DUP${i}`;
  NAMES[0x8f + i] = `SWAP${i}`;
}

export const opName = (op: number): string => NAMES[op] ?? `INVALID_${op.toString(16).padStart(2, '0')}`;
export const isAssigned = (op: number): boolean => op in NAMES;

export const OP = {
  STOP: 0x00, DIV: 0x04, MOD: 0x06, LT: 0x10, GT: 0x11, EQ: 0x14, ISZERO: 0x15, AND: 0x16, XOR: 0x18, SHL: 0x1b, SHR: 0x1c, SUB: 0x03,
  ORIGIN: 0x32, CALLDATALOAD: 0x35, CALLDATASIZE: 0x36, CODECOPY: 0x39, MLOAD: 0x51, MSTORE: 0x52, JUMP: 0x56, JUMPI: 0x57, JUMPDEST: 0x5b,
  TLOAD: 0x5c, TSTORE: 0x5d, PUSH0: 0x5f, PUSH1: 0x60, PUSH4: 0x63, PUSH32: 0x7f, DUP1: 0x80, DUP16: 0x8f, SWAP1: 0x90, SWAP16: 0x9f,
  CREATE: 0xf0, CALLCODE: 0xf2, RETURN: 0xf3, DELEGATECALL: 0xf4, CREATE2: 0xf5, REVERT: 0xfd, INVALID: 0xfe, SELFDESTRUCT: 0xff,
} as const;

export const isPush = (op: number): boolean => op >= 0x5f && op <= 0x7f;
/** Bytes of immediate data after a PUSH (0 for PUSH0 and every other opcode). */
export const pushSize = (op: number): number => (op >= 0x60 && op <= 0x7f ? op - 0x5f : 0);
export const isDup = (op: number): boolean => op >= 0x80 && op <= 0x8f;
export const isSwap = (op: number): boolean => op >= 0x90 && op <= 0x9f;
/** Instructions after which the next byte is not reached by falling through. */
export const isTerminator = (op: number): boolean => op === 0x00 || op === 0x56 || op === 0xf3 || op === 0xfd || op === 0xfe || op === 0xff || !isAssigned(op);

/**
 * Runtime code as bytes. Accepts '0x'-prefixed or bare hex in any case; a trailing odd nibble and anything after the
 * first non-hex character are dropped (never throws).
 */
export function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== 'string') return new Uint8Array(0);
  let s = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  const bad = s.search(/[^0-9a-fA-F]/);
  if (bad >= 0) s = s.slice(0, bad);
  if (s.length % 2) s = s.slice(0, -1);
  return new Uint8Array(Buffer.from(s, 'hex'));
}

export function bytesToHex(b: Uint8Array): string {
  return `0x${Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex')}`;
}

/**
 * One linear sweep over code[0, end): an instruction per opcode, PUSH data skipped (a PUSH cut off by `end` keeps
 * the bytes that are there, zero-padded on the right as the EVM does).
 *   op[i]   opcode of instruction i
 *   pc[i]   its byte offset
 *   arg[i]  the PUSH value when it fits in 48 bits (PUSH0..PUSH6), else -1 (also -1 for non-PUSH)
 *   live[i] 1 when the instruction can run: it starts the code or follows a JUMPDEST, and no terminator
 *           (STOP, JUMP, RETURN, REVERT, INVALID, SELFDESTRUCT, an unassigned opcode) precedes it in its block.
 *           Bytes after the code proper (constructor data, Vyper data sections, appended immutables) are mostly dead.
 */
export type Disasm = { n: number; op: Uint8Array; pc: Uint32Array; arg: Float64Array; live: Uint8Array; end: number };

export function disassemble(code: Uint8Array, end = code.length): Disasm {
  const len = Math.max(0, Math.min(end, code.length));
  const op = new Uint8Array(len);
  const pc = new Uint32Array(len);
  const arg = new Float64Array(len);
  const live = new Uint8Array(len);
  let n = 0;
  let alive = 1;
  for (let i = 0; i < len; ) {
    const o = code[i];
    if (o === 0x5b) alive = 1;
    op[n] = o;
    pc[n] = i;
    live[n] = alive;
    const k = pushSize(o);
    if (o === 0x5f) arg[n] = 0;
    else if (k > 0 && k <= 6) {
      let v = 0;
      for (let j = 1; j <= k; j++) v = v * 256 + (i + j < len ? code[i + j] : 0);
      arg[n] = v;
    } else arg[n] = -1;
    n++;
    if (isTerminator(o)) alive = 0;
    i += 1 + k;
  }
  return { n, op: op.subarray(0, n), pc: pc.subarray(0, n), arg: arg.subarray(0, n), live: live.subarray(0, n), end: len };
}

/** Human-readable listing of instructions [from, to) (debugging, tests, `bytecode show --asm`). */
export function listing(code: Uint8Array, d: Disasm, from = 0, to = d.n): string {
  const lines: string[] = [];
  for (let i = Math.max(0, from); i < Math.min(to, d.n); i++) {
    const o = d.op[i];
    const k = pushSize(o);
    const data = k ? ` 0x${Buffer.from(code.subarray(d.pc[i] + 1, d.pc[i] + 1 + k)).toString('hex')}` : '';
    lines.push(`${d.pc[i].toString(16).padStart(5, '0')}${d.live[i] ? ' ' : '~'} ${opName(o)}${data}`);
  }
  return lines.join('\n');
}
