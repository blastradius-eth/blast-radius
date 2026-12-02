// Read-only code views. Reuse the local decompiler's safe text helpers without its drawer or lookup actions.
import { $, $$, api, copyAndToast, downloadText, html, num, setHTML } from '../../lib.js';
import { evmHint, lineBase, splitLines, summaryLine, tokens } from '../bytecode/decompiled.js';

const TABS = [
  { id: 'decompiled', label: 'Pseudo-Solidity' },
  { id: 'disassembly', label: 'Disassembly (evm)' },
  { id: 'listing', label: 'Instruction listing' },
  { id: 'raw', label: 'Raw bytecode' },
];
let uid = 0;

export const reviewedFunctions = (d) => (Array.isArray(d?.decompiled?.functions) ? d.decompiled.functions : []).filter(
  (f) => Number.isSafeInteger(f?.entry) && f.entry >= 0 && f.analyzed !== false && f.kind !== 'dispatcher' && f.name !== '__function_selector__',
);

export const functionLabel = (f) => `${f.signature || f.name || f.selector || 'internal function'}${f.selector && !f.signature ? ` · ${f.selector}` : ''} · pc ${f.entry}`;

export function codeUrl(request, format) {
  const q = new URLSearchParams({ chainId: String(request.chainId), address: request.address, target: request.target, format });
  if (request.block !== undefined && request.block !== '') q.set('block', String(request.block));
  if (request.blockHash) q.set('blockHash', request.blockHash);
  if (request.codeHash) q.set('codeHash', request.codeHash);
  return `/api/incident/code?${q}`;
}

/** Snapshot all alternate formats at the exact same end-of-block state and runtime hash. */
export function pinnedRequest(request, result) {
  return { ...request, block: String(result.snapshot.block), blockHash: result.snapshot.blockHash, codeHash: result.code?.codeHash };
}

export function snapshotHtml(d) {
  const s = d.snapshot;
  if (!s) return html`<p class="err-text">The server returned no chain snapshot.</p>`;
  return html`<dl class="incident-meta">
    <dt>Deployment</dt><dd class="mono">${s.address}</dd>
    <dt>Snapshot</dt><dd>Block ${num(s.block)} · end-of-block state${s.timestamp ? ` · ${new Date(s.timestamp * 1000).toISOString()}` : ''}</dd>
    <dt>Block hash</dt><dd class="mono incident-hash">${s.blockHash || 'unavailable'}</dd>
    <dt>Displayed runtime</dt><dd>${d.code ? html`<span class="mono">${d.code.address}</span> · ${d.code.role} · ${num(d.code.size)} bytes` : 'unavailable'}</dd>
    ${s.proxy?.kind ? html`<dt>Proxy</dt><dd>${s.proxy.kind}${s.proxy.implementation ? html` · <span class="mono">${s.proxy.implementation}</span>` : ''}</dd>` : ''}
    ${d.code ? html`<dt>Runtime SHA-256</dt><dd class="mono incident-hash">${d.code.codeHash}</dd>` : ''}
    <dt>Availability</dt><dd>${s.status === 'ok' ? (d.complete ? 'Complete' : 'Partial analysis') : s.status || 'unknown'}</dd>
  </dl>
  ${Array.isArray(d.warnings) && d.warnings.length ? html`<ul class="incident-notes hint">${d.warnings.map((w) => html`<li>${w}</li>`)}</ul>` : ''}`;
}

