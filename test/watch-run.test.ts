/**
 * watch: runs end to end on a temp database. Values come from cached valuations (no RPC), so each run is
 * deterministic; every network client is mocked and fails fast when a test did not expect it. Webhooks are delivered
 * to a local receiver (BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1 only inside those tests). Discovery runs against mocked
 * Blockscout, Etherscan and RPC answers, so its Etherscan count is exact.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'watch', featuresDir, env: { BLAST_WATCH_WEBHOOK_BACKOFF_MS: '1' } });
after(env.cleanup);
const { d } = await bootTest(env);

const run = await import('../src/features/watch/run.ts');
const lists = await import('../src/features/watch/lists.ts');
const store = await import('../src/features/watch/store.ts');
const hooks = await import('../src/features/watch/webhooks.ts');
const disc = await import('../src/features/watch/discovery.ts');
const jobs = await import('../src/core/jobs.ts');
const { rpc } = await import('../src/sources/rpc.ts');

/* ------------------------------------------------------------------ no network unless a test says so */

const pool = rpc(1);
const realRpc = { batch: pool.batch, block: pool.block, blockNumber: pool.blockNumber };
const realFetch = globalThis.fetch;
const unmocked = (what: string) => async () => {
  throw new Error(`${what}: not mocked`);
};
pool.batch = unmocked('rpc batch');
pool.block = unmocked('rpc block');
pool.blockNumber = unmocked('rpc blockNumber');
globalThis.fetch = (async (u: string | URL) => {
  throw new Error(`fetch ${String(u).slice(0, 40)}: not mocked`);
}) as typeof fetch;
after(() => {
  Object.assign(pool, realRpc);
  globalThis.fetch = realFetch;
});

/* ------------------------------------------------------------------ fixtures */

const NOW = Math.floor(Date.now() / 1000);
const BLOCK = 20_000_000;
const addr = (c: string) => `0x${c.repeat(40)}`;
const [A, B, C, E, F, G, H] = ['a', 'b', 'c', 'e', 'f', '1', '2'].map(addr);

function seed(address: string, name: string, feature = 'test:watch') {
  seedContract(d, { chain: 1, address, name, sources: `S-${name}`, code: `H-${name}` });
  d.prepare('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, ?)').run(address, feature);
}
/** A recent cached valuation: runs at 'latest' reuse it (the newest block that covers the most addresses wins). */
function value(address: string, usd: number, block = BLOCK) {
  d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, 0, ?, ?, ?)').run(
    address,
    block,
    usd,
    JSON.stringify(usd ? [{ symbol: 'ETH', amount: usd / 2000, usd }] : []),
    NOW,
    NOW - 60,
  );
}
const alertsOf = (watchId: number) => store.listAlerts({ watchId }, { limit: 200, offset: 0 }).alerts.map(store.alertJson);
const row = (id: number) => store.getWatchRow(id)!;

let mainId = 0;

test('a first run sets the baseline; later runs raise new-match, value-up and gone alerts, each run hash-committed', async () => {
  seed(A, 'PoolA');
  seed(B, 'PoolB');
  value(A, 10_000);
  value(B, 5_000);
  const w = lists.createList({ name: 'Pools', query: { features: ['test:watch'], label: 'pools' }, interval: '1h' });
  mainId = w.id;
  assert.equal(w.nextRunAt !== null && w.nextRunAt <= Math.floor(Date.now() / 1000), true, 'a new watchlist is due at once');

  const r1 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.equal(r1.status, 'baseline');
  assert.equal(r1.deployments, 2);
  assert.equal(r1.summary?.alerts, 0);
  assert.deepEqual(alertsOf(w.id), [], 'a baseline raises nothing');
  assert.match(r1.commitmentId ?? '', /^[0-9a-f]{16}$/);
  assert.equal(row(w.id).baseline_rows, 2);

  seed(C, '<img src=x onerror=alert(1)>Pool'); // names are attacker-controlled: stored as text, escaped on output
  value(C, 2_000);
  const r2 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.equal(r2.status, 'ok');
  assert.equal(r2.prevCommitmentId, r1.commitmentId);
  const a2 = alertsOf(w.id);
  assert.deepEqual(
    a2.map((a) => [a.kind, a.address]),
    [['new-match', C]],
  );
  assert.deepEqual([a2[0].details.usd, a2[0].details.block, a2[0].details.name, a2[0].runId, a2[0].commitmentId], [2_000, BLOCK, '<img src=x onerror=alert(1)>Pool', r2.runId, r2.commitmentId]);

  for (const [a, usd] of [
    [A, 25_000],
    [B, 5_000],
    [C, 2_000],
  ] as const)
    value(a, usd, BLOCK + 10);
  const r3 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r3.summary?.up, r3.summary?.new], [1, 0]);
  const up = alertsOf(w.id).find((a) => a.kind === 'value-up')!;
  assert.deepEqual([up.address, up.details.usd, up.details.referenceUsd, up.details.changePct, up.details.block], [A, 25_000, 10_000, 150, BLOCK + 10]);

  d.prepare("DELETE FROM features WHERE address = ? AND feature = 'test:watch'").run(B);
  const r4 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.equal(r4.summary?.gone, 1);
  const gone = alertsOf(w.id).find((a) => a.kind === 'gone')!;
  assert.deepEqual([gone.address, gone.details.previousUsd, gone.details.name], [B, 5_000, 'PoolB']);

  const runs = store.listRuns(w.id, { limit: 10 }).map(store.runJson);
  assert.deepEqual(
    runs.map((r) => r.status),
    ['ok', 'ok', 'ok', 'baseline'],
  );
  assert.ok(runs.every((r) => /^[0-9a-f]{16}$/.test(r.commitmentId ?? '') && r.trigger === 'manual' && r.finishedAt));
  const after4 = row(w.id);
  assert.equal(after4.last_commitment_id, r4.commitmentId);
  assert.equal(after4.next_run_at, after4.last_run_at! + 3600);
  assert.equal(after4.running_by, null, 'the lease is given back');
  assert.equal(d.prepare('SELECT COUNT(*) n FROM commitments WHERE id = ?').get(r4.commitmentId!)!.n, 1, 'the run is a stored commitment');
});

