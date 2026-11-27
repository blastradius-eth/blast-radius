/**
 * HTTP routes, all under /api/bytecode/:
 *   GET  /api/bytecode/<chain>/<address>       bytecode detail (fetches and analyzes code not analyzed yet)
 *   GET  /api/bytecode/selector/<0x + 8 hex>   how many indexed contracts have a selector, and the top 50
 *   GET  /api/bytecode/stats                   coverage of the analysis
 *   POST /api/bytecode/backfill                start the backfill job (write)
 */
import { httpError, type Route } from '../../core/registry.ts';
import { isChainId, parseChain } from '../../chains.ts';
import { submitJob } from '../../core/jobs.ts';
import { getContract } from '../../db/db.ts';
import { getAddress } from './store.ts';
import { bytecodeDetail, selectorReport, stats } from './report.ts';

const chainOf = (s: string): number => {
  const n = Number(s);
  if (!Number.isSafeInteger(n) || !isChainId(n)) throw httpError(404, `Unknown chain ${s.slice(0, 20)}`);
  return n;
};
const flag = (v: string | null) => v === '1' || v === 'true' || v === 'yes';

const ADDRESS = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' };

export const ROUTES: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/bytecode\/(\d{1,12})\/(0x[0-9a-fA-F]{40})$/,
    rateLimit: 60,
    describe: 'Bytecode of one contract: metadata compiler vs verified compiler, selectors with names, opcode flags, the 10 most similar indexed contracts',
    summary: 'bytecode detail',
    params: { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d+$', description: 'chain id' }, ADDRESS] },
    query: {
      type: 'object',
      properties: {
        lookup: { type: 'string', enum: ['1', '0'], description: '1: look unknown selectors up in the remote signature database (tells it which selectors you look at)' },
        fetch: { type: 'string', enum: ['1', '0'], description: '0: never fetch code that is not analyzed yet (default 1: one eth_getCode)' },
      },
    },
    response: {
      type: 'object',
      description:
        'chainId, address, indexed, verified, name, analyzed, check, implementation, coverage {complete, unanalyzed, pending, analyzedCodes, byChain} (similar code among unanalyzed contracts is not listed), code {codeHash, size, metadata, verifiedCompiler, agreement, compiler, inferred, flags, selectors, identical, similar}',
    },
    handler: async (ctx) => {
      const chainId = chainOf(ctx.params[0]);
      const address = ctx.params[1].toLowerCase();
      // Fetching and storing the code of an address that is not indexed is for admins (anyone on a server without an
      // admin token): otherwise any caller could grow the database with arbitrary contracts.
      const indexed = !!getContract(chainId, address);
      if (!indexed && !getAddress(chainId, address) && !ctx.auth.admin && ctx.url.searchParams.get('fetch') !== '0')
        throw httpError(403, `${address} is not indexed. Index it first (POST /api/index), or ask with the admin token.`);
      const fetch = ctx.url.searchParams.get('fetch') !== '0';
      const d = await bytecodeDetail(chainId, address, { fetch, lookup: flag(ctx.url.searchParams.get('lookup')) });
      if (!d.analyzed && !d.indexed) throw httpError(404, fetch ? `${address} has no code on chain ${chainId}` : `${address} is neither indexed nor analyzed on chain ${chainId}`);
      ctx.send(200, d);
    },
  },
  {
    method: 'GET',
    path: /^\/api\/bytecode\/selector\/(0x[0-9a-fA-F]{8})$/,
    rateLimit: 30,
    describe: 'Every indexed deployment running code with a function selector (own code, unlinked minimal proxies, linked clones and proxies), and the top ones by stored value at risk',
    summary: 'contracts with a selector',
    params: { type: 'array', prefixItems: [{ type: 'string', pattern: '^0x[0-9a-fA-F]{8}$' }] },
    query: {
      type: 'object',
      properties: { chain: { type: 'string', description: 'only this chain (id or name)' }, limit: { type: 'string', pattern: '^\\d{1,3}$', description: 'rows in top (default 50, max 200)' } },
    },
    response: {
      type: 'object',
      description:
        'selector, names, source, codes, contracts, direct, clones, proxies, verified, byChain, valuation (what valueUsd means), top[]: {chainId, address, name, verified, language, compilerVersion, codeHash, match: direct|clone|proxy, implementation, valueUsd, valuedAt}',
    },
    handler: (ctx) => {
      const sel = parseInt(ctx.params[0].slice(2), 16);
      const chainArg = ctx.url.searchParams.get('chain');
      let chainId: number | undefined;
      if (chainArg) {
        try {
          chainId = parseChain(chainArg.slice(0, 40));
        } catch (e) {
          throw httpError(400, (e as Error).message);
        }
      }
      const limitArg = ctx.url.searchParams.get('limit');
      const limit = limitArg && /^\d{1,3}$/.test(limitArg) ? Number(limitArg) : 50;
      ctx.send(200, selectorReport(sel, { chainId, limit }));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/bytecode\/stats$/,
    describe: 'Coverage of the bytecode analysis: codes, metadata, address checks per chain, pending work',
    summary: 'bytecode coverage',
    response: { type: 'object' },
    handler: (ctx) => ctx.send(200, stats()),
  },
  {
    method: 'POST',
    path: /^\/api\/bytecode\/backfill$/,
    rateLimit: 10,
    describe: 'Start the bytecode:backfill job: fetch (eth_getCode), check and analyze every indexed contract not checked yet',
    summary: 'start a bytecode backfill',
    body: {
      type: 'object',
      additionalProperties: false,
      properties: { chainId: { description: 'chain id or name (default: every chain)' }, limit: { type: 'integer', minimum: 1 }, force: { type: 'boolean', description: 're-check and re-analyze everything' } },
    },
    response: { type: 'object', properties: { id: { type: 'string' }, deduped: { type: 'boolean' } } },
    handler: async (ctx) => {
      const body = await ctx.body();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Send the params as a JSON object');
      // normalize + validate run inside submitJob (chain names become ids; unknown keys are a 400)
      const { id, deduped } = submitJob('bytecode:backfill', body);
      ctx.send(deduped ? 200 : 202, { id, deduped });
    },
  },
];
