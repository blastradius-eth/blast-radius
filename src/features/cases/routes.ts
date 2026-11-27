/**
 * HTTP routes, all under /api/cases. Writes are POST/PATCH (they need the admin token when one is configured).
 * The public log (/api/cases/public/<slug>) is the one route meant for people outside the response team: it is a
 * public route (no API token needed), rate-limited, and shows only what export.ts publicFor() allows.
 *
 * Errors: client errors are httpError()s whose messages never contain case data. Anything else is logged without its
 * message (it could quote stored data) and answered with a generic 500, so nothing private leaks through errors.
 */
import { httpError, type Ctx, type JsonSchema, type Route } from '../../core/registry.ts';
import { getJob, submitJob } from '../../core/jobs.ts';
import { isChainId } from '../../chains.ts';
import { log } from '../../util/log.ts';
import { caseMetrics } from './metrics.ts';
import { CLOSED_MESSAGE, dedupeConflict, normalizeRevalueParams } from './revalue.ts';
import { privateExport, privateMarkdown, publicMarkdown, publicView } from './export.ts';
import { addTargetsWithContacts, createCaseWithContacts, refreshCaseContacts } from './contacts.ts';
import {
  LIMITS,
  MANUAL_KINDS,
  MITIGATIONS,
  OUTCOMES,
  SEVERITIES,
  STATUSES,
  TARGET_STATUSES,
  appendManual,
  caseStats,
  caseView,
  casesForTarget,
  cleanActor,
  listCases,
  listLog,
  listTargets,
  parseAnchors,
  patchCase,
  patchTarget,
  requireCase,
  targetKey,
  targetView,
  verifyCase,
} from './model.ts';

const ID = '(case_[a-z2-7]{16})';
const CHAIN = '(\\d{1,10})';
const ADDR = '(0x[0-9a-fA-F]{40})';
const r = (s: string) => new RegExp(`^\\/api\\/cases${s}$`);

/* ------------------------------------------------------------------ documentation schemas */

const S_ID: JsonSchema = { type: 'string', pattern: '^case_[a-z2-7]{16}$', description: 'case id' };
const S_CHAIN: JsonSchema = { type: 'string', pattern: '^\\d{1,10}$', description: 'chain id' };
const S_ADDR: JsonSchema = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' };
const params = (...items: JsonSchema[]): JsonSchema => ({ type: 'array', prefixItems: items, items: false });
const ACTOR: JsonSchema = { type: 'string', maxLength: 64, description: 'who is acting (default "api", or "web" for the signed-in browser); published after disclosure, so no @' };
const PAIRS: JsonSchema = { type: 'array', maxItems: LIMITS.targets, items: { type: 'array', prefixItems: [{ type: ['integer', 'string'] }, S_ADDR], minItems: 2, maxItems: 2 } };
const SELECTION: Record<string, JsonSchema> = {
  from: { type: 'string', pattern: '^[0-9a-f]{16}$', description: 'commitment id of a stored query result' },
  targets: { ...PAIRS, description: '[chainId, address] pairs: a subset of the list (with from) or addresses (without)' },
  ranks: { type: 'array', maxItems: LIMITS.targets, items: { type: 'integer', minimum: 1 }, description: 'row ranks in the list (with from)' },
  limit: { type: 'integer', minimum: 1, maximum: LIMITS.targets, description: 'only the top N rows of the list' },
};
const EMBARGO: JsonSchema = { type: ['integer', 'string', 'null'], description: 'unix seconds or an ISO date; null clears it' };
const OBJ = (description: string): JsonSchema => ({ type: 'object', description });

/* ------------------------------------------------------------------ helpers */

const SQLITE = 'ERR_SQLITE_ERROR';

/**
 * Wrap a handler: client errors (4xx) and 5xx errors raised on purpose (model.ts unavailable) pass through; anything
 * else is logged without its message and becomes a plain 500.
 */
