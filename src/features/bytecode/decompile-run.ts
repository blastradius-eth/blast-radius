/**
 * The code view of the bytecode feature: the disassembler (wjmelements/evm's `evm -d` function syntax, by the native
 * tool where it is built and answers, evm-native.ts, else by disasm.ts, its TypeScript port, which also makes the
 * listing) and the decompiler (decompile/index.ts: Dedaub-style pseudo-Solidity), run on stored runtime code.
 *
 * Bytecode is attacker-controlled, and the decompiler's work grows with it (abstract interpretation of every path), so
 * nothing here runs it on the main thread: each run gets its own worker thread (decompile-worker.ts) with a hard time
 * limit and a memory limit, the way src/query/regex.ts runs regexes. The decompiler is handed a deadline earlier than
 * the hard limit, so a large contract comes back cut short (complete: false) with what it has; a run that does not
 * answer by the hard limit is terminated and answered with a header that says so, never with code that looks complete.
 * The limit counts the run itself, from when the worker has loaded its modules (loading has a limit of its own), and
 * a spare worker loads them ahead of need for the server's next run (each worker still runs exactly one job).
 *
 *   decompileCached(codeHash, {lookupNames, timeoutMs})  the decompiled code, cached per (code hash, decompiler
 *                                                         version) in bytecode_decompiled (migration 143), brotli
 *   disasmCode(codeHash, format)                          assembly text ('evm' or 'listing') and which engine made it
 *                                                         (native or port, with why not native); the port's texts
 *                                                         are kept in memory (a listing builds a CFG, which crafted
 *                                                         code can keep busy until its deadline or memory budget),
 *                                                         and its runs stopped at the hard limit or out of memory
 *                                                         are remembered (slowDisasm: by code, decompiler version
 *                                                         and view, for ten minutes, at most 1,000), so a repeat
 *                                                         gets the 503 or the 500 at once, as evm-native.ts
 *                                                         remembers the codes the native tool ran out of time on
 *   disasmText(codeHash, format)                          the same, the text only
 *   codeAtAddress(chainId, address)                       which stored code an address runs (the detail route's rule)
 *
 * Names: the decompiler gets names for the code's function selectors (its dispatcher's, and the PUSH4 constants it
 * calls other contracts with) and for its event topics (PUSH32 constants), from the signature cache (signatures.ts:
 * the built-in dictionary and names looked up before) and a built-in list of common events. Nothing goes to the
 * network unless the caller asks (`lookupNames`, the same opt-in as the detail route's ?lookup=1): then the dispatcher's
 * unknown selectors and the code's unknown topic-like constants are looked up in the public signature database first.
 * Every name is checked against its hash before the decompiler sees it (remote names are attacker-submitted text).
 *
 * Settings: BLAST_DECOMPILE_TIMEOUT_MS (hard time limit per run, default 8000), BLAST_DECOMPILE_MEMORY_MB (the worker's
 * heap, default 512), BLAST_DECOMPILE_CONCURRENCY (the size of each of the two run pools, default 2: that many
 * decompiles at once per process, and as many TypeScript disassemblies; a decompile given more time has one slot more
 * of its own), BLAST_DECOMPILE_CACHE_MB (the cache's size cap, oldest results deleted first, default 256; 0 stores
 * nothing). The native tool has settings and run slots of its own (evm-native.ts: BLAST_EVM_BIN, BLAST_EVM_TIMEOUT_MS,
 * 4 runs at once).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { keccak256, stringToBytes, toEventSelector } from 'viem';
import { httpError } from '../../core/registry.ts';
import { getContract, now, sha256, stmt } from '../../db/db.ts';
import { sourcifyStatus } from '../../sources/sourcify.ts';
import { Pacer, chunk, sleep } from '../../util/async.ts';
import { canonicalJson } from '../../util/json.ts';
import { disassemble, pushSize } from './evm.ts';
import { disasmEvm, type DisasmResult } from './evm-native.ts';
import { selectorHex } from './selectors.ts';
import { acceptName, BUILTIN, lookupRemote, namesFor } from './signatures.ts';
import { codeBytes, ephemeralCode, getAddress, getCode, selectorsOf, type CodeRow } from './store.ts';
import { analyzeBytes } from './analyze.ts';

// The decompiler's result (decompile/index.ts). Types only: the module itself is loaded by the worker, never here.
import type { Decompiled, Fn, StorageVar } from './decompile/index.ts';
export type { Decompiled, Fn, StorageVar };

/** EIP-170: the largest runtime code a contract can have. Larger stored code is refused (413), never disassembled. */
export const MAX_RUNTIME_CODE = 24_576;

/* ------------------------------------------------------------------ settings */

const envInt = (name: string, def: number, min: number, max: number): number => {
  const raw = process.env[name];
  const n = raw === undefined || raw.trim() === '' ? def : Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
};
const DEFAULT_TIMEOUT_MS = 8000;
/** The decompiler's step budget at the default time limit (decompile/index.ts DEFAULT_STEPS). */
const DEFAULT_STEPS = 3_000_000;
/** BLAST_DECOMPILE_TIMEOUT_MS: the hard time limit of one run (1000-120000, default 8000). */
export const decompileTimeoutMs = (): number => envInt('BLAST_DECOMPILE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1000, 120_000);
/** BLAST_DECOMPILE_MEMORY_MB: the worker's old-generation heap (64-4096, default 512). Past it the run is stopped. */
export const decompileMemoryMb = (): number => envInt('BLAST_DECOMPILE_MEMORY_MB', 512, 64, 4096);
/**
 * BLAST_DECOMPILE_CONCURRENCY: the size of each of the two run pools (1-8, default 2): that many decompiler runs at
 * once per process, and as many TypeScript disassembler runs (worker threads, each with BLAST_DECOMPILE_MEMORY_MB),
 * plus the one slot of decompiles given more time (see the pools). wjmelements/evm's runs (child processes) have
 * evm-native.ts's own 4 slots, not these.
 */
export const decompileConcurrency = (): number => envInt('BLAST_DECOMPILE_CONCURRENCY', 2, 1, 8);
/** BLAST_DECOMPILE_CACHE_MB: what the cache may hold, compressed (0-100000, default 256; 0 stores nothing). */
export const decompileCacheMb = (): number => envInt('BLAST_DECOMPILE_CACHE_MB', 256, 0, 100_000);

/**
 * The share of the time limit the decompiler gets for its own deadline: the rest is for it to wrap up (structure and
 * print what it has) and answer. Wrapping up once took up to 13 s past the deadline (Vyper 0.1/0.2 loops printed
 * thousands of branches deep); the decompiler now bounds its nesting and its text, and on 5,920 stored codes it
 * answered at most 0.9 s after its deadline on a loaded machine (0.4 s quiet), so 40% of the limit leaves room.
 */
const SOFT_SHARE = 0.6;
/**
 * A result cut short by the time limit (or the memory limit) is reused for ten minutes: a later run on a quieter
 * machine may get further, and the drawer offers a run with more time (the route's `timeout=30000`,
 * MAX_REQUEST_TIMEOUT_MS) in the meantime.
 */
const PARTIAL_TTL = 600;
/**
 * The one longer time limit a request may ask for (the decompile route's ?timeout=30000, the drawer's "Try again with
 * more time"): one level, not any value, so a request never runs a contract again that a run with as much time
 * answered.
 */
export const MAX_REQUEST_TIMEOUT_MS = 30_000;
/**
 * The time limit counts the run only: loading the decompiler's modules (our own code, 0.3-1 s, longer on a busy
 * machine) is not the contract's doing, so it does not eat the decompiler's budget. It has a limit of its own.
 */
const LOAD_LIMIT_MS = 20_000;
/** The largest answers taken from a worker (a decompiled text of a 24 KB contract is well under 2 MB). */
const MAX_TEXT = 16 * 1024 * 1024;

/* ------------------------------------------------------------------ the modules the worker runs */

const DEFAULT_MODULES = {
  decompile: new URL('./decompile/index.ts', import.meta.url).href,
  disasm: new URL('./disasm.ts', import.meta.url).href,
};
let modules = { ...DEFAULT_MODULES };

/**
 * Tests only: have the worker run another decompiler or disassembler module (a file: URL: a stub that sleeps, one that
 * returns a partial result, one that throws). null restores the real ones. The version changes with it, so a stub's
 * results are never served for the real decompiler.
 */
export function setWorkerModulesForTests(m: { decompile?: string; disasm?: string } | null): void {
  modules = { decompile: m?.decompile ?? DEFAULT_MODULES.decompile, disasm: m?.disasm ?? DEFAULT_MODULES.disasm };
  versionMemo = null;
  dropSpare();
}

/* ------------------------------------------------------------------ version */

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * What a decompiled text depends on besides the code and its names: these files (decompile/ is read recursively), the
 * analysis the decompiler starts from among them (analyze.ts: the language and the dispatcher's selectors, through
 * selectors.ts and metadata.ts).
 */
const VERSION_INPUTS = ['decompile', 'cfg.ts', 'disasm.ts', 'evm.ts', 'analyze.ts', 'selectors.ts', 'metadata.ts', 'decompile-worker.ts', 'decompile-run.ts'];
let versionMemo: string | null = null;

/**
 * The decompiler version results are cached under: a hash of the decompiler's sources (and of this runner and its
 * worker), so any change to them makes every cached result stale without anyone bumping a number.
 */
export function decompilerVersion(): string {
  if (versionMemo) return versionMemo;
  const h = new Set<string>();
  const files: string[] = [];
  const add = (p: string) => {
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) for (const e of fs.readdirSync(p).sort()) add(path.join(p, e));
    else if (/\.(ts|js|mjs)$/.test(p)) files.push(p);
  };
  for (const f of VERSION_INPUTS) add(path.join(HERE, f));
  const parts: string[] = [];
  for (const f of files) {
    if (h.has(f)) continue;
    h.add(f);
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      text = '';
    }
    parts.push(`${path.relative(HERE, f)}\u0000${text}`);
  }
  const overridden = modules.decompile !== DEFAULT_MODULES.decompile || modules.disasm !== DEFAULT_MODULES.disasm;
  versionMemo = `${overridden ? 'test' : 'd1'}-${sha256(`${parts.join('\u0000')}${overridden ? `\u0000${modules.decompile}\u0000${modules.disasm}` : ''}`).slice(0, 12)}`;
  return versionMemo;
}

