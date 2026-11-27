/**
 * The drawer's Code panel (web/features/bytecode/decompiled.js) after its second review: "Try again with more time"
 * only where the server would give more (its pure statusHtml under Node), and static checks of the panel's wiring
 * (it needs a DOM, which the tests do not have; the behaviour itself was checked in a browser): a ?code= link to a
 * closed panel shows the view it asks for, a detached viewer's place is never saved, the place is kept as the reader
 * moves and across the decompiled view's own lookup, a ?code= link followed again is honoured, and a double-click on
 * a line opens it in Chromium too.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const W = await import(String(new URL('../web/features/bytecode/decompiled.js', import.meta.url)));
const js = fs.readFileSync(fileURLToPath(new URL('../web/features/bytecode/decompiled.js', import.meta.url)), 'utf8');
const ADDRESS = `0x${'ab'.repeat(20)}`;

const cut = (o: Record<string, unknown> = {}) => ({
  language: 'vyper',
  complete: false,
  timedOut: true,
  stoppedBy: 'time',
  functions: [{ selector: '0x1', kind: 'public', name: 'f', entry: 1, startLine: 1, endLine: 1, analyzed: false }],
  storage: [],
  events: [],
  warnings: [],
  reasons: ['deadline reached'],
  ...o,
});

test('"Try again with more time" only for a run that had less than the server gives a request (30 s)', () => {
  assert.equal(W.MORE_TIME_MS, 30_000, "the route's one longer level");
  const short = String(W.statusHtml('decompiled', cut({ timeoutMs: 8000 }), ADDRESS));
  assert.match(short, /data-bc-more>Try again with more time</);
  assert.match(short, new RegExp(`bytecode decompile ${ADDRESS} --timeout 60000`));
  // a run that had 30 s already: the server gives no more, so only the CLI command
  const max = String(W.statusHtml('decompiled', cut({ timeoutMs: 30_000 }), ADDRESS));
  assert.doesNotMatch(max, /data-bc-more/);
  assert.match(max, /It had 30 s already, and the server gives a request no more/);
  assert.match(max, new RegExp(`bytecode decompile ${ADDRESS} --timeout 60000</code> gives it 60 s`));
  // a server whose own limit is a minute: the command gives more than that
  assert.match(String(W.statusHtml('decompiled', cut({ timeoutMs: 60_000 }), ADDRESS)), /--timeout 120000<\/code> gives it 120 s/);
  // the step budget grows with the time limit too
  assert.doesNotMatch(String(W.statusHtml('decompiled', cut({ timedOut: false, stoppedBy: 'steps', timeoutMs: 30_000 }), ADDRESS)), /data-bc-more/);
  // an answer without timeoutMs (an older server): offered, as before
  assert.match(String(W.statusHtml('decompiled', cut(), ADDRESS)), /data-bc-more/);
  // the button asks for that level
  assert.match(js, /void show\('decompiled', null, \{ fresh: true, timeoutMs: MORE_TIME_MS \}\);/);
});

test('a ?code= link (or a followed Decompiled link) to a closed panel that still holds a view shows the view it asks for', () => {
  // the toggle event loads a view into an empty panel only, so openOn loads it itself when the panel holds one
  const openOn = /const openOn = \(tab\) => \{[\s\S]*?\n {2}\};/.exec(js)?.[0] ?? '';
  assert.match(openOn, /const load = box\.open \|\| host\.childElementCount > 0;\s*box\.open = true;\s*if \(load\) void show\(tab\);/);
});

test("the place of a view is saved only while its viewer is in the page, as the reader moves, and before the lookup re-mounts it", () => {
  // a loading line or an error replaced the viewer: its detached scroller reads 0, and the find box is gone
  assert.match(js, /const savePlace = \(\) => \{[^}]*if \(!view \|\| !shown \|\| !view\.scroller\.isConnected\) return;/);
  // kept as the reader scrolls, selects, folds and finds: a redraw of the section starts a new panel from it
  assert.match(js, /for \(const type of \['scroll', 'click', 'keydown', 'input'\]\) host\.addEventListener\(type, keep, \{ capture: true, passive: true \}\);/);
  // the decompiled view's "Look up unknown names": the place first, and only while that view is still on screen
  assert.match(js, /if \(shown\?\.tab === 'decompiled' && view\?\.scroller\.isConnected\) \{\s*savePlace\(\);\s*mount\('decompiled', fresh\);/);
});

test('a ?code= link followed again in the same page load is honoured when its contract is drawn', () => {
  const onHash = /window\.addEventListener\('hashchange', \(\) => \{[\s\S]*?\n {2}\}\);/.exec(js)?.[0] ?? '';
  assert.match(onHash, /if \(link && codeTabFromHash\(location\.hash, link\[1\], link\[2\]\)\) hashHonoured\.delete\(keyOf\(link\[1\], link\[2\]\)\);/);
  // the key the section honours a link under is the one the listener drops
  assert.match(js, /const pk = keyOf\(chainId, address\);/);
  assert.match(js, /const fromHash = hashHonoured\.has\(pk\) \? null : codeTabFromHash\(location\.hash, chainId, address\);/);
});

test('a double-click on a line opens it on its second click: the first redraws the rows, and Chromium then sends no dblclick', () => {
  const onClick = /win\.addEventListener\('click', \(e\) => \{[\s\S]*?\n {2}\}\);/.exec(js)?.[0] ?? '';
  assert.match(onClick, /select\(i, \{ scroll: false \}\);[\s\S]*if \(e\.detail === 2\) hooks\.onActivate\?\.\(i\);/);
  // where the browser does send one (Firefox, Safari), a dblclick listener would open the line a second time
  assert.doesNotMatch(js, /addEventListener\('dblclick'/);
});
