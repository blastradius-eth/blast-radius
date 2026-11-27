import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

// The vyper-2023 replay ranks the drained pools in the same list a query returns (CLI `query`, POST /api/query and
// the web table all read runQuery). The index here is the top of that preset as the snapshot of the live index holds
// it, valued at the preset's block exactly as the index priced it. Every value comes from the cache, so nothing
// touches the network: RPC and fetch are stubbed to fail, and the CLI children read the same cached database.
const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const { db, d } = await bootTest(env);

const { runReplay, getReplay } = await import('../src/replay/replays.ts');
const reg = await import('../src/core/registry.ts');
const engine = await import('../src/query/engine.ts');
const { PRESETS } = await import('../src/query/presets.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { logSink } = await import('../src/util/log.ts');

let networkCalls = 0;
const pool = rpc(1);
const real = { call: pool.call, batch: pool.batch, fetch: globalThis.fetch };
pool.call = async () => {
  networkCalls++;
  throw new Error('unexpected RPC call');
};
pool.batch = async () => {
  networkCalls++;
  throw new Error('unexpected RPC batch');
};
globalThis.fetch = (async () => {
  networkCalls++;
  throw new Error('unexpected fetch');
}) as typeof fetch;
after(() => {
  Object.assign(pool, { call: real.call, batch: real.batch });
  globalThis.fetch = real.fetch;
});

const BLOCK = 17_802_130; // 2023-07-30 00:00 UTC, about 13 hours before the first exploit
const BLOCK_TS = 1_690_675_199; // its time, as the index cached it
const POOL = '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511'; // CRV/ETH, drained that evening
const MIM_GAUGE = '0xd8b712d29381748db89c36bca0138d7c75866ddf'; // MIM-3LP3CRV-f gauge
const CVX_GAUGE = '0x7e1444ba99dcdffe8fbdb42c02f0005d14f13be1'; // crvCVXETH gauge
const GAUGE_3 = '0x65ca7dc5cb661fc58de57b1e1af404649a27ad35';
const EARLY = '0x66ec719045bbd62db5ebb11184c18237d3cc2e62'; // fetched before the gauges, like the pool
const PLAIN_LOCK = `0x${'1'.repeat(40)}`; // @nonreentrant without a key shared by two functions: the broader signature only

const LOCK = ['vy:nonreentrant', 'vy:nonreentrant-key:lock', 'vy:nonreentrant-shared-key', 'vy:raw-call'];
const putValue = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, ?, ?, ?, ?)');
db.kvSet(`blockts:1:${BLOCK}`, BLOCK_TS);
/** The fetcher indexed this contract, and the index valued it at the preset's block. */
function fetched(address: string, version: string, features: string[], heldUsd: number, tokenUsd: number, assets: unknown[] = []) {
  seedContract(d, { chain: 1, address, name: 'Vyper_contract', version, sources: `S-${address}`, code: `H-${address}` });
  for (const f of features) d.prepare('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, ?)').run(address, f);
  putValue.run(address, BLOCK, heldUsd, tokenUsd, JSON.stringify(assets), db.now(), BLOCK_TS);
}

// The pool holds ETH and CRV. A gauge holds only the LP staked in it (not a major token, so nothing counts as held),
// and its receipt supply × price is that stake: on chain at this block LP.balanceOf(gauge) == gauge.totalSupply().
fetched(POOL, '0.3.0', ['vy:default-payable', ...LOCK], 46_541_661.976641625, 0, [
  { symbol: 'ETH', amount: 12_468.98107741461, usd: 23_453_155.888130687 },
  { symbol: 'CRV', amount: 31_305_897.100811694, usd: 23_088_506.088510934 },
]);
fetched(EARLY, '0.2.16', LOCK, 0, 303_899.312657262);
fetched(PLAIN_LOCK, '0.2.15', ['vy:nonreentrant'], 0, 0);
// Discovered and queued, but not fetched yet: nothing is known about their code.
for (const a of [MIM_GAUGE, CVX_GAUGE, GAUGE_3]) db.enqueue(1, a, 'blockscout:vyper');

type Report = Awaited<ReturnType<typeof runReplay>>;
const ranked = (rows: Report['top']) => rows.map((r) => [r.rank, r.address, Math.round(r.totalUsd)]);
const crvEth = (r: Report) => r.victims.find((v) => v.address === POOL)!;