/* ------------------------------------------------------------------ which code */

/**
 * The stored code an address runs, by the detail route's rule: a settled check (ok, mismatch, nocode) names the code
 * there; otherwise the index's code hash. Nothing is fetched: a 404 says how to get the code analyzed first.
 */
export function codeAtAddress(chainId: number, address: string): { codeHash: string; row: CodeRow } {
  const a = address.toLowerCase();
  const contract = getContract(chainId, a);
  const check = getAddress(chainId, a);
  if (check?.status === 'nocode')
    throw httpError(404, `No code at ${a} any more${check.block ? ` (checked at block ${check.block})` : ''}: it self-destructed after it was indexed.`);
  const hash = check && (check.status === 'ok' || check.status === 'mismatch') ? check.code_hash : (contract?.code_hash ?? null);
  if (!hash) {
    if (!contract) throw httpError(404, `${a} is neither indexed nor analyzed on chain ${chainId}: index it first (POST /api/index), then open its Bytecode section.`);
    throw httpError(404, `The index holds no code for ${a} (no contract code there, or its code fetch failed): the bytecode backfill checks it again.`);
  }
  const row = getCode(hash);
  if (!row || !row.blob)
    throw httpError(404, `The bytecode of ${a} is not analyzed yet: its Bytecode section fetches it (GET /api/bytecode/${chainId}/${a}), or run the bytecode backfill.`);
  return { codeHash: hash, row };
}

/** A stored code and its bytes, or the 404 / 413 a route answers. */
function storedCode(codeHash: string): { row: CodeRow; bytes: Uint8Array } {
  const row = getCode(codeHash);
  if (!row) throw httpError(404, `No analyzed code has the hash ${codeHash.slice(0, 18)}…`);
  if (row.size > MAX_RUNTIME_CODE)
    throw httpError(413, `This code is ${row.size.toLocaleString('en-US')} bytes, over the ${MAX_RUNTIME_CODE.toLocaleString('en-US')}-byte limit of runtime code (EIP-170): it is not disassembled or decompiled.`);
  const bytes = codeBytes(row);
  if (!bytes) throw httpError(404, `The bytes of code ${codeHash.slice(0, 18)}… are not stored (its blob is missing): run the bytecode backfill with --force.`);
  if (bytes.length > MAX_RUNTIME_CODE) throw httpError(413, `This code is ${bytes.length.toLocaleString('en-US')} bytes, over the ${MAX_RUNTIME_CODE.toLocaleString('en-US')}-byte limit of runtime code (EIP-170).`);
  return { row, bytes };
}

/* ------------------------------------------------------------------ names */

/** Names the decompiler gets: function selectors ('0x' + 8 hex) and event topics ('0x' + 64 hex) to signatures. */
export type Names = { functions: Record<string, string>; events: Record<string, string> };

/** Common events, by topic0 (the keccak of the signature). The function names come from signatures.ts. */
const COMMON_EVENTS = [
  // tokens: ERC-20 / ERC-721 (one topic), ERC-1155, ERC-4906, ERC-2309, ERC-4626, WETH
  'Transfer(address,address,uint256)', 'Approval(address,address,uint256)', 'ApprovalForAll(address,address,bool)',
  'TransferSingle(address,address,address,uint256,uint256)', 'TransferBatch(address,address,address,uint256[],uint256[])', 'URI(string,uint256)',
  'MetadataUpdate(uint256)', 'BatchMetadataUpdate(uint256,uint256)', 'ConsecutiveTransfer(uint256,uint256,address,address)',
  'Deposit(address,address,uint256,uint256)', 'Withdraw(address,address,address,uint256,uint256)', 'Deposit(address,uint256)', 'Withdrawal(address,uint256)',
  'Withdraw(address,uint256)', 'EIP712DomainChanged()',
  // ownership, roles, pausing, proxies, initializers
  'OwnershipTransferred(address,address)', 'OwnershipTransferStarted(address,address)', 'RoleGranted(bytes32,address,address)', 'RoleRevoked(bytes32,address,address)',
  'RoleAdminChanged(bytes32,bytes32,bytes32)', 'Paused(address)', 'Unpaused(address)', 'Upgraded(address)', 'AdminChanged(address,address)', 'BeaconUpgraded(address)',
  'Initialized(uint8)', 'Initialized(uint64)', 'CommitOwnership(address)', 'ApplyOwnership(address)',
  // Uniswap V2 / V3
  'Swap(address,uint256,uint256,uint256,uint256,address)', 'Sync(uint112,uint112)', 'Mint(address,uint256,uint256)', 'Burn(address,uint256,uint256,address)',
  'PairCreated(address,address,address,uint256)', 'Swap(address,address,int256,int256,uint160,uint128,int24)', 'Mint(address,address,int24,int24,uint128,uint256,uint256)',
  'Burn(address,int24,int24,uint128,uint256,uint256)', 'Collect(address,address,int24,int24,uint128,uint128)', 'Flash(address,address,uint256,uint256,uint256,uint256)',
  'Initialize(uint160,int24)', 'PoolCreated(address,address,uint24,int24,address)',
  // Curve pools (stableswap, crypto, NG), admin and gauges
  'TokenExchange(address,int128,uint256,int128,uint256)', 'TokenExchangeUnderlying(address,int128,uint256,int128,uint256)',
  'TokenExchange(address,uint256,uint256,uint256,uint256)', 'TokenExchange(address,uint256,uint256,uint256,uint256,uint256,uint256)',
  'AddLiquidity(address,uint256[2],uint256[2],uint256,uint256)', 'AddLiquidity(address,uint256[3],uint256[3],uint256,uint256)',
  'AddLiquidity(address,uint256[4],uint256[4],uint256,uint256)', 'AddLiquidity(address,uint256[2],uint256,uint256)', 'AddLiquidity(address,uint256[3],uint256,uint256)',
  'AddLiquidity(address,uint256[],uint256[],uint256,uint256)', 'RemoveLiquidity(address,uint256[2],uint256[2],uint256)',
  'RemoveLiquidity(address,uint256[3],uint256[3],uint256)', 'RemoveLiquidity(address,uint256[4],uint256[4],uint256)', 'RemoveLiquidity(address,uint256[2],uint256)',
  'RemoveLiquidity(address,uint256[3],uint256)', 'RemoveLiquidity(address,uint256[],uint256[],uint256)', 'RemoveLiquidityOne(address,uint256,uint256)',
  'RemoveLiquidityOne(address,uint256,uint256,uint256)', 'RemoveLiquidityOne(address,int128,uint256,uint256,uint256)',
  'RemoveLiquidityImbalance(address,uint256[2],uint256[2],uint256,uint256)', 'RemoveLiquidityImbalance(address,uint256[3],uint256[3],uint256,uint256)',
  'RemoveLiquidityImbalance(address,uint256[4],uint256[4],uint256,uint256)', 'RemoveLiquidityImbalance(address,uint256[],uint256[],uint256,uint256)',
  'CommitNewAdmin(uint256,address)', 'NewAdmin(address)', 'CommitNewFee(uint256,uint256,uint256)', 'NewFee(uint256,uint256)', 'RampA(uint256,uint256,uint256,uint256)',
  'StopRampA(uint256,uint256)', 'ClaimAdminFee(address,uint256)', 'UpdateLiquidityLimit(address,uint256,uint256,uint256,uint256)',
  // Safe
  'ExecutionSuccess(bytes32,uint256)', 'ExecutionFailure(bytes32,uint256)', 'AddedOwner(address)', 'RemovedOwner(address)', 'ChangedThreshold(uint256)',
  'EnabledModule(address)', 'DisabledModule(address)', 'SafeReceived(address,uint256)', 'SafeSetup(address,address[],uint256,address,address)',
  'ChangedFallbackHandler(address)', 'ChangedGuard(address)', 'ExecutionFromModuleSuccess(address)', 'ExecutionFromModuleFailure(address)',
  // vaults and staking
  'StrategyAdded(address,uint256,uint256,uint256,uint256)', 'UpdateGovernance(address)', 'UpdateManagement(address)', 'EmergencyShutdown(bool)',
  'Staked(address,uint256)', 'Withdrawn(address,uint256)', 'RewardPaid(address,uint256)', 'RewardAdded(uint256)',
];
let commonEvents: Map<string, string> | null = null;
const topicOf = (sig: string): string => keccak256(stringToBytes(sig));
/** topic0 -> signature of the common events (computed on first use). */
export function builtinEvents(): Map<string, string> {
  if (commonEvents) return commonEvents;
  commonEvents = new Map();
  for (const s of COMMON_EVENTS) if (!commonEvents.has(topicOf(s))) commonEvents.set(topicOf(s), s);
  return commonEvents;
}

