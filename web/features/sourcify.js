// Sourcify feature, browser half (src/features/sourcify): a "Sourcify" drawer section and a row badge.
//
// The drawer section looks the contract up when it opens: first the same address on every chain
// (GET /api/sourcify/all-chains/<address>), then the contract (GET /api/sourcify/<chain>/<address>). In that order, a
// contract Sourcify does not list on this chain costs one request, not two (the server records the all-chains answer
// for each chain), and both come from the server's cache when it holds them. It says clearly what is happening:
// looking up, not verified, the server's daily lookup cap or Sourcify's breaker stopping lookups, Sourcify turned off.
// An EIP-1167 clone is not looked up at all: it runs its implementation's code, and the section points there.
// The row badge reads only what the server's result enricher put in row.extras.sourcify (its cache): rendering
// results never makes a request.
// "Verify on Sourcify by similarity" publishes to Sourcify's public database: it is offered only when the server allows
// it (BLAST_SOURCIFY_VERIFY=on), it needs the admin token, and it is behind a confirmation that says what it does.

import { $, addStylesheet, api, every, html, registerDrawerSection, registerRowBadge, registerView, reloadDrawer, setHTML, toast } from '../lib.js';
import { attemptLine, chainsBody, cloneBody, discoveryBody, isClone, loadingBody, mainBody, rowBadge } from './sourcify/render.js';

addStylesheet(new URL('./sourcify.css', import.meta.url));

registerRowBadge({ id: 'sourcify:match', order: 35, render: rowBadge });

/** Follow a verify-similar attempt (GET /api/sourcify/verifications/<id>) until it ends, then show the outcome. */
function follow(el, id, statusEl) {
  let stop = null;
  stop = every(3000, async () => {
    if (!el.isConnected) return stop?.();
    let r;
    try {
      r = (await api(`/api/sourcify/verifications/${Number(id)}`)).record;
    } catch (e) {
      setHTML(statusEl, e?.message ?? String(e));
      return stop?.();
    }
    if (!el.isConnected) return stop?.();
    setHTML(statusEl, attemptLine(r));
    if (r.status === 'pending') return;
    stop?.();
    if (r.status === 'verified' || r.status === 'already_verified') {
      toast('Verified on Sourcify', { kind: 'ok' });
      reloadDrawer();
    }
  });
}

function wireVerify(el, c) {
  const chainId = Number(c.chainId);
  const address = String(c.address).toLowerCase();
  const box = $('.sf-verify', el);
  if (!box) return;
  const statusEl = $('.sf-vstatus', box);
  const following = box.dataset.sfFollow;
  if (following) return follow(el, following, statusEl);
  const open = $('[data-sf-verify]', box);
  const panel = $('.sf-confirm', box);
  if (!open || !panel) return;
  const close = () => {
    panel.hidden = true;
    open.setAttribute('aria-expanded', 'false');
    open.focus();
  };
  open.addEventListener('click', () => {
    panel.hidden = false;
    open.setAttribute('aria-expanded', 'true');
    panel.focus();
  });
  $('[data-sf-cancel]', panel)?.addEventListener('click', close);
  // Escape closes the confirmation, not the whole drawer.
  panel.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  });
  $('[data-sf-publish]', panel)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.getAttribute('aria-disabled') === 'true') return;
    btn.setAttribute('aria-disabled', 'true');
    setHTML(statusEl, 'Asking Sourcify to verify this contract…');
    try {
      const r = await api(`/api/sourcify/${chainId}/${address}/verify-similar`, { method: 'POST', body: { confirm: true } });
      panel.hidden = true;
      open.hidden = true;
      if (r.status === 'already_verified') {
        toast('Already verified on Sourcify', { kind: 'ok' });
        reloadDrawer();
        return;
      }
      setHTML(statusEl, attemptLine(r.record));
      statusEl.focus?.();
      follow(el, r.id, statusEl);
    } catch (err) {
      btn.removeAttribute('aria-disabled');
      setHTML(statusEl, err?.message ?? String(err));
      if (err?.status === 409 && err?.body?.code === 'in_progress' && err.body.record?.id) {
        panel.hidden = true;
        open.hidden = true;
        follow(el, err.body.record.id, statusEl);
      }
    }
  });
}

/** Look the same address up on every chain, then the contract, and fill the section in place. */
async function fill(el, c) {
  const body = $('.sf-body', el);
  if (!body) return;
  if (isClone(c)) {
    body.removeAttribute('aria-busy');
    setHTML(body, cloneBody(c));
    return;
  }
  const chainId = Number(c.chainId);
  const address = String(c.address).toLowerCase();
  const a = await api(`/api/sourcify/all-chains/${address}`).then(
    (x) => x,
    (e) => ({ error: e?.message ?? String(e) }),
  );
  if (!el.isConnected) return;
  let d;
  try {
    d = await api(`/api/sourcify/${chainId}/${address}`);
  } catch (e) {
    if (!el.isConnected) return;
    body.removeAttribute('aria-busy');
    setHTML(body, `Sourcify: ${e?.message ?? String(e)}`);
    body.classList.add('err');
    return;
  }
  if (!el.isConnected) return;
  setHTML(body, mainBody(c, d));
  body.removeAttribute('aria-busy');
  wireVerify(el, c);
  const host = $('.sf-chains', body);
  if (host) setHTML(host, chainsBody(c, a, d));
}

