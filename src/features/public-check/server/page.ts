/**
 * The public check's page, rendered from the index's public metadata (lookup.ts PublicMeta): the local serve command
 * serves it at /, and the Vercel stage writes it to .vercel/output/static/index.html. Everything a visitor needs is in
 * the HTML itself (signatures, coverage, blocks, age, the code it runs); page.js adds the check, the ages (of the
 * snapshot and of its newest contract read) and the warning when either is past 7 days. It loads only its own files
 * (page.js, page.css, favicon.svg) and links out with rel="noreferrer noopener". Imports nothing (see lookup.ts).
 */
import { CHECKS_PER_MINUTE } from './handler.ts';
import { REASONS, REPO_URL, SHELL_MAX_CODE_SIZE, type ChainMeta, type PublicMeta, type Reason, type Signature } from './lookup.ts';

/**
 * The snapshot is promised to be at most this old: the page warns when the snapshot, or the newest contract read in it,
 * is older, and the builder refuses an index whose newest read is older than this before its copy (../build.ts).
 */
export const STALE_AFTER_DAYS = 7;

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const num = (n: number) => n.toLocaleString('en-US');
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const minute = (t: number) => `${new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const link = (href: string, text: string) => `<a href="${esc(href)}" rel="noreferrer noopener">${text}</a>`;

/** Why an indexed address could not be checked, in words (page.js words the same reasons for an answer). */
export const REASON_TEXT: Record<Reason, string> = {
  unverified: 'code read, but no verified source covers it',
  'implementation-unverified': 'a proxy or clone whose implementation the index has no verified source for, or could not identify',
  'not-read': 'found, but its code has not been read yet',
  'read-failed': 'the last attempt to read it failed',
  'no-code': 'no contract code at the address',
};

function signatureBlock(s: Signature, chains: ChainMeta[]): string {
  const per = chains.map((c) => `${num(s.deployments.byChain[String(c.id)] ?? 0)} on ${esc(c.name)}`).join(', ');
  return `<article class="sig" id="sig-${esc(s.id)}">
  <h3>${esc(s.title)}</h3>
  <p class="meta"><time datetime="${esc(s.date)}">${esc(s.date)}</time> · <code>${esc(s.id)}</code></p>
  <p>${esc(s.summary)}</p>
  <p><strong>Looks for:</strong> ${esc(s.conditions)}</p>
  <p class="caveat"><strong>What a match means here:</strong> ${esc(s.caveat)}</p>
  <p><strong>${num(s.deployments.total)}</strong> matching deployment${s.deployments.total === 1 ? '' : 's'} in this snapshot: ${per}.</p>
  <p class="sources">Sources: ${s.sources.map((x) => link(x.url, esc(x.label))).join(' · ')}</p>
</article>`;
}

function coverageRows(chains: ChainMeta[]): string {
  return chains
    .map((c) => {
      const why = REASONS.filter((r) => c.notCheckable[r] > 0)
        .map((r) => `${num(c.notCheckable[r])} ${esc(REASON_TEXT[r])}`)
        .join('; ');
      return `<tr>
  <th scope="row">${esc(c.name)}${c.thin ? ' <span class="badge" title="Few contracts indexed on this chain">thin</span>' : ''}</th>
  <td>${num(c.indexed)}</td>
  <td>${num(c.checkable)}</td>
  <td>${num(c.verified)}</td>
  <td class="why">${why || '—'}</td>
