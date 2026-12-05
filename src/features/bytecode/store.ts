/**
 * Persistence for the bytecode feature: one analysis per distinct runtime code (keyed by the core's code_hash, the
 * sha256 of the code bytes), the raw code once per code (putBlob), selector and LSH indexes, per-address check state,
 * and the code:* rows in the core features table.
 *
 *   bytecode_code       id, code_hash (unique), analysis columns, MinHash signature, inferred compiler
 *   bytecode_selectors  (selector, code_id)      selector -> codes, and code -> selectors
 *   bytecode_lsh        (key, code_id)           band key -> codes (similarity candidates); `target` marks the
 *                                                rows of codes that may get an inferred compiler (migration 144)
 *   bytecode_addresses  (chain_id, address)      what code was seen at an address, when, and whether it matched
 *                                                contracts.code_hash (ok | mismatch | nocode | empty | error)
 *   bytecode_signatures (selector)               names looked up remotely (signatures.ts)
 *   bytecode_decompiled (code_hash, version)     decompiled results, brotli JSON (decompile-run.ts, migration 143)
 *   bytecode_event_signatures (topic)            event names looked up remotely (decompile-run.ts)
 */
import { CHAINS } from '../../chains.ts';
import { getBlob, now, putBlob, sha256, stmt } from '../../db/db.ts';
import { drain, drainPaced, type Steps } from '../../util/async.ts';
import { satisfies, parseVersion } from '../../util/semver.ts';
import { ANALYZER_VERSION, FLAGS, analyzeBytes, programTokens, type CodeAnalysis } from './analyze.ts';
import { bytesToHex, hexToBytes } from './evm.ts';
import { bandKeys, blobToSig, estimate, jaccard, shingleSet, sigToBlob } from './minhash.ts';

export const MIGRATIONS = [
  {
    id: '140-bytecode-tables',
    sql: `
      CREATE TABLE IF NOT EXISTS bytecode_code (
        id INTEGER PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        size INTEGER NOT NULL,
        blob TEXT,
        version INTEGER NOT NULL,
        analyzed_at INTEGER NOT NULL,
        family TEXT,
        meta_compiler TEXT,
        meta_version TEXT,
        meta_hash_kind TEXT,
        meta_hash TEXT,
        meta_experimental INTEGER,
        meta_offset INTEGER,
        meta_format TEXT,
        dispatch TEXT NOT NULL DEFAULT 'none',
        proxy TEXT,
        proxy_target TEXT,
        flags TEXT NOT NULL DEFAULT '',
        selector_count INTEGER NOT NULL DEFAULT 0,
        shingles INTEGER NOT NULL DEFAULT 0,
        minhash BLOB,
        inferred_compiler TEXT,
        inferred_version TEXT,
        inferred_from TEXT,
        inferred_similarity REAL,
        inferred_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS bytecode_code_meta ON bytecode_code(meta_compiler, meta_version);
      CREATE INDEX IF NOT EXISTS bytecode_code_inferred ON bytecode_code(inferred_compiler, inferred_version);
      CREATE INDEX IF NOT EXISTS bytecode_code_version ON bytecode_code(version);
      CREATE TABLE IF NOT EXISTS bytecode_selectors (
        selector INTEGER NOT NULL,
        code_id INTEGER NOT NULL,
        PRIMARY KEY (selector, code_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS bytecode_selectors_code ON bytecode_selectors(code_id);
      CREATE TABLE IF NOT EXISTS bytecode_lsh (
        key INTEGER NOT NULL,
        code_id INTEGER NOT NULL,
        PRIMARY KEY (key, code_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS bytecode_lsh_code ON bytecode_lsh(code_id);
      CREATE TABLE IF NOT EXISTS bytecode_addresses (
        chain_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        code_hash TEXT,
        status TEXT NOT NULL,
        indexed_hash TEXT,
        source TEXT NOT NULL,
        block INTEGER,
        checked_at INTEGER NOT NULL,
        error TEXT,
        PRIMARY KEY (chain_id, address)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS bytecode_addresses_code ON bytecode_addresses(code_hash);
      CREATE INDEX IF NOT EXISTS bytecode_addresses_status ON bytecode_addresses(chain_id, status);
      CREATE TABLE IF NOT EXISTS bytecode_signatures (
        selector INTEGER PRIMARY KEY,
        names TEXT NOT NULL,
        source TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );
    `,
  },
];

MIGRATIONS.push({
  id: '141-bytecode-proxy-target-index',
  sql: 'CREATE INDEX IF NOT EXISTS bytecode_code_proxy_target ON bytecode_code(proxy_target)',
});

// A minimal proxy's own code is a DELEGATECALL shell: its code:* rows (written before codeFeatures left them out)
// made every clone a "direct" code:delegatecall match whatever its implementation runs.
MIGRATIONS.push({
  id: '142-bytecode-no-proxy-shell-features',
  sql: `DELETE FROM features WHERE feature >= 'code:' AND feature < 'code;' AND EXISTS (
          SELECT 1 FROM bytecode_addresses a JOIN bytecode_code b ON b.code_hash = a.code_hash
          WHERE a.chain_id = features.chain_id AND a.address = features.address AND b.proxy IN ('eip1167', 'forwarder'))`,
});

// The code view's caches (decompile-run.ts): one decompiled result per (code hash, decompiler version), brotli-compressed
// JSON with the names it was made with (names_hash) and how it ended (complete, timed_out under timeout_ms); and event
// names looked up in the signature database (topic -> JSON list of signatures, '[]' = nothing known).
MIGRATIONS.push({
  id: '143-bytecode-decompiled',
  sql: `
    CREATE TABLE IF NOT EXISTS bytecode_decompiled (
      code_hash TEXT NOT NULL,
      version TEXT NOT NULL,
      names_hash TEXT NOT NULL,
      complete INTEGER NOT NULL,
      timed_out INTEGER NOT NULL DEFAULT 0,
      timeout_ms INTEGER NOT NULL,
      ms INTEGER NOT NULL,
      size INTEGER NOT NULL,
      stored INTEGER NOT NULL,
      data BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (code_hash, version)
    );
    CREATE INDEX IF NOT EXISTS bytecode_decompiled_created ON bytecode_decompiled(created_at);
    CREATE TABLE IF NOT EXISTS bytecode_event_signatures (
      topic TEXT PRIMARY KEY,
      names TEXT NOT NULL,
      source TEXT NOT NULL,
      fetched_at INTEGER NOT NULL
    ) WITHOUT ROWID;
  `,
});

