// search-ux pages: saved searches (#/search-ux-saved), recent runs (#/search-ux-runs), the comparison of two runs
// (#/search-ux-compare/<a>/<b>) and query help (#/search-ux-help), plus the "Save search" dialog.
// Everything shown comes from the API and is attacker-controlled (labels, names, notes, queries): it is only ever
// interpolated into html`` templates, and links go through searchHref/contractHref, never raw strings.

import {
  $,
  $$,
  api,
  applyWidths,
  chainBadge,
  chainName,
  contractHref,
  copyAndToast,
  dateTime,
  html,
  idBreaks,
  matchBadge,
  nameBreaks,
  navigate,
  num,
  plural,
  relTime,
  searchHref,
  setHTML,
  short,
  toast,
  usd,
} from '../../lib.js';
import { SHORTCUTS, signedPct, signedUsd, waterfall } from './logic.js';
import { announce } from './shortcuts.js';

const RUN_ID = /^[0-9a-f]{16}$/;
/**
 * Mark a button busy while its work runs, without disabling it: a disabled button drops keyboard focus to the page
 * (the core's result actions do the same). Its handler ignores it while busy.
 */
function setBusy(b, on) {
  b.classList.toggle('busy', on);
  if (on) {
    b.setAttribute('aria-disabled', 'true');
    b.setAttribute('aria-busy', 'true');
  } else {
    b.removeAttribute('aria-disabled');
    b.removeAttribute('aria-busy');
  }
}
const isBusy = (b) => b?.getAttribute('aria-disabled') === 'true';
const err = (e) => html`<p class="err">${e?.message ?? String(e)}</p>`;
const loading = (what = 'Loading…') => html`<p class="muted"><span class="spinner"></span>${what}</p>`;
const blocksOf = (run) =>
  (run.chains ?? []).map((c) => {
    const b = run.blocks?.[String(c)];
    return html`<span class="sux-chainblock">${chainBadge(c)} ${b === null || b === undefined ? html`<span class="faint">not valued</span>` : num(b)}</span>`;
  });
const runTitle = (run) => run.label || run.summary || run.id;
/** A server summary drawn so it wraps between its parts: each " · " stays with the part before it (a line never starts
 *  with a dot), and a long name breaks at its camelCase joints, "|" and "/" (idBreaks). Text and labels stay plain. */
const summaryHtml = (t) => idBreaks(String(t ?? '').replaceAll(' · ', '\u00a0· '));

/* ------------------------------------------------------------------ run a search now */

/**
 * Run a search now and show what changed. The search view keeps the result it last showed for a query and shows it
 * again when a link opens the same query, so a link cannot re-run a search: this posts the query to POST /api/query
 * itself (the request the search form makes, so the core's checks, rate and cost limits apply), then opens the
 * comparison of the new run with `baseId` (the saved search's last run, or the run it was started from), or else with
 * the previous stored run of the same search. Resolves with { id, base } (base null for a search's first run), or
 * null when the button is still busy with an earlier press; a failure rejects with the server's message.
 */
async function runNow(query, { baseId = null, button = null, page = null } = {}) {
  if (isBusy(button)) return null; // already running from this button
  const label = button?.textContent ?? '';
  if (button) {
    setBusy(button, true);
    button.textContent = 'Running…';
  }
  announce('Running the search on the index as it is now. This can take a few seconds.');
  try {
    let res;
    try {
      res = await api('/api/query', { method: 'POST', body: query });
    } catch (e) {
      // The two refusals the search form has its own flow for: point there instead of a dead end.
      if (e?.status === 404 && (e.body?.unfetched === true || query?.sameCodeAs))
        throw new Error(`${e.message} Use “Open in search” and run it there to index the example first (it spends the server's Etherscan budget, so it asks).`);
      if (e?.status === 422 && e.body?.partial === true) throw new Error(`${e.message} Open it in search to narrow it, so every candidate can be checked.`);
      throw e;
    }
    const id = res?.commitment?.id;
    if (!RUN_ID.test(id ?? '')) throw new Error('The search ran, but the server stored no run to compare.');
    let base = baseId && RUN_ID.test(baseId) && baseId !== id ? baseId : null;
    let pending = 0;
    if (!base) {
      const r = await api(`/api/search-ux/runs/${id}`);
      base = r?.run?.prevId && RUN_ID.test(r.run.prevId) ? r.run.prevId : null;
      pending = Number(r?.pending) || 0;
    }
    const what = `${plural(res?.counts?.deployments ?? 0, 'deployment')}, ${usd(res?.totalUsd ?? 0)} at risk`;
    const stillHere = !page || page.isConnected;
    if (base && stillHere) navigate(`#/search-ux-compare/${base}/${id}`);
    else if (base) toast(`Run ${id} is stored (${what}). Recent runs compares it with the run before.`, { kind: 'ok', ms: 6000 });
    else
      toast(`Run ${id} is stored (${what}). It is this search's first stored run${pending ? ' (older runs are still being indexed)' : ''}: run it again later to see what changed.`, {
        kind: 'ok',
        ms: 7000,
      });
    return { id, base };
  } finally {
    if (button?.isConnected) {
      setBusy(button, false);
      button.textContent = label;
    }
  }
}

const RUN_NOW_TITLE = 'Run this search on the index as it is now, then see what changed since its last run';
const RUN_FIRST_TITLE = 'Run this search on the index as it is now (its first stored run)';

/**
 * A load-only link to the search view with this search (the core's searchHref(q, { run: false }), #/search?q=…&run=0):
 * the form is filled to refine it, and nothing runs (nor is valued) until the run button is pressed. A stored search
 * can take minutes to value (opening a saved 733-row search that ran at once took 306 s of valuations); Run now and Run
 * again run it on purpose. A tab that already shows that very result shows it.
 */