/** An event signature in canonical form (the shape of a function signature: name(types)). */
const EVENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*\([A-Za-z0-9_$[\](),]*\)$/;
/**
 * A remote event name is kept only when it is a well-formed signature whose keccak is the topic, and canonical: the
 * text as given is what viem's parser reads (a name with text after its parameter list, Transfer(...)Paused(), hashes
 * to a topic the attacker chose by writing the LOG, but parses as another signature).
 */
export function acceptEvent(topic: string, name: unknown): name is string {
  if (typeof name !== 'string' || name.length > 300 || !EVENT_RE.test(name)) return false;
  try {
    const t = topicOf(name);
    return t === topic.toLowerCase() && toEventSelector(name) === t;
  } catch {
    return false;
  }
}

/** Constants in the live code that may be selectors (PUSH3/PUSH4, a PUSH32 with the selector left-aligned) or topics. */
export function codeConstants(bytes: Uint8Array): { selectors: number[]; topics: string[] } {
  const d = disassemble(bytes);
  const sels = new Set<number>();
  const topics = new Set<string>();
  for (let i = 0; i < d.n; i++) {
    if (!d.live[i]) continue;
    const k = pushSize(d.op[i]);
    if (k === 3 || k === 4) {
      const v = d.arg[i];
      if (v >= (k === 3 ? 0x10000 : 0x1000000)) sels.add(v);
    } else if (k === 32) {
      const at = d.pc[i] + 1;
      const word = new Uint8Array(32);
      word.set(bytes.subarray(at, Math.min(bytes.length, at + 32)));
      let tailZero = true;
      for (let j = 4; j < 32; j++) if (word[j] !== 0) tailZero = false;
      if (tailZero) {
        const v = ((word[0] << 24) >>> 0) + (word[1] << 16) + (word[2] << 8) + word[3];
        if (v >= 0x1000000) sels.add(v);
        continue;
      }
      // a keccak hash has (almost) no 0x00 or 0xff bytes; masks, small numbers and shifted constants have many
      let plain = 0;
      for (let j = 0; j < 32; j++) if (word[j] === 0 || word[j] === 0xff) plain++;
      if (plain <= 4) topics.add(`0x${Buffer.from(word).toString('hex')}`);
    }
  }
  return { selectors: [...sels].slice(0, 4096), topics: [...topics].slice(0, 512) };
}

/** Event names cached by earlier remote lookups (names forever, "nothing known" for a day). */
function cachedEvents(topics: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of chunk(topics, 400))
    for (const r of stmt(`SELECT topic, names FROM bytecode_event_signatures WHERE topic IN (${part.map(() => '?').join(',')})`).all(...part) as { topic: string; names: string }[]) {
      try {
        const list = (JSON.parse(r.names) as unknown[]).filter((n): n is string => acceptEvent(r.topic, n));
        if (list.length) out.set(r.topic, list);
      } catch {
        /* a row that does not parse names nothing */
      }
    }
  return out;
}

/**
 * The names the decompiler gets for one code, from the dictionary and the caches only (no network): the dispatcher's
 * selectors and the selector-like constants (calls to other contracts), and the topic-like constants. Each name is
 * checked against its hash again (a cache row is data too).
 */
