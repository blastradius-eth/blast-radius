import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'cases', featuresDir });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const model = await import('../src/features/cases/model.ts');
const chain = await import('../src/features/cases/chain.ts');
const metrics = await import('../src/features/cases/metrics.ts');
const exp = await import('../src/features/cases/export.ts');
const reval = await import('../src/features/cases/revalue.ts');
const stored = await import('../src/features/cases/stored.ts');
const { canonicalJson } = await import('../src/util/json.ts');
const jobs = await import('../src/core/jobs.ts');
const registry = await import('../src/core/registry.ts');

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

// Private strings that must never reach the public log, and the error messages.
const SECRET = {
  title: 'TITLE-Vyper-lock-7f3a',
  summary: 'SUMMARY-reentrancy-91bc',
  note: 'NOTE-private-c0de',
  contact: 'security@victim-protocol.example',
  team: 'TEAM-SECRET-NAME',
  reply: 'REPLY-we-will-patch-5ecret',
  to: 'to-handle-secret',
  name: 'PoolName-PRIVATE',
};

type Row = Record<string, unknown> & { chainId: number; address: string; totalUsd: number };
let seqNo = 0;
/** A stored commitment (what POST /api/query writes), with the given rows. */
function commit(rows: Partial<Row>[], opts: { chains?: number[]; blocks?: Record<string, number | null>; partial?: boolean } = {}) {
  const chains = opts.chains ?? [1];
  const blocks = opts.blocks ?? { '1': 17_802_130 };
  const generatedAt = 1_690_000_000 + seqNo++;
  const results = rows.map((r, i) => ({
    rank: i + 1,
    chainId: 1,
    address: A(1000 + seqNo * 100 + i),
    name: `Pool ${i + 1}`,
    totalUsd: 1000 * (rows.length - i),
    heldUsd: 1000 * (rows.length - i),
    tokenUsd: 0,
    securityContact: null,
    extras: {},
    ...r,
  })) as Row[];
  const query = { compiler: '0.3.0', label: `fixture ${seqNo}` };
  const version = opts.partial === undefined ? 2 : 3;
  const canonical = canonicalJson({ version, query, chains, blocks, generatedAt, list: results.map((r) => [r.chainId, r.address, Math.round(r.totalUsd)]), partial: opts.partial });
  const listHash = sha(canonical);
  const id = listHash.slice(0, 16);
  const result = { query, chains, blocks, block: blocks[String(chains[0])] ?? null, generatedAt, results, commitment: { id, listHash, version }, warnings: [], partial: opts.partial };
  d.prepare('INSERT OR REPLACE INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    generatedAt,
    JSON.stringify(query),
    result.block,
    results.length,
    results.reduce((s, r) => s + r.totalUsd, 0),
    listHash,
    JSON.stringify({ canonical, result }),
  );
  return { id, listHash, results };
}

const status = (e: unknown) => (e as { status?: number }).status;
const throwsStatus = (fn: () => unknown, code: number, re?: RegExp) =>
  assert.throws(fn, (e: unknown) => {
    assert.equal(status(e), code, `expected HTTP ${code}, got ${status(e)}: ${(e as Error).message}`);
    if (re) assert.match((e as Error).message, re);
    return true;
  });

test('the feature loads alone, registers its parts and creates its tables and guards', () => {
  assert.deepEqual(
    loaded.map((f) => [f.name, f.ok]),
    [['cases', true]],
  );
  const reg = loaded[0].registered;
  assert.equal(reg.migrations, 4);
  assert.equal(reg.jobs, 1);
  assert.ok(reg.routes >= 16 && reg.commands >= 10, JSON.stringify(reg));
  for (const t of ['cases', 'cases_sources', 'cases_targets', 'cases_log']) assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t);
  const cols = (d.prepare('PRAGMA table_info(cases_targets)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('funds_moved_dismissed_at') && cols.includes('funds_moved_dismissed_usd'), 'migration 113 adds the dismissal columns');
  for (const i of ['cases_slug', 'cases_status', 'cases_targets_addr', 'cases_targets_status', 'cases_log_target', 'cases_sources_commitment'])
    assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(i), i);
  const pub = registry.routes().filter((r) => r.public && registry.ownerOf(r) === 'feature:cases');
  assert.equal(pub.length, 1, 'exactly one public route of ours');
  assert.equal(pub[0].method, 'GET');
  assert.ok(pub[0].path.test('/api/cases/public/abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!pub[0].path.test('/api/cases/public/abcdefghijklmnopqrstuvwxy'), 'the slug is exactly 26 characters');
  for (const r of registry.routes().filter((x) => registry.ownerOf(x) === 'feature:cases')) {
    assert.ok(r.describe, `${r.method} ${r.path.source} has a describe`);
    assert.ok(!r.path.flags, 'no flags');
  }
});

test('ids and public slugs are unguessable base32', () => {
  assert.equal(model.base32(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff])), '77777777');
  assert.equal(model.base32(new Uint8Array([0, 0, 0, 0, 0])), 'aaaaaaaa');
  const ids = new Set(Array.from({ length: 200 }, () => model.newCaseId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, /^case_[a-z2-7]{16}$/);
  const slugs = new Set(Array.from({ length: 200 }, () => model.newSlug()));
  assert.equal(slugs.size, 200);
  for (const s of slugs) assert.match(s, /^[a-z2-7]{26}$/);
});

test('creating a case from a commitment snapshots value, contacts and controls, and logs the list hash first', () => {
  const c0 = commit([
    {
      name: SECRET.name,
      securityContact: 'fallback@x.example',
      extras: {
        contacts: { team: { name: SECRET.team, source: 'labels', key: 't' }, contacts: [{ kind: 'email', value: SECRET.contact, source: 'security.txt' }], securityTxt: 'https://x.example/.well-known/security.txt', confidence: 'high' },
        controls: { summary: 'owner can pause', owner: A(7), paused: false, pausable: true, junk: 'dropped' },
      },
    },
    { securityContact: 'https://example.org/security' },
    {},
  ]);
  const { case: c, added, capped } = model.createCase({ title: SECRET.title, severity: 'critical', summary: SECRET.summary, from: c0.id }, 'tester');
  assert.equal(added, 3);
  assert.equal(capped, false);
  assert.match(c.id, /^case_[a-z2-7]{16}$/);
  assert.equal(c.status, 'draft');
  assert.equal(c.severity, 'critical');
  const v = model.caseView(c);
  assert.equal(v.sources.length, 1);
  assert.equal(v.sources[0].listHash, c0.listHash);
  assert.equal(v.targets.total, 3);
  assert.equal(v.targets.byStatus.new, 3);
  assert.equal(v.targets.valueOpenUsd, 6000);
  assert.deepEqual(v.transitions, { advance: 'notifying', back: null });

  const t1 = model.listTargets(c.id).targets[0];
  assert.equal(t1.address, c0.results[0].address);
  assert.equal(t1.rank, 1);
  assert.equal(t1.valueOpenUsd, 3000);
  assert.equal(t1.valueOpenBlock, 17_802_130);
  assert.equal(t1.team, SECRET.team);
  assert.equal(t1.contacts?.from, 'contacts');
  assert.deepEqual(
    t1.contacts?.list.map((x) => x.value),
    [SECRET.contact, 'fallback@x.example'],
    'enricher contacts first, the declared securityContact added',
  );
  assert.deepEqual(t1.controls, { summary: 'owner can pause', owner: A(7), paused: false, pausable: true }, 'only the known control keys');
  const t2 = model.listTargets(c.id).targets[1];
  const listTime = (model.caseSources(c.id)[0].generatedAt ?? 0) as number;
  assert.deepEqual(t2.contacts, {
    from: 'source',
    team: null,
    list: [{ kind: 'url', value: 'https://example.org/security', source: 'source code', scope: 'contract' }],
    securityTxt: null,
    confidence: null,
    securityContact: 'https://example.org/security',
    asOf: listTime,
    pending: [],
    job: null,
    reachable: true,
  });
  assert.equal(t1.contacts?.asOf, listTime, 'contacts read from a stored result are as of the query');
  assert.equal(model.listTargets(c.id).targets[2].contacts, null);

  const log = model.listLog(c.id);
  assert.deepEqual(
    log.map((e) => e.kind),
    ['case-created', 'targets-added'],
  );
  assert.equal(log[0].actor, 'tester');
  assert.deepEqual((log[0].body?.sources as { listHash: string }[])[0].listHash, c0.listHash, 'the first entry records the list hash');
  assert.deepEqual(log[0].private, ['summary']);
  assert.equal(log[0].prev, chain.GENESIS);
  assert.equal(log[1].prev, log[0].hash);
  assert.deepEqual(log[1].body?.targets, c0.results.map((r) => [1, r.address, Math.round(r.totalUsd)]), 'in the commitment list format');
  assert.ok(model.verifyCase(c.id).ok);
});

test('a subset by [chainId, address] pairs or by rank, the top N, and the error cases', () => {
  const c0 = commit([{}, {}, {}, {}, {}]);
  const pairs = model.createCase({ title: 'pairs', from: c0.id, targets: [[1, c0.results[3].address.toUpperCase().replace('0X', '0x')], ['ethereum', c0.results[1].address]] }, 'x');
  assert.deepEqual(
    model.listTargets(pairs.case.id).targets.map((t) => t.rank),
    [2, 4],
  );
  const ranks = model.createCase({ title: 'ranks', from: c0.id, ranks: [5, 1] }, 'x');
  assert.deepEqual(
    model.listTargets(ranks.case.id).targets.map((t) => t.rank),
    [1, 5],
  );
  const top = model.createCase({ title: 'top', from: c0.id, limit: 2 }, 'x');
  assert.equal(top.added, 2);
  throwsStatus(() => model.createCase({ title: 'x', from: c0.id, targets: [[1, A(424242)]] }, 'x'), 400, /1 of the requested targets are not in this list/);
  throwsStatus(() => model.createCase({ title: 'x', from: c0.id, ranks: [9] }, 'x'), 400, /ranks are not in this list/);
  throwsStatus(() => model.createCase({ title: 'x', from: 'ffffffffffffffff' }, 'x'), 404, /Unknown commitment/);
  throwsStatus(() => model.createCase({ title: 'x', from: 'nope' }, 'x'), 400, /commitment id/);
  throwsStatus(() => model.createCase({ title: 'x', ranks: [1] }, 'x'), 400, /ranks need from/);
  throwsStatus(() => model.createCase({ title: 'x', from: c0.id, limit: 0 }, 'x'), 400, /limit/);
  throwsStatus(() => model.createCase({ title: 'x', from: c0.id, targets: [[1, 'not-an-address']] }, 'x'), 400, /address/);
  throwsStatus(() => model.createCase({ title: 'x', from: c0.id, targets: [['nochain', A(1)]] }, 'x'), 400, /Unknown chain/);
});

test('a commitment stored brotli-compressed (results_br) reads the same', () => {
  const c0 = commit([{}, {}]);
  const row = d.prepare('SELECT results FROM commitments WHERE id = ?').get(c0.id) as { results: string };
  const hasBr = (d.prepare('PRAGMA table_info(commitments)').all() as { name: string }[]).some((c) => c.name === 'results_br');
  if (!hasBr) return; // a core before migration 008
  d.prepare("UPDATE commitments SET results = '', results_br = ? WHERE id = ?").run(zlib.brotliCompressSync(Buffer.from(row.results)), c0.id);
  const { case: c, added } = model.createCase({ title: 'compressed', from: c0.id }, 'x');
  assert.equal(added, 2);
  assert.equal(model.caseSources(c.id)[0].listHash, c0.listHash);
  d.prepare("UPDATE commitments SET results = '', results_br = ? WHERE id = ?").run(Buffer.from('not brotli'), c0.id);
  throwsStatus(() => model.createCase({ title: 'broken', from: c0.id }, 'x'), 422, /no readable result/);
});

test('a source list keeps its version, partial flag and canonical string, even after the stored result is pruned', () => {
  const c0 = commit([{}, {}], { partial: true });
  const { case: c } = model.createCase({ title: 'partial list', from: c0.id }, 'x');
  const [src] = model.caseSources(c.id);
  assert.equal(src.version, 3);
  assert.equal(src.partial, true);
  const first = model.listLog(c.id)[0].body as { sources: { version: number; partial: boolean }[] };
  assert.deepEqual([first.sources[0].version, first.sources[0].partial], [3, true], 'the log records it too');
  d.prepare('DELETE FROM commitments WHERE id = ?').run(c0.id); // what the core's storage cap does to old results
  const x = exp.privateExport(c.id);
  assert.equal(x.lists.length, 1);
  assert.equal(sha(x.lists[0].canonical!), c0.listHash, 'the canonical string hashes to the list hash');
  assert.deepEqual(JSON.parse(x.lists[0].canonical!).list, c0.results.map((r) => [1, r.address, Math.round(r.totalUsd)]));
  assert.match(exp.privateMarkdown(c.id), /PARTIAL list/);
  const v2 = commit([{}]);
  const { case: c2 } = model.createCase({ title: 'v2 list', from: v2.id }, 'x');
  assert.deepEqual([model.caseSources(c2.id)[0].version, model.caseSources(c2.id)[0].partial], [2, null]);
});

test('a list longer than 5,000 rows is capped to the top 5,000', () => {
  const rows = Array.from({ length: 5001 }, (_, i) => ({ address: A(500_000 + i), totalUsd: 5001 - i }));
  const c0 = commit(rows);
  const res = model.createCase({ title: 'big', from: c0.id }, 'x');
  assert.equal(res.added, 5000);
  assert.equal(res.capped, true);
  assert.equal(model.targetCounts(res.case.id).total, 5000);
  throwsStatus(() => model.addTargets(res.case.id, { targets: [[1, A(1)]] }, 'x'), 400, /at most 5000 targets/);
  assert.equal(model.targetCounts(res.case.id).total, 5000, 'the failed add was rolled back');
});

test('empty cases, targets added later by address (name and newest recent valuation from the index) or from a list', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  seedContract(d, { chain: 1, address: A(77), name: 'IndexedPool' });
  d.prepare("UPDATE contracts SET security_contact = 'sec@indexed.example' WHERE address = ?").run(A(77));
  // An EIP-1167 clone of it: its own row has no name and no contact; the implementation's are used, as the engine does.
  seedContract(d, { chain: 1, address: A(79), name: null as unknown as string, implementation: A(77), proxyKind: 'eip1167', verified: 0 });
  const val = d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, ?, ?, ?, ?)');
  // A(77): a recent valuation at the newest block, and a historical replay valued later (which must not win).
  val.run(A(77), 26_495_385, 1500, 500, '[]', nowSec - 3600, nowSec - 3700);
  val.run(A(77), 19_000_000, 11_000_000, 100_000, '[]', nowSec - 60, 1_705_000_000);
  // A(79): only an old valuation (more than 6 hours): no value at open until the first revalue.
  val.run(A(79), 20_000_000, 999, 0, '[]', nowSec - 30, nowSec - 7 * 3600);
  const { case: c, added, unvalued } = model.createCase({ title: 'empty' }, 'x');
  assert.equal(added, 0);
  assert.equal(unvalued, 0);
  assert.deepEqual(model.caseView(c).sources, []);
  assert.deepEqual(model.listLog(c.id).map((e) => e.kind), ['case-created']);
  const counts = (r: { added: number; skipped: number; total: number; unvalued: number }) => ({ added: r.added, skipped: r.skipped, total: r.total, unvalued: r.unvalued });
  const res = model.addTargets(c.id, { targets: [[1, A(77)], ['eth', A(78)], [1, A(77)], [1, A(79)]] }, 'x');
  assert.deepEqual(counts(res), { added: 3, skipped: 0, total: 3, unvalued: 2 });
  assert.equal(res.openIncomplete, 0);
  assert.match(res.warnings.join(' '), /2 of 3 targets have no value at open yet/);
  const t = (x: string) => model.listTargets(c.id).targets.find((y) => y.address === x)!;
  assert.equal(t(A(77)).name, 'IndexedPool');
  assert.equal(t(A(77)).valueOpenUsd, stored.valueAtRisk(1500, 500), 'the newest recent block, not the valuation computed last');
  assert.equal(stored.valueAtRisk(1500, 500), 1500, "the core's rule: the larger of held and issued");
  assert.equal(t(A(77)).valueOpenBlock, 26_495_385);
  assert.equal(t(A(77)).contacts?.list[0].value, 'sec@indexed.example');
  assert.equal(t(A(79)).name, 'IndexedPool', "a clone takes its implementation's name");
  assert.equal(t(A(79)).contacts?.list[0].value, 'sec@indexed.example', "and its declared contact");
  assert.equal(t(A(79)).valueOpenUsd, null, 'a stale valuation is no value at open');
  assert.equal(t(A(78)).name, null);
  assert.equal(t(A(78)).valueOpenUsd, null);
  const again = model.addTargets(c.id, { targets: [[1, A(77)]] }, 'x');
  assert.deepEqual(counts(again), { added: 0, skipped: 1, total: 3, unvalued: 0 });
  assert.deepEqual(again.warnings, []);
  assert.equal(model.listLog(c.id).length, 2, 'adding nothing new appends nothing');
  const c0 = commit([{}, {}]);
  assert.deepEqual(counts(model.addTargets(c.id, { from: c0.id }, 'x')), { added: 2, skipped: 0, total: 5, unvalued: 0 });
  assert.equal(model.caseSources(c.id)[0].listHash, c0.listHash);
  const last = model.listLog(c.id, { order: 'desc', limit: 1 })[0];
  assert.equal(last.kind, 'targets-added');
  assert.equal(last.body?.listHash, c0.listHash);
  throwsStatus(() => model.addTargets(c.id, {}, 'x'), 400);
});

