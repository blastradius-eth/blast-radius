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

// The nav is updated in place while modules register their views (a rebuild replaced the link under a press, or the
// one with focus). app.js starts the app as it loads, which needs a browser, so its functions are taken from its source
// and run on their own here.
const APP = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const appSource = (name: string) => {
  const src = APP.match(new RegExp(`^function ${name}\\(.*\\) \\{$[\\s\\S]*?^\\}$`, 'm'))?.[0];
  assert.ok(src, `app.js defines ${name}()`);
  return src;
};
const arrange: (parent: Box, want: Box[], pinned?: Box) => void = new Function(`${appSource('arrange')}\nreturn arrange;`)();

/** Just enough of an element for arrange(): its children, its next sibling, and insertBefore, which logs what moved. */
class Box {
  readonly name: string;
  parentNode: Box | null = null;
  readonly children: Box[] = [];
  readonly moved: string[] = [];
  constructor(name = '') {
    this.name = name;
  }
  get nextElementSibling(): Box | null {
    const p = this.parentNode;
    return p ? (p.children[p.children.indexOf(this) + 1] ?? null) : null;
  }
  insertBefore(el: Box, ref: Box | null) {
    if (el.parentNode) el.parentNode.children.splice(el.parentNode.children.indexOf(el), 1);
    this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, el);
    el.parentNode = this;
    this.moved.push(el.name);
    return el;
  }
}
const boxes = (names: string) => new Map([...names].map((n) => [n, new Box(n)]));
/** A parent holding `names` (one letter each), in that order. */
function holding(all: Map<string, Box>, names: string) {
  const parent = new Box('parent');
  for (const n of names) parent.insertBefore(all.get(n)!, null);
  parent.moved.length = 0;
  return parent;
}
const names = (parent: Box) => parent.children.map((b) => b.name).join('');

test('arrange(): an update that changes nothing moves nothing; new items go where they belong and nothing else moves', () => {
  const all = boxes('ABCDE');
  const parent = holding(all, 'ABC');
  arrange(parent, [...'ABC'].map((n) => all.get(n)!));
  assert.deepEqual(parent.moved, [], 'nothing changed: nothing written');
  arrange(parent, [...'DABEC'].map((n) => all.get(n)!));
  assert.equal(names(parent), 'DABEC');
  assert.deepEqual(parent.moved.sort(), ['D', 'E'], 'only the new ones were inserted');
});

test('arrange(): one item out of place is the one that moves, never the focused one while others can move instead', () => {
  const all = boxes('ABCDF');
  const p1 = holding(all, 'FABCD');
  arrange(p1, [...'ABCDF'].map((n) => all.get(n)!));
  assert.deepEqual([names(p1), p1.moved], ['ABCDF', ['F']], 'the one item that moved to the end');
  const p2 = holding(all, 'FABCD');
  arrange(p2, [...'ABCDF'].map((n) => all.get(n)!), all.get('F'));
  assert.equal(names(p2), 'ABCDF');
  assert.ok(!p2.moved.includes('F'), `the focused item stays where it is (moved: ${p2.moved})`);
  // A focused item that comes from another list has to move: the caller gives focus back.
  const other = holding(all, 'F');
  const p3 = holding(all, 'AB');
  arrange(p3, [...'AFB'].map((n) => all.get(n)!), all.get('F'));
  assert.deepEqual([names(p3), names(other), p3.moved], ['AFB', '', ['F']]);
});

test('arrange(): children it was not given stay where they are (the caller moves or removes them)', () => {
  const all = boxes('ABCXY');
  const parent = holding(all, 'XBAYC');
  arrange(parent, [...'ABC'].map((n) => all.get(n)!));
  assert.deepEqual(
    parent.children.filter((b) => 'ABC'.includes(b.name)).map((b) => b.name),
    ['A', 'B', 'C'],
  );
  assert.deepEqual(
    parent.children.filter((b) => 'XY'.includes(b.name)).map((b) => b.name),
    ['X', 'Y'],
  );
  assert.deepEqual(parent.moved, ['B'], 'one move puts them in order');
});

