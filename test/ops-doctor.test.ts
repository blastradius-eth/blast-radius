/**
 * ops: the doctor (every check, with the network mocked), the backup, and the CLI commands' output and exit codes.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'ops', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const doctor = await import('../src/features/ops/doctor.ts');
const { backupDb } = await import('../src/features/ops/backup.ts');
const { config } = await import('../src/config.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { etherscan } = await import('../src/sources/etherscan.ts');
const registry = await import('../src/core/registry.ts');

for (let i = 1; i <= 3; i++)
  d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at, verified, name) VALUES (1, ?, 'fetched', 0, 1, 'C')").run(`0x${i.toString(16).padStart(40, '0')}`);
d.prepare("INSERT INTO contracts(chain_id, address, status, discovered_at, verified, name) VALUES (10, ?, 'fetched', 0, 1, 'OpThing')").run(`0x${'a'.repeat(40)}`);

/* ------------------------------------------------------------------ network mocks */

const realFetch = globalThis.fetch;
const fetched: string[] = [];
globalThis.fetch = (async (url: string | URL) => {
  const u = String(url);
  fetched.push(u);
  if (u === 'https://coins.llama.fi/prices/current/coingecko:ethereum') return new Response(JSON.stringify({ coins: { 'coingecko:ethereum': { price: 3123.45 } } }), { status: 200 });
  if (u === 'https://eth.blockscout.com/api/v2/stats') return new Response(JSON.stringify({ total_blocks: '23000000' }), { status: 200 });
  if (u === 'https://explorer.optimism.io/api/v2/stats') return new Response('<html>busy</html>', { status: 503 });
  return new Response('unexpected', { status: 404 });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const hex = (n: number) => `0x${n.toString(16)}`;
const archiveCalls: number[] = [];
const code = (chainId: number, answer: string) =>
  (async (method: string) => {
    assert.equal(method, 'eth_getCode', 'the archive probe is a single call');
    archiveCalls.push(chainId);
    return answer;
  }) as never;
rpc(1).batch = async () => [{ result: hex(1) }, { result: hex(23_000_000) }];
rpc(1).call = code(1, '0x6080604052');
rpc(10).batch = async () => [{ error: { code: -32000, message: 'project test-infura-id-1 has no access to this network' } }, { result: '0x1' }];
rpc(8453).batch = async () => [{ result: hex(1) }, { result: '0x5' }];
rpc(42161).batch = async () => [{ result: hex(42161) }, { result: hex(400_000_000) }];
rpc(42161).call = code(42161, '0x');
rpc(137).batch = async () => {
  throw new Error('rpc request on chain 137 failed: HTTP 503 from https://polygon-mainnet.infura.io/v3/test-infura-id-1');
};
let etherscanCalls = 0;
etherscan(1).call = (async (params: Record<string, string>) => {
  etherscanCalls++;
  assert.deepEqual(params, { module: 'proxy', action: 'eth_blockNumber' });
  return { status: '1', message: 'OK', result: '0x15f9a80' };
}) as never;

const byId = (r: { checks: { id: string }[] }) => Object.fromEntries(r.checks.map((c) => [c.id, c])) as Record<string, import('../src/features/ops/doctor.ts').DoctorCheck>;

/* ------------------------------------------------------------------ doctor */

test('doctor: every check, statuses that match the state of each part', async () => {
  const r = await doctor.runDoctor({ timeoutMs: 2000 });
  const c = byId(r);
  assert.equal(c.node.status, 'ok');
  assert.equal(c.env.status, 'ok', c.env.detail);
  assert.deepEqual(c.env.data!.keys, {
    ETHERSCAN_PRO_API_KEY: 1,
    ETHERSCAN_API_KEYS: 1,
    INFURA_PROJECT_IDS: 1,
    RPC_URLS: 0,
    BLOCKSCOUT_API_KEY: 0,
    BLAST_API_TOKEN: 0,
    BLAST_ADMIN_TOKEN: 0,
  });
  assert.equal(c.sqlite.status, 'ok', c.sqlite.detail);
  assert.equal(c.sqlite.data!.journalMode, 'wal');
  assert.equal(c.migrations.status, 'ok');
  assert.equal(c.migrations.data!.applied, registry.migrations().length);
  assert.equal(c.wal.status, 'ok');
  assert.ok(['ok', 'warn'].includes(c.disk.status));
  assert.equal(c['data-dir'].status, 'ok');
  assert.equal(c.jobs.status, 'ok');
  assert.equal(c.features.status, 'ok');
  assert.deepEqual(c.features.data!.loaded, ['ops']);

  assert.equal(c['rpc:1'].status, 'ok', c['rpc:1'].detail);
  assert.equal(c['rpc:1'].data!.head, 23_000_000);
  assert.equal(c['rpc:1'].data!.archive, true);
  assert.equal(c['rpc:10'].status, 'fail', 'an RPC error on a chain in use fails');
  assert.equal(c['rpc:8453'].status, 'fail', 'a wrong chain id always fails');
  assert.match(c['rpc:8453'].detail, /answers chain id 1, expected 8453/);
  assert.equal(c['rpc:42161'].status, 'warn', 'no archive access');
  assert.match(c['rpc:42161'].detail, /not an archive node/);
  assert.equal(c['rpc:137'].status, 'warn', 'a failing RPC on a chain with nothing indexed only warns');
  assert.match(c['rpc:137'].detail, /nothing indexed/);
  assert.deepEqual(archiveCalls.sort((a, b) => a - b), [1, 42161], 'archive probed only where the chain id checked out');

  assert.equal(c.etherscan.status, 'skip');
  assert.equal(etherscanCalls, 0, 'no Etherscan call unless asked');
  assert.equal(c['blockscout:1'].status, 'ok');
  assert.equal(c['blockscout:10'].status, 'fail');
  assert.equal(c['blockscout:8453'].status, 'skip', 'the public instance is blocked for API clients');
  assert.match(c['blockscout:8453'].detail, /list it keylessly with: discover sourcify --chain base; or queue known addresses with discover addresses --chain base <file>\)$/, 'Sourcify lists Base without a key');
  assert.equal(c.defillama.status, 'ok');
  assert.equal(c.defillama.data!.ethUsd, 3123.45);

  assert.equal(r.ok, false);
  assert.equal(r.counts.fail, 3);
  assert.equal(r.checks.length, Object.keys(c).length, 'check ids are unique');
  assert.ok(fetched.every((u) => /^https:\/\/(?:coins\.llama\.fi|eth\.blockscout\.com|explorer\.optimism\.io)\//.test(u)), fetched.join(' '));

  // nothing secret, ever
  const text = JSON.stringify(r) + doctor.formatDoctor(r);
  for (const s of ['test-infura-id-1', 'test-etherscan-key', 'test-free-key', env.dir, env.dbFile]) assert.ok(!text.includes(s), `the report never shows ${s}`);
  assert.match(text, /‹redacted›/, 'the Infura id in the RPC error was redacted');
});

test('doctor --etherscan: one cheap call', async () => {
  const r = await doctor.runDoctor({ etherscan: true, timeoutMs: 2000 });
  const c = byId(r);
  assert.equal(c.etherscan.status, 'ok', c.etherscan.detail);
  assert.equal(c.etherscan.data!.head, 0x15f9a80);
  assert.equal(etherscanCalls, 1);
});

test('doctor: how many request items went to public RPC endpoints; a chain served only by public ones is checked', async () => {
  const pool = rpc(1);
  const stats = pool.stats;
  pool.stats = () =>
    [
      { ...stats.call(pool)[0], items: 7 },
      { chainId: 1, endpoint: 'pub.test/rpc', tier: 'public', calls: 2, items: 3, ratePerSec: 5, archive: true, maxBatch: 10, maxBatchLearned: false, coolingMs: 0, cooldowns: 0, why: { busy: 3 } },
    ] as unknown as ReturnType<typeof stats>;
  const ids = config.infuraIds;
  try {
    let c = byId(await doctor.runDoctor({ timeoutMs: 2000 }));
    assert.match(c['rpc:1'].detail, /; public RPC \(off, 1 endpoint\(s\)\) used for 3 of 10 items$/);
    assert.deepEqual(c['rpc:1'].data!.publicRpc, { endpoints: 1, items: 3, of: 10 });
    assert.equal(c['rpc:42161'].data!.publicRpc, undefined, 'no line for a pool without public endpoints');
    // No keyed endpoint: with the public tier on, the RPC checks run (on the public endpoints) and the environment warns.
    config.infuraIds = [];
    config.publicRpc = 'fallback';
    c = byId(await doctor.runDoctor({ timeoutMs: 2000 }));
    assert.equal(c['rpc:1'].status, 'ok', c['rpc:1'].detail);
    assert.match(c.env.detail, /no keyed RPC for Ethereum .*only its public endpoints serve it \(BLAST_PUBLIC_RPC=fallback\)/);
    assert.equal(c.env.data!.publicRpc, 'fallback');
    config.publicRpc = 'off';
    c = byId(await doctor.runDoctor({ timeoutMs: 2000 }));
    assert.equal(c['rpc:1'].status, 'skip');
    assert.match(c.env.detail, /no RPC for Ethereum \(set INFURA_PROJECT_IDS or RPC_URLS\)/);
    // A public default listed in RPC_URLS is keyed: BLAST_PUBLIC_RPC=off does not stop it, so the environment says so
    // (its host only); a private URL is not named.
    config.infuraIds = ids;
    config.rpcUrls = ['https://ETH-mainnet.public.blastapi.io/', 'https://my-node.example/rpc'];
    c = byId(await doctor.runDoctor({ timeoutMs: 2000 }));
    assert.equal(c.env.status, 'warn');
    assert.match(c.env.detail, /RPC_URLS lists public endpoint\(s\) as keyed \(eth-mainnet\.public\.blastapi\.io\): they are asked first, and even with BLAST_PUBLIC_RPC=off/);
    assert.doesNotMatch(c.env.detail, /my-node/);
  } finally {
    pool.stats = stats;
    config.infuraIds = ids;
    config.rpcUrls = [];
    config.publicRpc = 'off';
  }
});

test('doctor: stuck jobs, slow networks and a public bind without a token', async () => {
  const t = Math.floor(Date.now() / 1000);
  d.prepare(
    "INSERT INTO jobs(id, type, key, params, status, progress, log, created_at, started_at, runner_id, heartbeat_at) VALUES ('00000000000000aa', 'fetch', 'fetch:all', '{}', 'running', '{}', '[]', ?, ?, 'gone', ?)",
  ).run(t - 900, t - 900, t - 600);
  const slow = rpc(1).batch;
  rpc(1).batch = () => new Promise(() => undefined);
  const arbCall = rpc(42161).call;
  rpc(42161).call = (async () => {
    throw new Error('eth_getCode: header not found');
  }) as never;
  const host = config.host;
  config.host = '0.0.0.0';
  try {
    const r = await doctor.runDoctor({ timeoutMs: 100 });
    const c = byId(r);
    assert.equal(c.jobs.status, 'warn');
    assert.match(c.jobs.detail, /fetch 00000000000000aa/);
    assert.equal((c.jobs.data!.stuck as { id: string }[])[0].id, '00000000000000aa');
    assert.equal(c['rpc:1'].status, 'fail');
    assert.match(c['rpc:1'].detail, /did not answer within/);
    assert.equal(c.env.status, 'fail');
    assert.match(c.env.detail, /serve will refuse to start/);
    assert.equal(c.env.data!.bind, 'public');
    assert.equal(c['rpc:42161'].status, 'warn');
    assert.match(c['rpc:42161'].detail, /archive probe failed \(eth_getCode: header not found\)/);
  } finally {
    rpc(1).batch = slow;
    rpc(42161).call = arbCall;
    config.host = host;
    d.prepare("DELETE FROM jobs WHERE id = '00000000000000aa'").run();
  }
});

test('doctor: the checks features register (registerHealthCheck) run with the local ones: one line per id, a failing or malformed one contained, a slow one stopped at the time limit', async () => {
  const before = await doctor.runDoctor({ timeoutMs: 2000 });
  registry.beginOwner('feature:hc');
  try {
    registry.registerHealthCheck({ id: 'hc:fine', label: 'HC fine', check: () => ({ status: 'ok', detail: 'all good', data: { n: 1, seen: 'test-infura-id-1' } }) });
    registry.registerHealthCheck({ id: 'hc:async', label: 'HC async', check: async () => ({ status: 'warn', detail: 'a bit off,\non two lines\u001b[31m' }) });
    registry.registerHealthCheck({
      id: 'hc:throws',
      label: 'HC throws',
      check: () => {
        throw new Error('boom near test-infura-id-1');
      },
    });
    registry.registerHealthCheck({ id: 'hc:rejects', label: 'HC rejects', check: () => Promise.reject(new Error('nope')) });
    registry.registerHealthCheck({ id: 'hc:slow', label: 'HC slow', check: () => new Promise<never>(() => {}) });
    registry.registerHealthCheck({ id: 'hc:odd', label: 'HC odd', check: () => ({ status: 'great', detail: 'x' }) as never });
    assert.throws(() => registry.registerHealthCheck({ id: 'hc:fine', label: 'HC fine again', check: () => ({ status: 'ok', detail: '' }) }), /duplicate health check "hc:fine"/);
  } finally {
    registry.endOwner();
  }
  // A feature called rpc may register rpc:1, the doctor's own id: its line is listed apart.
  registry.beginOwner('feature:rpc');
  try {
    registry.registerHealthCheck({ id: 'rpc:1', label: 'Not the RPC', check: () => ({ status: 'skip', detail: 'mine' }) });
  } finally {
    registry.endOwner();
  }
  try {
    const t0 = Date.now();
    const r = await doctor.runDoctor({ timeoutMs: 400 });
    assert.ok(Date.now() - t0 < 10_000);
    const c = byId(r);
    const ids = r.checks.map((x) => x.id);
    assert.equal(ids.length, new Set(ids).size, 'one line per id');
    assert.deepEqual(
      ids.slice(ids.indexOf('features') + 1, ids.indexOf('features') + 8),
      ['hc:fine', 'hc:async', 'hc:throws', 'hc:rejects', 'hc:slow', 'hc:odd', 'registered:rpc:1'],
      'right after the local checks, in registration order',
    );
    assert.deepEqual([c['hc:fine'].status, c['hc:fine'].label, c['hc:fine'].detail, c['hc:fine'].data], ['ok', 'HC fine', 'all good', { n: 1, seen: '‹redacted›' }]);
    assert.deepEqual([c['hc:async'].status, c['hc:async'].detail], ['warn', 'a bit off, on two lines [31m'], 'one line, no control characters');
    assert.deepEqual([c['hc:throws'].status, c['hc:throws'].detail], ['fail', 'boom near ‹redacted›'], 'a throw is a fail line');
    assert.deepEqual([c['hc:rejects'].status, c['hc:rejects'].detail], ['fail', 'nope']);
    assert.deepEqual([c['hc:slow'].status, c['hc:slow'].detail], ['fail', 'the HC slow check did not answer within 400 ms']);
    assert.ok(c['hc:slow'].ms >= 390, `stopped at the time limit (${c['hc:slow'].ms} ms)`);
    assert.deepEqual([c['hc:odd'].status, c['hc:odd'].detail], ['fail', 'answered no status (ok, warn, fail or skip), but "great"']);
    assert.deepEqual([c['registered:rpc:1'].status, c['registered:rpc:1'].label], ['skip', 'Not the RPC']);
    // Contained: the doctor's own checks answer as they do without them.
    for (const x of before.checks) assert.equal(c[x.id]?.status, x.status, x.id);
    assert.equal(c['rpc:1'].label, 'RPC Ethereum');
    assert.deepEqual([r.counts.fail, r.ok], [before.counts.fail + 4, false]);
    assert.match(doctor.formatDoctor(r), /FAIL {2}HC slow +the HC slow check did not answer within 400 ms/);
  } finally {
    registry.removeOwned('feature:hc');
    registry.removeOwned('feature:rpc');
  }
  assert.ok(!(await doctor.runDoctor({ timeoutMs: 2000 })).checks.some((x) => /^(hc:|registered:)/.test(x.id)), 'gone with their features');
});

test('doctor env: the core rules for a public bind (a token, 32+ characters each), mirrored exactly', async () => {
  const { MIN_PUBLIC_TOKEN, startServer } = await import('../src/server/server.ts');
  const { isLoopbackHost } = await import('../src/server/security.ts');
  assert.equal(doctor.MIN_PUBLIC_TOKEN, MIN_PUBLIC_TOKEN, 'the same minimum as the core');
  for (const h of [
    '127.0.0.1', '127.1.2.3', ' 127.0.0.1 ', 'localhost', 'LOCALHOST', 'app.localhost', 'localhost.example.com', '::1', '[::1]', '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '0.0.0.0', '::', '10.0.0.1', '128.0.0.1', '192.168.1.5', 'example.com', '127.0.0.1.example.com',
  ])
    assert.equal(doctor.isLoopbackHost(h), isLoopbackHost(h), `loopback rule for ${JSON.stringify(h)}`);

  const saved = { host: config.host, api: process.env.BLAST_API_TOKEN, admin: process.env.BLAST_ADMIN_TOKEN, allow: process.env.BLAST_ALLOW_PUBLIC };
  const envOf = async (host: string, api: string, admin: string, allow = '') => {
    config.host = host;
    process.env.BLAST_API_TOKEN = api;
    process.env.BLAST_ADMIN_TOKEN = admin;
    process.env.BLAST_ALLOW_PUBLIC = allow;
    return byId(await doctor.runDoctor({ timeoutMs: 200 })).env;
  };
  const t = (n: number, c = 'a') => c.repeat(n);
  try {
    // What serve refuses, the doctor fails, for the same reason (startServer throws before it binds anything).
    for (const [host, api, admin, reason] of [
      ['0.0.0.0', t(20), '', /BLAST_API_TOKEN is 20 characters/],
      ['0.0.0.0', t(40), t(31, 'b'), /BLAST_ADMIN_TOKEN is 31 characters/],
      ['10.1.2.3', '', '', /BLAST_API_TOKEN is not set/],
      ['::', '', t(40, 'b'), /BLAST_API_TOKEN is not set/],
    ] as const) {
      await assert.rejects(startServer({ port: 0, host, apiToken: api || undefined, adminToken: admin || undefined, allowPublic: false }), reason, `serve refuses ${host}`);
      const c = await envOf(host, api, admin);
      assert.equal(c.status, 'fail', `${host}: ${c.detail}`);
      assert.match(c.detail, reason);
      assert.match(c.detail, /serve will refuse to start/);
      assert.ok(!c.detail.includes(t(20)), 'never a token value');
    }
    const ok = await envOf('0.0.0.0', t(40), t(48, 'b'));
    assert.equal(ok.status, 'ok', ok.detail);
    assert.equal(ok.data!.bind, 'public');
    const loopShort = await envOf('127.0.0.1', t(20), '');
    assert.equal(loopShort.status, 'warn', 'a short token on loopback is only a warning, as in the core');
    assert.match(loopShort.detail, /BLAST_API_TOKEN is 20 characters; use 32 or more/);
    const mapped = await envOf('::ffff:127.0.0.1', t(20), '');
    assert.equal(mapped.data!.bind, 'loopback', 'an IPv4-mapped loopback address is loopback');
    assert.equal(mapped.status, 'warn');
    const allowed = await envOf('0.0.0.0', '', '', '1');
    assert.equal(allowed.status, 'warn', 'BLAST_ALLOW_PUBLIC=1 starts, with a warning');
    assert.match(allowed.detail, /anyone who can reach the port/);
    assert.match(allowed.detail, /set BLAST_API_TOKEN \(and BLAST_ADMIN_TOKEN\) instead/);
    assert.match(allowed.detail, /answers only to loopback names, IP addresses, its HOST and BLAST_ALLOWED_HOSTS \(none listed\), which keeps DNS-rebinding web pages out but not other machines/);
    // What the warning says about the core's Host check holds: a token-less server on a non-loopback address refuses
    // a rebinding page's Host name, and answers its own address.
    const open = await startServer({ port: 0, host: '127.1', apiToken: undefined, adminToken: undefined, allowPublic: true });
    try {
      const port = (open.address() as import('node:net').AddressInfo).port;
      const get = (host: string) =>
        new Promise<number>((resolve, reject) => {
          const r = http.request({ host: '127.0.0.1', port, path: '/api/health', headers: { host } }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          r.on('error', reject);
          r.end();
        });
      assert.equal(await get(`rebind.attacker.example:${port}`), 403, 'a name it does not know');
      assert.equal(await get(`127.0.0.1:${port}`), 200, 'its address');
      assert.equal(await get(`localhost:${port}`), 200, 'a loopback name (a port published on the host loopback)');
    } finally {
      open.closeAllConnections();
      await new Promise((r) => open.close(r));
    }
  } finally {
    config.host = saved.host;
    process.env.BLAST_API_TOKEN = saved.api ?? '';
    process.env.BLAST_ADMIN_TOKEN = saved.admin ?? '';
    process.env.BLAST_ALLOW_PUBLIC = saved.allow ?? '';
  }
});

test('doctor background: a schedule whose last run left work (or failed) is a warning; finished ones are fine', async () => {
  const before = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
  assert.ok(['ok', 'skip'].includes(before.status), 'ops registers no schedule of its own; the core may (cache pruning)');
  registry.registerJob({ type: 'demo:catch-up', describe: 'test', run: async () => ({ remaining: 0 }) });
  registry.registerJob({ type: 'demo:flaky', describe: 'test', run: async () => ({}) });
  registry.registerSchedule({ id: 'demo:catch-up-every-10m', job: 'demo:catch-up', everyMs: 600_000 });
  registry.registerSchedule({ id: 'demo:flaky-hourly', job: 'demo:flaky', everyMs: 3_600_000 });
  const t = Math.floor(Date.now() / 1000);
  const put = d.prepare("INSERT INTO jobs(id, type, key, params, status, progress, log, result, error, created_at, started_at, finished_at) VALUES (?, ?, 'any', '{}', ?, '{}', '[]', ?, ?, ?, ?, ?)");
  try {
    let c = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
    assert.equal(c.status, 'ok', `nothing ran yet: ${c.detail}`);
    assert.match(c.detail, /demo:catch-up-every-10m has not run yet/);

    // The newest finished run says what is left: an older one that said more does not count.
    put.run('00000000000000b1', 'demo:catch-up', 'done', JSON.stringify({ remaining: 22_470, remainingNote: 'old' }), null, t - 1300, t - 1300, t - 1290);
    put.run('00000000000000b2', 'demo:catch-up', 'done', JSON.stringify({ remaining: 18_468, remainingNote: 'addresses not analyzed yet\u001b[31m: their code:* features are missing' }), null, t - 700, t - 700, t - 660);
    put.run('00000000000000b3', 'demo:flaky', 'failed', null, 'interrupted: server stopped (SIGTERM)', t - 100, t - 100, t - 90);
    c = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
    assert.equal(c.status, 'warn', c.detail);
    assert.match(c.detail, /demo:catch-up-every-10m: 18,468 left after its last run \(1[12] min ago\): addresses not analyzed yet \[31m: their code:\* features are missing; it runs every 10 min/);
    assert.doesNotMatch(c.detail, /\u001b/, 'no control characters from a job result');
    assert.doesNotMatch(c.detail, /demo:flaky-hourly: its last run failed/, 'a run the server stop interrupted is not a failure');
    const states = (c.data!.schedules as { id: string; remaining: number | null; lastStatus: string | null }[]).filter((x) => x.id.startsWith('demo:'));
    assert.deepEqual(states.map((x) => [x.id, x.remaining, x.lastStatus]), [
      ['demo:catch-up-every-10m', 18_468, 'done'],
      ['demo:flaky-hourly', null, 'failed'],
    ]);

    put.run('00000000000000b4', 'demo:flaky', 'failed', null, 'Blockscout answered HTTP 503', t - 50, t - 50, t - 40);
    put.run('00000000000000b5', 'demo:catch-up', 'done', JSON.stringify({ remaining: 0 }), null, t - 30, t - 30, t - 20);
    c = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
    assert.equal(c.status, 'warn');
    assert.match(c.detail, /demo:flaky-hourly: its last run failed 4\d s ago: Blockscout answered HTTP 503/);
    assert.match(c.detail, /demo:catch-up-every-10m ran 2\d s ago/, 'caught up: no longer a warning');
  } finally {
    d.prepare("DELETE FROM jobs WHERE type IN ('demo:catch-up', 'demo:flaky')").run();
  }
});

test('doctor background: a run that failed does not hide the backlog the last complete run reported', async () => {
  const { scheduleStates, unfinished } = await import('../src/features/ops/background.ts');
  registry.registerJob({ type: 'demo:backlog', describe: 'test', run: async () => ({ remaining: 0 }) });
  registry.registerSchedule({ id: 'demo:backlog-every-10m', job: 'demo:backlog', everyMs: 600_000 });
  const t = Math.floor(Date.now() / 1000);
  const put = d.prepare("INSERT INTO jobs(id, type, key, params, status, progress, log, result, error, created_at, started_at, finished_at) VALUES (?, 'demo:backlog', 'any', '{}', ?, '{}', '[]', ?, ?, ?, ?, ?)");
  try {
    // The integration check: the doctor said only "its last run failed … HTTP 429" while 22k contracts were unanalyzed.
    put.run('00000000000000d1', 'done', JSON.stringify({ remaining: 18_468, remainingNote: 'indexed contracts whose bytecode is not analyzed yet' }), null, t - 700, t - 700, t - 660);
    put.run('00000000000000d2', 'failed', null, 'rpc request on chain 1 failed: HTTP 429', t - 130, t - 130, t - 120);
    const c = byId(await doctor.runDoctor({ timeoutMs: 200 })).background;
    assert.equal(c.status, 'warn');
    assert.match(
      c.detail,
      /demo:backlog-every-10m: 18,468 left after its last complete run \(1[12] min ago\): indexed contracts whose bytecode is not analyzed yet; it runs every 10 min in the server; its newest run failed 2 min ago: rpc request on chain 1 failed: HTTP 429/,
    );
    const st = scheduleStates().find((x) => x.schedule === 'demo:backlog-every-10m')!;
    assert.deepEqual([st.remaining, st.remainingAt, st.last?.status], [18_468, t - 660, 'failed']);
    assert.ok(unfinished().some((w) => w.schedule === 'demo:backlog-every-10m' && w.remaining === 18_468), 'an export records it too (as of the run that reported it)');
  } finally {
    d.prepare("DELETE FROM jobs WHERE type = 'demo:backlog'").run();
  }
});

test('engines ranges', () => {
  assert.ok(doctor.satisfiesEngines('24.19.0', '>=24'));
  assert.ok(!doctor.satisfiesEngines('22.12.0', '>=24'));
  assert.ok(doctor.satisfiesEngines('22.12.0', '>=22.12 <25'));
  assert.ok(!doctor.satisfiesEngines('25.0.0', '>=22.12 <25'));
  assert.ok(doctor.satisfiesEngines('24.1.3', '^24.1'));
  assert.ok(doctor.satisfiesEngines('20.0.0', '^18 || ^20'));
  assert.ok(!doctor.satisfiesEngines('19.0.0', '^18 || ^20'));
});

test('CLI ops doctor: text by default, JSON with --json, exit code 1 when a check fails', async () => {
  const cmd = registry.commands().find((x) => x.name === 'ops doctor')!;
  const out = await capture(() => cmd.run({ values: {}, positionals: [] }));
  assert.match(out, /^Blast Radius doctor, /);
  assert.match(out, /FAIL {2}RPC OP Mainnet/);
  assert.match(out, /FAILED: 3 failed/);
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  const json = JSON.parse(await capture(() => cmd.run({ values: { json: true }, positionals: [] })));
  assert.equal(json.ok, false);
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
});

/* ------------------------------------------------------------------ backup */

test('backup: a consistent copy, mode 0600, sha256 printed, never overwrites', async () => {
  const file = path.join(env.dir, 'backups', 'one.sqlite');
  const r = await backupDb(file);
  assert.equal(r.file, file);
  assert.equal(r.integrity, 'ok');
  assert.equal(r.contracts, 4);
  const buf = fs.readFileSync(file);
  assert.equal(r.bytes, buf.length);
  assert.equal(r.sha256, crypto.createHash('sha256').update(buf).digest('hex'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only the owner can read a backup');

  await assert.rejects(backupDb(file), /already exists; refusing to overwrite/);
  const link = path.join(env.dir, 'backups', 'link.sqlite');
  fs.symlinkSync(path.join(env.dir, 'backups', 'elsewhere.sqlite'), link);
  await assert.rejects(backupDb(link), /refusing to overwrite/, 'a dangling symlink is not followed');
  assert.equal(fs.existsSync(path.join(env.dir, 'backups', 'elsewhere.sqlite')), false);
  await assert.rejects(backupDb(env.dbFile), /onto itself|refusing to overwrite/);
  await assert.rejects(backupDb(''), /name the backup file/);
});

test('CLI ops backup and ops export print what they wrote', async () => {
  const backup = registry.commands().find((x) => x.name === 'ops backup')!;
  const file = path.join(env.dir, 'backups', 'cli.sqlite');
  const out = await capture(() => backup.run({ values: {}, positionals: [file] }));
  const sum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.match(out, new RegExp(`backup written: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(out, new RegExp(`size: ${fs.statSync(file).size} bytes`));
  assert.match(out, new RegExp(`sha256: ${sum}`));
  assert.match(out, /integrity: ok; 4 contracts/);
  await assert.rejects(backup.run({ values: {}, positionals: [] }), /usage: ops backup <file>/);

  const exp = registry.commands().find((x) => x.name === 'ops export')!;
  const dir = path.join(env.dir, 'cli-export');
  const text = await capture(() => exp.run({ values: { format: 'csv', chain: ['ethereum,op'], table: ['contracts'], out: dir }, positionals: [] }));
  assert.match(text, /written to .*cli-export/);
  assert.match(text, /contracts\.csv\.gz +4 rows/);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.deepEqual(m.filter, { chains: [1, 10], tables: ['contracts'], include_manual: false });
  assert.match(text, /No query-derived data: it may be published\./);
  await assert.rejects(exp.run({ values: { format: 'parquet' }, positionals: [] }), /format must be jsonl or csv/);
});

async function capture(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const write = process.stdout.write;
  // Keep what the command prints (strings); pass the test runner's own (binary) messages through.
  process.stdout.write = ((s: unknown, ...rest: unknown[]) => (typeof s === 'string' ? (chunks.push(s), true) : (write as (...a: unknown[]) => boolean).call(process.stdout, s, ...rest))) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = write;
  }
  return chunks.join('');
}

test('the shipped configuration files prefer BLAST_API_TOKEN: the token-less public mode is never offered as an equal choice', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const flat = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\n# ?/g, ' ');
  const envExample = flat('.env.example');
  assert.doesNotMatch(envExample, /or BLAST_ALLOW_PUBLIC=1 to accept the risk/);
  assert.match(envExample, /needs BLAST_API_TOKEN \(32\+ random characters\): set it\. Only for a port nothing but you can reach, BLAST_ALLOW_PUBLIC=1 starts it without a token/);
  assert.match(envExample, /serves everything \(embargoed cases, jobs, writes\) to anything that reaches the port.*names it is reached by go in BLAST_ALLOWED_HOSTS/);
  assert.match(flat('Dockerfile'), /Use the token\. BLAST_ALLOW_PUBLIC=1 \(no token\) is only for a port nothing but you can reach/);
  assert.match(flat('docker-compose.yml'), /Do not use BLAST_ALLOW_PUBLIC=1 instead/);
});

test('doctor env: the switches about the outbound-fetch guard are warnings (the process-wide one is ignored outside the test runner, and says so)', async () => {
  process.env.BLAST_SAFE_FETCH_ALLOW_PRIVATE = '1';
  process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE = '1';
  try {
    const c = byId(await doctor.runDoctor({ timeoutMs: 500 }));
    assert.equal(c.env.status, 'warn', c.env.detail);
    assert.match(c.env.detail, /BLAST_SAFE_FETCH_ALLOW_PRIVATE is set but ignored outside the test runner .*; remove it \(webhooks to a local receiver: BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1\)/);
    assert.doesNotMatch(c.env.detail, /turns off the outbound-fetch guard/, 'it no longer does, outside the test runner');
    assert.match(c.env.detail, /BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1: webhooks may target loopback and LAN addresses/);
    assert.deepEqual([c.env.data!.privateFetch, c.env.data!.privateWebhooks], [true, true]);
  } finally {
    delete process.env.BLAST_SAFE_FETCH_ALLOW_PRIVATE;
    delete process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE;
  }
});
