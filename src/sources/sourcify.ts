import fs from 'node:fs';
import path from 'node:path';
import { ROOT, errText, redact } from '../config.ts';
import { chainIds, chainLabel, getChain, isChainId } from '../chains.ts';
import { getBlob, isDbOpen, kvGet, kvSet, now, putBlob, stmt, tx } from '../db/db.ts';
import { log } from '../util/log.ts';

/**
 * Sourcify v2 client (https://docs.sourcify.dev/docs/api/): keyless verified sources, compiler data, deployments and
 * listings for every chain in the registry (chains.ts `sourcify`). v1 is deprecated and never called.
 *
 * Sourcify's fair-use rules for API clients, enforced here rather than left to callers:
 *  - The API serves single contracts; it is not for bulk downloads. Only the fields a caller asks for are requested
 *    (never fields=all, stdJsonInput or stdJsonOutput: SOURCIFY_FIELDS is the whole list). For many contracts or the
 *    full dataset use Sourcify's Parquet export (~140 GB, daily) or BigQuery: docs/ARCHITECTURE.md, "Sourcify".
 *  - Every answer is stored (table sourcify_contracts, migration 015) and the same contract is never fetched again:
 *    a verified answer is permanent (a later call that needs more fields fetches only those), a 404 is re-checked only
 *    after BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS (default 7). Source files are stored once, in the core's blobs.
 *  - A descriptive User-Agent: BLAST_SOURCIFY_USER_AGENT, or blast-radius/<version> (+BLAST_SOURCIFY_CONTACT).
 *  - One pacer for the process (BLAST_SOURCIFY_RPS, default 2/s, at most 5), interactive callers first. On 429, 5xx or
 *    a network error: every caller stops and waits (Retry-After, else a backoff that doubles with each failure in a
 *    row), and the call is retried up to 3 times with exponential backoff and jitter. Repeated failures open a
 *    breaker that stops every call for a cooldown (with the reason in sourcifyStatus()).
 *  - Daily budgets, counted in the database so every process shares them: /v2/contract lookups
 *    (BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY, default 2000), split between background work and an allowance kept for
 *    interactive lookups (BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY, default 10%), and listing pages
 *    (BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY, default 400; backfill walks a quarter of them at most), so repeated
 *    discovery runs cannot crawl a whole listing. A request that never reached Sourcify is not counted.
 *  - Redirects are never followed: an answer is Sourcify's own, from the configured base URL.
 *  - /v2/verify/etherscan is never called; the similarity verification (a write to Sourcify's public database) is
 *    called only by an explicit admin action, never retried.
 * BLAST_SOURCIFY=off turns every call off. Messages are user-facing and carry no secrets.
 */

/* ------------------------------------------------------------------ the interface (core <-> features) */

export type SourcifyMatch = 'exact_match' | 'match' | null;
export type SourcifyField = 'sources' | 'abi' | 'compilation' | 'deployment' | 'proxyResolution' | 'signatures';
export type SourcifyCompilation = { language: string; compiler: string; compilerVersion: string; name: string; fullyQualifiedName: string; compilerSettings?: unknown };
export type SourcifyDeployment = { transactionHash: string | null; blockNumber: number | null; transactionIndex: number | null; deployer: string | null };
/** Sourcify's proxy resolution. Absent from an answer when Sourcify could not tell (its resolver failed): unknown, not "not a proxy". */
export type SourcifyProxy = { isProxy: boolean; proxyType: string | null; implementations: { address: string; name?: string }[] };
/** address lower-case; chainId a number (Sourcify sends strings). */
export type SourcifyMinimal = {
  chainId: number;
  address: string;
  match: SourcifyMatch;
  creationMatch: SourcifyMatch;
  runtimeMatch: SourcifyMatch;
  verifiedAt: string | null;
  matchId: string | null;
};
export type SourcifyContract = SourcifyMinimal & {
  compilation?: SourcifyCompilation;
  sources?: Record<string, { content: string }>;
  abi?: unknown[];
  deployment?: SourcifyDeployment;
  proxyResolution?: SourcifyProxy;
  signatures?: unknown;
};
export type SourcifyErrorKind = 'disabled' | 'unsupported' | 'bad_request' | 'rate' | 'unavailable' | 'network' | 'too_large' | 'cap' | 'http';
export type SourcifyPriority = 'interactive' | 'background';
export type SourcifyOpts = { signal?: AbortSignal; priority?: SourcifyPriority; refresh?: boolean };
export type SourcifyCached = SourcifyMinimal & { fetchedAt: number; fields: string[]; deployment?: SourcifyDeployment; compilation?: SourcifyCompilation };
/** What a listing page is read for: newest discovery, or a backfill walk (which may use a quarter of the day's pages). */
export type SourcifyListPurpose = 'newest' | 'backfill';

export class SourcifyError extends Error {
  kind: SourcifyErrorKind;
  /**
   * Sourcify's HTTP status when it answered (3xx, 400, 404, 409, 429, 5xx, or 200 for an answer over the size cap);
   * null when nothing reached Sourcify: turned off, an unsupported chain or bad input, a daily budget, an open breaker,
   * a network error or a timeout.
   */
  status: number | null;
  /** How long to wait before calling again (Retry-After, the breaker's cooldown, the cap's reset), when known. */
  retryAfterMs: number | null;
  /** Sourcify's customCode when it sent one (already_verified, similarity_recently_failed, bytecode_too_short_for_similarity, ...). */
  code: string | null;
  /** Retry-After for the HTTP server (src/server/server.ts) when retryAfterMs is set. */
  headers: Record<string, string> | undefined;
  constructor(kind: SourcifyErrorKind, message: string, status: number | null = null, retryAfterMs: number | null = null, code: string | null = null) {
    super(redact(message));
    this.name = 'SourcifyError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.code = code && /^[a-z][a-z0-9_]{1,63}$/.test(code) ? code : null;
    this.headers = retryAfterMs !== null && retryAfterMs > 0 ? { 'retry-after': String(Math.min(999_999, Math.ceil(retryAfterMs / 1000))) } : undefined;
  }
}

/* ------------------------------------------------------------------ settings */

export const SOURCIFY_DEFAULT_URL = 'https://sourcify.dev/server';
/** Every field this client ever requests. Nothing else (fields=all, stdJsonInput, stdJsonOutput, metadata, ...). */
export const SOURCIFY_FIELDS: readonly SourcifyField[] = Object.freeze(['sources', 'abi', 'compilation', 'deployment', 'proxyResolution', 'signatures'] as SourcifyField[]);
/** Where to go for many contracts instead of this API (refusals of the listing budget point there). */
export const SOURCIFY_BULK_URL = 'https://docs.sourcify.dev/docs/repository/download-dataset/';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;
/** The share of the day's lookup cap kept for interactive lookups when BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY is unset. */
const INTERACTIVE_SHARE = 0.1;
/** The share of the day's listing pages backfill walks may use (newest discovery may use all of them). */
const BACKFILL_SHARE = 0.25;

/** Timing knobs. Production never changes them; tests lower the waits. */
export const sourcifyTuning = {
  /** The highest BLAST_SOURCIFY_RPS accepted (Sourcify's fair use: a few requests a second at most). */
  maxRps: 5,
  /** Retries after the first attempt, for 429, 5xx and network errors only. */
  retries: 3,
  backoffBaseMs: 1_000,
  backoffMaxMs: 30_000,
  /** A Retry-After longer than this is not waited out inside a call: the call fails (kind 'rate') and the breaker stays open until then. */
  maxInlineWaitMs: 30_000,
  /** 429/5xx/network failures in a row that open the breaker. */
  breakerThreshold: 5,
  /** First breaker cooldown; it doubles each time it opens again without a success in between, up to breakerMaxMs. */
  breakerBaseMs: 60_000,
  breakerMaxMs: 15 * 60_000,
  /** How long sourcifyAllChains answers are reused. */
  allChainsTtlMs: DAY_MS,
  /**
   * How long an answer over BLAST_SOURCIFY_MAX_BYTES keeps those fields from being asked for again, and how long a
   * field Sourcify answered with nothing usable (missing, null, its proxy-resolution error) counts as held.
   */
  errorTtlMs: DAY_MS,
};

type Settings = {
  enabled: boolean;
  /** Why the client is off ("BLAST_SOURCIFY=off", a bad BLAST_SOURCIFY_URL), or null. */
  problem: string | null;
  baseUrl: string;
  rps: number;
  maxBytes: number;
  /** /v2/contract requests per UTC day for the install. */
  cap: number;
  /** The part of the cap kept for interactive lookups; background work gets the rest (backgroundCap). */
  interactiveCap: number;
  backgroundCap: number;
  /** Listing pages per UTC day; backfill walks may use listBackfillCap of them. */
  listCap: number;
  listBackfillCap: number;
  notFoundTtlSec: number;
  timeoutMs: number;
  userAgent: string;
  contactSet: boolean;
};

const numEnv = (name: string, def: number, min: number, max: number): number => {
  const raw = (process.env[name] ?? '').trim();
  const v = Number(raw);
  return raw && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
};
/** Printable ASCII only, one line, at most n characters (header values and messages). */
const clean = (s: string, n: number) =>
  s
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

