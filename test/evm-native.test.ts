/**
 * bytecode feature, the native disassembler (src/features/bytecode/evm-native.ts): wjmelements/evm's `evm -d` run as
 * a fenced subprocess, with the TypeScript port as the fallback.
 *
 * Most tests run copies of test/fixtures/evm-native/fake-evm.js (a stand-in that answers the probe, then misbehaves
 * on cue), so they need no compiler. The last ones run the real build (vendor/evm/bin/evm, `npm run evm:build`; CI
 * builds it) on the snapshot-like codes of test/fixtures/evm-native/codes.json (written by scripts/evm-fixtures.ts),
 * and are skipped, saying so, where it is not built; the TypeScript port is checked against the same outputs where
 * this copy has it.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
// 30 s per run: the fake is a node script, which a loaded machine starts slowly; the tests of the limit set their own.
const env = prepareEnv({ features: 'bytecode', featuresDir, env: { BLAST_EVM_BIN: '', BLAST_EVM_TIMEOUT_MS: '30000' } });
after(env.cleanup);

const native = await import('../src/features/bytecode/evm-native.ts');
const { logSink } = await import('../src/util/log.ts');

type Run = { name: string; argv: string[]; envNames: string[]; path: string | null; cwd: string; ppid: number; stdin: string; at: number };
type Fixture = { name: string; origin: string; code: string; expected?: string };
type Fixtures = { about: string; commit: string; codes: Fixture[]; unterminated: (Fixture & { why: string })[] };

const FAKE = path.join(REPO, 'test', 'fixtures', 'evm-native', 'fake-evm.js');
const fixtures = (): Fixtures => JSON.parse(fs.readFileSync(path.join(REPO, 'test', 'fixtures', 'evm-native', 'codes.json'), 'utf8'));
const bytes = (hex: string) => Buffer.from(hex.replace(/^0x/, ''), 'hex');

// Copies of the fake, each 0755 (a patch or a checkout can drop the fixture's own mode), started by this very node
// (its shebang names process.execPath: no PATH lookup, no version manager's shim in between). The main one sits in a
// directory whose name a shell would split and expand: it only runs when it is started as named, without a shell.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blast-evm-test-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const install = (dir: string, name: string, mode = 0o755): string => {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  const script = fs.readFileSync(FAKE, 'utf8');
  fs.writeFileSync(p, /^\S+$/.test(process.execPath) ? script.replace(/^#!.*\n/, `#!${process.execPath}\n`) : script);
  fs.chmodSync(p, mode);
  return p;
};
const odd = path.join(tmp, `dir with spaces;$(touch pwned)&|'"`);
const fake = install(odd, 'evm');
const geth = install(tmp, 'geth-evm');
const hang = install(tmp, 'hang-evm');
const runsIn = (dir: string): Run[] => {
  const f = path.join(dir, 'runs.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Run) : [];
};
const realTmp = fs.realpathSync(os.tmpdir());

/** Run fn with these environment variables, then put them back. */
async function withEnv(vars: Record<string, string | undefined>, fn: () => unknown): Promise<void> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
  for (const [k, v] of Object.entries(vars)) set(k, v);
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) set(k, v);
  }
}
const port = (hex: string) => `PORT ${hex}\n`;

