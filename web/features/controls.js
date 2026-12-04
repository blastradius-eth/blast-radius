// controls: who can pause or upgrade each contract, and how fast (the browser half of src/features/controls).
//   column  'Control'              compact summary of row.extras.controls, plus a paused / killed badge
//   drawer  'Admin & pause'        the control chain with links, Safe signers, role admins, timelock delay, pause state,
//                                  as-of block, a latest / historical-block toggle and a refresh button
//   field   'controls:filter'      the 'control' query condition (owner kind, pausable, upgradeable, paused now)
//   action  'Triage by control'    value at risk by kind of control, the controllers holding the most of it, CSV
// Everything shown here comes from chain data or the index (names, labels): it is escaped by html`` and links are
// built from validated addresses only. Pure helpers live in ./controls/logic.js (tested under Node).
import {
  addStylesheet,
  api,
  applyWidths,
  chainName,
  contractHref,
  copyAndToast,
  csvCell,
  dateTime,
  downloadText,
  explorerName,
  explorerUrl,
  html,
  isAddr,
  num,
  plural,
  registerDrawerSection,
  registerResultAction,
  registerResultColumn,
  registerSearchField,
  relTime,
  safeUrl,
  setHTML,
  short,
  store,
  toast,
  usd,
} from '../lib.js';
import {
  addrOk,
  CSV_HEAD,
  csvRows,
  describe,
  effective,
  fmtDelay,
  isObj,
  KIND_HINT,
  KIND_LABEL,
  KINDS,
  kindOf,
  outsideBox,
  OWNER_KINDS,
  OWNER_OPTIONS,
  probeToast,
  rowOf,
  refreshOutcome,
  SAFE_PREFIX,
  statusLine,
  triage,
  unreadRows,
} from './controls/logic.js';

addStylesheet(new URL('./controls.css', import.meta.url));

/* ------------------------------------------------------------------ shared helpers */

/**
 * Mark a button busy while its work runs, without disabling it: a disabled button drops keyboard focus to the page
 * (the core's result actions do the same). Its handler ignores it while busy.
 */
function setBusy(b, on) {
  b.classList.toggle('busy', on);
  if (on) b.setAttribute('aria-disabled', 'true');
  else b.removeAttribute('aria-disabled');
}
const isBusy = (b) => b.getAttribute('aria-disabled') === 'true';

const stateBadge = (v) => (v?.killed === true ? html`<span class="badge hot">killed</span>` : v?.paused === true ? html`<span class="badge hot">paused</span>` : '');

function safeAppUrl(chainId, address) {
  const p = SAFE_PREFIX[Number(chainId)];
  return p && addrOk(address) ? safeUrl(`https://app.safe.global/home?safe=${p}:${address}`) : null;
}

/** An explorer link for an address (and, when the index knows it, an in-app link that opens its drawer). */
function addrLink(chainId, address, { inApp = false } = {}) {
  if (!addrOk(address)) return html`<span class="mono">${String(address ?? '')}</span>`;
  const ex = explorerUrl(chainId, address);
  if (inApp)
    return html`<a class="mono" href="${contractHref(chainId, address)}" title="${address}">${short(address)}</a>${ex
        ? html` <a class="ctl-ext" href="${ex}" target="_blank" rel="noopener noreferrer" title="Open on ${explorerName(chainId)}" aria-label="Open ${short(address)} on ${explorerName(chainId)}">↗</a>`
        : ''}`;
  return ex
    ? html`<a class="mono" href="${ex}" target="_blank" rel="noopener noreferrer" title="${address} on ${explorerName(chainId)}">${short(address)} ↗</a>`
    : html`<span class="mono" title="${address}">${short(address)}</span>`;
}

/* ------------------------------------------------------------------ result column */