export function namesForCode(row: Pick<CodeRow, 'id'>, bytes: Uint8Array): Names {
  const consts = codeConstants(bytes);
  const sels = [...new Set([...selectorsOf(row.id), ...consts.selectors])];
  const functions: Record<string, string> = {};
  for (const [sel, n] of namesFor(sels)) {
    const name = n.names.find((x) => acceptName(sel, x));
    if (name) functions[selectorHex(sel)] = name;
  }
  const events: Record<string, string> = {};
  const builtin = builtinEvents();
  const rest: string[] = [];
  for (const t of consts.topics) {
    const b = builtin.get(t);
    if (b) events[t] = b;
    else rest.push(t);
  }
  for (const [t, list] of cachedEvents(rest)) events[t] = list[0];
  return { functions: sortKeys(functions), events: sortKeys(events) };
}
const sortKeys = (o: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** A short hash of the names a run had: a cached result made with other names (a lookup named more) is made again. */
export const namesHash = (names: Names): string => sha256(canonicalJson(names)).slice(0, 16);

/* ------------------------------------------------------------------ remote event names (opt-in) */

const DEFAULT_DB = 'https://api.4byte.sourcify.dev/signature-database/v1/lookup';
/** The signature database signatures.ts asks (BLAST_SIGNATURE_DB, validated the same way). */
const signatureDb = () => {
  const v = process.env.BLAST_SIGNATURE_DB?.trim();
  return v && /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[\w./-]*$/.test(v) ? v : DEFAULT_DB;
};
const sourceLabel = (db: string): string => {
  if (db === DEFAULT_DB) return 'sourcify-4byte';
  try {
    return new URL(db).host.toLowerCase().slice(0, 80);
  } catch {
    return 'signature-db';
  }
};
const EVENT_BATCH = 30;
const EVENT_NEGATIVE_TTL = 86_400;
const eventPacer = new Pacer(2);
/** After a 429 or 5xx nothing more is asked until then (Retry-After, else a minute, doubling while refusals repeat). */
const eventBackoff = { until: 0, ms: 0 };
/** Tests only: forget a backoff. */
export function resetEventBackoff(): void {
  eventBackoff.until = 0;
  eventBackoff.ms = 0;
}

export type LookupCount = { asked: number; named: number; failed: number };
export type NameLookup = { functions: LookupCount; events: LookupCount };

/** Topics a remote lookup could still help with: not common, no cached name, no fresh "nothing known". */
function eventCandidates(topics: string[]): string[] {
  const builtin = builtinEvents();
  const rest = [...new Set(topics)].filter((t) => !builtin.has(t));
  const fresh = new Set<string>();
  for (const part of chunk(rest, 400))
    for (const r of stmt(`SELECT topic, names, fetched_at FROM bytecode_event_signatures WHERE topic IN (${part.map(() => '?').join(',')})`).all(...part) as {
      topic: string;
      names: string;
      fetched_at: number;
    }[])
      if (r.names !== '[]' || now() - r.fetched_at < EVENT_NEGATIVE_TTL) fresh.add(r.topic);
  return rest.filter((t) => !fresh.has(t));
}

/**
 * Look unknown topics up in the signature database (`?event=`), with signatures.ts's manners: the Sourcify client's
 * descriptive User-Agent, no redirects, a deadline, a pause after a 429 or 5xx, names kept only when their keccak is the
 * topic, "nothing known" cached for a day, failures not cached.
 */
async function lookupEvents(topics: string[], opts: { max?: number; skip?: boolean } = {}): Promise<LookupCount> {
  const todo = eventCandidates(topics).slice(0, Math.max(0, opts.max ?? 60));
  if (!todo.length) return { asked: 0, named: 0, failed: 0 };
  if (opts.skip || Date.now() < eventBackoff.until) return { asked: todo.length, named: 0, failed: todo.length };
  const db = signatureDb();
  const label = sourceLabel(db);
  let named = 0;
  let failed = 0;
  const parts = chunk(todo, EVENT_BATCH);
  for (const [i, part] of parts.entries()) {
    if (Date.now() < eventBackoff.until) {
      failed += parts.slice(i).reduce((n, p) => n + p.length, 0);
      break;
    }
    await eventPacer.take();
    let body: any = null;
    try {
      const r = await fetch(`${db}?event=${part.join(',')}&filter=false`, {
        headers: { accept: 'application/json', 'user-agent': sourcifyStatus().userAgent },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      const text = await r.text();
      if (r.status === 429 || r.status >= 500) {
        const ra = Number(r.headers.get('retry-after'));
        eventBackoff.ms = Math.min(15 * 60_000, eventBackoff.ms ? eventBackoff.ms * 2 : 60_000);
        eventBackoff.until = Date.now() + (Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) * 1000 : eventBackoff.ms);
        throw new Error(`HTTP ${r.status}`);
      }
      body = JSON.parse(text);
      if (r.status !== 200 || !body || typeof body !== 'object' || body.ok === false) throw new Error(`HTTP ${r.status}`);
      eventBackoff.ms = 0;
    } catch {
      failed += part.length;
      continue;
    }
    const ev = body?.result?.event && typeof body.result.event === 'object' ? body.result.event : {};
    const t = now();
    for (const topic of part) {
      const list = Array.isArray(ev[topic]) ? ev[topic] : [];
      const names = [...new Set(list.map((x: any) => x?.name).filter((n: unknown): n is string => acceptEvent(topic, n)))].slice(0, 8);
      if (names.length) named++;
      stmt(
        'INSERT INTO bytecode_event_signatures(topic, names, source, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT(topic) DO UPDATE SET names = excluded.names, source = excluded.source, fetched_at = excluded.fetched_at',
      ).run(topic, JSON.stringify(names), label, t);
    }
  }
  return { asked: todo.length, named, failed };
}

/**
 * The opt-in lookup before a run: the dispatcher's unknown selectors (signatures.ts lookupRemote, at most 100) and the
 * code's unknown topic-like constants (at most 60). Events are not asked when the function lookup failed (the host
 * refused or is down: signatures.ts pauses, and so does this).
 */
export async function lookupNames(row: Pick<CodeRow, 'id'>, bytes: Uint8Array): Promise<NameLookup> {
  const sels = selectorsOf(row.id);
  const functions = sels.length ? await lookupRemote(sels, { max: 100 }) : { asked: 0, named: 0, failed: 0 };
  // one host, two pacers: leave a moment between the last function request and the first event request
  if (functions.asked > 0) await sleep(500);
  const events = await lookupEvents(codeConstants(bytes).topics, { max: 60, skip: functions.failed > 0 });
  return { functions, events };
}

/* ------------------------------------------------------------------ workers */

const WORKER_URL = new URL('./decompile-worker.ts', import.meta.url);

/** What the worker is asked to do (decompile-worker.ts). */
export type WorkerJob =
  | { mode: 'decompile'; module: string; code: string; names: Names; budgetMs: number; maxSteps?: number }
  | { mode: 'disasm'; module: string; code: string; format: 'evm' | 'listing'; budgetMs: number };
/**
 * How a worker ended. `ms` is the wall time, `runMs` the run itself (from the worker's 'started', after its modules
 * loaded). `load`: the worker never started the run within LOAD_LIMIT_MS (a busy machine, not the contract).
 */
type Outcome =
  | { ok: true; value: unknown; ms: number; runMs: number; late?: boolean }
  | { ok: false; reason: 'timeout' | 'memory' | 'error' | 'load'; message: string; ms: number; runMs: number };

let live = 0;
/** Worker threads of this module running a job right now (tests check a killed one is gone; a spare is not counted). */
export const liveWorkers = (): number => live;
/** How runs got their worker: started for the run, or the spare (tests, measurements). */
export const workerStats = { fresh: 0, spare: 0 };

const resourceLimits = (mem: number) => ({ maxOldGenerationSizeMb: mem, maxYoungGenerationSizeMb: Math.min(64, Math.max(8, Math.floor(mem / 8))), stackSizeMb: 4 });

/*
 * A spare worker: started ahead of need, it loads the decompiler and the disassembler (0.3-0.6 s, most of a typical
 * run) and waits for one job. It runs that one job like any other worker (and is gone after it), so nothing carries
 * over from one contract to the next. The routes ask for one (the drawer's Bytecode section, whose Code panel is
 * opened next, and every code view request), never the CLI; once asked for, a new one is started after each run. It is
 * unreferenced while it waits (it never keeps a process alive) and goes after two minutes unused.
 */
type Spare = { w: Worker; key: string; ready: boolean; idle: NodeJS.Timeout };
let spare: Spare | null = null;
let wantSpare = false;
const SPARE_IDLE_MS = 120_000;
const spareKey = () => `${modules.decompile}|${modules.disasm}|${decompileMemoryMb()}`;

function dropSpare(): void {
  const s = spare;
  spare = null;
  if (!s) return;
  clearTimeout(s.idle);
  void s.w.terminate();
}

/** Have a spare worker load the modules now, if none is there (see above). Cheap to call on every request. */
export function prewarm(): void {
  wantSpare = true;
  if (spare && spare.key === spareKey()) return;
  dropSpare();
  let w: Worker;
  try {
    w = new Worker(WORKER_URL, { workerData: { mode: 'spare', modules: [modules.decompile, modules.disasm] }, resourceLimits: resourceLimits(decompileMemoryMb()), stdout: true, stderr: true });
  } catch {
    return;
  }
  w.unref();
  w.stdout?.resume();
  w.stderr?.resume();
  const s: Spare = { w, key: spareKey(), ready: false, idle: setTimeout(() => spare === s && dropSpare(), SPARE_IDLE_MS) };
  s.idle.unref();
  spare = s;
  w.on('message', (m: { type?: string }) => {
    if (m?.type === 'ready') s.ready = true;
  });
  w.on('error', () => {
    if (spare === s) spare = null;
  });
  w.on('exit', () => {
    if (spare === s) spare = null;
  });
}

/** The spare, for a run with the same modules and memory limit, or null. */
function takeSpare(): Worker | null {
  const s = spare;
  if (!s || s.key !== spareKey()) return null;
  spare = null;
  clearTimeout(s.idle);
  s.w.removeAllListeners('message');
  s.w.removeAllListeners('error');
  s.w.removeAllListeners('exit');
  s.w.ref();
  return s.w;
}

/** Tests only: is a spare there, and has it loaded its modules? */
export const spareState = (): 'none' | 'loading' | 'ready' => (spare ? (spare.ready ? 'ready' : 'loading') : 'none');
/** Tests only: forget the spare (and stop starting new ones until prewarm() is called again). */
export function dropSpareForTests(): void {
  wantSpare = false;
  dropSpare();
}

/**
 * Run slots, BLAST_DECOMPILE_CONCURRENCY of each: one pool for the decompiler, one for the disassembler, so that two
 * slow decompiles never hold up the evm view (under 25 ms) or a listing. A decompile given more time than the server's
 * limit (MAX_REQUEST_TIMEOUT_MS) has one slot of its own, so runs of up to 30 s never take every decompile slot.
 */
type Pool = { active: number; waiting: (() => void)[]; size: () => number };
const decompilePool: Pool = { active: 0, waiting: [], size: decompileConcurrency };
const disasmPool: Pool = { active: 0, waiting: [], size: decompileConcurrency };
const longPool: Pool = { active: 0, waiting: [], size: () => 1 };
/** Take a run slot, waiting until `deadline` at most. False when none freed up in time. */
function acquire(pool: Pool, deadline: number): Promise<boolean> {
  if (pool.active < pool.size()) {
    pool.active++;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const grant = () => {
      clearTimeout(timer);
      pool.active++;
      resolve(true);
    };
    const timer = setTimeout(
      () => {
        const i = pool.waiting.indexOf(grant);
        if (i >= 0) pool.waiting.splice(i, 1);
        resolve(false);
      },
      Math.max(0, deadline - Date.now()),
    );
    pool.waiting.push(grant);
  });
}
function release(pool: Pool): void {
  pool.active--;
  while (pool.waiting.length && pool.active < pool.size()) pool.waiting.shift()!();
}

/**
 * Run one job in a fresh worker thread: terminated at `timeoutMs` (whatever it is doing; a busy loop and a blocking
 * sleep included), with a heap limit. Resolves once the worker is gone, never rejects. Its console output is dropped
 * (the CLI's stdout carries data); the end of its stderr explains a crash.
 */
function runWorker(job: WorkerJob, timeoutMs: number): Promise<Outcome> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const mem = decompileMemoryMb();
    let outcome: Outcome | null = null;
    let timedOut = false;
    let loadTimedOut = false;
    let startedAt = 0;
    let runTimer: NodeJS.Timeout | null = null;
    let error: (Error & { code?: string }) | null = null;
    let stderr = '';
    let w: Worker;
    const taken = takeSpare();
    if (taken) {
      w = taken;
      w.postMessage({ type: 'job', job });
      workerStats.spare++;
    } else {
      try {
        w = new Worker(WORKER_URL, { workerData: job, resourceLimits: resourceLimits(mem), stdout: true, stderr: true });
      } catch (e) {
        resolve({ ok: false, reason: 'error', message: `could not start the worker: ${String((e as Error)?.message ?? e).slice(0, 200)}`, ms: Date.now() - t0, runMs: 0 });
        return;
      }
      workerStats.fresh++;
      w.stdout?.resume();
    }
    live++;
    w.stderr?.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString('utf8')).slice(-2000);
    });
    // loading (and a spare finishing its loading) has a limit of its own; the time limit starts with the run
    const loadTimer = setTimeout(() => {
      loadTimedOut = true;
      void w.terminate();
    }, Math.max(LOAD_LIMIT_MS, timeoutMs));
    const runMsNow = () => (startedAt ? Date.now() - startedAt : 0);
    w.on('message', (m: { type?: string; result?: unknown; message?: unknown; late?: unknown }) => {
      if (timedOut || loadTimedOut || outcome) return;
      if (m?.type === 'started') {
        if (startedAt) return;
        startedAt = Date.now();
        clearTimeout(loadTimer);
        runTimer = setTimeout(() => {
          timedOut = true;
          void w.terminate();
        }, Math.max(1, timeoutMs));
        return;
      }
      if (m?.type === 'done') outcome = { ok: true, value: m.result, ms: Date.now() - t0, runMs: runMsNow(), late: m.late === true };
      else if (m?.type === 'error') outcome = { ok: false, reason: 'error', message: String(m.message ?? 'failed').slice(0, 500), ms: Date.now() - t0, runMs: runMsNow() };
      else return;
      // the answer is in: do not wait for timers the module may have left behind
      void w.terminate();
    });
    w.on('error', (e: Error & { code?: string }) => {
      error = e;
    });
    w.on('exit', () => {
      live--;
      clearTimeout(loadTimer);
      if (runTimer) clearTimeout(runTimer);
      // the next run finds a spare that has loaded its modules (where one was asked for: the server's routes)
      if (wantSpare) setImmediate(prewarm);
      const ms = Date.now() - t0;
      const runMs = runMsNow();
      if (outcome) return resolve(outcome);
      if (timedOut) return resolve({ ok: false, reason: 'timeout', message: `stopped at the ${(timeoutMs / 1000).toFixed(timeoutMs % 1000 ? 1 : 0)} s time limit`, ms, runMs });
      if (loadTimedOut) return resolve({ ok: false, reason: 'load', message: `the worker did not start within ${Math.round(Math.max(LOAD_LIMIT_MS, timeoutMs) / 1000)} s (the server is busy)`, ms, runMs });
      const err = error as (Error & { code?: string }) | null;
      if (err?.code === 'ERR_WORKER_OUT_OF_MEMORY') return resolve({ ok: false, reason: 'memory', message: `stopped at the ${mem} MB memory limit`, ms, runMs });
      const tail = stderr.trim().split('\n').slice(-1)[0] ?? '';
      // messages people read never carry local paths (an uncaught error in the worker names its files)
      const text = String(err?.message ?? (tail || 'the worker stopped without an answer'))
        .split('\n')[0]
        .replace(/(?:file:\/\/)?\/[^\s'")]+/g, '<path>');
      resolve({ ok: false, reason: 'error', message: text.slice(0, 300), ms, runMs });
    });
  });
}

