// cases (browser): what can be checked without a browser (the module imports ../lib.js, which needs one). Live
// regions: the case page's sections are not live regions (a re-render would read whole blocks aloud), they are
// aria-busy while they load, and one short status sentence reports filter and paging changes; the nav badge says what
// its number counts. The live behavior is checked in the browser (docs/features/cases.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const js = fs.readFileSync(new URL('../web/features/cases.js', import.meta.url), 'utf8');

test('no section of the case page is a live region; they are busy while loading; a short status says what changed', () => {
  assert.doesNotMatch(js, /id="cases-head"[^>]*aria-live/);
  for (const id of ['cases-head', 'cases-metrics', 'cases-targets', 'cases-logsec']) assert.match(js, new RegExp(`<section id="${id}"[^>]*aria-busy="true"`), id);
  const live = [...js.matchAll(/aria-live="polite"/g)].length;
  assert.equal(live, 1, 'only the one-line status is live');
  assert.match(js, /<p class="sr-only" id="cases-status" role="status" aria-live="polite"><\/p>/);
  assert.match(js, /function busy\(P, on\)/);
});

test('the nav badge says what its number counts; the public-link toast and the Embargo column follow disclosure', () => {
  assert.match(js, /registerNavBadge\(\{[\s\S]*?label: \(n\) => `\$\{plural\(Number\(n\) \|\| 0, 'target'\)\} still new in open cases`/);
  assert.match(js, /disclosed \? 'Public log link copied: it shows the full log/);
  assert.match(js, /x\.disclosedAt\s*\?\s*html`disclosed \$\{relTime\(x\.disclosedAt\)\}/);
});

test('the targets table shows current contacts with their scope, what is pending, and a Refresh contacts button', () => {
  assert.match(js, /function contactsCell\(snap\)/);
  assert.match(js, /x\.scope === 'contract' \? html`<span class="faint small" title="\$\{DECLARED_TITLE\}">declared:<\/span> `/);
  assert.match(js, /id="cases-contacts-refresh"/);
  assert.match(js, /pathFor\(P\.id, '\/contacts\/refresh'\)/);
});

test('buttons stay focusable while their request runs (busy + aria-disabled), focus comes back after a redraw, and stacked contact links are 24px targets', () => {
  assert.doesNotMatch(js, /\.disabled = (true|false)/, 'never disabled during a request: keyboard focus would drop to the page');
  assert.match(js, /if \(!btn \|\| btn\.disabled \|\| isBusy\(btn\)\) return;/, 'a busy button ignores presses');
  assert.match(js, /\$\('#cases-revalue', P\.el\)\?\.focus\(\)/, '"Revalue now" gets focus back once the case is redrawn');
  const css = fs.readFileSync(new URL('../web/features/cases.css', import.meta.url), 'utf8');
  assert.match(css, /\.cases-contacts > div \{ min-height: 24px;/);
});
