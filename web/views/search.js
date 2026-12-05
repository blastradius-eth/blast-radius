// Search view (#/search): the bug-signature form, presets, and the ranked, hash-committed results.
// Share links: #/search?q=<base64url(JSON query)>[&preset=<id>] restore the form and run the query.
// Feature modules extend it through registerSearchField, registerResultColumn, registerRowBadge and
// registerResultAction (web/lib.js); the core columns, badge and actions below use the same registries.

import {
  $,
  $$,
  CORE_QUERY_KEYS,
  Raw,
  api,
  applyWidths,
  chainBadge,
  chainKey,
  chainName,
  chains,
  codeFeatures,
  contactHtml,
  contractHref,
  copyAndToast,
  csvCell,
  decodeQuery,
  downloadText,
  emit,
  encodeQuery,
  featureLabel,
  guard,
  html,
  isAddr,
  keepShort,
  matchBadge,
  num,
  openContract,
  plural,
  raw,
  registerResultAction,
  registerResultColumn,
  registerRowBadge,
  registerView,
  replaceRoute,
  resultActions,
  resultColumns,
  rowBadges,
  safeUrl,
  searchFields,
  searchHref,
  setHTML,
  short,
  store,
  toast,
  usd,
  views,
  MATCH_LABELS,
} from '../lib.js';

const PAGE_SIZE = 100;
const DEFAULT_LIMIT = 500;
const LIMITS = [100, 500, 1000, 2000, 5000];
/**
 * The server's limits on condition fields (src/server/routes-core.ts QUERY_LIMITS): past them POST /api/query answers
 * 400, so the form says so first. A share link is loaded as it is and checked here, never cut short silently.
 */
const FORM_LIMITS = { compiler: 200, features: { items: 20, length: 100 }, inherits: { items: 20, length: 300 }, libraries: { items: 10, file: 200, version: 100 } };
/** Keys that are never query fields (they would set an object's prototype instead of a field). */
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MATCH_ORDER = ['direct', 'same-source', 'same-code', 'clone', 'proxy'];
const CORE_KEYS = new Set(CORE_QUERY_KEYS);
/** What a row of the index that cannot be a same-code example is waiting for (GET /api/query 404 `states`). */
const UNFETCHED_TEXT = { queued: 'queued, not fetched yet', fetching: 'being fetched', error: 'last fetch failed', nocode: 'no code there' };
/** Fields that describe the bug itself (a preset's label survives edits to anything else). */
const SIGNATURE_KEYS = ['language', 'compiler', 'features', 'inherits', 'libraries', 'sourceRegex', 'nameRegex', 'sameCodeAs'];
const FALLBACK_CHAINS = [{ id: 1, key: 'ethereum', name: 'Ethereum', short: 'ETH', indexed: 0 }];

const freshUi = () => ({ sort: { key: 'rank', dir: 'asc' }, filter: { chain: '', match: '', minUsd: 0, minText: '' }, page: 1, selected: new Set(), visible: [] });

/** Module state: survives leaving and re-entering the view. */
const S = {
  mode: 'signature',
  features: [],
  libs: [],
  label: null,
  labelSig: null,
  presetId: null,
  presets: null,
  draft: null,
  result: null,
  query: null,
  encoded: null,
  running: null,
  ui: freshUi(),
};
/** The mounted view: { el, form, ro } (ro: the observer that fits the result actions; null when another view is shown). */
let V = null;

const rowKey = (r) => `${r.chainId}:${r.address}`;
const chainList = () => (chains().length ? chains() : FALLBACK_CHAINS);

/* ------------------------------------------------------------------ core columns, badge and actions */

registerResultColumn({ id: 'rank', title: '#', order: 0, className: 'rank', render: (r) => String(r.rank), sort: (a, b) => a.rank - b.rank });
registerResultColumn({
  id: 'chain',
  title: 'Chain',
  order: 10,
  className: 'chaincol',
  render: (r) => chainBadge(r.chainId),
  sort: (a, b) => chainName(a.chainId).localeCompare(chainName(b.chainId)) || a.rank - b.rank,
});
registerResultColumn({
  id: 'contract',
  title: 'Contract',
  order: 20,
  className: 'contract',
  // The name is a link to the contract (#/contract/<chain>/<address>): screen readers hear the row is actionable and
  // list the contracts among the page's links. The row itself still opens it (click, Enter) for the j/k cursor.
  render: (r) => html`<span class="name"><a class="rowlink" href="${contractHref(r.chainId, r.address)}">${r.name || 'Unverified contract'}</a>${rowBadges().map((b) =>
      badgeWithSeparator(guard(`row badge ${b.id}`, () => b.render(r), '')),
    )}</span>
    <span class="addr">${r.address}</span>${r.role === 'implementation' ? html`<span class="badge">implementation</span>` : ''}`,
  sort: (a, b) => (a.name || '￿').localeCompare(b.name || '￿') || a.address.localeCompare(b.address),
});
registerResultColumn({
  id: 'value',
  title: 'Value at risk',
  order: 30,
  className: 'val',
  defaultDir: 'desc',
  render: (r) =>
    html`${usd(r.totalUsd)}${r.valueIncomplete
        ? html` <span class="badge warn incomplete" title="${VALUE_GAP_TEXT[r.valueIncomplete] ?? VALUE_GAP_TEXT.read}">value incomplete</span>`
        : ''}<span class="assets"
        >${[...(r.topAssets ?? []).map((a) => `${a.symbol}\u00a0${usd(a.usd)}${a.source ? ` (${a.source})` : ''}`), ...(r.tokenUsd > 0 ? [`issued\u00a0${usd(r.tokenUsd)}`] : [])].join('\u00a0· ')}</span
      >`,
  sort: (a, b) => a.totalUsd - b.totalUsd || b.rank - a.rank,
});
registerResultColumn({
  id: 'match',
  title: 'Why it matches',
  order: 40,
  className: 'match',
  render: (r) => html`${matchBadge(r.match)}${r.language ? html`<span class="faint">${r.language}\u00a0${r.compilerVersion ?? ''}</span>` : ''}
    <div class="ev">${(r.evidence ?? []).slice(0, 3).map((t, i) => html`${i ? '\u00a0· ' : ''}${keepShort(t)}`)}</div>`,
  sort: (a, b) => (MATCH_ORDER.indexOf(a.match) + 1 || 99) - (MATCH_ORDER.indexOf(b.match) + 1 || 99) || a.rank - b.rank,
});
registerResultColumn({
  id: 'contact',
  title: 'Security contact',
  order: 50,
  className: 'contact',
  render: (r) => (r.securityContact ? contactHtml(r.securityContact) : html`<span class="faint">none in source</span>`),
});

/** Why a row's value is incomplete (ResultRow.valueIncomplete), for the "value incomplete" marker's tooltip. */
const VALUE_GAP_TEXT = {
  read: 'A balance or supply read got no answer this time (the RPC dropped or rate-limited it): this value lacks it and may be higher. Run the search again to value it again.',
  price: "A price source did not answer for this contract's own token this time: its supply is left out, so this value may be higher. Run the search again to value it again.",
  cap: "The backing of this contract's own token could not be checked this time: its supply counts only up to what the contract holds. Run the search again to value it again.",
};

/**
 * A row badge after the contract name, with a comma that only screen readers get: "Vyper_contract, exploited, no
 * contact" instead of one glued word (the badges are inline text right after the name; CSS only spaces them out).
 */
function badgeWithSeparator(frag) {
  const empty = frag === undefined || frag === null || frag === '' || (frag instanceof Raw && !frag.s.trim());
  return empty ? '' : html`<span class="sr-only">, </span>${frag}`;
}

registerRowBadge({
  id: 'core:victim',
  order: 0,
  render: (r) => {
    const v = store.get('victims')?.get(rowKey(r));
    return v ? html`<span class="badge victim" title="${v.label} · exploited ${v.exploitedAt}">exploited</span>` : '';
  },
});

registerResultAction({
  id: 'core:copy-addresses',
  order: 10,
  label: (_r, sel) => (sel.length ? `Copy ${plural(sel.length, 'address', 'addresses')}` : 'Copy addresses'),
  title: 'Copy the selected addresses, one per line',
  enabled: (_r, sel) => sel.length > 0,
  run: (_r, sel) => copyAndToast(sel.map((x) => x.address).join('\n'), `Copied ${plural(sel.length, 'address', 'addresses')}`),
});
registerResultAction({
  id: 'core:csv-selected',
  order: 20,
  label: 'Download selected (CSV)',
  title: 'The selected rows as CSV, with the list hash they came from',
  enabled: (_r, sel) => sel.length > 0,
  run: (r, sel) => downloadText(`blast-radius-${r.commitment?.id ?? 'rows'}-selected.csv`, rowsCsv(r, sel), 'text/csv;charset=utf-8'),
});
/** Actions on the selected rows: they show, with the count, once a row is selected (as a mail client's bulk actions do). */
const BULK_ACTIONS = new Set(['core:copy-addresses', 'core:csv-selected']);

const MAX_EXTRA_COLUMNS = 60;

/** Enricher extras as trailing columns, as the server's export makes them: extra_<id>, or extra_<id>_<key> per key. */
function extrasColumns(rows) {
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const ids = [...new Set(rows.flatMap((x) => Object.keys(x.extras ?? {})))].sort();
  const cols = [];
  for (const id of ids) {
    const vals = rows.map((x) => x.extras?.[id]).filter((v) => v !== undefined && v !== null);
    if (vals.length && vals.every(isObj)) {
      const keys = [...new Set(vals.flatMap((v) => Object.keys(v)))].sort();
      for (const k of keys) cols.push({ head: `extra_${id}_${k}`, cell: (x) => (isObj(x.extras?.[id]) ? x.extras[id][k] : undefined) });
    } else cols.push({ head: `extra_${id}`, cell: (x) => x.extras?.[id] });
  }
  return cols.slice(0, MAX_EXTRA_COLUMNS);
}

/**
 * The selected rows as CSV in the format of the server's export (GET /api/commitments/<id>.csv, docs/ARCHITECTURE.md
 * section 9): the same columns in the same positions (chain last, then the extras columns of the whole list) and the
 * same trailer line, so one parser reads both. A comment line before the trailer says how many rows were selected.
 */