test('the pin: scripts/build-evm.sh, npm run evm:build, the fixtures and the module name one commit; vendor/ stays out of git and the image', () => {
  const script = fs.readFileSync(path.join(REPO, 'scripts', 'build-evm.sh'), 'utf8');
  assert.equal(script.match(/^EVM_COMMIT=([0-9a-f]{40})$/m)?.[1], native.EVM_COMMIT);
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.match(script, /^set -eu$/m);
  assert.equal(JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts['evm:build'], 'sh scripts/build-evm.sh');
  assert.equal(fixtures().commit, native.EVM_COMMIT);
  assert.match(fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8'), /^vendor\/$/m);
  assert.match(fs.readFileSync(path.join(REPO, '.dockerignore'), 'utf8'), /^vendor\/$/m);
  assert.equal(native.VENDOR_BIN, path.join(REPO, 'vendor', 'evm', 'bin', 'evm'));
  // The image: the binary BLAST_EVM_BIN names, and the evm stage's .blast-commit two directories up from it, where the
  // status reads the commit (as in vendor/evm).
  const docker = fs.readFileSync(path.join(REPO, 'Dockerfile'), 'utf8');
  const bin = docker.match(/^ENV BLAST_EVM_BIN=(\/\S+)$/m)?.[1] ?? '';
  const re = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  assert.match(docker, new RegExp(`^COPY --from=evm --chown=root:root --chmod=0755 /build/vendor/evm/bin/evm ${re(bin)}$`, 'm'));
  assert.match(docker, new RegExp(`^COPY --from=evm --chown=root:root --chmod=0644 /build/vendor/evm/\\.blast-commit ${re(path.posix.join(path.posix.dirname(path.posix.dirname(bin)), '.blast-commit'))}$`, 'm'));
  assert.equal(native.DEFAULT_TIMEOUT_MS, 2000);
  assert.match(fs.readFileSync(path.join(REPO, '.env.example'), 'utf8'), /^# BLAST_EVM_TIMEOUT_MS=2000$/m);
});

test("scripts/build-evm.sh leaves bin/evm and .blast-commit alone in vendor/evm: a current build that still holds its checkout is pruned without a fetch, then a run is a no-op; a killed run's leftovers are swept (a live run's are not) and its previous build put back", () => {
  // A copy of the script in a repo of its own, with a vendor/evm as the script made it before it pruned: the pinned
  // stamp, a binary that answers the probe (a shell stand-in) and upstream's checkout around it, CLAUDE.md included.
  const repo = path.join(tmp, 'build-repo');
  const script = path.join(repo, 'scripts', 'build-evm.sh');
  const dest = path.join(repo, 'vendor', 'evm');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'scripts', 'build-evm.sh'), script);
  for (const d of ['bin/evm.dSYM', '.git', 'src', 'secp256k1/src']) fs.mkdirSync(path.join(dest, d), { recursive: true });
  for (const f of ['CLAUDE.md', 'README.md', 'Makefile', 'src/evm.c']) fs.writeFileSync(path.join(dest, f), 'upstream\n');
  fs.writeFileSync(path.join(dest, 'bin', 'evm'), "#!/bin/sh\ncat >/dev/null\nprintf 'SELFDESTRUCT(CALLER)\\n'\n", { mode: 0o700 });
  fs.writeFileSync(path.join(dest, '.blast-commit'), `${native.EVM_COMMIT}\n`);
  // What a build killed outright leaves next to it: named after its pid, which no process has any more (that of a
  // shell that has exited); and one an older script named without a pid.
  const dead = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim();
  assert.match(dead, /^\d+$/);
  const killed = (d: string) => {
    fs.mkdirSync(path.join(repo, 'vendor', d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'vendor', d, 'src', 'CLAUDE.md'), 'upstream\n');
  };
  killed(`.evm-build.${dead}.KILLED`);
  killed('.evm-build.KILLED');
  const run = (...args: string[]) => spawnSync('sh', [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 30_000 });
  const ls = (...p: string[]) => fs.readdirSync(path.join(repo, ...p)).sort();

  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^evm: pruning vendor\/evm: keeping bin\/evm and \.blast-commit/);
  assert.doesNotMatch(r.stdout, /fetching/, 'no fetch: the binary was current');
  assert.deepEqual(ls('vendor'), ['evm'], 'no staging directory, old checkout or leftover of a killed run');
  assert.deepEqual(ls('vendor', 'evm'), ['.blast-commit', 'bin']);
  assert.deepEqual(ls('vendor', 'evm', 'bin'), ['evm']);
  assert.equal(fs.readFileSync(path.join(dest, '.blast-commit'), 'utf8'), `${native.EVM_COMMIT}\n`);
  assert.equal(fs.statSync(path.join(dest, 'bin', 'evm')).mode & 0o777, 0o755);
  assert.equal(fs.statSync(dest).mode & 0o777, 0o755, 'the server user can enter it');

  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `evm: up to date: vendor/evm/bin/evm is wjmelements/evm ${native.EVM_COMMIT}\n`, 'the stamp and the probe: nothing to do');
  assert.deepEqual(ls('vendor', 'evm'), ['.blast-commit', 'bin']);

  // A build killed outright next to a current, pruned vendor/evm: the no-op run still removes its checkout.
  killed(`.evm-build.${dead}.KILLED`);
  fs.mkdirSync(path.join(repo, 'vendor', `.evm-old.${dead}.KILLED`, 'bin'), { recursive: true });
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `evm: up to date: vendor/evm/bin/evm is wjmelements/evm ${native.EVM_COMMIT}\n`);
  assert.deepEqual(ls('vendor'), ['evm'], 'the leftovers are gone, upstream CLAUDE.md included');
  assert.deepEqual(ls('vendor', 'evm'), ['.blast-commit', 'bin']);

  // A run still going (a build started meanwhile) names its directories after its pid: they are left alone. A leftover
  // that cannot be removed (a root-owned one of a killed sudo run) is reported, and the run goes on.
  const live = [`.evm-build.${process.pid}.LIVE`, `.evm-old.${process.pid}.LIVE`];
  for (const d of live) fs.mkdirSync(path.join(repo, 'vendor', d, 'src'), { recursive: true });
  const stuck = path.join(repo, 'vendor', '.evm-build.STUCK');
  fs.mkdirSync(path.join(stuck, 'src'), { recursive: true });
  fs.chmodSync(stuck, 0o555);
  const root = process.getuid?.() === 0; // root removes it anyway
  try {
    r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `evm: up to date: vendor/evm/bin/evm is wjmelements/evm ${native.EVM_COMMIT}\n`);
    assert.equal(r.stderr, root ? '' : "evm: could not remove vendor/.evm-build.STUCK (a killed run's leftover): remove it by hand\n");
    assert.deepEqual(ls('vendor'), [...live, ...(root ? [] : ['.evm-build.STUCK']), 'evm'].sort());
  } finally {
    fs.chmodSync(stuck, 0o755);
  }
  for (const d of [...live, '.evm-build.STUCK']) fs.rmSync(path.join(repo, 'vendor', d), { recursive: true, force: true });

  // A run stopped between moving vendor/evm aside and moving the new build in: the next run puts the previous one back.
  fs.mkdirSync(path.join(repo, 'vendor', `.evm-old.${dead}.KILLED`));
  fs.renameSync(dest, path.join(repo, 'vendor', `.evm-old.${dead}.KILLED`, 'evm'));
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    `evm: put back the previous vendor/evm from vendor/.evm-old.${dead}.KILLED (a run stopped in the middle of the swap)\nevm: up to date: vendor/evm/bin/evm is wjmelements/evm ${native.EVM_COMMIT}\n`,
    'no fetch: the previous build was current',
  );
  assert.deepEqual(ls('vendor'), ['evm']);
  assert.deepEqual(ls('vendor', 'evm'), ['.blast-commit', 'bin']);

  r = run('--forse');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown argument: --forse \(usage: sh scripts\/build-evm\.sh \[--force\]\)/);
});

test('input: hex, whole bytes, at most 49,152 bytes, else a 400; shell metacharacters never reach a process', async () => {
  await withEnv({ BLAST_EVM_BIN: fake }, async () => {
    const before = runsIn(odd).length;
    const bad: unknown[] = ['33ff; touch pwned', '$(id)', '`id`', '33ff|cat', '33ff && echo', "33ff' x", '33f', '0x0', 'gg', ' 33ff', '33ff\n', '0x0x33ff', `0x${'00'.repeat(native.MAX_CODE_BYTES + 1)}`, 42, null, undefined, ['33ff']];
    for (const code of bad)
      await assert.rejects(native.disasmEvm(code as string, port), (e: Error & { status?: number }) => e.status === 400, `refused: ${String(code).slice(0, 20)}`);
    assert.equal(runsIn(odd).length, before, 'nothing was started for any of them');
  });
  // The largest code taken, and 0X / upper case: the fallback gets what the tool would (lower case, no 0x).
  await withEnv({ BLAST_EVM_BIN: path.join(tmp, 'none') }, async () => {
    let got = '';
    const r = await native.disasmEvm('0XABCD', (hex) => ((got = hex), 'P\n'));
    assert.equal(got, 'abcd');
    assert.equal(r.via, 'port');
    const big = await native.disasmEvm(`0x${'5b'.repeat(native.MAX_CODE_BYTES)}`, () => '');
    assert.equal(big.via, 'port');
  });
});

