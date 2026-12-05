import { Worker } from 'node:worker_threads';
import { DEFAULT_CHAIN, chainIds } from '../chains.ts';
import { stmt } from '../db/db.ts';
import { coverage } from '../query/engine.ts';
import { queued } from '../ingest/pipeline.ts';
import { pendingSourcifyCount } from '../ingest/sourcify.ts';
import { listReplays } from '../replay/replays.ts';

/** Rows per status (queued, fetching, fetched, unverified, clone, nocode, error) and proxies, for every chain. */
function statusCounts(): Map<number, { byStatus: Record<string, number>; proxies: number }> {
  const out = new Map<number, { byStatus: Record<string, number>; proxies: number }>();
  for (const r of stmt('SELECT chain_id, status, COUNT(*) n, SUM(implementation IS NOT NULL) p FROM contracts GROUP BY chain_id, status').all() as {
    chain_id: number;
    status: string;
    n: number;
    p: number | null;
  }[]) {
    let x = out.get(r.chain_id);
    if (!x) out.set(r.chain_id, (x = { byStatus: {}, proxies: 0 }));
    x.byStatus[r.status] = r.n;
    x.proxies += r.p ?? 0;
  }
  return out;
}

/**
 * The index's counts behind GET /api/chains and GET /api/stats (routes-core.ts keeps them): rows per chain by language
 * and status, proxies, queued, waiting for a Sourcify check, and for `chainId` (Ethereum) the scanned factories and the
 * last fetch, plus the stored replays. Whole-table counts: on the public server's 2.4 GB index they take about a second.
 * The same function runs on the server's thread and in the counting worker (index-counts-worker.ts), so both count
 * exactly the same way.
 */
export function countIndex(ids: number[] = chainIds(), chainId: number = DEFAULT_CHAIN) {
  return {
    coverage: coverage(ids).byChain,
    status: statusCounts(),
    queued: new Map(ids.map((id) => [id, queued(id)])),
    pendingSourcify: new Map(ids.map((id) => [id, pendingSourcifyCount(id)])),
    factoriesScanned: (stmt('SELECT COUNT(*) n FROM factory_scans WHERE chain_id = ? AND children IS NOT NULL').get(chainId) as { n: number }).n,
    lastFetchedAt: (stmt('SELECT MAX(fetched_at) t FROM contracts WHERE chain_id = ?').get(chainId) as { t: number | null }).t,
    replays: listReplays(),
  };
}

export type IndexCounts = ReturnType<typeof countIndex>;

type Answer = { id: number; ok: true; value: IndexCounts; ms: number } | { id: number; ok: false; error: string };
type Waiting = { resolve: (r: { value: IndexCounts; ms: number }) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** The counting worker, started on first use and kept for the next count (each one has its own waiting list). */
let counter: { worker: Worker; file: string; waiting: Map<number, Waiting> } | null = null;
let nextId = 0;

/**
 * Count the index in a worker thread, through a read-only connection of its own to `file`, so the server's event loop
 * never waits for it: answers how long the count itself took (`ms`, without the worker's start). The worker starts on
 * first use (loading the modules countIndex() uses takes about half a second) and stays, about 35 MB of heap, never
 * keeping the process alive while nothing waits for it; one for another file replaces it. A count that does not answer
 * within `timeoutMs` fails, and its worker is stopped (the next count starts a fresh one), as does a worker that exits
 * or breaks, or one that cannot start (the promise rejects; this never throws).
 */
export function countIndexInWorker(file: string, opts: { ids?: number[]; chainId?: number; timeoutMs?: number } = {}): Promise<{ value: IndexCounts; ms: number }> {
  const { ids = chainIds(), chainId = DEFAULT_CHAIN, timeoutMs = 60_000 } = opts;
  if (counter && counter.file !== file) stopIndexCountsWorker();
  if (!counter) {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./index-counts-worker.ts', import.meta.url), { workerData: { file }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    } catch (e) {
      // No thread for it (ERR_WORKER_INIT_FAILED when the system refuses one): the caller counts on its own thread.
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    const me = { worker, file, waiting: new Map<number, Waiting>() };
    const settle = (id: number) => {
      const w = me.waiting.get(id);
      if (!w) return null;
      me.waiting.delete(id);
      clearTimeout(w.timer);
      if (!me.waiting.size) worker.unref();
      return w;
    };
    const gone = (e: Error) => {
      if (counter === me) counter = null;
      for (const id of [...me.waiting.keys()]) settle(id)?.reject(e);
    };
    worker.on('message', (m: Answer) => {
      const w = settle(m.id);
      if (!w) return;
      if (m.ok) w.resolve({ value: m.value, ms: m.ms });
      else w.reject(new Error(`index counts worker: ${m.error}`));
    });
    worker.on('error', (e) => gone(e instanceof Error ? e : new Error(String(e))));
    worker.on('exit', (code) => gone(new Error(`index counts worker exited (code ${code})`)));
    worker.unref();
    counter = me;
  }
  const me = counter;
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!me.waiting.delete(id)) return;
      reject(new Error(`index counts worker: no answer within ${Math.round(timeoutMs / 1000)} s`));
      if (counter === me) stopIndexCountsWorker();
    }, timeoutMs);
    me.waiting.set(id, { resolve, reject, timer });
    // A count someone waits for keeps the process alive until it answers (or times out); an idle worker never does.
    me.worker.ref();
    me.worker.postMessage({ id, ids, chainId });
  });
}

/** Stop the counting worker (tests, another database): counts still waiting fail; the next count starts a new one. */
export function stopIndexCountsWorker(): void {
  const me = counter;
  if (!me) return;
  counter = null;
  for (const [id, w] of [...me.waiting]) {
    me.waiting.delete(id);
    clearTimeout(w.timer);
    w.reject(new Error('index counts worker stopped'));
  }
  void me.worker.terminate();
}
