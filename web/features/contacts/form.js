// contacts (browser): the manual registry entry form, shared by the drawer section and the Contacts view.

import { $, api, chains, html, setHTML, toast } from '../../lib.js';
import { CONTACT_KINDS, KEY_KINDS, contactLines, httpsUrl, isBusy, isEmail, parseContactLines, setBusy } from './shared.js';

const ALIASES = { mail: 'email', mailto: 'email', twitter: 'x', web: 'url', website: 'url' };

/** The same checks the server makes, so a typo is caught before a request is sent. */
function checkContacts(list) {
  const errors = [];
  list.forEach((c, i) => {
    c.kind = ALIASES[c.kind] ?? c.kind;
    const n = `Contact ${i + 1}`;
    if (!CONTACT_KINDS.includes(c.kind)) errors.push(`${n}: the kind must be one of ${CONTACT_KINDS.join(', ')}.`);
    else if (!c.value) errors.push(`${n}: give a value.`);
    else if (c.value.length > 300) errors.push(`${n}: at most 300 characters.`);
    else if (c.kind === 'email' && !isEmail(c.value.replace(/^mailto:/i, ''))) errors.push(`${n}: "${c.value.slice(0, 60)}" is not an email address.`);
    else if (['url', 'security-txt', 'immunefi'].includes(c.kind) && !httpsUrl(/^[a-z][a-z0-9+.-]*:/i.test(c.value) ? c.value : `https://${c.value}`)) errors.push(`${n}: ${c.kind} must be an https URL.`);
  });
  return errors;
}

let seq = 0;

/**
 * The form markup. `choices` (drawer): [{kind, key, label}] for the contract at hand; without it (view) the kind and
 * key are free inputs. `entry` prefills an edit.
 */
