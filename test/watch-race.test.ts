/**
 * watch: runs racing with edits, cancels, shutdowns and crashes, on a temp database. A run is held inside its query
 * by a test valuation adapter that waits on a gate, so each test can act while a run is in flight. No network.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'watch', featuresDir, env: { BLAST_WATCH_LEASE_REFRESH_MS: '100' } });
after(env.cleanup);
const { d } = await bootTest(env);

const run = await import('../src/features/watch/run.ts');
const lists = await import('../src/features/watch/lists.ts');
const store = await import('../src/features/watch/store.ts');
const jobs = await import('../src/core/jobs.ts');
const reg = await import('../src/core/registry.ts');
const { rpc } = await import('../src/sources/rpc.ts');

const pool = rpc(1);
const realRpc = { batch: pool.batch, block: pool.block, blockNumber: pool.blockNumber };
const realFetch = globalThis.fetch;
const unmocked = (what: string) => async () => {
  throw new Error(`${what}: not mocked`);
};
pool.batch = unmocked('rpc batch');
pool.block = unmocked('rpc block');
pool.blockNumber = unmocked('rpc blockNumber');
globalThis.fetch = (async () => {
  throw new Error('fetch: not mocked');
}) as typeof fetch;
after(() => {
  Object.assign(pool, realRpc);
  globalThis.fetch = realFetch;
});

const NOW = Math.floor(Date.now() / 1000);
const BLOCK = 20_000_000;
const addr = (c: string) => `0x${c.repeat(40)}`;
const [A, B, C] = ['a', 'b', 'c'].map(addr);
const now = () => Math.floor(Date.now() / 1000);
function seed(address: string, name: string, feature: string, usd: number) {
  seedContract(d, { chain: 1, address, name, sources: `S-${name}`, code: `H-${name}` });
  d.prepare('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, ?)').run(address, feature);
  d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, 0, ?, ?, ?)').run(
    address,
    BLOCK,
    usd,
    '[]',
    NOW,
    NOW - 60,
  );
}
seed(A, 'PoolA', 'test:race-a', 10_000);
seed(B, 'PoolB', 'test:race-b', 20_000);
seed(C, 'PoolC', 'test:race-b', 30_000);
d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, ?)').run(`blockts:1:${BLOCK}`, JSON.stringify(NOW - 60), NOW);

/** A gate the test adapter waits on: close() before a run, entered() resolves once the run is inside its query. */
let gate = { open: () => {}, wait: Promise.resolve(), entered: Promise.resolve(), enter: () => {} };
function closeGate() {
  let open = () => {};
  let enter = () => {};
  const wait = new Promise<void>((r) => (open = r));
  const entered = new Promise<void>((r) => (enter = r));
  gate = { open, wait, entered, enter };
  d.prepare("DELETE FROM valuation_extras WHERE adapter = 'zz-gate'").run(); // so the next run asks the adapter again
}
/** With skipOnce, the adapter's next call skips every address (a settle pass asks again, and that call waits on the gate). */
let skipOnce = false;
reg.beginOwner('feature:zzgate');
try {
  reg.registerValuationAdapter({
    id: 'zz-gate',
    value: async (_chainId, addresses, _block, ctx) => {
      if (skipOnce) {
        skipOnce = false;
        ctx.skip?.(addresses);
        return new Map();
      }
      gate.enter();
      await gate.wait;
      return new Map();
    },
  });
} finally {
  reg.endOwner();
}
after(() => reg.removeOwned('feature:zzgate'));

const row = (id: number) => store.getWatchRow(id)!;
const runsOf = (id: number) => store.listRuns(id, { limit: 20 }).map(store.runJson);
const alertsOf = (id: number) => store.listAlerts({ watchId: id }, { limit: 200, offset: 0 }).alerts;

