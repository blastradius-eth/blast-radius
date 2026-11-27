/**
 * The controls browser module's pure helpers (web/features/controls/logic.js), run under Node: the compact row view
 * (from the server's flat shape, a full tree, or a failed read), the triage roll-up and its CSV rows, and the
 * backdrop test of the triage dialog. Also checks the module files follow the web rules that can be checked
 * statically.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const L = await import(String(new URL('../web/features/controls/logic.js', import.meta.url)));
const webDir = fileURLToPath(new URL('../web/features/', import.meta.url));

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const SAFE = A(0x5a1);
const TL = A(0x7101);

/** The flat shape the server's enricher writes (src/features/controls/view.ts). */
const flat = (over: Record<string, unknown> = {}) => ({
  summary: 'Safe 3/5',
  ownerKind: 'safe',
  controller: SAFE,
  controllerKind: 'safe',
  controllerText: 'Safe 3/5',
  paused: false,
  killed: null,
  pausable: true,
  upgradeable: false,
  asOfBlock: 100,
  ...over,
});

test('rowOf: the flat shape as is, a full tree reduced to it, a failed read, nothing', () => {
  assert.deepEqual(L.rowOf(flat()), flat());
  const tree = {
    summary: 'Timelock 48h -> Safe 4/7',
    ownerKind: 'timelock',
    owner: { address: TL, kind: 'timelock', role: 'owner()', delaySec: 172800, controllers: [{ address: SAFE, kind: 'safe', role: 'PROPOSER_ROLE', threshold: 4, ownersTotal: 7 }] },
    admin: null,
    accessControl: null,
    proxyAdmin: null,
    factoryAdmin: null,
    paused: null,
    killed: true,
    pausable: false,
    killable: true,
    upgradeable: false,
    asOfBlock: 7,
  };
  assert.deepEqual(L.rowOf(tree), {
    summary: 'Timelock 48h -> Safe 4/7',
    ownerKind: 'timelock',
    controller: TL,
    controllerKind: 'timelock',
    controllerText: 'Timelock 48h -> Safe 4/7',
    paused: null,
    killed: true,
    pausable: true,
    upgradeable: false,
    asOfBlock: 7,
  });
  const roleAdmin = { ...tree, owner: null, accessControl: { count: 1, admins: [{ address: A(0xa1), kind: 'eoa', role: 'DEFAULT_ADMIN_ROLE' }] } };
  assert.equal(L.rowOf(roleAdmin).controller, A(0xa1), 'a DEFAULT_ADMIN_ROLE holder controls it');
  const failed = L.rowOf({ summary: 'Could not be read', error: 'header not found', asOfBlock: 5 });
  assert.equal(failed.error, 'header not found');
  assert.equal(L.kindOf(failed), 'unread');
  assert.equal(L.rowOf(null), null);
  assert.equal(L.rowOf([1]), null);
  assert.equal(L.kindOf(flat({ ownerKind: 'evil' })), 'unread', 'an unknown kind is not trusted');
});

