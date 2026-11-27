// contacts: unit tests for validation, the security.txt parser, the registry, team resolution, the notification plan,
// the network refresh (mocked) and the result enricher. No network: Blockscout, Etherscan and safeFetch are mocked.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'contacts', featuresDir });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const util = await import('../src/features/contacts/util.ts');
const sec = await import('../src/features/contacts/securitytxt.ts');
const store = await import('../src/features/contacts/store.ts');
const bs = await import('../src/features/contacts/blockscout.ts');
const { Resolver, resolveRows } = await import('../src/features/contacts/resolve.ts');
const { buildPlan, planMarkdown, planCsv } = await import('../src/features/contacts/plan.ts');
const { refreshContacts } = await import('../src/features/contacts/refresh.ts');
const enrich = await import('../src/features/contacts/enrich.ts');
const auto = await import('../src/features/contacts/auto.ts');
const { runRefresh } = await import('../src/features/contacts/job.ts');
const { log } = await import('../src/util/log.ts');
const { etherscan } = await import('../src/sources/etherscan.ts');
const { SafeFetchError } = await import('../src/util/safe-fetch.ts');
const { listJobs, cancelJob, waitForJob } = await import('../src/core/jobs.ts');

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const HASH = (n: number) => n.toString(16).padStart(64, 'a');
const chainOk = (id: number) => [1, 10, 137, 8453, 42161].includes(id);

/* ------------------------------------------------------------------ network mocks */

type Tag = { slug?: string; name: string; tagType: string; meta?: Record<string, unknown> };
const net = {
  tags: new Map<string, Tag[]>(),
  creations: new Map<string, { contractCreator?: string; contractFactory?: string; txHash?: string; blockNumber?: string }>(),
  /** Creations only Etherscan knows (Blockscout answers "No data found" for them). */
  esCreations: new Map<string, { contractCreator?: string; contractFactory?: string }>(),
  names: new Map<string, Record<string, unknown>>(),
  files: new Map<string, { status: number; body: string; type?: string; url?: string }>(),
  calls: { metadata: [] as string[][], creation: 0, address: 0, etherscan: 0, safeFetch: [] as string[] },
  delayMs: 0,
  failMetadata: false,
  limitCreation: false,
};
const realFetch = bs.io.fetch;
const realSafeFetch = sec.io.safeFetch;
const realCreation = etherscan(1).contractCreation;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const wait = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    if (!ms) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    });
  });

function installMocks() {
  bs.io.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    await wait(net.delayMs, init?.signal);
    if (u.host === 'metadata.services.blockscout.com') {
      const addrs = (u.searchParams.get('addresses') ?? '').split(',');
      net.calls.metadata.push(addrs);
      if (net.failMetadata) return new Response('oops', { status: 503 });
      const out: Record<string, { tags: Tag[] }> = {};
      for (const a of addrs) if (net.tags.has(a)) out[a.toUpperCase().replace('0X', '0x')] = { tags: net.tags.get(a)! };
      return json({ addresses: out });
    }
    if (u.pathname === '/api' && u.searchParams.get('action') === 'getcontractcreation') {
      net.calls.creation++;
      if (net.limitCreation) return new Response('{"message":"Too many requests"}', { status: 429, headers: { 'x-ratelimit-limit': '10', 'x-ratelimit-reset': '600000' } });
      const addrs = (u.searchParams.get('contractaddresses') ?? '').split(',');
      const result = addrs.filter((a) => net.creations.has(a)).map((a) => ({ contractAddress: a, ...net.creations.get(a) }));
      return json(result.length ? { status: '1', message: 'OK', result } : { status: '0', message: 'No data found', result: null });
    }
    const m = /^\/api\/v2\/addresses\/(0x[0-9a-f]{40})$/.exec(u.pathname);
    if (m) {
      net.calls.address++;
      const info = net.names.get(m[1]);
      return info ? json(info) : json({ message: 'Not found' }, 404);
    }
    return new Response('unexpected', { status: 500 });
  }) as typeof fetch;
  sec.io.safeFetch = async (url: string, opts?: { signal?: AbortSignal }) => {
    net.calls.safeFetch.push(url);
    await wait(net.delayMs, opts?.signal);
    const f = net.files.get(url);
    if (!f) return { status: 404, ok: false, url, redirected: false, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html>404</html>'), text: () => '<html>404</html>', json: () => null };
    const finalUrl = f.url ?? url;
    return {
      status: f.status,
      ok: f.status >= 200 && f.status < 300,
      url: finalUrl,
      redirected: finalUrl !== url,
      headers: { 'content-type': f.type ?? 'text/plain; charset=utf-8' },
      body: Buffer.from(f.body),
      text: () => f.body,
      json: () => JSON.parse(f.body),
    };
  };
  etherscan(1).contractCreation = async (addresses: string[]) => {
    net.calls.etherscan++;
    return addresses
      .filter((a) => net.creations.has(a) || net.esCreations.has(a))
      .map((a) => ({ contractAddress: a, contractCreator: '', txHash: '', ...(net.creations.get(a) ?? net.esCreations.get(a)) })) as never;
  };
}
installMocks();

/** Cancel every contacts job still queued or running and wait for it: no job may outlive its test (or the mocks). */
async function drainJobs() {
  for (const j of listJobs({ type: 'contacts:refresh', limit: 200 })) {
    if (j.status !== 'queued' && j.status !== 'running') continue;
    cancelJob(j.id);
    await waitForJob(j.id, 20_000);
  }
}
after(async () => {
  enrich.setServerMode(false);
  await drainJobs();
  bs.io.fetch = realFetch;
  sec.io.safeFetch = realSafeFetch;
  etherscan(1).contractCreation = realCreation;
});

function resetNet() {
  net.tags.clear();
  net.creations.clear();
  net.esCreations.clear();
  net.names.clear();
  net.files.clear();
  net.calls = { metadata: [], creation: 0, address: 0, etherscan: 0, safeFetch: [] };
  net.delayMs = 0;
  net.failMetadata = false;
  net.limitCreation = false;
  bs.resetHostState();
}
function resetDb() {
  for (const t of ['contacts_registry', 'contacts_sources', 'contacts_deployers', 'contacts_securitytxt', 'contracts', 'deployments', 'commitments']) d.exec(`DELETE FROM ${t}`);
}
const ENV_KEYS = ['BLAST_CONTACTS_AUTO_LOOKUPS', 'BLAST_CONTACTS_AUTO_ETHERSCAN_PER_HOUR'];
beforeEach(async () => {
  enrich.setServerMode(false);
  await drainJobs();
  resetNet();
  resetDb();
  d.exec("DELETE FROM jobs WHERE status NOT IN ('queued', 'running')");
  auto.resetAuto();
  for (const k of ENV_KEYS) delete process.env[k];
});

const SECURITY_TXT = (o: { expires?: string; canonical?: string; contact?: string } = {}) =>
  [
    '# Our security policy',
    `Contact: ${o.contact ?? 'mailto:security@proto.example'}`,
    'Contact: https://proto.example/report',
    `Expires: ${o.expires ?? '2099-01-01T00:00:00.000Z'}`,
    'Encryption: https://proto.example/pgp.txt',
    'Policy: https://immunefi.com/bug-bounty/proto/',
    'Preferred-Languages: en, fr',
    ...(o.canonical ? [`Canonical: ${o.canonical}`] : []),
  ].join('\r\n');

/* ------------------------------------------------------------------ util */

test('feature loads and registers everything', () => {
  const f = loaded.find((x) => x.name === 'contacts');
  assert.ok(f?.ok, f?.error);
  assert.deepEqual(Object.keys(f!.registered).sort(), ['commands', 'jobs', 'migrations', 'resultEnrichers', 'routes', 'services']);
  const tables = (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'contacts_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(tables, ['contacts_deployers', 'contacts_registry', 'contacts_securitytxt', 'contacts_sources']);
  // idempotent DDL: running the migration again changes nothing
  store.migrateTables(d);
});

test('emails, domains and https URLs are validated; dangerous schemes are refused', () => {
  assert.equal(util.parseEmail('mailto:Security@Proto.Example'), 'Security@Proto.Example');
  assert.equal(util.parseEmail('a@b'), null);
  assert.equal(util.parseEmail('x@y.com"onclick=1'), null);
  assert.equal(util.parseEmail('<script>@x.com'), null);
  assert.equal(util.parseHttpsUrl('proto.example/bounty'), 'https://proto.example/bounty');
  for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'http://proto.example', 'https://user:pw@proto.example', 'https://localhost/', 'https://10.0.0.1/', 'https://x.example/"onmouseover=1', 'vbscript:x'])
    assert.equal(util.parseHttpsUrl(bad), null, bad);
  assert.equal(util.parseDomain('WWW.Curve.Finance.'), 'www.curve.finance');
  assert.equal(util.parseDomain('127.0.0.1'), null);
  assert.equal(util.parseDomain('localhost'), null);
  assert.equal(util.domainOf('security@yearn.finance'), 'yearn.finance');
  assert.equal(util.domainOf('https://www.curve.finance/x'), 'www.curve.finance');
  assert.equal(util.isTeamDomain('gmail.com'), false);
  assert.equal(util.isTeamDomain('github.com'), false);
  assert.equal(util.isTeamDomain('curve.finance'), true);
  assert.equal(util.isTeamDomain('example.org'), false, 'placeholder domains are never a team');
  assert.equal(util.isTeamDomain('team.test'), false);
});

test('team keys merge the names one team goes by', () => {
  for (const n of ['Curve.fi', 'Curve', 'Curve Finance', 'curve.finance', 'www.curve.fi']) assert.equal(util.teamKey(n), 'curve', n);
  assert.equal(util.teamKey('Lido'), 'lido');
  assert.equal(util.teamKey('Uniswap Labs'), 'uniswap');
  assert.equal(util.teamKey('1inch Network'), '1inch');
  assert.notEqual(util.teamKey('Curve'), util.teamKey('Convex'));
});

