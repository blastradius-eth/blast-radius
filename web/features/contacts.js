// contacts: the browser half of the contacts feature (src/features/contacts). Who runs each affected contract and how to
// reach them: a Team column, a "no contact" badge, a Contacts drawer section, a Notification plan action and a
// Contacts view for the manual registry. Everything is registered at module top level.

import {
  $,
  addStylesheet,
  api,
  every,
  html,
  keepShort,
  on,
  plural,
  registerDrawerSection,
  registerResultAction,
  registerResultColumn,
  registerRowBadge,
  registerView,
  showBanner,
  dismissBanner,
  store,
  toast,
} from '../lib.js';
import { DECLARED_TITLE, bestContact, confBadge, contactLink, isContractScoped, teamOrigin } from './contacts/shared.js';
import { afterSection, renderSection } from './contacts/drawer.js';
import { openPlan } from './contacts/plan.js';
import { renderRegistryView } from './contacts/view.js';

addStylesheet(new URL('./contacts.css', import.meta.url));

const info = (row) => {
  const c = row?.extras?.contacts;
  return c && typeof c === 'object' ? c : null;
};

registerResultColumn({
  id: 'contacts:team',
  title: 'Team',
  order: 55,
  className: 'ct-col',
  render: (row) => {
    const c = info(row);
    if (!c) return html`<span class="faint">—</span>`;
    const best = bestContact(c);
    return html`<div class="ct-team">
        ${c.team ? html`<span class="ct-name" title="${`From ${teamOrigin(c.team)}`}">${keepShort(c.team.name)}</span>` : html`<span class="ct-name unknown">unknown</span>`}
        ${confBadge(c.confidence)}
      </div>
      ${best
        ? isContractScoped(best)
          ? html`<div class="ct-best ct-own" title="${DECLARED_TITLE}"><span class="faint">declared:</span> ${contactLink(best, { max: 28 })}</div>`
          : html`<div class="ct-best">${contactLink(best, { max: 34 })}</div>`
        : ''}`;
  },
  sort: (a, b) => {
    const x = info(a)?.team?.name ?? '';
    const y = info(b)?.team?.name ?? '';
    if (!x !== !y) return x ? -1 : 1;
    return x.localeCompare(y);
  },
});

registerRowBadge({
  id: 'contacts:no-route',
  order: 50,
  render: (row) => {
    const c = info(row);
    if (!c || c.reachable) return '';
    return html`<span class="badge warn" title="${c.pending?.length ? `No contact route known yet (still to look up: ${c.pending.join(', ')})` : 'No contact route known for this contract'}">no contact</span>`;
  },
});

registerDrawerSection({ id: 'contacts', order: 15, title: 'Contacts', render: renderSection, after: afterSection });

registerResultAction({
  id: 'contacts:plan',
  order: 40,
  label: (_r, rows) => (rows.length ? `Notification plan (${rows.length})` : 'Notification plan'),
  title: 'Group the list (or the selected rows) by team, with contacts and value at risk, to notify each team once',
  enabled: (r) => /^[0-9a-f]{16}$/.test(String(r?.commitment?.id ?? '')) && (r?.results?.length ?? 0) > 0,
  run: (r, rows) => openPlan(r, rows),
});

registerView({ id: 'contacts', title: 'Contacts', nav: 'Contacts', order: 60, group: 'investigate', icon: 'contacts', render: renderRegistryView });

// When the enricher left lookups to a background job, say so, follow the job, and offer the plan when it is done.
let stopFollow = null;
on('result', (result) => {
  stopFollow?.();
  stopFollow = null;
  const rows = result?.results ?? [];
  const valid = (j) => typeof j === 'string' && /^[0-9a-f]{16}$/.test(j);
  const jobs = [...new Set(rows.map((r) => info(r)?.job).filter(valid))];
  // the rows a background job is looking up (rows tried recently are not queued again, so they carry no job)
  const looking = rows.filter((r) => valid(info(r)?.job)).length;
  if (!jobs.length || !looking) {
    dismissBanner('contacts:job');
    return;
  }
  const id = result?.commitment?.id;
  showBanner('contacts:job', html`<b>Contacts:</b> looking up ${plural(looking, 'row')} in the background (job ${jobs.join(', ')}).`, { kind: 'info', force: true });
  const left = new Set(jobs);
  stopFollow = every(4000, async () => {
    for (const j of [...left]) {
      const job = await api(`/api/jobs/${j}`);
      if (job.status !== 'queued' && job.status !== 'running') left.delete(j);
    }
    if (left.size) return;
    stopFollow?.();
    stopFollow = null;
    if (store.get('result')?.commitment?.id !== id) return;
    showBanner('contacts:job', html`<b>Contacts:</b> the background lookups finished. <button type="button" class="link" data-ct-showplan>Open the notification plan</button> or run the search again to refresh the Team column.`, { kind: 'info' });
    $('#banners [data-ct-showplan]')?.addEventListener('click', () => {
      const r = store.get('result');
      if (r?.commitment?.id === id) openPlan(r, []).catch((e) => toast(e?.message ?? String(e), { kind: 'error' }));
      dismissBanner('contacts:job');
    });
  }, { immediate: false });
});
