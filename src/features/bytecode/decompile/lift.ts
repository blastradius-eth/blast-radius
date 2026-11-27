/**
 * Symbolic execution of one basic block: the stack holds expressions (ir.ts), memory is the symbolic model
 * (memory.ts), and every instruction with an effect outside the stack and memory becomes a statement in the list the
 * lifter is writing (`out`).
 *
 * Three modes:
 *   explore  abstract interpretation for the control flow graph: no statements, and a value that a write could
 *            change is replaced by an unknown (so two reads around a write never compare equal)
 *   walk     the real lifting: statements, `def` placeholders for every value created, and such reads named
 *   trial    a loop body lifted once to see which values change: like walk, but its statements are thrown away and
 *            names are only provisional (ir.setTrialNamed)
 *
 * The step budget and the deadline are checked here, on every instruction executed in any mode.
 */
import {
  BALANCE,
  CALL,
  CALLCODE,
  CALLDATACOPY,
  CALLDATALOAD,
  CODECOPY,
  CODESIZE,
  CREATE,
  CREATE2,
  DELEGATECALL,
  EXTCODECOPY,
  EXTCODEHASH,
  EXTCODESIZE,
  GAS,
  INVALID,
  JUMP,
  JUMPDEST,
  JUMPI,
  KECCAK,
  MCOPY,
  MLOAD,
  MSIZE,
  MSTORE,
  MSTORE8,
  OR,
  SHL,
  BYTE,
  PC,
  POP,
  RETURN,
  RETURNDATACOPY,
  RETURNDATASIZE,
  REVERT,
  SELFBALANCE,
  SELFDESTRUCT,
  SLOAD,
  SSTORE,
  STATICCALL,
  TLOAD,
  TSTORE,
  c,
  cd,
  codeb,
  containsMemo,
  env,
  eq,
  isNamed,
  lit,
  memr,
  op,
  rd,
  res,
  retw,
  setCodeFold,
  setKnownSelector,
  setOnCreate,
  setTrialNamed,
  sha,
  top,
  type C,
  type Data,
  type Expr,
  type Res,
  type RetW,
  type Stmt,
  type Why,
} from './ir.ts';
import { Mem, addrOf, assembled, type MemCtx, type Seg } from './memory.ts';
import { codeBytes, pushValue, type Code } from './code.ts';

/**
 * A path's state: the stack, memory, the last external call (whose return data RETURNDATA* reads), the return
 * addresses of inlined calls still running (frames) and those of calls already made (spent: a copy left on the stack
 * never starts another call). Both are per path: a return address pushed before a branch may be used on one side only.
 */
export type State = { st: Expr[]; mem: Mem; last: Stmt | null; frames: Expr[]; spent: Expr[] };
/**
 * `last` of a path on which this call frame has made no call yet (the dispatcher's entry, and the public functions it
 * reaches that way): its return data is empty, so RETURNDATACOPY of any byte halts. null is "some call, or unknown".
 */
export const NO_CALL: Stmt = { k: 'note', text: 'no call made yet', pc: null };
/** The EVM's stack limit: a push past it halts. */
export const STACK_LIMIT = 1024;
/** Precompiled contracts (1 .. 0x11, Prague's BLS12-381 included): a call with no value to one changes no state. */
export const isPrecompile = (e: Expr): boolean => e.t === 'c' && e.v >= 1n && e.v <= 0x11n;
export const cloneState = (s: State): State => ({ st: s.st.slice(), mem: s.mem.clone(), last: s.last, frames: s.frames.slice(), spent: s.spent.slice() });
/** A frame or spent address still held (on the stack or in memory) by the state. */
export const holds = (S: State, x: Expr): boolean => S.st.includes(x) || S.mem.segs.some((s) => s.v === x);
/** Map frames / spent addresses from one stack to a rebuilt one (by position; memory-held ones stay). */
export function remap(old: Expr[], st: Expr[], list: Expr[]): Expr[] {
  const out: Expr[] = [];
  for (const f of list) {
    const at = old.indexOf(f);
    out.push(at >= 0 && st[at] ? st[at] : f);
  }
  return out;
}

