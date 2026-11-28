// The public check's index builder (src/features/public-check/build.ts; docs/public-check.md), run the way the
// operator runs it: `public-check build` in a child process, with every feature loaded and every way out of the
// process blocked, on a seeded database that this process keeps open in WAL mode with writes not yet checkpointed
// (the app running). It must leave that database byte-identical (file and WAL), never open the configured one, make no
// outbound call, delete its copy (on errors too), give the four kinds of answer, agree with runQuery's matches for
// every preset, and write nothing but the index.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bootTest, prepareEnv, REPO, runCliChild } from './helpers.ts';
import { ADDR, MARKERS, READ_FIRST, READ_LAST, seed } from './fixtures/public-check/seed.ts';
import { CLI, COMMIT, FEATURES_DIR, TAG, childEnv, node, seedDb, shiftReads } from './fixtures/public-check/build-fixture.ts';

const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const { d } = await bootTest(env);
seed(d);
// one more write after the seed: the WAL holds frames the main file does not have yet
d.exec("INSERT INTO kv(k, v, updated_at) VALUES ('public-check:last-write', '1', 0)");

const engine = await import('../src/query/engine.ts');
const { PRESETS } = await import('../src/query/presets.ts');
const lookup = await import('../src/features/public-check/server/lookup.ts');

const NO_NETWORK = pathToFileURL(path.join(REPO, 'test', 'fixtures', 'public-check', 'no-network.mjs')).href;
const CHAINS = [1, 42161, 10, 8453];
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const dir = (name: string) => {
  const p = path.join(env.dir, name);
  fs.mkdirSync(p, { recursive: true });
  return p;
};

/** `public-check build` in a child: all features, the network blocked, its own TMPDIR, a configured database it must not open. */
function build(args: string[], name: string) {
  const tmp = dir(`${name}-tmp`);
  const netLog = path.join(env.dir, `${name}-network.log`);
  const configured = path.join(env.dir, `${name}-configured.sqlite`);
  const r = node(['--import', NO_NETWORK, CLI, 'public-check', 'build', ...args], childEnv({ BLAST_FEATURES: '', BLAST_FEATURES_DIR: FEATURES_DIR, BLAST_DB: configured, TMPDIR: tmp, NO_NETWORK_LOG: netLog }));
  return { ...r, tmp, netLog, configured };
}

const wal = `${env.dbFile}-wal`;
assert.ok(fs.statSync(wal).size > 0, 'the source database has frames in its WAL, as when the app runs');
const before = { db: sha(env.dbFile), wal: sha(wal), shmSize: fs.statSync(`${env.dbFile}-shm`).size };
const out = dir('out');
// (--allow-stale: the seed's reads are fixed in November 2026, more than 7 days ago by now; see the freshness test)
const built = build(['--db', env.dbFile, '--out', out, '--commit', COMMIT, '--tag', TAG, '--allow-stale', '--json'], 'main');
const indexFile = path.join(out, lookup.DATA_FILE);

test('the build succeeds with every outbound connection blocked, and makes no outbound call', () => {
  assert.equal(built.status, 0, built.stderr);
  assert.equal(fs.existsSync(built.netLog) ? fs.readFileSync(built.netLog, 'utf8') : '', '', 'nothing tried to leave the process');
  assert.match(built.stderr, /copied .* with VACUUM INTO/);
});

test('the source database is left byte-identical: its file and its WAL (the build only ever reads it)', () => {
  assert.equal(sha(env.dbFile), before.db, 'the database file');
  assert.equal(sha(wal), before.wal, 'its WAL');
  // the -shm is SQLite's shared-memory wal-index, not the database: every reader of a WAL database updates it
  assert.equal(fs.statSync(`${env.dbFile}-shm`).size, before.shmSize);
  // and the copy saw the write still in the WAL
  assert.equal(JSON.parse(built.stdout).chains[0].indexed, 20);
});

test('the build never opens the configured database (Command.openDb false), and deletes its copy', () => {
  assert.equal(fs.existsSync(built.configured), false, 'BLAST_DB was never opened (openDb would have created it)');
  assert.deepEqual(fs.readdirSync(built.tmp), [], 'the temporary copy is gone');
  assert.deepEqual(fs.readdirSync(out), [lookup.DATA_FILE], 'one file, nothing beside it');
});

