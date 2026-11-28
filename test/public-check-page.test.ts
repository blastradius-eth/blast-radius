// The public check's page (src/features/public-check/server/page.ts and page.js; docs/public-check.md): what it says
// (what a match means and does not, the signatures with dates, sources and counts, coverage per chain with Base thin,
// the snapshot's blocks and age, the commit it runs, that nothing is recorded, where the full lists are), that it
// loads nothing from anyone else, and that its script sends the address only in the body of one POST and never puts
// it in the address bar, the history, storage or a cookie (run in a fake DOM whose location, history, storage and
// cookies are traps).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { prepareEnv, REPO } from './helpers.ts';
import { ADDR, READ_FIRST, READ_LAST } from './fixtures/public-check/seed.ts';
import { COMMIT, TAG, fixtureIndex } from './fixtures/public-check/build-fixture.ts';

const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const fx = fixtureIndex(path.join(env.dir, 'fx'));
const { checkAddress, parseIndex, REPO_URL } = await import('../src/features/public-check/server/lookup.ts');
const { renderPage, STALE_AFTER_DAYS } = await import('../src/features/public-check/server/page.ts');
const index = parseIndex(fs.readFileSync(fx.file));
const meta = index.meta;
const html = renderPage(meta);
const SCRIPT = fs.readFileSync(path.join(REPO, 'src', 'features', 'public-check', 'server', 'page.js'), 'utf8');

test('the page says what a match means and does not, per signature, with dates, sources and counts', () => {
  assert.match(html, /does <em>not<\/em> prove the contract can be exploited, that it is still unpatched, or that it holds anything/);
  for (const k of ['Matches a signature:', 'Checked, no match:', 'In the index, cannot be checked:', 'Not in the index:']) assert.ok(html.includes(k), k);
  for (const s of meta.signatures) {
    assert.ok(html.includes(`id="sig-${s.id}"`), s.id);
    for (const t of [s.title, s.date, s.conditions]) assert.ok(html.includes(t.replace(/&/g, '&amp;')), t);
    assert.ok(html.includes(s.caveat.replace(/’/g, '’')), `${s.id} caveat`);
    for (const src of s.sources) assert.ok(html.includes(`<a href="${src.url}" rel="noreferrer noopener">`), src.url);
    assert.ok(html.includes(`<strong>${s.deployments.total}</strong> matching deployment`), `${s.id} total`);
  }
  assert.match(html, /OpenZeppelin fixed Multicall in 4\.9\.4 and 5\.0\.1, and contracts built on those fixed versions inherit both and match too/);
  assert.match(html, /5<\/strong> matching deployments in this snapshot: 4 on Ethereum, 1 on Arbitrum One, 0 on OP Mainnet, 0 on Base/);
});

test('coverage per chain with counts, thin chains said to be thin, the snapshot’s blocks and age, the 7-day promise', () => {
  for (const c of meta.chains) assert.ok(html.includes(`<th scope="row">${c.name}`), c.name);
  assert.match(html, /<td>20<\/td>\s*<td>8<\/td>\s*<td>9<\/td>/, 'Ethereum: indexed, checkable, verified');
  assert.match(html, /2 code read, but no verified source covers it; 7 a proxy or clone whose implementation the index has no verified source for, or could not identify/);
  assert.match(
    html,
    /A small verified contract whose source only delegates \(under 2 KB of code\), such as a Safe proxy, counts as a proxy: it is checkable only when the index knows its implementation\. A larger contract that delegates to code the index does not know, such as a Diamond's facets, can still count as checked: on its own source, not on that code\./,
  );
  assert.match(
    html,
    /<strong>Checked, no match:<\/strong> the code it runs could be checked, and it matches none of the signatures as of the snapshot\. For a contract of 2 KB or more that delegates to code the index does not know, such as a Diamond's facets, only its own source was checked, not that code \(see What the snapshot covers\)\./,
  );
  assert.match(html, /<strong>Base is thin:<\/strong> the snapshot holds 1 contracts there, against 20 on the best-covered chain/);
  assert.match(html, /“not in the index” says very little on Base/);
  assert.ok(html.includes(`datetime="${new Date(meta.snapshotAt * 1000).toISOString()}"`));
  assert.ok(html.includes(`never meant to be more than ${STALE_AFTER_DAYS} days old`));
  assert.ok(html.includes(`The newest contract read in it is from <time id="newest-read" datetime="${new Date(READ_LAST * 1000).toISOString()}">`), 'the data’s age, not only the copy’s');
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  assert.ok(
    html.includes(
      `<strong>Ethereum:</strong> contracts read between ${day(READ_FIRST)} and ${day(READ_LAST)} (UTC); 2 factories scanned for the contracts they created up to block 21,000,100 at least (the latest scan reached block 21,000,200).`,
    ),
  );
  assert.ok(html.includes(`<strong>Base:</strong> contracts read on ${day(meta.chains[3].reads!.first)} (UTC); no factory scanned yet.`));
  assert.match(html, /The index is not taken at one block/);
});

