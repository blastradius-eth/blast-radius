import type { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { fingerprintOf, normalizedTextHash } from '../analyze/source.ts';
import { redact } from '../config.ts';
import { disableOwner, disabledOwners, migrations, ownerOf, registerMigration } from '../core/registry.ts';
import { log } from '../util/log.ts';

/**
 * Schema migrations. openDb() applies the base schema (idempotent CREATE ... IF NOT EXISTS) and then every registered
 * migration not yet recorded in schema_migrations, in id order, each in its own transaction:
 *   BEGIN IMMEDIATE; re-check schema_migrations; up(db); INSERT INTO schema_migrations; COMMIT
 * so two processes opening the same file never apply one twice. Ids sort lexicographically: the core owns
 * '000-'..'099-', features use '100-' and up (include your feature's name: '120-alerts-tables').
 *
 * A failing core migration aborts openDb(). A failing feature migration is rolled back, logged loudly, and its
 * feature is disabled for this process (every registration it made is removed), so the core keeps working.
 * Migrations registered after the database is open (a feature loaded late) are applied by runMigrations().
 *
 * up() must not BEGIN/COMMIT itself and cannot run statements that are illegal in a transaction (VACUUM).
 */

let attached: DatabaseSync | null = null;

/** Called by openDb()/closeDb(): the database runMigrations() works on when it is called without one. */
export function attachMigrationsDb(db: DatabaseSync | null): void {
  attached = db;
}

export function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, owner TEXT NOT NULL DEFAULT 'core') WITHOUT ROWID");
}

export function appliedMigrations(db: DatabaseSync | null = attached): { id: string; applied_at: number; owner: string }[] {
  if (!db) return [];
  ensureMigrationsTable(db);
  return db.prepare('SELECT id, applied_at, owner FROM schema_migrations ORDER BY id').all() as { id: string; applied_at: number; owner: string }[];
}

