// Public ABI interface discovery from the already-analyzed local index. The public pool panel loads its own market snapshot.
import { $, addStylesheet, api, chainBadge, chainName, copyAndToast, html, nameBreaks, num, registerView, replaceRoute, setBusy, setHTML, usd, views } from '../../lib.js';
import { FUNCTION_SEARCH_CHAINS, functionChainCounts, functionExplorerAddress, functionSearchHref, functionSearchPage, functionSearchParams, functionSearchUrl } from './function-search-logic.js';
import { mountPublicPoolRanking } from '../lp-pools/panel.js';
import { mountManagedLiquidity } from './managed-liquidity.js';

addStylesheet(new URL('../function-search.css', import.meta.url));
registerView({ id: 'functions', title: 'Function Search', nav: 'Functions', order: 11, group: 'search', icon: 'functions', render });

const MATCH_LABELS = { direct: 'Direct deployment', clone: 'Clone', proxy: 'Proxy' };
const scopeName = (id) => id === null ? 'All chains' : chainName(id);
const live = (state) => !state.life.signal.aborted && state.el.isConnected;
const smallUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 2 });
const money = (amount) => amount > 0 && amount < 1 ? smallUsd.format(amount) : usd(amount);

function render(el, params) {
  const requestedChain = Number(params.query.get('chainId'));
  const initialChain = FUNCTION_SEARCH_CHAINS.includes(requestedChain) ? requestedChain : null;
  const state = { el, life: new AbortController(), request: null, sequence: 0, active: null, globalCounts: new Map(),
    chainId: initialChain, rank: params.query.get('rank') === 'holdings' ? 'holdings' : 'address', counts: null, stopManaged: null };
  const showPoolRanking = views().some((view) => view.id === 'lp-pools');
  const showManaged = views().some((view) => view.id === 'incident');
  setHTML(el, html`<div class="function-search-page">
    <header class="function-search-heading"><h1 class="page-title">Function Search</h1><p class="lede">Find indexed deployments by function name, ABI signature, or 4-byte selector.</p></header>
    <form class="card function-search-form" data-function-search-form>
      <div class="function-search-fields"><label class="field"><span class="lbl">Function name, ABI signature, or 0x selector</span><input type="text" name="function-query" data-function-query required maxlength="300" autocomplete="off" spellcheck="false" value="${params.query.get('q') || ''}" placeholder="transfer or 0xa9059cbb" /></label>
        <button type="submit" class="primary" data-function-submit>Search functions</button></div>
      <div class="function-search-controls">
        <div class="function-search-chain-counts" role="group" aria-label="Filter indexed deployments by chain">
          ${[null, ...FUNCTION_SEARCH_CHAINS].map((id) => html`<button type="button" class="function-chain-pill" data-function-chain-pill="${id ?? ''}" aria-pressed="${String(initialChain === id)}" aria-label="${scopeName(id)}">${id === null ? 'All' : chainBadge(id)}<strong hidden></strong></button>`)}
        </div>
        <label class="field function-search-rank"><span class="lbl">Rank by</span><select name="function-rank" data-function-rank>
          <option value="address">Chain and address</option><option value="holdings">Live holdings (USD)</option></select></label>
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
  const rankSelect = $('[data-function-rank]', form);
  rankSelect.value = state.rank;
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

  /** keep: read nothing, show a page of the ranking already made (the pager; a new search reads). */
  async function search(q, chainId, page = 1, focus = false, keep = false) {
    let request;
    try { request = { ...functionSearchParams(q, chainId, page, state.rank), read: !keep }; }
    catch (e) { invalidate(); setHTML(status, html`<p class="err-text" role="alert">${e.message}</p>`); return; }
    // The same search is already on its way: keep it (a new request would queue a second live holdings read).
    const a = state.active;
    if (state.request && a && a.q === request.q && a.chainId === request.chainId && a.page === request.page && a.rank === request.rank && a.read === request.read) return;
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
    // Only a new search reads holdings, and only for a selector or a signature (a bare name lists its overloads); the
    // pager shows pages of the ranking it made.
    const reads = request.rank === 'holdings' && request.page === 1 && request.read && (/^0x[0-9a-f]{8}$/i.test(request.q) || request.q.includes('('));
    status.textContent = reads ? `Searching ${scopeName(request.chainId)} and reading what each match holds now… A first ranking of many deployments can take a few minutes.` : `Searching ${scopeName(request.chainId)}…`;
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
        const h = data.rank === 'holdings' && data.holdings ? data.holdings : null;
        const unread = h ? Math.min(count(h.unread), count(h.unavailable)) : 0;
        const why = unreadWhy(h?.stopped, unread);
        const held = h ? ` Ranked by live holdings: ${count(h.held) ? num(count(h.held)) : 'none'} hold${count(h.held) === 1 || !count(h.held) ? 's' : ''} a counted asset${count(h.unavailable) ? `, ${num(count(h.unavailable))} could not be read${unread ? ` (${num(unread)} not read this time${why.because}: ${why.advice})` : ''}` : ''}.` : '';
        status.textContent = info.total ? `${num(info.total)} indexed deployment${info.total === 1 ? ' shares' : 's share'} ${data.selector}.${held} Page ${num(info.page)} of ${num(info.pages)}.` : `No indexed deployments with selector ${data.selector} in ${scopeName(request.chainId)}.`;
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
      replaceRoute(functionSearchHref({ q: '', chainId: id, page: 1, rank: state.rank }));
    }
  }, { signal: state.life.signal });
  rankSelect.addEventListener('change', () => {
    state.rank = rankSelect.value === 'holdings' ? 'holdings' : 'address';
    if (input.value.trim()) void search(input.value, state.chainId);
    else replaceRoute(functionSearchHref({ q: '', chainId: state.chainId, page: 1, rank: state.rank }));
  }, { signal: state.life.signal });
  results.addEventListener('click', (e) => {
    const button = e.target instanceof Element ? e.target.closest('button') : null;
    if (!button || !results.contains(button)) return;
    if (button.hasAttribute('data-function-signature')) void search(button.dataset.functionSignature, state.chainId, 1, true);
    if (button.hasAttribute('data-function-page') && state.active) void search(state.active.q, state.active.chainId, Number(button.dataset.functionPage), true, true);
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

const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const symbols = (list) => (Array.isArray(list) ? list : []).filter((s) => typeof s === 'string');

/** Why a holdings ranking left deployments unread (holdings.stopped), and when a search can read them. */
const STOPS = {
  time: { why: 'the read reached its time limit', when: 'again' },
  infura: { why: 'Infura stopped answering', when: 'shortly' },
  budget: { why: 'this hour\'s live holdings budget ran out', when: 'later' },
  share: { why: 'you have used your share of this hour\'s live holdings budget', when: 'later' },
  resent: { why: 'Infura made the read send some requests again, which used what this search was allowed', when: 'again' },
  kept: { why: 'this page shows only figures read before', when: 'again' },
};
const SEARCH_AGAIN = { again: 'search again', shortly: 'search again shortly', later: 'search again later in the hour' };
/** For `n` deployments not read: why (' because …', or '' when the answer does not say) and what to do ('search again … to read them'). */
function unreadWhy(stopped, n) {
  const stop = typeof stopped === 'string' && Object.prototype.hasOwnProperty.call(STOPS, stopped) ? STOPS[stopped] : null;
  return { because: stop ? ` because ${stop.why}` : '', advice: `${SEARCH_AGAIN[stop?.when ?? 'again']} to read ${n === 1 ? 'it' : 'them'}` };
}

function heldCell(row, stopped) {
  if (!Number.isFinite(row.heldUsd)) {
    const { because, advice } = unreadWhy(stopped, 1);
    const title = row.heldStatus === 'unread' ? `Not read this time${because}: ${advice}.` : 'The read failed. Search again in 2 minutes to try it again.';
    return html`<span class="faint" title="${title}">${row.heldStatus === 'unread' ? 'Not read' : 'Unavailable'}</span>`;
  }
  const assets = (Array.isArray(row.heldAssets) ? row.heldAssets : []).filter((a) => a && typeof a.symbol === 'string' && Number.isFinite(a.usd));
  const unpriced = symbols(row.heldUnpriced);
  return html`${row.heldUsd > 0 ? html`<strong>${money(row.heldUsd)}</strong>` : html`<span class="faint">$0</span>`}<div class="hint small">${assets.length ? html`${assets.map((a) => `${a.symbol} ${money(a.usd)}`).join(' · ')}<br />` : ''}${unpriced.length ? html`Also ${unpriced.join(', ')} (no price now)<br />` : ''}${Number.isSafeInteger(row.heldAt) ? `Block ${num(row.heldAt)}` : ''}</div>`;
}

function holdingsNotice(data, info) {
  const h = data.holdings || {};
  const chains = (Array.isArray(h.chains) ? h.chains : []).filter((c) => c && Number.isSafeInteger(c.chainId));
  const unavailable = Math.min(count(h.unavailable), info.total);
  const unread = Math.min(count(h.unread), unavailable);
  const held = count(h.held);
  const none = count(h.none);
  const read = chains.filter((c) => symbols(c.assets).length).map((c) => `${chainName(c.chainId)}: ${symbols(c.assets).join(', ')}`);
  const unpriced = chains.filter((c) => symbols(c.unpriced).length).map((c) => `${symbols(c.unpriced).join(', ')} on ${chainName(c.chainId)}`);
  const failed = unavailable - unread;
  const figures = info.total - unavailable;
  const parts = [
    held ? `${num(held)} of ${num(info.total)} ${held === 1 ? 'holds a counted asset and comes first' : 'hold a counted asset and come first, largest first'}`
      : figures === 1 ? `The ${unavailable ? 'one deployment read' : 'deployment'} holds no counted asset`
      : figures ? `None of the ${num(figures)}${unavailable ? ' read' : ''} holds a counted asset` : '',
    held && none ? `${num(none)} ${none === 1 ? 'holds' : 'hold'} none` : '',
  ].filter(Boolean);
  const missing = [failed ? `${num(failed)} could not be read (search again in 2 minutes to try ${failed === 1 ? 'it' : 'them'} again)` : '',
    unread ? (({ because, advice }) => `${num(unread)} ${unread === 1 ? 'was' : 'were'} not read this time${because} (${advice})`)(unreadWhy(h.stopped, unread)) : ''].filter(Boolean);
  if (missing.length) parts.push(`${missing.join(' and ')}: ${unavailable === 1 ? 'it comes' : 'these come'} last`);
  return html`<p class="hint function-search-ranking">Ranked by what each deployment holds now in its chain's native coin and main assets${read.length ? ` (${read.join('; ')})` : ''}, read through Infura at a recent block and priced in USD at current prices. Other tokens, LP and vault positions and a token's own supply are not counted, so a deployment can hold more than shown.${parts.length ? ` ${parts.join('; ')}.` : ''} Figures are kept for 30 minutes, or 2 minutes when an asset had no price.${unpriced.length ? ` No current USD price for ${unpriced.join('; ')}: not counted.` : ''}</p>`;
}

function renderMatches(host, data, scope) {
  const info = functionSearchPage(data);
  const ranked = data.rank === 'holdings';
  const rows = (Array.isArray(data.rows) ? data.rows : []).filter((row) => scope.chainId === null || row.chainId === scope.chainId);
  setHTML(host, html`<section class="card function-search-panel"><div class="function-search-result-heading"><h2 data-function-result-title tabindex="-1">${num(info.total)} indexed deployment${info.total === 1 ? '' : 's'}</h2><span class="badge" data-function-result-scope>${scopeName(scope.chainId)}</span></div>
    <dl class="function-search-meta"><dt>Selector</dt><dd class="mono">${data.selector}</dd>${data.signature ? html`<dt>ABI signature</dt><dd class="mono">${data.signature}</dd>` : ''}</dl>
    <p class="notice">These deployments share a selector in the recorded local analysis. Selectors can collide; code behavior requires review${data.signature ? '.' : '. No unique signature is known locally for this selector.'}</p>
    ${ranked ? holdingsNotice(data, info) : ''}
    ${coverageHtml(data.coverage)}
    ${rows.length ? html`<div class="tablewrap"><table class="simple function-search-table ${ranked ? 'function-search-table-ranked' : ''}"><thead><tr>${ranked ? html`<th class="num">Rank</th>` : ''}<th>Chain</th><th>Deployment</th>${ranked ? html`<th class="num">Held now</th>` : ''}<th>Interface location</th><th>Implementation</th></tr></thead><tbody>${rows.map((row, i) => html`<tr>${ranked ? html`<td class="num">${row.heldUsd > 0 ? num(info.first + i) : '—'}</td>` : ''}<td>${chainBadge(row.chainId)}</td><td>${row.name ? html`<strong class="function-search-name">${nameBreaks(row.name)}</strong>` : ''}<div class="function-search-address">${functionExplorerAddress(row.chainId, row.address)}<button type="button" class="link" data-function-copy="${row.address}" aria-label="${`Copy deployment address ${row.address}`}">Copy</button></div></td>${ranked ? html`<td class="num">${heldCell(row, data.holdings?.stopped)}</td>` : ''}<td>${MATCH_LABELS[row.match] || row.match}</td><td>${row.implementation ? html`<div class="function-search-address">${functionExplorerAddress(row.chainId, row.implementation)}<button type="button" class="link" data-function-copy="${row.implementation}" aria-label="${`Copy implementation address ${row.implementation}`}">Copy</button></div>` : html`<span class="faint">—</span>`}</td></tr>`)}</tbody></table></div>` : html`<p class="function-search-empty">${info.total ? 'This page has no rows. Use the pagination controls to return to the indexed results.' : 'No deployments in the selected scope have this selector in the analyzed index. Other deployments may be absent from the local analysis.'}</p>`}
    ${info.total > info.pageSize || info.page > 1 ? html`<nav class="function-search-pagination" aria-label="Function search result pages"><span class="hint">${rows.length ? `${num(info.first)}–${num(info.last)} of ${num(info.total)}` : `Page ${num(info.page)} has no rows`}</span><div class="pager">${info.previous !== null ? html`<button type="button" class="ghost" data-function-page="${info.previous}">Previous</button>` : ''}<span class="pageof">Page ${num(info.page)} of ${num(info.pages)}</span>${info.next !== null ? html`<button type="button" class="ghost" data-function-page="${info.next}">Next</button>` : ''}</div></nav>` : ''}
  </section>`);
}
