import zlib from 'node:zlib';
import { redact } from '../config.ts';
import { DEFAULT_CHAIN, getChain, isChainId } from '../chains.ts';
import { now, sha256, stmt, tx } from '../db/db.ts';
import { satisfies, validateRange } from '../util/semver.ts';
import { blockTimestamp, uncachedCount, valueAtRisk, valueChain, type ChainValuation, type Valuation, type ValueGap } from '../value/valuation.ts';
import { tokensFor } from '../value/tokens.ts';
import { chunk } from '../util/async.ts';
import { canonicalJson } from '../util/json.ts';
import { log } from '../util/log.ts';
import {
  CANDIDATE_COLUMNS,
  CORE_QUERY_KEYS,
  EXEMPT_COST,
  codeAnalyzers,
  conditionFieldOwners,
  conditions,
  declaredFields,
  httpError,
  resultEnrichers,
  type AssetOut,
  type CandidateRow,
  type Condition,
  type ConditionCtx,
  type CostCtx,
} from '../core/registry.ts';
import { regexBudgetMs, scanNames, scanSources } from './regex.ts';

export { canonicalJson };

/**
 * The core question: "given a bug signature, who runs this code and how much value sits behind it?"
 *
 * 1. Find verified contracts whose source matches the signature (compiler range, features, inheritance,
 *    library file versions, source regex) — or, for query-by-example, everything sharing code with one address.
 * 2. Expand to every deployment that runs that code: EIP-1167 clones and proxies pointing at a match,
 *    plus unverified contracts with byte-identical runtime code.
 * 3. Value each deployment at the chosen block and rank by value at risk.
 * 4. Hash-commit the ranked list so a responder can later prove exactly who was on it, and when.
 *
 * Steps 1–3 run per chain: proxy links, factories and blocks never cross chains. Query-by-example is the one
 * cross-chain link: the example's source and bytecode fingerprints are looked for on every chain of the query.
 *
 * Extension points (src/core/registry.ts): registered conditions add to step 1 (seed and/or filter candidates),
 * valuation adapters add held value in step 3 (src/value/valuation.ts valueChain), and result enrichers fill
 * row.extras on frozen copies of the returned rows after the commitment. Regex conditions run in a worker under a
 * time budget (regex.ts), so one query cannot hang the server.
 *
 * Partial lists: when a regex scan stops at its budget, or a condition reports it could not check every candidate,
 * the list may be missing deployments. runQuery then fails with 422 unless the caller passes allowPartial; an
 * accepted partial result says so in `partial`, `warnings` and the commitment (version 3).
 */
export type LibCond = { lib?: string; file: string; version?: string };
export type Query = {
  /** Chains to search, by id (default [1]). */
  chains?: number[];
  /** Block per chain, keyed by chain id: { "1": 17802130, "8453": "latest" }. See queryBlocks(). */
  blocks?: Record<string, number | 'latest'>;
  language?: 'solidity' | 'vyper';
  compiler?: string;
  features?: string[];
  inherits?: string[];
  libraries?: LibCond[];
  sourceRegex?: string;
  nameRegex?: string;
  sameCodeAs?: string;
  /** Chain the sameCodeAs example lives on (default: the first chain of the query where it is indexed). */
  sameCodeChain?: number;
  includeProxies?: boolean;
  /** Block to value at: a number on a single-chain query, or 'latest' for every chain. */
  block?: number | 'latest';
  minUsd?: number;
  limit?: number;
  value?: boolean;
  tokenSelf?: boolean;
  label?: string;
};

export type MatchKind = 'direct' | 'clone' | 'proxy' | 'same-code' | 'same-source';
export type ResultRow = {
  rank: number;
  chainId: number;
  address: string;
  name: string | null;
  language: string | null;
  compilerVersion: string | null;
  match: MatchKind;
  role: 'deployment' | 'implementation';
  implementation: string | null;
  proxyKind: string | null;
  factory: string | null;
  evidence: string[];
  /** What the contract holds: the native coin, the major tokens (never its own token) and valuation adapters' assets. */
  heldUsd: number;
  /** "Issued": the contract's own token supply × price, when it is a priced token. */
  tokenUsd: number;
  /**
   * Value at risk: max(heldUsd, tokenUsd). A wrapper or backed token holds what backs its supply (WETH holds the
   * ETH its supply claims), so the two are the same money and are never added together.
   */
  totalUsd: number;
  /** The three largest assets; `source` names the valuation adapter for assets the core does not price itself. */
  topAssets: { symbol: string; usd: number; source?: string }[];
  securityContact: string | null;
  verified: boolean;
  /** Room for per-row data from later stages (owners, contacts, alerts). Always present, {} by default. */
  extras: Record<string, unknown>;
  /**
   * Added: set when the core's value of this row is incomplete this time (ValueGap): 'read' (a balance or supply read
   * got no answer: the value lacks it), 'price' (a price source did not answer for its own supply: left out) or 'cap'
   * (its own-supply cap is unknown: own supply counted only up to what it holds). Absent when the core value is
   * complete. Valuation adapters' gaps are listed in QueryResult.unsettled. Not part of the commitment.
   */
  valueIncomplete?: ValueGap;
};
export type ChainCoverage = { indexed: number; verified: number; byLanguage: Record<string, number> };
export type Coverage = ChainCoverage & { byChain: Record<string, ChainCoverage> };
export type QueryResult = {
  query: Query;
  /** Chains searched, in query order. */
  chains: number[];
  /** Block each chain was valued at, keyed by chain id; null when nothing on that chain was valued. */
  blocks: Record<string, number | null>;
  /** The first chain's block (kept for single-chain clients). */
  block: number | null;
  generatedAt: number;
  tookMs: number;
  counts: { sourceMatches: number; deployments: number; withValue: number; returned: number };
  /** Per-chain counts and value, before the row limit (distinctUsd: see QueryResult.distinctUsd). */
  byChain: Record<string, { sourceMatches: number; deployments: number; withValue: number; totalUsd: number; distinctUsd: number }>;
  /** The rows' value at risk added up, before the row limit (layers of the same funds each count: see distinctUsd). */
  totalUsd: number;
  /**
   * Added: totalUsd without the value a row holds in another row's token (a gauge holding a listed pool's LP token, a
   * vault holding a listed vault's shares): each row counts totalUsd × the share of its held value that is not another
   * row of the same list. A lower bound on the double counting (a layer the adapters do not report is still counted
   * twice). Not part of the commitment.
   */
  distinctUsd: number;
  /**
   * Added: every value is complete. False when a valuation adapter failed, timed out or skipped addresses, a price
   * source did not answer for a contract's own supply, or a balance or supply read got no answer (see warnings): the
   * same query run again values those parts again and may rank them higher. Not part of the commitment.
   */
  settled: boolean;
  /**
   * Added: the returned rows whose value is incomplete, per chain id: the core's value (results[i].valueIncomplete) or
   * a valuation adapter's part did not answer this time. Rows not listed are complete. Always present on results of
   * this core ({} when every value is complete or nothing was valued). Not part of the commitment.
   */
  unsettled?: Record<string, string[]>;
  /**
   * Added: what was left incomplete this time, over every deployment the query valued (all chains, before minUsd and the
   * row limit, so rows a later run could rank higher count too): `valued`, how many were valued; `core`, how many have
   * an incomplete core value (ResultRow.valueIncomplete: a read, an own-supply price or a cap); `adapters`, per
   * valuation adapter id, how many it did not answer for (failed, timed out, skipped). All zero and `{}` when every
   * value is complete. A caller that runs a query again until it settles judges by these (replays leave bounded
   * adapters' gaps, ValuationAdapter.bounded, out and report them apart). Not part of the commitment.
   */
  gaps?: QueryGaps;
  /**
   * Added: per chain id, the valuation adapters that cannot run on that chain at all, as configured, with why
   * (ChainValuation.unavailable: the adapter threw an error with `unavailable: true`, e.g. holdings on a chain no
   * Blockscout route reaches). Their gaps are in `settled`, `unsettled` and `gaps` like any adapter's, but they never
   * fill in on that chain, so a reader comparing values over time leaves them out there (search-ux compare does when
   * both runs share one). Any other adapter failure is of this run only (asked again next time). Always present on
   * results of this core ({} when none). Not part of the commitment.
   */
  unavailable?: Record<string, Record<string, string>>;
  commitment: { id: string; listHash: string; version: number } | null;
  coverage: Coverage;
  results: ResultRow[];
  /** Things the reader should know: a regex scan stopped at its time budget, an adapter or enricher failed. */
  warnings: string[];
  /**
   * Added: the list may be missing matching deployments (a regex scan stopped at its budget, a condition could not
   * check everything; the reasons are in warnings). Only returned when the caller passed allowPartial. Committed.
   */
  partial: boolean;
};

