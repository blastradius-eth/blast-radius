/**
 * ops: CC0 dataset export (runExport, the ops:export job, listing, file allow-list, removal).
 * Runs on a temp database seeded with hostile text, secrets that must never leak, and a fake feature table.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { REPO, bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'ops', featuresDir });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const ex = await import('../src/features/ops/export.ts');
const { submitJob, waitForJob, getJob } = await import('../src/core/jobs.ts');
const { putBlob } = await import('../src/db/db.ts');

const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;

/* ------------------------------------------------------------------ seed */

const TRICKY = [
  'He said "hi", then\nleft',
  'comma, separated',
  '=HYPERLINK("http://evil.example","x")',
  '  padded  ',
  'crlf\r\nline',
  'unicode — ✓ 漢字',
  '',
];
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const SECRETS = ['SECRET-SOURCE-TEXT', 'EMBARGOED-QUERY', 'EMBARGOED-RESULT', 'KV-SECRET-VALUE', 'my-private-tag', 'ERROR-TEXT-XYZ', 'CASE-EMBARGOED', '987654321987654321'];

const insertContract = d.prepare(
  `INSERT INTO contracts(chain_id, address, status, priority, discovered_via, discovered_at, fetched_at, code_hash, code_size, proxy_kind, implementation, verified, name, language,
     compiler_raw, compiler_version, optimization, runs, evm_version, license, sources_hash, file_count, security_contact, is_factory, hint_balance_wei, error)
   VALUES (?, ?, ?, 7, ?, 1700000000, 1700000001, ?, 120, ?, ?, ?, ?, 'vyper', 'vyper:0.3.0', '0.3.0', 1, 200, 'paris', 'MIT', ?, 1, ?, 0, '987654321987654321', 'ERROR-TEXT-XYZ')`,
);
// Found by generic discovery (a Blockscout listing), plus a private tag of the operator's: exported, the tag never.
TRICKY.forEach((name, i) => insertContract.run(1, addr(i + 1), 'fetched', 'blockscout:vyper my-private-tag', `c${i}`, null, null, 1, name, `s${i}`, i === 0 ? 'security@example.org' : null));
insertContract.run(1, addr(100), 'clone', 'factory-child', 'c0', 'eip1167', addr(1), 0, null, null, null);
insertContract.run(8453, addr(200), 'fetched', 'blockscout:solidity', 'b0', null, null, 1, 'BaseThing', 'sb', null);
insertContract.run(8453, addr(201), 'unverified', 'factory-child', 'b1', null, null, 0, null, null, null);

/*
 * Added by hand (POST /api/index tags 'on-demand', `discover addresses` 'manual' or a tag of the operator's): left out of
 * a default export with every row about them. 'implementation' alone is generic (a public proxy's implementation);
 * next to a hand-added tag it is not. A generic tag next to a hand-added one makes the address public anyway.
 */
