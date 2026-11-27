/**
 * Incremental discovery (job 'watch:discover'): find deployments that appeared since the last look, index them
 * within a budget, then run the watchlists on that chain so new deployments of watched code raise alerts.
 *
 *  1. Newest verified contracts since the last run, from the source that can list the chain now (discoverySource):
 *     - Blockscout, per language (discoverNewest: its own cursor; the full-ingest cursor is never touched), where its
 *       background route reaches the chain and is confirmed. Its first walk (no mark yet) stops after 25 known
 *       addresses in a row per page allowed, so even maxPages 1 catches up instead of walking the whole history.
 *     - Sourcify's listing, once per chain (discoverSourcifyNewest: keyless, every language, its own matchId cursor),
 *       where Blockscout cannot reach the chain (Base and Polygon on the free plan, Arbitrum without a key or below
 *       the credit reserve), or when Blockscout refuses this run (plan, key, challenge, credits). At most
 *       SOURCIFY_PAGES_PER_RUN pages of 200, within the client's daily listing budget, which `discover sourcify`
 *       shares; a spent budget is skipped and said, never retried in a loop.
 *     The listing spends no Etherscan calls, so the Etherscan budget never stops it.
 *  2. New children of known factories (rescanFactory), at most maxFactories: factories never scanned first (one this
 *     run or an earlier one fetched: a new factory of watched code is where new victims come from; scanned from the
 *     start), then factories that made a watched deployment, then the least recently scanned (each from the block its
 *     last scan reached). A first scan the budget cut short is tried after the others next time.
 *  3. The core fetch for what was queued (fetchQueued on that chain, at most maxFetch), with what this run found
 *     moved to the front of the queue.
 *  4. One 'discovery' alert listing what is new (each item says where it came from), then, when the run found or
 *     indexed something, a 'watch:run' per enabled watchlist on the chain.
 * A hard budget stops steps 2 and 3 when the process-wide Etherscan call counter grew by maxEtherscanCalls (0: no
 * factory scans and no fetch). A run whose listing failed on every source raises one 'error' alert per failure streak
 * of the chain (later failures update it); every error is in the job log and the run's result.
 */
import { errText, redact } from '../../config.ts';
import { chainLabel, getChain, isChainId, parseChain } from '../../chains.ts';
import { enqueue, getContract, now, stmt, tx } from '../../db/db.ts';
import { httpError } from '../../core/registry.ts';
import { submitJob } from '../../core/jobs.ts';
import { discoverNewest, rescanFactory } from '../../ingest/discover.ts';
import { fetchQueued } from '../../ingest/fetch.ts';
import { discoverSourcifyNewest } from '../../ingest/sourcify.ts';
import { BlockscoutError } from '../../sources/blockscout.ts';
import { etherscan } from '../../sources/etherscan.ts';
import { sourcifyEnabled, sourcifyListBlocked, sourcifySupports } from '../../sources/sourcify.ts';
import { DISCOVERY_LIMITS, type Language } from './logic.ts';
import { SOURCIFY_PAGES_PER_RUN, discoverySource, type DiscoverySource } from './sources.ts';
import { discoveryState, getDiscoverySettings, insertAlert, listsOnChain, parseJson, updateDiscoveryState } from './store.ts';
import { runWatch, type RunOutcome } from './run.ts';

export type DiscoverParams = {
  chainId: number;
  language?: Language;
  /** The languages to list on Blockscout this run (default: the chain's settings; `language` is one of them alone). */
  languages?: Language[];
  maxPages?: number;
  maxFactories?: number;
  maxFetch?: number;
  maxEtherscanCalls?: number;
  runWatches?: boolean;
  trigger?: 'schedule' | 'manual' | 'cli';
};

const PARAM_KEYS = ['chainId', 'language', 'languages', 'maxPages', 'maxFactories', 'maxFetch', 'maxEtherscanCalls', 'runWatches', 'trigger'];
const toInt = (v: unknown) => (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v.trim()) : v);

