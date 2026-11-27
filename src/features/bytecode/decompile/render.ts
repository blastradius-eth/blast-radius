/**
 * Printing: lifted functions as Dedaub-style pseudo-Solidity.
 *
 * Before printing, each function's statements are tidied (a branch that ends is printed as an if without else and
 * the rest follows it; empty branches go; while (true) { if (c) break; ... } becomes while (!c) { ... }) and its
 * values are named: a value used more than once, or too large to read on one line, gets a name, defined where it
 * was computed (its `def` placeholder), so every use follows the definition on every path. Names are numbered in the
 * order they appear (v0, v1, ...), per function.
 *
 * Every line of the text carries the pc of the instruction it comes from (null for braces and comments), so the UI
 * can link a line to the listing.
 */
import {
  ADD,
  ADDR_MASK,
  AND,
  CALL,
  CALLCODE,
  CALLDATASIZE,
  CREATE2,
  DELEGATECALL,
  EQ,
  GAS,
  GT,
  ISZERO,
  LT,
  M256,
  OR,
  SGT,
  SHL,
  SHR,
  SIGN,
  SLOAD,
  SLT,
  STATICCALL,
  SUB,
  bits,
  isSelector,
  kids,
  lastReal,
  lowMaskBits,
  op,
  stmtExprs,
  terminates,
  trivial as isTrivial,
  type Data,
  type Expr,
  type Stmt,
  type Why,
} from './ir.ts';
import type { Storage } from './storage.ts';

export type Line = { text: string; pc: number | null };

/* ------------------------------------------------------------------ tidying */

const isDef = (s: Stmt) => s.k === 'def';
const realOf = (l: Stmt[]) => l.filter((s) => !isDef(s));

export function tidy(list: Stmt[]): Stmt[] {
  const out: Stmt[] = [];
  for (const s0 of list) {
    if (s0.k === 'if') {
      let then = tidy(s0.then);
      let els = s0.else ? tidy(s0.else) : null;
      let cond = s0.cond;
      if (els && !realOf(els).length) {
        out.push(...els);
        els = null;
      }
      if (!realOf(then).length) {
        out.push(...then);
        if (!els) continue;
        cond = op(ISZERO, [cond]);
        then = els;
        els = null;
      }
      // both end the path, and the else only leaves the loop: guard that instead (while (c) { ... } reads better)
      if (els && terminates(then) && isLoopJump(els) && !isLoopJump(then)) {
        out.push({ ...s0, cond: op(ISZERO, [cond]), then: els, else: null }, ...then);
        continue;
      }
      if (els && terminates(then)) {
        out.push({ ...s0, cond, then, else: null }, ...els);
        continue;
      }
      if (els && terminates(els) && !terminates(then)) {
        out.push({ ...s0, cond: op(ISZERO, [cond]), then: els, else: null }, ...then);
        continue;
      }
      out.push({ ...s0, cond, then, else: els });
    } else if (s0.k === 'while') {
      const body = tidy(s0.body);
      dropTrailingContinue(body);
      out.push({ ...s0, body });
    } else out.push(s0);
  }
  return out;
}

/** A list that only assigns variables and then breaks or continues (placeholders aside): a loop's exit or turn. */
function isLoopJump(l: Stmt[]): boolean {
  const r = realOf(l);
  const last = r[r.length - 1];
  return !!last && (last.k === 'break' || last.k === 'continue') && r.slice(0, -1).every((s) => s.k === 'set');
}

function dropTrailingContinue(body: Stmt[]): void {
  for (;;) {
    const l = lastReal(body);
    if (!l) return;
    if (l.k === 'continue') {
      body.splice(body.lastIndexOf(l), 1);
      continue;
    }
    if (l.k === 'if') {
      dropTrailingContinue(l.then);
      if (l.else) dropTrailingContinue(l.else);
    }
    return;
  }
}

/** while (true) { if (c) { break; } rest } -> while (!c) { rest }, when nothing named comes before the if. */
function loopConditions(list: Stmt[]): void {
  for (const s of list) {
    if (s.k === 'if') {
      loopConditions(s.then);
      if (s.else) loopConditions(s.else);
    } else if (s.k === 'while') {
      loopConditions(s.body);
      if (s.cond) continue;
      const i = s.body.findIndex((x) => !isDef(x));
      if (i < 0) continue;
      const first = s.body[i];
      if (first.k !== 'if' || first.else) continue;
      const tr = realOf(first.then);
      if (tr.length !== 1 || tr[0].k !== 'break') continue;
      if (s.body.slice(0, i).some((x) => x.k === 'def' && x.e.nm !== undefined && used.has(x.e))) continue;
      if (first.then.some((x) => x.k === 'def' && x.e.nm !== undefined && used.has(x.e))) continue;
      s.cond = op(ISZERO, [first.cond]);
      s.body.splice(i, 1);
    }
  }
}

/* ------------------------------------------------------------------ naming */

/** Values referenced by printed statements in the function being printed (named ones get their def printed). */
let used = new Set<Expr>();

/**
 * Name values used twice or too big for a line. `counter` is the function's name counter. `slotKeys` says which
 * storage slots print as variables (_var, _map[key]): their keys count as uses, the slot itself does not.
 */
