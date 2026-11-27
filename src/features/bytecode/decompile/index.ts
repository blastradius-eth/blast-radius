/**
 * The decompiler: runtime bytecode in, Dedaub-style pseudo-Solidity out.
 *
 *   code.ts       the program: instructions, JUMPDESTs, where the compiler metadata starts
 *   ir.ts         values (expressions with constant folding) and statements
 *   memory.ts     symbolic memory (what makes Vyper and ABI encoding readable)
 *   lift.ts       symbolic execution of a basic block
 *   explore.ts    control flow per calling context, internal functions, the dispatcher's entries
 *   structure.ts  require / if-else / while (labelled blocks with goto when that fails)
 *   functions.ts  the dispatcher, public and private functions, payable and view
 *   storage.ts    state variables, mappings, arrays, packed fields, locks
 *   render.ts     the text
 *
 * The text has the shape of Dedaub's output: a header comment; the storage variables inferred from the storage
 * instructions; the events; one function per selector (named from `opts.names`, else 0x<selector>); the internal
 * functions shared by several of them (function 0x<pc>(...) private); and __function_selector__, the dispatcher.
 * Every line maps to a pc (`lineMap`). Under the deadline or the step budget it prints what it has and says
 * "// decompilation incomplete: <reason>" (complete: false); so it does past MAX_LINES of text, and where the analysis
 * lost track of the stack. It never throws: bad bytecode gives a result too.
 *
 * The shared CFG (cfg.ts, what the listing shows) runs first on a small share of the budget: its block count is
 * stats.blocks, and a jump the decompiler cannot resolve in its context is reported with what the CFG resolved it to.
 */
import { analyzeBytes } from '../analyze.ts';
import { buildCfg } from '../cfg.ts';
import { decode } from './code.ts';
import { ADD, ADDR_MASK, AND, CALLDATASIZE, EQ, GT, ISZERO, LT, MAX_DEPTH, SHR, SIGNEXTEND, depthCut, kids, type Expr, type Stmt } from './ir.ts';
import { liftAll, walkStmts, stmtExprsAll, type FnOut } from './functions.ts';
import { Storage, type StorageVar } from './storage.ts';
import { Printer, Text, prepare, printBody, sel8, topicHex, type Names, type PrintCtx } from './render.ts';
import type { Shared, Summary } from './explore.ts';

export type { StorageVar } from './storage.ts';

/** Bumped when the output changes in a way a cache keyed on it should notice. */
export const DECOMPILER_VERSION = 3;

export type Fn = {
  selector: string | null;
  name: string;
  signature?: string;
  entry: number;
  payable: boolean;
  view: boolean;
  /** 1-based, inclusive lines of `text`. */
  startLine: number;
  endLine: number;
  /** Additive: what kind of function this is. */
  kind?: 'public' | 'private' | 'dispatcher';
  /**
   * Additive: false when the function was cut short before it was analyzed (the time limit, the step budget, a failure
   * on it): its header claims nothing, and payable and view are false only for want of an answer.
   */
  analyzed?: boolean;
};

export type Decompiled = {
  language: 'solidity' | 'vyper' | 'unknown';
  text: string;
  functions: Fn[];
  storage: StorageVar[];
  events: { topic0: string; name?: string }[];
  warnings: string[];
  complete: boolean;
  stats: { blocks: number; ms: number };
  /** Additive: per line of `text` (index = line - 1), the pc range [first, last] it comes from, or null. */
  lineMap?: ([number, number] | null)[];
  /**
   * Additive, when the result is incomplete: why, the reason for the whole result first (the deadline, the text cut
   * short, ...), then each function's own ("function transfer: more than 6,000 blocks in context").
   */
  reasons?: string[];
};

export type DecompileOpts = {
  names?: { functions?: Record<string, string>; events?: Record<string, string> };
  /** A Date.now() timestamp (ms) by which to stop and return what is done. Default: 10 s from the call. */
  deadline?: number;
  /** Instructions executed (symbolically, all passes together) before stopping. Default 3,000,000. */
  maxSteps?: number;
  /** Development aid: called with a line per phase (steps, time). */
  trace?: (msg: string) => void;
};

