/**
 * ops and Sourcify: the doctor's 'sourcify' check (the core client's own check, from its state: never a request to
 * Sourcify), and the dataset export counting Sourcify's listing (discovered_via 'sourcify') as generic discovery, not
 * as an address added by hand. No network: fetch answers 503 for the doctor's other checks, and no RPC is configured.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const SF_ENV = { BLAST_SOURCIFY: '', BLAST_SOURCIFY_URL: '', BLAST_SOURCIFY_CONTACT: '', BLAST_SOURCIFY_USER_AGENT: '', BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY: '' };
// INFURA_PROJECT_IDS empty: the RPC checks skip instead of reaching a network.
const env = prepareEnv({ features: 'ops', featuresDir, env: { INFURA_PROJECT_IDS: '', ...SF_ENV } });
after(env.cleanup);
const { d } = await bootTest(env);
const doctor = await import('../src/features/ops/doctor.ts');
const ex = await import('../src/features/ops/export.ts');

const fetched: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: unknown) => {
  fetched.push(String(u));
  return new Response('busy', { status: 503 });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
  Object.assign(process.env, SF_ENV);
});

const sourcifyCheck = async () => {
  const r = await doctor.runDoctor({ timeoutMs: 1000 });
  return { r, c: r.checks.find((x) => x.id === 'sourcify')! };
};

test("doctor: a 'sourcify' check from the client's state (enabled, base URL, User-Agent and contact, breaker, lookups against the cap), never a request", async () => {
  const { r, c } = await sourcifyCheck();
  assert.equal(c.label, 'Sourcify');
  assert.equal(c.status, 'warn', c.detail);
  assert.match(c.detail, /names no contact[\s\S]*https:\/\/sourcify\.dev\/server, 0 of 2,000 lookups today \(UTC\)[\s\S]*User-Agent "blast-radius\//);
  assert.deepEqual([c.data!.enabled, c.data!.contactSet, c.data!.breakerOpen, c.data!.lookupsToday, c.data!.cap], [true, false, false, 0, 2000]);
  assert.equal(r.checks.filter((x) => x.id === 'sourcify').length, 1);
  assert.match(doctor.formatDoctor(r), /\n {2}WARN {2}Sourcify +the User-Agent names no contact/);

  process.env.BLAST_SOURCIFY_CONTACT = 'security@example.org';
  assert.equal((await sourcifyCheck()).c.status, 'ok');
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '0';
  assert.match((await sourcifyCheck()).c.detail, /BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY is 0/);
  process.env.BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY = '';
  process.env.BLAST_SOURCIFY = 'off';
  assert.deepEqual(
    (({ status, detail }) => [status, detail])((await sourcifyCheck()).c),
    ['skip', 'Sourcify is turned off (BLAST_SOURCIFY=off)'],
  );
  process.env.BLAST_SOURCIFY = '';
  process.env.BLAST_SOURCIFY_URL = 'http://sourcify.example/server';
  const bad = await sourcifyCheck();
  assert.equal(bad.c.status, 'fail', 'an unusable BLAST_SOURCIFY_URL fails the doctor');
  assert.equal(bad.r.ok, false);
  Object.assign(process.env, SF_ENV);
  assert.ok(fetched.length > 0, 'the other network checks ran (mocked)');
  assert.ok(!fetched.some((u) => /sourcify/i.test(u)), `never a request to Sourcify: ${fetched.join(' ')}`);
});

test("export: contracts from Sourcify's listing are generic discovery (exported); hand-added ones are withheld unless also listed", async () => {
  const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  const put = d.prepare(`INSERT INTO contracts(chain_id, address, status, discovered_via, discovered_at, verified, name) VALUES (?, ?, 'fetched', ?, 1700000000, 1, ?)`);
  put.run(137, addr(1), 'sourcify', 'FromSourcify');
  put.run(137, addr(2), 'manual sourcify', 'HandAddedAndListed');
  put.run(137, addr(3), 'implementation sourcify', 'ImplOfListed');
  put.run(137, addr(4), 'manual', 'HandAddedOnly');
  put.run(137, addr(5), 'on-demand', 'OnDemandOnly');
  const r = await ex.runExport({ format: 'jsonl', tables: ['contracts'] });
  const rows = zlib
    .gunzipSync(fs.readFileSync(path.join(r.dir, 'contracts.jsonl.gz')))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { address: string; name: string });
  assert.deepEqual(rows.map((x) => x.name).sort(), ['FromSourcify', 'HandAddedAndListed', 'ImplOfListed']);
  assert.equal(r.manualLeftOut, 2);
});
