// Public ABI interface discovery from the already-analyzed local index. The public pool panel loads its own market snapshot.
import { $, addStylesheet, api, chainBadge, chainName, copyAndToast, html, num, registerView, replaceRoute, setBusy, setHTML, views } from '../../lib.js';
import { FUNCTION_SEARCH_CHAINS, functionChainCounts, functionExplorerAddress, functionSearchHref, functionSearchPage, functionSearchParams, functionSearchUrl } from './function-search-logic.js';
import { mountPublicPoolRanking } from '../lp-pools/panel.js';
import { mountManagedLiquidity } from './managed-liquidity.js';

addStylesheet(new URL('../function-search.css', import.meta.url));
registerView({ id: 'functions', title: 'Function Search', nav: 'Functions', order: 17, render });

const MATCH_LABELS = { direct: 'Direct deployment', clone: 'Clone', proxy: 'Proxy' };
const scopeName = (id) => id === null ? 'All chains' : chainName(id);
const live = (state) => !state.life.signal.aborted && state.el.isConnected;

function render(el, params) {
  const requestedChain = Number(params.query.get('chainId'));
  const initialChain = FUNCTION_SEARCH_CHAINS.includes(requestedChain) ? requestedChain : null;
  const state = { el, life: new AbortController(), request: null, sequence: 0, active: null, globalCounts: new Map(),
    chainId: initialChain, counts: null, stopManaged: null };
  const showPoolRanking = views().some((view) => view.id === 'lp-pools');
  const showManaged = views().some((view) => view.id === 'incident');
  setHTML(el, html`<div class="function-search-page">
    <header class="function-search-heading"><h1 class="page-title">Function Search</h1><p class="lede">Find indexed deployments by function name, ABI signature, or 4-byte selector.</p></header>
    <form class="card function-search-form" data-function-search-form>
      <div class="function-search-fields"><label class="field"><span class="lbl">Function name, ABI signature, or 0x selector</span><input type="text" name="function-query" data-function-query required maxlength="300" autocomplete="off" spellcheck="false" value="${params.query.get('q') || ''}" placeholder="transfer, transfer(address,uint256), or 0xa9059cbb" /></label>
        <button type="submit" class="primary" data-function-submit>Search functions</button></div>
      <div class="function-search-chain-counts" role="group" aria-label="Filter indexed deployments by chain">
        ${[null, ...FUNCTION_SEARCH_CHAINS].map((id) => html`<button type="button" class="function-chain-pill" data-function-chain-pill="${id ?? ''}" aria-pressed="${initialChain === id}" aria-label="${scopeName(id)}">${id === null ? 'All' : chainBadge(id)}<strong hidden></strong></button>`)}
      </div>
      <p class="hint">Search the analyzed index. Try <button type="button" class="link mono" data-function-example="0x70a08231">0x70a08231</button>.</p>
      <div class="function-search-status" data-function-status role="status" aria-live="polite"></div>
    </form>
    ${showManaged ? html`<section class="function-search-managed" data-function-managed-liquidity hidden></section>` : ''}
    <section class="function-search-results" data-function-results aria-busy="false"></section>
    ${showPoolRanking ? html`<section class="function-search-pools" data-function-pool-ranking aria-labelledby="function-lp-ranking-title"></section>` : ''}
  </div>`);

  const form = $('[data-function-search-form]', el);
  const input = $('[data-function-query]', el);
  const chainButtons = [...form.querySelectorAll('[data-function-chain-pill]')];
  const results = $('[data-function-results]', el);
  const status = $('[data-function-status]', el);
  const submit = $('[data-function-submit]', el);
  const managed = $('[data-function-managed-liquidity]', el);
  const stopPoolRanking = showPoolRanking ? mountPublicPoolRanking($('[data-function-pool-ranking]', el), { inline: true }) : null;

  function clearManaged() {
    state.stopManaged?.();
    state.stopManaged = null;
    if (managed) managed.hidden = true;
  }

  function paintChains() {
    for (const button of chainButtons) {
      const id = button.dataset.functionChainPill ? Number(button.dataset.functionChainPill) : null;
      const count = id === null ? state.counts?.total : state.counts?.counts[id];
      button.setAttribute('aria-pressed', String(state.chainId === id));
      button.setAttribute('aria-label', count == null ? scopeName(id) : `${scopeName(id)}, ${num(count)} deployments`);
      const number = $('strong', button);
      number.hidden = count == null;
      number.textContent = count == null ? '' : num(count);
    }
  }

  function invalidate(text = '') {
    state.sequence++;
    state.request?.abort();
    state.request = null;
    state.active = null;
    state.counts = null;
    paintChains();
    clearManaged();
    setBusy(submit, false);
    results.setAttribute('aria-busy', 'false');
    setHTML(results, '');
    status.textContent = text;
  }

  async function search(q, chainId, page = 1, focus = false) {
    let request;
    try { request = functionSearchParams(q, chainId, page); }
    catch (e) { invalidate(); setHTML(status, html`<p class="err-text" role="alert">${e.message}</p>`); return; }
    state.request?.abort();
    clearManaged();
    if (state.active?.q !== request.q) state.counts = null;
    const own = ++state.sequence;
    const controller = new AbortController();
    state.request = controller;
    state.active = request;
    input.value = request.q;
    state.chainId = request.chainId;
    paintChains();
    replaceRoute(functionSearchHref(request));
    setBusy(submit, true);
    results.setAttribute('aria-busy', 'true');
    setHTML(results, '');
    status.textContent = `Searching ${scopeName(request.chainId)}…`;
    try {
      const data = await api(functionSearchUrl(request), { signal: controller.signal });
      if (!live(state) || own !== state.sequence) return;
      if (data?.kind !== 'signatures' && data?.kind !== 'matches') throw new Error('The server returned no function search results.');
      if (data.kind === 'signatures') {
        renderSignatures(results, data);
        status.textContent = `${data.signatures?.length || 0} locally known signature${data.signatures?.length === 1 ? '' : 's'} listed. Choose an exact signature to find indexed deployments.`;
      } else {
        const key = String(data.selector).toLowerCase();
        const counts = functionChainCounts(data, request.chainId, state.globalCounts.get(key));
        state.globalCounts.delete(key);
        state.globalCounts.set(key, counts);
        if (state.globalCounts.size > 8) state.globalCounts.delete(state.globalCounts.keys().next().value);
        state.counts = counts;
        paintChains();
        renderMatches(results, data, request);
        if (managed) {
          managed.hidden = false;
          state.stopManaged = mountManagedLiquidity(managed, { selector: data.selector, chainId: request.chainId });
        }
        const info = functionSearchPage(data);
        status.textContent = info.total ? `${num(info.total)} indexed deployment${info.total === 1 ? '' : 's'} share ${data.selector}. Page ${num(info.page)} of ${num(info.pages)}.` : `No indexed deployments with selector ${data.selector} in ${scopeName(request.chainId)}.`;
      }
      if (focus) $('[data-function-result-title]', results)?.focus();
    } catch (e) {
      if (!live(state) || own !== state.sequence || controller.signal.aborted) return;
      setHTML(status, html`<p class="err-text" role="alert">${e?.message || String(e)}</p>`);
    } finally {
      if (live(state) && own === state.sequence) {
        state.request = null;
        setBusy(submit, false);
        results.setAttribute('aria-busy', 'false');
      }
    }
  }

  form.addEventListener('submit', (e) => { e.preventDefault(); void search(input.value, state.chainId); }, { signal: state.life.signal });
  $('[data-function-example]', form).addEventListener('click', (e) => void search(e.currentTarget.dataset.functionExample, state.chainId), { signal: state.life.signal });
  input.addEventListener('input', () => invalidate(input.value.trim() ? 'Query changed. Search to view the new results.' : ''), { signal: state.life.signal });
  for (const button of chainButtons) button.addEventListener('click', () => {
    const id = button.dataset.functionChainPill ? Number(button.dataset.functionChainPill) : null;
    if (id === state.chainId) return;
    state.chainId = id;
    paintChains();
    if (input.value.trim()) void search(input.value, id);
    else {
      invalidate(`Chain selected: ${scopeName(id)}.`);
      replaceRoute(functionSearchHref({ q: '', chainId: id, page: 1 }));
    }
  }, { signal: state.life.signal });
  results.addEventListener('click', (e) => {
    const button = e.target instanceof Element ? e.target.closest('button') : null;
    if (!button || !results.contains(button)) return;
    if (button.hasAttribute('data-function-signature')) void search(button.dataset.functionSignature, state.chainId, 1, true);
    if (button.hasAttribute('data-function-page') && state.active) void search(state.active.q, state.active.chainId, Number(button.dataset.functionPage), true);
    if (button.hasAttribute('data-function-copy')) void copyAndToast(button.dataset.functionCopy);
  }, { signal: state.life.signal });

  if (params.query.get('q')) void search(params.query.get('q'), initialChain, params.query.get('page') || 1);
  return () => { state.life.abort(); state.request?.abort(); clearManaged(); stopPoolRanking?.(); state.sequence++; };
}

