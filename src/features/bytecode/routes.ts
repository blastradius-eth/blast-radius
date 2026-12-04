/**
 * HTTP routes, all under /api/bytecode/:
 *   GET  /api/bytecode/<chain>/<address>       bytecode detail (fetches and analyzes code not analyzed yet)
 *   GET  /api/bytecode/selector/<0x + 8 hex>   how many indexed contracts have a selector, and the top 50
 *   GET  /api/bytecode/stats                   coverage of the analysis, and which disassembler runs (evm-native.ts)
 *   POST /api/bytecode/backfill                start the backfill job (write)
 *   GET  /api/bytecode/<chain>/<address>/disasm?format=evm|listing   the stored code as assembly (text/plain)
 *   GET  /api/bytecode/<chain>/<address>/decompile?lookup=0|1&timeout=30000   the stored code decompiled (Dedaub style)
 */
import { httpError, type Route } from '../../core/registry.ts';
import { isChainId, parseChain } from '../../chains.ts';
import { submitJob } from '../../core/jobs.ts';
import { getContract } from '../../db/db.ts';
import { getAddress } from './store.ts';
import { bytecodeDetail, selectorReport, stats } from './report.ts';
import { evmToolPublicStatus } from './evm-native.ts';
import { MAX_REQUEST_TIMEOUT_MS, MAX_RUNTIME_CODE, codeAtAddress, decompileCached, decompileTimeoutMs, disasmCode, prewarm } from './decompile-run.ts';
import { FUNCTION_SEARCH_RANKS, rankedFunctionSearch, type FunctionSearchRank } from './function-search.ts';
import { ipKey } from '../../server/security.ts';

const chainOf = (s: string): number => {
  const n = Number(s);
  if (!Number.isSafeInteger(n) || !isChainId(n)) throw httpError(404, `Unknown chain ${s.slice(0, 20)}`);
  return n;
};
const flag = (v: string | null) => v === '1' || v === 'true' || v === 'yes';

const ADDRESS = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' };

