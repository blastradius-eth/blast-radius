// Index dashboard (#/index): what the index covers per chain, the background jobs that build it, and a form to start
// ingestion. Polls every 3 s while a job is queued or running, every 15 s otherwise, and stops when you leave.

import {
  $,
  api,
  chainBadge,
  chainById,
  chainKey,
  chainName,
  chains,
  dateTime,
  duration,
  every,
  html,
  isBusy,
  num,
  plural,
  registerNavBadge,
  registerView,
  relTime,
  setBusy,
  setHTML,
  store,
  toast,
  views,
} from '../lib.js';

const ACTIVE = new Set(['queued', 'running']);
const JOB_LIMIT = 30;
/** Ingestion starts small by default: each page lists 50 contracts, and each new one costs about one Etherscan call. */
const DEFAULT_PAGES = 5;
const PAGE_SIZE = 50;
/** Sourcify's listing: pages of 200, 5 by default, at most 50 a run (its API is not for bulk downloads). */
const SOURCIFY_PAGE_SIZE = 200;
const SOURCIFY_DEFAULT_PAGES = 5;
const SOURCIFY_MAX_PAGES = 50;
/** Ask before starting a job estimated to spend more Etherscan calls than this (the key is shared by every job). */
const CONFIRM_CALLS = 500;

registerView({ id: 'index', title: 'Index', nav: 'Index', order: 20, group: 'data', icon: 'database', render });

registerNavBadge({
  id: 'core:jobs',
  viewId: 'index',
  everyMs: 10_000,
  label: (n) => `${plural(Number(n) || 0, 'job')} queued or running`,
  poll: async () => {
    const { jobs } = await api('/api/jobs?limit=50');
    return (jobs ?? []).filter((j) => ACTIVE.has(j.status)).length || null;
  },
});

/** The mounted dashboard. */
let D = null;

function render(el) {
  D = { el, open: new Set(), rows: new Map(), types: [], jobs: [], active: false, logs: new Map() };
  const mine = D;
  setHTML(
    el,
    html`<h1 class="page-title">Index</h1>
      <p class="lede">
        What the local index covers on each chain, and the background jobs that build it. Jobs run inside this server and spend its Etherscan budget (about one call
        per new verified contract); clones are linked by bytecode for free.
      </p>
      <p class="totals muted" id="totals"></p>
      <section class="covgrid" id="cov" aria-label="Coverage per chain"><p class="muted"><span class="spinner"></span>Loading…</p></section>
      <div class="grid jobsgrid">
        <section class="card jobs" aria-labelledby="jobs-title">
          <div class="cardhead">
            <h2 id="jobs-title">Jobs</h2>
            <span class="muted small" id="jobs-note"></span>
            <button type="button" class="ghost" id="jobs-refresh">Refresh</button>
          </div>
          <div class="tablewrap">
            <table class="simple jobtable">
              <thead>
                <tr><th>Job</th><th>Status</th><th>Progress</th><th>Time</th><th><span class="sr-only">Actions</span></th></tr>
              </thead>
            </table>
          </div>
          <p class="muted empty-jobs" id="jobs-empty" hidden>No jobs yet. Start one with the form.</p>
        </section>
        <aside class="card startjob">
          <h2>Start ingestion</h2>
          <form id="ingest" novalidate>
            <label class="field"><span class="lbl">Chain</span><select name="chainId" id="ingest-chain"></select></label>
            <label class="field"
              ><span class="lbl">Source <small>where contracts are listed</small></span
              ><select name="source" id="ingest-source">
                <option value="blockscout">Blockscout (one language)</option>
                <option value="sourcify">Sourcify (keyless, every language)</option>
              </select></label
            >
            <label class="field" id="ingest-language"
              ><span class="lbl">Language</span
              ><select name="language">
                <option value="vyper">Vyper</option>
                <option value="solidity">Solidity</option>
              </select></label
            >
            <label class="field"
              ><span class="lbl">Pages <small id="ingest-pages-note">50 contracts per page · empty: all (resumable)</small></span
              ><input name="pages" inputmode="numeric" value="${DEFAULT_PAGES}" placeholder="all (resumable)" spellcheck="false"
            /></label>
            <p class="hint" id="ingest-hint"></p>
            <div class="actions"><button class="primary" type="submit">Start ingestion</button></div>
            <div id="ingest-error"></div>
          </form>
          <details class="adv">
            <summary>Run another job</summary>
            <form id="otherjob" novalidate>
              <label class="field"><span class="lbl">Job type</span><select name="type" id="job-type"></select></label>
              <p class="hint" id="job-describe"></p>
              <label class="field"
                ><span class="lbl">Params <small>JSON</small></span
                ><textarea name="params" rows="3" spellcheck="false" placeholder="{}"></textarea
              ></label>
              <div class="actions"><button class="ghost" type="submit">Start job</button></div>
              <div id="otherjob-error"></div>
            </form>
          </details>
        </aside>
      </div>`,
  );
  wire(el);
  renderChainOptions();
  const stop = every(() => (D?.active ? 3000 : 15_000), () => (D === mine ? refresh() : undefined));
  D.poke = stop.poke;
  return () => {
    stop();
    if (D === mine) D = null;
  };
}

