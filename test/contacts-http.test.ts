// contacts: HTTP routes (through startServer on an ephemeral port), the contacts:refresh job and the CLI commands.
// No network: Blockscout, Etherscan and safeFetch are mocked.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'contacts', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const { startServer } = await import('../src/server/server.ts');
const { commands } = await import('../src/core/registry.ts');
const { waitForJob } = await import('../src/core/jobs.ts');
const bs = await import('../src/features/contacts/blockscout.ts');
const sec = await import('../src/features/contacts/securitytxt.ts');
const store = await import('../src/features/contacts/store.ts');
const { etherscan } = await import('../src/sources/etherscan.ts');
const { io: cliIo } = await import('../src/features/contacts/cli.ts');

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const POOL = A(0xa1);
const FACTORY = A(0xf1);
const DEPLOYER = A(0xd1);

/* ------------------------------------------------------------------ mocks */

const calls = { metadata: 0, creation: 0, address: 0, etherscan: 0, safeFetch: 0 };
const realFetch = bs.io.fetch;
const realSafe = sec.io.safeFetch;
const realCreation = etherscan(1).contractCreation;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const mockFetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  if (u.host === 'metadata.services.blockscout.com') {
    calls.metadata++;
    const out: Record<string, unknown> = {};
    for (const a of (u.searchParams.get('addresses') ?? '').split(',')) {
      if (a === FACTORY) out[a] = { tags: [{ slug: 'proto', name: 'Proto', tagType: 'protocol', meta: '{"appID":"proto"}' }, { slug: 'f', name: 'Proto: Factory', tagType: 'name', meta: '{"tooltipUrl":"https://proto.example/"}' }] };
    }
    return json({ addresses: out });
  }
  if (u.searchParams.get('action') === 'getcontractcreation') {
    calls.creation++;
    const result = (u.searchParams.get('contractaddresses') ?? '')
      .split(',')
      .filter((a) => a === POOL || a === FACTORY)
      .map((a) => (a === POOL ? { contractAddress: POOL, contractCreator: DEPLOYER, contractFactory: FACTORY } : { contractAddress: FACTORY, contractCreator: DEPLOYER, contractFactory: '' }));
    return json({ status: '1', message: 'OK', result });
  }
  if (u.pathname.startsWith('/api/v2/addresses/')) {
    calls.address++;
    return json({ name: 'Proto Pool: X', ens_domain_name: null, creator_address_hash: FACTORY, is_contract: true });
  }
  return new Response('unexpected', { status: 500 });
}) as typeof fetch;
bs.io.fetch = mockFetch;
const TXT = 'Contact: mailto:security@proto.example\nExpires: 2099-01-01T00:00:00Z\nCanonical: https://proto.example/.well-known/security.txt\n';
const seenUrls: string[] = [];
sec.io.safeFetch = async (url: string) => {
  calls.safeFetch++;
  seenUrls.push(url);
  const hit = url === 'https://proto.example/.well-known/security.txt';
  const body = hit ? TXT : '<html>nope</html>';
  return { status: hit ? 200 : 404, ok: hit, url, redirected: false, headers: { 'content-type': hit ? 'text/plain' : 'text/html' }, body: Buffer.from(body), text: () => body, json: () => null };
};
etherscan(1).contractCreation = async () => {
  calls.etherscan++;
  return [];
};

/* ------------------------------------------------------------------ servers */

