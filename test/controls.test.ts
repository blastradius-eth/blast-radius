/**
 * controls feature: probing and classification against an in-memory chain (Multicall3 aggregate3, eth_getCode,
 * eth_getStorageAt, eth_getLogs, contracts deployed at a given block, reverts with reasons, aborted calls, dropped
 * entries, a dead RPC), the cache, the enricher, the 'control' condition, the routes, the refresh job and the CLI
 * (in a child process, served from the cache). No network: rpc(1).batch / blockNumber / block are replaced below.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, keccak256, parseAbi, toFunctionSelector, toHex, type Hex } from 'viem';
import { bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'controls', featuresDir });
after(env.cleanup);
const { d, loaded } = await bootTest(env);

const probe = await import('../src/features/controls/probe.ts');
const store = await import('../src/features/controls/store.ts');
const cond = await import('../src/features/controls/condition.ts');
const report = await import('../src/features/controls/report.ts');
const refresh = await import('../src/features/controls/refresh.ts');
const view = await import('../src/features/controls/view.ts');
const feature = await import('../src/features/controls/index.ts');
const engine = await import('../src/query/engine.ts');
const jobs = await import('../src/core/jobs.ts');
const reg = await import('../src/core/registry.ts');
const { rpc } = await import('../src/sources/rpc.ts');

/** Whether this core narrows expanded deployments (CONDITION_HOOKS has filterDeployments): the condition then filters them one by one. */
const deploymentFilters = (reg as unknown as { CONDITION_HOOKS?: string[] }).CONDITION_HOOKS?.includes('filterDeployments') ?? false;

/* ------------------------------------------------------------------ the fake chain */

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const HEAD = 20_000_002;
const NOW_TS = 1_700_000_000;
const ZERO_WORD = `0x${'0'.repeat(64)}`;
const mcAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const safeAbi = parseAbi([
  'function getOwners() view returns (address[])',
  'function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)',
  'function VERSION() view returns (string)',
]);
const roleAbi = parseAbi(['function getRoleMember(bytes32 role, uint256 index) view returns (address)']);
const roleMember = (i: bigint) => encodeFunctionData({ abi: roleAbi, functionName: 'getRoleMember', args: [ZERO_WORD as Hex, i] });

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const w = (v: bigint | number | boolean) => `0x${BigInt(v === true ? 1 : v === false ? 0 : v).toString(16).padStart(64, '0')}`;
const aw = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;

/**
 * One fake account. `calls` answers by full calldata, then by selector: a hex word, 'revert' (no reason),
 * 'revert:<reason>' (JSON-RPC code 3), 'revertmsg:<reason>' (code -32000, the reason only in the message), or 'abort'
 * (the node stops the call: "execution aborted"). `deployedAt`: no code before that block.
 */
type Fake = {
  code?: string;
  calls?: Record<string, string>;
  storage?: Record<string, string>;
  logs?: { topics: string[]; blockNumber: string; logIndex: string }[];
  answersAll?: boolean;
  failAggregate?: boolean;
  deployedAt?: number;
};
const chain = new Map<string, Fake>();
const counts = { posts: 0, requests: 0, byMethod: {} as Record<string, number> };
let latency = 0;
/** eth_calls that mention this address get "header not found" (node trouble). */
let transientFor: string | null = null;
/** Every batch post throws (the RPC is down). */
let rpcDown = false;

const S = probe.SEL;
const owned = (owner: string, extra: Record<string, string> = {}): Fake => ({ code: '0x6001', calls: { [S.owner]: aw(owner), ...extra } });
const blockOf = (tag: unknown) => (typeof tag === 'string' && tag.startsWith('0x') ? Number(BigInt(tag)) : HEAD);
const deployed = (c: Fake | undefined, block: number): c is Fake => !!c && (c.deployedAt === undefined || block >= c.deployedAt);

type Err = { code: number; message: string };
function callContract(target: string, data: string, block: number): { ok: boolean; out: string; err?: Err } {
  const c = chain.get(target.toLowerCase());
  if (!deployed(c, block) || !c.code || c.code === '0x' || c.code.startsWith('0xef0100')) return { ok: true, out: '0x' }; // no code: empty success
  if (c.answersAll) return { ok: true, out: ZERO_WORD };
  const v = c.calls?.[data.toLowerCase()] ?? c.calls?.[data.slice(0, 10).toLowerCase()];
  if (v === undefined || v === 'revert') return { ok: false, out: '0x' };
  if (v.startsWith('revert:')) return { ok: false, out: '0x', err: { code: 3, message: `execution reverted: ${v.slice(7)}` } };
  if (v.startsWith('revertmsg:')) return { ok: false, out: '0x', err: { code: -32000, message: `execution reverted: ${v.slice(10)}` } };
  if (v === 'abort') return { ok: false, out: '0x', err: { code: -32000, message: 'execution aborted (timeout = 5s)' } };
  return { ok: true, out: v };
}

function answer(req: { method: string; params: any[] }): { result?: unknown; error?: Err } {
  counts.byMethod[req.method] = (counts.byMethod[req.method] ?? 0) + 1;
  const [a, b, c] = req.params;
  switch (req.method) {
    case 'eth_getCode': {
      const f = chain.get(String(a).toLowerCase());
      return { result: deployed(f, blockOf(b)) ? (f.code ?? '0x') : '0x' };
    }
    case 'eth_getStorageAt': {
      const f = chain.get(String(a).toLowerCase());
      return { result: (deployed(f, blockOf(c)) && f.storage?.[String(b).toLowerCase()]) || ZERO_WORD };
    }
    case 'eth_getLogs': {
      const f = a as { address: string; topics: string[] };
      const logs = (chain.get(f.address.toLowerCase())?.logs ?? []).filter((l) => f.topics.every((t, i) => !t || l.topics[i] === t));
      return { result: logs };
    }
    case 'eth_call': {
      const to = String(a.to).toLowerCase();
      const block = blockOf(b);
      if (transientFor && JSON.stringify(req.params).includes(transientFor.slice(2))) return { error: { code: -32000, message: 'header not found' } };
      if (to === MULTICALL3) {
        const { args } = decodeFunctionData({ abi: mcAbi, data: a.data as Hex });
        const calls = args[0] as readonly { target: string; allowFailure: boolean; callData: Hex }[];
        if (calls.some((x) => chain.get(x.target.toLowerCase())?.failAggregate)) return { error: { code: -32000, message: 'execution reverted' } };
        const res = calls.map((x) => callContract(x.target, x.callData, block));
        // A sub-call that runs too long takes the whole aggregate with it.
        const aborted = res.find((r) => r.err && /aborted/.test(r.err.message));
        if (aborted) return { error: aborted.err };
        return { result: encodeFunctionResult({ abi: mcAbi, functionName: 'aggregate3', result: res.map((r) => ({ success: r.ok, returnData: r.out as Hex })) }) };
      }
      const r = callContract(to, a.data, block);
      return r.ok ? { result: r.out } : { error: r.err ?? { code: 3, message: 'execution reverted' } };
    }
    default:
      return { error: { code: -32601, message: `fake chain: ${req.method} not supported` } };
  }
}

const pool = rpc(1);
pool.batch = async (reqs) => {
  counts.posts++;
  counts.requests += reqs.length;
  if (latency) await new Promise((r) => setTimeout(r, latency));
  if (rpcDown) throw Object.assign(new Error('rpc request on chain 1 failed: HTTP 503'), { status: 502 });
  return reqs.map((r) => answer(r as { method: string; params: any[] }));
};
pool.blockNumber = async () => HEAD;
pool.block = async (tag) => {
  if (tag !== 'latest' && tag > HEAD) throw new Error(`chain 1: block ${tag} not found`);
  return { number: tag === 'latest' ? HEAD : tag, timestamp: NOW_TS - (tag === 'latest' ? 0 : (HEAD - tag) * 12) };
};

const resetCounts = () => {
  counts.posts = 0;
  counts.requests = 0;
  counts.byMethod = {};
};

/* ------------------------------------------------------------------ the scenario */

const EOA_A = A(0xa1);
const EOA_B = A(0xa2);
const EOA_C = A(0xa3);
const EOA_D = A(0xa4);
const EOA_E = A(0xa5);
const SAFE = A(0x5a1);
const SAFE2 = A(0x5a2);
const TL = A(0x7101);
const COMP = A(0x7102);
const PROXY_ADMIN = A(0x9a1);
const BEACON = A(0x9b1);
const IMPL = A(0x9c1);
const DELEG = A(0x77);
const FACTORY = A(0xfac);
const CURVE_PROXY = A(0xc0);

/** Matched by the test query (verified, named Pool_*, tagged vy:nonreentrant), plus their clones. */
const T = {
  eoa: A(0x1001),
  safe: A(0x1002),
  timelock: A(0x1003),
  compound: A(0x1004),
  renounced: A(0x1005),
  none: A(0x1006),
  paused: A(0x1007),
  curveDead: A(0x1008),
  curveLive: A(0x1009),
  proxy: A(0x100a),
  uups: A(0x100b),
  beacon: A(0x100c),
  delegated: A(0x100d),
  canary: A(0x100e),
  clone: A(0x100f),
  pending: A(0x1010),
  aggFail: A(0x1011),
  curvePool: A(0x1012),
  notIndexed: A(0x1013),
  eoaTarget: A(0x1014),
  clone2: A(0x1015),
  killedClone: A(0x1016),
};
/** Indexed, but outside the test query (named Extra_*). */
const U = {
  gauge: A(0x2001),
  switchOnly: A(0x2002),
  ac: A(0x2003),
  ac2: A(0x2004),
  acRenounced: A(0x2005),
  acPlain: A(0x2006),
  zos: A(0x2007),
  late: A(0x2008),
  reverts: A(0x2009),
  slow: A(0x200a),
};