registerDrawerSection({
  id: 'sourcify',
  order: 26,
  title: 'Sourcify',
  // Shown at once with a "looking up" line; the lookup starts when the section is in the page.
  render: () => loadingBody(),
  after: (el, c) => {
    fill(el, c).catch((e) => {
      console.error('Blast Radius: the Sourcify section failed:', e);
      const body = $('.sf-body', el);
      if (body && el.isConnected) {
        body.removeAttribute('aria-busy');
        setHTML(body, `Sourcify: ${e?.message ?? String(e)}`);
      }
    });
  },
});

/**
 * The Sourcify view (#/sourcify): discovery from Sourcify's listing, chain by chain, without a key (Blockscout's
 * discovery on the Index page needs one on some chains): where each walk stands, the contracts waiting for a Sourcify
 * check, and buttons that start a discover-sourcify job (5 pages of 200; an admin action on servers with tokens).
 */
function renderDiscovery(el) {
  setHTML(
    el,
    html`<h1 class="page-title">Sourcify</h1>
      <p class="lede">
        Sourcify lists the contracts verified on each chain, newest first, without an API key. Discovery queues them (the newest since the last walk, or older ones with
        Backfill), 5 pages of 200 a run within a daily budget of listing pages; fetch then takes each one's source from Etherscan, or from Sourcify when Etherscan has
        none. For many contracts at once, Sourcify's Parquet export or BigQuery dataset is the way, not this API.
      </p>
      <div class="sf-disc-host"><p class="muted"><span class="spinner" aria-hidden="true"></span>Loading…</p></div>
      <p class="small sf-disc-status" role="status" aria-live="polite"></p>`,
  );
  const host = $('.sf-disc-host', el);
  const statusEl = $('.sf-disc-status', el);
  /** A discovery button by what it does, so a repaint can give focus back to its twin. */
  const keyOf = (b) => (b instanceof Element && b.matches('[data-sf-discover]') ? [b.dataset.sfDiscover, b.dataset.sfMode] : null);
  const load = async () => {
    try {
      const st = await api('/api/sourcify/status');
      if (!el.isConnected) return;
      // The repaint replaces the buttons: keep keyboard focus on the one that had it.
      const had = host.contains(document.activeElement) ? keyOf(document.activeElement) : null;
      setHTML(host, discoveryBody(st));
      if (had) host.querySelector(`[data-sf-discover="${CSS.escape(had[0])}"][data-sf-mode="${CSS.escape(had[1])}"]`)?.focus();
    } catch (e) {
      if (el.isConnected) setHTML(host, html`<p class="err">${e?.message ?? String(e)}</p>`);
    }
  };
  /** Follow a started job (GET /api/jobs/<id>) and show where the walk stands once it ends. */
  const followJob = (id, label) => {
    let stop = null;
    stop = every(3000, async () => {
      if (!el.isConnected) return stop?.();
      let j;
      try {
        j = await api(`/api/jobs/${encodeURIComponent(id)}`);
      } catch {
        return stop?.();
      }
      const job = j?.job ?? j;
      if (!job || job.status === 'queued' || job.status === 'running') return;
      stop?.();
      const r = job.result && typeof job.result === 'object' ? job.result : null;
      setHTML(
        statusEl,
        job.status === 'done'
          ? `${label} finished: ${Number(r?.added) || 0} new from ${Number(r?.pages) || 0} page(s)${r?.caughtUp ? ', caught up' : ''}${typeof r?.stopped === 'string' ? `; stopped early: ${r.stopped}` : ''}.`
          : `${label} ${job.status}${job.error ? `: ${job.error}` : ''}.`,
      );
      await load();
    });
  };
  host.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-sf-discover]');
    if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return;
    const chainId = Number(b.dataset.sfDiscover);
    const backfill = b.dataset.sfMode === 'backfill';
    const label = `Sourcify ${backfill ? 'backfill' : 'discovery'}`;
    b.setAttribute('aria-disabled', 'true');
    try {
      const r = await api('/api/jobs', { method: 'POST', body: { type: 'discover-sourcify', params: { chainId, backfill } } });
      setHTML(statusEl, r.deduped ? 'A Sourcify discovery is already queued or running on that chain.' : `Started ${label}: this page shows where the walk stands when it ends (the Index page follows the job).`);
      if (!r.deduped) toast(`Started ${label}.`, { kind: 'ok' });
      const id = r.job?.id ?? r.id;
      if (typeof id === 'string' && /^[0-9a-f]{8,32}$/.test(id)) followJob(id, label);
    } catch (err) {
      setHTML(statusEl, err?.message ?? String(err));
    } finally {
      b.removeAttribute('aria-disabled');
      await load();
    }
  });
  load();
}

registerView({ id: 'sourcify', title: 'Sourcify', nav: 'Sourcify', order: 66, group: 'data', icon: 'verified', render: renderDiscovery });
