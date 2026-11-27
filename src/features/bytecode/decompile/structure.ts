/**
 * Structure: a function's control flow graph (explore.ts) lifted again, this time with statements, into nested
 * if/else, require and while.
 *
 *   - require(c): a JUMPI one of whose sides only reverts (a block that can reach nothing but REVERT or INVALID)
 *   - if/else: the two sides of a JUMPI, rejoined at the immediate post-dominator (computed with the revert-only
 *     regions removed, so a require inside a branch does not hide the join); values that differ there become
 *     variables assigned at the end of each side
 *   - while (true) { ... }: a natural loop; its header's values that the body changes (found by lifting the body once
 *     as a trial) become variables, assigned before the loop and before each continue; leaving it is a break
 *   - a branch that ends (return, revert, ...) is printed as an if without else, the rest following it
 * When the graph is irreducible, a block would be repeated on too many paths, or loops or branches nest too deep, the
 * function is printed instead as labelled blocks with goto (gotoBody), and says so; that text is capped too (a loop the
 * exploration unrolled one context per iteration would otherwise print every copy). Every statement carries its pc.
 *
 * The walker re-runs the blocks the exploration found, so its states must give the same node keys: where paths meet
 * (merge) and around loops it keeps what the exploration's join keeps, the code addresses saved at constant offsets
 * (Vyper 0.1/0.2 return addresses) included, and at a labelled block it starts from them.
 */
import { ISZERO, contains, deepCopy, eq, kids, mergeEq, op, res, subst, terminates, vr, type Data, type Expr, type Stmt, type Var, type Why } from './ir.ts';
import { Mem, addrOf, isCodeAddress, type Seg } from './memory.ts';
import { continuation, keyOf, listingSays, transfer, type FnSpec, type Graph, type Shared, type Succ, type Tr } from './explore.ts';
import { Lifter, NO_CALL, cloneState, hex, holds, remap, type State } from './lift.ts';

/* ------------------------------------------------------------------ graph analysis */

export type Analysis = {
  order: string[];
  idx: Map<string, number>;
  succ: number[][];
  preds: number[][];
  idom: number[];
  ipdom: number[];
  abrupt: boolean[];
  loops: Map<number, { body: Set<number>; exit: number }>;
  irreducible: boolean;
};

export function analyzeGraph(g: Graph): Analysis {
  const order: string[] = [];
  const idx = new Map<string, number>();
  // reverse post-order from the entry (iterative DFS)
  const seen = new Set<string>();
  const post: string[] = [];
  if (g.nodes.has(g.entry)) {
    const stack: { k: string; i: number }[] = [{ k: g.entry, i: 0 }];
    seen.add(g.entry);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const n = g.nodes.get(top.k)!;
      if (top.i < n.succ.length) {
        const to = n.succ[top.i++].to;
        if (!seen.has(to) && g.nodes.has(to)) {
          seen.add(to);
          stack.push({ k: to, i: 0 });
        }
      } else {
        post.push(top.k);
        stack.pop();
      }
    }
  }
  for (let i = post.length - 1; i >= 0; i--) {
    idx.set(post[i], order.length);
    order.push(post[i]);
  }
  const N = order.length;
  const succ: number[][] = order.map((k) => [...new Set(g.nodes.get(k)!.succ.map((e) => idx.get(e.to)).filter((x): x is number => x !== undefined))]);
  const preds: number[][] = order.map(() => []);
  for (let i = 0; i < N; i++) for (const s of succ[i]) preds[s].push(i);

  const idom = dominators(N, preds, 0);

  // abrupt: every path from the node ends in REVERT or INVALID (or a fault, or a call that never returns)
  const abrupt = new Array<boolean>(N).fill(false);
  for (let i = 0; i < N; i++) {
    const e = g.nodes.get(order[i])!.end;
    if (e === 'halt:revert' || e === 'halt:invalid' || e === 'fault' || (e === 'call' && succ[i].length === 0)) abrupt[i] = true;
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = N - 1; i >= 0; i--) {
      if (abrupt[i] || succ[i].length === 0) continue;
      const n = g.nodes.get(order[i])!;
      if (n.stops && n.stops.size) continue;
      if (succ[i].every((s) => abrupt[s])) {
        abrupt[i] = true;
        changed = true;
      }
    }
  }

  // post-dominators on the graph without the abrupt nodes; X = N is the exit
  const X = N;
  const rsuccOfExit: number[] = [];
  const rpreds: number[][] = Array.from({ length: N + 1 }, () => []); // preds in the reverse graph = succs in the graph
  const reaches = new Array<boolean>(N + 1).fill(false);
  for (let i = 0; i < N; i++) {
    if (abrupt[i]) continue;
    const live = succ[i].filter((s) => !abrupt[s]);
    for (const s of live) rpreds[i].push(s);
    if (live.length === 0 || (g.nodes.get(order[i])!.stops?.size ?? 0) > 0) {
      rpreds[i].push(X);
      rsuccOfExit.push(i);
    }
  }
  // nodes that never reach the exit (infinite loops) get an edge to it
  const rev: number[][] = Array.from({ length: N + 1 }, () => []);
  for (let i = 0; i < N; i++) for (const p of rpreds[i]) rev[p].push(i);
  const q = [X];
  reaches[X] = true;
  while (q.length) {
    const x = q.pop()!;
    for (const y of rev[x])
      if (!reaches[y]) {
        reaches[y] = true;
        q.push(y);
      }
  }
  for (let i = 0; i < N; i++)
    if (!abrupt[i] && !reaches[i]) {
      rpreds[i].push(X);
      rev[X].push(i);
    }
  // dominators of the reverse graph from X: "preds" there are the graph's successors
  const ipdomRaw = dominatorsGeneric(N + 1, X, (i) => (i === X ? rev[X] : rev[i]), (i) => rpreds[i]);
  const ipdom = new Array<number>(N).fill(-1);
  for (let i = 0; i < N; i++) ipdom[i] = abrupt[i] || ipdomRaw[i] === X || ipdomRaw[i] < 0 ? -1 : ipdomRaw[i];

  // loops
  const loops = new Map<number, { body: Set<number>; exit: number }>();
  let irreducible = false;
  const dominates = (a: number, b: number): boolean => {
    for (let x = b, k = 0; k < N + 1; k++) {
      if (x === a) return true;
      if (x === idom[x] || idom[x] < 0) return x === a;
      x = idom[x];
    }
    return false;
  };
  for (let u = 0; u < N; u++)
    for (const h of succ[u]) {
      if (h > u) continue;
      if (!dominates(h, u)) {
        irreducible = true;
        continue;
      }
      let lp = loops.get(h);
      if (!lp) loops.set(h, (lp = { body: new Set([h]), exit: -1 }));
      const st = [u];
      while (st.length) {
        const x = st.pop()!;
        if (lp.body.has(x)) continue;
        lp.body.add(x);
        for (const p of preds[x]) st.push(p);
      }
    }
  for (const [h, lp] of loops) {
    const pd = ipdom[h];
    if (pd >= 0 && !lp.body.has(pd)) lp.exit = pd;
    else {
      const exits = new Set<number>();
      for (const x of lp.body) for (const s of succ[x]) if (!lp.body.has(s) && !abrupt[s]) exits.add(s);
      lp.exit = exits.size ? Math.min(...exits) : -1;
    }
  }
  return { order, idx, succ, preds, idom, ipdom, abrupt, loops, irreducible };
}

