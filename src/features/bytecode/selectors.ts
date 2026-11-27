/**
 * Function selectors from a contract's dispatcher, for Solidity and every Vyper generation in the index.
 *
 *   solc (legacy and via-IR)   DUP1 PUSH4 sel EQ PUSH2 dest JUMPI   (also PUSH4 sel DUP2 EQ ...). Optimizer binary-search
 *                              splits (DUP1 PUSH4 pivot GT PUSH2 dest JUMPI) use a pivot from the selector list, and
 *                              every selector still gets its own EQ, so the EQ tests are the complete list.
 *   vyper 0.1.x                PUSH4 sel PUSH1 0 MLOAD EQ ISZERO PUSH2 skip JUMPI
 *   vyper 0.2.x                PUSH4 sel DUP2 EQ ISZERO PUSH2 skip JUMPI
 *   vyper 0.3.0-0.3.9          PUSH4 sel DUP2 XOR PUSH2 skip JUMPI   (linear, function bodies in between)
 *   vyper 0.3.10+ "sparse"     sel % n picks a bucket from a jump table in the data section; each bucket is the
 *                              linear XOR form above, so the same matcher finds them
 *   vyper 0.3.10+ "dense"      sel % n picks a 5-byte bucket header [magic:2][location:2][size:1]; a record of
 *                              4 + 2 + k bytes [selector][entry label][calldata/payable info] is then picked by
 *                              ((sel * magic) >> 24) % size. The selectors live only in those records, so the
 *                              prologue is decoded and the table read. The optimizer writes sel % n as sel & (n - 1)
 *                              when n is a power of two, and drops it when there is one bucket (denseHeader).
 * Selectors with leading zero bytes are pushed with a shorter PUSH (PUSH3 0xfdd58e for 0x00fdd58e), so PUSH1-4 count.
 * Constants that merely look like this in function bodies are possible but rare (measured in docs/features/bytecode.md).
 */
import { OP, isDup, pushSize, type Disasm } from './evm.ts';

export type Dispatch = 'solc' | 'vyper-linear' | 'vyper-sparse' | 'vyper-dense' | 'none';
export type Selectors = { selectors: number[]; dispatch: Dispatch };

const isSmallPush = (op: number) => op === OP.PUSH0 || (op >= OP.PUSH1 && op <= OP.PUSH4);
const isJumpPush = (op: number) => op >= OP.PUSH1 && op <= OP.PUSH1 + 2; // PUSH1..PUSH3: a jump destination

/** Read a big-endian unsigned integer of `len` bytes at `at`, or -1 when out of bounds. */
function readUint(code: Uint8Array, at: number, len: number): number {
  if (at < 0 || at + len > code.length) return -1;
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + code[at + i];
  return v;
}

/** Header bytes per bucket of a dense table ([magic:2][location:2][size:1]), and where CODECOPY puts them (32 - 5). */
const DENSE_HEADER = 5;
const DENSE_HEADER_DST = 32 - DENSE_HEADER;

/** A PUSH (PUSH1..PUSH6, so its value is known) of exactly `value` at instruction i. */
const pushOf = (d: Disasm, i: number, value: number) => i >= 0 && pushSize(d.op[i]) > 0 && d.arg[i] === value;
const isPow2 = (n: number) => n >= 1 && (n & (n - 1)) === 0;

/**
 * Where the bucket header of a Vyper 0.3.10+ dense table is loaded, for the CODECOPY at instruction c:
 * `codecopy(27, base + (sel % nbuckets) * 5, 5)`, which the compiler's IR optimizer emits in three shapes:
 *   nbuckets > 1          PUSH 5 PUSH 5 PUSH nb DUPk MOD MUL PUSH base ADD PUSH 27 CODECOPY
 *   nbuckets a power of 2 PUSH 5 PUSH 5 PUSH nb-1 DUPk AND MUL PUSH base ADD PUSH 27 CODECOPY   (x % 2^k = x & (2^k - 1))
 *   one bucket            PUSH 5 PUSH base PUSH 27 CODECOPY                                     (x % 1 = 0 folds the rest away)
 */
