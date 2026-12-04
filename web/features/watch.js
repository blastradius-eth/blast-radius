// watch browser module: keep disclosure lists current.
//   views    #/watch (watchlists with their run history, webhooks with their delivery log, discovery settings)
//            #/watch-alerts (the alert inbox: unread first, filters, mark read; each alert links to the drawer and
//            to its run's commitment)
//   results  "Watch this search": a name + interval form that turns the search on screen into a watchlist
//   nav      an unread counter on Alerts (polled every 30 s; polling pauses while the tab is hidden)
// Everything registers at module top level; pure helpers live in ./watch/logic.js. Every value from the API is
// escaped through html`` (watchlist and webhook names are user input; contract names are attacker-controlled).

import {
  $,
  $$,
  addStylesheet,
  api,
  chainBadge,
  chainName,
  chains,
  contractHref,
  copyAndToast,
  dateTime,
  duration,
  every,
  html,
  isAddr,
  num,
  plural,
  refreshNavBadges,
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
import {
  ALERT_KINDS,
  DEFAULT_INTERVAL,
  KIND_BADGE,
  KIND_LABELS,
  alertText,
  alertsPath,
  commitmentPath,
  compareHref,
  defaultName,
  discoveryLabel,
  discoveryLastRun,
  discoveryRunParams,
  discoveryVia,
  filtersQuery,
  formatInterval,
  intervalChoices,
  optionLabel,
  parseQueryText,
  plainName,
  querySummary,
  readFilters,
  runChanges,
  runHeld,
  watchBody,
} from './watch/logic.js';

addStylesheet(new URL('./watch.css', import.meta.url));

const ID = /^\d{1,12}$/;
const PAGE_SIZE = 50;

registerView({ id: 'watch', title: 'Watch', nav: 'Watch', order: 17, group: 'monitor', icon: 'eye', render: renderWatch });
registerView({ id: 'watch-alerts', title: 'Alerts', nav: 'Alerts', order: 18, group: 'monitor', icon: 'bell', render: renderAlerts });

registerNavBadge({
  id: 'watch:unread',
  viewId: 'watch-alerts',
  everyMs: 30_000,
  kind: 'hot',
  label: (n) => `${n} unread watch ${Number(n) === 1 ? 'alert' : 'alerts'}`,
  poll: async () => (await api('/api/watch/alerts/count')).unread || null,
});

/** The query the user ran (the form's own copy when it is the result on screen), else the server's. */
const queryOf = (result) => {
  const q = store.get('query');
  return q && typeof q === 'object' && store.get('result') === result ? q : (result?.query ?? null);
};

registerResultAction({
  id: 'watch:watch-search',
  order: 70,
  label: 'Watch this search',
  title: 'Re-run this bug signature on a schedule and get alerts for new deployments, value moves and contracts that leave the list',
  enabled: (result) => !!queryOf(result),
  run: async (result) => {
    const list = await watchDialog({ mode: 'result', query: queryOf(result) });
    if (list) {
      toast(`Watching “${list.name}”${list.baselineJob ? ' — its first run sets the baseline now' : list.enabled ? ' — the first scheduled run sets the baseline' : ' — paused: Run now sets the baseline'}`, { kind: 'ok' });
      refreshNavBadges();
    }
    // The toolbar is redrawn once this settles: give focus back to this action's button then.
    setTimeout(() => {
      if (location.hash.startsWith('#/search')) $('[data-action="watch:watch-search"]')?.focus();
    }, 0);
  },
});

/* ------------------------------------------------------------------ shared bits */

/**
 * Mark a button busy while its work runs, without disabling it: a disabled button drops keyboard focus to the page
 * (the core's result actions do the same). Handlers ignore a busy button.
 */
function setBusy(b, on) {
  if (!b) return;
  b.classList.toggle('busy', on);
  if (on) b.setAttribute('aria-disabled', 'true');
  else b.removeAttribute('aria-disabled');
}
const isBusy = (b) => b?.getAttribute('aria-disabled') === 'true';

const errHtml = (e) => html`<p class="err">${e?.message ?? String(e)}</p>`;
const loading = () => html`<p class="muted"><span class="spinner"></span>Loading…</p>`;
const when = (t) => (t ? html`<span title="${dateTime(t)}">${relTime(t)}</span>` : html`<span class="faint">—</span>`);
const statusBadge = (s, running) => {
  if (running) return html`<span class="badge st-running">running</span>`;
  if (!s) return html`<span class="badge">not run yet</span>`;
  const cls = s === 'failed' ? 'st-failed' : s === 'ok' || s === 'baseline' ? 'st-done' : s === 'running' ? 'st-running' : s === 'cancelled' || s === 'superseded' ? 'st-cancelled' : '';
  return html`<span class="badge ${cls}">${s}</span>`;
};
/**
 * every() skips a tick while the tab is hidden, its first one included: a view rendered in a background tab would show
 * "Loading…" until the next poll (up to 30 s after it is shown). Poll once as soon as it is shown. Returns the cleanup.
 */
function pokeWhenShown(stop) {
  if (!document.hidden) return () => {};
  const onShow = () => {
    if (document.hidden) return;
    document.removeEventListener('visibilitychange', onShow);
    stop.poke();
  };
  document.addEventListener('visibilitychange', onShow);
  return () => document.removeEventListener('visibilitychange', onShow);
}
/** The badge class of a delivery (or a webhook's last delivery) status. */
const deliveryBadge = (status) => (status === 'ok' ? 'ok' : status === 'failed' ? 'hot' : status === 'skipped' || status === 'unconfirmed' ? 'warn' : 'info');
const hasSearchUx = () => (store.get('features')?.features ?? []).some((f) => f && f.name === 'search-ux' && f.ok);

/**
 * Re-render a region, keeping keyboard focus on the same control (matched by data-fkey) when it is still there. A
 * control that was disabled during its own request lost focus to the body: V.focusKey remembers it for this repaint.
 */
function keepFocus(region, paint) {
  const a = document.activeElement;
  let key = a && region.contains(a) ? a.dataset?.fkey : null;
  if (!key && V?.focusKey && (!a || a === document.body)) key = V.focusKey;
  paint();
  if (!key) return;
  const el = region.querySelector(`[data-fkey="${CSS.escape(key)}"]`);
  if (!el) return;
  el.focus({ preventScroll: true });
  if (V && V.focusKey === key) V.focusKey = null;
}

/** A small modal: resolves true when the user confirms. */
function confirmDialog({ title, body, confirmLabel = 'Delete' }) {
  const d = document.createElement('dialog');
  d.className = 'watch-dialog watch-confirm';
  d.setAttribute('aria-labelledby', 'watch-confirm-title');
  setHTML(
    d,
    html`<form method="dialog">
      <h2 id="watch-confirm-title">${title}</h2>
      <p>${body}</p>
      <div class="row-actions">
        <button type="submit" class="primary" value="yes">${confirmLabel}</button>
        <button type="submit" class="ghost" value="no" autofocus>Cancel</button>
      </div>
    </form>`,
  );
  document.body.append(d);
  return new Promise((resolve) => {
    d.addEventListener('close', () => {
      resolve(d.returnValue === 'yes');
      d.remove();
    });
    d.showModal();
  });
}

/* ------------------------------------------------------------------ the watchlist form */

let openDialog = null;

/**
 * The watchlist form, as a modal. mode 'result' (Watch this search: the query comes from the results), 'new' (a
 * query from a preset or as JSON) or 'edit' (an existing list). Resolves with the saved list, or null.
 */
async function watchDialog({ mode, query = null, list = null }) {
  openDialog?.close();
  const [hooksRes, presetsRes] = await Promise.allSettled([api('/api/watch/webhooks'), mode === 'new' ? api('/api/presets') : Promise.resolve([])]);
  const hooks = hooksRes.status === 'fulfilled' ? (hooksRes.value.webhooks ?? []) : [];
  const presets = presetsRes.status === 'fulfilled' && Array.isArray(presetsRes.value) ? presetsRes.value : [];
  const q = mode === 'edit' ? list.query : query;
  const rules = list?.rules ?? {};
  const interval = list?.intervalSec ?? DEFAULT_INTERVAL;
  const title = mode === 'edit' ? `Edit “${list.name}”` : mode === 'new' ? 'New watchlist' : 'Watch this search';
  const chosen = new Set(list?.webhookIds ?? []);
  const d = document.createElement('dialog');
  d.className = 'watch-dialog';
  d.setAttribute('aria-labelledby', 'watch-dlg-title');
  setHTML(
    d,
    html`<form method="dialog" novalidate>
      <div class="watch-dhead">
        <h2 id="watch-dlg-title">${title}</h2>
        <button type="button" class="icon-btn" data-cancel aria-label="Close">✕</button>
      </div>
      <p class="hint">
        ${mode === 'edit'
          ? 'A new query starts over: the next run sets a new baseline.'
          : 'It re-runs this bug signature at the latest block on a schedule and compares each list with the one before. The first run sets the baseline and raises no alerts.'}
      </p>
      ${mode === 'edit' && list.running
        ? html`<p class="callout warn small watch-runnote" role="status">A run is in progress. If you change the query, that run is discarded when it ends and the new query runs next; other changes apply to it.</p>`
        : ''}
      ${mode === 'result' ? html`<p class="watch-qsum mono small">${querySummary(q)}</p>` : ''}
      ${mode !== 'result'
        ? html`${mode === 'new' && presets.length
              ? html`<label class="field"
                  ><span class="lbl">Start from a preset</span
                  ><select name="watch-preset">
                    <option value="">—</option>
                    ${presets.map((p) => html`<option value="${p.id}">${p.title}</option>`)}
                  </select></label
                >`
              : ''}
            <label class="field"
              ><span class="lbl">Query <small>JSON, as POST /api/query takes it; block and limit are ignored (runs value at latest)</small></span
              ><textarea name="watch-query" rows="5" spellcheck="false"></textarea
            ></label>`
        : ''}
      <label class="field"><span class="lbl">Name</span><input name="watch-name" maxlength="120" required spellcheck="false" autocomplete="off" /></label>
      <div class="row2">
        <label class="field"
          ><span class="lbl">Run every</span
          ><select name="watch-interval">
            ${intervalChoices(interval).map((c) => html`<option value="${c.sec}">${c.label}</option>`)}
          </select></label
        >
        <label class="field"
          ><span class="lbl">New matches worth at least <small>USD, empty: any</small></span
          ><input name="watch-min-usd" inputmode="decimal" spellcheck="false" placeholder="any"
        /></label>
      </div>
      <div class="row2">
        <label class="field"
          ><span class="lbl">Alert on value moves of <small>% (empty: 50, “off”; drops: at most 90)</small></span
          ><input name="watch-change-pct" inputmode="decimal" spellcheck="false" placeholder="50"
        /></label>
        <label class="check watch-enabled"><input type="checkbox" name="watch-enabled" /> Run on schedule</label>
      </div>
      <fieldset class="watch-hookpick">
        <legend>Webhooks <small class="muted">get this watchlist’s alerts, and only these</small></legend>
        ${hooks.length
          ? hooks.map(
              (h) =>
                html`<label class="check"
                  ><input type="checkbox" name="watch-hook" value="${h.id}" ${chosen.has(h.id) ? 'checked' : ''} /> ${h.name} <span class="faint mono small">${h.url}</span>${h.enabled
                    ? ''
                    : html` <span class="badge warn">off</span>`}</label
                >`,
            )
          : html`<p class="faint small">None yet: add one on the <a href="#/watch" data-leave>Watch</a> page (this form closes).</p>`}
      </fieldset>
      ${mode !== 'edit'
        ? html`<label class="check"><input type="checkbox" name="watch-run-now" checked /> Run it now to set the baseline <small class="muted">(also when it does not run on a schedule)</small></label>`
        : ''}
      <div class="watch-formerr" role="alert"></div>
      <div class="row-actions">
        <button type="submit" class="primary">${mode === 'edit' ? 'Save' : 'Watch'}</button>
        <button type="button" class="ghost" data-cancel>Cancel</button>
      </div>
    </form>`,
  );
  const f = d.querySelector('form');
  const el = (n) => f.elements[n];
  el('watch-name').value = mode === 'edit' ? list.name : q ? defaultName(q) : '';
  el('watch-interval').value = String(interval);
  el('watch-enabled').checked = mode === 'edit' ? list.enabled : true;
  if (rules.minUsd) el('watch-min-usd').value = String(rules.minUsd);
  else if (mode === 'result' && Number(q?.minUsd) > 0) el('watch-min-usd').value = String(q.minUsd);
  if (mode === 'edit') el('watch-change-pct').value = rules.changePct === null ? 'off' : String(rules.changePct ?? '');
  if (el('watch-query')) el('watch-query').value = q ? JSON.stringify(q, null, 2) : '';
  el('watch-preset')?.addEventListener('change', (e) => {
    const p = presets.find((x) => x.id === e.target.value);
    if (!p) return;
    const pq = { ...p.query };
    delete pq.block;
    el('watch-query').value = JSON.stringify(pq, null, 2);
    if (!el('watch-name').value.trim()) el('watch-name').value = p.title.slice(0, 120);
  });
  document.body.append(d);
  openDialog = d;
  return new Promise((resolve) => {
    let saved = null;
    d.addEventListener('close', () => {
      if (openDialog === d) openDialog = null;
      d.remove();
      resolve(saved);
    });
    d.addEventListener('click', (e) => {
      if (e.target === d || (e.target instanceof Element && e.target.closest('[data-cancel]'))) d.close();
      // An in-app link leaves the form: close it, so the page it opens is not rendered under a modal.
      else if (e.target instanceof Element && e.target.closest('a[data-leave]')) d.close();
    });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errBox = d.querySelector('.watch-formerr');
      let qv;
      if (mode === 'result') qv = q;
      else {
        const parsed = parseQueryText(el('watch-query').value);
        if (parsed.error) {
          setHTML(errBox, html`<p class="err">${parsed.error}</p>`);
          el('watch-query').focus();
          return;
        }
        qv = parsed.query;
        if (mode === 'edit' && JSON.stringify(qv) === JSON.stringify(list.query)) qv = undefined; // unchanged: keep the baseline
      }
      const { body, error } = watchBody({
        name: el('watch-name').value,
        interval: el('watch-interval').value,
        minUsd: el('watch-min-usd').value,
        changePct: el('watch-change-pct').value,
        query: qv,
        webhookIds: $$('input[name="watch-hook"]', f)
          .filter((x) => x.checked)
          .map((x) => Number(x.value)),
        enabled: el('watch-enabled').checked,
        runNow: mode === 'edit' ? undefined : el('watch-run-now')?.checked,
        edit: mode === 'edit',
      });
      if (error) {
        setHTML(errBox, html`<p class="err">${error}</p>`);
        return;
      }
      const btn = f.querySelector('button[type="submit"]');
      if (isBusy(btn)) return; // already saving: a second press does nothing
      setBusy(btn, true);
      try {
        const res =
          mode === 'edit' ? await api(`/api/watch/lists/${list.id}`, { method: 'PATCH', body: { ...body, runNow: undefined } }) : await api('/api/watch/lists', { method: 'POST', body });
        saved = res.job ? { ...res.list, baselineJob: res.job.id ?? true } : res.list;
        d.close();
      } catch (e2) {
        setBusy(btn, false);
        setHTML(errBox, errHtml(e2));
      }
    });
    d.showModal();
    (mode === 'new' ? el('watch-preset') ?? el('watch-query') : el('watch-name')).focus();
  });
}