/** Immediate dominators (Cooper, Harvey, Kennedy) of nodes 0..N-1 numbered in reverse post-order from `entry`. */
function dominators(N: number, preds: number[][], entry: number): number[] {
  const idom = new Array<number>(N).fill(-1);
  if (!N) return idom;
  idom[entry] = entry;
  const inter = (a: number, b: number): number => {
    while (a !== b) {
      while (a > b) a = idom[a];
      while (b > a) b = idom[b];
    }
    return a;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (let b = 0; b < N; b++) {
      if (b === entry) continue;
      let nd = -1;
      for (const p of preds[b]) {
        if (idom[p] < 0) continue;
        nd = nd < 0 ? p : inter(p, nd);
      }
      if (nd >= 0 && idom[b] !== nd) {
        idom[b] = nd;
        changed = true;
      }
    }
  }
  return idom;
}

/** Dominators on an arbitrary graph: numbers nodes in reverse post-order first, then runs the iteration. */
function dominatorsGeneric(N: number, entry: number, succOf: (i: number) => number[], predOf: (i: number) => number[]): number[] {
  const rpo: number[] = [];
  const num = new Array<number>(N).fill(-1);
  const seen = new Array<boolean>(N).fill(false);
  const post: number[] = [];
  const stack: { k: number; i: number }[] = [{ k: entry, i: 0 }];
  seen[entry] = true;
  while (stack.length) {
    const t = stack[stack.length - 1];
    const s = succOf(t.k);
    if (t.i < s.length) {
      const y = s[t.i++];
      if (!seen[y]) {
        seen[y] = true;
        stack.push({ k: y, i: 0 });
      }
    } else {
      post.push(t.k);
      stack.pop();
    }
  }
  for (let i = post.length - 1; i >= 0; i--) {
    num[post[i]] = rpo.length;
    rpo.push(post[i]);
  }
  const preds: number[][] = rpo.map((x) => predOf(x).map((p) => num[p]).filter((p) => p >= 0));
  const d = dominators(rpo.length, preds, 0);
  const out = new Array<number>(N).fill(-1);
  for (let i = 0; i < rpo.length; i++) out[rpo[i]] = d[i] >= 0 ? rpo[d[i]] : -1;
  return out;
}

/* ------------------------------------------------------------------ the walker */

type Col = { kind: 'join' | 'cont' | 'brk'; arr: { out: Stmt[]; S: State }[] };
/** depth: loops around this point; nest: branches and loops around it (how deep its statements are indented). */
type Ctx = { stops: Map<string, Col>; loops: Set<string>; depth: number; nest: number; trial: boolean };

/** Most times one block may be lifted on different paths before the function falls back to goto. */
const DUP_MAX = 12;
/**
 * Most branches and loops nested around a statement before the function falls back to goto. Compiled functions stay
 * far below it (at most 22 on 5,920 stored codes); past it the structure is a loop the exploration unrolled (Vyper
 * 0.1/0.2 code that pushes a memory frame onto the stack, one context per iteration), and nesting it would print text
 * that grows with the square of its depth.
 */
const MAX_NEST = 48;
/** Most statements in one function's body (beyond that it is cut short). */
const MAX_STMTS = 60_000;
/**
 * Most statements printed for one function as labelled blocks (beyond that it is cut short): twice the largest
 * function of 5,920 stored codes that came out complete; past it are the loops the exploration unrolled block by block.
 */
const MAX_GOTO_STMTS = 30_000;

export type Lifted = { body: Stmt[]; structured: boolean; incomplete: string | null; warnings: string[]; names: { n: number } };

export class Walker {
  private sh: Shared;
  private g: Graph;
  private an: Analysis;
  private fn: FnSpec;
  L: Lifter;
  private visits = new Map<string, number>();
  private abort: string | null = null;
  incomplete: string | null = null;
  warnings: string[] = [];
  private stmts = 0;

  constructor(sh: Shared, g: Graph, an: Analysis, L: Lifter) {
    this.sh = sh;
    this.g = g;
    this.an = an;
    this.fn = g.fn;
    this.L = L;
  }

  private newVar(): Var {
    return vr(++this.L.names.n);
  }

  /** Lift the whole function. Structured first; labelled blocks with goto when that fails. */
  lift(entry: State): Lifted {
    const L = this.L;
    if (!this.an.irreducible) {
      L.begin('walk', this.fn.sel);
      const out: Stmt[] = [];
      L.out = out;
      try {
        this.seq(this.g.entry, deepState(entry), out, { stops: new Map(), loops: new Set(), depth: 0, nest: 0, trial: false }, true);
      } finally {
        L.end();
      }
      if (!this.abort) return { body: out, structured: true, incomplete: this.incomplete, warnings: this.warnings, names: L.names };
    }
    const why = this.an.irreducible ? 'its control flow graph is irreducible' : this.abort!;
    this.incomplete = null;
    this.abort = null;
    L.begin('walk', this.fn.sel);
    try {
      const body = this.gotoBody(entry, why);
      return { body, structured: false, incomplete: this.incomplete, warnings: this.warnings, names: L.names };
    } finally {
      L.end();
    }
  }

  private cut(out: Stmt[], why: string): void {
    this.incomplete ??= why;
    out.push({ k: 'note', text: `decompilation incomplete: ${why}`, pc: null });
  }

