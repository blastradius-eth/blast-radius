import { config, redact } from '../config.ts';
import { CHAINS, getChain, type Chain } from '../chains.ts';
import { isDbOpen, kvGet, kvSet } from '../db/db.ts';
import { Pacer } from '../util/async.ts';
import { log } from '../util/log.ts';

/**
 * Blockscout: the one client for every Blockscout request in the process (discovery, contacts, valuation holdings, the
 * ops doctor). It routes each chain, paces each host for every caller, holds the API key, and tracks the key's credits.
 * Features call blockscoutGet / blockscoutMetadataGet / blockscoutRoute here and never build Blockscout URLs or read
 * the key themselves.
 *
 * Hosts
 *  - public instance: the chain's own explorer (Chain.blockscout), keyless. Ethereum (eth.blockscout.com) and OP
 *    Mainnet (explorer.optimism.io) serve API clients; Arbitrum, Base and Polygon answer them with a Cloudflare
 *    challenge (Chain.discovery 'blocked'), so the client never sends them requests. Their limits are per IP and per
 *    endpoint (live, 2026-11-26): the /api/v2 lookups and listings share 180 requests a minute, /api/v2/stats has 10 a
 *    second, and the Etherscan-compatible /api 10 an hour.
 *  - PRO: https://api.blockscout.com/<chainId>/<path>, the same /api/v2 and Etherscan-compatible /api paths. The key
 *    (BLOCKSCOUT_API_KEY) goes only in an `Authorization: Bearer` header, only to api.blockscout.com, and never in a URL,
 *    an error, a log line, a stored row or a response; redirects are not followed (from PRO, so the key cannot travel
 *    on to another host; from a public instance or the metadata service, so an answer always comes from the host
 *    asked: a 3xx moves the request on to the next hop). Without a key PRO answers 402. The free plan: 100,000 credits a day (about 20 a call), 5 requests a
 *    second for the whole key; since 1 Oct 2026 it no longer includes Base or Polygon (402 "requires one of the
 *    following plans").
 *  - the metadata service (metadata.services.blockscout.com, public tags for every chain), keyless.
 *
 * Routing (BLAST_BLOCKSCOUT_ROUTE)
 *  - auto (default): the public instance first where it serves API clients (Ethereum, OP Mainnet), PRO as the
 *    fallback; chains whose public instance challenges go straight to PRO. pro: PRO first, the public instance as the
 *    fallback. public: never PRO. No key: public only.
 *  - A request moves on to the next hop when its hop challenges, fails (5xx), cannot be reached, or does not answer
 *    within its share of the deadline (while another hop could answer: half of what is left, at most 10 s). A rate
 *    limit moves it on only where that costs nothing or a person waits: from PRO to a public instance always; to PRO
 *    only for an 'interactive' call, when a 429, a nearly spent window or our own queue would hold it more than 2 s.
 *    A 'background' call never moves to PRO because of a rate limit: it waits for the public endpoint (up to its
 *    deadline) or fails with kind 'rate'. An answer larger than the caller accepts is final (the other hop would send
 *    the same).
 *  - What the client learns is kept in memory for this process:
 *     - a public instance's challenge skips it for 30 minutes;
 *     - repeated edge failures of a public instance (3 within 30 s: network errors, its own time-outs, HTTP 502, 503,
 *       504 or Cloudflare's 52x, on two endpoints or more, or 3 network errors anywhere) skip it for 1 minute; one
 *       failure, or a 500 from one endpoint, only moves that request on;
 *     - PRO's plan refusal for a chain skips PRO for that chain for 6 hours, or until a restart. Routing follows these
 *       answers, not the registry's hints, so a key on a paid plan reaches Base and Polygon without a code change; a
 *       chain the free plan lacks (Chain.blockscoutPlans) is reported unconfirmed until PRO has answered for it;
 *     - a refused key turns PRO off for 10 minutes;
 *     - a 429 parks its endpoint until its x-ratelimit-reset (ms) or Retry-After (s), at most 15 minutes; a spent window
 *       (x-ratelimit-remaining 0) holds the endpoint's requests until the reset, and a nearly spent one (at most 5% of
 *       x-ratelimit-limit left) its background requests only, keeping the rest for interactive ones. An endpoint is one
 *       path of a public instance (addresses and hashes aside), or all of PRO (its limit is the key's) or of the
 *       metadata service.
 *
 * Pacing: one pacer per host, shared by every caller: api.blockscout.com at BLAST_BLOCKSCOUT_PRO_RPS (default 4; the
 * free plan allows 5), each public instance at 3 a second, the metadata service at 2.
 *
 * Credits: the latest x-credits-remaining (approximate: consecutive answers are not monotonic) and when it was seen; an
 * estimate older than an hour, or from an earlier UTC day, is stale and the next PRO call refreshes it. The estimate is
 * kept in the database too (kv 'blockscout:credits', at most every 15 s), and a process with none of its own takes it
 * from there (when current), so a fresh CLI run or server start does not spend a background PRO call below the
 * reserve to learn it again. A 'background'
 * call does not use PRO below BLAST_BLOCKSCOUT_CREDIT_RESERVE (default 20,000), nor once background calls spent
 * BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR (default 10,000, counted at about 20 a request) in the last hour: it uses
 * the public instance if the chain has one, else throws BlockscoutError 'credits'. An 'interactive' call goes on until
 * the credits run out.
 *
 * Priority: 'interactive' is what a person waits on (a query, the contacts drawer, a bounded CLI command they run, the
 * doctor); 'background' is jobs, schedules, services, automatic lookups and unbounded CLI walks. The default is
 * 'background', so a caller that does not say can never eat into the reserve kept for people.
 *
 * Errors: BlockscoutError, with a kind (plan | key | challenge | rate | credits | http | network | timeout | aborted),
 * the HTTP status, and a message for people that never holds the key (the API's own text is cleaned, truncated and
 * redacted). blockscoutRoute() answers "how would this chain be reached right now" without any network call (for
 * explanations and availability checks), and blockscoutStatus() is the whole picture for the doctor.
 */

export const PRO_HOST = 'api.blockscout.com';
export const METADATA_URL = 'https://metadata.services.blockscout.com/api/v1/metadata';
const METADATA_HOST = 'metadata.services.blockscout.com';

export type BlockscoutPriority = 'interactive' | 'background';
export type BlockscoutVia = 'public' | 'pro';
export type BlockscoutRouteMode = 'auto' | 'pro' | 'public';
/**
 *   plan       PRO: the key's plan does not include the chain (402 "requires one of the following plans")
 *   key        PRO: the key is missing or refused (401, 402 "Proceed with API key")
 *   challenge  a bot challenge (Cloudflare 403) answered instead of the API
 *   rate       the endpoint rate-limited us (429), is parked after one, its window is spent, or no free slot comes
 *              before the deadline (see `retryInMs`)
 *   credits    PRO: the credits are used up, or background work is below the reserve or over its hourly budget
 *   http       another error status (see `status`; 5xx are upstream failures, 413 an answer larger than accepted)
 *   network    DNS, connection or TLS trouble
 *   timeout    the call's deadline passed
 *   aborted    the caller's signal fired
 */
export type BlockscoutFailure = 'plan' | 'key' | 'challenge' | 'rate' | 'credits' | 'http' | 'network' | 'timeout' | 'aborted';

