import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

// Valuation: 'latest' reuses only recent values, every value on a chain shares one block, adapters dedupe per
// address, adapter answers are cached and shown by every view, timeouts keep partial answers, and a block beyond the
// head is a 400. The network is mocked: RPC methods on the shared pool, DefiLlama through a fetch stub.
const env = prepareEnv({ features: 'none', env: { BLAST_ADAPTER_TIMEOUT_MS: '300' } });
after(env.cleanup);
const { db, d } = await bootTest(env);

const reg = await import('../src/core/registry.ts');
const engine = await import('../src/query/engine.ts');
const val = await import('../src/value/valuation.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { contractDetail } = await import('../src/server/routes-core.ts');

const HEAD = 20_000_000;
const TS0 = 1_700_000_000;
const NOW = Math.floor(Date.now() / 1000);
/** Block n's time: blocks near HEAD are "now", older ones are long ago. */
const tsOf = (n: number) => (n >= HEAD - 100 ? NOW - (HEAD - n) * 12 : TS0 - 20_000_000 + n);

const pool = rpc(1);
const real = { batch: pool.batch, block: pool.block, blockNumber: pool.blockNumber, fetch: globalThis.fetch };
let balanceWei = 10n ** 18n; // every address holds 1 ETH
let rpcCalls = 0;
pool.blockNumber = async () => HEAD;
pool.block = async (tag) => {
  const n = tag === 'latest' ? HEAD : tag;
  if (n > HEAD) throw Object.assign(new Error(`chain 1: block ${n} not found`), { notFound: true });
  return { number: n, timestamp: tsOf(n) };
};
pool.batch = async (reqs) => {
  rpcCalls += reqs.length;
  return reqs.map((r) => (r.method === 'eth_getBalance' ? { result: `0x${balanceWei.toString(16)}` } : r.method === 'eth_call' ? { result: `0x${'0'.repeat(64)}` } : { error: { code: -1, message: 'not mocked' } }));
};
// DefiLlama: the native coin and WETH are $2000; no other token, and no contract that is not WETH, has a price.
const WETH9 = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
globalThis.fetch = (async (url: string | URL) => {
  const u = String(url);
  if (!u.startsWith('https://coins.llama.fi/')) throw new Error(`unexpected fetch ${u}`);
  const ids = decodeURIComponent(u.split('/').at(-1)!.split('?')[0]).split(',');
  const coins: Record<string, unknown> = {};
  for (const id of ids) {
    if (id === 'coingecko:ethereum') coins[id] = { price: 2000, symbol: 'ETH', decimals: 18 };
    if (id === `ethereum:${WETH9}`) coins[id] = { price: 2000, symbol: 'WETH', decimals: 18 };
  }
  return new Response(JSON.stringify({ coins }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
after(() => {
  Object.assign(pool, { batch: real.batch, block: real.block, blockNumber: real.blockNumber });
  globalThis.fetch = real.fetch;
});

const A = `0x${'a'.repeat(40)}`;
const B = `0x${'b'.repeat(40)}`;
const C = `0x${'c'.repeat(40)}`;
for (const [a, name] of [
  [A, 'PoolA'],
  [B, 'PoolB'],
  [C, 'PoolC'],
] as const)
  seedContract(d, { chain: 1, address: a, name, sources: `S-${name}`, code: `H-${name}` });
d.prepare("INSERT INTO features(chain_id, address, feature) SELECT 1, address, 'test:pool' FROM contracts").run();

const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, 0, ?, ?, ?)');
const cache = (a: string, block: number, usd: number) => put.run(a, block, usd, JSON.stringify(usd ? [{ symbol: 'ETH', amount: usd / 2000, usd }] : []), NOW, tsOf(block));

beforeEach(() => {
  d.exec('DELETE FROM valuations; DELETE FROM valuation_extras');
  balanceWei = 10n ** 18n;
  rpcCalls = 0;
});

test("'latest' never reuses a historical value computed recently (the cache judges the block's age, not the row's)", async () => {
  cache(A, 17_802_130, 46_500_000); // the Vyper preset's block, valued a minute ago
  const latest = await val.valueAt(1, [A], 'latest');
  assert.equal(latest.get(A)?.block, HEAD - 2, 'valued at the head, not at the historical block');
  assert.equal(latest.get(A)?.heldUsd, 2000);
  // and the historical value is still there for historical questions
  assert.equal((await val.valueAt(1, [A], 17_802_130)).get(A)?.heldUsd, 46_500_000);
  // a value at an explicit recent block is fresh: 'latest' reuses it (no RPC)
  rpcCalls = 0;
  cache(B, HEAD - 5, 777);
  const again = await val.valueAt(1, [B], 'latest');
  assert.equal(again.get(B)?.block, HEAD - 5);
  assert.equal(again.get(B)?.heldUsd, 777);
  assert.equal(rpcCalls, 0);
});

test("'latest' values every address of a chain at one block, and the result's blocks name it", async () => {
  cache(A, HEAD - 10, 100);
  cache(B, HEAD - 10, 200);
  cache(C, HEAD - 50, 300); // fresh too, but another block: re-valued at the block most addresses share
  const v = await val.valueChain(1, [A, B, C], 'latest');
  assert.equal(v.block, HEAD - 10);
  assert.deepEqual(
    [...v.values.values()].map((x) => x.block),
    [HEAD - 10, HEAD - 10, HEAD - 10],
  );
  assert.equal(v.values.get(C)?.heldUsd, 2000, 'C re-valued at HEAD - 10');
  const res = await engine.runQuery({ features: ['test:pool'], value: true });
  assert.deepEqual(res.blocks, { '1': HEAD - 10 });
  assert.equal(res.block, HEAD - 10);
  assert.ok(res.results.every((r) => r.totalUsd > 0));
});

test('a value computed without tokenSelf is never cached as the contract value', async () => {
  await val.valueAt(1, [A], 'latest', { tokenSelf: false });
  assert.equal(d.prepare('SELECT COUNT(*) n FROM valuations').get()!.n, 0);
  await val.valueAt(1, [A], 'latest');
  assert.equal(d.prepare('SELECT COUNT(*) n FROM valuations').get()!.n, 1);
});

test('a block beyond the head is a 400 that names the head (before any matching work)', async () => {
  await assert.rejects(val.valueAt(1, [A], HEAD + 5), (e: Error & { status?: number }) => {
    assert.equal(e.status, 400);
    assert.match(e.message, new RegExp(`block ${HEAD + 5} is beyond Ethereum's head \\(${HEAD}\\)`));
    return true;
  });
  await assert.rejects(engine.runQuery({ features: ['test:pool'], block: 527_548_488 }), (e: Error & { status?: number }) => e.status === 400 && /beyond Ethereum's head/.test(e.message));
  assert.equal((await engine.runQuery({ features: ['test:pool'], block: 527_548_488, value: false })).results.length, 3, 'value: false does not need the block');
});

test('uncachedCount says how many valuations a query would start', async () => {
  cache(A, 500, 1);
  assert.equal(val.uncachedCount(1, [A, B, C], 500), 2);
  assert.equal(val.uncachedCount(1, [A, B, C], 'latest'), 3);
});

test("value at risk is max(held, issued), never the sum, and a token's balance of itself is not held value", async () => {
  seedContract(d, { chain: 1, address: WETH9, name: 'WETH9', sources: 'S-WETH', code: 'H-WETH' });
  d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'test:weth')").run(WETH9);
  const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`;
  const E18 = 10n ** 18n;
  const saved = pool.batch;
  // WETH holds 1000 ETH (what backs its supply) and 5 WETH sent to it by mistake; its supply is 1100 WETH.
  pool.batch = async (reqs) =>
    reqs.map((r) => {
      const [p] = r.params as [unknown];
      if (r.method === 'eth_getBalance') return { result: p === WETH9 ? word(1000n * E18) : '0x0' };
      if (r.method !== 'eth_call') return { error: { code: -1, message: 'not mocked' } };
      const { to, data } = p as { to: string; data: string };
      if (to === WETH9 && data === '0x18160ddd') return { result: word(1100n * E18) };
      if (to === WETH9 && data.startsWith('0x70a08231') && data.endsWith(WETH9.slice(2))) return { result: word(5n * E18) };
      return { result: '0x' }; // Multicall3 answers nothing here, so the reads fall back to plain calls
    });
  try {
    const block = HEAD - 30;
    const v = (await val.valueAt(1, [WETH9], block)).get(WETH9)!;
    assert.deepEqual(
      v.assets.map((x) => x.symbol),
      ['ETH'],
      'its 5 WETH are part of its own supply, not held value',
    );
    assert.equal(v.heldUsd, 2_000_000);
    assert.equal(v.tokenUsd, 2_200_000);
    const res = await engine.runQuery({ features: ['test:weth'], block });
    const row = res.results[0];
    assert.equal(row.totalUsd, 2_200_000, 'max(held $2M, issued $2.2M), not $4.2M');
    assert.deepEqual([row.heldUsd, row.tokenUsd], [2_000_000, 2_200_000], 'both figures stay visible');
    assert.equal(res.totalUsd, 2_200_000);
    assert.equal(JSON.parse(engine.readCommitment(res.commitment!.id)!.canonical).list[0][2], 2_200_000, 'the commitment lists the same value');
    assert.equal(val.combine(v).totalUsd, 2_200_000, 'the drawer and CLI value use the same rule');
    assert.equal(val.valueAtRisk(300, 100), 300);

    // A row cached before this rule (its own token among its assets) reads the same way.
    put.run(WETH9, 777, 2_010_000, JSON.stringify([{ symbol: 'ETH', amount: 1000, usd: 2_000_000 }, { symbol: 'WETH', amount: 5, usd: 10_000 }]), NOW, tsOf(777));
    d.prepare('UPDATE valuations SET token_usd = 2200000 WHERE address = ? AND block = 777').run(WETH9);
    db.kvSet('blockts:1:777', tsOf(777));
    const old = (await val.valueAt(1, [WETH9], 777)).get(WETH9)!;
    assert.deepEqual([old.heldUsd, old.assets.map((x) => x.symbol)], [2_000_000, ['ETH']]);
  } finally {
    pool.batch = saved;
    d.prepare('DELETE FROM contracts WHERE address = ?').run(WETH9);
    d.prepare('DELETE FROM features WHERE address = ?').run(WETH9);
    delete seen.countedFor[WETH9]; // the adapters registered below saw this query too
  }
});

test('a deposit receipt ranks on what it issued: the 2023 MIM-3LP3CRV-f gauge ($51.75M of staked LP) outranks the CRV/ETH pool', async () => {
  // The Vyper preset's block as the index priced it. The CRV/ETH pool holds ETH and CRV. The gauge holds only the LP
  // staked in it (not a major token, so nothing counts as held), and its receipt supply × price is that same stake:
  // on chain at this block, LP.balanceOf(gauge) == gauge.totalSupply() == 51,455,855 at $1.0058. Each row is valued at
  // what it custodies, so the gauge ranks first; this is the design, not a valuation error.
  const BLOCK = 17_802_130;
  const POOL = '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511';
  const GAUGE = '0xd8b712d29381748db89c36bca0138d7c75866ddf';
  const putRow = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, ?, ?, ?, ?, ?)');
  try {
    for (const a of [POOL, GAUGE]) {
      seedContract(d, { chain: 1, address: a, name: 'Vyper_contract', version: '0.2.15', sources: `S-${a}`, code: `H-${a}` });
      d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'test:shared-lock')").run(a);
    }
    const poolAssets = [
      { symbol: 'ETH', amount: 12_468.98, usd: 23_453_155.89 },
      { symbol: 'CRV', amount: 31_305_897.1, usd: 23_088_506.09 },
    ];
    putRow.run(POOL, BLOCK, 46_541_661.98, 0, JSON.stringify(poolAssets), NOW, tsOf(BLOCK));
    putRow.run(GAUGE, BLOCK, 0, 51_753_985.21, '[]', NOW, tsOf(BLOCK));
    const res = await engine.runQuery({ features: ['test:shared-lock'], block: BLOCK });
    assert.deepEqual(
      res.results.map((r) => [r.rank, r.address, Math.round(r.totalUsd)]),
      [
        [1, GAUGE, 51_753_985],
        [2, POOL, 46_541_662],
      ],
    );
    assert.deepEqual([res.results[0].heldUsd, res.results[0].tokenUsd], [0, 51_753_985.21], 'the gauge row shows its value is issued, not held');
    assert.deepEqual([res.results[1].heldUsd, res.results[1].tokenUsd], [46_541_661.98, 0]);
    assert.equal(rpcCalls, 0, 'both values came from the cache');
  } finally {
    for (const a of [POOL, GAUGE]) {
      d.prepare('DELETE FROM contracts WHERE address = ?').run(a);
      d.prepare('DELETE FROM features WHERE address = ?').run(a);
      delete seen.countedFor[a]; // the adapters registered below saw this query too
    }
  }
});

test("the drawer's value is the newest block's, not whichever was priced last; a search's block can be asked for", async () => {
  cache(A, HEAD - 2, 5); // the current value, priced an hour ago
  d.prepare('UPDATE valuations SET computed_at = ? WHERE address = ? AND block = ?').run(NOW - 3600, A, HEAD - 2);
  cache(A, 17_802_130, 46_500_000); // a 2023 search, priced just now
  const now = contractDetail(1, A)!;
  assert.equal(now.valuation?.block, HEAD - 2);
  assert.equal(now.valuation?.total_usd, 5);
  assert.equal('valuationAt' in now, false);
  const then = contractDetail(1, A, { block: 17_802_130 })!;
  assert.equal(then.valuation?.block, HEAD - 2);
  assert.equal(then.valuationAt?.block, 17_802_130);
  assert.equal(then.valuationAt?.total_usd, 46_500_000);
  assert.equal(contractDetail(1, A, { block: 123 })!.valuationAt, null);
});

test('multiCall and plainCalls are exported for adapters', async () => {
  const out = await val.multiCall(1, [{ target: A, data: '0x18160ddd' }], 100);
  assert.deepEqual(out, [`0x${'0'.repeat(64)}`]);
  assert.equal(typeof val.plainCalls, 'function');
});

/* ------------------------------------------------------------------ reads that got no answer */

const wordOf = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`;
/** What RpcPool.batch returns for an item still unanswered after its re-asks, and a rate-limit answer. */
const DROPPED = { error: { code: -1, message: 'missing response' } };
const LIMITED = { error: { code: -32005, message: 'project ID request rate exceeded' } };

test('callAnswer: only an answer may be read as zero; a call that got none is unknown', () => {
  assert.equal(val.callAnswer({ result: wordOf(5n) }), wordOf(5n));
  assert.equal(val.callAnswer({ result: '0x' }), null, 'no data: an answer (no such function, or no code)');
  for (const error of [
    { code: 3, message: 'execution reverted' },
    { code: -32000, message: 'execution reverted' },
    { code: -32000, message: 'out of gas' },
    { code: -32000, message: 'invalid opcode: INVALID' },
    { code: -32000, message: 'stack underflow (0 <=> 1)' },
  ])
    assert.equal(val.callAnswer({ error }), null, error.message);
  for (const r of [DROPPED, LIMITED, { error: { code: -32000, message: 'header not found' } }, { error: { code: -32000, message: 'missing trie node abc (path ) state abc is not available' } }, { result: 'nonsense' }, undefined])
    assert.equal(val.callAnswer(r), undefined, JSON.stringify(r));
});

test('a balance or supply read the RPC did not answer is unknown, never zero: not cached, unsettled with a warning, read again next time', async () => {
  const BLOCK = 900; // before Multicall3: plain eth_calls
  db.kvSet(`blockts:1:${BLOCK}`, tsOf(BLOCK));
  const saved = pool.batch;
  let healthy = false;
  // A's eth_getBalance is dropped; B's totalSupply() is rate-limited; C is read in full. Every address holds 3 ETH.
  pool.batch = async (reqs) => {
    rpcCalls += reqs.length;
    return reqs.map((r) => {
      const [p] = r.params as [unknown];
      if (r.method === 'eth_getBalance') return !healthy && p === A ? DROPPED : { result: `0x${(3n * 10n ** 18n).toString(16)}` };
      if (r.method !== 'eth_call') return { error: { code: -1, message: 'not mocked' } };
      const { to, data } = p as { to: string; data: string };
      return !healthy && to === B && data === '0x18160ddd' ? LIMITED : { result: wordOf(0n) };
    });
  };
  const rows = () => (d.prepare('SELECT address, held_usd FROM valuations WHERE block = ? ORDER BY address').all(BLOCK) as { address: string; held_usd: number }[]).map((r) => [r.address, r.held_usd]);
  try {
    const v = await val.valueChain(1, [A, B, C], BLOCK);
    assert.equal(v.settled, false);
    assert.ok(
      v.warnings.some((w) => /^Balance or supply reads got no answer for 2 of 3 contract\(s\) on Ethereum: the RPC dropped or rate-limited them this time, so those values are incomplete \(not cached\)\. They are valued again next time\.$/.test(w)),
      v.warnings.join(' | '),
    );
    assert.equal(v.values.get(A)?.heldUsd, 0, "this call's value of A lacks the balance it could not read");
    assert.equal(v.values.get(B)?.heldUsd, 6_000, "B's balance was read, its supply was not");
    assert.deepEqual(rows(), [[C, 6_000]], 'only the value read in full is cached');
    assert.equal(val.uncachedCount(1, [A, B, C], BLOCK), 2, 'the next query values A and B again');
    const res = await engine.runQuery({ features: ['test:pool'], block: BLOCK });
    assert.equal(res.settled, false, 'a query says its values are not complete');
    assert.ok(res.warnings.some((w) => /^Balance or supply reads got no answer for 2 of 2 contract\(s\) on Ethereum/.test(w)), res.warnings.join(' | '));
    healthy = true;
    const again = await val.valueChain(1, [A, B, C], BLOCK);
    assert.equal(again.settled, true);
    assert.deepEqual(again.warnings, []);
    assert.equal(again.values.get(A)?.heldUsd, 6_000, 'the real balance once the provider answers');
    assert.deepEqual(rows(), [
      [A, 6_000],
      [B, 6_000],
      [C, 6_000],
    ]);
  } finally {
    pool.batch = saved;
  }
});

test('multiCall: an aggregate3 the RPC did not answer leaves its calls unknown, never fanned out into plain calls; one that failed in the EVM runs as plain calls', async () => {
  const { encodeFunctionResult, parseAbi } = await import('viem');
  const { getChain } = await import('../src/chains.ts');
  const MC = getChain(1).multicall3.address.toLowerCase();
  const abi = parseAbi([
    'struct Call3 { address target; bool allowFailure; bytes callData; }',
    'struct Result { bool success; bytes returnData; }',
    'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  ]);
  const BLOCK = HEAD - 60; // after Multicall3's deployment
  const saved = pool.batch;
  let mode: 'dropped' | 'oog' | 'ok' = 'dropped';
  const plain: string[] = [];
  pool.batch = async (reqs) =>
    reqs.map((r) => {
      const { to } = (r.params as [{ to: string; data: string }])[0];
      if (to.toLowerCase() === MC) {
        if (mode === 'dropped') return DROPPED;
        if (mode === 'oog') return { error: { code: -32000, message: 'out of gas' } };
        return {
          result: encodeFunctionResult({
            abi,
            functionName: 'aggregate3',
            result: [
              { success: true, returnData: wordOf(7n) as `0x${string}` },
              { success: false, returnData: '0x' },
              { success: true, returnData: '0x' },
            ],
          }),
        };
      }
      plain.push(to);
      return to === B ? { error: { code: 3, message: 'execution reverted' } } : to === C ? DROPPED : { result: wordOf(9n) };
    });
  try {
    const calls = [A, B, C].map((target) => ({ target, data: '0x18160ddd' as const }));
    assert.deepEqual(await val.multiCall(1, calls, BLOCK), [undefined, undefined, undefined]);
    assert.deepEqual(plain, [], 'no plain eth_call while the provider is not answering');
    mode = 'oog';
    assert.deepEqual(await val.multiCall(1, calls, BLOCK), [wordOf(9n), null, undefined], 'plain calls: an answer, a revert, no answer');
    assert.deepEqual(plain, [A, B, C]);
    mode = 'ok';
    assert.deepEqual(await val.multiCall(1, calls, BLOCK), [wordOf(7n), null, null], 'a sub-call that failed or returned nothing is an answer');
    assert.deepEqual(await val.plainCalls(1, [], BLOCK), []);
  } finally {
    pool.batch = saved;
  }
});

test('progress: valuing says how many addresses need a fresh value before any RPC call, then after every step of 50', async () => {
  const many = Array.from({ length: 120 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`);
  const BLOCK = 950;
  db.kvSet(`blockts:1:${BLOCK}`, tsOf(BLOCK));
  const seen: [number, number, string][] = [];
  let firstRpcAt = -1;
  const saved = pool.batch;
  pool.batch = async (reqs) => {
    if (firstRpcAt < 0) firstRpcAt = seen.length;
    return saved(reqs);
  };
  try {
    await val.valueChain(1, many, BLOCK, { adapters: false, progress: (done, total, phase) => seen.push([done, total, phase]) });
    assert.deepEqual(seen[0], [0, 120, 'core']);
    assert.equal(firstRpcAt, 1, 'said before the first RPC call');
    assert.equal(seen.length, 4, 'then once per step of 50 addresses');
    assert.ok(seen.every((s, i) => i === 0 || s[0] > seen[i - 1][0]));
    assert.deepEqual(seen.at(-1), [120, 120, 'core']);
    // The query engine turns it into its 'valuing' stage at once.
    const stages: { stage: string; done?: number; total?: number }[] = [];
    await engine.runQuery({ features: ['test:pool'], block: 960 }, { progress: (p) => stages.push(p) });
    const valuing = stages.filter((p) => p.stage === 'valuing');
    assert.deepEqual([valuing[0]?.done, valuing[0]?.total], [0, 3]);
  } finally {
    pool.batch = saved;
  }
});

/* ------------------------------------------------------------------ adapters */

const T = `0x${'7'.repeat(40)}`; // a long-tail token two adapters both see
const U = `0x${'8'.repeat(40)}`;
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const asked: Record<string, string[][]> = { first: [], second: [], slow: [] };
const seen: { countedFor: Record<string, string[]>; countedTokensHasT: boolean } = { countedFor: {}, countedTokensHasT: false };

reg.registerValuationAdapter({
  id: 'first',
  value: async (_c, addresses) => {
    asked.first.push([...addresses]);
    // T for A only (plus WETH, which the core already counts: dropped)
    return new Map(addresses.filter((a) => a === A).map((a) => [a, [{ symbol: 'T', amount: 1, usd: 1_000, token: T }, { symbol: 'WETH', amount: 1, usd: 9_999, token: WETH }]]));
  },
});
reg.registerValuationAdapter({
  id: 'second',
  value: async (_c, addresses, _b, ctx) => {
    asked.second.push([...addresses]);
    seen.countedTokensHasT = ctx.countedTokens.has(T);
    for (const a of addresses) seen.countedFor[a] = [...ctx.countedFor(a)].filter((t) => t === T);
    // T for A (already counted by "first" for A: dropped) and for B (not counted for B: kept), U for B, T twice for C
    return new Map([
      [A, [{ symbol: 'T', amount: 1, usd: 1_000, token: T }]],
      [B, [{ symbol: 'T', amount: 2, usd: 2_000, token: T }, { symbol: 'U', amount: 3, usd: 3_000, token: U }]],
      [C, [{ symbol: 'T', amount: 1, usd: 50, token: T }, { symbol: 'T', amount: 1, usd: 50, token: T }]],
    ]);
  },
});

test('adapters: a token one adapter reports for one address is still counted for every other address', async () => {
  cache(A, 400, 10);
  cache(B, 400, 0);
  cache(C, 400, 0);
  db.kvSet('blockts:1:400', tsOf(400));
  const v = await val.valueChain(1, [A, B, C], 400);
  assert.deepEqual(v.warnings, []);
  assert.deepEqual(v.extras.get(A), [{ symbol: 'T', amount: 1, usd: 1_000, token: T, source: 'first' }], 'WETH dropped, the second T dropped');
  assert.deepEqual(
    v.extras.get(B)!.map((x) => [x.symbol, x.usd, x.source]),
    [
      ['T', 2_000, 'second'],
      ['U', 3_000, 'second'],
    ],
    'B keeps T although "first" reported T for A',
  );
  assert.deepEqual(
    v.extras.get(C)!.map((x) => x.usd),
    [50],
    'one asset per token and address',
  );
  assert.equal(seen.countedTokensHasT, false, 'countedTokens is what the core counts for everyone');
  assert.deepEqual(seen.countedFor, { [A]: [T], [B]: [], [C]: [] }, 'countedFor is per address');

  const res = await engine.runQuery({ features: ['test:pool'], block: 400 });
  const row = (a: string) => res.results.find((r) => r.address === a)!;
  assert.equal(row(B).heldUsd, 5_000);
  assert.equal(row(A).heldUsd, 1_010);
});

test('adapter answers are cached per block, and the drawer, CLI value and /api/index show the same number as a query', async () => {
  for (const k of Object.keys(asked)) asked[k].length = 0;
  cache(A, 400, 10);
  cache(B, 400, 0);
  db.kvSet('blockts:1:400', tsOf(400));
  const first = await val.valueChain(1, [A, B], 400);
  assert.equal(asked.first.length, 1);
  const again = await val.valueChain(1, [A, B], 400);
  assert.equal(asked.first.length, 1, 'answered from the cache');
  assert.deepEqual([...again.extras], [...first.extras]);
  assert.equal(d.prepare("SELECT assets FROM valuation_extras WHERE address = ? AND adapter = 'first'").get(B)!.assets, '[]', 'no answer is cached as holding nothing');

  // The contract drawer: the stored valuation with the adapters merged in, as the query shows it.
  const detail = contractDetail(1, A)!;
  assert.equal(detail.valuation?.held_usd, 1_010);
  assert.deepEqual(
    detail.valuation?.assets.map((x) => [x.symbol, x.source ?? null]),
    [
      ['T', 'first'],
      ['ETH', null],
    ],
  );
  const res = await engine.runQuery({ features: ['test:pool'], block: 400 });
  assert.equal(res.results.find((r) => r.address === A)!.totalUsd, detail.valuation!.held_usd + detail.valuation!.token_usd);
  const combined = val.combine(again.values.get(B), again.extras.get(B));
  assert.equal(combined.totalUsd, 5_000);
});

test('an adapter that times out keeps the partial answer it returns when aborted, with a warning; the rest is not cached', async () => {
  reg.registerValuationAdapter({
    id: 'slow',
    value: (_c, addresses, _b, ctx) =>
      new Promise((resolve) => {
        asked.slow.push([...addresses]);
        assert.ok(ctx.deadline > Date.now(), 'a deadline in the future');
        // A is done at once; then it waits until aborted and returns what it has.
        const partial = new Map([[A, [{ symbol: 'SLOW', amount: 1, usd: 5, token: `0x${'5'.repeat(40)}` }]]]);
        ctx.signal.addEventListener('abort', () => resolve(partial));
      }),
  });
  cache(A, 600, 0);
  cache(B, 600, 0);
  db.kvSet('blockts:1:600', tsOf(600));
  const t0 = Date.now();
  const v = await val.valueChain(1, [A, B], 600);
  assert.ok(Date.now() - t0 < 3_000);
  assert.deepEqual(v.extras.get(A)?.find((x) => x.symbol === 'SLOW')?.usd, 5, 'the partial answer counts');
  assert.ok(v.warnings.some((w) => /Valuation adapter slow timed out after 0.3 s on Ethereum; kept the partial answer it returned \(1 of 2 addresses\)/.test(w)));
  assert.ok(d.prepare("SELECT 1 FROM valuation_extras WHERE adapter = 'slow' AND address = ?").get(A));
  assert.equal(d.prepare("SELECT 1 FROM valuation_extras WHERE adapter = 'slow' AND address = ?").get(B), undefined, 'B was not answered: asked again next time');
  asked.slow.length = 0;
  await val.valueChain(1, [A, B], 600);
  assert.deepEqual(asked.slow, [[B]]);
});

test('an adapter that timed out with nothing, one that failed this time and one that cannot run on the chain at all are worded apart', async () => {
  reg.registerValuationAdapter({ id: 'silent', value: () => new Promise(() => undefined) });
  reg.registerValuationAdapter({
    id: 'broken',
    value: async () => {
      throw new Error('upstream answered HTTP 503.');
    },
  });
  reg.registerValuationAdapter({
    id: 'nowhere',
    value: async () => {
      // The adapter's own word that it can never run here, as configured (no route to its data on this chain).
      throw Object.assign(new Error('no route to its data source on this chain'), { unavailable: true });
    },
  });
  cache(A, 1_000, 0);
  db.kvSet('blockts:1:1000', tsOf(1_000));
  const v = await val.valueChain(1, [A], 1_000);
  assert.ok(v.warnings.includes('Valuation adapter silent timed out after 0.3 s on Ethereum and returned nothing; its addresses are valued again next time.'), v.warnings.join(' | '));
  assert.ok(!v.warnings.some((w) => w.startsWith('Valuation adapter silent failed')));
  // A failure is of this call only (asked again next time); "cannot run on" is the adapter's own word that it never will.
  assert.ok(v.warnings.includes('Valuation adapter broken failed on Ethereum: upstream answered HTTP 503; its addresses are valued again next time.'), v.warnings.join(' | '));
  assert.ok(v.warnings.includes('Valuation adapter nowhere cannot run on Ethereum: no route to its data source on this chain'), v.warnings.join(' | '));
  assert.deepEqual([...v.unavailable], [['nowhere', 'no route to its data source on this chain']], 'only the one that said so');
  // Each of them left A without an answer: unanswered, not settled, nothing stored.
  assert.deepEqual(v.unanswered.get(A), ['silent', 'broken', 'nowhere']);
  assert.equal(v.settled, false);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM valuation_extras WHERE adapter IN ('broken', 'nowhere') AND address = ?").get(A)?.n, 0);
});
