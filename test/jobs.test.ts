import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv } from './helpers.ts';

const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const { d } = await bootTest(env);

// Rows a previous process left behind, written before this process's runner starts.
const old = Math.floor(Date.now() / 1000) - 3600;
const ins = d.prepare("INSERT INTO jobs(id, type, key, params, status, created_at, started_at, runner_id, heartbeat_at) VALUES (?, 'fetch', ?, '{}', ?, ?, ?, ?, ?)");
ins.run('0000000000000001', 'fetch:a', 'running', old, old, 'previous-runner', old);
ins.run('0000000000000002', 'fetch:b', 'queued', old, null, 'previous-runner', old);
// a job another live server is running right now (fresh heartbeat): left alone
ins.run('0000000000000003', 'fetch:c', 'running', old, old, 'other-live-runner', Math.floor(Date.now() / 1000));

const jobs = await import('../src/core/jobs.ts');
const reg = await import('../src/core/registry.ts');

/** A job type whose runs wait until released (or aborted), reporting progress. */
const gates = new Map<string, () => void>();
const release = (name: string) => gates.get(name)?.();
reg.registerJob({
  type: 'test:wait',
  describe: 'waits for release()',
  key: (p) => p.name,
  validate: (p) => (typeof p.name === 'string' && p.name ? [] : ['name is required']),
  run: (p, ctx) =>
    new Promise((resolve, reject) => {
      ctx.progress(1, 2, `waiting ${p.name}`);
      ctx.log(`started ${p.name}`);
      gates.set(p.name, () => {
        ctx.progress(2, 2, 'released');
        resolve({ name: p.name });
      });
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason));
    }),
});
reg.registerJob({
  type: 'test:fail',
  describe: 'always fails',
  run: async () => {
    throw new Error('it broke with test-etherscan-key inside'); // a configured secret: must be redacted
  },
});
reg.registerJob({
  type: 'test:chatty',
  describe: 'logs 250 lines through util/log',
  run: async () => {
    const { log, setQuiet } = await import('../src/util/log.ts');
    setQuiet(true); // keep the test output short; the job log still gets every line
    try {
      for (let i = 1; i <= 250; i++) log.info(`line ${i}`);
    } finally {
      setQuiet(false);
    }
    return 'ok';
  },
});

const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const status = (id: string) => jobs.getJob(id)?.status;

test('jobs left running by a previous process are marked failed (interrupted) at startup', () => {
  jobs.initJobs();
  assert.equal(status('0000000000000001'), 'failed');
  assert.equal(jobs.getJob('0000000000000001')?.error, 'interrupted');
  assert.equal(status('0000000000000002'), 'failed');
  assert.equal(status('0000000000000003'), 'running', 'a live runner with a fresh heartbeat is left alone');
  assert.throws(() => jobs.cancelJob('0000000000000003'), /another server process/);
});

test('progress, log tail and result', async () => {
  const id = jobs.startJob('test:wait', { name: 'p' });
  await until(() => status(id) === 'running');
  assert.deepEqual(jobs.getJob(id)?.progress, { done: 1, total: 2, note: 'waiting p' });
  assert.ok(jobs.getJob(id)?.log.some((l) => /started p$/.test(l)));
  release('p');
  const done = await jobs.waitForJob(id);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.result, { name: 'p' });
  assert.deepEqual(done.progress, { done: 2, total: 2, note: 'released' });
  // persisted: the table says the same once the job is no longer live
  const row = d.prepare('SELECT status, result, progress, started_at, finished_at FROM jobs WHERE id = ?').get(id) as Record<string, unknown>;
  assert.equal(row.status, 'done');
  assert.deepEqual(JSON.parse(String(row.result)), { name: 'p' });
  assert.ok(row.started_at && row.finished_at);
});

test('dedupe: one queued or running job per key', async () => {
  const a = jobs.submitJob('test:wait', { name: 'd' });
  const b = jobs.submitJob('test:wait', { name: 'd' });
  assert.equal(b.id, a.id);
  assert.equal(b.deduped, true);
  const other = jobs.submitJob('test:wait', { name: 'e' });
  assert.notEqual(other.id, a.id);
  release('d');
  release('e');
  await jobs.waitForJob(a.id);
  await jobs.waitForJob(other.id);
  const c = jobs.submitJob('test:wait', { name: 'd' });
  assert.notEqual(c.id, a.id, 'a finished job does not block a new one');
  await until(() => gates.has('d') && status(c.id) === 'running');
  release('d');
  await jobs.waitForJob(c.id);
});