/* ------------------------------------------------------------------ #/watch */

let V = null;

function renderWatch(el) {
  V = { el, lists: [], hooks: [], settings: null, open: new Set(), runs: new Map(), logs: new Set(), deliveries: new Map(), sig: {}, fast: 0 };
  const mine = V;
  setHTML(
    el,
    html`<h1 class="page-title">Watch</h1>
      <p class="lede">
        A disclosure does not end with the first list: factories keep cloning and forks keep deploying. A watchlist re-runs a bug signature on a schedule,
        compares the new list with the last one, and raises an <a href="#/watch-alerts">alert</a> for every new deployment, big value move and contract that
        left the list. Every run is hash-committed like any search.
      </p>
      <section class="card watch-card" aria-labelledby="watch-lists-title">
        <div class="cardhead">
          <h2 id="watch-lists-title">Watchlists</h2>
          <span class="muted small" id="watch-lists-note"></span>
          <button type="button" class="ghost" data-act="new-list" data-fkey="new-list">New watchlist</button>
        </div>
        <div id="watch-lists">${loading()}</div>
      </section>
      <section class="card watch-card" aria-labelledby="watch-hooks-title">
        <div class="cardhead">
          <h2 id="watch-hooks-title">Webhooks</h2>
          <span class="muted small">signed POSTs of a watchlist’s alerts</span>
          <button type="button" class="ghost" data-act="new-hook" data-fkey="new-hook" aria-expanded="false" aria-controls="watch-hookform">Add webhook</button>
        </div>
        <div id="watch-secret" hidden></div>
        <form id="watch-hookform" class="watch-hookform" hidden novalidate>
          <div class="row2">
            <label class="field"><span class="lbl">URL <small>https only</small></span><input name="watch-hook-url" inputmode="url" autocapitalize="off" maxlength="2000" spellcheck="false" autocomplete="off" placeholder="https://hooks.example.org/blast" /></label>
            <label class="field"><span class="lbl">Name <small>optional</small></span><input name="watch-hook-name" maxlength="120" spellcheck="false" autocomplete="off" /></label>
          </div>
          <fieldset class="watch-hookpick" id="watch-hook-lists"></fieldset>
          <div class="watch-formerr" role="alert"></div>
          <div class="row-actions"><button type="submit" class="primary">Add webhook</button><button type="button" class="ghost" data-act="cancel-hook">Cancel</button></div>
        </form>
        <div id="watch-hooks">${loading()}</div>
      </section>
      <section class="card watch-card" aria-labelledby="watch-disc-title">
        <div class="cardhead">
          <h2 id="watch-disc-title">Discovery</h2>
          <span class="muted small">find new deployments between runs</span>
        </div>
        <p class="hint">
          Looks for contracts verified since the last look (Blockscout, or Sourcify’s keyless listing where Blockscout cannot reach the chain) and new
          children of known factories, indexes them within a budget, then runs the chain’s watchlists when it found something. It spends Etherscan calls
          (one per factory and per new contract; clones are free), so it is off until you turn it on.
        </p>
        <div id="watch-disc">${loading()}</div>
      </section>`,
  );
  el.addEventListener('click', onWatchClick);
  el.addEventListener('change', onWatchChange);
  $('#watch-hookform', el).addEventListener('submit', onHookSubmit);
  // Escape closes the add-webhook form it opened (focus goes back to its button).
  $('#watch-hookform', el).addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#watch-hookform', el).hidden) {
      e.preventDefault();
      toggleHookForm(false);
    }
  });
  // ...and the one-time secret box (after "I stored it" or Escape, the secret is gone from the page).
  $('#watch-secret', el).addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      hideSecret();
      $('[data-act="new-hook"]', el)?.focus();
    }
  });
  const stop = every(
    () => (V?.fast > Date.now() ? 3000 : 15_000),
    () => (V === mine ? refreshWatch() : undefined),
  );
  V.poke = stop.poke;
  const unshown = pokeWhenShown(stop);
  return () => {
    stop();
    unshown();
    openDialog?.close();
    if (V === mine) V = null;
  };
}