const openInSearch = (query, title = 'Open this search in the search view to refine it: nothing runs until you press Run') =>
  html`<a class="link" href="${searchHref(query ?? {}, { run: false })}" title="${title}">Open in search</a>`;

/* ------------------------------------------------------------------ save dialog */

let saveDialog = null;

/** Ask for a name (and notes, pin) and save `query`. Resolves with the saved search, or null when cancelled. */
export function openSaveDialog({ query, name = '', lastRunId = null, title = 'Save this search' }) {
  saveDialog?.remove();
  const d = document.createElement('dialog');
  d.className = 'sux-dialog';
  d.setAttribute('aria-labelledby', 'search-ux-save-title');
  setHTML(
    d,
    html`<form method="dialog" class="sux-saveform" novalidate>
      <div class="sux-dhead">
        <h2 id="search-ux-save-title">${title}</h2>
        <button type="button" class="icon-btn" data-cancel aria-label="Cancel">✕</button>
      </div>
      <label class="field"><span class="lbl">Name</span><input name="search-ux-name" maxlength="120" required spellcheck="false" /></label>
      <label class="field"><span class="lbl">Notes <small>optional, for the team</small></span><textarea name="search-ux-notes" rows="3" maxlength="2000"></textarea></label>
      <label class="check"><input type="checkbox" name="search-ux-pinned" /> Pin to the top of Saved searches</label>
      <p class="hint sux-saveq"></p>
      <div class="sux-formerr" role="alert"></div>
      <div class="row-actions">
        <button type="submit" class="primary">Save</button>
        <button type="button" class="ghost" data-cancel>Cancel</button>
      </div>
    </form>`,
  );
  const f = d.querySelector('form');
  f.elements['search-ux-name'].value = String(name ?? '').slice(0, 120);
  setHTML(d.querySelector('.sux-saveq'), html`Saves the bug signature, chains and block; running it later searches the index as it is then.`);
  document.body.append(d);
  saveDialog = d;
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (d.open) d.close();
      d.remove();
      resolve(v);
    };
    d.addEventListener('close', () => finish(null));
    d.addEventListener('click', (e) => {
      if (e.target === d || (e.target instanceof Element && e.target.closest('[data-cancel]'))) finish(null);
    });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = f.querySelector('button[type="submit"]');
      const errBox = d.querySelector('.sux-formerr');
      const nm = f.elements['search-ux-name'].value.trim();
      if (isBusy(btn)) return;
      if (!nm) {
        setHTML(errBox, html`<p class="err">Give the search a name.</p>`);
        f.elements['search-ux-name'].focus();
        return;
      }
      setBusy(btn, true);
      try {
        const body = { name: nm, query, notes: f.elements['search-ux-notes'].value, pinned: f.elements['search-ux-pinned'].checked };
        if (lastRunId && RUN_ID.test(lastRunId)) body.lastRunId = lastRunId;
        const { saved } = await api('/api/search-ux/saved', { method: 'POST', body });
        toast(`Saved as “${saved.name}”`, { kind: 'ok' });
        finish(saved);
      } catch (e2) {
        setBusy(btn, false);
        setHTML(errBox, err(e2));
        f.elements['search-ux-name'].focus();
      }
    });
    d.showModal();
    f.elements['search-ux-name'].focus();
    f.elements['search-ux-name'].select();
  });
}

/* ------------------------------------------------------------------ saved searches */

