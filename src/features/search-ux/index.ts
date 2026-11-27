/**
 * search-ux: re-run, refine and compare searches fast.
 *
 *   saved searches   search_ux_saved; CRUD under /api/search-ux/saved; CLI `search-ux saved list|add|rm|run`
 *   recent runs      GET /api/search-ux/runs (from the core commitments table, via the search_ux_runs index)
 *   compare          GET /api/search-ux/compare?a=&b= (+ .csv); CLI `search-ux compare <a> <b>`
 *   suggestions      GET /api/search-ux/suggest?field=&prefix=&chain=&limit=
 *   query help       GET /api/search-ux/fields
 *
 * See docs/features/search-ux.md.
 */
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { httpError, registerCommands, registerMigration, registerRoutes, registerService, type Ctx, type JsonSchema, type Route } from '../../core/registry.ts';
import { getChain, parseChain } from '../../chains.ts';
import { errText, redact } from '../../config.ts';
import { runQuery } from '../../query/engine.ts';
import { log } from '../../util/log.ts';
import { termJson, termLine, termText } from '../../util/term.ts';
import { COMPARE_DEFAULTS, COMPARE_MAX_LIMIT, compareCsvLines, compareOptions, compareRuns, type CompareResult } from './compare.ts';
import { fieldsHelp } from './fields.ts';
import { cleanQuery, summarize } from './query.ts';
import {
  COMMITMENT_ID,
  MIGRATIONS,
  RUNS_MAX_LIMIT,
  SAVED_LIMITS,
  createSaved,
  deleteSaved,
  findSaved,
  getRun,
  getSaved,
  indexAllRuns,
  listRuns,
  listSaved,
  listSavedPage,
  markRun,
  onRunsPending,
  pendingRuns,
  syncRuns,
  updateSaved,
  type RunMeta,
  type Saved,
} from './store.ts';
import { SUGGEST_FIELDS, SUGGEST_LIMITS, parseField, suggest } from './suggest.ts';

for (const m of MIGRATIONS) registerMigration(m);

/* ------------------------------------------------------------------ background run indexer (server only) */

/** One slice of indexing, then a pause so requests are served in between: the event loop is never held for long. */
const INDEX_SLICE_MS = 40;
const INDEX_GAP_MS = 20;

registerService({
  id: 'search-ux:runs-index',
  describe: 'indexes stored query results for Recent runs in short slices (after an install or upgrade, and when reads find new ones)',
  start: ({ signal, log: say }) => {
    let timer: NodeJS.Timeout | null = null;
    let busy = false;
    let done = 0;
    const step = () => {
      timer = null;
      if (signal.aborted) return;
      busy = true;
      let pending = 0;
      try {
        const r = syncRuns({ budgetMs: INDEX_SLICE_MS });
        done += r.added;
        pending = r.pending;
      } catch (e) {
        // A read kicks it again later; never a crash loop.
        say(`indexing stored runs failed: ${redact(errText(e))}`);
        pending = 0;
      } finally {
        busy = false;
      }
      if (pending > 0) later(INDEX_GAP_MS);
      else if (done > 0) {
        say(`run index up to date (${done.toLocaleString('en-US')} stored runs indexed)`);
        done = 0;
      }
    };
    const later = (ms: number) => {
      if (timer || busy || signal.aborted) return;
      timer = setTimeout(step, ms);
      timer.unref();
    };
    onRunsPending(() => later(0));
    signal.addEventListener(
      'abort',
      () => {
        if (timer) clearTimeout(timer);
        timer = null;
        onRunsPending(null);
      },
      { once: true },
    );
    later(0); // catch up on whatever is stored (the whole table right after an install or an upgrade)
  },
});

/* ------------------------------------------------------------------ HTTP */

const ID = '(\\d{1,12})';
const sp = (ctx: Ctx, k: string, max = 64): string | undefined => {
  const v = ctx.url.searchParams.get(k);
  if (v === null || v === '') return undefined;
  if (v.length > max) throw httpError(400, `${k}: at most ${max} characters`);
  return v;
};
const commitmentParam = (ctx: Ctx, k: string, required: boolean): string | undefined => {
  const v = sp(ctx, k, 16);
  if (v === undefined) {
    if (required) throw httpError(400, `${k} is required: a 16-character commitment id`);
    return undefined;
  }
  if (!COMMITMENT_ID.test(v)) throw httpError(400, `${k} must be a 16-character commitment id`);
  return v;
};
const intParam = (ctx: Ctx, k: string, def: number, min: number, max: number): number => {
  const v = sp(ctx, k, 12);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw httpError(400, `${k} must be a whole number from ${min} to ${max}`);
  return n;
};
const savedId = (ctx: Ctx) => {
  const n = Number(ctx.params[0]);
  if (!Number.isSafeInteger(n) || n < 1) throw httpError(404, 'No such saved search');
  return n;
};