/** QueryResult.gaps: what was left incomplete, part by part, over every deployment valued. */
export type QueryGaps = { valued: number; core: number; adapters: Record<string, number> };

/** Options for one run of a query (not part of the Query, so never committed). */
export type RunOptions = {
  /** Accept a partial list instead of failing with 422 (see QueryResult.partial). */
  allowPartial?: boolean;
  /**
   * Called once before valuation with how many deployments need a fresh valuation (uncached RPC and price work) and
   * how many will be valued in all. Throw (an httpError) to refuse the query: the HTTP API uses it for cost limits.
   */
  beforeValuation?: (uncached: number, total: number) => void;
  /**
   * Added: what the caller may spend on work outside the core's own limits, handed to registered conditions and result
   * enrichers as ctx.cost (default: exempt, as for the CLI and jobs). The HTTP API passes the caller's ctx.cost.
   */
  cost?: CostCtx;
  /** Added: called as the query moves on (stage changes, and fresh valuations computed on a chain: done of total). */
  progress?: (p: QueryProgress) => void;
  /**
   * Added: who waits for the result, handed to valuation adapters (AdapterCtx.priority): 'interactive' for a person (the
   * HTTP API and the CLI pass it), 'background' (the default) for jobs, schedules and replays, so work nobody waits
   * for leaves shared reserves (the Blockscout credit reserve) alone.
   */
  priority?: 'interactive' | 'background';
  /**
   * Added: the matches alone (off by default). Nothing is valued (as with value: false, whatever the query says), no
   * result enricher runs (they may call other services: controls reads the chain, contacts looks teams up), and nothing
   * is stored: `commitment` is null. The rows, counts, match kinds and coverage are those the normal path returns for
   * the same query with value: false. For readers of the index that must not touch the network or write, such as the
   * public check's index builder (src/features/public-check).
   */
  matchOnly?: boolean;
};

/** Where a running query is: matching code, valuing (fresh values computed so far), running adapters, enriching rows. */
export type QueryProgress = { stage: 'matching' | 'valuing' | 'adapters' | 'enriching'; chainId?: number; done?: number; total?: number };

type Row = CandidateRow;
const COLS = CANDIDATE_COLUMNS;

const FRIENDLY: Record<string, string> = {
  'vy:nonreentrant': 'uses @nonreentrant',
  'vy:nonreentrant-shared-key': 'several functions share one @nonreentrant key',
  'vy:raw-call': 'makes raw_call (can send ETH)',
  'sol:delegatecall': 'uses delegatecall',
  'sol:erc2771': 'ERC-2771 meta-transactions',
  'sol:multicall': 'exposes multicall(bytes[])',
};
const friendly = (f: string) => FRIENDLY[f] ?? f;

/**
 * The evidence line a compiler condition gives a source match, e.g. 'vyper 0.2.15 within "0.2.15 || 0.2.16 || 0.3.0"'.
 * Shared with views that also show the row's compiler (the CLI table), so they can tell this line apart exactly.
 */
export const compilerEvidence = (language: string | null, version: string | null, range: string): string => `${language} ${version} within "${range}"`;

/** "utils/MulticallUpgradeable.sol" and "utils/Multicall.sol" are the same file for matching purposes. */
const normLibFile = (s: string) => s.replace(/Upgradeable(?=\.sol$)/, '');
export function libFileMatches(libFile: string, wanted: string): boolean {
  const a = normLibFile(libFile);
  const b = normLibFile(wanted.replace(/^\/+/, ''));
  return a === b || a.endsWith(`/${b}`) || (!b.includes('/') && a.split('/').pop() === b);
}

/** The chains a query searches: deduplicated, in the order given, Ethereum when none are given. */
export function queryChains(q: Query): number[] {
  return Array.isArray(q.chains) && q.chains.length ? [...new Set(q.chains)] : [DEFAULT_CHAIN];
}

/**
 * The block each chain is valued at, keyed by chain id:
 *   1. blocks["<chainId>"] when given;
 *   2. otherwise `block`: 'latest' applies to every chain, a number to the one chain that `blocks` leaves out;
 *   3. otherwise 'latest'.
 * A block number only means something on one chain, so validateQuery rejects a numeric `block` that would apply
 * to more than one chain (several chains and no `blocks` map, or a map that leaves several chains out).
 */
export function queryBlocks(q: Query): Record<string, number | 'latest'> {
  const out: Record<string, number | 'latest'> = {};
  for (const c of queryChains(q)) out[String(c)] = q.blocks?.[String(c)] ?? q.block ?? 'latest';
  return out;
}

const isBlock = (b: unknown) => b === 'latest' || (typeof b === 'number' && Number.isInteger(b) && b >= 0);

export function validateQuery(q: Query): string[] {
  const errs: string[] = [];
  if (q.compiler) {
    const e = validateRange(q.compiler);
    if (e) errs.push(`compiler: ${e}`);
  }
  for (const l of q.libraries ?? []) {
    if (!l.file) errs.push('library: file is required');
    if (l.version) {
      const e = validateRange(l.version);
      if (e) errs.push(`library ${l.file}: ${e}`);
    }
  }
  // Length caps for untrusted callers live in the HTTP sanitizer (REGEX_LIMITS); here only a sanity bound, since the
  // scan itself runs in a worker under the time budget.
  for (const [k, v] of [
    ['sourceRegex', q.sourceRegex],
    ['nameRegex', q.nameRegex],
  ] as const) {
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string') errs.push(`${k}: must be a string`);
    else if (v.length > MAX_REGEX_LENGTH) errs.push(`${k}: at most ${MAX_REGEX_LENGTH} characters (got ${v.length})`);
    else {
      try {
        new RegExp(v, 'm');
      } catch (e) {
        errs.push(`${k}: ${(e as Error).message}`);
      }
    }
  }
  if (q.sameCodeAs && !/^0x[0-9a-fA-F]{40}$/.test(q.sameCodeAs)) errs.push('sameCodeAs: not an address');
  if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit >= 1)) errs.push('limit: must be a whole number of at least 1');
  if (q.minUsd !== undefined && !(typeof q.minUsd === 'number' && Number.isFinite(q.minUsd) && q.minUsd >= 0)) errs.push('minUsd: must be a number of at least 0');
  if (q.sameCodeChain !== undefined && !isChainId(q.sameCodeChain)) errs.push(`sameCodeChain: unknown chain ${String(q.sameCodeChain).slice(0, 24)}`);

  let chainsOk = true;
  if (q.chains !== undefined) {
    if (!Array.isArray(q.chains) || !q.chains.length) {
      errs.push('chains: pick at least one chain');
      chainsOk = false;
    } else
      for (const c of q.chains)
        if (!isChainId(c)) {
          errs.push(`chains: unknown chain ${String(c).slice(0, 24)}`);
          chainsOk = false;
        }
  }
  if (q.block !== undefined && !isBlock(q.block)) errs.push('block: must be "latest" or a block number');
  if (q.blocks !== undefined) {
    if (!q.blocks || typeof q.blocks !== 'object' || Array.isArray(q.blocks)) errs.push('blocks: must map chain ids to a block number or "latest"');
    else
      for (const [k, v] of Object.entries(q.blocks)) {
        if (!isChainId(Number(k))) errs.push(`blocks: unknown chain ${k.slice(0, 24)}`);
        else if (!isBlock(v)) errs.push(`blocks.${k}: must be "latest" or a block number`);
      }
  }
  if (chainsOk && typeof q.block === 'number') {
    const uncovered = queryChains(q).filter((c) => q.blocks?.[String(c)] === undefined);
    if (uncovered.length > 1)
      errs.push(
        'block: a block number belongs to one chain. With several chains, give each chain its own block: blocks {"1": 17802130, "8453": "latest"}, or on the CLI --block 1:17802130 --block base:latest.',
      );
  }
  if (chainsOk && q.blocks && typeof q.blocks === 'object' && !Array.isArray(q.blocks)) {
    // A block for a chain the query does not search would be silently ignored (values taken at 'latest').
    const searched = queryChains(q).map(String);
    for (const k of Object.keys(q.blocks))
      if (isChainId(Number(k)) && !searched.includes(k))
        errs.push(`blocks: ${getChain(Number(k)).name} (${k}) is not one of the query's chains (${searched.join(', ')}); add it to chains or drop its block`);
  }

  // Every field must be a core field or one a registered condition declares: an unknown field would be committed
  // with the list while nothing applied it (a typo, or the field of a feature that is not loaded).
  const owners = conditionFieldOwners();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || CORE_QUERY_KEYS.includes(k) || owners.has(k)) continue;
    errs.push(`unknown query field "${k.slice(0, 60)}": no core field or registered condition uses it (is the feature that adds it loaded?)`);
  }

  // Registered conditions: validate the active ones; a query whose only conditions are registered ones is fine.
  const active: Condition[] = [];
  for (const c of conditions()) {
    let on = false;
    try {
      on = !!c.active(q);
    } catch (e) {
      errs.push(`${c.key}: ${(e as Error).message ?? e}`);
      continue;
    }
    if (!on) continue;
    active.push(c);
    try {
      for (const e of c.validate?.(q) ?? []) errs.push(String(e));
    } catch (e) {
      errs.push(`${c.key}: ${(e as Error).message ?? e}`);
    }
  }
  const builtin = hasBuiltinCondition(q);
  const labels = conditions().map((c) => c.label);
  if (!builtin && !active.length)
    errs.push(`Add at least one condition (compiler, feature, inherits, library, source, name, ${labels.length ? `same code as, ${labels.join(', ')}` : 'or same code as'}).`);
  else if (!builtin && !active.some((c) => c.seed))
    errs.push(
      `${active.map((c) => c.label).join(', ')} can only narrow a search. Add a condition that selects contracts (compiler, feature, inherits, library, source, name, same code as${conditions()
        .filter((c) => c.seed)
        .map((c) => `, ${c.label}`)
        .join('')}).`,
    );
  return errs;
}

