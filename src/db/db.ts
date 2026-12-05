import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { DB_PATH, ROOT } from '../config.ts';
import { attachMigrationsDb, inTransaction, migrateLegacyCursors, runMigrations } from './migrations.ts';

// Moved to migrations.ts (core migration '001-chain-cursors'); re-exported for existing callers.
export { migrateLegacyCursors };

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS contracts (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',      -- queued | fetched | unverified | error
  priority INTEGER NOT NULL DEFAULT 0,
  discovered_via TEXT NOT NULL DEFAULT '',
  discovered_at INTEGER NOT NULL,
  fetched_at INTEGER,
  code_hash TEXT,
  code_size INTEGER,
  proxy_kind TEXT,                             -- eip1167 | eip1967 | beacon | etherscan
  implementation TEXT,
  verified INTEGER,
  name TEXT,
  language TEXT,                               -- solidity | vyper
  compiler_raw TEXT,
  compiler_version TEXT,
  optimization INTEGER,
  runs INTEGER,
  evm_version TEXT,
  license TEXT,
  sources_hash TEXT,
  file_count INTEGER,
  security_contact TEXT,
  is_factory INTEGER NOT NULL DEFAULT 0,
  hint_balance_wei TEXT,
  error TEXT,
  PRIMARY KEY (chain_id, address)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS contracts_status ON contracts(chain_id, status, priority DESC);
CREATE INDEX IF NOT EXISTS contracts_impl ON contracts(chain_id, implementation);
CREATE INDEX IF NOT EXISTS contracts_code ON contracts(chain_id, code_hash);
CREATE INDEX IF NOT EXISTS contracts_compiler ON contracts(language, compiler_version);
CREATE INDEX IF NOT EXISTS contracts_sources ON contracts(sources_hash);
CREATE INDEX IF NOT EXISTS contracts_factory ON contracts(is_factory);

CREATE TABLE IF NOT EXISTS blobs (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  data BLOB NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS files (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  lib TEXT,
  lib_file TEXT,
  lib_version TEXT,
  PRIMARY KEY (chain_id, address, path)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS files_lib ON files(lib, lib_file, lib_version);
CREATE INDEX IF NOT EXISTS files_hash ON files(hash);

CREATE TABLE IF NOT EXISTS features (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  feature TEXT NOT NULL,
  PRIMARY KEY (chain_id, address, feature)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS features_feature ON features(feature, chain_id);

CREATE TABLE IF NOT EXISTS deployments (
  chain_id INTEGER NOT NULL,
  child TEXT NOT NULL,
  factory TEXT NOT NULL,
  block INTEGER,
  PRIMARY KEY (chain_id, child)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS deployments_factory ON deployments(chain_id, factory);

CREATE TABLE IF NOT EXISTS factory_scans (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  scanned_at INTEGER NOT NULL,
  to_block INTEGER,
  children INTEGER,
  PRIMARY KEY (chain_id, address)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS valuations (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  block INTEGER NOT NULL,
  held_usd REAL NOT NULL,
  token_usd REAL NOT NULL DEFAULT 0,
  assets TEXT NOT NULL,
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, address, block)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cursors (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS commitments (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  query TEXT NOT NULL,
  block INTEGER,
  count INTEGER NOT NULL,
  total_usd REAL NOT NULL,
  list_hash TEXT NOT NULL,
  results TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS replays (
  id TEXT PRIMARY KEY,
  ran_at INTEGER NOT NULL,
  report TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID;
`;

export type ContractRow = {
  chain_id: number;
  address: string;
  status: string;
  priority: number;
  discovered_via: string;
  discovered_at: number;
  fetched_at: number | null;
  code_hash: string | null;
  code_size: number | null;
  proxy_kind: string | null;
  implementation: string | null;
  verified: number | null;
  name: string | null;
  language: string | null;
  compiler_raw: string | null;
  compiler_version: string | null;
  optimization: number | null;
  runs: number | null;
  evm_version: string | null;
  license: string | null;
  sources_hash: string | null;
  file_count: number | null;
  security_contact: string | null;
  is_factory: number;
  hint_balance_wei: string | null;
  error: string | null;
  /** Migration 016: 'etherscan' | 'sourcify' for rows with verified source (NULL on rows stored before it). */
  source_origin?: string | null;
  /** Migration 016: Sourcify's match level ('exact_match' | 'match') when source_origin is 'sourcify'. */
  source_match?: string | null;
  /** Migration 017: what the source still waits for, 'sourcify-pending' | 'etherscan-error' (src/ingest/sourcify.ts), or NULL. */
  source_check?: string | null;
  /**
   * Migration 021: the verified source's fingerprint, the same whichever service served the files (line endings,
   * trailing whitespace, the explorer header and a single file's name do not count; src/analyze/source.ts).
   */
  source_fingerprint?: string | null;
};

let db: DatabaseSync | null = null;
const stmtCache = new Map<string, StatementSync>();
/** How many times a database was opened in this process, so changeKey() never mistakes one database for another. */
let opened = 0;

/**
 * Under the test runner (node --test sets NODE_TEST_CONTEXT) refuse to open anything inside the repo's data/
 * directory: that is the live index. Tests must point BLAST_DB at a temp file before loading config.
 */
export function guardLiveIndex(file: string) {
  if (!process.env.NODE_TEST_CONTEXT) return;
  const live = path.join(ROOT, 'data');
  const abs = path.resolve(file);
  if (abs === live || abs.startsWith(live + path.sep)) throw new Error(`Refusing to open ${abs} under the test runner: tests must use a temp database (set BLAST_DB first).`);
}

/**
 * Open (once per process) the index database: apply the base schema, then every registered migration not yet
 * applied (src/db/migrations.ts). Load features (src/core/features.ts loadFeatures) before calling this, so their
 * migrations run too; migrations registered later are applied by runMigrations().
 */
export function openDb(file = DB_PATH): DatabaseSync {
  if (db) return db;
  guardLiveIndex(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.exec(SCHEMA);
  // No REGEXP SQL function on purpose: it would run patterns on the main thread with no time budget. Features match
  // user patterns with scanSources/scanNames (src/query/regex.ts), which run in a worker under a deadline.
  db = d;
  opened++;
  attachMigrationsDb(d);
  try {
    runMigrations(d);
  } catch (e) {
    closeDb();
    throw e;
  }
  // Table statistics for the query planner (ANALYZE where it helps, bounded). Without them SQLite answers
  // "chain_id = ? AND code_hash = ?" by scanning the primary key's chain_id prefix instead of contracts_code:
  // 1.8 ms instead of 0.008 ms per lookup on a 24k-contract index (measured).
  // PRAGMA optimize takes the write lock even when there is nothing to analyze: without a wait, so a process that
  // opens the database while another holds a write transaction (a migration, a backfill batch) never stalls for the
  // whole busy_timeout here. It is retried on the next open.
  try {
    d.exec('PRAGMA busy_timeout = 0; PRAGMA analysis_limit = 1000; PRAGMA optimize = 0x10002;');
  } catch {
    /* busy, or an older SQLite without these pragmas: plans stay as they were */
  } finally {
    d.exec('PRAGMA busy_timeout = 5000');
  }
  return d;
}

/**
 * Make a read-only connection to `file` this thread's database, with no schema and no migrations: for a worker thread
 * that only reads the index the server's thread keeps (src/server/index-counts-worker.ts). openDb() and stmt() use it
 * from then on, so code shared with the server reads through it and can never write.
 */
export function useReadOnlyDb(file: string): DatabaseSync {
  if (db) throw new Error('useReadOnlyDb: a database is already open in this thread');
  guardLiveIndex(file);
  const d = new DatabaseSync(file, { readOnly: true });
  d.exec('PRAGMA busy_timeout = 5000');
  db = d;
  opened++;
  return d;
}

/** Close the database (tests, tools). The next openDb() opens it again. */
export function closeDb(): void {
  stmtCache.clear();
  attachMigrationsDb(null);
  const d = db;
  db = null;
  d?.close();
}

export const isDbOpen = (): boolean => db !== null;

/** Path of the open database file (null when none is open or it is in memory). */
export function dbFile(): string | null {
  if (!db) return null;
  const loc = db.location();
  return loc ? loc : null;
}

/**
 * A token that changes whenever the index may have changed: a write through this process's connection
 * (total_changes()), a commit by another process (PRAGMA data_version), or another database opened (tests, tools).
 * Two one-row reads, no table access.
 */
export function changeKey(): string {
  const writes = (stmt('SELECT total_changes() AS n').get() as { n: number }).n;
  const others = (stmt('PRAGMA data_version').get() as { data_version: number }).data_version;
  return `${opened}:${writes}:${others}`;
}

export function stmt(sql: string): StatementSync {
  const d = openDb();
  let s = stmtCache.get(sql);
  if (!s) {
    s = d.prepare(sql);
    stmtCache.set(sql, s);
  }
  return s;
}

/** Run fn in a write transaction (BEGIN IMMEDIATE), or in a savepoint when a transaction is already open, so tx() nests. */
export function tx<T>(fn: () => T): T {
  return inTransaction(openDb(), fn);
}

export const now = () => Math.floor(Date.now() / 1000);
export const sha256 = (s: string | Uint8Array) => crypto.createHash('sha256').update(s).digest('hex');

/** Store text content once, keyed by its sha256. Returns the hash. */
export function putBlob(content: string): string {
  const hash = sha256(content);
  const exists = stmt('SELECT 1 FROM blobs WHERE hash = ?').get(hash);
  if (!exists) {
    const data = zlib.brotliCompressSync(Buffer.from(content, 'utf8'), {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
    });
    stmt('INSERT OR IGNORE INTO blobs(hash, size, data) VALUES (?, ?, ?)').run(hash, Buffer.byteLength(content), data);
  }
  return hash;
}

export function getBlob(hash: string): string | null {
  const row = stmt('SELECT data FROM blobs WHERE hash = ?').get(hash) as { data: Uint8Array } | undefined;
  if (!row) return null;
  return zlib.brotliDecompressSync(row.data).toString('utf8');
}

export function getCursor(name: string): string | null {
  const r = stmt('SELECT value FROM cursors WHERE name = ?').get(name) as { value: string } | undefined;
  return r?.value ?? null;
}
export function setCursor(name: string, value: string) {
  stmt('INSERT INTO cursors(name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(
    name,
    value,
    now(),
  );
}

export function kvGet<T>(k: string): T | null {
  const r = stmt('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined;
  return r ? (JSON.parse(r.v) as T) : null;
}
export function kvSet(k: string, v: unknown) {
  stmt('INSERT INTO kv(k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at').run(k, JSON.stringify(v), now());
}

/**
 * Add an address to the index (or append a discovery tag to an existing one).
 * New addresses start as 'queued' and are picked up by the fetcher in priority order.
 */
export function enqueue(chainId: number, address: string, via: string, priority = 0, hintBalanceWei?: string | null): boolean {
  const addr = address.toLowerCase();
  const existing = stmt('SELECT discovered_via, priority FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, addr) as
    | { discovered_via: string; priority: number }
    | undefined;
  if (existing) {
    const tags = new Set(existing.discovered_via.split(' ').filter(Boolean));
    const before = tags.size;
    tags.add(via);
    if (tags.size !== before || priority > existing.priority || hintBalanceWei) {
      stmt('UPDATE contracts SET discovered_via = ?, priority = MAX(priority, ?), hint_balance_wei = COALESCE(?, hint_balance_wei) WHERE chain_id = ? AND address = ?').run(
        [...tags].join(' '),
        priority,
        hintBalanceWei ?? null,
        chainId,
        addr,
      );
    }
    return false;
  }
  stmt('INSERT INTO contracts(chain_id, address, status, priority, discovered_via, discovered_at, hint_balance_wei) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    chainId,
    addr,
    'queued',
    priority,
    via,
    now(),
    hintBalanceWei ?? null,
  );
  return true;
}

export function getContract(chainId: number, address: string): ContractRow | undefined {
  return stmt('SELECT * FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, address.toLowerCase()) as ContractRow | undefined;
}