function renderSignatures(host, data) {
  const signatures = Array.isArray(data.signatures) ? data.signatures : [];
  setHTML(host, html`<section class="card function-search-panel"><h2 data-function-result-title tabindex="-1">Known signatures for <span class="mono">${data.name}</span></h2>
    <p class="hint">Choose the overload to search. This list contains built-in and locally cached signatures; additional signatures may exist. The chain filter applies to deployment results.</p>
    ${signatures.length ? html`<ul class="function-signature-list">${signatures.map((s) => html`<li><div><span class="mono function-search-signature">${s.signature}</span><span class="mono faint small">${s.selector}</span></div><button type="button" class="ghost" data-function-signature="${s.signature}">Find deployments<span class="sr-only"> for ${s.signature}</span></button></li>`)}</ul>` : html`<p class="function-search-empty">No locally known signature has this name. Enter an exact ABI signature or 4-byte selector to search the analyzed index.</p>`}
    ${data.truncated ? html`<p class="notice">Only the first ${num(signatures.length)} known signatures are listed. Enter the full ABI signature to choose a specific overload.</p>` : ''}
  </section>`);
}

function coverageHtml(coverage) {
  if (!coverage || typeof coverage !== 'object') return '';
  const partial = coverage.complete === false;
  return html`<p class="function-search-coverage hint ${partial ? 'warn-text' : ''}">${partial ? 'Local index coverage is partial.' : 'Local analysis coverage is complete for the recorded scope.'} ${num(coverage.unanalyzed || 0)} unanalyzed · ${num(coverage.unchecked || 0)} unchecked · ${num(coverage.stale || 0)} stale records. The cached index is used as recorded.</p>`;
}