const S = {
  str: { type: 'string' },
  int: { type: 'integer' },
  num: { type: 'number' },
  bool: { type: 'boolean' },
  id: { type: 'string', pattern: '^[0-9a-f]{16}$' },
} as const;
const runSchema: JsonSchema = {
  type: 'object',
  properties: {
    id: S.id,
    createdAt: S.int,
    version: S.int,
    label: { type: ['string', 'null'] },
    chains: { type: 'array', items: S.int },
    blocks: { type: 'object' },
    block: { type: ['integer', 'null'] },
    counts: { type: 'object' },
    totalUsd: S.num,
    rowCount: S.int,
    listHash: S.str,
    summary: S.str,
    query: { type: 'object' },
    queryKey: S.str,
    prevId: { type: ['string', 'null'] },
  },
};
const savedSchema: JsonSchema = {
  type: 'object',
  properties: {
    id: S.int,
    name: S.str,
    query: { type: 'object' },
    notes: S.str,
    pinned: S.bool,
    createdAt: S.int,
    updatedAt: S.int,
    lastRunId: { type: ['string', 'null'] },
    lastRunAt: { type: ['integer', 'null'] },
    summary: S.str,
    queryKey: S.str,
    lastRun: { oneOf: [runSchema, { type: 'null' }] },
  },
};
const savedBody: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', maxLength: SAVED_LIMITS.name },
    query: { type: 'object', description: 'a Query (core fields plus registered condition fields); must pass validateQuery' },
    notes: { type: 'string', maxLength: SAVED_LIMITS.notes },
    pinned: S.bool,
    lastRunId: { type: ['string', 'null'], pattern: '^[0-9a-f]{16}$' },
  },
};
const compareQuery: JsonSchema = {
  type: 'object',
  required: ['a', 'b'],
  properties: {
    a: { ...S.id, description: 'the earlier run (before)' },
    b: { ...S.id, description: 'the later run (after)' },
    minUsd: { type: 'string', description: `a common row counts as changed when its value moved by at least this many dollars (default ${COMPARE_DEFAULTS.minUsd})` },
    minPct: { type: 'string', description: `... and by at least this % of the larger value (default ${COMPARE_DEFAULTS.minPct})` },
    minRank: { type: 'string', description: 'a rank move of at least this many places also counts (default 0: off)' },
    drainPct: { type: 'string', description: `"drained": lost at least this % of its value (default ${COMPARE_DEFAULTS.drainPct})` },
    drainMinUsd: { type: 'string', description: `"drained" only counts rows worth at least this much in A (default ${COMPARE_DEFAULTS.drainMinUsd})` },
    limit: { type: 'string', description: `rows per list in the answer, 1-${COMPARE_MAX_LIMIT} (default ${COMPARE_DEFAULTS.limit})` },
  },
};

function compareArgs(ctx: Ctx) {
  const a = commitmentParam(ctx, 'a', true)!;
  const b = commitmentParam(ctx, 'b', true)!;
  const opts = compareOptions({
    minUsd: sp(ctx, 'minUsd', 24),
    minPct: sp(ctx, 'minPct', 12),
    minRank: sp(ctx, 'minRank', 12),
    drainPct: sp(ctx, 'drainPct', 12),
    drainMinUsd: sp(ctx, 'drainMinUsd', 24),
    limit: sp(ctx, 'limit', 6),
  });
  return { a, b, opts };
}

/** Write lines to a streamed response in chunks, waiting for the socket when its buffer is full (or the client left). */
async function writeLines(res: ServerResponse, lines: Iterable<string>) {
  let chunk: string[] = [];
  const flush = async () => {
    if (!chunk.length || res.destroyed) return;
    const ok = res.write(`${chunk.join('\n')}\n`);
    chunk = [];
    if (!ok) await Promise.race([once(res, 'drain'), once(res, 'close')]);
  };
  for (const l of lines) {
    if (res.destroyed) return;
    chunk.push(l);
    if (chunk.length >= 2000) await flush();
  }
  await flush();
  if (!res.destroyed) res.end();
}

