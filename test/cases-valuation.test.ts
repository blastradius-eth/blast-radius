// cases: values at open the list did not have completely. A bounded valuation adapter (holdings) leaves rows for later
// with skip(); the core then stores no answer for them, and the committed value is only part of their value (a gauge
// that holds only LP tokens is committed at $0). Such a row has no value at open; the next revalue values it at the
// list's block. A value some adapter did not answer for is never stored as a target's value, nor flagged.
// Its own process: it registers a valuation adapter, which the other cases tests must not see.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'cases', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const model = await import('../src/features/cases/model.ts');
const reval = await import('../src/features/cases/revalue.ts');
const stored = await import('../src/features/cases/stored.ts');
const { canonicalJson } = await import('../src/util/json.ts');
const registry = await import('../src/core/registry.ts');

// The adapter whose answers the core stores in valuation_extras (it never runs here: values come from the stores).
registry.registerValuationAdapter({ id: 'holdings-test', value: async () => new Map() });

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const B = 17_802_130;
let seq = 0;

/** A stored commitment at block B, generated at `generatedAt`. */
function commit(rows: { address: string; totalUsd: number; extras?: Record<string, unknown> }[], opts: { generatedAt?: number; warnings?: string[]; settled?: boolean; blocks?: Record<string, number | null> } = {}) {
  const generatedAt = opts.generatedAt ?? 1_795_000_000 + seq++;
  const blocks = opts.blocks ?? { '1': B };
  const results = rows.map((r, i) => ({ rank: i + 1, chainId: 1, name: `Row ${i + 1}`, heldUsd: r.totalUsd, tokenUsd: 0, securityContact: null, extras: r.extras ?? {}, ...r }));
  const query = { label: `coverage ${seq}` };
  const canonical = canonicalJson({ version: 3, query, chains: [1], blocks, generatedAt, list: results.map((r) => [1, r.address, Math.round(r.totalUsd)]), partial: false });
  const listHash = sha(canonical);
  const id = listHash.slice(0, 16);
  const result = { query, chains: [1], blocks, block: blocks['1'], generatedAt, results, commitment: { id, listHash, version: 3 }, warnings: opts.warnings ?? [], partial: false, ...(opts.settled === undefined ? {} : { settled: opts.settled }) };
  d.prepare('INSERT OR REPLACE INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    generatedAt,
    JSON.stringify(query),
    blocks['1'],
    results.length,
    0,
    listHash,
    JSON.stringify({ canonical, result }),
  );
  return { id, generatedAt };
}

const answer = d.prepare("INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (1, ?, ?, 'holdings-test', ?, ?)");

