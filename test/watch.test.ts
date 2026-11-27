/**
 * watch: the pure logic (intervals, rules, the watched query, the diff, discovery settings, webhook URLs) and the
 * webhook secret crypto (encryption at rest with a key outside the database, signing). No network.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'watch', featuresDir });
after(env.cleanup);
const { loaded } = await bootTest(env);

const L = await import('../src/features/watch/logic.ts');
const W = await import('../src/features/watch/webhooks.ts');
const reg = await import('../src/core/registry.ts');

test('the feature loads and registers its migration, jobs, schedule, routes and commands', () => {
  const f = loaded.find((x) => x.name === 'watch');
  assert.ok(f?.ok, f?.error);
  for (const id of ['130-watch-tables', '131-watch-epoch-urls-unread', '132-watch-plain-names']) assert.ok(reg.migrations().some((m) => m.id === id), id);
  for (const t of ['watch:run', 'watch:tick', 'watch:discover', 'watch:deliver']) assert.ok(reg.jobs().some((j) => j.type === t), t);
  assert.ok(!reg.schedules().some((x) => reg.ownerOf(x) === 'feature:watch'), 'no schedule: a scheduled job would wait behind other features’ scheduled work');
  assert.ok(reg.services().some((x) => x.id === 'watch:scheduler' && reg.ownerOf(x) === 'feature:watch'), 'the scheduler is a service (server only)');
  assert.ok(reg.services().some((x) => x.id === 'watch:sender' && reg.ownerOf(x) === 'feature:watch'), 'the webhook sender is a service (server only)');
  for (const c of ['watch add', 'watch list', 'watch run', 'watch alerts', 'watch webhook add', 'watch discover']) assert.ok(reg.commands().some((x) => x.name === c), c);
  const mine = reg.routes().filter((r) => reg.ownerOf(r) === 'feature:watch');
  assert.ok(mine.length >= 18);
  for (const r of mine) {
    assert.ok(r.describe, `${r.method} ${r.path.source} has a describe line`);
    assert.ok(r.response || r.body || r.params, `${r.method} ${r.path.source} has schema metadata`);
    assert.equal(r.path.flags, '', 'no regex flags');
  }
  for (const c of reg.commands().filter((x) => x.name.startsWith('watch '))) {
    assert.equal(c.group, 'Watch');
    assert.ok(c.usage?.startsWith(c.name), c.name);
    for (const [k, o] of Object.entries(c.options ?? {})) assert.ok(o.describe, `${c.name} --${k} has a describe`);
  }
});

test('parseInterval: seconds and durations, 5 minutes to 30 days, a 400 otherwise', () => {
  assert.equal(L.parseInterval(300), 300);
  assert.equal(L.parseInterval('300'), 300);
  assert.equal(L.parseInterval('5m'), 300);
  assert.equal(L.parseInterval('6h'), 21600);
  assert.equal(L.parseInterval('1h30m'), 5400);
  assert.equal(L.parseInterval('1 d'), 86400);
  assert.equal(L.parseInterval('2w'), 1209600);
  for (const bad of ['4m', 299, '1x', 'h', '', '31d', -5, Number.NaN, {}, null, '5m; DROP TABLE'])
    assert.throws(
      () => L.parseInterval(bad),
      (e: Error & { status?: number }) => e.status === 400,
      String(bad),
    );
  assert.equal(L.formatInterval(21600), '6h');
  assert.equal(L.formatInterval(5400), '1h30m');
  assert.equal(L.formatInterval(90061), '1d1h1m1s');
  assert.equal(L.formatInterval(0), '0s');
});

test('nextRunAt: one interval after an ok run, sooner (and doubling) after failures, never later than the interval', () => {
  assert.equal(L.nextRunAt(1000, 21600, 0), 22600);
  assert.equal(L.nextRunAt(1000, 21600, 1), 1000 + 900);
  assert.equal(L.nextRunAt(1000, 21600, 2), 1000 + 1800);
  assert.equal(L.nextRunAt(1000, 21600, 10), 1000 + 21600, 'capped at the interval');
  assert.equal(L.nextRunAt(1000, 300, 1), 1300, 'never sooner than 5 minutes');
});

test('normalizeRules: defaults, merging, off switches, and 400s for junk or unknown fields', () => {
  assert.deepEqual(L.normalizeRules(undefined), L.DEFAULT_RULES);
  assert.deepEqual(L.normalizeRules({ minUsd: '1,000', changePct: '25%' }), { ...L.DEFAULT_RULES, minUsd: 1000, changePct: 25 });
  assert.deepEqual([L.normalizeRules({ minUsd: '$2.5k' }).minUsd, L.normalizeRules({ minUsd: '3M' }).minUsd, L.normalizeRules({ changeMinUsd: '1b' }).changeMinUsd], [2500, 3e6, 1e9]);
  assert.equal(L.normalizeRules({ changePct: 'off' }).changePct, null);
  assert.equal(L.normalizeRules({ changePct: null }).changePct, null);
  assert.equal(L.normalizeRules({ gone: false }).gone, false);
  assert.deepEqual(L.normalizeRules({ minUsd: 5 }, { ...L.DEFAULT_RULES, changePct: null }), { ...L.DEFAULT_RULES, minUsd: 5, changePct: null }, 'merges over the base');
  for (const bad of [{ minUsd: -1 }, { minUsd: 'lots' }, { changePct: 0.5 }, { gone: 'yes' }, { extra: 1 }, [], 'x'])
    assert.throws(
      () => L.normalizeRules(bad),
      (e: Error & { status?: number }) => e.status === 400,
      JSON.stringify(bad),
    );
});

test('sanitizeWatchQuery: the POST /api/query sanitizer, with block/blocks/limit dropped and minUsd as the threshold', () => {
  const { query, minUsd } = L.sanitizeWatchQuery({
    chains: ['ethereum'],
    language: 'vyper',
    compiler: '0.2.15 || 0.2.16 || 0.3.0',
    features: ['vy:nonreentrant-shared-key'],
    block: 17802130,
    blocks: { 1: 17802130 },
    limit: 50,
    minUsd: 10000,
    label: 'Vyper 2023',
  });
  assert.deepEqual(query, {
    chains: [1],
    language: 'vyper',
    compiler: '0.2.15 || 0.2.16 || 0.3.0',
    features: ['vy:nonreentrant-shared-key'],
    includeProxies: true,
    value: true,
    label: 'Vyper 2023',
  });
  assert.equal(minUsd, 10000);
  assert.deepEqual(L.sanitizeWatchQuery({ compiler: '0.3.0' }).query.chains, [1], 'Ethereum by default');
  // Never cut short (that would widen the list): too long or too many is a 400, as for POST /api/query.
  const bad: unknown[] = [
    {},
    { compiler: 'not a range ((' },
    { compiler: 'x'.repeat(201) },
    { features: Array.from({ length: 21 }, (_, i) => `f${i}`) },
    { sourceRegex: 'a'.repeat(301) },
    { sourceRegex: '(' },
    { compiler: '0.3.0', mystery: 1 },
    { compiler: '0.3.0', chains: ['nowhere'] },
    { sameCodeAs: '0x123' },
    [],
    'q',
  ];
  for (const b of bad)
    assert.throws(
      () => L.sanitizeWatchQuery(b),
      (e: Error & { status?: number }) => e.status === 400,
      JSON.stringify(b).slice(0, 80),
    );
  const run = L.runnableQuery(query);
  assert.equal(run.block, 'latest');
  assert.equal(run.limit, L.WATCH_ROW_LIMIT);
  assert.equal(L.querySummary(query), 'vyper · 0.2.15 || 0.2.16 || 0.3.0 · vy:nonreentrant-shared-key');
});

const A = `0x${'a'.repeat(40)}`;
const B = `0x${'b'.repeat(40)}`;
const C = `0x${'c'.repeat(40)}`;
const D = `0x${'d'.repeat(40)}`;
type Row = import('../src/features/watch/logic.ts').RunRow;
/** A stored baseline row; flags 3 = value and reference complete; parts null = read from the flags (as rows of an earlier version). */
const R = (chainId: number, address: string, usd: number, ref = usd, flags = 3, block: number | null = 100, parts: number | null = null, held = 0, heldBlock: number | null = null): Row => [
  chainId,
  address,
  usd,
  ref,
  flags,
  block,
  parts,
  held,
  heldBlock,
];
const cur = (rows: [string, number][], chainId = 1, extra: { settled?: boolean; block?: number | null } = {}) =>
  rows.map(([address, usd], i) => ({ chainId, address, usd, name: `N-${address.slice(2, 4)}`, match: 'direct', rank: i + 1, block: 200, ...extra }));