/** Poll faster for a while (after "Run now", so the run's result shows up quickly). */
const hurry = (ms = 60_000) => {
  if (!V) return;
  const wasFast = V.fast > Date.now();
  V.fast = Math.max(V.fast, Date.now() + ms);
  if (!wasFast) V.poke?.();
};

async function refreshWatch() {
  const mine = V;
  const [l, h, s] = await Promise.allSettled([api('/api/watch/lists'), api('/api/watch/webhooks'), api('/api/watch/settings')]);
  if (V !== mine || !V) return;
  if (l.status === 'fulfilled') V.lists = l.value.lists ?? [];
  if (h.status === 'fulfilled') V.hooks = h.value.webhooks ?? [];
  if (s.status === 'fulfilled') V.settings = s.value;
  paintIfChanged('lists', l.status === 'fulfilled' ? JSON.stringify([V.lists, V.hooks.map((x) => [x.id, x.name])]) : null, () => paintLists(l));
  paintIfChanged('hooks', h.status === 'fulfilled' ? JSON.stringify([V.hooks, V.lists.map((x) => [x.id, x.name])]) : null, () => paintHooks(h));
  // A discovery row being edited is left alone until it is saved, so polling never undoes the edit.
  if (!V.discDirty) paintIfChanged('disc', s.status === 'fulfilled' ? JSON.stringify(V.settings) : null, () => paintDiscovery(s));
  for (const id of V.open) void loadRuns(id);
  for (const id of V.logs) void loadDeliveries(id);
}

/** Repaint a region only when its data changed (so polling never resets what the user is doing there). */
function paintIfChanged(key, sig, paint) {
  if (sig !== null && V.sig[key] === sig) return;
  V.sig[key] = sig;
  paint();
}

function paintLists(res) {
  const host = $('#watch-lists', V.el);
  if (!host) return;
  if (res.status === 'rejected') return setHTML(host, errHtml(res.reason));
  const note = $('#watch-lists-note', V.el);
  if (note) note.textContent = V.lists.length ? plural(V.lists.length, 'watchlist') : '';
  if (V.lists.some((w) => w.running)) hurry(10_000);
  keepFocus(host, () =>
    setHTML(
      host,
      V.lists.length
        ? html`<div class="tablewrap">
            <table class="simple watch-table">
              <thead>
                <tr><th>Watchlist</th><th>Last run</th><th>Next run</th><th>New since</th><th>Schedule</th><th><span class="sr-only">Actions</span></th></tr>
              </thead>
              <tbody>
                ${V.lists.map((w) => listRow(w))}
              </tbody>
            </table>
          </div>`
        : html`<div class="empty watch-empty">
            <p>No watchlists yet.</p>
            <p class="faint">Run a search and press “Watch this search” above the results, or start one here with <b>New watchlist</b>.</p>
          </div>`,
    ),
  );
}

