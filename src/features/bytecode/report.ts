/**
 * Read models shared by the HTTP routes and the CLI: one address's bytecode detail, a selector's deployments, the
 * feature's coverage, and the per-row summary the result enricher attaches.
 */
import { CANDIDATE_COLUMNS, httpError, type CandidateRow } from '../../core/registry.ts';
import { CHAINS, getChain } from '../../chains.ts';
import { getContract, stmt, tx } from '../../db/db.ts';
import { rpc } from '../../sources/rpc.ts';
import { chunk } from '../../util/async.ts';
import { parseVersion } from '../../util/semver.ts';
import { storedValuation } from '../../value/valuation.ts';
import { ANALYZER_VERSION } from './analyze.ts';
import { hexToBytes } from './evm.ts';
import { rowsForCodes, unlinkedProxies } from './conditions.ts';
import { selectorHex } from './selectors.ts';
import { lookupRemote, namesFor } from './signatures.ts';
import { pendingCount } from './backfill.ts';
import {
  chainsWithData,
  codeHashOf,
  compilerOf,
  coverage as chainCoverage,
  ensureCode,
  exampleAddress,
  getAddress,
  getCode,
  linkAddress,
  selectorsOf,
  similarCodes,
  verifiedCompiler,
  type CodeRow,
  type Compiler,
} from './store.ts';

const xyz = (v: string | null | undefined) => (parseVersion(v) ?? []).join('.') || null;
const kindOf = (language: string | null | undefined): 'solc' | 'vyper' | null => (language === 'solidity' ? 'solc' : language === 'vyper' ? 'vyper' : null);

export type Agreement = 'agree' | 'mismatch' | 'no-metadata' | 'no-version' | 'unverified';

/** Does the metadata compiler agree with the compiler the contract was verified with? */
export function agreement(row: Pick<CodeRow, 'meta_compiler' | 'meta_version'>, verified: { language: string | null; compiler_version: string | null; verified: number | null } | null | undefined): Agreement {
  if (!verified || verified.verified !== 1) return 'unverified';
  if (!row.meta_compiler) return 'no-metadata';
  if (row.meta_compiler !== kindOf(verified.language)) return 'mismatch';
  if (!row.meta_version) return 'no-version';
  return xyz(row.meta_version) === xyz(verified.compiler_version) ? 'agree' : 'mismatch';
}

export type SimilarEntry = {
  codeHash: string;
  similarity: number;
  exact: boolean;
  chainId: number | null;
  address: string | null;
  name: string | null;
  verified: boolean;
  /** Indexed contracts on the asked chain running exactly this code. */
  deployments: number;
  compiler: string | null;
};

/** The most similar indexed codes, each with a representative contract (verified first). */
export function topSimilar(row: CodeRow, chainId: number, opts: { min?: number; limit?: number } = {}): SimilarEntry[] {
  const limit = opts.limit ?? 10;
  const { list } = similarCodes(row, opts.min ?? 0.5, { exactLimit: Math.max(60, limit * 4) });
  const chains = [chainId, ...chainsWithData().filter((c) => c !== chainId)];
  const out: SimilarEntry[] = [];
  for (const s of list) {
    if (out.length >= limit) break;
    const ex = exampleAddress(s.codeHash, chains);
    if (!ex) continue; // a stored code no indexed contract runs any more (an example fetched on the fly)
    const other = stmt('SELECT * FROM bytecode_code WHERE id = ?').get(s.id) as CodeRow;
    const comp = compilerOf(other);
    out.push({
      codeHash: s.codeHash,
      similarity: Math.round(s.similarity * 1000) / 1000,
      exact: s.exact,
      chainId: ex.chainId,
      address: ex.address,
      name: ex.name,
      verified: ex.verified,
      deployments: (stmt('SELECT COUNT(*) n FROM contracts WHERE chain_id = ? AND code_hash = ?').get(chainId, s.codeHash) as { n: number }).n,
      compiler: comp ? `${comp.compiler} ${comp.version ?? '?'}${comp.source === 'metadata' ? '' : ` (${comp.source})`}` : null,
    });
  }
  return out;
}

