/**
 * The native disassembler: `evm -d` of wjmelements/evm (William Morriss's EVM toolkit in C, public domain under the
 * Unlicense), built at EVM_COMMIT by scripts/build-evm.sh (`npm run evm:build`) into vendor/evm/bin/evm, or the build
 * BLAST_EVM_BIN names. disasmEvm runs it on one code; wherever it is missing or misbehaves, the caller's fallback (the
 * TypeScript port of `evm -d`, disasm.ts evmAsm) answers instead, with a warning that says why. See
 * docs/features/bytecode.md, "Disassembler: wjmelements/evm".
 *
 * The tool reads attacker-chosen bytecode, so it runs fenced in, as any external tool fed such input should:
 *  - never looked up on PATH (go-ethereum ships another program called `evm`): BLAST_EVM_BIN or the vendor build
 *    only, and only a binary that answers the probe (33ff) exactly as the pinned tool does. The answer is cached per
 *    binary (path, inode, size, times): a failed probe is asked again after a minute, a rebuilt binary at once;
 *  - execFile, no shell; the code goes to its stdin, never into argv, and only after the input check (hex, an even
 *    number of digits, at most 49,152 bytes);
 *  - a time limit (BLAST_EVM_TIMEOUT_MS, default 2000 ms, then SIGKILL: real codes take milliseconds, and the tool is
 *    quadratic in a long nested chain, so a hostile code holds a run slot that long at most, and only once: a code it
 *    ran out of time on goes straight to the port for an hour), at most 16 MB of output, an environment that holds
 *    only PATH (no keys, no tokens; the tool still runs as this user, so it is no sandbox), a fresh temporary directory
 *    as its working directory (removed after), and at most 4 runs at once, with at most 8 requests' runs waiting for a
 *    slot and none for longer than the time limit (past either, the port answers at once; the doctor's probe waits its
 *    turn regardless);
 *  - its output is used only when it passes evmOutputProblem: nothing but the bytes `evm -d` prints, well-formed
 *    statements (its grammar), and exactly the tokens the code holds (opcode names, PUSH constants, JUMPDEST labels),
 *    each as often as the code has it. That is a grammar plus a token count, not proof that the text is the tool's
 *    rendering of this code (the same tokens in another order or nesting pass too). What it is for: the pinned commit
 *    can print stray heap bytes after a statement it left without a terminating NUL (a hex PUSH constant printed on
 *    its own line, a statement of exactly 30, 60, 120, ... characters), which adds bytes or tokens the code does not
 *    hold; such output is refused.
 * Any failure (no binary, a probe mismatch, a timeout, a non-zero exit, oversized or refused output, every run slot
 * busy, a code it ran out of time on before) falls back.
 *
 * `problem` and the warnings reach HTTP clients (`problem` in GET /api/bytecode/stats and the doctor's report, a
 * warning as the disasm route's X-Disassembler-Note header), so they name a failure by its kind and the exit status or
 * signal alone ("it exited with status 1"), never by what the tool wrote on stderr: a message can name a local path in
 * more shapes than a scrub catches (the "Smith" of "/Users/John Smith" holds no slash). That goes to the local log
 * instead (logSaid: the server's, or a CLI's stderr), once per binary and failure, scrubbed all the same (excerpt():
 * its own path, its working directory and the repo root as <evm>, <cwd> and <repo>, then every other word that holds
 * a slash or a backslash as <path>). Of what it printed, they quote only the tokens evmOutputProblem names (no slash
 * or space in them); a wrong answer to the probe goes to the local log the same way. evmToolStatus().path has the full
 * path, for the CLI.
 */
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ROOT, redact } from '../../config.ts';
import { httpError } from '../../core/registry.ts';
import { log } from '../../util/log.ts';

/** The upstream commit scripts/build-evm.sh builds (test/evm-native.test.ts checks that the two agree). */
export const EVM_COMMIT = '4c832fe5b45e13eb2f978ffa5c6822b2a2e03057';
export const EVM_REPO = 'https://github.com/wjmelements/evm';
/** What the pinned tool prints for 33ff (CALLER, SELFDESTRUCT). go-ethereum's `evm` answers otherwise. */
export const EVM_PROBE: Readonly<{ input: string; output: string }> = Object.freeze({ input: '33ff', output: 'SELFDESTRUCT(CALLER)\n' });
/** The largest code disasmEvm takes: the initcode limit (EIP-3860), twice the runtime code limit. */
export const MAX_CODE_BYTES = 49_152;
export const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/**
 * How long one run may take by default (BLAST_EVM_TIMEOUT_MS overrides it). Real codes take milliseconds: the slowest
 * of 3,742 fuzzed codes (every opcode, random and code-like bytes up to the 49,152-byte maximum) took 137 ms. The tool
 * is quadratic in a nested chain, which a hostile code can be: 49,150 nested CALLDATALOAD (the longest name of a
 * one-argument opcode), the most it is given, took 4.6 s (as many ISZERO: 2.7 s, about 9 s on a loaded machine). The
 * code view (disasmCode) never passes more than 24,576 bytes, the runtime code limit: as many nested CALLDATALOAD took
 * 1.2 s, 3 to 5 s on a loaded machine (ISZERO: 0.7 s). Past the limit the run is killed and the port answers, so such a
 * code holds one of the 4 run slots this long at most, once an hour (slowCodes).
 */