export async function renderSaved(el) {
  setHTML(
    el,
    html`<h1 class="page-title">Saved searches</h1>
      <p class="lede">
        Bug signatures you run again and again. Each one remembers its last run, so you can see what changed since then. Save one from the results of any search
        (“Save search”), or from <a href="#/search-ux-runs">Recent runs</a>.
      </p>
      <div class="sux-saved">${loading()}</div>
      <p class="hint">
        Keyboard: <kbd>j</kbd>/<kbd>k</kbd> move, <kbd>o</kbd> runs the search now and shows what changed since its last run, <kbd>?</kbd> lists every shortcut.
        <a href="#/search-ux-help">Query help</a>
      </p>`,
  );
  const host = $('.sux-saved', el);
  let list = [];
  let pending = 0;
  const draw = () => {
    if (!host.isConnected) return;
    if (!list.length) {
      setHTML(host, html`<div class="card empty">No saved searches yet. Run a search, then press “Save search” above its results.</div>`);
      return;
    }
    setHTML(
      host,
      html`${pending
          ? html`<p class="callout sux-filter" role="status">
              ${plural(pending, 'stored run')} still being indexed: a last run among them shows its details in a moment.
            </p>`
          : ''}<div class="card sux-tablecard">
        <div class="tablewrap">
          <table class="simple sux-table">
            <thead>
              <tr>
                <th scope="col"><span class="sr-only">Pinned</span></th>
                <th scope="col">Name</th>
                <th scope="col">Search</th>
                <th scope="col">Last run</th>
                <th scope="col"><span class="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              ${list.map((s) => savedRow(s))}
            </tbody>
          </table>
        </div>
      </div>`,
    );
  };
  try {
    ({ saved: list, pending = 0 } = await api('/api/search-ux/saved'));
  } catch (e) {
    if (host.isConnected) setHTML(host, err(e));
    return;
  }
  draw();

  const byId = (id) => list.find((s) => String(s.id) === String(id));
  const replace = (s) => {
    list = list.map((x) => (x.id === s.id ? s : x)).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || b.id - a.id);
    draw();
  };
  host.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    const b = t?.closest('button[data-act]');
    if (!b) return;
    const row = b.closest('[data-id]');
    const s = byId(row?.dataset.id);
    if (!s) return;
    const act = b.dataset.act;
    try {
      if (act === 'run') {
        const ran = await runNow(s.query, { baseId: s.lastRunId, button: b, page: host });
        if (ran && !ran.base && host.isConnected) {
          // The first run of this search: show it as the last run here (the comparison opens from the next one).
          const { saved } = await api(`/api/search-ux/saved/${s.id}`);
          replace(saved);
          $(`[data-id="${saved.id}"] button[data-act="run"]`, host)?.focus();
        }
      } else if (act === 'pin') {
        const { saved } = await api(`/api/search-ux/saved/${s.id}`, { method: 'PATCH', body: { pinned: !s.pinned } });
        replace(saved);
        announce(saved.pinned ? `Pinned ${saved.name}` : `Unpinned ${saved.name}`);
        $(`[data-id="${saved.id}"] button[data-act="pin"]`, host)?.focus();
      } else if (act === 'edit') {
        const cell = $('.sux-namecell', row);
        setHTML(
          cell,
          html`<form class="sux-inline" data-edit="${s.id}">
            <label class="sr-only" for="search-ux-rename-${s.id}">Name</label>
            <input id="search-ux-rename-${s.id}" name="search-ux-rename" maxlength="120" spellcheck="false" />
            <label class="sr-only" for="search-ux-notes-${s.id}">Notes</label>
            <textarea id="search-ux-notes-${s.id}" name="search-ux-notes" rows="2" maxlength="2000" placeholder="Notes"></textarea>
            <div class="row-actions"><button type="submit" class="ghost">Save</button><button type="button" class="link" data-act="cancel">Cancel</button></div>
            <div class="sux-formerr" role="alert"></div>
          </form>`,
        );
        const form = $('form', cell);
        form.elements['search-ux-rename'].value = s.name;
        form.elements['search-ux-notes'].value = s.notes;
        form.elements['search-ux-rename'].focus();
        form.elements['search-ux-rename'].select();
        form.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            draw();
            $(`[data-id="${s.id}"] button[data-act="edit"]`, host)?.focus();
          }
        });
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          try {
            const { saved } = await api(`/api/search-ux/saved/${s.id}`, { method: 'PATCH', body: { name: form.elements['search-ux-rename'].value, notes: form.elements['search-ux-notes'].value } });
            replace(saved);
            announce(`Saved ${saved.name}`);
            $(`[data-id="${saved.id}"] button[data-act="edit"]`, host)?.focus();
          } catch (e2) {
            setHTML($('.sux-formerr', form), err(e2));
          }
        });
      } else if (act === 'cancel') {
        draw();
      } else if (act === 'delete') {
        const cell = $('.sux-actcell', row);
        setHTML(
          cell,
          html`<span class="sux-confirm" role="group" aria-label="${`Delete ${s.name}?`}"
            >Delete? <button type="button" class="ghost sux-danger" data-act="really-delete">Delete</button>
            <button type="button" class="link" data-act="cancel">Keep</button></span
          >`,
        );
        $('[data-act="really-delete"]', cell)?.focus();
      } else if (act === 'really-delete') {
        const at = list.findIndex((x) => x.id === s.id);
        await api(`/api/search-ux/saved/${s.id}`, { method: 'DELETE' });
        list = list.filter((x) => x.id !== s.id);
        draw();
        toast(`Deleted “${s.name}”`, { kind: 'ok' });
        announce(`Deleted ${s.name}`);
        // Keep the keyboard where it was: on the row that took its place, or the last one.
        const rows = $$('tr[data-id]', host);
        rows[Math.min(at, rows.length - 1)]?.focus();
      }
    } catch (e2) {
      toast(e2?.message ?? String(e2), { kind: 'error' });
    }
  });
}

function savedRow(s) {
  const lr = s.lastRun;
  return html`<tr data-id="${s.id}" data-sux-row tabindex="0" data-sux-label="${`${s.name}: ${s.summary}`}" class="${s.pinned ? 'sux-pinned' : ''}">
    <td class="sux-pincell">
      <button type="button" class="icon-btn sux-pin" data-act="pin" aria-pressed="${s.pinned ? 'true' : 'false'}" title="${s.pinned ? 'Unpin' : 'Pin to the top'}"
        >${s.pinned ? '★' : '☆'}<span class="sr-only">${s.pinned ? `Unpin ${s.name}` : `Pin ${s.name}`}</span></button
      >
    </td>
    <td class="sux-namecell">
      <span class="name">${nameBreaks(s.name)}</span>
      ${s.notes ? html`<div class="sux-notes">${s.notes}</div>` : ''}
      <div class="faint small">saved ${relTime(s.createdAt)}${s.updatedAt !== s.createdAt ? html` · edited ${relTime(s.updatedAt)}` : ''}</div>
    </td>
    <td class="sux-sumcell"><span class="mono small">${summaryHtml(s.summary)}</span></td>
    <td class="sux-lastcell">
      ${lr
        ? html`<span title="${dateTime(lr.createdAt)}">${relTime(lr.createdAt)}</span> · <b>${usd(lr.totalUsd)}</b>
            <div class="faint small">${plural(lr.counts?.deployments ?? 0, 'deployment')} · <span class="mono">${lr.id}</span></div>
            <a class="link small" href="#/search-ux-runs?sameAs=${lr.id}">every run of it</a>`
        : s.lastRunId && RUN_ID.test(s.lastRunId)
          ? html`<span class="mono small">${s.lastRunId}</span><div class="faint small">details still being indexed</div>`
          : html`<span class="faint">not run yet</span>`}
    </td>
    <td class="sux-actcell">
      <div class="row-actions">
        <button type="button" class="ghost" data-act="run" data-sux-open title="${s.lastRunId ? RUN_NOW_TITLE : RUN_FIRST_TITLE}">Run now</button>
        ${openInSearch(s.query)}
        <button type="button" class="ghost" data-act="edit">Rename / notes</button>
        <button type="button" class="ghost" data-act="delete">Delete</button>
      </div>
    </td>
  </tr>`;
}

