/**
 * search-ux unit tests: query cleaning and search identity, saved searches, the run index (v1, v2 and compressed
 * commitments), compare, suggestions and query help. Runs on a temp database with only this feature loaded.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'search-ux', featuresDir });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const reg = await import('../src/core/registry.ts');
const engine = await import('../src/query/engine.ts');
const store = await import('../src/features/search-ux/store.ts');
const cmp = await import('../src/features/search-ux/compare.ts');
const sug = await import('../src/features/search-ux/suggest.ts');
const qx = await import('../src/features/search-ux/query.ts');
const help = await import('../src/features/search-ux/fields.ts');
const regexMod = await import('../src/query/regex.ts');

/** A registered condition (as another feature would add one), to check its fields survive cleaning. */
reg.registerCondition({
  key: 'suxOwner',
  label: 'test owner',
  sanitize: (b) => ({ suxOwner: typeof b.suxOwner === 'string' ? b.suxOwner.trim().toLowerCase() : undefined }),
  validate: (q) => (/^0x[0-9a-f]{40}$/.test(q.suxOwner) ? [] : ['suxOwner: not an address']),
  active: (q) => typeof q.suxOwner === 'string',
  filter: (rows) => rows,
});

/** A condition that owns two documented fields (the registry's `fields` declaration). */
reg.registerCondition({
  key: 'suxControl',
  label: 'test control',
  fields: { suxControl: { type: 'string', description: 'who controls it', example: 'eoa' }, suxPaused: { type: 'boolean', description: 'paused right now' } },
  help: 'Narrows to contracts by who controls them.',
  sanitize: (b) => ({ suxControl: typeof b.suxControl === 'string' ? b.suxControl : undefined, suxPaused: typeof b.suxPaused === 'boolean' ? b.suxPaused : undefined }),
  active: (q) => typeof q.suxControl === 'string' || typeof q.suxPaused === 'boolean',
  filter: (rows) => rows,
} as Parameters<typeof reg.registerCondition>[0]);

const A1 = '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511';
const A2 = '0xc4c319e2d4d66cca4464c0c2b32c9bd23ebe784e';
const A3 = '0x9848482da3ee3076165ce6497eda906e66bb85c5';
const A4 = '0xc897b98272aa23714464ea2a0bd5180f1b8c0025';
const A5 = '0x6326debbaa15bcfe603d831e7d75f4fc10d9b43e';
const OWNER = '0x' + 'ab'.repeat(20);