export const DEFAULT_TIMEOUT_MS = 2000;
/** Where scripts/build-evm.sh puts the build: <repo>/vendor/evm/bin/evm (vendor/evm/.blast-commit names its commit). */
export const VENDOR_BIN = path.join(ROOT, 'vendor', 'evm', 'bin', 'evm');

export type EvmToolStatus = { available: boolean; path: string | null; commit: string | null; via: 'env' | 'vendor' | null; problem: string | null };
export type DisasmResult = { text: string; via: 'native' | 'port'; warning?: string };
/** A health check's answer (HealthResult in src/core/registry.ts, the ops doctor's line): status, a line for people, data without paths. */
export type EvmToolCheck = { status: 'ok' | 'warn' | 'skip'; detail: string; data: Omit<EvmToolStatus, 'path'> & { pinned: string } };

const MAX_RUNNING = 4;
/**
 * Runs that may wait for a slot: past that, a request's run is not queued and the port answers at once, so a burst of
 * hostile codes cannot grow the wait. The doctor's probe waits regardless (slot()).
 */
const MAX_WAITING = 2 * MAX_RUNNING;
const FAILED_PROBE_TTL_MS = 60_000;
/** evmToolStatus probes synchronously (it is a getter), so a binary that hangs blocks for at most this long. */
const SYNC_PROBE_MAX_MS = 2000;

/* ------------------------------------------------------------------ finding the binary */

/** Where the binary would be: its path, where that came from, and how messages name it (never by its path). */
export type EvmLocation = { path: string; via: 'env' | 'vendor'; label: string };

/**
 * BLAST_EVM_BIN (an absolute path, or one relative to the repo root: a bare name is never looked up on PATH), else
 * the vendor build.
 */
export function locateEvmBin(env: NodeJS.ProcessEnv = process.env, root: string = ROOT): EvmLocation {
  const set = env.BLAST_EVM_BIN?.trim();
  if (set) return { path: path.resolve(root, set), via: 'env', label: 'BLAST_EVM_BIN' };
  return { path: path.join(root, 'vendor', 'evm', 'bin', 'evm'), via: 'vendor', label: 'vendor/evm/bin/evm' };
}

