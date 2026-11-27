/**
 * Storage for watchlists: the tables (migration 130), rows as API objects, the baseline blob, alerts, settings.
 * Everything here is synchronous SQLite through the core's stmt()/tx(); values are always bound parameters.
 */
import zlib from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { kvGet, kvSet, now, stmt, tx } from '../../db/db.ts';
import { addColumnIfMissing } from '../../db/migrations.ts';
import { httpError, type Query } from '../../core/registry.ts';
import {
  DEFAULT_RULES,
  NAME_MAX,
  baselineJson,
  discoverySettings,
  formatInterval,
  normalizeRules,
  parseBaseline,
  plainName,
  queryChainsOf,
  querySummary,
  type AlertKind,
  type Baseline,
  type DiscoverySettings,
  type Rules,
  type RunRow,
} from './logic.ts';

/* ------------------------------------------------------------------ schema */

export const TABLES = `
CREATE TABLE IF NOT EXISTS watch_lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  query TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  rules TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_run_id INTEGER,
  last_status TEXT,
  last_error TEXT,
  last_commitment_id TEXT,
  baseline BLOB,
  baseline_cut REAL,
  baseline_at INTEGER,
  baseline_rows INTEGER NOT NULL DEFAULT 0,
  factories TEXT,
  fail_streak INTEGER NOT NULL DEFAULT 0,
  running_since INTEGER,
  running_by TEXT
);
CREATE INDEX IF NOT EXISTS watch_lists_due ON watch_lists(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS watch_list_chains (
  chain_id INTEGER NOT NULL,
  watch_id INTEGER NOT NULL,
  PRIMARY KEY (chain_id, watch_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS watch_list_chains_watch ON watch_list_chains(watch_id);

CREATE TABLE IF NOT EXISTS watch_list_webhooks (
  watch_id INTEGER NOT NULL,
  webhook_id INTEGER NOT NULL,
  PRIMARY KEY (watch_id, webhook_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS watch_list_webhooks_hook ON watch_list_webhooks(webhook_id);

CREATE TABLE IF NOT EXISTS watch_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  job_id TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  took_ms INTEGER,
  commitment_id TEXT,
  prev_commitment_id TEXT,
  blocks TEXT,
  deployments INTEGER,
  returned INTEGER,
  total_usd REAL,
  truncated INTEGER NOT NULL DEFAULT 0,
  partial INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS watch_runs_list ON watch_runs(watch_id, id);
CREATE INDEX IF NOT EXISTS watch_runs_status ON watch_runs(status, started_at);

CREATE TABLE IF NOT EXISTS watch_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER,
  run_id INTEGER,
  kind TEXT NOT NULL,
  chain_id INTEGER,
  address TEXT,
  details TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS watch_alerts_watch ON watch_alerts(watch_id, id);
CREATE INDEX IF NOT EXISTS watch_alerts_kind ON watch_alerts(kind, id);
CREATE INDEX IF NOT EXISTS watch_alerts_run ON watch_alerts(run_id);
CREATE INDEX IF NOT EXISTS watch_alerts_target ON watch_alerts(chain_id, address);
CREATE INDEX IF NOT EXISTS watch_alerts_unread ON watch_alerts(watch_id, id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS watch_alerts_read ON watch_alerts(read_at) WHERE read_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS watch_webhooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  secret_at INTEGER NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0,
  disabled_reason TEXT,
  last_delivery_at INTEGER,
  last_status TEXT
);

CREATE TABLE IF NOT EXISTS watch_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id INTEGER NOT NULL,
  watch_id INTEGER,
  run_id INTEGER,
  event TEXT NOT NULL,
  alert_ids TEXT NOT NULL,
  alert_count INTEGER NOT NULL,
  more INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  duration_ms INTEGER,
  error_code TEXT,
  error TEXT,
  response_excerpt TEXT,
  attempt_log TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS watch_deliveries_hook ON watch_deliveries(webhook_id, created_at);
CREATE INDEX IF NOT EXISTS watch_deliveries_run ON watch_deliveries(run_id);
CREATE INDEX IF NOT EXISTS watch_deliveries_open ON watch_deliveries(status, created_at) WHERE status IN ('pending', 'sending');
CREATE INDEX IF NOT EXISTS watch_deliveries_age ON watch_deliveries(created_at);
`;

export function migrateTables(db: DatabaseSync): void {
  db.exec(TABLES);
}

