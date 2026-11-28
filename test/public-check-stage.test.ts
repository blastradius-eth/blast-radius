// The public check's Vercel stage (src/features/public-check/stage.ts; docs/public-check.md): a Build Output API
// directory that holds only the allow-listed files (config.json with the headers, the static page, one Node.js
// function with the server's files and the data file), the configs the docs describe, a function that runs as
// staged, and the allow-list check that refuses anything else: other files, dotfiles, symlinks, a database, an address
// in a static file, a value of the checkout's .env (named, never shown).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { prepareEnv, REPO } from './helpers.ts';
import { ADDR } from './fixtures/public-check/seed.ts';
import { COMMIT, buildIndexFile, fixtureIndex } from './fixtures/public-check/build-fixture.ts';

const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const fx = fixtureIndex(path.join(env.dir, 'fx'));
const ENV_FILE = path.join(env.dir, 'fixture.env');
fs.writeFileSync(ENV_FILE, 'ETHERSCAN_API_KEYS=fixture-etherscan-secret-1\nINFURA_PROJECT_IDS="fixture infura secret 2"\nPORT=8787\nEMPTY=\n# BLOCKSCOUT_API_KEY=commented-out-secret\n');
const st = await import('../src/features/public-check/stage.ts');
const { checkAddress, DATA_FILE, parseIndex } = await import('../src/features/public-check/server/lookup.ts');
const { renderPage } = await import('../src/features/public-check/server/page.ts');
const SERVER = path.join(REPO, 'src', 'features', 'public-check', 'server');
const FUNC = '.vercel/output/functions/api/check.func';

const out = path.join(env.dir, 'stage');
const staged = st.stage({ data: fx.file, out, envFile: ENV_FILE });
const files = (dir: string): string[] => {
  const all: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk : (p: string) => all.push(path.relative(dir, p)))(path.join(d, e.name));
  };
  walk(dir);
  return all.sort();
};
const copyOf = (name: string) => {
  const dir = path.join(env.dir, name);
  fs.cpSync(out, dir, { recursive: true });
  return dir;
};

test('the stage holds exactly the allow-listed files, and passes its own check', () => {
  assert.deepEqual(files(out), [...st.STAGED_FILES].sort());
  assert.deepEqual(staged.files, st.STAGED_FILES);
  assert.deepEqual(st.verifyStage(out, { envFile: ENV_FILE }), []);
  const size = files(out).reduce((n, f) => n + fs.statSync(path.join(out, f)).size, 0);
  assert.ok(size < 5 * 1024 * 1024, `a few MB at most (${size} bytes), far under the 250 MB function limit`);
});

