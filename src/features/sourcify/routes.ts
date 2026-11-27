/**
 * HTTP routes, all under /api/sourcify/:
 *   GET  /api/sourcify/status                              the client's state, the fair-use rules, verify-similar settings
 *   GET  /api/sourcify/<chain>/<address>                    one contract (?cached=1 cache only, ?refresh=1 admin, ?fields=)
 *   GET  /api/sourcify/all-chains/<address>                 the same address on every chain Sourcify has it verified on
 *   POST /api/sourcify/<chain>/<address>/verify-similar     publish a similarity verification (admin; {"confirm": true})
 *   GET  /api/sourcify/verifications/<id>                   one verify-similar attempt (from the database)
 *
 * Reads answer from the cache when it holds the answer. A lookup Sourcify must be asked for spends the caller's
 * per-minute and per-day budgets (ctx.cost 'sourcify:lookups', readerLimits). An address the index does not hold
 * needs the admin token, for a lookup and for what the cache holds about it alike: otherwise any reader could make the
 * server look up, and store, arbitrary addresses, or learn which ones an admin looked up. Failures to reach Sourcify
 * (the daily cap, the breaker) are part of a 200 answer (`lookup.error`), next to whatever the cache holds.
 */
import { chainIds, isChainId } from '../../chains.ts';
import { getContract } from '../../db/db.ts';
import { httpError, type Ctx, type Route } from '../../core/registry.ts';
import { ALLOWED_FIELDS, DRAWER_FIELDS, io, type SourcifyField } from './client.ts';
import { allChainsNeedsRequest, cacheCovers, lookupAllChains, lookupContract, type LookupError } from './lookup.ts';
import { statusReport } from './status.ts';
import { VerifyRefusal, followInBackground, isFollowing, submitSimilarity, verificationById } from './verify.ts';

/** Sourcify lookups one cost-limited client may start per minute (cached answers are free). */
export const LOOKUPS_PER_MINUTE = 30;
/**
 * What one cost-limited client (a reader; not the admin token's holder, not a plain local server) may start: per
 * minute, and per UTC day, since the install's interactive allowance (BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY) is shared
 * by everyone and one reader must not spend all of it. Tests lower them.
 */
export const readerLimits = { perMinute: LOOKUPS_PER_MINUTE, perDay: 100 };

const flag = (v: string | null) => v === '1' || v === 'true' || v === 'yes';

function chainParam(s: string): number {
  const id = Number(s);
  if (!Number.isSafeInteger(id) || !isChainId(id)) throw httpError(400, `Unknown chain id ${s.slice(0, 12)}: Blast Radius indexes ${chainIds().join(', ')}`);
  return id;
}

function fieldsParam(v: string | null): SourcifyField[] | undefined {
  if (v === null || v.trim() === '') return undefined;
  const list = v.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((f) => !ALLOWED_FIELDS.includes(f as SourcifyField));
  if (bad.length || list.length > ALLOWED_FIELDS.length)
    throw httpError(400, `fields may name ${ALLOWED_FIELDS.join(', ')} (never all, metadata or the standard JSON: they are large); got ${bad.join(', ').slice(0, 80)}`);
  return [...new Set(list)] as SourcifyField[];
}

const indexedAnywhere = (address: string) => chainIds().some((id) => !!getContract(id, address));

/**
 * Whether this caller may publish to Sourcify's public database: everyone on a plain local server (loopback, no tokens,
 * not behind a proxy), else only the holder of BLAST_ADMIN_TOKEN. Without an admin token the core lets every API-token
 * holder call write routes; publishing, which cannot be undone, needs more than that.
 */
export function mayPublish(ctx: Ctx): boolean {
  const s = ctx.server;
  return (s.loopback && !s.trustProxy && !s.authRequired && !s.adminRequired) || (s.adminRequired && ctx.auth.admin);
}

/** Lookups each cost-limited client started today (UTC), by client IP. */
const daily = { day: '', byClient: new Map<string, number>() };
function dailyUsed(ctx: Ctx): number {
  const day = new Date().toISOString().slice(0, 10);
  if (daily.day !== day) {
    daily.day = day;
    daily.byClient.clear();
  }
  return daily.byClient.get(ctx.ip) ?? 0;
}
/** Forget what readers started today (for tests). */
export function resetReaderBudgets(): void {
  daily.byClient.clear();
}
const msToUtcMidnight = () => {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - d.getTime();
};

/**
 * Take one lookup from this caller's budgets: per day, then per minute (readerLimits; exempt callers: the admin token's
 * holder, a plain local server). null when taken; otherwise why not (the answer is then the cached one).
 */
