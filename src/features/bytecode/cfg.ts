/**
 * Control-flow graph of EVM runtime code, with jump targets resolved by abstract interpretation of the stack.
 *
 * Basic blocks start at offset 0, at every JUMPDEST and after every JUMPI, and end at a JUMP, a JUMPI, a terminator
 * (STOP, RETURN, REVERT, INVALID or an undefined opcode, SELFDESTRUCT), right before a JUMPDEST ('fallthrough'), or at
 * the end of the code (an implicit STOP). Only blocks the analysis reaches are in the graph.
 *
 * Values: a 256-bit constant, a set of constants, a strided range {b + d*i : i < n} (x % n and x & (2^k - 1) of an
 * unknown x), or unknown. Constants flow through PUSH, DUP, SWAP, exact arithmetic, PC and CODESIZE, and through
 * memory written at constant offsets (only the scratch space [0, 0x40) unless the code returns through memory). That
 * resolves:
 *   - direct and computed jumps (PUSH tag JUMP, PC-relative, tag arithmetic), and jumps to bytes that are not
 *     JUMPDESTs (badTargets: the EVM halts; old solc threw that way);
 *   - returns of internal functions, context-sensitively (below), for solc legacy and via-IR and Vyper 0.3+, which
 *     pass the return address on the stack;
 *   - Vyper 0.1/0.2 returns, whose address the callee saves at a constant offset (PUSH2 0x0160 MLOAD JUMP). Those
 *     codes keep all of memory, since their loop counters live there too (the loops that push the caller's frame onto
 *     the stack around a call); a write at an unknown offset spares saved code addresses (a compiler never overwrites a
 *     frame's return address with data), and the return consumes its slot;
 *   - Vyper 0.3.10+ jump tables: the sparse dispatcher's codecopy(30, base + (sel % n) * 2, 2) and the dense one's
 *     bucket and record lookups become sets of code bytes, so their JUMPs get every entry.
 * A JUMPI refines its edges: the value its condition tested (x, ISZERO(x), EQ(x, k), ISZERO(EQ(x, k))) gets the value
 * each edge implies (solc's try/catch tests a call's success flag twice; without this the failure path reaches the
 * success code one stack item short).
 *
 * Contexts: every block runs once per distinct entry state, keyed by its stack height and the code addresses (valid
 * JUMPDEST constants, or sets of them) on its stack and in Vyper return slots, so a function called from three places
 * returns to each separately. Everything else joins pointwise (a loop counter becomes unknown after one round). Limits
 * keep it bounded: past MAX_CONTEXTS full contexts a block's new states share contexts by their innermost two code
 * addresses, then the innermost one, then only where their code addresses are (merged into sets, so jumps stay
 * resolved, to every merged site), then one context for all, aligned at the top of the stack; more than MAX_HEIGHTS
 * heights with the same code addresses at the same depths (a loop pushing an unknown number of items) share one
 * context aligned at the top; recursion (a return site three times on the stack, evenly spaced, the same frame
 * between) folds to depth two, outside code that returns through memory. A block that ends execution needs one
 * visit. Budgets: maxSteps abstract instructions, the deadline (a Date.now() timestamp) and MAX_CELLS of states kept;
 * when one runs out, complete is false (blocks queued but not yet run are then in the graph without their successors).
 *
 * When some jump stays unresolved, the JUMPDESTs it could reach that the analysis never did are explored from an
 * unknown stack and marked `orphan`, so their code still shows.
 *
 * Measured on the 6,101 distinct runtime codes of the index: all complete within the default budget, every jump
 * resolved in 6,069 (all 255 Solidity codes, all Vyper 0.3/0.4; what is left is Vyper 0.1/0.2, which passes dynamic
 * bytes through the stack: 50 of 70 Vyper 0.1 and 547 of 557 Vyper 0.2 are clean). Checked for soundness against
 * wjmelements/evm's interpreter: every pc and jump it executed on those codes (each selector, several arguments) is
 * in the graph (test/bytecode-cfg.test.ts replays a sample).
 */
import { hexToBytes } from './evm.ts';
import { parseMetadata } from './metadata.ts';
import { DEFINED, POPS, PUSHES, decodeRange, validJumpdests, type Instr } from './disasm.ts';

export type BlockEnd = 'jump' | 'jumpi' | 'fallthrough' | 'stop' | 'return' | 'revert' | 'invalid' | 'selfdestruct';
export type Block = {
  start: number;
  /** pc of the last instruction (start for the empty block that stands for a fallthrough off the end of the code). */
  last: number;
  instrs: Instr[];
  end: BlockEnd;
  /** Successors in every context: the jump targets, then the fallthrough. */
  succ: number[];
  preds: number[];
  /** JUMP/JUMPI only: the valid destinations found (sorted). */
  targets: number[];
  /** JUMP/JUMPI only: resolved destinations that are not JUMPDESTs (the EVM halts there). */
  badTargets?: number[];
  /**
   * JUMP/JUMPI only, where the destination comes from: 'push' (pushed in this block: a direct jump or a call),
   * 'stack' (on the stack when the block was entered, `slot` items from the top: a return), 'memory' or 'computed'.
   */
  jumpFrom?: 'push' | 'stack' | 'memory' | 'computed';
  slot?: number;
  /** Distinct entry states the analysis ran this block with. */
  contexts: number;
  /** Reached only by exploring from an unknown state, because some jump is unresolved. */
  orphan?: true;
};
export type Cfg = {
  blocks: Map<number, Block>;
  /** Valid JUMPDESTs of the whole code (the EVM's analysis, metadata included). */
  jumpdests: Set<number>;
  /** pcs of the JUMPs and JUMPIs whose destination is unknown in some context. */
  unresolved: number[];
  /** false when maxSteps, the deadline or MAX_CELLS stopped the analysis before it converged. */
  complete: boolean;
  metadataStart: number | null;
  /** cells: what the contexts keep (MAX_CELLS). */
  stats: { steps: number; contexts: number; overflowed: number; ms: number; cells: number; stoppedBy?: 'maxSteps' | 'deadline' | 'maxCells' };
};
export type CfgOpts = { maxSteps?: number; deadline?: number };

