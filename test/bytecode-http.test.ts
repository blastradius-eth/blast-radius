/**
 * bytecode feature over HTTP and the CLI: GET /api/bytecode/<chain>/<address>, GET /api/bytecode/selector/<sel>,
 * GET /api/bytecode/stats, POST /api/bytecode/backfill (a write route), the conditions through POST /api/query, and the
 * `bytecode ...` commands in a child process. No network: RPC and fetch are mocked, the child only reads.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'bytecode', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const { startServer } = await import('../src/server/server.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const reg = await import('../src/core/registry.ts');
const jobs = await import('../src/core/jobs.ts');
const backfill = await import('../src/features/bytecode/backfill.ts');

/* ------------------------------------------------------------------ fixtures (same shapes as bytecode-store.test.ts) */

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function body(n: number, seed: number, pushSeed = seed): string {
  const r = rng(seed);
  const rp = rng(pushSeed + 1000);
  const pool = [0x01, 0x02, 0x03, 0x04, 0x10, 0x11, 0x14, 0x15, 0x16, 0x17, 0x18, 0x1b, 0x1c, 0x35, 0x51, 0x52, 0x54, 0x55, 0x80, 0x81, 0x82, 0x90, 0x91, 0x50, 0x5b, 0x33, 0x34, 0x36, 0x20];
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    if (r() < 0.25) {
      const k = 1 + Math.floor(r() * 4);
      out.push(0x5f + k);
      for (let j = 0; j < k; j++) out.push(Math.floor(rp() * 256));
    } else out.push(pool[Math.floor(r() * pool.length)]);
  }
  out.push(0x00);
  return Buffer.from(out).toString('hex');
}
const vyper03 = (sels: string[], b: string, meta?: number) =>
  `0x5f3560e01c${sels.map((s) => `63${s.slice(2)}811861000057`).join('')}${b}${meta === undefined ? '' : `a1657679706572830003${meta.toString(16).padStart(2, '0')}000b`}`;
const clone = (target: string) => `0x363d3d373d3d3d363d73${target.slice(2)}5af43d82803e903d91602b57fd5bf3`;
const codeHash = (code: string) => crypto.createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

const UNKNOWN_SEL = '0x7e2f1a3b';
const sels = ['0xa9059cbb', '0x095ea7b3', '0x3df02124', UNKNOWN_SEL];
const A = addr(0xa1);
const A2 = addr(0xa2);
const K = addr(0xc1);
const N = addr(0xfe); // indexed, not analyzed (sorts last: the backfill below stops before it)
const X = addr(0x99); // not indexed
const CODES: Record<string, string> = {
  [A]: vyper03(sels, body(2500, 1), 7),
  [A2]: vyper03(sels, body(2500, 1, 2), 7),
  [N]: vyper03(['0x70a08231'], body(900, 5)),
  [X]: vyper03(sels, body(2500, 1, 3), 7),
};
CODES[K] = clone(A);
seedContract(d, { chain: 1, address: A, name: 'PoolA', language: 'vyper', version: '0.3.7', sources: 'SA', code: codeHash(CODES[A]) });
seedContract(d, { chain: 1, address: A2, name: '', verified: 0, status: 'unverified', code: codeHash(CODES[A2]) });
seedContract(d, { chain: 1, address: K, name: '', verified: 0, status: 'clone', code: codeHash(CODES[K]), implementation: A, proxyKind: 'eip1167' });
seedContract(d, { chain: 1, address: N, name: 'NotYet', language: 'vyper', version: '0.3.1', sources: 'SN', code: codeHash(CODES[N]) });
d.prepare('UPDATE contracts SET name = NULL, language = NULL, compiler_version = NULL WHERE verified = 0').run();
d.prepare("INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 100, 5000000, 0, '[]', 1)").run(A2);

const pool = rpc(1);
const realBatch = pool.batch;
const realBlock = pool.blockNumber;
let rpcCalls = 0;
const mockRpc = () => {
  pool.blockNumber = async () => 777;
  pool.batch = async (reqs) =>
    reqs.map((r) => {
      rpcCalls++;
      return r.method === 'eth_getCode' ? { result: CODES[String(r.params[0])] ?? '0x' } : { result: `0x${'0'.repeat(64)}` };
    });
};
const restoreRpc = () => {
  pool.batch = realBatch;
  pool.blockNumber = realBlock;
};
after(restoreRpc);