// The LSH rows of codes that may get an inferred compiler (no metadata version, not a proxy: fixed by the analysis):
// target 1, other codes 0. NULL (rows a version before 0.2.6 wrote, e.g. after a rollback) counts as a possible target.
// A reference marks the inferences it can change (markNear) through the partial index, which holds the possible
// targets only and covers the lookup, instead of reading every code that shares a band with it (thousands for a
// family of near-identical pools, in every store of one of them).
MIGRATIONS.push({
  id: '144-bytecode-lsh-target',
  sql: `
    ALTER TABLE bytecode_lsh ADD COLUMN target INTEGER;
    UPDATE bytecode_lsh SET target = 0 WHERE code_id IN (SELECT id FROM bytecode_code WHERE meta_version IS NOT NULL OR proxy IS NOT NULL);
    UPDATE bytecode_lsh SET target = 1 WHERE target IS NULL;
    CREATE INDEX IF NOT EXISTS bytecode_lsh_target ON bytecode_lsh(key, target) WHERE target IS NOT 0;
  `,
});

export type CodeRow = {
  id: number;
  code_hash: string;
  size: number;
  blob: string | null;
  version: number;
  analyzed_at: number;
  family: string | null;
  meta_compiler: string | null;
  meta_version: string | null;
  meta_hash_kind: string | null;
  meta_hash: string | null;
  meta_experimental: number | null;
  meta_offset: number | null;
  meta_format: string | null;
  dispatch: string;
  proxy: string | null;
  proxy_target: string | null;
  flags: string;
  selector_count: number;
  shingles: number;
  minhash: Uint8Array | null;
  inferred_compiler: string | null;
  inferred_version: string | null;
  inferred_from: string | null;
  inferred_similarity: number | null;
  inferred_at: number | null;
};

/**
 * What a check of an address found:
 *   ok        its code is the code the index recorded
 *   mismatch  other code than the index recorded (also: the index recorded none, after a failed fetch)
 *   nocode    no code at the address (self-destructed, or never a contract)
 *   empty     the core's fetch handed over no code: that is also what it hands over when its eth_getCode failed, so
 *             the backfill (and its schedule) checks the address again
 *   error     the backfill's own eth_getCode failed; checked again by the next run
 */
export type AddressStatus = 'ok' | 'mismatch' | 'nocode' | 'empty' | 'error';
/** Statuses that settle what code an address runs (the others are re-checked by the backfill). */
export const SETTLED_STATUSES: readonly AddressStatus[] = ['ok', 'mismatch', 'nocode'];
export const SETTLED_SQL = "('ok', 'mismatch', 'nocode')";
export type AddressRow = {
  chain_id: number;
  address: string;
  code_hash: string | null;
  status: AddressStatus;
  indexed_hash: string | null;
  source: string;
  block: number | null;
  checked_at: number;
  error: string | null;
};

/** sha256 of the code bytes: the core's contracts.code_hash. null for an empty code. */
export const codeHashOf = (bytes: Uint8Array): string | null => (bytes.length ? sha256(bytes) : null);

export const getCode = (codeHash: string): CodeRow | undefined => stmt('SELECT * FROM bytecode_code WHERE code_hash = ?').get(codeHash) as CodeRow | undefined;
export const getCodeById = (id: number): CodeRow | undefined => stmt('SELECT * FROM bytecode_code WHERE id = ?').get(id) as CodeRow | undefined;
export const getAddress = (chainId: number, address: string): AddressRow | undefined =>
  stmt('SELECT * FROM bytecode_addresses WHERE chain_id = ? AND address = ?').get(chainId, address.toLowerCase()) as AddressRow | undefined;

/** Selectors of one code, ascending. */
export const selectorsOf = (codeId: number): number[] =>
  (stmt('SELECT selector FROM bytecode_selectors WHERE code_id = ? ORDER BY selector').all(codeId) as { selector: number }[]).map((r) => r.selector);

/**
 * Codes analyzed in memory only (an example that is not indexed: see ephemeralCode), by their row object. They are
 * never written to the database, so arbitrary callers cannot grow it and attacker-chosen code never becomes a
 * reference for compiler inference.
 */
const ephemeralBytes = new WeakMap<object, Uint8Array>();
let ephemeralSeq = 0;

/**
 * The analysis of a code as a CodeRow that exists in memory only (negative id, no blob, never stored): everything
 * similarity needs (signature, shingle set via codeBytes) without persisting a code no indexed contract runs.
 */
export function ephemeralCode(codeHash: string, bytes: Uint8Array, a: CodeAnalysis = analyzeBytes(bytes)): CodeRow {
  const m = a.metadata;
  const row: CodeRow = {
    id: -++ephemeralSeq,
    code_hash: codeHash,
    size: a.size,
    blob: null,
    version: ANALYZER_VERSION,
    analyzed_at: now(),
    family: a.family,
    meta_compiler: m?.compiler ?? null,
    meta_version: m?.version ?? null,
    meta_hash_kind: m?.hashKind ?? null,
    meta_hash: m?.hash ?? null,
    meta_experimental: m ? (m.experimental ? 1 : 0) : null,
    meta_offset: m?.offset ?? null,
    meta_format: m?.format ?? null,
    dispatch: a.dispatch,
    proxy: a.proxy?.kind ?? null,
    proxy_target: a.proxy?.target ?? null,
    flags: a.flags.join(' '),
    selector_count: a.selectors.length,
    shingles: a.shingles,
    minhash: a.sig ? sigToBlob(a.sig) : null,
    inferred_compiler: null,
    inferred_version: null,
    inferred_from: null,
    inferred_similarity: null,
    inferred_at: null,
  };
  ephemeralBytes.set(row, bytes);
  return row;
}

/** True for a code analyzed in memory only (ephemeralCode). */
export const isEphemeral = (row: Pick<CodeRow, 'id'>): boolean => row.id < 0;