/** validateQuery's sanity bound on regex length (the HTTP API is stricter: REGEX_LIMITS). */
export const MAX_REGEX_LENGTH = 10_000;

/** A core source condition is present: the core produces candidates and registered conditions only narrow them. */
export function hasBuiltinCondition(q: Query): boolean {
  return !!(q.compiler || q.features?.length || q.inherits?.length || q.libraries?.length || q.sourceRegex || q.nameRegex || q.sameCodeAs);
}

/** Registered conditions that are on for this query (registration order). */
function activeConditions(q: Query): Condition[] {
  return conditions().filter((c) => {
    try {
      return !!c.active(q);
    } catch {
      return false;
    }
  });
}

/**
 * Query fields contributed by registered conditions, picked out of an untrusted body: each condition's sanitize(),
 * or, without one, a copy of each field it declares. Core fields are never taken from here. Used by the HTTP query
 * sanitizer and the CLI's --where. A sanitize() that returns a field its condition does not declare is a 500 (the
 * feature's bug), because dropping it would silently widen the list.
 */
export function conditionFields(body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) return out;
  const b = body as Record<string, unknown>;
  for (const c of conditions()) {
    const declared = Object.keys(declaredFields(c));
    let picked: Record<string, unknown>;
    if (c.sanitize) {
      try {
        picked = c.sanitize(b) ?? {};
      } catch (e) {
        throw Object.assign(new Error(`${c.key}: ${(e as Error).message ?? e}`), { status: (e as { status?: number }).status ?? 400 });
      }
    } else picked = Object.fromEntries(declared.filter((f) => Object.hasOwn(b, f)).map((f) => [f, b[f]]));
    for (const [k, v] of Object.entries(picked)) {
      if (v === undefined) continue;
      if (CORE_QUERY_KEYS.includes(k)) {
        log.warn(`condition ${c.key}: sanitize() returned core field "${k}"; ignored`);
        continue;
      }
      if (!declared.includes(k)) throw httpError(500, `condition ${c.key}: sanitize() returned "${k.slice(0, 60)}", which the condition does not declare in fields`);
      out[k] = v;
    }
  }
  return out;
}

/** Top-level body keys that are neither core query fields, request options nor fields of a registered condition. */
export function unknownQueryFields(body: Record<string, unknown>, requestOptions: readonly string[] = []): string[] {
  const owners = conditionFieldOwners();
  return Object.keys(body).filter((k) => body[k] !== undefined && !CORE_QUERY_KEYS.includes(k) && !requestOptions.includes(k) && !owners.has(k));
}

/** Per-query regex budget: one deadline for every regex scan of the query, across chains. */
type RegexBudget = { deadline: number; budgetMs: number; warnings: string[]; partial: string[] };

/** A scan that never got a slot (other queries' scans held them all): the query is refused, not answered partially. */
function busyError(): Error {
  return httpError(503, 'The server is busy with other regex scans; nothing was scanned. Try again in a few seconds.', { 'retry-after': '5' });
}

/**
 * code:* features exist only for contracts a code analyzer has handled: ask each analyzer how complete its features are
 * on this chain (CodeAnalyzer.coverage). Contracts not analyzed yet could be missing matches, so the list is partial
 * (422 unless allowPartial). An analyzer whose coverage check throws cannot vouch for its features: partial too.
 */
function codeCoverage(chainId: number, features: string[], budget: RegexBudget) {
  for (const a of codeAnalyzers()) {
    if (typeof a.coverage !== 'function') continue;
    let c: { pending: number; message?: string } | null;
    try {
      c = a.coverage(chainId, [...features]);
    } catch (e) {
      budget.partial.push(`Code analyzer ${a.id} could not say how much of ${getChain(chainId).name} it has analyzed (${redact((e as Error)?.message ?? e).slice(0, 200)}), so code-feature matches may be missing.`);
      continue;
    }
    if (!c || !(Number(c.pending) > 0)) continue;
    const fallback = `${c.pending} indexed contract(s) on ${getChain(chainId).name} are not analyzed by ${a.id} yet, so matches for ${features.join(', ')} among them are missing.`;
    budget.partial.push(String(c.message || fallback).slice(0, 500));
  }
}