function listRow(w) {
  const open = V.open.has(w.id);
  const hookNames = w.webhookIds.map((id) => V.hooks.find((h) => h.id === id)?.name ?? `#${id}`);
  return html`<tr data-list="${w.id}">
      <td class="watch-namecell">
        <b>${w.name}</b>
        <div class="mono small muted watch-sum">${String(w.summary ?? '').replaceAll(' · ', '\u00a0· ')}</div>
        <div class="watch-meta">
          ${w.chains.map((c) => chainBadge(c))} <span class="faint small wm-fact">every ${w.interval}</span>
          ${w.rules.minUsd ? html`<span class="faint small wm-fact">new ≥ ${usd(w.rules.minUsd)}</span>` : ''}
          ${w.baselinePartial ? html`<span class="badge warn" title="every run so far was a partial list (a regex scan hit its time budget): new matches are alerted only for contracts indexed since">baseline partial</span>` : ''}
          ${hookNames.length ? html`<span class="faint small wm-fact">webhooks: ${hookNames.join(', ')}</span>` : ''}
        </div>
      </td>
      <td>
        ${statusBadge(w.lastStatus, w.running)} ${when(w.lastRunAt)}
        ${w.lastStatus === 'failed' && w.lastError ? html`<div class="err-text small watch-errline">${w.lastError}</div>` : ''}
        ${w.failStreak > 1 ? html`<div class="faint small">${w.failStreak} failures in a row</div>` : ''}
      </td>
      <td>${w.enabled ? when(w.nextRunAt) : html`<span class="faint">paused</span>`}</td>
      <td>${w.unread ? html`<a href="#/watch-alerts?unread=1&amp;watch=${w.id}" class="badge hot" data-fkey="unread:${w.id}">${num(w.unread)} unread</a>` : html`<span class="faint">—</span>`}</td>
      <td>
        <button type="button" class="watch-switch" role="switch" aria-checked="${w.enabled ? 'true' : 'false'}" data-act="toggle-list" data-id="${w.id}" data-fkey="toggle-list:${w.id}" aria-label="${`Run “${w.name}” on schedule`}">
          <span class="watch-knob" aria-hidden="true"></span><span>${w.enabled ? 'On' : 'Off'}</span>
        </button>
      </td>
      <td>
        <div class="row-actions watch-actions">
          <button
            type="button"
            class="ghost ${w.running ? 'busy' : ''}"
            data-act="run-list"
            data-id="${w.id}"
            data-fkey="run-list:${w.id}"
            aria-label="${`Run now: ${w.name}`}"
            ${w.running ? html`aria-disabled="true" title="running"` : ''}
          >
            Run now
          </button>
          <button type="button" class="ghost" data-act="history" data-id="${w.id}" data-fkey="history:${w.id}" aria-label="${`History: ${w.name}`}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="watch-runs-${w.id}">History</button>
          <button type="button" class="ghost" data-act="edit-list" data-id="${w.id}" data-fkey="edit-list:${w.id}" aria-label="${`Edit: ${w.name}`}">Edit</button>
          <button type="button" class="ghost" data-act="delete-list" data-id="${w.id}" data-fkey="delete-list:${w.id}" aria-label="${`Delete: ${w.name}`}">Delete</button>
        </div>
      </td>
    </tr>
    <tr class="watch-runsrow" id="watch-runs-${w.id}" ${open ? '' : 'hidden'}>
      <td colspan="6"><div class="watch-runs" data-runs="${w.id}">${open ? runsTable(w.id) : ''}</div></td>
    </tr>`;
}

function runsTable(id) {
  const runs = V.runs.get(id);
  if (!runs) return loading();
  if (runs instanceof Error) return errHtml(runs);
  if (!runs.length) return html`<p class="faint">No runs yet.</p>`;
  const compare = hasSearchUx();
  return html`<table class="simple watch-runtable">
    <thead>
      <tr><th>Run</th><th>Status</th><th class="num">Deployments</th><th class="num">At risk</th><th>Changes</th><th>Commitment</th></tr>
    </thead>
    <tbody>
      ${runs.map((r) => {
        const cmp = compare ? compareHref(r.prevCommitmentId, r.commitmentId) : null;
        const json = commitmentPath(r.commitmentId);
        return html`<tr>
          <td>${when(r.startedAt)} <span class="faint small">${r.trigger}</span><div class="faint small mono">#${r.id}${r.tookMs ? ` · ${duration(r.tookMs / 1000)}` : ''}</div></td>
          <td>${statusBadge(r.status)}${r.partial ? html` <span class="badge warn" title="a regex scan hit its time budget: nothing was reported gone">partial</span>` : ''}${r.truncated
              ? html` <span class="badge warn" title="more deployments matched than the watch keeps (5,000)">cut</span>`
              : ''}${r.error ? html`<div class="err-text small watch-errline">${r.error}</div>` : ''}</td>
          <td class="num">${r.deployments === null ? '—' : num(r.deployments)}</td>
          <td class="num">${r.totalUsd === null ? '—' : usd(r.totalUsd)}</td>
          <td>
            ${runChanges(r.summary, r.status) || html`<span class="faint">—</span>`}${r.summary?.alerts ? html` <span class="faint small">(${plural(r.summary.alerts, 'alert')})</span>` : ''}
            ${runHeld(r.summary)
              ? html`<div class="faint small watch-held" title="An incomplete value is a lower bound. A run asks again for the parts that did not answer (passes). A drop alerts when the new value has every part the reference had; otherwise it is held, and alerted anyway after 2 runs in a row."
                  >${runHeld(r.summary)}</div>`
              : ''}
          </td>
          <td>
            ${json
              ? html`<a class="mono small" href="${json}" target="_blank" rel="noopener noreferrer" title="the stored, hash-committed list (JSON)">${r.commitmentId}</a>
                  <a class="link small" href="${commitmentPath(r.commitmentId, '.csv')}" download>CSV</a>`
              : html`<span class="faint">—</span>`}
            ${cmp ? html`<a class="link small" href="${cmp}" title="what changed since the previous run">compare with previous</a>` : ''}
          </td>
        </tr>`;
      })}
    </tbody>
  </table>`;
}

async function loadRuns(id) {
  const mine = V;
  try {
    const { runs } = await api(`/api/watch/lists/${id}/runs?limit=10`);
    if (V !== mine) return;
    V.runs.set(id, runs ?? []);
  } catch (e) {
    if (V !== mine) return;
    V.runs.set(id, e instanceof Error ? e : new Error(String(e)));
  }
  const host = V.el.querySelector(`[data-runs="${id}"]`);
  if (host && V.open.has(id)) keepFocus(host, () => setHTML(host, runsTable(id)));
}

function paintHooks(res) {
  const host = $('#watch-hooks', V.el);
  if (!host) return;
  if (res.status === 'rejected') return setHTML(host, errHtml(res.reason));
  paintHookListsPick();
  keepFocus(host, () =>
    setHTML(
      host,
      V.hooks.length
        ? html`<div class="tablewrap">
            <table class="simple watch-table">
              <thead>
                <tr><th>Webhook</th><th>Status</th><th>Last delivery</th><th>Watchlists</th><th><span class="sr-only">Actions</span></th></tr>
              </thead>
              <tbody>
                ${V.hooks.map((h) => hookRow(h))}
              </tbody>
            </table>
          </div>`
        : html`<p class="faint">No webhooks yet. A webhook gets a signed JSON POST with the alerts of the watchlists it is linked to, and nothing else.</p>`,
    ),
  );
}

function hookRow(h) {
  const open = V.logs.has(h.id);
  const lists = h.watchIds.map((id) => V.lists.find((w) => w.id === id)?.name ?? `#${id}`);
  return html`<tr data-hook="${h.id}">
      <td><b>${h.name}</b><div class="mono small muted">${h.url}</div></td>
      <td>
        ${h.enabled ? html`<span class="badge ok">on</span>` : html`<span class="badge warn">off</span>`}
        ${h.failCount ? html`<span class="faint small">${plural(h.failCount, 'failure')} in a row</span>` : ''}
        ${h.disabledReason ? html`<div class="faint small">${h.disabledReason}</div>` : ''}
      </td>
      <td>${h.lastStatus ? html`<span class="badge ${deliveryBadge(h.lastStatus)}">${h.lastStatus}</span> ${when(h.lastDeliveryAt)}` : html`<span class="faint">never</span>`}</td>
      <td>${lists.length ? lists.join(', ') : html`<span class="faint">none (link it from a watchlist’s Edit)</span>`}</td>
      <td>
        <div class="row-actions watch-actions">
          <button type="button" class="ghost" data-act="test-hook" data-id="${h.id}" data-fkey="test-hook:${h.id}" aria-label="${`Send test: ${h.name}`}">Send test</button>
          <button type="button" class="ghost" data-act="log-hook" data-id="${h.id}" data-fkey="log-hook:${h.id}" aria-label="${`Deliveries: ${h.name}`}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="watch-log-${h.id}">Deliveries</button>
          <button type="button" class="ghost" data-act="toggle-hook" data-id="${h.id}" data-fkey="toggle-hook:${h.id}" aria-label="${`${h.enabled ? 'Turn off' : 'Turn on'}: ${h.name}`}">${h.enabled ? 'Turn off' : 'Turn on'}</button>
          <button type="button" class="ghost" data-act="rotate-hook" data-id="${h.id}" data-fkey="rotate-hook:${h.id}" aria-label="${`New secret: ${h.name}`}">New secret</button>
          <button type="button" class="ghost" data-act="delete-hook" data-id="${h.id}" data-fkey="delete-hook:${h.id}" aria-label="${`Delete: ${h.name}`}">Delete</button>
        </div>
      </td>
    </tr>
    <tr class="watch-runsrow" id="watch-log-${h.id}" ${open ? '' : 'hidden'}>
      <td colspan="5"><div class="watch-runs" data-log="${h.id}">${open ? deliveriesTable(h.id) : ''}</div></td>
    </tr>`;
}

