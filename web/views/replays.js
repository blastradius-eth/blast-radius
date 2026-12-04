// Replays view (#/replays): does the tool find the contracts that were really drained, from generic discovery only?

import { api, chainBadge, chainName, contractHref, html, isAddr, matchBadge, num, registerView, searchHref, setHTML, usd, $ } from '../lib.js';

registerView({ id: 'replays', title: 'Replays', nav: 'Replays', order: 30, group: 'investigate', icon: 'replay', render });

async function render(el) {
  setHTML(
    el,
    html`<h1 class="page-title">Replays</h1>
      <p class="lede">
        Does this actually work? A replay builds the index with generic discovery only (the victims are never added by hand), runs the incident’s bug signature at a
        block before the first exploit, and checks where the contracts that were really drained land in the ranked list.
      </p>
      <div id="replays"><p class="muted"><span class="spinner"></span>Loading…</p></div>`,
  );
  const host = $('#replays', el);
  let list;
  try {
    list = await api('/api/replays');
  } catch (e) {
    return setHTML(host, html`<p class="err">${e?.message ?? String(e)}</p>`);
  }
  if (!Array.isArray(list) || !list.length) return renderEmpty(host);
  const reports = (await Promise.all(list.map((x) => api(`/api/replays/${encodeURIComponent(x.id)}`).catch(() => null)))).filter(Boolean);
  if (!host.isConnected) return;
  if (!reports.length) return renderEmpty(host);
  setHTML(host, html`${reports.map(replayCard)}`);
  host.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-href]');
    if (tr && !e.target.closest('a')) tr.querySelector('a.rowlink')?.click();
  });
  host.addEventListener('keydown', (e) => {
    const tr = e.target.closest?.('tr[data-href]');
    if (tr && e.key === 'Enter' && e.target === tr) tr.querySelector('a.rowlink')?.click();
  });
}

async function renderEmpty(host) {
  let presets = [];
  try {
    presets = await api('/api/presets');
  } catch {
    presets = [];
  }
  if (!host.isConnected) return;
  setHTML(
    host,
    html`<div class="card empty">
        <p>No replay has been run on this index yet. Run <code>npm run cli -- replay vyper-2023</code> to build one.</p>
        ${presets.length ? html`<p class="faint">Meanwhile, you can run each incident’s bug signature on the current index:</p>` : ''}
      </div>
      ${presets.length
        ? html`<div class="presetlist">
            ${presets.map(
              (p) => html`<article class="card replay mini">
                <h2>${p.title}</h2>
                <div class="meta">Incident ${p.date} · ${(p.query?.chains ?? [1]).map((c, i) => html`${i ? ' ' : ''}${chainBadge(c)}`)}</div>
                <p class="muted">${p.summary}</p>
                <div class="row-actions"><a class="ghost" href="${searchHref(p.query ?? {}, { preset: p.id })}">Run the signature</a></div>
              </article>`,
            )}
          </div>`
        : ''}`,
  );
}

const secs = (ms) => `${(Number(ms) / 1000).toFixed(1)} s`;

/**
 * How long the list took: the first run (a list from a pre-built index) and, when the query ran again at the block for
 * its values to settle, every run in all. A report from before firstRunMs has only queryMs: its recorded (last) run.
 */
export function timeStat(r) {
  const first = Number.isFinite(r.firstRunMs) ? r.firstRunMs : null;
  if (first === null)
    return html`<div class="stat">
      <span class="k">Time to the list</span><span class="v">${secs(r.queryMs ?? 0)}</span><span class="s">from a pre-built index${r.passes > 1 ? ` (the last of ${r.passes} runs)` : ''}</span>
    </div>`;
  return html`<div class="stat">
    <span class="k">Time to the list</span><span class="v">${secs(first)}</span><span class="s">first run, from a pre-built index</span>${r.passes > 1 && Number.isFinite(r.totalMs)
      ? html`<span class="s">all ${r.passes} runs at the block: ${secs(r.totalMs)}</span>`
      : ''}
  </div>`;
}

