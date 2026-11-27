/**
 * The decompiler's intermediate representation: symbolic values (expression trees over the EVM's operations, built
 * with constant folding and a few canonical rewrites) and statements (what a lifted function does, in order).
 *
 * Values are immutable trees that may share subtrees (a DUP copies a reference, not a tree). A value that must be
 * printed once and referred to by name (used more than once, a read that a later write would change, a side effect)
 * gets `nm`, a number the renderer turns into v0, v1, ...; every non-constant value created while a function is
 * lifted also leaves a `def` placeholder statement where it was created (see `onCreate`), so a name can be defined at
 * the point the value was computed, which is before every use on every path.
 *
 * Everything is total: folding follows the EVM exactly (division by zero is 0, shifts past 255 are 0, ...), and no
 * function here throws on any input.
 */

export const M256 = (1n << 256n) - 1n;
export const SIGN = 1n << 255n;
export const ADDR_MASK = (1n << 160n) - 1n;

/* ------------------------------------------------------------------ opcodes used by name */

export const ADD = 0x01, MUL = 0x02, SUB = 0x03, DIV = 0x04, SDIV = 0x05, MOD = 0x06, SMOD = 0x07, ADDMOD = 0x08, MULMOD = 0x09, EXP = 0x0a, SIGNEXTEND = 0x0b;
export const LT = 0x10, GT = 0x11, SLT = 0x12, SGT = 0x13, EQ = 0x14, ISZERO = 0x15, AND = 0x16, OR = 0x17, XOR = 0x18, NOT = 0x19, BYTE = 0x1a, SHL = 0x1b, SHR = 0x1c, SAR = 0x1d, CLZ = 0x1e;
export const KECCAK = 0x20, ADDRESS = 0x30, BALANCE = 0x31, ORIGIN = 0x32, CALLER = 0x33, CALLVALUE = 0x34, CALLDATALOAD = 0x35, CALLDATASIZE = 0x36, CALLDATACOPY = 0x37;
export const CODESIZE = 0x38, CODECOPY = 0x39, GASPRICE = 0x3a, EXTCODESIZE = 0x3b, EXTCODECOPY = 0x3c, RETURNDATASIZE = 0x3d, RETURNDATACOPY = 0x3e, EXTCODEHASH = 0x3f;
export const BLOCKHASH = 0x40, COINBASE = 0x41, TIMESTAMP = 0x42, NUMBER = 0x43, PREVRANDAO = 0x44, GASLIMIT = 0x45, CHAINID = 0x46, SELFBALANCE = 0x47, BASEFEE = 0x48, BLOBHASH = 0x49, BLOBBASEFEE = 0x4a;
export const POP = 0x50, MLOAD = 0x51, MSTORE = 0x52, MSTORE8 = 0x53, SLOAD = 0x54, SSTORE = 0x55, JUMP = 0x56, JUMPI = 0x57, PC = 0x58, MSIZE = 0x59, GAS = 0x5a, JUMPDEST = 0x5b;
export const TLOAD = 0x5c, TSTORE = 0x5d, MCOPY = 0x5e, PUSH0 = 0x5f;
export const CREATE = 0xf0, CALL = 0xf1, CALLCODE = 0xf2, RETURN = 0xf3, DELEGATECALL = 0xf4, CREATE2 = 0xf5, STATICCALL = 0xfa, REVERT = 0xfd, INVALID = 0xfe, SELFDESTRUCT = 0xff;

/* ------------------------------------------------------------------ values */

/** nm: the value's name (see above); dp: its depth (nesting levels), set when it is created. */
type Named = { nm?: number; dp?: number };
/** A constant. `lit` marks one pushed by a PUSH instruction (a jump target or return address can only be that). */
export type C = Named & { t: 'c'; v: bigint; lit?: true };
/** A pure operation (ADD .. SAR, CLZ, BLOCKHASH, BLOBHASH): a[0] is the value that was on top of the stack. */
export type O = Named & { t: 'o'; op: number; a: Expr[] };
/** A value fixed for the whole call: msg.sender, msg.value, block.timestamp, ... (and GAS, printed msg.gas). */
export type Env = Named & { t: 'env'; op: number };
/** CALLDATALOAD(a). */
export type Cd = Named & { t: 'cd'; a: Expr };
/** A read of state that a later write may change: SLOAD, TLOAD, BALANCE, EXTCODESIZE, EXTCODEHASH, SELFBALANCE, RETURNDATASIZE, MSIZE. */
export type Rd = Named & { t: 'rd'; op: number; a: Expr[] };
/** Memory the decompiler could not explain: MEM[a] (32 bytes), or the region MEM[a : a + n]. */
export type MemR = Named & { t: 'mem'; a: Expr; n: Expr | null };
/** keccak256 of known 32-byte words (w), or of a memory region it could not explain (r). */
export type Sha = Named & { t: 'sha'; w: Expr[] | null; r: MemR | null };
/** n bytes (1..32) of this contract's code at a symbolic offset, as a number (a jump table read with CODECOPY). */
export type CodeB = Named & { t: 'code'; a: Expr; n: number };
/** The 32 bytes of return data at byte offset a of the external call s. */
export type RetW = Named & { t: 'ret'; s: Stmt; a: Expr };
/** Result i of a statement: the success flag of a call, the address CREATE returned, a private function's result. */
export type Res = Named & { t: 'res'; s: Stmt; i: number };
/** A variable assigned on several paths (a value that differs where control flow joins, or a loop variable). */
export type Var = Named & { t: 'var'; id: number };
/** Argument i of a private function. */
export type Arg = Named & { t: 'arg'; i: number };
/** In a function analyzed on its own: i = -1 is its return address, i >= 0 the caller's stack item i below it. */
export type Mark = Named & { t: 'mark'; i: number };
/** Unknown (abstract interpretation joined values that differ). */
export type Top = Named & { t: 'top' };

