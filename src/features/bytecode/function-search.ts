/**
 * Public ABI interface discovery within the existing local analyzed index. No RPC, valuation, decompilation,
 * signature lookup, incident evidence or similarity analysis is performed by this read model, except that
 * rank=holdings reads what the matches hold now through Infura and values it in USD with DefiLlama's current prices
 * (holdings.ts, bounded there). Each chain's matches for a selector and each chain's coverage counts are kept in memory
 * for a few minutes (settings below).
 */
import { CHAINS, isChainId } from '../../chains.ts';
import { httpError } from '../../core/registry.ts';
import { stmt } from '../../db/db.ts';
import { acceptName, BUILTIN, canonicalSignature, parseSelectorInput } from './signatures.ts';
import { selectorHex } from './selectors.ts';
import { addressesWithCode } from './store.ts';
import { ANALYZER_VERSION } from './analyze.ts';
import { HOLDINGS_BASIS, holdingsOf, maxRankedDeployments, type ChainHoldings, type Held, type HoldingsStop } from './holdings.ts';

export const FUNCTION_SEARCH_PAGE_SIZE = 50;
const NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const CHUNK = 400;
const marks = (n: number) => Array(n).fill('?').join(',');

/**
 * The lookups by code hash and by implementation name their index, as the query engine's expansion does
 * (src/query/engine.ts): the sampled statistics PRAGMA optimize keeps (analysis_limit) make one code hash or
 * implementation look as common as a whole chain, and the planner then reads every row of the chain once per chunk.
 * On the live index that took seconds for one common selector.
 */
export const functionSearchSql = {
  checkedByCode: (n: number) => `SELECT address FROM bytecode_addresses INDEXED BY bytecode_addresses_code
    WHERE chain_id = ? AND code_hash IN (${marks(n)}) AND status IN ('ok', 'mismatch')`,
  linkedTo: (n: number) => `SELECT address FROM contracts INDEXED BY contracts_impl WHERE chain_id = ? AND implementation IN (${marks(n)})`,
};

/**
 * What a search keeps for ttlMs: each chain's matches for a selector, already in response order, and each chain's
 * coverage counts (which read every contract on the chain). A common selector (balanceOf, transfer) matches tens of
 * thousands of deployments, and every page of its results would match them all again. Collection adds contracts
 * every few minutes, so a search can miss those added within the last ttlMs. At most maxRows matches in maxEntries
 * lists are kept (a kept match is about 235 bytes), the least recently used going first, but never a list the same
 * search has used: a search whose chains together pass maxRows keeps its first chains rather than evicting them for
 * its last ones and matching everything again on every page. A chain's matches longer than maxRows are not kept.
 */
const settings = { ttlMs: 5 * 60_000, maxRows: 200_000, maxEntries: 500 };
type Kept<T> = { at: number; value: T };
type ChainCoverage = { chainId: number; unanalyzed: number; unchecked: number; stale: number };
const matchCache = new Map<string, Kept<FunctionSearchRow[]>>();
let keptRows = 0;
const coverageCache = new Map<number, Kept<ChainCoverage>>();
// performance.now(): a wall-clock step back must not keep a list past its time
const fresh = <T>(k: Kept<T> | undefined): k is Kept<T> => !!k && performance.now() - k.at < settings.ttlMs;

function forget(key: string): void {
  const old = matchCache.get(key);
  if (!old) return;
  matchCache.delete(key);
  keptRows -= old.value.length;
}

/** Keep rows under key if they fit, evicting least recently used lists first but none of inUse (this search's). */
function keepMatches(key: string, rows: FunctionSearchRow[], inUse: ReadonlySet<string>): void {
  forget(key);
  for (const [k, v] of matchCache) if (!fresh(v)) forget(k);
  if (settings.ttlMs <= 0 || rows.length > settings.maxRows) return;
  let pinnedRows = 0;
  let pinned = 0;
  for (const k of inUse) {
    const v = matchCache.get(k);
    if (v) { pinnedRows += v.value.length; pinned++; }
  }
  if (pinnedRows + rows.length > settings.maxRows || pinned + 1 > settings.maxEntries) return;
  for (const k of matchCache.keys()) {
    if (keptRows + rows.length <= settings.maxRows && matchCache.size < settings.maxEntries) break;
    if (!inUse.has(k)) forget(k);
  }
  matchCache.set(key, { at: performance.now(), value: rows });
  keptRows += rows.length;
}

