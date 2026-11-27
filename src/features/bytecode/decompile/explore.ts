/**
 * Control flow of one function, by abstract interpretation of the stack.
 *
 * A node is a basic block in a context: its pc, the stack height, the return addresses on the stack (constants
 * pushed by a PUSH that are JUMPDESTs) and markers. The same block reached with other return addresses on the stack
 * (an internal function called from two places, inlined) is another node, so every jump, returns included, resolves
 * to constants. Values other than those are joined to unknowns where paths meet, so exploration ends.
 *
 * Internal functions are found the way solc and Vyper call them: a JUMP to a JUMPDEST while a return address the
 * function pushed itself (not one of an inlined call still running) sits below the top. The callee is analyzed on
 * its own (a summary: how many items it consumes below the return address, how many results it leaves, its effects,
 * its size, where it is called from) with markers for the caller's items; a call is then either summarized (the
 * continuation gets the results) or followed (inlined, the return address remembered as a frame).
 *
 * The dispatcher (the root function, from pc 0) stops at the entry of each public function: the branch where a
 * comparison of the selector with a constant holds, or a jump through a selector-indexed jump table (Vyper 0.3.10+
 * sparse buckets are enumerated by bucket; dense tables by the candidate selectors, each verified by reaching a
 * constant target).
 */
import {
  AND,
  EQ,
  GAS,
  OR,
  op,
  ISZERO,
  MOD,
  SUB,
  XOR,
  c,
  contains,
  eq,
  isSelector,
  mark,
  arg as argOf,
  setKnownSelector,
  setOnCreate,
  setTrialNamed,
  size,
  subst,
  top,
  type C,
  type Expr,
  type Mark,
} from './ir.ts';
import { Mem, type Seg } from './memory.ts';
import { type Code } from './code.ts';
import { Lifter, STACK_LIMIT, STATE_OPS, cloneState, framed, hex, holds, remap, type Budget, type End, type State } from './lift.ts';

export type Shared = {
  code: Code;
  budget: Budget;
  solidity: boolean;
  /** Selectors to try on a jump table the dispatcher reads (from selectors.ts and from the comparisons found). */
  candidates: bigint[];
  warnings: string[];
  /**
   * What the shared CFG (cfg.ts, the listing's analysis) found for jumps, over all contexts at once: the targets of
   * those it resolved (when it ran to completion), and those it could not resolve.
   */
  listing?: { targets: Map<number, number[]>; unresolved: Set<number> };
  /** Development only: a line per phase (steps and time). */
  trace?: (msg: string) => void;
};

/** What the listing's analysis says about a jump the decompiler could not resolve in some context, or ''. */
export function listingSays(sh: Shared, pc: number): string {
  const t = sh.listing?.targets.get(pc);
  if (t) return ` (the listing's analysis resolves it, over every context, to ${t.map((x) => hex(x)).join(', ')})`;
  if (sh.listing?.unresolved.has(pc)) return " (the listing's analysis could not resolve it either)";
  return '';
}

/** What a function leaves in a result position: a new value, or one it was given (its return address, a caller item, an argument). */
export type Shape = 'res' | { mark: number } | { arg: number };

export type Summary = {
  key: string;
  entry: number;
  d: number;
  returns: boolean;
  below: number;
  results: number;
  /** Per result position; a value it was given is passed back as the caller's value. */
  shape: Shape[];
  improper: string | null;
  effects: Set<number>;
  /** Instructions in its own blocks (each block once). */
  size: number;
  /** pcs of the JUMPs that call it (summarized calls only). */
  sites: Set<number>;
  recursive: boolean;
  done: boolean;
  callees: Set<string>;
  /** It writes memory (or calls something that may). */
  writesMem: boolean;
  /**
   * The most items it (and what it calls) has on the stack above its caller's items below the return address: a call
   * with j such items takes the stack to j + peak. Recursion counts one level more than the call it makes (Summaries
   * recount).
   */
  peak: number;
  /** Per callee summarized: the most items of its own below such a call's return address (the call adds the callee's peak). */
  heights: Map<string, number>;
  /** The callees that were still being analyzed when it was (recursion), whose items its peak counted only once they were done. */
  back: Set<string>;
};

export type FnKind = 'root' | 'public' | 'private';
export type FnSpec = {
  id: string;
  kind: FnKind;
  entryPc: number;
  entry: State;
  sel: bigint | null;
  /** A private function's frame: K caller markers, its return address, d arguments. */
  frame: { K: number; d: number } | null;
  /** The summary to use for a call (summarized), or null to follow it (inlined). */
  summarize: (calleeKey: string) => Summary | null;
  /**
   * What is known about a callee (its summary), for calls that are followed: only one that returns through the
   * return address makes the JUMP a call (a constant that merely is a JUMPDEST, like a Vyper memory offset, does not).
   */
  callInfo?: (calleeKey: string) => Summary | null;
};

