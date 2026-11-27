/**
 * watch: value alerts when valuations are incomplete. A bounded test adapter (like the valuation feature's holdings
 * adapter) skips addresses with the core's ctx.skip(), so rows come back with incomplete values; the diff must treat
 * those as lower bounds, per row: a drop on a completely valued row still alerts, an adapter catching up at the same
 * block never raises a value-up, and a drop to an incomplete value is held. Also: which rows are complete
 * (settledness), pinning a run to the head when 'latest' would reuse stale values, and baselines from partial lists.
 * Values are cached valuations (no RPC); every network client fails fast.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';
import type { CandidateRow } from '../src/core/registry.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'watch', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const run = await import('../src/features/watch/run.ts');
const lists = await import('../src/features/watch/lists.ts');
const store = await import('../src/features/watch/store.ts');
const values = await import('../src/features/watch/values.ts');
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
const B1 = 20_000_000;
const B2 = 20_000_100;
const addr = (c: string) => `0x${c.repeat(40)}`;
const P = addr('a'); // a drained pool: the core values it completely
const Q = addr('b'); // holds only a long-tail token the bounded adapter finds (when it gets to it)

function seed(address: string, name: string, feature: string) {
  seedContract(d, { chain: 1, address, name, sources: `S-${name}`, code: `H-${name}` });
  d.prepare('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, ?)').run(address, feature);
}
function value(address: string, usd: number, block: number, ts = NOW - 60) {
  d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, 0, ?, ?, ?)').run(
    address,
    block,
    usd,
    '[]',
    NOW,
    ts,
  );
  d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, ?)').run(`blockts:1:${block}`, JSON.stringify(ts), NOW);
}

/**
 * The bounded adapter: answers what `reach` allows (Q's MOONEY when it gets to Q, an address's `held` assets), skips
 * the rest. Addresses in `late` are answered only from its second call at a block on (what a settle pass catches).
 */
const reach = new Set<string>();
const late = new Set<string>();
const held = new Map<string, number>();
const callsAt = new Map<number, number>();
const asked: string[][] = [];
reg.beginOwner('feature:zzbounded');
try {
  reg.registerValuationAdapter({
    id: 'zz-bounded',
    value: async (_chainId, addresses, block, ctx) => {
      asked.push([...addresses]);
      const n = (callsAt.get(block) ?? 0) + 1;
      callsAt.set(block, n);
      const out = new Map<string, { symbol: string; amount: number; usd: number; token: string }[]>();
      const later: string[] = [];
      for (const a of addresses) {
        if (!reach.has(a) || (late.has(a) && n < 2)) later.push(a);
        else if (a === Q) out.set(a, [{ symbol: 'MOONEY', amount: 1e6, usd: 13_876, token: addr('9') }]);
        else if (held.get(a)) out.set(a, [{ symbol: 'LONGTAIL', amount: 1, usd: held.get(a)!, token: addr('8') }]);
      }
      ctx.skip?.(later);
      return out;
    },
  });
} finally {
  reg.endOwner();
}
after(() => reg.removeOwned('feature:zzbounded'));

const alertsOf = (id: number) => store.listAlerts({ watchId: id }, { limit: 200, offset: 0 }).alerts.map(store.alertJson);