export type Mode = 'explore' | 'walk' | 'trial';
export type Budget = { steps: number; maxSteps: number; deadline: number; stopped: string | null };

export type End =
  | { k: 'jump'; target: Expr; pc: number }
  | { k: 'jumpi'; target: Expr; cond: Expr; next: number; pc: number }
  | { k: 'fall'; next: number; pc: number }
  | { k: 'halt'; pc: number; why: 'stop' | 'return' | 'revert' | 'invalid' | 'selfdestruct' }
  | { k: 'fault'; pc: number; why: string };

/** Pops and pushes of every opcode (unassigned opcodes halt and have 0/0). */
const POPS = new Uint8Array(256);
const PUSHES = new Uint8Array(256);
{
  const d = (o: number, p: number, q: number) => {
    POPS[o] = p;
    PUSHES[o] = q;
  };
  for (let o = 0x01; o <= 0x07; o++) d(o, 2, 1);
  d(0x08, 3, 1);
  d(0x09, 3, 1);
  d(0x0a, 2, 1);
  d(0x0b, 2, 1);
  for (let o = 0x10; o <= 0x14; o++) d(o, 2, 1);
  d(0x15, 1, 1);
  for (let o = 0x16; o <= 0x18; o++) d(o, 2, 1);
  d(0x19, 1, 1);
  for (let o = 0x1a; o <= 0x1d; o++) d(o, 2, 1);
  d(0x1e, 1, 1);
  d(0x20, 2, 1);
  for (const o of [0x30, 0x32, 0x33, 0x34, 0x36, 0x38, 0x3a, 0x3d, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x4a, 0x58, 0x59, 0x5a]) d(o, 0, 1);
  for (const o of [0x31, 0x35, 0x3b, 0x3f, 0x40, 0x49, 0x51, 0x54, 0x5c]) d(o, 1, 1);
  d(0x37, 3, 0);
  d(0x39, 3, 0);
  d(0x3c, 4, 0);
  d(0x3e, 3, 0);
  d(0x50, 1, 0);
  d(0x52, 2, 0);
  d(0x53, 2, 0);
  d(0x55, 2, 0);
  d(0x56, 1, 0);
  d(0x57, 2, 0);
  d(0x5d, 2, 0);
  d(0x5e, 3, 0);
  for (let n = 0; n <= 4; n++) d(0xa0 + n, n + 2, 0);
  d(0xf0, 3, 1);
  d(0xf1, 7, 1);
  d(0xf2, 7, 1);
  d(0xf3, 2, 0);
  d(0xf4, 6, 1);
  d(0xf5, 4, 1);
  d(0xfa, 6, 1);
  d(0xfd, 2, 0);
  d(0xff, 1, 0);
}
const ASSIGNED = new Uint8Array(256);
for (let o = 0; o < 256; o++) {
  if (POPS[o] || PUSHES[o]) ASSIGNED[o] = 1;
}
for (const o of [0x00, 0x5b, 0xfe, 0x5f]) ASSIGNED[o] = 1;
for (let o = 0x60; o <= 0x9f; o++) ASSIGNED[o] = 1;

/** What a write invalidates. */
export const K_STORAGE = 1, K_TRANSIENT = 2, K_MEM = 4, K_BALANCE = 8, K_RDSIZE = 16;
export const K_ALL = 31;
function readKind(e: Expr): number {
  if (e.t === 'rd') {
    if (e.op === SLOAD) return K_STORAGE;
    if (e.op === TLOAD) return K_TRANSIENT;
    if (e.op === RETURNDATASIZE) return K_RDSIZE;
    if (e.op === MSIZE) return K_MEM;
    return K_BALANCE;
  }
  if (e.t === 'mem') return K_MEM;
  if (e.t === 'sha' && e.r) return K_MEM;
  return 0;
}

/** Opcodes whose presence means a function is not view. */
export const STATE_OPS = new Set([SSTORE, TSTORE, 0xa0, 0xa1, 0xa2, 0xa3, 0xa4, CALL, CALLCODE, DELEGATECALL, CREATE, CREATE2, SELFDESTRUCT]);

