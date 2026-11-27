/**
 * The doctor: one report on whether this install can do its job. CLI `ops doctor [--etherscan] [--json]` and
 * POST /api/ops/doctor (admin; a POST, because it spends RPC, Blockscout, DefiLlama and optionally Etherscan calls,
 * and the core refuses cross-site POSTs). Every check is ok | warn | fail | skip; the CLI exits 1 when one fails.
 *
 *   node         Node.js version against package.json engines
 *   env          which keys and tokens are set (counts only, never values), and whether `serve` could bind: the core's
 *                own rules (a non-loopback HOST needs BLAST_API_TOKEN unless BLAST_ALLOW_PUBLIC=1, and every token it
 *                is given there must have 32+ characters), mirrored here and pinned to the core's by the tests; and a
 *                public RPC default listed in RPC_URLS (keyed, so BLAST_PUBLIC_RPC=off does not stop it: its host)
 *   sqlite       PRAGMA quick_check in a worker thread on a read-only connection (the event loop stays free)
 *   migrations   applied vs registered (a pending one means a feature migration failed)
 *   wal          size of the write-ahead log
 *   disk         free space where the database and the data directory live
 *   data-dir     the data directory (exports) is writable
 *   jobs         jobs marked running whose heartbeat stopped (their process is gone)
 *   background   scheduled work that is not finished: the newest run of each registered schedule that said it left
 *                work (`remaining` in its result, see background.ts) or failed
 *   features     loaded and failed features
 *   <feature>:<name>  the checks features register (registerHealthCheck in src/core/registry.ts; the bytecode feature's
 *                bytecode:disassembler, say), run with the local ones within the per-check time limit
 *   rpc:<chain>  eth_chainId, head block, latency and archive access, per chain with an RPC configured (keyed, or
 *                its public endpoints per BLAST_PUBLIC_RPC), and how many request items went to public endpoints
 *   etherscan    one cheap call (proxy eth_blockNumber), only when asked: it spends the shared key's budget
 *   blockscout:<chain>  /api/v2/stats on the route the Blockscout client takes for the chain (the public instance or
 *                the PRO API; ok, skip when nothing can reach it or the key's plan lacks it, warn on a refused key, low
 *                credits or a rate limit, fail on an outage); one PRO call costs about 20 credits
 *   blockscout   the client's state after those checks: the route per chain, plan refusals learned, PRO's rate limit,
 *                the credits estimate, background work's hourly PRO budget and the endpoints parked or held by a rate
 *                limit (warn when PRO is off, the credits are below the background reserve or used up, or background
 *                work spent its budget)
 *   defillama    one current price
 *   sourcify     the Sourcify client's own check (src/sources/sourcify.ts sourcifyCheck; state only, no request)
 * Errors are passed through redact(); data holds counts and measurements only, never secrets or paths (a registered
 * check's detail and the strings in its data are redacted too).
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { config, redact } from '../../config.ts';
import { chainIds, getChain, type Chain } from '../../chains.ts';
import { now, openDb, stmt } from '../../db/db.ts';
import { healthChecks, migrations, type HealthCheck } from '../../core/registry.ts';
import { rpc } from '../../sources/rpc.ts';
import { etherscan } from '../../sources/etherscan.ts';
import { BlockscoutError, blockscoutGet, blockscoutKeySet, blockscoutRoute, blockscoutStatus } from '../../sources/blockscout.ts';
import { failedRun, scheduleStates } from './background.ts';
import { appliedMigrationIds, dataDir, dbPath, featureStates, fetchJson, repoRoot } from './platform.ts';
import { sourcifyCheck, sourcifyEnabled } from '../../sources/sourcify.ts';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';
export type DoctorCheck = { id: string; label: string; status: CheckStatus; detail: string; ms: number; data?: Record<string, unknown> };
export type DoctorReport = { ok: boolean; generatedAt: string; counts: Record<CheckStatus, number>; checks: DoctorCheck[] };
export type DoctorOptions = {
  /** Spend one Etherscan call to check the key. */
  etherscan?: boolean;
  /** Per network check and per registered check (default 15 s). */
  timeoutMs?: number;
  /** quick_check deadline (default 120 s). */
  sqliteTimeoutMs?: number;
};

type Result = Omit<DoctorCheck, 'id' | 'label' | 'ms'>;

const MiB = 1 << 20;
const GiB = 1 << 30;
const human = (n: number) => (n >= GiB ? `${(n / GiB).toFixed(1)} GiB` : n >= MiB ? `${(n / MiB).toFixed(1)} MiB` : `${(n / 1024).toFixed(0)} KiB`);
const errText = (e: unknown) => redact(e instanceof Error ? e.message : e).split('\n')[0].slice(0, 300);

