/**
 * search-ux storage: saved searches (search_ux_saved) and the run index (search_ux_runs).
 *
 * search_ux_runs is a derived cache of the core commitments table: one small row per stored query result (id, time,
 * label, chains, blocks, counts, value, summary, search key), so listing runs never parses the multi-megabyte result
 * JSON. syncRuns() brings it up to date (new commitments added, newest first; deleted ones dropped) and links each new
 * run to the saved searches with the same search key.
 *
 * Indexing one compressed result costs a brotli decompression and a JSON parse (a few ms for a 5,000-row list), and
 * after an install or an upgrade every stored result needs it. So it never runs unbounded on a server's event loop:
 * a read indexes the newest commitments for at most `readSliceMs`, wakes the background indexer (the
 * search-ux:runs-index service, server only) when more are waiting, and answers with `pending`, the number of stored
 * runs not indexed yet. A run asked for by id is indexed on demand. The CLI indexes everything first (indexAllRuns).
 */
import zlib from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { httpError, type Migration } from '../../core/registry.ts';
import { canonicalJson, type Query } from '../../query/engine.ts';
import { now, stmt, tx } from '../../db/db.ts';
import { addColumnIfMissing } from '../../db/migrations.ts';
import { chainsOf, cleanQuery, queryKey, summarize } from './query.ts';

export const MIGRATIONS: Migration[] = [
  {
    id: '180-search-ux-saved',
    up: (db: DatabaseSync) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS search_ux_saved (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          query TEXT NOT NULL,                 -- canonical JSON of the cleaned query
          query_key TEXT NOT NULL,             -- queryKey(query): runs with the same key are runs of this search
          notes TEXT NOT NULL DEFAULT '',
          pinned INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_run_id TEXT,                    -- commitment id of the latest run
          last_run_at INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS search_ux_saved_name ON search_ux_saved(name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS search_ux_saved_order ON search_ux_saved(pinned DESC, updated_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS search_ux_saved_key ON search_ux_saved(query_key);
      `),
  },
  {
    id: '181-search-ux-runs',
    up: (db: DatabaseSync) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS search_ux_runs (
          id TEXT PRIMARY KEY,                 -- commitment id
          created_at INTEGER NOT NULL,
          version INTEGER NOT NULL,            -- commitment format: 1 (Ethereum only) or 2
          label TEXT,
          chains TEXT NOT NULL,                -- JSON [chainId, ...]
          blocks TEXT NOT NULL,                -- JSON {"<chainId>": block | null}
          counts TEXT NOT NULL,                -- JSON {sourceMatches, deployments, withValue, returned}
          total_usd REAL NOT NULL,             -- every deployment's value (before the row limit)
          row_count INTEGER NOT NULL,          -- rows in the stored list
          list_hash TEXT NOT NULL,
          query TEXT NOT NULL,                 -- the query JSON as the core stored it
          query_key TEXT NOT NULL,
          summary TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS search_ux_runs_created ON search_ux_runs(created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS search_ux_runs_key ON search_ux_runs(query_key, created_at DESC, id DESC);
      `),
  },
  {
    // Commitment version 3 records whether a list is partial. The run index is a cache of the commitments table:
    // empty it so every run is read again with the new column (saved searches keep their last-run links).
    id: '182-search-ux-runs-partial',
    up: (db: DatabaseSync) => {
      addColumnIfMissing(db, 'search_ux_runs', 'partial', 'INTEGER NOT NULL DEFAULT 0');
      db.exec('DELETE FROM search_ux_runs');
    },
  },
];

/* ------------------------------------------------------------------ runs */

export type Counts = { sourceMatches: number; deployments: number; withValue: number; returned: number };
export type RunMeta = {
  id: string;
  createdAt: number;
  version: number;
  label: string | null;
  chains: number[];
  blocks: Record<string, number | null>;
  /** The first chain's block (single-chain clients). */
  block: number | null;
  counts: Counts;
  totalUsd: number;
  rowCount: number;
  listHash: string;
  summary: string;
  query: Record<string, unknown>;
  queryKey: string;
  /** The list may be missing matches (commitment v3, accepted with allowPartial). */
  partial: boolean;
  /** The previous run of the same search, if any. */
  prevId?: string | null;
};

type RunRow = {
  id: string;
  created_at: number;
  version: number;
  label: string | null;
  chains: string;
  blocks: string;
  counts: string;
  total_usd: number;
  row_count: number;
  list_hash: string;
  query: string;
  query_key: string;
  summary: string;
  partial: number;
};

export const COMMITMENT_ID = /^[0-9a-f]{16}$/;

const parse = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== 'string') return fallback;
  try {
    const v = JSON.parse(s);
    return v === null || v === undefined ? fallback : (v as T);
  } catch {
    return fallback;
  }
};
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Does the commitments table have the compact columns (core migration 008: results_br, brotli-compressed JSON)? */
let compact: boolean | null = null;
function hasCompactColumn(): boolean {
  if (compact) return true;
  compact = (stmt('PRAGMA table_info(commitments)').all() as { name: string }[]).some((c) => c.name === 'results_br');
  return compact;
}