/* ------------------------------------------------------------------ disassembly */

/**
 * Assembly texts made, by code hash, decompiler version and format (newest last, at most DISASM_CACHE_BYTES of text):
 * a listing builds a CFG, which crafted code can keep busy until its deadline or memory budget, so it is made once. A
 * listing cut short (its CFG stopped at its deadline, step budget or memory budget: it says so in its first line) is
 * kept for PARTIAL_TTL only.
 */
const disasmCache = new Map<string, { text: string; at: number; partial: boolean }>();
let disasmCacheBytes = 0;
const DISASM_CACHE_BYTES = 32 * 1024 * 1024;
/** Disassemblies in flight: two requests for the same view of the same code share one run. */
const disasmInflight = new Map<string, Promise<string>>();
/**
 * Codes whose disassembly was stopped at the hard time limit (by disasmCache's key -> when, and the limit it had): for
 * PARTIAL_TTL a request that gives it no more time gets the 503 at once, without taking a run slot, as evm-native.ts
 * does for the native tool. So such a code costs one run of the limit, not one per request (nothing of it is kept in
 * disasmCache). One that ran out of the worker's memory likewise (memoryMb: the memory limit it had), with its 500,
 * until the server gives a run more memory (more time does not help it). At most SLOW_MAX are kept, the oldest go first.
 */
