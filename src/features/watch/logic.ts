/**
 * Pure logic for watchlists: intervals, alert rules, the watched query, discovery settings, webhook URLs and the
 * run-to-run diff. No database and no network: everything here is unit-tested directly (test/watch.test.ts).
 */
import { DEFAULT_CHAIN, chainIds, isChainId, parseChain } from '../../chains.ts';
import { httpError, type Query } from '../../core/registry.ts';
import { validateQuery } from '../../query/engine.ts';
import { sanitizeQuery } from '../../server/routes-core.ts';
import { canonicalJson } from '../../util/json.ts';
import { isPublicIp } from '../../util/safe-fetch.ts';
import { termLine } from '../../util/term.ts';

/* ------------------------------------------------------------------ limits */

export const MIN_INTERVAL_SEC = 5 * 60;
export const DEFAULT_INTERVAL_SEC = 6 * 3600;
export const MAX_INTERVAL_SEC = 30 * 86400;
/** Rows a watch run keeps (the query's own limit is replaced: a diff needs the whole list). */
export const WATCH_ROW_LIMIT = 5000;
/** Rows a stored baseline may hold (rows carried over from earlier runs included). */
export const BASELINE_MAX = 2 * WATCH_ROW_LIMIT;
export const MAX_WATCHLISTS = 200;
export const MAX_WEBHOOKS = 20;
export const MAX_WEBHOOKS_PER_WATCH = 10;
export const NAME_MAX = 120;
/** Alerts one run may store; the rest are counted in the run summary (a huge diff must not flood the inbox). */
export const MAX_ALERTS_PER_RUN = 500;
/** Alerts one webhook delivery carries; the payload says how many more the run raised (the inbox has them all). */
export const MAX_ALERTS_PER_DELIVERY = 200;
export const URL_MAX = 2000;

/**
 * A name a user gives (a watchlist, a webhook) as it is stored: every control character (C0, C1, DEL), zero-width and
 * bidi control character (U+202A-U+202E overrides and embeddings, U+2066-U+2069 isolates, marks) and line or
 * paragraph separator becomes a space (the core's termLine), runs of white space become one, and the ends are trimmed.
 * Names are shown in the web app (an override would reorder the text around it, even escaped), sent in webhook
 * payloads and printed by the CLI. A name prefilled from a shared link's label goes through the same rule.
 */
export const plainName = (s: string): string => termLine(s).replace(/\s+/g, ' ').trim();

/* ------------------------------------------------------------------ intervals */

const UNITS: Record<string, number> = { s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400, day: 86400, days: 86400, w: 604800 };

/**
 * An interval in seconds from 300, "300", "5m", "6h", "1d", "1h30m". Throws a 400 for anything else, or when it is
 * below `min` (default 5 minutes) or above 30 days.
 */
export function parseInterval(v: unknown, what = 'interval', min = MIN_INTERVAL_SEC): number {
  let sec: number;
  if (typeof v === 'number') sec = v;
  else if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) sec = Number(v.trim());
  else if (typeof v === 'string' && v.length <= 32) {
    const s = v.toLowerCase().replace(/\s+/g, '');
    const parts = [...s.matchAll(/(\d+(?:\.\d+)?)(days|day|sec|min|hr|s|m|h|d|w)/g)];
    if (!parts.length || parts.map((p) => p[0]).join('') !== s) throw httpError(400, `${what}: use seconds or a duration like 5m, 6h, 1d (got ${JSON.stringify(v.slice(0, 32))})`);
    sec = parts.reduce((n, p) => n + Number(p[1]) * UNITS[p[2]], 0);
  } else throw httpError(400, `${what}: use seconds or a duration like 5m, 6h, 1d`);
  if (!Number.isFinite(sec)) throw httpError(400, `${what}: not a number`);
  sec = Math.round(sec);
  if (sec < min) throw httpError(400, `${what}: at least ${formatInterval(min)} (got ${formatInterval(Math.max(0, sec))})`);
  if (sec > MAX_INTERVAL_SEC) throw httpError(400, `${what}: at most 30 days`);
  return sec;
}

/** 21600 -> "6h", 5400 -> "1h30m", 300 -> "5m". */
export function formatInterval(sec: number): string {
  let s = Math.max(0, Math.round(sec));
  const out: string[] = [];
  for (const [u, n] of [
    ['d', 86400],
    ['h', 3600],
    ['m', 60],
  ] as const) {
    if (s >= n) {
      out.push(`${Math.floor(s / n)}${u}`);
      s %= n;
    }
  }
  if (s || !out.length) out.push(`${s}s`);
  return out.join('');
}

/**
 * When a watchlist runs next: one interval after an ok run; after a failure sooner, so a passing outage does not
 * cost a whole interval (15 min, then 30, 60, ... doubling per failure in a row, never later than one interval).
 */
export function nextRunAt(finishedAt: number, intervalSec: number, failStreak: number): number {
  if (failStreak <= 0) return finishedAt + intervalSec;
  return finishedAt + Math.max(MIN_INTERVAL_SEC, Math.min(intervalSec, backoffSec(failStreak)));
}

/** The retry delay after `failStreak` failures in a row, before the interval caps it: 15 min, 30, 60, ... */
export const backoffSec = (failStreak: number): number => 15 * 60 * 2 ** Math.min(Math.max(1, failStreak) - 1, 10);

/* ------------------------------------------------------------------ alert rules */

export type Rules = {
  /** New-match alerts only for rows worth at least this much (USD). */
  minUsd: number;
  /**
   * Value-change alerts when a row moved at least this many percent from its reference value; null turns them off.
   * For drops the threshold is capped at MAX_DROP_PCT (a fall can be at most 100%), so a drain always alerts.
   */
  changePct: number | null;
  /** ...and only when the larger of the two values is at least this much (keeps $3 -> $9 out of the inbox). */
  changeMinUsd: number;
  /** Alert when a row leaves the list. */
  gone: boolean;
};

export const DEFAULT_RULES: Rules = Object.freeze({ minUsd: 0, changePct: 50, changeMinUsd: 1000, gone: true }) as Rules;

/** The drop a value-down alert needs is min(changePct, this): a changePct of 150 still alerts a pool drained to $0. */
export const MAX_DROP_PCT = 90;

