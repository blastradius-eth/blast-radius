// contacts (browser): the "Notification plan" result action. Groups the current result (or the selected rows) by
// team: each team's deployments, summed value and the team's own contacts, with copy buttons and CSV / Markdown exports.
// What a single contract declares for itself (its own security contact) is listed apart, per contract, and never in
// "Copy contacts": anyone can deploy code that matches and declare an address of their own.

import { $, api, chainBadge, copyAndToast, downloadText, every, html, num, openContract, plural, setHTML, short, toast, usd } from '../../lib.js';
import { DECLARED_TITLE, confBadge, contactItem, contactLink, declaredBadge, httpsUrl, isBusy, planToCsv, planToMarkdown, setBusy, teamOrigin } from './shared.js';

const CONF = { high: 0, medium: 1, low: 2 };

/** The plan restricted to some rows (the selection), with sums recomputed. */
export function filterPlan(plan, rows) {
  const keep = new Set(rows.map((r) => `${r.chainId}:${String(r.address).toLowerCase()}`));
  const groups = [];
  for (const g of plan.groups) {
    const kept = g.rows.filter((r) => keep.has(`${r.chainId}:${r.address}`));
    if (!kept.length) continue;
    const conf = kept.reduce((best, r) => (CONF[r.confidence] < CONF[best] ? r.confidence : best), 'low');
    const addrs = new Set(kept.map((r) => r.address));
    const declared = (g.declared ?? []).map((x) => ({ ...x, rows: x.rows.filter((a) => addrs.has(a)) })).filter((x) => x.rows.length).map((x) => ({ ...x, count: x.rows.length }));
    groups.push({ ...g, rows: kept, declared, count: kept.length, totalUsd: kept.reduce((s, r) => s + (Number(r.totalUsd) || 0), 0), confidence: conf, reachable: kept.some((r) => r.reachable), chains: [...new Set(kept.map((r) => r.chainId))] });
  }
  groups.sort((a, b) => (a.key === 'unknown' ? 1 : 0) - (b.key === 'unknown' ? 1 : 0) || b.totalUsd - a.totalUsd);
  const all = groups.flatMap((g) => g.rows);
  return {
    ...plan,
    groups,
    summary: {
      rows: all.length,
      teams: groups.filter((g) => g.key !== 'unknown').length,
      unknownRows: groups.find((g) => g.key === 'unknown')?.count ?? 0,
      unreachableRows: all.filter((r) => !r.reachable).length,
      totalUsd: all.reduce((s, r) => s + (Number(r.totalUsd) || 0), 0),
      reachableUsd: all.filter((r) => r.reachable).reduce((s, r) => s + (Number(r.totalUsd) || 0), 0),
      pendingRows: plan.summary.pendingRows,
    },
  };
}