export function rowsCsv(r, rows) {
  const extra = extrasColumns(r.results ?? rows);
  const head = ['rank', 'address', 'name', 'match', 'role', 'language', 'compiler', 'value_usd', 'held_usd', 'token_usd', 'implementation', 'factory', 'security_contact', 'evidence', 'chain'];
  const lines = [[...head, ...extra.map((c) => c.head)].map(csvCell).join(',')];
  const money = (v) => (Number(v) || 0).toFixed(2);
  for (const x of rows)
    lines.push(
      [
        x.rank,
        x.address,
        x.name,
        x.match,
        x.role,
        x.language,
        x.compilerVersion,
        money(x.totalUsd),
        money(x.heldUsd),
        money(x.tokenUsd),
        x.implementation,
        x.factory,
        x.securityContact,
        (x.evidence ?? []).join(' | '),
        x.chainId ?? 1,
        ...extra.map((c) => c.cell(x)),
      ]
        .map(csvCell)
        .join(','),
    );
  const chainIds = r.chains ?? [1];
  const blocks = r.blocks ?? { [String(chainIds[0])]: r.block };
  const partial = r.partial === undefined ? 'unknown' : r.partial ? 'yes' : 'no';
  lines.push(`# selected ${rows.length} of ${(r.results ?? []).length} rows`);
  lines.push(
    `# list_hash ${r.commitment?.listHash ?? ''} block ${r.block ?? ''} generated_at ${new Date((r.generatedAt ?? 0) * 1000).toISOString()} chains ${chainIds.join(' ')} blocks ${chainIds
      .map((c) => `${c}:${blocks[String(c)] ?? ''}`)
      .join(' ')} partial ${partial} version ${r.commitment?.version ?? 1}`,
  );
  return lines.join('\n');
}

/* ------------------------------------------------------------------ view */

registerView({ id: 'search', title: 'Search', nav: 'Search', order: 10, group: 'search', icon: 'search', render });

function render(el, params) {
  V = { el, form: null, ro: null };
  const mine = V;
  const closeMenus = (e) => {
    for (const m of $$('[data-moremenu][open]', el)) if (!m.contains(e.target)) m.open = false;
  };
  // Escape closes an open "More" menu wherever focus is (on the page body after a Safari click too); the results' own
  // handler runs first and returns focus to "More" when it was in the menu.
  const escMenus = (e) => {
    if (e.key === 'Escape') for (const m of $$('[data-moremenu][open]', el)) m.open = false;
  };
  document.addEventListener('click', closeMenus);
  document.addEventListener('keydown', escMenus);
  setHTML(el, layout());
  V.form = $('#qform', el);

  const qParam = params.query.get('q');
  const presetParam = params.query.get('preset');
  // searchHref(q, { run: false }): fill the form only ("Open in search" to refine a stored or saved search).
  const loadOnly = params.query.get('run') === '0';
  let initial = S.draft ?? { chains: [1] };
  let linked = null;
  if (qParam) {
    try {
      linked = decodeQuery(qParam);
      initial = linked;
    } catch {
      linked = null;
    }
  }
  renderChainPicker();
  renderSearchFields(initial);
  renderExtraBox(initial);
  wireForm();
  loadIntoForm(initial);
  renderPresets();

  if (qParam && !linked) showFormError('This link does not hold a readable query. Check that it was copied completely.');
  else if (linked) {
    const { q } = readForm();
    const encoded = encodeQuery(q);
    if (S.result && S.encoded === encoded) {
      renderResults();
    } else if (S.running && S.running.encoded === encoded) {
      setRunning(true);
    } else if (loadOnly) {
      // Loaded to be refined: nothing runs until the run button is pressed (a stored search can take minutes to value).
      $('#qnote', V.form).textContent = 'Loaded into the form: change what you need, then run it.';
      $('#run', V.form)?.focus({ preventScroll: true });
    } else {
      S.presetId = presetParam && /^[\w-]{1,64}$/.test(presetParam) ? presetParam : null;
      if (S.presetId) loadVictims(S.presetId);
      else store.set('victims', new Map());
      submit({ fromLink: true });
    }
  } else if (S.result) {
    renderResults();
    replaceRoute(shareHash());
  }
  if (S.running && !linked) setRunning(true);

  return () => {
    document.removeEventListener('keydown', escMenus);
    document.removeEventListener('click', closeMenus);
    mine.ro?.disconnect();
    if (V !== mine) return;
    S.draft = readForm().q;
    V = null;
  };
}

function layout() {
  return html`
    <section class="hero">
      <h1>Who else runs this vulnerable code?</h1>
      <p>
        Describe a bug in shared code: a compiler version, a library file, a code pattern, or one affected contract. Blast Radius lists every deployment on Ethereum
        and its L2s that runs it, ranked by the value at risk.
      </p>
    </section>
    <div class="grid">
      <form id="qform" class="card" autocomplete="off" novalidate>
        <div class="tabs" role="tablist" aria-label="How to describe the bug">
          <button type="button" class="tab" role="tab" id="tab-signature" data-mode="signature" aria-controls="pane-signature">Bug signature</button>
          <button type="button" class="tab" role="tab" id="tab-example" data-mode="example" aria-controls="pane-example">Same code as a contract</button>
        </div>
        <fieldset class="chainpick">
          <legend>Chains</legend>
          <div class="chainopts" id="chainopts"></div>
        </fieldset>
        <div data-pane="signature" id="pane-signature" role="tabpanel" aria-labelledby="tab-signature">
          <div class="row2">
            <label class="field"
              ><span class="lbl">Language</span
              ><select name="language">
                <option value="">Any</option>
                <option value="solidity">Solidity</option>
                <option value="vyper">Vyper</option>
              </select></label
            >
            <label class="field"
              ><span class="lbl">Compiler versions <small>e.g. 0.2.15 || 0.3.0 or &gt;=0.8.0 &lt;0.8.20</small></span
              ><input name="compiler" placeholder="0.2.15 || 0.2.16 || 0.3.0" spellcheck="false" maxlength="${FORM_LIMITS.compiler}" data-suggest="compiler" data-suggest-kind="compiler"
            /></label>
          </div>
          <div class="field">
            <span class="lbl" id="features-lbl">Code features <small>press Enter to add each&nbsp;· all must be present&nbsp;· at&nbsp;most&nbsp;${FORM_LIMITS.features.items}</small></span>
            <div class="chips" id="feature-chips"></div>
            <input
              id="feature-input"
              list="feature-list"
              data-suggest="features"
              aria-labelledby="features-lbl"
              placeholder="vy:nonreentrant-shared-key"
              spellcheck="false"
              maxlength="${FORM_LIMITS.features.length}"
            />
            <datalist id="feature-list">${codeFeatures().map((f) => html`<option value="${f.id}">${f.label}</option>`)}</datalist>
          </div>
          <label class="field"
            ><span class="lbl">Inherits <small>one per line&nbsp;· use | for alternatives&nbsp;· at&nbsp;most&nbsp;${FORM_LIMITS.inherits.items}&nbsp;lines</small></span
            ><textarea name="inherits" data-suggest="inherits" data-suggest-kind="inherits" rows="2" placeholder="ERC2771Context|ERC2771ContextUpgradeable&#10;Multicall|MulticallUpgradeable" spellcheck="false"></textarea
          ></label>
          <div class="field">
            <span class="lbl">Library file and version <small>e.g. utils/Multicall.sol with &lt;4.9.4&nbsp;· at&nbsp;most&nbsp;${FORM_LIMITS.libraries.items}</small></span>
            <div id="libs"></div>
            <button type="button" class="link" id="add-lib">+ Add a library condition</button>
          </div>
          <div class="xfields" data-xfields="signature"></div>
          <details class="adv" id="adv-regex">
            <summary>Advanced: regular expressions</summary>
            <label class="field"><span class="lbl">Source matches <small>at most 300 characters</small></span><input name="sourceRegex" placeholder="e.g. raw_call\\(.*value=" spellcheck="false" /></label>
            <label class="field"><span class="lbl">Contract name matches <small>at most 200 characters</small></span><input name="nameRegex" placeholder="e.g. ^Curve" spellcheck="false" data-suggest="names" data-suggest-kind="regex-name" /></label>
          </details>
        </div>
        <div data-pane="example" id="pane-example" role="tabpanel" aria-labelledby="tab-example" hidden>
          <div class="row2 wide">
            <label class="field"><span class="lbl">Contract address</span><input name="sameCodeAs" placeholder="0x…" spellcheck="false" /></label>
            <label class="field"
              ><span class="lbl">It lives on</span
              ><select name="sameCodeChain" id="samecodechain"></select
            ></label>
          </div>
          <p class="hint">
            Finds every deployment running the same code as this contract, on every chain you pick: identical verified source, byte-identical bytecode, and every
            clone or proxy of its implementation. With "Any picked chain" it is looked up where it has code. Addresses that aren't indexed yet are fetched
            first, on the chain it lives on (with several chains picked, you are asked which one).
          </p>
          <div class="xfields" data-xfields="example"></div>
        </div>
        <div class="xfields" data-xfields="both"></div>
        <details class="adv" id="options">
          <summary>Options</summary>
          <div class="optrow">
            <label class="check"><input type="checkbox" name="includeProxies" checked /> Include clones and proxies of matches</label>
            <label class="inline"
              >Rows to return
              <select name="limit">
                ${LIMITS.map((n) => html`<option value="${n}">${num(n)}</option>`)}
              </select></label
            >
          </div>
          <label class="field" id="extra-field" hidden
            ><span class="lbl">Extra conditions <small>JSON, for conditions added by features</small></span
            ><textarea name="extra" rows="2" spellcheck="false" placeholder='{"ownerIs": "0x…"}'></textarea>
            <span class="hint" id="extra-hint"></span
          ></label>
        </details>
        <fieldset class="valueat">
          <legend>Measure value at risk</legend>
          <label><input type="radio" name="when" value="latest" checked /> Now</label>
          <label
            ><input type="radio" name="when" value="block" /> At block
            <input name="block" inputmode="numeric" placeholder="17802130" aria-label="Block number" spellcheck="false"
          /></label>
          <label class="check"><input type="checkbox" name="novalue" /> Skip valuation (faster)</label>
          <span class="hint" id="block-hint"></span>
        </fieldset>
        <div class="actions">
          <button class="primary" type="submit" id="run">Find affected deployments</button>
          <span id="qstatus" class="muted"
            ><span id="qnote" role="status"></span
            ><span id="qticker" aria-hidden="true"></span
          ></span>
        </div>
        <div id="qerror"></div>
      </form>
      <aside class="card presets">
        <h2>Replay a real incident</h2>
        <p>Load the bug signature of a documented shared-code incident.</p>
        <div id="presets"><p class="muted"><span class="spinner"></span>Loading…</p></div>
      </aside>
    </div>
    <p id="search-announce" class="sr-only" role="status"></p>
    <section id="results"></section>
  `;
}

/* ------------------------------------------------------------------ form */

const chainBoxes = () => $$('input[name="chain"]', V.form);
const selectedChains = () =>
  chainBoxes()
    .filter((b) => b.checked)
    .map((b) => Number(b.value));

function renderChainPicker() {
  setHTML(
    $('#chainopts', V.el),
    html`${chainList().map(
        (c) => html`<label class="chainopt chain-${chainKey(c.id)}" title="${`${c.name}: ${num(c.indexed)} contracts indexed`}"
          ><input type="checkbox" name="chain" value="${c.id}" /><span class="cdot" aria-hidden="true"></span>${c.name}<small>${c.indexed ? num(c.indexed) : 'empty'}</small></label
        >`,
      )}<label class="chainopt allopt" ${chainList().length > 1 ? '' : raw('hidden')}><input type="checkbox" id="allchains" /> All chains</label>`,
  );
  setHTML(
    $('#samecodechain', V.el),
    html`<option value="">Any picked chain</option>${chainList().map((c) => html`<option value="${c.id}">${c.name}</option>`)}`,
  );
}

