import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO, prepareEnv } from './helpers.ts';

// The Replays page (web/views/replays.js), DOM-free parts. Its own process: importing the view registers it, which the
// toolkit tests (web-lib.test.ts) must not see.
const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const replays: any = await import(pathToFileURL(path.join(REPO, 'web', 'views', 'replays.js')).href);

const text = (frag: { s: string }) =>
  String(frag.s)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

test("the Replays page labels the first run's time and every run's time at the block, never the last run's as the time to the list", () => {
  // The Vyper broader query settled in 12 runs over 1,399 s, the first taking 284 s: the page said "37.6 s" (the last).
  assert.equal(
    text(replays.timeStat({ queryMs: 37_628, firstRunMs: 284_012, totalMs: 1_398_600, passes: 12 })),
    'Time to the list 284.0 s first run, from a pre-built index all 12 runs at the block: 1398.6 s',
  );
  assert.equal(text(replays.timeStat({ queryMs: 1_200, firstRunMs: 1_200, totalMs: 1_250, passes: 1 })), 'Time to the list 1.2 s first run, from a pre-built index');
  assert.equal(text(replays.timeStat({ queryMs: 36_716 })), 'Time to the list 36.7 s from a pre-built index', 'a report from before firstRunMs: its one figure');
  assert.equal(text(replays.timeStat({ queryMs: 33_800, passes: 12 })), 'Time to the list 33.8 s from a pre-built index (the last of 12 runs)', 'said for what it is');
});

test('a value that may be higher says why: incomplete values, or what a bounded adapter did not get to', () => {
  assert.equal(replays.valueCaveat({ pending: 0, bounded: { holdings: 1_123 }, valued: 2_401 }), 'A bounded valuation adapter is not waited for: holdings did not get to 1,123 of 2,401 deployments.');
  assert.match(replays.valueCaveat({ pending: 12, bounded: {} }), /^Some values were incomplete when the replay was recorded \(a read, a price or an adapter did not answer\)\.$/);
  assert.equal(replays.valueCaveat({ settled: false }), 'Some values were incomplete when the replay was recorded.', 'an older report that only says it was not settled');
});

test("the second figure is worded as the value at risk: 'may be higher' when only a bounded adapter left gaps, 'not settled' otherwise", () => {
  const base = { broadLabel: 'broader signature (any @nonreentrant)', broad: { deployments: 9_737, totalUsd: 1_234_000_000 } };
  const title = (frag: { s: string }) => /title="([^"]*)"/.exec(String(frag.s))?.[1] ?? null;
  // Only holdings (bounded) left deployments out: the figure may be higher, but nothing the runs wait for is missing.
  const bounded = replays.broadFigure({ ...base, broadSettled: false, broadPending: 0, broadBounded: { holdings: 4_077 }, broadValued: 9_737 });
  assert.equal(text(bounded), 'broader signature (any @nonreentrant): $1.23B (may be higher: bounded adapter coverage)');
  assert.equal(title(bounded), 'A bounded valuation adapter is not waited for: holdings did not get to 4,077 of 9,737 deployments.');
  // Parts the runs wait for are still missing (the bounded gaps said too).
  const pending = replays.broadFigure({ ...base, broadSettled: false, broadPending: 12, broadBounded: { holdings: 4_077 }, broadValued: 9_737 });
  assert.equal(text(pending), 'broader signature (any @nonreentrant): $1.23B (values not settled: it may be higher)');
  assert.match(title(pending) ?? '', /^Some values were incomplete when the replay was recorded .* holdings did not get to 4,077 of 9,737 deployments\.$/);
  // A report stored before broadPending/broadBounded: it only says it was not settled.
  const older = replays.broadFigure({ ...base, broadSettled: false });
  assert.equal(text(older), 'broader signature (any @nonreentrant): $1.23B (values not settled: it may be higher)');
  assert.equal(title(older), 'Some values were incomplete when the replay was recorded.');
  // Settled: no caveat; the same-code query of a report stored before broadLabel is named after it.
  assert.equal(text(replays.broadFigure({ ...base, broadSettled: true })), 'broader signature (any @nonreentrant): $1.23B');
  assert.equal(text(replays.broadFigure({ id: 'erc2771-multicall-2023', broad: { totalUsd: 500 } })), 'same code as the TIME token: $500');
  // The value at risk uses the same words.
  assert.deepEqual(
    [replays.caveatLabel(0, { holdings: 1 }), replays.caveatLabel(3, { holdings: 1 }), replays.caveatLabel(undefined, undefined)],
    ['may be higher: bounded adapter coverage', 'values not settled: it may be higher', 'values not settled: it may be higher'],
  );
});