  /** Lift from node `key` with state S, appending to out, until the path ends or reaches a stop of ctx. */
  private seq(key: string, S: State, out: Stmt[], ctx: Ctx, first: boolean): void {
    const L = this.L;
    for (;;) {
      if (this.abort) return;
      if (this.sh.budget.stopped) return this.cut(out, this.sh.budget.stopped);
      if (++this.stmts > MAX_STMTS && !ctx.trial) {
        this.abort = 'the function is too large to structure';
        return;
      }
      const n = this.g.nodes.get(key);
      if (!n) {
        out.push({ k: 'note', text: 'code here was not explored', pc: null });
        this.incomplete ??= 'some code was not explored';
        return;
      }
      if (!first) {
        const col = ctx.stops.get(key);
        if (col) {
          col.arr.push({ out, S });
          if (col.kind === 'cont') out.push({ k: 'continue', pc: n.pc });
          else if (col.kind === 'brk') out.push({ k: 'break', pc: n.pc });
          return;
        }
      }
      const i = this.an.idx.get(key);
      if (i !== undefined && this.an.loops.has(i) && !ctx.loops.has(key)) {
        const r = this.loop(key, S, out, ctx);
        if (!r) return;
        key = r.key;
        S = r.S;
        first = false;
        continue;
      }
      first = false;
      // repeating a block that ends the path (a shared revert, a return) costs nothing: only others count
      if (!ctx.trial && !this.isAbrupt(key) && !n.end.startsWith('halt')) {
        const v = (this.visits.get(key) ?? 0) + 1;
        this.visits.set(key, v);
        if (v > DUP_MAX) {
          this.abort = `a block (${hex(n.pc)}) would be repeated on too many paths`;
          return;
        }
      }
      L.out = out;
      const end = L.run(n.pc, S);
      const tr = transfer(L, this.fn, S, end, this.sh.candidates);
      const next = this.after(tr, end.pc, out, ctx, key);
      if (!next) return;
      key = next.key;
      S = next.S;
    }
  }

  /** What follows a block: the next node to lift in the same list, or null when the path ended or branched. */
  private after(tr: Tr, pc: number, out: Stmt[], ctx: Ctx, at: string): { key: string; S: State } | null {
    const L = this.L;
    const code = this.sh.code;
    switch (tr.k) {
      case 'halt':
        return null;
      case 'fault':
        if (tr.why === this.sh.budget.stopped) this.cut(out, tr.why);
        else if (tr.why === 'stack underflow') out.push({ k: 'invalid', op: 0xfe, pc: tr.pc }, { k: 'note', text: 'stack underflow: the code halts here, or (more likely) the analysis lost track of the stack', pc: tr.pc });
        else out.push({ k: 'invalid', op: 0xfe, pc: tr.pc }, { k: 'note', text: tr.why, pc: tr.pc });
        return null;
      case 'unresolved':
        out.push({ k: 'note', text: `jump at ${hex(tr.pc)} to a target that could not be resolved${listingSays(this.sh, tr.pc)}`, pc: tr.pc });
        this.incomplete ??= `unresolved jump at ${hex(tr.pc)}`;
        return null;
      case 'ret':
        L.emit({ k: 'ret', vals: tr.vals, pc });
        return null;
      case 'call': {
        const r = this.icall(tr, out);
        return r;
      }
      case 'succ': {
        const ss = tr.succs;
        if (ss.length === 1) {
          const s = ss[0];
          if (s.stopSel !== undefined) {
            out.push({ k: 'dispatch', sel: s.stopSel, pc });
            return null;
          }
          return { key: keyOf(code, s.pc, s.S, s.kind === 'spec' ? s.spec : undefined), S: s.S };
        }
        if (ss.some((s) => s.kind === 'spec')) {
          this.table(ss, out, ctx, pc);
          return null;
        }
        // The exploration proved this condition constant in this context (its node has one successor), the lifting's
        // state is less precise here (a loop variable it could not keep): every path the exploration saw takes the
        // one branch, and it saw every path into this context, so the other branch cannot run.
        const node = this.g.nodes.get(at);
        if (node && node.cond && node.cond.t === 'c' && node.succ.length === 1) {
          const keep = ss.find((s) => s.stopSel === undefined && this.keyOfSucc(s) === node.succ[0].to);
          if (keep) return { key: node.succ[0].to, S: keep.S };
        }
        return this.branch(ss[0], ss[1], tr.cond!, pc, out, ctx, at);
      }
    }
  }

  private icall(tr: Extract<Tr, { k: 'call' }>, out: Stmt[]): { key: string; S: State } | null {
    const L = this.L;
    const s = tr.callee;
    L.out = out;
    // the callee may read memory (Vyper passes arguments there): print what is pending first
    tr.S.mem.flushAll(L.mctx);
    const stmt: Stmt = { k: 'icall', fn: s.entry, args: tr.args, res: [], pc: tr.site };
    const fresh = s.returns ? s.shape.filter((x) => x === 'res').length + Math.max(0, s.results - s.shape.length) : 0;
    const results = Array.from({ length: fresh }, (_, i) => res(stmt, i));
    for (const r of results) L.name(r);
    if (stmt.k === 'icall') stmt.res = results as never;
    out.push(stmt);
    if (!s.returns) {
      out.push({ k: 'note', text: `${fnLabel(s.entry)} does not return`, pc: tr.site });
      return null;
    }
    const S2 = continuation(L, tr, s, results);
    return { key: keyOf(this.sh.code, tr.ret, S2), S: S2 };
  }

  private keyOfSucc(s: Succ): string {
    return keyOf(this.sh.code, s.pc, s.S, s.kind === 'spec' ? s.spec : undefined);
  }

  private isAbrupt(key: string): boolean {
    const i = this.an.idx.get(key);
    return i !== undefined && this.an.abrupt[i];
  }

  /** A side of a branch lifted into its own list. */
  private side(s: Succ, ctx: Ctx, pc: number): Stmt[] {
    const out: Stmt[] = [];
    if (s.stopSel !== undefined) {
      out.push({ k: 'dispatch', sel: s.stopSel, pc });
      return out;
    }
    if (ctx.nest >= MAX_NEST) {
      this.abort = 'branches nest too deep';
      return out;
    }
    this.seq(this.keyOfSucc(s), s.S, out, { ...ctx, nest: ctx.nest + 1 }, false);
    return out;
  }

