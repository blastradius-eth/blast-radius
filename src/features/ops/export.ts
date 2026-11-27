/**
 * CC0 dataset export: the public part of the index as gzip-compressed JSONL or CSV files, plus manifest.json,
 * SHA256SUMS, LICENSE (the CC0 1.0 legal code) and README.md (column docs), written to
 * <BLAST_DATA_DIR>/exports/<UTC timestamp>-<short id>/ (or any directory the CLI's --out names).
 *
 * What is exported (fixed tables, fixed column lists: nothing else can leak in):
 *   contracts    public columns only: no discovery tags or times, queue priority, fetch errors or balance hints
 *   features     every recorded code feature per address
 *   files        source file paths, content hashes and detected library versions (never the source text)
 *   deployments  factory -> child links
 *   valuations   ONLY when asked for by name: value held at a block. These rows are a by-product of the queries this
 *                instance answered (the block, and the set of addresses valued at it, can identify a private query),
 *                so they are never in the default set, and an export holding them is never public.
 * Addresses added by hand (POST /api/index, which the same-code flow uses, and `discover addresses`) are investigation
 * traces too: unless generic discovery (Blockscout listings, factory scans, replays) also found them, they are left
 * out, with every row about them, unless includeManual is set (and such an export is never public either).
 * Never exported: blobs (source text), kv, jobs, commitments (stored results), cursors, replays, schema_migrations,
 * and every feature table (cases are embargoed data).
 *
 * Streaming and memory: rows come from a read-only connection of the export's own (StatementSync.iterate, one row
 * at a time) inside one read transaction, so every file describes the same snapshot while the server keeps
 * indexing. Lines are batched into 64 KiB chunks and written through gzip with backpressure; the sha256 of each file
 * is computed on the compressed bytes as they are written. Files go to a hidden temp directory that is renamed into
 * place only when everything is written, so a listed export is always complete. Errors leave no local paths behind
 * (a job's error is shown to API users): the data directory reads as <data dir>.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { chainIds, getChain } from '../../chains.ts';
import { openDb } from '../../db/db.ts';
import { unfinished } from './background.ts';
import { CC0_LEGAL_CODE, CC0_LEGALCODE_URL, CC0_URL } from './cc0.ts';
import { dataDir, dbPath, repoRoot } from './platform.ts';

export const EXPORT_TABLES = ['contracts', 'features', 'files', 'deployments', 'valuations'] as const;
export type ExportTable = (typeof EXPORT_TABLES)[number];
/** What an export holds unless the tables are named: everything but valuations (query-derived: opt-in only). */
export const DEFAULT_TABLES: readonly ExportTable[] = Object.freeze(['contracts', 'features', 'files', 'deployments']);
export const EXPORT_FORMATS = ['jsonl', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
/**
 * Bumped when a column, a file or the manifest layout changes meaning. 2: valuations.block_ts dropped, valuations
 * opt-in, addresses added by hand withheld by default, manifest.sensitive, formula-safe CSV text cells. 3:
 * contracts.source_origin, source_match and source_check (where a verified source came from, now that it can come
 * from Sourcify), appended after the earlier columns.
 */
export const SCHEMA_VERSION = 3;
export const DATASET = 'blast-radius-index';
/** Why an export may not be public: the query-derived parts it holds (manifest.sensitive). */
export type SensitivePart = 'valuations' | 'manual-addresses';

/** Export ids: <UTC timestamp>-<8 hex>, e.g. 20261125T231500Z-1a2b3c4d. */
export const EXPORT_ID_SRC = '\\d{8}T\\d{6}Z-[0-9a-f]{8}';
export const EXPORT_ID = new RegExp(`^${EXPORT_ID_SRC}$`);
/** Files an export may contain, besides its data files. */
export const META_FILES = ['manifest.json', 'SHA256SUMS', 'LICENSE', 'README.md'] as const;
/** Every file name an export can serve: the allow-list of the download route. */
export const EXPORT_FILE = /^(?:(?:contracts|features|files|deployments|valuations)\.(?:jsonl|csv)\.gz|manifest\.json|SHA256SUMS|LICENSE|README\.md)$/;

type ColType = 'integer' | 'real' | 'text' | 'json';
export type ColumnDef = { name: string; type: ColType; description: string };
export type TableDef = { name: ExportTable; description: string; source: string; order: string; columns: ColumnDef[] };

const CHAIN_ID: ColumnDef = { name: 'chain_id', type: 'integer', description: 'EVM chain id: 1 Ethereum, 10 OP Mainnet, 137 Polygon PoS, 8453 Base, 42161 Arbitrum One.' };

/** The exported tables and columns. Column lists are fixed here: a new column in the index is never exported by accident. */
export const TABLES: Record<ExportTable, TableDef> = {
  contracts: {
    name: 'contracts',
    description: 'Every indexed address with its public fingerprint: compiler, source and bytecode hashes, proxy target and declared security contact.',
    source: 'contracts',
    order: 'chain_id, address',
    columns: [
      CHAIN_ID,
      { name: 'address', type: 'text', description: 'Contract address, lower-case hex.' },
      {
        name: 'status',
        type: 'text',
        description:
          'fetched (verified source stored), unverified (no verified source), clone (EIP-1167 clone linked to its implementation by bytecode), nocode (no code at the address), queued (known, not fetched yet), fetching (being fetched when the export was taken), error (the last fetch failed).',
      },
      { name: 'verified', type: 'integer', description: '1 when the block explorer has verified source for the address, 0 when not, empty before it is fetched.' },
      { name: 'name', type: 'text', description: 'Contract name from the verified source. Attacker-controlled text.' },
      { name: 'language', type: 'text', description: 'solidity or vyper.' },
      { name: 'compiler_version', type: 'text', description: 'Normalised compiler version, e.g. 0.3.0 or 0.8.19.' },
      { name: 'compiler_raw', type: 'text', description: 'Compiler version as the explorer reports it, e.g. vyper:0.3.0 or v0.8.19+commit.7dd6d404.' },
      { name: 'optimization', type: 'integer', description: '1 when the optimizer was enabled, 0 when not.' },
      { name: 'runs', type: 'integer', description: 'Optimizer runs.' },
      { name: 'evm_version', type: 'text', description: 'Target EVM version as reported (often "Default").' },
      { name: 'license', type: 'text', description: 'Source license as reported by the explorer. Attacker-controlled text.' },
      { name: 'sources_hash', type: 'text', description: 'sha256 fingerprint of the verified source files (each file path and content hash): equal values mean identical source.' },
      { name: 'file_count', type: 'integer', description: 'Number of verified source files.' },
      { name: 'code_hash', type: 'text', description: 'sha256 of the runtime bytecode: equal values mean byte-identical code.' },
      { name: 'code_size', type: 'integer', description: 'Runtime bytecode size in bytes.' },
      { name: 'proxy_kind', type: 'text', description: "How the address delegates to an implementation: eip1167, eip1967, beacon, zos, etherscan (explorer hint) or sourcify (Sourcify's proxy resolution). Empty when it does not." },
      { name: 'implementation', type: 'text', description: 'Implementation address the proxy or clone runs, lower-case hex.' },
      { name: 'is_factory', type: 'integer', description: '1 when the source can deploy other contracts.' },
      { name: 'security_contact', type: 'text', description: 'Security contact declared in the source (e.g. @custom:security-contact). Attacker-controlled text.' },
      {
        name: 'source_origin',
        type: 'text',
        description:
          'Where the verified source came from: etherscan, or sourcify (Etherscan had none, could not be asked, or the chain is not one Etherscan serves). Empty for rows stored before this was recorded, and for rows without source. Two copies of the same code can have different sources_hash across origins (Etherscan keeps a file\'s CRLF line endings where Sourcify serves LF).',
      },
      { name: 'source_match', type: 'text', description: "Sourcify's match level for a source taken from Sourcify: exact_match (the metadata hash matches too) or match (the bytecode matches; for Vyper before 0.4.1, which records no source hash, the best there is). Empty otherwise." },
      {
        name: 'source_check',
        type: 'text',
        description: 'What the stored source still waits for: sourcify-pending (Sourcify was not asked yet: the source is Etherscan\'s), etherscan-error (Etherscan failed for it, or could not be asked on this chain: the source is Sourcify\'s until Etherscan is asked again). Empty when settled.',
      },
    ],
  },
  features: {
    name: 'features',
    description: 'Notable code features recorded per address, e.g. vy:nonreentrant-shared-key, sol:delegatecall, factory.',
    source: 'features',
    order: 'chain_id, address, feature',
    columns: [
      CHAIN_ID,
      { name: 'address', type: 'text', description: 'Contract address, lower-case hex.' },
      { name: 'feature', type: 'text', description: 'Feature id (see the Blast Radius docs for the list).' },
    ],
  },
  files: {
    name: 'files',
    description: 'Verified source files per address: path, content hash and the library and version detected in it. The source text itself is not exported.',
    source: 'files',
    order: 'chain_id, address, path',
    columns: [
      CHAIN_ID,
      { name: 'address', type: 'text', description: 'Contract address, lower-case hex.' },
      { name: 'path', type: 'text', description: 'Source file path as verified. Attacker-controlled text.' },
      { name: 'hash', type: 'text', description: 'sha256 of the file content (the content itself is not part of the export).' },
      { name: 'lib', type: 'text', description: 'Library package the file belongs to, e.g. @openzeppelin/contracts. Empty for project files.' },
      { name: 'lib_file', type: 'text', description: 'Path of the file inside its library, e.g. utils/Multicall.sol.' },
      { name: 'lib_version', type: 'text', description: 'Library version detected for the file, when known.' },
    ],
  },
  deployments: {
    name: 'deployments',
    description: 'Factory deployments: which factory created each child contract, and in which block.',
    source: 'deployments',
    order: 'chain_id, child',
    columns: [
      CHAIN_ID,
      { name: 'child', type: 'text', description: 'Deployed contract, lower-case hex.' },
      { name: 'factory', type: 'text', description: 'Factory that deployed it, lower-case hex.' },
      { name: 'block', type: 'integer', description: 'Block of the deployment.' },
    ],
  },
  valuations: {
    name: 'valuations',
    description:
      'Value held by an address at a block (native coin and major tokens, plus total supply value for priced tokens), in USD at that block. Exported only when asked for: the rows are a by-product of the queries the instance answered.',
    source: 'valuations',
    order: 'chain_id, address, block',
    columns: [
      CHAIN_ID,
      { name: 'address', type: 'text', description: 'Contract address, lower-case hex.' },
      { name: 'block', type: 'integer', description: 'Block the balances were read at.' },
      { name: 'held_usd', type: 'real', description: 'USD value of the native coin and major tokens the address held at the block.' },
      { name: 'token_usd', type: 'real', description: 'Total supply value in USD when the address is itself a priced token, else 0.' },
      {
        name: 'assets',
        type: 'json',
        description: 'Largest assets held, as a JSON array of {symbol, amount, usd, token?, source?}. Symbols are attacker-controlled text. (JSONL: an array; CSV: the JSON text.)',
      },
    ],
  },
};

/** What an export never contains, as stated in the manifest and README. */
export const EXCLUDED = [
  'source text (the blobs table): only file paths and content hashes are exported',
  'operational columns of contracts: discovery tags and times, queue priority, fetch errors, balance hints',
  'kv (caches and settings), jobs, sessions, cursors, replays, schema_migrations, valuation adapter caches (valuation_extras)',
  'commitments (stored query results)',
  'every table a feature adds (for example disclosure cases, which are embargoed data)',
  'valuation times (computed_at, block_ts) when valuations are included; their block number still dates each one',
];

/** Query-derived parts, left out unless asked for by name (manifest.sensitive says which a given export holds). */
export const OPT_IN: Record<SensitivePart, string> = {
  valuations:
    'valuations: a by-product of the queries this instance answered. The block and the set of addresses valued at it can identify a private query (a "latest" block also dates it), so they are exported only when the valuations table is named.',
  'manual-addresses':
    'addresses added by hand (POST /api/index, which the same-code flow uses, and discover addresses) that generic discovery (Blockscout listings, factory scans, replays) did not also find, with every row about them: they can show what was investigated. Exported only with includeManual.',
};

export type ExportParams = { chains?: number[]; format: ExportFormat; tables?: ExportTable[]; includeManual?: boolean };
export type ExportHooks = {
  signal?: AbortSignal;
  progress?: (done: number, total?: number, note?: string) => void;
  log?: (m: string) => void;
};
export type FileEntry = { name: string; bytes: number; sha256: string };
export type TableEntry = FileEntry & { table: ExportTable; rows: number; columns: ColumnDef[] };
export type ChainCoverage = {
  chain_id: number;
  name: string | null;
  rows: Partial<Record<ExportTable, number>>;
  verified: number;
  by_language: Record<string, number>;
  /**
   * When the features table is exported: how many addresses carry at least one feature of each kind (the id's prefix
   * before ':', e.g. vy, sol, code; an id without one counts as itself, e.g. factory). code:* features come from the
   * bytecode analysis, which can lag behind the index (see `background`).
   */
  features_by_prefix?: Record<string, number>;
};
/** A schedule whose newest run said it left work: derived rows it writes cover only part of the index. */
export type BackgroundWork = { schedule: string; job: string; remaining: number; note: string | null; as_of: string | null };
export type Manifest = {
  dataset: string;
  schema_version: number;
  id: string;
  generated_at: string;
  generator: { name: string; version: string };
  license: { spdx: 'CC0-1.0'; name: string; url: string; legalcode: string; file: 'LICENSE' };
  format: ExportFormat;
  compression: 'gzip';
  csv?: { dialect: string; header: boolean; record_separator: string; null: string; empty_string: string; formula_prefix: string; formula_rule: string };
  snapshot: { consistent: boolean };
  filter: { chains: number[] | 'all'; tables: ExportTable[]; include_manual: boolean };
  /** The query-derived parts this export holds; empty when none (only then may BLAST_OPS_PUBLIC_EXPORTS serve it). */
  sensitive: SensitivePart[];
  chains: ChainCoverage[];
  /**
   * Background work that was not finished when the export was taken (schedules whose newest run reported `remaining`
   * work, docs/features/ops.md): rows it derives, such as code:* features, cover only part of the index. Empty when
   * none reported any (an export written before this field existed has none).
   */
  background?: BackgroundWork[];
  tables: (FileEntry & { table: ExportTable; rows: number; columns: ColumnDef[] })[];
  files: FileEntry[];
  excluded: string[];
  opt_in: Record<SensitivePart, string>;
};
export type ExportOutcome = { id: string; dir: string; manifest: Manifest; ms: number; manualLeftOut: number };

/* ------------------------------------------------------------------ paths and ids */

/** <BLAST_DATA_DIR>/exports: where jobs write and the server lists and serves exports from. */
export const exportsRoot = (): string => path.join(dataDir(), 'exports');

export function newExportId(at = new Date()): string {
  const ts = at.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
  return `${ts}-${crypto.randomBytes(4).toString('hex')}`;
}

let version: string | null = null;
/** The version in package.json (the manifest records which build wrote an export). */
export function packageVersion(): string {
  if (version) return version;
  try {
    const v = JSON.parse(fs.readFileSync(path.join(repoRoot(), 'package.json'), 'utf8')).version;
    version = typeof v === 'string' && /^[\w.+-]{1,40}$/.test(v) ? v : '0.0.0';
  } catch {
    version = '0.0.0';
  }
  return version;
}

const chainName = (id: number): string | null => (chainIds().includes(id) ? getChain(id).name : null);

/* ------------------------------------------------------------------ encoders */

/** A value as JSONL writes it: JSON columns parsed (kept as text if the stored JSON is broken). */
function jsonValue(c: ColumnDef, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (c.type === 'json') {
    try {
      return JSON.parse(String(v));
    } catch {
      return String(v);
    }
  }
  return v;
}

export function jsonlLine(cols: ColumnDef[], row: Record<string, unknown>): string {
  const o: Record<string, unknown> = {};
  for (const c of cols) o[c.name] = jsonValue(c, row[c.name]);
  return `${JSON.stringify(o)}\n`;
}

/**
 * Text a spreadsheet would run as a formula: it starts with =, +, -, @ (after optional whitespace), a TAB or a CR.
 * The same rule as the core's CSV (csvCell in src/query/engine.ts, docs/ARCHITECTURE.md section 9).
 */
export const FORMULA_START = /^(?:[\t\r]|\s*[=+\-@])/;
/** What a formula-like text cell is prefixed with (the manifest's csv.formula_prefix). */
export const FORMULA_PREFIX = "'";

/**
 * One RFC 4180 field. NULL is an empty field and an empty string is "" (so the two stay distinct). Text that a
 * spreadsheet would run as a formula gets a leading ' (FORMULA_START: names, paths and contacts are attacker-controlled
 * and CSV is what people double-click into a spreadsheet); numbers are never touched, and JSONL keeps exact values.
 * Fields with a quote, comma, CR or LF, or leading/trailing whitespace, are quoted, with quotes doubled.
 */
export function csvField(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : String(v);
  if (s === '') return '""';
  if (typeof v === 'string' && FORMULA_START.test(s)) s = `${FORMULA_PREFIX}${s}`;
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_EOL = '\r\n';
export const csvHeader = (cols: ColumnDef[]): string => `${cols.map((c) => c.name).join(',')}${CSV_EOL}`;
export const csvLine = (cols: ColumnDef[], row: Record<string, unknown>): string => `${cols.map((c) => csvField(row[c.name])).join(',')}${CSV_EOL}`;

/* ------------------------------------------------------------------ gzip sink */

/** A gzip file written with backpressure; sha256 and size are taken over the compressed bytes as they hit the disk. */
class GzipSink {
  private gz = zlib.createGzip({ level: 6 });
  private hash = crypto.createHash('sha256');
  private bytes = 0;
  private parts: string[] = [];
  private size = 0;
  private done: Promise<void>;

  constructor(file: string) {
    const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o644 });
    const tap = new Transform({
      transform: (chunk: Buffer, _enc, cb) => {
        this.hash.update(chunk);
        this.bytes += chunk.length;
        cb(null, chunk);
      },
    });
    this.done = pipeline(this.gz, tap, out);
    this.done.catch(() => undefined); // awaited in close(); this only keeps an early failure from being unhandled
  }

  async write(s: string): Promise<void> {
    this.parts.push(s);
    this.size += s.length;
    if (this.size >= 64 * 1024) await this.flush();
  }

  private async flush(): Promise<void> {
    if (!this.parts.length) return;
    const chunk = this.parts.join('');
    this.parts = [];
    this.size = 0;
    if (!this.gz.write(chunk)) {
      // Wait for the compressor to drain, or for the pipeline to fail (disk full, closed): never hang.
      await Promise.race([once(this.gz, 'drain'), this.done.then(() => Promise.reject(new Error('gzip stream closed early')))]);
    }
  }

  async close(): Promise<{ bytes: number; sha256: string }> {
    await this.flush();
    this.gz.end();
    await this.done;
    return { bytes: this.bytes, sha256: this.hash.digest('hex') };
  }

  destroy(): void {
    this.gz.destroy();
  }
}