export class Lifter {
  code: Code;
  mode: Mode = 'explore';
  /** The statement list being written (walk and trial). */
  out: Stmt[] = [];
  budget: Budget;
  /** Name counter of the function being lifted. */
  names = { n: 0 };
  /** Opcodes with effects that ran (explore). */
  effects = new Set<number>();
  /** Constants pushed by the function being explored or lifted (a call's return address is one). */
  local = new WeakSet<Expr>();
  /** The last block run ended at the stack limit (explore checks whether a loop it could not bound got it there). */
  overflowed = false;
  /** The highest the stack got in any block run (explore: a summary's peak, which a call adds to its caller's stack). */
  peak = 0;
  /** Constants PC pushed: PC + k landing on a JUMPDEST is a return address (Vyper 0.2: PUSH1 6 PC ADD). */
  private pcs = new WeakSet<Expr>();
  solidity: boolean;
  private trialSet: WeakSet<Expr> | null = null;
  private curPc = 0;
  /** Returndata words per call, so each word has one value (and one name). */
  private rets = new WeakMap<Stmt, Map<string, RetW>>();
  readonly mctx: MemCtx;

  constructor(code: Code, budget: Budget, solidity: boolean) {
    this.code = code;
    this.budget = budget;
    this.solidity = solidity;
    this.mctx = {
      flush: (s: Seg) => this.flushSeg(s),
      retWord: (call, off) => this.retWord(call, off),
      codeBytes: (off, n) => codeBytes(this.code, off, n),
      solidity,
      jumpdests: code.jumpdests,
    };
  }

  /** Enter a mode for a piece of work; `sel` folds the selector, as a public function's body sees it. */
  begin(mode: Mode, sel: bigint | null): void {
    this.mode = mode;
    setKnownSelector(sel);
    setCodeFold((a, n) => (a.t === 'c' ? c(a.v < 1n << 32n ? codeBytes(this.code, Number(a.v), n) : 0n) : codeb(a, n)));
    if (mode === 'explore') {
      setOnCreate(null);
      setTrialNamed(null);
      this.trialSet = null;
    } else {
      setOnCreate((e) => {
        if (e.t !== 'c') this.out.push({ k: 'def', e, pc: this.curPc });
      });
      if (mode === 'trial') {
        this.trialSet = new WeakSet();
        setTrialNamed(this.trialSet);
      } else {
        this.trialSet = null;
        setTrialNamed(null);
      }
    }
  }
  end(): void {
    setOnCreate(null);
    setTrialNamed(null);
    setKnownSelector(null);
    setCodeFold(null);
  }

  /** One step of the budget; false when the work must stop (deadline or step budget). */
  tick(): boolean {
    const b = this.budget;
    if (b.stopped) return false;
    if (++b.steps > b.maxSteps) {
      b.stopped = `step budget of ${b.maxSteps.toLocaleString('en-US')} instructions used up`;
      return false;
    }
    if ((b.steps & 1023) === 0 && Date.now() > b.deadline) {
      b.stopped = 'deadline reached';
      return false;
    }
    return true;
  }

  emit(s: Stmt): void {
    if (this.mode !== 'explore') this.out.push(s);
  }
  /** Give a value a name now (walk), provisionally (trial). */
  name(e: Expr): void {
    if (e.t === 'c' || isNamed(e)) return;
    if (this.mode === 'walk') e.nm = ++this.names.n;
    else if (this.mode === 'trial') this.trialSet!.add(e);
  }

  private flushSeg(s: Seg): void {
    if (this.mode === 'explore') return;
    const a = addrOf(s.base, s.off);
    if (s.kind === 'w' || s.kind === 'b') this.emit({ k: 'mstore', a, val: s.v!, n: s.kind === 'w' ? 32 : 1, pc: s.pc });
    else this.emit({ k: 'mcopy', a, n: s.n ?? c(BigInt(s.len)), src: s.src!, pc: s.pc });
  }