export type Expr = C | O | Env | Cd | Rd | MemR | Sha | CodeB | RetW | Res | Var | Arg | Mark | Top;

/* ------------------------------------------------------------------ statements */

/** What a consumer of memory (RETURN, REVERT, LOG, a call's input) found there. */
export type Data =
  | { k: 'words'; w: Expr[]; n: number; pre?: bigint | null } // pre: a 4-byte prefix (selector) before the words
  | { k: 'copy'; of: 'calldata' | 'returndata'; n: Expr } // exactly msg.data / the last call's return data
  | { k: 'region'; a: Expr; n: Expr }; // MEM[a : a + n]

/** Where a memory copy's bytes come from. */
export type Src =
  | { k: 'calldata'; off: Expr }
  | { k: 'code'; off: Expr }
  | { k: 'returndata'; off: Expr; call: Stmt | null }
  | { k: 'extcode'; addr: Expr; off: Expr }
  | { k: 'memory'; off: Expr };

/** A decoded revert reason. */
export type Why = { k: 'error'; msg: string } | { k: 'panic'; code: bigint } | { k: 'custom'; sel: bigint; args: Expr[] };

export type Stmt =
  | { k: 'def'; e: Expr; pc: number }
  | { k: 'set'; v: Var; e: Expr; pc: number }
  | { k: 'sstore'; slot: Expr; val: Expr; pc: number; transient?: boolean }
  | { k: 'mstore'; a: Expr; val: Expr; n: 1 | 32; pc: number }
  | { k: 'mcopy'; a: Expr; n: Expr; src: Src; pc: number }
  | { k: 'log'; topics: Expr[]; data: Data; pc: number }
  | { k: 'call'; op: number; gas: Expr; to: Expr; value: Expr | null; input: Data; outs: (Expr | null)[]; ok: Res | null; pc: number }
  | { k: 'create'; op: number; value: Expr; input: Data; salt: Expr | null; res: Res | null; pc: number }
  | { k: 'icall'; fn: number; args: Expr[]; res: Res[]; pc: number }
  | { k: 'require'; cond: Expr; why: Why | null; data: Data | null; pc: number; note?: string }
  | { k: 'if'; cond: Expr; then: Stmt[]; else: Stmt[] | null; pc: number }
  | { k: 'while'; cond: Expr | null; body: Stmt[]; pc: number }
  | { k: 'break'; pc: number }
  | { k: 'continue'; pc: number }
  | { k: 'return'; data: Data; pc: number }
  | { k: 'ret'; vals: Expr[]; pc: number }
  | { k: 'revert'; data: Data; why: Why | null; pc: number }
  | { k: 'stop'; pc: number }
  | { k: 'invalid'; op: number; pc: number; why?: string }
  | { k: 'selfdestruct'; to: Expr; pc: number }
  | { k: 'dispatch'; sel: bigint; pc: number }
  | { k: 'goto'; to: number; pc: number }
  | { k: 'label'; id: number; pc: number }
  | { k: 'note'; text: string; pc: number | null };

/* ------------------------------------------------------------------ creation hook */

/**
 * Called with every non-constant value created while it is set: the lifter points it at the statement list being
 * written, so each value leaves a `def` placeholder where it was computed. Unset (null) during abstract
 * interpretation and rendering.
 */
let onCreate: ((e: Expr) => void) | null = null;
export function setOnCreate(f: ((e: Expr) => void) | null): ((e: Expr) => void) | null {
  const prev = onCreate;
  onCreate = f;
  return prev;
}

/**
 * The deepest expression kept: one nested deeper is an unknown instead (printed ?), and the decompiler says so
 * (`depthCut` counts them while statements are written). Compiled code stays far below it (its expressions are tens of
 * levels deep); 24 KB of crafted code can nest 24,000 levels (CALLDATALOAD(CALLDATALOAD(...))), past what the
 * recursive walks over values (the printer's above all, five frames a level) can take on a thread's stack, and the
 * whole result was lost to a stack overflow.
 */