/** Fetch an address's code now, analyze it, and (for an indexed contract) record the check. */
export async function analyzeNow(chainId: number, address: string): Promise<CodeRow | null> {
  let res;
  try {
    res = await rpc(chainId).batch([{ method: 'eth_getCode', params: [address, 'latest'] }]);
  } catch (e) {
    throw httpError(502, `Could not fetch the code of ${address} on ${getChain(chainId).name}: ${(e as Error).message ?? e}`);
  }
  const r = res[0];
  if (!r || typeof r.result !== 'string') throw httpError(502, `Could not fetch the code of ${address} on ${getChain(chainId).name}: ${r?.error?.message ?? 'no result'}`);
  const bytes = hexToBytes(r.result);
  const hash = codeHashOf(bytes);
  const c = getContract(chainId, address);
  return tx(() => {
    if (!hash) {
      if (c) linkAddress(chainId, address, { codeHash: null, row: null, status: 'nocode', indexedHash: c.code_hash, source: 'on-demand' });
      return null;
    }
    const { row, analyzed } = ensureCode(hash, bytes);
    if (c)
      linkAddress(chainId, address, {
        codeHash: hash,
        row,
        status: c.code_hash && c.code_hash !== hash ? 'mismatch' : 'ok',
        indexedHash: c.code_hash && c.code_hash !== hash ? c.code_hash : null,
        source: 'on-demand',
        fresh: analyzed,
      });
    return row;
  });
}

export type Coverage = {
  /** Every indexed contract with code is analyzed: "nothing similar" and the selector counts are about the whole index. */
  complete: boolean;
  /** Indexed contracts with code whose code is not analyzed (similar code among them is not listed). */
  unanalyzed: number;
  /** Indexed contracts no check settled yet (the backfill's to-do list; recorded without code included). */
  pending: number;
  /** Analyzed codes, all chains. */
  analyzedCodes: number;
  byChain: Record<string, { pending: number; unanalyzed: number; unchecked: number; stale: number }>;
};

/**
 * How much of the index the analysis covers, on every chain with indexed contracts (similarity looks across chains).
 * Two counts per chain (about 10 ms on 24k contracts).
 */
export function analysisCoverage(): Coverage {
  const byChain: Coverage['byChain'] = {};
  let unanalyzed = 0;
  let pending = 0;
  for (const c of chainsWithData()) {
    const cov = chainCoverage(c);
    const p = pendingCount(c);
    byChain[String(c)] = { pending: p, ...cov };
    unanalyzed += cov.unanalyzed;
    pending += p;
  }
  const analyzedCodes = (stmt('SELECT COUNT(*) n FROM bytecode_code').get() as { n: number }).n;
  return { complete: unanalyzed === 0, unanalyzed, pending, analyzedCodes, byChain };
}

export type SelectorEntry = { selector: string; names: string[]; source: string | null; codes: number };

/** How many analyzed codes have each selector (the rarest ones describe a contract best). */
function selectorCounts(sels: number[]): Map<number, number> {
  const out = new Map<number, number>();
  for (let i = 0; i < sels.length; i += 400) {
    const part = sels.slice(i, i + 400);
    for (const r of stmt(`SELECT selector, COUNT(*) n FROM bytecode_selectors WHERE selector IN (${part.map(() => '?').join(',')}) GROUP BY selector`).all(...part) as { selector: number; n: number }[])
      out.set(r.selector, r.n);
  }
  return out;
}

export function selectorEntries(sels: number[]): SelectorEntry[] {
  const names = namesFor(sels);
  const counts = selectorCounts(sels);
  return sels.map((s) => ({ selector: selectorHex(s), names: names.get(s)?.names ?? [], source: names.get(s)?.source ?? null, codes: counts.get(s) ?? 0 }));
}

export type Detail = Awaited<ReturnType<typeof bytecodeDetail>>;

/**
 * Everything about one address's bytecode. `fetch` (default true) fetches and analyzes code that is not analyzed yet
 * (one eth_getCode); `lookup` asks the remote signature database about unknown selectors.
 */
