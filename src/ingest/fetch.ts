import { errText, redact } from '../config.ts';
import { chainLabel, getChain } from '../chains.ts';
import { enqueue, now, openDb, putBlob, sha256, stmt, tx } from '../db/db.ts';
import { codeAnalyzers, sourceAnalyzers, type Analysis } from '../core/registry.ts';
import { etherscan, type EtherscanSource } from '../sources/etherscan.ts';
import { rpc } from '../sources/rpc.ts';
import { splitSource, compilerVersion, sourceFingerprint } from '../analyze/source.ts';
import { analyze } from '../analyze/features.ts';
import { EIP1967_BEACON_SLOT, EIP1967_IMPL_SLOT, ZOS_IMPL_SLOT, codeHash, hasDelegatecall, minimalProxyTarget, slotAddress } from '../analyze/bytecode.ts';
import { chunk, mapLimit, type RunOpts } from '../util/async.ts';
import { log } from '../util/log.ts';
import { cachedSourcifyContract, sourcifyBlocked } from '../sources/sourcify.ts';
import {
  clearPendingCheck,
  pendingSourcifyChains,
  pendingSourcifyChecks,
  pendingSourcifyCount,
  recordSourceOrigin,
  sourcifyFallbackEnabled,
  sourcifySource,
  type SourceCheck,
} from './sourcify.ts';

/** `error`: the code read failed (the RPC answered this address with an error), so `code` '0x' says nothing. */
type CodeInfo = { code: string; hash: string | null; size: number; proxyKind: string | null; implementation: string | null; error?: string };

/** Fetch runtime code for many addresses on one chain and resolve proxies (EIP-1167 clones, EIP-1967, beacons, legacy ZOS). */
export async function fetchCode(chainId: number, addresses: string[], block: number | 'latest' = 'latest'): Promise<Map<string, CodeInfo>> {
  const tag = block === 'latest' ? 'latest' : `0x${block.toString(16)}`;
  const res = await rpc(chainId).batch(addresses.map((a) => ({ method: 'eth_getCode', params: [a, tag] })));
  const out = new Map<string, CodeInfo>();
  const needSlots: string[] = [];
  addresses.forEach((a, i) => {
    const ok = typeof res[i]?.result === 'string';
    const code: string = ok ? res[i].result : '0x';
    const target = minimalProxyTarget(code);
    const error = ok ? null : redact(String(res[i]?.error?.message ?? 'no answer')).slice(0, 120);
    out.set(a, { code, hash: codeHash(code), size: Math.max(0, (code.length - 2) / 2), proxyKind: target ? 'eip1167' : null, implementation: target, ...(error ? { error } : {}) });
    if (!target && hasDelegatecall(code)) needSlots.push(a);
  });
  if (needSlots.length) {
    const slots = [EIP1967_IMPL_SLOT, EIP1967_BEACON_SLOT, ZOS_IMPL_SLOT];
    const reqs = needSlots.flatMap((a) => slots.map((s) => ({ method: 'eth_getStorageAt', params: [a, s, tag] })));
    const r = await rpc(chainId).batch(reqs);
    const beacons: { addr: string; beacon: string }[] = [];
    needSlots.forEach((a, i) => {
      const impl = slotAddress(r[i * 3]?.result);
      const beacon = slotAddress(r[i * 3 + 1]?.result);
      const zos = slotAddress(r[i * 3 + 2]?.result);
      const info = out.get(a)!;
      if (impl) Object.assign(info, { proxyKind: 'eip1967', implementation: impl });
      else if (beacon) beacons.push({ addr: a, beacon });
      else if (zos) Object.assign(info, { proxyKind: 'zos', implementation: zos });
    });
    if (beacons.length) {
      // beacon.implementation() selector 0x5c60da1b
      const br = await rpc(chainId).batch(beacons.map((b) => ({ method: 'eth_call', params: [{ to: b.beacon, data: '0x5c60da1b' }, tag] })));
      beacons.forEach((b, i) => {
        const impl = slotAddress(br[i]?.result);
        Object.assign(out.get(b.addr)!, { proxyKind: 'beacon', implementation: impl ?? b.beacon });
      });
    }
  }
  return out;
}

/**
 * `clone: true` means the bytecode is a minimal proxy, so the implementation says everything and Etherscan was skipped.
 * `check`: what the stored source still waits for (contracts.source_check, src/ingest/sourcify.ts).
 */
type Fetched = {
  address: string;
  src: EtherscanSource | null;
  error: string | null;
  clone?: boolean;
  origin?: { source: 'sourcify'; match: 'exact_match' | 'match' };
  check?: SourceCheck | null;
};

/** Verified source as stored, for source analyzers. */
type StoredSource = { files: { path: string; content: string }[]; language: string; analysis: Analysis };

const analyzerFailures = new Map<string, number>();

