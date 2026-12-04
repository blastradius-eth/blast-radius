// ops: the API and data page (#/api) of Blast Radius.
//   #/api          Endpoints: this server's OpenAPI document, grouped by tag (core, then each feature), with
//                  parameters, request and response schemas as trees, and copyable curl examples that read the token
//                  from $BLAST_API_TOKEN (a placeholder: this page never shows a real token). ?q= filters.
//   #/api/data     CC0 dataset exports: start one (valuations and addresses added by hand are opt-in), follow its job,
//                  list exports with sizes and sha256, download. A visitor without a token on an instance that publishes
//                  its dataset (BLAST_OPS_PUBLIC_EXPORTS=1) sees only the publishable exports, and no form.
//   #/api/doctor   The doctor's health report (admin token when the server sets one).
// Everything shown comes from the API and is escaped by html``; only same-origin download links are built here,
// from ids and file names checked against strict patterns. Each tab's listeners on the long-lived #ops-panel are
// removed with that render (an AbortSignal), so switching tabs never stacks them.

import { $, $$, addStylesheet, api, chainBadge, chains, copyAndToast, dateTime, every, html, num, plural, registerView, relTime, replaceRoute, setHTML, store, toast } from '../lib.js';

addStylesheet(new URL('./ops.css', import.meta.url));

const TABS = ['endpoints', 'data', 'doctor'];
const TAB_LABELS = { endpoints: 'Endpoints', data: 'Data exports', doctor: 'Doctor' };
const EXPORT_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const EXPORT_FILE = /^(?:(?:contracts|features|files|deployments|valuations)\.(?:jsonl|csv)\.gz|manifest\.json|SHA256SUMS|LICENSE|README\.md)$/;
const METHOD_ORDER = { get: 0, post: 1, put: 2, patch: 3, delete: 4 };
const CC0_URL = 'https://creativecommons.org/publicdomain/zero/1.0/';

registerView({ id: 'api', title: 'API and data', nav: 'API', order: 80, group: 'data', icon: 'terminal', render });

/* ------------------------------------------------------------------ helpers */

const bytes = (n) => {
  const v = Number(n) || 0;
  if (v >= 1 << 30) return `${(v / (1 << 30)).toFixed(1)} GiB`;
  if (v >= 1 << 20) return `${(v / (1 << 20)).toFixed(1)} MiB`;
  if (v >= 1 << 10) return `${(v / (1 << 10)).toFixed(1)} KiB`;
  return `${v} B`;
};
const errMsg = (e) => (e && e.message ? e.message : String(e));
/**
 * Mark a button busy while its work runs, without disabling it: a disabled button drops keyboard focus to the page
 * (the core's result actions do the same). Its handler ignores it while busy.
 */
function setBusy(b, on) {
  b.classList.toggle('busy', on);
  if (on) b.setAttribute('aria-disabled', 'true');
  else b.removeAttribute('aria-disabled');
}
const isBusy = (b) => b?.getAttribute('aria-disabled') === 'true';
/** Server text used mid-sentence elsewhere, shown on its own: capitalised. */
const sentence = (s) => (typeof s === 'string' && s ? `${s.charAt(0).toUpperCase()}${s.slice(1)}` : '');
/** A path with a line-break opportunity after every '/', so narrow screens wrap at segments, not mid-word. */
const pathHtml = (p) =>
  String(p)
    .split('/')
    .map((seg, i) => (i ? html`/<wbr>${seg}` : html`${seg}`));
const downloadHref = (id, file) => (EXPORT_ID.test(String(id)) && EXPORT_FILE.test(String(file)) ? `/api/ops/exports/${id}/${file}` : null);
/** A string safe inside single quotes in a POSIX shell. */
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

let specCache = null;
async function loadSpec(force = false) {
  if (!force && specCache && Date.now() - specCache.at < 60_000) return specCache.doc;
  const doc = await api('/api/ops/openapi.json');
  if (!doc || typeof doc !== 'object' || typeof doc.paths !== 'object') throw new Error('The server returned no OpenAPI document.');
  specCache = { doc, at: Date.now() };
  return doc;
}

/* ------------------------------------------------------------------ the view */

/**
 * A visitor without a token on a server that needs one (the app could not load GET /api/features): only the public
 * dataset is open to them, so #/api starts on the Data tab.
 */
const signedOut = () => store.get('health')?.authRequired === true && !store.get('features');

async function render(el, params) {
  const tab = TABS.includes(params.rest[0]) ? params.rest[0] : signedOut() ? 'data' : 'endpoints';
  const state = { el, tab, filter: params.query.get('q') ?? '', stops: new Set(), token: 0 };
  setHTML(
    el,
    html`<h1 class="page-title">API and data</h1>
      <p class="lede">
        Everything this app does goes through its HTTP API, described here as OpenAPI 3.1 and generated from the routes the server has right now, features
        included. The index itself can be exported as an open dataset under CC0.
      </p>
      <div class="tabs ops-tabs" role="tablist" aria-label="API and data sections">
        ${TABS.map(
          (t) =>
            html`<button type="button" class="tab ${t === tab ? 'active' : ''}" role="tab" id="ops-tab-${t}" data-tab="${t}" aria-controls="ops-panel" aria-selected="${t === tab ? 'true' : 'false'}" tabindex="${t === tab ? '0' : '-1'}">${TAB_LABELS[t]}</button>`,
        )}
      </div>
      <div id="ops-panel" class="ops-panel" role="tabpanel" aria-labelledby="ops-tab-${tab}"></div>`,
  );
  const tablist = $('.ops-tabs', el);
  tablist.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button[data-tab]') : null;
    if (b) selectTab(state, b.dataset.tab, true);
  });
  tablist.addEventListener('keydown', (e) => {
    const i = TABS.indexOf(state.tab);
    const next = { ArrowRight: TABS[(i + 1) % TABS.length], ArrowLeft: TABS[(i + TABS.length - 1) % TABS.length], Home: TABS[0], End: TABS[TABS.length - 1] }[e.key];
    if (!next) return;
    e.preventDefault();
    selectTab(state, next, true);
  });
  await showTab(state);
  return () => stopAll(state);
}

function stopAll(state) {
  for (const stop of state.stops) stop();
  state.stops.clear();
  state.token++;
}