test('a row a valuation adapter had not answered for when the list was made has no value at open, and the creation says so', () => {
  const [pool, gauge, late, tail] = [A(1), A(2), A(3), A(4)];
  const c0 = commit(
    [
      { address: pool, totalUsd: 5_000_000 },
      { address: gauge, totalUsd: 0 },
      { address: late, totalUsd: 10 },
      { address: tail, totalUsd: 1 },
    ],
    { warnings: ['Valuation adapter holdings-test did not get to 3 of 4 addresses on Ethereum this time; they are valued again next time.'] },
  );
  answer.run(pool, B, '[]', c0.generatedAt - 5); // answered by the query: complete
  answer.run(late, B, JSON.stringify([{ symbol: 'LP', amount: 1, usd: 46_000_000 }]), c0.generatedAt + 600); // a later query at the same block filled it in
  // gauge and tail: no answer at all (skipped)
  const res = model.createCase({ title: 'coverage', from: c0.id }, 'x');
  assert.equal(res.added, 4);
  assert.equal(res.openIncomplete, 3);
  assert.equal(res.unvalued, 3);
  assert.match(res.warnings.join(' '), /3 of 4 targets had only part of their value in the list .* block 17802130.* the next revalue values them at the list's block/);
  const t = (a: string) => model.getTarget(res.case.id, 1, a)!;
  assert.deepEqual([t(pool).value_open_usd, t(pool).value_open_block], [5_000_000, B], 'answered when the list was made: the committed value');
  for (const a of [gauge, late, tail]) assert.deepEqual([t(a).value_open_usd, t(a).value_open_block], [null, B], 'no value at open yet, but the list block is kept');
  const added = model.listLog(res.case.id).find((e) => e.kind === 'targets-added')!;
  assert.equal(added.body?.openIncomplete, 3);
  assert.deepEqual((added.body?.targets as unknown[][]).map((x) => x[2]), [5_000_000, null, null, null]);
});

test('an adapter the list shows no sign of (registered or cleared since) does not make its rows incomplete', () => {
  const [x, y] = [A(11), A(12)];
  const c0 = commit([
    { address: x, totalUsd: 100 },
    { address: y, totalUsd: 50 },
  ]);
  // no answer of holdings-test for any row, and no warning naming it: it was not part of the committed values
  const res = model.createCase({ title: 'no sign', from: c0.id }, 'x');
  assert.equal(res.openIncomplete, 0);
  assert.equal(model.getTarget(res.case.id, 1, x)!.value_open_usd, 100);
  // nor does a warning that it could not run there (it answered nobody: holdings cannot run on a chain no Blockscout
  // route reaches; an older core worded that "failed on"), or that it left addresses out on another chain. (A list from
  // this core lists its incomplete rows itself: QueryResult.unsettled, below.)
  for (const w of [
    'Valuation adapter holdings-test cannot run on Ethereum: no keyless Blockscout instance for Ethereum: set BLOCKSCOUT_API_KEY',
    'Valuation adapter holdings-test failed on Ethereum: no keyless Blockscout instance for Ethereum: set BLOCKSCOUT_API_KEY',
    'Valuation adapter holdings-test did not get to 3 of 4 addresses on Base this time; they are valued again next time.',
  ]) {
    const listed = commit([{ address: x, totalUsd: 100 }, { address: y, totalUsd: 50 }], { warnings: [w] });
    assert.equal(model.createCase({ title: 'failed or elsewhere', from: listed.id }, 'x').openIncomplete, 0, w);
  }
  // ...but once it answered some row by then, the rows it did not answer are incomplete
  answer.run(x, B, '[]', c0.generatedAt);
  const res2 = model.createCase({ title: 'some sign', from: c0.id }, 'x');
  assert.equal(res2.openIncomplete, 1);
  assert.equal(model.getTarget(res2.case.id, 1, y)!.value_open_usd, null);
  assert.equal(model.getTarget(res2.case.id, 1, x)!.value_open_usd, 100);
});

test('an adapter that timed out with nothing is held to answering (it is no failure by design), whichever way the core worded it', () => {
  const [x, y] = [A(31), A(32)];
  for (const w of [
    'Valuation adapter holdings-test timed out after 30 s on Ethereum and returned nothing; its addresses are valued again next time.',
    'Valuation adapter holdings-test failed on Ethereum: timed out after 30 s',
  ]) {
    assert.deepEqual([...stored.unavailableAdapters([w], [{ id: 'holdings-test' }])], [], w);
    const listed = commit(
      [
        { address: x, totalUsd: 100 },
        { address: y, totalUsd: 50 },
      ],
      { warnings: [w] },
    );
    const res = model.createCase({ title: 'timed out', from: listed.id }, 'x');
    assert.equal(res.openIncomplete, 2, w);
    assert.deepEqual([model.getTarget(res.case.id, 1, x)!.value_open_usd, model.getTarget(res.case.id, 1, x)!.value_open_block], [null, B]);
  }
});

test('only an adapter that cannot run on the chain at all is left out of the checks; one that failed this time is held to answering', () => {
  const ids = [{ id: 'holdings-test' }];
  // By design: the core's "cannot run on" warning, or its ChainValuation.unavailable.
  assert.deepEqual([...stored.unavailableAdapters(['Valuation adapter holdings-test cannot run on Base: the other tokens held on Base cannot be found: no route'], ids)], ['holdings-test']);
  assert.deepEqual([...stored.unavailableAdapters([], ids, new Map([['holdings-test', 'no route']]))], ['holdings-test']);
  // This time only: an HTTP 5xx, the network, a rate limit, the credit reserve or the hourly budget, a refused key.
  for (const w of [
    'Valuation adapter holdings-test failed on Ethereum: upstream answered HTTP 503; its addresses are valued again next time.',
    'Valuation adapter holdings-test failed on Arbitrum One: the other tokens held on Arbitrum One cannot be looked up right now: Background work spent its hourly Blockscout API budget; its addresses are valued again next time.',
    'Valuation adapter holdings-test failed on Ethereum: no keyless Blockscout instance for Ethereum',
  ])
    assert.deepEqual([...stored.unavailableAdapters([w], ids)], [], w);
  assert.deepEqual([...stored.unavailableAdapters(['Valuation adapter other cannot run on Base: x'], ids)], [], 'another adapter');
});

test('a result that says every value was settled needs no check; the valuation feature can mark a row itself', () => {
  const [x, y, z] = [A(21), A(22), A(23)];
  const settled = commit(
    [
      { address: x, totalUsd: 100 },
      { address: y, totalUsd: 50 },
    ],
    { settled: true, warnings: ['Valuation adapter holdings-test did not get to 1 of 2 addresses on Ethereum this time.'] },
  );
  assert.equal(model.createCase({ title: 'settled', from: settled.id }, 'x').openIncomplete, 0);
  const marked = commit([
    { address: z, totalUsd: 7, extras: { valuation: { incomplete: ['holdings'] } } },
    { address: x, totalUsd: 3 },
  ]);
  const res = model.createCase({ title: 'marked', from: marked.id }, 'x');
  assert.equal(res.openIncomplete, 1);
  assert.equal(model.getTarget(res.case.id, 1, z)!.value_open_usd, null);
  // a list that valued nothing on a chain (value: false) has no values at open there, and no block
  const unvalued = commit([{ address: x, totalUsd: 0 }], { blocks: { '1': null } });
  const r3 = model.createCase({ title: 'not valued', from: unvalued.id }, 'x');
  assert.deepEqual([r3.unvalued, r3.openIncomplete], [1, 0]);
  assert.deepEqual([model.getTarget(r3.case.id, 1, x)!.value_open_usd, model.getTarget(r3.case.id, 1, x)!.value_open_block], [null, null]);
  assert.match(r3.warnings.join(' '), /no value at open yet/);
});

test("the core's own gaps: a row it marks (valueIncomplete) has no value at open; in an older unsettled list, a row with no core valuation cached at the block by then", () => {
  const [p, q, r] = [A(61), A(62), A(63)];
  // Every adapter answered at the list's block, so only the core's own gaps can be in question here.
  for (const a of [p, q, r]) answer.run(a, B, '[]', 1_700_000_000);
  // The core's mark: q's balance read got no answer (its committed $1 is what was read).
  const marked = commit([
    { address: p, totalUsd: 500, valueIncomplete: undefined },
    { address: q, totalUsd: 1, valueIncomplete: 'read' },
  ] as never);
  const m = model.createCase({ title: 'core marks', from: marked.id }, 'x');
  assert.equal(m.openIncomplete, 1);
  assert.deepEqual([model.getTarget(m.case.id, 1, q)!.value_open_usd, model.getTarget(m.case.id, 1, q)!.value_open_block], [null, B], 'valued at the list block by the next revalue');
  assert.equal(model.getTarget(m.case.id, 1, p)!.value_open_usd, 500, 'an unmarked row keeps its committed value');
  // An older list (no core marks) that says it was not settled: the core caches only complete values, so a row with
  // no core valuation at that block from before the list was made may have lacked a read.
  const at = 1_795_100_000;
  d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, 900, 0, ?, ?, ?)').run(p, B, '[]', at - 10, at - 60);
  d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, 7, 0, ?, ?, ?)').run(r, B, '[]', at + 3_600, at - 60);
  const old = commit(
    [
      { address: p, totalUsd: 900 },
      { address: q, totalUsd: 0 },
      { address: r, totalUsd: 7 },
    ],
    { settled: false, generatedAt: at },
  );
  const o = model.createCase({ title: 'older list', from: old.id }, 'x');
  assert.deepEqual(
    [p, q, r].map((a) => model.getTarget(o.case.id, 1, a)!.value_open_usd),
    [900, null, null],
    'p was cached by then; q never was; r only later (a later query filled it)',
  );
  assert.equal(o.openIncomplete, 2);
  // A list that says nothing about settling (from before `settled`) is taken as it is.
  const older = commit([{ address: q, totalUsd: 0 }]);
  assert.equal(model.createCase({ title: 'no settled field', from: older.id }, 'x').openIncomplete, 0);
});