test('config.json: Build Output API v3, the security headers on every answer, 405 for other methods on the page, then the files', () => {
  const c = JSON.parse(fs.readFileSync(path.join(out, '.vercel/output/config.json'), 'utf8'));
  assert.equal(c.version, 3);
  assert.equal(c.routes.length, 3);
  const [all, methods, fsRoute] = c.routes;
  assert.equal(all.src, '/(.*)');
  assert.equal(all.continue, true);
  assert.match(all.headers['content-security-policy'], /^default-src 'self';.*frame-ancestors 'none'/);
  assert.doesNotMatch(all.headers['content-security-policy'], /https?:|unsafe-/);
  assert.equal(all.headers['referrer-policy'], 'no-referrer');
  assert.equal(all.headers['x-content-type-options'], 'nosniff');
  assert.equal(all.headers['strict-transport-security'], 'max-age=31536000');
  assert.deepEqual(methods.methods, ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
  assert.equal(methods.status, 405);
  for (const p of ['/', '/index.html', '/page.js', '/page.css', '/favicon.svg']) assert.match(p, new RegExp(`^${methods.src}$`), p);
  for (const p of ['/api/check', '/x', '/page.jsx']) assert.doesNotMatch(p, new RegExp(`^${methods.src}$`), p);
  assert.deepEqual(fsRoute, { handle: 'filesystem' });
});

test('the function: Node 24, the plain (req, res) handler with helpers off, a short maxDuration, no memory setting, no environment', () => {
  const vc = JSON.parse(fs.readFileSync(path.join(out, FUNC, '.vc-config.json'), 'utf8'));
  assert.deepEqual(vc, { runtime: 'nodejs24.x', handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, shouldAddSourcemapSupport: false, supportsResponseStreaming: false, maxDuration: 10 });
  assert.equal('memory' in vc || 'environment' in vc || 'regions' in vc, false);
});

test('the function holds the server files, types stripped, importing only node: builtins and each other, plus the data file', () => {
  const inFunc = files(path.join(out, FUNC));
  assert.deepEqual(inFunc, ['.vc-config.json', 'handler.mjs', 'index.mjs', 'limit.mjs', 'lookup.mjs', DATA_FILE].sort());
  for (const [staged, source] of Object.entries(st.FUNCTION_SOURCES)) {
    const code = fs.readFileSync(path.join(out, FUNC, staged), 'utf8');
    assert.equal(code, st.functionFile(source), staged);
    // types are blanked, not moved: the staged file has the source's lines
    assert.equal(code.split('\n').length, fs.readFileSync(path.join(SERVER, source), 'utf8').split('\n').length, staged);
    const { specifiers, dynamic } = st.importsOf(code);
    assert.equal(dynamic, false);
    for (const s of specifiers) assert.ok(['node:crypto', 'node:fs', './handler.mjs', './lookup.mjs', './limit.mjs'].includes(s), `${staged} imports ${s}`);
    assert.doesNotMatch(code, /\.ts['"]/, `${staged} imports no .ts file`);
  }
  assert.match(fs.readFileSync(path.join(out, FUNC, 'index.mjs'), 'utf8'), /new URL\(`\.\/\$\{DATA_FILE\}`, import\.meta\.url\)/, 'the data file is found beside the entry, wherever the function runs');
  assert.deepEqual(fs.readFileSync(path.join(out, FUNC, DATA_FILE)), fs.readFileSync(fx.file));
});

test('the static files: the page rendered from the index, and its own script, styles and icon', () => {
  const index = parseIndex(fs.readFileSync(fx.file));
  assert.equal(fs.readFileSync(path.join(out, '.vercel/output/static/index.html'), 'utf8'), renderPage(index.meta));
  for (const f of ['page.js', 'page.css', 'favicon.svg']) assert.deepEqual(fs.readFileSync(path.join(out, '.vercel/output/static', f)), fs.readFileSync(path.join(SERVER, f)), f);
});

test('the staged function runs as staged (Vercel’s launcher emulated): POST /api/check answers from the data file beside it', async () => {
  const portFile = path.join(env.dir, 'emulator.port');
  const child = spawn(process.execPath, [path.join(REPO, 'test', 'fixtures', 'public-check', 'emulate.mjs'), path.join(out, '.vercel', 'output'), portFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (c) => (output += c));
  child.stderr.on('data', (c) => (output += c));
  try {
    for (let i = 0; !fs.existsSync(portFile) && i < 200; i++) await new Promise((r) => setTimeout(r, 25));
    const base = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8')}`;
    const r = await fetch(`${base}/api/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: ADDR.vyper }) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const index = parseIndex(fs.readFileSync(fx.file));
    assert.deepEqual(await r.json(), checkAddress(index, Buffer.from(ADDR.vyper.slice(2), 'hex')));
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /^default-src 'self'/);
    assert.match(await page.text(), new RegExp(COMMIT));
    assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${base}/api/check`)).status, 405);
    assert.equal(output, '', 'the function printed nothing');
  } finally {
    child.kill();
  }
});

test('the allow-list check refuses anything else: other files, dotfiles, symlinks, a database, an address in a static file, edited configs', () => {
  const cases: [string, (dir: string) => void, RegExp][] = [
    ['.env at the top', (d) => fs.writeFileSync(path.join(d, '.env'), 'X=1'), /not on the allow-list: \.env/],
    ['a dotfile in static', (d) => fs.writeFileSync(path.join(d, '.vercel/output/static/.DS_Store'), ''), /not on the allow-list: \.vercel\/output\/static\/\.DS_Store/],
    ['the app source', (d) => fs.writeFileSync(path.join(d, FUNC, 'engine.ts'), '// source'), /not on the allow-list/],
    ['a database', (d) => fs.writeFileSync(path.join(d, '.vercel/output/static/page.css'), Buffer.concat([Buffer.from('SQLite format 3\u0000', 'latin1'), Buffer.alloc(100)])), /is a SQLite database/],
    ['a symlink', (d) => fs.symlinkSync(path.join(d, FUNC, DATA_FILE), path.join(d, '.vercel/output/static/data.json')), /is a symbolic link/],
    ['an address list in a static file', (d) => fs.appendFileSync(path.join(d, '.vercel/output/static/index.html'), `<!-- ${ADDR.vyper} -->`), /static\/index\.html holds an address/],
    ['a script from elsewhere', (d) => fs.appendFileSync(path.join(d, '.vercel/output/static/index.html'), '<script src="https://cdn.example/x.js"></script>'), /loads something from another origin/],
    ['an edited config', (d) => fs.writeFileSync(path.join(d, '.vercel/output/config.json'), JSON.stringify({ version: 3 })), /config\.json is not the configuration the stage writes/],
    ['a function that logs', (d) => fs.appendFileSync(path.join(d, FUNC, 'handler.mjs'), '\nconsole.log("x");\n'), /handler\.mjs makes console output/],
    // simple variants that once passed: a builtin reached through the process, a write through node:fs, node:http
    ['a builtin through the process', (d) => fs.appendFileSync(path.join(d, FUNC, 'limit.mjs'), '\nprocess.getBuiltinModule("node:http").request("x")\n'), /limit\.mjs uses the process object/],
    ['a write through node:fs', (d) => fs.appendFileSync(path.join(d, FUNC, 'limit.mjs'), '\nimport fs2 from "node:fs"; fs2.writeSync(1, "leak")\n'), /limit\.mjs uses node:fs for more than readFileSync/],
    ['node:http', (d) => fs.appendFileSync(path.join(d, FUNC, 'limit.mjs'), '\nimport h from "node:http"; h.request("https://x")\n'), /limit\.mjs imports node:http/],
    ['a function that imports the app', (d) => fs.appendFileSync(path.join(d, FUNC, 'lookup.mjs'), "\nimport '../../../../src/db/db.ts';\n"), /lookup\.mjs imports \.\.\/\.\.\/\.\.\/\.\.\/src\/db\/db\.ts/],
    ['a missing file', (d) => fs.rmSync(path.join(d, FUNC, 'limit.mjs')), /missing: .*limit\.mjs/],
  ];
  for (const [name, spoil, want] of cases) {
    const dir = copyOf(`spoiled-${name.replace(/\W+/g, '-')}`);
    spoil(dir);
    const problems = st.verifyStage(dir, { envFile: ENV_FILE });
    assert.ok(problems.some((p) => want.test(p)), `${name}: ${problems.join(' | ')}`);
  }
  // what `vercel link` writes is .vercel's own
  const linked = copyOf('linked');
  fs.writeFileSync(path.join(linked, '.vercel/project.json'), '{"projectId":"prj_x","orgId":"team_x"}');
  assert.deepEqual(st.verifyStage(linked, { envFile: ENV_FILE }), []);
});

test('the function files are read without their comments, by a scanner that keeps code, strings, templates and regular expressions', () => {
  // comments are blanked, positions kept; nothing that is code or a string is lost
  const sample = "const u = 'https://x'; /* a /* comment */ const r = /\\/\\/[/*]/g; // tail\nconst t = `//${'/*'}${`${a / 2}`}`; x = a / b / c;";
  const bare = st.stripComments(sample);
  assert.equal(bare.length, sample.length);
  const blank = (c: string) => ' '.repeat(c.length);
  assert.equal(bare, sample.replace('/* a /* comment */', blank('/* a /* comment */')).replace('// tail', blank('// tail')));
  assert.ok(bare.includes("'https://x'") && bare.includes('/\\/\\/[/*]/g') && bare.includes("`//${'/*'}${`${a / 2}`}`"), 'the URL, the regular expression and the template are kept');
  // what it cannot follow is refused, never guessed: an unclosed string or comment, an escaped name
  for (const bad of ["'open", '/* open', 'a = `x${', '\\u0070rocess.env', 'r = /open'])
    assert.notDeepEqual(st.functionFileProblems('x.mjs', bad), [], bad);
  // the staged files, comments blanked, are still valid modules: the scanner lost no code in them
  for (const [staged, source] of Object.entries(st.FUNCTION_SOURCES)) {
    const file = path.join(env.dir, `bare-${staged}`);
    fs.writeFileSync(file, st.stripComments(st.functionFile(source)));
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${staged}: ${r.stderr}`);
    assert.deepEqual(st.functionFileProblems(staged, st.functionFile(source)), [], staged);
  }
  // comments may say what they like
  assert.deepEqual(st.functionFileProblems('x.mjs', '/* per process, via globalThis */ // fetch, console\nexport const a = 1;\n'), []);
});

test('no value of the checkout’s .env may be in a staged file: the stage refuses, naming the variable, never its value, and leaves nothing', () => {
  const file = JSON.parse(fs.readFileSync(fx.file, 'utf8'));
  file.signatures[0].summary += ' fixture-etherscan-secret-1';
  const leaky = path.join(env.dir, 'leaky', DATA_FILE);
  fs.mkdirSync(path.dirname(leaky), { recursive: true });
  fs.writeFileSync(leaky, JSON.stringify(file));
  const dir = path.join(env.dir, 'leaky-stage');
  assert.throws(
    () => st.stage({ data: leaky, out: dir, envFile: ENV_FILE }),
    (e: Error) => /contains the value of ETHERSCAN_API_KEYS from fixture\.env/.test(e.message) && !e.message.includes('fixture-etherscan-secret-1'),
  );
  assert.equal(fs.existsSync(path.join(dir, '.vercel', 'output')), false, 'nothing deployable is left');
  // short values (PORT=8787) and commented lines are not secrets
  assert.deepEqual(st.verifyStage(out, { envFile: ENV_FILE }), []);
});

test('the stage refuses an index with no commit, a directory in the checkout, and a directory holding anything else', () => {
  const noCommit = buildIndexFile(fx.db, path.join(env.dir, 'no-commit'), { commit: null, tag: null });
  assert.throws(() => st.stage({ data: noCommit.file, out: path.join(env.dir, 'nc-stage') }), /records no commit/);
  assert.throws(() => st.stage({ data: fx.file, out: REPO }), /outside the checkout/);
  assert.throws(() => st.stage({ data: fx.file, out: path.join(REPO, 'data', 'stage') }), /outside the checkout/);
  const busy = path.join(env.dir, 'busy');
  fs.mkdirSync(busy);
  fs.writeFileSync(path.join(busy, 'notes.txt'), 'mine');
  assert.throws(() => st.stage({ data: fx.file, out: busy }), /not empty/);
  assert.equal(fs.readFileSync(path.join(busy, 'notes.txt'), 'utf8'), 'mine');
  // an earlier stage is replaced in place
  assert.doesNotThrow(() => st.stage({ data: fx.file, out, envFile: ENV_FILE }));
});
