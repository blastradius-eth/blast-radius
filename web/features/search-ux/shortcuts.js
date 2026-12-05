// Keyboard shortcuts: '/' focuses the search form, 'g s|i|r|v|h' go to Search, Index, Runs, Saved and Query help,
// 'j'/'k' move a row cursor through the rows on screen (search results, runs, saved searches, a diff), 'o'/'Enter'
// open the row, 'x' selects it, '?' shows the list, Escape closes. Never while typing in a field, never with
// Ctrl/Alt/Meta, never while a modal is up (any <dialog>, the contract drawer) or focus is in a dialog: the rules are
// keyDecision() in logic.js. Every move is announced through an aria-live region, so the cursor works with a screen
// reader too.

import { $, $$, html, listen, navigate, on, openContract, setHTML } from '../../lib.js';
import { SHORTCUTS, createSequencer, keyDecision, rowText, shortcutKey } from './logic.js';
import { suggestionsOpen } from './autocomplete.js';

let live = null;
/** Say something to screen readers (polite), once. */
export function announce(message) {
  if (!live?.isConnected) {
    live = document.createElement('div');
    live.id = 'search-ux-live';
    live.className = 'sr-only';
    live.setAttribute('aria-live', 'polite');
    live.setAttribute('role', 'status');
    document.body.append(live);
  }
  live.textContent = '';
  // A fresh text node after a tick, so the same message twice is still read.
  setTimeout(() => {
    if (live) live.textContent = String(message ?? '');
  }, 30);
}

const GO = { 'go:search': '#/search', 'go:index': '#/index', 'go:runs': '#/search-ux-runs', 'go:saved': '#/search-ux-saved', 'go:help': '#/search-ux-help' };
const seq = createSequencer(SHORTCUTS);

const isTyping = (el) =>
  el instanceof HTMLElement &&
  (el.isContentEditable ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(el.type)));
const drawerOpen = () => {
  const d = $('#drawer');
  return !!d && !d.hidden;
};
/** A modal other than our shortcut list is showing: the nav menu (body.menu-open: the page behind it is inert), an open
 *  <dialog> (any module's), or an aria-modal element on screen. */
const modalOpen = () => document.body.classList.contains('menu-open') || $$('dialog[open], [aria-modal="true"]').some((d) => d !== dialog && !d.hidden && d.getClientRects().length > 0);
const DIALOGISH = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
const viewEl = () => $('#app [data-view]');

/** The rows the cursor moves through in the current view. */
function rows() {
  const v = viewEl();
  if (!v) return [];
  if (v.dataset.view === 'search') return $$('#tbody tr[data-key]', v);
  return $$('[data-sux-row]', v).filter((r) => r.offsetParent !== null);
}

let lastIndex = new Map();
function currentIndex(list) {
  const a = document.activeElement;
  const i = list.findIndex((r) => r === a || r.contains(a));
  if (i !== -1) return i;
  const v = viewEl();
  const remembered = v ? lastIndex.get(`${v.dataset.view}|${location.hash}`) : undefined;
  return remembered !== undefined && remembered < list.length ? remembered : -1;
}

function rowLabel(r) {
  if (r.dataset.suxLabel) return r.dataset.suxLabel;
  const nameEl = r.querySelector('.name');
  // The name's own text, without the badges nested in it; the badges (in the name and after it) are read apart.
  const name = nameEl ? [...nameEl.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join('') : '';
  const badges = $$('.badge', r.querySelector('td.contract') ?? nameEl?.parentElement ?? r).map((b) => b.textContent);
  const addr = r.querySelector('.addr')?.textContent ?? '';
  const val = r.querySelector('td.val')?.firstChild?.textContent ?? '';
  return rowText({ name, badges, addr, val });
}

/**
 * The bottom of a sticky or fixed element (the app's header, a sticky table head) that covers the point (x, y) above
 * `row`, or null when the row itself is on top there.
 */
function coverBottom(row, x, y) {
  for (const el of document.elementsFromPoint(x, y)) {
    if (row.contains(el)) return null;
    for (let p = el; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const pos = getComputedStyle(p).position;
      if (pos === 'sticky' || pos === 'fixed') return p.getBoundingClientRect().bottom;
    }
  }
  return null;
}

/**
 * Scroll a row into view, and out from under sticky headers: scrollIntoView({block: 'nearest'}) puts a row it scrolls
 * up to at the very top of the viewport, where the app's sticky header covers it (unless the page reserves the header's
 * height with scroll-padding-top).
 */
function reveal(row) {
  row.scrollIntoView({ block: 'nearest' });
  for (let i = 0; i < 3; i++) {
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0) return;
    const x = Math.min(Math.max(rect.left + 12, 0), window.innerWidth - 1);
    const bottom = coverBottom(row, x, Math.max(0, rect.top + 2));
    if (bottom === null || bottom <= rect.top) return;
    window.scrollBy(0, rect.top - bottom - 8);
  }
}

