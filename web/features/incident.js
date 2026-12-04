// Private incident review and a standalone reader for locally reconstructed runtime code.
// Match candidates are supplied only by the server's approved inventory, never by this browser.
import {
  $, $$, addStylesheet, api, chainBadge, chainName, dateTime, html,
  isAddr, isBusy, num, registerView, replaceRoute, setBusy, setHTML, short, usd,
} from '../lib.js';
import { codeUrl, mountCodeViewer, reviewedFunctions, snapshotHtml } from './incident/viewer.js';
import { assetHighlights, assetPriceText, categorySummary, tokenAmount } from './incident/exposure-summary.js';
import { mountInventoryEditor } from './incident/inventory-editor.js';
import { inventoryCandidates, inventoryCounts } from './incident/inventory.js';

addStylesheet(new URL('./incident.css', import.meta.url));

const CHAIN_IDS = [1, 42161, 10, 8453, 137];
const REVIEW_STATES = [
  ['needs-review', 'Needs review'], ['applicable', 'Applicable'],
  ['not-applicable', 'Not applicable'], ['unknown', 'Unknown'],
];
const CATEGORY_LABELS = {
  matchedPool: ['Matched pool reserves', 'Assets backing the matched deployment when it is itself a supported liquidity pool.'],
  heldLp: ['LP positions held', 'Look-through backing of supported LP tokens held by this deployment.'],
  associatedPools: ['Associated market pools', 'Market liquidity with the matched address as a pool asset. Association does not establish applicability of the reviewed issue.'],
};
const busyReview = (r) => r && ['queued', 'running'].includes(r.status);
const message = (e) => e?.message || String(e);
const live = (s) => !s.ac.signal.aborted && s.el.isConnected;
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);

registerView({ id: 'code', title: 'Code', nav: 'Code', order: 12, group: 'search', icon: 'code', render: renderCode });
registerView({ id: 'incident', title: 'Incident Review', nav: 'Incident Review', order: 25, group: 'investigate', icon: 'shield', render: renderIncident });

function chainOptions(selected = 1) {
  return CHAIN_IDS.map((id) => html`<option value="${id}" ${id === Number(selected) ? html`selected` : ''}>${chainName(id)}</option>`);
}

function errorAt(el, e) {
  setHTML(el, html`<p class="err-text" role="alert">${message(e)}</p>`);
}

function stateFor(el) {
  const state = { el, ac: new AbortController(), viewers: new Set(), timer: null, generation: 0, review: null, drafts: new Map() };
  state.stop = () => {
    state.ac.abort();
    state.generation++;
    clearTimeout(state.timer);
    for (const viewer of state.viewers) viewer.stop();
    state.viewers.clear();
  };
  return state;
}

function addressFields({ prefix, chainId = 1, address = '', block = '', historical = false }) {
  return html`<div class="incident-form-grid">
    <label class="field"><span class="lbl">Chain</span><select name="chainId" id="${prefix}-chain">${chainOptions(chainId)}</select></label>
    <label class="field"><span class="lbl">${historical ? 'Historical incident contract' : 'Contract address'}</span>
      <input name="address" id="${prefix}-address" class="mono" type="text" autocomplete="off" spellcheck="false" required pattern="0x[0-9a-fA-F]{40}" maxlength="42" value="${address}" placeholder="0x…" />
    </label>
    <label class="field incident-block-field"><span class="lbl">${historical ? 'Historical block' : 'Block'} ${historical ? '' : html`<small>optional</small>`}</span>
      <input name="block" id="${prefix}-block" type="text" inputmode="numeric" pattern="[0-9]+" maxlength="20" ${historical ? html`required` : ''} value="${block}" placeholder="${historical ? 'Decimal block number' : 'Latest'}" />
    </label>
  </div>`;
}

function readCodeForm(form, historical = false) {
  const fields = new FormData(form);
  const chainId = Number(fields.get('chainId'));
  const address = String(fields.get('address') || '').trim().toLowerCase();
  const block = String(fields.get('block') || '').trim();
  if (!CHAIN_IDS.includes(chainId)) throw new Error('Choose a supported chain.');
  if (!isAddr(address)) throw new Error('Enter a complete 0x contract address.');
  if ((historical && !block) || (block && !/^\d+$/.test(block))) throw new Error('Enter a decimal historical block number.');
  if (block && (!Number.isSafeInteger(Number(block)) || Number(block) < 0)) throw new Error('The block number is outside the supported range.');
  return { chainId, address, block, target: historical ? 'implementation' : String(fields.get('target') || 'implementation') };
}