/** A dollar amount: a number, or a string like "1,000", "$2.5k", "3m" (k, m, b suffixes). */
const usdNum = (v: unknown, what: string): number => {
  let n: unknown = v;
  if (typeof v === 'string') {
    const m = v
      .trim()
      .toLowerCase()
      .replace(/[,_\s$]/g, '')
      .match(/^(\d+(?:\.\d+)?)([kmb]?)$/);
    n = m ? Number(m[1]) * { '': 1, k: 1e3, m: 1e6, b: 1e9 }[m[2] as '' | 'k' | 'm' | 'b'] : Number.NaN;
  }
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1e15) throw httpError(400, `${what}: a dollar amount from 0 up (like 10000 or 10k)`);
  return n;
};

/**
 * Merge untrusted rule fields over `base` (the defaults when creating). Unknown fields are a 400. A field left out (or
 * '') keeps its value; minUsd and changeMinUsd set to null go back to their defaults; changePct null (or 0, "off")
 * turns value alerts off.
 */
export function normalizeRules(input: unknown, base: Rules = DEFAULT_RULES): Rules {
  const out: Rules = { ...base };
  if (input === undefined || input === null) return out;
  if (typeof input !== 'object' || Array.isArray(input)) throw httpError(400, 'rules must be an object');
  const r = input as Record<string, unknown>;
  const unknown = Object.keys(r).filter((k) => !['minUsd', 'changePct', 'changeMinUsd', 'gone'].includes(k));
  if (unknown.length) throw httpError(400, `rules: unknown field ${JSON.stringify(unknown[0].slice(0, 40))} (use minUsd, changePct, changeMinUsd, gone)`);
  if (r.minUsd === null) out.minUsd = DEFAULT_RULES.minUsd;
  else if (r.minUsd !== undefined && r.minUsd !== '') out.minUsd = usdNum(r.minUsd, 'rules.minUsd');
  if (r.changePct === null || r.changePct === false || r.changePct === 0 || r.changePct === '0' || r.changePct === 'off') out.changePct = null;
  else if (r.changePct !== undefined && r.changePct !== '') {
    const n = typeof r.changePct === 'string' ? Number(r.changePct.trim().replace(/%$/, '')) : r.changePct;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 1 || n > 100000) throw httpError(400, 'rules.changePct: a percentage from 1 to 100000, or null to turn value alerts off');
    out.changePct = n;
  }
  if (r.changeMinUsd === null) out.changeMinUsd = DEFAULT_RULES.changeMinUsd;
  else if (r.changeMinUsd !== undefined && r.changeMinUsd !== '') out.changeMinUsd = usdNum(r.changeMinUsd, 'rules.changeMinUsd');
  if (r.gone !== undefined) {
    if (typeof r.gone !== 'boolean') throw httpError(400, 'rules.gone must be true or false');
    out.gone = r.gone;
  }
  return out;
}

/* ------------------------------------------------------------------ the watched query */

/** Fields a stored watch query never keeps: runs value every chain at 'latest' with the watch row limit. */
const RUN_FIELDS = ['block', 'blocks', 'limit', 'minUsd'] as const;

/**
 * An untrusted query (an HTTP body, a CLI --query, a preset, or a QueryResult.query from the web app) as the Query a
 * watchlist runs. It goes through the very sanitizer POST /api/query uses (core fields with the same limits, every
 * registered condition's fields through its own sanitize(), unknown fields refused, nothing cut short), then
 * validateQuery. Runs always value at 'latest' with the watch row limit, so block, blocks and limit are not kept; a
 * minUsd is not a filter of a watch either (a row dipping under it would flap between gone and new) and is returned
 * separately, as the new-match threshold.
 */
export function sanitizeWatchQuery(b: unknown): { query: Query; minUsd: number | undefined } {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw httpError(400, 'query must be a JSON object');
  const body = { ...(b as Record<string, unknown>) };
  for (const k of ['block', 'blocks', 'limit'] as const) delete body[k];
  const q = sanitizeQuery(body);
  const minUsd = q.minUsd;
  for (const k of RUN_FIELDS) delete q[k];
  for (const k of Object.keys(q) as (keyof Query)[]) if (q[k] === undefined) delete q[k];
  if (!q.chains?.length) q.chains = [DEFAULT_CHAIN];
  const errs = validateQuery(q);
  if (errs.length) throw httpError(400, `query: ${errs.join('; ')}`);
  return { query: q, minUsd };
}

/**
 * The query a run executes: the stored one with the watch row limit, valued at 'latest' on every chain, or at the
 * given block on the chains `blocks` names (a run pins a chain to its head when 'latest' would reuse values older
 * than the watch interval).
 */
export function runnableQuery(stored: Query, blocks: Record<string, number> = {}): Query {
  const q: Query = { ...structuredClone(stored), block: 'latest', limit: WATCH_ROW_LIMIT };
  delete q.blocks;
  delete q.minUsd;
  const pinned = Object.entries(blocks).filter(([c, b]) => queryChainsOf(stored).includes(Number(c)) && Number.isSafeInteger(b) && b > 0);
  if (pinned.length) q.blocks = Object.fromEntries(pinned);
  return q;
}

/** A query's identity, independent of key order: two queries that sanitize to the same thing are the same watch. */
export const queryKey = (q: unknown): string => canonicalJson(q);

/** The chains a stored query searches (Ethereum when none are given). */
export function queryChainsOf(q: Query): number[] {
  return Array.isArray(q.chains) && q.chains.length ? [...new Set(q.chains.filter(isChainId))] : [DEFAULT_CHAIN];
}

/** A short human summary of a query: "vyper · 0.2.15 || 0.2.16 || 0.3.0 · vy:nonreentrant-shared-key". */
export function querySummary(q: Query): string {
  const parts: string[] = [];
  if (q.language) parts.push(q.language);
  if (q.compiler) parts.push(q.compiler);
  for (const f of q.features ?? []) parts.push(f);
  for (const i of q.inherits ?? []) parts.push(`inherits ${i}`);
  for (const l of q.libraries ?? []) parts.push(`${l.file}${l.version ? `@${l.version}` : ''}`);
  if (q.sourceRegex) parts.push(`source /${q.sourceRegex}/`);
  if (q.nameRegex) parts.push(`name /${q.nameRegex}/`);
  if (q.sameCodeAs) parts.push(`same code as ${q.sameCodeAs}`);
  const extra = Object.keys(q).filter((k) => !['chains', 'language', 'compiler', 'features', 'inherits', 'libraries', 'sourceRegex', 'nameRegex', 'sameCodeAs', 'sameCodeChain', 'includeProxies', 'value', 'tokenSelf', 'label'].includes(k));
  for (const k of extra) parts.push(k);
  return parts.join(' · ').slice(0, 300) || 'query';
}

