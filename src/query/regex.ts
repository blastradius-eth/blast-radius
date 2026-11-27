import { Worker } from 'node:worker_threads';
import { dbFile, getBlob, stmt } from '../db/db.ts';

/**
 * Time-boxed regex scans for the engine's sourceRegex and nameRegex conditions.
 *
 * A pattern with catastrophic backtracking ((a+)+$ and friends) blocks the thread that runs it, and JavaScript
 * cannot interrupt a single RegExp.test. So the scan runs in a worker thread (regex-worker.ts) that the query
 * terminates when its budget runs out; matches found before that still count, and the query reports a warning
 * saying the result is partial. Patterns are also capped in length (validateQuery).
 *
 * BLAST_REGEX_BUDGET_MS sets the budget for all regex scanning in one query (default 10000 ms).
 * BLAST_REGEX_CONCURRENCY caps the scans (worker threads) running at once in the process (default 2, 1-8): a scan
 * waits for a free slot within its own deadline, and reports `busy` when none frees up in time.
 *
 * REGEX_LIMITS are the pattern lengths the HTTP API accepts (routes-core sanitizeQuery); trusted callers (the CLI,
 * code calling runQuery) are not limited, since the worker budget is what keeps a scan from hanging the process.
 */
export const REGEX_LIMITS = Object.freeze({ source: 300, name: 200 });

export function regexBudgetMs(): number {
  const n = Number(process.env.BLAST_REGEX_BUDGET_MS);
  return Number.isFinite(n) && n > 0 ? n : 10_000;
}

/** BLAST_REGEX_CONCURRENCY: scans running at once per process (default 2, 1-8). */
export function regexConcurrency(): number {
  const n = Number(process.env.BLAST_REGEX_CONCURRENCY);
  return Number.isInteger(n) && n >= 1 && n <= 8 ? n : 2;
}

/**
 * `busy`: no scan slot freed up before the deadline, so nothing was scanned (other queries' scans held every slot).
 * `timedOut`: the scan stopped at the deadline (or never started); `scanned` of `total` were checked.
 */
export type ScanOutcome<T> = { hits: T; scanned: number; total: number; timedOut: boolean; busy: boolean; ms: number };

let activeScans = 0;
const waiting: (() => void)[] = [];

/** Take a scan slot, waiting until `deadline` at most. False when none freed up in time. */
function acquireSlot(deadline: number): Promise<boolean> {
  if (activeScans < regexConcurrency()) {
    activeScans++;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const grant = () => {
      clearTimeout(timer);
      activeScans++;
      resolve(true);
    };
    const timer = setTimeout(
      () => {
        const i = waiting.indexOf(grant);
        if (i >= 0) waiting.splice(i, 1);
        resolve(false);
      },
      Math.max(0, deadline - Date.now()),
    );
    waiting.push(grant);
  });
}

function releaseSlot() {
  activeScans--;
  while (waiting.length && activeScans < regexConcurrency()) waiting.shift()!();
}

/** Run `scan` holding a slot, or report busy (nothing scanned) when none frees up before the deadline. */
async function withSlot<T>(deadline: number, empty: () => T, total: number, scan: () => Promise<ScanOutcome<T>>): Promise<ScanOutcome<T>> {
  const t0 = Date.now();
  if (!(await acquireSlot(deadline))) return { hits: empty(), scanned: 0, total, timedOut: true, busy: true, ms: Date.now() - t0 };
  try {
    return await scan();
  } finally {
    releaseSlot();
  }
}

type Msg = { type: 'batch'; hits: unknown[]; scanned: number } | { type: 'done'; scanned: number };

function runWorker(data: object, deadline: number, onBatch: (hits: unknown[], scanned: number) => void): Promise<{ timedOut: boolean; scanned: number }> {
  return new Promise((resolve, reject) => {
    let scanned = 0;
    let done = false;
    let timedOut = false;
    let settled = false;
    const w = new Worker(new URL('./regex-worker.ts', import.meta.url), { workerData: data, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    const timer = setTimeout(
      () => {
        if (done) return;
        timedOut = true;
        void w.terminate();
      },
      Math.max(1, deadline - Date.now()),
    );
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    w.on('message', (m: Msg) => {
      if (timedOut) return; // only what arrived before the deadline counts
      if (m.type === 'batch') {
        scanned = m.scanned;
        onBatch(m.hits, m.scanned);
      } else if (m.type === 'done') {
        done = true;
        scanned = m.scanned;
      }
    });
    w.on('error', (e) => settle(() => reject(e)));
    w.on('exit', () => settle(() => resolve({ timedOut: timedOut || !done, scanned })));
  });
}

/** Which of `names` match `pattern` (flags 'm'), within the deadline. Unscanned names count as not matching. */
export async function scanNames(pattern: string, names: string[], deadline: number): Promise<ScanOutcome<Set<number>>> {
  if (!names.length) return { hits: new Set(), scanned: 0, total: 0, timedOut: false, busy: false, ms: 0 };
  return withSlot(deadline, () => new Set<number>(), names.length, async () => {
    const t0 = Date.now();
    const hits = new Set<number>();
    const r = await runWorker({ mode: 'names', pattern, flags: 'm', names }, deadline, (batch) => {
      for (const i of batch as number[]) hits.add(i);
    });
    return { hits, scanned: r.scanned, total: names.length, timedOut: r.timedOut, busy: false, ms: Date.now() - t0 };
  });
}

/**
 * For each [key, chainId, address], the first verified source file (in path order) matching `pattern` (flags 'm').
 * Keys missing from the map did not match, or were not reached before the deadline (timedOut).
 */
export async function scanSources(pattern: string, items: [string, number, string][], deadline: number): Promise<ScanOutcome<Map<string, string>>> {
  if (!items.length) return { hits: new Map(), scanned: 0, total: 0, timedOut: false, busy: false, ms: 0 };
  const file = dbFile();
  if (!file) return scanSourcesInline(pattern, items, deadline, Date.now());
  return withSlot(deadline, () => new Map<string, string>(), items.length, async () => {
    const t0 = Date.now();
    const hits = new Map<string, string>();
    const r = await runWorker({ mode: 'sources', pattern, flags: 'm', dbFile: file, items }, deadline, (batch) => {
      for (const [k, p] of batch as [string, string][]) hits.set(k, p);
    });
    return { hits, scanned: r.scanned, total: items.length, timedOut: r.timedOut, busy: false, ms: Date.now() - t0 };
  });
}

/** In-memory databases cannot be shared with a worker: scan here, checking the deadline between contracts. */
function scanSourcesInline(pattern: string, items: [string, number, string][], deadline: number, t0: number): ScanOutcome<Map<string, string>> {
  const re = new RegExp(pattern, 'm');
  const hits = new Map<string, string>();
  let scanned = 0;
  for (const [key, chainId, address] of items) {
    if (Date.now() > deadline) return { hits, scanned, total: items.length, timedOut: true, busy: false, ms: Date.now() - t0 };
    for (const f of stmt("SELECT path, hash FROM files WHERE chain_id = ? AND address = ? AND hash != ''").all(chainId, address) as { path: string; hash: string }[]) {
      const text = getBlob(f.hash);
      if (text && re.test(text)) {
        hits.set(key, f.path);
        break;
      }
    }
    scanned++;
  }
  return { hits, scanned, total: items.length, timedOut: false, busy: false, ms: Date.now() - t0 };
}