test("a recent valuation merges the adapters' cached answers at its block, deduplicated like the core", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const weth = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const lp = '0x00000000000000000000000000000000000001b1';
  d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, 26000000, 100, 0, ?, ?, ?)').run(A(81), '[]', nowSec, nowSec - 60);
  const ex = d.prepare('INSERT INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (1, ?, ?, ?, ?, ?)');
  ex.run(A(81), 26_000_000, 'lp-a', JSON.stringify([{ symbol: 'LP', amount: 1, usd: 50, token: lp }, { symbol: 'WETH', amount: 1, usd: 9e9, token: weth }]), nowSec);
  ex.run(A(81), 26_000_000, 'lp-b', JSON.stringify([{ symbol: 'LP', amount: 1, usd: 999, token: lp }, { symbol: 'X', amount: 1, usd: 7 }, { symbol: 'bad', usd: -5 }]), nowSec);
  ex.run(A(81), 25_000_000, 'lp-a', JSON.stringify([{ symbol: 'OLD', amount: 1, usd: 1e6 }]), nowSec);
  const adapters = [{ id: 'lp-a' }, { id: 'lp-b' }];
  assert.equal(stored.storedExtrasUsd(1, A(81), 26_000_000, adapters), 57, 'WETH is counted by the core and the LP by the first adapter: both dropped');
  assert.deepEqual(stored.recentValuation(1, A(81), stored.RECENT_SEC, nowSec, adapters), { usd: 157, block: 26_000_000 }, 'adapter assets count as held value');
  assert.deepEqual(stored.recentValuation(1, A(81), stored.RECENT_SEC, nowSec, []), { usd: 100, block: 26_000_000 }, 'no adapters, no extras');
  assert.deepEqual(stored.recentValuation(1, A(81), stored.RECENT_SEC, nowSec), { usd: 100, block: 26_000_000 }, "the core's storedValuation (no adapter is registered here)");
  assert.equal(stored.recentValuation(1, A(81), 30, nowSec, adapters), null, 'older than the window');
  assert.equal(stored.recentValuation(1, A(82)), null);
  // Value at risk follows the core's rule (a committed list's totalUsd does too): the larger of held and issued.
  d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, 26000000, 100, 500, ?, ?, ?)').run(A(83), '[]', nowSec, nowSec - 60);
  const { valueAtRisk } = await import('../src/value/valuation.ts');
  assert.equal(stored.valueAtRisk(100, 500), typeof valueAtRisk === 'function' ? valueAtRisk(100, 500) : 600);
  assert.deepEqual(stored.recentValuation(1, A(83)), { usd: stored.valueAtRisk(100, 500), block: 26_000_000 });
  assert.deepEqual(stored.recentValuation(1, A(83), stored.RECENT_SEC, nowSec, []), { usd: stored.valueAtRisk(100, 500), block: 26_000_000 }, 'the fallback merge applies the same rule');
});