/**
 * The stored {canonical, result} of a commitment, whichever way the core stored it: JSON text in `results`, or (core
 * migration 008) brotli-compressed JSON in `results_br` with `results` empty. null when there is no such commitment.
 */
export function readStored(id: string): { canonical?: unknown; result?: Record<string, unknown> } | null {
  const row = stmt(`SELECT results${hasCompactColumn() ? ', results_br' : ''} FROM commitments WHERE id = ?`).get(id) as { results: unknown; results_br?: Uint8Array | null } | undefined;
  if (!row) return null;
  let text = typeof row.results === 'string' ? row.results : '';
  if (!text && row.results_br) text = zlib.brotliDecompressSync(row.results_br).toString('utf8');
  const v = JSON.parse(text || '{}');
  return isObj(v) ? (v as { canonical?: unknown; result?: Record<string, unknown> }) : {};
}

type CommitmentHead = { id: string; created_at: number; query: string; block: number | null; count: number; total_usd: number; list_hash: string; text: number };
type Picked = { chains: unknown; blocks: unknown; counts: unknown; version: unknown; partial: unknown };

/** One commitment as a runs row. Works for v1 (Ethereum only, no chains/blocks/version) and v2 results, plain or compressed. */
function metaFromCommitment(id: string): RunRow | null {
  const c = stmt('SELECT id, created_at, query, block, count, total_usd, list_hash, length(results) > 0 AND json_valid(results) AS text FROM commitments WHERE id = ?').get(id) as
    | CommitmentHead
    | undefined;
  if (!c) return null;
  let picked: Picked;
  if (c.text) {
    // Plain JSON: let SQLite pick the few fields out (it parses once per row, far cheaper than JSON.parse in JS).
    const r = stmt(
      `SELECT json_extract(results, '$.result.chains') AS chains, json_extract(results, '$.result.blocks') AS blocks,
         json_extract(results, '$.result.counts') AS counts, json_extract(results, '$.result.commitment.version') AS version,
         json_extract(results, '$.result.partial') AS partial
       FROM commitments WHERE id = ?`,
    ).get(id) as { chains: string | null; blocks: string | null; counts: string | null; version: number | null; partial: number | null };
    picked = { chains: parse(r.chains, null), blocks: parse(r.blocks, null), counts: parse(r.counts, null), version: r.version, partial: r.partial === 1 };
  } else {
    let result: Record<string, unknown> = {};
    try {
      result = readStored(id)?.result ?? {};
    } catch {
      result = {};
    }
    const cm = isObj(result.commitment) ? result.commitment : {};
    picked = { chains: result.chains, blocks: result.blocks, counts: result.counts, version: cm.version, partial: result.partial === true };
  }
  const query = parse<Record<string, unknown>>(c.query, {});
  const q = isObj(query) ? query : {};
  let chains = (Array.isArray(picked.chains) ? picked.chains : []).filter((x): x is number => typeof x === 'number' && Number.isInteger(x));
  if (!chains.length) chains = chainsOf(q as Query);
  const rawBlocks = isObj(picked.blocks) ? picked.blocks : {};
  const blocks: Record<string, number | null> = {};
  for (const ch of chains) {
    const v = rawBlocks[String(ch)];
    blocks[String(ch)] = typeof v === 'number' ? v : v === null ? null : ch === chains[0] ? (c.block ?? null) : null;
  }
  const rc = isObj(picked.counts) ? picked.counts : {};
  const counts: Counts = {
    sourceMatches: num(rc.sourceMatches),
    deployments: num(rc.deployments) || c.count,
    withValue: num(rc.withValue),
    returned: num(rc.returned) || c.count,
  };
  const version = picked.version === 2 ? 2 : typeof picked.version === 'number' && picked.version > 0 ? picked.version : 1;
  return {
    id: c.id,
    created_at: c.created_at,
    version,
    label: typeof q.label === 'string' ? q.label.slice(0, 200) : null,
    chains: JSON.stringify(chains),
    blocks: JSON.stringify(blocks),
    counts: JSON.stringify(counts),
    total_usd: num(c.total_usd),
    row_count: c.count,
    list_hash: c.list_hash,
    query: c.query,
    query_key: queryKey(q),
    summary: summarize(q),
    partial: picked.partial === true ? 1 : 0,
  };
}

