import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { redact } from '../config.ts';
import { isChainId, parseChain } from '../chains.ts';
import { now, openDb, stmt } from '../db/db.ts';
import { canonicalJson } from '../util/json.ts';
import { log, logSink } from '../util/log.ts';
import { httpError, jobs as jobTypes, registerJob, registerSchedule, type Job, type JsonSchema } from './registry.ts';

/**
 * In-process background jobs: startJob(type, params) -> id, listJobs(), getJob(id), cancelJob(id).
 *
 *  - At most MAX_RUNNING (2) jobs run at once per process; the rest wait in FIFO order. Jobs submitted by a
 *    schedule (src/core/services.ts) run in their own lane with one reserved slot, so they never wait behind long
 *    ingest jobs.
 *  - One queued or running job per dedupe key: `${type}:${job.key(params)}` (default: the canonical JSON of the
 *    params). Starting a duplicate returns the existing job's id.
 *  - Jobs are rows in the `jobs` table (migration 003-jobs): status queued|running|done|failed|cancelled, progress
 *    {done,total,note}, the last 200 log lines, result (JSON), error, timestamps. Anything the job logs through
 *    util/log (log.info inside fetchQueued, for example) lands in its log tail too.
 *  - cancelJob() aborts the job's AbortSignal; the job stops at its next check and ends 'cancelled'.
 *  - Each process has a runner id and refreshes a heartbeat on its queued/running rows every few seconds. Rows left
 *    queued/running by a process that is gone (stale heartbeat, another runner id) are marked failed with error
 *    'interrupted' at startup and by a periodic sweep. A second live server on the same database is left alone.
 */

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type JobProgress = { done: number; total: number | null; note: string | null };
export type JobRecord = {
  id: string;
  type: string;
  key: string;
  params: unknown;
  status: JobStatus;
  progress: JobProgress;
  log: string[];
  result: unknown;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
};

const LOG_LINES = 200;
const HEARTBEAT_MS = 5_000;
const STALE_SEC = 30;
const RESULT_MAX = 256 * 1024;
const maxRunning = () => {
  const n = Number(process.env.BLAST_JOB_CONCURRENCY);
  return Number.isInteger(n) && n > 0 && n <= 8 ? n : 2;
};
/** Slots reserved for scheduled jobs (on top of maxRunning). */
const SCHEDULED_SLOTS = 1;
export type JobLane = 'default' | 'scheduled';

type Live = {
  id: string;
  type: string;
  key: string;
  params: unknown;
  status: JobStatus;
  progress: JobProgress;
  log: string[];
  result: unknown;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  controller: AbortController;
  lane: JobLane;
  cancelRequested: boolean;
  /** Set once the final state is written; later settlement of run() changes nothing. */
  finished: boolean;
  dirty: boolean;
  lastFlush: number;
};

/** This process's runner id (stored on the rows it owns). */
export const RUNNER_ID = crypto.randomBytes(8).toString('hex');
const live = new Map<string, Live>();
const queues: Record<JobLane, string[]> = { default: [], scheduled: [] };
const runningIn: Record<JobLane, number> = { default: 0, scheduled: 0 };
let initialized = false;
let timer: NodeJS.Timeout | null = null;

/** 'update' (JobRecord) on every state change and throttled progress; 'finished' (JobRecord) when a job ends. */
export const jobEvents = new EventEmitter();
jobEvents.setMaxListeners(100);

/** Mark rows abandoned by a process that is gone as failed ('interrupted'). Returns how many were marked. */
function sweepInterrupted(): number {
  const r = stmt(
    `UPDATE jobs SET status = 'failed', error = 'interrupted', finished_at = ?
     WHERE status IN ('queued', 'running') AND (runner_id IS NULL OR runner_id != ?) AND COALESCE(heartbeat_at, created_at) < ?`,
  ).run(now(), RUNNER_ID, now() - STALE_SEC);
  const n = Number(r.changes);
  if (n) log.warn(`jobs: marked ${n} job(s) left running by a stopped process as failed (interrupted)`);
  return n;
}

/** Start the runner: sweep interrupted jobs now and keep heartbeats and sweeps going. Idempotent; startJob() calls it. */
export function initJobs(): void {
  if (initialized) return;
  openDb();
  initialized = true;
  sweepInterrupted();
  timer = setInterval(() => {
    try {
      for (const j of live.values()) persist(j, true);
      sweepInterrupted();
    } catch (e) {
      log.warn(`jobs: heartbeat failed: ${redact(e instanceof Error ? e.message : e)}`);
    }
  }, HEARTBEAT_MS);
  timer.unref();
}