test('a native run: the probe once, then the code on stdin; argv -d only, PATH alone in its environment, a temporary working directory, no shell', async () => {
  await withEnv({ BLAST_EVM_BIN: fake }, async () => {
    const before = runsIn(odd).length;
    assert.deepEqual(await native.disasmEvm('0x6001600201', port), { text: 'ADD(2,1)\n', via: 'native' });
    assert.deepEqual(await native.disasmEvm('6001600201', port), { text: 'ADD(2,1)\n', via: 'native' });
    const runs = runsIn(odd).slice(before);
    assert.deepEqual(
      runs.map((r) => r.stdin),
      ['33ff', '6001600201', '6001600201'],
      'probed once (33ff), then each code as lower-case hex without 0x',
    );
    for (const r of runs) {
      assert.deepEqual(r.argv, ['-d']);
      // The test process holds API keys (prepareEnv's dummies, .env's): none of them reaches the tool. On macOS the
      // fake's own runtime adds __CF_USER_TEXT_ENCODING at startup (`env -i PATH=$PATH node` shows it too).
      assert.deepEqual(
        r.envNames.filter((n) => n !== '__CF_USER_TEXT_ENCODING'),
        ['PATH'],
      );
      assert.equal(r.path, process.env.PATH);
      assert.equal(r.ppid, process.pid, 'started by this process directly, not through a shell');
      assert.ok(r.cwd.startsWith(realTmp + path.sep) && path.basename(r.cwd).startsWith('blast-evm-'), r.cwd);
      assert.ok(!fs.existsSync(r.cwd), 'its working directory is removed afterwards');
    }
    // A rebuilt binary (new times) is probed again.
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(fake, later, later);
    const n = runsIn(odd).length;
    await native.disasmEvm('6001600201', port);
    assert.deepEqual(runsIn(odd).slice(n).map((r) => r.stdin), ['33ff', '6001600201']);
  });
});

test('falls back to the port, with a warning that says why: a timeout, a non-zero exit, 20 MB, stray bytes, control characters, a signal', async () => {
  const lines: string[] = [];
  await logSink.run((l) => lines.push(l), () => withEnv({ BLAST_EVM_BIN: fake }, async () => {
    assert.equal((await native.disasmEvm('6001600201', port)).via, 'native'); // the probe is answered and cached
    const cases: [string, string, RegExp, { timeoutMs?: number }?][] = [
      ['a timeout', 'fe01', /^it did not finish within 1500 ms \(killed\)$/, { timeoutMs: 1500 }],
      ['a non-zero exit', 'fe02', /^it exited with status 1$/],
      ['20 MB of output', 'fe03', /^it printed more than 16 MB \(stopped\)$/],
      ['stray heap bytes (what the pinned tool prints for this code on macOS)', '661122334455667700', /^its output does not match the code \("0x11223344556677661122334455667700" is not in the code\)$/],
      ['terminal control characters', 'fe06', /^its output does not match the code \(byte 0x1b at offset 8, which evm -d never prints\)$/],
      ['a signal', 'fe07', /^it was killed by SIGTERM$/],
    ];
    for (const [what, code, why, opts] of cases) {
      const t0 = Date.now();
      const r = await native.disasmEvm(code, port, opts);
      assert.equal(r.via, 'port', what);
      assert.equal(r.text, `PORT ${code}\n`, what);
      const m = r.warning?.match(/^wjmelements\/evm not used: (.*); disassembled by the TypeScript port$/);
      assert.ok(m, `${what}: ${r.warning}`);
      assert.match(m[1], why, what);
      assert.doesNotMatch(r.warning!, /[^\x20-\x7e]/, `${what}: the warning is plain text`);
      assert.ok(!r.warning!.includes(tmp), `${what}: no local path in the warning`);
      if (opts?.timeoutMs) assert.ok(Date.now() - t0 < 10_000, 'killed at its time limit');
    }
  }));
  // what the exit 1 wrote on stderr is in the local log, not in its warning (the signal's wrote nothing)
  assert.deepEqual(lines, ['⚠ bytecode: wjmelements/evm (BLAST_EVM_BIN) not used: it exited with status 1; it wrote on stderr: evm: boom']);
  // BLAST_EVM_TIMEOUT_MS sets the limit when the caller does not.
  await withEnv({ BLAST_EVM_BIN: fake, BLAST_EVM_TIMEOUT_MS: '1200' }, async () => {
    assert.match((await native.disasmEvm('fe01aa', port)).warning ?? '', /did not finish within 1200 ms/);
  });
});