test('values are judged per row: a drain on a completely valued row alerts while another row is incomplete; an adapter catching up never raises value-up', async () => {
  seed(P, 'CRV/ETH pool', 'test:values');
  seed(Q, 'Vault', 'test:values');
  value(P, 11_991_848, B1);
  value(Q, 0, B1);
  reach.clear();
  reach.add(P);
  const w = lists.createList({ name: 'Values', query: { features: ['test:values'] }, interval: '6h' });
  const r1 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.equal(r1.status, 'baseline');
  assert.deepEqual([r1.summary?.unsettled, r1.summary?.valuesIncomplete], [1, true], 'the adapter did not get to Q');
  assert.ok(['stored', 'core'].includes(String(r1.summary?.settledVia)), 'from what was stored, or from the core list when it has one');

  // The same block again: the adapter now gets to Q, whose value goes from $0 to $13,876 without anything moving.
  reach.add(Q);
  const r2 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r2.summary?.up, r2.summary?.unsettled, r2.summary?.sameBlock, r2.summary?.settledVia], [0, 0, 1, 'complete']);
  assert.deepEqual(alertsOf(w.id), [], 'no false value-up');

  // A new block: the pool is drained (complete value), and the adapter does not get to Q this time.
  value(P, 599_592, B2, NOW - 30);
  value(Q, 0, B2, NOW - 30);
  reach.delete(Q);
  const r3 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r3.summary?.down, r3.summary?.heldDown, r3.summary?.unsettled], [1, 1, 1]);
  const down = alertsOf(w.id).filter((a) => a.kind === 'value-down');
  assert.deepEqual(
    down.map((a) => [a.address, a.details.referenceUsd, a.details.usd, a.details.block]),
    [[P, 11_991_848, 599_592, B2]],
    "the drained pool's drop is not held back because another row's value is incomplete",
  );
  // Q's $0 is only "the adapter did not get to it": held, its reference ($13,876) stays.
  const q3 = store.unpackRows(store.getWatchRow(w.id, true)!.baseline)!.find((x) => x[1] === Q)!;
  assert.deepEqual([q3[2], q3[3]], [0, 13_876]);

  // The adapter gets to Q at that block: its real value never moved, so no alert either way.
  reach.add(Q);
  const r4 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r4.summary?.up, r4.summary?.down, r4.summary?.unsettled], [0, 0, 0]);
  assert.equal(alertsOf(w.id).length, 1);
  lists.updateList(w.id, { enabled: false });
});

test('settledness: complete when the core says so; per row from the core list when given; else from what was stored at the block', () => {
  const X = [addr('1'), addr('2'), addr('3')];
  const base = { query: { features: ['x'] }, chains: [1], blocks: { 1: B1 }, results: X.map((address) => ({ chainId: 1, address })) };
  const fake = (extra: Record<string, unknown>) => ({ ...base, ...extra }) as unknown as Parameters<typeof values.settledness>[0];
  assert.equal(values.settledness(fake({ settled: true })).via, 'complete');
  assert.equal(values.settledness(fake({ settled: false, query: { features: ['x'], value: false } })).unsettled, 0, 'nothing valued: nothing incomplete');
  const listed = values.settledness(fake({ settled: false, unsettled: { 1: [X[1].toUpperCase().replace('0X', '0x')] } }));
  assert.deepEqual([listed.via, listed.unsettled, listed.settled(1, X[1]), listed.settled(1, X[0])], ['core', 1, false, true]);
  // Stored: X1 has a core valuation and the adapter's answer; X2 has no adapter answer; X3 has no core valuation.
  value(X[0], 5, B1);
  value(X[1], 5, B1);
  d.prepare("INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (1, ?, ?, 'zz-bounded', '[]', ?)").run(X[0], B1, NOW);
  d.prepare("INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (1, ?, ?, 'zz-bounded', '[]', ?)").run(X[2], B1, NOW);
  const stored = values.settledness(fake({ settled: false }));
  assert.deepEqual([stored.via, stored.unsettled, ...X.map((a) => stored.settled(1, a))], ['stored', 2, true, false, false]);
  assert.deepEqual([stored.parts, stored.full, ...X.map((a) => stored.mask(1, a))], [['core', 'zz-bounded'], 0b11, 0b11, 0b01, 0b10], 'which parts answered, row by row');
  // The core's list and what was stored disagree (a query filled X1 meanwhile): its parts are unknown.
  const race = values.settledness(fake({ settled: false, unsettled: { 1: [X[0]] } }));
  assert.deepEqual([race.mask(1, X[0]), race.mask(1, X[1]), race.unsettled], [-1, 0b11, 1]);
  // Without own-supply valuation the core caches nothing to tell by: in an unsettled result (an eth_getBalance the RPC
  // dropped, say) the core part of every row is unknown, so a drop to a $0 that was never read is not measured.
  const noOwn = values.settledness(fake({ settled: false, query: { features: ['x'], tokenSelf: false } }));
  assert.deepEqual(X.map((a) => noOwn.settled(1, a)), [false, false, false], 'without own-supply valuation an unsettled result says nothing about the core part');
  assert.deepEqual(X.map((a) => noOwn.mask(1, a)), [0b10, 0b00, 0b10], 'the adapter parts still count; the core bit is off on every row');
  // ...unless the core marks the rows it could not value (results[i].valueIncomplete): then the others have it.
  const marked = values.settledness(
    fake({ settled: false, query: { features: ['x'], tokenSelf: false }, results: X.map((address, i) => ({ chainId: 1, address, valueIncomplete: i === 1 ? 'read' : undefined })) }),
  );
  assert.deepEqual(X.map((a) => marked.mask(1, a)), [0b11, 0b00, 0b11], 'the core marks X2 only');
  // With own supply valued, the core's mark wins over a valuation stored at that block meanwhile.
  const markedOwn = values.settledness(fake({ settled: false, results: X.map((address, i) => ({ chainId: 1, address, valueIncomplete: i === 0 ? 'price' : undefined })) }));
  assert.deepEqual(X.map((a) => markedOwn.mask(1, a)), [0b10, 0b01, 0b11]);
  // A stale cached valuation (older value rules) is not a complete value at that block.
  d.prepare('UPDATE valuations SET rules = 1 WHERE address = ? AND block = ?').run(X[0], B1);
  assert.equal(values.settledness(fake({ settled: false })).settled(1, X[0]), false);
});