/** Deps that value at `blocks[b]` per address; `partial` lists addresses an adapter did not answer for. */
const deps = (byBlock: Record<string, Record<string, number>>, partial: Record<string, string[]> = {}) => {
  const calls: { block: number | 'latest'; addrs: string[] }[] = [];
  return {
    calls,
    value: async (_chainId: number, addrs: string[], block: number | 'latest') => {
      calls.push({ block, addrs: [...addrs] });
      const b = block === 'latest' ? 26_000_000 : block;
      const vals = byBlock[String(b)] ?? {};
      return {
        block: b,
        values: new Map(addrs.filter((a) => a in vals).map((a) => [a, { block: b, heldUsd: vals[a], tokenUsd: 0 }])),
        extras: new Map<string, { usd: number }[]>(),
        warnings: [],
        incomplete: new Set((partial[String(b)] ?? []).filter((a) => addrs.includes(a))),
      };
    },
  };
};

test('the next revalue values those rows at the list block first, then flags them against the value now', async () => {
  const [pool, gauge, tail] = [A(31), A(32), A(33)];
  const c0 = commit(
    [
      { address: pool, totalUsd: 5_000_000 },
      { address: gauge, totalUsd: 0 },
      { address: tail, totalUsd: 1 },
    ],
    { warnings: ['Valuation adapter holdings-test did not get to 2 of 3 addresses on Ethereum this time.'] },
  );
  answer.run(pool, B, '[]', c0.generatedAt);
  const { case: c } = model.createCase({ title: 'fill at the list block', from: c0.id }, 'x');
  const t = (a: string) => model.getTarget(c.id, 1, a)!;
  // At the list's block the gauge held $46M (complete now); the tail's value there is still incomplete.
  const dp = deps({ [String(B)]: { [gauge]: 46_000_000, [tail]: 3 }, '26000000': { [pool]: 4_900_000, [gauge]: 10, [tail]: 2 } }, { [String(B)]: [tail] });
  const r = await reval.revalueCase(c.id, 'latest', {}, dp);
  assert.ok(dp.calls.some((x) => x.block === B && x.addrs.includes(gauge) && !x.addrs.includes(pool)), 'only the incomplete rows are valued at the list block');
  assert.deepEqual([t(gauge).value_open_usd, t(gauge).value_open_block], [46_000_000, B], 'its value at the list block, not its value now');
  assert.equal(t(gauge).funds_moved_flag, 1, '$46M at the list block, $10 now: a funds-moved candidate in the same run');
  assert.equal(t(gauge).value_latest_usd, 10);
  assert.deepEqual([t(tail).value_open_usd, t(tail).value_latest_usd, t(tail).funds_moved_flag], [null, 2, 0], 'still incomplete at the list block: no value at open, no flag');
  assert.equal(t(pool).value_open_usd, 5_000_000, 'complete rows keep their committed value');
  assert.deepEqual([r.openFilled, r.openPending, r.flagged], [1, 1, 1]);
  const e = model.listLog(c.id, { order: 'desc', limit: 1 })[0];
  assert.deepEqual([e.body?.openValuesSet, e.body?.openPending], [1, 1]);
  assert.match(r.warnings.join(' '), /1 targets still have no value at open/);
  // The next revalue finds the tail complete at the list block.
  const dp2 = deps({ [String(B)]: { [tail]: 3 }, '26000000': { [pool]: 4_900_000, [gauge]: 10, [tail]: 2 } });
  const r2 = await reval.revalueCase(c.id, 'latest', {}, dp2);
  assert.deepEqual([t(tail).value_open_usd, r2.openFilled, r2.openPending], [3, 1, 0]);
  assert.ok(!dp2.calls.some((x) => x.block === B && x.addrs.includes(gauge)), 'a value at open is set once');
});

