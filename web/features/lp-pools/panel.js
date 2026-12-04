// Public on-chain sample. Filters and ranking use only the bounded snapshot returned by this one public API.
import { $, addStylesheet, api, chainBadge, chainById, chainName, dateTime, explorerUrl, html, isAddr, num, relTime, setBusy, setHTML, usd } from '../../lib.js';

export const LP_POOL_CHAINS = [1, 42161, 10, 8453, 137];
const INLINE_POOL_LIMIT = 10;
const CHAIN_NAMES = { 1: 'Ethereum', 42161: 'Arbitrum One', 10: 'OP Mainnet', 8453: 'Base', 137: 'Polygon PoS' };
const knownLiquidity = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const nameOf = (id) => chainById(id) ? chainName(id) : CHAIN_NAMES[id] || `Chain ${id}`;

/** Complete symbols, matched literally and case-insensitively. A pair may be present in a multi-asset pool. */
export function poolQuerySymbols(query) {
  const text = String(query || '').trim();
  if (!text) return [];
  const symbols = text.split('/').map((part) => part.trim().toUpperCase());
  if (symbols.some((symbol) => !symbol)) throw new Error('Complete each token symbol in the pair, for example USDC/DAI.');
  return symbols;
}

export function poolMatchesSymbols(pool, symbols) {
  const counts = new Map();
  for (const token of Array.isArray(pool.tokens) ? pool.tokens : []) {
    if (typeof token?.symbol !== 'string') continue;
    const symbol = token.symbol.trim().toUpperCase();
    counts.set(symbol, (counts.get(symbol) || 0) + 1);
  }
  for (const symbol of symbols) {
    if (!counts.get(symbol)) return false;
    counts.set(symbol, counts.get(symbol) - 1);
  }
  return true;
}

export function rankPublicPools(pools, { chainId = null, query = '' } = {}) {
  const symbols = poolQuerySymbols(query);
  return (Array.isArray(pools) ? pools : []).filter((pool) => LP_POOL_CHAINS.includes(pool.chainId) &&
    (chainId === null || pool.chainId === Number(chainId)) && poolMatchesSymbols(pool, symbols)).sort((a, b) => {
    const x = knownLiquidity(a.liquidityUsd) ? a.liquidityUsd : null;
    const y = knownLiquidity(b.liquidityUsd) ? b.liquidityUsd : null;
    if (x === null && y !== null) return 1;
    if (x !== null && y === null) return -1;
    if (x !== null && y !== null && x !== y) return y - x;
    return a.chainId - b.chainId || String(a.id).localeCompare(String(b.id));
  });
}

export function publicPoolLiquidity(value) {
  if (!knownLiquidity(value)) return 'Unavailable';
  if (value > 0 && value < 1) return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 4 }).format(value);
  return usd(value);
}

