/**
 * ops: the operations side of Blast Radius as a public good.
 *
 *   - CC0 dataset exports: job ops:export, GET/POST /api/ops/exports, downloads, CLI `ops export`
 *   - OpenAPI 3.1 for every registered route: GET /api/ops/openapi.json, CLI `ops openapi`
 *   - doctor: POST /api/ops/doctor (admin; a POST because it spends API calls, so other sites cannot trigger it), CLI `ops doctor`
 *   - backup: CLI `ops backup <file>`
 *   - the web module web/features/ops.js (view #/api: endpoints, exports, doctor)
 * No tables of its own: exports live on disk (<data dir>/exports/<id>/), described by their manifest.json.
 * BLAST_OPS_PUBLIC_EXPORTS=1 makes the export listing and downloads public (token-free), for an instance that
 * publishes its dataset; by default they need the API token like every other route. Even then, an export that holds
 * query-derived data (valuations, addresses added by hand: manifest.sensitive) is never served without a token.
 */
import { termJson, termText } from '../../util/term.ts';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { httpError, registerCommands, registerJob, registerRoutes, type Ctx } from '../../core/registry.ts';
import { getJob, listJobs, submitJob } from '../../core/jobs.ts';
import { parseChains } from '../../chains.ts';
import { log } from '../../util/log.ts';
import { backupDb } from './backup.ts';
import { formatDoctor, runDoctor } from './doctor.ts';
import {
  DEFAULT_TABLES,
  EXPORT_FORMATS,
  EXPORT_ID_SRC,
  EXPORT_TABLES,
  OPT_IN,
  TABLES,
  exportFile,
  exportParamErrors,
  isPublishable,
  listExports,
  readManifest,
  removeExport,
  runExport,
  summarize,
  type ExportParams,
} from './export.ts';
import { CC0_URL } from './cc0.ts';
import { buildOpenApi, validateOpenApi } from './openapi.ts';

const PUBLIC_EXPORTS = process.env.BLAST_OPS_PUBLIC_EXPORTS === '1';
/** Without the core's streaming helper, downloads are read into memory: up to this size. */
const BUFFER_LIMIT = 64 * 1024 * 1024;

/* ------------------------------------------------------------------ job */

const EXPORT_PARAMS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    format: { type: 'string', enum: [...EXPORT_FORMATS], default: 'jsonl', description: 'gzip-compressed JSON Lines or CSV (RFC 4180)' },
    chains: { type: 'array', items: { type: ['integer', 'string'] }, minItems: 1, maxItems: 16, description: 'Chain ids or names (default: every chain)' },
    tables: {
      type: 'array',
      items: { type: 'string', enum: [...EXPORT_TABLES] },
      minItems: 1,
      uniqueItems: true,
      description: `Tables to export (default: ${DEFAULT_TABLES.join(', ')}). valuations only when named: ${OPT_IN.valuations}`,
    },
    includeManual: { type: 'boolean', default: false, description: `Also export ${OPT_IN['manual-addresses']}` },
  },
};

/**
 * Canonical params, so the same export asked twice dedupes: defaults filled, chains as sorted ids, tables in their
 * fixed order (the default set as no tables at all), includeManual only when true.
 */
export function normalizeExportParams(p: any): any {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
  const out: any = { ...p };
  out.format = out.format === undefined || out.format === null || out.format === '' ? 'jsonl' : typeof out.format === 'string' ? out.format.trim().toLowerCase() : out.format;
  if (out.chains === undefined || out.chains === null || out.chains === '' || (typeof out.chains === 'string' && out.chains.trim().toLowerCase() === 'all')) delete out.chains;
  else {
    const list = Array.isArray(out.chains) ? out.chains.slice(0, 16) : [out.chains];
    if (list.some((c: unknown) => typeof c !== 'string' && typeof c !== 'number')) throw httpError(400, 'chains must be chain ids or names');
    out.chains = [...new Set(parseChains(list as (string | number)[]))].sort((a, b) => a - b);
  }
  if (out.tables === undefined || out.tables === null) delete out.tables;
  else if (Array.isArray(out.tables)) {
    const asked = [...new Set(out.tables.map((t: unknown) => String(t).trim().toLowerCase()))] as string[];
    const known = EXPORT_TABLES.filter((t) => asked.includes(t));
    const unknown = asked.filter((t) => !(EXPORT_TABLES as readonly string[]).includes(t));
    const isDefault = !unknown.length && known.length === DEFAULT_TABLES.length && known.every((t) => DEFAULT_TABLES.includes(t));
    out.tables = unknown.length ? [...known, ...unknown] : isDefault ? undefined : known;
    if (out.tables === undefined) delete out.tables;
  }
  if (out.includeManual === undefined || out.includeManual === null || out.includeManual === false) delete out.includeManual;
  return out;
}

