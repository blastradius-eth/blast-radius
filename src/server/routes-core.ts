import fs from 'node:fs';
import path from 'node:path';
import { CHAINS, DEFAULT_CHAIN, getChain, parseChain, parseChains } from '../chains.ts';
import { errText, redact } from '../config.ts';
import { log } from '../util/log.ts';
import { changeKey, dbFile, getBlob, getContract, getCursor, isDbOpen, stmt } from '../db/db.ts';
import { changeAwareMemo } from '../util/memo.ts';
import { countIndex, countIndexInWorker } from './index-counts.ts';
import { conditionFields, readCommitment, runQuery, toCsv, unknownQueryFields, type Query, type QueryProgress } from '../query/engine.ts';
import { PRESETS } from '../query/presets.ts';
import { CODE_FEATURES } from '../analyze/features.ts';
import { REGEX_LIMITS } from '../query/regex.ts';
import { blockscoutCursor } from '../ingest/discover.ts';
import { blockscoutRoute } from '../sources/blockscout.ts';
import { sourcifyEnabled, sourcifyListBlocked, sourcifySupports } from '../sources/sourcify.ts';
import { sourcifyDiscoveryState } from '../ingest/sourcify.ts';
import { fetchAddresses } from '../ingest/fetch.ts';
import { getReplay, listReplays } from '../replay/replays.ts';
import { storedValuation, valueChain } from '../value/valuation.ts';
import { cancelJob, getJob, jobTypesInfo, listJobs, submitJob } from '../core/jobs.ts';
import { featureFilter, loadedFeatures } from '../core/features.ts';
import { servicesInfo } from '../core/services.ts';
import {
  REQUEST_OPTION_KEYS,
  conditions,
  declaredFields,
  httpError,
  ownerOf,
  registerRoutes,
  resultEnrichers,
  routes,
  valuationAdapters,
  type Ctx,
  type ServerInfo,
} from '../core/registry.ts';
import { costExempt, ipKey, takeBudget } from './security.ts';

/**
 * Every core endpoint, registered like any feature's routes. The shapes are the ones the web app has always used;
 * jobs, web modules and the extension listing are new.
 */

const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

/** A chain from a request field (id, key or alias); absent means Ethereum. Unknown chains are a 400. */
export const chainParam = (v: unknown): number => {
  if (v === undefined || v === null || v === '') return DEFAULT_CHAIN;
  if (typeof v !== 'string' && typeof v !== 'number') throw httpError(400, 'chain must be a chain id or name');
  return parseChain(v);
};

/** chains: a list of chain ids or names, a comma string, or "all". An explicit empty list is left for the engine to reject. */
function sanitizeChains(v: unknown): number[] | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'string') return parseChains(v.slice(0, 200));
  if (typeof v === 'number') return parseChains(v);
  if (Array.isArray(v)) return parseChains(v.slice(0, 16).filter((x): x is string | number => typeof x === 'string' || typeof x === 'number'));
  throw httpError(400, 'chains must be a list of chain ids or names, or "all"');
}

/** blocks: {"<chain id or name>": number | "latest"}, keyed by chain id after this. Values are checked by the engine. */
function sanitizeBlocks(v: unknown): Query['blocks'] {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw httpError(400, 'blocks must map chain ids to a block number or "latest"');
  const out: Record<string, number | 'latest'> = {};
  for (const [k, x] of Object.entries(v).slice(0, 16)) {
    out[String(parseChain(k))] =
      x === 'latest' || x === '' || x === null ? 'latest' : typeof x === 'number' ? x : typeof x === 'string' ? Number(x.replace(/[,_\s]/g, '')) : Number.NaN;
  }
  return out;
}

/**
 * Size limits of the condition fields POST /api/query accepts. A field past its limit is a 400 that names the limit,
 * never cut short: a truncated range or a dropped AND-condition would silently widen the list. The web form applies
 * the same limits (web/views/search.js).
 */
export const QUERY_LIMITS = Object.freeze({
  compiler: 200,
  features: { items: 20, length: 100 },
  inherits: { items: 20, length: 300 },
  libraries: { items: 10, file: 200, version: 100, lib: 100 },
});

