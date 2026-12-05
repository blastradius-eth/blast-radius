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

// With a background computation (the server counts a large index in a worker thread): nobody waits for an expensive
// value after the first one. The call that finds it due starts the background count and answers with the kept value,
// as does every call until the new one arrives.
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

test('changeAwareMemo background: a due expensive value is counted off-thread; callers get the kept value until it arrives', async () => {
  let key = 'a';
  let t = 0;
  let runs = 0;
  const started: ReturnType<typeof deferred<{ value: number; ms: number }>>[] = [];
  const counts = changeAwareMemo(
    () => {
      t += 1_000;
      return ++runs;
    },
    {
      key: () => key,
      now: () => t,
      background: () => {
        const d = deferred<{ value: number; ms: number }>();
        started.push(d);
        return d.promise;
      },
    },
  );
  assert.equal(counts(), 1, 'the first value is computed here, whatever it costs');
  assert.equal(counts.lastMs(), 1_000);
  key = 'b';
  t += 19_999;
  assert.equal(counts(), 1, 'changed, but kept for 20 times its cost');
  assert.equal(started.length, 0);
  t += 1;
  assert.equal(counts(), 1, 'due: the kept value at once, and a background count starts');
  assert.equal(started.length, 1);
  assert.equal(counts.refreshing(), true);
  key = 'c';
  t += 60_000;
  assert.equal(counts(), 1, 'a minute later, still counting: the kept value, and no second count');
  assert.equal(started.length, 1);
  assert.equal(runs, 1, 'never computed here meanwhile');
  started[0].resolve({ value: 42, ms: 1_200 });
  await started[0].promise;
  await new Promise((r) => setImmediate(r));
  assert.equal(counts.refreshing(), false);
  assert.equal(counts.lastMs(), 1_200, 'how long the background count itself took');
  key = 'b';
  assert.equal(counts(), 42, 'kept under the key read when the count started');
  key = 'c';
  assert.equal(counts(), 42, 'changed since that count started, but it arrived just now: kept for 20 times its cost');
  t += 24_000;
  assert.equal(counts(), 42, 'due again: still the kept value');
  assert.equal(started.length, 2, 'and the next background count');
});

test('changeAwareMemo background: a failed count is computed here until retryMs has passed; null means "not now"', async () => {
  let key = 'a';
  let t = 0;
  let runs = 0;
  let available = true;
  let calls = 0;
  let fail: ReturnType<typeof deferred<{ value: number; ms: number }>> | null = null;
  const counts = changeAwareMemo(
    () => {
      t += 500;
      return ++runs;
    },
    {
      key: () => key,
      now: () => t,
      retryMs: 60_000,
      background: () => {
        calls++;
        if (!available) return null;
        fail = deferred();
        return fail.promise;
      },
    },
  );
  assert.equal(counts(), 1);
  key = 'b';
  t += 10_000;
  assert.equal(counts(), 1, 'due: background count started');
  fail!.reject(new Error('worker exited'));
  await fail!.promise.catch(() => {});
  await new Promise((r) => setImmediate(r));
  key = 'c';
  assert.equal(counts(), 2, 'still due, and the background just failed: computed here, as without a background');
  assert.equal(calls, 1);
  key = 'd';
  t += 10_000;
  assert.equal(counts(), 3, 'due again within a minute of the failure: computed here again');
  assert.equal(calls, 1);
  key = 'e';
  t += 60_000;
  assert.equal(counts(), 3, 'a minute after the failure the background is tried again');
  assert.equal(calls, 2);
  fail!.resolve({ value: 7, ms: 600 });
  await new Promise((r) => setImmediate(r));
  assert.equal(counts(), 7);
  available = false;
  key = 'f';
  t += 12_000;
  assert.equal(counts(), 4, 'the background cannot run now (null): computed here');
  assert.equal(calls, 3);
});

test('changeAwareMemo background: a cheap value never goes to the background', () => {
  let key = 'a';
  let calls = 0;
  let runs = 0;
  const counts = changeAwareMemo(() => ++runs, {
    key: () => key,
    background: () => {
      calls++;
      return null;
    },
  });
  for (const k of ['a', 'b', 'c']) {
    key = k;
    counts();
  }
  assert.equal(runs, 3, 'counted at once, here, on every change');
  assert.equal(calls, 0);
});

test('changeAwareMemo background: one that throws (no thread for a worker) counts here, and is not tried again for retryMs', () => {
  let key = 'a';
  let t = 0;
  let runs = 0;
  let calls = 0;
  const counts = changeAwareMemo(
    () => {
      t += 500;
      return ++runs;
    },
    {
      key: () => key,
      now: () => t,
      retryMs: 60_000,
      background: () => {
        calls++;
        throw new Error('ERR_WORKER_INIT_FAILED');
      },
    },
  );
  assert.equal(counts(), 1);
  key = 'b';
  t += 10_000;
  assert.equal(counts(), 2, 'due, the background threw: computed here, no exception for the caller');
  assert.equal(calls, 1);
  assert.equal(counts.refreshing(), false);
  key = 'c';
  t += 10_000;
  assert.equal(counts(), 3, 'due again within retryMs: computed here without trying the background');
  assert.equal(calls, 1);
  key = 'd';
  t += 60_000;
  assert.equal(counts(), 4, 'after retryMs it is tried again (and throws again)');
  assert.equal(calls, 2);
});

test('changeAwareMemo refresh(): a timer starts the background count once the value is due and old enough; never counts here', async () => {
  let key = 'a';
  let t = 0;
  let runs = 0;
  const started: ReturnType<typeof deferred<{ value: number; ms: number }>>[] = [];
  const counts = changeAwareMemo(
    () => {
      t += 1_000;
      return ++runs;
    },
    {
      key: () => key,
      now: () => t,
      background: () => {
        const d = deferred<{ value: number; ms: number }>();
        started.push(d);
        return d.promise;
      },
    },
  );
  assert.equal(counts.refresh(60_000), false, 'nothing kept yet: nothing to refresh');
  assert.equal(counts(), 1);
  t += 120_000;
  assert.equal(counts.refresh(60_000), false, 'old, but the index did not change');
  key = 'b';
  t = 1_000 + 30_000;
  assert.equal(counts.refresh(60_000), false, 'changed and due (20 s), but not a minute old yet');
  t = 1_000 + 60_000;
  assert.equal(counts.refresh(60_000), true, 'a minute old and changed: the background count starts');
  assert.equal(started.length, 1);
  assert.equal(counts.refresh(60_000), false, 'one at a time');
  assert.equal(counts(), 1, 'a reader meanwhile gets the kept value at once');
  started[0].resolve({ value: 9, ms: 900 });
  await new Promise((r) => setImmediate(r));
  assert.equal(counts(), 9, 'a reader after a quiet spell gets counts from at most about a minute ago');
  assert.equal(runs, 1, 'the timer never counted on this thread');
});

test('changeAwareMemo refresh(): nothing to do for a cheap value, or without a background', () => {
  let key = 'a';
  let t = 0;
  const cheap = changeAwareMemo(() => 1, { key: () => key, now: () => t, background: () => Promise.resolve({ value: 2, ms: 1 }) });
  cheap();
  key = 'b';
  t += 600_000;
  assert.equal(cheap.refresh(60_000), false, 'cheap: the next reader counts at once anyway');
  let tt = 0;
  const none = changeAwareMemo(
    () => {
      tt += 1_000;
      return 1;
    },
    { key: () => key, now: () => tt },
  );
  none();
  key = 'c';
  tt += 600_000;
  assert.equal(none.refresh(60_000), false, 'no background: never counts from a timer');
});
