#!/usr/bin/env node
// A stand-in for wjmelements/evm's `evm -d`, for test/evm-native.test.ts (which runs copies of it, mode 0755). It
// answers the probe (33ff) as the pinned tool does, prints a correct rendering of a few known codes, and misbehaves
// on cue: the code on stdin starting with
//   fe01  sleeps past any test's time limit          fe02  exits with status 1 (and says so on stderr)
//   fe03  prints 20 MB                               fe06  prints terminal control characters
//   fe07  is killed by a signal                      fe08  answers after 150 ms (for the concurrency limit)
//   fe09  exits with status 127, naming local paths on stderr as a loader error would (below)
//   fe0aNN  exits with status 64 + NN, naming a path in shape NN of PATH_SHAPES on stderr (below); a status of its own,
//         as what a binary wrote on stderr is logged once per failure
//   661122334455667700  prints what the pinned tool prints for it on macOS: stray heap bytes after the PUSH7
// A copy whose name contains "geth" answers like go-ethereum's `evm` (another program with that name); one whose
// name contains "hang" never answers; one whose name contains "leak" fails everything, the probe included, as fe09
// does: its stderr names its own path (as started and as resolved), its working directory and a path under the
// repo root (read from repo.txt next to the copy, which the test writes); one whose name contains "dylib" fails
// everything as a build linked to a missing library does (dyld's message: a path outside the repo). Every run is appended to runs.jsonl next to
// the copy (argv, the environment's variable names, working directory, parent pid, stdin), so the test can see how it
// was started.
// Plain script, no import statements: it runs as CommonJS or as an ES module, whatever its copy is named.
(async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const self = process.argv[1];
  const name = path.basename(self);
  const input = fs.readFileSync(0, 'latin1');
  // The environment's names only (and PATH): a regression that passed the whole environment must not write the
  // values of API keys to disk.
  fs.appendFileSync(
    path.join(path.dirname(self), 'runs.jsonl'),
    `${JSON.stringify({ name, argv: process.argv.slice(2), envNames: Object.keys(process.env).sort(), path: process.env.PATH ?? null, cwd: process.cwd(), ppid: process.ppid, stdin: input, at: Date.now() })}\n`,
  );
  const out = (s) => process.stdout.write(s);
  const leak = () => {
    let repo = '';
    try {
      repo = fs.readFileSync(path.join(path.dirname(self), 'repo.txt'), 'utf8').trim();
    } catch {
      repo = '(no repo.txt)';
    }
    process.stderr.write(`${self} (${fs.realpathSync(self)}): cannot load ${repo}/vendor/evm/lib in ${process.cwd()}\n`);
    process.exitCode = 127;
  };
  if (name.includes('hang')) return void setTimeout(() => out('SELFDESTRUCT(CALLER)\n'), 60_000);
  if (name.includes('leak')) return void leak();
  if (name.includes('dylib')) {
    const lib = '/some/other/lib/libsecp256k1.2.dylib';
    process.stderr.write(`dyld[4242]: Library not loaded: ${lib}\n  Referenced from: <5C1D> ${self}\n  Reason: tried: '${lib}' (no such file), 'https://example.invalid/x' (not a path)\n`);
    process.exitCode = 134;
    return;
  }
  if (name.includes('geth')) {
    // go-ethereum's disassembler format: one "<pc>: <op>" line per instruction
    out('00000: CALLER\n00001: SELFDESTRUCT\n');
    return;
  }
  // Exit codes go through process.exitCode, so what was written to a pipe is flushed first.
  if (process.argv.length !== 3 || process.argv[2] !== '-d') {
    process.stderr.write('usage: evm -d\n');
    process.exitCode = 2;
    return;
  }
  if (input === '33ff') return void out('SELFDESTRUCT(CALLER)\n');
  if (input === '6001600201') return void out('ADD(2,1)\n');
  if (input === '661122334455667700') return void out('0x11223344556677661122334455667700\nSTOP\n');
  switch (input.slice(0, 4)) {
    case 'fe01':
      return void setTimeout(() => out('INVALID\n'), 60_000);
    case 'fe02':
      process.stderr.write('evm: boom\n');
      process.exitCode = 1;
      return;
    case 'fe03': {
      const chunk = 'STOP\n'.repeat(209_716); // about 1 MB
      for (let i = 0; i < 20; i++) out(chunk);
      return;
    }
    case 'fe06':
      return void out('INVALID\n\u001b]8;;https://example.invalid\u0007ASSERT_0x06\n');
    case 'fe07':
      return void process.kill(process.pid, 'SIGTERM');
    case 'fe08':
      return void setTimeout(() => out('INVALID\nADDMOD\n'), 150);
    case 'fe09':
      return void leak();
    case 'fe0a': {
      // Paths in the shapes loaders, runtimes and other systems print them (none of them is this copy's own path, its
      // working directory or the repo root, which the log names as <evm>, <cwd> and <repo>).
      let repo = '/repo';
      try {
        repo = fs.readFileSync(path.join(path.dirname(self), 'repo.txt'), 'utf8').trim();
      } catch {
        // no repo.txt: shape 12 names /repo2/...
      }
      const PATH_SHAPES = [
        'Library not loaded: /Users/Jo Smith/lib/libsecp256k1.dylib',
        "tried: '/Users/Jo Smith/lib/x.dylib' (no such file)",
        'at file:///Users/jo/tools/evm.mjs:3:9',
        'at file:///Users/Jo%20Smith/tools/evm.mjs:3:9',
        'in [/Users/jo/evm]',
        'loaded@/Users/jo/lib/x.so',
        'a;/Users/jo/x',
        'cannot read >/Users/jo/y',
        'see ../../Users/jo/evm/x',
        'cannot run C:\\Users\\jo\\evm.exe',
        'cannot open \u201c/Users/jo/x\u201d',
        'cannot open \u00a0/Users/j\u00f2/x',
        `cannot load ${repo}2/lib/libfoo.dylib`,
      ];
      const n = parseInt(input.slice(4, 6), 16);
      process.stderr.write(`${PATH_SHAPES[n] ?? 'no such shape'}\n`);
      process.exitCode = PATH_SHAPES[n] ? 64 + n : 1;
      return;
    }
  }
  process.stderr.write(`fake evm: no answer for ${input.slice(0, 16)}\n`);
  process.exitCode = 3;
})();