function takeLookup(ctx: Ctx): LookupError | null {
  if (ctx.cost.exempt) return null;
  const used = dailyUsed(ctx);
  if (used >= readerLimits.perDay)
    return {
      kind: 'client_rate',
      status: null,
      message: `This client already started ${readerLimits.perDay} Sourcify lookups today (UTC); showing what is cached. Try again tomorrow.`,
      retryAfterMs: msToUtcMidnight(),
    };
  if (!ctx.cost.take('sourcify:lookups', 1, readerLimits.perMinute))
    return {
      kind: 'client_rate',
      status: null,
      message: `This client already started ${readerLimits.perMinute} Sourcify lookups this minute; showing what is cached. Try again in a minute.`,
      retryAfterMs: 60_000,
    };
  daily.byClient.set(ctx.ip, used + 1);
  return null;
}

const ADDRESS = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: 'contract address' };
const CHAIN_ADDRESS = { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d{1,12}$', description: 'chain id' }, ADDRESS] };
const ANSWER = {
  type: 'object',
  description:
    'chainId, address, enabled, supported, state (verified | not_verified | unknown | disabled | unsupported), match (exact_match | match | null), creationMatch, runtimeMatch, verifiedAt, matchId, meaning, compilation {language, compiler, compilerVersion, name, fullyQualifiedName}, deployment {deployer, transactionHash, blockNumber, transactionIndex}, proxyResolution {isProxy, proxyType, implementations} (absent when Sourcify could not resolve it), checkedAt, lookup {ran, error: {kind, status, message, retryAfterMs} | null}, index {indexed, verified, sourceOrigin, sourceCheck, language, compilerVersion, codeSize, delegates, ...}, compare {verification, compiler, language, note}, repoUrl, links {deployer, transaction, block}, verify {enabled, allowed, eligible, reason, minBytes, codeSize, retryAt, last, dailyCap}',
};

export const routes: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/sourcify\/status$/,
    rateLimit: 60,
    summary: 'Sourcify client status',
    describe:
      "The Sourcify client: enabled, base URL, User-Agent, pace, breaker, today's lookups and listing pages against the budgets; the chains it supports and discovery's cursors; verify-similar settings; a health check; the fair-use rules. The last error and the contact are given to admins only",
    response: { type: 'object' },
    handler: (ctx) => ctx.send(200, statusReport({ full: ctx.auth.admin })),
  },
  {
    method: 'GET',
    path: /^\/api\/sourcify\/(\d{1,12})\/(0x[0-9a-fA-F]{40})$/,
    rateLimit: 120,
    summary: 'One contract on Sourcify',
    describe:
      'One contract on Sourcify: verification status with its meaning, compiler, deployment, proxy resolution, how it compares with the index, and whether verify-similar could be asked for. Looks it up when the cache lacks it (?cached=1: cache only; ?refresh=1: ask again, admin; ?fields=abi,sources,...). An address the index does not hold needs the admin token, also with ?cached=1',
    params: CHAIN_ADDRESS,
    query: {
      type: 'object',
      properties: {
        cached: { enum: ['1', '0'], description: '1: answer from the cache only (never a request)' },
        refresh: { enum: ['1', '0'], description: '1: ask Sourcify again even when cached (admin token)' },
        fields: { type: 'string', description: `comma list of ${ALLOWED_FIELDS.join(', ')} (default compilation,deployment,proxyResolution)` },
      },
    },
    response: ANSWER,
    handler: async (ctx: Ctx) => {
      const chainId = chainParam(ctx.params[0]);
      const address = ctx.params[1].toLowerCase();
      const sp = ctx.url.searchParams;
      const fields = fieldsParam(sp.get('fields'));
      const refresh = flag(sp.get('refresh'));
      if (refresh && !ctx.auth.admin) throw httpError(403, 'refresh=1 asks Sourcify again: it needs the admin token');
      // What the cache holds about an address the index lacks is an admin's lookup: not for readers either.
      if (!ctx.auth.admin && !getContract(chainId, address))
        throw httpError(403, `${address} is not indexed on chain ${chainId}: looking it up on Sourcify, or reading what this server cached about it, needs the admin token`);
      let network = !flag(sp.get('cached'));
      let denied: LookupError | null = null;
      if (network && io.enabled() && io.supports(chainId) && (refresh || !cacheCovers(io.cached(chainId, address), fields ?? DRAWER_FIELDS))) {
        denied = takeLookup(ctx);
        if (denied) network = false;
      }
      const answer = await lookupContract(chainId, address, { network, refresh, fields, priority: 'interactive' });
      if (denied && !answer.lookup.error) answer.lookup.error = denied;
      answer.verify.allowed = mayPublish(ctx);
      ctx.send(200, answer);
    },
  },
  {
    method: 'GET',
    path: /^\/api\/sourcify\/all-chains\/(0x[0-9a-fA-F]{40})$/,
    rateLimit: 60,
    summary: 'The same address on every chain',
    describe:
      'Every chain Sourcify has this address verified on (its answer is cached about a day, and the cached answer is given without a request, also while Sourcify is turned off): the chains Blast Radius indexes first, then the others by id. An address the index holds on no chain needs the admin token',
    params: { type: 'array', prefixItems: [ADDRESS] },
    response: {
      type: 'object',
      description: 'address, enabled, state (ok | disabled | unknown), cached, count, results [{chainId, match, creationMatch, runtimeMatch, verifiedAt, known, name}], lookup {error}',
    },
    handler: async (ctx: Ctx) => {
      const address = ctx.params[0].toLowerCase();
      if (!ctx.auth.admin && !indexedAnywhere(address))
        throw httpError(403, `${address} is not indexed: looking it up on Sourcify, or reading what this server cached about it, needs the admin token`);
      // Only an answer the core must ask Sourcify for spends the caller's budgets: a cached one is free, also while
      // Sourcify is turned off.
      if (allChainsNeedsRequest(address)) {
        const denied = takeLookup(ctx);
        if (denied) return ctx.send(200, { address, enabled: true, state: 'unknown', cached: false, count: 0, results: [], lookup: { error: denied } });
      }
      ctx.send(200, await lookupAllChains(address, { priority: 'interactive' }));
    },
  },
  {
    method: 'POST',
    path: /^\/api\/sourcify\/(\d{1,12})\/(0x[0-9a-fA-F]{40})\/verify-similar$/,
    rateLimit: 6,
    summary: 'Publish a similarity verification to Sourcify',
    describe:
      'WRITES to Sourcify\'s public database: ask Sourcify to verify this one contract by similarity to a verified contract (body {"confirm": true}). Off unless BLAST_SOURCIFY_VERIFY=on, and only for the holder of BLAST_ADMIN_TOKEN (or anyone on a plain local server without tokens). Refused before any request for code under 75 bytes (EIP-1167 proxies), a contract already verified, an attempt still running, Sourcify\'s cooldown, and past the daily cap. 202 with the attempt to follow (GET /api/sourcify/verifications/<id>); 200 when it was already verified',
    params: CHAIN_ADDRESS,
    body: { type: 'object', required: ['confirm'], properties: { confirm: { const: true, description: 'true: yes, publish it' } } },
    response: { type: 'object', description: 'status (pending | already_verified), id, verificationId, record, match' },
    handler: async (ctx: Ctx) => {
      const chainId = chainParam(ctx.params[0]);
      const address = ctx.params[1].toLowerCase();
      if (!mayPublish(ctx))
        throw httpError(
          403,
          "Publishing to Sourcify's public database cannot be undone, so it needs the admin token: set BLAST_ADMIN_TOKEN on this server and send it (an API token alone is not enough)",
          undefined,
          { code: 'admin_token_required' },
        );
      const b = await ctx.body();
      if (!b || typeof b !== 'object' || Array.isArray(b) || b.confirm !== true)
        throw httpError(400, 'This publishes a verification to Sourcify\'s public database, which cannot be undone: send {"confirm": true} to go ahead', undefined, { code: 'confirm_required' });
      try {
        const out = await submitSimilarity(chainId, address, 'http');
        if (out.status === 'pending') {
          followInBackground(out.record.id);
          return ctx.send(202, { status: 'pending', id: out.record.id, verificationId: out.record.verificationId, record: out.record, follow: `/api/sourcify/verifications/${out.record.id}` });
        }
        ctx.send(200, { status: 'already_verified', match: out.match, record: out.record });
      } catch (e) {
        if (e instanceof VerifyRefusal)
          throw httpError(e.status, e.message, e.retryAfterSec ? { 'retry-after': String(Math.max(1, Math.ceil(e.retryAfterSec))) } : undefined, {
            code: e.code,
            ...(e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}),
            ...(e.record ? { record: e.record } : {}),
          });
        throw e;
      }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/sourcify\/verifications\/(\d{1,12})$/,
    rateLimit: 120,
    summary: 'One verify-similar attempt',
    describe:
      "A similarity verification this install asked Sourcify for: pending, verified, failed (Sourcify's code and message), already_verified, refused, timeout or error; `following` while this server polls its job. Readers see attempts for indexed contracts only",
    params: { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d{1,12}$', description: 'attempt id' }] },
    response: { type: 'object', description: 'record {id, chainId, address, verificationId, status, match, code, message, via, requestedAt, updatedAt, finishedAt, retryAt}, following' },
    handler: (ctx: Ctx) => {
      const id = Number(ctx.params[0]);
      const record = Number.isSafeInteger(id) ? verificationById(id) : null;
      // An attempt for an address the index does not hold is an admin's: a reader is told it does not exist.
      if (!record || (!ctx.auth.admin && !getContract(record.chainId, record.address))) throw httpError(404, 'No such verification attempt');
      ctx.send(200, { record, following: isFollowing(record.id) });
    },
  },
];