function selectTab(state, tab, focus) {
  if (!TABS.includes(tab) || tab === state.tab) {
    if (focus) $(`#ops-tab-${tab}`, state.el)?.focus();
    return;
  }
  state.tab = tab;
  for (const b of $$('.ops-tabs [data-tab]', state.el)) {
    const on = b.dataset.tab === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  }
  $('#ops-panel', state.el)?.setAttribute('aria-labelledby', `ops-tab-${tab}`);
  if (focus) $(`#ops-tab-${tab}`, state.el)?.focus();
  replaceRoute(tab === 'endpoints' ? (state.filter ? `#/api?q=${encodeURIComponent(state.filter)}` : '#/api') : `#/api/${tab}`);
  void showTab(state);
}

async function showTab(state) {
  stopAll(state);
  const panel = $('#ops-panel', state.el);
  if (!panel) return;
  const token = state.token;
  // #ops-panel outlives its renders, so every listener a render adds to it goes with this render: stopAll() (the next
  // tab, or leaving the view) aborts the signal and removes them all. Without it each tab switch would add another set
  // (one click would then arm and confirm a delete at once).
  const ac = new AbortController();
  state.stops.add(() => ac.abort());
  const r = { state, panel, token, signal: ac.signal };
  if (state.tab === 'data') return renderData(r);
  if (state.tab === 'doctor') return renderDoctor(r);
  return renderEndpoints(r);
}

const live = (state, panel, token) => token === state.token && panel.isConnected;

/* ------------------------------------------------------------------ endpoints */

function operations(doc) {
  const out = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    if (!item || typeof item !== 'object') continue;
    for (const [m, op] of Object.entries(item)) {
      if (!(m in METHOD_ORDER) || !op || typeof op !== 'object') continue;
      const tag = Array.isArray(op.tags) && typeof op.tags[0] === 'string' ? op.tags[0] : 'other';
      out.push({ key: `${m} ${path}`, method: m, path, op, tag });
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : METHOD_ORDER[a.method] - METHOD_ORDER[b.method]));
}

function groupsOf(doc, ops) {
  const declared = Array.isArray(doc.tags) ? doc.tags.filter((t) => t && typeof t.name === 'string') : [];
  const names = [...declared.map((t) => t.name), ...ops.map((o) => o.tag).filter((t) => !declared.some((d) => d.name === t))];
  return [...new Set(names)]
    .map((name) => ({ name, description: declared.find((t) => t.name === name)?.description ?? '', ops: ops.filter((o) => o.tag === name) }))
    .filter((g) => g.ops.length);
}

const isPublicOp = (op) => Array.isArray(op.security) && op.security.length === 0;

function searchText(o) {
  const op = o.op;
  return [o.method, o.path, o.tag, op.summary, op.description, op['x-blast-owner'], ...(op.parameters ?? []).map((p) => p?.name)]
    .filter((x) => typeof x === 'string')
    .join(' ')
    .toLowerCase();
}

function flags(op) {
  return html`${isPublicOp(op) ? html`<span class="badge ok" title="Answers without a token">public</span>` : ''}${op['x-blast-write'] ? html`<span class="badge warn" title="Write route: needs the admin token when the server sets one">admin</span>` : ''}${op['x-blast-rate-limit']?.requests
    ? html`<span class="badge" title="Rate limit per client IP">${op['x-blast-rate-limit'].requests}/min</span>`
    : ''}`;
}

