// cases with the contacts feature loaded: a case reads its targets' contacts from the contacts feature as they are now
// (through its result enricher, found in the core registry), not as the stored result knew them at query time, and
// "Refresh contacts" reads them again, logging each target whose contacts changed (contacts are private fields).
// The contacts caches are seeded directly and automatic lookups are off, so nothing here reaches the network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'cases,contacts', featuresDir, env: { BLAST_CONTACTS_AUTO_LOOKUPS: 'off' } });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const model = await import('../src/features/cases/model.ts');
const cc = await import('../src/features/cases/contacts.ts');
const exp = await import('../src/features/cases/export.ts');
const store = await import('../src/features/contacts/store.ts');
const bs = await import('../src/features/contacts/blockscout.ts');
const sec = await import('../src/features/contacts/securitytxt.ts');
const { canonicalJson } = await import('../src/util/json.ts');
const { startServer } = await import('../src/server/server.ts');

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const HASH = (n: number) => n.toString(16).padStart(64, 'c');

type Tag = { slug?: string; name: string; tagType: string; meta?: Record<string, unknown> };
const tags = (addr: string, list: Tag[]) => store.putSource(1, addr, 'blockscout-metadata', { status: list.length ? 'ok' : 'empty', data: list.map((t) => bs.parseTag(t)), url: 'https://metadata.example', ttlSec: 3600 });
const securityTxt = (domain: string, contact: string) => {
  const url = `https://${domain}/.well-known/security.txt`;
  const raw = `Contact: ${contact}\nExpires: 2099-01-01T00:00:00.000Z\n`;
  return store.putSecurityTxt({ domain, status: 'ok', url, raw, error: null, parsed: sec.parseSecurityTxt(raw, { url }) });
};

let seq = 0;
/** A stored result whose contacts are what the enricher had at query time: nothing known yet, lookups pending. */
function commit(rows: { address: string; totalUsd: number; securityContact?: string | null }[]) {
  const generatedAt = 1_795_000_000 + seq++;
  const blocks = { '1': 17_802_130 };
  const results = rows.map((r, i) => ({
    rank: i + 1,
    chainId: 1,
    name: `Row ${i + 1}`,
    heldUsd: r.totalUsd,
    tokenUsd: 0,
    securityContact: r.securityContact ?? null,
    extras: { contacts: { team: null, contacts: [], securityTxt: null, labels: [], confidence: 'low', reachable: false, related: [], pending: ['blockscout', 'deployer'], job: 'abcdef0123456789' } },
    ...r,
  }));
  const query = { label: `contacts ${seq}` };
  const canonical = canonicalJson({ version: 3, query, chains: [1], blocks, generatedAt, list: results.map((r) => [1, r.address, Math.round(r.totalUsd)]), partial: false });
  const listHash = sha(canonical);
  const id = listHash.slice(0, 16);
  const result = { query, chains: [1], blocks, block: blocks['1'], generatedAt, results, commitment: { id, listHash, version: 3 }, warnings: [], partial: false, settled: true };
  d.prepare('INSERT OR REPLACE INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    generatedAt,
    JSON.stringify(query),
    blocks['1'],
    results.length,
    0,
    listHash,
    JSON.stringify({ canonical, result }),
  );
  return { id };
}

// CRV/ETH-like pool: its own tags name Curve.fi with no website. Another contract's tags (Curve's deployer) name Curve
// with its website, whose security.txt is cached: the contacts feature's team directory gives the pool that channel.
const POOL = A(0x8301);
const DEPLOYER_TAGGED = A(0xbabe);
const OTHER = A(0x9999);
const LATE = A(0x7777);
const POOL2 = A(0x8302);
for (const [a, n] of [
  [POOL, 1],
  [OTHER, 2],
  [LATE, 3],
  [POOL2, 4],
] as const)
  seedContract(d, { chain: 1, address: a, name: `Contract ${n}`, code: HASH(n) });