test('the page names the commit and tag it runs, linked on GitHub, says what is and is not recorded, and points to private instances', () => {
  assert.ok(html.includes(`<a href="${REPO_URL}/tree/${TAG}" rel="noreferrer noopener"><strong>${TAG}</strong></a>`));
  assert.ok(html.includes(`<a href="${REPO_URL}/commit/${COMMIT}" rel="noreferrer noopener"><code>${COMMIT.slice(0, 12)}</code></a>`));
  // the address is never recorded; what the host does record is said, not denied
  assert.match(html, /<h2 id="privacy-title">The address you check is never recorded<\/h2>/);
  assert.match(html, /The address is sent only in the body of one request, and it is never recorded\./);
  assert.match(html, /never in a link, the address bar, the browser's history, its storage or a cookie/);
  assert.match(html, /The host, Vercel, sees what any web host sees for each request: the time, your IP address, your browser, the path <code>\/api\/check<\/code> and the answer's status\./);
  assert.match(html, /Its logs and firewall views keep these for up to a day \(Observability Plus is off for this project\), and Vercel also collects IP addresses for its own business purposes, such as DDoS mitigation\./);
  assert.match(html, /The address you check is never among them: it travels only in the request body, which Vercel's logs do not include\./);
  assert.match(html, /dropped at the first check after its minute is up \(or when the server instance stops\)/);
  assert.doesNotMatch(html, /[Nn]othing about (?:a|the) check is recorded|for one minute|keeps its usual request log/);
  assert.match(html, /stay on private instances that coordinators run/);
  assert.ok(html.includes(`<a href="${REPO_URL}" rel="noreferrer noopener">github.com/blastradius-eth/blast-radius</a>`));
  const untagged = renderPage({ ...meta, code: { commit: COMMIT, tag: null } });
  assert.match(untagged, /at commit <a href="https:\/\/github\.com\/blastradius-eth\/blast-radius\/commit\/0123456789abcdef/);
});

test('the page loads only its own files: no inline script, no other origin, every outbound link rel="noreferrer noopener"', () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 2);
  assert.match(scripts[0][1], /type="application\/json" id="meta"/, 'a data island, which no browser runs');
  assert.deepEqual([scripts[1][1].trim(), scripts[1][2]], ['src="/page.js" defer', '']);
  assert.doesNotMatch(html, /<(?:script|link|img|iframe|source|video|audio|embed|object)\b[^>]*\b(?:src|href)\s*=\s*["'](?:https?:)?\/\//i);
  assert.doesNotMatch(html, /\bstyle\s*=|\bon[a-z]+\s*=/i, 'no inline styles or handlers (the CSP would block them)');
  for (const a of html.matchAll(/<a\b[^>]*href="(https?:[^"]*)"[^>]*>/g)) assert.match(a[0], /rel="noreferrer noopener"/, a[1]);
  assert.doesNotMatch(html, /0x[0-9a-f]{40}/i, 'no address anywhere in the page');
  // the form: a POST to the API if it were ever submitted without the script, and the input has no name, so even then
  // the address would not be sent; no autocomplete history
  assert.match(html, /<form id="check-form" method="post" action="\/api\/check" novalidate>/);
  const input = html.match(/<input id="address"[^>]*>/)![0];
  assert.doesNotMatch(input, /\bname=/);
  assert.match(input, /autocomplete="off"/);
  // the island cannot be closed by a string in it, and the HTML escapes what it shows
  const evil = renderPage({ ...meta, signatures: [{ ...meta.signatures[0], title: '<b>x</b>', summary: '</script><script>alert(1)</script>' }, ...meta.signatures.slice(1)] });
  assert.doesNotMatch(evil, /<\/script><script>alert/);
  assert.ok(evil.includes('&lt;b&gt;x&lt;/b&gt;'));
  const island = evil.match(/<script type="application\/json" id="meta">([\s\S]*?)<\/script>/)![1];
  assert.equal(JSON.parse(island).signatures[0].summary, '</script><script>alert(1)</script>');
});

test('the styles: links are underlined, not told apart by colour alone, and form fields have borders of 3:1 or more, in both themes', () => {
  const css = fs.readFileSync(path.join(REPO, 'src', 'features', 'public-check', 'server', 'page.css'), 'utf8');
  const tokens = (block: string) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1], m[2]]));
  const root = css.indexOf(':root {');
  const light = tokens(css.slice(root, css.indexOf('}', root)));
  const darkRoot = css.indexOf(':root {', css.indexOf('@media (prefers-color-scheme: dark)'));
  const dark = { ...light, ...tokens(css.slice(darkRoot, css.indexOf('}', darkRoot))) };
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  assert.match(css, /^a \{[^}]*\btext-decoration: underline\b/m, 'links are underlined');
  assert.match(css, /^input, select \{[^}]*\bborder: 1px solid var\(--field-border\)/m);
  for (const [theme, t] of [['light', light], ['dark', dark]] as const) {
    for (const behind of ['panel', 'panel-2']) assert.ok(contrast(t['field-border'], t[behind]) >= 3, `${theme}: field border against --${behind}: ${contrast(t['field-border'], t[behind]).toFixed(2)}`);
    for (const behind of ['bg', 'panel']) assert.ok(contrast(t.link, t[behind]) >= 4.5, `${theme}: link text against --${behind}`);
  }
});