function safe(what: string, fn: (ctx: Ctx) => Promise<void> | void): (ctx: Ctx) => Promise<void> {
  return async (ctx) => {
    try {
      await fn(ctx);
    } catch (e) {
      const status = (e as { status?: unknown })?.status;
      if (typeof status === 'number' && ((status >= 400 && status < 500) || (status >= 500 && status < 600 && (e as { deliberate?: unknown }).deliberate === true))) throw e;
      const err = e as { name?: string; code?: string; message?: string; stack?: string };
      // SQLite messages name tables and constraints, never bound values; other messages might quote case data.
      const detail = err?.code === SQLITE ? `${err.name}: ${String(err.message).slice(0, 200)}` : `${err?.name ?? 'Error'} (message withheld: it may quote case data)`;
      const where = String(err?.stack ?? '')
        .split('\n')
        .slice(1, 3)
        .map((s) => s.trim())
        .join(' ');
      log.error(`cases: ${what} failed: ${detail} ${where}`);
      throw httpError(500, 'The cases feature hit an internal error (details are in the server log).');
    }
  };
}

const actorOf = (ctx: Ctx, body: Record<string, unknown>) => cleanActor(body?.actor ?? undefined, ctx.auth.via === 'cookie' ? 'web' : 'api');

async function jsonBody(ctx: Ctx): Promise<Record<string, unknown>> {
  const b = await ctx.body();
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw httpError(400, 'Send a JSON object');
  return b as Record<string, unknown>;
}

function chainParam(s: string): number {
  const n = Number(s);
  if (!isChainId(n)) throw httpError(400, 'Unknown chain id');
  return n;
}

const intParam = (ctx: Ctx, k: string) => {
  const v = ctx.url.searchParams.get(k);
  return v === null || v === '' ? undefined : Number(v.slice(0, 12));
};
const strParam = (ctx: Ctx, k: string, max = 40) => ctx.url.searchParams.get(k)?.slice(0, max) || null;

const download = (name: string) => ({ 'content-disposition': `attachment; filename="${name}"` });

/* ------------------------------------------------------------------ routes */

