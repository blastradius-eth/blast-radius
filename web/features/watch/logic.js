// Pure helpers of the watch browser module (no DOM, no imports): labels, intervals, form parsing, alert text,
// URL state. web/features/watch.js renders with them; test/watch-web.test.ts runs them under Node.

export const ALERT_KINDS = ['new-match', 'value-up', 'value-down', 'value-unknown', 'gone', 'discovery', 'error'];

export const KIND_LABELS = {
  'new-match': 'New match',
  'value-up': 'Value up',
  'value-down': 'Value down',
  'value-unknown': 'Value unknown',
  gone: 'Left the list',
  discovery: 'Discovery',
  error: 'Error',
};

/** The style.css badge class of each kind ('' is the plain badge). */
export const KIND_BADGE = { 'new-match': 'hot', 'value-up': 'warn', 'value-down': 'info', 'value-unknown': 'warn', gone: '', discovery: 'info', error: 'hot' };

/** Interval choices of the forms, as [label, seconds]. */
export const INTERVALS = [
  ['5 minutes', 300],
  ['15 minutes', 900],
  ['1 hour', 3600],
  ['6 hours', 21600],
  ['12 hours', 43200],
  ['1 day', 86400],
  ['1 week', 604800],
];
export const DEFAULT_INTERVAL = 21600;

/** 21600 -> "6h", 5400 -> "1h30m" (the server's format). */
export function formatInterval(sec) {
  let s = Math.max(0, Math.round(Number(sec) || 0));
  const out = [];
  for (const [u, n] of [
    ['d', 86400],
    ['h', 3600],
    ['m', 60],
  ]) {
    if (s >= n) {
      out.push(`${Math.floor(s / n)}${u}`);
      s %= n;
    }
  }
  if (s || !out.length) out.push(`${s}s`);
  return out.join('');
}

/** The interval choices with `current` added when it is not one of them (an interval set through the API). */
export function intervalChoices(current) {
  const c = Math.round(Number(current) || 0);
  const list = INTERVALS.map(([label, sec]) => ({ label, sec }));
  if (c > 0 && !list.some((x) => x.sec === c)) list.push({ label: `every ${formatInterval(c)}`, sec: c });
  return list.sort((a, b) => a.sec - b.sec);
}

/** A dollar amount typed in a form: '' -> null, "1,000" / "$2.5k" / "3m" -> a number, anything else -> NaN. */
export function parseUsdInput(s) {
  const t = String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/[$,_\s]/g, '');
  if (!t) return null;
  const m = t.match(/^(\d+(?:\.\d+)?)([kmb]?)$/);
  if (!m) return Number.NaN;
  return Number(m[1]) * { '': 1, k: 1e3, m: 1e6, b: 1e9 }[m[2]];
}

/** A percentage typed in a form: '' -> undefined (the default), "off"/"0" -> null (off), "50" / "50%" -> 50, else NaN. */
export function parsePctInput(s) {
  const t = String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/%$/, '');
  if (!t) return undefined;
  if (t === 'off' || t === '0') return null;
  return /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : Number.NaN;
}

/** A short human summary of a query (the server's querySummary, for queries the browser has before saving). */
export function querySummary(q) {
  if (!q || typeof q !== 'object') return 'query';
  const parts = [];
  if (q.language) parts.push(q.language);
  if (q.compiler) parts.push(q.compiler);
  for (const f of q.features ?? []) parts.push(f);
  for (const i of q.inherits ?? []) parts.push(`inherits ${i}`);
  for (const l of q.libraries ?? []) parts.push(`${l.file}${l.version ? `@${l.version}` : ''}`);
  if (q.sourceRegex) parts.push(`source /${q.sourceRegex}/`);
  if (q.nameRegex) parts.push(`name /${q.nameRegex}/`);
  if (q.sameCodeAs) parts.push(`same code as ${q.sameCodeAs}`);
  return parts.join(' · ').slice(0, 300) || 'query';
}

/**
 * Controls, zero-width and bidi control characters (C0, C1, DEL, U+061C, U+200B-U+200F, U+2028-U+202E,
 * U+2060-U+2064, U+2066-U+2069, U+FEFF): the server's rule for names (logic.ts plainName, the core's termLine).
 */
