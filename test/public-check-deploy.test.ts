// The public check's deploy script (scripts/public-check-deploy.sh; docs/public-check.md), dry-run end to end with
// stand-ins for the Vercel CLI and git on PATH (test/fixtures/public-check/fakebin): the stand-in `vercel deploy`
// serves the staged directory on a loopback port (emulate.mjs), so the build, the stage, the smoke test and the
// promotion all run for real against what would be uploaded. Nothing contacts Vercel. Also: the refusals that stop
// it before anything is deployed, and the deployment URL read from either output form of `vercel deploy`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { prepareEnv, REPO } from './helpers.ts';
import { COMMIT, FEATURES_DIR, TAG, seedDb, shiftReads } from './fixtures/public-check/build-fixture.ts';

const env = prepareEnv({ features: 'none' });
const FAKEBIN = path.join(REPO, 'test', 'fixtures', 'public-check', 'fakebin');
const SCRIPT = path.join(REPO, 'scripts', 'public-check-deploy.sh');
// the live database as the daily job finds it: its newest contract read an hour old (the seed's are fixed in time)
const db = path.join(env.dir, 'live.sqlite');
seedDb(db);
shiftReads(db, Math.floor(Date.now() / 1000) - 3600);
const pidsOf = (state: string) => (fs.existsSync(path.join(state, 'pids')) ? fs.readFileSync(path.join(state, 'pids'), 'utf8').split('\n').filter(Boolean).map(Number) : []);
const states: string[] = [];
after(() => {
  for (const s of states)
    for (const pid of pidsOf(s))
      try {
        process.kill(pid);
      } catch {
        /* gone */
      }
  env.cleanup();
});