registerResultColumn({
  id: 'controls:control',
  title: 'Control',
  order: 60,
  className: 'ctl-col',
  render: (row) => {
    const v = rowOf(row.extras?.controls);
    if (!v) return html`<span class="faint" title="Not read yet: open the row, or use Triage by control to read the whole list">—</span>`;
    if (v.error) return html`<span class="faint" title="${v.error}">could not read</span>`;
    const k = kindOf(v);
    const flags = [v.pausable ? 'pausable' : '', v.upgradeable ? 'upgradeable' : ''].filter(Boolean).join(' · ');
    return html`<span class="ctl-sum ctl-k-${k}" title="${KIND_LABEL[k]}: ${KIND_HINT[k]}${Number(v.asOfBlock) ? ` (block ${num(v.asOfBlock)})` : ''}">${String(v.summary ?? '')}</span>
      ${stateBadge(v)}${flags ? html`<span class="ctl-flags">${flags}</span>` : ''}`;
  },
  sort: (a, b) => KINDS.indexOf(kindOf(rowOf(a.extras?.controls))) - KINDS.indexOf(kindOf(rowOf(b.extras?.controls))),
});

/* ------------------------------------------------------------------ search field */

const SEL_OPTS = [
  ['', 'any'],
  ['yes', 'yes'],
  ['no', 'no'],
];

registerSearchField({
  id: 'controls:filter',
  order: 60,
  mode: 'both',
  keys: ['control'],
  render: () => html`<fieldset class="ctl-field">
    <legend>Control <small>narrows the list; read at the latest block</small></legend>
    <label class="mini"
      >Controlled by
      <select name="controls-owner">
        <option value="">anyone</option>
        ${OWNER_OPTIONS.map(([v, t]) => html`<option value="${v}">${t}</option>`)}
      </select></label
    >
    ${[
      ['pausable', 'Pausable'],
      ['upgradeable', 'Upgradeable'],
      ['paused', 'Paused now'],
    ].map(
      ([k, label]) => html`<label class="mini"
        >${label}
        <select name="controls-${k}">
          ${SEL_OPTS.map(([v, t]) => html`<option value="${v}">${t}</option>`)}
        </select></label
      >`,
    )}
  </fieldset>`,
  read: (form) => {
    const out = {};
    const v = (n) => form.elements[`controls-${n}`]?.value ?? '';
    if (OWNER_KINDS.includes(v('owner'))) out.owner = v('owner');
    for (const k of ['pausable', 'upgradeable', 'paused']) if (v(k) === 'yes' || v(k) === 'no') out[k] = v(k) === 'yes';
    return Object.keys(out).length ? { control: out } : {};
  },
  load: (query, form) => {
    const c = isObj(query?.control) ? query.control : {};
    const set = (n, val) => {
      const el = form.elements[`controls-${n}`];
      if (el) el.value = val;
    };
    set('owner', OWNER_KINDS.includes(c.owner) ? c.owner : '');
    for (const k of ['pausable', 'upgradeable', 'paused']) set(k, c[k] === true ? 'yes' : c[k] === false ? 'no' : '');
  },
});

/* ------------------------------------------------------------------ drawer section */