/** Set whether jobs are active; when they just became active, poll now and every 3 s instead of waiting out 15 s. */
function setActive(active) {
  if (!D) return;
  const was = D.active;
  D.active = active;
  if (active && !was) D.poke?.();
}

/* ------------------------------------------------------------------ data */

async function refresh() {
  const mine = D;
  const [c, s, j] = await Promise.allSettled([api('/api/chains'), api('/api/stats'), api(`/api/jobs?limit=${JOB_LIMIT}`)]);
  if (D !== mine || !D) return;
  if (c.status === 'fulfilled' && Array.isArray(c.value)) store.set('chains', c.value);
  const stats = s.status === 'fulfilled' ? s.value : store.get('stats');
  if (s.status === 'fulfilled') store.set('stats', s.value);
  if (c.status === 'fulfilled') renderCoverage(c.value, stats);
  else setHTML($('#cov', D.el), html`<p class="err">${c.reason?.message ?? 'Could not load the chains.'}</p>`);
  if (j.status === 'fulfilled') {
    D.types = j.value.types ?? [];
    D.jobs = j.value.jobs ?? [];
    renderJobs();
    renderTypes();
  } else setHTML($('#jobs-note', D.el), html`<span class="err-text">${j.reason?.message ?? 'Could not load the jobs.'}</span>`);
  setActive(D.jobs.some((x) => ACTIVE.has(x.status)));
  await refreshLogs();
}

/* ------------------------------------------------------------------ coverage */

const DISCOVERY = {
  ok: 'Blockscout lists verified contracts here.',
  blocked: 'Blockscout blocks API clients on this chain, so discovery needs a Blockscout API key; ingestion still fetches addresses queued with `discover addresses`.',
  error: 'Discovery failed the last live check.',
};
const SOURCIFY_WHY = "Sourcify's keyless listing serves this chain: every language (the fetcher learns it from the source), 200 contracts a page.";

/**
 * How Blockscout discovery reaches a chain right now: the server's Blockscout route (newer servers send `blockscout`),
 * else the registry's word on the public instance. ok (true, false, or null while the key's plan is not confirmed for
 * the chain), a short label (it fits the card), the badge state and the reason to show on hover.
 */
function blockscoutDiscovery(c) {
  const bs = c?.blockscout;
  if (!bs)
    return {
      ok: c?.discovery === 'ok',
      label: c?.discovery === 'ok' ? 'available' : (c?.discovery ?? 'unknown'),
      state: c?.discovery === 'ok' ? 'done' : c?.discovery === 'error' ? 'cancelled' : 'failed',
      why: DISCOVERY[c?.discovery] ?? '',
    };
  const pro = `Through api.blockscout.com with the server's Blockscout API key (each call spends API credits).`;
  // PRO on a chain the free plan lacks, not answered yet since the server started: a free key is refused there.
  if (bs.available && bs.confirmed === false) return { ok: null, label: 'paid plan?', state: 'cancelled', why: `${pro}${bs.note ? ` ${bs.note}.` : ''}` };
  if (bs.available) return { ok: true, label: bs.via === 'pro' ? 'via PRO API' : 'available', state: 'done', why: bs.via === 'pro' ? pro : DISCOVERY.ok };
  const label = { plan: 'needs a paid plan', credits: 'credits low', key: 'key refused', rate: 'rate-limited' }[bs.kind] ?? 'blocked';
  return { ok: false, label, state: 'failed', why: bs.reason ?? DISCOVERY.blocked };
}

/** Sourcify's listing on a chain (GET /api/chains `sourcify`), or null where Sourcify does not serve it or is turned off. */
function sourcifyDiscovery(c) {
  const sf = c?.sourcify;
  if (!sf?.supported || !sf.enabled) return null;
  return sf.blocked ? { ok: false, label: 'Sourcify paused', state: 'cancelled', why: sf.blocked } : { ok: true, label: 'via Sourcify', state: 'done', why: SOURCIFY_WHY };
}

/**
 * How discovery reaches a chain right now, with `source` the one the ingestion form starts with: Blockscout where it
 * lists the chain; else Sourcify's keyless listing where it serves the chain (Blockscout refused, or its key's plan is
 * not confirmed there); else Blockscout's state, with Sourcify's pause in the reason when it has one.
 */
export function discoveryRoute(c) {
  const bs = blockscoutDiscovery(c);
  if (bs.ok === true) return { ...bs, source: 'blockscout' };
  const sf = sourcifyDiscovery(c);
  if (sf?.ok) {
    const name = c?.name ?? 'this chain';
    const blocked = bs.ok === null ? `Blockscout may not list ${name} (its API key's plan is not confirmed there)` : `Blockscout cannot list ${name}: ${bs.why}`;
    return { ...sf, source: 'sourcify', why: `${blocked}. ${SOURCIFY_WHY}` };
  }
  return { ...bs, source: 'blockscout', why: sf ? `${bs.why} Sourcify: ${sf.why}` : bs.why };
}