export function mountPublicPoolRanking(el, { chainId = null, query: initialQuery = '', inline = false, onFilter } = {}) {
  addStylesheet(new URL('../lp-pools.css', import.meta.url));
  const requestedChain = Number(chainId);
  const state = { rowLimit: inline ? INLINE_POOL_LIMIT : Infinity, life: new AbortController(), request: null, sequence: 0, snapshot: null, loading: false, error: '',
    chainId: LP_POOL_CHAINS.includes(requestedChain) ? requestedChain : null, query: initialQuery, reserveChecks: new Map() };
  const live = () => !state.life.signal.aborted && el.isConnected;
  setHTML(el, html`<div class="lp-pools-page ${inline ? 'lp-pools-inline' : ''}">
    <header class="lp-pools-heading">${inline ? html`<h2 id="function-lp-ranking-title">Public LP ranking</h2><p class="hint">USD liquidity for the configured public pool sample across all five chains.</p>`
      : html`<h1 class="page-title">Public LP ranking</h1><p class="lede">On-chain pool liquidity across Ethereum, Arbitrum One, OP Mainnet, Base, and Polygon PoS, valued with Chainlink USD quotes.</p>`}</header>
    <form class="card lp-pools-filters" data-lp-pools-filters>
      <div class="lp-pools-filter-row"><label class="field"><span class="lbl">${inline ? 'Pool chain' : 'Chain'}</span><select data-lp-pools-chain><option value="">All five chains</option>${LP_POOL_CHAINS.map((id) => html`<option value="${id}" ${state.chainId === id ? html`selected` : ''}>${nameOf(id)}</option>`)}</select></label>
        <label class="field"><span class="lbl">Token symbol or pair</span><input type="text" data-lp-pools-query autocomplete="off" spellcheck="false" maxlength="200" placeholder="CRV or USDC/DAI" value="${state.query}" aria-describedby="lp-pools-filter-help" /></label>
        <button type="button" class="ghost" data-lp-pools-refresh>Refresh snapshot</button><button type="button" class="link" data-lp-pools-clear ${state.chainId === null && !state.query ? html`hidden` : ''}>Clear filters</button></div>
      <p class="hint" id="lp-pools-filter-help">Use complete token symbols. Pair order does not matter; multi-asset pools can match both symbols.</p>
      <p class="hint" data-lp-pools-scope>Up to 100 configured pools per chain, read through Infura. Filters apply to this bounded sample.</p>
      <div class="lp-pools-status" data-lp-pools-status role="status" aria-live="polite">Loading public pool liquidity…</div>
    </form>
    ${inline ? html`<details class="lp-pools-inline-coverage"><summary>Coverage by chain</summary>
      <section class="lp-pools-coverage" data-lp-pools-coverage aria-label="Snapshot coverage by chain"></section></details>`
      : html`<section class="lp-pools-coverage" data-lp-pools-coverage aria-label="Snapshot coverage by chain"></section>`}
    <section class="card lp-pools-results" data-lp-pools-results aria-busy="true"><p class="muted"><span class="spinner"></span>Loading the public snapshot…</p></section>
    <p class="lp-pools-source hint">Source: <span data-lp-pools-source>Infura</span> on-chain reads and Chainlink USD quotes at the snapshot block. Check reserves requests a fresh on-chain reading for that pool.</p>
  </div>`);

  const chain = $('[data-lp-pools-chain]', el);
  const query = $('[data-lp-pools-query]', el);
  const status = $('[data-lp-pools-status]', el);
  const results = $('[data-lp-pools-results]', el);
  const refresh = $('[data-lp-pools-refresh]', el);
  const clear = $('[data-lp-pools-clear]', el);

  function applyFilters() {
    if (inline) state.rowLimit = INLINE_POOL_LIMIT;
    onFilter?.({ chainId: state.chainId, query: state.query.trim() });
    draw();
  }

  function draw() {
    if (!live()) return;
    clear.hidden = state.chainId === null && !state.query;
    if (!state.snapshot) return;
    renderCoverage($('[data-lp-pools-coverage]', el), state.snapshot);
    let rows;
    try { rows = rankPublicPools(state.snapshot.pools, state); query.removeAttribute('aria-invalid'); }
    catch (e) {
      query.setAttribute('aria-invalid', 'true');
      setHTML(status, html`<p class="err-text" role="alert">${e.message}</p>`);
      setHTML(results, html`<p class="lp-pools-empty">Enter complete token symbols to filter this snapshot.</p>`);
      return;
    }
    const coverage = LP_POOL_CHAINS.map((id) => state.snapshot.coverage.find((c) => c.chainId === id));
    const unavailable = coverage.filter((c) => !validFetchTime(c?.fetchedAt)).length;
    const stale = coverage.filter((c) => c?.stale && validFetchTime(c.fetchedAt)).length;
    const partial = coverage.filter((c) => c?.partial).length;
    const notices = [unavailable ? `${num(unavailable)} chain${unavailable === 1 ? '' : 's'} unavailable` : '', stale ? `${num(stale)} stale` : '', partial ? `${num(partial)} partial` : ''].filter(Boolean);
    setHTML(status, html`${state.error ? html`<p class="err-text" role="alert">Refresh failed: ${state.error} Showing the previous snapshot.</p>` : ''}<span>${num(rows.length)} pool${rows.length === 1 ? '' : 's'} in the filtered sample${notices.length ? ` · Coverage: ${notices.join(', ')}` : ''}.</span>`);
    renderPoolRows(results, rows, state.snapshot, state.chainId, state.reserveChecks, inline, state.rowLimit);
  }

  async function load() {
    if (state.loading) return;
    state.request?.abort();
    const own = ++state.sequence;
    const controller = new AbortController();
    state.request = controller;
    state.loading = true;
    setBusy(refresh, true);
    results.setAttribute('aria-busy', 'true');
    status.textContent = state.snapshot ? 'Refreshing the public snapshot…' : 'Loading public pool liquidity…';
    try {
      const data = await api('/api/lp-pools/ranking', { signal: controller.signal });
      if (!live() || own !== state.sequence) return;
      if (!data || !Array.isArray(data.pools) || !Array.isArray(data.coverage)) throw new Error('The public pool service returned an invalid snapshot.');
      state.snapshot = data;
      const current = new Set(data.pools.map(poolKey));
      for (const [key, check] of state.reserveChecks) if (!current.has(key)) { check.controller?.abort(); state.reserveChecks.delete(key); }
      state.error = '';
      const limit = Number.isSafeInteger(data.limitPerChain) && data.limitPerChain > 0 ? data.limitPerChain : 100;
      $('[data-lp-pools-scope]', el).textContent = `Up to ${num(limit)} configured pools per chain, read through Infura. Filters apply to this bounded sample.`;
      draw();
    } catch (e) {
      if (!live() || own !== state.sequence || controller.signal.aborted) return;
      state.error = e?.message || String(e);
      if (state.snapshot) draw();
      else {
        // One message for one failure, in the results card (an h3 inline, under the panel's own h2).
        setHTML(status, '');
        setHTML(results, html`<div class="lp-pools-empty" role="alert">${inline ? html`<h3>The public liquidity snapshot could not be loaded</h3>` : html`<h2>The public liquidity snapshot could not be loaded</h2>`}<p>${state.error}</p><button type="button" class="ghost" data-lp-pools-retry>Retry snapshot</button></div>`);
      }
    } finally {
      if (live() && own === state.sequence) {
        state.loading = false;
        state.request = null;
        setBusy(refresh, false);
        results.setAttribute('aria-busy', 'false');
      }
    }
  }

  function paintReserve(key) {
    const button = [...el.querySelectorAll('[data-lp-pools-check-reserves]')].find((item) => item.dataset.lpPoolsCheckReserves === key);
    if (!button) return;
    const check = state.reserveChecks.get(key);
    setBusy(button, check?.loading === true);
    setHTML($('[data-lp-pool-reserves]', button.parentElement), reserveMarkup(check));
  }

  async function checkReserves(key) {
    const pool = state.snapshot?.pools.find((item) => poolKey(item) === key);
    if (!pool || state.reserveChecks.get(key)?.loading) return;
    const check = { loading: true, controller: new AbortController(), result: null, error: '' };
    state.reserveChecks.set(key, check);
    paintReserve(key);
    try {
      const q = new URLSearchParams({ chainId: String(pool.chainId), poolId: pool.id });
      const result = await api(`/api/lp-pools/reserves?${q}`, { signal: check.controller.signal });
      if (!live() || state.reserveChecks.get(key) !== check || check.controller.signal.aborted) return;
      if (!result || !['ready', 'unsupported', 'unavailable'].includes(result.status) || !Array.isArray(result.assets)) throw new Error('The reserve check returned an invalid response.');
      check.result = result;
    } catch (e) {
      if (!live() || state.reserveChecks.get(key) !== check || check.controller.signal.aborted) return;
      check.error = e?.message || String(e);
    } finally {
      if (live() && state.reserveChecks.get(key) === check) { check.loading = false; paintReserve(key); }
    }
  }

  $('[data-lp-pools-filters]', el).addEventListener('submit', (e) => { e.preventDefault(); state.query = query.value; state.chainId = chain.value ? Number(chain.value) : null; applyFilters(); }, { signal: state.life.signal });
  chain.addEventListener('change', () => { state.chainId = chain.value ? Number(chain.value) : null; applyFilters(); }, { signal: state.life.signal });
  query.addEventListener('input', () => { state.query = query.value; applyFilters(); }, { signal: state.life.signal });
  clear.addEventListener('click', () => { state.chainId = null; state.query = ''; chain.value = ''; query.value = ''; applyFilters(); query.focus(); }, { signal: state.life.signal });
  refresh.addEventListener('click', () => void load(), { signal: state.life.signal });
  results.addEventListener('click', (e) => {
    if (!(e.target instanceof Element)) return;
    if (e.target.closest('[data-lp-pools-retry]')) {
      // load() replaces the card's content (the pressed button with it): keep keyboard focus in the card
      void load().then(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        ($('[data-lp-pools-retry]', results) ?? $('.tablewrap[tabindex]', results) ?? refresh)?.focus({ preventScroll: true });
      });
    }
    if (e.target.closest('[data-lp-pools-more]')) {
      state.rowLimit += INLINE_POOL_LIMIT;
      draw();
      ($('[data-lp-pools-more]', results) ?? $('.tablewrap', results))?.focus({ preventScroll: true });
    }
    const button = e.target.closest('[data-lp-pools-check-reserves]');
    if (button && results.contains(button)) void checkReserves(button.dataset.lpPoolsCheckReserves);
  }, { signal: state.life.signal });
  void load();
  return () => { state.life.abort(); state.request?.abort(); for (const check of state.reserveChecks.values()) check.controller?.abort(); state.sequence++; };
}