/* ------------------------------------------------------------------ snapshot */

type Snapshot = { db: DatabaseSync; consistent: boolean; close: () => void };

/**
 * A read-only connection of our own with one read transaction: every table is read from the same snapshot, and the
 * shared connection (which other jobs write through) is never inside our transaction. In-memory databases (tests
 * only) fall back to the shared connection without a snapshot.
 */
function openSnapshot(): Snapshot {
  const file = dbPath();
  if (!file) return { db: openDb(), consistent: false, close: () => undefined };
  const ro = new DatabaseSync(file, { readOnly: true });
  try {
    ro.exec('PRAGMA busy_timeout = 5000');
    const mode = String((ro.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)?.journal_mode ?? '');
    // In WAL mode a read transaction never blocks writers. In rollback-journal mode it would, so read without one.
    const consistent = mode.toLowerCase() === 'wal';
    if (consistent) ro.exec('BEGIN');
    return {
      db: ro,
      consistent,
      close: () => {
        try {
          if (ro.isTransaction) ro.exec('COMMIT');
        } finally {
          ro.close();
        }
      },
    };
  } catch (e) {
    ro.close();
    throw e;
  }
}

/* ------------------------------------------------------------------ the export */

const fmtBytes = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : n >= 1 << 10 ? `${(n / (1 << 10)).toFixed(1)} KiB` : `${n} B`);