test('at most 2 run at once; the rest wait in order', async () => {
  gates.clear();
  const ids = ['c1', 'c2', 'c3'].map((name) => jobs.startJob('test:wait', { name }));
  await until(() => status(ids[0]) === 'running' && status(ids[1]) === 'running');
  assert.equal(status(ids[2]), 'queued');
  assert.equal(jobs.listJobs({ status: 'running' }).filter((j) => ids.includes(j.id)).length, 2);
  release('c1');
  await until(() => status(ids[2]) === 'running');
  assert.equal(status(ids[0]), 'done');
  release('c2');
  release('c3');
  for (const id of ids) await jobs.waitForJob(id);
});

test('cancel: a running job is aborted through its signal; a queued one is cancelled at once', async () => {
  gates.clear();
  const [r1, r2, q] = ['x1', 'x2', 'x3'].map((name) => jobs.startJob('test:wait', { name }));
  await until(() => status(r1) === 'running' && status(r2) === 'running');
  assert.equal(jobs.cancelJob(q)?.status, 'cancelled');
  jobs.cancelJob(r1);
  const c = await jobs.waitForJob(r1);
  assert.equal(c.status, 'cancelled');
  assert.ok(c.log.some((l) => /cancel requested/.test(l)));
  assert.equal(jobs.cancelJob(r1)?.status, 'cancelled', 'cancelling a finished job changes nothing');
  release('x2');
  await jobs.waitForJob(r2);
  assert.equal(jobs.cancelJob('ffffffffffffffff'), null);
});

test('failures are recorded with the error redacted; params are validated', async () => {
  const id = jobs.startJob('test:fail', {});
  const r = await jobs.waitForJob(id);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /it broke with ‹redacted› inside/);
  assert.throws(() => jobs.startJob('test:wait', {}), (e: Error & { status?: number }) => e.status === 400 && /name is required/.test(e.message));
  assert.throws(() => jobs.startJob('no-such-type', {}), /Unknown job type/);
  assert.throws(() => jobs.startJob('test:wait', [] as never), /params must be a JSON object/);
});

test('the log tail keeps the last 200 lines, including what the job logs through util/log', async () => {
  const r = await jobs.waitForJob(jobs.startJob('test:chatty', {}));
  assert.equal(r.status, 'done');
  assert.equal(r.log.length, 200);
  assert.match(r.log[0], /line 51$/);
  assert.match(r.log[199], /line 250$/);
});

test('core job types validate and normalize their params', () => {
  const v = (type: string, p: unknown) => {
    try {
      jobs.submitJob(type, p);
      return 'started';
    } catch (e) {
      return (e as Error).message;
    }
  };
  assert.match(v('ingest', { language: 'vyper' }), /chainId is required/);
  assert.match(v('ingest', { chainId: 1, language: 'rust' }), /language must be/);
  assert.match(v('ingest', { chainId: 'nowhere', language: 'vyper' }), /Unknown chain "nowhere"/);
  assert.match(v('ingest', { chainId: 1, language: 'vyper', pages: 0 }), /pages must be/);
  assert.match(v('fetch', { limit: 'lots' }), /limit must be/);
  assert.match(v('fetch', { chainID: 1 }), /unknown param "chainID"/);
  assert.match(v('expand-factories', {}), /chainId is required/);
  assert.deepEqual(
    jobs.jobTypesInfo().map((t) => t.type).slice(0, 3),
    ['ingest', 'fetch', 'expand-factories'],
  );
});

test('listJobs: newest first, filters, no log tails', () => {
  const list = jobs.listJobs({ limit: 500 });
  assert.ok(list.length >= 10);
  assert.ok(list.every((j, i) => i === 0 || list[i - 1].createdAt >= j.createdAt));
  assert.ok(list.every((j) => j.log.length === 0));
  assert.ok(jobs.listJobs({ type: 'test:fail' }).every((j) => j.type === 'test:fail'));
  assert.ok(jobs.listJobs({ status: 'cancelled' }).length >= 2);
});

test('stopJobs marks running jobs interrupted (server shutdown)', async () => {
  gates.clear();
  const id = jobs.startJob('test:wait', { name: 'stop' });
  await until(() => status(id) === 'running');
  assert.equal(jobs.stopJobs('test shutdown'), 1);
  const r = jobs.getJob(id)!;
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'interrupted: test shutdown');
  await new Promise((resolve) => setTimeout(resolve, 20)); // let the aborted run() settle
  assert.equal(jobs.getJob(id)!.error, 'interrupted: test shutdown', 'the settling run does not overwrite the outcome');
});