/* ------------------------------------------------------------------ discovery settings */

export type Language = 'vyper' | 'solidity';
export type DiscoveryChain = {
  /** Scheduled discovery for this chain (off by default: it spends Etherscan calls). */
  enabled: boolean;
  languages: Language[];
  /** Minutes between scheduled runs. */
  everyMin: number;
  /** Blockscout pages of newest verified contracts per language and run (50 per page; Blockscout only). */
  maxPages: number;
  /** Known factories rescanned for new children per run (each costs one or more Etherscan calls). */
  maxFactories: number;
  /** Queued addresses fetched per run (about one Etherscan call each; clones are free). */
  maxFetch: number;
  /** Hard stop for the run: the process-wide Etherscan call counter may grow at most this much. */
  maxEtherscanCalls: number;
  /** Run the enabled watchlists on this chain afterwards. */
  runWatches: boolean;
};

export const DISCOVERY_DEFAULTS: DiscoveryChain = Object.freeze({
  enabled: false,
  languages: ['vyper'] as Language[],
  everyMin: 60,
  maxPages: 2,
  maxFactories: 10,
  maxFetch: 25,
  maxEtherscanCalls: 60,
  runWatches: true,
}) as DiscoveryChain;

export const DISCOVERY_LIMITS = Object.freeze({
  everyMin: [10, 7 * 24 * 60],
  maxPages: [1, 20],
  maxFactories: [0, 200],
  maxFetch: [0, 2000],
  maxEtherscanCalls: [0, 5000],
} as const);

const intIn = (v: unknown, what: string, [lo, hi]: readonly [number, number]): number => {
  const n = typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v.trim()) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < lo || n > hi) throw httpError(400, `${what}: a whole number from ${lo} to ${hi}`);
  return n;
};

/** Merge untrusted discovery settings for one chain over `base`. Unknown fields are a 400. */
export function normalizeDiscoveryChain(input: unknown, base: DiscoveryChain = DISCOVERY_DEFAULTS, where = 'discovery'): DiscoveryChain {
  if (input === undefined || input === null) return { ...base, languages: [...base.languages] };
  if (typeof input !== 'object' || Array.isArray(input)) throw httpError(400, `${where} must be an object`);
  const r = input as Record<string, unknown>;
  const known = Object.keys(DISCOVERY_DEFAULTS);
  const unknown = Object.keys(r).filter((k) => !known.includes(k));
  if (unknown.length) throw httpError(400, `${where}: unknown field ${JSON.stringify(unknown[0].slice(0, 40))} (known: ${known.join(', ')})`);
  const out: DiscoveryChain = { ...base, languages: [...base.languages] };
  for (const k of ['enabled', 'runWatches'] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== 'boolean') throw httpError(400, `${where}.${k} must be true or false`);
    out[k] = r[k] as boolean;
  }
  if (r.languages !== undefined) {
    const list = typeof r.languages === 'string' ? r.languages.split(',') : r.languages;
    if (!Array.isArray(list) || !list.length || list.length > 2) throw httpError(400, `${where}.languages: a list of "vyper" and/or "solidity"`);
    const langs = [...new Set(list.map((x) => (typeof x === 'string' ? x.trim().toLowerCase() : '')))];
    if (!langs.every((l) => l === 'vyper' || l === 'solidity')) throw httpError(400, `${where}.languages: a list of "vyper" and/or "solidity"`);
    out.languages = langs as Language[];
  }
  for (const k of ['everyMin', 'maxPages', 'maxFactories', 'maxFetch', 'maxEtherscanCalls'] as const) {
    if (r[k] !== undefined) out[k] = intIn(r[k], `${where}.${k}`, DISCOVERY_LIMITS[k]);
  }
  return out;
}

export type DiscoverySettings = { chains: Record<string, DiscoveryChain> };

/** Every chain's discovery settings (defaults for chains never configured), from the stored kv value. */
export function discoverySettings(stored: unknown): DiscoverySettings {
  const chains: Record<string, DiscoveryChain> = {};
  const src = stored && typeof stored === 'object' && !Array.isArray(stored) ? ((stored as { chains?: unknown }).chains ?? {}) : {};
  for (const id of chainIds()) {
    let c: DiscoveryChain;
    try {
      c = normalizeDiscoveryChain((src as Record<string, unknown>)[String(id)]);
    } catch {
      c = normalizeDiscoveryChain(undefined); // a stored value this version cannot read: defaults (off)
    }
    chains[String(id)] = c;
  }
  return { chains };
}

/** Apply a PUT body ({discovery: {chains: {"<chain id or name>": {...}}}}) to the current settings. */
export function updateDiscoverySettings(current: DiscoverySettings, body: unknown): DiscoverySettings {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Send {"discovery": {"chains": {"1": {"enabled": true}}}}');
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => k !== 'discovery');
  if (unknown.length) throw httpError(400, `settings: unknown field ${JSON.stringify(unknown[0].slice(0, 40))} (only "discovery")`);
  const d = b.discovery;
  if (d === undefined) return current;
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw httpError(400, 'discovery must be an object {"chains": {...}}');
  const dk = Object.keys(d).filter((k) => k !== 'chains');
  if (dk.length) throw httpError(400, `discovery: unknown field ${JSON.stringify(dk[0].slice(0, 40))} (only "chains")`);
  const chains = (d as { chains?: unknown }).chains;
  if (chains === undefined) return current;
  if (!chains || typeof chains !== 'object' || Array.isArray(chains)) throw httpError(400, 'discovery.chains must map chain ids to settings');
  const out: DiscoverySettings = { chains: { ...current.chains } };
  for (const [k, v] of Object.entries(chains).slice(0, 16)) {
    const id = String(parseChain(k));
    out.chains[id] = normalizeDiscoveryChain(v, current.chains[id] ?? DISCOVERY_DEFAULTS, `discovery.chains.${id}`);
  }
  return out;
}