const duration = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 1000)} s`);

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, reject) => (t = setTimeout(() => reject(new Error(`${what} did not answer within ${duration(ms)}`)), ms)))]).finally(() =>
    clearTimeout(t),
  );
}

async function run(id: string, label: string, fn: () => Result | Promise<Result>): Promise<DoctorCheck> {
  const t0 = Date.now();
  try {
    const r = await fn();
    return { id, label, ...r, ms: Date.now() - t0 };
  } catch (e) {
    return { id, label, status: 'fail', detail: errText(e), ms: Date.now() - t0 };
  }
}

/* ------------------------------------------------------------------ local checks */

/** Does `version` satisfy an engines range like ">=24", ">=22.12 <25" or "^24.1"? Unknown syntax counts as satisfied. */
export function satisfiesEngines(version: string, range: string): boolean {
  const parse = (s: string) => (s.match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/) ?? []).slice(1, 4).map((x) => Number(x ?? 0));
  const v = parse(version);
  if (v.length !== 3 || v.some(Number.isNaN)) return false;
  const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  return range.split('||').some((alt) =>
    alt
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .every((tok) => {
        const m = tok.match(/^(>=|<=|>|<|=|\^|~)?\s*v?(\d+(?:\.\d+){0,2})(?:\.[x*])*$/i);
        if (!m) return true;
        const t = parse(m[2]);
        const c = cmp(v, t);
        switch (m[1]) {
          case '>=':
            return c >= 0;
          case '>':
            return c > 0;
          case '<=':
            return c <= 0;
          case '<':
            return c < 0;
          case '^':
            return c >= 0 && v[0] === t[0];
          case '~':
            return c >= 0 && v[0] === t[0] && v[1] === t[1];
          default:
            return m[2].split('.').every((p, i) => Number(p) === v[i]);
        }
      }),
  );
}

function enginesRange(): string {
  try {
    const e = JSON.parse(fs.readFileSync(path.join(repoRoot(), 'package.json'), 'utf8'))?.engines?.node;
    return typeof e === 'string' && e.length < 60 ? e : '>=24';
  } catch {
    return '>=24';
  }
}

function nodeCheck(): Result {
  const range = enginesRange();
  const ok = satisfiesEngines(process.versions.node, range);
  return { status: ok ? 'ok' : 'fail', detail: `Node ${process.versions.node} ${ok ? 'satisfies' : 'does not satisfy'} engines "${range}"`, data: { version: process.versions.node, engines: range } };
}

/**
 * Tokens on a server reachable from other machines must be at least this long: the core refuses to start otherwise
 * (MIN_PUBLIC_TOKEN in src/server/server.ts; docs/ARCHITECTURE.md section 8). Mirrored, not imported: the server module
 * is not part of the feature surface. test/ops-doctor.test.ts pins it to the core's value.
 */
export const MIN_PUBLIC_TOKEN = 32;

/**
 * The core's loopback rule for the bind address (isLoopbackHost in src/server/security.ts), mirrored exactly and pinned
 * by test/ops-doctor.test.ts: 127.0.0.0/8, ::1 (also written out), ::ffff:127.x, localhost and *.localhost. Wildcards
 * (0.0.0.0, ::) are not loopback.
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (net.isIPv4(h)) return h.startsWith('127.');
  if (net.isIPv6(h)) return h === '::1' || /^::ffff:127\./.test(h) || /^0:0:0:0:0:0:0:1$/.test(h);
  return false;
}

const rpcEndpoints = (chainId: number) => config.infuraIds.length + (chainId === 1 ? config.rpcUrls.length : 0) + (config.rpcUrlsByChain[chainId]?.length ?? 0);

function envCheck(): Result {
  const token = (k: string) => process.env[k]?.trim() ?? '';
  const keys: Record<string, number> = {
    ETHERSCAN_PRO_API_KEY: config.etherscanProKey ? 1 : 0,
    ETHERSCAN_API_KEYS: config.etherscanKeys.length,
    INFURA_PROJECT_IDS: config.infuraIds.length,
    RPC_URLS: config.rpcUrls.length,
    ...Object.fromEntries(
      Object.entries(config.rpcUrlsByChain)
        .filter(([, l]) => l.length)
        .map(([id, l]) => [`RPC_URLS_${id}`, l.length]),
    ),
    BLOCKSCOUT_API_KEY: blockscoutKeySet() ? 1 : 0,
    BLAST_API_TOKEN: token('BLAST_API_TOKEN') ? 1 : 0,
    BLAST_ADMIN_TOKEN: token('BLAST_ADMIN_TOKEN') ? 1 : 0,
  };
  const bind = isLoopbackHost(config.host) ? 'loopback' : 'public';
  const allowPublic = process.env.BLAST_ALLOW_PUBLIC === '1';
  const allowedHosts = (process.env.BLAST_ALLOWED_HOSTS ?? '').split(',').filter((h) => h.trim()).length;
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!rpcEndpoints(1)) {
    if (config.publicRpc === 'off' || !getChain(1).publicRpcs.length) problems.push('no RPC for Ethereum (set INFURA_PROJECT_IDS or RPC_URLS)');
    else
      warnings.push(
        `no keyed RPC for Ethereum (INFURA_PROJECT_IDS or RPC_URLS): only its public endpoints serve it (BLAST_PUBLIC_RPC=${config.publicRpc}), slower and with less history, and their operators see every address asked`,
      );
  }
  // A public default listed as a keyed URL is asked first, and even with BLAST_PUBLIC_RPC=off (only its host is named).
  const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();
  const keyedPublic = new Set(
    chainIds().flatMap((id) => {
      const mine = [...(id === 1 ? config.rpcUrls : []), ...(config.rpcUrlsByChain[id] ?? [])].map(norm);
      return getChain(id)
        .publicRpcs.filter((p) => mine.includes(norm(p.url)))
        .map((p) => new URL(p.url).host);
    }),
  );
  if (keyedPublic.size)
    warnings.push(
      `RPC_URLS lists public endpoint(s) as keyed (${[...keyedPublic].join(', ')}): they are asked first, and even with BLAST_PUBLIC_RPC=off, and their operators see every address asked; leave them out to let BLAST_PUBLIC_RPC decide (the public tier has them)`,
    );
  if (!keys.ETHERSCAN_PRO_API_KEY && !keys.ETHERSCAN_API_KEYS) warnings.push('no Etherscan key: sources, factories and on-demand indexing will fail');
  // The same checks, in the same order, as startServer: what `serve` would refuse is a failure here.
  if (bind === 'public' && !keys.BLAST_API_TOKEN) {
    if (!allowPublic) problems.push('HOST is not a loopback address and BLAST_API_TOKEN is not set: serve will refuse to start');
    else
      warnings.push(
        `HOST is not a loopback address and BLAST_ALLOW_PUBLIC=1 runs it without BLAST_API_TOKEN: anyone who can reach the port can read the index, cases and saved searches and run jobs, so set BLAST_API_TOKEN (and BLAST_ADMIN_TOKEN) instead. Without a token the server answers only to loopback names, IP addresses, its HOST and BLAST_ALLOWED_HOSTS (${allowedHosts ? `${allowedHosts} listed` : 'none listed'}), which keeps DNS-rebinding web pages out but not other machines or containers that can reach the port`,
      );
  }
  for (const k of ['BLAST_API_TOKEN', 'BLAST_ADMIN_TOKEN']) {
    const n = token(k).length;
    if (!n || n >= MIN_PUBLIC_TOKEN) continue;
    if (bind === 'public')
      problems.push(`${k} is ${n} characters; a server reachable from other machines needs ${MIN_PUBLIC_TOKEN} or more random characters (e.g. openssl rand -hex 24): serve will refuse to start`);
    else warnings.push(`${k} is ${n} characters; use ${MIN_PUBLIC_TOKEN} or more random characters (required before HOST may leave loopback)`);
  }
  if (keys.BLAST_API_TOKEN && keys.BLAST_ADMIN_TOKEN && token('BLAST_API_TOKEN') === token('BLAST_ADMIN_TOKEN')) warnings.push('the API and admin tokens are the same');
  // The outbound-fetch guard (safeFetch) refuses loopback, LAN and cloud-metadata addresses. Its process-wide switch,
  // BLAST_SAFE_FETCH_ALLOW_PRIVATE, is honoured only under the test runner (src/util/safe-fetch.ts; a server logs that
  // it ignores it): anywhere else it changes nothing, so having it set only misleads whoever set it (often for
  // webhooks to a local receiver, which have their own, scoped switch).
  const privateAll = !!process.env.BLAST_SAFE_FETCH_ALLOW_PRIVATE?.trim();
  const privateHooks = process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE === '1';
  if (privateAll)
    warnings.push(
      'BLAST_SAFE_FETCH_ALLOW_PRIVATE is set but ignored outside the test runner (outbound fetches still refuse loopback, LAN and cloud metadata addresses); remove it (webhooks to a local receiver: BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1)',
    );
  if (privateHooks) warnings.push('BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1: webhooks may target loopback and LAN addresses and plain http (local testing only)');
  const set = Object.entries(keys)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => (n > 1 ? `${k} (${n})` : k));
  return {
    status: problems.length ? 'fail' : warnings.length ? 'warn' : 'ok',
    detail: [...problems, ...warnings, `set: ${set.join(', ') || 'nothing'}`].join('; '),
    data: { keys, bind, allowPublic, trustProxy: process.env.BLAST_TRUST_PROXY === '1', privateFetch: privateAll, privateWebhooks: privateHooks, publicRpc: config.publicRpc },
  };
}

function sqliteCheck(timeoutMs: number): Promise<Result> {
  const file = dbPath();
  const sizeOf = (f: string) => {
    try {
      return fs.statSync(f).size;
    } catch {
      return 0;
    }
  };
  if (!file) {
    const lines = (stmt('PRAGMA quick_check(20)').all() as Record<string, unknown>[]).map((r) => String(Object.values(r)[0]));
    const ok = lines.length === 1 && lines[0] === 'ok';
    return Promise.resolve({ status: ok ? 'ok' : 'fail', detail: ok ? 'quick_check ok (in-memory database)' : lines.slice(0, 3).join('; ') });
  }
  return new Promise((resolve) => {
    const w = new Worker(new URL('./quick-check-worker.ts', import.meta.url), { workerData: { file } });
    let done = false;
    const finish = (r: Result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void w.terminate();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ status: 'fail', detail: `quick_check did not finish within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    w.once('message', (m: { ok: boolean; error?: string; lines?: string[]; journalMode?: string; pageSize?: number; pageCount?: number; freelist?: number; sqliteVersion?: string }) => {
      if (!m.ok) return finish({ status: 'fail', detail: `cannot check the database: ${redact(m.error ?? 'unknown error')}` });
      const lines = m.lines ?? [];
      const ok = lines.length === 1 && lines[0] === 'ok';
      const bytes = (m.pageSize ?? 0) * (m.pageCount ?? 0);
      const wal = (m.journalMode ?? '').toLowerCase() === 'wal';
      finish({
        status: !ok ? 'fail' : wal ? 'ok' : 'warn',
        detail: ok
          ? `quick_check ok; ${human(bytes || sizeOf(file))}, journal ${m.journalMode}${wal ? '' : ' (expected wal: readers would block writers)'}, SQLite ${m.sqliteVersion}`
          : `quick_check found problems: ${lines.slice(0, 3).join('; ').slice(0, 300)}`,
        data: { bytes: bytes || sizeOf(file), journalMode: m.journalMode, freelistPages: m.freelist, sqliteVersion: m.sqliteVersion, problems: ok ? 0 : lines.length },
      });
    });
    w.once('error', (e) => finish({ status: 'fail', detail: `quick_check worker failed: ${errText(e)}` }));
    w.once('exit', (code) => finish({ status: 'fail', detail: `quick_check worker exited (code ${code}) without an answer` }));
  });
}