export async function bytecodeDetail(chainId: number, address: string, opts: { fetch?: boolean; lookup?: boolean; similar?: number } = {}) {
  const a = address.toLowerCase();
  const contract = getContract(chainId, a);
  const check = getAddress(chainId, a);
  let row: CodeRow | null = null;
  // a settled check names the code there (none for 'nocode'); otherwise ('empty', 'error', unchecked) the index's
  const hash = check && (check.status === 'ok' || check.status === 'mismatch' || check.status === 'nocode') ? check.code_hash : (contract?.code_hash ?? null);
  if (hash) row = getCode(hash) ?? null;
  let fetched = false;
  if (!row && opts.fetch !== false && !(check?.status === 'nocode')) {
    row = await analyzeNow(chainId, a);
    fetched = true;
  }
  const fresh = getAddress(chainId, a) ?? null;
  const base = {
    chainId,
    chain: getChain(chainId).name,
    address: a,
    indexed: !!contract,
    verified: contract?.verified === 1,
    name: contract?.name ?? null,
    analyzed: !!row,
    fetchedNow: fetched,
    check: fresh ? { status: fresh.status, checkedAt: fresh.checked_at, block: fresh.block, indexedHash: fresh.indexed_hash, source: fresh.source, error: fresh.error } : null,
    implementation: contract?.implementation ? { kind: contract.proxy_kind, address: contract.implementation } : null,
    /** How much of the index the analysis covers: similar code among unanalyzed contracts is not in `similar`. */
    coverage: analysisCoverage(),
  };
  if (!row) return { ...base, code: null };
  let lookup: Awaited<ReturnType<typeof lookupRemote>> | null = null;
  const sels = selectorsOf(row.id);
  if (opts.lookup && sels.length) lookup = await lookupRemote(sels, { max: 100 });
  const own = contract?.verified === 1 ? { compiler: kindOf(contract.language), version: contract.compiler_version } : null;
  const comp: Compiler | null = compilerOf(row, own?.compiler && own.version ? { compiler: own.compiler, version: own.version } : verifiedCompiler(row.code_hash));
  const inferredFrom = row.inferred_from ? exampleAddress(row.inferred_from, [chainId, ...CHAINS.map((c) => c.id).filter((c) => c !== chainId)]) : null;
  return {
    ...base,
    code: {
      codeHash: row.code_hash,
      size: row.size,
      analyzedAt: row.analyzed_at,
      analyzerVersion: row.version,
      current: row.version >= ANALYZER_VERSION,
      family: row.family,
      dispatch: row.dispatch,
      proxy: row.proxy ? { kind: row.proxy, target: row.proxy_target } : null,
      metadata: row.meta_compiler
        ? { compiler: row.meta_compiler, version: row.meta_version, hashKind: row.meta_hash_kind, hash: row.meta_hash, experimental: row.meta_experimental === 1, offset: row.meta_offset, format: row.meta_format }
        : null,
      verifiedCompiler: own,
      agreement: agreement(row, contract),
      compiler: comp,
      inferred: row.inferred_compiler ? { compiler: row.inferred_compiler, version: row.inferred_version, similarity: row.inferred_similarity, from: inferredFrom } : null,
      flags: row.flags.split(' ').filter(Boolean),
      selectors: selectorEntries(sels),
      identical: contract?.code_hash ? (stmt('SELECT COUNT(*) n FROM contracts WHERE chain_id = ? AND code_hash = ?').get(chainId, row.code_hash) as { n: number }).n - (contract.code_hash === row.code_hash ? 1 : 0) : 0,
      similar: row.minhash ? topSimilar(row, chainId, { min: 0.5, limit: opts.similar ?? 10 }) : [],
    },
    lookup,
  };
}

export type SelectorHit = {
  chainId: number;
  address: string;
  name: string | null;
  verified: boolean;
  language: string | null;
  compilerVersion: string | null;
  /** The code this contract runs that has the selector (a clone's or proxy's: its implementation's). */
  codeHash: string;
  /** direct: its own code has the selector; clone / proxy: it runs a direct match's code (as the query engine expands). */
  match: 'direct' | 'clone' | 'proxy';
  implementation: string | null;
  /** Value at risk (max of held and issued value, valuation adapters included) of its newest stored valuation. */
  valueUsd: number | null;
  /** The block that valuation was taken at. */
  valuedAt: number | null;
};