function denseHeader(d: Disasm, c: number): { nb: number; base: number } | null {
  if (d.op[c] !== OP.CODECOPY || !pushOf(d, c - 1, DENSE_HEADER_DST)) return null;
  if (d.op[c - 2] === 0x01 /* ADD */) {
    const i = c - 9;
    if (i < 0 || !pushOf(d, i, DENSE_HEADER) || !pushOf(d, i + 1, DENSE_HEADER) || pushSize(d.op[i + 2]) === 0 || !isDup(d.op[i + 3])) return null;
    if (d.op[i + 5] !== 0x02 /* MUL */ || pushSize(d.op[i + 6]) === 0) return null;
    const k = d.arg[i + 2];
    const base = d.arg[i + 6];
    if (d.op[i + 4] === OP.MOD) return k >= 1 && k <= 1024 && base >= 0 ? { nb: k, base } : null;
    if (d.op[i + 4] === OP.AND) return isPow2(k + 1) && k + 1 <= 1024 && base >= 0 ? { nb: k + 1, base } : null;
    return null;
  }
  if (pushOf(d, c - 3, DENSE_HEADER) && pushSize(d.op[c - 2]) > 0 && d.arg[c - 2] >= 0) return { nb: 1, base: d.arg[c - 2] };
  return null;
}

/**
 * The dense jump table of Vyper 0.3.10+ (see the module comment). Within the first 64 instructions, a CODECOPY of
 * one bucket header (denseHeader: its three shapes) gives the bucket count and the table's base, and the first PUSH
 * after the following MLOAD is the record size. Each record's entry label must point at a JUMPDEST, or the table is
 * rejected.
 */
function denseTable(code: Uint8Array, d: Disasm, jumpdests: Set<number>): number[] | null {
  const lim = Math.min(d.n, 64);
  for (let c = 3; c < lim; c++) {
    const hdr = denseHeader(d, c);
    if (!hdr) continue;
    // record size: first PUSH after the MLOAD that follows this CODECOPY
    let rsz = -1;
    for (let j = c + 1; j < Math.min(d.n, c + 7); j++) {
      if (d.op[j] === OP.MLOAD) {
        for (let k = j + 1; k < Math.min(d.n, j + 4); k++)
          if (pushSize(d.op[k]) > 0) {
            rsz = d.arg[k];
            break;
          }
        break;
      }
    }
    if (!(rsz >= 7 && rsz <= 9)) continue;
    const table = readDenseTable(code, hdr.nb, hdr.base, rsz, jumpdests);
    if (table) return table;
  }
  return null;
}

/** The selectors of a dense table, or null when it reads out of bounds or fewer than 90% of its labels are JUMPDESTs. */
function readDenseTable(code: Uint8Array, nb: number, base: number, rsz: number, jumpdests: Set<number>): number[] | null {
  const out: number[] = [];
  let checked = 0;
  let good = 0;
  for (let bkt = 0; bkt < nb; bkt++) {
    const at = base + bkt * DENSE_HEADER;
    const loc = readUint(code, at + 2, 2);
    const size = readUint(code, at + 4, 1);
    if (loc < 0 || size < 0) return null;
    for (let r = 0; r < size; r++) {
      const rec = loc + r * rsz;
      const sel = readUint(code, rec, 4);
      const label = readUint(code, rec + 4, 2);
      if (sel < 0 || label < 0) return null;
      checked++;
      if (jumpdests.has(label)) good++;
      out.push(sel);
    }
  }
  return checked && good >= checked * 0.9 ? out : null;
}

/** Is instruction i (a JUMPI) preceded by a push of a jump destination? Returns that instruction's index or -1. */
const jumpTarget = (d: Disasm, i: number) => (i > 0 && d.op[i] === OP.JUMPI && isJumpPush(d.op[i - 1]) ? i - 1 : -1);

