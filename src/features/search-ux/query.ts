/**
 * Query helpers for search-ux: clean an untrusted query (saved searches), the identity of a search (which runs belong
 * to which saved search), and a one-line summary for listings.
 *
 * Everything in a query is user input (and stored commitments hold whatever a caller once sent to POST /api/query),
 * so nothing here trusts types or lengths, and summaries are plain text that callers escape on output.
 */
import * as registry from '../../core/registry.ts';
import { CORE_QUERY_KEYS, conditions, httpError } from '../../core/registry.ts';
import { canonicalJson, conditionFields, validateQuery, type LibCond, type Query } from '../../query/engine.ts';
import { DEFAULT_CHAIN, getChain, isChainId, parseChain, parseChains } from '../../chains.ts';
import { sha256 } from '../../db/db.ts';
import * as regexLimits from '../../query/regex.ts';

/**
 * The regex lengths POST /api/query accepts (src/query/regex.ts REGEX_LIMITS, used by the core HTTP sanitizer). A saved
 * search is run again from the web app (Saved, Recent runs, share links), so it must never hold a regex that route
 * refuses; the CLI and runQuery accept longer ones, but a saved search keeps to what every client can run.
 */
const REGEX_MAX: { source: number; name: number } = (() => {
  const v = (regexLimits as { REGEX_LIMITS?: { source?: unknown; name?: unknown } }).REGEX_LIMITS;
  const n = (x: unknown, d: number) => (typeof x === 'number' && Number.isInteger(x) && x > 0 ? x : d);
  return { source: n(v?.source, 300), name: n(v?.name, 200) };
})();

/**
 * Limits for saved queries. They match the core HTTP sanitizer (src/server/routes-core.ts sanitizeQuery), except that
 * a value the sanitizer would cut or drop (an over-long string, a 13th entry) is a 400 here: a saved search must mean
 * exactly what it says when it runs again.
 */
export const QUERY_LIMITS = {
  item: 300,
  items: 12,
  libraries: 6,
  lib: 80,
  file: 160,
  version: 60,
  compiler: 120,
  label: 120,
  sourceRegex: REGEX_MAX.source,
  nameRegex: REGEX_MAX.name,
  chains: 16,
} as const;

const CORE = new Set(CORE_QUERY_KEYS);
const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
const bad = (msg: string): never => {
  throw httpError(400, msg);
};

function optString(b: Record<string, unknown>, key: string, max: number, { truncate = false } = {}): string | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') return bad(`${key} must be a string`);
  const s = v.trim();
  if (!s) return undefined;
  if (s.length > max) return truncate ? s.slice(0, max) : bad(`${key}: at most ${max} characters`);
  return s;
}

function optList(b: Record<string, unknown>, key: string): string[] | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) return bad(`${key} must be a list of strings`);
  if (v.length > QUERY_LIMITS.items) return bad(`${key}: at most ${QUERY_LIMITS.items} entries`);
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') return bad(`${key} must be a list of strings`);
    const s = x.trim();
    if (s.length > QUERY_LIMITS.item) return bad(`${key}: each entry at most ${QUERY_LIMITS.item} characters`);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.length ? out : undefined;
}

function optBool(b: Record<string, unknown>, key: string): boolean | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') return bad(`${key} must be true or false`);
  return v;
}

const blockValue = (v: unknown, key: string): number | 'latest' => {
  if (v === 'latest' || v === '' || v === null) return 'latest';
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\s*[\d,_ ]{1,20}\s*$/.test(v)) return Number(v.replace(/[,_\s]/g, ''));
  return bad(`${key} must be "latest" or a block number`);
};

/**
 * An untrusted query (a saved search body, a CLI --query) as a Query: core fields checked strictly (a wrong type is a
 * 400, never silently dropped, because dropping a condition would widen the search), fields of registered conditions
 * taken through their sanitize(), anything else refused. Then the core validateQuery() must accept it.
 */