export function entryForm({ entry = null, choices = null, chainId = 1 } = {}) {
  const n = ++seq;
  const id = (s) => `ct-${s}-${n}`;
  const chainOpts = [{ id: 0, name: 'Every chain' }, ...chains().map((c) => ({ id: c.id, name: c.name }))];
  const chainSel = entry ? entry.chainId : chainId;
  const keyField = choices
    ? html`<label class="field wide" for="${id('target')}"
        ><span class="lbl">Applies to</span>
        <select id="${id('target')}" name="ct-target">
          ${choices.map(
            (c, i) =>
              html`<option value="${i}" ${(entry ? entry.kind === c.kind && entry.key === c.key : i === 0) ? html`selected` : ''}>${c.label}</option>`,
          )}
        </select></label
      >`
    : html`<label class="field" for="${id('kind')}"
          ><span class="lbl">Applies to</span>
          <select id="${id('kind')}" name="ct-kind">
            ${KEY_KINDS.map((k) => html`<option value="${k.id}" ${(entry?.kind ?? 'address') === k.id ? html`selected` : ''}>${k.label}</option>`)}
          </select></label
        >
        <label class="field" for="${id('key')}"
          ><span class="lbl">Address or code hash</span>
          <input id="${id('key')}" name="ct-key" class="mono" maxlength="66" spellcheck="false" autocomplete="off" placeholder="0x…" value="${entry?.key ?? ''}" required
        /></label>`;
  return html`<form class="ct-form" novalidate data-entry-id="${entry?.id ?? ''}">
    <h4>${entry ? `Edit registry entry #${entry.id}` : 'Add to the registry'}</h4>
    <div class="ct-grid">
      <label class="field" for="${id('team')}"
        ><span class="lbl">Team</span>
        <input id="${id('team')}" name="ct-team" maxlength="120" autocomplete="off" placeholder="e.g. Curve Finance" value="${entry?.team ?? ''}" required
      /></label>
      <label class="field" for="${id('chain')}"
        ><span class="lbl">Chain</span>
        <select id="${id('chain')}" name="ct-chain">
          ${chainOpts.map((c) => html`<option value="${c.id}" ${Number(chainSel) === c.id ? html`selected` : ''}>${c.name}</option>`)}
        </select></label
      >
      ${keyField}
      <label class="field wide" for="${id('website')}"
        ><span class="lbl">Website <small>https only</small></span>
        <input id="${id('website')}" name="ct-website" maxlength="200" autocomplete="off" placeholder="https://example.org" value="${entry?.website ?? ''}"
      /></label>
      <label class="field wide" for="${id('contacts')}"
        ><span class="lbl">Contacts <small>one per line, kind: value (${CONTACT_KINDS.join(', ')})</small></span>
        <textarea id="${id('contacts')}" name="ct-contacts" rows="4" maxlength="6000" spellcheck="false" placeholder="email: security@example.org&#10;immunefi: https://immunefi.com/bug-bounty/example/&#10;telegram: @example_security">${contactLines(entry?.contacts)}</textarea></label
      >
      <label class="field wide" for="${id('notes')}"
        ><span class="lbl">Notes</span>
        <textarea id="${id('notes')}" name="ct-notes" rows="2" maxlength="2000">${entry?.notes ?? ''}</textarea></label
      >
    </div>
    <div class="ct-errors" role="alert"></div>
    <div class="actions">
      <button type="submit" class="primary">${entry ? 'Save changes' : 'Add entry'}</button>
      <button type="button" class="ghost" data-ct-cancel>Cancel</button>
    </div>
  </form>`;
}

/** The request body from the form, or the problems found before sending it. */
export function readEntryForm(form, choices = null) {
  const v = (name) => form.elements[name]?.value ?? '';
  const errors = [];
  let kind;
  let key;
  if (choices) {
    const c = choices[Number(v('ct-target'))];
    kind = c?.kind;
    key = c?.key;
  } else {
    kind = v('ct-kind');
    key = v('ct-key').trim();
  }
  const team = v('ct-team').trim();
  if (!team) errors.push('Team is required.');
  if (!key) errors.push('Give the address (or code hash) the entry applies to.');
  const website = v('ct-website').trim();
  if (website && !httpsUrl(/^https?:\/\//i.test(website) ? website : `https://${website}`)) errors.push('Website must be an https URL.');
  const { contacts, errors: lineErrors } = parseContactLines(v('ct-contacts'));
  errors.push(...lineErrors, ...checkContacts(contacts));
  if (contacts.length > 20) errors.push('At most 20 contacts per entry.');
  if (!choices && kind && key && !(kind === 'code-hash' ? /^(0x)?[0-9a-fA-F]{64}$/.test(key) : /^0x[0-9a-fA-F]{40}$/.test(key)))
    errors.push(kind === 'code-hash' ? 'A code hash is 64 hex characters.' : 'An address is 0x followed by 40 hex characters.');
  return { body: { kind, key, chainId: Number(v('ct-chain')), team, website: website || null, contacts, notes: v('ct-notes') }, errors };
}

/**
 * Wire a mounted form: submit -> POST (new) or PUT (edit), errors shown in the form, onDone(entry) on success,
 * onCancel() for Cancel and Escape.
 */
export function wireEntryForm(form, { choices = null, onDone, onCancel }) {
  const errHost = $('.ct-errors', form);
  const showErrors = (list) => setHTML(errHost, list.length ? html`<div class="err">${list.map((e) => html`<div>${e}</div>`)}</div>` : '');
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel?.();
    }
  });
  form.querySelector('[data-ct-cancel]')?.addEventListener('click', () => onCancel?.());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { body, errors } = readEntryForm(form, choices);
    if (errors.length) return showErrors(errors);
    const id = form.dataset.entryId;
    const btn = form.querySelector('button[type="submit"]');
    if (isBusy(btn)) return; // saving already: a second press does nothing
    setBusy(btn, true);
    try {
      const r = await api(id ? `/api/contacts/registry/${encodeURIComponent(id)}` : '/api/contacts/registry', { method: id ? 'PUT' : 'POST', body });
      toast(id ? 'Registry entry saved' : 'Added to the registry', { kind: 'ok' });
      onDone?.(r.entry);
    } catch (err) {
      showErrors([err?.message ?? String(err)]);
    } finally {
      setBusy(btn, false);
    }
  });
  form.querySelector('input[name="ct-team"]')?.focus();
}
