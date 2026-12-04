/**
 * The watch browser module: its pure helpers (web/features/watch/logic.js) under Node, and the web rules that can be
 * checked statically in watch.js and watch.css (no inline handlers or styles, markup only through html``, imports
 * only lib.js and its own files, ids named after the feature, colors only through the theme variables).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const L = await import(String(new URL('../web/features/watch/logic.js', import.meta.url)));
const dir = fileURLToPath(new URL('../web/features/', import.meta.url));
const js = fs.readFileSync(`${dir}watch.js`, 'utf8');
const logicJs = fs.readFileSync(`${dir}watch/logic.js`, 'utf8');
const css = fs.readFileSync(`${dir}watch.css`, 'utf8');

test('intervals and form values', () => {
  assert.equal(L.formatInterval(21600), '6h');
  assert.equal(L.formatInterval(5400), '1h30m');
  assert.deepEqual(
    L.intervalChoices(21600).map((c: { sec: number }) => c.sec),
    [300, 900, 3600, 21600, 43200, 86400, 604800],
  );
  const custom = L.intervalChoices(7200);
  assert.ok(custom.some((c: { sec: number; label: string }) => c.sec === 7200 && c.label === 'every 2h'), 'an interval set through the API stays selectable');
  assert.equal(L.parseUsdInput(''), null);
  assert.equal(L.parseUsdInput('$1,000'), 1000);
  assert.equal(L.parseUsdInput('2.5k'), 2500);
  assert.equal(L.parseUsdInput('3M'), 3e6);
  assert.ok(Number.isNaN(L.parseUsdInput('lots')));
  assert.equal(L.parsePctInput(''), undefined);
  assert.equal(L.parsePctInput('off'), null);
  assert.equal(L.parsePctInput('25%'), 25);
  assert.ok(Number.isNaN(L.parsePctInput('x')));
});

test('watchBody: the POST /api/watch/lists body, or a message for the form', () => {
  assert.deepEqual(L.watchBody({ name: ' Pools ', interval: '21600', minUsd: '10k', changePct: '', query: { compiler: '0.3.0' }, webhookIds: ['2', 'x'], enabled: true, runNow: true }), {
    body: { name: 'Pools', interval: 21600, rules: { minUsd: 10000 }, query: { compiler: '0.3.0' }, webhookIds: [2], enabled: true, runNow: true },
  });
  assert.deepEqual(L.watchBody({ name: 'x', interval: 3600, minUsd: '', changePct: 'off' }).body.rules, { changePct: null });
  // Editing: an empty field means what its label says ("empty: any", "empty: 50"), so clearing it really clears it.
  assert.deepEqual(L.watchBody({ name: 'x', interval: 3600, minUsd: '', changePct: '', edit: true }).body.rules, { minUsd: 0, changePct: 50 });
  assert.deepEqual(L.watchBody({ name: 'x', interval: 3600, minUsd: '5k', changePct: 'off', edit: true }).body.rules, { minUsd: 5000, changePct: null });
  assert.deepEqual(L.watchBody({ name: 'x', interval: 3600, minUsd: '', changePct: '' }).body.rules, {}, 'creating: the server defaults apply');
  assert.match(L.watchBody({ name: '', interval: 3600 }).error, /name/);
  assert.match(L.watchBody({ name: 'x', interval: 60 }).error, /5 minutes/);
  assert.match(L.watchBody({ name: 'x', interval: 3600, minUsd: 'lots' }).error, /dollar/);
  assert.match(L.watchBody({ name: 'x', interval: 3600, changePct: '0.5' }).error, /percentage/);
  assert.deepEqual(L.parseQueryText('{"compiler": "0.3.0"}'), { query: { compiler: '0.3.0' } });
  assert.match(L.parseQueryText('[1]').error, /JSON object/);
  assert.match(L.parseQueryText('{nope').error, /not valid JSON/);
  assert.equal(L.defaultName({ label: 'Vyper 2023' }), 'Vyper 2023');
  assert.equal(L.defaultName({ language: 'vyper', compiler: '0.3.0' }), 'vyper · 0.3.0');
  // A label from a shared link: bidi overrides and controls never reach the name field (the server's rule, plainName).
  assert.equal(L.defaultName({ label: 'recheck \u202eevil label\u009b\u200f' }), 'recheck evil label');
  assert.equal(L.plainName('a\u2066b\u2069\u2028c\ufeff'), 'a b c');
  assert.equal(L.defaultName({ label: '\u202e', compiler: '0.3.0' }), '0.3.0', 'a label of controls only is no label');
});

test('alert text, run changes and links', () => {
  assert.equal(L.alertText({ kind: 'new-match', details: { usd: 46_500_000, match: 'clone' } }), 'New deployment running the watched code, $46.5M at risk (clone)');
  assert.equal(L.alertText({ kind: 'value-up', details: { usd: 25_000, referenceUsd: 10_000, changePct: 150 } }), 'Value up: $10.0k → $25.0k (+150%)');
  assert.equal(L.alertText({ kind: 'value-down', details: { usd: 1, referenceUsd: 0, changePct: null } }), 'Value down: $0 → $1 (from $0)');
  assert.equal(L.alertText({ kind: 'gone', details: { previousUsd: 5000 } }), 'No longer on the list (it held $5.0k)');
  assert.match(L.alertText({ kind: 'discovery', details: { newVerified: 2, newChildren: 3, fetched: 4, etherscanCalls: 5 } }), /^5 new deployments found \(2 verified, 3 factory children\), 4 indexed, 5 Etherscan calls$/);
  assert.equal(L.alertText({ kind: 'error', details: { message: 'rpc down', failures: 3 } }), 'The run failed (3 times in a row): rpc down');
  assert.equal(L.runChanges({ new: 2, gone: 1 }, 'ok'), '2 new, 1 gone');
  assert.equal(L.runChanges({}, 'ok'), 'no changes');
  assert.equal(L.runChanges({}, 'baseline'), 'baseline set');
  assert.equal(L.runChanges({ baselinePartial: true }, 'baseline'), 'baseline set (partial list)');
  assert.match(L.runChanges({}, 'superseded'), /query changed/);
  assert.equal(L.runHeld({ unsettled: 3, heldDown: 1, heldNew: 2, filled: 4 }), '3 values incomplete · 1 drop held · 2 new matches wait for a complete value · 4 taken in (the previous list was partial)');
  assert.equal(L.runHeld({ new: 2, passes: 1 }), '');
  assert.equal(
    L.runHeld({ passes: 3, unsettled: 1, heldDown: 2, heldAlerted: 1, revalued: 5, setupChange: 'valuation adapters removed: holdings' }),
    '3 passes · 1 value incomplete · 2 drops held · 1 held drop alerted (runs in a row) · 5 values re-based: valuation adapters removed: holdings',
  );
  assert.equal(
    L.alertText({ kind: 'value-down', details: { usd: 100, referenceUsd: 2_000_000, changePct: -100, held: true, heldRuns: 2, missing: ['holdings'] } }),
    'Value down: $2.0M → $100 (-100%); still lower after 2 runs in a row with incomplete values (no answer from: holdings): check it',
  );
  assert.equal(
    L.alertText({ kind: 'value-down', details: { usd: 0, referenceUsd: 15_400_000, changePct: -100, incomplete: true, missing: ['holdings', 'curve'] } }),
    'Value down: $15.4M → $0 (-100%); measured with incomplete values (no answer from: holdings, curve)',
  );
  // Discovery items: a named contract shows its name, then its address; an unnamed one its address once.
  const sh = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  const X = `0x${'04'.repeat(20)}`;
  assert.deepEqual(L.discoveryLabel({ address: X, name: 'CurveStableSwapNG' }, sh), { label: 'CurveStableSwapNG', address: true });
  assert.deepEqual(L.discoveryLabel({ address: X, name: '' }, sh), { label: sh(X), address: false });
  assert.deepEqual(L.discoveryLabel({ address: X, name: null }, sh), { label: sh(X), address: false });
  assert.deepEqual(L.discoveryLabel({ address: X, name: '\u202e' }, sh), { label: sh(X), address: false }, 'a name of controls only is no name');
  assert.equal(L.optionLabel('x'.repeat(120)).length, 40);
  assert.equal(L.optionLabel('short'), 'short');
  assert.equal(L.compareHref('0123456789abcdef', 'fedcba9876543210'), '#/search-ux-compare/0123456789abcdef/fedcba9876543210');
  assert.equal(L.compareHref('0123456789abcdef', '0123456789abcdef'), null, 'the same list: nothing to compare');
  assert.equal(L.compareHref(null, 'fedcba9876543210'), null);
  assert.equal(L.compareHref('../../x', 'fedcba9876543210'), null);
  assert.equal(L.commitmentPath('0123456789abcdef', '.csv'), '/api/commitments/0123456789abcdef.csv');
  assert.equal(L.commitmentPath('javascript:alert(1)'), null);
});

test('alerts view URL state round-trips, and junk in the URL is ignored', () => {
  const f = L.readFilters(new URLSearchParams('unread=1&kind=gone&watch=12&page=3'));
  assert.deepEqual(f, { unread: true, kind: 'gone', watch: '12', page: 3 });
  assert.equal(L.filtersQuery(f), '?unread=1&kind=gone&watch=12&page=3');
  assert.equal(L.alertsPath(f, 50), '/api/watch/alerts?limit=50&offset=100&unread=1&kind=gone&watch=12');
  assert.deepEqual(L.readFilters(new URLSearchParams('kind=<script>&watch=1;drop&page=-1')), { unread: false, kind: '', watch: '', page: 1 });
  assert.equal(L.filtersQuery({ unread: false, kind: '', watch: '', page: 1 }), '');
});

test('static rules: no inline handlers or styles, markup only through html``, own ids, own imports', () => {
  for (const [name, src] of [
    ['watch.js', js],
    ['watch/logic.js', logicJs],
  ] as const) {
    assert.doesNotMatch(src, /\son[a-z]+\s*=\s*["'$]/i, `${name}: no on…= attributes`);
    assert.doesNotMatch(src, /\sstyle\s*=\s*["'$]/i, `${name}: no style attributes`);
    assert.doesNotMatch(src, /\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|document\.write/, `${name}: markup only through setHTML(html\`\`)`);
    assert.doesNotMatch(src, /\beval\(|new Function\(|setTimeout\(\s*['"`]/, `${name}: no code from strings`);
    assert.doesNotMatch(src, /\braw\(/, `${name}: no raw()`);
    assert.doesNotMatch(src, /fetch\(\s*['"`]https?:/, `${name}: same-origin calls only`);
  }
  const imports = [...js.matchAll(/^import[\s\S]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['../lib.js', './watch/logic.js']);
  assert.doesNotMatch(logicJs, /^import /m, 'the helpers are pure');
  for (const m of js.matchAll(/register(?:View|NavBadge|ResultAction|DrawerSection|RowBadge|ResultColumn|SearchField)\(\{\s*id:\s*'([^']+)'/g)) assert.match(m[1], /^watch(?:[:-]|$)/, m[1]);
  assert.match(js, /registerView\(\{ id: 'watch',/);
  assert.match(js, /registerView\(\{ id: 'watch-alerts',/);
  assert.match(js, /registerNavBadge\(\{\s*id: 'watch:unread',\s*viewId: 'watch-alerts'/);
  assert.match(js, /registerResultAction\(\{\s*id: 'watch:watch-search',[\s\S]*?label: 'Watch this search'/);
  // Registrations happen at module top level (not inside functions).
  for (const m of js.matchAll(/^([ \t]*)register[A-Z]\w*\(/gm)) assert.equal(m[1], '', 'top level');
});

test('static rules: the stylesheet uses the theme variables (light and dark), no hard-coded text colors', () => {
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, 'no hex colors');
  for (const m of css.matchAll(/(?:^|[;{\s])(color|background|border-color)\s*:\s*([^;]+);/g)) {
    const v = m[2].trim();
    // Theme variables everywhere; the one exception is the dialog scrim, a translucent dark wash in both themes.
    assert.ok(/var\(--|transparent|none|inherit|currentColor/.test(v) || (m[1] === 'background' && /^rgb\([\d ]+\/ \d+%\)$/.test(v)), `${m[1]}: ${v}`);
  }
  // The dialog dims the page with the app-wide backdrop (style.css), the same for every modal.
  assert.match(fs.readFileSync(new URL('../web/style.css', import.meta.url), 'utf8'), /^dialog::backdrop \{ background: rgb\(10 12 18 \/ 45%\); \}$/m);
  assert.match(css, /prefers-reduced-motion/);
});

test('discovery card helpers: errors and notes of the last run, the source of each listing, Run now with the row’s budgets', () => {
  assert.equal(L.discoveryLastRun(null), null);
  const last = L.discoveryLastRun({
    newAddresses: 0,
    fetched: 0,
    etherscanCalls: 0,
    newest: [],
    listingFailed: true,
    errors: ['newest vyper (Blockscout): Blockscout for Base answers API clients with a bot challenge', 'factory 0x…: no key'],
    notes: [],
  });
  assert.deepEqual([last.counts, last.failed, last.errors.length, last.errors[0]], ['0 new · 0 fetched · 0 calls', true, 2, 'newest vyper (Blockscout): Blockscout for Base answers API clients with a bot challenge']);
  const viaSourcify = L.discoveryLastRun({ newAddresses: 3, fetched: 1, etherscanCalls: 1, newest: [{ via: 'sourcify' }], errors: [], notes: ['newest vyper (Blockscout): refused'] });
  assert.equal(viaSourcify.counts, '3 new · 1 fetched · 1 calls · via Sourcify');
  assert.deepEqual(viaSourcify.notes, ['newest vyper (Blockscout): refused']);
  assert.equal(L.discoveryVia({ via: 'sourcify' }), 'newly verified (Sourcify)');
  assert.equal(L.discoveryVia({ via: 'factory' }), 'factory child');
  assert.equal(L.discoveryVia({ via: 'blockscout' }), 'newly verified');
  // Run now sends what the row shows, saved or not.
  assert.deepEqual(L.discoveryRunParams(1, { languages: ['vyper'], maxPages: 1, maxFactories: 0, maxFetch: 0, maxEtherscanCalls: 0 }), {
    chainId: 1,
    trigger: 'manual',
    language: 'vyper',
    maxPages: 1,
    maxFactories: 0,
    maxFetch: 0,
    maxEtherscanCalls: 0,
  });
  assert.deepEqual(L.discoveryRunParams(8453, { languages: ['vyper', 'solidity'], maxPages: Number.NaN }), { chainId: 8453, trigger: 'manual', languages: ['vyper', 'solidity'] });
});

test('alert text: a value that could not be measured, and discovery that could not list a chain', () => {
  assert.ok(L.ALERT_KINDS.includes('value-unknown'));
  assert.equal(L.KIND_LABELS['value-unknown'], 'Value unknown');
  assert.equal(
    L.alertText({ kind: 'value-unknown', details: { usd: 0, referenceUsd: 339_672, runs: 2, missing: ['core'] } }),
    'Value could not be measured 2 runs in a row (no answer from: core): it was $339.7k, only $0 could be read. Not a drain until a complete reading shows one: check it',
  );
  assert.equal(
    L.alertText({ kind: 'error', details: { discovery: true, message: 'Discovery on Base (8453) could not list new contracts: no source', failures: 3 } }),
    'Discovery on Base (8453) could not list new contracts: no source (3 runs in a row)',
  );
  assert.match(L.alertText({ kind: 'discovery', details: { newVerified: 2, newChildren: 0, sources: ['sourcify'] } }), /2 verified \(listed by Sourcify: every language\)/);
  assert.equal(L.runHeld({ heldDown: 2, unmeasured: 1, unknown: 1 }), '2 drops held (1 not measured: no answer for the core’s reads) · 1 value could not be measured (alerted)');
  assert.equal(L.runHeld({ staleChains: [{ chainId: 1, block: 26600128, reason: 'HTTP 503' }] }), 'chain 1: head unreadable, values reused from block 26600128 (may be hours old)');
});

test('watch.js keeps keyboard focus: no button is disabled while its request runs (busy + aria-disabled), row buttons name their item', () => {
  assert.doesNotMatch(js, /\.disabled = true/, 'no control disabled during a request');
  assert.match(js, /aria-label="\$\{`Run now: \$\{w\.name\}`\}"/);
  assert.match(js, /aria-label="\$\{`Delete: \$\{h\.name\}`\}"/);
  assert.match(js, /aria-label="\$\{`Run now: \$\{nm\} discovery`\}"/);
  assert.match(js, /closest\('a\[data-leave\]'\)\) d\.close\(\)/, 'an in-app link in the dialog closes it first');
});