let pkgVersion: string | null = null;
function version(): string {
  if (pkgVersion === null) {
    try {
      pkgVersion = String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? '');
    } catch {
      pkgVersion = '';
    }
    if (!/^[0-9A-Za-z.+-]{1,32}$/.test(pkgVersion)) pkgVersion = '0.0.0';
  }
  return pkgVersion;
}

function baseUrl(): { url: string; problem: string | null } {
  const raw = (process.env.BLAST_SOURCIFY_URL ?? '').trim() || SOURCIFY_DEFAULT_URL;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { url: '', problem: 'BLAST_SOURCIFY_URL is not a URL' };
  }
  if (u.username || u.password) return { url: '', problem: 'BLAST_SOURCIFY_URL must not carry credentials' };
  if (u.search || u.hash) return { url: '', problem: 'BLAST_SOURCIFY_URL must not have a query or fragment' };
  const h = u.hostname.toLowerCase();
  const local = h === 'localhost' || h.endsWith('.localhost') || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h === '[::1]';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) return { url: '', problem: 'BLAST_SOURCIFY_URL must be https (http only for localhost)' };
  return { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, problem: null };
}

/** sourcifyStatus().problem when Sourcify was turned off on purpose (any other problem is a bad BLAST_SOURCIFY_URL). */
const OFF_PROBLEM = 'Sourcify is turned off (BLAST_SOURCIFY=off)';