export function normalizeDiscoverParams(p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...p };
  if (p.chainId !== undefined && p.chainId !== null && p.chainId !== '') {
    if (typeof p.chainId !== 'string' && typeof p.chainId !== 'number') throw httpError(400, 'chainId must be a chain id or name');
    out.chainId = parseChain(p.chainId);
  }
  for (const k of ['maxPages', 'maxFactories', 'maxFetch', 'maxEtherscanCalls']) if (p[k] !== undefined) out[k] = toInt(p[k]);
  if (typeof p.language === 'string') out.language = p.language.trim().toLowerCase();
  if (typeof p.languages === 'string') out.languages = p.languages.split(',');
  if (Array.isArray(out.languages)) out.languages = [...new Set(out.languages.map((l) => (typeof l === 'string' ? l.trim().toLowerCase() : l)))];
  return out;
}

export function validateDiscoverParams(p: Record<string, unknown>): string[] {
  const errs = Object.keys(p)
    .filter((k) => !PARAM_KEYS.includes(k))
    .map((k) => `unknown param ${JSON.stringify(k.slice(0, 40))} (allowed: ${PARAM_KEYS.join(', ')})`);
  if (!isChainId(p.chainId)) errs.push('chainId is required (a chain id or name)');
  if (p.language !== undefined && p.language !== 'vyper' && p.language !== 'solidity') errs.push('language must be "vyper" or "solidity"');
  if (
    p.languages !== undefined &&
    !(Array.isArray(p.languages) && p.languages.length >= 1 && p.languages.length <= 2 && p.languages.every((l) => l === 'vyper' || l === 'solidity'))
  )
    errs.push('languages must be a list of "vyper" and/or "solidity"');
  if (p.language !== undefined && p.languages !== undefined) errs.push('give language or languages, not both');
  for (const k of ['maxPages', 'maxFactories', 'maxFetch', 'maxEtherscanCalls'] as const) {
    const [lo, hi] = DISCOVERY_LIMITS[k];
    if (p[k] !== undefined && !(Number.isInteger(p[k]) && (p[k] as number) >= lo && (p[k] as number) <= hi)) errs.push(`${k} must be a whole number from ${lo} to ${hi}`);
  }
  if (p.runWatches !== undefined && typeof p.runWatches !== 'boolean') errs.push('runWatches must be true or false');
  if (p.trigger !== undefined && !['schedule', 'manual', 'cli'].includes(String(p.trigger))) errs.push('trigger must be schedule, manual or cli');
  return errs;
}

/** Etherscan calls this process has made so far (every key, every chain); 0 when no key is configured. */
export function etherscanCalls(chainId: number): number {
  try {
    return etherscan(chainId)
      .stats()
      .reduce((s, k) => s + k.calls, 0);
  } catch {
    return 0;
  }
}

/** A factory scan claimed longer ago than this belongs to a process that stopped (the core's SCAN_LEASE_SEC). */
const SCAN_LEASE_SEC = 30 * 60;
/** First scans the budget cut short, remembered per chain (bounded). */
const CUT_MAX = 100;

export type PickedFactory = { address: string; scannedAt: number | null; watched: boolean; firstScan: boolean };

/**
 * Factories to scan on a chain, none being scanned right now: never-scanned factories first (contracts flagged
 * is_factory without a finished scan), then those that made a deployment one of the chain's watchlists matched, then
 * the least recently scanned; first scans in `deferred` (cut short by a budget before) come last.
 */
export function pickFactories(chainId: number, n: number, deferred: ReadonlySet<string> = new Set()): PickedFactory[] {
  if (n <= 0) return [];
  const watched = new Set<string>();
  for (const w of listsOnChain(chainId)) for (const f of parseJson<string[]>(w.factories, [])) if (typeof f === 'string') watched.add(f.toLowerCase());
  const lease = now() - SCAN_LEASE_SEC;
  const scanned = stmt('SELECT address, scanned_at FROM factory_scans WHERE chain_id = ? AND children IS NOT NULL AND (claimed_at IS NULL OR claimed_at < ?)').all(chainId, lease) as {
    address: string;
    scanned_at: number;
  }[];
  const unscanned = stmt(
    `SELECT c.address FROM contracts c LEFT JOIN factory_scans s ON s.chain_id = c.chain_id AND s.address = c.address
     WHERE c.chain_id = ? AND c.is_factory = 1 AND (s.address IS NULL OR (s.children IS NULL AND (s.claimed_at IS NULL OR s.claimed_at < ?)))
     ORDER BY c.priority DESC, c.address LIMIT 1000`,
  ).all(chainId, lease) as { address: string }[];
  const tier = (f: PickedFactory) => (f.firstScan ? (deferred.has(f.address) ? 3 : 0) : f.watched ? 1 : 2);
  const candidates: PickedFactory[] = [
    // most valuable first (the SQL order), then the least recently scanned
    ...unscanned.map((r) => ({ address: r.address, scannedAt: null, watched: watched.has(r.address), firstScan: true })),
    ...scanned
      .sort((a, b) => a.scanned_at - b.scanned_at || a.address.localeCompare(b.address))
      .map((r) => ({ address: r.address, scannedAt: r.scanned_at, watched: watched.has(r.address), firstScan: false })),
  ];
  const order = new Map(candidates.map((f, i) => [f, i]));
  return candidates.sort((a, b) => tier(a) - tier(b) || order.get(a)! - order.get(b)!).slice(0, n);
}