/* ------------------------------------------------------------------ recent runs */

export async function renderRuns(el, params) {
  const sameAs = params.query.get('sameAs');
  const filter = RUN_ID.test(sameAs ?? '') ? sameAs : null;
  const picked = new Set();
  let runs = [];
  let next = null;
  let pending = 0;
  setHTML(
    el,
    html`<h1 class="page-title">Recent runs</h1>
      <p class="lede">
        Every search is stored with its list hash. Pick two runs to see what changed between them: what was patched or drained, what is new. Runs of the same
        search link to the one before.
      </p>
      ${filter
        ? html`<p class="callout sux-filter">Showing runs of the same search as <span class="mono">${filter}</span>. <a href="#/search-ux-runs">Show every run</a></p>`
        : ''}
      <div class="sux-pending" role="status"></div>
      <div class="card sux-tablecard">
        <div class="toolbar">
          <span class="muted sux-pickhint" aria-live="polite">Pick two runs to compare.</span>
          <div class="tactions">
            <button type="button" class="ghost" data-act="clear" disabled>Clear</button>
            <button type="button" class="primary sux-cmpbtn" data-act="compare" disabled>Compare</button>
          </div>
        </div>
        <div class="sux-runs">${loading()}</div>
        <div class="tfoot"><span class="muted sux-count"></span><button type="button" class="ghost" data-act="more" hidden>Load more</button></div>
      </div>
      <p class="hint">
        Keyboard: <kbd>j</kbd>/<kbd>k</kbd> move, <kbd>x</kbd> picks a run, <kbd>o</kbd> compares it with the run before. <kbd>?</kbd> lists every shortcut. <i>Run again</i>
        runs a search on the index as it is now and compares the new list with that run.
      </p>`,
  );
  const host = $('.sux-runs', el);
  const sync = () => {
    const n = picked.size;
    $('[data-act="compare"]', el).disabled = n !== 2;
    $('[data-act="clear"]', el).disabled = n === 0;
    setHTML($('.sux-pickhint', el), n === 2 ? 'Two runs picked: Compare shows what changed from the older to the newer.' : n === 1 ? 'Pick one more run.' : 'Pick two runs to compare.');
    for (const cb of $$('input[data-pick]', host)) {
      cb.checked = picked.has(cb.dataset.pick);
      cb.closest('tr')?.classList.toggle('selected', cb.checked);
    }
  };
  const draw = () => {
    if (!host.isConnected) return;
    setHTML(
      host,
      runs.length
        ? html`<div class="tablewrap">
            <table class="simple sux-table">
              <thead>
                <tr>
                  <th scope="col"><span class="sr-only">Pick</span></th>
                  <th scope="col">When</th>
                  <th scope="col">Search</th>
                  <th scope="col">Chains and blocks</th>
                  <th scope="col" class="num">Deployments</th>
                  <th scope="col" class="num">Value at risk</th>
                  <th scope="col"><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                ${runs.map((r) => runRow(r))}
              </tbody>
            </table>
          </div>`
        : html`<div class="empty">No runs stored yet. Every search you run is stored here with its list hash.</div>`,
    );
    setHTML($('.sux-count', el), runs.length ? `${plural(runs.length, 'run')} shown` : '');
    $('[data-act="more"]', el).hidden = !next;
    setHTML(
      $('.sux-pending', el),
      pending
        ? html`<p class="callout sux-filter">
            Indexing ${plural(pending, 'older stored run')}: they appear here as the indexer reaches them (after an install or an upgrade, every stored run is
            read once). <button type="button" class="link" data-act="reload">Refresh</button>
          </p>`
        : '',
    );
    sync();
  };
  const fetchPage = async () => {
    const qs = new URLSearchParams({ limit: '50' });
    if (next) qs.set('before', next);
    if (filter) qs.set('sameAs', filter);
    const r = await api(`/api/search-ux/runs?${qs}`);
    runs = runs.concat(r.runs ?? []);
    next = r.next ?? null;
    pending = Number(r.pending) || 0;
  };
  try {
    await fetchPage();
  } catch (e) {
    if (host.isConnected) setHTML(host, err(e));
    return;
  }
  draw();

  el.addEventListener('change', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLInputElement) || !t.dataset.pick) return;
    if (t.checked) {
      if (picked.size >= 2) {
        // Keep the newest pick and the one before it.
        const first = [...picked][0];
        picked.delete(first);
      }
      picked.add(t.dataset.pick);
    } else picked.delete(t.dataset.pick);
    sync();
  });
  el.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    const b = t?.closest('button[data-act]');
    if (!b) return;
    if (b.dataset.act === 'clear') {
      picked.clear();
      sync();
    } else if (b.dataset.act === 'compare') {
      const [x, y] = [...picked].map((id) => runs.find((r) => r.id === id)).filter(Boolean);
      if (!x || !y) return;
      const [a, bb] = x.createdAt <= y.createdAt ? [x, y] : [y, x];
      navigate(`#/search-ux-compare/${a.id}/${bb.id}`);
    } else if (b.dataset.act === 'more' || b.dataset.act === 'reload') {
      const reload = b.dataset.act === 'reload';
      if (isBusy(b)) return;
      setBusy(b, true);
      try {
        if (reload) {
          runs = [];
          next = null;
          picked.clear();
        }
        await fetchPage();
        draw();
        // The Refresh button is redrawn (or gone when indexing finished): keep the keyboard on the page.
        if (reload) ($('.sux-pending button', el) ?? $('tr[data-run]', host))?.focus();
      } catch (e2) {
        toast(e2?.message ?? String(e2), { kind: 'error' });
      } finally {
        if (b.isConnected) setBusy(b, false);
      }
    } else if (b.dataset.act === 'run') {
      const r = runs.find((x) => x.id === b.closest('[data-run]')?.dataset.run);
      if (!r) return;
      try {
        await runNow(r.query ?? {}, { baseId: r.id, button: b, page: el });
      } catch (e2) {
        toast(e2?.message ?? String(e2), { kind: 'error' });
      }
    } else if (b.dataset.act === 'save') {
      const r = runs.find((x) => x.id === b.closest('[data-run]')?.dataset.run);
      if (r) await openSaveDialog({ query: r.query, name: r.label ?? '', lastRunId: r.id, title: 'Save the search behind this run' });
    }
  });
}