function renderCode(el, params) {
  const s = stateFor(el);
  s.codeGuards = { blockHash: params.query.get('blockHash') || undefined, codeHash: params.query.get('codeHash') || undefined };
  setHTML(el, html`<div class="incident-page">
    <header class="incident-header"><div class="incident-intro"><h1 class="page-title">Code</h1>
      <p class="lede">Read deployment or implementation runtime as reconstructed pseudo-Solidity, local disassembly, or raw bytecode at a pinned block.</p></div><span class="badge">Local analysis</span></header>
    <form class="card" data-code-form>
      ${addressFields({ prefix: 'standalone-code', chainId: params.query.get('chainId') || 1, address: params.query.get('address') || '', block: params.query.get('block') || '' })}
      <fieldset class="incident-target"><legend>Runtime to read</legend>
        <label class="check"><input type="radio" name="target" value="implementation" ${params.query.get('target') !== 'deployment' ? html`checked` : ''} /> Implementation / direct logic</label>
        <label class="check"><input type="radio" name="target" value="deployment" ${params.query.get('target') === 'deployment' ? html`checked` : ''} /> Deployment bytecode</label>
      </fieldset>
      <div class="incident-actions"><button type="submit" class="primary" data-code-load>Open code</button><span class="hint">Proxy resolution uses this same block. Source and function names may be incomplete.</span></div>
      <div class="incident-status" data-code-error role="status" aria-live="polite"></div>
    </form>
    <section class="incident-open" data-code-output></section>
  </div>`);
  const form = $('[data-code-form]', el);
  form.addEventListener('submit', (e) => { e.preventDefault(); void load(); }, { signal: s.ac.signal });
  for (const event of ['input', 'change']) form.addEventListener(event, () => { s.codeGuards = null; }, { signal: s.ac.signal });

  async function load() {
    const b = $('[data-code-load]', el);
    if (isBusy(b)) return;
    const status = $('[data-code-error]', el);
    let request;
    try { request = { ...readCodeForm(form), ...s.codeGuards }; } catch (e) { errorAt(status, e); return; }
    setBusy(b, true);
    status.textContent = 'Reading runtime and reconstructing code locally…';
    for (const viewer of s.viewers) viewer.stop();
    s.viewers.clear();
    setHTML($('[data-code-output]', el), '');
    try {
      const d = await api(codeUrl(request, 'decompiled'), { signal: s.ac.signal });
      if (!live(s)) return;
      const q = new URLSearchParams({ chainId: String(request.chainId), address: request.address, target: request.target, block: String(d.snapshot.block) });
      if (d.snapshot.blockHash) q.set('blockHash', d.snapshot.blockHash);
      if (d.code?.codeHash) q.set('codeHash', d.code.codeHash);
      s.codeGuards = request.block ? { blockHash: d.snapshot.blockHash, codeHash: d.code?.codeHash } : null;
      replaceRoute(`#/code?${q}`);
      const out = $('[data-code-output]', el);
      setHTML(out, html`<h2>Runtime at block ${num(d.snapshot.block)}</h2><section class="card incident-panel">${snapshotHtml(d)}<div data-standalone-viewer></div></section>`);
      if (d.code) s.viewers.add(mountCodeViewer($('[data-standalone-viewer]', out), d, request));
      status.textContent = d.code ? 'Runtime pinned. Alternate formats use the same block hash and code hash.' : 'No executable runtime was available at this snapshot.';
    } catch (e) { if (live(s)) errorAt(status, e); }
    finally { if (live(s)) setBusy(b, false); }
  }
  // Merely opening Code does not query an address; a complete explicit deep link opens that contract.
  if (isAddr(params.query.get('address'))) void load();
  return s.stop;
}