export class BlockscoutError extends Error {
  kind: BlockscoutFailure;
  /** The HTTP status (or the one the remembered refusal had); 0 when there was no answer. */
  status: number;
  chainId: number | null;
  via: BlockscoutVia | null;
  host: string | null;
  /** False when nothing was sent: the client already knew (a cooldown, a park, the credit reserve, no route at all). */
  sent: boolean;
  /** 'rate': about how long until the endpoint takes requests again (null when unknown). */
  retryInMs: number | null;
  /** Another route would answer the same (an answer larger than the caller accepts), so none was asked. */
  final: boolean;
  constructor(
    message: string,
    kind: BlockscoutFailure,
    init: { status?: number; chainId?: number | null; via?: BlockscoutVia | null; host?: string | null; sent?: boolean; retryInMs?: number | null; final?: boolean } = {},
  ) {
    super(redact(message));
    this.name = 'BlockscoutError';
    this.kind = kind;
    this.status = init.status ?? (kind === 'rate' ? 429 : 0);
    this.chainId = init.chainId ?? null;
    this.via = init.via ?? null;
    this.host = init.host ?? null;
    this.sent = init.sent ?? true;
    this.retryInMs = init.retryInMs ?? null;
    this.final = init.final ?? false;
  }
}

/** Test seam: tests replace io.fetch (or globalThis.fetch, which the default calls at request time). */
export const io: { fetch: typeof fetch } = { fetch: (...a) => globalThis.fetch(...a) };

/* ------------------------------------------------------------------------------------------------- settings */

const MIN = 60_000;
const HOUR = 60 * MIN;
/** How long what the client learned keeps a host or route out. */
export const COOLDOWN_MS = { challenge: 30 * MIN, failing: MIN, plan: 6 * HOUR, key: 10 * MIN } as const;
const MAX_PARK_MS = 15 * MIN;
const MIN_PARK_MS = 250;
/** A park this long counts as "unreachable right now" in blockscoutRoute (shorter ones are waited out). */
const LONG_PARK_MS = MIN;
/** The most a call waits for a rate limit when moving on costs nothing or a person waits (see the module comment). */
const SHORT_WAIT_MS = 2_000;
/** While another hop could answer, a hop gets at most this long (and half of what is left) to answer. */
const HOP_TIMEOUT_MS = 10_000;
/** Edge failures of a public host that skip it for COOLDOWN_MS.failing, and the window they count in. */
const BREAKER = { failures: 3, windowMs: 30_000 } as const;
/** 429s with a short park waited out on one hop before the call gives up on it. */
const MAX_429_RETRIES = 2;
const CREDITS_STALE_MS = HOUR;
/** About what one PRO call costs (measured 2026-11-26): the unit of the background budget. */
export const CREDITS_PER_CALL = 20;
const PUBLIC_RPS = 3;
const METADATA_RPS = 2;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 4_000_000;

let warnedRoute = false;
/** BLAST_BLOCKSCOUT_ROUTE: auto (default), pro or public. */
export function routeMode(): BlockscoutRouteMode {
  const v = (process.env.BLAST_BLOCKSCOUT_ROUTE ?? '').trim().toLowerCase();
  if (v === 'pro' || v === 'public' || v === 'auto') return v;
  if (v && !warnedRoute) {
    warnedRoute = true;
    log.warn(`BLAST_BLOCKSCOUT_ROUTE must be auto, pro or public; using auto`);
  }
  return 'auto';
}

/** BLAST_BLOCKSCOUT_PRO_RPS: requests per second to api.blockscout.com from this process (default 4, at most 50). */
export function proRps(): number {
  const v = Number(process.env.BLAST_BLOCKSCOUT_PRO_RPS);
  return Number.isFinite(v) && v > 0 ? Math.min(v, 50) : 4;
}

/** BLAST_BLOCKSCOUT_CREDIT_RESERVE: credits kept for interactive use (default 20,000; 0 lets background use them all). */
export function creditReserve(): number {
  const raw = process.env.BLAST_BLOCKSCOUT_CREDIT_RESERVE;
  if (raw === undefined || raw.trim() === '') return 20_000;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 20_000;
}

/**
 * BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR: credits background calls may spend through PRO in any hour (default
 * 10,000, about 500 calls; 0 keeps background work off PRO). Counted at CREDITS_PER_CALL a request.
 */
export function backgroundBudget(): number {
  const raw = process.env.BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR;
  if (raw === undefined || raw.trim() === '') return 10_000;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 10_000;
}

const hasKey = () => !!config.blockscoutKey;
/** Whether BLOCKSCOUT_API_KEY is set (never the key itself). */
export const blockscoutKeySet = (): boolean => hasKey();

/* ------------------------------------------------------------------------------------------------- state */

type Learned = { until: number; status: number; message: string; kind: BlockscoutFailure; plans?: string[] };
type EdgeFailure = { at: number; endpoint: string; network: boolean };

const state = {
  /** endpoint -> epoch ms before which no request goes there (after a 429). */
  parked: new Map<string, number>(),
  /**
   * endpoint -> until when its window is spent (every request waits) or nearly spent (background requests wait: the
   * rest of the window is kept for interactive ones).
   */
  held: new Map<string, { until: number; spent: boolean }>(),
  /** public host -> its challenge. */
  challenged: new Map<string, Learned>(),
  /** public host -> its recent edge failures (the breaker's evidence). */
  edges: new Map<string, EdgeFailure[]>(),
  /** public host -> its open breaker. */
  failing: new Map<string, Learned>(),
  /** chain id -> PRO's plan refusal. */
  plan: new Map<number, Learned>(),
  /** Chains PRO answered in this process: the key's plan includes them. */
  planOk: new Set<number>(),
  /** PRO refused the key. */
  key: null as Learned | null,
  credits: { remaining: null as number | null, at: 0, usedUp: false, belowWarned: false },
  /** When background calls went to PRO in the last hour (the background budget). */
  background: [] as number[],
  /** endpoint -> the last rate-limit headers seen. */
  rate: new Map<string, { limit: number | null; remaining: number | null; at: number }>(),
  calls: { pro: 0, public: 0, metadata: 0 },
  byChain: new Map<number, { pro: number; public: number }>(),
};
const pacers = new Map<string, Pacer>();

/** The credit estimate in the database, shared across processes and restarts (CREDITS_KV). */
const CREDITS_KV = 'blockscout:credits';
/** At most one write of the estimate per this many ms (PRO answers come up to 5 a second). */
const CREDITS_SAVE_MS = 15_000;
let creditsSavedAt = 0;
/** Whether this process has looked for a stored estimate yet (once, at its first need). */
let creditsLoaded = false;

/** Keep the estimate for other processes and the next start (no-op without an open database). */
function saveCredits(force = false) {
  const now = Date.now();
  if (!force && now - creditsSavedAt < CREDITS_SAVE_MS) return;
  if (!isDbOpen() || state.credits.remaining === null) return;
  try {
    kvSet(CREDITS_KV, { remaining: state.credits.remaining, seenAt: state.credits.at, usedUp: state.credits.usedUp });
    creditsSavedAt = now;
  } catch {
    /* a read-only or busy database: the estimate stays in memory */
  }
}

/** Take a current stored estimate when this process has none (first use only). */
function loadCredits() {
  if (creditsLoaded || !isDbOpen()) return;
  creditsLoaded = true;
  if (state.credits.remaining !== null) return;
  try {
    const v = kvGet<{ remaining?: unknown; seenAt?: unknown; usedUp?: unknown }>(CREDITS_KV);
    const remaining = Number(v?.remaining);
    const at = Number(v?.seenAt);
    const now = Date.now();
    if (!Number.isFinite(remaining) || remaining < 0 || !Number.isFinite(at) || at > now || now - at > CREDITS_STALE_MS || utcDay(at) !== utcDay(now)) return;
    state.credits = { remaining, at, usedUp: v?.usedUp === true || remaining <= 0, belowWarned: remaining < creditReserve() };
  } catch {
    /* unreadable: learned again from the next PRO answer */
  }
}