/** Run fn in a transaction: BEGIN IMMEDIATE when none is open, a savepoint inside one. */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    db.exec('SAVEPOINT blast_tx');
    try {
      const out = fn();
      db.exec('RELEASE blast_tx');
      return out;
    } catch (e) {
      db.exec('ROLLBACK TO blast_tx');
      db.exec('RELEASE blast_tx');
      throw e;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * Apply every registered migration not yet applied to `db` (default: the database openDb() opened; none open means
 * nothing to do, openDb() will apply them). Returns the ids applied now.
 */
export function runMigrations(db: DatabaseSync | null = attached): string[] {
  if (!db) return [];
  ensureMigrationsTable(db);
  const done = new Set((db.prepare('SELECT id FROM schema_migrations').all() as { id: string }[]).map((r) => r.id));
  const applied: string[] = [];
  for (const m of migrations()) {
    if (done.has(m.id)) continue;
    const owner = ownerOf(m);
    if (disabledOwners().has(owner)) continue;
    try {
      const ran = inTransaction(db, () => {
        if (db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(m.id)) return false; // another process got there first
        m.up(db);
        db.prepare('INSERT INTO schema_migrations(id, applied_at, owner) VALUES (?, ?, ?)').run(m.id, Math.floor(Date.now() / 1000), owner);
        return true;
      });
      if (ran) applied.push(m.id);
    } catch (e) {
      const msg = redact(e instanceof Error ? e.message : e);
      if (owner === 'core') throw new Error(`core migration ${m.id} failed: ${msg}`);
      const removed = disableOwner(owner, `migration ${m.id} failed: ${msg}`);
      log.error(`MIGRATION ${m.id} OF ${owner} FAILED and was rolled back; ${owner} is disabled (${removed} registrations removed): ${msg}`);
    }
  }
  if (applied.length) log.info(`migrations applied: ${applied.join(', ')}`);
  return applied;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** ALTER TABLE ... ADD COLUMN unless the column exists. Returns true when it was added. Safe to call in every up(). */
export function addColumnIfMissing(db: DatabaseSync, table: string, column: string, decl: string): boolean {
  if (!IDENT.test(table) || !IDENT.test(column)) throw new Error(`addColumnIfMissing: bad identifier ${JSON.stringify(table)}.${JSON.stringify(column)}`);
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.length) throw new Error(`addColumnIfMissing: no table ${table}`);
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  return true;
}

/**
 * Discovery cursors used to be per language ('blockscout:vyper'); they are per chain now ('blockscout:1:vyper').
 * Move legacy rows to the Ethereum names. Idempotent: a no-op once no legacy row is left, and when both names
 * exist (an older process wrote the legacy one after a rename) the most recently updated value wins.
 */
export function migrateLegacyCursors(d: DatabaseSync): number {
  const legacy = d.prepare("SELECT name FROM cursors WHERE name IN ('blockscout:vyper', 'blockscout:solidity', 'blockscout:yul')").all() as { name: string }[];
  if (!legacy.length) return 0;
  inTransaction(d, () => {
    for (const { name } of legacy) {
      const renamed = `blockscout:1:${name.slice('blockscout:'.length)}`;
      d.prepare(
        `INSERT INTO cursors(name, value, updated_at) SELECT ?, value, updated_at FROM cursors WHERE name = ?
         ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE excluded.updated_at >= cursors.updated_at`,
      ).run(renamed, name);
      d.prepare('DELETE FROM cursors WHERE name = ?').run(name);
    }
  });
  return legacy.length;
}

/* Core migrations. The base schema (db.ts) stays idempotent DDL; changes to existing data or new core tables go here. */

registerMigration({
  id: '001-chain-cursors',
  up: (db) => {
    migrateLegacyCursors(db);
  },
});

registerMigration({
  id: '002-contracts-queue-index',
  up: (db) => db.exec('CREATE INDEX IF NOT EXISTS contracts_queue ON contracts(status, priority DESC, discovered_at)'),
});

registerMigration({
  id: '003-jobs',
  up: (db) =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        key TEXT NOT NULL,
        params TEXT NOT NULL,
        status TEXT NOT NULL,                    -- queued | running | done | failed | cancelled
        progress TEXT NOT NULL DEFAULT '{}',     -- {"done":n,"total":n|null,"note":s|null}
        log TEXT NOT NULL DEFAULT '[]',          -- JSON array, the last 200 lines
        result TEXT,                             -- JSON
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        runner_id TEXT,                          -- the process that owns a queued/running job
        heartbeat_at INTEGER                     -- refreshed every few seconds while queued/running
      );
      CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created_at DESC);
      CREATE INDEX IF NOT EXISTS jobs_key ON jobs(key, status);
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
    `),
});

registerMigration({
  // The time of the block each valuation was taken at: a 'latest' query reuses a cached value only when that block is
  // recent, never a historical value that happens to have been computed recently.
  id: '004-valuations-block-ts',
  up: (db) => {
    addColumnIfMissing(db, 'valuations', 'block_ts', 'INTEGER');
    db.exec(
      `UPDATE valuations SET block_ts = (SELECT CAST(v AS INTEGER) FROM kv WHERE k = 'blockts:' || valuations.chain_id || ':' || valuations.block)
       WHERE block_ts IS NULL`,
    );
  },
});

registerMigration({
  // Queue claims: a fetcher marks the rows it works on 'fetching' (claimed_at = when), so concurrent fetchers (jobs,
  // CLI runs, other processes) never fetch the same row twice. Factory scans are claimed the same way.
  id: '005-work-claims',
  up: (db) => {
    addColumnIfMissing(db, 'contracts', 'claimed_at', 'INTEGER');
    addColumnIfMissing(db, 'factory_scans', 'claimed_at', 'INTEGER');
  },
});

registerMigration({
  // What each valuation adapter answered, per (chain, address, block, adapter): every view (query results, the
  // contract drawer, CLI value, /api/index) merges the same cached answers.
  id: '006-valuation-extras',
  up: (db) =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS valuation_extras (
        chain_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        block INTEGER NOT NULL,
        adapter TEXT NOT NULL,
        assets TEXT NOT NULL,                    -- JSON [{symbol, amount, usd, token?, source?}]
        computed_at INTEGER NOT NULL,
        PRIMARY KEY (chain_id, address, block, adapter)
      ) WITHOUT ROWID;
    `),
});