export const MAX_DEPTH = 512;
export const depthCut = { n: 0 };
const depthOf = (e: Expr): number => e.dp ?? 0;
function born<T extends Expr>(e: T): T {
  let d = 0;
  switch (e.t) {
    case 'o':
    case 'rd':
      for (const x of e.a) if (depthOf(x) > d) d = depthOf(x);
      break;
    case 'cd':
    case 'code':
    case 'ret':
      d = depthOf(e.a);
      break;
    case 'mem':
      d = Math.max(depthOf(e.a), e.n ? depthOf(e.n) : 0);
      break;
    case 'sha':
      if (e.w) for (const x of e.w) d = Math.max(d, depthOf(x));
      else if (e.r) d = depthOf(e.r);
      break;
  }
  if (d >= MAX_DEPTH) {
    if (onCreate) depthCut.n++;
    return top() as unknown as T;
  }
  e.dp = d + 1;
  if (onCreate) onCreate(e);
  return e;
}

/**
 * Values named during a trial run (a loop's body lifted once to see which values change): they compare as named
 * without being marked for good.
 */
let trialNamed: WeakSet<Expr> | null = null;
export function setTrialNamed(s: WeakSet<Expr> | null): WeakSet<Expr> | null {
  const prev = trialNamed;
  trialNamed = s;
  return prev;
}
export const isNamed = (e: Expr): boolean => e.nm !== undefined || (trialNamed !== null && trialNamed.has(e));

/* ------------------------------------------------------------------ constructors */

const C0: C = { t: 'c', v: 0n };
const C1: C = { t: 'c', v: 1n };
export const c = (v: bigint): C => (v === 0n ? C0 : v === 1n ? C1 : { t: 'c', v: v & M256 });
export const lit = (v: bigint): C => ({ t: 'c', v: v & M256, lit: true });
export const env = (op: number): Env => born({ t: 'env', op });
export const top = (): Top => ({ t: 'top' });
export const mark = (i: number): Mark => ({ t: 'mark', i });
export const arg = (i: number): Arg => ({ t: 'arg', i });
export const isC = (e: Expr): e is C => e.t === 'c';
export const isConst = (e: Expr, v: bigint): boolean => e.t === 'c' && e.v === v;

const toS = (x: bigint): bigint => (x & SIGN ? x - (1n << 256n) : x);
const fromS = (x: bigint): bigint => x & M256;
export function bitlen(v: bigint): number {
  return v === 0n ? 0 : v.toString(2).length;
}
function modpow(b: bigint, e: bigint): bigint {
  let r = 1n;
  b &= M256;
  while (e > 0n) {
    if (e & 1n) r = (r * b) & M256;
    b = (b * b) & M256;
    e >>= 1n;
  }
  return r;
}
/** x is 2^k - 1 for some k (k >= 1): returns k, else 0. */
export function lowMaskBits(x: bigint): number {
  if (x <= 0n || (x & (x + 1n)) !== 0n) return 0;
  return bitlen(x);
}
/** x is 2^k: returns k, else -1. */
export function pow2(x: bigint): number {
  if (x <= 0n || (x & (x - 1n)) !== 0n) return -1;
  return bitlen(x) - 1;
}

/** The EVM's result of a pure operation on constants (null for opcodes that are not pure operations). */
export function fold(op: number, v: bigint[]): bigint | null {
  const a = v[0] ?? 0n;
  const b = v[1] ?? 0n;
  const m = v[2] ?? 0n;
  switch (op) {
    case ADD:
      return (a + b) & M256;
    case MUL:
      return (a * b) & M256;
    case SUB:
      return (a - b) & M256;
    case DIV:
      return b === 0n ? 0n : a / b;
    case SDIV: {
      if (b === 0n) return 0n;
      const x = toS(a);
      const y = toS(b);
      if (x === -(1n << 255n) && y === -1n) return a;
      return fromS(x / y);
    }
    case MOD:
      return b === 0n ? 0n : a % b;
    case SMOD: {
      if (b === 0n) return 0n;
      return fromS(toS(a) % toS(b));
    }
    case ADDMOD:
      return m === 0n ? 0n : (a + b) % m;
    case MULMOD:
      return m === 0n ? 0n : (a * b) % m;
    case EXP:
      return modpow(a, b);
    case SIGNEXTEND: {
      if (a >= 31n) return b;
      const bits = 8n * (a + 1n);
      const mask = (1n << bits) - 1n;
      const x = b & mask;
      return x & (1n << (bits - 1n)) ? x | (M256 ^ mask) : x;
    }
    case LT:
      return a < b ? 1n : 0n;
    case GT:
      return a > b ? 1n : 0n;
    case SLT:
      return toS(a) < toS(b) ? 1n : 0n;
    case SGT:
      return toS(a) > toS(b) ? 1n : 0n;
    case EQ:
      return a === b ? 1n : 0n;
    case ISZERO:
      return a === 0n ? 1n : 0n;
    case AND:
      return a & b;
    case OR:
      return a | b;
    case XOR:
      return a ^ b;
    case NOT:
      return M256 ^ a;
    case BYTE:
      return a < 32n ? (b >> (8n * (31n - a))) & 0xffn : 0n;
    case SHL:
      return a < 256n ? (b << a) & M256 : 0n;
    case SHR:
      return a < 256n ? b >> a : 0n;
    case SAR:
      if (a >= 256n) return b & SIGN ? M256 : 0n;
      return fromS(toS(b) >> a);
    case CLZ:
      return BigInt(256 - bitlen(a));
  }
  return null;
}

