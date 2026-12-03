import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool, Ranking } from '../src/features/lp-pools/cache.ts';
import { prepareEnv } from './helpers.ts';

const env = prepareEnv({ features: 'none', env: { INFURA_PROJECT_IDS: '' } });
after(env.cleanup);
const { createManagedLiquidityMeasurer } = await import('../src/features/incident/managed-market.ts');
const { SEL } = await import('../src/features/valuation/evm.ts');

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const word = (n: bigint) => ({ ok: true, data: `0x${n.toString(16).padStart(64, '0')}` });
const v2 = addr(16);
const v3 = addr(17);
const holder = addr(18);
const curvePool = '0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7';
const curveLp = '0x6c3f90f043a72fa612cbac8115ee7e52bde6e490';
const sample = (id: string, dex: string, liquidityUsd: number, chainId = 1, block = 20): Pool =>
  ({ id, dex, liquidityUsd, chainId, block, tokens: [] });
const ranking = (pools: Pool[], block = 20, options: { partial?: boolean; stale?: boolean } = {}): Ranking => ({
  source: 'Infura', limitPerChain: 100, pools,
  coverage: [{ chainId: 1, block, fetchedAt: 1_700_000_123_456, partial: options.partial ?? false, stale: options.stale ?? false }],
});

test('verified holders and listed pools receive distinct pinned values from canonical fungible LP tokens', async () => {
  const snapshot = ranking([
    sample(v2, 'Uniswap V2', 1005.1),
    sample(v3, 'Uniswap V3', 700),
    sample(curvePool, 'Curve', 600),
    sample(addr(19), 'Curve', 900),
    sample(addr(20), 'Uniswap V2', 1000, 1, 21),
    sample(addr(21), 'Uniswap V2', 1000, 8453),
  ]);
  let reads = 0;
  const measure = createManagedLiquidityMeasurer(async () => snapshot, async (chainId, calls, block) => {
    reads++;
    assert.equal(chainId, 1);
    assert.equal(block, 20);
    assert.equal(calls.length, 8);
    assert.deepEqual(new Set(calls.map(({ target }) => target)), new Set([v2, curveLp]));
    return calls.map(({ target, data }) => {
      if (data === SEL.totalSupply) return word(target === v2 ? 80n : 200n);
      if (data === SEL.decimals) return word(18n);
      assert.ok(data.startsWith(SEL.balanceOf));
      const account = `0x${data.slice(-40)}`;
      assert.ok(account === holder || account === v3);
      return word(account === holder ? (target === v2 ? 10n : 50n) : 0n);
    });
  });
  const result = await measure([{ chainId: 1, address: holder }, { chainId: 1, address: v3 }, { chainId: 1, address: holder }]);
  assert.equal(reads, 1);
  assert.equal(result.length, 2);
  assert.deepEqual(result.find((row) => row.address === holder), {
    chainId: 1, address: holder, block: '20', recordedAt: 1_700_000_123, exposureStatus: 'ready',
    matchedPoolUsd: null, heldLpUsd: 275.6375, partial: false,
    positions: [
      { token: v2, backingPool: v2, heldRaw: '10', knownUsd: 125.6375, lpTokenMeta: { symbol: 'UNI-V2', decimals: 18 } },
      { token: curveLp, backingPool: curvePool, heldRaw: '50', knownUsd: 150, lpTokenMeta: { symbol: '3CRV', decimals: 18 } },
    ],
  });
  const matched = result.find((row) => row.address === v3)!;
  assert.equal(matched.matchedPoolUsd, 700);
  assert.equal(matched.heldLpUsd, 0);
});

test('malformed reads and over-supply balances cannot masquerade as zero holdings', async () => {
  const measure = createManagedLiquidityMeasurer(async () => ranking([sample(v2, 'Uniswap V2', 1000)]), async (_chain, calls) =>
    calls.map(({ data }) => data === SEL.totalSupply ? word(1n) : data === SEL.decimals ? word(18n)
      : data.endsWith(holder.slice(2)) ? { ok: true, data: `${word(0n).data}11` } : word(2n)));
  const rows = await measure([{ chainId: 1, address: holder }, { chainId: 1, address: v2 }, { chainId: 8453, address: holder }]);
  assert.equal(rows.find((row) => row.address === v2)?.matchedPoolUsd, 1000);
  assert.ok(rows.every((row) => row.heldLpUsd === null && row.partial));
  assert.equal(rows.find((row) => row.chainId === 8453)?.block, null);
});

test('shared scope and block coalesce measurements; stale fallback is limited to the same configured scope', async () => {
  let now = 0;
  let loads = 0;
  let reads = 0;
  let fail = false;
  let block = 20;
  const measure = createManagedLiquidityMeasurer(async () => {
    loads++;
    if (fail) throw new Error('RPC unavailable');
    return ranking([sample(v2, 'Uniswap V2', 1000, 1, block)], block);
  }, async (_chain, calls) => {
    reads++;
    return calls.map(({ data }) => word(data === SEL.totalSupply ? 4n : data === SEL.decimals ? 18n : 1n));
  }, () => now);
  const scope = [{ chainId: 1, address: holder }];
  assert.deepEqual(await measure([]), []);
  await assert.rejects(() => measure([{ chainId: 1, address: 'invalid' }]), /Invalid verified/);
  const [first, concurrent] = await Promise.all([measure(scope), measure(scope)]);
  assert.deepEqual(first, concurrent);
  assert.equal(first[0].heldLpUsd, 250);
  assert.equal(reads, 1);
  assert.equal(loads, 1);
  now += 60_000;
  assert.deepEqual(await measure(scope), first);
  assert.equal(loads, 2);
  assert.equal(reads, 1);
  now += 60_000;
  block++;
  assert.equal((await measure(scope))[0].block, '21');
  assert.equal(reads, 2);
  now += 60_000;
  fail = true;
  const [degraded] = await measure(scope);
  assert.equal(degraded.stale, true);
  assert.equal(degraded.partial, true);
  assert.equal(degraded.heldLpUsd, 250);
  const unrelated = await measure([{ chainId: 1, address: v3 }]);
  assert.equal(unrelated[0].address, v3);
  assert.equal(unrelated[0].heldLpUsd, null);
});