registerMigration({
  // Browser sessions: the cookie holds a random id (only its sha256 is stored), never the token itself.
  id: '007-sessions',
  up: (db) =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id_hash TEXT PRIMARY KEY,                -- sha256 of the cookie value
        token_hash TEXT NOT NULL,                -- sha256 of the token signed in with (rotating the token ends the session)
        admin INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
    `),
});

registerMigration({
  // Stored query results, brotli-compressed (results_br; results is '' then), with their size for the storage cap.
  id: '008-commitments-compact',
  up: (db) => {
    addColumnIfMissing(db, 'commitments', 'results_br', 'BLOB');
    addColumnIfMissing(db, 'commitments', 'stored_bytes', 'INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS commitments_created ON commitments(created_at)');
  },
});

registerMigration({
  // The value rules and price sources each cached valuation was computed under (src/value/valuation.ts VALUE_RULES,
  // isCurrentValuation): a cached value is reused only while it is current. Rows from before are v0.1's (own supply
  // priced by DefiLlama only), so they are marked rules 1 and valued again on the next query that needs them. A row
  // inserted without these columns (outside the core) counted as rules 2 with its price sources not recorded (since
  // 011 its rules are NULL: not recorded).
  id: '009-valuations-rules',
  up: (db) => {
    const added = addColumnIfMissing(db, 'valuations', 'rules', 'INTEGER NOT NULL DEFAULT 2');
    addColumnIfMissing(db, 'valuations', 'price_sources', 'TEXT');
    if (added) db.exec('UPDATE valuations SET rules = 1');
  },
});

registerMigration({
  // DefiLlama price cache: keys from before multi-chain ('price:hist:<ts>:<address>', 'price:now:...') are never read
  // again, and misses were stored as JSON null, which kvGet cannot tell from "never asked" (so they were asked again
  // every time): they become {"miss": 1}.
  id: '010-kv-price-cache',
  up: (db) => {
    db.exec(`DELETE FROM kv WHERE (k >= 'price:hist:' AND k < 'price:hist;') OR (k >= 'price:now:' AND k < 'price:now;')`);
    db.exec(`UPDATE kv SET v = '{"miss":1}' WHERE k >= 'price:' AND k < 'price;' AND v = 'null'`);
  },
});

/**
 * Make valuations.rules nullable, NULL meaning "not recorded". 009 added it as NOT NULL DEFAULT 2, so a row written
 * outside the core without the column (fixtures, tools) took rules 2 and would turn stale at the first rule bump; with
 * NULL it is taken as it is (isCurrentValuation), as before. Recorded values are kept as they are: rows the core cached
 * under rules 2 stay rules 2, so value rules 3 (src/value/valuation.ts VALUE_RULES: a read that got no answer is never
 * cached as zero) values them again. Idempotent: nothing to do once the column is nullable.
 */
export function rulesNullable(db: DatabaseSync): boolean {
  const col = (db.prepare('PRAGMA table_info(valuations)').all() as { name: string; notnull: number; dflt_value: string | null }[]).find((c) => c.name === 'rules');
  if (!col) return addColumnIfMissing(db, 'valuations', 'rules', 'INTEGER');
  if (!col.notnull && col.dflt_value === null) return false;
  db.exec('ALTER TABLE valuations RENAME COLUMN rules TO rules_v009');
  db.exec('ALTER TABLE valuations ADD COLUMN rules INTEGER');
  db.exec('UPDATE valuations SET rules = rules_v009');
  db.exec('ALTER TABLE valuations DROP COLUMN rules_v009');
  return true;
}

registerMigration({
  // Value rules 3 (src/value/valuation.ts VALUE_RULES) values every row cached under rules 2 again: those could hold
  // balance and supply reads the RPC dropped as zeros (TIME and the Vyper 2023 victims at $0 in the replays). This
  // migration keeps rows written outside the core current across that bump: their rules become NULL (not recorded).
  id: '011-valuations-rules-nullable',
  up: (db) => {
    rulesNullable(db);
  },
});

registerMigration({
  // Sourcify answers (src/sources/sourcify.ts), one row per (chain, address), so no contract is fetched twice: a verified
  // answer is permanent (a later call fetches only fields not held yet), a 404 is asked again only after
  // BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS. Source files, the ABI and signatures live in blobs (stored once, by content).
  id: '015-sourcify-cache',
  up: (db) =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS sourcify_contracts (
        chain_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        status TEXT NOT NULL,                    -- verified | not_found | error
        match TEXT,                              -- exact_match | match (verified only)
        creation_match TEXT,
        runtime_match TEXT,
        match_id TEXT,
        verified_at TEXT,
        fields TEXT NOT NULL DEFAULT '[]',       -- JSON: the optional fields held (sources, abi, compilation, deployment, proxyResolution, signatures)
        compilation TEXT,                        -- JSON {language, compiler, compilerVersion, name, fullyQualifiedName, compilerSettings}
        deployment TEXT,                         -- JSON {transactionHash, blockNumber, transactionIndex, deployer}
        proxy TEXT,                              -- JSON {isProxy, proxyType, implementations}
        sources TEXT,                            -- JSON {path: blob hash}
        abi_hash TEXT,                           -- blob hash of the ABI (JSON)
        signatures_hash TEXT,                    -- blob hash of the signatures (JSON)
        fetched_at INTEGER NOT NULL,             -- when Sourcify last answered for this contract
        error TEXT,                              -- an answer over BLAST_SOURCIFY_MAX_BYTES (those fields are not asked for again for a day)
        error_fields TEXT,
        error_at INTEGER,
        PRIMARY KEY (chain_id, address)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS sourcify_contracts_status ON sourcify_contracts(status, fetched_at);
    `),
});