/**
 * Forget everything learned, the pacers and the counters (tests: also on the stable surface for that). The credit
 * estimate kept in the database is not read again afterwards unless `reloadCredits` (a test of a fresh start).
 */
export function resetBlockscoutState(opts: { reloadCredits?: boolean } = {}): void {
  creditsLoaded = !opts.reloadCredits;
  creditsSavedAt = 0;
  state.parked.clear();
  state.held.clear();
  state.challenged.clear();
  state.edges.clear();
  state.failing.clear();
  state.plan.clear();
  state.planOk.clear();
  state.key = null;
  state.credits = { remaining: null, at: 0, usedUp: false, belowWarned: false };
  state.background = [];
  state.rate.clear();
  state.calls = { pro: 0, public: 0, metadata: 0 };
  state.byChain.clear();
  pacers.clear();
}

const live = (l: Learned | null | undefined, now = Date.now()) => (l && l.until > now ? l : null);

/** A path with its addresses and hashes taken out: what a public instance limits on its own. */
const pathTemplate = (path: string) => path.replace(/\/0x[0-9a-fA-F]+(?=\/|$)/g, '/{hash}');
/** The rate-limit bucket a request counts against: one endpoint of a public instance, or all of PRO or the tag service. */
const endpointOf = (host: string, path: string) => (host === PRO_HOST || host === METADATA_HOST ? host : `${host}${pathTemplate(path)}`);
const onHost = (endpoint: string, host: string) => endpoint === host || endpoint.startsWith(`${host}/`);

/**
 * How long a host is still parked after a 429 (0 when it is not): the endpoint of `path` on it when given, else the
 * longest park of any endpoint on the host.
 */
export function hostParkedFor(host: string, path?: string): number {
  const now = Date.now();
  if (path !== undefined) return Math.max(0, (state.parked.get(endpointOf(host, path)) ?? 0) - now);
  let until = 0;
  for (const [k, u] of state.parked) if (onHost(k, host)) until = Math.max(until, u);
  return Math.max(0, until - now);
}

const utcDay = (ms: number) => Math.floor(ms / 86_400_000);
/** The credits estimate, or null when none was seen or it is stale. */
function creditsLeft(now = Date.now()): number | null {
  loadCredits();
  const c = state.credits;
  if (c.remaining === null || now - c.at > CREDITS_STALE_MS || utcDay(c.at) !== utcDay(now)) return null;
  return c.remaining;
}

/** Background PRO use in the last hour: about how many credits, and when one more request fits the budget again. */
function backgroundUse(now = Date.now()): { spent: number; budget: number; freeInMs: number | null } {
  const b = state.background;
  while (b.length && now - b[0] >= HOUR) b.shift();
  const budget = backgroundBudget();
  const allowed = Math.floor(budget / CREDITS_PER_CALL);
  const spent = b.length * CREDITS_PER_CALL;
  // The request whose hour ending brings the count under what the budget allows (none when it allows nothing).
  const freeInMs = b.length < allowed ? 0 : allowed > 0 ? Math.max(0, b[b.length - allowed] + HOUR - now) : null;
  return { spent, budget, freeInMs };
}

type PacerKind = 'pro' | 'public' | 'metadata';
function pacerFor(host: string, kind: PacerKind): Pacer {
  const rps = kind === 'pro' ? proRps() : kind === 'metadata' ? METADATA_RPS : PUBLIC_RPS;
  let p = pacers.get(host);
  if (!p) pacers.set(host, (p = new Pacer(rps)));
  else p.interval = 1000 / rps; // follows BLAST_BLOCKSCOUT_PRO_RPS
  return p;
}

/* ------------------------------------------------------------------------------------------------- words */

const num = (n: number) => Math.round(n).toLocaleString('en-US');
const orList = (xs: readonly string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}` : (xs[0] ?? 'a paid plan'));
const hostOf = (origin: string) => new URL(origin).host;
const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const mins = (ms: number) => (ms >= 2 * HOUR ? `${Math.round(ms / HOUR)} h` : ms >= MIN ? `${Math.round(ms / MIN)} min` : `${secs(ms)} s`);

/** The API's own error text, for messages: one line, printable, at most 160 characters, redacted. */
function apiText(body: unknown, text: string): string {
  const b = body as { error?: unknown; message?: unknown; result?: unknown } | null;
  const raw = typeof b?.error === 'string' ? b.error : typeof b?.message === 'string' ? b.message : typeof b?.result === 'string' ? b.result : /^\s*</.test(text) ? '' : text;
  const clean = redact(String(raw).replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim());
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean;
}

/** Plan names from "... requires one of the following plans: Builder, Business, Pro" (at most 6, plain words). */
function plansFrom(text: string): string[] {
  const m = /plans?\s*:\s*([A-Za-z][A-Za-z0-9 ,]*)/i.exec(text);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((x) => x.trim())
    .filter((x) => /^[A-Za-z][A-Za-z0-9 ]{0,23}$/.test(x))
    .slice(0, 6);
}

function planText(c: Chain, plans: readonly string[] | undefined): string {
  const list = plans?.length ? plans : c.blockscoutPlans;
  const needs = list.length ? orList(list) : 'a paid plan';
  return c.blockscoutPlans.length
    ? `Blockscout's free plan no longer includes ${c.name} (since 1 Oct 2026; it needs ${needs})`
    : `The plan of this Blockscout API key does not include ${c.name} (it needs ${needs})`;
}

const challengeText = (c: Chain, host: string) => `Blockscout for ${c.name} (${host}) answers API clients with a bot challenge`;

/** What to do about a chain whose public instance is out of reach and that has no PRO route. */
function noKeyHint(c: Chain): string {
  if (hasKey()) return routeMode() === 'public' ? '; BLAST_BLOCKSCOUT_ROUTE=public keeps api.blockscout.com out' : '';
  return c.blockscoutPlans.length
    ? `, and Blockscout's API needs a paid plan for ${c.name} since 1 Oct 2026 (${orList(c.blockscoutPlans)}; set BLOCKSCOUT_API_KEY to a key on one of them)`
    : `; set BLOCKSCOUT_API_KEY to reach it through api.blockscout.com (Blockscout's free plan includes ${c.name})`;
}

const reserveText = (c: Chain | null, left: number) =>
  `Blockscout API credits are low (about ${num(left)} left, under the ${num(creditReserve())} that BLAST_BLOCKSCOUT_CREDIT_RESERVE keeps for interactive use), so background work${c ? ` on ${c.name}` : ''} does not use api.blockscout.com`;
const budgetText = (c: Chain | null, use: { spent: number; budget: number; freeInMs: number | null }) =>
  use.budget < CREDITS_PER_CALL
    ? `BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR=${num(use.budget)} keeps background work${c ? ` on ${c.name}` : ''} off api.blockscout.com`
    : `Background work spent its hourly Blockscout API budget (about ${num(use.spent)} credits in the last hour; BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR is ${num(use.budget)}), so it does not use api.blockscout.com${c ? ` for ${c.name}` : ''}${use.freeInMs ? ` for ${mins(use.freeInMs)} more` : ''}`;
