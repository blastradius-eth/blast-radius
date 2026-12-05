// Autocomplete for the search form, driven by GET /api/search-ux/suggest: one keyboard-navigable listbox (ARIA
// combobox pattern) shared by every input it serves. It attaches by event delegation, so inputs the search view
// re-renders (library rows) are covered without re-wiring:
//   - any element with data-suggest="<field>" [data-suggest-kind="whole|compiler|inherits|regex-name"] (the hook the
//     core search view is asked to add, see the search-ux doc) or data-search-ux-suggest="<field>" (our own inputs);
//   - until then, the core search form's inputs by their names: compiler, #feature-input, inherits, library files,
//     nameRegex.
// Keys: ArrowDown/ArrowUp move (ArrowDown also opens), Enter picks, Escape closes, Home/End jump. Values come from the
// index (attacker-controlled names), so every option is built with html`` and inserted as text.

import { api, featureLabel, html, listen, num, setHTML } from '../../lib.js';
import { applySuggestion, tokenAt } from './logic.js';

const CORE_TARGETS = [
  ['#qform input[name="compiler"]', 'compiler', 'compiler'],
  ['#qform #feature-input', 'features', 'whole'],
  ['#qform textarea[name="inherits"]', 'inherits', 'inherits'],
  ['#qform #libs input[data-k="file"]', 'libFiles', 'whole'],
  ['#qform input[name="nameRegex"]', 'names', 'regex-name'],
];
const FIELDS = new Set(['features', 'inherits', 'libraries', 'libFiles', 'compiler', 'names']);
const KINDS = new Set(['whole', 'compiler', 'inherits', 'regex-name']);
const DEBOUNCE_MS = 120;
const LIMIT = 8;

/** The suggest field and token kind for an element, or null when autocomplete does not serve it. */
export function targetOf(el) {
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || el.disabled || el.readOnly) return null;
  const own = el.dataset.searchUxSuggest ?? el.dataset.suggest;
  if (own && FIELDS.has(own)) return { field: own, kind: KINDS.has(el.dataset.suggestKind) ? el.dataset.suggestKind : 'whole' };
  for (const [sel, field, kind] of CORE_TARGETS) if (el.matches(sel)) return { field, kind };
  return null;
}

const S = { el: null, target: null, items: [], active: -1, timer: null, ac: null, seq: 0, list: null, announce: () => {} };

function listEl() {
  if (S.list?.isConnected) return S.list;
  const ul = document.createElement('ul');
  ul.id = 'search-ux-ac';
  ul.className = 'sux-ac';
  ul.setAttribute('role', 'listbox');
  ul.setAttribute('aria-label', 'Suggestions from the index');
  ul.hidden = true;
  // mousedown, not click: keep the focus in the input while picking.
  ul.addEventListener('mousedown', (e) => {
    const li = e.target instanceof Element ? e.target.closest('[data-i]') : null;
    if (!li) return;
    e.preventDefault();
    pick(Number(li.dataset.i), { viaMouse: true });
  });
  document.body.append(ul);
  S.list = ul;
  return ul;
}

function attach(el, target) {
  if (S.el === el) return;
  detach();
  S.el = el;
  S.target = target;
  if (el instanceof HTMLInputElement) {
    el.setAttribute('role', 'combobox');
    // The native datalist would pop up next to ours: this listbox replaces it while the input is served.
    if (el.hasAttribute('list')) {
      el.dataset.suxList = el.getAttribute('list');
      el.removeAttribute('list');
    }
  }
  el.setAttribute('aria-autocomplete', 'list');
  el.setAttribute('aria-controls', listEl().id);
  el.setAttribute('aria-expanded', 'false');
}

function detach() {
  close();
  if (S.el) {
    S.el.removeAttribute('aria-activedescendant');
    S.el.setAttribute('aria-expanded', 'false');
  }
  S.el = null;
  S.target = null;
}

function close() {
  clearTimeout(S.timer);
  S.ac?.abort();
  S.ac = null;
  S.items = [];
  S.active = -1;
  if (S.list) {
    S.list.hidden = true;
    S.list.replaceChildren();
  }
  if (S.el) {
    S.el.setAttribute('aria-expanded', 'false');
    S.el.removeAttribute('aria-activedescendant');
  }
}

const isOpen = () => !!S.list && !S.list.hidden && S.items.length > 0;

/** The chain to suggest for: the one chain picked in the form, or every chain. */
function chainParam() {
  const picked = [...document.querySelectorAll('#qform input[name="chain"]:checked')];
  return picked.length === 1 && /^\d+$/.test(picked[0].value) ? `&chain=${picked[0].value}` : '';
}

function schedule(now = false) {
  clearTimeout(S.timer);
  S.timer = setTimeout(load, now ? 0 : DEBOUNCE_MS);
}

async function load() {
  const el = S.el;
  const target = S.target;
  if (!el || !target || document.activeElement !== el) return;
  const t = tokenAt(target.kind, el.value, el.selectionStart ?? el.value.length);
  if (t.text === null || t.text.length > 120) return close();
  S.ac?.abort();
  const ac = new AbortController();
  S.ac = ac;
  const seq = ++S.seq;
  let res;
  try {
    res = await api(`/api/search-ux/suggest?field=${encodeURIComponent(target.field)}&prefix=${encodeURIComponent(t.text)}&limit=${LIMIT}${chainParam()}`, { signal: ac.signal });
  } catch (e) {
    if (e?.name !== 'AbortError' && seq === S.seq) close();
    return;
  }
  if (seq !== S.seq || S.el !== el || document.activeElement !== el) return;
  // A suggestion equal to what is typed adds nothing.
  const items = (Array.isArray(res?.items) ? res.items : []).filter((i) => typeof i?.value === 'string' && i.value !== t.text);
  render(items);
}