const DEFAULT_MS = 10_000;
const DEFAULT_STEPS = 3_000_000;
/**
 * Most lines of text: past them the functions still to come are printed as headers only (the result is then
 * incomplete). Seven times the longest complete text of 5,920 stored codes (14,703 lines).
 */
const MAX_LINES = 100_000;
const EIP1167 = /^363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/;
const ERC7511 = /^365f5f375f5f365f73([0-9a-f]{40})5af43d5f5f3e5f3d91602a57fd5bf3$/;

export function decompile(code: string | Uint8Array, opts: DecompileOpts = {}): Decompiled {
  const t0 = Date.now();
  const names = normNames(opts.names);
  try {
    return run(code, opts, names, t0);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200);
    const text = `// Decompiled by Blast Radius: the decompiler failed on this code (${msg}).\n// decompilation incomplete: internal error\n`;
    return {
      language: 'unknown',
      text,
      functions: [],
      storage: [],
      events: [],
      warnings: [`internal error: ${msg}`],
      complete: false,
      stats: { blocks: 0, ms: Date.now() - t0 },
      lineMap: text.split('\n').map(() => null),
      reasons: [`the decompiler failed on this code (${msg})`],
    };
  }
}

function normNames(n: DecompileOpts['names']): Names {
  const out: Names = { functions: {}, events: {} };
  for (const [k, v] of Object.entries(n?.functions ?? {})) if (typeof v === 'string' && /^0x[0-9a-fA-F]{8}$/.test(k)) out.functions[k.toLowerCase()] = cleanSig(v);
  for (const [k, v] of Object.entries(n?.events ?? {})) if (typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(k)) out.events[k.toLowerCase()] = cleanSig(v);
  return out;
}
/** Names are other people's text: keep a signature's own characters only. */
const cleanSig = (s: string): string => s.replace(/[^A-Za-z0-9_$(),[\] ]/g, '').slice(0, 200);

