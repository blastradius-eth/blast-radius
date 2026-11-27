/**
 * One contract on Sourcify, as the routes and the CLI show it: its verification status with a plain-language meaning,
 * compiler, deployment and proxy facts, how that compares with what the index holds, and whether a similarity
 * verification could be asked for. Plus the same address on every other chain (all-chains).
 *
 * The network is reached only through the core client (paced, capped, cached): a lookup asks for the few fields shown
 * here (never `all`, never the metadata or the standard JSON), and nothing is fetched twice.
 */
import { chainIds, getChain, isChainId } from '../../chains.ts';
import { errText, redact } from '../../config.ts';
import { getContract, stmt } from '../../db/db.ts';
import {
  DRAWER_FIELDS,
  SourcifyError,
  io,
  type CachedContract,
  type SourcifyCompilation,
  type SourcifyContract,
  type SourcifyDeployment,
  type SourcifyField,
  type SourcifyMinimal,
  type SourcifyProxy,
} from './client.ts';
import { eligibility, type Eligibility } from './verify.ts';
import { isMatch, meaningOf, semver } from './text.ts';

export type LookupState = 'verified' | 'not_verified' | 'unknown' | 'disabled' | 'unsupported';
export type LookupError = { kind: string; status: number | null; message: string; retryAfterMs: number | null };

export type IndexFacts = {
  indexed: boolean;
  status: string | null;
  /** The index holds verified source for it. */
  verified: boolean | null;
  /** Where that source came from: 'etherscan', or 'sourcify' when Etherscan had none or failed (core migration 016); null when unknown. */
  sourceOrigin: string | null;
  /**
   * What the index's source still waits for (core migration 017): 'etherscan-error' (taken from Sourcify because
   * Etherscan could not be asked; fetch --retry-errors asks it again), 'sourcify-pending' (Etherscan has none and
   * Sourcify could not be asked yet); null when nothing is pending.
   */
  sourceCheck: string | null;
  name: string | null;
  language: string | null;
  compilerVersion: string | null;
  codeSize: number | null;
  proxyKind: string | null;
  implementation: string | null;
  /** The code delegates: a proxy the index resolved, or DELEGATECALL in its bytecode or source (features); null when not indexed. */
  delegates: boolean | null;
};

export type Comparison = {
  /** both: verified in the index and on Sourcify · sourcify-only · index-only · neither · unknown (not looked up). */
  verification: 'both' | 'sourcify-only' | 'index-only' | 'neither' | 'unknown';
  /** The compiler version (x.y.z) the index records against Sourcify's; null when either is unknown. */
  compiler: 'agree' | 'differ' | null;
  language: 'agree' | 'differ' | null;
  /** One sentence for people, or null when there is nothing to say. */
  note: string | null;
};

export type Answer = {
  chainId: number;
  address: string;
  enabled: boolean;
  supported: boolean;
  state: LookupState;
  match: string | null;
  creationMatch: string | null;
  runtimeMatch: string | null;
  verifiedAt: string | null;
  matchId: string | null;
  meaning: string;
  compilation: SourcifyCompilation | null;
  deployment: SourcifyDeployment | null;
  proxyResolution: SourcifyProxy | null;
  abi?: unknown[] | null;
  sources?: Record<string, { content: string }> | null;
  signatures?: unknown;
  /** When this install last asked Sourcify about it (unix seconds), when known. */
  checkedAt: number | null;
  /** Whether this answer needed a request to Sourcify (false: all of it came from the cache). */
  lookup: { ran: boolean; error: LookupError | null };
  index: IndexFacts;
  compare: Comparison;
  repoUrl: string | null;
  links: { deployer: string | null; transaction: string | null; block: string | null };
  verify: Eligibility;
};

const msgOf = (e: unknown) => redact(errText(e)).split('\n')[0].slice(0, 300);

/** Sourcify is turned off: why (BLAST_SOURCIFY=off, a bad BLAST_SOURCIFY_URL), from the client's status. */
function disabledError(): LookupError {
  return { kind: 'disabled', status: null, message: io.status().problem || 'Sourcify is turned off on this server', retryAfterMs: null };
}