/** Sourcify discovery's cursors on a chain, in words ("newest up to #1450 · backfill: complete"), or ''. */
export function sourcifyProgress(c) {
  const sf = c?.sourcify;
  if (!sf?.supported) return '';
  const parts = [];
  if (sf.newestMark) parts.push(sf.resumeAfter ? `newest: walk under way (down to #${sf.resumeAfter})` : `newest up to #${sf.newestMark}`);
  if (sf.backfill) parts.push(sf.backfill === 'done' ? 'backfill: complete' : `backfill below #${sf.backfill}`);
  if (sf.pending) parts.push(`${num(sf.pending)} waiting for a Sourcify check`);
  return parts.length ? `Sourcify: ${parts.join(' · ')}` : sf.enabled ? 'Sourcify: not started' : '';
}

/** The #/sourcify page, when the sourcify feature's view is loaded. */
const sourcifyPage = () => views().some((v) => v.id === 'sourcify');

function renderCoverage(list, stats) {
  const host = $('#cov', D.el);
  const withData = list.filter((c) => c.indexed > 0);
  setHTML(
    $('#totals', D.el),
    html`${plural(withData.length, 'chain')} with data · <b>${num(list.reduce((t, c) => t + c.indexed, 0))}</b> contracts ·
      <b>${num(list.reduce((t, c) => t + c.verified, 0))}</b> verified · <b>${num(list.reduce((t, c) => t + (c.queued ?? 0), 0))}</b> queued`,
  );
  const cards = html`${list.map((c) => {
      const langs = Object.entries(c.byLanguage ?? {}).sort((a, b) => b[1] - a[1]);
      // Per-chain status counts come from GET /api/chains (older servers report them for Ethereum only, in stats).
      const clones = c.byStatus ? (c.byStatus.clone ?? 0) : stats && Number(stats.chainId) === c.id ? stats.byStatus?.clone : undefined;
      const prog = Object.entries(c.discoveryProgress ?? {});
      const route = discoveryRoute(c);
      const sfProg = sourcifyProgress(c);
      return html`<article class="card cov chain-${chainKey(c.id)} ${c.indexed ? '' : 'emptychain'}">
        <header>${chainBadge(c.id)}<h3>${c.name}</h3><span class="faint mono small">chain ${c.id}</span></header>
        <div class="big">${num(c.indexed)}<small>contracts indexed</small></div>
        <dl class="kv tight">
          <dt>Verified</dt>
          <dd>${num(c.verified)}${langs.length ? html` <span class="faint">(${langs.map(([l, n]) => `${l} ${num(n)}`).join(' · ')})</span>` : ''}</dd>
          <dt>Clones</dt>
          <dd>${clones === undefined ? html`<span class="faint" title="This server reports clone counts for Ethereum only">—</span>` : num(clones)}</dd>
          <dt>Queued</dt>
          <dd>${num(c.queued)}${c.queued ? html` <span class="faint">waiting for source</span>` : ''}</dd>
          <dt>Discovery</dt>
          <dd>
            <span class="badge st-${route.state}" title="${route.why}">${route.label}</span>
            ${prog.length ? html`<div class="faint small">Blockscout: ${prog.map(([l, st]) => `${l} ${st}`).join('\u00a0· ')}</div>` : ''}
            ${sfProg
              ? html`<div class="faint small">${sfProg.replaceAll(' · ', '\u00a0· ')}${sourcifyPage() ? html`\u00a0· <a href="#/sourcify">Sourcify page</a>` : ''}</div>`
              : ''}
          </dd>
          <dt>Etherscan</dt>
          <dd>${c.etherscan === 'ok' ? 'source available' : c.etherscan}</dd>
        </dl>
        <button type="button" class="ghost" data-ingest="${c.id}">Ingest on ${c.name}…</button>
      </article>`;
    })}`;
  // Redraw only when something changed, so focus and hover survive the 3 s polling.
  if (cards.s !== D.covSig) {
    setHTML(host, cards);
    D.covSig = cards.s;
  }
  renderChainOptions();
}

function renderChainOptions() {
  const sel = $('#ingest-chain', D?.el);
  if (!sel) return;
  const list = chains().length ? chains() : [{ id: 1, name: 'Ethereum', discovery: 'ok' }];
  const sig = list.map((c) => `${c.id}:${discoveryRoute(c).ok}:${discoveryRoute(c).source}`).join(',');
  // Unchanged options are left alone, so an open dropdown is not reset by polling.
  if (sel.dataset.sig !== sig) {
    const prev = sel.value;
    const tag = (r) => (r.ok ? (r.source === 'sourcify' ? ' (Sourcify only)' : '') : r.ok === null ? ' (plan not confirmed)' : ' (discovery unavailable)');
    setHTML(sel, html`${list.map((c) => html`<option value="${c.id}">${c.name}${tag(discoveryRoute(c))}</option>`)}`);
    sel.dataset.sig = sig;
    if (prev && list.some((c) => String(c.id) === prev)) sel.value = prev;
    pickSource();
  }
  updateIngestHint();
}