test('a failing run keeps the baseline, retries sooner, and raises ONE error alert for the whole streak', async () => {
  seed(E, 'PoolE'); // no cached value at the current block: valuing it needs RPC, which fails
  const before = row(mainId);
  const f1 = await run.runWatch(mainId, { trigger: 'schedule' });
  assert.equal(f1.status, 'failed');
  assert.match(f1.error ?? '', /not mocked/);
  const f2 = await run.runWatch(mainId, { trigger: 'schedule' });
  assert.equal(f2.status, 'failed');
  const errs = alertsOf(mainId).filter((a) => a.kind === 'error');
  assert.equal(errs.length, 1, 'one alert, not one per failure');
  assert.equal(errs[0].details.failures, 2);
  const w = row(mainId);
  assert.equal(w.fail_streak, 2);
  assert.equal(w.baseline_rows, before.baseline_rows, 'the baseline stays');
  assert.equal(w.last_commitment_id, before.last_commitment_id);
  assert.equal(w.next_run_at, w.last_run_at! + 1800, 'the second failure in a row retries after 30 min, not the 1 h interval');
  assert.equal(w.last_status, 'failed');

  value(E, 7_000, BLOCK + 10); // the outage is over
  const ok = await run.runWatch(mainId, { trigger: 'schedule' });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.summary?.new, 1, 'measured against the baseline from before the failures');
  assert.equal(row(mainId).fail_streak, 0);
  assert.equal(alertsOf(mainId).filter((a) => a.kind === 'error').length, 1);
  const f3 = await (async () => {
    seed(F, 'PoolF');
    return run.runWatch(mainId, { trigger: 'schedule' });
  })();
  assert.equal(f3.status, 'failed');
  assert.equal(alertsOf(mainId).filter((a) => a.kind === 'error').length, 2, 'a new streak gets a new alert');
  value(F, 1, BLOCK + 10);
  assert.equal((await run.runWatch(mainId, { trigger: 'schedule' })).status, 'ok');
});

test('two runs of one watchlist never overlap: the lease skips the second, the job runner dedupes', async () => {
  const [x, y] = await Promise.all([run.runWatch(mainId, { trigger: 'manual' }), run.runWatch(mainId, { trigger: 'manual' })]);
  assert.deepEqual([x.status, y.status].sort(), ['ok', 'skipped']);
  assert.match((x.status === 'skipped' ? x : y).reason ?? '', /in progress/);
  // A lease another process holds (fresh) blocks a run; a stale one is taken over.
  d.prepare('UPDATE watch_lists SET running_since = ?, running_by = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), 'other-process', mainId);
  assert.equal((await run.runWatch(mainId, { trigger: 'manual' })).status, 'skipped');
  d.prepare('UPDATE watch_lists SET running_since = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - store.RUN_LEASE_SEC - 5, mainId);
  assert.equal((await run.runWatch(mainId, { trigger: 'manual' })).status, 'ok');

  const j1 = jobs.submitJob('watch:run', { watchId: mainId, trigger: 'manual' });
  const j2 = jobs.submitJob('watch:run', { watchId: String(mainId), trigger: 'schedule' });
  assert.equal(j1.deduped, false);
  assert.deepEqual([j2.id, j2.deduped], [j1.id, true], 'one queued or running run per watchlist, whatever triggered it');
  const done = await jobs.waitForJob(j1.id, 10_000);
  assert.equal(done.status, 'done');
  assert.equal((done.result as { status: string }).status, 'ok');
  assert.throws(() => jobs.submitJob('watch:run', { watchId: 99999 }), /no watchlist 99999/);
  assert.throws(() => jobs.submitJob('watch:run', { watchId: mainId, extra: 1 }), /unknown param/);
  assert.throws(() => jobs.submitJob('watch:run', { watchId: mainId, trigger: 'bogus' }), /trigger must be/);
  // A turned-off watchlist is skipped by the scheduler, but a manual run still works.
  lists.updateList(mainId, { enabled: false });
  assert.equal((await run.runWatch(mainId, { trigger: 'schedule' })).status, 'skipped');
  assert.equal((await run.runWatch(mainId, { trigger: 'manual' })).status, 'ok');
  lists.updateList(mainId, { enabled: true });
});

test('a changed query starts over: the baseline goes and the next run raises no new-match alerts', async () => {
  const w = lists.updateList(mainId, { query: { features: ['test:watch'], label: 'pools v2' } });
  assert.equal(w.baselineRows, 0);
  assert.equal(w.lastCommitmentId, null);
  const n = alertsOf(mainId).length;
  const r = await run.runWatch(mainId, { trigger: 'manual' });
  assert.equal(r.status, 'baseline');
  assert.equal(alertsOf(mainId).length, n);
  const same = lists.updateList(mainId, { query: { features: ['test:watch'], label: 'pools v2' }, name: 'Pools renamed' });
  assert.equal(same.baselineRows, r.deployments, 'the same query keeps the baseline');
  assert.equal(same.name, 'Pools renamed');
});

test('a run whose values may be incomplete (a valuation adapter failed) holds back drops until a complete run', async () => {
  const reg = await import('../src/core/registry.ts');
  const X = addr('3');
  seed(X, 'Vault', 'test:incomplete');
  value(X, 100_000, BLOCK + 30);
  d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, ?)').run(`blockts:1:${BLOCK + 30}`, JSON.stringify(NOW - 60), NOW);
  // The adapter is registered for the whole test (one valuation setup): it answers "nothing" until it fails.
  let failing = false;
  reg.beginOwner('feature:zzfail');
  try {
    reg.registerValuationAdapter({
      id: 'zz-fail',
      value: async () => {
        if (failing) throw new Error('adapter down');
        return new Map();
      },
    });
  } finally {
    reg.endOwner();
  }
  try {
    const w = lists.createList({ name: 'Incomplete values', query: { features: ['test:incomplete'] } });
    assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).status, 'baseline');
    const block = BLOCK + 40;
    d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, ?)').run(`blockts:1:${block}`, JSON.stringify(NOW - 60), NOW);
    value(X, 1_000, block);
    failing = true;
    const held = await run.runWatch(w.id, { trigger: 'manual' });
    assert.equal(held.status, 'ok');
    assert.deepEqual([held.summary?.valuesIncomplete, held.summary?.heldDown, held.summary?.down, held.summary?.passes], [true, 1, 0, 2], 'a 99% fall while an adapter failed is not trusted (a second pass failed too)');
    assert.deepEqual(alertsOf(w.id), []);
    failing = false;
    const complete = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([complete.summary?.valuesIncomplete, complete.summary?.down, complete.summary?.revalued], [false, 1, 0]);
    const down = alertsOf(w.id).find((a) => a.kind === 'value-down')!;
    assert.deepEqual([down.address, down.details.referenceUsd, down.details.usd, down.details.incomplete], [X, 100_000, 1_000, undefined], 'measured from the reference kept through the incomplete run');
    lists.updateList(w.id, { enabled: false });
  } finally {
    reg.removeOwned('feature:zzfail');
  }
});

