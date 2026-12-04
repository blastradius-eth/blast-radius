// contacts (browser): the Contacts view (#/contacts), the manual registry: search, add, edit, delete, import, export.

import { $, api, chainBadge, dateTime, downloadText, explorerUrl, html, plural, relTime, replaceRoute, setHTML, short, toast } from '../../lib.js';
import { KEY_KINDS, chunkEntries, contactLink, isBusy, keyKindLabel, setBusy } from './shared.js';

/** Largest file the view imports (the CLI reads the same); it is sent in parts that fit the server's 256 KB body cap. */
const IMPORT_MAX_BYTES = 4 * 1024 * 1024;
import { entryForm, wireEntryForm } from './form.js';

const PAGE = 200;

/** The key as a link: a contract opens the drawer; a deployer account goes to the explorer; a code hash is text. */
function keyCell(e) {
  if (e.kind === 'code-hash') return html`<span title="${e.key}">${e.key.slice(0, 18)}…</span>`;
  if (e.kind === 'deployer') {
    const u = explorerUrl(e.chainId || 1, e.key);
    return u ? html`<a href="${u}" target="_blank" rel="noopener noreferrer" title="${e.key}">${short(e.key)} ↗</a>` : html`<span title="${e.key}">${short(e.key)}</span>`;
  }
  return html`<a href="#/contract/${e.chainId || 1}/${e.key}" title="${e.key}">${short(e.key)}</a>`;
}

