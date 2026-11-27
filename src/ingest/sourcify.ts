import { errText, redact } from '../config.ts';
import { chainLabel, getChain } from '../chains.ts';
import { enqueue, getCursor, setCursor, stmt, tx } from '../db/db.ts';
import type { EtherscanSource } from '../sources/etherscan.ts';
import {
  SourcifyError,
  primeSourcifyCache,
  sourcifyContract,
  sourcifyEnabled,
  sourcifyListPage,
  sourcifySupports,
  type SourcifyContract,
  type SourcifyField,
  type SourcifyListPage,
  type SourcifyListPurpose,
  type SourcifyMinimal,
  type SourcifyPriority,
} from '../sources/sourcify.ts';
import type { RunOpts } from '../util/async.ts';
import { log } from '../util/log.ts';

/**
 * Sourcify in the ingest pipeline (the client is src/sources/sourcify.ts):
 *
 *  - Source fallback (src/ingest/fetch.ts): when Etherscan has no verified source for a contract that is not a clone,
 *    or cannot answer at all, Sourcify is asked once (cached) and a verified answer is stored exactly as an Etherscan
 *    one: sourcifySource() turns it into Etherscan's shape (standard-JSON sources under Sourcify's own paths, the
 *    compiler string as Etherscan writes it, settings), so the same code splits the files, detects libraries, records
 *    features and runs the analyzers. contracts.source_origin says 'sourcify' and source_match the match level;
 *    source_check (migration 017) says what is still to be checked: 'etherscan-error' when the source came from
 *    Sourcify because Etherscan failed (fetch --retry-errors asks Etherscan again), 'sourcify-pending' when Etherscan
 *    has no verified source and Sourcify could not be asked (a later fetch asks). BLAST_SOURCIFY_FALLBACK=off turns
 *    the fallback off.
 *  - Discovery: discoverSourcify() queues contracts from Sourcify's per-chain listing (GET /v2/contracts/<chain>,
 *    newest first, keyless on every chain). There is no language filter: the fetcher learns the language from the
 *    source (Etherscan first). Budgeted: 5 pages of 200 per run by default, at most 50, and the client's daily listing
 *    budget across runs. Full backfills belong to Sourcify's Parquet export
 *    (https://docs.sourcify.dev/docs/repository/download-dataset/), never to the API.
 */

/** The fields the fallback asks for. No abi: the core keeps no ABIs. */
export const FALLBACK_FIELDS: SourcifyField[] = ['sources', 'compilation', 'deployment', 'proxyResolution'];

const off = (v: string | undefined) => /^(off|0|false|no|disabled?)$/i.test((v ?? '').trim());

/** The fallback is on for this chain: Sourcify is on, serves the chain, and BLAST_SOURCIFY_FALLBACK is not off. */
export function sourcifyFallbackEnabled(chainId: number): boolean {
  return !off(process.env.BLAST_SOURCIFY_FALLBACK) && sourcifyEnabled() && sourcifySupports(chainId);
}

export type SourcifySourced =
  /** Verified on Sourcify, in Etherscan's shape. */
  | { kind: 'verified'; src: EtherscanSource; match: 'exact_match' | 'match' }
  /** Sourcify has nothing usable: not verified there (a 404, cached), or a language the core does not index (Fe). */
  | { kind: 'absent'; reason: string }
  /**
   * Not asked or no usable answer (turned off, the daily budget, breaker, network, aborted, an answer without its
   * files or compiler): the contract keeps Etherscan's answer, and its Sourcify check is left for later.
   */
  | { kind: 'skipped'; reason: string };

const VYPER_OPTIMIZE_OFF = new Set(['none', 'false']);
const isPlaceholder = (s: string) => !s.trim() || /^<unknown>$/i.test(s.trim());