test('a query changed while a run is in flight: that run is superseded and stores nothing; the next one sets the new baseline', async () => {
  const w = lists.createList({ name: 'Race', query: { features: ['test:race-a'] }, interval: '1h' });
  assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).status, 'baseline');
  assert.equal(row(w.id).baseline_rows, 1);

  closeGate();
  const inFlight = run.runWatch(w.id, { trigger: 'manual' });
  await gate.entered;
  const changed = lists.updateList(w.id, { query: { features: ['test:race-b'] }, interval: '2h' });
  assert.deepEqual([changed.baselineRows, changed.running, changed.lastCommitmentId], [0, true, null]);
  gate.open();
  const r = await inFlight;
  assert.equal(r.status, 'superseded');
  const after1 = row(w.id);
  assert.deepEqual([after1.baseline_rows, after1.last_commitment_id, after1.epoch, after1.running_by], [0, null, 1, null], "the old query's list never becomes the new baseline");
  assert.ok(after1.next_run_at! <= now(), 'still due: the new query runs next');
  assert.equal(runsOf(w.id)[0].status, 'superseded');
  assert.deepEqual(alertsOf(w.id), []);

  const next = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([next.status, next.deployments, next.summary?.alerts], ['baseline', 2, 0], 'the new query sets its own baseline, raising nothing');
  assert.deepEqual(alertsOf(w.id), []);
  assert.equal(row(w.id).next_run_at, row(w.id).last_run_at! + 7200, 'the interval set during the run applies');
});

test('an edit made while the query ran applies to that run: rules are read when the query returns', async () => {
  const w = lists.createList({ name: 'Rules race', query: { features: ['test:race-a'] }, interval: '1h' });
  await run.runWatch(w.id, { trigger: 'manual' });
  seed(addr('d'), 'PoolD', 'test:race-a', 500);
  closeGate();
  const inFlight = run.runWatch(w.id, { trigger: 'manual' });
  await gate.entered;
  lists.updateList(w.id, { rules: { minUsd: 1_000 }, interval: '3h' });
  gate.open();
  const r = await inFlight;
  assert.deepEqual([r.status, r.summary?.new, r.summary?.belowMin], ['ok', 0, 1], 'the $500 newcomer is under the minUsd set meanwhile');
  assert.equal(row(w.id).next_run_at, row(w.id).last_run_at! + 3 * 3600);
});

test('PATCH with the query exactly as GET returns it (another key order) keeps the baseline', async () => {
  const w = lists.createList({ name: 'Same query', query: { sameCodeAs: A } });
  await run.runWatch(w.id, { trigger: 'manual' });
  const before = row(w.id);
  assert.equal(before.baseline_rows, 1);
  const got = store.listJson(before).query;
  const back = lists.updateList(w.id, { name: 'Same query, renamed', query: { ...got, chains: [1] } });
  assert.deepEqual([back.baselineRows, back.lastCommitmentId, row(w.id).epoch], [1, before.last_commitment_id, 0]);
  const reordered = Object.fromEntries(Object.entries(got).reverse());
  assert.equal(lists.updateList(w.id, { query: reordered }).baselineRows, 1);
  assert.equal(lists.updateList(w.id, { query: { sameCodeAs: B } }).baselineRows, 0, 'a different query still starts over');
});

test('a watchlist that never ran stays due when its interval changes, and is due at once when turned on', () => {
  const w = lists.createList({ name: 'Never ran', query: { features: ['test:race-a'] } });
  const t = now();
  assert.ok(lists.updateList(w.id, { interval: '1h' }).nextRunAt! <= t, 'not pushed out by an hour');
  const off = lists.createList({ name: 'Created off', query: { features: ['test:race-a'] }, enabled: false });
  lists.updateList(off.id, { interval: '12h' });
  const on = lists.updateList(off.id, { enabled: true });
  assert.ok(on.nextRunAt! <= now(), 'its first (baseline) run is due at once');
  // After a run, a new interval counts from that run.
  d.prepare('UPDATE watch_lists SET last_run_at = ? WHERE id = ?').run(t - 600, off.id);
  assert.equal(lists.updateList(off.id, { interval: '1h' }).nextRunAt, t - 600 + 3600);
  lists.updateList(w.id, { enabled: false });
  lists.updateList(off.id, { enabled: false });
});