/** Addresses on a chain first queued from a listing (Blockscout's or Sourcify's) at or after `since`, with the listing. */
const listedSince = (chainId: number, since: number): Map<string, 'blockscout' | 'sourcify'> =>
  new Map(
    (
      stmt("SELECT address, discovered_via FROM contracts WHERE chain_id = ? AND discovered_at >= ? AND (discovered_via LIKE 'blockscout:%' OR discovered_via LIKE 'sourcify%')").all(
        chainId,
        since,
      ) as { address: string; discovered_via: string }[]
    ).map((r) => [r.address, r.discovered_via.startsWith('sourcify') ? 'sourcify' : 'blockscout']),
  );


/** Blockscout refusals that another source answers instead (an outage or a rate limit is not one: the next run tries again). */
const REFUSALS = new Set(['plan', 'key', 'challenge', 'credits']);

/** discoverNewest's first walk (no mark yet) stops after this many known addresses in a row: 25 per page allowed. */
export const stopAfterKnown = (maxPages: number) => Math.min(100, 25 * Math.max(1, maxPages));

export type DiscoverResult = {
  chainId: number;
  languages: Language[];
  /** Where the newest step listed the chain (see discoverySource), and why not Blockscout. */
  source: DiscoverySource;
  /** One entry per listing call: Blockscout per language, Sourcify once ('any': it has no language filter). */
  newest: { language: Language | 'any'; via: 'blockscout' | 'sourcify'; pages: number; added: number; caughtUp: boolean }[];
  newVerified: number;
  factoriesScanned: number;
  /** Of those, factories scanned for the first time. */
  firstScans: number;
  newChildren: number;
  newAddresses: number;
  fetched: number;
  etherscanCalls: number;
  budget: { maxPages: number; maxFactories: number; maxFetch: number; maxEtherscanCalls: number };
  stoppedBy: 'budget' | 'cancelled' | null;
  errors: string[];
  /** What the run did instead or left out, not failures (Blockscout refused and Sourcify listed; a listing walk the daily budget cut short; no Etherscan budget). */
  notes: string[];
  /** No listing call answered (every source failed or none can list the chain): one 'error' alert per streak. */
  listingFailed: boolean;
  alertId: number | null;
  /** The 'error' alert of this chain's failure streak (raised, or updated), when the listing failed. */
  errorAlertId: number | null;
  runs: { watchId: number; jobId?: string; status?: RunOutcome['status'] }[];
  tookMs: number;
};