tags(POOL, [{ name: 'Curve.fi', tagType: 'protocol', slug: 'curvefi', meta: { appID: 'curve' } }]);
tags(POOL2, [{ name: 'Curve.fi', tagType: 'protocol', slug: 'curvefi', meta: { appID: 'curve' } }]);
tags(DEPLOYER_TAGGED, [{ name: 'Curve: Deployer 2', tagType: 'name', meta: { tooltipUrl: 'https://www.curve.finance/', main_entity: 'Curve Finance' } }]);
securityTxt('www.curve.finance', 'mailto:security@curve.finance');
tags(OTHER, []);
// LATE: never looked up yet (no tags cached)

test('the contacts feature is loaded, and its enricher is what cases reads contacts through', () => {
  assert.deepEqual(
    loaded.filter((f) => f.ok).map((f) => f.name),
    ['cases', 'contacts'],
  );
  assert.ok(cc.contactsAvailable());
});

test("a case reads its targets' contacts now: the stored result's pending snapshot is not what the case keeps", async () => {
  const c0 = commit([
    { address: POOL, totalUsd: 46_500_000 },
    { address: OTHER, totalUsd: 1_000 },
    { address: LATE, totalUsd: 10 },
  ]);
  // Before: model.createCase alone snapshots what the stored result knew (the query's pending lookups).
  const frozen = model.createCase({ title: 'frozen', from: c0.id }, 'x');
  assert.deepEqual(model.getTarget(frozen.case.id, 1, POOL)?.contacts && JSON.parse(model.getTarget(frozen.case.id, 1, POOL)!.contacts!).list, []);
  // The case the API and CLI create reads them from the contacts feature: the pool reaches Curve's security.txt.
  const res = await cc.createCaseWithContacts({ title: 'live', from: c0.id }, 'x');
  const t = (a: string) => model.listTargets(res.case.id).targets.find((x) => x.address === a)!;
  assert.equal(t(POOL).team, 'Curve.fi');
  assert.deepEqual(
    t(POOL).contacts?.list.map((x) => [x.value, x.scope, x.note ?? null]),
    [
      ['security@curve.finance', 'team', null],
      ['https://www.curve.finance/', 'team', 'website'],
    ],
  );
  assert.equal(t(POOL).contacts?.reachable, true);
  assert.equal(t(POOL).contacts?.confidence, 'high');
  assert.ok((t(POOL).contacts?.asOf ?? 0) > 1_795_000_000, 'read now, not at query time');
  assert.deepEqual(t(POOL).contacts?.pending, ['deployer'], 'what is still not looked up is kept');
  // LATE was never looked up: no contacts, lookups pending, and the creation says so.
  assert.deepEqual(t(LATE).contacts?.list, []);
  assert.ok(t(LATE).contacts?.pending?.includes('blockscout'));
  assert.equal(res.contactsPending, 3);
  assert.match(res.warnings.join(' '), /Contacts: 3 of 3 targets still lacked some lookups .*Refresh contacts.* cases contacts case_/);
  // The private Markdown export has them, with when they were read.
  const md = exp.privateMarkdown(res.case.id);
  assert.match(md, /Contacts as read from the contacts feature at \d{4}-\d\d-\d\dT/);
  assert.ok(md.split('\n').some((l) => l.includes(POOL) && l.includes('security\\@curve.finance')), 'the pool row has its contact');
  assert.ok(md.split('\n').some((l) => l.includes(LATE) && l.includes('none known (lookups pending)')));
});

