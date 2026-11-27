/**
 * Background work that is not finished: what the doctor warns about and what an export's manifest records.
 *
 * Features keep derived data complete through scheduled jobs (registerSchedule): bytecode analysis of every indexed
 * address, contact refreshes, scans. After an upgrade, or while the index grows faster than a schedule's batches, such
 * data covers only part of the index, and nothing else says so. This reads it generically from the core's own records,
 * without knowing any feature: for every registered schedule, the newest finished job of its type in the jobs table.
 *
 * The convention (docs/features/ops.md): a job whose run leaves work for a later run returns `remaining` (a count, >= 0)
 * in its result, and may add `remainingNote` (a few words on what is left and what it affects, e.g. "indexed
 * contracts not checked yet: their code:* features are not written yet"); a cancelled run's result counts too. A feature
 * that knows its backlog before or between runs (at server start, after a run that failed) also keeps it in kv under
 * `remaining:<schedule id>` = {remaining, remainingNote?, at}: the newer of the two is what is reported. A failed last
 * run is reported too.
 */
import { listJobs } from '../../core/jobs.ts';
import { schedules } from '../../core/registry.ts';
import { redact } from '../../config.ts';
import { kvGet } from '../../db/db.ts';

export type ScheduleState = {
  /** The schedule id, e.g. 'bytecode:pending'. */
  schedule: string;
  /** The job type it submits. */
  job: string;
  everyMs: number;
  /** The newest finished run: its status and end time (unix seconds), or null when none ran yet. */
  last: { id: string; status: 'done' | 'failed'; finishedAt: number | null; error: string | null } | null;
  /** A run is queued or running now. */
  active: boolean;
  /**
   * What the newest successful run said is left (its result's `remaining`), or null when it does not say. A run that
   * failed after it does not hide it: a failed run did not finish the work, so the backlog it was given is still there.
   */
  remaining: number | null;
  /** Its result's `remainingNote`, cleaned (at most 200 characters). */
  note: string | null;
  /** When that successful run finished (unix seconds): the time `remaining` is from. */
  remainingAt: number | null;
  /** Where `remaining` comes from: a run's result, or the feature's live count (kv), or nowhere. */
  remainingFrom: 'run' | 'live' | null;
};

const cleanNote = (v: unknown) => (typeof v === 'string' && v.trim() ? redact(v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 200) : null);

/** A count from a result or kv value: a finite number >= 0, floored; null for anything else. */
const countOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);

/** The live backlog a feature keeps for one schedule (kv `remaining:<schedule id>`), or null. */
function liveBacklog(schedule: string): { remaining: number; note: string | null; at: number } | null {
  let v: unknown;
  try {
    v = kvGet(`remaining:${schedule}`);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const remaining = countOf(o.remaining);
  const at = countOf(o.at);
  return remaining === null || at === null ? null : { remaining, note: cleanNote(o.remainingNote), at };
}

/** The state of every registered schedule, in registration order. */
export function scheduleStates(): ScheduleState[] {
  const out: ScheduleState[] = [];
  for (const s of schedules()) {
    let jobs: ReturnType<typeof listJobs> = [];
    try {
      jobs = listJobs({ type: s.job, limit: 20 });
    } catch {
      jobs = [];
    }
    const active = jobs.some((j) => j.status === 'queued' || j.status === 'running');
    const last = jobs.find((j) => j.status === 'done' || j.status === 'failed') ?? null;
    // The newest run that said what is left: a finished one, or a cancelled one (it stopped, and said so).
    const counted = (j: (typeof jobs)[number]) => {
      const r = j.result && typeof j.result === 'object' ? (j.result as Record<string, unknown>) : null;
      return (j.status === 'done' || j.status === 'cancelled') && r && countOf(r.remaining) !== null ? r : null;
    };
    const said = jobs.find((j) => counted(j) !== null) ?? null;
    let remaining = said ? countOf(counted(said)!.remaining) : null;
    let note = said ? cleanNote(counted(said)!.remainingNote) : null;
    let remainingAt = said?.finishedAt ?? null;
    let remainingFrom: ScheduleState['remainingFrom'] = remaining === null ? null : 'run';
    // ...or the feature's live count, when it is newer (written at start or after a run that failed).
    const live = liveBacklog(s.id);
    if (live && (remaining === null || remainingAt === null || live.at > remainingAt)) {
      remaining = live.remaining;
      note = live.note;
      remainingAt = live.at;
      remainingFrom = 'live';
    }
    out.push({
      schedule: s.id,
      job: s.job,
      everyMs: s.everyMs,
      last: last ? { id: last.id, status: last.status as 'done' | 'failed', finishedAt: last.finishedAt, error: last.error ? redact(last.error).slice(0, 300) : null } : null,
      active,
      remaining,
      note: remaining ? note : null,
      remainingAt: remaining === null ? null : remainingAt,
      remainingFrom,
    });
  }
  return out;
}

/** Schedules whose newest run said work is left (remaining > 0). */
export const unfinished = (states = scheduleStates()) => states.filter((s) => (s.remaining ?? 0) > 0);

/** A failed last run that is not just the server stopping mid-run ("interrupted: ..."). */
export const failedRun = (s: ScheduleState) => s.last?.status === 'failed' && !/^interrupted\b/i.test(s.last.error ?? '');