export type GEdge = { to: string; kind: 'then' | 'else' | 'jump' | 'fall' | 'call' | 'spec'; spec?: string };
export type GNode = {
  key: string;
  pc: number;
  S: State;
  succ: GEdge[];
  preds: Set<string>;
  /** How the block ends: jump, jumpi, fall, halt:<why>, ret, call, unresolved, fault, entry (only stop edges). */
  end: string;
  cond?: Expr;
  /** Root: the selectors whose entry is reached from here, per successor pc. */
  stops?: Map<number, bigint[]>;
  instrs: number;
};
export type Entry = { sel: bigint; pc: number; S: State; from: string };
export type Graph = {
  fn: FnSpec;
  nodes: Map<string, GNode>;
  entry: string;
  entries: Map<bigint, Entry>;
  complete: boolean;
  why: string | null;
  unresolved: number[];
  faults: { pc: number; why: string }[];
  effects: Set<number>;
  rets: { below: number; results: number; shape: Shape[] }[];
  calls: { site: number; callee: string }[];
  /** The highest the stack gets, the summarized calls' own items included (Summary.peak, before the frame is taken off). */
  peak: number;
  /** Per callee summarized: the most items below such a call's return address. */
  heights: Map<string, number>;
};

/* ------------------------------------------------------------------ transfer: where a block goes */

/** A successor; `cond` is when a jump-table successor is taken (none: every other selector). */
export type Succ = { pc: number; S: State; kind: GEdge['kind']; spec?: string; stopSel?: bigint; cond?: Expr };
export type Tr =
  | { k: 'succ'; succs: Succ[]; cond?: Expr }
  | { k: 'halt'; why: string }
  | { k: 'ret'; vals: Expr[]; below: number; shape: Shape[] }
  | { k: 'call'; callee: Summary; args: Expr[]; site: number; ret: number; base: Expr[]; S: State; j: number }
  | { k: 'fault'; why: string; pc: number }
  | { k: 'unresolved'; pc: number; target: Expr };

const isJd = (code: Code, v: bigint): boolean => v < 1n << 32n && code.jumpdests.has(Number(v));

/** The return address of a call at this JUMP: the topmost constant the function pushed that is a JUMPDEST. */
function findCall(L: Lifter, S: State, target: bigint): number {
  for (let j = S.st.length - 1; j >= 0; j--) {
    const x = S.st[j];
    if (x.t === 'c' && x.lit && x.v !== target && L.local.has(x) && !S.spent.includes(x) && isJd(L.code, x.v) && !S.frames.includes(x)) return j;
  }
  return -1;
}

/** The selector comparison a JUMPI condition makes: which branch means "the selector is sel". */
export function selMatch(cond: Expr): { sel: bigint; onTrue: boolean } | null {
  let e = cond;
  let neg = false;
  for (let i = 0; i < 4 && e.t === 'o' && e.op === ISZERO; i++) {
    e = e.a[0];
    neg = !neg;
  }
  if (e.t !== 'o') return null;
  const pair = (x: Expr, y: Expr): bigint | null => (isSelector(x) && y.t === 'c' && y.v < 1n << 32n ? y.v : isSelector(y) && x.t === 'c' && x.v < 1n << 32n ? x.v : null);
  if (e.op === EQ) {
    const s = pair(e.a[0], e.a[1]);
    return s === null ? null : { sel: s, onTrue: !neg };
  }
  if (e.op === XOR || e.op === SUB) {
    const s = pair(e.a[0], e.a[1]);
    return s === null ? null : { sel: s, onTrue: neg };
  }
  if (e.op === AND) {
    // vyper 0.4: (selector == s) and (calldatasize > 3)
    for (const x of e.a) {
      if (x.t === 'o' && x.op === EQ) {
        const s = pair(x.a[0], x.a[1]);
        if (s !== null) return { sel: s, onTrue: !neg };
      }
    }
  }
  return null;
}

/** A bucket index MOD(selector, n) or AND(selector, n - 1) inside e. */
function findBucket(e: Expr): { node: Expr; n: number } | null {
  let found: { node: Expr; n: number } | null = null;
  contains(e, (x) => {
    if (found) return true;
    if (x.t === 'o' && (x.op === MOD || x.op === AND) && isSelector(x.a[0]) && x.a[1].t === 'c') {
      const n = x.op === MOD ? x.a[1].v : x.a[1].v + 1n;
      if (n >= 1n && n <= 4096n && (x.op === MOD || (n & (n - 1n)) === 0n)) found = { node: x, n: Number(n) };
    }
    return false;
  });
  return found;
}

function substState(S: State, f: (x: Expr) => Expr | undefined): State {
  const memo = new Map<Expr, Expr>();
  const st = S.st.map((x) => subst(x, f, memo));
  const segs: Seg[] = S.mem.segs.map((s) => ({ ...s, v: s.v ? subst(s.v, f, memo) : null, n: s.n ? subst(s.n, f, memo) : null, src: s.src ? { ...s.src, off: subst(s.src.off, f, memo) } as Seg['src'] : null }));
  return { st, mem: new Mem(segs, S.mem.zero), last: S.last, frames: remap(S.st, st, S.frames), spent: remap(S.st, st, S.spent) };
}