test('triage: value by kind, rows not read (or failed) counted apart, controllers by value', () => {
  const rows = [
    { rank: 1, chainId: 1, address: A(1), name: '=cmd()', totalUsd: 1000, extras: { controls: flat() } },
    { rank: 2, chainId: 1, address: A(2), name: 'b', totalUsd: 500, extras: { controls: flat({ killed: true, pausable: true }) } },
    { rank: 3, chainId: 1, address: A(3), name: 'c', totalUsd: 300, extras: { controls: flat({ summary: 'Kill switch, holder unknown', ownerKind: 'unknown', controller: null, controllerKind: null, controllerText: null }) } },
    { rank: 4, chainId: 1, address: A(4), name: 'd', totalUsd: 200, extras: {} },
    { rank: 5, chainId: 1, address: A(5), name: 'e', totalUsd: 100, extras: { controls: { summary: 'Could not be read', error: 'x' } } },
  ];
  const t = L.triage(rows);
  assert.equal(t.total, 2100);
  assert.deepEqual(
    t.buckets.map((b: { kind: string; rows: number; usd: number; paused: number }) => [b.kind, b.rows, b.usd, b.paused]),
    [
      ['safe', 2, 1500, 1],
      ['unknown', 1, 300, 0],
      ['unread', 2, 300, 0],
    ],
  );
  assert.deepEqual(
    t.top.map((x: { address: string; rows: number; usd: number; text: string }) => [x.address, x.rows, x.usd, x.text]),
    [[SAFE, 2, 1500, 'Safe 3/5']],
  );
  assert.deepEqual(
    L.unreadRows(rows).map((r: { rank: number }) => r.rank),
    [4, 5],
    'rows without controls and rows whose read failed are read again',
  );
  const csv = L.csvRows(rows);
  assert.equal(csv.length, rows.length);
  assert.equal(csv[0].length, L.CSV_HEAD.length);
  assert.deepEqual(csv[0].slice(0, 10), [1, 1, A(1), '=cmd()', '1000.00', 'safe', 'Safe 3/5', SAFE, 'safe', 'Safe 3/5']);
  assert.deepEqual(csv[4].slice(5), ['unread', 'Could not be read', null, null, null, null, null, null, null, null, 'x']);
});

test('describe and fmtDelay: controllers in a few words; generic names are not shown', () => {
  assert.equal(L.describe({ kind: 'safe', threshold: 3, ownersTotal: 5 }), 'Safe 3/5');
  assert.equal(L.describe({ kind: 'timelock', delaySec: 172800 }), 'Timelock 48h');
  assert.equal(L.describe({ kind: 'eoa', delegate: A(7) }), 'EOA (7702)');
  assert.equal(L.describe({ kind: 'contract', name: 'Vyper_contract', address: A(0xc0) }), 'Contract 0x0000…00c0');
  assert.equal(L.describe({ kind: 'contract', label: 'ProxyAdmin', address: A(0xc0) }), 'ProxyAdmin 0x0000…00c0');
  assert.equal(L.fmtDelay(4.5 * 86400), '4.5d');
});

test('outsideBox: only a click beyond the dialog box is on the backdrop (its padding is inside)', () => {
  const rect = { left: 100, right: 900, top: 50, bottom: 650 };
  assert.equal(L.outsideBox(rect, 110, 60), false, '10 px inside the left edge: the padding');
  assert.equal(L.outsideBox(rect, 500, 300), false);
  assert.equal(L.outsideBox(rect, 99, 300), true);
  assert.equal(L.outsideBox(rect, 500, 651), true);
});