async function sourceMatches(chainId: number, q: Query, evidence: Map<string, string[]>, budget: RegexBudget): Promise<Row[]> {
  // code:* features (opcode flags and bytecode compilers, written by code analyzers) describe unverified contracts
  // too, so a query asking for one also searches unverified rows. Every other source condition (compiler, language,
  // inherits, libraries, regexes, source features) only matches verified rows anyway. A minimal proxy (EIP-1167, and
  // the short forwarders stored as eip1167) is left out of that search: its own code is a DELEGATECALL shell, so it
  // would match code:delegatecall whatever it runs. It comes back through the expansion as a clone of its
  // implementation, when the implementation matches.
  const codeFeatures = (q.features ?? []).filter((f) => f.startsWith('code:'));
  const where: string[] = codeFeatures.length ? ['c.chain_id = ?', "(c.proxy_kind IS NULL OR c.proxy_kind != 'eip1167')"] : ['c.chain_id = ?', 'c.verified = 1'];
  const params: (string | number)[] = [chainId];
  if (codeFeatures.length) codeCoverage(chainId, codeFeatures, budget);
  if (q.language) {
    where.push('c.language = ?');
    params.push(q.language);
  }
  for (const f of q.features ?? []) {
    where.push('c.address IN (SELECT address FROM features WHERE chain_id = ? AND feature = ?)');
    params.push(chainId, f);
  }
  for (const group of q.inherits ?? []) {
    const alts = group
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean);
    where.push(`c.address IN (SELECT address FROM features WHERE chain_id = ? AND feature IN (${alts.map(() => '?').join(',')}))`);
    params.push(chainId, ...alts.map((a) => `inherits:${a}`));
  }
  let rows = stmt(`SELECT ${COLS} FROM contracts c WHERE ${where.join(' AND ')}`).all(...params) as Row[];

  if (q.compiler) rows = rows.filter((r) => satisfies(r.compiler_version, q.compiler));

  // Name regex: in a worker under the query's time budget (a contract name is attacker-chosen text).
  if (q.nameRegex) {
    const named = rows.filter((r) => r.name);
    const scan = await scanNames(
      q.nameRegex,
      named.map((r) => r.name!),
      budget.deadline,
    );
    if (scan.busy) throw busyError();
    rows = named.filter((_, i) => scan.hits.has(i));
    if (scan.timedOut)
      budget.partial.push(
        `Name regex stopped at the ${budget.budgetMs} ms budget on ${getChain(chainId).name}: ${scan.scanned} of ${scan.total} names checked, so matches among the rest are missing. Simplify the pattern or add conditions.`,
      );
  }

  for (const lib of q.libraries ?? []) {
    const kept: Row[] = [];
    for (const r of rows) {
      const files = stmt('SELECT path, lib, lib_file, lib_version FROM files WHERE chain_id = ? AND address = ? AND lib_file IS NOT NULL').all(chainId, r.address) as {
        path: string;
        lib: string;
        lib_file: string;
        lib_version: string | null;
      }[];
      const hit = files.find(
        (f) =>
          libFileMatches(f.lib_file, lib.file) &&
          (!lib.lib || f.lib === lib.lib || f.lib.startsWith(lib.lib)) &&
          (!lib.version || (f.lib_version != null && satisfies(f.lib_version, lib.version))),
      );
      if (hit) {
        kept.push(r);
        const ev = evidence.get(r.address) ?? [];
        ev.push(`${hit.lib_file} ${hit.lib_version ? `v${hit.lib_version}` : '(version unknown)'} from ${hit.lib}`);
        evidence.set(r.address, ev);
      }
    }
    rows = kept;
  }

  // Source regex: one scan per distinct source set, in a worker under the query's time budget.
  if (q.sourceRegex) {
    const keyOf = (r: Row) => r.sources_hash ?? r.address;
    const items: [string, number, string][] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      const k = keyOf(r);
      if (seen.has(k)) continue;
      seen.add(k);
      items.push([k, chainId, r.address]);
    }
    const scan = await scanSources(q.sourceRegex, items, budget.deadline);
    if (scan.busy) throw busyError();
    rows = rows.filter((r) => {
      const p = scan.hits.get(keyOf(r));
      if (p) {
        const ev = evidence.get(r.address) ?? [];
        ev.push(`source matches /${q.sourceRegex}/ in ${p.split('/').pop()}`);
        evidence.set(r.address, ev);
      }
      return !!p;
    });
    if (scan.timedOut)
      budget.partial.push(
        `Source regex stopped at the ${budget.budgetMs} ms budget on ${getChain(chainId).name}: ${scan.scanned} of ${scan.total} sources checked, so matches among the rest are missing. Narrow the query (language, compiler, features) or simplify the pattern.`,
      );
  }

  for (const r of rows) {
    const ev = evidence.get(r.address) ?? [];
    if (q.compiler) ev.unshift(compilerEvidence(r.language, r.compiler_version, q.compiler));
    for (const f of q.features ?? []) ev.push(friendly(f));
    if (q.inherits?.length) {
      const inh = (stmt("SELECT feature FROM features WHERE chain_id = ? AND address = ? AND feature LIKE 'inherits:%'").all(chainId, r.address) as { feature: string }[]).map((x) =>
        x.feature.slice(9),
      );
      const wanted = q.inherits.flatMap((g) => g.split('|').map((s) => s.trim()));
      ev.push(`inherits ${inh.filter((n) => wanted.includes(n)).join(' + ')}`);
    }
    evidence.set(r.address, ev);
  }
  return rows;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** A seed row with its source fingerprint (contracts.source_fingerprint, migration 021). */
type SeedRow = Row & { source_fingerprint?: string | null };
/** The query-by-example seed: the example and the implementation it runs, on the chain where it is indexed. */
type SameCodeHome = { chainId: number; target: string; seeds: SeedRow[] };

/** Row statuses whose code (and verified source, if any) have been fetched. */
const FETCHED_STATUSES = new Set(['fetched', 'unverified', 'clone']);
/** What a row that cannot serve as an example is waiting for, in words. */
const UNUSABLE: Record<string, string> = {
  queued: 'queued, not fetched yet',
  fetching: 'being fetched right now',
  error: 'its last fetch failed',
  nocode: 'no code at this address',
};

/**
 * A row can be the example only once it was fetched and has runtime code or verified source: a queued, fetching or
 * failed row has neither yet (it would match nothing but itself), and an address without code on a chain is not
 * the contract there.
 */
const usableExample = (r: Row & { status: string }) => FETCHED_STATUSES.has(r.status) && !!(r.code_hash || r.sources_hash);

/**
 * Where the example lives: sameCodeChain when given, else the first chain of the query (in query order) where the
 * address was fetched and has code or verified source. Nothing usable is a 404 whose details say so
 * ({unfetched: true, address, chains: the chains looked at, states: {"<chainId>": status} for rows that exist}), so a
 * client can index it on the right chain and run the query again.
 */
function sameCodeHome(q: Query, chains: number[]): SameCodeHome {
  const t = q.sameCodeAs!.toLowerCase();
  const candidates = q.sameCodeChain !== undefined ? [q.sameCodeChain] : chains;
  const states: Record<string, string> = {};
  for (const c of candidates) {
    const self = stmt(`SELECT ${COLS}, status, source_fingerprint FROM contracts WHERE chain_id = ? AND address = ?`).get(c, t) as (SeedRow & { status: string }) | undefined;
    if (!self) continue;
    states[String(c)] = self.status;
    if (!usableExample(self)) continue;
    const seeds: SeedRow[] = [self];
    if (self.implementation) {
      const impl = stmt(`SELECT ${COLS}, source_fingerprint FROM contracts WHERE chain_id = ? AND address = ?`).get(c, self.implementation) as SeedRow | undefined;
      if (impl) seeds.push(impl);
    }
    return { chainId: c, target: t, seeds };
  }
  const name = (c: number) => getChain(c).name;
  const where = candidates.length === 1 && candidates[0] === DEFAULT_CHAIN ? '' : ` on ${candidates.map(name).join(' or ')}`;
  const known = Object.entries(states);
  const message = known.length
    ? `${q.sameCodeAs} has no fetched code or source to compare${where} (${known
        .map(([c, s]) => `${name(Number(c))}: ${UNUSABLE[s] ?? 'no code or source stored'}`)
        .join('; ')}). Index it on the chain it is deployed on, then query again.`
    : `${q.sameCodeAs} is not in the index yet${where}. Index it first, then query again.`;
  throw httpError(404, message, undefined, { unfetched: true, address: t, chains: candidates, states });
}

/**
 * Everything on `chainId` sharing verified source or runtime bytecode with the example (or the implementation it runs):
 * identical files (sources_hash), the same files up to line endings, trailing whitespace, the explorer's verification
 * header and a single file's name (source_fingerprint: Etherscan and Sourcify serve the same verification differently),
 * or byte-identical runtime code.
 */