function runRow(r) {
  const c = r.counts ?? {};
  const prev = r.prevId && RUN_ID.test(r.prevId) ? r.prevId : null;
  return html`<tr data-run="${r.id}" data-sux-row tabindex="0" data-sux-label="${`${runTitle(r)}, ${relTime(r.createdAt)}, ${usd(r.totalUsd)}`}">
    <td class="sel"><input type="checkbox" data-pick="${r.id}" aria-label="${`Pick the run ${r.id} (${runTitle(r)}) to compare`}" /></td>
    <td><span title="${dateTime(r.createdAt)}">${relTime(r.createdAt)}</span><div class="mono faint small">${r.id}</div></td>
    <td class="sux-sumcell">
      ${r.label ? html`<span class="name">${r.label}</span>` : ''}<span class="mono small ${r.label ? 'faint' : ''}">${summaryHtml(r.summary)}</span>
      ${r.partial ? html`<span class="badge warn" title="This list may be missing matches: a condition or scan could not check every candidate">partial</span>` : ''}
    </td>
    <td>${blocksOf(r)}</td>
    <td class="num">${num(c.deployments)}${(c.returned ?? 0) < (c.deployments ?? 0) ? html`<div class="faint small">top ${num(c.returned)} kept</div>` : ''}</td>
    <td class="num"><b>${usd(r.totalUsd)}</b><div class="faint small">${num(c.withValue)} hold value</div></td>
    <td>
      <div class="row-actions">
        ${prev
          ? html`<a class="ghost" href="#/search-ux-compare/${prev}/${r.id}" data-sux-open title="What changed since the previous run of this search">vs previous</a>`
          : html`<span class="faint small" title="No earlier run of this search is stored">first run</span>`}
        <button type="button" class="ghost" data-act="run" title="Run this search on the index as it is now and compare the new list with this run">Run again</button>
        ${openInSearch(r.query)}
        <button type="button" class="ghost" data-act="save">Save</button>
        <a class="link small" href="/api/commitments/${r.id}.csv" download>CSV</a>
        <a class="link small" href="#/search-ux-runs?sameAs=${r.id}">same search</a>
      </div>
    </td>
  </tr>`;
}

/* ------------------------------------------------------------------ compare */

const SHOW = 100;