function run(input: string | Uint8Array, opts: DecompileOpts, names: Names, t0: number): Decompiled {
  depthCut.n = 0;
  const code = decode(input);
  const hexBody = Buffer.from(code.bytes).toString('hex');
  const deadline = typeof opts.deadline === 'number' && Number.isFinite(opts.deadline) ? opts.deadline : t0 + DEFAULT_MS;
  const maxSteps = typeof opts.maxSteps === 'number' && opts.maxSteps > 0 ? Math.floor(opts.maxSteps) : DEFAULT_STEPS;
  if (!code.bytes.length) return simple('unknown', ['// No code: an account without code (or a contract that self-destructed).'], t0, true);

  const clone = hexBody.match(EIP1167) ?? hexBody.match(ERC7511);
  if (clone) {
    const target = `0x${clone[1]}`;
    return simple(
      'unknown',
      [
        `// Decompiled by Blast Radius: ${code.bytes.length} bytes of runtime code, an EIP-1167 minimal proxy (clone).`,
        `// Every call is forwarded to ${target}, which runs it on this contract's storage.`,
        '',
        `function __function_selector__() public payable { return address(${target}).delegatecall(msg.data); }`,
      ],
      t0,
      true,
      [{ selector: null, name: '__function_selector__', entry: 0, payable: true, view: false, startLine: 4, endLine: 4, kind: 'dispatcher' }],
    );
  }
  if (code.bytes.length >= 2 && code.bytes[0] === 0xfe && code.bytes[1] === 0x71)
    return simple('vyper', [`// An EIP-5202 blueprint (${code.bytes.length} bytes): it holds initcode for a factory to deploy, and is not meant to be called.`, '// Its first byte (INVALID) stops any call.'], t0, true);

  const a = analyzeBytes(code.bytes);
  const language: Decompiled['language'] = a.family === 'solc' ? 'solidity' : a.family === 'vyper' ? 'vyper' : 'unknown';
  const warnings: string[] = [];
  // The shared CFG (cfg.ts, what the listing shows), on a small share of the budget: the block count, and what it says
  // about a jump the decompiler cannot resolve in some context (its targets over every context, or that it could not
  // resolve it either), which the text and the warnings then repeat. The decompiler resolves jumps itself, per context.
  let cfgBlocks = 0;
  const listing: Shared['listing'] = { targets: new Map(), unresolved: new Set() };
  try {
    const cfg = buildCfg(code.bytes, { maxSteps: Math.min(400_000, Math.floor(maxSteps / 6)), deadline: Math.min(deadline, Date.now() + Math.max(50, (deadline - Date.now()) / 6)) });
    cfgBlocks = cfg.blocks.size;
    for (const u of cfg.unresolved) listing.unresolved.add(u);
    // a complete analysis only: one cut short may lack targets of some contexts
    if (cfg.complete) for (const b of cfg.blocks.values()) if ((b.end === 'jump' || b.end === 'jumpi') && b.targets.length && !listing.unresolved.has(b.last)) listing.targets.set(b.last, b.targets);
  } catch {
    cfgBlocks = 0;
  }
  const sh: Shared = {
    code,
    budget: { steps: 0, maxSteps, deadline, stopped: null },
    solidity: language === 'solidity',
    candidates: [],
    warnings,
    listing,
    ...(typeof opts.trace === 'function' ? { trace: opts.trace } : {}),
  };
  const lifted = liftAll(
    sh,
    a.selectors.map((s) => BigInt(s)),
  );
  const fns = lifted.fns;

  // storage and names
  const storage = new Storage(language === 'vyper');
  const pubName = (f: FnOut): string => {
    const sig = f.selector !== null ? names.functions[sel8(f.selector)] : undefined;
    return sig ? sig.split('(')[0] : f.selector !== null ? sel8(f.selector) : '';
  };
  const typesOf = new Map<FnOut, string[]>();
  // a public function whose arguments a shared ABI decoder reads (solc's abi_decode_tuple as a private function): its
  // calldata words and their types are the decoder's, and the call's results that are words print as the arguments
  const byEntry = new Map<number, FnOut>();
  for (const f of fns) if (f.kind === 'private') byEntry.set(f.entry, f);
  const decoders = new Map<FnOut, Decoder>();
  for (const f of fns) {
    if (f.kind !== 'public' || !f.analyzed) continue;
    const d = decoderOf(f, byEntry, lifted.privates);
    if (d) decoders.set(f, d);
  }
  for (const f of fns)
    if (f.kind === 'public') {
      const sig = sigArgs(names.functions[sel8(f.selector!)]);
      const d = decoders.get(f);
      if (sig) typesOf.set(f, sig);
      else {
        const own = inferTypes(f.body, Math.max(f.nargs, d?.words ?? 0));
        if (d) d.types.forEach((t, i) => {
          if (own[i] === 'uint256') own[i] = t;
        });
        typesOf.set(f, own);
      }
    } else if (f.kind === 'private') typesOf.set(f, inferTypes(f.body, f.nargs, (e) => (e.t === 'arg' ? e.i : -1)));
  // a public function's calldata words: a static array parameter (uint256[2]) takes as many words as it has elements
  const wordsOf = new Map<FnOut, { name: string; type: string }[]>();
  for (const f of fns) if (f.kind === 'public') wordsOf.set(f, argWords(typesOf.get(f)!));
  for (const f of fns) storage.scan(f.kind === 'public' ? pubName(f) : f.kind === 'private' ? `0x${f.entry.toString(16)}` : '__function_selector__', f.body, f.kind === 'public' ? wordsOf.get(f)!.map((w) => w.type) : []);
  for (const f of fns) if (f.kind === 'public') storage.getter(pubName(f), sigArgs(names.functions[sel8(f.selector!)])?.length ?? f.nargs, f.body);
  const vars = storage.finish();
  const lockUsers = storage.lockUsers();

  // events
  const topics = new Map<string, number>();
  for (const f of fns)
    walkStmts(f.body, (s) => {
      if (s.k === 'log' && s.topics[0]?.t === 'c') topics.set(topicHex((s.topics[0] as { v: bigint }).v), s.topics.length - 1);
    });

  // text
  const T = new Text();
  const meta = a.metadata;
  const compiler = meta ? `${meta.compiler === 'solc' ? 'solc' : 'vyper'}${meta.version ? ` ${meta.version}` : ''} (from the compiler metadata)` : language !== 'unknown' ? `${language === 'solidity' ? 'Solidity' : 'Vyper'} (from the code's shape; no compiler metadata)` : 'unknown';
  T.push(0, `// Decompiled by Blast Radius from ${code.bytes.length.toLocaleString('en-US')} bytes of runtime code, in the style of the Dedaub decompiler.`, null);
  T.push(0, `// Compiler: ${compiler}.`, null);
  T.push(0, '// Function and event names come from known signatures; variable names and types are inferred and may be wrong.', null);
  T.push(0, '', null);
  T.push(0, '// Data structures and variables inferred from the use of storage instructions', null);
  // functions never analyzed (the time limit, the step budget) were not read for storage or events: say so, never "none"
  const own = fns.filter((f) => f.kind !== 'dispatcher');
  const stubs = own.filter((f) => !f.analyzed);
  const unread = stubs.length ? `${stubs.length} of ${own.length} functions were not analyzed` : null;
  if (!vars.length) T.push(0, unread ? `// (not known: ${unread})` : '// (none)', null);
  for (const v of vars) {
    const locks = lockUsers.get(v.name);
    const where = v.kind === 'packed' ? `STORAGE[${v.slot}] bytes ${v.offset} to ${(v.offset ?? 0) + (v.bytes ?? 32) - 1}` : `STORAGE[${v.slot}]`;
    T.push(0, `${v.type ?? 'uint256'} ${v.name}; // ${where}${v.kind === 'packed' ? '' : storage.note(v.slot)}${locks ? `, @nonreentrant lock taken by ${locks.join(', ')}` : ''}`, null);
  }
  if (lockUsers.size > 1) T.push(0, `// Note: ${lockUsers.size} different lock slots; functions holding different slots do not exclude each other.`, null);
  if (vars.length && unread) T.push(0, `// (not complete: ${unread})`, null);
  T.push(0, '', null);
  const events: Decompiled['events'] = [];
  if (topics.size || unread) {
    T.push(0, '// Events', null);
    for (const [t, n] of topics) {
      const sig = names.events[t];
      events.push(sig ? { topic0: t, name: sig.split('(')[0] } : { topic0: t });
      T.push(0, sig ? `${sig.replace(/,/g, ', ')};` : `Event_${t.slice(2, 10)}(${n} indexed); // topic0 ${t}`, null);
    }
    if (unread) T.push(0, topics.size ? `// (not complete: ${unread})` : `// (not known: ${unread})`, null);
    T.push(0, '', null);
  }

  const out: Fn[] = [];
  const fnName = (entry: number) => `0x${entry.toString(16)}`;
  let tooLong: string | null = null;
  /** Why functions are incomplete, by the name they print with (the reasons). */
  const fnReasons: string[] = [];
  const printFn = (f: FnOut, header: string, ctx: PrintCtx, fnRec: Omit<Fn, 'startLine' | 'endLine'>) => {
    const start = T.lines.length + 1;
    if (T.lines.length > MAX_LINES) tooLong ??= `the text is too long (more than ${MAX_LINES.toLocaleString('en-US')} lines): the functions after it are not printed`;
    T.push(0, header, f.entry);
    if (tooLong) T.push(1, '// (not printed: the text is too long)', null);
    else {
      const mark = T.lines.length;
      try {
        const body = prepare(f.body, f.names, (slot) => storage.keysOf(slot));
        const P = new Printer(ctx);
        if (!f.structured) T.push(1, '// (control flow printed as labelled blocks with goto: it could not be structured)', null);
        printBody(T, P, body, 1, ctx);
      } catch (e) {
        // a function the printer fails on is left out, and says so; the others are printed
        const msg = String((e as Error)?.message ?? e).split('\n')[0].slice(0, 160);
        T.lines.length = mark;
        T.push(1, `// decompilation incomplete: the decompiler failed to print this function (${msg})`, null);
        f.incomplete ??= `the decompiler failed to print it (${msg})`;
        printFailed ??= `the decompiler failed to print a function (${msg})`;
        warnings.push(`the decompiler failed to print ${fnRec.name}: ${msg}`);
      }
    }
    if (f.incomplete && f.analyzed) fnReasons.push(`${f.kind === 'dispatcher' ? 'the dispatcher' : `function ${fnRec.name}`}: ${f.incomplete}`);
    T.push(0, '}', null);
    T.push(0, '', null);
    out.push({ ...fnRec, ...(f.analyzed ? {} : { analyzed: false }), startLine: start, endLine: T.lines.length - 1 });
  };
  let printFailed: string | null = null;

  for (const f of fns.filter((x) => x.kind === 'public')) {
    const sig = names.functions[sel8(f.selector!)];
    const name = pubName(f);
    const types = typesOf.get(f)!;
    const params = types.map((t, i) => `${t} varg${i}`).join(', ');
    // a function never analyzed claims nothing: neither payable nor view is known
    const mods = f.analyzed ? `public${f.payable ? ' payable' : ' nonPayable'}${f.view ? ' view' : ''}` : 'public /* not analyzed */';
    const words = wordsOf.get(f)!;
    const dec = decoders.get(f);
    const resNames = dec ? new Map([...dec.res].filter(([, k]) => k < words.length).map(([e, k]) => [e, words[k].name] as [Expr, string])) : undefined;
    printFn(
      f,
      `function ${name}(${params}) ${mods} {  // ${sel8(f.selector!)}`,
      { storage, names, args: true, root: false, fnName, argTypes: words.map((w) => w.type), argNames: words.map((w) => w.name), ...(resNames?.size ? { resNames, decoderCall: dec!.call } : {}) },
      {
      selector: sel8(f.selector!),
      name,
      ...(sig ? { signature: sig } : {}),
      entry: f.entry,
      payable: f.payable,
      view: f.view,
      kind: 'public',
      },
    );
  }
  for (const f of fns.filter((x) => x.kind === 'private')) {
    const types = typesOf.get(f)!;
    const params = types.map((t, i) => `${t} varg${i}`).join(', ');
    printFn(f, `function ${fnName(f.entry)}(${params}) private${f.analyzed ? '' : ' /* not analyzed */'} {`, { storage, names, args: false, root: false, fnName, argTypes: types }, {
      selector: null,
      name: fnName(f.entry),
      entry: f.entry,
      payable: false,
      view: f.view,
      kind: 'private',
    });
  }
  const root = fns.find((x) => x.kind === 'dispatcher');
  if (root) {
    T.push(0, '// Note: The function selector is not present in the original solidity code.', null);
    T.push(0, '// However, we display it for the sake of completeness.', null);
    T.push(0, '', null);
    printFn(root, 'function __function_selector__(bytes4 function_selector) public payable {', { storage, names, args: false, root: true, fnName }, {
      selector: null,
      name: '__function_selector__',
      entry: 0,
      payable: true,
      view: root.view,
      kind: 'dispatcher',
    });
  }
  const deep = depthCut.n ? `an expression nested more than ${MAX_DEPTH.toLocaleString('en-US')} levels deep was cut short (printed as ?)` : null;
  const incomplete = lifted.incomplete ?? sh.budget.stopped ?? tooLong ?? printFailed ?? deep;
  if (incomplete) T.push(0, `// decompilation incomplete: ${incomplete}`, null);
  // why, for the reader: the reason for the whole result, then each function's own (at most 20 of them)
  const notAnalyzed = stubs.length ? `${stubs.length} of ${own.length} functions were not analyzed (${stubs[0].incomplete ?? 'cut short'})` : null;
  const reasons = incomplete ? [...new Set([incomplete, ...(notAnalyzed ? [notAnalyzed] : []), ...(deep && deep !== incomplete ? [deep] : []), ...fnReasons])].slice(0, 22) : [];
  const text = `${T.lines.map((l) => l.text).join('\n')}\n`;
  return {
    language,
    text,
    functions: out,
    storage: vars,
    events,
    warnings: [...new Set(warnings)].slice(0, 100),
    complete: !incomplete,
    stats: { blocks: cfgBlocks || lifted.blocks, ms: Date.now() - t0 },
    lineMap: [...T.lines.map((l) => (l.pc === null ? null : ([l.pc, l.pc] as [number, number]))), null],
    ...(reasons.length ? { reasons } : {}),
  };
}