/* ------------------------------------------------------------------ webhook URLs */

/** Name suffixes that never reach the public internet (RFC 6761, RFC 6762, RFC 8375, cloud metadata names). */
const NON_PUBLIC_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa', 'intranet', 'lan', 'corp', 'invalid', 'test', 'example'];

/** The URL's host as compared: brackets of an IPv6 literal and one trailing dot ("localhost.") removed, lower case. */
export function webhookHost(u: URL): string {
  return u.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

/** An IP literal (v4 dotted or v6), as opposed to a name. */
export const isIpLiteral = (host: string): boolean => /^[\d.]+$/.test(host) || host.includes(':');

/**
 * Check a webhook URL before storing it: https (plain http only when private targets are allowed, i.e. local
 * testing with BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1), no credentials, at most URL_MAX characters, and a host that can be
 * on the public internet: no private IP literal, no single-label name ("metadata", "intranet"), no reserved suffix
 * (localhost, .local, .internal, ...; a trailing dot changes nothing). This is the syntax half: the webhook code
 * also resolves the name once when it is saved (every answer must be public), and safeFetch checks and pins every
 * resolved address again at send time, which is the guard that counts.
 */
export function checkWebhookUrl(raw: unknown, opts: { allowPrivate: boolean }): string {
  if (typeof raw !== 'string' || !raw.trim()) throw httpError(400, 'url is required (https://...)');
  const s = raw.trim();
  if (s.length > URL_MAX) throw httpError(400, `url: at most ${URL_MAX} characters`);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw httpError(400, 'url: not a valid URL');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && opts.allowPrivate)) throw httpError(400, 'url: webhooks must use https');
  if (u.username || u.password) throw httpError(400, 'url: credentials in the URL are not allowed (put a token in the path instead)');
  if (u.hash) throw httpError(400, 'url: no #fragment');
  const host = webhookHost(u);
  if (!host) throw httpError(400, 'url: no host');
  if (!opts.allowPrivate) {
    if (isIpLiteral(host)) {
      if (!isPublicIp(host)) throw httpError(400, 'url: the address is not on the public internet');
    } else {
      if (!host.includes('.')) throw httpError(400, 'url: a single-label host name is not on the public internet');
      if (NON_PUBLIC_SUFFIXES.some((x) => host === x || host.endsWith(`.${x}`))) throw httpError(400, 'url: the host is not on the public internet');
    }
  }
  return u.toString();
}

/** The URL as listings show it: scheme, host and port, and the path's last 4 characters (paths often carry tokens). */
export function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    const p = `${u.pathname}${u.search}`;
    const tail = p.length > 1 ? `/…${p.slice(-4)}` : '';
    return `${u.protocol}//${u.host}${tail}`;
  } catch {
    return '(invalid URL)';
  }
}

/* ------------------------------------------------------------------ the diff */

/**
 * One row of a baseline as stored: [chainId, address, usd, referenceUsd, flags, referenceBlock, referenceParts,
 * heldRuns, heldBlock].
 *  - usd: the row's value at risk in the run that stored it;
 *  - referenceUsd: what value moves are measured from: the value at the last value alert, or the first sighting
 *    (replaced by a better measurement: see diffRuns);
 *  - flags: ROW_SETTLED (usd is a complete value), ROW_REF_SETTLED (the reference is), ROW_PENDING (seen under
 *    rules.minUsd while its value was incomplete: its new-match alert is still owed if a complete value passes),
 *    ROW_STALE (the valuation setup changed while the row was off the list: its reference is taken again, quietly,
 *    when it is next seen);
 *  - referenceBlock: the block the reference was taken at (null when not known). Two values taken at one block are
 *    the same on-chain state, so a difference between them is a better measurement, never a move;
 *  - referenceParts: which parts of the valuation answered for the reference, as a bitmask over the baseline's part
 *    list (values.ts valuationParts: bit 0 is the core's own valuation, then one bit per valuation adapter), or
 *    PARTS_UNKNOWN; null in rows stored before parts were recorded (then read from ROW_REF_SETTLED);
 *  - heldRuns, heldBlock: how many runs held a drop of this row past the threshold while the new value had the core
 *    part but lacked a part the reference had, and the block of the last held observation (a run at the same block is
 *    not another observation).
 * An incomplete value (a valuation adapter skipped the address, timed out or failed; a price source did not answer
 * for its own supply; a balance read got no answer) can only be too low: it is a lower bound of the real value.
 * Flags ROW_UNMEASURED and ROW_UNKNOWN_ALERTED follow a streak of drops that could not be measured at all (the core
 * part missing): see diffRuns.
 */
export type RunRow = [number, string, number, number, number, number | null, number | null, number, number | null];
export const ROW_SETTLED = 1;
export const ROW_REF_SETTLED = 2;
export const ROW_PENDING = 4;
export const ROW_STALE = 8;
/** The last observation of this row showed a drop past the threshold to a value without the core part (unmeasured). */
export const ROW_UNMEASURED = 16;
/** The value-unknown alert of the current unmeasured streak was raised (one per streak). */
export const ROW_UNKNOWN_ALERTED = 32;
/** Every flag a stored row may carry. */
const ROW_FLAGS = ROW_SETTLED | ROW_REF_SETTLED | ROW_PENDING | ROW_STALE | ROW_UNMEASURED | ROW_UNKNOWN_ALERTED;
/** The parts behind a value are not known (rows of an earlier version, a value the core says is incomplete although every part was stored meanwhile). */
export const PARTS_UNKNOWN = -1;
/** Bit 0 of a parts mask: the core's own valuation (balances, the major tokens, own supply). */
export const CORE_PART = 1;
/**
 * A drop past the threshold that is held because the new value lacks a valuation adapter's part alerts anyway (with
 * `held: true`) once this many runs, at different blocks, held it: a part that keeps not answering must not hide a
 * drain. A drop to a value without the core part is never alerted as a drop: after this many runs in a row at
 * different blocks it raises one 'value-unknown' alert instead (see diffRuns).
 */
export const HELD_ALERT_RUNS = 2;

