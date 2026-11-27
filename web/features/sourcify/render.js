// Sourcify feature, browser half: the markup of the "Sourcify" drawer section and of the row badge. Pure functions over
// the server's answers (GET /api/sourcify/...): no DOM access and no network, so they also run under Node in the tests.
// Everything that comes from Sourcify (contract names, paths, compiler strings, proxy types, messages) is third-party
// text: it only ever reaches the page through html``, which escapes it, and URLs are built here from checked parts.

import { chainBadge, chainById, chainName, contractHref, explorerUrl, html, isAddr, num, plural, relTime, short } from '../../lib.js';

/** What each verification status means, in plain language (the server keeps the same sentences in src/features/sourcify/text.ts). */
export const MEANING = {
  exact_match: 'The same sources and metadata as deployed: recompiling them gives the deployed bytecode, metadata hash included.',
  // Not "the metadata differs": Sourcify could not confirm it is the same. Vyper before 0.4.1 records no hash of its
  // sources, so for most Vyper contracts 'match' is the best result there is.
  match: 'The deployed bytecode: recompiling these files gives the code that runs, but Sourcify could not confirm they are the exact original files (comments, whitespace or file names may differ).',
};
/** Said after 'match' for a Vyper contract only: Solidity records a hash of its sources, so 'match' is no ceiling there. */
const VYPER_MATCH = 'For Vyper before 0.4.1, which records no hash of its sources, this is the best result Sourcify gives.';
/** A status in words, with the Vyper note for a Vyper contract's 'match'. */
export const meaning = (match, language) =>
  match === 'match' && typeof language === 'string' && language.trim().toLowerCase() === 'vyper' ? `${MEANING.match} ${VYPER_MATCH}` : (MEANING[match] ?? '');
const LABEL = { exact_match: 'exact match', match: 'match' };
/** A runtime or creation match in words: Sourcify's null is "not verified by Sourcify" (not checked, or not matched), not a mismatch. */
const level = (m) => LABEL[m] ?? 'not verified by Sourcify';
/** Sourcify's placeholder for a name it has no record of ('<unknown>'), or nothing. */
const placeholder = (v) => typeof v !== 'string' || !v.trim() || /^<unknown>(:<unknown>)?$/i.test(v.trim());
export const isMatch = (m) => m === 'exact_match' || m === 'match';
const HASH = /^0x[0-9a-fA-F]{64}$/;
const REPO = /^https:\/\/repo\.sourcify\.dev\/\d{1,12}\/0x[0-9a-fA-F]{40}$/;

/** A verification status as a badge (exact match green, match blue, anything else "not verified"). */
export function statusBadge(m) {
  if (m === 'exact_match') return html`<span class="badge ok">${LABEL.exact_match}</span>`;
  if (m === 'match') return html`<span class="badge info">${LABEL.match}</span>`;
  return html`<span class="badge">not verified</span>`;
}

/** The repository page of a contract: the server's link when it has the expected shape, else built from checked parts. */
export function repoUrl(chainId, address, fromServer) {
  if (typeof fromServer === 'string' && REPO.test(fromServer)) return fromServer;
  const id = Number(chainId);
  return Number.isSafeInteger(id) && id > 0 && isAddr(address) ? `https://repo.sourcify.dev/${id}/${String(address).toLowerCase()}` : null;
}

/** An explorer link for a transaction or a block, from the chain's explorer (GET /api/chains), or null. */
export function explorerLink(chainId, kind, value) {
  const base = chainById(chainId)?.explorer ?? (Number(chainId) === 1 ? 'https://etherscan.io' : null);
  if (!base || !/^https:\/\/[A-Za-z0-9.-]+(?:\/[\w./-]*)?$/.test(base)) return null;
  if (kind === 'tx') return HASH.test(String(value ?? '')) ? `${base.replace(/\/+$/, '')}/tx/${String(value).toLowerCase()}` : null;
  if (kind === 'block') {
    const n = Number(value);
    return value !== null && value !== undefined && value !== '' && Number.isSafeInteger(n) && n >= 0 ? `${base.replace(/\/+$/, '')}/block/${n}` : null;
  }
  return null;
}

