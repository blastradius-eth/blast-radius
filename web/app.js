// Blast Radius app shell: boot, feature-module loading, nav, hash router, contract drawer, index pill.
// Views, drawer sections, result actions, columns, badges and search fields are registered through web/lib.js;
// the core ones live in web/views/ and web/drawer/, feature ones in web/features/<name>.js (GET /api/web-modules).

import {
  $,
  $$,
  Raw,
  api,
  chainBadge,
  chainById,
  chainName,
  chains,
  contractHref,
  drawerSections,
  emit,
  every,
  explorerName,
  explorerUrl,
  guard,
  html,
  icon,
  isAddr,
  isBusy,
  loader,
  NAV_GROUPS,
  navBadges,
  num,
  on,
  plural,
  setBusy,
  setHTML,
  shell,
  short,
  showBanner,
  store,
  views,
  copyAndToast,
  SIGN_IN_URL,
} from './lib.js';

const DEFAULT_VIEW = 'search';
const CORE_MODULES = ['./drawer/contract.js', './views/search.js', './views/index.js', './views/replays.js', './views/about.js'];
const MODULE_PATH = /^\/features\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.js$/;
const MODULE_TIMEOUT_MS = 10_000;

/* ------------------------------------------------------------------ routing */

/** Tells this page load's history entries apart from another load's (history.state survives a reload). */
const PAGE = Math.random().toString(36).slice(2, 10);

const R = {
  /** The rendered view: { id, rest, query, hash, key, token } (token: this rendering, unique across page loads). */
  view: null,
  /** The URL of the rendered view (restored when the drawer closes). */
  viewHash: `#/${DEFAULT_VIEW}`,
  cleanup: null,
  renderToken: 0,
  /** The open drawer: { chainId, address }. */
  drawer: null,
  drawerToken: 0,
  closingViaBack: false,
  /** The drawer being closed with Back was opened over the view still rendered (so Back lands on that view's entry). */
  closingOwnView: false,
  returnFocus: null,
};