test('a value now that some adapter did not answer for is not stored and raises no flag', async () => {
  const [x, y] = [A(41), A(42)];
  const c0 = commit([
    { address: x, totalUsd: 1_000_000 },
    { address: y, totalUsd: 2_000 },
  ]);
  answer.run(x, B, '[]', c0.generatedAt);
  answer.run(y, B, '[]', c0.generatedAt);
  const { case: c } = model.createCase({ title: 'partial now', from: c0.id }, 'x');
  const r = await reval.revalueCase(c.id, 'latest', {}, deps({ '26000000': { [x]: 0, [y]: 1_900 } }, { '26000000': [x] }));
  const t = (a: string) => model.getTarget(c.id, 1, a)!;
  assert.deepEqual([t(x).value_latest_usd, t(x).funds_moved_flag], [null, 0], '$0 core value with the adapter missing: not a fall of the funds');
  assert.equal(t(y).value_latest_usd, 1_900);
  assert.deepEqual([r.revalued, r.incomplete, r.flagged], [1, 1, 0]);
  assert.equal(model.listLog(c.id, { order: 'desc', limit: 1 })[0].body?.incomplete, 1);
  assert.match(r.warnings.join(' '), /1 targets' values were incomplete/);
});

test("the core's valuation is read as incomplete where an adapter stored no answer (stored.ts missingAnswers)", () => {
  const [x, y] = [A(51), A(52)];
  answer.run(x, 20_000_000, '[]', 1);
  assert.deepEqual([...stored.missingAnswers(1, [x, y], 20_000_000)], [y]);
  assert.deepEqual([...stored.missingAnswers(1, [x, y], 20_000_000, [])], [], 'no adapter, nothing missing');
  assert.deepEqual([...stored.incompleteAtCommit(1, 20_000_000, [x, y], 0, [])], [], 'the answer came after the list, and no warning names the adapter');
  assert.deepEqual([...stored.incompleteAtCommit(1, 20_000_000, [x, y], 5, [])], [y]);
});

test('a target added by address takes a recent value only when every adapter answered for it there', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const [x, y] = [A(61), A(62)];
  const val = d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, 0, ?, ?, ?)');
  val.run(x, 26_100_000, 500, '[]', nowSec, nowSec - 60);
  val.run(y, 26_100_000, 700, '[]', nowSec, nowSec - 60);
  answer.run(x, 26_100_000, '[]', nowSec);
  const { case: c, unvalued } = model.createCase({ title: 'by address', targets: [[1, x], [1, y]] }, 'x');
  assert.equal(unvalued, 1);
  assert.equal(model.getTarget(c.id, 1, x)!.value_open_usd, 500);
  assert.deepEqual([model.getTarget(c.id, 1, y)!.value_open_usd, model.getTarget(c.id, 1, y)!.value_open_block], [null, null], 'incomplete: its first revalue sets it');
});