export const DEFAULT_MAX_STEPS = 2_000_000;
/**
 * Full contexts per block before states start to share them: code that passes return addresses on the stack
 * (Solidity, Vyper 0.3+) gets many, so shared helpers stay precise; code that saves them in memory (Vyper 0.1/0.2),
 * whose contexts also carry memory, gets fewer, so its exploration stays bounded. Measured on the index: 512 resolves
 * every jump of all 226 Solidity 0.8 codes (64: 221), while Vyper 0.2 does best with 64 (547 of 557; 512: 536).
 */
export const MAX_CONTEXTS = 512;
export const MAX_CONTEXTS_MEMORY = 64;
/** Stack heights kept apart per block for states that are otherwise alike. */
const MAX_HEIGHTS = 8;
/** Largest set of constants an abstract value holds. */
const SET_MAX = 1024;
/** Largest strided range kept (it is only enumerated when it has at most SET_MAX values). */
const STRIDE_MAX = 1 << 20;
/** Memory writes remembered per state (older ones are forgotten, and memory they covered becomes unknown). */
const MEM_WRITES = 48;
/** CODECOPY lengths kept as code bytes (longer copies are only "written, unknown"). */
const CODECOPY_MAX = 64;
const STACK_LIMIT = 1024;
/**
 * The most the contexts keep, in cells: a stack item or a memory write each, 4 per value of the sets they hold (a
 * pointer and a BigInt) and 1 per code offset a CODECOPY's write came from (each set and copy once, however many
 * states share it), and a cell per 8 characters of a context's key. Every context has its own stack, up to 1,024 items
 * deep, and a block up to 4 * MAX_CONTEXTS of them, so 2.7 KB of crafted code (920 items, then 100 functions that
 * each call the next from two places) once filled the code view's 512 MB heap before its deadline; so did the same
 * calls on a short stack, passing each a new set of 1,024 values (3.1 KB: 32 KB in a stack item) or copying code from
 * one 8 times (11.7 KB: 8 KB in each write), while a cell was a stack item or a write alone. Past it the analysis
 * stops (complete: false, stoppedBy 'maxCells'), at about 250 MB of heap at most; the 5,834 stored codes that are not
 * blueprints (5,920 less 86) keep at most 1.8 M (p99 0.13 M).
 */
export const MAX_CELLS = 16_000_000;

/* ------------------------------------------------------------------ abstract values */

type VSet = { s: bigint[] };
type VStride = { b: bigint; d: bigint; n: number };
/** null: unknown. */
type V = null | bigint | VSet | VStride;

const M = (1n << 256n) - 1n;
const SIGN = 1n << 255n;
const toS = (x: bigint) => (x & SIGN ? x - (1n << 256n) : x);
const isSet = (v: V): v is VSet => v !== null && typeof v === 'object' && 's' in v;
const isStride = (v: V): v is VStride => v !== null && typeof v === 'object' && 'd' in v;

function setOf(xs: bigint[]): V {
  const u = [...new Set(xs)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (u.length === 0) return null;
  if (u.length === 1) return u[0];
  return u.length > SET_MAX ? null : { s: u };
}
function stride(b: bigint, d: bigint, n: number): V {
  b &= M;
  d &= M;
  if (n <= 0) return null;
  if (n === 1 || d === 0n) return b;
  return n > STRIDE_MAX ? null : { b, d, n };
}
/** The constants a value may be, or null when unknown or too many. */
function values(v: V): bigint[] | null {
  if (v === null) return null;
  if (typeof v === 'bigint') return [v];
  if (isSet(v)) return v.s;
  if (v.n > SET_MAX) return null;
  const out: bigint[] = [];
  for (let i = 0; i < v.n; i++) out.push((v.b + v.d * BigInt(i)) & M);
  return out;
}
function sameV(a: V, b: V): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a === 'bigint' || typeof b === 'bigint') return false;
  if (isSet(a) && isSet(b)) return a.s.length === b.s.length && a.s.every((x, i) => x === b.s[i]);
  if (isStride(a) && isStride(b)) return a.b === b.b && a.d === b.d && a.n === b.n;
  return false;
}

function modpow(base: bigint, exp: bigint): bigint {
  let r = 1n;
  base &= M;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) & M;
    base = (base * base) & M;
    exp >>= 1n;
  }
  return r;
}

/** One EVM arithmetic opcode on constants; a is the top of the stack. */
function evalOp(op: number, a: bigint, b: bigint, c: bigint): bigint {
  switch (op) {
    case 0x01: return (a + b) & M;
    case 0x02: return (a * b) & M;
    case 0x03: return (a - b) & M;
    case 0x04: return b === 0n ? 0n : a / b;
    case 0x05: return b === 0n ? 0n : (toS(a) / toS(b)) & M;
    case 0x06: return b === 0n ? 0n : a % b;
    case 0x07: return b === 0n ? 0n : (toS(a) % toS(b)) & M;
    case 0x08: return c === 0n ? 0n : (a + b) % c;
    case 0x09: return c === 0n ? 0n : (a * b) % c;
    case 0x0a: return modpow(a, b);
    case 0x0b: {
      if (a >= 31n) return b;
      const bit = a * 8n + 7n;
      const mask = (1n << (bit + 1n)) - 1n;
      return (b >> bit) & 1n ? (b | (M ^ mask)) & M : b & mask;
    }
    case 0x10: return a < b ? 1n : 0n;
    case 0x11: return a > b ? 1n : 0n;
    case 0x12: return toS(a) < toS(b) ? 1n : 0n;
    case 0x13: return toS(a) > toS(b) ? 1n : 0n;
    case 0x14: return a === b ? 1n : 0n;
    case 0x15: return a === 0n ? 1n : 0n;
    case 0x16: return a & b;
    case 0x17: return a | b;
    case 0x18: return a ^ b;
    case 0x19: return M ^ a;
    case 0x1a: return a < 32n ? (b >> (8n * (31n - a))) & 0xffn : 0n;
    case 0x1b: return a < 256n ? (b << a) & M : 0n;
    case 0x1c: return a < 256n ? b >> a : 0n;
    case 0x1d: return a < 256n ? (toS(b) >> a) & M : b & SIGN ? M : 0n;
    case 0x1e: return a === 0n ? 256n : BigInt(256 - a.toString(2).length);
  }
  return 0n;
}
const isMask = (m: bigint) => m > 0n && (m & (m + 1n)) === 0n; // 2^k - 1

/**
 * Set work done since the analysis last looked at the clock: one abstract instruction over sets computes up to SET_MAX
 * values (an unaligned MLOAD assembles each from 32 bytes), so the clock is read by work, not only by instruction.
 */
