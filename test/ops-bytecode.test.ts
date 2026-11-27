/**
 * ops and bytecode together: the bytecode backlog reaches the doctor and the dataset export. A bytecode:backfill run
 * that leaves contracts unanalyzed says so in its job result (remaining, remainingNote: the background-work convention
 * of docs/features/ops.md), so the doctor warns and an export's manifest and README record it, until a run catches up.
 * And the feature's health check (bytecode:disassembler) is a line of the doctor's report.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO, bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'ops,bytecode', featuresDir });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const doctor = await import('../src/features/ops/doctor.ts');
const ex = await import('../src/features/ops/export.ts');
const jobs = await import('../src/core/jobs.ts');
const { rpc } = await import('../src/sources/rpc.ts');

// Three indexed contracts, none analyzed yet (an index from before the bytecode feature).
const CODE = '0x6080604052348015600f57600080fd5b50600436106028576000357c0100000000000000000000000000000000000000000000000000000000900480';
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
for (const n of [1, 2, 3]) seedContract(d, { chain: 1, address: addr(n), name: `C${n}`, sources: `S${n}`, code: `h${n}` });

// No network: the doctor's own RPC, Blockscout and DefiLlama checks just fail; the backfill's eth_getCode is answered.
const { chainIds } = await import('../src/chains.ts');
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => new Response('offline (test)', { status: 503 })) as typeof fetch;
const saved = chainIds().map((c) => ({ pool: rpc(c), batch: rpc(c).batch, call: rpc(c).call, blockNumber: rpc(c).blockNumber }));
for (const c of chainIds()) {
  rpc(c).batch = async (reqs) => reqs.map((r) => (c === 1 && r.method === 'eth_getCode' ? { result: CODE } : { error: { code: -1, message: 'offline (test)' } }));
  rpc(c).call = async () => {
    throw new Error('offline (test)');
  };
}
rpc(1).blockNumber = async () => 4242;
after(() => {
  globalThis.fetch = realFetch;
  for (const s of saved) Object.assign(s.pool, { batch: s.batch, call: s.call, blockNumber: s.blockNumber });
});

const byId = (r: Awaited<ReturnType<typeof doctor.runDoctor>>) => Object.fromEntries(r.checks.map((c) => [c.id, c]));
const NOTE = 'indexed contracts not checked yet: their code:* features are not written yet';

test('both features load', () => {
  assert.deepEqual(
    loaded.filter((f) => f.ok).map((f) => f.name),
    ['bytecode', 'ops'],
  );
});

test('the doctor has the bytecode feature\'s line (registerHealthCheck bytecode:disassembler), with the local checks: what evmToolCheck says, no local path', async () => {
  const native = await import('../src/features/bytecode/evm-native.ts');
  const r = await doctor.runDoctor({ timeoutMs: 10_000 });
  const ids = r.checks.map((c) => c.id);
  assert.equal(ids.indexOf('bytecode:disassembler'), ids.indexOf('features') + 1);
  const line = byId(r)['bytecode:disassembler'];
  assert.equal(line.label, 'Disassembler');
  // ok where vendor/evm/bin/evm is built (CI builds it), skip where nothing is built or set, warn for a bad build
  assert.deepEqual({ status: line.status, detail: line.detail, data: line.data }, native.evmToolCheck());
  assert.ok(!JSON.stringify(line).includes(REPO), 'no local path');
});

test('before any backfill run finished (an upgraded index at server start), the doctor warns from the live count the feature keeps', async () => {
  const backfill = await import('../src/features/bytecode/backfill.ts');
  assert.equal(backfill.publishBacklog(), 3, 'what the catch-up service counts at start');
  const bg = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
  assert.equal(bg.status, 'warn', bg.detail);
  assert.match(bg.detail, new RegExp(`^bytecode:pending: 3 left \\(counted \\d+ s ago, before any run finished\\): ${NOTE.replace(/[*()]/g, '\\$&')}`));
  const states = (await import('../src/features/ops/background.ts')).scheduleStates();
  assert.deepEqual(
    states.filter((x) => x.schedule === 'bytecode:pending').map((x) => [x.remaining, x.remainingFrom]),
    [[3, 'live']],
  );
});

test('a backfill run that leaves a backlog makes the doctor warn and an export record it; caught up, both are quiet', async () => {
  const first = await jobs.waitForJob(jobs.startJob('bytecode:backfill', { limit: 1 }), 20_000);
  assert.equal(first.status, 'done', first.error ?? '');
  assert.deepEqual([(first.result as { remaining?: number }).remaining, (first.result as { remainingNote?: string }).remainingNote], [2, NOTE]);

  const bg = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
  assert.equal(bg.status, 'warn', bg.detail);
  assert.match(bg.detail, new RegExp(`^bytecode:pending: 2 left after its last run \\(\\d+ s ago\\): ${NOTE.replace(/[*()]/g, '\\$&')}; it runs every 10 min in the server`));

  const r = await ex.runExport({ format: 'jsonl', tables: ['contracts', 'features'] }, { log: () => undefined });
  const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
  assert.deepEqual(
    (m.background as { schedule: string; job: string; remaining: number; note: string }[]).map((w) => [w.schedule, w.job, w.remaining, w.note]),
    [['bytecode:pending', 'bytecode:backfill', 2, NOTE]],
  );
  const readme = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8');
  assert.match(readme, /Background work was not finished when this export was taken/);
  assert.ok(readme.includes(`- \`bytecode:pending\`: 2 left to do (${NOTE})`), readme);

  const rest = await jobs.waitForJob(jobs.startJob('bytecode:backfill', {}), 20_000);
  assert.equal(rest.status, 'done', rest.error ?? '');
  assert.equal((rest.result as { remaining?: number }).remaining, 0);
  const after2 = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
  assert.equal(after2.status, 'ok', after2.detail);
  assert.match(after2.detail, /bytecode:pending ran \d+ s ago/);
  const r2 = await ex.runExport({ format: 'jsonl', tables: ['contracts', 'features'] }, { log: () => undefined });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r2.dir, 'manifest.json'), 'utf8')).background, []);
});

test("the doctor's count is the feature's own 'not checked yet' count (pending), not its 'not analyzed' one (unanalyzed): clones of analyzed code are the one, not the other", async () => {
  const store = await import('../src/features/bytecode/store.ts');
  const report = await import('../src/features/bytecode/report.ts');
  // Two clones running the code the runs above analyzed, and a contract whose code nobody fetched: none checked yet.
  const analyzed = store.codeHashOf(Buffer.from(CODE.slice(2), 'hex'))!;
  assert.ok(store.getCode(analyzed), 'the code the runs above fetched is analyzed');
  for (const n of [4, 5]) seedContract(d, { chain: 1, address: addr(n), name: '', verified: 0, status: 'clone', code: analyzed });
  seedContract(d, { chain: 1, address: addr(6), name: 'C6', sources: 'S6', code: 'h6' });
  assert.deepEqual([report.analysisCoverage().pending, report.analysisCoverage().unanalyzed], [3, 1], 'three to check, one code to analyze');

  const run = await jobs.waitForJob(jobs.startJob('bytecode:backfill', { limit: 1 }), 20_000); // checks the first clone
  assert.equal(run.status, 'done', run.error ?? '');
  const cov = report.analysisCoverage();
  assert.deepEqual([cov.pending, cov.unanalyzed, cov.complete], [2, 1, false], 'the other clone is still to check, though its code is analyzed');
  assert.deepEqual([(run.result as { remaining?: number }).remaining, (run.result as { remainingNote?: string }).remainingNote], [cov.pending, NOTE]);
  const bg = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
  assert.match(bg.detail, new RegExp(`^bytecode:pending: 2 left after its last run \\(\\d+ s ago\\): indexed contracts not checked yet: their code:\\* features are not written yet;`));
  assert.doesNotMatch(bg.detail, /not analyzed/, 'the words of the other count');
});
