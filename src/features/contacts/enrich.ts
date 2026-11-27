/**
 * The 'contacts' result enricher: row.extras.contacts for every returned row.
 *
 * It must never hold a query up for long, and a query (which an API-token reader may run) must never cost more than a
 * fixed amount of anyone's quota, nor reveal to an outsider what it matched:
 *   1. every row is resolved from the database and caches (about 0.1 ms a row), yielding to the event loop every 250
 *      rows so a 5,000-row result never blocks the server for the whole of it;
 *   2. only the top ~50 rows whose Blockscout tags are not cached get network lookups now: one batched metadata call
 *      per 50 addresses, then security.txt for at most 3 domains a trusted source names for the teams (never a domain
 *      only a contract's own source declares: that would tell its owner the query matched), inside a 4.5 s budget;
 *   3. the rest is added to the chain's automatic-lookup queue (auto.ts), drained by one 'contacts:refresh' {auto}
 *      job per chain with a process-wide Etherscan allowance, while a server runs; the CLI says what to run instead;
 *   4. BLAST_CONTACTS_AUTO_LOOKUPS=off skips 2 and 3 (caches only).
 * The note about what is left goes to result.warnings through the core's ctx.warn(); a caller that passes no warn()
 * gets it on stderr in the CLI (the web app also shows a banner from the rows' `job`).
 *
 * The cases feature calls this enricher through the core registry (by its id) to snapshot its targets' current
 * contacts; it reads only extras.contacts and passes its own warn().
 */
import type { ResultRow } from '../../core/registry.ts';
import { log } from '../../util/log.ts';
import { redact } from '../../config.ts';
import { autoLookupsEnabled, autoPending, queueAuto, submitAuto } from './auto.ts';
import { refreshContacts } from './refresh.ts';
import { resolveRowsAsync, type ContactsInfo, type PendingLookup } from './resolve.ts';

export const ENRICH = {
  /** Rows that may get network lookups during the query. */
  networkRows: 50,
  /** Time budget for those lookups. */
  budgetMs: 4500,
  /** security.txt domains (trusted team domains only) fetched during the query. */
  securityTxt: 3,
  /** Addresses one query may add to the background queue. */
  jobMax: 2000,
};

/** True while the server runs (set by the 'contacts:server' service): only then are background jobs queued. */
let serverMode = false;
export const setServerMode = (on: boolean) => {
  serverMode = on;
};
export const isServerMode = () => serverMode;

export type EnrichCtx = { signal: AbortSignal; warn?: (message: string) => void };

/** What the enricher did, for tests and timing checks. */
export type EnrichStats = { rows: number; looked: number; queued: number; jobs: string[]; ms: number; networkMs: number; note: string | null };
export let lastEnrich: EnrichStats | null = null;

/** Lookups a background job can do (a declared domain's security.txt waits for an explicit lookup). */
const AUTO_LOOKUPS: readonly PendingLookup[] = ['blockscout', 'deployer', 'security.txt'];
const needsAuto = (info: ContactsInfo) => info.pending.some((p) => AUTO_LOOKUPS.includes(p));