test('a stored valuation the core would value again (older value rules, a price source registered since) is no value at open', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const { VALUE_RULES } = await import('../src/value/valuation.ts');
  const put = d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts, rules, price_sources) VALUES (1, ?, ?, ?, 0, ?, ?, ?, ?, ?)');
  // A(171): its newest recent row is v0.1's (rules 1), an older recent one is current: the current one counts.
  put.run(A(171), 26_000_100, 9_999, '[]', nowSec, nowSec - 60, 1, null);
  put.run(A(171), 26_000_000, 250, '[]', nowSec, nowSec - 120, VALUE_RULES, '');
  // A(172): only a row cached under rules 2, when a read the RPC dropped could be cached as a zero.
  put.run(A(172), 26_000_000, 0, '[]', nowSec, nowSec - 120, 2, '');
  assert.equal(stored.storedValueAt(1, A(171), 26_000_100), null, "the core's null is final: no fallback to the raw row");
  assert.equal(stored.storedValueAt(1, A(171), 26_000_100, []), null, 'the local merge applies the same rule');
  assert.deepEqual(stored.recentValuation(1, A(171), stored.RECENT_SEC, nowSec), { usd: 250, block: 26_000_000 }, 'the newest current row in the window');
  assert.deepEqual(stored.recentValuation(1, A(171), stored.RECENT_SEC, nowSec, []), { usd: 250, block: 26_000_000 });
  assert.equal(stored.recentValuation(1, A(172), stored.RECENT_SEC, nowSec), null, 'a rules-2 row is valued again by the next query: no value at open');
  const { case: c } = model.createCase({ title: 'stale rows' }, 'x');
  const res = model.addTargets(c.id, { targets: [[1, A(171)], [1, A(172)]] }, 'x');
  assert.equal(res.unvalued, 1);
  const t = (x: string) => model.listTargets(c.id).targets.find((y) => y.address === x)!;
  assert.deepEqual([t(A(171)).valueOpenUsd, t(A(171)).valueOpenBlock], [250, 26_000_000]);
  assert.deepEqual([t(A(172)).valueOpenUsd, t(A(172)).valueOpenBlock], [null, null]);
});

test('sizes, enums and dates are validated on every write', () => {
  throwsStatus(() => model.createCase({}, 'x'), 400, /title is required/);
  throwsStatus(() => model.createCase({ title: '   ' }, 'x'), 400, /title must not be empty/);
  throwsStatus(() => model.createCase({ title: 'x'.repeat(201) }, 'x'), 400, /title: at most 200/);
  throwsStatus(() => model.createCase({ title: 'ok', summary: 'é'.repeat(10_241) }, 'x'), 400, /summary: at most 20 KB/);
  throwsStatus(() => model.createCase({ title: 'ok', severity: 'urgent' }, 'x'), 400, /severity must be one of/);
  throwsStatus(() => model.createCase({ title: 'ok', embargoUntil: 'tomorrow' }, 'x'), 400, /embargoUntil/);
  throwsStatus(() => model.createCase({ title: 'ok', embargoUntil: 4_200_000_000 }, 'x'), 400, /between 2015 and 2100/);
  assert.equal(model.parseEmbargo('2026-12-31'), Date.UTC(2026, 11, 31) / 1000);
  assert.equal(model.parseEmbargo('2026-12-31T12:00:00Z'), Date.UTC(2026, 11, 31, 12) / 1000);
  assert.equal(model.parseEmbargo(1_800_000_000), 1_800_000_000);
  assert.equal(model.parseEmbargo('none'), null);
  assert.equal(model.parseEmbargo(undefined), undefined);
  const { case: c } = model.createCase({ title: '  spaces\tand\ncontrol\u0007 chars  ', summary: 'line 1\r\nline 2\u0000' }, 'x');
  assert.equal(c.title, 'spaces and control chars');
  assert.equal(c.summary, 'line 1\nline 2');
  const t = commit([{}]);
  const { case: c2 } = model.createCase({ title: 't', from: t.id }, 'x');
  const addr = t.results[0].address;
  throwsStatus(() => model.patchTarget(c2.id, 1, addr, { notes: 'x'.repeat(5 * 1024 + 1) }, 'x'), 400, /notes: at most 5 KB/);
  throwsStatus(() => model.patchTarget(c2.id, 1, addr, { status: 'fixed' }, 'x'), 400, /status must be one of/);
  throwsStatus(() => model.patchTarget(c2.id, 1, A(9), { status: 'contacted' }, 'x'), 404, /not a target/);
  throwsStatus(() => model.patchCase('case_aaaaaaaaaaaaaaaa', { title: 'x' }, 'x'), 404, /No such case/);
  assert.throws(() => model.cleanActor('alice@example.org', 'x'), /no @/);
  assert.equal(model.cleanActor('  ', 'web'), 'web');
  assert.equal(model.cleanActor('alice', 'web'), 'alice');
});

test('the status workflow: one stage forward, reopen only to the previous stage, closed cases are read-only', () => {
  const { case: c } = model.createCase({ title: 'workflow', from: commit([{}]).id }, 'x');
  throwsStatus(() => model.patchCase(c.id, { status: 'mitigating' }, 'x'), 409, /draft case can move to notifying only/);
  for (const s of ['notifying', 'mitigating', 'disclosed', 'closed'] as const) assert.equal(model.patchCase(c.id, { status: s }, 'x').status, s);
  const closed = model.getCase(c.id)!;
  assert.ok(closed.closed_at && closed.disclosed_at);
  throwsStatus(() => model.patchCase(c.id, { title: 'changed' }, 'x'), 409, /closed; reopen it first/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'note', body: { text: 'n' } }, 'x'), 409, /closed/);
  const addr = model.listTargets(c.id).targets[0].address;
  throwsStatus(() => model.patchTarget(c.id, 1, addr, { status: 'contacted' }, 'x'), 409, /closed/);
  throwsStatus(() => model.addTargets(c.id, { targets: [[1, A(5)]] }, 'x'), 409, /closed/);
  throwsStatus(() => model.patchCase(c.id, { status: 'mitigating' }, 'x'), 409, /closed case can move to disclosed only/);
  const reopened = model.patchCase(c.id, { status: 'disclosed' }, 'x');
  assert.equal(reopened.status, 'disclosed');
  assert.equal(reopened.closed_at, null);
  assert.equal(reopened.disclosed_at, closed.disclosed_at, 'reopening a closed case keeps its disclosure time');
  const back = model.patchCase(c.id, { status: 'mitigating' }, 'x');
  assert.equal(back.disclosed_at, null, 'stepping back from disclosed withdraws the disclosure');
  const changes = model
    .listLog(c.id)
    .filter((e) => e.kind === 'status-changed')
    .map((e) => e.body);
  assert.deepEqual(changes, [
    { from: 'draft', to: 'notifying' },
    { from: 'notifying', to: 'mitigating' },
    { from: 'mitigating', to: 'disclosed' },
    { from: 'disclosed', to: 'closed' },
    { from: 'closed', to: 'disclosed', reopen: true },
    { from: 'disclosed', to: 'mitigating', reopen: true },
  ]);
  const same = model.listLog(c.id).length;
  model.patchCase(c.id, { status: 'mitigating', title: 'workflow' }, 'x');
  assert.equal(model.listLog(c.id).length, same, 'no change, no entry');
});

test('disclosure waits for the embargo unless forced, and the log records the early disclosure', () => {
  const future = Math.floor(Date.now() / 1000) + 30 * 86_400;
  const { case: c } = model.createCase({ title: 'embargoed', embargoUntil: future }, 'x');
  model.patchCase(c.id, { status: 'notifying' }, 'x');
  model.patchCase(c.id, { status: 'mitigating' }, 'x');
  throwsStatus(() => model.patchCase(c.id, { status: 'disclosed' }, 'x'), 409, /embargo has not ended/);
  throwsStatus(() => model.patchCase(c.id, { status: 'disclosed', force: 'yes' }, 'x'), 400, /force/);
  assert.equal(model.patchCase(c.id, { status: 'disclosed', force: true }, 'x').status, 'disclosed');
  const last = model.listLog(c.id, { order: 'desc', limit: 1 })[0];
  assert.deepEqual(last.body, { from: 'mitigating', to: 'disclosed', forced: true });
  const { case: c2 } = model.createCase({ title: 'clear the embargo' , embargoUntil: future }, 'x');
  model.patchCase(c2.id, { status: 'notifying' }, 'x');
  model.patchCase(c2.id, { status: 'mitigating' }, 'x');
  assert.equal(model.patchCase(c2.id, { status: 'disclosed', embargoUntil: null }, 'x').status, 'disclosed', 'clearing the embargo in the same change lets it through');
});

test('target lifecycle: timestamps, mitigation rules, notes and team as private log fields', () => {
  const c0 = commit([{}, {}]);
  const { case: c } = model.createCase({ title: 'targets', from: c0.id }, 'x');
  const [a, b] = c0.results.map((r) => r.address);
  let t = model.patchTarget(c.id, 1, a, { status: 'contacted' }, 'x');
  assert.ok(t.first_contact_at && !t.acknowledged_at && !t.mitigated_at);
  throwsStatus(() => model.patchTarget(c.id, 1, a, { status: 'mitigated' }, 'x'), 400, /needs a mitigation kind/);
  throwsStatus(() => model.patchTarget(c.id, 1, a, { status: 'acknowledged', mitigation: 'patched' }, 'x'), 400, /applies only to status mitigated/);
  throwsStatus(() => model.patchTarget(c.id, 1, a, { mitigation: 'nuked' }, 'x'), 400, /mitigation must be one of/);
  t = model.patchTarget(c.id, 1, a, { mitigation: 'paused' }, 'x');
  assert.equal(t.status, 'mitigated', 'a mitigation kind alone implies mitigated');
  assert.equal(t.mitigation, 'paused');
  assert.ok(t.acknowledged_at && t.mitigated_at, 'mitigation implies acknowledgement');
  const firstContact = t.first_contact_at;
  t = model.patchTarget(c.id, 1, a, { status: 'acknowledged' }, 'x');
  assert.equal(t.mitigation, null);
  assert.equal(t.mitigated_at, null, 'leaving mitigated clears it');
  assert.equal(t.first_contact_at, firstContact, 'first contact is set once');
  t = model.patchTarget(c.id, 1, b, { status: 'declined', notes: SECRET.note, team: SECRET.team }, 'x');
  assert.ok(t.first_contact_at && t.acknowledged_at, 'a decline is a contact and an answer');
  assert.equal(t.notes, SECRET.note);
  const e = model.listLog(c.id, { order: 'desc', limit: 1 })[0];
  assert.equal(e.kind, 'target-updated');
  assert.equal(e.target, `1:${b}`);
  assert.deepEqual(e.private.sort(), ['notes', 'team']);
  assert.deepEqual(e.body?.status, ['new', 'declined']);
  const n = model.listLog(c.id).length;
  model.patchTarget(c.id, 1, b, { status: 'declined', notes: SECRET.note }, 'x');
  assert.equal(model.listLog(c.id).length, n, 'nothing changed, nothing logged');
  model.patchTarget(c.id, 1, b, { team: null }, 'x');
  assert.equal(model.getTarget(c.id, 1, b)?.team, null);
  assert.deepEqual(model.listLog(c.id, { target: `1:${b}` }).map((x) => x.kind), ['target-updated', 'target-updated']);
});