/** Upper bound of the bit width of a value (256 when unknown). */
export function bits(e: Expr, depth = 0): number {
  if (depth > 24) return 256;
  switch (e.t) {
    case 'c':
      return bitlen(e.v);
    case 'env':
      return e.op === CALLER || e.op === ORIGIN || e.op === ADDRESS || e.op === COINBASE ? 160 : 256;
    case 'code':
      return 8 * e.n;
    case 'o': {
      const [x, y] = e.a;
      switch (e.op) {
        case LT:
        case GT:
        case SLT:
        case SGT:
        case EQ:
        case ISZERO:
          return 1;
        case AND:
          return Math.min(bits(x, depth + 1), bits(y, depth + 1));
        case OR:
        case XOR:
          return Math.max(bits(x, depth + 1), bits(y, depth + 1));
        case SHR:
          return x.t === 'c' ? Math.max(0, bits(y, depth + 1) - Number(x.v > 256n ? 256n : x.v)) : 256;
        case SHL:
          return x.t === 'c' && x.v < 256n ? Math.min(256, bits(y, depth + 1) + Number(x.v)) : 256;
        case BYTE:
          return 8;
        case DIV:
          return bits(x, depth + 1);
        case MOD:
          return Math.min(bits(x, depth + 1), bits(y, depth + 1));
        case ADD:
          return Math.min(256, Math.max(bits(x, depth + 1), bits(y, depth + 1)) + 1);
        case MUL:
          return Math.min(256, bits(x, depth + 1) + bits(y, depth + 1));
        case CLZ:
          return 9;
      }
      return 256;
    }
    default:
      return 256;
  }
}

const isSelPattern = (e: Expr): boolean => e.t === 'o' && e.op === SHR && isConst(e.a[0], 224n) && e.a[1].t === 'cd' && isConst(e.a[1].a, 0n);
/** The function selector as the code computes it: calldata[0:4] as a number, SHR(224, CALLDATALOAD(0)) after folding. */
export const isSelector = isSelPattern;

/**
 * A pure operation, folded when every operand is a constant and rewritten into a canonical form otherwise:
 * constants second in commutative operations, DIV/MUL by 2^(8k) as shifts, masks that change nothing dropped,
 * nested constant additions and masks combined, double negations removed. `sel` folds the selector pattern to a
 * known selector (a public function is lifted with the selector its dispatcher compared).
 */