const safeOwners = [A(0xb1), A(0xb2), A(0xb3), A(0xb4), A(0xb5)];
const safe2Owners = [A(0xc1), A(0xc2), A(0xc3), A(0xc4), A(0xc5), A(0xc6), A(0xc7)];
const safeFake = (threshold: number, owners: string[], modules: string[] = []): Fake => ({
  code: '0x6002',
  calls: {
    [S.getThreshold]: w(threshold),
    [S.getOwners]: encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: owners as Hex[] }),
    [S.VERSION]: encodeFunctionResult({ abi: safeAbi, functionName: 'VERSION', result: '1.3.0' }),
    [S.getModulesPaginated]: encodeFunctionResult({ abi: safeAbi, functionName: 'getModulesPaginated', result: [modules as Hex[], A(1) as Hex] }),
  },
});
const log = (topic: string, account: string, block: number, index = 0) => ({ topics: [topic, probe.TOPICS.proposerRole, aw(account), aw(EOA_A)], blockNumber: toHex(block), logIndex: toHex(index) });
/** AccessControl: getRoleAdmin(0) answers; with a count, getRoleMemberCount(0) and getRoleMember(0, i) do too. */
const acFake = (count: number | null, members: string[] = []): Fake => ({
  code: '0x6007',
  calls: {
    [S.getRoleAdmin]: ZERO_WORD,
    ...(count === null ? {} : { [S.getRoleMemberCount]: w(count) }),
    ...Object.fromEntries(members.map((m, i) => [roleMember(BigInt(i)), aw(m)])),
  },
});

function buildChain() {
  chain.clear();
  chain.set(SAFE, safeFake(3, safeOwners));
  chain.set(SAFE2, safeFake(4, safe2Owners, [A(0xd1)]));
  chain.set(TL, {
    code: '0x6003',
    calls: { [S.getMinDelay]: w(172800) },
    logs: [log(probe.TOPICS.roleGranted, SAFE2, 100), log(probe.TOPICS.roleGranted, EOA_B, 100, 1), log(probe.TOPICS.roleRevoked, EOA_B, 200)],
  });
  chain.set(COMP, { code: '0x6004', calls: { [S.delay]: w(86400), [S.GRACE_PERIOD]: w(1209600), [S.admin]: aw(EOA_C) } });
  chain.set(PROXY_ADMIN, owned(EOA_D));
  chain.set(BEACON, owned(SAFE));
  chain.set(DELEG, { code: `0xef0100${'ab'.repeat(20)}` });
  chain.set(FACTORY, { code: '0x6005', calls: { [S.admin]: aw(CURVE_PROXY) } });
  chain.set(CURVE_PROXY, { code: '0x6006', calls: { [S.ownership_admin]: aw(TL), [S.emergency_admin]: aw(SAFE), [S.parameter_admin]: aw(EOA_E) } });

  chain.set(T.eoa, owned(EOA_A));
  chain.set(T.safe, owned(SAFE));
  chain.set(T.timelock, owned(TL));
  chain.set(T.compound, { code: '0x6001', calls: { [S.admin]: aw(COMP) } });
  chain.set(T.renounced, owned(probe.ZERO));
  chain.set(T.none, { code: '0x6001', calls: {} });
  chain.set(T.paused, owned(EOA_A, { [S.paused]: w(true) }));
  chain.set(T.curveDead, owned(EOA_A, { [S.is_killed]: w(false), [S.kill_deadline]: w(NOW_TS - 86400) }));
  chain.set(T.curveLive, owned(EOA_A, { [S.is_killed]: w(true), [S.kill_deadline]: w(NOW_TS + 86400 * 30) }));
  chain.set(T.proxy, { code: '0x6001', calls: {}, storage: { [probe.SLOTS.impl]: aw(IMPL), [probe.SLOTS.admin]: aw(PROXY_ADMIN) } });
  chain.set(T.uups, { code: '0x6001', calls: { [S.owner]: aw(EOA_A), [S.paused]: w(false) }, storage: { [probe.SLOTS.impl]: aw(IMPL) } });
  chain.set(T.beacon, { code: '0x6001', calls: {}, storage: { [probe.SLOTS.beacon]: aw(BEACON) } });
  chain.set(T.delegated, owned(DELEG));
  chain.set(T.canary, { code: '0x6001', answersAll: true });
  chain.set(T.clone, { code: '0x363d3d37', calls: {} });
  chain.set(T.pending, owned(EOA_A, { [S.pendingOwner]: aw(EOA_B) }));
  chain.set(T.aggFail, { ...owned(EOA_A), failAggregate: true });
  chain.set(T.curvePool, owned(CURVE_PROXY, { [S.future_owner]: aw(probe.ZERO), [S.is_killed]: w(false) }));
  chain.set(T.notIndexed, owned(SAFE));
  chain.set(T.clone2, { ...owned(SAFE), code: '0x363d3d37' }); // a clone of T.eoa whose own storage names a Safe
  chain.set(T.killedClone, { code: '0x363d3d37', calls: { [S.is_killed]: w(true) } }); // a Curve-style factory pool: kill switch, no admin getter

  // A Curve gauge: no admin getter, a kill switch, and factory() naming its factory (the index does not know who deployed it).
  chain.set(U.gauge, { code: '0x6008', calls: { [S.is_killed]: w(false), [S.factory]: aw(FACTORY) } });
  chain.set(U.switchOnly, { code: '0x6009', calls: { [S.is_killed]: w(false) } });
  chain.set(U.ac, acFake(1, [EOA_A]));
  chain.set(U.ac2, acFake(2, [EOA_A, SAFE]));
  chain.set(U.acRenounced, acFake(0));
  chain.set(U.acPlain, acFake(null));
  chain.set(U.zos, { code: '0x6001', calls: { [S.owner]: aw(EOA_A) }, storage: { [probe.SLOTS.zosImpl]: aw(IMPL), [probe.SLOTS.zosAdmin]: aw(EOA_B) } });
  chain.set(U.late, { ...owned(EOA_A), deployedAt: 19_500_000 });
  chain.set(U.reverts, owned(EOA_A, { [S.owner]: 'revert:Max supply exceeded', [S.getOwner]: aw(EOA_A), [S.paused]: 'revertmsg:oracle timeout' }));
  chain.set(U.slow, { code: '0x600a', calls: { [S.canary]: 'abort', [S.owner]: aw(EOA_A) } });
}
buildChain();

const indexed = Object.entries(T).filter(([k]) => k !== 'notIndexed' && k !== 'eoaTarget');
for (const [k, addr] of indexed) {
  const isClone = k === 'clone' || k === 'clone2' || k === 'killedClone';
  const proxyKind = k === 'proxy' || k === 'uups' ? 'eip1967' : k === 'beacon' ? 'beacon' : isClone ? 'eip1167' : undefined;
  seedContract(d, {
    chain: 1,
    address: addr,
    name: isClone ? '' : `Pool_${k}`,
    status: isClone ? 'clone' : 'fetched',
    verified: isClone ? 0 : 1,
    version: '0.3.0',
    code: `H_${k}`,
    sources: `S_${k}`,
    proxyKind,
    implementation: k === 'clone' || k === 'killedClone' ? T.none : k === 'clone2' ? T.eoa : proxyKind ? IMPL : undefined,
  });
}
for (const [k, addr] of Object.entries(U))
  seedContract(d, { chain: 1, address: addr, name: `Extra_${k}`, version: '0.3.1', code: `X_${k}`, proxyKind: k === 'zos' ? 'zos' : undefined, implementation: k === 'zos' ? IMPL : undefined });
d.prepare('UPDATE contracts SET code_size = 100 WHERE chain_id = 1').run();
for (const c of [T.clone, T.killedClone]) d.prepare('INSERT INTO deployments(chain_id, child, factory, block) VALUES (1, ?, ?, 1)').run(c, FACTORY);
seedContract(d, { chain: 1, address: CURVE_PROXY, name: 'PoolProxy', version: '0.2.7' });
d.prepare("INSERT INTO features(chain_id, address, feature) SELECT 1, address, 'vy:nonreentrant' FROM contracts WHERE name LIKE 'Pool_%'").run();

beforeEach(() => {
  buildChain();
  latency = 0;
  transientFor = null;
  rpcDown = false;
  resetCounts();
  d.exec('DELETE FROM controls_cache');
});

const probeOne = async (addr: string, block: number | 'latest' = 'latest') => (await probe.probeMany(1, [addr], block)).get(addr)!;
const cacheRows = () => (d.prepare('SELECT COUNT(*) n FROM controls_cache').get() as { n: number }).n;

/* ------------------------------------------------------------------ tests: constants and helpers */

test('the feature loads and registers its parts', () => {
  const f = loaded.find((x) => x.name === 'controls');
  assert.ok(f?.ok, f?.error);
  assert.equal(f.registered.resultEnrichers, 1);
  assert.equal(f.registered.conditions, 1);
  assert.equal(f.registered.routes, 3);
  assert.equal(f.registered.jobs, 1);
  assert.equal(f.registered.commands, 2);
  assert.equal(f.registered.migrations, 2);
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'controls_cache'").get());
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'controls_cache_age'").get(), 'index for the prune lookup');
  assert.ok((d.prepare('PRAGMA table_info(controls_cache)').all() as { name: string }[]).some((c) => c.name === 'version'), 'migration 161 adds the probe version');
  for (const r of reg.routes().filter((x) => reg.ownerOf(x) === 'feature:controls')) assert.ok(r.describe, `${r.method} ${r.path.source} has a describe`);
});

test('selectors, slots and topics match their signatures', () => {
  const sigs: Record<string, string> = {
    canary: 'blastRadiusCanary()',
    owner: 'owner()',
    getOwner: 'getOwner()',
    admin: 'admin()',
    pendingOwner: 'pendingOwner()',
    future_owner: 'future_owner()',
    future_admin: 'future_admin()',
    paused: 'paused()',
    isPaused: 'isPaused()',
    is_killed: 'is_killed()',
    kill_deadline: 'kill_deadline()',
    factory: 'factory()',
    getRoleAdmin: 'getRoleAdmin(bytes32)',
    getRoleMemberCount: 'getRoleMemberCount(bytes32)',
    getRoleMember: 'getRoleMember(bytes32,uint256)',
    getThreshold: 'getThreshold()',
    getOwners: 'getOwners()',
    VERSION: 'VERSION()',
    getModulesPaginated: 'getModulesPaginated(address,uint256)',
    getMinDelay: 'getMinDelay()',
    delay: 'delay()',
    GRACE_PERIOD: 'GRACE_PERIOD()',
    ownership_admin: 'ownership_admin()',
    emergency_admin: 'emergency_admin()',
    parameter_admin: 'parameter_admin()',
  };
  assert.deepEqual(Object.keys(probe.SEL).sort(), Object.keys(sigs).sort());
  for (const [k, sig] of Object.entries(sigs)) assert.equal((probe.SEL as Record<string, string>)[k], toFunctionSelector(sig), sig);
  const minus1 = (s: string) => toHex(BigInt(keccak256(toHex(s))) - 1n, { size: 32 });
  assert.equal(probe.SLOTS.impl, minus1('eip1967.proxy.implementation'));
  assert.equal(probe.SLOTS.admin, minus1('eip1967.proxy.admin'));
  assert.equal(probe.SLOTS.beacon, minus1('eip1967.proxy.beacon'));
  assert.equal(probe.SLOTS.zosAdmin, keccak256(toHex('org.zeppelinos.proxy.admin')));
  assert.equal(probe.SLOTS.zosImpl, keccak256(toHex('org.zeppelinos.proxy.implementation')));
  assert.equal(probe.TOPICS.roleGranted, keccak256(toHex('RoleGranted(bytes32,address,address)')));
  assert.equal(probe.TOPICS.roleRevoked, keccak256(toHex('RoleRevoked(bytes32,address,address)')));
  assert.equal(probe.TOPICS.proposerRole, keccak256(toHex('PROPOSER_ROLE')));
});