function sameCodeMatches(chainId: number, home: SameCodeHome, evidence: Map<string, string[]>): Row[] {
  const onHome = chainId === home.chainId;
  const ref = (a: string) => (onHome ? short(a) : `${short(a)} on ${getChain(home.chainId).name}`);
  const out = new Map<string, Row>();
  for (const s of home.seeds) {
    if (onHome) {
      out.set(s.address, s);
      evidence.set(s.address, [s.address === home.target ? 'the example contract' : `implementation behind ${short(home.target)}`]);
    }
    if (s.sources_hash) {
      for (const r of stmt(`SELECT ${COLS} FROM contracts WHERE chain_id = ? AND sources_hash = ?`).all(chainId, s.sources_hash) as Row[]) {
        if (!out.has(r.address)) {
          out.set(r.address, r);
          evidence.set(r.address, [`identical verified source to ${ref(s.address)}`]);
        }
      }
    }
    if (s.source_fingerprint) {
      for (const r of stmt(`SELECT ${COLS} FROM contracts WHERE chain_id = ? AND source_fingerprint = ?`).all(chainId, s.source_fingerprint) as Row[]) {
        if (!out.has(r.address)) {
          out.set(r.address, r);
          evidence.set(r.address, [`the same verified source as ${ref(s.address)} (up to line endings and file names)`]);
        }
      }
    }
    if (s.code_hash) {
      for (const r of stmt(`SELECT ${COLS} FROM contracts WHERE chain_id = ? AND code_hash = ?`).all(chainId, s.code_hash) as Row[]) {
        if (!out.has(r.address)) {
          out.set(r.address, r);
          evidence.set(r.address, [`byte-identical runtime code to ${ref(s.address)}`]);
        }
      }
    }
  }
  return [...out.values()];
}

/** Matches on one chain, expanded to every deployment running the matched code there. */
type ChainMatch = {
  chainId: number;
  sourceMatches: number;
  all: Map<string, Row>;
  matchKind: Map<string, MatchKind>;
  evidence: Map<string, string[]>;
  pointedAt: Set<string>;
  factories: Map<string, string>;
  /** Every row before filterDeployments narrowed the deployments (names and versions of implementations it dropped). */
  expanded: Map<string, Row>;
};

/**
 * Rows from a registered condition's seed() or filter(): one per (lower-cased) address, in the order given. Rows of
 * another chain are dropped; a row without chain_id is taken to be on this chain.
 */
function cleanRows(rows: unknown, chainId: number, who: string): Row[] {
  if (!Array.isArray(rows)) throw new Error(`condition ${who} returned ${typeof rows}, not an array of rows`);
  const out = new Map<string, Row>();
  for (const r of rows as Row[]) {
    if (!r || typeof r.address !== 'string') continue;
    if (r.chain_id !== undefined && r.chain_id !== null && Number(r.chain_id) !== chainId) continue;
    const a = r.address.toLowerCase();
    if (!out.has(a)) out.set(a, a === r.address && r.chain_id === chainId ? r : { ...r, address: a, chain_id: chainId });
  }
  return [...out.values()];
}

/** Run a registered condition's hook; errors fail the query (dropping a condition silently would widen the results). */
async function conditionStep(c: Condition, step: 'seed' | 'filter' | 'filterDeployments', fn: () => Promise<Row[]> | Row[], chainId: number): Promise<Row[]> {
  try {
    return cleanRows(await fn(), chainId, c.key);
  } catch (e) {
    const status = (e as { status?: number }).status;
    throw Object.assign(new Error(`condition ${c.key} (${step}) failed: ${redact((e as Error).message ?? e)}`), { status: status && status >= 400 && status < 600 ? status : 500 });
  }
}

/** Narrow rows with an active registered condition: its filter(), or else the intersection with its seed(). */
async function narrow(c: Condition, rows: Row[], q: Query, ctx: ConditionCtx): Promise<Row[]> {
  if (c.filter) return conditionStep(c, 'filter', () => c.filter!(rows, q, ctx), ctx.chainId);
  if (!c.seed) return rows; // filterDeployments only: it narrows the expanded deployments instead
  const seeded = new Set((await conditionStep(c, 'seed', () => c.seed!(q, ctx), ctx.chainId)).map((r) => r.address));
  return rows.filter((r) => seeded.has(r.address));
}

/** Candidates from registered conditions alone: the intersection of every active seed, then the other active conditions filter. */
async function seededMatches(q: Query, active: Condition[], ctx: ConditionCtx): Promise<Row[]> {
  const seeders = active.filter((c) => c.seed);
  let rows: Row[] | null = null;
  for (const c of seeders) {
    const got = await conditionStep(c, 'seed', () => c.seed!(q, ctx), ctx.chainId);
    if (rows === null) rows = got;
    else {
      const keep = new Set(got.map((r) => r.address));
      rows = rows.filter((r) => keep.has(r.address));
    }
  }
  rows ??= [];
  if (q.language) rows = rows.filter((r) => r.language === q.language);
  for (const c of active) if (!c.seed) rows = await narrow(c, rows, q, ctx);
  return rows;
}

async function matchChain(chainId: number, q: Query, home: SameCodeHome | null, active: Condition[], budget: RegexBudget, cost: CostCtx): Promise<ChainMatch> {
  const evidence = new Map<string, string[]>();
  const matchKind = new Map<string, MatchKind>();
  const ctx: ConditionCtx = {
    chainId,
    evidence,
    warn: (m) => void budget.warnings.push(String(m).slice(0, 500)),
    partial: (m) => void budget.partial.push(String(m).slice(0, 500)),
    cost,
  };
  let base: Row[];
  if (hasBuiltinCondition(q)) {
    base = home ? sameCodeMatches(chainId, home, evidence) : await sourceMatches(chainId, q, evidence, budget);
    for (const c of active) base = await narrow(c, base, q, ctx);
  } else base = await seededMatches(q, active, ctx);

  const all = new Map<string, Row>();
  for (const r of base) {
    all.set(r.address, r);
    matchKind.set(r.address, home && evidence.get(r.address)?.[0]?.startsWith('byte-identical') ? 'same-code' : 'direct');
  }

  // Expand to deployments running the matched code.
  if (q.includeProxies !== false && base.length) {
    const implAddrs = [...all.keys()];
    for (const part of chunk(implAddrs, 400)) {
      // INDEXED BY: sampled planner statistics (PRAGMA optimize) can make one implementation look as common as the
      // whole chain, and the planner then scans the chain instead of looking the addresses up.
      const rows = stmt(`SELECT ${COLS} FROM contracts INDEXED BY contracts_impl WHERE chain_id = ? AND implementation IN (${part.map(() => '?').join(',')})`).all(
        chainId,
        ...part,
      ) as Row[];
      for (const r of rows) {
        if (all.has(r.address)) continue;
        all.set(r.address, r);
        matchKind.set(r.address, r.proxy_kind === 'eip1167' ? 'clone' : 'proxy');
        evidence.set(r.address, [r.proxy_kind === 'eip1167' ? `EIP-1167 clone of ${short(r.implementation!)}` : `${r.proxy_kind} proxy → ${short(r.implementation!)}`, ...(evidence.get(r.implementation!) ?? [])]);
      }
    }
    const codeHashes = [...new Set(base.map((r) => r.code_hash).filter((h): h is string => !!h))];
    for (const part of chunk(codeHashes, 400)) {
      const rows = stmt(`SELECT ${COLS} FROM contracts INDEXED BY contracts_code WHERE chain_id = ? AND (verified IS NULL OR verified = 0) AND code_hash IN (${part.map(() => '?').join(',')})`).all(
        chainId,
        ...part,
      ) as Row[];
      for (const r of rows) {
        if (all.has(r.address)) continue;
        all.set(r.address, r);
        matchKind.set(r.address, 'same-code');
        evidence.set(r.address, ['unverified, but byte-identical runtime code to a match']);
      }
    }
  }

  // Conditions about deployments rather than code (who controls them, whether they are paused) narrow the expanded set.
  const expanded = new Map(all);
  for (const c of active) {
    if (!c.filterDeployments || !all.size) continue;
    const kept = new Set((await conditionStep(c, 'filterDeployments', () => c.filterDeployments!([...all.values()], q, ctx), chainId)).map((r) => r.address));
    for (const a of [...all.keys()])
      if (!kept.has(a)) {
        all.delete(a);
        matchKind.delete(a);
        evidence.delete(a);
      }
  }

  // Which matches are implementations that other deployments point at?
  const pointedAt = new Set<string>();
  for (const r of all.values()) if (r.implementation && all.has(r.implementation)) pointedAt.add(r.implementation);

  const factories = new Map<string, string>();
  for (const part of chunk([...all.keys()], 400)) {
    for (const d of stmt(`SELECT child, factory FROM deployments WHERE chain_id = ? AND child IN (${part.map(() => '?').join(',')})`).all(chainId, ...part) as {
      child: string;
      factory: string;
    }[])
      factories.set(d.child, d.factory);
  }
  return { chainId, sourceMatches: base.length, all, matchKind, evidence, pointedAt, factories, expanded };
}

