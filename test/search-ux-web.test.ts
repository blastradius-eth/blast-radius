/**
 * The search-ux browser module's pure helpers (web/features/search-ux/logic.js), run under Node: which part of an
 * input autocomplete edits and how a pick is written back, regex escaping, shortcut sequences, number formats and the
 * value waterfall. Also checks the module files follow the web rules that can be checked statically.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const logicUrl = new URL('../web/features/search-ux/logic.js', import.meta.url);
const L = await import(String(logicUrl));
const webDir = fileURLToPath(new URL('../web/features/', import.meta.url));

test('tokenAt: the part of the value a suggestion replaces, per kind of input', () => {
  assert.deepEqual(L.tokenAt('whole', '  vy:nonre '), { start: 0, end: 11, text: 'vy:nonre' });
  // compiler ranges: the version under the caret, after an operator
  const v = '0.2.15 || 0.2.1';
  assert.deepEqual(L.tokenAt('compiler', v, v.length), { start: 10, end: 15, text: '0.2.1' });
  assert.deepEqual(L.tokenAt('compiler', '>=0.8', 5), { start: 2, end: 5, text: '0.8' });
  assert.deepEqual(L.tokenAt('compiler', '0.2.15 || 0.3', 3), { start: 0, end: 6, text: '0.2' }, 'caret inside the first version');
  assert.deepEqual(L.tokenAt('compiler', '0.2.15 ', 7), { start: 7, end: 7, text: '' });
  // inherits: one entry per line, alternatives with |
  const inh = 'ERC2771Context|ERC2771ContextUpgradeable\nMulti';
  assert.deepEqual(L.tokenAt('inherits', inh, inh.length), { start: 41, end: 46, text: 'Multi' });
  assert.deepEqual(L.tokenAt('inherits', 'A|Mul', 5), { start: 2, end: 5, text: 'Mul' });
  assert.deepEqual(L.tokenAt('inherits', 'A| Mul', 6), { start: 3, end: 6, text: 'Mul' });
  // name regex: only while it is a plain prefix
  assert.deepEqual(L.tokenAt('regex-name', '^Curve'), { start: 0, end: 6, text: 'Curve' });
  assert.equal(L.tokenAt('regex-name', '^Curve.*Pool').text, null);
});

test('applySuggestion writes the pick back where the token was', () => {
  assert.deepEqual(L.applySuggestion('compiler', '0.2.15 || 0.2.1', 15, '0.2.16'), { value: '0.2.15 || 0.2.16', caret: 16 });
  assert.deepEqual(L.applySuggestion('compiler', '>=0.8 <0.8.2', 5, '0.8.0'), { value: '>=0.8.0 <0.8.2', caret: 7 });
  assert.deepEqual(L.applySuggestion('inherits', 'ERC2771Context|ERC27\nMulticall', 20, 'ERC2771ContextUpgradeable'), {
    value: 'ERC2771Context|ERC2771ContextUpgradeable\nMulticall',
    caret: 40,
  });
  assert.deepEqual(L.applySuggestion('whole', 'utils/Multi', 11, 'utils/Multicall.sol'), { value: 'utils/Multicall.sol', caret: 19 });
  assert.deepEqual(L.applySuggestion('regex-name', '^Curve', 6, 'Curve.fi DAI/USDC (c+)'), { value: '^Curve\\.fi DAI\\/USDC \\(c\\+\\)$', caret: 29 });
  const re = new RegExp(L.insertionFor('regex-name', 'a.b*c[d]'));
  assert.ok(re.test('a.b*c[d]') && !re.test('aXb*c[d]'), 'names become exact, anchored, escaped patterns');
});

test('createSequencer: single keys, g-sequences, timeouts and restarts', () => {
  const s = L.createSequencer();
  assert.equal(s.feed('j', 0), 'next-row');
  assert.equal(s.feed('g', 0), 'pending');
  assert.equal(s.feed('r', 100), 'go:runs');
  assert.equal(s.feed('g', 1000), 'pending');
  assert.equal(s.feed('s', 5000), null, 'a sequence expires');
  assert.equal(s.feed('g', 6000), 'pending');
  assert.equal(s.feed('j', 6100), 'next-row', 'an abandoned sequence starts over with the new key');
  assert.equal(s.feed('q', 6200), null);
  assert.equal(s.feed('?', 6300), 'help');
  assert.equal(s.feed('Escape', 6400), 'close');
  const actions = new Set(L.SHORTCUTS.map((x: { action: string }) => x.action));
  for (const a of ['focus-search', 'go:search', 'go:index', 'go:runs', 'next-row', 'prev-row', 'open-row', 'toggle-row', 'help', 'close']) assert.ok(actions.has(a), a);
});

test('keyDecision: shortcuts never act behind a modal, and Shift only refuses letters', () => {
  const key = (k: string, mods: Record<string, boolean> = {}) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, altGraph: false, isComposing: false, defaultPrevented: false, ...mods });
  const calm = { overlayOpen: false, modalOpen: false, inDialog: false, drawerOpen: false, suggestionsOpen: false, typing: false, ownRow: false };
  const at = (over: Record<string, boolean>) => ({ ...calm, ...over });
  for (const k of ['j', 'g', '/', '?', 'x', 'o', 'Escape']) assert.equal(L.keyDecision(key(k), calm), 'feed', k);

  // Any modal up (the Save dialog, another feature's <dialog>, the contract drawer), or focus inside a dialog:
  // g s/i/r/v/h must not navigate the page underneath and j/k/x/o must not act on the inert rows behind it.
  for (const k of ['g', 'r', 'j', 'k', 'x', 'o', '/', '?']) {
    assert.equal(L.keyDecision(key(k), at({ modalOpen: true })), 'ignore', `${k} with a modal open`);
    assert.equal(L.keyDecision(key(k), at({ inDialog: true })), 'ignore', `${k} with focus in a dialog`);
    assert.equal(L.keyDecision(key(k), at({ drawerOpen: true })), 'ignore', `${k} with the drawer open`);
  }
  assert.equal(L.keyDecision(key('j'), at({ suggestionsOpen: true })), 'ignore');
  assert.equal(L.keyDecision(key('j'), at({ typing: true })), 'ignore');

  // Our own '?' list: only '?' acts (it closes it); the dialog handles Escape and Tab.
  assert.equal(L.keyDecision(key('?', { shiftKey: true }), at({ overlayOpen: true })), 'toggle-help');
  assert.equal(L.keyDecision(key('g'), at({ overlayOpen: true })), 'ignore');

  // '/' needs Shift on German, Swiss, Nordic, Spanish and Italian layouts (Shift+7) and on French AZERTY (Shift+:).
  assert.equal(L.keyDecision(key('/', { shiftKey: true }), calm), 'feed', 'a shifted / still focuses the form');
  assert.equal(L.keyDecision(key('?', { shiftKey: true }), calm), 'feed');
  assert.equal(L.keyDecision(key('J', { shiftKey: true }), calm), 'ignore', 'Shift+J is not j');
  assert.equal(L.keyDecision(key('Shift', { shiftKey: true }), calm), 'ignore', 'Shift on its own does nothing (and keeps a g sequence alive)');
  // AltGr types / or ? on some layouts and is reported as Ctrl+Alt; real Ctrl, Alt or Meta chords are the browser's.
  assert.equal(L.keyDecision(key('/', { ctrlKey: true, altKey: true, altGraph: true }), calm), 'feed');
  for (const mod of ['ctrlKey', 'altKey', 'metaKey']) assert.equal(L.keyDecision(key('k', { [mod]: true }), calm), 'ignore', mod);
  assert.equal(L.keyDecision(key('k', { metaKey: true, altGraph: true }), calm), 'ignore', 'Meta is never AltGr');

  assert.equal(L.keyDecision(key('j', { isComposing: true }), calm), 'ignore');
  assert.equal(L.keyDecision(key('j', { defaultPrevented: true }), calm), 'ignore');
  assert.equal(L.keyDecision(key('Enter'), calm), 'ignore', 'Enter belongs to the focused link or button');
  assert.equal(L.keyDecision(key('Enter'), at({ ownRow: true })), 'feed', '... except on our own rows');
  assert.equal(L.keyDecision(null, calm), 'ignore');

  // The sequencer sees lower-case letters with Caps Lock on, and punctuation as typed.
  assert.equal(L.shortcutKey(key('G')), 'g');
  assert.equal(L.shortcutKey(key('/', { shiftKey: true })), '/');
  assert.equal(L.shortcutKey(key('Escape')), 'Escape');
});

test('number formats and the value waterfall', () => {
  const usd = (n: number) => `$${Math.round(n)}`;
  assert.equal(L.signedUsd(1500, usd), '+$1500');
  assert.equal(L.signedUsd(-20, usd), '−$20');
  assert.equal(L.signedUsd(0.2, usd), '$0');
  assert.equal(L.signedPct(-98), '−98%');
  assert.equal(L.signedPct(2.44), '+2.4%');
  assert.equal(L.signedPct(null), 'new');
  const steps = L.waterfall({ aUsd: 100, bUsd: 60, removedUsd: 10, commonLostUsd: 50, commonGainedUsd: 5, addedUsd: 15 });
  assert.deepEqual(
    steps.map((x: { id: string; offset: number; width: number }) => [x.id, Math.round(x.offset), Math.round(x.width)]),
    [
      ['a', 0, 100],
      ['removed', 90, 10],
      ['lost', 40, 50],
      ['gained', 40, 5],
      ['added', 45, 15],
      ['b', 0, 60],
    ],
  );
  for (const x of L.waterfall({})) assert.ok(x.width >= 0 && x.width <= 100 && x.offset >= 0 && x.offset <= 100);
});

test('the browser files follow the CSP and naming rules', () => {
  const files = ['search-ux.js', 'search-ux.css', ...fs.readdirSync(`${webDir}search-ux`).map((f) => `search-ux/${f}`)];
  for (const f of files) {
    const src = fs.readFileSync(`${webDir}${f}`, 'utf8');
    assert.doesNotMatch(src, /\son[a-z]+=["']/i, `${f}: no inline event handlers`);
    assert.doesNotMatch(src, /style=["']/i, `${f}: no inline styles`);
    assert.doesNotMatch(src, /\binnerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, `${f}: markup only through setHTML(html\`\`)`);
    assert.doesNotMatch(src, /\braw\(/, `${f}: no raw() on anything`);
    assert.doesNotMatch(src, /https?:\/\/(?!www\.w3\.org)/, `${f}: no third-party hosts`);
    if (f.endsWith('.js')) for (const m of src.matchAll(/from '([^']+)'/g)) assert.match(m[1], /^(\.\.\/lib\.js|\.\.\/\.\.\/lib\.js|\.\/[\w./-]+\.js)$/, `${f} imports ${m[1]}`);
  }
  const entry = fs.readFileSync(`${webDir}search-ux.js`, 'utf8');
  for (const m of entry.matchAll(/id: '([^']+)'/g)) assert.match(m[1], /^search-ux[:-]/, `registry id ${m[1]} is named after the feature`);
  // The core's search view runs a share link (unless the tab already shows that very result), and only fills the form
  // for a load-only one (searchHref(q, { run: false }), #/search?q=…&run=0). Each link says which it is: "Open in
  // search" only loads (Saved, Runs and Compare: opening a saved 733-row search that ran at once took 306 s of
  // valuations), "Run in search" runs (the help page's examples). Run now / Run again post the query themselves.
  const views = fs.readFileSync(`${webDir}search-ux/views.js`, 'utf8');
  const links = [...views.matchAll(/<a\b[^>]*href="\$\{searchHref\(([^>]*?)\)\}"[^>]*>([^<]*)</g)].map((m) => ({ args: m[1], text: m[2].trim() }));
  assert.ok(links.length >= 2, 'the check sees the search links');
  for (const l of links) assert.equal(l.text, /\{ run: false \}/.test(l.args) ? 'Open in search' : 'Run in search', `a search link (${l.args}) says "${l.text}"`);
  assert.ok(links.some((l) => l.text === 'Open in search'), 'there is a load-only link');
  assert.ok((views.match(/\$\{openInSearch\(/g) ?? []).length >= 3, 'Saved, Runs and Compare link through openInSearch (load-only)');
  assert.doesNotMatch(views, /Use “Run in search” to index/, 'the 404 advice names the link the page has');
  assert.match(views, /api\('\/api\/query', \{ method: 'POST'/, 'Run now posts the query itself');
});

test('the value waterfall keeps what one run did not value apart, and still ends at B', () => {
  const steps = L.waterfall({ aUsd: 161, bUsd: 218.1, removedUsd: 1, commonLostUsd: 0, commonGainedUsd: 0, addedUsd: 0, valuedOnlyInBUsd: 58.1, valuedOnlyInAUsd: 0 });
  assert.deepEqual(
    steps.map((x: { id: string; kind: string }) => [x.id, x.kind]),
    [
      ['a', 'total'],
      ['removed', 'down'],
      ['lost', 'down'],
      ['gained', 'up'],
      ['added', 'up'],
      ['valuedB', 'cover'],
      ['b', 'total'],
    ],
    'only the coverage step that is not zero',
  );
  const vb = steps.find((x: { id: string }) => x.id === 'valuedB');
  assert.equal(Math.round(vb.offset + vb.width), 100, 'the last step reaches B, the largest total');
  assert.equal(L.waterfall({ aUsd: 1, bUsd: 1 }).length, 6, 'no coverage steps when nothing was left out');
});

test('row labels read the badges apart from the contract name', () => {
  assert.equal(L.rowText({ name: 'Vyper_contract', badges: ['exploited', 'no contact'], addr: '0xd8b712d29381748db89c36bca0138d7c75866ddf', val: '$51.7M' }), 'Vyper_contract (exploited, no contact) 0xd8b7…6ddf, $51.7M');
  assert.equal(L.rowText({ name: '  ', badges: [' ', 'implementation'], addr: '0x4e6b' }), 'Unverified contract (implementation) 0x4e6b');
  assert.equal(L.rowText({}), 'Unverified contract');
  const sc = fs.readFileSync(`${webDir}search-ux/shortcuts.js`, 'utf8');
  assert.match(sc, /filter\(\(n\) => n\.nodeType === Node\.TEXT_NODE\)/, "the name's own text nodes, without the nested badges");
  assert.doesNotMatch(sc, /querySelector\('\.name'\)\?\.textContent/, 'never the whole .name text (it glues the badges to the name)');
});

test('the row cursor scrolls rows out from under sticky headers; Save search gives focus back to its button', () => {
  const sc = fs.readFileSync(`${webDir}search-ux/shortcuts.js`, 'utf8');
  assert.match(sc, /\n  r\.focus\(\{ preventScroll: true \}\);\n  reveal\(r\);/, 'moveCursor reveals the row');
  assert.match(sc, /if \(pos === 'sticky' \|\| pos === 'fixed'\) return p\.getBoundingClientRect\(\)\.bottom;/);
  const entry = fs.readFileSync(`${webDir}search-ux.js`, 'utf8');
  assert.match(entry, /await openSaveDialog\([\s\S]*?\} finally \{[\s\S]*?setTimeout\(\(\) => \{[\s\S]*?\$\('\[data-action="search-ux:save"\]'\)\?\.focus\(\);/, 'focus returns to Save search after the dialog');
  assert.match(entry, /if \(at && at !== document\.body && at !== document\.documentElement\) return;/, 'unless focus went somewhere on purpose');
});

test('the Search column of the Saved and Runs tables keeps a readable width on phones', () => {
  const css = fs.readFileSync(`${webDir}search-ux.css`, 'utf8');
  const rule = css.match(/\.sux-sumcell \{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /min-width: 14rem/);
  assert.match(rule, /overflow-wrap: break-word/);
  assert.doesNotMatch(rule, /overflow-wrap: anywhere/, 'anywhere lets automatic table layout squeeze the column to a few characters');
});

test('search-ux buttons stay focusable while their work runs (busy, not disabled)', () => {
  const views = fs.readFileSync(`${webDir}search-ux/views.js`, 'utf8');
  assert.doesNotMatch(views, /\.disabled = (true|false)/);
  assert.match(views, /if \(isBusy\(button\)\) return null;/, 'Run now / Run again ignore a second press');
  assert.match(views, /if \(isBusy\(btn\)\) return;/, 'the Save dialog does too');
});