export const ROUTES: Route[] = [
  {
    method: 'GET',
    path: r(''),
    describe: 'List cases (?status=<status>|open&severity=&limit=&offset=) with counts',
    query: {
      type: 'object',
      properties: { status: { enum: [...STATUSES, 'open'] }, severity: { enum: [...SEVERITIES] }, limit: { type: 'string' }, offset: { type: 'string' } },
    },
    response: OBJ('{cases: [{id, title, severity, status, embargoUntil, createdAt, updatedAt, targets, newTargets, mitigated, valueOpenUsd}], total, limit, offset, counts}'),
    handler: safe('list', (ctx) => ctx.send(200, listCases({ status: strParam(ctx, 'status'), severity: strParam(ctx, 'severity'), limit: intParam(ctx, 'limit'), offset: intParam(ctx, 'offset') }))),
  },
  {
    method: 'POST',
    path: r(''),
    rateLimit: 30,
    describe: 'Create a case from a commitment (all rows, a subset, or the top N) or empty / from addresses',
    body: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', maxLength: LIMITS.title },
        severity: { enum: [...SEVERITIES], default: 'medium' },
        summary: { type: 'string', description: 'private, up to 20 KB; never published' },
        embargoUntil: EMBARGO,
        ...SELECTION,
        actor: ACTOR,
      },
    },
    response: OBJ(
      '201 {case, added, capped, unvalued, openIncomplete, contactsPending, contactsJobs, warnings}: unvalued = targets with no value at open yet (their first revalue sets it), openIncomplete = of those, list rows a valuation adapter had not answered for (a revalue values them at the list\'s block), contactsPending = targets whose contacts still lacked lookups when they were read (refresh them later), warnings = the same in words',
    ),
    handler: safe('create', async (ctx) => {
      const b = await jsonBody(ctx);
      const { case: c, ...rest } = await createCaseWithContacts(b, actorOf(ctx, b), ctx.cost);
      ctx.send(201, { case: caseView(c), ...rest });
    }),
  },
  {
    method: 'GET',
    path: r('\\/stats'),
    describe: 'Case counts by status and severity, and the targets still new in open cases (nav badge)',
    response: OBJ('{total, open, byStatus, bySeverity, openNewTargets}'),
    handler: safe('stats', (ctx) => ctx.send(200, caseStats())),
  },
  {
    method: 'GET',
    path: r(`\\/by-target\\/${CHAIN}\\/${ADDR}`),
    describe: 'The cases that include one contract, with its status in each',
    params: params(S_CHAIN, S_ADDR),
    response: OBJ('{chainId, address, cases: [{id, title, status, severity, updatedAt, target: {status, mitigation, fundsMovedCandidate}}]}'),
    handler: safe('by-target', (ctx) => {
      const chainId = chainParam(ctx.params[0]);
      ctx.send(200, { chainId, address: ctx.params[1].toLowerCase(), cases: casesForTarget(chainId, ctx.params[1]) });
    }),
  },
  {
    method: 'GET',
    path: r('\\/public\\/([a-z2-7]{26})(\\.json|\\.md)?'),
    public: true,
    rateLimit: 60,
    describe: 'Public log: list hashes, target count and entry hashes before disclosure; the log without private fields after (.json download, .md text)',
    params: params({ type: 'string', pattern: '^[a-z2-7]{26}$', description: 'public slug' }, { enum: ['', '.json', '.md'] }),
    response: OBJ('{format, version, slug, disclosed, head, entryCount, lists, targets, entries, ...}'),
    handler: safe('public', (ctx) => {
      const [slug, ext] = ctx.params;
      const view = publicView(slug);
      if (ext === '.md') return ctx.send(200, publicMarkdown(view), 'text/plain; charset=utf-8');
      ctx.send(200, view, 'application/json; charset=utf-8', ext === '.json' ? download(`disclosure-log-${slug}.json`) : {});
    }),
  },
  {
    method: 'GET',
    path: r(`\\/${ID}`),
    describe: 'One case: fields, source lists, target counts, allowed status moves',
    params: params(S_ID),
    response: OBJ('{case: {id, title, summary, severity, status, embargoUntil, publicSlug, createdAt, updatedAt, disclosedAt, closedAt, log, transitions, sources, targets}}'),
    handler: safe('get', (ctx) => ctx.send(200, { case: caseView(requireCase(ctx.params[0])) })),
  },
  {
    method: 'PATCH',
    path: r(`\\/${ID}`),
    describe: 'Change title, summary, severity, embargo or status (one stage forward, or back to the previous one)',
    params: params(S_ID),
    body: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: LIMITS.title },
        summary: { type: 'string', description: 'private, up to 20 KB' },
        severity: { enum: [...SEVERITIES] },
        status: { enum: [...STATUSES] },
        embargoUntil: EMBARGO,
        force: { type: 'boolean', description: 'disclose before the embargo ends (logged)' },
        actor: ACTOR,
      },
    },
    response: OBJ('{case}'),
    handler: safe('patch', async (ctx) => {
      const b = await jsonBody(ctx);
      const c = patchCase(ctx.params[0], b, actorOf(ctx, b));
      ctx.send(200, { case: caseView(c) });
    }),
  },
  {
    method: 'GET',
    path: r(`\\/${ID}\\/targets`),
    describe: 'Targets of a case (?status=&flagged=1&sort=rank|value|now|updated|status&limit=&offset=)',
    params: params(S_ID),
    query: {
      type: 'object',
      properties: {
        status: { enum: [...TARGET_STATUSES] },
        flagged: { enum: ['1'] },
        sort: { enum: ['rank', 'value', 'now', 'updated', 'status'] },
        limit: { type: 'string' },
        offset: { type: 'string' },
      },
    },
    response: OBJ('{targets: [...], total, limit, offset}'),
    handler: safe('targets', (ctx) => {
      requireCase(ctx.params[0]);
      ctx.send(
        200,
        listTargets(ctx.params[0], {
          status: strParam(ctx, 'status'),
          flagged: ctx.url.searchParams.get('flagged') === '1',
          sort: strParam(ctx, 'sort', 12) ?? undefined,
          limit: intParam(ctx, 'limit'),
          offset: intParam(ctx, 'offset'),
        }),
      );
    }),
  },
  {
    method: 'POST',
    path: r(`\\/${ID}\\/targets`),
    rateLimit: 30,
    describe: 'Add targets: rows of a commitment (all, a subset or the top N), or [chainId, address] pairs',
    params: params(S_ID),
    body: { type: 'object', properties: { ...SELECTION, actor: ACTOR } },
    response: OBJ('{added, skipped, total, unvalued, openIncomplete, contactsPending, contactsJobs, warnings} (as for creating a case)'),
    handler: safe('add-targets', async (ctx) => {
      const b = await jsonBody(ctx);
      ctx.send(200, await addTargetsWithContacts(ctx.params[0], b, actorOf(ctx, b), ctx.cost));
    }),
  },
  {
    method: 'POST',
    path: r(`\\/${ID}\\/contacts\\/refresh`),
    rateLimit: 10,
    describe:
      "Read every target's contacts again from the contacts feature (its caches, plus the lookups it makes or queues for what is missing) and store them; each target whose contacts changed gets a target-updated entry (contacts are private: published only as a salted hash)",
    params: params(S_ID),
    body: { type: 'object', properties: { actor: ACTOR } },
    response: OBJ('{targets, changed, pending, jobs, asOf, notes}; 409 for a closed case or when the contacts feature is not loaded; 503 when the lookup failed (nothing stored)'),
    handler: safe('refresh-contacts', async (ctx) => {
      const b = await jsonBody(ctx);
      ctx.send(200, await refreshCaseContacts(requireCase(ctx.params[0]).id, actorOf(ctx, b), ctx.cost));
    }),
  },
  {
    method: 'PATCH',
    path: r(`\\/${ID}\\/targets\\/${CHAIN}\\/${ADDR}`),
    describe: 'Change a target: status, mitigation kind, private notes, team; or dismiss its funds-moved flag (it stays down until the value moves again)',
    params: params(S_ID, S_CHAIN, S_ADDR),
    body: {
      type: 'object',
      properties: {
        status: { enum: [...TARGET_STATUSES] },
        mitigation: { enum: [...MITIGATIONS, null], description: 'needed for (and implies) status mitigated' },
        notes: { type: 'string', description: 'private, up to 5 KB (replaces the notes)' },
        team: { type: ['string', 'null'], maxLength: LIMITS.team },
        dismissFlag: { type: 'boolean', description: 'dismiss a raised funds-moved flag; revalues raise it again only after another fall of more than 90%, or a recovery and a new fall' },
        actor: ACTOR,
      },
    },
    response: OBJ('{target}'),
    handler: safe('patch-target', async (ctx) => {
      const b = await jsonBody(ctx);
      const t = patchTarget(ctx.params[0], chainParam(ctx.params[1]), ctx.params[2], b, actorOf(ctx, b));
      ctx.send(200, { target: targetView(t) });
    }),
  },
  {
    method: 'GET',
    path: r(`\\/${ID}\\/log`),
    describe: 'Log entries (?after=<seq>&before=<seq>&limit=&order=asc|desc&target=<chainId>:<address>)',
    params: params(S_ID),
    query: {
      type: 'object',
      properties: { after: { type: 'string' }, before: { type: 'string' }, limit: { type: 'string' }, order: { enum: ['asc', 'desc'] }, target: { type: 'string', pattern: '^\\d{1,10}:0x[0-9a-fA-F]{40}$' } },
    },
    response: OBJ('{entries: [{seq, at, actor, kind, target, body, private, prev, hash}], total, head}'),
    handler: safe('log', (ctx) => {
      const c = requireCase(ctx.params[0]);
      const tgt = ctx.url.searchParams.get('target');
      const m = tgt ? tgt.match(/^(\d{1,10}):(0x[0-9a-fA-F]{40})$/) : null;
      if (tgt && !m) throw httpError(400, 'target must look like <chainId>:<address>');
      ctx.send(200, {
        entries: listLog(c.id, {
          after: intParam(ctx, 'after'),
          before: intParam(ctx, 'before'),
          limit: intParam(ctx, 'limit'),
          order: ctx.url.searchParams.get('order') === 'desc' ? 'desc' : 'asc',
          target: m ? targetKey(Number(m[1]), m[2]) : null,
        }),
        total: c.log_seq,
        head: c.log_head,
      });
    }),
  },
  {
    method: 'POST',
    path: r(`\\/${ID}\\/log`),
    rateLimit: 120,
    describe: 'Append an entry: contact-attempt {channel, to?, outcome, note?}, response {text, channel?, from?}, note {text}, disclosure {text?, url?}',
    params: params(S_ID),
    body: {
      type: 'object',
      required: ['kind', 'body'],
      properties: {
        kind: { enum: [...MANUAL_KINDS] },
        target: { type: 'string', pattern: '^[A-Za-z0-9-]{1,24}:0x[0-9a-fA-F]{40}$', description: '<chain>:<address> of a target of the case' },
        body: {
          type: 'object',
          description: `fields by kind; private ones (to, note, text, from) are published only as salted hashes. outcome: ${OUTCOMES.join(' | ')}`,
        },
        actor: ACTOR,
      },
    },
    response: OBJ('201 {entry}'),
    handler: safe('append', async (ctx) => {
      const b = await jsonBody(ctx);
      ctx.send(201, { entry: appendManual(ctx.params[0], b, actorOf(ctx, b)) });
    }),
  },
  {
    method: 'GET',
    path: r(`\\/${ID}\\/metrics`),
    describe: 'Counts by status, time to contact/acknowledgement/mitigation (median, p90), value at open vs now, daily series',
    params: params(S_ID),
    response: OBJ('{targets, byStatus, byMitigation, timeTo, value, series: {stepDays, points}}'),
    handler: safe('metrics', (ctx) => ctx.send(200, caseMetrics(requireCase(ctx.params[0]).id))),
  },
  {
    method: 'POST',
    path: r(`\\/${ID}\\/revalue`),
    rateLimit: 10,
    describe: 'Start a cases:revalue job (value targets now or at a block, flag funds-moved candidates); one per case at a time',
    params: params(S_ID),
    body: { type: 'object', properties: { block: { oneOf: [{ const: 'latest' }, { type: 'integer', minimum: 0 }], default: 'latest' } } },
    response: OBJ(
      '202 {job, deduped: false}; 200 {job, deduped: true} when the same revalue is already queued or running; 409 when the case is closed or a revalue at another block is queued or running',
    ),
    handler: safe('revalue', async (ctx) => {
      const b = await jsonBody(ctx);
      const c = requireCase(ctx.params[0]);
      if (c.status === 'closed') throw httpError(409, CLOSED_MESSAGE);
      const block = normalizeRevalueParams({ block: b.block }).block;
      const { id, deduped } = submitJob('cases:revalue', { caseId: c.id, block });
      const job = getJob(id);
      if (deduped) {
        const conflict = dedupeConflict(job, block);
        // details: the job that holds the case, so a client can follow it instead of parsing the message
        if (conflict) throw httpError(409, conflict, undefined, { job: id, jobStatus: job?.status ?? null, block: (job?.params as { block?: unknown } | null)?.block ?? 'latest' });
      }
      ctx.send(deduped ? 200 : 202, { job, deduped });
    }),
  },
  {
    method: 'GET',
    path: r(`\\/${ID}\\/export\\.(json|md)`),
    rateLimit: 30,
    describe: 'The full private record (case, targets with notes and contacts, log with salts) as a JSON or Markdown download',
    params: params(S_ID, { enum: ['json', 'md'] }),
    response: OBJ('{format, version, private, case, metrics, targets, log, verify, hashing} or Markdown'),
    handler: safe('export', (ctx) => {
      const [id, ext] = ctx.params;
      if (ext === 'md') return ctx.send(200, privateMarkdown(id), 'text/markdown; charset=utf-8', download(`${id}.md`));
      ctx.send(200, privateExport(id), 'application/json; charset=utf-8', download(`${id}.json`));
    }),
  },
  {
    method: 'GET',
    path: r(`\\/${ID}\\/verify`),
    rateLimit: 30,
    describe: 'Recompute the hash chain; report the first broken link (?anchor=<seq>:<hash>, repeatable: hashes published earlier)',
    params: params(S_ID),
    query: { type: 'object', properties: { anchor: { type: 'string', pattern: '^\\d{1,9}:[0-9a-f]{64}$' } } },
    response: OBJ('{ok, entries, head, firstBroken: {seq, reason} | null, anchors}'),
    handler: safe('verify', (ctx) => ctx.send(200, verifyCase(requireCase(ctx.params[0]).id, parseAnchors(ctx.url.searchParams.getAll('anchor'))))),
  },
];