async function renderEndpoints({ state, panel, token, signal }) {
  setHTML(panel, html`<p class="muted"><span class="spinner"></span>Loading the API description…</p>`);
  let doc;
  try {
    doc = await loadSpec();
  } catch (e) {
    if (live(state, panel, token)) setHTML(panel, html`<div class="err">${errMsg(e)}</div>`);
    return;
  }
  if (!live(state, panel, token)) return;
  const ops = operations(doc);
  const groups = groupsOf(doc, ops);
  const unmapped = Array.isArray(doc['x-blast-unmapped-routes']) ? doc['x-blast-unmapped-routes'] : [];
  const server = doc['x-blast-server'] ?? {};
  setHTML(
    panel,
    html`<div class="ops-toolbar">
        <label class="ops-filter"><span class="sr-only">Filter endpoints</span
          ><input type="search" id="ops-q" placeholder="Filter by path, method, summary or feature" autocomplete="off" spellcheck="false" value="${state.filter}" /></label>
        <span class="faint" id="ops-count" aria-live="polite"></span>
        <span class="ops-spacer"></span>
        <button type="button" class="ghost" id="ops-toggle-all">Expand all</button>
        <a class="ghost" href="/api/ops/openapi.json" download="blast-radius-openapi.json">Download openapi.json</a>
      </div>
      <p class="hint">
        OpenAPI ${doc.openapi} · API version ${doc.info?.version ?? '?'} · ${plural(ops.length, 'operation')} in ${plural(groups.length, 'group')}.
        ${server.authRequired ? 'This server needs a token for the API.' : 'This server answers without a token (loopback).'}
        ${server.adminRequired ? 'Write routes need the admin token.' : ''} Curl examples read the token from
        <code>$BLAST_API_TOKEN</code>${server.adminRequired ? html` (write routes: <code>$BLAST_ADMIN_TOKEN</code>)` : ''}: set it in your shell; this page never
        shows a real token.
      </p>
      <div id="ops-groups">
        ${groups.map(
          (g) => html`<section class="ops-group" data-tag="${g.name}" aria-labelledby="ops-g-${g.name}">
            <h2 class="ops-gtitle" id="ops-g-${g.name}">${g.name}<span class="badge ops-gcount" data-total="${g.ops.length}">${g.ops.length}</span><span class="faint ops-gdesc">${g.description}</span></h2>
            <div class="ops-list">
              ${g.ops.map(
                (o) => html`<details class="ops-ep" data-key="${o.key}" data-search="${searchText(o)}">
                  <summary>
                    <span class="ops-m ${o.method}">${o.method.toUpperCase()}</span><code class="ops-path">${pathHtml(o.path)}</code><span class="ops-sum">${o.op.summary ?? ''}</span
                    ><span class="ops-flags">${flags(o.op)}</span>
                  </summary>
                  <div class="ops-body" data-body></div>
                </details>`,
              )}
            </div>
          </section>`,
        )}
        ${unmapped.length
          ? html`<section class="ops-group" data-tag="patterns">
              <h2 class="ops-gtitle">Routes documented by their pattern<span class="badge">${unmapped.length}</span></h2>
              <p class="hint">These route regexes cannot be written as an OpenAPI path template; the server matches them as shown.</p>
              <table class="simple ops-params">
                <thead><tr><th>Method</th><th>Pattern</th><th>Owner</th><th>Summary</th></tr></thead>
                <tbody>
                  ${unmapped.map((u) => html`<tr><td><span class="ops-m ${String(u.method).toLowerCase()}">${u.method}</span></td><td><code>${u.pattern}</code></td><td>${u['x-blast-owner'] ?? ''}</td><td>${u.summary ?? ''}</td></tr>`)}
                </tbody>
              </table>
            </section>`
          : ''}
      </div>
      <p class="muted ops-none" id="ops-none" hidden>No endpoint matches the filter.</p>`,
  );

  const byKey = new Map(ops.map((o) => [o.key, o]));
  const q = $('#ops-q', panel);
  const filter = () => applyFilter(panel, q.value);
  let t = null;
  q.addEventListener('input', () => {
    filter();
    clearTimeout(t);
    t = setTimeout(() => {
      state.filter = q.value.trim().slice(0, 100);
      if (state.tab === 'endpoints') replaceRoute(state.filter ? `#/api?q=${encodeURIComponent(state.filter)}` : '#/api');
    }, 300);
  });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && q.value) {
      e.preventDefault();
      e.stopPropagation();
      q.value = '';
      q.dispatchEvent(new Event('input'));
    }
  });
  state.stops.add(() => clearTimeout(t));
  filter();

  // Bodies are rendered the first time an endpoint is opened ('toggle' does not bubble: listen in the capture phase).
  panel.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.open || !d.classList.contains('ops-ep')) return;
      const body = d.querySelector('[data-body]');
      if (!body || body.dataset.filled) return;
      body.dataset.filled = '1';
      const o = byKey.get(d.dataset.key);
      if (o) setHTML(body, endpointBody(o, doc));
    },
    { capture: true, signal },
  );
  panel.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || !(e.target instanceof Element)) return;
      const d = e.target.closest('details.ops-ep[open]');
      if (!d) return;
      e.preventDefault();
      e.stopPropagation();
      d.open = false;
      d.querySelector('summary')?.focus();
    },
    { signal },
  );
  panel.addEventListener(
    'click',
    async (e) => {
      const b = e.target instanceof Element ? e.target.closest('button') : null;
      if (!b) return;
      if (b.id === 'ops-toggle-all') {
        const all = $$('details.ops-ep', panel).filter((d) => !d.hidden);
        const open = all.some((d) => !d.open);
        for (const d of all) d.open = open;
        b.textContent = open ? 'Collapse all' : 'Expand all';
      } else if (b.matches('[data-copy-curl]')) {
        const code = b.closest('.ops-curl')?.querySelector('code');
        if (code) await copyAndToast(code.textContent ?? '', 'curl command copied');
      }
    },
    { signal },
  );
}

function applyFilter(panel, value) {
  const terms = String(value ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  let shown = 0;
  const eps = $$('details.ops-ep', panel);
  for (const d of eps) {
    const ok = terms.every((t) => (d.dataset.search ?? '').includes(t));
    d.hidden = !ok;
    if (ok) shown++;
  }
  for (const g of $$('.ops-group', panel)) {
    if (g.dataset.tag === 'patterns') continue;
    const visible = $$('details.ops-ep', g).filter((d) => !d.hidden).length;
    g.hidden = !visible;
    const badge = g.querySelector('.ops-gcount');
    if (badge) badge.textContent = terms.length ? `${visible}/${badge.dataset.total}` : badge.dataset.total;
  }
  const count = $('#ops-count', panel);
  if (count) count.textContent = terms.length ? `${shown} of ${eps.length}` : `${eps.length} operations`;
  const none = $('#ops-none', panel);
  if (none) none.hidden = shown > 0;
}

/* ------------------------------------------------------------------ one endpoint */

function resolveRef(doc, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  let cur = doc;
  for (const raw of ref.slice(2).split('/')) {
    const k = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, k)) return null;
    cur = cur[k];
  }
  return cur && typeof cur === 'object' ? cur : null;
}
const refName = (ref) => String(ref).split('/').pop();

function typeLabel(s, doc) {
  if (!s || typeof s !== 'object') return 'any';
  if (s.$ref) return refName(s.$ref);
  if (s.const !== undefined) return JSON.stringify(s.const);
  const t = Array.isArray(s.type) ? s.type.join(' | ') : s.type;
  if (t === 'array' || (Array.isArray(s.type) && s.type.includes('array'))) {
    const it = s.items;
    return `array of ${it ? typeLabel(it, doc) : 'any'}${Array.isArray(s.type) && s.type.includes('null') ? ' | null' : ''}`;
  }
  if (t) return t;
  for (const k of ['oneOf', 'anyOf']) if (Array.isArray(s[k])) return s[k].map((x) => typeLabel(x, doc)).join(' | ');
  if (Array.isArray(s.allOf)) return s.allOf.map((x) => typeLabel(x, doc)).join(' & ');
  if (s.properties) return 'object';
  return 'any';
}

function facts(s) {
  const out = [];
  if (Array.isArray(s.enum)) out.push(`one of ${s.enum.map((v) => JSON.stringify(v)).join(', ')}`);
  if (s.items && Array.isArray(s.items.enum)) out.push(`items one of ${s.items.enum.map((v) => JSON.stringify(v)).join(', ')}`);
  if (typeof s.pattern === 'string') out.push(`pattern ${s.pattern}`);
  if (s.format) out.push(`format ${s.format}`);
  for (const [k, label] of [
    ['minimum', 'min'],
    ['maximum', 'max'],
    ['minLength', 'min length'],
    ['maxLength', 'max length'],
    ['minItems', 'min items'],
    ['maxItems', 'max items'],
  ])
    if (typeof s[k] === 'number') out.push(`${label} ${s[k]}`);
  if (s.default !== undefined) out.push(`default ${JSON.stringify(s.default)}`);
  return out.length ? html` <span class="ops-facts">${out.join(' · ')}</span>` : '';
}