function controllerNode(chainId, c, depth = 0) {
  if (!isObj(c)) return '';
  const kind = ['eoa', 'safe', 'timelock', 'renounced', 'contract'].includes(c.kind) ? c.kind : 'contract';
  const safeLink = kind === 'safe' ? safeAppUrl(chainId, c.address) : null;
  const owners = Array.isArray(c.owners) ? c.owners.filter(addrOk) : [];
  const more = Number(c.ownersTotal) > owners.length ? Number(c.ownersTotal) - owners.length : 0;
  return html`<div class="ctl-node ${depth ? 'ctl-child' : ''}">
    <div class="ctl-line">
      <span class="ctl-kind ctl-k-${kind}">${describe(c)}</span>
      ${kind === 'renounced' ? html`<span class="mono faint">${String(c.address ?? '')}</span>` : addrLink(chainId, c.address, { inApp: c.indexed === true })}
      <span class="faint">via ${String(c.role ?? '')}</span>
      ${safeLink ? html`<a class="ctl-ext" href="${safeLink}" target="_blank" rel="noopener noreferrer">Safe app ↗</a>` : ''}
    </div>
    ${kind === 'safe'
      ? html`<div class="ctl-detail">
          ${num(c.threshold)} of ${num(c.ownersTotal ?? owners.length)} signers must sign${c.version ? html` · Safe ${String(c.version)}` : ''}
          ${Array.isArray(c.modules) && c.modules.length
            ? html`<div class="ctl-warn">${plural(c.modules.length, 'module')} enabled: a module can act without the threshold
                (${c.modules.filter(addrOk).map((m, i) => html`${i ? ', ' : ''}${addrLink(chainId, m)}`)})</div>`
            : ''}
          <details class="ctl-owners">
            <summary>Signers</summary>
            <ul>
              ${owners.map((o) => html`<li>${addrLink(chainId, o)}</li>`)}
              ${more ? html`<li class="faint">… and ${num(more)} more</li>` : ''}
            </ul>
          </details>
        </div>`
      : ''}
    ${kind === 'timelock'
      ? html`<div class="ctl-detail">Every change waits at least <b>${fmtDelay(c.delaySec)}</b> (${c.timelock === 'compound' ? 'Compound-style Timelock' : 'OpenZeppelin TimelockController'})</div>`
      : ''}
    ${kind === 'eoa' && addrOk(c.delegate) ? html`<div class="ctl-detail ctl-warn">EIP-7702: this key runs the code of ${addrLink(chainId, c.delegate)}</div>` : ''}
    ${c.note ? html`<div class="ctl-detail faint">${String(c.note)}</div>` : ''}
    ${depth < 2 && Array.isArray(c.controllers) && c.controllers.length
      ? html`<div class="ctl-children">${c.controllers.map((x) => controllerNode(chainId, x, depth + 1))}</div>`
      : ''}
  </div>`;
}

const roleName = (role) =>
  /of factory/.test(String(role)) ? 'factory admin' : role === 'DEFAULT_ADMIN_ROLE' ? 'DEFAULT_ADMIN_ROLE holder' : role === 'admin()' ? 'admin' : /slot/.test(String(role)) ? 'proxy admin' : 'owner';

function whoCanPause(chainId, c) {
  const eff = effective(c);
  if (!(c.pausable || c.killable)) {
    if (c.killed !== null && c.killed !== undefined) return html`A kill switch exists, but its window has closed: <b>nobody can pause it</b>. Users have to exit.`;
    return html`No pause switch found (no <code>paused()</code>, <code>isPaused()</code> or working <code>is_killed()</code>). In an incident, users have to exit.`;
  }
  const how = c.pausable ? html`<code>paused()</code>/<code>isPaused()</code>` : html`a kill switch (<code>is_killed()</code>)`;
  if (!eff)
    return html`Pausable through ${how}, but <b>who can use it was not identified</b>: no owner, admin, role holder or factory admin was found. Read its code to find the caller.`;
  const emergency = (eff.controllers ?? []).find((x) => isObj(x) && x.role === 'emergency_admin()');
  return html`Pausable through ${how}, most likely by the <b>${roleName(eff.role)}</b> (${describe(eff)})${
    emergency ? html`; its emergency admin is <b>${describe(emergency)}</b> ${addrLink(chainId, emergency.address)}` : ''
  }. The getter shows the state; the contract's code decides who may call the switch.`;
}

function rolesHtml(chainId, ac) {
  if (!isObj(ac)) return '';
  const admins = Array.isArray(ac.admins) ? ac.admins.filter(isObj) : [];
  const count = ac.count === null || ac.count === undefined ? null : Number(ac.count);
  const head =
    count === null
      ? html`AccessControl roles; their holders are not listed (no <code>getRoleMemberCount</code>).`
      : count === 0
        ? html`<b>Nobody</b> holds <code>DEFAULT_ADMIN_ROLE</code>: roles can no longer be granted or revoked.`
        : html`${plural(count, 'address', 'addresses')} hold${count === 1 ? 's' : ''} <code>DEFAULT_ADMIN_ROLE</code>${count > admins.length ? html` (the first ${num(admins.length)} listed)` : ''}.`;
  return html`<dt>Role admins</dt>
    <dd>
      <div class="ctl-detail">${head}</div>
      ${admins.map((x) => controllerNode(chainId, x))}
    </dd>`;
}