/** Throw the abort reason when the signal fired (checked between units of work). */
function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('cancelled');
}

const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

const sha256File = async (file: string): Promise<FileEntry> => {
  const h = crypto.createHash('sha256');
  let bytes = 0;
  for await (const c of fs.createReadStream(file)) {
    h.update(c as Buffer);
    bytes += (c as Buffer).length;
  }
  return { name: path.basename(file), bytes, sha256: h.digest('hex') };
};

/** Normalise and check export params (also used by the job's validate). Returns error messages. */
export function exportParamErrors(p: any): string[] {
  const errs: string[] = [];
  const allowed = ['chains', 'format', 'tables', 'includeManual'];
  for (const k of Object.keys(p ?? {})) if (!allowed.includes(k)) errs.push(`unknown param ${JSON.stringify(k.slice(0, 40))} (allowed: ${allowed.join(', ')})`);
  if (!EXPORT_FORMATS.includes(p?.format)) errs.push(`format must be ${EXPORT_FORMATS.join(' or ')}`);
  if (p?.chains !== undefined) {
    if (!Array.isArray(p.chains) || !p.chains.length) errs.push('chains must be a non-empty list of chain ids (leave it out for every chain)');
    else if (p.chains.length > 16 || p.chains.some((c: unknown) => !chainIds().includes(c as number))) errs.push('chains must be known chain ids');
  }
  if (p?.tables !== undefined) {
    if (!Array.isArray(p.tables) || !p.tables.length) errs.push(`tables must be a non-empty list of: ${EXPORT_TABLES.join(', ')}`);
    else for (const t of p.tables) if (!EXPORT_TABLES.includes(t)) errs.push(`unknown table ${JSON.stringify(String(t).slice(0, 40))} (known: ${EXPORT_TABLES.join(', ')})`);
  }
  if (p?.includeManual !== undefined && typeof p.includeManual !== 'boolean') errs.push('includeManual must be true or false');
  return errs;
}

