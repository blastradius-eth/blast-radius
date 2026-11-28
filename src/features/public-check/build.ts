/**
 * `public-check build`: the index the public check serves, built from a safe copy of the database (docs/public-check.md).
 *
 *   1. Copy. A read-only connection to the database it is given takes one consistent copy with VACUUM INTO, into a
 *      fresh temporary directory. Never a raw file copy: the app may be running and writing (a WAL reader does not
 *      block it, nor it the reader). That read-only connection is the only one the build opens on the given database,
 *      so the build never writes to it.
 *   2. Migrate. The copy is opened with the app's openDb, which brings it to the current schema.
 *   3. Match. Each published signature (the presets of src/query/presets.ts) goes through runQuery on the four chains,
 *      without its block and without valuation, match-only (RunOptions.matchOnly: no result enricher, nothing stored):
 *      each match's chain, address and kind (src/query/engine.ts MatchKind).
 *   4. Index. Per chain, every address the index holds (what coverage() counts), with whether the signatures'
 *      conditions could be evaluated on the code it runs (server/lookup.ts STATUS), the counts, and what the
 *      database records about when it read the chain.
 *   5. Fresh enough. The newest contract read must be at most STALE_AFTER_DAYS older than the copy: a stalled ingest
 *      under a running daily refresh would otherwise republish old data as a new snapshot. --allow-stale builds it
 *      anyway (the page then warns that the data is old).
 *   6. Write the one data file (server/lookup.ts) into the output directory, and read it back: it must parse and
 *      hold exactly the matches runQuery returned.
 * The copy is deleted at the end, on errors and on SIGINT/SIGTERM too. No outbound call: the engine path it uses
 * never makes one, and fetch is refused for the whole build in case anything tried.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getChain } from '../../chains.ts';
import { conditions } from '../../core/registry.ts';
import { closeDb, isDbOpen, openDb, stmt } from '../../db/db.ts';
import { coverage, runQuery, type MatchKind, type Query } from '../../query/engine.ts';
import { PRESETS, type Preset } from '../../query/presets.ts';
import { DATA_FILE, FORMAT, KINDS, REASONS, SHELL_MAX_CODE_SIZE, STATUS, VERSION, entries, isCheckable, parseIndex, type IndexChain, type IndexFile, type Reason, type Signature } from './server/lookup.ts';
import { STALE_AFTER_DAYS, newestRead } from './server/page.ts';
import { publicWords } from './signatures.ts';

/** The chains the public check covers, in the order it shows them (Polygon PoS is indexed but not published). */
export const PUBLIC_CHAINS: readonly number[] = Object.freeze([1, 42161, 10, 8453]);
/** A chain with fewer contracts than this share of the best-covered chain's is marked thin. */
const THIN_SHARE = 0.1;
/** Far more rows than any signature matches: the build checks that none was cut. */
const NO_LIMIT = 100_000_000;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/** Query fields that are not code conditions: the public check drops them (or, for query-by-example, refuses). */
const NOT_CONDITIONS = ['chains', 'blocks', 'block', 'value', 'limit', 'minUsd', 'tokenSelf', 'label'] as const;

export type BuildOptions = {
  /** The database to read (the live one, by default the app's own: src/config.ts DB_PATH). Only ever read. */
  db: string;
  /** Directory to write the data file into (created when missing). */
  out: string;
  /** The code's commit (hex) and tag, recorded in the index; the deploy script passes them. */
  commit?: string | null;
  tag?: string | null;
  /** Where the temporary copy goes (default: the system's temporary directory). */
  tmpDir?: string;
  /** Build even when the newest contract read is more than STALE_AFTER_DAYS older than the copy (default: refuse). */
  allowStale?: boolean;
  /** Progress lines (default: stderr). */
  log?: (line: string) => void;
};

