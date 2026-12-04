// Cases: coordinated disclosure, target by target. The browser half of src/features/cases (docs/features/cases.md).
//   - result action "Create case": the selected rows (or all) of the committed list on screen become a case
//   - view #/cases (list, filters, counts) and #/cases/<id> (workflow, embargo, metrics and chart, targets, log, exports)
//   - drawer section "Cases": the cases a contract is in
//   - nav badge on Cases: targets still 'new' in open cases
// Everything shown here (contract names, contacts, titles, notes) is escaped through html``; contact links are
// https: and mailto: only. Registered at module top level.

import {
  $,
  $$,
  addStylesheet,
  api,
  chainBadge,
  chainName,
  copyAndToast,
  dateTime,
  every,
  html,
  isAddr,
  navigate,
  num,
  plural,
  raw,
  refreshNavBadges,
  registerDrawerSection,
  registerNavBadge,
  registerResultAction,
  registerView,
  relTime,
  replaceRoute,
  setHTML,
  short,
  store,
  toast,
  usd,
} from '../lib.js';

addStylesheet(new URL('./cases.css', import.meta.url));

/* ------------------------------------------------------------------ vocabulary (mirrors src/features/cases/model.ts) */

const CASE_ID = /^case_[a-z2-7]{16}$/;
const SLUG = /^[a-z2-7]{26}$/;
const COMMITMENT = /^[0-9a-f]{16}$/;
const STATUSES = ['draft', 'notifying', 'mitigating', 'disclosed', 'closed'];
const STATUS_LABEL = { draft: 'Draft', notifying: 'Notifying', mitigating: 'Mitigating', disclosed: 'Disclosed', closed: 'Closed' };
const STATUS_BADGE = { draft: '', notifying: 'info', mitigating: 'warn', disclosed: 'ok', closed: 'cases-muted' };
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const SEVERITY_BADGE = { critical: 'hot', high: 'warn', medium: 'info', low: '' };
const TARGET_STATUSES = ['new', 'contacted', 'acknowledged', 'mitigated', 'unreachable', 'declined', 'not-affected'];
const TARGET_BADGE = { new: '', contacted: 'info', acknowledged: 'info', mitigated: 'ok', unreachable: 'warn', declined: 'hot', 'not-affected': 'cases-muted' };
const MITIGATIONS = ['patched', 'paused', 'migrated', 'funds-moved', 'upgraded'];
const OUTCOMES = ['sent', 'delivered', 'bounced', 'no-response', 'replied', 'failed', 'other'];
const CHANNELS = ['email', 'security-txt', 'contact-form', 'telegram', 'discord', 'x', 'github', 'immunefi', 'seal-911', 'phone'];
const MANUAL = { 'contact-attempt': 'Contact attempt', response: 'Response', note: 'Note', disclosure: 'Disclosure' };
const KIND_LABEL = {
  'case-created': 'Case opened',
  'case-updated': 'Case edited',
  'status-changed': 'Status',
  'targets-added': 'Targets added',
  'target-updated': 'Target updated',
  revalue: 'Revalued',
  ...MANUAL,
};
const ACTOR = 'web';
const PAGE = 100;
const LOG_PAGE = 40;

const badge = (cls, text) => html`<span class="badge ${cls}">${text}</span>`;
const statusBadge = (s) => badge(STATUS_BADGE[s] ?? '', STATUS_LABEL[s] ?? s);
const severityBadge = (s) => badge(SEVERITY_BADGE[s] ?? '', s);
const targetBadge = (s) => badge(TARGET_BADGE[s] ?? '', s);
const pathFor = (id, sub = '') => {
  if (!CASE_ID.test(String(id))) throw new Error('Not a case id');
  return `/api/cases/${id}${sub}`;
};
const keyOf = (chainId, address) => `${Number(chainId)}:${String(address).toLowerCase()}`;
const parseKey = (k) => {
  const m = String(k ?? '').match(/^(\d{1,10}):(0x[0-9a-f]{40})$/);
  return m ? { chainId: Number(m[1]), address: m[2] } : null;
};

/** "12 min", "5.2 h", "3.1 days" (or an em dash). */
function span(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return '—';
  const s = Math.max(0, Number(sec));
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 2 * 86_400) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86_400).toFixed(1)} days`;
}

/** A contact as a link only when it is an email (mailto:) or an https: URL; anything else is plain text. */
function contactLink(v) {
  const s = String(v ?? '').trim();
  if (/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(s)) return html`<a href="mailto:${s}">${s}</a>`;
  if (/^mailto:[\w.+-]+@[\w-]+(\.[\w-]+)+$/i.test(s)) return html`<a href="${s}">${s.slice(7)}</a>`;
  if (/^https:\/\/[^\s"'<>`\\]+$/i.test(s)) return html`<a href="${s}" target="_blank" rel="noopener noreferrer">${s}</a>`;
  return html`<span>${s}</span>`;
}

/** A unix time as a value for <input type="datetime-local"> (local time), and back. */
const toLocalInput = (t) => {
  if (!t) return '';
  const d = new Date(t * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromLocalInput = (v) => {
  const t = new Date(String(v)).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

/** "Embargo ends in 3 days" / "ended 2 h ago" / "Disclosed 5 min ago, before the embargo end". */
function embargoText(c) {
  const t = c.embargoUntil;
  if (c.disclosedAt) return `Disclosed ${relTime(c.disclosedAt)}${t && c.disclosedAt < t ? ', before the embargo was to end' : ''}`;
  if (!t) return 'No embargo set';
  return t > Date.now() / 1000 ? `Embargo ends ${relTime(t)}` : `Embargo ended ${relTime(t)}`;
}

/* ------------------------------------------------------------------ the create / edit dialog */

/**
 * A modal form in a <dialog> (Escape and Cancel close it). onSubmit(values) may throw: its message is shown in the
 * dialog. Resolves when the dialog closes.
 */
function caseDialog({ heading, intro, title = '', severity = 'medium', summary = '', submitLabel, onSubmit }) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'cases-dialog';
    dlg.setAttribute('aria-labelledby', 'cases-dlg-title');
    setHTML(
      dlg,
      html`<form class="cases-dlg-form" novalidate>
        <div class="cases-dhead">
          <h2 id="cases-dlg-title">${heading}</h2>
          <button type="button" class="icon-btn" data-cancel aria-label="Close">✕</button>
        </div>
        ${intro ? html`<p class="muted small">${intro}</p>` : ''}
        <label class="field"><span class="lbl">Title</span><input name="cases-title" type="text" maxlength="200" autocomplete="off" required /></label>
        <div class="cases-dlg-row">
          <label class="field"
            ><span class="lbl">Severity</span
            ><select name="cases-severity">
              ${SEVERITIES.map((s) => html`<option value="${s}">${s}</option>`)}
            </select></label
          >
          <label class="field"><span class="lbl">Embargo until <small>optional, your local time</small></span><input name="cases-embargo" type="datetime-local" /></label>
        </div>
        <label class="field"
          ><span class="lbl">Summary <small>private: never published, not even after disclosure</small></span
          ><textarea name="cases-summary" rows="5" maxlength="20000" spellcheck="true"></textarea
        ></label>
        <p class="err cases-dlg-err" id="cases-dlg-err" role="alert" hidden></p>
        <div class="row-actions">
          <button type="submit" class="primary">${submitLabel}</button>
          <button type="button" class="ghost" data-cancel>Cancel</button>
        </div>
      </form>`,
    );
    document.body.append(dlg);
    const form = $('form', dlg);
    form.elements['cases-title'].value = title;
    form.elements['cases-severity'].value = severity;
    form.elements['cases-summary'].value = summary;
    const err = $('.cases-dlg-err', dlg);
    const done = () => {
      dlg.remove();
      resolve();
    };
    dlg.addEventListener('close', done, { once: true });
    // Cancel and the ✕ in the header both close it (the app's other dialogs: [primary] [Cancel], with a ✕).
    dlg.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('[data-cancel]')) dlg.close();
    });
    // An empty title marks the field invalid (described by the message) until the user types in it; every dialog is
    // built afresh, so a reopened one starts unmarked.
    const titleField = form.elements['cases-title'];
    titleField.addEventListener('input', () => {
      if (titleField.getAttribute('aria-describedby') === err.id) err.hidden = true; // its message goes with the mark
      titleField.removeAttribute('aria-invalid');
      titleField.removeAttribute('aria-describedby');
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const t = titleField.value.trim();
      if (!t) {
        err.hidden = false;
        err.textContent = 'Give the case a title.';
        titleField.setAttribute('aria-invalid', 'true');
        titleField.setAttribute('aria-describedby', err.id);
        titleField.focus();
        return;
      }
      const embargoRaw = form.elements['cases-embargo'].value;
      const values = {
        title: t,
        severity: form.elements['cases-severity'].value,
        summary: form.elements['cases-summary'].value,
        embargoUntil: embargoRaw ? fromLocalInput(embargoRaw) : undefined,
      };
      const btn = $('button[type="submit"]', dlg);
      if (isBusy(btn)) return;
      setBusy(btn, true);
      err.hidden = true;
      try {
        await onSubmit(values);
        dlg.close();
      } catch (ex) {
        err.hidden = false;
        err.textContent = ex?.message ?? String(ex);
        setBusy(btn, false);
      }
    });
    dlg.showModal();
    form.elements['cases-title'].focus();
  });
}

/* ------------------------------------------------------------------ result action: Create case */