test("an adapter that cannot run on the chain at all (the core's unavailable) lacks its part in every run: a fall of the rest is certain and alerts", async () => {
  const reg = await import('../src/core/registry.ts');
  const Y = `0x${'4d'.repeat(20)}`; // not one of the single-digit addresses later tests discover
  seed(Y, 'Vault2', 'test:never');
  for (const b of [BLOCK + 50, BLOCK + 60]) d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, ?)').run(`blockts:1:${b}`, JSON.stringify(NOW - 60), NOW);
  value(Y, 100_000, BLOCK + 50);
  reg.beginOwner('feature:zznever');
  try {
    reg.registerValuationAdapter({
      id: 'zz-never',
      value: async () => {
        throw Object.assign(new Error('no route to its data on this chain'), { unavailable: true });
      },
    });
  } finally {
    reg.endOwner();
  }
  try {
    const w = lists.createList({ name: 'Never answers here', query: { features: ['test:never'] } });
    assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).status, 'baseline');
    value(Y, 1_000, BLOCK + 60);
    const r = await run.runWatch(w.id, { trigger: 'manual' });
    // Neither value has that part: the core's part fell by 99%, so the drain is certain (no hold, no wait).
    assert.deepEqual([r.summary?.valuesIncomplete, r.summary?.heldDown, r.summary?.down], [true, 0, 1]);
    const down = alertsOf(w.id).find((a) => a.kind === 'value-down')!;
    assert.deepEqual([down.address, down.details.referenceUsd, down.details.usd, down.details.held, down.details.missing], [Y, 100_000, 1_000, undefined, ['zz-never']]);
    lists.updateList(w.id, { enabled: false });
  } finally {
    reg.removeOwned('feature:zznever');
  }
});

/* ------------------------------------------------------------------ webhooks */

type Got = { headers: http.IncomingHttpHeaders; body: string; url: string };
const got: Got[] = [];
let mode: 'ok' | '500' | '302' | '400' | 'huge' | 'huge-gzip' | 'slow' = 'ok';
let inFlight = 0;
let maxInFlight = 0;
const receiver = http.createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    got.push({ headers: req.headers, body, url: req.url ?? '' });
    if (req.url?.includes('stall=1')) {
      // A receiver that takes 1.5 s to answer, whatever the mode (it holds one of the sender's slots).
      setTimeout(() => {
        res.writeHead(200);
        res.end('ok');
      }, 1500);
      return;
    }
    if (mode === 'huge') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(1024 * 1024) });
      res.end('x'.repeat(1024 * 1024));
    } else if (mode === 'huge-gzip') {
      // About 1 KiB on the wire, 1 MiB once decoded: it cannot be read even cut at 64 KiB.
      const gz = zlib.gzipSync(Buffer.from('x'.repeat(1024 * 1024)));
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': String(gz.length) });
      res.end(gz);
    } else if (mode === 'slow') {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        res.writeHead(200);
        res.end('ok');
      }, 300);
    } else if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('thanks <b>\u0007bold</b>');
    } else if (mode === '302') {
      res.writeHead(302, { location: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/elsewhere` });
      res.end();
    } else {
      res.writeHead(mode === '500' ? 500 : 400, { 'content-type': 'text/plain' });
      res.end(`no (${mode})`);
    }
  });
});
// Started by the first webhook test (a top-level await after test() calls would let the runner end the file early).
let hookUrl = '';
async function listening() {
  if (receiver.listening) return;
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', () => r()));
  hookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook?token=abc123`;
}
after(() => new Promise((r) => (receiver.listening ? receiver.close(r) : r(undefined))));

/** Webhook tests reach a local receiver: private targets (and plain http) only inside them. */
async function withPrivate<T>(fn: () => Promise<T>): Promise<T> {
  await listening();
  const saved = process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE;
  process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE = '1';
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE;
    else process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE = saved;
  }
}

let hookId = 0;
let secret = '';
let otherId = 0;

test('webhooks: signed deliveries to a local receiver, carrying only the alerts of their own watchlist', async () => {
  await listening();
  await assert.rejects(hooks.createWebhook({ url: hookUrl }), /https/, 'without the test switch, http and loopback are refused');
  await withPrivate(async () => {
    const created = await hooks.createWebhook({ url: hookUrl, name: 'local receiver' });
    hookId = created.webhook.id;
    secret = created.secret;
    assert.equal(created.webhook.url, `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/…c123`, 'listings mask the URL (its path may carry a token)');
    assert.ok(!JSON.stringify(hooks.listHooks()).includes(secret), 'listings never show the secret');
    assert.ok(!JSON.stringify(d.prepare('SELECT * FROM watch_webhooks').all()).includes(secret), 'nor does the database');
    assert.ok(!JSON.stringify(d.prepare('SELECT * FROM watch_webhooks').all()).includes('abc123'), 'nor the URL token: the URL is stored encrypted');
    lists.updateList(mainId, { webhookIds: [hookId] });

    // Another watchlist, not linked to the webhook: its alerts must never reach this receiver.
    seed(G, 'OtherPool', 'test:other');
    value(G, 3_000, BLOCK + 10);
    otherId = lists.createList({ name: 'Other', query: { features: ['test:other'] } }).id;
    await run.runWatch(otherId, { trigger: 'manual' });
    seed(H, 'OtherPool2', 'test:other');
    value(H, 4_000, BLOCK + 10);
    const other = await run.runWatch(otherId, { trigger: 'manual' });
    assert.equal(other.summary?.new, 1);
    assert.deepEqual(other.deliveries, []);
    assert.equal(got.length, 0);

    // A new deployment on the linked watchlist: one signed POST.
    d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'test:watch')").run(G);
    const r = await run.runWatch(mainId, { trigger: 'manual' });
    assert.equal(r.summary?.new, 1);
    assert.equal(r.deliveries.length, 1);
    assert.deepEqual([r.deliveries[0].status, r.deliveries[0].httpStatus, r.deliveries[0].attempts], ['ok', 200, 1]);
    assert.equal(got.length, 1);
    const g = got[0];
    assert.equal(g.url, '/hook?token=abc123');
    assert.equal(g.headers['content-type'], 'application/json');
    assert.equal(g.headers['x-blast-event'], 'blast-radius.alerts');
    assert.equal(g.headers['x-blast-delivery'], r.deliveries[0].id);
    const ts = String(g.headers['x-blast-timestamp']);
    assert.ok(Math.abs(Number(ts) - Date.now() / 1000) < 60);
    const id = String(g.headers['x-blast-delivery']);
    assert.ok(hooks.verifySignature(secret, id, ts, g.body, String(g.headers['x-blast-signature'])), 'the signature verifies over "<delivery id>.<timestamp>.<raw body>"');
    assert.ok(!hooks.verifySignature(secret, 'f'.repeat(24), ts, g.body, String(g.headers['x-blast-signature'])), 'a replay under a fresh delivery id fails');
    const body = JSON.parse(g.body);
    assert.deepEqual(Object.keys(body).sort(), ['alerts', 'delivery', 'event', 'more', 'sentAt', 'watch']);
    assert.equal(body.delivery, id);
    assert.deepEqual([body.event, body.watch, body.more], ['blast-radius.alerts', { id: mainId, name: 'Pools renamed' }, 0]);
    assert.deepEqual(
      body.alerts.map((a: { kind: string; address: string; runId: number }) => [a.kind, a.address, a.runId]),
      [['new-match', G, r.runId]],
    );
    assert.match(body.sentAt, /^\d{4}-\d\d-\d\dT/);
    const log = hooks.listDeliveries({ webhookId: hookId, limit: 5 })[0];
    assert.deepEqual([log.status, log.httpStatus, log.errorCode, log.responseExcerpt], ['ok', 200, null, 'thanks <b> bold</b>']);
    assert.ok(!JSON.stringify(hooks.listDeliveries({ webhookId: hookId, limit: 50 })).includes(secret), 'the delivery log never holds the secret');
    assert.equal(hooks.listHooks()[0].lastStatus, 'ok');
  });
});

