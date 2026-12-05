// Blast Radius web toolkit: what the shell (app.js), the core views and every feature module share.
// No framework, no build step: plain ES modules served from web/ under a strict CSP.
//
//   import { html, api, registerView, on } from '/lib.js';   // from a feature module (web/features/<name>.js)
//
// Security rules every caller follows (contract names, sources, labels and contacts are attacker-controlled):
//   - build markup with the html`` tagged template: every interpolated value is escaped unless it is itself a Raw
//     fragment made by html``. Never call raw() on data that came from the API or the URL.
//   - always quote attributes (class="${x}"), and never put untrusted data in href/src without safeUrl().
//   - no inline scripts, styles or event-handler attributes (the CSP blocks them): wire events with
//     addEventListener and set sizes through the CSSOM (el.style.width) or data-w + applyWidths().
//
// The full contract for feature modules is in docs/ARCHITECTURE.md, section "Web modules".

/* ------------------------------------------------------------------ escaping and markup */

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };
/** Escape any value for use in HTML text or a quoted attribute. */
export const esc = (v) => String(v ?? '').replace(/[&<>"'`]/g, (c) => ESC[c]);

/** Trusted markup. Only html`` (and raw() on constant strings you wrote yourself) should make these. */
export class Raw {
  constructor(s) {
    this.s = String(s);
  }
  toString() {
    return this.s;
  }
}
/** Wrap markup you wrote yourself. Never pass API or URL data to it. */
export const raw = (s) => new Raw(s);

function renderVal(v) {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(renderVal).join('');
  if (v === null || v === undefined || v === false || v === true) return '';
  return esc(v);
}

/** Tagged template: interpolated values are escaped unless they are Raw (another html`` fragment). Arrays are joined. */
export const html = (strings, ...vals) => raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? renderVal(vals[i]) : ''), ''));

/** Replace an element's content with a Raw fragment (plain strings are escaped). Returns the element. */
export function setHTML(el, frag) {
  if (!el) return el;
  el.innerHTML = frag instanceof Raw ? frag.s : esc(frag);
  return el;
}

export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

/** An http(s) or mailto URL as given, or null. Use before putting any untrusted URL in an href. */
export function safeUrl(u) {
  const s = String(u ?? '').trim();
  if (/^https?:\/\/[^\s"'<>`]+$/i.test(s)) return s;
  if (/^mailto:[^\s"'<>`]+$/i.test(s)) return s;
  return null;
}

/** Set inline widths without inline style attributes: every [data-w] element below root gets width: <data-w>%. */
export function applyWidths(root = document) {
  for (const el of root.querySelectorAll('[data-w]')) {
    const w = Number(el.dataset.w);
    el.style.width = `${Number.isFinite(w) ? Math.max(0, Math.min(100, w)) : 0}%`;
  }
}

/** Load a stylesheet once (e.g. a feature's own CSS): addStylesheet(new URL('./alerts.css', import.meta.url)). */
export function addStylesheet(href) {
  const url = new URL(String(href), location.href);
  if (url.origin !== location.origin) throw new Error('addStylesheet: same-origin stylesheets only');
  if ($$('link[rel="stylesheet"]').some((l) => l.href === url.href)) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = url.href;
  document.head.append(link);
}

/* ------------------------------------------------------------------ formatting */

/** $0, $950, $12.3k, $4.5M, $1.20B */
export function usd(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0.5) return '$0';
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
}
/** 16771 -> "16,771" */
export const num = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-US') : '0');
/** 0x8301ae…c511 */
export const short = (a) => {
  const s = String(a ?? '');
  return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
};
/** Text with each short address in it (0x1234…abcd) kept whole: it never breaks after its "…" (.shortaddr, style.css).
 *  For text inside a link, put class="shortaddr" on the link itself instead (an inline-block drops a link's underline). */
export const keepShort = (t) =>
  String(t ?? '').split(/(0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4})/).map((p, i) => (i % 2 ? html`<span class="shortaddr">${p}</span>` : p));
/** s cut after each character that re (a /g regex: the character a break follows, then a lookahead) matches. No
 *  lookbehind: Safari before 16.4 cannot parse one, and a regex it cannot parse stops every module that imports it. */
export const splitAfter = (s, re) => {
  const out = [];
  let from = 0;
  for (const m of s.matchAll(re)) {
    out.push(s.slice(from, m.index + 1));
    from = m.index + 1;
  }
  out.push(s.slice(from));
  return out;
};
/** A long identifier with break points (<wbr>) at its camelCase and snake_case joints: it wraps between its words,
 *  never mid-word ("ERC2771Context|Upgradeable", not "ERC2771ContextUpgradea|ble"). Copied text is unchanged. */
export const nameBreaks = (name) =>
  splitAfter(String(name), /[a-z0-9](?=[A-Z])|_(?=[A-Za-z0-9])/g).map((p, i) => (i ? html`<wbr>${p}` : p));
/** The same for a search summary or an example query, which also breaks after "|", "/" and "," (not in a number list). */
export const idBreaks = (t) =>
  splitAfter(String(t ?? ''), /[|/](?=[^|])|,(?=[^\d\]])|[a-z0-9](?=[A-Z])|_(?=[A-Za-z0-9])/g).map((p, i) => (i ? html`<wbr>${p}` : p));
/** "1 contract", "3 contracts" */
export const plural = (n, one, many = `${one}s`) => `${num(n)} ${Number(n) === 1 ? one : many}`;

/** A duration in seconds as "850 ms", "4.2 s", "3 min 12 s", "2 h 5 min" (a no-break space keeps a number with its unit). */
export function duration(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 1) return `${Math.round(s * 1000)} ms`;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
}

/** Unix seconds as relative time: "just now", "3 min ago", "2 h ago", "5 days ago" (or "in 3 min"). */
export function relTime(unixSec) {
  const t = Number(unixSec);
  if (!Number.isFinite(t) || t <= 0) return '—';
  const d = Date.now() / 1000 - t;
  const a = Math.abs(d);
  const say = (n, u) => (d >= 0 ? `${n} ${u} ago` : `in ${n} ${u}`); // "5 days" never splits
  if (a < 45) return d >= 0 ? 'just now' : 'in a moment';
  if (a < 3600) return say(Math.max(1, Math.round(a / 60)), 'min');
  if (a < 86400) return say(Math.round(a / 3600), 'h');
  if (a < 86400 * 60) return say(Math.round(a / 86400), Math.round(a / 86400) === 1 ? 'day' : 'days');
  return new Date(t * 1000).toISOString().slice(0, 10);
}
/** Unix seconds as a local date and time, for title attributes. */
export const dateTime = (unixSec) => (Number(unixSec) > 0 ? new Date(Number(unixSec) * 1000).toLocaleString() : '');