test('a run refreshes its lease while it runs; a lease left by a crashed process expires after RUN_LEASE_SEC', async () => {
  assert.equal(store.RUN_LEASE_SEC, 120);
  const w = lists.createList({ name: 'Heartbeat', query: { features: ['test:race-a'] }, interval: '1h' });
  await run.runWatch(w.id, { trigger: 'manual' });
  closeGate();
  const inFlight = run.runWatch(w.id, { trigger: 'manual' });
  await gate.entered;
  d.prepare('UPDATE watch_lists SET running_since = ? WHERE id = ?').run(now() - 100, w.id);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(row(w.id).running_since! >= now() - 2, 'refreshed by the run (every 100 ms in this test, 15 s normally)');
  assert.equal(store.listJson(row(w.id)).running, true);
  gate.open();
  assert.equal((await inFlight).status, 'ok');

  // A crashed process: its lease is not refreshed any more; after RUN_LEASE_SEC the watchlist is free again.
  d.prepare("UPDATE watch_lists SET running_since = ?, running_by = 'dead-process' WHERE id = ?").run(now() - 30, w.id);
  assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).status, 'skipped');
  d.prepare('UPDATE watch_lists SET running_since = ? WHERE id = ?').run(now() - store.RUN_LEASE_SEC - 1, w.id);
  assert.equal(store.listJson(row(w.id)).running, false);
  d.prepare("INSERT INTO watch_runs(watch_id, status, trigger, started_at) VALUES (?, 'running', 'schedule', ?)").run(w.id, now() - 300);
  assert.equal(run.tick().interrupted, 1, 'the tick marks the dead run interrupted once its lease is gone');
  assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).status, 'ok');
  // ...while a run whose lease is fresh (alive in another process) is left alone.
  d.prepare("UPDATE watch_lists SET running_since = ?, running_by = 'other-process' WHERE id = ?").run(now(), w.id);
  d.prepare("INSERT INTO watch_runs(watch_id, status, trigger, started_at) VALUES (?, 'running', 'schedule', ?)").run(w.id, now() - 300);
  assert.equal(run.tick().interrupted, 0);
  d.prepare('UPDATE watch_lists SET running_since = NULL, running_by = NULL, enabled = 0 WHERE id = ?').run(w.id);
  d.prepare("UPDATE watch_runs SET status = 'failed' WHERE watch_id = ? AND status = 'running'").run(w.id);
});

test('cancelling a run while its query runs gives the lease back at once and moves a due watchlist one interval on', async () => {
  const w = lists.createList({ name: 'Cancel', query: { features: ['test:race-a'] }, interval: '1h' });
  await run.runWatch(w.id, { trigger: 'manual' });
  const baselineAt = row(w.id).baseline_at;
  d.prepare('UPDATE watch_lists SET next_run_at = 0 WHERE id = ?').run(w.id);
  closeGate();
  const job = jobs.submitJob('watch:run', { watchId: w.id, trigger: 'schedule' });
  await gate.entered;
  const t = now();
  jobs.cancelJob(job.id);
  const r = row(w.id);
  assert.equal(r.running_by, null, 'released right away, not when the query returns');
  assert.ok(r.next_run_at! >= t + 3600 - 1, 'not due again at the next tick');
  assert.equal(runsOf(w.id)[0].status, 'cancelled');
  assert.ok(!run.tick().submitted?.some((s) => s.watchId === w.id));
  gate.open();
  const done = await jobs.waitForJob(job.id, 10_000);
  assert.equal(done.status, 'cancelled');
  assert.equal(runsOf(w.id)[0].status, 'cancelled', 'nothing stored when the query finally returned');
  assert.equal(row(w.id).baseline_at, baselineAt);
  lists.updateList(w.id, { enabled: false });
});

test('a burst of due watchlists is spread over ticks: at most RUNS_PER_TICK new runs per tick, the most overdue first', async () => {
  for (const w of store.allLists()) lists.updateList(w.id, { enabled: false });
  const ids = Array.from({ length: run.RUNS_PER_TICK + 2 }, (_, i) => lists.createList({ name: `Burst ${i}`, query: { features: ['test:race-a'] } }).id);
  for (const [i, id] of ids.entries()) d.prepare('UPDATE watch_lists SET next_run_at = ? WHERE id = ?').run(now() - 100 + i, id);
  const t1 = run.tick();
  assert.deepEqual(
    t1.submitted?.map((x) => x.watchId),
    ids.slice(0, run.RUNS_PER_TICK),
  );
  assert.equal(t1.waiting, 2);
  for (const x of t1.submitted ?? []) await jobs.waitForJob(x.jobId, 10_000);
  const t2 = run.tick();
  assert.deepEqual(
    t2.submitted?.map((x) => x.watchId),
    ids.slice(run.RUNS_PER_TICK),
    'the rest go out at the next tick',
  );
  for (const x of t2.submitted ?? []) await jobs.waitForJob(x.jobId, 10_000);
  for (const id of ids) lists.updateList(id, { enabled: false });
});