  private branch(a: Succ, b: Succ, cond: Expr, pc: number, out: Stmt[], ctx: Ctx, at: string): { key: string; S: State } | null {
    const L = this.L;
    const ka = a.stopSel === undefined ? this.keyOfSucc(a) : null;
    const kb = b.stopSel === undefined ? this.keyOfSucc(b) : null;
    if (ka !== null && ka === kb) return { key: ka, S: a.S };
    const endA = ka === null || this.isAbrupt(ka);
    const endB = kb === null || this.isAbrupt(kb);
    const guard = (s: Succ, c0: Expr, abrupt: boolean): void => {
      const t = this.side(s, ctx, pc);
      L.out = out;
      const why = abrupt ? pureRevert(t) : null;
      if (why) {
        for (const x of t) if (x.k === 'def') out.push(x);
        out.push({ k: 'require', cond: op(ISZERO, [c0]), why: why.why, data: why.data, pc });
      } else out.push({ k: 'if', cond: c0, then: t, else: null, pc });
    };
    if (endA && !endB) {
      guard(a, cond, ka !== null);
      return { key: kb!, S: b.S };
    }
    if (endB && !endA) {
      guard(b, op(ISZERO, [cond]), kb !== null);
      return { key: ka!, S: a.S };
    }
    if (endA && endB) {
      guard(a, cond, ka !== null);
      if (kb === null) {
        out.push({ k: 'dispatch', sel: b.stopSel!, pc });
        return null;
      }
      return { key: kb, S: b.S };
    }
    // neither side ends at once: find where they meet
    const i = this.an.idx.get(at);
    const jIdx = i !== undefined ? this.an.ipdom[i] : -1;
    const jk = jIdx >= 0 ? this.an.order[jIdx] : null;
    if (jk && ctx.stops.has(jk)) {
      const ta = this.side(a, ctx, pc);
      const tb = this.side(b, ctx, pc);
      L.out = out;
      out.push({ k: 'if', cond, then: ta, else: tb, pc });
      return null;
    }
    if (jk && jk !== ka && jk !== kb) {
      const col: Col = { kind: 'join', arr: [] };
      const ctx2: Ctx = { ...ctx, stops: new Map(ctx.stops).set(jk, col) };
      const ta = this.side(a, ctx2, pc);
      const tb = this.side(b, ctx2, pc);
      L.out = out;
      out.push({ k: 'if', cond, then: ta, else: tb, pc });
      if (!col.arr.length) return null;
      L.out = out;
      return { key: jk, S: this.merge(col.arr, out, pc) };
    }
    if (jk && (jk === ka || jk === kb)) {
      // one side is the join itself: if (c) { other side } then continue at the join
      const col: Col = { kind: 'join', arr: [] };
      const ctx2: Ctx = { ...ctx, stops: new Map(ctx.stops).set(jk, col) };
      const sideToWalk = jk === ka ? b : a;
      const t = this.side(sideToWalk, ctx2, pc);
      L.out = out;
      // the side that goes straight to the join gets its own (else) list, for the values it brings
      const direct: Stmt[] = [];
      out.push({ k: 'if', cond: jk === ka ? op(ISZERO, [cond]) : cond, then: t, else: direct, pc });
      col.arr.push({ out: direct, S: (jk === ka ? a : b).S });
      return { key: jk, S: this.merge(col.arr, out, pc) };
    }
    // no join: each side goes its own way
    const ta = this.side(a, ctx, pc);
    L.out = out;
    if (terminates(ta)) {
      out.push({ k: 'if', cond, then: ta, else: null, pc });
      return { key: kb!, S: b.S };
    }
    const tb = this.side(b, ctx, pc);
    L.out = out;
    out.push({ k: 'if', cond, then: ta, else: tb, pc });
    return null;
  }

  /** A selector-indexed jump table (dispatcher of Vyper 0.3.10+): one guarded case per target. */
  private table(ss: Succ[], out: Stmt[], ctx: Ctx, pc: number): void {
    out.push({ k: 'note', text: 'jump table indexed by the function selector', pc });
    const cases = ss.filter((s) => s.cond);
    const rest = ss.filter((s) => !s.cond);
    for (const s of cases) {
      const body = this.side(s, ctx, pc);
      this.L.out = out;
      if (!terminates(body)) this.abort = 'a jump-table case falls through';
      out.push({ k: 'if', cond: s.cond!, then: body, else: null, pc });
    }
    if (rest.length > 1) this.abort = 'a jump table with several default targets';
    for (const s of rest) out.push(...this.side(s, ctx, pc));
    this.L.out = out;
  }

  /**
   * Values where paths meet: equal ones are kept (a fresh copy, created here), others become a variable assigned at
   * the end of each path. Memory likewise, word by word; what cannot be merged is printed on the paths and forgotten.
   * What a path gets here (its assignments, the writes it must print, the placeholders of values read on it) goes
   * before the break or continue that path ends with (a loop's exits meet after the loop), never after it.
   */
  private merge(arr: { out: Stmt[]; S: State }[], out: Stmt[], pc: number): State {
    const L = this.L;
    if (arr.length === 1) return arr[0].S;
    const h = arr[0].S.st.length;
    if (arr.some((a) => a.S.st.length !== h)) {
      this.abort = 'stack heights differ where paths meet';
      return arr[0].S;
    }
    L.out = out;
    const adds: Stmt[][] = arr.map(() => []);
    const st: Expr[] = [];
    for (let i = 0; i < h; i++) {
      const vals = arr.map((a) => a.S.st[i]);
      let m: Expr | null = vals[0];
      for (let j = 1; j < vals.length && m; j++) m = mergeEq(m, vals[j]);
      if (m) st.push(m);
      else {
        const v = this.newVar();
        for (let j = 0; j < arr.length; j++) adds[j].push({ k: 'set', v, e: vals[j], pc });
        st.push(v);
      }
    }
    const mem = this.mergeMem(arr, out, pc, adds);
    for (let j = 0; j < arr.length; j++) addToPath(arr[j].out, adds[j]);
    const last = arr.every((a) => a.S.last === arr[0].S.last) ? arr[0].S.last : null;
    L.out = out;
    // frames and spent return addresses follow their values (the key says they are the same on every path)
    const M: State = { st, mem, last, frames: remap(arr[0].S.st, st, arr[0].S.frames), spent: remap(arr[0].S.st, st, arr[0].S.spent) };
    const memAddr = (list: Expr[]) => list.map((f) => (M.st.includes(f) ? f : (M.mem.segs.find((s) => s.v !== null && arr[0].S.mem.segs.some((o) => o.v === f && o.off === s.off && o.base === s.base))?.v ?? f)));
    M.frames = memAddr(M.frames).filter((f) => holds(M, f));
    M.spent = memAddr(M.spent).filter((f) => holds(M, f));
    return M;
  }