const ROUTES: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/search-ux\/saved$/,
    rateLimit: 240,
    describe: 'Saved searches, pinned first, then most recently updated (pending: stored runs not indexed yet)',
    summary: 'List saved searches',
    response: { type: 'object', properties: { saved: { type: 'array', items: savedSchema }, pending: S.int } },
    handler: (ctx) => ctx.send(200, listSavedPage()),
  },
  {
    method: 'POST',
    path: /^\/api\/search-ux\/saved$/,
    rateLimit: 60,
    describe: 'Save a search: {"name", "query", "notes"?, "pinned"?, "lastRunId"?} (the query must pass validateQuery)',
    summary: 'Create a saved search',
    body: { ...savedBody, required: ['name', 'query'] },
    response: { type: 'object', properties: { saved: savedSchema } },
    handler: async (ctx) => ctx.send(201, { saved: createSaved(await ctx.body()) }),
  },
  {
    method: 'GET',
    path: new RegExp(`^\\/api\\/search-ux\\/saved\\/${ID}$`),
    rateLimit: 240,
    describe: 'One saved search with its last run',
    summary: 'Get a saved search',
    params: { type: 'array', items: [{ type: 'string', pattern: '^\\d{1,12}$' }] },
    response: { type: 'object', properties: { saved: savedSchema } },
    handler: (ctx) => {
      const s = getSaved(savedId(ctx));
      if (!s) throw httpError(404, 'No such saved search');
      ctx.send(200, { saved: s });
    },
  },
  {
    method: 'PATCH',
    path: new RegExp(`^\\/api\\/search-ux\\/saved\\/${ID}$`),
    rateLimit: 120,
    describe: 'Change a saved search: any of {"name", "query", "notes", "pinned", "lastRunId"}',
    summary: 'Update a saved search',
    params: { type: 'array', items: [{ type: 'string', pattern: '^\\d{1,12}$' }] },
    body: savedBody,
    response: { type: 'object', properties: { saved: savedSchema } },
    handler: async (ctx) => ctx.send(200, { saved: updateSaved(savedId(ctx), await ctx.body()) }),
  },
  {
    method: 'DELETE',
    path: new RegExp(`^\\/api\\/search-ux\\/saved\\/${ID}$`),
    rateLimit: 60,
    describe: 'Delete a saved search (its runs stay: they are commitments)',
    summary: 'Delete a saved search',
    params: { type: 'array', items: [{ type: 'string', pattern: '^\\d{1,12}$' }] },
    response: { type: 'object', properties: { deleted: S.bool, id: S.int } },
    handler: (ctx) => {
      const id = savedId(ctx);
      if (!deleteSaved(id)) throw httpError(404, 'No such saved search');
      ctx.send(200, { deleted: true, id });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/search-ux\/runs$/,
    rateLimit: 240,
    describe: `Recent runs (stored query results), newest first: ?limit= (1-${RUNS_MAX_LIMIT}, default 50) &before=<id of the last run seen> &sameAs=<run id: only runs of the same search>; pending counts runs not indexed yet`,
    summary: 'List recent runs',
    query: {
      type: 'object',
      properties: { limit: { type: 'string' }, before: { type: 'string', pattern: '^[0-9a-f]{16}$' }, sameAs: { type: 'string', pattern: '^[0-9a-f]{16}$' } },
    },
    response: {
      type: 'object',
      properties: {
        runs: { type: 'array', items: runSchema },
        next: { type: ['string', 'null'] },
        pending: { ...S.int, description: 'stored runs not indexed yet (right after an install or upgrade); they appear as the background indexer reaches them' },
      },
    },
    handler: (ctx) =>
      ctx.send(
        200,
        listRuns({
          limit: intParam(ctx, 'limit', 50, 1, RUNS_MAX_LIMIT),
          before: commitmentParam(ctx, 'before', false) ?? null,
          sameAs: commitmentParam(ctx, 'sameAs', false) ?? null,
        }),
      ),
  },
  {
    method: 'GET',
    path: /^\/api\/search-ux\/runs\/([0-9a-f]{16})$/,
    rateLimit: 240,
    describe: 'One run: when, which chains and blocks, counts, value, summary, the previous run of the same search (not the rows)',
    summary: 'Get a run',
    params: { type: 'array', items: [{ type: 'string', pattern: '^[0-9a-f]{16}$' }] },
    response: { type: 'object', properties: { run: runSchema, pending: { ...S.int, description: 'stored runs not indexed yet: while it is above 0, prevId may still be found' } } },
    handler: (ctx) => {
      const r = getRun(ctx.params[0]);
      if (!r) throw httpError(404, `No stored run ${ctx.params[0]}`);
      ctx.send(200, { run: r, pending: pendingRuns() });
    },
  },
  {
    method: 'GET',
    path: /^\/api\/search-ux\/compare$/,
    rateLimit: 30,
    describe:
      'Compare two runs: ?a=<before>&b=<after> -> added, removed, changed (value/rank past thresholds), drained, valued only in A or B (one run did not value a row fully, at the same block), unchanged count, value deltas',
    summary: 'Compare two runs',
    query: compareQuery,
    response: {
      type: 'object',
      properties: {
        a: runSchema,
        b: runSchema,
        thresholds: { type: 'object' },
        counts: { type: 'object' },
        totals: { type: 'object' },
        added: { type: 'array' },
        removed: { type: 'array' },
        changed: { type: 'array' },
        drained: { type: 'array' },
        valuedOnlyInB: { type: 'array', description: 'rows B valued and A did not (fully), at the same block: a valuation coverage difference, not a change on chain' },
        valuedOnlyInA: { type: 'array', description: 'rows A valued and B did not (fully), at the same block' },
        coverage: {
          type: 'object',
          description: 'how completely each run was valued: {a, b} each {settled (QueryResult.settled, null when the run does not say), notes (its warnings that say values were left out), marked (rows marked extras.valuation.incomplete), incomplete, unavailable (per chain, the valuation adapters that cannot run there at all, optional)}',
        },
        more: { type: 'object' },
        notes: { type: 'array', items: S.str },
      },
    },
    handler: (ctx) => {
      const { a, b, opts } = compareArgs(ctx);
      ctx.send(200, compareRuns(a, b, opts));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/search-ux\/compare\.csv$/,
    rateLimit: 30,
    describe: 'The full diff of two runs as CSV: every added, removed, changed, drained and valued-only row, however long the lists (limit is ignored)',
    summary: 'Compare two runs (CSV)',
    query: compareQuery,
    response: { type: 'string', contentMediaType: 'text/csv' },
    handler: async (ctx) => {
      const { a, b, opts } = compareArgs(ctx);
      const lines = compareCsvLines(a, b, opts); // errors (400/404) are thrown here, before anything is sent
      await writeLines(ctx.stream(200, 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="blast-radius-diff-${a}-${b}.csv"` }), lines);
    },
  },
  {
    method: 'GET',
    path: /^\/api\/search-ux\/suggest$/,
    rateLimit: 600,
    describe: `Autocomplete: ?field=${SUGGEST_FIELDS.join('|')}&prefix=&chain=&limit= -> distinct values with contract counts`,
    summary: 'Suggest query values',
    query: {
      type: 'object',
      required: ['field'],
      properties: {
        field: { type: 'string', enum: [...SUGGEST_FIELDS] },
        prefix: { type: 'string', maxLength: SUGGEST_LIMITS.prefix },
        chain: { type: 'string', description: 'chain id or name (default: every chain)' },
        limit: { type: 'string', description: `1-${SUGGEST_LIMITS.limit} (default ${SUGGEST_LIMITS.defaultLimit})` },
      },
    },
    response: {
      type: 'object',
      properties: {
        field: S.str,
        prefix: S.str,
        chainId: { type: ['integer', 'null'] },
        items: { type: 'array', items: { type: 'object', properties: { value: S.str, count: S.int, detail: S.str } } },
        cached: S.bool,
        tookMs: S.num,
      },
    },
    handler: (ctx) => {
      const field = parseField(sp(ctx, 'field', 16));
      const prefix = ctx.url.searchParams.get('prefix') ?? '';
      if (prefix.length > SUGGEST_LIMITS.prefix) throw httpError(400, `prefix: at most ${SUGGEST_LIMITS.prefix} characters`);
      const chain = sp(ctx, 'chain', 24);
      const chainId = chain === undefined || chain === 'all' ? null : parseChain(/^\d+$/.test(chain) ? Number(chain) : chain);
      ctx.send(200, suggest(field, prefix, { chainId, limit: intParam(ctx, 'limit', SUGGEST_LIMITS.defaultLimit, 1, SUGGEST_LIMITS.limit) }));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/search-ux\/fields$/,
    rateLimit: 120,
    describe: 'Query help: every query field (core and registered conditions), range syntax, and example signatures',
    summary: 'Query fields and examples',
    response: { type: 'object', properties: { fields: { type: 'array' }, conditions: { type: 'array' }, syntax: { type: 'array' }, examples: { type: 'array' } } },
    handler: async (ctx) => ctx.send(200, await fieldsHelp()),
  },
];
registerRoutes(ROUTES);

/* ------------------------------------------------------------------ CLI */

const GROUP = 'Saved searches and runs';
/**
 * Every line this CLI prints goes through here. Names, labels, summaries and evidence are attacker-controlled: on a
 * terminal every control, zero-width and bidi character is blanked (termText keeps newlines and tabs), so a contract
 * name can never set the window title, clear the screen, recolour or erase rows, or reorder what follows. Piped to a
 * file or a program (not a TTY) the text is written as it is (the CSV and JSON stay byte-exact), as the core's
 * `query --csv` does.
 */
export const terminalText = (text: string, tty: boolean): string => (tty ? termText(text) : text);
const out = (s: string) => void process.stdout.write(terminalText(s.endsWith('\n') ? s : `${s}\n`, !!process.stdout.isTTY));
/** JSON for stdout: the characters JSON leaves raw (C1, bidi, zero-width) escaped, lossless (termJson). */
const outJson = (v: unknown) => out(termJson(v, 2));
const usd = (n: number) => {
  const v = Math.abs(n);
  const s = v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(0)}`;
  return n < 0 ? `-${s}` : s;
};
const when = (t: number | null) => (t ? new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 16) : '-');
const pad = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));
const chainNames = (ids: number[]) =>
  ids
    .map((c) => {
      try {
        return getChain(c).short;
      } catch {
        return String(c);
      }
    })
    .join(',');
const blocksText = (r: RunMeta) =>
  r.chains
    .map((c) => r.blocks[String(c)])
    .map((b) => (b === null || b === undefined ? '-' : String(b)))
    .join(',');
/** Text that came from users or chain data, on one line and safe for a terminal (no controls, zero-width or bidi characters). */
const plain = (s: unknown) => termLine(s);

function printSaved(list: Saved[]) {
  if (!list.length) return out('no saved searches yet (search-ux saved add <name> --query \'{...}\' | --preset <id> | --from-run <id>)');
  const lines = [`${'id'.padStart(5)}  ${'pin'.padEnd(3)}  ${pad('name', 32)}  ${'last run'.padEnd(16)}  ${'value'.padStart(9)}  search`];
  for (const s of list)
    lines.push(
      `${String(s.id).padStart(5)}  ${(s.pinned ? ' * ' : '   ').padEnd(3)}  ${pad(plain(s.name), 32)}  ${(s.lastRunId ?? '-').padEnd(16)}  ${(s.lastRun ? usd(s.lastRun.totalUsd) : '-').padStart(9)}  ${plain(s.summary)}`,
    );
  out(lines.join('\n'));
}

function printRuns(runs: RunMeta[], next: string | null) {
  if (!runs.length) return out('no runs stored yet: run a query (query ..., or the web app) first');
  const lines = [`${'id'.padEnd(16)}  ${'created (UTC)'.padEnd(16)}  ${'chains'.padEnd(9)}  ${'block'.padEnd(10)}  ${'rows'.padStart(6)}  ${'value'.padStart(9)}  search`];
  for (const r of runs)
    lines.push(
      `${r.id}  ${when(r.createdAt)}  ${pad(chainNames(r.chains), 9)}  ${pad(blocksText(r), 10)}  ${String(r.counts.returned).padStart(6)}  ${usd(r.totalUsd).padStart(9)}  ${r.partial ? '[partial] ' : ''}${plain(r.label ? `${r.label} · ` : '')}${plain(r.summary)}`,
    );
  if (next) lines.push(`more: search-ux runs --before ${next}`);
  out(lines.join('\n'));
}

function printCompare(r: CompareResult) {
  const t = r.totals;
  const c = r.counts;
  const lines = [
    `A ${r.a.id}  ${when(r.a.createdAt)}  ${chainNames(r.a.chains)} @ ${blocksText(r.a)}  ${c.a} rows  ${usd(t.aUsd)}  ${plain(r.a.label ?? r.a.summary)}`,
    `B ${r.b.id}  ${when(r.b.createdAt)}  ${chainNames(r.b.chains)} @ ${blocksText(r.b)}  ${c.b} rows  ${usd(t.bUsd)}  ${plain(r.b.label ?? r.b.summary)}`,
    '',
    `value  ${usd(t.aUsd)} -> ${usd(t.bUsd)}  (${t.deltaUsd >= 0 ? '+' : ''}${usd(t.deltaUsd)}): added ${usd(t.addedUsd)}, removed ${usd(t.removedUsd)}, common rows lost ${usd(t.commonLostUsd)} and gained ${usd(t.commonGainedUsd)}`,
    `rows   ${c.added} added · ${c.removed} removed · ${c.changed} changed (>= ${usd(r.thresholds.minUsd)} and >= ${r.thresholds.minPct}%${r.thresholds.minRank ? `, or >= ${r.thresholds.minRank} places` : ''}) · ${c.unchanged} unchanged`,
    `drained ${c.drained} of the ${c.drainEligible} rows in both lists worth >= ${usd(r.thresholds.drainMinUsd)} in A lost >= ${r.thresholds.drainPct}% of their value: ${usd(t.drainedUsd)} gone`,
  ];
  if (c.valuedOnlyInB || c.valuedOnlyInA)
    lines.push(
      `valued ${c.valuedOnlyInB} only in B (${usd(t.valuedOnlyInBUsd)}) · ${c.valuedOnlyInA} only in A (${usd(t.valuedOnlyInAUsd)}): at the same block, one run did not value them (fully)`,
    );
  for (const n of r.notes) lines.push(`note: ${n}`);
  const row = (x: CompareResult['added'][number]) =>
    `  ${chainNames([x.chainId]).padEnd(5)} ${x.address}  ${(x.a ? `#${x.a.rank} ${usd(x.a.usd)}` : '-').padEnd(16)} -> ${(x.b ? `#${x.b.rank} ${usd(x.b.usd)}` : '-').padEnd(16)}  ${x.deltaPct === null ? '' : `${x.deltaPct >= 0 ? '+' : ''}${x.deltaPct.toFixed(0)}%`}  ${plain(x.name ?? '')}`;
  for (const [title, rows, total] of [
    ['drained', r.drained, c.drained],
    ['added', r.added, c.added],
    ['removed', r.removed, c.removed],
    ['changed', r.changed, c.changed],
    ['valued only in B', r.valuedOnlyInB, c.valuedOnlyInB],
    ['valued only in A', r.valuedOnlyInA, c.valuedOnlyInA],
  ] as const) {
    if (!rows.length) continue;
    lines.push('', `${title} (${total}, largest first):`);
    for (const x of rows.slice(0, 15)) lines.push(row(x));
    if (total > 15) lines.push(`  … ${total - 15} more (--json or --csv for all)`);
  }
  out(lines.join('\n'));
}

/** The CLI answers from a complete run index: it is its own process, so indexing everything first blocks nobody. */
const indexRuns = () => void indexAllRuns((m) => log.info(`search-ux: ${m}`));

async function readJsonArg(s: string, what: string): Promise<unknown> {
  try {
    return JSON.parse(s);
  } catch {
    throw new Error(`${what} must be JSON, e.g. --query '{"language":"vyper","compiler":"0.3.0"}'`);
  }
}

registerCommands([
  {
    name: 'search-ux saved list',
    group: GROUP,
    usage: 'search-ux saved list [--json]',
    summary: 'saved searches, pinned first',
    options: { json: { type: 'boolean', describe: 'print JSON' } },
    run: async ({ values }) => {
      indexRuns();
      const list = listSaved();
      if (values.json) return outJson(list);
      printSaved(list);
    },
  },
  {
    name: 'search-ux saved add',
    group: GROUP,
    usage: "search-ux saved add <name> (--query '<json>' | --preset <id> | --from-run <commitment id>) [--notes T] [--pin]",
    summary: 'save a search (the query must pass validateQuery)',
    options: {
      query: { type: 'string', describe: 'the query as JSON (core fields plus registered condition fields)' },
      preset: { type: 'string', describe: 'save a preset signature (vyper-2023, erc2771-multicall-2023)' },
      'from-run': { type: 'string', describe: 'save the query of a stored run (a commitment id)' },
      notes: { type: 'string', describe: 'free-text notes' },
      pin: { type: 'boolean', describe: 'pin it to the top of the list' },
      json: { type: 'boolean', describe: 'print the saved search as JSON' },
    },
    run: async ({ values, positionals }) => {
      const name = positionals.join(' ').trim();
      const sources = ['query', 'preset', 'from-run'].filter((k) => values[k] !== undefined);
      if (sources.length !== 1) throw new Error('give exactly one of --query, --preset or --from-run');
      indexRuns();
      let query: unknown;
      let lastRunId: string | undefined;
      if (values.query !== undefined) query = await readJsonArg(values.query, '--query');
      else if (values.preset !== undefined) {
        const { PRESETS } = await import('../../query/presets.ts');
        const p = PRESETS.find((x) => x.id === values.preset);
        if (!p) throw new Error(`no preset ${plain(values.preset).slice(0, 40)}; presets: ${PRESETS.map((x) => x.id).join(', ')}`);
        query = { ...p.query, label: p.query.label ?? p.title };
      } else {
        const id = String(values['from-run']);
        if (!COMMITMENT_ID.test(id)) throw new Error('--from-run takes a 16-character commitment id');
        const r = getRun(id);
        if (!r) throw new Error(`no stored run ${id}`);
        query = r.query;
        lastRunId = id;
      }
      const s = createSaved({ name, query, notes: values.notes, pinned: !!values.pin, lastRunId });
      if (values.json) return outJson(s);
      out(`saved #${s.id} "${plain(s.name)}": ${plain(s.summary)}${s.lastRunId ? ` (last run ${s.lastRunId})` : ''}`);
    },
  },
  {
    name: 'search-ux saved rm',
    group: GROUP,
    usage: 'search-ux saved rm <id|name>',
    summary: 'delete a saved search (its runs stay)',
    run: async ({ positionals }) => {
      const ref = positionals.join(' ').trim();
      if (!ref) throw new Error('which one? search-ux saved rm <id|name>');
      const s = findSaved(ref);
      if (!s) throw new Error(`no saved search ${plain(ref).slice(0, 60)}`);
      deleteSaved(s.id);
      out(`deleted #${s.id} "${plain(s.name)}"`);
    },
  },
  {
    name: 'search-ux saved run',
    group: GROUP,
    usage: 'search-ux saved run <id|name> [--allow-partial] [--json]',
    summary: 'run a saved search now and record it as its last run',
    options: {
      'allow-partial': { type: 'boolean', describe: 'accept a partial list instead of failing (as query --allow-partial)' },
      json: { type: 'boolean', describe: 'print the full result as JSON' },
    },
    run: async ({ values, positionals }) => {
      const ref = positionals.join(' ').trim();
      if (ref) indexRuns();
      const s = ref ? findSaved(ref) : null;
      if (!s) throw new Error(ref ? `no saved search ${plain(ref).slice(0, 60)}` : 'which one? search-ux saved run <id|name>');
      const res = await runQuery(cleanQuery(s.query), { allowPartial: !!values['allow-partial'] });
      if (res.commitment) markRun(s.id, res.commitment.id);
      if (values.json) return outJson(res);
      out(
        `#${s.id} "${plain(s.name)}": ${res.counts.deployments} deployments (${res.counts.sourceMatches} source matches), ${res.counts.withValue} holding value, ${usd(res.totalUsd)} at risk  [${res.tookMs} ms]\nrun ${res.commitment?.id ?? '-'}  list hash ${res.commitment?.listHash ?? '-'}${s.lastRunId ? `\ncompare with the previous run: search-ux compare ${s.lastRunId} ${res.commitment?.id ?? ''}` : ''}`,
      );
    },
  },
  {
    name: 'search-ux runs',
    group: GROUP,
    usage: 'search-ux runs [--limit N] [--before ID] [--same-as ID] [--json]',
    summary: 'recent runs (stored query results), newest first',
    options: {
      limit: { type: 'string', describe: `how many (1-${RUNS_MAX_LIMIT}, default 20)` },
      before: { type: 'string', describe: 'continue after this run id (the previous page’s last)' },
      'same-as': { type: 'string', describe: 'only runs of the same search as this run id' },
      json: { type: 'boolean', describe: 'print JSON' },
    },
    run: async ({ values }) => {
      const limit = values.limit === undefined ? 20 : Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > RUNS_MAX_LIMIT) throw new Error(`--limit must be a whole number from 1 to ${RUNS_MAX_LIMIT}`);
      for (const k of ['before', 'same-as']) if (values[k] !== undefined && !COMMITMENT_ID.test(values[k])) throw new Error(`--${k} takes a 16-character commitment id`);
      indexRuns();
      const r = listRuns({ limit, before: values.before ?? null, sameAs: values['same-as'] ?? null });
      if (values.json) return outJson(r);
      printRuns(r.runs, r.next);
    },
  },
  {
    name: 'search-ux compare',
    group: GROUP,
    usage: 'search-ux compare <a> <b> [--min-usd N] [--min-pct P] [--min-rank R] [--drain-pct P] [--limit N] [--json|--csv]',
    summary: 'what changed between two runs: added, removed, changed, drained',
    options: {
      'min-usd': { type: 'string', describe: `changed: value moved by at least this many dollars (default ${COMPARE_DEFAULTS.minUsd})` },
      'min-pct': { type: 'string', describe: `changed: ... and by at least this % (default ${COMPARE_DEFAULTS.minPct})` },
      'min-rank': { type: 'string', describe: 'changed: or moved at least this many places (default 0: off)' },
      'drain-pct': { type: 'string', describe: `drained: lost at least this % of its value (default ${COMPARE_DEFAULTS.drainPct})` },
      'drain-min-usd': { type: 'string', describe: `drained: only rows worth at least this much in A (default ${COMPARE_DEFAULTS.drainMinUsd})` },
      limit: { type: 'string', describe: `rows per list with --json (default ${COMPARE_DEFAULTS.limit}, max ${COMPARE_MAX_LIMIT}; --csv always has every row)` },
      json: { type: 'boolean', describe: 'print JSON' },
      csv: { type: 'boolean', describe: 'print the full diff as CSV (every row, however long the lists)' },
    },
    run: async ({ values, positionals }) => {
      const [a, b] = positionals;
      if (!a || !b) throw new Error('compare which runs? search-ux compare <a> <b> (ids from search-ux runs)');
      const opts = compareOptions({
        minUsd: values['min-usd'],
        minPct: values['min-pct'],
        minRank: values['min-rank'],
        drainPct: values['drain-pct'],
        drainMinUsd: values['drain-min-usd'],
        limit: values.limit,
      });
      if (values.csv) return out([...compareCsvLines(a, b, opts)].join('\n'));
      const r = compareRuns(a, b, opts);
      if (values.json) return outJson(r);
      printCompare(r);
    },
  },
  {
    name: 'search-ux suggest',
    group: GROUP,
    usage: `search-ux suggest <${SUGGEST_FIELDS.join('|')}> [prefix] [--chain C] [--limit N] [--json]`,
    summary: 'autocomplete values from the index, with contract counts',
    options: {
      chain: { type: 'string', describe: 'one chain (default: every chain)' },
      limit: { type: 'string', describe: `how many (1-${SUGGEST_LIMITS.limit}, default ${SUGGEST_LIMITS.defaultLimit})` },
      json: { type: 'boolean', describe: 'print JSON' },
    },
    run: async ({ values, positionals }) => {
      const field = parseField(positionals[0]);
      const limit = values.limit === undefined ? SUGGEST_LIMITS.defaultLimit : Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > SUGGEST_LIMITS.limit) throw new Error(`--limit must be a whole number from 1 to ${SUGGEST_LIMITS.limit}`);
      const r = suggest(field, positionals.slice(1).join(' '), { chainId: values.chain ? parseChain(values.chain) : null, limit });
      if (values.json) return outJson(r);
      const lines = r.items.map((i) => `${String(i.count).padStart(7)}  ${plain(i.value)}${i.detail ? `   ${plain(i.detail)}` : ''}`);
      lines.push(`(${r.items.length} values, ${r.cached ? 'cached' : `list built in ${r.buildMs} ms`}, ${r.tookMs} ms)`);
      out(lines.join('\n'));
    },
  },
  {
    name: 'search-ux fields',
    group: GROUP,
    usage: 'search-ux fields [--json]',
    summary: 'every query field, range syntax and example signatures',
    options: { json: { type: 'boolean', describe: 'print JSON' } },
    run: async ({ values }) => {
      const h = await fieldsHelp();
      if (values.json) return outJson(h);
      const lines: string[] = ['Query fields'];
      for (const f of [...h.fields, ...h.conditions])
        lines.push(`  ${f.key.padEnd(16)} ${pad(f.type, 40)}  ${f.explain}${f.cli ? ` [${f.cli}]` : ''}${f.owner ? ` (${f.owner})` : ''}`);
      lines.push('', 'Syntax');
      for (const s of h.syntax) lines.push(`  ${s.topic}: ${s.text}${s.examples.length ? `  e.g. ${s.examples.join('  ')}` : ''}`);
      lines.push('', 'Examples');
      for (const e of h.examples) lines.push(`  ${plain(e.title)}\n    ${termJson(e.query, undefined)}\n    ${plain(summarize(e.query))}`);
      out(lines.join('\n'));
    },
  },
]);