const setWork = { n: 0 };

/** An arithmetic opcode on abstract values (args: top of the stack first). */
function absOp(op: number, args: V[]): V {
  const [a, b, c] = args;
  if (args.every((x) => typeof x === 'bigint')) return evalOp(op, a as bigint, (b ?? 0n) as bigint, (c ?? 0n) as bigint);
  // EXP over a set is a modpow per value (256 multiplications of 256-bit numbers each): never needed to find a jump
  // target, and crafted code repeats it thousands of times in one block
  if (op === 0x0a) return null;
  // Ranges an unknown value is known to fall in.
  if (op === 0x06 && a === null) {
    const ns = values(b);
    if (ns) {
      const max = ns.reduce((x, y) => (y > x ? y : x), 0n);
      return max <= 1n ? 0n : max <= BigInt(STRIDE_MAX) ? stride(0n, 1n, Number(max)) : null;
    }
    return null;
  }
  if (op === 0x16 && (a === null || b === null)) {
    const ms = values(a === null ? b : a);
    if (ms && ms.every(isMask)) {
      const max = ms.reduce((x, y) => (y > x ? y : x), 0n);
      return max < BigInt(STRIDE_MAX) ? stride(0n, 1n, Number(max) + 1) : null;
    }
    return null;
  }
  if (args.some((x) => x === null)) return null;
  // Strided ranges through + - * << with a constant.
  if (isStride(a) || isStride(b)) {
    const s = (isStride(a) ? a : b) as VStride;
    const k = isStride(a) ? b : a;
    if (typeof k === 'bigint') {
      if (op === 0x01) return stride(s.b + k, s.d, s.n);
      if (op === 0x02) return stride(s.b * k, s.d * k, s.n);
      if (op === 0x03) return s === a ? stride(s.b - k, s.d, s.n) : stride(k - s.b, -s.d, s.n);
      if (op === 0x1b && s === b && k < 256n) return stride(s.b << k, s.d << k, s.n);
    }
  }
  // Sets: every combination, when there are few enough.
  const vs = args.map(values);
  if (vs.some((x) => x === null)) return null;
  const lists = vs as bigint[][];
  const combos = lists.reduce((p, l) => p * l.length, 1);
  if (combos > SET_MAX) return null;
  setWork.n += combos;
  const out: bigint[] = [];
  for (const x of lists[0])
    for (const y of lists[1] ?? [0n])
      for (const z of lists[2] ?? [0n]) out.push(evalOp(op, x, y, z));
  return setOf(out);
}

/* ------------------------------------------------------------------ memory */

/**
 * Memory is tracked only where jump destinations pass through it: the scratch space [0, 0x40) (Vyper's dispatcher
 * copies its table entries to 0..32) and the slots a `PUSH off MLOAD JUMP` reads (Vyper 0.1/0.2 return addresses).
 * A write elsewhere changes nothing tracked; a load from anywhere else is unknown.
 *
 * A write at a constant offset holds a value (32 bytes, or 1 for MSTORE8), code bytes copied from one of `src`, or
 * unknown bytes (v null). Newer writes win; bytes no write covers are zero until something was written at an unknown
 * offset (clob).
 */
type Write = { at: number; len: number; v?: V; src?: number[] };
type Mem = { w: Write[]; clob: boolean };
type State = { st: V[]; /** values below the known stack are unknown (an orphan's entry) */ ub: boolean; mem: Mem };

/* ------------------------------------------------------------------ the analysis */

type Shape = { start: number; idx: number; count: number; end: BlockEnd; next: number };
type Info = { ctx: Map<string, State>; queued: Set<string>; heights: Map<string, Set<number>>; succ: Set<number>; targets: Set<number>; bad: Set<number>; unresolved: boolean; orphan: boolean; overflow: boolean };