test('nothing the tool wrote on stderr reaches a warning, a problem, the public status or the doctor check, only how it failed; the local log has it, once per binary and failure, with the paths it names (its own, its working directory, the repo root) as <evm>, <cwd> and <repo>', async () => {
  // A loader error or a crash names the binary by its argv[0], the absolute path execFile starts it with; this one
  // also names its working directory (as the tool sees it: resolved, /private/var/... on macOS) and the repo root.
  for (const dir of [tmp, odd]) fs.writeFileSync(path.join(dir, 'repo.txt'), REPO);
  const leaky = install(tmp, 'leak-evm');
  const link = path.join(tmp, 'leak-link-evm'); // started by a symlink: it names both the link and the file
  fs.symlinkSync(leaky, link);
  const said = '<evm> (<evm>): cannot load <repo>/vendor/evm/lib in <cwd>';
  const locals = [...new Set([tmp, odd, REPO, fs.realpathSync(REPO), os.tmpdir(), realTmp])];
  const clean = (what: string, s: string) => {
    for (const p of locals) assert.ok(!s.includes(p), `${what} names ${p}: ${s}`);
  };
  // what HTTP clients get: no word of what it wrote, scrubbed or not
  const toClients = (what: string, s: string) => {
    assert.doesNotMatch(s, /cannot load|Library not loaded|dyld|<evm>|<cwd>|<repo>|<path>/, `${what}: ${s}`);
    clean(what, s);
  };
  const lines: string[] = [];
  await logSink.run((l) => lines.push(l), async () => {
    await withEnv({ BLAST_EVM_BIN: link }, async () => {
      // the probe, run by disasmEvm (asynchronously)
      const r = await native.disasmEvm('6001600201', port);
      assert.equal(r.via, 'port');
      assert.equal(r.warning, 'wjmelements/evm not used: BLAST_EVM_BIN failed the probe: it exited with status 127; disassembled by the TypeScript port');
      toClients('the warning', r.warning!);
      // what GET /api/bytecode/stats and `bytecode stats` send, and the doctor's line (bytecode:disassembler)
      const pub = native.evmToolPublicStatus();
      assert.equal(pub.problem, 'BLAST_EVM_BIN failed the probe: it exited with status 127');
      toClients('the public status', JSON.stringify(pub));
      const check = await native.evmToolCheckAsync();
      assert.equal(check.status, 'warn');
      assert.equal(check.detail, 'BLAST_EVM_BIN failed the probe: it exited with status 127; the TypeScript port disassembles instead');
      toClients('the doctor check', JSON.stringify(check));
    });
    // the synchronous probe (evmToolStatus with nothing cached for this binary)
    await withEnv({ BLAST_EVM_BIN: leaky }, () => {
      const s = native.evmToolStatus();
      assert.equal(s.problem, 'BLAST_EVM_BIN failed the probe: it exited with status 127');
      assert.equal(s.path, leaky, 'the CLI still gets the path');
      toClients('the problem', s.problem!);
    });
    // a run that fails after a good probe
    await withEnv({ BLAST_EVM_BIN: fake }, async () => {
      const r = await native.disasmEvm('fe09', port);
      assert.equal(r.warning, 'wjmelements/evm not used: it exited with status 127; disassembled by the TypeScript port');
      toClients('the warning', r.warning!);
    });
  });
  // the link's probe (the public status and the doctor's check had its answer cached), the file's, the run's
  assert.deepEqual(lines, [
    `⚠ bytecode: BLAST_EVM_BIN failed the probe: it exited with status 127; it wrote on stderr: ${said}`,
    `⚠ bytecode: BLAST_EVM_BIN failed the probe: it exited with status 127; it wrote on stderr: ${said}`,
    `⚠ bytecode: wjmelements/evm (BLAST_EVM_BIN) not used: it exited with status 127; it wrote on stderr: ${said}`,
  ]);
  clean('the log', lines.join('\n'));
  assert.ok(runsIn(tmp).some((x) => x.name === 'leak-link-evm' && x.cwd.startsWith(realTmp + path.sep)), 'the tool saw its working directory resolved');
  // Once per binary and failure: the same failure again is not logged again.
  const again: string[] = [];
  await logSink.run((l) => again.push(l), () => withEnv({ BLAST_EVM_BIN: fake }, () => native.disasmEvm('fe09', port)));
  assert.deepEqual(again, []);
  // A build linked to a library that is not there: dyld names that library, a path outside the three above.
  const dylib = install(tmp, 'dylib-evm');
  const dyld: string[] = [];
  await logSink.run((l) => dyld.push(l), () =>
    withEnv({ BLAST_EVM_BIN: dylib }, async () => {
      const r = await native.disasmEvm('6001600201', port);
      assert.equal(r.via, 'port');
      assert.equal(r.warning, 'wjmelements/evm not used: BLAST_EVM_BIN failed the probe: it exited with status 134; disassembled by the TypeScript port');
      for (const s of [r.warning!, JSON.stringify(native.evmToolPublicStatus()), JSON.stringify(await native.evmToolCheckAsync())]) toClients('the dyld failure', s);
    }),
  );
  assert.equal(dyld.length, 1, dyld.join('\n'));
  assert.match(dyld[0], /^⚠ bytecode: BLAST_EVM_BIN failed the probe: it exited with status 134; it wrote on stderr: dyld\[4242\]: Library not loaded: <path>\s+Referenced from: <5C1D> <evm>/);
  assert.ok(!dyld[0].includes('/some/other'), `the other library's path is gone: ${dyld[0]}`);
  clean('the dyld log line', dyld[0]);
});

test('what the tool wrote on stderr is logged with no path in whatever shape it names one: with a space, a file: URL, relative, Windows, quoted, bracketed, glued to a word, under a name like the repo root', async () => {
  fs.writeFileSync(path.join(odd, 'repo.txt'), REPO);
  // what fake-evm.js prints for fe0a00, fe0a01, ... (its PATH_SHAPES), as the log quotes it; each exits with a status
  // of its own (64 + NN), so each is logged
  const said = [
    'Library not loaded: <path> <path>',
    "tried: '<path> <path>' (no such file)",
    'at <path>',
    'at <path>',
    'in [<path>]',
    '<path>',
    'a;<path>',
    'cannot read <path>',
    'see <path>',
    'cannot run <path>',
    'cannot open <path>',
    'cannot open <path>',
    'cannot load <path>',
  ];
  const lines: string[] = [];
  await logSink.run((l) => lines.push(l), () =>
    withEnv({ BLAST_EVM_BIN: fake }, async () => {
      for (const i of said.keys()) {
        const r = await native.disasmEvm(`fe0a${i.toString(16).padStart(2, '0')}`, port);
        assert.equal(r.warning, `wjmelements/evm not used: it exited with status ${64 + i}; disassembled by the TypeScript port`, `shape ${i}`);
      }
    }),
  );
  assert.deepEqual(
    lines,
    said.map((s, i) => `⚠ bytecode: wjmelements/evm (BLAST_EVM_BIN) not used: it exited with status ${64 + i}; it wrote on stderr: ${s}`),
  );
});