  private retWord(call: Stmt | null, off: Expr): Expr | null {
    if (!call || call.k !== 'call') return null;
    let m = this.rets.get(call);
    if (!m) this.rets.set(call, (m = new Map()));
    const key = off.t === 'c' ? off.v.toString() : null;
    if (key !== null) {
      const hit = m.get(key);
      if (hit) return hit;
    }
    const w = retw(call, off);
    if (key !== null) {
      m.set(key, w);
      if (this.mode !== 'explore' && off.t === 'c' && off.v % 32n === 0n && off.v < 32n * 64n) {
        const i = Number(off.v / 32n);
        while (call.outs.length <= i) call.outs.push(null);
        if (this.mode === 'walk') {
          call.outs[i] = w;
          w.nm = ++this.names.n;
        } else this.name(w);
      }
    }
    return w;
  }

  /**
   * Before a write: give a name to every value still in use whose read the write could change (walk, trial), or
   * make it unknown (explore).
   */
  clobber(S: State, kinds: number): void {
    const test = (x: Expr) => (readKind(x) & kinds) !== 0;
    // exploring, every read is a fresh unknown already (see run): nothing a write could change is held
    if (this.mode === 'explore') return;
    if (this.mode === ('explore' as Mode)) {
      const memo = new Map<Expr, boolean>();
      for (let i = 0; i < S.st.length; i++) if (S.st[i].t !== 'c' && containsMemo(S.st[i], test, memo)) S.st[i] = top();
      const segs = S.mem.segs;
      for (let i = 0; i < segs.length; i++) {
        const v = segs[i].v;
        if (v && v.t !== 'c' && containsMemo(v, test, memo)) segs[i] = { ...segs[i], v: top() };
      }
      return;
    }
    const seen = new Set<Expr>();
    const visit = (x: Expr): void => {
      if (seen.has(x) || x.t === 'c') return;
      seen.add(x);
      if (isNamed(x)) return;
      if (test(x)) {
        this.name(x);
        return;
      }
      switch (x.t) {
        case 'o':
        case 'rd':
          for (const y of x.a) visit(y);
          break;
        case 'cd':
        case 'code':
        case 'ret':
          visit(x.a);
          break;
        case 'mem':
          visit(x.a);
          if (x.n) visit(x.n);
          break;
        case 'sha':
          if (x.w) for (const y of x.w) visit(y);
          else if (x.r) visit(x.r);
          break;
      }
    };
    for (const x of S.st) visit(x);
    for (const s of S.mem.segs) if (s.v) visit(s.v);
  }