/** The source the form starts with for the chosen chain: where discovery reaches it (Sourcify only where Blockscout cannot). */
function pickSource() {
  const f = $('#ingest', D?.el);
  if (!f) return;
  const c = chainById(f.elements.chainId.value);
  const route = c ? discoveryRoute(c) : null;
  const sf = $('#ingest-source', f);
  const can = !!sourcifyDiscovery(c);
  sf.querySelector('option[value="sourcify"]').disabled = !can;
  sf.value = route?.source === 'sourcify' && can ? 'sourcify' : 'blockscout';
  syncSource();
}

/** Language and the page size follow the source: Sourcify lists every language, 200 a page, at most 50 pages. */
function syncSource() {
  const f = $('#ingest', D?.el);
  if (!f) return;
  const viaSourcify = f.elements.source.value === 'sourcify';
  const lang = $('#ingest-language', f);
  lang.hidden = viaSourcify;
  f.elements.language.disabled = viaSourcify;
  $('#ingest-pages-note', f).textContent = viaSourcify
    ? `${SOURCIFY_PAGE_SIZE} contracts per page · 1-${SOURCIFY_MAX_PAGES} · empty: ${SOURCIFY_DEFAULT_PAGES}`
    : `${PAGE_SIZE} contracts per page · empty: all (resumable)`;
  f.elements.pages.placeholder = viaSourcify ? String(SOURCIFY_DEFAULT_PAGES) : 'all (resumable)';
}

function updateIngestHint() {
  const f = $('#ingest', D?.el);
  if (!f) return;
  const c = chainById(f.elements.chainId.value);
  const bs = c ? blockscoutDiscovery(c) : null;
  const sf = c ? sourcifyDiscovery(c) : null;
  const viaSourcify = f.elements.source?.value === 'sourcify';
  const queued = c?.queued
    ? html` <b>${num(c.queued)}</b> addresses are already queued on ${c.name}: fetching them costs about one Etherscan call each.`
    : '';
  const key = c ? (c.key ?? c.id) : '';
  const byHand = c ? html`Queue known addresses with <code>${`discover addresses --chain ${key} <file>`}</code>.` : '';
  const page = sourcifyPage() ? html` The <a href="#/sourcify">Sourcify page</a> shows its budget and cursors.` : '';
  setHTML(
    $('#ingest-hint', f),
    viaSourcify
      ? html`${sf && !sf.ok ? html`<span class="warn-text">Sourcify is paused right now: ${sf.why}</span> The job then fetches what is already queued. ` : ''}Lists the
          contracts verified on Sourcify since the last walk (keyless, every language: the fetcher learns each one's language from its source), fetches each
          one's source, then follows factories to their clones. Resumable: run it again to continue.${bs && bs.ok !== true
            ? html` <span class="faint">Blockscout ${bs.ok === null ? `may not list ${c.name}` : `cannot list ${c.name}`}${c.blockscout?.reason ? html`: ${c.blockscout.reason}` : ''}.</span>`
            : ''}${page}${queued}`
      : bs && bs.ok === false
        ? html`<span class="warn-text">Blockscout cannot list ${c.name}${c.blockscout?.reason ? html`: ${c.blockscout.reason}` : ''}.</span>
            ${sf?.ok ? html`Pick Sourcify as the source to list it keylessly (every language).` : html`The job still fetches what is queued there. ${byHand}`}${sf && !sf.ok
              ? html` <span class="faint">Sourcify is paused: ${sf.why}</span>`
              : ''}${queued}`
        : bs?.ok === null
          ? html`<span class="warn-text">${c.blockscout?.note ?? `The Blockscout API key's plan is not confirmed for ${c.name}`}.</span> The job lists verified contracts
              if the key's plan includes ${c.name}, and otherwise still fetches what is queued there. ${sf?.ok ? html`Sourcify lists it keylessly: pick it as the source.` : byHand}${queued}`
          : html`Lists verified contracts with Blockscout, fetches each one's source, then follows factories to their clones. Resumable: run it again to continue.${queued}`,
  );
}

/* ------------------------------------------------------------------ jobs */

function paramsText(j) {
  const p = j.params && typeof j.params === 'object' ? j.params : {};
  const parts = [];
  for (const [k, v] of Object.entries(p)) {
    if (v === undefined || v === null) continue;
    if (k === 'chainId') parts.push(chainName(v));
    else if (k === 'language') parts.push(String(v));
    else if (k === 'pages') parts.push(plural(v, 'page'));
    else if (k === 'limit') parts.push(`limit ${num(v)}`);
    else if (k === 'source') parts.push(v === 'sourcify' ? 'via Sourcify' : String(v));
    // A list (addresses, ids) is counted, not printed: one long unbreakable JSON string would widen the table.
    else if (Array.isArray(v)) parts.push(`${plural(v.length, /addresses$/i.test(k) ? 'address' : k.replace(/s$/, ''), /addresses$/i.test(k) ? 'addresses' : k)}`);
    else parts.push(`${k} ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`.slice(0, 80));
  }
  if (j.type === 'fetch' && p.chainId === undefined) parts.unshift('every chain');
  return parts.join(' · ');
}

