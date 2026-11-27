import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO, bootTest, prepareEnv, runCliChild } from './helpers.ts';

// The CLI runs as a real child process (stdout belongs to the test runner here), on this test's temp database.
const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'cases', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);
const { canonicalJson } = await import('../src/util/json.ts');

function cli(...args: string[]): { out: string; err: string; code: number } {
  const r = runCliChild(args);
  return { out: r.stdout, err: r.stderr, code: r.status ?? -1 };
}

/** The CLI in a child process that runs while this test keeps going (to play another process finishing a job). */
function cliAsync(args: string[], timeoutMs = 20_000): Promise<{ out: string; err: string; code: number | string }> {
  const childEnv: Record<string, string | undefined> = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.ts'), ...args], { env: childEnv as NodeJS.ProcessEnv });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (b: string) => (out += b));
  child.stderr.setEncoding('utf8').on('data', (b: string) => (err += b));
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ out, err, code: 'timeout' });
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ out, err, code: code ?? -1 });
    });
  });
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

let commits = 0;
function commit() {
  const n = commits++;
  const generatedAt = 1_690_000_123 + n;
  const results = [0, 1, 2].map((i) => ({ rank: i + 1, chainId: 1, address: A(7000 + n * 10 + i), name: `CliPool ${i}`, totalUsd: 3000 - i * 1000, securityContact: i === 0 ? 'sec@cli.example' : null, extras: {} }));
  const query = { compiler: '0.3.0' };
  const blocks = { '1': 17_802_130 };
  const canonical = canonicalJson({ version: 2, query, chains: [1], blocks, generatedAt, list: results.map((r) => [1, r.address, r.totalUsd]) });
  const listHash = sha(canonical);
  const id = listHash.slice(0, 16);
  d.prepare('INSERT INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    generatedAt,
    JSON.stringify(query),
    17_802_130,
    3,
    6000,
    listHash,
    JSON.stringify({ canonical, result: { query, chains: [1], blocks, block: 17_802_130, generatedAt, results, commitment: { id, listHash, version: 2 } } }),
  );
  return { id, listHash, results };
}

test('help lists the cases commands with their options', () => {
  const all = cli('--help');
  assert.equal(all.code, 0);
  assert.match(all.out, /\nCases\n/);
  for (const c of ['cases list', 'cases create', 'cases show', 'cases set', 'cases add', 'cases target', 'cases log', 'cases revalue', 'cases export', 'cases verify']) assert.ok(all.out.includes(c), c);
  const one = cli('cases', 'create', '--help');
  assert.match(one.out, /--from <value>\s+commitment id/);
  assert.match(one.out, /--severity <value>\s+critical \| high \| medium \| low/);
});

test('a case end to end from the command line', () => {
  const c0 = commit();
  const created = cli('cases', 'create', '--from', c0.id, '--title', 'CLI case', '--severity', 'high', '--limit', '2', '--json');
  assert.equal(created.code, 0, created.err);
  const c = JSON.parse(created.out).case;
  assert.equal(c.targets.total, 2);
  assert.equal(c.sources[0].listHash, c0.listHash);
  const [a, b] = c0.results.map((r) => r.address);

  const list = cli('cases', 'list');
  assert.match(list.out, new RegExp(`${c.id}\\s+high\\s+draft\\s+2\\s+2`));
  assert.equal(cli('cases', 'set', c.id, '--status', 'notifying').code, 0);
  const skip = cli('cases', 'set', c.id, '--status', 'closed');
  assert.equal(skip.code, 1);
  assert.match(skip.err, /notifying case can move to mitigating or draft only/);

  const t1 = cli('cases', 'target', c.id, 'ethereum', a, '--status', 'contacted', '--note', 'emailed the team');
  assert.equal(t1.code, 0, t1.err);
  assert.match(t1.out, /Ethereum \(1\) 0x0+1b58: contacted/);
  assert.equal(cli('cases', 'target', c.id, '1', a, '--note', 'they replied').code, 0);
  const notes = (d.prepare('SELECT notes FROM cases_targets WHERE case_id = ? AND address = ?').get(c.id, a) as { notes: string }).notes;
  assert.match(notes, /^\d{4}-\d{2}-\d{2} emailed the team\n\d{4}-\d{2}-\d{2} they replied$/, 'notes are appended, dated');
  assert.equal(cli('cases', 'target', c.id, '1', b, '--mitigation', 'paused').code, 0);
  const bad = cli('cases', 'target', c.id, '1', b, '--status', 'mitigated', '--mitigation', 'nuked');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /mitigation must be one of/);

  const appended = cli('cases', 'log', c.id, '--kind', 'contact-attempt', '--target', `1:${a}`, '--body', '{"channel":"email","to":"sec@cli.example","outcome":"sent"}', '--actor', 'alice');
  assert.equal(appended.code, 0, appended.err);
  assert.match(appended.out, /appended entry \d+ \(contact-attempt\) [0-9a-f]{64}/);
  assert.equal(cli('cases', 'log', c.id, '--kind', 'note', '--body', 'not json').code, 1);
  assert.equal(cli('cases', 'log', c.id, '--kind', 'note', '--target', `1:${b}`, '--body', '{"text":"first call <b>x</b> (see_this)"}').code, 0);
  const log = cli('cases', 'log', c.id);
  assert.match(log.out, /case-created/);
  assert.match(log.out, /alice\s+contact-attempt/);
  assert.match(log.out, /channel: email; outcome: sent; to: sec@cli\.example/, 'plain text in the terminal (the private view)');
  assert.match(log.out, /text: first call <b>x<\/b> \(see_this\)/);
  assert.doesNotMatch(log.out, /\\[@<>()_]/, 'no Markdown escapes');

  const show = cli('cases', 'show', c.id);
  assert.equal(show.code, 0, show.err);
  assert.match(show.out, /severity high · status notifying/);
  assert.match(show.out, /targets 2: contacted 1, mitigated 1/);

  const md = cli('cases', 'export', c.id, '--format', 'md');
  assert.match(md.out, /^# CLI case/);
  assert.match(md.out, /PRIVATE/);
  const pub = JSON.parse(cli('cases', 'export', c.id, '--public').out);
  assert.equal(pub.disclosed, false);
  assert.ok(!JSON.stringify(pub).includes(a) && !JSON.stringify(pub).includes('CLI case'));
  assert.equal(cli('cases', 'export', c.id, '--format', 'pdf').code, 1);

  const ok = cli('cases', 'verify', c.id);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /^ok: \d+ entries, head [0-9a-f]{64}/);
  // Tamper with the copy behind the triggers' back: verify exits 1 and names the entry.
  d.exec('DROP TRIGGER cases_log_no_update');
  d.prepare("UPDATE cases_log SET actor = 'mallory' WHERE case_id = ? AND seq = 2").run(c.id);
  d.exec("CREATE TRIGGER cases_log_no_update BEFORE UPDATE ON cases_log BEGIN SELECT RAISE(ABORT, 'cases_log is append-only'); END;");
  const broken = cli('cases', 'verify', c.id);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /BROKEN at entry 2: hash does not match/);
});

