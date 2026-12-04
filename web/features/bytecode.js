// Bytecode feature, browser half: a "Bytecode" drawer section (compiler metadata vs verified compiler, selectors with
// names, opcode flags, the most similar indexed contracts, and searches built from them), search fields for the
// selectors / similarTo / bytecodeCompiler conditions, and a row badge with the bytecode compiler of unverified rows.
// Everything shown here comes from the chain or from a public signature database: it is escaped like any other data.

import {
  addStylesheet,
  api,
  applyWidths,
  chainBadge,
  chainName,
  chains,
  contractHref,
  copyAndToast,
  html,
  num,
  registerDrawerSection,
  registerRowBadge,
  registerSearchField,
  relTime,
  searchHref,
  setHTML,
  short,
  splitAfter,
  store,
  toast,
  dateTime,
} from '../lib.js';

import { THRESHOLDS, coverageComplete, offerThreshold, splitList } from './bytecode/logic.js';
import { codePanel, decompiledLink, forgetCode, installCodeView, wantsDecompiledLink, wireCodePanel } from './bytecode/decompiled.js';
import './bytecode/functions.js';

addStylesheet(new URL('./bytecode.css', import.meta.url));
// The Code panel (decompiled code, disassembly, listing): its stylesheet, and the "Decompiled" links of search rows.
installCodeView();

const MAX_SELECTORS = 32;
const SHOWN_SELECTORS = 12;
const FLAG_LABELS = {
  delegatecall: 'DELEGATECALL: runs other code in its own storage',
  callcode: 'CALLCODE: legacy delegate call',
  selfdestruct: 'SELFDESTRUCT',
  create: 'CREATE: deploys contracts',
  create2: 'CREATE2: deploys contracts at predictable addresses',
  tstore: 'TSTORE: writes transient storage',
  tload: 'TLOAD: reads transient storage',
  origin: 'ORIGIN: reads tx.origin',
};
const DISPATCH_LABELS = {
  solc: 'Solidity dispatcher',
  'vyper-linear': 'Vyper linear dispatcher',
  'vyper-sparse': 'Vyper sparse selector table',
  'vyper-dense': 'Vyper dense selector table',
  none: 'no dispatcher found',
};
const pct = (x) => `${Math.floor(Number(x) * 100)}%`;

/** Chains other than `chainId` that have indexed contracts, for searches that should look everywhere. */
const otherIndexedChains = (chainId) =>
  chains()
    .filter((c) => c.id !== Number(chainId) && c.indexed > 0)
    .map((c) => c.id);

/** The rarest selectors first (fewest codes share them): they say most about a contract. */
function distinctiveSelectors(list) {
  return [...list].sort((a, b) => a.codes - b.codes || (a.selector < b.selector ? -1 : 1)).slice(0, MAX_SELECTORS);
}

function similarSearch(c, similarity = 0.85) {
  return searchHref({
    chains: [c.chainId, ...otherIndexedChains(c.chainId)],
    similarTo: c.address,
    similarChain: c.chainId,
    similarity,
    block: 'latest',
    label: `Bytecode ${Math.round(similarity * 100)}% similar to ${short(c.address)}`,
  });
}

function selectorSearch(c, selectors) {
  return searchHref({
    chains: [c.chainId, ...otherIndexedChains(c.chainId)],
    selectors: distinctiveSelectors(selectors).map((s) => s.selector),
    selectorsMode: 'all',
    block: 'latest',
    label: `Same functions as ${short(c.address)}`,
  });
}

/* ------------------------------------------------------------------ drawer section */