const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** '#/<id>[/<rest>][?query]' -> { id, rest, query, hash }. */
function parseHash(h) {
  const s = String(h ?? '').replace(/^#\/?/, '');
  const qi = s.indexOf('?');
  const path = qi >= 0 ? s.slice(0, qi) : s;
  const query = new URLSearchParams(qi >= 0 ? s.slice(qi + 1) : '');
  const parts = path.split('/').filter(Boolean).map(safeDecode);
  const id = (parts[0] || DEFAULT_VIEW).toLowerCase();
  const qs = query.toString();
  return { id, rest: parts.slice(1), query, hash: `#/${[id, ...parts.slice(1).map(encodeURIComponent)].join('/')}${qs ? `?${qs}` : ''}` };
}
const routeKey = (r) => `${r.id}/${r.rest.join('/')}?${r.query.toString()}`;

/** A hash that is not a route ('#app', the skip link's target): an in-page anchor, not a page. */
const isAnchor = (h) => typeof h === 'string' && h.length > 1 && h.startsWith('#') && !h.startsWith('#/');

/** Focus the element an in-page anchor names (made focusable first when it is not). False when there is none. */
function focusAnchor(h) {
  const el = document.getElementById(safeDecode(h.slice(1)));
  if (!el) return false;
  if (!el.matches('a[href], button, input, select, textarea, [tabindex]')) el.setAttribute('tabindex', '-1');
  el.focus();
  return true;
}

/** Closes the menu below 1100 px (set by wireMenu): the router calls it before every render, so the page it renders
 * is never inert under a menu that closes later, and focus can land on it. */
let closeMenu = () => {};

function handleLocation() {
  closeMenu();
  if (isAnchor(location.hash)) {
    // An in-page anchor reached by URL: keep the page as it is (render the default view on a fresh load), restore the
    // route in the address bar, and move focus to the target.
    const anchor = location.hash;
    if (!R.view) renderView(parseHash(`#/${DEFAULT_VIEW}`), { initial: true });
    history.replaceState(history.state, '', R.drawer ? contractHref(R.drawer.chainId, R.drawer.address) : R.viewHash);
    focusAnchor(anchor);
    return;
  }
  const r = parseHash(location.hash);
  if (r.id === 'contract') {
    if (!R.view) renderView(parseHash(`#/${DEFAULT_VIEW}`), { initial: true });
    openDrawerFor(r.rest[0], r.rest[1]);
    return;
  }
  const wasOpen = !!R.drawer;
  if (wasOpen) closeDrawerUI();
  if (R.closingViaBack) {
    const own = R.closingOwnView;
    R.closingViaBack = false;
    R.closingOwnView = false;
    // Back from a drawer opened over the rendered view lands on that view's own entry: keep the view, and give the
    // entry the view's current URL (a search may have written its share link while the drawer was open). A drawer
    // reached with Back over another view (its entry was pushed over an earlier one) lands on that earlier entry,
    // which is rendered like any other navigation, so it is never overwritten.
    if (own && R.view && r.id === R.view.id) {
      if (location.hash !== R.viewHash) history.replaceState(null, '', R.viewHash);
      return;
    }
  }
  if (R.view && routeKey(r) === R.view.key) return;
  renderView(r, { initial: !R.view });
}

async function renderView(r, { initial = false } = {}) {
  const token = ++R.renderToken;
  const prev = R.cleanup;
  R.cleanup = null;
  if (typeof prev === 'function') guard('view cleanup', prev);
  R.view = { ...r, key: routeKey(r), token: `${PAGE}:${token}` };
  R.viewHash = r.hash;
  setActiveNav(r.id);

  const main = $('#app');
  const el = document.createElement('section');
  el.className = 'view';
  el.dataset.view = r.id;
  main.replaceChildren(el);
  if (!initial) {
    window.scrollTo(0, 0);
    main.focus({ preventScroll: true });
  }

  const view = views().find((v) => v.id === r.id);
  if (!view) {
    document.title = 'Not found · Blast Radius';
    setHTML(
      el,
      html`<h1 class="page-title">Page not found</h1>
        <p class="lede">There is no page at <code>#/${r.id}</code>. It may belong to a feature module that is not loaded or failed to load.</p>
        <p><a class="ghost" href="#/${DEFAULT_VIEW}">Go to search</a></p>`,
    );
    return;
  }
  document.title = `${view.title} · Blast Radius`;
  try {
    const out = view.render(el, { id: r.id, rest: r.rest, query: r.query, hash: r.hash });
    emit('route', { id: r.id, rest: r.rest, query: r.query, hash: r.hash, el });
    const cleanup = out && typeof out.then === 'function' ? await out : out;
    if (typeof cleanup === 'function') {
      if (token === R.renderToken) R.cleanup = cleanup;
      else guard('view cleanup', cleanup);
    }
  } catch (e) {
    console.error(`Blast Radius: view "${r.id}" failed to render:`, e);
    if (token === R.renderToken) setHTML(el, html`<div class="card err">This page failed to render: ${e?.message ?? String(e)}</div>`);
  }
}

/** Change the rendered view's URL without rendering it again (the search writes its share link this way). */
function replaceRoute(hash) {
  const r = parseHash(hash);
  if (R.view && r.id === R.view.id) {
    R.view = { ...r, key: routeKey(r), token: R.view.token };
    R.viewHash = r.hash;
  }
  if (!R.drawer) history.replaceState(history.state, '', r.hash);
}

/**
 * Whether going to `r` should replace the current history entry instead of adding one: the bare route of the view on
 * screen (the Search nav link or the logo while results show). The view rewrites its URL right away (the search puts
 * its share link back), so a pushed entry would be a duplicate that makes the next Back seem to do nothing.
 */
const replacesEntry = (r) => !R.drawer && !!R.view && r.id === R.view.id && !r.rest.length && !r.query.toString() && location.hash !== r.hash;

function navigate(hash) {
  const r = parseHash(hash);
  if (location.hash === r.hash) return handleLocation();
  if (replacesEntry(r)) {
    history.replaceState(null, '', r.hash);
    return handleLocation();
  }
  location.hash = r.hash;
}

/* ------------------------------------------------------------------ nav */

function setActiveNav(id) {
  for (const a of $$('#nav a[data-nav]')) {
    const on = a.dataset.nav === id;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

/** The nav: the views that have a nav link, in the sections of NAV_GROUPS (a labelled list each), with their icons. */
function buildNav() {
  const items = views().filter((v) => v.nav !== false);
  const groups = NAV_GROUPS.map((g) => ({ ...g, items: items.filter((v) => v.group === g.id) })).filter((g) => g.items.length);
  const link = (v) =>
    html`<li><a href="#/${v.id}" data-nav="${v.id}">${icon(v.icon)}<span class="nlabel">${typeof v.nav === 'string' ? v.nav : v.title}</span><span class="nbadges" data-badges="${v.id}"></span></a></li>`;
  setHTML(
    $('#nav'),
    html`${groups.map((g) =>
      g.label
        ? html`<div class="nav-group nav-${g.id}"><span class="nav-label" id="nav-label-${g.id}">${g.label}</span><ul aria-labelledby="nav-label-${g.id}">${g.items.map(link)}</ul></div>`
        : html`<div class="nav-group nav-${g.id}"><ul>${g.items.map(link)}</ul></div>`,
    )}`,
  );
  setActiveNav(R.view?.id);
  for (const b of navBadges()) paintBadge(b);
}

/**
 * The menu below 1100 px: the menu button opens the nav over the page (body.menu-open; the page behind is inert and
 * does not scroll). Following a link, Escape, Back, or widening the window to the sidebar layout closes it.
 */
function wireMenu() {
  const btn = $('#menu-btn');
  const panel = $('#sidenav');
  if (!btn || !panel) return;
  const wide = window.matchMedia('(min-width: 1100px)');
  const isOpen = () => document.body.classList.contains('menu-open');
  // The button keeps one name ("Menu"); aria-expanded says whether the menu is open. The page behind an open menu is
  // inert, the skip link included (its target is inert too), and it stays inert under an open contract drawer.
  const set = (open, { focus = true } = {}) => {
    if (open === isOpen()) return;
    // The scroll lock takes away a classic (always-shown) page scrollbar: style.css gives its width back, so nothing
    // moves. Measured here, while the scrollbar is still there.
    document.documentElement.style.setProperty('--lock-gap', open ? `${window.innerWidth - document.documentElement.clientWidth}px` : '0px');
    document.body.classList.toggle('menu-open', open);
    btn.setAttribute('aria-expanded', String(open));
    for (const el of [$('.skip'), $('#banners'), $('#app')]) if (el) el.inert = open || document.body.classList.contains('drawer-open');
    if (!focus) return;
    if (open) ($('#nav a.active') ?? $('#nav a'))?.focus({ preventScroll: true });
    else btn.focus({ preventScroll: true });
  };
  btn.addEventListener('click', () => set(!isOpen()));
  // A link in the menu or the top bar (the brand) closes it before the page changes, so the router can move focus to
  // the new page.
  ($('#top') ?? panel).addEventListener('click', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a || !isOpen()) return;
    set(false, { focus: false });
    const href = a.getAttribute('href') ?? '';
    // The page on screen: no route change moves focus, so it goes to the page here.
    if (href === location.hash) $('#app')?.focus({ preventScroll: true });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) {
      e.preventDefault();
      set(false);
    }
  });
  closeMenu = () => set(false, { focus: false });
  // Crossing 1100 px hides the control that may have focus (a sidebar link below it, the menu button from it): hand it
  // to the counterpart that is shown now. This runs before the browser takes focus off the hidden control (it blurs it
  // to <body> later), so focus counts as kept only on a control that is still shown.
  let navFocus = false;
  document.addEventListener('focusin', (e) => {
    navFocus = panel.contains(e.target) || e.target === btn;
  });
  wide.addEventListener('change', () => {
    if (wide.matches) set(false, { focus: false });
    const a = document.activeElement;
    if (!navFocus || (a && a !== document.body && a.getClientRects().length)) return;
    (wide.matches ? ($('#nav a.active') ?? $('#nav a')) : btn)?.focus({ preventScroll: true });
  });
}