/** The tables an export writes, in their fixed order: the named ones, else the default set (never valuations). */
export const tablesOf = (p: Pick<ExportParams, 'tables'>): ExportTable[] => EXPORT_TABLES.filter((t) => (p.tables ? p.tables.includes(t) : DEFAULT_TABLES.includes(t)));

/** What makes an export non-public (manifest.sensitive), from what it was asked to hold. */
export function sensitiveParts(tables: readonly ExportTable[], includeManual: boolean): SensitivePart[] {
  return [...(tables.includes('valuations') ? (['valuations'] as const) : []), ...(includeManual ? (['manual-addresses'] as const) : [])];
}

/**
 * SQL: the contracts row aliased `a` was added by hand only. Its discovery tags (discovered_via, space-separated)
 * include one that is not generic, and none of the generic ones: a Blockscout listing (blockscout:<language>), a
 * factory scan (factory-child) or a replay (replay-*). 'implementation' is neutral: alone it means "found as the
 * implementation of an indexed proxy", next to a hand-added tag it means the proxy was hand-added too. GLOB is
 * case-sensitive and the padding makes every test match whole tags.
 * Sourcify's listing (sourcify, `discover sourcify`) is generic discovery too.
 */
const handAddedOnly = (a: string) => {
  const tags = `(' ' || ${a}.discovered_via || ' ')`;
  return `(${tags} NOT GLOB '* blockscout:*' AND ${tags} NOT GLOB '* factory-child *' AND ${tags} NOT GLOB '* replay-*' AND ${tags} NOT GLOB '* sourcify *' AND trim(replace(${tags}, ' implementation ', ' ')) <> '')`;
};
/** SQL: no contracts row for `${t}.${col}` (on the same chain) was added by hand only. */
const notHandAdded = (t: string, col: string) => `NOT EXISTS (SELECT 1 FROM contracts h WHERE h.chain_id = ${t}.chain_id AND h.address = ${t}.${col} AND ${handAddedOnly('h')})`;

/** WHERE conditions that leave out rows about addresses added by hand (per table: which columns hold addresses). */
const WITHHOLD: Record<ExportTable, (t: string) => string[]> = {
  contracts: (t) => [`NOT ${handAddedOnly(t)}`],
  features: (t) => [notHandAdded(t, 'address')],
  files: (t) => [notHandAdded(t, 'address')],
  valuations: (t) => [notHandAdded(t, 'address')],
  deployments: (t) => [notHandAdded(t, 'child'), notHandAdded(t, 'factory')],
};