registerResultAction({
  id: 'cases:create',
  order: 60,
  label: (_r, rows) => (rows.length ? `Create case (${num(rows.length)})` : 'Create case'),
  title: 'Open a disclosure case from this committed list: the selected rows, or every row when none is selected',
  enabled: (r) => COMMITMENT.test(r?.commitment?.id ?? '') && (r?.results?.length ?? 0) > 0,
  run: async (r, rows) => {
    const all = r.results?.length ?? 0;
    const subset = rows.length && rows.length < all;
    const label = typeof r.query?.label === 'string' ? r.query.label : '';
    await caseDialog({
      heading: 'Create a disclosure case',
      intro: `${subset ? `${plural(rows.length, 'selected row')} of` : `All ${plural(all, 'row')} of`} the committed list ${r.commitment.id}. The case log starts with this list's hash.`,
      title: label ? `Disclosure: ${label}` : '',
      severity: 'high',
      submitLabel: 'Create case',
      onSubmit: async (v) => {
        const body = { ...v, from: r.commitment.id, actor: ACTOR };
        if (subset) {
          // Pairs are clearer; ranks keep a large selection under the request size cap.
          if (rows.length <= 2000) body.targets = rows.map((x) => [x.chainId, x.address]);
          else body.ranks = rows.map((x) => x.rank);
        }
        const res = await api('/api/cases', { method: 'POST', body });
        const notes = Array.isArray(res.warnings) ? res.warnings.filter((w) => typeof w === 'string') : [];
        toast(`Case created with ${plural(res.added, 'target')}${res.capped ? ' (capped at 5,000)' : ''}.${notes.length ? ` ${notes.join(' ')}` : ''}`, {
          kind: 'ok',
          ms: notes.length ? 12_000 : 2600,
        });
        refreshNavBadges();
        navigate(`#/cases/${res.case.id}`);
      },
    });
    // Cancelled: give focus back to this button once the results toolbar has re-enabled it.
    setTimeout(() => {
      if (location.hash.startsWith('#/search')) $('[data-action="cases:create"]')?.focus();
    }, 0);
  },
});

/* ------------------------------------------------------------------ nav badge and drawer section */

registerNavBadge({
  id: 'cases:new-targets',
  viewId: 'cases',
  everyMs: 20_000,
  // What the number counts, for the badge's tooltip and screen readers (used by a core that supports badge labels).
  label: (n) => `${plural(Number(n) || 0, 'target')} still new in open cases`,
  poll: async () => (await api('/api/cases/stats')).openNewTargets || null,
});

registerDrawerSection({
  id: 'cases:cases',
  order: 25,
  title: 'Cases',
  render: async (c) => {
    if (!isAddr(c?.address) || !Number.isInteger(Number(c?.chainId))) return '';
    const { cases } = await api(`/api/cases/by-target/${Number(c.chainId)}/${String(c.address).toLowerCase()}`);
    if (!cases?.length) return '';
    return html`<ul class="cases-drawer">
      ${cases.map(
        (x) => html`<li>
          <a href="#/cases/${CASE_ID.test(x.id) ? x.id : ''}">${x.title}</a>
          <span class="cases-drawer-meta">${statusBadge(x.status)} ${severityBadge(x.severity)} this contract: ${targetBadge(x.target.status)}${x.target.mitigation ? html` <span class="muted small">${x.target.mitigation}</span>` : ''}${x.target.fundsMovedCandidate
              ? html` <span class="badge warn">funds moved?</span>`
              : ''}</span>
        </li>`,
      )}
    </ul>`;
  },
});

/* ------------------------------------------------------------------ the view */

registerView({
  id: 'cases',
  title: 'Cases',
  nav: 'Cases',
  order: 15,
  group: 'investigate',
  icon: 'folder',
  render: (el, params) => (params.rest[0] ? renderCase(el, params.rest[0]) : renderList(el, params.query)),
});

/* ------------------------------------------------------------------ list page */

async function renderList(el, query) {
  const status = STATUSES.includes(query.get('status')) || query.get('status') === 'open' ? query.get('status') : '';
  const severity = SEVERITIES.includes(query.get('severity')) ? query.get('severity') : '';
  setHTML(
    el,
    html`<div class="cases-top">
        <div>
          <h1 class="page-title">Cases</h1>
          <p class="lede">
            Coordinated disclosure, target by target. A case turns a hash-committed list into work: who was told, who answered, who fixed it. Its log is
            hash-chained, and a public copy shows only hashes until you disclose.
          </p>
        </div>
        <button type="button" class="ghost" id="cases-new">New empty case</button>
      </div>
      <div class="cases-filters" role="group" aria-label="Filter the cases">
        <label class="mini"
          >Status
          <select id="cases-f-status">
            <option value="">All</option>
            <option value="open">Open (not closed)</option>
            ${STATUSES.map((s) => html`<option value="${s}">${STATUS_LABEL[s]}</option>`)}
          </select></label
        >
        <label class="mini"
          >Severity
          <select id="cases-f-severity">
            <option value="">Any</option>
            ${SEVERITIES.map((s) => html`<option value="${s}">${s}</option>`)}
          </select></label
        >
        <span class="cases-counts" id="cases-counts"></span>
      </div>
      <div id="cases-list"><p class="muted"><span class="spinner"></span>Loading…</p></div>`,
  );
  $('#cases-f-status', el).value = status;
  $('#cases-f-severity', el).value = severity;
  const refilter = () => {
    const p = new URLSearchParams();
    if ($('#cases-f-status', el).value) p.set('status', $('#cases-f-status', el).value);
    if ($('#cases-f-severity', el).value) p.set('severity', $('#cases-f-severity', el).value);
    navigate(`#/cases${p.toString() ? `?${p}` : ''}`);
  };
  $('#cases-f-status', el).addEventListener('change', refilter);
  $('#cases-f-severity', el).addEventListener('change', refilter);
  $('#cases-new', el).addEventListener('click', () =>
    caseDialog({
      heading: 'New empty case',
      intro: 'Add targets later by address, or from a committed list (from the search results, "Create case" does both at once).',
      submitLabel: 'Create case',
      onSubmit: async (v) => {
        const res = await api('/api/cases', { method: 'POST', body: { ...v, actor: ACTOR } });
        navigate(`#/cases/${res.case.id}`);
      },
    }),
  );

  const p = new URLSearchParams({ limit: '200' });
  if (status) p.set('status', status);
  if (severity) p.set('severity', severity);
  let res;
  try {
    res = await api(`/api/cases?${p}`);
  } catch (e) {
    setHTML($('#cases-list', el), html`<div class="card err">${e?.message ?? String(e)}</div>`);
    return;
  }
  const c = res.counts;
  setHTML(
    $('#cases-counts', el),
    html`${plural(c.total, 'case')} · ${num(c.open)} open${c.openNewTargets ? html` · <b>${num(c.openNewTargets)}</b> targets not contacted yet` : ''}`,
  );
  if (!res.cases.length) {
    setHTML(
      $('#cases-list', el),
      html`<div class="card empty">
        ${c.total
          ? 'No case matches these filters.'
          : html`No cases yet. Run a search, then press <b>Create case</b> above the results to open one from its committed list.`}
      </div>`,
    );
    return;
  }
  setHTML(
    $('#cases-list', el),
    html`<div class="card cases-listcard">
      <div class="tablewrap">
        <table class="simple cases-table">
          <thead>
            <tr>
              <th>Case</th>
              <th>Severity</th>
              <th>Status</th>
              <th class="num">Targets</th>
              <th class="num">Not contacted</th>
              <th class="num">Mitigated</th>
              <th class="num">Value at open</th>
              <th>Embargo</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            ${res.cases.map(
              (x) => html`<tr>
                <td><a class="cases-title-link" href="#/cases/${CASE_ID.test(x.id) ? x.id : ''}">${x.title}</a><div class="mono faint small">${x.id}</div></td>
                <td>${severityBadge(x.severity)}</td>
                <td>${statusBadge(x.status)}</td>
                <td class="num">${num(x.targets)}</td>
                <td class="num">${x.newTargets ? num(x.newTargets) : html`<span class="faint">0</span>`}</td>
                <td class="num">${num(x.mitigated)}</td>
                <td class="num">${usd(x.valueOpenUsd)}</td>
                <td title="${x.disclosedAt ? `Disclosed ${dateTime(x.disclosedAt)}${x.embargoUntil ? `; the embargo was until ${dateTime(x.embargoUntil)}` : ''}` : x.embargoUntil ? dateTime(x.embargoUntil) : ''}">
                  ${x.disclosedAt
                    ? html`disclosed ${relTime(x.disclosedAt)}${x.embargoUntil && x.disclosedAt < x.embargoUntil ? html` <span class="muted small">(before the embargo ended)</span>` : ''}`
                    : x.embargoUntil
                      ? x.embargoUntil > Date.now() / 1000
                        ? `ends ${relTime(x.embargoUntil)}`
                        : `ended ${relTime(x.embargoUntil)}`
                      : html`<span class="faint">none</span>`}
                </td>
                <td title="${dateTime(x.updatedAt)}">${relTime(x.updatedAt)}</td>
              </tr>`,
            )}
          </tbody>
        </table>
      </div>
      ${res.total > res.cases.length ? html`<p class="hint cases-more">Showing the ${num(res.cases.length)} most recently updated of ${num(res.total)}.</p>` : ''}
    </div>`,
  );
}

/* ------------------------------------------------------------------ case page */

async function renderCase(el, id) {
  if (!CASE_ID.test(id)) {
    setHTML(el, html`<div class="card empty"><p>That is not a case link.</p><p><a href="#/cases">All cases</a></p></div>`);
    return;
  }
  const P = {
    el,
    id,
    case: null,
    metrics: null,
    targets: { list: [], total: 0 },
    tq: { status: '', flagged: false, sort: 'rank', offset: 0 },
    log: [],
    logDone: false,
    job: null,
    stops: [],
    confirmUntil: 0,
    resize: null,
  };
  setHTML(
    el,
    html`<p class="cases-back"><a href="#/cases">← All cases</a></p>
      <section id="cases-head" aria-busy="true"><p class="muted"><span class="spinner"></span>Loading…</p></section>
      <section id="cases-metrics" class="cases-section" aria-busy="true"></section>
      <section id="cases-targets" class="cases-section card" aria-busy="true"></section>
      <section id="cases-logsec" class="cases-section card" aria-busy="true"></section>
      <p class="sr-only" id="cases-status" role="status" aria-live="polite"></p>`,
  );
  try {
    await Promise.all([loadCase(P), loadMetrics(P), loadTargets(P), loadLog(P, true)]);
  } catch (e) {
    busy(P, false);
    setHTML($('#cases-head', el), html`<div class="card err" role="alert">${e?.status === 404 ? 'There is no such case (it may be in another database).' : (e?.message ?? String(e))}</div>`);
    return;
  }
  drawHead(P);
  drawMetrics(P);
  drawTargets(P);
  drawLog(P);
  busy(P, false);
  wireCase(P);
  document.title = `${P.case.title} · Cases · Blast Radius`;
  // The embargo countdown and relative times stay fresh.
  P.stops.push(every(30_000, () => updateEmbargo(P), { immediate: false }));
  return () => {
    for (const s of P.stops) s();
    P.resize?.disconnect();
    P.gone = true;
  };
}

