import { $, api, chainBadge, chainName, html, num, setHTML, short } from '../../lib.js';
import { INVENTORY_CHAINS, inventoryCounts, normalizeInventory, parseHeldTokens, parseInventoryImport, parseMarketQuoteTokens, sameInventory } from './inventory.js';

const deploymentKey = (entry) => `${entry.chainId}:${entry.address}`;

/** Local draft + explicit save. The parent receives saved scope separately from unsaved edits. */
export function mountInventoryEditor(host, { signal, onChange = () => {} } = {}) {
  const state = {
    saved: null, draft: [], source: 'empty', dirty: false, loading: false, saving: false,
    loadError: '', revision: 0, readVersion: 0,
    limits: { maxDeployments: 100, maxHeldTokens: 24, maxMarketQuoteTokens: 8 },
  };
  let editingKey = null;
  const live = () => !signal?.aborted && host.isConnected;
  const error = (e) => setHTML($('[data-inventory-status]', host), html`<p class="err-text" role="alert">${e?.message || String(e)}</p>`);
  const notify = () => onChange({ ...state, entries: state.saved });
  const canSave = () => !state.saving && (state.dirty || (state.saved === null && !!state.loadError));

  setHTML(host, html`<h2>Approved inventory</h2>
    <p class="hint">Add deployments you own or manage. New reviews compare only this finite saved list.</p>
    <p class="hint" data-inventory-source></p>
    <div class="incident-inventory-counts" data-inventory-counts aria-label="Inventory by chain"></div>
    <div class="incident-inventory-toolbar"><span class="badge" data-inventory-dirty></span><button type="button" class="primary" data-inventory-save>Save inventory</button><button type="button" class="link" data-inventory-discard>Discard changes</button></div>
    <div class="incident-status" data-inventory-status role="status" aria-live="polite"></div>
    <button type="button" class="link" data-inventory-retry hidden>Retry loading saved inventory</button>
    <div class="incident-inventory-list" data-inventory-list></div>
    <form class="incident-inventory-add" data-inventory-add>
      <h3 data-inventory-form-title>Add a deployment</h3>
      <label class="field"><span class="lbl">Chain</span><select name="chainId">${INVENTORY_CHAINS.map((id) => html`<option value="${id}">${chainName(id)}</option>`)}</select></label>
      <label class="field"><span class="lbl">Deployment address</span><input type="text" name="address" class="mono" required pattern="0x[0-9a-fA-F]{40}" maxlength="42" autocomplete="off" spellcheck="false" placeholder="0x…" /></label>
      <label class="field"><span class="lbl">Held-token candidates <small>optional</small></span><textarea name="heldTokens" rows="2" maxlength="1100" spellcheck="false" placeholder="Token addresses, separated by commas or new lines"></textarea></label>
      <p class="hint small">Check these token balances for LP positions held by the deployment.</p>
      <label class="field"><span class="lbl">Additional pairing tokens <small>optional</small></span><textarea name="marketQuoteTokens" rows="2" maxlength="400" spellcheck="false" placeholder="Pairing-token addresses, separated by commas or new lines"></textarea></label>
      <p class="hint small">Add tokens such as CRV to look for pools pairing them with this deployment’s token in supported venues.</p>
      <div class="incident-actions"><button type="submit" class="ghost" data-inventory-apply>Add to draft</button><button type="button" class="link" data-inventory-edit-cancel hidden>Cancel edit</button></div>
    </form>
    <details class="incident-inventory-import"><summary>Import inventory JSON</summary>
      <p class="hint small">An array of entries with numeric chainId and address, plus optional heldTokens and marketQuoteTokens. Import replaces the draft. Save to apply it.</p>
      <label class="field"><span class="sr-only">Inventory JSON</span><textarea rows="5" maxlength="200000" spellcheck="false" data-inventory-json placeholder='[{"chainId":1,"address":"0x…","marketQuoteTokens":[]}]'></textarea></label>
      <button type="button" class="ghost" data-inventory-import>Replace draft with JSON</button>
    </details>`);

  const form = $('[data-inventory-add]', host);

  function showForm(entry = null) {
    editingKey = entry ? deploymentKey(entry) : null;
    if (entry) form.elements.chainId.value = String(entry.chainId);
    form.elements.address.value = entry?.address || '';
    form.elements.heldTokens.value = entry?.heldTokens.join('\n') || '';
    form.elements.marketQuoteTokens.value = entry?.marketQuoteTokens?.join('\n') || '';
    $('[data-inventory-form-title]', form).textContent = entry ? 'Edit deployment' : 'Add a deployment';
    $('[data-inventory-apply]', form).textContent = entry ? 'Update draft' : 'Add to draft';
    $('[data-inventory-edit-cancel]', form).hidden = !entry;
  }

  function paint() {
    if (!live()) return;
    const source = state.loading ? 'Loading the saved inventory. You can prepare a draft while it loads.'
      : state.loadError ? 'The prior inventory could not be loaded. You can save a valid list here to replace it.'
        : state.source === 'environment' ? 'Using the instance’s initial inventory. Save changes to manage it here.'
          : state.source === 'saved' ? 'Saved on this instance. New reviews use this list.' : 'No approved deployments saved yet.';
    $('[data-inventory-source]', host).textContent = `${source} Limit: ${state.limits.maxDeployments} deployments, with up to ${state.limits.maxHeldTokens} held-token candidates and ${state.limits.maxMarketQuoteTokens} additional pairing tokens each.`;
    const counts = inventoryCounts(state.draft);
    setHTML($('[data-inventory-counts]', host), html`${INVENTORY_CHAINS.map((id) => html`<span>${chainBadge(id)} ${num(counts[id])}</span>`)}`);
    $('[data-inventory-dirty]', host).textContent = state.dirty ? 'Unsaved changes' : `${num(state.draft.length)} ${state.source === 'environment' ? 'configured' : 'saved'}`;
    $('[data-inventory-dirty]', host).classList.toggle('warn', state.dirty);
    const save = $('[data-inventory-save]', host);
    save.setAttribute('aria-disabled', String(!canSave()));
    save.classList.toggle('busy', state.saving);
    $('[data-inventory-discard]', host).hidden = !state.dirty || state.saved === null;
    $('[data-inventory-retry]', host).hidden = !state.loadError || state.loading || state.saving;
    const list = $('[data-inventory-list]', host);
    setHTML(list, state.draft.length ? html`<ul>${state.draft.map((entry) => html`<li>
      <div class="incident-inventory-entry"><span>${chainBadge(entry.chainId)} <span class="mono" title="${entry.address}">${short(entry.address)}</span></span><span class="incident-inventory-entry-actions"><button type="button" class="link" data-inventory-edit="${deploymentKey(entry)}" aria-label="${`Edit ${entry.address} on ${chainName(entry.chainId)}`}">Edit</button><button type="button" class="link" data-inventory-remove="${deploymentKey(entry)}" aria-label="${`Remove ${entry.address} on ${chainName(entry.chainId)}`}">Remove</button></span></div>
      ${entry.heldTokens.length ? html`<details><summary>${num(entry.heldTokens.length)} held-token candidate${entry.heldTokens.length === 1 ? '' : 's'}</summary><ul class="mono">${entry.heldTokens.map((token) => html`<li>${token}</li>`)}</ul></details>` : ''}
      ${entry.marketQuoteTokens?.length ? html`<details><summary>${num(entry.marketQuoteTokens.length)} additional pairing token${entry.marketQuoteTokens.length === 1 ? '' : 's'}</summary><ul class="mono">${entry.marketQuoteTokens.map((token) => html`<li>${token}</li>`)}</ul></details>` : ''}
    </li>`)}</ul>` : html`<p class="hint">Add the deployments to check, then save this inventory. You can load the incident’s historical code first.</p>`);
    notify();
  }

  function changeDraft(entries, status) {
    state.draft = normalizeInventory(entries, state.limits);
    state.revision++;
    state.dirty = state.saved === null || !sameInventory(state.draft, state.saved);
    $('[data-inventory-status]', host).textContent = status;
    paint();
  }

  function acceptLimits(data) {
    state.limits = {
      maxDeployments: Number.isSafeInteger(data.maxDeployments) && data.maxDeployments > 0 ? Math.min(100, data.maxDeployments) : 100,
      maxHeldTokens: Number.isSafeInteger(data.maxHeldTokens) && data.maxHeldTokens > 0 ? Math.min(24, data.maxHeldTokens) : 24,
      maxMarketQuoteTokens: Number.isSafeInteger(data.maxMarketQuoteTokens) && data.maxMarketQuoteTokens > 0 ? Math.min(8, data.maxMarketQuoteTokens) : 8,
    };
  }

  async function load() {
    if (state.saving || state.loading) return;
    const own = ++state.readVersion;
    const revision = state.revision;
    state.loading = true;
    paint();
    try {
      const data = await api('/api/incident/inventory', { signal });
      if (!live() || own !== state.readVersion) return;
      acceptLimits(data);
      state.saved = normalizeInventory(data.entries, state.limits);
      state.source = data.source;
      state.loadError = '';
      if (revision === state.revision) state.draft = normalizeInventory(state.saved, state.limits);
      state.dirty = !sameInventory(state.draft, state.saved);
      $('[data-inventory-status]', host).textContent = state.dirty ? 'Your local draft is preserved. Save it to replace the loaded inventory.' : '';
    } catch (e) {
      if (!live() || own !== state.readVersion) return;
      state.loadError = e?.message || String(e);
      error(e);
    } finally {
      if (live() && own === state.readVersion) { state.loading = false; paint(); }
    }
  }

  async function save() {
    if (!canSave()) return;
    let entries;
    try { entries = normalizeInventory(state.draft, state.limits); } catch (e) { error(e); return; }
    const revision = state.revision;
    state.readVersion++;
    state.loading = false;
    state.saving = true;
    $('[data-inventory-status]', host).textContent = 'Saving the approved inventory…';
    paint();
    try {
      const data = await api('/api/incident/inventory', { method: 'PUT', body: { entries }, signal });
      if (!live()) return;
      acceptLimits(data);
      state.saved = normalizeInventory(data.entries, state.limits);
      state.source = data.source;
      state.loadError = '';
      if (revision === state.revision) state.draft = normalizeInventory(state.saved, state.limits);
      state.dirty = !sameInventory(state.draft, state.saved);
      $('[data-inventory-status]', host).textContent = state.dirty ? 'Inventory saved. Later draft changes are still unsaved.' : 'Inventory saved. The loaded incident code and evidence are preserved; new reviews use this scope.';
    } catch (e) { if (live()) error(e); }
    finally { if (live()) { state.saving = false; paint(); } }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const fields = new FormData(form);
    try {
      const entry = {
        chainId: Number(fields.get('chainId')), address: String(fields.get('address') || '').trim(),
        heldTokens: parseHeldTokens(fields.get('heldTokens'), state.limits.maxHeldTokens),
        marketQuoteTokens: parseMarketQuoteTokens(fields.get('marketQuoteTokens'), state.limits.maxMarketQuoteTokens),
      };
      const entries = editingKey ? state.draft.map((item) => deploymentKey(item) === editingKey ? entry : item) : [...state.draft, entry];
      changeDraft(entries, `Deployment ${editingKey ? 'updated' : 'added'} in the draft. Save the inventory to use it in a review.`);
      showForm();
      form.elements.address.focus();
    } catch (e) { error(e); }
  }, { signal });

  host.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button') : null;
    if (!b || !host.contains(b)) return;
    if (b.hasAttribute('data-inventory-save')) void save();
    if (b.hasAttribute('data-inventory-retry')) void load();
    if (b.hasAttribute('data-inventory-discard') && state.saved !== null) {
      changeDraft(state.saved, 'Unsaved inventory changes discarded.');
      showForm();
    }
    if (b.hasAttribute('data-inventory-edit')) {
      const entry = state.draft.find((item) => deploymentKey(item) === b.dataset.inventoryEdit);
      if (entry) { showForm(entry); form.elements.marketQuoteTokens.focus(); }
    }
    if (b.hasAttribute('data-inventory-edit-cancel')) { showForm(); form.elements.address.focus(); }
    if (b.hasAttribute('data-inventory-remove')) {
      changeDraft(state.draft.filter((entry) => deploymentKey(entry) !== b.dataset.inventoryRemove), 'Deployment removed from the draft. Save the inventory to apply this change.');
      if (editingKey === b.dataset.inventoryRemove) showForm();
    }
    if (b.hasAttribute('data-inventory-import')) {
      try {
        changeDraft(parseInventoryImport($('[data-inventory-json]', host).value, state.limits), 'JSON imported into the draft. Save the inventory to apply it.');
        showForm();
      }
      catch (e) { error(e); }
    }
  }, { signal });
  paint();
  void load();
  return { snapshot: () => ({ ...state, entries: state.saved }), reload: load };
}
