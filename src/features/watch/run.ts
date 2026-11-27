/**
 * Running a watchlist: run its query (fresh values at each chain's head when 'latest' would reuse older ones), run it
 * again at the same blocks while some values are incomplete (settle passes), diff the list against the stored
 * baseline by (chain, address), part by part of each value, store the run and its alerts, move the baseline forward,
 * and hand the alerts to the watchlist's webhooks.
 *
 * Settle passes: at a fresh block the valuation parts that are bounded or time-limited (an adapter's lookup budget or
 * deadline, a price source's deadline, a balance read the RPC dropped) leave many values incomplete, and a drop to an
 * incomplete value is not certain. Everything that answered is cached at that block, so another pass of the same query
 * at the same blocks asks only for what is missing: up to settlePasses() more passes, started within SETTLE_MS of the
 * first one's end, stopping as soon as a pass completes nothing more. The last pass is the run's list and commitment.
 *
 * The valuation setup (value rules, adapters, price sources) is stored with the baseline: a run under another setup
 * (a feature that did not load, a cron with other BLAST_FEATURES, a core upgrade) takes every reference again quietly
 * (`revalued`), since values measured under two setups are not comparable.
 *
 * Two runs of one watchlist never overlap: the job runner keeps one queued or running 'watch:run' job per watchlist
 * (dedupe key), and every run first takes a lease on the watchlist row (running_since / running_by), so a CLI run
 * and a server run on the same database cannot overlap either. The run refreshes its lease every 15 s; a lease left
 * by a process that died (a crash, a kill) expires after RUN_LEASE_SEC (2 minutes). A run whose job is aborted (the
 * server stops, or the job is cancelled) gives the lease back at once.
 *
 * A run stores its result only under the query epoch it started with: changing the query bumps the epoch, so a run of
 * the old query that finishes after the change is recorded as 'superseded' and stores nothing (no baseline, alerts or
 * deliveries); the next run sets the new query's baseline. Rules, the interval and the baseline are read again when
 * the query returns, so an edit made while it ran applies at once.
 *
 * A failed run keeps the previous baseline and raises one 'error' alert per streak of failures (later failures update
 * that alert instead of adding more).
 */
import crypto from 'node:crypto';
import { errText, redact } from '../../config.ts';
import { getContract, now, stmt, tx } from '../../db/db.ts';
import { httpError, type Query, type QueryResult } from '../../core/registry.ts';
import { submitJob } from '../../core/jobs.ts';
import { runQuery } from '../../query/engine.ts';
import { log as coreLog } from '../../util/log.ts';
import { DEFAULT_RULES, HELD_ALERT_RUNS, MAX_INTERVAL_SEC, backoffSec, capAlerts, diffRuns, queryChainsOf, rowHeldOpen, rowKey, runnableQuery, type DiffSummary, type Rules } from './logic.ts';
import {
  RUN_LEASE_SEC,
  discoveryState,
  dueLists,
  getDiscoverySettings,
  getWatchRow,
  insertAlert,
  packBaseline,
  parseJson,
  prune,
  requireWatch,
  leaseRefreshMs,
  unpackBaseline,
  type WatchRow,
} from './store.ts';
import { effectiveEveryMin } from './sources.ts';
import { describeSetupChange, pinnedBlocks, settledness, valuationSignature, valuedBlocks, type Settledness } from './values.ts';
import { deliver, deliverOpen, encryptLegacyUrls, getDeliveryJson, queueDeliveries, senderActive, staleDeliveryCount, wakeSender, type DeliveryJson } from './webhooks.ts';

export const TRIGGERS = ['schedule', 'manual', 'cli', 'discovery', 'create'] as const;
export type Trigger = (typeof TRIGGERS)[number];

export type RunCtx = {
  trigger: Trigger;
  jobId?: string | null;
  signal?: AbortSignal;
  log?: (m: string) => void;
  progress?: (done: number, total?: number, note?: string) => void;
  /** Send the run's webhook deliveries (default true): in the server the sender service does it, elsewhere the run. */
  deliver?: boolean;
};

export type RunSummary = DiffSummary & {
  alerts: number;
  alertsDropped: number;
  valuesIncomplete: boolean;
  settledVia: string;
  prevPartial: boolean;
  baselinePartial: boolean;
  /** Passes of the query this run took (1, plus the settle passes at the same blocks). */
  passes: number;
  /** What changed in the valuation setup since the baseline (every reference was taken again), or null. */
  setupChange: string | null;
  /** Seconds until the next run when a drop is held (min(interval, HELD_CONFIRM_SEC): it is looked at again at a new block), else null. */
  confirmAt?: number | null;
  /**
   * Chains whose head block could not be read when the run wanted fresh values there: they were valued at 'latest',
   * which reuses values up to 6 hours old, so a drain in between shows only once the RPC answers again.
   */
  staleChains?: { chainId: number; block: number | null; reason: string }[];
};