const toMeta = (r: RunRow): RunMeta => {
  const chains = parse<number[]>(r.chains, [1]);
  const blocks = parse<Record<string, number | null>>(r.blocks, {});
  return {
    id: r.id,
    createdAt: r.created_at,
    version: r.version,
    label: r.label,
    chains,
    blocks,
    block: blocks[String(chains[0])] ?? null,
    counts: parse<Counts>(r.counts, { sourceMatches: 0, deployments: 0, withValue: 0, returned: 0 }),
    totalUsd: r.total_usd,
    rowCount: r.row_count,
    listHash: r.list_hash,
    summary: r.summary,
    query: parse<Record<string, unknown>>(r.query, {}),
    queryKey: r.query_key,
    partial: r.partial === 1,
  };
};

const RUN_COLS = 'id, created_at, version, label, chains, blocks, counts, total_usd, row_count, list_hash, query, query_key, summary, partial';

/** How long a read may spend indexing new commitments before it answers (tests lower it). */
const RUN_INDEX = { readSliceMs: 50, batch: 32 };
export function configureRunIndex(o: { readSliceMs?: number; batch?: number }): void {
  if (o.readSliceMs !== undefined) RUN_INDEX.readSliceMs = Math.max(0, o.readSliceMs);
  if (o.batch !== undefined) RUN_INDEX.batch = Math.max(1, Math.floor(o.batch));
}

/** Called when a read left commitments unindexed (the background indexer registers itself here; the CLI has none). */
let wakeIndexer: (() => void) | null = null;
export function onRunsPending(fn: (() => void) | null): void {
  wakeIndexer = fn;
}

export type SyncResult = { added: number; removed: number; pending: number };

const MISSING_SQL = 'FROM commitments c WHERE NOT EXISTS (SELECT 1 FROM search_ux_runs r WHERE r.id = c.id)';
/** Stored runs not in the index yet. */
export const pendingRuns = (): number => (stmt(`SELECT COUNT(*) n ${MISSING_SQL}`).get() as { n: number }).n;