function renderIncident(el, params) {
  const s = stateFor(el);
  s.reviewChains = new Set(CHAIN_IDS);
  s.inventoryState = null;
  setHTML(el, html`<div class="incident-page">
    <header class="incident-header"><div class="incident-intro"><h1 class="page-title">Incident Review</h1>
      <p class="lede">Review historical runtime evidence, compare exact executable code within an approved inventory, and assess LP exposure at a pinned block per chain.</p></div><span class="badge warn">Private review</span></header>
    <p class="notice incident-warning">An exact runtime match is a review candidate. Exploit applicability still depends on deployment state and configuration. Exposure categories are separate and must not be added together.</p>
    <div data-incident-config class="incident-status" role="status" aria-live="polite">Loading the approved review scope…</div>
    <div class="incident-layout">
      <div data-incident-work></div>
      <aside class="incident-sidebar"><section class="card incident-panel" data-inventory-panel>Loading approved inventory…</section>
        <section class="card incident-panel"><h2>Saved reviews</h2><div data-incident-recent>Loading…</div></section></aside>
    </div>
    <section class="incident-open" data-review-output></section>
  </div>`);
  void boot();

  async function boot() {
    try {
      const config = await api('/api/incident/config', { signal: s.ac.signal });
      if (!live(s)) return;
      s.config = config;
      if (config.canReview) {
        mountSeedForm(s);
        s.inventoryEditor = mountInventoryEditor($('[data-inventory-panel]', el), {
          signal: s.ac.signal,
          onChange(inventory) { s.inventoryState = inventory; updateReviewScope(s); },
        });
      } else {
        setHTML($('[data-incident-work]', el), html`<section class="card incident-panel"><h2>Review availability</h2><p>${config.reason || 'Sign in as an admin to use private incident review.'}</p><a class="ghost" href="#/code">Open the code reader</a></section>`);
        setHTML($('[data-inventory-panel]', el), html`<h2>Approved inventory</h2><p class="hint">Admin access is required to manage the deployments checked by this instance.</p>`);
      }
      updateReviewScope(s);
      void loadRecent(s);
      const id = params.rest[0];
      if (validId(id)) void openReview(s, id);
    } catch (e) { if (live(s)) errorAt($('[data-incident-config]', el), e); }
  }
  return s.stop;
}

function savedInventoryCounts(s) {
  if (Array.isArray(s.inventoryState?.entries)) return inventoryCounts(s.inventoryState.entries);
  return Object.fromEntries(CHAIN_IDS.map((id) => [id, s.config?.chains?.find((c) => c.chainId === id)?.inventoryCount || 0]));
}

function reviewReadiness(s) {
  const inventory = s.inventoryState;
  if (!inventory || inventory.entries === null) return { ready: false, reason: inventory?.loadError ? 'Save a valid approved inventory to replace the list that could not be loaded.' : 'Load the approved inventory before starting a comparison.' };
  if (inventory.saving) return { ready: false, reason: 'Wait for the inventory save to finish.' };
  if (inventory.dirty) return { ready: false, reason: 'Save or discard the inventory changes before starting a comparison.' };
  if (!inventory.entries.length) return { ready: false, reason: 'Add at least one approved deployment in the inventory panel, then save it to enable comparison.' };
  const chainIds = [...s.reviewChains];
  if (!chainIds.length) return { ready: false, reason: 'Select at least one chain to compare.' };
  if (!inventoryCandidates(inventory.entries, chainIds, s.seed?.request).length) return { ready: false, reason: 'The saved inventory has no other deployments on the selected chains. Add and save a candidate other than the incident seed, or select its chain.' };
  return { ready: true, reason: 'Comparison will use only the saved approved deployments on the selected chains.' };
}

function updateReviewScope(s) {
  if (!live(s)) return;
  const status = $('[data-incident-config]', s.el);
  const inventory = s.inventoryState;
  // Without review access the Review availability panel gives the reason; this line stays empty rather than repeat it.
  status.textContent = !s.config?.canReview ? ''
    : Array.isArray(inventory?.entries) && inventory.entries.length ? 'Load an incident contract and historical block. Compare against your saved approved inventory across the five supported chains.'
      : 'You can load the incident’s historical code now. Add and save approved deployments in the inventory panel to enable comparison.';
  const counts = savedInventoryCounts(s);
  for (const el of $$('[data-review-count]', s.el)) el.textContent = `${num(counts[Number(el.dataset.reviewCount)] || 0)} saved`;
  const readiness = reviewReadiness(s);
  const button = $('[data-review-start]', s.el);
  if (button) button.disabled = !readiness.ready;
  const note = $('[data-review-scope-note]', s.el);
  if (note) note.textContent = readiness.reason;
}

function mountSeedForm(s) {
  const host = $('[data-incident-work]', s.el);
  setHTML(host, html`<form class="card" data-seed-form>
    <h2 class="incident-seed-title">1. Review the historical runtime</h2>
    <p class="hint">Use a historical block relevant to the incident. The snapshot represents the state at the end of that block.</p>
    ${addressFields({ prefix: 'incident-seed', historical: true })}
    <button type="submit" class="ghost" data-seed-load>Load historical code</button>
    <div class="incident-status" data-seed-status role="status" aria-live="polite"></div>
    <div data-seed-output></div>
  </form>`);
  const form = $('[data-seed-form]', host);
  form.addEventListener('submit', (e) => { e.preventDefault(); void loadSeed(s, form); }, { signal: s.ac.signal });
  // A changed seed must be reviewed again; the previous function/evidence can never be submitted for another address.
  form.addEventListener('input', (e) => {
    if (!e.target.matches('[name="address"], [name="block"]')) return;
    invalidateSeed(s);
  }, { signal: s.ac.signal });
  $('[name="chainId"]', form).addEventListener('change', () => invalidateSeed(s), { signal: s.ac.signal });
}