const servers: http.Server[] = [];
after(async () => {
  // no job may outlive the mocks
  const { listJobs, cancelJob } = await import('../src/core/jobs.ts');
  for (const j of listJobs({ type: 'contacts:refresh', limit: 200 })) {
    if (j.status !== 'queued' && j.status !== 'running') continue;
    cancelJob(j.id);
    await waitForJob(j.id, 20_000);
  }
  bs.io.fetch = realFetch;
  sec.io.safeFetch = realSafe;
  etherscan(1).contractCreation = realCreation;
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: Parameters<typeof startServer>[0] & object = {}) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir: env.dir, ...opts });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}
type Res = { status: number; headers: http.IncomingHttpHeaders; body: string; json: any };
function call(port: number, method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(payload !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers };
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let parsed: any = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json: parsed });
      });
    });
    r.on('error', reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

const port = await serve();
const ADMIN = 'contacts-admin-token-0123456789';
const locked = await serve({ adminToken: ADMIN });

beforeEach(() => {
  for (const t of ['contacts_registry', 'contacts_sources', 'contacts_deployers', 'contacts_securitytxt', 'contracts', 'deployments', 'commitments']) d.exec(`DELETE FROM ${t}`);
  for (const k of Object.keys(calls) as (keyof typeof calls)[]) calls[k] = 0;
  seenUrls.length = 0;
  bs.resetHostState();
  seedContract(d, { chain: 1, address: FACTORY, name: 'Factory' });
  seedContract(d, { chain: 1, address: POOL, name: 'Pool', verified: 0 });
  d.prepare('INSERT INTO deployments(chain_id, child, factory, block) VALUES (1, ?, ?, 1)').run(POOL, FACTORY);
});

/* ------------------------------------------------------------------ one contract */

test('GET /api/contacts/<chain>/<address> reads the caches only; POST …/lookup does the bounded lookup, with provenance', async () => {
  const cold = await call(port, 'GET', `/api/contacts/1/${POOL}`);
  assert.equal(cold.status, 200);
  assert.equal(cold.json.lookup.ran, false);
  assert.equal(cold.json.contacts.team.key, `factory:${FACTORY}`);
  assert.ok(cold.json.contacts.pending.length > 0);
  // ?refresh=1 or live=1 on a GET changes nothing: reads never reach the network or write to the caches
  const forced = await call(port, 'GET', `/api/contacts/1/${POOL}?refresh=1&live=1`);
  assert.equal(forced.json.lookup.ran, false);
  assert.deepEqual(calls, { metadata: 0, creation: 0, address: 0, etherscan: 0, safeFetch: 0 });
  assert.equal(d.prepare('SELECT COUNT(*) n FROM contacts_sources').get()!.n, 0);

  const live = await call(port, 'POST', `/api/contacts/1/${POOL.toUpperCase().replace('0X', '0x')}/lookup`, { body: {} });
  assert.equal(live.status, 200, live.body);
  assert.equal(live.json.lookup.ran, true);
  const c = live.json.contacts;
  assert.deepEqual([c.team.name, c.team.source, c.team.via, c.confidence], ['Proto', 'blockscout', 'factory', 'high']);
  assert.equal(c.contacts[0].value, 'security@proto.example');
  assert.equal(c.contacts[0].scope, 'team');
  assert.equal(c.deployer, DEPLOYER);
  assert.equal(calls.etherscan, 0, 'the drawer never spends Etherscan');
  const s = live.json.sources;
  assert.equal(s.contract.factory, FACTORY);
  assert.equal(s.creation.source, 'blockscout');
  assert.match(s.creation.url, /getcontractcreation/);
  assert.equal(s.blockscout.factory.status, 'ok');
  assert.match(s.blockscout.factory.url, /metadata\.services\.blockscout\.com/);
  assert.deepEqual([s.securityTxt[0].status, s.securityTxt[0].scope, s.securityTxt[0].auto], ['ok', 'team', true]);
  assert.equal(s.securityTxt[0].file.contacts[0].value, 'security@proto.example');
  assert.ok(s.blockscout.address.fetchedAt > 0);

  // cached now: neither a GET nor another lookup makes new calls
  const before = { ...calls };
  assert.equal((await call(port, 'GET', `/api/contacts/1/${POOL}`)).json.lookup.ran, false);
  assert.equal((await call(port, 'POST', `/api/contacts/1/${POOL}/lookup`, { body: {} })).json.lookup.ran, false);
  assert.deepEqual(calls, before);

  assert.equal((await call(port, 'GET', `/api/contacts/999/${POOL}`)).status, 400);
  assert.equal((await call(port, 'POST', `/api/contacts/999/${POOL}/lookup`, { body: {} })).status, 400);
  assert.equal((await call(port, 'GET', `/api/contacts/1/0x12`)).status, 404);
  assert.equal((await call(port, 'GET', `/api/contacts/1/${POOL}/x`)).status, 404);
  assert.equal((await call(port, 'GET', `/api/contacts/1/${POOL}/lookup`)).status, 405, 'the lookup is POST only');
});

test('POST …/lookup fetches a domain only the contract declares only when asked, is a write, and is refused cross-site', async () => {
  d.prepare("UPDATE contracts SET security_contact = 'sec@canary.example' WHERE address = ?").run(POOL);
  const plain = await call(port, 'POST', `/api/contacts/1/${POOL}/lookup`, { body: {} });
  assert.equal(plain.status, 200);
  assert.ok(!seenUrls.some((u) => u.includes('canary.example')), 'an automatic lookup never pings a declared domain');
  const declared = plain.json.sources.securityTxt.find((x: { domain: string }) => x.domain === 'canary.example');
  assert.deepEqual([declared.scope, declared.auto, declared.status], ['contract', false, 'not looked up']);
  assert.ok(plain.json.contacts.pending.includes('declared-security.txt'));
  const asked = await call(port, 'POST', `/api/contacts/1/${POOL}/lookup`, { body: { declared: true } });
  assert.equal(asked.status, 200);
  assert.ok(seenUrls.includes('https://canary.example/.well-known/security.txt'));
  assert.ok(!asked.json.contacts.pending.includes('declared-security.txt'));
  // a write: the admin token when one is set; and never cross-site, token or not
  assert.ok([401, 403].includes((await call(locked, 'POST', `/api/contacts/1/${POOL}/lookup`, { body: {} })).status));
  assert.equal((await call(locked, 'POST', `/api/contacts/1/${POOL}/lookup`, { body: {}, headers: { authorization: `Bearer ${ADMIN}` } })).status, 200);
  assert.equal((await call(locked, 'GET', `/api/contacts/1/${POOL}`)).status, 200, 'reads stay open');
  const cross = await call(port, 'POST', `/api/contacts/1/${POOL}/lookup`, { body: {}, headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
});

/* ------------------------------------------------------------------ registry */

test('registry CRUD: create, conflict, list/search, get, update, delete, validation', async () => {
  const body = { kind: 'factory', chainId: 1, key: FACTORY, team: 'Proto Labs', website: 'https://proto.example', contacts: [{ kind: 'email', value: 'sec@proto.example' }, 'telegram:@proto_sec'] };
  const created = await call(port, 'POST', '/api/contacts/registry', { body });
  assert.equal(created.status, 201, created.body);
  const id = created.json.entry.id;
  assert.equal(created.json.entry.website, 'https://proto.example/');
  assert.equal((await call(port, 'POST', '/api/contacts/registry', { body })).status, 409);
  const list = await call(port, 'GET', '/api/contacts/registry?q=proto&kind=factory');
  assert.equal(list.json.total, 1);
  assert.equal(list.json.entries[0].team, 'Proto Labs');
  assert.equal((await call(port, 'GET', '/api/contacts/registry?kind=bogus')).status, 400);
  assert.equal((await call(port, 'GET', '/api/contacts/registry?chain=12345')).status, 400);
  assert.equal((await call(port, 'GET', `/api/contacts/registry/${id}`)).json.entry.contacts.length, 2);

  // the family entry now names the pool's team
  const pool = await call(port, 'GET', `/api/contacts/1/${POOL}?live=0`);
  assert.deepEqual([pool.json.contacts.team.name, pool.json.contacts.team.via, pool.json.contacts.confidence], ['Proto Labs', 'factory', 'high']);
  assert.equal(pool.json.sources.manual[0].via, 'factory');

  const upd = await call(port, 'PUT', `/api/contacts/registry/${id}`, { body: { ...body, team: 'Proto DAO', contacts: [] } });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.entry.team, 'Proto DAO');
  assert.equal((await call(port, 'PUT', '/api/contacts/registry/999999', { body })).status, 404);

  for (const bad of [
    { ...body, key: 'nope' },
    { ...body, website: 'javascript:alert(1)' },
    { ...body, contacts: [{ kind: 'url', value: 'data:text/html,x' }] },
    { ...body, team: 'x'.repeat(500) },
    { ...body, chainId: 31337 },
  ]) {
    const r = await call(port, 'POST', '/api/contacts/registry', { body: { ...bad, key: bad.key === FACTORY ? A(0xbad) : bad.key } });
    assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal((await call(port, 'DELETE', `/api/contacts/registry/${id}`)).status, 200);
  assert.equal((await call(port, 'DELETE', `/api/contacts/registry/${id}`)).status, 404);
  assert.equal((await call(port, 'GET', `/api/contacts/registry/${id}`)).status, 404);
});

test('import and export round-trip; bad entries are reported, not applied', async () => {
  store.createEntry({ kind: 'address', chainId: 1, key: POOL, team: 'Pool team', website: null, contacts: [{ kind: 'x', value: '@pool' }], notes: 'n' });
  const exp = await call(port, 'GET', '/api/contacts/export');
  assert.equal(exp.status, 200);
  assert.match(String(exp.headers['content-disposition']), /attachment; filename="blast-radius-contacts-/);
  assert.equal(exp.json.entries.length, 1);
  d.exec('DELETE FROM contacts_registry');
  const imp = await call(port, 'POST', '/api/contacts/import', { body: { entries: [...exp.json.entries, { kind: 'address', key: 'x', team: 'bad' }] } });
  assert.equal(imp.status, 200);
  assert.deepEqual([imp.json.created, imp.json.updated, imp.json.errors.length], [1, 0, 1]);
  assert.equal((await call(port, 'POST', '/api/contacts/import', { body: { nope: true } })).status, 400);
  const replace = await call(port, 'POST', '/api/contacts/import?replace=1', { body: [{ kind: 'deployer', key: DEPLOYER, team: 'Deployer team', chainId: 0 }] });
  assert.deepEqual([replace.json.removed, replace.json.created], [1, 1]);
});

test('POST /api/contacts/securitytxt fetches through safeFetch, caches, and is rate-limited', async () => {
  const r = await call(port, 'POST', '/api/contacts/securitytxt', { body: { domain: 'https://proto.example/anything' } });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.status, 'ok');
  assert.equal(r.json.cached, false);
  assert.equal(r.json.parsed.contacts[0].value, 'security@proto.example');
  const again = await call(port, 'POST', '/api/contacts/securitytxt', { body: { domain: 'security@proto.example' } });
  assert.equal(again.json.cached, true);
  assert.equal(calls.safeFetch, 1);
  for (const bad of ['', 'localhost', '127.0.0.1', 'javascript:alert(1)', 'a'.repeat(300)]) assert.equal((await call(port, 'POST', '/api/contacts/securitytxt', { body: { domain: bad } })).status, 400, bad);
  // Rate limits are off on a plain local server (one user on their own machine); on a server with tokens they apply.
  const auth = { authorization: `Bearer ${ADMIN}` };
  let limited = 0;
  for (let i = 0; i < 12; i++) if ((await call(locked, 'POST', '/api/contacts/securitytxt', { body: { domain: 'proto.example' }, headers: auth })).status === 429) limited++;
  assert.equal(limited, 2, 'at most 10 a minute');
});

test('GET /api/contacts/teams: the notification plan as JSON, CSV and Markdown', async () => {
  store.createEntry({ kind: 'factory', chainId: 1, key: FACTORY, team: 'Proto', website: null, contacts: [{ kind: 'email', value: 'sec@proto.example' }], notes: null });
  const result = {
    chains: [1],
    blocks: { '1': 1 },
    generatedAt: 1_700_000_000,
    commitment: { id: 'cccccccccccccccc', listHash: 'c'.repeat(64), version: 2 },
    results: [
      { rank: 1, chainId: 1, address: POOL, name: 'Pool', totalUsd: 1000, match: 'clone', factory: FACTORY },
      { rank: 2, chainId: 1, address: A(0xeee), name: 'Lone', totalUsd: 5, match: 'direct' },
    ],
  };
  d.prepare('INSERT INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, 0, ?, 1, 2, 1005, ?, ?)').run('cccccccccccccccc', '{}', 'c'.repeat(64), JSON.stringify({ canonical: '{}', result }));
  const plan = await call(port, 'GET', '/api/contacts/teams?commitment=cccccccccccccccc');
  assert.equal(plan.status, 200);
  assert.deepEqual(plan.json.groups.map((g: { key: string; totalUsd: number }) => [g.key, g.totalUsd]), [
    ['proto', 1000],
    ['unknown', 5],
  ]);
  assert.equal(plan.json.summary.reachableUsd, 1000);
  const csv = await call(port, 'GET', '/api/contacts/teams?commitment=cccccccccccccccc&format=csv');
  assert.match(String(csv.headers['content-type']), /text\/csv/);
  assert.match(csv.body, /^team,team_key,/);
  const md = await call(port, 'GET', '/api/contacts/teams?commitment=cccccccccccccccc&format=md');
  assert.match(md.body, /^# Notification plan for list cccccccccccccccc/);
  assert.equal((await call(port, 'GET', '/api/contacts/teams?commitment=dddddddddddddddd')).status, 404);
  assert.equal((await call(port, 'GET', '/api/contacts/teams?commitment=nope')).status, 400);
  assert.equal((await call(port, 'GET', '/api/contacts/teams?commitment=cccccccccccccccc&format=xml')).status, 400);
});

test('write routes need the admin token when one is set; reads do not', async () => {
  assert.equal((await call(locked, 'GET', '/api/contacts/registry')).status, 200);
  const denied = await call(locked, 'POST', '/api/contacts/registry', { body: { key: POOL, team: 'x' } });
  assert.ok([401, 403].includes(denied.status), String(denied.status));
  assert.ok([401, 403].includes((await call(locked, 'DELETE', '/api/contacts/registry/1')).status));
  const ok = await call(locked, 'POST', '/api/contacts/registry', { body: { key: POOL, team: 'x' }, headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(ok.status, 201);
});

/* ------------------------------------------------------------------ job */

test('job contacts:refresh through POST /api/jobs: validated, runs, and reports what it found', async () => {
  const bad = await call(port, 'POST', '/api/jobs', { body: { type: 'contacts:refresh', params: { addresses: ['nope'] } } });
  assert.equal(bad.status, 400);
  assert.equal((await call(port, 'POST', '/api/jobs', { body: { type: 'contacts:refresh', params: { addresses: [POOL] } } })).status, 400, 'chainId is required');
  assert.equal((await call(port, 'POST', '/api/jobs', { body: { type: 'contacts:refresh', params: { commitmentId: 'x' } } })).status, 400);
  const r = await call(port, 'POST', '/api/jobs', { body: { type: 'contacts:refresh', params: { chainId: 'ethereum', addresses: [POOL, FACTORY], etherscanBudget: 2 } } });
  assert.equal(r.status, 202, r.body);
  const job = await waitForJob(r.json.job.id, 10_000);
  assert.equal(job.status, 'done', job.error ?? '');
  const res = job.result as { rows: number; withTeam: number; reachable: number; chains: { creation: { blockscoutCalls: number } }[] };
  assert.deepEqual([res.rows, res.withTeam, res.reachable], [2, 2, 2]);
  assert.equal(res.chains[0].creation.blockscoutCalls, 1);
  assert.ok(job.log.some((l) => /creation 2 found/.test(l)), job.log.join('\n'));
});

test('contacts:refresh dedupe: one job per stored result, one auto job per chain; auto takes only a chain', async () => {
  d.prepare('INSERT INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, 0, ?, 1, 1, 7, ?, ?)').run(
    'abababababababab',
    '{}',
    'ab'.repeat(32),
    JSON.stringify({ canonical: '{}', result: { chains: [1], commitment: { listHash: 'ab'.repeat(32) }, results: [{ rank: 1, chainId: 1, address: POOL, totalUsd: 7, factory: FACTORY }] } }),
  );
  const { submitJob } = await import('../src/core/jobs.ts');
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  bs.io.fetch = (async (input: string | URL | Request) => {
    await gate; // hold the first job so the second submission finds it running
    return mockFetch(input);
  }) as typeof fetch;
  try {
    const a = submitJob('contacts:refresh', { commitmentId: 'abababababababab' });
    const b = submitJob('contacts:refresh', { commitmentId: 'abababababababab', etherscanBudget: 3 });
    assert.equal(a.deduped, false);
    assert.deepEqual([b.id, b.deduped], [a.id, true], 'the same list is looked up by one job at a time');
    const x = submitJob('contacts:refresh', { chainId: 1, auto: true });
    const y = submitJob('contacts:refresh', { chainId: 'ethereum', auto: true });
    assert.deepEqual([y.id, y.deduped], [x.id, true]);
    release();
    await waitForJob(a.id, 10_000);
    await waitForJob(x.id, 10_000);
  } finally {
    release();
    bs.io.fetch = mockFetch;
  }
  for (const params of [{ auto: true }, { chainId: 1, auto: true, addresses: [POOL] }, { chainId: 1, auto: true, etherscanBudget: 5 }, { chainId: 1, addresses: [POOL], declared: 'yes' }]) {
    const r = await call(port, 'POST', '/api/jobs', { body: { type: 'contacts:refresh', params } });
    assert.equal(r.status, 400, JSON.stringify(params));
  }
});

/* ------------------------------------------------------------------ CLI */

async function cli(name: string, values: Record<string, unknown>, positionals: string[] = []): Promise<string> {
  const cmd = commands().find((c) => c.name === name);
  assert.ok(cmd, name);
  const chunks: string[] = [];
  const write = cliIo.write;
  cliIo.write = (s: string) => void chunks.push(s);
  try {
    await cmd.run({ values, positionals });
  } finally {
    cliIo.write = write;
  }
  return chunks.join('');
}

test('CLI: add, list, show, export, import, remove, securitytxt, plan, refresh', async () => {
  assert.match(await cli('contacts add', { team: 'Proto', factory: FACTORY, contact: ['email:sec@proto.example', 'x:@proto'], website: 'https://proto.example' }), /^added #\d+: Proto for factory/);
  assert.match(await cli('contacts add', { team: 'Proto', factory: FACTORY, contact: [] }), /^updated #/);
  await assert.rejects(cli('contacts add', { team: 'Proto', factory: FACTORY, address: POOL }), /exactly one/);
  await assert.rejects(cli('contacts add', { team: 'Proto', address: POOL, contact: ['email:nope'] }), /not an email/);
  assert.match(await cli('contacts add', { team: 'Every chain', deployer: DEPLOYER, chain: ['any'] }), /every chain/);
  assert.match(await cli('contacts list', { search: 'proto' }), /Proto\s+factory/);
  const shown = await cli('contacts show', { offline: true }, [POOL]);
  assert.match(shown, /team:\s+Proto\s+\[manual via factory/);
  assert.match(JSON.parse(await cli('contacts show', { offline: true, json: true }, [POOL])).contacts.team.name, /Proto/);
  const file = path.join(env.dir, 'contacts.json');
  await cli('contacts export', { out: file });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 2);
  d.exec('DELETE FROM contacts_registry');
  assert.match(await cli('contacts import', {}, [file]), /created 2, updated 0, skipped 0/);
  const id = (d.prepare('SELECT id FROM contacts_registry ORDER BY id LIMIT 1').get() as { id: number }).id;
  assert.match(await cli('contacts remove', {}, [String(id)]), /^removed #/);
  assert.match(await cli('contacts securitytxt', {}, ['proto.example']), /proto\.example: ok[\s\S]*Contact\s+email\s+security@proto\.example/);
  d.prepare('INSERT INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, 0, ?, 1, 1, 7, ?, ?)').run(
    'eeeeeeeeeeeeeeee',
    '{}',
    'e'.repeat(64),
    JSON.stringify({ canonical: '{}', result: { chains: [1], commitment: { listHash: 'e'.repeat(64) }, results: [{ rank: 1, chainId: 1, address: POOL, totalUsd: 7, factory: FACTORY }] } }),
  );
  assert.match(await cli('contacts plan', {}, ['eeeeeeeeeeeeeeee']), /# Notification plan for list eeeeeeeeeeeeeeee/);
  assert.match(await cli('contacts plan', { csv: true }, ['eeeeeeeeeeeeeeee']), /^team,team_key/);
  assert.match(await cli('contacts refresh', { commitment: 'eeeeeeeeeeeeeeee', 'etherscan-budget': '0' }), /1 contracts: 1 with a team/);
  await assert.rejects(cli('contacts refresh', {}), /give addresses/);
});