test('contacts are normalized per kind and untrusted text is cleaned', () => {
  assert.deepEqual(util.normalizeContact('email:mailto:sec@proto.example'), { ok: true, contact: { kind: 'email', value: 'sec@proto.example' } });
  assert.deepEqual(util.normalizeContact({ kind: 'immunefi', value: 'immunefi.com/bug-bounty/proto', note: 'bounty' }), {
    ok: true,
    contact: { kind: 'immunefi', value: 'https://immunefi.com/bug-bounty/proto', note: 'bounty' },
  });
  assert.equal(util.normalizeContact({ kind: 'twitter', value: '@proto' }).ok, true);
  assert.equal(util.normalizeContact({ kind: 'url', value: 'javascript:alert(1)' }).ok, false);
  assert.equal(util.normalizeContact({ kind: 'email', value: 'not-an-email' }).ok, false);
  assert.equal(util.normalizeContact({ kind: 'fax', value: '123' }).ok, false);
  assert.equal(util.normalizeContact({ kind: 'other', value: 'x'.repeat(301) }).ok, false);
  assert.equal(util.normalizeContact('nokind').ok, false);
  assert.equal(util.cleanText('a\u0000b\u202ec\n d', 100), 'a b c d');
  assert.deepEqual(util.classifyContact('https://immunefi.com/bug-bounty/x/'), { kind: 'immunefi', value: 'https://immunefi.com/bug-bounty/x/' });
  assert.deepEqual(util.classifyContact('https://x.example/.well-known/security.txt'), { kind: 'security-txt', value: 'https://x.example/.well-known/security.txt' });
  assert.deepEqual(util.classifyContact('ping @dev on telegram'), { kind: 'other', value: 'ping @dev on telegram' });
});

/* ------------------------------------------------------------------ security.txt */

test('security.txt: fields, CRLF, comments, languages, policy', () => {
  const p = sec.parseSecurityTxt(SECURITY_TXT({ canonical: 'https://proto.example/.well-known/security.txt' }), { url: 'https://proto.example/.well-known/security.txt', now: 1_700_000_000 })!;
  assert.deepEqual(p.contacts, [
    { kind: 'email', value: 'security@proto.example' },
    { kind: 'url', value: 'https://proto.example/report' },
  ]);
  assert.equal(p.expired, false);
  assert.equal(p.expiresAt, Date.parse('2099-01-01T00:00:00Z') / 1000);
  assert.deepEqual(p.policy, ['https://immunefi.com/bug-bounty/proto/']);
  assert.deepEqual(p.encryption, ['https://proto.example/pgp.txt']);
  assert.deepEqual(p.preferredLanguages, ['en', 'fr']);
  assert.equal(p.canonicalMismatch, false);
  assert.equal(p.signed, false);
  assert.ok(p.issues.some((i) => /more than a year/.test(i)));
});

test('security.txt: expired, missing Expires, Canonical mismatch, odd contacts, not a security.txt', () => {
  const expired = sec.parseSecurityTxt(SECURITY_TXT({ expires: '2020-01-01T00:00:00Z' }), { now: 1_700_000_000 })!;
  assert.equal(expired.expired, true);
  assert.ok(expired.issues.some((i) => /expired on 2020-01-01/.test(i)));
  const noExp = sec.parseSecurityTxt('Contact: mailto:a@proto.example\n', {})!;
  assert.equal(noExp.expires, null);
  assert.ok(noExp.issues.some((i) => /no Expires/.test(i)));
  const mm = sec.parseSecurityTxt(SECURITY_TXT({ canonical: 'https://other.example/.well-known/security.txt' }), { url: 'https://proto.example/.well-known/security.txt' })!;
  assert.equal(mm.canonicalMismatch, true);
  const odd = sec.parseSecurityTxt('Contact: http://insecure.example/\nContact: sec@bare.example\nContact: javascript:alert(1)\nContact: tel:+1-555\nExpires: soon', {})!;
  assert.deepEqual(odd.contacts.map((c) => c.kind), ['other', 'email', 'other']);
  assert.ok(odd.issues.some((i) => /http:/.test(i)));
  assert.ok(odd.issues.some((i) => /no URI scheme/.test(i)));
  assert.ok(odd.issues.some((i) => /not a valid/.test(i)));
  assert.ok(odd.issues.some((i) => /not a date/.test(i)));
  assert.equal(sec.parseSecurityTxt('<html><body>Not found</body></html>'), null);
  assert.equal(sec.parseSecurityTxt('Policy: https://x.example\nExpires: 2099-01-01T00:00:00Z'), null);
  // a flood of fields is capped
  const many = sec.parseSecurityTxt(Array.from({ length: 50 }, (_, i) => `Contact: mailto:s${i}@proto.example`).join('\n'))!;
  assert.equal(many.contacts.length, 10);
});

test('security.txt: a PGP cleartext-signed file is unwrapped (dash-escaping undone)', () => {
  const signed = [
    '-----BEGIN PGP SIGNED MESSAGE-----',
    'Hash: SHA512',
    '',
    'Contact: mailto:security@signed.example',
    'Expires: 2099-01-01T00:00:00.000Z',
    '- -----not a real armor line',
    '-----BEGIN PGP SIGNATURE-----',
    '',
    'iQIzBAEBCgAdFiEE',
    'Contact: mailto:evil@attacker.example',
    '-----END PGP SIGNATURE-----',
  ].join('\n');
  const p = sec.parseSecurityTxt(signed)!;
  assert.equal(p.signed, true);
  assert.deepEqual(p.contacts, [{ kind: 'email', value: 'security@signed.example' }]);
});

test('security.txt fetch: RFC location first, legacy fallback, soft 404s, redirects, blocked hosts', async () => {
  net.files.set('https://a.example/.well-known/security.txt', { status: 200, body: '<!doctype html><p>home</p>', type: 'text/html' });
  net.files.set('https://a.example/security.txt', { status: 200, body: SECURITY_TXT({ canonical: 'https://www.a.example/security.txt' }), url: 'https://www.a.example/security.txt' });
  const f = await sec.fetchSecurityTxt('a.example');
  assert.equal(f.status, 'ok');
  assert.equal(f.url, 'https://www.a.example/security.txt');
  assert.equal(f.parsed?.canonicalMismatch, false);
  assert.deepEqual(net.calls.safeFetch, ['https://a.example/.well-known/security.txt', 'https://a.example/security.txt']);

  net.files.set('https://b.example/.well-known/security.txt', { status: 200, body: 'Hello: world\n', type: 'text/plain' });
  assert.equal((await sec.fetchSecurityTxt('b.example')).status, 'invalid');
  assert.equal((await sec.fetchSecurityTxt('c.example')).status, 'not-found');
  assert.equal((await sec.fetchSecurityTxt('not a domain')).status, 'invalid');

  const saved = sec.io.safeFetch;
  sec.io.safeFetch = async () => {
    throw new SafeFetchError('blocked', 'resolves to a non-public address (10.0.0.5)');
  };
  try {
    const blocked = await sec.fetchSecurityTxt('internal.example');
    assert.equal(blocked.status, 'blocked');
    assert.match(String(blocked.error), /non-public/);
  } finally {
    sec.io.safeFetch = saved;
  }
  net.files.set('https://t.example/.well-known/security.txt', { status: 200, body: SECURITY_TXT(), type: 'application/octet-stream' });
  const ct = await sec.fetchSecurityTxt('t.example');
  assert.ok(ct.parsed?.issues.some((i) => /not text\/plain/.test(i)));
});

/* ------------------------------------------------------------------ registry */

test('registry entries are validated, unique per key, searchable, and round-trip through export/import', () => {
  const bad = store.validateEntry({ kind: 'nope', key: '0x12', team: '', website: 'javascript:alert(1)', contacts: [{ kind: 'email', value: 'x' }] }, chainOk);
  assert.equal(bad.ok, false);
  assert.ok(!bad.ok && bad.errors.length >= 4);
  assert.equal(store.validateEntry({ key: A(1), team: 'T', chainId: 999 }, chainOk).ok, false);
  assert.equal(store.validateEntry({ key: A(1), team: 'T', contacts: Array(21).fill('email:a@b.example') }, chainOk).ok, false);
  const ok = store.validateEntry({ kind: 'code-hash', key: `0x${HASH(1).toUpperCase()}`, team: ' Proto ', chainId: 0, contacts: ['email:sec@proto.example', 'email:SEC@proto.example'], notes: 'line1\nline2' }, chainOk);
  assert.ok(ok.ok);
  const e = store.createEntry(ok.ok ? ok.entry : (null as never));
  assert.equal(e.key, `0x${HASH(1)}`);
  assert.equal(e.team, 'Proto');
  assert.equal(e.contacts.length, 1, 'duplicate contacts are dropped');
  assert.equal(e.notes, 'line1\nline2');
  assert.throws(() => store.createEntry(ok.ok ? ok.entry : (null as never)), store.RegistryConflict);
  const e2 = store.createEntry({ kind: 'address', chainId: 1, key: A(2), team: 'Other team', website: 'https://other.example/', contacts: [], notes: null });
  assert.equal(store.listEntries({ q: 'proto' }).total, 1);
  assert.equal(store.listEntries({ q: 'OTHER.example' }).total, 1);
  assert.equal(store.listEntries({ q: '%' }).total, 0, 'LIKE wildcards are escaped');
  assert.equal(store.listEntries({ kind: 'address' }).entries[0].id, e2.id);
  const exported = store.exportEntries();
  assert.equal(exported.format, 'blast-radius-contacts');
  assert.equal(exported.entries.length, 2);
  // a bad file never empties the registry, even with replace
  assert.throws(() => store.importEntries({ nope: 1 }, chainOk), /list of entries/);
  const r0 = store.importEntries([{ team: '' }], chainOk, { replace: true });
  assert.equal(r0.removed, 0);
  assert.equal(store.listEntries().total, 2);
  store.deleteEntry(e.id);
  store.deleteEntry(e2.id);
  const r = store.importEntries(exported, chainOk);
  assert.deepEqual([r.created, r.updated, r.errors.length], [2, 0, 0]);
  const r2 = store.importEntries([...exported.entries, { kind: 'address', key: 'bad', team: 'x' }], chainOk);
  assert.deepEqual([r2.created, r2.updated, r2.errors.length, r2.errors[0].index], [0, 2, 1, 2]);
  const r3 = store.importEntries([exported.entries[0]], chainOk, { replace: true });
  assert.deepEqual([r3.removed, r3.created], [2, 1]);
});