test('word decoders accept exactly one word of the right shape; names lose control characters', () => {
  assert.equal(probe.wordAddress(aw(EOA_A)), EOA_A);
  assert.equal(probe.wordAddress(w(1n << 160n)), null, 'not an address: high bits set');
  assert.equal(probe.wordAddress('0x'), null);
  assert.equal(probe.wordAddress(`${aw(EOA_A)}00`), null, 'more than one word');
  assert.equal(probe.wordBool(w(1)), true);
  assert.equal(probe.wordBool(w(0)), false);
  assert.equal(probe.wordBool(w(2)), null);
  assert.equal(probe.slotAddress(ZERO_WORD), null);
  assert.equal(probe.slotAddress(aw(IMPL)), IMPL);
  assert.equal(probe.fmtDelay(172800), '48h');
  assert.equal(probe.fmtDelay(7 * 86400), '7d');
  assert.equal(probe.fmtDelay(1800), '30m');
  assert.equal(probe.fmtDelay(30), '30s');
  assert.equal(probe.fmtDelay(4.5 * 86400), '4.5d');
  assert.equal(probe.plainText('\x1b[31mRED\x1b]8;;https://evil.example\x07 Pool‮\u009b'), '[31mRED]8;;https://evil.example Pool');
});

test('failureOf: reverts (whatever their reason says) are answers; node trouble and aborted calls are not', () => {
  assert.equal(probe.failureOf({ result: '0x' }), null);
  assert.equal(probe.failureOf({ error: { code: 3, message: 'execution reverted: Max supply exceeded' } }), 'revert');
  assert.equal(probe.failureOf({ error: { code: -32000, message: 'execution reverted: oracle timeout' } }), 'revert');
  assert.equal(probe.failureOf({ error: { code: -32000, message: 'invalid opcode: INVALID' } }), 'revert');
  assert.equal(probe.failureOf({ error: { code: -32000, message: 'out of gas' } }), 'revert');
  assert.equal(probe.failureOf({ error: { code: -32000, message: 'execution aborted (timeout = 5s)' } }), 'aborted');
  assert.equal(probe.failureOf({ error: { code: -32000, message: 'header not found' } }), 'node');
  assert.equal(probe.failureOf({ error: { code: -1, message: 'missing response' } }), 'node');
  assert.equal(probe.failureOf({ error: { code: -32005, message: 'project ID request rate exceeded' } }), 'node');
  assert.equal(probe.failureOf(undefined), 'node');
});

test('route and budget parameters', () => {
  assert.equal(feature.blockParam(null), 'latest');
  assert.equal(feature.blockParam('latest'), 'latest');
  assert.equal(feature.blockParam('17802130'), 17_802_130);
  assert.throws(() => feature.blockParam('0'), /block must be/);
  assert.throws(() => feature.blockParam('1e9'), /block must be/);
  assert.throws(() => feature.blockParam('-5'), /block must be/);
  assert.equal(feature.enrichBudgetMs(), 15_000);
  process.env.BLAST_CONTROLS_ENRICH_MS = '30000';
  assert.equal(feature.enrichBudgetMs(), 15_000, 'capped below the core 20 s enricher timeout');
  process.env.BLAST_CONTROLS_ENRICH_MS = '5000';
  assert.equal(feature.enrichBudgetMs(), 5000);
  delete process.env.BLAST_CONTROLS_ENRICH_MS;
  assert.equal(cond.conditionBudgetMs(), 15_000);
});

/* ------------------------------------------------------------------ tests: probing */

test('EOA owner, Safe owner, renounced owner, nothing found', async () => {
  const got = await probe.probeMany(1, [T.eoa, T.safe, T.renounced, T.none], 'latest');
  const eoa = got.get(T.eoa)!;
  assert.equal(eoa.summary, 'EOA owner');
  assert.equal(eoa.ownerKind, 'eoa');
  assert.deepEqual({ address: eoa.owner!.address, kind: eoa.owner!.kind, role: eoa.owner!.role }, { address: EOA_A, kind: 'eoa', role: 'owner()' });
  assert.equal(eoa.asOfBlock, HEAD - 2, 'latest reads at head - 2');
  assert.equal(eoa.latest, true);
  assert.equal(eoa.accessControl, null);

  const safe = got.get(T.safe)!;
  assert.equal(safe.summary, 'Safe 3/5');
  assert.equal(safe.ownerKind, 'safe');
  assert.equal(safe.owner!.threshold, 3);
  assert.deepEqual(safe.owner!.owners, safeOwners);
  assert.equal(safe.owner!.version, '1.3.0');

  const ren = got.get(T.renounced)!;
  assert.equal(ren.summary, 'Renounced');
  assert.equal(ren.ownerKind, 'renounced');
  assert.equal(ren.owner!.kind, 'renounced');

  const none = got.get(T.none)!;
  assert.equal(none.summary, 'No admin functions found');
  assert.equal(none.ownerKind, 'none');
  assert.equal(none.paused, null);
  assert.equal(none.pausable, false);
  assert.equal(none.upgradeable, false);
});

test('timelock -> Safe through PROPOSER_ROLE logs (a revoked proposer is dropped), Compound timelock -> admin', async () => {
  const got = await probe.probeMany(1, [T.timelock, T.compound], 'latest');
  const tl = got.get(T.timelock)!;
  assert.equal(tl.summary, 'Timelock 48h -> Safe 4/7');
  assert.equal(tl.ownerKind, 'timelock');
  assert.equal(tl.owner!.delaySec, 172800);
  assert.equal(tl.owner!.timelock, 'openzeppelin');
  assert.deepEqual(
    tl.owner!.controllers!.map((c) => [c.address, c.role, c.kind]),
    [[SAFE2, 'PROPOSER_ROLE', 'safe']],
  );
  assert.equal(tl.owner!.controllers![0].controllers, undefined, 'two levels at most');
  assert.ok(tl.notes.some((n) => /module/.test(n)) === false, 'module notes only for direct Safe controllers');

  const comp = got.get(T.compound)!;
  assert.equal(comp.summary, 'Timelock 24h -> EOA');
  assert.equal(comp.admin!.timelock, 'compound');
  assert.equal(comp.admin!.controllers![0].address, EOA_C);
  assert.equal(counts.byMethod.eth_getLogs, 2, 'one RoleGranted and one RoleRevoked query per OpenZeppelin timelock');
});

test('pause and kill state, and a Curve kill window that has closed', async () => {
  const got = await probe.probeMany(1, [T.paused, T.curveDead, T.curveLive], 'latest');
  const p = got.get(T.paused)!;
  assert.equal(p.paused, true);
  assert.equal(p.pausable, true);
  assert.ok(p.notes.some((n) => /paused right now/.test(n)));
  const dead = got.get(T.curveDead)!;
  assert.equal(dead.killed, false);
  assert.equal(dead.killable, false, 'kill_deadline passed: kill_me() no longer works');
  assert.ok(dead.notes.some((n) => /kill window closed/.test(n)));
  const live = got.get(T.curveLive)!;
  assert.equal(live.killed, true);
  assert.equal(live.killable, true);
  assert.ok(live.notes.some((n) => /can be called until/.test(n)));
});

test('proxies: EIP-1967 admin (ProxyAdmin -> EOA), UUPS, beacon -> Safe; clones are not upgradeable', async () => {
  const got = await probe.probeMany(1, [T.proxy, T.uups, T.beacon, T.clone], 'latest');
  const px = got.get(T.proxy)!;
  assert.equal(px.upgradeable, true);
  assert.equal(px.proxy?.implementation, IMPL);
  assert.equal(px.proxyAdmin?.address, PROXY_ADMIN);
  assert.equal(px.proxyAdmin?.label, 'ProxyAdmin');
  assert.equal(px.proxyAdmin?.controllers?.[0].address, EOA_D);
  assert.match(px.summary, /^ProxyAdmin 0x0000…09a1 -> EOA$/);
  assert.equal(px.ownerKind, 'contract');

  const uups = got.get(T.uups)!;
  assert.equal(uups.summary, 'EOA owner · upgradeable');
  assert.equal(uups.paused, false);
  assert.ok(uups.notes.some((n) => /UUPS/.test(n)));

  const bc = got.get(T.beacon)!;
  assert.equal(bc.proxy?.kind, 'beacon');
  assert.equal(bc.proxyAdmin?.label, 'Beacon');
  assert.match(bc.summary, /^Beacon 0x0000…09b1 -> Safe 3\/5$/);

  const clone = got.get(T.clone)!;
  assert.equal(clone.upgradeable, false);
  assert.equal(clone.proxy?.kind, 'eip1167');
  assert.equal(counts.byMethod.eth_getStorageAt, 3 * 5, 'slots read only for the three upgradeable proxies');
});

test('an owner and a different upgrade key are both named, even when both are EOAs', async () => {
  const z = await probeOne(U.zos);
  assert.equal(z.owner?.address, EOA_A);
  assert.equal(z.proxyAdmin?.address, EOA_B);
  assert.equal(z.proxyAdmin?.role, 'ZeppelinOS admin slot');
  assert.equal(z.summary, 'EOA owner · upgrades: EOA', 'two different keys: the upgrade one is not hidden');
  const facts = { owner: z.owner, admin: null, proxyAdmin: { ...z.proxyAdmin!, address: EOA_A }, factoryAdmin: null, pausable: false, killable: false, paused: null, killed: null, upgradeable: true };
  assert.equal(probe.summarize(facts).summary, 'EOA owner', 'the same key owns and upgrades it');
});

