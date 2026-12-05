import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { REPO, bootTest, prepareEnv, seedContract } from './helpers.ts';

// The index counts behind GET /api/chains and /api/stats, counted in a worker thread (so the server's event loop never
// waits for them on a large index): the same answer countIndex() gives on the server's thread, through a read-only
// connection that cannot write, and a worker that fails, times out or is stopped fails only the counts waiting for it.
const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const { db, d } = await bootTest(env);
const { countIndex, countIndexInWorker, stopIndexCountsWorker } = await import('../src/server/index-counts.ts');
after(stopIndexCountsWorker);

const A = (n: number) => `0x${String(n).repeat(40).slice(0, 40)}`;
seedContract(d, { chain: 1, address: A(1), name: 'Pool', language: 'vyper' });
seedContract(d, { chain: 1, address: A(2), name: 'Token', language: 'solidity' });
seedContract(d, { chain: 1, address: A(3), name: '', verified: 0, status: 'clone', implementation: A(1), proxyKind: 'eip1167' });
seedContract(d, { chain: 8453, address: A(4), name: 'OnBase', verified: 0, status: 'error' });
seedContract(d, { chain: 8453, address: A(5), name: 'Waiting', verified: 0, status: 'unverified' });
d.prepare("UPDATE contracts SET source_check = 'sourcify-pending' WHERE chain_id = 8453 AND address = ?").run(A(5));
d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at) VALUES (1, ?, 'queued', 0)").run(A(6));
d.prepare('UPDATE contracts SET fetched_at = 1700000000 WHERE chain_id = 1 AND address = ?').run(A(1));
d.prepare('INSERT INTO factory_scans(chain_id, address, scanned_at, to_block, children) VALUES (1, ?, 0, 10, 3)').run(A(7));
d.prepare('INSERT INTO replays(id, ran_at, report) VALUES (?, ?, ?)').run('r1', 1700000001, JSON.stringify({ title: 'A replay' }));

test('countIndexInWorker: the same counts countIndex() gives on this thread', async () => {
  const here = countIndex();
  assert.equal(here.status.get(1)?.byStatus.clone, 1, 'the seed is counted');
  assert.equal(here.pendingSourcify.get(8453), 1);
  const { value, ms } = await countIndexInWorker(env.dbFile);
  assert.deepEqual(value, here);
  assert.ok(ms >= 0 && ms < 30_000, `the count's own time (${ms} ms)`);
});

test('countIndexInWorker: a later count sees what was written since, through the same worker', async () => {
  // Count the workers started meanwhile: the module's Worker is the builtin's live export, so a subclass put there is
  // what it constructs.
  const wt = createRequire(import.meta.url)('node:worker_threads') as { Worker: typeof Worker };
  const Real = wt.Worker;
  let started = 0;
  wt.Worker = class extends Real {
    constructor(...a: ConstructorParameters<typeof Worker>) {
      super(...a);
      started++;
    }
  };
  syncBuiltinESMExports();
  try {
    const before = (await countIndexInWorker(env.dbFile)).value;
    d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at) VALUES (1, ?, 'queued', 0)").run(A(8));
    const { value } = await countIndexInWorker(env.dbFile);
    assert.equal(value.queued.get(1), (before.queued.get(1) ?? 0) + 1);
    assert.deepEqual(value, countIndex());
    assert.ok(started <= 1, `two counts, one worker at most (${started} started): the worker stays for the next count`);
  } finally {
    wt.Worker = Real;
    syncBuiltinESMExports();
    d.prepare('DELETE FROM contracts WHERE chain_id = 1 AND address = ?').run(A(8));
  }
});

test('countIndexInWorker: stopping, a missing file and a timeout fail only the counts waiting; the next count works', async () => {
  const stopped = countIndexInWorker(env.dbFile);
  stopIndexCountsWorker();
  await assert.rejects(stopped, /index counts worker stopped/);

  await assert.rejects(countIndexInWorker(path.join(env.dir, 'missing', 'none.sqlite')), /unable to open|no such|SQLITE_CANTOPEN|exited/i);

  await assert.rejects(countIndexInWorker(env.dbFile, { timeoutMs: 1 }), /no answer within/);
  assert.deepEqual((await countIndexInWorker(env.dbFile)).value, countIndex(), 'a fresh worker after each failure');
});

test('useReadOnlyDb: a worker reading the index through it cannot write, and a thread with a database open refuses it', async () => {
  assert.throws(() => db.useReadOnlyDb(env.dbFile), /a database is already open in this thread/);
  const dbUrl = pathToFileURL(path.join(REPO, 'src', 'db', 'db.ts')).href;
  const code = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(${JSON.stringify(dbUrl)}).then((m) => {
      m.useReadOnlyDb(workerData.file);
      const n = m.stmt('SELECT COUNT(*) n FROM contracts').get().n;
      let error = null;
      try { m.stmt("INSERT INTO contracts(chain_id, address, status, discovered_at) VALUES (1, '0xdead', 'queued', 0)").run(); } catch (e) { error = String(e.message); }
      parentPort.postMessage({ n, error });
    }, (e) => parentPort.postMessage({ n: -1, error: 'load: ' + e.message }));
  `;
  const w = new Worker(code, { eval: true, workerData: { file: env.dbFile } });
  try {
    const got = await new Promise<{ n: number; error: string | null }>((resolve, reject) => {
      w.once('message', resolve);
      w.once('error', reject);
    });
    assert.equal(got.n, (d.prepare('SELECT COUNT(*) n FROM contracts').get() as { n: number }).n);
    assert.match(got.error ?? '', /readonly|read-only/i);
  } finally {
    await w.terminate();
  }
});
