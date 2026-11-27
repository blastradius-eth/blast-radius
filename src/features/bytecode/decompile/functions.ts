/**
 * Functions: the dispatcher, the public functions it reaches, and the internal functions they share.
 *
 *   1. The dispatcher (the root, from pc 0) is explored with every internal call summarized; it stops at each public
 *      function's entry (explore.ts), which gives the selectors it compares and the state at each entry.
 *   2. Each public function is explored from its entry the same way, so every internal function is analyzed once
 *      (Summaries) and its call sites are counted.
 *   3. An internal function becomes a private function (printed once, called by name) when it is called from two
 *      places or more and is not tiny, or when it is recursive; every other call is inlined (followed with the real
 *      arguments, which is what makes Vyper's memory-passed arguments and Solidity's small helpers readable).
 *   4. Every function is explored again with that choice and lifted (structure.ts).
 * A public function is payable unless a CALLVALUE check that reverts guards it (in its body, or in the dispatcher on
 * the way to it); view when no state-changing instruction (SSTORE, TSTORE, LOG, CALL, CALLCODE, DELEGATECALL,
 * CREATE, CREATE2, SELFDESTRUCT) is reachable from it, its private callees included.
 */
import { CALLVALUE, arg, c, contains, isSelector, mark, subst, type Expr, type Stmt } from './ir.ts';
import { Mem } from './memory.ts';
import { type Code } from './code.ts';
import { FRAME_K, Summaries, explore, listingSays, type FnSpec, type Graph, type Shared, type Summary } from './explore.ts';
import { Lifter, NO_CALL, STATE_OPS, cloneState, type State } from './lift.ts';
import { Walker, analyzeGraph, type Analysis } from './structure.ts';

export type FnOut = {
  kind: 'dispatcher' | 'public' | 'private';
  selector: bigint | null;
  entry: number;
  body: Stmt[];
  structured: boolean;
  incomplete: string | null;
  /** false: cut short before it was analyzed (a stub): payable and view are not known then. */
  analyzed: boolean;
  payable: boolean;
  view: boolean;
  /** Private: parameters and results. Public: arguments read from calldata (highest offset). */
  nargs: number;
  nres: number;
  names: { n: number };
  graph: Graph | null;
};

export type Lifted = {
  fns: FnOut[];
  privates: Map<number, Summary>;
  warnings: string[];
  incomplete: string | null;
  blocks: number;
};

/** Most contexts explored per function. */
const MAX_NODES = 6000;
/** An internal function called from two places with at least this many instructions is printed as a private function. */
const PRIVATE_MIN = 40;