/** A finished job's result as short "key value" items (long values cut, the full text in the tooltip). */
/** A finished job's result in words: its keys named plainly ("inference checked", not "inferChecked"), a flag that is
 * set by its name alone ("aborted", not "aborted true"), a measure with its unit, internal ones left out (ms is the Time
 * column; the note on what is left goes in that item's title). */
const RESULT_WORDS = { inferChecked: 'inference checked', inferFull: 'every inference re-checked', loopMaxMs: 'server held at most', remaining: 'left' };
const RESULT_UNITS = { loopMaxMs: '\u00a0ms' };
const RESULT_HIDDEN = new Set(['chainId', 'language', 'ms', 'remainingNote']);
function resultItems(j) {
  const r = j.result;
  if (r === null || r === undefined || j.status !== 'done') return [];
  if (typeof r !== 'object') return [{ text: String(r).slice(0, 120), full: String(r) }];
  return Object.entries(r)
    .filter(([k, v]) => !RESULT_HIDDEN.has(k) && v !== null && v !== undefined && v !== false && (typeof v !== 'object' || Array.isArray(v)))
    .slice(0, 8)
    .map(([k, v]) => {
      const word = RESULT_WORDS[k] ?? k.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
      const text = v === true ? word : `${word} ${Array.isArray(v) ? num(v.length) : typeof v === 'number' ? num(v) : String(v)}${RESULT_UNITS[k] ?? ''}`;
      const full = k === 'remaining' && typeof r.remainingNote === 'string' ? `${text}: ${r.remainingNote}` : text;
      return { text: text.length > 70 ? `${text.slice(0, 68)}…` : text, full };
    });
}

/** A span of whole seconds (job times are stored in seconds): "under 1 s" rather than a made-up "0 ms" or "898 ms". */
const seconds = (s) => (s < 1 ? 'under 1\u00a0s' : duration(Math.floor(s)));

function timesText(j) {
  const now = Date.now() / 1000;
  if (j.status === 'queued') return html`queued <span title="${dateTime(j.createdAt)}">${relTime(j.createdAt)}</span>`;
  if (j.status === 'running') {
    const s = now - (j.startedAt ?? j.createdAt);
    return html`${s < 1 ? 'just started' : `running for ${seconds(s)}`}`;
  }
  const ran = j.startedAt && j.finishedAt ? seconds(j.finishedAt - j.startedAt) : null;
  // Two phrases that wrap between them, never inside one ("ran under 1 s · 4 / min ago").
  return html`${ran ? html`<span class="nw">ran ${ran}</span> · ` : ''}<span class="nw" title="${dateTime(j.finishedAt ?? j.createdAt)}">${relTime(j.finishedAt ?? j.createdAt)}</span>`;
}

/**
 * A job log line with its time in local time. The server starts each line with its UTC time, ISO 8601
 * ("2026-11-25T23:08:35Z"); lines from older servers start with a bare UTC "23:08:35", which is labelled UTC.
 */