registerMigration({
  // Where a contract's verified source came from: 'etherscan', or 'sourcify' with Sourcify's match level
  // (exact_match | match) in source_match. NULL on rows stored before this migration (all from Etherscan) and on rows
  // without verified source.
  id: '016-sourcify-source-origin',
  up: (db) => {
    addColumnIfMissing(db, 'contracts', 'source_origin', 'TEXT');
    addColumnIfMissing(db, 'contracts', 'source_match', 'TEXT');
  },
});

registerMigration({
  // What a contract's source still waits for (src/ingest/sourcify.ts): 'sourcify-pending' (Etherscan has no verified
  // source and Sourcify could not be asked: its daily budget, its breaker, the network; a later fetch asks it) or
  // 'etherscan-error' (the source came from Sourcify because Etherscan failed: fetch --retry-errors asks Etherscan
  // again). NULL otherwise.
  id: '017-sourcify-source-check',
  up: (db) => {
    addColumnIfMissing(db, 'contracts', 'source_check', 'TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS contracts_source_check ON contracts(chain_id, source_check) WHERE source_check IS NOT NULL');
  },
});

registerMigration({
  // Contracts stored 'unverified' before the Sourcify fallback existed never had a Sourcify check: they are marked as
  // waiting for one (source_check 'sourcify-pending'), so each fetch run asks Sourcify about up to RECHECK_PER_RUN of
  // them within its background budget (src/ingest/fetch.ts sourcifyRecheck). Only rows with code: an address without
  // code has nothing to verify.
  id: '018-sourcify-recheck-unverified',
  up: (db) => {
    db.exec(`UPDATE contracts SET source_check = 'sourcify-pending' WHERE status = 'unverified' AND (verified IS NULL OR verified = 0) AND code_size > 0 AND source_check IS NULL`);
  },
});