registerJob({
  type: 'ops:export',
  describe: 'Write a CC0 dataset export (contracts, features, files, deployments; valuations only when named; gzip JSONL or CSV) to <data dir>/exports/<id>/',
  paramsSchema: EXPORT_PARAMS_SCHEMA,
  normalize: normalizeExportParams,
  validate: (p) => exportParamErrors(p),
  run: async (p: ExportParams, ctx) => {
    const out = await runExport(p, { signal: ctx.signal, progress: ctx.progress, log: ctx.log });
    const m = out.manifest;
    return {
      id: out.id,
      format: m.format,
      rows: Object.fromEntries(m.tables.map((t) => [t.table, t.rows])),
      bytes: m.tables.reduce((a, t) => a + t.bytes, 0) + m.files.reduce((a, f) => a + f.bytes, 0),
      files: m.tables.length + m.files.length + 2,
      sensitive: m.sensitive,
      manualLeftOut: out.manualLeftOut,
      ms: out.ms,
    };
  },
});

/* ------------------------------------------------------------------ routes */

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A visitor without a token on a server that needs one: only possible on the public routes (BLAST_OPS_PUBLIC_EXPORTS). */
const anonymousPublic = (ctx: Ctx) => !!ctx.server?.authRequired && ctx.auth?.via === 'none';

/** Answer with one file of an export: streamed through ctx.stream when the core has it, else read and sent. */
export async function sendExportFile(ctx: Ctx, id: string, name: string) {
  // Anonymous visitors only get exports without query-derived data (the same 404 as for a missing one).
  const f = exportFile(id, name, { publicOnly: anonymousPublic(ctx) });
  if (!f) throw httpError(404, 'No such export file');
  const headers = { 'content-disposition': `attachment; filename="blast-radius-${id}-${name}"`, 'content-length': String(f.size) };
  const stream = (ctx as Partial<Pick<Ctx, 'stream'>>).stream;
  if (typeof stream === 'function') {
    const res = stream(200, f.type, headers);
    if (ctx.method === 'HEAD') return void res.end();
    try {
      await pipeline(fs.createReadStream(f.file), res);
    } catch (e) {
      if (!res.destroyed) throw e; // the client went away mid-download: nothing to answer
    }
    return;
  }
  // No streaming helper in this core: read the file, so the response still goes through ctx.send's security headers.
  if (f.size > BUFFER_LIMIT)
    throw httpError(503, `This file is ${(f.size / 1048576).toFixed(0)} MiB, more than this server sends without streaming. Copy it from the server's <data dir>/exports/${id}/, or export with the CLI (ops export --out DIR).`);
  ctx.send(200, fs.readFileSync(f.file), f.type, headers);
}

const ID = `(?<exportId>${EXPORT_ID_SRC})`;
const FILE_SRC = '(?:contracts|features|files|deployments|valuations)\\.(?:jsonl|csv)\\.gz|manifest\\.json|SHA256SUMS|LICENSE|README\\.md';
const FILE = `(?<file>${FILE_SRC})`;
const json = (schema: Record<string, unknown>) => schema;

/* Documentation metadata (GET /api/features returns it with every route; the OpenAPI document uses it too). */
const ID_PARAM = { type: 'string', pattern: `^${EXPORT_ID_SRC}$`, description: 'Export id: <UTC timestamp>-<8 hex>', examples: ['20261125T120000Z-0123abcd'] };
const FILE_PARAM = { type: 'string', pattern: `^(?:${FILE_SRC})$`, description: 'A file of the export (allow-list), e.g. contracts.csv.gz or manifest.json' };
const EXPORT_FILE_DOC = { type: 'object', properties: { file: { type: 'string' }, bytes: { type: 'integer' }, sha256: { type: 'string' } } };
const EXPORT_SUMMARY_DOC = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    generatedAt: { type: 'string', format: 'date-time' },
    format: { enum: [...EXPORT_FORMATS] },
    sensitive: { type: 'array', items: { enum: ['valuations', 'manual-addresses', 'unknown'] }, description: 'Query-derived parts it holds (never served without a token)' },
    publishable: { type: 'boolean' },
    tables: { type: 'array', items: { allOf: [EXPORT_FILE_DOC], properties: { table: { type: 'string' }, rows: { type: 'integer' } } } },
    files: { type: 'array', items: EXPORT_FILE_DOC },
    totalBytes: { type: 'integer' },
  },
};
const JOB_ACCEPTED_DOC = { type: 'object', properties: { job: { type: 'object', description: 'The ops:export job (GET /api/jobs/<id> to follow it)' }, deduped: { type: 'boolean' } } };