function deliveriesTable(id) {
  const list = V.deliveries.get(id);
  if (!list) return loading();
  if (list instanceof Error) return errHtml(list);
  if (!list.length) return html`<p class="faint">No deliveries yet.</p>`;
  return html`<table class="simple watch-runtable">
    <thead>
      <tr><th>When</th><th>Event</th><th>Status</th><th class="num">Time</th><th>Answer</th></tr>
    </thead>
    <tbody>
      ${list.map(
        (d) => html`<tr>
          <td>${when(d.createdAt)}<div class="faint small mono">${d.id}</div></td>
          <td>${d.event === 'blast-radius.test' ? 'test' : html`${plural(d.alertCount, 'alert')}${d.more ? html` <span class="faint small">+${num(d.more)} in the inbox</span>` : ''}`}${d.watchId ? html`<div class="faint small">watchlist #${d.watchId}</div>` : ''}</td>
          <td>
            <span class="badge ${deliveryBadge(d.status)}">${d.status}</span>
            ${d.httpStatus ? html`<span class="mono small">HTTP ${d.httpStatus}</span>` : ''} ${d.errorCode ? html`<span class="mono small">${d.errorCode}</span>` : ''}
            ${d.attempts > 1 ? html`<span class="faint small">${d.attempts} attempts</span>` : ''}
            ${d.error ? html`<div class="faint small">${d.error}</div>` : ''}
          </td>
          <td class="num">${d.durationMs === null ? '—' : `${num(d.durationMs)} ms`}</td>
          <td>${d.responseExcerpt ? html`<code class="watch-excerpt">${d.responseExcerpt}</code>` : html`<span class="faint">—</span>`}</td>
        </tr>`,
      )}
    </tbody>
  </table>`;
}

async function loadDeliveries(id) {
  const mine = V;
  try {
    const { deliveries } = await api(`/api/watch/deliveries?webhook=${id}&limit=20`);
    if (V !== mine) return;
    V.deliveries.set(id, deliveries ?? []);
  } catch (e) {
    if (V !== mine) return;
    V.deliveries.set(id, e instanceof Error ? e : new Error(String(e)));
  }
  const host = V.el.querySelector(`[data-log="${id}"]`);
  if (host && V.logs.has(id)) keepFocus(host, () => setHTML(host, deliveriesTable(id)));
}

/** The watchlist checkboxes of the add-webhook form. */
function paintHookListsPick() {
  const host = $('#watch-hook-lists', V.el);
  if (!host) return;
  const picked = new Set($$('input[name="watch-hook-list"]', host).filter((x) => x.checked).map((x) => x.value));
  setHTML(
    host,
    html`<legend>Send it the alerts of <small class="muted">(optional; you can link it later)</small></legend>
      ${V.lists.length
        ? V.lists.map((w) => html`<label class="check"><input type="checkbox" name="watch-hook-list" value="${w.id}" ${picked.has(String(w.id)) ? 'checked' : ''} /> ${w.name}</label>`)
        : html`<p class="faint small">No watchlists yet.</p>`}`,
  );
}

function showSecret(webhook, secret, signing) {
  const host = $('#watch-secret', V?.el ?? document);
  if (!host) return;
  host.hidden = false;
  setHTML(
    host,
    html`<div class="callout warn watch-secretbox" role="status">
      <p><b>Signing secret for “${webhook.name}”.</b> It is shown this once: store it now (you can make a new one later, which replaces it).</p>
      <p><code class="watch-secret" id="watch-secret-value">${secret}</code> <button type="button" class="ghost" data-act="copy-secret">Copy</button></p>
      <p class="small">${signing?.signature ?? ''} ${signing?.advice ?? ''}</p>
      <div class="row-actions"><button type="button" class="ghost" data-act="hide-secret">I stored it</button></div>
    </div>`,
  );
  host.dataset.secret = secret;
  host.querySelector('[data-act="copy-secret"]')?.focus();
}
function hideSecret() {
  const host = $('#watch-secret', V?.el ?? document);
  if (!host) return;
  host.hidden = true;
  delete host.dataset.secret;
  setHTML(host, '');
}

async function onHookSubmit(e) {
  e.preventDefault();
  const f = e.currentTarget;
  const errBox = f.querySelector('.watch-formerr');
  const url = f.elements['watch-hook-url'].value.trim();
  if (!/^https?:\/\//i.test(url)) {
    setHTML(errBox, html`<p class="err">Give the webhook’s https:// URL.</p>`);
    f.elements['watch-hook-url'].focus();
    return;
  }
  const body = { url, name: f.elements['watch-hook-name'].value.trim() || undefined };
  const watchIds = $$('input[name="watch-hook-list"]', f)
    .filter((x) => x.checked)
    .map((x) => Number(x.value));
  if (watchIds.length) body.watchIds = watchIds;
  const btn = f.querySelector('button[type="submit"]');
  if (isBusy(btn)) return;
  setBusy(btn, true);
  try {
    const res = await api('/api/watch/webhooks', { method: 'POST', body });
    f.reset();
    setHTML(errBox, '');
    toggleHookForm(false);
    showSecret(res.webhook, res.secret, res.signing);
    toast(`Webhook “${res.webhook.name}” added`, { kind: 'ok' });
    V?.poke?.();
  } catch (err) {
    setHTML(errBox, errHtml(err));
  } finally {
    setBusy(btn, false);
  }
}

function toggleHookForm(show) {
  const f = $('#watch-hookform', V.el);
  const b = $('[data-act="new-hook"]', V.el);
  f.hidden = !show;
  b?.setAttribute('aria-expanded', show ? 'true' : 'false');
  if (show) {
    paintHookListsPick();
    f.elements['watch-hook-url'].focus();
  } else b?.focus();
}

