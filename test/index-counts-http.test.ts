import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

// GET /api/stats as the public server answers it, where counting the index is expensive: here every count but the
// first goes to the worker (BLAST_COUNTS_EXPENSIVE_MS=0). A due answer is the kept counts, at once, and starts a count in
// the worker; a later answer has the worker's counts. A worker that cannot start is logged, and the next due answer is
// counted on the server's thread instead (no error for the caller).
const env = prepareEnv({ features: 'none', env: { BLAST_COUNTS_EXPENSIVE_MS: '0' } });
after(env.cleanup);

// What the server logs (stderr): a failed worker says so, and the counts then come from the server's thread, so the
// first test, whose counts must come from the worker, checks that nothing was said.
const logged: string[] = [];
const write = process.stderr.write.bind(process.stderr);
(process.stderr as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
  logged.push(String(chunk));
  return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
};
after(() => {
  (process.stderr as { write: unknown }).write = write;
});
const workerFailed = () => logged.some((l) => l.includes('the counting worker failed'));
const { d } = await bootTest(env);
const { startServer } = await import('../src/server/server.ts');
const { stopIndexCountsWorker } = await import('../src/server/index-counts.ts');
after(stopIndexCountsWorker);

seedContract(d, { chain: 1, address: `0x${'1'.repeat(40)}`, name: 'Pool' });
const queue = (n: number) => d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at) VALUES (1, ?, 'queued', 0)").run(`0x${String(n).padStart(40, '0')}`);

const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
after(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
const port = (server.address() as AddressInfo).port;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function stats() {
  const r = await fetch(`http://127.0.0.1:${port}/api/stats`);
  assert.equal(r.status, 200);
  const timing = r.headers.get('server-timing') ?? '';
  const ms = Number(/counts;dur=([\d.]+)/.exec(timing)?.[1]);
  return { queued: ((await r.json()) as { byStatus: Record<string, number> }).byStatus.queued ?? 0, ms };
}
/** Past the kept counts' window (20 times the last count's time). */
const untilDue = (ms: number) => sleep(Math.min(30_000, ms * 20) + 60);

test('a due answer is the kept counts; the counts the worker makes meanwhile come with a later answer', async () => {
  const first = await stats();
  assert.ok(Number.isFinite(first.ms), 'Server-Timing says how long the count took');
  queue(1);
  await untilDue(first.ms);
  assert.equal((await stats()).queued, first.queued, 'due: the kept counts, at once (a count starts in the worker)');
  let now = first;
  for (let i = 0; i < 200 && now.queued === first.queued; i++) {
    await sleep(25);
    now = await stats();
  }
  assert.equal(now.queued, first.queued + 1, "the worker's counts arrived");
  assert.ok(!workerFailed(), 'from the worker: it never failed, so no count was made on the server thread instead');
});

test('a worker that cannot start: logged, and the next due answer is counted on the server thread', async () => {
  stopIndexCountsWorker();
  const wt = createRequire(import.meta.url)('node:worker_threads');
  const Worker = wt.Worker;
  wt.Worker = function () {
    throw Object.assign(new Error('EAGAIN'), { code: 'ERR_WORKER_INIT_FAILED' });
  };
  syncBuiltinESMExports();
  try {
    const before = await stats();
    queue(2);
    await untilDue(before.ms);
    assert.equal((await stats()).queued, before.queued, 'due: the kept counts (the worker failed to start)');
    await sleep(25);
    assert.equal((await stats()).queued, before.queued + 1, 'counted on the server thread for now');
    assert.ok(workerFailed(), 'the failure is logged');
  } finally {
    wt.Worker = Worker;
    syncBuiltinESMExports();
  }
});