test("a revalue on the core's valuation: an adapter's skipped addresses are incomplete, an adapter that cannot run on the chain at all is left out", async () => {
  // Registered here, last: the earlier tests check completeness against holdings-test alone.
  registry.registerValuationAdapter({
    id: 'skipper',
    value: async (_chainId, addresses, _block, ctx) => {
      const [first, ...rest] = addresses;
      (ctx as { skip?: (a: string[]) => void }).skip?.(rest);
      return new Map([[first, []]]);
    },
  });
  registry.registerValuationAdapter({
    id: 'broken',
    value: async () => {
      // It says it can never run here, as configured (holdings with no Blockscout route to the chain says so too).
      throw Object.assign(new Error('no keyless Blockscout instance for Ethereum'), { unavailable: true });
    },
  });
  const { kvSet } = await import('../src/db/db.ts');
  const AT = 19_500_000;
  kvSet(`blockts:1:${AT}`, 1_705_000_000);
  const [x, y] = [A(71), A(72)];
  const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, ?, ?, 0, ?, ?)');
  put.run(x, AT, 900, '[]', Math.floor(Date.now() / 1000));
  put.run(y, AT, 800, '[]', Math.floor(Date.now() / 1000));
  const { case: c } = model.createCase({ title: 'core valuation', targets: [[1, x], [1, y]] }, 'x');
  const r = await reval.revalueCase(c.id, AT);
  assert.ok(r.warnings.some((w) => /Valuation adapter broken cannot run on Ethereum/.test(w)), JSON.stringify(r.warnings));
  assert.ok(r.warnings.some((w) => /Valuation adapter skipper did not get to 1 of 2/.test(w)), JSON.stringify(r.warnings));
  // x: every adapter that can run here answered (broken cannot run on Ethereum and is left out); y: skipper did not get to it.
  assert.equal(model.getTarget(c.id, 1, x)!.value_latest_usd, 900);
  assert.equal(model.getTarget(c.id, 1, y)!.value_latest_usd, null);
  assert.deepEqual([r.revalued, r.incomplete], [1, 1]);
});