test('diffRuns: the first run sets the baseline and raises nothing', () => {
  const r = L.diffRuns({ prev: null, cur: [...cur([[A, 100]]), ...cur([[B, 5]], 1, { settled: false })], rules: L.DEFAULT_RULES });
  assert.deepEqual(r.alerts, []);
  assert.equal(r.summary.baseline, true);
  assert.equal(r.summary.unsettled, 1);
  assert.deepEqual(r.rows, [
    [1, A, 100, 100, L.ROW_SETTLED | L.ROW_REF_SETTLED, 200, 1, 0, null],
    [1, B, 5, 5, 0, 200, L.PARTS_UNKNOWN, 0, null],
  ]);
});

test('diffRuns: new matches (over minUsd), gone rows, value moves from the reference', () => {
  const prev = [R(1, A, 10_000), R(1, B, 5_000), R(1, C, 3)];
  const r = L.diffRuns({
    prev,
    cur: cur([
      [A, 25_000],
      [C, 9],
      [D, 2_000],
      [`0x${'e'.repeat(40)}`, 50],
    ]),
    rules: { ...L.DEFAULT_RULES, minUsd: 100 },
  });
  const kinds = r.alerts.map((a) => `${a.kind}:${a.address.slice(2, 3)}`).sort();
  assert.deepEqual(kinds, ['gone:b', 'new-match:d', 'value-up:a']);
  assert.equal(r.summary.belowMin, 1, 'E is new but under minUsd');
  const up = r.alerts.find((a) => a.kind === 'value-up')!;
  assert.deepEqual([up.details.usd, up.details.referenceUsd, up.details.changePct, up.details.referenceBlock], [25_000, 10_000, 150, 100]);
  assert.ok(!r.alerts.some((a) => a.address === C), '$3 -> $9 is under changeMinUsd');
  assert.deepEqual(r.rows.find((x) => x[1] === A), [1, A, 25_000, 25_000, 3, 200, 1, 0, null], 'the reference (and its block) resets when an alert fires');
  assert.equal(r.alerts.find((a) => a.kind === 'new-match')!.details.name, 'N-dd');
});

test('diffRuns: a slow drift alerts once it adds up; value alerts can be off; gone can be off', () => {
  let prev: Row[] = [R(1, A, 10_000, 10_000, 3, 1)];
  const rules = { ...L.DEFAULT_RULES, changePct: 50 };
  const fired: number[] = [];
  for (const [i, v] of [12_000, 14_000, 16_000].entries()) {
    const r = L.diffRuns({ prev, cur: cur([[A, v]], 1, { block: 10 + i }), rules });
    if (r.alerts.length) fired.push(v);
    prev = r.rows;
  }
  assert.deepEqual(fired, [16_000], 'each step is < 50% but the total from the reference is 60%');
  assert.equal(prev[0][3], 16_000);
  const off = L.diffRuns({ prev: [R(1, A, 10)], cur: cur([[A, 1e9]]), rules: { ...rules, changePct: null } });
  assert.deepEqual(off.alerts, []);
  const down = L.diffRuns({ prev: [R(1, A, 1e6)], cur: cur([[A, 1]]), rules });
  assert.equal(down.alerts[0].kind, 'value-down');
  const zero = L.diffRuns({ prev: [R(1, A, 0)], cur: cur([[A, 5_000]]), rules });
  assert.deepEqual([zero.alerts[0].kind, zero.alerts[0].details.changePct], ['value-up', null], 'from $0: no percentage');
  const quiet = L.diffRuns({ prev: [R(1, A, 1)], cur: [], rules: { ...rules, gone: false } });
  assert.deepEqual(quiet.alerts, []);
  assert.deepEqual(quiet.rows, [], 'a row that left is not kept when gone alerts are off');
});