const MAX_DEPTH = 5;

/** One schema node as a list item: name, type, required, description, constraints, then its members. */
function schemaNode(doc, name, s, { required = false, depth = 0, seen = new Set() } = {}) {
  let node = s && typeof s === 'object' ? s : {};
  let label = typeLabel(node, doc);
  let refSeen = false;
  const nextSeen = new Set(seen);
  if (node.$ref) {
    const target = resolveRef(doc, node.$ref);
    refSeen = seen.has(node.$ref);
    nextSeen.add(node.$ref);
    const { $ref: _r, ...rest } = node;
    node = target ? { ...target, ...rest } : rest;
    label = refName(s.$ref);
  }
  const desc = typeof node.description === 'string' ? node.description : '';
  const kids = [];
  if (!refSeen && depth < MAX_DEPTH) {
    const sub = { depth: depth + 1, seen: nextSeen };
    const props = node.properties && typeof node.properties === 'object' ? node.properties : null;
    const req = Array.isArray(node.required) ? node.required : [];
    if (props) for (const [k, v] of Object.entries(props)) kids.push(schemaNode(doc, k, v, { ...sub, required: req.includes(k) }));
    if (node.items && typeof node.items === 'object') {
      const it = node.items.$ref ? resolveRef(doc, node.items.$ref) : node.items;
      if (it && (it.properties || it.allOf || it.anyOf || it.oneOf)) kids.push(schemaNode(doc, '[ ]', node.items, sub));
    }
    if (node.additionalProperties && typeof node.additionalProperties === 'object' && Object.keys(node.additionalProperties).length)
      kids.push(schemaNode(doc, '{key}', node.additionalProperties, sub));
    for (const k of ['allOf', 'anyOf', 'oneOf'])
      if (Array.isArray(node[k]) && node[k].some((m) => m && (m.$ref || m.properties)))
        node[k].forEach((m, i) => kids.push(schemaNode(doc, `${k === 'allOf' ? 'all of' : 'one of'} ${i + 1}`, m, sub)));
  }
  return html`<li>
    ${name !== null ? html`<code class="ops-prop">${name}</code> ` : ''}<span class="ops-type">${label}</span>${required ? html` <span class="ops-req">required</span>` : ''}${desc
      ? html` <span class="ops-pdesc">${desc}</span>`
      : ''}${facts(node)}${refSeen ? html` <span class="faint">(shown above)</span>` : ''}${kids.length ? html`<ul>${kids}</ul>` : ''}
  </li>`;
}

const schemaTree = (doc, s) => html`<ul class="ops-schema">${schemaNode(doc, null, s)}</ul>`;

/** An example value for a schema: its example(s), else a small object of its required fields. */
function exampleFor(doc, s, depth = 0) {
  if (!s || typeof s !== 'object' || depth > 4) return undefined;
  if (s.$ref) return exampleFor(doc, resolveRef(doc, s.$ref), depth + 1);
  if (Array.isArray(s.examples) && s.examples.length) return s.examples[0];
  if (s.example !== undefined) return s.example;
  if (s.default !== undefined) return s.default;
  if (Array.isArray(s.allOf)) return Object.assign({}, ...s.allOf.map((x) => exampleFor(doc, x, depth + 1)).filter((x) => x && typeof x === 'object'));
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  const t = Array.isArray(s.type) ? s.type[0] : s.type;
  if (t === 'object' || s.properties) {
    const out = {};
    for (const k of Array.isArray(s.required) ? s.required : []) {
      const v = exampleFor(doc, s.properties?.[k], depth + 1);
      out[k] = v === undefined ? `<${k}>` : v;
    }
    return out;
  }
  if (t === 'array') return [];
  if (t === 'integer' || t === 'number') return 0;
  if (t === 'boolean') return false;
  if (t === 'string') return '';
  return undefined;
}

function curlFor(o, doc) {
  const op = o.op;
  const server = doc['x-blast-server'] ?? {};
  const params = Array.isArray(op.parameters) ? op.parameters : [];
  let path = o.path;
  for (const p of params.filter((x) => x?.in === 'path')) {
    const v = p.example !== undefined ? encodeURIComponent(String(p.example)) : `<${p.name}>`;
    path = path.split(`{${p.name}}`).join(v);
  }
  const query = params
    .filter((x) => x?.in === 'query' && x.required)
    .map((p) => `${encodeURIComponent(p.name)}=${p.example !== undefined ? encodeURIComponent(String(p.example)) : `<${p.name}>`}`);
  const url = `${location.origin}${path}${query.length ? `?${query.join('&')}` : ''}`;
  const parts = ['curl -sS'];
  if (o.method !== 'get') parts.push(`-X ${o.method.toUpperCase()}`);
  if (!isPublicOp(op)) parts.push(`-H "Authorization: Bearer ${op['x-blast-write'] && server.adminRequired ? '$BLAST_ADMIN_TOKEN' : '$BLAST_API_TOKEN'}"`);
  const body = op.requestBody?.content?.['application/json']?.schema;
  if (body) {
    const ex = exampleFor(doc, body);
    parts.push(`-H 'content-type: application/json'`, `--data ${shq(JSON.stringify(ex ?? {}))}`);
  }
  const ok = op.responses?.['200']?.content ?? {};
  if (ok['application/gzip'] || /\/exports\/\{exportId\}\/\{file\}$/.test(o.path)) parts.push('-OJ');
  parts.push(shq(url));
  return parts.join(' \\\n  ');
}