const ext = (href, text, title) => (href ? html`<a class="mono" href="${href}" target="_blank" rel="noopener noreferrer" title="${title ?? ''}">${text} ↗</a>` : html`<span class="mono">${text}</span>`);
const addrLink = (chainId, a) => (isAddr(a) ? ext(explorerUrl(chainId, a), short(String(a).toLowerCase()), String(a).toLowerCase()) : html`<span class="faint">unknown</span>`);
/** ISO time from Sourcify as a short local date, or ''. */
const isoDay = (s) => {
  const t = Date.parse(String(s ?? ''));
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
};

/** The section while the lookup runs. */
export function loadingBody() {
  return html`<div class="sf-body" aria-busy="true">
    <p class="muted sf-loading"><span class="spinner" aria-hidden="true"></span>Looking this contract up on Sourcify…</p>
  </div>`;
}

/** Why a lookup did not happen or failed, in a sentence a person can act on. */
export function lookupProblem(err) {
  if (!err) return '';
  const k = String(err.kind ?? '');
  const retry = Number(err.retryAfterMs) > 0 ? ` Try again ${relTime(Date.now() / 1000 + Number(err.retryAfterMs) / 1000)}.` : '';
  if (k === 'cap') return html`This server's daily cap of Sourcify lookups is used up, so nothing new is asked today.${retry} ${err.message ? html`<span class="faint">(${err.message})</span>` : ''}`;
  if (k === 'client_rate') return html`${err.message ?? 'Too many lookups from this browser this minute.'}`;
  if (k === 'rate' || k === 'unavailable') {
    const detail = err.message ? html`<span class="faint">(${err.message})</span>` : '';
    // A status: Sourcify answered this lookup that way just now. None: the server's pause (its breaker) held it back.
    if (Number.isInteger(err.status))
      return k === 'rate'
        ? html`Sourcify answered this lookup with HTTP ${err.status} (too many requests).${retry} ${detail}`
        : html`Sourcify could not answer this lookup (HTTP ${err.status}).${retry} ${detail}`;
    return html`Sourcify asked this server to slow down or is not answering, so lookups are paused for a while.${retry} ${detail}`;
  }
  if (k === 'disabled') return html`Sourcify lookups are turned off on this server.`;
  // The message already says "Sourcify could not be reached ..." (or did not answer): not said twice.
  if (k === 'network') return html`${err.message ?? 'Sourcify could not be reached'}.${retry}`;
  return html`The lookup failed: ${err.message ?? 'unknown error'}.${retry}`;
}

function compareNote(d) {
  const cmp = d?.compare;
  if (!cmp?.note) return '';
  const cls = cmp.verification === 'sourcify-only' ? 'sf-note sf-only' : cmp.compiler === 'differ' || cmp.language === 'differ' ? 'sf-note sf-differ' : 'sf-note';
  return html`<p class="${cls}">${cmp.note}</p>`;
}

/** When the code delegates (a proxy the index resolved, or DELEGATECALL in its code), where to look next. */
const delegatesNote = (d) => (d?.index?.delegates ? html` <span class="sf-delegates">The bytecode delegates (DELEGATECALL): check where it delegates.</span>` : '');