test('manual entries: fields checked per kind; a contact attempt moves a new target to contacted', () => {
  const c0 = commit([{}, {}]);
  const { case: c } = model.createCase({ title: 'manual', from: c0.id }, 'x');
  const a = c0.results[0].address;
  throwsStatus(() => model.appendManual(c.id, { kind: 'status-changed', body: {} }, 'x'), 400, /kind must be one of/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'note', body: { text: 'x', extra: 1 } }, 'x'), 400, /takes only: text/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'note', body: 'text' }, 'x'), 400, /JSON object/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'note', body: { text: '  ' } }, 'x'), 400, /text must not be empty/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'contact-attempt', body: { channel: 'email', outcome: 'emailed bob' } }, 'x'), 400, /outcome must be one of/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'contact-attempt', body: { channel: 'bob@x.org', outcome: 'sent' } }, 'x'), 400, /channel/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'disclosure', body: { url: 'http://insecure.example' } }, 'x'), 400, /https/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'disclosure', body: {} }, 'x'), 400, /text or url/);
  throwsStatus(() => model.appendManual(c.id, { kind: 'note', target: `1:${A(31337)}`, body: { text: 'x' } }, 'x'), 404, /not a target/);
  const attempt = model.appendManual(c.id, { kind: 'contact-attempt', target: `1:${a}`, body: { channel: 'email', to: SECRET.to, outcome: 'sent', note: SECRET.note } }, 'alice');
  assert.deepEqual(attempt.private.sort(), ['note', 'to']);
  assert.equal(model.getTarget(c.id, 1, a)?.status, 'contacted');
  const tail = model.listLog(c.id, { order: 'desc', limit: 2 });
  assert.deepEqual(
    tail.map((e) => [e.kind, e.actor, e.body?.status ?? null]),
    [
      ['target-updated', 'alice', ['new', 'contacted']],
      ['contact-attempt', 'alice', null],
    ],
  );
  model.appendManual(c.id, { kind: 'contact-attempt', target: `1:${a}`, body: { channel: 'telegram', outcome: 'no-response' } }, 'alice');
  assert.equal(model.listLog(c.id, { order: 'desc', limit: 1 })[0].kind, 'contact-attempt', 'an already-contacted target does not move');
  const r = model.appendManual(c.id, { kind: 'response', target: `1:${a}`, body: { text: SECRET.reply, from: SECRET.contact, channel: 'email' } }, 'x');
  assert.deepEqual(r.private.sort(), ['from', 'text']);
  const disc = model.appendManual(c.id, { kind: 'disclosure', body: { text: 'Advisory published', url: 'https://example.org/advisory' } }, 'x');
  assert.deepEqual(disc.private, []);
  assert.ok(model.verifyCase(c.id).ok);
});

test('the hash chain: independent recomputation, salted commitments, append-only table', () => {
  const c0 = commit([{}]);
  const { case: c } = model.createCase({ title: 'chain', summary: SECRET.summary, from: c0.id }, 'x');
  model.appendManual(c.id, { kind: 'note', body: { text: SECRET.note } }, 'x');
  const entries = model.allEntries(c.id);
  let prev = chain.GENESIS;
  for (const e of entries) {
    assert.equal(e.prev, prev);
    const body = { ...e.body };
    for (const [f, salt] of Object.entries(e.salts ?? {})) body[f] = { $private: sha(canonicalJson({ salt, value: body[f] })) };
    assert.equal(sha(canonicalJson({ caseId: c.id, seq: e.seq, at: e.at, actor: e.actor, kind: e.kind, target: e.target, body, prev: e.prev })), e.hash, `entry ${e.seq}`);
    prev = e.hash;
  }
  assert.match(entries[2].salts?.text ?? '', /^[0-9a-f]{32}$/, '128-bit salt');
  assert.notEqual(entries[2].salts?.text, entries[0].salts?.summary, 'a fresh salt per field');
  assert.throws(() => d.prepare('UPDATE cases_log SET actor = ? WHERE case_id = ?').run('mallory', c.id), /append-only/);
  assert.throws(() => d.prepare('DELETE FROM cases_log WHERE case_id = ?').run(c.id), /append-only/);
  const v = model.verifyCase(c.id);
  assert.deepEqual({ ok: v.ok, entries: v.entries, head: v.head, firstBroken: v.firstBroken }, { ok: true, entries: 3, head: entries[2].hash, firstBroken: null });
});

/** Change the log behind the triggers' back (what someone with write access to the file could do). */
function tamper(sql: string, ...args: (string | number)[]) {
  d.exec('DROP TRIGGER cases_log_no_update; DROP TRIGGER cases_log_no_delete;');
  try {
    d.prepare(sql).run(...args);
  } finally {
    d.exec(`CREATE TRIGGER cases_log_no_update BEFORE UPDATE ON cases_log BEGIN SELECT RAISE(ABORT, 'cases_log is append-only'); END;
            CREATE TRIGGER cases_log_no_delete BEFORE DELETE ON cases_log BEGIN SELECT RAISE(ABORT, 'cases_log is append-only'); END;`);
  }
}

test('verify finds the first broken link: an edited body, a recomputed hash, a removed entry, an anchor', () => {
  const make = () => {
    const { case: c } = model.createCase({ title: 'tamper', from: commit([{}, {}]).id }, 'x');
    model.appendManual(c.id, { kind: 'note', body: { text: 'first' } }, 'x');
    model.appendManual(c.id, { kind: 'note', body: { text: 'second' } }, 'x');
    return c.id;
  };
  const edited = make();
  const before = model.allEntries(edited);
  tamper("UPDATE cases_log SET body = json_set(body, '$.text', 'rewritten') WHERE case_id = ? AND seq = 3", edited);
  assert.deepEqual(model.verifyCase(edited).firstBroken, { seq: 3, reason: "hash does not match the entry's content" });

  const rehashed = make();
  const e3 = model.allEntries(rehashed)[2];
  const forged = { ...e3.body, text: 'rewritten' };
  const forgedHash = chain.entryHash({ caseId: rehashed, seq: 3, at: e3.at, actor: e3.actor, kind: e3.kind, target: e3.target, body: chain.committedBody(forged, e3.salts), prev: e3.prev });
  tamper('UPDATE cases_log SET body = ?, hash = ? WHERE case_id = ? AND seq = 3', canonicalJson(forged), forgedHash, rehashed);
  assert.deepEqual(model.verifyCase(rehashed).firstBroken, { seq: 4, reason: "prev_hash is not the previous entry's hash" }, 'a consistent forgery breaks the next link');

  const truncated = make();
  tamper('DELETE FROM cases_log WHERE case_id = ? AND seq = 4', truncated);
  const vt = model.verifyCase(truncated);
  assert.equal(vt.ok, false);
  assert.equal(vt.firstBroken?.seq, 4);
  assert.match(vt.firstBroken?.reason ?? '', /records 4 entries .* log holds 3/);

  const gap = make();
  tamper('DELETE FROM cases_log WHERE case_id = ? AND seq = 2', gap);
  assert.deepEqual(model.verifyCase(gap).firstBroken, { seq: 2, reason: 'entry 2 is missing' });

  // A whole-chain rewrite that also fixes the case row's head is caught by hashes published earlier.
  const anchored = make();
  const published = model.allEntries(anchored)[3];
  assert.equal(model.verifyCase(anchored, [{ seq: 4, hash: published.hash }]).ok, true);
  const v = model.verifyCase(anchored, [{ seq: 4, hash: 'ab'.repeat(32) }]);
  assert.deepEqual(v.firstBroken, { seq: 4, reason: 'entry 4 no longer has the hash published earlier (abababababab…)' });
  assert.deepEqual(model.parseAnchors([`4:${published.hash}`]), [{ seq: 4, hash: published.hash }]);
  assert.throws(() => model.parseAnchors(['4:nothex']), /anchor/);
  assert.equal(before.length, 4);
});