export function renderRegistryView(el, params) {
  const S = { q: (params.query.get('q') ?? '').slice(0, 100), kind: params.query.get('kind') ?? '', entries: [], total: 0, gone: false, timer: null, armed: null };
  setHTML(
    el,
    html`<h1 class="page-title">Contacts</h1>
      <p class="lede">
        Who to notify about each contract. Blockscout tags, security.txt files, contacts declared in verified source and the deployer fill this in on their own; the
        registry below is what people add. An entry names a team for one contract or for a whole family (every clone of an implementation, everything a factory or
        an account deployed, every contract with a code hash), and every member inherits it. Contacts are shown as links only when they are https URLs or valid
        email addresses.
      </p>
      <div class="card ct-tools" role="search">
        <label class="field" for="ct-q"><span class="lbl">Search</span><input id="ct-q" type="text" inputmode="search" enterkeyhint="search" maxlength="100" placeholder="team, address, contact…" value="${S.q}" autocomplete="off" spellcheck="false" /></label>
        <label class="field" for="ct-kindf"
          ><span class="lbl">Applies to</span>
          <select id="ct-kindf">
            <option value="">Anything</option>
            ${KEY_KINDS.map((k) => html`<option value="${k.id}" ${S.kind === k.id ? html`selected` : ''}>${k.label}</option>`)}
          </select></label
        >
        <span class="spacer"></span>
        <button type="button" class="primary" data-ct-new>Add entry</button>
        <button type="button" class="ghost" data-ct-import>Import JSON…</button>
        <input type="file" id="ct-file" accept="application/json,.json" hidden />
        <button type="button" class="ghost" data-ct-export>Export JSON</button>
      </div>
      <div class="ct-formhost"></div>
      <div class="ct-importreport" aria-live="polite"></div>
      <p class="sr-only ct-status" role="status" aria-live="polite"></p>
      <div class="card ct-listwrap"><div class="ct-list"><p class="muted ct-empty"><span class="spinner"></span>Loading…</p></div></div>
      <p class="muted small ct-count"></p>`,
  );
  const listHost = $('.ct-list', el);
  const formHost = $('.ct-formhost', el);

  async function load() {
    const sp = new URLSearchParams({ limit: String(PAGE) });
    if (S.q) sp.set('q', S.q);
    if (S.kind) sp.set('kind', S.kind);
    let r;
    try {
      r = await api(`/api/contacts/registry?${sp}`);
    } catch (e) {
      if (!S.gone) setHTML(listHost, html`<p class="err">${e?.message ?? String(e)}</p>`);
      return;
    }
    if (S.gone) return;
    S.entries = r.entries;
    S.total = r.total;
    draw();
  }

  function draw() {
    setHTML(
      listHost,
      S.entries.length
        ? html`<table class="simple ct-table">
            <thead>
              <tr><th>Team</th><th>Applies to</th><th>Contacts</th><th>Updated</th><th><span class="sr-only">Actions</span></th></tr>
            </thead>
            <tbody>
              ${S.entries.map(
                (e) => html`<tr data-id="${e.id}">
                  <td><b>${e.team}</b>${e.website ? html`<div class="small">${contactLink({ kind: 'url', value: e.website })}</div>` : ''}${e.notes ? html`<div class="small muted">${e.notes.slice(0, 160)}</div>` : ''}</td>
                  <td class="ct-key">
                    <div>${keyKindLabel(e.kind)} ${e.chainId === 0 ? html`<span class="badge">every chain</span>` : chainBadge(e.chainId)}</div>
                    ${keyCell(e)}
                  </td>
                  <td>${e.contacts.length ? e.contacts.map((c) => html`<div class="small"><span class="ct-kind">${c.kind}</span> ${contactLink(c, { max: 48 })}</div>`) : html`<span class="faint">none</span>`}</td>
                  <td><span title="${dateTime(e.updatedAt)}">${relTime(e.updatedAt)}</span></td>
                  <td class="ct-acts">
                    <button type="button" class="ghost" data-ct-edit="${e.id}" aria-label="${`Edit ${e.team}`}">Edit</button>
                    <button type="button" class="ghost" data-ct-del="${e.id}" aria-label="${`Delete ${e.team}`}">Delete</button>
                  </td>
                </tr>`,
              )}
            </tbody>
          </table>`
        : html`<p class="ct-empty">${S.q || S.kind ? 'No entry matches.' : 'The registry is empty. Add an entry, or import a JSON file.'}</p>`,
    );
    setHTML($('.ct-count', el), S.total ? `${plural(S.total, 'entry', 'entries')}${S.total > S.entries.length ? `; showing the ${S.entries.length} most recently updated` : ''}` : '');
  }

  const syncUrl = () => {
    const sp = new URLSearchParams();
    if (S.q) sp.set('q', S.q);
    if (S.kind) sp.set('kind', S.kind);
    replaceRoute(`#/contacts${sp.toString() ? `?${sp}` : ''}`);
  };

  /** Say something short to screen readers (a change the list redraw does not announce). */
  const announce = (text) => {
    const st = $('.ct-status', el);
    if (!st) return;
    st.textContent = '';
    setTimeout(() => {
      if (st.isConnected) st.textContent = text;
    }, 50);
  };
  /** Focus a control of an entry's row once the list is redrawn, else the Add entry button. */
  const focusEntry = (id, what = 'edit') => {
    const target = id !== null && id !== undefined ? $(`[data-ct-${what}="${CSS.escape(String(id))}"]`, listHost) : null;
    (target ?? $('[data-ct-new]', el))?.focus();
  };

  function openForm(entry) {
    setHTML(formHost, entryForm({ entry }));
    wireEntryForm($('form', formHost), {
      // The form (and its focused button) goes away: focus the saved entry's Edit button, else Add entry.
      onDone: async (saved) => {
        setHTML(formHost, '');
        await load();
        if (!S.gone) focusEntry(saved?.id ?? entry?.id ?? null);
      },
      onCancel: () => {
        setHTML(formHost, '');
        $('[data-ct-new]', el)?.focus();
      },
    });
    formHost.scrollIntoView({ block: 'nearest' });
  }

  el.addEventListener('input', (e) => {
    if (e.target.id !== 'ct-q') return;
    clearTimeout(S.timer);
    S.timer = setTimeout(() => {
      S.q = e.target.value.trim().slice(0, 100);
      syncUrl();
      load();
    }, 250);
  });
  el.addEventListener('change', async (e) => {
    if (e.target.id === 'ct-kindf') {
      S.kind = e.target.value;
      syncUrl();
      load();
      return;
    }
    if (e.target.id === 'ct-file') {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      const report = $('.ct-importreport', el);
      if (file.size > IMPORT_MAX_BYTES) return setHTML(report, html`<p class="err">That file is larger than 4 MB; split it, or import it with the CLI (contacts import).</p>`);
      let data;
      try {
        data = JSON.parse(await file.text());
      } catch {
        return setHTML(report, html`<p class="err">${file.name} is not JSON.</p>`);
      }
      const entries = Array.isArray(data) ? data : Array.isArray(data?.entries) ? data.entries : null;
      if (!entries) return setHTML(report, html`<p class="err">${file.name} is not a registry export: send a list of entries, or an export file {"entries": [...]}.</p>`);
      // In parts that each fit the server's body cap; an import upserts by key, so a part sent twice changes nothing.
      const parts = chunkEntries(entries);
      const total = { created: 0, updated: 0, errors: [] };
      let offset = 0;
      try {
        for (const [i, part] of parts.entries()) {
          if (parts.length > 1) setHTML(report, html`<p class="muted"><span class="spinner"></span>Importing part ${i + 1} of ${parts.length}…</p>`);
          const r = await api('/api/contacts/import', { method: 'POST', body: { entries: part } });
          total.created += r.created;
          total.updated += r.updated;
          for (const x of r.errors) total.errors.push({ index: x.index + offset, errors: x.errors });
          offset += part.length;
        }
      } catch (err) {
        setHTML(
          report,
          html`<p class="err">${err?.message ?? String(err)}${offset ? html` (the first ${plural(offset, 'entry', 'entries')} were imported: ${total.created} added, ${total.updated} updated; importing the file again is safe)` : ''}</p>`,
        );
        if (offset) load();
        return;
      }
      setHTML(
        report,
        html`<div class="callout ${total.errors.length ? 'warn' : ''}">
          Imported ${file.name}: ${total.created} added, ${total.updated} updated${total.errors.length ? html`, ${total.errors.length} skipped:<ul>${total.errors.slice(0, 10).map((x) => html`<li>entry ${x.index}: ${x.errors.join('; ')}</li>`)}</ul>` : '.'}
        </div>`,
      );
      toast(`Imported ${total.created + total.updated} entries`, { kind: 'ok' });
      load();
    }
  });
  el.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    if (t.closest('[data-ct-new]')) return openForm(null);
    if (t.closest('[data-ct-import]')) return $('#ct-file', el)?.click();
    if (t.closest('[data-ct-export]')) {
      try {
        const data = await api('/api/contacts/export');
        // Compact, like the server's export: the view reads the file back in parts of at most 256 KB.
        downloadText(`blast-radius-contacts-${new Date().toISOString().slice(0, 10)}.json`, `${JSON.stringify(data)}\n`, 'application/json');
      } catch (err) {
        toast(err?.message ?? String(err), { kind: 'error' });
      }
      return;
    }
    const edit = t.closest('[data-ct-edit]');
    if (edit) {
      const entry = S.entries.find((x) => String(x.id) === edit.dataset.ctEdit);
      if (entry) openForm(entry);
      return;
    }
    const del = t.closest('[data-ct-del]');
    if (del) {
      if (isBusy(del)) return; // deleting already
      // Two presses: the first arms the button for 8 s, the second deletes.
      const disarm = (b) => {
        b.textContent = 'Delete';
        b.setAttribute('aria-label', b.dataset.label ?? 'Delete');
        b.classList.remove('ct-armed');
      };
      if (S.armed !== del) {
        if (S.armed) disarm(S.armed);
        S.armed = del;
        del.dataset.label ??= del.getAttribute('aria-label') ?? 'Delete';
        // The class styles the armed state (contacts.css), whatever the label says.
        del.classList.add('ct-armed');
        del.textContent = 'Press again to delete';
        del.setAttribute('aria-label', `Press again to ${del.dataset.label.replace(/^Delete\b/, 'delete')}`);
        setTimeout(() => {
          if (S.armed === del) {
            disarm(del);
            S.armed = null;
          }
        }, 8000);
        return;
      }
      S.armed = null;
      setBusy(del, true);
      // Where focus goes once the row is gone: the entry that takes its place (the next one, else the previous one),
      // remembered by id since the list is redrawn; else Add entry.
      const ids = S.entries.map((x) => String(x.id));
      const at = ids.indexOf(del.dataset.ctDel);
      const nextId = ids[at + 1] ?? ids[at - 1] ?? null;
      try {
        await api(`/api/contacts/registry/${encodeURIComponent(del.dataset.ctDel)}`, { method: 'DELETE' });
        toast('Entry deleted', { kind: 'ok' });
        await load();
        if (S.gone) return;
        announce('Entry deleted');
        focusEntry(nextId, 'del');
      } catch (err) {
        setBusy(del, false);
        // not armed any more: it reads Delete again, and the next press arms it
        disarm(del);
        toast(err?.message ?? String(err), { kind: 'error' });
      }
    }
  });

  load();
  return () => {
    S.gone = true;
    clearTimeout(S.timer);
  };
}
