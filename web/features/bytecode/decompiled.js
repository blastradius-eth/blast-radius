// Bytecode feature, browser half: the "Code" panel of the Bytecode drawer section. Three views of the contract's stored
// runtime code, each loaded only when it is opened:
//   Decompiled         GET /api/bytecode/<chain>/<address>/decompile  (Dedaub-style pseudo-Solidity, JSON)
//   Disassembly (evm)  GET /api/bytecode/<chain>/<address>/disasm?format=evm      (wjmelements/evm's `evm -d`)
//   Listing            GET /api/bytecode/<chain>/<address>/disasm?format=listing  (pc, opcode, push data)
// in one monospace viewer: line numbers, find, copy, download, collapsible functions, a jump from a decompiled line to
// the listing at its pc, and only the lines in view in the page (a 24 KB contract decompiles to thousands of lines).
//
// Everything shown comes from the chain or from a public signature database (names, revert strings): code lines are
// put in the page as text nodes only (textContent, never markup), the controls around them through html`` (escaped),
// and control, zero-width and bidi characters are shown as visible ⟨U+XXXX⟩ marks, since they could hide or reorder
// code on screen ("Trojan Source"). Nothing here touches the DOM when the module is imported: the pure helpers run
// under Node in test/bytecode-decompile-http.test.ts and test/bytecode-code-panel.test.ts.

import { api, copyAndToast, downloadText, html, isBusy, num, setBusy, setHTML, short, toast, addStylesheet, contractHref, listen } from '../../lib.js';

/* ------------------------------------------------------------------ pure helpers (no DOM) */

export const TABS = [
  { id: 'decompiled', label: 'Decompiled', title: 'Decompiled to Dedaub-style pseudo-Solidity' },
  { id: 'evm', label: 'Disassembly (evm)', title: "The function syntax of wjmelements/evm's disassembler (evm -d)" },
  { id: 'listing', label: 'Listing', title: 'One instruction per line: pc, opcode, push data' },
];
const TAB_IDS = TABS.map((t) => t.id);

const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
/**
 * A line as it is shown: control, zero-width and bidi characters as visible ⟨U+XXXX⟩ marks (they could make a line
 * read as other code than it is), tabs as four spaces.
 */
export function visible(s) {
  return String(s ?? '')
    .replace(/\t/g, '    ')
    .replace(UNSAFE, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
}

/** Text to display lines (a final newline makes no empty last line). */
export function splitLines(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.map(visible);
}

/**
 * Whether the decompiler's startLine / endLine count from 1 (the default) or 0: the base under which more function
 * headers land on a line that names the function.
 */
export function lineBase(functions, lines) {
  let one = 0;
  let zero = 0;
  for (const f of Array.isArray(functions) ? functions.slice(0, 200) : []) {
    const s = Number(f?.startLine);
    if (!Number.isInteger(s)) continue;
    const name = String(f?.name ?? '').split('(')[0].replace(/[^\w$]/g, '');
    const re = name ? new RegExp(`(?:^|[^\\w$])${name.replace(/\$/g, '\\$')}\\s*\\(`) : null;
    const hit = (l) => typeof l === 'string' && (/\bfunction\b/.test(l) || (!!re && re.test(l)));
    if (hit(lines[s - 1])) one++;
    if (hit(lines[s])) zero++;
    if (s === 0) zero += 2;
  }
  return zero > one ? 0 : 1;
}

/** Fold ranges from the decompiler's functions: first line -> last line (0-based, inclusive; only ranges of 2+ lines). */
export function foldsOf(functions, lineCount, base = 1) {
  const folds = new Map();
  for (const f of Array.isArray(functions) ? functions : []) {
    const s = Number(f?.startLine) - base;
    const e = Number(f?.endLine) - base;
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e <= s || e >= lineCount) continue;
    if (!folds.has(s) || folds.get(s) < e) folds.set(s, e);
  }
  return folds;
}

/** The lines on screen, in order: every line but those inside a collapsed fold (its first line stays). */
export function viewRows(lineCount, folds, collapsed) {
  const rows = [];
  for (let i = 0; i < lineCount; i++) {
    rows.push(i);
    if (collapsed?.has(i)) {
      const end = folds.get(i);
      if (end > i) i = end;
    }
  }
  return rows;
}

/** Every occurrence of `query` (case-insensitive, literal), as {line, start, end}, at most `cap`. */
export function findMatches(lines, query, cap = 10_000) {
  const q = String(query ?? '').toLowerCase();
  const out = [];
  if (!q) return out;
  for (let i = 0; i < lines.length && out.length < cap; i++) {
    const l = lines[i].toLowerCase();
    for (let at = l.indexOf(q); at >= 0 && out.length < cap; at = l.indexOf(q, at + q.length)) out.push({ line: i, start: at, end: at + q.length });
  }
  return out;
}

/** The fold a line is hidden in (the first line of the collapsed range around it), or -1. */
export function hiddenBy(line, folds, collapsed) {
  let best = -1;
  for (const s of collapsed ?? []) {
    const e = folds.get(s);
    if (e !== undefined && s < line && line <= e && s > best) best = s;
  }
  return best;
}

/** pc of each listing line ("<hex pc>[ ~] OP ..." and "<hex pc>  .data ..."): sorted pcs and the line of each. */
export function listingIndex(lines) {
  const pcs = [];
  const lineOf = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = /^([0-9a-f]{2,8})(?:[ ~]| {2}\.data)/.exec(lines[i]);
    if (!m) continue;
    const pc = parseInt(m[1], 16);
    if (!lineOf.has(pc)) {
      lineOf.set(pc, i);
      pcs.push(pc);
    }
  }
  pcs.sort((a, b) => a - b);
  return { pcs, lineOf };
}

/** The listing line of the instruction at pc, or of the last one before it (pc inside push data). -1 when none. */
export function lineForPc(index, pc) {
  const { pcs, lineOf } = index;
  let lo = 0;
  let hi = pcs.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pcs[mid] <= pc) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best < 0 ? -1 : lineOf.get(pcs[best]);
}