function toRows(m: ChainMatch, values: Map<string, Valuation>, extra: Map<string, AssetOut[]>, incomplete: Map<string, ValueGap>): ResultRow[] {
  return [...m.all.keys()].map((a) => {
    const r = m.all.get(a)!;
    const v = values.get(a);
    const implRow = r.implementation ? (m.all.get(r.implementation) ?? m.expanded.get(r.implementation)) : undefined;
    const ex = extra.get(a) ?? [];
    const exUsd = ex.reduce((s, x) => s + x.usd, 0);
    const heldUsd = (v?.heldUsd ?? 0) + exUsd;
    const topAssets = ex.length
      ? [...(v?.assets ?? []).map((x) => ({ symbol: x.symbol, usd: x.usd })), ...ex.map((x) => ({ symbol: x.symbol, usd: x.usd, source: x.source }))]
          .sort((x, y) => y.usd - x.usd)
          .slice(0, 3)
      : (v?.assets ?? []).slice(0, 3).map((x) => ({ symbol: x.symbol, usd: x.usd }));
    return {
      rank: 0,
      chainId: m.chainId,
      address: a,
      name: r.name ?? implRow?.name ?? null,
      language: r.language ?? implRow?.language ?? null,
      compilerVersion: r.compiler_version ?? implRow?.compiler_version ?? null,
      match: m.matchKind.get(a) ?? 'direct',
      role: m.pointedAt.has(a) ? 'implementation' : 'deployment',
      implementation: r.implementation,
      proxyKind: r.proxy_kind,
      factory: m.factories.get(a) ?? null,
      evidence: m.evidence.get(a) ?? [],
      heldUsd,
      tokenUsd: v?.tokenUsd ?? 0,
      totalUsd: valueAtRisk(heldUsd, v?.tokenUsd ?? 0),
      topAssets,
      securityContact: r.security_contact ?? implRow?.security_contact ?? null,
      verified: r.verified === 1,
      extras: {},
      ...(incomplete.has(a) ? { valueIncomplete: incomplete.get(a) } : {}),
    };
  });
}

/** Reject after ms (aborting `controller`), unless p settles first. */
async function withTimeout<T>(p: Promise<T>, ms: number, controller: AbortController, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error(`${what} timed out`));
          reject(Object.assign(new Error(`timed out after ${ms / 1000} s`), { timeout: true }));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const ENRICHER_TIMEOUT_MS = 20_000;
/** Notes one enricher may add to result.warnings (ctx.warn) per query. */
const ENRICHER_MAX_NOTES = 10;

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

/** A frozen copy of a row for one enricher: every committed field read-only; the one writable spot is a fresh extras {}. */
function frozenView(r: ResultRow): ResultRow {
  const { extras: _extras, ...rest } = r;
  const copy = structuredClone(rest);
  for (const x of Object.values(copy)) deepFreeze(x);
  return Object.freeze({ ...copy, extras: {} as Record<string, unknown> });
}

