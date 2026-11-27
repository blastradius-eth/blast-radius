// Valuation feature (browser side): a "Value breakdown" section in the contract drawer, and a row badge on results
// whose value at risk leans on low-confidence prices, or on a Curve pool's own supply its balances do not back.
//
//   drawer section 'valuation:breakdown'  GET /api/valuation/<chain>/<address>?block=latest|N
//   row badge     'valuation:thin-price'  row.extras.valuation.lowConfidence (set by the 'valuation' enricher)
//
// Everything shown comes from chain data (symbols, pools) and is escaped through html``. Links go through explorerUrl().

import { addStylesheet, api, chainName, dateTime, explorerUrl, html, num, raw, registerDrawerSection, registerRowBadge, setHTML, short, store, usd } from '../lib.js';
import { responseCache } from './valuation/cache.js';

addStylesheet(new URL('./valuation.css', import.meta.url));

const SOURCES = {
  core: 'Core: native coin and the core token list',
  curve: 'Curve pool coins (balanceOf the pool)',
  univ2: 'Uniswap V2-style pair: what the pair really holds of each token',
  erc4626: 'ERC-4626 vault: totalAssets(), as far as something the vault cannot forge backs it',
  holdings: 'Other tokens held (found through Blockscout, balance read on-chain)',
};
const LEVEL_CLASS = { high: 'ok', medium: 'info', low: 'warn' };

/**
 * Responses per chain:address:block. A historical block never changes; 'latest' is kept for a minute only (the head
 * moves). Failures are not kept, and Retry always asks again.
 */
const cache = responseCache({ ttlMs: 60_000 });

function fetchBreakdown(c, block, { fresh = false } = {}) {
  return cache.get(
    `${c.chainId}:${c.address}:${block}`,
    () => api(`/api/valuation/${encodeURIComponent(c.chainId)}/${encodeURIComponent(c.address)}?block=${encodeURIComponent(block)}`),
    { volatile: String(block) === 'latest', fresh },
  );
}

/** The block the current search valued this contract's chain at, when the contract is one of its rows. */
function queryBlock(c) {
  const res = store.get('result');
  const b = Number(res?.blocks?.[String(c.chainId)]);
  if (!Number.isInteger(b) || b <= 0) return null;
  const inResult = (res?.results ?? []).some((r) => Number(r?.chainId) === Number(c.chainId) && String(r?.address).toLowerCase() === String(c.address).toLowerCase());
  return inResult ? b : null;
}

const amount = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v === 0) return '0';
  if (v >= 1e9) return v.toExponential(3);
  if (v >= 1) return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return v.toPrecision(3);
};
/** A unit price: small prices keep 4 significant digits. */
const unit = (n) => {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 && v < 0.01 ? `$${v.toPrecision(4)}` : usd(v);
};

function addrLink(chainId, address, label) {
  const href = explorerUrl(chainId, address);
  return href ? html`<a class="mono" href="${href}" target="_blank" rel="noopener noreferrer" title="${address}">${label ?? short(address)}</a>` : html`<span class="mono">${label ?? short(address)}</span>`;
}

function claimedNote(p) {
  return Number(p?.claimedUsd) > 0 ? html` · <span class="faint">it reports ${unit(p.claimedUsd)} a token, not used</span>` : '';
}

function provenance(chainId, p) {
  if (!p) return html`<span class="faint">no price found</span>`;
  switch (p.source) {
    case 'defillama':
      return html`DefiLlama <span class="mono faint">${p.id ?? ''}</span>`;
    case 'curve-lp':
      return html`Curve LP: pool ${addrLink(chainId, p.via)} holds ${usd(p.capUsd)} (${p.note ?? 'real balances ÷ LP supply'})${claimedNote(p)}`;
    case 'vault':
      return html`ERC-4626 share of ${addrLink(chainId, p.via)}, backed by ${usd(p.capUsd)} the vault holds${claimedNote(p)}`;
    case 'dex':
    case 'pool': {
      const fee = Number(p.fee) > 0 ? ` ${Number(p.fee) / 10_000}%` : '';
      const what = p.source === 'dex' ? `${p.dex ?? 'DEX'}${fee}` : `${p.dex ?? 'pool'} (implied by this pool)`;
      return html`${what} ${addrLink(chainId, p.pool)} vs ${p.quoteSymbol ?? '?'} · liquidity ${usd(p.liquidityUsd)}${Number(p.pools) > 1 ? ` · ${num(p.pools)} pools` : ''}`;
    }
    default:
      return html`<span class="faint">${String(p.source ?? 'unknown')}</span>`;
  }
}