/**
 * An error without local paths: a job's error is stored and shown to API users (GET /api/jobs/<id>, the data page),
 * and docs/ARCHITECTURE.md section 7 promises they never carry local paths. The data directory reads as <data dir>;
 * any other quoted absolute path as '<path>'. The errno code is kept.
 */
export function pathFreeError(e: unknown): Error {
  if (!(e instanceof Error)) return new Error(`export failed: ${String(e).slice(0, 300)}`);
  let msg = e.message;
  for (const [p, label] of [
    [exportsRoot(), '<data dir>/exports'],
    [dataDir(), '<data dir>'],
  ] as const)
    msg = msg.split(p).join(label);
  msg = msg.replace(/(['"`])(?:\/|[A-Za-z]:[\\/]|\\\\)[^'"`]*\1/g, '$1<path>$1');
  const out = new Error(/^export failed/.test(msg) ? msg : `export failed: ${msg}`);
  const code = (e as NodeJS.ErrnoException).code;
  return code ? Object.assign(out, { code }) : out;
}

/**
 * Write one export. Without `out` it lands in <data dir>/exports/<id>/; with `out` (CLI --out) in that directory,
 * which must not exist yet or be empty. Throws (and leaves nothing behind) when cancelled or on any error; errors
 * carry no local paths unless `keepPaths` (the CLI, where the operator wants them).
 */
export async function runExport(params: ExportParams, hooks: ExportHooks = {}, opts: { out?: string; now?: Date; keepPaths?: boolean } = {}): Promise<ExportOutcome> {
  const errs = exportParamErrors(params);
  if (errs.length) throw Object.assign(new Error(errs.join('; ')), { status: 400 });
  try {
    return await writeExport(params, hooks, opts);
  } catch (e) {
    if (opts.keepPaths || hooks.signal?.aborted) throw e;
    throw pathFreeError(e);
  }
}

async function writeExport(params: ExportParams, hooks: ExportHooks, opts: { out?: string; now?: Date }): Promise<ExportOutcome> {
  const t0 = Date.now();
  const log = hooks.log ?? (() => undefined);
  const { signal } = hooks;
  const format = params.format;
  const tables = tablesOf(params);
  const includeManual = params.includeManual === true;
  const chains = params.chains ? [...new Set(params.chains)].sort((a, b) => a - b) : null;
  const id = newExportId(opts.now);

  let finalDir: string;
  let tmpDir: string;
  if (opts.out) {
    finalDir = path.resolve(opts.out);
    if (fs.existsSync(finalDir)) {
      const st = fs.lstatSync(finalDir);
      if (!st.isDirectory() || fs.readdirSync(finalDir).length) throw new Error(`${finalDir} already exists and is not an empty directory; pick a new --out`);
    }
    tmpDir = path.join(path.dirname(finalDir), `.${path.basename(finalDir)}.tmp-${id}`);
  } else {
    const root = exportsRoot();
    fs.mkdirSync(root, { recursive: true });
    cleanStaleTemp(root);
    finalDir = path.join(root, id);
    tmpDir = path.join(root, `.tmp-${id}`);
  }
  fs.mkdirSync(path.dirname(tmpDir), { recursive: true });
  fs.mkdirSync(tmpDir, { mode: 0o755 });

  let snap: Snapshot | null = null;
  let sink: GzipSink | null = null;
  try {
    snap = openSnapshot();
    const args = chains ?? [];
    /** WHERE clause for table alias t: the chain filter, and (unless includeManual) no rows about hand-added addresses. */
    const whereFor = (table: ExportTable) => {
      const conds = [...(chains ? [`t.chain_id IN (${chains.map(() => '?').join(', ')})`] : []), ...(includeManual ? [] : WITHHOLD[table]('t'))];
      return conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    };
    const totals = new Map<ExportTable, number>();
    for (const t of tables) totals.set(t, Number((snap.db.prepare(`SELECT COUNT(*) AS n FROM ${TABLES[t].source} t ${whereFor(t)}`).get(...args) as { n: number }).n));
    const total = [...totals.values()].reduce((a, b) => a + b, 0);
    // How many addresses were left out (for the operator's log only: the manifest says that, not how many).
    const manualLeftOut = includeManual
      ? 0
      : Number(
          (snap.db.prepare(`SELECT COUNT(*) AS n FROM contracts t WHERE ${chains ? `t.chain_id IN (${chains.map(() => '?').join(', ')}) AND ` : ''}${handAddedOnly('t')}`).get(...args) as { n: number }).n,
        );
    log(
      `export ${id}: ${format}, ${tables.join(', ')}${chains ? ` on chains ${chains.join(', ')}` : ' on every chain'}; ${total} rows${snap.consistent ? ' from one snapshot' : ''}${
        manualLeftOut ? `; ${manualLeftOut} address(es) added by hand left out (includeManual exports them)` : ''
      }`,
    );
    hooks.progress?.(0, total, 'starting');

    const coverage = new Map<number, ChainCoverage>();
    const cov = (chainId: number): ChainCoverage => {
      let c = coverage.get(chainId);
      if (!c) {
        c = { chain_id: chainId, name: chainName(chainId), rows: {}, verified: 0, by_language: {} };
        coverage.set(chainId, c);
      }
      return c;
    };
    for (const c of chains ?? []) cov(c);
    // Distinct addresses per feature kind, counted as the features table streams by (sorted by chain and address).
    let featAddr = '';
    let featKinds = new Set<string>();
    const kindOf = (f: unknown) => {
      const s = String(f ?? '');
      const i = s.indexOf(':');
      return i > 0 ? s.slice(0, i) : s;
    };

    const entries: TableEntry[] = [];
    let done = 0;
    for (const t of tables) {
      checkAbort(signal);
      const def = TABLES[t];
      const file = `${t}.${format}.gz`;
      const cols = def.columns;
      sink = new GzipSink(path.join(tmpDir, file));
      if (format === 'csv') await sink.write(csvHeader(cols));
      const st = snap.db.prepare(`SELECT ${cols.map((c) => `t.${c.name} AS ${c.name}`).join(', ')} FROM ${def.source} t ${whereFor(t)} ORDER BY ${def.order.split(', ').map((c) => `t.${c}`).join(', ')}`);
      let rows = 0;
      for (const r of st.iterate(...args) as Iterable<Record<string, unknown>>) {
        await sink.write(format === 'jsonl' ? jsonlLine(cols, r) : csvLine(cols, r));
        rows++;
        const c = cov(Number(r.chain_id));
        c.rows[t] = (c.rows[t] ?? 0) + 1;
        if (t === 'contracts') {
          if (r.verified === 1) c.verified++;
          if (typeof r.language === 'string' && r.language) c.by_language[r.language] = (c.by_language[r.language] ?? 0) + 1;
        } else if (t === 'features') {
          const at = `${r.chain_id}:${r.address}`;
          if (at !== featAddr) {
            featAddr = at;
            featKinds = new Set();
          }
          const k = kindOf(r.feature);
          if (k && !featKinds.has(k)) {
            featKinds.add(k);
            const by = (c.features_by_prefix ??= {});
            by[k] = (by[k] ?? 0) + 1;
          }
        }
        if (rows % 2000 === 0) {
          checkAbort(signal);
          hooks.progress?.(done + rows, total, `${t} ${rows}/${totals.get(t)}`);
          await yieldLoop();
        }
      }
      checkAbort(signal);
      const { bytes, sha256 } = await sink.close();
      sink = null;
      done += rows;
      entries.push({ table: t, name: file, rows, bytes, sha256, columns: cols });
      hooks.progress?.(done, total, `${t} done`);
      log(`${file}: ${rows} rows, ${fmtBytes(bytes)}`);
    }
    for (const c of coverage.values()) {
      for (const t of tables) c.rows[t] ??= 0;
      if (tables.includes('features')) c.features_by_prefix = Object.fromEntries(Object.entries(c.features_by_prefix ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    const background: BackgroundWork[] = unfinished().map((w) => ({
      schedule: w.schedule,
      job: w.job,
      remaining: w.remaining ?? 0,
      note: w.note,
      as_of: w.remainingAt ? new Date(w.remainingAt * 1000).toISOString() : null,
    }));
    for (const w of background) log(`note: ${w.schedule} had ${w.remaining} left to do${w.note ? ` (${w.note})` : ''}: rows it derives cover only part of the index`);

    const generatedAt = (opts.now ?? new Date()).toISOString();
    const manifestBase = {
      dataset: DATASET,
      schema_version: SCHEMA_VERSION,
      id,
      generated_at: generatedAt,
      generator: { name: 'blast-radius', version: packageVersion() },
      license: { spdx: 'CC0-1.0' as const, name: 'CC0 1.0 Universal', url: CC0_URL, legalcode: CC0_LEGALCODE_URL, file: 'LICENSE' as const },
      format,
      compression: 'gzip' as const,
      ...(format === 'csv'
        ? {
            csv: {
              dialect: 'RFC 4180',
              header: true,
              record_separator: 'CRLF',
              null: 'empty field',
              empty_string: '""',
              formula_prefix: FORMULA_PREFIX,
              formula_rule: "a text cell that begins with =, +, -, @ (after optional whitespace), a TAB or a CR starts with a single quote ('), as in every Blast Radius CSV; the JSONL export keeps exact values",
            },
          }
        : {}),
      snapshot: { consistent: snap.consistent },
      filter: { chains: chains ?? ('all' as const), tables, include_manual: includeManual },
      sensitive: sensitiveParts(tables, includeManual),
      chains: [...coverage.values()].sort((a, b) => a.chain_id - b.chain_id),
      background,
      tables: entries,
      excluded: EXCLUDED,
      opt_in: OPT_IN,
    };
    fs.writeFileSync(path.join(tmpDir, 'LICENSE'), CC0_LEGAL_CODE, { flag: 'wx', mode: 0o644 });
    fs.writeFileSync(path.join(tmpDir, 'README.md'), readme({ ...manifestBase, files: [] }), { flag: 'wx', mode: 0o644 });
    const files = [await sha256File(path.join(tmpDir, 'README.md')), await sha256File(path.join(tmpDir, 'LICENSE'))];
    const manifest: Manifest = { ...manifestBase, files };
    fs.writeFileSync(path.join(tmpDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
    const sums = [...entries, ...files, await sha256File(path.join(tmpDir, 'manifest.json'))].map((f) => `${f.sha256}  ${f.name}\n`).join('');
    fs.writeFileSync(path.join(tmpDir, 'SHA256SUMS'), sums, { flag: 'wx', mode: 0o644 });

    checkAbort(signal);
    if (opts.out && fs.existsSync(finalDir)) fs.rmdirSync(finalDir); // the empty directory the caller named
    fs.renameSync(tmpDir, finalDir);
    const ms = Date.now() - t0;
    log(`export ${id} written: ${entries.length} data files, ${done} rows, ${fmtBytes(entries.reduce((a, e) => a + e.bytes, 0))} in ${(ms / 1000).toFixed(1)} s`);
    return { id, dir: finalDir, manifest, ms, manualLeftOut };
  } catch (e) {
    sink?.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  } finally {
    snap?.close();
  }
}

/** Remove temp directories (.tmp-<id>) a crashed export left behind more than a day ago. */
function cleanStaleTemp(root: string) {
  const cutoff = Date.now() - 24 * 3600_000;
  let names: fs.Dirent[] = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of names) {
    if (!d.isDirectory() || !/^\.tmp-\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(d.name)) continue;
    const p = path.join(root, d.name);
    try {
      if (fs.lstatSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* raced with another cleaner */
    }
  }
}

/* ------------------------------------------------------------------ README */

/** The README's "Completeness" section: feature kinds per chain, and background work that was not finished. */
function completeness(m: Omit<Manifest, 'files'>): string[] {
  const kinds = m.chains.filter((c) => c.features_by_prefix && Object.keys(c.features_by_prefix).length);
  const bg = m.background ?? [];
  if (!kinds.length && !bg.length) return [];
  const lines = ['## Completeness', ''];
  if (kinds.length)
    lines.push(
      'Feature rows are written by analyzers as code is indexed: `vy:` and `sol:` from verified source, `code:` from the bytecode',
      'analysis (which covers unverified code too, and runs in the background). Addresses with at least one feature of each kind:',
      '',
      ...kinds.map((c) => `- ${c.name ?? `chain ${c.chain_id}`}: ${Object.entries(c.features_by_prefix!).map(([k, n]) => `${k} ${n}`).join(', ')}`),
      '',
      ...(kinds.some((c) => (c.features_by_prefix!.code ?? 0) > 0)
        ? []
        : ['This export holds no `code:` features: the bytecode analysis had not written any when it was taken.', '']),
    );
  if (bg.length)
    lines.push(
      '**Background work was not finished when this export was taken**, so the rows it derives cover only part of the index:',
      '',
      ...bg.map((w) => `- \`${w.schedule}\`: ${w.remaining} left to do${w.note ? ` (${w.note})` : ''}${w.as_of ? `, as of ${w.as_of}` : ''}.`),
      '',
      'A missing feature row then means "not analyzed yet" as often as "not present": export again once the doctor (`ops doctor`) reports no unfinished background work.',
      '',
    );
  return lines;
}

function readme(m: Omit<Manifest, 'files'> & { files: FileEntry[] }): string {
  const ext = m.format === 'jsonl' ? 'jsonl.gz' : 'csv.gz';
  const lines: string[] = [
    `# Blast Radius index export ${m.id}`,
    '',
    `Generated ${m.generated_at} by blast-radius ${m.generator.version} (dataset schema version ${m.schema_version}).`,
    '',
    'Blast Radius maps shared code across Ethereum and its L2s (compiler versions, libraries, code features, bytecode,',
    'proxies, factories) so that when a bug turns up in shared code, responders can list every affected deployment,',
    'ranked by value at risk, within minutes. This dataset is the public part of one instance\'s index.',
    '',
    '## License',
    '',
    'To the extent possible under law, the publishers have waived all copyright and related or neighboring rights to',
    `this dataset under **CC0 1.0 Universal** (${CC0_URL}). The full legal code is in \`LICENSE\`.`,
    'Underlying chain data is public; contract names, paths and contacts were published by their deployers.',
    '',
    '## Files',
    '',
    '| File | Rows | Contents |',
    '|---|---:|---|',
    ...m.tables.map((t) => `| \`${t.name}\` | ${t.rows} | ${TABLES[t.table].description} |`),
    '| `manifest.json` | | schema version, generation time, row counts, sha256 of every file, chain coverage (feature kinds per chain), unfinished background work |',
    '| `SHA256SUMS` | | checksums of every other file, for `sha256sum -c SHA256SUMS` |',
    '| `LICENSE` | | the CC0 1.0 Universal legal code |',
    '',
    `Chains: ${m.chains.length ? m.chains.map((c) => `${c.name ?? `chain ${c.chain_id}`} (${c.chain_id})`).join(', ') : 'none'}.`,
    `Snapshot: ${m.snapshot.consistent ? 'every file was read from one consistent database snapshot.' : 'files were read one after another (not one snapshot).'}`,
    '',
    ...completeness(m),
    '## Verify',
    '',
    '```sh',
    'sha256sum -c SHA256SUMS        # macOS: shasum -a 256 -c SHA256SUMS',
    `gzip -t *.${ext}`,
    '```',
    '',
    '## Format',
    '',
  ];
  if (m.format === 'jsonl')
    lines.push(
      'Each data file is gzip-compressed JSON Lines: one JSON object per line, keys as in the column lists below, `null`',
      'for missing values. JSON columns (`valuations.assets`) are nested arrays.',
      '',
      '```sh',
      `duckdb -c "SELECT language, count(*) FROM read_json_auto('contracts.jsonl.gz') GROUP BY 1"`,
      '```',
      '',
      '```python',
      "import pandas as pd",
      "contracts = pd.read_json('contracts.jsonl.gz', lines=True, dtype=False)",
      '```',
    );
  else
    lines.push(
      'Each data file is gzip-compressed CSV (RFC 4180): a header row, CRLF record separators, fields quoted when they',
      'contain a quote, comma, CR or LF (quotes doubled). An empty field is NULL; a quoted empty field (`""`) is an empty',
      'string. JSON columns (`valuations.assets`) hold JSON text.',
      '',
      '```python',
      "import pandas as pd",
      "contracts = pd.read_csv('contracts.csv.gz', dtype=str, keep_default_na=False, na_values=[''])",
      '```',
      '',
      'Spreadsheet safety: a text cell that would begin with `=`, `+`, `-` or `@` (after optional spaces), a TAB or a CR',
      "starts with a single quote (`'`), so a spreadsheet shows it as text instead of running it as a formula (names, paths",
      "and contacts are attacker-controlled). Numbers are never changed. Strip one leading `'` from such cells to get the",
      'exact value, or use the JSONL export, which keeps every value exactly as indexed.',
    );
  lines.push(
    '',
    '## Untrusted text',
    '',
    'Contract names, file paths, licenses, security contacts and token symbols come from verified source and chain data:',
    'anyone can deploy a contract with any of them. Treat them as untrusted input (escape them before display, never',
    'evaluate them).',
    '',
    '## Columns',
    '',
  );
  for (const t of m.tables) {
    lines.push(`### ${t.table} (\`${t.name}\`)`, '', TABLES[t.table].description, '', '| Column | Type | Meaning |', '|---|---|---|');
    for (const c of t.columns) lines.push(`| \`${c.name}\` | ${c.type} | ${c.description.replace(/\|/g, '\\|')} |`);
    lines.push('');
  }
  const held = new Set(m.sensitive);
  lines.push(
    '## Privacy',
    '',
    held.size
      ? `This export holds query-derived data (${[...held].join(', ')}): share it only as you would share the instance's query results. A server never serves it without a token, even with public exports on.`
      : 'This export holds no query-derived data: it may be published (a server with BLAST_OPS_PUBLIC_EXPORTS=1 serves it without a token).',
    '',
    'Parts that are exported only when asked for:',
    '',
    ...(Object.entries(m.opt_in) as [SensitivePart, string][]).map(([part, x]) => `- ${x} ${held.has(part) ? '**Included in this export.**' : 'Not in this export.'}`),
    '',
    '## Not in this dataset',
    '',
    ...m.excluded.map((x) => `- ${x}`),
    '',
  );
  return lines.join('\n');
}

/* ------------------------------------------------------------------ listing, files, removal */

export type ExportSummary = {
  id: string;
  generatedAt: string;
  format: ExportFormat;
  schemaVersion: number;
  version: string;
  consistent: boolean;
  chains: { chainId: number; name: string | null; rows: Partial<Record<ExportTable, number>> }[];
  filter: { chains: number[] | 'all'; tables: ExportTable[]; includeManual: boolean };
  /** Query-derived parts it holds (valuations, manual-addresses); 'unknown' for an export older than schema 2. */
  sensitive: (SensitivePart | 'unknown')[];
  /** May be served without a token when BLAST_OPS_PUBLIC_EXPORTS=1 (no query-derived data). */
  publishable: boolean;
  tables: { table: ExportTable; file: string; rows: number; bytes: number; sha256: string }[];
  files: { file: string; bytes: number; sha256: string }[];
  totalBytes: number;
};

const isRealDir = (p: string) => {
  try {
    const st = fs.lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
};

/** The manifest of a complete export, or null (no such export, still being written, or unreadable). */
export function readManifest(id: string, root = exportsRoot()): Manifest | null {
  if (!EXPORT_ID.test(id)) return null;
  const dir = path.join(root, id);
  if (!isRealDir(dir)) return null;
  const file = path.join(dir, 'manifest.json');
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!m || typeof m !== 'object' || m.dataset !== DATASET || m.id !== id || !Array.isArray(m.tables) || !Array.isArray(m.files)) return null;
    return m as Manifest;
  } catch {
    return null;
  }
}

const hex64 = (s: unknown) => (typeof s === 'string' && /^[0-9a-f]{64}$/.test(s) ? s : '');
const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);

/** The query-derived parts a manifest says it holds; 'unknown' when it predates schema 2 or does not say. */
export function sensitiveOf(m: Manifest): (SensitivePart | 'unknown')[] {
  const said = Array.isArray(m.sensitive) ? m.sensitive.filter((x): x is SensitivePart => x === 'valuations' || x === 'manual-addresses') : null;
  const parts = new Set<SensitivePart | 'unknown'>(said ?? []);
  if (!said || count(m.schema_version) < 2) parts.add('unknown');
  if (m.tables.some((t) => t?.table === 'valuations')) parts.add('valuations');
  return [...parts];
}

/** May anonymous visitors get it (BLAST_OPS_PUBLIC_EXPORTS=1)? Only an export that holds no query-derived data. */
export const isPublishable = (m: Manifest): boolean => sensitiveOf(m).length === 0;

export function summarize(m: Manifest): ExportSummary {
  const tables = m.tables
    .filter((t) => EXPORT_TABLES.includes(t.table) && typeof t.name === 'string' && EXPORT_FILE.test(t.name))
    .map((t) => ({ table: t.table, file: t.name, rows: count(t.rows), bytes: count(t.bytes), sha256: hex64(t.sha256) }));
  const files = m.files.filter((f) => typeof f.name === 'string' && EXPORT_FILE.test(f.name)).map((f) => ({ file: f.name, bytes: count(f.bytes), sha256: hex64(f.sha256) }));
  return {
    id: m.id,
    generatedAt: String(m.generated_at ?? ''),
    format: m.format === 'csv' ? 'csv' : 'jsonl',
    schemaVersion: count(m.schema_version),
    version: String(m.generator?.version ?? '').slice(0, 40),
    consistent: m.snapshot?.consistent === true,
    chains: (Array.isArray(m.chains) ? m.chains : []).map((c) => ({ chainId: count(c.chain_id), name: chainName(count(c.chain_id)), rows: c.rows ?? {} })),
    filter: {
      chains: Array.isArray(m.filter?.chains) ? m.filter.chains.map(count) : 'all',
      tables: (Array.isArray(m.filter?.tables) ? m.filter.tables : []).filter((t) => EXPORT_TABLES.includes(t)),
      includeManual: m.filter?.include_manual === true,
    },
    sensitive: sensitiveOf(m),
    publishable: isPublishable(m),
    tables,
    files,
    totalBytes: [...tables, ...files].reduce((a, f) => a + f.bytes, 0),
  };
}

/**
 * Complete exports, newest first (at most `limit`). Hidden temp directories and symlinks are ignored. publicOnly
 * (anonymous visitors of a public instance) keeps only exports with no query-derived data.
 */
export function listExports(limit = 100, opts: { root?: string; publicOnly?: boolean } = {}): ExportSummary[] {
  const root = opts.root ?? exportsRoot();
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && EXPORT_ID.test(d.name))
      .map((d) => d.name);
  } catch {
    return [];
  }
  const out: ExportSummary[] = [];
  for (const id of names.sort().reverse()) {
    if (out.length >= limit) break;
    const m = readManifest(id, root);
    if (m && (!opts.publicOnly || isPublishable(m))) out.push(summarize(m));
  }
  return out;
}

export const CONTENT_TYPES: Record<string, string> = {
  '.gz': 'application/gzip',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/**
 * A file of a complete export, for download: the name must be on the allow-list AND listed by that export's
 * manifest (or be one of its meta files), and both the directory and the file must be real (no symlinks).
 * publicOnly (anonymous visitors of a public instance): null for an export that holds query-derived data.
 */
export function exportFile(id: string, name: string, opts: { root?: string; publicOnly?: boolean } = {}): { file: string; size: number; type: string } | null {
  const root = opts.root ?? exportsRoot();
  if (!EXPORT_ID.test(id) || !EXPORT_FILE.test(name)) return null;
  const m = readManifest(id, root);
  if (!m || (opts.publicOnly && !isPublishable(m))) return null;
  const listed = name === 'manifest.json' || name === 'SHA256SUMS' || m.tables.some((t) => t.name === name) || m.files.some((f) => f.name === name);
  if (!listed) return null;
  const file = path.join(root, id, name);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return null;
    const type = CONTENT_TYPES[path.extname(name)] ?? 'text/plain; charset=utf-8';
    return { file, size: st.size, type };
  } catch {
    return null;
  }
}

/** Delete one export directory. Returns false when there is no such (complete or partial) export. */
export function removeExport(id: string, root = exportsRoot()): boolean {
  if (!EXPORT_ID.test(id)) return false;
  const dir = path.join(root, id);
  if (!isRealDir(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}