/** Queue a delivery of one fresh alert of the main watchlist and send it. */
async function deliverOne() {
  const id = store.insertAlert({ watchId: mainId, runId: null, kind: 'new-match', chainId: 1, address: H, details: { usd: 1 } });
  const [delivery] = hooks.queueDeliveries(mainId, null, [id]);
  return (await hooks.deliver(delivery))!;
}

test('webhooks: retries with backoff on 5xx, never follows a redirect, does not retry a 4xx', async () => {
  await withPrivate(async () => {
    got.length = 0;
    mode = '500';
    const d500 = await deliverOne();
    assert.deepEqual([d500.status, d500.httpStatus, d500.errorCode, d500.attempts], ['failed', 500, 'http', 3]);
    assert.equal(got.length, 3);
    assert.equal(new Set(got.map((g) => g.headers['x-blast-delivery'])).size, 1, 'one delivery id on every attempt');
    assert.ok(got.every((g) => hooks.verifySignature(secret, String(g.headers['x-blast-delivery']), String(g.headers['x-blast-timestamp']), g.body, String(g.headers['x-blast-signature']))));

    got.length = 0;
    mode = '302';
    const d302 = await deliverOne();
    assert.deepEqual([d302.status, d302.httpStatus, d302.errorCode, d302.attempts], ['failed', 302, 'redirect', 1]);
    assert.equal(got.length, 1, 'the redirect target never got the signed body');

    got.length = 0;
    mode = '400';
    const d400 = await deliverOne();
    assert.deepEqual([d400.status, d400.httpStatus, d400.attempts, d400.responseExcerpt], ['failed', 400, 1, 'no (400)']);
    assert.equal(hooks.listHooks()[0].failCount, 3);

    // A test send is one attempt (5 s at most), and never counts toward turning the webhook off.
    got.length = 0;
    mode = '500';
    const t500 = await hooks.sendTest(hookId);
    assert.deepEqual([t500.status, t500.attempts, got.length], ['failed', 1, 1]);
    mode = 'ok';
    const t = await hooks.sendTest(hookId);
    assert.deepEqual([t.status, t.event], ['ok', 'blast-radius.test']);
    assert.equal(JSON.parse(got.at(-1)!.body).test, true);
    assert.equal(hooks.listHooks()[0].failCount, 3);
  });
});

test('webhooks: 10 failed deliveries in a row turn the webhook off and raise an error alert; turning it on resets the count', async () => {
  await withPrivate(async () => {
    mode = '400';
    for (let i = 0; i < 7; i++) await deliverOne();
    const h = hooks.listHooks()[0];
    assert.equal(h.enabled, false);
    assert.equal(h.failCount, 10);
    assert.match(h.disabledReason ?? '', /10 failed deliveries in a row/);
    const errs = store.listAlerts({ kind: 'error' }, { limit: 50, offset: 0 }).alerts.map(store.alertJson);
    assert.ok(errs.some((a) => a.watchId === null && a.details.webhookId === hookId));
    // Turned off: nothing is queued for it, and a delivery queued before it was turned off is skipped (not failed).
    const alertId = store.insertAlert({ watchId: mainId, runId: null, kind: 'new-match', chainId: 1, address: H, details: { usd: 1 } });
    assert.deepEqual(hooks.queueDeliveries(mainId, null, [alertId]), []);
    const on = await hooks.updateWebhook(hookId, { enabled: true });
    assert.deepEqual([on.enabled, on.failCount, on.disabledReason], [true, 0, null]);
    const [queued] = hooks.queueDeliveries(mainId, null, [alertId]);
    const off = await hooks.updateWebhook(hookId, { enabled: false });
    assert.deepEqual([off.enabled, off.disabledReason], [false, 'turned off']);
    const n = got.length;
    const skipped = (await hooks.deliver(queued))!;
    assert.deepEqual([skipped.status, skipped.errorCode], ['skipped', 'disabled']);
    assert.equal(got.length, n);
    assert.equal(hooks.listHooks()[0].failCount, 0, 'a skipped delivery is not a failure');
    await hooks.updateWebhook(hookId, { enabled: true });
    mode = 'ok';
  });
});

test('webhooks: an unlinked webhook gets nothing; a rotated secret signs from then on; deleting unlinks', async () => {
  await withPrivate(async () => {
    const id = store.insertAlert({ watchId: mainId, runId: null, kind: 'gone', chainId: 1, address: H, details: {} });
    const [queued] = hooks.queueDeliveries(mainId, null, [id]);
    lists.updateList(mainId, { webhookIds: [] });
    const n = got.length;
    const s = (await hooks.deliver(queued))!;
    assert.deepEqual([s.status, s.errorCode], ['skipped', 'unlinked']);
    assert.equal(got.length, n);
    lists.updateList(mainId, { webhookIds: [hookId] });

    const rotated = hooks.rotateSecret(hookId);
    assert.notEqual(rotated.secret, secret);
    const d1 = await deliverOne();
    assert.equal(d1.status, 'ok');
    const last = got.at(-1)!;
    const sig = (k: string) => hooks.verifySignature(k, String(last.headers['x-blast-delivery']), String(last.headers['x-blast-timestamp']), last.body, String(last.headers['x-blast-signature']));
    assert.ok(sig(rotated.secret));
    assert.ok(!sig(secret));
    secret = rotated.secret;

    // A delivery left 'pending' by a stopped run is sent by watch:deliver.
    const id2 = store.insertAlert({ watchId: mainId, runId: null, kind: 'gone', chainId: 1, address: H, details: {} });
    const [left] = hooks.queueDeliveries(mainId, null, [id2]);
    d.prepare('UPDATE watch_deliveries SET created_at = created_at - 600 WHERE id = ?').run(left);
    assert.ok(hooks.staleDeliveryCount() >= 1);
    const job = jobs.submitJob('watch:deliver', {});
    const res = (await jobs.waitForJob(job.id, 10_000)).result as { sent: number; ok: number };
    assert.ok(res.sent >= 1 && res.ok >= 1);
    assert.equal(hooks.listDeliveries({ webhookId: hookId, limit: 100 }).find((x) => x.id === left)?.status, 'ok');

    // Deleting a webhook unlinks it everywhere and drops its delivery log.
    assert.equal(hooks.deleteWebhook(hookId), true);
    assert.deepEqual(store.webhookIdsOf(mainId), []);
    assert.deepEqual(hooks.listDeliveries({ webhookId: hookId, limit: 10 }), []);
    assert.equal(hooks.deleteWebhook(hookId), false);
  });
});