function paintDiscovery(res) {
  const host = $('#watch-disc', V.el);
  if (!host) return;
  if (res.status === 'rejected') return setHTML(host, errHtml(res.reason));
  const s = V.settings;
  const known = new Set((chains() ?? []).map((c) => c.id));
  const ids = (s.chains ?? Object.keys(s.discovery.chains).map(Number)).filter((id) => known.size === 0 || known.has(id));
  const lim = s.limits;
  const numInput = (name, val, [lo, hi], label) =>
    html`<input class="watch-num" name="${name}" type="number" min="${lo}" max="${hi}" step="1" value="${val}" aria-label="${label}" />`;
  keepFocus(host, () =>
    setHTML(
      host,
      html`<div class="tablewrap">
          <table class="simple watch-table watch-disctable">
            <thead>
              <tr>
                <th>Chain</th><th>On</th><th>Languages</th><th>Every <small>min</small></th><th>Pages</th><th>Factories</th><th>Fetch</th><th>Etherscan calls <small>max</small></th><th>Last run</th>
                <th><span class="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              ${ids.map((id) => {
                const c = s.discovery.chains[String(id)];
                const st = s.state?.[String(id)];
                const last = discoveryLastRun(st?.lastResult);
                const src = s.sources?.[String(id)] ?? null;
                const nm = chainName(id);
                return html`<tr data-disc="${id}">
                  <td>
                    ${chainBadge(id, { long: true })}
                    ${src
                      ? src.via === 'sourcify'
                        ? html`<div class="faint small" title="${src.reason ?? ''}">via Sourcify (keyless, every language${src.everyMin > c.everyMin ? `; at most every ${src.everyMin} min` : ''})</div>`
                        : src.via === 'blockscout'
                          ? html`<div class="faint small" title="${src.reason ?? ''}">via Blockscout${src.reason ? ' (not confirmed yet)' : ''}</div>`
                          : html`<div class="small ${c.enabled ? 'err-text' : 'faint'}" title="${src.reason ?? ''}">${c.enabled ? '⚠ ' : ''}nothing can list this chain now</div>`
                      : ''}
                  </td>
                  <td><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''} aria-label="${`Scheduled discovery on ${nm}`}" /></td>
                  <td class="watch-langs">
                    <label class="check"><input type="checkbox" name="lang-vyper" ${c.languages.includes('vyper') ? 'checked' : ''} /> Vyper</label>
                    <label class="check"><input type="checkbox" name="lang-solidity" ${c.languages.includes('solidity') ? 'checked' : ''} /> Solidity</label>
                  </td>
                  <td>${numInput('everyMin', c.everyMin, lim.everyMin, `Minutes between runs on ${nm}`)}</td>
                  <td>${numInput('maxPages', c.maxPages, lim.maxPages, src?.via === 'sourcify' ? `Sourcify pages per run on ${nm} (200 each, at most 5)` : `Blockscout pages per language and run on ${nm}`)}</td>
                  <td>${numInput('maxFactories', c.maxFactories, lim.maxFactories, `Factories rescanned per run on ${nm}`)}</td>
                  <td>${numInput('maxFetch', c.maxFetch, lim.maxFetch, `Addresses fetched per run on ${nm}`)}</td>
                  <td>${numInput('maxEtherscanCalls', c.maxEtherscanCalls, lim.maxEtherscanCalls, `Etherscan calls per run on ${nm}`)}</td>
                  <td>
                    ${st?.lastRunAt ? when(st.lastRunAt) : html`<span class="faint">never</span>`}
                    ${last ? html`<div class="faint small">${last.counts}</div>` : ''}
                    ${last?.errors.length
                      ? html`<div class="small err-text watch-discerr" title="${last.errors.join('\n')}">
                          ⚠ ${last.failed ? 'could not list: ' : ''}${plural(last.errors.length, 'error')}: ${last.errors[0].slice(0, 160)}${last.errors[0].length > 160 ? '…' : ''}
                        </div>`
                      : ''}
                    ${last?.notes.length ? html`<div class="faint small" title="${last.notes.join('\n')}">${last.notes[0].slice(0, 160)}${last.notes[0].length > 160 ? '…' : ''}</div>` : ''}
                  </td>
                  <td>
                    <div class="row-actions watch-actions">
                      <button type="button" class="ghost" data-act="save-disc" data-id="${id}" data-fkey="save-disc:${id}" aria-label="${`Save: ${nm} discovery`}">Save</button>
                      <button type="button" class="ghost" data-act="run-disc" data-id="${id}" data-fkey="run-disc:${id}" aria-label="${`Run now: ${nm} discovery`}">Run now</button>
                    </div>
                  </td>
                </tr>`;
              })}
            </tbody>
          </table>
        </div>
        <p class="faint small">
          The scheduler ${s.scheduler?.off ? html`is <b>paused</b> (BLAST_WATCH_SCHEDULER=off)` : html`checks for due work every ${formatInterval((s.scheduler?.tickMs ?? 60000) / 1000)}`}. Run now
          starts a <code>watch:discover</code> job with the budgets shown in its row (saved or not); its progress is on the <a href="#/index">Index</a> page.
          Sourcify’s listing has no language filter and a daily page budget shared with <code>discover sourcify</code>, so a chain listed there runs at most every
          30 minutes.
        </p>`,
    ),
  );
}

function discRowValues(tr) {
  const v = (n) => tr.querySelector(`[name="${n}"]`);
  const languages = ['vyper', 'solidity'].filter((l) => v(`lang-${l}`).checked);
  const out = { enabled: v('enabled').checked, languages };
  for (const k of ['everyMin', 'maxPages', 'maxFactories', 'maxFetch', 'maxEtherscanCalls']) out[k] = Number(v(k).value);
  return out;
}

function onWatchChange(e) {
  const t = e.target;
  if (V && t instanceof Element && t.closest('[data-disc]')) V.discDirty = true;
}

async function onWatchClick(e) {
  const btn = e.target instanceof Element ? e.target.closest('[data-act]') : null;
  if (!btn || !V) return;
  const act = btn.dataset.act;
  const id = ID.test(btn.dataset.id ?? '') ? Number(btn.dataset.id) : null;
  const list = id !== null ? V.lists.find((w) => w.id === id) : null;
  const hook = id !== null ? V.hooks.find((h) => h.id === id) : null;
  // A busy button (its request still running) or a watchlist's Run now while it runs: nothing to do.
  if (isBusy(btn)) return;
  const busy = async (fn) => {
    // The button stays focusable while busy (aria-disabled); a repaint keeps focus on its data-fkey twin, and a
    // control the action removed (a deleted row) hands focus to what the action names below.
    if (btn.dataset.fkey) V.focusKey = btn.dataset.fkey;
    setBusy(btn, true);
    try {
      await fn();
    } catch (err) {
      toast(err?.message ?? String(err), { kind: 'error' });
    } finally {
      setBusy(btn, false);
      const twin = btn.isConnected ? btn : btn.dataset.fkey ? V?.el.querySelector(`[data-fkey="${CSS.escape(btn.dataset.fkey)}"]`) : null;
      if (twin && (document.activeElement === document.body || !document.activeElement)) {
        twin.focus({ preventScroll: true });
        if (V?.focusKey === btn.dataset.fkey) V.focusKey = null;
      }
    }
  };
  switch (act) {
    case 'new-list': {
      const saved = await watchDialog({ mode: 'new' });
      if (saved) {
        toast(`Watchlist “${saved.name}” created${saved.baselineJob ? ': its first run sets the baseline now' : saved.enabled ? '' : ' (paused: Run now sets the baseline)'}`, { kind: 'ok' });
        hurry();
      }
      $('[data-act="new-list"]', V?.el ?? document)?.focus();
      return;
    }
    case 'edit-list': {
      if (!list) return;
      const saved = await watchDialog({ mode: 'edit', list });
      if (saved) {
        toast('Saved', { kind: 'ok' });
        V?.poke?.();
      }
      $(`[data-fkey="edit-list:${id}"]`, V?.el ?? document)?.focus();
      return;
    }
    case 'toggle-list':
      if (!list) return;
      return busy(async () => {
        await api(`/api/watch/lists/${id}`, { method: 'PATCH', body: { enabled: !list.enabled } });
        V?.poke?.();
      });
    case 'run-list':
      if (!list) return;
      return busy(async () => {
        const { deduped } = await api(`/api/watch/lists/${id}/run`, { method: 'POST', body: {} });
        toast(deduped ? 'A run of this watchlist is already queued or running' : `Running “${list.name}”…`, { kind: 'info' });
        hurry();
      });
    case 'history': {
      if (id === null) return;
      const open = !V.open.has(id);
      if (open) V.open.add(id);
      else V.open.delete(id);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      const row = $(`#watch-runs-${id}`, V.el);
      if (row) row.hidden = !open;
      if (open) {
        const host = V.el.querySelector(`[data-runs="${id}"]`);
        if (host) setHTML(host, runsTable(id));
        void loadRuns(id);
      }
      return;
    }
    case 'delete-list':
      if (!list) return;
      if (!(await confirmDialog({ title: `Delete “${list.name}”?`, body: 'Its runs, alerts and delivery log go too. The stored commitments of its runs stay.' }))) return btn.focus();
      return busy(async () => {
        await api(`/api/watch/lists/${id}`, { method: 'DELETE' });
        V?.open.delete(id);
        toast('Watchlist deleted', { kind: 'ok' });
        refreshNavBadges();
        V?.poke?.();
        $('[data-act="new-list"]', V?.el ?? document)?.focus();
      });
    case 'new-hook':
      return toggleHookForm($('#watch-hookform', V.el).hidden);
    case 'cancel-hook':
      return toggleHookForm(false);
    case 'test-hook':
      if (!hook) return;
      return busy(async () => {
        const { delivery: d } = await api(`/api/watch/webhooks/${id}/test`, { method: 'POST', body: {} });
        toast(
          d.status === 'ok' ? `Test delivered: HTTP ${d.httpStatus} in ${num(d.durationMs)} ms` : `Test failed: ${d.errorCode ?? d.status}${d.httpStatus ? ` (HTTP ${d.httpStatus})` : ''}${d.error ? ` — ${d.error}` : ''}`,
          { kind: d.status === 'ok' ? 'ok' : 'error' },
        );
        if (V?.logs.has(id)) void loadDeliveries(id);
        V?.poke?.();
      });
    case 'log-hook': {
      if (id === null) return;
      const open = !V.logs.has(id);
      if (open) V.logs.add(id);
      else V.logs.delete(id);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      const row = $(`#watch-log-${id}`, V.el);
      if (row) row.hidden = !open;
      if (open) void loadDeliveries(id);
      return;
    }
    case 'toggle-hook':
      if (!hook) return;
      return busy(async () => {
        await api(`/api/watch/webhooks/${id}`, { method: 'PATCH', body: { enabled: !hook.enabled } });
        V?.poke?.();
      });
    case 'rotate-hook':
      if (!hook) return;
      if (!(await confirmDialog({ title: `New secret for “${hook.name}”?`, body: 'The old secret stops working at once: update the receiver with the new one.', confirmLabel: 'Make a new secret' })))
        return btn.focus();
      return busy(async () => {
        const res = await api(`/api/watch/webhooks/${id}/rotate`, { method: 'POST', body: {} });
        showSecret(res.webhook, res.secret, res.signing);
      });
    case 'delete-hook':
      if (!hook) return;
      if (!(await confirmDialog({ title: `Delete the webhook “${hook.name}”?`, body: 'It is unlinked from every watchlist and its delivery log goes too.' }))) return btn.focus();
      return busy(async () => {
        await api(`/api/watch/webhooks/${id}`, { method: 'DELETE' });
        V?.logs.delete(id);
        toast('Webhook deleted', { kind: 'ok' });
        V?.poke?.();
        $('[data-act="new-hook"]', V?.el ?? document)?.focus();
      });
    case 'copy-secret': {
      const s = $('#watch-secret', V.el)?.dataset.secret;
      if (s) await copyAndToast(s, 'Secret copied');
      return;
    }
    case 'hide-secret':
      hideSecret();
      $('[data-act="new-hook"]', V.el)?.focus();
      return;
    case 'save-disc': {
      const tr = btn.closest('[data-disc]');
      if (!tr || id === null) return;
      const values = discRowValues(tr);
      if (!values.languages.length) return toast('Pick at least one language', { kind: 'error' });
      return busy(async () => {
        const res = await api('/api/watch/settings', { method: 'PUT', body: { discovery: { chains: { [String(id)]: values } } } });
        if (!V) return;
        V.settings = res;
        V.discDirty = false;
        V.sig.disc = JSON.stringify(res);
        paintDiscovery({ status: 'fulfilled' });
        toast(`Discovery on ${chainName(id)} ${values.enabled ? 'is on' : 'saved (off)'}`, { kind: 'ok' });
      });
    }
    case 'run-disc': {
      if (id === null) return;
      // The budgets the row shows, saved or not (what the hint promises).
      const tr = btn.closest('[data-disc]');
      const params = tr ? discoveryRunParams(id, discRowValues(tr)) : { chainId: id, trigger: 'manual' };
      if (tr && !discRowValues(tr).languages.length) return toast('Pick at least one language', { kind: 'error' });
      return busy(async () => {
        const res = await api('/api/jobs', { method: 'POST', body: { type: 'watch:discover', params } });
        toast(res.deduped ? `Discovery on ${chainName(id)} is already queued or running` : `Discovery on ${chainName(id)} started (job ${res.job?.id ?? ''})`, { kind: 'info' });
        hurry(120_000);
      });
    }
    default:
  }
}