export function transfer(L: Lifter, fn: FnSpec, S: State, end: End, candidates: bigint[]): Tr {
  const code = L.code;
  switch (end.k) {
    case 'halt':
      return { k: 'halt', why: end.why };
    case 'fault':
      return { k: 'fault', why: end.why, pc: end.pc };
    case 'fall':
      return { k: 'succ', succs: [{ pc: end.next, S, kind: 'fall' }] };
    case 'jumpi': {
      const t = end.target;
      const cond = end.cond;
      const fall: Succ = { pc: end.next, S, kind: 'else' };
      if (!(t.t === 'c' && isJd(code, t.v))) {
        if (cond.t === 'c' && cond.v === 0n) return { k: 'succ', succs: [fall] };
        if (t.t === 'c' && cond.t === 'c') return { k: 'fault', why: `conditional jump to ${hex(t.v)}, which is not a JUMPDEST`, pc: end.pc };
        // the EVM checks the destination only when the jump is taken: with the condition false the code goes on, and
        // with it true the call fails there (a bad jump is an exceptional halt). Taken side: a require, not the block
        if (t.t === 'c') {
          L.emit({ k: 'require', cond: op(ISZERO, [cond]), why: null, data: null, pc: end.pc, note: `otherwise a jump to ${hex(t.v)} (not a JUMPDEST) fails the call` });
          return { k: 'succ', succs: [fall] };
        }
        return { k: 'unresolved', pc: end.pc, target: t };
      }
      const taken: Succ = { pc: Number(t.v), S, kind: 'then' };
      // a conditional return from an inlined call: the taken side leaves the callee
      const leave = (x: State) => {
        const fi = x.frames.lastIndexOf(t);
        if (fi >= 0) x.frames.length = fi;
      };
      if (cond.t === 'c') {
        if (cond.v !== 0n) leave(S);
        return { k: 'succ', succs: [cond.v !== 0n ? taken : fall], cond };
      }
      const S2 = cloneState(S);
      fall.S = S2;
      leave(S);
      if (L.mode === 'explore') {
        // what each edge implies about the value the condition tested, as the shared CFG refines its edges (cfg.ts):
        // solc's try/catch tests a call's success flag twice, and without this the failure path reaches the success
        // code one stack item short (an unresolved return jump, or a stack underflow). Exploring only: the walker
        // follows the explored edges (a condition the exploration found constant has one successor), and its
        // statements keep the tested value's name.
        const facts = edgeFacts(cond);
        if (facts.taken.length) taken.S = refined(S, facts.taken);
        if (facts.fall.length) fall.S = refined(S2, facts.fall);
      }
      if (fn.kind === 'root') {
        const m = selMatch(cond);
        if (m) (m.onTrue ? taken : fall).stopSel = m.sel;
      }
      return { k: 'succ', succs: [taken, fall], cond };
    }
    case 'jump': {
      const t = end.target;
      if (t.t === 'mark') {
        if (t.i === -1 && fn.frame) {
          const K = fn.frame.K;
          let j = 0;
          while (j < K && j < S.st.length && S.st[j].t === 'mark' && (S.st[j] as Mark).i === K - 1 - j) j++;
          const vals = S.st.slice(j);
          const shape: Shape[] = vals.map((v) => (v.t === 'mark' ? { mark: v.i } : v.t === 'arg' ? { arg: v.i } : 'res'));
          return { k: 'ret', vals, below: K - j, shape };
        }
        return { k: 'fault', why: 'jumps to a value of its caller (not its return address)', pc: end.pc };
      }
      if (t.t !== 'c' || t.v >= 1n << 32n) {
        if (fn.kind === 'root' && contains(t, isSelector)) {
          const succs = jumpTable(L, S, t, candidates);
          if (succs.length) return { k: 'succ', succs };
        }
        return { k: 'unresolved', pc: end.pc, target: t };
      }
      const tv = Number(t.v);
      const fi = S.frames.lastIndexOf(t);
      if (fi >= 0) {
        S.frames.length = fi;
        return { k: 'succ', succs: [{ pc: tv, S, kind: 'jump' }] };
      }
      if (!code.jumpdests.has(tv)) return { k: 'fault', why: `jump to ${hex(tv)}, which is not a JUMPDEST`, pc: end.pc };
      const j = findCall(L, S, t.v);
      if (j >= 0) {
        const d = S.st.length - 1 - j;
        const key = `${tv}:${d}`;
        const sum = fn.summarize(key);
        // A callee that could take the stack past the EVM's limit on top of the caller's j items is followed instead,
        // so lift.ts halts each path where the limit is reached: summarized, the code after the call would read as
        // running (a honeypot's drain behind a call that always overflows). (A function analyzed on its own counts its
        // own items, as lift.ts does; its summary's peak takes the rest to its callers.)
        const fits = !sum || j - framed(S.st) + sum.peak <= STACK_LIMIT;
        if (sum && !sum.improper && j - sum.below >= 0 && fits) {
          S.spent.push(S.st[j]);
          const args = [...S.st.slice(j - sum.below, j), ...S.st.slice(j + 1)];
          return { k: 'call', callee: sum, args, site: end.pc, ret: Number((S.st[j] as C).v), base: S.st.slice(0, j - sum.below), S, j };
        }
        const info = sum ?? fn.callInfo?.(key) ?? null;
        if (info && !info.improper && info.returns) {
          S.spent.push(S.st[j]);
          S.frames.push(S.st[j]);
        }
      }
      return { k: 'succ', succs: [{ pc: tv, S, kind: 'jump' }] };
    }
  }
}