const slowDisasm = new Map<string, { at: number; timeoutMs: number; memoryMb?: number }>();
const SLOW_MAX = 1000;
/** Tests only: forget the assembly texts kept in memory, and the codes remembered as too slow. */
export function clearDisasmCacheForTests(): void {
  disasmCache.clear();
  disasmCacheBytes = 0;
  slowDisasm.clear();
}
/** The 503 (or the 500, out of memory) for a code remembered in slowDisasm, or null. */
function slowDisasmError(key: string, timeoutMs: number): Error | null {
  const s = slowDisasm.get(key);
  if (!s) return null;
  const left = PARTIAL_TTL * 1000 - (Date.now() - s.at);
  if (left <= 0) {
    slowDisasm.delete(key);
    return null;
  }
  if (s.memoryMb !== undefined) {
    if (decompileMemoryMb() > s.memoryMb) return null;
    return httpError(500, `The disassembler ran out of memory (${s.memoryMb} MB) on this code before, so it is not run on it again for ten minutes.`);
  }
  if (timeoutMs > s.timeoutMs) return null;
  return httpError(503, `The disassembler did not finish within ${Math.round(s.timeoutMs / 1000)} s on this code before, so it is not run on it again for ten minutes.`, {
    'Retry-After': String(Math.ceil(left / 1000)),
  });
}

/**
 * One stored code as assembly. evm: wjmelements/evm's `evm -d` by the native tool (evm-native.ts: a child process in
 * run slots of its own, under its own time limit, BLAST_EVM_TIMEOUT_MS, and output check) where it is built and
 * answers the probe, else by the TypeScript port in a worker (opts.timeoutMs, else BLAST_DECOMPILE_TIMEOUT_MS, a
 * disassembly run slot), with `warning` saying why the native tool was not used ("not built: run npm run evm:build ..."
 * included). What the port's run throws (a 503, a 500) is thrown on, with why the native tool was not used in its
 * message. listing: always the TypeScript disassembler (the tool has no listing), via 'port'.
 */
export async function disasmCode(codeHash: string, format: 'evm' | 'listing', opts: { timeoutMs?: number } = {}): Promise<DisasmResult> {
  const { bytes } = storedCode(codeHash);
  const timeoutMs = clampTimeout(opts.timeoutMs ?? decompileTimeoutMs());
  if (format === 'listing') return { text: await portText(codeHash, bytes, 'listing', timeoutMs), via: 'port' };
  return disasmEvm(hexOf(bytes), () => portText(codeHash, bytes, 'evm', timeoutMs));
}

/** disasmCode's text only. */
export async function disasmText(codeHash: string, format: 'evm' | 'listing', opts: { timeoutMs?: number } = {}): Promise<string> {
  return (await disasmCode(codeHash, format, opts)).text;
}

/**
 * The TypeScript disassembler's text (disasm.ts): from memory, or made in a worker under the time limit and a
 * disassembly run slot; two requests for the same view of the same code share one run.
 */
async function portText(codeHash: string, bytes: Uint8Array, format: 'evm' | 'listing', timeoutMs: number): Promise<string> {
  const key = `${codeHash}|${decompilerVersion()}|${format}`;
  const hit = disasmCache.get(key);
  if (hit && !(hit.partial && Date.now() - hit.at > PARTIAL_TTL * 1000)) {
    disasmCache.delete(key);
    disasmCache.set(key, hit);
    return hit.text;
  }
  let p = disasmInflight.get(key);
  if (!p) {
    const slow = slowDisasmError(key, timeoutMs);
    if (slow) throw slow;
    p = runDisasm(bytes, format, timeoutMs, key)
      .then((text) => {
        keepDisasm(key, text);
        return text;
      })
      .finally(() => disasmInflight.delete(key));
    disasmInflight.set(key, p);
  }
  return p;
}

function keepDisasm(key: string, text: string): void {
  const old = disasmCache.get(key);
  if (old) disasmCacheBytes -= old.text.length;
  disasmCache.delete(key);
  if (text.length > DISASM_CACHE_BYTES / 4) return;
  disasmCache.set(key, { text, at: Date.now(), partial: text.startsWith('; jump targets and unreached code are not shown') });
  disasmCacheBytes += text.length;
  for (const [k, v] of disasmCache) {
    if (disasmCacheBytes <= DISASM_CACHE_BYTES) break;
    disasmCache.delete(k);
    disasmCacheBytes -= v.text.length;
  }
}

async function runDisasm(bytes: Uint8Array, format: 'evm' | 'listing', timeoutMs: number, key: string): Promise<string> {
  if (!(await acquire(disasmPool, Date.now() + timeoutMs))) throw busy(disasmPool);
  try {
    const out = await runWorker({ mode: 'disasm', module: modules.disasm, code: hexOf(bytes), format, budgetMs: Math.floor(timeoutMs * SOFT_SHARE) }, timeoutMs);
    if (out.ok && typeof out.value === 'string' && out.value.length <= MAX_TEXT) return out.value;
    if (!out.ok && (out.reason === 'timeout' || out.reason === 'memory')) {
      slowDisasm.delete(key);
      slowDisasm.set(key, out.reason === 'memory' ? { at: Date.now(), timeoutMs, memoryMb: decompileMemoryMb() } : { at: Date.now(), timeoutMs });
      while (slowDisasm.size > SLOW_MAX) slowDisasm.delete(slowDisasm.keys().next().value as string);
      // a repeat that gives it no more time is refused for PARTIAL_TTL (slowDisasmError): the first 503 says that long
      if (out.reason === 'timeout') throw httpError(503, `The disassembler did not finish within ${Math.round(timeoutMs / 1000)} s.`, { 'Retry-After': String(PARTIAL_TTL) });
    }
    if (!out.ok && out.reason === 'load') throw httpError(503, `The server is busy: ${out.message}.`, { 'Retry-After': '10' });
    throw httpError(500, `The disassembler failed on this code: ${out.ok ? 'it gave no text' : out.message}`);
  } finally {
    release(disasmPool);
  }
}

const hexOf = (b: Uint8Array): string => `0x${Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex')}`;
const clampTimeout = (ms: number): number => (Number.isFinite(ms) ? Math.max(200, Math.min(600_000, Math.floor(ms))) : decompileTimeoutMs());
// (what people read names no server setting: BLAST_DECOMPILE_CONCURRENCY is in the docs and the server's settings; and
// it names the pool that is busy, since a listing turned away says nothing about the decompiler)
const busy = (pool: Pool) => {
  const n = pool.size();
  const what = pool === disasmPool ? 'disassembler' : 'decompiler';
  return httpError(503, `The ${what} is busy (${n} run${n === 1 ? '' : 's'}${pool === longPool ? ' with more time' : ''} at once on this server): try again in a few seconds.`, {
    'Retry-After': '5',
  });
};

/* ------------------------------------------------------------------ decompiling */

/** What decompileCached answers: the decompiler's result and where it came from. */
export type DecompileRun = Decompiled & {
  /** Served from the cache (bytecode_decompiled) instead of a run now. */
  cached: boolean;
  codeHash: string;
  /** The decompiler version it was made with (decompilerVersion). */
  version: string;
  /** The run hit the time limit (its own deadline, or the hard limit: then the text only says so). */
  timedOut: boolean;
  /**
   * Additive: what stopped a run that did not finish: 'time' (timedOut), 'steps' (its step budget, which grows with
   * the time a request gives it) or 'memory' (it ran out of the worker's heap, BLAST_DECOMPILE_MEMORY_MB; more time
   * would not help).
   */
  stoppedBy?: 'time' | 'steps' | 'memory';
  /**
   * Additive: the time limit (ms) of the run that made this result: more than the request's when it came from a run
   * with more time (cached, or in flight). A run cut short that had MAX_REQUEST_TIMEOUT_MS or more gets no more time
   * from a request.
   */
  timeoutMs: number;
  /** The remote lookup made first (lookupNames: true only). */
  lookup?: NameLookup;
};

const isStr = (v: unknown): v is string => typeof v === 'string';
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/**
 * The decompiler's answer, checked and bounded before it is stored or sent: a well-formed Decompiled with its text,
 * lists and strings capped, or null. Fields beyond the interface are kept when they are plain JSON.
 */