/** Why a figure may be higher, for the tooltip of its caveat: from its runs' pending parts, bounded gaps and deployments valued. */
function caveatText(pending, bounded, valued) {
  const apart = Object.entries(bounded ?? {}).map(([id, n]) => `${id} did not get to ${num(n)}${Number.isFinite(valued) ? ` of ${num(valued)}` : ''} deployments`);
  const incomplete = Number(pending) > 0 ? `Some values were incomplete when the replay was recorded (a read, a price or an adapter did not answer).` : '';
  return [incomplete, apart.length ? `A bounded valuation adapter is not waited for: ${apart.join(', ')}.` : ''].filter(Boolean).join(' ') || 'Some values were incomplete when the replay was recorded.';
}

/** Why the value at risk may be higher, for the tooltip of its caveat. */
export const valueCaveat = (r) => caveatText(r.pending, r.bounded, r.valued);
/** The same for the second figure (the broader signature, or the same-code query). */
export const broadCaveat = (r) => caveatText(r.broadPending, r.broadBounded, r.broadValued);

/**
 * A figure's caveat, in words: "not settled" while parts its runs wait for are missing (or the report does not say
 * which: an older one), "may be higher" when only a bounded adapter (holdings) left deployments out.
 */
export const caveatLabel = (pending, bounded) => (Number(pending) > 0 || !Object.keys(bounded ?? {}).length ? 'values not settled: it may be higher' : 'may be higher: bounded adapter coverage');

/** What the report's second figure is (reports stored before broadLabel: the ERC-2771 one is the same-code query). */
const broadLabel = (r) => (typeof r.broadLabel === 'string' && r.broadLabel ? r.broadLabel : r.id === 'erc2771-multicall-2023' ? 'same code as the TIME token' : 'broader signature');

/** The second figure with its caveat, worded as the value at risk's: "broader signature (any @nonreentrant): $1.2B (…)". */
export function broadFigure(r) {
  return html`${broadLabel(r)}: ${usd(r.broad?.totalUsd ?? 0)}${r.broadSettled === false
    ? html` <span class="warn-text" title="${broadCaveat(r)}">(${caveatLabel(r.broadPending, r.broadBounded)})</span>`
    : ''}`;
}