test("the run slots: at most 8 wait, none longer than its time limit, else the port answers at once; a code the tool ran out of time on is not run again for an hour, a run of it waiting meanwhile included; a probe that found no slot is not remembered, and the doctor's waits its turn", async () => {
  // two builds not probed yet (copies of the fake elsewhere), for the probe that finds no slot and the doctor's
  const [unprobed, forDoctor] = ['unprobed', 'for-doctor'].map((d) => install(path.join(tmp, d), 'evm'));
  await withEnv({ BLAST_EVM_BIN: fake }, async () => {
    await native.disasmEvm('6001600201', port); // probed
    const before = runsIn(odd).length;
    const ranOf = (code: string) => runsIn(odd).slice(before).filter((r) => r.stdin === code).length;
    const BUSY = 'wjmelements/evm not used: every one of its 4 run slots was busy; disassembled by the TypeScript port';
    const SLOW = 'wjmelements/evm not used: it did not finish within 1500 ms on this code before (not run on it again for an hour); disassembled by the TypeScript port';
    // three codes that sleep hold three slots for 3 s; a fourth takes the last one until it is killed at 1.5 s
    const holders = ['fe01a1', 'fe01a2', 'fe01a3'].map((c) => native.disasmEvm(c, port, { timeoutMs: 3000 }));
    const slow = native.disasmEvm('fe01e1', port, { timeoutMs: 1500 });
    await new Promise((r) => setTimeout(r, 300));
    // a run with a 300 ms limit waits that long for a slot, not for the holders' 3 s
    let t0 = Date.now();
    assert.equal((await native.disasmEvm('fe08b1', port, { timeoutMs: 300 })).warning, BUSY);
    assert.ok(Date.now() - t0 >= 250 && Date.now() - t0 < 2500, `waited ${Date.now() - t0} ms`);
    // the slow code again, waiting for a slot; then seven more runs wait, and a ninth is not queued at all
    const again = native.disasmEvm('fe01e1', port, { timeoutMs: 1500 });
    const queued = Array.from({ length: 7 }, () => native.disasmEvm('fe08', port));
    await new Promise((r) => setImmediate(r));
    t0 = Date.now();
    assert.equal((await native.disasmEvm('fe08', port)).warning, BUSY);
    assert.ok(Date.now() - t0 < 1000, 'answered at once');
    // A build not probed yet: its probe finds no slot either, which says nothing about the build (below: not kept).
    await withEnv({ BLAST_EVM_BIN: unprobed }, async () => assert.equal((await native.disasmEvm('6001600201', port)).warning, BUSY));
    // The doctor's probe of another one is not refused past the 8 waiting places (they are for requests): it waits its
    // turn, and the event loop runs meanwhile. Refused, the check would probe synchronously (spawnSync), holding it.
    await withEnv({ BLAST_EVM_BIN: forDoctor }, async () => {
      let ticks = 0;
      const tick = setInterval(() => ticks++, 5);
      try {
        const check = await native.evmToolCheckAsync();
        assert.equal(check.status, 'ok', check.detail);
      } finally {
        clearInterval(tick);
      }
      assert.ok(ticks > 0, 'the event loop ran while the check waited for a slot');
    });
    const [s, a, ...rest] = await Promise.all([slow, again, ...queued, ...holders]);
    assert.equal(s.warning, 'wjmelements/evm not used: it did not finish within 1500 ms (killed); disassembled by the TypeScript port');
    assert.equal(a.warning, SLOW, 'called off once it got its slot');
    assert.ok(rest.slice(0, 7).every((r) => r.via === 'native'), 'the others ran once slots were free');
    assert.equal(ranOf('fe01e1'), 1);
    // with the slots free, the build whose probe found none is probed now, and runs (no failure kept for a minute)
    await withEnv({ BLAST_EVM_BIN: unprobed }, async () => assert.deepEqual(await native.disasmEvm('6001600201', port), { text: 'ADD(2,1)\n', via: 'native' }));
    // asked again: the port at once; asked with more time than it had: the tool again
    t0 = Date.now();
    assert.equal((await native.disasmEvm('0xFE01E1', port, { timeoutMs: 1500 })).warning, SLOW);
    assert.ok(Date.now() - t0 < 1000);
    assert.match((await native.disasmEvm('fe01e1', port, { timeoutMs: 1600 })).warning ?? '', /it did not finish within 1600 ms \(killed\)/);
    assert.equal(ranOf('fe01e1'), 2);
  });
});

const BUSY_WARNING = 'wjmelements/evm not used: every one of its 4 run slots was busy; disassembled by the TypeScript port';

test("a request does not join the doctor's probe: with 4 runs busy and 8 waiting, a request for a build the doctor is probing is turned away at once, not held for the doctor's turn", async () => {
  const build = install(path.join(tmp, 'joins-doctor'), 'evm');
  await withEnv({ BLAST_EVM_BIN: fake }, async () => {
    await native.disasmEvm('6001600201', port); // probed
    const holders = ['fe01b1', 'fe01b2', 'fe01b3', 'fe01b4'].map((c) => native.disasmEvm(c, port, { timeoutMs: 2000 }));
    const queued = Array.from({ length: 8 }, () => native.disasmEvm('fe08', port));
    await new Promise((r) => setTimeout(r, 300));
    await withEnv({ BLAST_EVM_BIN: build }, async () => {
      const check = native.evmToolCheckAsync(); // waits its turn, 9th
      const t0 = Date.now();
      const r = await native.disasmEvm('6001600201', port, { timeoutMs: 300 });
      const ms = Date.now() - t0;
      assert.equal(r.warning, BUSY_WARNING, `after ${ms} ms`);
      assert.ok(ms < 1000, `answered in ${ms} ms`);
      assert.equal((await check).status, 'ok');
    });
    await Promise.all([...holders, ...queued]);
  });
});