/** A lookup failure as data: the drawer and the CLI say what happened instead of failing. */
export function lookupError(e: unknown): LookupError {
  if (e instanceof SourcifyError) return { kind: e.kind, status: e.status, message: msgOf(e), retryAfterMs: e.retryAfterMs };
  return { kind: 'error', status: null, message: msgOf(e), retryAfterMs: null };
}

const delegatesIn = (chainId: number, address: string): boolean =>
  !!stmt("SELECT 1 FROM features WHERE chain_id = ? AND address = ? AND feature IN ('code:delegatecall', 'sol:delegatecall') LIMIT 1").get(chainId, address);

export function indexFacts(chainId: number, address: string): IndexFacts {
  const c = getContract(chainId, address);
  if (!c)
    return {
      indexed: false,
      status: null,
      verified: null,
      sourceOrigin: null,
      sourceCheck: null,
      name: null,
      language: null,
      compilerVersion: null,
      codeSize: null,
      proxyKind: null,
      implementation: null,
      delegates: null,
    };
  const origin = c.source_origin;
  const check = c.source_check;
  return {
    indexed: true,
    status: c.status,
    verified: c.verified === null ? null : c.verified === 1,
    sourceOrigin: origin === 'etherscan' || origin === 'sourcify' ? origin : null,
    sourceCheck: check === 'etherscan-error' || check === 'sourcify-pending' ? check : null,
    name: c.name,
    language: c.language,
    compilerVersion: c.compiler_version,
    codeSize: c.code_hash ? c.code_size : null,
    proxyKind: c.proxy_kind,
    implementation: c.implementation,
    delegates: !!c.proxy_kind || delegatesIn(chainId, c.address),
  };
}

export function compare(index: IndexFacts, state: LookupState, compilation: SourcifyCompilation | null): Comparison {
  const sf = state === 'verified' ? true : state === 'not_verified' ? false : null;
  const ix = index.indexed ? index.verified : null;
  const verification = sf === null || ix === null ? 'unknown' : sf && ix ? 'both' : sf ? 'sourcify-only' : ix ? 'index-only' : 'neither';
  const a = semver(index.compilerVersion);
  const b = semver(compilation?.compilerVersion);
  const compiler = ix && sf && a && b ? (a === b ? 'agree' : 'differ') : null;
  const la = index.language?.toLowerCase() ?? null;
  const lb = compilation?.language?.toLowerCase() ?? null;
  const language = ix && sf && la && lb ? (la === lb ? 'agree' : 'differ') : null;
  let note: string | null = null;
  if (verification === 'sourcify-only')
    note =
      index.sourceCheck === 'sourcify-pending'
        ? "The index has no verified source for this contract yet: Etherscan has none, and its Sourcify check waits for this server's daily budget (a later fetch takes the source from Sourcify). Sourcify has it: its source can be read there."
        : 'The index has no verified source for this contract, but Sourcify does: its source can be read there.';
  else if (verification === 'both' && index.sourceOrigin === 'sourcify')
    note =
      index.sourceCheck === 'etherscan-error'
        ? 'Etherscan could not be asked about this contract when it was indexed (it failed, or no configured key’s plan covers this chain), so the index took its source from Sourcify (fetch --retry-errors asks Etherscan again).'
        : 'Etherscan has no verified source for this contract: the index took it from Sourcify.';
  else if (verification === 'index-only') note = 'The index has verified source for this contract; Sourcify does not have it.';
  else if (compiler === 'differ' || language === 'differ')
    note = `The index records ${index.language ?? '?'} ${index.compilerVersion ?? '?'}, Sourcify ${compilation?.language ?? '?'} ${compilation?.compilerVersion ?? '?'}: check which one the bug applies to.`;
  return { verification, compiler, language, note };
}