function migrationsCheck(): Result {
  openDb();
  const applied = appliedMigrationIds();
  const ids = new Set(applied);
  const registered = migrations().map((m) => m.id);
  const pending = registered.filter((id) => !ids.has(id));
  const notLoaded = applied.filter((id) => !registered.includes(id));
  return {
    status: pending.length ? 'fail' : 'ok',
    detail: pending.length
      ? `${pending.length} registered migration(s) not applied (a feature migration failed and its feature is disabled): ${pending.slice(0, 5).join(', ')}`
      : `${applied.length} applied, latest ${applied.at(-1) ?? 'none'}${notLoaded.length ? `; ${notLoaded.length} from features not loaded now` : ''}`,
    data: { applied: applied.length, latest: applied.at(-1) ?? null, pending, notLoaded },
  };
}

function walCheck(): Result {
  const file = dbPath();
  if (!file) return { status: 'skip', detail: 'in-memory database' };
  let bytes = 0;
  try {
    bytes = fs.statSync(`${file}-wal`).size;
  } catch {
    bytes = 0;
  }
  const big = bytes > 512 * MiB;
  return {
    status: big ? 'warn' : 'ok',
    detail: `${human(bytes)}${big ? ': large; it shrinks after a checkpoint (stop long readers, or run PRAGMA wal_checkpoint(TRUNCATE) while the server is idle)' : ''}`,
    data: { bytes },
  };
}