test('diffRuns: a drop past min(changePct, 90%) alerts, so a drain alerts even with changePct 150', () => {
  const rules = { ...L.DEFAULT_RULES, changePct: 150 };
  const drained = L.diffRuns({ prev: [R(1, A, 12_000_000)], cur: cur([[A, 0]]), rules });
  assert.deepEqual(
    drained.alerts.map((a) => [a.kind, a.details.usd, a.details.changePct]),
    [['value-down', 0, -100]],
  );
  const halved = L.diffRuns({ prev: [R(1, A, 12_000_000)], cur: cur([[A, 6_000_000]]), rules });
  assert.deepEqual(halved.alerts, [], 'a 50% drop is under the 90% cap');
  const rise = L.diffRuns({ prev: [R(1, A, 10_000)], cur: cur([[A, 20_000]]), rules });
  assert.deepEqual(rise.alerts, [], 'a rise still needs the full 150%');
  assert.equal(L.MAX_DROP_PCT, 90);
});

test('diffRuns: incomplete values are lower bounds: drops to them are held, rises from them re-base quietly', () => {
  const rules = L.DEFAULT_RULES;
  // A drop to an incomplete value (parts unknown: it may lack the core's own reads) is not trusted: held, the
  // reference stays; it is not even a measurement of a drop (unmeasured).
  const held = L.diffRuns({ prev: [R(1, A, 12_000_000)], cur: cur([[A, 600_000]], 1, { settled: false }), rules });
  assert.deepEqual([held.alerts, held.summary.heldDown, held.summary.unmeasured, held.summary.unsettled], [[], 1, 1, 1]);
  assert.deepEqual(held.rows[0], [1, A, 600_000, 12_000_000, L.ROW_REF_SETTLED | L.ROW_UNMEASURED, 100, 1, 0, 200], 'held once, at block 200, not measured');
  // ...the next complete value measures from the kept reference: the drain alerts then.
  const next = L.diffRuns({ prev: held.rows, cur: cur([[A, 600_000]], 1, { block: 300 }), rules });
  assert.deepEqual(
    next.alerts.map((a) => [a.kind, a.details.referenceUsd, a.details.usd]),
    [['value-down', 12_000_000, 600_000]],
  );
  // A drop measured against an incomplete reference is still certain when the new value is complete.
  const fromLow = L.diffRuns({ prev: [R(1, A, 100_000, 100_000, 0)], cur: cur([[A, 1_000]]), rules });
  assert.deepEqual(fromLow.alerts.map((a) => a.kind), ['value-down']);
  // A rise from an incomplete reference may only be the adapter catching up: no alert, the reference moves up.
  const caught = L.diffRuns({ prev: [R(1, A, 0, 0, 0, 100)], cur: cur([[A, 13_876]]), rules });
  assert.deepEqual([caught.alerts, caught.summary.rebased], [[], 1]);
  assert.deepEqual(caught.rows[0], [1, A, 13_876, 13_876, 3, 200, 1, 0, null]);
  // A rise from a complete reference is certain even when the new value is incomplete (it can only be higher).
  const lower = L.diffRuns({ prev: [R(1, A, 10_000)], cur: cur([[A, 50_000]], 1, { settled: false }), rules });
  assert.deepEqual(lower.alerts.map((a) => a.kind), ['value-up']);
  assert.deepEqual(lower.rows[0], [1, A, 50_000, 50_000, 0, 200, L.PARTS_UNKNOWN, 0, null], 'the new reference is itself incomplete');
  // A complete value over an incomplete reference becomes the reference, even under the threshold.
  const better = L.diffRuns({ prev: [R(1, A, 1_000, 1_000, 0)], cur: cur([[A, 1_200]]), rules });
  assert.deepEqual([better.alerts, better.rows[0]], [[], [1, A, 1_200, 1_200, 3, 200, 1, 0, null]]);
});

test('certainty, part by part: a drop is certain when the new value has the core and every part the reference had; a rise, the other way', () => {
  const full = 0b111; // core, curve, holdings
  // Complete values are always enough on their side.
  assert.equal(L.dropCertain(full, 0b001, full), true);
  assert.equal(L.dropCertain(full, L.PARTS_UNKNOWN, full), true);
  assert.equal(L.riseCertain(L.PARTS_UNKNOWN, full, full), true);
  // The same parts on both sides (holdings never answers for this row): comparable.
  assert.equal(L.dropCertain(0b011, 0b011, full), true);
  assert.equal(L.riseCertain(0b011, 0b011, full), true);
  // The reference had a part the new value lacks: a drop may only be that part not answering.
  assert.equal(L.dropCertain(0b101, full, full), false);
  // An unanswered core can still have read part of its value (a dropped balance read): never certain without it.
  assert.equal(L.dropCertain(0b110, 0b110, full), false);
  assert.equal(L.riseCertain(0b110, 0b110, full), false);
  // A rise is certain when the new value has no part the reference lacked.
  assert.equal(L.riseCertain(0b001, 0b011, full), true);
  assert.equal(L.riseCertain(0b101, 0b001, full), false);
  // Unknown parts are never enough on their own.
  assert.equal(L.dropCertain(L.PARTS_UNKNOWN, 0b001, full), false);
  assert.equal(L.riseCertain(0b001, L.PARTS_UNKNOWN, full), false);
  assert.deepEqual(L.missingParts(0b101, full, ['core', 'curve', 'holdings']), ['curve']);
  assert.deepEqual(L.missingParts(full, full, ['core', 'curve', 'holdings']), []);
});