export function extractSelectors(code: Uint8Array, d: Disasm): Selectors {
  const found = new Set<number>();
  let solc = 0;
  let vyLinear = 0;
  let sparse = false;
  const jumpdests = new Set<number>();
  for (let i = 0; i < d.n; i++) if (d.op[i] === OP.JUMPDEST) jumpdests.add(d.pc[i]);

  for (let i = 1; i + 2 < d.n; i++) {
    const o = d.op[i];
    if (o !== OP.EQ && o !== OP.XOR) continue;
    // what follows: EQ [ISZERO] PUSH dest JUMPI  |  XOR PUSH dest JUMPI  |  (vyper 0.4, a bucket's last check)
    // EQ PUSH1 3 CALLDATASIZE GT AND ISZERO PUSH dest JUMPI
    let after = i + 1;
    if (o === OP.EQ && d.op[after] === OP.PUSH1 && d.arg[after] === 3 && d.op[after + 1] === OP.CALLDATASIZE && d.op[after + 2] === OP.GT && d.op[after + 3] === OP.AND)
      after += 4;
    const negated = o === OP.EQ && d.op[after] === OP.ISZERO;
    if (negated) after++;
    if (jumpTarget(d, after + 1) !== after) continue;
    if (o === OP.XOR && negated) continue;
    // what precedes: PUSH sel DUPk | DUPk PUSH sel | PUSH sel PUSH1 0 MLOAD
    const a = d.op[i - 1];
    const b = i >= 2 ? d.op[i - 2] : -1;
    let sel = -1;
    let style: 'solc' | 'vyper' = 'solc';
    // canonical: the exact shape the compiler's dispatcher uses (as opposed to a shape an optimizer may also produce)
    let canonical = false;
    if (isDup(a) && isSmallPush(b)) {
      // PUSH sel DUPk EQ ISZERO (vyper 0.2) | PUSH sel DUPk XOR (vyper 0.3+) | PUSH sel DUPk EQ (solc, optimizer/IR)
      sel = d.arg[i - 2];
      style = o === OP.XOR || negated ? 'vyper' : 'solc';
      canonical = style === 'vyper';
    } else if (isSmallPush(a) && isDup(b) && o === OP.EQ && !negated) {
      // DUP1 PUSH sel EQ PUSH dest JUMPI (solc legacy)
      sel = d.arg[i - 1];
      style = 'solc';
      canonical = true;
    } else if (a === OP.MLOAD && b === OP.PUSH1 && d.arg[i - 2] === 0 && i >= 3 && isSmallPush(d.op[i - 3]) && negated) {
      // PUSH sel PUSH1 0 MLOAD EQ ISZERO (vyper 0.1)
      sel = d.arg[i - 3];
      style = 'vyper';
      canonical = true;
    } else continue;
    if (sel < 0 || sel > 0xffffffff) continue;
    // A one- or two-byte "selector" is far more often a small constant in a function body (x == 18) than a real
    // selector with leading zero bytes: below 0x100 never, below 0x10000 only in a canonical dispatcher shape.
    if (sel < 0x100 || (sel < 0x10000 && !canonical)) continue;
    found.add(sel);
    if (style === 'solc') solc++;
    else vyLinear++;
  }

  // Vyper 0.3.10+: the prologue decides sparse or dense.
  const dense = denseTable(code, d, jumpdests);
  if (dense) for (const s of dense) found.add(s);
  else {
    // sparse: PUSH 2 PUSH n DUP MOD PUSH 1 SHL PUSH base ADD PUSH 0x1e CODECOPY PUSH0 MLOAD JUMP within the prologue
    for (let i = 0; i + 3 < Math.min(d.n, 40); i++) if (d.op[i] === OP.CODECOPY && d.op[i + 2] === OP.MLOAD && d.op[i + 3] === OP.JUMP) sparse = true;
  }
  const dispatch: Dispatch = dense ? 'vyper-dense' : sparse ? 'vyper-sparse' : vyLinear > solc ? 'vyper-linear' : solc > 0 ? 'solc' : vyLinear > 0 ? 'vyper-linear' : 'none';
  return { selectors: [...found].sort((x, y) => x - y), dispatch };
}

export const selectorHex = (s: number): string => `0x${(s >>> 0).toString(16).padStart(8, '0')}`;
export const parseSelectorHex = (s: string): number | null => (/^0x[0-9a-fA-F]{8}$/.test(s) ? parseInt(s.slice(2), 16) : null);