function simple(language: Decompiled['language'], lines: string[], t0: number, complete: boolean, functions: Fn[] = []): Decompiled {
  const text = `${lines.join('\n')}\n`;
  return {
    language,
    text,
    functions,
    storage: [],
    events: [],
    warnings: [],
    complete,
    stats: { blocks: 0, ms: Date.now() - t0 },
    lineMap: [...lines.map((l, i) => (l.startsWith('function') ? ([0, 0] as [number, number]) : i < 0 ? null : null)), null],
  };
}

/** The parameter types of a signature like transfer(address,uint256) (top-level commas only). */
export function sigArgs(sig: string | undefined): string[] | null {
  if (!sig) return null;
  const open = sig.indexOf('(');
  if (open < 0 || !sig.endsWith(')')) return null;
  const inner = sig.slice(open + 1, -1);
  if (!inner) return [];
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of inner) {
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((t) => t.trim()).filter(Boolean);
}

/** A type whose value the ABI encodes in place (else one word, the offset of its data). */
function isStatic(t: string, depth = 0): boolean {
  if (depth > 8) return false;
  const arr = /^(.*)\[(\d*)\]$/.exec(t);
  if (arr) return arr[2] !== '' && isStatic(arr[1], depth + 1);
  if (t.startsWith('(') && t.endsWith(')')) return (sigArgs(`f${t}`) ?? []).every((c) => isStatic(c, depth + 1));
  return t !== '' && t !== 'bytes' && t !== 'string';
}