test('webhooks: a long answer is read from its first 64 KiB; one too large to read is "unconfirmed" (not a failure); a blocked name hides its address; clear URLs of old rows get encrypted', async () => {
  await listening();
  const port = (receiver.address() as AddressInfo).port;
  const local = await withPrivate(async () => (await hooks.createWebhook({ url: `${hookUrl}&huge=1`, name: 'big answers' })).webhook);
  lists.updateList(mainId, { webhookIds: [local.id] });
  await withPrivate(async () => {
    // 1 MiB: safeFetch cuts it at 64 KiB (the truncate option), so the status line is read and 200 is a success.
    mode = 'huge';
    const before = hooks.listHooks().find((h) => h.id === local.id)!.failCount;
    const big = await deliverOne();
    const h = hooks.listHooks().find((x) => x.id === local.id)!;
    assert.deepEqual([big.status, big.httpStatus, big.attempts, big.responseExcerpt?.length], ['ok', 200, 1, 200]);
    assert.deepEqual([h.failCount, h.lastStatus], [0, 'ok']);
    // A compressed answer that decodes past 64 KiB cannot be read: "unconfirmed", not retried, never held against it.
    mode = 'huge-gzip';
    const bomb = await deliverOne();
    const hb = hooks.listHooks().find((x) => x.id === local.id)!;
    assert.deepEqual([bomb.status, bomb.errorCode, bomb.attempts], ['unconfirmed', 'too-large', 1]);
    assert.match(bomb.error ?? '', /may have accepted it/);
    assert.deepEqual([hb.failCount, hb.lastStatus, hb.enabled], [before, 'unconfirmed', true], 'never held against the webhook');
    // A test send answered the same way: the webhook's last status is what the delivery says, never "failed".
    const t1 = await hooks.sendTest(local.id);
    const h1 = hooks.listHooks().find((x) => x.id === local.id)!;
    assert.equal(h1.lastStatus, t1.status, 'the webhook shows what its test delivery says');
    assert.equal(t1.status, 'unconfirmed');
    assert.equal(h1.failCount, before, 'a test send never counts');
    mode = 'ok';
  });
  // A name that resolves to a loopback address, sent without the local-testing switch: refused, address not shown.
  const named = await withPrivate(async () => (await hooks.createWebhook({ url: `https://localhost:${port}/in`, name: 'named' })).webhook);
  lists.updateList(mainId, { webhookIds: [named.id] });
  const blocked = await deliverOne();
  assert.deepEqual([blocked.status, blocked.errorCode], ['failed', 'blocked']);
  assert.ok(!/127\.0\.0\.1|::1/.test(blocked.error ?? ''), blocked.error ?? '');
  // A row an earlier version stored with its URL in clear: masked in listings, still delivered, then encrypted.
  const t = Math.floor(Date.now() / 1000);
  const legacyId = Number(
    d
      .prepare('INSERT INTO watch_webhooks(name, url, secret_enc, enabled, created_at, updated_at, secret_at) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .run('legacy', `${hookUrl}&legacy=CLEARTOKEN`, hooks.encryptSecret('whsec_legacy'), t, t, t).lastInsertRowid,
  );
  assert.equal(hooks.listHooks().find((h) => h.id === legacyId)!.url, `http://127.0.0.1:${port}/…OKEN`);
  lists.updateList(mainId, { webhookIds: [legacyId] });
  await withPrivate(async () => assert.equal((await deliverOne()).status, 'ok'));
  assert.ok(hooks.encryptLegacyUrls() >= 1);
  assert.ok(!JSON.stringify(d.prepare('SELECT * FROM watch_webhooks WHERE id = ?').get(legacyId)).includes('CLEARTOKEN'));
  await withPrivate(async () => assert.equal((await deliverOne()).status, 'ok', 'delivered from the encrypted URL'));
  assert.ok(got.at(-1)!.url.endsWith('legacy=CLEARTOKEN'));
  for (const id of [local.id, named.id, legacyId]) hooks.deleteWebhook(id);
});

test('webhooks: deliveries go out several at a time; in the server a sender service sends them, so the run does not wait', async () => {
  await withPrivate(async () => {
    const { webhook, secret: s2 } = await hooks.createWebhook({ url: `${hookUrl}&slow=1`, name: 'slow' });
    lists.updateList(mainId, { webhookIds: [webhook.id] });
    mode = 'slow';
    maxInFlight = 0;
    for (let i = 0; i < 3; i++) {
      const id = store.insertAlert({ watchId: mainId, runId: null, kind: 'gone', chainId: 1, address: H, details: {} });
      hooks.queueDeliveries(mainId, null, [id]);
    }
    const t0 = Date.now();
    const r = await hooks.deliverOpen({});
    assert.deepEqual([r.sent, r.ok], [3, 3]);
    assert.ok(maxInFlight >= 2, `${maxInFlight} at once`);
    assert.ok(Date.now() - t0 < 850, 'three 300 ms receivers in parallel, not one after another');

    // The sender service: a run hands its deliveries over (pending) and returns; the sender sends them at once.
    const ac = new AbortController();
    hooks.startSender({ signal: ac.signal, log: () => {} });
    try {
      assert.equal(hooks.senderActive(), true);
      seed(addr('9'), 'SenderPool', 'test:watch');
      value(addr('9'), 1_000, BLOCK + 10);
      const n = got.length;
      const out = await run.runWatch(mainId, { trigger: 'manual' });
      assert.equal(out.summary?.new, 1);
      assert.ok(
        out.deliveries.length === 1 && ['pending', 'sending'].includes(out.deliveries[0].status),
        `handed to the sender, not sent by the run (${out.deliveries.map((x) => x.status).join(', ')})`,
      );
      const t1 = Date.now();
      while (Date.now() - t1 < 5_000 && hooks.listDeliveries({ webhookId: webhook.id, limit: 1 })[0]?.status !== 'ok') await new Promise((r2) => setTimeout(r2, 20));
      assert.equal(hooks.listDeliveries({ webhookId: webhook.id, limit: 1 })[0].status, 'ok');
      const last = got.at(-1)!;
      assert.equal(got.length, n + 1);
      assert.ok(hooks.verifySignature(s2, String(last.headers['x-blast-delivery']), String(last.headers['x-blast-timestamp']), last.body, String(last.headers['x-blast-signature'])));
    } finally {
      ac.abort();
    }
    assert.equal(hooks.senderActive(), false);
    mode = 'ok';
    hooks.deleteWebhook(webhook.id);
  });
});

test('webhooks: the sender keeps its slots busy: a delivery queued while a slow receiver holds one slot goes out at once on another', async () => {
  await withPrivate(async () => {
    mode = 'ok';
    const { webhook: stall } = await hooks.createWebhook({ url: `${hookUrl}&stall=1`, name: 'stall' });
    const { webhook: fast } = await hooks.createWebhook({ url: `${hookUrl}&fast=1`, name: 'fast' });
    const ac = new AbortController();
    hooks.startSender({ signal: ac.signal, log: () => {} });
    try {
      lists.updateList(mainId, { webhookIds: [stall.id] });
      const [slow] = hooks.queueDeliveries(mainId, null, [store.insertAlert({ watchId: mainId, runId: null, kind: 'gone', chainId: 1, address: H, details: {} })]);
      hooks.wakeSender();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(hooks.getDeliveryJson(slow)?.status, 'sending', 'the slow receiver holds a slot');
      lists.updateList(mainId, { webhookIds: [fast.id] });
      const [quick] = hooks.queueDeliveries(mainId, null, [store.insertAlert({ watchId: mainId, runId: null, kind: 'gone', chainId: 1, address: H, details: {} })]);
      const t0 = Date.now();
      hooks.wakeSender();
      while (Date.now() - t0 < 1_200 && hooks.getDeliveryJson(quick)?.status !== 'ok') await new Promise((r) => setTimeout(r, 10));
      assert.equal(hooks.getDeliveryJson(quick)?.status, 'ok', 'sent while the slow one was still waiting for its answer');
      assert.equal(hooks.getDeliveryJson(slow)?.status, 'sending', 'not a pass waiting for its slowest receiver');
      const t1 = Date.now();
      while (Date.now() - t1 < 3_000 && hooks.getDeliveryJson(slow)?.status !== 'ok') await new Promise((r) => setTimeout(r, 20));
      assert.equal(hooks.getDeliveryJson(slow)?.status, 'ok');
    } finally {
      ac.abort();
      lists.updateList(mainId, { webhookIds: [] });
      hooks.deleteWebhook(stall.id);
      hooks.deleteWebhook(fast.id);
    }
  });
});

/* ------------------------------------------------------------------ the scheduler */

test('tick: submits a due watchlist exactly once (one job per watchlist; after the run it is no longer due)', async () => {
  const due = lists.createList({ name: 'Due', query: { features: ['test:other'] } });
  const t1 = run.tick();
  const mine = t1.submitted?.find((s) => s.watchId === due.id);
  assert.ok(mine, 'submitted');
  // While the run is queued (job dedupe) or running (its lease), a second tick submits nothing new for it.
  const t2 = run.tick();
  assert.ok(!t2.submitted?.some((s) => s.watchId === due.id));
  assert.ok((t2.deduped ?? []).every((s) => s.watchId !== due.id || s.jobId === mine.jobId));
  const done = await jobs.waitForJob(mine.jobId, 10_000);
  assert.equal((done.result as { status: string }).status, 'baseline');
  const t3 = run.tick();
  assert.ok(!t3.submitted?.some((s) => s.watchId === due.id) && !t3.deduped?.some((s) => s.watchId === due.id), 'not due any more');
  assert.equal(jobs.listJobs({ type: 'watch:run', limit: 100 }).filter((j) => (j.params as { watchId: number }).watchId === due.id).length, 1);
  // BLAST_WATCH_SCHEDULER=off pauses everything.
  process.env.BLAST_WATCH_SCHEDULER = 'off';
  try {
    assert.deepEqual(run.tick(), { off: true });
  } finally {
    delete process.env.BLAST_WATCH_SCHEDULER;
  }
  // Runs a stopped process left 'running' are marked interrupted.
  d.prepare("INSERT INTO watch_runs(watch_id, status, trigger, started_at) VALUES (?, 'running', 'schedule', ?)").run(due.id, Math.floor(Date.now() / 1000) - store.RUN_LEASE_SEC - 10);
  assert.equal(run.tick().interrupted, 1);
});

test('retention: unread alerts beyond 10,000 per watchlist are marked read (oldest first); the inbox pages them unread first', () => {
  const w = lists.createList({ name: 'Noisy', query: { features: ['test:other'] }, enabled: false });
  const t = Math.floor(Date.now() / 1000);
  const ins = d.prepare("INSERT INTO watch_alerts(watch_id, run_id, kind, chain_id, address, details, created_at) VALUES (?, NULL, 'gone', 1, ?, '{}', ?)");
  d.exec('BEGIN');
  for (let i = 0; i < store.RETENTION.unreadPerList + 5; i++) ins.run(w.id, H, t);
  d.exec('COMMIT');
  const ids = (d.prepare('SELECT id FROM watch_alerts WHERE watch_id = ? ORDER BY id').all(w.id) as { id: number }[]).map((r) => r.id);
  assert.equal(store.prune(t).autoRead, 5);
  const read = d.prepare('SELECT id, details FROM watch_alerts WHERE watch_id = ? AND read_at IS NOT NULL ORDER BY id').all(w.id) as { id: number; details: string }[];
  assert.deepEqual(
    read.map((r) => r.id),
    ids.slice(0, 5),
    'the oldest ones',
  );
  assert.equal(JSON.parse(read[0].details).autoRead, 1);
  assert.equal(store.prune(t).autoRead, 0, 'nothing more to do');
  const page = store.listAlerts({ watchId: w.id }, { limit: 3, offset: store.RETENTION.unreadPerList - 1 });
  assert.deepEqual(
    page.alerts.map((a) => [a.id, a.read_at !== null]),
    [
      [ids[5], false],
      [ids[4], true],
      [ids[3], true],
    ],
    'the page crosses from the last unread to the newest read',
  );
  assert.deepEqual([page.total, page.capped], [store.RETENTION.unreadPerList + 5, false]);
  assert.equal(store.deleteList(w.id), true);
});

test('tick: submits discovery for chains where it is on and due, once per interval', () => {
  store.saveDiscoverySettings({ chains: { ...store.getDiscoverySettings().chains, 1: { ...store.getDiscoverySettings().chains['1'], enabled: true, everyMin: 60 } } });
  try {
    const t = run.tick();
    assert.deepEqual(
      t.discovery?.map((x) => x.chainId),
      [1],
    );
    jobs.cancelJob(t.discovery![0].jobId); // queued behind nothing, but never let it reach the (mocked-off) network
    store.updateDiscoveryState(1, { lastRunAt: Math.floor(Date.now() / 1000) });
    assert.deepEqual(run.tick().discovery, [], 'ran less than everyMin ago');
  } finally {
    store.saveDiscoverySettings({ chains: { ...store.getDiscoverySettings().chains, 1: { ...store.getDiscoverySettings().chains['1'], enabled: false } } });
  }
});

/* ------------------------------------------------------------------ discovery */

const FACTORY = addr('9');
const NEWV = addr('7');
const NEWV2 = addr('6');
const CHILD = addr('5');
const HEAD = 21_000_000;
const PROXY = (impl: string) => `0x363d3d373d3d3d363d73${impl.slice(2)}5af43d82803e903d91602b57fd5bf3`;
let blockscoutItems: { address: string; name: string; verifiedAt: string }[] = [];
let nextPage: Record<string, unknown> | null = null;
let factoryChildren: { address: string; block: number }[] = [];
const calls: string[] = [];

function mockNetwork() {
  pool.blockNumber = async () => HEAD;
  pool.batch = async (reqs) =>
    reqs.map((r) => {
      if (r.method === 'eth_getCode') return { result: String(r.params[0]) === CHILD ? PROXY(A) : '0x6080604052' };
      return { error: { code: -1, message: 'not mocked' } };
    });
  globalThis.fetch = (async (u: string | URL) => {
    const url = new URL(String(u));
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname.endsWith('/api/v2/smart-contracts')) {
      calls.push('blockscout');
      return json({
        items: blockscoutItems.map((x) => ({ address: { hash: x.address, name: x.name }, compiler_version: 'v0.3.10', language: 'vyper', coin_balance: '0', verified_at: x.verifiedAt })),
        next_page_params: nextPage,
      });
    }
    if (url.host === 'api.etherscan.io') {
      const action = url.searchParams.get('action');
      calls.push(`etherscan:${action}`);
      if (action === 'txlistinternal')
        return json({
          status: '1',
          message: 'OK',
          result: factoryChildren.map((c) => ({
            blockNumber: String(c.block),
            timeStamp: '0',
            hash: '0x0',
            from: url.searchParams.get('address') ?? FACTORY,
            to: '',
            contractAddress: c.address,
            type: 'create',
            isError: '0',
          })),
        });
      if (action === 'getsourcecode') return json({ status: '1', message: 'OK', result: [{ SourceCode: '', ContractName: '', CompilerVersion: '', Proxy: '0', Implementation: '' }] });
    }
    throw new Error(`fetch ${url.host}${url.pathname}: not mocked`);
  }) as typeof fetch;
}