test('scheduled runs go to the default lane: a run held in its query never holds up the scheduled lane (every feature’s schedules, the tick)', async () => {
  for (const w of store.allLists()) lists.updateList(w.id, { enabled: false });
  const w = lists.createList({ name: 'Lane', query: { features: ['test:race-a'] }, interval: '1h' });
  closeGate();
  const sub = run.tick().submitted?.find((x) => x.watchId === w.id);
  assert.ok(sub, 'submitted by the tick');
  await gate.entered;
  // A job in the scheduled lane (where every schedule submits, this feature's tick included) runs and finishes while
  // the watch run is still inside its query.
  const other = jobs.submitJob('watch:deliver', {}, { lane: 'scheduled' });
  const done = await jobs.waitForJob(other.id, 5_000);
  assert.equal(done.status, 'done');
  assert.equal(jobs.getJob(sub!.jobId)?.status, 'running');
  gate.open();
  assert.equal((await jobs.waitForJob(sub!.jobId, 10_000)).status, 'done');
  lists.updateList(w.id, { enabled: false });
});

test('cancelling a run during a settle pass: recorded cancelled, the lease back at once, nothing stored', async () => {
  const w = lists.createList({ name: 'Cancel in a pass', query: { features: ['test:race-a'] }, interval: '1h' });
  await run.runWatch(w.id, { trigger: 'manual' });
  const baselineAt = row(w.id).baseline_at;
  closeGate();
  skipOnce = true; // the first pass leaves the value incomplete: the second pass waits on the gate
  const job = jobs.submitJob('watch:run', { watchId: w.id, trigger: 'manual' });
  await gate.entered;
  jobs.cancelJob(job.id);
  assert.equal(row(w.id).running_by, null, 'released right away');
  gate.open();
  assert.equal((await jobs.waitForJob(job.id, 10_000)).status, 'cancelled');
  const last = runsOf(w.id)[0];
  assert.deepEqual([last.status, last.error], ['cancelled', 'cancelled while the query ran; nothing was stored']);
  assert.equal(row(w.id).baseline_at, baselineAt);
  lists.updateList(w.id, { enabled: false });
});

// Last: stopJobs() stops the job runner of this process (as the server does on SIGTERM).
test('a server stopping (SIGTERM) during a run gives the lease back at once: after a restart the watchlist runs', async () => {
  const w = lists.createList({ name: 'Shutdown', query: { features: ['test:race-a'] }, interval: '1h' });
  await run.runWatch(w.id, { trigger: 'manual' });
  const baselineAt = row(w.id).baseline_at;
  d.prepare('UPDATE watch_lists SET next_run_at = 0 WHERE id = ?').run(w.id);
  closeGate();
  const job = jobs.submitJob('watch:run', { watchId: w.id, trigger: 'schedule' });
  await gate.entered;
  assert.equal(jobs.stopJobs('server stopped (SIGTERM)'), 1);
  const r = row(w.id);
  assert.deepEqual([r.running_by, r.running_since, r.next_run_at], [null, null, 0], 'free, and still due');
  assert.equal(store.listJson(r).running, false);
  const last = runsOf(w.id)[0];
  assert.deepEqual([last.status, last.error], ['failed', 'interrupted: server stopped (SIGTERM)']);
  assert.equal(jobs.getJob(job.id)?.status, 'failed');
  gate.open();
  await new Promise((r2) => setTimeout(r2, 50));
  assert.equal(row(w.id).baseline_at, baselineAt, 'the abandoned query stored nothing');
  const again = await run.runWatch(w.id, { trigger: 'schedule' });
  assert.equal(again.status, 'ok', 'not "another run is in progress"');
});