const UNSAFE_NAME = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** A name as the server stores it: unsafe characters become spaces, runs of white space one, ends trimmed. */
export const plainName = (s) =>
  String(s ?? '')
    .replace(UNSAFE_NAME, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * A default name for a watch of this query: its label, else its summary. The label can come from a shared link, so a
 * bidi override in it would reorder the name field and, once saved, the lists showing it: it goes through plainName.
 */
export function defaultName(q) {
  const label = typeof q?.label === 'string' ? plainName(q.label) : '';
  return (label || plainName(querySummary(q))).slice(0, 120);
}

/** The server's rule defaults (DEFAULT_RULES), which an empty field means. */
export const DEFAULT_MIN_USD = 0;
export const DEFAULT_CHANGE_PCT = 50;
/** A drop alerts at min(changePct, this) percent (the server's MAX_DROP_PCT): a drain always alerts. */
export const MAX_DROP_PCT = 90;

/**
 * The POST /api/watch/lists (or PATCH) body from the dialog's values. Returns {body} or {error} (shown next to the
 * form). An empty field means what its label says: minUsd '' is "any" ($0) and changePct '' is 50 (the defaults);
 * "off" turns value alerts off. When creating, an empty field is left out (the server applies the same defaults);
 * when editing (`v.edit`), it is sent, so clearing a field really clears it.
 */
export function watchBody(v) {
  const name = String(v.name ?? '').trim();
  if (!name) return { error: 'Give the watchlist a name.' };
  if (name.length > 120) return { error: 'The name is at most 120 characters.' };
  const interval = Number(v.interval);
  if (!Number.isInteger(interval) || interval < 300) return { error: 'Pick how often to run it (at least every 5 minutes).' };
  const rules = {};
  const minUsd = parseUsdInput(v.minUsd);
  if (Number.isNaN(minUsd) || (minUsd !== null && minUsd < 0)) return { error: 'The minimum value is a dollar amount, like 10000 or 2.5k.' };
  if (minUsd !== null) rules.minUsd = minUsd;
  else if (v.edit) rules.minUsd = DEFAULT_MIN_USD;
  const pct = parsePctInput(v.changePct);
  if (Number.isNaN(pct) || (typeof pct === 'number' && (pct < 1 || pct > 100000))) return { error: 'The value change is a percentage from 1 up, or "off".' };
  if (pct !== undefined) rules.changePct = pct;
  else if (v.edit) rules.changePct = DEFAULT_CHANGE_PCT;
  const body = { name, interval, rules };
  if (v.query !== undefined) body.query = v.query;
  if (Array.isArray(v.webhookIds)) body.webhookIds = v.webhookIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (typeof v.enabled === 'boolean') body.enabled = v.enabled;
  if (typeof v.runNow === 'boolean') body.runNow = v.runNow;
  return { body };
}

/** Parse the query textarea: a JSON object, or an error message. */
export function parseQueryText(text) {
  const t = String(text ?? '').trim();
  if (!t) return { error: 'Paste a query as JSON, or pick a preset.' };
  let q;
  try {
    q = JSON.parse(t);
  } catch (e) {
    return { error: `The query is not valid JSON (${String(e?.message ?? e).slice(0, 80)}).` };
  }
  if (!q || typeof q !== 'object' || Array.isArray(q)) return { error: 'The query must be a JSON object.' };
  return { query: q };
}

const money = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0.5) return '$0';
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
};

/** The valuation parts a value lacked ("holdings, curve"), from an alert's details.missing (plain text). */
const missingText = (d) =>
  Array.isArray(d.missing)
    ? d.missing
        .filter((x) => typeof x === 'string')
        .slice(0, 8)
        .map((x) => x.slice(0, 40))
        .join(', ')
    : '';

/**
 * What a value alert adds about an incomplete value: a held drop alerted after runs in a row (`held`), or a value
 * measured without some parts (`incomplete`, with the `missing` parts). '' when the value was complete.
 */
export function valueNote(d) {
  if (!d || typeof d !== 'object') return '';
  const miss = missingText(d);
  if (d.held) return `still lower after ${Number(d.heldRuns) || 2} runs in a row with incomplete values${miss ? ` (no answer from: ${miss})` : ''}: check it`;
  if (d.incomplete) return `measured with incomplete values${miss ? ` (no answer from: ${miss})` : ''}`;
  return '';
}