test('pinnedBlocks: a chain whose previous block is older than the interval is pinned to its head; recent or first runs stay at latest', async () => {
  const HEAD = 21_000_000;
  const logged: string[] = [];
  value(addr('4'), 1, B1 - 50, NOW - 7200);
  pool.blockNumber = async () => HEAD;
  try {
    assert.deepEqual(await values.pinnedBlocks([1], { 1: B1 - 50 }, 3600), { 1: HEAD - 2 }, 'two hours old, one-hour interval: fresh values');
    assert.deepEqual(await values.pinnedBlocks([1], { 1: B1 - 50 }, 6 * 3600), {}, 'within a six-hour interval: reuse');
    assert.deepEqual(await values.pinnedBlocks([1], {}, 3600), {}, 'a first run: latest');
    assert.deepEqual(await values.pinnedBlocks([1], { 1: HEAD - 2 }, 1), {}, 'already at the head');
  } finally {
    pool.blockNumber = unmocked('rpc blockNumber');
  }
  assert.deepEqual(await values.pinnedBlocks([1], { 1: B1 - 50 }, 3600, (m) => logged.push(m)), {}, 'no head: latest');
  assert.match(logged[0], /could not read the head block/);
});

test('a scheduled run pins the chain to its head when the previous values are older than the interval (the run values fresh)', async () => {
  const S = addr('5');
  seed(S, 'Stale', 'test:stale');
  value(S, 1_000, B1 - 10, NOW - 7200);
  const w = lists.createList({ name: 'Stale', query: { features: ['test:stale'] }, interval: '1h' });
  reach.add(S);
  const first = await run.runWatch(w.id, { trigger: 'manual' });
  assert.equal(first.status, 'baseline');
  const r0 = store.listRuns(w.id, { limit: 1 }).map(store.runJson)[0];
  assert.equal(r0.blocks['1'], B1 - 10);
  const HEAD = B1 + 5_000;
  value(S, 3_000, HEAD - 2, NOW - 20); // what the core finds (cached here, so no RPC) at the pinned block
  pool.blockNumber = async () => HEAD;
  try {
    const r = await run.runWatch(w.id, { trigger: 'schedule' });
    assert.equal(r.status, 'ok');
    assert.equal(store.listRuns(w.id, { limit: 1 }).map(store.runJson)[0].blocks['1'], HEAD - 2, 'valued at the head, not at the two-hour-old block');
    assert.equal(alertsOf(w.id).find((a) => a.kind === 'value-up')?.details.usd, 3_000);
  } finally {
    pool.blockNumber = unmocked('rpc blockNumber');
  }
  lists.updateList(w.id, { enabled: false });
});