/** The stored runtime code of an analyzed code (or the bytes of an in-memory one), or null when its blob is missing. */
export function codeBytes(row: Pick<CodeRow, 'blob'>): Uint8Array | null {
  const mem = ephemeralBytes.get(row);
  if (mem) return mem;
  if (!row.blob) return null;
  const hex = getBlob(row.blob);
  return hex === null ? null : hexToBytes(hex);
}

/** Write an analysis (insert, or replace an older version of the same code). Returns the code row. */
export function storeAnalysis(codeHash: string, bytes: Uint8Array, a: CodeAnalysis, opts: { mark?: boolean } = {}): CodeRow {
  const blob = putBlob(bytesToHex(bytes));
  const m = a.metadata;
  const vals = [
    a.size,
    blob,
    ANALYZER_VERSION,
    now(),
    a.family,
    m?.compiler ?? null,
    m?.version ?? null,
    m?.hashKind ?? null,
    m?.hash ?? null,
    m ? (m.experimental ? 1 : 0) : null,
    m?.offset ?? null,
    m?.format ?? null,
    a.dispatch,
    a.proxy?.kind ?? null,
    a.proxy?.target ?? null,
    a.flags.join(' '),
    a.selectors.length,
    a.shingles,
    a.sig ? sigToBlob(a.sig) : null,
  ] as const;
  const existing = stmt('SELECT id FROM bytecode_code WHERE code_hash = ?').get(codeHash) as { id: number } | undefined;
  let id: number;
  if (existing) {
    id = existing.id;
    stmt(
      `UPDATE bytecode_code SET size = ?, blob = ?, version = ?, analyzed_at = ?, family = ?, meta_compiler = ?, meta_version = ?, meta_hash_kind = ?,
         meta_hash = ?, meta_experimental = ?, meta_offset = ?, meta_format = ?, dispatch = ?, proxy = ?, proxy_target = ?, flags = ?, selector_count = ?,
         shingles = ?, minhash = ?, inferred_compiler = NULL, inferred_version = NULL, inferred_from = NULL, inferred_similarity = NULL, inferred_at = NULL
       WHERE id = ?`,
    ).run(...vals, id);
    stmt('DELETE FROM bytecode_selectors WHERE code_id = ?').run(id);
    stmt('DELETE FROM bytecode_lsh WHERE code_id = ?').run(id);
  } else {
    const r = stmt(
      `INSERT INTO bytecode_code(code_hash, size, blob, version, analyzed_at, family, meta_compiler, meta_version, meta_hash_kind, meta_hash,
         meta_experimental, meta_offset, meta_format, dispatch, proxy, proxy_target, flags, selector_count, shingles, minhash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(codeHash, ...vals);
    id = Number(r.lastInsertRowid);
  }
  // A code whose metadata names its compiler can lend it to similar code without: the inferences it can change are due.
  // (Not while the backfill re-analyzes stored codes, `mark: false`: it re-checks every inference after that pass.)
  if (opts.mark !== false && m?.version && a.sig) markNear(id, a.sig);
  const insSel = stmt('INSERT OR IGNORE INTO bytecode_selectors(selector, code_id) VALUES (?, ?)');
  for (const s of a.selectors) insSel.run(s, id);
  if (a.sig) {
    // the same test as markNear's: no metadata version, not a proxy (the columns written above)
    const target = (m?.version ?? null) === null && (a.proxy?.kind ?? null) === null ? 1 : 0;
    const insLsh = stmt('INSERT OR IGNORE INTO bytecode_lsh(key, code_id, target) VALUES (?, ?, ?)');
    for (const k of bandKeys(a.sig)) insLsh.run(k, id, target);
  }
  // its shingle set is another one now: drop it, and its bytes from the cache's count
  const cached = setCache.get(id);
  if (cached) {
    setCache.delete(id);
    setCacheBytes -= cached.byteLength;
  }
  return getCodeById(id)!;
}

/** The analysis of a code, analyzing (and storing) it first when it is unknown or was made by an older analyzer. */
export function ensureCode(codeHash: string, bytes: Uint8Array): { row: CodeRow; analyzed: boolean } {
  const row = getCode(codeHash);
  if (row && row.version >= ANALYZER_VERSION && row.blob) return { row, analyzed: false };
  return { row: storeAnalysis(codeHash, bytes, analyzeBytes(bytes)), analyzed: true };
}

/** The x.y.z of a version string ('0.8.20-nightly.2023.5.1+commit.x' -> '0.8.20'), or null. */
const xyz = (v: string | null) => {
  const p = parseVersion(v);
  return p ? p.join('.') : null;
};

/**
 * code:* features for one code: its opcode flags, and its compiler when the metadata names a version. None for a
 * minimal proxy (EIP-1167 clone, forwarder): its own code only delegates, so its DELEGATECALL says nothing about what
 * it runs. Like the bytecodeFlags condition, a clone is judged by its implementation: the core's code:* search finds
 * the implementation and expands to its clones.
 */
export function codeFeatures(row: Pick<CodeRow, 'flags' | 'meta_compiler' | 'meta_version'> & Partial<Pick<CodeRow, 'proxy'>> | null): string[] {
  if (!row) return [];
  if (row.proxy === 'eip1167' || row.proxy === 'forwarder') return [];
  const out = row.flags
    .split(' ')
    .filter((f) => FLAGS.includes(f))
    .map((f) => `code:${f}`);
  const v = xyz(row.meta_version);
  if (row.meta_compiler && v) out.push(`code:${row.meta_compiler}:${v}`);
  return out;
}

/** Replace an address's code:* rows in the core features table. */
export function writeFeatures(chainId: number, address: string, row: CodeRow | null): void {
  stmt("DELETE FROM features WHERE chain_id = ? AND address = ? AND feature >= 'code:' AND feature < 'code;'").run(chainId, address);
  const ins = stmt('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (?, ?, ?)');
  for (const f of codeFeatures(row)) ins.run(chainId, address, f);
}

/**
 * The index lost a contract's code (a re-fetch whose code read failed: contracts.code_hash NULL) while the link still
 * names the code seen before: forget it ('empty': checked again), so the read that finds the code again links it anew,
 * as the code of a verified contract (linkAddress marks then; verifiedCompiler counts the contract only from then on).
 */
export function forgetLink(chainId: number, address: string): void {
  stmt("UPDATE bytecode_addresses SET code_hash = NULL, status = 'empty' WHERE chain_id = ? AND address = ? AND status = 'ok'").run(chainId, address.toLowerCase());
}

/**
 * Record what was seen at an address, and refresh its code:* features. `fresh`: the code was analyzed just now (it is
 * new to the analysis), so a verified contract running it makes it a new reference for compiler inference.
 */
export function linkAddress(
  chainId: number,
  address: string,
  seen: { codeHash: string | null; row: CodeRow | null; status: AddressStatus; indexedHash?: string | null; source: string; block?: number | null; error?: string | null; fresh?: boolean },
): void {
  const a = address.toLowerCase();
  const before = (stmt('SELECT code_hash FROM bytecode_addresses WHERE chain_id = ? AND address = ?').get(chainId, a) as { code_hash: string | null } | undefined)?.code_hash ?? null;
  // A code with a metadata version lends its compiler only once an indexed contract runs it (isIndexedCode): one stored
  // before any did (an admin's lookup of an address that is not indexed: report.ts analyzeNow) gets its first runner
  // here. Its own storing marked already when it entered the analysis just now (storeAnalysis).
  const firstRunner =
    !!seen.row?.meta_version && !!seen.codeHash && !seen.fresh && before !== seen.codeHash && (seen.status === 'ok' || seen.status === 'mismatch') && !runByOther(seen.codeHash, chainId, a);
  stmt(
    `INSERT INTO bytecode_addresses(chain_id, address, code_hash, status, indexed_hash, source, block, checked_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chain_id, address) DO UPDATE SET code_hash = excluded.code_hash, status = excluded.status, indexed_hash = excluded.indexed_hash,
       source = excluded.source, block = excluded.block, checked_at = excluded.checked_at, error = excluded.error`,
  ).run(chainId, a, seen.codeHash, seen.status, seen.indexedHash ?? null, seen.source, seen.block ?? null, now(), seen.error ? seen.error.slice(0, 300) : null);
  if (seen.status !== 'error') writeFeatures(chainId, a, seen.row);
  // Else: a verified contract now runs this code: the address is linked to it for the first time, or to other code than
  // before (a fetch, the code re-read of a verified contract whose code could not be read, a backfill check finding
  // other code than indexed); or code that just entered the analysis while a verified contract (any chain) already
  // runs it. A verified compiler then names that code (verifiedCompiler), so similar unverified code may get a
  // compiler from it. A check that finds the same code again changes nothing; nor does marking code with a metadata
  // version that just entered the analysis again (storeAnalysis marked it).
  if (firstRunner) markReference(seen.row);
  else if (seen.row && seen.codeHash && !(seen.fresh && seen.row.meta_version)) {
    const linked = before !== seen.codeHash;
    const verified = linked && (stmt('SELECT verified FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, a) as { verified: number | null } | undefined)?.verified === 1;
    if (verified || (seen.fresh && !seen.row.meta_version && verifiedCompiler(seen.codeHash) !== null)) markReference(seen.row);
  }
}

/**
 * Does an address other than (chainId, a) run this code: a settled link, or an indexed code hash (any chain)? The
 * address itself is left out: the core writes its contract row before the code analyzers run.
 */
function runByOther(codeHash: string, chainId: number, a: string): boolean {
  if (stmt("SELECT 1 FROM bytecode_addresses WHERE code_hash = ? AND status IN ('ok', 'mismatch') AND NOT (chain_id = ? AND address = ?) LIMIT 1").get(codeHash, chainId, a)) return true;
  // INDEXED BY: with the address term the planner may prefer the primary key's chain_id prefix (addressesWithCodeSql)
  return chainsWithData().some((ch) => !!stmt('SELECT 1 FROM contracts INDEXED BY contracts_code WHERE chain_id = ? AND code_hash = ? AND address != ? LIMIT 1').get(ch, codeHash, ch === chainId ? a : ''));
}

/* ------------------------------------------------------------------ the code analyzer (core fetch hook) */

/**
 * Called by the core for every address whose code was fetched (inside the store transaction). Each distinct code is
 * analyzed once; an address whose code is already known only gets its link and features. Never throws on hostile
 * code (the analysis is total); database errors are left to the core's analyzer savepoint.
 * Empty code is recorded as 'empty', not as a check: the core also hands over '0x' when its eth_getCode failed, so
 * the backfill (run by its schedule in the server) verifies the address, which tells "no code" from a failed fetch.
 */
export function analyzeFetched(chainId: number, address: string, code: string, codeHash: string | null): void {
  const bytes = hexToBytes(code);
  const hash = codeHash ?? codeHashOf(bytes);
  if (!hash || !bytes.length) {
    linkAddress(chainId, address, { codeHash: null, row: null, status: 'empty', source: 'fetch' });
    return;
  }
  const { row, analyzed } = ensureCode(hash, bytes);
  linkAddress(chainId, address, { codeHash: hash, row, status: 'ok', source: 'fetch', fresh: analyzed });
}

/**
 * How a code read now (an on-demand lookup) links an indexed contract, as the backfill's check links it: 'ok' when the
 * index has this code; else 'mismatch', which verifiedCompiler and the code conditions count: other code than indexed,
 * or code the index has none of (its code read failed, or a re-fetch lost it: forgetLink). A contract the core has not
 * fetched yet ('queued', 'fetching') is linked 'ok': its fetch links it next.
 */
export function onDemandLink(c: { code_hash: string | null; status: string }, codeHash: string): { status: 'ok' | 'mismatch'; indexedHash: string | null } {
  const other = c.code_hash ? c.code_hash !== codeHash : c.status !== 'queued' && c.status !== 'fetching';
  return other ? { status: 'mismatch', indexedHash: c.code_hash } : { status: 'ok', indexedHash: null };
}

/* ------------------------------------------------------------------ similarity */

/** Distinct shingle sets of stored codes, kept in memory up to a byte budget (least recently used first out). */
const setCache = new Map<number, Float64Array>();
let setCacheBytes = 0;
const SET_CACHE_BYTES = 48 * 1024 * 1024;
/** The shingle-set cache: entries, the bytes it counts, and the bytes its sets really hold (tests). */
export const shingleCacheStats = () => ({ size: setCache.size, bytes: setCacheBytes, held: [...setCache.values()].reduce((n, s) => n + s.buffer.byteLength, 0) });

export function shingleSetOf(row: Pick<CodeRow, 'id' | 'blob'>): Float64Array | null {
  const hit = setCache.get(row.id);
  if (hit) {
    setCache.delete(row.id);
    setCache.set(row.id, hit);
    return hit;
  }
  const bytes = codeBytes(row);
  if (!bytes) return null;
  const set = shingleSet(programTokens(bytes));
  setCache.set(row.id, set);
  setCacheBytes += set.byteLength;
  while (setCacheBytes > SET_CACHE_BYTES && setCache.size > 1) {
    const [k, v] = setCache.entries().next().value as [number, Float64Array];
    setCache.delete(k);
    setCacheBytes -= v.byteLength;
  }
  return set;
}

export type Similar = { id: number; codeHash: string; similarity: number; exact: boolean };

/** Margin below the threshold that a MinHash estimate may fall and still be checked exactly (about 3.4 sigma at 0.5). */
export const ESTIMATE_MARGIN = 0.15;
/** At most this many candidates get the exact Jaccard check per lookup; the rest are judged by their estimate. */
export const EXACT_LIMIT = 1500;

/**
 * Codes similar to `row` at or above `threshold` (Jaccard of shingle sets), best first, the code itself excluded.
 * LSH band keys give candidates, the MinHash estimate prunes them, exact Jaccard (from the stored code) decides.
 */
export function similarCodes(row: CodeRow, threshold: number, opts: { limit?: number; exactLimit?: number } = {}): SimilarResult {
  return drain(similarSteps(row, threshold, opts));
}

export type SimilarResult = { list: Similar[]; candidates: number; estimated: number };

/**
 * similarCodes in steps (util/async.ts Steps): one read of up to 500 candidate rows, or one exact comparison (a code's
 * shingle set, about 2 ms when it is not cached). A whole lookup can take a few hundred milliseconds for code with
 * thousands of near twins; drainPaced lets the event loop in between.
 */
export function* similarSteps(row: CodeRow, threshold: number, opts: { limit?: number; exactLimit?: number } = {}): Steps<SimilarResult> {
  const sig = blobToSig(row.minhash);
  if (!sig) return { list: [], candidates: 0, estimated: 0 };
  const keys = bandKeys(sig);
  const ids = (stmt(`SELECT DISTINCT code_id FROM bytecode_lsh WHERE key IN (${keys.map(() => '?').join(',')})`).all(...keys) as { code_id: number }[])
    .map((r) => r.code_id)
    .filter((id) => id !== row.id);
  const scored: { id: number; codeHash: string; est: number; blob: string | null }[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    yield;
    const part = ids.slice(i, i + 500);
    const rows = stmt(`SELECT id, code_hash, minhash, blob FROM bytecode_code WHERE id IN (${part.map(() => '?').join(',')})`).all(...part) as {
      id: number;
      code_hash: string;
      minhash: Uint8Array | null;
      blob: string | null;
    }[];
    for (const r of rows) {
      const s = blobToSig(r.minhash);
      if (!s) continue;
      const est = estimate(sig, s);
      if (est >= threshold - ESTIMATE_MARGIN) scored.push({ id: r.id, codeHash: r.code_hash, est, blob: r.blob });
    }
  }
  scored.sort((a, b) => b.est - a.est || a.id - b.id);
  const exactLimit = opts.exactLimit ?? EXACT_LIMIT;
  // the code's own shingle set only when there is something to compare it with
  let mine: Float64Array | null = null;
  if (scored.length && exactLimit > 0) {
    yield;
    mine = shingleSetOf(row);
  }
  const out: Similar[] = [];
  for (const [i, c] of scored.entries()) {
    let similarity = c.est;
    let exact = false;
    if (mine && i < exactLimit) {
      yield;
      const theirs = shingleSetOf(c);
      if (theirs) {
        similarity = jaccard(mine, theirs);
        exact = true;
      }
    }
    if (similarity >= threshold) out.push({ id: c.id, codeHash: c.codeHash, similarity, exact });
  }
  out.sort((a, b) => b.similarity - a.similarity || a.id - b.id);
  return { list: opts.limit ? out.slice(0, opts.limit) : out, candidates: ids.length, estimated: scored.length };
}

/** Exact similarity of two stored codes (estimate when a blob is missing; null when either has no signature). */
export function similarityOf(a: CodeRow, b: CodeRow): { similarity: number; exact: boolean } | null {
  if (a.id === b.id) return { similarity: 1, exact: true };
  const sa = blobToSig(a.minhash);
  const sb = blobToSig(b.minhash);
  if (!sa || !sb) return null;
  const x = shingleSetOf(a);
  const y = shingleSetOf(b);
  if (x && y) return { similarity: jaccard(x, y), exact: true };
  return { similarity: estimate(sa, sb), exact: false };
}

/* ------------------------------------------------------------------ compilers */

export type Compiler = { compiler: 'solc' | 'vyper'; version: string | null; source: 'metadata' | 'verified' | 'inferred'; similarity?: number; from?: string };

/**
 * Addresses on a chain whose indexed code hash is one of `hashes`. Selecting only indexed columns keeps SQLite on the
 * covering index contracts_code(chain_id, code_hash): asked for other columns too, its planner (without ANALYZE
 * statistics) prefers a scan of the primary key's chain_id prefix, which visits every contract of the chain.
 */
/**
 * INDEXED BY, as the query engine's expansion (src/query/engine.ts): the sampled statistics PRAGMA optimize keeps can
 * make one code hash look as common as the whole chain, and the planner would then read every row of the chain.
 */
export const addressesWithCodeSql = (n: number) =>
  `SELECT address, code_hash FROM contracts INDEXED BY contracts_code WHERE chain_id = ? AND code_hash IN (${Array(n).fill('?').join(',')})`;

export function addressesWithCode(chainId: number, hashes: string[]): { address: string; code_hash: string }[] {
  const out: { address: string; code_hash: string }[] = [];
  const list = [...new Set(hashes)];
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    out.push(...(stmt(addressesWithCodeSql(part.length)).all(chainId, ...part) as { address: string; code_hash: string }[]));
  }
  return out;
}

/** Contract rows by primary key, `columns` being a constant SELECT list. */
export function contractsByAddress<T>(chainId: number, addresses: string[], columns: string): T[] {
  const out: T[] = [];
  for (let i = 0; i < addresses.length; i += 500) {
    const part = addresses.slice(i, i + 500);
    out.push(...(stmt(`SELECT ${columns} FROM contracts WHERE chain_id = ? AND address IN (${part.map(() => '?').join(',')})`).all(chainId, ...part) as T[]));
  }
  return out;
}

/** Chains that have indexed contracts (for lookups across chains without an index on code_hash alone). */
export const chainsWithData = (): number[] => (stmt('SELECT DISTINCT chain_id FROM contracts').all() as { chain_id: number }[]).map((r) => r.chain_id);

/** The compiler a verified contract with exactly this code was verified with (the most common one, on any chain). */
export function verifiedCompiler(codeHash: string, chains: number[] = CHAINS.map((c) => c.id)): { compiler: 'solc' | 'vyper'; version: string } | null {
  const tally = new Map<string, number>();
  for (const c of chains) {
    const addrs = addressesWithCode(c, [codeHash]).map((r) => r.address);
    if (!addrs.length) continue;
    for (const r of contractsByAddress<{ language: string | null; compiler_version: string | null; verified: number | null }>(c, addrs, 'language, compiler_version, verified')) {
      if (r.verified !== 1 || !r.compiler_version || (r.language !== 'solidity' && r.language !== 'vyper')) continue;
      const k = `${r.language === 'solidity' ? 'solc' : 'vyper'} ${r.compiler_version}`;
      tally.set(k, (tally.get(k) ?? 0) + 1);
    }
  }
  // contracts the index recorded without (or with other) code, whose current code the backfill found to be this one
  for (const r of stmt(
    `SELECT c.language, c.compiler_version FROM bytecode_addresses a JOIN contracts c ON c.chain_id = a.chain_id AND c.address = a.address
     WHERE a.code_hash = ? AND a.status = 'mismatch' AND c.verified = 1 AND c.language IN ('solidity', 'vyper') AND c.compiler_version IS NOT NULL`,
  ).all(codeHash) as { language: string; compiler_version: string }[]) {
    const k = `${r.language === 'solidity' ? 'solc' : 'vyper'} ${r.compiler_version}`;
    tally.set(k, (tally.get(k) ?? 0) + 1);
  }
  if (!tally.size) return null;
  const [best] = [...tally.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
  const [compiler, version] = best.split(' ');
  return { compiler: compiler as 'solc' | 'vyper', version };
}

/**
 * What compiled this code: its metadata, else a verified twin, else the inference stored by the backfill. A minimal
 * proxy or forwarder has no compiler of its own (explorers "verify" clones by matching their implementation's source).
 */
export function compilerOf(row: CodeRow, verified?: ReturnType<typeof verifiedCompiler>): Compiler | null {
  if (row.proxy === 'eip1167' || row.proxy === 'forwarder') return null;
  if (row.meta_compiler === 'solc' || row.meta_compiler === 'vyper') {
    if (row.meta_version) return { compiler: row.meta_compiler, version: xyz(row.meta_version) ?? row.meta_version, source: 'metadata' };
  }
  const v = verified === undefined ? verifiedCompiler(row.code_hash) : verified;
  if (v) return { ...v, source: 'verified' };
  if (row.inferred_compiler === 'solc' || row.inferred_compiler === 'vyper')
    return { compiler: row.inferred_compiler, version: row.inferred_version, source: 'inferred', similarity: row.inferred_similarity ?? undefined, from: row.inferred_from ?? undefined };
  if (row.meta_compiler === 'solc' || row.meta_compiler === 'vyper') return { compiler: row.meta_compiler, version: null, source: 'metadata' };
  return null;
}

/** Jaccard needed to borrow a compiler version from a similar code. */
export const INFER_MIN = 0.9;

/**
 * When an inference is due. A stored one (inferred_at: unix seconds) stands until a code appears that could change it:
 * a reference, i.e. a code that can lend its compiler. That is a code with a metadata version being stored
 * (storeAnalysis), or getting its first indexed contract (linkAddress: one an admin's lookup stored); a verified
 * contract's code entering the analysis, or turning out to be other code than indexed (linkAddress); a contract with
 * code getting verified source (the source analyzer). The new reference can be the better match, or the first one at
 * all (an unverified copy analyzed before its verified original).
 *
 * markReference(ref) sets inferred_at = 0 ("due") on exactly the inferences ref can change: inferred codes whose
 * similarity lookup (similarCodes) can find ref, i.e. that share an LSH band key with it and whose MinHash estimate
 * clears the lookup's own cut (INFER_MIN - ESTIMATE_MARGIN). The work is proportional to ref's near neighbours, not
 * to the index. Never inferred (NULL) is due too. Changes no event marks (a lender that stops lending: its contract
 * runs other code now, leaves the index or loses its verification) wait for the backfill's daily re-check of every
 * inference.
 */
export function markReference(ref: Pick<CodeRow, 'id' | 'minhash'> | null | undefined): number {
  const sig = ref ? blobToSig(ref.minhash) : null;
  return ref && sig ? markNear(ref.id, sig) : 0;
}

function markNear(refId: number, sig: Uint32Array): number {
  const keys = bandKeys(sig);
  const cut = INFER_MIN - ESTIMATE_MARGIN;
  const near = (
    stmt(
      // the planner would read every row under the keys (primary key) rather than the possible targets (migration 144)
      `SELECT id, minhash FROM bytecode_code WHERE id IN (SELECT code_id FROM bytecode_lsh INDEXED BY bytecode_lsh_target
         WHERE key IN (${keys.map(() => '?').join(',')}) AND target IS NOT 0)
       AND id != ? AND inferred_at > 0 AND meta_version IS NULL AND proxy IS NULL AND inferred_from IS NOT ?`,
    ).all(...keys, refId, VERIFIED_TWIN) as { id: number; minhash: Uint8Array | null }[]
  )
    .filter((r) => {
      const s = blobToSig(r.minhash);
      return !!s && estimate(sig, s) >= cut;
    })
    .map((r) => r.id);
  for (let i = 0; i < near.length; i += 500) {
    const part = near.slice(i, i + 500);
    stmt(`UPDATE bytecode_code SET inferred_at = 0 WHERE id IN (${part.map(() => '?').join(',')})`).run(...part);
  }
  // an inference in progress (paced: it reads in steps) may have looked for similar code before this one was there
  if (inFlight.size) {
    const mine = new Set(keys);
    for (const f of inFlight) if (!f.stale && f.id !== refId && bandKeys(f.sig).some((k) => mine.has(k)) && estimate(sig, f.sig) >= cut) f.stale = true;
  }
  return near.length;
}

/**
 * inferred_from of a code whose compiler is that of a verified contract running it (compilerOf: no inference needed),
 * stamped by the backfill (stampVerifiedTwin; any earlier inference is dropped). No reference marks it (markNear); the
 * daily re-check of every code reads it again, and infers it once no verified contract runs it any more (until then a
 * code whose twin stopped running it has no compiler).
 */
export const VERIFIED_TWIN = 'verified';
export function stampVerifiedTwin(row: Pick<CodeRow, 'id' | 'minhash'>): void {
  stmt('UPDATE bytecode_code SET inferred_compiler = NULL, inferred_version = NULL, inferred_from = ?, inferred_similarity = NULL, inferred_at = ? WHERE id = ? AND minhash IS ?').run(
    VERIFIED_TWIN,
    now(),
    row.id,
    row.minhash,
  );
}

/** Should this code's compiler be inferred (again)? Never inferred, or marked due by a reference since (markReference). */
export const inferenceDue = (row: Pick<CodeRow, 'inferred_at'>): boolean => row.inferred_at === null || row.inferred_at <= 0;

/**
 * Does an indexed contract (on any chain) run this code, by its indexed code hash or as the backfill saw it? Codes
 * stored for an address that is not indexed (an admin's on-demand lookup) are not: they lend their compiler only once
 * an indexed contract runs them (its link marks then: linkAddress).
 */
export function isIndexedCode(codeHash: string): boolean {
  if (stmt(`SELECT 1 FROM bytecode_addresses WHERE code_hash = ? AND status IN ('ok', 'mismatch') LIMIT 1`).get(codeHash)) return true;
  return chainsWithData().some((c) => !!stmt('SELECT 1 FROM contracts WHERE chain_id = ? AND code_hash = ? LIMIT 1').get(c, codeHash));
}

/**
 * Inferences in progress in this process, read in steps with other work in between (inferCompilerPaced). A reference
 * stored meanwhile that the inference may have missed (markNear: near code) makes its answer stale: it is returned to
 * the caller but not stored, and the code stays due for the next run. (A reference another process stores, such as a
 * CLI ingest next to the server, is not seen here: the daily re-check of every inference covers that rare overlap.)
 */
const inFlight = new Set<{ id: number; sig: Uint32Array; stale: boolean }>();
/**
 * Every inference in progress now stores nothing: backfill step 1 re-analyzed codes they may have read before (it
 * marks nothing, and step 3's complete re-check of every code stores their answers instead).
 */
export function staleInFlight(): void {
  for (const f of inFlight) f.stale = true;
}
/** How many inferences are in progress now (tests). */
export const inferencesInFlight = (): number => inFlight.size;

/**
 * For a code without a metadata version and without a verified twin: the compiler of the most similar code that has
 * one (metadata or verified), when the two are at least INFER_MIN similar and an indexed contract runs it. Stores the
 * answer (also "none"); inferenceDue says when it is worth asking again. The answer is stored only while the row still
 * has the signature it was computed from: a caller that yielded to other work since it read `row` (the backfill and
 * the bytecodeCompiler condition run in time slices) never writes an inference over a newer analysis.
 */
export function inferCompiler(row: CodeRow): Compiler | null {
  return drain(inferSteps(row));
}

/**
 * inferCompiler in steps, awaiting `pace()` between them (util/async.ts pacer): one code with thousands of near twins
 * is a few hundred milliseconds of similarity checks, which then never hold the event loop in one piece.
 */
export function inferCompilerPaced(row: CodeRow, pace: () => Promise<boolean>): Promise<Compiler | null> {
  return drainPaced(inferSteps(row), pace);
}

function* inferSteps(row: CodeRow): Steps<Compiler | null> {
  const sig = blobToSig(row.minhash);
  const me = sig && !isEphemeral(row) ? { id: row.id, sig, stale: false } : null;
  if (me) inFlight.add(me);
  try {
    let found: { compiler: string; version: string; from: string; similarity: number } | null = null;
    if (sig) {
      const { list } = yield* similarSteps(row, INFER_MIN, { exactLimit: 200 });
      for (const s of list) {
        yield;
        const other = getCodeById(s.id);
        if (!other) continue;
        const meta = other.meta_version && (other.meta_compiler === 'solc' || other.meta_compiler === 'vyper') ? { compiler: other.meta_compiler, version: xyz(other.meta_version) ?? other.meta_version } : null;
        // a verified twin is indexed by definition; a metadata version counts only for code indexed contracts run
        const v = meta ? (isIndexedCode(other.code_hash) ? meta : null) : verifiedCompiler(other.code_hash);
        if (v) {
          found = { ...v, from: other.code_hash, similarity: Math.round(s.similarity * 1000) / 1000 };
          break;
        }
      }
    }
    // an in-memory code (an example that is not indexed) is never written; nor an answer a new reference made stale
    if (!isEphemeral(row) && !me?.stale)
      stmt('UPDATE bytecode_code SET inferred_compiler = ?, inferred_version = ?, inferred_from = ?, inferred_similarity = ?, inferred_at = ? WHERE id = ? AND minhash IS ?').run(
        found?.compiler ?? null,
        found?.version ?? null,
        found?.from ?? null,
        found?.similarity ?? null,
        now(),
        row.id,
        row.minhash,
      );
    return found ? { compiler: found.compiler as 'solc' | 'vyper', version: found.version, source: 'inferred', similarity: found.similarity, from: found.from } : null;
  } finally {
    if (me) inFlight.delete(me);
  }
}

/** Does a compiler answer satisfy 'vyper' + range? */
export const compilerMatches = (c: Compiler | null, kind: 'solc' | 'vyper', range: string): boolean => !!c && c.compiler === kind && !!c.version && satisfies(c.version, range);

/** A verified (preferred) or any indexed contract running this code on one of the chains, for display. */
export function exampleAddress(codeHash: string, chains: number[]): { chainId: number; address: string; name: string | null; verified: boolean } | null {
  let any: { chainId: number; address: string; name: string | null; verified: boolean } | null = null;
  for (const c of chains) {
    const addrs = addressesWithCode(c, [codeHash])
      .map((x) => x.address)
      .sort()
      .slice(0, 200);
    const rows = contractsByAddress<{ address: string; name: string | null; verified: number | null }>(c, addrs, 'address, name, verified');
    const r = rows.sort((x, y) => (y.verified ?? 0) - (x.verified ?? 0) || (x.address < y.address ? -1 : 1))[0];
    if (!r) continue;
    const hit = { chainId: c, address: r.address, name: r.name, verified: r.verified === 1 };
    if (hit.verified) return hit;
    any ??= hit;
  }
  return any;
}

/**
 * What the bytecode conditions cannot judge on a chain yet:
 *   unanalyzed  contracts with an indexed code hash whose code is not analyzed (and whose address no check settled):
 *               a real gap, matches among them would be missing (the conditions report the list as partial)
 *   unchecked   fetched contracts the index recorded without code that no check has settled: no code (an EOA, a
 *               self-destructed contract) or a failed code fetch. The index itself treats them as code-less; the
 *               conditions say so in a warning, and the backfill's schedule checks them
 *   stale       analyzed codes that contracts on this chain run, made by an older ANALYZER_VERSION, until the backfill
 *               re-analyzes them from their stored code (a warning: their selectors, for one, may be incomplete)
 */
export function coverage(chainId: number): { unanalyzed: number; unchecked: number; stale: number } {
  // codes on this chain analyzed by an older analyzer (re-analyzed from their stored code by the backfill: no RPC)
  const stale = (
    stmt(
      `SELECT COUNT(*) n FROM bytecode_code b WHERE b.version < ? AND (EXISTS (SELECT 1 FROM contracts c WHERE c.chain_id = ? AND c.code_hash = b.code_hash)
         OR EXISTS (SELECT 1 FROM bytecode_addresses a WHERE a.code_hash = b.code_hash AND a.chain_id = ? AND a.status = 'mismatch'))`,
    ).get(ANALYZER_VERSION, chainId, chainId) as { n: number }
  ).n;
  const r = stmt(
    `SELECT COALESCE(SUM(c.code_hash IS NOT NULL), 0) AS unanalyzed, COALESCE(SUM(c.code_hash IS NULL), 0) AS unchecked FROM contracts c
     WHERE c.chain_id = ? AND (c.code_hash IS NOT NULL OR c.status NOT IN ('queued', 'fetching'))
       AND (c.code_hash IS NULL OR NOT EXISTS (SELECT 1 FROM bytecode_code b WHERE b.code_hash = c.code_hash))
       AND NOT EXISTS (SELECT 1 FROM bytecode_addresses a WHERE a.chain_id = c.chain_id AND a.address = c.address AND a.status IN ${SETTLED_SQL})`,
  ).get(chainId) as { unanalyzed: number; unchecked: number };
  return { unanalyzed: Number(r.unanalyzed), unchecked: Number(r.unchecked), stale };
}

/**
 * Indexed contracts on a chain whose code:* rows in the core features table are not written yet: fetched contracts
 * with an indexed code hash that no check settled (the code analyzer never linked them, e.g. they were fetched before
 * this feature was installed, or the backfill's own check failed). Their code may be analyzed already (a clone's
 * implementation was), but the rows are written per address, so a code:* search cannot see them until the backfill
 * links them.
 */
export function unlinkedCount(chainId: number): number {
  return Number(
    (
      stmt(
        `SELECT COUNT(*) n FROM contracts c WHERE c.chain_id = ? AND c.code_hash IS NOT NULL AND c.status NOT IN ('queued', 'fetching')
           AND NOT EXISTS (SELECT 1 FROM bytecode_addresses a WHERE a.chain_id = c.chain_id AND a.address = c.address AND a.status IN ${SETTLED_SQL})`,
      ).get(chainId) as { n: number }
    ).n,
  );
}

/** The code:* features this feature writes (opcode flags, and compilers from metadata): code:<flag>, code:solc:x.y.z, code:vyper:x.y.z. */
export const isOwnCodeFeature = (f: string): boolean => /^code:(solc|vyper):\d+\.\d+\.\d+$/.test(f) || FLAGS.some((x) => f === `code:${x}`);

/**
 * The core's CodeAnalyzer.coverage hook: when a query's features name code:* entries this feature writes, how many
 * indexed contracts on the chain have none written yet (unlinkedCount), with what to do about it. Null when none of
 * the features is this feature's, or every contract is linked.
 */
export function featureCoverage(chainId: number, features: string[]): { pending: number; message: string } | null {
  const ours = features.filter(isOwnCodeFeature);
  if (!ours.length) return null;
  const pending = unlinkedCount(chainId);
  if (!pending) return null;
  const chain = CHAINS.find((c) => c.id === chainId)?.name ?? `chain ${chainId}`;
  return {
    pending,
    message: `Code features: ${pending} indexed contract(s) on ${chain} are not checked by the bytecode feature yet, so their ${ours.join(', ')} rows are not written yet and matches among them may be missing. ${BACKFILL_HINT}`,
  };
}

/** How to complete the analysis, for messages people read in the web app, the API and the CLI. */
export const BACKFILL_HINT = 'Start the bytecode backfill on the Index page (#/index, job bytecode:backfill), with POST /api/bytecode/backfill, or with "bytecode backfill" on the CLI.';
