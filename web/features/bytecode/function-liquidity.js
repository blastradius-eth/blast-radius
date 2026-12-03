// Optional private view of completed review snapshots. This module never starts reviews or reads chain state.
import { $, api, chainBadge, chainName, copyAndToast, dateTime, html, isBusy, num, setBusy, setHTML, short, SIGN_IN_URL, usd } from '../../lib.js';
import { lpOwnership, lpPositionBacking, lpTokenBalance, poolPair, recordedAmount, recordedHeldLp, recordedSymbol, sortRecordedRows } from './function-liquidity-logic.js';
import { functionExplorerAddress } from './function-search-logic.js';

let uid = 0;
const measured = (n) => n !== null && n !== undefined && Number.isFinite(Number(n));

export function mountRecordedLiquidity(host, { selector, chainId = null, signal } = {}) {
  const id = `recorded-function-liquidity-${++uid}`;
  const life = new AbortController();
  const state = { open: false, stopped: false, sequence: 0, request: null, rows: [], canOpenReview: true };
  const live = () => !state.stopped && !life.signal.aborted && host.isConnected;
  setHTML(host, html`<div class="function-liquidity-heading"><div><div class="function-liquidity-title"><h3>LP holdings</h3><span class="badge">Private</span></div><p class="hint">Held LP tokens and their recorded share of pool backing for approved deployments in ${chainId === null ? 'the selected all-chain scope' : chainName(chainId)}.</p></div>
    <button type="button" class="ghost" data-function-liquidity-toggle aria-expanded="false" aria-controls="${id}">Show LP holdings</button></div>
    <div id="${id}" data-function-liquidity-body hidden role="region" aria-label="Private LP holdings"></div>`);
  const toggle = $('[data-function-liquidity-toggle]', host);
  const body = $('[data-function-liquidity-body]', host);

  function open() {
    state.open = true;
    body.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    toggle.textContent = 'Hide LP holdings';
  }

  function close() {
    state.open = false;
    state.sequence++;
    state.request?.abort();
    state.request = null;
    state.rows = [];
    body.hidden = true;
    setHTML(body, '');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = 'Show LP holdings';
  }

  async function load({ interactive = false } = {}) {
    state.request?.abort();
    const own = ++state.sequence;
    const controller = new AbortController();
    state.request = controller;
    if (interactive) open();
    setHTML(body, html`<p class="hint" role="status">Loading recorded LP holdings…</p>`);
    try {
      const q = new URLSearchParams({ selector });
      if (chainId !== null) q.set('chainId', String(chainId));
      const data = await api(`/api/incident/function-liquidity?${q}`, { signal: controller.signal });
      if (!live() || own !== state.sequence) return;
      if (!data || !Array.isArray(data.rows) || String(data.selector).toLowerCase() !== String(selector).toLowerCase()) throw new Error('The server returned no recorded exposure for this selector.');
      state.rows = data.rows;
      state.canOpenReview = data.canOpenReview !== false;
      open();
      setHTML(body, html`<p class="hint">${num(state.rows.length)} deployments with saved observations from the last ${num(data.reviewLimit || 25)} completed reviews. Ranked by recorded USD backing, highest first. ${!state.canOpenReview ? html`<span>Read-only LP viewer access. <a href="/logout" data-function-lp-sign-out>Sign out</a></span>` : ''}</p>
        <div data-function-liquidity-rows></div>`);
      renderRows();
    } catch (e) {
      if (!interactive || !live() || own !== state.sequence || controller.signal.aborted) return;
      const unavailable = e?.status === 404;
      const privateAccess = e?.status === 401 || e?.status === 403;
      setHTML(body, privateAccess
        ? html`<form method="post" action="${SIGN_IN_URL}" data-function-lp-login>
            <label class="field"><span class="lbl">LP viewer token</span><input type="password" name="token" data-function-lp-token autocomplete="current-password" maxlength="4096" required /></label>
            <p class="hint" data-function-lp-access-help>Use your read-only viewer token to open LP holdings for this search.</p>
            <div class="row-actions"><button type="submit" class="primary" data-function-lp-login-submit>Sign in and load LP holdings</button><a href="${SIGN_IN_URL}" data-function-lp-sign-in>Full sign-in page</a></div>
            <div role="status" aria-live="polite" data-function-lp-login-status></div>
          </form>`
        : html`<p class="hint" role="status">${unavailable ? 'Recorded LP holdings are not enabled on this instance.' : e?.message || String(e)}</p><button type="button" class="link" data-function-liquidity-retry>Retry LP holdings</button>`);
    } finally { if (own === state.sequence) state.request = null; }
  }

  async function signIn(form) {
    const button = $('[data-function-lp-login-submit]', form);
    if (!live() || !state.open || isBusy(button)) return;
    const input = $('[data-function-lp-token]', form);
    const status = $('[data-function-lp-login-status]', form);
    state.request?.abort();
    const own = ++state.sequence;
    const controller = new AbortController();
    state.request = controller;
    setBusy(button, true);
    input.readOnly = true;
    status.textContent = 'Signing in…';
    try {
      let login;
      {
        const token = input.value.trim();
        input.value = '';
        if (!token) throw new Error('Enter the LP viewer token.');
        login = api(SIGN_IN_URL, { method: 'POST', body: { token }, signal: controller.signal });
      }
      const result = await login;
      if (!live() || !state.open || own !== state.sequence || controller.signal.aborted) return;
      if (result?.ok !== true) throw new Error('Sign-in could not be confirmed. Use the full sign-in page.');
      await load({ interactive: true });
    } catch (e) {
      if (!live() || !state.open || own !== state.sequence || controller.signal.aborted) return;
      setHTML(status, html`<p class="err-text" role="alert">${e?.message || 'Sign-in failed. Try the token again.'}</p>`);
      input.focus();
    } finally {
      if (live() && own === state.sequence) {
        state.request = null;
        input.readOnly = false;
        setBusy(button, false);
      }
    }
  }

  function renderRows() {
    if (!live() || !state.open) return;
    const rows = sortRecordedRows(state.rows);
    const target = $('[data-function-liquidity-rows]', body);
    if (!rows.length) {
      setHTML(target, html`<p class="function-search-empty">No saved LP observations match this search. An administrator can record holdings by running an Incident Review for approved deployments.</p>`);
      return;
    }
    setHTML(target, html`<div class="tablewrap"><table class="simple function-liquidity-table"><thead><tr><th scope="col">Rank</th><th scope="col">Approved deployment</th><th scope="col" aria-sort="descending">Held LP value <span class="faint small">USD</span></th><th scope="col">LP holdings and pool share</th><th scope="col">${state.canOpenReview ? 'Snapshot and review' : 'Snapshot'}</th></tr></thead><tbody>${rows.map((row, index) => {
      const holding = recordedHeldLp(row);
      return html`<tr data-function-liquidity-row="${row.chainId}:${row.address}"><td data-function-lp-rank>${holding.value === null ? '—' : num(index + 1)}</td><td>${chainBadge(row.chainId)}<div class="function-search-address">${functionExplorerAddress(row.chainId, row.address)}<button type="button" class="link" data-function-liquidity-copy="${row.address}" aria-label="${`Copy recorded deployment ${row.address}`}">Copy</button></div></td>
      ${heldValueCell(holding)}${holdingsCell(row.chainId, holding.category)}
      <td><div>Block ${num(row.block)}</div><div class="function-liquidity-recorded small faint">Recorded ${row.recordedAt ? dateTime(row.recordedAt) : 'time unavailable'}</div>${state.canOpenReview ? html`${/^ir_[0-9a-f]{24}$/.test(String(row.reviewId)) ? html`<a href="#/incident/${encodeURIComponent(row.reviewId)}">Open saved review</a>` : html`<span class="faint">Review link unavailable</span>`}<details class="small"><summary>Block hash</summary><span class="mono function-liquidity-hash">${row.blockHash || 'not recorded'}</span></details>` : ''}</td></tr>`;
    })}</tbody></table></div>`);
  }

  host.addEventListener('click', (e) => {
    const button = e.target instanceof Element ? e.target.closest('button') : null;
    if (!button || !host.contains(button)) return;
    if (button.hasAttribute('data-function-liquidity-toggle')) {
      if (state.open) close();
      else void load({ interactive: true });
    }
    if (button.hasAttribute('data-function-liquidity-retry') && state.open) void load({ interactive: true });
    if (button.hasAttribute('data-function-liquidity-copy')) void copyAndToast(button.dataset.functionLiquidityCopy);
  }, { signal: life.signal });
  body.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-function-lp-login')) return;
    e.preventDefault();
    void signIn(form);
  }, { signal: life.signal });

  function stop() {
    if (state.stopped) return;
    state.stopped = true;
    state.sequence++;
    state.request?.abort();
    life.abort();
    signal?.removeEventListener('abort', stop);
  }
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
  if (!state.stopped) void load();
  return { stop };
}