function confidence(p) {
  if (!p) return html`<span class="faint">—</span>`;
  const level = ['high', 'medium', 'low'].includes(p.level) ? p.level : 'low';
  return html`<span class="badge ${LEVEL_CLASS[level]}" title="${`confidence ${Number(p.confidence).toFixed(2)}`}">${level}</span>`;
}

function assetRow(chainId, source, a) {
  // A vault position names the vault in `token`; its symbol is the underlying asset's, so link that.
  const token = String(a.position && a.underlying ? a.underlying : (a.token ?? ''));
  const sym = token && token !== 'native' ? addrLink(chainId, token, a.symbol || '?') : html`<span>${a.symbol || '?'}</span>`;
  const claimed = a.claimed && Number(a.claimed.amount) > Number(a.amount);
  return html`<tr>
    <td>${sym}${a.capped ? html` <span class="badge warn" title="Capped at the real money behind the price (pool liquidity, pool or vault holdings)">capped</span>` : ''}</td>
    <td class="num">${amount(a.amount)}${claimed ? html`<div class="faint" title="What the contract reports about itself; not counted">reports ${amount(a.claimed.amount)}</div>` : ''}</td>
    <td class="num">${usd(a.usd)}${claimed ? html`<div class="faint">not counted: ${usd(Math.max(0, Number(a.claimed.usd) - Number(a.usd)))}</div>` : ''}</td>
    <td class="src"><span title="${SOURCES[source] ?? source}">${source}</span></td>
    <td class="prov">${provenance(chainId, a.price)}${a.note ? html`<div class="faint">${a.note}</div>` : ''}</td>
    <td>${confidence(a.price)}</td>
  </tr>`;
}

function thinLine(t) {
  const thin = Number(t.thinUsd);
  const low = Number(t.lowConfidenceUsd);
  const unbacked = Number(t.unbackedUsd);
  if (unbacked >= 1)
    return html`<div><span class="badge warn">unbacked</span> <span class="faint">${usd(unbacked)} of the value at risk is own supply at an LP price the pool’s real balances (${usd(t.heldUsd)}) do not back</span></div>`;
  if (thin >= 1)
    return html`<div><span class="badge warn">thin price</span> <span class="faint">${usd(thin)} of the value at risk rests on low-confidence prices</span></div>`;
  if (low >= 1) return html`<div><span class="faint">${usd(low)} of held assets is priced with low confidence; the value at risk does not depend on it</span></div>`;
  return '';
}

/** Why the ranking does or does not count the contract's own supply (tokenSelf from the server). */
function ownTokenText(self) {
  if (self.counted && Number(self.listedUsd) > 0)
    return `Counted by the ranking at what really backs it: its supply at DefiLlama’s price would be ${usd(self.listedUsd)} (reported by the price, not counted).`;
  if (self.counted) return 'Counted by the ranking (the core’s valuation at this block).';
  switch (self.reason) {
    case 'predates-source':
      return `Not counted by the ranking: the core’s stored valuation at this block${Number(self.storedAt) > 0 ? ` (computed ${new Date(Number(self.storedAt) * 1000).toISOString().slice(0, 10)})` : ''} predates the DEX / LP / vault price source, and the core reuses it as it is.`;
    case 'not-priced-then':
      return 'Not counted by the ranking: when the core valued this contract at this block, the price source had no price for it in time.';
    case 'no-source':
      return 'Not counted by the ranking: this server prices a contract’s own supply through DefiLlama only.';
    default:
      return 'Not counted by the ranking.';
  }
}