/** Forget kept matches, coverage counts and holdings rankings (tests; after a large ingest). */
export function clearFunctionSearchCache(): void {
  matchCache.clear();
  keptRows = 0;
  coverageCache.clear();
  rankings.clear();
  rankedRows = 0;
}

/** Change how long and how much a search keeps (tests; an operator). Clears what is kept; returns the previous settings. */
export function configureFunctionSearch(o: { ttlMs?: number; maxRows?: number; maxEntries?: number }): { ttlMs: number; maxRows: number; maxEntries: number } {
  const previous = { ...settings };
  if (o.ttlMs !== undefined && Number.isFinite(o.ttlMs) && o.ttlMs >= 0) settings.ttlMs = o.ttlMs;
  if (o.maxRows !== undefined && Number.isSafeInteger(o.maxRows) && o.maxRows >= 0) settings.maxRows = o.maxRows;
  if (o.maxEntries !== undefined && Number.isSafeInteger(o.maxEntries) && o.maxEntries >= 1) settings.maxEntries = o.maxEntries;
  clearFunctionSearchCache();
  return previous;
}

export type FunctionSearchRow = {
  chainId: number;
  address: string;
  name: string | null;
  match: 'direct' | 'clone' | 'proxy';
  implementation: string | null;
};
/**
 * Result orders: address (by chain, then address) or holdings (what each match holds now, highest first; then those
 * holding none of the assets read, then those whose read failed, then those not read, each by chain and address).
 */
export const FUNCTION_SEARCH_RANKS = ['address', 'holdings'] as const;
export type FunctionSearchRank = (typeof FUNCTION_SEARCH_RANKS)[number];
/** read: a figure; failed: its read failed (tried again after a short wait); unread: not read this time (read next time). */
type HeldStatus = 'read' | 'failed' | 'unread';
type RankedRow = FunctionSearchRow & {
  heldUsd?: number | null;
  heldAt?: number | null;
  heldAssets?: Held['assets'];
  heldUnpriced?: string[];
  heldStatus?: HeldStatus;
};
/**
 * Why a holdings ranking left matches unread: see HoldingsStop; 'kept': the ranking read nothing (read=0, a later page)
 * and found no ranking of this search to page through, so it ranked the figures kept now.
 */
type RankingStop = HoldingsStop | 'kept';
type Coverage = { complete: boolean; unanalyzed: number; unchecked: number; stale: number; byChain: ChainCoverage[] };
type HoldingsSummary = { held: number; none: number; unavailable: number; unread: number; stopped: RankingStop | null; chains: ChainHoldings[] };
/**
 * A holdings ranking: every match in scope in order with its figure (null: the read failed; undefined: not read), and
 * the parts of its answer that every page of it repeats (total, byChain, the holdings summary, coverage).
 */
type Ranking = {
  at: number;
  rows: FunctionSearchRow[];
  held: (Held | null | undefined)[];
  total: number;
  byChain: { chainId: number; count: number }[];
  summary: HoldingsSummary;
  coverage: Coverage;
};
/**
 * The last holdings rankings by client, selector and scope, each for ttlMs after it was made, at most
 * RANKINGS.maxEntries of them and RANKINGS.maxRows rows together (the least recently used go first): a page asked for
 * without a read (a later page, or read=0 as the page's pager asks) is a page of that ranking, with its figures, its
 * counts and its account of what was not read, and reads nothing. A ranking holds its rows itself, so it outlives the
 * match lists it ranked.
 */
const RANKINGS = { maxEntries: 32, maxRows: 200_000 };
const rankings = new Map<string, Ranking>();
let rankedRows = 0;
const current = (r: Ranking) => performance.now() - r.at < settings.ttlMs;

function dropRanking(key: string): void {
  const old = rankings.get(key);
  if (!old) return;
  rankings.delete(key);
  rankedRows -= old.rows.length;
}

function savedRanking(key: string): Ranking | undefined {
  const r = rankings.get(key);
  if (!r) return undefined;
  if (!current(r)) {
    dropRanking(key);
    return undefined;
  }
  rankings.delete(key);
  rankings.set(key, r);
  return r;
}

