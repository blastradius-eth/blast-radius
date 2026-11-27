/**
 * The controls cache and the cache-first reader every entry point uses (enricher, condition, routes, job, CLI).
 *
 * controls_cache keeps one row per (chain, address, at): at = -1 holds the latest probe (reused for an hour, then
 * probed again; pruned after a week), at = <block> holds a historical probe (the past does not change, so it is
 * served for good; at most BLAST_CONTROLS_HISTORY_MAX such rows are kept, the oldest probes go first). Each row records
 * the PROBE_VERSION that wrote it; rows of another version are never served (the probe logic changed), only
 * overwritten. Callers that are not exempt from the cost limits never write historical rows (see cost.ts and the
 * route in index.ts): their answers at past blocks are kept in memory only.
 */
import type { DatabaseSync } from 'node:sqlite';
import { stmt, tx } from '../../db/db.ts';
import { addColumnIfMissing } from '../../db/migrations.ts';
import { isAddress, newStats, probeMany, resolveAt, type Controls, type ProbeStats, type ResolvedBlock } from './probe.ts';

export const LATEST_TTL_SEC = 3600;
/** Latest probes older than this are deleted (they are never served after LATEST_TTL_SEC anyway). */
const PRUNE_AFTER_SEC = 7 * 86400;
/** Historical probes kept at most (BLAST_CONTROLS_HISTORY_MAX, default 50,000 rows, about 75 MB); the oldest go first. */
export function historyMax(): number {
  const n = Number(process.env.BLAST_CONTROLS_HISTORY_MAX);
  return Number.isInteger(n) && n >= 100 && n <= 10_000_000 ? n : 50_000;
}
/** Addresses per probe wave: the deadline is checked between waves, and each wave is cached as soon as it lands. */
export const WAVE = 200;
/**
 * Bump when the probe's answers change meaning, so cached answers of the old logic are not served. 2: reverts are
 * answers, unanswered reads fail one contract, factory() getter, AccessControl admins, code checked at past blocks.
 */
export const PROBE_VERSION = 2;

export const MIGRATIONS = [
  {
    id: '160-controls-cache',
    up: (db: DatabaseSync) =>
      db.exec(`CREATE TABLE IF NOT EXISTS controls_cache (
        chain_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        at INTEGER NOT NULL,              -- -1: the latest probe; otherwise the block asked for
        as_of_block INTEGER NOT NULL,
        probed_at INTEGER NOT NULL,
        owner_kind TEXT NOT NULL,
        data TEXT NOT NULL,               -- the Controls JSON
        PRIMARY KEY (chain_id, address, at)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS controls_cache_age ON controls_cache(at, probed_at);`),
  },
  {
    // The probe logic of version 1 cached wrong answers (a pre-deployment read as "No admin functions found", for
    // good); they are dropped, and every row now records the version that wrote it.
    id: '161-controls-cache-version',
    up: (db: DatabaseSync) => {
      addColumnIfMissing(db, 'controls_cache', 'version', 'INTEGER NOT NULL DEFAULT 1');
      db.exec('DELETE FROM controls_cache WHERE version < 2');
    },
  },
];

const atKey = (block: number | 'latest') => (block === 'latest' ? -1 : block);
const now = () => Math.floor(Date.now() / 1000);

/** Cached controls (latest: at most maxAgeSec old), written by this PROBE_VERSION. */
export function cacheGet(chainId: number, address: string, block: number | 'latest', maxAgeSec = LATEST_TTL_SEC): Controls | null {
  const row = stmt('SELECT probed_at, data FROM controls_cache WHERE chain_id = ? AND address = ? AND at = ? AND version = ?').get(
    chainId,
    address.toLowerCase(),
    atKey(block),
    PROBE_VERSION,
  ) as { probed_at: number; data: string } | undefined;
  if (!row) return null;
  if (block === 'latest' && row.probed_at < now() - maxAgeSec) return null;
  try {
    return JSON.parse(row.data) as Controls;
  } catch {
    return null;
  }
}

let lastPrune = 0;
let lastHistoryPrune = 0;

