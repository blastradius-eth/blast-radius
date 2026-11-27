// Core sections of the contract drawer: overview, code features, library files, and the source viewer.
// The drawer itself (open/close, focus, deep links, the header) lives in app.js; feature modules add sections with
// registerDrawerSection({ id, order, title, render(contract), after(el, contract) }) and slot in by `order`.

import {
  $$,
  api,
  chainName,
  chains,
  contactHtml,
  copyAndToast,
  esc,
  explorerName,
  explorerUrl,
  featureLabel,
  html,
  num,
  plural,
  raw,
  registerDrawerSection,
  relTime,
  reloadDrawer,
  searchHref,
  isBusy,
  setBusy,
  setHTML,
  short,
  store,
  usd,
  dateTime,
} from '../lib.js';

const HIGHLIGHT_TIMEOUT_MS = 800;
const HIGHLIGHT_MAX_CHARS = 1_500_000;

/** The search that finds everything running this contract's code, on its chain and every other chain with data. */
function sameCodeQuery(c) {
  const others = chains()
    .filter((x) => x.id !== c.chainId && x.indexed > 0)
    .map((x) => x.id);
  return { chains: [c.chainId, ...others], sameCodeAs: c.address, sameCodeChain: c.chainId, block: 'latest', label: `Same code as ${short(c.address)}` };
}

const link = (chainId, address) => html`<a class="mono" href="#/contract/${chainId}/${address}">${address}</a>`;

/** Rows whose code and source are not fetched yet (GET /api/contract `fetched`; older servers: by status). */
const notFetched = (c) => (typeof c.fetched === 'boolean' ? !c.fetched : ['queued', 'fetching', 'error'].includes(c.status));
const STATUS_TEXT = { queued: 'queued, not fetched yet', fetching: 'being fetched right now', error: 'the last fetch failed' };

/** The size of its code: never "no code" for a row whose code was not fetched (code_size is null then). */
function codeText(c) {
  if (c.code_size) return `${num(c.code_size)} bytes of code`;
  if (c.code_size === 0 || c.status === 'nocode') return 'no code at this address';
  return 'code not fetched yet';
}

/** A stored valuation as one line: value at risk (max of held and issued), its block, and when it was priced. */
function valueLine(v) {
  const total = Number.isFinite(v.total_usd) ? v.total_usd : Math.max(v.held_usd ?? 0, v.token_usd ?? 0);
  return html`${usd(total)} at block ${num(v.block)} <span class="faint" title="${dateTime(v.computed_at)}">(priced ${relTime(v.computed_at)})</span>
    <div class="faint">
      ${[...(v.assets ?? []).slice(0, 4).map((a) => `${a.symbol} ${usd(a.usd)}${a.source ? ` (${a.source})` : ''}`), ...(v.token_usd ? [`issued ${usd(v.token_usd)}`] : [])].join(' · ')}
    </div>`;
}