function renderMatches(host, data, scope) {
  const info = functionSearchPage(data);
  const rows = (Array.isArray(data.rows) ? data.rows : []).filter((row) => scope.chainId === null || row.chainId === scope.chainId);
  setHTML(host, html`<section class="card function-search-panel"><div class="function-search-result-heading"><h2 data-function-result-title tabindex="-1">${num(info.total)} indexed deployment${info.total === 1 ? '' : 's'}</h2><span class="badge" data-function-result-scope>${scopeName(scope.chainId)}</span></div>
    <dl class="function-search-meta"><dt>Selector</dt><dd class="mono">${data.selector}</dd>${data.signature ? html`<dt>ABI signature</dt><dd class="mono">${data.signature}</dd>` : ''}</dl>
    <p class="notice">These deployments share a selector in the recorded local analysis. Selectors can collide; code behavior requires review${data.signature ? '.' : '. No unique signature is known locally for this selector.'}</p>
    ${coverageHtml(data.coverage)}
    ${rows.length ? html`<div class="tablewrap"><table class="simple function-search-table"><thead><tr><th>Chain</th><th>Deployment</th><th>Interface location</th><th>Implementation</th></tr></thead><tbody>${rows.map((row) => html`<tr><td>${chainBadge(row.chainId)}</td><td>${row.name ? html`<strong class="function-search-name">${row.name}</strong>` : ''}<div class="function-search-address">${functionExplorerAddress(row.chainId, row.address)}<button type="button" class="link" data-function-copy="${row.address}" aria-label="${`Copy deployment address ${row.address}`}">Copy</button></div></td><td>${MATCH_LABELS[row.match] || row.match}</td><td>${row.implementation ? html`<div class="function-search-address">${functionExplorerAddress(row.chainId, row.implementation)}<button type="button" class="link" data-function-copy="${row.implementation}" aria-label="${`Copy implementation address ${row.implementation}`}">Copy</button></div>` : html`<span class="faint">—</span>`}</td></tr>`)}</tbody></table></div>` : html`<p class="function-search-empty">${info.total ? 'This page has no rows. Use the pagination controls to return to the indexed results.' : 'No deployments in the selected scope have this selector in the analyzed index. Other deployments may be absent from the local analysis.'}</p>`}
    ${info.total > info.pageSize || info.page > 1 ? html`<nav class="function-search-pagination" aria-label="Function search result pages"><span class="hint">${rows.length ? `${num(info.first)}–${num(info.last)} of ${num(info.total)}` : `Page ${num(info.page)} has no rows`}</span><div class="pager">${info.previous !== null ? html`<button type="button" class="ghost" data-function-page="${info.previous}">Previous</button>` : ''}<span class="pageof">Page ${num(info.page)} of ${num(info.pages)}</span>${info.next !== null ? html`<button type="button" class="ghost" data-function-page="${info.next}">Next</button>` : ''}</div></nav>` : ''}
  </section>`);
}