function compilerBlock(code) {
  const m = code.metadata;
  const metaText = m
    ? html`<span class="mono">${m.compiler} ${m.version ?? '(no version)'}</span>${m.experimental ? html` <span class="badge warn">experimental</span>` : ''}${m.hashKind
          ? html`<div class="faint small mono bc-hash" title="${`${m.hashKind} metadata hash`}">${m.hashKind} ${m.hash}</div>`
          : ''}`
    : html`<span class="faint">none in the bytecode</span>`;
  const v = code.verifiedCompiler;
  const agree = {
    agree: html`<span class="badge ok">agrees</span>`,
    mismatch: html`<span class="badge hot" title="The compiler named in the bytecode is not the one the source was verified with">mismatch</span>`,
    'no-metadata': html`<span class="badge" title="Nothing in the bytecode to compare with">no metadata</span>`,
    'no-version': html`<span class="badge" title="The metadata names the compiler but not its version (Solidity before 0.5.9)">no version</span>`,
    unverified: '',
  }[code.agreement] ?? '';
  const comp = code.compiler;
  return html`
    <dt>Bytecode metadata</dt>
    <dd>${metaText}</dd>
    ${v ? html`<dt>Verified with</dt><dd><span class="mono">${v.compiler} ${v.version}</span> ${agree}</dd>` : ''}
    ${!v && comp
      ? html`<dt>Compiler</dt>
          <dd>
            <span class="mono">${comp.compiler} ${comp.version ?? '?'}</span>
            ${comp.source === 'inferred'
              ? html` <span class="badge warn" title="No compiler metadata in this bytecode: borrowed from the most similar code with a known compiler">inferred</span>
                  <div class="faint small">
                    from ${pct(comp.similarity ?? 0)} similar code${code.inferred?.from
                      ? html` at <a class="mono" href="${contractHref(code.inferred.from.chainId, code.inferred.from.address)}">${short(code.inferred.from.address)}</a>`
                      : ''}
                  </div>`
              : comp.source === 'verified'
                ? html` <span class="badge info" title="A verified contract has byte-identical code">from a verified twin</span>`
                : html` <span class="badge info">from metadata</span>`}
          </dd>`
      : ''}`;
}

/** A signature with break points (<wbr>) after "(", "," and "_" and at camelCase joints, so a narrow column wraps it
 * between its parts, never mid-identifier, and never leaves ")" alone ("()" stays together). Copied text is unchanged. */
const sigBreaks = (sig) => splitAfter(String(sig), /[(,_](?=[^)])|[a-z0-9](?=[A-Z][a-z])/g).map((p, i) => (i ? html`<wbr>${p}` : p));

function selectorRows(list) {
  return list.map(
    (s) => html`<tr>
      <td class="mono">${s.selector}</td>
      <td class="bc-sig">${s.names.length ? html`<span class="mono">${sigBreaks(s.names[0])}</span>${s.names.length > 1 ? html`<span class="faint small"> +${s.names.length - 1} more</span>` : ''}` : html`<span class="faint">unknown</span>`}</td>
      <td class="num faint" title="analyzed codes with this selector">${num(s.codes)}</td>
    </tr>`,
  );
}

function selectorTable(list) {
  if (!list.length) return html`<p class="faint">No function selectors found in the dispatcher.</p>`;
  const head = html`<thead><tr><th>Selector</th><th>Function</th><th class="num" title="analyzed codes that have it">Codes</th></tr></thead>`;
  const first = list.slice(0, SHOWN_SELECTORS);
  const rest = list.slice(SHOWN_SELECTORS);
  return html`<table class="simple bc-sels">${head}<tbody>${selectorRows(first)}</tbody></table>
    ${rest.length
      ? html`<details class="bc-adv bc-moresel">
          <summary>Show ${num(rest.length)} more</summary>
          <table class="simple bc-sels">${head}<tbody>${selectorRows(rest)}</tbody></table>
        </details>`
      : ''}`;
}

/** While part of the index is not analyzed: say so, and offer what completes it (the backfill job, the Index page). */
function coverageNotice(cov) {
  const n = Number(cov?.unanalyzed) || 0;
  return html`<p class="notice bc-coverage">
    Similarity is incomplete: ${num(n)} indexed contract${n === 1 ? ' has' : 's have'} bytecode that is not analyzed yet, so similar code among
    ${n === 1 ? 'it' : 'them'} is not listed (nor counted in the Codes column), and a search with a bytecode condition stays partial until the
    analysis is done.
    <button type="button" class="link" data-bc-backfill>Start the bytecode backfill</button> · <a href="#/index">Index page</a>
  </p>`;
}

function similarList(c, code, complete) {
  if (!code.similar.length)
    return html`<p class="faint">${complete ? 'No indexed contract is at least 50% similar.' : 'No analyzed code is at least 50% similar (the code not analyzed yet is not compared).'}</p>`;
  return html`<ol class="bc-similar">
    ${code.similar.map(
      (s) => html`<li>
        <span class="bc-pct" title="${s.exact ? 'Jaccard index of opcode 5-grams' : 'MinHash estimate'}">${pct(s.similarity)}</span>
        <span class="bc-bar" aria-hidden="true"><span class="bc-fill" data-w="${Math.round(s.similarity * 100)}"></span></span>
        <span class="bc-who">
          ${s.address ? html`<a class="mono" href="${contractHref(s.chainId, s.address)}">${short(s.address)}</a>` : html`<span class="mono">${s.codeHash.slice(0, 10)}…</span>`}
          ${s.chainId && s.chainId !== c.chainId ? chainBadge(s.chainId) : ''}
          <span class="${s.verified ? '' : 'faint'}">${s.name || (s.verified ? '' : 'unverified')}</span>
          <span class="faint small">${s.compiler ?? ''}${s.deployments > 1 ? ` · ${num(s.deployments)} deployments` : ''}</span>
        </span>
      </li>`,
    )}
  </ol>`;
}