/* ------------------------------------------------------------------ #/watch-alerts */

let A = null;

async function renderAlerts(el, params) {
  A = { el, f: readFilters(params.query), alerts: [], total: 0, selected: new Set(), lists: [], sig: null };
  const mine = A;
  setHTML(
    el,
    html`<h1 class="page-title">Alerts</h1>
      <p class="lede">What changed on your <a href="#/watch">watchlists</a>: new deployments running watched code, big value moves, contracts that left a list, what discovery found, and runs that failed. Unread first.</p>
      <div class="watch-filters" role="group" aria-label="Filter the alerts">
        <label class="check"><input type="checkbox" id="wa-unread" /> Unread only</label>
        <label class="mini"
          >Kind
          <select id="wa-kind">
            <option value="">all</option>
            ${ALERT_KINDS.map((k) => html`<option value="${k}">${KIND_LABELS[k]}</option>`)}
          </select></label
        >
        <label class="mini">Watchlist <select id="wa-watch"><option value="">all</option></select></label>
        <span class="spacer"></span>
        <button type="button" class="ghost" id="wa-read-sel" disabled>Mark selected read</button>
        <button type="button" class="ghost" id="wa-read-all">Mark all read</button>
      </div>
      <p class="muted small" id="wa-count" aria-live="polite"></p>
      <div id="wa-list">${loading()}</div>
      <div class="pager" id="wa-pager"></div>`,
  );
  $('#wa-unread', el).checked = A.f.unread;
  $('#wa-kind', el).value = A.f.kind;
  el.addEventListener('change', onAlertsChange);
  el.addEventListener('click', onAlertsClick);
  void loadListsFilter(mine);
  const stop = every(30_000, () => (A === mine ? refreshAlerts() : undefined));
  A.poke = stop.poke;
  const unshown = pokeWhenShown(stop);
  return () => {
    stop();
    unshown();
    if (A === mine) A = null;
  };
}

async function loadListsFilter(mine) {
  try {
    const { lists } = await api('/api/watch/lists');
    if (A !== mine) return;
    A.lists = lists ?? [];
    const sel = $('#wa-watch', A.el);
    setHTML(sel, html`<option value="">all</option>${A.lists.map((w) => html`<option value="${w.id}" title="${w.name}">${optionLabel(w.name)}</option>`)}`);
    sel.value = A.f.watch;
  } catch {
    /* the filter just lists nothing; the alerts still load */
  }
}

async function refreshAlerts() {
  const mine = A;
  let res;
  try {
    res = await api(alertsPath(A.f, PAGE_SIZE));
  } catch (e) {
    if (A !== mine) return;
    setHTML($('#wa-list', A.el), errHtml(e));
    return;
  }
  if (A !== mine) return;
  const sig = JSON.stringify([res.alerts, res.total, res.unread]);
  if (sig === A.sig) return;
  A.sig = sig;
  A.alerts = res.alerts ?? [];
  A.total = res.total ?? 0;
  for (const id of [...A.selected]) if (!A.alerts.some((a) => a.id === id && !a.readAt)) A.selected.delete(id);
  $('#wa-count', A.el).textContent = `${res.capped ? `${num(A.total)}+ alerts` : plural(A.total, 'alert')}${A.f.unread ? ' unread' : ''}${A.f.kind || A.f.watch ? ' matching the filters' : ''} · ${num(res.unread)} unread in all`;
  const host = $('#wa-list', A.el);
  keepFocus(host, () =>
    setHTML(
      host,
      A.alerts.length
        ? html`<ul class="watch-alerts">
            ${A.alerts.map((a) => alertItem(a))}
          </ul>`
        : html`<div class="empty watch-empty"><p>${A.f.unread || A.f.kind || A.f.watch ? 'No alerts match the filters.' : 'No alerts yet.'}</p><p class="faint">Watchlists raise alerts from their second run on: the first run sets the baseline.</p></div>`,
    ),
  );
  paintPager();
  syncSelection();
  if (A.focusAfter) {
    const target = host.querySelector(`[data-fkey="${CSS.escape(A.focusAfter)}"]`) ?? $('#wa-read-all', A.el);
    A.focusAfter = null;
    target?.focus({ preventScroll: true });
  }
}

/**
 * A contract name from chain data (attacker-controlled): control and bidi characters dropped (plainName) and the rest
 * isolated in <bdi>, so a right-to-left name can never reorder the text around it.
 */
const contractName = (name, fallback) => {
  const s = typeof name === 'string' ? plainName(name) : '';
  return html`<bdi class="name">${s || fallback}</bdi>`;
};