registerMigration({
  // Reads a valuation got an answer for, per (chain, address, block), while some other read of that address did not
  // (src/value/valuation.ts): a later pass at the same block asks only for the missing reads. Raw chain state at a
  // fixed block never changes, so an answered read is never asked again. Deleted once the value is complete (and by
  // prune-caches after a week).
  id: '019-valuation-reads',
  up: (db) =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS valuation_reads (
        chain_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        block INTEGER NOT NULL,
        block_ts INTEGER,                        -- the block's time ('latest' plans reuse recent blocks)
        reads TEXT NOT NULL,                     -- JSON {b?: native balance, t?: {token: balanceOf}, s?: totalSupply}, hex uints
        computed_at INTEGER NOT NULL,
        PRIMARY KEY (chain_id, address, block)
      ) WITHOUT ROWID;
    `),
});

registerMigration({
  // A verified contract whose runtime code could not be read was stored with code_size 0 and no code_hash, exactly
  // like an address without code, and nothing read it again. Code that was never read is unknown (code_size NULL): the
  // fetch run's code re-read (src/ingest/fetch.ts codeRecheck) reads it again. A contract that really has no code any
  // more (self-destructed) reads as 0 bytes again and keeps that.
  id: '020-unknown-code-size',
  up: (db) => {
    db.exec(`UPDATE contracts SET code_size = NULL WHERE status = 'fetched' AND code_hash IS NULL AND code_size = 0`);
    db.exec(`CREATE INDEX IF NOT EXISTS contracts_code_unknown ON contracts(chain_id) WHERE code_size IS NULL AND status = 'fetched'`);
  },
});

/**
 * Fill contracts.source_fingerprint for every row with verified source, from its stored files (no network): one pass
 * per distinct sources_hash (rows with equal sources_hash hold the same files), each blob read once. A set with a
 * missing blob is left NULL (sources_hash still matches it). Returns how many source sets were fingerprinted.
 */
export function fillSourceFingerprints(db: DatabaseSync): number {
  const textHash = new Map<string, string | null>();
  const blob = db.prepare('SELECT data FROM blobs WHERE hash = ?');
  const hashOf = (h: string): string | null => {
    if (textHash.has(h)) return textHash.get(h)!;
    const row = blob.get(h) as { data: Uint8Array } | undefined;
    let out: string | null = null;
    if (row) {
      try {
        out = normalizedTextHash(zlib.brotliDecompressSync(row.data).toString('utf8'));
      } catch {
        out = null;
      }
    }
    textHash.set(h, out);
    return out;
  };
  const files = db.prepare("SELECT path, hash FROM files WHERE chain_id = ? AND address = ? AND hash != ''");
  const put = db.prepare('UPDATE contracts SET source_fingerprint = ? WHERE sources_hash = ?');
  let n = 0;
  // One row per set that still holds its files (a clone stored over a verified row keeps its old sources_hash but
  // not its files: it must not stand for the set).
  for (const set of db
    .prepare(
      `SELECT c.sources_hash, c.chain_id, c.address FROM contracts c
       WHERE c.sources_hash IS NOT NULL AND c.source_fingerprint IS NULL
         AND EXISTS (SELECT 1 FROM files f WHERE f.chain_id = c.chain_id AND f.address = c.address AND f.hash != '')
       GROUP BY c.sources_hash`,
    )
    .all() as {
    sources_hash: string;
    chain_id: number;
    address: string;
  }[]) {
    const list = (files.all(set.chain_id, set.address) as { path: string; hash: string }[]).map((f) => ({ path: f.path, textHash: hashOf(f.hash) }));
    if (!list.length || list.some((f) => f.textHash === null)) continue;
    const fp = fingerprintOf(list as { path: string; textHash: string }[]);
    if (!fp) continue;
    put.run(fp, set.sources_hash);
    n++;
  }
  return n;
}

registerMigration({
  // A fingerprint of verified source that is the same whichever service served the files (src/analyze/source.ts
  // sourceFingerprint): Etherscan serves web-form verifications with CRLF line endings and Sourcify the same files
  // with LF, so their sources_hash never matched (6,183 of 7,019 verified Vyper rows hold a CRLF file). sources_hash
  // stays byte-exact (exports call equal values "identical source"); query-by-example and the drawer also match on
  // this. Filled for existing rows from their stored files, no network: about 2,200 source sets, a few seconds.
  id: '021-source-fingerprint',
  up: (db) => {
    addColumnIfMissing(db, 'contracts', 'source_fingerprint', 'TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS contracts_fingerprint ON contracts(chain_id, source_fingerprint) WHERE source_fingerprint IS NOT NULL');
    fillSourceFingerprints(db);
  },
});