/** What the core's gap (explain's coreGap) means, in words; '' when its value is complete. */
function coreGapText(gap) {
  if (gap === 'read') return 'the RPC did not answer some balance or supply reads at this block';
  if (gap === 'price') return 'no price source answered for its own supply this time, so it is left out';
  if (gap === 'cap') return 'the cap of its own supply is unknown, so it is counted only up to what it holds';
  return '';
}

/** The value could not be measured at all: the core's reads did not answer and nothing else was found. */
const valueUnknown = (e) => e?.coreGap === 'read' && !(Number(e?.totals?.totalUsd) >= 0.5);

function breakdown(e) {
  const rows = [...(e.core?.assets ?? []).map((a) => assetRow(e.chainId, 'core', a)), ...(e.adapters ?? []).flatMap((ad) => (ad.assets ?? []).map((a) => assetRow(e.chainId, ad.id, a)))];
  const t = e.totals ?? {};
  const self = e.tokenSelf;
  // An unanswered read is no $0: the totals of an incomplete value are only a lower bound.
  if (valueUnknown(e))
    return html`
      <p class="callout warn valuation-unknown"><b>Value unknown at this block:</b> the RPC did not answer the balance and supply reads (it dropped or rate-limited them). Nothing was measured, so this is not $0. Try again.</p>
      <button type="button" class="ghost valuation-retry" data-valuation-retry>Try again</button>
      ${(e.notes ?? []).map((n) => html`<p class="hint valuation-note">${n}</p>`)}`;
  const gap = coreGapText(e.coreGap);
  return html`
    ${gap ? html`<p class="callout warn valuation-unknown"><b>Value incomplete:</b> ${gap}. The figures below are a lower bound, not a measured value; try again.</p>` : ''}
    <div class="valuation-totals">
      <div><span class="faint">Held</span> <b>${usd(t.heldUsd)}</b></div>
      <div><span class="faint">Own token supply</span> <b>${usd(t.tokenUsd)}</b></div>
      <div><span class="faint">At risk, larger of the two</span> <b>${usd(t.totalUsd)}</b></div>
      ${thinLine(t)}
      ${Number(t.claimedUsd) >= 1 ? html`<div><span class="faint" title="Numbers a contract reports about itself (reserves, totalAssets) beyond what it really holds">Reported by the contracts, not counted: ${usd(t.claimedUsd)}</span></div>` : ''}
    </div>
    ${rows.length
      ? html`<table class="simple valuation-table">
          <thead>
            <tr><th scope="col">Asset</th><th scope="col" class="num">Amount</th><th scope="col" class="num">USD</th><th scope="col">Source</th><th scope="col">Price from</th><th scope="col">Confidence</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>`
      : gap
        ? html`<p class="muted">Nothing found in what was read at this block (the value is incomplete: see above).</p>`
        : html`<p class="muted">Nothing of value found at this block${(e.notes ?? []).length ? ' (the notes below say what was not looked at)' : ''}.</p>`}
    ${self
      ? html`<p class="hint valuation-note">
          Own token: <b>${usd(self.usd)}</b>${self.supply !== null && self.supply !== undefined ? ` (supply ${amount(self.supply)})` : ''}${self.price ? html`, priced from ${provenance(e.chainId, self.price)}` : ''}. ${ownTokenText(self)}
        </p>`
      : ''}
    ${(e.notes ?? []).map((n) => html`<p class="hint valuation-note">${n}</p>`)}`;
}

/** One short sentence for screen readers after a refresh the user asked for (block change, Retry). */
function announce(e) {
  const t = e.totals ?? {};
  if (valueUnknown(e)) return `Value at ${chainName(e.chainId)} block ${num(e.block)}: unknown, the RPC did not answer. Try again.`;
  if (e.coreGap) return `Value at ${chainName(e.chainId)} block ${num(e.block)}: incomplete, at least ${usd(t.totalUsd)}.`;
  return `Value at ${chainName(e.chainId)} block ${num(e.block)}: at risk ${usd(t.totalUsd)} (held ${usd(t.heldUsd)}, own supply ${usd(t.tokenUsd)}).`;
}

function errorBody(err) {
  return html`<p class="err">${err?.message ?? String(err)}</p><button type="button" class="ghost valuation-retry" data-valuation-retry>Retry</button>`;
}