function sectionBody(c, d) {
  const code = d.code;
  const complete = coverageComplete(d.coverage);
  if (!code) {
    const st = d.check?.status;
    return html`<p class="faint">${st === 'nocode'
      ? html`No code at this address any more${d.check.block ? html` (checked at block ${num(d.check.block)})` : ''}: it was self-destructed after it was indexed.`
      : 'The bytecode of this contract is not analyzed yet.'}</p>
      ${complete ? '' : coverageNotice(d.coverage)}`;
  }
  const check = d.check;
  const proxy = code.proxy;
  const forwarder = proxy && proxy.kind !== 'blueprint';
  // From the most similar code only once the analysis covers the index (a closer match may be among the rest).
  const { value: thresh, alone } = offerThreshold(code, d.coverage);
  return html`
    ${proxy && proxy.kind !== 'blueprint'
      ? html`<p class="notice bc-proxy">
          This address is a ${proxy.kind === 'eip1167' ? 'minimal proxy (EIP-1167 clone)' : 'forwarder'}: its own bytecode only delegates.
          ${proxy.target ? html`The logic is in <a class="mono" href="${contractHref(c.chainId, proxy.target)}">${proxy.target}</a>.` : ''}
        </p>`
      : ''}
    ${proxy?.kind === 'blueprint' ? html`<p class="hint">An EIP-5202 blueprint: it holds initcode that factories deploy from.</p>` : ''}
    <dl class="kv tight bc-kv">
      ${compilerBlock(code)}
      <dt>Code</dt>
      <dd>
        ${num(code.size)} bytes · ${DISPATCH_LABELS[code.dispatch] ?? code.dispatch}
        <div class="faint small mono">sha256 ${code.codeHash.slice(0, 18)}… <button type="button" class="link" data-bc-copy="${code.codeHash}">copy</button></div>
      </dd>
      ${check
        ? html`<dt>Checked</dt>
            <dd>
              ${check.status === 'ok'
                ? html`<span class="badge ok">matches the index</span>`
                : check.status === 'mismatch'
                  ? html`<span class="badge hot" title="${`indexed as ${check.indexedHash ?? 'no code'}`}">${check.indexedHash ? 'changed since indexing' : 'indexed without code'}</span>`
                  : check.status === 'empty'
                    ? html`<span class="badge warn" title="The index fetch returned no code (also what a failed fetch looks like): the bytecode backfill checks it again">not checked yet</span>`
                    : check.status === 'error'
                      ? html`<span class="badge warn" title="${check.error ?? ''}">check failed</span>`
                      : html`<span class="badge">${check.status}</span>`}
              <span class="faint small" title="${dateTime(check.checkedAt)}">${check.block ? `block ${num(check.block)} · ` : ''}${relTime(check.checkedAt)}</span>
            </dd>`
        : ''}
      ${code.identical > 0 ? html`<dt>Identical</dt><dd>${num(code.identical)} other indexed contract${code.identical === 1 ? '' : 's'} on ${chainName(c.chainId)} run byte-identical code</dd>` : ''}
      <dt>Opcode flags</dt>
      <dd>${code.flags.length ? html`<span class="chips bc-flags">${code.flags.map((f) => html`<span class="chip plain" title="${FLAG_LABELS[f] ?? f}">${f}</span>`)}</span>` : html`<span class="faint">none</span>`}</dd>
    </dl>
    <div class="row-actions">
      ${code.similar.length || code.selectors.length || forwarder
        ? html`<a class="ghost" data-bc-similar href="${similarSearch(c, thresh)}">Find similar deployments</a>
            <label class="bc-thresh"
              >at least
              <select data-bc-threshold aria-label="Minimum bytecode similarity for the search">
                ${THRESHOLDS.map((t) => html`<option value="${t}" ${t === thresh ? html`selected` : ''}>${Math.round(t * 100)}%</option>`)}
              </select></label
            >`
        : ''}
      ${code.selectors.length ? html`<a class="ghost" href="${selectorSearch(c, code.selectors)}" title="${`Contracts whose bytecode has all of the ${Math.min(code.selectors.length, MAX_SELECTORS)} most distinctive selectors`}">Find contracts with these selectors</a>` : ''}
    </div>
    ${!forwarder && alone && (code.similar.length || code.selectors.length)
      ? html`<p class="hint bc-alone">No other indexed code is at least 50% similar, so a similarity search finds byte-identical deployments only.</p>`
      : ''}
    ${complete ? '' : coverageNotice(d.coverage)}
    ${forwarder
      ? ''
      : html`<h4 class="bc-h">Function selectors <span class="faint">(${num(code.selectors.length)})</span></h4>
          ${selectorTable(code.selectors)}
          ${code.selectors.some((s) => !s.names.length)
            ? html`<p class="hint">
                <button type="button" class="link" data-bc-lookup="1">Look up unknown names</button>
                <span class="faint">in the public signature database (it learns which selectors you look at)</span>
              </p>`
            : ''}
          <h4 class="bc-h">Most similar indexed contracts</h4>
          ${similarList(c, code, complete)}`}
    ${codePanel(c, d)}`;
}