function setChains(ids) {
  const want = new Set(ids.map(Number));
  for (const b of chainBoxes()) b.checked = want.has(Number(b.value));
  if (!selectedChains().length && chainBoxes()[0]) chainBoxes()[0].checked = true;
  syncChains();
}

function syncChains() {
  const f = V.form;
  const sel = selectedChains();
  const all = $('#allchains', f);
  all.checked = sel.length === chainBoxes().length;
  const multi = sel.length > 1;
  const blockRadio = f.querySelector('[name="when"][value="block"]');
  blockRadio.disabled = multi;
  f.elements.block.disabled = multi;
  if (multi && blockRadio.checked) f.querySelector('[name="when"][value="latest"]').checked = true;
  setHTML($('#block-hint', f), multi ? 'A block number belongs to one chain: pick a single chain to value at a past block.' : '');
}

function setMode(mode) {
  S.mode = mode === 'example' ? 'example' : 'signature';
  for (const t of $$('.tab', V.form)) {
    const on = t.dataset.mode === S.mode;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  }
  for (const p of $$('[data-pane]', V.form)) p.hidden = p.dataset.pane !== S.mode;
}

function renderChips() {
  const el = $('#feature-chips', V.form);
  setHTML(
    el,
    html`${S.features.map(
      (f, i) =>
        html`<span class="chip" title="${featureLabel(f)}">${f}<button type="button" data-i="${i}" aria-label="${`Remove ${f}`}">×</button></span>`,
    )}`,
  );
}

function renderLibs() {
  setHTML(
    $('#libs', V.form),
    html`${S.libs.map(
      (l, i) =>
        html`<div class="row3">
          <input
            data-i="${i}"
            data-k="file"
            data-suggest="libFiles"
            value="${l.file}"
            placeholder="file, e.g. utils/Multicall.sol"
            aria-label="Library file"
            spellcheck="false"
            maxlength="${FORM_LIMITS.libraries.file}"
          />
          <input
            data-i="${i}"
            data-k="version"
            value="${l.version}"
            placeholder="version, e.g. <4.9.4"
            aria-label="Library version range"
            spellcheck="false"
            maxlength="${FORM_LIMITS.libraries.version}"
          />
          <button type="button" class="icon-btn" data-del="${i}" aria-label="Remove this library condition">×</button>
        </div>`,
    )}`,
  );
  const add = $('#add-lib', V.form);
  if (add) {
    const full = S.libs.length >= FORM_LIMITS.libraries.items;
    add.disabled = full;
    add.title = full ? `At most ${FORM_LIMITS.libraries.items} library conditions` : '';
  }
}

const fieldsFor = (mode) => searchFields().filter((f) => f.mode === mode);
const activeFields = () => searchFields().filter((f) => f.mode === S.mode || f.mode === 'both');
const claimedKeys = () => new Set(searchFields().flatMap((f) => f.keys));

function renderSearchFields(query) {
  const st = { query, chains: Array.isArray(query.chains) ? query.chains : [1], mode: query.sameCodeAs ? 'example' : 'signature' };
  for (const mode of ['signature', 'example', 'both']) {
    const host = V.el.querySelector(`[data-xfields="${mode}"]`);
    const list = fieldsFor(mode);
    host.hidden = !list.length;
    setHTML(host, html`${list.map((f) => html`<div class="xfield" data-field="${f.id}">${guard(`search field ${f.id} render()`, () => f.render(st), '')}</div>`)}`);
    for (const f of list) {
      const box = host.querySelector(`[data-field="${CSS.escape(f.id)}"]`);
      if (f.after && box) guard(`search field ${f.id} after()`, () => f.after(box, st));
    }
  }
}

/** The query fields a registered condition owns (GET /api/features `fields`: name -> {type, description, example}). */
const conditionFields = (c) => {
  const f = c?.fields && typeof c.fields === 'object' ? c.fields : { [c.key]: {} };
  return Object.entries(f).map(([name, doc]) => ({ name, doc: doc && typeof doc === 'object' ? doc : {} }));
};
/** A sample value for a field, for the box's placeholder. */
const sampleOf = (doc) => (doc.example !== undefined ? doc.example : doc.type === 'integer' || doc.type === 'number' ? 1 : doc.type === 'boolean' ? true : '…');

/**
 * Conditions registered by backend features that no search field owns can still be used through a JSON box. The hint
 * lists the fields each condition declares (a condition is hidden only when search fields own all of its fields),
 * with their descriptions and examples, and the placeholder is a real field of this server.
 */
function renderExtraBox(query) {
  const claimed = claimedKeys();
  const conds = (store.get('features')?.conditions ?? [])
    .map((c) => ({ c, fields: conditionFields(c).filter((x) => !claimed.has(x.name)) }))
    .filter((x) => x.fields.length);
  const extraKeys = Object.keys(query).filter((k) => !CORE_KEYS.has(k) && !claimed.has(k));
  const box = $('#extra-field', V.form);
  box.hidden = !conds.length && !extraKeys.length;
  const first = conds[0]?.fields[0];
  V.form.elements.extra.placeholder = first ? JSON.stringify({ [first.name]: sampleOf(first.doc) }) : '{}';
  setHTML(
    $('#extra-hint', V.form),
    conds.length
      ? html`Available fields:
          <ul class="xhint">
            ${conds.map(
              ({ c, fields }) => html`<li>
                ${fields.map(
                  (x, i) =>
                    html`${i ? ', ' : ''}<code>${x.name}</code>${x.doc.description ? ` (${x.doc.description}${x.doc.example !== undefined ? `, e.g. ${JSON.stringify(x.doc.example)}` : ''})` : ''}`,
                )}
                <span class="faint">· ${c.label}${c.seeds ? '' : ', narrows only'}${c.help ? `: ${c.help}` : ''}</span>
              </li>`,
            )}
          </ul>`
      : html`No feature conditions are registered on this server.`,
  );
}

function wireForm() {
  const f = V.form;
  for (const t of $$('.tab', f)) t.addEventListener('click', () => setMode(t.dataset.mode));
  $('.tabs', f).addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    setMode(S.mode === 'signature' ? 'example' : 'signature');
    $(`.tab[data-mode="${S.mode}"]`, f).focus();
  });
  $('#chainopts', f).addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'allchains') {
      if (t.checked) for (const b of chainBoxes()) b.checked = true;
      else setChains([chainBoxes()[0] ? Number(chainBoxes()[0].value) : 1]);
    } else if (t.name === 'chain' && !selectedChains().length) {
      t.checked = true;
      toast('Pick at least one chain.');
    }
    syncChains();
  });

  const fi = $('#feature-input', f);
  const addFeature = () => {
    const v = fi.value.trim();
    if (v && !S.features.includes(v)) {
      if (S.features.length >= FORM_LIMITS.features.items) return toast(`At most ${FORM_LIMITS.features.items} code features.`, { kind: 'error' });
      S.features.push(v);
    }
    fi.value = '';
    renderChips();
  };
  fi.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addFeature();
    }
  });
  fi.addEventListener('change', () => {
    if (codeFeatures().some((x) => x.id === fi.value.trim())) addFeature();
  });
  $('#feature-chips', f).addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    S.features.splice(Number(b.dataset.i), 1);
    renderChips();
    fi.focus();
  });
  $('#add-lib', f).addEventListener('click', () => {
    if (S.libs.length >= FORM_LIMITS.libraries.items) return;
    S.libs.push({ file: '', version: '' });
    renderLibs();
    $$('#libs input[data-k="file"]', f).at(-1)?.focus();
  });
  $('#libs', f).addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset.i !== undefined && S.libs[Number(t.dataset.i)]) S.libs[Number(t.dataset.i)][t.dataset.k] = t.value;
  });
  $('#libs', f).addEventListener('click', (e) => {
    const b = e.target.closest('[data-del]');
    if (!b) return;
    S.libs.splice(Number(b.dataset.del), 1);
    renderLibs();
  });
  f.elements.block.addEventListener('focus', () => {
    if (!f.elements.block.disabled) f.querySelector('[name="when"][value="block"]').checked = true;
  });
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    // The run button is aria-disabled (not disabled) while a search runs, so it keeps focus: ignore it meanwhile.
    if (S.running && $('#run', f).getAttribute('aria-disabled') === 'true') return;
    submit();
  });
}

const str = (v) => {
  const s = String(v ?? '').trim();
  return s || undefined;
};

/**
 * Copy `part`'s fields into the query `q`, as own fields (a "__proto__" key would otherwise replace q's prototype and
 * vanish from the request while the form still shows it). Returns the keys that cannot be query fields.
 */
