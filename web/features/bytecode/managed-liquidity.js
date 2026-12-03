import { $, api, chainBadge, dateTime, html, num, setBusy, setHTML, SIGN_IN_URL, usd } from '../../lib.js';
import { functionExplorerAddress } from './function-search-logic.js';

const value = (amount) => Number.isFinite(amount) ? usd(amount) : 'Unavailable';
const amountForSort = (amount) => Number.isFinite(amount) ? amount : -Infinity;

function heldAmount(position) {
  const decimals = position.lpTokenMeta?.decimals;
  if (!Number.isInteger(decimals) || decimals <= 0) return position.heldRaw;
  const padded = position.heldRaw.padStart(decimals + 1, '0');
  const fraction = padded.slice(-decimals).replace(/0+$/, '');
  return padded.slice(0, -decimals) + (fraction ? `.${fraction}` : '');
}

export function mountManagedLiquidity(host, { selector, chainId }) {
  const life = new AbortController();
  const live = () => !life.signal.aborted && host.isConnected;
  let loaded = false;
  let rows = [];
  let sort = 'heldLpUsd';
  setHTML(host, html`<details class="card managed-lp" data-managed-lp>
    <summary>Managed TVL and LP holdings</summary>
    <p class="hint">Saved observations for deployments whose control the server operator has verified.</p>
    <div data-managed-lp-content aria-live="polite"></div>
  </details>`);
  const details = $('[data-managed-lp]', host);
  const content = $('[data-managed-lp-content]', host);

  function renderRows() {
    const ordered = [...rows].sort((a, b) => amountForSort(b[sort]) - amountForSort(a[sort])
      || a.chainId - b.chainId || a.address.localeCompare(b.address));
    setHTML($('[data-managed-lp-rows]', content), html`${ordered.map((row, i) => html`<tr>
      <td>${Number.isFinite(row[sort]) ? num(i + 1) : '—'}</td>
      <td>${chainBadge(row.chainId)}</td>
      <td>${functionExplorerAddress(row.chainId, row.address)}
        <div class="hint small">Block ${row.block} · ${dateTime(row.recordedAt)}</div>
        ${row.positions?.length ? html`<details class="managed-lp-positions"><summary>${num(row.positions.length)} recorded LP ${row.positions.length === 1 ? 'position' : 'positions'}</summary>
          <ul>${row.positions.map((position) => html`<li><strong>${heldAmount(position)} ${position.lpTokenMeta?.symbol ?? 'LP base units'}</strong> · ${value(position.knownUsd)}
            <div class="hint small">Backing pool ${functionExplorerAddress(row.chainId, position.backingPool)}</div></li>`)}</ul>
        </details>` : ''}
      </td>
      <td class="num">${value(row.matchedPoolUsd)}</td>
      <td class="num">${value(row.heldLpUsd)}</td>
    </tr>`)}`);
  }

  function showSignIn() {
    setHTML(content, html`<form class="managed-lp-sign-in" data-managed-lp-sign-in method="post" action="${SIGN_IN_URL}">
        <label class="field"><span class="lbl">LP viewer token</span><input type="password" name="token" autocomplete="current-password" maxlength="4096" required /></label>
        <button class="primary" type="submit">Sign in</button>
        <p data-managed-lp-login-status role="status" class="hint"></p>
      </form>
      <details class="managed-lp-token-help"><summary>Get a token</summary>
        <p class="hint">Ask the server operator for an LP viewer token. Operators can generate one with <code>openssl rand -hex 32</code> and set <code>BLAST_LP_VIEWER_TOKEN</code> in the protected service environment. The viewer token gives read-only access to saved observations.</p>
      </details>`);
  }

  async function load() {
    if (!live()) return;
    setHTML(content, html`<p class="hint" role="status">Loading recorded liquidity…</p>`);
    const query = new URLSearchParams({ selector });
    if (chainId !== null) query.set('chainId', String(chainId));
    try {
      const result = await api(`/api/incident/managed-liquidity?${query}`, { signal: life.signal });
      if (!live()) return;
      if (result?.selector !== selector.toLowerCase() || !Array.isArray(result.rows)) throw new Error('The saved liquidity response was incomplete.');
      if (result.scopeStatus === 'unconfigured') {
        setHTML(content, html`<p class="hint">Your sign-in works. The server operator needs to configure the verified deployment scope before this view can show rankings.</p>`);
        return;
      }
      rows = result.rows;
      if (!rows.length) {
        setHTML(content, html`<p class="hint">No completed observations match this selector and chain in the verified inventory.</p>`);
        return;
      }
      setHTML(content, html`<div class="managed-lp-toolbar"><label class="field"><span class="lbl">Rank by</span>
        <select data-managed-lp-sort><option value="heldLpUsd">Held LP value</option><option value="matchedPoolUsd">Pool TVL</option></select></label>
        <span class="hint">Recorded USD estimates at the assessment block</span></div>
        <div class="tablewrap" tabindex="0" role="region" aria-label="Managed contract liquidity">
          <table class="simple managed-lp-table"><thead><tr><th>Rank</th><th>Chain</th><th>Deployment</th><th class="num">Pool TVL</th><th class="num">Held LP value</th></tr></thead>
          <tbody data-managed-lp-rows></tbody></table>
        </div>`);
      $('[data-managed-lp-sort]', content).value = sort;
      renderRows();
    } catch (error) {
      if (!live()) return;
      if (error?.status === 401 || error?.status === 403) showSignIn();
      else setHTML(content, html`<p class="err-text" role="alert">${error?.message || String(error)}</p><button type="button" class="ghost" data-managed-lp-retry>Retry</button>`);
    }
  }

  details.addEventListener('toggle', () => {
    if (details.open && !loaded) {
      loaded = true;
      void load();
    }
  }, { signal: life.signal });
  content.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('[data-managed-lp-retry]')) void load();
  }, { signal: life.signal });
  content.addEventListener('change', (event) => {
    if (event.target instanceof HTMLSelectElement && event.target.hasAttribute('data-managed-lp-sort')) {
      sort = event.target.value;
      renderRows();
    }
  }, { signal: life.signal });
  content.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-managed-lp-sign-in')) return;
    event.preventDefault();
    const button = $('button', form);
    if (button.disabled) return;
    const field = $('input', form);
    const status = $('[data-managed-lp-login-status]', form);
    setBusy(button, true);
    field.readOnly = true;
    try {
      const request = api(SIGN_IN_URL, { method: 'POST', body: { token: field.value.trim() }, signal: life.signal });
      field.value = '';
      await request;
      await load();
    } catch (error) {
      if (live()) status.textContent = error?.message || String(error);
    } finally {
      if (live() && form.isConnected) {
        field.readOnly = false;
        setBusy(button, false);
        field.focus();
      }
    }
  }, { signal: life.signal });

  return () => life.abort();
}
