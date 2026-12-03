import { $, api, chainBadge, dateTime, html, isBusy, num, setBusy, setHTML, SIGN_IN_URL, usd } from '../../lib.js';
import { functionExplorerAddress } from './function-search-logic.js';

const smallUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 4 });

function value(amount, empty = 'Unavailable') {
  if (!Number.isFinite(amount)) return empty;
  return amount > 0 && amount < 1 ? smallUsd.format(amount) : usd(amount);
}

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
    <p class="hint">Infura liquidity for matching deployments in the operator’s verified inventory.</p>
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
        ${row.block ? html`<div class="hint small">Block ${row.block}${row.recordedAt ? ` · ${dateTime(row.recordedAt)}` : ''}</div>` : ''}
        ${row.exposureStatus === 'unavailable' ? html`<div class="hint small">Snapshot unavailable</div>` : ''}
        ${row.stale ? html`<div class="hint small">Stale snapshot</div>` : ''}
        ${row.partial ? html`<div class="hint small">Partial coverage</div>` : ''}
        ${row.positions?.length ? html`<details class="managed-lp-positions"><summary>${num(row.positions.length)} LP ${row.positions.length === 1 ? 'position' : 'positions'}</summary>
          <ul>${row.positions.map((position) => html`<li><strong>${heldAmount(position)} ${position.lpTokenMeta?.symbol ?? 'LP base units'}</strong> · ${value(position.knownUsd, 'Unpriced')}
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
      <p class="hint managed-lp-token-help"><a href="https://t.me/theblastedjackal" target="_blank" rel="noopener noreferrer">DM us on Telegram for a token</a></p>`);
  }

  async function load() {
    if (!live()) return;
    setHTML(content, html`<p class="hint" role="status">Loading liquidity from Infura…</p>`);
    const query = new URLSearchParams({ selector });
    if (chainId !== null) query.set('chainId', String(chainId));
    try {
      const result = await api(`/api/incident/managed-liquidity-live?${query}`, { signal: life.signal });
      if (!live()) return;
      if (result?.source !== 'Infura' || result.selector !== selector.toLowerCase()
        || !['ready', 'unconfigured'].includes(result.scopeStatus) || !Array.isArray(result.rows)) {
        throw new Error('The Infura liquidity response was incomplete.');
      }
      if (result.scopeStatus === 'unconfigured') {
        setHTML(content, html`<p class="hint">Signed in. Ask the server operator to configure a verified deployment scope.</p>`);
        return;
      }
      rows = result.rows;
      if (!rows.length) {
        setHTML(content, html`<p class="hint">No verified deployments match this selector and chain in the local index.</p>`);
        return;
      }
      setHTML(content, html`<div class="managed-lp-toolbar"><label class="field"><span class="lbl">Rank by</span>
        <select data-managed-lp-sort><option value="heldLpUsd">Held LP value</option><option value="matchedPoolUsd">Pool TVL</option></select></label>
        <span class="hint">USD estimates at the displayed block. Held LP checks cover sampled Uniswap V2 and Curve pools.</span></div>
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
    if (isBusy(button)) return;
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