  /**
   * Memory where paths meet, word by word. `adds` collects what each path gets (the writes it must print, assignments
   * of merged words, the placeholders of values read on it); merge() puts them before the path's break or continue.
   */
  private mergeMem(arr: { out: Stmt[]; S: State }[], out: Stmt[], pc: number, adds: Stmt[][]): Mem {
    const L = this.L;
    const models = arr.map((a) => a.S.mem);
    /** Run f with path j's statements going to its `adds` list (values read there are defined there). */
    const onPath = <T>(j: number, f: () => T): T => {
      L.out = adds[j];
      try {
        return f();
      } finally {
        L.out = out;
      }
    };
    let p = 0;
    for (;;) {
      const s = models[0].segs[p];
      if (!s || !models.every((m) => m.segs[p] === s)) break;
      p++;
    }
    const merged = new Mem(models[0].segs.slice(0, p), models.every((m) => m.zero));
    const ranges: { base: Expr | null; off: number }[] = [];
    const unknown: Seg[] = [];
    for (let j = 0; j < models.length; j++) {
      const m = models[j];
      for (let i = p; i < m.segs.length; i++) {
        const s = m.segs[i];
        if (s.kind === 'w') {
          if (!ranges.some((r) => r.off === s.off && (r.base === s.base || (r.base !== null && s.base !== null && eq(r.base, s.base))))) ranges.push({ base: s.base, off: s.off });
        } else {
          onPath(j, () => flushSeg(m, i, L));
          unknown.push(s);
          merged.zero = false;
        }
      }
    }
    for (const r of ranges) {
      const addr = addrOf(r.base, r.off);
      // a code address saved at a constant offset (Vyper 0.1/0.2's return addresses) outlives a newer write at a
      // symbolic address on one of the paths, as in the exploration's join (explore.ts): node keys are made of these
      // words, so a merge that dropped one would look for a block the exploration never had
      const saved = r.base === null ? models.map((m) => m.savedCodeAt(r.off, L.mctx)) : null;
      // a word at a symbolic address is merged only where its address means the same on every path: every path has
      // memory on that base, or the base is computed from nothing a path made (no variable, name or read). A path that
      // never wrote there would read zeros at an address that may not exist on it (a loop variable of the other
      // branch), so the word is printed where it was written instead
      const based =
        r.base === null ||
        recomputable(r.base) ||
        models.every((m) => m.segs.some((s) => s.base !== null && s.len >= 0 && s.off < r.off + 32 && r.off < s.off + s.len && (s.base === r.base || eq(s.base, r.base!))));
      const vals = !based ? null : saved && saved.every((v) => v !== null) ? saved : models.map((m, j) => onPath(j, () => m.readWord(addr, L.mctx)));
      // and a word at a symbolic address that would hide one of those from a read is unknown after the join unless
      // every path wrote it with the same value: the exploration's join keeps only such a word (and the code address
      // stays readable where it drops it), so a merged variable there would hide what the exploration still reads
      const hides = r.base !== null && models.some((m) => m.mayHideCode(r.base!, r.off, L.mctx)) && !sameWordEverywhere(models, r.base, r.off);
      if (!hides && vals && vals.every((v) => v !== null)) {
        L.out = out;
        let mv: Expr | null = vals[0]!;
        for (let j = 1; j < vals.length && mv; j++) mv = mergeEq(mv, vals[j]!);
        const printed = models.every((m) => {
          const s = [...m.segs].reverse().find((x) => x.kind === 'w' && x.off === r.off && (x.base === r.base || (x.base !== null && r.base !== null && eq(x.base, r.base))));
          return !s || s.printed;
        });
        if (mv) merged.segs.push({ base: r.base, off: r.off, len: 32, n: null, kind: 'w', v: mv, src: null, printed, pc });
        else {
          const v = this.newVar();
          for (let j = 0; j < arr.length; j++) adds[j].push({ k: 'set', v, e: vals[j]!, pc });
          merged.segs.push({ base: r.base, off: r.off, len: 32, n: null, kind: 'w', v, src: null, printed: false, pc });
        }
      } else {
        for (let j = 0; j < models.length; j++) {
          const m = models[j];
          onPath(j, () => {
            for (let i = 0; i < m.segs.length; i++) {
              const s = m.segs[i];
              if (s.kind === 'w' && s.off === r.off && (s.base === r.base || (s.base !== null && r.base !== null && eq(s.base, r.base)))) flushSeg(m, i, L);
            }
          });
        }
        unknown.push({ base: r.base, off: r.off, len: 32, n: null, kind: 'w', v: null, src: null, printed: true, pc });
        merged.zero = false;
      }
    }
    // what one path wrote and the merge cannot keep is unknown: the older (shared prefix) segments under it must not
    // show through; the merged words are each path's current value, so they stay
    if (unknown.length) {
      const words = merged.segs.slice(p);
      merged.segs = merged.segs.slice(0, p);
      for (const u of unknown) merged.invalidate(u, L.mctx);
      merged.segs.push(...words);
    }
    L.out = out;
    return merged;
  }