export const ROUTES: Route[] = [
  {
    method: 'GET', path: /^\/api\/bytecode\/function-search$/, rateLimit: 30,
    describe: 'Find a public ABI interface in the existing local analyzed index (no network request); rank=holdings ranks the matches by what they hold now, read through Infura and priced with DefiLlama on the first page (holdings.ts: kept 30 minutes per address, one read at a time, a time limit, an hourly budget with a per-client share), later pages (and page 1 with read=0) being pages of that ranking',
    summary: 'local function interface search',
    query: { type: 'object', required: ['q'], properties: {
      q: { type: 'string', minLength: 1, maxLength: 300, description: 'Function name, complete ABI signature or 4-byte selector' },
      chainId: { type: 'string', pattern: '^\\d+$', description: 'Optional supported numeric chain id' },
      page: { type: 'string', pattern: '^[1-9]\\d*$', description: '1-based page, 50 deployments per page' },
      rank: { type: 'string', enum: [...FUNCTION_SEARCH_RANKS], description: 'address (default): by chain and address; holdings: by the USD value of the native coin and main assets each match holds now (at most 50,000 matches in scope), largest first, then those holding none, then those whose read failed, then those not read this time. Page 1 reads what is not kept; a later page is a page of the last ranking made for this caller, selector and scope (for 5 minutes after it was made), else ranks the figures kept now and reads nothing' },
      read: { type: 'string', enum: ['0', '1'], description: 'rank=holdings only. 1 (default): page 1 reads what is not kept. 0: page 1 reads nothing either and is, like a later page, a page of the last ranking for this caller, selector and scope (the page asks for it when going back to page 1)' },
    } },
    response: { type: 'object', description: 'kind signatures: locally known overloads; kind matches: selector, signature, rank, exact indexed total, page, pageSize 50, byChain, rows (rank address: by chain and address; rank holdings: by held USD, each row with heldUsd, heldAt (the block read), heldAssets (its largest assets, at most 3), heldUnpriced (assets held without a price now) and heldStatus (read, failed or unread), heldUsd and heldAt null when it was not read, plus holdings {basis, held: matches holding a counted asset, none: holding none, unavailable: failed or not read, unread: not read this time, stopped: why some were not read (time: the time limit; infura: Infura stopped answering; budget: the hourly budget ran out; share: this client\'s share of it ran out; resent: the requests Infura made it send again used what this client\'s first ranking in the hour was allowed, and a search now can read the rest; kept: this answer read nothing (a later page, or read=0) and found no ranking of this search for this client, so it ranks the figures kept now) or null, chains: [{chainId, assets, unpriced}]}), and local analysis coverage; 400 when more than 50,000 matches are in scope; 503 when the live read cannot run now (off, no Infura or no answer from it, busy, what is left of the hourly budget or of this client\'s share cannot cover it, no prices); reads Infura leaves unanswered come back as unavailable rows' },
    handler: async (ctx) => {
      const q = ctx.url.searchParams.get('q') ?? '';
      const chainArg = ctx.url.searchParams.get('chainId');
      const pageArg = ctx.url.searchParams.get('page');
      const rankArg = ctx.url.searchParams.get('rank');
      const readArg = ctx.url.searchParams.get('read');
      if (chainArg !== null && !/^\d{1,12}$/.test(chainArg)) throw httpError(400, 'Choose a supported numeric chainId.');
      if (pageArg !== null && !/^[1-9]\d{0,15}$/.test(pageArg)) throw httpError(400, 'page must be a positive safe integer.');
      if (rankArg !== null && !(FUNCTION_SEARCH_RANKS as readonly string[]).includes(rankArg)) throw httpError(400, 'rank must be address or holdings.');
      if (readArg !== null && readArg !== '0' && readArg !== '1') throw httpError(400, 'read must be 0 or 1.');
      // A visitor who leaves (a new search aborts the old one) gives up its place in the holdings queue, or stops its read.
      const left = new AbortController();
      const gone = () => { if (!ctx.res.writableFinished) left.abort(); };
      ctx.res.once('close', gone);
      try {
        ctx.send(200, await rankedFunctionSearch(q, { ...(chainArg !== null ? { chainId: Number(chainArg) } : {}), ...(pageArg !== null ? { page: Number(pageArg) } : {}),
          ...(rankArg !== null ? { rank: rankArg as FunctionSearchRank } : {}), ...(readArg === '0' ? { read: false } : {}), signal: left.signal,
          ...(ctx.cost.exempt ? {} : { client: ipKey(ctx.ip) }) }));
      } finally {
        ctx.res.off('close', gone);
      }
    },
  },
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
      // the drawer's Code panel is opened next: have a worker load the decompiler meanwhile (decompile-run.ts)
      prewarm();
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
    describe: 'Coverage of the bytecode analysis: codes, metadata, address checks per chain, pending work; and which disassembler runs (wjmelements/evm, or the TypeScript port)',
    summary: 'bytecode coverage',
    response: {
      type: 'object',
      description:
        'analyzerVersion, codes, selectors, cachedSignatures, addresses (per chain and status, with pending), disassembler {engine: native|port, available, via: env|vendor|null, commit, pinned, problem} (no local path)',
    },
    handler: (ctx) => ctx.send(200, { ...stats(), disassembler: evmToolPublicStatus() }),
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
  // The code view (decompile-run.ts): stored code only, never fetched here, so these routes write nothing but the
  // decompiler's cache (and, with lookup=1, the signature caches). The decompiler and the TypeScript disassembler run in
  // a worker under the time limit; the evm view runs wjmelements/evm first where it is built (a child process,
  // evm-native.ts).
  {
    method: 'GET',
    path: /^\/api\/bytecode\/(\d{1,12})\/(0x[0-9a-fA-F]{40})\/disasm$/,
    rateLimit: 30,
    describe:
      "The stored runtime code of one address as assembly (text/plain): evm, the function syntax wjmelements/evm's `evm -d` prints (MSTORE(64,128)), or a listing (pc, opcode, push data, JUMPDESTs labelled, the metadata tail as data)",
    summary: 'disassemble a contract',
    params: { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d+$', description: 'chain id' }, ADDRESS] },
    query: {
      type: 'object',
      properties: { format: { type: 'string', enum: ['evm', 'listing'], description: 'evm (default): nested function syntax, as `evm -d` prints it; listing: one instruction per line' } },
    },
    response: {
      type: 'string',
      contentMediaType: 'text/plain',
      // the answer's headers (the OpenAPI document lists them, src/features/ops/openapi.ts)
      'x-headers': {
        'X-Disassembler': { description: 'which engine printed the text: native (wjmelements/evm itself) or port (the TypeScript port, which makes every listing)', enum: ['native', 'port'] },
        'X-Disassembler-Note': { description: 'present when the port printed the evm view: why wjmelements/evm was not used (printable ASCII, at most 300 characters)' },
      },
      description: `The assembly, as text/plain; charset=utf-8. Header X-Disassembler says which engine made it: native (wjmelements/evm's own \`evm -d\`, evm-native.ts) or port (the TypeScript port, disasm.ts, which also makes every listing); X-Disassembler-Note, when present, says why the native tool was not used. The evm view tries wjmelements/evm first (a wait for one of its run slots and the run, each up to BLAST_EVM_TIMEOUT_MS, and as long again for the probe on first use), and only then the port under its own run slot and time limit, so a 503 can come that much later than the limit it names. 404 for an address whose code is not stored (not indexed, not analyzed yet, or no code), 413 for stored code over ${MAX_RUNTIME_CODE} bytes, 503 while every run slot is busy or when the TypeScript disassembler does not finish within its time limit.`,
    },
    handler: async (ctx) => {
      const chainId = chainOf(ctx.params[0]);
      const format = ctx.url.searchParams.get('format') ?? 'evm';
      if (format !== 'evm' && format !== 'listing') throw httpError(400, 'format must be evm or listing');
      prewarm();
      const { codeHash } = codeAtAddress(chainId, ctx.params[1].toLowerCase());
      const r = await disasmCode(codeHash, format);
      const headers: Record<string, string> = { 'X-Disassembler': r.via };
      // printable ASCII only (a header value); free of local paths: evm-native.ts names a failure by its kind and exit status, never by what the tool wrote
      if (r.warning) headers['X-Disassembler-Note'] = r.warning.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 300);
      ctx.send(200, r.text, 'text/plain; charset=utf-8', headers);
    },
  },
  {
    method: 'GET',
    path: /^\/api\/bytecode\/(\d{1,12})\/(0x[0-9a-fA-F]{40})\/decompile$/,
    rateLimit: 20,
    describe:
      "The stored runtime code of one address decompiled to Dedaub-style pseudo-Solidity: storage variables, events, one function per selector, internal functions, the dispatcher; cached per code hash and decompiler version",
    summary: 'decompile a contract',
    params: { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d+$', description: 'chain id' }, ADDRESS] },
    query: {
      type: 'object',
      properties: {
        lookup: {
          type: 'string',
          enum: ['1', '0'],
          description: '1: look unknown function selectors and event topics up in the remote signature database first (tells it which ones you look at)',
        },
        timeout: {
          type: 'string',
          enum: [String(MAX_REQUEST_TIMEOUT_MS)],
          description: `${MAX_REQUEST_TIMEOUT_MS}: a run with ${MAX_REQUEST_TIMEOUT_MS / 1000} s (the server's own limit, BLAST_DECOMPILE_TIMEOUT_MS, when that is longer) for a contract the server's limit cut short; the one value taken (400 otherwise). Such runs have one run slot of their own when the server's own limit is shorter; a result made with at least as much time (cached, or in flight) is reused`,
        },
      },
    },
    response: {
      type: 'object',
      description:
        'chainId, address, codeHash, version (of the decompiler), language (solidity | vyper | unknown), text, functions [{selector, name, signature?, entry, payable, view, startLine, endLine, kind?, analyzed?}] (analyzed false: cut short before it was analyzed, so payable and view are not known), storage [{slot, kind, name, type?, offset?, bytes?}], events [{topic0, name?}], warnings, complete (false: cut short, or something it could not follow; reasons? says why), reasons?, timedOut, stoppedBy? (time | steps | memory; steps: its step budget, which grows with the time limit), timeoutMs (the time limit of the run that made it), stats {blocks, ms}, lineMap? (per line of text, the pc range [first, last] it comes from, or null), cached, lookup? {functions, events: {asked, named, failed}}. 400 for a timeout other than 30000; 404, 413 and 503 as for disasm.',
      required: ['chainId', 'address', 'codeHash', 'language', 'text', 'functions', 'storage', 'events', 'warnings', 'complete', 'cached'],
      properties: {
        chainId: { type: 'integer' },
        address: { type: 'string' },
        codeHash: { type: 'string' },
        version: { type: 'string' },
        language: { type: 'string', enum: ['solidity', 'vyper', 'unknown'] },
        text: { type: 'string' },
        functions: { type: 'array', items: { type: 'object' } },
        storage: { type: 'array', items: { type: 'object' } },
        events: { type: 'array', items: { type: 'object' } },
        warnings: { type: 'array', items: { type: 'string' } },
        complete: { type: 'boolean' },
        reasons: { type: 'array', items: { type: 'string' }, description: 'when incomplete: why, the reason for the whole result first, then each function’s' },
        timedOut: { type: 'boolean' },
        stoppedBy: { type: 'string', enum: ['time', 'steps', 'memory'] },
        timeoutMs: { type: 'integer', description: 'the time limit (ms) of the run that made this result' },
        stats: { type: 'object' },
        lineMap: { type: 'array', description: 'per line of text (index = line - 1): the pc range [first, last] the line comes from, or null' },
        cached: { type: 'boolean' },
        lookup: { type: 'object' },
      },
    },
    handler: async (ctx) => {
      const chainId = chainOf(ctx.params[0]);
      const address = ctx.params[1].toLowerCase();
      const t = ctx.url.searchParams.get('timeout');
      // one longer time limit, for a contract the server's limit cut short (never less: a short limit only wastes a run).
      // Not any value: each new one would miss the cache and the run in flight, and run the contract again.
      if (t !== null && t !== String(MAX_REQUEST_TIMEOUT_MS)) throw httpError(400, `timeout must be ${MAX_REQUEST_TIMEOUT_MS} (more time than the server's limit), or left out`);
      const timeoutMs = t === null ? undefined : Math.max(decompileTimeoutMs(), MAX_REQUEST_TIMEOUT_MS);
      prewarm();
      const { codeHash } = codeAtAddress(chainId, address);
      const r = await decompileCached(codeHash, { lookupNames: flag(ctx.url.searchParams.get('lookup')), ...(timeoutMs ? { timeoutMs } : {}) });
      ctx.send(200, { chainId, address, ...r });
    },
  },
];