function proxyLine(chainId, p, d) {
  // No answer: Sourcify could not resolve it (its resolver failed); only worth a line when the code delegates.
  if (!p || typeof p !== 'object') return d?.index?.delegates ? html`<dt>Proxy</dt><dd>Sourcify could not resolve it.${delegatesNote(d)}</dd>` : '';
  // What Sourcify checked is its list of known proxy patterns: "none found" is not "not a proxy".
  if (!p.isProxy) return html`<dt>Proxy</dt><dd>Sourcify detected no known proxy pattern.${delegatesNote(d)}</dd>`;
  const impls = (Array.isArray(p.implementations) ? p.implementations : []).filter((i) => isAddr(i?.address)).slice(0, 8);
  return html`<dt>Proxy</dt>
    <dd>
      ${typeof p.proxyType === 'string' && p.proxyType ? html`<span class="mono">${p.proxyType}</span>` : 'A proxy'}${impls.length
        ? html` running
          ${impls.map(
            (i, n) =>
              html`${n ? ', ' : ''}<a class="mono" href="${contractHref(chainId, i.address)}" title="${`Open ${String(i.address).toLowerCase()} in Blast Radius`}">${short(String(i.address).toLowerCase())}</a>${typeof i.name === 'string' && i.name
                ? html` <span class="muted">(${i.name})</span>`
                : ''}`,
          )}`
        : html` <span class="faint">(implementation unknown)</span>`}
    </dd>`;
}

function deploymentLines(chainId, dep) {
  if (!dep || typeof dep !== 'object') return '';
  const tx = typeof dep.transactionHash === 'string' ? dep.transactionHash : null;
  const block = dep.blockNumber;
  return html`<dt>Deployer</dt>
    <dd>${addrLink(chainId, dep.deployer)}</dd>
    <dt>Creation tx</dt>
    <dd>${tx && HASH.test(tx) ? ext(explorerLink(chainId, 'tx', tx), short(tx.toLowerCase()), tx.toLowerCase()) : html`<span class="faint">unknown</span>`}</dd>
    <dt>Block</dt>
    <dd>${block !== null && block !== undefined && Number.isSafeInteger(Number(block)) ? ext(explorerLink(chainId, 'block', block), num(block)) : html`<span class="faint">unknown</span>`}</dd>`;
}

