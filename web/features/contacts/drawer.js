// contacts (browser): the "Contacts" drawer section. Who runs the contract, how to reach them, and where each fact
// came from (provenance), with an inline form to add or edit a manual registry entry.
//
// The section reads the caches (GET, never the network). When sources are missing it asks once per contract and page
// for a bounded lookup (POST …/lookup, a write: it needs the admin token when one is set), which never fetches a domain
// only the contract's own source names; "Look up again" is the explicit lookup that does.

import { $, api, chainName, copyAndToast, dateTime, explorerUrl, html, relTime, reloadDrawer, setHTML, short, toast } from '../../lib.js';
import { confBadge, contactItem, declaredBadge, httpsUrl, isBusy, keyKindLabel, setBusy, teamOrigin } from './shared.js';
import { entryForm, wireEntryForm } from './form.js';

/** "<chainId>:<address>" -> the contacts answer (GET or POST …/lookup) rendered last. */
const loaded = new Map();
const keyOf = (chainId, address) => `${chainId}:${String(address).toLowerCase()}`;
/** Contracts whose missing sources were already looked up automatically on this page (never twice). */
const autoLooked = new Set();
/** Set once a lookup was refused for lack of the admin token: no more automatic lookups on this page. */
let lookupDenied = false;
/** Section hosts whose click handler is wired (a re-render replaces the content, not the host). */
const wired = new WeakSet();
const PENDING_LABEL = { blockscout: 'Blockscout tags', deployer: 'creator', 'security.txt': "the team's security.txt", 'declared-security.txt': 'the security.txt of the domain its own source names' };

// (class shortaddr: a short address is one word, never broken after its "…"; on the link itself, which keeps its underline)
const link = (chainId, address) => html`<a class="mono shortaddr" href="#/contract/${chainId}/${address}">${short(address)}</a>`;
const ext = (chainId, address) => {
  const u = explorerUrl(chainId, address);
  return u ? html`<a class="mono shortaddr" href="${u}" target="_blank" rel="noopener noreferrer" title="${address}">${short(address)} ↗</a>` : html`<span class="mono">${address}</span>`;
};
const when = (t) => (Number(t) > 0 ? html`<span title="${dateTime(t)}">${relTime(t)}</span>` : html`<span class="faint">never</span>`);
const srcLink = (u) => {
  const h = httpsUrl(u);
  return h ? html`<a href="${h}" target="_blank" rel="noopener noreferrer">${new URL(h).host}</a>` : '';
};