/** The innermost function whose lines hold `line` (0-based), or null. */
export function fnAt(functions, line, base = 1) {
  let best = null;
  for (const f of Array.isArray(functions) ? functions : []) {
    const s = Number(f?.startLine) - base;
    const e = Number(f?.endLine) - base;
    if (Number.isInteger(s) && Number.isInteger(e) && s <= line && line <= e && (!best || s >= Number(best.startLine) - base)) best = f;
  }
  return best;
}

const pcOf = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
/**
 * The pc range a decompiled line comes from: the decompiler's own line map when its answer has one (`lines[i]` or
 * `pcs[i]` as a pc, [from, to] or {pc, end}), else the entry of the function the line is in. null when neither.
 */
export function pcRangeForLine(d, line, base = 1) {
  for (const key of ['lines', 'pcs', 'lineMap', 'linePcs']) {
    const list = d?.[key];
    if (!Array.isArray(list)) continue;
    const v = list[line + (key === 'lines' ? 0 : 0)];
    if (pcOf(v) !== null) return { from: v, to: v, fn: fnAt(d.functions, line, base) };
    if (Array.isArray(v) && pcOf(v[0]) !== null) return { from: v[0], to: pcOf(v[1]) ?? v[0], fn: fnAt(d.functions, line, base) };
    if (v && typeof v === 'object' && pcOf(v.pc) !== null) return { from: v.pc, to: pcOf(v.end) ?? pcOf(v.to) ?? v.pc, fn: fnAt(d.functions, line, base) };
  }
  const fn = fnAt(d?.functions, line, base);
  return fn && pcOf(fn.entry) !== null ? { from: fn.entry, to: fn.entry, fn } : null;
}

const KEYWORDS = new Set(
  'function returns return if else while for do break continue require revert emit event mapping struct enum private public external internal view pure payable nonpayable memory storage calldata goto assert this msg block tx contract modifier throw unchecked new delete selfdestruct true false constant immutable abi'.split(
    ' ',
  ),
);
const TYPES = /^(?:u?int\d{0,3}|bytes\d{0,2}|address|bool|string|byte|var)$/;
const LISTING_OP = /^[A-Z][A-Z0-9_]*$/;

/**
 * A display line cut into [text, class] tokens for colour: comments, strings, numbers, keywords and types in the
 * decompiled view; opcodes, numbers and labels in the assembly views. Classes are constants (never data).
 */
export function tokens(line, kind) {
  const s = String(line ?? '');
  const out = [];
  if (kind === 'listing') {
    const m = /^([0-9a-f]{2,8}[ ~]?)(.*)$/.exec(s);
    if (/^[^\s;]+:$/.test(s)) return [[s, 'bc-l']];
    if (s.startsWith(';')) return [[s, 'bc-c']];
    if (!m) return [[s, '']];
    out.push([m[1], 'bc-pc']);
    let rest = m[2];
    const semi = rest.indexOf(' ; ');
    const comment = semi >= 0 ? rest.slice(semi) : '';
    if (semi >= 0) rest = rest.slice(0, semi);
    for (const part of rest.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) out.push([part, '']);
      else if (part === '.data') out.push([part, 'bc-c']);
      else if (/^0x[0-9a-f]+$/i.test(part)) out.push([part, 'bc-n']);
      else if (LISTING_OP.test(part)) out.push([part, 'bc-k']);
      else out.push([part, '']);
    }
    if (comment) out.push([comment, 'bc-c']);
    return out;
  }
  if (kind === 'evm' && /^\d+:$/.test(s)) return [[s, 'bc-l']];
  const re = /(\/\/.*$)|("(?:[^"\\]|\\.)*"?)|(0x[0-9a-fA-F]+|\b\d+\b)|([A-Za-z_$][A-Za-z0-9_$]*)|(\s+)|(.)/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const [t, comment, str, numb, word] = m;
    if (comment) out.push([t, 'bc-c']);
    else if (str) out.push([t, 'bc-s']);
    else if (numb) out.push([t, 'bc-n']);
    else if (word) {
      if (kind === 'evm') out.push([t, /^[A-Z][A-Z0-9]*$/.test(t) ? 'bc-k' : '']);
      else out.push([t, KEYWORDS.has(t) ? 'bc-k' : TYPES.test(t) ? 'bc-t' : '']);
    } else out.push([t, '']);
    if (re.lastIndex >= s.length) break;
  }
  return out;
}

/**
 * Whether a search result row gets the small "Decompiled" link: in a "Find similar" search (a similarTo query), an
 * unverified row whose own code is analyzed and has no verified twin. A clone or proxy runs another contract's code
 * (its row says which), so it gets none.
 */
export function wantsDecompiledLink(row, query) {
  if (!query || typeof query.similarTo !== 'string' || !query.similarTo) return false;
  if (!row || row.verified || row.match === 'clone' || row.match === 'proxy') return false;
  const b = row.extras?.bytecode;
  return !!b && b.analyzed === true && b.compilerSource !== 'verified' && !b.via;
}

/** The view a contract link asks for (`#/contract/<chain>/<address>?code=decompiled`), or null. */
export function codeTabFromHash(hash, chainId, address) {
  const m = /^#\/contract\/([^/?#]+)\/([^/?#]+)\?(.*)$/.exec(String(hash ?? ''));
  if (!m || String(m[1]) !== String(chainId) || String(m[2]).toLowerCase() !== String(address).toLowerCase()) return null;
  const tab = new URLSearchParams(m[3]).get('code');
  return TAB_IDS.includes(tab) ? tab : null;
}

/** The deep link a "Decompiled" link carries: the drawer, with the Code panel open on that view. */
export const codeHref = (chainId, address, tab = 'decompiled') => `${contractHref(chainId, address)}?code=${encodeURIComponent(tab)}`;

/** The file a view downloads as. */
export function fileName(address, tab) {
  const lower = String(address ?? '').toLowerCase();
  const a = /^0x[0-9a-f]{40}$/.test(lower) ? lower : 'contract';
  return tab === 'decompiled' ? `${a}.decompiled.sol` : tab === 'evm' ? `${a}.evm` : `${a}.listing.txt`;
}