function endpointBody(o, doc) {
  const op = o.op;
  const params = Array.isArray(op.parameters) ? op.parameters.filter((p) => p && typeof p === 'object') : [];
  const bodyContent = op.requestBody?.content ?? {};
  const bodyType = Object.keys(bodyContent)[0];
  const responses = Object.entries(op.responses ?? {}).filter(([, r]) => r && typeof r === 'object');
  const rate = op['x-blast-rate-limit'];
  const auth = isPublicOp(op) ? 'no token needed' : op['x-blast-write'] ? 'admin token (when the server sets BLAST_ADMIN_TOKEN)' : 'API token (when the server sets BLAST_API_TOKEN)';
  return html`
    ${op.summary ? html`<p class="ops-desc ops-lead">${op.summary}</p>` : ''}
    ${op.description ? html`<p class="ops-desc">${op.description}</p>` : ''}
    <dl class="ops-meta">
      <div><dt>Auth</dt><dd>${auth}</dd></div>
      ${rate?.requests ? html`<div><dt>Rate limit</dt><dd>${rate.requests} per minute per client IP</dd></div>` : ''}
      <div><dt>Owner</dt><dd><code>${op['x-blast-owner'] ?? o.tag}</code></dd></div>
      <div><dt>Pattern</dt><dd><code class="ops-pattern">${op['x-blast-pattern'] ?? ''}</code></dd></div>
    </dl>
    ${params.length
      ? html`<h4>Parameters</h4>
          <div class="tablewrap">
            <table class="simple ops-params">
              <thead><tr><th>Name</th><th>In</th><th>Schema</th><th>Description</th></tr></thead>
              <tbody>
                ${params.map(
                  (p) => html`<tr>
                    <td><code>${p.name}</code>${p.required ? html` <span class="ops-req">required</span>` : ''}</td>
                    <td>${p.in}</td>
                    <td><span class="ops-type">${typeLabel(p.schema, doc)}</span>${p.schema ? facts(p.schema) : ''}</td>
                    <td>${p.description ?? ''}${p.example !== undefined ? html` <span class="faint">e.g. <code>${String(p.example)}</code></span>` : ''}</td>
                  </tr>`,
                )}
              </tbody>
            </table>
          </div>`
      : ''}
    ${bodyType
      ? html`<h4>Request body <span class="faint">${bodyType}${op.requestBody?.required ? ', required' : ''}</span></h4>
          ${schemaTree(doc, bodyContent[bodyType]?.schema)}`
      : ''}
    <h4>Responses</h4>
    <ul class="ops-responses">
      ${(() => {
        let shown = 0;
        return responses.map(([code, r]) => {
          const types = Object.keys(r.content ?? {});
          const schema = types.length ? r.content[types[0]]?.schema : null;
          const hasTree = /^2/.test(code) && schema && Object.keys(schema).length;
          // The first success schema is shown open; further ones (often the same) fold away.
          const tree = !hasTree ? '' : shown++ === 0 ? schemaTree(doc, schema) : html`<details class="ops-more"><summary>Schema</summary>${schemaTree(doc, schema)}</details>`;
          return html`<li>
            <span class="ops-code c${code[0]}">${code}</span> ${r.description ?? ''}${types.length ? html` <span class="faint">${types.join(', ')}</span>` : ''}
            ${tree}
          </li>`;
        });
      })()}
    </ul>
    <h4>Example</h4>
    <div class="ops-curl">
      <pre><code>${curlFor(o, doc)}</code></pre>
      <button type="button" class="ghost ops-copy" data-copy-curl>Copy</button>
    </div>`;
}

/* ------------------------------------------------------------------ data exports */

/** Tables a form box starts checked for: the server's default set (valuations are opt-in). */
const isDefaultTable = (t, listing) => (Array.isArray(listing.defaultTables) ? listing.defaultTables.includes(t.name) : t.default === true);
const SENSITIVE_LABELS = { valuations: 'valuations', 'manual-addresses': 'addresses added by hand', unknown: 'written before schema 2' };