test('arrange(): every small case ends in order with the fewest moves, the focused item never among them', () => {
  // A seeded generator (mulberry32): the same cases on every run.
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
  const shuffle = <T>(xs: T[]) => {
    const a = xs.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = rand(i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  for (let run = 0; run < 3000; run++) {
    const all = boxes('ABCDEFGHXY');
    const old = shuffle([...'ABCDEFGH']).slice(0, rand(7));
    const extra = shuffle([...'XY']).slice(0, rand(3));
    const parent = holding(all, shuffle([...old, ...extra]).join(''));
    const want = shuffle([...'ABCDEFGH']).slice(0, rand(8) + 1);
    const here = want.filter((n) => old.includes(n));
    const pin = rand(3) ? want[rand(want.length)] : undefined;
    const before = names(parent);
    arrange(
      parent,
      want.map((n) => all.get(n)!),
      pin === undefined ? undefined : all.get(pin),
    );
    const label = `${before} -> ${want.join('')}${pin ? ` (focus on ${pin})` : ''}: ${names(parent)}, moved ${parent.moved.join('')}`;
    assert.equal(
      parent.children.filter((b) => want.includes(b.name)).map((b) => b.name).join(''),
      want.join(''),
      label,
    );
    assert.deepEqual(
      parent.children.filter((b) => extra.includes(b.name)).map((b) => b.name),
      [...before].filter((n) => extra.includes(n)),
      label,
    );
    // The most items that can stay: the longest run of `here` already in order (with the focused one in it, if it is
    // there), found by trying every subset.
    let keep = 0;
    for (let mask = 0; mask < 1 << here.length; mask++) {
      const run = here.filter((_, i) => mask & (1 << i));
      const inOrder = run.every((n, i) => i === 0 || before.indexOf(run[i - 1]) < before.indexOf(n));
      if (inOrder && (!pin || !here.includes(pin) || run.includes(pin))) keep = Math.max(keep, run.length);
    }
    const movedOld = parent.moved.filter((n) => old.includes(n));
    assert.equal(movedOld.length, here.length - keep, `fewest moves: ${label}`);
    assert.equal(parent.moved.length - movedOld.length, want.length - here.length, `each new item inserted once: ${label}`);
    if (pin && old.includes(pin)) assert.ok(!parent.moved.includes(pin), `the focused item stays: ${label}`);
  }
});

test('buildNav() never writes the nav anew: new links and sections are parsed apart and put in place', () => {
  assert.doesNotMatch(appSource('buildNav'), /setHTML\(|innerHTML|replaceChildren/);
});

// A focused nav link is kept in view when the nav's visible area changes size, if it showed in full just before. What
// wireNav() and noteNavFocus() see of the page is faked: the browser's part (whether the link shows, the size changes)
// is the test's to say.
test('wireNav(): a focused link a size change brought into view is kept there when the nav shrinks again; in the closed menu it is out of view', () => {
  class Target {
    readonly on = new Map<string, Array<() => void>>();
    addEventListener(type: string, fn: () => void) {
      this.on.set(type, [...(this.on.get(type) ?? []), fn]);
    }
    fire(type: string) {
      for (const fn of this.on.get(type) ?? []) fn();
    }
  }
  const doc = new Target();
  const nav = new Target();
  const panel = new Target();
  let observer: { cb: () => void; observed: Target[] } | null = null;
  class FakeResizeObserver {
    constructor(cb: () => void) {
      observer = { cb, observed: [] };
    }
    observe(box: Target) {
      observer!.observed.push(box);
    }
  }
  /** The focused link: whether it has a box (a closed menu takes it away), what inNavView() says of it, and its scrolls. */
  const link = {
    boxes: 1,
    inView: true,
    scrolls: [] as unknown[],
    getClientRects() {
      return { length: this.boxes };
    },
    scrollIntoView(how: unknown) {
      this.scrolls.push(how);
      this.inView = true;
    },
  };
  let focused: typeof link | null = null;
  const watch = new Function(
    '$',
    'document',
    'ResizeObserver',
    'holdForPress',
    'focusedNavLink',
    'inNavView',
    `let navFocusShown = false;\nlet navWired = false;\n${appSource('noteNavFocus')}\n${appSource('wireNav')}\nreturn { wireNav, shown: () => navFocusShown };`,
  )(
    (sel: string) => (sel === '#sidenav' ? panel : null),
    doc,
    FakeResizeObserver,
    () => {},
    () => focused,
    (a: typeof link) => a.inView,
  );
  watch.wireNav(nav);
  watch.wireNav(nav);
  assert.deepEqual(observer!.observed, [nav, panel], 'both scroll boxes are watched, once');
  const resized = () => observer!.cb();

  // No nav link has focus: a change of size does nothing.
  resized();
  assert.equal(watch.shown(), false);

  // The link takes focus below the visible part of the nav (the user scrolled the nav, say): not shown.
  focused = link;
  link.inView = false;
  doc.fire('focusin');
  assert.equal(watch.shown(), false);
  // The nav grows (the pill got shorter): the link shows in full now, though nothing scrolled.
  link.inView = true;
  resized();
  assert.deepEqual(link.scrolls, [], 'it was not in view before this change: nothing scrolls');
  assert.equal(watch.shown(), true, 'the change of size is measured for the next one');
  // The nav shrinks again (the pill grew back): the link showed in full just before, so it is kept in view.
  link.inView = false;
  resized();
  assert.deepEqual(link.scrolls, [{ block: 'nearest' }]);
  assert.equal(watch.shown(), true);

  // The user scrolls it out of view: it stays out of view through changes of size.
  link.inView = false;
  nav.fire('scroll');
  resized();
  resized();
  assert.equal(link.scrolls.length, 1, 'a link the user scrolled away from stays where they put it');
  assert.equal(watch.shown(), false);

  // Below 1100 px: the link shows in the open menu, then the menu closes (a change of size) with focus still on it. The
  // closed menu has no box, and neither has the link: inNavView() says it shows (its boxes are as empty as it is), but
  // it shows nowhere. The menu opens again with the link below its visible part: it stays there.
  link.inView = true;
  panel.fire('scroll');
  assert.equal(watch.shown(), true);
  link.boxes = 0;
  resized();
  assert.equal(watch.shown(), false, 'a link with no box is out of view');
  link.boxes = 1;
  link.inView = false;
  resized();
  assert.equal(link.scrolls.length, 1, 'opening the menu scrolls nothing');
});