test("the doctor does not join a request's probe: when that one finds no slot (not kept), the check still probes asynchronously, never synchronously on the event loop", async () => {
  const build = install(path.join(tmp, 'doctor-joins'), 'hang-evm'); // never answers: a synchronous probe would hold the loop for its limit
  await withEnv({ BLAST_EVM_BIN: fake }, async () => {
    await native.disasmEvm('6001600201', port); // probed
    const holders = ['fe01c1', 'fe01c2', 'fe01c3', 'fe01c4'].map((c) => native.disasmEvm(c, port, { timeoutMs: 2000 }));
    const queued = Array.from({ length: 7 }, () => native.disasmEvm('fe08', port));
    await new Promise((r) => setTimeout(r, 300));
    await withEnv({ BLAST_EVM_BIN: build, BLAST_EVM_TIMEOUT_MS: '1000' }, async () => {
      const req = native.disasmEvm('6001600201', port, { timeoutMs: 300 }); // its probe waits 8th, 300 ms at most
      let maxGap = 0;
      let last = performance.now();
      const tick = setInterval(() => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
      }, 5);
      try {
        const check = await native.evmToolCheckAsync();
        assert.equal(check.detail, 'BLAST_EVM_BIN failed the probe: it did not finish within 1000 ms (killed); the TypeScript port disassembles instead');
        await new Promise((r) => setTimeout(r, 30)); // so a hold at the very end shows too
      } finally {
        clearInterval(tick);
      }
      assert.ok(maxGap < 500, `the event loop was held for ${maxGap.toFixed(0)} ms`);
      assert.equal((await req).warning, BUSY_WARNING);
    });
    await Promise.all([...holders, ...queued]);
  });
});

test('what the fallback throws with a status (busy, its own time limit) is thrown on with why the tool was not used; anything else as it is', async () => {
  await withEnv({ BLAST_EVM_BIN: path.join(tmp, 'none') }, async () => {
    const busy = () => {
      throw Object.assign(new Error('The decompiler is busy.'), { status: 503, headers: { 'Retry-After': '5' } });
    };
    await assert.rejects(native.disasmEvm('33ff', busy), (e: Error & { status?: number; headers?: Record<string, string> }) => {
      assert.equal(e.status, 503);
      assert.deepEqual(e.headers, { 'Retry-After': '5' });
      assert.equal(e.message, 'The decompiler is busy. (wjmelements/evm not used: BLAST_EVM_BIN names a file that does not exist)');
      return true;
    });
    const bug = new TypeError('a bug');
    await assert.rejects(
      native.disasmEvm('33ff', async () => {
        throw bug;
      }),
      (e) => e === bug,
    );
  });
});