function assignFields(q, part) {
  const bad = [];
  for (const [k, v] of Object.entries(part)) {
    if (BAD_KEYS.has(k)) bad.push(k);
    else Object.defineProperty(q, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return bad;
}

/** The form's condition fields checked against the server's limits (FORM_LIMITS): the problems, in words. */
function limitErrors(q) {
  const errors = [];
  const L = FORM_LIMITS;
  if (q.compiler && q.compiler.length > L.compiler) errors.push(`Compiler versions: at most ${L.compiler} characters (this one has ${q.compiler.length}).`);
  if ((q.features ?? []).length > L.features.items) errors.push(`Code features: at most ${L.features.items} (there are ${q.features.length}).`);
  for (const x of q.features ?? []) if (x.length > L.features.length) errors.push(`Code feature "${x.slice(0, 40)}…": at most ${L.features.length} characters.`);
  if ((q.inherits ?? []).length > L.inherits.items) errors.push(`Inherits: at most ${L.inherits.items} lines (there are ${q.inherits.length}).`);
  for (const x of q.inherits ?? []) if (x.length > L.inherits.length) errors.push(`Inherits line "${x.slice(0, 40)}…": at most ${L.inherits.length} characters.`);
  if ((q.libraries ?? []).length > L.libraries.items) errors.push(`Library conditions: at most ${L.libraries.items} (there are ${q.libraries.length}).`);
  for (const l of q.libraries ?? []) {
    if (l.file.length > L.libraries.file) errors.push(`Library file "${l.file.slice(0, 40)}…": at most ${L.libraries.file} characters.`);
    if ((l.version ?? '').length > L.libraries.version) errors.push(`Library version range for ${l.file.slice(0, 40)}: at most ${L.libraries.version} characters.`);
  }
  return errors;
}

/** The form as a query, plus the problems that stop it from running. */
function readForm() {
  const f = V.form;
  const fd = new FormData(f);
  const errors = [];
  const q = { chains: selectedChains() };
  if (S.mode === 'example') {
    q.sameCodeAs = str(fd.get('sameCodeAs'))?.toLowerCase();
    const home = str(fd.get('sameCodeChain'));
    if (home) q.sameCodeChain = Number(home);
    if (!isAddr(q.sameCodeAs)) errors.push('Enter the 0x address of a contract that runs the vulnerable code.');
  } else {
    q.language = str(fd.get('language'));
    q.compiler = str(fd.get('compiler'));
    if (S.features.length) q.features = [...S.features];
    const inherits = String(fd.get('inherits') ?? '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (inherits.length) q.inherits = inherits;
    const libs = S.libs.filter((l) => l.file.trim()).map((l) => ({ file: l.file.trim(), version: l.version.trim() || undefined }));
    if (libs.length) q.libraries = libs;
    q.sourceRegex = str(fd.get('sourceRegex'));
    q.nameRegex = str(fd.get('nameRegex'));
    errors.push(...limitErrors(q));
  }
  if (fd.get('when') === 'block' && !f.elements.block.disabled) {
    const b = Number(String(fd.get('block') ?? '').replace(/[,_\s]/g, ''));
    q.block = b;
    if (!(Number.isInteger(b) && b > 0)) errors.push('Enter a block number, or choose “Now”.');
  } else q.block = 'latest';
  if (fd.get('novalue')) q.value = false;
  if (!fd.get('includeProxies')) q.includeProxies = false;
  const limit = Number(fd.get('limit'));
  if (Number.isInteger(limit) && limit > 0 && limit !== DEFAULT_LIMIT) q.limit = limit;

  const extra = str(fd.get('extra'));
  if (extra && !$('#extra-field', f).hidden) {
    try {
      const o = JSON.parse(extra);
      if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`write a JSON object, e.g. ${f.elements.extra.placeholder || '{"field": "value"}'}`);
      const core = Object.keys(o).filter((k) => CORE_KEYS.has(k));
      for (const k of core) errors.push(`Extra conditions: "${k}" is a core field; use the form for it.`);
      const rest = Object.fromEntries(Object.entries(o).filter(([k]) => !CORE_KEYS.has(k)));
      for (const k of assignFields(q, rest)) errors.push(`Extra conditions: "${k}" is not a field name.`);
    } catch (e) {
      errors.push(`Extra conditions: ${e.message}`);
    }
  }
  for (const sf of activeFields()) {
    const part = guard(`search field ${sf.id} read()`, () => sf.read(f), {});
    if (part && typeof part === 'object' && !Array.isArray(part))
      for (const k of assignFields(q, part)) errors.push(`Search field ${sf.id}: "${k}" is not a field name.`);
  }
  if (S.label) q.label = S.label;
  for (const [k, v] of Object.entries(q)) if (v === undefined || v === '' || (Array.isArray(v) && !v.length && k !== 'chains')) delete q[k];
  if (!q.chains.length) errors.push('Pick at least one chain.');
  return { q, errors };
}

/**
 * Put a query (a preset, a share link, the last search) into the form. Unknown shapes are ignored. Values are loaded
 * as they are (only absurd sizes are bounded): one past the server's limits is reported when the form is read, never
 * cut short here, since a shortened condition would widen the list. Sections holding a non-default value are opened,
 * so a shared link never hides what narrows it.
 */
function loadIntoForm(raw0) {
  const f = V.form;
  const q = raw0 && typeof raw0 === 'object' ? raw0 : {};
  const SANE = 10_000; // bounds what a crafted link can put in the page; the real limits are checked in readForm
  const strOf = (v, max = SANE) => (typeof v === 'string' ? v.slice(0, max) : '');
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').map((x) => x.slice(0, SANE)).slice(0, 200) : []);
  const known = new Set(chainList().map((c) => c.id));
  const ids = (Array.isArray(q.chains) ? q.chains : [1]).map(Number).filter((n) => known.has(n));
  setChains(ids.length ? ids : [1]);
  setMode(typeof q.sameCodeAs === 'string' && q.sameCodeAs ? 'example' : 'signature');
  f.elements.language.value = q.language === 'vyper' || q.language === 'solidity' ? q.language : '';
  f.elements.compiler.value = strOf(q.compiler);
  S.features = list(q.features);
  renderChips();
  f.elements.inherits.value = list(q.inherits).join('\n');
  S.libs = (Array.isArray(q.libraries) ? q.libraries : [])
    .filter((l) => l && typeof l === 'object' && typeof l.file === 'string')
    .slice(0, 200)
    .map((l) => ({ file: strOf(l.file), version: strOf(l.version) }));
  renderLibs();
  f.elements.sourceRegex.value = strOf(q.sourceRegex);
  f.elements.nameRegex.value = strOf(q.nameRegex);
  f.elements.sameCodeAs.value = strOf(q.sameCodeAs, 42);
  f.elements.sameCodeChain.value = known.has(Number(q.sameCodeChain)) ? String(Number(q.sameCodeChain)) : '';
  const block = typeof q.block === 'number' ? q.block : typeof q.block === 'string' && /^\d+$/.test(q.block) ? Number(q.block) : null;
  if (block !== null && selectedChains().length === 1) {
    f.querySelector('[name="when"][value="block"]').checked = true;
    f.elements.block.value = String(block);
  } else {
    f.querySelector('[name="when"][value="latest"]').checked = true;
    f.elements.block.value = '';
  }
  f.elements.novalue.checked = q.value === false;
  f.elements.includeProxies.checked = q.includeProxies !== false;
  const limit = Number(q.limit) || DEFAULT_LIMIT;
  const sel = f.elements.limit;
  if (![...sel.options].some((o) => Number(o.value) === limit) && limit > 0 && limit <= 5000) sel.append(new Option(num(limit), String(limit)));
  sel.value = String(limit);
  const claimed = claimedKeys();
  const extra = Object.fromEntries(Object.entries(q).filter(([k]) => !CORE_KEYS.has(k) && !claimed.has(k)));
  f.elements.extra.value = Object.keys(extra).length ? JSON.stringify(extra) : '';
  if (Object.keys(extra).length) $('#extra-field', f).hidden = false;
  for (const sf of searchFields()) guard(`search field ${sf.id} load()`, () => sf.load(q, f));
  // Never hide a narrowing condition in a collapsed section.
  // By id: a feature's search fields (rendered into the same pane) may also use the adv class.
  if (f.elements.sourceRegex.value || f.elements.nameRegex.value) $('#adv-regex', f).open = true;
  if (!f.elements.includeProxies.checked || Number(sel.value) !== DEFAULT_LIMIT || Object.keys(extra).length) $('#options', f).open = true;
  S.label = typeof q.label === 'string' && q.label.trim() ? q.label.trim().slice(0, 120) : null;
  S.labelSig = S.label ? signature(readForm().q) : null;
  syncChains();
}

/**
 * The conditions of a query in one line, for the results card: what was searched, where, and what narrows the list
 * (a name or source pattern, clones and proxies left out, a row limit, a minimum value, feature conditions).
 */
function conditionsSummary(q, r) {
  if (!q || typeof q !== 'object') return '';
  const parts = [];
  const quote = (s, n = 60) => {
    const t = String(s);
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };
  if (q.sameCodeAs) parts.push(`same code as ${short(q.sameCodeAs)}${q.sameCodeChain ? ` on ${chainName(q.sameCodeChain)}` : ''}`);
  if (q.language) parts.push(q.language === 'vyper' ? 'Vyper' : 'Solidity');
  if (q.compiler) parts.push(`compiler ${quote(q.compiler)}`);
  for (const x of q.features ?? []) parts.push(`feature ${x}`);
  for (const x of q.inherits ?? []) parts.push(`inherits ${quote(x)}`);
  for (const l of q.libraries ?? []) parts.push(`${quote(l.file)}${l.version ? ` ${l.version}` : ''}${l.lib ? ` from ${l.lib}` : ''}`);
  if (q.nameRegex) parts.push(`name matches /${quote(q.nameRegex)}/`);
  if (q.sourceRegex) parts.push(`source matches /${quote(q.sourceRegex)}/`);
  parts.push(...conditionParts(q, quote));
  const narrowing = [];
  if (q.includeProxies === false) narrowing.push('clones and proxies left out');
  if (q.minUsd) narrowing.push(`only rows worth at least ${usd(q.minUsd)}`);
  if (q.value === false) narrowing.push('not valued');
  const limit = Number(q.limit) || DEFAULT_LIMIT;
  if ((r?.counts?.deployments ?? 0) > (r?.counts?.returned ?? 0)) narrowing.push(`top ${num(limit)} rows`);
  const where = (r?.chains ?? q.chains ?? [1]).map((c) => chainName(c)).join(', ');
  return html`<p class="qsum"><span class="muted">Searched ${where} for</span> ${parts.join(' · ') || '—'}${narrowing.length
      ? html` <span class="narrow">(${narrowing.join(' · ')})</span>`
      : ''}</p>`;
}

/** A condition field's value in words: lists joined with commas, objects as "key value" pairs. */
const valueText = (v) =>
  Array.isArray(v)
    ? v.map(valueText).join(', ')
    : v && typeof v === 'object'
      ? Object.entries(v)
          .map(([k, x]) => `${k} ${valueText(x)}`)
          .join(', ')
      : String(v);

/**
 * The query's registered-condition fields in words, one part per condition: "<its label>: <values>" (labels and
 * field names from GET /api/features), e.g. "function selectors: multicall(bytes[]), isTrustedForwarder(address)".
 */
export function conditionParts(q, quote = (t) => String(t)) {
  const owner = new Map();
  for (const c of store.get('features')?.conditions ?? [])
    for (const name of Object.keys(c?.fields && typeof c.fields === 'object' ? c.fields : { [c?.key]: {} })) owner.set(name, c);
  const groups = new Map();
  for (const k of Object.keys(q).filter((x) => !CORE_KEYS.has(x))) {
    const c = owner.get(k);
    const id = c?.key ?? k;
    if (!groups.has(id)) groups.set(id, { label: typeof c?.label === 'string' && c.label ? c.label : k, key: id, fields: [] });
    groups.get(id).fields.push(k);
  }
  return [...groups.values()].map((g) => {
    const vals = g.fields.map((f) => (g.fields.length === 1 && f === g.key ? valueText(q[f]) : `${f} ${valueText(q[f])}`));
    return `${g.label}: ${quote(vals.join('; '), 80)}`;
  });
}

/** The part of a query that describes the bug (not where or when it is valued). */
function signature(q) {
  const out = {};
  for (const [k, v] of Object.entries(q)) if (SIGNATURE_KEYS.includes(k) || !CORE_KEYS.has(k)) out[k] = v;
  return encodeQuery(out);
}

/** A problem under the form, with optional controls (an html`` fragment) to resolve it. */
function showFormError(message, extra = '') {
  if (!V) return;
  setHTML($('#qerror', V.form), message ? html`<div class="err" role="alert"><p>${message}</p>${extra}</div>` : '');
}

/** What the running query is doing, in words (QueryProgress stages from GET /api/query/progress). */
const STAGE_TEXT = {
  matching: 'Matching code…',
  valuing: 'Pricing every deployment…',
  adapters: 'Adding what the valuation adapters find…',
  enriching: 'Adding contacts, controls and other details…',
};

/**
 * The status next to the run button. Only state changes go to the live region (#qnote: started, a new stage, still
 * working after 10 s, done), so a screen reader is not read a ticking clock; the seconds and "valued N of M" are in
 * an aria-hidden ticker beside it.
 */
function setRunning(on) {
  if (!V) return;
  const btn = $('#run', V.form);
  // aria-disabled, not disabled: a disabled button would drop keyboard focus to the page.
  btn.classList.toggle('busy', on);
  if (on) btn.setAttribute('aria-disabled', 'true');
  else btn.removeAttribute('aria-disabled');
  const note = $('#qnote', V.form);
  const ticker = $('#qticker', V.form);
  if (!on) {
    note.textContent = '';
    setHTML(ticker, '');
    return;
  }
  const job = S.running;
  const secs = job ? Math.round((Date.now() - job.t0) / 1000) : 0;
  const p = job?.progress;
  // A search starts by matching code; an older server without progress keeps saying so (plus "Still working").
  const stage = job?.note ?? STAGE_TEXT[p?.stage] ?? STAGE_TEXT.matching;
  const said = secs >= 10 && !job?.indexing ? `${stage} Still working.` : stage;
  if (note.textContent !== said) note.textContent = said;
  const counted = p && p.stage === 'valuing' && Number(p.total) > 0 ? ` · valued ${num(p.done)} of ${num(p.total)}` : '';
  setHTML(ticker, html`<span class="spinner"></span>${secs >= 2 ? `${secs} s` : ''}${counted}`);
}

/** One sentence for screen readers (#search-announce): a search finished, the sort or page changed, a filter changed the rows. */
function announce(text) {
  const el = V && $('#search-announce', V.el);
  if (!el) return;
  // The same sentence twice in a row (two searches with the same result) is still read: clear it first.
  el.textContent = '';
  setTimeout(() => {
    if (el.isConnected) el.textContent = text;
  }, 50);
}

/** The progress of a running query, polled while it runs (GET /api/query/progress/<id>; older servers: none). */
function pollProgress(job) {
  let stopped = false;
  const tick = async () => {
    if (stopped || S.running !== job) return;
    try {
      const p = await api(`/api/query/progress/${job.progressId}`, { signal: job.ac.signal });
      if (!stopped && S.running === job && p?.running && typeof p.stage === 'string') {
        job.progress = p;
        setRunning(true);
      }
    } catch {
      /* not started yet, finished, or an older server */
    }
    if (!stopped && S.running === job) setTimeout(tick, 1500);
  };
  setTimeout(tick, 800);
  return () => (stopped = true);
}

/** A random id the server keys a query's progress by (only this client can read it). */
const progressId = () => {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return [...a].map((x) => x.toString(16).padStart(2, '0')).join('');
};

function submit({ fromLink = false } = {}) {
  if (!V) return;
  const { q, errors } = readForm();
  if (S.label && signature(q) !== S.labelSig) {
    // The signature changed since the preset or link was loaded: its label and victims no longer describe it.
    S.label = null;
    S.labelSig = null;
    S.presetId = null;
    store.set('victims', new Map());
    delete q.label;
  }
  if (errors.length) return showFormError(errors.join(' '));
  showFormError('');
  run(q, { fromLink });
}

/** The query's same-code example is not fetched on the chains it was looked for on (POST /api/query 404 details). */
const unfetchedExample = (e, q) => e?.status === 404 && !!q.sameCodeAs && (e.body?.unfetched === true || !e.body || typeof e.body !== 'object' || !('unfetched' in e.body));

/** The chains the example may live on: those the server looked at (sameCodeChain, else the query's chains). */
function exampleChains(q, e) {
  const info = e?.body && typeof e.body === 'object' ? e.body : {};
  const known = new Set(chainList().map((c) => c.id));
  const looked = Array.isArray(info.chains) && info.chains.length ? info.chains : q.sameCodeChain !== undefined ? [q.sameCodeChain] : q.chains;
  return [...new Set(looked.map(Number))].filter((c) => known.has(c));
}

/**
 * The same-code example is not indexed (or not fetched) where the query looked for it. Offer to index it, on the one
 * chain it can be on, or, with several picked and none named, on the chain the user says it lives on (never a guess:
 * an address indexed on the wrong chain stores an empty row there). Indexing spends Etherscan calls, so it always
 * waits for a click.
 */
function askToIndex(q, e) {
  if (!V) return;
  const info = e.body && typeof e.body === 'object' ? e.body : {};
  const candidates = exampleChains(q, e);
  const states = info.states && typeof info.states === 'object' ? info.states : {};
  const note = (c) => (states[String(c)] ? ` (${UNFETCHED_TEXT[states[String(c)]] ?? String(states[String(c)])})` : '');
  showFormError(
    e.message,
    html`<span class="homepick" role="group" aria-label="Index the example">
      ${candidates.length > 1 ? html`<span class="hint">Which chain does it live on?</span>` : ''}
      ${candidates.map(
        (c) =>
          html`<button type="button" class="ghost" data-index-on="${c}"
            >${candidates.length > 1 ? `Index it on ${chainName(c)}${note(c)} and run` : states[String(c)] ? 'Index it again and run' : 'Index it and run'}</button
          >`,
      )}
    </span>`,
  );
  for (const b of $$('[data-index-on]', V.form))
    b.addEventListener('click', () => {
      const home = Number(b.dataset.indexOn);
      // With several chains to choose from, the answer becomes part of the query (and of its share link).
      const next = candidates.length > 1 ? { ...q, sameCodeChain: home } : q;
      if (candidates.length > 1 && V) V.form.elements.sameCodeChain.value = String(home);
      run(next, { indexOn: home });
    });
  $('[data-index-on]', V.form)?.focus();
}

/**
 * The app's own pages a server message names by route ("Start the bytecode backfill on the Index page (#/index, …)"):
 * registered views only, each once, with its title. Nothing else of the (feature-written) text becomes markup.
 */
export function namedViews(text, list = views()) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/#\/([a-z0-9][a-z0-9-]*)(?![a-z0-9-])/g)) {
    const v = list.find((x) => x.id === m[1]);
    if (v && !out.some((o) => o.id === v.id)) out.push({ id: v.id, href: `#/${v.id}`, title: String(v.title ?? v.id) });
  }
  return out;
}

