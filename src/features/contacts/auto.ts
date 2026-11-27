/**
 * Automatic (query-triggered) contact lookups, process-wide.
 *
 * Anyone who may run a query (an API-token reader included: POST /api/query is not a write) triggers these, so they
 * are bounded no matter how many queries arrive:
 *   - one pending queue per chain (rank order, deduplicated, capped), drained by a single `contacts:refresh`
 *     {chainId, auto: true} job per chain: the job's dedupe key is `auto:<chainId>`, so a second query adds its rows to
 *     the queue the running job is draining instead of starting another job;
 *   - a memo of addresses already tried, so repeated queries do not queue them again for RETRY_AFTER_MS;
 *   - one Etherscan allowance for all of it (AUTO.etherscanPerHour calls an hour, a token bucket), so queries can never
 *     spend more than that of the shared key, however many arrive;
 *   - never a fetch from a domain only a contract's own source names (see refresh.ts `declared`), and no Blockscout
 *     address-API calls (names are for explicit lookups);
 *   - BLAST_CONTACTS_AUTO_LOOKUPS=off turns all of it off (no network during queries, nothing queued): for private
 *     instances that must not reveal what they look at to any third party.
 */
import { jobEvents, submitJob, type JobRecord } from '../../core/jobs.ts';
import { log } from '../../util/log.ts';
import { redact } from '../../config.ts';

export const AUTO = {
  /** Addresses one chain's queue holds at most (oldest dropped first). */
  maxQueue: 5000,
  /** Addresses a running auto job takes per round. */
  batch: 200,
  /** An address already tried is not queued again for this long. */
  retryAfterMs: 30 * 60_000,
  /** Etherscan calls all automatic lookups of this process may make per hour (BLAST_CONTACTS_AUTO_ETHERSCAN_PER_HOUR). */
  etherscanPerHour: 20,
  /** security.txt files (trusted team domains only) one auto round may fetch. */
  securityTxt: 10,
};

/** False when BLAST_CONTACTS_AUTO_LOOKUPS is off/0/false/no: no network during queries and nothing queued. */
export function autoLookupsEnabled(): boolean {
  return !/^(off|0|false|no)$/i.test((process.env.BLAST_CONTACTS_AUTO_LOOKUPS ?? '').trim());
}

const etherscanPerHour = () => {
  const raw = process.env.BLAST_CONTACTS_AUTO_ETHERSCAN_PER_HOUR;
  const n = raw === undefined || raw.trim() === '' ? AUTO.etherscanPerHour : Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : AUTO.etherscanPerHour;
};

/** The process-wide Etherscan allowance of automatic lookups: a token bucket refilled continuously. */
export const autoEtherscan = {
  tokens: Number.NaN,
  at: 0,
  refill(nowMs = Date.now()): number {
    const cap = etherscanPerHour();
    if (!Number.isFinite(this.tokens)) this.tokens = cap;
    this.tokens = Math.min(cap, this.tokens + ((nowMs - this.at) / 3_600_000) * cap);
    this.at = nowMs;
    return this.tokens;
  },
  /** Take one call; false when the allowance is spent. */
  take(): boolean {
    if (autoEtherscan.refill() < 1) return false;
    autoEtherscan.tokens -= 1;
    return true;
  },
  left(): number {
    return Math.floor(autoEtherscan.refill());
  },
  reset(): void {
    autoEtherscan.tokens = Number.NaN;
    autoEtherscan.at = Date.now();
  },
};

const queues = new Map<number, Set<string>>();
const active = new Map<number, Set<string>>();
const tried = new Map<string, number>();
const MAX_TRIED = 50_000;

const queueOf = (chainId: number) => {
  let q = queues.get(chainId);
  if (!q) queues.set(chainId, (q = new Set()));
  return q;
};

/**
 * Queue addresses (rank order) for the chain's auto job. Addresses already queued, being looked up, or tried within
 * AUTO.retryAfterMs are left out. Returns how many were added.
 */
export function queueAuto(chainId: number, addresses: string[], nowMs = Date.now()): number {
  const q = queueOf(chainId);
  const busy = active.get(chainId);
  let added = 0;
  for (const raw of addresses) {
    const a = raw.toLowerCase();
    if (q.has(a) || busy?.has(a)) continue;
    const t = tried.get(`${chainId}:${a}`);
    if (t !== undefined && nowMs - t < AUTO.retryAfterMs) continue;
    q.add(a);
    added++;
  }
  // Keep the newest (a Set iterates in insertion order: drop from the front).
  for (const a of q) {
    if (q.size <= AUTO.maxQueue) break;
    q.delete(a);
  }
  return added;
}

/** Take up to `max` queued addresses for a lookup round: they count as being looked up, and as tried. */
export function takeAuto(chainId: number, max = AUTO.batch, nowMs = Date.now()): string[] {
  const q = queueOf(chainId);
  let busy = active.get(chainId);
  if (!busy) active.set(chainId, (busy = new Set()));
  const out: string[] = [];
  for (const a of q) {
    if (out.length >= max) break;
    out.push(a);
  }
  for (const a of out) {
    q.delete(a);
    busy.add(a);
    tried.delete(`${chainId}:${a}`);
    tried.set(`${chainId}:${a}`, nowMs);
  }
  for (const k of tried.keys()) {
    if (tried.size <= MAX_TRIED) break;
    tried.delete(k);
  }
  return out;
}

/** A lookup round is over (done or not): the addresses are no longer being looked up. */
export function finishAuto(chainId: number, addresses: string[]): void {
  const busy = active.get(chainId);
  for (const a of addresses) busy?.delete(a.toLowerCase());
}

/** Queued, or being looked up right now. */
export const autoPending = (chainId: number, address: string): boolean => {
  const a = address.toLowerCase();
  return !!queues.get(chainId)?.has(a) || !!active.get(chainId)?.has(a);
};
export const autoQueued = (chainId: number): number => queues.get(chainId)?.size ?? 0;

/** Submit (or join) the chain's auto job. Returns its id, or null when it could not be queued. */
export function submitAuto(chainId: number): string | null {
  try {
    return submitJob('contacts:refresh', { chainId, auto: true }).id;
  } catch (e) {
    log.warn(`contacts: could not queue contacts:refresh: ${redact(e instanceof Error ? e.message : e)}`);
    return null;
  }
}

/**
 * While the server runs: when a chain's auto job finishes with addresses still queued (queued by a query just as the
 * job was wrapping up), start the next one. A cancelled or failed job is not restarted.
 */
let follower: ((rec: JobRecord) => void) | null = null;
export function followAutoJobs(on: boolean): void {
  if (follower) jobEvents.off('finished', follower);
  follower = null;
  if (!on) return;
  follower = (rec: JobRecord) => {
    const p = rec.params as { auto?: unknown; chainId?: unknown } | null;
    if (rec.type !== 'contacts:refresh' || p?.auto !== true || typeof p.chainId !== 'number' || rec.status !== 'done') return;
    if (autoQueued(p.chainId) && autoLookupsEnabled()) submitAuto(p.chainId);
  };
  jobEvents.on('finished', follower);
}

/** Forget queues, tries and the allowance (tests). */
export function resetAuto(): void {
  queues.clear();
  active.clear();
  tried.clear();
  autoEtherscan.reset();
}