/**
 * The values a JUMPI's edges pin down, as cfg.ts refines them: taken (cond != 0), ISZERO(x) means x = 0 and EQ(x, k)
 * means x = k; not taken (cond = 0), the condition itself is 0, ISZERO(EQ(x, k)) means x = k and ISZERO(ISZERO(x))
 * means x = 0. (EQ keeps its constant second: ir.ts op.)
 */
export function edgeFacts(cond: Expr): { taken: [Expr, bigint][]; fall: [Expr, bigint][] } {
  const eqK = (e: Expr): [Expr, bigint] | null => (e.t === 'o' && e.op === EQ && e.a[1].t === 'c' && e.a[0].t !== 'c' ? [e.a[0], e.a[1].v] : null);
  const taken: [Expr, bigint][] = [];
  const fall: [Expr, bigint][] = [[cond, 0n]];
  if (cond.t === 'o' && cond.op === ISZERO) {
    const x = cond.a[0];
    taken.push([x, 0n]);
    const k = eqK(x);
    if (k) fall.push(k);
    if (x.t === 'o' && x.op === ISZERO) fall.push([x.a[0], 0n]);
  } else {
    const k = eqK(cond);
    if (k) taken.push(k);
  }
  // constants need nothing; a caller's item (a marker) stays one, since node keys are made of them
  const keep = (l: [Expr, bigint][]) => l.filter(([x]) => x.t !== 'c' && x.t !== 'mark');
  return { taken: keep(taken), fall: keep(fall) };
}

/**
 * S with each tested value replaced by what it is known to be, in the stack slots and memory words that hold it (as
 * cfg.ts refines the slots holding the tested value): the same value, the object a DUP copied or an equal unnamed one.
 * A value read from the gas counter is matched only by identity (two GAS reads are equal in shape, not in value).
 * Only whole slots and words, as cfg.ts does: rebuilding every expression of the state on every edge took most of the
 * exploration's time on large Vyper code, and its rebuilt copies of memory segments no longer matched the originals
 * where paths join, so memory that both paths shared was forgotten there.
 */
function refined(S: State, facts: [Expr, bigint][]): State {
  const shaped = facts.map(([t]) => !contains(t, (y) => y.t === 'env' && y.op === GAS));
  const known = (x: Expr): Expr | null => {
    for (let i = 0; i < facts.length; i++) {
      const [t, v] = facts[i];
      if (x === t || (shaped[i] && x.t === t.t && eq(x, t))) return c(v);
    }
    return null;
  };
  let st: Expr[] | null = null;
  for (let i = 0; i < S.st.length; i++) {
    const k = known(S.st[i]);
    if (k) (st ??= S.st.slice())[i] = k;
  }
  let segs: Seg[] | null = null;
  for (let i = 0; i < S.mem.segs.length; i++) {
    const s = S.mem.segs[i];
    const k = s.v && (s.kind === 'w' || s.kind === 'b') ? known(s.v) : null;
    if (k) (segs ??= S.mem.segs.slice())[i] = { ...s, v: k };
  }
  if (!st && !segs) return S;
  const st2 = st ?? S.st;
  return { st: st2, mem: segs ? new Mem(segs, S.mem.zero) : S.mem, last: S.last, frames: remap(S.st, st2, S.frames), spent: remap(S.st, st2, S.spent) };
}

/** Successors of a jump whose target the selector picks out of a table in the code. */
function jumpTable(L: Lifter, S: State, t: Expr, candidates: bigint[]): Succ[] {
  const code = L.code;
  const out: Succ[] = [];
  const bucket = findBucket(t);
  if (bucket) {
    const byTarget = new Map<number, number[]>();
    for (let b = 0; b < bucket.n; b++) {
      const v = subst(t, (x) => (x === bucket.node ? c(BigInt(b)) : undefined));
      if (v.t === 'c' && isJd(code, v.v)) {
        const k = Number(v.v);
        if (!byTarget.has(k)) byTarget.set(k, []);
        byTarget.get(k)!.push(b);
      }
    }
    for (const [pc, bs] of byTarget) {
      const S2 = bs.length === 1 ? substState(S, (x) => (x === bucket.node ? c(BigInt(bs[0])) : undefined)) : cloneState(S);
      let cond: Expr | null = null;
      for (const b of bs) {
        const e = op(EQ, [bucket.node, c(BigInt(b))]);
        cond = cond ? op(OR, [cond, e]) : e;
      }
      out.push({ pc, S: S2, kind: 'spec', spec: `bucket ${bs.length === 1 ? bs[0] : bs.join(',')} of ${bucket.n}`, cond: cond! });
    }
    // the most common target (empty buckets: the fallback) is the default, the others are cases
    if (out.length > 1) {
      let big = 0;
      for (let i = 1; i < out.length; i++) if ((byTarget.get(out[i].pc)?.length ?? 0) > (byTarget.get(out[big].pc)?.length ?? 0)) big = i;
      if ((byTarget.get(out[big].pc)?.length ?? 0) > 1) delete out[big].cond;
    }
    if (out.length) return out;
  }
  const seen = new Set<bigint>();
  for (const s of candidates) {
    if (seen.has(s)) continue;
    seen.add(s);
    const f = (x: Expr) => (isSelector(x) ? c(s) : undefined);
    const v = subst(t, f);
    if (v.t === 'c' && isJd(code, v.v)) out.push({ pc: Number(v.v), S: substState(S, f), kind: 'spec', spec: `selector ${hex(s)}`, stopSel: s, cond: op(EQ, [selectorExpr(), c(s)]) });
  }
  // any other selector: the table sends it on to the fallback
  let other = 0n;
  while (seen.has(other)) other++;
  const f = (x: Expr) => (isSelector(x) ? c(other) : undefined);
  const v = subst(t, f);
  if (v.t === 'c' && isJd(code, v.v) && !out.some((o) => o.pc === Number(v.v))) out.push({ pc: Number(v.v), S: cloneState(S), kind: 'spec', spec: 'other selectors' });
  return out;
}