function heldValueCell(result) {
  const c = result.category;
  const positions = Array.isArray(c?.positions) ? c.positions : [];
  const notes = [...new Set([...(c?.unknowns || []), ...(c?.evidence?.notes || [])])];
  const overlap = new Set(positions.map((position) => position.backingPool.toLowerCase())).size < positions.length;
  return html`<td data-function-liquidity-category="heldLp"><strong class="function-liquidity-value ${result.tone}" data-function-lp-held-value>${result.headline}</strong>${result.detail ? html`<p class="hint small">${result.detail}</p>` : ''}
    ${overlap ? html`<p class="hint small warn-text">Includes the largest claim per backing pool.</p>` : ''}
    ${notes.length ? html`<details data-function-liquidity-notes><summary>Recorded coverage notes</summary><ul>${notes.map((note) => html`<li>${note}</li>`)}</ul></details>` : ''}
  </td>`;
}

function holdingsCell(chainId, category) {
  const positions = category?.positions || [];
  return html`<td data-function-lp-holdings>${positions.length ? positions.map((position) => {
    const backing = lpPositionBacking(position);
    const decimals = position.lpTokenMeta?.decimals;
    const metadata = Number.isInteger(decimals) && decimals >= 0 && decimals <= 255;
    return html`<section class="function-liquidity-position" data-function-lp-position="${position.token}"><div class="function-liquidity-position-title"><strong>${poolPair(position)}</strong><span class="badge">${position.kind || 'Recorded'} LP</span></div>
      <div class="small">${position.lpTokenMeta?.symbol || 'LP token'} · ${functionExplorerAddress(chainId, position.token, short(position.token))}</div>
      <dl class="function-liquidity-position-meta"><dt>LP balance</dt><dd class="mono" data-function-lp-balance>${lpTokenBalance(position)}</dd><dt>Pool ownership</dt><dd data-function-lp-share>${lpOwnership(position)}</dd><dt>Pro-rata backing</dt><dd data-function-lp-position-value><strong>${backing.headline}</strong><span class="faint small function-liquidity-asset-source">${backing.detail}</span></dd></dl>
      ${!metadata ? html`<p class="hint small">Balances use base units when LP token decimals are missing.</p>` : ''}
      <details data-function-liquidity-pools><summary>Pool and underlying assets</summary><div class="small">LP token ${functionExplorerAddress(chainId, position.token)}</div><div class="small">Backing pool ${functionExplorerAddress(chainId, position.backingPool)}</div>${assetDetails(chainId, position.assets)}
        ${(position.provenance || []).length ? html`<p class="hint small">${position.provenance.join(' · ')}</p>` : ''}${(position.unknowns || []).length ? html`<ul>${position.unknowns.map((note) => html`<li>${note}</li>`)}</ul>` : ''}
      </details></section>`;
  }) : html`<p class="hint">${category ? 'No supported LP positions in the checked candidates.' : 'No saved position details.'}</p>`}</td>`;
}

function assetDetails(chainId, assets = []) {
  return html`<ul>${assets.map((a) => html`<li>${recordedAmount(a)} ${functionExplorerAddress(chainId, a.token, recordedSymbol(a))} · ${measured(a.usd) ? `${Number(a.usd) > 0 && Number(a.usd) < 1 ? '<$1' : usd(a.usd)}` : 'USD value unavailable'}
    ${a.price ? html`<span class="function-liquidity-asset-source faint">${a.price.source === 'pool' ? 'Pool-derived estimate' : a.price.source}${Number.isFinite(a.price.confidence) ? ` · confidence score ${a.price.confidence}` : ''}${measured(a.price.capUsd) ? ` · backing cap ${usd(a.price.capUsd)}` : ''}${a.capped ? ' · value capped' : ''}</span>` : ''}
    ${(a.provenance || []).length ? html`<span class="function-liquidity-asset-source faint">${a.provenance.join(' · ')}</span>` : ''}</li>`)}</ul>`;
}