function diskCheck(): Result {
  const db = dbPath();
  const dirs = [...new Set([db ? path.dirname(db) : null, dataDir()].filter((d): d is string => !!d))];
  const seen: { what: string; free: number; total: number }[] = [];
  for (const [i, d] of dirs.entries()) {
    let dir = d;
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    const s = fs.statfsSync(dir);
    seen.push({ what: i === 0 && db ? 'database' : 'data directory', free: s.bavail * s.bsize, total: s.blocks * s.bsize });
  }
  const min = Math.min(...seen.map((s) => s.free));
  return {
    status: min < 256 * MiB ? 'fail' : min < 2 * GiB ? 'warn' : 'ok',
    detail: seen.map((s) => `${s.what}: ${human(s.free)} free of ${human(s.total)}`).join('; '),
    data: { volumes: seen.map((s) => ({ for: s.what, freeBytes: s.free, totalBytes: s.total })) },
  };
}

function dataDirCheck(): Result {
  const dir = dataDir();
  if (!fs.existsSync(dir)) return { status: 'warn', detail: 'the data directory does not exist yet (it is created on first use)' };
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return { status: 'ok', detail: 'writable (exports go to <data dir>/exports)' };
  } catch {
    return { status: 'fail', detail: 'the data directory is not writable: exports and a default database there will fail' };
  }
}