test('a partial baseline raises no false new matches: rows the partial scan missed are taken in, rows indexed since are new', async () => {
  const rows = [addr('6'), addr('7'), addr('8')];
  for (const [i, a] of rows.entries()) {
    seed(a, `Partial${i}`, 'test:partial');
    value(a, 100 + i, B1);
    reach.add(a);
  }
  let partialNow = true;
  reg.beginOwner('feature:zzpartial');
  try {
    reg.registerCondition({
      key: 'zzPartial',
      label: 'partial test condition',
      active: (q) => q.zzPartial === true,
      seed: (_q, ctx) => {
        const all = d.prepare(`SELECT ${reg.CANDIDATE_COLUMNS} FROM contracts WHERE chain_id = 1 AND address IN (SELECT address FROM features WHERE feature = 'test:partial')`).all() as CandidateRow[];
        if (!partialNow) return all;
        ctx.partial('zz: the scan stopped at its budget');
        return all.slice(0, 1);
      },
    });
  } finally {
    reg.endOwner();
  }
  try {
    const w = lists.createList({ name: 'Partial', query: { zzPartial: true } });
    const r1 = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([r1.status, r1.partial, r1.deployments, r1.summary?.baselinePartial], ['baseline', true, 1, true]);
    assert.equal(store.listJson(store.getWatchRow(w.id)!).baselinePartial, true);
    // A complete run: the two rows the partial scan missed were indexed long before, so they are not "new".
    partialNow = false;
    const r2 = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([r2.status, r2.partial, r2.summary?.new, r2.summary?.filled, r2.summary?.prevPartial, r2.summary?.baselinePartial], ['ok', false, 0, 2, true, false]);
    assert.deepEqual(alertsOf(w.id), []);
    // From now on the baseline is complete: a new row is a new match, even after another partial run.
    const N = addr('e');
    seed(N, 'Newcomer', 'test:partial');
    d.prepare('UPDATE contracts SET discovered_at = ? WHERE address = ?').run(Math.floor(Date.now() / 1000), N);
    value(N, 5_000, B1);
    reach.add(N);
    const r3 = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([r3.summary?.new, r3.summary?.filled], [1, 0]);
    assert.deepEqual(
      alertsOf(w.id).map((a) => [a.kind, a.address]),
      [['new-match', N]],
    );
    lists.updateList(w.id, { enabled: false });
  } finally {
    reg.removeOwned('feature:zzpartial');
  }
});

test('after a partial first run, a row indexed after that run is a new match even before a complete run', async () => {
  const [X, Y] = [addr('c'), addr('d')];
  seed(X, 'Old', 'test:partial2');
  value(X, 10, B1);
  reach.add(X);
  reg.beginOwner('feature:zzpartial2');
  try {
    reg.registerCondition({
      key: 'zzPartial2',
      label: 'partial test condition',
      active: (q) => q.zzPartial2 === true,
      seed: (_q, ctx) => {
        ctx.partial('zz: always partial');
        return d.prepare(`SELECT ${reg.CANDIDATE_COLUMNS} FROM contracts WHERE chain_id = 1 AND address IN (SELECT address FROM features WHERE feature = 'test:partial2')`).all() as CandidateRow[];
      },
    });
  } finally {
    reg.endOwner();
  }
  try {
    const w = lists.createList({ name: 'Always partial', query: { zzPartial2: true } });
    assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).status, 'baseline');
    await new Promise((r) => setTimeout(r, 1100)); // discovered_at has one-second resolution
    seed(Y, 'Indexed later', 'test:partial2');
    d.prepare('UPDATE contracts SET discovered_at = ? WHERE address = ?').run(Math.floor(Date.now() / 1000), Y);
    value(Y, 20, B1);
    reach.add(Y);
    const r = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([r.summary?.new, r.summary?.baselinePartial], [1, true]);
    assert.deepEqual(
      alertsOf(w.id).map((a) => a.address),
      [Y],
    );
    lists.updateList(w.id, { enabled: false });
  } finally {
    reg.removeOwned('feature:zzpartial2');
  }
});