function render(items) {
  const ul = listEl();
  S.items = items;
  S.active = -1;
  if (!items.length) return close();
  const field = S.target?.field;
  setHTML(
    ul,
    html`${items.map(
      (it, i) =>
        html`<li role="option" id="search-ux-ac-${i}" class="sux-opt" data-i="${i}" aria-selected="false">
          <span class="sux-v">${it.value}</span><span class="sux-n" title="${`${num(it.count)} contracts in the index`}">${num(it.count)}</span>
          ${field === 'features' && featureLabel(it.value) !== it.value
            ? html`<span class="sux-d">${featureLabel(it.value)}</span>`
            : it.detail
              ? html`<span class="sux-d">${it.detail}</span>`
              : ''}
        </li>`,
    )}`,
  );
  ul.hidden = false;
  position();
  S.el?.setAttribute('aria-expanded', 'true');
  S.announce(`${items.length} ${items.length === 1 ? 'suggestion' : 'suggestions'} from the index. Arrow keys to choose, Enter to pick.`);
}

function position() {
  if (!S.el || !S.list || S.list.hidden) return;
  const r = S.el.getBoundingClientRect();
  if (!r.width && !r.height) return close();
  S.list.style.top = `${Math.round(r.bottom + window.scrollY + 2)}px`;
  S.list.style.left = `${Math.round(r.left + window.scrollX)}px`;
  S.list.style.minWidth = `${Math.round(Math.max(220, r.width))}px`;
}

function setActive(i) {
  if (!isOpen()) return;
  const n = S.items.length;
  S.active = ((i % n) + n) % n;
  for (const li of S.list.querySelectorAll('[data-i]')) {
    const on = Number(li.dataset.i) === S.active;
    li.setAttribute('aria-selected', String(on));
    li.classList.toggle('active', on);
    if (on) li.scrollIntoView({ block: 'nearest' });
  }
  S.el?.setAttribute('aria-activedescendant', `search-ux-ac-${S.active}`);
}

function pick(i, { viaMouse = false } = {}) {
  const el = S.el;
  const target = S.target;
  const it = S.items[i];
  if (!el || !target || !it) return;
  const next = applySuggestion(target.kind, el.value, el.selectionStart ?? el.value.length, it.value);
  close();
  el.value = next.value;
  el.setSelectionRange?.(next.caret, next.caret);
  // Let the form's own listeners see the change (the library rows keep their state from input events).
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  S.announce(`Picked ${it.value}`);
  // The feature box turns its value into a chip on Enter: a mouse pick does the same.
  if (viaMouse && el.matches('#qform #feature-input')) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
}

function onKeyDown(e) {
  const el = e.target;
  if (el !== S.el || e.isComposing) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!isOpen()) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        schedule(true);
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    setActive(S.active + (e.key === 'ArrowDown' ? 1 : -1) + (S.active === -1 && e.key === 'ArrowUp' ? 1 : 0));
  } else if ((e.key === 'Home' || e.key === 'End') && isOpen() && S.active !== -1) {
    e.preventDefault();
    setActive(e.key === 'Home' ? 0 : S.items.length - 1);
  } else if (e.key === 'Enter' && isOpen() && S.active !== -1) {
    const feature = el.matches('#qform #feature-input');
    pick(S.active);
    // The feature box adds the picked value as a chip on this same Enter; anywhere else Enter must not submit.
    if (!feature) {
      e.preventDefault();
      e.stopPropagation();
    }
  } else if (e.key === 'Escape' && isOpen()) {
    e.preventDefault();
    e.stopPropagation();
    close();
  } else if (e.key === 'Tab') close();
}

/**
 * Wire the listbox once (module top level). `announce` speaks through the module's aria-live region. The listeners
 * that open, fill and drive the list go through listen(), so a rolled-back search-ux stops suggesting. The two that
 * only close it (focus leaving the field, another page) stay plain listeners: a list open when the module is rolled
 * back still closes then, instead of staying over the page.
 */
export function initAutocomplete({ announce } = {}) {
  if (typeof announce === 'function') S.announce = announce;
  listen(document, 'focusin', (e) => {
    const t = targetOf(e.target);
    if (t) attach(e.target, t);
    else if (S.el && e.target !== S.el && !S.list?.contains(e.target)) detach();
  });
  listen(document, 'input', (e) => {
    if (e.target === S.el && e.isTrusted) schedule();
  });
  // Capture: run before the form's own Enter handling (the feature box, implicit submit).
  listen(document, 'keydown', onKeyDown, true);
  document.addEventListener('focusout', (e) => {
    if (e.target !== S.el) return;
    setTimeout(() => {
      if (S.el && document.activeElement !== S.el) close();
    }, 0);
  });
  listen(window, 'resize', position);
  listen(window, 'scroll', position, { passive: true });
  window.addEventListener('hashchange', detach);
}

/** For the shortcut layer: is the suggestion list showing? */
export const suggestionsOpen = isOpen;