/** Store probes (never ones that could not be read). */
export function cachePut(list: Controls[], block: number | 'latest') {
  const ok = list.filter((c) => !c.error);
  if (!ok.length) return;
  tx(() => {
    const put = stmt('INSERT OR REPLACE INTO controls_cache(chain_id, address, at, as_of_block, probed_at, owner_kind, data, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const c of ok) put.run(c.chainId, c.address, atKey(block), c.asOfBlock, c.probedAt, c.ownerKind, JSON.stringify(c), PROBE_VERSION);
  });
  if (block === 'latest' && Date.now() - lastPrune > 600_000) {
    lastPrune = Date.now();
    stmt('DELETE FROM controls_cache WHERE at = -1 AND probed_at < ?').run(now() - PRUNE_AFTER_SEC);
  }
  if (block !== 'latest' && Date.now() - lastHistoryPrune > 600_000) {
    lastHistoryPrune = Date.now();
    pruneHistory();
  }
}

/** Keep at most historyMax() historical probes: the oldest probes are deleted first. Returns how many were deleted. */
export function pruneHistory(max = historyMax()): number {
  const n = (stmt('SELECT COUNT(*) n FROM controls_cache WHERE at >= 0').get() as { n: number }).n;
  if (n <= max) return 0;
  return Number(
    stmt(
      'DELETE FROM controls_cache WHERE at >= 0 AND (chain_id, address, at) IN (SELECT chain_id, address, at FROM controls_cache WHERE at >= 0 ORDER BY probed_at DESC, chain_id, address, at LIMIT -1 OFFSET ?)',
    ).run(max).changes,
  );
}

export type GetResult = {
  /** Controls that were read (cached or probed now). */
  controls: Map<string, Controls>;
  /** Addresses whose reads got no answer this time, and why (never cached). */
  failed: Map<string, string>;
  /** Addresses with no controls: failed, or not probed (deadline reached, aborted, or the block could not be resolved). */
  missing: string[];
  fromCache: number;
  probed: number;
  /** The first error: why a contract could not be read, or why probing stopped. */
  error: string | null;
  /**
   * Why addresses were left unprobed: the deadline (budget or signal), an RPC that answered nothing, or the caller's
   * fresh-probe allowance (cost.ts) ran out.
   */
  stopped: 'deadline' | 'rpc' | 'allowance' | null;
  stats: ProbeStats;
  tookMs: number;
};

export type GetOpts = {
  /** Ignore the cache and probe again. */
  force?: boolean;
  signal?: AbortSignal;
  /** Stop starting new waves after this many ms (a wave in flight is abandoned when the signal or deadline fires). */
  budgetMs?: number;
  onProgress?: (done: number, total: number) => void;
  /**
   * How many of the next `wanted` fresh probes may start (a limited caller's allowance, cost.ts); asked before each
   * wave. Unset: no limit. When it grants nothing, probing stops with stopped = 'allowance'.
   */
  allowance?: (wanted: number) => number;
  /** Store what was probed in controls_cache (default true). False: return it only (a limited caller's past block). */
  persist?: boolean;
};

/**
 * Controls for addresses on one chain at a block: cache first, then probes in waves of WAVE addresses until the
 * budget runs out. A contract that cannot be read fails alone (listed in `failed`) and the later waves still run.
 * Throws only for a block past the chain's head (status 400); other RPC trouble is reported in `missing` and `error`.
 */
export async function getControls(chainId: number, addresses: string[], block: number | 'latest', opts: GetOpts = {}): Promise<GetResult> {
  const t0 = Date.now();
  const addrs = [...new Set(addresses.filter(isAddress).map((a) => a.toLowerCase()))];
  const controls = new Map<string, Controls>();
  const failed = new Map<string, string>();
  const stats = newStats();
  const toProbe: string[] = [];
  for (const a of addrs) {
    const hit = opts.force ? null : cacheGet(chainId, a, block);
    if (hit) controls.set(a, hit);
    else toProbe.push(a);
  }
  const fromCache = controls.size;
  let error: string | null = null;
  let stopped: GetResult['stopped'] = null;
  let probed = 0;
  opts.onProgress?.(fromCache, addrs.length);
  if (toProbe.length) {
    const deadline = opts.budgetMs ? AbortSignal.timeout(Math.max(1, opts.budgetMs)) : null;
    const signal = deadline && opts.signal ? AbortSignal.any([opts.signal, deadline]) : (deadline ?? opts.signal);
    let at: ResolvedBlock | null = null;
    for (let i = 0; i < toProbe.length && !stopped; ) {
      if (signal?.aborted) {
        stopped = 'deadline';
        break;
      }
      try {
        at ??= await withSignal(resolveAt(chainId, block), signal);
      } catch (e) {
        if ((e as { status?: number })?.status === 400) throw e; // a bad block: the caller's mistake, not partial data
        if (signal?.aborted) stopped = 'deadline';
        else {
          error ??= String((e as Error)?.message ?? e).slice(0, 300);
          stopped = 'rpc'; // without a block nothing can be read
        }
        break;
      }
      let wave = toProbe.slice(i, i + WAVE);
      if (opts.allowance) {
        const granted = Math.max(0, Math.min(wave.length, Math.floor(Number(opts.allowance(wave.length)) || 0)));
        if (!granted) {
          stopped = 'allowance';
          break;
        }
        wave = wave.slice(0, granted);
      }
      i += wave.length;
      try {
        const got = await withSignal(probeMany(chainId, wave, at, { signal, stats }), signal);
        if (opts.persist !== false) cachePut([...got.values()], block);
        let read = 0;
        for (const [a, c] of got) {
          if (c.error) {
            failed.set(a, c.error);
            error ??= c.error;
          } else {
            controls.set(a, c);
            read++;
          }
        }
        probed += read;
        opts.onProgress?.(controls.size, addrs.length);
        // Not one contract of a whole wave could be read: the RPC is down, and later waves would only wait on it.
        if (!read && wave.length > 1 && i < toProbe.length) stopped = 'rpc';
      } catch (e) {
        if (signal?.aborted) stopped = 'deadline';
        else error ??= String((e as Error)?.message ?? e).slice(0, 300); // an unexpected failure of one wave: go on
      }
    }
  }
  const missing = toProbe.filter((a) => !controls.has(a));
  return { controls, failed, missing, fromCache, probed, error, stopped, stats, tookMs: Date.now() - t0 };
}

/** Resolve with p, or reject as soon as the signal fires (the work in flight is abandoned, not cancelled). */
function withSignal<T>(p: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Cached controls only (never probes), for bulk reads by the browser. */
export function cachedMany(chainId: number, addresses: string[], block: number | 'latest'): Map<string, Controls | null> {
  const out = new Map<string, Controls | null>();
  for (const a of addresses) out.set(a.toLowerCase(), cacheGet(chainId, a, block));
  return out;
}