const badgeValues = new Map();
let badgeStops = [];

function paintBadge(b) {
  const host = $(`#nav [data-badges="${b.viewId}"]`);
  if (!host) return;
  let el = host.querySelector(`[data-badge="${CSS.escape(b.id)}"]`);
  const v = badgeValues.get(b.id);
  const show = v !== null && v !== undefined && v !== '' && v !== 0;
  if (!show) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('span');
    el.dataset.badge = b.id;
    host.append(el);
  }
  el.className = `nbadge ${b.kind}`;
  const shown = String(v).slice(0, 6);
  // What the number counts (registerNavBadge label): the tooltip, and the text screen readers read instead of a bare number.
  const label = typeof b.label === 'function' ? guard(`nav badge ${b.id} label()`, () => b.label(v), '') : (b.label ?? '');
  const text = String(label ?? '').trim().slice(0, 120);
  const num = document.createElement('span');
  num.textContent = shown;
  if (text) {
    num.setAttribute('aria-hidden', 'true');
    const sr = document.createElement('span');
    sr.className = 'sr-only';
    sr.textContent = ` (${text})`;
    el.replaceChildren(num, sr);
    el.title = text;
  } else {
    el.replaceChildren(num);
    el.removeAttribute('title');
  }
}

function startNavBadges() {
  for (const stop of badgeStops) stop();
  badgeStops = navBadges().map((b) =>
    every(b.everyMs, async () => {
      let v = null;
      try {
        v = await b.poll();
      } catch {
        v = null;
      }
      badgeValues.set(b.id, typeof v === 'number' || typeof v === 'string' ? v : null);
      paintBadge(b);
      if (b.id === 'core:jobs') paintPill(); // the pill says whether jobs are working on the queue
    }),
  );
}