function compilerLine(d) {
  const c = d.compilation;
  if (!c || typeof c !== 'object') return '';
  const agree = d.compare?.compiler;
  // Sourcify's '<unknown>' placeholders are no name: the index's name stands in, said to be the index's.
  const name = placeholder(c.name) ? null : c.name;
  const fq = placeholder(c.fullyQualifiedName) ? null : c.fullyQualifiedName;
  const indexName = typeof d.index?.name === 'string' && d.index.name ? d.index.name : null;
  return html`${name || fq
      ? html`<dt>Contract</dt>
          <dd>${name ?? ''}${fq ? html` <span class="faint mono sf-fqn">${fq}</span>` : ''}</dd>`
      : indexName
        ? html`<dt>Contract</dt>
            <dd>${indexName} <span class="faint">(the index's name; Sourcify recorded none)</span></dd>`
        : ''}
    <dt>Language</dt>
    <dd>${c.language ?? 'unknown'}</dd>
    <dt>Compiler</dt>
    <dd>
      <span class="mono">${[c.compiler, c.compilerVersion].filter((x) => typeof x === 'string' && x).join(' ') || 'unknown'}</span>
      ${agree === 'agree'
        ? html`<span class="badge ok" title="The index records the same compiler version">agrees</span>`
        : agree === 'differ'
          ? html`<span class="badge warn" title="${`The index records ${d.index?.compilerVersion ?? '?'}`}">differs</span>`
          : ''}
    </dd>`;
}

/** When the answer was looked up: now, or from the cache (and when Sourcify was asked). */
function freshness(d) {
  if (d.lookup?.error && (d.state === 'verified' || d.state === 'not_verified'))
    return html`<p class="small muted">Showing the cached answer: ${lookupProblem(d.lookup.error)}</p>`;
  if (d.lookup?.ran) return html`<p class="small faint">Looked up on Sourcify just now.</p>`;
  return d.checkedAt ? html`<p class="small faint">From the cache: Sourcify was asked ${relTime(d.checkedAt)}.</p>` : html`<p class="small faint">From the cache.</p>`;
}

/** The verify-similar block for a contract Sourcify has not verified (or ''), with its confirmation panel. */
export function verifyBlock(c, d) {
  const v = d?.verify;
  if (!v || d.state !== 'not_verified') return '';
  const last = v.last;
  const lastLine = last ? html`<p class="small muted sf-last">${attemptLine(last)}</p>` : '';
  if (!v.enabled)
    return v.eligible === false
      ? lastLine
      : html`${lastLine}<p class="small faint">Similarity verification is off on this server (BLAST_SOURCIFY_VERIFY=on turns it on; it publishes to Sourcify).</p>`;
  // The server says this caller may not publish (it needs the admin token): no offer, only why.
  if (v.allowed === false && last?.status !== 'pending')
    return v.eligible === false
      ? lastLine
      : html`${lastLine}<p class="small faint">Publishing a verification to Sourcify needs the admin token (BLAST_ADMIN_TOKEN) on this server.</p>`;
  // A running attempt: its line is the live status the module keeps up to date while it follows the job.
  if (last?.status === 'pending')
    return html`<div class="sf-verify" data-sf-follow="${last.id}"><p class="small sf-vstatus" role="status" aria-live="polite" tabindex="-1">${attemptLine(last)}</p></div>`;
  if (v.eligible === false) return html`${lastLine}<p class="small muted">Similarity verification: ${v.reason ?? 'not possible for this contract.'}</p>`;
  const id = `sf-confirm-${Number(c.chainId)}-${String(c.address).toLowerCase().slice(2, 10)}`;
  return html`<div class="sf-verify">
    ${lastLine}
    <div class="row-actions">
      <button type="button" class="ghost" data-sf-verify aria-expanded="false" aria-controls="${id}">Verify on Sourcify by similarity…</button>
    </div>
    <div class="notice confirm sf-confirm" id="${id}" role="group" aria-labelledby="${id}-h" aria-describedby="${id}-d" tabindex="-1" hidden>
      <p id="${id}-h"><b>Publish a verification to Sourcify?</b></p>
      <div id="${id}-d">
        <p>Sourcify looks for an already verified contract whose bytecode starts like this one's (the first ${num(v.minBytes ?? 75)} bytes), recompiles its source and, if the result is this contract's bytecode, <b>publishes this contract as verified in its public database</b>. Anyone can then read its source there. It cannot be undone.</p>
        <p class="small muted">While a bug is still private, consider whether readable source helps someone find this contract. Sourcify allows one attempt at a time and waits 10 minutes after an attempt that found no match.</p>
      </div>
      <div class="row-actions">
        <button type="button" class="primary" data-sf-publish>Publish to Sourcify</button>
        <button type="button" class="ghost" data-sf-cancel>Cancel</button>
      </div>
    </div>
    <p class="small sf-vstatus" role="status" aria-live="polite" tabindex="-1"></p>
  </div>`;
}

/** One verify-similar attempt in a sentence. */
export function attemptLine(r) {
  if (!r || typeof r !== 'object') return '';
  const when = relTime(r.finishedAt ?? r.updatedAt ?? r.requestedAt);
  const retry = Number(r.retryAt) > Date.now() / 1000 ? html` Sourcify accepts another attempt ${relTime(r.retryAt)}.` : '';
  switch (r.status) {
    case 'pending':
      return html`<span class="spinner" aria-hidden="true"></span>Sourcify is verifying this contract by similarity (attempt #${r.id}, asked ${relTime(r.requestedAt)}).`;
    case 'verified':
      return html`Verified by similarity ${when}${isMatch(r.match) ? html` (${LABEL[r.match]})` : ''}.`;
    case 'failed':
      return html`The similarity attempt ${when} found no match${r.code ? html` <span class="mono">(${r.code})</span>` : ''}${r.message ? html`: ${r.message}` : ''}.${retry}`;
    case 'already_verified':
      return html`Sourcify said ${when} that it is already verified.`;
    case 'refused':
      return html`Sourcify refused the attempt ${when}${r.code ? html` <span class="mono">(${r.code})</span>` : ''}${r.message ? html`: ${r.message}` : ''}.${retry}`;
    case 'timeout':
      return html`The attempt asked ${relTime(r.requestedAt)} was still running when this server stopped following it: ${r.message ?? 'look the contract up again later'}.`;
    default:
      return html`The attempt ${when} failed${r.message ? html`: ${r.message}` : ''}.`;
  }
}