test('quantile interpolates between ranks', () => {
  assert.equal(metrics.quantile([], 0.5), null);
  assert.equal(metrics.quantile([5], 0.9), 5);
  assert.equal(metrics.quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(metrics.quantile([3600, 7200, 10800], 0.9), 10080);
});

test('metrics: counts, time to contact / acknowledgement / mitigation, value at open vs now, daily series', () => {
  const c0 = commit([{ totalUsd: 4000 }, { totalUsd: 3000 }, { totalUsd: 2000 }, { totalUsd: 1000 }]);
  const { case: c } = model.createCase({ title: 'metrics', from: c0.id }, 'x');
  const day0 = Date.UTC(2026, 10, 1) / 1000;
  const T0 = day0 + 1000;
  d.prepare('UPDATE cases SET created_at = ? WHERE id = ?').run(T0, c.id);
  const [a, b, cc, dd] = c0.results.map((r) => r.address);
  const set = (addr: string, cols: Record<string, number | string | null>) =>
    d.prepare(`UPDATE cases_targets SET ${Object.keys(cols).map((k) => `${k} = ?`).join(', ')} WHERE case_id = ? AND address = ?`).run(...Object.values(cols), c.id, addr);
  for (const x of [a, b, cc, dd]) set(x, { added_at: T0 });
  set(a, { status: 'mitigated', mitigation: 'patched', first_contact_at: T0 + 3600, acknowledged_at: T0 + 7200, mitigated_at: T0 + 86_400 + 10, value_latest_usd: 3900, value_latest_at: T0 + 2 * 86_400 });
  set(b, { status: 'acknowledged', first_contact_at: T0 + 7200, acknowledged_at: T0 + 86_400 + 500 });
  set(cc, { status: 'contacted', first_contact_at: T0 + 10_800, value_latest_usd: 10, value_latest_at: T0 + 2 * 86_400, funds_moved_flag: 1 });
  const m = metrics.caseMetrics(c.id, T0 + 2 * 86_400 + 100);
  assert.equal(m.targets, 4);
  assert.deepEqual(
    Object.entries(m.byStatus).filter(([, n]) => n),
    [
      ['new', 1],
      ['contacted', 1],
      ['acknowledged', 1],
      ['mitigated', 1],
    ],
  );
  assert.equal(m.byMitigation.patched, 1);
  assert.deepEqual(m.timeTo.firstContact, { n: 3, median: 7200, p90: 10080 });
  assert.deepEqual(m.timeTo.acknowledgement, { n: 2, median: (7200 + 86_900) / 2, p90: 7200 + (86_900 - 7200) * 0.9 });
  assert.deepEqual(m.timeTo.mitigation, { n: 1, median: 86_410, p90: 86_410 });
  assert.equal(m.value.openUsd, 10_000);
  assert.equal(m.value.nowUsd, 3900 + 3000 + 10 + 1000, 'revalued where known, else the value at open');
  assert.equal(m.value.mitigatedUsd, 4000);
  assert.equal(m.value.exposedNowUsd, 3000 + 10 + 1000);
  assert.equal(m.value.revalued, 2);
  assert.equal(m.value.fundsMovedCandidates, 1);
  assert.equal(m.series.stepDays, 1);
  assert.deepEqual(
    m.series.points.map((p) => [p.day, p.contactedUsd, p.acknowledgedUsd, p.mitigatedUsd, p.contacted, p.acknowledged, p.mitigated]),
    [
      ['2026-11-01', 9000, 4000, 0, 3, 1, 0],
      ['2026-11-02', 9000, 7000, 4000, 3, 2, 1],
      ['2026-11-03', 9000, 7000, 4000, 3, 2, 1],
    ],
  );
  // A long-running case is bucketed so the series stays small.
  const long = metrics.caseMetrics(c.id, T0 + 1000 * 86_400);
  assert.ok(long.series.points.length <= metrics.MAX_POINTS && long.series.stepDays === 3, `${long.series.points.length} points of ${long.series.stepDays} days`);
});

/** A valuation stand-in: core values per address (the ones listed), one block, optional adapter extras. */
const fakeDeps = (values: Record<string, number>, extras: Record<string, number> = {}) => ({
  value: async (_chainId: number, addrs: string[], block: number | 'latest') => {
    const b = block === 'latest' ? 21_000_000 : block;
    return {
      block: b,
      values: new Map(addrs.filter((a) => a in values).map((a) => [a, { block: b, heldUsd: values[a], tokenUsd: 0 }])),
      extras: new Map(addrs.filter((a) => a in extras).map((a) => [a, [{ usd: extras[a] }]])),
      warnings: [],
    };
  },
});

test('revalue stores the latest values and flags funds-moved candidates (never mitigates)', async () => {
  const c0 = commit([{ totalUsd: 4000 }, { totalUsd: 3000 }, { totalUsd: 2000 }, { totalUsd: 0.5 }, { totalUsd: 100 }]);
  const { case: c } = model.createCase({ title: 'revalue', from: c0.id }, 'x');
  const [a, b, cc, dd, ee] = c0.results.map((r) => r.address);
  model.patchTarget(c.id, 1, cc, { mitigation: 'migrated' }, 'x');
  const progress: number[] = [];
  const r1 = await reval.revalueCase(c.id, 'latest', { progress: (n) => progress.push(n) }, fakeDeps({ [a]: 100, [b]: 2900, [cc]: 0, [dd]: 0 }));
  assert.deepEqual(
    { revalued: r1.revalued, failed: r1.failed, flagged: r1.flagged, newly: r1.newlyFlagged, blocks: r1.blocks },
    { revalued: 4, failed: 1, flagged: 1, newly: 1, blocks: { '1': 21_000_000 } },
  );
  assert.ok(progress.at(-1) === 5);
  const t = (x: string) => model.getTarget(c.id, 1, x)!;
  assert.equal(t(a).funds_moved_flag, 1, 'down 97.5%: a candidate');
  assert.equal(t(a).status, 'new', 'never mitigated automatically');
  assert.equal(t(b).funds_moved_flag, 0);
  assert.equal(t(cc).funds_moved_flag, 0, 'already mitigated');
  assert.equal(t(dd).funds_moved_flag, 0, 'under $1 at open');
  assert.equal(t(ee).value_latest_usd, null, 'not valued: left as it was');
  assert.equal(t(a).value_latest_usd, 100);
  assert.equal(t(a).value_latest_block, 21_000_000);
  const e = model.listLog(c.id, { order: 'desc', limit: 1 })[0];
  assert.equal(e.kind, 'revalue');
  assert.deepEqual(e.body, { requested: 'latest', blocks: { '1': 21_000_000 }, targets: 5, revalued: 4, failed: 1, openUsd: 9001, nowUsd: 3000, fundsMovedCandidates: 1 });
  // Recovered: the flag goes; a dismissed flag is logged; confirming funds-moved mitigates.
  await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [a]: 1000, [b]: 100 }));
  assert.equal(t(a).funds_moved_flag, 0);
  assert.equal(t(b).funds_moved_flag, 1);
  model.patchTarget(c.id, 1, b, { dismissFlag: true }, 'x');
  assert.equal(t(b).funds_moved_flag, 0);
  assert.equal(model.listLog(c.id, { order: 'desc', limit: 1 })[0].body?.fundsMovedFlag, 'dismissed');
  await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [b]: 100 }));
  model.patchTarget(c.id, 1, b, { status: 'mitigated', mitigation: 'funds-moved' }, 'x');
  assert.equal(t(b).funds_moved_flag, 0);
  assert.equal(t(b).mitigation, 'funds-moved');
  assert.equal(metrics.caseMetrics(c.id).value.revalued, 5 - 1);
});

test('revalue adds the adapters\' extra value, and reports failures per chain', async () => {
  const c0 = commit([{ totalUsd: 1000, chainId: 1 }, { totalUsd: 1000, chainId: 8453 }], { chains: [1, 8453], blocks: { '1': 100, '8453': 200 } });
  const { case: c } = model.createCase({ title: 'adapters', from: c0.id }, 'x');
  const [a, b] = c0.results.map((r) => r.address);
  const deps = {
    value: async (chainId: number, addrs: string[]) => {
      if (chainId === 8453) throw new Error('rpc request on chain 8453 failed: HTTP 500');
      return {
        block: 300,
        values: new Map(addrs.map((x) => [x, { block: 300, heldUsd: 10, tokenUsd: 5 }])),
        extras: new Map(addrs.map((x) => [x, [{ usd: 250 }]])),
        warnings: ['Valuation adapter lp timed out'],
      };
    },
  };
  const r = await reval.revalueCase(c.id, 'latest', {}, deps);
  assert.equal(r.revalued, 1);
  assert.equal(r.failed, 1);
  assert.equal(model.getTarget(c.id, 1, a)?.value_latest_usd, stored.valueAtRisk(10 + 250, 5), "the adapter assets count as held value; value at risk by the core's rule");
  assert.equal(model.getTarget(c.id, 8453, b)?.value_latest_usd, null);
  assert.deepEqual(r.blocks, { '1': 300, '8453': null });
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[1], /valuation failed for 1 targets on chain 8453/);
  await assert.rejects(reval.revalueCase(c.id, 123, {}, fakeDeps({})), /applies to one chain/);
  await assert.rejects(reval.revalueCase('case_aaaaaaaaaaaaaaaa', 'latest', {}, fakeDeps({})), /No such case/);
});

type FlagIn = Parameters<typeof reval.nextFlag>[0];
test('nextFlag: a dismissed flag stays down until the value moves again', () => {
  const t = (over: Partial<FlagIn> = {}): FlagIn => ({ status: 'contacted', value_open_usd: 4000, funds_moved_dismissed_at: null, funds_moved_dismissed_usd: null, ...over });
  const lifted = { dismissedAt: null, dismissedUsd: null, keptDismissed: false };
  assert.deepEqual(reval.nextFlag(t(), 100), { flag: 1, ...lifted }, 'down 97.5%: raised');
  assert.deepEqual(reval.nextFlag(t(), 400), { flag: 0, ...lifted }, 'exactly 10% of open is not a candidate');
  const dis = t({ funds_moved_dismissed_at: 5, funds_moved_dismissed_usd: 100 });
  assert.deepEqual(reval.nextFlag(dis, 100), { flag: 0, dismissedAt: 5, dismissedUsd: 100, keptDismissed: true }, 'dismissed: stays down');
  assert.deepEqual(reval.nextFlag(dis, 10), { flag: 0, dismissedAt: 5, dismissedUsd: 100, keptDismissed: true }, 'a 90% fall from the dismissed value is not yet another move');
  assert.deepEqual(reval.nextFlag(dis, 9.99), { flag: 1, ...lifted }, 'more than 90% below the dismissed value: raised again, dismissal lifted');
  assert.deepEqual(reval.nextFlag(dis, 400), { flag: 0, ...lifted }, 'recovered to 10% of open: the dismissal is lifted so a later fall raises it');
  assert.deepEqual(reval.nextFlag(t({ funds_moved_dismissed_at: 5, funds_moved_dismissed_usd: 0 }), 0).flag, 0, 'dismissed when drained to $0: it cannot fall further');
  for (const x of [t({ status: 'mitigated' }), t({ status: 'not-affected' }), t({ value_open_usd: 0.5 }), t({ value_open_usd: null })]) assert.equal(reval.nextFlag(x, 0).flag, 0);
  assert.deepEqual(
    reval.nextFlag(t({ status: 'mitigated', funds_moved_dismissed_at: 5, funds_moved_dismissed_usd: 100 }), 0),
    { flag: 0, dismissedAt: 5, dismissedUsd: 100, keptDismissed: false },
    'a mitigated target keeps its dismissal as it is',
  );
});

test('a dismissed flag sticks across revalues and is logged with its value; dismissing nothing is a no-op', async () => {
  const c0 = commit([{ totalUsd: 4000 }, { totalUsd: 3000 }]);
  const { case: c } = model.createCase({ title: 'dismiss', from: c0.id }, 'x');
  const [a, b] = c0.results.map((r) => r.address);
  const t = (x: string) => model.getTarget(c.id, 1, x)!;
  const n0 = model.listLog(c.id).length;
  model.patchTarget(c.id, 1, b, { dismissFlag: true }, 'x');
  assert.equal(t(b).funds_moved_dismissed_at, null, 'no flag: nothing to dismiss');
  assert.equal(model.listLog(c.id).length, n0, 'and nothing logged');
  await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [a]: 100, [b]: 3000 }));
  assert.equal(t(a).funds_moved_flag, 1);
  model.patchTarget(c.id, 1, a, { dismissFlag: true }, 'x');
  assert.equal(t(a).funds_moved_flag, 0);
  assert.ok(t(a).funds_moved_dismissed_at);
  assert.equal(t(a).funds_moved_dismissed_usd, 100);
  assert.deepEqual(model.listLog(c.id, { order: 'desc', limit: 1 })[0].body, { fundsMovedFlag: 'dismissed', dismissedAtUsd: 100 });
  const view = model.listTargets(c.id).targets.find((x) => x.address === a)!;
  assert.equal(view.fundsMovedCandidate, false);
  assert.equal(view.fundsMovedDismissedUsd, 100);
  assert.equal(view.fundsMovedDismissedAt, t(a).funds_moved_dismissed_at);
  // The next revalue at the same low value leaves it down, and says how many it left down.
  const r1 = await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [a]: 90, [b]: 3000 }));
  assert.deepEqual({ flagged: r1.flagged, newly: r1.newlyFlagged, dismissed: r1.dismissed }, { flagged: 0, newly: 0, dismissed: 1 });
  assert.equal(t(a).funds_moved_flag, 0);
  assert.equal(model.listLog(c.id, { order: 'desc', limit: 1 })[0].body?.dismissedCandidates, 1);
  // Another fall of more than 90% from the dismissed value raises it again.
  const r2 = await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [a]: 5 }));
  assert.equal(r2.newlyFlagged, 1);
  assert.equal(t(a).funds_moved_flag, 1);
  assert.equal(t(a).funds_moved_dismissed_at, null, 'the dismissal is lifted');
  // Dismissed again; the value recovers to 10% of open or more (lifting the dismissal) and falls: raised again.
  model.patchTarget(c.id, 1, a, { dismissFlag: true }, 'x');
  await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [a]: 2000 }));
  assert.equal(t(a).funds_moved_flag, 0);
  assert.equal(t(a).funds_moved_dismissed_at, null);
  await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [a]: 100 }));
  assert.equal(t(a).funds_moved_flag, 1);
  // Not affected: the flag goes at once (such targets are never flagged).
  model.patchTarget(c.id, 1, a, { status: 'not-affected' }, 'x');
  assert.equal(t(a).funds_moved_flag, 0);
  assert.equal(model.listLog(c.id, { order: 'desc', limit: 1 })[0].body?.fundsMovedFlag, 'cleared');
  assert.ok(model.verifyCase(c.id).ok);
});