/**
 * A public function's calldata words, in order, each with the name and type the body prints it with: a static array
 * or tuple parameter takes its elements' words in place (varg1[0], varg1[1]; varg2.0), anything else one word (for a
 * dynamic parameter, the offset of its data). At most 64 words, as many as the printer names.
 */
export function argWords(types: string[]): { name: string; type: string }[] {
  const out: { name: string; type: string }[] = [];
  const add = (t: string, name: string, depth: number): void => {
    if (out.length >= 64) return;
    const arr = /^(.*)\[(\d+)\]$/.exec(t);
    if (arr && depth < 8 && isStatic(t)) {
      for (let j = 0, n = Number(arr[2]); j < n && out.length < 64; j++) add(arr[1], `${name}[${j}]`, depth + 1);
      return;
    }
    if (t.startsWith('(') && t.endsWith(')') && depth < 8 && isStatic(t)) {
      (sigArgs(`f${t}`) ?? []).forEach((c, j) => add(c, `${name}.${j}`, depth + 1));
      return;
    }
    out.push({ name, type: t });
  };
  types.forEach((t, i) => add(t, `varg${i}`, 0));
  return out;
}

type Decoder = { call: Extract<Stmt, { k: 'icall' }>; words: number; types: string[]; res: Map<Expr, number> };