const usedUpText = (api: string) => `Blockscout API credits are used up${api ? ` (${api})` : ''}; api.blockscout.com is left out until they reset`;

/* ------------------------------------------------------------------------------------------------- learning */

function learnPlan(c: Chain, status: number, api: string): BlockscoutError {
  const plans = plansFrom(api);
  const message = planText(c, plans);
  state.plan.set(c.id, { until: Date.now() + COOLDOWN_MS.plan, status, message, kind: 'plan', plans });
  state.planOk.delete(c.id);
  // Not logged: the caller gets this very message (and the doctor's 'blockscout' check lists what was learned).
  return new BlockscoutError(message, 'plan', { status, chainId: c.id, via: 'pro', host: PRO_HOST });
}

function learnKey(c: Chain, status: number, api: string): BlockscoutError {
  const message = `Blockscout did not accept BLOCKSCOUT_API_KEY (HTTP ${status}${api ? `: ${api}` : ''}); check the key`;
  const was = live(state.key);
  state.key = { until: Date.now() + COOLDOWN_MS.key, status, message, kind: 'key' };
  if (!was) log.warn(`${message}. api.blockscout.com is left out for ${mins(COOLDOWN_MS.key)}`);
  return new BlockscoutError(message, 'key', { status, chainId: c.id, via: 'pro', host: PRO_HOST });
}

function learnUsedUp(c: Chain | null, status: number, api: string): BlockscoutError {
  const was = state.credits.usedUp && creditsLeft() === 0;
  state.credits = { remaining: 0, at: Date.now(), usedUp: true, belowWarned: true };
  saveCredits(true);
  const message = usedUpText(api);
  if (!was) log.warn(`${message} (checked again within the hour)`);
  return new BlockscoutError(message, 'credits', { status, chainId: c?.id ?? null, via: 'pro', host: PRO_HOST });
}

function learnChallenge(c: Chain | null, host: string): BlockscoutError {
  const message = c ? `${challengeText(c, host)} (HTTP 403)` : `${host} answers API clients with a bot challenge (HTTP 403)`;
  const was = live(state.challenged.get(host));
  state.challenged.set(host, { until: Date.now() + COOLDOWN_MS.challenge, status: 403, message, kind: 'challenge' });
  if (!was) log.warn(`Blockscout: ${message}; ${host} is skipped for ${mins(COOLDOWN_MS.challenge)}`);
  return new BlockscoutError(message, 'challenge', { status: 403, chainId: c?.id ?? null, via: 'public', host });
}

/** HTTP statuses of a host (or Cloudflare in front of it) failing, not of one endpoint's answer. */
const edgeStatus = (s: number) => s === 502 || s === 503 || s === 504 || (s >= 520 && s <= 530);

/**
 * Remember an edge failure of a public host (a network error, its own time-out, an edge status), and skip the host for
 * COOLDOWN_MS.failing once they repeat: BREAKER.failures within BREAKER.windowMs, on two endpoints or more (one
 * endpoint failing is that endpoint's trouble, and its requests simply move on), or all of them network errors (a
 * connection problem is never one endpoint's). Any other answer from the host clears the count.
 */
function noteEdge(err: BlockscoutError, host: string, endpoint: string) {
  const now = Date.now();
  const list = (state.edges.get(host) ?? []).filter((x) => now - x.at < BREAKER.windowMs);
  list.push({ at: now, endpoint, network: err.kind === 'network' });
  state.edges.set(host, list);
  if (list.length < BREAKER.failures) return;
  if (new Set(list.map((x) => x.endpoint)).size < 2 && !list.every((x) => x.network)) return;
  state.edges.delete(host);
  const message = `${host} keeps failing (${list.length} failures within ${BREAKER.windowMs / 1000} s; the last: ${err.message})`;
  const was = live(state.failing.get(host));
  state.failing.set(host, { until: now + COOLDOWN_MS.failing, status: err.status, message, kind: err.kind });
  if (!was) log.warn(`Blockscout: ${message}; ${host} is skipped for ${mins(COOLDOWN_MS.failing)}`);
}

/** At most 5% of a window left (9 of 180; none of a window of 19 or less): background requests wait for the reset. */
const lowWater = (limit: number | null) => (limit !== null && limit > 0 ? Math.floor(limit * 0.05) : 0);

/**
 * Record the rate-limit and credit headers of an answer, and hold the endpoint when its window is spent (every request
 * waits for the reset) or nearly spent (background requests wait, so the rest of the window serves interactive ones).
 */
function noteHeaders(endpoint: string, kind: PacerKind, h: Headers) {
  const n = (k: string) => {
    const v = h.get(k);
    const x = v === null || v.trim() === '' ? NaN : Number(v);
    return Number.isFinite(x) ? x : null;
  };
  const limit = n('x-ratelimit-limit');
  const remaining = n('x-ratelimit-remaining');
  const reset = n('x-ratelimit-reset');
  if (limit !== null || remaining !== null) state.rate.set(endpoint, { limit, remaining, at: Date.now() });
  if (remaining !== null && remaining <= lowWater(limit)) {
    // x-ratelimit-reset is in ms on every host (PRO's window is a second, a public endpoint's a second to an hour).
    const ms = reset !== null && reset > 0 ? reset : kind === 'pro' ? 1_000 : 10_000;
    const until = Date.now() + Math.min(ms, kind === 'pro' ? 5_000 : MAX_PARK_MS);
    state.held.set(endpoint, { until: Math.max(state.held.get(endpoint)?.until ?? 0, until), spent: remaining <= 0 });
  } else if (remaining !== null) state.held.delete(endpoint); // the window was reset (or is not low): the latest answer rules
  if (kind !== 'pro') return;
  const credits = n('x-credits-remaining');
  if (credits === null || credits < 0) return;
  const below = credits < creditReserve();
  const crossed = below !== (state.credits.remaining !== null && state.credits.remaining < creditReserve());
  state.credits = { remaining: credits, at: Date.now(), usedUp: credits <= 0, belowWarned: below ? state.credits.belowWarned : false };
  saveCredits(crossed || credits <= 0);
  if (below && !state.credits.belowWarned) {
    state.credits.belowWarned = true;
    log.warn(`Blockscout: about ${num(credits)} API credits left, under the reserve of ${num(creditReserve())} (BLAST_BLOCKSCOUT_CREDIT_RESERVE): background work stops using api.blockscout.com`);
  }
}

/** Park an endpoint after a 429: until its x-ratelimit-reset (ms) or Retry-After (s); returns the park in ms. */
function park(endpoint: string, via: BlockscoutVia, h: Headers): number {
  const reset = Number(h.get('x-ratelimit-reset'));
  const retry = Number(h.get('retry-after'));
  const ms = Number.isFinite(reset) && reset > 0 ? reset : Number.isFinite(retry) && retry > 0 ? retry * 1000 : via === 'pro' ? 1_000 : MIN;
  const until = Date.now() + Math.min(MAX_PARK_MS, Math.max(MIN_PARK_MS, ms));
  state.parked.set(endpoint, Math.max(state.parked.get(endpoint) ?? 0, until));
  return (state.parked.get(endpoint) ?? until) - Date.now();
}

/* ------------------------------------------------------------------------------------------------- routing */

type Hop = { via: BlockscoutVia; host: string; origin: string };
const publicHop = (c: Chain): Hop => ({ via: 'public', host: hostOf(c.blockscout), origin: c.blockscout });
const proHop = (c: Chain): Hop => ({ via: 'pro', host: PRO_HOST, origin: `https://${PRO_HOST}/${c.id}` });