test("go-ethereum's evm (another program with the same name) fails the probe, and the answer is remembered", async () => {
  const printed: string[] = [];
  await logSink.run((l) => printed.push(l), () => withEnv({ BLAST_EVM_BIN: geth }, async () => {
    const r = await native.disasmEvm('33ff', port);
    assert.equal(r.via, 'port');
    assert.equal(
      r.warning,
      `wjmelements/evm not used: BLAST_EVM_BIN is not wjmelements/evm: it answered the probe (33ff) with something other than "SELFDESTRUCT(CALLER)" (go-ethereum's evm is another program); disassembled by the TypeScript port`,
    );
  }));
  // what it answered (its own stdout) goes to the local log only, once
  assert.equal(printed.filter((l) => l.includes('it printed: 00000: CALLER 00001: SELFDESTRUCT')).length, 1, printed.join('\n'));
  await withEnv({ BLAST_EVM_BIN: geth }, async () => {
    const s = native.evmToolStatus();
    assert.deepEqual([s.available, s.via, s.path, s.commit], [false, 'env', geth, null]);
    assert.match(s.problem ?? '', /go-ethereum's evm is another program/);
    assert.equal(native.evmToolCheck(s).status, 'warn');
    const n = runsIn(tmp).filter((x) => x.name === 'geth-evm').length;
    await native.disasmEvm('6001600201', port);
    assert.equal(runsIn(tmp).filter((x) => x.name === 'geth-evm').length, n, 'a failed probe is not asked again within a minute');
  });
});

test('never PATH: a bare BLAST_EVM_BIN is a path under the repo root, and an evm on PATH never runs', async () => {
  const onPath = path.join(tmp, 'on-path');
  install(onPath, 'evm');
  await withEnv({ PATH: `${onPath}${path.delimiter}${process.env.PATH}`, BLAST_EVM_BIN: 'evm' }, async () => {
    const s = native.evmToolStatus();
    assert.deepEqual(s, { available: false, path: path.join(REPO, 'evm'), commit: null, via: 'env', problem: 'BLAST_EVM_BIN names a file that does not exist' });
    assert.equal((await native.disasmEvm('33ff', port)).via, 'port');
  });
  assert.equal(runsIn(onPath).length, 0, 'the evm on PATH was never started');
  assert.deepEqual(native.locateEvmBin({}, '/srv/br'), { path: '/srv/br/vendor/evm/bin/evm', via: 'vendor', label: 'vendor/evm/bin/evm' });
  assert.deepEqual(native.locateEvmBin({ BLAST_EVM_BIN: ' /opt/evm/bin/evm ' }, '/srv/br'), { path: '/opt/evm/bin/evm', via: 'env', label: 'BLAST_EVM_BIN' });
  assert.equal(native.locateEvmBin({ BLAST_EVM_BIN: '  ' }, '/srv/br').via, 'vendor', 'blank is unset');
});

test('evmToolStatus, evmToolCheck, evmToolSummary and the public status: what is installed, from which commit, and why not', async () => {
  const stamp = path.join(tmp, '.blast-commit'); // <dir>/../.blast-commit of tmp/<odd>/evm, as the build writes it
  await withEnv({ BLAST_EVM_BIN: fake }, async () => {
    let s = native.evmToolStatus();
    assert.deepEqual(s, { available: true, path: fake, commit: null, via: 'env', problem: null });
    assert.deepEqual(native.evmToolCheck(s), {
      status: 'ok',
      detail: 'wjmelements/evm (commit not recorded) at BLAST_EVM_BIN answers the probe: disassembly runs natively',
      data: { available: true, via: 'env', commit: null, problem: null, pinned: native.EVM_COMMIT },
    });
    assert.equal(native.evmToolSummary(s), 'wjmelements/evm (commit not recorded) (BLAST_EVM_BIN)');
    fs.writeFileSync(stamp, `${native.EVM_COMMIT}\n`);
    s = native.evmToolStatus();
    assert.equal(s.commit, native.EVM_COMMIT);
    assert.equal(native.evmToolCheck(s).status, 'ok');
    assert.equal(native.evmToolSummary(s), 'wjmelements/evm 4c832fe5b45e (BLAST_EVM_BIN)');
    assert.deepEqual(native.evmToolPublicStatus(s), { available: true, via: 'env', commit: native.EVM_COMMIT, problem: null, pinned: native.EVM_COMMIT, engine: 'native' });
    fs.writeFileSync(stamp, `${'a'.repeat(40)}\n`);
    const old = native.evmToolCheck();
    assert.equal(old.status, 'warn');
    assert.equal(old.detail, 'BLAST_EVM_BIN was built from aaaaaaaaaaaa, the pin is 4c832fe5b45e: run npm run evm:build');
    fs.writeFileSync(stamp, 'not a commit\n');
    assert.equal(native.evmToolStatus().commit, null);
    fs.rmSync(stamp);
  });
  for (const [what, bin, problem] of [
    ['a missing file', path.join(tmp, 'none'), 'BLAST_EVM_BIN names a file that does not exist'],
    ['a directory', tmp, 'BLAST_EVM_BIN is not a file'],
    ['a file that is not executable', install(path.join(tmp, 'plain'), 'evm', 0o644), 'BLAST_EVM_BIN is not executable'],
  ] as const) {
    await withEnv({ BLAST_EVM_BIN: bin }, async () => {
      const s = native.evmToolStatus();
      assert.deepEqual(s, { available: false, path: bin, commit: null, via: 'env', problem }, what);
      assert.equal(native.evmToolCheck(s).status, 'warn', what);
      assert.equal(native.evmToolCheck(s).detail, `${problem}; the TypeScript port disassembles instead`);
      assert.equal(native.evmToolSummary(s), `the TypeScript port of evm -d (wjmelements/evm: ${problem})`);
      assert.deepEqual(await native.disasmEvm('33ff', port), { text: 'PORT 33ff\n', via: 'port', warning: `wjmelements/evm not used: ${problem}; disassembled by the TypeScript port` });
      assert.ok(!('path' in native.evmToolPublicStatus(s)));
    });
  }
  // No build and no BLAST_EVM_BIN: nothing to run, which the doctor skips (the port covers it).
  const none = { available: false, path: null, commit: null, via: null, problem: 'not built: run npm run evm:build (needs git, make and a C compiler)' };
  assert.equal(native.evmToolCheck(none).status, 'skip');
  assert.equal(native.evmToolPublicStatus(none).engine, 'port');
  // A binary that never answers holds evmToolStatus (a synchronous getter) for its time limit at most.
  await withEnv({ BLAST_EVM_BIN: hang, BLAST_EVM_TIMEOUT_MS: '400' }, () => {
    const t0 = Date.now();
    const s = native.evmToolStatus();
    assert.equal(s.available, false);
    assert.equal(s.problem, 'BLAST_EVM_BIN failed the probe: it did not finish within 400 ms (killed)');
    assert.ok(Date.now() - t0 < 5000);
  });
});

test('at most 4 runs at once', async () => {
  await withEnv({ BLAST_EVM_BIN: fake }, async () => {
    await native.disasmEvm('6001600201', port); // probed
    const before = runsIn(odd).length;
    const rs = await Promise.all(Array.from({ length: 10 }, () => native.disasmEvm('fe08', port)));
    assert.ok(rs.every((r) => r.via === 'native' && r.text === 'INVALID\nADDMOD\n'), JSON.stringify(rs[0]));
    const starts = runsIn(odd).slice(before).map((r) => r.at).sort((a, b) => a - b);
    assert.equal(starts.length, 10);
    // each run takes 150 ms: the fifth starts only after one of the first four finished
    assert.ok(starts[4] - starts[0] >= 140, `fifth run started ${starts[4] - starts[0]} ms after the first`);
  });
});

test("evmOutputProblem: a grammar and an exact count of the code's tokens (each instruction's token as often as the code has it, in well-formed statements); not their order", () => {
  const p = native.evmOutputProblem;
  assert.equal(p('ADD(2,1)\n', bytes('6001600201')), null);
  // The limit of the check: the tokens' order and nesting are not compared with the tool's rendering.
  assert.equal(p('ADD(1,2)\n', bytes('6001600201')), null, 'the arguments swapped pass');
  assert.equal(p('2\n1\nADD\n', bytes('6001600201')), null, 'one statement split into three passes');
  assert.equal(p('', bytes('')), null);
  assert.equal(p('0:\n1:\nSTOP\n', bytes('5b5b00')), null);
  assert.equal(p('ADD(256,0x00ff)\n', bytes('6100ff61010001')), null, 'PUSH2 0x00ff is hex (a leading zero), 0x0100 decimal');
  assert.equal(p('POP(ADD(2,1))\n0x1122334455000000000000000000000000000000000000000000000000000000\n', bytes('6001600201507f1122334455')), null, 'a PUSH cut off by the end reads zeros');
  assert.equal(p('INVALID\nCLZ(ASSERT_0x0c)\nSHA3\n', bytes('fe0c1e20')), null);
  assert.equal(p('SELFDESTRUCT(CALLER)\n', bytes('33ff')), null);
  assert.match(p('', bytes('00')) ?? '', /^"STOP" \(1 in the code\) is missing$/);
  assert.match(p('ADD(2,1)', bytes('6001600201')) ?? '', /not terminated/);
  assert.match(p('ADD(2,1)X\n', bytes('6001600201')) ?? '', /^line 1: unexpected "X" at column 9$/);
  assert.match(p('ADD(2,1))\n', bytes('6001600201')) ?? '', /unexpected "\)"/);
  assert.match(p('ADD(2,\n1)\n', bytes('6001600201')) ?? '', /^line 1: an incomplete statement$/);
  assert.match(p('ADD(2,1)\n\n', bytes('6001600201')) ?? '', /^line 2: an incomplete statement$/);
  assert.match(p('ADD(2,3)\n', bytes('6001600201')) ?? '', /^"3" is not in the code$/);
  assert.match(p('ADD(2,1)\nADD\n', bytes('6001600201')) ?? '', /^"ADD" 2 times, the code has it 1 times$/);
  assert.match(p('0x1\n', bytes('60')) ?? '', /malformed PUSH constant/);
  assert.match(p('ADD(2,1)\u001b[2J\n', bytes('6001600201')) ?? '', /^byte 0x1b at offset 8, which evm -d never prints$/);
  // what the pinned tool printed after unterminated hex constants (macOS): digits that parse, and a control byte
  assert.match(p('0x112233445566776611223344556677\n', bytes('6611223344556677')) ?? '', /is not in the code/);
  assert.match(p('0xb9412c966f5d2f\u0005\n', bytes('66b9412c966f5d2f')) ?? '', /^byte 0x05/);
  assert.match(p('CALLERSTOP\n', bytes('3300')) ?? '', /is not in the code/);
  // 40,000 nested statements on one line: checked without recursion
  const n = 40_000;
  assert.equal(p(`${'ISZERO('.repeat(n)}1${')'.repeat(n)}\n`, bytes(`6001${'15'.repeat(n)}`)), null);
});

/* ------------------------------------------------------------------ the real tool, and the port */

test('codes.json says what it holds, and so does docs/features/bytecode.md: how many mainnet and synthetic codes', () => {
  const doc = fixtures();
  const mainnet = doc.codes.filter((f) => / on Ethereum \(/.test(f.origin)).length;
  const synthetic = doc.codes.length - mainnet;
  assert.ok(mainnet >= 1 && synthetic >= 1, `${mainnet} mainnet, ${synthetic} synthetic`);
  assert.match(doc.about, new RegExp(`: ${mainnet} Ethereum mainnet runtime codes \\(.*\\) and ${synthetic} synthetic codes `));
  assert.match(doc.about, /Written by scripts\/evm-fixtures\.ts\.$/);
  assert.ok(doc.codes.every((f) => typeof f.expected === 'string' && /^0x[0-9a-f]*$/.test(f.code)));
  assert.equal(new Set(doc.codes.map((f) => f.name)).size, doc.codes.length, 'names are unique');
  const md = fs.readFileSync(path.join(REPO, 'docs', 'features', 'bytecode.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(md.includes(`the ${doc.codes.length} snapshot-like codes in \`codes.json\` (${mainnet} Ethereum mainnet codes from \`test/bytecode.test.ts\`, ${synthetic} synthetic ones`), 'the docs give the same counts');
});

const built = fs.existsSync(native.VENDOR_BIN);
const portFile = path.join(REPO, 'src', 'features', 'bytecode', 'disasm.ts');
const evmAsm = fs.existsSync(portFile) ? ((await import(pathToFileURL(portFile).href)) as { evmAsm?: (code: string) => string }).evmAsm : undefined;

test(
  'wjmelements/evm itself (vendor/evm/bin/evm): the probe, and the pinned output of every snapshot-like code in codes.json',
  { skip: built ? false : 'vendor/evm/bin/evm is not built, so the native disassembler is not tested here: run npm run evm:build (CI does)' },
  async (t) => {
    await withEnv({ BLAST_EVM_BIN: undefined }, async () => {
      const s = native.evmToolStatus();
      assert.equal(s.available, true, s.problem ?? '');
      assert.equal(s.via, 'vendor');
      assert.equal(s.commit, native.EVM_COMMIT, 'vendor/evm is not the pinned commit: run npm run evm:build');
      assert.deepEqual(await native.disasmEvm(native.EVM_PROBE.input, port), { text: native.EVM_PROBE.output, via: 'native' });
      const doc = fixtures();
      const pinned = doc.codes.filter((f) => typeof f.expected === 'string');
      if (!pinned.length) return void t.diagnostic('the fixtures hold no expected outputs: only the probe was checked');
      assert.equal(pinned.length, doc.codes.length, 'every code has its expected output');
      for (const f of pinned) {
        const r = await native.disasmEvm(f.code, port);
        assert.equal(r.via, 'native', `${f.name}: ${r.warning}`);
        assert.equal(r.text, f.expected, f.name);
      }
      // Codes the pinned tool can leave a statement unterminated on: its output is taken only when it is right.
      for (const f of doc.unterminated) {
        const r = await native.disasmEvm(f.code, port);
        if (r.via === 'port') assert.match(r.warning ?? '', /its output does not match the code/, f.name);
        else {
          assert.equal(native.evmOutputProblem(r.text, bytes(f.code)), null, f.name);
          if (evmAsm) assert.equal(r.text, evmAsm(f.code.slice(2)), `${f.name}: the port agrees`);
        }
      }
    });
  },
);

test(
  'the TypeScript port (disasm.ts evmAsm) prints the same outputs',
  { skip: evmAsm ? false : 'this copy has no TypeScript port (src/features/bytecode/disasm.ts evmAsm)' },
  () => {
    const doc = fixtures();
    for (const f of doc.codes) if (typeof f.expected === 'string') assert.equal(evmAsm!(f.code.slice(2)), f.expected, f.name);
    for (const f of doc.unterminated) assert.equal(native.evmOutputProblem(evmAsm!(f.code.slice(2)), bytes(f.code)), null, `${f.name}: the port renders it whole`);
  },
);