export function liftAll(sh: Shared, selectorsFromTable: bigint[]): Lifted {
  const code = sh.code;
  let t = Date.now();
  let st = 0;
  const phase = (what: string) => {
    if (sh.trace) sh.trace(`${what}: ${(sh.budget.steps - st).toLocaleString('en-US')} steps, ${Date.now() - t} ms`);
    t = Date.now();
    st = sh.budget.steps;
  };
  const warnings = sh.warnings;
  let incomplete: string | null = null;
  const note = (why: string | null) => {
    if (why && !incomplete) incomplete = why;
  };
  const sums = new Summaries(sh, MAX_NODES);
  const discover = (k: string) => sums.get(k);
  // the call starts with no call made: its return data is empty (lift.ts NO_CALL)
  const rootEntry: State = { st: [], mem: new Mem([], true), last: NO_CALL, frames: [], spent: [] };
  sh.candidates = selectorsFromTable.slice();
  const root0 = explore(sh, { id: 'root', kind: 'root', entryPc: 0, entry: rootEntry, sel: null, frame: null, summarize: discover, callInfo: discover }, MAX_NODES);
  note(root0.complete ? null : root0.why);
  const entries = [...root0.entries.values()].sort((a, b) => (a.sel < b.sel ? -1 : a.sel > b.sel ? 1 : 0));
  phase(`root discovery (${root0.nodes.size} nodes, ${entries.length} entries)`);
  // discovery of each public function's body (every call summarized: call sites counted)
  for (const e of entries) {
    if (sh.budget.stopped) break;
    const g = explore(sh, { id: `pub:${e.sel}`, kind: 'public', entryPc: e.pc, entry: entryState(e.S, e.sel), sel: e.sel, frame: null, summarize: discover, callInfo: discover }, MAX_NODES);
    if (!g.complete) note(g.why);
  }
  sums.close();
  phase(`public discovery (${sums.map.size} internal functions)`);
  const privates = new Map<string, Summary>();
  for (const s of sums.map.values()) {
    if (!s.done || s.improper) continue;
    if (s.recursive || (s.sites.size >= 2 && s.size >= PRIVATE_MIN)) privates.set(s.key, s);
  }
  const choose = (k: string): Summary | null => privates.get(k) ?? null;
  const info = (k: string): Summary | null => sums.map.get(k) ?? null;

  const fns: FnOut[] = [];
  const blocks = new Set<number>();
  /** One function, explored and lifted; a function the decompiler fails on is a stub that says so (the others stay). */
  const liftOne = (spec: FnSpec, entryS: State, kind: FnOut['kind'], sel: bigint | null, entryPc: number): FnOut => {
    try {
      return liftFn(spec, entryS, kind, sel, entryPc);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).split('\n')[0].slice(0, 160);
      warnings.push(`the decompiler failed on the ${kind === 'private' ? 'private function' : kind === 'public' ? 'function' : 'dispatcher'} at 0x${entryPc.toString(16)}: ${msg}`);
      return stub(kind, sel, entryPc, `the decompiler failed on this function (${msg})`);
    }
  };
  const liftFn = (spec: FnSpec, entryS: State, kind: FnOut['kind'], sel: bigint | null, entryPc: number): FnOut => {
    let g = explore(sh, spec, MAX_NODES);
    if (!g.complete && !sh.budget.stopped) {
      // inlining made it too big: print more internal functions as private ones and try again
      for (const s of sums.map.values()) if (s.done && !s.improper && s.sites.size >= 2) privates.set(s.key, s);
      g = explore(sh, spec, MAX_NODES);
    }
    if (!g.complete && !sh.budget.stopped) {
      // still too big: every internal function that can be printed on its own is
      for (const s of sums.map.values()) if (s.done && !s.improper && s.size >= 16) privates.set(s.key, s);
      g = explore(sh, spec, MAX_NODES);
    }
    for (const n of g.nodes.values()) blocks.add(n.pc);
    if (!g.complete) note(g.why);
    const underflows = g.faults.filter((f) => f.why === 'stack underflow');
    for (const f of underflows) warnings.push(`stack underflow at 0x${f.pc.toString(16)} (in ${kind} code at 0x${entryPc.toString(16)})`);
    // a compiled contract never underflows its stack: the analysis lost track of it (a loop pushing a runtime number of
    // items, Vyper 0.1/0.2), so what it printed there and after is not to be trusted
    if (underflows.length) note(`the analysis lost track of the stack (a stack underflow at 0x${underflows[0].pc.toString(16)})`);
    for (const p of g.unresolved) warnings.push(`jump target not resolved at 0x${p.toString(16)}${listingSays(sh, p)}`);
    phase(`explore ${kind} 0x${entryPc.toString(16)} (${g.nodes.size} nodes)`);
    const an = analyzeGraph(g);
    const L = new Lifter(code, sh.budget, sh.solidity);
    const w = new Walker(sh, g, an, L);
    const r = w.lift(entryS);
    phase(`walk ${kind} 0x${entryPc.toString(16)}${r.structured ? '' : ' (goto)'}`);
    note(r.incomplete);
    if (!r.structured) warnings.push(`${kind === 'private' ? 'private function' : kind === 'public' ? 'function' : 'dispatcher'} at 0x${entryPc.toString(16)}: control flow printed with goto`);
    let effects = new Set(g.effects);
    for (const cl of g.calls) {
      const s = sums.map.get(cl.callee);
      if (s) for (const e of s.effects) effects.add(e);
    }
    const view = ![...effects].some((o) => STATE_OPS.has(o));
    return {
      kind,
      selector: sel,
      entry: entryPc,
      body: r.body,
      structured: r.structured,
      // why this function is incomplete: what its exploration could not finish (the cause of what its lifting then
      // finds missing), else what its lifting cut short
      incomplete: (g.complete ? null : g.why) ?? r.incomplete ?? (underflows.length ? `the analysis lost track of the stack (a stack underflow at 0x${underflows[0].pc.toString(16)})` : null),
      analyzed: true,
      payable: true,
      view,
      nargs: 0,
      nres: 0,
      names: r.names,
      graph: g,
      ...({ an } as { an?: Analysis }),
    } as FnOut;
  };

  // the dispatcher
  const rootOut = liftOne({ id: 'root', kind: 'root', entryPc: 0, entry: rootEntry, sel: null, frame: null, summarize: choose, callInfo: info }, rootEntry, 'dispatcher', null, 0);
  fns.push(rootOut);
  const rootAn = analyzeGraph(root0);
  // public functions
  for (const e of entries) {
    if (sh.budget.stopped) {
      fns.push(stub('public', e.sel, e.pc, sh.budget.stopped));
      continue;
    }
    const S = entryState(e.S, e.sel);
    const f = liftOne({ id: `pub:${e.sel}`, kind: 'public', entryPc: e.pc, entry: S, sel: e.sel, frame: null, summarize: choose, callInfo: info }, S, 'public', e.sel, e.pc);
    if (f.analyzed) {
      f.payable = !guardedByCallvalue(root0, rootAn, e.from, e.sel) && !requiresNoValue(f.body) && !(f.graph && entryGuard(f.graph));
      f.nargs = argCount(f.body);
    }
    fns.push(f);
  }
  // private functions
  for (const s of [...privates.values()].sort((a, b) => a.entry - b.entry)) {
    if (sh.budget.stopped) {
      fns.push({ ...stub('private', null, s.entry, sh.budget.stopped), nargs: s.below + s.d, nres: s.results });
      continue;
    }
    const S = walkFrame(s);
    const f = liftOne({ id: `fn:${s.key}`, kind: 'private', entryPc: s.entry, entry: S, sel: null, frame: { K: FRAME_K, d: s.d }, summarize: choose, callInfo: info }, S, 'private', null, s.entry);
    f.nargs = s.below + s.d;
    f.nres = s.returns ? s.results : 0;
    fns.push(f);
  }
  if (sh.budget.stopped) note(sh.budget.stopped);
  const byEntry = new Map<number, Summary>();
  for (const s of privates.values()) byEntry.set(s.entry, s);
  return { fns, privates: byEntry, warnings, incomplete, blocks: blocks.size };
}