/** The hops the configuration gives a chain, in order, before anything learned (no key: public only). */
function configuredHops(c: Chain): Hop[] {
  const mode = routeMode();
  const pub = c.discovery !== 'blocked' ? [publicHop(c)] : [];
  const pro = hasKey() && mode !== 'public' ? [proHop(c)] : [];
  return mode === 'pro' ? [...pro, ...pub] : [...pub, ...pro];
}

/**
 * Why a hop is out right now for this priority (no network), or null when it may be tried. `path`: the request's, so
 * a park of its endpoint counts too (without one, only what holds for the whole host: PRO's park is the key's).
 */
function hopOff(c: Chain, hop: Hop, priority: BlockscoutPriority, path: string | null, now = Date.now()): BlockscoutError | null {
  const base = { chainId: c.id, via: hop.via, host: hop.host, sent: false };
  if (hop.via === 'public') {
    const ch = live(state.challenged.get(hop.host), now);
    if (ch) return new BlockscoutError(`${ch.message}; skipped for ${mins(ch.until - now)} more`, 'challenge', { ...base, status: ch.status });
    const f = live(state.failing.get(hop.host), now);
    if (f) return new BlockscoutError(`${f.message}; skipped for ${mins(f.until - now)} more`, f.kind, { ...base, status: f.status });
  } else {
    const k = live(state.key, now);
    if (k) return new BlockscoutError(`${k.message} (api.blockscout.com is left out for ${mins(k.until - now)} more)`, 'key', { ...base, status: k.status });
    const p = live(state.plan.get(c.id), now);
    if (p) return new BlockscoutError(p.message, 'plan', { ...base, status: p.status });
    const left = creditsLeft(now);
    if (left !== null && left <= 0) return new BlockscoutError(usedUpText(''), 'credits', { ...base, status: 402 });
    if (priority === 'background') {
      if (left !== null && left < creditReserve()) return new BlockscoutError(reserveText(c, left), 'credits', { ...base, status: 402 });
      const use = backgroundUse(now);
      if (use.spent + CREDITS_PER_CALL > use.budget) return new BlockscoutError(budgetText(c, use), 'credits', { ...base, status: 402 });
    }
  }
  const endpoint = path !== null ? endpointOf(hop.host, path) : hop.via === 'pro' ? hop.host : null;
  const parked = endpoint ? (state.parked.get(endpoint) ?? 0) - now : 0;
  if (parked > LONG_PARK_MS)
    return new BlockscoutError(`${hop.host} rate-limited us; asking again in ${secs(parked)} s`, 'rate', { ...base, status: 429, retryInMs: parked });
  return null;
}

/**
 * The error for a chain no hop could serve. An outage that was actually met (a 5xx, the network, a time-out) comes
 * first: a refusal of a hop never asked (the credit reserve, a park) must not hide it. Otherwise PRO's reason first (it
 * is the way out), then the public instance's; with no hop configured at all, the public instance's challenge and what
 * would help. `extra` is appended to the message.
 */
function routeError(c: Chain, failures: BlockscoutError[], extra = ''): BlockscoutError {
  const pubHost = hostOf(c.blockscout);
  const pubStatic = c.discovery === 'blocked';
  const pro = failures.find((e) => e.via === 'pro');
  const pub = failures.find((e) => e.via === 'public');
  if (!pro && !pub) {
    if (!pubStatic) return new BlockscoutError(`no Blockscout route for ${c.name}`, 'http', { chainId: c.id, sent: false });
    return new BlockscoutError(`${challengeText(c, pubHost)}${noKeyHint(c)}`, 'challenge', { status: 403, chainId: c.id, via: 'public', host: pubHost, sent: false });
  }
  const outage = failures.find((e) => e.sent && (e.kind === 'http' || e.kind === 'network' || e.kind === 'timeout'));
  const primary = outage ?? pro ?? pub!;
  const other = failures.find((e) => e.via !== primary.via);
  let message = primary.message;
  if (primary.via === 'pro' && pubStatic) message += `; its public instance (${pubHost}) answers API clients with a bot challenge`;
  else if (other) message += other.via === 'pro' ? `; the PRO API: ${other.message}` : `; ${c.name}'s public instance: ${other.message}`;
  else if (!pro) message += noKeyHint(c);
  return new BlockscoutError(message + extra, primary.kind, {
    status: primary.status,
    chainId: c.id,
    via: primary.via,
    host: primary.host,
    sent: failures.some((e) => e.sent),
    retryInMs: primary.retryInMs,
    final: primary.final,
  });
}

export type BlockscoutReach = {
  chainId: number;
  mode: BlockscoutRouteMode;
  key: boolean;
  /** Whether the configuration gives the chain any route at all (before what the client learned). */
  configured: boolean;
  /** The hops a request would try now, in order (empty: unreachable right now). A park of one endpoint is not here. */
  hops: { via: BlockscoutVia; host: string }[];
  via: BlockscoutVia | null;
  host: string | null;
  available: boolean;
  /**
   * False while the route is PRO on a chain the free plan lacks (Chain.blockscoutPlans) and PRO has not answered for
   * it in this process: the key's plan may refuse it (a free key does). Requests still try it.
   */
  confirmed: boolean;
  /** Why the chain is unreachable right now: the error a request would throw (null while available). */
  kind: BlockscoutFailure | null;
  reason: string | null;
  /**
   * Added: unreachable for as long as the configuration and the key's plan stay as they are (false while available; the
   * same for every priority): no hop is configured at all (no key, and the chain's public instance answers API clients
   * with a bot challenge; or BLAST_BLOCKSCOUT_ROUTE=public on such a chain), or every configured hop is PRO and PRO
   * refused the chain for the key's plan. False while a hop is out only for now (a rate-limit park, a failing host's
   * breaker, a challenge learned from an answer, a refused key, used-up credits, the credit reserve, the background
   * budget): those pass by themselves. A caller that cannot run without Blockscout tells "never here, as configured"
   * from "not right now" by it (the valuation feature's holdings adapter: AdapterUnavailable with `unavailable`).
   */
  lasting: boolean;
  /** A caveat while reachable: PRO not confirmed yet on a chain the free plan lacks. */
  note: string | null;
};

/**
 * How a request for this chain would be routed right now, from the configuration and what the client has learned.
 * No network: for explanations, availability checks and the doctor.
 */
export function blockscoutRoute(chainId: number, priority: BlockscoutPriority = 'interactive'): BlockscoutReach {
  const c = getChain(chainId);
  const configured = configuredHops(c);
  const failures: BlockscoutError[] = [];
  const usable: Hop[] = [];
  for (const hop of configured) {
    const off = hopOff(c, hop, priority, null);
    if (off) failures.push(off);
    else usable.push(hop);
  }
  const err = usable.length ? null : routeError(c, failures);
  // Out for good (as configured): nothing configured at all, or every configured hop refused the chain for the key's plan.
  const lasting = !usable.length && (configured.length === 0 || failures.every((f) => f.kind === 'plan'));
  const unconfirmed = usable[0]?.via === 'pro' && c.blockscoutPlans.length > 0 && !state.planOk.has(c.id);
  const note = unconfirmed
    ? `${c.name} is not in Blockscout's free plan since 1 Oct 2026 (it needs ${orList(c.blockscoutPlans)}): api.blockscout.com answers it only for a key on one of those, and has not answered for it yet`
    : null;
  return {
    chainId: c.id,
    mode: routeMode(),
    key: hasKey(),
    configured: configured.length > 0,
    hops: usable.map((h) => ({ via: h.via, host: h.host })),
    via: usable[0]?.via ?? null,
    host: usable[0]?.host ?? null,
    available: usable.length > 0,
    confirmed: !unconfirmed,
    kind: err?.kind ?? null,
    reason: err?.message ?? null,
    lasting,
    note,
  };
}