/**
 * Migration 131: the query epoch (a run stores its result only if the query did not change meanwhile), whether the
 * baseline ever took in a complete list and when the run that wrote it started, the webhook URL encrypted at rest
 * (url_enc; `url` then holds the masked form) with its host, and partial indexes for unread alerts (the nav badge and
 * the inbox read only unread rows). Idempotent.
 */
export function migrateV2(db: DatabaseSync): void {
  addColumnIfMissing(db, 'watch_lists', 'epoch', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'watch_lists', 'baseline_partial', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'watch_lists', 'baseline_started_at', 'INTEGER');
  addColumnIfMissing(db, 'watch_webhooks', 'url_enc', 'TEXT');
  addColumnIfMissing(db, 'watch_webhooks', 'host', 'TEXT');
  db.exec(`
CREATE INDEX IF NOT EXISTS watch_alerts_unread_kind ON watch_alerts(kind, id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS watch_alerts_unread_id ON watch_alerts(id) WHERE read_at IS NULL;
`);
}

/**
 * Migration 132: watchlist and webhook names stored by an earlier version go through plainName (control, zero-width
 * and bidi control characters become spaces), the rule new names follow, so an override stored before cannot reorder
 * the web app's lists. A name left empty becomes "watchlist <id>" / "webhook <id>". Idempotent.
 */
export function migratePlainNames(db: DatabaseSync): void {
  for (const [table, what] of [
    ['watch_lists', 'watchlist'],
    ['watch_webhooks', 'webhook'],
  ] as const) {
    const update = db.prepare(`UPDATE ${table} SET name = ? WHERE id = ?`);
    for (const r of db.prepare(`SELECT id, name FROM ${table}`).all() as { id: number; name: string | null }[]) {
      const clean = plainName(String(r.name ?? '')).slice(0, NAME_MAX) || `${what} ${r.id}`;
      if (clean !== r.name) update.run(clean, r.id);
    }
  }
}

/* ------------------------------------------------------------------ helpers */