function blockOptions(c, selected) {
  const qb = queryBlock(c);
  const opts = [{ value: 'latest', label: 'latest block' }];
  if (qb) opts.push({ value: String(qb), label: `search block ${num(qb)}` });
  return html`${opts.map((o) => html`<option value="${o.value}"${o.value === String(selected) ? raw(' selected') : ''}>${o.label}</option>`)}`;
}

function when(e) {
  return html`${chainName(e.chainId)} block ${num(e.block)} <span title="${dateTime(e.timestamp)}">(${new Date(Number(e.timestamp) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC)</span>`;
}

async function renderSection(c) {
  const block = queryBlock(c) ?? 'latest';
  let body;
  let stamp = '';
  try {
    const e = await fetchBreakdown(c, block);
    body = breakdown(e);
    stamp = when(e);
  } catch (err) {
    body = errorBody(err);
  }
  // No live region around the breakdown: it would be read out in full whenever the drawer opens or the table changes.
  // A refresh the user asks for (block change, Retry) is announced as one sentence through the status line instead.
  return html`<div class="valuation-bd" data-valuation-section>
    <div class="valuation-bar">
      <label class="mini">Value at <select data-valuation-block aria-label="Block to value this contract at">${blockOptions(c, block)}</select></label>
      <span class="faint" data-valuation-when>${stamp}</span>
    </div>
    <div class="valuation-body" data-valuation-body>${body}</div>
    <p class="sr-only" role="status" data-valuation-status></p>
  </div>`;
}

registerDrawerSection({
  id: 'valuation:breakdown',
  order: 15,
  title: 'Value breakdown',
  render: (c) => (c && c.chainId && c.address ? renderSection(c) : ''),
  after: (el, c) => {
    const select = el.querySelector('[data-valuation-block]');
    const body = el.querySelector('[data-valuation-body]');
    const stamp = el.querySelector('[data-valuation-when]');
    const section = el.querySelector('[data-valuation-section]') ?? body;
    const status = el.querySelector('[data-valuation-status]');
    if (!select || !body) return;
    let ticket = 0;
    const say = (text) => {
      if (status) status.textContent = text;
    };
    const load = async (fresh) => {
      const mine = ++ticket;
      section.setAttribute('aria-busy', 'true');
      say('');
      try {
        const e = await fetchBreakdown(c, select.value, { fresh });
        if (mine !== ticket || !body.isConnected) return;
        // Try again replaces the button pressed: keep keyboard focus in the section (the new button, else the block picker).
        const hadFocus = body.contains(document.activeElement);
        setHTML(body, breakdown(e));
        if (hadFocus && !body.contains(document.activeElement)) (body.querySelector('[data-valuation-retry]') ?? select).focus();
        if (stamp) setHTML(stamp, when(e));
        say(announce(e));
      } catch (err) {
        if (mine !== ticket || !body.isConnected) return;
        setHTML(body, errorBody(err));
        if (stamp) setHTML(stamp, '');
        say(`Value breakdown failed: ${err?.message ?? String(err)}`);
        body.querySelector('[data-valuation-retry]')?.focus();
      } finally {
        if (mine === ticket) section.removeAttribute('aria-busy');
      }
    };
    select.addEventListener('change', () => void load(false));
    // Retry (the error state, initial or later): ask the server again, past the response cache.
    body.addEventListener('click', (ev) => {
      if (ev.target instanceof Element && ev.target.closest('[data-valuation-retry]')) void load(true);
    });
  },
});

registerRowBadge({
  id: 'valuation:thin-price',
  order: 50,
  render: (row) => {
    const v = row?.extras?.valuation;
    if (!v || v.lowConfidence !== true) return '';
    const thin = Number(v.thinUsd ?? v.lowConfidenceUsd);
    if (Number(v.unbackedUsd) >= 1)
      return html`<span class="badge warn" title="${`${usd(Number(v.unbackedUsd))} of this value at risk is own supply at DefiLlama’s LP price, which the pool’s real balances do not back`}">unbacked</span>`;
    return html`<span class="badge warn" title="${`${usd(thin)} of this value at risk rests on low-confidence prices (thin DEX liquidity, or derived from on-chain state)`}">thin price</span>`;
  },
});