const validFetchTime = (ms) => typeof ms === 'number' && Number.isFinite(ms) && ms > 0;
const validBlock = (block) => Number.isSafeInteger(block) && block >= 0;

function renderCoverage(host, snapshot) {
  setHTML(host, html`<ul>${LP_POOL_CHAINS.map((id) => {
    const c = snapshot.coverage.find((row) => row.chainId === id);
    const fetched = validFetchTime(c?.fetchedAt);
    const count = snapshot.pools.filter((pool) => pool.chainId === id).length;
    const label = !fetched ? 'Unavailable' : c.stale ? 'Stale' : c.partial ? 'Partial' : 'Fetched';
    return html`<li data-lp-pools-chain-coverage="${id}"><div>${chainBadge(id)} <strong>${nameOf(id)}</strong></div><div class="small"><span class="badge ${!fetched || c.stale || c.partial ? 'warn' : 'ok'}">${label}</span> ${num(count)} pool${count === 1 ? '' : 's'}</div>
      ${fetched ? html`<time class="faint small" datetime="${new Date(c.fetchedAt).toISOString()}" title="${dateTime(c.fetchedAt / 1000)}">Fetched ${relTime(c.fetchedAt / 1000)}</time>` : html`<span class="faint small">No snapshot timestamp</span>`}
      ${validBlock(c?.block) ? html`<span class="faint small" data-lp-pools-snapshot-block>Block ${num(c.block)}</span>` : ''}
      ${c?.partial ? html`<span class="faint small">Some discovered pools lack a ranked value in this snapshot.</span>` : ''}</li>`;
  })}</ul>`);
}