/**
 * A Sourcify answer in the shape of Etherscan's getsourcecode, so src/ingest/fetch.ts stores it the same way:
 * SourceCode as Etherscan's standard-JSON form ({{"language", "sources", "settings"}}), every file under the path
 * Sourcify has it, and CompilerVersion as Etherscan writes it ('v0.8.12+commit.f00d7308', 'vyper:0.4.3'), so the
 * language is mapped to 'solidity' | 'vyper' and the version normalized ('0.8.12') by the same code. Optimizer, runs
 * and EVM version come from the compiler settings; a proxy with exactly one implementation is reported like
 * Etherscan's Proxy/Implementation (a diamond's facets are not). null when the answer cannot be stored (no sources,
 * a language other than Solidity and Vyper).
 */
export function toEtherscanSource(c: SourcifyContract): EtherscanSource | null {
  const comp = c.compilation;
  const files = Object.entries(c.sources ?? {}).filter(([, v]) => typeof v?.content === 'string');
  if (!comp || !files.length) return null;
  const language = comp.language.toLowerCase();
  if (language !== 'solidity' && language !== 'vyper') return null;
  const version = comp.compilerVersion.replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+/.test(version)) return null;
  const settings = (comp.compilerSettings && typeof comp.compilerSettings === 'object' ? comp.compilerSettings : {}) as Record<string, any>;
  let optimization: boolean | null = null;
  let runs: number | null = null;
  if (language === 'solidity') {
    const o = settings.optimizer;
    if (o && typeof o === 'object') {
      if (typeof o.enabled === 'boolean') optimization = o.enabled;
      if (Number.isSafeInteger(o.runs) && o.runs >= 0) runs = o.runs;
    }
  } else if (typeof settings.optimize === 'boolean') optimization = settings.optimize;
  else if (typeof settings.optimize === 'string') optimization = !VYPER_OPTIMIZE_OFF.has(settings.optimize.toLowerCase());
  const impls = c.proxyResolution?.isProxy ? c.proxyResolution.implementations : [];
  const implementation = impls.length === 1 ? impls[0].address : '';
  // Some verifications carry '<unknown>' for the name (seen live on Vyper ones): no name (NULL, as an empty Etherscan
  // name is stored). The file paths are kept as Sourcify has them, '<unknown>' included: Etherscan serves those
  // verifications as standard JSON under the same key, and sources_hash is over 'path:blob' lines, so the same files
  // under another path would never match their Etherscan twins.
  const fqName = comp.fullyQualifiedName.split(':').pop() ?? '';
  const name = !isPlaceholder(comp.name) ? comp.name : !isPlaceholder(fqName) ? fqName : '';
  return {
    verified: true,
    name,
    // As Etherscan writes them: Solidity with its build ('v0.8.12+commit.f00d7308'), Vyper without ('vyper:0.4.3').
    compiler: language === 'vyper' ? `vyper:${version.replace(/\+.*$/, '')}` : `v${version}`,
    optimization,
    runs,
    evmVersion: typeof settings.evmVersion === 'string' ? settings.evmVersion.slice(0, 32) : '',
    license: '',
    proxy: implementation ? '1' : '0',
    implementation,
    sourceCode: `{${JSON.stringify({ language: comp.language, sources: Object.fromEntries(files.map(([p, v]) => [p, { content: v.content }])), settings })}}`,
    abi: '',
    similarMatch: '',
  };
}

/** Pauses (daily budget, breaker) are logged once a minute per reason, not once per contract. */
const quiet = new Map<string, number>();
function notePause(reason: string): void {
  const t = Date.now();
  const key = reason.slice(0, 80);
  if ((quiet.get(key) ?? 0) > t) return;
  quiet.set(key, t + 60_000);
  log.warn(`sourcify fallback: ${reason}; contracts Etherscan has no verified source for are stored with a Sourcify check pending meanwhile (a later fetch asks)`);
}