function groupHtml(g, i) {
  const t = g.team;
  return html`<li class="card ct-group ${g.key === 'unknown' ? 'unknown' : ''}">
    <div class="ct-ghead">
      <h3>${i + 1}. ${t ? t.name : 'Unknown team'}</h3>
      ${confBadge(g.confidence)}
      <span class="muted small">${plural(g.count, 'deployment')} · ${g.chains.map((c, i) => html`${i ? ' ' : ''}${chainBadge(c)}`)}</span>
      <span class="ct-gval">${usd(g.totalUsd)}</span>
    </div>
    ${t ? html`<p class="small muted">From ${teamOrigin(t)}${g.aliases?.length > 1 ? html`; also named ${g.aliases.filter((a) => a !== t.name).join(', ')}` : ''}${g.related?.length ? html`. Also involved: ${g.related.map((r) => r.name).join(', ')}` : ''}.</p>` : html`<p class="small muted">No source names a team for these deployments yet.</p>`}
    ${g.contacts.length ? html`<ul class="ct-contacts">${g.contacts.map(contactItem)}</ul>` : html`<p class="ct-none">No contact route of the team's own known.</p>`}
    ${g.declared?.length
      ? html`<div class="ct-declaredbox" title="${DECLARED_TITLE}">
          <p class="small"><b>Declared by single contracts only</b> ${declaredBadge()} <span class="muted">each reaches whoever deployed that contract, not the team: never send them the team-wide report.</span></p>
          <ul class="ct-contacts">
            ${g.declared.map(
              (x) => html`<li class="ct-contact ct-own">
                <span class="ct-kind">${x.kind}</span>${contactLink(x)}
                <span class="faint small">declared by ${plural(x.count, 'contract')}: ${x.rows.slice(0, 3).map((a, j) => html`${j ? ', ' : ''}<button type="button" class="link mono" data-ct-open="${`${g.rows.find((r) => r.address === a)?.chainId ?? 1}:${a}`}" aria-label="${`Open ${a}`}">${short(a)}</button>`)}${x.count > 3 ? ' …' : ''}</span>
                <button type="button" class="link ct-copy" data-copy="${x.value}" aria-label="${`Copy ${x.value}`}">copy</button>
              </li>`,
            )}
          </ul>
        </div>`
      : ''}
    ${(g.securityTxt ?? []).map((s) => {
      const u = httpsUrl(s.url);
      return html`<p class="small">security.txt: ${u ? html`<a href="${u}" target="_blank" rel="noopener noreferrer">${s.url}</a>` : s.domain}${s.expired ? html` <span class="badge hot">expired</span>` : ''}${s.canonicalMismatch ? html` <span class="badge warn">Canonical mismatch</span>` : ''}</p>`;
    })}
    <div class="row-actions">
      ${g.contacts.length ? html`<button type="button" class="ghost" data-ct-copyteam="${i}">Copy contacts</button>` : ''}
      <button type="button" class="ghost" data-ct-copyaddrs="${i}">Copy addresses</button>
    </div>
    <details>
      <summary>${plural(g.count, 'deployment')}</summary>
      <div class="ct-listwrap">
      <table class="simple">
        <thead><tr><th class="num">#</th><th>Chain</th><th>Address</th><th>Name</th><th class="num">Value</th><th>Declares</th><th><span class="sr-only">Open</span></th></tr></thead>
        <tbody>
          ${g.rows.map(
            (r) => html`<tr>
              <td class="num">${r.rank}</td>
              <td>${chainBadge(r.chainId)}</td>
              <td class="addr">${r.address}</td>
              <td>${r.name ?? ''}</td>
              <td class="num">${usd(r.totalUsd)}</td>
              <td class="ct-rowdecl">${(r.declared ?? []).length ? (r.declared ?? []).map((c, j) => html`${j ? html`<br />` : ''}${contactLink(c, { max: 34 })}`) : html`<span class="faint">—</span>`}</td>
              <td><button type="button" class="link" data-ct-open="${r.chainId}:${r.address}" aria-label="${`Open ${r.address}`}">open</button></td>
            </tr>`,
          )}
        </tbody>
      </table>
      </div>
    </details>
  </li>`;
}

function bodyHtml(p, { selected, jobNote }) {
  const s = p.summary;
  return html`<div class="ct-dhead">
      <h2 id="ct-plan-title">Notification plan</h2>
      <button type="button" class="icon-btn" data-ct-close aria-label="Close the notification plan">✕</button>
    </div>
    <div class="ct-sum">
      <span>List <code>${p.commitment.id}</code>${selected ? html` · <b>${num(selected)}</b> selected rows` : ''}</span>
      <span><b>${num(s.teams)}</b> teams</span>
      <span><b>${num(s.rows)}</b> deployments</span>
      <span><b>${usd(s.totalUsd)}</b> at risk</span>
      <span><b>${usd(s.reachableUsd)}</b> reachable</span>
      <span><b>${num(s.unreachableRows)}</b> without a contact route</span>
    </div>
    ${s.pendingRows
      ? html`<div class="callout warn" role="note">
          ${plural(s.pendingRows, 'row')} of this list still lack some lookups (creators, names or security.txt).
          <button type="button" class="link" data-ct-lookup>Look them up now</button>
          <span class="muted" data-ct-jobnote>${jobNote ?? ''}</span>
          <div class="small muted">This spends some Etherscan calls, and also fetches the security.txt of domains that contracts' own source names, which tells those domains someone looked.</div>
        </div>`
      : ''}
    <div class="row-actions">
      <button type="button" class="ghost" data-ct-md>Copy as Markdown</button>
      <button type="button" class="ghost" data-ct-dlmd>Download Markdown</button>
      <button type="button" class="ghost" data-ct-dlcsv>Download CSV</button>
    </div>
    ${p.groups.length ? html`<ol class="ct-groups">${p.groups.map(groupHtml)}</ol>` : html`<p class="ct-empty">No rows.</p>`}`;
}

/** The open plan: { dlg, dismiss() }, or null. */
let openDialog = null;

/** Open the plan for a result (and the selected rows, when any). Resolves once the dialog is up. */
export async function openPlan(result, rows) {
  const id = result?.commitment?.id;
  if (!/^[0-9a-f]{16}$/.test(String(id ?? ''))) throw new Error('This result has no list id; run the search again.');
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const load = async () => {
    const full = await api(`/api/contacts/teams?commitment=${id}`);
    return rows?.length ? filterPlan(full, rows) : full;
  };
  let plan = await load();
  openDialog?.dismiss();
  const dlg = document.createElement('dialog');
  dlg.className = 'ct-dialog';
  dlg.setAttribute('aria-labelledby', 'ct-plan-title');
  const wrap = document.createElement('div');
  wrap.className = 'ct-dwrap';
  dlg.append(wrap);
  document.body.append(dlg);
  let stopPoll = null;
  let jobNote = null;
  const draw = () => setHTML(wrap, bodyHtml(plan, { selected: rows?.length ?? 0, jobNote }));
  draw();
  // Closing is done here, synchronously, for every path (✕, backdrop, Escape, opening a row): the dialog's own
  // 'close' event is queued as a task, which a background tab may run late.
  let closed = false;
  const dismiss = () => {
    if (closed) return;
    closed = true;
    stopPoll?.();
    if (dlg.open) dlg.close();
    dlg.remove();
    if (openDialog?.dlg === dlg) openDialog = null;
    if (back && document.contains(back)) {
      back.focus({ preventScroll: true });
      // The button is in the results' closed "More" menu (the plan was opened from it, or the window narrowed while the
      // plan was open): an item of a closed menu cannot take focus, the menu's summary can.
      if (document.activeElement !== back) back.closest('details:not([open])')?.querySelector(':scope > summary')?.focus({ preventScroll: true });
    }
    // The button that opened the plan is gone (a banner's, removed once its lookup finished): the page takes focus, so
    // the keyboard does not start over at the top of the document.
    const now = document.activeElement;
    if (!now || now === document.body) $('#app')?.focus({ preventScroll: true });
  };
  openDialog = { dlg, dismiss };
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault(); // Escape
    dismiss();
  });
  dlg.addEventListener('close', dismiss);
  dlg.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    if (t === dlg) return dismiss(); // a click on the backdrop
    if (t.closest('[data-ct-close]')) return dismiss();
    const copy = t.closest('[data-copy]');
    if (copy) return copyAndToast(copy.dataset.copy ?? '', 'Copied');
    const team = t.closest('[data-ct-copyteam]');
    if (team) {
      // The team's own channels only: what a single contract declares never goes into the team's list.
      const g = plan.groups[Number(team.dataset.ctCopyteam)];
      const own = g.contacts.filter((c) => c.scope !== 'contract');
      return copyAndToast(own.map((c) => c.value).join('\n'), `Copied ${plural(own.length, 'team contact')}`);
    }
    const addrs = t.closest('[data-ct-copyaddrs]');
    if (addrs) {
      const g = plan.groups[Number(addrs.dataset.ctCopyaddrs)];
      return copyAndToast(g.rows.map((r) => r.address).join('\n'), `Copied ${plural(g.rows.length, 'address', 'addresses')}`);
    }
    if (t.closest('[data-ct-md]')) return copyAndToast(planToMarkdown(plan), 'Plan copied as Markdown');
    if (t.closest('[data-ct-dlmd]')) return downloadText(`blast-radius-${id}-notification-plan.md`, planToMarkdown(plan), 'text/markdown;charset=utf-8');
    if (t.closest('[data-ct-dlcsv]')) return downloadText(`blast-radius-${id}-notification-plan.csv`, planToCsv(plan), 'text/csv;charset=utf-8');
    const open = t.closest('[data-ct-open]');
    if (open) {
      const [chain, address] = String(open.dataset.ctOpen).split(':');
      if (!/^\d+$/.test(chain ?? '') || !/^0x[0-9a-f]{40}$/.test(address ?? '')) return;
      dismiss();
      return openContract(Number(chain), address);
    }
    const look = t.closest('[data-ct-lookup]');
    if (look) {
      if (isBusy(look)) return;
      setBusy(look, true);
      try {
        const r = await api('/api/jobs', { method: 'POST', body: { type: 'contacts:refresh', params: { commitmentId: id } } });
        const jobId = r.job?.id;
        jobNote = `Job ${jobId} is looking them up…`;
        const note = $('[data-ct-jobnote]', wrap);
        if (note) note.textContent = jobNote;
        stopPoll?.();
        stopPoll = every(3000, async () => {
          const j = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
          if (j.status === 'queued' || j.status === 'running') {
            const n = $('[data-ct-jobnote]', wrap);
            if (n) n.textContent = `Job ${jobId}: ${j.progress?.done ?? 0}/${j.progress?.total ?? '?'} ${j.progress?.note ?? ''}`;
            return;
          }
          stopPoll?.();
          jobNote = null;
          if (j.status === 'done') {
            const had = wrap.contains(document.activeElement);
            plan = await load();
            draw();
            // The plan was redrawn: keep keyboard focus in the dialog.
            if (had && !wrap.contains(document.activeElement)) ($('[data-ct-lookup]', wrap) ?? $('[data-ct-close]', wrap))?.focus();
            toast('Contacts updated', { kind: 'ok' });
          } else toast(`The lookup job ${j.status}${j.error ? `: ${j.error}` : ''}`, { kind: 'error' });
        });
      } catch (err) {
        setBusy(look, false);
        toast(err?.message ?? String(err), { kind: 'error' });
      }
    }
  });
  dlg.showModal();
  $('[data-ct-close]', wrap)?.focus();
}