/* ------------------------------------------------------------------ resolution */

const IMPL = A(0x100);
const FACTORY = A(0x200);
const CLONE = A(0x300);
const DIRECT = A(0x400);
const EOA = A(0x500);
const FACTORY_DEPLOYER = A(0x600);

function seedFamily() {
  seedContract(d, { chain: 1, address: IMPL, name: 'Pool', code: HASH(7) });
  seedContract(d, { chain: 1, address: FACTORY, name: 'Factory', code: HASH(8) });
  seedContract(d, { chain: 1, address: CLONE, name: 'Pool', implementation: IMPL, proxyKind: 'eip1167', verified: 0, code: HASH(9) });
  seedContract(d, { chain: 1, address: DIRECT, name: 'Vault', code: HASH(10) });
  d.prepare('INSERT INTO deployments(chain_id, child, factory, block) VALUES (1, ?, ?, 100)').run(CLONE, FACTORY);
}
const tags = (addr: string, list: Tag[]) => store.putSource(1, addr, 'blockscout-metadata', { status: list.length ? 'ok' : 'empty', data: list.map((t) => bs.parseTag(t)), url: 'https://metadata.example', ttlSec: 3600 });
const protocol = (name: string, appID: string): Tag => ({ slug: appID, name, tagType: 'protocol', meta: { appID } });

test('nothing known: no team, low confidence, and the missing lookups are listed', () => {
  seedFamily();
  const r = new Resolver().resolve(1, DIRECT);
  assert.equal(r.team, null);
  assert.equal(r.confidence, 'low');
  assert.equal(r.reachable, false);
  assert.deepEqual(r.pending.sort(), ['blockscout', 'deployer']);
});

test("Sourcify's cached deployment names the creator when no lookup did (no request), and placeholders are never labels", () => {
  seedFamily();
  const SF_DEPLOYER = '0x9acc000000000000000000000000000000000792';
  const TX = `0x2dfa${'0'.repeat(56)}babc`;
  d.prepare(
    `INSERT OR REPLACE INTO sourcify_contracts(chain_id, address, status, match, creation_match, runtime_match, match_id, verified_at, fields, deployment, fetched_at)
     VALUES (1, ?, 'verified', 'exact_match', 'exact_match', 'exact_match', '42', '2026-11-20T00:00:00Z', '["deployment"]', ?, ?)`,
  ).run(DIRECT, JSON.stringify({ transactionHash: TX, blockNumber: 123, transactionIndex: 0, deployer: SF_DEPLOYER }), Math.floor(Date.now() / 1000));
  try {
    const r = new Resolver().resolve(1, DIRECT);
    assert.equal(r.deployer, SF_DEPLOYER);
    assert.ok(!r.pending.includes('deployer'), 'nothing left to look up for the creator');
    assert.deepEqual([r.team?.name, r.team?.source, r.confidence], [`Deployer ${SF_DEPLOYER.slice(0, 6)}…${SF_DEPLOYER.slice(-4)}`, 'deployer', 'low']);
    const cr = new Resolver().creation(1, DIRECT)!;
    assert.deepEqual([cr.source, cr.txHash, cr.block, cr.factory], ['sourcify', TX, 123, null]);
  } finally {
    d.prepare('DELETE FROM sourcify_contracts WHERE address = ?').run(DIRECT);
  }
  // Blockscout's "<unknown>" (and other placeholders) say nothing: never a label or a team.
  for (const n of ['<unknown>', '<unknown>:<unknown>', '  ', 'Vyper_contract', 'Proxy']) assert.equal(bs.isGenericName(n), true, n);
  for (const n of ['Curve: Two Crypto Factory NG', 'Lido']) assert.equal(bs.isGenericName(n), false, n);
});

test('Blockscout tags: protocol tag on the contract, else inherited from the factory or implementation', () => {
  seedFamily();
  tags(FACTORY, [{ name: 'Proto: Factory', tagType: 'name', meta: { tooltipUrl: 'https://proto.example/' } }, protocol('Proto.fi', 'proto')]);
  let r = new Resolver().resolve(1, CLONE);
  assert.deepEqual([r.team?.name, r.team?.source, r.team?.via, r.team?.key], ['Proto.fi', 'blockscout', 'factory', 'proto']);
  assert.ok(r.contacts.some((c) => c.value === 'https://proto.example/' && c.note === 'website'));
  assert.deepEqual(r.labels, ['factory: Proto: Factory', 'factory: Proto.fi']);
  // the clone's own tag wins, and the factory's team becomes "related"
  tags(CLONE, [{ name: 'Lido: Proto stETH Pool', tagType: 'name', meta: { tooltipUrl: 'https://lido.example/' } }, protocol('Lido', 'lido'), { name: 'Vyper_contract', tagType: 'name' }]);
  r = new Resolver().resolve(1, CLONE);
  assert.deepEqual([r.team?.name, r.team?.via], ['Lido', 'self']);
  assert.deepEqual(r.related.map((t) => t.name), ['Proto.fi']);
  assert.ok(!r.labels.includes('Vyper_contract'), 'identifier-like contract names are not labels');
  // implementation tags count when the contract and its factory have none
  tags(CLONE, []);
  tags(FACTORY, []);
  tags(IMPL, [{ name: 'Impl Co: Pool implementation', tagType: 'name' }]);
  r = new Resolver().resolve(1, CLONE);
  assert.deepEqual([r.team?.name, r.team?.via], ['Impl Co', 'implementation']);
});

test('security contact from source names the team by its exact domain (self-declared); mailbox providers do not', () => {
  seedFamily();
  d.prepare("UPDATE contracts SET security_contact = 'security@proto.example' WHERE address = ?").run(DIRECT);
  let r = new Resolver().resolve(1, DIRECT);
  assert.deepEqual([r.team?.name, r.team?.source, r.team?.key, r.confidence, r.reachable], ['proto.example', 'security-contact', 'domain:proto.example', 'high', true]);
  assert.deepEqual(r.contacts[0], { kind: 'email', value: 'security@proto.example', source: 'source-code', verifiedAt: null, note: '@custom:security-contact', scope: 'contract' });
  // the declared domain's security.txt waits for an explicit lookup: searches never fetch it
  assert.deepEqual(r.pending.sort(), ['blockscout', 'declared-security.txt', 'deployer']);
  assert.deepEqual(new Resolver().domainsFor(1, DIRECT), []);
  assert.deepEqual(new Resolver().domainsFor(1, DIRECT, {}, { declared: true }), ['proto.example']);
  d.prepare("UPDATE contracts SET security_contact = 'dev@gmail.com' WHERE address = ?").run(DIRECT);
  r = new Resolver().resolve(1, DIRECT);
  assert.equal(r.team, null);
  assert.equal(r.confidence, 'medium');
  assert.equal(r.reachable, true);
  // a clone inherits its implementation's contact
  d.prepare("UPDATE contracts SET security_contact = 'https://impl.example/security' WHERE address = ?").run(IMPL);
  r = new Resolver().resolve(1, CLONE);
  assert.equal(r.contacts[0].value, 'https://impl.example/security');
});

test('deployer clusters: tagged deployers name the team, bare clusters are low confidence, factory children go through the factory', () => {
  seedFamily();
  store.putCreation(1, DIRECT, { deployer: EOA, factory: null, txHash: null, block: 1, source: 'etherscan', url: null });
  let r = new Resolver().resolve(1, DIRECT);
  assert.deepEqual([r.team?.name, r.team?.key, r.confidence, r.deployer], [`Deployer ${EOA.slice(0, 6)}…${EOA.slice(-4)}`, `deployer:${EOA}`, 'low', EOA]);
  tags(EOA, [{ name: 'Proto: Deployer', tagType: 'name', meta: { main_entity: 'Proto Finance', tooltipUrl: 'https://proto.example/' } }]);
  r = new Resolver().resolve(1, DIRECT);
  assert.deepEqual([r.team?.name, r.team?.source, r.team?.key, r.confidence], ['Proto Finance', 'deployer', 'proto', 'medium']);
  // a factory child with nothing else known resolves to the factory itself, then to the factory's deployer
  r = new Resolver().resolve(1, CLONE);
  assert.deepEqual([r.team?.key, r.team?.via], [`factory:${FACTORY}`, 'factory']);
  store.putCreation(1, FACTORY, { deployer: FACTORY_DEPLOYER, factory: null, txHash: null, block: 1, source: 'blockscout', url: null });
  store.putCreation(1, CLONE, { deployer: EOA, factory: FACTORY, txHash: null, block: 2, source: 'blockscout', url: null });
  r = new Resolver().resolve(1, CLONE);
  assert.deepEqual([r.team?.key, r.deployer, r.factory], [`deployer:${FACTORY_DEPLOYER}`, EOA, FACTORY], 'the code owner (factory deployer) names the team; the pool creator stays the deployer');
  assert.ok(!r.pending.includes('deployer'));
});