/* ------------------------------------------------------------------------------------------------- requests */

export type BlockscoutGetOptions = {
  /** Query parameters (undefined values are left out). Never a key: the client adds the header itself. */
  params?: Record<string, string | number | boolean | null | undefined>;
  signal?: AbortSignal;
  /** The whole call's deadline, fallbacks included (default 30 s). */
  timeoutMs?: number;
  /** Default 'background' (see the module comment). */
  priority?: BlockscoutPriority;
  /** Largest body accepted (default 4,000,000 characters); a larger answer is final (kind 'http', status 413). */
  maxBytes?: number;
};

export type BlockscoutResponse = {
  /** 2xx, or a 4xx the caller reads itself (404: Blockscout does not know the address). */
  status: number;
  /** The parsed JSON body (null when it is not JSON). */
  body: any;
  via: BlockscoutVia;
  host: string;
  /** The URL asked, for provenance: it never holds the key. */
  url: string;
};

const abortError = () => new BlockscoutError('aborted', 'aborted');

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return signal?.aborted ? Promise.reject(abortError()) : Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wait for the endpoint's turn: its park (a 429) and hold (a spent window; for background requests a nearly spent one
 * too), then the host's pacer slot. Throws 'rate' (nothing sent) when that is more than maxWait away.
 */
async function waitTurn(
  hop: Hop,
  endpoint: string,
  kind: PacerKind,
  priority: BlockscoutPriority,
  maxWait: number,
  signal: AbortSignal | undefined,
  chainId: number | null,
): Promise<void> {
  const pacer = pacerFor(hop.host, kind);
  for (;;) {
    const now = Date.now();
    const parked = Math.max(0, (state.parked.get(endpoint) ?? 0) - now);
    const h = state.held.get(endpoint);
    const held = h && (h.spent || priority === 'background') ? Math.max(0, h.until - now) : 0;
    const blocked = Math.max(parked, held);
    const wait = Math.max(blocked, pacer.wait);
    if (wait > 0 && wait > Math.max(0, maxWait)) {
      const why =
        parked > 0
          ? `${hop.host} rate-limited us; asking again in ${secs(parked)} s`
          : held > 0
            ? h?.spent
              ? `${hop.host} has spent its rate-limit window; it resets in ${secs(held)} s`
              : `${hop.host}'s rate-limit window is nearly spent (the rest is kept for interactive use); it resets in ${secs(held)} s`
            : `${hop.host} has no free request slot for ${secs(wait)} s`;
      throw new BlockscoutError(why, 'rate', { status: 429, chainId, via: hop.via, host: hop.host, sent: false, retryInMs: wait });
    }
    if (blocked <= 0) break;
    await pause(blocked, signal);
  }
  const now = Date.now();
  const slot = Math.max(now, pacer.next);
  pacer.next = slot + pacer.interval;
  await pause(slot - now, signal);
}

const CHALLENGE = /just a moment|cf-chl|challenge-platform|cf_chl|cloudflare/i;
const PLAN = /following plans|requires .{0,40}plan|plan .{0,30}(required|does not include)|upgrade/i;
/** Words of a refusal for spent credits; "rate limit exceeded" is a rate limit (live, PRO's 429 says "Too Many Requests"). */
const CREDITS = /credit|quota|daily/i;

/**
 * How one hop is asked: the call's deadline; the most to wait for a rate limit (null: up to the deadline); whether
 * another hop could answer if this one fails (then it gets only a share of the deadline); the call's priority.
 */
type HopPlan = { deadline: number; maxWait: number | null; hasNext: boolean; priority: BlockscoutPriority };