/**
 * The list would be partial (422 with partial: true): say why, and offer to accept it for this run only. A page the
 * reasons send the user to (the Index page, to start a backfill) is a link next to the button.
 */
function offerPartial(q, e) {
  if (!V) return;
  const reasons = Array.isArray(e.body?.reasons) ? e.body.reasons.filter((r) => typeof r === 'string').join(' ') : '';
  const pages = namedViews(`${e.message} ${reasons}`);
  showFormError(
    e.message,
    html` <button type="button" class="ghost" data-partial>Show the partial list anyway</button>${pages.map((p) => html` <a class="link" href="${p.href}">Open the ${p.title} page</a>`)}`,
  );
  const b = $('[data-partial]', V.form);
  b?.addEventListener('click', () => run(q, { allowPartial: true }));
  b?.focus();
}

/**
 * Run a query. `indexOn` indexes the same-code example on that chain first (after the user asked for it);
 * `allowPartial` accepts a partial list for this run (a request option: never part of the query or its share link).
 */
async function run(q, { fromLink = false, indexOn = null, allowPartial = false } = {}) {
  if (S.running) S.running.ac.abort();
  const ac = new AbortController();
  const job = { ac, q, encoded: encodeQuery(q), t0: Date.now(), note: null, indexing: false, progress: null, progressId: progressId() };
  S.running = job;
  const tick = setInterval(() => S.running === job && setRunning(true), 1000);
  const stopPolling = pollProgress(job);
  setRunning(true);
  // Request options, never part of the query or its share link: accept a partial list, and the progress key.
  const body = { ...q, ...(allowPartial ? { allowPartial: true } : {}), progressId: job.progressId };
  const indexing = async (chainId) => {
    job.note = `Indexing ${short(q.sameCodeAs)} on ${chainName(chainId)} first…`;
    job.indexing = true;
    setRunning(true);
    await api('/api/index', { method: 'POST', body: { address: q.sameCodeAs, chainId }, signal: ac.signal });
    job.note = null;
    job.indexing = false;
    job.t0 = Date.now();
    setRunning(true);
  };
  try {
    if (indexOn !== null) await indexing(indexOn);
    const query = () => api('/api/query', { method: 'POST', body, signal: ac.signal });
    let res;
    try {
      res = await query();
    } catch (e) {
      if (S.running !== job || e?.name === 'AbortError') throw e;
      if (e?.status === 422 && e.body?.partial === true && !allowPartial) return offerPartial(q, e);
      if (!unfetchedExample(e, q)) throw e;
      // Submitted from the form with exactly one chain it can live on: index it there, as the form promises. A link
      // that was just opened never spends the server's Etherscan budget by itself, and with several chains picked the
      // user says which one (an address indexed on the wrong chain stores an empty row there).
      const where = exampleChains(q, e);
      if (fromLink || indexOn !== null || where.length !== 1) return askToIndex(q, e);
      await indexing(where[0]);
      try {
        res = await query();
      } catch (e2) {
        if (S.running !== job || e2?.name === 'AbortError') throw e2;
        if (e2?.status === 422 && e2.body?.partial === true && !allowPartial) return offerPartial(q, e2);
        if (unfetchedExample(e2, q)) return askToIndex(q, e2);
        throw e2;
      }
    }
    if (S.running !== job) return;
    S.result = res;
    S.query = q;
    S.encoded = job.encoded;
    S.ui = freshUi();
    store.set('query', q);
    store.set('result', res);
    store.set('selection', []);
    emit('result', res);
    if (V) {
      showFormError('');
      renderResults();
      replaceRoute(shareHash());
      $('#results', V.el)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      announce(resultSentence(res));
    }
  } catch (e) {
    if (e?.name === 'AbortError' || S.running !== job) return;
    showFormError(e?.message ?? String(e));
  } finally {
    clearInterval(tick);
    stopPolling();
    if (S.running === job) {
      S.running = null;
      setRunning(false);
    }
  }
}

const shareHash = () => (S.query ? searchHref(S.query, { preset: S.label ? S.presetId : null }) : '#/search');

/**
 * Whether a result's total is only a lower bound: null when every value is complete (or nothing was valued), else
 * `{rows}` (QueryResult.settled false: a read, a price or an adapter did not answer), `rows` being how many returned
 * rows are incomplete (QueryResult.unsettled), or null when the result does not list them or lists none (the
 * incomplete ones are then past the row limit, and the total still counts them).
 */
