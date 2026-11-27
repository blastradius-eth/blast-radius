/**
 * Creating and changing watchlists: validation of untrusted input (HTTP bodies, CLI flags) and the writes.
 */
import { now, stmt, tx } from '../../db/db.ts';
import { httpError, type Query } from '../../core/registry.ts';
import {
  DEFAULT_INTERVAL_SEC,
  DEFAULT_RULES,
  MAX_WATCHLISTS,
  MAX_WEBHOOKS_PER_WATCH,
  NAME_MAX,
  normalizeRules,
  parseInterval,
  plainName,
  queryChainsOf,
  queryKey,
  sanitizeWatchQuery,
  type Rules,
} from './logic.ts';
import { getWatchRow, listJson, parseJson, requireWatch, setChains, setWebhooks, webhookIdsOf, type WatchJson } from './store.ts';
import { webhookExists } from './webhooks.ts';

const FIELDS = ['name', 'query', 'interval', 'intervalSec', 'rules', 'enabled', 'webhookIds', 'runNow'];

function cleanName(v: unknown, required: boolean): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) throw httpError(400, 'name is required');
    return undefined;
  }
  if (typeof v !== 'string') throw httpError(400, 'name must be a string');
  const s = plainName(v);
  if (!s) {
    if (required) throw httpError(400, 'name is required');
    return undefined;
  }
  if (s.length > NAME_MAX) throw httpError(400, `name: at most ${NAME_MAX} characters (got ${s.length})`);
  return s;
}

function cleanWebhookIds(v: unknown): number[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw httpError(400, 'webhookIds must be a list of webhook ids');
  const ids = [...new Set(v.map((x) => (typeof x === 'string' && /^\d{1,9}$/.test(x) ? Number(x) : x)))];
  if (ids.length > MAX_WEBHOOKS_PER_WATCH) throw httpError(400, `webhookIds: at most ${MAX_WEBHOOKS_PER_WATCH} per watchlist`);
  for (const id of ids) {
    if (!Number.isInteger(id) || (id as number) < 1) throw httpError(400, 'webhookIds must be a list of webhook ids');
    if (!webhookExists(id as number)) throw httpError(400, `webhookIds: no webhook ${id}`);
  }
  return ids as number[];
}

function cleanBool(v: unknown, what: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw httpError(400, `${what} must be true or false`);
  return v;
}

const intervalOf = (b: Record<string, unknown>): number | undefined =>
  b.interval !== undefined && b.interval !== null && b.interval !== '' ? parseInterval(b.interval) : b.intervalSec !== undefined ? parseInterval(b.intervalSec, 'intervalSec') : undefined;

function checkBody(b: unknown): Record<string, unknown> {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw httpError(400, 'Send a JSON object');
  const unknown = Object.keys(b).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw httpError(400, `unknown field ${JSON.stringify(unknown[0].slice(0, 40))} (known: ${FIELDS.join(', ')})`);
  return b as Record<string, unknown>;
}

/** Create a watchlist. A new enabled watchlist is due at once: its first run sets the baseline. */
export function createList(body: unknown): WatchJson {
  const b = checkBody(body);
  const name = cleanName(b.name, true)!;
  if (b.query === undefined) throw httpError(400, 'query is required (a query object, as POST /api/query takes)');
  const { query, minUsd } = sanitizeWatchQuery(b.query);
  const interval = intervalOf(b) ?? DEFAULT_INTERVAL_SEC;
  const rules = normalizeRules(b.rules, minUsd !== undefined ? { ...DEFAULT_RULES, minUsd } : DEFAULT_RULES);
  const enabled = cleanBool(b.enabled, 'enabled') ?? true;
  cleanBool(b.runNow, 'runNow');
  const hooks = cleanWebhookIds(b.webhookIds) ?? [];
  const t = now();
  const id = tx(() => {
    const n = (stmt('SELECT COUNT(*) n FROM watch_lists').get() as { n: number }).n;
    if (n >= MAX_WATCHLISTS) throw httpError(400, `At most ${MAX_WATCHLISTS} watchlists; delete one first`);
    const r = stmt('INSERT INTO watch_lists(name, query, interval_sec, rules, enabled, created_at, updated_at, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      name,
      queryKey(query),
      interval,
      JSON.stringify(rules),
      enabled ? 1 : 0,
      t,
      t,
      t,
    );
    const id = Number(r.lastInsertRowid);
    setChains(id, queryChainsOf(query));
    setWebhooks(id, hooks);
    return id;
  });
  return listJson(getWatchRow(id)!);
}

