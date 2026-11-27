// search-ux browser helpers with no DOM and no imports: which part of an input autocomplete edits, how a picked
// suggestion is written back, regex escaping, keyboard-shortcut sequences, and small number formats.
// Pure functions, so test/search-ux-web.test.ts runs them under Node.

/** The span of `value` a suggestion replaces, and the text typed so far in it (the prefix to look up). */
export function tokenAt(kind, value, caret = String(value ?? '').length) {
  const v = String(value ?? '');
  const c = Math.max(0, Math.min(v.length, Number.isFinite(caret) ? caret : v.length));
  if (kind === 'compiler') {
    // "0.2.15 || 0.2.16 || >=0.3" -> the version under the caret, after any comparison operator.
    let start = c;
    while (start > 0 && !/[\s|]/.test(v[start - 1])) start--;
    let end = c;
    while (end < v.length && !/[\s|]/.test(v[end])) end++;
    const op = /^(?:>=|<=|>|<|=|\^|~)/.exec(v.slice(start, end));
    if (op) start += op[0].length;
    return { start, end, text: v.slice(start, Math.max(start, c)) };
  }
  if (kind === 'inherits') {
    // One entry per line, alternatives separated by |: the alternative under the caret.
    const lineStart = v.lastIndexOf('\n', c - 1) + 1;
    const nl = v.indexOf('\n', c);
    const lineEnd = nl === -1 ? v.length : nl;
    let start = c;
    while (start > lineStart && v[start - 1] !== '|') start--;
    let end = c;
    while (end < lineEnd && v[end] !== '|') end++;
    while (start < end && /\s/.test(v[start])) start++;
    return { start, end, text: v.slice(start, Math.max(start, c)).trim() };
  }
  if (kind === 'regex-name') {
    // A name regex: suggest names only while it is a plain prefix ("^Curve"), never inside a real pattern.
    const body = v.replace(/^\^/, '').replace(/\$$/, '');
    if (/[.*+?()[\]{}|\\]/.test(body)) return { start: 0, end: v.length, text: null };
    return { start: 0, end: v.length, text: body.trim() };
  }
  return { start: 0, end: v.length, text: v.trim() };
}

/** Escape a string for use as a literal inside a regular expression. */
export const escapeRegex = (s) => String(s ?? '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** The text a picked suggestion becomes in an input of this kind. */
export function insertionFor(kind, suggestion) {
  const s = String(suggestion ?? '');
  return kind === 'regex-name' ? `^${escapeRegex(s)}$` : s;
}

/** Replace the token with the suggestion: the new value and where the caret goes. */
export function applySuggestion(kind, value, caret, suggestion) {
  const v = String(value ?? '');
  const t = tokenAt(kind, v, caret);
  const ins = insertionFor(kind, suggestion);
  if (kind === 'regex-name' || kind === 'whole' || !kind) return { value: ins, caret: ins.length };
  const out = v.slice(0, t.start) + ins + v.slice(t.end);
  return { value: out, caret: t.start + ins.length };
}

/** Every keyboard shortcut: `keys` is a space-separated sequence of KeyboardEvent.key values. */
export const SHORTCUTS = [
  { keys: '/', action: 'focus-search', label: 'Focus the search form' },
  { keys: 'g s', action: 'go:search', label: 'Go to Search' },
  { keys: 'g i', action: 'go:index', label: 'Go to Index' },
  { keys: 'g r', action: 'go:runs', label: 'Go to Recent runs' },
  { keys: 'g v', action: 'go:saved', label: 'Go to Saved searches' },
  { keys: 'g h', action: 'go:help', label: 'Go to Query help' },
  { keys: 'j', action: 'next-row', label: 'Next row (results, runs, saved searches, diffs)' },
  { keys: 'k', action: 'prev-row', label: 'Previous row' },
  { keys: 'o', action: 'open-row', label: 'Open the row (contract drawer, comparison, run)' },
  { keys: 'Enter', action: 'open-row', label: 'Open the row' },
  { keys: 'x', action: 'toggle-row', label: 'Select the row (pick it, in Recent runs)' },
  { keys: '?', action: 'help', label: 'Show these shortcuts' },
  { keys: 'Escape', action: 'close', label: 'Close the overlay, the suggestions or the drawer' },
];

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'OS', 'CapsLock', 'Fn', 'FnLock', 'Hyper', 'Super', 'Symbol', 'SymbolLock', 'NumLock', 'ScrollLock']);