test('discovery: newest verified + new factory children, fetched within the budget, then the chain’s watchlists run (a new clone of watched code is a new-match)', async () => {
  // Only one watchlist on chain 1 runs, valued off (no RPC): the clone of A that discovery indexes is new to it.
  for (const w of store.allLists()) lists.updateList(w.id, { enabled: false });
  const watched = lists.createList({ name: 'A clones', query: { sameCodeAs: A, value: false } });
  assert.equal((await run.runWatch(watched.id, { trigger: 'manual' })).status, 'baseline');
  d.prepare('INSERT OR REPLACE INTO factory_scans(chain_id, address, scanned_at, to_block, children) VALUES (1, ?, ?, ?, 1)').run(FACTORY, NOW - 86400, HEAD - 5000);
  blockscoutItems = [
    { address: NEWV, name: 'NewVault', verifiedAt: '2026-11-26T01:00:00.000000Z' },
    { address: A, name: 'PoolA', verifiedAt: '2026-11-20T01:00:00.000000Z' },
  ];
  factoryChildren = [{ address: CHILD, block: HEAD - 100 }];
  mockNetwork();
  try {
    const before = disc.etherscanCalls(1);
    const r = await disc.runDiscovery({ chainId: 1, language: 'vyper', maxPages: 1, maxFactories: 5, maxFetch: 10, maxEtherscanCalls: 50, runWatches: true }, { inline: true });
    assert.deepEqual([r.newVerified, r.newChildren, r.newAddresses, r.factoriesScanned, r.fetched], [1, 1, 2, 1, 2]);
    assert.equal(r.etherscanCalls, 2, 'one txlistinternal for the factory, one getsourcecode for the new vault; the clone is free');
    assert.equal(disc.etherscanCalls(1) - before, 2);
    assert.deepEqual(
      calls.filter((c) => c.startsWith('etherscan')).sort(),
      ['etherscan:getsourcecode', 'etherscan:txlistinternal'],
    );
    assert.equal(r.stoppedBy, null);
    assert.deepEqual(r.runs, [{ watchId: watched.id, status: 'ok' }], 'only enabled watchlists on the chain run');
    const child = d.prepare('SELECT status, implementation FROM contracts WHERE chain_id = 1 AND address = ?').get(CHILD) as { status: string; implementation: string };
    assert.deepEqual([child.status, child.implementation], ['clone', A]);
    // The discovery alert lists what is new.
    const da = store.listAlerts({ kind: 'discovery' }, { limit: 5, offset: 0 }).alerts.map(store.alertJson)[0];
    assert.equal(da.id, r.alertId);
    assert.deepEqual(
      (da.details.items as { address: string; via: string }[]).map((x) => [x.address, x.via]).sort(),
      [
        [CHILD, 'factory'],
        [NEWV, 'blockscout'],
      ].sort(),
    );
    // ...and the watchlist saw the new clone of A.
    assert.deepEqual(
      alertsOf(watched.id).map((a) => [a.kind, a.address]),
      [['new-match', CHILD]],
    );
    // Its own cursor; the full-ingest cursor is never touched.
    const cursors = Object.fromEntries((d.prepare('SELECT name, value FROM cursors').all() as { name: string; value: string }[]).map((c) => [c.name, c.value]));
    assert.ok(cursors['blockscout-newest:1:vyper']);
    assert.equal(cursors['blockscout:1:vyper'], undefined);
    assert.equal(store.discoveryState()['1'].lastResult?.newAddresses, 2);
  } finally {
    pool.batch = unmocked('rpc batch');
    pool.blockNumber = unmocked('rpc blockNumber');
    globalThis.fetch = (async () => {
      throw new Error('fetch: not mocked');
    }) as typeof fetch;
  }
});