test('every other command still opens the configured database first (the normal app is unchanged)', () => {
  const configured = path.join(env.dir, 'stats-configured.sqlite');
  const r = runCliChild(['stats'], { BLAST_DB: configured });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(configured), 'stats opened (and so created) the configured database');
});

test('the four kinds of answer: a match (and how), checked with no match, in the index but not checkable, not in the index', () => {
  const index = lookup.parseIndex(fs.readFileSync(indexFile));
  const at = (a: string, chain = 1) => lookup.checkAddress(index, Buffer.from(a.slice(2), 'hex'), chain).chains[0];
  // a match, by each of the engine's ways of reaching code
  assert.deepEqual(at(ADDR.vyper), {
    chainId: 1,
    chain: 'Ethereum',
    inIndex: true,
    checkable: true,
    how: 'source',
    matches: [{ signature: 'vyper-2023', title: 'Vyper reentrancy lock bug', kind: 'direct', deployments: { total: 5, onChain: 4 } }],
  });
  assert.deepEqual([at(ADDR.clone).how, at(ADDR.clone).matches[0].kind], ['implementation', 'clone']);
  assert.deepEqual([at(ADDR.proxy).how, at(ADDR.proxy).matches[0].kind], ['implementation', 'proxy']);
  assert.deepEqual([at(ADDR.twin).how, at(ADDR.twin).matches[0].kind], ['same-code', 'same-code']);
  assert.deepEqual(at(ADDR.erc2771).matches.map((m) => [m.signature, m.kind, m.deployments.total]), [['erc2771-multicall-2023', 'direct', 1]]);
  assert.deepEqual(at(ADDR.arbVyper, 42161).matches.map((m) => [m.signature, m.kind, m.deployments.onChain]), [['vyper-2023', 'direct', 1]]);
  // checked, no match (delegatecall in their sources, but each runs its own code: 5 KB of it, or analyzed code with no
  // live DELEGATECALL; and a wallet of 2 KB or more, whose DELEGATECALL runs its owner's scripts, on its own source)
  assert.deepEqual(at(ADDR.plain), { chainId: 1, chain: 'Ethereum', inIndex: true, checkable: true, how: 'source', matches: [] });
  assert.deepEqual(at(ADDR.adminLike), { chainId: 1, chain: 'Ethereum', inIndex: true, checkable: true, how: 'source', matches: [] });
  assert.deepEqual(at(ADDR.wallet), { chainId: 1, chain: 'Ethereum', inIndex: true, checkable: true, how: 'source', matches: [] }, 'over the shell size');
  // in the index, cannot be checked, and why
  const why = (a: string) => {
    const c = at(a);
    assert.equal(c.inIndex, true);
    assert.equal(c.checkable, false);
    assert.deepEqual(c.matches, []);
    return c.reason;
  };
  assert.equal(why(ADDR.unverified), 'unverified');
  assert.equal(why(ADDR.proxyToUnverified), 'implementation-unverified');
  assert.equal(why(ADDR.verifiedProxyToUnverified), 'implementation-unverified', 'a verified proxy is checkable only through its implementation');
  // a verified proxy the index found no implementation for is not checked on its own source, which is only the proxy:
  // nor is a copy of its code, a proxy pointing at a proxy, a Vyper forwarder, or a proxy with a lookup layer (1-2 KB)
  assert.equal(why(ADDR.shell), 'implementation-unverified', 'a proxy shell');
  assert.equal(why(ADDR.shellTwin), 'implementation-unverified', 'the code of a proxy shell');
  assert.equal(why(ADDR.proxyToProxy), 'implementation-unverified', 'a proxy whose implementation is a proxy');
  assert.equal(why(ADDR.vyperShell), 'implementation-unverified', 'a Vyper forwarder');
  assert.equal(why(ADDR.lookupProxy), 'implementation-unverified', 'a proxy of 1 KB or more');
  assert.equal(why(ADDR.queued), 'not-read');
  assert.equal(why(ADDR.failed), 'read-failed');
  assert.equal(why(ADDR.nocode), 'no-code');
  // not in the index: an address it does not hold, one it holds on another chain, and Polygon, which is not published
  assert.deepEqual(at(ADDR.absent), { chainId: 1, chain: 'Ethereum', inIndex: false, checkable: false, matches: [] });
  assert.equal(at(ADDR.arbVyper, 1).inIndex, false);
  assert.deepEqual(index.meta.chains.map((c) => c.id), CHAINS);
  assert.equal(lookup.parseChain(index, 137), false);
  assert.equal(lookup.parseChain(index, 'polygon'), false);
  assert.equal(lookup.checkAddress(index, Buffer.from(ADDR.polygonVyper.slice(2), 'hex')).chains.some((c) => c.inIndex), false);
});