function saveRanking(key: string, r: Ranking): void {
  dropRanking(key);
  for (const [k, v] of rankings) if (!current(v)) dropRanking(k);
  if (settings.ttlMs <= 0 || r.rows.length > RANKINGS.maxRows) return;
  for (const k of rankings.keys()) {
    if (rankings.size < RANKINGS.maxEntries && rankedRows + r.rows.length <= RANKINGS.maxRows) break;
    dropRanking(k);
  }
  rankings.set(key, r);
  rankedRows += r.rows.length;
}

/**
 * Rank the matches by their figures: the largest first (ties by chain and address), then those holding none of the
 * assets read, then those whose read failed, then those not read, each by chain and address.
 */
function rankByHoldings(m: MatchedQuery, lists: { chainId: number; matches: FunctionSearchRow[] }[], values: Map<number, Map<string, Held | null>>,
  chains: ChainHoldings[], stopped: RankingStop | null): Ranking {
  const positive: [FunctionSearchRow, Held][] = [];
  const none: [FunctionSearchRow, Held][] = [];
  const failed: FunctionSearchRow[] = [];
  const notRead: FunctionSearchRow[] = [];
  for (const { chainId, matches } of lists) {
    const got = values.get(chainId);
    for (const row of matches) {
      const held = got?.get(row.address);
      if (held === undefined) notRead.push(row);
      else if (held === null) failed.push(row);
      else if (held.usd > 0) positive.push([row, held]);
      else none.push([row, held]);
    }
  }
  positive.sort(([a, x], [b, y]) => y.usd - x.usd || a.chainId - b.chainId || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  const rows: FunctionSearchRow[] = [];
  const held: (Held | null | undefined)[] = [];
  for (const [row, h] of positive) { rows.push(row); held.push(h); }
  for (const [row, h] of none) { rows.push(row); held.push(h); }
  for (const row of failed) { rows.push(row); held.push(null); }
  for (const row of notRead) { rows.push(row); held.push(undefined); }
  return { at: performance.now(), rows, held, total: m.total, byChain: m.byChain.map((c) => ({ ...c })), coverage: coverageOf(m.chains),
    summary: { held: positive.length, none: none.length, unavailable: failed.length + notRead.length, unread: notRead.length, stopped: notRead.length ? stopped : null, chains } };
}

type IndexedRow = {
  address: string;
  name: string | null;
  implementation: string | null;
  proxy_kind: string | null;
  effective_hash: string | null;
  seen_status: string | null;
  code_proxy: string | null;
  code_target: string | null;
};
const effectiveHash = `CASE WHEN a.status = 'nocode' THEN NULL WHEN a.status = 'mismatch' THEN a.code_hash
  ELSE COALESCE(c.code_hash, CASE WHEN a.status = 'ok' THEN a.code_hash END) END`;

function rowsByAddress(chainId: number, addresses: Iterable<string>): IndexedRow[] {
  const list = [...new Set(addresses)];
  const out: IndexedRow[] = [];
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    out.push(...stmt(`SELECT c.address, c.name, c.implementation, c.proxy_kind, ${effectiveHash} AS effective_hash,
      a.status AS seen_status, b.proxy AS code_proxy, b.proxy_target AS code_target
      FROM contracts c LEFT JOIN bytecode_addresses a ON a.chain_id = c.chain_id AND a.address = c.address
      LEFT JOIN bytecode_code b ON b.code_hash = ${effectiveHash}
      WHERE c.chain_id = ? AND c.address IN (${part.map(() => '?').join(',')})`).all(chainId, ...part) as IndexedRow[]);
  }
  return out;
}

/** Index-only code lookup, including settled observations that supersede a stale indexed hash. */
function rowsForHashes(chainId: number, hashes: string[]): IndexedRow[] {
  if (!hashes.length) return [];
  const wanted = new Set(hashes);
  const addresses = new Set(addressesWithCode(chainId, hashes).map((r) => r.address));
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const part = hashes.slice(i, i + CHUNK);
    for (const r of stmt(functionSearchSql.checkedByCode(part.length)).all(chainId, ...part) as { address: string }[]) addresses.add(r.address);
  }
  return rowsByAddress(chainId, addresses).filter((r) => r.effective_hash !== null && wanted.has(r.effective_hash));
}

const isMinimal = (r: IndexedRow) => (r.code_proxy === 'eip1167' || r.code_proxy === 'forwarder') && !!r.code_target;