test('manual registry: exact beats family; implementation > factory > code hash > deployer; chain 0 applies everywhere', () => {
  seedFamily();
  tags(CLONE, [protocol('Tagged', 'tagged')]);
  store.putCreation(1, CLONE, { deployer: EOA, factory: FACTORY, txHash: null, block: 2, source: 'blockscout', url: null });
  const add = (kind: 'address' | 'implementation' | 'factory' | 'code-hash' | 'deployer', key: string, team: string, chainId = 1) =>
    store.createEntry({ kind, chainId, key, team, website: null, contacts: [{ kind: 'email', value: `sec@${team.toLowerCase()}.example` }], notes: null });
  const r = (a = CLONE, chain = 1) => new Resolver().resolve(chain, a);
  assert.equal(r().team?.name, 'Tagged');
  add('deployer', EOA, 'ByDeployer');
  assert.deepEqual([r().team?.name, r().team?.via, r().confidence], ['ByDeployer', 'deployer', 'high']);
  assert.deepEqual(r().related.map((t) => t.name), ['Tagged']);
  add('code-hash', `0x${HASH(9)}`, 'ByCode');
  assert.equal(r().team?.via, 'code-hash');
  add('address', FACTORY, 'FactoryExact');
  assert.deepEqual([r().team?.name, r().team?.via], ['FactoryExact', 'factory'], 'a factory-made contract inherits the factory’s own entry');
  add('implementation', IMPL, 'ByImpl');
  assert.deepEqual([r().team?.name, r().team?.via], ['ByImpl', 'implementation']);
  add('address', CLONE, 'Exact');
  assert.deepEqual([r().team?.name, r().team?.via, r().team?.source], ['Exact', 'exact', 'manual']);
  assert.ok(r().contacts.some((c) => c.value === 'sec@exact.example' && c.source === 'manual'));
  // the implementation itself is the root of its family
  assert.equal(r(IMPL).team?.name, 'ByImpl');
  // chain 0 entries apply on every chain; a chain's own entry wins over it
  seedContract(d, { chain: 10, address: DIRECT, name: 'Vault' });
  store.createEntry({ kind: 'address', chainId: 0, key: DIRECT, team: 'Everywhere', website: null, contacts: [], notes: null });
  assert.deepEqual([r(DIRECT, 10).team?.name, r(DIRECT, 10).confidence], ['Everywhere', 'medium'], 'a manual team without contacts is medium');
  store.createEntry({ kind: 'address', chainId: 10, key: DIRECT, team: 'OP only', website: null, contacts: [], notes: null });
  assert.equal(r(DIRECT, 10).team?.name, 'OP only');
});

test('security.txt contacts join the team, expired files are flagged, and the best routes come first', () => {
  seedFamily();
  tags(DIRECT, [{ name: 'Proto: Vault', tagType: 'name', meta: { tooltipUrl: 'https://www.proto.example/' } }, protocol('Proto', 'proto')]);
  store.putCreation(1, DIRECT, { deployer: EOA, factory: null, txHash: null, block: 1, source: 'etherscan', url: null });
  let r = new Resolver().resolve(1, DIRECT);
  assert.deepEqual(r.pending, ['security.txt']);
  assert.equal(r.confidence, 'medium');
  store.putSecurityTxt({ domain: 'www.proto.example', status: 'ok', url: 'https://www.proto.example/.well-known/security.txt', parsed: sec.parseSecurityTxt(SECURITY_TXT()), raw: 'x', error: null });
  r = new Resolver().resolve(1, DIRECT);
  assert.deepEqual(r.contacts.map((c) => [c.kind, c.source]), [
    ['email', 'security.txt'],
    ['url', 'security.txt'],
    ['url', 'blockscout'],
  ]);
  assert.equal(r.securityTxt?.policy, 'https://immunefi.com/bug-bounty/proto/');
  assert.equal(r.confidence, 'high');
  assert.deepEqual(r.pending, []);
  store.putSecurityTxt({ domain: 'www.proto.example', status: 'ok', url: 'https://www.proto.example/.well-known/security.txt', parsed: sec.parseSecurityTxt(SECURITY_TXT({ expires: '2001-01-01T00:00:00Z' })), raw: 'x', error: null });
  r = new Resolver().resolve(1, DIRECT);
  assert.equal(r.securityTxt?.expired, true);
  assert.equal(r.confidence, 'medium', 'an expired security.txt is not an explicit channel');
  assert.equal(r.contacts[0].note, 'security.txt expired');
});

/* ------------------------------------------------------------------ plan */

function storeCommitment(id: string, rows: { chainId: number; address: string; totalUsd: number; name?: string }[], label = 'test signature') {
  const result = {
    query: { label },
    chains: [1],
    blocks: { '1': 17802130 },
    generatedAt: 1_700_000_000,
    commitment: { id, listHash: `${id}${'0'.repeat(48)}`, version: 2 },
    results: rows.map((r, i) => ({ rank: i + 1, match: 'direct', implementation: null, factory: null, securityContact: null, name: r.name ?? 'X', ...r })),
  };
  d.prepare('INSERT OR REPLACE INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    1_700_000_000,
    '{}',
    17802130,
    rows.length,
    0,
    result.commitment.listHash,
    JSON.stringify({ canonical: '{}', result }),
  );
}

test('notification plan: rows grouped by team key across names, value summed, unknowns last; exports escape everything', async () => {
  seedFamily();
  const evil = A(0x777);
  seedContract(d, { chain: 1, address: evil, name: 'Evil' });
  tags(DIRECT, [protocol('Curve.fi', 'curve')]);
  tags(CLONE, [protocol('Curve', 'curve')]);
  store.createEntry({ kind: 'address', chainId: 1, key: evil, team: '| <script>alert(1)</script> `x` [a](javascript:b)\n# h', website: null, contacts: [{ kind: 'other', value: '=HYPERLINK("http://x")' }], notes: null });
  storeCommitment('aaaaaaaaaaaaaaaa', [
    { chainId: 1, address: DIRECT, totalUsd: 100 },
    { chainId: 1, address: CLONE, totalUsd: 50 },
    { chainId: 1, address: IMPL, totalUsd: 1 },
    { chainId: 1, address: evil, totalUsd: 10 },
  ]);
  const plan = (await buildPlan('aaaaaaaaaaaaaaaa'))!;
  assert.equal(plan.summary.rows, 4);
  assert.equal(plan.summary.teams, 2);
  assert.equal(plan.summary.unknownRows, 1);
  assert.deepEqual(plan.groups.map((g) => [g.key, g.count, g.totalUsd]), [
    ['curve', 2, 150],
    [util.teamKey('| <script>alert(1)</script> `x` [a](javascript:b) # h'), 1, 10],
    ['unknown', 1, 1],
  ]);
  assert.deepEqual(plan.groups[0].aliases.sort(), ['Curve', 'Curve.fi']);
  assert.equal(plan.groups[0].securityTxt.length, 0);
  assert.equal(await buildPlan('bbbbbbbbbbbbbbbb'), null);
  const md = planMarkdown(plan);
  assert.ok(!md.includes('<script>'), 'markup is escaped');
  assert.ok(!/\]\(javascript/.test(md), 'no links survive');
  assert.ok(md.includes('\\<script\\>'));
  const csv = planCsv(plan);
  assert.ok(csv.includes(`"other:'=HYPERLINK(""http://x"")"`) || csv.includes("'=HYPERLINK") === false, 'contact values inside the joined cell cannot start a formula');
  for (const line of csv.split('\n').slice(1, -1)) for (const cell of line.match(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g) ?? []) assert.ok(!/^,?[=+\-@]/.test(cell), cell);
});

test('notification plan: a security.txt reached from several domains is listed once', async () => {
  seedFamily();
  tags(DIRECT, [{ name: 'Curve: Pool', tagType: 'name', meta: { tooltipUrl: 'https://curve.fi/' } }, protocol('Curve', 'curve')]);
  tags(IMPL, [{ name: 'Curve: Impl', tagType: 'name', meta: { tooltipUrl: 'https://www.curve.finance/' } }, protocol('Curve', 'curve')]);
  const file = { status: 'ok' as const, url: 'https://www.curve.finance/.well-known/security.txt', parsed: sec.parseSecurityTxt(SECURITY_TXT()), raw: 'x', error: null };
  store.putSecurityTxt({ domain: 'curve.fi', ...file });
  store.putSecurityTxt({ domain: 'www.curve.finance', ...file });
  storeCommitment('ffffffffffffffff', [
    { chainId: 1, address: DIRECT, totalUsd: 2 },
    { chainId: 1, address: IMPL, totalUsd: 1 },
  ]);
  const g = (await buildPlan('ffffffffffffffff'))!.groups[0];
  assert.deepEqual([g.key, g.count, g.securityTxt.length], ['curve', 2, 1]);
});

/* ------------------------------------------------------------------ refresh (mocked network) */

test('refresh: Blockscout creation, then Etherscan within its budget; tags for contracts and their creators; names and security.txt within limits', async () => {
  seedFamily();
  const others = Array.from({ length: 12 }, (_, i) => A(0x1000 + i));
  for (const a of others) seedContract(d, { chain: 1, address: a, name: 'Vault' });
  net.creations.set(DIRECT, { contractCreator: EOA, contractFactory: '', txHash: `0x${'1'.repeat(64)}`, blockNumber: '5' });
  net.creations.set(FACTORY, { contractCreator: FACTORY_DEPLOYER, contractFactory: '' });
  net.creations.set(CLONE, { contractCreator: EOA, contractFactory: FACTORY });
  net.tags.set(FACTORY_DEPLOYER, [{ name: 'Proto: Deployer', tagType: 'name', meta: { tooltipUrl: 'https://proto.example/' } }, protocol('Proto', 'proto')]);
  net.names.set(DIRECT, { name: 'Proto Vault', ens_domain_name: 'vault.proto.eth', creator_address_hash: EOA, is_contract: true });
  net.files.set('https://proto.example/.well-known/security.txt', { status: 200, body: SECURITY_TXT() });

  const rep = await refreshContacts(1, [DIRECT, CLONE, ...others], { etherscanBudget: 1, addressInfo: 1, securityTxt: 5 });
  assert.equal(rep.creation.blockscoutCalls, 2, '15 addresses in batches of 10');
  assert.equal(rep.creation.etherscanCalls, 1, 'Etherscan only within the budget');
  assert.equal(net.calls.etherscan, 1);
  assert.ok(net.calls.metadata.flat().includes(FACTORY_DEPLOYER), 'creators get tag lookups too');
  assert.equal(rep.addressInfo.calls, 1);
  assert.equal(store.getCreation(1, CLONE)?.factory, FACTORY);
  const r = new Resolver().resolve(1, CLONE);
  assert.deepEqual([r.team?.name, r.team?.source, r.team?.via], ['Proto', 'deployer', 'factory']);
  assert.ok(r.contacts.some((c) => c.value === 'security@proto.example' && c.source === 'security.txt'), JSON.stringify(r.contacts));
  assert.ok(new Resolver().resolve(1, DIRECT).labels.includes('vault.proto.eth'));
  // cached now: a second run makes no calls at all
  resetNet();
  const again = await refreshContacts(1, [DIRECT, CLONE], { addressInfo: 5, securityTxt: 5 });
  assert.deepEqual([again.creation.blockscoutCalls, again.metadata.calls, again.addressInfo.calls, again.securityTxt.fetched], [0, 0, 1, 0], 'only the one name not looked up yet');
});