export function buildCfg(code: string | Uint8Array, opts: CfgOpts = {}): Cfg {
  const t0 = Date.now();
  const b = typeof code === 'string' ? hexToBytes(code) : code;
  const meta = parseMetadata(b);
  const metadataStart = meta ? meta.offset : null;
  const instrs = decodeRange(b, 0, b.length);
  const at = new Int32Array(b.length + 1).fill(-1);
  instrs.forEach((ins, i) => (at[ins.pc] = i));
  const jumpdests = validJumpdests(b);
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const deadline = opts.deadline ?? Infinity;
  const codeLen = BigInt(b.length);

  const jd = new Uint8Array(b.length + 1);
  for (const d of jumpdests) jd[d] = 1;
  const isAddr = (v: V | undefined): v is bigint => typeof v === 'bigint' && v < codeLen && jd[Number(v)] === 1;
  // A set never changes once made, and DUP copies it by reference, so whether it is all code addresses is worked out
  // once per set: a context key asks it of every value on the stack (1,000 copies of one set of 1,024 addresses, for
  // each of the 1,024 successors of a jump, once took 14 s).
  const addrish = new WeakMap<VSet, boolean>();
  const isAddrish = (v: V | undefined): boolean => {
    if (isAddr(v)) return true;
    if (!isSet(v ?? null)) return false;
    const s = v as VSet;
    let r = addrish.get(s);
    if (r === undefined) addrish.set(s, (r = s.s.every((x) => x < codeLen && jd[Number(x)] === 1)));
    return r;
  };

  // Memory offsets a JUMP reads its destination from (PUSH off MLOAD JUMP): Vyper 0.1/0.2 return slots.
  const slotAt = (i: number): number =>
    i >= 2 && instrs[i].op === 0x56 && instrs[i - 1].op === 0x51 && instrs[i - 2].push !== undefined && instrs[i - 2].size <= 4 ? parseInt(instrs[i - 2].push!, 16) : -1;
  const retSlots = new Set<number>();
  for (let i = 2; i < instrs.length; i++) if (slotAt(i) >= 0) retSlots.add(slotAt(i));
  const retSlotOf = (shape: Shape): number => (shape.count >= 3 ? slotAt(shape.idx + shape.count - 1) : -1);
  // Code that returns through memory (Vyper 0.1/0.2) also keeps its loop counters there (the loops that push the
  // caller's frame onto the stack around a call), so all of memory is tracked; elsewhere only the scratch space.
  const allMemory = retSlots.size > 0;
  const maxContexts = allMemory ? MAX_CONTEXTS_MEMORY : MAX_CONTEXTS;
  const SCRATCH = 0x40;
  const tracked = (o: number): boolean => allMemory || o < SCRATCH;
  const inTracked = (o: number): boolean => allMemory || o + 32 <= SCRATCH;

  /* ---------------------------------------------------------------- block shapes */
  const shapes = new Map<number, Shape>();
  const shapeAt = (start: number): Shape => {
    let s = shapes.get(start);
    if (s) return s;
    const idx = start >= b.length ? instrs.length : at[start];
    let i = idx;
    let end: BlockEnd = 'stop';
    let next = -1;
    for (; i < instrs.length; i++) {
      const op = instrs[i].op;
      if (op === 0x5b && i > idx) {
        end = 'fallthrough';
        next = instrs[i].pc;
        break;
      }
      if (op === 0x56) end = 'jump';
      else if (op === 0x57) end = 'jumpi';
      else if (op === 0x00) end = 'stop';
      else if (op === 0xf3) end = 'return';
      else if (op === 0xfd) end = 'revert';
      else if (op === 0xff) end = 'selfdestruct';
      else if (op === 0xfe || !DEFINED[op]) end = 'invalid';
      else continue;
      i++;
      if (end === 'jumpi') next = i < instrs.length ? instrs[i].pc : b.length;
      break;
    }
    s = { start, idx, count: i - idx, end, next };
    shapes.set(start, s);
    return s;
  };

  const info = new Map<number, Info>();

  /* ---------------------------------------------------------------- states */
  /**
   * The context of a state: its stack height and the code addresses on its stack (by depth from the top) and in Vyper
   * return slots, where they are and what they are. With a depth, only the values of that many count, nearest the top
   * of the stack (or most recently saved) first; the places of all of them still do, so states that share a context
   * line up. Past its height prefix, it groups the states that differ in height alone.
   */
  const heightPrefix = (s: State) => `${s.st.length}${s.ub ? 'u' : ''}`;
  const keyOf = (s: State, depth = Infinity): string => {
    let k = heightPrefix(s);
    const val = (v: V) => (typeof v === 'bigint' ? `${v}` : setKey((v as VSet).s));
    let n = 0;
    for (let i = s.st.length - 1; i >= 0; i--) if (isAddrish(s.st[i])) k += n++ < depth ? `,${s.st.length - 1 - i}:${val(s.st[i])}` : `,${s.st.length - 1 - i}`;
    if (retSlots.size) {
      n = 0;
      for (let i = s.mem.w.length - 1; i >= 0; i--) {
        const w = s.mem.w[i];
        if (w.len === 32 && retSlots.has(w.at) && isAddrish(w.v)) k += n++ < depth ? `;${w.at}:${val(w.v ?? null)}` : `;${w.at}`;
      }
    }
    return k;
  };
  /**
   * A set of code addresses in a context key: spelled out when small, else its size and a hash of its values (a key
   * that spells out 1,024 addresses is 5 KB, made for every state). Two sets that collide share a context, which only
   * joins them (the union keeps every target). Worked out once per set, like isAddrish.
   */
  const setKeys = new WeakMap<bigint[], string>();
  const setKey = (xs: bigint[]): string => {
    let k = setKeys.get(xs);
    if (k !== undefined) return k;
    if (xs.length <= 8) k = `{${xs.join('|')}}`;
    else {
      let h1 = 0x811c9dc5;
      let h2 = 0x9e3779b9;
      for (const x of xs) {
        const n = Number(x & 0xffff_ffffn);
        h1 = Math.imul(h1 ^ n, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ n, 0x85ebca6b) >>> 0;
      }
      k = `{#${xs.length}:${h1.toString(36)}.${h2.toString(36)}}`;
    }
    setKeys.set(xs, k);
    return k;
  };
  /** Pointwise join: code addresses merge into sets, anything else that differs becomes unknown. */
  const joinV = (x: V, y: V): V => {
    if (sameV(x, y)) return x;
    if (isAddrish(x) && isAddrish(y)) return setOf([...(values(x) ?? []), ...(values(y) ?? [])]);
    return null;
  };
  const sameWrite = (x: Write, y: Write) =>
    x.at === y.at &&
    x.len === y.len &&
    (x.src ? !!y.src && x.src.length === y.src.length && x.src.every((s, i) => s === y.src![i]) : !y.src && sameV(x.v ?? null, y.v ?? null));
  const sameMem = (x: Mem, y: Mem) => x.clob === y.clob && x.w.length === y.w.length && x.w.every((w, i) => sameWrite(w, y.w[i]));

  /**
   * A saved code address, kept through unknown writes and when old writes are forgotten: only in code that returns
   * through memory, whose frames the compiler lays out at fixed offsets. Elsewhere a constant in the scratch space
   * that happens to equal a JUMPDEST is data, and an unknown write may have changed it.
   */
  const keeps = (x: Write) => allMemory && x.len === 32 && !x.src && isAddrish(x.v);
  /** Record a write (dropping older ones it covers); untracked ranges change nothing. */
  const memWrite = (mem: Mem, wr: Write): Mem => {
    if (!tracked(wr.at)) return mem;
    const w = mem.w.filter((x) => !(x.at >= wr.at && x.at + x.len <= wr.at + wr.len));
    w.push(wr);
    let clob = mem.clob;
    if (w.length > MEM_WRITES) {
      // forget the oldest writes that are not saved code addresses; what they covered becomes unknown
      let drop = w.length - MEM_WRITES;
      for (let i = 0; i < w.length - 1 && drop > 0; i++)
        if (!keeps(w[i])) {
          w.splice(i--, 1);
          drop--;
        }
      clob = true;
    }
    return { w, clob };
  };
  /** A write at an unknown offset: every tracked byte may have changed, except saved code addresses. */
  const memClobber = (mem: Mem): Mem => ({ w: mem.w.filter(keeps), clob: true });

  /**
   * Join `inc` into `cur`: the joined state, or null when it is `cur` again. Stacks of different heights (only in the
   * overflow context) are aligned at the top, and what lies below the shorter one becomes unknown.
   */
  const join = (cur: State, inc: State): State | null => {
    const m = Math.min(cur.st.length, inc.st.length);
    const ub = cur.ub || inc.ub || cur.st.length !== inc.st.length;
    let changed = ub !== cur.ub || cur.st.length !== m;
    const st: V[] = new Array(m);
    for (let i = 0; i < m; i++) {
      const v = cur.st[cur.st.length - m + i];
      const j = joinV(v, inc.st[inc.st.length - m + i]);
      if (!sameV(j, v)) changed = true;
      st[i] = j;
    }
    const mem = sameMem(cur.mem, inc.mem) ? cur.mem : joinMem(cur.mem, inc.mem);
    if (!changed && sameMem(mem, cur.mem)) return null;
    return { st, ub, mem };
  };
  /**
   * Memories that differ join to: the writes both have, saved code addresses at the same place merged into sets, and
   * nothing else (unwritten bytes become unknown: clob). A shared write is dropped when, on either side, a newer write
   * that the other side lacks overlaps it, or when two shared writes overlap in a different order. The result does not
   * depend on how often the same state arrives, so the fixpoint converges.
   */
  const joinMem = (cur: Mem, inc: Mem): Mem => {
    const byPlace = new Map<string, number[]>();
    inc.w.forEach((y, i) => {
      const k = `${y.at}/${y.len}`;
      const l = byPlace.get(k);
      if (l) l.push(i);
      else byPlace.set(k, [i]);
    });
    const used = new Set<number>();
    const take = (x: Write, ok: (y: Write) => boolean): number => {
      for (const i of byPlace.get(`${x.at}/${x.len}`) ?? [])
        if (!used.has(i) && ok(inc.w[i])) {
          used.add(i);
          return i;
        }
      return -1;
    };
    // pairs: [cur index, inc index, joined write]
    const pairs: [number, number, Write][] = [];
    cur.w.forEach((x, i) => {
      let k = take(x, (y) => sameWrite(x, y));
      if (k >= 0) pairs.push([i, k, x]);
      else if (keeps(x) && (k = take(x, keeps)) >= 0) pairs.push([i, k, { at: x.at, len: x.len, v: joinV(x.v ?? null, inc.w[k].v ?? null) }]);
    });
    const paired = new Set(pairs.map((p) => p[0]));
    const overlaps = (a: Write, b: Write) => a.at < b.at + b.len && b.at < a.at + a.len;
    const w: Write[] = [];
    for (const [i, k, x] of pairs) {
      let ok = true;
      for (let j = i + 1; ok && j < cur.w.length; j++) if (!paired.has(j) && overlaps(cur.w[j], x)) ok = false;
      for (let j = k + 1; ok && j < inc.w.length; j++) if (!used.has(j) && overlaps(inc.w[j], x)) ok = false;
      for (const [i2, k2, y] of pairs) if (ok && (i2 > i) !== (k2 > k) && i2 !== i && overlaps(x, y)) ok = false;
      if (ok) w.push(x);
    }
    return { w, clob: true };
  };

  /* ---------------------------------------------------------------- memory operations */
  const toOffset = (v: V): number | null => (typeof v === 'bigint' && v < 0x1_0000_0000n ? Number(v) : null);
  const memWriteRange = (mem: Mem, off: V, len: V, wr: (at: number, len: number) => Write): Mem => {
    const o = toOffset(off);
    const l = toOffset(len);
    if (l === 0) return mem;
    if (o === null || l === null) return memClobber(mem);
    return memWrite(mem, wr(o, l));
  };
  const byteOfWrite = (w: Write, choice: bigint | number, p: number): number => {
    const k = p - w.at;
    if (w.src) {
      const q = (choice as number) + k;
      return q < b.length ? b[q] : 0;
    }
    const v = choice as bigint;
    return w.len === 1 ? Number(v & 0xffn) : Number((v >> BigInt(8 * (31 - k))) & 0xffn);
  };
  const mload = (mem: Mem, off: V): V => {
    const o = toOffset(off);
    if (o === null || !inTracked(o)) return null;
    const owner = new Int32Array(32).fill(-1);
    let left = 32;
    for (let k = mem.w.length - 1; k >= 0 && left; k--) {
      const w = mem.w[k];
      const lo = Math.max(o, w.at);
      const hi = Math.min(o + 32, w.at + w.len);
      for (let p = lo; p < hi; p++)
        if (owner[p - o] < 0) {
          owner[p - o] = k;
          left--;
        }
    }
    if (left && mem.clob) return null;
    const k0 = owner[0];
    if (k0 >= 0 && owner.every((k) => k === k0)) {
      const w = mem.w[k0];
      if (!w.src && w.len === 32 && w.at === o) return w.v ?? null;
    }
    const writers = [...new Set(owner)].filter((k) => k >= 0);
    const choices: (bigint | number)[][] = [];
    let combos = 1;
    for (const k of writers) {
      const w = mem.w[k];
      const c = w.src ?? values(w.v ?? null);
      if (!c) return null;
      choices.push(c);
      combos *= c.length;
      if (combos > SET_MAX) return null;
    }
    const out: bigint[] = [];
    setWork.n += combos * 8;
    const pick = new Array<number>(writers.length).fill(0);
    for (let n = 0; n < combos; n++) {
      let r = n;
      for (let j = 0; j < writers.length; j++) {
        pick[j] = r % choices[j].length;
        r = Math.floor(r / choices[j].length);
      }
      let word = 0n;
      for (let p = 0; p < 32; p++) {
        const k = owner[p];
        const byte = k < 0 ? 0 : byteOfWrite(mem.w[k], choices[writers.indexOf(k)][pick[writers.indexOf(k)]], o + p);
        word = (word << 8n) | BigInt(byte);
      }
      out.push(word);
    }
    return setOf(out);
  };

  /* ---------------------------------------------------------------- execution */
  let steps = 0;
  let runs = 0;
  let stoppedBy: 'maxSteps' | 'deadline' | 'maxCells' | undefined;
  /**
   * What the contexts keep (MAX_CELLS): each state's stack items and memory writes, and its key; and the lists of
   * values its sets and code copies hold, once per list (states share them, and they never change): 4 cells per value
   * of a set (a pointer and a BigInt), 1 per code offset a copy came from.
   */
  let cells = 0;
  const counted = new WeakSet<unknown[]>();
  const listCells = (l: unknown[], per: number): number => (counted.has(l) ? 0 : (counted.add(l), per * l.length));
  const cellsOf = (s: State): number => {
    let n = s.st.length + s.mem.w.length + 1;
    for (const v of s.st) if (isSet(v)) n += listCells(v.s, 4);
    for (const w of s.mem.w) {
      const v = w.v ?? null;
      if (w.src) n += listCells(w.src, 1);
      else if (isSet(v)) n += listCells(v.s, 4);
    }
    return n;
  };
  setWork.n = 0;
  /** Past the deadline (or the step budget, checked here as well): stop, and say why. */
  const clock = (): boolean => {
    setWork.n = 0;
    if (steps >= maxSteps + 65_536) stoppedBy ??= 'maxSteps';
    else if (Date.now() >= deadline) stoppedBy ??= 'deadline';
    return !!stoppedBy;
  };
  let overflowed = 0;
  const work: [number, string][] = [];
  let head = 0;

  /**
   * Run a block from state s0: the state after it, the jump's destination and condition, and for a JUMPI the values
   * each edge implies for the stack slots its condition tested; or null if the block halts.
   */
  type Ran = { out: State; target?: V; cond?: V; taken?: [number, bigint][]; fall?: [number, bigint][] };
  const run = (shape: Shape, s0: State): Ran | null => {
    const st = s0.st.slice();
    const ub = s0.ub;
    let mem = s0.mem;
    // Each value's identity (DUP and SWAP keep it), and what ISZERO and EQ-with-a-constant computed from which.
    let fresh = 0;
    const ids: number[] = st.map(() => ++fresh);
    const defs = new Map<number, { iszero: number } | { eq: number; k: bigint }>();
    const need = (n: number): boolean => {
      if (st.length >= n) return true;
      if (!ub) return false; // stack underflow: the EVM halts
      while (st.length < n) {
        st.unshift(null);
        ids.unshift(++fresh);
      }
      return true;
    };
    let target: V | undefined;
    let cond: V | undefined;
    let condId = 0;
    for (let i = shape.idx; i < shape.idx + shape.count; i++) {
      const ins = instrs[i];
      const op = ins.op;
      steps++;
      // the clock inside a block too (one block can be 24,000 instructions, each over a set of 1,024 values)
      if (((steps & 255) === 0 || setWork.n > 8192) && clock()) return null;
      if (op >= 0x5f && op <= 0x7f) {
        if (st.length >= STACK_LIMIT) return null;
        st.push(op === 0x5f ? 0n : BigInt(`0x${ins.push}`));
        ids.push(++fresh);
        continue;
      }
      if (op >= 0x80 && op <= 0x8f) {
        const n = op - 0x7f;
        if (!need(n) || st.length >= STACK_LIMIT) return null;
        st.push(st[st.length - n]);
        ids.push(ids[ids.length - n]);
        continue;
      }
      if (op >= 0x90 && op <= 0x9f) {
        const n = op - 0x8f;
        if (!need(n + 1)) return null;
        const top = st.length - 1;
        [st[top], st[top - n]] = [st[top - n], st[top]];
        [ids[top], ids[top - n]] = [ids[top - n], ids[top]];
        continue;
      }
      if (!DEFINED[op] || op === 0xfe) return null;
      const pops = POPS[op];
      if (!need(pops)) return null;
      const args: V[] = [];
      const argIds: number[] = [];
      for (let k = 0; k < pops; k++) {
        args.push(st.pop()!);
        argIds.push(ids.pop()!);
      }
      let out: V = null;
      const outId = ++fresh;
      if (op === 0x15) defs.set(outId, { iszero: argIds[0] });
      else if (op === 0x14 && typeof args[0] === 'bigint' && typeof args[1] !== 'bigint') defs.set(outId, { eq: argIds[1], k: args[0] });
      else if (op === 0x14 && typeof args[1] === 'bigint' && typeof args[0] !== 'bigint') defs.set(outId, { eq: argIds[0], k: args[1] });
      if (op === 0x57) condId = argIds[1];
      if ((op >= 0x01 && op <= 0x0b) || (op >= 0x10 && op <= 0x1e)) out = absOp(op, args);
      else
        switch (op) {
          case 0x38: out = codeLen; break; // CODESIZE
          case 0x58: out = BigInt(ins.pc); break; // PC
          case 0x51: out = mload(mem, args[0]); break;
          case 0x52: case 0x53: { // MSTORE, MSTORE8
            const o = toOffset(args[0]);
            mem = o === null ? memClobber(mem) : memWrite(mem, { at: o, len: op === 0x52 ? 32 : 1, v: args[1] });
            break;
          }
          case 0x39: { // CODECOPY(dst, src, len)
            const src = values(args[1]);
            const l = toOffset(args[2]);
            const exact = src && l !== null && l <= CODECOPY_MAX && src.every((x) => x < 0x1_0000_0000n);
            mem = memWriteRange(mem, args[0], args[2], (o, n) => (exact ? { at: o, len: n, src: src!.map(Number) } : { at: o, len: n, v: null }));
            break;
          }
          case 0x37: case 0x3e: case 0x5e: // CALLDATACOPY, RETURNDATACOPY, MCOPY: (dst, src, len)
            mem = memWriteRange(mem, args[0], args[2], (o, n) => ({ at: o, len: n, v: null }));
            break;
          case 0x3c: // EXTCODECOPY(addr, dst, src, len)
            mem = memWriteRange(mem, args[1], args[3], (o, n) => ({ at: o, len: n, v: null }));
            break;
          case 0xf1: case 0xf2: // CALL, CALLCODE: (gas, addr, value, in, inLen, out, outLen)
            mem = memWriteRange(mem, args[5], args[6], (o, n) => ({ at: o, len: n, v: null }));
            break;
          case 0xf4: case 0xfa: // DELEGATECALL, STATICCALL: (gas, addr, in, inLen, out, outLen)
            mem = memWriteRange(mem, args[4], args[5], (o, n) => ({ at: o, len: n, v: null }));
            break;
          case 0x56: target = args[0]; break;
          case 0x57: target = args[0]; cond = args[1]; break;
        }
      if (PUSHES[op]) {
        if (st.length >= STACK_LIMIT) return null;
        st.push(out);
        ids.push(outId);
      }
    }
    const r: Ran = { out: { st, ub, mem }, target, cond };
    if (shape.end === 'jumpi' && typeof cond !== 'bigint') {
      // Taken: cond != 0, so ISZERO(x) means x = 0 and EQ(x, k) means x = k. Not taken: cond = 0, so x = 0 for cond x,
      // x = k for ISZERO(EQ(x, k)), x = 0 for ISZERO(ISZERO(x)).
      const slotsOf = (id: number, v: bigint): [number, bigint][] => ids.flatMap((x, i) => (x === id ? [[i, v] as [number, bigint]] : []));
      const d = defs.get(condId);
      if (d && 'iszero' in d) r.taken = slotsOf(d.iszero, 0n);
      else if (d && 'eq' in d) r.taken = slotsOf(d.eq, d.k);
      const fall = slotsOf(condId, 0n);
      if (d && 'iszero' in d) {
        const inner = defs.get(d.iszero);
        if (inner && 'eq' in inner) fall.push(...slotsOf(inner.eq, inner.k));
        else if (inner && 'iszero' in inner) fall.push(...slotsOf(inner.iszero, 0n));
      }
      if (fall.length) r.fall = fall;
    }
    return r;
  };
  /** The state on one edge of a JUMPI, with what the edge implies for the tested slots. */
  const refine = (s: State, facts: [number, bigint][] | undefined): State => {
    if (!facts?.length) return s;
    const st = s.st.slice();
    for (const [i, v] of facts) st[i] = v;
    return { st, ub: s.ub, mem: s.mem };
  };

  /**
   * Recursion: a return site (a JUMPDEST right after a JUMP) three times on the stack, evenly spaced, with the same
   * code addresses in the two frames between the copies (a function that called itself twice from the same place).
   * Solidity's shared epilogues also put one address on the stack several times, but with different frames between.
   * Drop one frame, the stack between the two topmost copies: the state then looks like recursion depth two, which
   * reaches the same blocks and edges, so the contexts stop growing with the depth. Not in code that returns through
   * memory: Vyper never recurses, and the frames it pushes hold memory offsets that may look like return sites.
   */
  const returnSite = new Uint8Array(b.length + 1);
  for (let i = 1; i < instrs.length; i++) if (instrs[i].op === 0x5b && instrs[i - 1].op === 0x56) returnSite[instrs[i].pc] = 1;
  const foldRecursion = (s: State): State => {
    if (allMemory) return s;
    let st = s.st;
    const sameFrame = (a: number, b: number, n: number) => {
      for (let k = 0; k < n; k++) {
        const x = st[a + k];
        const y = st[b + k];
        if (isAddr(x) || isAddr(y) ? x !== y : false) return false;
      }
      return true;
    };
    for (;;) {
      const at = new Map<bigint, number[]>();
      let fold: number[] | undefined;
      for (let i = st.length - 1; i >= 0 && !fold; i--) {
        const v = st[i];
        if (!isAddr(v) || !returnSite[Number(v)]) continue;
        const l = at.get(v);
        if (!l) at.set(v, [i]);
        else if (l.push(i) >= 3) {
          const [p1, p2, p3] = l.slice(-3);
          if (p1 - p2 === p2 - p3 && sameFrame(p2 + 1, p3 + 1, p1 - p2 - 1)) fold = [p1, p2];
        }
      }
      if (!fold) return st === s.st ? s : { st, ub: s.ub, mem: s.mem };
      const [top, below] = fold; // the two topmost copies
      st = [...st.slice(0, below + 1), ...st.slice(top + 1)];
    }
  };

  // The last state enqueue folded and keyed: a jump's successors (up to 1,024) all get the same state, so that is done
  // once per jump, not once per successor.
  let lastIn: State | null = null;
  let lastFolded: State | null = null;
  let lastKey = '';
  const enqueue = (from: Info | null, to: number, s: State, orphan: boolean) => {
    if (stoppedBy) return;
    if (from) from.succ.add(to);
    let x = info.get(to);
    if (x && orphan && !x.orphan) return; // an orphan path reached analyzed code: it adds an edge, not a context
    if (!x) {
      x = { ctx: new Map(), queued: new Set(), heights: new Map(), succ: new Set(), targets: new Set(), bad: new Set(), unresolved: false, orphan, overflow: false };
      info.set(to, x);
    }
    // A block that ends the execution (REVERT, RETURN, ...) needs one visit: nothing after it depends on its state.
    const sh = shapeAt(to);
    if (sh.end !== 'jump' && sh.end !== 'jumpi' && sh.end !== 'fallthrough') {
      if (!x.ctx.size) {
        x.ctx.set('', s);
        cells += cellsOf(s);
        work.push([to, '']);
      }
      return;
    }
    if (s !== lastIn) {
      lastIn = s;
      lastFolded = foldRecursion(s);
      lastKey = keyOf(lastFolded);
    }
    s = lastFolded!;
    // The same code addresses at the same depths, at more than MAX_HEIGHTS stack heights: a loop that pushes or pops
    // an unknown number of times (Vyper 0.2 copies dynamic values through the stack). Those states share a context,
    // aligned at the top of the stack.
    let key = lastKey;
    if (!x.ctx.has(key)) {
      const shape = key.slice(heightPrefix(s).length);
      let hs = x.heights.get(shape);
      if (!hs) x.heights.set(shape, (hs = new Set()));
      hs.add(s.st.length);
      if (hs.size > MAX_HEIGHTS) key = `h*${shape}`;
    }
    // Past maxContexts full contexts, states that share their 2 innermost code addresses share a context, then
    // their innermost one, then only the places of their code addresses, and in the end all of them.
    if (!x.ctx.has(key) && x.ctx.size >= maxContexts) {
      for (let level = 1; level <= 4 && !x.ctx.has(key) && x.ctx.size >= level * maxContexts; level++)
        key = level === 4 ? '*' : `~${3 - level}|${keyOf(s, 3 - level)}`;
      if (!x.overflow) {
        x.overflow = true;
        overflowed++;
      }
    }
    const cur = x.ctx.get(key);
    let next = s;
    if (cur) {
      const j = join(cur, s);
      if (!j) return;
      next = j;
    }
    x.ctx.set(key, next);
    // a new context keeps its key too; a joined state replaces the one it had
    cells += cur ? cellsOf(next) - cellsOf(cur) : cellsOf(next) + (key.length >> 3);
    if (cells > MAX_CELLS) stoppedBy = 'maxCells';
    if (!x.queued.has(key)) {
      x.queued.add(key);
      work.push([to, key]);
    }
  };

  const drain = () => {
    while (head < work.length) {
      if (stoppedBy) return;
      if (steps >= maxSteps) {
        stoppedBy = 'maxSteps';
        return;
      }
      // the clock every 64 block runs, and sooner after costly ones (their successors are charged to setWork below)
      if (((++runs & 63) === 0 || setWork.n > 8192) && clock()) return;
      const [start, key] = work[head++];
      if (head > 4096 && head * 2 > work.length) {
        work.splice(0, head);
        head = 0;
      }
      const x = info.get(start)!;
      x.queued.delete(key);
      const shape = shapeAt(start);
      const r = run(shape, x.ctx.get(key)!);
      if (stoppedBy) return;
      if (!r) continue;
      // A return through a Vyper 0.1/0.2 slot (PUSH slot MLOAD JUMP) consumes the saved address: forget it, or every
      // stale return address left in memory would multiply the contexts of all the code that runs later.
      const slot = shape.end === 'jump' ? retSlotOf(shape) : -1;
      if (slot >= 0) r.out.mem = memWrite(r.out.mem, { at: slot, len: 32, v: null });
      if (shape.end === 'fallthrough') enqueue(x, shape.next, r.out, x.orphan);
      else if (shape.end === 'jump' || shape.end === 'jumpi') {
        const always = typeof r.cond === 'bigint' && r.cond !== 0n;
        const never = shape.end === 'jumpi' && r.cond === 0n;
        if (!never) {
          const ts = values(r.target ?? null);
          if (!ts) x.unresolved = true;
          else {
            const taken = refine(r.out, r.taken);
            for (const t of ts) {
              if (t < codeLen && jumpdests.has(Number(t))) {
                x.targets.add(Number(t));
                enqueue(x, Number(t), taken, x.orphan);
                // each of up to 1,024 successors joins a state as deep as the stack: the clock between them too
                setWork.n += taken.st.length + 16;
                if (setWork.n > 8192 && clock()) return;
              } else x.bad.add(t > 0xffff_ffffn ? 0xffff_ffff : Number(t));
            }
          }
        }
        if (shape.end === 'jumpi' && !always) enqueue(x, shape.next, refine(r.out, r.fall), x.orphan);
      }
    }
  };

  enqueue(null, 0, { st: [], ub: false, mem: { w: [], clob: false } }, false);
  drain();

  // Unresolved jumps: explore the JUMPDESTs they might reach (before the metadata) from an unknown state.
  if (!stoppedBy && [...info.values()].some((x) => x.unresolved)) {
    const limit = metadataStart ?? b.length;
    for (const d of [...jumpdests].sort((p, q) => p - q)) {
      if (d >= limit || info.has(d)) continue;
      enqueue(null, d, { st: [], ub: true, mem: { w: [], clob: true } }, true);
      drain();
      if (stoppedBy) break;
    }
  }

  /* ---------------------------------------------------------------- the graph */
  const blocks = new Map<number, Block>();
  const unresolved: number[] = [];
  let contexts = 0;
  for (const start of [...info.keys()].sort((p, q) => p - q)) {
    const x = info.get(start)!;
    const sh = shapeAt(start);
    const list = instrs.slice(sh.idx, sh.idx + sh.count);
    const last = list.length ? list[list.length - 1].pc : start;
    const targets = [...x.targets].sort((p, q) => p - q);
    const fall = sh.end === 'fallthrough' || sh.end === 'jumpi' ? sh.next : -1;
    const succ = fall >= 0 && x.succ.has(fall) && !x.targets.has(fall) ? [...targets, fall] : targets;
    const blk: Block = { start, last, instrs: list, end: sh.end, succ, preds: [], targets, contexts: x.ctx.size };
    if (x.bad.size) blk.badTargets = [...x.bad].sort((p, q) => p - q);
    if (x.orphan) blk.orphan = true;
    if (sh.end === 'jump' || sh.end === 'jumpi') {
      const src = jumpSource(list);
      blk.jumpFrom = src.from;
      if (src.slot !== undefined) blk.slot = src.slot;
      if (x.unresolved) unresolved.push(last);
    }
    contexts += x.ctx.size;
    blocks.set(start, blk);
  }
  for (const blk of blocks.values()) for (const s of blk.succ) blocks.get(s)?.preds.push(blk.start);
  for (const blk of blocks.values()) blk.preds.sort((p, q) => p - q);

  return {
    blocks,
    jumpdests,
    unresolved,
    complete: !stoppedBy,
    metadataStart,
    stats: { steps, contexts, overflowed, ms: Date.now() - t0, cells, ...(stoppedBy ? { stoppedBy } : {}) },
  };
}