export function op(o: number, a: Expr[]): Expr {
  let allC = true;
  for (const x of a) if (x.t !== 'c') allC = false;
  if (allC) {
    const v = fold(
      o,
      a.map((x) => (x as C).v),
    );
    if (v !== null) return c(v);
  }
  if (knownSel !== null && o === SHR && isConst(a[0], 224n) && a[1].t === 'cd' && isConst(a[1].a, 0n)) return c(knownSel);
  const [x, y] = a;
  switch (o) {
    case ADD: {
      if (x.t === 'c' && y.t !== 'c') return op(ADD, [y, x]);
      if (isConst(y, 0n)) return x;
      if (y.t === 'c' && x.t === 'o' && x.op === ADD && x.a[1].t === 'c') return op(ADD, [x.a[0], c(x.a[1].v + y.v)]);
      if (y.t === 'c' && x.t === 'o' && x.op === SUB && x.a[1].t === 'c') return op(ADD, [x.a[0], c(y.v - x.a[1].v)]);
      break;
    }
    case SUB: {
      if (isConst(y, 0n)) return x;
      if (eq(x, y)) return c(0n);
      if (y.t === 'c' && x.t === 'o' && x.op === ADD && x.a[1].t === 'c') return op(ADD, [x.a[0], c(x.a[1].v - y.v)]);
      // (p + k) - p = k, a common shape of ABI code: end - start; (p + k1) - (p + k2) = k1 - k2
      if (x.t === 'o' && x.op === ADD && x.a[1].t === 'c' && eqPure(x.a[0], y)) return c(x.a[1].v);
      if (x.t === 'o' && x.op === ADD && x.a[1].t === 'c' && y.t === 'o' && y.op === ADD && y.a[1].t === 'c' && eqPure(x.a[0], y.a[0])) return c(x.a[1].v - y.a[1].v);
      break;
    }
    case MUL: {
      if (x.t === 'c' && y.t !== 'c') return op(MUL, [y, x]);
      if (isConst(y, 0n)) return c(0n);
      if (isConst(y, 1n)) return x;
      if (y.t === 'c') {
        const k = pow2(y.v);
        if (k >= 8 && k % 8 === 0) return op(SHL, [c(BigInt(k)), x]);
      }
      break;
    }
    case DIV: {
      if (isConst(y, 1n)) return x;
      if (y.t === 'c') {
        const k = pow2(y.v);
        if (k >= 8 && k % 8 === 0) return op(SHR, [c(BigInt(k)), x]);
      }
      break;
    }
    case AND: {
      if (x.t === 'c' && y.t !== 'c') return op(AND, [y, x]);
      if (isConst(y, 0n)) return c(0n);
      if (isConst(y, M256)) return x;
      if (y.t === 'c' && x.t === 'o' && x.op === AND && x.a[1].t === 'c') return op(AND, [x.a[0], c(x.a[1].v & y.v)]);
      if (y.t === 'c') {
        const k = lowMaskBits(y.v);
        if (k > 0 && bits(x) <= k) return x;
      }
      if (eq(x, y)) return x;
      break;
    }
    case OR:
      if (x.t === 'c' && y.t !== 'c') return op(OR, [y, x]);
      if (isConst(y, 0n)) return x;
      if (eq(x, y)) return x;
      break;
    case XOR:
      if (x.t === 'c' && y.t !== 'c') return op(XOR, [y, x]);
      if (isConst(y, 0n)) return x;
      break;
    case EQ:
      if (x.t === 'c' && y.t !== 'c') return op(EQ, [y, x]);
      if (eq(x, y)) return c(1n);
      break;
    case ISZERO:
      if (x.t === 'o' && x.op === ISZERO && x.a[0].t === 'o' && x.a[0].op === ISZERO) return x.a[0];
      break;
    case NOT:
      if (x.t === 'o' && x.op === NOT) return x.a[0];
      break;
    case SHL:
    case SHR:
      if (isConst(x, 0n)) return y;
      if (x.t === 'c' && x.v >= 256n) return c(0n);
      if (x.t === 'c' && y.t === 'o' && y.op === o && y.a[0].t === 'c') return op(o, [c(x.v + y.a[0].v), y.a[1]]);
      if (o === SHR && x.t === 'c' && bits(y) <= Number(x.v)) return c(0n);
      break;
  }
  return born({ t: 'o', op: o, a });
}

/** While set, SHR(224, CALLDATALOAD(0)) folds to this selector. */
let knownSel: bigint | null = null;
export function setKnownSelector(s: bigint | null): bigint | null {
  const prev = knownSel;
  knownSel = s;
  return prev;
}

/** CALLDATALOAD(a). At or past the end of the call data it reads zeros (Vyper copies from there to clear memory). */
export const cd = (a: Expr): Expr => {
  if ((a.t === 'env' && a.op === CALLDATASIZE) || (a.t === 'o' && a.op === ADD && a.a[0].t === 'env' && a.a[0].op === CALLDATASIZE && a.a[1].t === 'c' && a.a[1].v < 1n << 64n)) return c(0n);
  return born({ t: 'cd', a } as Cd);
};
export const rd = (o: number, a: Expr[]): Rd => born({ t: 'rd', op: o, a });
export const memr = (a: Expr, n: Expr | null): MemR => born({ t: 'mem', a, n });
export const sha = (w: Expr[] | null, r: MemR | null): Sha => born({ t: 'sha', w, r });
export const codeb = (a: Expr, n: number): CodeB => born({ t: 'code', a, n });
export const retw = (s: Stmt, a: Expr): RetW => born({ t: 'ret', s, a });
export const res = (s: Stmt, i: number): Res => born({ t: 'res', s, i });
export const vr = (id: number): Var => ({ t: 'var', id });

/* ------------------------------------------------------------------ comparison, merging, substitution */

/**
 * Structural equality. Named values are equal only to themselves (a name stands for the value at the point it was
 * computed); unnamed reads compare by structure, which is sound because the lifter names every read before a write
 * that could change it. Gives up (false) on trees larger than `budget` nodes.
 */