test('the index agrees with runQuery for every preset: the same deployments, match kinds and counts, on the four chains', async () => {
  const index = lookup.parseIndex(fs.readFileSync(indexFile));
  const fromIndex = new Map<string, Set<string>>();
  for (const e of lookup.entries(index)) for (const m of e.matches) (fromIndex.get(m.signature) ?? fromIndex.set(m.signature, new Set()).get(m.signature)!).add(`${e.chainId}:${e.address}:${m.kind}`);
  assert.equal(index.meta.signatures.length, PRESETS.length);
  for (const p of PRESETS) {
    // the preset's code conditions, as the private app runs them, without its block and without valuation
    const { block: _b, chains: _c, label: _l, ...conditions } = p.query;
    const r = await engine.runQuery({ ...conditions, chains: CHAINS, value: false, limit: 1_000_000 });
    const want = new Set(r.results.map((x) => `${x.chainId}:${x.address}:${x.match}`));
    assert.ok(want.size > 0, `${p.id} matches something in the fixture`);
    assert.deepEqual([...(fromIndex.get(p.id) ?? [])].sort(), [...want].sort(), p.id);
    const sig = index.meta.signatures.find((s) => s.id === p.id)!;
    assert.equal(sig.deployments.total, r.counts.deployments);
    for (const c of CHAINS) assert.equal(sig.deployments.byChain[String(c)], r.byChain[String(c)].deployments, `${p.id} on ${c}`);
    assert.equal(sig.title, p.title);
    assert.equal(sig.date, p.date);
    assert.deepEqual(sig.sources, p.sources);
  }
  // the coverage counts are the engine's
  const cov = engine.coverage(CHAINS);
  for (const c of index.meta.chains) {
    assert.equal(c.indexed, cov.byChain[String(c.id)].indexed);
    assert.equal(c.verified, cov.byChain[String(c.id)].verified);
  }
});

test('the data file holds the index and its metadata, and nothing else: no source, names, contacts, code hashes or kv', () => {
  const text = fs.readFileSync(indexFile, 'utf8');
  const file = JSON.parse(text);
  assert.deepEqual(Object.keys(file).sort(), ['builtAt', 'chains', 'code', 'format', 'kinds', 'signatures', 'snapshotAt', 'version']);
  for (const m of Object.values(MARKERS)) assert.equal(text.includes(m), false, `${m} is not in the data file`);
  assert.equal(/0x[0-9a-f]{40}/i.test(text), false, 'addresses only as packed bytes, never as text');
  assert.deepEqual(file.code, { commit: COMMIT, tag: TAG });
  const eth = file.chains[0];
  assert.deepEqual(eth.reads, { first: READ_FIRST, last: READ_LAST }, 'when the index read the chain: contracts.fetched_at');
  assert.deepEqual(eth.factoryScans, { factories: 2, min: 21_000_100, max: 21_000_200 }, 'the blocks its finished factory scans reached');
  assert.equal(file.chains[3].thin, true, 'Base, with one contract, is thin');
  assert.equal(file.chains[0].thin, false);
  assert.ok(file.snapshotAt <= file.builtAt);
  assert.ok(Math.abs(file.snapshotAt - Date.now() / 1000) < 600, 'the snapshot time is when the copy was taken');
  // the summary on stdout says what was built, for the deploy log
  const summary = JSON.parse(built.stdout);
  assert.equal(summary.sha256, sha(indexFile));
  assert.deepEqual(summary.signatures.map((s: { id: string }) => s.id), PRESETS.map((p) => p.id));
  assert.equal(summary.statusFromMatch, 0);
});