/** fakeDeps whose valuation waits until open() is called; `entered` resolves once a valuation has started. */
function gatedDeps(values: Record<string, number>) {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let started!: () => void;
  const entered = new Promise<void>((r) => (started = r));
  const inner = fakeDeps(values);
  return {
    open: () => open(),
    entered,
    deps: {
      value: async (chainId: number, addrs: string[], block: number | 'latest') => {
        started();
        await gate;
        return inner.value(chainId, addrs, block);
      },
    },
  };
}

test('responders keep working while a revalue runs: their changes win, and a case closed meanwhile gets nothing', async () => {
  const c0 = commit([{ totalUsd: 4000 }, { totalUsd: 3000 }, { totalUsd: 2000 }]);
  const { case: c } = model.createCase({ title: 'race', from: c0.id }, 'x');
  const [a, b, cc] = c0.results.map((r) => r.address);
  const t = (x: string) => model.getTarget(c.id, 1, x)!;
  await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [b]: 10 }));
  assert.equal(t(b).funds_moved_flag, 1);
  const g = gatedDeps({ [a]: 10, [b]: 10, [cc]: 10 });
  const run = reval.revalueCase(c.id, 'latest', {}, g.deps);
  await g.entered;
  model.patchTarget(c.id, 1, a, { mitigation: 'patched' }, 'x'); // mitigated while the values are fetched
  model.patchTarget(c.id, 1, b, { dismissFlag: true }, 'x'); // dismissed meanwhile
  g.open();
  const r = await run;
  assert.equal(t(a).status, 'mitigated');
  assert.equal(t(a).mitigation, 'patched');
  assert.equal(t(a).funds_moved_flag, 0, 'a target mitigated during the run is not flagged');
  assert.equal(t(a).value_latest_usd, 10, 'its value is still stored');
  assert.equal(t(b).funds_moved_flag, 0, 'a flag dismissed during the run stays dismissed');
  assert.ok(t(b).funds_moved_dismissed_at);
  assert.equal(t(cc).funds_moved_flag, 1);
  assert.deepEqual({ flagged: r.flagged, newly: r.newlyFlagged, dismissed: r.dismissed }, { flagged: 1, newly: 1, dismissed: 1 });
  const entry = model.listLog(c.id, { order: 'desc', limit: 1 })[0];
  assert.equal(entry.kind, 'revalue');
  assert.equal(entry.body?.fundsMovedCandidates, 1, 'the entry counts what was stored');

  // Closed while the values were fetched: the run fails and writes nothing (no values, flags or entry).
  const g2 = gatedDeps({ [a]: 1, [b]: 1, [cc]: 1 });
  const run2 = reval.revalueCase(c.id, 'latest', {}, g2.deps);
  await g2.entered;
  for (const s of ['notifying', 'mitigating', 'disclosed', 'closed']) model.patchCase(c.id, { status: s, force: true }, 'x');
  const before = { seq: model.getCase(c.id)!.log_seq, rows: JSON.stringify(model.listTargets(c.id).targets) };
  g2.open();
  await assert.rejects(run2, /closed while it was being revalued, so nothing was stored/);
  assert.equal(model.getCase(c.id)!.log_seq, before.seq, 'no entry after the close');
  assert.equal(JSON.stringify(model.listTargets(c.id).targets), before.rows, 'no value or flag written');
  assert.ok(model.verifyCase(c.id).ok);
});

test("one block per chain: 'latest' is resolved once and every later chunk is valued at that block", async () => {
  const c0 = commit(Array.from({ length: 250 }, () => ({ totalUsd: 1000 })));
  const { case: c } = model.createCase({ title: 'blocks', from: c0.id }, 'x');
  const asked: (number | 'latest')[] = [];
  let head = 26_495_350;
  const deps = {
    value: async (_chainId: number, addrs: string[], block: number | 'latest') => {
      asked.push(block);
      const b = block === 'latest' ? head++ : block; // the head moves on between calls
      return { block: b, values: new Map(addrs.map((x) => [x, { block: b, heldUsd: 900, tokenUsd: 0 }])), extras: new Map(), warnings: [] };
    },
  };
  const r = await reval.revalueCase(c.id, 'latest', {}, deps);
  assert.deepEqual(asked, ['latest', 26_495_350, 26_495_350], 'the first chunk resolves the head; the others are valued at it');
  assert.deepEqual(r.blocks, { '1': 26_495_350 });
  assert.equal(r.revalued, 250);
  assert.deepEqual(
    (d.prepare('SELECT DISTINCT value_latest_block b FROM cases_targets WHERE case_id = ?').all(c.id) as { b: number }[]).map((x) => x.b),
    [26_495_350],
  );
  assert.deepEqual(model.listLog(c.id, { order: 'desc', limit: 1 })[0].body?.blocks, { '1': 26_495_350 });
  // A valuation that answers at another block than the one asked: those targets are left as they were, with a warning.
  const odd = {
    value: async (_chainId: number, addrs: string[], block: number | 'latest') => {
      const b = block === 'latest' ? 30_000_000 : block;
      return { block: b, values: new Map(addrs.map((x, i) => [x, { block: i === 0 ? b + 1 : b, heldUsd: 1, tokenUsd: 0 }])), extras: new Map(), warnings: [] };
    },
  };
  const r2 = await reval.revalueCase(c.id, 'latest', {}, odd);
  assert.equal(r2.failed, 3);
  assert.equal(r2.revalued, 247);
  assert.match(r2.warnings.join('\n'), /3 values on chain 1 came back at another block than 30000000/);
});

test('a target with no value at open gets it from its first revalue, which does not flag it', async () => {
  const { case: c, unvalued } = model.createCase({ title: 'fill', targets: [[1, A(91)], [1, A(92)]] }, 'x');
  assert.equal(unvalued, 2);
  const r = await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [A(91)]: 0, [A(92)]: 5000 }));
  assert.equal(r.openFilled, 2);
  assert.equal(r.flagged, 0);
  const t = (x: string) => model.getTarget(c.id, 1, x)!;
  assert.deepEqual([t(A(92)).value_open_usd, t(A(92)).value_open_block, t(A(92)).value_latest_usd], [5000, 21_000_000, 5000]);
  assert.equal(model.listLog(c.id, { order: 'desc', limit: 1 })[0].body?.openValuesSet, 2);
  await reval.revalueCase(c.id, 'latest', {}, fakeDeps({ [A(91)]: 0, [A(92)]: 100 }));
  assert.equal(t(A(92)).value_open_usd, 5000, 'set once');
  assert.equal(t(A(92)).funds_moved_flag, 1, 'and compared against from then on');
  assert.equal(t(A(91)).funds_moved_flag, 0, '$0 at open is never flagged');
});

test('cases:revalue refuses at submission what would fail when it runs', () => {
  const { case: closed } = model.createCase({ title: 'closed', from: commit([{}]).id }, 'x');
  for (const s of ['notifying', 'mitigating', 'disclosed', 'closed']) model.patchCase(closed.id, { status: s, force: true }, 'x');
  throwsStatus(() => jobs.submitJob('cases:revalue', { caseId: closed.id }), 400, /This case is closed; reopen it to revalue/);
  const { case: multi } = model.createCase({ title: 'multi', targets: [[1, A(1)], [8453, A(2)]] }, 'x');
  throwsStatus(() => jobs.submitJob('cases:revalue', { caseId: multi.id, block: 18_000_000 }), 400, /applies to one chain/);
  const { case: empty } = model.createCase({ title: 'empty' }, 'x');
  throwsStatus(() => jobs.submitJob('cases:revalue', { caseId: empty.id }), 400, /no targets to revalue/);
  // One revalue per case: the same request joins the running one; another block is a conflict.
  assert.equal(reval.dedupeConflict({ id: 'j1', status: 'running', params: { caseId: multi.id, block: 'latest' } }, 'latest'), null);
  assert.equal(reval.dedupeConflict({ id: 'j1', status: 'queued', params: { block: 18_400_000 } }, 18_400_000), null);
  assert.match(reval.dedupeConflict({ id: 'j1', status: 'running', params: { block: 18_400_000 } }, 'latest') ?? '', /at block 18400000 is already running \(job j1\).*revalue at the latest block/);
  assert.match(reval.dedupeConflict({ id: 'j2', status: 'queued', params: { block: 'latest' } }, 19_000_000) ?? '', /at the latest block is already queued/);
});