function moveCursor(step) {
  const list = rows();
  if (!list.length) return announce('No rows here to move through.');
  const i = currentIndex(list);
  const next = i === -1 ? (step > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, i + step));
  const r = list[next];
  if (!r.hasAttribute('tabindex')) r.tabIndex = -1;
  r.focus({ preventScroll: true });
  reveal(r);
  const v = viewEl();
  if (v) lastIndex.set(`${v.dataset.view}|${location.hash}`, next);
  const edge = next === i ? (step > 0 ? ' (last row on this page)' : ' (first row)') : '';
  announce(`Row ${next + 1} of ${list.length}${edge}: ${rowLabel(r)}`);
}

function activeRow() {
  const list = rows();
  const i = currentIndex(list);
  return i === -1 ? null : list[i];
}

function openRow() {
  const r = activeRow();
  if (!r) return announce('Move to a row first with j or k.');
  if (r.dataset.key) {
    const k = r.dataset.key;
    const at = k.indexOf(':');
    return openContract(Number(k.slice(0, at)), k.slice(at + 1));
  }
  const target = r.querySelector('[data-sux-open]');
  if (target instanceof HTMLElement) target.click();
  else announce('This row has nothing to open.');
}

function toggleRow() {
  const r = activeRow();
  if (!r) return announce('Move to a row first with j or k.');
  const box = r.querySelector('input[type="checkbox"]');
  if (!(box instanceof HTMLInputElement) || box.disabled) return announce('This row cannot be selected.');
  box.click();
  announce(`${box.checked ? 'Selected' : 'Deselected'}: ${rowLabel(r)}`);
}

/** Whether a URL names the search page ('', '#/', '#/search', a share link), not another page or an in-page anchor. */
const isSearchUrl = (h) => h === '' || h === '#' || /^#\/(search)?(?:[/?]|$)/i.test(h);

/** Stops waiting for the search page ('/' pressed again before it rendered: one wait is enough). */
let stopWaiting = null;

function focusSearch() {
  stopWaiting?.();
  const go = () => {
    const pane = $('#qform [data-pane]:not([hidden])');
    const input = pane && $$('input, textarea', pane).find((x) => !x.disabled && x.offsetParent !== null && !['checkbox', 'radio', 'hidden'].includes(x.type));
    if (!input) return;
    input.focus();
    // Focus can be refused (the page is inert under the open menu): then there is nothing to say.
    if (document.activeElement === input) announce('Search form');
  };
  if (viewEl()?.dataset.view === 'search') return go();
  // The form is there once the search page has rendered: right away, or (during startup) once the app has what the page
  // needs. Before the first render, a URL that names the search page (a share link) is rendered as it is: '/' waits for
  // it rather than replacing it with the bare search page. Focus then moves only if it is still where the key was
  // pressed, on the page the router focused, or where the search page put it while rendering: never out of the drawer,
  // the menu, or a field the user moved to meanwhile. Going to another page first (a link, Back) ends the wait.
  const from = document.activeElement;
  // A nav link counts by its view: the nav keeps its links while modules add theirs, but should the one that had focus
  // be replaced all the same, focus on the link that took its place is still focus left where the key was pressed.
  const fromNav = from instanceof Element ? (from.closest('#nav a[data-nav]')?.dataset.nav ?? null) : null;
  const onFromNav = (a) => fromNav !== null && a instanceof HTMLElement && a.matches('#nav a[data-nav]') && a.dataset.nav === fromNav;
  const stop = () => {
    off();
    window.removeEventListener('hashchange', away);
    if (stopWaiting === stop) stopWaiting = null;
  };
  const away = () => {
    if (!isSearchUrl(location.hash)) stop();
  };
  const off = on('route', (e) => {
    stop();
    if (e?.id !== 'search') return;
    setTimeout(() => {
      if (drawerOpen() || modalOpen()) return;
      const a = document.activeElement;
      if ([from, document.body, $('#app')].includes(a) || onFromNav(a) || (e.el instanceof Element && e.el.contains(a))) go();
    }, 0);
  });
  window.addEventListener('hashchange', away);
  stopWaiting = stop;
  if (viewEl() || !isSearchUrl(location.hash)) navigate('#/search');
}