/** A JSON-safe copy of an enricher's value (BigInt as a string); undefined when it cannot be stored as JSON. */
function jsonSafe(v: unknown): unknown {
  try {
    const s = JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
    return s === undefined ? undefined : JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * Fill row.extras through every registered enricher, in parallel. Each enricher works on frozen copies of the rows
 * (so it cannot change a committed field: rank, chain, address, value) and only its own extras[id] is copied back.
 * Failures and timeouts become warnings.
 */
async function enrich(rows: ResultRow[], q: Query, chains: number[], blocks: Record<string, number | null>, warnings: string[], cost: CostCtx): Promise<void> {
  const list = resultEnrichers();
  if (!list.length || !rows.length) return;
  await Promise.all(
    list.map(async (e) => {
      const controller = new AbortController();
      const view = rows.map(frozenView);
      // Notes for result.warnings: redacted, capped, deduplicated, and ignored once the enricher's time is up (a late
      // call must not change a result that was already returned).
      const notes = new Set<string>();
      let open = true;
      const warn = (m: string) => {
        const text = redact(String(m)).slice(0, 500);
        if (!open || !text || notes.has(text) || notes.size >= ENRICHER_MAX_NOTES) return;
        notes.add(text);
        warnings.push(text);
      };
      try {
        await withTimeout(
          Promise.resolve(e.enrich(view, { query: structuredClone(q), signal: controller.signal, chains: [...chains], blocks: { ...blocks }, warn, cost })),
          ENRICHER_TIMEOUT_MS,
          controller,
          `enricher ${e.id}`,
        );
      } catch (err) {
        const msg = redact((err as Error).message ?? err).slice(0, 300);
        log.warn(`result enricher ${e.id}: ${msg}`);
        warnings.push(`Enricher ${e.id} ${(err as { timeout?: boolean }).timeout ? `timed out after ${ENRICHER_TIMEOUT_MS / 1000} s` : `failed: ${msg}`}`);
      } finally {
        open = false;
      }
      // What it set under its own id (work done before a timeout or failure included); anything else is dropped.
      let stray = false;
      let unstorable = false;
      view.forEach((v, i) => {
        for (const k of Object.keys(v.extras)) if (k !== e.id) stray = true;
        if (v.extras[e.id] === undefined) return;
        const safe = jsonSafe(v.extras[e.id]);
        if (safe === undefined) unstorable = true;
        else rows[i].extras[e.id] = safe;
      });
      if (stray) log.warn(`result enricher ${e.id} set extras keys other than "${e.id}"; they were dropped`);
      if (unstorable) warnings.push(`Enricher ${e.id}: some values could not be stored as JSON and were dropped`);
    }),
  );
}

/** What each deployment holds in tokens, by token address: core assets through the chain's token list, adapter assets by their token. */
function heldTokens(perChain: ChainMatch[], vals: ChainValuation[]): Map<string, { token: string; usd: number }[]> {
  const out = new Map<string, { token: string; usd: number }[]>();
  perChain.forEach((m, i) => {
    const bySymbol = new Map(tokensFor(m.chainId).map((t) => [t.symbol, t.address.toLowerCase()]));
    for (const a of m.all.keys()) {
      const list: { token: string; usd: number }[] = [];
      for (const x of vals[i].values.get(a)?.assets ?? []) {
        const token = bySymbol.get(x.symbol);
        if (token) list.push({ token, usd: x.usd });
      }
      for (const x of vals[i].extras.get(a) ?? []) if (x.token) list.push({ token: x.token, usd: x.usd });
      if (list.length) out.set(`${m.chainId}:${a}`, list);
    }
  });
  return out;
}

/**
 * A row's share of the list's value with the value it holds in other rows' tokens left out (QueryResult.distinctUsd):
 * totalUsd × (1 − held in listed tokens / heldUsd). A gauge that holds a listed pool's LP token then adds nothing, a
 * metapool holding a listed base pool's LP adds only its other coins, and a row that holds nothing listed adds all.
 */
function distinctValue(rows: ResultRow[], held: Map<string, { token: string; usd: number }[]>): (r: ResultRow) => number {
  const listed = new Set(rows.map((r) => `${r.chainId}:${r.address}`));
  return (r) => {
    if (!(r.heldUsd > 0)) return r.totalUsd;
    const overlap = (held.get(`${r.chainId}:${r.address}`) ?? []).filter((x) => x.token !== r.address && listed.has(`${r.chainId}:${x.token}`)).reduce((s, x) => s + x.usd, 0);
    return r.totalUsd * Math.max(0, 1 - Math.min(overlap, r.heldUsd) / r.heldUsd);
  };
}

/*
 * List commitment, version 3.
 *   listHash = sha256(canonicalJson({ version: 3, query, chains, blocks, generatedAt, list, partial }))
 *   query        the query as submitted (undefined fields dropped; registered-condition fields included)
 *   chains       chain ids searched, in query order
 *   blocks       { "<chainId>": block the values were taken at, or null when nothing on that chain was valued }
 *   generatedAt  unix seconds
 *   list         the ranked rows as [chainId, address (lowercase hex), Math.round(totalUsd)]
 *   partial      true when the list may be missing matches (accepted with allowPartial; reasons in warnings)
 * The commitment id is the first 16 hex characters of listHash. The canonical string itself is stored with the
 * commitment, so anyone can re-hash it. It is fixed before result enrichers run, and enrichers work on frozen
 * copies, so extras never change it.
 * Version 2 (multi-chain, before `partial`) was the same without `partial`. Version 1 (Ethereum only) hashed
 *   JSON.stringify({ chainId: 1, query, block, generatedAt, list: [[address, usd], ...] }) in insertion order.
 */
const COMMITMENT_VERSION = 3;

export async function runQuery(q: Query, opts: RunOptions = {}): Promise<QueryResult> {
  const t0 = Date.now();
  const errs = validateQuery(q);
  if (errs.length) throw httpError(400, errs.join('; '));
  const chains = queryChains(q);
  const wanted = queryBlocks(q);
  const warnings: string[] = [];
  const partial: string[] = [];
  const budgetMs = regexBudgetMs();
  const budget: RegexBudget = { deadline: t0 + budgetMs, budgetMs, warnings, partial };
  const active = activeConditions(q);
  const matchOnly = opts.matchOnly === true;
  const valued = q.value !== false && !matchOnly;
  const cost = opts.cost ?? EXEMPT_COST;
  const progress = (p: QueryProgress) => {
    try {
      opts.progress?.(p);
    } catch {
      /* a progress listener never fails the query */
    }
  };
  progress({ stage: 'matching' });

  // A block number beyond a chain's head is the caller's mistake (often a number meant for another chain): a 400
  // before any matching work. Blocks this index already resolved are known to exist (no RPC call).
  if (valued)
    for (const c of chains) {
      const b = wanted[String(c)];
      if (typeof b === 'number') await blockTimestamp(c, b);
    }

  const home = q.sameCodeAs ? sameCodeHome(q, chains) : null;
  const perChain: ChainMatch[] = [];
  for (const c of chains) perChain.push(await matchChain(c, q, home, active, budget, cost));

  if (partial.length && !opts.allowPartial)
    throw httpError(
      422,
      `The list would be partial. ${partial.join(' ')} Nothing was committed. To accept a partial list, send allowPartial: true (CLI: --allow-partial).`,
      undefined,
      { partial: true, reasons: partial.map((p) => p.slice(0, 500)) },
    );

  if (valued && opts.beforeValuation) {
    const total = perChain.reduce((s, m) => s + m.all.size, 0);
    const uncached = perChain.reduce((s, m) => s + (m.all.size ? uncachedCount(m.chainId, [...m.all.keys()], wanted[String(m.chainId)]) : 0), 0);
    opts.beforeValuation(uncached, total);
  }

  // Value every chain at one block of its own (core + valuation adapters). Chains run in parallel: each has its own RPC pool.
  const none = (): ChainValuation => ({ block: null, values: new Map(), extras: new Map(), warnings: [], settled: true, incomplete: new Map(), unanswered: new Map(), unavailable: new Map() });
  const vals = await Promise.all(
    perChain.map((m) =>
      !valued || !m.all.size
        ? Promise.resolve(none())
        : valueChain(m.chainId, [...m.all.keys()], wanted[String(m.chainId)], {
            tokenSelf: q.tokenSelf ?? true,
            priority: opts.priority ?? 'background',
            cost,
            progress: (done, total, phase) => progress({ stage: phase === 'adapters' ? 'adapters' : 'valuing', chainId: m.chainId, done, total }),
          }),
    ),
  );
  const blocks: Record<string, number | null> = {};
  perChain.forEach((m, i) => {
    blocks[String(m.chainId)] = vals[i].block;
    for (const w of vals[i].warnings) warnings.push(w);
  });

  const byChain: QueryResult['byChain'] = {};
  let rows: ResultRow[] = [];
  perChain.forEach((m, i) => {
    byChain[String(m.chainId)] = { sourceMatches: m.sourceMatches, deployments: 0, withValue: 0, totalUsd: 0, distinctUsd: 0 };
    for (const r of toRows(m, vals[i].values, vals[i].extras, vals[i].incomplete)) rows.push(r);
  });
  const held = heldTokens(perChain, vals);

  const implLast = (r: ResultRow) => (r.role === 'implementation' ? 1 : 0);
  rows.sort((x, y) => y.totalUsd - x.totalUsd || implLast(x) - implLast(y) || x.address.localeCompare(y.address) || x.chainId - y.chainId);
  const withValue = rows.filter((r) => r.totalUsd >= 1).length;
  for (const r of rows) if (r.totalUsd >= 1) byChain[String(r.chainId)].withValue++;
  if (q.minUsd) rows = rows.filter((r) => r.totalUsd >= q.minUsd!);
  const distinct = distinctValue(rows, held);
  for (const r of rows) {
    const b = byChain[String(r.chainId)];
    b.deployments++;
    b.totalUsd += r.totalUsd;
    b.distinctUsd += distinct(r);
  }
  const deployments = rows.length;
  const totalUsd = rows.reduce((s, r) => s + r.totalUsd, 0);
  const distinctUsd = rows.reduce((s, r) => s + distinct(r), 0);
  rows = rows.slice(0, q.limit ?? 1000);
  rows.forEach((r, i) => (r.rank = i + 1));

  const generatedAt = now();
  const isPartial = partial.length > 0;
  const canonical = canonicalJson({
    version: COMMITMENT_VERSION,
    query: q,
    chains,
    blocks,
    generatedAt,
    list: rows.map((r) => [r.chainId, r.address, Math.round(r.totalUsd)]),
    partial: isPartial,
  });
  const listHash = sha256(canonical);
  const commitment = { id: listHash.slice(0, 16), listHash, version: COMMITMENT_VERSION };
  const firstBlock = blocks[String(chains[0])] ?? null;

  // The returned rows whose value is incomplete (the core's part, or an adapter's): rows not listed are complete.
  const unsettled: Record<string, string[]> = {};
  perChain.forEach((m, i) => {
    const list = rows.filter((r) => r.chainId === m.chainId && (vals[i].incomplete.has(r.address) || vals[i].unanswered.has(r.address))).map((r) => r.address);
    if (list.length) unsettled[String(m.chainId)] = list;
  });
  // What was left incomplete over every deployment valued (before minUsd and the row limit), part by part.
  const gaps: QueryGaps = { valued: 0, core: 0, adapters: {} };
  vals.forEach((v) => {
    gaps.valued += v.values.size;
    gaps.core += v.incomplete.size;
    for (const ids of v.unanswered.values()) for (const id of new Set(ids)) gaps.adapters[id] = (gaps.adapters[id] ?? 0) + 1;
  });
  // The adapters that cannot run on a chain at all (as configured), per chain, with why.
  const unavailable: Record<string, Record<string, string>> = {};
  perChain.forEach((m, i) => {
    if (vals[i].unavailable?.size) unavailable[String(m.chainId)] = Object.fromEntries(vals[i].unavailable);
  });

  if (!matchOnly) {
    progress({ stage: 'enriching' });
    await enrich(rows, q, chains, blocks, warnings, cost);
  }

  const result: QueryResult = {
    query: q,
    chains,
    blocks,
    block: firstBlock,
    generatedAt,
    tookMs: Date.now() - t0,
    counts: { sourceMatches: perChain.reduce((s, m) => s + m.sourceMatches, 0), deployments, withValue, returned: rows.length },
    byChain,
    totalUsd,
    distinctUsd,
    commitment: matchOnly ? null : commitment,
    coverage: coverage(chains),
    results: rows,
    warnings: [...partial, ...warnings],
    partial: isPartial,
    settled: vals.every((v) => v.settled),
    unsettled,
    gaps,
    unavailable,
  };
  if (!matchOnly) storeCommitment({ id: commitment.id, generatedAt, q, block: firstBlock, count: rows.length, totalUsd, listHash, canonical, result });
  return result;
}

/* ------------------------------------------------------------------ stored commitments */

/** BLAST_COMMITMENTS_MAX_MB: stored query results are kept under this size (default 2048 MB); the oldest go first. */
const commitmentCapBytes = () => {
  const n = Number(process.env.BLAST_COMMITMENTS_MAX_MB);
  return (Number.isFinite(n) && n > 0 ? n : 2048) * 1024 * 1024;
};

function storeCommitment(c: { id: string; generatedAt: number; q: Query; block: number | null; count: number; totalUsd: number; listHash: string; canonical: string; result: QueryResult }) {
  const json = JSON.stringify({ canonical: c.canonical, result: c.result });
  const br = zlib.brotliCompressSync(Buffer.from(json, 'utf8'), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: json.length } });
  stmt('INSERT OR REPLACE INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results, results_br, stored_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    c.id,
    c.generatedAt,
    JSON.stringify(c.q),
    c.block,
    c.count,
    c.totalUsd,
    c.listHash,
    '',
    br,
    br.length,
  );
  pruneCommitments(c.id);
}

