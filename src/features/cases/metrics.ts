/**
 * Case metrics: how far notification and mitigation have come, how fast, and how much value is still exposed.
 *
 * Times are measured from when a target entered the case (added_at; for targets from the source list that is the
 * moment the case was opened), so a slow start counts against the responders too. Medians and p90s interpolate
 * linearly between ranks. Values are the value at risk when the target was added (from the committed list) unless
 * said otherwise; "now" is the latest cases:revalue value where there is one.
 */
import { now, stmt } from '../../db/db.ts';
import { TARGET_STATUSES, MITIGATIONS, requireCase, type TargetStatus } from './model.ts';

export const DAY = 86_400;
/** At most this many points in the daily series; longer cases use wider buckets. */
export const MAX_POINTS = 400;

/** The p-quantile (0..1) of ascending numbers, interpolating linearly; null for none. */
export function quantile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export type DurationStat = { n: number; median: number | null; p90: number | null };
const stat = (values: number[]): DurationStat => {
  const s = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  return { n: s.length, median: quantile(s, 0.5), p90: quantile(s, 0.9) };
};

export type SeriesPoint = {
  /** UTC date of the bucket's first day. */
  day: string;
  /** Bucket start (unix seconds). */
  t: number;
  contactedUsd: number;
  acknowledgedUsd: number;
  mitigatedUsd: number;
  contacted: number;
  acknowledged: number;
  mitigated: number;
};

type Row = {
  status: TargetStatus;
  mitigation: string | null;
  value_open_usd: number | null;
  value_latest_usd: number | null;
  value_latest_at: number | null;
  funds_moved_flag: number;
  added_at: number;
  first_contact_at: number | null;
  acknowledged_at: number | null;
  mitigated_at: number | null;
};

/** Cumulative value and count of events at or before each bucket end. */
function cumulative(events: { t: number; v: number }[], ends: number[]): { usd: number[]; n: number[] } {
  const ev = events.slice().sort((a, b) => a.t - b.t);
  const usd: number[] = [];
  const n: number[] = [];
  let i = 0;
  let sum = 0;
  for (const end of ends) {
    while (i < ev.length && ev[i].t < end) {
      sum += ev[i].v;
      i++;
    }
    usd.push(Math.round(sum * 100) / 100);
    n.push(i);
  }
  return { usd, n };
}

export function caseMetrics(caseId: string, at = now()) {
  const c = requireCase(caseId);
  const rows = stmt(
    `SELECT status, mitigation, value_open_usd, value_latest_usd, value_latest_at, funds_moved_flag, added_at, first_contact_at, acknowledged_at, mitigated_at
     FROM cases_targets WHERE case_id = ?`,
  ).all(caseId) as Row[];

  const byStatus = Object.fromEntries(TARGET_STATUSES.map((s) => [s, 0])) as Record<TargetStatus, number>;
  const byMitigation = Object.fromEntries(MITIGATIONS.map((m) => [m, 0])) as Record<string, number>;
  const toContact: number[] = [];
  const toAck: number[] = [];
  const toMitigate: number[] = [];
  let openUsd = 0;
  let nowUsd = 0;
  let mitigatedUsd = 0;
  let exposedNowUsd = 0;
  let revalued = 0;
  let lastRevaluedAt: number | null = null;
  let flagged = 0;
  const contactEv: { t: number; v: number }[] = [];
  const ackEv: { t: number; v: number }[] = [];
  const mitEv: { t: number; v: number }[] = [];

  for (const r of rows) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    if (r.status === 'mitigated' && r.mitigation) byMitigation[r.mitigation] = (byMitigation[r.mitigation] ?? 0) + 1;
    const open = r.value_open_usd ?? 0;
    const latest = r.value_latest_usd ?? open;
    openUsd += open;
    nowUsd += latest;
    if (r.value_latest_at !== null) {
      revalued++;
      lastRevaluedAt = Math.max(lastRevaluedAt ?? 0, r.value_latest_at);
    }
    if (r.status === 'mitigated') mitigatedUsd += open;
    if (r.status !== 'mitigated' && r.status !== 'not-affected') exposedNowUsd += latest;
    if (r.funds_moved_flag) flagged++;
    if (r.first_contact_at !== null) {
      toContact.push(r.first_contact_at - r.added_at);
      contactEv.push({ t: r.first_contact_at, v: open });
    }
    if (r.acknowledged_at !== null) {
      toAck.push(r.acknowledged_at - r.added_at);
      ackEv.push({ t: r.acknowledged_at, v: open });
    }
    if (r.mitigated_at !== null) {
      toMitigate.push(r.mitigated_at - r.added_at);
      mitEv.push({ t: r.mitigated_at, v: open });
    }
  }

  // Daily (or wider) buckets from the day the case was opened to today, or to the day it was closed.
  const start = Math.floor(c.created_at / DAY) * DAY;
  const last = c.status === 'closed' && c.closed_at ? c.closed_at : Math.max(at, c.created_at);
  const days = Math.floor((last - start) / DAY) + 1;
  const stepDays = Math.max(1, Math.ceil(days / MAX_POINTS));
  const starts: number[] = [];
  for (let t = start; t <= last; t += stepDays * DAY) starts.push(t);
  const ends = starts.map((t) => Math.min(t + stepDays * DAY, last + 1));
  const cc = cumulative(contactEv, ends);
  const ca = cumulative(ackEv, ends);
  const cm = cumulative(mitEv, ends);
  const points: SeriesPoint[] = starts.map((t, i) => ({
    day: new Date(t * 1000).toISOString().slice(0, 10),
    t,
    contactedUsd: cc.usd[i],
    acknowledgedUsd: ca.usd[i],
    mitigatedUsd: cm.usd[i],
    contacted: cc.n[i],
    acknowledged: ca.n[i],
    mitigated: cm.n[i],
  }));

  return {
    caseId,
    asOf: at,
    targets: rows.length,
    byStatus,
    byMitigation,
    /** Seconds from a target entering the case to its first contact, acknowledgement and mitigation. */
    timeTo: { firstContact: stat(toContact), acknowledgement: stat(toAck), mitigation: stat(toMitigate) },
    value: {
      /** Value at risk when the targets were added. */
      openUsd,
      /** Latest known value of every target (the revalued value where there is one, else the value at open). */
      nowUsd,
      /** Value at open of the mitigated targets. */
      mitigatedUsd,
      /** Latest known value of targets that are neither mitigated nor not-affected. */
      exposedNowUsd,
      revalued,
      lastRevaluedAt,
      fundsMovedCandidates: flagged,
    },
    series: { stepDays, points },
  };
}

export type CaseMetrics = ReturnType<typeof caseMetrics>;