function settings(): Settings {
  const off = /^(off|0|false|no|disabled?)$/i.test((process.env.BLAST_SOURCIFY ?? '').trim());
  const b = baseUrl();
  const contact = clean(process.env.BLAST_SOURCIFY_CONTACT ?? '', 200);
  const override = clean(process.env.BLAST_SOURCIFY_USER_AGENT ?? '', 256);
  const userAgent = override || `blast-radius/${version()}${contact ? ` (+${contact})` : ''}`;
  const cap = Math.floor(numEnv('BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY', 2000, 0, 1_000_000));
  const interactiveCap = Math.min(cap, Math.floor(numEnv('BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY', Math.ceil(cap * INTERACTIVE_SHARE), 0, 1_000_000)));
  const listCap = Math.floor(numEnv('BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY', 400, 0, 100_000));
  return {
    enabled: !off && !b.problem,
    problem: off ? OFF_PROBLEM : b.problem,
    baseUrl: b.url,
    rps: numEnv('BLAST_SOURCIFY_RPS', Math.min(2, sourcifyTuning.maxRps), 0.1, sourcifyTuning.maxRps),
    maxBytes: Math.floor(numEnv('BLAST_SOURCIFY_MAX_BYTES', 20 * 1024 * 1024, 1024, 512 * 1024 * 1024)),
    cap,
    interactiveCap,
    backgroundCap: cap - interactiveCap,
    listCap,
    listBackfillCap: Math.floor(listCap * BACKFILL_SHARE),
    notFoundTtlSec: Math.round(numEnv('BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS', 7, 1, 365) * 86_400),
    timeoutMs: Math.floor(numEnv('BLAST_SOURCIFY_TIMEOUT_MS', 30_000, 50, 300_000)),
    userAgent,
    // An explicit User-Agent is sent as it is; it counts as naming a contact when it looks like one.
    contactSet: override ? /\(\+|@|https?:\/\//.test(override) : !!contact,
  };
}

/** False when BLAST_SOURCIFY=off or BLAST_SOURCIFY_URL is unusable: every call then fails with kind 'disabled'. */
export function sourcifyEnabled(): boolean {
  return settings().enabled;
}

/** The chain is in the registry and Sourcify serves it (chains.ts `sourcify`). */
export function sourcifySupports(chainId: number): boolean {
  return isChainId(chainId) && getChain(chainId).sourcify === true;
}

/** Sourcify's repository page for a contract. */
export function sourcifyRepoUrl(chainId: number, address: string): string {
  return `https://repo.sourcify.dev/${Number(chainId)}/${String(address).toLowerCase()}`;
}

/* ------------------------------------------------------------------ process state */

type Breaker = { failures: number; opens: number; until: number; reason: string | null; kind: 'rate' | 'unavailable' };
const breaker: Breaker = { failures: 0, opens: 0, until: 0, reason: null, kind: 'unavailable' };
let lastError: string | null = null;
const locks = new Map<string, Promise<void>>();

/** Callers waiting for their turn at the pacer, per priority (interactive ones go first). */
type Waiter = { go: () => void };
const waiting: Record<SourcifyPriority, Waiter[]> = { interactive: [], background: [] };
/**
 * When the pacer last let a request go, the gap it keeps between two, and the time before which nobody goes, all on
 * the monotonic clock (performance.now(), ms): a wall clock set back must not stall every call.
 */
let lastRelease = Number.NEGATIVE_INFINITY;
let gapMs = 500;
let holdUntil = Number.NEGATIVE_INFINITY;
let pumpTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * The back-off every process on the database keeps (kv 'sourcify:pause', wall-clock epoch ms): the hold after a 429, a
 * 5xx or a network failure (holdUntil) and an open breaker (breakerUntil, its reason and kind). Sourcify asks clients
 * to back off, not processes: a server and a CLI fetch on one database hold back together. Read once per call
 * (adoptShared), written only on a failure.
 */
const PAUSE_KV = 'sourcify:pause';
type Pause = { holdUntil?: number; breakerUntil?: number; reason?: string; kind?: 'rate' | 'unavailable' };

function readPause(): Pause | null {
  if (!isDbOpen()) return null;
  try {
    const v = kvGet<Pause>(PAUSE_KV);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function sharePause(p: Pause): void {
  if (!isDbOpen()) return;
  try {
    const cur = readPause() ?? {};
    const next: Pause = { ...cur };
    if (typeof p.holdUntil === 'number' && p.holdUntil > (cur.holdUntil ?? 0)) next.holdUntil = p.holdUntil;
    if (typeof p.breakerUntil === 'number' && p.breakerUntil > (cur.breakerUntil ?? 0)) Object.assign(next, { breakerUntil: p.breakerUntil, reason: p.reason, kind: p.kind });
    kvSet(PAUSE_KV, next);
  } catch {
    /* a read-only or busy database: this process still backs off */
  }
}

/**
 * Take on another process's back-off: its hold (on this process's monotonic clock) and its open breaker. Returns
 * whether it holds this process back beyond what it already knew.
 */
function adoptShared(): boolean {
  const p = readPause();
  if (!p) return false;
  const t = Date.now();
  let held = false;
  if (typeof p.holdUntil === 'number' && p.holdUntil > t) {
    const until = performance.now() + Math.min(p.holdUntil - t, sourcifyTuning.maxInlineWaitMs);
    if (until > holdUntil + 1) {
      holdUntil = until;
      held = true;
    }
  }
  if (typeof p.breakerUntil === 'number' && p.breakerUntil > t && p.breakerUntil > breaker.until) {
    breaker.until = Math.min(p.breakerUntil, t + sourcifyTuning.breakerMaxMs + DAY_MS);
    breaker.reason = clean(String(p.reason ?? 'Sourcify calls are paused (another process on this database was told to back off)'), 300);
    breaker.kind = p.kind === 'rate' ? 'rate' : 'unavailable';
  }
  return held;
}

/** Forget the in-memory state (breaker, pacer, last error) and the shared back-off. For tests. */
export function resetSourcifyState(): void {
  Object.assign(breaker, { failures: 0, opens: 0, until: 0, reason: null, kind: 'unavailable' });
  lastRelease = Number.NEGATIVE_INFINITY;
  holdUntil = Number.NEGATIVE_INFINITY;
  lastError = null;
  if (isDbOpen())
    try {
      stmt('DELETE FROM kv WHERE k = ?').run(PAUSE_KV);
    } catch {
      /* nothing shared */
    }
  if (pumpTimer) clearTimeout(pumpTimer);
  pumpTimer = null;
  pump();
}

const secs = (ms: number) => `${Math.max(1, Math.ceil(ms / 1000))} s`;
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Resolve when p settles, or reject with the signal's reason when it aborts first. */
function waitOrAbort(p: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p.then(() => undefined);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
}

/**
 * One call at a time per key (a contract): a second caller waits for the first, then reads what it stored, so two
 * callers asking for the same contract at once never send two requests. The key stays taken until every caller
 * queued on it has finished: a waiting caller that gives up (its signal aborts) does not free it for a third one while
 * the first one's request still runs.
 */
async function exclusive<T>(key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key);
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = (prev ?? Promise.resolve()).then(() => mine);
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  try {
    if (prev) await waitOrAbort(prev, signal);
    return await fn();
  } finally {
    release();
  }
}

/* ------------------------------------------------------------------ daily budgets (shared through the database) */

/**
 * Today's counts (UTC). lookups is every /v2/contract request; background and interactive split it by priority. A day
 * counted before that split is read as all background. listBackfill is the part of listPages backfill walks read.
 */
type Day = { lookups: number; background: number; interactive: number; listPages: number; listBackfill: number; verifications: number };
type Counter = keyof Day;
type Limit = { counter: Counter; max: number; message: string };
const dayKey = (t = Date.now()) => `sourcify:day:${new Date(t).toISOString().slice(0, 10)}`;
const msToUtcMidnight = () => {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - d.getTime();
};
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
function dayOf(x: Partial<Day> | null | undefined): Day {
  const lookups = count(x?.lookups);
  const split = !!x && (typeof x.background === 'number' || typeof x.interactive === 'number');
  return {
    lookups,
    background: split ? count(x!.background) : lookups,
    interactive: split ? count(x!.interactive) : 0,
    listPages: count(x?.listPages),
    listBackfill: count(x?.listBackfill),
    verifications: count(x?.verifications),
  };
}
const readDay = (): Day => dayOf(kvGet<Partial<Day>>(dayKey()));

/** The first limit today's counts already reach, or null. */
const reached = (d: Day, limits: Limit[]): Limit | null => limits.find((l) => d[l.counter] >= l.max) ?? null;

/**
 * Count one request for today (UTC) on each counter, refusing it (kind 'cap') when a limit is reached. Atomic across
 * processes. Returns the day's key, for a refund.
 */
function bump(counters: Counter[], limits: Limit[]): string {
  return tx(() => {
    const k = dayKey();
    const existing = kvGet<Partial<Day>>(k);
    const d = dayOf(existing);
    const hit = reached(d, limits);
    if (hit) throw new SourcifyError('cap', hit.message, null, msToUtcMidnight());
    for (const c of counters) d[c]++;
    kvSet(k, d);
    if (!existing) stmt("DELETE FROM kv WHERE k >= 'sourcify:day:' AND k < ?").run(dayKey(Date.now() - 14 * DAY_MS));
    return k;
  });
}

/** Take back what bump() counted for a request that never reached Sourcify (the connection failed). */
function refund(k: string, counters: Counter[]): void {
  tx(() => {
    const existing = kvGet<Partial<Day>>(k);
    if (!existing) return;
    const d = dayOf(existing);
    for (const c of counters) d[c] = Math.max(0, d[c] - 1);
    kvSet(k, d);
  });
}

const RESETS = 'it resets at 00:00 UTC';

function lookupLimits(priority: SourcifyPriority, s: Settings): Limit[] {
  // The local budget of this install, not a limit Sourcify set: the messages say so.
  const total: Limit = { counter: 'lookups', max: s.cap, message: `This install's daily budget of Sourcify lookups is used up (${s.cap} today, UTC; BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY); ${RESETS}` };
  return priority === 'interactive'
    ? [
        {
          counter: 'interactive',
          max: s.interactiveCap,
          message: `This install's daily allowance of interactive Sourcify lookups is used up (${s.interactiveCap} today, UTC; BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY); ${RESETS}`,
        },
        total,
      ]
    : [
        {
          counter: 'background',
          max: s.backgroundCap,
          message: `This install's daily budget of Sourcify lookups for background work is used up (${s.backgroundCap} of ${s.cap} today, UTC; ${s.interactiveCap} are kept for interactive lookups); ${RESETS}`,
        },
        total,
      ];
}

function listLimits(purpose: SourcifyListPurpose, s: Settings): Limit[] {
  const bulk = `Sourcify's API is not for bulk downloads: for many contracts use its Parquet export or BigQuery dataset (${SOURCIFY_BULK_URL})`;
  const all: Limit = { counter: 'listPages', max: s.listCap, message: `This install's daily budget of Sourcify listing pages is used up (${s.listCap} today, UTC; BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY); ${RESETS}. ${bulk}` };
  return purpose === 'backfill'
    ? [
        {
          counter: 'listBackfill',
          max: s.listBackfillCap,
          message: `This install's daily budget of Sourcify listing pages for backfill is used up (${s.listBackfillCap} of ${s.listCap} today, UTC; newest discovery may use the rest); ${RESETS}. ${bulk}`,
        },
        all,
      ]
    : [all];
}

/**
 * Why a lookup of this priority would be refused right now without a request (turned off, breaker open, the day's
 * budget used up), or null when it may go ahead. Cheap: for loops that should stop instead of failing contract by contract.
 */
export function sourcifyBlocked(priority: SourcifyPriority = 'background'): string | null {
  const s = settings();
  if (!s.enabled) return s.problem;
  adoptShared();
  if (breaker.until > Date.now()) return breaker.reason;
  return reached(readDay(), lookupLimits(priority, s))?.message ?? null;
}

/** The same for a listing page (discovery): turned off, breaker open, or the day's listing budget used up. */
export function sourcifyListBlocked(purpose: SourcifyListPurpose = 'newest'): string | null {
  const s = settings();
  if (!s.enabled) return s.problem;
  adoptShared();
  if (breaker.until > Date.now()) return breaker.reason;
  return reached(readDay(), listLimits(purpose, s))?.message ?? null;
}

/* ------------------------------------------------------------------ HTTP: one shared pacer, retries, breaker */

type Answer = { status: number; body: any; headers: Headers };
type CallOpts = {
  signal?: AbortSignal;
  body?: unknown;
  /** What the call is about, for messages ("Base (8453) 0xabc..."). */
  what: string;
  /** The pacer queue the call waits in (default: the lookup's priority, else background). */
  priority?: SourcifyPriority;
  /** A /v2/contract lookup: counted against the day's budget of this priority. */
  lookup?: SourcifyPriority;
  /** A listing page: counted against the day's listing budget. */
  list?: SourcifyListPurpose;
  verify?: boolean;
  retries?: number;
};

function gate(): Settings {
  const s = settings();
  if (!s.enabled) throw new SourcifyError('disabled', s.problem ?? 'Sourcify is turned off');
  adoptShared();
  const wait = breaker.until - Date.now();
  if (wait > 0) throw new SourcifyError(breaker.kind, breaker.reason ?? 'Sourcify calls are paused', null, wait);
  return s;
}

/**
 * The pacer: one queue for the process (BLAST_SOURCIFY_RPS), interactive callers ahead of background ones. A caller's
 * turn is given when the pacer lets it go, not reserved when it starts waiting, so a caller that gives up (its signal
 * aborts) leaves the queue and frees its turn. Nobody goes before holdUntil: a Retry-After, or the backoff after a
 * 429, a 5xx or a network failure, holds back every caller, also those already waiting.
 */
function pump(): void {
  if (pumpTimer) return;
  for (;;) {
    const q = waiting.interactive.length ? waiting.interactive : waiting.background;
    if (!q.length) return;
    const t = performance.now();
    const due = Math.max(lastRelease + gapMs, holdUntil);
    if (due > t) {
      pumpTimer = setTimeout(
        () => {
          pumpTimer = null;
          pump();
        },
        Math.ceil(due - t),
      );
      return;
    }
    lastRelease = t;
    q.shift()!.go();
  }
}

function pace(rps: number, priority: SourcifyPriority, signal?: AbortSignal): Promise<void> {
  gapMs = 1000 / rps;
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const q = waiting[priority];
    const w: Waiter = {
      go: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    function onAbort() {
      const i = q.indexOf(w);
      if (i >= 0) q.splice(i, 1);
      if (!waiting.interactive.length && !waiting.background.length && pumpTimer) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      reject(signal!.reason);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    q.push(w);
    pump();
  });
}

/**
 * Hold every caller back for `ms`: no request leaves before then (at most maxInlineWaitMs; a longer wait opens the
 * breaker). Shared with every process on the database (PAUSE_KV).
 */
function holdAll(ms: number): void {
  const wait = Math.max(0, Math.min(ms, sourcifyTuning.maxInlineWaitMs));
  const until = performance.now() + wait;
  if (until > holdUntil) holdUntil = until;
  sharePause({ holdUntil: Date.now() + wait });
}

function retryAfterMs(h: Headers): number | null {
  const v = (h.get('retry-after') ?? '').trim();
  if (!v) return null;
  if (/^\d{1,9}$/.test(v)) return Math.min(Number(v), 86_400) * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.min(t - Date.now(), DAY_MS)) : null;
}

const backoff = (attempt: number, ra: number | null) =>
  Math.min(sourcifyTuning.backoffMaxMs, Math.max(ra ?? 0, sourcifyTuning.backoffBaseMs * 2 ** attempt + Math.random() * (sourcifyTuning.backoffBaseMs / 2)));

/** Sourcify's error body ({customCode, message}) as one clean line. */
function upstreamText(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const b = body as { customCode?: unknown; message?: unknown };
  return clean([b.customCode, b.message].filter((x) => typeof x === 'string' && x).join(': '), 300);
}
const customCode = (body: unknown): string => (body && typeof body === 'object' && typeof (body as { customCode?: unknown }).customCode === 'string' ? (body as { customCode: string }).customCode : '');

function causeText(e: unknown): string {
  const c = (e as { cause?: { code?: unknown; message?: unknown } })?.cause;
  const code = c && typeof c.code === 'string' ? c.code : null;
  return clean(redact(code ?? (c && typeof c.message === 'string' ? c.message : errText(e))), 120);
}

/**
 * A 429, 5xx or network failure: every caller waits (Retry-After when Sourcify sent one, else a backoff that doubles
 * with each failure in a row), and enough failures in a row open the breaker. `generic` names no contract: the
 * breaker's reason is what every refused call says, whatever it was about.
 */
function failed(kind: 'rate' | 'unavailable', generic: string, specific: string, ra: number | null): void {
  lastError = `${iso(Date.now())} ${specific}`;
  breaker.failures++;
  holdAll(ra ?? backoff(Math.max(0, breaker.failures - 1), null));
  const long = ra !== null && ra > sourcifyTuning.maxInlineWaitMs;
  if (breaker.failures < sourcifyTuning.breakerThreshold && !long) return;
  const cool = Math.max(ra ?? 0, Math.min(sourcifyTuning.breakerMaxMs, sourcifyTuning.breakerBaseMs * 2 ** Math.min(breaker.opens, 10)));
  const why = long ? `${generic} with Retry-After ${secs(ra!)}` : `${generic} (${breaker.failures} failures in a row)`;
  breaker.opens++;
  breaker.failures = 0;
  breaker.until = Date.now() + cool;
  breaker.kind = kind;
  breaker.reason = `${why}: Sourcify calls are paused for ${secs(cool)}, until ${iso(breaker.until)}`;
  sharePause({ breakerUntil: breaker.until, reason: breaker.reason, kind });
  log.warn(`sourcify: ${breaker.reason}`);
}

function succeeded(): void {
  breaker.failures = 0;
  breaker.opens = 0;
}

/** The caller's abort reason, or our own timeout error; null for any other failure. */
function abortReason(ctl: AbortController, signal?: AbortSignal): unknown {
  if (signal?.aborted) return signal.reason ?? new Error('aborted');
  if (ctl.signal.aborted && ctl.signal.reason instanceof SourcifyError) return ctl.signal.reason;
  return null;
}

/** Errors of requests that never reached Sourcify (the connection failed): such a request is not counted. */
const unreached = new WeakSet<object>();

async function readCapped(res: Response, max: number, what: string, ctl: AbortController, signal?: AbortSignal): Promise<string> {
  const tooLarge = () =>
    new SourcifyError('too_large', `Sourcify's answer for ${what} is larger than ${Math.round((max / 1024 / 1024) * 10) / 10} MB (BLAST_SOURCIFY_MAX_BYTES)`, res.status);
  const len = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(len) && len > max) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof SourcifyError) throw e;
    throw abortReason(ctl, signal) ?? new SourcifyError('network', `Sourcify's answer for ${what} broke off (${causeText(e)})`);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One attempt: the shared User-Agent, a timeout, the caller's signal, the size cap, and no redirects. */