/** Ask Sourcify (cached) for a contract's verified source, for the fetch fallback. Never throws. */
export async function sourcifySource(chainId: number, address: string, opts: { priority?: SourcifyPriority; signal?: AbortSignal } = {}): Promise<SourcifySourced> {
  try {
    const c = await sourcifyContract(chainId, address, FALLBACK_FIELDS, { priority: opts.priority ?? 'background', signal: opts.signal });
    if (!c || !c.match) return { kind: 'absent', reason: 'not verified on Sourcify' };
    // Verified, but this answer lacks the files or the compiler: the client asks for them again after a day.
    if (!c.compilation || !c.sources || !Object.keys(c.sources).length)
      return { kind: 'skipped', reason: `verified on Sourcify, but its answer had no ${!c.compilation ? 'compilation data' : 'source files'}; asked again after a day` };
    const src = toEtherscanSource(c);
    if (!src) return { kind: 'absent', reason: `verified on Sourcify, but not as Solidity or Vyper source the index can store (${c.compilation.language || 'unknown language'})` };
    return { kind: 'verified', src, match: c.match };
  } catch (e) {
    if (opts.signal?.aborted) return { kind: 'skipped', reason: 'aborted' };
    const reason = e instanceof SourcifyError ? e.message : redact(errText(e));
    if (e instanceof SourcifyError && ['cap', 'rate', 'unavailable', 'network'].includes(e.kind)) notePause(reason);
    else if (!(e instanceof SourcifyError && e.kind === 'disabled')) log.warn(`sourcify fallback for ${address} on ${chainLabel(chainId)}: ${reason}`);
    return { kind: 'skipped', reason };
  }
}

/**
 * What a stored contract's source still waits for (contracts.source_check, migration 017):
 *   sourcify-pending  Etherscan has no verified source and Sourcify could not be asked (its daily budget, its
 *                     breaker, the network, an answer without files): a later fetch asks Sourcify (sourcifyRecheck)
 *   etherscan-error   the source came from Sourcify because Etherscan failed: fetch --retry-errors asks Etherscan again
 */
export type SourceCheck = 'sourcify-pending' | 'etherscan-error';

/** Record where a stored contract's verified source came from (NULL when it has none), and what is still to be checked. */
export function recordSourceOrigin(chainId: number, address: string, origin: 'etherscan' | 'sourcify' | null, match: 'exact_match' | 'match' | null, check: SourceCheck | null = null): void {
  stmt('UPDATE contracts SET source_origin = ?, source_match = ?, source_check = ? WHERE chain_id = ? AND address = ?').run(origin, origin === 'sourcify' ? match : null, check, chainId, address);
}

/**
 * Contracts whose Sourcify check is pending on one chain, the ones Sourcify's cache already lists as verified first (a
 * listing said so: a sure win), then the longest waiting. At most `limit`.
 */
export function pendingSourcifyChecks(chainId: number, limit: number): { address: string; priority: number }[] {
  return stmt(
    `SELECT c.address, c.priority FROM contracts c
       LEFT JOIN sourcify_contracts s ON s.chain_id = c.chain_id AND s.address = c.address
     WHERE c.chain_id = ? AND c.source_check = 'sourcify-pending' AND c.status = 'unverified'
     ORDER BY (s.status = 'verified') DESC, c.fetched_at ASC, c.address ASC LIMIT ?`,
  ).all(chainId, Math.max(0, Math.floor(limit))) as { address: string; priority: number }[];
}

/** Chains with contracts whose Sourcify check is pending (one chain, or every chain). */
export function pendingSourcifyChains(chainId?: number): number[] {
  const rows = (
    chainId === undefined
      ? stmt("SELECT DISTINCT chain_id FROM contracts WHERE source_check = 'sourcify-pending' AND status = 'unverified'").all()
      : stmt("SELECT DISTINCT chain_id FROM contracts WHERE source_check = 'sourcify-pending' AND status = 'unverified' AND chain_id = ?").all(chainId)
  ) as { chain_id: number }[];
  return rows.map((r) => r.chain_id).sort((a, b) => a - b);
}