/** A stored result and its canonical commitment string (any version), or null when unknown or pruned. */
export function readCommitment(id: string): { canonical: string; result: QueryResult } | null {
  const row = stmt('SELECT results, results_br FROM commitments WHERE id = ?').get(id) as { results: string; results_br: Uint8Array | null } | undefined;
  if (!row) return null;
  return JSON.parse(row.results_br ? zlib.brotliDecompressSync(row.results_br).toString('utf8') : row.results);
}

/** Commitments a stored replay report links to: never pruned. */
function replayCommitmentIds(): string[] {
  const out: string[] = [];
  for (const r of stmt('SELECT report FROM replays').all() as { report: string }[]) {
    try {
      const id = (JSON.parse(r.report) as { commitmentId?: unknown }).commitmentId;
      if (typeof id === 'string') out.push(id);
    } catch {
      /* not ours to judge */
    }
  }
  return out;
}

/** Keep stored results under the cap: delete the oldest (never the newest, never one a replay links to) down to 90%. */
function pruneCommitments(newest: string) {
  const cap = commitmentCapBytes();
  const total = (stmt('SELECT COALESCE(SUM(COALESCE(stored_bytes, length(results))), 0) n FROM commitments').get() as { n: number }).n;
  if (total <= cap) return;
  const keep = new Set([newest, ...replayCommitmentIds()]);
  let excess = total - Math.floor(cap * 0.9);
  const victims: string[] = [];
  for (const r of stmt('SELECT id, COALESCE(stored_bytes, length(results)) n FROM commitments ORDER BY created_at ASC, id ASC').iterate() as Iterable<{ id: string; n: number }>) {
    if (excess <= 0) break;
    if (keep.has(r.id)) continue;
    victims.push(r.id);
    excess -= r.n;
  }
  tx(() => {
    for (const id of victims) stmt('DELETE FROM commitments WHERE id = ?').run(id);
  });
  if (victims.length) log.warn(`commitments: pruned the ${victims.length} oldest stored result(s) to stay under ${Math.round(cap / 1024 / 1024)} MB (BLAST_COMMITMENTS_MAX_MB)`);
}

/** What the index covers on the given chains (default Ethereum): totals plus a per-chain breakdown. */
export function coverage(chains: number[] = [DEFAULT_CHAIN]): Coverage {
  const byChain: Record<string, ChainCoverage> = {};
  for (const c of chains) byChain[String(c)] = { indexed: 0, verified: 0, byLanguage: {} };
  const total: ChainCoverage = { indexed: 0, verified: 0, byLanguage: {} };
  if (!chains.length) return { ...total, byChain };
  const rows = stmt(
    `SELECT chain_id, CASE WHEN verified = 1 THEN language END AS lang, verified = 1 AS v, COUNT(*) n FROM contracts
     WHERE chain_id IN (${chains.map(() => '?').join(',')}) GROUP BY chain_id, lang, v`,
  ).all(...chains) as { chain_id: number; lang: string | null; v: number | null; n: number }[];
  for (const r of rows) {
    const c = byChain[String(r.chain_id)];
    c.indexed += r.n;
    total.indexed += r.n;
    if (r.v === 1) {
      const lang = r.lang ?? 'unknown';
      c.verified += r.n;
      total.verified += r.n;
      c.byLanguage[lang] = (c.byLanguage[lang] ?? 0) + r.n;
      total.byLanguage[lang] = (total.byLanguage[lang] ?? 0) + r.n;
    }
  }
  return { ...total, byChain };
}

/**
 * One CSV cell. A text cell a spreadsheet would read as a formula (first character =, +, -, @, tab or CR, after any
 * leading whitespace) gets a leading ' so it stays text: names, contacts and evidence are attacker-controlled
 * (OWASP CSV injection). Numbers are written as numbers; objects as JSON.
 */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const scalar = typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint';
  const json = typeof v === 'string' || scalar ? undefined : jsonSafe(v);
  let s = typeof v === 'string' ? v : scalar ? String(v) : json === undefined ? '' : JSON.stringify(json);
  if (!scalar && /^(?:[\t\r]|\s*[=+\-@])/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const MAX_EXTRA_COLUMNS = 60;

/** Enricher extras as trailing columns: extra_<id> for a plain value, extra_<id>_<key> for each key of an object value. */
function extrasColumns(rows: ResultRow[]): { head: string; cell: (r: ResultRow) => unknown }[] {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const ids = [...new Set(rows.flatMap((r) => Object.keys(r.extras ?? {})))].sort();
  const cols: { head: string; cell: (r: ResultRow) => unknown }[] = [];
  for (const id of ids) {
    const vals = rows.map((r) => r.extras?.[id]).filter((v) => v !== undefined && v !== null);
    if (vals.length && vals.every(isObj)) {
      const keys = [...new Set(vals.flatMap((v) => Object.keys(v as Record<string, unknown>)))].sort();
      for (const k of keys) cols.push({ head: `extra_${id}_${k}`, cell: (r) => (isObj(r.extras?.[id]) ? (r.extras[id] as Record<string, unknown>)[k] : undefined) });
    } else cols.push({ head: `extra_${id}`, cell: (r) => r.extras?.[id] });
  }
  return cols.slice(0, MAX_EXTRA_COLUMNS);
}

/**
 * The result as CSV. Columns keep the original positions (rank, address, name, ...); `chain` and the enricher
 * extras columns come last. The trailer keeps its original start (list_hash, block, generated_at) and adds the
 * chains, per-chain blocks, whether the list is partial, and the commitment version after it.
 */
export function toCsv(res: QueryResult): string {
  // Stored results from before multi-chain have no chain fields: they are Ethereum.
  const chains = res.chains ?? [DEFAULT_CHAIN];
  const blocks = res.blocks ?? { [String(chains[0])]: res.block };
  const extra = extrasColumns(res.results);
  const head = [
    'rank',
    'address',
    'name',
    'match',
    'role',
    'language',
    'compiler',
    'value_usd',
    'held_usd',
    'token_usd',
    'implementation',
    'factory',
    'security_contact',
    'evidence',
    'chain',
    ...extra.map((c) => c.head),
  ];
  const lines = [head.map(csvCell).join(',')];
  // A value that is not a finite number (a stored result whose JSON turned Infinity or NaN into null) is an empty cell.
  const money = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '');
  for (const r of res.results)
    lines.push(
      [
        r.rank,
        r.address,
        r.name,
        r.match,
        r.role,
        r.language,
        r.compilerVersion,
        money(r.totalUsd),
        money(r.heldUsd),
        money(r.tokenUsd),
        r.implementation,
        r.factory,
        r.securityContact,
        (r.evidence ?? []).join(' | '),
        r.chainId ?? DEFAULT_CHAIN,
        ...extra.map((c) => c.cell(r)),
      ]
        .map(csvCell)
        .join(','),
    );
  const partial = res.partial === undefined ? 'unknown' : res.partial ? 'yes' : 'no';
  lines.push(
    `# list_hash ${res.commitment?.listHash ?? ''} block ${res.block ?? ''} generated_at ${new Date(res.generatedAt * 1000).toISOString()} chains ${chains.join(' ')} blocks ${chains
      .map((c) => `${c}:${blocks[String(c)] ?? ''}`)
      .join(' ')} partial ${partial} version ${res.commitment?.version ?? 1}`,
  );
  return lines.join('\n');
}
