import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'cases', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const webDir = path.join(env.dir, 'web');
fs.mkdirSync(path.join(webDir, 'features'), { recursive: true });
fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>shell</title>');

const { startServer } = await import('../src/server/server.ts');
const { canonicalJson } = await import('../src/util/json.ts');
const { ROUTES } = await import('../src/features/cases/routes.ts');

const API = 'api-token-0123456789abcdef';
const ADMIN = 'admin-token-0123456789abcdef';
const servers: http.Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: Parameters<typeof startServer>[0] & object) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir, ...opts });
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
        let json: any = null;
        try {
          json = JSON.parse(body);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
      });
    });
    r.on('error', reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const SECRET = {
  title: 'TITLE-http-7f3a',
  summary: 'SUMMARY-http-91bc',
  note: 'NOTE-http-c0de',
  contact: 'security@http-victim.example',
  reply: 'REPLY-http-5ecret',
  to: 'to-http-handle',
  team: 'TEAM-http-name',
};
const leaks = (text: string, extra: string[] = []) => [...Object.values(SECRET), ...extra].filter((s) => text.includes(s));

/** A stored commitment of three rows, the first with enricher contacts. */
function commit() {
  const generatedAt = 1_690_000_000 + Math.floor(Math.random() * 1e6);
  const results = [0, 1, 2].map((i) => ({
    rank: i + 1,
    chainId: 1,
    address: A(generatedAt * 10 + i),
    name: `HttpPool ${i}`,
    totalUsd: 3000 - i * 1000,
    heldUsd: 3000 - i * 1000,
    tokenUsd: 0,
    securityContact: null,
    extras: i === 0 ? { contacts: { team: { name: SECRET.team }, contacts: [{ kind: 'email', value: SECRET.contact, source: 'security.txt' }] } } : {},
  }));
  const query = { compiler: '0.3.0' };
  const chains = [1];
  const blocks = { '1': 17_802_130 };
  const canonical = canonicalJson({ version: 2, query, chains, blocks, generatedAt, list: results.map((r) => [r.chainId, r.address, Math.round(r.totalUsd)]) });
  const listHash = sha(canonical);
  const id = listHash.slice(0, 16);
  d.prepare('INSERT INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    generatedAt,
    JSON.stringify(query),
    17_802_130,
    3,
    6000,
    listHash,
    JSON.stringify({ canonical, result: { query, chains, blocks, block: 17_802_130, generatedAt, results, commitment: { id, listHash, version: 2 } } }),
  );
  return { id, listHash, results };
}

const open = await serve({});
const locked = await serve({ apiToken: API, adminToken: ADMIN });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

test('create from a commitment, read it back, list and count it', async () => {
  const c0 = commit();
  const created = await call(open, 'POST', '/api/cases', { body: { title: SECRET.title, severity: 'high', summary: SECRET.summary, from: c0.id, actor: 'alice' } });
  assert.equal(created.status, 201, created.body);
  const c = created.json.case;
  assert.match(c.id, /^case_[a-z2-7]{16}$/);
  assert.equal(created.json.added, 3);
  assert.equal(c.sources[0].listHash, c0.listHash);
  assert.equal(c.targets.total, 3);
  assert.deepEqual(c.transitions, { advance: 'notifying', back: null });

  const got = await call(open, 'GET', `/api/cases/${c.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.json.case.summary, SECRET.summary, 'the private API shows the summary');
  const list = await call(open, 'GET', '/api/cases?status=draft&severity=high');
  assert.ok(list.json.cases.some((x: { id: string; targets: number; newTargets: number }) => x.id === c.id && x.targets === 3 && x.newTargets === 3));
  assert.ok(list.json.counts.openNewTargets >= 3);
  assert.equal((await call(open, 'GET', '/api/cases?status=bogus')).status, 400);
  const stats = await call(open, 'GET', '/api/cases/stats');
  assert.equal(stats.status, 200);
  assert.ok(stats.json.byStatus.draft >= 1);
  const targets = await call(open, 'GET', `/api/cases/${c.id}/targets?sort=value&limit=2`);
  assert.equal(targets.json.total, 3);
  assert.equal(targets.json.targets.length, 2);
  assert.equal(targets.json.targets[0].contacts.list[0].value, SECRET.contact);
  // Only the documented sorts: inherited object members are a 400, never SQL text (they were a 500).
  for (const sort of ['constructor', 'toString', 'valueOf', '__proto__', 'bogus'])
    assert.equal((await call(open, 'GET', `/api/cases/${c.id}/targets?sort=${sort}`)).status, 400, sort);
  for (const sort of ['rank', 'value', 'now', 'updated', 'status']) assert.equal((await call(open, 'GET', `/api/cases/${c.id}/targets?sort=${sort}`)).status, 200, sort);
  const log = await call(open, 'GET', `/api/cases/${c.id}/log`);
  assert.deepEqual(
    log.json.entries.map((e: { kind: string; actor: string }) => [e.kind, e.actor]),
    [
      ['case-created', 'alice'],
      ['targets-added', 'alice'],
    ],
  );
  assert.equal(log.json.head, log.json.entries[1].hash);
  const byTarget = await call(open, 'GET', `/api/cases/by-target/1/${c0.results[0].address.toUpperCase().replace('0X', '0x')}`);
  assert.equal(byTarget.status, 200);
  assert.ok(byTarget.json.cases.some((x: { id: string }) => x.id === c.id));
  assert.equal((await call(open, 'GET', `/api/cases/by-target/999999/${A(1)}`)).status, 400);
  assert.equal((await call(open, 'GET', '/api/cases/case_aaaaaaaaaaaaaaaa')).status, 404);
  assert.equal((await call(open, 'GET', '/api/cases/case_AAAA')).status, 404, 'not a case id: no route');
});

test('work a case over HTTP: status moves, targets, manual entries, metrics, exports, verify', async () => {
  const c0 = commit();
  const { case: c } = (await call(open, 'POST', '/api/cases', { body: { title: 'workflow', from: c0.id } })).json;
  const [a, b] = c0.results.map((r) => r.address);
  const skip = await call(open, 'PATCH', `/api/cases/${c.id}`, { body: { status: 'disclosed' } });
  assert.equal(skip.status, 409);
  assert.match(skip.json.error, /draft case can move to notifying only/);
  const moved = await call(open, 'PATCH', `/api/cases/${c.id}`, { body: { status: 'notifying', severity: 'critical', embargoUntil: '2030-01-01' } });
  assert.equal(moved.status, 200, moved.body);
  assert.equal(moved.json.case.status, 'notifying');
  assert.equal(moved.json.case.embargoUntil, Date.UTC(2030, 0, 1) / 1000);
  assert.equal((await call(open, 'PATCH', `/api/cases/${c.id}`, { body: { summary: 'x'.repeat(21 * 1024) } })).status, 400);
  assert.equal((await call(open, 'PATCH', `/api/cases/${c.id}`, { body: [] })).status, 400);

  const att = await call(open, 'POST', `/api/cases/${c.id}/log`, { body: { kind: 'contact-attempt', target: `1:${a}`, body: { channel: 'email', to: SECRET.to, outcome: 'sent' } } });
  assert.equal(att.status, 201, att.body);
  assert.deepEqual(att.json.entry.private, ['to']);
  const t1 = await call(open, 'GET', `/api/cases/${c.id}/targets?status=contacted`);
  assert.deepEqual(
    t1.json.targets.map((t: { address: string }) => t.address),
    [a],
    'the contact attempt moved the target to contacted',
  );
  const patched = await call(open, 'PATCH', `/api/cases/${c.id}/targets/1/${a}`, { body: { mitigation: 'patched', notes: SECRET.note } });
  assert.equal(patched.status, 200, patched.body);
  assert.equal(patched.json.target.status, 'mitigated');
  assert.equal(patched.json.target.notes, SECRET.note);
  assert.equal((await call(open, 'PATCH', `/api/cases/${c.id}/targets/1/${b}`, { body: { status: 'mitigated' } })).status, 400);
  assert.equal((await call(open, 'PATCH', `/api/cases/${c.id}/targets/1/${A(5)}`, { body: { status: 'contacted' } })).status, 404);
  const added = await call(open, 'POST', `/api/cases/${c.id}/targets`, { body: { targets: [[1, A(42)]] } });
  const { added: n, skipped, total, unvalued, warnings } = added.json;
  assert.deepEqual({ added: n, skipped, total, unvalued }, { added: 1, skipped: 0, total: 4, unvalued: 1 }, 'an address the index has no recent value for');
  assert.match(warnings.join(' '), /no value at open yet/, 'and the answer says so');
  const refresh = await call(open, 'POST', `/api/cases/${c.id}/contacts/refresh`, { body: {} });
  assert.equal(refresh.status, 409, 'no contacts feature loaded here');
  assert.match(refresh.json.error, /contacts feature is not loaded/);
  const perTarget = await call(open, 'GET', `/api/cases/${c.id}/log?target=1:${a}&order=desc`);
  assert.deepEqual(
    perTarget.json.entries.map((e: { kind: string }) => e.kind),
    ['target-updated', 'target-updated', 'contact-attempt'],
  );
  assert.equal((await call(open, 'GET', `/api/cases/${c.id}/log?target=nope`)).status, 400);
  const page = await call(open, 'GET', `/api/cases/${c.id}/log?order=desc&limit=2`);
  const older = await call(open, 'GET', `/api/cases/${c.id}/log?order=desc&limit=2&before=${page.json.entries[1].seq}`);
  assert.deepEqual(
    [...page.json.entries, ...older.json.entries].map((e: { seq: number }) => e.seq),
    [page.json.total, page.json.total - 1, page.json.total - 2, page.json.total - 3],
    'newest first, then the page before it',
  );

  const m = await call(open, 'GET', `/api/cases/${c.id}/metrics`);
  assert.equal(m.status, 200);
  assert.equal(m.json.byStatus.mitigated, 1);
  assert.equal(m.json.value.mitigatedUsd, 3000);
  assert.equal(m.json.timeTo.firstContact.n, 1);
  assert.ok(m.json.series.points.length >= 1);

  const v = await call(open, 'GET', `/api/cases/${c.id}/verify`);
  assert.equal(v.status, 200);
  assert.equal(v.json.ok, true);
  const anchored = await call(open, 'GET', `/api/cases/${c.id}/verify?anchor=1:${'00'.repeat(32)}`);
  assert.equal(anchored.json.ok, false);
  assert.equal(anchored.json.firstBroken.seq, 1);
  assert.equal((await call(open, 'GET', `/api/cases/${c.id}/verify?anchor=bad`)).status, 400);

  const ej = await call(open, 'GET', `/api/cases/${c.id}/export.json`);
  assert.equal(ej.status, 200);
  assert.match(String(ej.headers['content-disposition']), new RegExp(`attachment; filename="${c.id}.json"`));
  assert.equal(ej.json.private, true);
  assert.ok(ej.body.includes(SECRET.note) && ej.body.includes(SECRET.to), 'the private export has the notes and contacts');
  const em = await call(open, 'GET', `/api/cases/${c.id}/export.md`);
  assert.match(String(em.headers['content-type']), /text\/markdown/);
  assert.match(em.body, /^# workflow/);
  assert.equal((await call(open, 'GET', `/api/cases/${c.id}/export.csv`)).status, 404);
});

test('revalue through the API runs the cases:revalue job and flags funds-moved candidates', async () => {
  const c0 = commit();
  const { case: c } = (await call(open, 'POST', '/api/cases', { body: { title: 'revalue', from: c0.id } })).json;
  const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 18500000, ?, 0, ?, ?)');
  const [a, b, cc] = c0.results.map((r) => r.address);
  put.run(a, 1, '[]', Math.floor(Date.now() / 1000)); // 3000 -> 1: a candidate
  put.run(b, 1900, '[]', Math.floor(Date.now() / 1000));
  put.run(cc, 1000, '[]', Math.floor(Date.now() / 1000));
  assert.equal((await call(open, 'POST', `/api/cases/${c.id}/revalue`, { body: { block: 'soon' } })).status, 400);
  const started = await call(open, 'POST', `/api/cases/${c.id}/revalue`, { body: { block: 18_500_000 } });
  assert.equal(started.status, 202, started.body);
  const jobId = started.json.job.id;
  let job: any = null;
  for (let i = 0; i < 200; i++) {
    job = (await call(open, 'GET', `/api/jobs/${jobId}`)).json;
    if (['done', 'failed', 'cancelled'].includes(job.status)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(job.status, 'done', JSON.stringify(job));
  assert.equal(job.result.flagged, 1);
  const flagged = await call(open, 'GET', `/api/cases/${c.id}/targets?flagged=1`);
  assert.deepEqual(
    flagged.json.targets.map((t: { address: string; valueLatestUsd: number; status: string }) => [t.address, t.valueLatestUsd, t.status]),
    [[a, 1, 'new']],
  );
  const confirm = await call(open, 'PATCH', `/api/cases/${c.id}/targets/1/${a}`, { body: { mitigation: 'funds-moved' } });
  assert.equal(confirm.json.target.fundsMovedCandidate, false);
  assert.equal(confirm.json.target.mitigation, 'funds-moved');
});

test('revalue answers at once what would fail later: a closed case (409), a block on a multi-chain case (400), another block queued (409)', async () => {
  const c0 = commit();
  const { case: c } = (await call(open, 'POST', '/api/cases', { body: { title: 'conflicts', from: c0.id } })).json;
  // A revalue at block 18,400,000 that another server process has queued (its heartbeat is fresh).
  const t = Math.floor(Date.now() / 1000);
  d.prepare("INSERT INTO jobs(id, type, key, params, status, progress, log, created_at, runner_id, heartbeat_at) VALUES (?, 'cases:revalue', ?, ?, 'queued', '{}', '[]', ?, 'another-runner00', ?)").run(
    'feed000011112222',
    `cases:revalue:${c.id}`,
    JSON.stringify({ caseId: c.id, block: 18_400_000 }),
    t,
    t,
  );
  const latest = await call(open, 'POST', `/api/cases/${c.id}/revalue`, { body: { block: 'latest' } });
  assert.equal(latest.status, 409, latest.body);
  assert.match(latest.json.error, /at block 18400000 is already queued \(job feed000011112222\)/);
  assert.deepEqual([latest.json.job, latest.json.jobStatus, latest.json.block], ['feed000011112222', 'queued', 18_400_000], 'machine-readable details');
  for (const block of [18_400_000, '18400000']) {
    const same = await call(open, 'POST', `/api/cases/${c.id}/revalue`, { body: { block } });
    assert.equal(same.status, 200, same.body);
    assert.deepEqual([same.json.deduped, same.json.job.id], [true, 'feed000011112222'], 'the same request joins the queued job');
  }
  d.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = 'feed000011112222'").run(t);

  const multi = (await call(open, 'POST', '/api/cases', { body: { title: 'two chains', targets: [[1, A(11)], ['base', A(12)]] } })).json.case;
  const numeric = await call(open, 'POST', `/api/cases/${multi.id}/revalue`, { body: { block: 18_000_000 } });
  assert.equal(numeric.status, 400);
  assert.match(numeric.json.error, /applies to one chain/);
  const empty = (await call(open, 'POST', '/api/cases', { body: { title: 'empty' } })).json.case;
  assert.equal((await call(open, 'POST', `/api/cases/${empty.id}/revalue`, { body: {} })).status, 400);

  for (const s of ['notifying', 'mitigating', 'disclosed', 'closed']) assert.equal((await call(open, 'PATCH', `/api/cases/${c.id}`, { body: { status: s, force: true } })).status, 200);
  const closed = await call(open, 'POST', `/api/cases/${c.id}/revalue`, { body: {} });
  assert.equal(closed.status, 409);
  assert.match(closed.json.error, /closed; reopen it to revalue/);
  const listed = (await call(open, 'GET', '/api/jobs?type=cases:revalue&limit=200')).json.jobs as { id: string; params?: { caseId?: string } }[];
  assert.deepEqual(
    listed.filter((j) => j.params?.caseId === c.id).map((j) => j.id),
    ['feed000011112222'],
    'no job was queued for the refused requests',
  );
});

test('the public route: no private data before or after disclosure, the same hashes, 404 for unknown slugs', async () => {
  const c0 = commit();
  const { case: c } = (await call(open, 'POST', '/api/cases', { body: { title: SECRET.title, summary: SECRET.summary, from: c0.id } })).json;
  const a = c0.results[0].address;
  await call(open, 'POST', `/api/cases/${c.id}/log`, { body: { kind: 'contact-attempt', target: `1:${a}`, body: { channel: 'email', to: SECRET.contact, outcome: 'sent', note: SECRET.note } } });
  await call(open, 'POST', `/api/cases/${c.id}/log`, { body: { kind: 'response', target: `1:${a}`, body: { text: SECRET.reply } } });
  await call(open, 'PATCH', `/api/cases/${c.id}/targets/1/${a}`, { body: { notes: SECRET.note, team: SECRET.team } });
  const slug = c.publicSlug;
  const pre = await call(open, 'GET', `/api/cases/public/${slug}`);
  assert.equal(pre.status, 200);
  assert.equal(pre.json.disclosed, false);
  assert.deepEqual(leaks(pre.body, [...c0.results.map((r) => r.address), ...c0.results.map((r) => r.name), c.id]), []);
  const preMd = await call(open, 'GET', `/api/cases/public/${slug}.md`);
  assert.match(String(preMd.headers['content-type']), /text\/plain/);
  assert.deepEqual(leaks(preMd.body, [a, c.id]), []);
  const preJson = await call(open, 'GET', `/api/cases/public/${slug}.json`);
  assert.match(String(preJson.headers['content-disposition']), /attachment/);
  for (const s of ['notifying', 'mitigating', 'disclosed']) assert.equal((await call(open, 'PATCH', `/api/cases/${c.id}`, { body: { status: s } })).status, 200);
  const post = await call(open, 'GET', `/api/cases/public/${slug}`);
  assert.equal(post.json.disclosed, true);
  assert.deepEqual(leaks(post.body).filter((s) => s !== SECRET.title), [], 'no summary, notes, contacts, replies or team');
  assert.deepEqual(
    post.json.entries.slice(0, pre.json.entries.length).map((e: { hash: string }) => e.hash),
    pre.json.entries.map((e: { hash: string }) => e.hash),
  );
  const postMd = await call(open, 'GET', `/api/cases/public/${slug}.md`);
  assert.deepEqual(leaks(postMd.body).filter((s) => s !== SECRET.title), []);
  assert.equal((await call(open, 'GET', '/api/cases/public/aaaaaaaaaaaaaaaaaaaaaaaaaa')).status, 404);
  assert.equal((await call(open, 'GET', '/api/cases/public/short')).status, 404);
  assert.equal((await call(open, 'POST', `/api/cases/public/${slug}`, { body: {} })).status, 405);
});

test('with tokens: private routes need the API token, writes the admin token; the public log needs none', async () => {
  const c0 = commit();
  const create = await call(locked, 'POST', '/api/cases', { body: { title: 'locked', from: c0.id }, headers: bearer(ADMIN) });
  assert.equal(create.status, 201, create.body);
  const c = create.json.case;
  assert.equal((await call(locked, 'GET', '/api/cases')).status, 401);
  assert.equal((await call(locked, 'GET', `/api/cases/${c.id}`)).status, 401);
  assert.equal((await call(locked, 'GET', `/api/cases/${c.id}/export.json`)).status, 401);
  assert.equal((await call(locked, 'GET', `/api/cases/${c.id}`, { headers: bearer(API) })).status, 200);
  const write = await call(locked, 'PATCH', `/api/cases/${c.id}`, { body: { status: 'notifying' }, headers: bearer(API) });
  assert.equal(write.status, 403, 'a write needs the admin token');
  assert.equal((await call(locked, 'POST', `/api/cases/${c.id}/log`, { body: { kind: 'note', body: { text: 'x' } }, headers: bearer(API) })).status, 403);
  assert.equal((await call(locked, 'PATCH', `/api/cases/${c.id}`, { body: { status: 'notifying' }, headers: bearer(ADMIN) })).status, 200);
  const pub = await call(locked, 'GET', `/api/cases/public/${c.publicSlug}`);
  assert.equal(pub.status, 200, `the public log answers without a token (${pub.status} ${pub.body.slice(0, 120)})`);
  assert.equal(pub.json.disclosed, false);
  assert.equal((await call(locked, 'GET', '/api/cases/public/aaaaaaaaaaaaaaaaaaaaaaaaaa')).status, 404, 'an unknown slug is a 404 even without a token');
  // Cross-site writes are refused whatever the token.
  const csrf = await call(locked, 'PATCH', `/api/cases/${c.id}`, { body: { title: 'x' }, headers: { ...bearer(ADMIN), 'sec-fetch-site': 'cross-site' } });
  assert.equal(csrf.status, 403);
});

test('an internal error is answered without its message and logged without it', async () => {
  const route = ROUTES.find((r) => r.method === 'POST' && r.path.source.endsWith('\\/log$'))!;
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  };
  let err: (Error & { status?: number }) | null = null;
  try {
    await route.handler({
      params: ['case_aaaaaaaaaaaaaaaa'],
      url: new URL('http://x/'),
      auth: { via: 'none', admin: true },
      body: async () => {
        throw new TypeError(`cannot read ${SECRET.note} of ${SECRET.contact}`);
      },
      send: () => undefined,
    } as never);
  } catch (e) {
    err = e as Error & { status?: number };
  } finally {
    (process.stderr as { write: unknown }).write = write;
  }
  assert.equal(err?.status, 500);
  assert.deepEqual(leaks(err?.message ?? ''), []);
  assert.match(lines.join(''), /cases: append failed: TypeError \(message withheld/);
  assert.deepEqual(leaks(lines.join('')), [], 'the log line carries no case data');
  // Client errors never echo stored values either.
  const c0 = commit();
  const { case: c } = (await call(open, 'POST', '/api/cases', { body: { title: SECRET.title, summary: SECRET.summary, from: c0.id } })).json;
  const errors = [
    await call(open, 'PATCH', `/api/cases/${c.id}`, { body: { status: 'closed' } }),
    await call(open, 'PATCH', `/api/cases/${c.id}/targets/1/${c0.results[0].address}`, { body: { status: 'mitigated' } }),
    await call(open, 'POST', `/api/cases/${c.id}/log`, { body: { kind: 'note', body: { text: SECRET.note, extra: SECRET.contact } } }),
    await call(open, 'POST', '/api/cases', { body: { title: SECRET.title, from: c0.id, targets: [[1, A(9)]] } }),
  ];
  for (const e of errors) {
    assert.ok(e.status >= 400 && e.status < 500, `${e.status}`);
    assert.deepEqual(leaks(e.body, [c0.results[0].address]), [], e.body);
  }
});