/**
 * One-hop reverse proxy edges from actual direct matches only. Following an implementation hint through a second
 * storage-based proxy would use the wrong deployment's storage. contracts_impl, bytecode_code_proxy_target and
 * contracts_code provide indexed candidate sets; primary-key reads validate current local observations. A settled
 * minimal-proxy target wins over a stale implementation hint. Nocode rows never acquire an interface.
 */
function proxyEdges(chainId: number, targets: string[]): Map<string, IndexedRow[]> {
  const linked: { address: string }[] = [];
  const shells = new Set<string>();
  for (let i = 0; i < targets.length; i += CHUNK) {
    const part = targets.slice(i, i + CHUNK);
    linked.push(...stmt(functionSearchSql.linkedTo(part.length)).all(chainId, ...part) as { address: string }[]);
    for (const row of stmt(`SELECT code_hash FROM bytecode_code WHERE proxy_target IN (${marks(part.length)}) AND proxy IN ('eip1167', 'forwarder')`).all(...part) as { code_hash: string }[]) shells.add(row.code_hash);
  }
  const candidates = new Map<string, IndexedRow>();
  for (const row of rowsByAddress(chainId, linked.map((r) => r.address))) candidates.set(row.address, row);
  for (const row of rowsForHashes(chainId, [...shells])) candidates.set(row.address, row);
  const edges = new Map<string, IndexedRow[]>();
  const targetSet = new Set(targets);
  for (const row of candidates.values()) {
    if (row.seen_status === 'nocode' || row.code_proxy === 'blueprint') continue;
    // A changed runtime invalidates the old index's implementation hint. Only an observed stateless shell carries
    // its own authoritative target; a different runtime must not inherit the previous proxy's interface.
    if (row.seen_status === 'mismatch' && !isMinimal(row)) continue;
    const target = isMinimal(row) ? row.code_target : row.implementation;
    if (!target || target === row.address || !targetSet.has(target)) continue;
    const bucket = edges.get(target);
    if (bucket) bucket.push(row);
    else edges.set(target, [row]);
  }
  return edges;
}

/** Count effective indexed code even when a successful address check exists but its analysis is still missing. */
function searchCoverage(chainId: number): ChainCoverage {
  const row = stmt(`SELECT
    COALESCE(SUM(${effectiveHash} IS NOT NULL AND b.id IS NULL), 0) AS unanalyzed,
    COALESCE(SUM(${effectiveHash} IS NULL AND COALESCE(a.status, '') != 'nocode' AND c.status NOT IN ('queued', 'fetching')), 0) AS unchecked,
    COUNT(DISTINCT CASE WHEN b.version < ? AND COALESCE(b.proxy, '') != 'blueprint' THEN b.id END) AS stale
    FROM contracts c LEFT JOIN bytecode_addresses a ON a.chain_id = c.chain_id AND a.address = c.address
    LEFT JOIN bytecode_code b ON b.code_hash = ${effectiveHash} WHERE c.chain_id = ?`)
    .get(ANALYZER_VERSION, chainId) as { unanalyzed: number; unchecked: number; stale: number };
  return { chainId, ...row };
}

/**
 * Apply a selector filter only to a caller-supplied inventory. Read index facts for those addresses
 * and their stored implementation links. The caller establishes the authorized scope before this lookup.
 */
export function filterIndexedDeployments(chainId: number, addresses: readonly string[], query: string): Set<string> {
  const selector = parseSelectorInput(query);
  if (selector === null || !addresses.length) return new Set();
  const candidates = rowsByAddress(chainId, addresses);
  const targetOf = (row: IndexedRow) => {
    if (row.seen_status === 'nocode' || row.code_proxy === 'blueprint') return null;
    if (isMinimal(row)) return row.code_target;
    return row.seen_status === 'mismatch' ? null : row.implementation;
  };
  const links = new Map(rowsByAddress(chainId, candidates.flatMap((row) => {
    const target = targetOf(row);
    return target && target !== row.address ? [target] : [];
  })).map((row) => [row.address, row]));
  const matches = stmt(`SELECT 1 FROM bytecode_code b
    JOIN bytecode_selectors s ON s.code_id = b.id
    WHERE b.code_hash = ? AND s.selector = ? AND COALESCE(b.proxy, '') != 'blueprint'`);
  const direct = (row?: IndexedRow) => !!row?.effective_hash && !!matches.get(row.effective_hash, selector);
  return new Set(candidates.filter((row) => {
    const target = targetOf(row);
    return direct(row) || (target && direct(links.get(target)));
  }).map((row) => row.address));
}