export function eq(a: Expr, b: Expr, budget = { n: 4096 }): boolean {
  if (a === b) return true;
  if (--budget.n < 0) return false;
  if (a.t !== b.t) return false;
  if (isNamed(a) || isNamed(b)) return false;
  switch (a.t) {
    case 'c':
      return a.v === (b as C).v;
    case 'o': {
      const o = b as O;
      if (a.op !== o.op || a.a.length !== o.a.length) return false;
      for (let i = 0; i < a.a.length; i++) if (!eq(a.a[i], o.a[i], budget)) return false;
      return true;
    }
    case 'env':
      return a.op === (b as Env).op;
    case 'cd':
      return eq(a.a, (b as Cd).a, budget);
    case 'rd': {
      const o = b as Rd;
      if (a.op !== o.op || a.a.length !== o.a.length) return false;
      for (let i = 0; i < a.a.length; i++) if (!eq(a.a[i], o.a[i], budget)) return false;
      return true;
    }
    case 'mem': {
      const o = b as MemR;
      return eq(a.a, o.a, budget) && (a.n === null ? o.n === null : o.n !== null && eq(a.n, o.n, budget));
    }
    case 'sha': {
      const o = b as Sha;
      if (a.w && o.w) {
        if (a.w.length !== o.w.length) return false;
        for (let i = 0; i < a.w.length; i++) if (!eq(a.w[i], o.w[i], budget)) return false;
        return true;
      }
      return !!a.r && !!o.r && eq(a.r, o.r, budget);
    }
    case 'code':
      return a.n === (b as CodeB).n && eq(a.a, (b as CodeB).a, budget);
    case 'ret':
      return a.s === (b as RetW).s && eq(a.a, (b as RetW).a, budget);
    case 'res':
      return a.s === (b as Res).s && a.i === (b as Res).i;
    case 'var':
      return a.id === (b as Var).id;
    case 'arg':
      return a.i === (b as Arg).i;
    case 'mark':
      return a.i === (b as Mark).i;
    case 'top':
      return false; // two unknowns are not known to be equal (identity is checked above)
  }
}

/**
 * Structural equality that looks through names, for values without reads: a name given to a pure value does not
 * change what it is (a read's name does: it stands for the value at the time of the read).
 */
export function eqPure(a: Expr, b: Expr): boolean {
  if (a === b) return true;
  if (eq(a, b)) return true;
  const pure = (x: Expr) => !contains(x, (y) => y.t === 'rd' || y.t === 'mem' || y.t === 'ret' || y.t === 'res' || y.t === 'top' || (y.t === 'sha' && !!y.r));
  if (!pure(a) || !pure(b)) return false;
  const go = (x: Expr, y: Expr, budget: { n: number }): boolean => {
    if (x === y) return true;
    if (--budget.n < 0 || x.t !== y.t) return false;
    switch (x.t) {
      case 'c':
        return x.v === (y as C).v;
      case 'o': {
        const o = y as O;
        return x.op === o.op && x.a.length === o.a.length && x.a.every((z, i) => go(z, o.a[i], budget));
      }
      case 'env':
        return x.op === (y as Env).op;
      case 'cd':
        return go(x.a, (y as Cd).a, budget);
      case 'var':
        return x.id === (y as Var).id;
      case 'arg':
        return x.i === (y as Arg).i;
      case 'mark':
        return x.i === (y as Mark).i;
      case 'code':
        return x.n === (y as CodeB).n && go(x.a, (y as CodeB).a, budget);
      case 'sha':
        return !!x.w && !!(y as Sha).w && x.w.length === (y as Sha).w!.length && x.w.every((z, i) => go(z, (y as Sha).w![i], budget));
      default:
        return false;
    }
  };
  return go(a, b, { n: 2048 });
}

/**
 * The value a join point can use for two structurally equal values that come in on different paths: the shared
 * object when they are the same, else a fresh copy (created at the join, so a name given to it later is defined
 * there and not on one of the paths). null when they differ.
 */
export function mergeEq(a: Expr, b: Expr): Expr | null {
  if (a === b) return a;
  if (!eq(a, b)) return null;
  return copy(a, b);
}
function copy(a: Expr, b: Expr): Expr {
  if (a === b) return a;
  switch (a.t) {
    case 'c':
      return a.lit && (b as C).lit ? lit(a.v) : c(a.v);
    case 'o':
      return born({ t: 'o', op: a.op, a: a.a.map((x, i) => copy(x, (b as O).a[i])) });
    case 'env':
      return env(a.op);
    case 'cd':
      return cd(copy(a.a, (b as Cd).a));
    case 'rd':
      return rd(
        a.op,
        a.a.map((x, i) => copy(x, (b as Rd).a[i])),
      );
    case 'mem': {
      const o = b as MemR;
      return memr(copy(a.a, o.a), a.n && o.n ? copy(a.n, o.n) : null);
    }
    case 'sha': {
      const o = b as Sha;
      if (a.w && o.w)
        return sha(
          a.w.map((x, i) => copy(x, o.w![i])),
          null,
        );
      return sha(null, copy(a.r!, o.r!) as MemR);
    }
    case 'code':
      return codeb(copy(a.a, (b as CodeB).a), a.n);
    case 'ret':
      return retw(a.s, copy(a.a, (b as RetW).a));
    case 'res':
      return res(a.s, a.i);
    default:
      return a;
  }
}