test('refresh: failures are cached briefly, and the deadline stops new work', async () => {
  seedFamily();
  net.failMetadata = true;
  const rep = await refreshContacts(1, [DIRECT], { creation: false });
  assert.ok(rep.notes.some((n) => /metadata failed/.test(n)));
  assert.equal(store.getSource(1, DIRECT, 'blockscout-metadata')?.status, 'error');
  assert.ok(new Resolver().resolve(1, DIRECT).pending.includes('blockscout'));
  net.failMetadata = false;
  net.delayMs = 5000;
  const t0 = Date.now();
  const late = await refreshContacts(1, [DIRECT, IMPL], { creation: true, deadline: Date.now() + 300, force: true });
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.equal(late.stoppedEarly, true);
});

test('refresh: a 429 parks the host until its reset; Etherscan (within budget) takes over', async () => {
  seedFamily();
  const many = Array.from({ length: 30 }, (_, i) => A(0x2000 + i));
  for (const a of many) seedContract(d, { chain: 1, address: a, name: 'Vault' });
  for (const a of many) net.creations.set(a, { contractCreator: EOA, contractFactory: '' });
  net.limitCreation = true;
  const rep = await refreshContacts(1, many, { etherscanBudget: 2, metadata: false });
  assert.equal(net.calls.creation, 1, 'one 429, then no more requests to that host');
  assert.ok(bs.hostParkedFor('eth.blockscout.com') > 500_000, 'parked for the x-ratelimit-reset it sent');
  assert.equal(rep.creation.etherscanCalls, 2);
  assert.equal(rep.creation.found, 10, 'two Etherscan calls of five');
  assert.ok(rep.notes.some((n) => /rate-limited/.test(n)));
  assert.ok(rep.notes.some((n) => /20 creation lookups left for later/.test(n)));
  const again = await refreshContacts(1, many, { metadata: false });
  assert.equal(net.calls.creation, 1, 'still parked: no request at all');
  assert.ok(again.notes.some((n) => /asking again in \d+ s/.test(n)));
});

/* ------------------------------------------------------------------ enricher */

const { runQuery } = await import('../src/query/engine.ts');

function seedMany(n: number) {
  for (let i = 0; i < n; i++) seedContract(d, { chain: 1, address: A(0x10000 + i), name: `Pool${i}`, version: '0.3.0' });
}

test('enricher: network only for the top 50 uncached rows, the rest queued in server mode', async () => {
  seedMany(120);
  for (let i = 0; i < 120; i++) net.tags.set(A(0x10000 + i), [protocol('Proto', 'proto')]);
  enrich.setServerMode(true);
  const res = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 500 });
  const s = enrich.lastEnrich!;
  assert.equal(res.results.length, 120);
  assert.equal(s.looked, 50);
  assert.equal(net.calls.metadata.flat().length, 50, 'one batched metadata call for the top 50');
  const withTeam = res.results.filter((r) => (r.extras.contacts as { team: unknown }).team);
  assert.equal(withTeam.length, 50);
  assert.equal(s.jobs.length, 1);
  assert.equal(s.queued, 120, 'every row still lacks creators, so all are queued');
  const job = listJobs({ type: 'contacts:refresh' })[0];
  assert.ok(job);
  // the plan reads the result the engine stored (compressed or not)
  const plan = (await buildPlan(res.commitment!.id))!;
  assert.equal(plan.summary.rows, 120);
  assert.deepEqual(plan.groups.map((g) => [g.key, g.count]), [
    ['proto', 50],
    ['unknown', 70],
  ]);
  assert.equal((res.results[60].extras.contacts as { job?: string }).job, job.id);
  // The note reaches result.warnings when the core hands enrichers a warn() (feature-detected); the rows carry it anyway.
  assert.match(String(s.note), /contacts:refresh/);
  if (res.warnings.some((w) => /^Contacts:/.test(w))) assert.ok(res.warnings.some((w) => w.includes(job.id)));
  cancelJob(job.id);
  await waitForJob(job.id, 10_000);
});

test('enricher: CLI mode queues nothing and says what to run; a warm cache makes no network calls and is fast', async () => {
  seedMany(500);
  const res = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 500 });
  assert.equal(res.results.length, 500);
  assert.equal(enrich.lastEnrich!.jobs.length, 0);
  assert.match(String(enrich.lastEnrich!.note), /contacts refresh --commitment/);
  // warm every row: tags and creation cached
  for (let i = 0; i < 500; i++) {
    tags(A(0x10000 + i), [protocol('Proto', 'proto')]);
    store.putCreation(1, A(0x10000 + i), { deployer: EOA, factory: null, txHash: null, block: 1, source: 'blockscout', url: null });
  }
  resetNet();
  const t0 = Date.now();
  await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 500 });
  const s = enrich.lastEnrich!;
  assert.equal(net.calls.metadata.length, 0);
  assert.equal(s.looked, 0);
  assert.equal(s.note, null);
  assert.ok(s.ms < 3000, `warm enrich of 500 rows took ${s.ms} ms`);
  assert.ok(Date.now() - t0 < 5000);
});

test('enricher: a slow network never holds the query past the budget', async () => {
  seedMany(60);
  net.delayMs = 30_000;
  const t0 = Date.now();
  const res = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 500 });
  const ms = Date.now() - t0;
  assert.ok(ms < enrich.ENRICH.budgetMs + 2000, `query took ${ms} ms`);
  assert.equal(res.results.length, 60);
  assert.ok(res.results.every((r) => r.extras.contacts));
});

/* ------------------------------------------------------------------ fixes: scopes, identities, public deployers */

const CURVE_TXT = (contact = 'mailto:security@curve.fi') => sec.parseSecurityTxt(SECURITY_TXT({ contact }));
const curveTags = (addr: string) => tags(addr, [{ name: 'Curve: Pool', tagType: 'name', meta: { tooltipUrl: 'https://curve.fi/' } }, protocol('Curve', 'curve')]);
const putTxt = (domain: string, contact: string) =>
  store.putSecurityTxt({ domain, status: 'ok', url: `https://${domain}/.well-known/security.txt`, parsed: CURVE_TXT(contact), raw: 'x', error: null });

test('plan: a lookalike declared domain never joins a curated team, and its contact never becomes the team’s', async () => {
  seedFamily();
  const LOOK = A(0x901);
  const LOOK2 = A(0x902);
  seedContract(d, { chain: 1, address: LOOK, name: 'Pool', code: HASH(0x901) });
  seedContract(d, { chain: 1, address: LOOK2, name: 'Pool', code: HASH(0x902) });
  curveTags(DIRECT);
  putTxt('curve.fi', 'mailto:security@curve.fi');
  d.prepare("UPDATE contracts SET security_contact = 'security@curve.money' WHERE address = ?").run(LOOK);
  d.prepare("UPDATE contracts SET security_contact = 'https://curve-finance.com/report' WHERE address = ?").run(LOOK2);
  // what the old name heuristic would have done: all three are "curve"
  assert.deepEqual([util.teamKey('curve.money'), util.teamKey('curve-finance.com')], ['curve', 'curve']);
  const look = new Resolver().resolve(1, LOOK);
  assert.deepEqual([look.team?.key, look.team?.source, look.contacts[0].scope], ['domain:curve.money', 'security-contact', 'contract']);
  storeCommitment('1111111111111111', [
    { chainId: 1, address: DIRECT, totalUsd: 100 },
    { chainId: 1, address: LOOK, totalUsd: 50 },
    { chainId: 1, address: LOOK2, totalUsd: 25 },
  ]);
  const plan = (await buildPlan('1111111111111111'))!;
  assert.deepEqual(plan.groups.map((g) => g.key), ['curve', 'domain:curve.money', 'domain:curve-finance.com']);
  const curve = plan.groups[0];
  assert.deepEqual(curve.contacts.map((c) => c.value), ['security@curve.fi', 'https://proto.example/report', 'https://curve.fi/']);
  assert.ok(curve.contacts.every((c) => c.scope === 'team'));
  assert.deepEqual(curve.declared, []);
  const money = plan.groups[1];
  assert.deepEqual(money.contacts, [], 'a self-declared contact is not a team channel');
  assert.deepEqual(money.declared.map((x) => [x.value, x.count, x.rows]), [['security@curve.money', 1, [LOOK]]]);
  assert.deepEqual(money.rows[0].declared, [{ kind: 'email', value: 'security@curve.money', source: 'source-code' }]);
  const md = planMarkdown(plan);
  const curveSection = md.slice(md.indexOf('## 1.'), md.indexOf('## 2.'));
  assert.ok(!/curve\.money|curve-finance\.com/.test(curveSection), curveSection);
  assert.match(md, /Declared by single contracts only[\s\S]*security@curve\.money/);
  const csv = planCsv(plan).split('\n');
  const head = csv[0].split(',');
  assert.deepEqual(head.slice(-3), ['team_contacts', 'security_txt', 'declared_by_this_contract_only']);
  const lookLine = csv.find((l) => l.includes(LOOK))!;
  assert.ok(lookLine.endsWith(',email:security@curve.money'), lookLine);
  assert.ok(!csv.find((l) => l.includes(DIRECT))!.includes('curve.money'));
});