/* ------------------------------------------------------------------ settle passes, parts, held drops, setup changes */

const TOKEN = `0x${'ab'.repeat(20)}`;
const two = (s: string) => `0x${s.repeat(20)}`;

test('settle passes: a part that did not answer at first is asked again at the same block, so a drain is alerted in the same run', async () => {
  const S = two('f1');
  seed(S, 'alETH/ETH pool', 'test:settle');
  const [b1, b2] = [20_100_000, 20_100_050];
  value(S, 1_000_000, b1);
  reach.add(S);
  held.set(S, 4_000_000);
  const w = lists.createList({ name: 'Settle', query: { features: ['test:settle'] } });
  const r1 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r1.status, r1.totalUsd, r1.summary?.unsettled, r1.summary?.passes], ['baseline', 5_000_000, 0, 1]);
  // Drained at b2: the core values it ($0), and the adapter gets to it only on its second call at that block.
  value(S, 0, b2, NOW - 30);
  held.delete(S);
  late.add(S);
  try {
    const r2 = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([r2.summary?.passes, r2.summary?.unsettled, r2.summary?.down, r2.summary?.heldDown], [2, 0, 1, 0]);
    const down = alertsOf(w.id).filter((a) => a.kind === 'value-down');
    assert.deepEqual(
      down.map((a) => [a.address, a.details.referenceUsd, a.details.usd, a.details.incomplete]),
      [[S, 5_000_000, 0, undefined]],
      'alerted in the run that saw it, from a complete value',
    );
    const last = store.listRuns(w.id, { limit: 1 }).map(store.runJson)[0];
    assert.deepEqual([last.commitmentId, last.blocks['1'], last.summary.passes], [r2.commitmentId, b2, 2], 'the run keeps the last pass, at the first pass’s block');
  } finally {
    late.delete(S);
    lists.updateList(w.id, { enabled: false });
  }
});

test('BLAST_WATCH_SETTLE_PASSES=0 turns the settle passes off', async () => {
  const S = two('f5');
  seed(S, 'One pass', 'test:onepass');
  value(S, 1_000, 20_500_000);
  const w = lists.createList({ name: 'One pass', query: { features: ['test:onepass'] } });
  const saved = process.env.BLAST_WATCH_SETTLE_PASSES;
  process.env.BLAST_WATCH_SETTLE_PASSES = '0';
  try {
    const r = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([r.summary?.unsettled, r.summary?.passes], [1, 1], 'the adapter never gets to it, and no second pass is taken');
  } finally {
    if (saved === undefined) delete process.env.BLAST_WATCH_SETTLE_PASSES;
    else process.env.BLAST_WATCH_SETTLE_PASSES = saved;
    lists.updateList(w.id, { enabled: false });
  }
});

test('a part that never answers for a row (nor did for its reference) does not hide a drain: values compare part by part', async () => {
  const S = two('f2');
  seed(S, 'Barren clone', 'test:barren');
  const [b1, b2] = [20_200_000, 20_200_050];
  value(S, 3_000_000, b1);
  reach.delete(S); // the adapter never gets to it (a clone family it leaves for later forever)
  const w = lists.createList({ name: 'Barren', query: { features: ['test:barren'] } });
  const r1 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r1.status, r1.summary?.unsettled, r1.summary?.passes], ['baseline', 1, 2], 'a second pass got no further, so the run stopped there');
  value(S, 0, b2, NOW - 30);
  const r2 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r2.summary?.down, r2.summary?.heldDown, r2.summary?.unsettled], [1, 0, 1]);
  const down = alertsOf(w.id).find((a) => a.kind === 'value-down')!;
  assert.deepEqual([down.details.referenceUsd, down.details.usd, down.details.incomplete, down.details.missing], [3_000_000, 0, true, ['zz-bounded']]);
  lists.updateList(w.id, { enabled: false });
});