const record = (j: Live): JobRecord => ({
  id: j.id,
  type: j.type,
  key: j.key,
  params: j.params,
  status: j.status,
  progress: { ...j.progress },
  log: [...j.log],
  result: j.result,
  error: j.error,
  createdAt: j.createdAt,
  startedAt: j.startedAt,
  finishedAt: j.finishedAt,
});

type Row = {
  id: string;
  type: string;
  key: string;
  params: string;
  status: JobStatus;
  progress: string;
  log: string;
  result: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
};

const parse = (s: string | null, fallback: unknown) => {
  if (s === null || s === undefined) return fallback;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
};

const fromRow = (r: Row, withLog = true): JobRecord => ({
  id: r.id,
  type: r.type,
  key: r.key,
  params: parse(r.params, {}),
  status: r.status,
  progress: { done: 0, total: null, note: null, ...(parse(r.progress, {}) as object) },
  log: withLog ? (parse(r.log, []) as string[]) : [],
  result: parse(r.result, null),
  error: r.error,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

/** JSON for the result column: BigInt as strings, capped in size. */
function resultJson(v: unknown): string | null {
  if (v === undefined) return null;
  let s: string;
  try {
    s = JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)) ?? 'null';
  } catch (e) {
    s = JSON.stringify({ unserializable: String(e instanceof Error ? e.message : e).slice(0, 200) });
  }
  return s.length > RESULT_MAX ? JSON.stringify({ truncated: true, preview: s.slice(0, 2000) }) : s;
}

function persist(j: Live, force = false) {
  if (!force && (!j.dirty || Date.now() - j.lastFlush < 1000)) return;
  stmt(
    `UPDATE jobs SET status = ?, progress = ?, log = ?, result = ?, error = ?, started_at = ?, finished_at = ?, heartbeat_at = ?
     WHERE id = ?`,
  ).run(j.status, JSON.stringify(j.progress), JSON.stringify(j.log), resultJson(j.result), j.error, j.startedAt, j.finishedAt, now(), j.id);
  j.dirty = false;
  j.lastFlush = Date.now();
  jobEvents.emit('update', record(j));
}

/** Each log line starts with its UTC time as ISO 8601 ("2026-11-25T23:08:35Z"), so a client can show it in local time. */
function appendLog(j: Live, line: string) {
  const t = `${new Date().toISOString().slice(0, 19)}Z`;
  j.log.push(`${t} ${redact(String(line)).slice(0, 1000)}`);
  if (j.log.length > LOG_LINES) j.log.splice(0, j.log.length - LOG_LINES);
  j.dirty = true;
}

const findType = (type: string): Job | undefined => jobTypes().find((t) => t.type === type);

/** Registered job types, for listings. */
export const jobTypesInfo = (): { type: string; describe: string; paramsSchema: JsonSchema | null }[] =>
  jobTypes().map((t) => ({ type: t.type, describe: t.describe, paramsSchema: t.paramsSchema ?? null }));

/**
 * Validate and queue a job. Returns its id, and whether an identical queued/running job was returned instead.
 * `lane: 'scheduled'` (used by schedules) runs it in the scheduled lane, which has its own reserved slot.
 */
export function submitJob(type: string, params: unknown = {}, opts: { lane?: JobLane } = {}): { id: string; deduped: boolean } {
  initJobs();
  const def = typeof type === 'string' ? findType(type) : undefined;
  if (!def) throw httpError(400, `Unknown job type ${JSON.stringify(String(type).slice(0, 60))}. Known: ${jobTypes().map((t) => t.type).join(', ') || 'none'}.`);
  let p: any = params ?? {};
  if (typeof p !== 'object' || Array.isArray(p)) throw httpError(400, 'params must be a JSON object');
  if (def.normalize) {
    try {
      p = def.normalize(p);
    } catch (e) {
      throw httpError(400, (e as Error).message ?? String(e));
    }
  }
  const errs = def.validate?.(p) ?? [];
  if (errs.length) throw httpError(400, errs.join('; '));
  const key = `${def.type}:${def.key ? def.key(p) : canonicalJson(p)}`;
  const existing = stmt("SELECT id FROM jobs WHERE key = ? AND status IN ('queued', 'running') ORDER BY created_at LIMIT 1").get(key) as { id: string } | undefined;
  if (existing) return { id: existing.id, deduped: true };

  const id = crypto.randomBytes(8).toString('hex');
  const t = now();
  stmt('INSERT INTO jobs(id, type, key, params, status, progress, log, created_at, runner_id, heartbeat_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    def.type,
    key,
    JSON.stringify(p),
    'queued',
    JSON.stringify({ done: 0, total: null, note: null }),
    '[]',
    t,
    RUNNER_ID,
    t,
  );
  const j: Live = {
    id,
    type: def.type,
    key,
    params: p,
    status: 'queued',
    progress: { done: 0, total: null, note: null },
    log: [],
    result: null,
    error: null,
    createdAt: t,
    startedAt: null,
    finishedAt: null,
    controller: new AbortController(),
    lane: opts.lane === 'scheduled' ? 'scheduled' : 'default',
    cancelRequested: false,
    finished: false,
    dirty: false,
    lastFlush: Date.now(),
  };
  live.set(id, j);
  queues[j.lane].push(id);
  jobEvents.emit('update', record(j));
  pump();
  return { id, deduped: false };
}