/**
 * The selector report's one-level expansion to linked clones and proxies. INDEXED BY, as the query engine's own
 * (src/query/engine.ts): with the sampled statistics PRAGMA optimize keeps, the planner would read every row of the
 * chain once per chunk.
 */
export const linkedToSql = (n: number) =>
  `SELECT ${CANDIDATE_COLUMNS} FROM contracts INDEXED BY contracts_impl WHERE chain_id = ? AND implementation IN (${Array(n).fill('?').join(',')})`;

/**
 * Every indexed deployment running code with a selector, the way a query with { selectors: [sel] } finds them:
 * contracts whose own code has it (by indexed code hash, or the code the backfill found), minimal proxies of those the
 * index never linked, and the clones and proxies the index links to any of them (contracts.implementation), which is
 * where factory pools keep most of the value. Ranked by the newest stored valuation (nothing is valued here).
 */
export function selectorReport(selector: number, opts: { chainId?: number; limit?: number } = {}) {
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const codeHashes = (stmt('SELECT b.code_hash FROM bytecode_selectors s JOIN bytecode_code b ON b.id = s.code_id WHERE s.selector = ?').all(selector) as { code_hash: string }[]).map(
    (r) => r.code_hash,
  );
  const chains = opts.chainId !== undefined ? [opts.chainId] : chainsWithData();
  const hits: SelectorHit[] = [];
  const byChain: Record<string, number> = {};
  const counts = { direct: 0, clone: 0, proxy: 0 };
  for (const c of chains) {
    const all = new Map<string, { row: CandidateRow; match: SelectorHit['match']; codeHash: string }>();
    const direct = rowsForCodes(c, codeHashes);
    for (const r of direct) all.set(r.address, { row: r, match: 'direct', codeHash: r.code_hash! });
    for (const { row, target } of unlinkedProxies(c, direct)) all.set(row.address, { row: { ...row, implementation: target.address }, match: 'clone', codeHash: target.code_hash! });
    // clones and proxies linked to a match, one level, as the engine expands query results
    const matched = [...all.values()];
    for (const part of chunk(matched.map((m) => m.row.address), 400))
      for (const r of stmt(linkedToSql(part.length)).all(c, ...part) as CandidateRow[]) {
        if (all.has(r.address)) continue;
        all.set(r.address, { row: r, match: r.proxy_kind === 'eip1167' ? 'clone' : 'proxy', codeHash: all.get(r.implementation!)?.codeHash ?? r.code_hash ?? '' });
      }
    const valued = valuedAddresses(c, [...all.keys()]);
    for (const { row, match, codeHash } of all.values()) {
      const v = valued.has(row.address) ? storedValuation(c, row.address) : null;
      counts[match]++;
      hits.push({
        chainId: c,
        address: row.address,
        // a clone or proxy has no name of its own: the code it runs has (as the query results show it)
        name: row.name ?? (row.implementation ? (all.get(row.implementation)?.row.name ?? null) : null),
        verified: row.verified === 1,
        language: row.language,
        compilerVersion: row.compiler_version,
        codeHash,
        match,
        implementation: row.implementation,
        valueUsd: v ? v.total_usd : null,
        valuedAt: v ? v.block : null,
      });
    }
    if (all.size) byChain[String(c)] = all.size;
  }
  hits.sort((x, y) => (y.valueUsd ?? -1) - (x.valueUsd ?? -1) || Number(y.verified) - Number(x.verified) || x.chainId - y.chainId || (x.address < y.address ? -1 : 1));
  const named = namesFor([selector]).get(selector);
  return {
    selector: selectorHex(selector),
    names: named?.names ?? [],
    source: named?.source ?? null,
    codes: codeHashes.length,
    contracts: hits.length,
    direct: counts.direct,
    clones: counts.clone,
    proxies: counts.proxy,
    verified: hits.filter((h) => h.verified).length,
    byChain,
    valuation: 'the newest stored valuation of each contract (valueUsd, at block valuedAt): value at risk, the larger of held and issued value, valuation adapters included; nothing is valued now, never-valued contracts have null',
    top: hits.slice(0, limit),
  };
}