export type RunOutcome = {
  watchId: number;
  runId: number | null;
  status: 'baseline' | 'ok' | 'failed' | 'cancelled' | 'skipped' | 'superseded';
  reason?: string;
  commitmentId: string | null;
  prevCommitmentId: string | null;
  deployments: number | null;
  returned: number | null;
  totalUsd: number | null;
  truncated: boolean;
  partial: boolean;
  summary: RunSummary | null;
  deliveries: Pick<DeliveryJson, 'id' | 'webhookId' | 'status' | 'httpStatus' | 'errorCode' | 'attempts'>[];
  error?: string;
  tookMs: number;
};

/** Fresh valuations one watch run may start (BLAST_WATCH_MAX_VALUATIONS, default 20000): a guard against a watch on half the chain. */
export const maxValuations = () => {
  const n = Number(process.env.BLAST_WATCH_MAX_VALUATIONS);
  return Number.isInteger(n) && n > 0 ? n : 20_000;
};

/** Settle passes a run may take after its first one while values are incomplete (BLAST_WATCH_SETTLE_PASSES, 0 to 5, default 3). */
export const settlePasses = () => {
  const raw = process.env.BLAST_WATCH_SETTLE_PASSES;
  const n = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 5 ? n : 3;
};
/** A settle pass starts only within this long after the first pass ended (each one costs only what is still missing). */
export const SETTLE_MS = 5 * 60_000;
/**
 * A run that holds a drop (the new value lacked a part the reference had, after every settle pass) brings the next
 * run forward to at most this long (never later than one interval), and that run values fresh at the head: the drop
 * is then either measured with the missing parts (certain, or gone) or held a second time and alerted (`held: true`),
 * within minutes instead of a whole interval.
 */
export const HELD_CONFIRM_SEC = 15 * 60;

const sameList = (a: readonly string[] | null, b: readonly string[]) => !!a && a.length === b.length && a.every((x, i) => x === b[i]);

const claimList = (id: number, token: string): boolean => {
  const t = now();
  return Number(stmt('UPDATE watch_lists SET running_since = ?, running_by = ? WHERE id = ? AND (running_since IS NULL OR running_since < ?)').run(t, token, id, t - RUN_LEASE_SEC).changes) > 0;
};
const refreshLease = (id: number, token: string) => stmt('UPDATE watch_lists SET running_since = ? WHERE id = ? AND running_by = ?').run(now(), id, token);
const releaseList = (id: number, token: string) => stmt('UPDATE watch_lists SET running_since = NULL, running_by = NULL WHERE id = ? AND running_by = ?').run(id, token);

const blank = (watchId: number, status: RunOutcome['status'], t0: number, extra: Partial<RunOutcome> = {}): RunOutcome => ({
  watchId,
  runId: null,
  status,
  commitmentId: null,
  prevCommitmentId: null,
  deployments: null,
  returned: null,
  totalUsd: null,
  truncated: false,
  partial: false,
  summary: null,
  deliveries: [],
  tookMs: Date.now() - t0,
  ...extra,
});

const SUPERSEDED = 'the query changed while this run was in progress; nothing was stored (the next run sets the new baseline)';

/** The blocks of the last run that stored a list (what 'latest' would reuse values from). */
const lastBlocks = (watchId: number): Record<string, number | null> =>
  parseJson<Record<string, number | null>>(
    (stmt("SELECT blocks FROM watch_runs WHERE watch_id = ? AND status IN ('ok', 'baseline') ORDER BY id DESC LIMIT 1").get(watchId) as { blocks: string | null } | undefined)?.blocks,
    {},
  );

/** Rows of `keys` ("<chainId>:<address>") first indexed at or after `since`. */
function indexedSince(keys: { chainId: number; address: string }[], since: number): Set<string> {
  const out = new Set<string>();
  const byChain = new Map<number, string[]>();
  for (const k of keys) byChain.set(k.chainId, [...(byChain.get(k.chainId) ?? []), k.address]);
  for (const [chainId, list] of byChain)
    for (let i = 0; i < list.length; i += 400) {
      const part = list.slice(i, i + 400);
      for (const r of stmt(`SELECT address FROM contracts WHERE chain_id = ? AND discovered_at >= ? AND address IN (${part.map(() => '?').join(',')})`).all(chainId, since, ...part) as {
        address: string;
      }[])
        out.add(rowKey(chainId, r.address));
    }
  return out;
}