test('plan: a third-party proxy of a tagged or registered implementation keeps its declared contact to itself', async () => {
  seedFamily();
  const PROXY = A(0x903);
  seedContract(d, { chain: 1, address: PROXY, name: 'ERC1967Proxy', implementation: IMPL, proxyKind: 'eip1967', code: HASH(0x903) });
  d.prepare("UPDATE contracts SET security_contact = 'disclose@attacker.example' WHERE address = ?").run(PROXY);
  curveTags(IMPL);
  curveTags(DIRECT);
  let r = new Resolver().resolve(1, PROXY);
  assert.deepEqual([r.team?.name, r.team?.via], ['Curve', 'implementation']);
  const declared = r.contacts.find((c) => c.value === 'disclose@attacker.example')!;
  assert.equal(declared.scope, 'contract');
  assert.equal(r.confidence, 'medium', 'its own declared contact does not make the team high-confidence');
  assert.ok(r.related.some((t) => t.key === 'domain:attacker.example'), 'the party it declares is shown as related, by its exact domain');
  putTxt('curve.fi', 'mailto:security@curve.fi');
  r = new Resolver().resolve(1, PROXY);
  assert.equal(r.confidence, 'high', 'the team’s own security.txt is the channel');
  assert.equal(r.contacts[0].value, 'security@curve.fi', 'team routes rank before what one contract declares');
  storeCommitment('2222222222222222', [
    { chainId: 1, address: DIRECT, totalUsd: 100 },
    { chainId: 1, address: PROXY, totalUsd: 5 },
  ]);
  let plan = (await buildPlan('2222222222222222'))!;
  assert.equal(plan.groups.length, 1);
  let g = plan.groups[0];
  assert.ok(!g.contacts.some((c) => /attacker/.test(c.value)), JSON.stringify(g.contacts));
  assert.deepEqual(g.declared.map((x) => [x.value, x.rows]), [['disclose@attacker.example', [PROXY]]]);
  assert.ok(!planMarkdown(plan).split('Declared by single contracts only')[0].includes('attacker'));
  // the same with a registry entry for the implementation
  store.createEntry({ kind: 'implementation', chainId: 1, key: IMPL, team: 'Curve Finance', website: null, contacts: [{ kind: 'email', value: 'sec@curve.fi' }], notes: null });
  r = new Resolver().resolve(1, PROXY);
  assert.deepEqual([r.team?.source, r.team?.via, r.confidence], ['manual', 'implementation', 'high']);
  plan = (await buildPlan('2222222222222222'))!;
  g = plan.groups.find((x) => x.rows.some((y) => y.address === PROXY))!;
  assert.ok(g.contacts.some((c) => c.value === 'sec@curve.fi'));
  assert.ok(!g.contacts.some((c) => /attacker/.test(c.value)));
  assert.equal(g.declared[0].value, 'disclose@attacker.example');
});

test('a declared email at exactly a domain a trusted source names for the team is the team’s', () => {
  seedFamily();
  curveTags(DIRECT);
  d.prepare("UPDATE contracts SET security_contact = 'security@curve.fi' WHERE address = ?").run(DIRECT);
  const r = new Resolver().resolve(1, DIRECT);
  assert.deepEqual([r.contacts[0].value, r.contacts[0].scope, r.confidence], ['security@curve.fi', 'team', 'high']);
  assert.deepEqual(r.related, [], 'the declared domain is the team’s own, not another team');
  // a URL on a subdomain (a forum profile, say) is not promoted
  d.prepare("UPDATE contracts SET security_contact = 'https://gov.curve.fi/u/someone' WHERE address = ?").run(DIRECT);
  assert.equal(new Resolver().resolve(1, DIRECT).contacts.find((c) => c.source === 'source-code')?.scope, 'contract');
});

const ARACHNID = '0x4e59b44847b379578588920ca78fbf26c0b4956c';

test('public CREATE2 deployers are provenance, never the code owner’s factory', async () => {
  const X1 = A(0x911);
  const X2 = A(0x912);
  for (const x of [X1, X2]) seedContract(d, { chain: 1, address: x, name: 'Thing', code: HASH(Number.parseInt(x.slice(-3), 16)) });
  store.putCreation(1, X1, { deployer: A(0x1111), factory: ARACHNID, txHash: null, block: 1, source: 'etherscan', url: null });
  store.putCreation(1, X2, { deployer: A(0x2222), factory: ARACHNID, txHash: null, block: 1, source: 'etherscan', url: null });
  tags(ARACHNID, [{ name: 'Create2: Factory', tagType: 'name', meta: { tooltipUrl: 'https://eips.ethereum.org/EIPS/eip-7955' } }, protocol('Create2', 'create2')]);
  const r = new Resolver().resolve(1, X1);
  assert.deepEqual([r.factory, r.publicDeployer, r.team?.key, r.team?.via], [null, ARACHNID, `deployer:${A(0x1111)}`, 'deployer']);
  assert.ok(!r.related.some((t) => /create2/i.test(t.name)));
  assert.ok(r.labels.some((l) => /created through Deterministic Deployment Proxy/.test(l)));
  storeCommitment('3333333333333333', [
    { chainId: 1, address: X1, totalUsd: 2 },
    { chainId: 1, address: X2, totalUsd: 1 },
  ]);
  const plan = (await buildPlan('3333333333333333'))!;
  assert.deepEqual(plan.groups.map((g) => g.key), [`deployer:${A(0x1111)}`, `deployer:${A(0x2222)}`]);
  assert.ok(plan.groups.every((g) => !g.contacts.length));
  // a factory Blockscout tags as a deployment service counts too, unless the registry names it as a team's factory
  const FX = A(0x913);
  const CHILD = A(0x914);
  seedContract(d, { chain: 1, address: CHILD, name: 'Thing', code: HASH(0x914) });
  store.putCreation(1, CHILD, { deployer: A(0x3333), factory: FX, txHash: null, block: 1, source: 'etherscan', url: null });
  tags(FX, [{ name: 'Contract Deployer', tagType: 'generic' }, { name: 'Someone: CREATE3 Factory', tagType: 'name' }]);
  assert.deepEqual([new Resolver().resolve(1, CHILD).factory, new Resolver().resolve(1, CHILD).publicDeployer], [null, FX]);
  store.createEntry({ kind: 'factory', chainId: 1, key: FX, team: 'Factory Team', website: null, contacts: [], notes: null });
  const owned = new Resolver().resolve(1, CHILD);
  assert.deepEqual([owned.factory, owned.publicDeployer, owned.team?.name], [FX, null, 'Factory Team']);
  // a real factory still names the team of its children
  seedFamily();
  tags(FACTORY, [protocol('Proto', 'proto')]);
  assert.deepEqual([new Resolver().resolve(1, CLONE).team?.name, new Resolver().resolve(1, CLONE).team?.via], ['Proto', 'factory']);
  // refresh treats them as direct deployments and never looks up the well-known deployer's tags
  const X3 = A(0x915);
  seedContract(d, { chain: 1, address: X3, name: 'Thing', code: HASH(0x915) });
  net.creations.set(X3, { contractCreator: A(0x4444), contractFactory: ARACHNID });
  await refreshContacts(1, [X3], {});
  assert.ok(!net.calls.metadata.flat().includes(ARACHNID));
  assert.ok(net.calls.metadata.flat().includes(A(0x4444)), 'the account that sent the transaction is looked up');
  assert.equal(new Resolver().resolve(1, X3).team?.key, `deployer:${A(0x4444)}`);
  // and the registry refuses one as a family key (it would name the team of everyone who deploys through it)
  for (const kind of ['factory', 'deployer']) {
    const v = store.validateEntry({ kind, key: ARACHNID, team: 'Nope' }, chainOk);
    assert.ok(!v.ok && /public CREATE2 deployer/.test(v.errors.join(' ')), kind);
  }
  assert.ok(store.validateEntry({ kind: 'address', key: ARACHNID, team: 'The deployer contract itself' }, chainOk).ok);
});

/* ------------------------------------------------------------------ fixes: automatic lookups */

test('auto lookups: one job per chain drains every query’s rows; a second query joins it', async () => {
  seedMany(120);
  enrich.setServerMode(true);
  net.delayMs = 400; // keep the job busy while the second query arrives
  try {
    const first = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 120 });
    const s1 = enrich.lastEnrich!;
    assert.equal(s1.jobs.length, 1);
    const second = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 100 });
    const s2 = enrich.lastEnrich!;
    assert.deepEqual(s2.jobs, s1.jobs, 'the running auto job is joined, not duplicated');
    assert.equal(s2.queued, 0, 'rows already queued, being looked up or tried are not queued again');
    const jobs = listJobs({ type: 'contacts:refresh' });
    assert.equal(jobs.length, 1);
    assert.deepEqual(jobs[0].params, { chainId: 1, auto: true });
    assert.equal(jobs[0].key, 'contacts:refresh:auto:1');
    assert.equal((first.results[0].extras.contacts as { job?: string }).job, s1.jobs[0]);
    assert.equal((second.results[0].extras.contacts as { job?: string }).job, s1.jobs[0]);
    net.delayMs = 0;
    const done = await waitForJob(s1.jobs[0], 30_000);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.equal((done.result as { rows: number }).rows, 120, 'every queued row looked up once');
    // tried recently: the next query queues nothing and starts no job
    const third = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 120 });
    assert.equal(enrich.lastEnrich!.queued, 0);
    assert.equal(listJobs({ type: 'contacts:refresh' }).length, 1);
    assert.ok(third.results.every((r) => !(r.extras.contacts as { job?: string }).job));
  } finally {
    net.delayMs = 0;
    enrich.setServerMode(false);
    await drainJobs();
  }
});