/**
 * An untrusted POST /api/query body as a Query: core fields here, registered conditions' fields via their sanitize().
 * Any other top-level field is a 400 (a misspelled or unloaded condition must never silently widen the list), and
 * so is a condition the sanitizer cannot take as sent: a limit outside 1-5000, a regex longer than REGEX_LIMITS, a
 * field past QUERY_LIMITS, a list item that is not a string, a library condition without a file, an unknown language
 * or an invalid sameCodeAs. Request options (allowPartial) are read by the route, not put in the Query.
 */
export function sanitizeQuery(b: any): Query {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw httpError(400, 'Send the query as a JSON object');
  const unknown = unknownQueryFields(b, REQUEST_OPTION_KEYS);
  if (unknown.length)
    throw httpError(
      400,
      `Unknown query field${unknown.length > 1 ? 's' : ''} ${unknown
        .slice(0, 5)
        .map((k) => JSON.stringify(k.slice(0, 60)))
        .join(', ')}: no core field or registered condition uses ${unknown.length > 1 ? 'them' : 'it'} (GET /api/features lists the conditions).`,
    );
  const present = (v: unknown) => v !== undefined && v !== null && v !== '';
  const str = (v: unknown, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  /** A condition string: trimmed, never cut (too long is a 400 naming the limit). */
  const cond = (what: string, v: unknown, max: number): string | undefined => {
    if (!present(v)) return undefined;
    if (typeof v !== 'string') throw httpError(400, `${what}: must be a string`);
    const t = v.trim();
    if (t.length > max) throw httpError(400, `${what}: at most ${max} characters (got ${t.length})`);
    return t || undefined;
  };
  // Regexes are never truncated (that would change their meaning): too long is a 400.
  const re = (k: 'sourceRegex' | 'nameRegex', max: number) => cond(k, b[k], max);
  /** A list of condition strings (each one must hold): at most `items`, each at most `length` characters. */
  const list = (k: 'features' | 'inherits', lim: { items: number; length: number }): string[] | undefined => {
    const v = b[k];
    if (!present(v)) return undefined;
    if (!Array.isArray(v)) throw httpError(400, `${k}: must be a list of strings`);
    const out = v.map((x, i) => cond(`${k}[${i}]`, x, lim.length)).filter((x): x is string => !!x);
    if (out.length > lim.items) throw httpError(400, `${k}: at most ${lim.items} conditions (got ${out.length})`);
    return out.length ? out : undefined;
  };
  const libraries = (): Query['libraries'] => {
    const v = b.libraries;
    if (!present(v)) return undefined;
    if (!Array.isArray(v)) throw httpError(400, 'libraries: must be a list of {file, version?, lib?}');
    const L = QUERY_LIMITS.libraries;
    const out = v.map((l: any, i: number) => {
      if (!l || typeof l !== 'object' || Array.isArray(l)) throw httpError(400, `libraries[${i}]: must be an object {file, version?, lib?}`);
      const file = cond(`libraries[${i}].file`, l.file, L.file);
      if (!file) throw httpError(400, `libraries[${i}]: file is required`);
      return { lib: cond(`libraries[${i}].lib`, l.lib, L.lib), file, version: cond(`libraries[${i}].version`, l.version, L.version) };
    });
    if (out.length > L.items) throw httpError(400, `libraries: at most ${L.items} conditions (got ${out.length})`);
    return out.length ? out : undefined;
  };
  if (present(b.language) && b.language !== 'vyper' && b.language !== 'solidity') throw httpError(400, 'language must be "vyper" or "solidity"');
  if (present(b.sameCodeAs) && !(typeof b.sameCodeAs === 'string' && isAddr(b.sameCodeAs.trim()))) throw httpError(400, 'sameCodeAs: not a 0x address');
  let limit = 500;
  if (present(b.limit)) {
    limit = typeof b.limit === 'number' || typeof b.limit === 'string' ? Number(b.limit) : Number.NaN;
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= 5000)) throw httpError(400, 'limit must be a whole number from 1 to 5000');
  }
  let minUsd: number | undefined;
  if (present(b.minUsd)) {
    minUsd = typeof b.minUsd === 'number' || typeof b.minUsd === 'string' ? Number(b.minUsd) : Number.NaN;
    if (!(Number.isFinite(minUsd) && minUsd >= 0)) throw httpError(400, 'minUsd must be a number of at least 0');
    if (minUsd === 0) minUsd = undefined;
  }
  const q: Query = {
    chains: sanitizeChains(b.chains),
    blocks: sanitizeBlocks(b.blocks),
    language: b.language === 'vyper' || b.language === 'solidity' ? b.language : undefined,
    compiler: cond('compiler', b.compiler, QUERY_LIMITS.compiler),
    features: list('features', QUERY_LIMITS.features),
    inherits: list('inherits', QUERY_LIMITS.inherits),
    libraries: libraries(),
    sourceRegex: re('sourceRegex', REGEX_LIMITS.source),
    nameRegex: re('nameRegex', REGEX_LIMITS.name),
    sameCodeAs: typeof b.sameCodeAs === 'string' && isAddr(b.sameCodeAs.trim()) ? b.sameCodeAs.trim() : undefined,
    sameCodeChain: b.sameCodeChain === undefined || b.sameCodeChain === null || b.sameCodeChain === '' ? undefined : chainParam(b.sameCodeChain),
    includeProxies: b.includeProxies !== false,
    block: b.block === 'latest' || b.block === undefined || b.block === null || b.block === '' ? 'latest' : Number(b.block),
    minUsd,
    limit,
    value: b.value !== false,
    tokenSelf: b.tokenSelf === false ? false : undefined,
    label: str(b.label, 120),
  };
  if (q.block !== 'latest' && (!Number.isInteger(q.block) || (q.block as number) < 0)) throw httpError(400, 'block must be "latest" or a block number');
  Object.assign(q, conditionFields(b));
  return q;
}