function alertTarget(a) {
  if (!a.address || !isAddr(a.address) || !Number.isInteger(a.chainId)) return '';
  const d = a.details ?? {};
  return html`<a class="watch-target" href="${contractHref(a.chainId, a.address)}" data-fkey="target:${a.id}"
    >${chainBadge(a.chainId)} ${contractName(d.name, 'unverified contract')} <span class="mono small">${short(a.address)}</span></a
  >`;
}

function discoveryItems(a) {
  const items = Array.isArray(a.details?.items) ? a.details.items : [];
  if (!items.length || !Number.isInteger(a.chainId)) return '';
  const first = items.slice(0, 5);
  const rest = items.slice(5);
  const li = (it) => {
    if (!isAddr(it.address)) return '';
    // A named item: its name, then its short address; an unnamed one (still queued): the short address once.
    const { label, address } = discoveryLabel(it, short);
    return html`<li>
      <a href="${contractHref(a.chainId, it.address)}">${address ? html`<bdi>${label}</bdi>` : html`<span class="mono">${label}</span>`}</a>${address
        ? html` <span class="mono small faint">${short(it.address)}</span>`
        : ''}
      <span class="faint small">${discoveryVia(it)}${it.status ? ` · ${it.status}` : ''}${it.compiler ? ` · ${it.language ?? ''} ${it.compiler}` : ''}</span>
    </li>`;
  };
  return html`<ul class="watch-items">${first.map(li)}</ul>${rest.length || a.details.more
      ? html`<details class="watch-more"><summary>${num(rest.length + Number(a.details.more ?? 0))} more</summary><ul class="watch-items">${rest.map(li)}</ul>${a.details.more ? html`<p class="faint small">and ${num(a.details.more)} not listed</p>` : ''}</details>`
      : ''}`;
}

function alertItem(a) {
  const unread = !a.readAt;
  const json = commitmentPath(a.commitmentId);
  return html`<li class="watch-alert ${unread ? 'unread' : ''}" data-alert="${a.id}">
    <input type="checkbox" class="watch-pick" data-pick="${a.id}" ${A.selected.has(a.id) ? 'checked' : ''} ${unread ? '' : 'disabled'} aria-label="${`Select alert ${a.id}`}" />
    <div class="watch-alertbody">
      <div class="watch-alerthead">
        <span class="badge ${KIND_BADGE[a.kind] ?? ''}">${KIND_LABELS[a.kind] ?? a.kind}</span>
        ${alertTarget(a)}
        ${a.watchName
          ? html`<a class="faint small" href="#/watch-alerts?watch=${a.watchId}">${a.watchName}</a>`
          : (a.kind === 'discovery' || (a.kind === 'error' && a.details?.discovery)) && Number.isInteger(a.chainId)
            ? html`<span class="faint small">${chainName(a.chainId)} discovery</span>`
            : ''}
        <span class="spacer"></span>
        <span class="faint small">${when(a.createdAt)}</span>
      </div>
      <p class="watch-alerttext">${alertText(a)}</p>
      ${a.kind === 'discovery' ? discoveryItems(a) : ''}
      <div class="row-actions watch-alertlinks">
        ${a.address && isAddr(a.address) ? html`<a class="link small" href="${contractHref(a.chainId, a.address)}">Open in drawer</a>` : ''}
        ${json ? html`<a class="link small" href="${json}" target="_blank" rel="noopener noreferrer" title="${`the run’s hash-committed list, ${a.commitmentId}`}">Run commitment</a>` : ''}
        ${unread ? html`<button type="button" class="link small" data-act="read-one" data-id="${a.id}" data-fkey="read:${a.id}">Mark read</button>` : html`<span class="faint small">read ${relTime(a.readAt)}</span>`}
      </div>
    </div>
  </li>`;
}

function paintPager() {
  const host = $('#wa-pager', A.el);
  const pages = Math.max(1, Math.ceil(A.total / PAGE_SIZE));
  if (pages <= 1 && A.f.page <= 1) return setHTML(host, '');
  setHTML(
    host,
    html`<button type="button" class="ghost" data-act="page" data-page="${A.f.page - 1}" ${A.f.page <= 1 ? 'disabled' : ''}>Newer</button>
      <span class="pageof muted small">page ${A.f.page} of ${pages}</span>
      <button type="button" class="ghost" data-act="page" data-page="${A.f.page + 1}" ${A.f.page >= pages ? 'disabled' : ''}>Older</button>`,
  );
}

function syncSelection() {
  const b = $('#wa-read-sel', A.el);
  if (b) {
    b.disabled = !A.selected.size;
    b.textContent = A.selected.size ? `Mark ${num(A.selected.size)} read` : 'Mark selected read';
  }
}

function setFilters(patch) {
  A.f = { ...A.f, ...patch };
  A.sig = null;
  A.selected.clear();
  replaceRoute(`#/watch-alerts${filtersQuery(A.f)}`);
  setHTML($('#wa-list', A.el), loading());
  A.poke?.();
}

function onAlertsChange(e) {
  const t = e.target;
  if (!A || !(t instanceof Element)) return;
  if (t.id === 'wa-unread') return setFilters({ unread: t.checked, page: 1 });
  if (t.id === 'wa-kind') return setFilters({ kind: t.value, page: 1 });
  if (t.id === 'wa-watch') return setFilters({ watch: t.value, page: 1 });
  if (t.matches('[data-pick]')) {
    const id = Number(t.dataset.pick);
    if (t.checked) A.selected.add(id);
    else A.selected.delete(id);
    syncSelection();
  }
}

async function markRead(body, btn) {
  const mine = A;
  if (btn && isBusy(btn)) return;
  setBusy(btn, true);
  try {
    const { updated } = await api('/api/watch/alerts/read', { method: 'POST', body });
    if (A !== mine) return;
    A.selected.clear();
    A.sig = null;
    toast(updated ? `${plural(updated, 'alert')} marked read` : 'Nothing to mark', { kind: 'ok' });
    refreshNavBadges();
    A.poke?.();
  } catch (err) {
    toast(err?.message ?? String(err), { kind: 'error' });
  } finally {
    setBusy(btn, false);
    // The repaint removed or disabled the control that had focus: give it back, to the button when it is still usable
    // (Mark all read), else to Mark all read (Mark selected read is disabled now that nothing is selected).
    if (btn && A === mine && (!document.activeElement || document.activeElement === document.body)) {
      syncSelection();
      const target = btn.isConnected && !btn.disabled ? btn : $('#wa-read-all', A.el);
      target?.focus({ preventScroll: true });
    }
  }
}

async function onAlertsClick(e) {
  const t = e.target instanceof Element ? e.target : null;
  if (!A || !t) return;
  if (t.closest('#wa-read-sel')) return markRead({ ids: [...A.selected].slice(0, 500) }, t.closest('button'));
  if (t.closest('#wa-read-all')) {
    const body = { all: true };
    if (A.f.kind) body.kind = A.f.kind;
    if (A.f.watch) body.watch = Number(A.f.watch);
    return markRead(body, t.closest('button'));
  }
  const btn = t.closest('[data-act]');
  if (!btn) return;
  if (btn.dataset.act === 'read-one' && ID.test(btn.dataset.id ?? '')) {
    // Keep focus in the list once it is repainted: on the next unread alert's button, else on this alert's link.
    const id = Number(btn.dataset.id);
    const i = A.alerts.findIndex((a) => a.id === id);
    const next = A.alerts.slice(i + 1).find((a) => !a.readAt) ?? A.alerts.slice(0, Math.max(0, i)).find((a) => !a.readAt);
    A.focusAfter = next ? `read:${next.id}` : `target:${id}`;
    return markRead({ ids: [id] }, btn);
  }
  if (btn.dataset.act === 'page') {
    const p = Number(btn.dataset.page);
    if (Number.isInteger(p) && p >= 1) {
      setFilters({ page: p });
      $('#wa-count', A.el)?.scrollIntoView({ block: 'nearest' });
    }
  }
}