  /**
   * Execute the block starting at pc. The state is updated in place; the result says how the block ended (its
   * terminating statement, if any, is already in `out`).
   */
  run(pc: number, S: State): End {
    const code = this.code;
    let i = pc >= 0 && pc < code.at.length ? code.at[pc] : -1;
    if (i < 0 || pc >= code.end) return { k: 'fault', pc, why: `jump to ${hex(pc)}, which is not an instruction of the program` };
    const first = i;
    const st = S.st;
    const pop = (): Expr => st.pop()!;
    for (;;) {
      if (st.length > this.peak) this.peak = st.length;
      if (i >= code.n || code.pc[i] >= code.end) {
        const p = i < code.n ? code.pc[i] : code.bytes.length;
        if (code.metadataStart !== null && p >= code.metadataStart && p < code.bytes.length) return { k: 'fault', pc: p, why: 'execution reaches the compiler metadata' };
        this.emit({ k: 'stop', pc: p });
        return { k: 'halt', pc: p, why: 'stop' };
      }
      const o = code.op[i];
      const p = code.pc[i];
      this.curPc = p;
      if (o === JUMPDEST && i !== first) return { k: 'fall', next: p, pc: p };
      if (!this.tick()) return { k: 'fault', pc: p, why: this.budget.stopped! };
      if (!ASSIGNED[o] || o === INVALID) {
        this.emit({ k: 'invalid', op: o, pc: p });
        return { k: 'halt', pc: p, why: 'invalid' };
      }
      if (st.length < POPS[o] || (o >= 0x80 && o <= 0x8f && st.length < o - 0x7f) || (o >= 0x90 && o <= 0x9f && st.length < o - 0x8e))
        return { k: 'fault', pc: p, why: 'stack underflow' };
      // a push past 1,024 items halts the EVM: the code after it never runs (a function analyzed on its own counts the
      // items above its caller's markers only, which its real stack holds at least)
      if (st.length >= STACK_LIMIT && ((o >= 0x5f && o <= 0x8f) || PUSHES[o] > POPS[o]) && st.length - framed(st) >= STACK_LIMIT) {
        this.emit({ k: 'invalid', op: 0xfe, pc: p, why: `stack overflow: more than ${STACK_LIMIT.toLocaleString('en-US')} items, so the call fails here` });
        this.overflowed = true;
        return { k: 'halt', pc: p, why: 'invalid' };
      }
      if (o >= 0x5f && o <= 0x7f) {
        const e = lit(o === 0x5f ? 0n : pushValue(code, i));
        this.local.add(e);
        st.push(e);
      } else if (o >= 0x80 && o <= 0x8f) st.push(st[st.length - (o - 0x7f)]);
      else if (o >= 0x90 && o <= 0x9f) {
        const n = o - 0x8f;
        const t = st[st.length - 1];
        st[st.length - 1] = st[st.length - 1 - n];
        st[st.length - 1 - n] = t;
      } else if ((o >= 0x01 && o <= 0x0b) || (o >= 0x10 && o <= 0x1e) || o === 0x40 || o === 0x49) {
        const k = POPS[o];
        const a = st.splice(st.length - k).reverse();
        let r = op(o, a);
        if ((o === 0x01 || o === 0x03) && r.t === 'c' && a.some((x) => this.pcs.has(x)) && a.every((x) => x.t === 'c') && r.v < 1n << 32n && code.jumpdests.has(Number(r.v))) {
          r = lit(r.v);
          this.local.add(r);
        }
        st.push(r);
      } else
        switch (o) {
          case 0x00:
            this.emit({ k: 'stop', pc: p });
            return { k: 'halt', pc: p, why: 'stop' };
          case KECCAK: {
            const off = pop();
            const len = pop();
            st.push(this.keccak(S, off, len));
            break;
          }
          case CODESIZE:
            st.push(c(BigInt(code.bytes.length)));
            break;
          case PC: {
            const e = lit(BigInt(p));
            this.pcs.add(e);
            this.local.add(e);
            st.push(e);
            break;
          }
          case GAS:
            st.push(env(GAS));
            break;
          case 0x30:
          case 0x32:
          case 0x33:
          case 0x34:
          case 0x36:
          case 0x3a:
          case 0x41:
          case 0x42:
          case 0x43:
          case 0x44:
          case 0x45:
          case 0x46:
          case 0x48:
          case 0x4a:
            st.push(env(o));
            break;
          case CALLDATALOAD:
            st.push(cd(pop()));
            break;
          case BALANCE:
          case EXTCODESIZE:
          case EXTCODEHASH:
          case SLOAD:
          case TLOAD: {
            const a = pop();
            st.push(this.mode === 'explore' ? top() : rd(o, [a]));
            break;
          }
          case SELFBALANCE:
          case RETURNDATASIZE:
          case MSIZE:
            st.push(this.mode === 'explore' ? top() : rd(o, []));
            break;
          case MLOAD: {
            const a = pop();
            const v = S.mem.readWord(a, this.mctx);
            if (v) st.push(v);
            else {
              const n = mnorm(a);
              if (n) S.mem.flushRange(n.base, n.off, 32, this.mctx);
              else S.mem.flushAll(this.mctx);
              // (exploring: an unknown, so it never equals a read made after a write)
              const r = this.mode === 'explore' ? top() : memr(a, null);
              // the word now holds what was read, until something may overwrite it (then the read is named)
              if (n) S.mem.remember(n.base, n.off, r, p);
              st.push(r);
            }
            break;
          }
          case MSTORE:
          case MSTORE8: {
            const a = pop();
            const v = pop();
            this.clobber(S, K_MEM);
            this.effects.add(o);
            if (!S.mem.write(a, v, o === MSTORE ? 32 : 1, p, this.mctx)) this.emit({ k: 'mstore', a, val: v, n: o === MSTORE ? 32 : 1, pc: p });
            break;
          }
          case CALLDATACOPY:
          case CODECOPY:
          case RETURNDATACOPY: {
            const dst = pop();
            const off = pop();
            const len = pop();
            // before any call the return data is empty: copying a byte of it halts the EVM (EIP-211)
            if (o === RETURNDATACOPY && S.last === NO_CALL && off.t === 'c' && len.t === 'c' && off.v + len.v > 0n) {
              this.emit({ k: 'invalid', op: 0xfe, pc: p, why: 'RETURNDATACOPY past the end of the return data (no call made yet), so the call fails here' });
              return { k: 'halt', pc: p, why: 'invalid' };
            }
            this.clobber(S, K_MEM);
            this.effects.add(o);
            const src = o === CALLDATACOPY ? { k: 'calldata' as const, off } : o === CODECOPY ? { k: 'code' as const, off } : { k: 'returndata' as const, off, call: S.last };
            if (!S.mem.copy(dst, len, src, p, this.mctx)) this.emit({ k: 'mcopy', a: dst, n: len, src, pc: p });
            break;
          }
          case EXTCODECOPY: {
            const addr = pop();
            const dst = pop();
            const off = pop();
            const len = pop();
            this.clobber(S, K_MEM);
            this.effects.add(o);
            const src = { k: 'extcode' as const, addr, off };
            if (!S.mem.copy(dst, len, src, p, this.mctx)) this.emit({ k: 'mcopy', a: dst, n: len, src, pc: p });
            break;
          }
          case MCOPY: {
            const dst = pop();
            const from = pop();
            const len = pop();
            this.effects.add(o);
            this.memCopy(S, dst, from, len, p);
            break;
          }
          case POP:
            st.pop();
            break;
          case SSTORE:
          case TSTORE: {
            const slot = pop();
            const v = pop();
            this.clobber(S, o === SSTORE ? K_STORAGE : K_TRANSIENT);
            this.effects.add(o);
            this.emit({ k: 'sstore', slot, val: v, pc: p, ...(o === TSTORE ? { transient: true } : {}) });
            break;
          }
          case JUMP:
            return { k: 'jump', target: pop(), pc: p };
          case JUMPI: {
            const target = pop();
            const cond = pop();
            const next = i + 1 < code.n ? code.pc[i + 1] : code.bytes.length;
            return { k: 'jumpi', target, cond, next, pc: p };
          }
          case JUMPDEST:
            break;
          case 0xa0:
          case 0xa1:
          case 0xa2:
          case 0xa3:
          case 0xa4: {
            const off = pop();
            const len = pop();
            const topics: Expr[] = [];
            for (let t = 0; t < o - 0xa0; t++) topics.push(pop());
            const data = S.mem.region(off, len, false, this.mctx);
            this.effects.add(o);
            this.emit({ k: 'log', topics, data, pc: p });
            break;
          }
          case CREATE:
          case CREATE2: {
            const value = pop();
            const off = pop();
            const len = pop();
            const salt = o === CREATE2 ? pop() : null;
            const input = S.mem.region(off, len, false, this.mctx);
            this.clobber(S, K_STORAGE | K_TRANSIENT | K_BALANCE | K_RDSIZE);
            const s: Stmt = { k: 'create', op: o, value, input, salt, res: null, pc: p };
            const r = res(s, 0) as Res;
            s.res = r;
            this.name(r);
            this.effects.add(o);
            this.emit(s);
            S.last = s;
            st.push(r);
            break;
          }
          case CALL:
          case CALLCODE:
          case DELEGATECALL:
          case STATICCALL: {
            const gas = pop();
            const to = pop();
            const value = o === CALL || o === CALLCODE ? pop() : null;
            const inOff = pop();
            const inLen = pop();
            const outOff = pop();
            const outLen = pop();
            const free = isPrecompile(to) && (value === null || (value.t === 'c' && value.v === 0n));
            // the identity precompile (address 4) copies its input to its output: Vyper <= 0.3 copies memory that way.
            // A memory copy, not a call (it fails only when out of gas)
            const n = free && to.t === 'c' && to.v === 4n ? (inLen.t === 'c' && outLen.t === 'c' ? (inLen.v < outLen.v ? inLen : outLen) : eq(inLen, outLen) ? inLen : null) : null;
            if (n) {
              // (it writes memory, and its return data is new: a call that changes no state, as far as callers go)
              this.effects.add(MCOPY);
              this.effects.add(STATICCALL);
              this.memCopy(S, outOff, inOff, n, p);
              this.clobber(S, K_RDSIZE);
              S.last = null;
              st.push(c(1n));
              break;
            }
            // a precompile's input is plain words (no selector in front)
            const input = S.mem.region(inOff, inLen, !isPrecompile(to), this.mctx);
            this.clobber(S, o === STATICCALL || free ? K_RDSIZE : K_STORAGE | K_TRANSIENT | K_BALANCE | K_RDSIZE);
            const s: Stmt = { k: 'call', op: o, gas, to, value, input, outs: [], ok: null, pc: p };
            const r = res(s, 0) as Res;
            s.ok = r;
            this.name(r);
            // a call with no value to a precompile changes no state (the view flag): it counts as a static call
            this.effects.add(free ? STATICCALL : o);
            this.emit(s);
            this.clobber(S, K_MEM);
            if (!S.mem.copy(outOff, outLen, { k: 'returndata', off: c(0n), call: s }, p, this.mctx)) this.emit({ k: 'mcopy', a: outOff, n: outLen, src: { k: 'returndata', off: c(0n), call: s }, pc: p });
            S.last = s;
            st.push(r);
            break;
          }
          case RETURN: {
            const off = pop();
            const len = pop();
            this.emit({ k: 'return', data: S.mem.region(off, len, false, this.mctx), pc: p });
            return { k: 'halt', pc: p, why: 'return' };
          }
          case REVERT: {
            const off = pop();
            const len = pop();
            const data = S.mem.region(off, len, true, this.mctx);
            this.emit({ k: 'revert', data, why: decodeWhy(data), pc: p });
            return { k: 'halt', pc: p, why: 'revert' };
          }
          case SELFDESTRUCT: {
            const to = pop();
            this.effects.add(o);
            this.emit({ k: 'selfdestruct', to, pc: p });
            return { k: 'halt', pc: p, why: 'selfdestruct' };
          }
          default:
            this.emit({ k: 'invalid', op: o, pc: p });
            return { k: 'halt', pc: p, why: 'invalid' };
        }
      i++;
    }
  }

