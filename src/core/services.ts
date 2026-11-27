import { redact } from '../config.ts';
import { log } from '../util/log.ts';
import { jobs as jobTypes, onOwnerDisabled, ownerOf, schedules, services, type Schedule, type ServerInfo, type Service } from './registry.ts';
import { submitJob } from './jobs.ts';

/**
 * Lifecycle for registered services and schedules (src/core/registry.ts). Only the server starts them
 * (startServer -> startServices, once per process, after features, migrations and the job runner), so CLI commands
 * and tests that merely load features never run feature timers. They stop on shutdown (stopServices, called by
 * `serve` on SIGINT/SIGTERM) and when their feature is disabled (a failed migration).
 *
 * A schedule submits its job type every `everyMs` in the job runner's scheduled lane (one reserved slot), so it
 * never queues behind long ingest jobs; dedupe keeps at most one queued or running job per job key.
 */

type Running = {
  id: string;
  kind: 'service' | 'schedule';
  owner: string;
  controller: AbortController;
  stop?: () => void | Promise<void>;
  timer?: NodeJS.Timeout;
  startedAt: number;
  error: string | null;
  lastSubmitted: { at: number; jobId: string; deduped: boolean } | null;
};

export type ServiceInfo = {
  id: string;
  kind: 'service' | 'schedule';
  owner: string;
  describe: string | null;
  running: boolean;
  error: string | null;
  everyMs?: number;
  job?: string;
  lastSubmitted?: { at: number; jobId: string; deduped: boolean } | null;
};

const running = new Map<string, Running>();
const failures = new Map<string, string>();
let started = false;

const msg = (e: unknown) => redact(e instanceof Error ? e.message : e).slice(0, 500);

function startService(s: Service, server: ServerInfo | null) {
  const key = `service:${s.id}`;
  const r: Running = { id: s.id, kind: 'service', owner: ownerOf(s), controller: new AbortController(), stop: s.stop?.bind(s), startedAt: Date.now(), error: null, lastSubmitted: null };
  running.set(key, r);
  const onError = (e: unknown) => {
    r.error = msg(e);
    failures.set(key, r.error);
    log.error(`service ${s.id} (${r.owner}) failed: ${r.error}`);
  };
  try {
    const p = s.start({ signal: r.controller.signal, server, log: (m) => log.info(`[${s.id}] ${m}`) });
    if (p && typeof (p as Promise<void>).then === 'function') (p as Promise<void>).catch(onError);
  } catch (e) {
    onError(e);
  }
}

function startSchedule(s: Schedule) {
  const key = `schedule:${s.id}`;
  const r: Running = { id: s.id, kind: 'schedule', owner: ownerOf(s), controller: new AbortController(), startedAt: Date.now(), error: null, lastSubmitted: null };
  running.set(key, r);
  if (!jobTypes().some((j) => j.type === s.job)) {
    r.error = `job type "${s.job}" is not registered`;
    failures.set(key, r.error);
    log.error(`schedule ${s.id} (${r.owner}): ${r.error}; not started`);
    return;
  }
  const tick = () => {
    if (r.controller.signal.aborted) return;
    try {
      const params = typeof s.params === 'function' ? s.params() : (s.params ?? {});
      const { id, deduped } = submitJob(s.job, params, { lane: 'scheduled' });
      r.lastSubmitted = { at: Math.floor(Date.now() / 1000), jobId: id, deduped };
      r.error = null;
    } catch (e) {
      r.error = msg(e);
      log.warn(`schedule ${s.id} (${r.owner}): could not submit ${s.job}: ${r.error}`);
    }
  };
  r.timer = setInterval(tick, s.everyMs);
  r.timer.unref();
  if (s.runAtStart) setImmediate(tick);
}

/** Start every registered service and schedule (once per process; later calls do nothing). */
export function startServices(server: ServerInfo | null = null): void {
  if (started) return;
  started = true;
  for (const s of services()) startService(s, server);
  for (const s of schedules()) startSchedule(s);
  if (running.size) log.info(`services: started ${[...running.values()].map((r) => `${r.kind} ${r.id}`).join(', ')}`);
}

async function stopOne(key: string, reason: string): Promise<void> {
  const r = running.get(key);
  if (!r) return;
  running.delete(key);
  if (r.timer) clearInterval(r.timer);
  r.controller.abort(new Error(reason));
  if (r.stop) {
    try {
      await r.stop();
    } catch (e) {
      log.warn(`${r.kind} ${r.id}: stop() failed: ${msg(e)}`);
    }
  }
}

/** Stop everything that runs (server shutdown). Returns how many were stopped. Later startServices() calls start them again. */
export async function stopServices(reason = 'server stopped'): Promise<number> {
  const keys = [...running.keys()];
  await Promise.all(keys.map((k) => stopOne(k, reason)));
  started = false;
  return keys.length;
}

// A feature disabled while running (its migration failed when loaded late): stop what it started.
onOwnerDisabled((owner, reason) => {
  for (const [key, r] of running) if (r.owner === owner) void stopOne(key, `disabled: ${reason}`);
});

/** Registered services and schedules, with whether they run in this process. */
export function servicesInfo(): ServiceInfo[] {
  const svc: ServiceInfo[] = services().map((s) => {
    const r = running.get(`service:${s.id}`);
    return { id: s.id, kind: 'service', owner: ownerOf(s), describe: s.describe ?? null, running: !!r && !r.error, error: r?.error ?? failures.get(`service:${s.id}`) ?? null };
  });
  const sch: ServiceInfo[] = schedules().map((s) => {
    const r = running.get(`schedule:${s.id}`);
    return {
      id: s.id,
      kind: 'schedule',
      owner: ownerOf(s),
      describe: s.describe ?? null,
      running: !!r?.timer,
      error: r?.error ?? failures.get(`schedule:${s.id}`) ?? null,
      everyMs: s.everyMs,
      job: s.job,
      lastSubmitted: r?.lastSubmitted ?? null,
    };
  });
  return [...svc, ...sch];
}