const partsKnown = (p: number) => p >= 0;
/** The value has the core's own valuation (balances, the major tokens, own supply): without it nothing is measured. */
export const hasCorePart = (p: number): boolean => partsKnown(p) && (p & CORE_PART) !== 0;
/** A stored row still waits for another observation of a drop (held, or unmeasured): the next run comes sooner. */
export const rowHeldOpen = (r: RunRow): boolean => r[7] > 0 || (flagsOf(r) & ROW_UNMEASURED) !== 0;

/**
 * Whether a drop from a reference measured with the parts `ref` to a value measured with the parts `cur` is certain
 * (masks over the same part list; `full` has every part). An incomplete value is a lower bound, made of the parts
 * that answered plus whatever an unanswered core valuation still read (adapters that did not answer add nothing).
 * The value is monotone in its parts, so when the new value has the core and at least every part the reference had,
 * the value of the reference's parts fell at least as much as the total did. A complete new value is always certain.
 */
export function dropCertain(cur: number, ref: number, full: number): boolean {
  if (cur === full) return true;
  return partsKnown(cur) && partsKnown(ref) && (cur & CORE_PART) !== 0 && (ref & ~cur) === 0;
}

/** Whether a rise is certain: the reference had the core and every part the new value has (a complete reference always is). */
export function riseCertain(cur: number, ref: number, full: number): boolean {
  if (ref === full) return true;
  return partsKnown(cur) && partsKnown(ref) && (ref & CORE_PART) !== 0 && (cur & ~ref) === 0;
}

/** Whether `cur` is a better measurement than `ref`: it covers every part `ref` had, and more. */
function covers(cur: number, ref: number, full: number): boolean {
  if (cur === ref) return false;
  if (partsKnown(cur) && partsKnown(ref)) return (ref & ~cur) === 0;
  return cur === full;
}

/** The names of the parts missing from `mask` (none when it is complete or unknown). */
export function missingParts(mask: number, full: number, names: readonly string[] | undefined): string[] {
  if (!names || !partsKnown(mask) || mask === full) return [];
  return names.filter((_, i) => (full & (1 << i)) !== 0 && (mask & (1 << i)) === 0);
}

export type AlertKind = 'new-match' | 'value-up' | 'value-down' | 'value-unknown' | 'gone' | 'discovery' | 'error';
export const ALERT_KINDS: readonly AlertKind[] = Object.freeze(['new-match', 'value-up', 'value-down', 'value-unknown', 'gone', 'discovery', 'error']);

export type DiffAlert = {
  kind: 'new-match' | 'value-up' | 'value-down' | 'value-unknown' | 'gone';
  chainId: number;
  address: string;
  details: Record<string, unknown>;
};

export type CurRow = {
  chainId: number;
  address: string;
  usd: number;
  name?: string | null;
  match?: string | null;
  rank?: number;
  factory?: string | null;
  /**
   * Which parts of the valuation answered for this row (a bitmask over the part list, see DiffInput.full), or
   * PARTS_UNKNOWN. Default: from `settled` (every part, or unknown).
   */
  parts?: number;
  /** The value is complete (default true); false: a valuation part did not answer, so it is a lower bound. Used when `parts` is not given. */
  settled?: boolean;
  /** The block this row's chain was valued at in this run (null: not valued). */
  block?: number | null;
};

export type DiffInput = {
  /** The previous baseline, or null for the first run (it sets the baseline and raises nothing). */
  prev: RunRow[] | null;
  /** The previous list was cut at the row limit: the smallest value it kept (null when it was complete). */
  prevCutUsd?: number | null;
  /** The baseline never took in a complete list (every run since it was set was partial): it may miss matches. */
  prevPartial?: boolean;
  /** With prevPartial: rows ("<chainId>:<address>") first indexed after the previous run started, so certainly new. */
  indexedSince?: ReadonlySet<string>;
  /** This run, in rank order. */
  cur: CurRow[];
  rules: Rules;
  /** This list was cut at the row limit (more deployments matched than were kept). */
  curTruncated?: boolean;
  /** This list may be missing matches (a regex scan hit its budget): nothing is reported gone, unseen rows are kept. */
  curPartial?: boolean;
  /** The parts mask of a complete value: one bit per part of the valuation (default 1: one part). */
  full?: number;
  /** The names of the parts, bit by bit (for `missing` in alert details). */
  partNames?: readonly string[];
  /**
   * The valuation setup (value rules, adapters, price sources) differs from the one the baseline was measured under:
   * values are not comparable across it, so every reference is taken again, quietly (`revalued`).
   */
  revalue?: boolean;
};

export type DiffSummary = {
  baseline: boolean;
  new: number;
  gone: number;
  up: number;
  down: number;
  /** Changes near a row-limit cut (a row that only crossed the cut), counted but not alerted. */
  suppressed: number;
  /** New matches under rules.minUsd. */
  belowMin: number;
  /** Rows of the previous baseline kept although this run did not see them (partial or cut list). */
  carried: number;
  /** Rows of this run whose value is incomplete (a lower bound). */
  unsettled: number;
  /**
   * Drops past the threshold not certain this run: the new value lacks a part the reference had (or the core's own
   * valuation), so it may only look lower. The reference stays, unless HELD_ALERT_RUNS runs in a row held it.
   */
  heldDown: number;
  /** Held drops alerted anyway (`held: true`): HELD_ALERT_RUNS runs, at different blocks, held them. */
  heldAlerted: number;
  /**
   * Of the held drops, those to a value without the core part (the RPC did not answer a balance or supply read, or
   * the own supply had no price): the value was not measured at all, so they never count as a drop.
   */
  unmeasured: number;
  /** 'value-unknown' alerts raised: HELD_ALERT_RUNS runs in a row, at different blocks, could not measure a row whose drop was held. */
  unknown: number;
  /** Rises not alerted: the new value has a part the reference lacked, so the old value may only have looked lower. It moved up. */
  rebased: number;
  /** Values that differ from a reference taken at the same block (the same on-chain state): never alerted. */
  sameBlock: number;
  /** New rows under rules.minUsd with an incomplete value: their alert waits for a value that passes or is complete. */
  heldNew: number;
  /** Rows a partial previous list may only have missed (indexed before it ran): taken in without an alert. */
  filled: number;
  /** References taken again without an alert because the valuation setup changed (DiffInput.revalue, ROW_STALE). */
  revalued: number;
};