/**
 * solc's shared ABI decoder: the public function calls a private one as f(4, msg.data.length) (abi_decode_tuple:
 * headStart, dataEnd) before anything else it does. Its calldata words are those the callee reads at headStart + 32k,
 * typed by how the callee checks them; the call's results that are such words (the word itself, or its checked value,
 * in every return of the callee) are those arguments.
 */
function decoderOf(f: FnOut, byEntry: Map<number, FnOut>, privates: Map<number, Summary>): Decoder | null {
  let call: Extract<Stmt, { k: 'icall' }> | null = null;
  for (const s of f.body.slice(0, 200)) {
    if (s.k === 'icall') {
      call = s;
      break;
    }
    if (s.k === 'if' || s.k === 'while' || s.k === 'call' || s.k === 'sstore' || s.k === 'log') break;
  }
  if (!call || call.args.length !== 2) return null;
  const h = call.args.findIndex((a) => a.t === 'c' && a.v === 4n);
  if (h < 0 || !call.args.some((a) => a.t === 'env' && a.op === CALLDATASIZE)) return null;
  const callee = byEntry.get(call.fn);
  const sum = privates.get(call.fn);
  if (!callee || !sum || !callee.analyzed) return null;
  const wordOf = (x: Expr): number => {
    if (x.t !== 'cd') return -1;
    const a = x.a;
    if (a.t === 'arg' && a.i === h) return 0;
    if (a.t === 'o' && a.op === ADD && a.a[0].t === 'arg' && a.a[0].i === h && a.a[1].t === 'c' && a.a[1].v % 32n === 0n && a.a[1].v < 32n * 64n) return Number(a.a[1].v / 32n);
    return -1;
  };
  let words = 0;
  const rets: Expr[][] = [];
  const seen = new Set<Expr>();
  // a word added to headStart is the offset of a dynamic parameter (bytes, string, an array): its data is there
  const offsets = new Set<number>();
  walkStmts(callee.body, (s) => {
    if (s.k === 'ret') rets.push(s.vals);
    for (const e of stmtExprsAll(s)) {
      const st = [e];
      while (st.length && seen.size < 200_000) {
        const x = st.pop()!;
        if (seen.has(x)) continue;
        seen.add(x);
        const k = wordOf(x);
        if (k >= 0) words = Math.max(words, k + 1);
        if (x.t === 'o' && x.op === ADD) {
          const [p, q] = x.a;
          const o = p.t === 'arg' && p.i === h ? wordOf(q) : q.t === 'arg' && q.i === h ? wordOf(p) : -1;
          if (o >= 0) offsets.add(o);
        }
        for (const y of kids(x)) st.push(y);
      }
    }
  });
  if (!words) return null;
  const types = inferTypes(callee.body, words, wordOf);
  for (const k of offsets) if (k < words && types[k] === 'uint256') types[k] = 'bytes';
  // the call's results are the callee's fresh results, in order (values it was given are passed back, not new)
  const pos: number[] = [];
  for (let i = 0; i < sum.results; i++) if ((sum.shape[i] ?? 'res') === 'res') pos.push(i);
  const res = new Map<Expr, number>();
  call.res.forEach((r, j) => {
    const p = pos[j];
    if (p === undefined || !rets.length) return;
    const ks = rets.map((vals) => (vals[p] ? wordOf(unmaskWord(vals[p])) : -1));
    if (ks[0] >= 0 && ks.every((k) => k === ks[0])) res.set(r, ks[0]);
  });
  return { call, words, types, res };
}
/** A word as read, through the casts that check it (address(x), bool(x)). */
function unmaskWord(e: Expr): Expr {
  let x = e;
  for (let i = 0; i < 3 && x.t === 'o'; i++) {
    if (x.op === AND && x.a[1].t === 'c') x = x.a[0];
    else if (x.op === ISZERO && x.a[0].t === 'o' && x.a[0].op === ISZERO) x = x.a[0].a[0];
    else break;
  }
  return x;
}