/**
 * Run one registered analyzer inside a savepoint: if it throws, its own writes are rolled back and the error is
 * logged (the first few times per analyzer, then every 100th), while the contract row itself is still stored.
 */
function runAnalyzer(label: string, fn: () => unknown) {
  const d = openDb();
  d.exec('SAVEPOINT analyzer');
  try {
    const out = fn();
    if (out && typeof (out as Promise<unknown>).then === 'function') {
      // Analyzers are synchronous; a promise would outlive the transaction. Report it instead of crashing on rejection.
      (out as Promise<unknown>).catch((e) => log.warn(`${label}: async work after the store transaction failed: ${redact(e)}`));
      note(label, new Error('returned a promise; analyzers must be synchronous (their work must finish inside the store transaction)'));
    }
    d.exec('RELEASE analyzer');
  } catch (e) {
    d.exec('ROLLBACK TO analyzer');
    d.exec('RELEASE analyzer');
    note(label, e);
  }
}

function note(label: string, e: unknown) {
  const n = (analyzerFailures.get(label) ?? 0) + 1;
  analyzerFailures.set(label, n);
  if (n <= 5 || n % 100 === 0) log.warn(`${label} failed (${n}x so far): ${redact(e instanceof Error ? e.message : e)}`);
}

/**
 * Write one fetched address, then run the registered hooks inside the same transaction: code analyzers for every
 * address whose code was fetched (clones included), source analyzers after verified source is stored.
 */
function store(chainId: number, f: Fetched, code: CodeInfo | undefined, priority: number) {
  const source = storeRow(chainId, f, code, priority);
  recordSourceOrigin(chainId, f.address, source ? (f.origin?.source ?? 'etherscan') : null, f.origin?.match ?? null, f.check ?? null);
  // Code that could not be read is unknown, not '0x': analyzers see it once the code re-read gets it (codeRecheck).
  if (code && !code.error) analyzeCode(chainId, f.address, code);
  if (source) for (const an of sourceAnalyzers()) runAnalyzer(`source analyzer ${an.id}`, () => an.analyze({ chainId, address: f.address, ...source }));
}

/** The registered code analyzers on code that was read. */
function analyzeCode(chainId: number, address: string, code: CodeInfo) {
  for (const an of codeAnalyzers()) runAnalyzer(`code analyzer ${an.id}`, () => an.analyze({ chainId, address, code: code.code, codeHash: code.hash }));
}