async function once(method: 'GET' | 'POST', s: Settings, pathQuery: string, o: CallOpts): Promise<Answer> {
  o.signal?.throwIfAborted(); // a listener added to an aborted signal would never fire
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new SourcifyError('network', `Sourcify did not answer for ${o.what} within ${secs(s.timeoutMs)}`)), s.timeoutMs);
  const onAbort = () => ctl.abort(o.signal?.reason);
  o.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const headers: Record<string, string> = { 'user-agent': s.userAgent, accept: 'application/json' };
    let body: string | undefined;
    if (o.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(o.body);
    }
    let res: Response;
    try {
      // Redirects are never followed: a 3xx (from the base URL's host, or a proxy on the way) must not take a request,
      // or the verify POST and its body, to another origin, a plain-http URL or an internal address.
      res = await fetch(`${s.baseUrl}${pathQuery}`, { method, headers, body, signal: ctl.signal, redirect: 'manual' });
    } catch (e) {
      const reason = abortReason(ctl, o.signal);
      if (reason) throw reason;
      const err = new SourcifyError('network', `Sourcify could not be reached for ${o.what} (${causeText(e)})`);
      unreached.add(err);
      throw err;
    }
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw new SourcifyError('http', `Sourcify answered ${o.what} with a redirect (HTTP ${res.status || '3xx'}); redirects are not followed`, res.status || null);
    }
    const text = await readCapped(res, s.maxBytes, o.what, ctl, o.signal);
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON (an HTML error page): callers treat it as an unexpected answer */
    }
    return { status: res.status, body: parsed, headers: res.headers };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * A request with the client's rules: the day's budgets, pacing, the breaker, and bounded retries with backoff and
 * jitter for 429, 5xx and network errors only. Any other answer (2xx, 404, other 4xx) is returned as it is; a 3xx is
 * an error (kind 'http').
 */
async function call(method: 'GET' | 'POST', pathQuery: string, o: CallOpts): Promise<Answer> {
  const retries = o.retries ?? sourcifyTuning.retries;
  const queue = o.priority ?? o.lookup ?? 'background';
  const counters: Counter[] = [];
  const limits = (s: Settings): Limit[] => [...(o.lookup ? lookupLimits(o.lookup, s) : []), ...(o.list ? listLimits(o.list, s) : [])];
  if (o.lookup) counters.push('lookups', o.lookup);
  if (o.list) counters.push(...(o.list === 'backfill' ? (['listPages', 'listBackfill'] as const) : (['listPages'] as const)));
  if (o.verify) counters.push('verifications');
  for (let attempt = 0; ; attempt++) {
    o.signal?.throwIfAborted();
    const s0 = gate();
    // A spent budget refuses at once, without waiting for a turn at the pacer.
    const spent = reached(readDay(), limits(s0));
    if (spent) throw new SourcifyError('cap', spent.message, null, msToUtcMidnight());
    await pace(s0.rps, queue, o.signal);
    // Another process on the database may have been told to back off while this call waited: wait for that too.
    if (adoptShared()) await pace(s0.rps, queue, o.signal);
    const s = gate(); // the breaker may have opened while this call waited for its turn
    const day = counters.length ? bump(counters, limits(s)) : null;
    let a: Answer;
    try {
      a = await once(method, s, pathQuery, o);
    } catch (e) {
      if (day && e instanceof SourcifyError && unreached.has(e)) refund(day, counters);
      if (o.signal?.aborted) throw o.signal.reason ?? e;
      if (!(e instanceof SourcifyError) || e.kind !== 'network') throw e;
      failed('unavailable', e.message.replace(` for ${o.what}`, ''), e.message, null);
      if (attempt >= retries || breaker.until > Date.now()) throw e;
      await sleepFor(backoff(attempt, null), o.signal);
      continue;
    }
    if (a.status === 429 || a.status >= 500) {
      const ra = retryAfterMs(a.headers);
      const detail = upstreamText(a.body);
      // Per-contract answers of the verify endpoints (already being verified, a recent failed attempt): not a rate limit.
      if (a.status === 429 && /^(duplicate_verification_request|similarity_recently_failed)$/.test(customCode(a.body)))
        throw new SourcifyError('rate', `Sourcify: ${detail || 'try again later'}`, 429, ra, customCode(a.body));
      const kind = a.status === 429 ? 'rate' : 'unavailable';
      const generic = a.status === 429 ? 'Sourcify answered HTTP 429 (too many requests)' : `Sourcify answered HTTP ${a.status}`;
      const msg = `${generic} for ${o.what}`;
      failed(kind, generic, msg, ra);
      if (attempt >= retries || breaker.until > Date.now()) {
        const wait = breaker.until > Date.now() ? breaker.until - Date.now() : ra;
        throw new SourcifyError(kind, `${msg}${attempt ? ` (${attempt + 1} attempts)` : ''}${detail ? `: ${detail}` : ''}`, a.status, wait, customCode(a.body));
      }
      await sleepFor(backoff(attempt, ra), o.signal);
      continue;
    }
    succeeded();
    return a;
  }
}

/** Keep the last failure for sourcifyStatus(), then rethrow. */
async function tracked<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof SourcifyError && e.kind !== 'disabled') lastError = `${iso(Date.now())} ${e.message}`;
    throw e;
  }
}

function upstreamError(a: Answer, what: string): SourcifyError {
  const detail = upstreamText(a.body);
  const tail = detail ? `: ${detail}` : '';
  const code = customCode(a.body);
  if (a.status === 400 && code === 'unsupported_chain') return new SourcifyError('unsupported', `Sourcify does not support this chain${tail}`, 400, null, code);
  if (a.status === 400) return new SourcifyError('bad_request', `Sourcify rejected the request for ${what}${tail}`, 400, null, code);
  if (a.status >= 200 && a.status < 300) return new SourcifyError('http', `Sourcify answered ${what} with an unexpected body`, a.status, null, code);
  return new SourcifyError('http', `Sourcify answered HTTP ${a.status} for ${what}${tail}`, a.status, null, code);
}

/* ------------------------------------------------------------------ input checks and normalization */

function checkAddress(address: unknown): string {
  if (typeof address !== 'string' || !ADDR.test(address.trim())) throw new SourcifyError('bad_request', 'address must be 0x followed by 40 hex characters');
  return address.trim().toLowerCase();
}

