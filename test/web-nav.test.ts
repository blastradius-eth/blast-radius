import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO } from './helpers.ts';

// The app shell's nav, a sidebar from 1100 px and a menu below that (the old top nav scrolled sideways): a view names
// its section of the nav (group) and its icon, both checked when it registers; every view in web/ with a nav link
// names a known section and icon; the shell markup tells screen readers what the menu button does; and in style.css
// the menu's rules come after the base nav rules they override, and nothing in the shell scrolls sideways.
const lib: any = await import(pathToFileURL(path.join(REPO, 'web', 'lib.js')).href);
const WEB = path.join(REPO, 'web');

test('registerView: group and icon name a nav section and a line icon; unknown ones throw; a view without them goes under More with a dot', () => {
  assert.deepEqual(
    lib.NAV_GROUPS.map((g: { id: string }) => g.id),
    ['search', 'investigate', 'monitor', 'data', 'more', 'help'],
  );
  assert.throws(
    () => lib.registerView({ id: 'nav-bad-group', title: 'X', group: 'tools', render() {} }),
    /web registry: view nav-bad-group: group must be one of search, investigate, monitor, data, more, help, got "tools"/,
  );
  assert.throws(() => lib.registerView({ id: 'nav-bad-icon', title: 'X', icon: 'rocket', render() {} }), /web registry: view nav-bad-icon: icon must be one of search, .*, got "rocket"/);
  assert.throws(() => lib.registerView({ id: 'nav-proto-icon', title: 'X', icon: 'toString', render() {} }), /icon must be one of/);
  assert.ok(!lib.views().some((v: { id: string }) => v.id.startsWith('nav-bad-') || v.id === 'nav-proto-icon'), 'a refused view is not registered');
  lib.registerView({ id: 'nav-plain', title: 'Plain', render() {} });
  lib.registerView({ id: 'nav-placed', title: 'Placed', group: 'monitor', icon: 'bell', render() {} });
  const byId = Object.fromEntries(lib.views().map((v: { id: string }) => [v.id, v]));
  assert.deepEqual([byId['nav-plain'].group, byId['nav-plain'].icon], ['more', 'dot']);
  assert.deepEqual([byId['nav-placed'].group, byId['nav-placed'].icon], ['monitor', 'bell']);
});

test('icon(): a decorative svg from the set; an unknown or inherited name draws the dot', () => {
  const bell = String(lib.icon('bell'));
  assert.match(bell, /^<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">.+<\/svg>$/);
  const dot = String(lib.icon('dot'));
  assert.notEqual(bell, dot);
  for (const name of ['rocket', 'toString', '__proto__', 'constructor', '']) assert.equal(String(lib.icon(name)), dot, name);
  assert.ok(lib.ICON_NAMES.includes('dot') && lib.ICON_NAMES.length >= 17);
  assert.ok(Object.isFrozen(lib.ICON_NAMES) && Object.isFrozen(lib.NAV_GROUPS));
});

test('every view in web/ with a nav link names a known nav section and icon', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js') && p !== path.join(WEB, 'lib.js')) files.push(p);
    }
  };
  walk(WEB);
  const groups = new Set(lib.NAV_GROUPS.map((g: { id: string }) => g.id));
  const seen = new Map<string, { group?: string; icon?: string }>();
  for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/registerView\(\{([\s\S]*?)\brender\b/g)) {
      const body = m[1];
      const id = body.match(/\bid: '([a-z0-9-]+)'/)?.[1];
      assert.ok(id, `${path.relative(REPO, f)}: a registerView call with a literal id`);
      if (/\bnav: false\b/.test(body)) continue;
      const group = body.match(/\bgroup: '([a-z]+)'/)?.[1];
      const icon = body.match(/\bicon: '([a-z]+)'/)?.[1];
      assert.ok(group && groups.has(group), `${id} (${path.relative(REPO, f)}) names a nav section: ${group}`);
      assert.ok(icon && lib.ICON_NAMES.includes(icon) && icon !== 'dot', `${id} (${path.relative(REPO, f)}) names an icon: ${icon}`);
      seen.set(id, { group, icon });
    }
  }
  for (const id of ['search', 'functions', 'cases', 'incident', 'code', 'lp-pools', 'watch', 'index', 'sourcify', 'api', 'about'])
    assert.ok(seen.has(id), `found the nav view ${id}`);
  assert.equal(seen.get('about')?.group, 'help', 'How it works sits at the foot of the sidebar');
});

test('the shell markup: the menu button controls the nav panel and says whether it is open; the nav is a labelled landmark', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  assert.match(html, /<body class="app">/, 'the shell layout applies to the app page only (the server pages share style.css)');
  const btn = html.match(/<button[^>]*\bid="menu-btn"[^>]*>/)?.[0] ?? '';
  for (const attr of ['type="button"', 'aria-expanded="false"', 'aria-controls="sidenav"', 'aria-label="Menu"']) assert.ok(btn.includes(attr), attr);
  assert.match(html, /<div class="sidenav" id="sidenav">\s*<nav id="nav" aria-label="Main"><\/nav>/);
  assert.match(html, /<a id="index-pill" class="pill" href="#\/index"/);
});

test("style.css: the menu's rules come after the base nav rules they override; nothing in the shell scrolls sideways", () => {
  const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const base = css.indexOf('#nav { display: flex;');
  const menu = css.search(/@media \(max-width: 1099\.98px\) \{[^@]*#nav \{ display: grid;/);
  assert.ok(base > 0, 'the base nav rule');
  assert.ok(menu > base, 'the menu block (a grid of touch-sized links) comes after the base rule, so it wins');
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [selector, body] = [m[1].trim(), m[2]];
    if (!/#nav\b|\.sidenav\b|\.top\b|\.topbar\b|\.nav-group\b/.test(selector)) continue;
    assert.ok(!/overflow(-x)?\s*:\s*(auto|scroll)/.test(body), `${selector} must not scroll sideways: ${body.trim()}`);
  }
  assert.match(css, /\.sidenav::-webkit-scrollbar \{ display: none; \}/, 'the nav scrolls (when it must) without drawing a scrollbar');
});