function controlsHtml(chainId, c) {
  const k = kindOf(rowOf(c));
  const roles = [
    ['Owner', c.owner],
    ['Admin', c.admin],
    ['Pending owner', c.pendingOwner],
    ['Factory admin', c.factoryAdmin],
  ].filter(([, x]) => isObj(x));
  const proxy = isObj(c.proxy) ? c.proxy : null;
  const noCode = /^Not (a contract|deployed)/.test(String(c.summary ?? ''));
  const state = noCode
    ? html`<span class="badge">no code</span>`
    : c.killed === true
      ? html`<span class="badge hot">killed</span>`
      : c.paused === true
        ? html`<span class="badge hot">paused</span>`
        : c.paused === false || c.killed === false
          ? html`<span class="badge ok">running</span>`
          : html`<span class="badge">no pause state</span>`;
  return html`
    <p class="ctl-headline"><span class="ctl-kind ctl-k-${k}">${noCode ? 'No code' : KIND_LABEL[k]}</span> <b>${String(c.summary ?? '')}</b></p>
    <p class="faint small">${noCode ? 'There was no code at this address at this block.' : `${KIND_HINT[k]}.`}</p>
    <dl class="kv ctl-kv">
      <dt>State</dt>
      <dd>${state}</dd>
      ${roles.slice(0, 2).map(([label, x]) => html`<dt>${label}</dt><dd>${controllerNode(chainId, x)}</dd>`)}
      ${rolesHtml(chainId, c.accessControl)}
      ${roles.slice(2).map(([label, x]) => html`<dt>${label}</dt><dd>${controllerNode(chainId, x)}</dd>`)}
      <dt>Upgrades</dt>
      <dd>
        ${c.upgradeable
          ? html`<span class="badge warn">upgradeable</span> ${proxy ? html`${String(proxy.kind ?? 'proxy')} proxy${addrOk(proxy.implementation) ? html` → ${addrLink(chainId, proxy.implementation, { inApp: true })}` : ''}` : ''}
              ${isObj(c.proxyAdmin) ? controllerNode(chainId, c.proxyAdmin) : html`<div class="ctl-detail faint">No admin slot: the implementation decides who may upgrade (usually the owner).</div>`}`
          : html`Not upgradeable${proxy && addrOk(proxy.implementation) ? html` (${String(proxy.kind ?? '')} → ${addrLink(chainId, proxy.implementation, { inApp: true })})` : ''}`}
      </dd>
      ${noCode ? '' : html`<dt>Who can pause</dt><dd>${whoCanPause(chainId, c)}</dd>`}
    </dl>
    ${Array.isArray(c.notes) && c.notes.length ? html`<ul class="ctl-notes">${c.notes.map((n) => html`<li>${String(n)}</li>`)}</ul>` : ''}
    <p class="faint small">
      As of block ${num(c.asOfBlock)}${c.latest ? ' (latest)' : ''}${Number(c.asOfTime) ? html`, <span title="${dateTime(c.asOfTime)}">${relTime(c.asOfTime)}</span>` : ''} · read
      ${relTime(c.probedAt)} on ${chainName(chainId)}
    </p>`;
}

/** The result's valuation block for this chain, when the result on screen was valued at a past block. */
function resultBlock(chainId) {
  const r = store.get('result');
  const b = r?.blocks?.[String(chainId)];
  return Number.isInteger(b) && r?.query && (r.query.block !== 'latest' || r.query.blocks) ? b : null;
}

async function pollJob(id, { timeoutMs = 120_000, onTick } = {}) {
  const t0 = Date.now();
  for (;;) {
    const j = await api(`/api/jobs/${encodeURIComponent(id)}`);
    onTick?.(j);
    if (['done', 'failed', 'cancelled'].includes(j.status)) return j;
    if (Date.now() - t0 > timeoutMs) throw new Error('The refresh job is still running; check the Index page.');
    await new Promise((r) => setTimeout(r, 900));
  }
}