test('revalue from the command line (valuation served from the cache), and the error paths', () => {
  const c0 = commit();
  const created = JSON.parse(cli('cases', 'create', '--from', c0.id, '--title', 'revalue', '--json').out).case;
  const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 18600000, ?, 0, ?, ?)');
  for (const [i, r] of c0.results.entries()) put.run(r.address, i === 0 ? 5 : r.totalUsd, '[]', Math.floor(Date.now() / 1000));
  const r = cli('cases', 'revalue', created.id, '--block', '18600000');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /revalued 3 of 3 targets at Ethereum \(1\) block 18600000/);
  assert.match(r.out, /funds-moved candidates 1 \(1 new\)/);
  const nope = cli('cases', 'show', 'case_aaaaaaaaaaaaaaaa');
  assert.equal(nope.code, 1);
  assert.match(nope.err, /No such case/);
  assert.equal(cli('cases', 'create', '--title', 'x', '--from', 'ffffffffffffffff').code, 1);
  assert.match(cli('cases', 'create', '--from', c0.id).err, /--title is required/);
  const empty = cli('cases', 'create', '--title', 'by address', '--target', `base:${A(1)}`, '--target', `1:${A(2)}`);
  assert.equal(empty.code, 0, empty.err);
  assert.match(empty.out, /created case_[a-z2-7]{16} with 2 targets/);
  assert.match(empty.out, /public log: \/api\/cases\/public\/[a-z2-7]{26}/);
});

test('revalue joins a revalue another process already queued, and refuses one for another block', async () => {
  const c0 = commit();
  const created = JSON.parse(cli('cases', 'create', '--from', c0.id, '--title', 'joined', '--json').out).case;
  const t = Math.floor(Date.now() / 1000);
  // The server (another process, fresh heartbeat) has a revalue of this case at the latest block queued.
  d.prepare("INSERT INTO jobs(id, type, key, params, status, progress, log, created_at, runner_id, heartbeat_at) VALUES (?, 'cases:revalue', ?, ?, 'queued', '{}', '[]', ?, 'server-runner-00', ?)").run(
    'abcd000011112222',
    `cases:revalue:${created.id}`,
    JSON.stringify({ caseId: created.id, block: 'latest' }),
    t,
    t,
  );
  const other = cli('cases', 'revalue', created.id, '--block', '18600000');
  assert.equal(other.code, 1);
  assert.match(other.err, /at the latest block is already queued \(job abcd000011112222\)/);
  // Same request: the CLI waits for that job, reading its row, and prints its result once the server finishes it.
  const waiting = cliAsync(['cases', 'revalue', created.id]);
  setTimeout(() => {
    d.prepare("UPDATE jobs SET status = 'done', finished_at = ?, heartbeat_at = ?, result = ? WHERE id = 'abcd000011112222'").run(
      Math.floor(Date.now() / 1000),
      Math.floor(Date.now() / 1000),
      JSON.stringify({ caseId: created.id, targets: 3, revalued: 3, failed: 0, flagged: 1, newlyFlagged: 1, dismissed: 0, openFilled: 0, openUsd: 6000, nowUsd: 2005, blocks: { '1': 26_500_000 }, aborted: false, warnings: [] }),
    );
  }, 1500);
  const r = await waiting;
  assert.equal(r.code, 0, `${r.err}\n${r.out}`);
  assert.match(r.err, /already queued or running \(job abcd000011112222\); waiting for it/);
  assert.match(r.out, /revalued 3 of 3 targets at Ethereum \(1\) block 26500000/);
  assert.match(r.out, /funds-moved candidates 1 \(1 new\)/);
});