/** Sourcify answered "not verified" (or nothing the index can store): Etherscan's answer stands, nothing is pending. */
export function clearPendingCheck(chainId: number, address: string): void {
  stmt("UPDATE contracts SET source_check = NULL WHERE chain_id = ? AND address = ? AND source_check = 'sourcify-pending'").run(chainId, address);
}

/** How many contracts wait for a Sourcify check (one chain, or every chain). */
export function pendingSourcifyCount(chainId?: number): number {
  const r = (
    chainId === undefined
      ? stmt("SELECT COUNT(*) n FROM contracts WHERE source_check = 'sourcify-pending' AND status = 'unverified'").get()
      : stmt("SELECT COUNT(*) n FROM contracts WHERE source_check = 'sourcify-pending' AND status = 'unverified' AND chain_id = ?").get(chainId)
  ) as { n: number };
  return r.n;
}

/* ------------------------------------------------------------------ discovery */

export const SOURCIFY_PAGE_SIZE = 200;
export const SOURCIFY_DEFAULT_PAGES = 5;
/** The most pages one run may read (10,000 contracts): Sourcify's API is not for bulk downloads. */
export const SOURCIFY_MAX_PAGES = 50;

/** JSON {mark, resume?}: mark is the highest matchId a finished walk covered; resume where an unfinished walk stopped. */
export const sourcifyNewestCursor = (chainId: number) => `sourcify-newest:${chainId}`;
/** JSON matchId string: the lowest matchId seen (backfill continues below it), or "done" once the listing ended. */
export const sourcifyBackfillCursor = (chainId: number) => `sourcify-backfill:${chainId}`;

type NewestState = { mark: string | null; resume?: { after: string; top: string } };

export type SourcifyDiscovery = {
  chainId: number;
  mode: 'newest' | 'backfill';
  /** Listing pages read this run (one request each). */
  pages: number;
  /** Contracts listed this run (not covered by an earlier run). */
  seen: number;
  /** Addresses new to the index, queued with discovered_via 'sourcify'. */
  added: number;
  /** newest: reached what earlier runs covered (or the end); backfill: reached the end of the listing. */
  caughtUp: boolean;
  /** Reached the end of the listing: an empty page (a short page is not the end). */
  done: boolean;
  aborted: boolean;
  /** Why the walk stopped before its page budget (the daily listing budget, the breaker, the network, a page it could not continue from); the next run continues. */
  stopped?: string;
};

const big = (s: string) => BigInt(s);
const isId = (s: unknown): s is string => typeof s === 'string' && /^\d{1,20}$/.test(s);

/** The view of discovery's cursors on one chain, for status pages. */
export function sourcifyDiscoveryState(chainId: number): { newestMark: string | null; resumeAfter: string | null; backfill: string | 'done' | null } {
  const n = readNewest(chainId);
  return { newestMark: n.mark, resumeAfter: n.resume?.after ?? null, backfill: readBackfill(chainId) };
}

function readNewest(chainId: number): NewestState {
  const raw = getCursor(sourcifyNewestCursor(chainId));
  try {
    const v = raw ? JSON.parse(raw) : null;
    if (v && typeof v === 'object' && (v.mark === null || isId(v.mark))) {
      const r = v.resume;
      return r && isId(r.after) && isId(r.top) ? { mark: v.mark, resume: { after: r.after, top: r.top } } : { mark: v.mark };
    }
  } catch {
    /* a cursor this code did not write: start over */
  }
  return { mark: null };
}

function readBackfill(chainId: number): string | 'done' | null {
  const raw = getCursor(sourcifyBackfillCursor(chainId));
  try {
    const v = raw ? JSON.parse(raw) : null;
    return v === 'done' || isId(v) ? v : null;
  } catch {
    return null;
  }
}

