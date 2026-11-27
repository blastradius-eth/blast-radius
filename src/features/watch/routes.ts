/**
 * HTTP routes, all under /api/watch/. Write routes (POST/PUT/PATCH/DELETE) need the admin token when one is set;
 * reads need the API token. Every capture is a bounded digit run, every list and page is capped, and every value
 * reaches SQL as a bound parameter.
 */
import { httpError, type Ctx, type JsonSchema, type Route } from '../../core/registry.ts';
import { getJob, submitJob } from '../../core/jobs.ts';
import { chainIds, parseChain } from '../../chains.ts';
import { now } from '../../db/db.ts';
import {
  ALERT_KINDS,
  DEFAULT_INTERVAL_SEC,
  DEFAULT_RULES,
  DISCOVERY_DEFAULTS,
  DISCOVERY_LIMITS,
  MAX_INTERVAL_SEC,
  MAX_WATCHLISTS,
  MAX_WEBHOOKS,
  MAX_WEBHOOKS_PER_WATCH,
  MIN_INTERVAL_SEC,
  WATCH_ROW_LIMIT,
  updateDiscoverySettings,
  type AlertKind,
} from './logic.ts';
import { createList, linkWebhook, updateList } from './lists.ts';
import {
  alertCounts,
  alertJson,
  alertsOfRun,
  allLists,
  deleteList,
  discoveryState,
  getDiscoverySettings,
  getRun,
  listAlerts,
  listJson,
  listRuns,
  markRead,
  requireWatch,
  runJson,
  saveDiscoverySettings,
} from './store.ts';
import {
  EVENT_ALERTS,
  EVENT_TEST,
  createWebhook,
  deleteWebhook,
  hookJson,
  listDeliveries,
  listHooks,
  requireHook,
  rotateSecret,
  sendTest,
  updateWebhook,
} from './webhooks.ts';
import { schedulerOff, tickMs } from './run.ts';
import { discoverySource, effectiveEveryMin } from './sources.ts';

/* ------------------------------------------------------------------ input helpers */

const ID = '(\\d{1,9})';
const intParam = (ctx: Ctx, i = 0): number => {
  const n = Number(ctx.params[i]);
  if (!Number.isSafeInteger(n) || n < 1) throw httpError(404, 'Not found');
  return n;
};

/** A whole-number query-string value within bounds (absent: the default). */
function qInt(ctx: Ctx, name: string, dflt: number, min: number, max: number): number {
  const v = ctx.url.searchParams.get(name);
  if (v === null || v === '') return dflt;
  if (!/^\d{1,12}$/.test(v)) throw httpError(400, `${name} must be a whole number`);
  const n = Number(v);
  if (n < min || n > max) throw httpError(400, `${name} must be from ${min} to ${max}`);
  return n;
}
function qOptInt(ctx: Ctx, name: string, max = 999_999_999): number | undefined {
  const v = ctx.url.searchParams.get(name);
  if (v === null || v === '') return undefined;
  if (!/^\d{1,12}$/.test(v) || Number(v) < 1 || Number(v) > max) throw httpError(400, `${name} must be an id`);
  return Number(v);
}
function qBool(ctx: Ctx, name: string): boolean | undefined {
  const v = ctx.url.searchParams.get(name);
  if (v === null || v === '') return undefined;
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  throw httpError(400, `${name} must be 1 or 0`);
}
function qKind(ctx: Ctx): AlertKind | undefined {
  const v = ctx.url.searchParams.get('kind');
  if (v === null || v === '') return undefined;
  if (!(ALERT_KINDS as readonly string[]).includes(v)) throw httpError(400, `kind must be one of ${ALERT_KINDS.join(', ')}`);
  return v as AlertKind;
}
function qTarget(ctx: Ctx): { chainId?: number; address?: string } {
  const chain = ctx.url.searchParams.get('chain');
  const address = ctx.url.searchParams.get('address');
  if (!address) return {};
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw httpError(400, 'address must be a 0x address');
  return { chainId: chain ? parseChain(chain.slice(0, 24)) : 1, address: address.toLowerCase() };
}

async function objectBody(ctx: Ctx): Promise<Record<string, unknown>> {
  const b = await ctx.body();
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw httpError(400, 'Send a JSON object');
  return b as Record<string, unknown>;
}