export function cleanQuery(raw: unknown): Query & Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('query must be a JSON object');
  const b = raw as Record<string, unknown>;
  const q: Query & Record<string, unknown> = {};

  if (b.chains !== undefined && b.chains !== null && b.chains !== '') {
    const c = b.chains;
    if (typeof c === 'string') q.chains = parseChains(c.slice(0, 200));
    else if (typeof c === 'number') q.chains = parseChains(c);
    else if (Array.isArray(c)) {
      if (c.length > QUERY_LIMITS.chains) bad(`chains: at most ${QUERY_LIMITS.chains}`);
      if (!c.every((x) => typeof x === 'string' || typeof x === 'number')) bad('chains must be a list of chain ids or names');
      q.chains = parseChains(c as (string | number)[]);
    } else bad('chains must be a list of chain ids or names, or "all"');
  }
  if (b.blocks !== undefined && b.blocks !== null) {
    if (typeof b.blocks !== 'object' || Array.isArray(b.blocks)) bad('blocks must map chain ids to a block number or "latest"');
    const entries = Object.entries(b.blocks as Record<string, unknown>);
    if (entries.length > QUERY_LIMITS.chains) bad(`blocks: at most ${QUERY_LIMITS.chains} chains`);
    const blocks: Record<string, number | 'latest'> = {};
    for (const [k, v] of entries) blocks[String(parseChain(k))] = blockValue(v, `blocks.${k.slice(0, 24)}`);
    if (Object.keys(blocks).length) q.blocks = blocks;
  }
  if (b.language !== undefined && b.language !== null && b.language !== '') {
    if (b.language !== 'vyper' && b.language !== 'solidity') bad('language must be "vyper" or "solidity"');
    q.language = b.language as Query['language'];
  }
  q.compiler = optString(b, 'compiler', QUERY_LIMITS.compiler);
  q.features = optList(b, 'features');
  q.inherits = optList(b, 'inherits');
  if (b.libraries !== undefined && b.libraries !== null) {
    if (!Array.isArray(b.libraries)) bad('libraries must be a list of {file, version?, lib?}');
    const libs = b.libraries as unknown[];
    if (libs.length > QUERY_LIMITS.libraries) bad(`libraries: at most ${QUERY_LIMITS.libraries}`);
    const out: LibCond[] = [];
    for (const l of libs) {
      if (!l || typeof l !== 'object' || Array.isArray(l)) bad('libraries must be a list of {file, version?, lib?}');
      const o = l as Record<string, unknown>;
      const file = optString(o, 'file', QUERY_LIMITS.file);
      if (!file) bad('library: file is required');
      out.push({ lib: optString(o, 'lib', QUERY_LIMITS.lib), file: file as string, version: optString(o, 'version', QUERY_LIMITS.version) });
    }
    if (out.length) q.libraries = out;
  }
  q.sourceRegex = optString(b, 'sourceRegex', QUERY_LIMITS.sourceRegex);
  q.nameRegex = optString(b, 'nameRegex', QUERY_LIMITS.nameRegex);
  const same = optString(b, 'sameCodeAs', 42);
  if (same !== undefined) {
    if (!isAddr(same)) bad('sameCodeAs must be a 0x address');
    q.sameCodeAs = same.toLowerCase();
  }
  if (b.sameCodeChain !== undefined && b.sameCodeChain !== null && b.sameCodeChain !== '') {
    if (typeof b.sameCodeChain !== 'string' && typeof b.sameCodeChain !== 'number') bad('sameCodeChain must be a chain id or name');
    q.sameCodeChain = parseChain(b.sameCodeChain as string | number);
  }
  q.includeProxies = optBool(b, 'includeProxies');
  if (b.block !== undefined && b.block !== null && b.block !== '') q.block = blockValue(b.block, 'block');
  if (b.minUsd !== undefined && b.minUsd !== null && b.minUsd !== '') {
    const m = Number(b.minUsd);
    if (!Number.isFinite(m) || m < 0) bad('minUsd must be a number of dollars, 0 or more');
    if (m > 0) q.minUsd = m;
  }
  if (b.limit !== undefined && b.limit !== null && b.limit !== '') {
    const n = Number(b.limit);
    if (!Number.isInteger(n) || n < 1 || n > 5000) bad('limit must be a whole number from 1 to 5000');
    q.limit = n;
  }
  q.value = optBool(b, 'value');
  q.tokenSelf = optBool(b, 'tokenSelf');
  q.label = optString(b, 'label', QUERY_LIMITS.label, { truncate: true });

  // Registered conditions pick their own fields out of the body (they may throw a 400 themselves).
  const extra = conditionFields(b);
  Object.assign(q, extra);
  // Request options (allowPartial) belong to one request, not to a search: accepted, never kept.
  const known = new Set<string>([...CORE, ...REQUEST_OPTIONS, ...Object.keys(extra), ...conditions().flatMap((c) => [c.key, ...declaredFields(c)])]);
  const unknown = Object.keys(b).filter((k) => !known.has(k));
  if (unknown.length)
    bad(
      `unknown query field${unknown.length > 1 ? 's' : ''} ${unknown
        .slice(0, 5)
        .map((k) => `"${k.slice(0, 40)}"`)
        .join(', ')}: not a core field or a condition registered on this server`,
    );

  for (const k of Object.keys(q)) if (q[k] === undefined) delete q[k];
  const errs = validateQuery(q);
  if (errs.length) bad(errs.join('; ').slice(0, 1000));
  return q;
}