/** Queue a job (see submitJob); returns its id. */
export const startJob = (type: string, params?: unknown): string => submitJob(type, params).id;

function pump() {
  for (const lane of ['default', 'scheduled'] as const) {
    const limit = lane === 'default' ? maxRunning() : SCHEDULED_SLOTS;
    const queue = queues[lane];
    while (runningIn[lane] < limit && queue.length) {
      const id = queue.shift()!;
      const j = live.get(id);
      if (!j || j.status !== 'queued') continue;
      runningIn[lane]++;
      void execute(j)
        .catch((e) => log.error(`jobs: runner error on ${j.type} ${j.id}: ${redact(e instanceof Error ? e.message : e)}`))
        .finally(() => {
          runningIn[lane]--;
          pump();
        });
    }
  }
}

function finish(j: Live) {
  if (j.finished) return;
  j.finished = true;
  j.finishedAt = now();
  j.dirty = true;
  persist(j, true);
  live.delete(j.id);
  jobEvents.emit('finished', record(j));
}

async function execute(j: Live) {
  const def = findType(j.type);
  j.status = 'running';
  j.startedAt = now();
  j.dirty = true;
  persist(j, true);
  if (!def) {
    j.status = 'failed';
    j.error = `job type ${j.type} is no longer registered`;
    return finish(j);
  }
  const ctx = {
    jobId: j.id,
    signal: j.controller.signal,
    log: (m: string) => appendLog(j, m),
    progress: (done: number, total?: number, note?: string) => {
      j.progress = { done: Number(done) || 0, total: total === undefined || total === null ? null : Number(total), note: note === undefined || note === null ? null : String(note).slice(0, 300) };
      j.dirty = true;
      persist(j);
    },
  };
  try {
    const result = await logSink.run((line) => appendLog(j, line), () => def.run(j.params, ctx));
    if (j.finished) return; // stopJobs() already recorded the outcome
    j.result = result === undefined ? null : result;
    j.status = j.cancelRequested ? 'cancelled' : 'done';
  } catch (e) {
    if (j.finished) return;
    if (j.cancelRequested) j.status = 'cancelled';
    else {
      j.status = 'failed';
      j.error = redact(e instanceof Error ? e.message : e).slice(0, 2000);
      appendLog(j, `failed: ${j.error}`);
      log.warn(`job ${j.type} ${j.id} failed: ${j.error}`);
    }
  }
  finish(j);
}

/** One job with its log tail, or null. Jobs this process runs are reported live; others from the table. */
export function getJob(id: string): JobRecord | null {
  const j = live.get(id);
  if (j) return record(j);
  openDb();
  const r = stmt('SELECT * FROM jobs WHERE id = ?').get(id) as Row | undefined;
  return r ? fromRow(r) : null;
}