// analyze everything but N (addresses sort as A, A2, K, N: limit 3)
mockRpc();
await backfill.runBackfill({ limit: 3 }, { log: () => {}, progress: () => {}, signal: new AbortController().signal });
restoreRpc();

/* ------------------------------------------------------------------ server */

const servers: http.Server[] = [];
after(async () => {
  jobs.stopJobs('test done');
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: Record<string, unknown> = {}) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, ...opts });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}
type Res = { status: number; body: string; json: any };
function call(port: number, method: string, p: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(payload ? { 'content-type': 'application/json' } : {}), ...opts.headers } }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        let json: any = null;
        try {
          json = JSON.parse(b);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, body: b, json });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}
const port = await serve();

/* ------------------------------------------------------------------ tests */

test('every bytecode route lives under /api/bytecode/ and says what it does', () => {
  const mine = reg.routes().filter((r) => reg.ownerOf(r) === 'feature:bytecode');
  const paths = mine.map((route) => route.path.source);
  for (const example of [
    `/api/bytecode/1/${A}`, '/api/bytecode/selector/0xa9059cbb', '/api/bytecode/stats',
    '/api/bytecode/backfill', `/api/bytecode/1/${A}/disasm`, `/api/bytecode/1/${A}/decompile`,
    '/api/bytecode/function-search',
  ]) assert.ok(mine.some((route) => route.path.test(example)), `registered route for ${example}; got ${paths.join(', ')}`);
  for (const r of mine) {
    assert.ok(r.describe && r.summary, r.path.source);
    assert.match(r.path.source, /\\\/api\\\/bytecode/);
  }
  assert.equal(mine.find((r) => r.method === 'POST')?.rateLimit, 10);
});

test('GET /api/bytecode/<chain>/<address>: metadata vs verified compiler, selectors with names, flags, similar contracts', async () => {
  const r = await call(port, 'GET', `/api/bytecode/1/${A.toUpperCase().replace('0X', '0x')}`);
  assert.equal(r.status, 200, r.body);
  const c = r.json.code;
  assert.equal(r.json.address, A);
  assert.equal(r.json.verified, true);
  assert.deepEqual(c.metadata.compiler + ' ' + c.metadata.version, 'vyper 0.3.7');
  assert.deepEqual(c.verifiedCompiler, { compiler: 'vyper', version: '0.3.7' });
  assert.equal(c.agreement, 'agree');
  assert.equal(c.dispatch, 'vyper-linear');
  assert.deepEqual(
    c.selectors.map((s: { selector: string }) => s.selector),
    [...sels].sort(),
  );
  const transfer = c.selectors.find((s: { selector: string }) => s.selector === '0xa9059cbb');
  assert.deepEqual([transfer.names, transfer.source, transfer.codes], [['transfer(address,uint256)'], 'builtin', 2]);
  assert.equal(c.selectors.find((s: { selector: string }) => s.selector === UNKNOWN_SEL).names.length, 0);
  assert.equal(c.similar[0].address, A2, 'the unverified copy with other constants is the most similar');
  assert.equal(c.similar[0].similarity, 1);
  assert.equal(r.json.check.status, 'ok');
  assert.equal(r.json.check.block, 777);
  // N is indexed but not analyzed yet: "most similar" covers the analyzed code only, and the answer says so
  assert.equal(r.json.coverage.complete, false);
  assert.equal(r.json.coverage.unanalyzed, 1);
  assert.equal(r.json.coverage.pending, 1);
  assert.deepEqual(r.json.coverage.byChain['1'], { pending: 1, unanalyzed: 1, unchecked: 0, stale: 0 });
});