/**
 * Mark a button busy while its request runs, without disabling it: a disabled button drops keyboard focus to the page.
 * Its handler ignores it while busy.
 */
function setBusy(b, on) {
  b.classList.toggle('busy', on);
  if (on) b.setAttribute('aria-disabled', 'true');
  else b.removeAttribute('aria-disabled');
}
const isBusy = (b) => b?.getAttribute('aria-disabled') === 'true';

/** Wire the controls of one rendered section body (the .bc-body element; it is re-rendered in place by the lookup). */
function wire(body, c) {
  applyWidths(body);
  wireCodePanel(body);
  const thresh = body.querySelector('[data-bc-threshold]');
  thresh?.addEventListener('change', () => {
    const a = body.querySelector('[data-bc-similar]');
    if (a) a.href = similarSearch(c, Number(thresh.value) || 0.85);
  });
  body.querySelector('[data-bc-copy]')?.addEventListener('click', (e) => copyAndToast(e.currentTarget.dataset.bcCopy, 'Code hash copied'));
  body.querySelector('[data-bc-backfill]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    setBusy(btn, true);
    try {
      // a write route: the admin token when the server has one (the error says so)
      const r = await api('/api/bytecode/backfill', { method: 'POST', body: {} });
      toast(r?.deduped ? `A bytecode backfill is already running (job ${r.id})` : `Bytecode backfill started (job ${r?.id ?? '?'}); its progress is on the Index page`, { kind: 'ok' });
    } catch (err) {
      toast(err?.message ?? String(err), { kind: 'error' });
    } finally {
      if (btn.isConnected) setBusy(btn, false);
    }
  });
  body.querySelector('[data-bc-lookup]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    setBusy(btn, true);
    btn.textContent = 'Looking up…';
    try {
      const d = await api(`/api/bytecode/${c.chainId}/${c.address}?lookup=1`);
      if (!body.isConnected) return; // the drawer moved on to another contract
      const hadFocus = document.activeElement === btn;
      forgetCode(c.chainId, c.address); // more names: the decompiled text changes
      setHTML(body, sectionBody(c, d));
      wire(body, c);
      // The section was redrawn: focus its lookup button again, else the first control of the section, else the section.
      if (hadFocus) {
        const next = body.querySelector('[data-bc-lookup]') ?? body.querySelector('button, a[href], select, input, textarea');
        if (next) next.focus();
        else {
          body.setAttribute('tabindex', '-1');
          body.focus();
        }
      }
      const l = d.lookup;
      toast(
        !l
          ? 'Nothing to look up'
          : l.asked === 0
            ? 'Nothing new to ask: the remaining selectors were looked up less than a day ago, and the database did not know them'
            : `Named ${l.named} of ${l.asked} unknown selectors${l.failed ? ` (${l.failed} lookups failed)` : ''}`,
        { kind: l?.failed ? 'error' : 'ok' },
      );
    } catch (err) {
      toast(err?.message ?? String(err), { kind: 'error' });
    } finally {
      // still in the page (the lookup failed, or the body was not replaced): usable again
      if (btn.isConnected) {
        setBusy(btn, false);
        btn.textContent = 'Look up unknown names';
      }
    }
  });
}