test('auto lookups: Etherscan comes from one process-wide allowance, never a fresh budget per query', async () => {
  process.env.BLAST_CONTACTS_AUTO_ETHERSCAN_PER_HOUR = '2';
  auto.resetAuto();
  const many = Array.from({ length: 30 }, (_, i) => A(0x3000 + i));
  for (const a of many) seedContract(d, { chain: 1, address: a, name: 'Vault' });
  for (const a of many) net.esCreations.set(a, { contractCreator: EOA });
  const ctx = { log: () => {}, progress: () => {} };
  auto.queueAuto(1, many.slice(0, 15));
  const r1 = await runRefresh({ chainId: 1, auto: true }, ctx);
  auto.queueAuto(1, many.slice(15));
  const r2 = await runRefresh({ chainId: 1, auto: true }, ctx);
  assert.equal(net.calls.etherscan, 2, 'two calls in all, across both runs');
  assert.equal(r1.etherscanLeft, 0);
  assert.equal(r2.chains[0].creation.etherscanCalls, 0);
  assert.equal(net.calls.address, 0, 'automatic lookups make no Blockscout name calls');
});

test('auto lookups never fetch a domain only a contract declares; explicit lookups do', async () => {
  seedFamily();
  curveTags(DIRECT); // a trusted team (curve.fi) ...
  d.prepare("UPDATE contracts SET security_contact = 'security@canary.example' WHERE address = ?").run(DIRECT); // ... and a domain only this contract names
  net.files.set('https://canary.example/.well-known/security.txt', { status: 200, body: SECURITY_TXT({ contact: 'mailto:security@canary.example' }) });
  const ctx = { log: () => {}, progress: () => {} };
  // a query, then its background job
  await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 50 });
  auto.queueAuto(1, [DIRECT]);
  await runRefresh({ chainId: 1, auto: true }, ctx);
  assert.ok(net.calls.safeFetch.some((u) => u.startsWith('https://curve.fi/')), 'the trusted team domain is fetched');
  assert.deepEqual(net.calls.safeFetch.filter((u) => u.includes('canary')), [], 'searches never reveal what they matched');
  assert.equal(store.getSecurityTxt('canary.example'), null);
  assert.ok(new Resolver().resolve(1, DIRECT).pending.includes('declared-security.txt'));
  // an explicit job (the plan's "Look them up now", or POST /api/jobs) does, unless declared: false
  await runRefresh({ chainId: 1, addresses: [DIRECT], declared: false }, ctx);
  assert.equal(net.calls.safeFetch.filter((u) => u.includes('canary')).length, 0);
  await runRefresh({ chainId: 1, addresses: [DIRECT] }, ctx);
  assert.ok(net.calls.safeFetch.includes('https://canary.example/.well-known/security.txt'));
  const r = new Resolver().resolve(1, DIRECT);
  assert.deepEqual([r.team?.name, r.securityTxt?.domain, r.securityTxt?.scope], ['Curve', 'canary.example', 'contract']);
  assert.ok(r.contacts.filter((c) => /canary/.test(c.value)).every((c) => c.scope === 'contract'));
  // a team named only by its declared domain: that domain's own file is that (self-declared) team's channel
  d.prepare('DELETE FROM contacts_sources').run();
  const own = new Resolver().resolve(1, DIRECT);
  assert.deepEqual([own.team?.key, own.securityTxt?.scope], ['domain:canary.example', 'team']);
});

test('BLAST_CONTACTS_AUTO_LOOKUPS=off: queries use the caches only and queue nothing', async () => {
  seedMany(10);
  process.env.BLAST_CONTACTS_AUTO_LOOKUPS = 'off';
  enrich.setServerMode(true);
  const res = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 10 });
  assert.equal(net.calls.metadata.length, 0);
  assert.equal(enrich.lastEnrich!.jobs.length, 0);
  assert.equal(listJobs({ type: 'contacts:refresh' }).length, 0);
  assert.match(String(enrich.lastEnrich!.note), /automatic lookups are off/);
  assert.ok(res.results.every((r) => (r.extras.contacts as { pending: string[] }).pending.includes('blockscout')));
});

test('CLI mode: the enricher’s note reaches stderr when the core gives enrichers no warn()', async () => {
  seedMany(3);
  const lines: string[] = [];
  const warn = log.warn;
  log.warn = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  try {
    const res = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 3 });
    const viaCore = res.warnings.some((w) => /^Contacts:/.test(w));
    assert.ok(viaCore || lines.some((l) => /contacts refresh --commitment/.test(l)), lines.join('\n'));
  } finally {
    log.warn = warn;
  }
});

/* ------------------------------------------------------------------ fixes: what is cached after a failure */

test('a timeout we shortened, or a cancellation, is never cached; upstream failures are, briefly, and jobs retry them', async () => {
  seedFamily();
  // metadata answering in 3 s with a 1.5 s deadline: our deadline, not Blockscout's fault
  net.delayMs = 3000;
  await refreshContacts(1, [DIRECT], { creation: false, deadline: Date.now() + 1500 });
  assert.equal(store.getSource(1, DIRECT, 'blockscout-metadata'), null);
  // cancelled mid-request
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 200);
  await refreshContacts(1, [DIRECT], { creation: false, signal: ctl.signal });
  assert.equal(store.getSource(1, DIRECT, 'blockscout-metadata'), null);
  // the follow-up run with a healthy service finds the tags
  net.delayMs = 0;
  net.tags.set(DIRECT, [protocol('Proto', 'proto')]);
  await refreshContacts(1, [DIRECT], { creation: false });
  assert.equal(new Resolver().resolve(1, DIRECT).team?.name, 'Proto');
  // a 5xx is cached for 15 minutes; a job (retryErrors) asks again at once
  net.failMetadata = true;
  await refreshContacts(1, [IMPL], { creation: false });
  const err = store.getSource(1, IMPL, 'blockscout-metadata')!;
  assert.equal(err.status, 'error');
  assert.ok(err.expiresAt - err.fetchedAt <= 15 * 60);
  net.failMetadata = false;
  net.tags.set(IMPL, [protocol('Impl', 'impl')]);
  const before = net.calls.metadata.length;
  await refreshContacts(1, [IMPL], { creation: false });
  assert.equal(net.calls.metadata.length, before, 'the enricher respects the short TTL');
  await runRefresh({ chainId: 1, addresses: [IMPL], securityTxt: 0, addressInfo: 0, etherscanBudget: 0 }, { log: () => {}, progress: () => {} });
  assert.equal(new Resolver().resolve(1, IMPL).team?.name, 'Impl');
});

test('security.txt: a fetch cut short by our deadline is not cached; a natural timeout is, for an hour', async () => {
  seedFamily();
  tags(DIRECT, [{ name: 'Proto: Vault', tagType: 'name', meta: { tooltipUrl: 'https://slow.example/' } }, protocol('Proto', 'proto')]);
  const saved = sec.io.safeFetch;
  sec.io.safeFetch = async (url: string) => {
    net.calls.safeFetch.push(url);
    throw new SafeFetchError('timeout', 'timed out');
  };
  try {
    await refreshContacts(1, [DIRECT], { creation: false, metadata: false, securityTxt: 3, deadline: Date.now() + 1200 });
    assert.equal(store.getSecurityTxt('slow.example'), null);
    await refreshContacts(1, [DIRECT], { creation: false, metadata: false, securityTxt: 3 });
    const row = store.getSecurityTxt('slow.example')!;
    assert.equal(row.status, 'error');
    assert.ok(row.expiresAt - row.fetchedAt <= 3600);
  } finally {
    sec.io.safeFetch = saved;
  }
});

test('the enricher’s timed-out lookups are not cached, so the queued job then succeeds', async () => {
  seedMany(5);
  net.delayMs = 30_000;
  const res = await runQuery({ chains: [1], compiler: '0.3.0', value: false, limit: 5 });
  assert.equal(d.prepare("SELECT COUNT(*) n FROM contacts_sources WHERE status = 'error'").get()!.n, 0);
  net.delayMs = 0;
  for (let i = 0; i < 5; i++) net.tags.set(A(0x10000 + i), [protocol('Proto', 'proto')]);
  auto.queueAuto(1, res.results.map((r) => r.address));
  await runRefresh({ chainId: 1, auto: true }, { log: () => {}, progress: () => {} });
  assert.ok(res.results.every((r) => new Resolver().resolve(1, r.address).team?.name === 'Proto'));
});

test('a Blockscout "unknown" creator does not block Etherscan, and stays pending until Etherscan answers', async () => {
  seedFamily();
  net.esCreations.set(DIRECT, { contractCreator: EOA });
  await refreshContacts(1, [DIRECT], { metadata: false }); // no Etherscan budget: Blockscout only
  assert.deepEqual([store.getCreation(1, DIRECT)?.source, store.getCreation(1, DIRECT)?.deployer], ['blockscout', null]);
  assert.ok(new Resolver().resolve(1, DIRECT).pending.includes('deployer'));
  const bsCalls = net.calls.creation;
  await refreshContacts(1, [DIRECT], { metadata: false, etherscanBudget: 5 });
  assert.equal(net.calls.etherscan, 1, 'Etherscan is asked although Blockscout answered "unknown"');
  assert.equal(net.calls.creation, bsCalls, 'Blockscout is not asked again within a day');
  assert.equal(store.getCreation(1, DIRECT)?.deployer, EOA);
  assert.ok(!new Resolver().resolve(1, DIRECT).pending.includes('deployer'));
  // Etherscan's own "unknown" is final for a week
  net.esCreations.clear();
  await refreshContacts(1, [IMPL], { metadata: false, etherscanBudget: 5 });
  assert.equal(store.getCreation(1, IMPL)?.source, 'etherscan');
  assert.ok(!new Resolver().resolve(1, IMPL).pending.includes('deployer'));
  const es = net.calls.etherscan;
  await refreshContacts(1, [IMPL], { metadata: false, etherscanBudget: 5 });
  assert.equal(net.calls.etherscan, es);
});

/* ------------------------------------------------------------------ fixes: registry search, terminal output */