/** SHR(224, CALLDATALOAD(0)), built without folding (a public function's lifting folds it to its selector). */
const selectorExpr = (): Expr => ({ t: 'o', op: 0x1c, a: [c(224n), { t: 'cd', a: c(0n) }] });

/* ------------------------------------------------------------------ the graph */

/**
 * The node key: pc, stack height, return addresses and markers by position (on the stack, and in memory at constant
 * offsets: Vyper 0.1/0.2 callees save their return address there), and which of them are active frames.
 */
export function keyOf(code: Code, pc: number, S: State, spec = ''): string {
  let k = `${pc}|${S.st.length}`;
  for (let i = 0; i < S.st.length; i++) {
    const x = S.st[i];
    if (x.t === 'c' && x.lit && isJd(code, x.v)) k += `|${i}:${x.v}${S.frames.includes(x) ? 'f' : S.spent.includes(x) ? 's' : ''}`;
    else if (x.t === 'mark') k += `|${i}m${x.i}`;
  }
  // memory words by offset, the newest at each (the walker's merges and loops rebuild memory in another order than
  // the writes that made it, and the key must not depend on that)
  const words: [number, string][] = [];
  const seen = new Set<number>();
  for (let i = S.mem.segs.length - 1; i >= 0; i--) {
    const s = S.mem.segs[i];
    if (s.base !== null || s.kind !== 'w' || !s.v || seen.has(s.off)) continue;
    seen.add(s.off);
    const x = s.v;
    if (x.t === 'c' && x.lit && isJd(code, x.v)) words.push([s.off, `|M${s.off}:${x.v}${S.frames.includes(x) ? 'f' : S.spent.includes(x) ? 's' : ''}`]);
    else if (x.t === 'mark' && x.i === -1) words.push([s.off, `|M${s.off}r`]);
  }
  words.sort((a, b) => a[0] - b[0]);
  for (const [, w] of words) k += w;
  return spec ? `${k}|${spec}` : k;
}

const BIG = 48;
/**
 * The state kept at a node: big values are dropped to unknowns (exploration only needs constants), except, in the
 * dispatcher, values computed from the selector (a jump table's lookup is resolved from them).
 */
function abstract(S: State, keepSel: boolean): State {
  const big = (x: Expr) => x.t !== 'c' && x.t !== 'mark' && size(x, BIG + 1) > BIG && !(keepSel && contains(x, isSelector));
  const st = S.st.map((x) => (big(x) ? top() : x));
  const segs = S.mem.segs.map((s) => (s.v && big(s.v) ? { ...s, v: top() } : s));
  return { st, mem: new Mem(segs, S.mem.zero), last: S.last, frames: remap(S.st, st, S.frames), spent: remap(S.st, st, S.spent) };
}

/** Two segments may cover the same byte (different bases may alias). */
function overlap(a: Seg, b: Seg): boolean {
  const sameBase = a.base === b.base || (a.base !== null && b.base !== null && eq(a.base, b.base));
  if (!sameBase) return true;
  const aEnd = a.len < 0 ? Infinity : a.off + a.len;
  const bEnd = b.len < 0 ? Infinity : b.off + b.len;
  return a.off < bEnd && b.off < aEnd;
}
const isCodeWord = (v: Expr | null, jumpdests: Set<number>): boolean => !!v && ((v.t === 'mark' && v.i === -1) || (v.t === 'c' && !!v.lit && v.v < 1n << 32n && jumpdests.has(Number(v.v))));

/** Join an incoming state into a node's state; true when the node's state changed. */
function join(n: State, S: State, jumpdests: Set<number>): boolean {
  let changed = false;
  for (let i = 0; i < n.st.length && i < S.st.length; i++) {
    const a = n.st[i];
    if (a.t === 'top') continue;
    if (!eq(a, S.st[i])) {
      n.st[i] = top();
      changed = true;
    }
  }
  // memory: keep what both have (the same segment, or the same range with an equal value). A range only one side
  // has, or with different values, is unknown, and so is a kept segment that such a write, newer than it on that
  // path, overlaps (it must not show through). Code addresses at constant offsets are never overwritten with data.
  const inc = S.mem.segs;
  const same = (s: Seg, x: Seg) =>
    x === s || (x.kind === s.kind && x.off === s.off && x.len === s.len && (x.base === s.base || (!!x.base && !!s.base && eq(x.base, s.base))) && (x.v === s.v || (!!x.v && !!s.v && eq(x.v, s.v))) && x.src === s.src);
  const at = new Map<Seg, number>();
  const dropped: number[] = [];
  n.mem.segs.forEach((s, j) => {
    const i = inc.findIndex((x) => same(s, x));
    if (i >= 0) at.set(s, i);
    else dropped.push(j);
  });
  const extras: number[] = [];
  inc.forEach((x, i) => {
    if (!n.mem.segs.some((s) => same(s, x))) extras.push(i);
  });
  if (dropped.length || extras.length) {
    const keep: Seg[] = [];
    n.mem.segs.forEach((k, jk) => {
      const ik = at.get(k);
      if (ik === undefined) return;
      const code = k.base === null && isCodeWord(k.v, jumpdests);
      const hidden = !code && (dropped.some((j) => j > jk && overlap(n.mem.segs[j], k)) || extras.some((i) => i > ik && overlap(inc[i], k)));
      if (!hidden) keep.push(k);
    });
    if (keep.length !== n.mem.segs.length) {
      n.mem.segs = keep;
      changed = true;
    }
    if (n.mem.zero) {
      n.mem.zero = false;
      changed = true;
    }
  }
  if (!S.mem.zero && n.mem.zero) {
    n.mem.zero = false;
    changed = true;
  }
  if (n.last !== S.last && n.last !== null) {
    n.last = null;
    changed = true;
  }
  return changed;
}