/** Explorer links for the deployment facts (the chain registry's explorer; values checked before they go in a URL). */
function links(chainId: number, d: SourcifyDeployment | null): Answer['links'] {
  const base = isChainId(chainId) ? getChain(chainId).explorer.replace(/\/+$/, '') : null;
  if (!base || !d) return { deployer: null, transaction: null, block: null };
  return {
    deployer: typeof d.deployer === 'string' && /^0x[0-9a-fA-F]{40}$/.test(d.deployer) ? `${base}/address/${d.deployer.toLowerCase()}` : null,
    transaction: typeof d.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(d.transactionHash) ? `${base}/tx/${d.transactionHash.toLowerCase()}` : null,
    block: Number.isSafeInteger(d.blockNumber) && (d.blockNumber as number) >= 0 ? `${base}/block/${d.blockNumber}` : null,
  };
}

/** What the cache says about a contract, compared before and after a lookup to tell whether Sourcify was asked. */
const snapshot = (c: CachedContract, checkedAt: number | null) =>
  c === null ? 'none' : c === 'not_found' ? `nf:${checkedAt ?? ''}` : `${c.fetchedAt}:${c.matchId ?? ''}:${[...(c.fields ?? [])].sort().join(',')}`;

/** Whether the cache answers this lookup without a request (a 404 counts: the core gives it as 'not_found' only within its TTL). */
export function cacheCovers(c: CachedContract, fields: readonly SourcifyField[]): boolean {
  if (c === 'not_found') return true;
  if (!c) return false;
  const have = new Set(c.fields ?? []);
  return fields.every((f) => have.has(f));
}

/**
 * One contract. `network: false` answers from the cache only (never a request); otherwise the core asks Sourcify for
 * what the cache lacks. A failure (cap, breaker, network) is part of the answer (`lookup.error`), with whatever the
 * cache held.
 */
export async function lookupContract(
  chainId: number,
  address: string,
  opts: { network: boolean; refresh?: boolean; fields?: SourcifyField[]; signal?: AbortSignal; priority?: 'interactive' | 'background' },
): Promise<Answer> {
  const a = address.toLowerCase();
  const fields = opts.fields?.length ? [...new Set(opts.fields)] : DRAWER_FIELDS;
  const enabled = io.enabled();
  const supported = isChainId(chainId) && io.supports(chainId);
  const index = indexFacts(chainId, a);
  const before = supported ? io.cached(chainId, a) : null;
  const beforeAt = supported ? io.checkedAt(chainId, a) : null;
  let contract: SourcifyContract | null | undefined;
  let error: LookupError | null = null;
  if (supported && !enabled && opts.network) error = disabledError();
  // A verified answer the cache holds every field of comes back from the client without a request (also when
  // Sourcify is turned off, or for ?cached=1): that gives the full answer, proxy resolution included.
  const fromCache = supported && !opts.refresh && !!before && before !== 'not_found' && cacheCovers(before, fields);
  if (supported && ((enabled && opts.network) || fromCache)) {
    try {
      contract = await io.contract(chainId, a, fields, { priority: opts.priority ?? 'interactive', refresh: !!opts.refresh, signal: opts.signal });
    } catch (e) {
      error ??= lookupError(e);
    }
  }
  const after = supported ? io.cached(chainId, a) : null;
  const afterAt = supported ? io.checkedAt(chainId, a) : null;
  if (contract === undefined) contract = after === 'not_found' ? null : after && typeof after === 'object' ? (after as SourcifyContract) : undefined;

  const state: LookupState = !supported ? 'unsupported' : contract === undefined ? (enabled ? 'unknown' : 'disabled') : contract && isMatch(contract.match) ? 'verified' : 'not_verified';
  const c = contract ?? null;
  const compilation = c?.compilation ?? null;
  const deployment = c?.deployment ?? null;
  const fetchedAt = after && after !== 'not_found' ? after.fetchedAt : afterAt;
  const out: Answer = {
    chainId,
    address: a,
    enabled,
    supported,
    state,
    match: c && isMatch(c.match) ? c.match : null,
    creationMatch: c?.creationMatch ?? null,
    runtimeMatch: c?.runtimeMatch ?? null,
    verifiedAt: c?.verifiedAt ?? null,
    matchId: c?.matchId ?? null,
    meaning: state === 'verified' ? meaningOf(c?.match, compilation?.language ?? index.language) : state === 'not_verified' ? meaningOf(null) : '',
    compilation,
    deployment,
    proxyResolution: c?.proxyResolution ?? null,
    checkedAt: typeof fetchedAt === 'number' && fetchedAt > 0 ? fetchedAt : null,
    lookup: { ran: !error && snapshot(before, beforeAt) !== snapshot(after, afterAt), error },
    index,
    compare: compare(index, state, compilation),
    repoUrl: supported ? io.repoUrl(chainId, a) : null,
    links: links(chainId, deployment),
    verify: eligibility(chainId, a, state === 'verified' ? true : state === 'not_verified' ? false : null),
  };
  if (fields.includes('abi')) out.abi = c?.abi ?? null;
  if (fields.includes('sources')) out.sources = c?.sources ?? null;
  if (fields.includes('signatures')) out.signatures = c?.signatures ?? null;
  return out;
}