/** Whether a stored query (JSON) is the same watch as `q`: compared canonically, so key order never matters. */
function sameQuery(stored: string, q: Query): boolean {
  try {
    return queryKey(JSON.parse(stored)) === queryKey(q);
  } catch {
    return false;
  }
}

/**
 * Change a watchlist. A new query starts over: the baseline is dropped, the query epoch moves on (a run of the old
 * query still in progress then stores nothing), and the next run (due at once) sets a new baseline, raising no
 * new-match alerts. The same query sent back (in any key order, as GET returns it) changes nothing. A new interval
 * counts from the last run; a watchlist that never ran stays due at once.
 */
export function updateList(id: number, body: unknown): WatchJson {
  const b = checkBody(body);
  const w = requireWatch(id);
  const t = now();
  const name = cleanName(b.name, false) ?? w.name;
  let query: Query | null = null;
  let rules: Rules = { ...DEFAULT_RULES, ...parseJson<Partial<Rules>>(w.rules, {}) };
  if (b.query !== undefined) {
    const s = sanitizeWatchQuery(b.query);
    query = s.query;
    if (s.minUsd !== undefined) rules = { ...rules, minUsd: s.minUsd };
  }
  rules = normalizeRules(b.rules, rules);
  const interval = intervalOf(b) ?? w.interval_sec;
  const enabled = cleanBool(b.enabled, 'enabled') ?? w.enabled === 1;
  const hooks = cleanWebhookIds(b.webhookIds);
  const changedQuery = query !== null && !sameQuery(w.query, query);
  const neverRan = w.last_run_at === null;
  let next = w.next_run_at ?? t;
  if (interval !== w.interval_sec) next = neverRan ? Math.min(next, t) : Math.max(t, w.last_run_at! + interval);
  if (enabled && w.enabled !== 1 && (next < t || neverRan)) next = Math.min(next, t);
  if (changedQuery) next = t;
  tx(() => {
    stmt('UPDATE watch_lists SET name = ?, interval_sec = ?, rules = ?, enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?').run(
      name,
      interval,
      JSON.stringify(rules),
      enabled ? 1 : 0,
      next,
      t,
      id,
    );
    if (changedQuery && query) {
      stmt(
        `UPDATE watch_lists SET query = ?, epoch = epoch + 1, baseline = NULL, baseline_cut = NULL, baseline_at = NULL, baseline_rows = 0, baseline_partial = 0,
           baseline_started_at = NULL, factories = NULL, last_commitment_id = NULL, fail_streak = 0 WHERE id = ?`,
      ).run(queryKey(query), id);
      setChains(id, queryChainsOf(query));
    }
    if (hooks) setWebhooks(id, hooks);
  });
  return listJson(getWatchRow(id)!);
}

/** Link webhooks to watchlists (CLI `watch webhook add --watch`, POST /api/watch/webhooks {watchIds}). */
export function linkWebhook(webhookId: number, watchIds: number[]) {
  tx(() => {
    for (const w of watchIds) {
      requireWatch(w);
      const ids = new Set(webhookIdsOf(w));
      ids.add(webhookId);
      if (ids.size > MAX_WEBHOOKS_PER_WATCH) throw httpError(400, `watchlist ${w} already has ${MAX_WEBHOOKS_PER_WATCH} webhooks`);
      setWebhooks(w, [...ids]);
    }
  });
}