/** Queue listed contracts (tag 'sourcify', priority 0) and keep their match levels in the Sourcify cache. Returns the addresses that were new. */
function queueListed(chainId: number, items: SourcifyMinimal[]): string[] {
  const added: string[] = [];
  tx(() => {
    for (const it of items) if (enqueue(chainId, it.address, 'sourcify', 0)) added.push(it.address);
    primeSourcifyCache(items);
  });
  return added;
}

const pagesOf = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? SOURCIFY_DEFAULT_PAGES : Math.max(1, Math.min(SOURCIFY_MAX_PAGES, Math.floor(n))));

/** Kinds of client errors that stop a walk for now (it saves what it walked; the next run continues). */
const STOPS = new Set(['cap', 'rate', 'unavailable', 'network']);
type Paged = { page: SourcifyListPage } | { stop: SourcifyError } | null;

/** One listing page; null when the run was aborted; { stop } when Sourcify cannot be asked now (the budget, the breaker, the network). */
async function page(chainId: number, afterMatchId: string | null, purpose: SourcifyListPurpose, signal?: AbortSignal): Promise<Paged> {
  try {
    return { page: await sourcifyListPage(chainId, { sort: 'desc', limit: SOURCIFY_PAGE_SIZE, afterMatchId: afterMatchId ?? undefined, purpose, signal }) };
  } catch (e) {
    if (signal?.aborted) return null;
    if (e instanceof SourcifyError && STOPS.has(e.kind)) return { stop: e };
    throw e;
  }
}

const highest = (items: SourcifyMinimal[]): string | null => items.reduce<string | null>((m, r) => (isId(r.matchId) && (m === null || big(r.matchId) > big(m)) ? r.matchId : m), null);
const NO_CURSOR = 'a listing page had no usable matchId to continue from';

/**
 * Newest first, from the head of the listing down to the mark (the highest matchId an earlier walk covered). A walk
 * cut short (pages, the daily budget, abort) saves where it stopped and continues there next run; the mark moves only
 * once a walk has caught up, so nothing between two runs is skipped however many verifications arrive. The first run
 * sets the mark to the highest matchId it saw and the backfill cursor to where it stopped. Pages are followed by the
 * last matchId Sourcify sent (an entry left out still moves the walk on), and only an empty page is the end of the
 * listing. A head below the mark means the mark is not one Sourcify reached: the walk starts over from the head.
 */
/** A walk's result with the addresses it queued (new to the index), in listing order: discoverSourcifyNewest returns them. */
type Walked = SourcifyDiscovery & { addresses: string[] };