/**
 * Most stack items and memory words the contexts of one exploration keep (about 24 MB of references). Compiled code
 * stays far below it: its stacks hold tens of items.
 */
const MAX_CELLS = 3_000_000;

/** Abstract interpretation of a function from its entry; `maxNodes` bounds the contexts explored. */
export function explore(sh: Shared, fn: FnSpec, maxNodes: number): Graph {
  const L = new Lifter(sh.code, sh.budget, sh.solidity);
  const saved = { sel: setKnownSelector(null), create: setOnCreate(null), trial: setTrialNamed(null) };
  L.begin('explore', fn.sel);
  const g: Graph = {
    fn,
    nodes: new Map(),
    entry: '',
    entries: new Map(),
    complete: true,
    why: null,
    unresolved: [],
    faults: [],
    effects: L.effects,
    rets: [],
    calls: [],
    peak: 0,
    heights: new Map(),
  };
  const work: string[] = [];
  const queued = new Set<string>();
  /** Blocks whose run ended at the EVM's stack limit. */
  const overflows = new Set<number>();
  // what the nodes hold: every new context keeps a copy of its stack and memory, so a loop that grows the stack (each
  // round a new context, up to the EVM's 1,024 items) is bounded by this, not by the number of nodes alone
  let cells = 0;
  const add = (pc: number, S: State, spec: string | undefined, from: string | null): string | null => {
    if ((g.nodes.size & 63) === 63 && !sh.budget.stopped && Date.now() > sh.budget.deadline) sh.budget.stopped = 'deadline reached';
    const key = keyOf(sh.code, pc, S, spec);
    let n = g.nodes.get(key);
    if (!n) {
      if (g.nodes.size >= maxNodes) {
        g.complete = false;
        g.why ??= `more than ${maxNodes.toLocaleString('en-US')} blocks in context`;
        return null;
      }
      cells += S.st.length + S.mem.segs.length;
      if (cells > MAX_CELLS) {
        g.complete = false;
        g.why ??= `its contexts hold more than ${MAX_CELLS.toLocaleString('en-US')} stack items and memory words (a loop that grows the stack)`;
        return null;
      }
      n = { key, pc, S: abstract(S, fn.kind === 'root'), succ: [], preds: new Set(), end: '', instrs: 0 };
      g.nodes.set(key, n);
      work.push(key);
      queued.add(key);
    } else if (join(n.S, abstract(S, fn.kind === 'root'), sh.code.jumpdests) && !queued.has(key)) {
      work.push(key);
      queued.add(key);
    }
    if (from !== null) n.preds.add(from);
    return key;
  };
  const edge = (n: GNode, to: string | null, kind: GEdge['kind'], spec?: string) => {
    if (to === null) return;
    if (!n.succ.some((e) => e.to === to && e.kind === kind)) n.succ.push({ to, kind, ...(spec ? { spec } : {}) });
  };
  try {
    g.entry = add(fn.entryPc, fn.entry, undefined, null) ?? '';
    while (work.length) {
      if (sh.budget.stopped) {
        g.complete = false;
        g.why ??= sh.budget.stopped;
        break;
      }
      const key = work.pop()!;
      queued.delete(key);
      const n = g.nodes.get(key)!;
      const S = cloneState(n.S);
      L.overflowed = false;
      const end = L.run(n.pc, S);
      if (L.overflowed) overflows.add(n.pc);
      n.instrs = Math.max(n.instrs, instrCount(sh.code, n.pc, end));
      const tr = transfer(L, fn, S, end, sh.candidates);
      switch (tr.k) {
        case 'halt':
          n.end = `halt:${tr.why}`;
          break;
        case 'fault':
          n.end = 'fault';
          if (!g.faults.some((f) => f.pc === tr.pc)) g.faults.push({ pc: tr.pc, why: tr.why });
          if (sh.budget.stopped) {
            g.complete = false;
            g.why ??= sh.budget.stopped;
          }
          break;
        case 'unresolved':
          n.end = 'unresolved';
          if (!g.unresolved.includes(tr.pc)) g.unresolved.push(tr.pc);
          break;
        case 'ret':
          n.end = 'ret';
          g.rets.push({ below: tr.below, results: tr.vals.length, shape: tr.shape });
          break;
        case 'call': {
          n.end = 'call';
          const s = tr.callee;
          s.sites.add(tr.site);
          if (!g.calls.some((x) => x.site === tr.site && x.callee === s.key)) g.calls.push({ site: tr.site, callee: s.key });
          g.peak = Math.max(g.peak, tr.j + s.peak);
          g.heights.set(s.key, Math.max(g.heights.get(s.key) ?? 0, tr.j));
          if (s.returns) {
            const S2 = continuation(L, tr, s);
            edge(n, add(tr.ret, S2, undefined, key), 'call');
          }
          break;
        }
        case 'succ': {
          n.end = tr.succs.length === 2 ? 'jumpi' : tr.succs[0]?.kind === 'fall' ? 'fall' : tr.succs[0]?.kind === 'spec' ? 'table' : tr.cond ? 'jumpi' : 'jump';
          if (tr.cond) n.cond = tr.cond;
          for (const s of tr.succs) {
            if (s.stopSel !== undefined) {
              if (!g.entries.has(s.stopSel)) g.entries.set(s.stopSel, { sel: s.stopSel, pc: s.pc, S: cloneState(s.S), from: key });
              n.stops ??= new Map();
              const l = n.stops.get(s.pc) ?? [];
              if (!l.includes(s.stopSel)) l.push(s.stopSel);
              n.stops.set(s.pc, l);
              continue;
            }
            edge(n, add(s.pc, s.S, s.kind === 'spec' ? s.spec : undefined, key), s.kind, s.spec);
          }
          break;
        }
      }
    }
  } finally {
    L.end();
    setKnownSelector(saved.sel);
    setOnCreate(saved.create);
    setTrialNamed(saved.trial);
  }
  g.peak = Math.max(g.peak, L.peak);
  // A path that reaches 1,024 stack items is code that halts there (a crafted contract: the honeypot shape), or a loop
  // the analysis could not bound, unrolled one context per round with its stack growing (a block run at many heights):
  // then the result is not to be trusted, and says so
  for (const pc of overflows) {
    const heights = new Set<number>();
    for (const n of g.nodes.values()) if (n.pc === pc) heights.add(n.S.st.length);
    if (heights.size > 8) {
      g.complete = false;
      g.why ??= `the analysis lost track of the stack (it grew past ${STACK_LIMIT.toLocaleString('en-US')} items in a loop at 0x${pc.toString(16)})`;
    }
  }
  return g;
}

