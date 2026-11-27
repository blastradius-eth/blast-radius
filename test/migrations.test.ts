import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { prepareEnv } from './helpers.ts';

const env = prepareEnv({ features: 'none' });
after(env.cleanup);

const db = await import('../src/db/db.ts');
const mig = await import('../src/db/migrations.ts');
const reg = await import('../src/core/registry.ts');

test('openDb applies the base schema and the core migrations once; reopening applies nothing', () => {
  const d = db.openDb(env.dbFile);
  const ids = mig.appliedMigrations(d).map((m) => m.id);
  assert.deepEqual(ids, [
    '001-chain-cursors',
    '002-contracts-queue-index',
    '003-jobs',
    '004-valuations-block-ts',
    '005-work-claims',
    '006-valuation-extras',
    '007-sessions',
    '008-commitments-compact',
    '009-valuations-rules',
    '010-kv-price-cache',
    '011-valuations-rules-nullable',
    '015-sourcify-cache',
    '016-sourcify-source-origin',
    '017-sourcify-source-check',
    '018-sourcify-recheck-unverified',
    '019-valuation-reads',
    '020-unknown-code-size',
    '021-source-fingerprint',
  ]);
  for (const t of ['valuation_extras', 'sessions']) assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t);
  const cols = (table: string) => (d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols('valuations').includes('block_ts'));
  assert.ok(cols('valuations').includes('rules') && cols('valuations').includes('price_sources'));
  assert.ok(cols('contracts').includes('claimed_at') && cols('factory_scans').includes('claimed_at'));
  assert.ok(cols('commitments').includes('results_br') && cols('commitments').includes('stored_bytes'));
  assert.ok(cols('contracts').includes('source_origin') && cols('contracts').includes('source_match') && cols('contracts').includes('source_check'));
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sourcify_contracts'").get(), 'sourcify cache table');
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'valuation_reads'").get(), 'partial valuation reads table');
  assert.ok(cols('contracts').includes('source_fingerprint'), 'source fingerprint column');
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get(), 'jobs table');
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'contracts_queue'").get(), 'queue index');
  const before = mig.appliedMigrations(d);

  db.closeDb();
  assert.equal(db.isDbOpen(), false);
  const again = db.openDb(env.dbFile);
  assert.deepEqual(mig.appliedMigrations(again), before, 'nothing re-applied, applied_at unchanged');
  assert.deepEqual(mig.runMigrations(), [], 'runMigrations is a no-op when everything is applied');
});

test('late registration: runMigrations applies new migrations in id order, each once', () => {
  const order: string[] = [];
  reg.beginOwner('feature:late');
  try {
    reg.registerMigration({ id: '130-late-b', up: (d) => (order.push('130'), d.exec('CREATE TABLE late_b (x INTEGER)')) });
    reg.registerMigration({ id: '120-late-a', up: (d) => (order.push('120'), d.exec('CREATE TABLE late_a (x INTEGER)')) });
  } finally {
    reg.endOwner();
  }
  assert.deepEqual(mig.runMigrations(), ['120-late-a', '130-late-b']);
  assert.deepEqual(order, ['120', '130']);
  assert.deepEqual(mig.runMigrations(), []);
  const owners = Object.fromEntries(mig.appliedMigrations().map((m) => [m.id, m.owner]));
  assert.equal(owners['120-late-a'], 'feature:late');
  assert.equal(owners['001-chain-cursors'], 'core');
});