function keptCoverage(chainId: number): ChainCoverage {
  const hit = coverageCache.get(chainId);
  if (fresh(hit)) return hit.value;
  const value = searchCoverage(chainId);
  if (settings.ttlMs > 0) coverageCache.set(chainId, { at: performance.now(), value });
  return value;
}

/** One chain's deployments that run code with the selector, each once, ordered by address. */
function chainMatches(chainId: number, codeHashes: string[]): FunctionSearchRow[] {
  const matches = new Map<string, FunctionSearchRow>();
  for (const row of rowsForHashes(chainId, codeHashes)) matches.set(row.address, { chainId, address: row.address, name: row.name, match: 'direct', implementation: isMinimal(row) ? row.code_target : row.implementation });
  if (matches.size) {
    const edges = proxyEdges(chainId, [...matches.keys()]);
    const queue = [...matches.keys()];
    for (let i = 0; i < queue.length; i++) {
      const target = queue[i];
      for (const row of edges.get(target) ?? []) {
        if (matches.has(row.address)) continue;
        const implementation = isMinimal(row) ? row.code_target : row.implementation;
        matches.set(row.address, { chainId, address: row.address, name: row.name ?? matches.get(target)?.name ?? null,
          match: isMinimal(row) || row.proxy_kind === 'eip1167' ? 'clone' : 'proxy', implementation });
      }
    }
  }
  return [...matches.values()].sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
}

/**
 * chainMatches from what is kept, else matched now (codeHashes is read only then) and kept. used collects the keys
 * of one search, which keeping its later chains must not evict.
 */
function keptMatches(selector: number, chainId: number, codeHashes: () => string[], used: Set<string>): FunctionSearchRow[] {
  const key = `${selector}|${chainId}`;
  used.add(key);
  const hit = matchCache.get(key);
  if (fresh(hit)) {
    matchCache.delete(key);
    matchCache.set(key, hit);
    return hit.value;
  }
  const rows = chainMatches(chainId, codeHashes());
  keepMatches(key, rows, used);
  return rows;
}

function namesFromCache(selector?: number, name?: string): { selector: number; signature: string }[] {
  const out: { selector: number; signature: string }[] = [];
  // This is the small local naming cache, never a deployment/source scan. LIKE is only a prefilter: every cached
  // string is then validated canonically and against its actual selector, including built-in selector collisions.
  const escaped = name?.replace(/[\\%_]/g, '\\$&');
  const rows = selector !== undefined
    ? stmt('SELECT selector, names FROM bytecode_signatures WHERE selector = ?').all(selector)
    : stmt("SELECT selector, names FROM bytecode_signatures WHERE names LIKE ? ESCAPE '\\'").all(`%"${escaped}(%`);
  for (const row of rows as { selector: number; names: string }[]) {
    let names: unknown;
    try { names = JSON.parse(row.names); } catch { continue; }
    if (!Array.isArray(names)) continue;
    for (const signature of names) if (acceptName(row.selector, signature) && (!name || signature.slice(0, signature.indexOf('(')) === name))
      out.push({ selector: row.selector, signature });
  }
  return out;
}

function knownNames(selector: number): string[] {
  return [...new Set([...(BUILTIN.get(selector) ?? []), ...namesFromCache(selector).map((r) => r.signature)])].sort();
}

export function searchKnownFunctionNames(name: string) {
  const signatures = new Map<string, number>();
  for (const [selector, names] of BUILTIN) for (const signature of names)
    if (signature.slice(0, signature.indexOf('(')) === name) signatures.set(signature, selector);
  for (const row of namesFromCache(undefined, name)) signatures.set(row.signature, row.selector);
  const sorted = [...signatures].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { kind: 'signatures' as const, name, signatures: sorted.slice(0, FUNCTION_SEARCH_PAGE_SIZE)
    .map(([signature, selector]) => ({ signature, selector: selectorHex(selector) })), truncated: sorted.length > FUNCTION_SEARCH_PAGE_SIZE };
}