export const isAddr = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s ?? '').trim());

/**
 * Code features the analyzer records (src/analyze/features.ts), with labels for the UI. This is the fallback for a
 * server that does not list them: codeFeatures() prefers GET /api/features `codeFeatures`, which never drifts.
 */
export const CODE_FEATURES = [
  { id: 'vy:nonreentrant', label: 'Vyper: uses @nonreentrant' },
  { id: 'vy:nonreentrant-shared-key', label: 'Vyper: several functions share one lock key' },
  { id: 'vy:raw-call', label: 'Vyper: raw_call (can send ETH)' },
  { id: 'vy:default-payable', label: 'Vyper: payable __default__' },
  { id: 'vy:selfdestruct', label: 'Vyper: selfdestruct' },
  { id: 'vy:create-forwarder', label: 'Vyper: deploys forwarder clones' },
  { id: 'vy:create-copy', label: 'Vyper: deploys copies (create_copy_of)' },
  { id: 'vy:create-blueprint', label: 'Vyper: deploys from blueprints' },
  { id: 'vy:ecrecover', label: 'Vyper: ecrecover' },
  { id: 'vy:raw-revert', label: 'Vyper: raw_revert' },
  { id: 'sol:delegatecall', label: 'Solidity: delegatecall' },
  { id: 'sol:selfdestruct', label: 'Solidity: selfdestruct' },
  { id: 'sol:tx-origin', label: 'Solidity: tx.origin' },
  { id: 'sol:ecrecover', label: 'Solidity: ecrecover' },
  { id: 'sol:assembly', label: 'Solidity: inline assembly' },
  { id: 'sol:create2', label: 'Solidity: CREATE2' },
  { id: 'sol:low-level-call', label: 'Solidity: low-level .call' },
  { id: 'sol:msg-value-loop', label: 'Solidity: msg.value inside a loop' },
  { id: 'sol:permit', label: 'Solidity: permit()' },
  { id: 'sol:erc2771', label: 'Solidity: ERC-2771 meta-transactions' },
  { id: 'sol:multicall', label: 'Solidity: multicall(bytes[])' },
  { id: 'sol:transient-storage', label: 'Solidity: transient storage' },
  { id: 'sol:unchecked', label: 'Solidity: unchecked blocks' },
  { id: 'factory', label: 'Deploys other contracts' },
];
/** The code features this server's analyzer records ({id, label}): GET /api/features `codeFeatures`, else CODE_FEATURES. */
export function codeFeatures() {
  const list = store.get('features')?.codeFeatures;
  return Array.isArray(list) && list.length ? list.filter((f) => f && typeof f.id === 'string') : CODE_FEATURES;
}
export const featureLabel = (id) => codeFeatures().find((f) => f.id === id)?.label ?? CODE_FEATURES.find((f) => f.id === id)?.label ?? id;

/** How a result row matches the signature. */
export const MATCH_LABELS = { direct: 'source match', 'same-source': 'same source', 'same-code': 'same bytecode', clone: 'clone', proxy: 'proxy' };
/** A match kind as a badge (unknown kinds are shown as plain text). */
export function matchBadge(kind) {
  const k = String(kind ?? '').replace(/[^a-z-]/g, '');
  return html`<span class="badge ${k}">${MATCH_LABELS[k] ?? String(kind ?? '')}</span>`;
}

/** Query fields owned by the core (src/core/registry.ts CORE_QUERY_KEYS). Feature conditions use other keys. */
export const CORE_QUERY_KEYS = Object.freeze([
  'chains',
  'blocks',
  'language',
  'compiler',
  'features',
  'inherits',
  'libraries',
  'sourceRegex',
  'nameRegex',
  'sameCodeAs',
  'sameCodeChain',
  'includeProxies',
  'block',
  'minUsd',
  'limit',
  'value',
  'tokenSelf',
  'label',
]);

/* ------------------------------------------------------------------ store and event bus */

/*
 * Hooks: event listeners, store subscribers and listen()'s DOM listeners here, every() timers below. Each belongs to
 * the feature module whose code made it, or to the core (null), as ownerFromStack(true) reads the call stack when it is
 * made. A rolled-back module may have made hooks already and can go on making them (one that timed out still finishes
 * loading), so they are skipped once loader.disable() names it. The 'disabled' set is declared further down with the
 * registries: hooks read it only when they run, never while this file loads.
 *
 * A list of hooks is a Map fn -> owner: it runs them in the order they were added, and a function added again stays
 * one hook, in its first place. One that two owners added (the core and a module, or two modules) belongs to neither:
 * it is never skipped.
 */
const addHook = (list, fn, owner) => list.set(fn, list.has(fn) && list.get(fn) !== owner ? null : owner);
/** Whether a hook stays silent: the module that made it was rolled back. The core's hooks (null) never do. */
const muted = (owner) => owner !== null && disabled.has(owner);

const state = new Map();
const subs = new Map();

/**
 * A tiny key-value store shared by the shell, the core views and feature modules.
 * Keys the core maintains: 'chains' (GET /api/chains), 'stats' (GET /api/stats), 'features' (GET /api/features),
 * 'health' (GET /api/health), 'result' (the current QueryResult or null), 'query' (the query behind it),
 * 'selection' (selected result rows), 'victims' (Map "<chainId>:<address>" -> replay victim), 'modules' (load report).
 */
export const store = {
  get: (key) => state.get(key),
  /** Store the value, then call the key's subscribers as emit() calls listeners (the same order and rules). */
  set(key, value) {
    state.set(key, value);
    for (const [fn, owner] of [...(subs.get(key) ?? [])]) if (!muted(owner)) guard(`store subscriber (${key})`, () => fn(value));
  },
  update(key, fn) {
    store.set(key, fn(state.get(key)));
  },
  /**
   * Call fn(value) on every set(key). Returns an unsubscribe function. A subscriber a feature module's code adds stops
   * being called once that module is rolled back (loader.disable).
   */
  subscribe(key, fn) {
    const owner = ownerFromStack(true);
    if (!subs.has(key)) subs.set(key, new Map());
    addHook(subs.get(key), fn, owner);
    return () => subs.get(key)?.delete(fn);
  },
};