export function nameValues(body: Stmt[], counter: { n: number }, slotKeys: (slot: Expr) => Expr[] | null = () => null): void {
  const refs = new Map<Expr, number>();
  // cheap to repeat, never worth a name: casts of plain values, and the selector
  const trivial = (e: Expr): boolean =>
    isTrivial(e) ||
    isSelector(e) ||
    (e.t === 'o' && e.op === AND && e.a[1].t === 'c' && isTrivial(e.a[0])) ||
    (e.t === 'o' && e.op === ISZERO && e.a[0].t === 'o' && e.a[0].op === ISZERO && isTrivial(e.a[0].a[0]));
  const kidsOf = (e: Expr): Expr[] => {
    if (e.t === 'rd' && e.op === SLOAD) return slotKeys(e.a[0]) ?? e.a;
    return kids(e);
  };
  const visit = (e: Expr): void => {
    if (trivial(e)) return;
    const n = (refs.get(e) ?? 0) + 1;
    refs.set(e, n);
    if (n > 1) return;
    for (const k of kidsOf(e)) visit(k);
  };
  const exprsOf = (s: Stmt): Expr[] => {
    if (s.k === 'sstore' && !s.transient) return [s.val, ...(slotKeys(s.slot) ?? [s.slot])];
    return stmtExprs(s);
  };
  const all = (l: Stmt[]): void => {
    for (const s of l) {
      if (s.k !== 'def') for (const e of exprsOf(s)) visit(e);
      if (s.k === 'if') {
        all(s.then);
        if (s.else) all(s.else);
      } else if (s.k === 'while') all(s.body);
    }
  };
  all(body);
  for (const [e, n] of refs) if (n >= 2 && e.nm === undefined) e.nm = ++counter.n;
  // break up very large expressions
  const sz = new Map<Expr, number>();
  const sizeOf = (e: Expr): number => {
    if (trivial(e) || e.nm !== undefined) return 1;
    const hit = sz.get(e);
    if (hit !== undefined) return hit;
    let n = 1;
    for (const k of kidsOf(e)) n += sizeOf(k);
    sz.set(e, n);
    return n;
  };
  // very deep ones, every 64 levels (crafted code nests hundreds): a line stays readable, the printer shallow. Only
  // values whose definition is in the body (a placeholder where they were computed)
  const defined = new Set<Expr>();
  const defs = (l: Stmt[]): void => {
    for (const s of l) {
      if (s.k === 'def') defined.add(s.e);
      else if (s.k === 'if') {
        defs(s.then);
        if (s.else) defs(s.else);
      } else if (s.k === 'while') defs(s.body);
    }
  };
  defs(body);
  const deepNamed = new Set<Expr>();
  const dm = new Map<Expr, number>();
  const depthOf = (e: Expr): number => {
    if (trivial(e) || e.nm !== undefined) return 0;
    const hit = dm.get(e);
    if (hit !== undefined) return hit;
    let d = 0;
    for (const k of kidsOf(e)) d = Math.max(d, depthOf(k));
    d++;
    if (d > 64 && defined.has(e)) {
      e.nm = ++counter.n;
      deepNamed.add(e);
      d = 0;
    }
    dm.set(e, d);
    return d;
  };
  for (const e of refs.keys()) depthOf(e);
  for (const e of refs.keys()) if (e.nm === undefined && sizeOf(e) > 28) e.nm = ++counter.n;
  // a value named only because a later write would change it, used once right after it is computed: inline it
  const defAt = new Map<Expr, { list: Stmt[]; i: number }>();
  const useAt = new Map<Expr, { list: Stmt[]; i: number }>();
  const findUses = (e: Expr, at: { list: Stmt[]; i: number }, seen: Set<Expr>): void => {
    if (seen.has(e) || trivial(e)) return;
    seen.add(e);
    if (e.nm !== undefined) {
      useAt.set(e, at);
      return;
    }
    for (const k of kidsOf(e)) findUses(k, at, seen);
  };
  const scan = (l: Stmt[]): void => {
    for (let i = 0; i < l.length; i++) {
      const s = l[i];
      if (s.k === 'def') {
        if (s.e.nm !== undefined && refs.has(s.e)) {
          defAt.set(s.e, { list: l, i });
          for (const k of kidsOf(s.e)) findUses(k, { list: l, i }, new Set());
        }
        continue;
      }
      const seen = new Set<Expr>();
      for (const e of exprsOf(s)) findUses(e, { list: l, i }, seen);
      if (s.k === 'if') {
        scan(s.then);
        if (s.else) scan(s.else);
      } else if (s.k === 'while') scan(s.body);
    }
  };
  scan(body);
  for (const [e, n] of refs) {
    if (n !== 1 || e.nm === undefined || e.t === 'res' || e.t === 'ret' || deepNamed.has(e)) continue;
    const d = defAt.get(e);
    const u = useAt.get(e);
    if (!d || !u || d.list !== u.list || u.i <= d.i) continue;
    let ok = true;
    for (let j = d.i + 1; j < u.i && ok; j++) if (d.list[j].k !== 'def') ok = false;
    const user = d.list[u.i];
    if (ok && user.k !== 'while' && sizeOf(e) <= 28) e.nm = undefined;
  }
  used = new Set(refs.keys());
}

/* ------------------------------------------------------------------ the printer */

export type Names = { functions: Record<string, string>; events: Record<string, string> };