test('GET detail: an unverified copy, a clone, an address not analyzed yet, one not indexed, bad input', async () => {
  const u = await call(port, 'GET', `/api/bytecode/1/${A2}`);
  assert.equal(u.json.verified, false);
  assert.equal(u.json.code.agreement, 'unverified');
  assert.deepEqual(u.json.code.compiler, { compiler: 'vyper', version: '0.3.7', source: 'metadata' });

  const k = await call(port, 'GET', `/api/bytecode/1/${K}`);
  assert.deepEqual(k.json.code.proxy, { kind: 'eip1167', target: A });
  assert.deepEqual(k.json.code.flags, ['delegatecall']);
  assert.deepEqual(k.json.code.similar, []);

  const noFetch = await call(port, 'GET', `/api/bytecode/1/${N}?fetch=0`);
  assert.equal(noFetch.status, 200);
  assert.equal(noFetch.json.analyzed, false);
  mockRpc();
  rpcCalls = 0;
  try {
    const fetched = await call(port, 'GET', `/api/bytecode/1/${N}`);
    assert.equal(fetched.json.analyzed, true);
    assert.equal(fetched.json.fetchedNow, true);
    assert.equal(fetched.json.check.source, 'on-demand');
    assert.equal(rpcCalls, 1);
    assert.equal(fetched.json.coverage.complete, true, 'every indexed contract is analyzed now');
    const x = await call(port, 'GET', `/api/bytecode/1/${X}`);
    assert.equal(x.status, 200);
    assert.equal(x.json.indexed, false);
    assert.equal(x.json.code.similar[0].similarity, 1);
    const none = await call(port, 'GET', `/api/bytecode/1/${addr(0x98)}`);
    assert.equal(none.status, 404);
    assert.match(none.json.error, /has no code/);
  } finally {
    restoreRpc();
  }
  assert.equal((await call(port, 'GET', `/api/bytecode/999999/${A}`)).status, 404);
  assert.equal((await call(port, 'GET', '/api/bytecode/1/0x1234')).status, 404);
  assert.equal((await call(port, 'GET', `/api/bytecode/1/${A}/extra`)).status, 404);
});

test('GET detail ?lookup=1 names unknown selectors through the signature database (mocked), escaping nothing it should not', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    assert.match(String(url), /^https:\/\/api\.4byte\.sourcify\.dev\/signature-database\/v1\/lookup\?function=0x7e2f1a3b&filter=false$/);
    return new Response(JSON.stringify({ ok: true, result: { function: { [UNKNOWN_SEL]: [{ name: '<b>not a signature</b>' }] } } }), { status: 200 });
  }) as typeof fetch;
  try {
    const r = await call(port, 'GET', `/api/bytecode/1/${A}?lookup=1`);
    assert.deepEqual(r.json.lookup, { asked: 1, named: 0, failed: 0 });
    assert.deepEqual(r.json.code.selectors.find((s: { selector: string }) => s.selector === UNKNOWN_SEL).names, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('GET /api/bytecode/selector/<sel>: every deployment running the code (clones too), the valued ones first', async () => {
  d.prepare("INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at) VALUES (1, ?, 120, 0, 9000000, '[]', 1)").run(K);
  const r = await call(port, 'GET', '/api/bytecode/selector/0xA9059CBB');
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.selector, r.json.names[0], r.json.codes], ['0xa9059cbb', 'transfer(address,uint256)', 3], 'A, A2 and the code of X, analyzed when an admin looked it up');
  assert.deepEqual([r.json.contracts, r.json.direct, r.json.clones, r.json.proxies], [3, 2, 1, 0], 'A and A2, and K: a clone runs A\'s code');
  assert.deepEqual(
    r.json.top.map((h: { address: string; match: string; valueUsd: number | null; valuedAt: number | null }) => [h.address, h.match, h.valueUsd, h.valuedAt]),
    [
      [K, 'clone', 9_000_000, 120],
      [A2, 'direct', 5_000_000, 100],
      [A, 'direct', null, null],
    ],
    'ranked by stored value at risk (the larger of held and issued value), at the block it was taken',
  );
  assert.equal(r.json.top[0].implementation, A);
  assert.equal(r.json.top[0].codeHash, codeHash(CODES[A]), 'the code with the selector is the implementation\'s');
  assert.deepEqual(r.json.byChain, { 1: 3 });
  d.prepare('DELETE FROM valuations WHERE address = ?').run(K);
  const one = await call(port, 'GET', '/api/bytecode/selector/0xa9059cbb?chain=ethereum&limit=1');
  assert.equal(one.json.top.length, 1);
  assert.equal((await call(port, 'GET', '/api/bytecode/selector/0xa9059cbb?chain=atlantis')).status, 400);
  assert.equal((await call(port, 'GET', '/api/bytecode/selector/0xa9059c')).status, 404);
  const none = await call(port, 'GET', '/api/bytecode/selector/0x00000001');
  assert.deepEqual([none.json.contracts, none.json.top], [0, []]);
});

