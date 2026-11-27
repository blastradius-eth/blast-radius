/**
 * watch on the command line: `watch add | list | run | alerts | webhook ... | discover`, each in a child process on
 * this test's temp database (the CLI runs watchlists in its own process, so cron can drive it without a server).
 * Queries here are valued off, so no command touches the network.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'watch', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const A = `0x${'a'.repeat(40)}`;
const B = `0x${'b'.repeat(40)}`;
function seed(address: string, name: string) {
  seedContract(d, { chain: 1, address, name, sources: `S-${name}`, code: `H-${name}` });
  d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'test:cli')").run(address);
}
seed(A, 'PoolA');

const cli = (...args: string[]) => runCliChild(args);

test('help: every watch command documents its options', () => {
  const all = cli('--help');
  assert.equal(all.status, 0);
  assert.match(all.stdout, /\nWatch\n {2}watch add --name N \(--preset P \| --query JSON\)/);
  for (const c of ['watch run <id> | --due', 'watch alerts [--unread]', 'watch webhook add <url>', 'watch discover --chain C']) assert.ok(all.stdout.includes(c), c);
  const add = cli('watch', 'add', '--help');
  assert.match(add.stdout, /--every <value>\s+interval: 5m, 1h, 6h \(default\)/);
});

test('watch add, list, run (baseline, then a new match), alerts, run --due', () => {
  const q = JSON.stringify({ features: ['test:cli'], value: false });
  const add = cli('watch', 'add', '--name', 'CLI pools', '--query', q, '--every', '1h');
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /^watchlist 1 "CLI pools": test:cli on chains 1, every 1h/);
  assert.match(add.stdout, /due now/);
  const preset = cli('watch', 'add', '--name', 'Vyper 2023', '--preset', 'vyper-2023', '--disabled', '--min-usd', '100k');
  assert.equal(preset.status, 0, preset.stderr);
  assert.match(preset.stdout, /watchlist 2 "Vyper 2023": vyper · 0\.2\.15 \|\| 0\.2\.16 \|\| 0\.3\.0 · vy:nonreentrant-shared-key on chains 1, every 6h \(turned off\)/);

  for (const [args, re] of [
    [['watch', 'add', '--query', q], /name is required/],
    [['watch', 'add', '--name', 'x'], /exactly one of --preset or --query/],
    [['watch', 'add', '--name', 'x', '--preset', 'nope'], /unknown preset/],
    [['watch', 'add', '--name', 'x', '--query', '{not json'], /--query must be JSON/],
    [['watch', 'add', '--name', 'x', '--query', q, '--every', '1m'], /at least 5m/],
    [['watch', 'run', '99'], /No watchlist 99/],
    [['watch', 'run'], /watch run <id> \| --due/],
    [['watch', 'alerts', '--kind', 'bogus'], /--kind must be one of/],
  ] as const) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, re, args.join(' '));
  }

  const list = cli('watch', 'list');
  assert.match(list.stdout, /1 {2}CLI pools\s+1h\s+yes/);
  assert.match(list.stdout, /2 {2}Vyper 2023\s+6h\s+no/);
  const json = JSON.parse(cli('watch', 'list', '--json').stdout);
  assert.deepEqual(
    json.map((l: { id: number; rules: { minUsd: number } }) => [l.id, l.rules.minUsd]),
    [
      [1, 0],
      [2, 100000],
    ],
  );

  const r1 = cli('watch', 'run', '1');
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /watchlist 1: run 1 baseline, 1 deployments, \$0, baseline set \(no alerts on a first run\), commitment [0-9a-f]{16}/);
  seed(B, '<b>PoolB</b>');
  const r2 = cli('watch', 'run', '1');
  assert.match(r2.stdout, /watchlist 1: run 2 ok, 2 deployments, \$0, 1 new, 0 gone, 0 up, 0 down/);

  const unread = cli('watch', 'alerts', '--unread');
  assert.match(unread.stdout, /\* new-match\s+CLI pools\s+1:0xb{40}\s+<b>PoolB<\/b> \$0/);
  assert.match(unread.stdout, /1 of 1 shown; 1 unread/);
  const marked = JSON.parse(cli('watch', 'alerts', '--json', '--mark-read').stdout);
  assert.deepEqual([marked.alerts.length, marked.alerts[0].kind], [1, 'new-match']);
  assert.match(cli('watch', 'alerts', '--unread').stdout, /no unread alerts/);

  // Both runs moved the next run an hour out; the other watchlist is off: nothing is due.
  assert.match(cli('watch', 'run', '--due').stdout, /nothing due/);
  d.prepare('UPDATE watch_lists SET next_run_at = 0 WHERE id = 1').run();
  const due = cli('watch', 'run', '--due');
  assert.match(due.stdout, /watchlist 1: run 3 ok, 2 deployments/);
  assert.equal(cli('watch', 'run', '1', '--due').status, 1, 'an id or --due, not both');
});

// A public IP literal needs no DNS lookup when saved (names are resolved once), and nothing is ever sent to it here.
const HOOK = 'https://93.184.216.34';

test('watch webhook add | list | test: https only, the secret printed once, linked to watchlists', () => {
  const bad = cli('watch', 'webhook', 'add', `${HOOK.replace('https', 'http')}/x`);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /webhooks must use https/);
  for (const url of ['https://localhost./x', 'https://metadata/computeMetadata/v1/', 'https://hooks.example.invalid/x']) {
    const r = cli('watch', 'webhook', 'add', url);
    assert.equal(r.status, 1, url);
    assert.match(r.stderr, /not on the public internet/, url);
  }
  const add = cli('watch', 'webhook', 'add', `${HOOK}/services/abc/TOKENwxyz`, '--name', 'Team', '--watch', '1');
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /^webhook 1 "Team" -> https:\/\/93\.184\.216\.34\/…wxyz for watchlists 1/);
  const secret = add.stdout.match(/secret \(shown once, store it now\): (whsec_[\w-]+)/)?.[1];
  assert.ok(secret);
  assert.match(add.stdout, /X-Blast-Delivery \+ "\." \+ X-Blast-Timestamp \+ "\." \+ raw body/);
  const list = cli('watch', 'webhook', 'list');
  assert.match(list.stdout, /1 {2}Team\s+https:\/\/93\.184\.216\.34\/…wxyz\s+on/);
  assert.ok(!list.stdout.includes(secret!) && !list.stdout.includes('TOKENwxyz'));
  assert.ok(!cli('watch', 'webhook', 'list', '--json').stdout.includes(secret!));
  assert.equal(cli('watch', 'webhook', 'add', `${HOOK}/y`, '--watch', '99').status, 1, 'an unknown watchlist');
  assert.equal(cli('watch', 'webhook', 'test').status, 1);
});

test('the CLI never prints terminal control characters from data (names, regexes, errors): termLine / termJson', () => {
  const ESC = '\u001b';
  const nameRegex = `${ESC}]0;PWNED-TITLE\u0007${ESC}\\[2J|Pool`;
  const add = cli('watch', 'add', '--name', `Evil\u202e${ESC}[2Kname\u009b`, '--query', JSON.stringify({ nameRegex, value: false }), '--every', '1h');
  assert.equal(add.status, 0, add.stderr);
  const evil = Number(add.stdout.match(/^watchlist (\d+)/)?.[1]);
  d.prepare("INSERT INTO watch_alerts(watch_id, run_id, kind, chain_id, address, details, created_at) VALUES (?, NULL, 'new-match', 1, ?, ?, ?)").run(
    evil,
    A,
    JSON.stringify({ name: `Pool\u202e\u009b31m${ESC}[2K`, usd: 5 }),
    Math.floor(Date.now() / 1000),
  );
  const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
  for (const args of [
    ['watch', 'list'],
    ['watch', 'list', '--json'],
    ['watch', 'alerts', '--watch', String(evil)],
    ['watch', 'alerts', '--watch', String(evil), '--json'],
  ]) {
    const r = cli(...args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.ok(!unsafe.test(r.stdout), `${args.join(' ')} printed a control character`);
  }
  assert.ok(cli('watch', 'list', '--json').stdout.includes('"Evil [2Kname"'), 'the name is stored plain: its control and bidi characters became spaces');
  assert.match(cli('watch', 'alerts', '--watch', String(evil), '--json').stdout, /\\u202e/, 'JSON keeps a contract name’s character, escaped');
  d.prepare('DELETE FROM watch_alerts WHERE watch_id = ?').run(evil);
  d.prepare('UPDATE watch_lists SET enabled = 0 WHERE id = ?').run(evil);
});

test('watch discover: needs a chain, refuses bad budgets (no network spent)', () => {
  assert.match(cli('watch', 'discover').stderr, /--chain is required/);
  assert.match(cli('watch', 'discover', '--chain', 'nowhere').stderr, /Unknown chain/);
  assert.match(cli('watch', 'discover', '--chain', 'ethereum', '--pages', '0').stderr, /maxPages must be a whole number from 1 to 20/);
  assert.match(cli('watch', 'discover', '--chain', 'ethereum', '--language', 'cairo').stderr, /language must be/);
  assert.match(cli('watch', 'discover', '--chain', 'ethereum', '--max-calls', 'many').stderr, /maxEtherscanCalls must be/);
});