/**
 * Rebuild e bottom-up, replacing every node for which f returns a value (constructors fold again). Sharing is kept:
 * a subtree used twice is rebuilt once.
 */
export function subst(e: Expr, f: (x: Expr) => Expr | undefined, memo = new Map<Expr, Expr>()): Expr {
  const hit = memo.get(e);
  if (hit) return hit;
  const r0 = f(e);
  if (r0 !== undefined) {
    memo.set(e, r0);
    return r0;
  }
  let r: Expr = e;
  switch (e.t) {
    case 'o': {
      const a = e.a.map((x) => subst(x, f, memo));
      if (a.some((x, i) => x !== e.a[i])) r = op(e.op, a);
      break;
    }
    case 'cd': {
      const a = subst(e.a, f, memo);
      if (a !== e.a) r = cd(a);
      break;
    }
    case 'rd': {
      const a = e.a.map((x) => subst(x, f, memo));
      if (a.some((x, i) => x !== e.a[i])) r = rd(e.op, a);
      break;
    }
    case 'mem': {
      const a = subst(e.a, f, memo);
      const n = e.n ? subst(e.n, f, memo) : null;
      if (a !== e.a || n !== e.n) r = memr(a, n);
      break;
    }
    case 'sha': {
      if (e.w) {
        const w = e.w.map((x) => subst(x, f, memo));
        if (w.some((x, i) => x !== e.w![i])) r = sha(w, null);
      } else if (e.r) {
        const m = subst(e.r, f, memo);
        if (m !== e.r) r = m.t === 'mem' ? sha(null, m) : e;
      }
      break;
    }
    case 'code': {
      const a = subst(e.a, f, memo);
      if (a !== e.a) r = codeFold ? codeFold(a, e.n) : codeb(a, e.n);
      break;
    }
    case 'ret': {
      const a = subst(e.a, f, memo);
      if (a !== e.a) r = retw(e.s, a);
      break;
    }
  }
  memo.set(e, r);
  return r;
}

/**
 * A copy of e with every non-constant node rebuilt (so it is created, and can be named, where the copy is made).
 * Constants are shared; values that belong to another function's statements (call results) become unknowns.
 */
export function deepCopy(e: Expr, memo = new Map<Expr, Expr>()): Expr {
  const hit = memo.get(e);
  if (hit) return hit;
  let r: Expr;
  switch (e.t) {
    case 'c':
    case 'var':
    case 'arg':
    case 'mark':
    case 'top':
      r = e;
      break;
    case 'o':
      r = op(
        e.op,
        e.a.map((x) => deepCopy(x, memo)),
      );
      break;
    case 'env':
      r = env(e.op);
      break;
    case 'cd':
      r = cd(deepCopy(e.a, memo));
      break;
    case 'rd':
      r = rd(
        e.op,
        e.a.map((x) => deepCopy(x, memo)),
      );
      break;
    case 'mem':
      r = memr(deepCopy(e.a, memo), e.n ? deepCopy(e.n, memo) : null);
      break;
    case 'sha':
      r = e.w
        ? sha(
            e.w.map((x) => deepCopy(x, memo)),
            null,
          )
        : sha(null, deepCopy(e.r!, memo) as MemR);
      break;
    case 'code': {
      const a = deepCopy(e.a, memo);
      r = codeFold ? codeFold(a, e.n) : codeb(a, e.n);
      break;
    }
    case 'ret':
    case 'res':
      r = top();
      break;
  }
  memo.set(e, r);
  return r;
}

/** Reads code bytes at a constant offset (set by the lifter for the code being decompiled), for subst. */
let codeFold: ((a: Expr, n: number) => Expr) | null = null;
export function setCodeFold(f: ((a: Expr, n: number) => Expr) | null): void {
  codeFold = f;
}

/**
 * Does e contain a node for which f is true? (stops at named nodes when `stopAtNamed`). Each shared subtree is visited
 * once (values are DAGs); past `budget` nodes the answer is `onBudget` (callers that need a safe answer say true).
 */
export function contains(e: Expr, f: (x: Expr) => boolean, stopAtNamed = false, budget: { n: number } = { n: 1_000_000 }, onBudget = false): boolean {
  const seen = new Set<Expr>();
  const stack: Expr[] = [e];
  while (stack.length) {
    const x = stack.pop()!;
    if (seen.has(x)) continue;
    seen.add(x);
    if (--budget.n < 0) return onBudget;
    if (f(x)) return true;
    if (stopAtNamed && isNamed(x)) continue;
    for (const k of kids(x)) if (!seen.has(k)) stack.push(k);
  }
  return false;
}