test('a stale index is refused: a newest contract read more than 7 days older than the copy stops the build, unless --allow-stale', () => {
  const now = Math.floor(Date.now() / 1000);
  const fresh = path.join(dir('fresh-db'), 'live.sqlite');
  seedDb(fresh);
  shiftReads(fresh, now - 3600);
  const ok = build(['--db', fresh, '--out', dir('fresh-out'), '--json'], 'fresh');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).newestRead, now - 3600, 'the summary names the newest read');
  assert.doesNotMatch(ok.stderr, /stale index|building it anyway/);
  const stale = path.join(dir('stale-db'), 'live.sqlite');
  seedDb(stale);
  shiftReads(stale, now - 8 * 86_400);
  const refused = build(['--db', stale, '--out', dir('stale-out'), '--json'], 'stale');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /refusing to build a stale index: its newest contract read \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\) is 8\.0 days older than the copy, more than the 7 days/);
  assert.match(refused.stderr, /--allow-stale/);
  assert.deepEqual(fs.readdirSync(path.join(env.dir, 'stale-out')), [], 'no index written');
  assert.deepEqual(fs.readdirSync(refused.tmp), [], 'and no copy left');
  const allowed = build(['--db', stale, '--out', dir('stale-allowed-out'), '--allow-stale', '--json'], 'stale-allowed');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stderr, /warning: its newest contract read .* is 8\.0 days older than the copy; building it anyway \(--allow-stale\)/);
  assert.ok(fs.existsSync(path.join(env.dir, 'stale-allowed-out', lookup.DATA_FILE)));
});

test('a failed build leaves no copy and no output behind (here: the output path is a file)', () => {
  const blocker = path.join(env.dir, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const r = build(['--db', env.dbFile, '--out', blocker], 'failing');
  assert.equal(r.status, 1);
  assert.deepEqual(fs.readdirSync(r.tmp), [], 'the copy is deleted on errors too');
  assert.equal(fs.readFileSync(blocker, 'utf8'), 'x');
  const missing = build(['--db', path.join(env.dir, 'nope.sqlite'), '--out', dir('never')], 'missing');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no database at/);
  assert.deepEqual(fs.readdirSync(missing.tmp), []);
  assert.deepEqual(fs.readdirSync(path.join(env.dir, 'never')), []);
  const badCommit = build(['--db', env.dbFile, '--out', dir('never'), '--commit', 'HEAD'], 'bad-commit');
  assert.equal(badCommit.status, 1);
  assert.match(badCommit.stderr, /--commit must be a full commit hash/);
});

test('every preset has public wording, and a preset without it, or that is no code signature, is refused', async () => {
  const words = await import('../src/features/public-check/signatures.ts');
  const b = await import('../src/features/public-check/build.ts');
  for (const p of PRESETS) {
    const w = words.publicWords(p);
    assert.ok(w.summary && w.conditions && w.caveat, p.id);
    assert.doesNotMatch(w.summary, /Valued here/, 'no historical block in the public wording');
  }
  const caveat = words.PUBLIC_WORDS['erc2771-multicall-2023'].caveat;
  assert.match(caveat, /fixed versions inherit both and match too/, 'say that the fixed OpenZeppelin releases match');
  // OpenZeppelin's disclosure: exposed with "an enabled trusted forwarder, or the ability to create one", by anyone who
  // can call the forwarder; and other Multicalls can have the bug too
  assert.match(caveat, /its Multicall lacks that fix \(an older OpenZeppelin Multicall, or another one that drops the forwarded sender\)/);
  assert.match(caveat, /it trusts a forwarder, or someone can make it trust one: anyone who can get a request through that forwarder can then act as any other address/);
  assert.doesNotMatch(caveat, /predates the fix|anyone can sign/, 'no narrower condition than the disclosure’s');
  const fake = { ...PRESETS[0], id: 'new-2027' };
  assert.throws(() => words.publicWords(fake), /has no public wording/);
  assert.deepEqual(b.signatureQuery(PRESETS[0]), { language: 'vyper', compiler: '0.2.15 || 0.2.16 || 0.3.0', features: ['vy:nonreentrant-shared-key'], chains: CHAINS, value: false, limit: 100_000_000 });
  assert.throws(() => b.signatureQuery({ ...PRESETS[0], query: { sameCodeAs: ADDR.vyper } }), /query by example/);
  assert.throws(() => b.signatureQuery({ ...PRESETS[0], query: { features: ['code:delegatecall'] } }), /code:\* features/);
});