test('a drop held because a part keeps not answering is alerted anyway after HELD_ALERT_RUNS runs in a row (held: true)', async () => {
  const S = two('f3');
  seed(S, 'Pool', 'test:held');
  const [b1, b2, b3] = [20_300_000, 20_300_050, 20_300_100];
  value(S, 2_000_000, b1);
  reach.add(S);
  const w = lists.createList({ name: 'Held', query: { features: ['test:held'] } });
  assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).summary?.unsettled, 0, 'a complete reference');
  reach.delete(S); // from now on the adapter does not get to it
  value(S, 100, b2, NOW - 30);
  const r2 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r2.summary?.down, r2.summary?.heldDown, r2.summary?.heldAlerted, r2.summary?.confirmAt], [0, 1, 0, run.HELD_CONFIRM_SEC]);
  const after2 = store.getWatchRow(w.id)!;
  assert.equal(after2.next_run_at! - after2.last_run_at!, run.HELD_CONFIRM_SEC, 'looked at again in 15 minutes, not in 6 hours');
  pool.blockNumber = async () => b2 + 2; // no newer block yet: the same block again
  try {
    const again = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([again.summary?.down, again.summary?.heldDown], [0, 1], 'the same block again is not another observation');
    // The confirmation run values fresh at the head (a new observation), though the previous values are recent.
    value(S, 100, b3, NOW - 20);
    pool.blockNumber = async () => b3 + 2;
    const r3 = await run.runWatch(w.id, { trigger: 'schedule' });
    assert.deepEqual([r3.summary?.down, r3.summary?.heldAlerted, r3.summary?.confirmAt], [1, 1, null]);
    assert.equal(store.listRuns(w.id, { limit: 1 }).map(store.runJson)[0].blocks['1'], b3, 'pinned to the head');
  } finally {
    pool.blockNumber = unmocked('rpc blockNumber');
  }
  const after3 = store.getWatchRow(w.id)!;
  assert.equal(after3.next_run_at! - after3.last_run_at!, 6 * 3600, 'back to the interval');
  const down = alertsOf(w.id).find((a) => a.kind === 'value-down')!;
  assert.deepEqual(
    [down.details.held, down.details.heldRuns, down.details.referenceUsd, down.details.usd, down.details.missing],
    [true, 2, 2_000_000, 100, ['zz-bounded']],
  );
  lists.updateList(w.id, { enabled: false });
});

test('values measured under another valuation setup are not compared: an adapter that went away raises no false drain', async () => {
  const S = two('f4');
  seed(S, 'Gauge', 'test:setup');
  const [b1, b2, b3] = [20_400_000, 20_400_050, 20_400_100];
  value(S, 0, b1); // the core sees nothing: the value is LP that the extra adapter finds
  reach.add(S);
  reg.beginOwner('feature:zzextra');
  try {
    reg.registerValuationAdapter({
      id: 'zz-extra',
      value: async (_c, addresses) => new Map(addresses.filter((a) => a === S).map((a) => [a, [{ symbol: 'stLINK-f', amount: 1, usd: 264_200, token: TOKEN }]])),
    });
  } finally {
    reg.endOwner();
  }
  const w = lists.createList({ name: 'Setup', query: { features: ['test:setup'] } });
  try {
    const r1 = await run.runWatch(w.id, { trigger: 'manual' });
    assert.deepEqual([r1.status, r1.totalUsd, r1.summary?.unsettled], ['baseline', 264_200, 0]);
  } finally {
    reg.removeOwned('feature:zzextra'); // as when the feature that registered it does not load next time
  }
  value(S, 0, b2, NOW - 30);
  const r2 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r2.summary?.down, r2.summary?.revalued, r2.summary?.unsettled], [0, 1, 0], 'complete under the new setup, but not comparable');
  assert.match(String(r2.summary?.setupChange), /valuation adapters removed: zz-extra/);
  assert.deepEqual(alertsOf(w.id), []);
  // Under one setup again, moves alert as before.
  value(S, 0, b3, NOW - 20);
  held.set(S, 50_000);
  const r3 = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r3.summary?.up, r3.summary?.revalued], [1, 0]);
  held.delete(S);
  lists.updateList(w.id, { enabled: false });
});