const listeners = new Map();

/**
 * Subscribe to an app event. Returns an unsubscribe function. Events:
 *   'result'    (QueryResult)        a search finished (also stored as store 'result')
 *   'route'     ({id, rest, query, hash})  a view was rendered
 *   'stats'     (stats)              GET /api/stats refreshed (every 15 s)
 *   'contract'  (contract)           the drawer loaded a contract
 *   'selection' (rows)               the selected result rows changed
 *   'auth'      ({status, message})  an API call needed a token the browser does not have
 * A listener a feature module's code adds (at its top level, after an await, in a render or a timer: whenever) belongs
 * to that module and stops being called once the module is rolled back (loader.disable).
 */
export function on(event, fn) {
  const owner = ownerFromStack(true);
  if (!listeners.has(event)) listeners.set(event, new Map());
  addHook(listeners.get(event), fn, owner);
  return () => listeners.get(event)?.delete(fn);
}
/**
 * Call the event's listeners with the payload, in the order they were added; one that throws is reported and the next
 * ones still run. The listeners are the ones subscribed when the emit starts, but each is checked just before it is
 * called: once a listener rolls a module back (loader.disable), that module's listeners still to come in this emit are
 * skipped too.
 */
export function emit(event, payload) {
  for (const [fn, owner] of [...(listeners.get(event) ?? [])]) if (!muted(owner)) guard(`listener for "${event}"`, () => fn(payload));
}

/**
 * target.addEventListener(type, fn, options), for a feature module's listener on document, window or another target
 * that outlives its views. Like on(), the listener belongs to the module whose code adds it: once that module is
 * rolled back (loader.disable), the next time the listener would run it is removed instead. A plain addEventListener
 * listener goes on running in a rolled-back module whose on() listeners are skipped, so an interaction split between
 * the two would do half its work: a key that navigates, then waits for 'route' to move focus, would only navigate.
 * Each call adds a listener of its own (addEventListener keeps one for a function added twice). Returns a function
 * that removes it.
 */
export function listen(target, type, fn, options) {
  const owner = ownerFromStack(true);
  function listener(event) {
    if (muted(owner)) target.removeEventListener(type, listener, options);
    else fn.call(this, event);
  }
  target.addEventListener(type, listener, options);
  return () => target.removeEventListener(type, listener, options);
}

/** Run fn; report (never rethrow) an exception from extension code. Returns fn's value or `fallback`. */
export function guard(what, fn, fallback) {
  try {
    return fn();
  } catch (e) {
    console.error(`Blast Radius: ${what} failed:`, e);
    return fallback;
  }
}

/* ------------------------------------------------------------------ API */

/** An error from api(): `status` is the HTTP status (0 when the server could not be reached), `body` the parsed body. */
export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** Where the browser signs in: a form the token is pasted into and posted (never put in a URL). */
export const SIGN_IN_URL = '/login';

const AUTH_HELP =
  'This server needs an access token. Ask its operator for it, then sign in at /login by pasting the token into the form: the server keeps a session in an HttpOnly cookie (never the token itself), and every page and API call works after that.';

/**
 * Call the Blast Radius API (same origin only). Resolves with the parsed JSON (or text) body.
 * Rejects with an ApiError carrying the server's message: a 401 keeps the server's text (it names /login, and tells an
 * expired session apart; a generic sign-in help is the fallback) and emits 'auth', 403/429 pass the server's reason
 * through, and a network failure says the server cannot be reached. `body` holds the parsed error body, with any
 * machine-readable fields the server added (`partial`, `unfetched`, ...). `onHeaders`, when given, gets the
 * response's Headers of a successful answer before it resolves.
 *   api('/api/stats')
 *   api('/api/query', { method: 'POST', body: { chains: [1], compiler: '0.3.0' }, signal })
 */
export async function api(path, { method = 'GET', body, signal, headers = {}, onHeaders } = {}) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw new Error('api(): use a same-origin path that starts with /');
  let r;
  try {
    r = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError('Cannot reach the Blast Radius server. Is it still running?', 0, null);
  }
  const ct = r.headers.get('content-type') ?? '';
  let data = null;
  try {
    data = ct.includes('json') ? await r.json() : await r.text();
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    data = null;
  }
  if (r.ok) {
    if (typeof onHeaders === 'function') onHeaders(r.headers);
    return data;
  }
  const said = data && typeof data === 'object' && typeof data.error === 'string' ? data.error : typeof data === 'string' && data.length < 300 && !/</.test(data) ? data.trim() : '';
  let message = said || `The server answered HTTP ${r.status}.`;
  if (r.status === 401 && !/admin token/i.test(said)) {
    message = said || AUTH_HELP;
    emit('auth', { status: 401, message: said });
  } else if (r.status === 429 && !said) message = 'Too many requests. Wait a moment and try again.';
  throw new ApiError(message, r.status, data);
}

/* ------------------------------------------------------------------ chains */

/** Every chain from GET /api/chains (loaded at boot): {id, key, name, short, explorer, nativeSymbol, discovery, indexed, verified, byLanguage, queued, ...}. */
export const chains = () => store.get('chains') ?? [];
export const chainById = (id) => chains().find((c) => c.id === Number(id)) ?? null;
export const chainName = (id) => chainById(id)?.name ?? (Number(id) === 1 ? 'Ethereum' : `Chain ${id}`);
/** The chain's key, safe for a class name (chain-<key>). */
export const chainKey = (id) =>
  String(chainById(id)?.key ?? (Number(id) === 1 ? 'ethereum' : 'other'))
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
/** A small colored chain badge: chainBadge(8453) -> BASE. */
export function chainBadge(id, { long = false } = {}) {
  const c = chainById(id);
  const label = long ? (c?.name ?? chainName(id)) : (c?.short ?? String(id));
  return html`<span class="cbadge chain-${chainKey(id)}" title="${c ? `${c.name} (chain ${c.id})` : `chain ${id}`}">${label}</span>`;
}