/** Mount a self-contained, cancellable viewer. It sends no code or selectors to an outside service. */
export function mountCodeViewer(host, first, request, { requireFunction = false, onFunction = () => {}, reviewId = null } = {}) {
  const id = `incident-code-${++uid}`;
  const control = new AbortController();
  const cache = new Map([[first.format, first]]);
  const pin = pinnedRequest(request, first);
  let tab = first.format === 'listing' ? 'listing' : first.format === 'disassembly' ? 'disassembly' : 'decompiled';
  let selected = '';
  let activeText = first.text || '';
  let generation = 0;
  const functions = reviewedFunctions(first);

  setHTML(host, html`<div class="incident-code">
    <div class="tabs" role="tablist" aria-label="Runtime code format">
      ${TABS.map((t) => html`<button type="button" class="tab ${tab === t.id ? 'active' : ''}" role="tab" id="${id}-${t.id}" data-code-tab="${t.id}" aria-controls="${id}-panel" aria-selected="${tab === t.id ? 'true' : 'false'}" tabindex="${tab === t.id ? '0' : '-1'}">${t.label}</button>`)}
    </div>
    <div class="incident-code-toolbar">
      <label class="field"><span class="lbl">${requireFunction ? 'Reviewed function' : 'Function'}</span>
        <select data-code-function><option value="">${requireFunction ? 'Select the function you reviewed' : 'Whole contract'}</option>
          ${functions.map((f) => html`<option value="${f.entry}">${functionLabel(f)}</option>`)}
        </select>
      </label>
      <button type="button" class="ghost" data-code-copy>Copy code</button>
      <button type="button" class="ghost" data-code-download>Download</button>
    </div>
    <div id="${id}-panel" role="tabpanel" aria-labelledby="${id}-${tab}">
      <div data-code-status class="hint" role="status" aria-live="polite"></div>
      <pre class="incident-code-window" tabindex="0" aria-label="Runtime code"><code data-code-lines></code></pre>
    </div>
    ${requireFunction && !functions.length ? html`<p class="hint">No reconstructed, analyzed function is available to select from this runtime.</p>` : ''}
  </div>`);

  function draw(d) {
    if (control.signal.aborted || !host.isConnected) return;
    let lines = splitLines(d.text || '');
    let start = 0;
    if (tab === 'decompiled' && selected !== '') {
      const f = functions.find((fn) => String(fn.entry) === selected);
      const base = lineBase(first.decompiled?.functions, splitLines(first.text));
      if (f && Number.isInteger(f.startLine) && Number.isInteger(f.endLine)) {
        start = Math.max(0, f.startLine - base);
        lines = lines.slice(start, f.endLine - base + 1);
      }
    }
    activeText = lines.join('\n');
    const raw = tab === 'raw';
    const pre = $('.incident-code-window', host);
    pre.classList.toggle('incident-raw', raw);
    setHTML($('[data-code-lines]', host), html`${lines.map((line, i) => html`<span class="incident-code-line"><span class="incident-line-number" aria-hidden="true">${i + start + 1}</span>${raw ? line : tokens(line, tab === 'decompiled' ? 'decompiled' : 'listing').map(([text, cls]) => html`<span class="${cls}">${text}</span>`)}</span>`)}`);
    const hint = tab === 'decompiled'
      ? `${summaryLine(d.decompiled)}. Reconstructed pseudo-Solidity can omit or misrepresent behavior; review the original runtime evidence.`
      : tab === 'raw' ? `${num(first.code?.size ?? 0)} runtime bytes at the pinned block.`
        : tab === 'listing' ? 'Instruction offsets are hexadecimal. This listing is generated locally.'
          : evmHint(d.engine === 'wjmelements/evm' ? 'native' : d.engine === 'typescript-port' ? 'port' : null, d.warnings?.join('; '));
    $('[data-code-status]', host).textContent = hint;
  }

  async function show(next, focus = false) {
    if (!TABS.some((t) => t.id === next) || control.signal.aborted) return;
    const own = ++generation;
    tab = next;
    for (const b of $$('[data-code-tab]', host)) {
      const on = b.dataset.codeTab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    }
    $(`#${id}-panel`, host).setAttribute('aria-labelledby', `${id}-${tab}`);
    try {
      let d = tab === 'raw' ? { text: first.code?.code || '', format: 'raw' } : cache.get(tab);
      if (!d) {
        $('[data-code-status]', host).textContent = 'Reading this format from the pinned runtime…';
        $('[data-code-lines]', host).textContent = '';
        const path = reviewId
          ? `/api/incident/reviews/${encodeURIComponent(reviewId)}/code?${new URLSearchParams({ format: tab })}`
          : codeUrl(pin, tab);
        d = await api(path, { signal: control.signal });
        cache.set(tab, d);
      }
      if (own === generation) draw(d);
    } catch (e) {
      if (control.signal.aborted || own !== generation) return;
      $('[data-code-status]', host).textContent = e.message || String(e);
      $('[data-code-lines]', host).textContent = '';
    }
  }

  host.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button') : null;
    if (!b) return;
    if (b.dataset.codeTab) void show(b.dataset.codeTab, true);
    if (b.hasAttribute('data-code-copy')) void copyAndToast(activeText);
    if (b.hasAttribute('data-code-download')) downloadText(`${first.code?.address || 'contract'}.${tab === 'decompiled' ? 'pseudo.sol' : tab === 'raw' ? 'hex' : `${tab}.txt`}`, activeText);
  }, { signal: control.signal });
  $('.tabs', host).addEventListener('keydown', (e) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const next = { ArrowRight: TABS[(i + 1) % TABS.length], ArrowLeft: TABS[(i + TABS.length - 1) % TABS.length], Home: TABS[0], End: TABS[TABS.length - 1] }[e.key];
    if (next) { e.preventDefault(); void show(next.id, true); }
  }, { signal: control.signal });
  $('[data-code-function]', host).addEventListener('change', (e) => {
    selected = e.target.value;
    const fn = functions.find((f) => String(f.entry) === selected) || null;
    onFunction(fn);
    void show('decompiled');
  }, { signal: control.signal });
  draw(first);
  return { stop: () => { control.abort(); generation++; }, selectedFunction: () => functions.find((f) => String(f.entry) === selected) || null };
}