test('the valuation setup and the parts of a value: value rules, adapters and price sources, in words when they change', () => {
  const sig = values.valuationSignature();
  assert.match(sig, /^rules=\d+;adapters=zz-bounded;prices=$/);
  assert.deepEqual(values.valuationParts(), ['core', 'zz-bounded']);
  assert.equal(
    values.describeSetupChange('rules=2;adapters=curve,holdings;prices=valuation-dex', 'rules=3;adapters=curve,erc4626;prices='),
    'value rules 2 → 3; valuation adapters added: erc4626; valuation adapters removed: holdings; price sources removed: valuation-dex',
  );
  assert.match(values.describeSetupChange(null, sig), /before the valuation setup was recorded/);
  assert.deepEqual(values.valuedBlocks({ 1: 100, 8453: null, 10: 0 }), { 1: 100 });
});

test('a run stores its alerts most important first in the inbox (new matches, value moves, then rows that left), and a webhook gets them in that order', async () => {
  const [X1, X2, X3] = [addr('c'), addr('d'), addr('e')];
  for (const [a, n] of [
    [X1, 'Pool1'],
    [X2, 'Pool2'],
  ] as const)
    seed(a, n, 'test:order');
  const b1 = B2 + 500;
  const b2 = B2 + 600;
  value(X1, 1_700_000, b1, NOW - 50);
  value(X2, 170, b1, NOW - 50);
  for (const a of [X1, X2, X3]) reach.add(a);
  const w = lists.createList({ name: 'Order', query: { features: ['test:order'] } });
  assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).status, 'baseline');
  // Next block: X1 drained, X2 left the list, X3 is new.
  d.prepare("DELETE FROM features WHERE address = ? AND feature = 'test:order'").run(X2);
  seed(X3, 'Pool3', 'test:order');
  value(X1, 17_000, b2, NOW - 40);
  value(X3, 510_000, b2, NOW - 40);
  const r = await run.runWatch(w.id, { trigger: 'manual' });
  assert.deepEqual([r.summary?.new, r.summary?.down, r.summary?.gone], [1, 1, 1]);
  assert.deepEqual(
    alertsOf(w.id).map((a) => [a.kind, a.address]),
    [
      ['new-match', X3],
      ['value-down', X1],
      ['gone', X2],
    ],
    'the inbox (newest id first) shows the run’s most important alert on top',
  );
  lists.updateList(w.id, { enabled: false });
});

test('a run whose chain head could not be read records it: the chain, the block its values were reused from, and why', async () => {
  const S = addr('f');
  seed(S, 'Outage', 'test:outage');
  value(S, 5_000, B1 - 20, NOW - 7_200);
  reach.add(S);
  const w = lists.createList({ name: 'Outage', query: { features: ['test:outage'] }, interval: '1h' });
  assert.equal((await run.runWatch(w.id, { trigger: 'manual' })).status, 'baseline');
  // Two hours old with a one-hour interval: the run wants fresh values, and the head read fails (rpc not mocked).
  const r = await run.runWatch(w.id, { trigger: 'manual' });
  assert.equal(r.status, 'ok');
  assert.deepEqual(
    r.summary?.staleChains?.map((c) => [c.chainId, c.block]),
    [[1, B1 - 20]],
  );
  assert.match(String(r.summary?.staleChains?.[0].reason), /not mocked/);
  const stored = store.runJson(store.listRuns(w.id, { limit: 1 })[0]);
  assert.match(String((stored.summary as { warnings?: string[] }).warnings?.[0]), /head block of chain 1 could not be read .*reuses values up to 6 hours old/);
  lists.updateList(w.id, { enabled: false });
});