/* ------------------------------------------------------------------ index pill */

const showSignOut = (on) => {
  const el = $('#signout');
  if (el) el.hidden = !on;
};

/** Jobs queued or running on the server, from the core:jobs nav badge's last poll (null: not known). */
function activeJobs() {
  const v = badgeValues.get('core:jobs');
  return typeof v === 'number' ? v : v === null || v === undefined ? null : Number(v) || 0;
}

/** Whether the pill shows the index (false while it shows why it cannot): the jobs badge repaints it only then. */
let pillShowsStats = false;

async function refreshStats() {
  const pill = $('#index-pill');
  let s;
  try {
    s = await api('/api/stats');
  } catch (e) {
    pillShowsStats = false;
    const signIn = e?.status === 401;
    setHTML(pill, signIn ? 'Sign in to see the index' : 'Index unavailable');
    // Signing in is a form at /login: the token is pasted and posted, never put in a URL.
    pill.setAttribute('href', signIn ? SIGN_IN_URL : '#/index');
    pill.title = signIn ? 'This server needs an access token: sign in at /login' : 'The index could not be loaded';
    showSignOut(false);
    return;
  }
  pill.setAttribute('href', '#/index');
  // Signed in on a server that asks for a token: offer to end the session (GET /logout revokes it on the server).
  showSignOut(!!store.get('health')?.authRequired);
  store.set('stats', s);
  emit('stats', s);
  pillShowsStats = true;
  paintPill();
}

/** The index pill: what the index covers, how much waits in the queue, and whether jobs are working on it now. */
function paintPill() {
  const s = store.get('stats');
  const pill = $('#index-pill');
  if (!s || !pill || !pillShowsStats) return;
  const per = Object.entries(s.byChain ?? {})
    .map(([id, c]) => ({ id: Number(id), ...c }))
    .filter((c) => c.indexed > 0)
    .sort((a, b) => b.indexed - a.indexed);
  const indexed = per.reduce((t, c) => t + c.indexed, 0);
  const verified = per.reduce((t, c) => t + c.verified, 0);
  const queued = Object.values(s.byChain ?? {}).reduce((t, c) => t + (c.queued ?? 0), 0);
  const jobs = activeJobs() ?? 0;
  const where = per.length > 1 ? plural(per.length, 'chain') : per.length === 1 ? chainName(per[0].id) : 'nothing yet';
  // One figure per line, its name on the left and the number on the right, so nothing wraps in the sidebar.
  const row = (label, n) => html`<span class="pill-row"><span>${label}</span><b>${num(n)}</b></span>`;
  setHTML(
    pill,
    html`<span class="pill-head"><span class="dot ${jobs ? 'busy' : ''}"></span>Index<span class="pill-where">${where}</span></span>${indexed
      ? html`${row('Contracts', indexed)}${row('Verified', verified)}`
      : ''}${queued ? row('Queued', queued) : ''}${jobs ? row(jobs === 1 ? 'Job active' : 'Jobs active', jobs) : ''}`,
  );
  pill.title = `What the local index covers (open the Index page)\n${per
    .map((c) => `${chainName(c.id)}: ${num(c.indexed)} contracts, ${num(c.verified)} verified, ${num(c.queued ?? 0)} queued`)
    .join('\n')}${queued && !jobs ? '\nQueued addresses wait until a job fetches them (Index page).' : ''}${jobs ? `\n${plural(jobs, 'job')} queued or running now.` : ''}`;
}