export function checkDecompiled(v: unknown): Decompiled | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Record<string, unknown>;
  if (!isStr(d.text) || d.text.length > MAX_TEXT || !Array.isArray(d.functions) || typeof d.complete !== 'boolean') return null;
  const language = d.language === 'solidity' || d.language === 'vyper' ? d.language : 'unknown';
  const functions = (d.functions as unknown[]).slice(0, 5000).filter((f): f is Fn => {
    const x = f as Record<string, unknown>;
    return !!x && typeof x === 'object' && isStr(x.name) && isInt(x.entry) && isInt(x.startLine) && isInt(x.endLine);
  });
  const storage = Array.isArray(d.storage) ? (d.storage as unknown[]).slice(0, 5000).filter((s) => !!s && typeof s === 'object' && isStr((s as { slot?: unknown }).slot)) : [];
  const events = Array.isArray(d.events) ? (d.events as unknown[]).slice(0, 5000).filter((e) => !!e && typeof e === 'object' && isStr((e as { topic0?: unknown }).topic0)) : [];
  const warnings = Array.isArray(d.warnings) ? (d.warnings as unknown[]).filter(isStr).slice(0, 50).map((w) => w.slice(0, 500)) : [];
  const reasons = Array.isArray(d.reasons) ? (d.reasons as unknown[]).filter(isStr).slice(0, 30).map((w) => w.slice(0, 500)) : undefined;
  const st = (d.stats ?? {}) as Record<string, unknown>;
  const stats = { ...(typeof d.stats === 'object' && d.stats ? (d.stats as object) : {}), blocks: isInt(st.blocks) ? st.blocks : 0, ms: typeof st.ms === 'number' && Number.isFinite(st.ms) ? st.ms : 0 };
  return { ...(d as object), language, text: d.text, functions, storage, events, warnings, complete: d.complete, stats, ...(reasons ? { reasons } : {}) } as Decompiled;
}

/**
 * What a run that gave no answer (stopped at the hard limit, out of memory, a crash) is shown as: a header that says
 * so, and the functions the dispatcher exposes as comments. No code: nothing that could be read as decompiled.
 */
function fallbackResult(row: CodeRow, names: Names, why: string, ms: number): Decompiled {
  const language = row.meta_compiler === 'vyper' || row.dispatch.startsWith('vyper') ? 'vyper' : row.meta_compiler === 'solc' || row.dispatch === 'solc' ? 'solidity' : 'unknown';
  const sels = (row.id < 0 ? analyzeBytes(codeBytes(row) ?? new Uint8Array()).selectors : selectorsOf(row.id)).map(selectorHex);
  const lines = [
    '// Decompiled by Blast Radius: NOT COMPLETE.',
    `// The decompiler ${why}, so nothing below is decompiled code.`,
    '// Read the Listing (or "bytecode disasm <address> --format listing") for the exact instructions.',
    '',
    sels.length ? `// The dispatcher exposes ${sels.length} function${sels.length === 1 ? '' : 's'}:` : '// No dispatcher was found.',
    ...sels.map((s) => `//   ${s}  ${names.functions[s] ?? '(unknown)'}`),
  ];
  return {
    language,
    text: `${lines.join('\n')}\n`,
    functions: [],
    storage: [],
    events: [],
    warnings: [`The decompiler ${why}: the text lists the dispatcher's functions only.`],
    complete: false,
    stats: { blocks: 0, ms },
    reasons: [`the decompiler ${why}`],
  };
}

type CacheRow = { names_hash: string; complete: number; timed_out: number; timeout_ms: number; data: Uint8Array; created_at: number };
/** timed_out in the cache: how a run that did not finish was stopped (0: it finished, or no limit stopped it). */
const STOP_TIME = 1;
const STOP_MEMORY = 2;
const STOP_STEPS = 3;
type Stop = 'time' | 'steps' | 'memory';
type Run = Decompiled & { timedOut: boolean; stoppedBy?: Stop; timeoutMs: number };
const STOP_CODE: Record<Stop, number> = { time: STOP_TIME, memory: STOP_MEMORY, steps: STOP_STEPS };
const STOP_OF: Record<number, Stop> = { [STOP_TIME]: 'time', [STOP_MEMORY]: 'memory', [STOP_STEPS]: 'steps' };

/** A cached result that may be served for this request, or null. */
function readCache(codeHash: string, version: string, nh: string, timeoutMs: number): Run | null {
  const r = stmt('SELECT names_hash, complete, timed_out, timeout_ms, data, created_at FROM bytecode_decompiled WHERE code_hash = ? AND version = ?').get(codeHash, version) as CacheRow | undefined;
  if (!r || r.names_hash !== nh) return null;
  // a result cut short by the clock: reused for ten minutes, and only for a request that gives it no more time; one
  // that ran out of memory likewise, and only while the server gives a run no more memory
  if (r.timed_out && now() - r.created_at > PARTIAL_TTL) return null;
  // (the step budget grows with the time limit: a run given more time gets more steps)
  if ((r.timed_out === STOP_TIME || r.timed_out === STOP_STEPS) && r.timeout_ms < timeoutMs) return null;
  try {
    const d = checkDecompiled(JSON.parse(zlib.brotliDecompressSync(r.data).toString('utf8')));
    if (!d) return null;
    const mb = (d as { memoryMb?: unknown }).memoryMb;
    if (r.timed_out === STOP_MEMORY && !(typeof mb === 'number' && decompileMemoryMb() <= mb)) return null;
    const stop = STOP_OF[r.timed_out];
    return { ...d, timedOut: r.timed_out === STOP_TIME, ...(stop ? { stoppedBy: stop } : {}), timeoutMs: r.timeout_ms };
  } catch {
    return null;
  }
}