type SeedRow = { chainId?: number; address: string; totalUsd: number; name?: string | null; heldUsd?: number; tokenUsd?: number; extras?: Record<string, unknown>; valueIncomplete?: string };
/** Store a commitment the way the core does (v1: Ethereum-only shape; v2: chains/blocks/version), plain or compressed. */
function seedCommitment(o: {
  id: string;
  createdAt: number;
  query: Record<string, unknown>;
  version: 1 | 2;
  rows: SeedRow[];
  chains?: number[];
  blocks?: Record<string, number | null>;
  block?: number | null;
  counts?: Record<string, number>;
  compressed?: boolean;
  /** brotli quality for compressed seeds (low is fast, for big seeds). */
  quality?: number;
  warnings?: string[];
  /** QueryResult.settled (v2 seeds; left out when undefined, as older runs did). */
  settled?: boolean;
  /** QueryResult.unavailable (v2 seeds; left out when undefined, as older runs did). */
  unavailable?: Record<string, Record<string, string>>;
}) {
  const rows = o.rows.map((r, i) => ({
    rank: i + 1,
    ...(o.version === 2 ? { chainId: r.chainId ?? 1 } : {}),
    address: r.address,
    name: r.name ?? 'Vyper_contract',
    language: 'vyper',
    compilerVersion: '0.3.0',
    match: 'direct',
    role: 'deployment',
    evidence: [],
    heldUsd: r.heldUsd ?? r.totalUsd,
    tokenUsd: r.tokenUsd ?? 0,
    totalUsd: r.totalUsd,
    topAssets: [],
    securityContact: null,
    verified: true,
    extras: r.extras ?? {},
    ...(r.valueIncomplete ? { valueIncomplete: r.valueIncomplete } : {}),
  }));
  const total = rows.reduce((s, r) => s + r.totalUsd, 0);
  const counts = o.counts ?? { sourceMatches: rows.length, deployments: rows.length, withValue: rows.filter((r) => r.totalUsd >= 1).length, returned: rows.length };
  const listHash = o.id + '0'.repeat(48);
  const result =
    o.version === 1
      ? { query: o.query, block: o.block ?? null, generatedAt: o.createdAt, tookMs: 5, counts, totalUsd: total, commitment: { id: o.id, listHash }, coverage: {}, results: rows }
      : {
          query: o.query,
          chains: o.chains ?? [1],
          blocks: o.blocks ?? { '1': o.block ?? null },
          block: o.block ?? null,
          generatedAt: o.createdAt,
          tookMs: 5,
          counts,
          byChain: {},
          totalUsd: total,
          commitment: { id: o.id, listHash, version: 2 },
          coverage: {},
          results: rows,
          warnings: o.warnings ?? [],
          ...(o.settled === undefined ? {} : { settled: o.settled }),
          ...(o.unavailable === undefined ? {} : { unavailable: o.unavailable }),
        };
  const json = JSON.stringify({ canonical: '{}', result });
  if (o.compressed) {
    const cols = (d.prepare('PRAGMA table_info(commitments)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('results_br')) d.exec('ALTER TABLE commitments ADD COLUMN results_br BLOB'); // what core migration 008 adds
    d.prepare('INSERT OR REPLACE INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results, results_br) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      o.id,
      o.createdAt,
      JSON.stringify(o.query),
      o.block ?? null,
      rows.length,
      total,
      listHash,
      '',
      zlib.brotliCompressSync(Buffer.from(json), o.quality === undefined ? {} : { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: o.quality } }),
    );
  } else
    d.prepare('INSERT OR REPLACE INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      o.id,
      o.createdAt,
      JSON.stringify(o.query),
      o.block ?? null,
      rows.length,
      total,
      listHash,
      json,
    );
}

const VYPER = { language: 'vyper', compiler: '0.2.15 || 0.2.16 || 0.3.0', features: ['vy:nonreentrant-shared-key'] };

test('the feature loads, and its migrations create the tables with an index for every lookup', () => {
  assert.deepEqual(
    loaded.map((f) => [f.name, f.ok]),
    [['search-ux', true]],
  );
  const applied = (d.prepare("SELECT id FROM schema_migrations WHERE id LIKE '18%'").all() as { id: string }[]).map((r) => r.id);
  assert.deepEqual(applied, ['180-search-ux-saved', '181-search-ux-runs', '182-search-ux-runs-partial']);
  assert.ok((d.prepare('PRAGMA table_info(search_ux_runs)').all() as { name: string }[]).some((c) => c.name === 'partial'));
  const idx = (d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'search_ux_%'").all() as { name: string }[]).map((r) => r.name).sort();
  assert.deepEqual(idx, ['search_ux_runs_created', 'search_ux_runs_key', 'search_ux_saved_key', 'search_ux_saved_name', 'search_ux_saved_order']);
  const plan = (sql: string, ...p: unknown[]) => (d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(p as string[])) as { detail: string }[]).map((r) => r.detail).join(' | ');
  assert.match(plan('SELECT id FROM search_ux_runs ORDER BY created_at DESC, id DESC LIMIT 5'), /search_ux_runs_created/);
  assert.match(plan('SELECT id FROM search_ux_runs WHERE query_key = ? ORDER BY created_at DESC, id DESC LIMIT 1', 'k'), /search_ux_runs_key/);
  assert.match(plan('SELECT id FROM search_ux_saved WHERE name = ? COLLATE NOCASE', 'x'), /search_ux_saved_name/);
  assert.match(plan('SELECT id FROM search_ux_saved ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT 10'), /search_ux_saved_order/);
  assert.match(plan('UPDATE search_ux_saved SET last_run_id = NULL WHERE query_key = ?', 'k'), /search_ux_saved_key/);
});

test('cleanQuery: core fields checked strictly, registered condition fields kept, unknown fields refused', () => {
  const q = qx.cleanQuery({ chains: ['ethereum', 'base'], blocks: { base: 'latest', '1': '17,802,130' }, ...VYPER, suxOwner: OWNER.toUpperCase().replace('0X', '0x'), label: 'x'.repeat(200) });
  assert.deepEqual(q.chains, [1, 8453]);
  assert.deepEqual(q.blocks, { '1': 17802130, '8453': 'latest' });
  assert.equal(q.suxOwner, OWNER, 'a registered condition field goes through its sanitize()');
  assert.equal((q.label as string).length, 120, 'labels are cut to 120 characters');
  assert.equal(qx.cleanQuery({ sameCodeAs: A1.toUpperCase().replace('0X', '0x') }).sameCodeAs, A1);
  const withOptions = qx.cleanQuery({ compiler: '0.3.0', allowPartial: true, suxControl: 'eoa', suxPaused: true });
  assert.ok(!('allowPartial' in withOptions), 'request options are accepted but never stored with a search');
  assert.equal(withOptions.suxPaused, true, 'every field a condition declares is kept');

  const bad: [unknown, RegExp][] = [
    [null, /JSON object/],
    [[], /JSON object/],
    [{ language: 'Vyper', compiler: '0.3.0' }, /language must be/],
    [{ features: 'vy:raw-call' }, /features must be a list/],
    [{ features: Array.from({ length: 13 }, (_, i) => `f${i}`) }, /at most 12/],
    [{ feature: ['vy:raw-call'] }, /unknown query field "feature"/],
    [{ compiler: '0.3.0', limit: 0 }, /limit must be/],
    [{ compiler: '0.3.0', minUsd: -1 }, /minUsd/],
    [{ compiler: '0.3.0', includeProxies: 'no' }, /includeProxies must be true or false/],
    [{ sameCodeAs: '0x1234' }, /sameCodeAs must be a 0x address/],
    [{ compiler: '0.3.0', chains: ['nowhere'] }, /Unknown chain/],
    [{ compiler: 'not a range!!' }, /compiler/],
    [{ libraries: [{ version: '<4.9.4' }] }, /file is required/],
    [{ sourceRegex: '(' }, /sourceRegex/],
    [{ language: 'vyper' }, /Add at least one condition/],
    [{ suxOwner: 'nope' }, /suxOwner: not an address/],
    [{ compiler: '0.3.0', block: 'yesterday' }, /block must be/],
    // A saved search must stay runnable over HTTP: POST /api/query refuses longer regexes (REGEX_LIMITS).
    [{ compiler: '0.3.0', sourceRegex: 'a'.repeat(301) }, /sourceRegex: at most 300 characters/],
    [{ compiler: '0.3.0', nameRegex: 'a'.repeat(201) }, /nameRegex: at most 200 characters/],
  ];
  for (const [input, re] of bad)
    assert.throws(
      () => qx.cleanQuery(input),
      (e: Error & { status?: number }) => e.status === 400 && re.test(e.message),
      JSON.stringify(input).slice(0, 120),
    );
  assert.deepEqual(
    [qx.QUERY_LIMITS.sourceRegex, qx.QUERY_LIMITS.nameRegex],
    [regexMod.REGEX_LIMITS.source, regexMod.REGEX_LIMITS.name],
    'the limits are the core HTTP limits, not a copy that can drift',
  );
  const longest = qx.cleanQuery({ compiler: '0.3.0', sourceRegex: `  ${'a'.repeat(300)}  `, nameRegex: 'b'.repeat(200) });
  assert.equal((longest.sourceRegex as string).length, 300, 'exactly at the limit (after trimming, as the core counts) is fine');
  assert.equal((longest.nameRegex as string).length, 200);
});

test('queryKey: the form query, the server copy and a CLI run of one search share a key; signature and blocks change it', () => {
  const form = { chains: [1], ...VYPER, block: 17802130, label: 'Vyper lock' };
  const server = { chains: [1], ...VYPER, features: ['vy:nonreentrant-shared-key'], includeProxies: true, block: 17802130, limit: 500, value: true, label: 'Other label' };
  const v1 = { ...VYPER, compiler: '0.2.15||0.2.16  ||  0.3.0', block: 17802130, limit: 5000 };
  assert.equal(qx.queryKey(form), qx.queryKey(server));
  assert.equal(qx.queryKey(form), qx.queryKey(v1), 'v1 queries have no chains (Ethereum); compiler spacing does not matter');
  assert.equal(qx.queryKey({ ...form, blocks: { '1': 17802130 }, block: undefined }), qx.queryKey(form), 'blocks map or block, same thing');
  assert.equal(qx.queryKey({ inherits: ['B|A', 'C'], features: ['y', 'x'] }), qx.queryKey({ inherits: ['C', 'A|B'], features: ['x', 'y'] }), 'order does not matter');
  for (const other of [{ ...form, block: 'latest' }, { ...form, chains: [1, 8453] }, { ...form, features: ['vy:nonreentrant'] }, { ...form, includeProxies: false }, { ...form, suxOwner: OWNER }])
    assert.notEqual(qx.queryKey(other), qx.queryKey(form), JSON.stringify(other));
  assert.match(qx.queryKey(null), /^[0-9a-f]{32}$/, 'garbage still has a key');
});

test('summarize: one bounded line from any query, even a hostile one', () => {
  const s = qx.summarize({ chains: [1, 8453], ...VYPER, blocks: { '1': 17802130 }, libraries: [{ lib: '@openzeppelin/contracts', file: 'utils/Multicall.sol', version: '<4.9.4' }], suxOwner: OWNER });
  assert.match(s, /^vyper · compiler 0\.2\.15 \|\| 0\.2\.16 \|\| 0\.3\.0 · vy:nonreentrant-shared-key · @openzeppelin\/contracts:utils\/Multicall\.sol <4\.9\.4 · suxOwner=0xabab/);
  assert.match(s, /Ethereum @ 17,802,130, Base @ latest$/);
  assert.match(qx.summarize({ sameCodeAs: A1, sameCodeChain: 1 }), /^same code as 0x8301…c511 \(Ethereum\) · Ethereum @ latest$/);
  const long = qx.summarize({ features: Array.from({ length: 40 }, () => 'z'.repeat(200)), chains: [99999] });
  assert.ok(long.length <= 240);
  assert.equal(qx.summarize('nope'), 'Ethereum @ latest');
});

test('saved searches: create, list order, rename, pin, notes, query edits, duplicate names, delete', () => {
  const a = store.createSaved({ name: '  Vyper   lock ', query: { chains: [1], ...VYPER, block: 17802130 }, notes: 'exploit morning\r\nsecond line' });
  assert.equal(a.name, 'Vyper lock', 'names are trimmed and spaces collapsed');
  assert.equal(a.notes, 'exploit morning\nsecond line');
  assert.equal(a.pinned, false);
  assert.equal(a.lastRunId, null);
  assert.match(a.summary, /^vyper · compiler/);
  assert.deepEqual(JSON.parse(d.prepare('SELECT query FROM search_ux_saved WHERE id = ?').get(a.id)!.query as string), {
    block: 17802130,
    chains: [1],
    compiler: '0.2.15 || 0.2.16 || 0.3.0',
    features: ['vy:nonreentrant-shared-key'],
    language: 'vyper',
  });
  const b = store.createSaved({ name: 'ERC-2771', query: { inherits: ['ERC2771Context'] }, pinned: true });
  const c = store.createSaved({ name: 'Owner watch', query: { compiler: '0.3.0', suxOwner: OWNER } });
  assert.equal(c.query.suxOwner, OWNER);
  assert.deepEqual(
    store.listSaved().map((s) => s.name),
    ['ERC-2771', 'Owner watch', 'Vyper lock'],
    'pinned first, then most recently updated',
  );

  for (const [body, status, re] of [
    [{ name: 'vyper LOCK', query: { compiler: '0.3.0' } }, 409, /already exists/],
    [{ name: '', query: { compiler: '0.3.0' } }, 400, /name is required/],
    [{ name: '42', query: { compiler: '0.3.0' } }, 400, /at least one letter/],
    [{ name: 'x'.repeat(121), query: { compiler: '0.3.0' } }, 400, /at most 120/],
    [{ name: 'bell\u0007', query: { compiler: '0.3.0' } }, 400, /control characters/],
    [{ name: 'no query' }, 400, /query must be a JSON object/],
    [{ name: 'bad notes', query: { compiler: '0.3.0' }, notes: 'x'.repeat(2001) }, 400, /notes/],
    [{ name: 'bad pin', query: { compiler: '0.3.0' }, pinned: 'yes' }, 400, /pinned/],
    [{ name: 'bad run', query: { compiler: '0.3.0' }, lastRunId: 'nope' }, 400, /lastRunId/],
    [{ name: 'gone run', query: { compiler: '0.3.0' }, lastRunId: 'ffffffffffffffff' }, 404, /No stored run/],
    ['not an object', 400, /Send/],
  ] as [unknown, number, RegExp][])
    assert.throws(
      () => store.createSaved(body),
      (e: Error & { status?: number }) => e.status === status && re.test(e.message),
      JSON.stringify(body),
    );

  const renamed = store.updateSaved(a.id, { name: 'Vyper lock (exploit day)', pinned: true });
  assert.equal(renamed.name, 'Vyper lock (exploit day)');
  assert.equal(renamed.pinned, true);
  assert.equal(renamed.notes, 'exploit morning\nsecond line', 'fields left out keep their value');
  assert.throws(() => store.updateSaved(b.id, { name: 'VYPER LOCK (exploit day)' }), (e: Error & { status?: number }) => e.status === 409);
  assert.throws(() => store.updateSaved(b.id, { colour: 'red' }), (e: Error & { status?: number }) => e.status === 400 && /Unknown field "colour"/.test(e.message));
  assert.throws(() => store.updateSaved(9999, { pinned: true }), (e: Error & { status?: number }) => e.status === 404);
  const edited = store.updateSaved(b.id, { query: { inherits: ['ERC2771Context|ERC2771ContextUpgradeable'] }, notes: '' });
  assert.deepEqual(edited.query.inherits, ['ERC2771Context|ERC2771ContextUpgradeable']);
  assert.notEqual(edited.queryKey, b.queryKey);
  assert.equal(store.findSaved('owner WATCH')?.id, c.id, 'by name, case-insensitive');
  assert.equal(store.findSaved(String(c.id))?.name, 'Owner watch', 'by id');
  assert.equal(store.findSaved('nobody'), null);
  assert.equal(store.deleteSaved(c.id), true);
  assert.equal(store.deleteSaved(c.id), false);
  assert.equal(store.getSaved(c.id), null);
});

test('runs: v1 and v2 commitments are indexed, newest first, paged, grouped by search; deleted ones disappear', () => {
  seedCommitment({ id: '1111111111111111', createdAt: 1_000, version: 1, query: { ...VYPER, block: 17802130, limit: 5000, label: 'Vyper 2023' }, block: 17802130, rows: [{ address: A1, totalUsd: 100 }] });
  seedCommitment({
    id: '2222222222222222',
    createdAt: 2_000,
    version: 2,
    query: { chains: [1, 8453], ...VYPER, blocks: { '1': 17802130 }, value: true },
    chains: [1, 8453],
    blocks: { '1': 17802130, '8453': null },
    block: 17802130,
    rows: [{ address: A1, totalUsd: 90 }],
  });
  seedCommitment({ id: '3333333333333333', createdAt: 3_000, version: 2, query: { chains: [1], ...VYPER, block: 17802130, label: 'again' }, block: 17802130, rows: [{ address: A2, totalUsd: 5 }] });
  seedCommitment({ id: '4444444444444444', createdAt: 3_000, version: 2, query: { compiler: '0.3.0' }, block: 20_000_000, rows: [] });

  const all = store.listRuns({ limit: 10 });
  assert.deepEqual(
    all.runs.map((r) => r.id),
    ['4444444444444444', '3333333333333333', '2222222222222222', '1111111111111111'],
    'newest first; equal times by id, descending',
  );
  assert.equal(all.next, null);
  const v1 = all.runs[3];
  assert.equal(v1.version, 1);
  assert.deepEqual(v1.chains, [1]);
  assert.deepEqual(v1.blocks, { '1': 17802130 });
  assert.equal(v1.label, 'Vyper 2023');
  assert.deepEqual(v1.counts, { sourceMatches: 1, deployments: 1, withValue: 1, returned: 1 });
  assert.equal(v1.prevId, null);
  const v2 = all.runs[2];
  assert.equal(v2.version, 2);
  assert.deepEqual(v2.chains, [1, 8453]);
  assert.deepEqual(v2.blocks, { '1': 17802130, '8453': null });
  assert.match(v2.summary, /Ethereum @ 17,802,130, Base @ latest/);
  assert.equal(all.runs[1].prevId, '1111111111111111', 'the previous run of the same search (v1 and v2 runs of one search share a key)');
  assert.equal(store.getRun('3333333333333333')?.prevId, '1111111111111111', 'one run carries its previous run too');
  assert.equal(store.getRun('1111111111111111')?.prevId, null);
  assert.equal(all.runs[1].queryKey, v1.queryKey);
  assert.notEqual(v2.queryKey, v1.queryKey, 'two chains is another search');

  const p1 = store.listRuns({ limit: 2 });
  assert.deepEqual(
    p1.runs.map((r) => r.id),
    ['4444444444444444', '3333333333333333'],
  );
  assert.equal(p1.next, '3333333333333333');
  const p2 = store.listRuns({ limit: 2, before: p1.next });
  assert.deepEqual(
    p2.runs.map((r) => r.id),
    ['2222222222222222', '1111111111111111'],
  );
  assert.equal(p2.next, null);
  assert.deepEqual(
    store.listRuns({ sameAs: '1111111111111111' }).runs.map((r) => r.id),
    ['3333333333333333', '1111111111111111'],
  );
  assert.throws(() => store.listRuns({ before: 'ffffffffffffffff' }), (e: Error & { status?: number }) => e.status === 404);

  d.prepare("DELETE FROM commitments WHERE id = '4444444444444444'").run();
  assert.equal(store.getRun('4444444444444444'), null, 'a commitment the core deleted is dropped from the index');
  assert.equal(store.listRuns().runs.length, 3);
  assert.deepEqual(store.syncRuns(), { added: 0, removed: 0, pending: 0 }, 'nothing to do when nothing changed');
});

test('saved searches link to the newest run of the same search, and a later run moves the link', () => {
  const s = store.createSaved({ name: 'Vyper lock at the exploit', query: { chains: [1], ...VYPER, block: 17802130 } });
  assert.equal(s.lastRunId, '3333333333333333', 'the newest stored run of this search');
  assert.equal(s.lastRun?.id, '3333333333333333');
  const pinnedToOld = store.updateSaved(s.id, { lastRunId: '1111111111111111' });
  assert.equal(pinnedToOld.lastRunId, '1111111111111111', 'an explicit lastRunId is kept');
  seedCommitment({ id: '5555555555555555', createdAt: 5_000, version: 2, query: { chains: [1], ...VYPER, block: 17802130, limit: 100 }, block: 17802130, rows: [] });
  assert.equal(store.getSaved(s.id)?.lastRunId, '5555555555555555', 'a newer run of the same search becomes the last run');
  const other = store.updateSaved(s.id, { query: { compiler: '0.3.0' } });
  assert.equal(other.lastRunId, null, 'a changed search takes its own newest run (none is stored)');
  store.deleteSaved(s.id);
});

test('compare: added, removed, changed, unchanged and drained, keyed by (chain, address), across v1 and v2', () => {
  seedCommitment({
    id: 'aaaaaaaaaaaaaaaa',
    createdAt: 10_000,
    version: 1,
    query: { ...VYPER, block: 17802130 },
    block: 17802130,
    rows: [
      { address: A1, totalUsd: 50_000_000, name: 'CRV/ETH' },
      { address: A2, totalUsd: 20_000_000 },
      { address: A3, totalUsd: 10_000 },
      { address: A4, totalUsd: 5_000 },
      { address: A5, totalUsd: 100, name: '=HYPERLINK("http://evil.example","x")' },
    ],
  });
  seedCommitment({
    id: 'bbbbbbbbbbbbbbbb',
    createdAt: 20_000,
    version: 2,
    query: { chains: [1, 8453], ...VYPER },
    chains: [1, 8453],
    blocks: { '1': 23_000_000, '8453': 30_000_000 },
    block: 23_000_000,
    rows: [
      { chainId: 1, address: A2, totalUsd: 20_500_000 },
      { chainId: 1, address: A3, totalUsd: 30_000 },
      { chainId: 8453, address: A1, totalUsd: 7, name: 'same address, other chain' },
      { chainId: 1, address: A1, totalUsd: 1_000_000, name: 'CRV/ETH' },
      { chainId: 1, address: A4, totalUsd: 5_000 },
    ],
  });
  const r = cmp.compareRuns('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb');
  assert.equal(r.a.id, 'aaaaaaaaaaaaaaaa');
  assert.equal(r.b.id, 'bbbbbbbbbbbbbbbb');
  assert.deepEqual(r.counts, { a: 5, b: 5, added: 1, removed: 1, changed: 2, unchanged: 2, common: 4, drained: 1, drainEligible: 4, valuedOnlyInA: 0, valuedOnlyInB: 0 });
  assert.deepEqual([r.valuedOnlyInA, r.valuedOnlyInB], [[], []], 'fully valued runs: nothing is put apart');
  assert.deepEqual(
    r.added.map((x) => [x.chainId, x.address, x.b?.usd]),
    [[8453, A1, 7]],
    'the same address on another chain is another deployment',
  );
  assert.deepEqual(
    r.removed.map((x) => [x.chainId, x.address, x.a?.usd]),
    [[1, A5, 100]],
  );
  assert.deepEqual(
    r.changed.map((x) => [x.address, x.deltaUsd, x.deltaRank]),
    [
      [A1, -49_000_000, 3],
      [A3, 20_000, -1],
    ],
    'largest move first; A2 moved +2.5% (under 10%) and is unchanged',
  );
  assert.equal(r.changed[0].deltaPct, -98);
  assert.deepEqual(
    r.drained.map((x) => x.address),
    [A1],
    'lost at least 90%',
  );
  assert.equal(r.totals.drainedUsd, 49_000_000);
  assert.equal(r.totals.aUsd, 70_015_100);
  assert.equal(r.totals.bUsd, 21_535_007);
  assert.equal(r.totals.deltaUsd, 21_535_007 - 70_015_100);
  assert.equal(r.totals.addedUsd, 7);
  assert.equal(r.totals.removedUsd, 100);
  assert.equal(r.totals.commonLostUsd, 49_000_000);
  assert.equal(r.totals.commonGainedUsd, 520_000);
  assert.ok(r.notes.some((n) => /same signature, searched on different chains and valued at different blocks/.test(n)), r.notes.join(' | '));
  assert.match(cmp.searchDifference({ ...VYPER, block: 17802130 }, { ...VYPER, block: 'latest' }), /same search valued at different blocks/);
  assert.match(cmp.searchDifference({ ...VYPER }, { ...VYPER, chains: [1, 8453] }), /same signature, searched on different chains:/);
  assert.match(cmp.searchDifference({ ...VYPER }, { ...VYPER, features: ['vy:nonreentrant'] }), /different searches \(features differ\)/);
  assert.ok(r.notes.some((n) => /B searched chains A did not \(8453\)/.test(n)));
  assert.deepEqual(r.more, { added: false, removed: false, changed: false, drained: false, valuedOnlyInB: false, valuedOnlyInA: false });

  // thresholds and limits
  const strict = cmp.compareRuns('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', { minUsd: 100_000, minPct: 1 });
  assert.deepEqual(
    strict.changed.map((x) => x.address),
    [A1, A2],
  );
  const ranks = cmp.compareRuns('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', { minUsd: 1e12, minRank: 1 });
  assert.deepEqual(ranks.changed.map((x) => x.address).sort(), [A1, A2, A3, A4].sort(), 'rank moves count when minRank is set');
  const cut = cmp.compareRuns('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', { limit: 1 });
  assert.equal(cut.changed.length, 1);
  assert.equal(cut.counts.changed, 2, 'counts cover every row');
  assert.equal(cut.more.changed, true);
  const swapped = cmp.compareRuns('bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa');
  assert.deepEqual([swapped.counts.added, swapped.counts.removed], [1, 1]);
  assert.ok(swapped.notes.some((n) => /A is newer than B/.test(n)));
  assert.ok(cmp.compareRuns('aaaaaaaaaaaaaaaa', 'aaaaaaaaaaaaaaaa').notes.includes('Both sides are the same run.'));

  for (const [a, b, opts, status] of [
    ['nope', 'bbbbbbbbbbbbbbbb', {}, 400],
    ['aaaaaaaaaaaaaaaa', 'ffffffffffffffff', {}, 404],
    ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', { minPct: 101 }, 400],
    ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', { limit: 0 }, 400],
    ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', { minRank: 1.5 }, 400],
    ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', { drainPct: 0 }, 400],
  ] as [string, string, Record<string, unknown>, number][])
    assert.throws(
      () => cmp.compareRuns(a, b, opts),
      (e: Error & { status?: number }) => e.status === status,
      `${a} ${b} ${JSON.stringify(opts)}`,
    );
});

test('compare CSV: every diff row, formulas neutralised, both list hashes in the footer', () => {
  const csv = cmp.compareCsv('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb');
  const lines = csv.split('\n');
  assert.equal(lines[0], 'change,chain,address,name,a_rank,b_rank,rank_delta,a_usd,b_usd,delta_usd,delta_pct,drained,a_match,b_match');
  assert.equal(lines.length, 1 + 1 + 1 + 2 + 1, 'header, added, removed, two changed, footer');
  assert.equal(lines[1], `added,8453,${A1},"same address, other chain",,3,,,7.00,7.00,,,,direct`);
  assert.equal(lines[2], `removed,1,${A5},"'=HYPERLINK(""http://evil.example"",""x"")",5,,,100.00,,-100.00,,,direct,`, 'a formula in a name is neutralised');
  assert.equal(lines[3], `changed,1,${A1},CRV/ETH,1,4,3,50000000.00,1000000.00,-49000000.00,-98.0,yes,direct,direct`);
  assert.match(lines.at(-1)!, /^# a aaaaaaaaaaaaaaaa list_hash aaaaaaaaaaaaaaaa0+ created .* \| b bbbbbbbbbbbbbbbb list_hash bbbbbbbbbbbbbbbb0+ /);
  assert.match(lines.at(-1)!, /\| rows written: added 1, removed 1, changed 2, drained below the change thresholds 0, valued only in B 0, valued only in A 0$/, 'the footer says how many rows of each kind it holds');
  assert.equal(cmp.csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(cmp.csvCell('-1.50'), '-1.50', 'negative numbers stay numbers');
  assert.equal(cmp.csvCell('@cmd'), "'@cmd");
  assert.equal(cmp.csvCell(' =1+1'), "' =1+1", 'a formula after leading spaces is neutralised too (the core export rule)');
  assert.equal(cmp.csvCell('\t=1'), "'\t=1");
  assert.equal(cmp.csvCell('-1+cmd'), "'-1+cmd");
  assert.equal(cmp.csvCell(null), '');
});

test('compressed commitments (results_br) are indexed and compared like plain ones', () => {
  seedCommitment({
    id: 'cccccccccccccccc',
    createdAt: 30_000,
    version: 2,
    query: { chains: [1], ...VYPER, block: 'latest', label: 'compressed' },
    blocks: { '1': 23_500_000 },
    block: 23_500_000,
    rows: [
      { chainId: 1, address: A2, totalUsd: 1 },
      { chainId: 1, address: A3, totalUsd: 40_000 },
    ],
    compressed: true,
  });
  const run = store.getRun('cccccccccccccccc');
  assert.ok(run);
  assert.equal(run.version, 2);
  assert.deepEqual(run.blocks, { '1': 23_500_000 });
  assert.equal(run.label, 'compressed');
  assert.deepEqual(run.counts, { sourceMatches: 2, deployments: 2, withValue: 2, returned: 2 });
  const r = cmp.compareRuns('bbbbbbbbbbbbbbbb', 'cccccccccccccccc');
  assert.equal(r.counts.removed, 3);
  assert.deepEqual(
    r.drained.map((x) => x.address),
    [A2],
    '$20.5M to $1',
  );
});

test('partial lists (commitment v3) are flagged in the run index and in comparisons', () => {
  seedCommitment({ id: 'dddddddddddddddd', createdAt: 40_000, version: 2, query: { chains: [1], ...VYPER, label: 'partial' }, block: 23_600_000, rows: [{ chainId: 1, address: A3, totalUsd: 1 }] });
  // what the core writes for a partial v3 list: result.partial and commitment.version 3
  const row = d.prepare("SELECT results FROM commitments WHERE id = 'dddddddddddddddd'").get() as { results: string };
  const stored = JSON.parse(row.results);
  stored.result.partial = true;
  stored.result.commitment.version = 3;
  d.prepare("UPDATE commitments SET results = ? WHERE id = 'dddddddddddddddd'").run(JSON.stringify(stored));
  const run = store.getRun('dddddddddddddddd');
  assert.equal(run?.partial, true);
  assert.equal(run?.version, 3);
  assert.equal(store.getRun('cccccccccccccccc')?.partial, false);
  const r = cmp.compareRuns('cccccccccccccccc', 'dddddddddddddddd');
  assert.ok(r.notes.some((n) => /^B is a partial list/.test(n)), r.notes.join(' | '));
});

test('suggest: features, inherited names, libraries, files, compilers and names, with counts and word matches', () => {
  const seed = (chain: number, address: string, name: string, language: string, version: string, feats: string[], files: [string, string | null, string | null][] = []) => {
    seedContract(d, { chain, address, name, language, version });
    for (const f of feats) d.prepare('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (?, ?, ?)').run(chain, address, f);
    for (const [file, lib, ver] of files)
      d.prepare('INSERT OR IGNORE INTO files(chain_id, address, path, hash, lib, lib_file, lib_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(chain, address, `${lib}/${file}`, 'h', lib, file, ver);
  };
  const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  seed(1, addr(1), 'CurveStableSwapNG', 'vyper', '0.3.10', ['vy:nonreentrant', 'vy:nonreentrant-shared-key']);
  seed(1, addr(2), 'CurveStableSwapNG', 'vyper', '0.3.10', ['vy:nonreentrant', 'aaxb']);
  seed(1, addr(3), 'Vyper_contract', 'vyper', '0.2.15', ['vy:nonreentrant', 'aaxb', 'aa_b']);
  seed(1, addr(4), 'TokenERC20', 'solidity', '0.8.12', ['sol:erc2771', 'inherits:ERC2771ContextUpgradeable', 'inherits:MulticallUpgradeable', 'aaxb', '%odd'], [
    ['utils/MulticallUpgradeable.sol', '@openzeppelin/contracts-upgradeable', '4.5.0'],
    ['metatx/ERC2771Context.sol', '@openzeppelin/contracts', '4.4.0'],
  ]);
  seed(8453, addr(5), 'BaseToken', 'solidity', '0.8.20', ['sol:erc2771', 'inherits:ERC2771Context'], [['utils/Multicall.sol', '@openzeppelin/contracts', '4.9.3']]);
  sug.clearSuggestCache();

  const vals = (r: { items: { value: string }[] }) => r.items.map((i) => i.value);
  const f = sug.suggest('features', 'vy:non');
  assert.deepEqual(vals(f), ['vy:nonreentrant', 'vy:nonreentrant-shared-key']);
  assert.equal(f.items[0].count, 3);
  assert.equal(f.cached, false);
  assert.equal(sug.suggest('features', 'vy:non').cached, true, 'the second lookup is served from memory');
  assert.deepEqual(vals(sug.suggest('features', 'SHARED')), ['vy:nonreentrant-shared-key'], 'case-insensitive, matches at word starts');
  assert.ok(!vals(sug.suggest('features', '', { limit: 50 })).some((v) => v.startsWith('inherits:')), 'inheritance is its own field');
  assert.deepEqual(vals(sug.suggest('inherits', 'erc')), ['ERC2771Context', 'ERC2771ContextUpgradeable']);
  assert.deepEqual(vals(sug.suggest('inherits', 'upgradeable')), ['ERC2771ContextUpgradeable', 'MulticallUpgradeable'], 'a capital starts a word');
  assert.deepEqual(vals(sug.suggest('inherits', 'erc', { chainId: 8453 })), ['ERC2771Context'], 'one chain');
  const files = sug.suggest('libFiles', 'multicall');
  assert.deepEqual(vals(files), ['utils/Multicall.sol', 'utils/MulticallUpgradeable.sol'].sort());
  assert.match(files.items.find((i) => i.value === 'utils/MulticallUpgradeable.sol')!.detail!, /^versions 4\.5\.0 \(1\) · @openzeppelin\/contracts-upgradeable \(1\)$/);
  assert.deepEqual(vals(sug.suggest('libraries', '@open')), ['@openzeppelin/contracts', '@openzeppelin/contracts-upgradeable']);
  assert.equal(sug.suggest('libraries', '@openzeppelin/contracts').items[0].count, 2, 'contracts using the package, not files');
  const comp = sug.suggest('compiler', '0.');
  assert.equal(comp.items[0].value, '0.3.10');
  assert.equal(comp.items[0].detail, 'vyper');
  assert.deepEqual(vals(sug.suggest('names', 'curve')), ['CurveStableSwapNG']);
  assert.equal(sug.suggest('names', 'curve').items[0].count, 2);
  assert.deepEqual(vals(sug.suggest('names', 'swap')), ['CurveStableSwapNG']);
  assert.deepEqual(vals(sug.suggest('names', 'zzz')), []);
  assert.equal(sug.suggest('names', '', { limit: 1 }).items.length, 1);

  // A list capped below its size answers rarer values from the table, with the prefix's LIKE wildcards escaped.
  sug.configureSuggest({ maxValues: 1 });
  assert.deepEqual(vals(sug.suggest('features', 'aa_')), ['aa_b'], '"_" is a literal, not a LIKE wildcard');
  assert.deepEqual(vals(sug.suggest('features', '%')), ['%odd']);
  assert.deepEqual(vals(sug.suggest('features', 'aa')).sort(), ['aa_b', 'aaxb']);
  sug.configureSuggest({ maxValues: 50_000 });
  assert.equal(sug.likeEscape('a_b%c\\d'), 'a\\_b\\%c\\\\d');

  assert.throws(() => sug.suggest('names', 'x'.repeat(121)), (e: Error & { status?: number }) => e.status === 400);
  assert.throws(() => sug.parseField('owners'), (e: Error & { status?: number }) => e.status === 400 && /field must be one of/.test(e.message));
  assert.equal(sug.suggest('names', 'c', { limit: 500 }).items.length <= 50, true, 'limit capped at 50');
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) sug.suggest('features', 'vy');
  assert.ok((performance.now() - t0) / 200 < 5, 'warm lookups take well under a millisecond each');
});

test('query help: every core field documented, registered conditions listed, every example validates', async () => {
  const h = await help.fieldsHelp();
  const keys = h.fields.map((f) => f.key);
  for (const k of reg.CORE_QUERY_KEYS) assert.ok(keys.includes(k), `core field ${k} is documented`);
  for (const f of h.fields) {
    assert.ok(f.explain.length > 10, f.key);
    assert.ok(f.type, f.key);
  }
  const control = h.conditions.filter((c) => c.owner === 'core' && c.key.startsWith('suxP') || c.key === 'suxControl');
  assert.deepEqual(
    control.map((c) => [c.key, c.type, c.explain]),
    [
      ['suxControl', 'string', 'who controls it'],
      ['suxPaused', 'boolean', 'paused right now'],
    ],
    'one entry per declared field, with its documentation',
  );
  assert.deepEqual(control[0].examples, ['eoa']);
  const owner = h.conditions.find((c) => c.key === 'suxOwner');
  assert.ok(owner);
  assert.equal(owner.owner, 'core');
  assert.equal(owner.filters, true);
  assert.equal(owner.seeds, false);
  assert.match(owner.explain, /can only narrow/);
  const examples = h.examples.filter((e) => e.source === 'example');
  assert.ok(examples.length >= 6);
  for (const want of ['erc2771', 'vyper', 'delegatecall', 'library', 'selfdestruct', 'same code']) assert.ok(examples.some((e) => e.tags.includes(want)), want);
  assert.ok(h.examples.some((e) => e.id === 'preset:vyper-2023'), 'the presets come first');
  for (const e of h.examples) {
    assert.deepEqual(engine.validateQuery(e.query), [], e.id);
    assert.doesNotThrow(() => qx.cleanQuery(e.query), e.id);
  }
  // The delegatecall example's regex finds a caller-supplied target in a public or external function, not a fixed
  // target, and not the internal/private helpers every OpenZeppelin or thirdweb contract ships.
  const src = String(help.EXAMPLES.find((e) => e.id === 'delegatecall-arbitrary-target')!.query.sourceRegex);
  assert.ok(src.length <= regexMod.REGEX_LIMITS.source, 'runnable over HTTP');
  const re = new RegExp(src, 'm');
  const hits: [string, string][] = [
    ['external', 'function execute(address target, bytes calldata data) external { (bool ok, ) = target.delegatecall(data); require(ok); }'],
    ['public, payable target, modifiers', 'function exec(address payable impl, bytes memory data) public payable onlyOwner returns (bytes memory r) {\n  (, r) = impl.delegatecall(data);\n}'],
    ['multi-line signature', 'function run(\n  address module,\n  bytes calldata data\n)\n  external\n  whenNotPaused\n{\n  (bool ok, ) = module.delegatecall(data);\n}'],
  ];
  for (const [what, code] of hits) assert.ok(re.test(code), what);
  const misses: [string, string][] = [
    ['a fixed target', 'function upgrade(bytes calldata data) external { (bool ok, ) = implementation.delegatecall(data); }'],
    [
      'OpenZeppelin Address.functionDelegateCall (internal)',
      'function functionDelegateCall(\n        address target,\n        bytes memory data,\n        string memory errorMessage\n    ) internal returns (bytes memory) {\n        require(isContract(target), "Address: delegate call to non-contract");\n        (bool success, bytes memory returndata) = target.delegatecall(data);\n        return verifyCallResult(success, returndata, errorMessage);\n    }',
    ],
    [
      'MulticallUpgradeable._functionDelegateCall (private)',
      'function _functionDelegateCall(address target, bytes memory data) private returns (bytes memory) {\n        require(AddressUpgradeable.isContract(target), "Address: delegate call to non-contract");\n        (bool success, bytes memory returndata) = target.delegatecall(data);\n        return AddressUpgradeable.verifyCallResult(success, returndata, "Address: low-level delegate call failed");\n    }',
    ],
    ['TWAddress.functionDelegateCall (internal)', 'function functionDelegateCall(address target, bytes memory data, string memory errorMessage) internal returns (bytes memory) { (bool success, bytes memory returndata) = target.delegatecall(data); }'],
    ['an internal helper followed by an external function', 'function _d(address t, bytes memory d) internal { t.delegatecall(d); }\nfunction other(uint256 x) external {}'],
    ['an interface declaration', 'function f(address t) external;\nfunction g() public { t.delegatecall(""); }'],
  ];
  for (const [what, code] of misses) assert.ok(!re.test(code), what);
});

test('the diff CSV holds every row of lists longer than the JSON limit, and says how many it wrote', () => {
  const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  const big = Array.from({ length: 5_200 }, (_, i) => ({ address: addr(i + 1), totalUsd: 10_000 + i }));
  seedCommitment({ id: 'f100000000000001', createdAt: 50_000, version: 2, query: { chains: [1], compiler: '0.3.0', value: false }, block: 23_700_000, rows: big.slice(0, 2) });
  seedCommitment({ id: 'f100000000000002', createdAt: 50_001, version: 2, query: { chains: [1], compiler: '0.3.0', value: false }, block: 23_700_001, rows: big, compressed: true, quality: 1 });
  const j = cmp.compareRuns('f100000000000001', 'f100000000000002', { limit: cmp.COMPARE_MAX_LIMIT });
  assert.equal(j.counts.added, 5_198);
  assert.equal(j.added.length, cmp.COMPARE_MAX_LIMIT, 'the JSON answer is cut at its limit');
  assert.equal(j.more.added, true, '... and says so');
  const lines = cmp.compareCsv('f100000000000001', 'f100000000000002').split('\n');
  assert.equal(lines.filter((l) => l.startsWith('added,')).length, 5_198, 'the CSV has every added row, past 5,000');
  assert.equal(lines.length, 1 + 5_198 + 1);
  assert.match(lines.at(-1)!, /\| rows written: added 5198, removed 0, changed 0, drained below the change thresholds 0, valued only in B 0, valued only in A 0$/);
  // The rows are produced lazily, but the diff is computed first: an unknown run fails before anything is written.
  assert.throws(
    () => cmp.compareCsvLines('f100000000000001', 'ffffffffffffffff'),
    (e: Error & { status?: number }) => e.status === 404,
  );
});

test('the run index is built in bounded slices, newest first; reads say what is pending; a run asked for by id is indexed at once', () => {
  assert.equal(store.syncRuns().pending, 0);
  // 30 stored results the index has not seen (as after an install, or after migration 182 emptied the index).
  const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  const rows = Array.from({ length: 1_500 }, (_, j) => ({ address: addr(j + 1), totalUsd: j }));
  const ids = Array.from({ length: 30 }, (_, i) => `e${String(i).padStart(15, '0')}`);
  ids.forEach((id, i) =>
    seedCommitment({ id, createdAt: 60_000 + i, version: 2, query: { chains: [1], ...VYPER, block: 18_000_000 + i }, block: 18_000_000 + i, rows, compressed: true, quality: 1 }),
  );
  const indexed = () => (d.prepare("SELECT id FROM search_ux_runs WHERE id LIKE 'e%' ORDER BY id").all() as { id: string }[]).map((r) => r.id);
  store.configureRunIndex({ readSliceMs: 0, batch: 4 });
  let woke = 0;
  store.onRunsPending(() => woke++);
  try {
    assert.deepEqual(store.syncRuns({ budgetMs: 0 }), { added: 1, removed: 0, pending: 29 }, 'at least one per call, so every call makes progress');
    assert.deepEqual(indexed(), [ids[29]], 'newest first: the run a user just made shows up at once');
    assert.equal(woke, 0, 'the indexer itself does not wake itself');

    const page = store.listRuns({ limit: 2 });
    assert.equal(page.pending, 28, 'a read indexes one slice (here one run) and says how many are left');
    assert.deepEqual(
      page.runs.map((r) => r.id),
      [ids[29], ids[28]],
    );
    assert.equal(woke, 1, 'a read that leaves work wakes the background indexer');

    assert.equal(store.getRun(ids[0])?.id, ids[0], 'a run asked for by id is indexed on demand');
    assert.equal(store.pendingRuns(), 26);
    assert.equal(store.ensureRun('ffffffffffffffff'), false, 'not stored: nothing to index');

    // A saved search linked to a stored run that is not indexed yet keeps its link, even when a deleted commitment
    // triggers the clean-up of links to runs that are gone.
    const s = store.createSaved({ name: 'Bounded index', query: { chains: [1], ...VYPER, block: 18_000_005 }, lastRunId: ids[5] });
    d.prepare('DELETE FROM search_ux_runs WHERE id = ?').run(ids[5]); // as migration 182 leaves it
    d.prepare('DELETE FROM commitments WHERE id = ?').run(ids[29]);
    const r = store.syncRuns({ budgetMs: 0 });
    assert.equal(r.removed, 1);
    assert.equal((d.prepare('SELECT last_run_id FROM search_ux_saved WHERE id = ?').get(s.id) as { last_run_id: string }).last_run_id, ids[5], 'the link survives');
    const listed = store.listSavedPage();
    const row = listed.saved.find((x) => x.id === s.id)!;
    assert.equal(row.lastRunId, ids[5]);
    assert.equal(row.lastRun, null, 'details wait for the indexer when the read has no time left');
    assert.ok(listed.pending > 0);
    assert.equal(store.getSaved(s.id)?.lastRun?.id, ids[5], 'one saved search asked for by id gets its last run indexed');
    store.deleteSaved(s.id);

    // Each slice stays near its budget, and the slices add up to the whole table.
    store.configureRunIndex({ batch: 32 });
    let calls = 0;
    let worst = 0;
    for (;;) {
      const t0 = performance.now();
      const step = store.syncRuns({ budgetMs: 5 });
      worst = Math.max(worst, performance.now() - t0);
      calls++;
      if (!step.pending) break;
      assert.ok(calls < 1000);
    }
    assert.ok(calls > 1, `it took several slices (${calls})`);
    assert.ok(worst < 5 + 150, `a slice never holds the thread long past its budget (worst ${worst.toFixed(1)} ms)`);
    assert.equal(indexed().length, 29);
  } finally {
    store.configureRunIndex({ readSliceMs: 50, batch: 32 });
    store.onRunsPending(null);
  }
  assert.deepEqual(store.indexAllRuns(), { added: 0, removed: 0, pending: 0 });
  for (const id of ids) d.prepare('DELETE FROM commitments WHERE id = ?').run(id);
  assert.equal(store.syncRuns().removed, 29);
});

test('compare notes when the two runs were valued under different rules (held + issued, or the larger of the two)', () => {
  const pool = (rule: 'sum' | 'max', held: number, issued: number) => ({ address: A1, heldUsd: held, tokenUsd: issued, totalUsd: rule === 'sum' ? held + issued : Math.max(held, issued) });
  const q = { chains: [1], ...VYPER, block: 17802130 };
  // The same search at the same block, stored before and after the core changed the rule: nothing moved on chain.
  seedCommitment({ id: 'f200000000000001', createdAt: 70_000, version: 2, query: q, block: 17802130, rows: [pool('sum', 28_436_448, 28_431_283), { address: A2, totalUsd: 5_000 }] });
  seedCommitment({ id: 'f200000000000002', createdAt: 70_100, version: 2, query: q, block: 17802130, rows: [pool('max', 28_436_448, 28_431_283), { address: A2, totalUsd: 5_000 }] });
  seedCommitment({ id: 'f200000000000003', createdAt: 70_200, version: 2, query: q, block: 17802130, rows: [pool('max', 28_436_448, 28_431_283), { address: A2, totalUsd: 5_000 }] });
  const r = cmp.compareRuns('f200000000000001', 'f200000000000002');
  assert.equal(r.counts.changed, 1, 'the pool halves...');
  const note = r.notes.find((n) => /valued under different rules/.test(n));
  assert.ok(note, `... and the notes say why (${r.notes.join(' | ')})`);
  assert.match(note, /A: value at risk = held \+ issued; B: the larger of held and issued/);
  assert.match(note, /1 row in both lists holds and issues value/);
  assert.ok(!cmp.compareRuns('f200000000000002', 'f200000000000003').notes.some((n) => /different rules/.test(n)), 'same rule: no note');
  assert.ok(!cmp.compareRuns('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb').notes.some((n) => /different rules/.test(n)), 'rows that only hold value cannot tell: no note');
  assert.equal(cmp.valueRule([]), null);
  for (const id of ['f200000000000001', 'f200000000000002', 'f200000000000003']) d.prepare('DELETE FROM commitments WHERE id = ?').run(id);
});

test("valueCoverage: the core's notes that a run left values out make it incomplete, unanswered RPC reads included", () => {
  const notes = [
    'Balance or supply reads got no answer for 49 of 54 contract(s) on Ethereum: the RPC dropped or rate-limited them this time, so those values are incomplete (not cached). They are valued again next time.',
    'Valuation adapter curve timed out after 30 s on Ethereum and returned nothing; its addresses are valued again next time.',
    'Own-supply value left out for 1 of 1 contract(s) on Ethereum: a price source did not answer for them this time (x). They are valued again next time.',
  ];
  const cov = cmp.valueCoverage({ settled: false, warnings: [...notes, 'Contacts: 2 rows have no security contact'] }, []);
  assert.deepEqual(cov, { settled: false, notes, marked: 0, incomplete: true });
});

test('compare at one block: rows one run did not value (fully) are "valued only in" that side, never changed or new', () => {
  const q = { chains: [1], ...VYPER, block: 17802130, limit: 5 };
  const SKIP = 'Valuation adapter holdings did not get to 287 of 607 addresses on Ethereum this time; they are valued again next time.';
  const A6 = '0x' + '66'.repeat(20);
  // A: the first run after an upgrade. The holdings adapter left the gauge A3 (and A5, now below the cut) for later.
  const counts = { sourceMatches: 6, deployments: 6, withValue: 4, returned: 5 };
  seedCommitment({
    id: 'f300000000000001',
    createdAt: 80_000,
    version: 2,
    query: q,
    block: 17802130,
    counts,
    warnings: [SKIP, 'Contacts: 2 rows have no security contact'],
    rows: [
      { address: A1, totalUsd: 100e6 },
      { address: A2, totalUsd: 50e6 },
      { address: A4, totalUsd: 10e6 },
      { address: A6, totalUsd: 1e6 },
      { address: A3, totalUsd: 0, name: 'alETH+ETH gauge' },
    ],
  });
  // B: the same search at the same block 13 minutes later, fully valued.
  seedCommitment({
    id: 'f300000000000002',
    createdAt: 80_800,
    version: 2,
    query: q,
    block: 17802130,
    counts,
    rows: [
      { address: A1, totalUsd: 100e6 },
      { address: A2, totalUsd: 50e6 },
      { address: A3, totalUsd: 46.1e6, name: 'alETH+ETH gauge' },
      { address: A5, totalUsd: 12e6 },
      { address: A4, totalUsd: 10e6 },
    ],
  });
  const r = cmp.compareRuns('f300000000000001', 'f300000000000002');
  assert.deepEqual(
    r.valuedOnlyInB.map((x) => [x.address, x.a?.usd ?? null, x.b?.usd ?? null]),
    [
      [A3, 0, 46.1e6],
      [A5, null, 12e6],
    ],
    'the gauge B valued, and the row that was below A\'s cut because A did not value it',
  );
  assert.deepEqual([r.counts.changed, r.counts.added, r.counts.valuedOnlyInB, r.counts.valuedOnlyInA, r.counts.unchanged], [0, 0, 2, 0, 3]);
  assert.deepEqual(r.removed.map((x) => x.address), [A6], 'a row B ranks below its cut stays "gone": B was fully valued');
  assert.equal(r.counts.drained, 0);
  assert.equal(r.totals.valuedOnlyInBUsd, 58.1e6);
  const t = r.totals;
  assert.equal(t.aUsd - t.removedUsd - t.commonLostUsd + t.commonGainedUsd + t.addedUsd - t.valuedOnlyInAUsd + t.valuedOnlyInBUsd, t.bUsd, 'the waterfall still adds up');
  assert.deepEqual(r.coverage.a, { settled: null, notes: [SKIP], marked: 0, incomplete: true });
  assert.deepEqual(r.coverage.b, { settled: null, notes: [], marked: 0, incomplete: false });
  assert.ok(r.notes.includes(`A was not fully valued: ${SKIP}`), r.notes.join(' | '));
  const same = r.notes.find((n) => /^Both runs are valued at the same block/.test(n)) ?? '';
  assert.match(same, /\(1: 17,802,130\), so nothing changed on chain between them there/);
  assert.match(same, /2 rows B valued and A did not \(fully\), \$58,100,000, are listed under "Valued only in B"/);
  assert.ok(!r.notes.some((n) => /another block/.test(n)));

  // The same pair the other way round: A is the full one now, so B "lost" nothing on chain either.
  const back = cmp.compareRuns('f300000000000002', 'f300000000000001');
  assert.deepEqual(back.valuedOnlyInA.map((x) => x.address), [A3, A5]);
  assert.equal(back.counts.drained, 0, 'a row the later run did not value is not drained');
  assert.deepEqual([back.counts.changed, back.counts.added, back.counts.removed], [0, 1, 0], 'only A6, which the cut moved');

  // CSV: the rows of both groups, and the footer says how many.
  const csv = cmp.compareCsv('f300000000000001', 'f300000000000002').split('\n');
  assert.equal(csv.filter((l) => l.startsWith('valued-only-in-b,')).length, 2);
  assert.match(csv.at(-1)!, /valued only in B 2, valued only in A 0$/);
});

test('compare at one block: a row both runs marked as not fully valued is never drained or changed: its move goes to the side that valued more', () => {
  const q = { chains: [1], ...VYPER, block: 17802130 };
  const marked = { valuation: { adapterUsd: 0, incomplete: ['holdings'] } };
  for (const [id, at, a3, a2] of [
    ['f400000000000001', 82_000, 11.5e6, 40e6],
    ['f400000000000002', 82_100, 0.2e6, 40e6],
  ] as const)
    seedCommitment({
      id,
      createdAt: at,
      version: 2,
      query: q,
      block: 17802130,
      settled: false,
      rows: [
        { address: A1, totalUsd: 100e6 },
        { address: A2, totalUsd: a2 },
        { address: A3, totalUsd: a3, extras: marked },
      ],
    });
  const r = cmp.compareRuns('f400000000000001', 'f400000000000002');
  assert.deepEqual([r.drained, r.changed], [[], []], 'nothing moves on chain between two readings of one block');
  assert.deepEqual(r.valuedOnlyInA.map((x) => [x.address, x.a?.usd, x.b?.usd]), [[A3, 11.5e6, 0.2e6]], 'A valued more of it');
  assert.equal(r.counts.drained, 0);
  const back = cmp.compareRuns('f400000000000002', 'f400000000000001');
  assert.deepEqual([back.valuedOnlyInB.map((x) => x.address), back.drained, back.changed], [[A3], [], []]);
  // The core's own mark (results[i].valueIncomplete: a read it could not get) counts the same as the feature's.
  seedCommitment({
    id: 'f400000000000003',
    createdAt: 82_200,
    version: 2,
    query: q,
    block: 17802130,
    settled: false,
    rows: [
      { address: A1, totalUsd: 1e3, valueIncomplete: 'read' },
      { address: A2, totalUsd: 40e6 },
      { address: A3, totalUsd: 11.5e6 },
    ],
  });
  const core = cmp.compareRuns('f400000000000001', 'f400000000000003');
  assert.deepEqual([core.valuedOnlyInA.map((x) => x.address), core.drained, core.changed], [[A1], [], []]);
  for (const id of ['f400000000000001', 'f400000000000002', 'f400000000000003']) d.prepare('DELETE FROM commitments WHERE id = ?').run(id);
});

test('compare: rows a run marks as not fully valued are the ones listed apart; QueryResult.settled says a run was incomplete', () => {
  const q = { chains: [1], ...VYPER, block: 17802130 };
  const marked = { valuation: { adapterUsd: 0, incomplete: ['holdings'] } };
  seedCommitment({
    id: 'f300000000000003',
    createdAt: 81_000,
    version: 2,
    query: q,
    block: 17802130,
    settled: false,
    rows: [
      { address: A1, totalUsd: 100e6 },
      { address: A2, totalUsd: 40e6 },
      { address: A3, totalUsd: 0, extras: marked },
    ],
  });
  seedCommitment({
    id: 'f300000000000004',
    createdAt: 81_100,
    version: 2,
    query: q,
    block: 17802130,
    settled: true,
    rows: [
      { address: A1, totalUsd: 100e6 },
      { address: A3, totalUsd: 46.1e6 },
      // A2 moved for another reason (a price source answered this time): A did not mark it, so it is a change.
      { address: A2, totalUsd: 50e6 },
    ],
  });
  const r = cmp.compareRuns('f300000000000003', 'f300000000000004');
  assert.deepEqual(r.valuedOnlyInB.map((x) => x.address), [A3]);
  assert.deepEqual(r.changed.map((x) => x.address), [A2], 'a move A did not mark stays a change');
  assert.deepEqual(r.coverage.a, { settled: false, notes: [], marked: 1, incomplete: true });
  assert.ok(r.notes.some((n) => /^A was not fully valued: its result says some values were left out.*It marks 1 row as not fully valued\./.test(n)), r.notes.join(' | '));
  assert.equal(r.coverage.b.incomplete, false);

  // At another block (latest), the same incomplete run is not re-classified: the notes warn instead.
  seedCommitment({ id: 'f300000000000005', createdAt: 81_200, version: 2, query: { ...q, block: 'latest' }, block: 26_496_017, rows: [{ address: A1, totalUsd: 90e6 }, { address: A2, totalUsd: 1e3 }, { address: A3, totalUsd: 5e3 }] });
  const later = cmp.compareRuns('f300000000000003', 'f300000000000005');
  assert.equal(later.counts.valuedOnlyInB + later.counts.valuedOnlyInA, 0);
  assert.ok(later.notes.some((n) => /^A was valued at another block than B and not fully: rows it did not value can show as gaining or losing value, or fail to show as drained/.test(n)), later.notes.join(' | '));
  for (const id of ['f300000000000001', 'f300000000000002', 'f300000000000003', 'f300000000000004', 'f300000000000005']) d.prepare('DELETE FROM commitments WHERE id = ?').run(id);
});

test('compare: an adapter that cannot run on a chain at all is no gap when both runs share it; it is one against a run that valued the chain without it', () => {
  const q = { chains: [1], ...VYPER, block: 17802130 };
  const WHY = 'the other tokens held on Ethereum cannot be found: no Blockscout route';
  const never = { '1': { holdings: WHY } };
  // Both runs could not run holdings on Ethereum (as configured): not settled for that reason alone.
  const seed = (id: string, at: number, a2: number, a3: number, extra: Partial<Parameters<typeof seedCommitment>[0]> = {}) =>
    seedCommitment({
      id,
      createdAt: at,
      version: 2,
      query: q,
      block: 17802130,
      settled: false,
      unavailable: never,
      warnings: [`Valuation adapter holdings cannot run on Ethereum: ${WHY}`],
      rows: [
        { address: A1, totalUsd: 100e6 },
        { address: A2, totalUsd: a2 },
        { address: A3, totalUsd: a3 },
      ],
      ...extra,
    });
  seed('f500000000000001', 90_000, 40e6, 0);
  seed('f500000000000002', 90_100, 50e6, 0);
  const cov = cmp.loadRun('f500000000000001').coverage;
  assert.deepEqual(cov, { settled: false, notes: [], marked: 0, unavailable: never, incomplete: false }, 'the warning is no gap note; the result is complete as far as it can be');
  const r = cmp.compareRuns('f500000000000001', 'f500000000000002');
  assert.deepEqual([r.changed.map((x) => x.address), r.valuedOnlyInB, r.valuedOnlyInA], [[A2], [], []], 'the same gap on both sides: a move is a change');
  assert.ok(!r.notes.some((n) => /not fully valued/.test(n)), r.notes.join(' | '));
  assert.deepEqual([r.coverage.a.incomplete, r.coverage.b.incomplete], [false, false]);

  // B valued Ethereum with holdings (a key was added): A's gap is its own, so A3's move is what B could value.
  seed('f500000000000003', 90_200, 40e6, 46.1e6, { settled: true, unavailable: {}, warnings: [] });
  const r2 = cmp.compareRuns('f500000000000001', 'f500000000000003');
  assert.deepEqual(r2.valuedOnlyInB.map((x) => [x.address, x.a?.usd, x.b?.usd]), [[A3, 0, 46.1e6]]);
  assert.deepEqual([r2.changed, r2.drained], [[], []]);
  assert.deepEqual([r2.coverage.a.incomplete, r2.coverage.b.incomplete], [true, false]);
  assert.ok(
    r2.notes.some((n) => n === `A was not fully valued: Valuation adapters that could not run at all there, as configured then, but did in the other run: holdings on Ethereum (${WHY}).`),
    r2.notes.join(' | '),
  );
  // An adapter that failed this time is a gap as before, shared or not.
  seed('f500000000000004', 90_300, 40e6, 0, {
    unavailable: {},
    warnings: ['Valuation adapter holdings failed on Ethereum: the other tokens held on Ethereum cannot be looked up right now: x; its addresses are valued again next time.'],
  });
  const r3 = cmp.compareRuns('f500000000000004', 'f500000000000003');
  assert.equal(r3.coverage.a.incomplete, true);
  assert.deepEqual(r3.valuedOnlyInB.map((x) => x.address), [A3]);
  for (const id of ['f500000000000001', 'f500000000000002', 'f500000000000003', 'f500000000000004']) d.prepare('DELETE FROM commitments WHERE id = ?').run(id);
});

test('CLI output is terminal-safe: on a TTY every control, zero-width and bidi character from a name is blanked; piped, CSV and JSON stay exact', async () => {
  const ux = await import('../src/features/search-ux/index.ts');
  const evil = 'Esc\u001b]0;pwned-title\u0007\u001b[2J\u001b[31mRED\u202eevil\u0085x\u200b';
  const shown = ux.terminalText(`1,${evil}\n`, true);
  assert.doesNotMatch(shown, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/, 'nothing a terminal would act on');
  assert.equal(shown, '1,Esc ]0;pwned-title  [2J [31mRED evil x \n');
  assert.equal(ux.terminalText(`1,${evil}\n`, false), `1,${evil}\n`, 'piped: byte-exact');
  // Every print goes through one helper (no other stdout write, no raw JSON.stringify to stdout).
  const src = (await import('node:fs')).readFileSync(new URL('../src/features/search-ux/index.ts', import.meta.url), 'utf8');
  assert.equal(src.match(/process\.stdout\.write\(/g)?.length, 1);
  assert.doesNotMatch(src, /out\(JSON\.stringify/);
});
