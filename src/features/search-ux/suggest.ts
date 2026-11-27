/**
 * Autocomplete values from the core index: code features, inherited contract names, library packages and files,
 * compiler versions and contract names, each with how many contracts carry it.
 *
 * Each (field, chain) list is built with one GROUP BY over the core tables and kept in memory for a minute, so a
 * warm lookup is a scan of a small in-memory array (well under a millisecond on the full index). Matching is
 * case-insensitive: values that start with the prefix come first, then values with a word that starts with it
 * ("nonre" finds "vy:nonreentrant", "Multicall" finds "utils/Multicall.sol"); both by count. A list is capped at
 * 50,000 values; when the cap cut values off, a LIKE-escaped prefix query over the table fills in what the cached
 * part could not.
 */
import { httpError } from '../../core/registry.ts';
import { stmt } from '../../db/db.ts';

export const SUGGEST_FIELDS = ['features', 'inherits', 'libraries', 'libFiles', 'compiler', 'names'] as const;
export type SuggestField = (typeof SUGGEST_FIELDS)[number];
export type Suggestion = { value: string; count: number; detail?: string };

export const SUGGEST_LIMITS = { prefix: 120, limit: 50, defaultLimit: 10 } as const;
/** How long a built list is reused, and how many values it keeps (most common first). */
const settings = { ttlMs: 60_000, maxValues: 50_000 };

type Entry = { v: string; lc: string; n: number; d?: string };
type List = { at: number; entries: Entry[]; capped: boolean; ms: number };
const cache = new Map<string, List>();

/** Escape a LIKE pattern's wildcards (\ is the escape character: use with ESCAPE '\'). */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const chainSql = (chainId: number | null, col = 'chain_id') => (chainId === null ? { where: '', params: [] as number[] } : { where: ` AND ${col} = ?`, params: [chainId] });

/** Distinct values with counts, most common first, at most `max` (plus whether more exist). */
function build(field: SuggestField, chainId: number | null, max: number, likePrefix: string | null = null): { entries: Entry[]; capped: boolean } {
  const c = chainSql(chainId);
  const like = likePrefix === null ? null : `${likeEscape(likePrefix)}%`;
  let rows: { v: string; n: number; d?: string | null }[] = [];
  switch (field) {
    case 'features':
      rows = stmt(
        `SELECT feature AS v, COUNT(*) AS n FROM features WHERE (feature < 'inherits:' OR feature >= 'inherits;')${c.where}${like ? " AND feature LIKE ? ESCAPE '\\'" : ''} GROUP BY feature ORDER BY n DESC, v LIMIT ?`,
      ).all(...c.params, ...(like ? [like] : []), max + 1) as typeof rows;
      break;
    case 'inherits':
      rows = stmt(
        `SELECT substr(feature, 10) AS v, COUNT(*) AS n FROM features WHERE feature >= 'inherits:' AND feature < 'inherits;'${c.where}${like ? " AND feature LIKE ? ESCAPE '\\'" : ''} GROUP BY feature ORDER BY n DESC, v LIMIT ?`,
      ).all(...c.params, ...(like ? [`inherits:${like}`] : []), max + 1) as typeof rows;
      break;
    case 'libraries':
      rows = stmt(
        `SELECT lib AS v, COUNT(DISTINCT chain_id || ':' || address) AS n FROM files WHERE lib IS NOT NULL AND lib != ''${c.where}${like ? " AND lib LIKE ? ESCAPE '\\'" : ''} GROUP BY lib ORDER BY n DESC, v LIMIT ?`,
      ).all(...c.params, ...(like ? [like] : []), max + 1) as typeof rows;
      break;
    case 'libFiles': {
      // One entry per file; the detail lists the packages and the most common versions seen.
      const raw = stmt(
        `SELECT lib_file AS f, lib, lib_version AS ver, COUNT(*) AS n FROM files WHERE lib_file IS NOT NULL AND lib_file != ''${c.where}${like ? " AND lib_file LIKE ? ESCAPE '\\'" : ''} GROUP BY lib_file, lib, lib_version`,
      ).all(...c.params, ...(like ? [like] : [])) as { f: string; lib: string | null; ver: string | null; n: number }[];
      const by = new Map<string, { n: number; libs: Map<string, number>; vers: Map<string, number> }>();
      for (const r of raw) {
        const e = by.get(r.f) ?? { n: 0, libs: new Map(), vers: new Map() };
        e.n += r.n;
        if (r.lib) e.libs.set(r.lib, (e.libs.get(r.lib) ?? 0) + r.n);
        if (r.ver) e.vers.set(r.ver, (e.vers.get(r.ver) ?? 0) + r.n);
        by.set(r.f, e);
      }
      const top = (m: Map<string, number>, k: number) =>
        [...m.entries()]
          .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
          .slice(0, k)
          .map(([v, n]) => `${v} (${n})`)
          .join(', ');
      rows = [...by.entries()]
        .map(([v, e]) => ({ v, n: e.n, d: [e.vers.size ? `versions ${top(e.vers, 4)}` : 'version unknown', top(e.libs, 2)].filter(Boolean).join(' · ') }))
        .sort((x, y) => y.n - x.n || (x.v < y.v ? -1 : x.v > y.v ? 1 : 0))
        .slice(0, max + 1);
      break;
    }
    case 'compiler':
      rows = stmt(
        `SELECT compiler_version AS v, COUNT(*) AS n, group_concat(DISTINCT language) AS d FROM contracts WHERE compiler_version IS NOT NULL AND compiler_version != ''${c.where}${like ? " AND compiler_version LIKE ? ESCAPE '\\'" : ''} GROUP BY compiler_version ORDER BY n DESC, v LIMIT ?`,
      ).all(...c.params, ...(like ? [like] : []), max + 1) as typeof rows;
      break;
    case 'names':
      rows = stmt(
        `SELECT name AS v, COUNT(*) AS n FROM contracts WHERE name IS NOT NULL AND name != ''${c.where}${like ? " AND name LIKE ? ESCAPE '\\'" : ''} GROUP BY name ORDER BY n DESC, v LIMIT ?`,
      ).all(...c.params, ...(like ? [like] : []), max + 1) as typeof rows;
      break;
  }
  const capped = rows.length > max;
  return {
    entries: rows.slice(0, max).map((r) => ({ v: String(r.v), lc: String(r.v).toLowerCase(), n: Number(r.n), ...(r.d ? { d: String(r.d) } : {}) })),
    capped,
  };
}