/* ------------------------------------------------------------------ drawer */

const drawerEl = () => $('#drawer');

function resolveChain(part) {
  if (part === undefined || part === '') return null;
  const s = String(part).toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  const c = chains().find((x) => x.key === s || String(x.short).toLowerCase() === s || (x.aliases ?? []).includes(s));
  return c ? c.id : null;
}

function showDrawerUI() {
  const d = drawerEl();
  if (!d.hidden) return;
  R.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('#scrim').hidden = false;
  d.hidden = false;
  for (const el of [$('.skip'), $('#top'), $('#banners'), $('#app')]) if (el) el.inert = true;
  document.body.classList.add('drawer-open');
  d.focus({ preventScroll: true });
}

function closeDrawerUI() {
  R.drawer = null;
  R.drawerToken++;
  const d = drawerEl();
  if (d.hidden) return;
  d.hidden = true;
  $('#scrim').hidden = true;
  for (const el of [$('.skip'), $('#top'), $('#banners'), $('#app')]) if (el) el.inert = false;
  document.body.classList.remove('drawer-open');
  d.replaceChildren();
  const back = R.returnFocus;
  R.returnFocus = null;
  // A drawer opened from a deep link (or reached with Back) has nothing to return to: focus the page's main region. So
  // does one whose opener is hidden by now (a link of the menu, which closed): it cannot take focus back.
  const ok = back && back !== document.body && document.contains(back);
  if (ok) back.focus({ preventScroll: true });
  if (!ok || document.activeElement !== back) $('#app')?.focus({ preventScroll: true });
}

/** Close the drawer the way the user expects: Back if we pushed its history entry, else restore the view's URL. */
function closeDrawer() {
  if (!R.drawer && drawerEl().hidden) return;
  if (history.state && history.state.blastDrawer) {
    R.closingViaBack = true;
    // Was this entry pushed over the view on screen? If not (the drawer came back with Back over another view), Back
    // lands on an earlier view's entry, which must be rendered, never overwritten with this view's URL.
    R.closingOwnView = !!R.view && history.state.viewToken === R.view.token;
    const token = R.drawerToken;
    history.back();
    // Fallback if Back produced no navigation event. A drawer closed by that event, or opened since, has a new token.
    setTimeout(() => {
      if (!R.drawer || R.drawerToken !== token) return;
      R.closingViaBack = false;
      R.closingOwnView = false;
      closeDrawerUI();
      history.replaceState(null, '', R.viewHash);
    }, 400);
  } else {
    closeDrawerUI();
    history.replaceState(null, '', R.viewHash);
  }
}

/** Open a contract over the current view. The first open adds a history entry (Back closes it); later ones replace it. */
function openContract(chainId, address) {
  const hash = contractHref(chainId, address);
  if (R.drawer) history.replaceState(history.state, '', hash);
  else history.pushState({ blastDrawer: true, viewToken: R.view?.token ?? null }, '', hash);
  openDrawerFor(String(chainId), address);
}

function openDrawerFor(chainPart, addrPart) {
  const chainId = resolveChain(chainPart);
  const address = String(addrPart ?? '').toLowerCase();
  if (R.drawer && R.drawer.chainId === chainId && R.drawer.address === address) return;
  R.drawer = { chainId, address };
  const token = ++R.drawerToken;
  showDrawerUI();
  renderDrawer(chainId, address, token);
}

/** Redraw the open drawer from fresh data (lib.reloadDrawer). */
function reloadDrawer() {
  if (!R.drawer) return;
  const token = ++R.drawerToken;
  renderDrawer(R.drawer.chainId, R.drawer.address, token);
}

function drawerHead(chainId, title, address) {
  return html`<div class="dhead">
    <div class="dtitle">
      <div class="dchain">${chainId ? chainBadge(chainId, { long: true }) : ''}</div>
      <h2 id="drawer-title">${title}</h2>
      ${address ? html`<div class="sub mono">${address} <button type="button" class="link copy-addr" data-copy="${address}">copy</button></div>` : ''}
    </div>
    <button class="icon-btn close" type="button" aria-label="Close contract details">✕</button>
  </div>`;
}