export async function renderCompare(el, params) {
  const [a, b] = params.rest;
  if (!RUN_ID.test(a ?? '') || !RUN_ID.test(b ?? '')) {
    setHTML(
      el,
      html`<h1 class="page-title">Compare runs</h1>
        <div class="card empty">A comparison link looks like <code>#/search-ux-compare/&lt;run id&gt;/&lt;run id&gt;</code>. Pick two runs in <a href="#/search-ux-runs">Recent runs</a>.</div>`,
    );
    return;
  }
  const q = params.query;
  const th = { minUsd: q.get('minUsd') ?? '', minPct: q.get('minPct') ?? '', minRank: q.get('minRank') ?? '' };
  const qs = () => {
    const p = new URLSearchParams({ a, b, limit: '1000' });
    for (const [k, v] of Object.entries(th)) if (v !== '') p.set(k, v);
    return p;
  };
  setHTML(
    el,
    html`<h1 class="page-title">What changed between two runs</h1>
      <p class="lede">Rows are matched by chain and address. A: <span class="mono">${a}</span> (before) · B: <span class="mono">${b}</span> (after).</p>
      <div class="sux-cmp">${loading('Comparing the two lists…')}</div>`,
  );
  const host = $('.sux-cmp', el);
  let r;
  try {
    r = await api(`/api/search-ux/compare?${qs()}`);
  } catch (e) {
    if (host.isConnected) setHTML(host, html`${err(e)}<p><a href="#/search-ux-runs">Back to Recent runs</a></p>`);
    return;
  }
  if (!host.isConnected) return;
  const t = r.totals;
  const c = r.counts;
  const steps = waterfall(t);
  /** Rows whose difference is one run's valuation coverage, at the same block (listed apart). */
  const coverageRows = (c.valuedOnlyInB ?? 0) + (c.valuedOnlyInA ?? 0);
  const csvHref = `/api/search-ux/compare.csv?${(() => {
    const p = qs();
    p.delete('limit');
    return p;
  })()}`;
  setHTML(
    host,
    html`<div class="sux-sides">
        ${sideCard('A · before', r.a, r.coverage?.a)} ${sideCard('B · after', r.b, r.coverage?.b)}
      </div>
      <div class="card summary">
        <div class="stats sux-stats ${coverageRows ? 'sux-six' : ''}">
          <div class="stat"><span class="k">Value change</span><span class="v ${t.deltaUsd < 0 ? 'sux-down' : 'sux-up'}">${signedUsd(t.deltaUsd, usd)}</span><span class="s">${usd(t.aUsd)} → ${usd(t.bUsd)} in the two lists</span></div>
          <div class="stat"><span class="k">Lost ≥ ${r.thresholds.drainPct}%</span><span class="v ${c.drained ? 'sux-down' : ''}">${num(c.drained)}</span><span class="s">${usd(t.drainedUsd)} gone from rows in both lists</span></div>
          <div class="stat"><span class="k">New in B</span><span class="v">${num(c.added)}</span><span class="s">${usd(t.addedUsd)} at risk</span></div>
          <div class="stat"><span class="k">Gone from B</span><span class="v">${num(c.removed)}</span><span class="s">held ${usd(t.removedUsd)} in A</span></div>
          <div class="stat"><span class="k">Changed</span><span class="v">${num(c.changed)}</span><span class="s">${num(c.unchanged)} unchanged of ${num(c.common)} in both</span></div>
          ${coverageRows
            ? html`<div class="stat">
                <span class="k">Valued in one run only</span><span class="v">${num(coverageRows)}</span
                ><span class="s">${c.valuedOnlyInB ? `${num(c.valuedOnlyInB)} only in B (${signedUsd(t.valuedOnlyInBUsd ?? 0, usd)})` : ''}${c.valuedOnlyInB && c.valuedOnlyInA ? ' · ' : ''}${c.valuedOnlyInA ? `${num(c.valuedOnlyInA)} only in A` : ''}: not a change on chain</span>
              </div>`
            : ''}
        </div>
        ${r.notes?.length ? html`<div class="callout warn" role="note"><b>${r.notes.length === 1 ? 'Note' : 'Notes'}</b><ul>${r.notes.map((n) => html`<li>${n}</li>`)}</ul></div>` : ''}
        <div class="sux-fall" role="img" aria-label="${`Value at risk went from ${usd(t.aUsd)} to ${usd(t.bUsd)}: ${usd(t.removedUsd)} in rows no longer listed, ${usd(t.commonLostUsd)} lost and ${usd(t.commonGainedUsd)} gained by rows in both, ${usd(t.addedUsd)} in new rows${coverageRows ? `, ${usd(t.valuedOnlyInBUsd ?? 0)} valued only in B and ${usd(t.valuedOnlyInAUsd ?? 0)} only in A` : ''}.`}">
          ${steps.map(
            (s) => html`<div class="sux-step sux-${s.kind}">
              <span class="sux-steplbl">${s.label}</span>
              <span class="sux-track"><span class="sux-bar ${s.width > 0 ? '' : 'sux-zero'}" data-off="${s.offset}" data-w="${s.width}"></span></span>
              <span class="sux-stepval">${s.kind === 'total' ? usd(s.usd) : signedUsd(s.usd, usd)}</span>
            </div>`,
          )}
        </div>
        <form class="sux-thresholds" aria-label="When does a row count as changed?">
          <span class="muted small">A row in both lists counts as changed when its value moved by at least</span>
          <label class="mini">$ <input name="minUsd" inputmode="decimal" size="8" value="${th.minUsd || String(r.thresholds.minUsd)}" aria-label="Minimum change in dollars" /></label>
          <label class="mini">and <input name="minPct" inputmode="decimal" size="4" value="${th.minPct || String(r.thresholds.minPct)}" aria-label="Minimum change in percent" /> %</label>
          <label class="mini">or moved <input name="minRank" inputmode="numeric" size="4" value="${th.minRank || String(r.thresholds.minRank)}" aria-label="Minimum rank move (0: off)" /> places</label>
          <button type="submit" class="ghost">Apply</button>
          <span class="spacer"></span>
          <a class="ghost" href="${csvHref}" download>Download the diff (CSV)</a>
          <a class="ghost" href="#/search-ux-compare/${b}/${a}">Swap A and B</a>
        </form>
      </div>
      ${section('drained', `Lost at least ${r.thresholds.drainPct}% of their value`, r.drained, c.drained, r.more.drained, 'Rows in both lists whose value fell the most: patched, drained or emptied since A.')}
      ${section('added', 'New in B', r.added, c.added, r.more.added, 'Deployments in B that A did not list: new deployments, newly indexed code, or rows that crossed the list cut.')}
      ${section('removed', 'Gone from B', r.removed, c.removed, r.more.removed, 'Deployments A listed that B does not.')}
      ${section('changed', 'Changed', r.changed, c.changed, r.more.changed, 'Rows in both lists whose value (or rank) moved past the thresholds above, largest move first.')}
      ${section(
        'valuedOnlyInB',
        'Valued only in B',
        r.valuedOnlyInB ?? [],
        c.valuedOnlyInB ?? 0,
        r.more.valuedOnlyInB,
        'Both runs are valued at the same block, and A did not value these rows (fully): what B shows on top is what A left out, not a change on chain. Rows only B lists were below A’s cut for that reason.',
      )}
      ${section(
        'valuedOnlyInA',
        'Valued only in A',
        r.valuedOnlyInA ?? [],
        c.valuedOnlyInA ?? 0,
        r.more.valuedOnlyInA,
        'Both runs are valued at the same block, and B did not value these rows (fully): what A shows on top is what B left out.',
      )}`,
  );
  for (const bar of $$('.sux-bar', host)) bar.style.marginLeft = `${Math.max(0, Math.min(100, Number(bar.dataset.off) || 0))}%`;
  applyWidths(host);
  announce(
    `${num(c.added)} new, ${num(c.removed)} gone, ${num(c.changed)} changed, ${num(c.drained)} lost at least ${r.thresholds.drainPct}% of their value${coverageRows ? `, ${num(coverageRows)} valued in one run only` : ''}.`,
  );

  $('.sux-thresholds', host).addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const p = new URLSearchParams();
    for (const k of ['minUsd', 'minPct', 'minRank']) {
      const v = String(f.elements[k].value).trim().replace(/[$,_\s]/g, '');
      if (v !== '' && !/^\d+(\.\d+)?$/.test(v)) {
        f.elements[k].setAttribute('aria-invalid', 'true');
        toast(`${k}: enter a number`, { kind: 'error' });
        return;
      }
      if (v !== '') p.set(k, v);
    }
    navigate(`#/search-ux-compare/${a}/${b}${p.toString() ? `?${p}` : ''}`);
  });
  host.addEventListener('click', async (e) => {
    const rb = e.target instanceof Element ? e.target.closest('button[data-act="run"][data-run]') : null;
    if (rb) {
      const side = [r.a, r.b].find((x) => x.id === rb.dataset.run);
      if (!side) return;
      try {
        await runNow(side.query ?? {}, { baseId: side.id, button: rb, page: host });
      } catch (e2) {
        toast(e2?.message ?? String(e2), { kind: 'error' });
      }
      return;
    }
    const t2 = e.target instanceof Element ? e.target.closest('button[data-showall]') : null;
    if (!t2) return;
    const id = t2.dataset.showall;
    const list = { drained: r.drained, added: r.added, removed: r.removed, changed: r.changed, valuedOnlyInB: r.valuedOnlyInB, valuedOnlyInA: r.valuedOnlyInA }[id] ?? [];
    const tbody = $(`[data-sec="${id}"] tbody`, host);
    setHTML(tbody, html`${list.map((x) => diffRow(x, id))}`);
    t2.remove();
    announce(`Showing all ${list.length} rows`);
  });
}