export function incompleteValues(r) {
  if (r?.settled !== false || r?.query?.value === false) return null;
  const listed = r.unsettled && typeof r.unsettled === 'object' && !Array.isArray(r.unsettled) ? Object.values(r.unsettled) : null;
  const rows = listed ? listed.reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0) : 0;
  // None of the returned rows listed: the incomplete ones are past the row limit (the total still counts them).
  return { rows: rows > 0 ? rows : null };
}

/** The finished search in one sentence, for screen readers. */
export function resultSentence(r) {
  const n = r?.counts?.deployments ?? 0;
  const parts = [`${plural(n, 'deployment')} found`];
  const gaps = incompleteValues(r);
  if (r?.query?.value !== false && n)
    parts.push(
      gaps
        ? `at least ${usd(r.totalUsd ?? 0)} at risk (${gaps.rows !== null ? `${plural(gaps.rows, 'value')} incomplete` : 'some values incomplete'})`
        : `${usd(r.totalUsd ?? 0)} at risk`,
    );
  if (r?.partial) parts.push('the list is partial');
  if ((r?.warnings ?? []).length) parts.push(plural(r.warnings.length, 'note'));
  if (r?.commitment?.id) parts.push(`list ${r.commitment.id.slice(0, 8)}`);
  return `${parts.join(', ')}.`;
}

/** Where the table is now (sort, page), for screen readers after a sort or page change. */
function tableSentence() {
  const { key, dir } = S.ui.sort;
  const col = resultColumns().find((c) => c.id === key);
  const pages = Math.max(1, Math.ceil(S.ui.visible.length / PAGE_SIZE));
  const sorted = key === 'rank' && dir === 'asc' ? 'In rank order' : `Sorted by ${col?.title ?? key}, ${dir === 'asc' ? 'ascending' : 'descending'}`;
  return `${sorted}, page ${S.ui.page} of ${pages}.`;
}

/* ------------------------------------------------------------------ presets */

async function renderPresets() {
  const el = $('#presets', V.el);
  try {
    S.presets ??= await api('/api/presets');
  } catch (e) {
    if (el.isConnected) setHTML(el, html`<p class="err">${e?.message ?? String(e)}</p>`);
    return;
  }
  if (!el.isConnected) return;
  setHTML(
    el,
    html`${S.presets.map(
      (p) => html`<div class="preset">
        <h3>${p.title}</h3>
        <span class="date">${p.date} · ${(p.query?.chains ?? [1]).map((c, i) => html`${i ? ' ' : ''}${chainBadge(c)}`)}</span>
        <p>${p.summary}</p>
        ${(p.sources ?? []).length
          ? html`<div class="sources">
              ${p.sources.map((s) => {
                const u = safeUrl(s.url);
                return u ? html`<a href="${u}" target="_blank" rel="noopener noreferrer">${s.label} ↗</a>` : '';
              })}
            </div>`
          : ''}
        <div class="btns">
          <button class="ghost" type="button" data-run="${p.id}">Run it</button>
          <button class="link" type="button" data-load="${p.id}">Load into form</button>
        </div>
      </div>`,
    )}`,
  );
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-run], button[data-load]');
    if (!b) return;
    loadPreset(b.dataset.run ?? b.dataset.load, !!b.dataset.run);
  });
}

async function loadPreset(id, runIt) {
  const p = S.presets?.find((x) => x.id === id);
  if (!p || !V) return;
  loadIntoForm({ ...p.query, label: p.query?.label ?? p.title });
  S.presetId = id;
  showFormError('');
  await loadVictims(id);
  if (runIt) submit();
  else toast('Loaded. Adjust anything, then run.');
}

/** Mark the contracts a stored replay knows were exploited (Ethereum incidents). */
async function loadVictims(id) {
  const victims = new Map();
  try {
    const stored = await api('/api/replays');
    if (Array.isArray(stored) && stored.some((x) => x.id === id)) {
      const rep = await api(`/api/replays/${encodeURIComponent(id)}`);
      const chainId = rep.query?.chains?.[0] ?? 1;
      for (const v of rep.victims ?? []) if (isAddr(v.address)) victims.set(`${chainId}:${v.address.toLowerCase()}`, v);
    }
  } catch {
    /* replays are optional context */
  }
  store.set('victims', victims);
  if (S.result && V) renderBody();
}

/* ------------------------------------------------------------------ results */

function renderResults() {
  const host = $('#results', V.el);
  const r = S.result;
  if (!r) return setHTML(host, '');
  const rows = r.results ?? [];
  const total = r.totalUsd ?? 0;
  // The rows' total without a row's holdings of another row's token, when that leaves out at least 1%.
  const distinct = Number.isFinite(r.distinctUsd) && r.distinctUsd < total * 0.99 ? r.distinctUsd : null;
  const top1 = rows[0]?.totalUsd ?? 0;
  const top10 = rows.slice(0, 10).reduce((s, x) => s + x.totalUsd, 0);
  const pct = (v) => (total > 0 ? (100 * v) / total : 0);
  const multi = (r.chains ?? []).length > 1;
  const victims = store.get('victims') ?? new Map();
  const victimsFound = [...victims.keys()].filter((k) => rows.some((x) => rowKey(x) === k)).length;
  const label = r.query?.label;
  const cid = /^[0-9a-f]{16}$/.test(r.commitment?.id ?? '') ? r.commitment.id : null;
  const valuedSub = !multi
    ? r.block
      ? `at block ${num(r.block)}`
      : r.query?.value === false
        ? 'valuation skipped'
        : 'nothing to value'
    : `across ${plural(r.chains.length, 'chain')}`;
  const kinds = MATCH_ORDER.filter((k) => rows.some((x) => x.match === k)).concat([...new Set(rows.map((x) => x.match))].filter((k) => !MATCH_ORDER.includes(k)));
  const chainsInRows = [...new Set(rows.map((x) => x.chainId))];
  const actions = resultActions();
  // The filter survives leaving the view and coming back: the controls are drawn with the values that are applied.
  const f = S.ui.filter;
  const filtered = !!(f.chain || f.match || f.minText.trim());
  // Some values incomplete: the total is a lower bound, and the card says so (not only the notes below).
  const gaps = incompleteValues(r);
  const gapsTitle = `Some values did not answer this time (a balance or supply read, a price, or a valuation adapter), so the total is at least this much${
    gaps?.rows !== null && gaps?.rows !== undefined ? `: ${plural(gaps.rows, 'listed value is', 'listed values are')} incomplete` : ''
  }. Running the same search again values the rest.`;

  setHTML(
    host,
    html`
      <div class="card summary">
        ${r.partial
          ? html`<div class="callout hot" role="alert">
              <b>Partial list.</b> Matching stopped before every candidate was checked, so deployments may be missing (the reasons are in the notes
              below). The list hash records that it is partial.
            </div>`
          : ''}
        ${label
          ? html`<p class="muted">
              Signature: <b>${label}</b>${victims.size ? html` · ${victimsFound} of ${victims.size} exploited contracts in the list (marked in red)` : ''}
            </p>`
          : ''}
        ${conditionsSummary(r.query ?? S.query, r)}
        <div class="stats">
          <div class="stat">
            <span class="k">Deployments running it</span><span class="v">${num(r.counts?.deployments)}</span
            ><span class="s">${plural(r.counts?.sourceMatches, 'verified source match', 'verified source matches')}</span>
          </div>
          <div class="stat"><span class="k">Holding value</span><span class="v">${num(r.counts?.withValue)}</span><span class="s">hold or issue at least $1</span></div>
          <div class="stat" title="Each row counts the larger of what the contract holds and what it issued (its token supply × price), never both. The total adds up the rows; layers such as a pool, its LP token and a gauge staking it can hold claims on the same funds.">
            <span class="k">Value at risk</span><span class="v accent">${gaps ? html`<span class="lower">at least </span>` : ''}${usd(total)}</span><span class="s">${valuedSub}</span>${gaps
              ? html`<span class="s"><span class="badge warn incomplete" title="${gapsTitle}">${gaps.rows !== null ? `${num(gaps.rows)} incomplete` : 'incomplete'}</span></span>`
              : ''}${distinct !== null
              ? html`<span class="s" title="The rows added up without the value a row holds in another row's token (a gauge holding a listed pool's LP token): a lower bound on the double counting."
                  >${usd(distinct)} counting each fund once</span
                >`
              : ''}
          </div>
          <div class="stat">
            <span class="k">Answered in</span><span class="v">${((r.tookMs ?? 0) / 1000).toFixed(1)} s</span
            ><span class="s">index: ${num(r.coverage?.verified)} verified contracts${multi ? ` on ${r.chains.length} chains` : ''}</span>
          </div>
        </div>
        ${(r.warnings ?? []).length || r.settled === false
          ? html`<div class="callout warn" role="note">
              <b>${(r.warnings ?? []).length + (r.settled === false ? 1 : 0) === 1 ? 'Note' : 'Notes'}</b>
              <ul>
                ${r.settled === false ? html`<li>Some values are not complete yet: running the same search again values the rest, so ranks may still move.</li>` : ''}
                ${(r.warnings ?? []).map((w) => html`<li>${w}</li>`)}
              </ul>
            </div>`
          : ''}
        ${total > 0
          ? html`<div class="conc">
              <div class="bar" aria-hidden="true">
                <span class="b1" data-w="${pct(top1)}"></span><span class="b2" data-w="${pct(top10 - top1)}"></span><span class="b3" data-w="${pct(total - top10)}"></span>
              </div>
              <div class="legend">
                <span><i class="i1"></i>Largest: ${pct(top1).toFixed(0)}%</span><span><i class="i2"></i>Next 9: ${pct(top10 - top1).toFixed(0)}%</span
                ><span><i class="i3"></i>Everything else: ${pct(total - top10).toFixed(0)}%</span>
              </div>
            </div>`
          : ''}
        ${multi
          ? html`<div class="tablewrap"><table class="simple perchain">
              <thead>
                <tr>
                  <th>Chain</th>
                  <th class="num">Source matches</th>
                  <th class="num">Deployments</th>
                  <th class="num">Holding value</th>
                  <th class="num">Value at risk</th>
                  <th>Valued at block</th>
                </tr>
              </thead>
              <tbody>
                ${r.chains.map((c) => {
                  const b = r.byChain?.[String(c)] ?? {};
                  const blk = r.blocks?.[String(c)];
                  return html`<tr>
                    <td>${chainBadge(c)} ${chainName(c)}</td>
                    <td class="num">${num(b.sourceMatches)}</td>
                    <td class="num">${num(b.deployments)}</td>
                    <td class="num">${num(b.withValue)}</td>
                    <td class="num">${usd(b.totalUsd)}</td>
                    <td>${blk ? num(blk) : html`<span class="faint">not valued</span>`}</td>
                  </tr>`;
                })}
              </tbody>
            </table></div>`
          : ''}
        <div class="commit">
          List hash
          <code title="sha256 over the query, chains, blocks, time and ranked list. Publish it before notifying teams to prove later who was on the list.">${r.commitment?.listHash ?? '—'}</code>
          <button class="ghost" type="button" data-copyhash>Copy</button>
          <button class="ghost" type="button" data-sharelink>Copy share link</button>
          <span class="spacer"></span>
          ${cid
            ? html`<span class="exports"
                ><a class="ghost" href="/api/commitments/${cid}.csv">Export CSV</a> <a class="ghost" href="/api/commitments/${cid}.json">Export JSON</a></span
              >`
            : ''}
        </div>
      </div>
      ${rows.length
        ? html`<div class="card restable">
            <div class="toolbar">
              <div class="filters" role="group" aria-label="Filter the rows">
                ${chainsInRows.length > 1
                  ? html`<label class="mini"
                      >Chain
                      <select data-filter="chain">
                        <option value="">All chains</option>
                        ${chainsInRows.map((c) => html`<option value="${c}" ${String(c) === f.chain ? raw('selected') : ''}>${chainName(c)}</option>`)}
                      </select></label
                    >`
                  : ''}
                <label class="mini"
                  >Match
                  <select data-filter="match">
                    <option value="">Any</option>
                    ${kinds.map((k) => html`<option value="${k}" ${k === f.match ? raw('selected') : ''}>${MATCH_LABELS[k] ?? k}</option>`)}
                  </select></label
                >
                <label class="mini"
                  >Min value
                  <input data-filter="minUsd" inputmode="decimal" placeholder="e.g. 10k" size="7" spellcheck="false" value="${f.minText}" ${f.minText.trim() && parseUsd(f.minText) === null
                    ? raw('aria-invalid="true"')
                    : ''}
                /></label>
                <button type="button" class="link" data-clear-filters ${filtered ? '' : raw('hidden')}>Clear filters</button>
              </div>
              <div class="tactions resactions" data-tactions>
                <span class="selcount muted" id="selcount"></span>
                ${actions.map(
                  (a) =>
                    html`<button type="button" class="ghost" data-action="${a.id}" title="${a.title ?? ''}" ${BULK_ACTIONS.has(a.id) ? html`hidden` : ''} disabled>${typeof a.label === 'string' ? a.label : a.id}</button>`,
                )}
                <details class="moremenu" data-moremenu hidden>
                  <summary class="ghost">More<span class="sr-only"> actions</span></summary>
                  <div class="menu"></div>
                </details>
              </div>
            </div>
            <div class="selnote" id="selnote" hidden></div>
            <div class="tablewrap">
              <table class="results ${chainsInRows.length > 1 ? 'multichain' : ''}">
                <thead id="thead"></thead>
                <tbody id="tbody"></tbody>
              </table>
            </div>
            <div class="tfoot">
              <span class="muted" id="rowcount"></span>
              <nav class="pager" id="pager" aria-label="Result pages"></nav>
            </div>
            ${(r.counts?.returned ?? rows.length) < (r.counts?.deployments ?? 0)
              ? html`<p class="hint trunc">
                  The list holds the top ${num(r.counts.returned)} of ${num(r.counts.deployments)} deployments. Raise “Rows to return” under Options to get more.
                </p>`
              : ''}
          </div>`
        : html`<div class="card empty">No deployment in the index matches this signature.</div>`}
    `,
  );
  applyWidths(host);
  if (!host.dataset.wired) {
    wireResults(host);
    host.dataset.wired = '1';
  }
  V.ro?.disconnect();
  const line = $('[data-tactions]', host);
  if (line && typeof ResizeObserver === 'function') {
    // The line's width, and what stays in it: text spacing set by the reader widens the buttons, not the line. The
    // first action can go under "More" once a selection shows the bulk actions, so "More" and the count are watched too.
    const first = $$('[data-action]', line).find((b) => !b.hidden);
    const watched = [first, $('[data-moremenu] > summary', line), $('#selcount', line)].filter(Boolean);
    let key = '';
    V.ro = new ResizeObserver(() => {
      const k = [line.clientWidth, ...watched.map((e) => e.offsetWidth)].map(Math.round).join(':');
      if (k === key) return;
      key = k;
      fitActions();
    });
    V.ro.observe(line);
    for (const e of watched) V.ro.observe(e);
  }
  if (!rows.length) return;
  S.ui.visible = computeVisible();
  renderHead();
  renderBody();
}