/** The drawer's title: the contract's name, else what it runs (a clone or proxy is named after its implementation). */
function drawerTitle(c) {
  if (c.name) return c.name;
  if (c.implementationName) return `${c.proxy_kind === 'eip1167' ? 'Clone' : 'Proxy'} of ${c.implementationName}`;
  if (c.implementation) return `${c.proxy_kind === 'eip1167' ? 'Clone' : 'Proxy'} of ${short(c.implementation)}`;
  if (c.fetched === false) return `${short(c.address)} (not fetched yet)`;
  return 'Unverified contract';
}

async function renderDrawer(chainId, address, token) {
  const d = drawerEl();
  // A redraw replaces the button that had focus: keep focus in the drawer instead of losing it to the page.
  const keepFocus = () => {
    if (!d.hidden && (!d.contains(document.activeElement) || document.activeElement === document.body)) d.focus({ preventScroll: true });
  };
  if (!chainId || !chainById(chainId) || !isAddr(address)) {
    setHTML(d, html`${drawerHead(null, 'Not a contract link', null)}<p class="err">A contract link looks like #/contract/&lt;chain id&gt;/&lt;0x address&gt;.</p>`);
    return keepFocus();
  }
  setHTML(d, html`${drawerHead(chainId, short(address), address)}<p class="muted"><span class="spinner"></span>Loading…</p>`);
  keepFocus();
  // The value at the block the search on screen used for this chain, next to the latest one (the drawer shows both).
  const searchBlock = store.get('result')?.blocks?.[String(chainId)];
  const qs = Number.isInteger(searchBlock) ? `?block=${searchBlock}` : '';
  let c;
  try {
    c = await api(`/api/contract/${chainId}/${address}${qs}`);
  } catch (e) {
    if (token !== R.drawerToken) return;
    if (e?.status === 404) return renderNotIndexed(chainId, address, token);
    setHTML(d, html`${drawerHead(chainId, short(address), address)}<p class="err">${e?.message ?? String(e)}</p>`);
    return keepFocus();
  }
  if (token !== R.drawerToken) return;
  store.set('contract', c);
  emit('contract', c);
  const sections = drawerSections();
  setHTML(
    d,
    html`${drawerHead(chainId, drawerTitle(c), c.address)}
      <div class="dsecs">${sections.map((s) => html`<section class="dsec" data-section="${s.id}"></section>`)}</div>`,
  );
  keepFocus();
  for (const s of sections) {
    const host = d.querySelector(`[data-section="${CSS.escape(s.id)}"]`);
    if (host) fillSection(host, s, c, token);
  }
}

function fillSection(host, s, c, token) {
  const title = typeof s.title === 'function' ? guard(`drawer section ${s.id} title`, () => s.title(c), '') : s.title;
  const put = (frag) => {
    if (token !== R.drawerToken || !host.isConnected) return;
    const empty = frag === undefined || frag === null || frag === '' || (frag instanceof Raw && !frag.s.trim());
    if (empty) {
      host.remove();
      return;
    }
    setHTML(host, html`${title ? html`<h3>${title}</h3>` : ''}${frag instanceof Raw ? frag : String(frag)}`);
    if (s.after) guard(`drawer section ${s.id} after()`, () => s.after(host, c));
  };
  const fail = (e) => {
    if (token !== R.drawerToken || !host.isConnected) return;
    console.error(`Blast Radius: drawer section "${s.id}" failed:`, e);
    setHTML(host, html`${title ? html`<h3>${title}</h3>` : ''}<p class="err">This section failed to load: ${e?.message ?? String(e)}</p>`);
  };
  let out;
  try {
    out = s.render(c);
  } catch (e) {
    fail(e);
    return;
  }
  if (out && typeof out.then === 'function') {
    setHTML(host, html`${title ? html`<h3>${title}</h3>` : ''}<p class="muted"><span class="spinner"></span>Loading…</p>`);
    out.then(put, fail);
  } else put(out);
}