/** Run one watchlist now. Never throws for a failing query (that is a 'failed' run with an 'error' alert). */
export async function runWatch(watchId: number, ctx: RunCtx): Promise<RunOutcome> {
  const t0 = Date.now();
  const say = ctx.log ?? ((m: string) => coreLog.info(`watch ${watchId}: ${m}`));
  const w0 = requireWatch(watchId);
  if (ctx.trigger === 'schedule' && w0.enabled !== 1) return blank(watchId, 'skipped', t0, { reason: 'turned off' });
  const token = crypto.randomBytes(8).toString('hex');
  if (!claimList(watchId, token)) {
    say('skipped: another run of this watchlist is in progress');
    return blank(watchId, 'skipped', t0, { reason: 'another run of this watchlist is in progress' });
  }
  const started = now();
  let runId: number | null = null;
  /** 'query' until the query returned; an abort during it stops the run (the query itself cannot be stopped). */
  let phase = 'query' as 'query' | 'store' | 'deliver';
  let stopped = null as 'cancelled' | 'interrupted' | null;
  const heartbeat = setInterval(() => {
    try {
      refreshLease(watchId, token);
    } catch {
      /* the database closed under us (shutdown): the lease expires on its own */
    }
  }, leaseRefreshMs());
  heartbeat.unref();
  const onAbort = () => {
    if (phase !== 'query' || runId === null || stopped) return;
    const reason = ctx.signal?.reason;
    stopped = reason instanceof Error && reason.message === 'cancelled' ? 'cancelled' : 'interrupted';
    try {
      stopRun(watchId, runId, token, t0, stopped, redact(errText(reason ?? 'aborted')).slice(0, 200));
    } catch {
      /* the database closed under us: the lease expires on its own */
    }
  };
  ctx.signal?.addEventListener('abort', onAbort, { once: true });
  const stoppedOutcome = () => blank(watchId, stopped === 'cancelled' ? 'cancelled' : 'failed', t0, { runId, ...(stopped === 'interrupted' ? { error: 'interrupted' } : {}) });
  try {
    stmt("UPDATE watch_runs SET status = 'failed', error = 'interrupted', finished_at = ? WHERE watch_id = ? AND status = 'running'").run(started, watchId);
    runId = Number(
      stmt("INSERT INTO watch_runs(watch_id, status, trigger, job_id, started_at) VALUES (?, 'running', ?, ?, ?)").run(watchId, ctx.trigger, ctx.jobId ?? null, started).lastInsertRowid,
    );
    if (ctx.signal?.aborted) onAbort(); // aborted before the listener was in place
    if (stopped) return stoppedOutcome();
    const w = getWatchRow(watchId, true)!;
    const epoch = w.epoch;
    const stored = parseJson<Query>(w.query, {});
    ctx.progress?.(0, 3, 'running the query');
    // A drop the previous run held needs another observation at a new block (see HELD_CONFIRM_SEC): value fresh.
    const confirm = (unpackBaseline(w.baseline)?.rows ?? []).some(rowHeldOpen);
    const unreadable: { chainId: number; reason: string }[] = [];
    const pins = await pinnedBlocks(queryChainsOf(stored), lastBlocks(watchId), w.interval_sec, say, { fresh: confirm, unreadable });
    if (stopped) return stoppedOutcome();

    const queryOpts = (priority: 'interactive' | 'background') => ({
      allowPartial: true,
      beforeValuation: (uncached: number) => {
        const max = maxValuations();
        if (uncached > max) throw httpError(422, `This watch needs ${uncached} fresh valuations, more than the ${max} one run may start (BLAST_WATCH_MAX_VALUATIONS): narrow the query.`);
      },
      // Who waits for the values: nobody for a scheduled or discovery-triggered run, nor for a settle pass, so their
      // lookups on shared quotas (Blockscout PRO credits) are background work (RunOptions.priority, handed to the
      // valuation adapters).
      priority,
    });
    const firstPriority = ctx.trigger === 'schedule' || ctx.trigger === 'discovery' ? 'background' : 'interactive';
    let result: QueryResult;
    try {
      result = await runQuery(runnableQuery(stored, pins), queryOpts(firstPriority));
    } catch (e) {
      if (stopped) return stoppedOutcome();
      phase = 'store';
      return await fail(watchId, runId, token, epoch, t0, e, ctx);
    }
    if (stopped) return stoppedOutcome(); // stopped while the query ran: its lease and run row were settled then

    // Settle passes: the same query at the same blocks while values are incomplete (see the module comment).
    let values: Settledness = settledness(result);
    let passes = 1;
    const settleUntil = Date.now() + SETTLE_MS;
    while (values.unsettled > 0 && passes <= settlePasses() && Date.now() < settleUntil && !ctx.signal?.aborted) {
      const at = valuedBlocks(result.blocks);
      if (!Object.keys(at).length || getWatchRow(watchId)?.epoch !== epoch) break; // nothing to pin; or superseded (stored below)
      ctx.progress?.(1, 3, `settling values: pass ${passes + 1}, ${values.unsettled} incomplete`);
      let next: QueryResult;
      try {
        next = await runQuery(runnableQuery(stored, at), queryOpts('background'));
      } catch (e) {
        if (stopped) return stoppedOutcome();
        say(`settle pass ${passes + 1} failed (${redact(errText(e)).slice(0, 200)}); the run keeps pass ${passes}`);
        break;
      }
      if (stopped) return stoppedOutcome();
      passes++;
      const v = settledness(next);
      const progressed = v.unsettled < values.unsettled;
      result = next;
      values = v;
      if (!progressed) break; // nothing more answered: another pass now would not help
    }
    if (stopped) return stoppedOutcome(); // aborted between passes: settled by onAbort, as during the query
    phase = 'store';
    refreshLease(watchId, token);
    ctx.progress?.(1, 3, 'comparing with the baseline');

    // As the watchlist is now: an edit made while the query ran (rules, interval) applies; a new query supersedes.
    const cur0 = getWatchRow(watchId, true);
    if (!cur0 || cur0.running_by !== token) return leaseLost(watchId, runId, t0);
    if (cur0.epoch !== epoch) return supersede(watchId, runId, token, t0, say);
    const rules: Rules = { ...DEFAULT_RULES, ...parseJson<Partial<Rules>>(cur0.rules, {}) };
    const prevBase = unpackBaseline(cur0.baseline);
    const prev = prevBase?.rows ?? null;
    const prevPartial = prev !== null && cur0.baseline_partial === 1;
    const truncated = result.counts.deployments > result.results.length;
    // Values measured under another valuation setup are not comparable: every reference is taken again, quietly.
    const sig = valuationSignature();
    const revalue = prevBase !== null && stored.value !== false && !(prevBase.sig === sig && sameList(prevBase.parts, values.parts));
    const setupChange = revalue ? describeSetupChange(prevBase?.sig ?? null, sig) : null;
    const cur = result.results.map((r) => ({
      chainId: r.chainId,
      address: r.address,
      usd: r.totalUsd,
      name: r.name,
      match: r.match,
      rank: r.rank,
      factory: r.factory,
      parts: values.mask(r.chainId, r.address),
      block: result.blocks[String(r.chainId)] ?? null,
    }));
    let since: Set<string> | undefined;
    if (prevPartial) {
      const known = new Set((prev ?? []).map((x) => rowKey(x[0], x[1])));
      since = indexedSince(
        cur.filter((r) => !known.has(rowKey(r.chainId, r.address))),
        cur0.baseline_started_at ?? started,
      );
    }
    const diff = diffRuns({
      prev,
      prevCutUsd: cur0.baseline_cut,
      prevPartial,
      indexedSince: since,
      cur,
      rules,
      curTruncated: truncated,
      curPartial: result.partial,
      full: values.full,
      partNames: values.parts,
      revalue,
    });
    // Most important first (capAlerts orders them): the webhook payloads carry them in this order, and they are stored
    // in the reverse one, so the inbox (newest id first) shows a run's most important alert on top.
    const { kept, dropped } = capAlerts(diff.alerts);
    for (const a of kept) {
      a.details.block = result.blocks[String(a.chainId)] ?? null;
      if (a.kind === 'gone') a.details.name = (getContract(a.chainId, a.address)?.name ?? null)?.slice(0, 120) ?? null;
    }
    const baseline = prev === null;
    const baselinePartial = baseline ? result.partial : prevPartial && result.partial;
    const status: RunOutcome['status'] = baseline ? 'baseline' : 'ok';
    const summary: RunSummary = {
      ...diff.summary,
      alerts: kept.length,
      alertsDropped: dropped,
      valuesIncomplete: values.unsettled > 0,
      settledVia: values.via,
      prevPartial,
      baselinePartial,
      passes,
      setupChange,
    };
    const factories = [...new Set(result.results.map((r) => r.factory).filter((f): f is string => !!f))].slice(0, 500);
    // A drop held for its first time is looked at again soon, at a new block, instead of one interval later.
    const heldOpen = diff.rows.some(rowHeldOpen);
    summary.confirmAt = heldOpen ? Math.min(cur0.interval_sec, HELD_CONFIRM_SEC) : null;
    // A chain whose head could not be read was valued at 'latest': say so, with the block its values were taken at.
    if (unreadable.length)
      summary.staleChains = unreadable.map((u) => ({ chainId: u.chainId, block: result.blocks[String(u.chainId)] ?? null, reason: u.reason }));
    const t = now();
    const prevCommitment = cur0.last_commitment_id;
    const commitmentId = result.commitment?.id ?? null;
    const alertIds: number[] = [];
    const ok = tx(() => {
      const held = stmt(
        `UPDATE watch_lists SET baseline = ?, baseline_cut = ?, baseline_at = ?, baseline_rows = ?, baseline_partial = ?, baseline_started_at = ?, factories = ?, last_run_at = ?,
           last_run_id = ?, last_status = ?, last_error = NULL, last_commitment_id = ?, fail_streak = 0, next_run_at = ? + MIN(interval_sec, ?), running_since = NULL, running_by = NULL
         WHERE id = ? AND running_by = ? AND epoch = ?`,
      ).run(
        packBaseline({ rows: diff.rows, parts: values.parts, sig }),
        diff.cutUsd,
        t,
        diff.rows.length,
        baselinePartial ? 1 : 0,
        started,
        JSON.stringify(factories),
        t,
        runId,
        status,
        commitmentId,
        t,
        heldOpen ? HELD_CONFIRM_SEC : MAX_INTERVAL_SEC,
        watchId,
        token,
        epoch,
      );
      if (!Number(held.changes)) return false;
      for (const a of [...kept].reverse()) alertIds.unshift(insertAlert({ watchId, runId, kind: a.kind, chainId: a.chainId, address: a.address, details: a.details }));
      stmt(
        `UPDATE watch_runs SET status = ?, finished_at = ?, took_ms = ?, commitment_id = ?, prev_commitment_id = ?, blocks = ?, deployments = ?, returned = ?, total_usd = ?,
           truncated = ?, partial = ?, summary = ? WHERE id = ?`,
      ).run(
        status,
        t,
        Date.now() - t0,
        commitmentId,
        prevCommitment,
        JSON.stringify(result.blocks),
        result.counts.deployments,
        result.results.length,
        result.totalUsd,
        truncated ? 1 : 0,
        result.partial ? 1 : 0,
        JSON.stringify({ ...summary, warnings: [...staleWarnings(summary), ...result.warnings].slice(0, 5).map((x) => x.slice(0, 300)) }),
        runId,
      );
      return true;
    });
    if (!ok) {
      // Nothing else writes between the read above and this transaction in this process: another process did.
      const now0 = getWatchRow(watchId);
      if (now0 && now0.running_by === token && now0.epoch !== epoch) return supersede(watchId, runId, token, t0, say);
      return leaseLost(watchId, runId, t0);
    }
    const s = summary;
    say(
      `${status}: ${result.counts.deployments} deployments${passes > 1 ? ` (${passes} passes)` : ''}, ${baseline ? 'baseline set' : `${s.new} new, ${s.gone} gone, ${s.up} up, ${s.down} down`}${
        s.unsettled
          ? `, ${s.unsettled} values incomplete (${s.heldDown} drops held${s.unmeasured ? `, ${s.unmeasured} of them not measured` : ''}, ${s.heldAlerted} alerted after ${HELD_ALERT_RUNS} held runs, ${s.unknown} value-unknown alerts, ${s.rebased} rises re-based)`
          : ''
      }${s.revalued ? `, ${s.revalued} references taken again (${setupChange})` : ''}${dropped ? ` (${dropped} alerts over the cap not stored)` : ''}`,
    );
    for (const m of staleWarnings(s)) say(m);
    const outcome: RunOutcome = {
      watchId,
      runId,
      status,
      commitmentId,
      prevCommitmentId: prevCommitment,
      deployments: result.counts.deployments,
      returned: result.results.length,
      totalUsd: result.totalUsd,
      truncated,
      partial: result.partial,
      summary,
      deliveries: [],
      tookMs: Date.now() - t0,
    };
    phase = 'deliver';
    ctx.progress?.(2, 3, 'delivering webhooks');
    outcome.deliveries = await sendDeliveries(queueDeliveries(watchId, runId, alertIds), ctx);
    stmt("UPDATE watch_runs SET summary = json_set(COALESCE(summary, '{}'), '$.deliveries', ?) WHERE id = ?").run(outcome.deliveries.length, runId);
    ctx.progress?.(3, 3, 'done');
    outcome.tookMs = Date.now() - t0;
    return outcome;
  } catch (e) {
    // Unexpected (a database error): record it as a failed run when there is one, then give the lease back.
    if (runId !== null && phase !== 'deliver' && !stopped) {
      const w = getWatchRow(watchId);
      if (w) return await fail(watchId, runId, token, w.epoch, t0, e, ctx);
    }
    releaseList(watchId, token);
    throw e;
  } finally {
    clearInterval(heartbeat);
    ctx.signal?.removeEventListener('abort', onAbort);
  }
}