function list(field: SuggestField, chainId: number | null): List & { cached: boolean } {
  const k = `${field}|${chainId ?? 'all'}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < settings.ttlMs) return { ...hit, cached: true };
  const t0 = performance.now();
  const { entries, capped } = build(field, chainId, settings.maxValues);
  const l: List = { at: Date.now(), entries, capped, ms: Math.round((performance.now() - t0) * 10) / 10 };
  cache.set(k, l);
  return { ...l, cached: false };
}

/** Forget cached lists (tests, or after a big ingest). */
export function clearSuggestCache(): void {
  cache.clear();
}

/** Change the cache TTL or the per-list cap (tests; an operator tuning a very large index). Clears the cache. */
export function configureSuggest(o: { ttlMs?: number; maxValues?: number }): void {
  if (o.ttlMs !== undefined && Number.isFinite(o.ttlMs) && o.ttlMs >= 0) settings.ttlMs = o.ttlMs;
  if (o.maxValues !== undefined && Number.isInteger(o.maxValues) && o.maxValues >= 1) settings.maxValues = o.maxValues;
  cache.clear();
}

const BOUNDARY = /[^a-z0-9]/;

/** Rank cached entries for a prefix: starts-with first, then word-start matches; each group by count. */
function pick(entries: Entry[], prefix: string, limit: number): Entry[] {
  const p = prefix.toLowerCase();
  if (!p) return entries.slice(0, limit);
  const starts: Entry[] = [];
  const words: Entry[] = [];
  for (const e of entries) {
    if (e.lc.startsWith(p)) {
      if (starts.length < limit) starts.push(e);
    } else if (words.length < limit) {
      let i = e.lc.indexOf(p, 1);
      while (i > 0) {
        // a word starts after a separator (: / - _ . @ space), or at a capital after a lower-case letter or digit
        if (BOUNDARY.test(e.lc[i - 1]) || (/[A-Z]/.test(e.v[i]) && /[a-z0-9]/.test(e.v[i - 1]))) {
          words.push(e);
          break;
        }
        i = e.lc.indexOf(p, i + 1);
      }
    }
    if (starts.length >= limit) break;
  }
  return [...starts, ...words].slice(0, limit);
}

export function parseField(v: unknown): SuggestField {
  if (typeof v !== 'string' || !(SUGGEST_FIELDS as readonly string[]).includes(v)) throw httpError(400, `field must be one of ${SUGGEST_FIELDS.join(', ')}`);
  return v as SuggestField;
}

export function suggest(field: SuggestField, prefix: string, opts: { chainId?: number | null; limit?: number } = {}): { field: SuggestField; prefix: string; chainId: number | null; items: Suggestion[]; cached: boolean; buildMs: number; tookMs: number } {
  const t0 = performance.now();
  if (typeof prefix !== 'string') throw httpError(400, 'prefix must be a string');
  if (prefix.length > SUGGEST_LIMITS.prefix) throw httpError(400, `prefix: at most ${SUGGEST_LIMITS.prefix} characters`);
  const p = prefix.trim();
  const limit = Math.min(SUGGEST_LIMITS.limit, Math.max(1, Math.floor(opts.limit ?? SUGGEST_LIMITS.defaultLimit)));
  const chainId = opts.chainId ?? null;
  const l = list(field, chainId);
  let got = pick(l.entries, p, limit);
  if (l.capped && p && got.length < limit) {
    // The cache holds only the most common values: ask the table for rarer ones with this exact prefix.
    const seen = new Set(got.map((e) => e.v));
    for (const e of build(field, chainId, limit, p).entries) if (!seen.has(e.v) && got.length < limit) got.push(e);
    got = got.slice(0, limit);
  }
  return {
    field,
    prefix: p,
    chainId,
    items: got.map((e) => ({ value: e.v, count: e.n, ...(e.d ? { detail: e.d } : {}) })),
    cached: l.cached,
    buildMs: l.ms,
    tookMs: Math.round((performance.now() - t0) * 100) / 100,
  };
}