export async function enrichContacts(rows: ResultRow[], ctx: EnrichCtx): Promise<EnrichStats> {
  const t0 = Date.now();
  const stats: EnrichStats = { rows: rows.length, looked: 0, queued: 0, jobs: [], ms: 0, networkMs: 0, note: null };
  const hints = rows.map((r) => ({ chainId: r.chainId, address: r.address, implementation: r.implementation, factory: r.factory, securityContact: r.securityContact }));
  let infos = await resolveRowsAsync(hints);
  const auto = autoLookupsEnabled();

  // 2. network for the top rows whose tags are not cached (rows arrive ranked)
  const look = new Map<number, string[]>();
  let n = 0;
  if (auto)
    rows.forEach((r, i) => {
      if (n >= ENRICH.networkRows || !infos[i].pending.includes('blockscout')) return;
      look.set(r.chainId, [...(look.get(r.chainId) ?? []), r.address]);
      n++;
    });
  if (n && !ctx.signal.aborted) {
    const t1 = Date.now();
    const deadline = t1 + ENRICH.budgetMs;
    for (const [chainId, addrs] of look) {
      if (ctx.signal.aborted || Date.now() >= deadline) break;
      try {
        await refreshContacts(chainId, addrs, { signal: ctx.signal, deadline, creation: false, metadata: true, priority: 'interactive' });
        stats.looked += addrs.length;
      } catch (e) {
        log.warn(`contacts: lookup during the query failed: ${redact(e instanceof Error ? e.message : e)}`);
      }
    }
    // security.txt for the trusted domains the top rows point at, while time remains
    for (const [chainId, addrs] of look) {
      if (ctx.signal.aborted || deadline - Date.now() < 1500) break;
      try {
        await refreshContacts(chainId, addrs, { signal: ctx.signal, deadline, creation: false, metadata: false, securityTxt: ENRICH.securityTxt, declared: false });
      } catch (e) {
        log.warn(`contacts: security.txt during the query failed: ${redact(e instanceof Error ? e.message : e)}`);
      }
    }
    stats.networkMs = Date.now() - t1;
    infos = await resolveRowsAsync(hints);
  }

  // 3. queue what is still missing (one job per chain drains the chain's queue)
  const missing = new Map<number, string[]>();
  let pendingRows = 0;
  rows.forEach((r, i) => {
    if (!needsAuto(infos[i])) return;
    pendingRows++;
    missing.set(r.chainId, [...(missing.get(r.chainId) ?? []), r.address]);
  });
  const jobFor = new Map<number, string>();
  if (pendingRows) {
    if (!auto) {
      stats.note = `Contacts: ${pendingRows} of ${rows.length} rows still lack some lookups; automatic lookups are off (BLAST_CONTACTS_AUTO_LOOKUPS). Look them up from the notification plan, or run: blast-radius contacts refresh --commitment <list id>.`;
    } else if (serverMode) {
      for (const [chainId, list] of missing) {
        stats.queued += queueAuto(chainId, list.slice(0, ENRICH.jobMax));
        if (!list.some((a) => autoPending(chainId, a))) continue; // everything here was tried recently
        const id = submitAuto(chainId);
        if (id) {
          jobFor.set(chainId, id);
          stats.jobs.push(id);
        }
      }
      const looking = rows.filter((r, i) => needsAuto(infos[i]) && jobFor.has(r.chainId) && autoPending(r.chainId, r.address)).length;
      stats.note = looking
        ? `Contacts: ${pendingRows} of ${rows.length} rows still lack some lookups (creators, tags or security.txt); background job${stats.jobs.length > 1 ? 's' : ''} ${stats.jobs.join(', ')} (contacts:refresh) ${stats.jobs.length > 1 ? 'are' : 'is'} looking up ${looking} of them. Open the notification plan or rerun the search to see them.`
        : `Contacts: ${pendingRows} of ${rows.length} rows still lack some lookups; the background lookup tried them recently. Look them up from the notification plan for more (Etherscan, names, declared domains).`;
    } else {
      stats.note = `Contacts: ${pendingRows} of ${rows.length} rows still lack some lookups (creators, tags or security.txt). Run: blast-radius contacts refresh --commitment <list id> (the first 16 characters of the list hash).`;
    }
  }

  rows.forEach((r, i) => {
    const job = jobFor.get(r.chainId);
    r.extras.contacts = job && needsAuto(infos[i]) && autoPending(r.chainId, r.address) ? { ...infos[i], job } : infos[i];
  });
  if (stats.note) {
    if (typeof ctx.warn === 'function') ctx.warn(stats.note);
    else if (!serverMode) log.warn(stats.note); // the CLI: stderr, so JSON or CSV on stdout stays clean
  }
  stats.ms = Date.now() - t0;
  lastEnrich = stats;
  return stats;
}