async function loadCase(P) {
  P.case = (await api(pathFor(P.id))).case;
}
async function loadMetrics(P) {
  P.metrics = await api(pathFor(P.id, '/metrics'));
}
async function loadTargets(P) {
  const q = new URLSearchParams({ limit: String(PAGE), offset: String(P.tq.offset), sort: P.tq.sort });
  if (P.tq.status) q.set('status', P.tq.status);
  if (P.tq.flagged) q.set('flagged', '1');
  const r = await api(pathFor(P.id, `/targets?${q}`));
  P.targets = { list: r.targets, total: r.total };
}
async function loadLog(P, fresh) {
  const before = fresh || !P.log.length ? '' : `&before=${P.log[P.log.length - 1].seq}`;
  const r = await api(pathFor(P.id, `/log?order=desc&limit=${LOG_PAGE}${before}`));
  P.log = fresh ? r.entries : [...P.log, ...r.entries];
  P.logDone = r.entries.length < LOG_PAGE || P.log.at(-1)?.seq === 1;
}

/**
 * The page's sections are not live regions (a re-render would read whole blocks aloud): while they load they are
 * aria-busy, and what a user's action changed is said in one short sentence (a toast, or announce()).
 */
function busy(P, on) {
  for (const id of ['cases-head', 'cases-metrics', 'cases-targets', 'cases-logsec']) {
    const sec = $(`#${id}`, P.el);
    if (!sec) continue;
    if (on) sec.setAttribute('aria-busy', 'true');
    else sec.removeAttribute('aria-busy');
  }
}
/** One short sentence for screen readers, for changes a user started that no toast reports (filters, paging). */
function announce(P, text) {
  const el = $('#cases-status', P.el);
  if (!el) return;
  el.textContent = '';
  setTimeout(() => {
    if (el.isConnected) el.textContent = text;
  }, 50);
}

/** After a change: fetch everything again and redraw, keeping keyboard focus where it was. */
async function refresh(P, { targets = true, log = true } = {}) {
  const focus = document.activeElement;
  const notesRow = focus?.closest?.('tr[data-notes-for]');
  const where = notesRow ? notesRow.dataset.notesFor : (focus?.closest?.('[data-key]')?.dataset.key ?? null);
  const act = notesRow ? 'notes' : (focus?.dataset?.act || focus?.id || null);
  busy(P, true);
  try {
    await Promise.all([loadCase(P), loadMetrics(P), targets ? loadTargets(P) : null, log ? loadLog(P, true) : null]);
  } finally {
    if (!P.gone) busy(P, false);
  }
  if (P.gone) return;
  drawHead(P);
  drawMetrics(P);
  if (targets) drawTargets(P);
  if (log) drawLog(P);
  refreshNavBadges();
  if (act) {
    // The same control in the same row; if that row is gone (filtered out), the same control in the first row.
    const exact = where ? $(`[data-key="${CSS.escape(where)}"] [data-act="${CSS.escape(act)}"]`, P.el) : $(`#${CSS.escape(act)}`, P.el);
    (exact ?? (where ? $(`#cases-targets [data-act="${CSS.escape(act)}"]`, P.el) ?? $('#cases-t-status', P.el) : null))?.focus();
  }
}

/** Run a write; show its error in a toast. Resolves true on success. */
/**
 * Mark a button busy while its request runs, without disabling it: a disabled button drops keyboard focus to the page
 * (and the case page is redrawn after each action). Handlers ignore a busy button.
 */
function setBusy(b, on) {
  if (!b) return;
  b.classList.toggle('busy', on);
  if (on) b.setAttribute('aria-disabled', 'true');
  else b.removeAttribute('aria-disabled');
}
const isBusy = (b) => b?.getAttribute('aria-disabled') === 'true';

/** After a redraw, give focus back to the control with this id when it fell to the page. */
function refocus(el, id) {
  if (document.activeElement && document.activeElement !== document.body) return;
  $(`#${id}`, el)?.focus();
}

async function attempt(P, fn, ok) {
  try {
    await fn();
    if (ok) toast(ok, { kind: 'ok' });
    await refresh(P);
    return true;
  } catch (e) {
    toast(e?.message ?? String(e), { kind: 'error' });
    return false;
  }
}

/* ---------------- head: title, workflow, embargo, actions */

function drawHead(P) {
  const c = P.case;
  const { advance, back } = c.transitions;
  const idx = STATUSES.indexOf(c.status);
  const embargoOpen = c.embargoUntil && c.embargoUntil > Date.now() / 1000;
  const early = advance === 'disclosed' && embargoOpen;
  const slug = SLUG.test(c.publicSlug) ? c.publicSlug : '';
  const publicMd = `/api/cases/public/${slug}.md`;
  setHTML(
    $('#cases-head', P.el),
    html`<div class="cases-head card">
      <div class="cases-titlerow">
        <div class="cases-titles">
          <h1 class="page-title">${c.title}</h1>
          <div class="cases-sub">
            ${severityBadge(c.severity)} ${statusBadge(c.status)}
            <span class="mono small">${c.id}</span>
            <span class="muted small">opened <span title="${dateTime(c.createdAt)}">${relTime(c.createdAt)}</span> · updated <span title="${dateTime(c.updatedAt)}">${relTime(c.updatedAt)}</span></span>
          </div>
        </div>
        <button type="button" class="ghost" id="cases-edit" aria-expanded="false" aria-controls="cases-editform" ${c.status === 'closed' ? raw('disabled') : ''}>Edit details</button>
      </div>
      <form id="cases-editform" class="cases-editform" hidden novalidate>
        <div class="cases-dlg-row cases-editrow">
          <label class="field"><span class="lbl">Title</span><input name="cases-title" type="text" maxlength="200" autocomplete="off" /></label>
          <label class="field"
            ><span class="lbl">Severity</span
            ><select name="cases-severity">
              ${SEVERITIES.map((s) => html`<option value="${s}">${s}</option>`)}
            </select></label
          >
        </div>
        <label class="field"><span class="lbl">Summary <small>private: never published</small></span><textarea name="cases-summary" rows="5" maxlength="20000"></textarea></label>
        <div class="row-actions"><button type="submit" class="primary">Save</button><button type="button" class="ghost" data-close-edit>Cancel</button></div>
      </form>
      ${c.summary ? html`<details class="cases-summary"><summary>Summary (private)</summary><p class="cases-pre">${c.summary}</p></details>` : ''}

      <ol class="cases-steps" aria-label="Workflow">
        ${STATUSES.map((s, i) => html`<li class="${i < idx ? 'done' : i === idx ? 'now' : ''}" ${i === idx ? raw('aria-current="step"') : ''}><span class="dot" aria-hidden="true"></span>${STATUS_LABEL[s]}</li>`)}
      </ol>
      <div class="cases-flow">
        ${advance
          ? html`<button type="button" class="primary" id="cases-advance" data-to="${advance}"
              >${early ? `Disclose before the embargo ends…` : `Move to ${STATUS_LABEL[advance].toLowerCase()}`}</button
            >`
          : ''}
        ${back ? html`<button type="button" class="ghost" id="cases-back" data-to="${back}">${c.status === 'closed' ? 'Reopen' : `Back to ${STATUS_LABEL[back].toLowerCase()}`}</button>` : ''}
        <span class="muted small" id="cases-flow-note"
          >${c.status === 'closed'
            ? 'Closed cases are read-only; reopen to change anything.'
            : advance === 'disclosed'
              ? 'Disclosing publishes the log (minus private fields) at the public link.'
              : c.status === 'disclosed'
                ? 'The public log now shows the full record without private fields.'
                : 'Until disclosure the public log shows only hashes.'}</span
        >
      </div>

      <div class="cases-meta">
        <div class="cases-embargo">
          <span id="cases-embargo-text" title="${c.embargoUntil ? dateTime(c.embargoUntil) : ''}">${embargoText(c)}</span>
          ${c.embargoUntil ? html`<span class="muted small">(${c.disclosedAt ? 'embargo was until' : 'until'} ${dateTime(c.embargoUntil)})</span>` : ''}
          <button type="button" class="link" id="cases-embargo-edit" aria-expanded="false" ${c.status === 'closed' ? raw('disabled') : ''}>${c.embargoUntil ? 'Change' : 'Set embargo'}</button>
          <form id="cases-embargo-form" class="cases-inline" hidden novalidate>
            <label class="mini">Until <input type="datetime-local" name="cases-embargo" /></label>
            <button type="submit" class="ghost">Save</button>
            ${c.embargoUntil ? html`<button type="button" class="ghost" data-clear-embargo>Clear</button>` : ''}
          </form>
        </div>
        <div class="cases-lists">
          ${c.sources.length
            ? c.sources.map(
                (s) =>
                  html`<div class="small">
                    List <code title="list hash ${s.listHash}">${short(s.listHash)}</code> · ${plural(s.count, 'row')} committed
                    <span title="${dateTime(s.generatedAt)}">${relTime(s.generatedAt)}</span>${s.partial
                      ? html` <span class="badge warn" title="The query accepted a partial list: it may be missing matches">partial list</span>`
                      : ''}
                  </div>`,
              )
            : html`<div class="small muted">Targets added by address (no committed list).</div>`}
          <div class="small muted">Log: ${plural(c.log.entries, 'entry', 'entries')}, head <code title="${c.log.head}">${c.log.head.slice(0, 12)}…</code></div>
        </div>
      </div>

      <div class="cases-exports" role="group" aria-label="Exports and public log">
        <a class="ghost" href="${pathFor(c.id, '/export.json')}" download>Private record (JSON)</a>
        <a class="ghost" href="${pathFor(c.id, '/export.md')}" download>Private record (Markdown)</a>
        <span class="spacer"></span>
        ${slug
          ? html`<a class="ghost" href="${publicMd}" target="_blank" rel="noopener noreferrer">Public log ↗</a>
              <button type="button" class="ghost" id="cases-copy-public">Copy public link</button>`
          : ''}
      </div>
    </div>`,
  );
}