/** Statuses of a row whose code (and source, if verified) are not fetched yet: indexing it now is what it needs. */
const UNFETCHED = new Set(['queued', 'fetching', 'error']);

/**
 * What the index knows about one contract. Besides the row: `fetched` (false while it is queued, being fetched, or
 * its fetch failed: indexing it now fetches it), `implementationName` (the name of the code a proxy or clone runs),
 * `valuation` (the stored valuation at the newest block, adapters merged in, as a query shows it) and, when `block`
 * is given, `valuationAt` (the stored valuation at exactly that block, or null).
 */
export function contractDetail(chainId: number, addr: string, opts: { block?: number } = {}) {
  const a = addr.toLowerCase();
  const c = getContract(chainId, a);
  if (!c) return null;
  const features = (stmt('SELECT feature FROM features WHERE chain_id = ? AND address = ? ORDER BY feature').all(chainId, a) as { feature: string }[]).map((f) => f.feature);
  const files = stmt('SELECT path, hash, lib, lib_file, lib_version FROM files WHERE chain_id = ? AND address = ? ORDER BY path').all(chainId, a);
  const clones = (stmt('SELECT COUNT(*) n FROM contracts WHERE chain_id = ? AND implementation = ?').get(chainId, a) as { n: number }).n;
  // The same verified source: identical files, or the same files up to line endings and file names (source_fingerprint).
  const fp = c.source_fingerprint ?? null;
  const sameSource = c.sources_hash
    ? (
        (fp
          ? stmt('SELECT COUNT(*) n FROM contracts WHERE chain_id = ? AND (sources_hash = ? OR source_fingerprint = ?)').get(chainId, c.sources_hash, fp)
          : stmt('SELECT COUNT(*) n FROM contracts WHERE chain_id = ? AND sources_hash = ?').get(chainId, c.sources_hash)) as { n: number }
      ).n - 1
    : 0;
  const factory = stmt('SELECT factory, block FROM deployments WHERE chain_id = ? AND child = ?').get(chainId, a) ?? null;
  const children = (stmt('SELECT COUNT(*) n FROM deployments WHERE chain_id = ? AND factory = ?').get(chainId, a) as { n: number }).n;
  const implementationName = c.implementation
    ? ((stmt('SELECT name FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, c.implementation) as { name: string | null } | undefined)?.name ?? null)
    : null;
  // The newest-block valuation with the valuation adapters' cached answers merged in, as a query shows it.
  const valuation = storedValuation(chainId, a);
  return {
    ...c,
    chainId,
    explorerUrl: `${getChain(chainId).explorer}/address/${a}`,
    fetched: !UNFETCHED.has(c.status),
    implementationName,
    features,
    files,
    clones,
    sameSource,
    factory,
    children,
    valuation,
    ...(opts.block !== undefined ? { valuationAt: storedValuation(chainId, a, opts.block) } : {}),
  };
}

/** Discovery progress per language on one chain. */
function discoveryState(chainId: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of ['vyper', 'solidity']) {
    const cur = getCursor(blockscoutCursor(chainId, l));
    out[l] = cur === null ? 'not started' : cur === '"done"' ? 'complete' : 'in progress';
  }
  return out;
}

/**
 * How discovery reaches a chain right now (the Blockscout client's route for background work, as the ingest job runs
 * it; no network): whether it can, through which host ('public' instance or the 'pro' API), whether the key's plan is
 * confirmed for it (false on a chain the free plan lacks until PRO has answered for it), and why not.
 */
function blockscoutView(chainId: number) {
  const r = blockscoutRoute(chainId, 'background');
  return { available: r.available, confirmed: r.confirmed, via: r.via, host: r.host, kind: r.kind, reason: r.reason, note: r.note };
}

/**
 * Discovery through Sourcify's keyless listing on one chain (no network): whether Sourcify serves the chain and is
 * turned on, why a listing page would be refused right now (its daily listing budget, the breaker; null when it would
 * go), the walk's cursors (newestMark: the highest matchId a finished newest walk covered; resumeAfter: where an
 * unfinished one continues; backfill: the lowest matchId backfill reached, or 'done'), and the contracts waiting for a
 * Sourcify check.
 */
function sourcifyView(chainId: number, pending: number) {
  const supported = sourcifySupports(chainId);
  const enabled = sourcifyEnabled();
  const state = supported ? sourcifyDiscoveryState(chainId) : { newestMark: null, resumeAfter: null, backfill: null };
  return {
    supported,
    enabled,
    blocked: supported && enabled ? sourcifyListBlocked('newest') : null,
    newestMark: state.newestMark,
    resumeAfter: state.resumeAfter,
    backfill: state.backfill,
    pending: supported ? pending : 0,
  };
}

/**
 * Counts that took at least this long (ms) are counted again in the worker thread rather than on the server's thread
 * (BLAST_COUNTS_EXPENSIVE_MS, default 200; 0 sends every count but the first to the worker). The first count after a
 * start, and every due count for 5 minutes after the worker failed, are made on the server's thread all the same.
 */
function countsExpensiveMs(): number {
  const v = process.env.BLAST_COUNTS_EXPENSIVE_MS;
  const n = Number(v);
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : 200;
}

/**
 * The index's counts behind GET /api/chains and GET /api/stats (countIndex() in index-counts.ts). Whole-table counts:
 * on the public server's 2.4 GB index they take about a second, which would hold the event loop that long, so every
 * other request (a page's scripts included) would wait behind them. They are kept while the index is unchanged; while
 * it changes (jobs write all the time), a large index is counted again at most about every 20 s, in a worker thread
 * (countIndexInWorker), and every answer meanwhile uses the counts kept until then (see changeAwareMemo). A small
 * index (the tests) is counted again at once, here; so is one in memory. While the worker is broken (for 5 minutes
 * after it failed), a large one is counted here once due, as before the worker. The first count after a start is made
 * here too. Everything else in those answers (routes, budgets, cursors,
 * switches) is read fresh on every request.
 */
const indexCounts = changeAwareMemo(() => countIndex(), {
  key: changeKey,
  expensiveMs: countsExpensiveMs(),
  background: () => {
    const file = dbFile();
    if (!file) return null;
    return countIndexInWorker(file).catch((e: unknown) => {
      // changeAwareMemo then counts on this thread for the next 5 minutes, as before the worker, and tries it again.
      log.warn(`index counts: the counting worker failed, counting on the server's thread for now: ${redact(errText(e))}`);
      throw e;
    });
  },
});

/**
 * indexCounts(), and from the first call on a timer that keeps the counts at most about a minute behind the index
 * while it changes and nobody asks: a reader after a quiet spell (the collection tick, every 10 minutes; the first
 * visitor of the morning) would otherwise get the counts kept since the last reader, from before that spell. It only
 * starts a count in the worker (never on the server's thread), at most once a minute, and only while the index
 * changes; it never keeps the process alive.
 */
let countsRefresher: NodeJS.Timeout | null = null;
function keptCounts() {
  if (!countsRefresher) {
    countsRefresher = setInterval(() => {
      try {
        if (isDbOpen()) indexCounts.refresh(60_000);
      } catch {
        /* the database went away meanwhile (tests, tools): the next reader counts */
      }
    }, 15_000);
    countsRefresher.unref();
  }
  return indexCounts();
}

/**
 * An answer built from indexCounts(), with how long the last count of the index took (Server-Timing: counts;dur=MS).
 * A kept answer comes back in a few ms, so its own time no longer shows how heavy the index has grown; the server's
 * collection tick reads this instead to decide whether to pause its listing walks.
 */
function sendCounted(ctx: Ctx, body: unknown) {
  const ms = indexCounts.lastMs();
  ctx.send(200, body, undefined, ms === null ? {} : { 'server-timing': `counts;dur=${ms.toFixed(1)}` });
}

/**
 * Every registry chain with what the index holds for it: counts by language, rows per status (`byStatus`: clone,
 * unverified, nocode, error, queued, ...) and `proxies` (proxies and clones linked to an implementation). `discovery`
 * is the registry's word on the keyless public instance; `blockscout` is the route Blockscout discovery takes right
 * now, and `sourcify` the keyless Sourcify listing's state (every chain Sourcify serves, every language).
 */
export function chainsInfo() {
  const counts = keptCounts();
  return CHAINS.map((c) => {
    const cov = counts.coverage[String(c.id)];
    const st = counts.status.get(c.id);
    return {
      id: c.id,
      key: c.key,
      name: c.name,
      short: c.short,
      aliases: c.aliases,
      explorer: c.explorer,
      nativeSymbol: c.native.symbol,
      etherscan: c.etherscan,
      discovery: c.discovery,
      blockscout: blockscoutView(c.id),
      sourcify: sourcifyView(c.id, counts.pendingSourcify.get(c.id) ?? 0),
      discoveryProgress: discoveryState(c.id),
      indexed: cov?.indexed ?? 0,
      verified: cov?.verified ?? 0,
      byLanguage: { ...cov?.byLanguage },
      queued: counts.queued.get(c.id) ?? 0,
      byStatus: { ...st?.byStatus },
      proxies: st?.proxies ?? 0,
    };
  });
}

/**
 * Top-level fields describe Ethereum (what the current web app shows); byChain covers every chain. Ethereum's counts
 * are its entries in the every-chain counts (the same rows, counted once for both answers).
 */
export function stats() {
  const chainId = DEFAULT_CHAIN;
  const counts = keptCounts();
  const cov = counts.coverage[String(chainId)];
  const st = counts.status.get(chainId);
  const byChain = Object.fromEntries(
    chainsInfo().map((c) => [
      String(c.id),
      { name: c.name, indexed: c.indexed, verified: c.verified, byLanguage: c.byLanguage, queued: c.queued, byStatus: c.byStatus, proxies: c.proxies, discovery: c.discoveryProgress },
    ]),
  );
  return {
    chainId,
    indexed: cov?.indexed ?? 0,
    verified: cov?.verified ?? 0,
    byLanguage: { ...cov?.byLanguage },
    byStatus: { ...st?.byStatus },
    proxies: st?.proxies ?? 0,
    factoriesScanned: counts.factoriesScanned,
    lastFetchedAt: counts.lastFetchedAt,
    discovery: discoveryState(chainId),
    replays: counts.replays.slice(),
    byChain,
  };
}

function contractFile(chainId: number, addr: string, filePath: string): string {
  const row = stmt('SELECT hash FROM files WHERE chain_id = ? AND address = ? AND path = ?').get(chainId, addr.toLowerCase(), filePath) as { hash: string } | undefined;
  if (!row || !row.hash) throw httpError(404, 'File not found');
  return getBlob(row.hash) ?? '';
}

const WEB_MODULE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.js$/;

/**
 * Browser modules in <web>/features/*.js, as URL paths, sorted. Only plain files directly in that folder (no
 * subfolders, no symlinks, no dotfiles). A module named after a backend feature is left out when BLAST_FEATURES
 * excludes that feature or the feature failed to load.
 */
export function webModules(webDir: string): string[] {
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(path.join(webDir, 'features'), { withFileTypes: true })
      .filter((d) => d.isFile() && WEB_MODULE.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
  const only = featureFilter();
  const failed = new Set(loadedFeatures().filter((f) => !f.ok).map((f) => f.name));
  return names
    .filter((n) => {
      const base = n.slice(0, -3);
      return (!only || only.has(base)) && !failed.has(base);
    })
    .map((n) => `/features/${n}`);
}

const JOB_ID = '([0-9a-f]{16})';

const envInt = (k: string, dflt: number) => {
  const n = Number(process.env[k]);
  return Number.isInteger(n) && n > 0 ? n : dflt;
};
/** Fresh (uncached) valuations one query may need, for callers the cost limits apply to. */
const maxValuationsPerQuery = () => envInt('BLAST_MAX_VALUATIONS_PER_QUERY', 2_000);
/** Fresh valuations per client per minute, for callers the cost limits apply to. */
const valuationsPerMinute = () => envInt('BLAST_VALUATIONS_PER_MINUTE', 5_000);
/** Queries one client may have running at once (they hold regex workers and RPC capacity). */
const QUERIES_IN_FLIGHT = 4;
const inFlight = new WeakMap<ServerInfo, Map<string, number>>();

function enterQuery(ctx: Ctx): () => void {
  let m = inFlight.get(ctx.server);
  if (!m) {
    m = new Map();
    inFlight.set(ctx.server, m);
  }
  const key = ipKey(ctx.ip);
  const n = m.get(key) ?? 0;
  if (n >= QUERIES_IN_FLIGHT) throw httpError(429, `At most ${QUERIES_IN_FLIGHT} queries at once per client: wait for one to finish.`, { 'retry-after': '2' });
  m.set(key, n + 1);
  return () => {
    const left = (m.get(key) ?? 1) - 1;
    if (left > 0) m.set(key, left);
    else m.delete(key);
  };
}

/**
 * Progress of running queries, by client and the progressId the client sent with POST /api/query (a request option):
 * GET /api/query/progress/<id> reads it while the query runs. Only the client that started a query can read it.
 */
const PROGRESS_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_PROGRESS = 1_000;
type ProgressEntry = QueryProgress & { startedAt: number; updatedAt: number };
const progressByServer = new WeakMap<ServerInfo, Map<string, ProgressEntry>>();
const progressMap = (s: ServerInfo) => {
  let m = progressByServer.get(s);
  if (!m) progressByServer.set(s, (m = new Map()));
  return m;
};
const progressKey = (ctx: Ctx, id: string) => `${ipKey(ctx.ip)}|${id}`;

/** Refuse a query whose valuation would cost more than this caller may spend (per query, and per minute). */
function valuationBudget(ctx: Ctx): (uncached: number) => void {
  return (uncached) => {
    if (!uncached) return;
    const max = maxValuationsPerQuery();
    if (uncached > max)
      throw httpError(
        422,
        `This query needs ${uncached} fresh valuations, more than the ${max} one query may start (BLAST_MAX_VALUATIONS_PER_QUERY). Narrow it, run it with value: false, or use the admin token.`,
      );
    const r = takeBudget(ctx.server, 'valuations', ctx.ip, uncached, valuationsPerMinute());
    if (!r.ok)
      throw httpError(429, `Valuation budget used up: at most ${valuationsPerMinute()} fresh valuations per minute per client. Try again in ${r.retryAfterSec} s.`, {
        'retry-after': String(r.retryAfterSec),
      });
  };
}

/** A route as GET /api/features lists it (with its documentation metadata). */
const routeInfo = (r: ReturnType<typeof routes>[number]) => ({
  method: r.method,
  path: r.path.source,
  owner: ownerOf(r),
  write: r.write ?? r.method !== 'GET',
  public: !!r.public,
  rateLimit: r.rateLimit ?? null,
  describe: r.describe ?? null,
  summary: r.summary ?? null,
  params: r.params ?? null,
  query: r.query ?? null,
  body: r.body ?? null,
  response: r.response ?? null,
});

registerRoutes([
  { method: 'GET', path: /^\/api\/health$/, public: true, describe: 'Liveness (no auth needed)', handler: (ctx) => ctx.send(200, { ok: true, authRequired: ctx.server.authRequired }) },
  { method: 'GET', path: /^\/api\/stats$/, describe: 'Index coverage (top level: Ethereum; byChain: every chain)', handler: (ctx) => sendCounted(ctx, stats()) },
  { method: 'GET', path: /^\/api\/chains$/, describe: 'Chain registry with index counts', handler: (ctx) => sendCounted(ctx, chainsInfo()) },
  { method: 'GET', path: /^\/api\/presets$/, describe: 'Ready-made bug signatures', handler: (ctx) => ctx.send(200, PRESETS) },
  {
    method: 'POST',
    path: /^\/api\/query$/,
    write: false,
    rateLimit: 60,
    describe: 'Run a query (body: Query, plus allowPartial: true to accept a partial list); returns a ranked, hash-committed result',
    handler: async (ctx) => {
      const body = await ctx.body();
      const q = sanitizeQuery(body);
      const exempt = costExempt(ctx);
      const leave = exempt ? () => {} : enterQuery(ctx);
      const pid = typeof body.progressId === 'string' && PROGRESS_ID.test(body.progressId) ? progressKey(ctx, body.progressId) : null;
      const runs = progressMap(ctx.server);
      const t0 = Math.floor(Date.now() / 1000);
      const progress = pid
        ? (p: QueryProgress) => {
            runs.delete(pid); // re-inserted last: the map stays in order of the latest update
            runs.set(pid, { ...p, startedAt: t0, updatedAt: Math.floor(Date.now() / 1000) });
            while (runs.size > MAX_PROGRESS) runs.delete(runs.keys().next().value as string);
          }
        : undefined;
      try {
        ctx.send(200, await runQuery(q, { allowPartial: body.allowPartial === true, beforeValuation: exempt ? undefined : valuationBudget(ctx), cost: ctx.cost, progress, priority: 'interactive' }));
      } finally {
        if (pid) runs.delete(pid);
        leave();
      }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/query\/progress\/([A-Za-z0-9_-]{8,64})$/,
    rateLimit: 120,
    describe: 'Where a running query is ({running: true, stage: matching|valuing|adapters|enriching, chainId, done, total}), by the progressId sent with it; {running: false} before it started and once it finished',
    handler: (ctx) => {
      const p = progressMap(ctx.server).get(progressKey(ctx, ctx.params[0]));
      ctx.send(200, p ? { running: true, ...p } : { running: false });
    },
  },
  {
    method: 'POST',
    path: /^\/api\/index$/,
    write: true,
    rateLimit: 20,
    describe: 'Index up to 25 addresses now: {"address" | "addresses", "chainId"}',
    handler: async (ctx) => {
      const body = await ctx.body();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Send {"address": "0x...", "chainId": 1}');
      const chainId = chainParam(body.chainId ?? body.chain);
      const addrs = (Array.isArray(body.addresses) ? body.addresses : [body.address]).filter((a: unknown) => typeof a === 'string' && isAddr(a)).slice(0, 25);
      if (!addrs.length) throw httpError(400, 'Send {"address": "0x...", "chainId": 1}');
      await fetchAddresses(chainId, addrs, 'on-demand');
      // Core value plus valuation adapters, so the contract drawer shows what a query would.
      await valueChain(chainId, addrs, 'latest', { tokenSelf: true, priority: 'interactive', cost: ctx.cost }).catch(() => null);
      ctx.send(200, { chainId, indexed: addrs.map((a: string) => contractDetail(chainId, a)) });
    },
  },
  {
    // /api/contract/<chain id or name>/<address>[/file?path=...], plus the chain-less legacy form (Ethereum)
    method: 'GET',
    path: /^\/api\/contract\/(?:([A-Za-z0-9-]{1,24})\/)?(0x[0-9a-fA-F]{40})(\/file)?$/,
    describe: 'What the index knows about one contract (?block=N adds valuationAt, its stored value at that block), or one of its source files',
    handler: (ctx) => {
      const [chain, addr, file] = ctx.params;
      const chainId = chain ? parseChain(chain) : DEFAULT_CHAIN;
      if (file) return ctx.send(200, contractFile(chainId, addr, ctx.url.searchParams.get('path') ?? ''), 'text/plain; charset=utf-8');
      const b = ctx.url.searchParams.get('block');
      let block: number | undefined;
      if (b !== null && b !== '' && b !== 'latest') {
        block = Number(b);
        if (!Number.isInteger(block) || block < 0) throw httpError(400, 'block must be a block number');
      }
      const d = contractDetail(chainId, addr, { block });
      return d ? ctx.send(200, d) : ctx.send(404, { error: 'Not in the index yet', address: addr, chainId });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/commitments\/([0-9a-f]{16})(\.csv|\.json)?$/,
    describe: 'A stored result and its canonical commitment string (.csv / .json download)',
    handler: (ctx) => {
      const [id, ext] = ctx.params;
      const stored = readCommitment(id);
      if (!stored) throw httpError(404, 'Unknown list (never stored here, or pruned: BLAST_COMMITMENTS_MAX_MB)');
      const { canonical, result } = stored;
      if (ext === '.csv') return ctx.send(200, toCsv(result), 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="blast-radius-${id}.csv"` });
      return ctx.send(200, { canonical, result }, 'application/json; charset=utf-8', ext ? { 'content-disposition': `attachment; filename="blast-radius-${id}.json"` } : {});
    },
  },
  { method: 'GET', path: /^\/api\/replays$/, describe: 'Stored replay reports', handler: (ctx) => ctx.send(200, listReplays()) },
  {
    method: 'GET',
    path: /^\/api\/replays\/([\w-]+)$/,
    describe: 'One replay report',
    handler: (ctx) => {
      const r = getReplay(ctx.params[0]);
      return r ? ctx.send(200, r) : ctx.send(404, { error: 'Replay not run yet' });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/web-modules$/,
    // Public: it only names files under web/features/, which are public static files anyway. Without it a visitor with
    // no token never loads a feature module, so a feature's public routes (a published dataset) have no page.
    public: true,
    describe: 'Browser feature modules to import: {"modules": ["/features/<name>.js", ...]} (no token needed)',
    handler: (ctx) => ctx.send(200, { modules: webModules(ctx.server.webDir) }),
  },
  {
    method: 'GET',
    path: /^\/api\/features$/,
    describe: 'Loaded features and what they registered',
    handler: (ctx) =>
      ctx.send(200, {
        features: loadedFeatures().map(({ file: _file, ...f }) => f),
        conditions: conditions().map((c) => ({ key: c.key, label: c.label, owner: ownerOf(c), seeds: !!c.seed, filters: !!c.filter, filtersDeployments: !!c.filterDeployments, help: c.help ?? null, fields: declaredFields(c) })),
        // The code feature ids the source analyzer records (query field `features`), with labels.
        codeFeatures: CODE_FEATURES,
        valuationAdapters: valuationAdapters().map((a) => ({ id: a.id, owner: ownerOf(a), ...(a.bounded === true ? { bounded: true } : {}) })),
        resultEnrichers: resultEnrichers().map((e) => ({ id: e.id, owner: ownerOf(e) })),
        jobTypes: jobTypesInfo(),
        services: servicesInfo(),
        routes: routes().map(routeInfo),
        webModules: webModules(ctx.server.webDir),
      }),
  },
  {
    method: 'GET',
    path: /^\/api\/jobs$/,
    describe: 'Recent jobs (?limit=&status=&type=) and the job types',
    handler: (ctx) => {
      const sp = ctx.url.searchParams;
      ctx.send(200, {
        jobs: listJobs({ limit: Number(sp.get('limit')) || 50, status: sp.get('status')?.slice(0, 20) || undefined, type: sp.get('type')?.slice(0, 64) || undefined }),
        types: jobTypesInfo(),
      });
    },
  },
  {
    method: 'POST',
    path: /^\/api\/jobs$/,
    write: true,
    rateLimit: 20,
    describe: 'Start a job: {"type": "fetch", "params": {...}} (202; an identical queued/running job is returned instead)',
    handler: async (ctx) => {
      const b = await ctx.body();
      if (!b || typeof b !== 'object' || Array.isArray(b) || typeof b.type !== 'string') throw httpError(400, 'Send {"type": "<job type>", "params": {...}}');
      const { id, deduped } = submitJob(b.type, b.params ?? {});
      ctx.send(deduped ? 200 : 202, { job: getJob(id), deduped });
    },
  },
  {
    method: 'GET',
    path: new RegExp(`^\\/api\\/jobs\\/${JOB_ID}$`),
    describe: 'One job with its progress and log tail',
    handler: (ctx) => {
      const j = getJob(ctx.params[0]);
      return j ? ctx.send(200, j) : ctx.send(404, { error: 'No such job' });
    },
  },
  {
    method: 'POST',
    path: new RegExp(`^\\/api\\/jobs\\/${JOB_ID}\\/cancel$`),
    write: true,
    describe: 'Cancel a job',
    handler: (ctx) => {
      const j = cancelJob(ctx.params[0]);
      return j ? ctx.send(200, { job: j }) : ctx.send(404, { error: 'No such job' });
    },
  },
]);