test('GET /api/bytecode/stats', async () => {
  const r = await call(port, 'GET', '/api/bytecode/stats');
  assert.equal(r.status, 200);
  assert.equal(r.json.analyzerVersion, 2);
  assert.ok(r.json.codes.total >= 4);
  assert.equal(r.json.codes.withVyperMetadata, 3);
  assert.equal(r.json.addresses['1'].pending, 0);
  // which disassembler runs (src/features/bytecode/evm-native.ts), without the binary's local path
  const dis = r.json.disassembler;
  assert.equal(dis.pinned, '4c832fe5b45e13eb2f978ffa5c6822b2a2e03057');
  assert.equal(dis.engine, dis.available ? 'native' : 'port');
  assert.deepEqual(Object.keys(dis).sort(), ['available', 'commit', 'engine', 'pinned', 'problem', 'via']);
});

test('POST /api/bytecode/backfill starts the job (202), dedupes (200), validates (400)', async () => {
  mockRpc();
  try {
    const started = await call(port, 'POST', '/api/bytecode/backfill', { body: { chainId: 'eth', limit: '5' } });
    assert.equal(started.status, 202, started.body);
    assert.match(started.json.id, /^[0-9a-f]{16}$/);
    const again = await call(port, 'POST', '/api/bytecode/backfill', { body: { force: true } });
    assert.ok(again.status === 200 || again.status === 202);
    if (again.status === 200) assert.equal(again.json.deduped, true);
    const done = await jobs.waitForJob(started.json.id, 10_000);
    assert.equal(done.status, 'done', done.error ?? '');
    if (again.status === 202) await jobs.waitForJob(again.json.id, 10_000);
  } finally {
    restoreRpc();
  }
  for (const [b, re] of [
    [{ limit: 0 }, /limit must be a whole number/],
    [{ force: 'maybe' }, /force must be true or false/],
    [{ other: 1 }, /unknown param/],
    [[1, 2], /JSON object/],
  ] as const) {
    const r = await call(port, 'POST', '/api/bytecode/backfill', { body: b });
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.match(r.json.error, re);
  }
});

test('with an admin token set: the backfill needs it, and so does analyzing an address that is not indexed', async () => {
  const p = await serve({ adminToken: 'admin-token-0123456789abcdef' });
  const r = await call(p, 'POST', '/api/bytecode/backfill', { body: {} });
  assert.ok(r.status === 401 || r.status === 403, String(r.status));
  const ok = await call(p, 'GET', `/api/bytecode/1/${A}?fetch=0`);
  assert.equal(ok.status, 200, 'reads stay open');
  const stranger = await call(p, 'GET', `/api/bytecode/1/${addr(0x5555)}`);
  assert.equal(stranger.status, 403);
  assert.match(stranger.json.error, /not indexed\. Index it first/);
  const asAdmin = await call(p, 'GET', `/api/bytecode/1/${addr(0x5555)}?fetch=0`, { headers: { authorization: 'Bearer admin-token-0123456789abcdef' } });
  assert.equal(asAdmin.status, 404, 'fetch=0: nothing to show, nothing fetched');
});