function sideCard(title, run, coverage) {
  return html`<div class="card sux-side">
    <div class="sux-sidehead"><b>${title}</b><span class="faint" title="${dateTime(run.createdAt)}">${relTime(run.createdAt)}</span></div>
    <div class="name">
      ${summaryHtml(runTitle(run))}${run.partial ? html` <span class="badge warn" title="This list may be missing matches">partial</span>` : ''}${coverage?.incomplete
        ? html` <span class="badge warn" title="${coverage.notes?.[0] ?? 'Some values were left out of this run: running the search again looks them up'}">not fully valued</span>`
        : ''}
    </div>
    ${run.label ? html`<div class="mono small faint">${summaryHtml(run.summary)}</div>` : ''}
    <div class="small">${blocksOf(run)}</div>
    <div class="small muted">
      ${plural(run.counts?.returned ?? 0, 'row')} listed of ${num(run.counts?.deployments)} deployments · ${usd(run.totalUsd)} at risk${run.truncated ? html` · <span class="warn-text">list cut at its row limit</span>` : ''}
    </div>
    <div class="row-actions small">
      <span class="mono faint" title="${run.listHash}">${run.id}</span>
      <a class="link" href="/api/commitments/${run.id}.csv" download>CSV</a>
      <button type="button" class="link" data-act="run" data-run="${run.id}" title="Run this search on the index as it is now and compare the new list with this run">Run again</button>
      ${openInSearch(run.query)}
    </div>
  </div>`;
}

function section(id, title, rows, total, more, hint) {
  if (!total) return '';
  const shown = rows.slice(0, SHOW);
  return html`<section class="card sux-sec" data-sec="${id}" aria-labelledby="search-ux-sec-${id}">
    <div class="sux-sechead">
      <h2 id="search-ux-sec-${id}">${title} <span class="faint">${num(total)}</span></h2>
      <p class="hint">${hint}</p>
    </div>
    <div class="tablewrap">
      <table class="simple sux-table sux-diff">
        <thead>
          <tr>
            <th scope="col">Chain</th>
            <th scope="col">Contract</th>
            <th scope="col" class="num">A</th>
            <th scope="col" class="num">B</th>
            <th scope="col" class="num">Change</th>
          </tr>
        </thead>
        <tbody>
          ${shown.map((x) => diffRow(x, id))}
        </tbody>
      </table>
    </div>
    ${rows.length > SHOW ? html`<div class="more"><button type="button" class="ghost" data-showall="${id}">Show all ${num(rows.length)}</button></div>` : ''}
    ${more ? html`<p class="hint trunc">This list holds the ${num(rows.length)} largest of ${num(total)}; the CSV has every row.</p>` : ''}
  </section>`;
}

function sideCell(s) {
  return s ? html`${usd(s.usd)}<div class="faint small">#${num(s.rank)} ${s.match ? matchBadge(s.match) : ''}</div>` : html`<span class="faint">—</span>`;
}

/** Under the change: the percentage, or why there is none (a row new or gone, or one a run did not value). */
function moveText(x, kind) {
  if (kind === 'valuedOnlyInB') return x.a ? (x.deltaPct === null ? 'A did not value it' : signedPct(x.deltaPct)) : 'below A’s cut, unvalued';
  if (kind === 'valuedOnlyInA') return x.b ? (x.b.usd < 0.5 ? 'B did not value it' : signedPct(x.deltaPct)) : 'below B’s cut, unvalued';
  return x.a && x.b ? signedPct(x.deltaPct) : x.a ? 'gone' : 'new';
}

function diffRow(x, kind) {
  const href = contractHref(x.chainId, x.address);
  const label = `${x.name || 'Unverified contract'} ${short(x.address)} on ${chainName(x.chainId)}: ${x.a ? usd(x.a.usd) : 'not listed'} to ${x.b ? usd(x.b.usd) : 'not listed'}`;
  return html`<tr data-sux-row tabindex="0" data-sux-label="${label}" class="sux-${kind}">
    <td>${chainBadge(x.chainId)}</td>
    <td class="contract"><a class="name" href="${href}" data-sux-open>${x.name || 'Unverified contract'}</a><span class="addr">${x.address}</span></td>
    <td class="num">${sideCell(x.a)}</td>
    <td class="num">${sideCell(x.b)}</td>
    <td class="num"><b class="${x.deltaUsd < 0 ? 'sux-down' : x.deltaUsd > 0 ? 'sux-up' : ''}">${signedUsd(x.deltaUsd, usd)}</b>
      <div class="faint small">${moveText(x, kind)}${x.deltaRank ? html` · ${x.deltaRank > 0 ? '↓' : '↑'}${num(Math.abs(x.deltaRank))}` : ''}</div></td>
  </tr>`;
}