test('diffRuns: incomplete values are judged part by part: a drain is alerted when the parts compare, held otherwise, and alerted anyway after HELD_ALERT_RUNS runs', () => {
  const rules = L.DEFAULT_RULES;
  const full = 0b111;
  const names = ['core', 'curve', 'holdings'];
  const at = (address: string, usd: number, parts: number, block: number) => ({ chainId: 1, address, usd, parts, block, name: 'X', match: 'clone', rank: 1 });
  const diff = (prev: Row[], cur: ReturnType<typeof at>[]) => L.diffRuns({ prev, cur, rules, full, partNames: names });
  // A: holdings never answers for it (a barren clone family): the same parts at both blocks, so the drain is certain.
  const a = diff([R(1, A, 15_400_000, 15_400_000, 0, 100, 0b011)], [at(A, 0, 0b011, 200)]);
  assert.deepEqual(
    a.alerts.map((x) => [x.kind, x.details.usd, x.details.referenceUsd, x.details.incomplete, x.details.missing, x.details.referenceIncomplete, x.details.held]),
    [['value-down', 0, 15_400_000, true, ['holdings'], true, undefined]],
  );
  assert.deepEqual([a.summary.down, a.summary.heldDown, a.summary.unsettled], [1, 0, 1]);
  assert.deepEqual(a.rows[0].slice(2), [0, 0, 0, 200, 0b011, 0, null], 'the new reference, with its parts');
  // B: complete reference; the curve adapter did not answer this time: the drop may only be that part. Held...
  const b1 = diff([R(1, B, 11_900_000, 11_900_000, 3, 100, full)], [at(B, 5_000, 0b101, 200)]);
  assert.deepEqual([b1.alerts, b1.summary.heldDown, b1.rows[0][3], b1.rows[0][7], b1.rows[0][8]], [[], 1, 11_900_000, 1, 200]);
  // ...a run at the same block is not another observation...
  const b2 = diff(b1.rows, [at(B, 5_000, 0b101, 200)]);
  assert.deepEqual([b2.alerts, b2.rows[0][7]], [[], 1]);
  // ...and the next run at another block holding it again alerts, saying so.
  const b3 = diff(b2.rows, [at(B, 5_000, 0b101, 300)]);
  assert.deepEqual(
    b3.alerts.map((x) => [x.kind, x.details.held, x.details.heldRuns, x.details.missing, x.details.referenceUsd]),
    [['value-down', true, L.HELD_ALERT_RUNS, ['curve'], 11_900_000]],
  );
  assert.deepEqual([b3.summary.heldAlerted, b3.summary.down, b3.rows[0][3], b3.rows[0][6], b3.rows[0][7]], [1, 1, 5_000, 0b101, 0]);
  // A held drop that recovers (the part answered and nothing moved) starts the count over.
  const back = diff(b1.rows, [at(B, 11_900_000, full, 300)]);
  assert.deepEqual([back.alerts, back.rows[0][7], back.rows[0][8]], [[], 0, null]);
  // C: the core did not answer (own supply unpriced) on both sides: an unanswered core may have read only part of its value.
  const c = diff([R(1, C, 2_000_000, 2_000_000, 0, 100, 0b110)], [at(C, 100, 0b110, 200)]);
  assert.deepEqual([c.alerts, c.summary.heldDown], [[], 1]);
  // D: a rise measured with a part the reference lacked only re-bases; one measured with fewer parts is certain.
  const d1 = diff([R(1, D, 10_000, 10_000, 0, 100, 0b001)], [at(D, 100_000, 0b101, 200)]);
  assert.deepEqual([d1.alerts, d1.summary.rebased, d1.rows[0][3], d1.rows[0][6]], [[], 1, 100_000, 0b101]);
  const d2 = diff([R(1, D, 10_000, 10_000, 0, 100, 0b011)], [at(D, 100_000, 0b001, 200)]);
  assert.deepEqual(
    d2.alerts.map((x) => [x.kind, x.details.incomplete, x.details.missing]),
    [['value-up', true, ['curve', 'holdings']]],
  );
});

test('diffRuns: a drop to a value without the core part (an RPC read got no answer) is never a value-down: after HELD_ALERT_RUNS runs one value-unknown alert, the reference kept', () => {
  const rules = L.DEFAULT_RULES;
  const full = 0b11; // core, holdings
  const names = ['core', 'holdings'];
  const at = (usd: number, parts: number, block: number) => [{ chainId: 1, address: A, usd, parts, block, name: 'Pool', match: 'direct', rank: 1 }];
  const diff = (prev: Row[], cur: ReturnType<typeof at>) => L.diffRuns({ prev, cur, rules, full, partNames: names });
  const ref = R(1, A, 339_672, 339_672, 3, 100, full);
  // Run 1: eth_getBalance got no answer (the core part is missing): $0 read. Held, not measured, no alert.
  const r1 = diff([ref], at(0, 0b10, 200));
  assert.deepEqual([r1.alerts, r1.summary.heldDown, r1.summary.unmeasured, r1.summary.down], [[], 1, 1, 0]);
  assert.deepEqual([r1.rows[0][3], r1.rows[0][7], r1.rows[0][4] & L.ROW_UNMEASURED, L.rowHeldOpen(r1.rows[0])], [339_672, 0, L.ROW_UNMEASURED, true], 'reference kept; the next run comes sooner');
  // The same block again is not another observation.
  const same = diff(r1.rows, at(0, 0b10, 200));
  assert.deepEqual([same.alerts, same.summary.unknown], [[], 0]);
  // Run 2 at another block, still unanswered: one value-unknown alert (never value-down), the reference still kept.
  const r2 = diff(same.rows, at(0, 0b10, 300));
  assert.deepEqual(
    r2.alerts.map((x) => [x.kind, x.details.usd, x.details.referenceUsd, x.details.missing, x.details.incomplete]),
    [['value-unknown', 0, 339_672, ['core'], true]],
  );
  assert.deepEqual([r2.summary.unknown, r2.summary.down, r2.summary.heldAlerted, r2.rows[0][3], r2.rows[0][6]], [1, 0, 0, 339_672, full], 'never re-based to the unread value');
  // Run 3, still unanswered: the streak's alert was raised already.
  const r3 = diff(r2.rows, at(0, 0b10, 400));
  assert.deepEqual([r3.alerts, r3.rows[0][4] & L.ROW_UNKNOWN_ALERTED], [[], L.ROW_UNKNOWN_ALERTED]);
  // The read answers again and nothing moved: no alert either way, and the streak is over.
  const back = diff(r3.rows, at(340_208, full, 500));
  assert.deepEqual([back.alerts, back.rows[0][4] & (L.ROW_UNMEASURED | L.ROW_UNKNOWN_ALERTED), L.rowHeldOpen(back.rows[0])], [[], 0, false]);
  // A drain confirmed by a measurement with the core part alerts as a drain, from the kept reference.
  const drained = diff(r3.rows, at(1_000, full, 500));
  assert.deepEqual(
    drained.alerts.map((x) => [x.kind, x.details.referenceUsd, x.details.usd]),
    [['value-down', 339_672, 1_000]],
  );
  // A measurement with the core part but without holdings (the reference had it) counts toward a held alert as before;
  // an unmeasured run in between neither counts nor ends the count.
  const h1 = diff([ref], at(1_000, 0b01, 200));
  const h2 = diff(h1.rows, at(0, 0b10, 300));
  const h3 = diff(h2.rows, at(1_000, 0b01, 400));
  assert.deepEqual(
    [h1.alerts.length, h2.alerts.length, h3.alerts.map((x) => [x.kind, x.details.held])],
    [0, 0, [['value-down', true]]],
  );
  // A row measured under another valuation setup is taken again only from a value with the core part.
  const stale = L.diffRuns({ prev: [ref], cur: at(0, 0b10, 200), rules, full, partNames: names, revalue: true });
  assert.deepEqual([stale.summary.revalued, stale.rows[0][3], stale.rows[0][4] & L.ROW_STALE], [0, 339_672, L.ROW_STALE]);
  const retaken = diff(stale.rows, at(5_000, full, 300));
  assert.deepEqual([retaken.alerts, retaken.summary.revalued, retaken.rows[0][3], retaken.rows[0][4] & L.ROW_STALE], [[], 1, 5_000, 0]);
  // At the reference's block, a measurement without the core part never replaces one with it.
  const sameBlock = L.diffRuns({ prev: [R(1, A, 1_000, 1_000, 0, 200, 0b01)], cur: at(9_000, 0b10, 200), rules, full, partNames: names });
  assert.deepEqual([sameBlock.alerts, sameBlock.rows[0][3], sameBlock.rows[0][6]], [[], 1_000, 0b01]);
});