function jobsCheck(): Result {
  openDb();
  const t = now();
  const rows = stmt("SELECT id, type, status, started_at, heartbeat_at, created_at FROM jobs WHERE status IN ('queued', 'running') ORDER BY created_at").all() as {
    id: string;
    type: string;
    status: string;
    started_at: number | null;
    heartbeat_at: number | null;
    created_at: number;
  }[];
  const stuck = rows.filter((r) => t - (r.heartbeat_at ?? r.started_at ?? r.created_at) > 60);
  const running = rows.filter((r) => r.status === 'running');
  const long = running.filter((r) => r.started_at && t - r.started_at > 12 * 3600 && !stuck.includes(r));
  const notes: string[] = [];
  if (stuck.length) notes.push(`${stuck.length} job(s) left queued/running by a process that stopped (no heartbeat for over 60 s; the next server start marks them failed): ${stuck.slice(0, 5).map((r) => `${r.type} ${r.id}`).join(', ')}`);
  if (long.length) notes.push(`${long.length} job(s) running for over 12 h: ${long.slice(0, 5).map((r) => `${r.type} ${r.id}`).join(', ')}`);
  return {
    status: stuck.length || long.length ? 'warn' : 'ok',
    detail: notes.join('; ') || `${running.length} running, ${rows.length - running.length} queued`,
    data: { running: running.length, queued: rows.length - running.length, stuck: stuck.map((r) => ({ id: r.id, type: r.type, silentSec: t - (r.heartbeat_at ?? r.started_at ?? r.created_at) })) },
  };
}