function renderNotIndexed(chainId, address, token) {
  const d = drawerEl();
  const ex = explorerUrl(chainId, address);
  setHTML(
    d,
    html`${drawerHead(chainId, short(address), address)}
      <div class="notice">
        <p><b>Not in the index yet.</b> Blast Radius has no record of this address on ${chainName(chainId)}.</p>
        <p class="muted">Indexing fetches its verified source (about one Etherscan call) and its bytecode, resolves proxies, and prices what it holds.</p>
        <div class="row-actions">
          <button class="primary" type="button" id="d-index">Index it now</button>
          ${ex ? html`<a class="ghost" href="${ex}" target="_blank" rel="noopener noreferrer">Open on ${explorerName(chainId)} ↗</a>` : ''}
        </div>
        <div id="d-index-status"></div>
      </div>`,
  );
  if (!d.contains(document.activeElement)) d.focus({ preventScroll: true });
  $('#d-index', d)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    // Busy, not disabled: keyboard focus stays on the button while it indexes (the reloaded drawer takes it after).
    setBusy(btn, true);
    setHTML($('#d-index-status', d), html`<p class="muted"><span class="spinner"></span>Indexing ${short(address)}…</p>`);
    try {
      await api('/api/index', { method: 'POST', body: { address, chainId } });
      if (token !== R.drawerToken) return;
      reloadDrawer();
      refreshStats();
    } catch (err) {
      if (token !== R.drawerToken) return;
      setBusy(btn, false);
      setHTML($('#d-index-status', d), html`<p class="err">${err?.message ?? String(err)}</p>`);
    }
  });
}

function focusables(root) {
  return $$('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', root).filter(
    (el) => !el.hidden && el.offsetParent !== null,
  );
}

/* ------------------------------------------------------------------ feature modules */

function withTimeout(p, ms, message) {
  let t;
  return Promise.race([p, new Promise((_, reject) => (t = setTimeout(() => reject(new Error(message)), ms)))]).finally(() => clearTimeout(t));
}

async function loadCoreModules() {
  const results = await Promise.allSettled(CORE_MODULES.map((p) => import(p)));
  const failed = results.map((r, i) => ({ r, path: CORE_MODULES[i] })).filter((x) => x.r.status === 'rejected');
  for (const f of failed) console.error(`Blast Radius: core module ${f.path} failed to load:`, f.r.reason);
  if (failed.length)
    showBanner(
      'core-modules',
      html`<b>Part of the app failed to load.</b> ${failed.map((f) => html`<div class="mono small">${f.path}: ${f.r.reason?.message ?? String(f.r.reason)}</div>`)}`,
      { kind: 'error' },
    );
}

async function loadFeatureModules(list) {
  const paths = (Array.isArray(list) ? list : []).filter((p) => typeof p === 'string' && MODULE_PATH.test(p));
  for (const p of paths) {
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.href = p;
    document.head.append(link);
  }
  const report = [];
  for (const p of paths) {
    const name = p.slice('/features/'.length, -3);
    const owner = `feature:${name}`;
    const t0 = performance.now();
    loader.begin(owner);
    const imported = import(p);
    try {
      await withTimeout(imported, MODULE_TIMEOUT_MS, `did not finish loading within ${MODULE_TIMEOUT_MS / 1000} s`);
      report.push({ name, path: p, ok: true, ms: Math.round(performance.now() - t0), registered: loader.count(owner) });
    } catch (e) {
      const removed = loader.disable(owner);
      report.push({ name, path: p, ok: false, error: String(e?.message ?? e).slice(0, 300), removed });
      console.error(`Blast Radius: feature module ${p} failed to load and was skipped:`, e);
      // A module that timed out keeps running: whatever it still manages to register is refused (it is disabled, and
      // registrations are attributed by the module in the call stack), and anything that slipped in is removed when
      // its import finally settles.
      const sweep = () => loader.disable(owner);
      imported.then(sweep, sweep);
    } finally {
      loader.end();
    }
  }
  // Startup is over: from now on a registration that no feature module's code makes is refused.
  loader.done();
  store.set('modules', report);
  const failed = report.filter((m) => !m.ok);
  if (failed.length)
    showBanner(
      'modules',
      html`<b>${failed.length === 1 ? 'A feature module' : `${failed.length} feature modules`} failed to load</b> and ${failed.length === 1 ? 'was' : 'were'} skipped. The
        rest of the app works.
        ${failed.map((f) => html`<div class="mono small">${f.path}: ${f.error}</div>`)}`,
      { kind: 'warn' },
    );
}

/* ------------------------------------------------------------------ boot */