registerDrawerSection({
  id: 'controls:admin',
  order: 15,
  title: 'Admin & pause',
  render: (contract) => {
    if (!isObj(contract) || !isAddr(contract.address)) return '';
    const hb = resultBlock(contract.chainId);
    return html`<div class="ctl-drawer">
      <div class="ctl-at" role="group" aria-label="Read control at">
        <label class="check"><input type="radio" name="ctl-at" value="latest" checked /> Now</label>
        <label class="check"><input type="radio" name="ctl-at" value="block" /> At block</label>
        <input type="text" name="ctl-block" inputmode="numeric" autocomplete="off" placeholder="${hb ? String(hb) : 'e.g. 17802130'}" value="${hb ? String(hb) : ''}" aria-label="Block number" />
        <button type="button" class="ghost" data-ctl="show">Show</button>
        <button type="button" class="ghost" data-ctl="refresh" title="Read it again from the chain (bypasses the one-hour cache)">Refresh</button>
      </div>
      <div class="ctl-body" aria-busy="true"><p class="muted"><span class="spinner"></span>Reading owner, admin and pause state…</p></div>
      <p class="sr-only" role="status" data-ctl-status></p>
    </div>`;
  },
  after: (el, contract) => {
    const chainId = contract.chainId;
    const address = String(contract.address).toLowerCase();
    const body = el.querySelector('.ctl-body');
    const status = el.querySelector('[data-ctl-status]');
    const blockInput = el.querySelector('input[name="ctl-block"]');
    let token = 0;
    // The section body is not a live region (opening the drawer must not read the whole control tree aloud): a read
    // the user asked for is summed up in one sentence through this status line instead. A fresh text node after a
    // tick, so the same sentence twice is still read.
    const say = (m) => {
      status.textContent = '';
      setTimeout(() => {
        if (status.isConnected) status.textContent = m;
      }, 30);
    };
    const at = () => (el.querySelector('input[name="ctl-at"]:checked')?.value === 'block' ? String(blockInput.value).trim() : 'latest');
    /** Read and show the controls. `announce`: the user asked for it (Show, Enter, Now), so say what came back. */
    const load = async ({ announce = false } = {}) => {
      const b = at();
      if (b !== 'latest' && !/^\d{1,12}$/.test(b)) {
        blockInput.setAttribute('aria-invalid', 'true');
        setHTML(body, html`<p class="err">Type a block number, or choose Now.</p>`);
        if (announce) say('Type a block number, or choose Now.');
        return null;
      }
      blockInput.removeAttribute('aria-invalid');
      const my = ++token;
      body.setAttribute('aria-busy', 'true');
      setHTML(body, html`<p class="muted"><span class="spinner"></span>Reading owner, admin and pause state${b === 'latest' ? '' : ` at block ${num(b)}`}…</p>`);
      try {
        const c = await api(`/api/controls/${encodeURIComponent(chainId)}/${address}${b === 'latest' ? '' : `?block=${encodeURIComponent(b)}`}`);
        if (my !== token || !el.isConnected) return null;
        setHTML(body, controlsHtml(chainId, c));
        if (announce) say(statusLine(c, num));
        return c;
      } catch (e) {
        if (my !== token || !el.isConnected) return null;
        setHTML(body, html`<p class="err">${e?.message ?? String(e)}</p>`);
        if (announce) say(`Could not read control: ${e?.message ?? String(e)}`);
        return null;
      } finally {
        if (my === token) body.setAttribute('aria-busy', 'false');
      }
    };
    el.querySelector('[data-ctl="show"]').addEventListener('click', () => load({ announce: true }));
    blockInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        el.querySelector('input[name="ctl-at"][value="block"]').checked = true;
        load({ announce: true });
      }
    });
    blockInput.addEventListener('focus', () => (el.querySelector('input[name="ctl-at"][value="block"]').checked = true));
    for (const r of el.querySelectorAll('input[name="ctl-at"]')) r.addEventListener('change', () => r.value === 'latest' && load({ announce: true }));
    el.querySelector('[data-ctl="refresh"]').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (isBusy(btn)) return;
      const b = at();
      if (b !== 'latest' && !/^\d{1,12}$/.test(b)) return load({ announce: true });
      setBusy(btn, true);
      body.setAttribute('aria-busy', 'true');
      setHTML(body, html`<p class="muted"><span class="spinner"></span>Reading it again from the chain…</p>`);
      try {
        const { job } = await api('/api/controls/refresh', { method: 'POST', body: { chainId, addresses: [address], block: b === 'latest' ? 'latest' : Number(b) } });
        const done = await pollJob(job.id, { timeoutMs: 60_000 });
        if (done.status !== 'done') throw new Error(done.error || `The refresh job ${done.status}.`);
        if (!el.isConnected) return;
        // A refresh that read nothing still ends 'done': what it did for this address is in its result.
        const outcome = refreshOutcome(done.result, chainId);
        const c = await load();
        if (!el.isConnected) return;
        if (!outcome.ok) {
          // What is on screen is the read from before (the one-hour cache), not a new one: say so, above it and once aloud.
          const msg = `Could not read control again: ${outcome.error}${c ? `; showing the cached read from block ${num(c.asOfBlock)}` : ''}.`;
          const note = document.createElement('p');
          note.className = 'err';
          note.textContent = msg;
          body.prepend(note);
          toast(msg, { kind: 'error' });
        } else if (c) toast(statusLine(c, num).replace(/^Control read/, 'Control read again'), { kind: 'ok' });
        // The toast is the app's status line: it says what came back, once.
        else if (body.querySelector('.err')) say(`Could not read control again: ${body.textContent.trim()}`);
      } catch (err) {
        if (!el.isConnected) return;
        body.setAttribute('aria-busy', 'false');
        setHTML(body, html`<p class="err">${err?.message ?? String(err)}</p>`);
        say(`Could not read control again: ${err?.message ?? String(err)}`);
      } finally {
        setBusy(btn, false);
      }
    });
    load();
  },
});