/**
 * The query fields a registered condition owns: the registry's declaredFields() when the core has it, else the
 * condition's own `fields` declaration (a list or a name -> doc record), else its key.
 */
export function declaredFields(c: object & { key: string }): string[] {
  const core = (registry as { declaredFields?: unknown }).declaredFields;
  if (typeof core === 'function') {
    try {
      return Object.keys((core as (x: unknown) => Record<string, unknown>)(c));
    } catch {
      /* fall through to the declaration */
    }
  }
  const f = (c as { fields?: unknown }).fields;
  if (Array.isArray(f)) return f.filter((x): x is string => typeof x === 'string');
  if (f && typeof f === 'object') return Object.keys(f);
  return [c.key];
}

/** Request options of POST /api/query (allowPartial): not part of a query. */
const REQUEST_OPTIONS: readonly string[] = (() => {
  const v = (registry as { REQUEST_OPTION_KEYS?: unknown }).REQUEST_OPTION_KEYS;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : ['allowPartial'];
})();

/** The chains a query searches (Ethereum when none are given), as the engine reads them. */
export function chainsOf(q: Query): number[] {
  const c = Array.isArray(q?.chains) ? q.chains.filter((x) => isChainId(x)) : [];
  return c.length ? [...new Set(c)] : [DEFAULT_CHAIN];
}

const normCompiler = (s: string) => s.replace(/\s+/g, ' ').replace(/\s*\|\|\s*/g, ' || ').trim();
const sortedAlternatives = (g: string) =>
  g
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort()
    .join('|');

/**
 * What makes two queries "the same search": the bug signature, the chains and the blocks they are valued at, and the
 * options that change the list. Cosmetic or output-size fields (label, limit) and core defaults (includeProxies,
 * value and tokenSelf true, block "latest") are left out, so the form's minimal query, the server's sanitized copy
 * and a CLI run of one search share one key.
 */