function invalidateSeed(s) {
  s.seedGeneration = (s.seedGeneration || 0) + 1;
  s.seedViewer?.stop();
  s.seed = null;
  setHTML($('[data-seed-output]', s.el), '');
}

async function loadSeed(s, form) {
  const b = $('[data-seed-load]', form);
  if (isBusy(b)) return;
  const status = $('[data-seed-status]', form);
  let request;
  try { request = readCodeForm(form, true); } catch (e) { errorAt(status, e); return; }
  invalidateSeed(s);
  const own = s.seedGeneration;
  setBusy(b, true);
  status.textContent = 'Reading the historical runtime and resolving its implementation at this block…';
  try {
    const d = await api(codeUrl(request, 'decompiled'), { signal: s.ac.signal });
    if (!live(s) || own !== s.seedGeneration) return;
    s.seed = { request, data: d };
    const out = $('[data-seed-output]', form);
    const canSelect = d.snapshot?.status === 'ok' && d.snapshot?.complete && d.code && reviewedFunctions(d).length;
    setHTML(out, html`<section class="incident-open"><h3>Historical evidence</h3>${snapshotHtml(d)}<div data-seed-viewer></div></section>
      ${canSelect ? html`<section class="incident-open"><h3>2. Confirm evidence and comparison scope</h3>
        <p class="hint">Confirm with a trusted incident transaction trace or historical reference that the displayed runtime was active during the incident. End-of-block state alone does not establish intra-block execution.</p>
        <label class="field"><span class="lbl">Historical evidence reference and analyst note <small>up to 1000 characters</small></span><textarea class="incident-evidence" data-evidence maxlength="1000" placeholder="Reference the incident transaction or trusted report, and explain why this runtime and function are relevant."></textarea></label>
        <label class="check"><input type="checkbox" data-confirm-history /> I checked the historical evidence for the displayed runtime and reviewed the selected function.</label>
        <fieldset class="chainpick incident-open"><legend>Chains in the approved inventory</legend><div class="chainopts">
          ${CHAIN_IDS.map((id) => html`<label class="chainopt"><input type="checkbox" name="reviewChain" value="${id}" ${s.reviewChains.has(id) ? html`checked` : ''} /> ${chainName(id)} <small data-review-count="${id}">${num(savedInventoryCounts(s)[id])} saved</small></label>`)}
        </div></fieldset>
        <p id="incident-review-scope-note" class="hint" data-review-scope-note role="status" aria-live="polite"></p>
        <button type="button" class="primary" data-review-start aria-describedby="incident-review-scope-note" disabled>Compare approved inventory</button>
        <div class="incident-status" data-start-status role="status" aria-live="polite"></div>
      </section>` : html`<p class="notice">A complete historical runtime and an analyzed function are required to start a review. Resolve the snapshot or analysis warnings before continuing.</p>`}`);
    if (d.code) {
      s.seedViewer = mountCodeViewer($('[data-seed-viewer]', out), d, request, { requireFunction: true });
      s.viewers.add(s.seedViewer);
    }
    $('[data-review-start]', out)?.addEventListener('click', (e) => void startReview(s, e.currentTarget), { signal: s.ac.signal });
    for (const checkbox of $$('[name="reviewChain"]', out)) checkbox.addEventListener('change', () => {
      s.reviewChains = new Set($$('[name="reviewChain"]:checked', out).map((el) => Number(el.value)));
      updateReviewScope(s);
    }, { signal: s.ac.signal });
    updateReviewScope(s);
    status.textContent = 'Historical snapshot pinned. Review its evidence and select a function below.';
  } catch (e) { if (live(s) && own === s.seedGeneration) errorAt(status, e); }
  finally { if (live(s)) setBusy(b, false); }
}