test("a rank is a position in the indexed list: while the gauges are still queued (as at this preset's first valuation), the pool ranks first", async () => {
  // The live index first valued this preset while 5 of its 39 matches were fetched (the gauges came 28 s later), so a
  // note taken from that run puts the pool at #1. That reflects what was indexed, not the ranking rule.
  const r = await runReplay('vyper-2023', { skipIngest: true });
  assert.deepEqual(ranked(r.top), [
    [1, POOL, 46_541_662],
    [2, EARLY, 303_899],
  ]);
  assert.equal(crvEth(r).rank, 1);
  assert.match(r.summary, /^Exploited pools found: 1\/4, all within the top 1\.$/m);
  assert.equal(networkCalls, 0);
});

test('with the gauges fetched, the MIM-3LP3CRV-f gauge ($51.75M of staked LP) ranks first and the drained CRV/ETH pool second: in the replay, the query and the CLI', async () => {
  fetched(MIM_GAUGE, '0.2.15', LOCK, 0, 51_753_985.20930749);
  fetched(CVX_GAUGE, '0.2.16', LOCK, 0, 24_275_544.98637616);
  fetched(GAUGE_3, '0.2.16', LOCK, 0, 15_192_809.586610524);

  const r = await runReplay('vyper-2023', { skipIngest: true });
  assert.equal(r.block, BLOCK);
  const top = [
    [1, MIM_GAUGE, 51_753_985],
    [2, POOL, 46_541_662],
    [3, CVX_GAUGE, 24_275_545],
    [4, GAUGE_3, 15_192_810],
    [5, EARLY, 303_899],
  ];
  assert.deepEqual(ranked(r.top), top);
  assert.deepEqual([r.top[0].heldUsd, r.top[0].tokenUsd], [0, 51_753_985.20930749], "the gauge's value is what it issued (the LP staked in it)");
  assert.deepEqual([r.top[1].heldUsd, r.top[1].tokenUsd], [46_541_661.976641625, 0], "the pool's is what it holds");
  assert.deepEqual(
    r.victims.map((v) => [v.address, v.indexed, v.found, v.rank]),
    [
      ['0x9848482da3ee3076165ce6497eda906e66bb85c5', false, false, null],
      ['0xc897b98272aa23714464ea2a0bd5180f1b8c0025', false, false, null],
      ['0xc4c319e2d4d66cca4464c0c2b32c9bd23ebe784e', false, false, null],
      [POOL, true, true, 2],
    ],
    'the other three drained pools are not in this index, as in the snapshot',
  );
  assert.deepEqual([crvEth(r).valueUsd, crvEth(r).match], [46_541_661.976641625, 'direct']);
  assert.match(r.summary, /^Exploited pools found: 1\/4, all within the top 2\.$/m);
  assert.match(r.summary, /^ {2}✓ {2}#2 {2}CRV\/ETH pool \(Curve\) {2}\$46\.5M {2}exploited 2023-07-30 ~19:00 UTC$/m);
  assert.equal(r.broad?.deployments, r.counts.deployments + 1, 'the broader signature (any @nonreentrant) adds the plain lock');
  assert.deepEqual(getReplay('vyper-2023')?.victims, r.victims, 'the stored report is the one returned');

  // The same signature as a query: what POST /api/query returns and the web table shows.
  const preset = PRESETS.find((p) => p.id === 'vyper-2023')!;
  const q = await engine.runQuery({ ...preset.query, limit: 5 });
  assert.deepEqual(ranked(q.results), top);
  assert.equal(networkCalls, 0, 'every value came from the cache');

  // The CLI, with the options a release check runs (a child process on the same database, values cached).
  const cli = runCliChild(['query', '--chain', '1', '--language', 'vyper', '--compiler', '0.2.15 || 0.2.16 || 0.3.0', '--feature', 'vy:nonreentrant-shared-key', '--block', String(BLOCK), '--limit', '5']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, new RegExp(`^ +1 {2}${MIM_GAUGE} +\\$51\\.8M {2}direct `, 'm'));
  assert.match(cli.stdout, new RegExp(`^ +2 {2}${POOL} +\\$46\\.5M {2}direct `, 'm'));
  const replay = runCliChild(['replay', 'vyper-2023', '--skip-ingest']);
  assert.equal(replay.status, 0, replay.stderr);
  assert.match(replay.stdout, /^Exploited pools found: 1\/4, all within the top 2\.$/m);
  assert.match(replay.stdout, /^ {2}✓ {2}#2 {2}CRV\/ETH pool \(Curve\) {2}\$46\.5M /m);
});

/* ------------------------------------------------------------------ the ERC-2771 replay */

const TIME = '0x4b0e9a7da8bab813efae92a6651019b8bd6c0a29';
const TOKEN_ERC20 = `0x${'2'.repeat(40)}`; // the thirdweb TokenERC20 implementation
const SIBLING = `0x${'3'.repeat(40)}`; // another clone of it, holding a little
const ERC2771_BLOCK = 18_709_288; // the last block before 2023-12-04 00:00 UTC: pinned in the preset

test('the ERC-2771 replay values at the preset block without Etherscan; a $0 victim is found but has no rank (only its order among ties)', async () => {
  const { etherscan } = await import('../src/sources/etherscan.ts');
  const es = etherscan(1);
  const saved = { blockByTime: es.blockByTime, contractCreation: es.contractCreation };
  let etherscanCalls = 0;
  es.blockByTime = async () => {
    etherscanCalls++;
    throw new Error('unexpected Etherscan call');
  };
  try {
    db.kvSet(`blockts:1:${ERC2771_BLOCK}`, 1_701_647_999);
    seedContract(d, { chain: 1, address: TOKEN_ERC20, name: 'TokenERC20', language: 'solidity', version: '0.8.12', sources: 'S-tokenerc20', code: 'H-tokenerc20' });
    for (const f of ['inherits:ERC2771ContextUpgradeable', 'inherits:MulticallUpgradeable']) d.prepare('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, ?)').run(TOKEN_ERC20, f);
    for (const a of [TIME, SIBLING]) seedContract(d, { chain: 1, address: a, name: '', verified: 0, status: 'clone', code: 'H-clone', implementation: TOKEN_ERC20, proxyKind: 'eip1167' });
    d.exec(`UPDATE contracts SET name = NULL, language = NULL, compiler_version = NULL WHERE status = 'clone'`);
    for (const [a, usd] of [
      [TOKEN_ERC20, 0],
      [TIME, 0],
      [SIBLING, 500],
    ] as const)
      putValue.run(a, ERC2771_BLOCK, usd, 0, JSON.stringify(usd ? [{ symbol: 'ETH', amount: 0.25, usd }] : []), db.now(), 1_701_647_999);

    const r = await runReplay('erc2771-multicall-2023', { skipIngest: true });
    assert.equal(etherscanCalls, 0, '--skip-ingest spends no Etherscan call');
    assert.equal(r.block, ERC2771_BLOCK);
    const v = r.victims[0];
    assert.deepEqual([v.found, v.rank, v.valueUsd, v.zeroValueTies], [true, null, 0, 2], 'found, no value counted: one of 2 such rows');
    assert.match(r.summary, /^Exploited contracts found: 1\/1, 1 with no value counted\.$/m);
    assert.match(r.summary, /^ {2}✓ {2}found, no value counted {2}TIME token \(thirdweb TokenERC20 clone\) {2}\(one of 2 rows with no value counted\)$/m);
    assert.equal(r.broadLabel, 'same code as the TIME token');
    assert.deepEqual([r.settled, r.passes, r.warnings], [true, 1, []]);
    assert.deepEqual([r.broadSettled, r.broadWarnings], [true, []], 'the broader figure says whether it is settled too');
    assert.deepEqual([r.broadPending, r.broadBounded, r.broadValued], [0, {}, 3], 'and what its runs left, as the main figure does');
    assert.match(r.summary, /^Same code as the TIME token: 3 deployments, \$500\.$/m, 'no "not settled" when it is');
    assert.equal(networkCalls, 0);
  } finally {
    Object.assign(es, saved);
  }
});

test('a replay records a settled run: while an adapter leaves addresses for later, the query runs again (and the notes are kept)', async () => {
  let calls = 0;
  reg.registerValuationAdapter({
    id: 'slowpoke',
    value: async (_c, addresses, _b, ctx) => {
      calls++;
      if (calls === 1) ctx.skip?.([...addresses]); // the first time: no budget for any of them
      return new Map(addresses.filter((a) => a === SIBLING).map((a) => [a, [{ symbol: 'LP', amount: 1, usd: 1_000, token: `0x${'4'.repeat(40)}` }]]));
    },
  });
  const lines: string[] = [];
  const r = await logSink.run((l) => lines.push(l), () => runReplay('erc2771-multicall-2023', { skipIngest: true }));
  assert.equal(r.passes, 2, 'run again once the adapter had skipped addresses');
  assert.ok(lines.some((l) => /replay erc2771-multicall-2023 \(signature\): pass 1: 0 of 3 values complete, 3 incomplete/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /replay erc2771-multicall-2023 \(signature\): pass 2: 3 of 3 values complete$/.test(l)), 'progress per pass on stderr');
  assert.equal(r.settled, true);
  assert.deepEqual(r.warnings, [], 'the recorded (last) run has nothing left to say');
  assert.equal(r.top.find((x) => x.address === SIBLING)?.totalUsd, 1_500, "the second run's value is the one recorded");
  assert.deepEqual(getReplay('erc2771-multicall-2023')?.passes, 2);
  // The CLI prints the stored report's notes after the summary.
  const cli = runCliChild(['replay', 'erc2771-multicall-2023', '--skip-ingest']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^Exploited contracts found: 1\/1, 1 with no value counted\.$/m);
});

test('the settle window opens when the first run ends: a first run longer than BLAST_REPLAY_SETTLE_MINUTES still gets its settle run', async () => {
  // Under HTTP 429s the ERC-2771 signature's first run took 49 minutes; counted from its start, the 30-minute window had
  // closed by then and the report recorded TIME with no value. Here the clock moves 31 minutes during the first run.
  const realNow = Date.now;
  let skew = 0;
  let calls = 0;
  reg.registerValuationAdapter({
    id: 'late',
    value: async (_c, addresses, _b, ctx) => {
      calls++;
      if (calls === 1) {
        skew += 31 * 60_000; // the first run takes 31 minutes
        ctx.skip?.([...addresses]);
      }
      return new Map();
    },
  });
  Date.now = () => realNow() + skew;
  try {
    const lines: string[] = [];
    const r = await logSink.run((l) => lines.push(l), () => runReplay('erc2771-multicall-2023', { skipIngest: true }));
    assert.deepEqual([r.passes, r.settled, r.settleStop, r.pending], [2, true, 'settled', 0], 'the settle run starts after a first run longer than the window');
    assert.ok(lines.some((l) => /replay erc2771-multicall-2023 \(signature\): pass 2: 3 of 3 values complete$/.test(l)), lines.join('\n'));
    assert.ok((r.firstRunMs ?? 0) >= 31 * 60_000, 'the first run’s time is recorded');
    assert.ok((r.totalMs ?? 0) >= (r.firstRunMs ?? Infinity), 'and the time of every run at the block');
    assert.ok(r.queryMs < 60_000, 'queryMs stays the recorded (last) run’s time');
    assert.match(r.summary, /^\d+ deployments match .* Query took \d{7,} ms \(the first run; its 2 runs at the block took \d+\.\d s in all\)\.$/m);
    assert.match(r.summary, /^Values settled after 2 runs at the same block\.$/m);
  } finally {
    Date.now = realNow;
  }
  assert.equal(networkCalls, 0);
});

test('a list that got no settle run says so in its summary (BLAST_REPLAY_SETTLE_PASSES=1)', async () => {
  let calls = 0;
  reg.registerValuationAdapter({
    id: 'once',
    value: async (_c, addresses, _b, ctx) => {
      if (++calls === 1) ctx.skip?.([...addresses]); // the signature's only run gets nothing from it
      return new Map();
    },
  });
  process.env.BLAST_REPLAY_SETTLE_PASSES = '1';
  try {
    const r = await runReplay('erc2771-multicall-2023', { skipIngest: true });
    assert.deepEqual([r.passes, r.settled, r.settleStop, r.pending], [1, false, 'passes', 3]);
    assert.match(r.summary, /^Values not settled after 1 run\(s\) \(the list got no settle run: BLAST_REPLAY_SETTLE_PASSES is 1\): 3 of 3 listed values incomplete\. Run the replay again to value the rest\.$/m);
    assert.match(r.warnings?.[0] ?? '', /^Values did not settle in 1 run\(s\) \(the list got no settle run: BLAST_REPLAY_SETTLE_PASSES is 1\): 3 incomplete part\(s\) left\./);
  } finally {
    delete process.env.BLAST_REPLAY_SETTLE_PASSES;
  }
});

test('a bounded adapter is not waited for: the replay stops when the rest settled and reports what it did not get to', async () => {
  // holdings looks at a few hundred contracts per query: on a 5,000-row list every run completes a few dozen more, so
  // waiting for it spent all 12 runs and still ended "not settled".
  let calls = 0;
  reg.registerValuationAdapter({
    id: 'few-at-a-time',
    bounded: true,
    value: async (_c, addresses, _b, ctx) => {
      calls++;
      ctx.skip?.(addresses.filter((a) => a !== SIBLING)); // only the most valuable one, every time
      return new Map();
    },
  });
  const lines: string[] = [];
  const r = await logSink.run((l) => lines.push(l), () => runReplay('erc2771-multicall-2023', { skipIngest: true }));
  assert.deepEqual([r.passes, r.settleStop, r.pending, r.settled], [1, 'settled', 0, false], 'one run: nothing it waits for is missing (the value is still not complete)');
  assert.deepEqual([r.bounded, r.valued], [{ 'few-at-a-time': 2 }, 3]);
  assert.ok(lines.some((l) => /pass 1: 1 of 3 values complete, 2 incomplete; incomplete over the 3 valued: nothing waited for; not waited for: few-at-a-time 2 \(bounded\)$/.test(l)), lines.join('\n'));
  assert.match(r.summary, /^Values settled after 1 run\(s\), except what a bounded adapter did not get to: few-at-a-time did not get to 2 of 3 deployments, whose values may be higher\.$/m);
  assert.match(r.summary, /^Same code as the TIME token: 3 deployments, \$1\.5k \(may be higher: few-at-a-time did not get to 2 of 3 deployments, bounded\)\.$/m);
  // The same-code figure's runs are reported as the main figure's are, so the Replays page says "may be higher", not "not settled".
  assert.deepEqual([r.broadSettled, r.broadPending, r.broadBounded, r.broadValued], [false, 0, { 'few-at-a-time': 2 }, 3]);
  assert.ok(r.warnings?.includes('The same code as the TIME token figure leaves out what a bounded adapter did not get to (few-at-a-time did not get to 2 of 3 deployments), so it may be higher.'), JSON.stringify(r.warnings));
  assert.ok(r.warnings?.some((w) => /^Valuation adapter few-at-a-time is bounded .* did not get to 2 of 3 deployments, so their values may be higher\. The replay does not wait for it/.test(w)));
  assert.ok(!r.warnings?.some((w) => /^Values did not settle/.test(w)), 'not reported as unsettled values');
  assert.equal(networkCalls, 0);
});

test('a settle run that fails keeps the run before it, and the report says why the runs stopped', async () => {
  // Pass 2 cannot even start (the block's time is gone and the RPC is down): the replay must not lose pass 1.
  const key = `blockts:1:${ERC2771_BLOCK}`;
  const ts = db.kvGet<number>(key);
  const before = networkCalls;
  let calls = 0;
  reg.registerValuationAdapter({
    id: 'then-down',
    value: async (_c, addresses, _b, ctx) => {
      if (++calls === 1) {
        ctx.skip?.([...addresses]);
        d.prepare('DELETE FROM kv WHERE k = ?').run(key);
      }
      return new Map();
    },
  });
  const lines: string[] = [];
  const r = await logSink.run(
    (l) => {
      lines.push(l);
      if (/settle run 2 failed/.test(l)) db.kvSet(key, ts); // back for the next query of the replay
    },
    () => runReplay('erc2771-multicall-2023', { skipIngest: true }),
  );
  assert.ok(lines.some((l) => /replay erc2771-multicall-2023 \(signature\): settle run 2 failed \(.*\); the report keeps run 1$/.test(l)), lines.join('\n'));
  assert.deepEqual([r.passes, r.settleStop, r.pending, r.settled], [1, 'failed', 3, false]);
  assert.match(r.summary, /^Values not settled after 1 run\(s\) \(run 2 failed, so the report keeps run 1\): 3 of 3 listed values incomplete/m);
  assert.equal(networkCalls, before + 1, 'the one block-time read that failed');
});

test("a figure whose runs left parts they wait for, besides a bounded adapter's gaps, is not settled and says both (summary and report)", async () => {
  // Registered last: it never answers, so every run of every later replay in this file would stay unsettled.
  reg.registerValuationAdapter({
    id: 'never',
    value: async (_c, addresses, _b, ctx) => {
      ctx.skip?.([...addresses]);
      return new Map();
    },
  });
  process.env.BLAST_REPLAY_SETTLE_PASSES = '1';
  try {
    const r = await runReplay('erc2771-multicall-2023', { skipIngest: true });
    assert.deepEqual([r.broadSettled, r.broadPending, r.broadBounded, r.broadValued], [false, 3, { 'few-at-a-time': 2 }, 3]);
    assert.match(r.summary, /^Same code as the TIME token: 3 deployments, \$1\.5k \(not settled: some values incomplete; few-at-a-time did not get to 2 of 3 deployments, bounded, not waited for\)\.$/m);
    assert.ok(
      r.warnings?.includes('The same code as the TIME token figure is not settled: some of its values are incomplete (and few-at-a-time did not get to 2 of 3 deployments, bounded), so it may be higher (see broadWarnings).'),
      JSON.stringify(r.warnings),
    );
  } finally {
    delete process.env.BLAST_REPLAY_SETTLE_PASSES;
  }
});