  /** A natural loop at header h: while (true) { body }, then the node after it. */
  private loop(h: string, S0: State, out: Stmt[], ctx: Ctx): { key: string; S: State } | null {
    const L = this.L;
    const hi = this.an.idx.get(h)!;
    const lp = this.an.loops.get(hi)!;
    if (ctx.depth >= 4) {
      this.abort = 'loops nest too deep';
      return null;
    }
    if (ctx.nest >= MAX_NEST) {
      this.abort = 'branches nest too deep';
      return null;
    }
    const exitKey = lp.exit >= 0 ? this.an.order[lp.exit] : null;
    const pc = this.g.nodes.get(h)!.pc;
    const variant = new Set<number>();
    const memVariant: { base: Expr | null; off: number }[] = [];
    const memDrop: { base: Expr | null; off: number }[] = [];
    const hasRange = (l: { base: Expr | null; off: number }[], base: Expr | null, off: number) =>
      l.some((r) => r.off === off && (r.base === base || (r.base !== null && base !== null && eq(r.base, base))));
    // a code address saved at a constant offset that the state still holds: it stays, as in the exploration's join
    // (node keys are made of them), even where a newer write at a symbolic address hides it from a read
    const keptCode = (m: Mem, s: Seg): boolean => {
      if (s.base !== null || s.kind !== 'w' || !isCodeAddress(s.v, L.mctx)) return false;
      const v = m.savedCodeAt(s.off, L.mctx);
      return !!v && eq(v, s.v!);
    };
    // trial runs: which values does the body change?
    for (let it = 0; it < 4; it++) {
      const Sx = this.loopEntry(S0, variant, memVariant, memDrop, null);
      const cont: Col = { kind: 'cont', arr: [] };
      const brk: Col = { kind: 'brk', arr: [] };
      const stops = new Map(ctx.stops).set(h, cont);
      if (exitKey) stops.set(exitKey, brk);
      const saved = this.L.mode;
      const savedOut = L.out;
      if (saved === 'walk') L.begin('trial', this.fn.sel);
      try {
        this.seq(h, cloneState(Sx.S), [], { stops, loops: new Set(ctx.loops).add(h), depth: ctx.depth + 1, nest: ctx.nest + 1, trial: true }, true);
      } finally {
        if (saved === 'walk') L.begin('walk', this.fn.sel);
        L.out = savedOut;
      }
      if (this.abort) return null;
      let grew = false;
      for (const a of cont.arr) {
        for (let i = 0; i < Sx.S.st.length && i < a.S.st.length; i++)
          if (!variant.has(i) && !eq(a.S.st[i], Sx.S.st[i])) {
            variant.add(i);
            grew = true;
          }
        // memory words the body wrote, or lost
        for (const s of a.S.mem.segs) {
          if (Sx.S.mem.segs.includes(s)) continue;
          if (s.kind !== 'w') continue;
          if (hasRange(memVariant, s.base, s.off) || hasRange(memDrop, s.base, s.off)) continue;
          if (keptCode(Sx.S.mem, s) && keptCode(a.S.mem, s)) continue;
          const before = Sx.S.mem.readWord(addrOf(s.base, s.off), L.mctx);
          const now = a.S.mem.readWord(addrOf(s.base, s.off), L.mctx);
          if (before && now && eq(before, now)) continue;
          if (before && s.base === null) memVariant.push({ base: s.base, off: s.off });
          else if (s.base === null || !contains(s.base, (x) => x.t === 'var')) memDrop.push({ base: s.base, off: s.off });
          grew = true;
        }
        for (const s of Sx.S.mem.segs) {
          if (s.kind !== 'w' || hasRange(memVariant, s.base, s.off) || hasRange(memDrop, s.base, s.off)) continue;
          if (keptCode(a.S.mem, s)) continue;
          const now = a.S.mem.readWord(addrOf(s.base, s.off), L.mctx);
          if (now && s.v && eq(now, s.v)) continue;
          if (now && s.base === null) memVariant.push({ base: s.base, off: s.off });
          else memDrop.push({ base: s.base, off: s.off });
          grew = true;
        }
      }
      if (!grew) break;
    }
    // the real lifting (again, with the word forgotten, if a memory loop variable turns out to be lost)
    for (let attempt = 0; attempt < 8; attempt++) {
      const pre: Stmt[] = [];
      L.out = pre;
      const E = this.loopEntry(S0, variant, memVariant, memDrop, pre);
      const cont: Col = { kind: 'cont', arr: [] };
      const brk: Col = { kind: 'brk', arr: [] };
      const stops = new Map(ctx.stops).set(h, cont);
      if (exitKey) stops.set(exitKey, brk);
      const body: Stmt[] = [];
      this.seq(h, cloneState(E.S), body, { stops, loops: new Set(ctx.loops).add(h), depth: ctx.depth + 1, nest: ctx.nest + 1, trial: ctx.trial }, true);
      if (this.abort) return null;
      const lost: { base: Expr | null; off: number }[] = [];
      // (values these reads create are only looked at: their placeholders go nowhere)
      L.out = [];
      for (const a of cont.arr)
        for (const r of E.mems)
          if (!a.S.mem.readWord(addrOf(r.base, r.off), L.mctx) && !lost.some((x) => x.off === r.off && x.base === r.base)) lost.push(r);
      for (const a of cont.arr) {
        if (lost.length) break;
        // the values going round are read on that path: their placeholders go before its continue, with the moves
        const tail: Stmt[] = [];
        L.out = tail;
        const moves: { v: Var; e: Expr }[] = [];
        for (const [i, v] of E.slots) moves.push({ v, e: a.S.st[i] });
        for (const r of E.mems) moves.push({ v: r.v, e: a.S.mem.readWord(addrOf(r.base, r.off), L.mctx)! });
        // writes the body left pending that the header does not know are printed before going round again
        for (let i = 0; i < a.S.mem.segs.length; i++) {
          const s = a.S.mem.segs[i];
          if (E.S.mem.segs.includes(s) || s.printed) continue;
          if (s.kind === 'w' && E.mems.some((r) => r.off === s.off && r.base === s.base)) continue;
          flushSeg(a.S.mem, i, L);
        }
        tail.push(...parallel(moves, () => this.newVar(), pc));
        addToPath(a.out, tail);
      }
      if (lost.length) {
        for (const r of lost) {
          const at = memVariant.findIndex((x) => x.off === r.off && x.base === r.base);
          if (at >= 0) memVariant.splice(at, 1);
          memDrop.push({ base: r.base, off: r.off });
        }
        continue;
      }
      L.out = out;
      out.push(...pre, { k: 'while', cond: null, body, pc });
      if (!exitKey || !brk.arr.length) return null;
      return { key: exitKey, S: this.merge(brk.arr, out, pc) };
    }
    this.abort = 'a loop variable in memory is lost in the loop';
    return null;
  }

  /** The state a loop starts from: variables for the values its body changes; memory it loses is forgotten. */
  private loopEntry(
    S0: State,
    variant: Set<number>,
    memVariant: { base: Expr | null; off: number }[],
    memDrop: { base: Expr | null; off: number }[],
    out: Stmt[] | null,
  ): { S: State; slots: [number, Var][]; mems: { base: Expr | null; off: number; v: Var }[] } {
    const L = this.L;
    const S: State = { st: S0.st.slice(), mem: S0.mem.clone(), last: S0.last, frames: S0.frames.slice(), spent: S0.spent.slice() };
    const slots: [number, Var][] = [];
    const pc = 0;
    for (const i of [...variant].sort((x, y) => x - y)) {
      const v = this.newVar();
      if (out) out.push({ k: 'set', v, e: S0.st[i], pc });
      S.st[i] = v;
      slots.push([i, v]);
    }
    if (memDrop.length) {
      const keep: Seg[] = [];
      for (let i = 0; i < S.mem.segs.length; i++) {
        const s = S.mem.segs[i];
        const hit = memDrop.some((r) => s.len >= 0 && (s.base === r.base || (s.base !== null && r.base !== null && eq(s.base, r.base))) && s.off < r.off + 32 && r.off < s.off + s.len);
        if (hit) {
          if (out && !s.printed) {
            L.out = out;
            L.mctx.flush(s);
          }
        } else keep.push(s);
      }
      S.mem.segs = keep;
      S.mem.zero = false;
    }
    const mems: { base: Expr | null; off: number; v: Var }[] = [];
    for (const r of memVariant) {
      const cur = S.mem.readWord(addrOf(r.base, r.off), L.mctx);
      if (!cur) continue;
      const v = this.newVar();
      if (out) out.push({ k: 'set', v, e: cur, pc });
      S.mem.segs = S.mem.segs.filter((s) => !(s.kind === 'w' && s.off === r.off && s.base === r.base));
      S.mem.segs.push({ base: r.base, off: r.off, len: 32, n: null, kind: 'w', v, src: null, printed: false, pc });
      mems.push({ ...r, v });
    }
    // the frames follow the values they are
    S.frames = remap(S0.st, S.st, S0.frames);
    S.spent = remap(S0.st, S.st, S0.spent);
    return { S, slots, mems };
  }

  /* ------------------------------------------------------------------ fallback: labelled blocks and goto */