/** The run note for each chain whose head could not be read (values taken at 'latest', maybe hours old). */
function staleWarnings(s: RunSummary): string[] {
  return (s.staleChains ?? []).map(
    (c) =>
      `Watch: the head block of chain ${c.chainId} could not be read (${c.reason}), so it was valued at 'latest'${c.block !== null ? ` (block ${c.block})` : ''}, which reuses values up to 6 hours old: a drain since then shows once the RPC answers again.`,
  );
}

/**
 * Hand a run's deliveries over: to the sender service when it runs in this process (the run does not wait for slow
 * receivers), else send them here, all webhooks of the run at once (CLI runs, tests). `deliver: false` leaves them
 * pending for the sender, `watch:deliver` or the next `watch run --due`.
 */
async function sendDeliveries(ids: string[], ctx: RunCtx): Promise<RunOutcome['deliveries']> {
  if (!ids.length) return [];
  const brief = (d: DeliveryJson) => ({ id: d.id, webhookId: d.webhookId, status: d.status, httpStatus: d.httpStatus, errorCode: d.errorCode, attempts: d.attempts });
  if (ctx.deliver === false || senderActive()) {
    if (ctx.deliver !== false) wakeSender();
    return ids.map((id) => getDeliveryJson(id)).filter((d): d is DeliveryJson => !!d).map(brief);
  }
  const sent = await Promise.all(ids.map((id) => deliver(id, { signal: ctx.signal, log: ctx.log }).catch(() => null)));
  return sent.filter((d): d is DeliveryJson => !!d).map(brief);
}