/** Index one commitment (it must not be indexed yet), linking it to saved searches of the same search. */
function indexCommitment(id: string): boolean {
  const m = metaFromCommitment(id);
  if (!m) return false;
  stmt(`INSERT OR REPLACE INTO search_ux_runs(${RUN_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    m.id,
    m.created_at,
    m.version,
    m.label,
    m.chains,
    m.blocks,
    m.counts,
    m.total_usd,
    m.row_count,
    m.list_hash,
    m.query,
    m.query_key,
    m.summary,
    m.partial,
  );
  // Newer wins, whatever order runs are indexed in.
  stmt('UPDATE search_ux_saved SET last_run_id = ?, last_run_at = ? WHERE query_key = ? AND (last_run_at IS NULL OR last_run_at < ? OR (last_run_at = ? AND last_run_id < ?))').run(
    m.id,
    m.created_at,
    m.query_key,
    m.created_at,
    m.created_at,
    m.id,
  );
  return true;
}

/**
 * Bring search_ux_runs up to date with the commitments table: drop rows whose commitment is gone, then add new
 * commitments, newest first (so the runs a user just made show up at once), until `budgetMs` is spent. At least one
 * commitment is indexed per call, so every call makes progress. `pending` is what is left for later calls.
 * Cheap when nothing changed: two anti-joins over primary-key indexes.
 */
export function syncRuns(opts: { budgetMs?: number; onProgress?: (done: number, pending: number) => void } = {}): SyncResult {
  const t0 = performance.now();
  const until = t0 + (opts.budgetMs ?? Number.POSITIVE_INFINITY);
  const gone = stmt('SELECT r.id FROM search_ux_runs r WHERE NOT EXISTS (SELECT 1 FROM commitments c WHERE c.id = r.id)').all() as { id: string }[];
  if (gone.length)
    tx(() => {
      const del = stmt('DELETE FROM search_ux_runs WHERE id = ?');
      for (const { id } of gone) del.run(id);
      // Only links to commitments the core deleted: a run that is merely not indexed yet keeps its link.
      stmt('UPDATE search_ux_saved SET last_run_id = NULL, last_run_at = NULL WHERE last_run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM commitments c WHERE c.id = last_run_id)').run();
    });
  let added = 0;
  let tried = 0;
  const seen = new Set<string>();
  let lastNote = t0;
  for (;;) {
    const batch = (stmt(`SELECT c.id ${MISSING_SQL} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`).all(RUN_INDEX.batch) as { id: string }[]).filter(({ id }) => !seen.has(id));
    if (!batch.length) break; // nothing left, or only commitments that vanished while this call ran
    let stop = false;
    tx(() => {
      for (const { id } of batch) {
        if (tried > 0 && performance.now() >= until) {
          stop = true;
          break;
        }
        seen.add(id);
        tried++;
        // A result that cannot be read is still indexed from the commitment's own columns (metaFromCommitment), so
        // it is never retried forever; one the core deleted meanwhile is skipped.
        if (indexCommitment(id)) added++;
      }
    });
    if (opts.onProgress && performance.now() - lastNote > 2000) {
      lastNote = performance.now();
      opts.onProgress(added, pendingRuns());
    }
    if (stop || performance.now() >= until) break;
  }
  // Nothing tried means the first look found nothing missing: no need to count.
  return { added, removed: gone.length, pending: tried > 0 ? pendingRuns() : 0 };
}

/** The bounded sync every read does: the newest commitments within one slice, the rest left to the background indexer. */
function readSync(): SyncResult {
  const r = syncRuns({ budgetMs: RUN_INDEX.readSliceMs });
  if (r.pending > 0) wakeIndexer?.();
  return r;
}

/** Index every stored run now (the CLI: its own process, so nobody waits on it). Notes progress on long runs. */
export function indexAllRuns(note?: (message: string) => void): SyncResult {
  const before = note ? pendingRuns() : 0;
  if (note && before > 200) note(`indexing ${before.toLocaleString('en-US')} stored runs (once, after an install or upgrade)…`);
  return syncRuns({ onProgress: note ? (done, left) => note(`  ${done.toLocaleString('en-US')} indexed, ${left.toLocaleString('en-US')} to go`) : undefined });
}

/** Make sure one stored run is indexed (on demand, for a run asked for by id). false when it is not stored. */
export function ensureRun(id: string): boolean {
  if (!COMMITMENT_ID.test(id)) return false;
  if (stmt('SELECT 1 FROM search_ux_runs WHERE id = ?').get(id)) return true;
  if (!stmt('SELECT 1 FROM commitments WHERE id = ?').get(id)) return false;
  return tx(() => indexCommitment(id));
}

/** One run's metadata (with the previous run of the same search), or null. */
export function getRun(id: string): RunMeta | null {
  if (!COMMITMENT_ID.test(id)) return null;
  readSync();
  if (!ensureRun(id)) return null;
  const r = stmt(`SELECT ${RUN_COLS} FROM search_ux_runs WHERE id = ?`).get(id) as RunRow | undefined;
  return r ? { ...toMeta(r), prevId: prevRunId(r) } : null;
}

/** The run before `run` of the same search (same key), newest first. */
function prevRunId(run: { id: string; created_at: number; query_key: string }): string | null {
  const r = stmt('SELECT id FROM search_ux_runs WHERE query_key = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT 1').get(
    run.query_key,
    run.created_at,
    run.created_at,
    run.id,
  ) as { id: string } | undefined;
  return r?.id ?? null;
}

export const RUNS_MAX_LIMIT = 200;

/**
 * Recent runs, newest first (created_at, then id, descending). `before` is the id of the last run of the previous page;
 * `sameAs` keeps only runs of the same search as that run. `pending`: stored runs not indexed yet (older ones, right
 * after an install or upgrade); they show up as the background indexer reaches them.
 */
export function listRuns(opts: { limit?: number; before?: string | null; sameAs?: string | null } = {}): { runs: RunMeta[]; next: string | null; pending: number } {
  const { pending } = readSync();
  const limit = Math.min(RUNS_MAX_LIMIT, Math.max(1, Math.floor(opts.limit ?? 50)));
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.before) {
    const b = ensureRun(opts.before) ? (stmt('SELECT created_at, id FROM search_ux_runs WHERE id = ?').get(opts.before) as { created_at: number; id: string } | undefined) : undefined;
    if (!b) throw httpError(404, `No run ${opts.before}`);
    where.push('(created_at < ? OR (created_at = ? AND id < ?))');
    params.push(b.created_at, b.created_at, b.id);
  }
  if (opts.sameAs) {
    const s = ensureRun(opts.sameAs) ? (stmt('SELECT query_key FROM search_ux_runs WHERE id = ?').get(opts.sameAs) as { query_key: string } | undefined) : undefined;
    if (!s) throw httpError(404, `No run ${opts.sameAs}`);
    where.push('query_key = ?');
    params.push(s.query_key);
  }
  const rows = stmt(`SELECT ${RUN_COLS} FROM search_ux_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`).all(
    ...params,
    limit + 1,
  ) as RunRow[];
  const page = rows.slice(0, limit);
  return {
    runs: page.map((r) => ({ ...toMeta(r), prevId: prevRunId(r) })),
    next: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    pending,
  };
}

/* ------------------------------------------------------------------ saved searches */

export const SAVED_LIMITS = { name: 120, notes: 2000, max: 1000 } as const;

export type Saved = {
  id: number;
  name: string;
  query: Record<string, unknown>;
  notes: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunId: string | null;
  lastRunAt: number | null;
  summary: string;
  queryKey: string;
  /** The latest run, when it is still stored. */
  lastRun: RunMeta | null;
};

type SavedRow = {
  id: number;
  name: string;
  query: string;
  query_key: string;
  notes: string;
  pinned: number;
  created_at: number;
  updated_at: number;
  last_run_id: string | null;
  last_run_at: number | null;
};

const SAVED_COLS = 'id, name, query, query_key, notes, pinned, created_at, updated_at, last_run_id, last_run_at';

/**
 * A saved search for the API. Its last run's details come from the run index; a last run that is stored but not
 * indexed yet is indexed now while `until` (a performance.now() deadline shared by one request) allows, else its
 * details are left out (lastRunId stays) until the background indexer gets to it.
 */
function toSaved(r: SavedRow, until = Number.POSITIVE_INFINITY): Saved {
  const query = parse<Record<string, unknown>>(r.query, {});
  let lastRun: RunMeta | null = null;
  if (r.last_run_id) {
    let run = stmt(`SELECT ${RUN_COLS} FROM search_ux_runs WHERE id = ?`).get(r.last_run_id) as RunRow | undefined;
    if (!run && performance.now() < until && ensureRun(r.last_run_id)) run = stmt(`SELECT ${RUN_COLS} FROM search_ux_runs WHERE id = ?`).get(r.last_run_id) as RunRow | undefined;
    lastRun = run ? toMeta(run) : null;
  }
  return {
    id: r.id,
    name: r.name,
    query,
    notes: r.notes,
    pinned: r.pinned === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastRunId: r.last_run_id,
    lastRunAt: r.last_run_at,
    summary: summarize(query),
    queryKey: r.query_key,
    lastRun,
  };
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CONTROL_NOTES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export function cleanName(v: unknown): string {
  if (typeof v !== 'string') throw httpError(400, 'name is required (a string)');
  const s = v.trim().replace(/\s+/g, ' ');
  if (!s) throw httpError(400, 'name is required');
  if (s.length > SAVED_LIMITS.name) throw httpError(400, `name: at most ${SAVED_LIMITS.name} characters`);
  if (CONTROL.test(s)) throw httpError(400, 'name: no control characters');
  if (/^\d+$/.test(s)) throw httpError(400, 'name: use at least one letter (a name of digits would read as an id)');
  return s;
}

function cleanNotes(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw httpError(400, 'notes must be a string');
  const s = v.replace(/\r\n?/g, '\n').trim();
  if (s.length > SAVED_LIMITS.notes) throw httpError(400, `notes: at most ${SAVED_LIMITS.notes} characters`);
  if (CONTROL_NOTES.test(s)) throw httpError(400, 'notes: no control characters');
  return s;
}

function cleanPinned(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') throw httpError(400, 'pinned must be true or false');
  return v;
}

/** A commitment id the run index knows, or null; anything else is a 400/404. */
function cleanRunId(v: unknown): { id: string; createdAt: number } | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !COMMITMENT_ID.test(v)) throw httpError(400, 'lastRunId must be a 16-character commitment id');
  const r = ensureRun(v) ? (stmt('SELECT id, created_at FROM search_ux_runs WHERE id = ?').get(v) as { id: string; created_at: number } | undefined) : undefined;
  if (!r) throw httpError(404, `No stored run ${v}`);
  return { id: r.id, createdAt: r.created_at };
}

function nameTaken(name: string, exceptId: number | null): boolean {
  const r = stmt('SELECT id FROM search_ux_saved WHERE name = ? COLLATE NOCASE').get(name) as { id: number } | undefined;
  return !!r && r.id !== exceptId;
}

const isUnique = (e: unknown) => /UNIQUE constraint failed/i.test(String((e as Error)?.message ?? e));

/** Saved searches, pinned first. `pending`: stored runs not indexed yet (a last run among them shows without details). */
export function listSavedPage(): { saved: Saved[]; pending: number } {
  const t0 = performance.now();
  const { pending } = readSync();
  const until = t0 + 2 * RUN_INDEX.readSliceMs;
  const rows = stmt(`SELECT ${SAVED_COLS} FROM search_ux_saved ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ?`).all(SAVED_LIMITS.max) as SavedRow[];
  return { saved: rows.map((r) => toSaved(r, until)), pending };
}

export const listSaved = (): Saved[] => listSavedPage().saved;

export function getSaved(id: number): Saved | null {
  readSync();
  const r = stmt(`SELECT ${SAVED_COLS} FROM search_ux_saved WHERE id = ?`).get(id) as SavedRow | undefined;
  return r ? toSaved(r) : null;
}

/** By id (all digits) or by name (case-insensitive), for the CLI. */
export function findSaved(ref: string): Saved | null {
  const s = String(ref ?? '').trim();
  if (/^\d{1,12}$/.test(s)) return getSaved(Number(s));
  readSync();
  const r = stmt(`SELECT ${SAVED_COLS} FROM search_ux_saved WHERE name = ? COLLATE NOCASE`).get(s) as SavedRow | undefined;
  return r ? toSaved(r) : null;
}

/** The newest stored run of a search, for linking a new or edited saved search. */
function latestRunOf(key: string): { id: string; created_at: number } | null {
  return (stmt('SELECT id, created_at FROM search_ux_runs WHERE query_key = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(key) as { id: string; created_at: number } | undefined) ?? null;
}

export function createSaved(body: unknown): Saved {
  if (!isObj(body)) throw httpError(400, 'Send {"name": "...", "query": {...}, "notes"?: "...", "pinned"?: true}');
  const name = cleanName(body.name);
  const query = cleanQuery(body.query);
  const notes = cleanNotes(body.notes);
  const pinned = cleanPinned(body.pinned);
  const explicit = cleanRunId(body.lastRunId);
  const key = queryKey(query);
  const t = now();
  let id = 0;
  // The newest runs are indexed first, so the newest run of this search is in the index unless it is older than
  // everything still pending; the background indexer links it when it gets there (newer wins).
  readSync();
  try {
    tx(() => {
      const n = (stmt('SELECT COUNT(*) n FROM search_ux_saved').get() as { n: number }).n;
      if (n >= SAVED_LIMITS.max) throw httpError(409, `At most ${SAVED_LIMITS.max} saved searches: delete some first`);
      if (nameTaken(name, null)) throw httpError(409, `A saved search named "${name}" already exists`);
      const last = explicit ? { id: explicit.id, created_at: explicit.createdAt } : latestRunOf(key);
      const r = stmt(
        'INSERT INTO search_ux_saved(name, query, query_key, notes, pinned, created_at, updated_at, last_run_id, last_run_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
      ).get(name, canonicalJson(query), key, notes, pinned ? 1 : 0, t, t, last?.id ?? null, last?.created_at ?? null) as { id: number };
      id = r.id;
    });
  } catch (e) {
    if (isUnique(e)) throw httpError(409, `A saved search named "${name}" already exists`);
    throw e;
  }
  return getSaved(id)!;
}

export function updateSaved(id: number, body: unknown): Saved {
  if (!isObj(body)) throw httpError(400, 'Send the fields to change: {"name"?, "query"?, "notes"?, "pinned"?, "lastRunId"?}');
  const allowed = new Set(['name', 'query', 'notes', 'pinned', 'lastRunId']);
  const unknown = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknown.length) throw httpError(400, `Unknown field ${unknown.slice(0, 3).map((k) => `"${k.slice(0, 40)}"`).join(', ')}: send name, query, notes, pinned or lastRunId`);
  const cur = stmt(`SELECT ${SAVED_COLS} FROM search_ux_saved WHERE id = ?`).get(id) as SavedRow | undefined;
  if (!cur) throw httpError(404, `No saved search ${id}`);
  const name = 'name' in body ? cleanName(body.name) : cur.name;
  const query = 'query' in body ? cleanQuery(body.query) : null;
  const notes = 'notes' in body ? cleanNotes(body.notes) : cur.notes;
  const pinned = 'pinned' in body ? cleanPinned(body.pinned) : cur.pinned === 1;
  const explicit = 'lastRunId' in body ? cleanRunId(body.lastRunId) : undefined;
  const key = query ? queryKey(query) : cur.query_key;
  let lastId = cur.last_run_id;
  let lastAt = cur.last_run_at;
  if (explicit !== undefined) {
    lastId = explicit?.id ?? null;
    lastAt = explicit?.createdAt ?? null;
  } else if (query && key !== cur.query_key) {
    // A new search: its last run is the newest run of the new search, not the old one's.
    readSync();
    const l = latestRunOf(key);
    lastId = l?.id ?? null;
    lastAt = l?.created_at ?? null;
  }
  try {
    tx(() => {
      if (nameTaken(name, id)) throw httpError(409, `A saved search named "${name}" already exists`);
      stmt('UPDATE search_ux_saved SET name = ?, query = ?, query_key = ?, notes = ?, pinned = ?, updated_at = ?, last_run_id = ?, last_run_at = ? WHERE id = ?').run(
        name,
        query ? canonicalJson(query) : cur.query,
        key,
        notes,
        pinned ? 1 : 0,
        now(),
        lastId,
        lastAt,
        id,
      );
    });
  } catch (e) {
    if (isUnique(e)) throw httpError(409, `A saved search named "${name}" already exists`);
    throw e;
  }
  return getSaved(id)!;
}

export function deleteSaved(id: number): boolean {
  return Number(stmt('DELETE FROM search_ux_saved WHERE id = ?').run(id).changes) > 0;
}

/** Record a run of a saved search (the CLI's `saved run`, or a client that ran it). */
export function markRun(id: number, runId: string): void {
  const r = cleanRunId(runId);
  if (!r) return;
  stmt('UPDATE search_ux_saved SET last_run_id = ?, last_run_at = ? WHERE id = ?').run(r.id, r.createdAt, id);
}