/** One line saying what an alert is about (plain text: the caller escapes it). */
export function alertText(a) {
  const d = a?.details ?? {};
  switch (a?.kind) {
    case 'new-match':
      return `New deployment running the watched code, ${money(d.usd)} at risk${d.match ? ` (${d.match})` : ''}`;
    case 'value-up':
    case 'value-down': {
      const pct = d.changePct === null || d.changePct === undefined ? 'from $0' : `${d.changePct > 0 ? '+' : ''}${d.changePct}%`;
      const note = valueNote(d);
      return `Value ${a.kind === 'value-up' ? 'up' : 'down'}: ${money(d.referenceUsd)} → ${money(d.usd)} (${pct})${note ? `; ${note}` : ''}`;
    }
    case 'value-unknown': {
      const miss = missingText(d);
      return `Value could not be measured ${Number(d.runs) || 2} runs in a row${miss ? ` (no answer from: ${miss})` : ''}: it was ${money(d.referenceUsd)}, only ${money(d.usd)} could be read. Not a drain until a complete reading shows one: check it`;
    }
    case 'gone':
      return `No longer on the list (it held ${money(d.previousUsd)})`;
    case 'discovery': {
      const via = Array.isArray(d.sources) && d.sources.includes('sourcify') ? ' (listed by Sourcify: every language)' : '';
      return `${Number(d.newVerified ?? 0) + Number(d.newChildren ?? 0)} new deployments found (${d.newVerified ?? 0} verified${via}, ${d.newChildren ?? 0} factory children), ${d.fetched ?? 0} indexed, ${d.etherscanCalls ?? 0} Etherscan calls`;
    }
    case 'error':
      if (d.webhookName) return String(d.message ?? 'A webhook was turned off');
      if (d.discovery) return `${String(d.message ?? 'Discovery could not list new contracts').slice(0, 300)}${Number(d.failures) > 1 ? ` (${d.failures} runs in a row)` : ''}`;
      return `The run failed${Number(d.failures) > 1 ? ` (${d.failures} times in a row)` : ''}: ${String(d.message ?? '').slice(0, 300)}`;
    default:
      return String(a?.kind ?? 'alert');
  }
}