test('a failing feature migration is rolled back, not recorded, and disables its feature; the core keeps working', () => {
  reg.beginOwner('feature:bad');
  try {
    reg.registerMigration({
      id: '140-bad-half',
      up: (d) => {
        d.exec('CREATE TABLE half_done (x INTEGER)');
        throw new Error('boom');
      },
    });
    reg.registerJob({ type: 'bad:job', describe: 'd', run: async () => null });
  } finally {
    reg.endOwner();
  }
  assert.deepEqual(mig.runMigrations(), []);
  const d = db.openDb();
  assert.equal(d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'half_done'").get(), undefined, 'rolled back');
  assert.ok(!mig.appliedMigrations().some((m) => m.id === '140-bad-half'), 'not recorded');
  assert.match(reg.disabledOwners().get('feature:bad') ?? '', /migration 140-bad-half failed: boom/);
  assert.ok(!reg.jobs().some((j) => j.type === 'bad:job'), 'the feature is removed as a whole');
  assert.ok(d.prepare('SELECT COUNT(*) n FROM contracts').get(), 'the core still works');
});

test('a failing core migration aborts openDb', () => {
  db.closeDb();
  let broken = true;
  reg.registerMigration({
    id: '090-core-sometimes',
    up: () => {
      if (broken) throw new Error('core boom');
    },
  });
  assert.throws(() => db.openDb(env.dbFile), /core migration 090-core-sometimes failed: core boom/);
  assert.equal(db.isDbOpen(), false);
  broken = false; // fixed: the next open applies it
  db.openDb(env.dbFile);
  assert.ok(mig.appliedMigrations().some((m) => m.id === '090-core-sometimes'));
});

test('addColumnIfMissing is idempotent and refuses odd identifiers', () => {
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE t (a INTEGER)');
  assert.equal(mig.addColumnIfMissing(d, 't', 'b', "TEXT NOT NULL DEFAULT ''"), true);
  assert.equal(mig.addColumnIfMissing(d, 't', 'b', "TEXT NOT NULL DEFAULT ''"), false);
  assert.deepEqual(
    (d.prepare('PRAGMA table_info(t)').all() as { name: string }[]).map((c) => c.name),
    ['a', 'b'],
  );
  assert.throws(() => mig.addColumnIfMissing(d, 't; DROP TABLE t', 'c', 'TEXT'), /bad identifier/);
  assert.throws(() => mig.addColumnIfMissing(d, 'missing', 'c', 'TEXT'), /no table missing/);
});

test('two connections on the same file apply a migration once', () => {
  const a = new DatabaseSync(env.dbFile);
  const b = new DatabaseSync(env.dbFile);
  let runs = 0;
  const m = { id: '160-race', up: (d: DatabaseSync) => (runs++, mig.addColumnIfMissing(d, 'contracts', 'race_col', 'INTEGER')) };
  reg.beginOwner('feature:race');
  try {
    reg.registerMigration(m);
  } finally {
    reg.endOwner();
  }
  // The second connection finds it recorded (runMigrations also re-checks inside its transaction).
  assert.deepEqual(mig.runMigrations(a), ['160-race']);
  assert.deepEqual(mig.runMigrations(b), []);
  assert.equal(runs, 1);
  a.close();
  b.close();
});

test('the test runner can never open the live index', { skip: !process.env.NODE_TEST_CONTEXT && 'only under node --test' }, async () => {
  const { ROOT } = await import('../src/config.ts');
  // The guard itself (openDb calls it before touching the file); never call openDb on data/ here.
  assert.throws(() => db.guardLiveIndex(`${ROOT}/data/blast.sqlite`), /Refusing to open .* under the test runner/);
  assert.throws(() => db.guardLiveIndex(`${ROOT}/data`), /Refusing/);
  assert.doesNotThrow(() => db.guardLiveIndex(env.dbFile));
});

test('009/010: valuations cached before the value rules are marked rules 1 (valued again); legacy and null price-cache rows are cleaned', () => {
  // A database as v0.1 left it: valuations without rules, pre-multichain price keys, and DefiLlama misses stored as null.
  const file = `${env.dbFile}.legacy`;
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE valuations (chain_id INTEGER NOT NULL, address TEXT NOT NULL, block INTEGER NOT NULL, held_usd REAL NOT NULL, token_usd REAL NOT NULL DEFAULT 0,
      assets TEXT NOT NULL, computed_at INTEGER NOT NULL, PRIMARY KEY (chain_id, address, block)) WITHOUT ROWID;
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID;
    INSERT INTO valuations VALUES (1, '0x4b0e9a7da8bab813efae92a6651019b8bd6c0a29', 18709288, 0, 0, '[]', 1795637068);
    INSERT INTO kv VALUES ('price:hist:1690675199:0x0022ca962d78130869fa591d752c3808a12431c5', 'null', 1);
    INSERT INTO kv VALUES ('price:hist:1690675199:0x0000000000085d4780b73119b644ae5ecd22b376', '{"price":1}', 1);
    INSERT INTO kv VALUES ('price:1:hist:1690675199:0x0022ca962d78130869fa591d752c3808a12431c5', 'null', 1);
    INSERT INTO kv VALUES ('price:1:hist:1690675199:0x0000000000085d4780b73119b644ae5ecd22b376', '{"price":1}', 1);
    INSERT INTO kv VALUES ('blockts:1:18709288', '1701647999', 1);`);
  legacy.close();
  db.closeDb();
  const d = db.openDb(file);
  try {
    assert.deepEqual({ ...d.prepare('SELECT rules, price_sources FROM valuations').get() }, { rules: 1, price_sources: null }, 'v0.1 rows are older rules');
    d.prepare("INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, '0x0000000000000000000000000000000000000001', 5, 1, 0, '[]', 1)").run();
    assert.equal(
      (d.prepare("SELECT rules FROM valuations WHERE address = '0x0000000000000000000000000000000000000001'").get() as { rules: number | null }).rules,
      null,
      'a row written without the column has no recorded rules (011): taken as it is',
    );
    const kv = Object.fromEntries((d.prepare("SELECT k, v FROM kv WHERE k LIKE 'price:%' ORDER BY k").all() as { k: string; v: string }[]).map((r) => [r.k, r.v]));
    assert.deepEqual(kv, {
      'price:1:hist:1690675199:0x0000000000085d4780b73119b644ae5ecd22b376': '{"price":1}',
      'price:1:hist:1690675199:0x0022ca962d78130869fa591d752c3808a12431c5': '{"miss":1}',
    });
  } finally {
    db.closeDb();
    db.openDb(env.dbFile);
  }
});

test('011: valuations.rules becomes nullable (NULL = not recorded); recorded rules are kept, so rows cached under rules 2 are valued again', async () => {
  // A database the integrated build valued (009 applied, rules NOT NULL DEFAULT 2): a row it cached with a dropped
  // totalSupply read as $0 (TIME at 18,709,288, rules 2), a v0.1 row (rules 1), and one written outside the core.
  const file = `${env.dbFile}.v009`;
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE valuations (chain_id INTEGER NOT NULL, address TEXT NOT NULL, block INTEGER NOT NULL, held_usd REAL NOT NULL, token_usd REAL NOT NULL DEFAULT 0,
      assets TEXT NOT NULL, computed_at INTEGER NOT NULL, block_ts INTEGER, rules INTEGER NOT NULL DEFAULT 2, price_sources TEXT,
      PRIMARY KEY (chain_id, address, block)) WITHOUT ROWID;
    CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, owner TEXT NOT NULL DEFAULT 'core') WITHOUT ROWID;
    INSERT INTO valuations VALUES (1, '0x4b0e9a7da8bab813efae92a6651019b8bd6c0a29', 18709288, 0, 0, '[]', 1795664811, 1701647999, 2, 'valuation-dex');
    INSERT INTO valuations VALUES (1, '0x9848482da3ee3076165ce6497eda906e66bb85c5', 17802130, 11500436.5, 0, '[]', 1795638757, 1690675199, 1, NULL);
    INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, '0x0000000000000000000000000000000000000002', 7, 3, 0, '[]', 1);`);
  for (const id of ['001-chain-cursors', '002-contracts-queue-index', '003-jobs', '004-valuations-block-ts', '005-work-claims', '006-valuation-extras', '007-sessions', '008-commitments-compact', '009-valuations-rules', '010-kv-price-cache'])
    old.prepare('INSERT INTO schema_migrations(id, applied_at) VALUES (?, 1)').run(id);
  old.close();
  db.closeDb();
  const d = db.openDb(file);
  try {
    const col = (d.prepare('PRAGMA table_info(valuations)').all() as { name: string; notnull: number; dflt_value: string | null }[]).find((c) => c.name === 'rules')!;
    assert.deepEqual([col.notnull, col.dflt_value], [0, null], 'nullable, no default');
    assert.deepEqual(
      (d.prepare('SELECT address, rules, price_sources FROM valuations ORDER BY address').all() as { address: string; rules: number | null; price_sources: string | null }[]).map((r) => [
        r.address.slice(0, 6),
        r.rules,
        r.price_sources,
      ]),
      [
        ['0x0000', 2, null],
        ['0x4b0e', 2, 'valuation-dex'],
        ['0x9848', 1, null],
      ],
      'recorded rules kept as they were',
    );
    d.prepare("INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, '0x0000000000000000000000000000000000000003', 8, 1, 0, '[]', 1)").run();
    assert.equal((d.prepare("SELECT rules FROM valuations WHERE address = '0x0000000000000000000000000000000000000003'").get() as { rules: number | null }).rules, null);
    const val = await import('../src/value/valuation.ts');
    assert.equal(val.VALUE_RULES, 3);
    const row = (a: string) => d.prepare('SELECT rules, price_sources FROM valuations WHERE address = ?').get(a) as { rules: number | null; price_sources: string | null };
    assert.equal(val.isCurrentValuation(row('0x4b0e9a7da8bab813efae92a6651019b8bd6c0a29'), []), false, 'the $0 TIME row cached under rules 2 is valued again');
    assert.equal(val.isCurrentValuation(row('0x9848482da3ee3076165ce6497eda906e66bb85c5'), []), false, 'v0.1 rows too');
    assert.equal(val.isCurrentValuation(row('0x0000000000000000000000000000000000000003'), []), true, 'a row written outside the core is taken as it is');
    assert.equal(mig.rulesNullable(d), false, 'idempotent');
  } finally {
    db.closeDb();
    db.openDb(env.dbFile);
  }
});