/**
 * What the shortcut layer does with one keydown: 'ignore', 'toggle-help' (the '?' list is open and '?' was pressed
 * again) or 'feed' (hand the key to the sequencer). Pure, so the rules are tested under Node.
 *   e: { key, ctrlKey, altKey, metaKey, shiftKey, altGraph, isComposing, defaultPrevented }
 *   s: { overlayOpen, modalOpen, inDialog, drawerOpen, suggestionsOpen, typing, ownRow }
 * Rules:
 *   - never with Ctrl, Alt or Meta; AltGr (reported as Ctrl+Alt on some systems) is not a modifier here, since some
 *     layouts need it to type / or ?;
 *   - Shift refuses letters only (Shift+J is not j), because / and ? need Shift on many layouts (German, Swiss, Nordic,
 *     Spanish and Italian: Shift+7; French: Shift+:);
 *   - nothing while an input method composes or after another handler took the key;
 *   - while the shortcut list is open only '?' (to close it) acts; the dialog handles Escape and Tab itself;
 *   - nothing while any other modal is up (a <dialog> of any module, the contract drawer) or focus is inside a dialog:
 *     the page behind a modal is inert, so moving a row cursor or navigating under it would act on what the user cannot
 *     see; nothing while the suggestion list is open or while typing in a field;
 *   - Enter only on our own rows (anywhere else it belongs to the focused link, button or core result row).
 */
export function keyDecision(e, s) {
  if (!e || typeof e.key !== 'string' || e.defaultPrevented || e.isComposing) return 'ignore';
  // A modifier on its own (the Shift a German '/' needs) is not a key press to act on, and must not reset a "g" sequence.
  if (MODIFIER_KEYS.has(e.key)) return 'ignore';
  if (e.metaKey || (!e.altGraph && (e.ctrlKey || e.altKey))) return 'ignore';
  if (e.shiftKey && /^[a-z]$/i.test(e.key)) return 'ignore';
  if (s?.overlayOpen) return e.key === '?' ? 'toggle-help' : 'ignore';
  if (s?.modalOpen || s?.inDialog || s?.drawerOpen || s?.suggestionsOpen || s?.typing) return 'ignore';
  if (e.key === 'Enter' && !s?.ownRow) return 'ignore';
  return 'feed';
}

/** The key the sequencer sees: Caps Lock (an upper-case letter without Shift) does not change which shortcut it is. */
export const shortcutKey = (e) => (typeof e?.key === 'string' && e.key.length === 1 && !e.shiftKey ? e.key.toLowerCase() : String(e?.key ?? ''));

/**
 * Turn single key presses into shortcut actions. feed(key, nowMs) returns the action, 'pending' while a sequence
 * ("g", then "s") is half typed, or null. A sequence expires after `timeoutMs`.
 */
export function createSequencer(shortcuts = SHORTCUTS, timeoutMs = 1500) {
  let pending = [];
  let at = 0;
  const seqs = shortcuts.map((s) => ({ keys: s.keys.split(' '), action: s.action }));
  return {
    feed(key, now = Date.now()) {
      if (pending.length && now - at > timeoutMs) pending = [];
      const tryWith = (prefix) => {
        const keys = [...prefix, key];
        const exact = seqs.find((s) => s.keys.length === keys.length && s.keys.every((k, i) => k === keys[i]));
        if (exact) return { done: exact.action };
        if (seqs.some((s) => s.keys.length > keys.length && keys.every((k, i) => s.keys[i] === k))) return { more: keys };
        return null;
      };
      let r = tryWith(pending);
      if (!r && pending.length) r = tryWith([]); // an abandoned sequence: start over with this key
      if (!r) {
        pending = [];
        return null;
      }
      if (r.done) {
        pending = [];
        return r.done;
      }
      pending = r.more;
      at = now;
      return 'pending';
    },
    reset() {
      pending = [];
    },
    get pending() {
      return [...pending];
    },
  };
}