function updateEmbargo(P) {
  const t = $('#cases-embargo-text', P.el);
  if (t && P.case) t.textContent = embargoText(P.case);
}

/* ---------------- metrics, chart */

function drawMetrics(P) {
  const m = P.metrics;
  const v = m.value;
  const pct = (a, b) => (b > 0 ? `${Math.round((100 * a) / b)}%` : '—');
  const tile = (k, val, sub) => html`<div class="stat"><span class="k">${k}</span><span class="v">${val}</span><span class="s">${sub}</span></div>`;
  const tt = (s) => (s.n ? `p90 ${span(s.p90)} · ${plural(s.n, 'target')}` : 'none yet');
  setHTML(
    $('#cases-metrics', P.el),
    html`<div class="card cases-metrics">
      <div class="cases-statuses" aria-label="Targets by status">
        ${TARGET_STATUSES.map((s) => html`<span class="cases-count ${m.byStatus[s] ? '' : 'zero'}"><b>${num(m.byStatus[s] ?? 0)}</b> ${targetBadge(s)}</span>`)}
      </div>
      <div class="cases-kpis">
        ${tile('Value at risk at open', usd(v.openUsd), v.revalued ? `now ${usd(v.nowUsd)} · ${num(v.revalued)} of ${num(m.targets)} revalued` : 'not revalued yet')}
        ${tile('Still exposed now', usd(v.exposedNowUsd), 'targets not mitigated or not affected')}
        ${tile('Mitigated', usd(v.mitigatedUsd), `${pct(v.mitigatedUsd, v.openUsd)} of the value at open`)}
        ${tile('Time to first contact', span(m.timeTo.firstContact.median), tt(m.timeTo.firstContact))}
        ${tile('Time to acknowledgement', span(m.timeTo.acknowledgement.median), tt(m.timeTo.acknowledgement))}
        ${tile('Time to mitigation', span(m.timeTo.mitigation.median), tt(m.timeTo.mitigation))}
      </div>
      <div class="cases-revalue">
        <button type="button" class="ghost" id="cases-revalue" ${P.case.status === 'closed' || P.job ? raw('disabled') : ''}>Revalue now</button>
        <span class="muted small" id="cases-revalue-note"
          >${P.job
            ? 'Revaluing…'
            : v.lastRevaluedAt
              ? html`Last revalued <span title="${dateTime(v.lastRevaluedAt)}">${relTime(v.lastRevaluedAt)}</span>.`
              : 'Values the targets at the latest block and flags those whose value fell by more than 90% (funds moved, or drained) for you to confirm.'}${v.fundsMovedCandidates
            ? html` <b>${plural(v.fundsMovedCandidates, 'funds-moved candidate')}</b> to confirm or dismiss below.`
            : ''}</span
        >
      </div>
      <figure class="cases-chartfig">
        <figcaption>
          <b>Value reached, by day</b> <span class="muted small">cumulative value at open of the targets contacted, acknowledged and mitigated${m.series.stepDays > 1 ? ` (${m.series.stepDays}-day buckets)` : ''}</span>
        </figcaption>
        <div class="cases-chart" id="cases-chart"></div>
        <ul class="cases-legend" aria-label="Legend">
          <li><span class="sw mit" aria-hidden="true"></span>Mitigated</li>
          <li><span class="sw ack" aria-hidden="true"></span>Acknowledged, not mitigated yet</li>
          <li><span class="sw con" aria-hidden="true"></span>Contacted, no answer yet</li>
        </ul>
        <details class="cases-tableview">
          <summary>Show the numbers</summary>
          <div class="tablewrap">
            <table class="simple">
              <thead>
                <tr><th>${m.series.stepDays > 1 ? 'From' : 'Day'}</th><th class="num">Contacted</th><th class="num">Acknowledged</th><th class="num">Mitigated</th></tr>
              </thead>
              <tbody>
                ${m.series.points
                  .slice()
                  .reverse()
                  .map(
                    (p) => html`<tr>
                      <td>${p.day}</td>
                      <td class="num">${usd(p.contactedUsd)} <span class="faint">(${num(p.contacted)})</span></td>
                      <td class="num">${usd(p.acknowledgedUsd)} <span class="faint">(${num(p.acknowledged)})</span></td>
                      <td class="num">${usd(p.mitigatedUsd)} <span class="faint">(${num(p.mitigated)})</span></td>
                    </tr>`,
                  )}
              </tbody>
            </table>
          </div>
        </details>
      </figure>
    </div>`,
  );
  const host = $('#cases-chart', P.el);
  drawChart(host, m.series.points);
  P.resize?.disconnect();
  if (typeof ResizeObserver === 'function') {
    let w = host.clientWidth;
    P.resize = new ResizeObserver(() => {
      if (Math.abs(host.clientWidth - w) < 8) return;
      w = host.clientWidth;
      drawChart(host, m.series.points);
    });
    P.resize.observe(host);
  }
}

/** A clean max for the y axis: 1, 2, 2.5 or 5 times a power of ten. */
function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
const fmtDay = (t) => new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/**
 * Stacked columns: per day, the value mitigated (bottom), acknowledged but not mitigated, and contacted without an
 * answer yet; the column's height is the value contacted. One-hue ordinal ramp (cases.css). Hover or arrow keys show
 * a day's numbers; the table view has them all.
 */
function drawChart(host, points) {
  const W = Math.max(280, Math.floor(host.clientWidth || 640));
  const H = 220;
  const max = Math.max(0, ...points.map((p) => p.contactedUsd));
  if (!(max > 0)) {
    setHTML(host, html`<p class="cases-chart-empty muted">Nothing contacted yet. The chart fills in as targets are contacted, answer and mitigate.</p>`);
    return;
  }
  const top = niceMax(max);
  const padL = 58;
  const padR = 14;
  const padT = 10;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = points.length;
  const slot = plotW / n;
  const bw = Math.max(2, Math.min(24, slot * 0.62));
  const y = (v) => padT + plotH - (v / top) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top);
  const GAP = 2;
  const R = 4;
  /** A column segment from v0 to v1 (values), with a 2px surface gap below it unless it sits on the baseline. */
  const seg = (x, v0, v1, cls, rounded) => {
    const yb = y(v0) - (v0 > 0 ? GAP : 0);
    const yt = y(v1);
    const h = yb - yt;
    if (h < 0.75) return '';
    const r = rounded ? Math.min(R, h / 2, bw / 2) : 0;
    const d = r
      ? `M${x},${yb}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + bw - r}Q${x + bw},${yt} ${x + bw},${yt + r}V${yb}Z`
      : `M${x},${yb}V${yt}H${x + bw}V${yb}Z`;
    return html`<path class="${cls}" d="${d}"></path>`;
  };
  const cols = points.map((p, i) => {
    const x = padL + i * slot + (slot - bw) / 2;
    const mit = p.mitigatedUsd;
    const ack = p.acknowledgedUsd;
    const con = p.contactedUsd;
    const topCls = con > ack ? 'con' : ack > mit ? 'ack' : 'mit';
    return html`<g class="col" data-i="${i}">
      ${seg(x, 0, mit, 'mit', topCls === 'mit')}${seg(x, mit, ack, 'ack', topCls === 'ack')}${seg(x, ack, con, 'con', topCls === 'con')}
    </g>`;
  });
  const labelIdx = [...new Set([0, Math.floor((n - 1) / 2), n - 1])];
  setHTML(
    host,
    html`<div class="cases-plot" tabindex="0" role="group" aria-label="Value contacted, acknowledged and mitigated by day. Use the left and right arrow keys to read each day.">
        <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
          ${ticks.map(
            (t) => html`<line class="grid" x1="${padL}" x2="${W - padR}" y1="${y(t)}" y2="${y(t)}"></line>
              <text class="tick" x="${padL - 8}" y="${y(t) + 4}" text-anchor="end">${usd(t)}</text>`,
          )}
          ${cols}
          <line class="base" x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}"></line>
          ${labelIdx.map(
            (i) => html`<text class="tick" x="${padL + i * slot + slot / 2}" y="${H - 8}" text-anchor="${n > 1 && i === 0 ? 'start' : n > 1 && i === n - 1 ? 'end' : 'middle'}">${fmtDay(points[i].t)}</text>`,
          )}
          <rect class="cursor" x="0" y="${padT}" width="${Math.max(bw + 6, Math.min(slot, 40))}" height="${plotH}" rx="4" hidden></rect>
        </svg>
        <div class="cases-tip" role="status" hidden></div>
      </div>`,
  );
  const plot = $('.cases-plot', host);
  const tip = $('.cases-tip', host);
  const cursor = $('.cursor', host);
  let active = -1;
  const show = (i) => {
    if (i < 0 || i >= n) return;
    active = i;
    const p = points[i];
    const cx = padL + i * slot + slot / 2;
    const cw = Number(cursor.getAttribute('width'));
    cursor.setAttribute('x', String(cx - cw / 2));
    cursor.removeAttribute('hidden');
    for (const g of $$('.col', host)) g.classList.toggle('on', Number(g.dataset.i) === i);
    setHTML(
      tip,
      html`<div class="tday">${points.length > 1 && P_STEP(points) > 1 ? `From ${p.day}` : p.day}</div>
        <div class="trow"><span class="key con"></span><b>${usd(p.contactedUsd)}</b> contacted <span class="faint">${plural(p.contacted, 'target')}</span></div>
        <div class="trow"><span class="key ack"></span><b>${usd(p.acknowledgedUsd)}</b> acknowledged <span class="faint">${num(p.acknowledged)}</span></div>
        <div class="trow"><span class="key mit"></span><b>${usd(p.mitigatedUsd)}</b> mitigated <span class="faint">${num(p.mitigated)}</span></div>`,
    );
    tip.hidden = false;
    const tw = tip.offsetWidth;
    const left = Math.min(Math.max(4, cx + 12), W - tw - 4);
    tip.style.left = `${cx + 12 + tw > W ? Math.max(4, cx - tw - 12) : left}px`;
    tip.style.top = `${padT + 4}px`;
  };
  const hide = () => {
    active = -1;
    tip.hidden = true;
    cursor.setAttribute('hidden', '');
    for (const g of $$('.col.on', host)) g.classList.remove('on');
  };
  plot.addEventListener('pointermove', (e) => {
    const r = plot.getBoundingClientRect();
    const x = e.clientX - r.left - padL;
    if (x < -slot / 2 || x > plotW + slot / 2) return hide();
    show(Math.max(0, Math.min(n - 1, Math.floor(x / slot))));
  });
  plot.addEventListener('pointerleave', hide);
  plot.addEventListener('blur', hide);
  plot.addEventListener('focus', () => show(active >= 0 ? active : n - 1));
  plot.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      show(Math.max(0, Math.min(n - 1, (active < 0 ? n - 1 : active) + (e.key === 'ArrowLeft' ? -1 : 1))));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      show(e.key === 'Home' ? 0 : n - 1);
    } else if (e.key === 'Escape' && active >= 0) {
      e.preventDefault();
      hide();
    }
  });
}
/** Bucket width in days, from the points' spacing. */
const P_STEP = (points) => (points.length > 1 ? Math.round((points[1].t - points[0].t) / 86_400) : 1);