registerRoutes([
  {
    method: 'GET',
    path: /^\/api\/ops\/openapi\.json$/,
    rateLimit: 30,
    describe: 'OpenAPI 3.1 description of every registered route (core and features)',
    summary: 'OpenAPI 3.1 document of this server',
    response: json({ type: 'object', description: 'OpenAPI 3.1 document' }),
    handler: (ctx) => ctx.send(200, buildOpenApi({ server: { authRequired: ctx.server.authRequired, adminRequired: ctx.server.adminRequired } })),
  },
  {
    method: 'GET',
    path: /^\/api\/ops\/exports$/,
    public: PUBLIC_EXPORTS,
    describe: 'CC0 dataset exports (newest first) and recent export jobs',
    summary: 'List CC0 dataset exports',
    response: json({ type: 'object', properties: { exports: { type: 'array', items: EXPORT_SUMMARY_DOC }, jobs: { type: 'array' }, formats: { type: 'array' }, tables: { type: 'array' } } }),
    handler: (ctx) => {
      const anonymous = anonymousPublic(ctx);
      ctx.send(200, {
        // Anonymous visitors of a public instance see only exports without query-derived data.
        exports: listExports(100, { publicOnly: anonymous }),
        // Job params and errors are operator business: not for anonymous visitors of a public listing.
        jobs: anonymous ? [] : listJobs({ type: 'ops:export', limit: 10 }),
        formats: EXPORT_FORMATS,
        tables: EXPORT_TABLES.map((t) => ({ name: t, description: TABLES[t].description, default: DEFAULT_TABLES.includes(t) })),
        defaultTables: DEFAULT_TABLES,
        optIn: OPT_IN,
        license: { spdx: 'CC0-1.0', name: 'CC0 1.0 Universal', url: CC0_URL },
        publicDownloads: PUBLIC_EXPORTS,
        // What this caller may do here (the page hides what it cannot use).
        viewer: { anonymous, canStart: !anonymous && ctx.auth?.admin === true },
      });
    },
  },
  {
    method: 'POST',
    path: /^\/api\/ops\/exports$/,
    rateLimit: 6,
    describe: 'Start a CC0 dataset export job: {"format": "jsonl" | "csv", "chains"?: [...], "tables"?: [...]}',
    summary: 'Start a CC0 dataset export',
    body: EXPORT_PARAMS_SCHEMA,
    response: json(JOB_ACCEPTED_DOC),
    handler: async (ctx) => {
      const b = await ctx.body();
      if (!isPlainObject(b)) throw httpError(400, 'Send {"format": "jsonl" | "csv", "chains"?: [chain ids], "tables"?: [table names]}');
      const { id, deduped } = submitJob('ops:export', b);
      ctx.send(deduped ? 200 : 202, { job: getJob(id), deduped });
    },
  },
  {
    method: 'GET',
    path: new RegExp(`^\\/api\\/ops\\/exports\\/${ID}$`),
    public: PUBLIC_EXPORTS,
    describe: 'One export: its files, row counts and sha256',
    summary: 'One export',
    params: json({ type: 'array', prefixItems: [ID_PARAM] }),
    response: json(EXPORT_SUMMARY_DOC),
    handler: (ctx) => {
      const m = readManifest(ctx.params[0]);
      if (!m || (anonymousPublic(ctx) && !isPublishable(m))) throw httpError(404, 'No such export');
      ctx.send(200, summarize(m));
    },
  },
  {
    method: 'DELETE',
    path: new RegExp(`^\\/api\\/ops\\/exports\\/${ID}$`),
    describe: 'Delete one export (its directory and every file in it)',
    summary: 'Delete an export',
    params: json({ type: 'array', prefixItems: [ID_PARAM] }),
    response: json({ type: 'object', properties: { deleted: { type: 'string' } } }),
    handler: (ctx) => {
      if (!removeExport(ctx.params[0])) throw httpError(404, 'No such export');
      log.info(`ops: export ${ctx.params[0]} deleted`);
      ctx.send(200, { deleted: ctx.params[0] });
    },
  },
  {
    method: 'GET',
    path: new RegExp(`^\\/api\\/ops\\/exports\\/${ID}\\/${FILE}$`),
    public: PUBLIC_EXPORTS,
    rateLimit: 60,
    describe: 'Download one file of an export (data files, manifest.json, SHA256SUMS, LICENSE, README.md); public mode never serves an export with query-derived data without a token',
    summary: 'Download an export file',
    params: json({ type: 'array', prefixItems: [ID_PARAM, FILE_PARAM] }),
    handler: (ctx) => sendExportFile(ctx, ctx.params[0], ctx.params[1]),
  },
  {
    // A POST: the checks spend RPC, Blockscout and DefiLlama calls (and, when asked, one Etherscan call), and the core
    // refuses cross-site POSTs, so another web page cannot make a browser run them (a GET it could, with an <img>).
    method: 'POST',
    path: /^\/api\/ops\/doctor$/,
    rateLimit: 6,
    describe:
      'Health checks: Node, env (counts only), SQLite, migrations, WAL, disk, jobs, background work, features, RPC per chain, Blockscout, DefiLlama, Sourcify, and the checks loaded features register ({"etherscan": true} also checks the key) (admin)',
    summary: 'Run the health checks (admin)',
    body: json({ type: 'object', additionalProperties: false, properties: { etherscan: { type: 'boolean', default: false, description: 'Also check the Etherscan key (spends one call)' } } }),
    response: json({ type: 'object', properties: { ok: { type: 'boolean' }, generatedAt: { type: 'string' }, counts: { type: 'object' }, checks: { type: 'array' } } }),
    handler: async (ctx) => {
      const b = await ctx.body();
      if (!isPlainObject(b) || Object.keys(b).some((k) => k !== 'etherscan') || (b.etherscan !== undefined && typeof b.etherscan !== 'boolean'))
        throw httpError(400, 'Send {} or {"etherscan": true} (true spends one Etherscan call on checking the key)');
      ctx.send(200, await runDoctor({ etherscan: b.etherscan === true }));
    },
  },
]);