/**
 * Where a block's jump destination comes from, by running the block on symbolic entry slots: pushed here, an entry
 * slot (n items from the top when the block began), loaded from memory, or computed.
 */
function jumpSource(list: Instr[]): { from: 'push' | 'stack' | 'memory' | 'computed'; slot?: number } {
  type S = { k: 'push' } | { k: 'slot'; n: number } | { k: 'memory' } | { k: 'computed' };
  const st: S[] = [];
  let below = 0; // entry slots materialized so far
  const get = (depth: number): S => {
    while (st.length < depth) st.unshift({ k: 'slot', n: below++ });
    return st[st.length - depth];
  };
  const last = list[list.length - 1];
  for (const ins of list) {
    const op = ins.op;
    if (ins === last) {
      const t = get(1);
      if (t.k === 'slot') return { from: 'stack', slot: t.n };
      return { from: t.k === 'push' ? 'push' : t.k };
    }
    if (op >= 0x5f && op <= 0x7f) st.push({ k: 'push' });
    else if (op >= 0x80 && op <= 0x8f) st.push(get(op - 0x7f));
    else if (op >= 0x90 && op <= 0x9f) {
      const n = op - 0x8f;
      get(n + 1);
      const top = st.length - 1;
      [st[top], st[top - n]] = [st[top - n], st[top]];
    } else {
      const pops = POPS[op];
      get(pops);
      const args = st.splice(st.length - pops, pops);
      if (PUSHES[op]) {
        // constants folded from pushes are still "push" (a computed tag), a load is "memory"
        if (op === 0x51) st.push({ k: 'memory' });
        else if (op === 0x58) st.push({ k: 'push' });
        else st.push(args.length && args.every((a) => a.k === 'push') ? { k: 'push' } : { k: 'computed' });
      }
    }
  }
  return { from: 'computed' };
}