/** The binary's identity (a rebuilt or replaced file is probed again), or why there is none to run. */
function identify(loc: EvmLocation): { key: string } | { problem: string; missing: boolean } {
  let st: fs.Stats;
  try {
    st = fs.statSync(loc.path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return {
        missing: true,
        problem: loc.via === 'vendor' ? 'not built: run npm run evm:build (needs git, make and a C compiler)' : 'BLAST_EVM_BIN names a file that does not exist',
      };
    return { missing: false, problem: `${loc.label} cannot be read (${code ?? 'error'})` };
  }
  if (!st.isFile()) return { missing: false, problem: `${loc.label} is not a file` };
  try {
    fs.accessSync(loc.path, fs.constants.X_OK);
  } catch {
    return { missing: false, problem: `${loc.label} is not executable` };
  }
  return { key: [loc.path, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join('\u0000') };
}

/** The commit recorded next to the build (<dir>/../.blast-commit, as scripts/build-evm.sh writes it), or null. */
function recordedCommit(bin: string): string | null {
  try {
    const s = fs.readFileSync(path.join(path.dirname(path.dirname(bin)), '.blast-commit'), 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(s) ? s : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ running it */

/** Only PATH: the tool needs nothing else, and the process environment holds API keys and tokens. */
const childEnv = (): NodeJS.ProcessEnv => (process.env.PATH ? { PATH: process.env.PATH } : {});

/** BLAST_EVM_TIMEOUT_MS, else 2000 (whole milliseconds from 1 to 600000; anything else is the default). */
function timeoutOf(opts?: { timeoutMs?: number }): number {
  const v = opts?.timeoutMs ?? Number(process.env.BLAST_EVM_TIMEOUT_MS?.trim() || NaN);
  return Number.isFinite(v) && v >= 1 && v <= 600_000 ? Math.round(v) : DEFAULT_TIMEOUT_MS;
}

/** Local paths a message from the tool may name, each with what replaces it, longest first. */
type LocalPaths = [string, string][];

/**
 * What the tool's messages are scrubbed of: its own path (a loader error or a crash names its argv[0], which execFile
 * sets to the absolute path) as <evm>, its temporary working directory as <cwd>, and the repo root as <repo>; each as
 * given and as resolved (macOS's temporary directory is /var/..., which the tool sees as /private/var/...), spelled
 * as its UTF-8 bytes read as latin1, as excerpt() reads the output. Call it while `cwd` exists.
 */
function localPaths(bin: string, cwd: string | null): LocalPaths {
  const out: LocalPaths = [];
  const add = (p: string | null, as: string) => {
    if (!p) return;
    let real: string | null = null;
    try {
      real = fs.realpathSync(p);
    } catch {
      // missing (or gone): the path as given is still scrubbed
    }
    for (const v of new Set([p, real]))
      if (v && v !== path.parse(v).root) out.push([Buffer.from(v, 'utf8').toString('latin1'), as]);
  };
  add(bin, '<evm>');
  add(cwd, '<cwd>');
  add(ROOT, '<repo>');
  return out.sort((a, b) => b[0].length - a[0].length);
}

/** How much of what the tool wrote excerpt() reads: the start says why, and a long stderr is never scanned whole. */
const EXCERPT_INPUT = 4096;
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Where a local path ends: a slash, a separator or the end, so a repo root of /app is not the start of /application. */
const PATH_END = /(?=$|[\/\\\s'"`()[\]{},;:=|])/.source;
/**
 * A word that holds a slash or a backslash: ASCII spaces, quotes, brackets and ,;=| end a word; ':' does not, so a URL
 * is one word.
 */
const SLASH_WORD = /[^ \t\n\r\f\v'"`()[\]{},;=|]*[\/\\][^ \t\n\r\f\v'"`()[\]{},;=|]*/g;
/** Such a word may stay when it is under <evm>, <cwd> or <repo> (and does not climb out with ..), or a URL with a host. */
const keepWord = (w: string): boolean =>
  (/^<(?:evm|cwd|repo)>(?:\/|$)/.test(w) && !/(?:^|\/)\.\.(?:\/|$)/.test(w)) || (/^[a-z][a-z0-9+.-]*:\/\/[^\/\\]/i.test(w) && !/^file:/i.test(w));

/**
 * A short, printable excerpt of what a misbehaving binary wrote (for the local log, logSaid, and a wrong answer to the
 * probe; never raw bytes), from its first EXCERPT_INPUT bytes: the local paths are replaced first, where they end
 * (above), before redact() (which could change how a path is spelled); then every other word that holds a slash or a
 * backslash becomes <path> (a library a loader names, a file: URL, a relative or a Windows path), so '<repo>/vendor/...'
 * and 'https://host/...' stay, path and all; and only printable ASCII is kept. A word is split on ASCII spaces only: a
 * byte of a UTF-8 name read as latin1 (a curly quote, a no-break space) stays inside its word. So a path with a space in
 * it loses only its pieces that hold a slash ('/Users/John Smith' becomes '<path> Smith'): what the tool wrote on stderr
 * goes to the local log, not to HTTP clients.
 */
const excerpt = (b: Buffer | string | null | undefined, paths: LocalPaths, max = 80): string => {
  let s = Buffer.isBuffer(b) ? b.subarray(0, EXCERPT_INPUT).toString('latin1') : String(b ?? '').slice(0, EXCERPT_INPUT);
  for (const [p, as] of paths) s = s.replace(new RegExp(reEscape(p) + PATH_END, 'g'), () => as);
  s = s.replace(SLASH_WORD, (w) => (keepWord(w) ? w : '<path>'));
  s = redact(s)
    .replace(/[^\x20-\x7e]+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max)}...` : s;
};

/**
 * A run's result; `paths` (what its messages are scrubbed of) comes with the output, for the probe's judgement.
 * `busy`: never run, every slot stayed busy (which says nothing about the binary). `said`: what it wrote on stderr
 * when it exited non-zero or was killed (excerpt()), for the local log only (logSaid), never in `why`.
 */
type Outcome = { ok: true; stdout: Buffer; paths: LocalPaths } | { ok: false; why: string; busy?: boolean; said?: string };

const saidLogged = new Set<string>();
/**
 * Log what a failing binary wrote on stderr (`said`) after `what` (how it failed, as `problem` or the warning says
 * it): once per binary (its identity, `binKey`) and failure, so the codes it fails on cannot flood the log.
 */
function logSaid(binKey: string, what: string, said: string | undefined, verb = 'it wrote on stderr'): void {
  if (!said) return;
  const k = `${binKey}\u0000${what}`;
  if (saidLogged.has(k)) return;
  saidLogged.add(k);
  log.warn(`bytecode: ${what}; ${verb}: ${said}`);
}

let running = 0;
const waiting: (() => void)[] = [];
/**
 * Run fn in one of the MAX_RUNNING slots: at once when one is free, else after waiting in turn until `deadline` at
 * most. A run with a deadline (a request's) waits only while fewer than MAX_WAITING do; one without (the doctor's
 * probe, one per binary) waits however many do: refused, it would leave evmToolCheck to probe synchronously, holding
 * the event loop. null when no slot was granted (fn never ran).
 */
async function slot<T>(fn: () => Promise<T>, deadline = Infinity): Promise<T | null> {
  if (running < MAX_RUNNING) running++;
  else {
    if ((Number.isFinite(deadline) && waiting.length >= MAX_WAITING) || Date.now() >= deadline) return null;
    // the finishing run hands its slot over
    const granted = await new Promise<boolean>((resolve) => {
      const grant = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = Number.isFinite(deadline)
        ? setTimeout(() => {
            const i = waiting.indexOf(grant);
            if (i >= 0) waiting.splice(i, 1);
            resolve(false);
          }, deadline - Date.now())
        : undefined;
      waiting.push(grant);
    });
    if (!granted) return null;
  }
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/*
 * Codes the tool ran out of time on (sha256 of the binary's identity and the hex -> when, and the limit it had): for
 * an hour the port answers them at once, unless a request gives the tool more time (or the binary is rebuilt). So a
 * hostile code costs one run of the time limit, not one per request (the code view does not cache the native tool's
 * output; it keeps only the port's texts). At most SLOW_MAX are kept, the oldest go first.
 */
const slowCodes = new Map<string, { at: number; timeoutMs: number }>();
const SLOW_TTL_MS = 3_600_000;
const SLOW_MAX = 1000;
const codeKey = (binKey: string, hex: string): string => crypto.createHash('sha256').update(`${binKey}\u0000${hex}`).digest('hex');

function slowWhy(key: string, timeoutMs: number): string | null {
  const s = slowCodes.get(key);
  if (!s) return null;
  if (Date.now() - s.at >= SLOW_TTL_MS) {
    slowCodes.delete(key);
    return null;
  }
  return timeoutMs > s.timeoutMs ? null : `it did not finish within ${s.timeoutMs} ms on this code before (not run on it again for an hour)`;
}

function rememberSlow(key: string, timeoutMs: number): void {
  slowCodes.delete(key);
  slowCodes.set(key, { at: Date.now(), timeoutMs });
  while (slowCodes.size > SLOW_MAX) slowCodes.delete(slowCodes.keys().next().value as string);
}

/**
 * One run of `<bin> -d` with `input` on stdin, fenced as described at the top. Never throws. It waits for a slot until
 * `deadline` at most. With `slowKey` (codeKey), a kill at the time limit is remembered (slowCodes) before the slot is
 * handed on, and a run of a code remembered meanwhile, while it waited, is called off once it gets its slot.
 */
function runTool(bin: string, input: string, timeoutMs: number, opts: { deadline?: number; slowKey?: string } = {}): Promise<Outcome> {
  const ran = slot(async (): Promise<Outcome> => {
    const slow = opts.slowKey ? slowWhy(opts.slowKey, timeoutMs) : null;
    if (slow) return { ok: false, why: slow };
    let cwd: string | null = null;
    try {
      cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'blast-evm-'));
      const dir = cwd;
      const paths = localPaths(bin, dir);
      return await new Promise<Outcome>((resolve) => {
        const child = execFile(
          bin,
          ['-d'],
          { cwd: dir, env: childEnv(), timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES, encoding: 'buffer', windowsHide: true, shell: false },
          (err, stdout, stderr) => {
            if (!err) return resolve({ ok: true, stdout, paths });
            const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: string | number | null };
            if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ ok: false, why: `it printed more than ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB (stopped)` });
            if (e.killed && e.signal === 'SIGKILL') {
              if (opts.slowKey) rememberSlow(opts.slowKey, timeoutMs);
              return resolve({ ok: false, why: `it did not finish within ${timeoutMs} ms (killed)` });
            }
            if (typeof e.code === 'string') return resolve({ ok: false, why: `it could not be started (${e.code})` });
            const said = excerpt(stderr, paths);
            if (typeof e.code === 'number') return resolve({ ok: false, why: `it exited with status ${e.code}`, said });
            resolve({ ok: false, why: `it was killed by ${e.signal ?? 'a signal'}`, said });
          },
        );
        // A tool that exits before reading all of its input closes the pipe (EPIPE): its exit status says what happened.
        child.stdin?.on('error', () => {});
        child.stdin?.end(input);
      });
    } catch (e) {
      return { ok: false, why: `it could not be started (${(e as NodeJS.ErrnoException).code ?? 'error'})` };
    } finally {
      if (cwd) await fsp.rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }, opts.deadline);
  return ran.then((r) => r ?? { ok: false, why: `every one of its ${MAX_RUNNING} run slots was busy`, busy: true });
}

/* ------------------------------------------------------------------ the probe */

type Probe = { ok: boolean; problem: string | null; at: number };
const probes = new Map<string, Probe>();
const probing = new Map<string, Promise<Probe>>();

function judgeProbe(loc: EvmLocation, key: string, r: Outcome): Probe {
  const at = Date.now();
  if (!r.ok) {
    const problem = `${loc.label} failed the probe: ${r.why}`;
    logSaid(key, problem, r.said);
    return { ok: false, problem, at };
  }
  const got = r.stdout.toString('latin1');
  if (got === EVM_PROBE.output) return { ok: true, problem: null, at };
  // What it answered is the binary's own stdout: the local log has it, scrubbed; HTTP answers name the mismatch only.
  const problem = `${loc.label} is not wjmelements/evm: it answered the probe (${EVM_PROBE.input}) with something other than "${EVM_PROBE.output.trim()}" (go-ethereum's evm is another program)`;
  logSaid(key, problem, excerpt(got, r.paths, 60), 'it printed');
  return { ok: false, problem, at };
}

const fresh = (p: Probe | undefined): Probe | undefined => (p && (p.ok || Date.now() - p.at < FAILED_PROBE_TTL_MS) ? p : undefined);

function probeAsync(loc: EvmLocation, key: string, timeoutMs: number, deadline = Infinity): Promise<Probe> {
  const known = fresh(probes.get(key));
  if (known) return Promise.resolve(known);
  // Requests' probes (each with its deadline) and the doctor's (none) are not shared: a request must not wait out the
  // doctor's turn past its own time limit, and the doctor must not take a request's busy answer (evmToolCheck would
  // then probe synchronously, holding the event loop).
  const pk = `${Number.isFinite(deadline) ? 'request' : 'doctor'}\u0000${key}`;
  let p = probing.get(pk);
  if (!p) {
    p = runTool(loc.path, EVM_PROBE.input, timeoutMs, { deadline })
      .then((r) => {
        // a probe that never ran (every slot busy) says nothing about the binary: not kept, asked again next time
        if (!r.ok && r.busy) return { ok: false, problem: r.why, at: Date.now() };
        const probe = judgeProbe(loc, key, r);
        probes.set(key, probe);
        return probe;
      })
      .finally(() => probing.delete(pk));
    probing.set(pk, p);
  }
  return p;
}

function probeSync(loc: EvmLocation, key: string): Probe {
  const known = fresh(probes.get(key));
  if (known) return known;
  const timeoutMs = Math.min(timeoutOf(), SYNC_PROBE_MAX_MS);
  let cwd: string | null = null;
  let r: Outcome;
  try {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-evm-'));
    const paths = localPaths(loc.path, cwd);
    const out = spawnSync(loc.path, ['-d'], {
      input: EVM_PROBE.input,
      cwd,
      env: childEnv(),
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
      shell: false,
    });
    const code = (out.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ETIMEDOUT') r = { ok: false, why: `it did not finish within ${timeoutMs} ms (killed)` };
    else if (code === 'ENOBUFS') r = { ok: false, why: `it printed more than ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB (stopped)` };
    else if (out.error) r = { ok: false, why: `it could not be started (${code ?? 'error'})` };
    else if (out.status !== 0)
      r = { ok: false, why: out.status === null ? `it was killed by ${out.signal ?? 'a signal'}` : `it exited with status ${out.status}`, said: excerpt(out.stderr, paths) };
    else r = { ok: true, stdout: out.stdout, paths };
  } catch (e) {
    r = { ok: false, why: `it could not be started (${(e as NodeJS.ErrnoException).code ?? 'error'})` };
  } finally {
    if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
  }
  const probe = judgeProbe(loc, key, r);
  probes.set(key, probe);
  return probe;
}

/* ------------------------------------------------------------------ checking what it printed */

/** The pinned tool's opcode names (include/ops.h at EVM_COMMIT): SHA3 for 0x20, CLZ for 0x1e, ASSERT_0x.. unassigned. */
const NAMES: string[] = Array.from({ length: 256 }, (_, op) => `ASSERT_0x${op.toString(16).padStart(2, '0')}`);
{
  const at = (from: number, names: string) => names.split(' ').forEach((n, i) => (NAMES[from + i] = n));
  at(0x00, 'STOP ADD MUL SUB DIV SDIV MOD SMOD ADDMOD MULMOD EXP SIGNEXTEND');
  at(0x10, 'LT GT SLT SGT EQ ISZERO AND OR XOR NOT BYTE SHL SHR SAR CLZ');
  at(0x20, 'SHA3');
  at(0x30, 'ADDRESS BALANCE ORIGIN CALLER CALLVALUE CALLDATALOAD CALLDATASIZE CALLDATACOPY CODESIZE CODECOPY GASPRICE EXTCODESIZE EXTCODECOPY RETURNDATASIZE RETURNDATACOPY EXTCODEHASH');
  at(0x40, 'BLOCKHASH COINBASE TIMESTAMP NUMBER PREVRANDAO GASLIMIT CHAINID SELFBALANCE BASEFEE BLOBHASH BLOBBASEFEE');
  at(0x50, 'POP MLOAD MSTORE MSTORE8 SLOAD SSTORE JUMP JUMPI PC MSIZE GAS JUMPDEST TLOAD TSTORE MCOPY PUSH0');
  for (let n = 1; n <= 32; n++) NAMES[0x5f + n] = `PUSH${n}`;
  for (let n = 1; n <= 16; n++) {
    NAMES[0x7f + n] = `DUP${n}`;
    NAMES[0x8f + n] = `SWAP${n}`;
  }
  at(0xa0, 'LOG0 LOG1 LOG2 LOG3 LOG4');
  at(0xf0, 'CREATE CALL CALLCODE RETURN DELEGATECALL CREATE2');
  at(0xfa, 'STATICCALL');
  at(0xfd, 'REVERT INVALID SELFDESTRUCT');
}

/**
 * Every token `evm -d` prints for this code, with how often: one per instruction. An opcode's name; a JUMPDEST's
 * label ("<pc>:"); a PUSH1-3 whose first byte is there and not zero in decimal, any other PUSH as 0x-hex of its full
 * width (a PUSH cut off by the end of the code reads zero bytes, as the EVM does).
 */
function expectedTokens(code: Buffer): Map<string, number> {
  const m = new Map<string, number>();
  const add = (t: string) => m.set(t, (m.get(t) ?? 0) + 1);
  for (let pc = 0; pc < code.length; ) {
    const op = code[pc];
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      const data = code.subarray(pc + 1, pc + 1 + n);
      if (n <= 3 && data.length && data[0]) {
        let v = 0;
        for (let i = 0; i < n; i++) v = v * 256 + (data[i] ?? 0);
        add(String(v));
      } else add(`0x${data.toString('hex')}${'00'.repeat(n - data.length)}`);
      pc += 1 + n;
    } else {
      add(op === 0x5b ? `${pc}:` : NAMES[op]);
      pc++;
    }
  }
  return m;
}

const isUpper = (c: number) => c >= 65 && c <= 90;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isLowerHex = (c: number) => isDigit(c) || (c >= 97 && c <= 102);

/**
 * Why `text` cannot be `evm -d`'s rendering of `code`, or null when it passes. It checks the grammar (only the bytes
 * the tool prints; statements, one per line, that are atoms (a name, a label, a decimal or hex constant) or a name
 * followed by its arguments in parentheses) and the tokens: exactly those of the code's instructions, each as many
 * times as the code holds it (expectedTokens). It does not check their order or nesting, so it is no proof that the
 * text is the tool's rendering: `ADD(1,2)`, or `2`, `1` and `ADD` on lines of their own, pass for 6001600201 as well
 * as `ADD(2,1)`. What it refuses is what the pinned commit's unterminated statements print: bytes it never prints,
 * and tokens the code does not hold (stray digits glued to a constant). Iterative: a long chain of nested statements
 * must not exhaust the stack.
 */
export function evmOutputProblem(text: string, code: Buffer): string | null {
  const bad = text.search(/[^0-9A-Za-z_(),:\n]/);
  if (bad >= 0) return `byte 0x${text.charCodeAt(bad).toString(16).padStart(2, '0')} at offset ${bad}, which evm -d never prints`;
  if (text && !text.endsWith('\n')) return 'its last line is not terminated';
  const want = expectedTokens(code);
  const seen = new Map<string, number>();
  let lineNo = 0;
  for (const line of text ? text.slice(0, -1).split('\n') : []) {
    lineNo++;
    let i = 0;
    let depth = 0;
    let atom = true;
    while (i < line.length) {
      const c = line.charCodeAt(i);
      if (atom) {
        const start = i;
        let name = false;
        if (c === 48 && line.charCodeAt(i + 1) === 120) {
          i += 2;
          while (isLowerHex(line.charCodeAt(i)) && isLowerHex(line.charCodeAt(i + 1))) i += 2;
          if (i === start + 2 || i - start > 66) return `line ${lineNo}: a malformed PUSH constant`;
        } else if (isDigit(c)) {
          while (isDigit(line.charCodeAt(i))) i++;
          if (line.charCodeAt(i) === 58) i++; // a label, "<pc>:"
        } else if (isUpper(c)) {
          while (isUpper(line.charCodeAt(i)) || isDigit(line.charCodeAt(i))) i++;
          if (line.startsWith('_0x', i) && isLowerHex(line.charCodeAt(i + 3)) && isLowerHex(line.charCodeAt(i + 4))) i += 5;
          name = true;
        } else return `line ${lineNo}: unexpected "${line[i]}" at column ${i + 1}`;
        const tok = line.slice(start, i);
        seen.set(tok, (seen.get(tok) ?? 0) + 1);
        if (name && line.charCodeAt(i) === 40) {
          depth++;
          i++;
        } else atom = false;
      } else if (c === 44 && depth) {
        atom = true;
        i++;
      } else if (c === 41 && depth) {
        depth--;
        i++;
      } else return `line ${lineNo}: unexpected "${line[i]}" at column ${i + 1}`;
    }
    if (atom || depth) return `line ${lineNo}: an incomplete statement`;
  }
  for (const [tok, n] of seen) if (want.get(tok) !== n) return `"${tok.length > 40 ? `${tok.slice(0, 40)}...` : tok}" ${want.has(tok) ? `${n} times, the code has it ${want.get(tok)} times` : 'is not in the code'}`;
  for (const [tok, n] of want) if (!seen.has(tok)) return `"${tok.length > 40 ? `${tok.slice(0, 40)}...` : tok}" (${n} in the code) is missing`;
  return null;
}

/* ------------------------------------------------------------------ the API */

/** The code as lowercase hex without 0x, or a 400. */
function normalize(codeHex: unknown): string {
  if (typeof codeHex !== 'string') throw httpError(400, 'code must be a hex string');
  const s = /^0x/i.test(codeHex) ? codeHex.slice(2) : codeHex;
  if (!/^[0-9a-fA-F]*$/.test(s)) throw httpError(400, 'code must be hex (0-9, a-f), with or without 0x');
  if (s.length % 2) throw httpError(400, 'code must have an even number of hex digits (whole bytes)');
  if (s.length / 2 > MAX_CODE_BYTES) throw httpError(400, `code is ${(s.length / 2).toLocaleString('en-US')} bytes; at most ${MAX_CODE_BYTES.toLocaleString('en-US')} are disassembled`);
  return s.toLowerCase();
}

/**
 * `evm -d` of one code: by the pinned native tool where it is installed and answers the probe, else by `fallback`
 * (disasm.ts evmAsm, the TypeScript port, or a run of it in a worker as decompile-run.ts disasmCode does), which gets
 * the same input the tool would (lowercase hex, no 0x). The tool gets the time limit for the run (and, on first use,
 * as much for the probe), after a wait for a run slot of the time limit at most; only then does the fallback start.
 * What the fallback throws with a status (a busy server, its own time limit) is thrown on, with the same status and
 * headers and why the tool was not used added to its message (that time was spent first).
 * Throws a 400 (httpError) for input that is not hex, not whole bytes or over MAX_CODE_BYTES; never for a tool
 * failure, which is reported in `warning`.
 */
export async function disasmEvm(codeHex: string, fallback: (hex: string) => string | Promise<string>, opts?: { timeoutMs?: number }): Promise<DisasmResult> {
  const hex = normalize(codeHex);
  const port = async (why: string): Promise<DisasmResult> => {
    let text: string;
    try {
      text = await fallback(hex);
    } catch (e) {
      const err = e as Error & { status?: unknown; headers?: Record<string, string>; details?: Record<string, unknown> };
      if (typeof err?.status !== 'number') throw e;
      throw httpError(err.status, `${err.message} (wjmelements/evm not used: ${why})`, err.headers, err.details);
    }
    return { text, via: 'port', warning: `wjmelements/evm not used: ${why}; disassembled by the TypeScript port` };
  };
  const loc = locateEvmBin();
  const id = identify(loc);
  if ('problem' in id) return port(id.problem);
  const timeoutMs = timeoutOf(opts);
  // one wait for the probe's slot and the run's, of the time limit at most: past it the port answers
  const deadline = Date.now() + timeoutMs;
  const probe = await probeAsync(loc, id.key, timeoutMs, deadline);
  if (!probe.ok) return port(probe.problem ?? 'the probe failed');
  const key = codeKey(id.key, hex);
  const slow = slowWhy(key, timeoutMs);
  if (slow) return port(slow);
  const r = await runTool(loc.path, hex, timeoutMs, { deadline, slowKey: key });
  if (!r.ok) {
    logSaid(id.key, `wjmelements/evm (${loc.label}) not used: ${r.why}`, r.said);
    return port(r.why);
  }
  const text = r.stdout.toString('latin1');
  const problem = evmOutputProblem(text, Buffer.from(hex, 'hex'));
  if (problem) return port(`its output does not match the code (${problem})`);
  return { text, via: 'native' };
}

/**
 * Which binary would run and whether it answers the probe (probing it now, synchronously, unless an answer is
 * cached). `via` and `path` are null when nothing is configured or built; `commit` is the one recorded next to the
 * build (vendor/evm/.blast-commit), null when none is.
 */
export function evmToolStatus(): EvmToolStatus {
  const loc = locateEvmBin();
  const id = identify(loc);
  if ('problem' in id) {
    const none = id.missing && loc.via === 'vendor';
    return { available: false, path: none ? null : loc.path, commit: null, via: none ? null : loc.via, problem: id.problem };
  }
  const probe = probeSync(loc, id.key);
  return { available: probe.ok, path: loc.path, commit: recordedCommit(loc.path), via: loc.via, problem: probe.ok ? null : probe.problem };
}

/** evmToolStatus without the local path, for HTTP answers and the doctor's data (paths stay on this machine). */
export function evmToolPublicStatus(s: EvmToolStatus = evmToolStatus()): Omit<EvmToolStatus, 'path'> & { pinned: string; engine: 'native' | 'port' } {
  return { available: s.available, via: s.via, commit: s.commit, problem: s.problem, pinned: EVM_COMMIT, engine: s.available ? 'native' : 'port' };
}

/** One line for people (the `bytecode disasm` CLI's stderr line): which disassembler runs. */
export function evmToolSummary(s: EvmToolStatus = evmToolStatus()): string {
  if (!s.available) return `the TypeScript port of evm -d (wjmelements/evm: ${s.problem ?? 'not available'})`;
  const where = s.via === 'env' ? 'BLAST_EVM_BIN' : 'vendor/evm/bin/evm';
  return `wjmelements/evm ${s.commit ? s.commit.slice(0, 12) : '(commit not recorded)'} (${where})`;
}

/**
 * The doctor check for the disassembler (a HealthResult, src/core/registry.ts): ok when the pinned build
 * answers; skip when none is built (the port covers it); warn when BLAST_EVM_BIN or the build does not answer the
 * probe, or the build is of another commit than the pin.
 */
export function evmToolCheck(s: EvmToolStatus = evmToolStatus()): EvmToolCheck {
  const data = { available: s.available, via: s.via, commit: s.commit, problem: s.problem, pinned: EVM_COMMIT };
  if (!s.available) {
    const status = s.via === null ? 'skip' : 'warn';
    return { status, detail: `${s.problem}; the TypeScript port disassembles instead`, data };
  }
  const where = s.via === 'env' ? 'BLAST_EVM_BIN' : 'vendor/evm/bin/evm';
  if (s.commit && s.commit !== EVM_COMMIT)
    return { status: 'warn', detail: `${where} was built from ${s.commit.slice(0, 12)}, the pin is ${EVM_COMMIT.slice(0, 12)}: run npm run evm:build`, data };
  return { status: 'ok', detail: `wjmelements/evm ${s.commit ? s.commit.slice(0, 12) : '(commit not recorded)'} at ${where} answers the probe: disassembly runs natively`, data };
}

/**
 * evmToolCheck after an asynchronous probe: the bytecode feature's doctor line (health check bytecode:disassembler).
 * evmToolStatus probes synchronously when nothing is cached; probing first through disasmEvm's own path (cached the
 * same way, BLAST_EVM_TIMEOUT_MS) keeps a binary that is slow to answer from blocking the event loop while the doctor's
 * other checks run, and lets the doctor's time limit apply.
 */
export async function evmToolCheckAsync(): Promise<EvmToolCheck> {
  const loc = locateEvmBin();
  const id = identify(loc);
  if (!('problem' in id)) await probeAsync(loc, id.key, timeoutOf());
  return evmToolCheck();
}