export type PrintCtx = {
  storage: Storage;
  names: Names;
  /** Public function: CALLDATALOAD(4 + 32k) prints as varg<k>. */
  args: boolean;
  /** The dispatcher: the selector prints as function_selector. */
  root: boolean;
  /** Private function names by entry pc. */
  fnName: (entry: number) => string;
  /**
   * The arguments' types (an address argument prints without its mask): a public function's per calldata word (an
   * element's type for a static array), a private function's per argument.
   */
  argTypes?: string[];
  /**
   * Public function: the name of each calldata word, from its signature (varg1[0] for an element of a static array
   * varg1); a word past them prints as msg.data[...]. Absent: varg<k> for word k.
   */
  argNames?: string[];
  /**
   * Public function: the results of the call to a shared ABI decoder (solc's abi_decode_tuple, a private function
   * called as f(4, msg.data.length)) that are calldata words, by the argument name each one is; and that call.
   */
  resNames?: Map<Expr, string>;
  decoderCall?: Stmt;
};

const PREC = { or: 1, and: 2, eq: 3, cmp: 4, bor: 5, bxor: 6, band: 7, shift: 8, add: 9, mul: 10, exp: 11, unary: 12, atom: 13 } as const;

export class Printer {
  private ctx: PrintCtx;
  private num = new Map<number, number>();
  private next = 0;
  constructor(ctx: PrintCtx) {
    this.ctx = ctx;
  }
  /** v<k>, numbered in order of first appearance. */
  vname(id: number): string {
    let k = this.num.get(id);
    if (k === undefined) {
      k = this.next++;
      this.num.set(id, k);
    }
    return `v${k}`;
  }

  expr(e: Expr, top = false): string {
    return this.ex(e, top)[0];
  }

  private paren(e: Expr, min: number): string {
    const [s, p] = this.ex(e);
    return p < min ? `(${s})` : s;
  }

  private ex(e: Expr, top = false): [string, number] {
    const rn = this.ctx.resNames?.get(e);
    if (rn) return [rn, PREC.atom];
    if (!top && e.nm !== undefined) return [this.vname(e.nm), PREC.atom];
    switch (e.t) {
      case 'c':
        return [constant(e.v), PREC.atom];
      case 'var':
        return [this.vname(e.id), PREC.atom];
      case 'arg':
        return [`varg${e.i}`, PREC.atom];
      case 'mark':
        return [e.i < 0 ? '<return address>' : `<caller value ${e.i}>`, PREC.atom];
      case 'top':
        return ['?', PREC.atom];
      case 'env':
        return [ENV[e.op] ?? `ENV_${e.op.toString(16)}`, PREC.atom];
      case 'cd': {
        if (e.a.t === 'c' && this.ctx.args && e.a.v >= 4n && (e.a.v - 4n) % 32n === 0n && e.a.v < 4n + 32n * 64n) {
          const k = Number((e.a.v - 4n) / 32n);
          const name = this.ctx.argNames ? this.ctx.argNames[k] : `varg${k}`;
          if (name) return [name, PREC.atom];
        }
        return [`msg.data[${this.expr(e.a)}]`, PREC.atom];
      }
      case 'rd':
        switch (e.op) {
          case SLOAD: {
            const lv = this.ctx.storage.lvalue(e.a[0], (x) => this.expr(x));
            return [lv ?? `STORAGE[${this.addr(e.a[0], true)}]`, PREC.atom];
          }
          case 0x5c:
            return [`TSTORAGE[${this.addr(e.a[0], true)}]`, PREC.atom];
          case 0x31:
            return [`${this.paren(e.a[0], PREC.atom)}.balance`, PREC.atom];
          case 0x3b:
            return [`${this.paren(e.a[0], PREC.atom)}.code.length`, PREC.atom];
          case 0x3f:
            return [`${this.paren(e.a[0], PREC.atom)}.codehash`, PREC.atom];
          case 0x47:
            return ['this.balance', PREC.atom];
          case 0x3d:
            return ['RETURNDATASIZE()', PREC.atom];
          case 0x59:
            return ['MSIZE()', PREC.atom];
        }
        return [`READ_${e.op.toString(16)}(${e.a.map((x) => this.expr(x)).join(', ')})`, PREC.atom];
      case 'mem':
        return [e.n ? `MEM[${this.addr(e.a)}:${this.addr(e.a)} + ${this.paren(e.n, PREC.add + 1)}]` : `MEM[${this.addr(e.a)}]`, PREC.atom];
      case 'sha':
        if (e.w) return [`keccak256(${e.w.map((x) => this.expr(x)).join(', ')})`, PREC.atom];
        return [`keccak256(${this.expr(e.r!)})`, PREC.atom];
      case 'code':
        return [`this.code[${this.expr(e.a)}:${this.expr(e.a)} + ${e.n}]`, PREC.atom];
      case 'ret':
        return [`RETURNDATA[${this.expr(e.a)}]`, PREC.atom];
      case 'res':
        return ['?', PREC.atom];
      case 'o':
        return this.opx(e);
    }
  }

  /**
   * A memory address (or, with `slot`, a storage slot) as it prints: its constant part always in hex (in a memory
   * address 0 to 9, which read the same in both bases, as digits), so every offset of a memory layout reads alike:
   * MEM[0x3e0] next to MEM[0x400] and MEM[(v3 << 5) + 0x1e0] next to MEM[0x1e0], never MEM[2720] next to MEM[0xac0]
   * or MEM[992] next to MEM[0x400]. The round-decimal rule is for arithmetic constants only.
   */
  addr(e: Expr, slot = false): string {
    const k = (v: bigint) => (slot || v >= 10n ? `0x${v.toString(16)}` : v.toString());
    if (e.nm === undefined && !this.ctx.resNames?.has(e)) {
      if (e.t === 'c') return k(e.v);
      if (e.t === 'o' && e.op === ADD && e.a[1].t === 'c' && !(e.a[1].v & SIGN)) return `${this.paren(e.a[0], PREC.add)} + ${k(e.a[1].v)}`;
    }
    return this.expr(e);
  }