/** The section for one lookup answer (GET /api/sourcify/<chain>/<address>). */
export function mainBody(c, d) {
  const chainId = Number(c.chainId);
  const address = String(c.address).toLowerCase();
  const repo = repoUrl(chainId, address, d?.repoUrl);
  const repoLink = repo ? html`<a class="ghost" href="${repo}" target="_blank" rel="noopener noreferrer">Open on Sourcify ↗</a>` : '';
  const chainsHost = html`<div class="sf-chains"><p class="small muted"><span class="spinner" aria-hidden="true"></span>Checking other chains…</p></div>`;
  if (!d || typeof d !== 'object') return html`<p class="err">No answer from the server.</p>`;
  if (d.state === 'unsupported') return html`<p class="muted">Sourcify does not verify contracts on ${chainName(chainId)}.</p>`;
  if (d.state === 'disabled')
    return html`<p class="muted">${d.lookup?.error?.message ? `${String(d.lookup.error.message).replace(/\.$/, '')}.` : 'Sourcify lookups are turned off on this server.'} Nothing is cached for this contract.</p>
      ${chainsHost}`;
  if (d.state === 'unknown')
    return html`<div class="sf-problem" role="status"><p class="err">${d.lookup?.error ? lookupProblem(d.lookup.error) : 'Not looked up on Sourcify yet.'}</p></div>
      ${chainsHost}
      <div class="row-actions">${repoLink}</div>`;
  if (d.state === 'not_verified')
    return html`<div class="sf-status">${statusBadge(null)}<span class="sf-meaning">Sourcify has no verified source for this contract on ${chainName(chainId)}.</span></div>
      ${d.index?.verified ? html`<p class="small muted">The index has its verified source; Sourcify simply does not.</p>` : ''}
      ${chainsHost} ${verifyBlock(c, d)} ${freshness(d)}`;
  return html`<div class="sf-status">${statusBadge(d.match)}<span class="sf-meaning">${meaning(d.match, d.compilation?.language ?? c?.language)}</span></div>
    <p class="small muted sf-sub">
      Runtime code: ${level(d.runtimeMatch)} · creation code: ${level(d.creationMatch)}${d.verifiedAt ? html` · verified on Sourcify ${isoDay(d.verifiedAt)}` : ''}
    </p>
    ${compareNote(d)}
    <dl class="kv tight sf-kv">${compilerLine(d)} ${deploymentLines(chainId, d.deployment)} ${proxyLine(chainId, d.proxyResolution, d)}</dl>
    ${chainsHost}
    <div class="row-actions">${repoLink}</div>
    ${freshness(d)}`;
}

/**
 * The section for an EIP-1167 clone: the code it runs is its implementation's, and Sourcify cannot verify a 45-byte
 * clone by similarity, so nothing is looked up for it (two requests that cannot tell more): the implementation's
 * Sourcify state is the one that matters, one click away.
 */
export function cloneBody(c) {
  const chainId = Number(c?.chainId);
  const impl = isAddr(c?.implementation) ? String(c.implementation).toLowerCase() : null;
  const repo = repoUrl(chainId, String(c?.address ?? '').toLowerCase(), null);
  return html`<p class="muted">
      An EIP-1167 clone: the code it runs is
      ${impl ? html`<a class="mono" href="${contractHref(chainId, impl)}" title="${`Open ${impl} in Blast Radius`}">${short(impl)}</a>` : 'its implementation'}'s, so the
      implementation's Sourcify state is the one that matters. Nothing is looked up for the clone itself.
    </p>
    ${repo ? html`<div class="row-actions"><a class="ghost" href="${repo}" target="_blank" rel="noopener noreferrer">Open the clone on Sourcify ↗</a></div>` : ''}`;
}