export const rowKey = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`;
const round2 = (n: number) => Math.round(n * 100) / 100;
const minOf = (xs: number[]) => xs.reduce((m, x) => (x < m ? x : m), Number.POSITIVE_INFINITY);
const flagsOf = (r: RunRow) => (Number.isInteger(r[4]) ? r[4] : 0);
const blockOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
/** A valid full mask: 1 to 2^31 - 1, every bit from 0 up set. */
const fullOf = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 0x7fffffff && (v & (v + 1)) === 0 ? v : 1);

/**
 * Compare this run with the previous baseline by (chain, address):
 *  - new-match: in this run, not in the baseline, worth at least rules.minUsd (none on the first run). A new row
 *    under minUsd whose value is incomplete is held (ROW_PENDING) until a value passes minUsd or is complete.
 *  - gone: in the baseline, not in this run (when rules.gone).
 *  - value-up / value-down: in both, moved at least rules.changePct percent (drops: at most MAX_DROP_PCT) from the
 *    row's reference value, with the larger value at least rules.changeMinUsd. Only moves that are certain alert,
 *    judged on the parts of the valuation that answered on each side (an incomplete value is a lower bound): a drop
 *    is certain when the new value has the core and every part the reference had (dropCertain), a rise when the
 *    reference had the core and every part the new value has (riseCertain); a complete value on the right side is
 *    always enough. A rise that is not certain moves the reference up without an alert (rebased). A drop that is not
 *    certain is held and the reference stays (heldDown). When the new value has the core part (only an adapter's part
 *    is missing), it alerts with `held: true` once HELD_ALERT_RUNS runs, at different blocks, held it (a part that
 *    keeps not answering must not hide a drain). When the new value lacks the core part (an RPC read got no answer,
 *    or the own supply had no price), nothing was measured: it is never alerted as a drop and never becomes the
 *    reference; after HELD_ALERT_RUNS such runs in a row at different blocks one 'value-unknown' alert says the value
 *    could not be measured (once per streak), and the drain alerts only once a value with the core part confirms it.
 *    Alerts about an incomplete value say `incomplete: true` and which parts were `missing`. Two values at the
 *    reference's block never alert (sameBlock): the better measurement becomes the reference. The reference resets to
 *    the current value when an alert fires, so a slow drift alerts once it adds up, and one move alerts once.
 *  - revalue (the valuation setup changed) and ROW_STALE rows: the reference is taken again, without an alert (a value
 *    without the core part is not taken: the row stays ROW_STALE until one with it comes).
 * Near a row-limit cut nothing is trusted: a row that only crossed a cut is counted as suppressed and, when it left,
 * carried over in the baseline (so its return is not reported as new). A partial list reports nothing as gone and
 * carries every unseen row over; after a partial baseline, rows indexed before the previous run are taken in silently
 * (filled), since that run may just have missed them. Returns the alerts, the new baseline (capped at BASELINE_MAX
 * rows, the most valuable kept), the smallest value this list kept when it was cut, and counts.
 */
export function diffRuns(input: DiffInput): { alerts: DiffAlert[]; rows: RunRow[]; cutUsd: number | null; summary: DiffSummary } {
  const { prev, cur, rules } = input;
  const full = fullOf(input.full);
  const summary: DiffSummary = {
    baseline: prev === null,
    new: 0,
    gone: 0,
    up: 0,
    down: 0,
    suppressed: 0,
    belowMin: 0,
    carried: 0,
    unsettled: 0,
    heldDown: 0,
    heldAlerted: 0,
    unmeasured: 0,
    unknown: 0,
    rebased: 0,
    sameBlock: 0,
    heldNew: 0,
    filled: 0,
    revalued: 0,
  };
  const alerts: DiffAlert[] = [];
  const rows: RunRow[] = [];
  const before = new Map<string, RunRow>();
  for (const r of prev ?? []) before.set(rowKey(r[0], r[1]), r);
  const prevCut = prev !== null && typeof input.prevCutUsd === 'number' && Number.isFinite(input.prevCutUsd) ? input.prevCutUsd : null;
  const usdOf = (r: CurRow) => (Number.isFinite(r.usd) ? Math.max(0, r.usd) : 0);
  const curCut = input.curTruncated && cur.length ? minOf(cur.map(usdOf)) : null;
  const dropPct = rules.changePct === null ? null : Math.min(rules.changePct, MAX_DROP_PCT);
  const seen = new Set<string>();
  /** A row's parts: as given (a mask within `full`, or unknown), else from `settled`. */
  const partsOf = (r: CurRow): number => {
    if (typeof r.parts === 'number' && Number.isInteger(r.parts)) return r.parts < 0 ? PARTS_UNKNOWN : r.parts & full;
    return r.settled === false ? PARTS_UNKNOWN : full;
  };
  /** The parts of a stored reference (rows of an earlier version: from ROW_REF_SETTLED). */
  const refPartsOf = (r: RunRow): number => {
    const p = r[6];
    if (typeof p === 'number' && Number.isInteger(p)) return p < 0 ? PARTS_UNKNOWN : p & full;
    return flagsOf(r) & ROW_REF_SETTLED ? full : PARTS_UNKNOWN;
  };
  const flagsFor = (parts: number, refParts: number, extra = 0) => (parts === full ? ROW_SETTLED : 0) | (refParts === full ? ROW_REF_SETTLED : 0) | extra;

  for (const r of cur) {
    const address = r.address.toLowerCase();
    const k = rowKey(r.chainId, address);
    if (seen.has(k)) continue;
    seen.add(k);
    const usd = usdOf(r);
    const parts = partsOf(r);
    const settled = parts === full;
    if (!settled) summary.unsettled++;
    const block = blockOf(r.block);
    const missing = missingParts(parts, full, input.partNames);
    const info = {
      name: typeof r.name === 'string' ? r.name.slice(0, NAME_MAX) : null,
      match: r.match ?? null,
      rank: r.rank ?? null,
      factory: r.factory ?? null,
      ...(settled ? {} : { incomplete: true, ...(missing.length ? { missing } : {}) }),
    };
    /** A row seen for the first time (its value is its reference). */
    const fresh = (pending = false): RunRow => [r.chainId, address, round2(usd), round2(usd), flagsFor(parts, parts, pending ? ROW_PENDING : 0), block, parts, 0, null];
    const old = before.get(k);
    if (prev === null) {
      rows.push(fresh());
      continue;
    }
    const pendingBefore = old !== undefined && (flagsOf(old) & ROW_PENDING) !== 0;
    if (!old || pendingBefore) {
      if (!old && prevCut !== null && usd <= prevCut) {
        summary.suppressed++; // may only have crossed the previous run's cut-off
        rows.push(fresh());
        continue;
      }
      if (!old && input.prevPartial && !input.indexedSince?.has(k)) {
        summary.filled++; // the partial previous list may only have missed it
        rows.push(fresh());
        continue;
      }
      if (usd < rules.minUsd) {
        if (!settled) {
          summary.heldNew++; // an incomplete value under the threshold: it may well be over it
          rows.push(fresh(true));
        } else {
          summary.belowMin++;
          rows.push(fresh());
        }
        continue;
      }
      summary.new++;
      alerts.push({ kind: 'new-match', chainId: r.chainId, address, details: { ...info, usd: round2(usd), ...(pendingBefore ? { heldSinceEarlierRun: true } : {}) } });
      rows.push(fresh());
      continue;
    }
    let ref = Number.isFinite(old[3]) ? old[3] : old[2];
    let refParts = refPartsOf(old);
    let refBlock = blockOf(old[5]);
    let heldRuns = Number.isInteger(old[7]) && old[7] > 0 ? old[7] : 0;
    let heldBlock = blockOf(old[8]);
    /** A streak of drops to values without the core part (ROW_UNMEASURED), and whether its value-unknown alert was raised. */
    let unmeasured = (flagsOf(old) & ROW_UNMEASURED) !== 0;
    let unknownAlerted = (flagsOf(old) & ROW_UNKNOWN_ALERTED) !== 0;
    let stale = false;
    /** The held streaks end (the value is back over the threshold, or a measurement settled it). */
    const endStreaks = () => {
      heldRuns = 0;
      heldBlock = null;
      unmeasured = false;
      unknownAlerted = false;
    };
    /** This value becomes the reference. */
    const rebase = () => {
      ref = usd;
      refParts = parts;
      refBlock = block;
      endStreaks();
    };
    if (input.revalue || flagsOf(old) & ROW_STALE) {
      // Measured under another valuation setup (adapters, price sources or value rules changed): not comparable. A
      // value without the core part measured nothing: the row stays stale until a value with it is taken.
      if (hasCorePart(parts)) {
        summary.revalued++;
        rebase();
      } else stale = true;
    } else if (rules.changePct !== null && dropPct !== null) {
      if (block !== null && refBlock !== null && block === refBlock) {
        // The same on-chain state measured again: a difference is a better (or worse) measurement, not a move. The
        // reference becomes the measurement with more parts (or, when neither covers the other's parts, the higher).
        if (round2(usd) !== round2(ref)) summary.sameBlock++;
        const neither = !covers(parts, refParts, full) && !covers(refParts, parts, full) && parts !== refParts;
        // A measurement without the core part never replaces one with it.
        const keepsCore = hasCorePart(parts) || !hasCorePart(refParts);
        if (covers(parts, refParts, full) || (neither && usd > ref && keepsCore)) {
          ref = usd;
          refParts = parts;
        }
      } else {
        const hi = Math.max(usd, ref);
        const pct = ref > 0 ? ((usd - ref) / ref) * 100 : usd > 0 ? Number.POSITIVE_INFINITY : 0;
        const big = hi >= rules.changeMinUsd && hi > 0;
        const rise = usd > ref && big && pct >= rules.changePct;
        const drop = usd < ref && big && -pct >= dropPct;
        const alert = (up: boolean, extra: Record<string, unknown> = {}) => {
          if (up) summary.up++;
          else summary.down++;
          alerts.push({
            kind: up ? 'value-up' : 'value-down',
            chainId: r.chainId,
            address,
            details: {
              ...info,
              usd: round2(usd),
              previousUsd: round2(old[2]),
              referenceUsd: round2(ref),
              referenceBlock: refBlock,
              changePct: Number.isFinite(pct) ? Math.round(pct * 10) / 10 : null,
              ...(refParts !== full ? { referenceIncomplete: true } : {}),
              ...extra,
            },
          });
        };
        if (rise) {
          // A rise that is not certain (the new value has a part the reference lacked) only re-bases.
          if (riseCertain(parts, refParts, full)) alert(true);
          else summary.rebased++;
          rebase();
        } else if (drop && dropCertain(parts, refParts, full)) {
          alert(false);
          rebase();
        } else if (drop) {
          summary.heldDown++;
          const another = block === null || block !== heldBlock;
          if (hasCorePart(parts)) {
            // Measured, without a part the reference had (an adapter did not answer): a lower bound past the threshold.
            unmeasured = false;
            unknownAlerted = false;
            if (another) {
              heldRuns++;
              heldBlock = block;
            }
            if (heldRuns >= HELD_ALERT_RUNS) {
              // The value stayed past the threshold below the reference for HELD_ALERT_RUNS runs, each time without a
              // part the reference had: alert, saying so, rather than hold a possible drain forever.
              summary.heldAlerted++;
              alert(false, { held: true, heldRuns });
              rebase();
            }
          } else {
            // Not measured: the core's reads or its own-supply price did not answer, so this is no observation of a
            // drain (an unanswered balance read is not a zero balance). The reference stays; after HELD_ALERT_RUNS
            // such runs in a row, one alert says the value cannot be measured.
            summary.unmeasured++;
            if (another) {
              if (unmeasured && !unknownAlerted) {
                summary.unknown++;
                unknownAlerted = true;
                alerts.push({
                  kind: 'value-unknown',
                  chainId: r.chainId,
                  address,
                  details: {
                    ...info,
                    usd: round2(usd),
                    previousUsd: round2(old[2]),
                    referenceUsd: round2(ref),
                    referenceBlock: refBlock,
                    runs: HELD_ALERT_RUNS,
                  },
                });
              }
              unmeasured = true;
              heldBlock = block;
            }
          }
        } else {
          endStreaks();
          // A value that moved up (under the threshold) and covers more parts than the reference measures the row
          // better: it becomes the reference.
          if (usd > ref && covers(parts, refParts, full)) rebase();
        }
      }
    }
    const streak = (stale ? ROW_STALE : 0) | (unmeasured ? ROW_UNMEASURED : 0) | (unknownAlerted ? ROW_UNKNOWN_ALERTED : 0);
    rows.push([r.chainId, address, round2(usd), round2(ref), flagsFor(parts, refParts, streak), refBlock, refParts, heldRuns, heldBlock]);
  }

  if (prev !== null) {
    for (const [k, old] of before) {
      if (seen.has(k)) continue;
      // Kept although not seen: under a new valuation setup its reference is taken again when it is next seen.
      const carry = (): RunRow => (input.revalue ? [old[0], old[1], old[2], old[3], (flagsOf(old) & ~(ROW_UNMEASURED | ROW_UNKNOWN_ALERTED)) | ROW_STALE, old[5], old[6], 0, null] : old);
      if (input.curPartial) {
        rows.push(carry());
        summary.carried++;
        continue;
      }
      if (curCut !== null && old[2] <= curCut) {
        summary.suppressed++; // may only have dropped below this run's cut-off
        rows.push(carry());
        summary.carried++;
        continue;
      }
      if (flagsOf(old) & ROW_PENDING) continue; // never announced as new, so not announced as gone either
      if (!rules.gone) continue;
      summary.gone++;
      alerts.push({ kind: 'gone', chainId: old[0], address: old[1], details: { previousUsd: round2(old[2]) } });
    }
  }
  if (rows.length > BASELINE_MAX) {
    rows.sort((a, b) => b[2] - a[2]);
    rows.length = BASELINE_MAX;
  }
  return { alerts, rows, cutUsd: curCut === null ? null : round2(curCut), summary };
}

/**
 * The alerts one run stores, always most important first: new matches by value, then value moves by size, then
 * values that could not be measured by the value at stake, then rows that left by their last value (ties keep the
 * diff's order: rank). At most `max`; returns the kept alerts and how many were dropped.
 */
export function capAlerts<T extends { kind: string; details: Record<string, unknown> }>(alerts: T[], max = MAX_ALERTS_PER_RUN): { kept: T[]; dropped: number } {
  const rank = (a: T) => (a.kind === 'new-match' ? 0 : a.kind === 'value-up' || a.kind === 'value-down' ? 1 : a.kind === 'value-unknown' ? 2 : 3);
  const weight = (a: T) => {
    const d = a.details;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    if (a.kind === 'new-match') return n(d.usd);
    if (a.kind === 'gone') return n(d.previousUsd);
    if (a.kind === 'value-unknown') return n(d.referenceUsd);
    return Math.abs(n(d.usd) - n(d.referenceUsd));
  };
  const kept = alerts
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a) - rank(y.a) || weight(y.a) - weight(x.a) || x.i - y.i)
    .slice(0, max)
    .map((x) => x.a);
  return { kept, dropped: alerts.length - kept.length };
}

/** A row of a stored baseline, read defensively (null when it is not one). */
function readRow(r: unknown): RunRow | null {
  if (!Array.isArray(r) || typeof r[0] !== 'number' || typeof r[1] !== 'string' || typeof r[2] !== 'number') return null;
  const parts = Number.isInteger(r[6]) && r[6] >= PARTS_UNKNOWN && r[6] <= 0x7fffffff ? (r[6] as number) : null;
  const held = Number.isInteger(r[7]) && r[7] > 0 ? Math.min(r[7] as number, 1000) : 0;
  return [r[0], r[1].toLowerCase(), r[2], typeof r[3] === 'number' ? r[3] : r[2], Number.isInteger(r[4]) ? r[4] & ROW_FLAGS : 0, blockOf(r[5]), parts, held, blockOf(r[8])];
}

const readRows = (v: unknown[]): RunRow[] => v.map(readRow).filter((r): r is RunRow => r !== null);

/**
 * Parse a stored baseline's rows defensively (a corrupt value is treated as no baseline, so the next run sets a new
 * one). Rows stored before flags existed ([chain, address, usd, ref]) count as incomplete values with an unknown block:
 * a rise from them re-bases quietly, a drop to a complete value still alerts. Rows stored before parts were recorded
 * have null parts (read from ROW_REF_SETTLED).
 */
export function parseRows(s: string | null | undefined): RunRow[] | null {
  const b = parseBaseline(s);
  return b ? b.rows : null;
}

/** A stored baseline: its rows, the part list their masks index, and the valuation setup they were measured under. */
export type Baseline = {
  rows: RunRow[];
  /** The parts of the valuation, bit by bit (values.ts valuationParts); null in baselines of an earlier version. */
  parts: string[] | null;
  /** The valuation setup (values.ts valuationSignature); null in baselines of an earlier version. */
  sig: string | null;
};

/**
 * A stored baseline: `{"v": 2, "parts": [...], "sig": "...", "rows": [...]}`, or a bare array of rows (an earlier
 * version: no parts, no setup recorded, so its values count as measured under another setup). Null when it is
 * neither (a corrupt value: the next run sets a new baseline).
 */
export function parseBaseline(s: string | null | undefined): Baseline | null {
  if (!s) return null;
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    return null;
  }
  if (Array.isArray(v)) return { rows: readRows(v), parts: null, sig: null };
  if (!v || typeof v !== 'object') return null;
  const o = v as { v?: unknown; parts?: unknown; sig?: unknown; rows?: unknown };
  if (o.v !== 2 || !Array.isArray(o.rows)) return null;
  const parts = Array.isArray(o.parts) && o.parts.length >= 1 && o.parts.length <= 31 && o.parts.every((p) => typeof p === 'string' && p.length <= 80) ? (o.parts as string[]) : null;
  return { rows: readRows(o.rows), parts, sig: typeof o.sig === 'string' && o.sig.length <= 4000 ? o.sig : null };
}

/** The JSON a baseline is stored as (see parseBaseline). */
export const baselineJson = (b: { rows: RunRow[]; parts: readonly string[]; sig: string }): string => JSON.stringify({ v: 2, parts: b.parts, sig: b.sig, rows: b.rows });