test('a clone with no admin of its own reports its factory admin, followed two levels', async () => {
  const c = await probeOne(T.clone);
  assert.equal(c.summary, 'No admin functions found');
  assert.equal(c.factoryAdmin?.address, CURVE_PROXY);
  assert.match(c.factoryAdmin!.role, /admin\(\) of factory/);
  assert.equal(c.factoryAdmin!.name, 'PoolProxy', 'verified name from the index');
  assert.equal(c.factoryAdmin!.indexed, true, 'the index knows it: the app can open it');
  const roles = Object.fromEntries(c.factoryAdmin!.controllers!.map((x) => [x.role, x]));
  assert.equal(roles['ownership_admin()'].kind, 'timelock');
  assert.equal(roles['emergency_admin()'].kind, 'safe');
  assert.equal(roles['parameter_admin()'].kind, 'eoa');
  assert.equal(roles['parameter_admin()'].indexed, undefined, 'an EOA the index does not know');
  assert.ok(c.notes.some((n) => /the factory that deployed it \(0x0000…0fac\) is run by PoolProxy/.test(n)), JSON.stringify(c.notes));
});

test('a factory clone with a kill switch and no admin getter is run by the factory admin', async () => {
  const c = await probeOne(T.killedClone);
  assert.equal(c.killed, true);
  assert.equal(c.summary, 'PoolProxy -> Timelock 48h (factory admin)');
  assert.equal(c.ownerKind, 'contract');
  assert.equal(probe.effectiveController(c)?.address, CURVE_PROXY);
  assert.ok(c.notes.some((n) => /likely caller/.test(n)));
  const plain = await probeOne(T.clone);
  assert.equal(probe.effectiveController(plain), null, 'no switch: the factory admin is reported, not taken as the controller');
});

test('a gauge names its factory through factory(): its kill switch is held by that factory admin', async () => {
  resetCounts();
  const g = await probeOne(U.gauge);
  assert.equal(g.killable, true);
  assert.equal(g.factoryAdmin?.address, CURVE_PROXY, 'read from the factory its factory() getter names');
  assert.equal(g.summary, 'PoolProxy -> Timelock 48h (factory admin)');
  assert.equal(g.ownerKind, 'contract');
  assert.ok(g.notes.some((n) => /the admin of the factory its factory\(\) getter names \(0x0000…0fac\), PoolProxy, is the likely caller/.test(n)), JSON.stringify(g.notes));
  assert.equal(probe.effectiveController(g)?.address, CURVE_PROXY);
});

test('a switch nobody was found to hold is "holder unknown", never "No admin functions found"', async () => {
  const s = await probeOne(U.switchOnly);
  assert.equal(s.killable, true);
  assert.equal(s.factoryAdmin, null);
  assert.equal(s.summary, 'Kill switch, holder unknown');
  assert.equal(s.ownerKind, 'unknown');
  assert.ok(s.notes.some((n) => /who can use it was not identified/.test(n)));
  assert.equal(probe.summarize({ owner: null, admin: null, proxyAdmin: null, factoryAdmin: null, pausable: true, killable: false, paused: false, killed: null, upgradeable: false }).summary, 'Pause switch, holder unknown');
});

test('AccessControl: DEFAULT_ADMIN_ROLE holders control it; a count of 0 is renounced; unlisted holders are unknown', async () => {
  const got = await probe.probeMany(1, [U.ac, U.ac2, U.acRenounced, U.acPlain], 'latest');
  const ac = got.get(U.ac)!;
  assert.deepEqual(ac.accessControl?.count, 1);
  assert.deepEqual(
    ac.accessControl?.admins.map((x) => [x.address, x.kind, x.role]),
    [[EOA_A, 'eoa', 'DEFAULT_ADMIN_ROLE']],
  );
  assert.equal(ac.summary, 'EOA role admin');
  assert.equal(ac.ownerKind, 'eoa');
  assert.equal(probe.effectiveController(ac)?.address, EOA_A);

  const ac2 = got.get(U.ac2)!;
  assert.deepEqual(
    ac2.accessControl?.admins.map((x) => x.kind),
    ['eoa', 'safe'],
  );
  assert.equal(ac2.summary, 'EOA role admin (+1 more)');

  const ren = got.get(U.acRenounced)!;
  assert.equal(ren.summary, 'Admin role renounced');
  assert.equal(ren.ownerKind, 'renounced');
  assert.ok(ren.notes.some((n) => /No address holds DEFAULT_ADMIN_ROLE/.test(n)));

  const plain = got.get(U.acPlain)!;
  assert.equal(plain.accessControl?.count, null);
  assert.equal(plain.summary, 'AccessControl roles (holders not listed)');
  assert.equal(plain.ownerKind, 'unknown');
});

test('a Curve pool owned by a proxy contract: the chain names its admins', async () => {
  const c = await probeOne(T.curvePool);
  assert.equal(c.ownerKind, 'contract');
  assert.equal(c.summary, 'PoolProxy -> Timelock 48h');
  assert.equal(c.pendingOwner, null, 'future_owner() of zero is not a pending transfer');
  assert.equal(c.killable, true, 'is_killed() without a deadline');
});

test('EIP-7702 delegated owner, pending owner, and a contract that answers everything', async () => {
  const got = await probe.probeMany(1, [T.delegated, T.pending, T.canary], 'latest');
  const dl = got.get(T.delegated)!;
  assert.equal(dl.owner?.kind, 'eoa');
  assert.equal(dl.owner?.delegate, `0x${'ab'.repeat(20)}`);
  assert.equal(dl.summary, 'EOA (7702) owner');
  assert.ok(dl.notes.some((n) => /EIP-7702/.test(n)));
  const pd = got.get(T.pending)!;
  assert.equal(pd.pendingOwner?.address, EOA_B);
  assert.equal(pd.pendingOwner?.role, 'pendingOwner()');
  assert.ok(pd.notes.some((n) => /Ownership transfer pending/.test(n)));
  const cn = got.get(T.canary)!;
  assert.equal(cn.owner, null, 'getters of a catch-all contract are not trusted');
  assert.equal(cn.summary, 'No admin functions found');
  assert.ok(cn.notes.some((n) => /does not have/.test(n)));
});

test('addresses the index does not know: code is read; an EOA target is not a contract', async () => {
  const got = await probe.probeMany(1, [T.notIndexed, T.eoaTarget], 'latest');
  assert.equal(got.get(T.notIndexed)!.summary, 'Safe 3/5');
  assert.equal(got.get(T.eoaTarget)!.summary, 'Not a contract');
  assert.equal(counts.byMethod.eth_getCode, 3, 'two targets plus the Safe controller');
});

test('a past block before the contract was deployed: "Not deployed at this block", and that is what is cached', async () => {
  const before = await store.getControls(1, [U.late], 19_000_000);
  const c = before.controls.get(U.late)!;
  assert.equal(c.summary, 'Not deployed at this block');
  assert.equal(c.ownerKind, 'none');
  assert.ok(c.notes.some((n) => /not deployed yet/.test(n)));
  assert.equal(counts.byMethod.eth_getCode, 1, 'at a past block the code of an indexed contract is read too');
  assert.equal((await store.getControls(1, [U.late], 19_000_000)).controls.get(U.late)!.summary, 'Not deployed at this block', 'served from the cache');
  assert.equal((await store.getControls(1, [U.late], 19_600_000)).controls.get(U.late)!.summary, 'EOA owner', 'deployed by then');
  resetCounts();
  assert.equal((await probeOne(U.late)).summary, 'EOA owner');
  assert.equal(counts.byMethod.eth_getCode, 1, 'at latest the index vouches for its code: only its EOA owner is read');
});

test('one aggregate3 per contract, JSON-RPC batched; a reverting aggregate falls back to plain calls for that contract only', async () => {
  const all = [T.eoa, T.safe, T.aggFail];
  const got = await probe.probeMany(1, all, 'latest');
  assert.equal(got.get(T.aggFail)!.summary, 'EOA owner', 'answered through plain eth_calls');
  assert.equal(got.get(T.eoa)!.summary, 'EOA owner');
  // 3 target aggregates + one plain call per getter for aggFail + controller round (getCode x2, 1 aggregate for the Safe)
  assert.equal(counts.byMethod.eth_call, 3 + probe.TARGET_CALLS + 1);
});

test('before Multicall3 existed every getter is a plain eth_call', async () => {
  const c = await probeOne(T.eoa, 10_000_000);
  assert.equal(c.summary, 'EOA owner');
  assert.equal(c.asOfBlock, 10_000_000);
  assert.equal(c.latest, false);
  assert.ok(counts.byMethod.eth_call >= probe.TARGET_CALLS);
});

test('revert reasons are answers: never retried, never failing the other contracts (plain calls and aggregates)', async () => {
  const stats = probe.newStats();
  // Before Multicall3: plain eth_calls, one of them reverting with a reason that mentions "exceeded", one with "timeout".
  const old = await probe.probeMany(1, [U.reverts, T.eoa, T.safe], 10_000_000, { stats });
  assert.equal(stats.retries, 0, 'a revert is not node trouble');
  assert.ok([...old.values()].every((c) => !c.error));
  const r = old.get(U.reverts)!;
  assert.equal(r.owner?.role, 'getOwner()', 'owner() reverted, getOwner() answered');
  assert.equal(r.paused, null, 'paused() reverted');
  assert.equal(old.get(T.safe)!.summary, 'Safe 3/5');
  // At latest, with this contract's own aggregate reverting too: plain calls for it alone.
  chain.get(U.reverts)!.failAggregate = true;
  const now = await probe.probeMany(1, [U.reverts, T.eoa], 'latest', { stats });
  assert.equal(stats.retries, 0);
  assert.equal(now.get(U.reverts)!.summary, 'EOA owner');
  assert.equal(now.get(T.eoa)!.summary, 'EOA owner');
});

test('a contract whose reads get no answer fails alone: Controls.error, not cached; later waves still run', async () => {
  const many = Array.from({ length: store.WAVE * 2 + 50 }, (_, i) => A(0x60000 + i));
  for (const a of many) chain.set(a, owned(EOA_A));
  const bad = many[5];
  transientFor = bad;
  const direct = await probe.probeMany(1, [bad, T.eoa], 'latest');
  assert.match(direct.get(bad)!.error ?? '', /header not found/);
  assert.equal(direct.get(bad)!.summary, 'Could not be read');
  assert.equal(direct.get(T.eoa)!.summary, 'EOA owner', 'its neighbour in the same batch is read');
  const got = await store.getControls(1, many, 'latest');
  assert.equal(got.controls.size, many.length - 1, 'every other contract, in all three waves');
  assert.deepEqual([...got.failed.keys()], [bad]);
  assert.deepEqual(got.missing, [bad]);
  assert.match(got.error ?? '', /header not found/);
  assert.equal(got.stopped, null);
  assert.equal(cacheRows(), many.length - 1, 'the failure is not cached');
  assert.ok(got.stats.retries >= 3, 'node trouble is retried first');
});