/* ---------------- targets */

function drawTargets(P) {
  const { list, total } = P.targets;
  const closed = P.case.status === 'closed';
  const page = Math.floor(P.tq.offset / PAGE) + 1;
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const flagged = P.metrics.value.fundsMovedCandidates;
  setHTML(
    $('#cases-targets', P.el),
    html`<div class="cardhead">
        <h2>Targets</h2>
        <span class="muted small">${plural(P.case.targets.total, 'target')}${total !== P.case.targets.total ? ` · ${num(total)} shown by the filters` : ''}</span>
      </div>
      ${contactsBar(P, closed)}
      <div class="cases-filters" role="group" aria-label="Filter the targets">
        <label class="mini"
          >Status
          <select id="cases-t-status">
            <option value="">Any</option>
            ${TARGET_STATUSES.map((s) => html`<option value="${s}">${s}</option>`)}
          </select></label
        >
        <label class="mini"
          >Sort
          <select id="cases-t-sort">
            <option value="rank">List rank</option>
            <option value="value">Value at open</option>
            <option value="now">Value now</option>
            <option value="updated">Recently changed</option>
            <option value="status">Status</option>
          </select></label
        >
        <label class="check cases-checkmini"><input type="checkbox" id="cases-t-flagged" ${P.tq.flagged ? raw('checked') : ''} /> Funds-moved candidates${flagged ? ` (${num(flagged)})` : ''}</label>
        <span class="spacer"></span>
        <button type="button" class="ghost" id="cases-add-toggle" aria-expanded="false" aria-controls="cases-addform" ${closed ? raw('disabled') : ''}>Add targets</button>
      </div>
      <form id="cases-addform" class="cases-addform" hidden novalidate>
        <label class="field"
          ><span class="lbl">Addresses <small>one per line: 0x… (Ethereum) or chain:0x…, e.g. base:0x…</small></span
          ><textarea name="cases-addrs" rows="3" spellcheck="false"></textarea
        ></label>
        <label class="field"><span class="lbl">Or every row of a committed list <small>commitment id: the first 16 characters of its list hash</small></span><input name="cases-from" type="text" maxlength="16" spellcheck="false" autocomplete="off" /></label>
        <div class="row-actions"><button type="submit" class="primary">Add</button><button type="button" class="ghost" data-close-add>Cancel</button></div>
      </form>
      ${list.length
        ? html`<div class="tablewrap">
            <table class="simple cases-ttable">
              <thead>
                <tr>
                  <th class="num">#</th>
                  <th>Chain</th>
                  <th>Contract</th>
                  <th class="num">Value open / now</th>
                  <th>Status</th>
                  <th>Mitigation</th>
                  <th>Contacts</th>
                  <th><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                ${list.map((t) => targetRows(t, closed))}
              </tbody>
            </table>
          </div>`
        : html`<p class="muted cases-none">${P.case.targets.total ? 'No target matches these filters.' : 'No targets yet. Add addresses, or the rows of a committed list.'}</p>`}
      ${pages > 1
        ? html`<nav class="pager cases-pager" aria-label="Target pages">
            <button type="button" class="ghost" data-tpage="prev" ${page === 1 ? raw('disabled') : ''}>‹ Previous</button>
            <span class="pageof">Page ${page} of ${pages}</span>
            <button type="button" class="ghost" data-tpage="next" ${page === pages ? raw('disabled') : ''}>Next ›</button>
          </nav>`
        : ''}`,
  );
  $('#cases-t-status', P.el).value = P.tq.status;
  $('#cases-t-sort', P.el).value = P.tq.sort;
}

const DECLARED_TITLE = 'Declared by this contract alone (its own verified source): it reaches whoever deployed this contract, not necessarily the team. Never send it a report meant for the whole team.';

/**
 * A target's contacts: the team's routes first, what the contract declares for itself marked "declared", a website
 * marked as such (it is not a route), and a note when lookups were still pending when they were read.
 */
function contactsCell(snap) {
  const list = Array.isArray(snap?.list) ? snap.list : [];
  const pending = Array.isArray(snap?.pending) && snap.pending.length ? snap.pending : null;
  const pendingNote = pending ? html`<div class="faint small" title="${`Not looked up yet when these contacts were read: ${pending.join(', ')}`}">lookups pending</div>` : '';
  if (!list.length) return html`<span class="faint">none known</span>${pendingNote}`;
  const shown = list.slice(0, 3);
  return html`${shown.map(
      (x) => html`<div class="${x.scope === 'contract' ? 'cases-declared' : ''}">
        ${x.scope === 'contract' ? html`<span class="faint small" title="${DECLARED_TITLE}">declared:</span> ` : ''}${contactLink(x.value)}${x.note === 'website' ? html` <span class="faint small">website</span>` : ''}
      </div>`,
    )}${list.length > 3 ? html`<div class="faint small">+${list.length - 3} more in the export</div>` : ''}${pendingNote}`;
}

/** The contacts feature runs on this server (the app's GET /api/features); unknown counts as yes. */
function contactsLoaded() {
  const list = store.get('features')?.features;
  return !Array.isArray(list) || list.some((f) => f?.name === 'contacts' && f.ok);
}

/** When the contacts shown were read, how many targets still had lookups pending then, and the Refresh button. */
function contactsBar(P, closed) {
  if (!contactsLoaded()) return '';
  const list = P.targets.list;
  const times = list.map((t) => Number(t.contacts?.asOf)).filter((x) => Number.isFinite(x) && x > 0);
  const oldest = times.length ? Math.min(...times) : null;
  const pending = list.filter((t) => t.contacts?.pending?.length || t.contacts?.job).length;
  return html`<div class="cases-contactsbar small">
    <span class="muted"
      >Contacts ${oldest ? html`read <span title="${dateTime(oldest)}">${relTime(oldest)}</span>` : 'as the targets were added'}${pending
        ? html` · <b>${num(pending)}</b> of the targets on this page still had lookups pending then`
        : ''}.</span
    >
    <button type="button" class="ghost" id="cases-contacts-refresh" ${closed ? raw('disabled') : ''} title="Read every target's contacts again from the contacts feature (the changes are logged per target)">Refresh contacts</button>
  </div>`;
}

function targetRows(t, closed) {
  const key = keyOf(t.chainId, t.address);
  const dis = closed ? raw('disabled') : '';
  return html`<tr data-key="${key}" class="${t.fundsMovedCandidate ? 'cases-flagged' : ''}">
      <td class="num faint">${t.rank ?? ''}</td>
      <td>${chainBadge(t.chainId)}</td>
      <td class="cases-contract">
        <a href="#/contract/${t.chainId}/${t.address}" class="name">${t.name || 'Unverified contract'}</a>
        <span class="addr">${short(t.address)}</span>
        ${t.team ? html`<span class="muted small">${t.team}</span>` : ''}
        ${controlsLine(t.controls)}
      </td>
      <td class="num cases-val">
        ${t.valueOpenUsd === null
          ? html`<span class="faint" title="${t.valueOpenBlock !== null && t.valueOpenBlock !== undefined ? `Its value in the list was incomplete (a valuation adapter had not answered for it): the next revalue values it at the list's block ${num(t.valueOpenBlock)}` : 'No complete value when it was added: its first revalue sets its value at open'}">not valued yet</span>`
          : html`<span>${usd(t.valueOpenUsd)}</span>`}
        <span class="faint small" title="${t.valueLatestAt ? `block ${t.valueLatestBlock}, ${dateTime(t.valueLatestAt)}` : 'not revalued yet'}">${t.valueLatestUsd === null ? 'not revalued' : `now ${usd(t.valueLatestUsd)}`}</span>
        ${t.fundsMovedCandidate
          ? html`<span class="cases-flag"
              ><span class="badge warn" title="Its value fell by more than 90% since the case opened: funds moved, or the contract was drained">funds moved?</span>
              <button type="button" class="link" data-act="confirm-moved" ${dis}>Confirm</button>
              <button type="button" class="link" data-act="dismiss-flag" ${dis}>Dismiss</button></span
            >`
          : dismissedNote(t)}
      </td>
      <td>
        <select data-act="status" aria-label="Status of ${t.name || 'contract'} ${short(t.address)}" ${dis}>
          ${TARGET_STATUSES.map((s) => html`<option value="${s}" ${s === t.status ? raw('selected') : ''}>${s}</option>`)}
        </select>
        <div class="faint small cases-times">
          ${t.firstContactAt ? html`<span title="${dateTime(t.firstContactAt)}">contacted ${relTime(t.firstContactAt)}</span>` : ''}
          ${t.mitigatedAt ? html`<span title="${dateTime(t.mitigatedAt)}"> · mitigated ${relTime(t.mitigatedAt)}</span>` : ''}
        </div>
      </td>
      <td>
        <select data-act="mitigation" aria-label="How ${t.name || 'contract'} ${short(t.address)} was mitigated" ${dis}>
          <option value="" ${t.mitigation ? raw('disabled') : raw('selected')}>—</option>
          ${MITIGATIONS.map((m) => html`<option value="${m}" ${m === t.mitigation ? raw('selected') : ''}>${m}</option>`)}
        </select>
      </td>
      <td class="cases-contacts">${contactsCell(t.contacts)}</td>
      <td class="cases-tactions">
        <button type="button" class="link" data-act="notes" aria-expanded="false">${t.notes ? 'Notes •' : 'Notes'}</button>
        <button type="button" class="link" data-act="log-contact" ${dis}>Log contact</button>
      </td>
    </tr>
    <tr class="cases-notesrow" data-notes-for="${key}" hidden>
      <td colspan="8">
        <label class="field"
          ><span class="lbl">Private notes on ${t.name || short(t.address)} <small>never published; up to 5 KB</small></span
          ><textarea rows="3" data-notes>${t.notes}</textarea></label
        >
        <div class="row-actions">
          <button type="button" class="primary" data-save-notes="${key}" ${dis}>Save notes</button>
          <button type="button" class="ghost" data-close-notes="${key}">Close</button>
        </div>
      </td>
    </tr>`;
}