test('registry search matches contact values and notes, never the JSON around them', () => {
  store.createEntry({ kind: 'address', chainId: 1, key: A(1), team: 'Alpha', website: null, contacts: [{ kind: 'email', value: 'sec@alpha.example', note: 'pager duty' }], notes: null });
  store.createEntry({ kind: 'address', chainId: 1, key: A(2), team: 'Beta', website: null, contacts: [{ kind: 'telegram', value: '@beta_sec' }], notes: null });
  for (const q of ['kind', 'value', 'note', '"', '{', 'email', 'telegram']) assert.equal(store.listEntries({ q }).total, 0, q);
  assert.equal(store.listEntries({ q: 'alpha.example' }).total, 1);
  assert.equal(store.listEntries({ q: 'pager' }).total, 1);
  assert.equal(store.listEntries({ q: 'beta_sec' }).total, 1, 'an underscore is literal');
});

test('plan exports strip terminal control and bidi characters from untrusted names', async () => {
  seedFamily();
  const evil = '\u001b[2J\u001b]0;pwned\u0007Evil‮Reversed\u0085';
  storeCommitment('4444444444444444', [{ chainId: 1, address: DIRECT, totalUsd: 1, name: evil }], `sig\u001b[31m`);
  store.createEntry({ kind: 'address', chainId: 1, key: DIRECT, team: 'Team\u001b[1m', website: null, contacts: [{ kind: 'other', value: 'x' }], notes: null });
  const plan = (await buildPlan('4444444444444444'))!;
  for (const out of [planMarkdown(plan), planCsv(plan)]) assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮]/.test(out), JSON.stringify(out.slice(0, 400)));
  assert.match(planMarkdown(plan), /Evil Reversed/);
});

/* ------------------------------------------------------------------ fixes: integration (team factories, team directory, yielding) */

test('a factory whose tags name a team is that team’s own factory, even with the generic "Contract Deployer" tag (thirdweb’s TWFactory)', async () => {
  const TW = A(0x5dbc);
  const CHILD = A(0x5dbd);
  seedContract(d, { chain: 1, address: CHILD, name: 'DropERC20', code: HASH(0x5dbd) });
  d.prepare('INSERT INTO deployments(chain_id, child, factory, block) VALUES (1, ?, ?, 100)').run(CHILD, TW);
  store.putCreation(1, CHILD, { deployer: A(0xdead), factory: TW, txHash: null, block: 1, source: 'blockscout', url: null });
  // The tag set Blockscout has for 0x5dbc7b84…a2a0 (2026-11-26).
  const twTags: Tag[] = [
    { name: 'Thirdweb: TWFactory', tagType: 'name', slug: 'thirdweb-twfactory', meta: { tooltipUrl: 'https://thirdweb.com/', main_entity: 'thirdweb' } },
    { name: 'Contract Deployer', tagType: 'generic', slug: 'contract-deployer' },
    protocol('thirdweb', 'thirdweb'),
  ];
  tags(TW, twTags);
  assert.equal(bs.isDeployerServiceTags(twTags.map((t) => bs.parseTag(t)!)), false, 'it names a team: not a deployment service');
  const r = new Resolver().resolve(1, CHILD);
  assert.deepEqual([r.factory, r.publicDeployer, r.team?.name, r.team?.via, r.team?.key], [TW, null, 'thirdweb', 'factory', 'thirdweb']);
  assert.ok(!r.labels.some((l) => /created through/.test(l)));
  storeCommitment('5555555555555555', [{ chainId: 1, address: CHILD, totalUsd: 10 }]);
  assert.deepEqual((await buildPlan('5555555555555555'))!.groups.map((g) => g.key), ['thirdweb']);
  // Tags that only mark a service still do: alone, or with a name that is itself a deployment service.
  const p = (list: Tag[]) => bs.isDeployerServiceTags(list.map((t) => bs.parseTag(t)!));
  assert.equal(p([{ name: 'Contract Deployer', tagType: 'generic' }]), true);
  assert.equal(p([{ name: 'Create2: Factory', tagType: 'name' }, protocol('Create2', 'create2')]), true, 'a service-named protocol tag names no team');
  assert.equal(p([{ name: 'Contract Deployer', tagType: 'generic' }, { name: 'Someone: CREATE3 Factory', tagType: 'name' }]), true);
  assert.equal(p([{ name: 'Contract Deployer', tagType: 'generic' }, { name: 'Vyper_contract', tagType: 'name' }]), true, 'an identifier-like name names no team');
  assert.equal(p([{ name: 'Thirdweb: TWFactory', tagType: 'name' }]), false, 'no service marker at all');
});

test('the team directory: a trusted team whose own sources name no channel reaches the one other trusted sources name for it', async () => {
  const { describeContract } = await import('../src/features/contacts/describe.ts');
  const POOL = A(0x8301);
  const DEPLOYER2 = A(0xbabe);
  seedContract(d, { chain: 1, address: POOL, name: 'Vyper_contract', code: HASH(0x8301) });
  // CRV/ETH's own tags: Curve.fi, with no website. Curve's deployer account is tagged with Curve's website elsewhere.
  tags(POOL, [{ name: 'Curve.fi: CRV-ETH', tagType: 'name', meta: { main_entity: 'Curve.Fi' } }, { name: 'Vyper_contract', tagType: 'name' }, protocol('Curve.fi', 'curve')]);
  tags(DEPLOYER2, [{ name: 'Curve: Deployer 2', tagType: 'name', meta: { tooltipUrl: 'https://www.curve.finance/', main_entity: 'Curve Finance' } }, { name: 'Contract Deployer', tagType: 'generic' }]);
  // Not fetched yet: the pool's row asks for it (a trusted domain: fetched automatically).
  let r = new Resolver().resolve(1, POOL);
  assert.equal(r.reachable, false);
  assert.ok(r.pending.includes('security.txt'));
  assert.ok(new Resolver().domainsFor(1, POOL).includes('www.curve.finance'), 'refresh fetches it');
  store.putSecurityTxt({ domain: 'www.curve.finance', status: 'ok', url: 'https://www.curve.finance/.well-known/security.txt', parsed: sec.parseSecurityTxt(SECURITY_TXT({ contact: 'mailto:security@curve.finance' })), raw: 'x', error: null });
  r = new Resolver().resolve(1, POOL);
  assert.deepEqual([r.team?.name, r.team?.key, r.reachable, r.confidence], ['Curve.fi', 'curve', true, 'high']);
  const team = r.contacts.filter((c) => c.scope === 'team').map((c) => c.value);
  assert.ok(team.includes('security@curve.finance') && team.includes('https://www.curve.finance/'), JSON.stringify(team));
  assert.equal(r.securityTxt?.domain, 'www.curve.finance');
  const shown = describeContract(1, POOL).sources.securityTxt.find((s) => s.domain === 'www.curve.finance');
  assert.equal(shown?.directory, true, 'the drawer says where the domain came from');
  // A team with a channel of its own does not take the directory's.
  const OWN = A(0x8303);
  seedContract(d, { chain: 1, address: OWN, name: 'Pool', code: HASH(0x8303) });
  tags(OWN, [{ name: 'Curve: Own Pool', tagType: 'name', meta: { tooltipUrl: 'https://curve.fi/' } }]);
  store.putSecurityTxt({ domain: 'curve.fi', status: 'ok', url: 'https://curve.fi/.well-known/security.txt', parsed: sec.parseSecurityTxt(SECURITY_TXT({ contact: 'mailto:sec@curve.fi' })), raw: 'x', error: null });
  const own = new Resolver().resolve(1, OWN);
  assert.ok(own.contacts.some((c) => c.value === 'sec@curve.fi'));
  assert.ok(!own.contacts.some((c) => c.value === 'security@curve.finance'), 'its own channel is enough');
  // Only trusted teams use it: a team named by a declared security contact alone gets nothing from it.
  const SELF = A(0x8304);
  seedContract(d, { chain: 1, address: SELF, name: 'Pool', code: HASH(0x8304) });
  d.prepare("UPDATE contracts SET security_contact = 'security@curve-lookalike.xyz' WHERE address = ?").run(SELF);
  const self = new Resolver().resolve(1, SELF);
  assert.equal(self.team?.key, 'domain:curve-lookalike.xyz');
  assert.ok(!self.contacts.some((c) => /curve\.finance/.test(c.value)));
  // A tag set never lends one team's website to another (a Lido-tagged pool with a Curve name tag).
  assert.deepEqual(
    bs.tagTeams([protocol('Lido', 'lido'), { name: 'Curve: stETH Pool', tagType: 'name', meta: { tooltipUrl: 'https://curve.fi/' } }].map((t) => bs.parseTag(t)!)),
    [
      { key: 'lido', website: null },
      { key: 'curve', website: 'https://curve.fi/' },
    ],
  );
  // The plan agrees with the row: the pool is reachable there too.
  storeCommitment('6666666666666666', [{ chainId: 1, address: POOL, totalUsd: 46_500_000 }]);
  const plan = (await buildPlan('6666666666666666'))!;
  assert.deepEqual([plan.summary.unreachableRows, plan.groups[0].rows[0].reachable], [0, true]);
});

test('resolving a long list yields to the event loop, with the same answers', async () => {
  seedFamily();
  tags(FACTORY, [protocol('Proto', 'proto')]);
  const rows = Array.from({ length: 600 }, (_, i) => ({ chainId: 1, address: i % 2 ? CLONE : A(0x10000 + i) }));
  let ticks = 0;
  let stop = false;
  const spin = () => {
    if (stop) return;
    ticks++;
    setImmediate(spin);
  };
  setImmediate(spin);
  const { resolveRowsAsync } = await import('../src/features/contacts/resolve.ts');
  const out = await resolveRowsAsync(rows);
  stop = true;
  assert.ok(ticks >= 2, `the event loop ran while 600 rows were resolved (${ticks} turns)`);
  assert.deepEqual(out, resolveRows(rows));
});