const HAND = { onDemand: addr(300), implOfHand: addr(301), manual: addr(303) };
const HAND_NAMES = ['HAND-PICKED-300', 'HAND-PICKED-301', 'HAND-PICKED-303'];
insertContract.run(1, HAND.onDemand, 'fetched', 'on-demand', 'h0', null, null, 1, 'HAND-PICKED-300', 'sh0', null);
insertContract.run(1, HAND.implOfHand, 'fetched', 'implementation on-demand', 'h1', null, null, 1, 'HAND-PICKED-301', 'sh1', null);
insertContract.run(1, addr(302), 'fetched', 'implementation', 'h2', null, null, 1, 'PublicImpl', 'sh2', null);
insertContract.run(1, HAND.manual, 'fetched', 'manual', 'h3', null, null, 1, 'HAND-PICKED-303', 'sh3', null);
insertContract.run(1, addr(304), 'clone', 'factory-child', 'h4', 'eip1167', addr(302), 0, 'ChildOfHandFactory', null, null);
insertContract.run(1, addr(305), 'fetched', 'on-demand blockscout:vyper', 'h5', null, null, 1, 'ListedAnyway', 'sh5', null);
const handCount = (table: string, col = 'address') => Number((d.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${col} IN (?, ?, ?)`).get(HAND.onDemand, HAND.implOfHand, HAND.manual) as { n: number }).n);

const hash = putBlob('contract X { SECRET-SOURCE-TEXT }');
d.prepare('INSERT INTO files(chain_id, address, path, hash, lib, lib_file, lib_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(1, addr(1), 'contracts/A,"weird".vy', hash, null, null, null);
d.prepare('INSERT INTO files(chain_id, address, path, hash, lib, lib_file, lib_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
  1,
  addr(2),
  '@openzeppelin/contracts/utils/Multicall.sol',
  hash,
  '@openzeppelin/contracts',
  'utils/Multicall.sol',
  '4.9.3',
);
d.prepare('INSERT INTO files(chain_id, address, path, hash, lib, lib_file, lib_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(8453, addr(200), 'Base.sol', hash, null, null, null);
d.prepare('INSERT INTO files(chain_id, address, path, hash, lib, lib_file, lib_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(1, HAND.onDemand, 'HandPickedPath.vy', hash, null, null, null);
for (const [c, a, f] of [
  [1, addr(1), 'vy:nonreentrant-shared-key'],
  [1, addr(1), 'vy:raw-call'],
  [1, addr(2), 'factory'],
  [8453, addr(200), 'sol:delegatecall'],
  [1, HAND.onDemand, 'hand:picked-feature'],
  [1, HAND.manual, 'hand:picked-feature'],
] as const)
  d.prepare('INSERT INTO features(chain_id, address, feature) VALUES (?, ?, ?)').run(c, a, f);
d.prepare('INSERT INTO deployments(chain_id, child, factory, block) VALUES (?, ?, ?, ?)').run(1, addr(100), addr(2), 17000000);
d.prepare('INSERT INTO deployments(chain_id, child, factory, block) VALUES (?, ?, ?, ?)').run(8453, addr(201), addr(200), 5000);
// A public child of a hand-added factory: the child is exported, the link (which names the factory) is not.
d.prepare('INSERT INTO deployments(chain_id, child, factory, block) VALUES (?, ?, ?, ?)').run(1, addr(304), HAND.onDemand, 17000001);
d.prepare('INSERT INTO valuations(chain_id, address, block, block_ts, held_usd, token_usd, assets, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
  1,
  addr(1),
  17802130,
  1690700000,
  1234.5,
  0,
  JSON.stringify([{ symbol: 'ETH', amount: 0.5, usd: 1234.5 }, { symbol: 'EVIL"<sym>', amount: 1, usd: 0, token: addr(9) }]),
  1777777777,
);
d.prepare('INSERT INTO valuations(chain_id, address, block, block_ts, held_usd, token_usd, assets, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(8453, addr(200), 1000, 1690700001, 1, 2, '[]', 1777777778);
d.prepare('INSERT INTO valuations(chain_id, address, block, block_ts, held_usd, token_usd, assets, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(1, HAND.onDemand, 17802130, 1690700000, 5, 0, '[]', 1777777779);
d.prepare('INSERT INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
  'abcdefabcdefabcd',
  1,
  '{"q":"EMBARGOED-QUERY"}',
  1,
  1,
  1,
  'h',
  '{"EMBARGOED-RESULT":1}',
);
d.prepare("INSERT INTO kv(k, v, updated_at) VALUES ('secret:thing', '\"KV-SECRET-VALUE\"', 1)").run();
// A feature's table (e.g. disclosure cases): never exported.
d.exec("CREATE TABLE cases_cases (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO cases_cases(note) VALUES ('CASE-EMBARGOED');");

const count = (sql: string, ...args: (string | number)[]) => Number((d.prepare(sql).get(...args) as { n: number }).n);

/* ------------------------------------------------------------------ helpers */

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const gunzip = (file: string) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');

/** Strict RFC 4180 reader: CRLF record separators, quoted fields with doubled quotes. Keeps whether a field was quoted. */
function parseCsv(text: string): { value: string; quoted: boolean }[][] {
  const rows: { value: string; quoted: boolean }[][] = [];
  let row: { value: string; quoted: boolean }[] = [];
  let i = 0;
  while (i < text.length) {
    let value = '';
    let quoted = false;
    if (text[i] === '"') {
      quoted = true;
      i++;
      for (;;) {
        if (i >= text.length) throw new Error('unterminated quoted field');
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += text[i++];
      }
    } else {
      while (i < text.length && text[i] !== ',' && text[i] !== '\r' && text[i] !== '\n') {
        if (text[i] === '"') throw new Error(`stray quote at ${i}`);
        value += text[i++];
      }
    }
    row.push({ value, quoted });
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '\r' && text[i + 1] === '\n') {
      i += 2;
      rows.push(row);
      row = [];
      continue;
    }
    if (i >= text.length) {
      rows.push(row);
      break;
    }
    throw new Error(`unexpected ${JSON.stringify(text[i])} after a field at ${i} (records must end with CRLF)`);
  }
  return rows;
}

function allText(dir: string): string {
  let out = '';
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    out += f.endsWith('.gz') ? gunzip(p) : fs.readFileSync(p, 'utf8');
  }
  return out;
}

/* ------------------------------------------------------------------ tests */

const exportedRows = (table: string) => count(`SELECT COUNT(*) n FROM ${table}`) - handCount(table);
/** Rows a default export holds per table: everything but the rows about addresses added by hand (and no valuations). */
const DEFAULT_EXPECTED = () => ({
  contracts: exportedRows('contracts'),
  features: exportedRows('features'),
  files: exportedRows('files'),
  // the link from a hand-added factory to its (public) child is withheld too
  deployments: count('SELECT COUNT(*) n FROM deployments') - handCount('deployments', 'factory') - handCount('deployments', 'child'),
});

test('the ops feature loads with its job, routes and commands', () => {
  const ops = loaded.find((f) => f.name === 'ops');
  assert.ok(ops?.ok, `ops failed to load: ${ops?.error}`);
  assert.ok((ops!.registered.jobs ?? 0) >= 1 && (ops!.registered.routes ?? 0) >= 7 && (ops!.registered.commands ?? 0) === 4);
});

test('JSONL export: the default set, exact row counts, sha256 and gzip valid, nothing private or query-derived leaks', async () => {
  const notes: string[] = [];
  const logged: string[] = [];
  const r = await ex.runExport({ format: 'jsonl' }, { progress: (_d, _t, n) => n && notes.push(n), log: (m) => logged.push(m) });
  assert.match(r.id, ex.EXPORT_ID);
  assert.equal(path.dirname(r.dir), ex.exportsRoot());
  assert.ok(r.dir.startsWith(env.dir), 'exports live under BLAST_DATA_DIR');
  const files = fs.readdirSync(r.dir).sort();
  assert.deepEqual(files, ['LICENSE', 'README.md', 'SHA256SUMS', 'contracts.jsonl.gz', 'deployments.jsonl.gz', 'features.jsonl.gz', 'files.jsonl.gz', 'manifest.json'], 'no valuations unless named');

  const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
  assert.equal(m.dataset, 'blast-radius-index');
  assert.equal(m.schema_version, 3);
  // Where each verified source came from (schema 3): the columns are there, after the earlier ones.
  const cols = (m.tables as { table: string; columns: { name: string }[] }[]).find((t) => t.table === 'contracts')!.columns.map((c) => c.name);
  assert.deepEqual(cols.slice(-4), ['security_contact', 'source_origin', 'source_match', 'source_check']);
  assert.equal(m.id, r.id);
  assert.equal(m.generator.version, pkgVersion);
  assert.equal(m.license.spdx, 'CC0-1.0');
  assert.equal(m.format, 'jsonl');
  assert.equal(m.snapshot.consistent, true, 'a WAL database is exported from one read transaction');
  assert.ok(!Number.isNaN(Date.parse(m.generated_at)));
  assert.deepEqual(m.filter, { chains: 'all', tables: ['contracts', 'features', 'files', 'deployments'], include_manual: false });
  assert.deepEqual(m.sensitive, [], 'nothing query-derived: publishable');
  assert.deepEqual(Object.keys(m.opt_in).sort(), ['manual-addresses', 'valuations']);
  assert.ok(!JSON.stringify(m).includes('dropping computed_at'), 'no claim that leaving computed_at out keeps queries undated');

  const expected: Record<string, number> = DEFAULT_EXPECTED();
  assert.equal(r.manualLeftOut, 3);
  assert.ok(logged.some((l) => /3 address\(es\) added by hand left out/.test(l)), 'the operator is told how many were left out');
  assert.ok(!JSON.stringify(m).includes('"manualLeftOut"') && !/left out: \d/.test(JSON.stringify(m)), 'the manifest does not count them');
  for (const t of m.tables) {
    assert.equal(t.rows, expected[t.table], `${t.table} row count`);
    const buf = fs.readFileSync(path.join(r.dir, t.name));
    assert.equal(t.bytes, buf.length);
    assert.equal(t.sha256, sha(buf));
    const lines = zlib.gunzipSync(buf).toString('utf8').split('\n');
    assert.equal(lines.pop(), '', 'every line ends with \\n');
    assert.equal(lines.length, t.rows);
    const cols = ex.TABLES[t.table as keyof typeof ex.TABLES].columns.map((c) => c.name);
    for (const l of lines) assert.deepEqual(Object.keys(JSON.parse(l)), cols, `${t.table}: exactly the documented columns, in order`);
  }
  for (const f of m.files) assert.equal(f.sha256, sha(fs.readFileSync(path.join(r.dir, f.name))));

  // SHA256SUMS covers every other file, in `sha256sum -c` format
  const sums = fs.readFileSync(path.join(r.dir, 'SHA256SUMS'), 'utf8').trim().split('\n');
  assert.equal(sums.length, files.length - 1);
  for (const line of sums) {
    const [h, name] = line.split('  ');
    assert.equal(h, sha(fs.readFileSync(path.join(r.dir, name))), name);
  }

  // per-chain coverage
  const byChain = Object.fromEntries(m.chains.map((c: { chain_id: number }) => [c.chain_id, c]));
  assert.deepEqual(Object.keys(byChain).map(Number).sort((a, b) => a - b), [1, 8453]);
  assert.equal(byChain[1].rows.contracts, TRICKY.length + 1 + 3, 'TRICKY, the clone, and the three public ones among 30x');
  assert.equal(byChain[8453].rows.contracts, 2);
  assert.equal(byChain[1].verified, TRICKY.length + 2);
  assert.equal(byChain[8453].name, 'Base');
  assert.equal(byChain[1].by_language.vyper, TRICKY.length + 1 + 3);
  // what kinds of features the export holds, per chain (addresses, not rows: addr(1) has two vy: features)
  assert.deepEqual(byChain[1].features_by_prefix, { factory: 1, vy: 1 }, 'the hand-added addresses are not counted either');
  assert.deepEqual(byChain[8453].features_by_prefix, { sol: 1 });
  assert.deepEqual(m.background, [], 'no unfinished background work');

  // values are exact
  const contracts = gunzip(path.join(r.dir, 'contracts.jsonl.gz')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(contracts.filter((c) => c.chain_id === 1 && c.address <= addr(TRICKY.length)).map((c) => c.name).sort(), [...TRICKY].sort());
  assert.equal(contracts.find((c) => c.address === addr(1)).security_contact, 'security@example.org');
  for (const [a, why] of [
    [addr(302), "'implementation' alone: a public proxy's implementation"],
    [addr(304), 'a factory child'],
    [addr(305), 'hand-added, but also in a Blockscout listing'],
  ])
    assert.ok(contracts.some((c) => c.address === a), why);
  const deployments = gunzip(path.join(r.dir, 'deployments.jsonl.gz')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(!deployments.some((x) => x.child === addr(304)), 'the link naming a hand-added factory is withheld');

  // nothing private, nothing about the addresses added by hand
  const everything = allText(r.dir);
  for (const s of [...SECRETS, ...HAND_NAMES, 'HandPickedPath.vy', 'hand:picked-feature', ...Object.values(HAND)]) assert.ok(!everything.includes(s), `${s} must not be exported`);
  for (const col of ['discovered_via', 'discovered_at', 'priority', 'hint_balance_wei', 'computed_at', 'block_ts', '"error"']) assert.ok(!everything.includes(`"${col.replace(/"/g, '')}":`), `column ${col} must not be exported`);

  // LICENSE is the full CC0 legal code; README documents every exported column and the privacy rules
  const lic = fs.readFileSync(path.join(r.dir, 'LICENSE'), 'utf8');
  for (const s of ['CC0 1.0 Universal', 'Statement of Purpose', '1. Copyright and Related Rights.', '2. Waiver.', '3. Public License Fallback.', '4. Limitations and Disclaimers.', 'Directive 96/9/EC'])
    assert.ok(lic.includes(s), `LICENSE has ${s}`);
  assert.ok(lic.length > 6000);
  const readme = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8');
  for (const t of m.tables) for (const c of ex.TABLES[t.table as keyof typeof ex.TABLES].columns) assert.ok(readme.includes(`\`${c.name}\``), `README documents ${t.table}.${c.name}`);
  assert.ok(readme.includes('sha256sum -c SHA256SUMS'));
  assert.match(readme, /## Privacy\n\nThis export holds no query-derived data/);
  assert.match(readme, /valuations: a by-product of the queries .* Not in this export\./);
  assert.ok(notes.some((n) => /contracts done/.test(n)), 'progress reported per table');
});