/** Whether the drawer treats this contract as an EIP-1167 clone (status clone, proxy kind eip1167, a valid implementation). */
export const isClone = (c) => c?.status === 'clone' && c?.proxy_kind === 'eip1167' && isAddr(c?.implementation);

/**
 * The same address on other chains (GET /api/sourcify/all-chains/<address>). `main` is the contract's own answer: when
 * both lookups were stopped for the same reason, the reason is not said twice.
 */
export function chainsBody(c, a, main) {
  const chainId = Number(c.chainId);
  if (!a || typeof a !== 'object' || a.state === 'disabled') return '';
  if (a.error) return html`<p class="small muted">Other chains: ${a.error}</p>`;
  if (a.state !== 'ok') {
    const err = a.lookup?.error;
    if (err && main?.lookup?.error?.kind === err.kind) return html`<p class="small muted">Other chains: not looked up, for the same reason.</p>`;
    return html`<p class="small muted">Other chains: ${err ? lookupProblem(err) : 'not looked up.'}</p>`;
  }
  const others = (Array.isArray(a.results) ? a.results : []).filter((r) => Number.isSafeInteger(Number(r?.chainId)) && Number(r.chainId) !== chainId);
  // Sourcify is turned off: the server still gives the answer it cached, and says why nothing new is asked.
  const fromCache = a.cached && a.lookup?.error?.kind === 'disabled' ? html` <span class="faint">(from the cache: Sourcify lookups are turned off on this server)</span>` : '';
  if (!others.length) return html`<p class="small muted">Not verified at this address on any other chain Sourcify knows.${fromCache}</p>`;
  const known = others.filter((r) => r.known && chainById(r.chainId));
  const rest = others.filter((r) => !(r.known && chainById(r.chainId)));
  return html`<div class="sf-other">
    <p class="small"><b>The same address is verified on ${plural(others.length, 'other chain')}</b> <span class="faint">(it can hold different code there: check before relying on it)</span>${fromCache}</p>
    ${known.length
      ? html`<ul class="sf-chainlist">
          ${known.map(
            (r) =>
              html`<li>
                ${chainBadge(r.chainId, { long: true })} ${statusBadge(r.match)}
                <a href="${contractHref(r.chainId, c.address)}" aria-label="${`Open in Blast Radius on ${chainName(r.chainId)}`}">Open in Blast Radius</a>
              </li>`,
          )}
        </ul>`
      : ''}
    ${rest.length
      ? html`<details class="sf-more">
          <summary>${plural(rest.length, 'chain')} Blast Radius does not index</summary>
          <p class="small mono">${rest.map((r) => String(Number(r.chainId))).join(', ')}</p>
        </details>`
      : ''}
  </div>`;
}

/**
 * The row badge, from row.extras.sourcify only (the result enricher reads the server's cache): no request is made to
 * render a result row. Nothing for rows Sourcify has not verified or nobody looked up.
 */
export function rowBadge(row) {
  const s = row?.extras?.sourcify;
  if (!s || typeof s !== 'object' || !isMatch(s.match)) return '';
  // Sourcify has source the index lacks, or the index's source came from Sourcify because Etherscan has none (or failed).
  const only = row.verified === false;
  const fromSourcify = !only && s.origin === 'sourcify';
  const compiler = typeof s.compiler === 'string' && s.compiler ? ` Compiler: ${s.compiler}.` : '';
  const why = only
    ? s.check === 'sourcify-pending'
      ? " The index has no verified source for it yet: its Sourcify check waits for this server's daily budget."
      : ' The index has no verified source for it; Sourcify has.'
    : fromSourcify
      ? s.check === 'etherscan-error'
        ? ' Etherscan could not be asked when it was indexed (it failed, or no configured key’s plan covers this chain): the index took its source from Sourcify.'
        : ' Etherscan has no verified source for it: the index took it from Sourcify.'
      : '';
  const title = `Sourcify: ${meaning(s.match, s.language ?? row.language)}${why}${compiler}`;
  const kind = only ? 'warn' : s.match === 'exact_match' ? 'ok' : 'info';
  // Not "Sourcify match": the results table also says "source match" (why a row matches), which means something else.
  const label = only ? 'source on Sourcify' : fromSourcify ? 'source from Sourcify' : s.match === 'exact_match' ? 'Sourcify ✓ exact' : 'Sourcify ✓ bytecode';
  return html`<span class="badge ${kind} sf-badge" title="${title}">${label}</span>`;
}