/* ------------------------------------------------- page.js in a fake DOM with traps */

type Node_ = { tag: string; id?: string; className: string; textContent: string; hidden: boolean; value: string; attrs: Map<string, string>; children: (Node_ | string)[]; listeners: Map<string, ((e: unknown) => unknown)[]> };
const text = (n: Node_ | string): string => (typeof n === 'string' ? n : n.textContent + n.children.map(text).join(''));

function page(opts: { snapshotAt?: number; newestRead?: number; fetch?: (url: string, init: RequestInit) => Promise<unknown> } = {}) {
  const touched: string[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const make = (tag: string, id?: string): Node_ & Record<string, unknown> => {
    const n = { tag, id, className: '', textContent: '', hidden: false, value: '', attrs: new Map<string, string>(), children: [] as (Node_ | string)[], listeners: new Map() } as Node_ & Record<string, unknown>;
    n.setAttribute = (k: string, v: unknown) => n.attrs.set(k, String(v));
    n.removeAttribute = (k: string) => n.attrs.delete(k);
    n.addEventListener = (type: string, fn: (e: unknown) => unknown) => n.listeners.set(type, [...(n.listeners.get(type) ?? []), fn]);
    n.append = (...xs: (Node_ | string)[]) => void n.children.push(...xs);
    n.replaceChildren = (...xs: (Node_ | string)[]) => {
      n.children = [...xs];
      n.textContent = '';
    };
    n.focus = () => {};
    for (const k of ['innerHTML', 'outerHTML', 'insertAdjacentHTML'])
      Object.defineProperty(n, k, {
        get: () => void touched.push(k),
        set: () => void touched.push(k),
      });
    return n;
  };
  const island = make('script', 'meta');
  // (newestRead: every chain's newest contract read, in place of the seed's, which are fixed in November 2026)
  const n = opts.newestRead;
  const chains = n === undefined ? meta.chains : meta.chains.map((c) => (c.reads ? { ...c, reads: { first: Math.min(c.reads.first, n), last: n } } : c));
  island.textContent = JSON.stringify({ ...meta, chains, snapshotAt: opts.snapshotAt ?? meta.snapshotAt, staleAfterDays: STALE_AFTER_DAYS });
  const stale = make('p', 'stale');
  stale.hidden = true;
  const els: Record<string, Node_> = { meta: island, age: make('span', 'age'), 'newest-age': make('span', 'newest-age'), stale, 'check-form': make('form', 'check-form'), address: make('input', 'address'), chain: make('select', 'chain'), 'check-button': make('button', 'check-button'), result: make('div', 'result') };
  const trap = (name: string) =>
    new Proxy(() => {}, {
      get: (_t, p) => (touched.push(`${name}.${String(p)}`), trap(`${name}.${String(p)}`)),
      set: (_t, p) => (touched.push(`${name}.${String(p)} =`), true),
      apply: () => void touched.push(`${name}()`),
    });
  const document = {
    getElementById: (id: string) => els[id] ?? null,
    createElement: (tag: string) => make(tag),
  };
  Object.defineProperty(document, 'cookie', { get: () => (touched.push('document.cookie'), ''), set: () => void touched.push('document.cookie =') });
  for (const k of ['location', 'URL', 'documentURI', 'referrer']) Object.defineProperty(document, k, { get: () => (touched.push(`document.${k}`), trap(`document.${k}`)) });
  const context: Record<string, unknown> = {
    document,
    fetch: (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return opts.fetch ? opts.fetch(url, init) : Promise.reject(new Error('no fetch in this test'));
    },
  };
  for (const k of ['location', 'history', 'localStorage', 'sessionStorage', 'indexedDB', 'caches', 'navigator', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'open', 'postMessage', 'Image', 'Worker', 'BroadcastChannel', 'cookieStore'])
    Object.defineProperty(context, k, { get: () => (touched.push(k), trap(k)) });
  context.window = context;
  context.self = context;
  vm.createContext(context);
  vm.runInContext(SCRIPT, context, { filename: 'page.js' });
  const submit = async (address: string, chain = '') => {
    (els.address as Node_).value = address;
    (els.chain as Node_).value = chain;
    let prevented = false;
    for (const fn of els['check-form'].listeners.get('submit') ?? []) await fn({ preventDefault: () => (prevented = true) });
    return prevented;
  };
  return { els, touched, calls, submit, result: () => text(els.result) };
}
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });

test('page.js sends the address in the body of one POST to /api/check, and nowhere else', async () => {
  const p = page({ fetch: (_u, init) => ok(checkAddress(index, Buffer.from(JSON.parse(String(init.body)).address.slice(2), 'hex'))) });
  assert.equal(await p.submit(ADDR.vyper), true, 'the native submission is prevented');
  assert.equal(p.calls.length, 1);
  const { url, init } = p.calls[0];
  assert.equal(url, '/api/check');
  assert.equal(init.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(init.headers)), { 'content-type': 'application/json' }, 'the page script runs in its own realm');
  assert.deepEqual(JSON.parse(String(init.body)), { address: ADDR.vyper });
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.equal(init.cache, 'no-store');
  assert.match(p.result(), /^Matches a published bug signature on Ethereum\./);
  assert.match(p.result(), /Vyper reentrancy lock bug: its own verified source has the pattern \(match: direct\)\. 5 deployments match this signature in the snapshot, 4 of them on Ethereum\./);
  assert.match(p.result(), /Arbitrum One: not in the index\. That says nothing about the contract either way\./);
  assert.match(p.result(), /Base: not in the index\. Coverage on Base is thin, so that says very little\./);
  // one chain: the chain goes in the body too
  await p.submit(ADDR.arbPlain, '42161');
  assert.deepEqual(JSON.parse(String(p.calls[1].init.body)), { address: ADDR.arbPlain, chain: 42161 });
  assert.match(p.result(), /^No match: checked on Arbitrum One\./);
  // the address never went anywhere else: no location, history, storage, cookie, beacon or other request API
  assert.deepEqual(p.touched, []);
});