export function localLogLine(line) {
  const s = String(line);
  const iso = s.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) /);
  if (iso) {
    const t = new Date(iso[1]);
    if (!Number.isNaN(t.getTime())) {
      const sameDay = t.toDateString() === new Date().toDateString();
      const pad = (n) => String(n).padStart(2, '0');
      const time = `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
      const day = sameDay ? '' : `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} `;
      return `${day}${time} ${s.slice(iso[0].length)}`;
    }
  }
  const bare = s.match(/^(\d{2}:\d{2}:\d{2}) /);
  return bare ? `${bare[1]} UTC ${s.slice(bare[0].length)}` : s;
}

/** The note beside the Jobs heading: how many jobs are active (polled every 3 s), else how many recent jobs are listed. */
export function jobsNote(jobs) {
  const active = jobs.filter((j) => ACTIVE.has(j.status)).length;
  if (active) return `${plural(active, 'job')} active · refreshing every 3 s`;
  return jobs.length ? `last ${plural(jobs.length, 'job')}` : '';
}

/** The job row's cells except progress (that one is updated in place by updateProgress so its bar can animate). */
function jobCells(j) {
  const active = ACTIVE.has(j.status);
  const st = ['queued', 'running', 'done', 'failed', 'cancelled'].includes(j.status) ? j.status : 'other';
  return [
    html`<b class="mono">${j.type}</b>
      <div class="faint small params">${paramsText(j)}</div>`,
    html`<span class="badge st-${st}">${j.status}</span>${j.error ? html`<div class="err-text small">${j.error.slice(0, 300)}</div>` : ''}`,
    null,
    timesText(j),
    html`${active ? html`<button type="button" class="ghost" data-cancel="${j.id}">Cancel</button>` : ''}
      <button type="button" class="link" data-log="${j.id}" aria-expanded="${D.open.has(j.id) ? 'true' : 'false'}">${D.open.has(j.id) ? 'Hide log' : 'Log'}</button>`,
  ];
}
const CELL_CLASSES = ['', '', 'progcell', 'small', 'jactions'];

function updateProgress(td, j) {
  if (!td.firstChild)
    setHTML(td, html`<div class="progress" role="progressbar" aria-label="Progress" aria-valuemin="0" hidden><span class="fill"></span></div><div class="faint small ptext"></div><div class="small result" hidden></div>`);
  const p = j.progress ?? {};
  const total = Number(p.total) || 0;
  const done = Number(p.done) || 0;
  const pct = total ? Math.min(100, (100 * done) / total) : null;
  const active = ACTIVE.has(j.status);
  const bar = td.querySelector('.progress');
  bar.hidden = !(j.status === 'running' || (j.status !== 'queued' && total > 0));
  bar.classList.toggle('indet', pct === null && active);
  bar.querySelector('.fill').style.width = `${pct ?? (active ? 100 : 0)}%`;
  if (total) {
    bar.setAttribute('aria-valuemax', String(total));
    bar.setAttribute('aria-valuenow', String(Math.min(done, total)));
  } else {
    bar.removeAttribute('aria-valuemax');
    bar.removeAttribute('aria-valuenow');
  }
  td.querySelector('.ptext').textContent = `${total ? `${num(done)} / ${num(total)}` : done ? num(done) : ''}${p.note ? ` · ${p.note}` : ''}`;
  const items = resultItems(j);
  const res = td.querySelector('.result');
  const frag = html`${items.map((x, i) => html`${i ? '\u00a0· ' : ''}<span class="${x.text.length <= 32 ? 'nw' : ''}" title="${x.full}">${x.text}</span>`)}`;
  if (res.dataset.sig !== frag.s) {
    setHTML(res, frag);
    res.dataset.sig = frag.s;
  }
  res.hidden = !items.length;
}

function renderJobs() {
  const table = $('.jobtable', D.el);
  const ids = new Set(D.jobs.map((j) => j.id));
  for (const [id, row] of D.rows) {
    if (!ids.has(id)) {
      row.body.remove();
      D.rows.delete(id);
    }
  }
  let prev = table.tHead;
  for (const j of D.jobs) {
    let row = D.rows.get(j.id);
    if (!row) {
      const body = document.createElement('tbody');
      body.dataset.job = j.id;
      const main = document.createElement('tr');
      const logTr = document.createElement('tr');
      logTr.className = 'logrow';
      logTr.hidden = true;
      setHTML(logTr, html`<td colspan="5"><pre class="log" tabindex="0" aria-label="Job log">Loading…</pre></td>`);
      const cells = CELL_CLASSES.map((cls) => {
        const td = document.createElement('td');
        if (cls) td.className = cls;
        main.append(td);
        return { td, sig: '' };
      });
      body.append(main, logTr);
      row = { body, main, logTr, cells };
      D.rows.set(j.id, row);
    }
    // Update cell by cell, and only what changed: a button never moves under the pointer during polling.
    jobCells(j).forEach((frag, i) => {
      const cell = row.cells[i];
      if (frag === null) return updateProgress(cell.td, j);
      if (frag.s === cell.sig) return;
      const fa = document.activeElement;
      const refocus = fa && cell.td.contains(fa) ? (fa.hasAttribute('data-cancel') ? '[data-cancel]' : '[data-log]') : null;
      setHTML(cell.td, frag);
      cell.sig = frag.s;
      if (refocus) (cell.td.querySelector(refocus) ?? cell.td.querySelector('[data-log]'))?.focus();
    });
    row.logTr.hidden = !D.open.has(j.id);
    if (prev.nextSibling !== row.body) prev.after(row.body);
    prev = row.body;
  }
  $('#jobs-empty', D.el).hidden = D.jobs.length > 0;
  setHTML($('#jobs-note', D.el), jobsNote(D.jobs));
}

async function refreshLogs() {
  const mine = D;
  for (const id of D.open) {
    const row = D.rows.get(id);
    if (!row) continue;
    const j = D.jobs.find((x) => x.id === id);
    if (D.logs.has(id) && j && !ACTIVE.has(j.status) && D.logs.get(id) === j.status) continue;
    try {
      const full = await api(`/api/jobs/${encodeURIComponent(id)}`);
      if (D !== mine) return;
      const pre = row.logTr.querySelector('pre');
      const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
      pre.textContent = (full.log ?? []).length ? full.log.map(localLogLine).join('\n') : 'Nothing logged yet.';
      if (atBottom) pre.scrollTop = pre.scrollHeight;
      D.logs.set(id, full.status);
    } catch (e) {
      row.logTr.querySelector('pre').textContent = `Could not load the log: ${e?.message ?? e}`;
    }
  }
}

function renderTypes() {
  const sel = $('#job-type', D.el);
  if (!sel || sel.options.length === D.types.length) return;
  const prev = sel.value;
  setHTML(sel, html`${D.types.map((t) => html`<option value="${t.type}">${t.type}</option>`)}`);
  if (prev) sel.value = prev;
  describeType();
}

/** A small example value for one param of a job type's JSON Schema. */
function sampleParam(name, p) {
  if (!p || typeof p !== 'object') return null;
  if (name === 'chainId') return 1;
  if (Array.isArray(p.enum) && p.enum.length) return p.enum[0];
  if (p.type === 'integer' || p.type === 'number') return name === 'limit' ? 100 : name === 'pages' ? DEFAULT_PAGES : Number(p.minimum ?? 1);
  if (p.type === 'boolean') return false;
  if (p.type === 'string') return '';
  return null;
}

/**
 * Params for a job type, built from its paramsSchema: every required param, plus a small limit or page count when the
 * type takes one (so the example never means "everything"). Null when the type documents no schema.
 */
function exampleParams(t) {
  const s = t?.paramsSchema;
  if (!s || typeof s !== 'object' || !s.properties) return null;
  const out = {};
  const required = Array.isArray(s.required) ? s.required : [];
  for (const [name, p] of Object.entries(s.properties)) {
    if (!required.includes(name) && name !== 'limit' && name !== 'pages') continue;
    const v = sampleParam(name, p);
    if (v !== null && v !== '') out[name] = v;
  }
  return out;
}

function describeType() {
  const sel = $('#job-type', D?.el);
  const t = D?.types.find((x) => x.type === sel?.value);
  const required = Array.isArray(t?.paramsSchema?.required) ? t.paramsSchema.required : [];
  const props = t?.paramsSchema?.properties ? Object.keys(t.paramsSchema.properties) : [];
  setHTML(
    $('#job-describe', D.el),
    t
      ? html`${t.describe}${props.length
          ? html` <span class="faint">Params: ${props.map((p, i) => html`${i ? ', ' : ''}<code>${p}</code>${required.includes(p) ? ' (required)' : ''}`)}.</span>`
          : ''}`
      : '',
  );
  const ex = exampleParams(t);
  const ta = $('#otherjob', D.el)?.elements.params;
  if (ta) ta.placeholder = ex ? JSON.stringify(ex) : '{}';
}

/* ------------------------------------------------------------------ actions */

/**
 * About how many Etherscan calls a core job would spend (one per new verified contract fetched), or null when it
 * cannot be told up front (Infinity: no limit at all). Feature job types are not estimated.
 */
function etherscanEstimate(type, params) {
  const all = chains();
  const find = (v) => all.find((c) => c.id === Number(v) || c.key === String(v).toLowerCase() || (c.aliases ?? []).includes(String(v).toLowerCase()));
  const queuedOn = (c) => (c === undefined ? all.reduce((t, x) => t + (x.queued ?? 0), 0) : (c?.queued ?? 0));
  const chain = params.chainId === undefined || params.chainId === null || params.chainId === '' ? undefined : (find(params.chainId) ?? null);
  if (type === 'ingest' && params.source === 'sourcify') return queuedOn(chain) + (Number.isInteger(params.pages) ? params.pages : SOURCIFY_DEFAULT_PAGES) * SOURCIFY_PAGE_SIZE;
  if (type === 'ingest') return Number.isInteger(params.pages) ? queuedOn(chain) + params.pages * PAGE_SIZE : Number.POSITIVE_INFINITY;
  if (type === 'fetch') return Number.isInteger(params.limit) ? Math.min(params.limit, queuedOn(chain)) : queuedOn(chain);
  if (type === 'expand-factories') return Number.isInteger(params.limit) ? params.limit : Number.POSITIVE_INFINITY;
  return null;
}

/**
 * Start a job, asking first when it may spend a lot of the shared Etherscan budget: the first submit explains the
 * cost and shows "Start anyway"; only that button starts it.
 */
async function confirmThenStart(type, params, errEl, opener = null) {
  const calls = etherscanEstimate(type, params);
  if (calls !== null && calls > CONFIRM_CALLS) {
    // Ingestion also follows factories to their children, which costs more on top of the estimate.
    const what = Number.isFinite(calls)
      ? html`about <b>${num(calls)}</b> Etherscan calls${type === 'ingest' ? ' or more (every queued address on the chain, the new contracts of each page, then what their factories deployed)' : ''}`
      : html`an open-ended number of Etherscan calls (no ${type === 'ingest' ? 'page' : 'item'} limit: it runs until everything is done)`;
    setHTML(
      errEl,
      html`<div class="notice confirm" role="alert">
        <p>This job may spend ${what} on the key every job shares. Set ${type === 'ingest' ? 'Pages' : 'a limit'} to spend less, or start it anyway.</p>
        <div class="row-actions">
          <button type="button" class="primary" data-confirm>Start anyway</button>
          <button type="button" class="ghost" data-dismiss>Cancel</button>
        </div>
      </div>`,
    );
    // The notice goes away either way: focus goes back to the button that asked for it, never to the page.
    errEl.querySelector('[data-confirm]')?.addEventListener('click', async () => {
      await startJob(type, params, errEl);
      opener?.focus({ preventScroll: true });
    });
    errEl.querySelector('[data-dismiss]')?.addEventListener('click', () => {
      setHTML(errEl, '');
      opener?.focus({ preventScroll: true });
    });
    errEl.querySelector('[data-confirm]')?.focus();
    return;
  }
  await startJob(type, params, errEl);
}

async function startJob(type, params, errEl) {
  setHTML(errEl, '');
  try {
    const r = await api('/api/jobs', { method: 'POST', body: { type, params } });
    toast(r.deduped ? 'That job is already queued or running.' : `Started ${type}.`, { kind: 'ok' });
    if (r.job?.id && D) {
      D.open.add(r.job.id);
      D.logs.delete(r.job.id);
    }
    if (D) {
      // Poll every 3 s from now on (a pending 15 s wait is cut short), so the new job's progress shows at once.
      if (!D.active) setActive(true);
      else await refresh();
    }
  } catch (e) {
    setHTML(errEl, html`<p class="err">${e?.message ?? String(e)}</p>`);
  }
}

function wire(el) {
  $('#jobs-refresh', el).addEventListener('click', () => refresh());
  $('#cov', el).addEventListener('click', (e) => {
    const b = e.target.closest('[data-ingest]');
    if (!b) return;
    const f = $('#ingest', el);
    f.elements.chainId.value = b.dataset.ingest;
    pickSource();
    updateIngestHint();
    f.scrollIntoView({ behavior: 'smooth', block: 'center' });
    (f.elements.source.value === 'sourcify' ? f.elements.source : f.elements.language).focus({ preventScroll: true });
  });
  const ingest = $('#ingest', el);
  ingest.elements.chainId.addEventListener('change', () => {
    pickSource();
    updateIngestHint();
  });
  ingest.elements.source.addEventListener('change', () => {
    syncSource();
    updateIngestHint();
  });
  ingest.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(ingest);
    const viaSourcify = fd.get('source') === 'sourcify';
    const params = viaSourcify ? { chainId: Number(fd.get('chainId')), source: 'sourcify' } : { chainId: Number(fd.get('chainId')), language: String(fd.get('language')) };
    const pages = String(fd.get('pages') ?? '').trim();
    if (pages) {
      const n = Number(pages.replace(/[,_\s]/g, ''));
      if (!Number.isInteger(n) || n < 1 || (viaSourcify && n > SOURCIFY_MAX_PAGES))
        return setHTML(
          $('#ingest-error', el),
          html`<p class="err">${viaSourcify ? `Pages must be a whole number from 1 to ${SOURCIFY_MAX_PAGES} (or empty for ${SOURCIFY_DEFAULT_PAGES}).` : 'Pages must be a whole number (or empty for all).'}</p>`,
        );
      params.pages = n;
    }
    const btn = ingest.querySelector('button[type="submit"]');
    if (isBusy(btn)) return;
    // Busy, not disabled: a disabled button would drop keyboard focus to the page.
    setBusy(btn, true);
    try {
      await confirmThenStart('ingest', params, $('#ingest-error', el), btn);
    } finally {
      setBusy(btn, false);
    }
  });
  const other = $('#otherjob', el);
  other.elements.type.addEventListener('change', describeType);
  other.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(other);
    let params = {};
    const text = String(fd.get('params') ?? '').trim();
    if (text) {
      try {
        params = JSON.parse(text);
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('write a JSON object');
      } catch (err) {
        return setHTML($('#otherjob-error', el), html`<p class="err">Params: ${err.message}</p>`);
      }
    }
    const btn = other.querySelector('button[type="submit"]');
    if (isBusy(btn)) return;
    setBusy(btn, true);
    try {
      await confirmThenStart(String(fd.get('type')), params, $('#otherjob-error', el), btn);
    } finally {
      setBusy(btn, false);
    }
  });
  $('.jobtable', el).addEventListener('click', async (e) => {
    const cancel = e.target.closest('[data-cancel]');
    if (cancel) {
      if (isBusy(cancel)) return;
      // Busy, not disabled: keyboard focus stays on it (and moves to the row's Log button once Cancel goes away).
      setBusy(cancel, true);
      try {
        const r = await api(`/api/jobs/${encodeURIComponent(cancel.dataset.cancel)}/cancel`, { method: 'POST' });
        const st = r.job?.status;
        toast(
          st === 'cancelled'
            ? 'Job cancelled.'
            : st === 'running' || st === 'queued'
              ? 'Cancel requested: the job stops at its next checkpoint.'
              : `Too late to cancel: the job had already finished (${st}).`,
          { kind: st === 'cancelled' || st === 'running' || st === 'queued' ? 'ok' : 'info' },
        );
      } catch (err) {
        toast(err?.message ?? String(err), { kind: 'error' });
      }
      if (D) await refresh();
      // Still there (the job stops at its next checkpoint, or the request failed): pressable again.
      setBusy(cancel, false);
      return;
    }
    const log = e.target.closest('[data-log]');
    if (log && D) {
      const id = log.dataset.log;
      if (D.open.has(id)) D.open.delete(id);
      else {
        D.open.add(id);
        D.logs.delete(id);
      }
      const row = D.rows.get(id);
      if (row) row.logTr.hidden = !D.open.has(id);
      renderJobs();
      await refreshLogs();
    }
  });
}