/** A valid query for one selector: the selector, the signature to show (null when not unique), the page. */
type SelectorQuery = { kind: 'selector'; selector: number; signature: string | null; page: number; offset: number };
type MatchedQuery = Omit<SelectorQuery, 'kind'> & {
  kind: 'matched';
  chains: number[];
  lists: { chainId: number; matches: FunctionSearchRow[] }[];
  byChain: { chainId: number; count: number }[];
  total: number;
};

/** Validate a query: a bare name answers its known overloads; a signature or selector gives the selector to match. */
function parseQuery(query: string, opts: { chainId?: number; page?: number }): ReturnType<typeof searchKnownFunctionNames> | SelectorQuery {
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q || q.length > 300) throw httpError(400, 'Enter a function name, ABI signature or 4-byte selector, up to 300 characters.');
  const page = opts.page ?? 1;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger((page - 1) * FUNCTION_SEARCH_PAGE_SIZE))
    throw httpError(400, 'page must be a positive safe integer.');
  if (opts.chainId !== undefined && !isChainId(opts.chainId)) throw httpError(400, 'Choose a supported numeric chainId.');
  if (NAME.test(q)) return searchKnownFunctionNames(q);
  const hexInput = /^0x/i.test(q);
  const signature = hexInput ? null : canonicalSignature(q);
  const selector = parseSelectorInput(hexInput ? q.toLowerCase() : q);
  if (selector === null) {
    throw httpError(400, hexInput
      ? 'A 4-byte selector must be 0x followed by exactly 8 hex digits, like 0x70a08231.'
      : 'Enter one function name, ABI signature or 4-byte selector.');
  }
  const known = knownNames(selector);
  return { kind: 'selector', selector, signature: signature ?? (known.length === 1 ? known[0] : null), page, offset: (page - 1) * FUNCTION_SEARCH_PAGE_SIZE };
}

/** Every chain's matches in scope for a selector (kept lists). */
function matchSelector(p: SelectorQuery, chainId?: number): MatchedQuery {
  let hashes: string[] | undefined;
  const codeHashes = () => (hashes ??= (stmt("SELECT b.code_hash FROM bytecode_selectors s JOIN bytecode_code b ON b.id = s.code_id WHERE s.selector = ? AND (b.proxy IS NULL OR b.proxy != 'blueprint')")
    .all(p.selector) as { code_hash: string }[]).map((r) => r.code_hash));
  const chains = chainId === undefined ? CHAINS.map((c) => c.id).sort((a, b) => a - b) : [chainId];
  const byChain: { chainId: number; count: number }[] = [];
  const lists: { chainId: number; matches: FunctionSearchRow[] }[] = [];
  let total = 0;
  const used = new Set<string>();
  for (const id of chains) {
    const matches = keptMatches(p.selector, id, codeHashes, used);
    if (matches.length) byChain.push({ chainId: id, count: matches.length });
    lists.push({ chainId: id, matches });
    total += matches.length;
  }
  return { ...p, kind: 'matched', chains, lists, byChain, total };
}

/** Validate a query and match it: a bare name's known overloads, or every chain's matches in scope. */
function matchQuery(query: string, opts: { chainId?: number; page?: number }): ReturnType<typeof searchKnownFunctionNames> | MatchedQuery {
  const p = parseQuery(query, opts);
  return p.kind === 'signatures' ? p : matchSelector(p, opts.chainId);
}

function coverageOf(chains: number[]): Coverage {
  const byChain = chains.map((chainId) => ({ ...keptCoverage(chainId) }));
  return { complete: byChain.every((c) => c.unanalyzed === 0 && c.unchecked === 0 && c.stale === 0),
    unanalyzed: byChain.reduce((n, c) => n + c.unanalyzed, 0), unchecked: byChain.reduce((n, c) => n + c.unchecked, 0),
    stale: byChain.reduce((n, c) => n + c.stale, 0), byChain };
}

function matchesAnswer(m: MatchedQuery, rank: FunctionSearchRank, rows: RankedRow[]) {
  return { kind: 'matches' as const, selector: selectorHex(m.selector), signature: m.signature, rank, total: m.total, page: m.page,
    pageSize: FUNCTION_SEARCH_PAGE_SIZE, byChain: m.byChain, rows, coverage: coverageOf(m.chains) };
}