/**
 * The state after a summarized call returns: the caller's items below it, then the results: new values (`results`,
 * or unknowns while exploring), or the caller's own values where the callee passes back one it was given.
 */
export function continuation(L: Lifter, tr: Extract<Tr, { k: 'call' }>, s: Summary, results?: Expr[]): State {
  const given = (sh: Shape): Expr | null => {
    if (sh === 'res') return null;
    if ('mark' in sh) return sh.mark === -1 ? tr.S.st[tr.j] : (tr.S.st[tr.j - 1 - sh.mark] ?? null);
    return tr.S.st[tr.j + 1 + sh.arg] ?? null;
  };
  let r = 0;
  const outs: Expr[] = [];
  for (let i = 0; i < s.results; i++) {
    const g = given(s.shape[i] ?? 'res');
    outs.push(g ?? (results ? results[r++] : top()));
  }
  const st = [...tr.base, ...outs];
  const S: State = { st, mem: tr.S.mem, last: tr.S.last, frames: [], spent: [] };
  S.frames = tr.S.frames.filter((f) => holds(S, f));
  S.spent = tr.S.spent.filter((f) => holds(S, f));
  const effects = s.effects;
  let kinds = 0;
  if ([...effects].some((o) => STATE_OPS.has(o))) kinds |= 1 | 2 | 8 | 16;
  if (kinds) L.clobber(S, kinds);
  if (s.writesMem) {
    L.clobber(S, 4);
    S.mem.clobberAll(L.mctx);
  }
  if ([...effects].some((o) => o === 0xf1 || o === 0xf2 || o === 0xf4 || o === 0xfa || o === 0xf0 || o === 0xf5)) S.last = null;
  return S;
}

/** Instructions from pc to the end of its block. */
function instrCount(code: Code, pc: number, end: End): number {
  const i = code.at[pc];
  const last = 'pc' in end ? end.pc : pc;
  const j = last >= 0 && last < code.at.length ? code.at[last] : -1;
  return i >= 0 && j >= i ? j - i + 1 : 1;
}

/* ------------------------------------------------------------------ summaries of internal functions */

const sameShape = (a: Shape | undefined, b: Shape): boolean =>
  a === b || (typeof a === 'object' && typeof b === 'object' && ('mark' in a ? 'mark' in b && a.mark === b.mark : 'arg' in b && a.arg === (b as { arg: number }).arg));

/** Caller items given to a function analyzed on its own (below its return address). */
export const FRAME_K = 8;

export function entryFrame(d: number): State {
  const st: Expr[] = [];
  for (let i = FRAME_K - 1; i >= 0; i--) st.push(mark(i));
  st.push(mark(-1));
  for (let i = 0; i < d; i++) st.push(argOf(i));
  return { st, mem: new Mem([], false), last: null, frames: [], spent: [] };
}