function parseUsd(s) {
  const m = String(s ?? '')
    .trim()
    .replace(/[$,\s_]/g, '')
    .match(/^(\d+(?:\.\d+)?)([kmb]?)$/i);
  if (!m) return null;
  return Number(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] ?? 1);
}

function computeVisible() {
  const f = S.ui.filter;
  const rows = (S.result?.results ?? []).filter((r) => (!f.chain || r.chainId === Number(f.chain)) && (!f.match || r.match === f.match) && (!f.minUsd || r.totalUsd >= f.minUsd));
  const { key, dir } = S.ui.sort;
  const col = resultColumns().find((c) => c.id === key && c.sort);
  if (!col) return rows;
  const sign = dir === 'desc' ? -1 : 1;
  try {
    return rows.slice().sort((a, b) => (Number(col.sort(a, b)) || 0) * sign || a.rank - b.rank);
  } catch (e) {
    console.error(`Blast Radius: sorting by column ${col.id} failed:`, e);
    return rows;
  }
}

function pageRows() {
  const start = (S.ui.page - 1) * PAGE_SIZE;
  return S.ui.visible.slice(start, start + PAGE_SIZE);
}

function renderHead() {
  const thead = $('#thead', V.el);
  if (!thead) return;
  const { key, dir } = S.ui.sort;
  setHTML(
    thead,
    html`<tr>
      <th class="sel" scope="col"><input type="checkbox" id="selpage" aria-label="Select every row on this page" /></th>
      ${resultColumns().map((c) => {
        const active = c.id === key;
        const ariaSort = active ? (dir === 'asc' ? 'ascending' : 'descending') : null;
        return html`<th scope="col" class="${c.className}" ${ariaSort ? raw(`aria-sort="${ariaSort}"`) : ''}>
          ${c.sort
            ? html`<button type="button" class="sort ${active ? 'on' : ''}" data-sort="${c.id}"
                >${c.title}<span class="arrow" aria-hidden="true">${active ? (dir === 'asc' ? '▲' : '▼') : '↕'}</span></button
              >`
            : c.title}
        </th>`;
      })}
    </tr>`,
  );
}

function cell(c, r) {
  try {
    return c.render(r);
  } catch (e) {
    console.error(`Blast Radius: result column ${c.id} failed:`, e);
    return html`<span class="faint" title="This column failed to render">—</span>`;
  }
}

function rowHtml(r) {
  const key = rowKey(r);
  const sel = S.ui.selected.has(key);
  const victim = store.get('victims')?.has(key);
  return html`<tr data-key="${key}" tabindex="0" class="${victim ? 'victim' : ''} ${sel ? 'selected' : ''}">
    <td class="sel"><input type="checkbox" data-sel="${key}" aria-label="${`Select ${r.name || 'unverified contract'} ${r.address}`}" ${sel ? raw('checked') : ''} /></td>
    ${resultColumns().map((c) => html`<td class="${c.className}">${cell(c, r)}</td>`)}
  </tr>`;
}

function renderBody() {
  // (a filter typed just before leaving the page lands here after the view is gone)
  const tbody = V && $('#tbody', V.el);
  if (!tbody) return;
  const all = S.result?.results?.length ?? 0;
  const vis = S.ui.visible.length;
  const pages = Math.max(1, Math.ceil(vis / PAGE_SIZE));
  S.ui.page = Math.min(Math.max(1, S.ui.page), pages);
  const rows = pageRows();
  setHTML(
    tbody,
    rows.length
      ? html`${rows.map(rowHtml)}`
      : html`<tr class="norows">
          <td colspan="${resultColumns().length + 1}">No row matches these filters. <button type="button" class="link" data-clear-filters>Clear filters</button></td>
        </tr>`,
  );
  const from = vis ? (S.ui.page - 1) * PAGE_SIZE + 1 : 0;
  const to = (S.ui.page - 1) * PAGE_SIZE + rows.length;
  setHTML($('#rowcount', V.el), vis ? html`Rows ${num(from)}–${num(to)} of ${num(vis)}${vis < all ? html` <span class="faint">(filtered from ${num(all)})</span>` : ''}` : '');
  const p = S.ui.page;
  setHTML(
    $('#pager', V.el),
    pages > 1
      ? html`<span class="pgrp"
            ><button type="button" class="ghost" data-page="first" ${p === 1 ? raw('disabled') : ''} aria-label="First page">«</button>
            <button type="button" class="ghost" data-page="prev" ${p === 1 ? raw('disabled') : ''}>‹ Previous</button></span
          >
          <span class="pageof" tabindex="-1">Page ${p} of ${pages}</span>
          <span class="pgrp"
            ><button type="button" class="ghost" data-page="next" ${p === pages ? raw('disabled') : ''}>Next ›</button>
            <button type="button" class="ghost" data-page="last" ${p === pages ? raw('disabled') : ''} aria-label="Last page">»</button></span
          >`
      : '',
  );
  syncSelection();
}

function selectedRows() {
  return (S.result?.results ?? []).filter((r) => S.ui.selected.has(rowKey(r)));
}

/** Reflect the selection in the checkboxes, the select-all box, the note and the toolbar, without re-rendering rows. */
function syncSelection() {
  if (!V) return;
  const sel = S.ui.selected;
  for (const tr of $$('#tbody tr[data-key]', V.el)) {
    const on = sel.has(tr.dataset.key);
    tr.classList.toggle('selected', on);
    const cb = tr.querySelector('input[data-sel]');
    if (cb) cb.checked = on;
  }
  const page = pageRows();
  const onPage = page.filter((r) => sel.has(rowKey(r))).length;
  const head = $('#selpage', V.el);
  if (head) {
    head.checked = page.length > 0 && onPage === page.length;
    head.indeterminate = onPage > 0 && onPage < page.length;
  }
  const vis = S.ui.visible.length;
  const allVisible = vis > 0 && S.ui.visible.every((r) => sel.has(rowKey(r)));
  const note = $('#selnote', V.el);
  if (note) {
    if (allVisible && vis > page.length) {
      note.hidden = false;
      setHTML(note, html`All ${num(vis)} rows are selected. <button type="button" class="link" data-selnone>Clear the selection</button>`);
    } else if (page.length && onPage === page.length && vis > page.length) {
      note.hidden = false;
      setHTML(note, html`All ${num(page.length)} rows on this page are selected. <button type="button" class="link" data-selall>Select all ${num(vis)} rows</button>`);
    } else note.hidden = true;
  }
  setHTML($('#selcount', V.el), sel.size ? `${num(sel.size)} selected` : '');
  const rows = selectedRows();
  for (const b of $$('[data-action]', V.el)) {
    const a = resultActions().find((x) => x.id === b.dataset.action);
    if (!a || b.classList.contains('busy')) continue;
    const enabled = a.enabled ? guard(`result action ${a.id} enabled()`, () => !!a.enabled(S.result, rows), false) : true;
    b.disabled = !enabled;
    if (BULK_ACTIONS.has(a.id)) b.hidden = !enabled;
    if (typeof a.label === 'function') b.textContent = String(guard(`result action ${a.id} label()`, () => a.label(S.result, rows), a.id));
  }
  fitActions();
  store.set('selection', rows);
  emit('selection', rows);
}