/**
 * --header-h: the sticky top bar's height below 1100 px (0 beside the sidebar, which is fixed, not sticky), so html's
 * scroll-padding-top keeps whatever focus or scrollIntoView brings into view from landing under the bar. Measured, not
 * assumed.
 */
function trackHeaderHeight() {
  const top = $('#top');
  if (!top) return;
  const set = () => {
    const sticky = getComputedStyle(top).position === 'sticky';
    document.documentElement.style.setProperty('--header-h', `${sticky ? Math.ceil(top.getBoundingClientRect().height) : 0}px`);
  };
  set();
  if (typeof ResizeObserver === 'function') new ResizeObserver(set).observe(top);
  window.addEventListener('resize', set);
}

function wireShell() {
  shell.openContract = openContract;
  shell.closeDrawer = closeDrawer;
  shell.reloadDrawer = reloadDrawer;
  shell.refreshNavBadges = () => booted && startNavBadges();
  shell.replaceRoute = replaceRoute;
  shell.navigate = navigate;

  $('#scrim').addEventListener('click', closeDrawer);
  const d = drawerEl();
  d.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (t?.closest('.close')) return closeDrawer();
    const copy = t?.closest('.copy-addr');
    if (copy) await copyAndToast(copy.dataset.copy ?? '', 'Address copied');
  });

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target instanceof Element ? e.target.closest('a[href^="#"]') : null;
    if (!a) return;
    const href = a.getAttribute('href') ?? '';
    // In-page anchors (the skip link): move focus, never change the route or add a history entry.
    if (isAnchor(href)) {
      if (focusAnchor(href)) e.preventDefault();
      return;
    }
    const r = parseHash(href);
    if (r.id === 'contract') {
      // In-app links to contracts open the drawer without stacking history entries.
      const chainId = resolveChain(r.rest[0]);
      if (!chainId || !isAddr(r.rest[1])) return;
      e.preventDefault();
      openContract(chainId, r.rest[1].toLowerCase());
      return;
    }
    // The view on screen, by its bare route (the Search nav link, the logo): replace the entry instead of adding one.
    if (replacesEntry(r)) {
      e.preventDefault();
      navigate(href);
    }
  });

  document.addEventListener('keydown', (e) => {
    const d = drawerEl();
    if (d.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeDrawer();
      return;
    }
    if (e.key === 'Tab') {
      const f = focusables(d);
      if (!f.length) {
        e.preventDefault();
        d.focus();
        return;
      }
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === d)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!d.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  window.addEventListener('hashchange', handleLocation);
  window.addEventListener('popstate', handleLocation);

  on('auth', (e) =>
    showBanner(
      'auth',
      html`<b>Sign in needed.</b> ${e?.message || "This server asks for an access token: get it from the server's operator."}
        <a class="ghost" href="${SIGN_IN_URL}">Sign in</a>
        <span class="muted">Paste the token into the form there; the server keeps a session in an HttpOnly cookie, never the token itself.</span>`,
      { kind: 'warn' },
    ),
  );
  on('registry', (kind) => {
    if (kind === 'views') buildNav();
    if (kind === 'navBadges' && booted) startNavBadges();
  });
}

let booted = false;

async function boot() {
  wireShell();
  wireMenu();
  trackHeaderHeight();
  const [health, chainList, modules, features] = await Promise.allSettled([api('/api/health'), api('/api/chains'), api('/api/web-modules'), api('/api/features')]);
  if (health.status === 'fulfilled') store.set('health', health.value);
  store.set('chains', chainList.status === 'fulfilled' && Array.isArray(chainList.value) ? chainList.value : []);
  if (features.status === 'fulfilled') store.set('features', features.value);
  if (chainList.status === 'rejected' && chainList.reason?.status !== 401)
    showBanner('chains', html`Could not load the chain list: ${chainList.reason?.message ?? String(chainList.reason)}`, { kind: 'error' });

  await loadCoreModules();
  await loadFeatureModules(modules.status === 'fulfilled' ? modules.value?.modules : []);
  booted = true;
  buildNav();
  startNavBadges();
  every(15_000, refreshStats);
  handleLocation();
}

boot().catch((e) => {
  console.error('Blast Radius: the app failed to start:', e);
  setHTML($('#app'), html`<div class="card err">The app failed to start: ${e?.message ?? String(e)}</div>`);
});