const poolKey = (pool) => `${pool.chainId}:${pool.id}`;

function renderPoolRows(host, rows, snapshot, chainId, checks, inline, limit) {
  if (!rows.length) {
    setHTML(host, html`<div class="lp-pools-empty"><h2>No pools in this selection</h2><p>${snapshot.pools.length ? 'No sampled pool matches these complete token symbols and chain. Clear the filters to see the available sample.' : 'No pool data is available in this snapshot. Refresh to try the public service again.'}</p></div>`);
    return;
  }
  setHTML(host, html`<div class="lp-pools-result-heading"><h2>${num(rows.length)} pool${rows.length === 1 ? '' : 's'}${chainId !== null ? ` on ${nameOf(chainId)}` : ''}</h2><span class="hint">Ranked by snapshot USD liquidity</span></div>
    <div class="tablewrap" ${inline ? html`tabindex="0" role="region" aria-label="Ranked public pools"` : ''}><table class="simple lp-pools-table"><thead><tr><th scope="col">Rank</th><th scope="col">Pool</th><th scope="col">Chain</th><th scope="col">DEX</th><th scope="col" class="num" aria-sort="descending">Liquidity <span class="faint">USD</span></th><th scope="col">On-chain amounts</th></tr></thead><tbody>${rows.slice(0, limit).map((pool, index) => {
      const c = snapshot.coverage.find((row) => row.chainId === pool.chainId);
      const symbols = (Array.isArray(pool.tokens) ? pool.tokens : []).map((token) => token?.symbol || '?').join(' / ');
      const url = isAddr(pool.id) ? explorerUrl(pool.chainId, pool.id) : null;
      const key = poolKey(pool);
      const check = checks.get(key);
      return html`<tr data-lp-pool-row="${key}"><td class="lp-pools-rank" data-lp-pool-rank>${knownLiquidity(pool.liquidityUsd) ? num(index + 1) : '—'}</td><td><strong class="lp-pools-pair">${symbols || 'Tokens unavailable'}</strong><div class="mono lp-pools-address">${url ? html`<a href="${url}" target="_blank" rel="noopener noreferrer">${pool.id}</a>` : pool.id}</div>${validBlock(pool.block) ? html`<div class="small faint" data-lp-pool-block>Block ${num(pool.block)}</div>` : ''}</td><td>${chainBadge(pool.chainId)}${c?.stale ? html`<div class="small warn-text">Stale snapshot</div>` : ''}</td><td class="lp-pools-dex">${pool.dex || 'Unavailable'}</td><td class="num lp-pools-value" data-lp-pool-value title="${knownLiquidity(pool.liquidityUsd) ? `${pool.liquidityUsd.toLocaleString('en-US', { maximumSignificantDigits: 14 })} USD` : 'USD valuation unavailable'}">${publicPoolLiquidity(pool.liquidityUsd)}</td><td class="lp-pools-reserve-cell"><button type="button" class="ghost ${check?.loading ? 'busy' : ''}" data-lp-pools-check-reserves="${key}" ${check?.loading ? html`aria-disabled="true"` : ''} aria-label="${`Check reserves for ${symbols || pool.id} on ${nameOf(pool.chainId)}`}">Check reserves</button><div class="lp-pools-reserves" data-lp-pool-reserves="${key}" role="status" aria-live="polite">${reserveMarkup(check)}</div></td></tr>`;
    })}</tbody></table></div>
    ${rows.length > limit ? html`<button class="ghost lp-pools-more" type="button" data-lp-pools-more>Show ${num(Math.min(INLINE_POOL_LIMIT, rows.length - limit))} more pools</button>` : ''}`);
}