test('page.js: each kind of answer in words, refusals and failures shown, a bad address never sent', async () => {
  const answers = new Map([
    [ADDR.unverified, checkAddress(index, Buffer.from(ADDR.unverified.slice(2), 'hex'), 1)],
    [ADDR.proxyToUnverified, checkAddress(index, Buffer.from(ADDR.proxyToUnverified.slice(2), 'hex'), 1)],
    [ADDR.absent, checkAddress(index, Buffer.from(ADDR.absent.slice(2), 'hex'))],
  ]);
  const p = page({ fetch: (_u, init) => ok(answers.get(JSON.parse(String(init.body)).address)) });
  await p.submit(ADDR.unverified, '1');
  assert.match(p.result(), /^In the index, but it could not be checked\.Ethereum: in the index, but it could not be checked: its code was read, but no verified source covers it/);
  await p.submit(ADDR.proxyToUnverified, '1');
  assert.match(p.result(), /it is a proxy or clone whose implementation the index has no verified source for, or could not identify/);
  await p.submit(ADDR.absent);
  assert.match(p.result(), /^Not in the index on any of the 4 chains\./);
  const before = p.calls.length;
  await p.submit('0x1234');
  assert.equal(p.calls.length, before, 'a bad address is not sent');
  assert.match(p.result(), /0x followed by exactly 40 hexadecimal digits/);
  const refused = page({ fetch: () => Promise.resolve({ ok: false, status: 429, json: async () => ({ error: 'Too many checks from your network. Try again in 12 s.' }) }) });
  await refused.submit(ADDR.vyper);
  assert.equal(refused.result(), 'Too many checks from your network. Try again in 12 s.');
  const offline = page({ fetch: () => Promise.reject(new TypeError('Failed to fetch')) });
  await offline.submit(ADDR.vyper);
  assert.equal(offline.result(), 'The check could not reach the server. Try again.');
  for (const x of [p, refused, offline]) assert.deepEqual(x.touched, []);
});

test('page.js shows the snapshot’s age and its data’s, and a warning when either is past 7 days', () => {
  const now = Date.now() / 1000;
  const fresh = page({ snapshotAt: Math.floor(now - 3 * 3600), newestRead: Math.floor(now - 5 * 3600) });
  assert.equal(fresh.els.age.textContent, ' (3 hours ago)');
  assert.equal(fresh.els['newest-age'].textContent, ' (5 hours ago)');
  assert.equal(fresh.els.stale.hidden, true);
  const old = page({ snapshotAt: Math.floor(now - 8.5 * 86400), newestRead: Math.floor(now - 9.5 * 86400) });
  assert.equal(old.els.age.textContent, ' (8 days ago)');
  assert.equal(old.els.stale.hidden, false);
  assert.match(old.els.stale.textContent, /^This snapshot is 8 days old, older than the 7 days it is meant to be at most\. The newest contract read in it is 9 days old/);
  // a new snapshot of old data (a daily refresh over a stalled ingest): the data's age warns
  const stalled = page({ snapshotAt: Math.floor(now - 3 * 3600), newestRead: Math.floor(now - 8.5 * 86400) });
  assert.equal(stalled.els.age.textContent, ' (3 hours ago)');
  assert.equal(stalled.els['newest-age'].textContent, ' (8 days ago)');
  assert.equal(stalled.els.stale.hidden, false);
  assert.equal(
    stalled.els.stale.textContent,
    'The newest contract read in it is 8 days old, older than the 7 days the snapshot is meant to be at most: the index may have stopped updating. Its answers may be out of date.',
  );
  assert.deepEqual([...fresh.touched, ...old.touched, ...stalled.touched], []);
});

test('page.js, read as text: one fetch, a POST to /api/check; no navigation, history, storage, cookie, other request API or HTML injection', () => {
  const code = SCRIPT.replace(/\/\/.*$/gm, '');
  assert.equal([...code.matchAll(/\bfetch\s*\(/g)].length, 1);
  assert.match(code, /fetch\('\/api\/check', \{\s*method: 'POST'/);
  for (const re of [
    /\blocation\b/,
    /\bhistory\b/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bindexedDB\b/,
    /\bcookie/i,
    /\bsendBeacon\b/,
    /\bXMLHttpRequest\b/,
    /\bWebSocket\b/,
    /\bEventSource\b/,
    /\bpostMessage\b/,
    /\bwindow\.open\b/,
    /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b/,
    /\beval\s*\(|\bFunction\s*\(/,
    /https?:\/\//,
  ])
    assert.doesNotMatch(code, re);
});