/** A function cut short before it was analyzed: nothing about it is claimed (payable and view are unknown). */
function stub(kind: FnOut['kind'], sel: bigint | null, entry: number, why: string): FnOut {
  return {
    kind,
    selector: sel,
    entry,
    body: [{ k: 'note', text: `decompilation incomplete: ${why}`, pc: null }],
    structured: true,
    incomplete: why,
    analyzed: false,
    payable: false,
    view: false,
    nargs: 0,
    nres: 0,
    names: { n: 0 },
    graph: null,
  };
}

/** A public function's entry state: the dispatcher's state there, with the selector known. */
function entryState(S: State, sel: bigint): State {
  const f = (x: Expr) => (isSelector(x) ? c(sel) : undefined);
  const memo = new Map<Expr, Expr>();
  const S2 = cloneState(S);
  S2.st = S2.st.map((x) => subst(x, f, memo));
  S2.mem.segs = S2.mem.segs.map((s) => ({ ...s, v: s.v ? subst(s.v, f, memo) : null }));
  return S2;
}

/** A private function's frame for lifting: its parameters as arguments (those below its return address first). */
function walkFrame(s: Summary): State {
  const st: Expr[] = [];
  for (let i = FRAME_K - 1; i >= s.below; i--) st.push(mark(i));
  for (let i = 0; i < s.below; i++) st.push(arg(i));
  st.push(mark(-1));
  for (let i = 0; i < s.d; i++) st.push(arg(s.below + i));
  return { st, mem: new Mem([], false), last: null, frames: [], spent: [] };
}