/* ------------------------------------------------------------------ query help */

let helpCache = null;

export async function renderHelp(el) {
  setHTML(
    el,
    html`<h1 class="page-title">Query help</h1>
      <p class="lede">Every field a search can use, what it matches, and worked examples. Start from an example and adjust it.</p>
      <nav class="sux-toc" aria-label="On this page">
        <a href="#search-ux-h-fields" data-jump="search-ux-h-fields">Fields</a> · <a href="#search-ux-h-syntax" data-jump="search-ux-h-syntax">Syntax</a> ·
        <a href="#search-ux-h-examples" data-jump="search-ux-h-examples">Examples</a> · <a href="#search-ux-h-keys" data-jump="search-ux-h-keys">Keyboard</a>
      </nav>
      <div class="sux-help">${loading()}</div>`,
  );
  // In-page anchors would change the route: scroll to the section instead.
  $('.sux-toc', el).addEventListener('click', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a[data-jump]') : null;
    if (!a) return;
    e.preventDefault();
    const target = document.getElementById(a.dataset.jump);
    target?.scrollIntoView({ block: 'start' });
    target?.focus({ preventScroll: true });
  });
  const host = $('.sux-help', el);
  try {
    helpCache ??= await api('/api/search-ux/fields');
  } catch (e) {
    if (host.isConnected) setHTML(host, err(e));
    return;
  }
  if (!host.isConnected) return;
  const h = helpCache;
  const groups = [
    ['signature', 'The bug signature'],
    ['example', 'Same code as a contract'],
    ['where', 'Where and when'],
    ['output', 'The list'],
  ];
  const fieldRow = (f) => html`<tr data-sux-row tabindex="0" data-sux-label="${`${f.key}: ${f.explain}`}">
    <td><code>${f.key}</code>${f.suggest ? html` <span class="badge info" title="The search form suggests values from the index">suggests</span>` : ''}</td>
    <td><b>${f.label}</b><div class="faint small">${f.type}</div></td>
    <td>${f.explain}${f.examples?.length ? html`<div class="sux-ex">${f.examples.map((x) => html`<code>${idBreaks(JSON.stringify(x))}</code>`)}</div>` : ''}</td>
    <td class="small mono">${f.cli ?? ''}${f.owner ? html`<div class="faint">${f.owner}</div>` : ''}</td>
  </tr>`;
  const fieldTable = (list) => html`<div class="tablewrap">
    <table class="simple sux-table sux-fields">
      <thead>
        <tr>
          <th scope="col">Field</th>
          <th scope="col">What</th>
          <th scope="col">Explanation and examples</th>
          <th scope="col">CLI</th>
        </tr>
      </thead>
      <tbody>
        ${list.map(fieldRow)}
      </tbody>
    </table>
  </div>`;
  setHTML(
    host,
    html`<section class="card sux-sec" id="search-ux-h-fields" tabindex="-1">
        <h2>Fields</h2>
        ${groups.map(([g, title]) => {
          const list = h.fields.filter((f) => f.group === g);
          return list.length ? html`<h3 class="sux-h3">${title}</h3>${fieldTable(list)}` : '';
        })}
        <h3 class="sux-h3">Conditions added by features on this server</h3>
        ${h.conditions.length
          ? fieldTable(h.conditions)
          : html`<p class="muted">None registered. Features can add conditions (an owner, a control, a bytecode pattern); they show up here and in the search form.</p>`}
      </section>
      <section class="card sux-sec" id="search-ux-h-syntax" tabindex="-1">
        <h2>Syntax</h2>
        <dl class="kv">
          ${h.syntax.map(
            (s) => html`<dt>${s.topic}</dt>
              <dd>${s.text}${s.examples?.length ? html`<div class="sux-ex">${s.examples.map((x) => html`<code>${idBreaks(x)}</code>`)}</div>` : ''}</dd>`,
          )}
        </dl>
      </section>
      <section class="sux-sec" id="search-ux-h-examples" tabindex="-1">
        <h2>Examples</h2>
        <div class="sux-examples">
          ${h.examples.map(
            (x) => html`<article class="card sux-example" data-sux-row tabindex="0" data-sux-label="${`Example: ${x.title}`}">
              <h3>${x.title}${x.source === 'preset' ? html` <span class="badge">preset</span>` : ''}</h3>
              ${x.date ? html`<div class="faint small">${x.date}</div>` : ''}
              <p class="muted">${x.why}</p>
              <pre class="sux-json"><code>${JSON.stringify(x.query, null, 1)}</code></pre>
              <div class="row-actions">
                <a class="ghost" href="${searchHref(x.query)}" data-sux-open title="Run this example in the search view (unless this tab already shows its result); the form keeps it to refine"
                  >Run in search</a
                >
                <button type="button" class="link" data-copy="${x.id}">Copy JSON</button>
              </div>
            </article>`,
          )}
        </div>
      </section>
      <section class="card sux-sec" id="search-ux-h-keys" tabindex="-1">
        <h2>Keyboard</h2>
        <table class="simple sux-keys">
          <tbody>
            ${SHORTCUTS.map(
              (s) => html`<tr>
                <td class="sux-kcell">${s.keys.split(' ').map((k, i) => html`${i ? html`<span class="faint"> then </span>` : ''}<kbd>${k}</kbd>`)}</td>
                <td>${s.label}</td>
              </tr>`,
            )}
          </tbody>
        </table>
      </section>`,
  );
  host.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button[data-copy]') : null;
    if (!b) return;
    const x = h.examples.find((y) => y.id === b.dataset.copy);
    if (x) copyAndToast(JSON.stringify(x.query, null, 2), 'Query copied as JSON');
  });
}