test('capAlerts orders every run, not only one over the cap: new matches, value moves, unmeasured values, then rows that left', () => {
  const alerts = [
    { kind: 'gone', details: { previousUsd: 170 } },
    { kind: 'value-up', details: { usd: 8_500_000, referenceUsd: 849_000 } },
    { kind: 'value-unknown', details: { usd: 0, referenceUsd: 400_000 } },
    { kind: 'new-match', details: { usd: 510_000 } },
    { kind: 'value-down', details: { usd: 17_000, referenceUsd: 1_700_000 } },
  ];
  const { kept, dropped } = L.capAlerts(alerts);
  assert.equal(dropped, 0);
  assert.deepEqual(
    kept.map((a) => a.kind),
    ['new-match', 'value-up', 'value-down', 'value-unknown', 'gone'],
  );
});

test('diffRuns: under another valuation setup every reference is taken again, quietly; rows off the list are re-based when next seen', () => {
  const rules = L.DEFAULT_RULES;
  const prev = [R(1, A, 264_200, 264_200, 3, 100, 1), R(1, B, 0, 0, 3, 100, 1), R(1, C, 50_000, 50_000, 3, 100, 1)];
  // The adapters went away (a feature did not load): A's value came from one of them; B's core value is now known.
  const r = L.diffRuns({ prev, cur: [{ chainId: 1, address: A, usd: 0, block: 200 }, { chainId: 1, address: B, usd: 57_400, block: 200 }], rules, revalue: true, curPartial: true });
  assert.deepEqual(r.alerts, [], 'no false drain of A, no false rise of B');
  assert.deepEqual([r.summary.revalued, r.summary.carried], [2, 1]);
  assert.deepEqual(r.rows.find((x) => x[1] === A)!.slice(2, 4), [0, 0]);
  const carried = r.rows.find((x) => x[1] === C)!;
  assert.equal(carried[4] & L.ROW_STALE, L.ROW_STALE, 'C was off the list: re-based when next seen');
  const next = L.diffRuns({ prev: r.rows, cur: [{ chainId: 1, address: A, usd: 0, block: 300 }, { chainId: 1, address: B, usd: 57_400, block: 300 }, { chainId: 1, address: C, usd: 9, block: 300 }], rules });
  assert.deepEqual([next.alerts, next.summary.revalued], [[], 1]);
  assert.equal(next.rows.find((x) => x[1] === C)![4] & L.ROW_STALE, 0);
  // Membership still counts under a new setup: new and gone rows alert as ever.
  const moved = L.diffRuns({ prev: [R(1, A, 10), R(1, B, 10)], cur: [{ chainId: 1, address: A, usd: 10 }, { chainId: 1, address: D, usd: 10 }], rules, revalue: true });
  assert.deepEqual(moved.alerts.map((x) => x.kind).sort(), ['gone', 'new-match']);
});

test('diffRuns: two values at the reference block are the same on-chain state: never an alert, the better one is kept', () => {
  const rules = L.DEFAULT_RULES;
  const same = L.diffRuns({ prev: [R(1, A, 0, 0, 0, 200)], cur: cur([[A, 13_876]], 1, { block: 200 }), rules });
  assert.deepEqual([same.alerts, same.summary.sameBlock], [[], 1]);
  assert.deepEqual(same.rows[0], [1, A, 13_876, 13_876, 3, 200, 1, 0, null]);
  const worse = L.diffRuns({ prev: [R(1, A, 50_000, 50_000, 3, 200)], cur: cur([[A, 1_000]], 1, { block: 200, settled: false }), rules });
  assert.deepEqual([worse.alerts, worse.rows[0][3], worse.rows[0][4]], [[], 50_000, L.ROW_REF_SETTLED], 'a worse measurement never replaces a complete one');
  const priced = L.diffRuns({ prev: [R(1, A, 10_000, 10_000, 3, 200)], cur: cur([[A, 90_000]], 1, { block: 200 }), rules });
  assert.deepEqual(priced.alerts, [], 'nothing moved on chain: a new price source is not a value move');
});