function setSelected(keys, on) {
  for (const k of keys) {
    if (on) S.ui.selected.add(k);
    else S.ui.selected.delete(k);
  }
  syncSelection();
}

/** "Clear filters" in the toolbar shows only while a filter control holds a value. */
function syncClearFilters(host) {
  const clear = $('.filters [data-clear-filters]', host);
  if (clear) clear.hidden = !($$('select[data-filter]', host).some((s) => s.value) || $('input[data-filter="minUsd"]', host)?.value.trim());
}

function setFilter(patch) {
  Object.assign(S.ui.filter, patch);
  S.ui.selected.clear();
  S.ui.page = 1;
  S.ui.visible = computeVisible();
  renderBody();
  // the row count under the table is not a live region: say what the filter did
  const all = S.result?.results?.length ?? 0;
  announce(S.ui.visible.length < all ? `${num(S.ui.visible.length)} of ${num(all)} rows match the filters.` : `All ${num(all)} rows shown.`);
}

function openRow(key) {
  const i = key.indexOf(':');
  openContract(Number(key.slice(0, i)), key.slice(i + 1));
}

/**
 * The result actions stay on one line: those that do not fit go, in their order, under "More" at its end (a wrapped
 * line would leave a button alone under the others). Runs when the line is drawn or resized and when a label changes.
 */
function fitActions() {
  const row = V && $('[data-tactions]', V.el);
  const more = row && $('[data-moremenu]', row);
  if (!more) return;
  const menu = $('.menu', more);
  const ids = resultActions().map((a) => a.id);
  const buttons = $$('[data-action]', row).sort((x, y) => ids.indexOf(x.dataset.action) - ids.indexOf(y.dataset.action));
  // Moving the focused button out of the document and back drops focus to the page: move only what is out of place,
  // and put focus back where it was (or on "More" when its button went under the closed menu).
  const active = row.contains(document.activeElement) ? document.activeElement : null;
  const inMenu = !!active && more.contains(active);
  let next = more;
  for (const b of [...buttons].reverse()) {
    if (b.parentElement !== row || b.nextElementSibling !== next) row.insertBefore(b, next);
    next = b;
  }
  more.hidden = true;
  if (row.scrollWidth <= row.clientWidth + 1) more.open = false;
  else {
    more.hidden = false;
    const shown = buttons.filter((b) => !b.hidden);
    while (row.scrollWidth > row.clientWidth + 1 && shown.length) menu.prepend(shown.pop());
    if (!$('.menu > [data-action]:not([hidden])', more)) {
      more.hidden = true;
      more.open = false;
    }
    // The menu opens under its button, toward the side with room.
    const r = row.getBoundingClientRect();
    const m = more.getBoundingClientRect();
    more.classList.toggle('end', m.left + m.width / 2 > r.left + r.width / 2);
  }
  if (active?.isConnected) {
    // (a hidden "More" keeps focus until the next frame, so this asks where focus should be, not whether it was lost)
    const closed = active.closest('[data-moremenu]:not([open])');
    const to = !closed ? active : closed.hidden ? buttons.filter((b) => !b.hidden && b.parentElement === row).pop() : $('summary', closed);
    if (to && to !== document.activeElement) to.focus({ preventScroll: true });
  }
  // Focus that was in the open menu and is now on a button of the line (a wider window) closes it, as focus leaving it
  // does: left open, it covers the table header with focus outside it.
  if (inMenu && more.open && !more.contains(active)) more.open = false;
}

/** Focus an action's button, or "More" when the button is in the closed menu. */
function focusAction(id) {
  const b = V && $(`[data-action="${CSS.escape(id)}"]`, V.el);
  const menu = b?.closest('[data-moremenu]');
  (menu && !menu.open ? $('summary', menu) : b)?.focus({ preventScroll: true });
}

async function runAction(b) {
  const a = resultActions().find((x) => x.id === b.dataset.action);
  if (!a || !S.result || b.classList.contains('busy') || b.disabled) return;
  // Busy, not disabled: a dialog the action opens returns focus to its opener when it closes, and a disabled
  // opener would drop it to the page instead.
  b.closest('[data-moremenu]')?.removeAttribute('open'); // a menu item closes its menu
  b.classList.add('busy');
  b.setAttribute('aria-disabled', 'true');
  try {
    await a.run(S.result, selectedRows());
  } catch (e) {
    console.error(`Blast Radius: result action ${a.id} failed:`, e);
    toast(e?.message ?? String(e), { kind: 'error' });
  } finally {
    b.classList.remove('busy');
    b.removeAttribute('aria-disabled');
    // Redraw the rows: badges and columns may depend on what the action changed. The selection is kept.
    if (V && S.result) renderBody();
    else syncSelection();
    // Focus lost to the page (the action's dialog closed, or the toolbar was redrawn): back to the action's button.
    const lost = !document.activeElement || document.activeElement === document.body;
    if (lost && V) focusAction(a.id);
  }
}

function wireResults(host) {
  let minTimer = null;
  host.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t || !V || !S.result) return;
    if (t.closest('[data-copyhash]')) return copyAndToast(S.result.commitment?.listHash ?? '', 'List hash copied');
    if (t.closest('[data-sharelink]')) return copyAndToast(`${location.origin}${location.pathname}${shareHash()}`, 'Share link copied: opening it reruns this search');
    const sortBtn = t.closest('button[data-sort]');
    if (sortBtn) {
      const id = sortBtn.dataset.sort;
      const col = resultColumns().find((c) => c.id === id);
      S.ui.sort = S.ui.sort.key === id ? { key: id, dir: S.ui.sort.dir === 'asc' ? 'desc' : 'asc' } : { key: id, dir: col?.defaultDir ?? 'asc' };
      S.ui.page = 1;
      S.ui.visible = computeVisible();
      renderHead();
      renderBody();
      $(`button[data-sort="${CSS.escape(id)}"]`, host)?.focus();
      announce(tableSentence());
      return;
    }
    const pageBtn = t.closest('button[data-page]');
    if (pageBtn) {
      const which = pageBtn.dataset.page;
      const pages = Math.max(1, Math.ceil(S.ui.visible.length / PAGE_SIZE));
      const to = { first: 1, prev: S.ui.page - 1, next: S.ui.page + 1, last: pages }[which];
      S.ui.page = Math.min(Math.max(1, to), pages);
      renderBody();
      $('.restable', host)?.scrollIntoView({ block: 'start' });
      // The pager was redrawn: keep focus on the same control (or on the page number when it is disabled now).
      const same = $(`#pager [data-page="${CSS.escape(which)}"]`, host);
      (same && !same.disabled ? same : $('#pager .pageof', host))?.focus({ preventScroll: true });
      announce(tableSentence());
      return;
    }
    const act = t.closest('button[data-action]');
    if (act) return runAction(act);
    if (t.closest('[data-clear-filters]')) {
      for (const s of $$('select[data-filter]', host)) s.value = '';
      const mi = $('input[data-filter="minUsd"]', host);
      if (mi) {
        mi.value = '';
        mi.removeAttribute('aria-invalid');
      }
      clearTimeout(minTimer);
      setFilter({ chain: '', match: '', minUsd: 0, minText: '' });
      syncClearFilters(host);
      $('[data-filter]', host)?.focus(); // the button pressed is hidden now (or gone, with the "no row matches" line)
      return;
    }
    // The selection note is redrawn: move focus to what replaced the button that was pressed.
    if (t.closest('[data-selall]')) {
      setSelected(S.ui.visible.map(rowKey), true);
      return ($('#selnote [data-selnone]', host) ?? $('#selpage', host))?.focus();
    }
    if (t.closest('[data-selnone]')) {
      setSelected([...S.ui.selected], false);
      return $('#selpage', host)?.focus();
    }
    const selCell = t.closest('td.sel');
    if (selCell) {
      if (t.matches('input')) return;
      const cb = selCell.querySelector('input[data-sel]');
      if (cb) setSelected([cb.dataset.sel], !cb.checked);
      return;
    }
    const tr = t.closest('#tbody tr[data-key]');
    if (tr && !t.closest('a, button, input, select, label')) openRow(tr.dataset.key);
  });
  host.addEventListener('change', (e) => {
    const t = e.target;
    if (!S.result) return;
    if (t.matches('input[data-sel]')) return setSelected([t.dataset.sel], t.checked);
    if (t.id === 'selpage') return setSelected(pageRows().map(rowKey), t.checked);
    if (t.matches('select[data-filter]')) {
      setFilter({ [t.dataset.filter]: t.value });
      return syncClearFilters(host);
    }
  });
  host.addEventListener('input', (e) => {
    const t = e.target;
    if (!t.matches('input[data-filter="minUsd"]')) return;
    S.ui.filter.minText = t.value;
    syncClearFilters(host);
    clearTimeout(minTimer);
    minTimer = setTimeout(() => {
      const v = t.value.trim() ? parseUsd(t.value) : 0;
      if (v === null) {
        t.setAttribute('aria-invalid', 'true');
        // One more digit would make it a number ("$" or "2."): it is still being typed, say nothing yet.
        if (parseUsd(`${t.value}0`) !== null) return;
        return announce('Min value not understood: use a number such as 10k or 2.5M.');
      }
      t.removeAttribute('aria-invalid');
      setFilter({ minUsd: v });
    }, 250);
  });
  // Keyboard focus leaving the open "More" menu (Tab past its last item) closes it, as Escape and a click outside do:
  // open, it covers the table header's next focus stops. Focus dropped to nowhere (relatedTarget null: Safari blurs a
  // pressed button, fitActions moves nodes) leaves it open.
  host.addEventListener('focusout', (e) => {
    const m = e.target instanceof Element ? e.target.closest('[data-moremenu][open]') : null;
    if (m && e.relatedTarget instanceof Node && !m.contains(e.relatedTarget)) m.open = false;
  });
  host.addEventListener('keydown', (e) => {
    const t = e.target;
    const menu = e.key === 'Escape' && t instanceof Element ? t.closest('[data-moremenu][open]') : null;
    if (menu) {
      menu.open = false;
      return $('summary', menu).focus();
    }
    if (!(t instanceof HTMLElement) || !t.matches('#tbody tr[data-key]')) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      openRow(t.dataset.key);
    } else if (e.key === ' ') {
      e.preventDefault();
      setSelected([t.dataset.key], !S.ui.selected.has(t.dataset.key));
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      (e.key === 'ArrowDown' ? t.nextElementSibling : t.previousElementSibling)?.focus();
    }
  });
}