/** One discovery cursor in words: where the next walk of that kind starts. */
/**
 * Where a walk stands. The newest walk's mark is the highest matchId it covered (the top of what it walked): newer
 * contracts are picked up by the next walk; an unfinished one continues below where it stopped.
 */
export function cursorText(kind, v, resume) {
  if (kind === 'newest') {
    if (typeof v !== 'string' || !v) return html`<span class="faint">not walked yet</span>`;
    const reached = html`reached matchId <span class="mono">${v}</span>; newer contracts are picked up next`;
    return resume ? html`${reached}; an unfinished walk continues below <span class="mono">${resume}</span>` : reached;
  }
  if (v === 'done') return html`walked to the end of the listing`;
  return typeof v === 'string' && v ? html`continues below <span class="mono">${v}</span>` : html`<span class="faint">not started</span>`;
}

/**
 * The Sourcify view (#/sourcify): per chain, discovery's cursors (matchIds), the contracts whose Sourcify check waits
 * for the day's budget, and buttons that start a discover-sourcify job; above it, today's budgets. From
 * GET /api/sourcify/status only.
 */
export function discoveryBody(st) {
  if (!st || typeof st !== 'object') return html`<p class="err">No answer from the server.</p>`;
  const t = st.today && typeof st.today === 'object' ? st.today : {};
  const n = (x) => num(Number(x) || 0);
  const chains = Array.isArray(st.chains) ? st.chains : [];
  return html`<div class="card sf-budget">
      <p class="small">
        Today (UTC): <b>${n(t.lookups)}</b> of ${n(t.cap)} contract lookups (background ${n(t.background)} of ${n(t.backgroundCap)}, interactive ${n(t.interactive)} of
        ${n(t.interactiveCap)}), <b>${n(t.listPages)}</b> of ${n(t.listCap)} listing pages (backfill ${n(t.listBackfill)} of ${n(t.listBackfillCap)}).
        ${st.enabled === false ? html`<span class="warn-text">Sourcify is turned off on this server.</span>` : ''}
      </p>
    </div>
    <div class="sf-disc-wrap"><table class="simple sf-disc">
      <thead>
        <tr><th>Chain</th><th>Newest walk</th><th>Backfill</th><th>Waiting for a Sourcify check</th><th><span class="sr-only">Actions</span></th></tr>
      </thead>
      <tbody>
        ${chains.map((c) => {
          const id = Number(c?.chainId);
          if (!Number.isSafeInteger(id)) return '';
          const d = c.discovery && typeof c.discovery === 'object' ? c.discovery : {};
          const off = c.supported !== true || st.enabled === false;
          return html`<tr>
            <td>${chainBadge(id, { long: true })}</td>
            <td>${c.supported === true ? cursorText('newest', d.newestMark, d.resumeAfter) : html`<span class="faint">Sourcify does not serve it</span>`}</td>
            <td>${c.supported === true ? cursorText('backfill', d.backfill) : ''}</td>
            <td>${n(c.pendingChecks)}</td>
            <td class="sf-disc-acts">
              <button type="button" class="ghost" data-sf-discover="${id}" data-sf-mode="newest" ${off ? html`disabled` : ''} aria-label="${`Discover newest on ${chainName(id)}`}">Discover newest</button>
              <button type="button" class="ghost" data-sf-discover="${id}" data-sf-mode="backfill" ${off || d.backfill === 'done' ? html`disabled` : ''} aria-label="${`Backfill on ${chainName(id)}`}">Backfill</button>
            </td>
          </tr>`;
        })}
      </tbody>
    </table></div>`;
}