async function walkNewest(chainId: number, maxPages: number, opts: RunOpts): Promise<Walked> {
  const name = sourcifyNewestCursor(chainId);
  const state = readNewest(chainId);
  let mark = state.mark;
  const resuming = !!state.resume;
  let after: string | null = state.resume?.after ?? null;
  let top: string | null = state.resume?.top ?? null;
  let lowest: string | null = null;
  let pages = 0;
  let seen = 0;
  const addresses: string[] = [];
  let caughtUp = false;
  let end = false;
  let stop: SourcifyError | null = null;
  let stopped: string | null = null;
  while (pages < maxPages && !opts.signal?.aborted) {
    const p = await page(chainId, after, 'newest', opts.signal);
    if (!p) break;
    if ('stop' in p) {
      stop = p.stop;
      stopped = p.stop.message;
      break;
    }
    const { results, raw, lastMatchId } = p.page;
    pages++;
    if (pages === 1 && !resuming && mark !== null) {
      const head = highest(results);
      if (head !== null && big(head) < big(mark)) {
        log.warn(`${name}: the head of the listing (${head}) is below the mark (${mark}), which no walk can have reached; starting over from the head (known addresses are not queued twice)`);
        mark = null;
      }
    }
    const fresh: SourcifyMinimal[] = [];
    for (const r of results) {
      if (!isId(r.matchId)) continue;
      if (mark !== null && big(r.matchId) <= big(mark)) {
        caughtUp = true;
        break;
      }
      fresh.push(r);
      if (top === null || big(r.matchId) > big(top)) top = r.matchId;
      if (lowest === null || big(r.matchId) < big(lowest)) lowest = r.matchId;
    }
    // An entry left out of the page still counts as walked: reaching the mark through one is reaching it.
    if (!caughtUp && mark !== null && lastMatchId !== null && big(lastMatchId) <= big(mark)) caughtUp = true;
    seen += fresh.length;
    addresses.push(...queueListed(chainId, fresh));
    opts.onProgress?.(pages, maxPages, `${addresses.length} new addresses`);
    if (caughtUp) break;
    if (raw === 0) {
      end = true;
      caughtUp = true;
      break;
    }
    if (lastMatchId === null) {
      stopped = NO_CURSOR;
      break;
    }
    after = lastMatchId;
  }
  const aborted = !!opts.signal?.aborted;
  if (stop && pages === 0) throw stop;
  if (mark === null) {
    // First run: what it walked counts as covered; newer contracts are the next newest walk's, older ones backfill's.
    if (top !== null) {
      setCursor(name, JSON.stringify({ mark: top } satisfies NewestState));
      if (readBackfill(chainId) === null) setCursor(sourcifyBackfillCursor(chainId), JSON.stringify(end ? 'done' : (after ?? lowest)));
    }
    caughtUp = top !== null || end;
  } else if (caughtUp) setCursor(name, JSON.stringify({ mark: top !== null && big(top) > big(mark) ? top : mark } satisfies NewestState));
  else if (top !== null && after !== null) setCursor(name, JSON.stringify({ mark, resume: { after, top } } satisfies NewestState));
  log.info(
    `${name}: ${addresses.length} new of ${seen} listed from ${pages} page(s)${
      stopped ? `; stopped (${stopped}), the next run continues from there` : caughtUp ? '; caught up' : aborted ? '; stopped' : `; stopped at ${maxPages} page(s), the next run continues from there`
    }`,
  );
  return { chainId, mode: 'newest', pages, seen, added: addresses.length, addresses, caughtUp, done: end, aborted, ...(stopped ? { stopped } : {}) };
}

/**
 * Older contracts, below the lowest matchId seen so far (the backfill cursor), page by page. With no cursor yet it
 * starts below what the newest walk covered, or at the head (and then hands the newest walk its mark). "done" once the
 * listing ends (an empty page). It may use a quarter of the client's daily listing budget: for more than a few
 * thousand contracts use Sourcify's Parquet export instead.
 */
async function walkBackfill(chainId: number, maxPages: number, opts: RunOpts): Promise<Walked> {
  const name = sourcifyBackfillCursor(chainId);
  const cur = readBackfill(chainId);
  if (cur === 'done') {
    log.info(`${name}: the listing was walked to its end already (discover sourcify without --backfill picks up new contracts)`);
    return { chainId, mode: 'backfill', pages: 0, seen: 0, added: 0, addresses: [], caughtUp: true, done: true, aborted: false };
  }
  const newest = readNewest(chainId);
  let low: string | null = cur ?? newest.resume?.after ?? newest.mark;
  const fromHead = low === null;
  let top: string | null = null;
  let pages = 0;
  let seen = 0;
  const addresses: string[] = [];
  let done = false;
  let stop: SourcifyError | null = null;
  let stopped: string | null = null;
  while (pages < maxPages && !opts.signal?.aborted) {
    const p = await page(chainId, low, 'backfill', opts.signal);
    if (!p) break;
    if ('stop' in p) {
      stop = p.stop;
      stopped = p.stop.message;
      break;
    }
    pages++;
    const { results, raw, lastMatchId } = p.page;
    const items = results.filter((r) => isId(r.matchId));
    for (const r of items) if (top === null || big(r.matchId!) > big(top)) top = r.matchId;
    seen += items.length;
    addresses.push(...queueListed(chainId, items));
    opts.onProgress?.(pages, maxPages, `${addresses.length} new addresses`);
    if (raw === 0) {
      done = true;
      setCursor(name, JSON.stringify('done'));
      break;
    }
    if (lastMatchId === null) {
      stopped = NO_CURSOR;
      break;
    }
    low = lastMatchId;
    setCursor(name, JSON.stringify(low));
  }
  if (stop && pages === 0) throw stop;
  if (fromHead && top !== null && readNewest(chainId).mark === null) setCursor(sourcifyNewestCursor(chainId), JSON.stringify({ mark: top } satisfies NewestState));
  log.info(
    `${name}: ${addresses.length} new of ${seen} listed from ${pages} page(s)${done ? '; reached the end of the listing' : stopped ? `; stopped (${stopped}), the next run continues from there` : ''}`,
  );
  return { chainId, mode: 'backfill', pages, seen, added: addresses.length, addresses, caughtUp: done, done, aborted: !!opts.signal?.aborted, ...(stopped ? { stopped } : {}) };
}