/** A dismissed funds-moved flag: shown until the value moves again (then the flag comes back by itself). */
function dismissedNote(t) {
  if (!t.fundsMovedDismissedAt || t.status === 'mitigated' || t.status === 'not-affected') return '';
  const at = t.fundsMovedDismissedUsd === null || t.fundsMovedDismissedUsd === undefined ? NaN : Number(t.fundsMovedDismissedUsd);
  const again = 'recovers to 10% of its value at open and falls again';
  const why = !Number.isFinite(at)
    ? `Dismissed ${dateTime(t.fundsMovedDismissedAt)}. It is raised again if the value ${again}.`
    : at >= 1
      ? `Dismissed ${dateTime(t.fundsMovedDismissedAt)} at ${usd(at)}. It is raised again if the value falls below ${usd(at * 0.1)}, or ${again}.`
      : `Dismissed ${dateTime(t.fundsMovedDismissedAt)} at ${usd(at)}. It is raised again only if the value ${again}.`;
  return html`<span class="cases-dismissed faint small" title="${why}">flag dismissed${Number.isFinite(at) ? ` at ${usd(at)}` : ''}<span class="sr-only">. ${why}</span></span>`;
}

const CONTROLLERS = [
  ['owner', 'owner'],
  ['admin', 'admin'],
  ['proxyAdmin', 'proxy admin'],
  ['pendingOwner', 'pending owner'],
  ['factoryAdmin', 'factory admin'],
];
/**
 * Who can act on the contract, from the controls snapshot (the controls enricher's row view, or the full probe
 * shape): the summary and what can be done, with the controllers as a tooltip.
 */
function controlsLine(ctl) {
  if (!ctl || typeof ctl !== 'object') return '';
  const who = [];
  if (isAddr(ctl.controller)) {
    const how = typeof ctl.controllerText === 'string' && ctl.controllerText ? ctl.controllerText : typeof ctl.controllerKind === 'string' ? ctl.controllerKind : '';
    who.push(`controller ${short(ctl.controller)}${how ? ` (${how})` : ''}`);
  }
  for (const [k, label] of CONTROLLERS)
    if (ctl[k] && typeof ctl[k] === 'object' && isAddr(ctl[k].address)) who.push(`${label} ${short(ctl[k].address)}${typeof ctl[k].kind === 'string' ? ` (${ctl[k].kind})` : ''}`);
  const powers = [
    ctl.paused === true ? 'paused' : '',
    ctl.killed === true ? 'killed' : '',
    ctl.paused !== true && ctl.killed !== true && (ctl.pausable === true || ctl.killable === true) ? 'can be paused' : '',
    ctl.upgradeable === true ? 'upgradeable' : '',
  ].filter(Boolean);
  const text = typeof ctl.summary === 'string' && ctl.summary ? ctl.summary : (who[0] ?? '');
  if (!text && !powers.length) return '';
  const asOf = Number.isInteger(ctl.asOfBlock) ? `as of block ${ctl.asOfBlock}` : '';
  return html`<span class="cases-controls muted small" title="${[...who, ...powers, asOf].filter(Boolean).join(' · ')}">${text}${powers.length ? ` · ${powers.join(', ')}` : ''}</span>`;
}

function patchTarget(P, key, body, ok) {
  const k = parseKey(key);
  if (!k) return Promise.resolve(false);
  return attempt(P, () => api(pathFor(P.id, `/targets/${k.chainId}/${k.address}`), { method: 'PATCH', body: { ...body, actor: ACTOR } }), ok);
}

/* ---------------- log */

function brief(v) {
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.$private === 'string') return html`<span class="badge cases-private">private</span>`;
  if (Array.isArray(v) && v.length === 2 && v.every((x) => x === null || typeof x !== 'object')) return html`${String(v[0] ?? '—')} → ${String(v[1] ?? '—')}`;
  if (v === null || typeof v !== 'object') return String(v);
  return JSON.stringify(v).slice(0, 200);
}

/** One line describing an entry (private fields of manual entries are shown: this is the private view). */
function describe(e) {
  const b = e.body;
  if (!b) return html`<span class="err-text">unreadable body</span>`;
  switch (e.kind) {
    case 'case-created':
      return html`“${b.title}” · ${b.severity}${Array.isArray(b.sources) && b.sources.length ? html` · list <code title="${b.sources[0].listHash}">${short(b.sources[0].listHash)}</code>` : ''}`;
    case 'targets-added':
      return html`${plural(b.count, 'target')}${b.listHash ? html` from list <code title="${b.listHash}">${short(b.listHash)}</code>` : ' by address'}${b.openIncomplete
        ? html` · ${plural(b.openIncomplete, 'target')} only partly valued in the list (valued at its block by a revalue)`
        : ''}`;
    case 'status-changed':
      return html`${STATUS_LABEL[b.from] ?? b.from} → ${STATUS_LABEL[b.to] ?? b.to}${b.reopen ? ' (reopened)' : ''}${b.forced ? html` <span class="badge warn">before the embargo ended</span>` : ''}`;
    case 'revalue':
      return html`${usd(b.openUsd)} at open → ${usd(b.nowUsd)} now · ${plural(b.revalued, 'target')} revalued${b.failed ? `, ${num(b.failed)} failed` : ''} · ${plural(b.fundsMovedCandidates, 'funds-moved candidate')}${b.dismissedCandidates
        ? ` (${num(b.dismissedCandidates)} more dismissed earlier)`
        : ''}${b.openValuesSet ? ` · value at open set for ${plural(b.openValuesSet, 'target')}` : ''}${b.incomplete ? ` · ${plural(b.incomplete, 'target')} only partly valued (left as they were)` : ''}${b.openPending
        ? ` · ${plural(b.openPending, 'target')} still without a value at open`
        : ''}`;
    case 'contact-attempt':
      return html`${b.channel}${b.to ? html` to <span class="cases-privtext" title="private">${b.to}</span>` : ''}: <b>${b.outcome}</b>${b.note ? html` · <span class="cases-privtext" title="private">${b.note}</span>` : ''}`;
    case 'response':
    case 'note':
      return html`${b.from ? html`<span class="cases-privtext">${b.from}</span>: ` : ''}<span class="cases-privtext cases-pre" title="private">${b.text}</span>`;
    case 'disclosure':
      return html`${b.text ?? ''}${b.url ? html` ${contactLink(b.url)}` : ''}`;
    case 'target-updated': {
      const order = ['status', 'mitigation', 'fundsMovedFlag', 'team', 'contacts', 'notes'];
      const keys = Object.keys(b)
        .filter((k) => k !== 'dismissedAtUsd')
        .sort((x, y) => (order.indexOf(x) + 1 || 99) - (order.indexOf(y) + 1 || 99));
      const flagAt = Number.isFinite(Number(b.dismissedAtUsd)) && b.dismissedAtUsd !== null ? ` at ${usd(Number(b.dismissedAtUsd))}` : '';
      return html`${keys.map(
        (k, i) =>
          html`${i ? ' · ' : ''}${k === 'fundsMovedFlag' ? 'funds-moved flag' : k}: ${k === 'notes' || k === 'contacts'
            ? html`<span class="cases-privtext cases-clip" title="private">${String(b[k])}</span>`
            : k === 'fundsMovedFlag'
              ? `${brief(b[k])}${flagAt}`
              : brief(b[k])}`,
      )}`;
    }
    default:
      return html`${Object.entries(b).map(([k, v], i) => html`${i ? ' · ' : ''}${k}: ${k === 'notes' || k === 'summary' ? html`<span class="cases-privtext cases-clip" title="private">${String(v)}</span>` : brief(v)}`)}`;
  }
}