  private gotoBody(entry: State, why: string): Stmt[] {
    const L = this.L;
    const an = this.an;
    const code = this.sh.code;
    const out: Stmt[] = [{ k: 'note', text: `control flow could not be structured (${why}): labelled blocks with goto`, pc: null }];
    const N = an.order.length;
    const multi = new Array<boolean>(N).fill(false);
    for (let i = 0; i < N; i++) multi[i] = an.preds[i].length >= 2 || (i === 0 && an.preds[i].length > 0);
    // a slot needs a variable where paths meet unless the exploration found the same value on every path into the
    // block (a constant, or a pure expression: an argument, the selector, ...)
    const pureVal = (x: Expr) => !contains(x, (y) => y.t === 'top' || y.t === 'res' || y.t === 'ret' || y.t === 'mark' || y.t === 'rd' || y.t === 'mem' || y.t === 'var' || y.t === 'sha');
    const phis = new Map<number, (Var | null)[]>();
    for (let i = 0; i < N; i++) {
      if (!multi[i]) continue;
      const n = this.g.nodes.get(an.order[i])!;
      phis.set(
        i,
        n.S.st.map((x) => (x.t === 'c' || x.t === 'mark' || pureVal(x) ? null : this.newVar())),
      );
    }
    const pending = new Map<number, State>();
    const labels = new Set<number>();
    L.out = out;
    const start = deepState(entry);
    const phiState = (i: number): State => {
      const n = this.g.nodes.get(an.order[i])!;
      const ph = phis.get(i)!;
      const memo = new Map<Expr, Expr>();
      const st = n.S.st.map((x, j) => ph[j] ?? (x.t === 'c' || x.t === 'mark' ? x : deepCopy(x, memo)));
      // memory is unknown here, but for what every path into the block agrees on, as its key says: the code addresses
      // saved at constant offsets (Vyper 0.1/0.2 keep return addresses there, and return through them)
      const segs = n.S.mem.segs.filter((s) => s.base === null && s.kind === 'w' && isCodeAddress(s.v, L.mctx)).map((s) => ({ ...s, printed: true }));
      const held = (f: Expr) => st.includes(f) || segs.some((s) => s.v === f);
      return { st, mem: new Mem(segs, false), last: null, frames: remap(n.S.st, st, n.S.frames).filter(held), spent: remap(n.S.st, st, n.S.spent).filter(held) };
    };
    const jumpTo = (s: Succ, list: Stmt[], pc: number): void => {
      if (s.stopSel !== undefined) {
        list.push({ k: 'dispatch', sel: s.stopSel, pc });
        return;
      }
      const k = this.keyOfSucc(s);
      const t = an.idx.get(k);
      if (t === undefined) {
        list.push({ k: 'note', text: 'code here was not explored', pc });
        this.incomplete ??= 'some code was not explored';
        return;
      }
      if (multi[t]) {
        L.out = list;
        s.S.mem.flushAll(L.mctx);
        L.out = out;
        const ph = phis.get(t)!;
        const moves: { v: Var; e: Expr }[] = [];
        for (let j = 0; j < ph.length; j++) if (ph[j] && j < s.S.st.length) moves.push({ v: ph[j]!, e: s.S.st[j] });
        list.push(...parallel(moves, () => this.newVar(), pc));
      } else pending.set(t, s.S);
      labels.add(t);
      list.push({ k: 'goto', to: t, pc });
    };
    for (let i = 0; i < N; i++) {
      if (!this.sh.budget.stopped && Date.now() > this.sh.budget.deadline) this.sh.budget.stopped = 'deadline reached';
      if (this.sh.budget.stopped) {
        this.cut(out, this.sh.budget.stopped);
        break;
      }
      if (out.length > MAX_GOTO_STMTS) {
        this.cut(out, `the function is too large to print (more than ${MAX_GOTO_STMTS.toLocaleString('en-US')} statements)`);
        break;
      }
      const n = this.g.nodes.get(an.order[i])!;
      const S = i === 0 && !multi[0] ? start : multi[i] ? phiState(i) : pending.get(i);
      if (!S) continue;
      out.push({ k: 'label', id: i, pc: n.pc });
      L.out = out;
      const end = L.run(n.pc, S);
      const tr = transfer(L, this.fn, S, end, this.sh.candidates);
      switch (tr.k) {
        case 'succ': {
          if (tr.succs.length === 1) jumpTo(tr.succs[0], out, end.pc);
          else if (tr.succs.some((s) => s.kind === 'spec')) {
            for (const s of tr.succs) {
              const body: Stmt[] = [];
              jumpTo(s, body, end.pc);
              if (s.cond) out.push({ k: 'if', cond: s.cond, then: body, else: null, pc: end.pc });
              else out.push(...body);
            }
          } else {
            // the exploration proved this condition constant in this context (one successor): a labelled block starts
            // from less (memory unknown but for code addresses), so the condition may look open here, yet the other
            // side cannot run (and was never explored): follow the exploration's edge, as the structured walk does
            const node = this.g.nodes.get(an.order[i]);
            const only = node && node.cond && node.cond.t === 'c' && node.succ.length === 1 ? tr.succs.find((s) => s.stopSel === undefined && this.keyOfSucc(s) === node.succ[0].to) : undefined;
            if (only) {
              jumpTo(only, out, end.pc);
              break;
            }
            const body: Stmt[] = [];
            jumpTo(tr.succs[0], body, end.pc);
            out.push({ k: 'if', cond: tr.cond!, then: body, else: null, pc: end.pc });
            L.out = out;
            jumpTo(tr.succs[1], out, end.pc);
          }
          break;
        }
        case 'call': {
          const r = this.icall(tr, out);
          if (r) {
            const t = an.idx.get(r.key);
            if (t === undefined) {
              out.push({ k: 'note', text: 'code here was not explored', pc: tr.site });
              this.incomplete ??= 'some code was not explored';
            }
            else jumpTo({ pc: tr.ret, S: r.S, kind: 'call' }, out, tr.site);
          }
          break;
        }
        default:
          this.after(tr, end.pc, out, { stops: new Map(), loops: new Set(), depth: 0, nest: 0, trial: false }, an.order[i]);
      }
    }
    // drop labels nobody jumps to, and gotos to the very next label
    const used = new Set<number>();
    const scan = (l: Stmt[]): void => {
      for (const s of l) {
        if (s.k === 'goto') used.add(s.to);
        if (s.k === 'if') {
          scan(s.then);
          if (s.else) scan(s.else);
        }
      }
    };
    scan(out);
    const res2: Stmt[] = [];
    for (let i = 0; i < out.length; i++) {
      const s = out[i];
      if (s.k === 'label' && !used.has(s.id)) continue;
      if (s.k === 'goto') {
        let j = i + 1;
        while (j < out.length && (out[j].k === 'def' || (out[j].k === 'label' && (out[j] as { id: number }).id !== s.to))) j++;
        const nx = out[j];
        // a goto to the label that follows (only placeholders or other labels between) just falls through
        if (nx && nx.k === 'label' && nx.id === s.to && out.slice(i + 1, j).every((x) => x.k === 'def' || x.k === 'label')) continue;
      }
      res2.push(s);
    }
    // labels nobody jumps to any more
    const used2 = new Set<number>();
    const scan2 = (l: Stmt[]): void => {
      for (const x of l) {
        if (x.k === 'goto') used2.add(x.to);
        if (x.k === 'if') {
          scan2(x.then);
          if (x.else) scan2(x.else);
        }
      }
    };
    scan2(res2);
    for (let i = res2.length - 1; i >= 0; i--) {
      const x = res2[i];
      if (x.k === 'label' && !used2.has(x.id)) res2.splice(i, 1);
    }
    void code;
    return res2;
  }
}