export type BuildSummary = {
  file: string;
  bytes: number;
  sha256: string;
  snapshotAt: number;
  builtAt: number;
  /** The newest contract read on any of the chains (contracts.fetched_at, unix seconds), or null when there is none. */
  newestRead: number | null;
  code: { commit: string | null; tag: string | null };
  chains: { id: number; name: string; indexed: number; verified: number; checkable: number; notCheckable: Record<Reason, number>; thin: boolean; reads: IndexChain['reads']; factoryScans: IndexChain['factoryScans'] }[];
  signatures: { id: string; deployments: Signature['deployments']; kinds: Record<string, number> }[];
  /** Matched addresses that would not be checkable but for the match itself (the engine reached code the status rules do not): normally 0. */
  statusFromMatch: number;
  ms: { copy: number; match: number; index: number; total: number };
};

/** The code conditions of a preset, on the public chains, without its block or any valuation. */
export function signatureQuery(p: Preset): Query {
  const q = { ...p.query } as Record<string, unknown>;
  if (q.sameCodeAs || q.sameCodeChain) throw new Error(`preset ${p.id} is a query by example, not a bug signature`);
  for (const k of NOT_CONDITIONS) delete q[k];
  if ((q.features as string[] | undefined)?.some((f) => f.startsWith('code:')))
    throw new Error(`preset ${p.id} uses code:* features: the public check can only say what is checkable through verified source (extend server/lookup.ts STATUS first)`);
  const active = conditions().filter((c) => {
    try {
      return !!c.active(q as Query);
    } catch {
      return true;
    }
  });
  if (active.length)
    throw new Error(`preset ${p.id} uses registered conditions (${active.map((c) => c.key).join(', ')}): the public check matches on core source conditions only, which read nothing but the index`);
  return { ...(q as Query), chains: [...PUBLIC_CHAINS], value: false, limit: NO_LIMIT };
}

/** Header bytes 18-19 of a SQLite file (1, 1: rollback journal; 2, 2: WAL); throws when it is not a SQLite file. */
function sqliteHeader(file: string): void {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0);
    if (!b.equals(Buffer.from('SQLite format 3\u0000', 'latin1'))) throw new Error(`${file} is not a SQLite database`);
  } finally {
    fs.closeSync(fd);
  }
}