/**
 * The function's first decision checks msg.value and reverts on one side (the compiler's non-payable check), on the
 * straight path from its entry.
 */
function entryGuard(g: Graph): boolean {
  const an = analyzeGraph(g);
  let i = 0;
  for (let k = 0; k < 64 && i < an.order.length; k++) {
    const n = g.nodes.get(an.order[i])!;
    if (n.cond && contains(n.cond, (x) => x.t === 'env' && x.op === CALLVALUE) && an.succ[i].some((s) => an.abrupt[s])) return true;
    const live = an.succ[i].filter((s) => !an.abrupt[s]);
    if (live.length !== 1) return false;
    i = live[0];
  }
  return false;
}

/** A require on msg.value at the top level of a body (the compiler's non-payable check). */
function requiresNoValue(body: Stmt[]): boolean {
  for (const s of body) {
    if (s.k === 'require' && contains(s.cond, (x) => x.t === 'env' && x.op === CALLVALUE)) return true;
    if (s.k === 'if' && contains(s.cond, (x) => x.t === 'env' && x.op === CALLVALUE) && s.then.some((t) => t.k === 'revert')) return true;
  }
  return false;
}

/**
 * The dispatcher checks msg.value on the way to this entry: a dominating JUMPI whose condition reads CALLVALUE and
 * one of whose sides only reverts, and whose condition still depends on msg.value once the selector is known (the
 * dense Vyper table checks a per-function flag).
 */
function guardedByCallvalue(g: Graph, an: Analysis, from: string, sel: bigint): boolean {
  let i = an.idx.get(from);
  for (let k = 0; i !== undefined && i >= 0 && k < 10_000; k++) {
    const n = g.nodes.get(an.order[i])!;
    if (n.cond && contains(n.cond, (x) => x.t === 'env' && x.op === CALLVALUE) && an.succ[i].some((s) => an.abrupt[s])) {
      const cnd = subst(n.cond, (x) => (isSelector(x) ? c(sel) : undefined));
      if (contains(cnd, (x) => x.t === 'env' && x.op === CALLVALUE)) return true;
    }
    if (an.idom[i] === i) break;
    i = an.idom[i];
  }
  return false;
}

/** Arguments a public function reads: CALLDATALOAD(4 + 32k) for the highest k, plus one. */
function argCount(body: Stmt[]): number {
  let n = 0;
  const seen = new Set<Expr>();
  const visit = (e: Expr): void => {
    if (seen.has(e)) return;
    seen.add(e);
    if (e.t === 'cd' && e.a.t === 'c' && e.a.v >= 4n && (e.a.v - 4n) % 32n === 0n && e.a.v < 4n + 32n * 64n) n = Math.max(n, Number((e.a.v - 4n) / 32n) + 1);
    switch (e.t) {
      case 'o':
      case 'rd':
        e.a.forEach(visit);
        break;
      case 'cd':
      case 'code':
      case 'ret':
        visit(e.a);
        break;
      case 'mem':
        visit(e.a);
        if (e.n) visit(e.n);
        break;
      case 'sha':
        if (e.w) e.w.forEach(visit);
        else if (e.r) visit(e.r);
        break;
    }
  };
  walkStmts(body, (s) => {
    for (const e of stmtExprsAll(s)) visit(e);
  });
  return n;
}

/** Every expression a statement holds, placeholders' included. */
export function stmtExprsAll(s: Stmt): Expr[] {
  if (s.k === 'def') return [s.e];
  return stmtExprsOf(s);
}
import { stmtExprs as stmtExprsOf } from './ir.ts';

export function walkStmts(list: Stmt[], f: (s: Stmt) => void): void {
  for (const s of list) {
    f(s);
    if (s.k === 'if') {
      walkStmts(s.then, f);
      if (s.else) walkStmts(s.else, f);
    } else if (s.k === 'while') walkStmts(s.body, f);
  }
}

export type { Code };