/**
 * The job was aborted while its query ran: record the run (cancelled, or interrupted when the server stops), give the
 * lease back at once, and after a cancel move a due watchlist one interval on (the next tick would otherwise start the
 * same run again right away). Synchronous: the server aborts its jobs before it closes the database.
 */
function stopRun(watchId: number, runId: number, token: string, t0: number, kind: 'cancelled' | 'interrupted', reason: string) {
  const t = now();
  tx(() => {
    stmt("UPDATE watch_runs SET status = ?, finished_at = ?, took_ms = ?, error = ? WHERE id = ? AND status = 'running'").run(
      kind === 'cancelled' ? 'cancelled' : 'failed',
      t,
      Date.now() - t0,
      kind === 'cancelled' ? 'cancelled while the query ran; nothing was stored' : `interrupted: ${reason}`,
      runId,
    );
    if (kind === 'cancelled')
      stmt('UPDATE watch_lists SET next_run_at = CASE WHEN next_run_at IS NULL OR next_run_at <= ? THEN ? + interval_sec ELSE next_run_at END WHERE id = ? AND running_by = ?').run(t, t, watchId, token);
    releaseList(watchId, token);
  });
}

function supersede(watchId: number, runId: number, token: string, t0: number, say: (m: string) => void): RunOutcome {
  tx(() => {
    stmt("UPDATE watch_runs SET status = 'superseded', finished_at = ?, took_ms = ?, error = ? WHERE id = ?").run(now(), Date.now() - t0, SUPERSEDED, runId);
    releaseList(watchId, token);
  });
  say(`superseded: ${SUPERSEDED}`);
  return blank(watchId, 'superseded', t0, { runId, reason: SUPERSEDED });
}