function checkChain(chainId: unknown): number {
  if (typeof chainId !== 'number' || !isChainId(chainId)) throw new SourcifyError('unsupported', `Unknown chain id ${String(chainId).slice(0, 24)}`);
  if (!sourcifySupports(chainId)) throw new SourcifyError('unsupported', `Sourcify is not enabled for ${chainLabel(chainId)} in the chain registry`);
  return chainId;
}

/** Known fields only, deduplicated, in a fixed order (so equal requests have equal URLs). */
function checkFields(fields: unknown): SourcifyField[] {
  if (!Array.isArray(fields)) throw new SourcifyError('bad_request', 'fields must be a list');
  for (const f of fields)
    if (!SOURCIFY_FIELDS.includes(f as SourcifyField))
      throw new SourcifyError('bad_request', `field ${JSON.stringify(String(f).slice(0, 40))} is not one this client requests (allowed: ${SOURCIFY_FIELDS.join(', ')})`);
  return SOURCIFY_FIELDS.filter((f) => fields.includes(f));
}

const MATCHES = new Set(['exact_match', 'match']);
const normMatch = (v: unknown): SourcifyMatch => (typeof v === 'string' && MATCHES.has(v) ? (v as SourcifyMatch) : null);
/** A matchId as Sourcify sends it (digits, as a string or a safe integer), or null. */
const matchIdOf = (v: unknown): string | null =>
  typeof v === 'string' && /^\d{1,20}$/.test(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : null;

function normMinimal(x: unknown, fallbackChain?: number): SourcifyMinimal | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const chainId = Number(o.chainId ?? fallbackChain);
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || typeof o.address !== 'string' || !ADDR.test(o.address)) return null;
  return {
    chainId,
    address: o.address.toLowerCase(),
    match: normMatch(o.match),
    creationMatch: normMatch(o.creationMatch),
    runtimeMatch: normMatch(o.runtimeMatch),
    verifiedAt: typeof o.verifiedAt === 'string' ? clean(o.verifiedAt, 40) : null,
    matchId: matchIdOf(o.matchId),
  };
}

/** null when the answer carries no usable compilation (no language or compiler version). */
function normCompilation(x: unknown): SourcifyCompilation | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const s = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
  const out: SourcifyCompilation = {
    language: clean(s(o.language, 32), 32),
    compiler: clean(s(o.compiler, 32), 32),
    compilerVersion: clean(s(o.compilerVersion, 128), 128).replace(/^v/, ''),
    name: s(o.name, 256),
    fullyQualifiedName: s(o.fullyQualifiedName, 2048),
    ...(o.compilerSettings && typeof o.compilerSettings === 'object' && !Array.isArray(o.compilerSettings) ? { compilerSettings: o.compilerSettings } : {}),
  };
  return out.language && out.compilerVersion ? out : null;
}

/** null when the answer carries no deployment fact at all. */
function normDeployment(x: unknown): SourcifyDeployment | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const n = (v: unknown) => {
    const k = typeof v === 'string' && /^\d{1,20}$/.test(v) ? Number(v) : v;
    return typeof k === 'number' && Number.isSafeInteger(k) && k >= 0 ? k : null;
  };
  const out: SourcifyDeployment = {
    transactionHash: typeof o.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(o.transactionHash) ? o.transactionHash.toLowerCase() : null,
    blockNumber: n(o.blockNumber),
    transactionIndex: n(o.transactionIndex),
    deployer: typeof o.deployer === 'string' && ADDR.test(o.deployer) ? o.deployer.toLowerCase() : null,
  };
  return Object.values(out).some((v) => v !== null) ? out : null;
}

/**
 * Sourcify's proxy resolution, or null when it could not tell: an answer without a boolean isProxy, or with its
 * proxyResolutionError (its resolver failed). Unknown is not "not a proxy": it is held for a day, then asked again.
 */
function normProxy(x: unknown): SourcifyProxy | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  if (typeof o.isProxy !== 'boolean' || o.proxyResolutionError) return null;
  const impls = Array.isArray(o.implementations) ? o.implementations : [];
  return {
    isProxy: o.isProxy,
    proxyType: typeof o.proxyType === 'string' ? clean(o.proxyType, 64) : null,
    implementations: impls
      .filter((i): i is { address: string; name?: unknown } => !!i && typeof i === 'object' && typeof (i as { address?: unknown }).address === 'string' && ADDR.test((i as { address: string }).address))
      .slice(0, 256)
      .map((i) => ({ address: i.address.toLowerCase(), ...(typeof i.name === 'string' ? { name: i.name.slice(0, 256) } : {}) })),
  };
}

function normSources(x: unknown): Record<string, { content: string }> | null {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const out: Record<string, { content: string }> = {};
  for (const [p, v] of Object.entries(x as Record<string, unknown>)) {
    const content = v && typeof v === 'object' ? (v as { content?: unknown }).content : undefined;
    if (typeof content === 'string') out[p] = { content };
  }
  return Object.keys(out).length ? out : null;
}

/* ------------------------------------------------------------------ the cache (sourcify_contracts, migration 015) */

type CacheRow = {
  chain_id: number;
  address: string;
  status: 'verified' | 'not_found' | 'error';
  match: string | null;
  creation_match: string | null;
  runtime_match: string | null;
  match_id: string | null;
  verified_at: string | null;
  fields: string;
  compilation: string | null;
  deployment: string | null;
  proxy: string | null;
  sources: string | null;
  abi_hash: string | null;
  signatures_hash: string | null;
  fetched_at: number;
  error: string | null;
  error_fields: string | null;
  error_at: number | null;
};

const readRow = (chainId: number, a: string) => stmt('SELECT * FROM sourcify_contracts WHERE chain_id = ? AND address = ?').get(chainId, a) as CacheRow | undefined;
const parseJson = <T>(s: string | null, fallback: T): T => {
  if (s === null || s === undefined) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};
const blobExists = (h: unknown) => typeof h === 'string' && !!stmt('SELECT 1 FROM blobs WHERE hash = ?').get(h);
const jsonOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : JSON.stringify(v));

/** What the row stores for a field (JSON, or a blob hash); null (or 'null') when the answer carried nothing usable. */
function storedValue(r: CacheRow, f: SourcifyField): string | null {
  if (f === 'compilation') return r.compilation;
  if (f === 'deployment') return r.deployment;
  if (f === 'proxyResolution') return r.proxy;
  if (f === 'sources') return r.sources;
  if (f === 'abi') return r.abi_hash;
  return r.signatures_hash;
}
const isEmptyValue = (v: string | null) => v === null || v === 'null';
/** A field answered with nothing usable counts as held for errorTtlMs after the row's last answer, then it is asked again. */
const emptyStillHeld = (r: CacheRow) => (now() - r.fetched_at) * 1000 < sourcifyTuning.errorTtlMs;

/**
 * Whether the row holds this field, so a request need not ask for it. A field Sourcify answered with nothing usable
 * (missing from the answer, null, its proxy-resolution error) is held for a day: Sourcify may know it later, and the
 * same contract is not asked again and again meanwhile. A column that does not parse, and a blob that went away, are
 * not held: they are asked for again.
 */