function reserveMarkup(check) {
  if (!check) return '';
  if (check.loading) return html`<p class="hint small">Reading on-chain amounts…</p>`;
  if (check.error) return html`<p class="err-text small" role="alert">${check.error}</p>`;
  const result = check.result;
  if (!result) return '';
  const protocol = { v2: 'V2', v3: 'V3', v4: 'V4', curve: 'Curve' }[result.protocol] || 'Pool';
  return html`<div class="small"><strong>${protocol}</strong> · ${Number.isSafeInteger(result.block) && result.block >= 0 ? `Block ${num(result.block)}` : 'Block unavailable'}</div>
    ${result.assets.length ? html`<ul aria-label="On-chain token amounts">${result.assets.map((asset) => html`<li><span class="mono">${asset.amount}</span> ${asset.symbol}</li>`)}</ul>` : ''}
    ${typeof result.activeLiquidity === 'string' ? html`<dl><dt>Active liquidity <span class="faint">raw units</span></dt><dd class="mono">${result.activeLiquidity}</dd>${typeof result.sqrtPriceX96 === 'string' ? html`<dt>sqrtPriceX96 <span class="faint">raw Q64.96</span></dt><dd class="mono">${result.sqrtPriceX96}</dd>` : ''}</dl>` : ''}
    ${result.protocol === 'v4' && !result.assets.length && !result.message ? html`<p class="hint small">Per-pool reserves are unavailable from the V4 singleton. Active liquidity is shown in raw pool units.</p>` : ''}
    ${result.message ? html`<p class="hint small">${result.message}</p>` : result.status !== 'ready' ? html`<p class="hint small">${result.status === 'unsupported' ? 'Reserve reads are not supported for this pool.' : 'On-chain amounts could not be read.'}</p>` : !result.assets.length && typeof result.activeLiquidity !== 'string' ? html`<p class="hint small">No token amounts were returned.</p>` : ''}`;
}