/**
 * Summaries, computed on first use and kept: each callee is explored once with every call it makes summarized too.
 * A call to a function still being explored (recursion) is taken as not returning, and the function is marked; its
 * items are counted in the caller's peak once the function is done (recount).
 */
export class Summaries {
  readonly map = new Map<string, Summary>();
  private sh: Shared;
  private maxNodes: number;
  constructor(sh: Shared, maxNodes: number) {
    this.sh = sh;
    this.maxNodes = maxNodes;
  }
  get(key: string): Summary | null {
    const hit = this.map.get(key);
    if (hit) {
      if (!hit.done) hit.recursive = true;
      return hit.done ? hit : { ...hit, returns: false };
    }
    const [entry, d] = key.split(':').map(Number);
    const s: Summary = { key, entry, d, returns: false, below: 0, results: 0, shape: [], improper: null, effects: new Set(), size: 0, sites: new Set(), recursive: false, done: false, callees: new Set(), writesMem: false, peak: 0, heights: new Map(), back: new Set() };
    this.map.set(key, s);
    if (this.sh.budget.stopped) {
      s.improper = this.sh.budget.stopped;
      s.done = true;
      return s;
    }
    const g = explore(this.sh, { id: `fn:${key}`, kind: 'private', entryPc: entry, entry: entryFrame(d), sel: null, frame: { K: FRAME_K, d }, summarize: (k) => this.get(k), callInfo: (k) => this.get(k) }, this.maxNodes);
    const pcs = new Map<number, number>();
    for (const n of g.nodes.values()) pcs.set(n.pc, Math.max(pcs.get(n.pc) ?? 0, n.instrs));
    s.size = [...pcs.values()].reduce((a, b) => a + b, 0);
    s.effects = g.effects;
    for (const cl of g.calls) s.callees.add(cl.callee);
    s.writesMem = writesMemory(g);
    // its frame: FRAME_K caller markers stand for the caller's items below the return address
    s.peak = Math.max(0, g.peak - FRAME_K);
    for (const [k, j] of g.heights) {
      s.heights.set(k, j - FRAME_K);
      if (!this.map.get(k)?.done) s.back.add(k);
    }
    if (!g.complete) s.improper = g.why ?? 'not fully explored';
    else if (g.faults.some((f) => f.why.includes('caller'))) s.improper = 'uses its caller’s stack';
    else if (g.rets.some((r) => r.below !== g.rets[0].below || r.results !== g.rets[0].results)) s.improper = 'returns with different stack shapes';
    else if (g.rets.length) {
      s.returns = true;
      s.below = g.rets[0].below;
      s.results = g.rets[0].results;
      s.shape = g.rets[0].shape.map((sh, i) => (g.rets.every((r) => sameShape(r.shape[i], sh)) ? sh : 'res'));
    }
    if (!s.improper && g.faults.some((f) => f.why === 'stack underflow')) s.improper = 'reads below its caller’s stack';
    // a jump it cannot resolve on its own (code shared with its caller, a return through a value it was given):
    // followed with the caller's real return addresses instead
    if (!s.improper && g.unresolved.length) s.improper = 'a jump it makes is resolved only in its caller';
    s.done = true;
    this.recount(s);
    return s;
  }
  /**
   * A call made while its callee was still being analyzed (recursion: the callee itself, or a function that called it)
   * counted none of the callee's items in the caller's peak, so a call to a recursive function whose recursion always
   * overflows the stack (a honeypot's drain behind it) read as fitting. Once the callee is done, each such call counts
   * the callee's peak once: the peak then holds one more level of the recursion, in every function of the cycle and in
   * the functions that call those (recursion deeper than that is not counted).
   */
  private recount(t: Summary): void {
    const raise = (u: Summary, peak: number): boolean => {
      if (peak <= u.peak) return false;
      u.peak = peak;
      return true;
    };
    const p = t.peak;
    const raised: Summary[] = [];
    for (const u of this.map.values()) if (u.back.has(t.key) && raise(u, u.heights.get(t.key)! + p)) raised.push(u);
    // up through the calls made to a done function (those never form a cycle)
    while (raised.length) {
      const x = raised.pop()!;
      for (const v of this.map.values()) {
        const h = v.done && !v.back.has(x.key) ? v.heights.get(x.key) : undefined;
        if (h !== undefined && raise(v, h + x.peak)) raised.push(v);
      }
    }
  }
  /** Effects including every callee's, and memory writes likewise (after all summaries are done). */
  close(): void {
    let changed = true;
    for (let round = 0; changed && round < 32; round++) {
      changed = false;
      for (const s of this.map.values())
        for (const k of s.callees) {
          const t = this.map.get(k);
          if (!t) continue;
          for (const e of t.effects)
            if (!s.effects.has(e)) {
              s.effects.add(e);
              changed = true;
            }
          if (t.writesMem && !s.writesMem) {
            s.writesMem = true;
            changed = true;
          }
        }
    }
  }
}

/** A graph whose blocks write memory (MSTORE, copies, calls with output). */
function writesMemory(g: Graph): boolean {
  for (const o of [0x52, 0x53, 0x37, 0x39, 0x3c, 0x3e, 0x5e, 0xf1, 0xf2, 0xf4, 0xfa]) if (g.effects.has(o)) return true;
  return false;
}