test('a call the node aborts fails its contract without retries; a dead RPC stops after one wave', async () => {
  const stats = probe.newStats();
  const got = await probe.probeMany(1, [U.slow, T.eoa], 'latest', { stats });
  assert.match(got.get(U.slow)!.error ?? '', /aborted/);
  assert.equal(got.get(T.eoa)!.summary, 'EOA owner');
  assert.equal(stats.retries, 0, 'an aborted call is not retried');

  const many = Array.from({ length: store.WAVE + 20 }, (_, i) => A(0x70000 + i));
  rpcDown = true;
  const down = await store.getControls(1, many, 'latest');
  assert.equal(down.controls.size, 0);
  assert.equal(down.missing.length, many.length);
  assert.equal(down.failed.size, store.WAVE, 'the first wave failed, contract by contract');
  assert.equal(down.stopped, 'rpc', 'the second wave was not tried');
  assert.match(down.error ?? '', /RPC post failed/);
  assert.equal(down.stats.retries, 0, 'a post the pool already retried is not sent again');
});

test('node trouble on a controller fails the contracts it controls (nothing half-read is cached)', async () => {
  transientFor = SAFE; // the Safe's own aggregate gets no answer
  const got = await store.getControls(1, [T.safe, T.eoa], 'latest');
  assert.match(got.failed.get(T.safe) ?? '', new RegExp(`its controller ${SAFE} could not be read`));
  assert.equal(got.controls.get(T.eoa)!.summary, 'EOA owner');
  assert.equal(cacheRows(), 1);
});

test('summaries: chain text, effective controller, upgrade authority', () => {
  const base = { pendingOwner: null, factoryAdmin: null, paused: null, killed: null, pausable: false, killable: false };
  const eoa = (role = 'owner()') => ({ address: EOA_A, kind: 'eoa' as const, role });
  const safe = { address: SAFE, kind: 'safe' as const, role: 'EIP-1967 admin slot', threshold: 2, ownersTotal: 3 };
  assert.deepEqual(probe.summarize({ ...base, owner: eoa(), admin: null, proxyAdmin: safe, upgradeable: true }), { summary: 'EOA owner · upgrades: Safe 2/3', ownerKind: 'eoa' });
  assert.deepEqual(probe.summarize({ ...base, owner: { address: probe.ZERO, kind: 'renounced', role: 'owner()' }, admin: null, proxyAdmin: safe, upgradeable: true }), {
    summary: 'Safe 2/3',
    ownerKind: 'safe',
  });
  assert.deepEqual(probe.summarize({ ...base, owner: null, admin: eoa('admin()'), proxyAdmin: null, upgradeable: false }), { summary: 'EOA admin', ownerKind: 'eoa' });
  assert.deepEqual(probe.summarize({ ...base, owner: null, admin: null, proxyAdmin: null, upgradeable: true }), { summary: 'No admin functions found · upgradeable', ownerKind: 'none' });
  const tl = { address: TL, kind: 'timelock' as const, role: 'owner()', delaySec: 3600, controllers: [{ ...safe, role: 'PROPOSER_ROLE' }, { ...eoa('PROPOSER_ROLE') }] };
  assert.equal(probe.chainText(tl), 'Timelock 1h -> Safe 2/3 (+1)');
  assert.equal(probe.describeController({ address: CURVE_PROXY, kind: 'contract', role: 'owner()', name: 'Vyper_contract' }), 'Contract 0x0000…00c0', 'generic names are not shown');
});

test('row view: the compact, CSV-friendly extras.controls', async () => {
  const got = await probe.probeMany(1, [T.timelock, T.killedClone, T.none], 'latest');
  const tl = view.rowView(got.get(T.timelock)!);
  assert.deepEqual(Object.keys(tl).sort(), [...view.ROW_KEYS].sort());
  assert.deepEqual(tl, {
    summary: 'Timelock 48h -> Safe 4/7',
    ownerKind: 'timelock',
    controller: TL,
    controllerKind: 'timelock',
    controllerText: 'Timelock 48h -> Safe 4/7',
    paused: null,
    killed: null,
    pausable: false,
    upgradeable: false,
    asOfBlock: HEAD - 2,
  });
  const k = view.rowView(got.get(T.killedClone)!);
  assert.equal(k.controller, CURVE_PROXY, 'the factory admin that runs its switch');
  assert.equal(k.pausable, true, 'a working kill switch counts');
  assert.equal(k.killed, true);
  assert.equal(view.rowView(got.get(T.none)!).controller, null);
  const failed = view.rowView(probe.unreadControls(1, T.eoa, { number: 5, timestamp: null, latest: true }, 'no answer'));
  assert.deepEqual([failed.summary, failed.ownerKind, failed.error, failed.asOfBlock], ['Could not be read', null, 'no answer', 5]);
});

/* ------------------------------------------------------------------ tests: cache */

test('cache: latest is reused for an hour, historical blocks for good, force probes again, other probe versions never', async () => {
  const first = await store.getControls(1, [T.eoa, T.safe], 'latest');
  assert.equal(first.probed, 2);
  assert.equal(first.fromCache, 0);
  const posts = counts.posts;
  const again = await store.getControls(1, [T.eoa, T.safe], 'latest');
  assert.equal(again.fromCache, 2);
  assert.equal(counts.posts, posts, 'no RPC for cached rows');
  assert.equal(again.controls.get(T.safe)!.summary, 'Safe 3/5');

  d.prepare('UPDATE controls_cache SET probed_at = probed_at - 3700 WHERE address = ?').run(T.eoa);
  const stale = await store.getControls(1, [T.eoa, T.safe], 'latest');
  assert.equal(stale.fromCache, 1);
  assert.equal(stale.probed, 1);

  const hist = await store.getControls(1, [T.eoa], 19_000_000);
  assert.equal(hist.probed, 1);
  assert.equal(hist.controls.get(T.eoa)!.asOfBlock, 19_000_000);
  d.prepare('UPDATE controls_cache SET probed_at = 1 WHERE at = 19000000').run();
  assert.equal((await store.getControls(1, [T.eoa], 19_000_000)).fromCache, 1, 'historical probes never expire');
  d.prepare('UPDATE controls_cache SET version = ? WHERE at = 19000000').run(store.PROBE_VERSION - 1);
  assert.equal((await store.getControls(1, [T.eoa], 19_000_000)).fromCache, 0, 'an answer of the old probe logic is not served');

  const forced = await store.getControls(1, [T.eoa], 'latest', { force: true });
  assert.equal(forced.probed, 1);
  assert.equal(forced.fromCache, 0);
  const rows = d.prepare('SELECT at, owner_kind, version FROM controls_cache WHERE address = ? ORDER BY at').all(T.eoa) as { at: number; owner_kind: string; version: number }[];
  assert.deepEqual(
    rows.map((r) => [r.at, r.owner_kind, r.version]),
    [
      [-1, 'eoa', store.PROBE_VERSION],
      [19_000_000, 'eoa', store.PROBE_VERSION],
    ],
  );
});

test('cache: the budget stops new waves; what was not probed is listed as missing', async () => {
  latency = 400;
  const many = Array.from({ length: store.WAVE + 10 }, (_, i) => A(0x50000 + i));
  for (const a of many) chain.set(a, owned(EOA_A));
  const got = await store.getControls(1, many, 'latest', { budgetMs: 1000 });
  assert.ok(got.missing.length > 0, 'not everything fits in the budget');
  assert.equal(got.controls.size + got.missing.length, many.length);
  assert.equal(got.error, null, 'running out of time is not an RPC error');
  assert.equal(got.stopped, 'deadline');
  assert.equal(got.failed.size, 0);
});

/* ------------------------------------------------------------------ tests: condition */

test('condition fields: sanitize keeps bad values for validate, accepts form strings', () => {
  assert.deepEqual(cond.sanitizeControl({ owner: 'EOA', pausable: 'yes', paused: 'no', upgradeable: 'any' }), { owner: 'eoa', pausable: true, paused: false });
  assert.equal(cond.sanitizeControl({ owner: 'any' }), undefined);
  assert.equal(cond.sanitizeControl(undefined), undefined);
  assert.deepEqual(cond.validateControl({ owner: 'nobody' }), ['control.owner: one of eoa, safe, timelock, contract, unknown, renounced, none']);
  assert.deepEqual(cond.validateControl({ pausable: 'maybe' }), ['control.pausable: true or false']);
  assert.match(cond.validateControl({ admin: 'eoa' })[0], /unknown field "admin"/);
  assert.match(cond.validateControl('eoa')[0], /write an object/);
  assert.deepEqual(cond.validateControl({ owner: 'unknown', paused: false }), []);
  assert.equal(cond.describeFilter({ owner: 'safe', pausable: true, upgradeable: false }), 'controlled by a Safe, pausable, not upgradeable');
  assert.equal(cond.describeFilter({ owner: 'none', paused: true }), 'without admin functions, paused now');
  assert.equal(cond.describeFilter({ owner: 'renounced' }), 'renounced');
});

test('condition matching: owner kind, pausable (kill switch counts), paused (killed counts), failed probes never match', async () => {
  const got = await probe.probeMany(1, [T.eoa, T.paused, T.curveLive, T.curveDead, T.proxy, U.switchOnly], 'latest');
  const m = (a: string, f: object) => cond.controlMatches(got.get(a)!, f);
  assert.ok(m(T.eoa, { owner: 'eoa' }));
  assert.ok(!m(T.eoa, { owner: 'safe' }));
  assert.ok(m(T.paused, { paused: true, pausable: true }));
  assert.ok(m(T.curveLive, { paused: true, pausable: true }), 'killed, and still killable');
  assert.ok(m(T.curveDead, { pausable: false }));
  assert.ok(m(T.proxy, { upgradeable: true, owner: 'contract' }));
  assert.ok(m(U.switchOnly, { owner: 'unknown', pausable: true }));
  assert.ok(!cond.controlMatches({ ...got.get(T.eoa)!, error: 'x' }, {}));
});

const BASE_QUERY = { compiler: '0.3.0', features: ['vy:nonreentrant'], value: false, limit: 100 };
/** Base matches controlled by an EOA (T.eoa's code also runs in T.clone2, owned by a Safe). */
const EOA_MATCHES = [T.paused, T.curveDead, T.curveLive, T.uups, T.delegated, T.pending, T.aggFail];
const kindOfRow = (r: { extras: Record<string, unknown> }) => (r.extras.controls as { ownerKind?: string } | undefined)?.ownerKind;