/* ------------------------------------------------------------------ triage action */

function triageText(result, t) {
  const lines = [`Triage by control: ${result.results.length} rows, ${usd(t.total)} at risk (list ${result.commitment?.id ?? '?'})`];
  for (const b of t.buckets)
    lines.push(`- ${KIND_LABEL[b.kind]}: ${b.rows} rows, ${usd(b.usd)} (${t.total > 0 ? Math.round((100 * b.usd) / t.total) : 0}%)${b.paused ? `, ${b.paused} paused` : ''}`);
  if (t.top.length) {
    lines.push('', 'Controllers holding the most value:');
    for (const x of t.top) lines.push(`- ${x.address} (${x.text || x.kind || '?'}, ${chainName(x.chainId)}): ${x.rows} rows, ${usd(x.usd)}`);
  }
  return lines.join('\n');
}

function triageCsv(result) {
  const lines = [CSV_HEAD.join(','), ...csvRows(result.results).map((vals) => vals.map(csvCell).join(','))];
  lines.push(`# control read at the latest block; list ${result.commitment?.listHash ?? ''}`);
  return lines.join('\n');
}

function triageBody(result, t, busyNote) {
  const missing = t.buckets.find((b) => b.kind === 'unread')?.rows ?? 0;
  const pct = (v) => (t.total > 0 ? (100 * v) / t.total : 0);
  return html`
    <p class="muted">${plural(result.results.length, 'row')} · ${usd(t.total)} at risk · control read at the latest block, not at the list's valuation block.</p>
    <div class="tablewrap">
      <table class="simple ctl-triage">
        <thead>
          <tr><th>Control</th><th class="num">Rows</th><th class="num">Value at risk</th><th>Share of value</th><th class="num">Paused</th><th class="num">Pausable</th><th class="num">Upgradeable</th></tr>
        </thead>
        <tbody>
          ${t.buckets.map(
            (b) => html`<tr>
              <td><span class="ctl-kind ctl-k-${b.kind}">${KIND_LABEL[b.kind]}</span><div class="faint small">${KIND_HINT[b.kind]}</div></td>
              <td class="num">${num(b.rows)}</td>
              <td class="num">${usd(b.usd)}</td>
              <td><div class="ctl-bar" aria-hidden="true"><span class="ctl-k-${b.kind}" data-w="${pct(b.usd)}"></span></div><span class="small">${Math.round(pct(b.usd))}%</span></td>
              <td class="num">${num(b.paused)}</td>
              <td class="num">${num(b.pausable)}</td>
              <td class="num">${num(b.upgradeable)}</td>
            </tr>`,
          )}
        </tbody>
      </table>
    </div>
    ${t.top.length
      ? html`<h3 class="ctl-h">Controllers holding the most value</h3>
          <div class="tablewrap">
            <table class="simple">
              <thead><tr><th>Controller</th><th>What it is</th><th class="num">Rows</th><th class="num">Value</th></tr></thead>
              <tbody>
                ${t.top.map((x) => {
                  const app = x.kind === 'safe' ? safeAppUrl(x.chainId, x.address) : null;
                  return html`<tr>
                    <td>${addrLink(x.chainId, x.address)}${app ? html` <a class="ctl-ext" href="${app}" target="_blank" rel="noopener noreferrer">Safe app ↗</a>` : ''}</td>
                    <td>${x.text || KIND_LABEL[x.kind] || '?'}</td>
                    <td class="num">${num(x.rows)}</td>
                    <td class="num">${usd(x.usd)}</td>
                  </tr>`;
                })}
              </tbody>
            </table>
          </div>`
      : ''}
    ${missing
      ? html`<div class="notice ctl-missing">
          <p>${plural(missing, 'row')} ${missing === 1 ? 'has' : 'have'} not been read yet, or could not be read.</p>
          <button type="button" class="ghost" data-ctl="probe">Read them now</button>
          <span class="muted small ctl-progress">${busyNote ?? ''}</span>
        </div>`
      : ''}`;
}