/** Argument types from how the code checks and uses them (masks, clamps, calldata offsets). */
function inferTypes(body: Stmt[], n: number, argOf: (e: Expr) => number = (e) => (e.t === 'cd' && e.a.t === 'c' && e.a.v >= 4n && (e.a.v - 4n) % 32n === 0n ? Number((e.a.v - 4n) / 32n) : -1)): string[] {
  const types: string[] = Array.from({ length: n }, () => 'uint256');
  // the strongest evidence wins: an address mask, a signed clamp, then bool / uint8 checks (a bounds check x < 2
  // looks like a bool clamp, so a signed clamp overrides it)
  const rank = (t: string): number => (t === 'address' ? 5 : t.startsWith('int') ? 4 : t === 'bytes' ? 3 : t === 'bool' ? 2 : t === 'uint8' ? 1 : 0);
  const set = (i: number, t: string) => {
    if (i >= 0 && i < n && rank(t) > rank(types[i])) types[i] = t;
  };
  // solc's ABI decoder checks that an offset word fits 64 bits and adds it to where the arguments start (4): such a
  // word is a dynamic parameter (string, bytes, an array or a dynamic tuple), even where a private function reads its
  // data (`require(varg2 <= 0xffffffffffffffff); v0, v1 = 0x36dd(msg.data.length, varg2 + 4);`). Both are needed: a
  // uint256 argument may be checked against type(uint64).max (SafeCast) but is not added to 4.
  const wide = new Set<number>();
  const plus4 = new Set<number>();
  // every value once, however many statements share it (a function printed with goto shares most of its values)
  const seen = new Set<Expr>();
  const check = (x: Expr): void => {
    if (x.t === 'o') {
      const [a, b] = x.a;
      if (x.op === GT && b && b.t === 'c' && b.v === U64_MAX) wide.add(argOf(a));
      if (x.op === LT && b && a.t === 'c' && a.v === U64_MAX) wide.add(argOf(b));
      if (x.op === ADD && b) {
        if (b.t === 'c' && b.v === 4n) plus4.add(argOf(a));
        else if (a.t === 'c' && a.v === 4n) plus4.add(argOf(b));
      }
      if (x.op === AND && b.t === 'c') {
        if (b.v === ADDR_MASK) set(argOf(a), 'address');
        else if (b.v === 0xffn) set(argOf(a), 'uint8');
      }
      if (x.op === SHR && a.t === 'c' && a.v === 160n) set(argOf(b), 'address');
      if (x.op === LT && b.t === 'c' && b.v === 1n << 160n) set(argOf(a), 'address');
      if (x.op === LT && b.t === 'c' && b.v === 2n) set(argOf(a), 'bool');
      // Vyper's int128 clamps: x < 2^127 and x > -2^127 - 1 (signed), or (x or ~x) >> 127 == 0
      if ((x.op === 0x12 || x.op === 0x13) && ((b.t === 'c' && (b.v === 1n << 127n || b.v === ((1n << 256n) - (1n << 127n) - 1n))) || (a.t === 'c' && (a.v === 1n << 127n || a.v === ((1n << 256n) - (1n << 127n) - 1n)))))
        set(argOf(a.t === 'c' ? b : a), 'int128');
      if (x.op === 0x12 && b.t === 'c' && b.v === 0n) set(argOf(a), 'int128');
      if (x.op === SHR && a.t === 'c' && a.v === 1n) set(argOf(b), 'bool');
      if (x.op === EQ) {
        for (const [p, q] of [
          [a, b],
          [b, a],
        ]) {
          const i = argOf(p);
          if (i < 0) continue;
          if (q.t === 'o' && q.op === ISZERO && q.a[0].t === 'o' && q.a[0].op === ISZERO && argOf(q.a[0].a[0]) === i) set(i, 'bool');
          if (q.t === 'o' && q.op === SIGNEXTEND && q.a[0].t === 'c' && argOf(q.a[1]) === i) set(i, `int${8 * (Number(q.a[0].v) + 1)}`);
        }
      }
    }
    if (x.t === 'cd' && x.a.t === 'o') for (const y of x.a.a) if (argOf(y) >= 0) set(argOf(y), 'bytes');
  };
  const visit = (e: Expr): void => {
    const stack = [e];
    while (stack.length && seen.size < 2_000_000) {
      const x = stack.pop()!;
      if (seen.has(x)) continue;
      seen.add(x);
      check(x);
      for (const k of kids(x)) if (!seen.has(k)) stack.push(k);
    }
  };
  walkStmts(body, (s) => {
    for (const e of stmtExprsAll(s)) visit(e);
  });
  for (const i of wide) if (plus4.has(i)) set(i, 'bytes');
  return types;
}

const U64_MAX = (1n << 64n) - 1n;