test('the controls snapshot keeps who can act (the controller, factory admin, pending owner), kill state and the proxy, within 8 KB', () => {
  // What the controls enricher stores in extras.controls: its compact row view. Kept whole.
  const row = {
    summary: 'No admin; the factory admin runs its kill switch',
    ownerKind: 'contract',
    controller: A(20),
    controllerKind: 'contract',
    controllerText: 'Curve factory admin (contract)',
    paused: null,
    killed: false,
    pausable: true,
    upgradeable: false,
    asOfBlock: 17_802_130,
  };
  assert.deepEqual(model.controlsSnapshot(row), row);
  assert.deepEqual(model.controlsSnapshot({ ...row, summary: 'Could not be read', controller: null, error: 'execution reverted' })?.error, 'execution reverted');
  // The full probe shape is kept too (who can act at every level, the kill switch, the proxy).
  const ctl = (address: string, extra: Record<string, unknown> = {}) => ({ address, kind: 'safe', role: 'admin()', threshold: 3, ...extra });
  const full = {
    chainId: 1,
    address: A(5),
    summary: 'No admin of its own; factory admin is a Safe 3/5',
    ownerKind: 'none',
    owner: null,
    admin: null,
    proxyAdmin: null,
    pendingOwner: ctl(A(6)),
    factoryAdmin: ctl(A(7), { owners: [A(8)] }),
    paused: null,
    killed: false,
    pausable: false,
    killable: true,
    upgradeable: false,
    proxy: { kind: 'eip1167', implementation: A(9) },
    asOfBlock: 17_802_130,
    asOfTime: 1_690_000_000,
    latest: false,
    probedAt: 1,
    notes: ['killable through the factory admin'],
    junk: 'dropped',
  };
  const snap = model.controlsSnapshot(full)!;
  assert.deepEqual(Object.keys(snap).sort(), Object.keys(full).filter((k) => model.CONTROL_KEYS.includes(k)).sort());
  assert.ok(!('latest' in snap) && !('probedAt' in snap) && !('junk' in snap) && !('chainId' in snap));
  assert.deepEqual(snap.factoryAdmin, { address: A(7), kind: 'safe', role: 'admin()', threshold: 3, owners: [A(8)] });
  assert.deepEqual(snap.pendingOwner, ctl(A(6)));
  assert.deepEqual([snap.killable, snap.killed, snap.ownerKind], [true, false, 'none']);
  assert.deepEqual(snap.proxy, { kind: 'eip1167', implementation: A(9) });
  assert.equal(model.controlsSnapshot({ summary: 'could not probe', error: 'rpc timeout' })?.error, 'rpc timeout');
  // Too large (Safes with 50 owners, nested controllers): the lists go first; the summary and the addresses stay.
  const owners = Array.from({ length: 50 }, (_, i) => A(1000 + i));
  const big = { ...full, owner: ctl(A(10), { owners, controllers: [ctl(A(11), { owners })] }), admin: ctl(A(12), { owners }), proxyAdmin: ctl(A(13), { owners }), pendingOwner: ctl(A(14), { owners }), factoryAdmin: ctl(A(15), { owners }) };
  assert.ok(JSON.stringify(big).length > 8192);
  const slim = model.controlsSnapshot(big)!;
  assert.ok(JSON.stringify(slim).length <= 8192);
  assert.equal(slim.summary, full.summary);
  assert.deepEqual(slim.factoryAdmin, ctl(A(15)), 'the owners list is dropped, the controller kept');
  assert.equal((slim.owner as { controllers?: unknown }).controllers, undefined);
  assert.equal(model.controlsSnapshot({ junk: 1 }), null);
  assert.equal(model.controlsSnapshot([1, 2]), null);
});

test('log lines for a terminal are plain text: no Markdown escapes, no control or bidi characters', () => {
  const body = { channel: 'email', to: 'x@y.z', outcome: 'bounced', note: 'first call <b>x</b> (see_this) ‮evil\u001b[31m' };
  const line = exp.describeBody('contact-attempt', body, exp.plain);
  assert.equal(line, 'channel: email; to: x@y.z; outcome: bounced; note: first call <b>x</b> (see_this)  evil [31m');
  assert.doesNotMatch(line, /[\\‮\u001b]/);
  assert.match(exp.describeBody('contact-attempt', body), /x\\@y\.z/, 'the Markdown form still escapes');
  assert.equal(exp.describeBody('target-updated', { status: ['new', 'contacted'], notes: { $private: 'ab' } }, exp.plain), 'status: new → contacted; notes: (private)');
});

test('the fallback adapter runner (a core without valueChain) drops tokens already counted, per address; a failed adapter leaves its addresses incomplete, one that cannot run on the chain is left out', async () => {
  const weth = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const lp = '0x00000000000000000000000000000000000001b1';
  const seen: string[] = [];
  const first = {
    id: 'test-lp',
    value: async (_chainId: number, addrs: string[], _block: number, ctx: { countedFor: (a: string) => ReadonlySet<string>; deadline: number; timestamp: number }) => {
      assert.ok(ctx.deadline > Date.now());
      assert.equal(ctx.timestamp, 1_750_000_000);
      assert.ok(ctx.countedFor(addrs[0]).has(weth), 'the core counts WETH');
      return new Map(addrs.map((x) => [x, [{ symbol: 'LP', amount: 1, usd: 250, token: lp }, { symbol: 'WETH', amount: 1, usd: 9e9, token: weth }, { symbol: 'LP', amount: 1, usd: 250, token: lp }]]));
    },
  };
  const second = {
    id: 'test-second',
    value: async (_chainId: number, addrs: string[], _block: number, ctx: { countedFor: (a: string) => ReadonlySet<string> }) => {
      seen.push(...ctx.countedFor(addrs[0]));
      return new Map([[addrs[0], [{ symbol: 'LP', amount: 1, usd: 999, token: lp }, { symbol: 'X', amount: 1, usd: 1 }]]]);
    },
  };
  const nowhere = { id: 'test-nowhere', value: async () => { throw Object.assign(new Error('no route on this chain'), { unavailable: true }); } };
  const warnings: string[] = [];
  const incomplete = new Set<string>();
  const out = await reval.adapterExtras(1, [A(1), A(2)], 300, warnings, [first, second, nowhere] as never, async () => 1_750_000_000, incomplete);
  assert.deepEqual(out.get(A(1)), [{ usd: 250 }, { usd: 1 }], 'the second LP and the counted WETH are dropped; the later adapter sees the LP as counted');
  assert.deepEqual(out.get(A(2)), [{ usd: 250 }]);
  assert.ok(seen.includes(lp));
  // An adapter that cannot run on the chain at all is left out: the values are what the other adapters give.
  assert.deepEqual(warnings, ['valuation adapter test-nowhere cannot run on chain 1: no route on this chain']);
  assert.deepEqual([...incomplete], []);
  // One that failed this time (a 5xx) leaves every address it was asked about incomplete: its part is unknown now.
  const broken = { id: 'test-broken', value: async () => { throw new Error('HTTP 503 from upstream'); } };
  const w2: string[] = [];
  const inc2 = new Set<string>();
  await reval.adapterExtras(1, [A(1), A(2)], 300, w2, [first, broken] as never, async () => 1_750_000_000, inc2);
  assert.deepEqual(w2, ['valuation adapter test-broken failed on chain 1: HTTP 503 from upstream; its targets are valued again next time']);
  assert.deepEqual([...inc2].sort(), [A(1), A(2)].sort());
  assert.equal(typeof reval.DEFAULT_DEPS.value, 'function');
});

test('the cases:revalue job runs on the real valuation (served from the valuation cache here)', async () => {
  const c0 = commit([{ totalUsd: 5000 }, { totalUsd: 10 }]);
  const { case: c } = model.createCase({ title: 'job', from: c0.id }, 'x');
  const [a, b] = c0.results.map((r) => r.address);
  const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 19000000, ?, ?, ?, ?)');
  put.run(a, 20, 0, '[]', Math.floor(Date.now() / 1000));
  put.run(b, 9, 3, '[]', Math.floor(Date.now() / 1000));
  assert.throws(() => jobs.submitJob('cases:revalue', { caseId: 'case_bad' }), /caseId/);
  assert.throws(() => jobs.submitJob('cases:revalue', { caseId: c.id, block: -1 }), /block/);
  assert.throws(() => jobs.submitJob('cases:revalue', { caseId: c.id, extra: 1 }), /unknown param/);
  const { id } = jobs.submitJob('cases:revalue', { caseId: c.id, block: '19000000' });
  const j = await jobs.waitForJob(id, 10_000);
  assert.equal(j.status, 'done', j.error ?? '');
  assert.deepEqual(j.params, { caseId: c.id, block: 19_000_000 });
  const res = j.result as { revalued: number; flagged: number; blocks: Record<string, number> };
  assert.equal(res.revalued, 2);
  assert.equal(res.flagged, 1);
  assert.deepEqual(res.blocks, { '1': 19_000_000 });
  assert.equal(model.getTarget(c.id, 1, b)?.value_latest_usd, stored.valueAtRisk(9, 3), 'held 9 and issued 3, combined as a query combines them');
  assert.ok(!JSON.stringify(j).includes(a), 'the job record carries counts, not addresses');
});

test('by-target lookup and the open-case counters', () => {
  const c0 = commit([{}, {}]);
  const [a] = c0.results.map((r) => r.address);
  const one = model.createCase({ title: 'one', from: c0.id }, 'x').case;
  const two = model.createCase({ title: 'two', from: c0.id, ranks: [1] }, 'x').case;
  model.patchTarget(two.id, 1, a, { status: 'contacted' }, 'x');
  const found = model.casesForTarget(1, a.toUpperCase().replace('0X', '0x'));
  assert.deepEqual(found.map((x) => [x.id, x.target.status]).sort(), [
    [one.id, 'new'],
    [two.id, 'contacted'],
  ].sort());
  const before = model.caseStats();
  for (const s of ['notifying', 'mitigating', 'disclosed', 'closed']) model.patchCase(one.id, { status: s }, 'x');
  const afterStats = model.caseStats();
  assert.equal(before.openNewTargets - afterStats.openNewTargets, 2, "a closed case's new targets no longer count");
  assert.equal(afterStats.byStatus.closed - before.byStatus.closed, 1);
  const list = model.listCases({ status: 'closed' });
  assert.ok(list.cases.some((x) => x.id === one.id && x.targets === 2 && x.newTargets === 2));
  assert.ok(model.listCases({ status: 'open' }).cases.every((x) => x.status !== 'closed'));
  assert.throws(() => model.listCases({ status: 'bogus' }), /status must be one of/);
});

/** A case with every kind of private data, worked into disclosure. */
function privateCase() {
  const c0 = commit([
    { name: SECRET.name, extras: { contacts: { team: { name: SECRET.team }, contacts: [{ kind: 'email', value: SECRET.contact, source: 'security.txt' }] } } },
    { securityContact: SECRET.contact },
  ]);
  const { case: c } = model.createCase({ title: SECRET.title, summary: SECRET.summary, severity: 'high', from: c0.id }, 'alice');
  const [a, b] = c0.results.map((r) => r.address);
  model.patchCase(c.id, { summary: `${SECRET.summary} v2` }, 'alice');
  model.appendManual(c.id, { kind: 'contact-attempt', target: `1:${a}`, body: { channel: 'email', to: SECRET.contact, outcome: 'sent', note: SECRET.note } }, 'alice');
  model.appendManual(c.id, { kind: 'response', target: `1:${a}`, body: { text: SECRET.reply, from: SECRET.to } }, 'alice');
  model.appendManual(c.id, { kind: 'note', body: { text: SECRET.note } }, 'bob');
  model.patchTarget(c.id, 1, a, { mitigation: 'patched', notes: SECRET.note, team: SECRET.team }, 'alice');
  model.patchTarget(c.id, 1, b, { status: 'unreachable', notes: SECRET.note }, 'bob');
  return { c, c0, a, b };
}