test('the conditions through POST /api/query: string lists, validation messages, evidence', async () => {
  const r = await call(port, 'POST', '/api/query', { body: { selectors: 'transfer(address to, uint256 amount), 0x095ea7b3', value: false } });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(r.json.results.map((x: { address: string }) => x.address).sort(), [A, A2, K].sort());
  assert.match(r.json.results.find((x: { address: string }) => x.address === A).evidence[0], /^has transfer\(address,uint256\), approve\(address,uint256\)$/);
  const sim = await call(port, 'POST', '/api/query', { body: { similarTo: A2, similarChain: 'ethereum', similarity: '0.95', value: false } });
  assert.equal(sim.status, 200, sim.body);
  assert.equal(sim.json.query.similarity, 0.95);
  const comp = await call(port, 'POST', '/api/query', { body: { bytecodeCompiler: 'vyper:0.3.7', value: false } });
  assert.deepEqual(comp.json.results.map((x: { address: string }) => x.address).sort(), [A, A2, K].sort());
  assert.equal(comp.json.results.find((x: { address: string }) => x.address === A2).extras.bytecode.compiler, 'vyper 0.3.7');
  for (const [b, re] of [
    [{ similarTo: A, similarChain: 'atlantis' }, /similarChain/],
    [{ similarTo: A, similarity: 2 }, /similarity: a number from 0.5 to 1/],
    [{ bytecodeCompiler: 'cobol:1' }, /bytecodeCompiler/],
    [{ selectors: ['nope'] }, /selectors/],
  ] as const) {
    const bad = await call(port, 'POST', '/api/query', { body: { ...b, value: false } });
    assert.equal(bad.status, 400, JSON.stringify(b));
    assert.match(bad.json.error, re);
  }
  const feats = await call(port, 'GET', '/api/features');
  const keys = feats.json.conditions.map((c: { key: string }) => c.key);
  for (const k of ['selectors', 'similarTo', 'bytecodeCompiler', 'bytecodeFlags']) assert.ok(keys.includes(k), k);
  const sch = feats.json.services.find((x: { id: string; kind: string }) => x.id === 'bytecode:pending' && x.kind === 'schedule');
  assert.ok(sch, 'the backfill schedule is listed');
  assert.deepEqual([sch.job, sch.everyMs, sch.owner], ['bytecode:backfill', 600_000, 'feature:bytecode']);
});

test('POST /api/query: pasted declarations stay whole, aliases are spelled out, space-separated selectors split', async () => {
  const decl = await call(port, 'POST', '/api/query', {
    body: { selectors: 'function transfer(address to, uint amount) external returns (bool)\n0x095ea7b3 0x3df02124', value: false },
  });
  assert.equal(decl.status, 200, decl.body);
  assert.deepEqual(decl.json.query.selectors, ['function transfer(address to, uint amount) external returns (bool)', '0x095ea7b3', '0x3df02124']);
  assert.deepEqual(decl.json.results.map((x: { address: string }) => x.address).sort(), [A, A2, K].sort());
  assert.match(decl.json.results.find((x: { address: string }) => x.address === A).evidence[0], /^has transfer\(address,uint256\), approve\(address,uint256\), exchange\(int128,int128,uint256,uint256\)$/);
  const aliased = await call(port, 'POST', '/api/query', { body: { selectors: ['transfer(address,uint)'], value: false } });
  assert.equal(aliased.status, 200, aliased.body);
  assert.equal(aliased.json.results.length, 3, 'transfer(address,uint) is transfer(address,uint256)');
  const flags = await call(port, 'POST', '/api/query', { body: { bytecodeFlags: 'delegatecall', value: false } });
  assert.equal(flags.status, 200, flags.body);
  assert.deepEqual(flags.json.query.bytecodeFlags, ['delegatecall']);
  assert.deepEqual(flags.json.results, [], 'the clone only delegates: judged by its target, which does not');
});

test('similarTo through POST /api/query never stores the code of an address outside the index (any caller, share links)', async () => {
  const p = await serve({ apiToken: 'api-token-0123456789abcdef0123456789', adminToken: 'admin-token-0123456789abcdef01234567' });
  const auth = { authorization: 'Bearer api-token-0123456789abcdef0123456789' };
  const Y = addr(0x5151);
  CODES[Y] = vyper03(sels, body(2500, 1, 4), 6); // not indexed; metadata vyper 0.3.6
  const count = () => (d.prepare('SELECT COUNT(*) n FROM bytecode_code').get() as { n: number }).n;
  const before = count();
  mockRpc();
  rpcCalls = 0;
  try {
    const detail = await call(p, 'GET', `/api/bytecode/1/${Y}`, { headers: auth });
    assert.equal(detail.status, 403, 'the GET detail route needs the admin token to fetch and store it');
    const r = await call(p, 'POST', '/api/query', { body: { similarTo: Y, value: false }, headers: auth });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json.results.map((x: { address: string }) => x.address).sort(), [A, A2, K].sort());
    assert.match(r.json.results.find((x: { address: string }) => x.address === A).evidence[0], /^bytecode 100% similar to 0x0000…5151$/);
    assert.ok(rpcCalls >= 1, 'its code was fetched, for this query');
  } finally {
    restoreRpc();
    delete CODES[Y];
  }
  assert.equal(count(), before, 'and analyzed in memory only: nothing stored');
  assert.equal(d.prepare('SELECT 1 FROM bytecode_code WHERE code_hash = ?').get(codeHash(vyper03(sels, body(2500, 1, 4), 6))), undefined);
});