export async function runDiscovery(
  p: DiscoverParams,
  ctx: { signal?: AbortSignal; log?: (m: string) => void; progress?: (done: number, total?: number, note?: string) => void; jobId?: string | null; inline?: boolean } = {},
): Promise<DiscoverResult> {
  const t0 = Date.now();
  const started = now();
  const chainId = p.chainId;
  getChain(chainId);
  const say = ctx.log ?? (() => {});
  const s = getDiscoverySettings().chains[String(chainId)];
  const budget = {
    maxPages: p.maxPages ?? s.maxPages,
    maxFactories: p.maxFactories ?? s.maxFactories,
    maxFetch: p.maxFetch ?? s.maxFetch,
    maxEtherscanCalls: p.maxEtherscanCalls ?? s.maxEtherscanCalls,
  };
  const languages: Language[] = p.language ? [p.language] : (p.languages ?? s.languages);
  updateDiscoveryState(chainId, { lastRunAt: started, lastJobId: ctx.jobId ?? null });

  const calls0 = etherscanCalls(chainId);
  const spent = () => etherscanCalls(chainId) - calls0;
  const stop = new AbortController();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal;
  // The Etherscan budget is a hard stop for the steps that spend Etherscan calls (factory scans, fetch): checked
  // between them and, while one runs, every 200 ms. The listing spends none, so it runs under the job's signal only.
  let metered = false;
  let budgetCut = false;
  const watchdog = setInterval(() => {
    if (metered && spent() >= budget.maxEtherscanCalls && !stop.signal.aborted) stop.abort(new Error('Etherscan budget used up'));
  }, 200);
  watchdog.unref();
  const errors: string[] = [];
  const notes: string[] = [];
  const fail = (m: string) => {
    const line = redact(m).slice(0, 400);
    errors.push(line);
    say(`error: ${line}`);
  };
  const note = (m: string) => {
    notes.push(m.slice(0, 400));
    say(m);
  };
  const stoppedBy = (): DiscoverResult['stoppedBy'] => (ctx.signal?.aborted ? 'cancelled' : stop.signal.aborted || budgetCut ? 'budget' : null);
  const total = languages.length + budget.maxFactories + 2;
  let step = 0;
  const tickProgress = (note: string) => ctx.progress?.(++step, total, note);

  try {
    // 1. newest verified contracts (Blockscout per language, or Sourcify once; no Etherscan calls). What it queues is
    //    told apart from rows queued just before (same second) by a snapshot; the core may also list the addresses
    //    itself (r.addresses).
    const windowStart = started - 5;
    const queuedBefore = listedSince(chainId, windowStart);
    const listed = new Map<string, 'blockscout' | 'sourcify'>();
    let coreListed = true;
    let answered = 0;
    const newest: DiscoverResult['newest'] = [];
    const source = discoverySource(chainId);
    const take = (addresses: unknown, via: 'blockscout' | 'sourcify') => {
      if (!Array.isArray(addresses)) {
        coreListed = false;
        return;
      }
      for (const a of addresses) if (typeof a === 'string') listed.set(a.toLowerCase(), via);
    };
    const fromSourcify = async (why: string | null) => {
      const blocked = sourcifyListBlocked('newest');
      if (blocked) {
        fail(`newest (Sourcify): not asked: ${blocked}`);
        return;
      }
      try {
        const r = (await discoverSourcifyNewest(chainId, null, { maxPages: Math.min(budget.maxPages, SOURCIFY_PAGES_PER_RUN), signal: ctx.signal })) as Awaited<
          ReturnType<typeof discoverSourcifyNewest>
        > & { addresses?: unknown; stopped?: unknown };
        take(r.addresses, 'sourcify');
        answered++;
        newest.push({ language: 'any', via: 'sourcify', pages: r.pages, added: r.added, caughtUp: r.caughtUp });
        say(`newest (Sourcify${why ? `; ${why}` : ''}): ${r.added} new from ${r.pages} page(s)${r.caughtUp ? ', caught up' : ', the next run continues'}`);
        if (typeof r.stopped === 'string' && r.stopped) note(`newest (Sourcify): stopped early (${r.stopped.slice(0, 200)}); the next run continues from there`);
      } catch (e) {
        coreListed = false;
        if (!ctx.signal?.aborted) fail(`newest (Sourcify): ${errText(e)}`);
      }
      tickProgress('newest (Sourcify)');
    };
    if (source.via === 'sourcify') {
      if (languages.length) await fromSourcify(source.reason ? `Blockscout: ${source.reason.slice(0, 160)}` : null);
    } else if (source.via === 'blockscout') {
      let refused: BlockscoutError | null = null;
      const refusals: string[] = [];
      for (const language of languages) {
        if (ctx.signal?.aborted) break;
        try {
          const r = (await discoverNewest(chainId, language, { maxPages: budget.maxPages, stopAfterKnown: stopAfterKnown(budget.maxPages), priority: 'background', signal: ctx.signal })) as Awaited<
            ReturnType<typeof discoverNewest>
          > & { addresses?: unknown };
          take(r.addresses, 'blockscout');
          answered++;
          newest.push({ language, via: 'blockscout', pages: r.pages, added: r.added, caughtUp: r.caughtUp });
          say(`newest ${language}: ${r.added} new from ${r.pages} page(s)${r.caughtUp ? ', caught up' : ', the next run continues'}`);
        } catch (e) {
          coreListed = false;
          if (ctx.signal?.aborted) break;
          const msg = `newest ${language} (Blockscout): ${errText(e)}`;
          if (e instanceof BlockscoutError && REFUSALS.has(e.kind) && sourcifyEnabled() && sourcifySupports(chainId)) {
            refused = e;
            refusals.push(msg);
            break; // a refusal holds for every language: Sourcify lists them all at once
          }
          fail(msg);
        }
        tickProgress(`newest ${language}`);
      }
      if (refused) {
        const before = errors.length;
        await fromSourcify(`Blockscout refused (${refused.kind})`);
        // Listed through Sourcify instead: the refusal is a note, not a failure (it stays an error when Sourcify failed too).
        for (const m of refusals) (errors.length === before ? note : fail)(redact(m).slice(0, 400));
      }
    } else if (languages.length) fail(`newest: nothing can list ${chainLabel(chainId)}: ${source.reason ?? 'no source'}`);
    const listingFailed = languages.length > 0 && answered === 0;
    // What this run queued: new rows only (a row that was already indexed is not new).
    const verifiedNew = coreListed ? listed : new Map([...listedSince(chainId, windowStart)].filter(([a]) => !queuedBefore.has(a)));

    // 2. children of factories (Etherscan: one call or more per factory)
    const state = discoveryState()[String(chainId)];
    const cut = new Set((state?.cutFactories ?? []).filter((a) => typeof a === 'string'));
    const factories = pickFactories(chainId, budget.maxFactories, cut);
    const childFactory = new Map<string, string>();
    let scanned = 0;
    let firstScans = 0;
    metered = true;
    if (budget.maxEtherscanCalls === 0 && (factories.length || budget.maxFetch > 0))
      note('no Etherscan budget this run (maxEtherscanCalls 0): factory scans and the fetch were skipped (they spend Etherscan calls)');
    for (const f of factories) {
      if (signal.aborted || spent() >= budget.maxEtherscanCalls) {
        if (!ctx.signal?.aborted && budget.maxEtherscanCalls > 0) budgetCut = true;
        break;
      }
      try {
        const kids = await rescanFactory(chainId, f.address, { signal });
        scanned++;
        if (f.firstScan) {
          firstScans++;
          cut.delete(f.address);
        }
        for (const k of kids) childFactory.set(k, f.address);
        if (kids.length) say(`factory ${f.address}: ${kids.length} new children${f.firstScan ? ' (first scan)' : ''}`);
      } catch (e) {
        if (signal.aborted) {
          if (f.firstScan && stop.signal.aborted) cut.add(f.address); // the budget ran out inside its first scan
          break;
        }
        fail(`factory ${f.address}: ${errText(e).slice(0, 300)}`);
      }
      tickProgress(`factory ${f.address.slice(0, 10)}…`);
    }
    updateDiscoveryState(chainId, { cutFactories: [...cut].slice(-CUT_MAX) });

    // 3. fetch: what this run found goes first, then the queue as usual, within the budget
    const found = [...new Set([...verifiedNew.keys(), ...childFactory.keys()])];
    tx(() => {
      for (const a of found) enqueue(chainId, a, 'watch-discover', 90);
    });
    let fetched = 0;
    const room = Math.max(0, budget.maxEtherscanCalls - spent());
    const limit = Math.min(budget.maxFetch, room);
    if (budget.maxFetch > 0 && room === 0 && budget.maxEtherscanCalls > 0 && !ctx.signal?.aborted) budgetCut = true;
    if (limit > 0 && !signal.aborted) {
      try {
        fetched = await fetchQueued({ chainId, limit, signal });
      } catch (e) {
        if (!signal.aborted) fail(`fetch: ${errText(e).slice(0, 300)}`);
      }
    }
    tickProgress(`fetched ${fetched}`);

    // 4. the discovery alert: what is new, as indexed now
    let alertId: number | null = null;
    if (found.length) {
      const items = found.slice(0, 100).map((a) => {
        const c = getContract(chainId, a);
        return {
          address: a,
          name: c?.name?.slice(0, 120) ?? null,
          status: c?.status ?? null,
          verified: c?.verified === 1,
          language: c?.language ?? null,
          compiler: c?.compiler_version ?? null,
          implementation: c?.implementation ?? null,
          factory: childFactory.get(a) ?? null,
          via: childFactory.has(a) ? 'factory' : (verifiedNew.get(a) ?? 'blockscout'),
        };
      });
      alertId = insertAlert({
        watchId: null,
        runId: null,
        kind: 'discovery',
        chainId,
        address: null,
        details: {
          newVerified: verifiedNew.size,
          newChildren: childFactory.size,
          fetched,
          etherscanCalls: spent(),
          items,
          more: found.length - items.length,
          languages,
          sources: [...new Set(newest.map((n) => n.via))],
        },
      });
    }

    // One 'error' alert per streak of runs whose listing failed on every source (later failures update it).
    const errorAlertId = listingFailed ? failureAlert(chainId, errors[0] ?? 'no source answered') : null;
    if (!listingFailed) updateDiscoveryState(chainId, { failStreak: 0, errorAlertId: null });

    // 5. the watchlists on this chain, when this run found or indexed something (otherwise nothing new can match)
    const runs: DiscoverResult['runs'] = [];
    if ((p.runWatches ?? s.runWatches) && !ctx.signal?.aborted && (found.length > 0 || fetched > 0)) {
      for (const w of listsOnChain(chainId)) {
        if (ctx.inline) {
          const r = await runWatch(w.id, { trigger: 'discovery', signal: ctx.signal, log: ctx.log });
          runs.push({ watchId: w.id, status: r.status });
        } else {
          try {
            runs.push({ watchId: w.id, jobId: submitJob('watch:run', { watchId: w.id, trigger: 'discovery' }).id });
          } catch (e) {
            fail(`run watchlist ${w.id}: ${errText(e).slice(0, 200)}`);
          }
        }
      }
    }
    tickProgress('done');
    const result: DiscoverResult = {
      chainId,
      languages,
      source,
      newest,
      newVerified: verifiedNew.size,
      factoriesScanned: scanned,
      firstScans,
      newChildren: childFactory.size,
      newAddresses: found.length,
      fetched,
      etherscanCalls: spent(),
      budget,
      stoppedBy: stoppedBy(),
      errors,
      notes,
      listingFailed,
      alertId,
      errorAlertId,
      runs,
      tookMs: Date.now() - t0,
    };
    say(
      `found ${found.length} new (${verifiedNew.size} verified, ${childFactory.size} factory children), fetched ${fetched}, ${result.etherscanCalls} Etherscan calls${result.stoppedBy ? `, stopped: ${result.stoppedBy}` : ''}${errors.length ? `, ${errors.length} ${errors.length === 1 ? 'error' : 'errors'}` : ''}`,
    );
    updateDiscoveryState(chainId, { lastFinishedAt: now(), lastResult: { ...result, runs: result.runs.length } as unknown as Record<string, unknown> });
    return result;
  } finally {
    clearInterval(watchdog);
  }
}