test('query: the control condition never commits a deployment that does not match', async () => {
  const all = await engine.runQuery({ ...BASE_QUERY });
  assert.ok(all.results.length >= 15);
  assert.match(engine.validateQuery({ ...BASE_QUERY, control: { owner: 'nobody' } } as never).join(' '), /control.owner/);
  assert.match(engine.validateQuery({ control: { owner: 'eoa' } } as never).join(' '), /can only narrow/);
  assert.deepEqual(engine.conditionFields({ control: { owner: 'safe', pausable: 'yes' }, compiler: 'x' }), { control: { owner: 'safe', pausable: true } });

  if (deploymentFilters) {
    // The patched core narrows the expanded deployments one by one: complete and exact.
    const eoa = await engine.runQuery({ ...BASE_QUERY, control: { owner: 'eoa' } } as never);
    assert.deepEqual(eoa.results.map((r) => r.address).sort(), [...EOA_MATCHES, T.eoa].sort());
    assert.equal(eoa.results.find((r) => r.address === T.clone2), undefined, 'the Safe-owned clone is filtered out');
    const paused = await engine.runQuery({ ...BASE_QUERY, control: { paused: true } } as never);
    assert.deepEqual(paused.results.map((r) => r.address).sort(), [T.paused, T.curveLive, T.killedClone].sort());
    return;
  }

  // This core adds back every clone of a kept match, so T.eoa (whose clone T.clone2 is Safe-owned) cannot be kept:
  // the list would be partial, which is a 422 unless the caller accepts it.
  await assert.rejects(
    () => engine.runQuery({ ...BASE_QUERY, control: { owner: 'eoa' } } as never),
    (e: Error & { status?: number }) => e.status === 422 && /1 deployment\(s\) on Ethereum \(1\) that are controlled by an EOA were left out/.test(e.message),
  );
  const eoa = await engine.runQuery({ ...BASE_QUERY, control: { owner: 'eoa' } } as never, { allowPartial: true });
  assert.equal(eoa.partial, true);
  assert.deepEqual(eoa.results.map((r) => r.address).sort(), [...EOA_MATCHES].sort());
  for (const r of eoa.results) {
    assert.equal(kindOfRow(r), 'eoa', `${r.address} in the committed list is EOA-controlled`);
    assert.ok(r.evidence.some((e) => /^control: /.test(e)), 'evidence line');
  }
  assert.ok(!eoa.warnings.some((x) => /adds back/.test(x)));

  // Without clones and proxies nothing is added back: each match is checked on its own, exact and complete.
  const own = await engine.runQuery({ ...BASE_QUERY, includeProxies: false, control: { owner: 'eoa' } } as never);
  assert.equal(own.partial, false);
  assert.deepEqual(own.results.map((r) => r.address).sort(), [...EOA_MATCHES, T.eoa].sort());

  // paused: T.none's code runs in a killed clone and in a live one, so it is dropped as a whole (and reported).
  const paused = await engine.runQuery({ ...BASE_QUERY, control: { paused: true } } as never, { allowPartial: true });
  assert.deepEqual(paused.results.map((r) => r.address).sort(), [T.paused, T.curveLive].sort());
  assert.ok(paused.warnings.some((x) => /1 deployment\(s\) on Ethereum \(1\) that are paused now were left out/.test(x)), JSON.stringify(paused.warnings));
  const pausedOwn = await engine.runQuery({ ...BASE_QUERY, includeProxies: false, control: { paused: true } } as never);
  assert.deepEqual(pausedOwn.results.map((r) => r.address).sort(), [T.paused, T.curveLive].sort(), 'an unpaused match is not kept for its paused clones');

  // A group whose every deployment matches is kept whole, and its evidence line holds for each of them.
  const none = await engine.runQuery({ ...BASE_QUERY, control: { owner: 'none', paused: false } } as never, { allowPartial: true });
  for (const r of none.results) assert.equal(kindOfRow(r), 'none', r.address);
});

test('filterCandidates: a code group is kept only when all its deployments match, with one evidence line that holds for each', async () => {
  const notes: string[] = [];
  const ctx = { chainId: 1, evidence: new Map<string, string[]>(), warn: () => {}, partial: (m: string) => notes.push(m) };
  const row = d.prepare(`SELECT ${reg.CANDIDATE_COLUMNS} FROM contracts WHERE chain_id = 1 AND address = ?`).get(T.none) as never;
  // T.none and T.clone have no admin (the factory admin of T.clone is informational), but T.killedClone is run by it:
  const kept = await cond.filterCandidates([row], { owner: 'none' }, ctx as never, 'Ethereum (1)', ctx.partial, true);
  assert.equal(kept.length, 0);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^control: 2 deployment\(s\) on Ethereum \(1\) that are without admin functions were left out/);
  assert.equal(ctx.evidence.size, 0);
  // Once the killed clone has no switch either, the whole group matches and is kept.
  chain.set(T.killedClone, { code: '0x363d3d37', calls: {} });
  d.exec('DELETE FROM controls_cache');
  notes.length = 0;
  const kept2 = await cond.filterCandidates([row], { owner: 'none' }, ctx as never, 'Ethereum (1)', ctx.partial, true);
  assert.equal(kept2.length, 1);
  assert.deepEqual(notes, []);
  assert.deepEqual(ctx.evidence.get(T.none), ['control: all 3 deployments of this code are without admin functions']);
});

test("filterCandidates' copy of the core's expansion uses the core's index hints (contracts_impl, contracts_code)", () => {
  // Sampled statistics (PRAGMA optimize) can make one implementation look as common as the chain: without the hint the
  // planner may scan the chain's rows. The plan must name the index whatever the statistics say.
  const plan = (sql: string, n: number) =>
    (d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1, ...Array.from({ length: n }, (_, i) => `0x${String(i).padStart(40, '0')}`)) as { detail: string }[]).map((r) => r.detail).join(' | ');
  assert.match(plan(cond.expansionSql.implementations(3), 3), /USING (?:COVERING )?INDEX contracts_impl/);
  assert.match(plan(cond.expansionSql.sameCode(2), 2), /USING (?:COVERING )?INDEX contracts_code/);
});

test('enricher: rows get the compact extras.controls; the CSV gets one column per key; slow or failed reads become warnings', async () => {
  const res = await engine.runQuery({ ...BASE_QUERY });
  const byAddr = new Map(res.results.map((r) => [r.address, r.extras.controls as Record<string, unknown> | undefined]));
  assert.equal(byAddr.get(T.safe)?.summary, 'Safe 3/5');
  assert.equal(byAddr.get(T.safe)?.controller, SAFE);
  assert.equal(byAddr.get(T.timelock)?.controllerText, 'Timelock 48h -> Safe 4/7');
  assert.equal(byAddr.get(T.renounced)?.ownerKind, 'renounced');
  for (const v of byAddr.values()) assert.deepEqual(Object.keys(v ?? {}).sort(), [...view.ROW_KEYS].sort(), 'flat: no trees, notes or Safe signer lists');
  assert.deepEqual(res.warnings, []);
  const head = engine.toCsv(res).split('\n')[0].split(',');
  assert.deepEqual(
    head.filter((h) => h.startsWith('extra_controls_')),
    [...view.ROW_KEYS].sort().map((k) => `extra_controls_${k}`),
  );

  d.exec('DELETE FROM controls_cache');
  transientFor = T.safe;
  const failing = await engine.runQuery({ ...BASE_QUERY });
  const safeRow = failing.results.find((r) => r.address === T.safe)!.extras.controls as { summary: string; error?: string };
  assert.equal(safeRow.summary, 'Could not be read');
  assert.match(safeRow.error ?? '', /header not found/);
  assert.ok(failing.warnings.some((x) => /Controls: 1 of \d+ rows on Ethereum \(1\) could not be read/.test(x)), JSON.stringify(failing.warnings));
  transientFor = null;

  d.exec('DELETE FROM controls_cache');
  latency = 1500;
  process.env.BLAST_CONTROLS_ENRICH_MS = '1000';
  try {
    const slow = await engine.runQuery({ ...BASE_QUERY });
    assert.ok(
      slow.warnings.some((x) => /Controls: \d+ of \d+ rows on Ethereum \(1\) were not probed within the 1 s budget/.test(x)),
      JSON.stringify(slow.warnings),
    );
  } finally {
    delete process.env.BLAST_CONTROLS_ENRICH_MS;
  }
});

/* ------------------------------------------------------------------ tests: job, triage, CLI */

test('refresh params: normalize and validate (bounded blocks, stored results that exist)', async () => {
  assert.deepEqual(refresh.normalizeRefresh({ chain: 'mainnet', addresses: [T.eoa.toUpperCase().replace('0X', '0x'), T.eoa], block: '19000000' }), {
    block: 19_000_000,
    chainId: 1,
    addresses: [T.eoa],
  });
  assert.throws(() => refresh.normalizeRefresh({ chainId: 'nochain', addresses: [T.eoa] }), /Unknown chain/);
  assert.deepEqual(refresh.validateRefresh(refresh.normalizeRefresh({ addresses: [T.eoa] })), ['chainId is required with addresses']);
  assert.match(refresh.validateRefresh(refresh.normalizeRefresh({ chainId: 1, addresses: ['0x12'] })).join(), /not a 0x address/);
  assert.match(refresh.validateRefresh(refresh.normalizeRefresh({ commitmentId: 'zz' })).join(), /16 hex/);
  assert.match(refresh.validateRefresh(refresh.normalizeRefresh({})).join(), /give addresses/);
  assert.match(refresh.validateRefresh(refresh.normalizeRefresh({ chainId: 1, addresses: [T.eoa], block: 'soon' })).join(), /block/);
  assert.match(refresh.validateRefresh(refresh.normalizeRefresh({ chainId: 1, addresses: [T.eoa], block: 1e300 })).join(), /block/);
  assert.match(refresh.validateRefresh(refresh.normalizeRefresh({ chainId: 1, addresses: [T.eoa], block: '1'.repeat(13) })).join(), /block/);
  assert.deepEqual(refresh.validateRefresh(refresh.normalizeRefresh({ chainId: 1, addresses: [T.eoa], block: refresh.MAX_BLOCK })), []);
  assert.match(refresh.validateRefresh(refresh.normalizeRefresh({ commitmentId: '0123456789abcdef' })).join(), /no stored result 0123456789abcdef/);
  assert.deepEqual(refresh.validateRefresh(refresh.normalizeRefresh({ commitmentId: '0123456789abcdef' }), { checkStored: false }), []);
  const res = await engine.runQuery({ ...BASE_QUERY });
  assert.deepEqual(refresh.validateRefresh(refresh.normalizeRefresh({ commitmentId: res.commitment!.id })), []);
  assert.throws(() => refresh.normalizeRefresh({ chainId: 1, addresses: Array(refresh.MAX_REFRESH_ADDRESSES + 1).fill(T.eoa) }), /at most/);
  assert.equal(refresh.refreshKey({ chainId: 1, addresses: [T.safe, T.eoa], block: 'latest' }), refresh.refreshKey({ chainId: 1, addresses: [T.eoa, T.safe], block: 'latest' }));
});