test('CLI: bytecode show / similar / selector / stats / backfill / --help (child process, no network needed)', () => {
  const show = runCliChild(['bytecode', 'show', A, '--json']);
  assert.equal(show.status, 0, show.stderr);
  const j = JSON.parse(show.stdout);
  assert.equal(j.code.agreement, 'agree');
  const text = runCliChild(['bytecode', 'show', A2]);
  assert.match(text.stdout, /metadata\s+vyper 0\.3\.7/);
  assert.match(text.stdout, /0xa9059cbb {2}transfer\(address,uint256\)/);
  assert.match(text.stdout, /most similar\n\s+100\.0%\s+0x0+a1/);
  const sim = runCliChild(['bytecode', 'similar', A, '--min', '0.9', '--json']);
  assert.equal(sim.status, 0, sim.stderr);
  assert.equal(JSON.parse(sim.stdout).similar[0].address, A2);
  const sel = runCliChild(['bytecode', 'selector', 'approve(address spender, uint amount)']);
  assert.match(sel.stdout, /^0x095ea7b3 {2}approve\(address,uint256\)\n3 indexed contract\(s\) \(1 verified\)/);
  assert.match(sel.stdout, /2 with the selector in their own code, 1 clone\(s\) and 0 proxy\(ies\) running such code/);
  assert.match(sel.stdout, new RegExp(`${K} +- +clone of ${A}`));
  const stats = runCliChild(['bytecode', 'stats']);
  assert.equal(JSON.parse(stats.stdout).addresses['1'].pending, 0);
  assert.equal(JSON.parse(stats.stdout).disassembler.pinned, '4c832fe5b45e13eb2f978ffa5c6822b2a2e03057');
  const bf = runCliChild(['bytecode', 'backfill']);
  assert.equal(bf.status, 0, bf.stderr);
  assert.equal(JSON.parse(bf.stdout).chains[0].checked, 0, 'nothing pending: no RPC call is made');
  const help = runCliChild(['bytecode', 'similar', '--help']);
  assert.match(help.stdout, /--min <value>\s+minimum similarity, 0\.5 to 1/);
  const bad = runCliChild(['bytecode', 'similar', A, '--min', '0.2']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--min must be a number from 0\.5 to 1/);
  const badSel = runCliChild(['bytecode', 'selector', 'nope']);
  assert.notEqual(badSel.status, 0);
});

test('CLI output is terminal-safe: names from chain data lose control and bidi characters; --json escapes them', () => {
  const EVIL = addr(0xe7);
  const name = 'Pool\u001b]8;;https://evil.example/\u0007x\u001b]8;;\u0007\u001b[2K\r   1  0x0000  (spoofed row)\u202e\u200b';
  seedContract(d, { chain: 1, address: EVIL, name, language: 'vyper', version: '0.3.7', sources: 'SE', code: codeHash(CODES[A]) });
  try {
    const text = runCliChild(['bytecode', 'show', EVIL]);
    assert.equal(text.status, 0, text.stderr);
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/.test(text.stdout), JSON.stringify(text.stdout.slice(0, 300)));
    assert.match(text.stdout, /verified Pool\]8;;https:\/\/evil\.example\/x\]8;;\[2K   1  0x0000  \(spoofed row\)/, 'the text is kept, its control characters are not');
    const json = runCliChild(['bytecode', 'show', EVIL, '--json']);
    assert.equal(json.status, 0, json.stderr);
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/.test(json.stdout.replace(/\n/g, '')), 'nothing raw in the JSON either');
    assert.equal(JSON.parse(json.stdout).name, name, 'the same data');
  } finally {
    d.prepare('DELETE FROM contracts WHERE address = ?').run(EVIL);
  }
});