function leaseLost(watchId: number, runId: number, t0: number): RunOutcome {
  stmt("UPDATE watch_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run('the lease on this watchlist was lost (another run took over); nothing was stored', now(), runId);
  return blank(watchId, 'failed', t0, { runId, error: 'lease lost' });
}

/** A failed run: the baseline stays, the next try comes sooner, and one 'error' alert covers the whole streak. */
async function fail(watchId: number, runId: number, token: string, epoch: number, t0: number, e: unknown, ctx: RunCtx): Promise<RunOutcome> {
  const msg = redact(errText(e)).replace(/\s+/g, ' ').slice(0, 500);
  const t = now();
  let alertId: number | null = null;
  let outcome = 'failed' as 'failed' | 'superseded' | 'lost';
  let streak = 0;
  tx(() => {
    const w = getWatchRow(watchId);
    if (!w || w.running_by !== token) {
      outcome = 'lost'; // another run took the watchlist over: it reports for itself
      stmt("UPDATE watch_runs SET status = 'failed', finished_at = ?, took_ms = ?, error = ? WHERE id = ?").run(t, Date.now() - t0, msg, runId);
      return;
    }
    if (w.epoch !== epoch) {
      outcome = 'superseded'; // a failure of the old query says nothing about the new one
      return;
    }
    streak = w.fail_streak + 1;
    stmt("UPDATE watch_runs SET status = 'failed', finished_at = ?, took_ms = ?, error = ? WHERE id = ?").run(t, Date.now() - t0, msg, runId);
    stmt(
      `UPDATE watch_lists SET last_status = 'failed', last_error = ?, last_run_at = ?, last_run_id = ?, fail_streak = ?, next_run_at = ? + MAX(300, MIN(interval_sec, ?)),
         running_since = NULL, running_by = NULL WHERE id = ? AND running_by = ?`,
    ).run(msg, t, runId, streak, t, backoffSec(streak), watchId, token);
    const open = w.fail_streak > 0 ? (stmt("SELECT id, details FROM watch_alerts WHERE watch_id = ? AND kind = 'error' ORDER BY id DESC LIMIT 1").get(watchId) as { id: number; details: string } | undefined) : undefined;
    if (open) {
      const d = parseJson<Record<string, unknown>>(open.details, {});
      stmt('UPDATE watch_alerts SET details = ? WHERE id = ?').run(JSON.stringify({ ...d, message: msg, failures: streak, lastAt: t, lastRunId: runId }), open.id);
    } else alertId = insertAlert({ watchId, runId, kind: 'error', chainId: null, address: null, details: { message: msg, failures: 1, firstAt: t, lastAt: t } });
  });
  const say = ctx.log ?? ((m: string) => coreLog.warn(`watch ${watchId}: ${m}`));
  if (outcome === 'superseded') return supersede(watchId, runId, token, t0, say);
  if (outcome === 'lost') return blank(watchId, 'failed', t0, { runId, error: msg });
  say(`run failed (${streak} in a row; the baseline is kept): ${msg}`);
  const deliveries = alertId === null ? [] : await sendDeliveries(queueDeliveries(watchId, runId, [alertId]), ctx);
  return blank(watchId, 'failed', t0, { runId, error: msg, deliveries });
}

/* ------------------------------------------------------------------ the scheduler */

/** BLAST_WATCH_SCHEDULER=off pauses scheduled runs and discovery (the tick does nothing). */
export const schedulerOff = () => process.env.BLAST_WATCH_SCHEDULER === 'off';

/** How often the server's tick looks for due work (BLAST_WATCH_TICK_MS, at least 10 s, default 60 s). */
export const tickMs = () => {
  const n = Number(process.env.BLAST_WATCH_TICK_MS);
  return Number.isFinite(n) && n >= 10_000 ? Math.min(n, 3_600_000) : 60_000;
};

/**
 * The server's scheduler (service watch:scheduler): a tick at start and every tickMs(), in this process. Not a
 * registerSchedule: a schedule's job waits for the job runner's one scheduled slot, which every feature's schedules
 * share, so another feature's long scheduled job (live, a bytecode backfill held it for 14 minutes) would
 * hold due watchlists back. A tick is synchronous (a few queries and job submissions), so ticks never overlap.
 */
export function startScheduler(ctx: { signal: AbortSignal; log: (m: string) => void }): void {
  const once = () => {
    if (ctx.signal.aborted) return;
    try {
      tick({ log: ctx.log });
    } catch (e) {
      ctx.log(`tick failed: ${redact(errText(e)).slice(0, 300)}`);
    }
  };
  const timer = setInterval(once, tickMs());
  timer.unref();
  ctx.signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  setImmediate(once);
}

/**
 * New watch:run jobs one tick submits at most, so a burst of due watchlists is spread over ticks (the most overdue
 * first) instead of queueing ahead of everything else in the job runner at once.
 */
export const RUNS_PER_TICK = 3;

/**
 * One tick of the server's scheduler (startScheduler; the job 'watch:tick' does the same once): submit a 'watch:run'
 * for the due watchlists, most overdue first and at most RUNS_PER_TICK new ones (one per watchlist: the job key is the
 * watchlist id, and a running one holds its lease), a 'watch:discover' for every chain whose discovery is on and due,
 * and wake the sender for deliveries left behind (or submit 'watch:deliver' when no sender runs); mark runs whose lease
 * was given up as interrupted; prune old rows. Runs and discovery go to the default lane: they take minutes (a run's
 * query and its settle passes), and the scheduled lane's one slot is shared by every feature's schedules.
 */
export function tick(ctx: { log?: (m: string) => void } = {}) {
  if (schedulerOff()) return { off: true };
  const t = now();
  const submitted: { watchId: number; jobId: string }[] = [];
  const deduped: { watchId: number; jobId: string }[] = [];
  const errors: string[] = [];
  let waiting = 0;
  for (const w of dueLists(t, 100)) {
    if (w.running_since !== null && w.running_since > t - RUN_LEASE_SEC) continue; // a run (maybe in another process) holds it
    if (submitted.length >= RUNS_PER_TICK) {
      waiting++; // the next tick submits it (unless it is queued already: dedupe)
      continue;
    }
    try {
      const r = submitJob('watch:run', { watchId: w.id, trigger: 'schedule' });
      (r.deduped ? deduped : submitted).push({ watchId: w.id, jobId: r.id });
    } catch (e) {
      errors.push(`watchlist ${w.id}: ${redact(errText(e)).slice(0, 200)}`);
    }
  }
  const discovery: { chainId: number; jobId: string; deduped: boolean }[] = [];
  const state = discoveryState();
  for (const [id, s] of Object.entries(getDiscoverySettings().chains)) {
    if (!s.enabled) continue;
    const last = state[id]?.lastRunAt ?? null;
    // On the Sourcify path at most every SOURCIFY_MIN_EVERY_MIN minutes: its daily listing budget is shared.
    if (last !== null && t < last + effectiveEveryMin(Number(id), s.everyMin) * 60) continue;
    try {
      const r = submitJob('watch:discover', { chainId: Number(id), trigger: 'schedule' });
      discovery.push({ chainId: Number(id), jobId: r.id, deduped: r.deduped });
    } catch (e) {
      errors.push(`discovery on chain ${id}: ${redact(errText(e)).slice(0, 200)}`);
    }
  }
  let deliverJob: string | null = null;
  const stale = staleDeliveryCount();
  if (stale > 0) {
    if (senderActive()) wakeSender();
    else
      try {
        deliverJob = submitJob('watch:deliver', {}).id;
      } catch (e) {
        errors.push(`deliveries: ${redact(errText(e)).slice(0, 200)}`);
      }
  }
  // A run row left 'running' whose watchlist no longer holds a live lease: its process stopped.
  const interrupted = Number(
    stmt(
      `UPDATE watch_runs SET status = 'failed', error = 'interrupted', finished_at = ? WHERE status = 'running' AND started_at < ?
         AND watch_id NOT IN (SELECT id FROM watch_lists WHERE running_since IS NOT NULL AND running_since >= ?)`,
    ).run(t, t - 60, t - RUN_LEASE_SEC).changes,
  );
  const pruned = prune(t);
  try {
    encryptLegacyUrls();
  } catch (e) {
    errors.push(`webhook URLs: ${redact(errText(e)).slice(0, 200)}`);
  }
  for (const e of errors) ctx.log?.(e);
  if (submitted.length) ctx.log?.(`submitted runs for watchlists ${submitted.map((s) => s.watchId).join(', ')}`);
  return { submitted, deduped, waiting, discovery, deliverJob, staleDeliveries: stale, interrupted, pruned, errors };
}

/** CLI `watch run --due`: run every due watchlist in this process, one after another, then send what is left. */
export async function runDue(ctx: Omit<RunCtx, 'trigger'> & { trigger?: Trigger } = {}): Promise<RunOutcome[]> {
  const out: RunOutcome[] = [];
  for (const w of dueLists(now(), 100)) {
    if (ctx.signal?.aborted) break;
    out.push(await runWatch(w.id, { ...ctx, trigger: ctx.trigger ?? 'cli' }));
  }
  if (!ctx.signal?.aborted && ctx.deliver !== false) await deliverOpen({ signal: ctx.signal, log: ctx.log });
  return out;
}

export type { WatchRow };