function drawLog(P) {
  const closed = P.case.status === 'closed';
  const names = new Map(P.targets.list.map((t) => [keyOf(t.chainId, t.address), t.name]));
  setHTML(
    $('#cases-logsec', P.el),
    html`<div class="cardhead">
        <h2>Log</h2>
        <span class="muted small">append-only, hash-chained · ${plural(P.case.log.entries, 'entry', 'entries')}</span>
        <button type="button" class="ghost" id="cases-verify">Verify chain</button>
      </div>
      <div id="cases-verify-out" role="status"></div>
      <form id="cases-logform" class="cases-logform" novalidate ${closed ? raw('hidden') : ''}>
        <div class="cases-logrow">
          <label class="field"
            ><span class="lbl">Add</span
            ><select name="cases-kind">
              ${Object.entries(MANUAL).map(([k, l]) => html`<option value="${k}">${l}</option>`)}
            </select></label
          >
          <label class="field cases-grow"
            ><span class="lbl">About <small>a target (chain:0x…), or empty for the whole case</small></span
            ><input name="cases-target" type="text" list="cases-target-list" spellcheck="false" autocomplete="off" placeholder="whole case"
          /></label>
          <datalist id="cases-target-list">
            ${P.targets.list.map((t) => html`<option value="${keyOf(t.chainId, t.address)}">${t.name || ''}</option>`)}
          </datalist>
        </div>
        <div class="cases-kindfields" data-for="contact-attempt">
          <div class="cases-logrow">
            <label class="field"><span class="lbl">Channel</span><input name="cases-channel" type="text" list="cases-channels" maxlength="40" autocomplete="off" placeholder="email" /></label>
            <datalist id="cases-channels">${CHANNELS.map((c) => html`<option value="${c}"></option>`)}</datalist>
            <label class="field cases-grow"><span class="lbl">To <small>private</small></span><input name="cases-to" type="text" maxlength="300" autocomplete="off" /></label>
            <label class="field"
              ><span class="lbl">Outcome</span
              ><select name="cases-outcome">
                ${OUTCOMES.map((o) => html`<option value="${o}">${o}</option>`)}
              </select></label
            >
          </div>
          <label class="field"><span class="lbl">Note <small>private</small></span><textarea name="cases-note" rows="2"></textarea></label>
        </div>
        <div class="cases-kindfields" data-for="response" hidden>
          <div class="cases-logrow">
            <label class="field cases-grow"><span class="lbl">From <small>private</small></span><input name="cases-from-who" type="text" maxlength="300" autocomplete="off" /></label>
            <label class="field"><span class="lbl">Channel</span><input name="cases-rchannel" type="text" list="cases-channels" maxlength="40" autocomplete="off" /></label>
          </div>
          <label class="field"><span class="lbl">What they said <small>private</small></span><textarea name="cases-rtext" rows="3"></textarea></label>
        </div>
        <div class="cases-kindfields" data-for="note" hidden>
          <label class="field"><span class="lbl">Note <small>private</small></span><textarea name="cases-ntext" rows="3"></textarea></label>
        </div>
        <div class="cases-kindfields" data-for="disclosure" hidden>
          <label class="field"><span class="lbl">Advisory link <small>https only; published at disclosure</small></span><input name="cases-url" type="url" maxlength="500" autocomplete="off" placeholder="https://" /></label>
          <label class="field"><span class="lbl">Text <small>published at disclosure</small></span><textarea name="cases-dtext" rows="2"></textarea></label>
        </div>
        <div class="row-actions"><button type="submit" class="primary">Add to log</button><span class="muted small">Private fields are kept here and published only as salted hashes.</span></div>
      </form>
      <ol class="cases-log" reversed>
        ${P.log.map((e) => {
          const t = parseKey(e.target);
          return html`<li class="cases-entry k-${e.kind.replace(/[^a-z-]/g, '')}">
            <div class="cases-entry-head">
              <span class="seq">#${e.seq}</span>
              <span class="badge">${KIND_LABEL[e.kind] ?? e.kind}</span>
              ${t
                ? html`<a class="small" href="#/contract/${t.chainId}/${t.address}">${names.get(e.target) || short(t.address)}</a> <span class="faint small">${chainName(t.chainId)}</span>`
                : ''}
              <span class="spacer"></span>
              <span class="muted small" title="${dateTime(e.at)}">${relTime(e.at)} · ${e.actor}</span>
            </div>
            <div class="cases-entry-body">${describe(e)}</div>
            <div class="cases-entry-hash"><code title="${e.hash}">${e.hash.slice(0, 16)}…</code> <button type="button" class="link" data-copy-hash="${e.hash}">copy hash</button></div>
          </li>`;
        })}
      </ol>
      ${P.logDone ? '' : html`<div class="more"><button type="button" class="ghost" id="cases-log-more">Show older entries</button></div>`}`,
  );
}

function showKindFields(P) {
  const form = $('#cases-logform', P.el);
  if (!form) return;
  const kind = form.elements['cases-kind'].value;
  for (const f of $$('.cases-kindfields', form)) f.hidden = f.dataset.for !== kind;
}

function logBody(form) {
  const v = (n) => form.elements[n]?.value.trim() ?? '';
  const kind = form.elements['cases-kind'].value;
  const drop = (o) => Object.fromEntries(Object.entries(o).filter(([, x]) => x !== ''));
  if (kind === 'contact-attempt') return drop({ channel: v('cases-channel') || 'email', to: v('cases-to'), outcome: v('cases-outcome'), note: v('cases-note') });
  if (kind === 'response') return drop({ text: v('cases-rtext'), from: v('cases-from-who'), channel: v('cases-rchannel') });
  if (kind === 'note') return { text: v('cases-ntext') };
  return drop({ url: v('cases-url'), text: v('cases-dtext') });
}

/* ---------------- events */