async function startReview(s, button) {
  if (isBusy(button) || !s.seed) return;
  const status = $('[data-start-status]', s.el);
  const readiness = reviewReadiness(s);
  if (!readiness.ready) { errorAt(status, new Error(readiness.reason)); return; }
  const fn = s.seedViewer?.selectedFunction();
  const evidence = $('[data-evidence]', s.el)?.value.trim();
  const confirmed = $('[data-confirm-history]', s.el)?.checked;
  const chainIds = $$('[name="reviewChain"]:checked', s.el).map((el) => Number(el.value));
  if (!fn) { errorAt(status, new Error('Select the reconstructed function you reviewed.')); return; }
  if (!confirmed || !evidence) { errorAt(status, new Error('Confirm the historical evidence and record its trusted reference before comparing.')); return; }
  if (!chainIds.length) { errorAt(status, new Error('Select at least one configured chain.')); return; }
  const { request, data: d } = s.seed;
  const seed = { chainId: request.chainId, address: request.address, block: String(d.snapshot.block), blockHash: d.snapshot.blockHash, codeHash: d.code.codeHash, functionEntry: fn.entry, evidence };
  setBusy(button, true);
  status.textContent = 'Starting the private inventory review…';
  try {
    const review = await api('/api/incident/reviews', { method: 'POST', body: { seed, chainIds }, signal: s.ac.signal });
    if (!live(s)) return;
    status.textContent = 'Review saved. Code matches will appear before exposure valuation finishes.';
    replaceRoute(`#/incident/${encodeURIComponent(review.id)}`);
    await openReview(s, review.id);
    void loadRecent(s);
  } catch (e) { if (live(s)) errorAt(status, e); }
  finally { if (live(s)) setBusy(button, false); }
}

async function loadRecent(s) {
  const host = $('[data-incident-recent]', s.el);
  try {
    const d = await api('/api/incident/reviews', { signal: s.ac.signal });
    if (!live(s)) return;
    const reviews = (d.reviews || []).filter((r) => validId(r.id));
    setHTML(host, reviews.length ? html`<ul class="incident-recent">${reviews.slice(0, 20).map((r) => html`<li><a href="#/incident/${encodeURIComponent(r.id)}">${short(r.seed?.address || r.id)} ${r.seed?.chainId ? chainBadge(r.seed.chainId) : ''}</a><div class="small faint">${r.status} · ${r.createdAt ? dateTime(r.createdAt) : `block ${r.seed?.block || 'unknown'}`}</div></li>`)}</ul>` : html`<p class="hint">This instance has no saved incident reviews yet.</p>`);
  } catch (e) { if (live(s)) errorAt(host, e); }
}

function reviewShell(s) {
  const out = $('[data-review-output]', s.el);
  setHTML(out, html`<h2>Inventory review</h2><section class="card incident-panel">
    <div data-review-summary></div><div class="incident-status" data-review-error role="status" aria-live="polite"></div>
    <h3 class="incident-open">Per-chain check availability</h3><div class="tablewrap" data-review-chains></div>
    <div data-saved-code></div>
    <h3 class="incident-open">Exact code review candidates</h3><p class="hint">Each deployment has its own analyst verdict. Code equality does not establish exploit applicability.</p>
    <div data-review-matches></div>
  </section>`);
}

async function openReview(s, id) {
  if (!validId(id)) return;
  clearTimeout(s.timer);
  const own = ++s.generation;
  s.drafts.clear();
  s.review = null;
  s.savedViewer?.stop();
  reviewShell(s);
  $('[data-review-summary]', s.el).textContent = 'Loading saved review…';
  async function poll() {
    try {
      const mutation = s.mutation || 0;
      const r = await api(`/api/incident/reviews/${encodeURIComponent(id)}`, { signal: s.ac.signal });
      if (!live(s) || own !== s.generation) return;
      if (mutation !== (s.mutation || 0)) { s.timer = setTimeout(poll, 500); return; }
      s.review = r;
      renderReview(s, r);
      if (busyReview(r)) s.timer = setTimeout(poll, 2000);
    } catch (e) {
      if (!live(s) || own !== s.generation) return;
      // the reason first, then the way out of it
      $('[data-review-error]', s.el).textContent = '';
      setHTML($('[data-review-summary]', s.el), html`<p class="err-text" role="alert">${message(e)}</p><button type="button" class="ghost" data-review-retry>Retry loading review</button>`);
      $('[data-review-retry]', s.el).addEventListener('click', () => void poll(), { signal: s.ac.signal, once: true });
    }
  }
  await poll();
}