  /**
   * A copy within memory (MCOPY, the identity precompile): word by word when the source is known (a constant length up
   * to 1,024 bytes; a last partial word is merged with the bytes it lands on, as Vyper 0.4 copies a string of len + 32
   * bytes), else only the destination becomes unknown, and the copy is printed at once (a later write to its source
   * must not show through it). Never all of memory.
   */
  private memCopy(S: State, dst: Expr, from: Expr, len: Expr, pc: number): void {
    if (len.t === 'c' && len.v === 0n) return;
    const n = len.t === 'c' && len.v <= 1024n ? Number(len.v) : -1;
    const a = mnorm(from);
    const d = mnorm(dst);
    let words: Expr[] | null = null;
    let tail: Expr | null = null;
    if (n > 0 && a && d) {
      words = [];
      const full = Math.floor(n / 32);
      for (let w = 0; w < full && words; w++) {
        const x = S.mem.readWord(addrOf(a.base, a.off + 32 * w), this.mctx);
        if (x) words.push(x);
        else words = null;
      }
      if (words && n % 32) {
        tail = S.mem.readBytes(a.base, a.off + 32 * full, n % 32, this.mctx);
        if (!tail) words = null;
      }
    }
    this.clobber(S, K_MEM);
    if (words && d) {
      for (let w = 0; w < words.length; w++) S.mem.write(addrOf(d.base, d.off + 32 * w), words[w], 32, pc, this.mctx);
      if (tail) {
        const t = n % 32;
        const at = d.off + 32 * words.length;
        const rest = S.mem.readBytes(d.base, at + t, 32 - t, this.mctx);
        if (rest) {
          const hi = assembled(op(SHL, [c(BigInt(8 * (32 - t))), tail]), tail);
          S.mem.write(addrOf(d.base, at), assembled(op(OR, [hi, rest]), hi, rest), 32, pc, this.mctx);
        }
        // the bytes after the tail are not known: the tail goes in byte by byte (a revert reason stays readable), each
        // byte as BYTE(i, x) (an x & 0xff would read as a uint8 cast of x)
        else for (let j = 0; j < t; j++) S.mem.write(addrOf(d.base, at + j), op(BYTE, [c(BigInt(32 - t + j)), tail]), 1, pc, this.mctx);
      }
      return;
    }
    // the source is not known: what is pending there is printed (the copy reads it), then the copy itself
    if (a) S.mem.flushRange(a.base, a.off, n >= 0 ? n : -1, this.mctx);
    else S.mem.flushAll(this.mctx);
    const src = { k: 'memory' as const, off: from };
    if (S.mem.copy(dst, len, src, pc, this.mctx)) {
      const i = S.mem.segs.length - 1;
      S.mem.segs[i] = { ...S.mem.segs[i], printed: true };
    }
    this.emit({ k: 'mcopy', a: dst, n: len, src, pc });
  }