test('diffRuns: a new row under minUsd with an incomplete value waits for a value that passes', () => {
  const rules = { ...L.DEFAULT_RULES, minUsd: 10_000 };
  const r1 = L.diffRuns({ prev: [R(1, A, 1)], cur: [...cur([[A, 1]]), ...cur([[B, 0]], 1, { settled: false })], rules });
  assert.deepEqual([r1.alerts, r1.summary.heldNew, r1.summary.belowMin], [[], 1, 0]);
  assert.equal(r1.rows.find((x) => x[1] === B)![4], L.ROW_PENDING);
  const r2 = L.diffRuns({ prev: r1.rows, cur: [...cur([[A, 1]]), ...cur([[B, 0]], 1, { settled: false })], rules });
  assert.deepEqual([r2.alerts, r2.summary.heldNew], [[], 1], 'still incomplete: still waiting');
  const r3 = L.diffRuns({ prev: r2.rows, cur: cur([[A, 1], [B, 13_876]]), rules });
  assert.deepEqual(
    r3.alerts.map((a) => [a.kind, a.address, a.details.usd, a.details.heldSinceEarlierRun]),
    [['new-match', B, 13_876, true]],
  );
  assert.equal(r3.rows.find((x) => x[1] === B)![4], 3);
  // A pending row whose complete value stays under the threshold is settled quietly; one that leaves is not "gone".
  const quiet = L.diffRuns({ prev: [R(1, A, 1), R(1, B, 0, 0, L.ROW_PENDING)], cur: cur([[A, 1], [B, 500]]), rules });
  assert.deepEqual([quiet.alerts, quiet.summary.belowMin, quiet.rows.find((x) => x[1] === B)![4]], [[], 1, 3]);
  const left = L.diffRuns({ prev: [R(1, A, 1), R(1, B, 0, 0, L.ROW_PENDING)], cur: cur([[A, 1]]), rules });
  assert.deepEqual(left.alerts, []);
});

test('diffRuns: after a partial baseline, only rows indexed since the previous run are new; the rest are taken in', () => {
  const prev = [R(1, A, 100)];
  const since = new Set([L.rowKey(1, C)]);
  const r = L.diffRuns({ prev, prevPartial: true, indexedSince: since, cur: cur([[A, 100], [B, 5_000], [C, 2_000]]), rules: L.DEFAULT_RULES });
  assert.deepEqual(
    r.alerts.map((a) => [a.kind, a.address]),
    [['new-match', C]],
  );
  assert.equal(r.summary.filled, 1, 'B may only have been missed by the partial scan');
  assert.equal(r.rows.length, 3);
  const complete = L.diffRuns({ prev, prevPartial: false, cur: cur([[A, 100], [B, 5_000]]), rules: L.DEFAULT_RULES });
  assert.deepEqual(complete.alerts.map((a) => a.kind), ['new-match'], 'after a complete baseline a missing row is new');
});

test('diffRuns: rows are keyed by (chain, address); the same address on another chain is another row', () => {
  const r = L.diffRuns({ prev: [R(1, A, 10)], cur: [...cur([[A, 10]]), ...cur([[A, 10]], 8453)], rules: L.DEFAULT_RULES });
  assert.deepEqual(
    r.alerts.map((a) => [a.kind, a.chainId]),
    [['new-match', 8453]],
  );
  const mixed = L.diffRuns({ prev: [R(1, A.toUpperCase().replace('0X', '0x'), 10)], cur: cur([[A, 10]]), rules: L.DEFAULT_RULES });
  assert.deepEqual(mixed.alerts, [], 'addresses compare in lower case');
});

test('diffRuns: near a row-limit cut nothing is alerted, and rows that dropped under the cut are carried over', () => {
  // The previous list was cut at $100: a "new" row at $90 may only have crossed the cut.
  const r1 = L.diffRuns({ prev: [R(1, A, 500)], prevCutUsd: 100, cur: cur([[A, 500], [B, 90], [C, 5_000]]), rules: L.DEFAULT_RULES });
  assert.deepEqual(
    r1.alerts.map((a) => a.address),
    [C],
  );
  assert.equal(r1.summary.suppressed, 1);
  // This list is cut (its smallest kept row is $400): B at $90 missing is not "gone", and it is kept in the baseline.
  const r2 = L.diffRuns({ prev: r1.rows, cur: cur([[C, 5_000], [A, 400]]), rules: L.DEFAULT_RULES, curTruncated: true });
  assert.deepEqual(r2.alerts, []);
  assert.equal(r2.cutUsd, 400);
  assert.ok(r2.rows.some((x) => x[1] === B), 'carried over');
  assert.equal(r2.summary.carried, 1);
  // A partial list: nothing is reported gone, every unseen row is carried over.
  const r3 = L.diffRuns({ prev: r2.rows, cur: cur([[C, 5_000]]), rules: L.DEFAULT_RULES, curPartial: true });
  assert.deepEqual(r3.alerts, []);
  assert.equal(r3.rows.length, 3);
});

test('capAlerts keeps the most important alerts first; parseRows survives junk and reads rows of earlier versions', () => {
  const alerts = [
    { kind: 'gone', details: { previousUsd: 1e9 } },
    { kind: 'new-match', details: { usd: 5 } },
    { kind: 'value-up', details: { usd: 100, referenceUsd: 10 } },
    { kind: 'new-match', details: { usd: 50 } },
  ];
  const { kept, dropped } = L.capAlerts(alerts, 3);
  assert.equal(dropped, 1);
  assert.deepEqual(
    kept.map((a) => a.kind),
    ['new-match', 'new-match', 'value-up'],
  );
  assert.equal(kept[0].details.usd, 50);
  assert.equal(L.parseRows('not json'), null);
  assert.equal(L.parseRows('{"a":1}'), null);
  assert.deepEqual(
    L.parseRows(JSON.stringify([[1, '0xAB', 5], ['x'], [2, '0xcd', 7, 3], [3, '0xef', 9, 8, 3, 77], [4, '0x12', 1, 1, 99, 'x'], [5, '0x34', 2, 2, 3, 9, 6, 1, 12], [6, '0x56', 1, 1, 0, 1, -7, -3, 'x']])),
    [
      [1, '0xab', 5, 5, 0, null, null, 0, null],
      [2, '0xcd', 7, 3, 0, null, null, 0, null],
      [3, '0xef', 9, 8, 3, 77, null, 0, null],
      [4, '0x12', 1, 1, 99 & 63, null, null, 0, null],
      [5, '0x34', 2, 2, 3, 9, 6, 1, 12],
      [6, '0x56', 1, 1, 0, 1, null, 0, null],
    ],
  );
});