function renderReview(s, r) {
  setHTML($('[data-review-summary]', s.el), html`<div class="incident-match-head"><h3>${r.phase === 'valuing' ? 'Code comparison complete; valuing exposure' : r.phase === 'complete' ? 'Review completed' : 'Comparing approved inventory'}</h3><span class="badge ${r.status === 'failed' ? 'hot' : r.status === 'done' ? 'ok' : 'info'}">${r.status}</span></div>
    <dl class="incident-meta"><dt>Historical seed</dt><dd>${chainBadge(r.seed.chainId)} <span class="mono">${r.seed.address}</span> · block ${num(r.seed.block)}</dd>
      <dt>Reviewed function</dt><dd class="mono">${r.seed.functionSignature || `pc ${r.seed.functionEntry}`}</dd>
      <dt>Historical evidence</dt><dd>${r.seed.evidence}</dd>
      <dt>Comparison</dt><dd>Exact executable runtime within the operator’s approved inventory only</dd></dl>
      <div class="row-actions"><button type="button" class="ghost" data-saved-code-open>Open preserved historical code</button></div>`);
  $('[data-saved-code-open]', s.el).addEventListener('click', (e) => void openSavedCode(s, r, e.currentTarget), { signal: s.ac.signal });
  const errorHost = $('[data-review-error]', s.el);
  if (r.error) errorAt(errorHost, new Error(r.error)); else errorHost.textContent = '';
  setHTML($('[data-review-chains]', s.el), html`<table class="simple incident-chain-status"><thead><tr><th>Chain</th><th>Availability</th><th>Snapshot</th><th class="num">Checked / approved</th><th class="num">Matched</th><th class="num">Unresolved</th></tr></thead><tbody>
    ${(r.chains || []).map((c) => html`<tr><td>${chainBadge(c.chainId)}</td><td><span class="badge ${c.status === 'complete' ? 'ok' : c.status === 'unavailable' ? 'warn' : ''}">${c.status}</span>${c.reason ? html`<span class="hint incident-chain-note">${c.reason}</span>` : ''}</td><td>${c.block ? html`<span>Block ${num(c.block)}</span><span class="small faint incident-chain-note">${c.timestamp ? new Date(c.timestamp * 1000).toISOString() : 'timestamp unavailable'}</span>` : html`<span class="faint">Snapshot unavailable</span>`}</td><td class="num">${num(c.checked)} / ${num(c.inventoryCount)}</td><td class="num">${num(c.matched)}</td><td class="num">${num(c.unresolved)}</td></tr>`)}
  </tbody></table>`);
  renderMatches(s, r);
}

async function openSavedCode(s, r, button) {
  if (isBusy(button)) return;
  setBusy(button, true);
  const id = r.id;
  const host = $('[data-saved-code]', s.el);
  try {
    const d = await api(`/api/incident/reviews/${encodeURIComponent(id)}/code?format=decompiled`, { signal: s.ac.signal });
    if (!live(s) || s.review?.id !== id) return;
    s.savedViewer?.stop();
    setHTML(host, html`<section class="incident-open"><h3>Preserved historical seed</h3>${snapshotHtml(d)}<div data-saved-viewer></div></section>`);
    if (d.code) {
      s.savedViewer = mountCodeViewer($('[data-saved-viewer]', host), d, { chainId: r.seed.chainId, address: r.seed.address, block: r.seed.block, target: 'implementation' }, { reviewId: id });
      s.viewers.add(s.savedViewer);
    }
  } catch (e) { if (live(s)) errorAt(host, e); }
  finally { if (live(s)) setBusy(button, false); }
}

function statusLabel(status) { return REVIEW_STATES.find(([id]) => id === status)?.[1] || status || 'Needs review'; }