/** "+$1.2M" / "-$950" (sign always shown) from a dollar amount and a usd() formatter. */
export function signedUsd(n, usd) {
  const v = Number(n) || 0;
  if (Math.abs(v) < 0.5) return usd(0);
  return `${v > 0 ? '+' : '−'}${usd(Math.abs(v))}`;
}

/** "+12%", "−98%", "new" for a percentage change (null when the old value was 0). */
export function signedPct(p) {
  if (p === null || p === undefined || !Number.isFinite(Number(p))) return 'new';
  const v = Number(p);
  if (Math.abs(v) < 0.5) return '0%';
  return `${v > 0 ? '+' : '−'}${Math.abs(v) >= 10 ? Math.round(Math.abs(v)) : Math.abs(v).toFixed(1)}%`;
}

/**
 * The segments of the value waterfall (A total, minus removed and lost, plus gained and added, B total) as % widths.
 * When one run did not value some rows (fully) at the same block, a step carries that value apart: "valued only in A"
 * (down) and "valued only in B" (up), each shown when it is not zero, so the steps still add up to B.
 */
export function waterfall(t) {
  const a = Math.max(0, Number(t?.aUsd) || 0);
  const b = Math.max(0, Number(t?.bUsd) || 0);
  const removed = Math.max(0, Number(t?.removedUsd) || 0);
  const lost = Math.max(0, Number(t?.commonLostUsd) || 0);
  const gained = Math.max(0, Number(t?.commonGainedUsd) || 0);
  const added = Math.max(0, Number(t?.addedUsd) || 0);
  const onlyA = Math.max(0, Number(t?.valuedOnlyInAUsd) || 0);
  const onlyB = Math.max(0, Number(t?.valuedOnlyInBUsd) || 0);
  const scale = Math.max(a, b, a - removed - lost + gained + added, a - removed - lost + gained + added - onlyA + onlyB, 1);
  const pct = (x) => Math.max(0, Math.min(100, (100 * x) / scale));
  // Each step: where its bar starts (offset) and how wide it is, in % of the largest running total.
  let level = a;
  const steps = [{ id: 'a', label: 'Before (A)', usd: a, offset: 0, width: pct(a), kind: 'total' }];
  for (const [id, label, amount, sign] of [
    ['removed', 'Rows no longer in the list', removed, -1],
    ['lost', 'Value lost by rows in both', lost, -1],
    ['gained', 'Value gained by rows in both', gained, 1],
    ['added', 'Rows new in the list', added, 1],
    ...(onlyA ? [['valuedA', 'Valued only in A (B left it out)', onlyA, -1]] : []),
    ...(onlyB ? [['valuedB', 'Valued only in B (A left it out)', onlyB, 1]] : []),
  ]) {
    const from = level;
    level = level + sign * amount;
    steps.push({ id, label, usd: sign * amount, offset: pct(Math.min(from, level)), width: pct(Math.abs(amount)), kind: id.startsWith('valued') ? 'cover' : sign < 0 ? 'down' : 'up' });
  }
  steps.push({ id: 'b', label: 'After (B)', usd: b, offset: 0, width: pct(b), kind: 'total' });
  return steps;
}

/**
 * What the row cursor announces for a results row: "Vyper_contract (exploited, no contact) 0xd8b7…6ddf, $5.1M". The
 * badges are read apart from the name (the results table puts them inside the name's element with no space between,
 * so its text would run them together: "Vyper_contractno contact").
 */
export function rowText({ name = '', badges = [], addr = '', val = '' } = {}) {
  const n = String(name ?? '').replace(/\s+/g, ' ').trim() || 'Unverified contract';
  const b = (Array.isArray(badges) ? badges : []).map((x) => String(x ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const a = String(addr ?? '').trim();
  const v = String(val ?? '').trim();
  return `${n}${b.length ? ` (${b.join(', ')})` : ''}${a ? ` ${a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a}` : ''}${v ? `, ${v}` : ''}`;
}