test('Refresh contacts stores what changed, logs one private entry per changed target, keeps a team set by hand', async () => {
  const c0 = commit([
    { address: POOL, totalUsd: 46_500_000 },
    { address: LATE, totalUsd: 10 },
  ]);
  const { case: c } = await cc.createCaseWithContacts({ title: 'refresh', from: c0.id }, 'x');
  const entries = () => model.listLog(c.id).length;
  const n0 = entries();
  // Nothing changed: nothing logged, the time they were read moves on.
  const same = await cc.refreshCaseContacts(c.id, 'tester');
  assert.deepEqual([same.targets, same.changed], [2, 0]);
  assert.equal(entries(), n0);
  // A responder names the pool's team by hand; then both targets' contacts change.
  model.patchTarget(c.id, 1, POOL, { team: 'Curve (hand-set)' }, 'tester');
  tags(LATE, [{ name: 'Yearn', tagType: 'protocol', slug: 'yearn', meta: { appID: 'yearn', tooltipUrl: 'https://yearn-sec.fi/' } }]);
  securityTxt('yearn-sec.fi', 'mailto:security@yearn-sec.fi');
  store.createEntry({ kind: 'address', chainId: 1, key: POOL, team: 'Curve Finance', website: null, contacts: [{ kind: 'telegram', value: '@curve_security' }], notes: null });
  const n1 = entries();
  const r = await cc.refreshCaseContacts(c.id, 'tester');
  assert.deepEqual([r.targets, r.changed], [2, 2]);
  const late = model.getTarget(c.id, 1, LATE)!;
  assert.equal(late.team, 'Yearn', 'the team follows the contacts when nobody set it by hand');
  assert.deepEqual(JSON.parse(late.contacts!).list.map((x: { value: string }) => x.value), ['security@yearn-sec.fi', 'https://yearn-sec.fi/']);
  assert.equal(model.getTarget(c.id, 1, POOL)!.team, 'Curve (hand-set)', 'a team set by hand is kept');
  const logged = model.listLog(c.id).slice(n1);
  assert.deepEqual(
    logged.map((e) => [e.kind, e.target, e.actor, e.private]),
    [
      ['target-updated', `1:${POOL}`, 'tester', ['contacts']],
      ['target-updated', `1:${LATE}`, 'tester', ['team', 'contacts']],
    ],
  );
  // The registry entry is the authority: its contact is the team's channel (the directory's domain is not needed then).
  assert.match(String(logged[0].body?.contacts), /^Curve Finance \(high\): telegram @curve_security/);
  assert.ok(model.verifyCase(c.id).ok);
  // Disclosed, the public log carries the entries with the contacts as salted hashes only.
  for (const s of ['notifying', 'mitigating', 'disclosed']) model.patchCase(c.id, { status: s, force: true }, 'tester');
  const pub = JSON.stringify(exp.publicFor(model.requireCase(c.id)));
  for (const secret of ['security@curve.finance', '@curve_security', 'security@yearn-sec.fi', 'Yearn', 'Curve (hand-set)']) assert.ok(!pub.includes(secret), secret);
  assert.ok(pub.includes('"contacts":{"$private":'), 'committed, not shown');
  // A closed case is read-only.
  model.patchCase(c.id, { status: 'closed' }, 'tester');
  await assert.rejects(cc.refreshCaseContacts(c.id, 'tester'), (e: { status?: number }) => e.status === 409);
});

test('over HTTP: POST /api/cases reads current contacts and says what is pending; POST …/contacts/refresh', async () => {
  const webDir = path.join(env.dir, 'web');
  fs.mkdirSync(path.join(webDir, 'features'), { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>shell</title>');
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir });
  after(async () => {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  });
  const port = (s.address() as AddressInfo).port;
  const call = (method: string, p: string, body?: unknown) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: payload ? { 'content-type': 'application/json' } : {} }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null }));
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  const c0 = commit([{ address: POOL2, totalUsd: 46_500_000 }]);
  const created = await call('POST', '/api/cases', { title: 'http', from: c0.id });
  assert.equal(created.status, 201);
  assert.equal(created.json.contactsPending, 1);
  assert.ok(Array.isArray(created.json.warnings));
  const id = created.json.case.id;
  const t = await call('GET', `/api/cases/${id}/targets`);
  assert.ok(t.json.targets[0].contacts.list.some((x: { value: string }) => x.value === 'security@curve.finance'));
  const r = await call('POST', `/api/cases/${id}/contacts/refresh`, {});
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.targets, r.json.changed], [1, 0]);
});