  /** k when e is argument k of a public function (CALLDATALOAD(4 + 32k)), else -1. */
  private argIndex(e: Expr): number {
    if (e.t === 'arg') return e.i;
    if (!this.ctx.args || e.nm !== undefined || e.t !== 'cd' || e.a.t !== 'c' || e.a.v < 4n || (e.a.v - 4n) % 32n !== 0n || e.a.v >= 4n + 32n * 64n) return -1;
    return Number((e.a.v - 4n) / 32n);
  }

  /** x == cast(x) for an argument x and a cast of that same argument (mask, bool or sign extension), else null. */
  private selfCast(x: Expr, y: Expr): string | null {
    const i = this.argIndex(x);
    if (i < 0 || y.nm !== undefined || y.t !== 'o') return null;
    let inner: Expr | null = null;
    let cast = '';
    if (y.op === AND && y.a[1].t === 'c') {
      const m = y.a[1].v;
      const k = lowMaskBits(m);
      const hk = highMaskBytes(m);
      cast = m === ADDR_MASK ? 'address' : k && k % 8 === 0 && k < 256 ? `uint${k}` : hk ? `bytes${hk}` : '';
      inner = y.a[0];
    } else if (y.op === ISZERO && y.a[0].t === 'o' && y.a[0].op === ISZERO && y.a[0].nm === undefined) {
      cast = 'bool';
      inner = y.a[0].a[0];
    } else if (y.op === 0x0b && y.a[0].t === 'c' && y.a[0].v < 31n) {
      cast = `int${8 * (Number(y.a[0].v) + 1)}`;
      inner = y.a[1];
    }
    if (!cast || !inner || this.argIndex(inner) !== i) return null;
    const s = this.expr(x);
    return `${s} == ${cast}(${s})`;
  }

  private bin(a: Expr, sym: string, b: Expr, p: number): [string, number] {
    return [`${this.paren(a, p)} ${sym} ${this.paren(b, p + 1)}`, p];
  }

  private opx(e: Extract<Expr, { t: 'o' }>): [string, number] {
    const [a, b, m] = e.a;
    if (isSelector(e) && this.ctx.root) return ['function_selector', PREC.atom];
    const field = (e.op === AND || e.op === SHR) && this.ctx.storage.fieldRead(e);
    if (field) return [field, PREC.atom];
    switch (e.op) {
      case ADD:
        if (b.t === 'c' && b.v & SIGN) return this.bin(a, '-', { t: 'c', v: (M256 + 1n - b.v) & M256 }, PREC.add);
        return this.bin(a, '+', b, PREC.add);
      case SUB:
        return this.bin(a, '-', b, PREC.add);
      case 0x02:
        return this.bin(a, '*', b, PREC.mul);
      case 0x04:
        return this.bin(a, '/', b, PREC.mul);
      case 0x05:
        return [`int256(${this.expr(a)}) / int256(${this.expr(b)})`, PREC.mul];
      case 0x06:
        return this.bin(a, '%', b, PREC.mul);
      case 0x07:
        return [`int256(${this.expr(a)}) % int256(${this.expr(b)})`, PREC.mul];
      case 0x08:
        return [`addmod(${this.expr(a)}, ${this.expr(b)}, ${this.expr(m)})`, PREC.atom];
      case 0x09:
        return [`mulmod(${this.expr(a)}, ${this.expr(b)}, ${this.expr(m)})`, PREC.atom];
      case 0x0a:
        return [`${this.paren(a, PREC.exp + 1)} ** ${this.paren(b, PREC.exp)}`, PREC.exp];
      case 0x0b:
        if (a.t === 'c' && a.v < 31n) return [`int${8 * (Number(a.v) + 1)}(${this.expr(b)})`, PREC.atom];
        return [`signextend(${this.expr(a)}, ${this.expr(b)})`, PREC.atom];
      case LT:
        return this.cmp(a, '<', b);
      case GT:
        return this.cmp(a, '>', b);
      case SLT:
        return this.scmp(a, '<', b);
      case SGT:
        return this.scmp(a, '>', b);
      case EQ: {
        if (isSelector(a) && b.t === 'c' && b.v < 1n << 32n) return [`${this.expr(a)} == ${sel8(b.v)}`, PREC.eq];
        // the ABI decoder's check of an argument against its own cast (varg0 == address(varg0): no dirty upper bits)
        // keeps the cast, which printing a typed argument otherwise drops (and the check would read varg0 == varg0)
        const c = this.selfCast(a, b) ?? this.selfCast(b, a);
        if (c) return [c, PREC.eq];
        return this.bin(a, '==', b, PREC.eq);
      }
      case ISZERO:
        return this.not(a);
      case AND: {
        if (b.t === 'c') {
          const ai = this.argIndex(a);
          const ty = ai >= 0 ? this.ctx.argTypes?.[ai] : undefined;
          if (ty && ((ty === 'address' && b.v === ADDR_MASK) || (/^uint\d+$/.test(ty) && lowMaskBits(b.v) === Number(ty.slice(4))) || (/^bytes\d+$/.test(ty) && highMaskBytes(b.v) === Number(ty.slice(5)))))
            return [this.expr(a), PREC.atom];
          if (b.v === ADDR_MASK && a.nm === undefined && this.ctx.storage.isAddressRead(a)) return [this.expr(a), PREC.atom];
          if (b.v === ADDR_MASK) return [`address(${this.expr(a)})`, PREC.atom];
          const k = lowMaskBits(b.v);
          if (k && k % 8 === 0 && k < 256) return [`uint${k}(${this.expr(a)})`, PREC.atom];
          const hk = highMaskBytes(b.v);
          if (hk) return [`bytes${hk}(${this.expr(a)})`, PREC.atom];
        }
        if (bits(a) <= 1 && bits(b) <= 1) return this.bin(a, '&&', b, PREC.and);
        return this.bin(a, '&', b, PREC.band);
      }
      case OR:
        if (bits(a) <= 1 && bits(b) <= 1) return this.bin(a, '||', b, PREC.or);
        return this.bin(a, '|', b, PREC.bor);
      case 0x18:
        return this.bin(a, '^', b, PREC.bxor);
      case 0x19:
        return [`~${this.paren(a, PREC.unary)}`, PREC.unary];
      case 0x1a:
        return [`BYTE(${this.expr(a)}, ${this.expr(b)})`, PREC.atom];
      case SHL:
        return this.bin(b, '<<', a, PREC.shift);
      case SHR:
        return this.bin(b, '>>', a, PREC.shift);
      case 0x1d:
        return [`int256(${this.expr(b)}) >> ${this.paren(a, PREC.shift + 1)}`, PREC.shift];
      case 0x1e:
        return [`clz(${this.expr(a)})`, PREC.atom];
      case 0x40:
        return [`blockhash(${this.expr(a)})`, PREC.atom];
      case 0x49:
        return [`blobhash(${this.expr(a)})`, PREC.atom];
    }
    return [`OP_${e.op.toString(16)}(${e.a.map((x) => this.expr(x)).join(', ')})`, PREC.atom];
  }