async function renderData(r) {
  const { state, panel, token, signal } = r;
  setHTML(panel, html`<p class="muted"><span class="spinner"></span>Loading exports…</p>`);
  let listing;
  try {
    listing = await api('/api/ops/exports');
  } catch (e) {
    if (live(state, panel, token)) setHTML(panel, html`<div class="err">${errMsg(e)}</div>`);
    return;
  }
  if (!live(state, panel, token)) return;
  const tables = Array.isArray(listing.tables) ? listing.tables.filter((t) => t && typeof t.name === 'string') : [];
  const viewer = listing.viewer && typeof listing.viewer === 'object' ? listing.viewer : { anonymous: false, canStart: true };
  state.canManage = viewer.canStart !== false;
  const chainList = chains();
  const optIn = listing.optIn && typeof listing.optIn === 'object' ? listing.optIn : {};
  setHTML(
    panel,
    html`<div class="ops-data">
      ${state.canManage
        ? html`<section class="card ops-card">
            <h2>Export the index</h2>
            <p class="muted">
              Writes the public part of the index as gzip-compressed files, with a manifest (row counts, sha256 of every file, chain coverage), SHA256SUMS, the
              CC0 legal code and column docs. Never exported: source text, caches, jobs, stored query results, or any feature's tables (disclosure cases stay
              private).
            </p>
            <form id="ops-export-form" class="ops-form" novalidate>
              <fieldset>
                <legend>Format</legend>
                <label class="ops-check"><input type="radio" name="ops-format" value="jsonl" checked /> JSON Lines (exact values)</label>
                <label class="ops-check"><input type="radio" name="ops-format" value="csv" /> CSV (RFC 4180, spreadsheet-safe text)</label>
              </fieldset>
              <fieldset>
                <legend>Chains</legend>
                ${chainList.length
                  ? chainList.map(
                      (c) =>
                        html`<label class="ops-check"><input type="checkbox" name="ops-chain" value="${c.id}" ${c.indexed > 0 ? 'checked' : ''} /> ${chainBadge(c.id)} ${c.name}
                          <span class="faint">${num(c.indexed)}</span></label>`,
                    )
                  : html`<span class="faint">Chain list unavailable: every chain is exported.</span>`}
                <p class="hint">All checked, or none, exports every chain.</p>
              </fieldset>
              <fieldset>
                <legend>Tables</legend>
                ${tables.map(
                  (t) =>
                    html`<label class="ops-check" title="${t.description ?? ''}"
                      ><input type="checkbox" name="ops-table" value="${t.name}" ${isDefaultTable(t, listing) ? 'checked' : ''} /> ${t.name}${isDefaultTable(t, listing)
                        ? ''
                        : html` <span class="badge warn">opt-in</span>`}</label
                    >`,
                )}
                <p class="hint">
                  <b>valuations</b> are opt-in: they are a by-product of the queries this instance answered, and the block and the addresses valued together can
                  identify a private query. Leave them out unless every query here was public.
                </p>
              </fieldset>
              <fieldset>
                <legend>Addresses added by hand</legend>
                <label class="ops-check"><input type="checkbox" name="ops-manual" id="ops-manual" /> Include them</label>
                <p class="hint">${sentence(optIn['manual-addresses'] ?? 'addresses indexed on demand can show what was investigated.')}</p>
              </fieldset>
              <p class="hint">An export with valuations or addresses added by hand is never served without a token, even when this instance publishes exports.</p>
              <div class="row-actions"><button type="submit" class="primary" id="ops-export-go">Start export</button></div>
            </form>
            <div id="ops-job" class="ops-job" aria-live="polite"></div>
          </section>`
        : html`<section class="card ops-card">
            <h2>Open dataset</h2>
            <p class="muted">
              ${viewer.anonymous
                ? html`This instance publishes its index as an open dataset: download any export below without signing in. Exports that hold query-derived data are not
                    listed here.`
                : 'Starting and deleting exports needs the admin token (BLAST_ADMIN_TOKEN): sign in with it at /login. You can download every export below.'}
            </p>
          </section>`}
      <section class="ops-exports-wrap">
        <h2 class="ops-h2" id="ops-exports-title" tabindex="-1">Exports <span class="faint" id="ops-exports-count"></span></h2>
        <p class="sr-only" id="ops-exports-status" role="status" aria-live="polite"></p>
        <div id="ops-exports"></div>
        <p class="ops-license">
          <b>License.</b> Every export is dedicated to the public domain under
          <a href="${CC0_URL}" target="_blank" rel="noopener noreferrer">CC0 1.0 Universal</a>: anyone may copy, modify and redistribute it, for any purpose,
          without asking. The full legal code is the LICENSE file in each export. Check a download with <code>sha256sum -c SHA256SUMS</code>. Contract names, file
          paths, contacts and token symbols in the files are attacker-controlled text: treat them as untrusted when you load them.
        </p>
      </section>
    </div>`,
  );
  paintExports(state, panel, listing);
  const running = (listing.jobs ?? []).find((j) => j && (j.status === 'queued' || j.status === 'running'));
  if (running && state.canManage) followJob(r, running.id);

  const form = $('#ops-export-form', panel);
  form?.addEventListener(
    'submit',
    async (e) => {
      e.preventDefault();
      const go = $('#ops-export-go', panel);
      const format = form.querySelector('input[name="ops-format"]:checked')?.value === 'csv' ? 'csv' : 'jsonl';
      const chainBoxes = $$('input[name="ops-chain"]', form);
      const pickedChains = chainBoxes.filter((i) => i.checked).map((i) => Number(i.value));
      const tableBoxes = $$('input[name="ops-table"]', form);
      const pickedTables = tableBoxes.filter((i) => i.checked).map((i) => i.value);
      if (!pickedTables.length) {
        toast('Pick at least one table to export.', { kind: 'error' });
        return;
      }
      const body = { format };
      if (pickedChains.length && pickedChains.length < chainBoxes.length) body.chains = pickedChains;
      const defaults = tables.filter((t) => isDefaultTable(t, listing)).map((t) => t.name);
      if (pickedTables.length !== defaults.length || pickedTables.some((t) => !defaults.includes(t))) body.tables = pickedTables;
      if ($('#ops-manual', form)?.checked) body.includeManual = true;
      if (isBusy(go)) return;
      setBusy(go, true);
      try {
        const res = await api('/api/ops/exports', { method: 'POST', body });
        if (!live(state, panel, token)) return;
        toast(res.deduped ? 'The same export is already running.' : 'Export started.', { kind: 'ok' });
        followJob(r, res.job?.id);
      } catch (err) {
        if (live(state, panel, token)) setHTML($('#ops-job', panel), html`<div class="err">${errMsg(err)}</div>`);
      } finally {
        setBusy(go, false);
      }
    },
    { signal },
  );

  panel.addEventListener(
    'click',
    async (e) => {
      const b = e.target instanceof Element ? e.target.closest('button') : null;
      if (!b) return;
      if (b.matches('[data-copy-sha]')) return void (await copyAndToast(b.dataset.copySha ?? '', 'sha256 copied'));
      if (b.matches('[data-cancel-job]')) {
        if (isBusy(b)) return;
        setBusy(b, true);
        try {
          await api(`/api/jobs/${encodeURIComponent(b.dataset.cancelJob)}/cancel`, { method: 'POST' });
        } catch (err) {
          toast(errMsg(err), { kind: 'error' });
          setBusy(b, false);
        }
        return;
      }
      if (b.matches('[data-delete]')) await deleteExport(r, b);
    },
    { signal },
  );
}

/** Delete takes two presses: the first arms the button until focus leaves it (or 10 s), the second deletes. */
async function deleteExport(r, b) {
  const { state, panel, token } = r;
  const id = b.dataset.delete;
  if (!EXPORT_ID.test(String(id)) || isBusy(b)) return;
  if (b.dataset.armed !== '1') {
    b.dataset.armed = '1';
    b.textContent = 'Confirm delete';
    b.classList.add('ops-danger');
    b.setAttribute('aria-label', `Confirm: delete export ${id} for good`);
    let timer = null;
    const disarm = () => {
      clearTimeout(timer);
      b.removeEventListener('blur', disarm);
      state.stops.delete(disarm);
      if (!b.isConnected || isBusy(b)) return;
      b.dataset.armed = '';
      b.textContent = 'Delete';
      b.classList.remove('ops-danger');
      b.setAttribute('aria-label', `Delete export ${id}`);
    };
    timer = setTimeout(disarm, 10_000);
    b.addEventListener('blur', disarm);
    state.stops.add(disarm);
    return;
  }
  // Where focus goes once the card is gone: the export that takes its place in the list (the next one, else the
  // previous one), else the list's heading. Remembered by id, since the list is repainted.
  const ids = $$('.ops-export', panel).map((c) => c.dataset.id);
  const at = ids.indexOf(id);
  const nextId = ids[at + 1] ?? ids[at - 1] ?? null;
  setBusy(b, true);
  try {
    await api(`/api/ops/exports/${id}`, { method: 'DELETE' });
  } catch (err) {
    toast(errMsg(err), { kind: 'error' });
    setBusy(b, false);
    return;
  }
  toast(`Export ${id} deleted.`, { kind: 'ok' });
  await refreshExports(state, panel, token);
  if (!live(state, panel, token)) return;
  const status = $('#ops-exports-status', panel);
  if (status) status.textContent = `Export ${id} deleted.`;
  const next = nextId ? panel.querySelector(`.ops-export[data-id="${nextId}"] [data-delete]`) : null;
  (next ?? $('#ops-exports-title', panel))?.focus();
}