</tr>`;
    })
    .join('\n');
}

function blocksList(chains: ChainMeta[]): string {
  return chains
    .map((c) => {
      const parts: string[] = [];
      if (c.reads) parts.push(day(c.reads.first) === day(c.reads.last) ? `contracts read on ${day(c.reads.first)} (UTC)` : `contracts read between ${day(c.reads.first)} and ${day(c.reads.last)} (UTC)`);
      if (c.factoryScans)
        parts.push(
          `${num(c.factoryScans.factories)} factor${c.factoryScans.factories === 1 ? 'y' : 'ies'} scanned for the contracts they created up to block ${num(c.factoryScans.min)} at least` +
            (c.factoryScans.max > c.factoryScans.min ? ` (the latest scan reached block ${num(c.factoryScans.max)})` : ''),
        );
      else parts.push('no factory scanned yet');
      return `<li><strong>${esc(c.name)}:</strong> ${parts.join('; ')}.</li>`;
    })
    .join('\n');
}

/** The newest contract read on any chain (contracts.fetched_at), or 0 when none is recorded. */
export const newestRead = (chains: ChainMeta[]): number => Math.max(0, ...chains.map((c) => c.reads?.last ?? 0));

/** The sentence naming the newest contract read, for the snapshot paragraph (page.js adds its age). */
function newestLine(chains: ChainMeta[]): string {
  const t = newestRead(chains);
  return t ? ` The newest contract read in it is from <time id="newest-read" datetime="${new Date(t * 1000).toISOString()}">${minute(t)}</time><span id="newest-age"></span>.` : '';
}

function thinNotes(chains: ChainMeta[]): string {
  const best = Math.max(...chains.map((c) => c.indexed));
  return chains
    .filter((c) => c.thin)
    .map(
      (c) =>
        `<p class="note"><strong>${esc(c.name)} is thin:</strong> the snapshot holds ${num(c.indexed)} contracts there, against ${num(best)} on the best-covered chain. Most ${esc(c.name)} contracts are not in it, so “not in the index” says very little on ${esc(c.name)}.</p>`,
    )
    .join('\n');
}

function codeLine(meta: PublicMeta): string {
  const { commit, tag } = meta.code;
  if (!commit) return '<p>This copy was built from a working tree with no recorded commit (a local test build).</p>';
  const short = commit.slice(0, 12);
  const commitLink = link(`${REPO_URL}/commit/${commit}`, `<code>${esc(short)}</code>`);
  return tag
    ? `<p>This page runs Blast Radius ${link(`${REPO_URL}/tree/${encodeURIComponent(tag).replace(/%2F/g, '/')}`, `<strong>${esc(tag)}</strong>`)}, commit ${commitLink}.</p>`
    : `<p>This page runs Blast Radius at commit ${commitLink} (no tag points at it).</p>`;
}

/** The JSON island page.js reads: `<` escaped, so no string in it can close the script element. */
function island(meta: PublicMeta): string {
  const LS = String.fromCharCode(0x2028);
  const PS = String.fromCharCode(0x2029);
  return JSON.stringify({ ...meta, staleAfterDays: STALE_AFTER_DAYS }).replace(/</g, '\\u003c').split(LS).join('\\u2028').split(PS).join('\\u2029');
}

/** The whole page, as HTML. */
export function renderPage(meta: PublicMeta): string {
  const chains = meta.chains;
  const names = chains.map((c) => esc(c.name));
  const chainList = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('');
  const options = chains.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('\n          ');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="referrer" content="no-referrer" />
    <title>Blast Radius public check: does this contract run code with a known bug?</title>
    <meta name="description" content="Enter one contract address: the check says whether it matches a published bug signature in a snapshot of the Blast Radius index on ${chainList}." />
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/page.css" />
    <script type="application/json" id="meta">${island(meta)}</script>
    <script src="/page.js" defer></script>
  </head>
  <body>
    <a class="skip" href="#check">Skip to the check</a>
    <header class="top">
      <span class="brand">
        <svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="14" class="ring r3" /><circle cx="16" cy="16" r="9.5" class="ring r2" /><circle cx="16" cy="16" r="5" class="ring r1" /><circle cx="16" cy="16" r="2" class="core" /></svg>
        <span>Blast Radius</span>
        <span class="muted">public check</span>
      </span>
    </header>
    <main id="main">
      <section id="check" class="panel" aria-labelledby="check-title">
        <h1 id="check-title">Does this contract run code with a known bug?</h1>
        <p class="lede">Enter one contract address. The check looks it up in a snapshot of the Blast Radius index on ${chainList}, and says whether it matches a published bug signature.</p>
        <form id="check-form" method="post" action="/api/check" novalidate>
          <div class="field">
            <label for="address">Contract address</label>
            <input id="address" type="text" inputmode="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="42" placeholder="0x…" aria-describedby="address-help" required />
            <p id="address-help" class="help">0x followed by 40 hexadecimal digits. The address is sent only in the body of one request, and it is never recorded.</p>
          </div>
          <div class="field">
            <label for="chain">Chain</label>
            <select id="chain">
          <option value="">All ${chains.length === 4 ? 'four' : num(chains.length)} chains</option>
          ${options}
            </select>
          </div>
          <button id="check-button" type="submit">Check</button>
        </form>
        <noscript><p class="note">The check needs JavaScript: the page sends the address in the body of a request, never in a link or the address bar.</p></noscript>
        <div id="result" class="result" role="region" aria-live="polite" aria-label="Result" tabindex="-1"></div>
      </section>

      <section id="meaning" aria-labelledby="meaning-title">
        <h2 id="meaning-title">What the answer means</h2>
        <ul class="answers">
          <li><strong>Matches a signature:</strong> the code the contract runs has the pattern the bug needs: its own verified source, the verified source of the implementation it points at (a proxy or a clone), or byte-identical code to a contract whose verified source matches. It does <em>not</em> prove the contract can be exploited, that it is still unpatched, or that it holds anything. Each signature below says what its match does not show.</li>
          <li><strong>Checked, no match:</strong> the code it runs could be checked, and it matches none of the signatures as of the snapshot. For a contract of ${num(SHELL_MAX_CODE_SIZE / 1024)} KB or more that delegates to code the index does not know, such as a Diamond's facets, only its own source was checked, not that code (see What the snapshot covers).</li>
          <li><strong>In the index, cannot be checked:</strong> no verified source covers the code it runs (or its code has not been read), so the signatures could not be evaluated. That is not a clean bill of health.</li>
          <li><strong>Not in the index:</strong> the snapshot does not hold the address on that chain. That says nothing about the contract either way.</li>
        </ul>
      </section>

      <section id="signatures" aria-labelledby="signatures-title">
        <h2 id="signatures-title">Published bug signatures</h2>
        <p>Each signature is matched on its code conditions on every chain above, as the snapshot holds them: no valuation, and none of the historical blocks the incident replays use.</p>
        ${meta.signatures.map((s) => signatureBlock(s, chains)).join('\n        ')}
      </section>

      <section id="coverage" aria-labelledby="coverage-title">
        <h2 id="coverage-title">What the snapshot covers</h2>
        <div class="table-wrap">
          <table>
            <caption class="sr-only">Contracts in the snapshot, per chain</caption>
            <thead><tr><th scope="col">Chain</th><th scope="col">In the index</th><th scope="col">Checkable</th><th scope="col">Verified source</th><th scope="col">Not checkable, and why</th></tr></thead>
            <tbody>
${coverageRows(chains)}
            </tbody>
          </table>
        </div>
        ${thinNotes(chains)}
        <p class="help">Checkable: the code it runs has verified source: its own, its implementation's for a proxy or clone, or that of a contract with byte-identical code. A small verified contract whose source only delegates (under ${num(SHELL_MAX_CODE_SIZE / 1024)} KB of code), such as a Safe proxy, counts as a proxy: it is checkable only when the index knows its implementation. A larger contract that delegates to code the index does not know, such as a Diamond's facets, can still count as checked: on its own source, not on that code. The index holds the contracts Blast Radius has discovered: verified contracts listed by explorers and Sourcify, the contracts their factories created, and the implementations proxies point at. It is not every contract on the chain.</p>
      </section>

      <section id="snapshot" aria-labelledby="snapshot-title">
        <h2 id="snapshot-title">Snapshot: blocks and age</h2>
        <p>The snapshot was taken <time id="snapshot-time" datetime="${new Date(meta.snapshotAt * 1000).toISOString()}">${minute(meta.snapshotAt)}</time><span id="age"></span>.${newestLine(meta.chains)} It is rebuilt every day and is never meant to be more than ${STALE_AFTER_DAYS} days old.</p>
        <p id="stale" class="warn" role="alert" hidden></p>
        <p>The index is not taken at one block. Each contract's code, verified source and proxy implementation are as read from the chain when that contract was fetched; the database records when (the times below), not the block. The block numbers it records are the ones its factory scans reached:</p>
        <ul class="blocks">
${blocksList(chains)}
        </ul>
      </section>

      <section id="privacy" aria-labelledby="privacy-title">
        <h2 id="privacy-title">The address you check is never recorded</h2>
        <p>The address goes only in the body of one POST request, never in a link, the address bar, the browser's history, its storage or a cookie. The server answers from the snapshot it holds in memory: it stores nothing, logs nothing and sends nothing anywhere, so it keeps no record of a check. Its only memory of you is a rate limit (${CHECKS_PER_MINUTE} checks a minute): kept in memory as a salted hash of your network address, never written anywhere, and dropped at the first check after its minute is up (or when the server instance stops).</p>
        <p>The host, Vercel, sees what any web host sees for each request: the time, your IP address, your browser, the path <code>/api/check</code> and the answer's status. Its logs and firewall views keep these for up to a day (Observability Plus is off for this project), and Vercel also collects IP addresses for its own business purposes, such as DDoS mitigation. The address you check is never among them: it travels only in the request body, which Vercel's logs do not include. This page loads nothing from anyone else.</p>
      </section>

      <section id="code" aria-labelledby="code-title">
        <h2 id="code-title">The code it runs, and the full lists</h2>
        ${codeLine(meta)}
        <p>This public check shows only whether one address matches. The full lists (every deployment that runs each signature's code, ranked by value at risk, with who can pause or upgrade it and whom to contact) stay on private instances that coordinators run. To run your own, see ${link(REPO_URL, 'github.com/blastradius-eth/blast-radius')} (MIT).</p>
      </section>
    </main>
    <footer class="foot">
      <p>Blast Radius · snapshot of ${day(meta.snapshotAt)} · ${link(REPO_URL, 'source')}</p>
    </footer>
  </body>
</html>
`;
}