  private cmp(a: Expr, sym: string, b: Expr): [string, number] {
    return this.bin(a, sym, b, PREC.cmp);
  }

  /** Signed comparisons; the ABI decoder's msg.data.length - k < n (signed) is msg.data.length < k + n. */
  private scmp(a: Expr, sym: '<' | '>', b: Expr): [string, number] {
    const cdsMinus = (x: Expr): bigint | null => (x.t === 'o' && x.op === SUB && x.a[0].t === 'env' && x.a[0].op === CALLDATASIZE && x.a[1].t === 'c' && x.a[1].v < 1n << 32n ? x.a[1].v : null);
    if (sym === '<' && b.t === 'c' && b.v < 1n << 32n) {
      const k = cdsMinus(a);
      if (k !== null) return [`msg.data.length < ${constant(k + b.v)}`, PREC.cmp];
    }
    if (sym === '>' && a.t === 'c' && a.v < 1n << 32n) {
      const k = cdsMinus(b);
      if (k !== null) return [`msg.data.length < ${constant(k + a.v)}`, PREC.cmp];
    }
    return [`int256(${this.expr(a)}) ${sym} int256(${this.expr(b)})`, PREC.cmp];
  }

  /** ISZERO(x), read as a negation. */
  private not(x: Expr): [string, number] {
    if (x.nm === undefined && x.t === 'o') {
      const [a, b] = x.a;
      switch (x.op) {
        case EQ: {
          const c = this.selfCast(a, b) ?? this.selfCast(b, a);
          if (c) return [c.replace(' == ', ' != '), PREC.eq];
          return this.bin(a, '!=', b, PREC.eq);
        }
        case 0x18: // a ^ b == 0: a == b (Vyper's comparisons)
        case SUB:
          if (isSelector(a) && b.t === 'c' && b.v < 1n << 32n) return [`${this.expr(a)} == ${sel8(b.v)}`, PREC.eq];
          return this.bin(a, '==', b, PREC.eq);
        case LT:
          return this.cmp(a, '>=', b);
        case GT:
          return this.cmp(a, '<=', b);
        case SLT:
        case SGT: {
          const [s] = this.scmp(a, x.op === SLT ? '<' : '>', b);
          if (s.startsWith('msg.data.length < ')) return [s.replace('msg.data.length < ', 'msg.data.length >= '), PREC.cmp];
          return [`int256(${this.expr(a)}) ${x.op === SLT ? '>=' : '<='} int256(${this.expr(b)})`, PREC.cmp];
        }
        case ISZERO: {
          const ai = this.argIndex(a);
          if (ai >= 0 && this.ctx.argTypes?.[ai] === 'bool') return [this.expr(a), PREC.atom];
          return [`bool(${this.expr(a)})`, PREC.atom];
        }
      }
    }
    if (bits(x) <= 1) return [`!${this.paren(x, PREC.unary)}`, PREC.unary];
    return [`${this.paren(x, PREC.eq + 1)} == 0`, PREC.eq];
  }

  /** A condition: bool(x) prints as x; a ^ b (nonzero) as a != b. */
  cond(e: Expr): string {
    if (e.nm === undefined && e.t === 'o' && e.op === ISZERO && e.a[0].nm === undefined && e.a[0].t === 'o' && e.a[0].op === ISZERO) return this.expr(e.a[0].a[0]);
    if (e.nm === undefined && e.t === 'o' && (e.op === 0x18 || e.op === SUB)) {
      const [a, b] = e.a;
      if (isSelector(a) && b.t === 'c' && b.v < 1n << 32n) return `${this.expr(a)} != ${sel8(b.v)}`;
      return this.bin(a, '!=', b, PREC.eq)[0];
    }
    return this.expr(e);
  }