async function refreshExports(state, panel, token) {
  try {
    const listing = await api('/api/ops/exports');
    if (live(state, panel, token)) paintExports(state, panel, listing);
  } catch (e) {
    if (live(state, panel, token)) toast(errMsg(e), { kind: 'error' });
  }
}

function paintExports(state, panel, listing) {
  const list = Array.isArray(listing.exports) ? listing.exports.filter((x) => x && EXPORT_ID.test(String(x.id))) : [];
  const count = $('#ops-exports-count', panel);
  if (count) count.textContent = list.length ? `(${list.length})` : '';
  setHTML(
    $('#ops-exports', panel),
    list.length
      ? html`${list.map((x) => exportCard(x, state.canManage !== false))}`
      : html`<div class="card empty">
          <p>${state.canManage !== false ? html`No export yet. Start one above, or run <code>npm run cli -- ops export</code> on the server.` : 'No export has been published yet.'}</p>
        </div>`,
  );
}

function exportCard(x, canManage) {
  const when = Date.parse(x.generatedAt) / 1000;
  const files = [
    ...(Array.isArray(x.tables) ? x.tables.map((t) => ({ ...t, kind: 'data' })) : []),
    ...(Array.isArray(x.files) ? x.files : []),
    { file: 'manifest.json' },
    { file: 'SHA256SUMS' },
  ].filter((f) => f && EXPORT_FILE.test(String(f.file)));
  const chainIds = Array.isArray(x.filter?.chains) ? x.filter.chains : (x.chains ?? []).map((c) => c.chainId);
  const sensitive = Array.isArray(x.sensitive) ? x.sensitive.filter((p) => p in SENSITIVE_LABELS) : [];
  // Each fact stays whole (.nw) and the dot after it ends its line, so a wrapped line starts with a fact, never a dot.
  const facts = [
    relTime(when),
    String(x.format ?? '').toUpperCase(),
    bytes(x.totalBytes),
    Array.isArray(x.filter?.chains) ? html`${chainIds.map((c, i) => html`${i ? ' ' : ''}${chainBadge(c)}`)}` : 'every chain',
    `schema v${x.schemaVersion}`,
    `blast-radius ${x.version}`,
    ...(x.consistent ? ['one snapshot'] : []),
  ];
  return html`<article class="card ops-export" data-id="${x.id}">
    <header class="ops-export-head">
      <div>
        <h3 class="mono">${x.id}</h3>
        <div class="faint" title="${dateTime(when)}">${facts.map((f, i) => html`${i ? '\u00a0· ' : ''}<span class="nw">${f}</span>`)}</div>
        ${sensitive.length
          ? html`<div class="ops-sensitive">
              <span class="badge warn" title="Never served without a token, even when this instance publishes exports">not public</span>
              <span class="faint">holds ${sensitive.map((p) => SENSITIVE_LABELS[p]).join(', ')}</span>
            </div>`
          : ''}
      </div>
      ${canManage
        ? html`<div class="ops-export-actions"><button type="button" class="ghost" data-delete="${x.id}" aria-label="Delete export ${x.id}">Delete</button></div>`
        : ''}
    </header>
    <div class="tablewrap">
      <table class="simple ops-files">
        <thead><tr><th>File</th><th class="num">Rows</th><th class="num">Size</th><th>sha256</th><th><span class="sr-only">Download</span></th></tr></thead>
        <tbody>
          ${files.map((f) => {
            const href = downloadHref(x.id, f.file);
            const sha = /^[0-9a-f]{64}$/.test(String(f.sha256 ?? '')) ? f.sha256 : '';
            return html`<tr>
              <td><code>${f.file}</code></td>
              <td class="num">${f.rows !== undefined ? num(f.rows) : ''}</td>
              <td class="num">${f.bytes !== undefined ? bytes(f.bytes) : ''}</td>
              <td>${sha
                ? html`<code class="ops-sha" title="${sha}">${sha.slice(0, 16)}…</code>
                    <button type="button" class="link" data-copy-sha="${sha}" aria-label="Copy the sha256 of ${f.file}">copy</button>`
                : html`<span class="faint">${f.file === 'manifest.json' ? 'in SHA256SUMS' : ''}</span>`}</td>
              <td>${href ? html`<a href="${href}" download>Download</a>` : ''}</td>
            </tr>`;
          })}
        </tbody>
      </table>
    </div>
  </article>`;
}