/**
 * Queue verified contracts from Sourcify's listing of one chain (discovered_via 'sourcify'). mode 'newest' (default):
 * contracts verified since the last run (cursor sourcify-newest:<chain>); 'backfill': older ones (cursor
 * sourcify-backfill:<chain>). `pages` defaults to 5 (1,000 contracts) and is capped at 50. A walk the client stops
 * (its daily listing budget, the breaker, the network) keeps what it walked and says why in `stopped`; one stopped
 * before its first page fails with the client's error.
 */
export async function discoverSourcify(chainId: number, opts: { pages?: number; mode?: 'newest' | 'backfill' } & RunOpts = {}): Promise<SourcifyDiscovery> {
  const { addresses: _addresses, ...r } = await walk(chainId, opts);
  return r;
}

async function walk(chainId: number, opts: { pages?: number; mode?: 'newest' | 'backfill' } & RunOpts): Promise<Walked> {
  getChain(chainId);
  if (!sourcifySupports(chainId)) throw new SourcifyError('unsupported', `Sourcify is not enabled for ${chainLabel(chainId)} in the chain registry`);
  const maxPages = pagesOf(opts.pages);
  return opts.mode === 'backfill' ? walkBackfill(chainId, maxPages, opts) : walkNewest(chainId, maxPages, opts);
}

/**
 * For incremental callers (watchers): the call shape and result of discoverNewest(chainId, language, opts) in
 * src/ingest/discover.ts, `addresses` (the ones this call queued) included, plus `stopped`. Sourcify's listing has no
 * language filter, so `language` is accepted and ignored (call it once per chain, not once per language);
 * `stopAfterKnown` is ignored too (the matchId mark is exact). maxPages defaults to 5, at most 50, and every page
 * counts against the client's daily listing budget, which `discover sourcify` shares: a caller on a schedule caps its
 * pages per run. `stopped` says why a walk stopped early (the daily listing budget, the breaker, the network; the next
 * call continues from there); a walk refused before its first page throws the client's SourcifyError (kind cap, rate,
 * unavailable or network: check sourcifyListBlocked('newest') first to skip it without a throw).
 */
export async function discoverSourcifyNewest(
  chainId: number,
  _language?: string | null,
  opts: { maxPages?: number; stopAfterKnown?: number } & RunOpts = {},
): Promise<{ pages: number; added: number; caughtUp: boolean; aborted: boolean; addresses: string[]; stopped?: string }> {
  const r = await walk(chainId, { mode: 'newest', pages: opts.maxPages, signal: opts.signal, onProgress: opts.onProgress });
  return { pages: r.pages, added: r.added, caughtUp: r.caughtUp, aborted: r.aborted, addresses: r.addresses, ...(r.stopped ? { stopped: r.stopped } : {}) };
}
