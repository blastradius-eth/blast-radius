/**
 * HTTP routes under /api/contacts/. Strict captures, bounded inputs, SQL parameters only; every write route is a
 * POST/PUT/DELETE (admin token when one is configured; refused cross-site by the core); the routes that reach the
 * network are writes and rate-limited. Reads never reach the network or write to the caches.
 */
import { httpError, type Ctx, type Route } from '../../core/registry.ts';
import { isChainId } from '../../chains.ts';
import { now } from '../../db/db.ts';
import { fetchSecurityTxt } from './securitytxt.ts';
import { refreshContacts, type RefreshReport } from './refresh.ts';
import { buildPlan, planCsv, planMarkdown } from './plan.ts';
import { describeContract } from './describe.ts';
import {
  RegistryConflict,
  createEntry,
  deleteEntry,
  exportEntries,
  getEntry,
  getSecurityTxt,
  getSecurityTxtRaw,
  importEntries,
  isFresh,
  listEntries,
  putSecurityTxt,
  updateEntry,
  validateEntry,
} from './store.ts';
import { KEY_KINDS, LIMITS, isKeyKind, parseDomain, parseHttpsUrl, parseEmail } from './util.ts';

const chainOk = (id: number) => isChainId(id);

function chainParam(s: string): number {
  const id = Number(s);
  if (!Number.isInteger(id) || !isChainId(id)) throw httpError(400, `Unknown chain id ${s.slice(0, 12)}`);
  return id;
}

function entryId(s: string): number {
  const id = Number(s);
  if (!Number.isSafeInteger(id) || id < 1) throw httpError(400, 'Bad entry id');
  return id;
}

const body = async (ctx: Ctx) => {
  const b = await ctx.body();
  if (!b || typeof b !== 'object') throw httpError(400, 'Send a JSON object');
  return b;
};

const conflict = (e: unknown) => {
  if (e instanceof RegistryConflict) throw httpError(409, e.message);
  throw e;
};

/** A domain from a request: a bare host, an https URL or an email address. */
export function domainInput(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > LIMITS.domain + 20) return null;
  const s = v.trim();
  const email = parseEmail(s);
  if (email) return parseDomain(email.slice(email.indexOf('@') + 1));
  if (/^https:\/\//i.test(s)) {
    const u = parseHttpsUrl(s, 500);
    return u ? parseDomain(new URL(u).hostname) : null;
  }
  return parseDomain(s);
}