/* ------------------------------------------------------------------ schemas (documentation) */

const idParam = (what: string): JsonSchema => ({ type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d{1,9}$', description: `${what} id`, example: '1' }] });
const int = { type: 'integer' };
const str = { type: 'string' };
const nint = { type: ['integer', 'null'] };
const nstr = { type: ['string', 'null'] };
const RULES_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    minUsd: { type: 'number', minimum: 0, description: 'new-match alerts only for rows worth at least this much (USD)', default: DEFAULT_RULES.minUsd },
    changePct: { type: ['number', 'null'], minimum: 1, description: 'value alerts when a row moved this many percent from its reference value (null: off)', default: DEFAULT_RULES.changePct },
    changeMinUsd: { type: 'number', minimum: 0, description: 'and the larger of the two values is at least this much', default: DEFAULT_RULES.changeMinUsd },
    gone: { type: 'boolean', description: 'alert when a row leaves the list', default: DEFAULT_RULES.gone },
  },
};
const LIST_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: int,
    name: str,
    query: { type: 'object', description: 'the Query each run executes (at latest, with the watch row limit)' },
    summary: str,
    chains: { type: 'array', items: int },
    intervalSec: int,
    interval: { type: 'string', example: '6h' },
    rules: RULES_SCHEMA,
    enabled: { type: 'boolean' },
    webhookIds: { type: 'array', items: int },
    createdAt: int,
    updatedAt: int,
    nextRunAt: nint,
    lastRunAt: nint,
    lastRunId: nint,
    lastStatus: { type: ['string', 'null'], enum: ['baseline', 'ok', 'failed', null] },
    lastError: nstr,
    lastCommitmentId: nstr,
    baselineAt: nint,
    baselineRows: int,
    failStreak: int,
    running: { type: 'boolean' },
    unread: { type: 'integer', description: 'unread alerts of this watchlist' },
  },
};
const RUN_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: int,
    watchId: int,
    status: { enum: ['running', 'baseline', 'ok', 'failed', 'cancelled', 'superseded'], description: 'superseded: the query changed while it ran (nothing stored)' },
    trigger: { enum: ['schedule', 'manual', 'cli', 'discovery', 'create'] },
    jobId: nstr,
    startedAt: int,
    finishedAt: nint,
    tookMs: nint,
    commitmentId: { type: ['string', 'null'], description: 'the hash commitment of this run (GET /api/commitments/<id>)' },
    prevCommitmentId: { type: ['string', 'null'], description: "the previous run's commitment (compare the two in #/search-ux-compare/<prev>/<id>)" },
    blocks: { type: 'object' },
    deployments: nint,
    returned: nint,
    totalUsd: { type: ['number', 'null'] },
    truncated: { type: 'boolean' },
    partial: { type: 'boolean' },
    summary: {
      type: 'object',
      description:
        'baseline, new, gone, up, down, suppressed, belowMin, carried, unsettled (rows with an incomplete value after the last pass), heldDown, heldAlerted (held drops alerted after two runs), rebased, sameBlock, heldNew, filled, revalued and setupChange (references taken again: the valuation setup changed), passes (query passes at the same blocks), confirmAt (seconds to the confirmation run while a drop is held, else null), prevPartial, baselinePartial, valuesIncomplete, settledVia, alerts, alertsDropped, deliveries, warnings',
    },
    error: nstr,
  },
};
const ALERT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: int,
    watchId: nint,
    watchName: nstr,
    runId: nint,
    commitmentId: nstr,
    kind: { enum: [...ALERT_KINDS] },
    chainId: nint,
    address: nstr,
    details: {
      type: 'object',
      description:
        'name, match, usd, previousUsd, referenceUsd, referenceBlock, changePct, block; incomplete and missing (the valuation parts that did not answer), referenceIncomplete, held and heldRuns (a drop alerted after two runs in a row held it), ... (contract names are attacker-controlled: escape them)',
    },
    createdAt: int,
    readAt: nint,
  },
};
const HOOK_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: int,
    name: str,
    url: { type: 'string', description: 'masked: scheme, host and the last 4 characters of the path' },
    host: str,
    enabled: { type: 'boolean' },
    createdAt: int,
    updatedAt: int,
    secretAt: int,
    failCount: { type: 'integer', description: 'failed deliveries in a row (10 turn the webhook off)' },
    disabledReason: nstr,
    lastDeliveryAt: nint,
    lastStatus: nstr,
    watchIds: { type: 'array', items: int },
  },
};
const DELIVERY_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'X-Blast-Delivery' },
    webhookId: int,
    watchId: nint,
    runId: nint,
    event: { enum: [EVENT_ALERTS, EVENT_TEST] },
    alertCount: int,
    more: int,
    status: { enum: ['pending', 'sending', 'ok', 'failed', 'skipped', 'unconfirmed'], description: 'unconfirmed: sent, but the answer was too large to read its status' },
    attempts: int,
    httpStatus: nint,
    durationMs: nint,
    errorCode: { type: ['string', 'null'], description: 'http, redirect, timeout, dns, network, blocked, bad-url, too-large, secret; skipped: gone, disabled, unlinked' },
    error: nstr,
    responseExcerpt: { type: ['string', 'null'], description: 'at most 200 characters of the answer, control characters removed (untrusted: escape it)' },
    attemptLog: { type: 'array' },
    createdAt: int,
    finishedAt: nint,
  },
};
const LIST_BODY: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', maxLength: 120 },
    query: { type: 'object', description: 'a Query as POST /api/query takes it (registered condition fields included); block, blocks and limit are ignored, minUsd becomes rules.minUsd' },
    interval: { type: ['string', 'integer'], description: `seconds or a duration (5m, 6h, 1d); at least ${MIN_INTERVAL_SEC} s, at most ${MAX_INTERVAL_SEC} s`, default: '6h' },
    intervalSec: { type: 'integer', minimum: MIN_INTERVAL_SEC, maximum: MAX_INTERVAL_SEC },
    rules: RULES_SCHEMA,
    enabled: { type: 'boolean', default: true },
    webhookIds: { type: 'array', items: int, maxItems: MAX_WEBHOOKS_PER_WATCH },
    runNow: { type: 'boolean', description: 'create: submit the first run (the baseline) at once' },
  },
};
const SIGNING = {
  headers: ['X-Blast-Event', 'X-Blast-Delivery', 'X-Blast-Timestamp', 'X-Blast-Signature'],
  signature: 'X-Blast-Signature: sha256=<hex of HMAC-SHA256(secret, "<X-Blast-Delivery>.<X-Blast-Timestamp>.<raw body>")>',
  advice: 'Recompute over the raw body before parsing, compare in constant time, reject timestamps more than 5 minutes old, and drop a delivery id you already handled (it is signed, and the same on every retry).',
};