  data(d: Data): string[] {
    if (d.k === 'words') return d.w.map((x) => this.expr(x));
    if (d.k === 'copy') return [d.of === 'calldata' ? 'msg.data' : 'RETURNDATA'];
    return [`MEM[${this.addr(d.a)}:${this.addr(d.a)} + ${this.paren(d.n, PREC.add + 1)}]`];
  }

  why(w: Why): string {
    if (w.k === 'error') return `Error(${JSON.stringify(w.msg)})`;
    if (w.k === 'panic') return `Panic(${w.code})`;
    const nm = this.ctx.names.functions[sel8(w.sel)];
    const n = nm ? nm.split('(')[0] : `Error_${sel8(w.sel).slice(2)}`;
    return `${n}(${w.args.map((x) => this.expr(x)).join(', ')})`;
  }
}

const PANIC: Record<string, string> = {
  '1': 'assert(false)',
  '17': 'arithmetic overflow or underflow',
  '18': 'division or modulo by zero',
  '33': 'value out of range for an enum',
  '34': 'incorrectly encoded storage byte array',
  '49': 'pop() on an empty array',
  '50': 'index out of bounds',
  '65': 'too much memory allocated',
  '81': 'call to a zero-initialized internal function',
};
export const panicText = (code: bigint): string | null => PANIC[code.toString()] ?? null;

const ENV: Record<number, string> = {
  0x30: 'this',
  0x32: 'tx.origin',
  0x33: 'msg.sender',
  0x34: 'msg.value',
  0x36: 'msg.data.length',
  0x3a: 'tx.gasprice',
  0x41: 'block.coinbase',
  0x42: 'block.timestamp',
  0x43: 'block.number',
  0x44: 'block.prevrandao',
  0x45: 'block.gaslimit',
  0x46: 'block.chainid',
  0x48: 'block.basefee',
  0x4a: 'block.blobbasefee',
  [GAS]: 'msg.gas',
};

export const sel8 = (s: bigint): string => `0x${s.toString(16).padStart(8, '0')}`;

function highMaskBytes(v: bigint): number {
  // 0xff..ff00..00 with k leading bytes: bytes<k>
  for (let k = 1; k < 32; k++) if (v === (((1n << BigInt(8 * k)) - 1n) << BigInt(8 * (32 - k)))) return k;
  return 0;
}

export function constant(v: bigint): string {
  if (v < 1024n || (v < 10_000_000n && v % 10n === 0n)) return v.toString();
  for (let k = 6n, p = 1_000_000n; k <= 77n; k++, p *= 10n) if (v === p) return `10 ** ${k}`;
  const inv = M256 ^ v;
  if (inv < 1n << 32n && inv > 0n) return `~${inv < 1024n ? inv.toString() : `0x${inv.toString(16)}`}`;
  if (v === M256) return '~0';
  const k = v.toString(2).length - 1;
  if (v === 1n << BigInt(k) && k >= 32) return `2 ** ${k}`;
  return `0x${v.toString(16)}`;
}

/* ------------------------------------------------------------------ statements */

export class Text {
  lines: Line[] = [];
  push(depth: number, text: string, pc: number | null): void {
    this.lines.push({ text: `${'    '.repeat(depth)}${text}`, pc });
  }
}

export function printBody(T: Text, P: Printer, body: Stmt[], depth: number, ctx: PrintCtx): void {
  for (const s of body) printStmt(T, P, s, depth, ctx);
}