registerDrawerSection({
  id: 'bytecode',
  order: 25,
  title: 'Bytecode',
  render: async (c) => {
    const d = await api(`/api/bytecode/${c.chainId}/${c.address}`);
    return html`<div class="bc-body">${sectionBody(c, d)}</div>`;
  },
  after: (el, c) => {
    const body = el.matches?.('.bc-body') ? el : el.querySelector('.bc-body');
    if (body) wire(body, c);
  },
});

/* ------------------------------------------------------------------ search fields */

const hasBytecodeKeys = (q) =>
  !!q && (Array.isArray(q.selectors) || typeof q.similarTo === 'string' || typeof q.bytecodeCompiler === 'string' || (Array.isArray(q.bytecodeFlags) && q.bytecodeFlags.length > 0));
const FLAG_NAMES = Object.keys(FLAG_LABELS);

registerSearchField({
  id: 'bytecode:conditions',
  order: 200,
  mode: 'signature',
  keys: ['selectors', 'selectorsMode', 'similarTo', 'similarChain', 'similarity', 'bytecodeCompiler', 'bytecodeFlags', 'bytecodeFlagsMode'],
  render: (state) => html`<details class="bc-adv bc-search" ${hasBytecodeKeys(state.query) ? html`open` : ''}>
    <summary>Bytecode: function selectors, similar code, compiler, opcodes <span class="faint">(also finds unverified contracts)</span></summary>
    <label class="field">
      <span class="lbl">Function selectors <small>0x12345678 or signatures, one per line&nbsp;· at&nbsp;most&nbsp;${MAX_SELECTORS}</small></span>
      <textarea name="bytecode-selectors" rows="2" spellcheck="false" placeholder="multicall(bytes[])&#10;isTrustedForwarder(address)"></textarea>
    </label>
    <label class="inline bc-mode">
      Contracts with
      <select name="bytecode-selectors-mode">
        <option value="all">all of them</option>
        <option value="any">any of them</option>
      </select>
    </label>
    <div class="row2 wide bc-row">
      <label class="field"><span class="lbl">Bytecode similar to <small>a contract address</small></span><input name="bytecode-similar-to" placeholder="0x…" spellcheck="false" autocomplete="off" /></label>
      <label class="field"
        ><span class="lbl">At least <small>0.5 to 1</small></span
        ><input name="bytecode-similarity" type="number" min="0.5" max="1" step="0.01" placeholder="0.85" inputmode="decimal"
      /></label>
    </div>
    <label class="field bc-chain"
      ><span class="lbl">The example lives on</span
      ><select name="bytecode-similar-chain">
        <option value="">Where it is indexed</option>
        ${chains().map((ch) => html`<option value="${ch.id}">${ch.name}</option>`)}
      </select></label
    >
    <label class="field">
      <span class="lbl">Bytecode compiler <small>kind:range, from metadata, a verified twin, or inferred from similar code</small></span>
      <input name="bytecode-compiler" list="bytecode-compiler-list" placeholder="vyper:0.2.15 || 0.2.16 || 0.3.0" spellcheck="false" autocomplete="off" />
      <datalist id="bytecode-compiler-list">
        <option value="vyper:0.2.15 || 0.2.16 || 0.3.0">the 2023 Vyper re-entrancy lock bug</option>
        <option value="vyper:>=0.3.4 <0.3.10">Vyper with compiler metadata in the bytecode</option>
        <option value="solc:^0.8.0"></option>
        <option value="solc:<0.8.0">no built-in overflow checks</option>
      </datalist>
    </label>
    <fieldset class="field bc-flags-field">
      <legend class="lbl">Opcodes the code uses <small>live code only; a minimal proxy counts by the code it delegates to</small></legend>
      <span class="bc-flag-list">
        ${FLAG_NAMES.map((f) => html`<label class="check" title="${FLAG_LABELS[f]}"><input type="checkbox" name="bytecode-flag" value="${f}" /> ${f.toUpperCase()}</label>`)}
      </span>
      <label class="inline bc-mode">
        Contracts using
        <select name="bytecode-flags-mode">
          <option value="all">all of them</option>
          <option value="any">any of them</option>
        </select>
      </label>
    </fieldset>
  </details>`,
  read: (form) => {
    const q = {};
    const sels = splitList(form.elements['bytecode-selectors']?.value).slice(0, MAX_SELECTORS + 1);
    if (sels.length) {
      q.selectors = sels;
      if (form.elements['bytecode-selectors-mode']?.value === 'any') q.selectorsMode = 'any';
    }
    const to = String(form.elements['bytecode-similar-to']?.value ?? '').trim().toLowerCase();
    if (to) {
      q.similarTo = to;
      const s = String(form.elements['bytecode-similarity']?.value ?? '').trim();
      if (s) q.similarity = Number(s);
      const ch = form.elements['bytecode-similar-chain']?.value;
      if (ch) q.similarChain = Number(ch);
    }
    const comp = String(form.elements['bytecode-compiler']?.value ?? '').trim();
    if (comp) q.bytecodeCompiler = comp.slice(0, 120);
    const flags = [...form.querySelectorAll('input[name="bytecode-flag"]')].filter((i) => i.checked).map((i) => i.value);
    if (flags.length) {
      q.bytecodeFlags = flags;
      if (form.elements['bytecode-flags-mode']?.value === 'any') q.bytecodeFlagsMode = 'any';
    }
    return q;
  },
  load: (query, form) => {
    const q = query && typeof query === 'object' ? query : {};
    const list = Array.isArray(q.selectors) ? q.selectors.filter((x) => typeof x === 'string').slice(0, MAX_SELECTORS).map((x) => x.slice(0, 300)) : [];
    if (form.elements['bytecode-selectors']) form.elements['bytecode-selectors'].value = list.join('\n');
    if (form.elements['bytecode-selectors-mode']) form.elements['bytecode-selectors-mode'].value = q.selectorsMode === 'any' ? 'any' : 'all';
    if (form.elements['bytecode-similar-to']) form.elements['bytecode-similar-to'].value = typeof q.similarTo === 'string' ? q.similarTo.slice(0, 42) : '';
    if (form.elements['bytecode-similarity']) form.elements['bytecode-similarity'].value = Number.isFinite(Number(q.similarity)) && q.similarity !== undefined && q.similarity !== null ? String(Number(q.similarity)) : '';
    const sc = form.elements['bytecode-similar-chain'];
    if (sc) sc.value = chains().some((ch) => ch.id === Number(q.similarChain)) ? String(Number(q.similarChain)) : '';
    if (form.elements['bytecode-compiler']) form.elements['bytecode-compiler'].value = typeof q.bytecodeCompiler === 'string' ? q.bytecodeCompiler.slice(0, 120) : '';
    const want = new Set((Array.isArray(q.bytecodeFlags) ? q.bytecodeFlags : []).map((f) => String(f).toLowerCase().replace(/^code:/, '')));
    for (const i of form.querySelectorAll('input[name="bytecode-flag"]')) i.checked = want.has(i.value);
    if (form.elements['bytecode-flags-mode']) form.elements['bytecode-flags-mode'].value = q.bytecodeFlagsMode === 'any' ? 'any' : 'all';
    const box = form.querySelector('details.bc-search');
    if (box && hasBytecodeKeys(q)) box.open = true;
  },
});