export type ChainEntry = { chainId: number; match: string | null; creationMatch: string | null; runtimeMatch: string | null; verifiedAt: string | null; known: boolean; name: string | null };
/**
 * `cached`: the answer came from the core's cache (no request); with Sourcify turned off, a cached answer is still given
 * (state 'ok') next to `lookup.error` saying why nothing new is asked.
 */
export type AllChainsAnswer = {
  address: string;
  enabled: boolean;
  state: 'ok' | 'disabled' | 'unknown';
  cached: boolean;
  count: number;
  results: ChainEntry[];
  lookup: { error: LookupError | null };
};

function chainsAnswer(address: string, enabled: boolean, list: SourcifyMinimal[], cached: boolean, error: LookupError | null): AllChainsAnswer {
  const order = chainIds();
  const results = (Array.isArray(list) ? list : [])
    .map((r): ChainEntry => {
      const id = Number(r.chainId);
      const known = isChainId(id);
      return { chainId: id, match: isMatch(r.match) ? r.match : null, creationMatch: r.creationMatch ?? null, runtimeMatch: r.runtimeMatch ?? null, verifiedAt: r.verifiedAt ?? null, known, name: known ? getChain(id).name : null };
    })
    .filter((r) => Number.isSafeInteger(r.chainId) && r.chainId > 0)
    .sort((x, y) => {
      const ix = order.indexOf(x.chainId);
      const iy = order.indexOf(y.chainId);
      if (ix >= 0 || iy >= 0) return (ix < 0 ? 1e9 : ix) - (iy < 0 ? 1e9 : iy);
      return x.chainId - y.chainId;
    });
  return { address, enabled, state: 'ok', cached, count: results.length, results, lookup: { error } };
}

/** Whether lookupAllChains would ask Sourcify (nothing usable cached, and Sourcify is on). */
export const allChainsNeedsRequest = (address: string): boolean => io.enabled() && io.cachedAllChains(address.toLowerCase()) === null;

/** The same address on every chain Sourcify has it verified on: the registry's chains first, then the rest by id. */
export async function lookupAllChains(address: string, opts: { signal?: AbortSignal; priority?: 'interactive' | 'background' } = {}): Promise<AllChainsAnswer> {
  const a = address.toLowerCase();
  const enabled = io.enabled();
  // The core's cache answers without a request, also while Sourcify is turned off.
  const held = io.cachedAllChains(a);
  if (!enabled) return held ? chainsAnswer(a, enabled, held, true, disabledError()) : { address: a, enabled, state: 'disabled', cached: false, count: 0, results: [], lookup: { error: disabledError() } };
  if (held) return chainsAnswer(a, enabled, held, true, null);
  try {
    return chainsAnswer(a, enabled, await io.allChains(a, { signal: opts.signal, priority: opts.priority ?? 'interactive' }), false, null);
  } catch (e) {
    return { address: a, enabled, state: 'unknown', cached: false, count: 0, results: [], lookup: { error: lookupError(e) } };
  }
}