test('job controls:refresh over a stored result bypasses the cache, and the triage roll-up adds up', async () => {
  const res = await engine.runQuery({ ...BASE_QUERY });
  resetCounts();
  const { id } = jobs.submitJob('controls:refresh', { commitmentId: res.commitment!.id });
  const done = await jobs.waitForJob(id, 10_000);
  assert.equal(done.status, 'done', done.error ?? '');
  const out = done.result as { total: number; probed: number; byKind: Record<string, number> };
  assert.equal(out.total, res.results.length);
  assert.equal(out.probed, res.results.length);
  assert.ok(counts.posts > 0, 'the cache was bypassed');
  assert.ok(out.byKind.eoa >= 5);

  const cached = store.cachedMany(
    1,
    res.results.map((r) => r.address),
    'latest',
  );
  const t = report.triage(res.results.map((r) => ({ chainId: r.chainId, address: r.address, totalUsd: r.address === T.safe ? 1000 : 10, controls: cached.get(r.address) ?? null })));
  assert.equal(
    t.buckets.reduce((s, b) => s + b.rows, 0),
    res.results.length,
  );
  assert.equal(t.totalUsd, 1000 + 10 * (res.results.length - 1));
  assert.equal(t.top[0].address, SAFE, 'the Safe holds the most value');
  assert.match(report.formatTriage(t), /Safe multisig/);
  const unread = report.triage([{ chainId: 1, address: T.eoa, totalUsd: 5, controls: probe.unreadControls(1, T.eoa, { number: 1, timestamp: null, latest: true }, 'x') }]);
  assert.deepEqual(
    unread.buckets.map((b) => [b.kind, b.rows]),
    [['unread', 1]],
  );
});

test('termSafe and the CLI formatters drop escape sequences from names, labels and notes', () => {
  assert.equal(report.termSafe('a\x1b[31mb\x1b]8;;https://x\x07c\u009bd‮e\r\nf'), 'a[31mb]8;;https://xcdef');
  const c: Parameters<typeof report.formatControls>[0] = {
    ...probe.unreadControls(1, T.eoa, { number: 1, timestamp: null, latest: true }, ''),
    summary: 'Pool\x1b[2J -> EOA',
    owner: { address: CURVE_PROXY, kind: 'contract', role: 'owner()', name: 'Evil\x1b]8;;https://evil.example\x07Name' },
    notes: ['note with \x1b[31mcolour'],
  };
  delete c.error;
  const text = report.formatControls(c, 'Own\x1b[31mName');
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text), JSON.stringify(text));
  assert.match(text, /Own\[31mName/);
  assert.match(text, /Evil\]8;;https:\/\/evil\.exampleName/);
});

test('CLI (child process, served from the cache): controls show as text and JSON, terminal-safe; usage errors', async () => {
  await store.getControls(1, [T.timelock], 'latest');
  await store.getControls(1, [T.safe], 19_000_000);
  // A cached answer naming a controller with escape sequences (as an older probe could have stored it).
  const evil = { ...(await probe.probeMany(1, [T.curvePool], 'latest')).get(T.curvePool)! };
  evil.owner = { ...evil.owner!, name: 'Owner\x1b[31mRED\x1b]8;;https://evil.example\x07' };
  evil.notes = [...evil.notes, 'from \x1b[2Jchain data'];
  store.cachePut([evil], 'latest');
  d.prepare('UPDATE contracts SET name = ? WHERE chain_id = 1 AND address = ?').run('Pool\x1b[1Acurve', T.curvePool);
  try {
    const text = runCliChild(['controls', 'show', T.timelock]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /Summary {6}Timelock 48h -> Safe 4\/7/);
    assert.match(text.stdout, /OpenZeppelin timelock, minimum delay 48h/);
    assert.match(text.stdout, /signers \(4 of 7 must sign\)/);
    assert.match(text.stderr, /from the cache/);

    const json = runCliChild(['controls', 'show', T.safe, '--json', '--block', '19000000']);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.asOfBlock, 19_000_000);
    assert.equal(parsed.summary, 'Safe 3/5');

    const shown = runCliChild(['controls', 'show', T.curvePool]);
    assert.equal(shown.status, 0, shown.stderr);
    assert.ok(!/[\u001b\u0007\u009b]/.test(shown.stdout), JSON.stringify(shown.stdout));
    assert.match(shown.stdout, /Pool\[1Acurve/);
    assert.match(shown.stdout, /Owner\[31mRED\]8;;https:\/\/evil\.example/);
    assert.match(shown.stdout, /from \[2Jchain data/);

    const bad = runCliChild(['controls', 'show', 'nope']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Usage: controls show/);
  } finally {
    d.prepare('UPDATE contracts SET name = ? WHERE chain_id = 1 AND address = ?').run('Pool_curvePool', T.curvePool);
  }
});

test('CLI refresh (in process: the RPC mock lives here) reports what it probed', async () => {
  const p = refresh.normalizeRefresh({ chainId: '1', addresses: [T.eoa, T.safe] });
  assert.deepEqual(refresh.validateRefresh(p), []);
  const out = await refresh.runRefresh(p);
  assert.equal(out.probed, 2);
  assert.deepEqual(out.byKind, { eoa: 1, safe: 1 });
});

/* ------------------------------------------------------------------ tests: HTTP */

const { startServer } = await import('../src/server/server.ts');
const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, webDir: env.dir });
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
const port = (server.address() as AddressInfo).port;

function call(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: payload ? { 'content-type': 'application/json' } : {} }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