function wireCase(P) {
  const el = P.el;
  el.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const btn = t.closest('button');
    if (!btn || btn.disabled || isBusy(btn)) return;

    if (btn.id === 'cases-advance' || btn.id === 'cases-back') {
      const to = btn.dataset.to;
      const early = btn.id === 'cases-advance' && to === 'disclosed' && P.case.embargoUntil && P.case.embargoUntil > Date.now() / 1000;
      if ((early || to === 'disclosed' || to === 'closed') && btn.id === 'cases-advance' && Date.now() > P.confirmUntil) {
        P.confirmUntil = Date.now() + 6000;
        btn.textContent = early ? 'Click again to disclose before the embargo ends' : to === 'disclosed' ? 'Click again to publish the log' : 'Click again to close the case';
        setTimeout(() => {
          if (btn.isConnected && Date.now() > P.confirmUntil) drawHead(P);
        }, 6100);
        return;
      }
      P.confirmUntil = 0;
      setBusy(btn, true);
      await attempt(P, () => api(pathFor(P.id), { method: 'PATCH', body: { status: to, force: early ? true : undefined, actor: ACTOR } }), `Moved to ${STATUS_LABEL[to].toLowerCase()}`);
      setBusy(btn, false);
      $(`#${btn.id}`, el)?.focus();
      return;
    }
    if (btn.id === 'cases-edit') {
      const form = $('#cases-editform', el);
      form.hidden = !form.hidden;
      btn.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) {
        form.elements['cases-title'].value = P.case.title;
        form.elements['cases-severity'].value = P.case.severity;
        form.elements['cases-summary'].value = P.case.summary;
        form.elements['cases-title'].focus();
      }
      return;
    }
    if (btn.matches('[data-close-edit]')) {
      $('#cases-editform', el).hidden = true;
      $('#cases-edit', el)?.setAttribute('aria-expanded', 'false');
      $('#cases-edit', el)?.focus();
      return;
    }
    if (btn.id === 'cases-embargo-edit') {
      const form = $('#cases-embargo-form', el);
      form.hidden = !form.hidden;
      btn.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) {
        form.elements['cases-embargo'].value = toLocalInput(P.case.embargoUntil);
        form.elements['cases-embargo'].focus();
      }
      return;
    }
    if (btn.matches('[data-clear-embargo]')) {
      await attempt(P, () => api(pathFor(P.id), { method: 'PATCH', body: { embargoUntil: null, actor: ACTOR } }), 'Embargo cleared');
      return;
    }
    if (btn.id === 'cases-copy-public') {
      const disclosed = P.case.status === 'disclosed' || P.case.status === 'closed';
      await copyAndToast(
        `${location.origin}/api/cases/public/${P.case.publicSlug}.md`,
        disclosed ? 'Public log link copied: it shows the full log, every private field as a salted hash' : 'Public log link copied: it shows only hashes until you disclose',
      );
      return;
    }
    if (btn.id === 'cases-revalue') return startRevalue(P, btn);
    if (btn.id === 'cases-contacts-refresh') {
      setBusy(btn, true);
      btn.textContent = 'Reading contacts…';
      let r = null;
      const ok = await attempt(P, async () => {
        r = await api(pathFor(P.id, '/contacts/refresh'), { method: 'POST', body: { actor: ACTOR } });
      });
      if (!ok && btn.isConnected) {
        setBusy(btn, false);
        btn.textContent = 'Refresh contacts';
      }
      if (r)
        toast(
          `Contacts read again for ${plural(r.targets, 'target')}: ${num(r.changed)} changed${r.pending ? `; ${num(r.pending)} still lack some lookups${r.jobs?.length ? ' (a background lookup is running: refresh again when it is done)' : ''}` : ''}.`,
          { kind: 'ok', ms: r.pending ? 8000 : 4000 },
        );
      $('#cases-contacts-refresh', el)?.focus();
      return;
    }
    if (btn.id === 'cases-verify') {
      setBusy(btn, true);
      try {
        const v = await api(pathFor(P.id, '/verify'));
        setHTML(
          $('#cases-verify-out', el),
          v.ok
            ? html`<p class="cases-verify ok"><span class="badge ok">verified</span> ${plural(v.entries, 'entry', 'entries')} recomputed; every hash and link holds. Head <code>${v.head}</code></p>`
            : html`<p class="cases-verify bad"><span class="badge hot">broken</span> The chain breaks at entry ${v.firstBroken.seq}: ${v.firstBroken.reason}</p>`,
        );
      } catch (ex) {
        toast(ex?.message ?? String(ex), { kind: 'error' });
      } finally {
        setBusy(btn, false);
      }
      return;
    }
    if (btn.id === 'cases-log-more') {
      setBusy(btn, true);
      try {
        await loadLog(P, false);
        drawLog(P);
        showKindFields(P);
        // The log was redrawn (its "Load more" with it): focus the new one, else the log's newest entry.
        refocus(el, 'cases-log-more');
      } catch (ex) {
        setBusy(btn, false);
        toast(ex?.message ?? String(ex), { kind: 'error' });
      }
      return;
    }
    if (btn.dataset.copyHash) return copyAndToast(btn.dataset.copyHash, 'Entry hash copied');
    if (btn.id === 'cases-add-toggle') {
      const form = $('#cases-addform', el);
      form.hidden = !form.hidden;
      btn.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) form.elements['cases-addrs'].focus();
      return;
    }
    if (btn.matches('[data-close-add]')) {
      $('#cases-addform', el).hidden = true;
      $('#cases-add-toggle', el)?.setAttribute('aria-expanded', 'false');
      $('#cases-add-toggle', el)?.focus();
      return;
    }
    if (btn.dataset.tpage) {
      P.tq.offset = Math.max(0, P.tq.offset + (btn.dataset.tpage === 'next' ? PAGE : -PAGE));
      await reloadTargets(P);
      $('#cases-targets', el)?.scrollIntoView({ block: 'start' });
      return;
    }
    const row = btn.closest('tr[data-key]');
    const key = row?.dataset.key ?? btn.dataset.saveNotes ?? btn.dataset.closeNotes;
    if (btn.dataset.act === 'notes' && row) {
      const notesRow = $(`tr[data-notes-for="${CSS.escape(key)}"]`, el);
      notesRow.hidden = !notesRow.hidden;
      btn.setAttribute('aria-expanded', String(!notesRow.hidden));
      if (!notesRow.hidden) $('textarea', notesRow)?.focus();
      return;
    }
    if (btn.dataset.closeNotes) return closeNotes(P, key);
    if (btn.dataset.saveNotes) {
      const notesRow = $(`tr[data-notes-for="${CSS.escape(key)}"]`, el);
      await patchTarget(P, key, { notes: $('textarea', notesRow).value }, 'Notes saved');
      return;
    }
    if (btn.dataset.act === 'confirm-moved') return void patchTarget(P, key, { mitigation: 'funds-moved' }, 'Confirmed: funds moved');
    if (btn.dataset.act === 'dismiss-flag') return void patchTarget(P, key, { dismissFlag: true }, 'Flag dismissed');
    if (btn.dataset.act === 'log-contact') {
      const form = $('#cases-logform', el);
      form.elements['cases-kind'].value = 'contact-attempt';
      form.elements['cases-target'].value = key;
      showKindFields(P);
      form.scrollIntoView({ block: 'center' });
      form.elements['cases-channel'].focus();
    }
  });

  el.addEventListener('change', async (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.id === 'cases-t-status' || t.id === 'cases-t-sort' || t.id === 'cases-t-flagged') {
      P.tq = { status: $('#cases-t-status', el).value, sort: $('#cases-t-sort', el).value, flagged: $('#cases-t-flagged', el).checked, offset: 0 };
      await reloadTargets(P);
      $(`#${t.id}`, el)?.focus();
      return;
    }
    if (t.matches?.('select[name="cases-kind"]')) return showKindFields(P);
    const row = t.closest('tr[data-key]');
    if (!row) return;
    const key = row.dataset.key;
    if (t.dataset.act === 'status') {
      if (t.value === 'mitigated') {
        // A mitigated target needs a kind: pick it in the next column (that also sets the status).
        const prev = P.targets.list.find((x) => keyOf(x.chainId, x.address) === key)?.status ?? 'new';
        t.value = prev;
        const m = $('select[data-act="mitigation"]', row);
        m.focus();
        toast('Choose how it was mitigated in the Mitigation column.');
        return;
      }
      await patchTarget(P, key, { status: t.value }, `Status: ${t.value}`);
      return;
    }
    if (t.dataset.act === 'mitigation' && t.value) await patchTarget(P, key, { mitigation: t.value }, `Mitigated: ${t.value}`);
  });

  el.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    e.preventDefault();
    const submit = $('button[type="submit"]', form);
    if (isBusy(submit)) return; // a request of this form is running
    if (form.id === 'cases-editform') {
      setBusy(submit, true);
      const ok = await attempt(
        P,
        () =>
          api(pathFor(P.id), {
            method: 'PATCH',
            body: { title: form.elements['cases-title'].value, severity: form.elements['cases-severity'].value, summary: form.elements['cases-summary'].value, actor: ACTOR },
          }),
        'Case updated',
      );
      setBusy(submit, false);
      if (ok) $('#cases-edit', el)?.focus();
      return;
    }
    if (form.id === 'cases-embargo-form') {
      const v = form.elements['cases-embargo'].value;
      const t = v ? fromLocalInput(v) : null;
      if (v && !t) return toast('That is not a date.', { kind: 'error' });
      await attempt(P, () => api(pathFor(P.id), { method: 'PATCH', body: { embargoUntil: t, actor: ACTOR } }), t ? 'Embargo set' : 'Embargo cleared');
      return;
    }
    if (form.id === 'cases-addform') {
      const from = form.elements['cases-from'].value.trim();
      const lines = form.elements['cases-addrs'].value
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const targets = lines.map((l) => (l.includes(':') ? [l.slice(0, l.lastIndexOf(':')), l.slice(l.lastIndexOf(':') + 1)] : [1, l]));
      if (!from && !targets.length) return toast('Paste addresses, or a commitment id.', { kind: 'error' });
      if (from && !COMMITMENT.test(from)) return toast('A commitment id is 16 hex characters.', { kind: 'error' });
      setBusy(submit, true);
      let res = null;
      const ok = await attempt(P, async () => {
        res = await api(pathFor(P.id, '/targets'), { method: 'POST', body: from ? { from, actor: ACTOR } : { targets, actor: ACTOR } });
      });
      if (ok && res) {
        const notes = Array.isArray(res.warnings) ? res.warnings.filter((w) => typeof w === 'string') : [];
        toast(`Added ${plural(res.added, 'target')}${res.skipped ? ` (${num(res.skipped)} already in the case)` : ''}.${notes.length ? ` ${notes.join(' ')}` : ''}`, {
          kind: 'ok',
          ms: notes.length ? 10_000 : 2600,
        });
      }
      setBusy(submit, false);
      refocus(el, 'cases-add-toggle');
      return;
    }
    if (form.id === 'cases-logform') {
      const kind = form.elements['cases-kind'].value;
      const target = form.elements['cases-target'].value.trim();
      const body = logBody(form);
      setBusy(submit, true);
      const ok = await attempt(P, () => api(pathFor(P.id, '/log'), { method: 'POST', body: { kind, target: target || undefined, body, actor: ACTOR } }), `${MANUAL[kind]} added to the log`);
      setBusy(submit, false);
      if (ok) {
        showKindFields(P);
        $('#cases-logform select[name="cases-kind"]', el)?.focus();
      }
    }
  });

  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const t = e.target instanceof Element ? e.target : null;
    const notes = t?.closest('tr[data-notes-for]');
    if (notes) {
      e.preventDefault();
      closeNotes(P, notes.dataset.notesFor);
      return;
    }
    for (const [form, toggle] of [
      ['#cases-editform', '#cases-edit'],
      ['#cases-embargo-form', '#cases-embargo-edit'],
      ['#cases-addform', '#cases-add-toggle'],
    ]) {
      const f = $(form, el);
      if (f && !f.hidden && f.contains(t)) {
        e.preventDefault();
        f.hidden = true;
        $(toggle, el)?.setAttribute('aria-expanded', 'false');
        $(toggle, el)?.focus();
        return;
      }
    }
  });
}

function closeNotes(P, key) {
  const notesRow = $(`tr[data-notes-for="${CSS.escape(key)}"]`, P.el);
  if (!notesRow) return;
  notesRow.hidden = true;
  const btn = $(`tr[data-key="${CSS.escape(key)}"] [data-act="notes"]`, P.el);
  btn?.setAttribute('aria-expanded', 'false');
  btn?.focus();
}

async function reloadTargets(P) {
  busy(P, true);
  try {
    await loadTargets(P);
    drawTargets(P);
    drawLog(P);
    showKindFields(P);
    const pages = Math.max(1, Math.ceil(P.targets.total / PAGE));
    announce(P, `${plural(P.targets.total, 'target')} shown${pages > 1 ? `, page ${Math.floor(P.tq.offset / PAGE) + 1} of ${pages}` : ''}.`);
  } catch (e) {
    toast(e?.message ?? String(e), { kind: 'error' });
  } finally {
    busy(P, false);
  }
}

async function startRevalue(P, btn) {
  if (isBusy(btn)) return;
  setBusy(btn, true);
  const note = $('#cases-revalue-note', P.el);
  let job;
  try {
    job = (await api(pathFor(P.id, '/revalue'), { method: 'POST', body: { block: 'latest' } })).job;
  } catch (e) {
    setBusy(btn, false);
    toast(e?.message ?? String(e), { kind: 'error' });
    return;
  }
  P.job = job.id;
  if (note) note.textContent = 'Revaluing at the latest block…';
  const stop = every(1500, async () => {
    if (P.gone) return stop();
    const j = await api(`/api/jobs/${encodeURIComponent(P.job)}`);
    const n = $('#cases-revalue-note', P.el);
    if (j.status === 'queued' || j.status === 'running') {
      if (n) n.textContent = j.progress?.total ? `Revaluing… ${num(j.progress.done)} of ${num(j.progress.total)} targets` : 'Revaluing…';
      return;
    }
    stop();
    P.stops = P.stops.filter((s) => s !== stop);
    P.job = null;
    if (j.status === 'done') {
      const r = j.result ?? {};
      toast(
        `Revalued ${num(r.revalued)} of ${num(r.targets)} targets: ${plural(r.flagged ?? 0, 'funds-moved candidate')}${r.dismissed ? ` (${num(r.dismissed)} dismissed earlier, still down)` : ''}${r.openFilled
          ? `; value at open set for ${num(r.openFilled)}`
          : ''}${r.incomplete ? `; ${num(r.incomplete)} only partly valued (left as they were, asked again next time)` : ''}${r.openPending ? `; ${num(r.openPending)} still without a value at open` : ''}`,
        { kind: 'ok', ms: r.incomplete || r.openPending ? 8000 : 5000 },
      );
    } else toast(`Revalue ${j.status}: ${j.error ?? ''}`, { kind: 'error' });
    const had = btn.isConnected && document.activeElement === btn;
    await refresh(P).catch(() => undefined);
    setBusy(btn, false);
    // The case was redrawn: "Revalue now" again, where keyboard focus was (or fell to the page).
    if (had || document.activeElement === document.body || !document.activeElement) $('#cases-revalue', P.el)?.focus();
  }, { immediate: false });
  P.stops.push(stop);
}