export function searchIdentity(raw: unknown): Record<string, unknown> {
  const q = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Query & Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const chains = chainsOf(q)
    .slice()
    .sort((a, b) => a - b);
  out.chains = chains;
  const blocks: Record<string, number | 'latest'> = {};
  for (const c of chains) {
    const v = q.blocks && typeof q.blocks === 'object' ? (q.blocks as Record<string, unknown>)[String(c)] : undefined;
    const b = v ?? q.block ?? 'latest';
    blocks[String(c)] = typeof b === 'number' ? b : 'latest';
  }
  if (Object.values(blocks).some((v) => v !== 'latest')) out.blocks = blocks;
  if (typeof q.language === 'string') out.language = q.language;
  if (typeof q.compiler === 'string' && q.compiler.trim()) out.compiler = normCompiler(q.compiler);
  if (Array.isArray(q.features) && q.features.length) out.features = [...new Set(q.features.map(String))].sort();
  if (Array.isArray(q.inherits) && q.inherits.length) out.inherits = [...new Set(q.inherits.map((g) => sortedAlternatives(String(g))))].sort();
  if (Array.isArray(q.libraries) && q.libraries.length)
    out.libraries = q.libraries
      .filter((l) => l && typeof l === 'object' && typeof l.file === 'string')
      .map((l) => canonicalJson({ lib: l.lib || undefined, file: l.file, version: l.version || undefined }))
      .sort();
  for (const k of ['sourceRegex', 'nameRegex'] as const) if (typeof q[k] === 'string' && q[k]) out[k] = q[k];
  if (typeof q.sameCodeAs === 'string' && q.sameCodeAs) out.sameCodeAs = q.sameCodeAs.toLowerCase();
  if (q.sameCodeChain !== undefined && q.sameCodeChain !== null) out.sameCodeChain = q.sameCodeChain;
  if (q.includeProxies === false) out.includeProxies = false;
  if (q.value === false) out.value = false;
  if (q.tokenSelf === false) out.tokenSelf = false;
  if (typeof q.minUsd === 'number' && q.minUsd > 0) out.minUsd = q.minUsd;
  for (const [k, v] of Object.entries(q)) if (!CORE.has(k) && v !== undefined) out[`x:${k}`] = v;
  return out;
}

/** A short stable key for searchIdentity(): runs and saved searches with equal keys are the same search. */
export const queryKey = (q: unknown): string => sha256(canonicalJson(searchIdentity(q))).slice(0, 32);

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const shortAddr = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const chainShort = (id: number) => {
  try {
    return getChain(id).name;
  } catch {
    return `chain ${String(id).slice(0, 12)}`;
  }
};

/** "vyper · compiler 0.2.15 || 0.3.0 · vy:nonreentrant-shared-key · Ethereum @ 17,802,130", at most 240 characters. */
export function summarize(raw: unknown): string {
  const q = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Query & Record<string, unknown>;
  const parts: string[] = [];
  const s = (v: unknown, n = 60) => clip(typeof v === 'string' ? v : JSON.stringify(v) ?? '', n);
  if (typeof q.sameCodeAs === 'string') parts.push(`same code as ${shortAddr(q.sameCodeAs)}${typeof q.sameCodeChain === 'number' ? ` (${chainShort(q.sameCodeChain)})` : ''}`);
  if (typeof q.language === 'string') parts.push(q.language);
  if (typeof q.compiler === 'string') parts.push(`compiler ${s(q.compiler, 60)}`);
  if (Array.isArray(q.features)) for (const f of q.features.slice(0, 6)) parts.push(s(f, 50));
  if (Array.isArray(q.inherits)) for (const g of q.inherits.slice(0, 4)) parts.push(`inherits ${s(g, 60)}`);
  if (Array.isArray(q.libraries))
    for (const l of q.libraries.slice(0, 4)) if (l && typeof l === 'object') parts.push(`${l.lib ? `${s(l.lib, 40)}:` : ''}${s(l.file, 60)}${l.version ? ` ${s(l.version, 20)}` : ''}`);
  if (typeof q.sourceRegex === 'string') parts.push(`source /${s(q.sourceRegex, 40)}/`);
  if (typeof q.nameRegex === 'string') parts.push(`name /${s(q.nameRegex, 40)}/`);
  for (const [k, v] of Object.entries(q)) if (!CORE.has(k) && v !== undefined) parts.push(`${s(k, 30)}=${s(v, 40)}`);
  if (typeof q.minUsd === 'number' && q.minUsd > 0) parts.push(`min $${Math.round(q.minUsd).toLocaleString('en-US')}`);
  const chains = chainsOf(q);
  const blockOf = (c: number) => {
    const v = q.blocks && typeof q.blocks === 'object' ? (q.blocks as Record<string, unknown>)[String(c)] : undefined;
    const b = v ?? q.block ?? 'latest';
    return typeof b === 'number' ? b.toLocaleString('en-US') : 'latest';
  };
  parts.push(chains.map((c) => `${chainShort(c)} @ ${blockOf(c)}`).join(', '));
  return clip(parts.join(' · '), 240);
}