/** Block-explorer link for an address on a chain (from GET /api/chains), or null for an unknown chain or bad address. */
export function explorerUrl(chainId, address) {
  if (!isAddr(address)) return null;
  const base = chainById(chainId)?.explorer ?? (Number(chainId) === 1 ? 'https://etherscan.io' : null);
  if (!base || !/^https:\/\/[A-Za-z0-9.-]+(?:\/[\w./-]*)?$/.test(base)) return null;
  return `${base.replace(/\/+$/, '')}/address/${String(address).trim().toLowerCase()}`;
}
/** "Etherscan", "Basescan"... from the explorer host, for link labels. */
export function explorerName(chainId) {
  const base = chainById(chainId)?.explorer ?? 'https://etherscan.io';
  try {
    const host = new URL(base).hostname.replace(/^www\./, '');
    const first = host.split('.').find((p) => p !== 'optimistic') ?? host;
    return first.charAt(0).toUpperCase() + first.slice(1);
  } catch {
    return 'explorer';
  }
}

/* ------------------------------------------------------------------ UI helpers */

/** A security contact as a link when it is a plain email or http(s) URL, else as escaped text. */
export function contactHtml(c) {
  const s = String(c ?? '').trim();
  if (/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(s)) return html`<a href="mailto:${s}">${s}</a>`;
  if (/^https?:\/\/[^\s"'<>`]+$/i.test(s)) return html`<a href="${s}" target="_blank" rel="noopener noreferrer">${s}</a>`;
  return html`<span>${s}</span>`;
}

let toastTimer = null;
/** A short status message at the bottom of the screen. kind: 'info' | 'ok' | 'error'. */
export function toast(message, { kind = 'info', ms = 2600 } = {}) {
  const t = $('#toast');
  if (!t) return;
  t.textContent = String(message);
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), kind === 'error' ? Math.max(ms, 6000) : ms);
}

const dismissedBanners = new Set();

/**
 * A banner under the header (one per id; showing the same id again replaces it). A banner the user dismissed stays
 * dismissed until the page is reloaded, unless `force` is set.
 * content: a string (escaped) or an html`` fragment. kind: 'info' | 'warn' | 'error'.
 */
export function showBanner(id, content, { kind = 'info', dismissible = true, force = false } = {}) {
  const host = $('#banners');
  if (!host) return;
  const key = String(id).replace(/[^\w:.-]/g, '_');
  if (dismissedBanners.has(key) && !force) return;
  dismissedBanners.delete(key);
  let el = host.querySelector(`[data-banner="${key}"]`);
  if (!el) {
    el = document.createElement('div');
    el.dataset.banner = key;
    host.append(el);
  }
  el.className = `banner ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  setHTML(el, html`<div class="banner-body">${content instanceof Raw ? content : String(content)}</div>${dismissible ? html`<button type="button" class="icon-btn banner-x" aria-label="Dismiss">✕</button>` : ''}`);
  el.querySelector('.banner-x')?.addEventListener('click', () => {
    dismissedBanners.add(key);
    el.remove();
  });
}
export function dismissBanner(id) {
  const key = String(id).replace(/[^\w:.-]/g, '_');
  $(`#banners [data-banner="${key}"]`)?.remove();
}

/** Copy text to the clipboard (with a fallback for browsers without the async clipboard). Resolves true on success. */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(String(text));
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = String(text);
    ta.setAttribute('readonly', '');
    ta.className = 'offscreen';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

/** Copy text and say whether it worked (browsers refuse the clipboard outside a click or key press). */
export async function copyAndToast(text, done = 'Copied') {
  const ok = await copyText(text);
  toast(ok ? done : 'Copy failed: the browser blocked clipboard access.', { kind: ok ? 'ok' : 'error' });
  return ok;
}