let run = 0;
/** Run the deploy script with the stand-ins; returns its output, the calls the stand-ins saw and its TMPDIR. */
function deploy(args: string[], extra: Record<string, string | undefined> = {}) {
  run++;
  const state = path.join(env.dir, `state-${run}`);
  const tmp = path.join(env.dir, `tmp-${run}`);
  fs.mkdirSync(tmp, { recursive: true });
  states.push(state);
  const vars: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${FAKEBIN}${path.delimiter}${process.env.PATH}`,
    NODE: process.execPath,
    FAKE_NODE: process.execPath,
    TMPDIR: tmp,
    FAKE_VERCEL_STATE: state,
    FAKE_VERCEL_LOG: path.join(state, 'calls.log'),
    FAKE_GIT_COMMIT: COMMIT,
    FAKE_GIT_TAG: TAG,
    VERCEL_PROJECT: 'blast-radius-check',
    PUBLIC_CHECK_DB: db,
    BLAST_DB: path.join(env.dir, `configured-${run}.sqlite`),
    BLAST_FEATURES_DIR: FEATURES_DIR,
    BLAST_FEATURES: '',
    ...extra,
  };
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete vars[k];
  delete vars.NODE_TEST_CONTEXT;
  fs.mkdirSync(state, { recursive: true });
  const r = spawnSync('sh', [SCRIPT, ...args], { cwd: env.dir, env: vars as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 120_000 });
  const log = fs.existsSync(path.join(state, 'calls.log')) ? fs.readFileSync(path.join(state, 'calls.log'), 'utf8').trim().split('\n') : [];
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: log.filter((l) => l.startsWith('vercel ')), git: log.filter((l) => l.startsWith('git ')), tmp, configured: vars.BLAST_DB as string };
}

test('a dry run end to end: build, stage, deploy prebuilt, smoke test the deployment, promote it, attach the domain', () => {
  const r = deploy(['--domain', 'check.example.org']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, new RegExp(`1/6 code: commit ${COMMIT}, tag ${TAG}`));
  assert.match(r.out, /allow-list check passed/);
  for (const ok of ['GET / serves the page of this build', 'POST /api/check answers a known match as the index does', 'POST /api/check answers an unindexed address: not in the index', 'GET /api/check is refused (405)', 'a bad address is refused (400) without being echoed'])
    assert.ok(r.out.includes(`ok   ${ok}`), ok);
  assert.equal(r.calls.length, 3, r.calls.join('\n'));
  const [deployCall, promote, domain] = r.calls;
  assert.match(deployCall, /^vercel deploy --prebuilt --prod --skip-domain --yes --cwd \S+\/stage --project blast-radius-check$/);
  const url = r.out.match(/^ {4}(http:\/\/127\.0\.0\.1:\d+)$/m)![1];
  assert.equal(promote, `vercel promote ${url} --yes`);
  assert.equal(domain, 'vercel domains add check.example.org blast-radius-check');
  assert.deepEqual(r.git, ['git status --porcelain --untracked-files=normal', 'git rev-parse --verify HEAD', 'git describe --tags --exact-match HEAD', `git branch -r --contains ${COMMIT}`]);
  assert.deepEqual(fs.readdirSync(r.tmp), [], 'its work directory (the copy, the index, the stage) is gone');
  assert.equal(fs.existsSync(r.configured), false, 'the configured database was never opened');
  assert.match(r.out, /done: http:\/\/127\.0\.0\.1:\d+ is the production deployment/);
});

test('the daily refresh is the same command: no domain this time, the JSON output of non-interactive mode, a team scope', () => {
  const r = deploy([], { FAKE_VERCEL_JSON: '1', VERCEL_SCOPE: 'my-team', FAKE_GIT_TAG: '' });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, new RegExp(`1/6 code: commit ${COMMIT}\\n`), 'no tag at HEAD: the commit alone');
  assert.equal(r.calls.length, 2);
  assert.match(r.calls[0], / --project blast-radius-check --scope my-team$/);
  assert.match(r.calls[1], /^vercel promote http:\/\/127\.0\.0\.1:\d+ --yes --scope my-team$/);
});

test('a deployment that fails its smoke test is never promoted; a failed promotion fails the run', () => {
  const broken = deploy([], { FAKE_BROKEN_FUNCTION: '1' });
  assert.equal(broken.status, 1);
  assert.match(broken.out, /FAIL POST \/api\/check answers a known match as the index does: HTTP 500/);
  assert.deepEqual(broken.calls.map((c) => c.split(' ')[1]), ['deploy'], 'deployed, smoke-tested, not promoted');
  const noPromote = deploy([], { FAKE_VERCEL_FAIL: 'promote' });
  assert.equal(noPromote.status, 1);
  assert.deepEqual(noPromote.calls.map((c) => c.split(' ')[1]), ['deploy', 'promote']);
});

test('a stalled ingest stops the daily job before anything is deployed: the newest read 8 days old; ALLOW_STALE=1 deploys it anyway', () => {
  const stale = path.join(env.dir, 'stale.sqlite');
  seedDb(stale);
  shiftReads(stale, Math.floor(Date.now() / 1000) - 8 * 86_400);
  const stopped = deploy([], { PUBLIC_CHECK_DB: stale });
  assert.equal(stopped.status, 1);
  assert.match(stopped.out, /2\/6 build the index/);
  assert.match(stopped.out, /refusing to build a stale index: its newest contract read .* is 8\.0 days older than the copy/);
  assert.doesNotMatch(stopped.out, /3\/6/, 'nothing staged');
  assert.deepEqual(stopped.calls, [], 'nothing deployed or promoted: the live deployment keeps its snapshot');
  assert.deepEqual(fs.readdirSync(stopped.tmp), [], 'its work directory is gone');
  const forced = deploy([], { PUBLIC_CHECK_DB: stale, ALLOW_STALE: '1' });
  assert.equal(forced.status, 0, forced.out);
  assert.match(forced.out, /warning: its newest contract read .* building it anyway \(--allow-stale\)/);
  assert.deepEqual(forced.calls.map((c) => c.split(' ')[1]), ['deploy', 'promote']);
});

test('refusals before anything is built or deployed: a dirty tree, an unpushed HEAD, a bad domain, a missing or bad project', () => {
  const dirty = deploy([], { FAKE_GIT_STATUS: ' M src/cli.ts' });
  assert.equal(dirty.status, 1);
  assert.match(dirty.out, /uncommitted changes or untracked files/);
  assert.deepEqual(dirty.calls, []);
  const unpushed = deploy([], { FAKE_GIT_REMOTE: '' });
  assert.equal(unpushed.status, 1);
  assert.match(unpushed.out, /HEAD is on no remote branch/);
  assert.deepEqual(unpushed.calls, []);
  for (const bad of ['Check.Example.org', '1.2.3.4', 'a..b.org', 'nodot', '-x.example.org', 'x.example.org.', 'x.vercel.app', 'a;b.example.org', 'a b.org', '$(id).example.org', 'x.example.org\ny.example.org', `${'a'.repeat(64)}.org`]) {
    const r = deploy(['--domain', bad]);
    assert.equal(r.status, 1, bad);
    assert.match(r.out, /the domain must be|longer than 253|not a Vercel name/, bad);
    assert.deepEqual([...r.calls, ...r.git], [], `${bad}: nothing ran`);
  }
  const noProject = deploy([], { VERCEL_PROJECT: undefined });
  assert.notEqual(noProject.status, 0);
  assert.match(noProject.out, /set VERCEL_PROJECT/);
  const badProject = deploy([], { VERCEL_PROJECT: 'Bad Name' });
  assert.equal(badProject.status, 1);
  assert.match(badProject.out, /VERCEL_PROJECT must be/);
  assert.equal(deploy(['--bogus']).status, 2);
});

test('the deployment URL is read from either output of vercel deploy: the URL line, or the JSON document', async () => {
  const { deploymentUrl, deploymentBase } = await import('../src/features/public-check/smoke.ts');
  assert.equal(deploymentUrl('Vercel CLI 50.0.0\nhttps://blast-radius-check-abc123-team.vercel.app\n'), 'https://blast-radius-check-abc123-team.vercel.app');
  assert.equal(deploymentUrl(JSON.stringify({ status: 'ok', deployment: { url: 'blast-radius-check-abc123.vercel.app', productionUrl: 'check.example.org' } })), 'https://blast-radius-check-abc123.vercel.app');
  assert.equal(deploymentUrl(JSON.stringify({ deployment: { url: 'https://x-y.vercel.app' } })), 'https://x-y.vercel.app');
  assert.equal(deploymentUrl('Error: something\n'), null);
  assert.throws(() => deploymentBase('http://example.org'), /must be https/);
  assert.throws(() => deploymentBase('https://x.vercel.app/api/check'), /an origin/);
  assert.equal(deploymentBase('http://127.0.0.1:9/').href, 'http://127.0.0.1:9/');
});