test('discovery: the Etherscan budget is a hard stop (what is left stays queued for the next run)', async () => {
  blockscoutItems = [{ address: NEWV2, name: 'NewerVault', verifiedAt: '2026-11-26T02:00:00.000000Z' }];
  factoryChildren = [];
  mockNetwork();
  try {
    const r = await disc.runDiscovery({ chainId: 1, maxPages: 1, maxFactories: 5, maxFetch: 10, maxEtherscanCalls: 1, runWatches: false }, { inline: true });
    assert.deepEqual([r.newVerified, r.factoriesScanned, r.fetched, r.etherscanCalls, r.stoppedBy], [1, 1, 0, 1, 'budget']);
    assert.equal((d.prepare('SELECT status FROM contracts WHERE address = ?').get(NEWV2) as { status: string }).status, 'queued');
    assert.deepEqual(r.runs, []);
  } finally {
    pool.batch = unmocked('rpc batch');
    pool.blockNumber = unmocked('rpc blockNumber');
    globalThis.fetch = (async () => {
      throw new Error('fetch: not mocked');
    }) as typeof fetch;
  }
  // Job params: chain names and numeric strings are normalized, the rest is a 400.
  assert.throws(() => jobs.submitJob('watch:discover', { chainId: 'nowhere' }), /Unknown chain/);
  assert.throws(() => jobs.submitJob('watch:discover', { chainId: 1, maxPages: 0 }), /maxPages must be/);
  assert.throws(() => jobs.submitJob('watch:discover', { chainId: 1, language: 'cairo' }), /language must be/);
  assert.throws(() => jobs.submitJob('watch:discover', { chainId: 1, budget: 9 }), /unknown param/);
  assert.throws(() => jobs.submitJob('watch:discover', {}), /chainId is required/);
});