/** Save text as a file (no server round trip). */
export function downloadText(filename, text, type = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = String(filename).replace(/[^\w.-]+/g, '_');
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * One CSV cell, the same rule as the server's export (src/query/engine.ts csvCell): quoted when needed, and a text cell
 * a spreadsheet would read as a formula (=, +, -, @, a tab or CR first, after any leading whitespace) gets a leading
 * ' so it stays text: names, contacts and evidence are attacker-controlled. Numbers stay numbers; objects are JSON.
 */
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  const scalar = typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint';
  let s;
  if (typeof v === 'string' || scalar) s = String(v);
  else {
    try {
      s = JSON.stringify(v) ?? '';
    } catch {
      s = '';
    }
  }
  if (!scalar && /^(?:[\t\r]|\s*[=+\-@])/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Run fn every `ms` milliseconds (not while the tab is hidden, never two runs at once). `ms` may be a function, read
 * before each wait. A run skipped while the tab was hidden happens as soon as it is shown again (a view first rendered
 * in a background tab does not sit on "Loading…" for a whole interval). Returns stop(); stop.poke() runs fn now (or
 * right after the run in progress) and restarts the wait, e.g. when the interval just got shorter. Views stop it in
 * the cleanup function their render returns. A timer a feature module's code starts belongs to that module (see on()):
 * once the module is rolled back (loader.disable), the next time the timer would run it stops for good instead, as
 * stop() does (a run under way finishes; `ms` is not read again); stop() and stop.poke() can still be called, and then
 * do nothing.
 */
export function every(ms, fn, { immediate = true } = {}) {
  const owner = ownerFromStack(true);
  let stopped = false;
  let busy = false;
  let again = false;
  let missed = false;
  let timer = null;
  const wait = () => (typeof ms === 'function' ? ms() : ms);
  const onVisible = () => {
    if (stopped || document.hidden || !missed) return;
    missed = false;
    poke();
  };
  document.addEventListener?.('visibilitychange', onVisible);
  // Defined before the first tick, which stops the timer at once when the module starting it was rolled back already
  // (one that timed out and goes on loading).
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener?.('visibilitychange', onVisible);
  };
  /** Whether to go no further: stopped, or stopped now because the module that started it was rolled back. */
  const over = () => {
    if (!stopped && muted(owner)) stop();
    return stopped;
  };
  const tick = async () => {
    if (over()) return;
    clearTimeout(timer);
    if (document.hidden) missed = true;
    else if (!busy) {
      busy = true;
      try {
        await fn();
      } catch (e) {
        console.warn('Blast Radius: polling failed:', e);
      } finally {
        busy = false;
      }
    }
    if (over()) return;
    if (again) {
      again = false;
      return tick();
    }
    timer = setTimeout(tick, wait());
  };
  function poke() {
    if (stopped) return;
    if (busy) again = true;
    else tick();
  }
  if (immediate) tick();
  else timer = setTimeout(tick, wait());
  stop.poke = poke;
  return stop;
}

/**
 * Mark a button busy while the work it started runs: `busy` and aria-disabled, never `disabled` (a disabled button
 * drops keyboard focus to the page). Presses meanwhile should be ignored: check isBusy(btn) first.
 */
export function setBusy(btn, on) {
  if (!btn) return;
  btn.classList.toggle('busy', !!on);
  if (on) btn.setAttribute('aria-disabled', 'true');
  else btn.removeAttribute('aria-disabled');
}
/** Whether a button is busy (setBusy) or disabled: a press now should do nothing. */
export const isBusy = (btn) => !!btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true');

/* ------------------------------------------------------------------ links between views */

/** base64url(JSON) for share links: '#/search?q=' + encodeQuery(query). */
export function encodeQuery(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** The inverse of encodeQuery. Throws on anything that is not base64url JSON of an object. */
export function decodeQuery(s) {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const obj = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not a query object');
  return obj;
}
/**
 * A link that opens the search view with this query and runs it: html`<a href="${searchHref(q)}">`. With `run: false`
 * (`#/search?q=…&run=0`) it only loads the query into the form, to refine it: nothing runs (and nothing is valued)
 * until the user presses the run button.
 */
export function searchHref(query, extra = {}) {
  const p = new URLSearchParams({ q: encodeQuery(query) });
  for (const [k, v] of Object.entries(extra)) {
    if (k === 'run') {
      if (v === false) p.set('run', '0');
      continue;
    }
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  }
  return `#/search?${p}`;
}
/** A deep link that opens the contract drawer: #/contract/<chainId>/<address>. */
export const contractHref = (chainId, address) => `#/contract/${encodeURIComponent(String(chainId))}/${encodeURIComponent(String(address).toLowerCase())}`;

/* The shell (app.js) fills these in; modules call the exported wrappers below. */
export const shell = { openContract: null, closeDrawer: null, reloadDrawer: null, replaceRoute: null, navigate: null, refreshNavBadges: null };

/** Open the contract drawer over the current view (and put its deep link in the address bar). */
export const openContract = (chainId, address) => shell.openContract?.(Number(chainId), String(address));
export const closeDrawer = () => shell.closeDrawer?.();
/** Fetch the open drawer's contract again and redraw every section (after a module changed something about it). */
export const reloadDrawer = () => shell.reloadDrawer?.();
/** Poll every nav badge now instead of waiting for its interval (after a module changed what they count). */
export const refreshNavBadges = () => shell.refreshNavBadges?.();
/** Go to a route: navigate('#/index'). Adds a history entry. */
export const navigate = (hash) => (shell.navigate ? shell.navigate(hash) : (location.hash = hash));
/** Change the current view's URL without rendering it again (e.g. a search writing its share link). */
export const replaceRoute = (hash) => (shell.replaceRoute ? shell.replaceRoute(hash) : history.replaceState(history.state, '', hash));

/* ------------------------------------------------------------------ registries */

const REG = { views: [], drawerSections: [], resultActions: [], rowBadges: [], resultColumns: [], searchFields: [], navBadges: [] };
const owners = new WeakMap();
const seq = new WeakMap();
/** What add() calls an item ('result column "x"'), for the message of a module loader.done() rolls back. */
const labels = new WeakMap();
let counter = 0;
/** Who registrations are attributed to while modules load; null once startup is over (see loader.done()). */
let currentOwner = 'core';
/**
 * Feature modules rolled back (loader.disable): their registrations are refused, and the hooks their code made (on()
 * listeners, store subscribers, every() timers, listen() listeners) no longer run. The hooks, further up, read it only
 * when they run, never while this file loads.
 */
const disabled = new Set();
/** Feature modules loader.done() rolled back because a module earlier in the load order kept one of their ids: owner → why. */
const displaced = new Map();
/** Startup's duplicate ids are settled (loader.done()): from now on a duplicate id fails at once. */
let settled = false;

/**
 * The feature module a registration comes from, read from the call stack: the innermost frame under /features/ on
 * this origin ('/features/<name>.js' or a helper in '/features/<name>/'). A module that awaits or uses a timer is
 * still recognized after its import has moved on, so its late registrations are never attributed to whatever loads
 * at that moment, and a module that failed or timed out cannot register anything afterwards. Null when no frame
 * is a feature's (the core, or a stack the browser does not give).
 *
 * With `direct` (for hooks: on(), store.subscribe(), every(), listen()), only the code that called into this file
 * counts: a feature module's frame, else the core (null). The core makes hooks of its own while a module's call is
 * still on the stack (a module's refreshNavBadges() restarts every nav badge's timer; its navigate() can render a core
 * view at once), and those must not go silent with that module.
 */
function ownerFromStack(direct = false) {
  let stack = '';
  try {
    stack = String(new Error().stack ?? '');
  } catch {
    return null;
  }
  const origin = typeof location === 'object' && location?.origin ? location.origin : '';
  for (const line of stack.split('\n')) {
    // The direct caller: the first frame in a script other than this file (the "Error" line, native code and async
    // markers name no script).
    if (direct && (!line.includes('://') || line.includes(SELF))) continue;
    const owner = featureOfFrame(line, origin);
    if (owner || direct) return owner;
  }
  return null;
}
/** This file's frames in a stack: its URL, then ':<line>:<column>'. */
const SELF = `${import.meta.url}:`;
/** The feature module ('feature:<name>') a stack frame is in: '/features/<name>.js' or a helper in '/features/<name>/',
 *  on this origin. Else null. */
function featureOfFrame(line, origin) {
  const i = line.indexOf('/features/');
  if (i < 0) return null;
  if (origin && !line.includes(`${origin}/features/`)) return null;
  const m = line.slice(i + '/features/'.length).match(/^([A-Za-z0-9][A-Za-z0-9._-]{0,99}?)(?:\.js(?=[:?#)\s]|$)|\/)/);
  return m ? `feature:${m[1]}` : null;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/;
const VIEW_ID = /^[a-z][a-z0-9-]{0,39}$/;
const RESERVED_VIEWS = new Set(['contract']);
const isFn = (f) => typeof f === 'function';
const fail = (m) => {
  throw new Error(`web registry: ${m}`);
};

/** Who registered an item: 'core' or 'feature:<name>'. */
export const ownerOf = (item) => owners.get(item) ?? 'core';

function add(kind, item, label) {
  const owner = ownerFromStack() ?? currentOwner;
  if (owner === null) fail(`${label}: registrations are taken while a module's top-level code runs at startup, not later`);
  if (disabled.has(owner)) fail(`${owner} failed to load or timed out and was rolled back; not registering ${label}`);
  // Modules load in parallel, so which of two modules registers an id first depends on the network. During startup
  // both registrations are kept (the registries list the one earlier in the load order), and loader.done() rolls back
  // the later module, as if they had loaded one by one: whichever came first, and even when the earlier module fails
  // meanwhile (then the later one keeps its id). An id the same module or the core holds fails at once, and so does any
  // duplicate once startup is over.
  const held = REG[kind].filter((x) => x.id === item.id).map(ownerOf);
  if (held.includes(owner)) fail(`duplicate ${label} (already registered by ${owner})`);
  if (held.includes('core')) fail(`duplicate ${label} (already registered by core)`);
  if (held.length && settled) fail(`duplicate ${label} (already registered by ${held[0]})`);
  owners.set(item, owner);
  labels.set(item, label);
  seq.set(item, counter++);
  REG[kind].push(item);
  emit('registry', kind);
  return item;
}
const order = (v, d = 100) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const checkId = (id, what) => {
  if (!ID.test(String(id ?? ''))) fail(`${what} needs an id (letters, digits, : . _ -), got ${JSON.stringify(id)}`);
};

/**
 * The sections of the main nav, in the order the sidebar shows them. A view picks one with `group`; a view without
 * one is listed under "More". The first section has no heading; 'help' sits at the foot of the sidebar.
 */
export const NAV_GROUPS = Object.freeze(
  [
    { id: 'search', label: '' },
    { id: 'investigate', label: 'Investigate' },
    { id: 'monitor', label: 'Monitor' },
    { id: 'data', label: 'Data' },
    { id: 'more', label: 'More' },
    { id: 'help', label: '' },
  ].map((g) => Object.freeze(g)),
);
const NAV_GROUP_IDS = new Set(NAV_GROUPS.map((g) => g.id));

/*
 * Line icons on a 24 px grid, drawn with the current text colour (style.css: svg.icon). A view names one with `icon`;
 * modules can draw them with icon(name).
 */
const ICONS = Object.freeze({
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/>',
  functions: '<path d="M8.5 4H7.5a2 2 0 0 0-2 2v3.5L3.5 12l2 2.5V18a2 2 0 0 0 2 2h1"/><path d="M15.5 4h1a2 2 0 0 1 2 2v3.5l2 2.5-2 2.5V18a2 2 0 0 1-2 2h-1"/>',
  code: '<path d="m8.5 7.5-5 4.5 5 4.5"/><path d="m15.5 7.5 5 4.5-5 4.5"/><path d="m13.5 5-3 14"/>',
  bookmark: '<path d="M6.5 4.5h11v15.5l-5.5-3.8-5.5 3.8z"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4.5v4h4"/><path d="M12 8v4.2l3 1.8"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2h7.2a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  contacts: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5a7 7 0 0 1 14 0"/>',
  shield: '<path d="M12 3.5 19 6v5.5c0 4.4-3 7.6-7 9-4-1.4-7-4.6-7-9V6z"/><path d="M12 8.5v4"/><path d="M12 15.8v.2"/>',
  replay: '<circle cx="12" cy="12" r="8.5"/><path d="M10.2 8.8v6.4l5.2-3.2z"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
  bell: '<path d="M6.5 16.5v-5a5.5 5.5 0 0 1 11 0v5l1.5 2h-14z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>',
  droplet: '<path d="M12 3.5s6 6.4 6 10.6a6 6 0 0 1-12 0C6 9.9 12 3.5 12 3.5z"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="2.8"/><path d="M5 6v12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V6"/><path d="M5 12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8"/>',
  verified: '<circle cx="12" cy="12" r="8.5"/><path d="m8.3 12.3 2.5 2.5 5-5.1"/>',
  terminal: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="m7.5 9.5 3 2.5-3 2.5"/><path d="M12.5 15h4"/>',
  help: '<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.6a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.6"/><path d="M12 16.8v.2"/>',
  signout: '<path d="M9.5 4.5h-3a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h3"/><path d="m15 8 4 4-4 4"/><path d="M19 12H9.5"/>',
  dot: '<circle cx="12" cy="12" r="3"/>',
});

/** An icon from the shell's set (unknown names draw a dot). Decorative: screen readers skip it. */
export const icon = (name) =>
  raw(`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[Object.prototype.hasOwnProperty.call(ICONS, name) ? name : 'dot']}</svg>`);
export const ICON_NAMES = Object.freeze(Object.keys(ICONS));

/**
 * A page of the app at #/<id>[/<rest>][?query].
 *   { id, title, nav?: string | boolean, order?, group?: NAV_GROUPS id, icon?: ICON_NAMES name, render(el, { id, rest, query, hash }) }
 * render may return a cleanup function (or a promise of one) that runs when the user leaves the view.
 */
export function registerView(v) {
  if (!v || !VIEW_ID.test(String(v.id ?? ''))) fail(`view id must be lower-case letters, digits and -, got ${JSON.stringify(v?.id)}`);
  if (RESERVED_VIEWS.has(v.id)) fail(`view id "${v.id}" is reserved`);
  if (typeof v.title !== 'string' || !v.title) fail(`view ${v.id} needs a title`);
  if (!isFn(v.render)) fail(`view ${v.id} needs a render(el, params) function`);
  if (v.group !== undefined && !NAV_GROUP_IDS.has(v.group)) fail(`view ${v.id}: group must be one of ${[...NAV_GROUP_IDS].join(', ')}, got ${JSON.stringify(v.group)}`);
  if (v.icon !== undefined && !ICON_NAMES.includes(v.icon)) fail(`view ${v.id}: icon must be one of ${ICON_NAMES.join(', ')}, got ${JSON.stringify(v.icon)}`);
  return add(
    'views',
    { id: v.id, title: v.title, nav: v.nav === undefined ? true : v.nav, order: order(v.order), group: v.group ?? 'more', icon: v.icon ?? 'dot', render: v.render },
    `view "${v.id}"`,
  );
}

/**
 * A section of the contract drawer.
 *   { id, order?, title?: string | (contract) => string, render(contract) -> Raw | '' | Promise<Raw | ''>, after?(el, contract) }
 * Core sections: overview 10, features 20, libraries 30, source 90. Return '' to leave the section out.
 */
export function registerDrawerSection(s) {
  checkId(s?.id, 'drawer section');
  if (!isFn(s.render)) fail(`drawer section ${s.id} needs a render(contract) function`);
  if (s.title !== undefined && typeof s.title !== 'string' && !isFn(s.title)) fail(`drawer section ${s.id}: title must be a string or a function`);
  if (s.after !== undefined && !isFn(s.after)) fail(`drawer section ${s.id}: after must be a function`);
  return add('drawerSections', { id: s.id, order: order(s.order), title: s.title, render: s.render, after: s.after }, `drawer section "${s.id}"`);
}

/**
 * A button in the results toolbar.
 *   { id, label: string | (result, selectedRows) => string, order?, title?, enabled?(result, selectedRows), run(result, selectedRows) }
 * run may return a promise: the button stays busy until it settles, and a rejection is shown as an error toast.
 */
export function registerResultAction(a) {
  checkId(a?.id, 'result action');
  if (typeof a.label !== 'string' && !isFn(a.label)) fail(`result action ${a.id} needs a label`);
  if (!isFn(a.run)) fail(`result action ${a.id} needs a run(result, selectedRows) function`);
  if (a.enabled !== undefined && !isFn(a.enabled)) fail(`result action ${a.id}: enabled must be a function`);
  return add('resultActions', { id: a.id, label: a.label, order: order(a.order), title: a.title, enabled: a.enabled, run: a.run }, `result action "${a.id}"`);
}

/** A badge next to a result row's contract name: { id, order?, render(row) -> Raw | '' }. */
export function registerRowBadge(b) {
  checkId(b?.id, 'row badge');
  if (!isFn(b.render)) fail(`row badge ${b.id} needs a render(row) function`);
  return add('rowBadges', { id: b.id, order: order(b.order), render: b.render }, `row badge "${b.id}"`);
}

/**
 * A column of the results table.
 *   { id, title, order?, render(row) -> Raw | string, sort?(a, b) -> number, className? }
 * Core columns: rank 0, chain 10, contract 20, value 30, match 40, contact 50 (feature columns default to 100).
 */
export function registerResultColumn(c) {
  checkId(c?.id, 'result column');
  if (typeof c.title !== 'string') fail(`result column ${c.id} needs a title`);
  if (!isFn(c.render)) fail(`result column ${c.id} needs a render(row) function`);
  if (c.sort !== undefined && !isFn(c.sort)) fail(`result column ${c.id}: sort must be a function`);
  const className = String(c.className ?? '').replace(/[^\w -]/g, '');
  return add(
    'resultColumns',
    { id: c.id, title: c.title, order: order(c.order), render: c.render, sort: c.sort, className, defaultDir: c.defaultDir === 'desc' ? 'desc' : 'asc' },
    `result column "${c.id}"`,
  );
}

/**
 * Extra inputs in the search form.
 *   { id, order?, mode?: 'signature' | 'example' | 'both', keys?: string[], render(state) -> Raw,
 *     read(formEl) -> partial query, load(query, formEl), after?(el, state) }
 * state: { query, chains, mode }. keys: the query fields this input owns (they are left out of the "Extra
 * conditions" box). Name your inputs after your feature (name="alerts-only") so they never collide.
 */
export function registerSearchField(f) {
  checkId(f?.id, 'search field');
  for (const k of ['render', 'read', 'load']) if (!isFn(f[k])) fail(`search field ${f.id} needs a ${k}() function`);
  if (f.after !== undefined && !isFn(f.after)) fail(`search field ${f.id}: after must be a function`);
  if (f.keys !== undefined && !(Array.isArray(f.keys) && f.keys.every((k) => typeof k === 'string'))) fail(`search field ${f.id}: keys must be a list of query field names`);
  const mode = f.mode === 'example' || f.mode === 'both' ? f.mode : 'signature';
  return add(
    'searchFields',
    { id: f.id, order: order(f.order), mode, keys: [...(f.keys ?? [])], render: f.render, read: f.read, load: f.load, after: f.after },
    `search field "${f.id}"`,
  );
}

/**
 * A small counter on a nav item.
 *   { id, viewId, poll(): Promise<number | string | null>, everyMs? (default 15000, at least 3000), kind?: 'info' | 'hot',
 *     label?: string | (value) => string }
 * null, 0 and '' hide the badge. Polling pauses while the tab is hidden. `label` says what the number counts
 * ("500 targets still new in open cases"): it is the badge's tooltip and what screen readers read.
 */
export function registerNavBadge(b) {
  checkId(b?.id, 'nav badge');
  if (!VIEW_ID.test(String(b.viewId ?? ''))) fail(`nav badge ${b.id} needs the viewId of a view`);
  if (!isFn(b.poll)) fail(`nav badge ${b.id} needs a poll() function`);
  if (b.label !== undefined && typeof b.label !== 'string' && !isFn(b.label)) fail(`nav badge ${b.id}: label must be a string or a function`);
  const everyMs = Math.max(3000, Number(b.everyMs) || 15000);
  return add('navBadges', { id: b.id, viewId: b.viewId, poll: b.poll, everyMs, kind: b.kind === 'hot' ? 'hot' : 'info', label: b.label }, `nav badge "${b.id}"`);
}

/**
 * Ties sort by who registered: the core first, then the feature modules in the app's load order (loader.order), each
 * module's own registrations in the order it made them. Feature modules load in parallel and run in whatever order
 * their files arrive, so registration time alone would make the order depend on the network.
 */
const ranks = new Map();
const rankOfOwner = (owner) => (owner === 'core' ? 0 : (ranks.get(owner) ?? ranks.size + 1));
const rankOf = (item) => rankOfOwner(ownerOf(item));
const bySeq = (a, b) => rankOf(a) - rankOf(b) || (seq.get(a) ?? 0) - (seq.get(b) ?? 0);
const byOrder = (a, b) => a.order - b.order || bySeq(a, b);
/** A registry's items, one per id: while two modules hold the same id (until loader.done()), the earlier one in the
 *  load order. */
function listed(kind) {
  const items = REG[kind];
  const first = new Map();
  for (const x of items) {
    const f = first.get(x.id);
    if (!f || bySeq(x, f) < 0) first.set(x.id, x);
  }
  return first.size === items.length ? items.slice() : items.filter((x) => first.get(x.id) === x);
}
export const views = () => listed('views').sort(byOrder);
export const drawerSections = () => listed('drawerSections').sort(byOrder);
export const resultActions = () => listed('resultActions').sort(byOrder);
export const rowBadges = () => listed('rowBadges').sort(byOrder);
export const resultColumns = () => listed('resultColumns').sort(byOrder);
export const searchFields = () => listed('searchFields').sort(byOrder);
export const navBadges = () => listed('navBadges').sort(bySeq);

/**
 * The feature modules' deadline (app.js): guard(p) settles as p does, unless it is still waiting when `idleMs` pass with
 * no progress, or `maxMs` after the start. Progress is a call to progress() (a file of the app finished downloading) or
 * a guarded promise settling. The modules download together and share the link, so on a slow one the last of them can
 * need far more than `idleMs` from the start while files keep arriving. When nothing arrives for `idleMs`, only the
 * first one still waiting (in the order guard() was called) fails, and the next one gets `idleMs` more, as when they
 * loaded one by one: a stalled download fails `idleMs` after the last arrival, and a link or server that pauses
 * costs one module per `idleMs`, not all of them. At `maxMs` every one still waiting fails. stop() ends it: its timers
 * are cleared and later progress is ignored.
 */
export function loadDeadline({ idleMs, maxMs }) {
  let done = false;
  let idle = null;
  const waiting = []; // the reject functions of the guards still waiting, in guard() order
  const failFirst = () => {
    idle = null;
    waiting.shift()?.(new Error(`did not finish loading: nothing arrived for ${idleMs / 1000} s`));
    if (waiting.length) progress(); // the next one waiting gets its own idleMs
  };
  const progress = () => {
    if (done) return;
    clearTimeout(idle);
    idle = setTimeout(failFirst, idleMs);
  };
  const stop = () => {
    done = true;
    clearTimeout(idle);
    clearTimeout(max);
  };
  const max = setTimeout(() => {
    stop();
    for (const reject of waiting.splice(0)) reject(new Error(`did not finish loading within ${maxMs / 1000} s`));
  }, maxMs);
  progress();
  return {
    progress,
    guard: (p) =>
      new Promise((resolve, reject) => {
        waiting.push(reject);
        if (idle === null) progress();
        const settle = (fn, v) => {
          const i = waiting.indexOf(reject);
          if (i < 0) return; // failed already: the deadline answered for it
          waiting.splice(i, 1);
          fn(v);
          progress();
        };
        Promise.resolve(p).then(
          (v) => settle(resolve, v),
          (e) => settle(reject, e),
        );
      }),
    stop,
  };
}

/**
 * Used by the module loader in app.js: order the feature modules, roll a failed module back, and close registration
 * when startup is over. A registration is attributed to the feature module in its call stack when there is one (so a
 * module that registers after an await is still recognized, and modules loading in parallel never mix), else to the
 * owner begin() named (the core when none is: app.js loads every module at once and never names one).
 */
export const loader = {
  /** The feature modules about to load, in the app's order: registries sort their ties by it (see bySeq). */
  order(owners) {
    ranks.clear();
    owners.forEach((owner, i) => ranks.set(owner, i + 1));
  },
  begin(owner) {
    currentOwner = owner;
  },
  /** Registrations go to the core again: startup goes on (its duplicate ids are settled by done()). */
  end() {
    currentOwner = 'core';
    settled = false;
  },
  /**
   * Startup is over: every module has settled. Duplicate ids are settled as if the modules had loaded one by one: in
   * the load order (the core first), a module that still holds an id an earlier module kept is rolled back
   * (loader.displaced() says why). From now on a duplicate id fails at once, and a registration no feature module's
   * code makes is refused (it throws).
   */
  done() {
    const kept = new Map(); // `${kind} ${id}` -> the owner that keeps it
    const all = Object.keys(REG).flatMap((kind) => REG[kind].map((x) => ({ kind, x, owner: ownerOf(x) })));
    const byRank = [...new Set(all.map((e) => e.owner))].sort((a, b) => rankOfOwner(a) - rankOfOwner(b));
    for (const owner of byRank) {
      const mine = all.filter((e) => e.owner === owner);
      const lost = mine.find((e) => kept.has(`${e.kind} ${e.x.id}`));
      if (lost) {
        const by = kept.get(`${lost.kind} ${lost.x.id}`);
        const removed = loader.disable(owner);
        displaced.set(owner, { error: `web registry: duplicate ${labels.get(lost.x)} (also registered by ${by}, which loads first)`, removed });
        continue;
      }
      for (const e of mine) kept.set(`${e.kind} ${e.x.id}`, owner);
    }
    settled = true;
    currentOwner = null;
  },
  /**
   * Roll `owner` back: remove everything it registered and refuse its later registrations. Its code may still run (a
   * module that timed out goes on loading), so its hooks go quiet too, the ones it makes later included: its on()
   * listeners and store subscribers are skipped from now on (in an emit or a store.set() under way too: the ones not
   * called yet), and each of its every() timers and listen() listeners stops for good the next time it would run.
   * What it set up otherwise goes on (a plain addEventListener listener, a setTimeout, an await under way): a module
   * that adds its document and window listeners with plain addEventListener could still act on a key or a click once
   * rolled back, and miss the on() listener that would finish the job. Returns how many items were removed.
   */
  disable(owner) {
    if (owner === 'core') return 0;
    disabled.add(owner);
    let n = 0;
    for (const kind of Object.keys(REG)) {
      const keep = REG[kind].filter((x) => ownerOf(x) !== owner);
      n += REG[kind].length - keep.length;
      REG[kind] = keep;
      emit('registry', kind);
    }
    return n;
  },
  /** Why done() rolled `owner` back: a module earlier in the load order kept one of its ids ({ error, removed }), or
   *  null. */
  displaced(owner) {
    return displaced.get(owner) ?? null;
  },
  /** What `owner` registered, by kind (kinds with none left out). */
  count(owner) {
    const out = {};
    for (const kind of Object.keys(REG)) {
      const n = REG[kind].filter((x) => ownerOf(x) === owner).length;
      if (n) out[kind] = n;
    }
    return out;
  },
};