/* ------------------------------------------------------------------ routes */

export const ROUTES: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/watch\/lists$/,
    describe: 'Watchlists, with their last and next run and unread alerts',
    response: { type: 'object', properties: { lists: { type: 'array', items: LIST_SCHEMA }, limits: { type: 'object' } } },
    handler: (ctx) =>
      ctx.send(200, {
        lists: allLists().map(listJson),
        limits: { maxWatchlists: MAX_WATCHLISTS, minIntervalSec: MIN_INTERVAL_SEC, maxIntervalSec: MAX_INTERVAL_SEC, defaultIntervalSec: DEFAULT_INTERVAL_SEC, rowLimit: WATCH_ROW_LIMIT, defaultRules: DEFAULT_RULES },
        now: now(),
      }),
  },
  {
    method: 'POST',
    path: /^\/api\/watch\/lists$/,
    rateLimit: 30,
    describe: 'Create a watchlist: {"name", "query", "interval"?, "rules"?, "enabled"?, "webhookIds"?, "runNow"?}',
    body: { ...LIST_BODY, required: ['name', 'query'] },
    response: { type: 'object', properties: { list: LIST_SCHEMA, job: { type: ['object', 'null'] } } },
    handler: async (ctx) => {
      const b = await objectBody(ctx);
      const list = createList(b);
      let job = null;
      // An explicit request: the baseline run starts whether or not the list runs on a schedule.
      if (b.runNow === true) job = getJob(submitJob('watch:run', { watchId: list.id, trigger: 'create' }).id);
      ctx.send(201, { list: listJson(requireWatch(list.id)), job });
    },
  },
  {
    method: 'GET',
    path: new RegExp(`^\\/api\\/watch\\/lists\\/${ID}$`),
    describe: 'One watchlist and its 10 latest runs',
    params: idParam('watchlist'),
    response: { type: 'object', properties: { list: LIST_SCHEMA, runs: { type: 'array', items: RUN_SCHEMA } } },
    handler: (ctx) => {
      const id = intParam(ctx);
      ctx.send(200, { list: listJson(requireWatch(id)), runs: listRuns(id, { limit: 10 }).map(runJson) });
    },
  },
  {
    method: 'PATCH',
    path: new RegExp(`^\\/api\\/watch\\/lists\\/${ID}$`),
    rateLimit: 60,
    describe: 'Change a watchlist (any of the create fields); a new query drops the baseline (the next run sets a new one)',
    params: idParam('watchlist'),
    body: LIST_BODY,
    response: { type: 'object', properties: { list: LIST_SCHEMA } },
    handler: async (ctx) => {
      const id = intParam(ctx);
      const b = await objectBody(ctx);
      if ('runNow' in b) throw httpError(400, 'runNow is for creating; POST /api/watch/lists/<id>/run runs a watchlist now');
      ctx.send(200, { list: updateList(id, b) });
    },
  },
  {
    method: 'DELETE',
    path: new RegExp(`^\\/api\\/watch\\/lists\\/${ID}$`),
    describe: 'Delete a watchlist with its runs, alerts and delivery log',
    params: idParam('watchlist'),
    response: { type: 'object', properties: { ok: { type: 'boolean' } } },
    handler: (ctx) => {
      if (!deleteList(intParam(ctx))) throw httpError(404, 'No such watchlist');
      ctx.send(200, { ok: true });
    },
  },
  {
    method: 'POST',
    path: new RegExp(`^\\/api\\/watch\\/lists\\/${ID}\\/run$`),
    rateLimit: 20,
    describe: "Run a watchlist now (a 'watch:run' job; one per watchlist at a time: a duplicate returns the queued or running job)",
    params: idParam('watchlist'),
    response: { type: 'object', properties: { job: { type: 'object' }, deduped: { type: 'boolean' } } },
    handler: (ctx) => {
      const id = intParam(ctx);
      requireWatch(id);
      const { id: jobId, deduped } = submitJob('watch:run', { watchId: id, trigger: 'manual' });
      ctx.send(deduped ? 200 : 202, { job: getJob(jobId), deduped });
    },
  },
  {
    method: 'GET',
    path: new RegExp(`^\\/api\\/watch\\/lists\\/${ID}\\/runs$`),
    describe: "A watchlist's runs, newest first (?limit=1-100&before=<run id>)",
    params: idParam('watchlist'),
    query: {
      type: 'object',
      properties: { limit: { type: 'string', pattern: '^\\d+$', description: '1-100, default 20' }, before: { type: 'string', pattern: '^\\d+$', description: 'runs older than this run id' } },
    },
    response: { type: 'object', properties: { runs: { type: 'array', items: RUN_SCHEMA }, nextBefore: nint } },
    handler: (ctx) => {
      const id = intParam(ctx);
      requireWatch(id);
      const limit = qInt(ctx, 'limit', 20, 1, 100);
      const runs = listRuns(id, { limit, before: qOptInt(ctx, 'before') }).map(runJson);
      ctx.send(200, { runs, nextBefore: runs.length === limit ? runs[runs.length - 1].id : null });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/watch\/runs\/(\d{1,12})$/,
    describe: 'One run with its alerts (at most 200) and webhook deliveries',
    params: { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d{1,12}$', description: 'run id' }] },
    response: { type: 'object', properties: { run: RUN_SCHEMA, alerts: { type: 'array', items: ALERT_SCHEMA }, deliveries: { type: 'array', items: DELIVERY_SCHEMA } } },
    handler: (ctx) => {
      const r = getRun(intParam(ctx));
      if (!r) throw httpError(404, 'No such run');
      ctx.send(200, { run: runJson(r), alerts: alertsOfRun(r.id, 200).map(alertJson), deliveries: listDeliveries({ runId: r.id, limit: 50 }) });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/watch\/alerts$/,
    describe: 'Alerts, unread first then newest (?unread=1&kind=&watch=<id>&chain=&address=&limit=1-200&offset=)',
    query: {
      type: 'object',
      properties: {
        unread: { type: 'string', enum: ['1', '0', 'true', 'false'] },
        kind: { type: 'string', enum: [...ALERT_KINDS] },
        watch: { type: 'string', pattern: '^\\d+$', description: 'watchlist id' },
        chain: { type: 'string', description: 'with address: alerts about one contract' },
        address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
        limit: { type: 'string', pattern: '^\\d+$', description: '1-200, default 50' },
        offset: { type: 'string', pattern: '^\\d+$', description: '0-100000' },
      },
    },
    response: {
      type: 'object',
      properties: { alerts: { type: 'array', items: ALERT_SCHEMA }, total: int, capped: { type: 'boolean', description: 'total stopped counting at 100,000' }, unread: int, limit: int, offset: int },
    },
    handler: (ctx) => {
      const limit = qInt(ctx, 'limit', 50, 1, 200);
      const offset = qInt(ctx, 'offset', 0, 0, 100_000);
      const { alerts, total, capped } = listAlerts({ unread: qBool(ctx, 'unread'), kind: qKind(ctx), watchId: qOptInt(ctx, 'watch'), ...qTarget(ctx) }, { limit, offset });
      ctx.send(200, { alerts: alerts.map(alertJson), total, capped, unread: alertCounts().unread, limit, offset });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/watch\/alerts\/count$/,
    describe: 'Unread alerts (for the nav badge): {"unread": n, "byKind": {...}}',
    response: { type: 'object', properties: { unread: int, byKind: { type: 'object' } } },
    handler: (ctx) => ctx.send(200, alertCounts()),
  },
  {
    method: 'POST',
    path: /^\/api\/watch\/alerts\/read$/,
    rateLimit: 60,
    describe: 'Mark alerts read: {"ids": [...]} (at most 500), or {"all": true} with optional "kind" and "watch" filters',
    body: {
      type: 'object',
      additionalProperties: false,
      properties: { ids: { type: 'array', items: int, maxItems: 500 }, all: { const: true }, kind: { enum: [...ALERT_KINDS] }, watch: int },
    },
    response: { type: 'object', properties: { updated: int, unread: int } },
    handler: async (ctx) => {
      const b = await objectBody(ctx);
      const unknown = Object.keys(b).filter((k) => !['ids', 'all', 'kind', 'watch'].includes(k));
      if (unknown.length) throw httpError(400, `unknown field ${JSON.stringify(unknown[0].slice(0, 40))} (ids, all, kind, watch)`);
      let updated: number;
      if (b.ids !== undefined) {
        if (!Array.isArray(b.ids) || b.ids.length > 500 || !b.ids.every((x) => Number.isSafeInteger(x) && (x as number) > 0)) throw httpError(400, 'ids must be a list of at most 500 alert ids');
        if (b.all !== undefined || b.kind !== undefined || b.watch !== undefined) throw httpError(400, 'send either ids, or all with optional kind and watch');
        updated = markRead({ ids: b.ids as number[] });
      } else if (b.all === true) {
        if (b.kind !== undefined && !(ALERT_KINDS as readonly unknown[]).includes(b.kind)) throw httpError(400, `kind must be one of ${ALERT_KINDS.join(', ')}`);
        if (b.watch !== undefined && !(Number.isSafeInteger(b.watch) && (b.watch as number) > 0)) throw httpError(400, 'watch must be a watchlist id');
        updated = markRead({ all: true, filter: { kind: b.kind as AlertKind | undefined, watchId: b.watch as number | undefined } });
      } else throw httpError(400, 'Send {"ids": [...]} or {"all": true}');
      ctx.send(200, { updated, unread: alertCounts().unread });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/watch\/webhooks$/,
    describe: 'Webhooks (URLs masked, secrets never shown) and how deliveries are signed',
    response: { type: 'object', properties: { webhooks: { type: 'array', items: HOOK_SCHEMA }, limits: { type: 'object' }, signing: { type: 'object' } } },
    handler: (ctx) => ctx.send(200, { webhooks: listHooks(), limits: { maxWebhooks: MAX_WEBHOOKS, perWatchlist: MAX_WEBHOOKS_PER_WATCH }, signing: SIGNING }),
  },
  {
    method: 'POST',
    path: /^\/api\/watch\/webhooks$/,
    rateLimit: 20,
    describe: 'Add a webhook: {"url": "https://...", "name"?, "enabled"?, "watchIds"?}; the answer shows its secret, once',
    body: {
      type: 'object',
      required: ['url'],
      additionalProperties: false,
      properties: { url: { type: 'string', maxLength: 2000 }, name: { type: 'string', maxLength: 120 }, enabled: { type: 'boolean' }, watchIds: { type: 'array', items: int, maxItems: MAX_WATCHLISTS } },
    },
    response: { type: 'object', properties: { webhook: HOOK_SCHEMA, secret: { type: 'string', description: 'shown only here and on rotate' }, signing: { type: 'object' } } },
    handler: async (ctx) => {
      const b = await objectBody(ctx);
      const unknown = Object.keys(b).filter((k) => !['url', 'name', 'enabled', 'watchIds'].includes(k));
      if (unknown.length) throw httpError(400, `unknown field ${JSON.stringify(unknown[0].slice(0, 40))} (url, name, enabled, watchIds)`);
      let watchIds: number[] = [];
      if (b.watchIds !== undefined) {
        if (!Array.isArray(b.watchIds) || b.watchIds.length > MAX_WATCHLISTS || !b.watchIds.every((x) => Number.isSafeInteger(x) && (x as number) > 0)) throw httpError(400, 'watchIds must be a list of watchlist ids');
        watchIds = b.watchIds as number[];
        for (const w of watchIds) requireWatch(w);
      }
      const { webhook, secret } = await createWebhook(b);
      if (watchIds.length) {
        try {
          linkWebhook(webhook.id, watchIds);
        } catch (e) {
          deleteWebhook(webhook.id);
          throw e;
        }
      }
      ctx.send(201, { webhook: hookJson(requireHook(webhook.id)), secret, signing: SIGNING });
    },
  },
  {
    method: 'PATCH',
    path: new RegExp(`^\\/api\\/watch\\/webhooks\\/${ID}$`),
    rateLimit: 60,
    describe: 'Change a webhook: {"name"?, "url"?, "enabled"?}; turning it on starts its failure count over',
    params: idParam('webhook'),
    body: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', maxLength: 120 }, url: { type: 'string', maxLength: 2000 }, enabled: { type: 'boolean' } } },
    response: { type: 'object', properties: { webhook: HOOK_SCHEMA } },
    handler: async (ctx) => ctx.send(200, { webhook: await updateWebhook(intParam(ctx), await objectBody(ctx)) }),
  },
  {
    method: 'DELETE',
    path: new RegExp(`^\\/api\\/watch\\/webhooks\\/${ID}$`),
    describe: 'Delete a webhook (it is unlinked from every watchlist)',
    params: idParam('webhook'),
    response: { type: 'object', properties: { ok: { type: 'boolean' } } },
    handler: (ctx) => {
      if (!deleteWebhook(intParam(ctx))) throw httpError(404, 'No such webhook');
      ctx.send(200, { ok: true });
    },
  },
  {
    method: 'POST',
    path: new RegExp(`^\\/api\\/watch\\/webhooks\\/${ID}\\/test$`),
    rateLimit: 10,
    describe: `Send a signed test event (${EVENT_TEST}, no alerts) now, in one attempt (5 s at most), and return the delivery`,
    params: idParam('webhook'),
    response: { type: 'object', properties: { delivery: DELIVERY_SCHEMA } },
    handler: async (ctx) => ctx.send(200, { delivery: await sendTest(intParam(ctx)) }),
  },
  {
    method: 'POST',
    path: new RegExp(`^\\/api\\/watch\\/webhooks\\/${ID}\\/rotate$`),
    rateLimit: 10,
    describe: 'Replace the signing secret; the answer shows the new one, once',
    params: idParam('webhook'),
    response: { type: 'object', properties: { webhook: HOOK_SCHEMA, secret: str } },
    handler: (ctx) => ctx.send(200, { ...rotateSecret(intParam(ctx)), signing: SIGNING }),
  },
  {
    method: 'GET',
    path: /^\/api\/watch\/deliveries$/,
    describe: 'Webhook delivery log, newest first (?webhook=<id>&watch=<id>&run=<id>&limit=1-200)',
    query: {
      type: 'object',
      properties: {
        webhook: { type: 'string', pattern: '^\\d+$' },
        watch: { type: 'string', pattern: '^\\d+$' },
        run: { type: 'string', pattern: '^\\d+$' },
        limit: { type: 'string', pattern: '^\\d+$', description: '1-200, default 50' },
      },
    },
    response: { type: 'object', properties: { deliveries: { type: 'array', items: DELIVERY_SCHEMA } } },
    handler: (ctx) =>
      ctx.send(200, {
        deliveries: listDeliveries({ webhookId: qOptInt(ctx, 'webhook'), watchId: qOptInt(ctx, 'watch'), runId: qOptInt(ctx, 'run', 999_999_999_999), limit: qInt(ctx, 'limit', 50, 1, 200) }),
      }),
  },
  {
    method: 'GET',
    path: /^\/api\/watch\/settings$/,
    describe: 'Discovery settings per chain (off by default), their limits, the last discovery run per chain, and the scheduler',
    response: { type: 'object', properties: { discovery: { type: 'object' }, defaults: { type: 'object' }, limits: { type: 'object' }, state: { type: 'object' }, scheduler: { type: 'object' } } },
    handler: (ctx) => ctx.send(200, settingsBody()),
  },
  {
    method: 'PUT',
    path: /^\/api\/watch\/settings$/,
    rateLimit: 30,
    describe: 'Change discovery settings: {"discovery": {"chains": {"1": {"enabled": true, "languages": ["vyper"], "everyMin": 60, "maxPages": 2, ...}}}}',
    body: {
      type: 'object',
      additionalProperties: false,
      properties: {
        discovery: {
          type: 'object',
          properties: {
            chains: {
              type: 'object',
              description: 'chain id (or name) -> settings; fields left out keep their value',
              additionalProperties: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  enabled: { type: 'boolean' },
                  languages: { type: 'array', items: { enum: ['vyper', 'solidity'] } },
                  everyMin: { type: 'integer', minimum: DISCOVERY_LIMITS.everyMin[0], maximum: DISCOVERY_LIMITS.everyMin[1] },
                  maxPages: { type: 'integer', minimum: DISCOVERY_LIMITS.maxPages[0], maximum: DISCOVERY_LIMITS.maxPages[1] },
                  maxFactories: { type: 'integer', minimum: DISCOVERY_LIMITS.maxFactories[0], maximum: DISCOVERY_LIMITS.maxFactories[1] },
                  maxFetch: { type: 'integer', minimum: DISCOVERY_LIMITS.maxFetch[0], maximum: DISCOVERY_LIMITS.maxFetch[1] },
                  maxEtherscanCalls: { type: 'integer', minimum: DISCOVERY_LIMITS.maxEtherscanCalls[0], maximum: DISCOVERY_LIMITS.maxEtherscanCalls[1] },
                  runWatches: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
    response: { type: 'object' },
    handler: async (ctx) => {
      saveDiscoverySettings(updateDiscoverySettings(getDiscoverySettings(), await objectBody(ctx)));
      ctx.send(200, settingsBody());
    },
  },
];

function settingsBody() {
  const settings = getDiscoverySettings();
  return {
    discovery: settings,
    defaults: DISCOVERY_DEFAULTS,
    limits: DISCOVERY_LIMITS,
    state: discoveryState(),
    chains: chainIds(),
    // Where each chain's discovery would list new contracts now (no request): Blockscout, Sourcify, or nowhere (and
    // why), and how often the scheduler runs it (at least every 30 minutes on the Sourcify path).
    sources: Object.fromEntries(
      chainIds().map((id) => [String(id), { ...discoverySource(id), everyMin: effectiveEveryMin(id, settings.chains[String(id)]?.everyMin ?? DISCOVERY_DEFAULTS.everyMin) }]),
    ),
    scheduler: { tickMs: tickMs(), off: schedulerOff() },
  };
}