const every = (ms: number) => (ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)} h` : ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);
const ago = (t: number | null) => {
  if (!t) return 'at an unknown time';
  const s = Math.max(0, now() - t);
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172_800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};

/**
 * Scheduled work that is not finished (background.ts): a schedule whose newest run said it left work (`remaining`) is
 * a warning, because what it keeps complete covers only part of the index until it catches up; so is a failed run.
 */
function backgroundCheck(): Result {
  openDb();
  const states = scheduleStates();
  if (!states.length) return { status: 'skip', detail: 'no scheduled work registered by the loaded features' };
  const warnings: string[] = [];
  const fine: string[] = [];
  for (const s of states) {
    const failed = failedRun(s);
    if ((s.remaining ?? 0) > 0)
      warnings.push(
        `${s.schedule}: ${(s.remaining as number).toLocaleString('en-US')} left ${
          s.remainingFrom === 'live' ? `(counted ${ago(s.remainingAt)}${s.last ? '' : ', before any run finished'})` : `after its last ${failed ? 'complete ' : ''}run (${ago(s.remainingAt ?? s.last?.finishedAt ?? null)})`
        }${s.note ? `: ${s.note}` : ''}; it runs every ${every(s.everyMs)} in the server${s.active ? ' and is running now' : ''}${failed ? `; its newest run failed ${ago(s.last?.finishedAt ?? null)}: ${s.last?.error ?? 'unknown error'}` : ''}`,
      );
    else if (failed) warnings.push(`${s.schedule}: its last run failed ${ago(s.last?.finishedAt ?? null)}: ${s.last?.error ?? 'unknown error'}`);
    else fine.push(`${s.schedule} ${s.active ? 'running' : s.last ? `ran ${ago(s.last.finishedAt)}` : 'has not run yet'}`);
  }
  return {
    status: warnings.length ? 'warn' : 'ok',
    detail: [...warnings, ...(fine.length ? [`${fine.join(', ')}`] : [])].join('; '),
    data: { schedules: states.map((s) => ({ id: s.schedule, job: s.job, everyMs: s.everyMs, active: s.active, lastStatus: s.last?.status ?? null, lastFinishedAt: s.last?.finishedAt ?? null, remaining: s.remaining })) },
  };
}

function featuresCheck(): Result {
  const list = featureStates();
  const ok = list.filter((f) => f.ok).map((f) => f.name);
  const failed = list.filter((f) => !f.ok).map((f) => ({ name: f.name, error: redact(f.error ?? 'failed').slice(0, 300) }));
  return {
    status: failed.length ? 'fail' : 'ok',
    detail: `${ok.length} loaded${ok.length ? ` (${ok.join(', ')})` : ''}${failed.length ? `; ${failed.length} failed: ${failed.map((f) => `${f.name}: ${f.error}`).join('; ')}` : ''}`,
    data: { loaded: ok, failed },
  };
}

/* ------------------------------------------------------------------ checks features register */

const STATUSES: readonly CheckStatus[] = ['ok', 'warn', 'fail', 'skip'];

/**
 * A registered check's answer as a line of the report: a status the report knows (anything else is a fail), the detail
 * on one line (controls blanked), redacted and cut to 1,000 characters, and the data as JSON with its strings redacted
 * (data that is not JSON is left out).
 */
export function healthLine(answer: unknown): Result {
  const o = (answer && typeof answer === 'object' ? answer : {}) as { status?: unknown; detail?: unknown; data?: unknown };
  if (!STATUSES.includes(o.status as CheckStatus))
    return { status: 'fail', detail: `answered no status (ok, warn, fail or skip)${typeof o.status === 'string' ? `, but "${redact(o.status).slice(0, 40)}"` : ''}` };
  const detail = redact(typeof o.detail === 'string' ? o.detail : String(o.detail ?? ''))
    .replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, 1000);
  let data: Record<string, unknown> | undefined;
  if (o.data && typeof o.data === 'object' && !Array.isArray(o.data)) {
    try {
      data = JSON.parse(JSON.stringify(o.data), (_k, v) => (typeof v === 'string' ? redact(v) : v));
    } catch {
      data = undefined;
    }
  }
  return { status: o.status as CheckStatus, detail, ...(data ? { data } : {}) };
}

/** One check a feature registered, within the per-check time limit (a check that blocks the event loop cannot be cut short). */
async function registeredCheck(h: HealthCheck, timeoutMs: number): Promise<Result> {
  return healthLine(await withTimeout(Promise.resolve().then(() => h.check()), timeoutMs, `the ${h.label} check`));
}

/* ------------------------------------------------------------------ network checks */

function indexedOn(chainId: number): number {
  try {
    return (stmt('SELECT COUNT(*) AS n FROM contracts WHERE chain_id = ?').get(chainId) as { n: number }).n;
  } catch {
    return 0;
  }
}

/** What this process sent a chain's public RPC endpoints so far (src/sources/rpc.ts), when its pool has any. */
function publicRpcShare(chainId: number): { endpoints: number; items: number; of: number } | null {
  const all = rpc(chainId).stats();
  const pub = all.filter((e) => e.tier === 'public');
  if (!pub.length) return null;
  return { endpoints: pub.length, items: pub.reduce((n, e) => n + e.items, 0), of: all.reduce((n, e) => n + e.items, 0) };
}

async function rpcCheck(chain: Chain, timeoutMs: number): Promise<Result> {
  const endpoints = rpcEndpoints(chain.id);
  if (!endpoints && (config.publicRpc === 'off' || !chain.publicRpcs.length))
    return { status: 'skip', detail: `no RPC configured (INFURA_PROJECT_IDS, or RPC_URLS_${chain.id})` };
  const indexed = indexedOn(chain.id);
  // A chain nothing is indexed on yet is not a failure of this install: report it, but only warn.
  const bad = indexed ? 'fail' : 'warn';
  const t0 = Date.now();
  let answers: Awaited<ReturnType<ReturnType<typeof rpc>['batch']>>;
  try {
    answers = await withTimeout(
      rpc(chain.id).batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_blockNumber', params: [] },
      ]),
      timeoutMs,
      `the RPC for ${chain.name}`,
    );
  } catch (e) {
    return { status: bad, detail: `${errText(e)}${indexed ? '' : ' (nothing indexed on this chain yet)'}`, data: { latencyMs: Date.now() - t0, endpoints, indexed } };
  }
  const [cid, head] = answers;
  const latencyMs = Date.now() - t0;
  if (cid?.error || head?.error) return { status: bad, detail: `RPC error: ${redact(cid?.error?.message ?? head?.error?.message ?? 'unknown').slice(0, 200)}`, data: { latencyMs, endpoints, indexed } };
  const answered = Number(cid?.result);
  if (answered !== chain.id) return { status: 'fail', detail: `the RPC answers chain id ${answered}, expected ${chain.id}`, data: { latencyMs, endpoints, indexed } };
  const block = Number(head?.result);
  // Archive state: Multicall3's code just after its deployment block. A single call, not a batch item: Infura's batch
  // endpoint drops historical items ("missing response") on some L2s while the same call alone succeeds.
  let archive: boolean | null = null;
  let archiveNote = '';
  try {
    const code = await withTimeout(rpc(chain.id).call<string>('eth_getCode', [chain.multicall3.address, `0x${(chain.multicall3.deployBlock + 1).toString(16)}`]), timeoutMs, 'the archive probe');
    archive = typeof code === 'string' && code.length > 2;
  } catch (e) {
    archiveNote = errText(e).slice(0, 160);
  }
  const summary = `chain id ${answered}, head ${block.toLocaleString('en-US')}, ${latencyMs} ms`;
  const share = publicRpcShare(chain.id);
  const pub = share ? `; public RPC (${config.publicRpc}, ${share.endpoints} endpoint(s)) used for ${share.items.toLocaleString('en-US')} of ${share.of.toLocaleString('en-US')} items` : '';
  const tail = `${endpoints} endpoint(s), ${indexed.toLocaleString('en-US')} contracts indexed${pub}`;
  const publicRpc = share ?? undefined;
  if (archive === true) return { status: 'ok', detail: `${summary}, archive ok; ${tail}`, data: { chainId: answered, head: block, latencyMs, archive, endpoints, indexed, publicRpc } };
  return {
    status: 'warn',
    detail: `${summary}; ${archive === false ? 'not an archive node: values at past blocks will fail' : `archive probe failed (${archiveNote})`}; ${tail}`,
    data: { chainId: answered, head: block, latencyMs, archive, endpoints, indexed, publicRpc },
  };
}

async function etherscanCheck(enabled: boolean, timeoutMs: number): Promise<Result> {
  const keys = { pro: config.etherscanProKey ? 1 : 0, free: config.etherscanKeys.length };
  if (!keys.pro && !keys.free) return { status: 'fail', detail: 'no Etherscan key configured (ETHERSCAN_PRO_API_KEY or ETHERSCAN_API_KEYS)', data: { keys } };
  if (!enabled) return { status: 'skip', detail: 'not checked: pass --etherscan (HTTP: {"etherscan": true}) to spend one call on it', data: { keys } };
  const t0 = Date.now();
  const r = await withTimeout(etherscan(1).call<string>({ module: 'proxy', action: 'eth_blockNumber' }, 0), timeoutMs, 'Etherscan');
  const latencyMs = Date.now() - t0;
  const head = typeof r?.result === 'string' && /^0x[0-9a-f]+$/i.test(r.result) ? Number(r.result) : null;
  if (head === null) return { status: 'fail', detail: `unexpected answer: ${redact(String(r?.result ?? r?.message ?? '')).slice(0, 120)}`, data: { keys, latencyMs } };
  return { status: 'ok', detail: `key accepted (Ethereum head ${head.toLocaleString('en-US')}, ${latencyMs} ms); ${keys.pro ? 'paid key' : 'no paid key'}, ${keys.free} free key(s)`, data: { keys, head, latencyMs } };
}

/** What a refused or unreachable Blockscout route means for the doctor: none of these is an outage of this install. */
const BLOCKSCOUT_STATUS: Record<string, CheckStatus> = { plan: 'skip', challenge: 'skip', key: 'warn', credits: 'warn', rate: 'warn' };

/**
 * What to do on a chain Blockscout cannot list: Sourcify's keyless listing where it serves the chain (every language;
 * `discover sourcify`), else queue known addresses by hand.
 */
function listInstead(chain: Chain): string {
  return chain.sourcify && sourcifyEnabled()
    ? ` (list it keylessly with: discover sourcify --chain ${chain.key}; or queue known addresses with discover addresses --chain ${chain.key} <file>)`
    : ` (queue known addresses there with discover addresses --chain ${chain.key} <file>)`;
}

async function blockscoutCheck(chain: Chain, timeoutMs: number): Promise<Result> {
  // The doctor is run by a person (CLI or the admin route): interactive, so the credit reserve does not stop it.
  const route = blockscoutRoute(chain.id, 'interactive');
  if (!route.available)
    return { status: BLOCKSCOUT_STATUS[route.kind ?? ''] ?? 'fail', detail: `${route.reason}${listInstead(chain)}`, data: { route: [], kind: route.kind } };
  const t0 = Date.now();
  try {
    const r = await withTimeout(blockscoutGet(chain.id, '/api/v2/stats', { timeoutMs, priority: 'interactive' }), timeoutMs + 1000, `Blockscout for ${chain.name}`);
    const latencyMs = Date.now() - t0;
    const data = { latencyMs, host: r.host, via: r.via, pro: r.via === 'pro', httpStatus: r.status };
    if (r.status !== 200 || !r.body || typeof r.body !== 'object') return { status: 'fail', detail: `${r.host} answered HTTP ${r.status}`, data };
    const blocks = Number((r.body as { total_blocks?: unknown }).total_blocks);
    const how = r.via === 'pro' ? 'PRO API' : 'public instance';
    return { status: 'ok', detail: `${r.host} reachable (${how}, ${latencyMs} ms${Number.isFinite(blocks) ? `, ${blocks.toLocaleString('en-US')} blocks` : ''})`, data };
  } catch (e) {
    if (!(e instanceof BlockscoutError)) throw e;
    const status = BLOCKSCOUT_STATUS[e.kind] ?? 'fail';
    const hint = e.kind === 'plan' || e.kind === 'challenge' ? listInstead(chain) : '';
    return { status, detail: `${errText(e)}${hint}`, data: { latencyMs: Date.now() - t0, kind: e.kind, httpStatus: e.status, via: e.via, host: e.host } };
  }
}

/** The Blockscout client after the per-chain checks: route per chain, plan refusals learned, PRO rate limit, credits. */
function blockscoutSummary(): Result {
  const s = blockscoutStatus();
  const n = (x: number) => x.toLocaleString('en-US');
  const routes = s.chains.map(
    (c) =>
      `${c.name}: ${c.available ? `${c.route.map((h) => (h.via === 'pro' ? 'PRO' : 'public')).join(' > ')}${c.confirmed ? '' : ' (plan not confirmed)'}` : c.kind === 'plan' ? 'needs a paid plan' : 'unreachable'}`,
  );
  const credits =
    s.credits.remaining === null
      ? s.key
        ? 'credits not seen yet (no PRO answer in this process)'
        : null
      : `about ${n(s.credits.remaining)} credits left${s.credits.stale ? ' (stale)' : ''}, reserve ${n(s.credits.reserve)} for interactive use`;
  const rate = s.key ? `PRO paced at ${s.pro.rps}/s${s.pro.rateLimit !== null ? ` (limit ${s.pro.rateLimit}/s)` : ''}` : null;
  const plans = s.chains.filter((c) => c.planBlocked).map((c) => c.name);
  const bgSpent = s.background.resumesInMs !== 0; // no room for one more background PRO call this hour
  const background = s.key ? `background work: about ${n(s.background.spentLastHour)} of ${n(s.background.budgetPerHour)} PRO credits this hour${bgSpent ? ' (spent)' : ''}` : null;
  const limited = s.endpoints.filter((e) => e.parkedMs > 0 || e.heldMs > 0).map((e) => `${e.endpoint} ${e.parkedMs > 0 ? 'rate-limited' : 'window spent or nearly'} for ${Math.ceil(Math.max(e.parkedMs, e.heldMs) / 1000)} s`);
  const detail = [
    `route ${s.mode}, ${s.key ? 'key set' : 'no key: public instances only'}`,
    rate,
    credits,
    background,
    plans.length ? `not in the key's plan: ${plans.join(', ')}` : null,
    routes.join('; '),
    limited.length ? `rate limits: ${limited.join(', ')}` : null,
    s.pro.offReason,
  ]
    .filter(Boolean)
    .join('; ');
  const status: CheckStatus = s.pro.offUntil || s.credits.usedUp || s.credits.belowReserve || (s.key && bgSpent) ? 'warn' : 'ok';
  return { status, detail, data: s as unknown as Record<string, unknown> };
}