function replayCard(r) {
  const chainId = r.query?.chains?.[0] ?? 1;
  const victims = Array.isArray(r.victims) ? r.victims : [];
  const found = victims.filter((v) => v.found);
  // A victim with no value counted in the list has no rank (its place would only be its order among such rows).
  // (Reports stored before rank was left out for them carry that order as a rank: judged by the value here too.)
  const hasRank = (v) => typeof v.rank === 'number' && v.rank > 0 && !(typeof v.valueUsd === 'number' && v.valueUsd < 1);
  const ranked = found.filter(hasRank);
  const worst = Math.max(0, ...ranked.map((v) => v.rank));
  const unvalued = found.length - ranked.length;
  const foundNote = [
    ranked.length ? `${ranked.length === found.length ? 'all ' : ''}inside the top ${num(worst)}` : '',
    unvalued ? `${unvalued} with no value counted` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const distinct = Number.isFinite(r.distinctUsd) && r.distinctUsd < (r.totalUsd ?? 0) * 0.99 ? r.distinctUsd : null;
  const notes = Array.isArray(r.warnings) ? r.warnings.filter((w) => typeof w === 'string') : [];
  const victimSet = new Set(victims.map((v) => String(v.address).toLowerCase()));
  const cid = /^[0-9a-f]{16}$/.test(r.commitmentId ?? '') ? r.commitmentId : null;
  const sig = [r.query?.language, r.query?.compiler].filter(Boolean).join(' ');
  const rowAttrs = (addr) => (isAddr(addr) ? contractHref(chainId, addr) : null);
  return html`<article class="card replay">
    <h2>${r.title}</h2>
    <div class="meta">
      ${chainBadge(chainId)} Incident ${r.incidentDate} · valued at block ${num(r.block)} on ${chainName(chainId)} · replay run
      ${r.ranAt ? new Date(r.ranAt * 1000).toLocaleString().replace(/\s/g, '\u00a0') : '—'}
    </div>
    <p class="muted">
      Signature: ${sig ? html`<code>${sig}</code>` : ''}${(r.query?.features ?? []).length ? html` + <code>${r.query.features.join(', ')}</code>` : ''}${(r.query?.inherits ?? []).length
        ? html` inherits <code>${r.query.inherits.join(' + ')}</code>`
        : ''}
    </p>
    <div class="verdict">
      <div class="stat">
        <span class="k">Exploited contracts found</span><span class="v ${found.length === victims.length && victims.length ? 'accent' : ''}">${found.length} / ${victims.length}</span
        ><span class="s">${foundNote}</span>
      </div>
      <div class="stat"><span class="k">Deployments flagged</span><span class="v">${num(r.counts?.deployments)}</span><span class="s">${num(r.counts?.withValue)} holding value</span></div>
      <div class="stat">
        <span class="k">Value at risk</span><span class="v">${usd(r.totalUsd)}</span>${r.settled === false
          ? html`<span class="s"><span class="warn-text" title="${valueCaveat(r)}">${caveatLabel(r.pending, r.bounded)}</span></span>`
          : ''}${distinct !== null
          ? html`<span class="s" title="Without the value a row holds in another row's token (a gauge holding a listed pool's LP token): a lower bound on the double counting.">${usd(distinct)} counting each fund once</span>`
          : ''}<span class="s">${broadFigure(r)}</span>
      </div>
      ${timeStat(r)}
    </div>
    ${notes.length || r.settled === false
      ? html`<div class="callout warn" role="note">
          <b>${notes.length === 1 ? 'Note' : 'Notes'} on this run</b>${r.passes > 1 ? html` <span class="faint">(the query ran ${r.passes} times at the block for its values to settle)</span>` : ''}
          <ul>
            ${notes.map((w) => html`<li>${w}</li>`)}
          </ul>
        </div>`
      : ''}
    <h3 class="muted">The contracts that were actually exploited</h3>
    <div class="tablewrap">
      <table class="simple clickable">
        <thead><tr><th></th><th>Rank</th><th>Contract</th><th class="num">Value at the block</th><th>Exploited</th></tr></thead>
        <tbody>
          ${victims.map((v) => {
            const href = rowAttrs(v.address);
            return html`<tr ${href ? html`data-href="${href}" tabindex="0"` : ''}>
              <td>${v.found ? html`<span class="badge ok">found</span>` : html`<span class="badge victim">${v.indexed ? 'not matched' : 'not indexed'}</span>`}</td>
              <td>${hasRank(v)
                ? `#${v.rank}`
                : v.found
                  ? html`<span class="faint" title="${`No value counted for it in this list: one of ${num(v.zeroValueTies ?? 0)} rows with no value counted, ordered by address`}">no value counted</span>`
                  : '—'}</td>
              <td>${href ? html`<a class="rowlink" href="${href}">${v.label}</a>` : v.label}<div class="addr faint">${v.address}</div></td>
              <td class="num">${v.valueUsd != null ? usd(v.valueUsd) : '—'}${v.valueIncomplete ? html` <span class="badge warn" title="Part of its value did not answer at this block (a read, a price or a cap): it may be higher.">value incomplete</span>` : ''}</td>
              <td>${v.exploitedAt}</td>
            </tr>`;
          })}
        </tbody>
      </table>
    </div>
    <h3 class="muted">Top of the list a responder would have had that morning</h3>
    <div class="tablewrap">
      <table class="simple clickable">
        <thead><tr><th>#</th><th>Contract</th><th class="num">Value</th><th>Match</th></tr></thead>
        <tbody>
          ${(r.top ?? []).slice(0, 12).map((x) => {
            const href = rowAttrs(x.address);
            return html`<tr ${href ? html`data-href="${href}" tabindex="0"` : ''}>
              <td>${x.rank}</td>
              <td>
                ${href ? html`<a class="rowlink" href="${href}">${x.name ?? 'Unverified'}</a>` : x.name ?? 'Unverified'}
                ${victimSet.has(String(x.address).toLowerCase()) ? html`<span class="badge victim">exploited</span>` : ''}
                <div class="addr faint">${x.address}</div>
              </td>
              <td class="num">${usd(x.totalUsd)}</td>
              <td>${matchBadge(x.match)}</td>
            </tr>`;
          })}
        </tbody>
      </table>
    </div>
    <div class="row-actions">
      <a class="ghost" href="${searchHref({ ...(r.query ?? {}), chains: r.query?.chains ?? [chainId] }, { preset: r.id })}">Open the full list</a>
      ${cid ? html`<a class="ghost" href="/api/commitments/${cid}.csv">Export CSV</a>` : ''}
    </div>
    <p class="faint mono small hashline">list hash ${r.listHash ?? '—'}</p>
  </article>`;
}