function holds(r: CacheRow, f: SourcifyField): boolean {
  const listed = parseJson<unknown>(r.fields, null);
  if (!Array.isArray(listed) || !listed.includes(f)) return false;
  const v = storedValue(r, f);
  if (isEmptyValue(v)) return emptyStillHeld(r);
  if (f === 'abi' || f === 'signatures') return blobExists(v);
  let parsed: unknown;
  try {
    parsed = JSON.parse(v!);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  if (f === 'sources') return Object.values(parsed as Record<string, unknown>).every(blobExists);
  return true;
}

/** The fields the row holds, for cachedSourcifyContract (cheap: no blob checks). */
function heldFields(r: CacheRow): SourcifyField[] {
  const listed = parseJson<unknown>(r.fields, []);
  if (!Array.isArray(listed)) return [];
  return SOURCIFY_FIELDS.filter((f) => listed.includes(f) && (!isEmptyValue(storedValue(r, f)) || emptyStillHeld(r)));
}

const minimalOf = (r: CacheRow): SourcifyMinimal => ({
  chainId: r.chain_id,
  address: r.address,
  match: normMatch(r.match),
  creationMatch: normMatch(r.creation_match),
  runtimeMatch: normMatch(r.runtime_match),
  verifiedAt: r.verified_at,
  matchId: r.match_id,
});

function fromRow(r: CacheRow, want: SourcifyField[]): SourcifyContract {
  const out: SourcifyContract = minimalOf(r);
  for (const f of want) {
    if (f === 'compilation') {
      const c = parseJson<SourcifyCompilation | null>(r.compilation, null);
      if (c && typeof c === 'object') out.compilation = c;
    } else if (f === 'deployment') {
      const d = parseJson<SourcifyDeployment | null>(r.deployment, null);
      if (d && typeof d === 'object') out.deployment = d;
    } else if (f === 'proxyResolution') {
      const p = parseJson<SourcifyProxy | null>(r.proxy, null);
      if (p && typeof p === 'object' && typeof p.isProxy === 'boolean') out.proxyResolution = p;
    } else if (f === 'sources') {
      const m = parseJson<Record<string, string> | null>(r.sources, null);
      if (m && typeof m === 'object') out.sources = Object.fromEntries(Object.entries(m).map(([p, h]) => [p, { content: getBlob(h) ?? '' }]));
    } else if (f === 'abi') {
      const t = r.abi_hash ? getBlob(r.abi_hash) : null;
      if (t) out.abi = parseJson<unknown[]>(t, []);
    } else if (f === 'signatures') {
      const t = r.signatures_hash ? getBlob(r.signatures_hash) : null;
      if (t) out.signatures = parseJson<unknown>(t, null);
    }
  }
  return out;
}

/** An answer over the size cap, kept for a day so those fields are not asked for again and again. */
function cachedError(r: CacheRow, fields: SourcifyField[]): SourcifyError | null {
  if (!r.error || r.error_at === null || (now() - r.error_at) * 1000 >= sourcifyTuning.errorTtlMs) return null;
  const failedFields = parseJson<string[]>(r.error_fields, []);
  if (!fields.some((f) => failedFields.includes(f)) && !(failedFields.length === 0 && fields.length === 0)) return null;
  return new SourcifyError('too_large', `${r.error} (kept for a day)`, null, sourcifyTuning.errorTtlMs - (now() - r.error_at) * 1000);
}

function storeError(chainId: number, a: string, exists: boolean, e: SourcifyError, fields: SourcifyField[]): void {
  if (exists) stmt('UPDATE sourcify_contracts SET error = ?, error_fields = ?, error_at = ? WHERE chain_id = ? AND address = ?').run(e.message, JSON.stringify(fields), now(), chainId, a);
  else
    stmt(`INSERT INTO sourcify_contracts(chain_id, address, status, fields, fetched_at, error, error_fields, error_at) VALUES (?, ?, 'error', '[]', ?, ?, ?, ?)`).run(
      chainId,
      a,
      now(),
      e.message,
      JSON.stringify(fields),
      now(),
    );
}

function storeNotFound(chainId: number, a: string): void {
  stmt(`INSERT OR REPLACE INTO sourcify_contracts(chain_id, address, status, fields, fetched_at) VALUES (?, ?, 'not_found', '[]', ?)`).run(chainId, a, now());
}

/**
 * Record a "not verified" learned without asking for the contract itself (an all-chains answer that does not list
 * the chain), like a 404: a new row, or a fresher not_found. A row holding a verified answer or an error is left alone.
 */
function noteNotFound(chainId: number, a: string): void {
  stmt(
    `INSERT INTO sourcify_contracts(chain_id, address, status, fields, fetched_at) VALUES (?, ?, 'not_found', '[]', ?)
     ON CONFLICT(chain_id, address) DO UPDATE SET fetched_at = excluded.fetched_at WHERE sourcify_contracts.status = 'not_found'`,
  ).run(chainId, a, now());
}

/**
 * Store a verified answer, merged with what the row already holds unless `base` is null (a first or a different
 * verification). Every field asked for is recorded as held; one the answer carried nothing usable for is stored as
 * NULL, which holds() counts as held for a day only.
 */
function storeVerified(chainId: number, a: string, m: SourcifyMinimal, body: Record<string, unknown>, fetched: SourcifyField[], base: CacheRow | null): void {
  tx(() => {
    const listed = base ? parseJson<unknown>(base.fields, []) : [];
    const fields = new Set<string>(Array.isArray(listed) ? listed.filter((f): f is string => typeof f === 'string') : []);
    let compilation = base?.compilation ?? null;
    let deployment = base?.deployment ?? null;
    let proxy = base?.proxy ?? null;
    let sources = base?.sources ?? null;
    let abiHash = base?.abi_hash ?? null;
    let sigHash = base?.signatures_hash ?? null;
    for (const f of fetched) {
      fields.add(f);
      if (f === 'compilation') compilation = jsonOrNull(normCompilation(body.compilation));
      else if (f === 'deployment') deployment = jsonOrNull(normDeployment(body.deployment));
      else if (f === 'proxyResolution') proxy = jsonOrNull(normProxy(body.proxyResolution));
      else if (f === 'sources') {
        const s = normSources(body.sources);
        // Each file goes into the core's blobs once (keyed by content): the same files stored as a contract's source
        // (src/ingest/fetch.ts) reuse these blobs.
        sources = s ? JSON.stringify(Object.fromEntries(Object.entries(s).map(([p, v]) => [p, putBlob(v.content)]))) : null;
      } else if (f === 'abi') abiHash = Array.isArray(body.abi) ? putBlob(JSON.stringify(body.abi)) : null;
      else if (f === 'signatures') sigHash = body.signatures && typeof body.signatures === 'object' ? putBlob(JSON.stringify(body.signatures)) : null;
    }
    stmt(
      `INSERT OR REPLACE INTO sourcify_contracts(chain_id, address, status, match, creation_match, runtime_match, match_id, verified_at, fields,
         compilation, deployment, proxy, sources, abi_hash, signatures_hash, fetched_at, error, error_fields, error_at)
       VALUES (?, ?, 'verified', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      chainId,
      a,
      m.match,
      m.creationMatch,
      m.runtimeMatch,
      m.matchId,
      m.verifiedAt,
      JSON.stringify(SOURCIFY_FIELDS.filter((f) => fields.has(f))),
      compilation,
      deployment,
      proxy,
      sources,
      abiHash,
      sigHash,
      now(),
      base?.error ?? null,
      base?.error_fields ?? null,
      base?.error_at ?? null,
    );
  });
}

/**
 * Record what a listing, an all-chains answer or a finished verification says about contracts (match levels only),
 * keeping the fields a row already holds for the same verification (a different matchId drops them: they belong to
 * the old one). A cached 404 for the contract is replaced. Registry chains only.
 */
export function primeSourcifyCache(items: SourcifyMinimal[]): void {
  const put = stmt(
    `INSERT INTO sourcify_contracts(chain_id, address, status, match, creation_match, runtime_match, match_id, verified_at, fields, fetched_at)
     VALUES (?, ?, 'verified', ?, ?, ?, ?, ?, '[]', ?)
     ON CONFLICT(chain_id, address) DO UPDATE SET
       match = excluded.match, creation_match = excluded.creation_match, runtime_match = excluded.runtime_match,
       fields = CASE WHEN sourcify_contracts.status = 'verified'
                      AND (excluded.match_id IS NULL OR sourcify_contracts.match_id IS NULL OR sourcify_contracts.match_id = excluded.match_id)
                     THEN sourcify_contracts.fields ELSE '[]' END,
       match_id = COALESCE(excluded.match_id, sourcify_contracts.match_id), verified_at = COALESCE(excluded.verified_at, sourcify_contracts.verified_at),
       status = 'verified', fetched_at = excluded.fetched_at`,
  );
  tx(() => {
    for (const m of items) if (m.match && sourcifySupports(m.chainId)) put.run(m.chainId, m.address, m.match, m.creationMatch, m.runtimeMatch, m.matchId, m.verifiedAt, now());
  });
}

/* ------------------------------------------------------------------ public calls */

/** One /v2/contract request for `ask`, stored. null: a 404 (stored as not_found). `replaced`: the answer is a different verification than the row held. */
async function lookupOnce(chainId: number, a: string, ask: SourcifyField[], prev: CacheRow | undefined, opts: SourcifyOpts): Promise<{ row: CacheRow; replaced: boolean } | null> {
  const what = `${chainLabel(chainId)} ${a}`;
  let ans: Answer;
  try {
    ans = await call('GET', `/v2/contract/${chainId}/${a}${ask.length ? `?fields=${ask.join(',')}` : ''}`, { signal: opts.signal, what, lookup: opts.priority ?? 'background' });
  } catch (e) {
    if (e instanceof SourcifyError && e.kind === 'too_large') storeError(chainId, a, !!prev, e, ask);
    throw e;
  }
  if (ans.status === 404) {
    storeNotFound(chainId, a);
    return null;
  }
  if (ans.status !== 200) throw upstreamError(ans, what);
  const m = normMinimal(ans.body, chainId);
  if (!m || m.chainId !== chainId || m.address !== a || !m.match) throw upstreamError(ans, what);
  // Fields not asked for again stay as they are, unless the answer is a different verification (a new matchId).
  const same = prev?.status === 'verified' && (prev.match_id === null || m.matchId === null || prev.match_id === m.matchId);
  storeVerified(chainId, a, m, ans.body as Record<string, unknown>, ask, same ? prev! : null);
  return { row: readRow(chainId, a)!, replaced: prev?.status === 'verified' && !same };
}

/**
 * One contract. null = not verified on Sourcify (a cached 404). Cached per (chain, address): a later call that asks for
 * fields not fetched yet fetches only those; positive answers are permanent unless `refresh`; 404s expire after
 * BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS. `priority` (default 'background') decides which part of the day's budget it uses.
 * When Sourcify answers with a different verification than the cache held (a new matchId), the fields the cache held
 * for the old one are dropped and asked for in a second request, so the answer has every field asked for.
 *
 * Cache first, and that is part of the interface: when the cache holds every field asked for (or a 404 within its
 * TTL), the answer comes from the database with no request and nothing counted against the cap, also while
 * BLAST_SOURCIFY=off, the breaker is open or the cap is used up. Only a call that needs a request can fail with kind
 * 'disabled', 'rate', 'unavailable' or 'cap'.
 */
export async function sourcifyContract(chainId: number, address: string, fields: SourcifyField[], opts: SourcifyOpts = {}): Promise<SourcifyContract | null> {
  return tracked(
    (async () => {
      const a = checkAddress(address);
      checkChain(chainId);
      const want = checkFields(fields);
      return exclusive(`${chainId}:${a}`, opts.signal, async () => {
        let prev = readRow(chainId, a);
        let ask = want;
        if (prev && !opts.refresh) {
          if (prev.status === 'not_found' && now() - prev.fetched_at < settings().notFoundTtlSec) return null;
          if (prev.status === 'verified') {
            const row = prev;
            ask = want.filter((f) => !holds(row, f));
            if (!ask.length) return fromRow(prev, want);
          }
          const err = cachedError(prev, ask);
          if (err) throw err;
        }
        for (let round = 0; ; round++) {
          const got = await lookupOnce(chainId, a, ask, prev, opts);
          if (!got) return null;
          const row = got.row;
          const missing = want.filter((f) => !holds(row, f));
          if (round > 0 || !got.replaced || !missing.length) return fromRow(row, want);
          prev = row;
          ask = missing;
        }
      });
    })(),
  );
}

/** Synchronous, database only (never a network call): for badges, enrichers, explain and doctor. */
export function cachedSourcifyContract(chainId: number, address: string): SourcifyCached | 'not_found' | null {
  if (typeof address !== 'string' || !ADDR.test(address) || !Number.isSafeInteger(chainId)) return null;
  const r = readRow(chainId, address.toLowerCase());
  if (!r) return null;
  if (r.status === 'not_found') return now() - r.fetched_at < settings().notFoundTtlSec ? 'not_found' : null;
  if (r.status !== 'verified') return null;
  const out: SourcifyCached = { ...minimalOf(r), fetchedAt: r.fetched_at, fields: heldFields(r) };
  const d = parseJson<SourcifyDeployment | null>(r.deployment, null);
  if (d && typeof d === 'object') out.deployment = d;
  const c = parseJson<SourcifyCompilation | null>(r.compilation, null);
  if (c && typeof c === 'object') {
    const { compilerSettings: _settings, ...summary } = c;
    out.compilation = summary;
  }
  return out;
}

/**
 * When Sourcify last answered for this contract (unix seconds): a verified answer, or a 404 still within its TTL (so a
 * page can say "not verified, checked 3 days ago"); null when nothing usable is cached. Synchronous, database only.
 */
export function sourcifyCheckedAt(chainId: number, address: string): number | null {
  if (typeof address !== 'string' || !ADDR.test(address) || !Number.isSafeInteger(chainId)) return null;
  const r = readRow(chainId, address.toLowerCase());
  if (r?.status === 'verified') return r.fetched_at;
  if (r?.status === 'not_found' && now() - r.fetched_at < settings().notFoundTtlSec) return r.fetched_at;
  return null;
}

const allChainsKey = (a: string) => `sourcify:allchains:${a}`;
type AllChainsHit = { at: number; results: SourcifyMinimal[] };
const freshAllChains = (hit: AllChainsHit | null | undefined): hit is AllChainsHit =>
  !!hit && Array.isArray(hit.results) && typeof hit.at === 'number' && (now() - hit.at) * 1000 < sourcifyTuning.allChainsTtlMs;

/**
 * The cached all-chains answer for an address (what sourcifyAllChains would return without a request), or null when
 * none is cached or it is older than about a day. Synchronous, database only: never a network call, so it also works
 * while Sourcify is turned off, and a caller can tell whether sourcifyAllChains would cost a request.
 */
export function cachedSourcifyAllChains(address: string): SourcifyMinimal[] | null {
  if (typeof address !== 'string' || !ADDR.test(address.trim())) return null;
  const hit = kvGet<AllChainsHit>(allChainsKey(address.trim().toLowerCase()));
  return freshAllChains(hit) ? hit.results : null;
}

/**
 * Every chain (Sourcify's whole list, not only the registry's) where this address is verified. Cached about a day.
 * Sourcify lists every chain it has the address verified on, so a registry chain missing from the answer is recorded
 * as "not verified" there (like a 404): the per-chain lookup that usually follows costs no request.
 */
export async function sourcifyAllChains(address: string, opts: SourcifyOpts = {}): Promise<SourcifyMinimal[]> {
  return tracked(
    (async () => {
      const a = checkAddress(address);
      return exclusive(`all:${a}`, opts.signal, async () => {
        const k = allChainsKey(a);
        const hit = kvGet<AllChainsHit>(k);
        if (!opts.refresh && freshAllChains(hit)) return hit.results;
        const what = `${a} on every chain`;
        const ans = await call('GET', `/v2/contract/all-chains/${a}`, { signal: opts.signal, what, lookup: opts.priority ?? 'background' });
        let results: SourcifyMinimal[];
        if (ans.status === 404) results = [];
        else if (ans.status === 200 && ans.body && Array.isArray(ans.body.results))
          results = (ans.body.results as unknown[])
            .map((x) => normMinimal(x))
            .filter((x): x is SourcifyMinimal => !!x && x.address === a)
            .slice(0, 2000);
        else throw upstreamError(ans, what);
        tx(() => {
          kvSet(k, { at: now(), results });
          primeSourcifyCache(results);
          const listed = new Set(results.filter((r) => r.match).map((r) => r.chainId));
          for (const id of chainIds()) if (sourcifySupports(id) && !listed.has(id)) noteNotFound(id, a);
        });
        return results;
      });
    })(),
  );
}

/** One listing page as read, with what the walk needs to page on safely. */
export type SourcifyListPage = {
  /** The entries that passed the checks, in Sourcify's order. */
  results: SourcifyMinimal[];
  /** How many entries Sourcify sent (at most `limit` are read). 0 is the end of the listing; a short page is not. */
  raw: number;
  /**
   * The last valid matchId of the page in Sourcify's order, also when that entry itself was left out (a malformed
   * address): where the next page starts. null when no entry had a usable one.
   */
  lastMatchId: string | null;
  /** Entries left out: past `limit`, a missing or out-of-order matchId, a malformed entry, an address already on the page. */
  dropped: number;
};

/**
 * One page of a chain's verified contracts (newest first by default). afterMatchId is the cursor: with 'desc' it
 * returns entries older than it. The page is checked, not trusted: at most `limit` entries are read, every matchId
 * must move away from the cursor (below it for 'desc', above it for 'asc') and past the entry before it, and an
 * address repeated on the page counts once; left-out entries are logged. Not cached, and not under the lookup cap: it
 * is under the day's listing budget (`purpose` 'backfill' may use a quarter of it), and callers budget their pages
 * (discovery: 5 per run by default, at most 50).
 */
export async function sourcifyListPage(
  chainId: number,
  opts: { sort?: 'asc' | 'desc'; limit?: number; afterMatchId?: string; purpose?: SourcifyListPurpose; signal?: AbortSignal },
): Promise<SourcifyListPage> {
  return tracked(
    (async () => {
      checkChain(chainId);
      const sort = opts.sort ?? 'desc';
      if (sort !== 'asc' && sort !== 'desc') throw new SourcifyError('bad_request', 'sort must be asc or desc');
      const limit = opts.limit ?? 200;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new SourcifyError('bad_request', 'limit must be a whole number from 1 to 200');
      if (opts.afterMatchId !== undefined && !/^\d{1,20}$/.test(String(opts.afterMatchId))) throw new SourcifyError('bad_request', 'afterMatchId must be digits');
      const purpose = opts.purpose ?? 'newest';
      if (purpose !== 'newest' && purpose !== 'backfill') throw new SourcifyError('bad_request', 'purpose must be newest or backfill');
      const q = new URLSearchParams({ sort, limit: String(limit) });
      if (opts.afterMatchId !== undefined) q.set('afterMatchId', String(opts.afterMatchId));
      const what = `the ${chainLabel(chainId)} listing`;
      const ans = await call('GET', `/v2/contracts/${chainId}?${q}`, { signal: opts.signal, what, list: purpose });
      if (ans.status !== 200 || !ans.body || !Array.isArray(ans.body.results)) throw upstreamError(ans, what);
      const items = ans.body.results as unknown[];
      const results: SourcifyMinimal[] = [];
      const seen = new Set<string>();
      let bound = opts.afterMatchId !== undefined ? BigInt(opts.afterMatchId) : null;
      let lastMatchId: string | null = null;
      let dropped = Math.max(0, items.length - limit);
      for (const x of items.slice(0, limit)) {
        const id = x && typeof x === 'object' ? matchIdOf((x as { matchId?: unknown }).matchId) : null;
        if (id === null || (bound !== null && (sort === 'desc' ? BigInt(id) >= bound : BigInt(id) <= bound))) {
          dropped++;
          continue;
        }
        bound = BigInt(id);
        lastMatchId = id;
        const m = normMinimal(x, chainId);
        if (!m || m.chainId !== chainId || seen.has(m.address)) {
          dropped++;
          continue;
        }
        seen.add(m.address);
        results.push(m);
      }
      if (dropped) log.warn(`sourcify: ${dropped} of ${items.length} entries of ${what} were left out (past the limit of ${limit}, a missing or out-of-order matchId, malformed, or repeated)`);
      return { results, raw: Math.min(items.length, limit), lastMatchId, dropped };
    })(),
  );
}

/** sourcifyListPage's entries alone. */
export async function sourcifyList(
  chainId: number,
  opts: { sort?: 'asc' | 'desc'; limit?: number; afterMatchId?: string; purpose?: SourcifyListPurpose; signal?: AbortSignal },
): Promise<SourcifyMinimal[]> {
  return (await sourcifyListPage(chainId, opts)).results;
}

export type SourcifyStatus = {
  enabled: boolean;
  baseUrl: string;
  userAgent: string;
  contactSet: boolean;
  rps: number;
  breaker: { open: boolean; until: number | null; reason: string | null };
  /**
   * Today's counts (UTC) against the budgets: lookups (every /v2/contract request) against cap, split into background
   * against backgroundCap and interactive against interactiveCap; listing pages against listCap, the backfill part
   * against listBackfillCap.
   */
  today: {
    lookups: number;
    cap: number;
    listPages: number;
    background: number;
    backgroundCap: number;
    interactive: number;
    interactiveCap: number;
    listCap: number;
    listBackfill: number;
    listBackfillCap: number;
  };
  lastError: string | null;
  /** Added to the interface: why the client is off (BLAST_SOURCIFY=off, a bad BLAST_SOURCIFY_URL), or null. */
  problem: string | null;
};

export function sourcifyStatus(): SourcifyStatus {
  const s = settings();
  adoptShared();
  let d = dayOf(null);
  try {
    d = readDay();
  } catch {
    /* no database: nothing counted yet */
  }
  const open = breaker.until > Date.now();
  return {
    enabled: s.enabled,
    baseUrl: s.baseUrl,
    userAgent: s.userAgent,
    contactSet: s.contactSet,
    rps: s.rps,
    breaker: { open, until: open ? breaker.until : null, reason: open ? breaker.reason : null },
    today: {
      lookups: d.lookups,
      cap: s.cap,
      listPages: d.listPages,
      background: d.background,
      backgroundCap: s.backgroundCap,
      interactive: d.interactive,
      interactiveCap: s.interactiveCap,
      listCap: s.listCap,
      listBackfill: d.listBackfill,
      listBackfillCap: s.listBackfillCap,
    },
    lastError,
    problem: s.problem,
  };
}

export type SourcifyCheck = { status: 'ok' | 'warn' | 'fail' | 'skip'; detail: string; data: Record<string, unknown> };

/**
 * Whether Sourcify lookups can work on this install, judged from the client's state alone (never a request): the ops
 * doctor's 'sourcify' check, and the sourcify feature's status. skip: turned off (BLAST_SOURCIFY=off) · fail: an
 * unusable BLAST_SOURCIFY_URL · warn: calls are paused (the breaker), the day's lookup cap, its background part or the
 * interactive allowance is used up, the listing budget is used up, a registry chain is not served, or the User-Agent
 * names no contact (Sourcify asks API clients for one) · ok. `s` defaults to sourcifyStatus(). `data` holds settings,
 * counts and states only.
 */
export function sourcifyCheck(s: SourcifyStatus = sourcifyStatus()): SourcifyCheck {
  const t = s.today;
  const unsupported = chainIds().filter((id) => !sourcifySupports(id));
  const data = {
    enabled: s.enabled,
    baseUrl: s.baseUrl,
    userAgent: s.userAgent,
    contactSet: s.contactSet,
    rps: s.rps,
    breakerOpen: s.breaker.open,
    breakerUntil: s.breaker.until,
    lookupsToday: t.lookups,
    cap: t.cap,
    backgroundToday: t.background,
    backgroundCap: t.backgroundCap,
    interactiveToday: t.interactive,
    interactiveCap: t.interactiveCap,
    listPagesToday: t.listPages,
    listCap: t.listCap,
    unsupportedChains: unsupported,
  };
  if (!s.enabled) return { status: s.problem === OFF_PROBLEM ? 'skip' : 'fail', detail: s.problem ?? 'Sourcify is turned off', data };
  const n = (x: number) => x.toLocaleString('en-US');
  const facts = [
    s.baseUrl,
    `${n(t.lookups)} of ${n(t.cap)} lookups today (UTC), ${n(t.listPages)} listing page(s)`,
    `${s.rps} request(s)/s`,
    `User-Agent "${s.userAgent}"`,
  ];
  const warnings: string[] = [];
  if (s.breaker.open) warnings.push(`paused after errors${s.breaker.reason ? ` (${s.breaker.reason})` : ''}`);
  if (t.cap === 0) warnings.push('BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY is 0: no contract lookups');
  else if (t.lookups >= t.cap) warnings.push('the daily lookup cap is used up until 00:00 UTC');
  else {
    if (t.background >= t.backgroundCap)
      warnings.push('the background part of the daily cap is used up until 00:00 UTC (the fetch fallback waits; a later fetch checks the contracts it skipped)');
    if (t.interactive >= t.interactiveCap) warnings.push('the interactive allowance of the daily cap is used up until 00:00 UTC (lookups answer from the cache)');
  }
  if (t.listCap > 0 && t.listPages >= t.listCap) warnings.push('the daily listing budget is used up until 00:00 UTC (discovery waits)');
  if (unsupported.length) warnings.push(`Sourcify is not enabled for ${unsupported.map((id) => chainLabel(id)).join(', ')} in the chain registry`);
  if (!s.contactSet) warnings.push('the User-Agent names no contact (Sourcify asks API clients for one: set BLAST_SOURCIFY_CONTACT, or put one in BLAST_SOURCIFY_USER_AGENT)');
  return { status: warnings.length ? 'warn' : 'ok', detail: [...warnings, facts.join(', ')].join('; '), data };
}

/**
 * Ask Sourcify to verify an unverified contract by similarity (candidates share the first 75 bytes of runtime code).
 * This WRITES to Sourcify's public database: only an explicit admin action may call it. One attempt, never retried.
 */
export async function sourcifyVerifySimilar(chainId: number, address: string, opts: { signal?: AbortSignal } = {}): Promise<{ verificationId: string }> {
  return tracked(
    (async () => {
      const a = checkAddress(address);
      checkChain(chainId);
      const what = `${chainLabel(chainId)} ${a}`;
      const ans = await call('POST', `/v2/verify/similarity/${chainId}/${a}`, { signal: opts.signal, body: {}, what, priority: 'interactive', verify: true, retries: 0 });
      if (ans.status === 202 && ans.body && typeof ans.body.verificationId === 'string' && UUID.test(ans.body.verificationId)) return { verificationId: ans.body.verificationId.toLowerCase() };
      if (ans.status === 409) {
        // Already verified: a cached 404 is stale.
        stmt("DELETE FROM sourcify_contracts WHERE chain_id = ? AND address = ? AND status = 'not_found'").run(chainId, a);
        throw new SourcifyError('http', `${what} is already verified on Sourcify${upstreamText(ans.body) ? `: ${upstreamText(ans.body)}` : ''}`, 409, null, customCode(ans.body) || 'already_verified');
      }
      throw upstreamError(ans, what);
    })(),
  );
}

/** A verification job's state. A job that verified a contract updates the cache (a cached 404 for it is replaced). */
export async function sourcifyVerification(
  verificationId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ isJobCompleted: boolean; contract?: SourcifyMinimal; error?: { customCode: string; message: string } }> {
  return tracked(
    (async () => {
      if (typeof verificationId !== 'string' || !UUID.test(verificationId)) throw new SourcifyError('bad_request', 'verificationId must be a UUID');
      const id = verificationId.toLowerCase();
      const what = `verification job ${id}`;
      const ans = await call('GET', `/v2/verify/${id}`, { signal: opts.signal, what, priority: 'interactive' });
      if (ans.status === 404) throw new SourcifyError('http', `Sourcify has no ${what} (it keeps jobs for 90 days)`, 404, null, customCode(ans.body) || 'job_not_found');
      if (ans.status !== 200 || !ans.body || typeof ans.body.isJobCompleted !== 'boolean') throw upstreamError(ans, what);
      const contract = ans.body.contract ? normMinimal(ans.body.contract) : null;
      const e = ans.body.error;
      const error =
        e && typeof e === 'object' ? { customCode: clean(String((e as { customCode?: unknown }).customCode ?? ''), 80), message: clean(String((e as { message?: unknown }).message ?? ''), 500) } : undefined;
      if (ans.body.isJobCompleted && contract?.match) primeSourcifyCache([contract]);
      return { isJobCompleted: ans.body.isJobCompleted, ...(contract ? { contract } : {}), ...(error ? { error } : {}) };
    })(),
  );
}