test('018, 020, 021: old unverified rows get a Sourcify check, code never read becomes unknown, and verified sources get a fingerprint twins share', () => {
  const file = `${env.dbFile}.v017`;
  db.closeDb();
  let d = db.openDb(file);
  try {
    const A = (c: string) => `0x${c.repeat(40)}`;
    const put = d.prepare('INSERT INTO contracts(chain_id, address, status, discovered_at, fetched_at, verified, code_hash, code_size, sources_hash, name) VALUES (1, ?, ?, 0, 1, ?, ?, ?, ?, ?)');
    put.run(A('1'), 'unverified', 0, '0xc0de', 100, null, null); // has code, never checked on Sourcify
    put.run(A('2'), 'nocode', 0, null, 0, null, null); // nothing to verify, and no code is known to be none
    put.run(A('3'), 'fetched', 1, null, 0, 'h-crlf', 'Pool'); // verified, its code read failed (stored as 0 bytes)
    put.run(A('4'), 'fetched', 1, '0xc0de', 100, 'h-lf', 'Pool'); // the same file from Sourcify: LF, another path
    put.run(A('5'), 'fetched', 1, '0xbeef', 50, 'h-other', 'Other');
    put.run(A('6'), 'clone', 0, '0xc1', 45, 'h-crlf', null); // a clone stored over a verified row: its old sources_hash, no files
    const text = '# @version 0.3.0\n\n@external\ndef f():   \n    pass\n';
    const file3 = db.putBlob(`/**\n *Submitted for verification at Etherscan.io on 2021-05-01\n*/\n${text.replace(/\n/g, '\r\n')}`);
    const file4 = db.putBlob(text);
    const file5 = db.putBlob('# @version 0.3.0\n@external\ndef g():\n    pass\n');
    const addFile = d.prepare('INSERT INTO files(chain_id, address, path, hash) VALUES (1, ?, ?, ?)');
    addFile.run(A('3'), 'Vyper_contract.vy', file3);
    addFile.run(A('4'), '<unknown>', file4);
    addFile.run(A('5'), 'Other.vy', file5);
    d.exec("DELETE FROM schema_migrations WHERE id IN ('018-sourcify-recheck-unverified', '020-unknown-code-size', '021-source-fingerprint')");
    d.exec('UPDATE contracts SET source_check = NULL, source_fingerprint = NULL');
    db.closeDb();
    d = db.openDb(file);
    const row = (c: string) => d.prepare('SELECT source_check, code_size, source_fingerprint FROM contracts WHERE address = ?').get(A(c)) as Record<string, unknown>;
    assert.equal(row('1').source_check, 'sourcify-pending', 'a fetch run asks Sourcify about it (RECHECK_PER_RUN at a time)');
    assert.equal(row('2').source_check, null);
    assert.deepEqual([row('3').code_size, row('4').code_size, row('2').code_size], [null, 100, 0], 'code never read is unknown, not "no code"');
    assert.equal(typeof row('3').source_fingerprint, 'string');
    assert.equal(row('3').source_fingerprint, row('4').source_fingerprint, 'CRLF and the Etherscan header vs LF, and a single file under another name: one fingerprint');
    assert.notEqual(row('5').source_fingerprint, row('3').source_fingerprint);
    assert.equal(row('6').source_fingerprint, row('3').source_fingerprint, 'a set is fingerprinted from a row that still holds its files');
  } finally {
    db.closeDb();
    db.openDb(env.dbFile);
  }
});

test('openDb does not wait out busy_timeout for PRAGMA optimize while another connection holds a write transaction', () => {
  db.closeDb();
  const other = new DatabaseSync(env.dbFile);
  other.exec('BEGIN IMMEDIATE');
  try {
    const t0 = Date.now();
    const d = db.openDb(env.dbFile);
    assert.ok(Date.now() - t0 < 1_500, `opened in ${Date.now() - t0} ms (the optimize is skipped, not waited for)`);
    assert.equal((d.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 5_000, 'the normal timeout is back for real work');
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
});