async function defillamaCheck(timeoutMs: number): Promise<Result> {
  const t0 = Date.now();
  const { status, body } = await withTimeout(fetchJson('https://coins.llama.fi/prices/current/coingecko:ethereum', { timeoutMs }), timeoutMs + 1000, 'DefiLlama');
  const latencyMs = Date.now() - t0;
  const price = Number(body?.coins?.['coingecko:ethereum']?.price);
  if (status !== 200 || !Number.isFinite(price) || price <= 0) return { status: 'fail', detail: `coins.llama.fi answered HTTP ${status} without an ETH price`, data: { latencyMs, httpStatus: status } };
  return { status: 'ok', detail: `coins.llama.fi reachable (${latencyMs} ms, ETH $${price.toFixed(2)})`, data: { latencyMs, ethUsd: price } };
}

/* ------------------------------------------------------------------ the report */

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const local = [
    run('node', 'Node.js', nodeCheck),
    run('env', 'Environment', envCheck),
    run('sqlite', 'SQLite', () => sqliteCheck(opts.sqliteTimeoutMs ?? 120_000)),
    run('migrations', 'Migrations', migrationsCheck),
    run('wal', 'Write-ahead log', walCheck),
    run('disk', 'Disk space', diskCheck),
    run('data-dir', 'Data directory', dataDirCheck),
    run('jobs', 'Jobs', jobsCheck),
    run('background', 'Background work', backgroundCheck),
    run('features', 'Features', featuresCheck),
  ];
  // The checks features register (registerHealthCheck), with the local ones: one line each, in registration order.
  const registered = healthChecks().map((h) => run(h.id, h.label, () => registeredCheck(h, timeoutMs)));
  const chains = chainIds().map(getChain);
  const network = [
    ...chains.map((c) => run(`rpc:${c.id}`, `RPC ${c.name}`, () => rpcCheck(c, timeoutMs))),
    run('etherscan', 'Etherscan', () => etherscanCheck(!!opts.etherscan, timeoutMs)),
    ...chains.map((c) => run(`blockscout:${c.id}`, `Blockscout ${c.name}`, () => blockscoutCheck(c, timeoutMs))),
    run('defillama', 'DefiLlama', () => defillamaCheck(timeoutMs)),
    run('sourcify', 'Sourcify', () => sourcifyCheck()),
  ];
  const checks = await Promise.all([...local, ...registered, ...network]);
  // Ids stay unique: a registered id that is one of the doctor's own (features' are namespaced, so only a core
  // registration could be) is listed as registered:<id>.
  const own = new Set(['blockscout', ...checks.filter((_, i) => i < local.length || i >= local.length + registered.length).map((c) => c.id)]);
  for (const c of checks.slice(local.length, local.length + registered.length)) if (own.has(c.id)) c.id = `registered:${c.id}`;
  // After the per-chain Blockscout checks, so it shows what they learned (routes, plan refusals, credits).
  const at = checks.findIndex((c) => c.id === 'defillama');
  checks.splice(at < 0 ? checks.length : at, 0, await run('blockscout', 'Blockscout API', blockscoutSummary));
  const counts: Record<CheckStatus, number> = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) counts[c.status]++;
  return { ok: counts.fail === 0, generatedAt: new Date().toISOString(), counts, checks };
}

/** The report as aligned text for the terminal. */
export function formatDoctor(r: DoctorReport): string {
  const mark: Record<CheckStatus, string> = { ok: 'ok  ', warn: 'WARN', fail: 'FAIL', skip: 'skip' };
  const w = Math.max(...r.checks.map((c) => c.label.length));
  const lines = [`Blast Radius doctor, ${r.generatedAt}`, ''];
  for (const c of r.checks) lines.push(`  ${mark[c.status]}  ${c.label.padEnd(w)}  ${c.detail}${c.ms >= 50 ? `  (${c.ms} ms)` : ''}`);
  lines.push('', `${r.ok ? 'OK' : 'FAILED'}: ${r.counts.fail} failed, ${r.counts.warn} warning(s), ${r.counts.ok} ok, ${r.counts.skip} skipped`);
  return `${lines.join('\n')}\n`;
}