/** The contract row and its files and features. Returns the verified source when one was stored. */
function storeRow(chainId: number, f: Fetched, code: CodeInfo | undefined, priority: number): StoredSource | null {
  const a = f.address;
  // A code read that failed (the batch, or this address's item of it) says nothing about the code: its size is unknown
  // (NULL, never 0, which means "no code"), so the code re-read (codeRecheck) reads it again.
  const known = !!code && !code.error;
  const c: { hash: string | null; size: number | null; proxyKind: string | null; implementation: string | null } =
    code && !code.error ? code : { hash: null, size: null, proxyKind: code?.proxyKind ?? null, implementation: code?.implementation ?? null };
  let implementation = c.implementation;
  let proxyKind = c.proxyKind;
  const s = f.src;
  if (!implementation && s && s.proxy === '1' && /^0x[0-9a-f]{40}$/.test(s.implementation)) {
    implementation = s.implementation;
    proxyKind = f.origin?.source ?? 'etherscan';
  }
  if (implementation === a) implementation = null;

  stmt('DELETE FROM files WHERE chain_id = ? AND address = ?').run(chainId, a);
  stmt('DELETE FROM features WHERE chain_id = ? AND address = ?').run(chainId, a);

  if (f.clone && implementation) {
    stmt(`UPDATE contracts SET status = 'clone', fetched_at = ?, code_hash = ?, code_size = ?, proxy_kind = ?, implementation = ?, verified = 0, error = NULL WHERE chain_id = ? AND address = ?`).run(
      now(),
      c.hash,
      c.size,
      proxyKind,
      implementation,
      chainId,
      a,
    );
    enqueue(chainId, implementation, 'implementation', priority + 1);
    return null;
  }

  if (f.error || !s) {
    stmt(`UPDATE contracts SET status = 'error', error = ?, fetched_at = ?, code_hash = ?, code_size = ?, proxy_kind = ?, implementation = ? WHERE chain_id = ? AND address = ?`).run(
      f.error ?? 'no response',
      now(),
      c.hash,
      c.size,
      proxyKind,
      implementation,
      chainId,
      a,
    );
    return null;
  }

  let status = s.verified ? 'fetched' : 'unverified';
  if (known && !c.hash && !s.verified) status = 'nocode';
  let name: string | null = s.name || null;
  let language: string | null = null;
  let version: string | null = null;
  let sourcesHash: string | null = null;
  let fingerprint: string | null = null;
  let fileCount = 0;
  let contact: string | null = null;
  let isFactory = 0;
  let stored: StoredSource | null = null;

  if (s.verified) {
    const parsed = splitSource(s.sourceCode, s.name, s.compiler);
    language = parsed.language;
    version = compilerVersion(s.compiler);
    const an = analyze(parsed.language, parsed.files, s.name);
    const fileRows: [string, string][] = [];
    for (const file of parsed.files) {
      const h = putBlob(file.content);
      fileRows.push([file.path, h]);
      const lib = an.libs.find((l) => l.path === file.path);
      stmt('INSERT OR REPLACE INTO files(chain_id, address, path, hash, lib, lib_file, lib_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        chainId,
        a,
        file.path,
        h,
        lib?.lib ?? null,
        lib?.libFile ?? null,
        lib?.libVersion ?? null,
      );
    }
    // virtual rows for library files embedded in flattened sources
    for (const l of an.libs.filter((x) => x.path.includes('#'))) {
      stmt('INSERT OR REPLACE INTO files(chain_id, address, path, hash, lib, lib_file, lib_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        chainId,
        a,
        l.path,
        '',
        l.lib,
        l.libFile,
        l.libVersion,
      );
    }
    fileRows.sort((x, y) => x[0].localeCompare(y[0]));
    sourcesHash = sha256(fileRows.map((r) => r.join(':')).join('\n'));
    fingerprint = sourceFingerprint(parsed.files);
    fileCount = parsed.files.length;
    contact = an.securityContact;
    isFactory = an.isFactory ? 1 : 0;
    for (const feat of an.features) stmt('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (?, ?, ?)').run(chainId, a, feat);
    stored = { files: parsed.files, language: parsed.language, analysis: an };
  }

  stmt(
    `UPDATE contracts SET status = ?, fetched_at = ?, code_hash = ?, code_size = ?, proxy_kind = ?, implementation = ?, verified = ?,
       name = ?, language = ?, compiler_raw = ?, compiler_version = ?, optimization = ?, runs = ?, evm_version = ?, license = ?,
       sources_hash = ?, source_fingerprint = ?, file_count = ?, security_contact = ?, is_factory = ?, error = NULL
     WHERE chain_id = ? AND address = ?`,
  ).run(
    status,
    now(),
    c.hash,
    c.size,
    proxyKind,
    implementation,
    s.verified ? 1 : 0,
    name,
    language,
    s.compiler || null,
    version,
    s.optimization === null ? null : s.optimization ? 1 : 0,
    s.runs,
    s.evmVersion || null,
    s.license || null,
    sourcesHash,
    fingerprint,
    fileCount,
    contact,
    isFactory,
    chainId,
    a,
  );

  if (implementation) enqueue(chainId, implementation, 'implementation', priority + 1);
  return stored;
}

/**
 * Fetch code first (cheap, batched RPC). Minimal-proxy clones are stored straight away: their bytecode names the
 * implementation, so Etherscan is skipped for them. Everything else goes to Etherscan through a worker pool that keeps
 * every key's pacer busy, and each result is written as soon as it arrives.
 */