function renderMatches(s, r) {
  const host = $('[data-review-matches]', s.el);
  const matches = r.matches || [];
  const keys = new Set(matches.map((m) => `${m.chainId}:${m.address}`));
  for (const section of $$('[data-match-key]', host)) {
    if (keys.has(section.dataset.matchKey)) continue;
    s.drafts.delete(section.dataset.matchKey);
    section.remove();
  }
  if (!matches.length) {
    setHTML(host, html`<p class="incident-empty">${busyReview(r) ? 'Matches will appear as inventory checks finish. Exposure valuation follows independently.' : 'No exact runtime matches were returned from the checked approved inventory. Check each chain’s availability and unresolved count before drawing a conclusion.'}</p>`);
    return;
  }
  $('.incident-empty', host)?.remove();
  for (const m of matches) {
    const key = `${m.chainId}:${m.address}`;
    let section = $$('[data-match-key]', host).find((el) => el.dataset.matchKey === key);
    if (!section) {
      section = document.createElement('section');
      section.className = 'incident-match';
      section.dataset.matchKey = key;
      setHTML(section, html`<div data-match-heading></div><div data-match-exposure></div>
        <form class="incident-review-form" data-analyst-form>
          <label class="field"><span class="lbl">Analyst review</span><select name="status">${REVIEW_STATES.map(([id, label]) => html`<option value="${id}">${label}</option>`)}</select></label>
          <label class="field"><span class="lbl">Review note</span><textarea name="note" rows="1" maxlength="2000" placeholder="Configuration, state, and applicability evidence"></textarea></label>
          <button type="submit" class="ghost">Save review</button>
        </form><div class="incident-status" data-analyst-status role="status" aria-live="polite"></div>`);
      host.append(section);
      const form = $('[data-analyst-form]', section);
      form.addEventListener('input', () => s.drafts.set(key, true), { signal: s.ac.signal });
      form.addEventListener('change', () => s.drafts.set(key, true), { signal: s.ac.signal });
      form.addEventListener('submit', (e) => { e.preventDefault(); void saveMatch(s, r.id, m, section); }, { signal: s.ac.signal });
    }
    setHTML($('[data-match-heading]', section), html`<div class="incident-match-head"><h3>${chainBadge(m.chainId)} <a class="mono" href="#/code?${new URLSearchParams({ chainId: String(m.chainId), address: m.address, block: String(m.block), blockHash: m.blockHash, codeHash: m.codeHash, target: 'implementation' })}">${m.address}</a></h3><span class="badge">${statusLabel(m.review?.status)}</span></div>
      <p class="hint incident-hash">${m.implementation ? html`Implementation <span class="mono">${m.implementation}</span> · ` : ''}snapshot block ${num(m.block)} · <span class="mono">${m.codeHash}</span></p>`);
    const exposure = $('[data-match-exposure]', section);
    const markup = String(exposureHtml(m));
    if (exposure.dataset.rendered !== markup) { setHTML(exposure, exposureHtml(m)); exposure.dataset.rendered = markup; }
    const form = $('[data-analyst-form]', section);
    if (!s.drafts.has(key) && !form.contains(document.activeElement)) {
      $('[name="status"]', form).value = REVIEW_STATES.some(([id]) => id === m.review?.status) ? m.review.status : 'needs-review';
      $('[name="note"]', form).value = m.review?.note || '';
    }
  }
}

async function saveMatch(s, reviewId, m, section) {
  const form = $('[data-analyst-form]', section);
  const b = $('button', form);
  if (isBusy(b)) return;
  const status = $('[data-analyst-status]', section);
  const body = { status: $('[name="status"]', form).value, note: $('[name="note"]', form).value.trim() };
  setBusy(b, true);
  status.textContent = 'Saving the analyst review…';
  try {
    const got = await api(`/api/incident/reviews/${encodeURIComponent(reviewId)}/matches/${encodeURIComponent(m.chainId)}/${encodeURIComponent(m.address)}`, { method: 'PATCH', body, signal: s.ac.signal });
    if (!live(s) || s.review?.id !== reviewId) return;
    const current = s.review.matches.find((row) => row.chainId === m.chainId && row.address === m.address);
    if (current) current.review = got.review;
    s.mutation = (s.mutation || 0) + 1;
    s.drafts.delete(`${m.chainId}:${m.address}`);
    status.textContent = 'Analyst review saved. This verdict is separate from the code-match evidence.';
    renderMatches(s, s.review);
  } catch (e) { if (live(s)) errorAt(status, e); }
  finally { if (live(s)) setBusy(b, false); }
}

