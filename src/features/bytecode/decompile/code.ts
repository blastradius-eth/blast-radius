/**
 * The program the decompiler works on: the runtime code decoded once into instructions (opcode, pc, PUSH value),
 * the JUMPDESTs, where the compiler metadata starts (the program ends there), and the basic blocks.
 */
import { hexToBytes, isAssigned, pushSize } from '../evm.ts';
import { parseMetadata } from '../metadata.ts';

export type Code = {
  bytes: Uint8Array;
  /** Instructions of the whole code (the metadata tail included: it is data, but immutables may follow it). */
  n: number;
  op: Uint8Array;
  pc: Uint32Array;
  /** Instruction index at each byte offset (-1 inside PUSH data). */
  at: Int32Array;
  jumpdests: Set<number>;
  /** Where the compiler metadata starts (execution never goes there), or null. */
  metadataStart: number | null;
  /** End of the program proper: the metadata start, or the code length. */
  end: number;
};

export function decode(input: string | Uint8Array): Code {
  const bytes = typeof input === 'string' ? hexToBytes(input) : input instanceof Uint8Array ? input : new Uint8Array(0);
  const len = bytes.length;
  const op = new Uint8Array(len);
  const pc = new Uint32Array(len);
  const at = new Int32Array(len + 1).fill(-1);
  const jumpdests = new Set<number>();
  let n = 0;
  for (let i = 0; i < len; ) {
    const o = bytes[i];
    op[n] = o;
    pc[n] = i;
    at[i] = n;
    if (o === 0x5b) jumpdests.add(i);
    n++;
    i += 1 + pushSize(o);
  }
  let metadataStart: number | null = null;
  try {
    const m = parseMetadata(bytes);
    if (m && m.offset > 0 && m.offset <= len) metadataStart = m.offset;
  } catch {
    metadataStart = null;
  }
  // a JUMPDEST byte inside the metadata is data, not a jump target
  if (metadataStart !== null) for (const j of [...jumpdests]) if (j >= metadataStart) jumpdests.delete(j);
  return { bytes, n, op: op.subarray(0, n), pc: pc.subarray(0, n), at, jumpdests, metadataStart, end: metadataStart ?? len };
}

/** The PUSH value of instruction i (zero-padded on the right when the code ends inside it, as the EVM reads it). */
export function pushValue(code: Code, i: number): bigint {
  const o = code.op[i];
  const k = pushSize(o);
  let v = 0n;
  const start = code.pc[i] + 1;
  for (let j = 0; j < k; j++) v = (v << 8n) | BigInt(start + j < code.bytes.length ? code.bytes[start + j] : 0);
  return v;
}

/** n bytes of code at off as a number, zero past the end (CODECOPY's rule). */
export function codeBytes(code: Code, off: number, n: number): bigint {
  let v = 0n;
  for (let j = 0; j < n; j++) v = (v << 8n) | BigInt(off + j < code.bytes.length && off + j >= 0 ? code.bytes[off + j] : 0);
  return v;
}

export const isTerm = (o: number): boolean => o === 0x00 || o === 0xf3 || o === 0xfd || o === 0xfe || o === 0xff || !isAssigned(o);

/**
 * Basic blocks of the program proper, in the shape cfg.ts uses (start pc -> instruction range and how it ends).
 * Only the boundaries matter to the decompiler: it resolves jumps itself, per calling context.
 */
export function blockStarts(code: Code): number[] {
  const out: number[] = [];
  let open = true;
  for (let i = 0; i < code.n; i++) {
    const p = code.pc[i];
    if (p >= code.end) break;
    const o = code.op[i];
    if (o === 0x5b || open) {
      out.push(p);
      open = false;
    }
    if (o === 0x56 || o === 0x57 || isTerm(o)) open = true;
  }
  return out;
}