/** One request to one hop; a 429 with a short park is waited out and asked again (MAX_429_RETRIES times). */
async function send(c: Chain | null, hop: Hop, kind: PacerKind, path: string, opts: BlockscoutGetOptions, plan: HopPlan): Promise<BlockscoutResponse> {
  const url = new URL(`${hop.origin}${path}`);
  for (const [k, v] of Object.entries(opts.params ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  if (url.protocol !== 'https:' || url.host !== hop.host) throw new BlockscoutError(`refusing ${url.host}: not the expected host`, 'http', { host: hop.host });
  const shown = url.toString();
  const pro = hop.via === 'pro';
  const chainId = c?.id ?? null;
  const base = { chainId, via: hop.via, host: hop.host };
  const endpoint = endpointOf(hop.host, path);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxWait = () => Math.min(plan.maxWait ?? Number.POSITIVE_INFINITY, plan.deadline - Date.now() - 50);
  for (let attempt = 0; ; attempt++) {
    await waitTurn(hop, endpoint, kind, plan.priority, maxWait(), opts.signal, chainId);
    const remaining = plan.deadline - Date.now();
    if (remaining <= 0) throw new BlockscoutError(`${hop.host} timed out (no time left)`, 'timeout', { ...base, sent: false });
    const hopMs = plan.hasNext ? Math.max(1, Math.min(HOP_TIMEOUT_MS, Math.floor(remaining / 2))) : remaining;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), hopMs);
    const signal = opts.signal ? AbortSignal.any([ctl.signal, opts.signal]) : ctl.signal;
    let r: Response;
    let text: string;
    try {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (pro) {
        // The one place the key is used: a header, to api.blockscout.com only, and no redirect is followed with it.
        if (url.host !== PRO_HOST || !config.blockscoutKey) throw new BlockscoutError('no Blockscout API key for api.blockscout.com', 'key', { ...base, sent: false });
        headers.authorization = `Bearer ${config.blockscoutKey}`;
        if (plan.priority === 'background') state.background.push(Date.now());
      }
      if (pro) state.calls.pro++;
      else if (kind === 'metadata') state.calls.metadata++;
      else state.calls.public++;
      if (chainId !== null && kind !== 'metadata') {
        const b = state.byChain.get(chainId) ?? { pro: 0, public: 0 };
        b[pro ? 'pro' : 'public']++;
        state.byChain.set(chainId, b);
      }
      // No redirect is followed, from any host: an answer must come from the hop asked (a 3xx moves the request on to
      // the next hop), never from wherever a redirect points (another origin, plain http, an internal address).
      r = await io.fetch(shown, { headers, signal, redirect: 'manual' });
      // Too large for the caller: final, since another hop would send the same answer.
      const len = Number(r.headers.get('content-length'));
      if (Number.isFinite(len) && len > maxBytes) {
        await r.body?.cancel().catch(() => undefined);
        throw new BlockscoutError(`${hop.host} answered with ${num(len)} bytes, more than the ${num(maxBytes)} accepted`, 'http', { ...base, status: 413, final: true });
      }
      text = await r.text();
      if (text.length > maxBytes) throw new BlockscoutError(`${hop.host} answered with more than ${num(maxBytes)} bytes`, 'http', { ...base, status: 413, final: true });
    } catch (e) {
      if (e instanceof BlockscoutError) throw e;
      const k: BlockscoutFailure = opts.signal?.aborted ? 'aborted' : ctl.signal.aborted ? 'timeout' : 'network';
      const cause = (e as Error)?.cause;
      const why =
        k === 'aborted'
          ? 'aborted'
          : k === 'timeout'
            ? `no answer within ${hopMs < 1000 ? `${hopMs} ms` : `${Math.round(hopMs / 100) / 10} s`}`
            : String(cause instanceof Error ? cause.message : ((e as Error)?.message ?? e));
      const err = new BlockscoutError(`${hop.host}: ${why.slice(0, 160)}`, k, base);
      if (kind === 'public' && (k === 'network' || k === 'timeout')) noteEdge(err, hop.host, endpoint);
      throw err;
    } finally {
      clearTimeout(timer);
    }
    const status = r.status;
    noteHeaders(endpoint, kind, r.headers);
    if (kind === 'public' && !edgeStatus(status)) state.edges.delete(hop.host);
    if (pro && c && ((status >= 200 && status < 300) || status === 404)) state.planOk.add(c.id);
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (status >= 200 && status < 300) return { status, body, via: hop.via, host: hop.host, url: shown };
    const api = apiText(body, text);
    // An answer that still reports credits left is no "credits used up", whatever its words.
    const creditsLeftHere = pro && Number(r.headers.get('x-credits-remaining') ?? NaN) > 0;
    if (status === 429) {
      if (pro && CREDITS.test(api) && !creditsLeftHere) throw learnUsedUp(c, status, api);
      const ms = park(endpoint, hop.via, r.headers);
      if (attempt < MAX_429_RETRIES && ms <= maxWait()) continue;
      throw new BlockscoutError(`${hop.host} rate-limited us (HTTP 429); asking again in ${secs(ms)} s`, 'rate', { ...base, status, retryInMs: ms });
    }
    if (status === 403 && CHALLENGE.test(text) && !pro) throw learnChallenge(c, hop.host);
    if (pro && (status === 401 || status === 402 || status === 403)) {
      // A plan refusal that names the chain ("Featured chain 8453 requires ...") holds for every request on it; one
      // about something else (an endpoint) is that request's alone.
      if (c && PLAN.test(api) && /chain/i.test(api)) throw learnPlan(c, status, api);
      if (PLAN.test(api)) throw new BlockscoutError(`The plan of this Blockscout API key does not cover this request (HTTP ${status}: ${api})`, 'plan', { ...base, status });
      if (CREDITS.test(api) && !creditsLeftHere) throw learnUsedUp(c, status, api);
      if (status === 403 && CHALLENGE.test(text)) throw new BlockscoutError(`${PRO_HOST} answered with a bot challenge (HTTP 403)`, 'challenge', { ...base, status });
      throw learnKey(c ?? getChain(1), status, api);
    }
    if (status >= 300 && status < 400)
      throw new BlockscoutError(`${hop.host} answered with a redirect (HTTP ${status}), which is not followed${pro ? ' (the key goes to api.blockscout.com only)' : ''}`, 'http', { ...base, status });
    if (status === 401 || status === 402) throw new BlockscoutError(`${hop.host} asks for an API key (HTTP ${status}${api ? `: ${api}` : ''})`, 'key', { ...base, status });
    if (status >= 500) {
      const err = new BlockscoutError(`${hop.host} failed (HTTP ${status}${api ? `: ${api}` : ''})`, 'http', { ...base, status });
      if (kind === 'public' && edgeStatus(status)) noteEdge(err, hop.host, endpoint);
      throw err;
    }
    return { status, body, via: hop.via, host: hop.host, url: shown };
  }
}

const PATH = /^\/api(\/v2(\/[A-Za-z0-9_.:-]+)+)?$/;

/**
 * Whether a failed hop ends the call here instead of moving on: background work never moves to PRO because a public
 * instance rate-limited it (it waits for the keyless instance instead of spending credits).
 */
const staysOffPro = (e: BlockscoutError, hop: Hop, priority: BlockscoutPriority, later: Hop[]) =>
  e.kind === 'rate' && hop.via === 'public' && priority === 'background' && later.some((h) => h.via === 'pro');

/**
 * GET <path> (an /api/v2/... path, or /api for the Etherscan-compatible API) for one chain, on the route the chain
 * takes right now. Returns 2xx answers and other 4xx (the caller reads them: 404 is "unknown"); throws BlockscoutError
 * for refusals, challenges, rate limits, 5xx, network trouble, the deadline and cancellation, after the fallback hops.
 */
export async function blockscoutGet(chainId: number, path: string, opts: BlockscoutGetOptions = {}): Promise<BlockscoutResponse> {
  const c = getChain(chainId);
  if (!PATH.test(path) || path.includes('..')) throw new BlockscoutError(`not a Blockscout API path: ${path.slice(0, 80)}`, 'http', { chainId, sent: false });
  const priority = opts.priority ?? 'background';
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const hops = configuredHops(c);
  const failures: BlockscoutError[] = [];
  const keyless = '; background work waits for the keyless instance rather than spend API credits';
  for (let i = 0; i < hops.length; i++) {
    const hop = hops[i];
    if (opts.signal?.aborted) throw abortError();
    const later = hops.slice(i + 1).filter((h) => !hopOff(c, h, priority, path));
    const off = hopOff(c, hop, priority, path);
    if (off) {
      failures.push(off);
      if (staysOffPro(off, hop, priority, later)) throw routeError(c, failures, keyless);
      continue;
    }
    // A rate limit is waited out briefly when moving on is free (PRO to a public instance) or a person waits; otherwise
    // up to the deadline.
    const spill = later.length > 0 && (priority === 'interactive' || hop.via === 'pro');
    try {
      return await send(c, hop, hop.via === 'pro' ? 'pro' : 'public', path, opts, { deadline, maxWait: spill ? SHORT_WAIT_MS : null, hasNext: later.length > 0, priority });
    } catch (e) {
      if (!(e instanceof BlockscoutError)) throw e;
      if (e.kind === 'aborted' || e.final || (e.kind === 'timeout' && Date.now() >= deadline - 50)) throw e;
      failures.push(e);
      if (staysOffPro(e, hop, priority, later)) throw routeError(c, failures, keyless);
    }
  }
  throw routeError(c, failures);
}

/**
 * GET the metadata service (public tags; keyless, every chain), paced and parked like every Blockscout host. `priority`
 * (default 'background') only decides whether a nearly spent window holds the call: there is no other route to spend on.
 */
export async function blockscoutMetadataGet(params: Record<string, string>, opts: Omit<BlockscoutGetOptions, 'params'> = {}): Promise<BlockscoutResponse> {
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const hop: Hop = { via: 'public', host: METADATA_HOST, origin: `https://${METADATA_HOST}` };
  const ch = live(state.challenged.get(METADATA_HOST));
  if (ch) throw new BlockscoutError(ch.message, 'challenge', { status: 403, via: 'public', host: METADATA_HOST, sent: false });
  return send(null, hop, 'metadata', '/api/v1/metadata', { ...opts, params }, { deadline, maxWait: null, hasNext: false, priority: opts.priority ?? 'background' });
}

/* ------------------------------------------------------------------------------------------------- status */