registerDrawerSection({
  id: 'overview',
  order: 10,
  render: (c) => {
    const ex = explorerUrl(c.chainId, c.address);
    const lang = c.language ? `${c.language} ${c.compiler_version ?? ''}`.trim() : '—';
    const v = c.valuation;
    // The value at the block of the search on screen, when it differs from the latest one (a historical search).
    const at = c.valuationAt && (!v || c.valuationAt.block !== v.block) ? c.valuationAt : null;
    const pending = notFetched(c);
    return html`
      ${pending
        ? html`<div class="notice">
            <p><b>Not fetched yet.</b> This address is in the index (${STATUS_TEXT[c.status] ?? c.status}), but its code and source are not, so searches cannot match it.</p>
            ${c.error ? html`<p class="err-text small">${c.error}</p>` : ''}
            <p class="muted">Indexing it now fetches its verified source (about one Etherscan call) and its bytecode, resolves proxies, and prices what it holds.</p>
            <div class="row-actions"><button class="primary" type="button" data-index-now>Index it now</button></div>
            <div class="index-status" aria-live="polite"></div>
          </div>`
        : ''}
      <div class="row-actions">
        ${pending ? '' : html`<a class="ghost" href="${searchHref(sameCodeQuery(c))}">Find everything running this code</a>`}
        ${ex ? html`<a class="ghost" href="${ex}" target="_blank" rel="noopener noreferrer">Open on ${explorerName(c.chainId)} ↗</a>` : ''}
      </div>
      <dl class="kv">
        <dt>Chain</dt>
        <dd>${chainName(c.chainId)} <span class="faint">(chain ${c.chainId})</span></dd>
        <dt>Status</dt>
        <dd>
          ${c.verified ? html`<span class="badge ok">verified</span>` : html`<span class="badge ${pending ? 'warn' : ''}">${pending ? 'not fetched' : c.status}</span>`}
          ${codeText(c)}
        </dd>
        <dt>Compiler</dt>
        <dd>${lang}${c.optimization === 1 ? ` · optimizer ${c.runs ?? ''} runs` : ''}${c.evm_version ? ` · EVM ${c.evm_version}` : ''}</dd>
        ${c.implementation
          ? html`<dt>Runs code from</dt>
              <dd>
                ${c.implementationName ? html`<b>${c.implementationName}</b> ` : ''}${link(c.chainId, c.implementation)}
                <span class="faint">(${c.proxy_kind ?? 'proxy'})</span>
              </dd>`
          : ''}
        ${c.factory?.factory
          ? html`<dt>Deployed by</dt>
              <dd>${link(c.chainId, c.factory.factory)} ${c.factory.block ? html`<span class="faint">block ${num(c.factory.block)}</span>` : ''}</dd>`
          : ''}
        ${c.clones ? html`<dt>Clones and proxies</dt><dd>${plural(c.clones, 'deployment runs', 'deployments run')} this contract’s code</dd>` : ''}
        ${c.sameSource > 0 ? html`<dt>Same source</dt><dd>${plural(c.sameSource, 'other contract has', 'other contracts have')} identical verified source</dd>` : ''}
        ${c.children ? html`<dt>Factory</dt><dd>created ${plural(c.children, 'contract')}</dd>` : ''}
        <dt>Security contact</dt>
        <dd>${c.security_contact ? contactHtml(c.security_contact) : html`<span class="faint">none declared in source (@custom:security-contact)</span>`}</dd>
        ${v
          ? html`<dt>Latest value</dt>
              <dd>${valueLine(v)}</dd>`
          : ''}
        ${at
          ? html`<dt>At the search's block</dt>
              <dd>${valueLine(at)}</dd>`
          : ''}
        <dt>Found via</dt>
        <dd>${String(c.discovered_via ?? '').split(' ').filter(Boolean).join(', ') || '—'}</dd>
        ${c.license && c.license !== 'None' ? html`<dt>License</dt><dd>${c.license}</dd>` : ''}
      </dl>`;
  },
  after: (el, c) => {
    el.querySelector('[data-index-now]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (isBusy(btn)) return;
      const status = el.querySelector('.index-status');
      // Busy, not disabled: keyboard focus stays on the button while it indexes (the reloaded drawer takes it after),
      // as the not-in-the-index drawer's "Index it now" does (app.js).
      setBusy(btn, true);
      setHTML(status, html`<p class="muted"><span class="spinner"></span>Indexing ${short(c.address)}…</p>`);
      try {
        await api('/api/index', { method: 'POST', body: { address: c.address, chainId: c.chainId } });
        if (btn.isConnected) reloadDrawer(); // else the drawer moved on to another contract, or closed
      } catch (err) {
        if (!btn.isConnected) return;
        setBusy(btn, false);
        setHTML(status, html`<p class="err">${err?.message ?? String(err)}</p>`);
      }
    });
  },
});

registerDrawerSection({
  id: 'features',
  order: 20,
  title: 'Code features',
  render: (c) => (c.features?.length ? html`<div class="chips">${c.features.map((f) => html`<span class="chip plain" title="${featureLabel(f)}">${f}</span>`)}</div>` : ''),
});

registerDrawerSection({
  id: 'libraries',
  order: 30,
  title: 'Library files',
  render: (c) => {
    const libs = (c.files ?? []).filter((f) => f.lib);
    if (!libs.length) return '';
    return html`<table class="simple">
      <thead>
        <tr><th>File</th><th>Library</th><th>Version</th></tr>
      </thead>
      <tbody>
        ${libs.map((f) => html`<tr><td class="mono">${f.lib_file}</td><td>${f.lib}</td><td>${f.lib_version ?? html`<span class="faint">unknown</span>`}</td></tr>`)}
      </tbody>
    </table>`;
  },
});

registerDrawerSection({
  id: 'source',
  order: 90,
  title: (c) => {
    const n = (c.files ?? []).filter((f) => f.hash).length;
    return n ? `Source (${n} ${n === 1 ? 'file' : 'files'})` : '';
  },
  render: (c) => {
    const files = (c.files ?? []).filter((f) => f.hash);
    if (!files.length) return '';
    return html`<ul class="files" aria-label="Source files">
        ${files.map(
          (f) => html`<li>
            <button type="button" class="file" data-path="${f.path}"><span class="p" title="${f.path}">${f.path}</span>${f.lib_version ? html`<span class="faint">v${f.lib_version}</span>` : ''}</button>
          </li>`,
        )}
      </ul>
      <div class="srcview"></div>`;
  },
  after: (el, c) => {
    const buttons = $$('button.file', el);
    for (const b of buttons) b.addEventListener('click', () => showSource(el, c, b));
    const main = mainFile(buttons.map((b) => b.dataset.path ?? ''), c);
    if (main !== null) showSource(el, c, buttons[main]);
  },
});

/**
 * The file to open first (its index in `paths`): the one named exactly after the contract (<Name>.sol / .vy, so
 * ITokenERC721.sol never wins over TokenERC721.sol), else the first file that is neither a library file nor under an
 * interfaces folder, else the first file. Null when there is none.
 */