/**
 * Read the rows without controls (or whose read failed) through the refresh job, then fetch the cached views in pages
 * of 100. Returns how many rows were asked for and got a view, and why a chunk read nothing or only part (each job's
 * result, as the drawer's Refresh reads it: refreshOutcome). A job that ends 'done' may still have read nothing.
 */
async function probeMissing(result, onNote) {
  const want = new Map();
  for (const r of unreadRows(result.results)) want.set(r.chainId, [...(want.get(r.chainId) ?? []), String(r.address).toLowerCase()]);
  let filled = 0;
  let asked = 0;
  const errors = [];
  for (const [chainId, list] of want) {
    for (let i = 0; i < list.length; i += 5000) {
      const part = list.slice(i, i + 5000);
      onNote(`Reading ${plural(part.length, 'contract')} on ${chainName(chainId)}…`);
      const { job } = await api('/api/controls/refresh', { method: 'POST', body: { chainId, addresses: part } });
      const done = await pollJob(job.id, {
        timeoutMs: 600_000,
        onTick: (j) => j.progress?.total && onNote(`Reading on ${chainName(chainId)}: ${num(j.progress.done)} of ${num(j.progress.total)}…`),
      });
      if (done.status !== 'done') throw new Error(done.error || `The refresh job ${done.status}.`);
      asked += part.length;
      const outcome = refreshOutcome(done.result, chainId);
      if (!outcome.ok && outcome.error) errors.push(`${chainName(chainId)}: ${outcome.error}`);
      for (let k = 0; k < part.length; k += 100) {
        const page = part.slice(k, k + 100);
        const got = await api(`/api/controls/${encodeURIComponent(chainId)}?addresses=${page.join(',')}`);
        for (const r of result.results) {
          const c = got?.controls?.[String(r.address).toLowerCase()];
          if (r.chainId === chainId && isObj(c)) {
            r.extras = isObj(r.extras) ? r.extras : {};
            r.extras.controls = c;
            filled++;
          }
        }
      }
    }
  }
  return { filled, asked, errors };
}