/** Store a result, then keep the cache under BLAST_DECOMPILE_CACHE_MB (older versions first, then the oldest). */
function writeCache(codeHash: string, version: string, nh: string, d: Decompiled, stop: number, timeoutMs: number, ms: number): void {
  const capMb = decompileCacheMb();
  if (capMb <= 0) return;
  const json = JSON.stringify(d);
  const data = zlib.brotliCompressSync(Buffer.from(json, 'utf8'), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
  stmt(
    `INSERT INTO bytecode_decompiled(code_hash, version, names_hash, complete, timed_out, timeout_ms, ms, size, stored, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code_hash, version) DO UPDATE SET names_hash = excluded.names_hash, complete = excluded.complete, timed_out = excluded.timed_out,
       timeout_ms = excluded.timeout_ms, ms = excluded.ms, size = excluded.size, stored = excluded.stored, data = excluded.data, created_at = excluded.created_at`,
  ).run(codeHash, version, nh, d.complete ? 1 : 0, stop, timeoutMs, Math.round(ms), Buffer.byteLength(json), data.byteLength, data, now());
  // results of other decompiler versions are never served again
  stmt('DELETE FROM bytecode_decompiled WHERE version != ?').run(version);
  const cap = capMb * 1024 * 1024;
  let total = Number((stmt('SELECT COALESCE(SUM(stored), 0) n FROM bytecode_decompiled').get() as { n: number }).n);
  while (total > cap) {
    const old = stmt('SELECT code_hash, version, stored FROM bytecode_decompiled ORDER BY created_at, code_hash LIMIT 50').all() as { code_hash: string; version: string; stored: number }[];
    if (old.length <= 1) break; // never the one just stored
    for (const o of old) {
      if (total <= cap || (o.code_hash === codeHash && o.version === version)) continue;
      stmt('DELETE FROM bytecode_decompiled WHERE code_hash = ? AND version = ?').run(o.code_hash, o.version);
      total -= o.stored;
    }
  }
}

/**
 * Runs in flight, by code, version and names, each with its time limit and whether it has its run slot yet: two
 * requests for the same code share one run, when it has at least the request's time limit. One with more time is
 * shared only once it runs: while it waits for its slot of its own (see the pools), a request it would answer could
 * wait for it longer than for a run of its own, and be answered busy.
 */
type Flight = { timeoutMs: number; started: boolean; p: Promise<Run> };
const inflight = new Map<string, Flight[]>();

async function run(row: CodeRow, bytes: Uint8Array, names: Names, nh: string, version: string, timeoutMs: number, onStart?: () => void, persist = true): Promise<Run> {
  const pool = timeoutMs > decompileTimeoutMs() ? longPool : decompilePool;
  if (!(await acquire(pool, Date.now() + timeoutMs))) throw busy(pool);
  onStart?.();
  let result: Decompiled;
  let stoppedBy: Stop | undefined;
  let cacheable = true;
  let ms = 0;
  try {
    const budgetMs = Math.floor(timeoutMs * SOFT_SHARE);
    // more time than the default buys more steps too (the decompiler's budget is 3 M instructions in 8 s), or a large
    // contract that runs out of steps first would come back the same however long it is given
    const maxSteps = timeoutMs > DEFAULT_TIMEOUT_MS ? Math.round((DEFAULT_STEPS * timeoutMs) / DEFAULT_TIMEOUT_MS) : undefined;
    const out = await runWorker({ mode: 'decompile', module: modules.decompile, code: hexOf(bytes), names, budgetMs, ...(maxSteps ? { maxSteps } : {}) }, timeoutMs);
    ms = out.ms;
    const got = out.ok ? checkDecompiled(out.value) : null;
    if (got) {
      result = got;
      // an incomplete answer that came back after its deadline was cut short by it (the worker tells; its clock decides)
      if (!got.complete && out.ok && out.late === true) stoppedBy = 'time';
      else if (!got.complete && /^step budget of /.test(got.reasons?.[0] ?? '')) stoppedBy = 'steps';
      // the decompiler failed on this code as a whole: shown, never cached (a later version may do better)
      if (got.warnings.some((w) => w.startsWith('internal error'))) cacheable = false;
    } else if (!out.ok && out.reason === 'timeout') {
      stoppedBy = 'time';
      result = fallbackResult(row, names, `did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped`, out.ms);
    } else if (!out.ok && out.reason === 'memory') {
      // more time never helps a run that ran out of memory: it is kept apart from those cut short by the clock
      stoppedBy = 'memory';
      result = { ...fallbackResult(row, names, `ran out of memory (${decompileMemoryMb()} MB) and was stopped`, out.ms), memoryMb: decompileMemoryMb() } as Decompiled;
    } else if (!out.ok && out.reason === 'load') {
      // the machine was too busy to start the run: nothing about this contract, so nothing is cached
      throw httpError(503, `The server is busy: ${out.message}.`, { 'Retry-After': '10' });
    } else {
      // a crash or an answer of the wrong shape: shown, never cached (the next request tries again)
      cacheable = false;
      result = fallbackResult(row, names, `failed (${out.ok ? 'it gave an answer of the wrong shape' : out.message.replace(/[^\x20-\x7e]/g, ' ').slice(0, 160)})`, out.ms);
    }
  } finally {
    release(pool);
  }
  if (cacheable && persist) writeCache(row.code_hash, version, nh, result, stoppedBy ? STOP_CODE[stoppedBy] : 0, timeoutMs, ms);
  return { ...result, timedOut: stoppedBy === 'time', ...(stoppedBy ? { stoppedBy } : {}), timeoutMs };
}

/**
 * The decompiled code of a stored code (by its sha256, the core's contracts.code_hash). From the cache when it holds a
 * result of this decompiler version made with the same names (a result cut short by the clock: for ten minutes, and
 * not for a request with more time than its run had); else from a run in flight with at least this time limit;
 * otherwise a run now, in a worker under the time limit (one with more than the server's limit in the slot of runs with
 * more time). `lookupNames` asks the public signature database about unknown selectors and topics first (opt-in: it
 * learns which ones you look at). Throws httpError 404 (no such code, or its bytes are not stored), 413 (over the EVM's
 * runtime code limit), 503 (every run slot stayed busy).
 */
export async function decompileCached(codeHash: string, opts: { lookupNames?: boolean; timeoutMs?: number } = {}): Promise<DecompileRun> {
  const { row, bytes } = storedCode(codeHash);
  const lookup = opts.lookupNames ? await lookupNames(row, bytes) : undefined;
  const names = namesForCode(row, bytes);
  const nh = namesHash(names);
  const version = decompilerVersion();
  const timeoutMs = clampTimeout(opts.timeoutMs ?? decompileTimeoutMs());
  const extra = { codeHash, version, ...(lookup ? { lookup } : {}) };
  const hit = readCache(codeHash, version, nh, timeoutMs);
  if (hit) return { ...hit, ...extra, cached: true };
  const key = `${codeHash}|${version}|${nh}`;
  const flights = inflight.get(key) ?? [];
  let f = flights.find((x) => x.timeoutMs === timeoutMs) ?? flights.find((x) => x.timeoutMs > timeoutMs && x.started);
  if (!f) {
    const mine = { timeoutMs, started: false } as Flight;
    mine.p = run(row, bytes, names, nh, version, timeoutMs, () => (mine.started = true)).finally(() => {
      const rest = (inflight.get(key) ?? []).filter((x) => x !== mine);
      if (rest.length) inflight.set(key, rest);
      else inflight.delete(key);
    });
    inflight.set(key, [...flights, mine]);
    f = mine;
  }
  return { ...(await f.p), ...extra, cached: false };
}

/** Validate a snapshot's raw runtime without creating an indexed code/address record. */
function runtimeBytes(code: string): Uint8Array {
  if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(code)) throw httpError(400, 'Runtime bytecode must be even-length 0x-prefixed hex.');
  const size = (code.length - 2) / 2;
  if (size > MAX_RUNTIME_CODE) throw httpError(413, `Runtime bytecode exceeds the ${MAX_RUNTIME_CODE}-byte analysis limit.`);
  return Buffer.from(code.slice(2), 'hex');
}

/**
 * Read-only snapshot rendering: the same bounded worker and pools as the indexed decompiler, with dictionary names
 * only. It never writes the code, latest address state or decompiler cache, and never performs a remote name lookup.
 */
export async function decompileRuntime(code: string, opts: { timeoutMs?: number } = {}): Promise<DecompileRun> {
  const bytes = runtimeBytes(code);
  const analysis = analyzeBytes(bytes);
  const codeHash = sha256(bytes);
  const row = ephemeralCode(codeHash, bytes, analysis);
  const consts = codeConstants(bytes);
  const names: Names = { functions: {}, events: {} };
  for (const selector of new Set([...analysis.selectors, ...consts.selectors])) {
    const name = BUILTIN.get(selector)?.find((candidate) => acceptName(selector, candidate));
    if (name) names.functions[selectorHex(selector)] = name;
  }
  const events = builtinEvents();
  for (const topic of consts.topics) {
    const name = events.get(topic);
    if (name) names.events[topic] = name;
  }
  const version = decompilerVersion();
  const timeoutMs = clampTimeout(opts.timeoutMs ?? decompileTimeoutMs());
  const result = await run(row, bytes, names, namesHash(names), version, timeoutMs, undefined, false);
  return { ...result, codeHash, version, cached: false };
}

/** The native/port assembly engines and worker limits, applied to raw snapshot bytes without indexing them. */
export async function disasmRuntime(code: string, format: 'evm' | 'listing' = 'evm', opts: { timeoutMs?: number } = {}): Promise<DisasmResult> {
  const bytes = runtimeBytes(code);
  const codeHash = sha256(bytes);
  const timeoutMs = clampTimeout(opts.timeoutMs ?? decompileTimeoutMs());
  if (format === 'listing') return { text: await portText(codeHash, bytes, 'listing', timeoutMs), via: 'port' };
  return disasmEvm(hexOf(bytes), () => portText(codeHash, bytes, 'evm', timeoutMs));
}

/** Cache counts for stats and the docs' measurements: results per version, their size, and how many are partial. */
export function decompileCacheStats(): { results: number; partial: number; timedOut: number; bytes: number; stored: number; version: string } {
  const r = stmt(
    'SELECT COUNT(*) n, COALESCE(SUM(complete = 0), 0) partial, COALESCE(SUM(timed_out = 1), 0) timed, COALESCE(SUM(size), 0) bytes, COALESCE(SUM(stored), 0) stored FROM bytecode_decompiled WHERE version = ?',
  ).get(decompilerVersion()) as { n: number; partial: number; timed: number; bytes: number; stored: number };
  return { results: r.n, partial: Number(r.partial), timedOut: Number(r.timed), bytes: Number(r.bytes), stored: Number(r.stored), version: decompilerVersion() };
}