export function mainFile(paths, c) {
  if (!paths.length) return null;
  const base = (p) => String(p).split('#')[0].split('/').pop() ?? '';
  const named = c?.name ? paths.findIndex((p) => base(p) === `${c.name}.sol` || base(p) === `${c.name}.vy`) : -1;
  if (named >= 0) return named;
  const isLib = (p) => (c?.files ?? []).find((f) => f.path === p)?.lib;
  const plain = paths.findIndex((p) => !isLib(p) && !/(^|\/)interfaces?\//i.test(p));
  return plain >= 0 ? plain : 0;
}

/** What the last search looked for, as one regex source: its source regex, the lock decorator, inherited names, library files. */
function highlightSource() {
  const q = store.get('query');
  if (!q) return null;
  const parts = [];
  if (typeof q.sourceRegex === 'string' && q.sourceRegex) parts.push(q.sourceRegex);
  if ((q.features ?? []).some((f) => String(f).startsWith('vy:nonreentrant'))) parts.push('@nonreentrant');
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = (q.inherits ?? []).flatMap((l) => String(l).split('|')).map((s) => s.trim()).filter((s) => /^[A-Za-z_$][\w$]*$/.test(s));
  if (names.length) parts.push(`\\b(?:${names.map(reEsc).join('|')})\\b`);
  const libs = (q.libraries ?? []).map((l) => String(l.file ?? '').split('/').pop()).filter(Boolean);
  if (libs.length) parts.push(libs.map(reEsc).join('|'));
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : parts.map((p) => `(?:${p})`).join('|');
}

/** Match ranges from the worker, or null (no pattern, invalid pattern, too slow, or no worker support). */
function findRanges(text, source) {
  return new Promise((resolve) => {
    let w;
    try {
      w = new Worker(new URL('./highlight-worker.js', import.meta.url));
    } catch {
      resolve({ ok: false, error: 'no worker' });
      return;
    }
    const t = setTimeout(() => {
      w.terminate();
      resolve({ ok: false, timeout: true });
    }, HIGHLIGHT_TIMEOUT_MS);
    w.onmessage = (e) => {
      clearTimeout(t);
      w.terminate();
      resolve(e.data ?? { ok: false });
    };
    w.onerror = (e) => {
      e.preventDefault();
      clearTimeout(t);
      w.terminate();
      resolve({ ok: false, error: 'worker error' });
    };
    w.postMessage({ text, source, flags: 'gm' });
  });
}

/** Escaped source as one span per line, with <mark> around the match ranges (clipped at line breaks). */
function sourceMarkup(text, ranges) {
  const out = [];
  let ri = 0;
  let offset = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    const end = offset + line.length;
    while (ri < ranges.length && ranges[ri][1] <= start) ri++;
    let s = '';
    let pos = start;
    for (let j = ri; j < ranges.length && ranges[j][0] < end; j++) {
      const a = Math.max(ranges[j][0], start);
      const b = Math.min(ranges[j][1], end);
      if (b > a) {
        s += `${esc(text.slice(pos, a))}<mark>${esc(text.slice(a, b))}</mark>`;
        pos = b;
      }
      if (ranges[j][1] > end) break;
    }
    out.push(`<span class="l">${s}${esc(text.slice(pos, end))}</span>`);
    offset = end + 1;
  }
  return out.join('');
}

async function showSource(el, c, btn) {
  for (const b of $$('button.file', el)) {
    b.classList.toggle('active', b === btn);
    b.setAttribute('aria-pressed', String(b === btn));
  }
  const view = el.querySelector('.srcview');
  const path = btn.dataset.path ?? '';
  const ticket = (view.dataset.ticket = String(Number(view.dataset.ticket ?? 0) + 1));
  setHTML(view, html`<p class="muted"><span class="spinner"></span>Loading source…</p>`);
  let text;
  try {
    text = String(await api(`/api/contract/${c.chainId}/${c.address}/file?path=${encodeURIComponent(path)}`));
  } catch (e) {
    if (view.dataset.ticket === ticket) setHTML(view, html`<p class="err">${e?.message ?? String(e)}</p>`);
    return;
  }
  const pattern = highlightSource();
  let ranges = [];
  let note = '';
  if (pattern && text.length <= HIGHLIGHT_MAX_CHARS) {
    const r = await findRanges(text, pattern);
    if (r.ok) ranges = r.ranges;
    else note = r.timeout ? 'Highlighting was skipped: the search pattern took too long on this file.' : '';
  }
  if (view.dataset.ticket !== ticket || !view.isConnected) return;
  setHTML(
    view,
    html`<div class="srcbar">
        <span class="mono faint" title="${path}">${path}</span>
        ${ranges.length ? html`<span class="faint">${num(ranges.length)} highlighted ${ranges.length === 1 ? 'match' : 'matches'}</span>` : ''}
        <button type="button" class="link" data-copy-src>Copy file</button>
      </div>
      ${note ? html`<p class="hint">${note}</p>` : ''}
      <pre class="src" tabindex="0" aria-label="${`Source of ${path}`}">${raw(sourceMarkup(text, ranges))}</pre>`,
  );
  view.querySelector('[data-copy-src]')?.addEventListener('click', () => copyAndToast(text, 'Source copied'));
  const first = view.querySelector('mark');
  const pre = view.querySelector('pre.src');
  if (first && pre) pre.scrollTop = Math.max(0, first.offsetTop - pre.clientHeight / 3);
}