function printStmt(T: Text, P: Printer, s: Stmt, d: number, ctx: PrintCtx): void {
  switch (s.k) {
    case 'def':
      if (s.e.nm !== undefined && used.has(s.e) && s.e.t !== 'res' && !(s.e.t === 'ret' && s.e.s.k === 'call' && s.e.s.outs.includes(s.e))) T.push(d, `${P.expr(s.e)} = ${P.expr(s.e, true)};`, s.pc);
      return;
    case 'set':
      T.push(d, `${P.expr(s.v)} = ${P.expr(s.e)};`, s.pc);
      return;
    case 'sstore': {
      if (s.transient) {
        T.push(d, `TSTORAGE[${P.addr(s.slot, true)}] = ${P.expr(s.val)};`, s.pc);
        return;
      }
      const f = ctx.storage.fieldWrite(s);
      if (f) {
        T.push(d, `${f.name} = ${P.expr(f.val)};`, s.pc);
        return;
      }
      const lv = ctx.storage.lvalue(s.slot, (x) => P.expr(x));
      T.push(d, `${lv ?? `STORAGE[${P.addr(s.slot, true)}]`} = ${P.expr(s.val)};`, s.pc);
      return;
    }
    case 'mstore':
      T.push(d, `${s.n === 1 ? 'MEM8' : 'MEM'}[${P.addr(s.a)}] = ${P.expr(s.val)};`, s.pc);
      return;
    case 'mcopy': {
      const off = s.src.k === 'memory' ? P.addr(s.src.off) : P.expr(s.src.off);
      const n = P.expr(s.n);
      const src =
        s.src.k === 'calldata'
          ? `msg.data[${off}:${off} + ${n}]`
          : s.src.k === 'code'
            ? `this.code[${off}:${off} + ${n}]`
            : s.src.k === 'returndata'
              ? `RETURNDATA[${off}:${off} + ${n}]`
              : s.src.k === 'extcode'
                ? `${P.expr(s.src.addr)}.code[${off}:${off} + ${n}]`
                : `MEM[${off}:${off} + ${n}]`;
      T.push(d, `MEM[${P.addr(s.a)}:${P.addr(s.a)} + ${n}] = ${src};`, s.pc);
      return;
    }
    case 'log': {
      const t0 = s.topics[0];
      const args = [...s.topics.slice(1).map((x) => P.expr(x)), ...P.data(s.data)];
      if (t0 && t0.t === 'c') {
        const sig = ctx.names.events[topicHex(t0.v)];
        const name = sig ? sig.split('(')[0] : `Event_${t0.v.toString(16).padStart(64, '0').slice(0, 8)}`;
        T.push(d, `emit ${name}(${args.join(', ')});`, s.pc);
      } else T.push(d, `log${s.topics.length}(${[...s.topics.map((x) => P.expr(x)), ...P.data(s.data)].join(', ')});`, s.pc);
      return;
    }
    case 'call': {
      const lhs = [s.ok ? P.expr(s.ok) : null, ...s.outs.filter((x): x is Expr => !!x).map((x) => P.expr(x))].filter(Boolean).join(', ');
      T.push(d, `${lhs ? `${lhs} = ` : ''}${callText(P, s, ctx)};${s.op === STATICCALL ? ' // staticcall' : ''}`, s.pc);
      return;
    }
    case 'create': {
      const v = s.res ? `${P.expr(s.res)} = ` : '';
      const input = P.data(s.input).join(', ');
      T.push(d, `${v}${s.op === CREATE2 ? 'create2' : 'create'}(${P.expr(s.value)}, ${input}${s.salt ? `, ${P.expr(s.salt)}` : ''});`, s.pc);
      return;
    }
    case 'icall': {
      const lhs = s.res.map((x) => P.expr(x)).join(', ');
      T.push(d, `${lhs ? `${lhs} = ` : ''}${ctx.fnName(s.fn)}(${s.args.map((x) => P.expr(x)).join(', ')});${ctx.decoderCall === s ? ' // decodes the arguments' : ''}`, s.pc);
      return;
    }
    case 'require': {
      const why = s.why ? `, ${P.why(s.why)}` : s.data && !(s.data.k === 'words' && s.data.n === 0) ? `, ${P.data(s.data).join(', ')}` : '';
      const note = s.note ? ` // ${s.note}` : s.why && s.why.k === 'panic' && panicText(s.why.code) ? ` // ${panicText(s.why.code)}` : '';
      T.push(d, `require(${P.cond(s.cond)}${why});${note}`, s.pc);
      return;
    }
    case 'if': {
      T.push(d, `if (${P.cond(s.cond)}) {`, s.pc);
      printBody(T, P, s.then, d + 1, ctx);
      let els = s.else;
      while (els) {
        const r = realOf(els);
        if (r.length === 1 && r[0].k === 'if' && els.every((x) => x === r[0] || (x.k === 'def' && !(x.e.nm !== undefined && used.has(x.e))))) {
          const e2 = r[0] as Extract<Stmt, { k: 'if' }>;
          T.push(d, `} else if (${P.cond(e2.cond)}) {`, e2.pc);
          printBody(T, P, e2.then, d + 1, ctx);
          els = e2.else;
          continue;
        }
        T.push(d, '} else {', null);
        printBody(T, P, els, d + 1, ctx);
        break;
      }
      T.push(d, '}', null);
      return;
    }
    case 'while':
      T.push(d, `while (${s.cond ? P.cond(s.cond) : 'true'}) {`, s.pc);
      printBody(T, P, s.body, d + 1, ctx);
      T.push(d, '}', null);
      return;
    case 'break':
      T.push(d, 'break;', s.pc);
      return;
    case 'continue':
      T.push(d, 'continue;', s.pc);
      return;
    case 'return': {
      const w = P.data(s.data);
      const str = abiString(s.data);
      T.push(d, `${w.length === 0 ? 'return;' : w.length === 1 ? `return ${w[0]};` : `return (${w.join(', ')});`}${str !== null ? ` // ${JSON.stringify(str)}` : ''}`, s.pc);
      return;
    }
    case 'ret':
      T.push(d, s.vals.length === 0 ? 'return;' : s.vals.length === 1 ? `return ${P.expr(s.vals[0])};` : `return (${s.vals.map((x) => P.expr(x)).join(', ')});`, s.pc);
      return;
    case 'revert': {
      if (s.why) {
        const note = s.why.k === 'panic' && panicText(s.why.code) ? ` // ${panicText(s.why.code)}` : '';
        T.push(d, `revert(${P.why(s.why)});${note}`, s.pc);
      } else T.push(d, `revert(${P.data(s.data).join(', ')});`, s.pc);
      return;
    }
    case 'stop':
      T.push(d, 'exit;', s.pc);
      return;
    case 'invalid':
      T.push(d, s.why ? `invalid(); // ${s.why}` : s.op === 0xfe ? 'invalid();' : `invalid(); // undefined opcode 0x${s.op.toString(16).padStart(2, '0')}`, s.pc);
      return;
    case 'selfdestruct':
      T.push(d, `selfdestruct(${P.expr(s.to)});`, s.pc);
      return;
    case 'dispatch': {
      const sig = ctx.names.functions[sel8(s.sel)];
      T.push(d, `${sig ?? `${sel8(s.sel)}()`};`, s.pc);
      return;
    }
    case 'goto':
      T.push(d, `goto L${s.to};`, s.pc);
      return;
    case 'label':
      T.push(Math.max(0, d - 1), `L${s.id}:`, s.pc);
      return;
    case 'note':
      T.push(d, `// ${s.text}`, s.pc);
      return;
  }
}

export const topicHex = (v: bigint): string => `0x${v.toString(16).padStart(64, '0')}`;

/** The precompiled contracts by address. */
const PRECOMPILES: Record<number, string> = {
  1: 'ecrecover',
  2: 'sha256',
  3: 'ripemd160',
  4: 'identity',
  5: 'modexp',
  6: 'ecAdd',
  7: 'ecMul',
  8: 'ecPairing',
  9: 'blake2f',
  10: 'pointEvaluation',
  11: 'bls12G1Add',
  12: 'bls12G1Msm',
  13: 'bls12G2Add',
  14: 'bls12G2Msm',
  15: 'bls12PairingCheck',
  16: 'bls12MapFpToG1',
  17: 'bls12MapFp2ToG2',
};

/** Constant words that are an ABI-encoded string (offset 32, length, printable text): the text. */
function abiString(d: Data): string | null {
  if (d.k !== 'words' || d.w.length < 3 || !d.w.every((x) => x.t === 'c')) return null;
  const w = d.w.map((x) => (x as { v: bigint }).v);
  if (w[0] !== 32n || w[1] === 0n || w[1] > BigInt(32 * (w.length - 2))) return null;
  const bytes: number[] = [];
  for (const x of w.slice(2)) for (let j = 31; j >= 0; j--) bytes.push(Number((x >> BigInt(8 * j)) & 0xffn));
  const text = Buffer.from(bytes.slice(0, Number(w[1]))).toString('utf8');
  return /^[\x20-\x7e]+$/.test(text) ? text : null;
}

/** address(to).name(args).value(v).gas(g), Dedaub's shape for an external call. */
function callText(P: Printer, s: Extract<Stmt, { k: 'call' }>, ctx: PrintCtx): string {
  if (s.to.t === 'c' && s.to.v >= 1n && s.to.v <= 0x11n) {
    // a precompiled contract: what it computes, by name (its input is plain words: no selector in front)
    const name = PRECOMPILES[Number(s.to.v)] ?? `precompile_0x${s.to.v.toString(16)}`;
    let text = `${name}(${s.input.k === 'words' && s.input.n === 0 ? '' : P.data(s.input).join(', ')})`;
    if (s.value && !(s.value.t === 'c' && s.value.v === 0n) && (s.op === CALL || s.op === CALLCODE)) text += `.value(${P.expr(s.value)})`;
    return text;
  }
  const t = P.expr(s.to);
  const to = t.startsWith('address(') || t === 'this' || t === 'msg.sender' || t === 'tx.origin' ? t : `address(${t})`;
  let inner: string;
  const d = s.input;
  if (d.k === 'words' && d.pre !== undefined && d.pre !== null) {
    const sig = ctx.names.functions[sel8(d.pre)];
    const name = sig ? sig.split('(')[0] : sel8(d.pre);
    inner = `${name}(${d.w.map((x) => P.expr(x)).join(', ')})`;
  } else if (d.k === 'words' && d.n === 0) inner = '';
  else inner = P.data(d).join(', ');
  let text: string;
  if (s.op === DELEGATECALL) text = `${to}.delegatecall(${inner})`;
  else if (s.op === CALLCODE) text = `${to}.callcode(${inner})`;
  else if (d.k === 'words' && d.pre !== undefined && d.pre !== null) text = `${to}.${inner}`;
  else text = `${to}.call(${inner})`;
  if (s.value && !(s.value.t === 'c' && s.value.v === 0n) && (s.op === CALL || s.op === CALLCODE)) text += `.value(${P.expr(s.value)})`;
  if (!(s.gas.t === 'env' && s.gas.op === GAS)) text += `.gas(${P.expr(s.gas)})`;
  return text;
}

/** Prepare a function's statements for printing: tidy, name, and turn loop guards into loop conditions. */
export function prepare(body: Stmt[], counter: { n: number }, slotKeys?: (slot: Expr) => Expr[] | null): Stmt[] {
  let t = tidy(body);
  dropDeadSets(t);
  t = tidy(t);
  nameValues(t, counter, slotKeys);
  loopConditions(t);
  return t;
}

/** Remove assignments to variables nothing reads (values left on the stack that the code then pops). */
function dropDeadSets(body: Stmt[]): void {
  for (let round = 0; round < 16; round++) {
    const reads = new Set<number>();
    const seen = new Set<Expr>();
    const visit = (e: Expr): void => {
      if (seen.has(e)) return;
      seen.add(e);
      if (e.t === 'var') reads.add(e.id);
      for (const k of kids(e)) visit(k);
    };
    const scan = (l: Stmt[]): void => {
      for (const s of l) {
        if (s.k === 'set') visit(s.e);
        else if (s.k !== 'def') for (const e of stmtExprs(s)) visit(e);
        if (s.k === 'if') {
          scan(s.then);
          if (s.else) scan(s.else);
        } else if (s.k === 'while') scan(s.body);
      }
    };
    scan(body);
    let removed = false;
    // in place, one pass per list (a function printed with goto is one long list: splicing each set out was quadratic)
    const prune = (l: Stmt[]): void => {
      let w = 0;
      for (let i = 0; i < l.length; i++) {
        const s = l[i];
        if (s.k === 'set' && !reads.has(s.v.id)) {
          removed = true;
          continue;
        }
        if (s.k === 'if') {
          prune(s.then);
          if (s.else) prune(s.else);
        } else if (s.k === 'while') prune(s.body);
        l[w++] = s;
      }
      l.length = w;
    };
    prune(body);
    if (!removed) return;
  }
}