const ENTRY_ID = { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d{1,12}$', description: 'registry entry id' }] };

const ENTRY_SCHEMA = {
  type: 'object',
  required: ['key', 'team'],
  properties: {
    kind: { enum: [...KEY_KINDS], default: 'address', description: 'address = this contract only; the others are families every member inherits' },
    chainId: { type: 'integer', default: 1, description: '0 = every chain' },
    key: { type: 'string', description: '0x address, or a 32-byte code hash for kind code-hash' },
    team: { type: 'string', maxLength: LIMITS.team },
    website: { type: 'string', description: 'https URL' },
    contacts: {
      type: 'array',
      maxItems: LIMITS.contactsPerEntry,
      items: {
        type: 'object',
        required: ['kind', 'value'],
        properties: {
          kind: { enum: ['email', 'url', 'security-txt', 'immunefi', 'telegram', 'discord', 'x', 'github', 'other'] },
          value: { type: 'string', maxLength: LIMITS.contactValue },
          note: { type: 'string', maxLength: LIMITS.contactNote },
        },
      },
    },
    notes: { type: 'string', maxLength: LIMITS.notes },
  },
};

const CONTRACT_PARAMS = {
  type: 'array',
  prefixItems: [
    { type: 'string', pattern: '^\\d{1,9}$', description: 'chain id' },
    { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: 'contract address' },
  ],
};

/** The bounded lookup behind POST …/lookup: no Etherscan, one name, at most 3 security.txt files, 8 s. */
export async function lookupContract(chainId: number, address: string, opts: { refresh?: boolean; declared?: boolean } = {}) {
  let d = describeContract(chainId, address);
  const todo = d.contacts.pending.filter((p) => p !== 'declared-security.txt' || opts.declared);
  let report: RefreshReport | null = null;
  if (opts.refresh || todo.length) {
    report = await refreshContacts(chainId, [address], {
      deadline: Date.now() + 8000,
      force: !!opts.refresh,
      retryErrors: true,
      declared: !!opts.declared,
      creation: true,
      metadata: true,
      addressInfo: 1,
      securityTxt: 3,
      priority: 'interactive',
    });
    d = describeContract(chainId, address);
  }
  return { ...d, lookup: report ? { ran: true, ms: report.ms, stoppedEarly: report.stoppedEarly, notes: report.notes } : { ran: false } };
}

export const routes: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/contacts\/(\d{1,9})\/(0x[0-9a-fA-F]{40})$/,
    describe: 'Contacts for one contract, with every source and its provenance, from the caches only (POST …/lookup looks up what is missing)',
    summary: 'Contacts for one contract',
    params: CONTRACT_PARAMS,
    handler: (ctx) => {
      const chainId = chainParam(ctx.params[0]);
      const address = ctx.params[1].toLowerCase();
      ctx.send(200, { ...describeContract(chainId, address), lookup: { ran: false } });
    },
  },
  {
    method: 'POST',
    path: /^\/api\/contacts\/(\d{1,9})\/(0x[0-9a-fA-F]{40})\/lookup$/,
    rateLimit: 20,
    describe:
      'Look up what the caches lack for one contract now (Blockscout tags, creator and name, security.txt of the team\u2019s domains; with {"declared": true} also of a domain only its own source names, which tells that domain someone looked), then answer like GET; {"refresh": true} ignores the caches. 8 s, no Etherscan.',
    summary: 'Look up one contract\u2019s contacts now',
    params: CONTRACT_PARAMS,
    body: { type: 'object', properties: { refresh: { type: 'boolean' }, declared: { type: 'boolean' } } },
    handler: async (ctx) => {
      const chainId = chainParam(ctx.params[0]);
      const address = ctx.params[1].toLowerCase();
      const b = await body(ctx);
      ctx.send(200, await lookupContract(chainId, address, { refresh: b.refresh === true, declared: b.declared === true }));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/contacts\/registry$/,
    describe: 'Manual registry entries (?q= search, &kind=, &chain=, &limit= up to 500, &offset=)',
    summary: 'List the manual registry',
    query: {
      type: 'object',
      properties: { q: { type: 'string', maxLength: LIMITS.search }, kind: { enum: [...KEY_KINDS] }, chain: { type: 'string' }, limit: { type: 'string' }, offset: { type: 'string' } },
    },
    handler: (ctx) => {
      const sp = ctx.url.searchParams;
      const kind = sp.get('kind') || undefined;
      if (kind !== undefined && !isKeyKind(kind)) throw httpError(400, `kind must be one of ${KEY_KINDS.join(', ')}`);
      const chainRaw = sp.get('chain');
      let chainId: number | undefined;
      if (chainRaw !== null && chainRaw !== '') {
        chainId = Number(chainRaw);
        if (!Number.isInteger(chainId) || (chainId !== 0 && !isChainId(chainId))) throw httpError(400, 'chain must be a chain id, or 0 for entries on every chain');
      }
      const q = (sp.get('q') ?? '').slice(0, LIMITS.search);
      ctx.send(200, { ...listEntries({ q, kind, chainId, limit: Number(sp.get('limit')) || 100, offset: Number(sp.get('offset')) || 0 }), kinds: KEY_KINDS });
    },
  },
  {
    method: 'POST',
    path: /^\/api\/contacts\/registry$/,
    rateLimit: 60,
    describe: 'Add a manual registry entry: {kind, chainId, key, team, website?, contacts?: [{kind, value, note?}], notes?} (409 when the key has one)',
    summary: 'Add a registry entry',
    body: ENTRY_SCHEMA,
    handler: async (ctx) => {
      const v = validateEntry(await body(ctx), chainOk);
      if (!v.ok) throw httpError(400, v.errors.join('; '));
      try {
        ctx.send(201, { entry: createEntry(v.entry) });
      } catch (e) {
        conflict(e);
      }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/contacts\/registry\/(\d{1,12})$/,
    describe: 'One manual registry entry',
    summary: 'Get a registry entry',
    params: ENTRY_ID,
    handler: (ctx) => {
      const e = getEntry(entryId(ctx.params[0]));
      if (!e) throw httpError(404, 'No such entry');
      ctx.send(200, { entry: e });
    },
  },
  {
    method: 'PUT',
    path: /^\/api\/contacts\/registry\/(\d{1,12})$/,
    rateLimit: 60,
    describe: 'Replace a manual registry entry (same body as POST)',
    summary: 'Edit a registry entry',
    params: ENTRY_ID,
    body: ENTRY_SCHEMA,
    handler: async (ctx) => {
      const id = entryId(ctx.params[0]);
      const v = validateEntry(await body(ctx), chainOk);
      if (!v.ok) throw httpError(400, v.errors.join('; '));
      try {
        const e = updateEntry(id, v.entry);
        if (!e) throw httpError(404, 'No such entry');
        ctx.send(200, { entry: e });
      } catch (e) {
        conflict(e);
      }
    },
  },
  {
    method: 'DELETE',
    path: /^\/api\/contacts\/registry\/(\d{1,12})$/,
    rateLimit: 60,
    describe: 'Delete a manual registry entry',
    summary: 'Delete a registry entry',
    params: ENTRY_ID,
    handler: (ctx) => {
      const id = entryId(ctx.params[0]);
      if (!deleteEntry(id)) throw httpError(404, 'No such entry');
      ctx.send(200, { deleted: id });
    },
  },
  {
    method: 'POST',
    path: /^\/api\/contacts\/import$/,
    rateLimit: 30,
    describe: `Import registry entries: an export file {"entries": [...]} or a list (at most ${LIMITS.importEntries}, and at most 256 KB per request: the web view sends bigger files in parts); upserts by key; ?replace=1 deletes the rest first`,
    summary: 'Import the registry',
    query: { type: 'object', properties: { replace: { enum: ['0', '1'] } } },
    body: { type: 'object', properties: { entries: { type: 'array', items: ENTRY_SCHEMA, maxItems: LIMITS.importEntries } } },
    handler: async (ctx) => {
      const b = await ctx.body();
      try {
        ctx.send(200, importEntries(b, chainOk, { replace: ctx.url.searchParams.get('replace') === '1' }));
      } catch (e) {
        if ((e as { status?: number }).status === 400) throw httpError(400, (e as Error).message);
        throw e;
      }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/contacts\/export$/,
    describe: 'Every registry entry as a JSON file (the format import reads)',
    summary: 'Export the registry',
    handler: (ctx) => {
      ctx.send(200, exportEntries(), 'application/json; charset=utf-8', { 'content-disposition': `attachment; filename="blast-radius-contacts-${new Date().toISOString().slice(0, 10)}.json"` });
    },
  },
  {
    method: 'POST',
    path: /^\/api\/contacts\/securitytxt$/,
    rateLimit: 10,
    describe: 'Fetch and parse a domain\'s security.txt (RFC 9116) through safeFetch: {"domain": "example.org", "refresh"?: true}',
    summary: 'Fetch a security.txt',
    body: { type: 'object', required: ['domain'], properties: { domain: { type: 'string', description: 'a host name, an https URL or an email address' }, refresh: { type: 'boolean' } } },
    handler: async (ctx) => {
      const b = await body(ctx);
      const domain = domainInput(b.domain);
      if (!domain) throw httpError(400, 'domain must be a host name such as example.org (an https URL or an email address also works)');
      const cached = getSecurityTxt(domain);
      if (cached && b.refresh !== true && isFresh(cached)) return ctx.send(200, { ...cached, cached: true, raw: getSecurityTxtRaw(domain) });
      const f = await fetchSecurityTxt(domain);
      const row = putSecurityTxt(f);
      ctx.send(200, { ...row, cached: false, raw: f.raw });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/contacts\/teams$/,
    rateLimit: 30,
    describe: 'The notification plan: the rows of a stored result grouped by team, with contacts and summed value (?commitment=<id>&format=json|csv|md)',
    summary: 'Notification plan for a stored result',
    query: {
      type: 'object',
      required: ['commitment'],
      properties: { commitment: { type: 'string', pattern: '^[0-9a-f]{16}$' }, format: { enum: ['json', 'csv', 'md'] } },
    },
    handler: async (ctx) => {
      const id = ctx.url.searchParams.get('commitment') ?? '';
      if (!/^[0-9a-f]{16}$/.test(id)) throw httpError(400, 'commitment must be a list id (16 hex characters)');
      const format = ctx.url.searchParams.get('format') ?? 'json';
      if (!['json', 'csv', 'md'].includes(format)) throw httpError(400, 'format must be json, csv or md');
      const plan = await buildPlan(id);
      if (!plan) throw httpError(404, 'Unknown list');
      if (format === 'csv') return ctx.send(200, planCsv(plan), 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="blast-radius-${id}-notification-plan.csv"` });
      if (format === 'md') return ctx.send(200, planMarkdown(plan), 'text/markdown; charset=utf-8', { 'content-disposition': `attachment; filename="blast-radius-${id}-notification-plan.md"` });
      ctx.send(200, { ...plan, generatedAt: now() });
    },
  },
];