const leaks = (text: string, also: string[] = []) => [...Object.values(SECRET), ...also].filter((s) => text.includes(s));

test('the public log before disclosure: list hash, target count, kinds, times and hashes only', () => {
  const { c, c0, a, b } = privateCase();
  model.patchCase(c.id, { status: 'notifying' }, 'alice');
  model.patchCase(c.id, { status: 'mitigating' }, 'alice');
  const view = exp.publicView(c.public_slug);
  const json = JSON.stringify(view);
  assert.deepEqual(leaks(json, [a, b, c.id, 'alice', 'bob']), [], 'no title, summary, notes, contacts, addresses, names, actors or case id');
  assert.equal(view.disclosed, false);
  assert.deepEqual(view.lists, [{ listHash: c0.listHash, generatedAt: c0.results.length ? (model.caseSources(c.id)[0].generatedAt as number) : 0 }]);
  assert.equal(view.targets, 2);
  const entries = view.entries as { seq: number; at: number; kind: string; hash: string }[];
  assert.deepEqual(Object.keys(entries[0]).sort(), ['at', 'hash', 'kind', 'seq']);
  assert.deepEqual(
    entries.map((e) => e.hash),
    model.allEntries(c.id).map((e) => e.hash),
  );
  const md = exp.publicMarkdown(view);
  assert.deepEqual(leaks(md, [a, b, c.id]), []);
  assert.match(md, /embargoed/);
  assert.ok(md.includes(c0.listHash));
  throwsStatus(() => exp.publicView('aaaaaaaaaaaaaaaaaaaaaaaaaa'), 404, /No such public log/);
  throwsStatus(() => exp.publicView('../../etc'), 404);
});

test('the public log after disclosure: the full log minus private fields, the same hashes, recomputable by anyone', () => {
  const { c, a, b } = privateCase();
  const preHashes = (exp.publicView(c.public_slug).entries as { hash: string }[]).map((e) => e.hash);
  for (const s of ['notifying', 'mitigating', 'disclosed']) model.patchCase(c.id, { status: s }, 'alice');
  model.appendManual(c.id, { kind: 'disclosure', body: { text: 'Advisory', url: 'https://example.org/advisory' } }, 'alice');
  const view = exp.publicView(c.public_slug);
  const json = JSON.stringify(view);
  assert.equal(view.disclosed, true);
  assert.deepEqual(
    leaks(json).filter((s) => s !== SECRET.title && s !== SECRET.name),
    [],
    'no summary, notes, contacts, replies or team names',
  );
  assert.ok(json.includes(SECRET.title) && json.includes(a) && json.includes(b), 'title and addresses are public now');
  const entries = view.entries as { seq: number; at: number; actor: string; kind: string; target: string | null; body: Record<string, unknown>; prev: string; hash: string }[];
  assert.deepEqual(
    entries.slice(0, preHashes.length).map((e) => e.hash),
    preHashes,
    'the hashes published before disclosure',
  );
  // A third party: only the public JSON, canonicalJson and sha256.
  let prev = '0'.repeat(64);
  for (const e of entries) {
    assert.equal(e.prev, prev);
    assert.equal(sha(canonicalJson({ caseId: view.caseId, seq: e.seq, at: e.at, actor: e.actor, kind: e.kind, target: e.target, body: e.body, prev: e.prev })), e.hash);
    prev = e.hash;
  }
  assert.equal(view.head, prev);
  assert.equal(view.chainVerified, true);
  // The operator can still prove a private field: reveal its value and salt.
  const priv = model.allEntries(c.id).find((e) => e.kind === 'contact-attempt')!;
  const pubEntry = entries.find((e) => e.seq === priv.seq)!;
  assert.deepEqual(pubEntry.body.to, { $private: chain.commitValue(priv.salts!.to, SECRET.contact) });
  assert.equal(pubEntry.body.channel, 'email');
  const targets = view.targets as Record<string, unknown>[];
  assert.deepEqual(Object.keys(targets[0]).sort(), ['acknowledgedAt', 'address', 'chainId', 'firstContactAt', 'mitigatedAt', 'mitigation', 'name', 'status', 'valueLatestBlock', 'valueLatestUsd', 'valueOpenBlock', 'valueOpenUsd']);
  const md = exp.publicMarkdown(view);
  assert.deepEqual(
    leaks(md).filter((s) => s !== SECRET.title && s !== SECRET.name),
    [],
  );
  assert.match(md, /\(private\)/);
  // Closing keeps it public; stepping back from disclosed hides the contents again.
  model.patchCase(c.id, { status: 'closed' }, 'alice');
  assert.equal(exp.publicView(c.public_slug).disclosed, true);
  model.patchCase(c.id, { status: 'disclosed' }, 'alice');
  model.patchCase(c.id, { status: 'mitigating' }, 'alice');
  const hidden = JSON.stringify(exp.publicView(c.public_slug));
  assert.deepEqual(leaks(hidden, [a, b]), []);
});

test('the private export has everything, the Markdown escapes hostile names', () => {
  const evil = commit([{ name: '[click](https://evil.example) <img src=x onerror=alert(1)> | a\n# heading' }]);
  const { case: c } = model.createCase({ title: '**bold** <script>', summary: SECRET.summary, from: evil.id }, 'x');
  model.patchTarget(c.id, 1, evil.results[0].address, { notes: `${SECRET.note}\n| cell` }, 'x');
  const x = exp.privateExport(c.id);
  assert.equal(x.private, true);
  assert.equal(x.case.summary, SECRET.summary);
  assert.equal(x.targets[0].notes, `${SECRET.note}\n| cell`);
  assert.ok(x.log.every((e) => typeof e.hash === 'string' && 'salts' in e));
  assert.equal(x.verify.ok, true);
  const md = exp.privateMarkdown(c.id);
  assert.ok(md.includes(`\n    ${SECRET.summary}\n`), 'the private Markdown has the summary, as a literal code block');
  assert.equal(exp.mdBlock('a\n# not a heading\n</x>'), '    a\n    # not a heading\n    </x>');
  assert.equal(exp.md('see https://evil.example or www.evil.example, mail a@b.example'), 'see https\\://evil.example or www\\.evil.example, mail a\\@b.example');
  assert.ok(!/(?<!\\)<(?:img|script)/.test(md), 'no live HTML');
  assert.ok(!/(?<!\\)\]\(/.test(md), 'no live links');
  assert.ok(md.includes('\\[click\\]\\(https\\:'), md.split('\n').find((l) => l.includes('click')));
  const cells = (l: string) => l.split(/(?<!\\)\|/).length - 2;
  const targetRow = md.split('\n').find((l) => l.startsWith('|') && l.includes('click'))!;
  assert.equal(cells(targetRow), 11, 'pipes in names and notes cannot add table cells');
  for (const l of md.split('\n').filter((x) => /^\| \d+ \| \d{4}-/.test(x))) assert.equal(cells(l), 7, l);
  assert.equal(exp.md('a\nb|c'), 'a b\\|c');
});

/* ------------------------------------------------------------------ integration fixes */

test('Markdown exports and the public .md log drop C1 controls, zero-width and bidirectional-override characters', () => {
  const evil = 'Pool‮LATIGID⁦x⁩ \u009b31m​z﻿\u0085';
  assert.doesNotMatch(exp.md(evil), /[\u0080-\u009f​-‏‪-‮⁦-⁩﻿]/);
  assert.doesNotMatch(exp.mdBlock(`a\n${evil}`), /[\u0080-\u009f​-‏‪-‮⁦-⁩﻿]/);
  assert.match(exp.mdBlock(`a\n${evil}`), /^ {4}a\n {4}Pool/, 'lines are kept');
  assert.doesNotMatch(exp.plain(evil), /[​﻿]/);
  const c0 = commit([{ name: evil }]);
  const { case: c } = model.createCase({ title: `Case ${evil}`, from: c0.id }, 'x');
  for (const s of ['notifying', 'mitigating', 'disclosed']) model.patchCase(c.id, { status: s, force: true }, 'x');
  const pub = exp.publicMarkdown(exp.publicFor(model.requireCase(c.id)));
  assert.ok(pub.includes('Pool'), 'the name is there');
  assert.doesNotMatch(pub, /[\u0080-\u009f​-‏‪-‮⁦-⁩﻿]/, 'a target name cannot reverse the rest of its row');
  assert.doesNotMatch(exp.privateMarkdown(c.id), /[\u0080-\u009f​-‏‪-‮⁦-⁩﻿]/);
});

test('the case list says when a case was disclosed (and whether before the embargo ended)', () => {
  const embargo = Math.floor(Date.now() / 1000) + 14 * 86_400;
  const { case: c } = model.createCase({ title: 'listed', embargoUntil: embargo }, 'x');
  for (const s of ['notifying', 'mitigating', 'disclosed']) model.patchCase(c.id, { status: s, force: true }, 'x');
  const row = model.listCases({}).cases.find((x) => x.id === c.id)!;
  assert.equal(row.embargoUntil, embargo);
  assert.ok(row.disclosedAt !== null && row.disclosedAt < embargo, 'disclosed before the embargo ended');
  assert.equal(row.closedAt, null);
  model.patchCase(c.id, { status: 'closed' }, 'x');
  const closed = model.listCases({}).cases.find((x) => x.id === c.id)!;
  assert.equal(closed.disclosedAt, row.disclosedAt);
  assert.ok(closed.closedAt);
});

test('without the contacts feature, a case keeps the stored snapshot and Refresh contacts says why it cannot', async () => {
  const cc = await import('../src/features/cases/contacts.ts');
  assert.equal(cc.contactsAvailable(), false);
  const c0 = commit([{ extras: { contacts: { team: { name: 'T' }, contacts: [{ kind: 'email', value: 'a@b.example', source: 'security.txt' }], pending: ['deployer'], job: 'abcdef0123456789' } } }]);
  const res = await cc.createCaseWithContacts({ title: 'no contacts feature', from: c0.id }, 'x');
  const t = model.listTargets(res.case.id).targets[0];
  assert.deepEqual(t.contacts?.list.map((x) => x.value), ['a@b.example'], "the stored result's snapshot");
  assert.deepEqual([t.contacts?.pending, t.contacts?.job], [['deployer'], 'abcdef0123456789']);
  assert.equal(res.contactsPending, 1);
  assert.deepEqual(res.contactsJobs, ['abcdef0123456789']);
  assert.match(res.warnings.join(' '), /background job abcdef0123456789 is looking them up/);
  await assert.rejects(cc.refreshCaseContacts(res.case.id, 'x'), (e: { status?: number; message?: string }) => e.status === 409 && /contacts feature is not loaded/.test(String(e.message)));
});