/** The search in the address order: stored records only, no network request. */
export function functionSearch(query: string, opts: { chainId?: number; page?: number } = {}) {
  const m = matchQuery(query, opts);
  if (m.kind === 'signatures') return m;
  // Only the requested 50 response rows, as copies: the kept list answers later requests too.
  const rows: RankedRow[] = [];
  let before = 0;
  for (const { matches } of m.lists) {
    if (rows.length >= FUNCTION_SEARCH_PAGE_SIZE) break;
    if (before + matches.length > m.offset) {
      const start = Math.max(0, m.offset - before);
      for (const row of matches.slice(start, start + FUNCTION_SEARCH_PAGE_SIZE - rows.length)) rows.push({ ...row });
    }
    before += matches.length;
  }
  return matchesAnswer(m, 'address', rows);
}

/**
 * The search in either order. rank=holdings ranks every match in scope by what it holds now (rankByHoldings). A first
 * page reads what is not kept (holdings.ts: kept 30 minutes per address, one read at a time, within an hourly budget)
 * and is kept as this client's ranking of the selector and scope (rankings). A page asked for without a read (a later
 * page, or `read` false) is a page of that ranking when there is one, and otherwise ranks the figures kept now; it
 * reads nothing.
 */
export async function rankedFunctionSearch(query: string, opts: { chainId?: number; page?: number; rank?: FunctionSearchRank; read?: boolean; signal?: AbortSignal; client?: string } = {}) {
  const rank = opts.rank ?? 'address';
  if (!FUNCTION_SEARCH_RANKS.includes(rank)) throw httpError(400, 'rank must be address or holdings.');
  if (rank === 'address') return functionSearch(query, opts);
  const p = parseQuery(query, opts);
  if (p.kind === 'signatures') return p;
  const key = `${opts.client ?? ''}|${p.selector}|${opts.chainId ?? 'all'}`;
  const reuse = p.page > 1 || opts.read === false;
  let ranking = reuse ? savedRanking(key) : undefined;
  if (!ranking) {
    const m = matchSelector(p, opts.chainId);
    const max = maxRankedDeployments();
    if (m.total > max) {
      const n = `${m.total.toLocaleString('en-US')} indexed deployments share this selector`;
      const limit = `more than the ${max.toLocaleString('en-US')} a live holdings ranking reads`;
      throw httpError(400, opts.chainId === undefined ? `${n} on all chains: ${limit}. Choose one chain, or rank by chain and address.`
        : `${n} on ${CHAINS.find((c) => c.id === opts.chainId)?.name ?? `chain ${opts.chainId}`}: ${limit}. Rank by chain and address instead.`);
    }
    const lists = m.lists.filter((l) => l.matches.length);
    const { values, chains, stopped } = await holdingsOf(lists.map(({ chainId, matches }) => ({ chainId, addresses: matches.map((r) => r.address) })),
      { signal: opts.signal, client: opts.client, read: !reuse });
    ranking = rankByHoldings(m, lists, values, chains, reuse ? 'kept' : stopped);
    // Only a ranking that read is kept: a page that read nothing ranks the kept figures again next time, so requests that
    // cost nothing cannot push other visitors' rankings out.
    if (!reuse) saveRanking(key, ranking);
  }
  const rows: RankedRow[] = [];
  for (let i = p.offset; i < Math.min(p.offset + FUNCTION_SEARCH_PAGE_SIZE, ranking.rows.length); i++) {
    const held = ranking.held[i];
    rows.push({ ...ranking.rows[i], heldUsd: held ? held.usd : null, heldAt: held ? held.block : null, heldAssets: held ? held.assets.map((a) => ({ ...a })) : [],
      heldUnpriced: held ? [...held.unpriced] : [], heldStatus: held ? 'read' : held === null ? 'failed' : 'unread' });
  }
  const { summary, coverage } = ranking;
  return { kind: 'matches' as const, selector: selectorHex(p.selector), signature: p.signature, rank: 'holdings' as const, total: ranking.total, page: p.page,
    pageSize: FUNCTION_SEARCH_PAGE_SIZE, byChain: ranking.byChain.map((c) => ({ ...c })),
    holdings: { basis: HOLDINGS_BASIS, held: summary.held, none: summary.none, unavailable: summary.unavailable, unread: summary.unread, stopped: summary.stopped,
      chains: summary.chains.map((c) => ({ chainId: c.chainId, assets: [...c.assets], unpriced: [...c.unpriced] })) },
    rows, coverage: { ...coverage, byChain: coverage.byChain.map((c) => ({ ...c })) } };
}