/** One consistent copy of `source` into `dir`, through a read-only connection (see the module comment). */
export function safeCopy(source: string, dir: string): { file: string; takenAt: number; ms: number } {
  const t0 = Date.now();
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error(`no database at ${source}`);
  sqliteHeader(source);
  const file = path.join(dir, 'copy.sqlite');
  const src = new DatabaseSync(source, { readOnly: true });
  try {
    // readOnly is the guarantee (SQLite's query_only would refuse VACUUM INTO, which writes only the new file)
    src.exec('PRAGMA busy_timeout = 30000');
    if (!src.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'contracts'").get()) throw new Error(`${source} is not a Blast Radius index (no contracts table)`);
    const takenAt = Math.floor(Date.now() / 1000);
    src.prepare('VACUUM INTO ?').run(file);
    return { file, takenAt, ms: Date.now() - t0 };
  } finally {
    src.close();
  }
}

type Row = { address: string; status: string; was_read: number; own: number; delegates: number; impl_ok: number; twin: number };

/**
 * The status of one indexed address (server/lookup.ts STATUS): mirrors how the engine reaches code (see the module
 * comment of lookup.ts). `delegates`: it runs another contract's code (a proxy or clone the index resolved, a proxy
 * shell, or an unverified copy of a proxy's code: see chainRows), so only that code's verified source can check it.
 */
export function statusOf(r: Row): number {
  if (r.delegates) {
    // a proxy or clone: the engine reaches it through its implementation (proxy and clone matches)
    if (r.impl_ok) return STATUS.implementation;
  } else {
    if (r.own) return STATUS.source;
    // unverified with the code of a verified contract: the engine's same-code expansion
    if (r.twin) return STATUS['same-code'];
  }
  if (r.status === 'nocode') return STATUS['no-code'];
  if (r.status === 'error') return STATUS['read-failed'];
  if (!r.was_read) return STATUS['not-read'];
  return r.delegates ? STATUS['implementation-unverified'] : STATUS.unverified;
}

const MATCH_STATUS: Record<MatchKind, number> = {
  direct: STATUS.source,
  'same-source': STATUS.source,
  'same-code': STATUS['same-code'],
  proxy: STATUS.implementation,
  clone: STATUS.implementation,
};

/**
 * The proxy shells of a chain: verified rows whose verified source is only a proxy, so the engine, which matches a
 * verified row on its own source (engine.ts:474), never evaluates the code they run (a Safe's singleton, a Diamond's
 * facets, a beacon's implementation). A shell has no implementation in the index (`implementation IS NULL`: the
 * engine expands to implementations through that column only, engine.ts:770-785), runtime code under
 * SHELL_MAX_CODE_SIZE bytes (2 KB: server/lookup.ts says why), and a source that delegates: Solidity with
 * `delegatecall` (sol:delegatecall, src/analyze/features.ts), or Vyper with `raw_call` whose runtime code has a live
 * DELEGATECALL (code:delegatecall, from the bytecode analysis). Not a shell: a row whose runtime code the bytecode
 * analysis read (it has code:* features) without finding a live DELEGATECALL in it, which runs its own code (a
 * ProxyAdmin, say, whose verified files include the proxy it administers).
 */
const SHELLS = `SELECT c.address FROM contracts c WHERE c.chain_id = ? AND c.verified = 1 AND c.implementation IS NULL AND c.code_size < ?
  AND (EXISTS (SELECT 1 FROM features f WHERE f.chain_id = c.chain_id AND f.address = c.address AND f.feature = 'sol:delegatecall')
    OR (EXISTS (SELECT 1 FROM features f WHERE f.chain_id = c.chain_id AND f.address = c.address AND f.feature = 'vy:raw-call')
      AND EXISTS (SELECT 1 FROM features f WHERE f.chain_id = c.chain_id AND f.address = c.address AND f.feature = 'code:delegatecall')))
  AND NOT (EXISTS (SELECT 1 FROM features f WHERE f.chain_id = c.chain_id AND f.address = c.address AND f.feature >= 'code:' AND f.feature < 'code;')
    AND NOT EXISTS (SELECT 1 FROM features f WHERE f.chain_id = c.chain_id AND f.address = c.address AND f.feature = 'code:delegatecall'))`;

/** The addresses of a chain's proxy shells (see SHELLS). */
export function proxyShells(chainId: number): Set<string> {
  return new Set((stmt(SHELLS).all(chainId, SHELL_MAX_CODE_SIZE) as { address: string }[]).map((r) => r.address));
}

/**
 * Every indexed address of one chain, with what decides its status, the way the engine reaches code (matchChain in
 * src/query/engine.ts): a verified row is matched on its own source; a row whose `implementation` is a verified row
 * comes in as its proxy or clone; an unverified row with the code_hash of a verified row comes in as same code. A
 * verified row counts as the code it runs only when it does not delegate: one with an implementation, or a proxy
 * shell (proxyShells), is a proxy, checkable through its implementation alone. So is an unverified row that runs the
 * code of such a verified proxy (and of no other verified row): the engine would check it on the proxy's source.
 */
function chainRows(chainId: number): Row[] {
  const shells = proxyShells(chainId);
  const rows = stmt('SELECT address, status, fetched_at, verified, implementation, code_hash FROM contracts WHERE chain_id = ?').all(chainId) as {
    address: string;
    status: string;
    fetched_at: number | null;
    verified: number | null;
    implementation: string | null;
    code_hash: string | null;
  }[];
  // verified code the engine evaluates as the code a contract runs: verified rows that delegate to nothing
  const verified = new Set<string>();
  const verifiedCode = new Set<string>();
  // runtime code that only delegates: that of verified proxies (an implementation, or a shell)
  const proxyCode = new Set<string>();
  for (const r of rows) {
    if (r.verified !== 1) continue;
    if (r.implementation === null && !shells.has(r.address)) {
      verified.add(r.address);
      if (r.code_hash) verifiedCode.add(r.code_hash);
    } else if (r.code_hash) proxyCode.add(r.code_hash);
  }
  return rows.map((r) => {
    const unverified = r.verified === null || r.verified === 0;
    // the engine's same-code expansion: `(verified IS NULL OR verified = 0) AND code_hash IN (<matched code>)`
    const twin = unverified && r.code_hash !== null && verifiedCode.has(r.code_hash);
    const proxyTwin = unverified && !twin && r.code_hash !== null && proxyCode.has(r.code_hash);
    return {
      address: r.address,
      status: r.status,
      was_read: r.fetched_at !== null ? 1 : 0,
      own: r.verified === 1 ? 1 : 0,
      delegates: r.implementation !== null || shells.has(r.address) || proxyTwin ? 1 : 0,
      impl_ok: r.implementation !== null && verified.has(r.implementation) ? 1 : 0,
      twin: twin ? 1 : 0,
    };
  });
}

function chainNames(id: number): string[] {
  const c = getChain(id);
  return [...new Set([String(id), c.key, c.short, c.name, ...c.aliases].map((s) => s.toLowerCase()))];
}

/** Build the index (see the module comment). Resolves with what it wrote; throws, leaving no output and no copy, on any problem. */
export async function buildIndex(opts: BuildOptions): Promise<BuildSummary> {
  const say = opts.log ?? ((m: string) => process.stderr.write(`${m}\n`));
  const t0 = Date.now();
  const commit = opts.commit ?? null;
  const tag = opts.tag ?? null;
  if (commit !== null && !COMMIT.test(commit)) throw new Error('--commit must be a full commit hash (40 or 64 lower-case hex digits)');
  if (tag !== null && !TAG.test(tag)) throw new Error('--tag must be a tag name (letters, digits, . _ / -)');
  if (tag !== null && commit === null) throw new Error('a --tag needs its --commit');
  if (isDbOpen()) throw new Error('a database is already open in this process: the build opens only its own copy (run it as `public-check build`)');
  const source = path.resolve(opts.db);
  const outDir = path.resolve(opts.out);
  const outFile = path.join(outDir, DATA_FILE);
  if (outFile === source || outFile.startsWith(`${source}-`)) throw new Error('the output must not be the database');

  const tmp = fs.mkdtempSync(path.join(opts.tmpDir ?? os.tmpdir(), 'blast-public-check-'));
  let partial: string | null = null;
  const cleanup = () => {
    try {
      closeDb();
    } catch {
      /* not open */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    if (partial) fs.rmSync(partial, { force: true });
  };
  const onSignal = (sig: NodeJS.Signals) => {
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const realFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (() => {
    attempts++;
    return Promise.reject(new Error('public-check build: outbound requests are refused'));
  }) as typeof fetch;
  try {
    // 1. the copy
    const copy = safeCopy(source, tmp);
    say(`copied ${source} with VACUUM INTO in ${copy.ms} ms (${(fs.statSync(copy.file).size / 1e6).toFixed(1)} MB)`);

    // 2. the current schema, on the copy only
    let t = Date.now();
    openDb(copy.file);

    // 3. the signatures' matches
    const cov = coverage([...PUBLIC_CHAINS]);
    const signatures: Signature[] = [];
    const kindsBySig: Record<string, number>[] = [];
    /** chain → address → [signature position, kind position][] */
    const matches = new Map<number, Map<string, [number, number][]>>(PUBLIC_CHAINS.map((c) => [c, new Map()]));
    for (const p of PRESETS) {
      const words = publicWords(p);
      const r = await runQuery(signatureQuery(p), { matchOnly: true });
      if (r.partial) throw new Error(`signature ${p.id}: the list would be partial (${r.warnings.join(' ')})`);
      if (r.counts.deployments !== r.results.length) throw new Error(`signature ${p.id}: ${r.results.length} of ${r.counts.deployments} rows returned`);
      const si = signatures.length;
      const kinds: Record<string, number> = {};
      for (const row of r.results) {
        const k = KINDS.indexOf(row.match);
        if (k < 0) throw new Error(`signature ${p.id}: unknown match kind ${row.match}`);
        const perChain = matches.get(row.chainId);
        if (!perChain) throw new Error(`signature ${p.id}: a match on chain ${row.chainId}, which the public check does not cover`);
        const list = perChain.get(row.address) ?? [];
        if (list.some(([s]) => s === si)) throw new Error(`signature ${p.id}: ${row.chainId} has a row twice`);
        list.push([si, k]);
        perChain.set(row.address, list);
        kinds[row.match] = (kinds[row.match] ?? 0) + 1;
      }
      const byChain = Object.fromEntries(PUBLIC_CHAINS.map((c) => [String(c), r.byChain[String(c)]?.deployments ?? 0]));
      signatures.push({ ...words, deployments: { total: r.counts.deployments, byChain } });
      kindsBySig.push(kinds);
      say(`signature ${p.id}: ${r.counts.deployments} deployments (${PUBLIC_CHAINS.map((c) => `${getChain(c).name} ${byChain[String(c)]}`).join(', ')})`);
    }
    const tMatch = Date.now() - t;

    // 4. the index, per chain
    t = Date.now();
    let statusFromMatch = 0;
    const best = Math.max(...PUBLIC_CHAINS.map((c) => cov.byChain[String(c)].indexed));
    const chains: IndexChain[] = PUBLIC_CHAINS.map((chainId) => {
      const rows = chainRows(chainId);
      const want = cov.byChain[String(chainId)];
      if (rows.length !== want.indexed) throw new Error(`chain ${chainId}: ${rows.length} addresses, but coverage counts ${want.indexed}`);
      const items = rows.map((r) => {
        if (!/^0x[0-9a-f]{40}$/.test(r.address)) throw new Error(`chain ${chainId}: an address that is not lower-case hex`);
        return { bytes: Buffer.from(r.address.slice(2), 'hex'), address: r.address, status: statusOf(r) };
      });
      items.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
      const positionOf = new Map(items.map((x, i) => [x.address, i]));
      const found = matches.get(chainId)!;
      const list: [number, number, number][] = [];
      for (const [address, ms] of found) {
        const at = positionOf.get(address);
        if (at === undefined) throw new Error(`chain ${chainId}: a match the index does not hold`);
        // a match says how it was checked: its first match's kind (a verified proxy that matches on its own source
        // was checked on that source, whatever its implementation is)
        if (!isCheckable(items[at].status)) statusFromMatch++;
        items[at].status = MATCH_STATUS[KINDS[ms[0][1]] as MatchKind];
        for (const [s, k] of ms) list.push([at, s, k]);
      }
      list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const notCheckable = Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<Reason, number>;
      let checkable = 0;
      for (const x of items) {
        if (isCheckable(x.status)) checkable++;
        else notCheckable[REASONS[REASONS.findIndex((r) => STATUS[r] === x.status)]]++;
      }
      const reads = stmt('SELECT MIN(fetched_at) first, MAX(fetched_at) last FROM contracts WHERE chain_id = ? AND fetched_at IS NOT NULL').get(chainId) as { first: number | null; last: number | null };
      const scans = stmt('SELECT COUNT(*) n, MIN(to_block) lo, MAX(to_block) hi FROM factory_scans WHERE chain_id = ? AND to_block IS NOT NULL AND children IS NOT NULL').get(chainId) as {
        n: number;
        lo: number | null;
        hi: number | null;
      };
      return {
        id: chainId,
        name: getChain(chainId).name,
        names: chainNames(chainId),
        indexed: items.length,
        verified: want.verified,
        checkable,
        notCheckable,
        thin: items.length < best * THIN_SHARE,
        reads: reads.first === null || reads.last === null ? null : { first: Number(reads.first), last: Number(reads.last) },
        factoryScans: scans.n > 0 && scans.lo !== null && scans.hi !== null ? { factories: Number(scans.n), min: Number(scans.lo), max: Number(scans.hi) } : null,
        addresses: Buffer.concat(items.map((x) => x.bytes)).toString('base64'),
        statuses: Buffer.from(items.map((x) => x.status)).toString('base64'),
        matches: list,
      };
    });
    closeDb();
    const tIndex = Date.now() - t;

    // 5. fresh enough to publish: the copy is new on every run, so its time alone would hide a stalled ingest
    const newest = newestRead(chains);
    const lagDays = (copy.takenAt - newest) / 86_400;
    if (lagDays > STALE_AFTER_DAYS) {
      const what = newest
        ? `its newest contract read (${new Date(newest * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC) is ${lagDays.toFixed(1)} days older than the copy`
        : 'it records no contract read on any chain';
      if (!opts.allowStale)
        throw new Error(
          `refusing to build a stale index: ${what}, more than the ${STALE_AFTER_DAYS} days the public check promises at most. Is ingestion running? (--allow-stale builds it anyway, and the page then warns that the data is old)`,
        );
      say(`warning: ${what}; building it anyway (--allow-stale): the page will warn that the data is old`);
    }

    // 6. one file, read back and compared with what runQuery returned
    const builtAt = Math.floor(Date.now() / 1000);
    const file: IndexFile = { format: FORMAT, version: VERSION, snapshotAt: copy.takenAt, builtAt: Math.max(builtAt, copy.takenAt), code: { commit, tag }, kinds: [...KINDS], chains, signatures };
    const text = JSON.stringify(file);
    const index = parseIndex(text);
    const got = new Set<string>();
    for (const e of entries(index)) for (const m of e.matches) got.add(`${e.chainId}:${e.address}:${m.signature}:${m.kind}`);
    const want = new Set<string>();
    for (const [chainId, perChain] of matches) for (const [address, ms] of perChain) for (const [s, k] of ms) want.add(`${chainId}:${address}:${signatures[s].id}:${KINDS[k]}`);
    if (got.size !== want.size || [...want].some((x) => !got.has(x))) throw new Error('the index does not read back with the matches it was built from');

    if (attempts) throw new Error(`refusing to finish: ${attempts} outbound request(s) were attempted during the build`);
    fs.mkdirSync(outDir, { recursive: true });
    partial = `${outFile}.part-${process.pid}`;
    fs.writeFileSync(partial, text);
    fs.renameSync(partial, outFile);
    partial = null;
    const summary: BuildSummary = {
      file: outFile,
      bytes: Buffer.byteLength(text),
      sha256: crypto.createHash('sha256').update(text).digest('hex'),
      snapshotAt: file.snapshotAt,
      builtAt: file.builtAt,
      newestRead: newest || null,
      code: file.code,
      chains: chains.map(({ addresses: _a, statuses: _s, matches: _m, names: _n, ...c }) => c),
      signatures: signatures.map((s, i) => ({ id: s.id, deployments: s.deployments, kinds: kindsBySig[i] })),
      statusFromMatch,
      ms: { copy: copy.ms, match: tMatch, index: tIndex, total: Date.now() - t0 },
    };
    say(`wrote ${outFile}: ${(summary.bytes / 1e6).toFixed(2)} MB, sha256 ${summary.sha256}, in ${(summary.ms.total / 1000).toFixed(1)} s`);
    return summary;
  } finally {
    globalThis.fetch = realFetch;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanup();
  }
}