export type BlockscoutStatus = {
  mode: BlockscoutRouteMode;
  key: boolean;
  pro: {
    host: string;
    rps: number;
    /** Last x-ratelimit-limit / -remaining PRO sent (null before any answer). */
    rateLimit: number | null;
    rateRemaining: number | null;
    /** PRO is off for every chain until then (a refused key), with the reason. */
    offUntil: string | null;
    offReason: string | null;
    parkedMs: number;
  };
  credits: { remaining: number | null; seenAt: string | null; stale: boolean; reserve: number; belowReserve: boolean; usedUp: boolean };
  /** Background calls' PRO use in the last hour (about CREDITS_PER_CALL each) against their hourly budget. */
  background: { budgetPerHour: number; spentLastHour: number; resumesInMs: number | null };
  calls: { pro: number; public: number; metadata: number };
  /** The rate-limit windows seen (a public instance limits each endpoint on its own), with any park or hold. */
  endpoints: { endpoint: string; limit: number | null; remaining: number | null; seenAt: string | null; parkedMs: number; heldMs: number }[];
  chains: {
    chainId: number;
    name: string;
    publicHost: string;
    /** Interactive route right now, and whether background work (the credit reserve, its budget) is routed the same. */
    route: { via: BlockscoutVia; host: string }[];
    available: boolean;
    confirmed: boolean;
    kind: BlockscoutFailure | null;
    reason: string | null;
    note: string | null;
    background: { available: boolean; reason: string | null };
    planBlocked: { until: string; plans: string[] } | null;
    calls: { pro: number; public: number };
  }[];
};

const iso = (ms: number) => new Date(ms).toISOString();

/** Everything the client knows, for the doctor and logs: routes, learned refusals, rate limits, credits. No secrets. */
export function blockscoutStatus(): BlockscoutStatus {
  const now = Date.now();
  const rate = state.rate.get(PRO_HOST);
  const k = live(state.key, now);
  const left = creditsLeft(now);
  const use = backgroundUse(now);
  const endpoints = [...new Set([...state.rate.keys(), ...state.parked.keys(), ...state.held.keys()])]
    .map((e) => {
      const r = state.rate.get(e);
      return {
        endpoint: e,
        limit: r?.limit ?? null,
        remaining: r?.remaining ?? null,
        seenAt: r ? iso(r.at) : null,
        parkedMs: Math.max(0, (state.parked.get(e) ?? 0) - now),
        heldMs: Math.max(0, (state.held.get(e)?.until ?? 0) - now),
      };
    })
    .sort((a, b) => (a.endpoint < b.endpoint ? -1 : 1))
    .slice(0, 50);
  return {
    mode: routeMode(),
    key: hasKey(),
    pro: {
      host: PRO_HOST,
      rps: proRps(),
      rateLimit: rate?.limit ?? null,
      rateRemaining: rate?.remaining ?? null,
      offUntil: k ? iso(k.until) : null,
      offReason: k?.message ?? null,
      parkedMs: hostParkedFor(PRO_HOST),
    },
    credits: {
      remaining: state.credits.remaining,
      seenAt: state.credits.at ? iso(state.credits.at) : null,
      stale: state.credits.remaining !== null && left === null,
      reserve: creditReserve(),
      belowReserve: left !== null && left < creditReserve(),
      usedUp: left !== null && left <= 0,
    },
    background: { budgetPerHour: use.budget, spentLastHour: use.spent, resumesInMs: use.spent + CREDITS_PER_CALL > use.budget ? use.freeInMs : 0 },
    calls: { ...state.calls },
    endpoints,
    chains: CHAINS.map((c) => {
      const r = blockscoutRoute(c.id, 'interactive');
      const b = blockscoutRoute(c.id, 'background');
      const p = live(state.plan.get(c.id), now);
      return {
        chainId: c.id,
        name: c.name,
        publicHost: hostOf(c.blockscout),
        route: r.hops,
        available: r.available,
        confirmed: r.confirmed,
        kind: r.kind,
        reason: r.reason,
        note: r.note,
        background: { available: b.available, reason: b.reason },
        planBlocked: p ? { until: iso(p.until), plans: p.plans ?? [] } : null,
        calls: { ...(state.byChain.get(c.id) ?? { pro: 0, public: 0 }) },
      };
    }),
  };
}

/** One line on this process's Blockscout use, for CLI runs: requests per route and the credits estimate. */
export function blockscoutUsageLine(): string | null {
  const s = blockscoutStatus();
  if (!s.calls.pro && !s.calls.public && !s.calls.metadata) return null;
  const credits = s.credits.remaining !== null ? ` (about ${num(s.credits.remaining)} API credits left${s.credits.stale ? ', stale' : ''})` : '';
  return `blockscout requests this run: ${s.calls.public} to public instances, ${s.calls.pro} to ${PRO_HOST}${credits}${s.calls.metadata ? `, ${s.calls.metadata} to the metadata service` : ''}`;
}

/* ------------------------------------------------------------------------------------------------- discovery */

/**
 * Blockscout's API can enumerate verified contracts by language, which Etherscan's API cannot. It is a discovery
 * source only: canonical sources and metadata still come from Etherscan.
 */
export type BlockscoutContract = {
  address: string;
  name: string;
  compiler: string;
  language: string;
  balanceWei: string;
  verifiedAt: string;
};

/** A rate limit this short is waited out and the page asked again; a longer one ends the call. */
const RATE_RETRY_MS = 5_000;
/** Failures worth asking again a little later: upstream trouble and short rate limits, not refusals. */
const transient = (e: BlockscoutError) =>
  e.kind === 'network' ||
  e.kind === 'timeout' ||
  (e.kind === 'http' && !e.final && (e.status >= 500 || e.status === 200)) ||
  (e.kind === 'rate' && e.retryInMs !== null && e.retryInMs <= RATE_RETRY_MS);

/**
 * One page of the verified-contract listing (newest first). `cursor` is the previous page's next_page_params: the
 * public instance and PRO page the same way, so a cursor from one serves the other. Upstream trouble and short rate
 * limits are retried (4 attempts, the waits cut short by the signal); refusals (plan, key, challenge, credits) and long
 * rate limits are not.
 */
export async function listVerified(
  chainId: number,
  language: 'vyper' | 'solidity' | 'yul',
  cursor: Record<string, string> | null,
  opts: { priority?: BlockscoutPriority; signal?: AbortSignal } = {},
): Promise<{ items: BlockscoutContract[]; next: Record<string, string> | null; via: BlockscoutVia }> {
  const params: Record<string, string> = { filter: language };
  if (cursor) for (const [k, v] of Object.entries(cursor)) params[k] = String(v);
  let last: BlockscoutError | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await blockscoutGet(chainId, '/api/v2/smart-contracts', { params, timeoutMs: 60_000, priority: opts.priority, signal: opts.signal });
      if (r.status === 200 && r.body && Array.isArray(r.body.items)) {
        const items: BlockscoutContract[] = r.body.items.map((x: any) => ({
          address: String(x.address?.hash ?? '').toLowerCase(),
          name: x.address?.name ?? '',
          compiler: x.compiler_version ?? '',
          language: x.language ?? language,
          balanceWei: String(x.coin_balance ?? '0'),
          verifiedAt: x.verified_at ?? '',
        }));
        return { items, next: r.body.next_page_params ?? null, via: r.via };
      }
      throw new BlockscoutError(`${r.host} answered HTTP ${r.status} without a contract list`, 'http', { status: r.status, chainId, via: r.via, host: r.host });
    } catch (e) {
      if (!(e instanceof BlockscoutError) || !transient(e) || opts.signal?.aborted) throw e;
      last = e;
      if (attempt < 3) await pause(e.kind === 'rate' ? (e.retryInMs ?? 1_000) + 100 : 1500 * (attempt + 1), opts.signal);
    }
  }
  throw last!;
}