/** Which of these addresses have any stored valuation (one indexed lookup per 400). */
function valuedAddresses(chainId: number, addresses: string[]): Set<string> {
  const out = new Set<string>();
  for (const part of chunk(addresses, 400))
    for (const r of stmt(`SELECT DISTINCT address FROM valuations WHERE chain_id = ? AND address IN (${part.map(() => '?').join(',')})`).all(chainId, ...part) as { address: string }[]) out.add(r.address);
  return out;
}

/** Coverage of the feature: analyzed codes, address checks per chain, metadata and agreement counts. */
export function stats() {
  const codes = stmt(
    `SELECT COUNT(*) n, SUM(meta_compiler = 'solc') solc, SUM(meta_compiler = 'vyper') vyper, SUM(minhash IS NOT NULL) signed, SUM(proxy IS NOT NULL) proxies,
       SUM(version < ?) stale, SUM(inferred_compiler IS NOT NULL) inferred FROM bytecode_code`,
  ).get(ANALYZER_VERSION) as Record<string, number | null>;
  const byChain: Record<string, Record<string, number>> = {};
  for (const r of stmt('SELECT chain_id, status, COUNT(*) n FROM bytecode_addresses GROUP BY chain_id, status').all() as { chain_id: number; status: string; n: number }[])
    (byChain[String(r.chain_id)] ??= {})[r.status] = r.n;
  for (const c of chainsWithData()) (byChain[String(c)] ??= {}).pending = pendingCount(c);
  return {
    analyzerVersion: ANALYZER_VERSION,
    codes: {
      total: codes.n ?? 0,
      withSolcMetadata: codes.solc ?? 0,
      withVyperMetadata: codes.vyper ?? 0,
      withSignature: codes.signed ?? 0,
      proxies: codes.proxies ?? 0,
      stale: codes.stale ?? 0,
      inferredCompiler: codes.inferred ?? 0,
    },
    selectors: (stmt('SELECT COUNT(DISTINCT selector) n FROM bytecode_selectors').get() as { n: number }).n,
    cachedSignatures: (stmt("SELECT COUNT(*) n FROM bytecode_signatures WHERE names != '[]'").get() as { n: number }).n,
    addresses: byChain,
  };
}

/** Per result row: what the bytecode says (used by the 'bytecode' result enricher and the row badge). */
export function rowSummary(chainId: number, address: string, memo: Map<string, unknown>): Record<string, unknown> | null {
  const c = stmt('SELECT code_hash, implementation, proxy_kind FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, address) as
    | { code_hash: string | null; implementation: string | null; proxy_kind: string | null }
    | undefined;
  const seen = getAddress(chainId, address);
  const hash = seen?.status === 'mismatch' ? seen.code_hash : seen?.status === 'nocode' ? null : (c?.code_hash ?? (seen?.status === 'ok' ? seen.code_hash : null));
  if (!c || !hash) return null;
  let row = getCode(hash);
  if (!row) return { analyzed: false };
  let via: string | null = null;
  if (row.proxy && c.implementation) {
    const impl = stmt('SELECT code_hash FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, c.implementation) as { code_hash: string | null } | undefined;
    const implRow = impl?.code_hash ? getCode(impl.code_hash) : undefined;
    if (implRow) {
      via = c.implementation;
      row = implRow;
    }
  }
  const key = row.code_hash;
  let comp = memo.get(key) as Compiler | null | undefined;
  if (comp === undefined) {
    comp = compilerOf(row);
    memo.set(key, comp);
  }
  return {
    analyzed: true,
    compiler: comp ? `${comp.compiler} ${comp.version ?? '?'}` : null,
    compilerSource: comp?.source ?? null,
    similarity: comp?.similarity ?? null,
    flags: row.flags.split(' ').filter(Boolean),
    selectors: row.selector_count,
    via,
  };
}