export const fnLabel = (entry: number): string => `0x${entry.toString(16)}`;

/** A fresh copy of a function's entry state: new values (named and defined in this function), the same constants. */
export function deepState(S: State): State {
  const memo = new Map<Expr, Expr>();
  const cp = (e: Expr): Expr => deepCopy(e, memo);
  const st = S.st.map(cp);
  const segs: Seg[] = S.mem.segs.map((s) => ({
    ...s,
    base: s.base ? cp(s.base) : null,
    v: s.v ? cp(s.v) : null,
    n: s.n ? cp(s.n) : null,
    src: s.src ? ({ ...s.src, off: cp(s.src.off), ...(s.src.k === 'extcode' ? { addr: cp(s.src.addr) } : {}) } as Seg['src']) : null,
    // what the dispatcher wrote is printed there (__function_selector__): the function starts from it
    printed: true,
  }));
  const map = (list: Expr[]) =>
    list.map((f) => {
      const at = S.st.indexOf(f);
      return at >= 0 ? st[at] : (memo.get(f) ?? f);
    });
  return { st, mem: new Mem(segs, S.mem.zero), last: S.last === NO_CALL ? NO_CALL : null, frames: map(S.frames), spent: map(S.spent) };
}

/** The revert a side ends in when it does nothing else (so the branch reads as require). */
function pureRevert(t: Stmt[]): { why: Why | null; data: Data | null } | null {
  const real = t.filter((s) => s.k !== 'def');
  if (real.length !== 1) return null;
  const s = real[0];
  if (s.k === 'revert') {
    if (s.why) return { why: s.why, data: null };
    if (s.data.k === 'words' && s.data.n === 0) return { why: null, data: null };
    return { why: null, data: s.data };
  }
  if (s.k === 'invalid' && s.op === 0xfe) return { why: null, data: null };
  return null;
}

/**
 * Add statements at the end of a path: before the break or continue it ends with (and before any placeholder after
 * that jump), else at the end. Nothing is ever printed after the jump that leaves a path.
 */
export function addToPath(list: Stmt[], add: Stmt[]): void {
  if (!add.length) return;
  let k = list.length - 1;
  while (k >= 0 && list[k].k === 'def') k--;
  if (k >= 0 && (list[k].k === 'break' || list[k].k === 'continue')) {
    const tail = list.splice(k);
    list.push(...tail.slice(1), ...add, tail[0]);
  } else list.push(...add);
}

/** A value computed from nothing a path made (no variable, name or read): it means the same wherever it is printed. */
function recomputable(e: Expr): boolean {
  return !contains(e, (y) => y.t === 'var' || y.nm !== undefined || y.t === 'rd' || y.t === 'mem' || y.t === 'ret' || y.t === 'res' || y.t === 'top' || y.t === 'mark' || (y.t === 'sha' && !!y.r), false, { n: 4096 }, true);
}

/** Every memory holds a word of its own at base + off (not only zeros or an older segment there), all of equal value. */
function sameWordEverywhere(models: Mem[], base: Expr, off: number): boolean {
  let v: Expr | null = null;
  for (const m of models) {
    const s = [...m.segs].reverse().find((x) => x.kind === 'w' && x.off === off && x.base !== null && (x.base === base || eq(x.base, base)));
    if (!s || !s.v || (v && !eq(v, s.v))) return false;
    v ??= s.v;
  }
  return true;
}

function flushSeg(m: Mem, i: number, L: Lifter): void {
  const s = m.segs[i];
  if (s.printed) return;
  L.mctx.flush(s);
  m.segs[i] = { ...s, printed: true };
}

/** Assignments v := e done at once, ordered so that no variable is overwritten before it is read. */
export function parallel(moves: { v: Var; e: Expr }[], fresh: () => Var, pc: number): Stmt[] {
  let pend = moves.filter((m) => !(m.e.t === 'var' && m.e.id === m.v.id));
  const out: Stmt[] = [];
  if (!pend.length) return out;
  const targets = new Set(pend.map((m) => m.v.id));
  // which of the assigned variables each value reads: one walk per value, shared subtrees once
  const memo = new Map<Expr, Set<number>>();
  const readsOf = (e: Expr): Set<number> => {
    const hit = memo.get(e);
    if (hit) return hit;
    const stack: [Expr, boolean][] = [[e, false]];
    while (stack.length) {
      const [x, done] = stack.pop()!;
      if (memo.has(x)) continue;
      if (!done) {
        stack.push([x, true]);
        for (const k of kids(x)) if (!memo.has(k)) stack.push([k, false]);
      } else {
        const r = new Set<number>();
        if (x.t === 'var' && targets.has(x.id)) r.add(x.id);
        for (const k of kids(x)) for (const id of memo.get(k)!) r.add(id);
        memo.set(x, r);
      }
    }
    return memo.get(e)!;
  };
  let deps = pend.map((m) => readsOf(m.e));
  for (let guard = 0; pend.length && guard < 1000; guard++) {
    const i = pend.findIndex((m, a) => !deps.some((d, b) => b !== a && d.has(m.v.id)));
    if (i >= 0) {
      out.push({ k: 'set', v: pend[i].v, e: pend[i].e, pc });
      pend.splice(i, 1);
      deps.splice(i, 1);
      continue;
    }
    // a cycle: save one variable first, and read the saved copy instead
    const m = pend[0];
    const t = fresh();
    out.push({ k: 'set', v: t, e: m.v, pc });
    const next = pend.map((o, a) => (a === 0 || !deps[a].has(m.v.id) ? o : { v: o.v, e: subst(o.e, (x) => (x.t === 'var' && x.id === m.v.id ? t : undefined)) }));
    pend = next;
    memo.clear();
    targets.delete(m.v.id);
    deps = pend.map((o) => readsOf(o.e));
  }
  return out;
}
