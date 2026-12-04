// About view (#/about): how it works, what the index covers per chain, data sources, limits, loaded features.

import { api, chainBadge, chainName, chains, html, num, plural, registerView, setHTML, store, views } from '../lib.js';

registerView({ id: 'about', title: 'How it works', nav: 'How it works', order: 90, group: 'help', icon: 'help', render });

async function render(el) {
  let s = store.get('stats') ?? null;
  try {
    s = await api('/api/stats');
  } catch {
    /* render without numbers */
  }
  if (!el.isConnected) return;
  const order = (id) => {
    const i = chains().findIndex((c) => c.id === id);
    return i < 0 ? 99 : i;
  };
  const per = s
    ? Object.entries(s.byChain ?? {})
        .map(([id, c]) => ({ id: Number(id), ...c }))
        .sort((a, b) => b.indexed - a.indexed || order(a.id) - order(b.id))
    : [];
  // The server's live Blockscout route per chain (newer servers), else the registry's word on the public instance.
  const blocked = chains().filter((c) => (c.blockscout ? !c.blockscout.available : c.discovery !== 'ok'));
  // PRO on a chain the free plan lacks, not answered yet since the server started: tried, but not "reached".
  const unconfirmed = chains().filter((c) => c.blockscout?.available && c.blockscout.confirmed === false);
  const viaPro = chains().filter((c) => c.blockscout?.available && c.blockscout.via === 'pro' && c.blockscout.confirmed !== false);
  const paid = blocked.filter((c) => c.blockscout?.kind === 'plan');
  // Sourcify's keyless listing (newer servers send `sourcify`): every chain it serves, every language.
  const sourcify = chains().filter((c) => c.sourcify?.supported && c.sourcify.enabled);
  const viaSourcify = blocked.filter((c) => c.sourcify?.supported && c.sourcify.enabled);
  const byHand = blocked.filter((c) => !(c.sourcify?.supported && c.sourcify.enabled));
  const names = (list) => (list.length > 1 ? `${list.slice(0, -1).map((c) => c.name).join(', ')} and ${list[list.length - 1].name}` : (list[0]?.name ?? ''));
  const modules = store.get('modules') ?? [];
  const features = store.get('features')?.features ?? [];
  setHTML(
    el,
    html`<h1 class="page-title">How it works</h1>
      <p class="lede">
        When a bug turns up in shared code (a compiler, a library, a copied contract), the hard question is who else runs it, and how much money sits behind each
        copy. Blast Radius builds that map before any bug appears, on Ethereum and its L2s, so the answer takes seconds instead of a frantic day.
      </p>
      <div class="steps">
        <div class="card step">
          <span class="n">1</span>
          <h3>Collect</h3>
          <p>Enumerate verified contracts on each chain, pull each one’s source and compiler settings, and follow factories to every clone they deployed.</p>
        </div>
        <div class="card step">
          <span class="n">2</span>
          <h3>Fingerprint</h3>
          <p>
            Record each contract’s ingredients: compiler version, inheritance tree, library files and versions, notable code features, bytecode hash, and which
            implementation every proxy or clone runs.
          </p>
        </div>
        <div class="card step">
          <span class="n">3</span>
          <h3>Ask</h3>
          <p>
            Describe the bug, get every deployment running that code on the chains you pick, valued at any block, ranked by value at risk, with a hash-committed list
            to share privately with responders.
          </p>
        </div>
      </div>
      <div class="prose">
        <h2>What the index covers right now</h2>
        ${per.length
          ? html`<ul class="covlist">
              ${per.map(
                (c) => html`<li>
                  ${chainBadge(c.id)} <b>${chainName(c.id)}</b>:
                  ${c.indexed
                    ? html`${num(c.indexed)} contracts indexed, ${num(c.verified)} with verified source${Object.keys(c.byLanguage ?? {}).length
                        ? ` (${Object.entries(c.byLanguage)
                            .map(([k, v]) => `${num(v)} ${k}`)
                            .join(', ')})`
                        : ''}${c.queued ? `, ${num(c.queued)} waiting to be fetched` : ''}.`
                    : html`<span class="faint">nothing indexed yet.</span>`}
                </li>`,
              )}
            </ul>
            ${s?.proxies !== undefined
              ? html`<p>
                  On Ethereum, ${num(s.proxies)} proxies or clones are linked to their implementation, and ${plural(s.factoriesScanned, 'factory', 'factories')}
                  ${Number(s.factoriesScanned) === 1 ? 'has' : 'have'} been expanded.
                </p>`
              : ''}
            <p><a href="#/index">Open the Index page</a> for discovery progress and background jobs.</p>`
          : html`<p class="faint">Stats unavailable.</p>`}
        <h2>Data sources</h2>
        <ul>
          <li>
            <b>Blockscout</b> lists verified contracts by language: a discovery source, because Etherscan’s API cannot enumerate.${viaPro.length
              ? html` On ${names(viaPro)} it is reached through the Blockscout PRO API, with this server’s API key.`
              : ''}${unconfirmed.length
              ? html` On ${names(unconfirmed)} the PRO API is tried, but Blockscout’s free plan no longer includes ${unconfirmed.length === 1 ? 'it' : 'them'} since 1 October 2026: only a key on a paid plan reaches ${unconfirmed.length === 1 ? 'it' : 'them'}.`
              : ''}${blocked.length
              ? html` It cannot reach ${names(blocked)} right now${paid.length
                    ? html` (Blockscout’s free plan no longer includes ${names(paid)} since 1 October 2026: ${paid.length === 1 ? 'it needs' : 'they need'} a paid plan)`
                    : ` (${blocked.length === 1 ? 'its public instance challenges' : 'their public instances challenge'} API clients)`}${viaSourcify.length
                    ? html`; Sourcify lists ${names(viaSourcify)} instead`
                    : ''}${byHand.length ? html`; on ${names(byHand)} addresses are queued by hand or from factories` : ''}.`
              : ''}
          </li>
          ${sourcify.length
            ? html`<li>
                <b>Sourcify</b> lists verified contracts on ${names(sourcify)} without a key, every language in one listing (the fetcher learns each
                one’s language from its source), and serves the source of contracts Etherscan has none for. Its API serves single contracts: discovery reads a
                few pages a run under a daily budget.
              </li>`
            : ''}
          <li><b>Etherscan V2</b> provides canonical source code, compiler settings and proxy hints on every chain, plus internal transactions for factory children.</li>
          <li><b>RPC</b> (Infura archive nodes, one pool per chain) provides runtime bytecode, proxy storage slots and balances at any historical block.</li>
          <li><b>DefiLlama</b> provides current and historical token prices.</li>
        </ul>
        <h2>Limits worth knowing</h2>
        <ul>
          <li>Matches are only as complete as the index. Unverified contracts are found only through byte-identical code or proxy links to a verified implementation.</li>
          <li>
            Value at risk is the larger of two figures, never their sum: what a contract holds (the native coin and the major tokens on each chain, never its own
            token) and, for a contract that is itself a priced token, what it issued (total supply × price). A wrapper such as WETH holds the ETH its supply
            claims, so adding them would count the same money twice. Positions in exotic tokens show as $0 unless a feature adds a valuation adapter.
          </li>
          <li>
            A list's total adds up its rows. Layers of one position (a pool, its LP token, a gauge staking that token) each put their own funds at risk, so the
            total can count some money more than once; the ranking per contract is what to call teams by.
          </li>
          <li>A block number belongs to one chain: a search across several chains is valued at each chain’s latest block.</li>
          <li>A match means the contract runs the shared code, not that it is exploitable. Responders still triage.</li>
          <li>The list is a target list too. Run queries about unpublished bugs on a private instance, and share results only with verified contacts.</li>
        </ul>
        <h2>Loaded features</h2>
        ${features.length || modules.length
          ? featureTable(features, modules)
          : html`<p class="faint">Only the core is running: no feature is loaded on the server, and no browser module is installed.</p>`}
        <p class="faint">Pages: ${views().map((v, i) => html`${i ? '\u00a0· ' : ''}<a href="#/${v.id}">${v.title}</a>`)}</p>
      </div>`,
  );
}

/** One row per feature: its server part and its browser module, each loaded (with the module's load time) or why not. */
function featureTable(features, modules) {
  const server = new Map(features.map((f) => [f.name, f]));
  const browser = new Map(modules.map((m) => [m.name, m]));
  const names = [...new Set([...server.keys(), ...browser.keys()])].sort();
  const none = html`<span class="faint">—</span>`;
  const failed = (e) => html`<span class="err-text">failed: ${e ?? 'unknown error'}</span>`;
  return html`<div class="tablewrap">
    <table class="simple featuretable">
      <thead><tr><th scope="col">Feature</th><th scope="col">Server</th><th scope="col">Browser module</th></tr></thead>
      <tbody>
        ${names.map((n) => {
          const f = server.get(n);
          const m = browser.get(n);
          return html`<tr>
            <th scope="row">${n}</th>
            <td>${f ? (f.ok ? html`<span class="badge ok">loaded</span>` : failed(f.error)) : none}</td>
            <td>${m ? (m.ok ? html`<span class="badge ok">loaded</span><span class="faint small">${num(m.ms)}\u00a0ms</span>` : failed(m.error)) : none}</td>
          </tr>`;
        })}
      </tbody>
    </table>
  </div>`;
}