export const parseJson = <T>(s: string | null | undefined, fallback: T): T => {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

/** A baseline as stored on the watchlist row: brotli-compressed JSON (logic.ts baselineJson / parseBaseline). */
export const packBaseline = (b: { rows: RunRow[]; parts: readonly string[]; sig: string }): Uint8Array =>
  zlib.brotliCompressSync(Buffer.from(baselineJson(b), 'utf8'), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
export function unpackBaseline(b: Uint8Array | null | undefined): Baseline | null {
  if (!b || !b.length) return null;
  try {
    return parseBaseline(zlib.brotliDecompressSync(b).toString('utf8'));
  } catch {
    return null;
  }
}
/** The rows of a stored baseline (null when there is none). */
export const unpackRows = (b: Uint8Array | null | undefined): RunRow[] | null => unpackBaseline(b)?.rows ?? null;

/* ------------------------------------------------------------------ watchlists */

export type WatchRow = {
  id: number;
  name: string;
  query: string;
  interval_sec: number;
  rules: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_id: number | null;
  last_status: string | null;
  last_error: string | null;
  last_commitment_id: string | null;
  baseline: Uint8Array | null;
  baseline_cut: number | null;
  baseline_at: number | null;
  baseline_rows: number;
  factories: string | null;
  fail_streak: number;
  running_since: number | null;
  running_by: string | null;
  /** Bumped when the query changes: a run stores its result only under the epoch it started with. */
  epoch: number;
  /** 1 while the baseline never took in a complete list (every run since it was set was partial). */
  baseline_partial: number;
  /** When the run that wrote the baseline started (rows indexed after it cannot have been on its list). */
  baseline_started_at: number | null;
};

/**
 * A run refreshes its lease (running_since) every LEASE_REFRESH_MS while it runs; a lease not refreshed for
 * RUN_LEASE_SEC belongs to a process that stopped (a crash, a kill) and another run may take the watchlist over.
 */
export const RUN_LEASE_SEC = 120;
/** How often a run refreshes its lease: 15 s (BLAST_WATCH_LEASE_REFRESH_MS overrides it, 100 ms to 60 s: tests). */
export const leaseRefreshMs = (): number => {
  const n = Number(process.env.BLAST_WATCH_LEASE_REFRESH_MS);
  return Number.isFinite(n) && n >= 100 && n <= 60_000 ? n : 15_000;
};

const LIST_FIELDS = [
  'id',
  'name',
  'query',
  'interval_sec',
  'rules',
  'enabled',
  'created_at',
  'updated_at',
  'next_run_at',
  'last_run_at',
  'last_run_id',
  'last_status',
  'last_error',
  'last_commitment_id',
  'baseline_cut',
  'baseline_at',
  'baseline_rows',
  'factories',
  'fail_streak',
  'running_since',
  'running_by',
  'epoch',
  'baseline_partial',
  'baseline_started_at',
];
/** Every column but the baseline blob (listings never need it). */
const LIST_COLS = `${LIST_FIELDS.join(', ')}, NULL AS baseline`;
const LIST_COLS_W = `${LIST_FIELDS.map((f) => `w.${f}`).join(', ')}, NULL AS baseline`;

export function getWatchRow(id: number, withBaseline = false): WatchRow | undefined {
  return stmt(`SELECT ${withBaseline ? '*' : LIST_COLS} FROM watch_lists WHERE id = ?`).get(id) as WatchRow | undefined;
}

export function requireWatch(id: number, withBaseline = false): WatchRow {
  const w = getWatchRow(id, withBaseline);
  if (!w) throw httpError(404, `No watchlist ${id}`);
  return w;
}

export const webhookIdsOf = (watchId: number): number[] =>
  (stmt('SELECT webhook_id FROM watch_list_webhooks WHERE watch_id = ? ORDER BY webhook_id').all(watchId) as { webhook_id: number }[]).map((r) => r.webhook_id);

export const unreadCount = (watchId: number): number => (stmt('SELECT COUNT(*) n FROM watch_alerts WHERE watch_id = ? AND read_at IS NULL').get(watchId) as { n: number }).n;

/** A watchlist as the API returns it (no baseline blob, no lease token). */
export function listJson(w: WatchRow) {
  const query = parseJson<Query>(w.query, {});
  const t = now();
  return {
    id: w.id,
    name: w.name,
    query,
    summary: querySummary(query),
    chains: queryChainsOf(query),
    intervalSec: w.interval_sec,
    interval: formatInterval(w.interval_sec),
    rules: { ...DEFAULT_RULES, ...parseJson<Partial<Rules>>(w.rules, {}) },
    enabled: w.enabled === 1,
    webhookIds: webhookIdsOf(w.id),
    createdAt: w.created_at,
    updatedAt: w.updated_at,
    nextRunAt: w.enabled === 1 ? w.next_run_at : null,
    lastRunAt: w.last_run_at,
    lastRunId: w.last_run_id,
    lastStatus: w.last_status,
    lastError: w.last_error,
    lastCommitmentId: w.last_commitment_id,
    baselineAt: w.baseline_at,
    baselineRows: w.baseline_rows,
    /** The baseline never took in a complete list (a regex scan hit its budget every time): new matches are not alerted yet. */
    baselinePartial: w.baseline_partial === 1,
    failStreak: w.fail_streak,
    running: w.running_since !== null && w.running_since > t - RUN_LEASE_SEC,
    unread: unreadCount(w.id),
  };
}
export type WatchJson = ReturnType<typeof listJson>;

export function allLists(): WatchRow[] {
  return stmt(`SELECT ${LIST_COLS} FROM watch_lists ORDER BY id`).all() as WatchRow[];
}

/** Enabled watchlists whose query searches this chain. */
export function listsOnChain(chainId: number, onlyEnabled = true): WatchRow[] {
  return stmt(`SELECT ${LIST_COLS_W} FROM watch_list_chains c JOIN watch_lists w ON w.id = c.watch_id WHERE c.chain_id = ? AND (w.enabled = 1 OR ? = 0) ORDER BY w.id`).all(
    chainId,
    onlyEnabled ? 1 : 0,
  ) as WatchRow[];
}

/** Enabled watchlists due at `t` (next run in the past), oldest due first. */
export function dueLists(t: number, limit = 50): WatchRow[] {
  return stmt(`SELECT ${LIST_COLS} FROM watch_lists WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at, id LIMIT ?`).all(t, limit) as WatchRow[];
}

export function setChains(watchId: number, chains: number[]) {
  stmt('DELETE FROM watch_list_chains WHERE watch_id = ?').run(watchId);
  for (const c of chains) stmt('INSERT OR IGNORE INTO watch_list_chains(chain_id, watch_id) VALUES (?, ?)').run(c, watchId);
}

export function setWebhooks(watchId: number, ids: number[]) {
  stmt('DELETE FROM watch_list_webhooks WHERE watch_id = ?').run(watchId);
  for (const id of ids) stmt('INSERT OR IGNORE INTO watch_list_webhooks(watch_id, webhook_id) VALUES (?, ?)').run(watchId, id);
}

/** Delete a watchlist with its runs, alerts and delivery log. */
export function deleteList(id: number): boolean {
  return tx(() => {
    const r = stmt('DELETE FROM watch_lists WHERE id = ?').run(id);
    if (!Number(r.changes)) return false;
    stmt('DELETE FROM watch_list_chains WHERE watch_id = ?').run(id);
    stmt('DELETE FROM watch_list_webhooks WHERE watch_id = ?').run(id);
    stmt('DELETE FROM watch_alerts WHERE watch_id = ?').run(id);
    stmt('DELETE FROM watch_runs WHERE watch_id = ?').run(id);
    stmt("DELETE FROM watch_deliveries WHERE watch_id = ? AND status NOT IN ('sending')").run(id);
    return true;
  });
}

/* ------------------------------------------------------------------ runs */

export type RunDbRow = {
  id: number;
  watch_id: number;
  status: string;
  trigger: string;
  job_id: string | null;
  started_at: number;
  finished_at: number | null;
  took_ms: number | null;
  commitment_id: string | null;
  prev_commitment_id: string | null;
  blocks: string | null;
  deployments: number | null;
  returned: number | null;
  total_usd: number | null;
  truncated: number;
  partial: number;
  summary: string | null;
  error: string | null;
};

export function runJson(r: RunDbRow) {
  return {
    id: r.id,
    watchId: r.watch_id,
    status: r.status,
    trigger: r.trigger,
    jobId: r.job_id,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    tookMs: r.took_ms,
    commitmentId: r.commitment_id,
    prevCommitmentId: r.prev_commitment_id,
    blocks: parseJson<Record<string, number | null>>(r.blocks, {}),
    deployments: r.deployments,
    returned: r.returned,
    totalUsd: r.total_usd,
    truncated: r.truncated === 1,
    partial: r.partial === 1,
    summary: parseJson<Record<string, unknown>>(r.summary, {}),
    error: r.error,
  };
}
export type RunJson = ReturnType<typeof runJson>;

export function listRuns(watchId: number, opts: { limit: number; before?: number }): RunDbRow[] {
  return stmt('SELECT * FROM watch_runs WHERE watch_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(watchId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit) as RunDbRow[];
}

export const getRun = (id: number): RunDbRow | undefined => stmt('SELECT * FROM watch_runs WHERE id = ?').get(id) as RunDbRow | undefined;

/* ------------------------------------------------------------------ alerts */

export type AlertDbRow = {
  id: number;
  watch_id: number | null;
  run_id: number | null;
  kind: AlertKind;
  chain_id: number | null;
  address: string | null;
  details: string;
  created_at: number;
  read_at: number | null;
  watch_name?: string | null;
  commitment_id?: string | null;
};

export function alertJson(a: AlertDbRow) {
  return {
    id: a.id,
    watchId: a.watch_id,
    watchName: a.watch_name ?? null,
    runId: a.run_id,
    commitmentId: a.commitment_id ?? null,
    kind: a.kind,
    chainId: a.chain_id,
    address: a.address,
    details: parseJson<Record<string, unknown>>(a.details, {}),
    createdAt: a.created_at,
    readAt: a.read_at,
  };
}
export type AlertJson = ReturnType<typeof alertJson>;

const ALERT_SELECT = `SELECT a.*, w.name AS watch_name, r.commitment_id AS commitment_id FROM watch_alerts a
  LEFT JOIN watch_lists w ON w.id = a.watch_id LEFT JOIN watch_runs r ON r.id = a.run_id`;

export type AlertFilter = { unread?: boolean; kind?: AlertKind; watchId?: number; chainId?: number; address?: string };

function alertWhere(f: AlertFilter, state: 'unread' | 'read' | 'any' = f.unread ? 'unread' : 'any'): { sql: string; params: (string | number)[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (state === 'unread') where.push('a.read_at IS NULL');
  else if (state === 'read') where.push('a.read_at IS NOT NULL');
  if (f.kind) {
    where.push('a.kind = ?');
    params.push(f.kind);
  }
  if (f.watchId !== undefined) {
    where.push('a.watch_id = ?');
    params.push(f.watchId);
  }
  if (f.chainId !== undefined && f.address) {
    where.push('a.chain_id = ? AND a.address = ?');
    params.push(f.chainId, f.address);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/** Counts stop here: an inbox that big shows "100,000+" (counting every row on each poll would block the server). */
export const COUNT_CAP = 100_000;

const countWhere = (w: { sql: string; params: (string | number)[] }): number =>
  (stmt(`SELECT COUNT(*) n FROM (SELECT 1 FROM watch_alerts a ${w.sql} LIMIT ?)`).get(...w.params, COUNT_CAP) as { n: number }).n;

/**
 * One page of alerts, unread first, newest first within each. The unread part is read through the partial indexes
 * on unread rows and the read part by id, so neither sorts the table; `total` is capped at COUNT_CAP (`capped`).
 */
export function listAlerts(f: AlertFilter, page: { limit: number; offset: number }): { alerts: AlertDbRow[]; total: number; capped: boolean } {
  const unread = alertWhere({ ...f, unread: true });
  const unreadN = countWhere(unread);
  const alerts: AlertDbRow[] = [];
  if (page.offset < unreadN) alerts.push(...(stmt(`${ALERT_SELECT} ${unread.sql} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...unread.params, page.limit, page.offset) as AlertDbRow[]));
  if (f.unread) return { alerts, total: unreadN, capped: unreadN >= COUNT_CAP };
  // Every matching row is counted on an index alone (read = all - unread), never by reading each row's read_at.
  const allN = countWhere(alertWhere(f, 'any'));
  const room = page.limit - alerts.length;
  if (room > 0) {
    const read = alertWhere(f, 'read');
    alerts.push(...(stmt(`${ALERT_SELECT} ${read.sql} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...read.params, room, Math.max(0, page.offset - unreadN)) as AlertDbRow[]));
  }
  return { alerts, total: Math.max(allN, unreadN), capped: allN >= COUNT_CAP };
}

export function alertsByIds(ids: number[], watchId: number | null): AlertDbRow[] {
  if (!ids.length) return [];
  return stmt(`${ALERT_SELECT} WHERE a.id IN (SELECT value FROM json_each(?)) AND a.watch_id IS ? ORDER BY a.id`).all(JSON.stringify(ids), watchId) as AlertDbRow[];
}

export function alertsOfRun(runId: number, limit: number): AlertDbRow[] {
  return stmt(`${ALERT_SELECT} WHERE a.run_id = ? ORDER BY a.id LIMIT ?`).all(runId, limit) as AlertDbRow[];
}

/** Unread alerts, in all and per kind: read from the partial index on unread rows only (watch_alerts_unread_kind). */
export function alertCounts(): { unread: number; byKind: Record<string, number> } {
  const rows = stmt('SELECT kind, COUNT(*) n FROM watch_alerts WHERE read_at IS NULL GROUP BY kind').all() as { kind: string; n: number }[];
  const byKind = Object.fromEntries(rows.map((r) => [r.kind, r.n]));
  return { unread: rows.reduce((s, r) => s + r.n, 0), byKind };
}

export function markRead(sel: { ids?: number[]; all?: boolean; filter?: AlertFilter }): number {
  const t = now();
  if (sel.ids) {
    if (!sel.ids.length) return 0;
    return Number(stmt('UPDATE watch_alerts SET read_at = ? WHERE read_at IS NULL AND id IN (SELECT value FROM json_each(?))').run(t, JSON.stringify(sel.ids)).changes);
  }
  const w = alertWhere({ ...(sel.filter ?? {}), unread: true });
  return Number(stmt(`UPDATE watch_alerts SET read_at = ? WHERE id IN (SELECT a.id FROM watch_alerts a ${w.sql})`).run(t, ...w.params).changes);
}

export function insertAlert(a: { watchId: number | null; runId: number | null; kind: AlertKind; chainId: number | null; address: string | null; details: Record<string, unknown> }): number {
  const r = stmt('INSERT INTO watch_alerts(watch_id, run_id, kind, chain_id, address, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    a.watchId,
    a.runId,
    a.kind,
    a.chainId,
    a.address,
    JSON.stringify(a.details),
    now(),
  );
  return Number(r.lastInsertRowid);
}

/* ------------------------------------------------------------------ settings (kv) */

export const KV_DISCOVERY = 'watch:discovery';
export const KV_DISCOVERY_STATE = 'watch:discovery:state';

export const getDiscoverySettings = (): DiscoverySettings => discoverySettings(kvGet(KV_DISCOVERY));
export const saveDiscoverySettings = (s: DiscoverySettings) => kvSet(KV_DISCOVERY, s);

export type DiscoveryState = {
  lastRunAt: number | null;
  lastJobId: string | null;
  lastFinishedAt: number | null;
  lastResult: Record<string, unknown> | null;
  /** Factories never scanned whose first scan the Etherscan budget cut short: tried after the others next time. */
  cutFactories?: string[];
  /** Runs in a row whose listing failed on every source (0 after one that listed). */
  failStreak?: number;
  /** The 'error' alert of the current failure streak (updated by later failures), or null. */
  errorAlertId?: number | null;
};
export function discoveryState(): Record<string, DiscoveryState> {
  const v = kvGet<Record<string, DiscoveryState>>(KV_DISCOVERY_STATE);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
export function updateDiscoveryState(chainId: number, patch: Partial<DiscoveryState>) {
  tx(() => {
    const all = discoveryState();
    const cur = all[String(chainId)] ?? { lastRunAt: null, lastJobId: null, lastFinishedAt: null, lastResult: null };
    all[String(chainId)] = { ...cur, ...patch };
    kvSet(KV_DISCOVERY_STATE, all);
  });
}

/* ------------------------------------------------------------------ retention */

export const RETENTION = Object.freeze({ deliveriesDays: 30, readAlertsDays: 180, runsDays: 180, runsKeptPerList: 50, unreadPerList: 10_000 });

/**
 * Delete old delivery log rows, read alerts and runs (bounded per call), and keep at most RETENTION.unreadPerList
 * unread alerts per watchlist: older ones beyond that are marked read (auto_read in their details), so the normal
 * retention removes them later. Returns how many rows went (and how many were marked read).
 */
export function prune(t = now()): { deliveries: number; alerts: number; runs: number; autoRead: number } {
  const day = 86400;
  let autoRead = 0;
  for (const w of stmt('SELECT id FROM watch_lists').all() as { id: number }[]) {
    const edge = stmt('SELECT id FROM watch_alerts WHERE watch_id = ? AND read_at IS NULL ORDER BY id DESC LIMIT 1 OFFSET ?').get(w.id, RETENTION.unreadPerList) as { id: number } | undefined;
    if (!edge) continue;
    autoRead += Number(
      stmt(
        "UPDATE watch_alerts SET read_at = ?, details = json_set(details, '$.autoRead', 1) WHERE id IN (SELECT id FROM watch_alerts WHERE watch_id = ? AND read_at IS NULL AND id <= ? ORDER BY id LIMIT 5000)",
      ).run(t, w.id, edge.id).changes,
    );
  }
  const deliveries = Number(
    stmt(
      "DELETE FROM watch_deliveries WHERE id IN (SELECT id FROM watch_deliveries WHERE created_at < ? AND status NOT IN ('pending', 'sending') ORDER BY created_at LIMIT 1000)",
    ).run(t - RETENTION.deliveriesDays * day).changes,
  );
  const alerts = Number(stmt('DELETE FROM watch_alerts WHERE id IN (SELECT id FROM watch_alerts WHERE read_at IS NOT NULL AND read_at < ? LIMIT 1000)').run(t - RETENTION.readAlertsDays * day).changes);
  let runs = 0;
  for (const w of stmt('SELECT id FROM watch_lists').all() as { id: number }[]) {
    const keepFrom = stmt('SELECT id FROM watch_runs WHERE watch_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?').get(w.id, RETENTION.runsKeptPerList - 1) as { id: number } | undefined;
    if (!keepFrom) continue;
    runs += Number(
      stmt(
        "DELETE FROM watch_runs WHERE watch_id = ? AND id < ? AND started_at < ? AND status != 'running' AND id NOT IN (SELECT run_id FROM watch_alerts WHERE watch_id = ? AND run_id IS NOT NULL)",
      ).run(w.id, keepFrom.id, t - RETENTION.runsDays * day, w.id).changes,
    );
  }
  return { deliveries, alerts, runs, autoRead };
}