async function fetchBatch(
  chainId: number,
  rows: { address: string; priority: number }[],
  opts: {
    concurrency?: number;
    onStored?: () => void;
    signal?: AbortSignal;
    sourcify?: 'interactive' | 'background';
    /**
     * Ask Sourcify only, never Etherscan: 'unavailable' when Etherscan cannot serve the chain (sourcifyPass), 'answered'
     * when Etherscan already answered "not verified" for these rows (sourcifyRecheck).
     */
    sourcifyOnly?: 'unavailable' | 'answered';
    /** Counts rows Sourcify was asked about (not answered from its cache) and that stay queued: they count against a fetch limit. */
    counts?: { unstored: number };
  } = {},
) {
  const { onStored, signal } = opts;
  const addrs = rows.map((r) => r.address);
  const prio = new Map(rows.map((r) => [r.address, r.priority]));
  const codes = await fetchCode(chainId, addrs).catch((e) => {
    log.warn(`code fetch failed for batch: ${redact(errText(e))}`);
    return new Map<string, CodeInfo>();
  });
  // Factory children that are proxies of any kind are also linked straight to their implementation:
  // a factory-made proxy's own source is boilerplate, and matching happens on the implementation.
  const viaFactory = new Set(
    addrs.filter((a) => ((stmt('SELECT discovered_via FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, a) as { discovered_via: string } | undefined)?.discovered_via ?? '').includes('factory-child')),
  );
  const isShortcut = (a: string) => {
    const c = codes.get(a);
    return !!c?.implementation && (c.proxyKind === 'eip1167' || viaFactory.has(a));
  };
  const clones = addrs.filter(isShortcut);
  if (clones.length) {
    tx(() => {
      for (const a of clones) store(chainId, { address: a, src: null, error: null, clone: true }, codes.get(a), prio.get(a) ?? 0);
    });
    for (let i = 0; i < clones.length; i++) onStored?.();
  }
  const rest = addrs.filter((a) => !isShortcut(a));
  // Etherscan cannot serve this chain at all (no configured key's plan covers it, or it does not serve the chain):
  // that is not a fact about any one contract, so stop and leave the rows queued instead of marking each one 'error'.
  let unavailable: Error | null = null;
  // Sourcify (src/ingest/sourcify.ts) is asked when Etherscan has no verified source for a contract, or cannot answer.
  const viaSourcify = sourcifyFallbackEnabled(chainId);
  let leftQueued = 0;
  await mapLimit(rest, opts.concurrency ?? 12, async (address) => {
    if (signal?.aborted || (unavailable && !viaSourcify)) return; // stays queued
    const code = codes.get(address);
    // Sourcify alone (a chain Etherscan cannot serve, a pending check): a row whose code could not be read is left
    // for a later run rather than stored without its code.
    if (opts.sourcifyOnly && (!code || code.error)) return void leftQueued++;
    let f: Fetched | null = null;
    // What Etherscan said about this row: answered (verified or not), failed for it, or could not be asked at all (no
    // configured key's plan covers the chain, or it does not serve it).
    let etherscanSaid: 'answered' | 'failed' | 'unavailable' = opts.sourcifyOnly === 'answered' ? 'answered' : 'unavailable';
    if (!unavailable && !opts.sourcifyOnly) {
      try {
        f = { address, src: await etherscan(chainId).getSourceCode(address), error: null };
        etherscanSaid = 'answered';
      } catch (e) {
        if ((e as { chainUnavailable?: boolean }).chainUnavailable) unavailable ??= e as Error;
        else {
          // The message only: contracts.error is returned by the API, and a stack would disclose local paths.
          f = { address, src: null, error: redact(errText(e)).slice(0, 300) };
          etherscanSaid = 'failed';
        }
      }
    }
    let costly = false;
    if (viaSourcify && !f?.src?.verified && askSourcify(chainId, address, code, etherscanSaid !== 'answered')) {
      costly = cachedSourcifyContract(chainId, address) !== 'not_found';
      const sf = await sourcifySource(chainId, address, { priority: opts.sourcify ?? 'background', signal });
      if (signal?.aborted) return; // stays queued: its Sourcify check did not finish
      if (sf.kind === 'verified') {
        // Etherscan failing, or not being asked at all, is not "Etherscan has no source": the row says so
        // ('etherscan-error': Etherscan could not be asked), and fetch --retry-errors asks Etherscan again.
        f = { address, src: sf.src, error: null, origin: { source: 'sourcify', match: sf.match }, check: etherscanSaid === 'answered' ? null : 'etherscan-error' };
        if (etherscanSaid === 'failed') sourcifyRescued++;
        else if (etherscanSaid === 'unavailable') sourcifyUnavailable++;
        else sourcifyServed++;
      } else if (sf.kind === 'skipped' && f?.src && !f.src.verified) {
        // Stored with Etherscan's "not verified", marked so a later fetch asks Sourcify (sourcifyRecheck).
        f.check = 'sourcify-pending';
      }
    }
    // Etherscan said "not verified" and the code could not be read: what runs there is unknown, so not 'nocode' but an
    // error that fetch --retry-errors fetches again.
    if (f?.src && !f.src.verified && (!code || code.error))
      f = { address, src: null, error: `the contract code could not be read (${code?.error ?? 'the RPC batch failed'}); fetch --retry-errors fetches it again` };
    // Etherscan cannot serve the chain and Sourcify has no verified source for it: stays queued (for Etherscan).
    if (!f) {
      leftQueued++;
      if (costly && opts.counts) opts.counts.unstored++;
      return;
    }
    const got = f;
    if (got.check === 'sourcify-pending') sourcifyPending++;
    tx(() => store(chainId, got, code, prio.get(address) ?? 0));
    onStored?.();
  });
  if (unavailable && (leftQueued || !viaSourcify)) throw unavailable;
}

/**
 * Whether the fallback asks Sourcify about an address Etherscan has no verified source for (or failed for). Code read
 * and not empty: yes. No code there: no (nothing to verify). Code unknown (the read failed): a clone or an account
 * cannot be told apart, so only when Sourcify's cache already lists it as verified (a listing said so). An Etherscan
 * failure for a row that already holds Etherscan's verified source (a re-fetch) never asks: Sourcify's copy must not
 * replace Etherscan's name and paths.
 */
function askSourcify(chainId: number, address: string, code: CodeInfo | undefined, etherscanFailed: boolean): boolean {
  if (etherscanFailed && holdsEtherscanSource(chainId, address)) return false;
  if (code && !code.error) return code.hash !== null;
  const c = cachedSourcifyContract(chainId, address);
  return !!c && c !== 'not_found' && !!c.match;
}

/** The row holds verified source from Etherscan (source_origin 'etherscan', or NULL on rows stored before migration 016). */
function holdsEtherscanSource(chainId: number, address: string): boolean {
  const r = stmt('SELECT verified, source_origin FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, address) as { verified: number | null; source_origin: string | null } | undefined;
  return !!r && r.verified === 1 && (r.source_origin === null || r.source_origin === 'etherscan');
}

/**
 * In this process, for the fetch summary lines: verified sources that came from Sourcify because Etherscan has none
 * (served) or because Etherscan failed (rescued), and contracts stored with a Sourcify check pending.
 */
let sourcifyServed = 0;
let sourcifyRescued = 0;
/** Verified sources that came from Sourcify on a chain Etherscan cannot serve with the configured keys. */
let sourcifyUnavailable = 0;
let sourcifyPending = 0;

/**
 * A chain Etherscan cannot serve at all (plan, chain): Sourcify becomes its primary source for the rest of the run.
 * Its queue is walked once in address order, each row visited once and at most `budget` rows asked about (a later run
 * visits the rest): clones are stored as clones (no Sourcify call), contracts Sourcify has verified are stored from
 * Sourcify, the rest stay queued for Etherscan. A row Sourcify answered "not verified" for within the TTL costs nothing
 * (no RPC, no request, not counted). Every call goes through the client's pacer and daily budget (background); the
 * walk stops when the budget or the breaker stops it. Returns how many rows it asked about.
 */
async function sourcifyPass(chainId: number, opts: { budget: number; concurrency?: number; onStored: () => void; signal?: AbortSignal }): Promise<number> {
  const before = sourcifyUnavailable;
  let after = '';
  let asked = 0;
  let stopped: string | null = null;
  for (;;) {
    if (opts.signal?.aborted || asked >= opts.budget) break;
    stopped = sourcifyBlocked('background');
    if (stopped) break;
    const page = stmt(`SELECT address FROM contracts WHERE chain_id = ? AND status = 'queued' AND address > ? ORDER BY address LIMIT 200`).all(chainId, after) as { address: string }[];
    if (!page.length) break;
    // Visit the page in order up to the budget; the cursor stops at the last row visited, so none is skipped.
    const todo: string[] = [];
    for (const { address } of page) {
      if (asked + todo.length >= opts.budget) break;
      after = address;
      if (cachedSourcifyContract(chainId, address) !== 'not_found') todo.push(address);
    }
    if (!todo.length) continue;
    asked += todo.length;
    const claimed = stmt(
      `UPDATE contracts SET status = 'fetching', claimed_at = ? WHERE chain_id = ? AND status = 'queued' AND address IN (${todo.map(() => '?').join(',')}) RETURNING address, priority`,
    ).all(now(), chainId, ...todo) as { address: string; priority: number }[];
    if (!claimed.length) continue;
    try {
      await fetchBatch(chainId, claimed, { sourcifyOnly: 'unavailable', concurrency: opts.concurrency, onStored: opts.onStored, signal: opts.signal });
    } finally {
      releaseClaims(
        chainId,
        claimed.map((c) => c.address),
      );
    }
  }
  log.info(
    `fetch: Etherscan cannot serve ${chainLabel(chainId)}; Sourcify served ${sourcifyUnavailable - before} of its queued contracts in this pass, the rest stay queued${stopped ? ` (stopped: ${stopped})` : ''}`,
  );
  return asked;
}

/** At most this many contracts with a pending Sourcify check are asked about in one fetch run (its budget permitting). */
export const RECHECK_PER_RUN = 200;

/**
 * Contracts stored with Etherscan's "not verified" while their Sourcify check could not run (source_check
 * 'sourcify-pending': the daily budget, the breaker, the network): asked now, the ones Sourcify's cache already lists as
 * verified first, at most `max`. Verified: the contract is stored from Sourcify (its code read again); "not verified",
 * or a language the index does not store: Etherscan's answer stands and the mark is cleared; no answer: the mark stays,
 * and the pass stops once Sourcify is blocked. Returns how many contracts it asked about.
 */
async function sourcifyRecheck(chainId: number | undefined, opts: { max: number; concurrency?: number; onStored: () => void; signal?: AbortSignal }): Promise<number> {
  let asked = 0;
  let stopped: string | null = null;
  for (const chain of pendingSourcifyChains(chainId)) {
    if (!sourcifyFallbackEnabled(chain)) continue;
    for (const part of chunk(pendingSourcifyChecks(chain, opts.max - asked), 50)) {
      if (opts.signal?.aborted || (stopped = sourcifyBlocked('background'))) break;
      const verified: string[] = [];
      await mapLimit(part, opts.concurrency ?? 12, async (r) => {
        if (opts.signal?.aborted || sourcifyBlocked('background')) return;
        asked++;
        const sf = await sourcifySource(chain, r.address, { priority: 'background', signal: opts.signal });
        if (sf.kind === 'verified') verified.push(r.address);
        else if (sf.kind === 'absent') clearPendingCheck(chain, r.address);
      });
      if (!verified.length) continue;
      // Stored like a queued row, from Sourcify (its answer is cached now) with the code read again: claimed first, so no
      // other fetcher takes it; a row not stored goes back to Etherscan's answer, still pending.
      const claimed = stmt(
        `UPDATE contracts SET status = 'fetching', claimed_at = ? WHERE chain_id = ? AND status = 'unverified' AND source_check = 'sourcify-pending'
           AND address IN (${verified.map(() => '?').join(',')}) RETURNING address, priority`,
      ).all(now(), chain, ...verified) as { address: string; priority: number }[];
      if (!claimed.length) continue;
      try {
        await fetchBatch(chain, claimed, { sourcifyOnly: 'answered', concurrency: opts.concurrency, onStored: opts.onStored, signal: opts.signal });
      } finally {
        for (const p of chunk(
          claimed.map((c) => c.address),
          400,
        ))
          stmt(`UPDATE contracts SET status = 'unverified', claimed_at = NULL WHERE status = 'fetching' AND chain_id = ? AND address IN (${p.map(() => '?').join(',')})`).run(chain, ...p);
      }
    }
    if (stopped || opts.signal?.aborted || asked >= opts.max) break;
  }
  if (asked || stopped) {
    const left = pendingSourcifyCount(chainId);
    if (asked || left) log.info(`fetch: asked Sourcify about ${asked} contract(s) whose check was pending; ${left} still wait${stopped ? ` (${stopped})` : ''}`);
  }
  return asked;
}

/** At most this many verified contracts whose code could not be read are read again in one fetch run. */
export const CODE_RECHECK_PER_RUN = 500;

/**
 * Verified contracts stored while their runtime code could not be read (code_size NULL: the RPC dropped or
 * rate-limited the eth_getCode, or the batch failed; migration 020 marks the older ones): their code is read again,
 * proxies resolved as on a first fetch, the row updated and the code analyzers run on it. A read that fails again
 * leaves the row for the next run. At most `max` rows; returns how many were read.
 */
export async function codeRecheck(chainId: number | undefined, opts: { max: number; signal?: AbortSignal }): Promise<number> {
  const where = "status = 'fetched' AND code_size IS NULL AND code_hash IS NULL AND fetched_at IS NOT NULL";
  const rows = (
    chainId === undefined
      ? stmt(`SELECT chain_id, address, priority FROM contracts WHERE ${where} ORDER BY priority DESC LIMIT ?`).all(Math.max(0, opts.max))
      : stmt(`SELECT chain_id, address, priority FROM contracts WHERE ${where} AND chain_id = ? ORDER BY priority DESC LIMIT ?`).all(chainId, Math.max(0, opts.max))
  ) as { chain_id: number; address: string; priority: number }[];
  if (!rows.length) return 0;
  const byChain = new Map<number, { address: string; priority: number }[]>();
  for (const r of rows) byChain.set(r.chain_id, [...(byChain.get(r.chain_id) ?? []), r]);
  let read = 0;
  for (const [chain, list] of byChain)
    for (const part of chunk(list, 200)) {
      if (opts.signal?.aborted) return read;
      let codes: Map<string, CodeInfo>;
      try {
        codes = await fetchCode(
          chain,
          part.map((r) => r.address),
        );
      } catch (e) {
        log.warn(`fetch: reading the code of ${part.length} contract(s) on ${chainLabel(chain)} again failed, the next run tries again: ${redact(errText(e))}`);
        break;
      }
      tx(() => {
        for (const r of part) {
          const c = codes.get(r.address);
          if (!c || c.error) continue;
          const cur = stmt('SELECT implementation, proxy_kind FROM contracts WHERE chain_id = ? AND address = ?').get(chain, r.address) as
            | { implementation: string | null; proxy_kind: string | null }
            | undefined;
          if (!cur) continue;
          // A proxy whose code could not be read was stored without its implementation unless Etherscan named it.
          const impl = cur.implementation ?? (c.implementation && c.implementation !== r.address ? c.implementation : null);
          const kind = cur.implementation ? cur.proxy_kind : impl ? c.proxyKind : cur.proxy_kind;
          stmt('UPDATE contracts SET code_hash = ?, code_size = ?, implementation = ?, proxy_kind = ? WHERE chain_id = ? AND address = ?').run(c.hash, c.size, impl, kind, chain, r.address);
          if (impl && !cur.implementation) enqueue(chain, impl, 'implementation', r.priority + 1);
          analyzeCode(chain, r.address, c);
          read++;
        }
      });
    }
  if (read) log.info(`fetch: read the code of ${read} verified contract(s) whose code could not be read before`);
  return read;
}

/** Thrown by fetchBatch when a whole chain cannot be fetched from Etherscan (see EtherscanError.chainUnavailable). */
const isChainUnavailable = (e: unknown) => !!(e as { chainUnavailable?: boolean })?.chainUnavailable;

/** Index specific addresses on one chain right now (and the implementations they point to), ahead of the queue. */
export async function fetchAddresses(chainId: number, addresses: string[], via = 'on-demand', opts: RunOpts = {}): Promise<void> {
  getChain(chainId);
  let todo = [...new Set(addresses.map((a) => a.toLowerCase()))];
  for (let depth = 0; depth < 3 && todo.length; depth++) {
    if (opts.signal?.aborted) return;
    tx(() => {
      for (const a of todo) enqueue(chainId, a, via, 100);
    });
    await fetchBatch(
      chainId,
      todo.map((a) => ({ address: a, priority: 100 })),
      // On-demand indexing (POST /api/index) may use the interactive part of Sourcify's daily budget.
      { signal: opts.signal, sourcify: via === 'on-demand' ? 'interactive' : 'background' },
    );
    opts.onProgress?.(depth + 1, undefined, `indexed ${todo.length} address(es) at depth ${depth}`);
    todo = todo
      .map((a) => (stmt('SELECT implementation FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, a) as { implementation: string | null } | undefined)?.implementation)
      .filter((impl): impl is string => !!impl)
      .filter((impl) => (stmt('SELECT status FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, impl) as { status: string } | undefined)?.status === 'queued');
  }
}

/** A claim older than this is taken to belong to a process that died: its rows go back to the queue. */
export const CLAIM_LEASE_SEC = 30 * 60;

/** Rows a fetcher claimed and never finished (it crashed or was killed): back to 'queued'. Returns how many. */
export function releaseStaleClaims(): number {
  const r = stmt("UPDATE contracts SET status = 'queued', claimed_at = NULL WHERE status = 'fetching' AND (claimed_at IS NULL OR claimed_at < ?)").run(now() - CLAIM_LEASE_SEC);
  const n = Number(r.changes);
  if (n) log.warn(`fetch: ${n} row(s) claimed by a fetcher that stopped went back to the queue`);
  return n;
}

/**
 * Claim up to n queued rows atomically (status 'fetching'), in priority order, so no other fetcher (another job, a
 * CLI run, another process) picks them. One UPDATE ... RETURNING: SQLite serializes writers, so claims never overlap.
 */
function claimRows(chainId: number | undefined, skip: Set<number>, n: number): { chain_id: number; address: string; priority: number; discovered_at: number }[] {
  const where = [`status = 'queued'`];
  const params: number[] = [];
  if (chainId !== undefined) {
    where.push('chain_id = ?');
    params.push(chainId);
  }
  if (skip.size) {
    where.push(`chain_id NOT IN (${[...skip].map(() => '?').join(',')})`);
    params.push(...skip);
  }
  const rows = stmt(
    `UPDATE contracts SET status = 'fetching', claimed_at = ?
     WHERE (chain_id, address) IN (SELECT chain_id, address FROM contracts WHERE ${where.join(' AND ')} ORDER BY priority DESC, discovered_at ASC LIMIT ?)
     RETURNING chain_id, address, priority, discovered_at`,
  ).all(now(), ...params, n) as { chain_id: number; address: string; priority: number; discovered_at: number }[];
  return rows.sort((a, b) => b.priority - a.priority || a.discovered_at - b.discovered_at);
}

/** Give back claimed rows that were not stored (aborted, chain unavailable, an error): they are 'queued' again. */
function releaseClaims(chainId: number, addresses: string[]) {
  for (const part of chunk(addresses, 400))
    stmt(`UPDATE contracts SET status = 'queued', claimed_at = NULL WHERE status = 'fetching' AND chain_id = ? AND address IN (${part.map(() => '?').join(',')})`).run(chainId, ...part);
}

/**
 * Put rows whose fetch failed ('error') back in the queue (one chain, or every chain), and rows whose source came from
 * Sourcify because Etherscan failed (source_check 'etherscan-error'), so Etherscan is asked again. Returns how many.
 */
export function requeueErrors(chainId?: number): number {
  // 'etherscan-error' also marks sources taken from Sourcify on a chain Etherscan could not be asked about at all.
  const failed = "(status = 'error' OR (status = 'fetched' AND source_check = 'etherscan-error'))";
  const r =
    chainId === undefined
      ? stmt(`UPDATE contracts SET status = 'queued', error = NULL WHERE ${failed}`).run()
      : stmt(`UPDATE contracts SET status = 'queued', error = NULL WHERE ${failed} AND chain_id = ?`).run(chainId);
  return Number(r.changes);
}

/**
 * Work through the queue in priority order: Etherscan source + RPC code for each address, then store.
 * `chainId` omitted means every chain: rows are still taken in priority order and fetched chain by chain within each
 * batch. Rows are claimed before they are fetched, so concurrent fetchers never fetch (or pay for) one row twice.
 * A chain Etherscan cannot serve with the configured keys is skipped for the rest of the run, its rows left queued.
 * `retryErrors` first puts rows whose fetch failed back in the queue. Returns how many addresses were processed.
 */
export async function fetchQueued(opts: { limit?: number; concurrency?: number; chainId?: number; batch?: number; retryErrors?: boolean } & RunOpts = {}): Promise<number> {
  const chainFilter = opts.chainId !== undefined ? 'AND chain_id = ?' : '';
  const chainParams = opts.chainId !== undefined ? [opts.chainId] : [];
  const queuedNow = () => (stmt(`SELECT COUNT(*) n FROM contracts WHERE status = 'queued' ${chainFilter}`).get(...chainParams) as { n: number }).n;
  releaseStaleClaims();
  if (opts.retryErrors) {
    const n = requeueErrors(opts.chainId);
    if (n) log.info(`fetch: ${n} row(s) whose fetch failed are queued again`);
  }
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  const batchSize = opts.batch ?? 300;
  const total = Math.min(limit, queuedNow());
  const skip = new Set<number>();
  const servedBefore = sourcifyServed;
  const rescuedBefore = sourcifyRescued;
  const unavailableBefore = sourcifyUnavailable;
  const pendingBefore = sourcifyPending;
  let done = 0;
  // Rows asked about without being stored (Sourcify had no source for them): they count against `limit` too.
  let extra = 0;
  let lastLog = Date.now();
  let lastDone = 0;
  const tick = () => {
    done++;
    opts.onProgress?.(done, total);
    if (Date.now() - lastLog > 10_000) {
      const rate = ((done - lastDone) / ((Date.now() - lastLog) / 1000)).toFixed(1);
      log.info(`fetched ${done} (${rate}/s, queue: ${queuedNow()})`);
      lastLog = Date.now();
      lastDone = done;
    }
  };
  // Verified contracts whose code could not be read before: read again (RPC only, no Etherscan call), at most `limit`.
  if (!opts.signal?.aborted && limit > 0) await codeRecheck(opts.chainId, { max: Math.min(CODE_RECHECK_PER_RUN, limit), signal: opts.signal });
  // Contracts whose Sourcify check could not run in an earlier fetch go first, while Sourcify's budget allows.
  if (!opts.signal?.aborted && limit > 0) {
    const stored = done;
    const asked = await sourcifyRecheck(opts.chainId, { max: Math.min(RECHECK_PER_RUN, limit), concurrency: opts.concurrency, onStored: tick, signal: opts.signal });
    extra += Math.max(0, asked - (done - stored));
  }
  for (;;) {
    if (done + extra >= limit || opts.signal?.aborted) break;
    const rows = claimRows(opts.chainId, skip, Math.min(batchSize, limit - done - extra));
    if (!rows.length) break;
    const byChain = new Map<number, { address: string; priority: number }[]>();
    for (const r of rows) {
      const list = byChain.get(r.chain_id) ?? [];
      list.push({ address: r.address, priority: r.priority });
      byChain.set(r.chain_id, list);
    }
    for (const [chainId, part] of byChain) {
      const counts = { unstored: 0 };
      try {
        if (opts.signal?.aborted || skip.has(chainId)) continue;
        await fetchBatch(chainId, part, { concurrency: opts.concurrency, onStored: tick, signal: opts.signal, counts });
      } catch (e) {
        if (!isChainUnavailable(e)) throw e;
        skip.add(chainId);
        log.warn(`fetch: skipping ${chainLabel(chainId)} for this run, its rows stay queued: ${redact(errText(e))}`);
      } finally {
        extra += counts.unstored;
        releaseClaims(
          chainId,
          part.map((p) => p.address),
        );
      }
    }
  }
  // Chains Etherscan could not serve: Sourcify is their primary source for the rest of this run.
  for (const chainId of skip) {
    if (done + extra >= limit || opts.signal?.aborted || !sourcifyFallbackEnabled(chainId)) continue;
    const stored = done;
    const asked = await sourcifyPass(chainId, { budget: limit - done - extra, concurrency: opts.concurrency, onStored: tick, signal: opts.signal });
    extra += Math.max(0, asked - (done - stored));
  }
  if (sourcifyServed > servedBefore) log.info(`fetch: ${sourcifyServed - servedBefore} verified source(s) came from Sourcify (Etherscan had none)`);
  if (sourcifyRescued > rescuedBefore)
    log.info(`fetch: ${sourcifyRescued - rescuedBefore} verified source(s) came from Sourcify because Etherscan failed for them (fetch --retry-errors asks Etherscan again)`);
  if (sourcifyUnavailable > unavailableBefore)
    log.info(
      `fetch: ${sourcifyUnavailable - unavailableBefore} verified source(s) came from Sourcify because Etherscan could not be asked on their chain (no configured key's plan covers it); fetch --retry-errors asks Etherscan again`,
    );
  if (sourcifyPending > pendingBefore)
    log.info(`fetch: ${sourcifyPending - pendingBefore} contract(s) Etherscan has no verified source for wait for a Sourcify check (its daily budget or a pause stopped it); a later fetch asks`);
  return done;
}