test('discovery: a first walk with maxPages 1 catches up after 25 known addresses in a row, instead of walking the history one page per run', async () => {
  d.prepare("DELETE FROM cursors WHERE name = 'blockscout-newest:1:vyper'").run();
  const known = Array.from({ length: 30 }, (_, i) => `0x${(i + 16).toString(16).padStart(2, '0').repeat(20)}`);
  for (const a of known) seed(a, `Known${a.slice(2, 6)}`, 'test:known');
  const NEW3 = addr('4');
  blockscoutItems = [NEW3, ...known].map((address, i) => ({ address, name: `V${i}`, verifiedAt: `2026-11-26T03:${String(59 - i).padStart(2, '0')}:00.000000Z` }));
  nextPage = { smart_contract_id: 8629131 }; // more history below: the old walk saved a resume cursor here and never set a mark
  factoryChildren = [];
  mockNetwork();
  try {
    const r = await disc.runDiscovery({ chainId: 1, language: 'vyper', maxPages: 1, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
    assert.deepEqual(r.newest, [{ language: 'vyper', via: 'blockscout', pages: 1, added: 1, caughtUp: true }]);
    assert.equal(disc.stopAfterKnown(1), 25);
    const cursor = JSON.parse((d.prepare("SELECT value FROM cursors WHERE name = 'blockscout-newest:1:vyper'").get() as { value: string }).value);
    assert.deepEqual([cursor.mark, cursor.resume], ['2026-11-26T03:59:00.000000Z', undefined], 'the mark is set: the next run only walks what is newer');
    assert.deepEqual([r.newVerified, r.alertId !== null], [1, true]);
    // Right after (the same second, nothing new listed): nothing is reported again.
    const again = await disc.runDiscovery({ chainId: 1, language: 'vyper', maxPages: 1, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
    assert.deepEqual([again.newest[0].added, again.newVerified, again.newAddresses, again.alertId], [0, 0, 0, null], 'the previous run’s addresses are not listed again');
  } finally {
    nextPage = null;
    pool.batch = unmocked('rpc batch');
    pool.blockNumber = unmocked('rpc blockNumber');
    globalThis.fetch = (async () => {
      throw new Error('fetch: not mocked');
    }) as typeof fetch;
  }
});

test('discovery: factories never scanned come first (scanned from the start), then watched ones, then the least recently scanned; a cut first scan goes last', async () => {
  const NEWF = addr('8');
  const CUTF = addr('3');
  seed(NEWF, 'NewFactory', 'test:factories');
  seed(CUTF, 'HugeFactory', 'test:factories');
  d.prepare('UPDATE contracts SET is_factory = 1 WHERE address IN (?, ?)').run(NEWF, CUTF);
  const picked = disc.pickFactories(1, 10, new Set([CUTF]));
  assert.deepEqual(
    picked.map((f) => [f.address, f.firstScan]),
    [
      [NEWF, true],
      [FACTORY, false],
      [CUTF, true],
    ],
  );
  factoryChildren = [{ address: addr('f'), block: HEAD - 10 }];
  store.updateDiscoveryState(1, { cutFactories: [CUTF] }); // its first scan ran out of budget last time
  mockNetwork();
  try {
    const r = await disc.runDiscovery({ chainId: 1, language: 'vyper', maxPages: 1, maxFactories: 1, maxFetch: 0, runWatches: false }, { inline: true });
    assert.deepEqual([r.factoriesScanned, r.firstScans, r.newChildren], [1, 1, 1]);
    const scan = d.prepare('SELECT children FROM factory_scans WHERE chain_id = 1 AND address = ?').get(NEWF) as { children: number };
    assert.equal(scan.children, 1, 'the new factory now has a finished scan: later runs rescan it from where it stopped');
    assert.ok(!disc.pickFactories(1, 10).some((f) => f.address === NEWF && f.firstScan));
    assert.deepEqual(store.discoveryState()['1'].cutFactories, [CUTF], 'not reached this time: still deferred');
  } finally {
    d.prepare('UPDATE contracts SET is_factory = 0 WHERE address IN (?, ?)').run(NEWF, CUTF);
    pool.batch = unmocked('rpc batch');
    pool.blockNumber = unmocked('rpc blockNumber');
    globalThis.fetch = (async () => {
      throw new Error('fetch: not mocked');
    }) as typeof fetch;
  }
});

test('the server starts the scheduler: its first tick submits a due watchlist exactly once, even while another feature’s scheduled job holds the scheduled lane', async () => {
  const { startServer } = await import('../src/server/server.ts');
  const services = await import('../src/core/services.ts');
  const reg = await import('../src/core/registry.ts');
  for (const w of store.allLists()) lists.updateList(w.id, { enabled: false });
  const due = lists.createList({ name: 'Due at start', query: { sameCodeAs: A, value: false } });
  // Another feature's long scheduled job (a backfill) holds the job runner's one scheduled slot the whole time.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  reg.beginOwner('feature:zzhold');
  try {
    reg.registerJob({ type: 'zz:hold', describe: 'holds the scheduled lane', run: async () => held });
  } finally {
    reg.endOwner();
  }
  const hold = jobs.submitJob('zz:hold', {}, { lane: 'scheduled' });
  const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
  try {
    const t0 = Date.now();
    let runJobs: ReturnType<typeof jobs.listJobs> = [];
    while (Date.now() - t0 < 10_000) {
      runJobs = jobs.listJobs({ type: 'watch:run', limit: 200 }).filter((j) => (j.params as { watchId: number }).watchId === due.id);
      if (runJobs.length && runJobs.every((j) => j.status === 'done')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(runJobs.length, 1);
    assert.equal((jobs.getJob(runJobs[0].id)?.result as { status: string }).status, 'baseline');
    assert.equal(jobs.getJob(hold.id)?.status, 'running', 'the scheduled lane was held all along');
    const info = services.servicesInfo().find((s) => s.id === 'watch:scheduler');
    assert.equal(info?.running, true);
    run.tick(); // a later tick: the watchlist is not due any more
    assert.equal(jobs.listJobs({ type: 'watch:run', limit: 200 }).filter((j) => (j.params as { watchId: number }).watchId === due.id).length, 1);
  } finally {
    release();
    await jobs.waitForJob(hold.id, 5_000);
    reg.removeOwned('feature:zzhold');
    await services.stopServices('test over');
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