test('query-derived parts are opt-in: valuations (no block_ts or computed_at) and addresses added by hand, marked sensitive', async () => {
  const r = await ex.runExport({ format: 'jsonl', tables: [...ex.EXPORT_TABLES], includeManual: true });
  const m = r.manifest;
  assert.deepEqual(m.sensitive, ['valuations', 'manual-addresses']);
  assert.deepEqual(m.filter, { chains: 'all', tables: [...ex.EXPORT_TABLES], include_manual: true });
  assert.equal(r.manualLeftOut, 0);
  const rows = Object.fromEntries(m.tables.map((t) => [t.table, t.rows]));
  for (const t of ['contracts', 'features', 'files', 'deployments', 'valuations']) assert.equal(rows[t], count(`SELECT COUNT(*) n FROM ${t}`), `${t}: every row`);
  const vals = gunzip(path.join(r.dir, 'valuations.jsonl.gz')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(Object.keys(vals[0]), ['chain_id', 'address', 'block', 'held_usd', 'token_usd', 'assets'], 'no block_ts, no computed_at');
  assert.ok(Array.isArray(vals[0].assets) && vals.some((v) => v.assets[1]?.symbol === 'EVIL"<sym>'), 'JSON columns are parsed');
  const everything = allText(r.dir);
  for (const n of HAND_NAMES) assert.ok(everything.includes(n), `${n} is included on request`);
  for (const s of SECRETS) assert.ok(!everything.includes(s), `${s} is still never exported`);
  const readme = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8');
  assert.match(readme, /This export holds query-derived data \(valuations, manual-addresses\)/);
  assert.match(readme, /Included in this export\./);
  assert.equal(ex.isPublishable(m), false);
  const summary = ex.summarize(m);
  assert.deepEqual([summary.sensitive, summary.publishable, summary.filter.includeManual], [['valuations', 'manual-addresses'], false, true]);

  const onlyVal = await ex.runExport({ format: 'csv', tables: ['valuations'] });
  assert.deepEqual(onlyVal.manifest.sensitive, ['valuations']);
  assert.equal(onlyVal.manifest.tables[0].rows, count('SELECT COUNT(*) n FROM valuations') - handCount('valuations'), 'hand-added valuations stay out without includeManual');
});

test('CSV export: RFC 4180, CRLF, quotes, commas and newlines round-trip, formula cells neutralised, NULL vs empty string kept apart', async () => {
  const r = await ex.runExport({ format: 'csv', tables: [...ex.EXPORT_TABLES] });
  const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
  assert.equal(m.csv.dialect, 'RFC 4180');
  assert.equal(m.csv.formula_prefix, "'");
  assert.match(m.csv.formula_rule, /begins with =, \+, -, @/);
  for (const t of m.tables) {
    const rows = parseCsv(gunzip(path.join(r.dir, t.name)));
    const cols = ex.TABLES[t.table as keyof typeof ex.TABLES].columns.map((c) => c.name);
    assert.deepEqual(
      rows[0].map((c) => c.value),
      cols,
      `${t.table} header`,
    );
    assert.equal(rows.length - 1, t.rows, `${t.table} rows`);
    for (const row of rows) assert.equal(row.length, cols.length);
  }
  const rows = parseCsv(gunzip(path.join(r.dir, 'contracts.csv.gz')));
  const head = rows[0].map((c) => c.value);
  const nameAt = head.indexOf('name');
  const addrAt = head.indexOf('address');
  const contactAt = head.indexOf('security_contact');
  const names = rows.slice(1).filter((x) => x[addrAt].value <= addr(TRICKY.length)).map((x) => x[nameAt]);
  const expectedNames = TRICKY.map((n) => (ex.FORMULA_START.test(n) ? `'${n}` : n));
  assert.deepEqual(names.map((n) => n.value).sort(), [...expectedNames].sort(), 'names are exact, except that a formula gets a leading quote');
  assert.ok(names.some((n) => n.value === `'=HYPERLINK("http://evil.example","x")`), 'the formula cell is text');
  assert.ok(!names.some((n) => /^\s*[=+\-@]/.test(n.value)), 'no cell starts a formula');
  const empty = names.find((n) => n.value === '')!;
  assert.equal(empty.quoted, true, 'an empty string is ""');
  const clone = rows.slice(1).find((x) => x[addrAt].value === addr(100))!;
  assert.deepEqual(clone[nameAt], { value: '', quoted: false }, 'NULL is an empty field');
  assert.equal(clone[contactAt].value, '');
  const files = parseCsv(gunzip(path.join(r.dir, 'files.csv.gz')));
  assert.ok(files.some((x) => x[2].value === 'contracts/A,"weird".vy'));
  const vals = parseCsv(gunzip(path.join(r.dir, 'valuations.csv.gz')));
  const assetsAt = vals[0].findIndex((c) => c.value === 'assets');
  assert.equal(JSON.parse(vals[1][assetsAt].value)[1].symbol, 'EVIL"<sym>', 'JSON columns hold the JSON text');
  for (const s of SECRETS) assert.ok(!allText(r.dir).includes(s));
  assert.match(fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8'), /Spreadsheet safety: a text cell/);
});

test('CSV formula rule: the same cells as the core CSV (csvCell) are neutralised; numbers and JSONL are untouched', async () => {
  const { csvCell } = await import('../src/query/engine.ts');
  const samples = ['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx', '  =cmd', ' +x', 'a=b', 'plain', 'x-1', '', "'already", '=', '-', 'contracts/A.vy'];
  for (const v of samples) {
    const core = csvCell(v).replace(/^"|"$/g, '');
    assert.equal(ex.csvField(v).replace(/^"|"$/g, '').startsWith("'") && !v.startsWith("'"), core.startsWith("'") && !v.startsWith("'"), JSON.stringify(v));
  }
  assert.equal(ex.csvField(-5), '-5', 'numbers are not text');
  assert.equal(ex.csvField(-0.5), '-0.5');
  assert.equal(ex.jsonlLine([{ name: 'n', type: 'text', description: '' }], { n: '=1+1' }), '{"n":"=1+1"}\n', 'JSONL keeps the exact value');
});

test('chain and table filters', async () => {
  const r = await ex.runExport({ format: 'jsonl', chains: [8453], tables: ['contracts', 'features'] });
  assert.deepEqual(fs.readdirSync(r.dir).sort(), ['LICENSE', 'README.md', 'SHA256SUMS', 'contracts.jsonl.gz', 'features.jsonl.gz', 'manifest.json']);
  const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
  assert.deepEqual(m.filter, { chains: [8453], tables: ['contracts', 'features'], include_manual: false });
  assert.deepEqual(m.chains.map((c: { chain_id: number }) => c.chain_id), [8453]);
  assert.equal(m.tables[0].rows, 2);
  const lines = gunzip(path.join(r.dir, 'contracts.jsonl.gz')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.every((l) => l.chain_id === 8453));
  // a chain with nothing indexed is still listed, with zero rows
  const op = await ex.runExport({ format: 'csv', chains: [10] });
  const om = JSON.parse(fs.readFileSync(path.join(op.dir, 'manifest.json'), 'utf8'));
  assert.deepEqual(om.chains, [{ chain_id: 10, name: 'OP Mainnet', rows: { contracts: 0, features: 0, files: 0, deployments: 0 }, verified: 0, by_language: {}, features_by_prefix: {} }]);
  assert.equal(parseCsv(gunzip(path.join(op.dir, 'contracts.csv.gz'))).length, 1, 'just the header');
});

test('the manifest and README say when background work was unfinished: its derived rows cover part of the index', async () => {
  const registry = await import('../src/core/registry.ts');
  registry.registerJob({ type: 'demo:analyze', describe: 'test', run: async () => ({ remaining: 0 }) });
  registry.registerSchedule({ id: 'demo:analyze-pending', job: 'demo:analyze', everyMs: 600_000 });
  const t = Math.floor(Date.now() / 1000);
  d.prepare("INSERT INTO jobs(id, type, key, params, status, progress, log, result, created_at, started_at, finished_at) VALUES ('00000000000000c1', 'demo:analyze', 'any', '{}', 'done', '{}', '[]', ?, ?, ?, ?)").run(
    JSON.stringify({ remaining: 18_468, remainingNote: 'addresses whose bytecode is not analyzed yet: their code:* features are missing' }),
    t - 60,
    t - 60,
    t - 30,
  );
  const logged: string[] = [];
  try {
    const r = await ex.runExport({ format: 'jsonl', tables: ['contracts', 'features'] }, { log: (x) => logged.push(x) });
    const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
    assert.deepEqual(m.background, [
      {
        schedule: 'demo:analyze-pending',
        job: 'demo:analyze',
        remaining: 18_468,
        note: 'addresses whose bytecode is not analyzed yet: their code:* features are missing',
        as_of: new Date((t - 30) * 1000).toISOString(),
      },
    ]);
    const readme = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8');
    assert.match(readme, /## Completeness/);
    assert.match(readme, /- Ethereum: factory 1, vy 1/);
    assert.match(readme, /This export holds no `code:` features: the bytecode analysis had not written any when it was taken\./);
    assert.match(readme, /Background work was not finished when this export was taken/);
    assert.match(readme, /- `demo:analyze-pending`: 18468 left to do \(addresses whose bytecode is not analyzed yet: their code:\* features are missing\)/);
    assert.ok(logged.some((l) => /demo:analyze-pending had 18468 left to do/.test(l)), 'the operator is told too');
  } finally {
    d.prepare("DELETE FROM jobs WHERE type = 'demo:analyze'").run();
  }
});

test('params are checked: bad format, unknown table or key, unknown chain, includeManual', async () => {
  await assert.rejects(ex.runExport({ format: 'xml' as never }), /format must be jsonl or csv/);
  await assert.rejects(ex.runExport({ format: 'jsonl', tables: ['kv' as never] }), /unknown table "kv"/);
  await assert.rejects(ex.runExport({ format: 'jsonl', chains: [999] }), /known chain ids/);
  await assert.rejects(ex.runExport({ format: 'jsonl', includeManual: 'yes' as never }), /includeManual must be true or false/);
  assert.deepEqual(ex.exportParamErrors({ format: 'csv', out: '/etc' }), ['unknown param "out" (allowed: chains, format, tables, includeManual)']);
});

test('the export streams: the event loop keeps turning while rows are written', async () => {
  const ins = d.prepare('INSERT INTO features(chain_id, address, feature) VALUES (?, ?, ?)');
  d.exec('BEGIN');
  for (let i = 0; i < 30_000; i++) ins.run(42161, addr(10_000 + i), 'bulk:feature');
  d.exec('COMMIT');
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  try {
    const r = await ex.runExport({ format: 'jsonl', tables: ['features'] });
    assert.equal(r.manifest.tables[0].rows, exportedRows('features'));
  } finally {
    clearInterval(timer);
    d.prepare("DELETE FROM features WHERE feature = 'bulk:feature'").run();
  }
  assert.ok(ticks > 0, 'timers ran during the export');
});

test('a cancelled export leaves nothing behind', async () => {
  const before = fs.readdirSync(ex.exportsRoot()).sort();
  const ctl = new AbortController();
  await assert.rejects(
    ex.runExport({ format: 'jsonl' }, { signal: ctl.signal, progress: () => ctl.abort(new Error('cancelled by test')) }),
    /cancelled by test/,
  );
  assert.deepEqual(fs.readdirSync(ex.exportsRoot()).sort(), before, 'no export and no temp directory');
});

test('--out: a new or empty directory is used; a non-empty one is refused', async () => {
  const target = path.join(env.dir, 'out', 'dataset');
  const r = await ex.runExport({ format: 'csv', tables: ['deployments'] }, {}, { out: target, keepPaths: true });
  assert.equal(r.dir, target);
  assert.ok(fs.existsSync(path.join(target, 'deployments.csv.gz')));
  await assert.rejects(ex.runExport({ format: 'csv' }, {}, { out: target, keepPaths: true }), /already exists and is not an empty directory/);
  const empty = path.join(env.dir, 'out', 'empty');
  fs.mkdirSync(empty);
  await ex.runExport({ format: 'jsonl', tables: ['features'] }, {}, { out: empty });
  assert.ok(fs.existsSync(path.join(empty, 'manifest.json')));
  assert.deepEqual(
    fs.readdirSync(path.join(env.dir, 'out')).filter((n) => n.startsWith('.')),
    [],
    'no temp directory left next to it',
  );
});

test('errors carry no local paths (a job error is shown to API users); the CLI keeps them', async () => {
  const root = ex.exportsRoot();
  const aside = `${root}.aside`;
  fs.renameSync(root, aside);
  fs.writeFileSync(root, 'a file where the exports directory should be');
  try {
    const { id } = submitJob('ops:export', { format: 'csv', tables: ['features'] });
    const job = await waitForJob(id, 20_000);
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /^export failed: E(EXIST|NOTDIR)/);
    assert.match(job.error ?? '', /<data dir>\/exports/);
    const record = JSON.stringify(getJob(id));
    assert.ok(!record.includes(env.dir) && !record.includes(fs.realpathSync(env.dir)), `no server path in the job record: ${job.error}`);
    await assert.rejects(ex.runExport({ format: 'csv' }), (e: Error & { code?: string }) => !e.message.includes(env.dir) && /^E(EXIST|NOTDIR)$/.test(e.code ?? ''));
    await assert.rejects(ex.runExport({ format: 'csv' }, {}, { keepPaths: true }), (e: Error) => e.message.includes(root), 'the operator sees the path');
  } finally {
    fs.rmSync(root);
    fs.renameSync(aside, root);
  }
  const other = ex.pathFreeError(Object.assign(new Error("EACCES: permission denied, open '/somewhere/else/file.gz'"), { code: 'EACCES' }));
  assert.equal(other.message, "export failed: EACCES: permission denied, open '<path>'");
  assert.equal((other as Error & { code?: string }).code, 'EACCES');
});

test('the ops:export job: names normalised, defaults canonical, deduped while running, result recorded', async () => {
  assert.throws(() => submitJob('ops:export', { format: 'csv', tables: ['commitments'] }), /unknown table "commitments"/);
  assert.throws(() => submitJob('ops:export', { format: 'csv', chains: ['nowhere'] }), /Unknown chain/);
  assert.throws(() => submitJob('ops:export', { format: 'csv', dir: '/tmp' }), /unknown param "dir"/);
  assert.throws(() => submitJob('ops:export', { format: 'csv', includeManual: 1 }), /includeManual must be true or false/);
  const a = submitJob('ops:export', { format: 'CSV', chains: ['base', 'ethereum', 'base'], tables: ['valuations', 'contracts'] });
  const b = submitJob('ops:export', { format: 'csv', chains: [1, 8453], tables: ['contracts', 'valuations'], includeManual: false });
  assert.equal(b.id, a.id, 'the same export asked twice is one job');
  assert.equal(b.deduped, true);
  const job = await waitForJob(a.id, 20_000);
  assert.equal(job.status, 'done', job.error ?? '');
  assert.deepEqual(job.params, { format: 'csv', chains: [1, 8453], tables: ['contracts', 'valuations'] });
  const result = job.result as { id: string; rows: Record<string, number>; sensitive: string[]; manualLeftOut: number };
  assert.match(result.id, ex.EXPORT_ID);
  assert.deepEqual(result.rows, {
    contracts: count('SELECT COUNT(*) n FROM contracts WHERE chain_id IN (1, 8453)') - handCount('contracts'),
    valuations: count('SELECT COUNT(*) n FROM valuations') - handCount('valuations'),
  });
  assert.deepEqual(result.sensitive, ['valuations']);
  assert.equal(result.manualLeftOut, 3);
  assert.ok(!JSON.stringify(getJob(a.id)).includes(env.dir), 'the job record holds no server paths');
  const dflt = submitJob('ops:export', { format: 'jsonl', tables: ['deployments', 'files', 'features', 'contracts'], includeManual: false });
  assert.deepEqual(getJob(dflt.id)!.params, { format: 'jsonl' }, 'the default set, named or not, is one canonical form');
  await waitForJob(dflt.id, 20_000);
  const all = submitJob('ops:export', { format: 'jsonl', tables: [...ex.EXPORT_TABLES], includeManual: true });
  assert.deepEqual(getJob(all.id)!.params, { format: 'jsonl', tables: [...ex.EXPORT_TABLES], includeManual: true }, 'opting in is explicit and kept');
  await waitForJob(all.id, 20_000);
});

test('listing, the download allow-list, public-only filtering and removal', async () => {
  const r = await ex.runExport({ format: 'csv', tables: ['features'] });
  const sensitive = await ex.runExport({ format: 'csv', tables: ['features', 'valuations'] });
  const list = ex.listExports();
  const mine = list.find((x) => x.id === r.id)!;
  assert.ok(mine, 'listed');
  assert.deepEqual(
    mine.tables.map((t) => t.file),
    ['features.csv.gz'],
  );
  assert.deepEqual([mine.sensitive, mine.publishable], [[], true]);
  assert.ok(list.every((x, i) => i === 0 || list[i - 1].id >= x.id), 'newest first');
  assert.equal(mine.totalBytes, mine.tables[0].bytes + mine.files.reduce((a, f) => a + f.bytes, 0));

  // anonymous visitors of a public instance: only exports without query-derived data
  const pub = ex.listExports(100, { publicOnly: true }).map((x) => x.id);
  assert.ok(pub.includes(r.id) && !pub.includes(sensitive.id));
  assert.ok(pub.every((id) => ex.listExports().find((x) => x.id === id)!.publishable));
  assert.equal(ex.exportFile(sensitive.id, 'features.csv.gz', { publicOnly: true }), null);
  assert.equal(ex.exportFile(sensitive.id, 'LICENSE', { publicOnly: true }), null, 'not even its meta files');
  assert.ok(ex.exportFile(sensitive.id, 'features.csv.gz'), 'with a token it is there');
  assert.ok(ex.exportFile(r.id, 'features.csv.gz', { publicOnly: true }));
  // an export written before schema 2 (no `sensitive`) is never public: it may hold anything
  const old = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
  const legacy = { ...old, schema_version: 1 };
  delete legacy.sensitive;
  assert.deepEqual(ex.sensitiveOf(legacy), ['unknown']);
  assert.equal(ex.isPublishable(legacy), false);

  // incomplete, hidden and symlinked directories are not exports
  const root = ex.exportsRoot();
  fs.mkdirSync(path.join(root, '.tmp-20990101T000000Z-00000000'));
  fs.mkdirSync(path.join(root, '20990101T000000Z-11111111'));
  fs.symlinkSync(r.dir, path.join(root, '20990101T000000Z-22222222'));
  const ids = ex.listExports().map((x) => x.id);
  assert.ok(!ids.includes('20990101T000000Z-11111111') && !ids.includes('20990101T000000Z-22222222'));

  assert.ok(ex.exportFile(r.id, 'features.csv.gz'));
  assert.equal(ex.exportFile(r.id, 'features.csv.gz')!.type, 'application/gzip');
  assert.equal(ex.exportFile(r.id, 'manifest.json')!.type, 'application/json; charset=utf-8');
  assert.equal(ex.exportFile(r.id, 'README.md')!.type, 'text/markdown; charset=utf-8');
  assert.equal(ex.exportFile(r.id, 'LICENSE')!.type, 'text/plain; charset=utf-8');
  assert.equal(ex.exportFile(r.id, 'SHA256SUMS')!.type, 'text/plain; charset=utf-8');
  assert.equal(ex.exportFile(r.id, 'contracts.csv.gz'), null, 'allowed name, but not part of this export');
  for (const bad of ['../manifest.json', 'manifest.json/', '.hidden', 'notes.txt', 'features.csv.gz.bak', ''])
    assert.equal(ex.exportFile(r.id, bad), null, bad);
  assert.equal(ex.exportFile('20990101T000000Z-22222222', 'features.csv.gz'), null, 'symlinked export');
  assert.equal(ex.exportFile('../x', 'LICENSE'), null);
  // a file swapped for a symlink is refused
  fs.rmSync(path.join(r.dir, 'LICENSE'));
  fs.symlinkSync('/etc/hosts', path.join(r.dir, 'LICENSE'));
  assert.equal(ex.exportFile(r.id, 'LICENSE'), null);

  assert.equal(ex.removeExport('20990101T000000Z-22222222'), false, 'a symlink is not removed through');
  assert.ok(fs.existsSync(r.dir));
  assert.equal(ex.removeExport(r.id), true);
  assert.equal(fs.existsSync(r.dir), false);
  assert.equal(ex.removeExport(r.id), false);
  assert.equal(ex.removeExport('..'), false);
});

test('encoders', () => {
  const cols = [
    { name: 'a', type: 'text' as const, description: '' },
    { name: 'b', type: 'json' as const, description: '' },
  ];
  assert.equal(ex.csvField(null), '');
  assert.equal(ex.csvField(''), '""');
  assert.equal(ex.csvField('a"b'), '"a""b"');
  assert.equal(ex.csvField(' x'), '" x"');
  assert.equal(ex.csvField(12.5), '12.5');
  assert.equal(ex.csvField('=1+1'), "'=1+1");
  assert.equal(ex.csvField('=SUM(A1,B1)'), `"'=SUM(A1,B1)"`, 'neutralised, then quoted for the comma');
  assert.equal(ex.csvField('  -x'), "'  -x", 'leading spaces do not hide a formula');
  assert.equal(ex.csvLine(cols, { a: 'x,y', b: '[1]' }), '"x,y",[1]\r\n');
  assert.equal(ex.csvLine(cols, { a: 'plain', b: '[1,2]' }), 'plain,"[1,2]"\r\n');
  assert.equal(ex.jsonlLine(cols, { a: 'x', b: '[1,2]' }), '{"a":"x","b":[1,2]}\n');
  assert.equal(ex.jsonlLine(cols, { a: null, b: 'not json' }), '{"a":null,"b":"not json"}\n');
  assert.match(ex.newExportId(new Date('2026-11-25T23:15:00.123Z')), /^20261125T231500Z-[0-9a-f]{8}$/);
});