test('GET /api/controls/<chain>/<address>: probe, cache, historical block, bad input', async () => {
  const r = await call('GET', `/api/controls/1/${T.safe}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.summary, 'Safe 3/5');
  assert.equal(r.json.latest, true);
  const posts = counts.posts;
  assert.equal((await call('GET', `/api/controls/1/${T.safe.toUpperCase().replace('0X', '0x')}`)).json.summary, 'Safe 3/5');
  assert.equal(counts.posts, posts, 'served from the cache');
  const h = await call('GET', `/api/controls/1/${T.safe}?block=19000000`);
  assert.equal(h.status, 200);
  assert.equal(h.json.asOfBlock, 19_000_000);
  assert.equal((await call('GET', `/api/controls/1/${U.late}?block=19000000`)).json.summary, 'Not deployed at this block');
  assert.equal((await call('GET', `/api/controls/1/${T.safe}?block=soon`)).status, 400);
  const future = await call('GET', `/api/controls/1/${T.safe}?block=${HEAD + 1000}`);
  assert.equal(future.status, 400);
  assert.match(future.json.error, /past Ethereum's head/);
  assert.equal((await call('GET', `/api/controls/1/${T.safe}?block=0`)).status, 400);
  assert.equal((await call('GET', `/api/controls/999/${T.safe}`)).status, 400);
  assert.equal((await call('GET', '/api/controls/1/0x1234')).status, 404, 'strict address capture');
  transientFor = T.eoa;
  const fail = await call('GET', `/api/controls/1/${T.eoa}`);
  assert.equal(fail.status, 502);
  assert.match(fail.json.error, /header not found/);
});

test('GET /api/controls/<chain>?addresses= returns cached controls only: row views, or full trees with full=1', async () => {
  await store.getControls(1, [T.eoa], 'latest');
  resetCounts();
  const r = await call('GET', `/api/controls/1?addresses=${T.eoa},${T.safe}`);
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json.controls[T.eoa]).sort(), [...view.ROW_KEYS].sort());
  assert.equal(r.json.controls[T.eoa].summary, 'EOA owner');
  assert.equal(r.json.controls[T.eoa].controller, EOA_A);
  assert.equal(r.json.controls[T.safe], null);
  const full = await call('GET', `/api/controls/1?addresses=${T.eoa}&full=1`);
  assert.equal(full.json.controls[T.eoa].owner.address, EOA_A);
  assert.equal((await call('GET', `/api/controls/1?addresses=${T.eoa}&full=yes`)).status, 400);
  assert.equal(counts.posts, 0, 'never probes');
  assert.equal((await call('GET', '/api/controls/1')).status, 400);
  assert.equal((await call('GET', `/api/controls/1?addresses=${T.eoa},0x12`)).status, 400);
  const many = Array.from({ length: 101 }, (_, i) => A(0x70000 + i)).join(',');
  assert.equal((await call('GET', `/api/controls/1?addresses=${many}`)).status, 400);
});

test('POST /api/controls/refresh starts the job; bad bodies are 400, unknown results 404, blocks past the head 400', async () => {
  const r = await call('POST', '/api/controls/refresh', { chainId: 1, addresses: [T.eoa, T.safe] });
  assert.equal(r.status, 202);
  assert.equal(r.json.job.type, 'controls:refresh');
  const done = await jobs.waitForJob(r.json.job.id, 10_000);
  assert.equal(done.status, 'done');
  assert.equal((done.result as { probed: number }).probed, 2);
  const cached = await call('GET', `/api/controls/1?addresses=${T.eoa},${T.safe}`);
  assert.equal(cached.json.controls[T.safe].summary, 'Safe 3/5');
  assert.equal((await call('POST', '/api/controls/refresh', { chainId: 1 })).status, 400);
  assert.equal((await call('POST', '/api/controls/refresh', { chainId: 1, addresses: ['0xnope'] })).status, 400);
  const unknown = await call('POST', '/api/controls/refresh', { commitmentId: '0123456789abcdef' });
  assert.equal(unknown.status, 404);
  assert.match(unknown.json.error, /No stored result 0123456789abcdef/);
  assert.equal((await call('POST', '/api/jobs', { type: 'controls:refresh', params: { commitmentId: '0123456789abcdef' } })).status, 400, 'the job type refuses it too');
  const absurd = await call('POST', '/api/controls/refresh', { chainId: 1, addresses: [T.eoa], block: 1e300 });
  assert.equal(absurd.status, 400);
  assert.match(absurd.json.error, /block/);
  const past = await call('POST', '/api/controls/refresh', { chainId: 1, addresses: [T.eoa], block: HEAD + 1000 });
  assert.equal(past.status, 400);
  assert.match(past.json.error, /past Ethereum's head/);
  assert.equal((await call('GET', '/api/controls/refresh')).status, 405);
});

/* ------------------------------------------------------------------ tests: what callers may spend */

const cost = await import('../src/features/controls/cost.ts');

/** A limited caller's cost context (as the core builds one per request), over a shared per-minute budget. */
function limitedCaller(budget: { left: number; asked: string[] }) {
  return {
    exempt: false,
    take: (name: string, n: number, perMinute: number) => {
      budget.asked.push(`${name}:${n}/${perMinute}`);
      if (n > budget.left) return false;
      budget.left -= n;
      return true;
    },
  };
}

test('cost: helpers (cost context detection, the all-or-nothing budget taken in halves, client keys, the in-flight cap)', () => {
  assert.equal(cost.costOf({}), null, 'a core without cost contexts: nothing is limited');
  assert.equal(cost.costOf({ cost: { exempt: 'no', take: () => true } }), null);
  const c = cost.costOf({ cost: { exempt: false, take: () => true } });
  assert.ok(c && cost.limited(c));
  assert.equal(cost.limited(cost.costOf({ cost: reg.EXEMPT_COST })), false);
  const budget = { left: 5, asked: [] as string[] };
  assert.equal(cost.takeProbes(limitedCaller(budget), 8), 4, '8 refused, then 4 fits');
  assert.equal(cost.takeProbes(limitedCaller(budget), 8), 1, 'then 1 is all that is left');
  assert.equal(cost.takeProbes(limitedCaller(budget), 3), 0);
  assert.ok(budget.asked.every((x) => /^controls:probes:\d+\/600$/.test(x)), budget.asked.join(' '));
  assert.equal(cost.clientKey('::ffff:10.1.2.3'), '10.1.2.3');
  assert.equal(cost.clientKey('2001:db8:1:2:3:4:5:6'), cost.clientKey('2001:0db8:0001:0002:ffff::1'), 'one IPv6 /64 is one client');
  assert.equal(cost.clientKey('2001:db8:1:2::9'), '2001:db8:1:2::/64');
  const server = { host: 'x', port: 1, loopback: false, trustProxy: false, authRequired: true, adminRequired: true, webDir: '' };
  const ends = Array.from({ length: cost.READS_IN_FLIGHT }, () => cost.enterRead({ server, ip: '10.0.0.1' }));
  assert.ok(ends.every(Boolean));
  assert.equal(cost.enterRead({ server, ip: '10.0.0.1' }), null, 'a fifth read at once is refused');
  assert.ok(cost.enterRead({ server, ip: '10.0.0.2' }), 'another client is not');
  ends[0]!();
  ends[0]!();
  assert.ok(cost.enterRead({ server, ip: '10.0.0.1' }), 'ending a read frees its slot (once)');
  assert.equal(cost.enterRead({ server, ip: '10.0.0.1' }), null);
});

test('cost: a limited caller gets a few fresh probes per query and per minute; the rest is said; cached reads are free', async () => {
  process.env.BLAST_CONTROLS_PROBES_PER_QUERY = '3';
  process.env.BLAST_CONTROLS_PROBES_PER_MINUTE = '5';
  try {
    const budget = { left: 5, asked: [] as string[] };
    const first = await engine.runQuery({ ...BASE_QUERY }, { cost: limitedCaller(budget) });
    const filled = (r: typeof first) => r.results.filter((x) => x.extras.controls).length;
    assert.equal(filled(first), 3, 'three fresh probes for one query');
    assert.ok(first.results.length > 5);
    assert.ok(
      first.warnings.some((w) => /^Controls: \d+ of \d+ rows on Ethereum \(1\) were not probed: callers without the admin token may start 3 fresh control reads per query and 5 a minute \(cached reads are free\)/.test(w)),
      JSON.stringify(first.warnings),
    );
    assert.equal(cacheRows(), 3);
    // The next query (a new request, so a new allowance) reads those three from the cache and has 2 left this minute.
    const second = await engine.runQuery({ ...BASE_QUERY }, { cost: limitedCaller(budget) });
    assert.equal(filled(second), 5);
    assert.equal(budget.left, 0);
    const third = await engine.runQuery({ ...BASE_QUERY }, { cost: limitedCaller(budget) });
    assert.equal(filled(third), 5, 'nothing fresh left this minute: cached rows only');
    // The condition takes from the same allowance, and what it could not check makes the list partial.
    budget.left = 5;
    d.exec('DELETE FROM controls_cache');
    await assert.rejects(
      () => engine.runQuery({ ...BASE_QUERY, control: { owner: 'eoa' } } as never, { cost: limitedCaller(budget) }),
      (e: Error & { status?: number }) =>
        e.status === 422 && /were not reached because callers without the admin token may start 3 fresh control reads per query and 5 a minute/.test(e.message) && /ask an admin to read them all with the controls:refresh job/.test(e.message),
    );
    // Exempt callers (the CLI, jobs, the admin, a plain local server) are not limited.
    const free = await engine.runQuery({ ...BASE_QUERY }, { cost: reg.EXEMPT_COST });
    assert.equal(filled(free), free.results.length);
    assert.ok(!free.warnings.some((w) => /^Controls:/.test(w)));
  } finally {
    delete process.env.BLAST_CONTROLS_PROBES_PER_QUERY;
    delete process.env.BLAST_CONTROLS_PROBES_PER_MINUTE;
  }
});

test('cache: historical probes are kept up to BLAST_CONTROLS_HISTORY_MAX rows, the oldest probes going first', () => {
  const put = d.prepare("INSERT INTO controls_cache(chain_id, address, at, as_of_block, probed_at, owner_kind, data, version) VALUES (1, ?, ?, ?, ?, 'eoa', '{}', ?)");
  for (let i = 0; i < 150; i++) put.run(A(0x60000 + i), 15_000_000 + i, 15_000_000 + i, 1_000 + i, store.PROBE_VERSION);
  put.run(A(0x61000), -1, 20_000_000, 1, store.PROBE_VERSION);
  assert.equal(store.pruneHistory(100), 50);
  const left = d.prepare('SELECT MIN(probed_at) lo, COUNT(*) n FROM controls_cache WHERE at >= 0').get() as { lo: number; n: number };
  assert.deepEqual([left.n, left.lo], [100, 1_050], 'the 50 oldest probes went');
  assert.ok(d.prepare('SELECT 1 FROM controls_cache WHERE at = -1').get(), 'latest probes are not historical');
  assert.equal(store.pruneHistory(100), 0);
  assert.equal(store.historyMax(), 50_000);
});

test('HTTP with tokens: a reader\'s query and drawer reads are limited; the admin\'s are not; readers never store past blocks', async () => {
  const API = 'controls-api-token-0123456789abcdef0123';
  const ADMIN = 'controls-admin-token-0123456789abcdef01';
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: API, adminToken: ADMIN, webDir: env.dir });
  const p = (s.address() as AddressInfo).port;
  const req = (method: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: any }> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const r = http.request({ host: '127.0.0.1', port: p, method, path, headers: { authorization: `Bearer ${token}`, ...(payload ? { 'content-type': 'application/json' } : {}) } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null }));
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  process.env.BLAST_CONTROLS_PROBES_PER_QUERY = '2';
  try {
    // POST /api/query: the core hands the caller's cost context to the enricher.
    const asReader = await req('POST', '/api/query', API, { ...BASE_QUERY });
    assert.equal(asReader.status, 200, JSON.stringify(asReader.json));
    assert.equal(asReader.json.results.filter((r: { extras: { controls?: unknown } }) => r.extras.controls).length, 2);
    assert.ok(asReader.json.warnings.some((w: string) => /fresh control reads per query/.test(w)));
    d.exec('DELETE FROM controls_cache');
    const asAdmin = await req('POST', '/api/query', ADMIN, { ...BASE_QUERY });
    assert.equal(asAdmin.json.results.filter((r: { extras: { controls?: unknown } }) => r.extras.controls).length, asAdmin.json.results.length);

    // GET /api/controls/<chain>/<address>
    d.exec('DELETE FROM controls_cache');
    assert.equal((await req('GET', `/api/controls/1/${T.safe}`, API)).json.summary, 'Safe 3/5', 'an indexed contract at latest: probed for a reader');
    const notIndexed = await req('GET', `/api/controls/1/${T.notIndexed}`, API);
    assert.equal(notIndexed.status, 403);
    assert.match(notIndexed.json.error, /not in the index needs the admin token/);
    assert.equal((await req('GET', `/api/controls/1/${T.notIndexed}`, ADMIN)).status, 200, 'the admin may read any address');
    assert.equal((await req('GET', `/api/controls/1/${T.notIndexed}`, API)).json.summary, 'Safe 3/5', 'and then readers get the cached answer');
    resetCounts();
    const past = await req('GET', `/api/controls/1/${T.eoa}?block=19000001`, API);
    assert.equal(past.status, 200);
    assert.equal(past.json.asOfBlock, 19_000_001);
    assert.equal(d.prepare('SELECT COUNT(*) n FROM controls_cache WHERE at = 19000001').get()!.n, 0, "a reader's past-block read is not stored");
    const posts = counts.posts;
    assert.ok(posts > 0);
    assert.equal((await req('GET', `/api/controls/1/${T.eoa}?block=19000001`, API)).json.asOfBlock, 19_000_001);
    assert.equal(counts.posts, posts, 'asked again, it is answered from memory');
    await req('GET', `/api/controls/1/${T.eoa}?block=19000002`, ADMIN);
    assert.equal(d.prepare('SELECT COUNT(*) n FROM controls_cache WHERE at = 19000002').get()!.n, 1, "the admin's is");

    // At most 4 reads at once per client.
    latency = 300;
    const many = await Promise.all([T.timelock, T.compound, T.renounced, T.none, T.paused, T.pending].map((a) => req('GET', `/api/controls/1/${a}`, API)));
    assert.ok(many.some((r) => r.status === 429 && /At most 4 control reads at once/.test(r.json.error)), JSON.stringify(many.map((r) => r.status)));
    assert.ok(many.filter((r) => r.status === 200).length >= 4);
  } finally {
    latency = 0;
    delete process.env.BLAST_CONTROLS_PROBES_PER_QUERY;
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