/** The dispatcher (__function_selector__) is neither public nor internal: the decompiler says which (kind), else its name. */
const isDispatcher = (f) => f?.kind === 'dispatcher' || (!f?.kind && f?.name === '__function_selector__');
/** Functions cut short before they were analyzed (a stub: nothing about them is known), and how many functions there are. */
function stubCount(d) {
  const own = (Array.isArray(d?.functions) ? d.functions : []).filter((f) => !isDispatcher(f));
  return { stubs: own.filter((f) => f?.analyzed === false).length, own: own.length };
}

/** One line about what the decompiler gave: language, counts, time, cache. */
export function summaryLine(d) {
  const fns = Array.isArray(d?.functions) ? d.functions : [];
  const pub = fns.filter((f) => f?.selector).length;
  const internal = fns.filter((f) => !f?.selector && !isDispatcher(f)).length;
  const { stubs, own } = stubCount(d);
  const parts = [
    d?.language === 'vyper' ? 'Vyper' : d?.language === 'solidity' ? 'Solidity' : 'compiler unknown',
    `${num(pub)} public function${pub === 1 ? '' : 's'}${internal ? ` + ${num(internal)} internal` : ''}`,
    // with functions never analyzed, no storage or event count: they would claim what nobody looked at
    ...(stubs
      ? [`${num(stubs)} of ${num(own)} functions not analyzed`]
      : [`${num(d?.storage?.length ?? 0)} storage variable${d?.storage?.length === 1 ? '' : 's'}`, `${num(d?.events?.length ?? 0)} event${d?.events?.length === 1 ? '' : 's'}`]),
  ];
  const ms = Number(d?.stats?.ms);
  if (Number.isFinite(ms) && ms > 0) parts.push(`decompiled in ${ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`}`);
  if (d?.cached) parts.push('from the cache');
  return parts.join(' · ');
}

/* ------------------------------------------------------------------ state kept across redraws of the section */

/**
 * Per contract: the panel open or not, its view, and each view's place (scroll, selected line, folds, find query),
 * kept across tab switches and redraws of the section, so a trip to the listing and back lands where it left.
 */
const panels = new Map();
/**
 * Loaded views, newest last: `${chainId}:${address}:${tab}` -> {text, d} for the decompiled view, {text, engine, note}
 * for the assembly views (at most 6 kept).
 */
const loaded = new Map();
/** A "Decompiled" link that was followed: open that view once its contract's section is in the page. */
let pending = null;
/** The panel in the page per contract (the newest drawing of its section), to open from a link. */
const mounted = new Map();
/** Contracts whose ?code= deep link was honoured already (a redraw of the section does not open the panel again). */
const hashHonoured = new Set();
let uid = 0;
const keyOf = (chainId, address) => `${chainId}:${String(address).toLowerCase()}`;

/** Forget a contract's loaded views (after a lookup named more of its functions, its decompiled text changes). */
export function forgetCode(chainId, address) {
  const k = keyOf(chainId, address);
  for (const key of [...loaded.keys()]) if (key.startsWith(`${k}:`)) loaded.delete(key);
}
function remember(key, value) {
  loaded.delete(key);
  loaded.set(key, value);
  while (loaded.size > 6) loaded.delete(loaded.keys().next().value);
}

/* ------------------------------------------------------------------ markup */

/** The collapsed "Code" panel for the Bytecode section (nothing loads until it is opened). */
export function codePanel(c, d) {
  const code = d?.code;
  if (!code) return '';
  const id = ++uid;
  const st = panels.get(keyOf(c.chainId, c.address));
  const tab = st?.tab ?? 'decompiled';
  return html`<details class="bc-adv bc-code" data-bc-code="${id}" data-chain="${c.chainId}" data-address="${c.address}" ${st?.open ? html`open` : ''}>
    <summary>Code: decompiled, disassembly, listing <span class="faint">(${num(code.size)} bytes)</span></summary>
    <div class="tabs bc-tabs" role="tablist" aria-label="Code view">
      ${TABS.map(
        (t) => html`<button type="button" role="tab" class="tab ${t.id === tab ? 'active' : ''}" id="${`bc-tab-${id}-${t.id}`}" aria-controls="${`bc-panel-${id}`}"
          aria-selected="${t.id === tab ? 'true' : 'false'}" tabindex="${t.id === tab ? '0' : '-1'}" data-bc-tab="${t.id}" title="${t.title}">${t.label}</button>`,
      )}
    </div>
    <div class="bc-codepanel" role="tabpanel" id="${`bc-panel-${id}`}" aria-labelledby="${`bc-tab-${id}-${tab}`}"></div>
  </details>`;
}

/** The toolbar over a view: find, function outline and folds (decompiled), copy, download, the opt-in lookup. */
export function toolbarHtml(tab, d, folds = 0) {
  const fns = tab === 'decompiled' && Array.isArray(d?.functions) ? d.functions : [];
  const unnamed = tab === 'decompiled' && (fns.some((f) => f?.selector && !f?.signature) || (d?.events ?? []).some((e) => !e?.name));
  return html`<div class="bc-toolbar">
    <span class="bc-findbox">
      <input type="search" class="bc-find" placeholder="Find" aria-label="Find in the code" autocomplete="off" spellcheck="false" />
      <button type="button" class="ghost bc-iconbtn" data-bc-find="prev" aria-label="Previous match" title="Previous match (Shift+Enter)">↑</button>
      <button type="button" class="ghost bc-iconbtn" data-bc-find="next" aria-label="Next match" title="Next match (Enter)">↓</button>
      <span class="bc-count faint" aria-live="polite"></span>
    </span>
    ${fns.length
      ? html`<select class="bc-fnsel" aria-label="Go to a function">
          <option value="">Go to function…</option>
          ${fns.map((f, i) => html`<option value="${i}">${visible(`${f.selector ? `${f.selector} ` : ''}${f.signature || f.name}`)}</option>`)}
        </select>
        ${folds > 0
          ? html`<span class="bc-foldpair"
              ><button type="button" class="ghost" data-bc-fold="all">Collapse all</button>
              <button type="button" class="ghost" data-bc-fold="none">Expand all</button></span
            >`
          : ''}
        <button type="button" class="ghost" data-bc-tolisting aria-disabled="true" title="Select a line first">Show in listing</button>`
      : ''}
    <button type="button" class="ghost" data-bc-copyall>Copy</button>
    <button type="button" class="ghost" data-bc-download>Download</button>
    ${unnamed ? html`<button type="button" class="link" data-bc-names title="Asks the public signature database (it learns which selectors and events you look at)">Look up unknown names</button>` : ''}
  </div>`;
}

/** The CLI command that gives a contract more time than the server's limit (the CLI caches what it gets). */
export const moreTimeCommand = (address, ms = 60_000) => `bytecode decompile ${/^0x[0-9a-fA-F]{40}$/.test(String(address)) ? String(address).toLowerCase() : '<address>'} --timeout ${ms}`;

/**
 * The time limit "Try again with more time" asks for (the decompile route's one longer level, ?timeout=30000). A run
 * that had as much already gets no more from the server: then only the CLI command is offered.
 */
export const MORE_TIME_MS = 30_000;

/**
 * What the decompiler said about its result: the summary line, and for an incomplete one why (its reasons first),
 * what was not analyzed, a run with more time when the clock cut it short, then its warnings (all of them counted).
 */
export function statusHtml(tab, d, address = '') {
  if (tab !== 'decompiled' || !d) return '';
  const all = Array.isArray(d.warnings) ? d.warnings : [];
  const warnings = all.slice(0, 8);
  const more = all.length - warnings.length;
  const reasons = (Array.isArray(d.reasons) ? d.reasons : []).slice(0, 8);
  const { stubs, own } = stubCount(d);
  const fallback = !(d.functions?.length > 0);
  const timed = d.stoppedBy === 'time' || (d.timedOut && d.stoppedBy !== 'memory');
  const steps = d.stoppedBy === 'steps';
  const memory = d.stoppedBy === 'memory';
  // the time limit the run had (the server says; an older one does not): the button only where it would give more
  const had = Number(d.timeoutMs);
  const moreTime = !(Number.isFinite(had) && had >= MORE_TIME_MS);
  const cliMs = moreTime ? 60_000 : Math.min(600_000, Math.max(60_000, 2 * had));
  const gotos = all.filter((w) => /control flow printed with goto/.test(w)).length;
  const list = html`${warnings.length ? html`<ul class="bc-warnings">${warnings.map((w) => html`<li>${visible(w)}</li>`)}</ul>` : ''}${more > 0 ? html`<p class="faint small">+${num(more)} more</p>` : ''}`;
  return html`<p class="faint small bc-summary">${summaryLine(d)}</p>
    ${d.complete === false
      ? html`<div class="notice bc-incomplete" role="note">
          <p>
            <span class="badge warn">incomplete</span>
            ${fallback && memory
              ? 'The decompiler ran out of memory and was stopped: nothing below is decompiled code, only the functions the dispatcher exposes.'
              : fallback && timed
                ? 'The decompiler did not finish within its time limit and was stopped: nothing below is decompiled code, only the functions the dispatcher exposes.'
                : timed || steps
                  ? `The decompiler stopped at its ${steps ? 'step budget' : 'time limit'}${stubs ? `: ${num(stubs)} of ${num(own)} functions were not analyzed (their headers claim nothing)` : ': parts of this contract are missing'}.`
                  : 'The decompiler could not follow all of this contract:'}
            Read the Listing for the exact instructions.
          </p>
          ${reasons.length ? html`<ul class="bc-reasons">${reasons.map((w) => html`<li>${visible(w)}</li>`)}</ul>` : ''}
          ${timed || steps
            ? moreTime
              ? html`<p><button type="button" class="ghost" data-bc-more>Try again with more time</button>
                  <span class="faint small">or, from a shell: <code>${moreTimeCommand(address)}</code></span></p>`
              : html`<p class="faint small">It had ${num(Math.round(had / 1000))} s already, and the server gives a request no more. From a
                  shell, <code>${moreTimeCommand(address, cliMs)}</code> gives it ${num(cliMs / 1000)} s.</p>`
            : ''}
          ${list}
        </div>`
      : all.length
        ? html`<details class="bc-adv bc-warn"><summary>${num(all.length)} note${all.length === 1 ? '' : 's'} from the decompiler${gotos ? ` (${num(gotos)} printed with goto: control flow it could not structure)` : ''}</summary>${list}</details>`
        : ''}`;
}

/* ------------------------------------------------------------------ the viewer (DOM) */

const OVERSCAN = 30;

/**
 * A monospace viewer over `model` ({kind, lines, folds, collapsed, functions, base}) in `host`: a scroll box whose
 * height is that of every visible row, with only the rows in view (plus a margin) in the page. Lines are text nodes.
 * Keyboard: arrows move the selected line, Enter folds it (or shows it in the listing), Ctrl/Cmd+F finds.
 */
function mountViewer(host, model, hooks) {
  let lh = 18;
  let rows = viewRows(model.lines.length, model.folds, model.collapsed);
  let selected = -1;
  let hl = null;
  let matches = [];
  let byLine = new Map();
  let current = -1;
  let raf = 0;
  const vid = ++uid;
  const label = `${TABS.find((t) => t.id === model.kind)?.label ?? 'Code'}: ${num(model.lines.length)} lines`;
  const viewer = document.createElement('div');
  viewer.className = 'bc-viewer';
  const scroller = document.createElement('div');
  scroller.className = 'bc-scroll';
  scroller.tabIndex = 0;
  scroller.setAttribute('role', 'listbox');
  scroller.setAttribute('aria-label', `${label}. Arrow keys move between lines${model.folds.size ? ', Enter folds a function' : ''}.`);
  const spacer = document.createElement('div');
  spacer.className = 'bc-spacer';
  const win = document.createElement('div');
  win.className = 'bc-win';
  spacer.append(win);
  scroller.append(spacer);
  viewer.append(scroller);
  host.replaceChildren(viewer);
  let maxLen = 0;
  for (const l of model.lines) if (l.length > maxLen) maxLen = l.length;
  spacer.style.minWidth = `calc(${Math.min(maxLen, 4000)}ch + 7.5em)`;

  const matchesOn = (i) => byLine.get(i) ?? [];
  const lineId = (i) => `bc-l-${vid}-${i}`;

  function lineEl(i) {
    const el = document.createElement('div');
    el.className = `bc-line${i === selected ? ' bc-sel' : ''}${hl && i >= hl.from && i <= hl.to ? ' bc-hl' : ''}${current >= 0 && matches[current]?.line === i ? ' bc-cur' : ''}`;
    el.id = lineId(i);
    el.dataset.i = String(i);
    el.setAttribute('role', 'option');
    el.setAttribute('aria-selected', i === selected ? 'true' : 'false');
    el.setAttribute('aria-posinset', String(i + 1));
    el.setAttribute('aria-setsize', String(model.lines.length));
    const ln = document.createElement('span');
    ln.className = 'bc-ln';
    ln.setAttribute('aria-hidden', 'true');
    ln.textContent = String(i + 1);
    el.append(ln);
    const end = model.folds.get(i);
    const fold = document.createElement(end !== undefined ? 'button' : 'span');
    fold.className = 'bc-fold';
    if (end !== undefined) {
      const closed = model.collapsed.has(i);
      fold.type = 'button';
      fold.tabIndex = -1;
      fold.dataset.fold = String(i);
      fold.textContent = closed ? '▸' : '▾';
      fold.setAttribute('aria-expanded', closed ? 'false' : 'true');
      fold.setAttribute('aria-label', `${closed ? 'Expand' : 'Collapse'} lines ${i + 1} to ${end + 1}`);
    } else fold.setAttribute('aria-hidden', 'true');
    el.append(fold);
    const tx = document.createElement('span');
    tx.className = 'bc-tx';
    const marks = matchesOn(i);
    let col = 0;
    for (const [t, cls] of tokens(model.lines[i], model.kind)) {
      // split the token where a find match starts or ends, so the match is marked inside it
      let rest = t;
      let at = col;
      while (rest) {
        const m = marks.find((x) => x.end > at && x.start < at + rest.length);
        const cut = !m ? rest.length : m.start > at ? m.start - at : Math.min(rest.length, m.end - at);
        const piece = rest.slice(0, cut);
        const node = document.createElement(m && m.start <= at ? 'mark' : 'span');
        if (cls) node.className = cls;
        node.textContent = piece;
        tx.append(node);
        rest = rest.slice(cut);
        at += cut;
      }
      col += t.length;
    }
    if (end !== undefined && model.collapsed.has(i)) {
      const more = document.createElement('span');
      more.className = 'bc-more';
      more.textContent = ` … ${num(end - i)} more line${end - i === 1 ? '' : 's'}`;
      tx.append(more);
    }
    el.append(tx);
    return el;
  }

  function render() {
    raf = 0;
    spacer.style.height = `${rows.length * lh}px`;
    const top = scroller.scrollTop;
    const h = scroller.clientHeight || 480;
    const first = Math.max(0, Math.floor(top / lh) - OVERSCAN);
    const last = Math.min(rows.length, Math.ceil((top + h) / lh) + OVERSCAN);
    win.style.transform = `translateY(${first * lh}px)`;
    const frag = document.createDocumentFragment();
    for (let r = first; r < last; r++) frag.append(lineEl(rows[r]));
    win.replaceChildren(frag);
    if (selected >= 0) scroller.setAttribute('aria-activedescendant', lineId(selected));
    else scroller.removeAttribute('aria-activedescendant');
    // the real row height (font size, zoom): measured once, then everything is placed by it
    const real = win.firstElementChild?.getBoundingClientRect().height;
    if (real && Math.abs(real - lh) > 0.5) {
      lh = real;
      render();
    }
  }
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(render);
  };
  scroller.addEventListener('scroll', schedule, { passive: true });
  // more or fewer lines fit after a resize (a rotated phone, a wider drawer)
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
  ro?.observe(scroller);

  const rowOf = (i) => rows.indexOf(i);
  function reveal(i) {
    const s = hiddenBy(i, model.folds, model.collapsed);
    if (s >= 0) {
      model.collapsed.delete(s);
      rows = viewRows(model.lines.length, model.folds, model.collapsed);
      return reveal(i);
    }
    const r = rowOf(i);
    if (r < 0) return;
    const top = r * lh;
    if (top < scroller.scrollTop + lh || top > scroller.scrollTop + scroller.clientHeight - 2 * lh) scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 3);
  }
  function select(i, { scroll = true } = {}) {
    if (!Number.isInteger(i) || i < 0 || i >= model.lines.length) return;
    selected = i;
    if (scroll) reveal(i);
    render();
    hooks.onSelect?.(i);
  }
  function toggle(i, open) {
    if (!model.folds.has(i)) return;
    const willOpen = open ?? model.collapsed.has(i);
    if (willOpen) model.collapsed.delete(i);
    else model.collapsed.add(i);
    rows = viewRows(model.lines.length, model.folds, model.collapsed);
    render();
  }

  win.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target : null;
    const f = t?.closest('[data-fold]');
    if (f) {
      toggle(Number(f.dataset.fold));
      return;
    }
    const line = t?.closest('.bc-line');
    if (!line) return;
    const i = Number(line.dataset.i);
    select(i, { scroll: false });
    // the second click of a double-click opens the line, not a dblclick listener: select() redraws the rows, so that
    // click lands on a new node, and Chromium then sends no dblclick
    if (e.detail === 2) hooks.onActivate?.(i);
  });
  scroller.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      hooks.onFind?.();
      return;
    }
    const r = rowOf(selected);
    const page = Math.max(1, Math.floor(scroller.clientHeight / lh) - 1);
    const go = (row) => {
      e.preventDefault();
      select(rows[Math.max(0, Math.min(rows.length - 1, row))]);
    };
    if (e.key === 'ArrowDown') go(r < 0 ? Math.floor(scroller.scrollTop / lh) : r + 1);
    else if (e.key === 'ArrowUp') go(r < 0 ? Math.floor(scroller.scrollTop / lh) : r - 1);
    else if (e.key === 'PageDown' && r >= 0) go(r + page);
    else if (e.key === 'PageUp' && r >= 0) go(r - page);
    else if (e.key === 'Home' && (e.ctrlKey || e.metaKey)) go(0);
    else if (e.key === 'End' && (e.ctrlKey || e.metaKey)) go(rows.length - 1);
    else if (e.key === 'ArrowLeft' && model.folds.has(selected) && !model.collapsed.has(selected)) {
      e.preventDefault();
      toggle(selected, false);
    } else if (e.key === 'ArrowRight' && model.collapsed.has(selected)) {
      e.preventDefault();
      toggle(selected, true);
    } else if (e.key === 'Enter' && selected >= 0) {
      e.preventDefault();
      if (model.folds.has(selected)) toggle(selected);
      else hooks.onActivate?.(selected);
    }
  });

  render();
  return {
    scroller,
    destroy: () => ro?.disconnect(),
    select,
    reveal: (i) => {
      reveal(i);
      render();
    },
    highlight(range) {
      hl = range;
      if (range) {
        selected = range.from;
        reveal(range.from);
      }
      render();
    },
    foldAll(closed) {
      model.collapsed = closed ? new Set(model.folds.keys()) : new Set();
      rows = viewRows(model.lines.length, model.folds, model.collapsed);
      render();
    },
    setQuery(q, { reveal: show = true } = {}) {
      matches = findMatches(model.lines, q);
      byLine = new Map();
      for (const m of matches) {
        const list = byLine.get(m.line);
        if (list) list.push(m);
        else byLine.set(m.line, [m]);
      }
      current = matches.length ? 0 : -1;
      if (current >= 0 && show) reveal(matches[0].line);
      render();
      return { count: matches.length, current };
    },
    step(dir) {
      if (!matches.length) return { count: 0, current: -1 };
      current = (current + dir + matches.length) % matches.length;
      reveal(matches[current].line);
      render();
      return { count: matches.length, current };
    },
    get selected() {
      return selected;
    },
  };
}

/* ------------------------------------------------------------------ the panel (DOM) */

/** Wire the Code panel of a rendered Bytecode section body (after every redraw of it). */
export function wireCodePanel(body) {
  const box = body?.querySelector('details[data-bc-code]');
  if (!box) return;
  const chainId = Number(box.dataset.chain);
  const address = String(box.dataset.address ?? '').toLowerCase();
  const pk = keyOf(chainId, address);
  const host = box.querySelector('.bc-codepanel');
  const tabs = [...box.querySelectorAll('[data-bc-tab]')];
  const st = panels.get(pk) ?? { open: false, tab: 'decompiled', views: {} };
  st.views ??= {};
  panels.set(pk, st);
  /**
   * The open view in the address bar (#/contract/<chain>/<address>?code=<tab>), so the page can be shared or reloaded
   * as it is; closing the panel takes it out. Only while the address bar shows this contract (history.state is the
   * app's, and kept).
   */
  const writeHash = (tab) => {
    const plain = contractHref(chainId, address);
    const h = String(location.hash ?? '');
    const at = h.toLowerCase().indexOf('?');
    if ((at < 0 ? h : h.slice(0, at)).toLowerCase() !== plain.toLowerCase()) return;
    const want = tab ? codeHref(chainId, address, tab) : plain;
    if (h !== want) history.replaceState(history.state, '', want);
  };
  let view = null;
  let shown = null;
  let token = 0;
  /** Opened from a link: scroll the panel to the top once its view is in (it grows as it loads). */
  let bringIntoView = false;

  const setTab = (tab, { focus = false } = {}) => {
    st.tab = tab;
    for (const b of tabs) {
      const on = b.dataset.bcTab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      if (on) {
        host.setAttribute('aria-labelledby', b.id);
        if (focus) b.focus();
      }
    }
  };

  /** Where the reader is in the view on screen (kept in the panel's state for when they come back to it). */
  const savePlace = () => {
    // only a view in the page: one a loading line or an error replaced (or a redraw dropped) reads scroll 0, no query
    if (!view || !shown || !view.scroller.isConnected) return;
    st.views[shown.tab] = {
      scrollTop: view.scroller.scrollTop,
      selected: view.selected,
      collapsed: [...shown.model.collapsed],
      query: host.querySelector('.bc-find')?.value ?? '',
    };
  };
  // and as the reader moves, not only when they leave the view: a redraw of the section starts a new panel from it
  let keepTimer = 0;
  const keep = () => {
    clearTimeout(keepTimer);
    keepTimer = setTimeout(savePlace, 100);
  };
  for (const type of ['scroll', 'click', 'keydown', 'input']) host.addEventListener(type, keep, { capture: true, passive: true });

  async function show(tab, then, opts = {}) {
    savePlace();
    setTab(tab);
    writeHash(tab);
    const my = ++token;
    const key = `${pk}:${tab}`;
    let got = opts.fresh ? null : loaded.get(key);
    if (!got) {
      setHTML(
        host,
        html`<p class="muted bc-loading" role="status"><span class="spinner"></span>${tab === 'decompiled' ? `Decompiling… ${opts.timeoutMs ? 'with more time, ' : ''}a large contract can take several seconds.` : 'Disassembling…'}</p>`,
      );
      try {
        got = await fetchView(chainId, address, tab, false, opts.timeoutMs);
      } catch (e) {
        if (my !== token || !host.isConnected) return;
        // role=alert: the loading line was a status, and its failure is read out as well
        setHTML(host, html`<p class="err" role="alert">${e?.message ?? String(e)} <button type="button" class="link" data-bc-retry>Try again</button></p>`);
        host.querySelector('[data-bc-retry]')?.addEventListener('click', () => show(tab, then, opts));
        return;
      }
      remember(key, got);
    }
    if (my !== token || !host.isConnected) return;
    mount(tab, got);
    then?.();
    if (bringIntoView) {
      bringIntoView = false;
      const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      requestAnimationFrame(() => box.scrollIntoView({ block: 'start', behavior: smooth ? 'smooth' : 'auto' }));
    }
  }

  function mount(tab, got, { restore = true } = {}) {
    view?.destroy();
    const d = got.d ?? null;
    const lines = splitLines(got.text);
    const base = d ? lineBase(d.functions, lines) : 1;
    const folds = d ? foldsOf(d.functions, lines.length, base) : new Map();
    const place = restore ? st.views[tab] : null;
    const model = { kind: tab, lines, folds, collapsed: new Set((place?.collapsed ?? []).filter((i) => folds.has(i))), base };
    setHTML(
      host,
      html`${statusHtml(tab, d, address)}${toolbarHtml(tab, d, folds.size)}<div class="bc-viewhost"></div>
        <p class="hint bc-hint">${hintFor(tab, got)}</p>`,
    );
    shown = { tab, got, model, d, index: tab === 'listing' ? listingIndex(lines) : null };
    const input = host.querySelector('.bc-find');
    const count = host.querySelector('.bc-count');
    const toListing = host.querySelector('[data-bc-tolisting]');
    const say = (r) => {
      count.textContent = input.value ? (r.count ? `${num(r.current + 1)} of ${num(r.count)}${r.count >= 10_000 ? '+' : ''}` : 'no match') : '';
    };
    view = mountViewer(host.querySelector('.bc-viewhost'), model, {
      onFind: () => input.focus(),
      onSelect: (i) => {
        if (!toListing) return;
        const r = pcRangeForLine(d, i, base);
        if (r) {
          toListing.removeAttribute('aria-disabled');
          toListing.title = `pc 0x${r.from.toString(16)}${r.to !== r.from ? `-0x${r.to.toString(16)}` : ''}${r.fn ? ` (${r.fn.name})` : ''}`;
        } else {
          toListing.setAttribute('aria-disabled', 'true');
          toListing.title = 'No pc is known for this line';
        }
      },
      onActivate: (i) => tab === 'decompiled' && goListing(i),
    });
    let timer = 0;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        input.dataset.q = input.value;
        say(view.setQuery(input.value));
      }, 120);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(timer);
        if (view) say(e.shiftKey ? view.step(-1) : input.dataset.q === input.value ? view.step(1) : view.setQuery(input.value));
        input.dataset.q = input.value;
      } else if (e.key === 'Escape' && input.value) {
        // clear the find box instead of closing the drawer
        e.stopPropagation();
        input.value = '';
        input.dataset.q = '';
        say(view.setQuery(''));
      }
    });
    for (const b of host.querySelectorAll('[data-bc-find]')) b.addEventListener('click', () => say(input.value ? view.step(b.dataset.bcFind === 'prev' ? -1 : 1) : { count: 0 }));
    // back where the reader was: the find query (without jumping to its first match), the selected line, the scroll
    if (place) {
      if (place.query) {
        input.value = place.query;
        input.dataset.q = place.query;
        say(view.setQuery(place.query, { reveal: false }));
      }
      if (place.selected >= 0 && place.selected < lines.length) view.select(place.selected, { scroll: false });
      view.scroller.scrollTop = place.scrollTop;
    }
    host.querySelector('[data-bc-more]')?.addEventListener('click', (e) => {
      if (isBusy(e.currentTarget)) return;
      // the route's one longer level (MAX_REQUEST_TIMEOUT_MS); a result cut short is cached for ten minutes otherwise
      void show('decompiled', null, { fresh: true, timeoutMs: MORE_TIME_MS });
    });
    host.querySelector('.bc-fnsel')?.addEventListener('change', (e) => {
      const f = d?.functions?.[Number(e.currentTarget.value)];
      if (!f) return;
      view.select(Number(f.startLine) - base);
      view.scroller.focus();
    });
    for (const b of host.querySelectorAll('[data-bc-fold]')) b.addEventListener('click', () => view.foldAll(b.dataset.bcFold === 'all'));
    toListing?.addEventListener('click', () => {
      if (isBusy(toListing)) return;
      if (view.selected >= 0) goListing(view.selected);
    });
    host.querySelector('[data-bc-copyall]')?.addEventListener('click', () => copyAndToast(lines.join('\n'), `Copied ${num(lines.length)} lines`));
    host.querySelector('[data-bc-download]')?.addEventListener('click', () => downloadText(fileName(address, tab), `${lines.join('\n')}\n`));
    host.querySelector('[data-bc-names]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (isBusy(btn)) return;
      setBusy(btn, true);
      btn.textContent = 'Looking up…';
      try {
        const fresh = await fetchView(chainId, address, 'decompiled', true);
        remember(`${pk}:decompiled`, fresh);
        if (!host.isConnected) return;
        const l = fresh.d?.lookup;
        // the names change, not the lines: back where the reader is, and only while this view is still on screen
        if (shown?.tab === 'decompiled' && view?.scroller.isConnected) {
          savePlace();
          mount('decompiled', fresh);
          (host.querySelector('[data-bc-names]') ?? host.querySelector('.bc-find'))?.focus();
        }
        toast(l ? `Named ${l.functions.named} of ${l.functions.asked} functions and ${l.events.named} of ${l.events.asked} events looked up` : 'Looked up', { kind: 'ok' });
      } catch (err) {
        toast(err?.message ?? String(err), { kind: 'error' });
        if (btn.isConnected) {
          setBusy(btn, false);
          btn.textContent = 'Look up unknown names';
        }
      }
    });
  }

  /** From a decompiled line to the listing: the instructions at its pc (or its function's entry), highlighted. */
  function goListing(i) {
    const r = shown?.tab === 'decompiled' ? pcRangeForLine(shown.d, i, shown.model.base) : null;
    if (!r) {
      toast('No pc is known for this line.');
      return;
    }
    void show('listing', () => {
      const idx = shown?.index;
      if (!idx || !view) return;
      const from = lineForPc(idx, r.from);
      const to = Math.max(from, lineForPc(idx, r.to));
      if (from < 0) return;
      view.highlight({ from, to });
      view.scroller.focus();
    });
  }

  for (const b of tabs) {
    b.addEventListener('click', () => {
      if (st.tab !== b.dataset.bcTab || !host.childElementCount) void show(b.dataset.bcTab);
    });
    // the tabs pattern: arrows move between tabs (and open them), Home / End to the first / last
    b.addEventListener('keydown', (e) => {
      const i = tabs.indexOf(b);
      const next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null;
      if (next === null) return;
      e.preventDefault();
      const t = tabs[(next + tabs.length) % tabs.length];
      setTab(t.dataset.bcTab, { focus: true });
      void show(t.dataset.bcTab);
    });
  }
  box.addEventListener('toggle', () => {
    st.open = box.open;
    if (box.open && !host.childElementCount) void show(st.tab);
    else writeHash(box.open ? st.tab : null);
  });

  /** Open the panel on a view, scrolled into sight with its tab focused (a followed link, a deep link). */
  const openOn = (tab) => {
    st.tab = tab;
    setTab(tab);
    bringIntoView = true;
    // the toggle event loads a view into an empty panel only: a closed one still holds the view it was closed on
    const load = box.open || host.childElementCount > 0;
    box.open = true;
    if (load) void show(tab);
    box.querySelector(`[data-bc-tab="${tab}"]`)?.focus({ preventScroll: true });
  };
  // the newest drawing of each contract's section only (a drawer redrawn, or another contract's, leaves the old box
  // detached: dropping it lets its viewer and its text go)
  for (const [k, m] of mounted) if (!m.box.isConnected) mounted.delete(k);
  mounted.set(pk, { box, openOn });

  // a followed "Decompiled" link, or a deep link with ?code= (honoured once per page load), for this contract
  const fromHash = hashHonoured.has(pk) ? null : codeTabFromHash(location.hash, chainId, address);
  if (fromHash) hashHonoured.add(pk);
  const wanted = pending?.key === pk ? pending.tab : fromHash;
  if (pending?.key === pk) pending = null;
  if (wanted) openOn(wanted);
  else if (box.open) void show(st.tab);
}

/**
 * The evm view's hint: the syntax, and which engine printed it (the disasm route's X-Disassembler: native is
 * wjmelements/evm itself, port its TypeScript port; X-Disassembler-Note says why the tool was not used).
 */
export function evmHint(engine, note) {
  const syntax = "wjmelements/evm's function syntax: each opcode with its arguments nested, JUMPDESTs as <pc>:.";
  if (engine === 'native') return `${syntax} Printed by wjmelements/evm itself.`;
  if (engine !== 'port') return syntax;
  const why = typeof note === 'string' ? note.replace(/^wjmelements\/evm not used: /, '').replace(/; disassembled by the TypeScript port$/, '').trim() : '';
  return `${syntax} Printed by its TypeScript port${why ? `; not by wjmelements/evm itself: ${why}` : ''}.`;
}

/**
 * The line under a view, for what fetchView got: how to use the decompiled view, how to read the listing, and which
 * engine printed the evm view.
 */
export function hintFor(tab, got) {
  if (tab === 'decompiled') return 'Select a line (click, or the arrow keys) and press Show in listing, or double-click it, to see the instructions it comes from.';
  if (tab === 'listing') return 'pc in hex · ~ marks code no path reaches · a label before every JUMPDEST.';
  return evmHint(got?.engine ?? null, got?.note ?? null);
}

/** Fetch one view: {text, d} for the decompiled one (d is its JSON), {text, engine, note} for the assembly. */
export async function fetchView(chainId, address, tab, lookup, timeoutMs) {
  const base = `/api/bytecode/${encodeURIComponent(chainId)}/${encodeURIComponent(address)}`;
  if (tab === 'decompiled') {
    const q = new URLSearchParams();
    if (lookup) q.set('lookup', '1');
    if (Number.isInteger(timeoutMs)) q.set('timeout', String(timeoutMs));
    const qs = q.toString();
    const d = await api(`${base}/decompile${qs ? `?${qs}` : ''}`);
    if (!d || typeof d !== 'object' || typeof d.text !== 'string') throw new Error('The server sent no decompiled text.');
    return { text: d.text, d };
  }
  let engine = null;
  let note = null;
  const text = await api(`${base}/disasm?format=${tab === 'listing' ? 'listing' : 'evm'}`, {
    onHeaders: (h) => {
      engine = h.get('x-disassembler');
      note = h.get('x-disassembler-note');
    },
  });
  if (typeof text !== 'string') throw new Error('The server sent no assembly text.');
  return { text, engine, note };
}

/**
 * Once, from bytecode.js: the panel's stylesheet, and a listener that notes which view a followed "Decompiled" link
 * asks for (the app's own link handler opens the drawer; the section then opens the Code panel on that view). When the
 * drawer already shows that contract, its panel opens at once. Both listeners go through listen(): they stop if the
 * bytecode module is rolled back.
 */
export function installCodeView() {
  addStylesheet(new URL('./decompiled.css', import.meta.url));
  listen(
    document,
    'click',
    (e) => {
      const a = e.target instanceof Element ? e.target.closest('a[data-bc-open-code]') : null;
      if (!a) return;
      const tab = TAB_IDS.includes(a.dataset.bcOpenCode) ? a.dataset.bcOpenCode : 'decompiled';
      pending = { key: keyOf(a.dataset.chain, a.dataset.address), tab };
      // the drawer already shows that contract (the app does not draw it again): open its panel now
      setTimeout(() => {
        const m = pending && mounted.get(pending.key);
        if (!m || !m.box.isConnected) return;
        pending = null;
        m.openOn(tab);
      }, 0);
    },
    true,
  );
  // a ?code= deep link to the contract already on screen (typed, or Back / Forward): the app does not redraw the
  // drawer for it, so the panel opens on that view itself
  listen(window, 'hashchange', () => {
    // a ?code= link followed now is honoured when its contract's section draws, even if one was in this page load
    const link = /^#\/contract\/([^/?#]+)\/([^/?#]+)\?/.exec(String(location.hash ?? ''));
    if (link && codeTabFromHash(location.hash, link[1], link[2])) hashHonoured.delete(keyOf(link[1], link[2]));
    for (const [k, m] of mounted) {
      if (!m.box.isConnected) continue;
      const [chain, address] = k.split(':');
      const tab = codeTabFromHash(location.hash, chain, address);
      if (tab) m.openOn(tab);
    }
  });
}

/** The "Decompiled" link of a search result row (see wantsDecompiledLink). */
export function decompiledLink(row) {
  return html`<a class="badge info bc-declink" href="${codeHref(row.chainId, row.address)}" data-bc-open-code="decompiled" data-chain="${row.chainId}" data-address="${String(row.address).toLowerCase()}"
    title="${`Open the decompiled bytecode of ${short(row.address)}`}">Decompiled<span class="sr-only">${` code of ${short(row.address)}`}</span></a>`;
}