/**
 * The 'error' alert of a chain's discovery failure streak: raised on the first failure, updated (message, count, time)
 * by the ones after it, so a chain that cannot be listed run after run is one unread alert, not one per run.
 */
function failureAlert(chainId: number, error: string): number {
  const st = discoveryState()[String(chainId)];
  const streak = (st?.failStreak ?? 0) + 1;
  const t = now();
  const message = `Discovery on ${chainLabel(chainId)} could not list new contracts: ${error}`.slice(0, 500);
  const open =
    streak > 1 && typeof st?.errorAlertId === 'number'
      ? (stmt("SELECT id, details FROM watch_alerts WHERE id = ? AND kind = 'error' AND watch_id IS NULL").get(st.errorAlertId) as { id: number; details: string } | undefined)
      : undefined;
  let id: number;
  if (open) {
    const d = parseJson<Record<string, unknown>>(open.details, {});
    stmt('UPDATE watch_alerts SET details = ? WHERE id = ?').run(JSON.stringify({ ...d, message, failures: streak, lastAt: t }), open.id);
    id = open.id;
  } else id = insertAlert({ watchId: null, runId: null, kind: 'error', chainId, address: null, details: { discovery: true, message, failures: 1, firstAt: t, lastAt: t } });
  updateDiscoveryState(chainId, { failStreak: open ? streak : 1, errorAlertId: id });
  return id;
}