test('baselines: stored with their part list and valuation setup; a bare array (an earlier version) has neither; junk is no baseline', () => {
  const rows = [R(1, A, 5, 5, 3, 9, 7, 0, null)];
  const json = L.baselineJson({ rows, parts: ['core', 'curve', 'holdings'], sig: 'rules=3;adapters=curve,holdings;prices=' });
  assert.deepEqual(L.parseBaseline(json), { rows, parts: ['core', 'curve', 'holdings'], sig: 'rules=3;adapters=curve,holdings;prices=' });
  assert.deepEqual(L.parseBaseline(JSON.stringify([[1, A, 5]])), { rows: [[1, A, 5, 5, 0, null, null, 0, null]], parts: null, sig: null });
  for (const junk of ['', 'nope', '{"v": 3, "rows": []}', '{"v": 2}', '42', 'null']) assert.equal(L.parseBaseline(junk), null, junk);
  assert.deepEqual(L.parseBaseline('{"v": 2, "parts": "core", "sig": 5, "rows": []}'), { rows: [], parts: null, sig: null }, 'a malformed part list or setup reads as unknown');
});

test('plainName: control, zero-width and bidi characters become spaces (stored names never reorder or rewrite what is around them)', () => {
  assert.equal(L.plainName('evil\u202eRTL\u009bname\u001b[31m'), 'evil RTL name [31m');
  assert.equal(L.plainName('  a\u200b\u200fb\u2066c\u2069  d\u2028e\ufeff '), 'a b c d e');
  assert.equal(L.plainName('Vyper 2023 · reentrancy'), 'Vyper 2023 · reentrancy');
  assert.equal(L.plainName('\u202e\u202d'), '');
});

test('queryKey: a query sent back in another key order is the same watch; normalizeRules null resets to the default', () => {
  const a = L.sanitizeWatchQuery({ sameCodeAs: A }).query;
  const b = L.sanitizeWatchQuery({ chains: [1], value: true, includeProxies: true, sameCodeAs: A }).query;
  assert.notEqual(JSON.stringify(a), JSON.stringify(b), 'the key order differs');
  assert.equal(L.queryKey(a), L.queryKey(b));
  assert.equal(L.queryKey(L.sanitizeWatchQuery(JSON.parse(L.queryKey(a))).query), L.queryKey(a), 'stable through a round trip');
  assert.deepEqual(L.normalizeRules({ minUsd: null, changeMinUsd: null }, { ...L.DEFAULT_RULES, minUsd: 10_000, changeMinUsd: 5 }), L.DEFAULT_RULES);
  // runnableQuery pins the chains it is given a block for (only chains of the query), the rest stay at latest.
  const pinned = L.runnableQuery({ chains: [1, 8453], compiler: '0.3.0' }, { 1: 123, 10: 9 });
  assert.deepEqual([pinned.block, pinned.blocks], ['latest', { 1: 123 }]);
  assert.equal(L.runnableQuery({ compiler: '0.3.0' }).blocks, undefined);
  assert.equal(L.backoffSec(1), 900);
  assert.equal(L.backoffSec(3), 3600);
});

test('discovery settings: off by default for every chain, merged per chain, validated', () => {
  const s = L.discoverySettings(null);
  assert.deepEqual(Object.keys(s.chains).sort(), ['1', '10', '137', '42161', '8453']);
  assert.ok(Object.values(s.chains).every((c) => c.enabled === false));
  const next = L.updateDiscoverySettings(s, { discovery: { chains: { ethereum: { enabled: true, languages: ['vyper', 'solidity'], maxFetch: '40' } } } });
  assert.deepEqual([next.chains['1'].enabled, next.chains['1'].languages, next.chains['1'].maxFetch, next.chains['1'].maxPages], [true, ['vyper', 'solidity'], 40, 2]);
  assert.equal(next.chains['8453'].enabled, false);
  for (const bad of [
    { discovery: { chains: { 1: { maxPages: 0 } } } },
    { discovery: { chains: { 1: { maxFetch: 99999 } } } },
    { discovery: { chains: { 1: { languages: ['cairo'] } } } },
    { discovery: { chains: { 1: { languages: [] } } } },
    { discovery: { chains: { 1: { enabled: 'yes' } } } },
    { discovery: { chains: { 1: { nope: 1 } } } },
    { discovery: { chains: { mars: {} } } },
    { discovery: { other: 1 } },
    { other: 1 },
    [],
  ])
    assert.throws(
      () => L.updateDiscoverySettings(s, bad),
      (e: Error & { status?: number }) => e.status === 400,
      JSON.stringify(bad),
    );
  assert.deepEqual(L.discoverySettings({ chains: { 1: { maxPages: 'garbage' } } }).chains['1'], L.normalizeDiscoveryChain(undefined), 'an unreadable stored value falls back to the defaults');
});

test('checkWebhookUrl: https only, no credentials, no private targets (unless allowed for local tests); maskUrl hides the path', () => {
  const pub = { allowPrivate: false };
  assert.equal(L.checkWebhookUrl(' https://hooks.example.org/a/b?x=1 ', pub), 'https://hooks.example.org/a/b?x=1');
  for (const bad of [
    'http://hooks.example.org/x',
    'ftp://example.org',
    'https://user:pw@example.org/',
    'https://127.0.0.1/hook',
    'https://10.1.2.3/hook',
    'https://[::1]/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/hook',
    'https://localhost./hook',
    'https://LOCALHOST./hook',
    'https://metadata.google.internal./computeMetadata/v1/',
    'https://metadata/computeMetadata/v1/',
    'https://ip6-localhost/x',
    'https://printer.local/x',
    'https://router.home.arpa/x',
    'https://hooks.example.invalid/x',
    'https://app.test/x',
    'https://example.org/#frag',
    'javascript:alert(1)',
    `https://example.org/${'a'.repeat(2001)}`,
    '',
    42,
  ])
    assert.throws(
      () => L.checkWebhookUrl(bad, pub),
      (e: Error & { status?: number }) => e.status === 400,
      String(bad).slice(0, 60),
    );
  assert.equal(L.checkWebhookUrl('http://127.0.0.1:9/hook', { allowPrivate: true }), 'http://127.0.0.1:9/hook', 'local testing only');
  assert.equal(L.webhookHost(new URL('https://Hooks.Example.org./x')), 'hooks.example.org');
  assert.equal(L.maskUrl('https://hooks.slack.com/services/T000/B000/XXXXsecretTOKEN'), 'https://hooks.slack.com/…OKEN');
  assert.equal(L.maskUrl('https://example.org/'), 'https://example.org');
  assert.equal(L.maskUrl('nope'), '(invalid URL)');
});