registerResultAction({
  id: 'controls:triage',
  order: 60,
  label: 'Triage by control',
  title: 'Value at risk by who controls it: an EOA, a Safe, a timelock, nobody (renounced)',
  enabled: (result) => Array.isArray(result?.results) && result.results.length > 0,
  run: (result) =>
    new Promise((resolve) => {
      const dlg = document.createElement('dialog');
      dlg.className = 'ctl-dialog';
      dlg.setAttribute('aria-labelledby', 'ctl-dialog-title');
      const draw = (note) => {
        const t = triage(result.results);
        setHTML(
          dlg,
          html`<div class="ctl-dhead">
              <h2 id="ctl-dialog-title">Triage by control</h2>
              <button type="button" class="icon-btn" data-ctl="close" aria-label="Close">✕</button>
            </div>
            <div class="ctl-dbody">${triageBody(result, t, note)}</div>
            <div class="row-actions">
              <button type="button" class="ghost" data-ctl="copy">Copy summary</button>
              <button type="button" class="ghost" data-ctl="csv">Download CSV</button>
              <button type="button" class="primary" data-ctl="close">Close</button>
            </div>`,
        );
        applyWidths(dlg);
        return t;
      };
      let t = draw();
      dlg.addEventListener('click', async (e) => {
        const el = e.target instanceof Element ? e.target : null;
        // A click on the dialog element itself is on its padding or on the backdrop: only the backdrop closes it.
        if (el === dlg) {
          if (outsideBox(dlg.getBoundingClientRect(), e.clientX, e.clientY)) dlg.close();
          return;
        }
        // An in-app link would open the drawer under this modal: close first, and let the app follow the link.
        if (el?.closest('a[href^="#/"]')) {
          dlg.close();
          return;
        }
        const b = el?.closest('[data-ctl]');
        if (!b) return;
        const what = b.dataset.ctl;
        if (what === 'close') dlg.close();
        else if (what === 'copy') copyAndToast(triageText(result, t), 'Triage summary copied');
        else if (what === 'csv') downloadText(`blast-radius-${result.commitment?.id ?? 'list'}-control.csv`, triageCsv(result), 'text/csv;charset=utf-8');
        else if (what === 'probe') {
          if (isBusy(b)) return;
          setBusy(b, true);
          const noteEl = dlg.querySelector('.ctl-progress');
          const say = (m) => noteEl && (noteEl.textContent = m);
          try {
            const got = await probeMissing(result, say);
            if (!dlg.open) return;
            const note = probeToast(got);
            toast(note.msg, { kind: note.kind });
            if (got.filled === 0) {
              // Nothing read: the notice stays, with the cause next to the button pressed (still usable).
              setBusy(b, false);
              say(note.msg);
              return;
            }
            t = draw();
            // Rows still unread keep their notice: the cause stays next to its button.
            if (got.errors.length) {
              const again = dlg.querySelector('.ctl-progress');
              if (again) again.textContent = note.msg;
            }
            (dlg.querySelector('[data-ctl="probe"]') ?? dlg.querySelector('[data-ctl="close"]'))?.focus();
          } catch (err) {
            setBusy(b, false);
            say(err?.message ?? String(err));
          }
        }
      });
      // Finish once, however the dialog closes (Escape, the buttons, the backdrop). The 'close' event is the usual
      // signal; watching the open attribute as well covers a browser that closes the dialog without firing it.
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        watch.disconnect();
        if (dlg.open) dlg.close();
        dlg.remove();
        resolve();
        // The toolbar button is disabled while run() is pending, so the dialog cannot hand focus back by itself
        // (unless a link opened the contract drawer, which takes the focus).
        setTimeout(() => {
          if (document.querySelector('#drawer:not([hidden])')) return;
          document.querySelector('button[data-action="controls:triage"]')?.focus();
        }, 0);
      };
      const watch = new MutationObserver(() => !dlg.open && dlg.isConnected && finish());
      dlg.addEventListener('close', finish);
      document.body.append(dlg);
      dlg.showModal();
      watch.observe(dlg, { attributes: true, attributeFilter: ['open'] });
      dlg.querySelector('[data-ctl="close"]')?.focus();
    }),
});