function followJob(r, id) {
  const { state, panel, token } = r;
  if (!/^[0-9a-f]{16}$/.test(String(id ?? ''))) return;
  const host = $('#ops-job', panel);
  if (!host) return;
  let stop = null;
  // The panel is built once per job and then updated in place, so the Cancel button (and keyboard focus on it)
  // survives every poll.
  setHTML(
    host,
    html`<div class="ops-jobline">
        <span class="badge" data-f="badge"></span>
        <span>Export job <code>${id}</code><span data-f="format"></span></span>
        <button type="button" class="link" data-cancel-job="${id}">Cancel</button>
      </div>
      <div class="progress indet" role="progressbar" aria-label="Export progress" aria-valuemin="0" aria-valuemax="100"><span class="fill"></span></div>
      <p class="hint" data-f="note">queued</p>
      <div data-f="final"></div>`,
  );
  const part = (f) => host.querySelector(`[data-f="${f}"]`);
  const bar = host.querySelector('.progress');
  const fill = host.querySelector('.progress .fill');
  const cancel = host.querySelector('[data-cancel-job]');
  const paint = (j) => {
    const total = Number(j.progress?.total) || 0;
    const done = Number(j.progress?.done) || 0;
    const pct = total ? Math.min(100, Math.round((done / total) * 100)) : null;
    const active = j.status === 'queued' || j.status === 'running';
    const badge = part('badge');
    badge.className = `badge st-${String(j.status).replace(/[^a-z]/g, '')}`;
    badge.textContent = String(j.status);
    part('format').textContent = j.params?.format ? ` · ${String(j.params.format).toUpperCase()}` : '';
    bar.hidden = !active;
    cancel.hidden = !active;
    part('note').hidden = !active;
    if (active) {
      bar.classList.toggle('indet', pct === null);
      if (pct === null) bar.removeAttribute('aria-valuenow');
      else bar.setAttribute('aria-valuenow', String(pct));
      fill.style.width = pct === null ? '' : `${pct}%`;
      part('note').textContent = `${j.progress?.note ?? 'queued'}${total ? ` · ${num(done)} of ${num(total)} rows` : ''}`;
      return;
    }
    setHTML(
      part('final'),
      j.status === 'done' && j.result?.id
        ? html`<p class="ops-ok">Export <code>${j.result.id}</code> is ready: ${num(Object.values(j.result.rows ?? {}).reduce((a, b) => a + (Number(b) || 0), 0))} rows, ${bytes(j.result.bytes)}.</p>`
        : j.status === 'failed'
          ? html`<div class="err">The export failed: ${j.error ?? 'unknown error'}</div>`
          : j.status === 'cancelled'
            ? html`<p class="muted">The export was cancelled; nothing was kept.</p>`
            : '',
    );
  };
  const poll = async () => {
    if (!live(state, panel, token)) return stop?.();
    let j;
    try {
      j = await api(`/api/jobs/${id}`);
    } catch (e) {
      if (live(state, panel, token)) setHTML(host, html`<div class="err">${errMsg(e)}</div>`);
      return stop?.();
    }
    if (!live(state, panel, token)) return stop?.();
    paint(j);
    if (j.status !== 'queued' && j.status !== 'running') {
      stop?.();
      if (j.status === 'done') {
        toast('Export ready.', { kind: 'ok' });
        await refreshExports(state, panel, token);
      }
    }
  };
  for (const s of [...state.stops])
    if (s.opsJob) {
      s();
      state.stops.delete(s);
    }
  const halt = every(1500, poll);
  stop = () => {
    halt();
    state.stops.delete(stop);
  };
  stop.opsJob = true;
  state.stops.add(stop);
}

/* ------------------------------------------------------------------ doctor */

const STATUS_BADGE = { ok: 'ok', warn: 'warn', fail: 'hot', skip: '' };

function renderDoctor({ state, panel, token, signal }) {
  setHTML(
    panel,
    html`<section class="card ops-card">
      <h2>Doctor</h2>
      <p class="muted">
        Checks that this install can do its job: Node version, which keys are set (counts only, never values), the RPC of every chain (chain id, head block,
        latency, archive access), Blockscout (the route each chain takes, plan limits and the PRO API credits left), DefiLlama, Sourcify (the client's state:
        breaker, daily budgets, User-Agent contact), SQLite integrity, migrations, write-ahead log, disk space, the data directory (writable for exports),
        stuck jobs, unfinished background work and features. Loaded features add their own checks (the bytecode feature: which
        disassembler runs). It needs the admin token when the server sets one. The same report is
        <code>npm run cli -- ops doctor</code>.
      </p>
      <div class="row-actions">
        <button type="button" class="primary" id="ops-doc-run">Run checks</button>
        <label class="ops-check"><input type="checkbox" id="ops-doc-es" /> Also check the Etherscan key (spends one call)</label>
      </div>
      <div id="ops-doc-out"></div>
      <p class="sr-only" id="ops-doc-status" role="status"></p>
    </section>`,
  );
  const out = $('#ops-doc-out', panel);
  // The report is not a live region (a screen reader would read every row): the verdict is said once, here.
  const status = $('#ops-doc-status', panel);
  $('#ops-doc-run', panel).addEventListener(
    'click',
    async (e) => {
      const b = e.currentTarget;
      if (isBusy(b)) return;
      setBusy(b, true);
      out.setAttribute('aria-busy', 'true');
      status.textContent = 'Running checks';
      setHTML(out, html`<p class="muted"><span class="spinner"></span>Running checks (network checks can take a few seconds)…</p>`);
      try {
        const r = await api('/api/ops/doctor', { method: 'POST', body: { etherscan: $('#ops-doc-es', panel).checked } });
        if (!live(state, panel, token)) return;
        const checks = Array.isArray(r.checks) ? r.checks : [];
        status.textContent = `${r.ok ? 'No check failed' : 'Some checks failed'}: ${num(r.counts?.fail ?? 0)} failed, ${num(r.counts?.warn ?? 0)} warnings, ${num(r.counts?.ok ?? 0)} ok.`;
        setHTML(
          out,
          html`<p class="ops-verdict ${r.ok ? 'ok' : 'bad'}">
              ${r.ok ? 'No check failed.' : 'Some checks failed.'}
              ${[`${num(r.counts?.fail ?? 0)}\u00a0failed`, `${num(r.counts?.warn ?? 0)}\u00a0warnings`, `${num(r.counts?.ok ?? 0)}\u00a0ok`, `${num(r.counts?.skip ?? 0)}\u00a0skipped`].join('\u00a0· ')}
            </p>
            <div class="tablewrap">
              <table class="simple ops-doctor">
                <thead><tr><th>Status</th><th>Check</th><th>Detail</th><th class="num">Time</th></tr></thead>
                <tbody>
                  ${checks.map(
                    (c) => html`<tr>
                      <td><span class="badge ${STATUS_BADGE[c.status] ?? ''}">${c.status}</span></td>
                      <td>${c.label}</td>
                      <td>${c.detail}</td>
                      <td class="num">${Number(c.ms) >= 1 ? `${num(c.ms)} ms` : ''}</td>
                    </tr>`,
                  )}
                </tbody>
              </table>
            </div>`,
        );
      } catch (err) {
        if (live(state, panel, token)) {
          setHTML(out, html`<div class="err">${errMsg(err)}</div>`);
          status.textContent = `The checks did not run: ${errMsg(err)}`;
        }
      } finally {
        out.setAttribute('aria-busy', 'false');
        setBusy(b, false);
      }
    },
    { signal },
  );
}