/* ------------------------------------------------------------------ row badges */

// In "Find similar" results: a small link to the decompiled code of an unverified row (the drawer opens on it).
registerRowBadge({
  id: 'bytecode:decompiled',
  order: 31,
  render: (row) => (wantsDecompiledLink(row, store.get('result')?.query) ? decompiledLink(row) : ''),
});

registerRowBadge({
  id: 'bytecode:compiler',
  order: 30,
  render: (row) => {
    const b = row?.extras?.bytecode;
    if (row?.verified || !b || typeof b.compiler !== 'string' || !b.compiler) return '';
    // a clone of a verified implementation already shows that compiler in the row; badge only what is new
    if (row.compilerVersion && b.compiler.endsWith(` ${row.compilerVersion}`)) return '';
    if (b.compilerSource === 'inferred')
      return html`<span class="badge warn" title="${`Unverified. No compiler metadata in the bytecode: inferred from ${pct(b.similarity ?? 0)} similar code with a known compiler`}">≈ ${b.compiler}</span>`;
    const from = b.compilerSource === 'metadata' ? 'the compiler metadata in its bytecode' : 'a verified contract with byte-identical code';
    return html`<span class="badge info" title="${`Unverified. Compiler from ${from}${b.via ? ' (its implementation)' : ''}`}">${b.compiler}</span>`;
  },
});