test('the browser files follow the CSP and naming rules', () => {
  const files = ['controls.js', 'controls.css', ...fs.readdirSync(`${webDir}controls`).map((f) => `controls/${f}`)];
  for (const f of files) {
    const src = fs.readFileSync(`${webDir}${f}`, 'utf8');
    assert.doesNotMatch(src, /\son[a-z]+=["']/i, `${f}: no inline event handlers`);
    assert.doesNotMatch(src, /style=["']/i, `${f}: no inline styles`);
    assert.doesNotMatch(src, /\binnerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, `${f}: markup only through setHTML(html\`\`)`);
    assert.doesNotMatch(src, /\braw\(/, `${f}: no raw()`);
    assert.doesNotMatch(src, /\bfetch\(/, `${f}: the server only through api()`);
    for (const m of src.matchAll(/https?:\/\/[^\s'"`<>)]+/g)) assert.match(m[0], /^https:\/\/app\.safe\.global\/home\?safe=/, `${f}: the only outside link is the Safe app (${m[0]})`);
    if (f.endsWith('.js')) for (const m of src.matchAll(/from '([^']+)'/g)) assert.match(m[1], /^(\.\.\/lib\.js|\.\/controls\/[\w.-]+\.js)$/, `${f} imports ${m[1]}`);
  }
  assert.doesNotMatch(fs.readFileSync(`${webDir}controls/logic.js`, 'utf8'), /\bimport\b|\bdocument\b|\bwindow\b/, 'logic.js is pure');
  const entry = fs.readFileSync(`${webDir}controls.js`, 'utf8');
  for (const m of entry.matchAll(/\bid: '([^']+)'/g)) assert.match(m[1], /^controls:/, `registry id ${m[1]} is named after the feature`);
  for (const m of entry.matchAll(/name="([^"$]+)/g)) assert.match(m[1], /^(controls-|ctl-)/, `input ${m[1]} is named after the feature`);
  // The triage dialog: no in-app links (they would open the drawer under the modal), and the backdrop test by geometry.
  assert.match(entry, /outsideBox\(dlg\.getBoundingClientRect\(\), e\.clientX, e\.clientY\)/);
  assert.doesNotMatch(entry, /if \(!b && e\.target === dlg\)/);
});

test('statusLine: one short sentence after a read the user asked for', () => {
  const fmt = (n: unknown) => Number(n).toLocaleString('en-US');
  assert.equal(L.statusLine({ summary: 'Safe 3/5', latest: true, asOfBlock: 26496017, pausable: true, upgradeable: false }, fmt), 'Control read now (block 26,496,017): Safe 3/5, pausable.');
  assert.equal(L.statusLine({ summary: 'EOA owner', latest: false, asOfBlock: 17802130, killed: true, killable: true, upgradeable: true }, fmt), 'Control read at block 17,802,130: EOA owner, killed, pausable, upgradeable.');
  assert.equal(L.statusLine({ summary: 'Renounced', latest: false, asOfBlock: 5 }), 'Control read at block 5: Renounced.');
  assert.equal(L.statusLine(null), '');
});

test('refreshOutcome: a refresh job that ended done but read nothing is a failure, with the chain\'s error', () => {
  // Job 7a880337afce4002 (controls:refresh) of the integration check: done, nothing probed, the read failed.
  const failed = { probed: 0, failed: 1, chains: { '1': { probed: 0, failed: 1, asOfBlock: null, error: 'rpc request on chain 1 failed: HTTP 429' } } };
  assert.deepEqual(L.refreshOutcome(failed, 1), { ok: false, error: 'rpc request on chain 1 failed: HTTP 429' });
  assert.deepEqual(L.refreshOutcome({ probed: 0, failed: 1, chains: { '1': { probed: 0, failed: 1, asOfBlock: null, error: null } } }, 1), { ok: false, error: 'the read failed' });
  assert.deepEqual(L.refreshOutcome({ probed: 0, failed: 0, chains: {} }, 1), { ok: false, error: 'nothing was read' });
  assert.deepEqual(L.refreshOutcome(null, 1), { ok: false, error: 'nothing was read' });
  assert.deepEqual(L.refreshOutcome({ probed: 1, failed: 0, chains: { '1': { probed: 1, failed: 0, asOfBlock: 26496749, error: null } } }, 1), { ok: true, error: null });
  // The drawer checks it before it toasts success, and says what is on screen instead.
  const entry = fs.readFileSync(`${webDir}controls.js`, 'utf8');
  assert.match(entry, /const outcome = refreshOutcome\(done\.result, chainId\);/);
  assert.match(entry, /Could not read control again: \$\{outcome\.error\}\$\{c \? `; showing the cached read from block \$\{num\(c\.asOfBlock\)\}` : ''\}\./);
  assert.ok(entry.indexOf('if (!outcome.ok)') < entry.indexOf("replace(/^Control read/, 'Control read again')"), 'success is toasted only when the address was read');
});

test('the drawer section is not a live region: reads the user asks for are announced in one sentence', () => {
  const entry = fs.readFileSync(`${webDir}controls.js`, 'utf8');
  assert.doesNotMatch(entry, /aria-live/, 'no live region around the control tree (opening the drawer would read it all aloud)');
  assert.match(entry, /class="ctl-body" aria-busy="true"/, 'the body is busy while it loads');
  assert.match(entry, /<p class="sr-only" role="status" data-ctl-status><\/p>/, 'a status line of its own');
  assert.match(entry, /say\(statusLine\(c, num\)\)/, 'what a read returned is said once, through the status line');
  // Only reads the user asked for speak: the first load when the drawer opens does not.
  assert.match(entry, /\n    load\(\);\n  \},\n\}\);/, 'the initial load is silent');
  for (const how of ["addEventListener('click', () => load({ announce: true }))", "load({ announce: true });", "r.value === 'latest' && load({ announce: true })"]) assert.ok(entry.includes(how), how);
});

test('explorer links next to in-app links are 24 x 24 px tap targets (WCAG 2.5.8)', () => {
  const css = fs.readFileSync(`${webDir}controls.css`, 'utf8');
  const rule = css.match(/\.ctl-ext \{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /min-width: 24px/);
  assert.match(rule, /min-height: 24px/);
  assert.match(rule, /display: inline-flex/);
  assert.match(rule, /margin-left: 4px/, 'with the space before it, at least 8 px from the address link');
});

test('buttons stay focusable while their work runs (busy, not disabled: a disabled button drops keyboard focus)', () => {
  const entry = fs.readFileSync(`${webDir}controls.js`, 'utf8');
  assert.doesNotMatch(entry, /\.disabled = (true|false)/);
  assert.match(entry, /if \(isBusy\(btn\)\) return;\n      const b = at\(\);/, 'Refresh ignores presses while busy');
  assert.match(entry, /if \(isBusy\(b\)\) return;\n          setBusy\(b, true\);/, 'so does Read them now');
});

test('triage "Read them now": the toast says what the refresh jobs read (an error with the cause when nothing was)', () => {
  assert.deepEqual(L.probeToast({ filled: 0, asked: 19, errors: ['Ethereum: rpc request on chain 1 failed: fetch failed (bad port)'] }), {
    msg: 'Could not read control: Ethereum: rpc request on chain 1 failed: fetch failed (bad port)',
    kind: 'error',
  });
  assert.deepEqual(L.probeToast({ filled: 0, asked: 5, errors: [] }), { msg: 'Could not read control: nothing was read', kind: 'error' });
  assert.deepEqual(L.probeToast({ filled: 3, asked: 5, errors: ['Ethereum: the read failed'] }), { msg: 'Read control for 3 of 5 rows (Ethereum: the read failed)', kind: 'info' });
  assert.deepEqual(L.probeToast({ filled: 5, asked: 5, errors: [] }), { msg: 'Read control for 5 rows', kind: 'ok' });
  const entry = fs.readFileSync(`${webDir}controls.js`, 'utf8');
  assert.match(entry, /const note = probeToast\(got\);\s+toast\(note\.msg, \{ kind: note\.kind \}\);/);
  assert.doesNotMatch(entry, /toast\(`Read control for \$\{plural\(n, 'row'\)\}`, \{ kind: 'ok' \}\)/, 'no unconditional success toast');
});

test('the "Not read" kind chip uses a text token (readable in both themes), dashed to tell it from "Other contract"', () => {
  const css = fs.readFileSync(`${webDir}controls.css`, 'utf8');
  assert.match(css, /\.ctl-k-unread \{ --ctl: var\(--muted\); \}/);
  assert.match(css, /\.ctl-kind\.ctl-k-unread \{ border-style: dashed;/);
  assert.match(css, /\.ctl-bar span\.ctl-k-unread \{ background: var\(--border-strong\); \}/, 'the bar fill keeps the quiet colour');
  assert.doesNotMatch(css, /\.ctl-k-unread \{ --ctl: var\(--border-strong\); \}/);
});