test('checkWebhookTarget: the name is resolved once when saved; any non-public answer, or none, is refused', async () => {
  const answers: Record<string, string[] | Error> = {
    'hooks.example.org': ['93.184.216.34'],
    'rebind.example.org': ['93.184.216.34', '10.0.0.7'],
    '127.0.0.1.nip.io': ['127.0.0.1'],
    'localtest.me': ['::1'],
    'gone.example.org': Object.assign(new Error('not found'), { code: 'ENOTFOUND' }),
  };
  const asked: string[] = [];
  W.setResolverForTests(async (host) => {
    asked.push(host);
    const a = answers[host];
    if (a instanceof Error) throw a;
    return a ?? [];
  });
  try {
    assert.equal(await W.checkWebhookTarget('https://hooks.example.org/in'), 'https://hooks.example.org/in');
    assert.equal(await W.checkWebhookTarget('https://hooks.example.org./in'), 'https://hooks.example.org./in', 'a trailing dot resolves the same name');
    for (const [url, why] of [
      ['https://rebind.example.org/in', /not on the public internet/],
      ['https://127.0.0.1.nip.io:8858/h', /not on the public internet/],
      ['https://localtest.me:8858/h', /not on the public internet/],
      ['https://gone.example.org/in', /does not resolve \(ENOTFOUND\)/],
      ['https://nothing.example.org/in', /does not resolve/],
    ] as const)
      await assert.rejects(W.checkWebhookTarget(url), (e: Error & { status?: number }) => e.status === 400 && why.test(e.message), url);
    assert.deepEqual(asked.filter((h) => h === 'hooks.example.org').length, 2, 'the trailing dot is stripped before the lookup');
    assert.equal(await W.checkWebhookTarget('https://93.184.216.34/in'), 'https://93.184.216.34/in', 'an IP literal needs no lookup');
    const n = asked.length;
    process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE = '1';
    try {
      assert.equal(await W.checkWebhookTarget('http://127.0.0.1:9/x'), 'http://127.0.0.1:9/x');
    } finally {
      delete process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE;
    }
    assert.equal(asked.length, n, 'no lookup when private targets are allowed (local testing)');
  } finally {
    W.setResolverForTests(null);
  }
});

test('webhook secrets: encrypted at rest with a key file next to the database (mode 0600), never readable from the database alone', () => {
  const s = W.newSecret();
  assert.match(s, /^whsec_[A-Za-z0-9_-]{43}$/);
  const enc = W.encryptSecret(s);
  assert.ok(!enc.includes(s) && !enc.includes(s.slice(6, 20)), 'no clear text in the stored value');
  assert.match(enc, /^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
  assert.notEqual(W.encryptSecret(s), enc, 'a fresh IV each time');
  assert.equal(W.decryptSecret(enc), s);
  const keyFile = W.keyFilePath()!;
  assert.equal(fs.realpathSync(keyFile), `${fs.realpathSync(env.dbFile)}.watch-key`);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  const parts = enc.split('.');
  const flipped = [parts[0], parts[1], parts[2], Buffer.from(Buffer.from(parts[3], 'base64url').map((b, i) => (i === 0 ? b ^ 1 : b))).toString('base64url')].join('.');
  assert.throws(() => W.decryptSecret(flipped), /unreadable secret/);
  assert.throws(() => W.decryptSecret('v2.a.b.c'), /unreadable secret/);
  // BLAST_WATCH_SECRET_KEY overrides the key file (and a value encrypted under the file key is then unreadable).
  process.env.BLAST_WATCH_SECRET_KEY = 'k'.repeat(40);
  try {
    assert.throws(() => W.decryptSecret(enc), /unreadable secret/);
    assert.equal(W.decryptSecret(W.encryptSecret(s)), s);
  } finally {
    delete process.env.BLAST_WATCH_SECRET_KEY;
  }
  process.env.BLAST_WATCH_SECRET_KEY = 'short';
  try {
    assert.throws(() => W.encryptSecret(s), /at least 32 characters/);
  } finally {
    delete process.env.BLAST_WATCH_SECRET_KEY;
  }
});

test('signing: sha256=HMAC-SHA256(secret, "<delivery id>.<timestamp>.<raw body>"), checked in constant time', () => {
  const body = JSON.stringify({ event: 'blast-radius.alerts', delivery: 'd1', alerts: [] });
  const sig = W.sign('whsec_test', 'd1', 1700000000, body);
  assert.equal(sig, `sha256=${crypto.createHmac('sha256', 'whsec_test').update(`d1.1700000000.${body}`).digest('hex')}`);
  assert.equal(W.signingString('d1', 1700000000, body), `d1.1700000000.${body}`);
  assert.ok(W.verifySignature('whsec_test', 'd1', '1700000000', body, sig));
  assert.ok(!W.verifySignature('whsec_test', 'd2', '1700000000', body, sig), 'the delivery id is signed: a replay under a fresh id fails');
  assert.ok(!W.verifySignature('whsec_test', 'd1', '1700000001', body, sig), 'the timestamp is signed');
  assert.ok(!W.verifySignature('whsec_test', 'd1', '1700000000', `${body} `, sig), 'so is every byte of the body');
  assert.ok(!W.verifySignature('other', 'd1', '1700000000', body, sig));
  assert.ok(!W.verifySignature('whsec_test', 'd1', '1700000000', body, 'sha256=00'));
});

test('webhook URLs: encrypted at rest under their own AAD (a URL never decrypts as a secret)', () => {
  const url = 'https://hooks.slack.com/services/T000/B000/SECRETPATHTOKEN123';
  const enc = W.encryptUrl(url);
  assert.ok(!enc.includes('SECRETPATHTOKEN123'));
  assert.equal(W.decryptUrl(enc), url);
  assert.throws(() => W.decryptSecret(enc), /unreadable secret/);
  assert.throws(() => W.decryptUrl(W.encryptSecret('whsec_x')), /unreadable webhook URL/);
});