  /** KECCAK256 over memory: of the known words when the region is small and known, else of the region. */
  private keccak(S: State, off: Expr, len: Expr): Expr {
    if (len.t === 'c' && len.v > 0n && len.v <= 32n * 8n && len.v % 32n === 0n) {
      const d = S.mem.region(off, len, false, this.mctx);
      if (d.k === 'words') return sha(d.w, null);
      return this.mode === 'explore' ? top() : sha(null, memr(off, len));
    }
    const n = mnorm(off);
    if (n) S.mem.flushRange(n.base, n.off, len.t === 'c' && len.v < 1n << 32n ? Number(len.v) : -1, this.mctx);
    else S.mem.flushAll(this.mctx);
    return this.mode === 'explore' ? top() : sha(null, memr(off, len));
  }
}

/** The caller's items at the bottom of a function analyzed on its own (markers): not counted against the stack limit. */
export function framed(st: Expr[]): number {
  let k = 0;
  while (k < st.length && st[k].t === 'mark' && (st[k] as { i: number }).i >= 0) k++;
  return k;
}

function mnorm(e: Expr): { base: Expr | null; off: number } | null {
  if (e.t === 'c') return e.v < 1n << 32n ? { base: null, off: Number(e.v) } : null;
  if (e.t === 'o' && e.op === 0x01 && e.a[1].t === 'c' && e.a[1].v < 1n << 32n) return { base: e.a[0], off: Number(e.a[1].v) };
  return { base: e, off: 0 };
}

export const hex = (n: number | bigint): string => `0x${n.toString(16)}`;

/** Error(string), Panic(uint256) or a custom error, from a revert's data. */
export function decodeWhy(d: Data): Why | null {
  if (d.k !== 'words' || d.pre === undefined || d.pre === null) return null;
  const w = d.w;
  if (d.pre === 0x4e487b71n && w.length === 1 && w[0].t === 'c') return { k: 'panic', code: w[0].v };
  if (d.pre === 0x08c379a0n && w.length >= 2 && w[0].t === 'c' && w[0].v === 32n && w[1].t === 'c') {
    const n = Number(w[1].v);
    if (w[1].v <= BigInt(32 * (w.length - 2)) && w.slice(2).every((x) => x.t === 'c')) {
      const bytes: number[] = [];
      for (const x of w.slice(2) as C[]) for (let j = 31; j >= 0; j--) bytes.push(Number((x.v >> BigInt(8 * j)) & 0xffn));
      const s = Buffer.from(bytes.slice(0, n)).toString('utf8');
      return { k: 'error', msg: s };
    }
  }
  return { k: 'custom', sel: d.pre, args: w };
}

/** The negation of a condition. */
export function not(e: Expr): Expr {
  return op(0x15, [e]);
}