/** The filters of the alerts view from its URL query, and back. */
export function readFilters(params) {
  const get = (k) => (params && typeof params.get === 'function' ? params.get(k) : null);
  const kind = ALERT_KINDS.includes(get('kind')) ? get('kind') : '';
  const watch = /^\d{1,9}$/.test(get('watch') ?? '') ? get('watch') : '';
  const page = /^\d{1,4}$/.test(get('page') ?? '') ? Math.max(1, Number(get('page'))) : 1;
  return { unread: get('unread') === '1', kind, watch, page };
}
export function filtersQuery(f) {
  const p = new URLSearchParams();
  if (f.unread) p.set('unread', '1');
  if (f.kind) p.set('kind', f.kind);
  if (f.watch) p.set('watch', String(f.watch));
  if (f.page > 1) p.set('page', String(f.page));
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** The API path of one page of alerts. */
export function alertsPath(f, pageSize) {
  const p = new URLSearchParams({ limit: String(pageSize), offset: String((Math.max(1, f.page) - 1) * pageSize) });
  if (f.unread) p.set('unread', '1');
  if (f.kind) p.set('kind', f.kind);
  if (f.watch) p.set('watch', String(f.watch));
  return `/api/watch/alerts?${p}`;
}

const COMMITMENT = /^[0-9a-f]{16}$/;
/** The search-ux compare page for two runs' commitments, or null when it does not apply. */
export function compareHref(prev, cur) {
  if (!COMMITMENT.test(prev ?? '') || !COMMITMENT.test(cur ?? '') || prev === cur) return null;
  return `#/search-ux-compare/${prev}/${cur}`;
}
export const commitmentPath = (id, ext = '') => (COMMITMENT.test(id ?? '') ? `/api/commitments/${id}${ext}` : null);

/** "3 new, 1 gone, 2 up" from a run summary (or the baseline note). */
export function runChanges(summary, status) {
  if (status === 'superseded') return 'superseded: the query changed while it ran';
  if (status === 'baseline') return summary?.baselinePartial ? 'baseline set (partial list)' : 'baseline set';
  const s = summary ?? {};
  const parts = [];
  if (s.new) parts.push(`${s.new} new`);
  if (s.gone) parts.push(`${s.gone} gone`);
  if (s.up) parts.push(`${s.up} up`);
  if (s.down) parts.push(`${s.down} down`);
  return parts.join(', ') || (status === 'ok' ? 'no changes' : '');
}

/**
 * What a run held back or did besides its alerts, for a note under its changes: settle passes, incomplete values (an
 * adapter or price source did not answer for some rows after every pass), drops held (and those alerted anyway after
 * runs in a row), new rows waiting for a complete value, rows a partial previous list may only have missed, and
 * references taken again because the valuation setup changed. '' when there is nothing to say.
 */
export function runHeld(summary) {
  const s = summary ?? {};
  const parts = [];
  if (Number(s.passes) > 1) parts.push(`${s.passes} passes`);
  if (s.unsettled) parts.push(`${s.unsettled} ${s.unsettled === 1 ? 'value' : 'values'} incomplete`);
  if (s.heldDown) parts.push(`${s.heldDown} ${s.heldDown === 1 ? 'drop' : 'drops'} held${s.unmeasured ? ` (${s.unmeasured} not measured: no answer for the core’s reads)` : ''}`);
  if (s.heldAlerted) parts.push(`${s.heldAlerted} held ${s.heldAlerted === 1 ? 'drop' : 'drops'} alerted (runs in a row)`);
  if (s.unknown) parts.push(`${s.unknown} ${s.unknown === 1 ? 'value' : 'values'} could not be measured (alerted)`);
  if (s.heldNew) parts.push(`${s.heldNew} new ${s.heldNew === 1 ? 'match waits' : 'matches wait'} for a complete value`);
  if (s.filled) parts.push(`${s.filled} taken in (the previous list was partial)`);
  if (s.revalued) parts.push(`${s.revalued} ${s.revalued === 1 ? 'value' : 'values'} re-based: ${typeof s.setupChange === 'string' && s.setupChange ? s.setupChange.slice(0, 200) : 'the valuation setup changed'}`);
  for (const c of Array.isArray(s.staleChains) ? s.staleChains.slice(0, 5) : [])
    parts.push(`chain ${Number(c?.chainId) || '?'}: head unreadable, values reused${Number.isInteger(c?.block) ? ` from block ${c.block}` : ''} (may be hours old)`);
  return parts.join(' · ');
}

/** Where an item of a discovery alert came from, in words. */
export function discoveryVia(it) {
  if (it?.via === 'factory') return 'factory child';
  if (it?.via === 'sourcify') return 'newly verified (Sourcify)';
  return 'newly verified';
}

/**
 * What a chain's last discovery run says, for the Discovery card: the counts, the errors (count, first one, all of
 * them for a tooltip) and the notes. `r` is the stored lastResult (or null).
 */
export function discoveryLastRun(r) {
  if (!r || typeof r !== 'object') return null;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const errors = Array.isArray(r.errors) ? r.errors.filter((e) => typeof e === 'string').map((e) => e.slice(0, 400)) : [];
  const notes = Array.isArray(r.notes) ? r.notes.filter((e) => typeof e === 'string').map((e) => e.slice(0, 400)) : [];
  const via = Array.isArray(r.newest) ? [...new Set(r.newest.map((x) => x?.via).filter((v) => v === 'blockscout' || v === 'sourcify'))] : [];
  return {
    counts: `${n(r.newAddresses)} new · ${n(r.fetched)} fetched · ${n(r.etherscanCalls)} calls${r.stoppedBy ? ` · stopped: ${r.stoppedBy}` : ''}${via.length ? ` · via ${via.map((v) => (v === 'sourcify' ? 'Sourcify' : 'Blockscout')).join(' + ')}` : ''}`,
    failed: r.listingFailed === true,
    errors,
    notes,
  };
}

/** The job params of a discovery Run now from a card row's values (what the row shows, saved or not). */
export function discoveryRunParams(chainId, v) {
  const p = { chainId, trigger: 'manual' };
  const langs = Array.isArray(v?.languages) ? v.languages.filter((l) => l === 'vyper' || l === 'solidity') : [];
  if (langs.length === 1) p.language = langs[0];
  else if (langs.length === 2) p.languages = langs;
  for (const k of ['maxPages', 'maxFactories', 'maxFetch', 'maxEtherscanCalls']) if (Number.isInteger(v?.[k]) && v[k] >= 0) p[k] = v[k];
  return p;
}

/**
 * How a discovery alert's item is shown: the link label (the contract's name, else its short address) and whether the
 * short address follows it (only after a name: an unnamed item would show it twice). `short` shortens an address.
 */
export function discoveryLabel(it, short) {
  const name = typeof it?.name === 'string' ? plainName(it.name) : '';
  return name ? { label: name, address: true } : { label: short(String(it?.address ?? '')), address: false };
}

/** A label for a select option: long names clipped (the select sizes to its longest option). */
export const optionLabel = (s, max = 40) => {
  const t = String(s ?? '');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