/* ------------------------------------------------------------------ CLI */

const GROUP = 'Operations';
const fmtBytes = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : n >= 1 << 10 ? `${(n / (1 << 10)).toFixed(1)} KiB` : `${n} B`);
/** CLI output: on a terminal every control, zero-width and bidi character is blanked (newlines and tabs kept). */
const out = (s: string) => void process.stdout.write(process.stdout.isTTY ? termText(s) : s);

registerCommands([
  {
    name: 'ops export',
    group: GROUP,
    usage: 'ops export [--chain C ...] [--format jsonl|csv] [--table T ...] [--include-manual] [--out DIR]',
    summary: 'write a CC0 dataset export: gzip JSONL or CSV, manifest, SHA256SUMS, LICENSE, README',
    help:
      `  Tables: ${EXPORT_TABLES.join(', ')}.\n` +
      `  Default: ${DEFAULT_TABLES.join(', ')}. Public columns only: never source text, kv, jobs, commitments\n` +
      '  or feature tables. Without --out it goes to <data dir>/exports/<id>/, where the server lists it.\n' +
      '  Query-derived parts are opt-in, and an export that holds them is never served without a token:\n' +
      '    valuations          name the table (--table contracts,features,files,deployments,valuations): the blocks and the\n' +
      '                        addresses valued together can identify a private query\n' +
      '    --include-manual    addresses added by hand (POST /api/index, the same-code flow, discover addresses) that generic\n' +
      '                        discovery did not also find: they can show what was investigated',
    options: {
      chain: { type: 'string', multiple: true, describe: 'chain id or name to include (repeat or comma list; default: every chain)' },
      format: { type: 'string', describe: 'jsonl (default) or csv' },
      table: { type: 'string', multiple: true, describe: `table to include (repeat or comma list; default: ${DEFAULT_TABLES.join(', ')}; valuations only when named)` },
      'include-manual': { type: 'boolean', describe: 'also export addresses added by hand (they can reveal what was investigated)' },
      out: { type: 'string', describe: 'directory to write (must not exist, or be empty)' },
    },
    run: async ({ values }) => {
      const params = normalizeExportParams({
        format: values.format,
        ...(values.chain?.length ? { chains: (values.chain as string[]).flatMap((c) => c.split(',')) } : {}),
        ...(values.table?.length ? { tables: (values.table as string[]).flatMap((t) => t.split(',')) } : {}),
        ...(values['include-manual'] ? { includeManual: true } : {}),
      });
      const errs = exportParamErrors(params);
      if (errs.length) throw new Error(errs.join('; '));
      let last = 0;
      const r = await runExport(
        params,
        {
          log: (m) => log.info(m),
          progress: (done, total, note) => {
            if (Date.now() - last < 2000 && done !== total) return;
            last = Date.now();
            log.info(`  ${done}/${total ?? '?'} rows${note ? ` (${note})` : ''}`);
          },
        },
        // The operator's own terminal: errors may name local paths here.
        { out: values.out, keepPaths: true },
      );
      const m = r.manifest;
      const w = Math.max(...m.tables.map((t) => t.name.length), 14);
      const lines = [`export ${r.id} written to ${r.dir}`];
      for (const t of m.tables) lines.push(`  ${t.name.padEnd(w)}  ${String(t.rows).padStart(9)} rows  ${fmtBytes(t.bytes).padStart(10)}  sha256 ${t.sha256}`);
      for (const f of m.files) lines.push(`  ${f.name.padEnd(w)}  ${''.padStart(14)}  ${fmtBytes(f.bytes).padStart(10)}  sha256 ${f.sha256}`);
      lines.push(`  ${'manifest.json'.padEnd(w)}`, `  ${'SHA256SUMS'.padEnd(w)}`);
      const total = m.tables.reduce((a, t) => a + t.bytes, 0) + m.files.reduce((a, f) => a + f.bytes, 0);
      lines.push(`${m.tables.reduce((a, t) => a + t.rows, 0)} rows, ${fmtBytes(total)} in ${(r.ms / 1000).toFixed(1)} s (${m.snapshot.consistent ? 'one snapshot' : 'not one snapshot'}). Verify: cd ${r.dir} && sha256sum -c SHA256SUMS`);
      if (r.manualLeftOut) lines.push(`${r.manualLeftOut} address(es) added by hand were left out (--include-manual exports them).`);
      lines.push(
        m.sensitive.length
          ? `Holds query-derived data (${m.sensitive.join(', ')}): never served without a token, even with BLAST_OPS_PUBLIC_EXPORTS=1.`
          : 'No query-derived data: it may be published.',
      );
      out(`${lines.join('\n')}\n`);
    },
  },
  {
    name: 'ops openapi',
    group: GROUP,
    usage: 'ops openapi [--out FILE] [--check]',
    summary: 'print the OpenAPI 3.1 description of every registered route (core and loaded features)',
    options: {
      out: { type: 'string', describe: 'write it to FILE instead of stdout' },
      check: { type: 'boolean', describe: 'check its structure; exit 1 and list the problems if any' },
    },
    run: async ({ values }) => {
      const doc = buildOpenApi();
      if (values.check) {
        const problems = validateOpenApi(doc);
        const paths = Object.keys((doc.paths as object) ?? {}).length;
        if (problems.length) {
          for (const p of problems) log.error(p);
          process.exitCode = 1;
        } else log.info(`OpenAPI ${String(doc.openapi)}: ${paths} paths, structure ok`);
      }
      const text = `${JSON.stringify(doc, null, 2)}\n`;
      if (values.out) {
        fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
        fs.writeFileSync(path.resolve(values.out), text);
        log.info(`wrote ${path.resolve(values.out)}`);
      } else if (!values.check) out(text);
    },
  },
  {
    name: 'ops doctor',
    group: GROUP,
    usage: 'ops doctor [--etherscan] [--json]',
    summary: 'check Node, env (counts only), SQLite, migrations, WAL, disk, jobs, background work, features, RPC per chain, Etherscan, Blockscout, DefiLlama, Sourcify, and the checks loaded features register',
    help: '  Exits 1 when a check fails. Network checks make one small request each; --etherscan also spends one Etherscan call.',
    options: {
      etherscan: { type: 'boolean', describe: 'also check the Etherscan key (one call)' },
      json: { type: 'boolean', describe: 'print the report as JSON' },
    },
    run: async ({ values }) => {
      const r = await runDoctor({ etherscan: !!values.etherscan });
      out(values.json ? `${termJson(r, 2)}\n` : formatDoctor(r));
      if (!r.ok) process.exitCode = 1;
    },
  },
  {
    name: 'ops backup',
    group: GROUP,
    usage: 'ops backup <file>',
    summary: 'write a consistent copy of the database (VACUUM INTO a new file; never overwrites) and print its size and sha256',
    help: '  The copy holds everything (commitments, jobs, feature tables such as embargoed cases): it is created with mode 0600.',
    run: async ({ positionals }) => {
      if (positionals.length !== 1) throw new Error('usage: ops backup <file>');
      const r = await backupDb(positionals[0]);
      out(
        [
          `backup written: ${r.file}`,
          `size: ${r.bytes} bytes (${fmtBytes(r.bytes)})`,
          `sha256: ${r.sha256}`,
          `integrity: ${r.integrity}; ${r.contracts} contracts; ${(r.ms / 1000).toFixed(1)} s`,
          '',
        ].join('\n'),
      );
      if (r.integrity !== 'ok') process.exitCode = 1;
    },
  },
]);