function exposureHtml(match) {
  const e = match.exposure;
  if (!e) return html`<p class="notice">${match.exposureStatus === 'pending' ? 'Exact code match found. LP exposure valuation is pending.' : 'LP exposure is unavailable for this snapshot.'}</p>`;
  return html`<p class="hint">Observed backing and liquidity at block ${num(e.block)}. These amounts do not estimate extractable loss.</p><div class="incident-exposure">${Object.entries(CATEGORY_LABELS).map(([key, [title, description]]) => {
    const c = e.categories?.[key];
    const status = c?.status || 'unknown';
    const summary = categorySummary(key, c, e.coverage);
    const findingLabel = summary.finding === 'none-observed' ? 'None observed in checked scope' : status === 'complete' ? 'Evidence available' : status === 'partial' ? 'Partial evidence' : status === 'not-applicable' ? 'Interface not identified' : summary.finding === 'assets-observed' ? 'Amounts observed; pricing incomplete' : 'Read gaps';
    return html`<section><h4>${title}</h4><div class="${summary.numeric ? 'incident-amount' : 'incident-finding'}">${summary.headline}</div><span class="badge ${summary.tone || (status === 'complete' ? 'ok' : '')}" title="${`Recorded status: ${status}`}">${findingLabel}</span>
      <p class="hint">${summary.caption}</p>
      ${summary.notes.length ? html`<ul class="incident-finding-notes hint">${summary.notes.map((note) => html`<li>${note}</li>`)}</ul>` : ''}
      ${visibleAssets(c)}
      <p class="hint small">${description}</p>
      ${(c?.unknowns || []).length ? html`<details><summary>Coverage limitations (${num(c.unknowns.length)})</summary><ul>${c.unknowns.map((u) => html`<li>${u}</li>`)}</ul></details>` : ''}
      ${(c?.pools || []).length || (c?.positions || []).length || (c?.assets || []).length ? html`<p class="hint small">${num(c.pools?.length || 0)} pools · ${num(c.positions?.length || 0)} positions · ${num(c.assets?.length || 0)} assets</p>` : ''}
      ${(c?.pools || []).length || (c?.positions || []).length ? html`<details><summary>Backing and provenance</summary>
        ${(c.pools || []).map((pool) => html`<div class="incident-pool"><strong>${pool.venue || pool.kind}</strong><div class="mono incident-hash">${pool.address}</div><div>${pool.knownUsd === null ? 'Unknown value' : `${usd(pool.knownUsd)} known`} · ${pool.status}</div>${assetList(pool.assets)}<p class="hint small">${(pool.provenance || []).join(' · ')}</p></div>`)}
        ${(c.positions || []).map((position) => html`<div class="incident-pool"><strong>Held LP position</strong><div class="mono incident-hash">${position.token}</div><div>Backing pool <span class="mono">${short(position.backingPool)}</span> · ${Number.isFinite(position.share) ? `${(position.share * 100).toFixed(4)}% of supply` : 'share unknown'}</div>${assetList(position.assets)}<p class="hint small">${(position.provenance || []).join(' · ')}</p></div>`)}
      </details>` : ''}
    </section>`;
  })}</div>
    ${(e.overlaps || []).length ? html`<details class="hint"><summary class="warn-text">Overlap detected: do not add these categories</summary><ul class="incident-notes">${e.overlaps.map((o) => html`<li><span class="mono">${o.pool}</span>: ${o.note}</li>`)}</ul></details>` : ''}
    ${e.coverage ? html`<details class="hint"><summary>Coverage and bounds</summary><p>${e.coverage.scope}</p><ul class="incident-notes"><li>Held tokens: ${num(e.coverage.heldCandidatesChecked)} of ${num(e.coverage.heldCandidates)} candidates checked${e.coverage.heldCandidatesTruncated ? `; ${num(e.coverage.heldCandidatesTruncated)} outside the bound` : ''}. Source: ${e.coverage.heldCandidateSource}</li><li>Associated pools: ${num(e.coverage.associatedPoolsChecked)} of ${num(e.coverage.associatedPoolsFound)} found checked${e.coverage.associatedPoolsTruncated ? `; ${num(e.coverage.associatedPoolsTruncated)} outside the bound` : ''}.</li>
      ${e.coverage.marketQuoteTokens?.length ? html`<li>Additional pairing tokens configured: ${e.coverage.marketQuoteTokens.map((token, i) => html`${i ? ' · ' : ''}<span class="mono" title="${token}">${short(token)}</span>`)}</li>` : ''}</ul></details>` : ''}
    ${(e.notes || []).length ? html`<ul class="incident-notes hint">${e.notes.map((note) => html`<li>${note}</li>`)}</ul>` : ''}`;
}

function assetList(assets = []) {
  return html`<ul>${assets.map((asset) => html`<li><span class="mono">${asset.symbol || short(asset.token)}</span> ${tokenAmount(asset)} · ${asset.usd === null ? 'USD valuation unavailable' : usd(asset.usd)}<span class="small faint incident-asset-source">${assetPriceText(asset)}</span><span class="small faint incident-asset-source">${(asset.provenance || []).join(' · ')}${asset.notes?.length ? ` · ${asset.notes.join(' · ')}` : ''}</span></li>`)}</ul>`;
}

function visibleAssets(category) {
  const rows = assetHighlights(category);
  if (!rows.length) return '';
  return html`<ul class="incident-observed-assets" aria-label="Recorded asset balances">${rows.map((row) => html`<li><div><strong>${row.amount} <span class="mono">${row.symbol}</span></strong><span class="incident-asset-value">${row.value}</span></div><span class="small faint incident-asset-source">${row.price}</span></li>`)}</ul>`;
}