/* ------------------------------------------------------------------ the '?' overlay */

let dialog = null;
let returnFocus = null;

function overlay() {
  if (dialog?.isConnected) return dialog;
  dialog = document.createElement('dialog');
  dialog.id = 'search-ux-keys';
  dialog.className = 'sux-dialog';
  dialog.setAttribute('aria-labelledby', 'search-ux-keys-title');
  setHTML(
    dialog,
    html`<div class="sux-dhead">
        <h2 id="search-ux-keys-title">Keyboard shortcuts</h2>
        <button type="button" class="icon-btn" data-close aria-label="Close the shortcut list">✕</button>
      </div>
      <table class="simple sux-keys">
        <tbody>
          ${SHORTCUTS.map(
            (s) => html`<tr>
              <td class="sux-kcell">${s.keys.split(' ').map((k, i) => html`${i ? html`<span class="faint"> then </span>` : ''}<kbd>${k === ' ' ? 'Space' : k}</kbd>`)}</td>
              <td>${s.label}</td>
            </tr>`,
          )}
        </tbody>
      </table>
      <p class="hint">Shortcuts never fire while you type in a field. In the search form, arrow keys pick from the suggestions and Enter takes one.</p>`,
  );
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog || (e.target instanceof Element && e.target.closest('[data-close]'))) closeOverlay();
  });
  dialog.addEventListener('close', () => {
    const back = returnFocus;
    returnFocus = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  });
  document.body.append(dialog);
  return dialog;
}

export function openOverlay() {
  const d = overlay();
  if (d.open) return;
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  d.showModal();
  d.querySelector('[data-close]')?.focus();
  announce('Keyboard shortcuts. Escape closes.');
}
export function closeOverlay() {
  if (dialog?.open) dialog.close();
}
const overlayOpen = () => !!dialog?.open;

/* ------------------------------------------------------------------ dispatch */

function act(action) {
  if (action in GO) {
    navigate(GO[action]);
    return;
  }
  switch (action) {
    case 'focus-search':
      return focusSearch();
    case 'next-row':
      return moveCursor(1);
    case 'prev-row':
      return moveCursor(-1);
    case 'open-row':
      return openRow();
    case 'toggle-row':
      return toggleRow();
    case 'help':
      return overlayOpen() ? closeOverlay() : openOverlay();
    case 'close': {
      if (overlayOpen()) return closeOverlay();
      const r = activeRow();
      if (r && document.activeElement === r) {
        r.blur();
        announce('Row cursor cleared');
      }
      return;
    }
  }
}

function onKey(e) {
  const target = e.target instanceof Element ? e.target : null;
  const decision = keyDecision(
    {
      key: e.key,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altGraph: typeof e.getModifierState === 'function' && e.getModifierState('AltGraph'),
      isComposing: e.isComposing,
      defaultPrevented: e.defaultPrevented,
    },
    {
      overlayOpen: overlayOpen(),
      modalOpen: modalOpen(),
      inDialog: !!target?.closest(DIALOGISH),
      drawerOpen: drawerOpen(),
      suggestionsOpen: suggestionsOpen(),
      typing: isTyping(target),
      ownRow: !!target?.matches('[data-sux-row]'),
    },
  );
  if (decision === 'toggle-help') {
    e.preventDefault();
    closeOverlay();
    return;
  }
  if (decision !== 'feed') {
    // A half-typed sequence must not complete after the modal closes ("g", dialog, "r").
    if (seq.pending.length && decision === 'ignore' && (modalOpen() || drawerOpen())) seq.reset();
    return;
  }
  const action = seq.feed(shortcutKey(e));
  if (action === 'pending') {
    e.preventDefault();
    announce('g: then s for Search, i for Index, r for Runs, v for Saved, h for Query help');
    return;
  }
  if (!action) return;
  e.preventDefault();
  act(action);
}

/**
 * Wire the shortcuts once (module top level). Through listen(), like the module's on() listeners: should search-ux be
 * rolled back, its keys stop working altogether instead of half ('/' would still go to Search, and no longer focus it).
 */
export function initShortcuts() {
  listen(document, 'keydown', onKey);
  listen(window, 'hashchange', () => seq.reset());
}