/** Recent jobs, newest first (log tails left out). */
export function listJobs(opts: { limit?: number; status?: string; type?: string } = {}): JobRecord[] {
  openDb();
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.status) {
    where.push('status = ?');
    params.push(opts.status);
  }
  if (opts.type) {
    where.push('type = ?');
    params.push(opts.type);
  }
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 50)));
  const rows = stmt(`SELECT * FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit) as Row[];
  return rows.map((r) => {
    const j = live.get(r.id);
    return j ? { ...record(j), log: [] } : fromRow(r, false);
  });
}

/**
 * Cancel a job. Queued: cancelled at once. Running in this process: its signal is aborted and it ends 'cancelled' when
 * the job notices. Finished jobs are returned unchanged. A job run by another live process answers 409.
 */
export function cancelJob(id: string): JobRecord | null {
  const j = live.get(id);
  if (j) {
    if (j.status === 'queued') {
      const queue = queues[j.lane];
      const i = queue.indexOf(id);
      if (i >= 0) queue.splice(i, 1);
      j.status = 'cancelled';
      appendLog(j, 'cancelled before it started');
      finish(j);
      return getJob(id);
    }
    if (!j.cancelRequested) {
      j.cancelRequested = true;
      appendLog(j, 'cancel requested');
      j.progress = { ...j.progress, note: 'cancelling…' };
      j.controller.abort(new Error('cancelled'));
      persist(j, true);
    }
    return record(j);
  }
  const rec = getJob(id);
  if (!rec) return null;
  if (rec.status === 'queued' || rec.status === 'running') throw httpError(409, 'This job runs in another server process; cancel it there.');
  return rec;
}

/** Resolve with the job's record once it has finished (or reject after timeoutMs). */
export function waitForJob(id: string, timeoutMs = 60_000): Promise<JobRecord> {
  return new Promise((resolve, reject) => {
    const done = (r: JobRecord | null) => r && (r.status === 'done' || r.status === 'failed' || r.status === 'cancelled');
    const first = getJob(id);
    if (!first) return reject(new Error(`no job ${id}`));
    if (done(first)) return resolve(first);
    const onFinish = (r: JobRecord) => {
      if (r.id !== id) return;
      cleanup();
      resolve(r);
    };
    const t = setTimeout(() => {
      cleanup();
      reject(new Error(`job ${id} did not finish within ${timeoutMs} ms`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(t);
      jobEvents.off('finished', onFinish);
    };
    jobEvents.on('finished', onFinish);
  });
}

/** On shutdown: abort every job this process runs and record it as failed ('interrupted: <reason>'). Sync. */
export function stopJobs(reason = 'server stopped'): number {
  let n = 0;
  for (const j of [...live.values()]) {
    j.controller.abort(new Error(reason));
    j.status = 'failed';
    j.error = `interrupted: ${reason}`;
    appendLog(j, `interrupted: ${reason}`);
    try {
      finish(j);
    } catch {
      /* the database may already be closed */
    }
    n++;
  }
  queues.default.length = 0;
  queues.scheduled.length = 0;
  if (timer) clearInterval(timer);
  timer = null;
  initialized = false;
  return n;
}

/* ---------------------------------------------------------------- core job types */

const unknownKeys = (p: Record<string, unknown>, allowed: string[]) =>
  Object.keys(p)
    .filter((k) => !allowed.includes(k))
    .map((k) => `unknown param ${JSON.stringify(k.slice(0, 40))} (allowed: ${allowed.join(', ')})`);
const posInt = (v: unknown, max: number) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max;
/** Chain names and numeric strings become chain ids. Anything else (true, {}, []) is a 400, never passed on to SQL. */
const normChain = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' && typeof v !== 'number') throw httpError(400, 'chainId must be a chain id or name');
  return parseChain(v);
};
const normInt = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v);
const chainErrors = (v: unknown, required: boolean): string[] =>
  v === undefined ? (required ? ['chainId is required'] : []) : isChainId(v) ? [] : ['chainId must be a chain id or name'];
const boolErrors = (p: Record<string, unknown>, k: string): string[] => (p[k] === undefined || typeof p[k] === 'boolean' ? [] : [`${k} must be true or false`]);
const CHAIN_SCHEMA: JsonSchema = { description: 'chain id or name (1, ethereum, base, ...)', oneOf: [{ type: 'integer' }, { type: 'string' }] };

registerJob({
  type: 'ingest',
  describe:
    "Build or top up the index on one chain: discover, fetch, expand factories until done (resumable). source 'blockscout' (default) lists one language; 'sourcify' lists the contracts verified on Sourcify since the last walk, every language, keyless (pages of 200, default 5, at most 50).",
  normalize: (p) => ({ ...p, chainId: normChain(p.chainId), pages: normInt(p.pages) }),
  // A Sourcify walk has one cursor per chain whatever the language: one at a time per chain.
  key: (p) => (p.source === 'sourcify' ? `${p.chainId}:sourcify` : `${p.chainId}:${p.language}`),
  validate: (p) => [
    ...unknownKeys(p, ['chainId', 'language', 'pages', 'source']),
    ...chainErrors(p.chainId, true),
    ...(p.source === undefined || p.source === 'blockscout' || p.source === 'sourcify' ? [] : ['source must be "blockscout" or "sourcify"']),
    ...(p.source === 'sourcify'
      ? [
          ...(p.language === undefined || p.language === 'vyper' || p.language === 'solidity' ? [] : ['language must be "vyper" or "solidity" (Sourcify lists every language)']),
          ...(p.pages === undefined || posInt(p.pages, 50) ? [] : ['pages must be a whole number from 1 to 50 with source "sourcify" (pages of 200)']),
        ]
      : [
          ...(p.language === 'vyper' || p.language === 'solidity' ? [] : ['language must be "vyper" or "solidity"']),
          ...(p.pages === undefined || posInt(p.pages, 100_000) ? [] : ['pages must be a whole number from 1 to 100000']),
        ]),
  ],
  paramsSchema: {
    type: 'object',
    required: ['chainId'],
    additionalProperties: false,
    properties: {
      chainId: CHAIN_SCHEMA,
      language: { enum: ['vyper', 'solidity'], description: 'required with source "blockscout" (Sourcify lists every language)' },
      pages: { type: 'integer', minimum: 1, maximum: 100_000, description: 'Blockscout: pages of 50 (empty: all, resumable); Sourcify: pages of 200, 1-50 (default 5)' },
      source: { enum: ['blockscout', 'sourcify'], description: 'where contracts are listed (default blockscout)' },
    },
  },
  run: async (p, ctx) => {
    const { ingestLanguage } = await import('../ingest/pipeline.ts');
    return ingestLanguage(p.chainId, p.language ?? 'vyper', { pages: p.pages, source: p.source, signal: ctx.signal, onProgress: ctx.progress });
  },
});

registerJob({
  type: 'fetch',
  describe: 'Work through the fetch queue (one chain, or every chain when chainId is left out). Rows are claimed, so fetchers never fetch the same row twice.',
  normalize: (p) => ({ ...p, chainId: normChain(p.chainId), limit: normInt(p.limit) }),
  // Rows are claimed in the database, so concurrent fetchers (ingest jobs, CLI runs) never fetch the same row; one
  // fetch job at a time still keeps the shared Etherscan budget for the other jobs.
  key: () => 'all',
  validate: (p) => [
    ...unknownKeys(p, ['chainId', 'limit', 'retryErrors']),
    ...chainErrors(p.chainId, false),
    ...(p.limit === undefined || posInt(p.limit, 1_000_000) ? [] : ['limit must be a whole number from 1 to 1000000']),
    ...boolErrors(p, 'retryErrors'),
  ],
  paramsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      chainId: CHAIN_SCHEMA,
      limit: { type: 'integer', minimum: 1, maximum: 1_000_000 },
      retryErrors: { type: 'boolean', description: "queue rows whose fetch failed ('error') again first" },
    },
  },
  run: async (p, ctx) => {
    const { fetchQueued } = await import('../ingest/fetch.ts');
    const { queued } = await import('../ingest/pipeline.ts');
    const processed = await fetchQueued({ chainId: p.chainId, limit: p.limit, retryErrors: p.retryErrors === true, signal: ctx.signal, onProgress: ctx.progress });
    ctx.log(`processed ${processed}; ${queued(p.chainId)} still queued`);
    return { chainId: p.chainId ?? null, processed, queued: queued(p.chainId), aborted: ctx.signal.aborted };
  },
});

registerJob({
  type: 'expand-factories',
  describe: 'List what every unscanned factory on one chain deployed and queue the children (rescan: also look for new children of scanned factories).',
  normalize: (p) => ({ ...p, chainId: normChain(p.chainId), limit: normInt(p.limit) }),
  key: (p) => String(p.chainId),
  validate: (p) => [
    ...unknownKeys(p, ['chainId', 'limit', 'rescan']),
    ...chainErrors(p.chainId, true),
    ...(p.limit === undefined || posInt(p.limit, 100_000) ? [] : ['limit must be a whole number from 1 to 100000']),
    ...boolErrors(p, 'rescan'),
  ],
  paramsSchema: {
    type: 'object',
    required: ['chainId'],
    additionalProperties: false,
    properties: {
      chainId: CHAIN_SCHEMA,
      limit: { type: 'integer', minimum: 1, maximum: 100_000 },
      rescan: { type: 'boolean', description: 'also continue scanned factories from the block their last scan reached' },
    },
  },
  run: async (p, ctx) => {
    const { expandFactories } = await import('../ingest/discover.ts');
    return expandFactories({ chainId: p.chainId, limit: p.limit, rescan: p.rescan === true, signal: ctx.signal, onProgress: ctx.progress });
  },
});

registerJob({
  type: 'discover-newest',
  describe: 'Queue contracts verified since the last run (Blockscout, newest first; its own cursor, the full listing cursor is untouched).',
  normalize: (p) => ({ ...p, chainId: normChain(p.chainId), pages: normInt(p.pages) }),
  key: (p) => `${p.chainId}:${p.language}`,
  validate: (p) => [
    ...unknownKeys(p, ['chainId', 'language', 'pages']),
    ...chainErrors(p.chainId, true),
    ...(p.language === 'vyper' || p.language === 'solidity' ? [] : ['language must be "vyper" or "solidity"']),
    ...(p.pages === undefined || posInt(p.pages, 1_000) ? [] : ['pages must be a whole number from 1 to 1000']),
  ],
  paramsSchema: {
    type: 'object',
    required: ['chainId', 'language'],
    additionalProperties: false,
    properties: { chainId: CHAIN_SCHEMA, language: { enum: ['vyper', 'solidity'] }, pages: { type: 'integer', minimum: 1, maximum: 1_000 } },
  },
  run: async (p, ctx) => {
    const { discoverNewest } = await import('../ingest/discover.ts');
    return discoverNewest(p.chainId, p.language, { maxPages: p.pages, signal: ctx.signal, onProgress: ctx.progress });
  },
});

registerJob({
  type: 'prune-caches',
  describe:
    "Delete cached values nothing reads again: valuations of 'latest' blocks older than a week (each address keeps its newest), valuations of older value rules, orphaned adapter answers, reads of incomplete values older than a week, old DefiLlama 'now' prices.",
  normalize: (p) => ({ ...p, keepDays: normInt(p.keepDays) }),
  key: () => 'all',
  validate: (p) => [...unknownKeys(p, ['keepDays']), ...(p.keepDays === undefined || posInt(p.keepDays, 3650) ? [] : ['keepDays must be a whole number from 1 to 3650'])],
  paramsSchema: { type: 'object', additionalProperties: false, properties: { keepDays: { type: 'integer', minimum: 1, maximum: 3650, description: "days a 'latest' valuation is kept (default 7)" } } },
  run: async (p, ctx) => {
    const { pruneValuationCaches } = await import('../value/valuation.ts');
    const r = pruneValuationCaches({ keepDays: p.keepDays });
    ctx.log(`pruned ${r.valuations} valuations, ${r.extras} adapter answers, ${r.reads} reads of incomplete values, ${r.prices} cached prices`);
    return r;
  },
});

// In the server: keep the valuation caches bounded (the first run is 6 hours after start).
registerSchedule({ id: 'core:prune-caches', describe: 'prune valuation and price caches every 6 hours', job: 'prune-caches', everyMs: 6 * 3600_000 });

registerJob({
  type: 'discover-sourcify',
  describe:
    "Queue verified contracts from Sourcify's listing of one chain (keyless, no language filter): newest since the last run, or older ones with backfill. 5 pages of 200 by default, at most 50: full backfills belong to Sourcify's Parquet export.",
  normalize: (p) => ({ ...p, chainId: normChain(p.chainId), pages: normInt(p.pages) }),
  // Both modes share the chain's cursors (a first run sets both): one Sourcify discovery per chain at a time.
  key: (p) => String(p.chainId),
  validate: (p) => [
    ...unknownKeys(p, ['chainId', 'pages', 'backfill']),
    ...chainErrors(p.chainId, true),
    ...(p.pages === undefined || posInt(p.pages, 50) ? [] : ['pages must be a whole number from 1 to 50']),
    ...boolErrors(p, 'backfill'),
  ],
  paramsSchema: {
    type: 'object',
    required: ['chainId'],
    additionalProperties: false,
    properties: {
      chainId: CHAIN_SCHEMA,
      pages: { type: 'integer', minimum: 1, maximum: 50, description: 'listing pages of 200 (default 5)' },
      backfill: { type: 'boolean', description: 'walk older contracts (below the lowest seen) instead of the newest' },
    },
  },
  run: async (p, ctx) => {
    const { discoverSourcify } = await import('../ingest/sourcify.ts');
    return discoverSourcify(p.chainId, { pages: p.pages, mode: p.backfill === true ? 'backfill' : 'newest', signal: ctx.signal, onProgress: ctx.progress });
  },
});
