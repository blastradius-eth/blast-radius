import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeAwareMemo } from '../src/util/memo.ts';

// The index counts behind GET /api/chains and /api/stats: kept while the database is unchanged, computed again once it
// changed, and served a little stale only while computing them is expensive (a clock that moves on its own).

test('changeAwareMemo: kept while nothing changed; a cheap value is computed again as soon as something did', () => {
  let key = 'a';
  let t = 0;
  let runs = 0;
  const counts = changeAwareMemo(() => ++runs, { key: () => key, now: () => t });
  assert.equal(counts(), 1);
  t += 3_600_000;
  assert.equal(counts(), 1, 'an hour later, nothing changed: not computed again');
  key = 'b';
  assert.equal(counts(), 2, 'changed, and computing is cheap: at once');
});

test('changeAwareMemo: an expensive value is served stale for about 20 times its cost, never longer than 30 s', () => {
  let key = 'a';
  let t = 0;
  let cost = 800;
  let runs = 0;
  const counts = changeAwareMemo(
    () => {
      t += cost;
      return ++runs;
    },
    { key: () => key, now: () => t },
  );
  assert.equal(counts.lastMs(), null, 'nothing computed yet');
  assert.equal(counts(), 1, 'took 800 ms: may be up to 16 s old');
  assert.equal(counts.lastMs(), 800);
  key = 'b';
  t += 15_999;
  assert.equal(counts(), 1, 'changed 16 s ago at most: the kept value');
  t += 1;
  assert.equal(counts(), 2, 'older than 16 s: computed again');
  key = 'c';
  cost = 5_000;
  t += 16_000;
  assert.equal(counts(), 3, 'computed again, this time in 5 s');
  key = 'd';
  t += 29_999;
  assert.equal(counts(), 3, 'kept for up to 30 s, not 100 s');
  assert.equal(counts.lastMs(), 5_000, 'a kept answer still tells how long counting takes');
  t += 1;
  assert.equal(counts(), 4);
  cost = 199;
  key = 'e';
  t += 30_000;
  assert.equal(counts(), 5);
  key = 'f';
  assert.equal(counts(), 6, 'under 200 ms: never served stale');
});

test('changeAwareMemo: a computation that throws keeps nothing, and the next call tries again', () => {
  let fail = true;
  let runs = 0;
  const counts = changeAwareMemo(
    () => {
      if (fail) throw new Error('database is locked');
      return ++runs;
    },
    { key: () => 'k' },
  );
  assert.throws(counts, /database is locked/);
  fail = false;
  assert.equal(counts(), 1);
  assert.equal(counts(), 1);
});