function provenance(d) {
  const s = d.sources;
  const rows = [];
  rows.push(html`<tr><td>Verified source</td><td>${s.contract.securityContact ? html`@custom:security-contact <b>${s.contract.securityContact}</b>` : html`<span class="faint">no security contact declared</span>`}</td><td>${when(s.contract.fetchedAt)}</td><td></td></tr>`);
  for (const m of s.manual)
    rows.push(
      html`<tr>
        <td>Registry #${m.entry.id}</td>
        <td><b>${m.entry.team}</b> <span class="muted">${m.via === 'address' ? 'for this contract' : m.via === 'factory-entry' ? 'for its factory (an entry for the factory itself)' : `for its ${keyKindLabel(m.via)}`}${m.entry.chainId === 0 ? ', every chain' : ''}</span></td>
        <td>${when(m.entry.updatedAt)}</td>
        <td><button type="button" class="link" data-ct-edit="${m.entry.id}">edit</button></td>
      </tr>`,
    );
  const bsRow = (label, v) => {
    if (!v) return;
    const tags = Array.isArray(v.data) ? v.data.filter((t) => t && t.type !== 'note') : [];
    const notes = Array.isArray(v.data) ? v.data.filter((t) => t && t.type === 'note' && t.note) : [];
    const what =
      v.status === 'error'
        ? html`<span class="err-text">failed: ${v.error ?? ''}</span>`
        : !tags.length && !notes.length
          ? html`<span class="faint">no tags</span>`
          : html`${tags.map((t) => t.name).slice(0, 5).join('\u00a0· ')}${notes.slice(0, 2).map((t) => html`<div class="faint">note: ${t.note}</div>`)}`;
    rows.push(html`<tr><td>${label}</td><td>${what}</td><td>${when(v.fetchedAt)}</td><td>${srcLink(v.url)}</td></tr>`);
  };
  bsRow('Blockscout tags', s.blockscout.metadata);
  bsRow('… of its factory', s.blockscout.factory);
  bsRow('… of its implementation', s.blockscout.implementation);
  bsRow(s.contract.factory ? "… of its factory's deployer" : '… of its deployer', s.blockscout.deployer);
  const a = s.blockscout.address;
  if (a)
    rows.push(
      html`<tr>
        <td>Blockscout address</td>
        <td>${a.status === 'ok' ? [a.data?.name, a.data?.ens].filter(Boolean).join('\u00a0· ') || html`<span class="faint">no name</span>` : a.status === 'error' ? html`<span class="err-text">failed: ${a.error ?? ''}</span>` : html`<span class="faint">unknown to Blockscout</span>`}</td>
        <td>${when(a.fetchedAt)}</td>
        <td>${srcLink(a.url)}</td>
      </tr>`,
    );
  if (s.creation)
    rows.push(
      html`<tr>
        <td>Creation</td>
        <td>${s.creation.deployer ? html`created by ${ext(d.chainId, s.creation.deployer)}` : html`<span class="faint">creator unknown</span>`}${s.creation.factory ? (s.creation.publicDeployer ? html` through the public deployer ${ext(d.chainId, s.creation.factory)} <span class="muted">(${s.creation.publicDeployer}; it names no team)</span>` : html` through factory ${link(d.chainId, s.creation.factory)}`) : ''}
          <span class="muted">(${s.creation.source})</span></td
        >
        <td>${when(s.creation.fetchedAt)}</td>
        <td>${srcLink(s.creation.url)}</td>
      </tr>`,
    );
  for (const t of s.securityTxt)
    rows.push(
      html`<tr>
        <td>security.txt</td>
        <td>
          ${t.domain}: <b>${t.status}</b>${t.error ? html` <span class="faint">(${t.error})</span>` : ''}
          ${t.scope === 'contract' ? html` ${declaredBadge()}` : ''}${t.directory ? html` <span class="faint">named for this team by other contracts’ tags or the registry</span>` : ''}${t.auto === false && t.status === 'not looked up' ? html` <span class="faint">fetched only when you press “Look up again”</span>` : ''}
        </td>
        <td>${when(t.fetchedAt)}</td>
        <td>${srcLink(t.url)}</td>
      </tr>`,
    );
  if (s.blockscout.note) rows.push(html`<tr><td>Note</td><td colspan="3" class="muted">${s.blockscout.note}</td></tr>`);
  return html`<table class="simple ct-provtab">
    <thead><tr><th>Source</th><th>What it says</th><th>Read</th><th>From</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function securityTxtBlock(t) {
  if (!t) return '';
  const url = httpsUrl(t.url);
  return html`<div class="ct-sectxt">
    <b>security.txt</b> ${url ? html`<a href="${url}" target="_blank" rel="noopener noreferrer">${t.url}</a>` : t.domain} ${t.scope === 'contract' ? declaredBadge() : ''}
    · ${t.expires ? html`expires ${t.expires.slice(0, 10)}` : html`<span class="warn-text">no Expires</span>`}
    ${t.expired ? html`<span class="badge hot">expired</span>` : ''} ${t.canonicalMismatch ? html`<span class="badge warn">Canonical mismatch</span>` : ''}
    ${t.signed ? html`<span class="badge info" title="The signature is not verified">PGP-signed</span>` : ''}
    ${t.policy && httpsUrl(t.policy) ? html` · <a href="${httpsUrl(t.policy)}" target="_blank" rel="noopener noreferrer">policy</a>` : ''}
    ${t.encryption && httpsUrl(t.encryption) ? html` · <a href="${httpsUrl(t.encryption)}" target="_blank" rel="noopener noreferrer">encryption key</a>` : ''}
    ${t.issues?.length ? html`<ul>${t.issues.slice(0, 6).map((i) => html`<li>${i}</li>`)}</ul>` : ''}
  </div>`;
}

/** The registry entry for exactly this contract on its chain, if there is one. */
const exactEntry = (d) => d.sources.manual.find((m) => m.entry.kind === 'address' && m.entry.key === d.address && m.entry.chainId === d.chainId);

/** The registry keys this contract can be filed under, for the form's "Applies to". */
function choicesFor(d) {
  const s = d.sources.contract;
  const out = [{ kind: 'address', key: d.address, label: `This contract only (${short(d.address)})` }];
  if (s.implementation) out.push({ kind: 'implementation', key: s.implementation, label: `Every proxy or clone of its implementation ${short(s.implementation)}` });
  if (s.factory) out.push({ kind: 'factory', key: s.factory, label: `Every contract its factory ${short(s.factory)} created` });
  if (d.contacts.deployer) out.push({ kind: 'deployer', key: d.contacts.deployer, label: `Every contract its deployer ${short(d.contacts.deployer)} created` });
  if (s.codeHash) {
    const h = `0x${s.codeHash.replace(/^0x/, '')}`;
    out.push({ kind: 'code-hash', key: h, label: `Every contract with its code hash ${h.slice(0, 12)}…` });
  }
  return out;
}

/** What the automatic lookup can still add (a declared domain waits for "Look up again"). */
const autoTodo = (d) => (d?.contacts?.pending ?? []).filter((p) => p !== 'declared-security.txt');

/** The section's markup for one contacts answer. `note` is a line about a lookup in progress or refused. */
function body(d, note = '') {
  const chainId = Number(d.chainId);
  const c = d.contacts;
  const team = c.team;
  const pending = (c.pending ?? []).map((p) => PENDING_LABEL[p] ?? p);
  return html`<div class="ct-drawer">
    <div class="ct-teamline">
      ${team ? html`<b class="ct-teamname">${team.name}</b>` : html`<b class="ct-teamname faint">Team unknown</b>`} ${confBadge(c.confidence)}
      ${team ? html`<span class="muted small">from ${teamOrigin(team)}</span>` : ''}
    </div>
    ${c.related?.length ? html`<p class="small muted">Also involved: ${c.related.map((t, i) => html`${i ? ', ' : ''}<b>${t.name}</b> (${teamOrigin(t)})`)}</p>` : ''}
    ${c.contacts.length ? html`<ul class="ct-contacts">${c.contacts.map(contactItem)}</ul>` : ''}
    ${!c.reachable ? html`<p class="ct-none">No contact route known yet.</p>` : ''}
    ${pending.length ? html`<p class="small muted ct-pending">Not looked up yet: ${pending.join(', ')}.</p>` : ''}
    <p class="small muted ct-lookupnote" aria-live="polite">${note}</p>
    ${securityTxtBlock(c.securityTxt)}
    <dl class="kv tight">
      <dt>Deployer</dt>
      <dd>
        ${c.deployer ? ext(chainId, c.deployer) : html`<span class="faint">unknown</span>`}
        ${d.sources.creation?.clusterSize > 1 ? html`<span class="muted small"> · created ${d.sources.creation.clusterSize} looked-up contracts:</span> ${d.sources.creation.clusterSample.map((a) => html` ${link(chainId, a)}`)}` : ''}
      </dd>
      ${c.factory ? html`<dt>Factory</dt><dd>${link(chainId, c.factory)}</dd>` : ''}
      ${c.publicDeployer ? html`<dt>Created via</dt><dd>${ext(chainId, c.publicDeployer)} <span class="muted small">a public CREATE2 deployer: it names no team</span></dd>` : ''}
      ${c.labels?.length ? html`<dt>Labels</dt><dd class="ct-chips">${c.labels.map((l) => html`<span class="chip plain">${l}</span>`)}</dd>` : ''}
      <dt>Chain</dt>
      <dd>${chainName(chainId)}</dd>
    </dl>
    <details class="ct-prov">
      <summary>Sources and provenance</summary>
      ${provenance(d)}
    </details>
    <div class="row-actions">
      <button type="button" class="ghost" data-ct-refresh title="Looks everything up again, including the security.txt of a domain only this contract's own source names (a request that tells that domain someone looked)">Look up again</button>
      <button type="button" class="ghost" data-ct-add>${exactEntry(d) ? 'Edit its registry entry' : 'Add to the registry'}</button>
    </div>
    <div class="ct-formhost"></div>
  </div>`;
}

export async function renderSection(contract) {
  const chainId = Number(contract.chainId);
  const address = String(contract.address).toLowerCase();
  const d = await api(`/api/contacts/${chainId}/${address}`);
  loaded.set(keyOf(chainId, address), d);
  const auto = autoTodo(d).length && !lookupDenied && !autoLooked.has(keyOf(chainId, address));
  return body(d, auto ? html`<span class="spinner"></span>Looking up the missing sources…` : '');
}

export function afterSection(el, contract) {
  const chainId = Number(contract.chainId);
  const address = String(contract.address).toLowerCase();
  const key = keyOf(chainId, address);
  if (!loaded.get(key)) return;

  /** Replace the section's content with a fresh answer (the host and its click handler stay). */
  const show = (d, note = '') => {
    loaded.set(key, d);
    const box = $('.ct-drawer', el);
    if (!box || !el.isConnected) return;
    const tmp = document.createElement('div');
    setHTML(tmp, body(d, note));
    box.replaceWith(tmp.firstElementChild);
  };
  const lookup = async (opts) => {
    try {
      show(await api(`/api/contacts/${chainId}/${address}/lookup`, { method: 'POST', body: opts }));
      return true;
    } catch (err) {
      if (err?.status === 401 || err?.status === 403) lookupDenied = true;
      const note = err?.status === 403 ? 'Looking up missing sources needs the admin token (a write).' : `The lookup failed: ${err?.message ?? String(err)}`;
      show(loaded.get(key), note);
      return false;
    }
  };

  // Once per contract and page: look up what is missing (never a domain only this contract declares).
  if (autoTodo(loaded.get(key)).length && !lookupDenied && !autoLooked.has(key)) {
    autoLooked.add(key);
    void lookup({});
  }

  if (wired.has(el)) return;
  wired.add(el);
  const openForm = (entry) => {
    const d = loaded.get(key);
    const host = $('.ct-formhost', el);
    if (!d || !host) return;
    const choices = choicesFor(d);
    if (entry && !choices.some((c) => c.kind === entry.kind && c.key === entry.key)) choices.unshift({ kind: entry.kind, key: entry.key, label: `Its ${keyKindLabel(entry.kind)} ${short(entry.key)}` });
    setHTML(host, entryForm({ entry, choices, chainId }));
    const form = $('form', host);
    // A key that already has an entry on this chain: edit that entry instead of adding a duplicate.
    if (!entry)
      form.elements['ct-target']?.addEventListener('change', (e) => {
        const c = choices[Number(e.target.value)];
        const chain = Number(form.elements['ct-chain']?.value);
        const existing = d.sources.manual.find((m) => m.entry.kind === c?.kind && m.entry.key === c?.key && m.entry.chainId === chain);
        if (existing) {
          toast(`${c.label} already has a registry entry (#${existing.entry.id}); editing it`, { kind: 'info' });
          openForm(existing.entry);
        }
      });
    wireEntryForm(form, {
      choices,
      onDone: () => reloadDrawer(),
      onCancel: () => {
        setHTML(host, '');
        $('[data-ct-add]', el)?.focus();
      },
    });
  };
  el.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const d = loaded.get(key);
    const copy = t.closest('[data-copy]');
    if (copy) return copyAndToast(copy.dataset.copy ?? '', 'Copied');
    if (t.closest('[data-ct-add]')) return openForm(exactEntry(d)?.entry ?? null);
    const edit = t.closest('[data-ct-edit]');
    if (edit) {
      const m = d?.sources.manual.find((x) => String(x.entry.id) === edit.dataset.ctEdit);
      if (m) openForm(m.entry);
      return;
    }
    const refresh = t.closest('[data-ct-refresh]');
    if (refresh) {
      if (isBusy(refresh)) return;
      setBusy(refresh, true);
      refresh.textContent = 'Looking up…';
      const ok = await lookup({ refresh: true, declared: true });
      if (ok) toast('Contacts looked up again', { kind: 'ok' });
      $('[data-ct-refresh]', el)?.focus();
    }
  });
}