/** contains() with a memo shared across calls (many stack slots share subtrees); iterative, so depth is no limit. */
export function containsMemo(e: Expr, f: (x: Expr) => boolean, memo: Map<Expr, boolean>): boolean {
  const hit = memo.get(e);
  if (hit !== undefined) return hit;
  const stack: [Expr, boolean][] = [[e, false]];
  while (stack.length) {
    const [x, expanded] = stack.pop()!;
    if (memo.has(x)) continue;
    if (!expanded) {
      if (f(x)) {
        memo.set(x, true);
        continue;
      }
      stack.push([x, true]);
      for (const k of kids(x)) if (!memo.has(k)) stack.push([k, false]);
    } else {
      let r = false;
      for (const k of kids(x)) if (memo.get(k)) r = true;
      memo.set(x, r);
    }
  }
  return memo.get(e) ?? false;
}

/** Number of nodes in e, counting shared subtrees each time, up to `limit`. */
export function size(e: Expr, limit = 4096): number {
  let n = 0;
  const go = (x: Expr): void => {
    if (++n > limit) return;
    switch (x.t) {
      case 'o':
      case 'rd':
        for (const y of x.a) go(y);
        break;
      case 'cd':
      case 'code':
      case 'ret':
        go(x.a);
        break;
      case 'mem':
        go(x.a);
        if (x.n) go(x.n);
        break;
      case 'sha':
        if (x.w) for (const y of x.w) go(y);
        else if (x.r) go(x.r);
        break;
    }
  };
  go(e);
  return n;
}

/** The direct children of a value. */
export function kids(e: Expr): Expr[] {
  switch (e.t) {
    case 'o':
    case 'rd':
      return e.a;
    case 'cd':
    case 'code':
    case 'ret':
      return [e.a];
    case 'mem':
      return e.n ? [e.a, e.n] : [e.a];
    case 'sha':
      return e.w ? e.w : e.r ? [e.r] : [];
    default:
      return [];
  }
}

/** Values that are printed as they are and never need a name. */
export const trivial = (e: Expr): boolean =>
  e.t === 'c' || e.t === 'var' || e.t === 'arg' || e.t === 'env' || e.t === 'mark' || e.t === 'top' || (e.t === 'cd' && e.a.t === 'c');

/** Expressions that the statements of a list refer to directly. */
export function stmtExprs(s: Stmt): Expr[] {
  const data = (d: Data | null): Expr[] => (!d ? [] : d.k === 'words' ? d.w : d.k === 'copy' ? [d.n] : [d.a, d.n]);
  const why = (w: Why | null): Expr[] => (w && w.k === 'custom' ? w.args : []);
  switch (s.k) {
    case 'set':
      return [s.e];
    case 'sstore':
      return [s.slot, s.val];
    case 'mstore':
      return [s.a, s.val];
    case 'mcopy':
      return [s.a, s.n, s.src.off, ...(s.src.k === 'extcode' ? [s.src.addr] : [])];
    case 'log':
      return [...s.topics, ...data(s.data)];
    case 'call':
      return [s.gas, s.to, ...(s.value ? [s.value] : []), ...data(s.input)];
    case 'create':
      return [s.value, ...data(s.input), ...(s.salt ? [s.salt] : [])];
    case 'icall':
      return s.args;
    case 'require':
      return [s.cond, ...why(s.why), ...data(s.data)];
    case 'if':
      return [s.cond];
    case 'while':
      return s.cond ? [s.cond] : [];
    case 'return':
      return data(s.data);
    case 'ret':
      return s.vals;
    case 'revert':
      return [...data(s.data), ...why(s.why)];
    case 'selfdestruct':
      return [s.to];
    default:
      return [];
  }
}

/** Statements that end a path: nothing after them in the same list runs. */
export const ends = (s: Stmt | undefined): boolean =>
  !!s &&
  (s.k === 'return' ||
    s.k === 'ret' ||
    s.k === 'revert' ||
    s.k === 'stop' ||
    s.k === 'invalid' ||
    s.k === 'selfdestruct' ||
    s.k === 'dispatch' ||
    s.k === 'goto' ||
    s.k === 'break' ||
    s.k === 'continue');

/** The last statement of a list that is not a placeholder. */
export function lastReal(list: Stmt[]): Stmt | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].k !== 'def') return list[i];
  return undefined;
}
/** A list ends every path through it (its last real statement ends a path, or it is an if whose branches both end). */
export function terminates(list: Stmt[]): boolean {
  const s = lastReal(list);
  if (!s) return false;
  if (ends(s)) return true;
  if (s.k === 'if') return !!s.else && terminates(s.then) && terminates(s.else);
  if (s.k === 'while') return s.cond === null && !hasBreak(s.body);
  return false;
}
function hasBreak(list: Stmt[]): boolean {
  for (const s of list) {
    if (s.k === 'break') return true;
    if (s.k === 'if' && (hasBreak(s.then) || (s.else && hasBreak(s.else)))) return true;
  }
  return false;
}
