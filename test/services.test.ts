import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { bootTest, prepareEnv } from './helpers.ts';

// Services and schedules: started by the server only, stopped on shutdown and when their feature is disabled;
// scheduled jobs have a reserved slot, so they run while long jobs fill the default lane.
const env = prepareEnv({ features: 'none' });
after(env.cleanup);
await bootTest(env);

const reg = await import('../src/core/registry.ts');
const jobs = await import('../src/core/jobs.ts');
const services = await import('../src/core/services.ts');
const { startServer } = await import('../src/server/server.ts');

const events: string[] = [];
let signal: AbortSignal | null = null;
const gates = new Map<string, () => void>();

reg.registerJob({
  type: 'zz:long',
  describe: 'waits until released',
  key: (p) => p.name,
  run: (p, ctx) =>
    new Promise((resolve, reject) => {
      gates.set(p.name, () => resolve(p.name));
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason));
    }),
});
reg.registerJob({ type: 'zz:tick', describe: 'scheduled work', run: async () => (events.push('tick ran'), 'ticked') });

reg.beginOwner('feature:zzwatch');
try {
  reg.registerService({
    id: 'zzwatch:watcher',
    describe: 'watches',
    start: (ctx) => {
      signal = ctx.signal;
      events.push(`started with server ${ctx.server?.port ? 'yes' : 'no'}`);
      ctx.signal.addEventListener('abort', () => events.push('aborted'));
    },
    stop: () => void events.push('stopped'),
  });
  reg.registerSchedule({ id: 'zzwatch:scan', job: 'zz:tick', everyMs: 60_000, runAtStart: true, params: () => ({}) });
  reg.registerSchedule({ id: 'zzwatch:broken', job: 'zz:missing', everyMs: 60_000 });
} finally {
  reg.endOwner();
}

const until = async (cond: () => boolean, ms = 5_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('validation: schedules need a sane period and a job; services an id and start()', () => {
  assert.throws(() => reg.registerSchedule({ id: 'fast', job: 'zz:tick', everyMs: 50 }), /at least 10000/);
  assert.throws(() => reg.registerService({ id: 'nostart' } as never), /start function/);
});

test('loading features starts nothing: services run only in a server', () => {
  assert.equal(signal, null);
  assert.ok(services.servicesInfo().every((s) => !s.running));
});

test('the server starts services and schedules; a scheduled job runs while long jobs fill the default lane', async () => {
  const a = jobs.startJob('zz:long', { name: 'a' });
  const b = jobs.startJob('zz:long', { name: 'b' });
  await until(() => jobs.getJob(a)?.status === 'running' && jobs.getJob(b)?.status === 'running');
  const queued = jobs.startJob('zz:long', { name: 'c' });
  assert.equal(jobs.getJob(queued)?.status, 'queued', 'the default lane is full');

  const server: http.Server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
  try {
    assert.ok((server.address() as AddressInfo).port > 0);
    assert.equal(events[0], 'started with server yes');
    await until(() => events.includes('tick ran'));
    const info = services.servicesInfo();
    const scan = info.find((s) => s.id === 'zzwatch:scan')!;
    assert.equal(scan.running, true);
    assert.equal(jobs.getJob(scan.lastSubmitted!.jobId)?.status, 'done', 'ran in the reserved scheduled slot');
    assert.equal(jobs.getJob(queued)?.status, 'queued', 'and did not take a default slot');
    const broken = info.find((s) => s.id === 'zzwatch:broken')!;
    assert.match(broken.error ?? '', /job type "zz:missing" is not registered/);
    assert.equal(info.find((s) => s.id === 'zzwatch:watcher')?.owner, 'feature:zzwatch');
  } finally {
    for (const g of gates.values()) g();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('a disabled feature\'s services stop (signal aborted, stop() called); stopServices stops the rest', async () => {
  assert.equal(signal?.aborted, false);
  reg.disableOwner('feature:zzwatch', 'migration 150-zzwatch failed: boom');
  await until(() => events.includes('stopped'));
  assert.equal(signal?.aborted, true);
  assert.ok(events.includes('aborted'));
  assert.deepEqual(
    services.servicesInfo().filter((x) => x.owner !== 'core'),
    [],
    'its registrations are gone',
  );
  assert.equal(await services.stopServices('test end'), 1, "only the core's own schedule (core:prune-caches) was still running");
});
