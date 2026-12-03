import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeAbiParameters, keccak256, toFunctionSelector, type Hex } from 'viem';
import { inspectPublicPool } from '../src/features/lp-pools/reserves.ts';
import type { PublicPool } from '../src/features/lp-pools/cache.ts';
import type { RpcReq, RpcRes } from '../src/sources/rpc.ts';

const block = 20_000_000;
const poolId = '0x0000000000000000000000000000000000000100';
const tokenA = '0x0000000000000000000000000000000000000011';
const tokenB = '0x0000000000000000000000000000000000000022';
const zero = '0x0000000000000000000000000000000000000000';
const nativePlaceholder = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const price = 2n ** 96n;
const pool: PublicPool = { chainId: 1, id: poolId, dex: 'uniswap', liquidityUsd: 99,
  tokens: [{ symbol: 'USDC', address: tokenA }, { symbol: 'WETH', address: tokenB }] };
const words = (...values: (bigint | number | Hex)[]) => ({ result: '0x' + values.map((value) => (
  typeof value === 'string' ? value.slice(2) : value.toString(16)).padStart(64, '0')).join('') });
const reverted = { error: { code: 3, message: 'execution reverted' } };

function reader(resolve: (call: { to: string; data: string; gas: string }) => RpcRes) {
  const calls: string[] = [];
  return { calls, blockNumber: async () => block, batch: async (requests: RpcReq[]) => requests.map((request) => {
    assert.equal(request.method, 'eth_call');
    assert.equal(request.params[1], `0x${block.toString(16)}`);
    const tx = request.params[0] as { to: string; data: string; gas: string };
    assert.ok(BigInt(tx.gas) <= 8_000_000n);
    calls.push(tx.data.slice(0, 10));
    return resolve(tx);
  }) };
}

function pairResponse(to: string, data: string) {
  if (data === toFunctionSelector('token0()')) return words(tokenA);
  if (data === toFunctionSelector('token1()')) return words(tokenB);
  if (data === toFunctionSelector('decimals()')) return words(to === tokenA ? 6 : 18);
  return reverted;
}

test('V2 checks token identity and converts pinned reserves by the tokens’ decimals', async () => {
  const rpc = reader(({ to, data }) => data === toFunctionSelector('getReserves()') ? words(12_500_001, 9n * 10n ** 18n, 123) : pairResponse(to, data));
  const good = await inspectPublicPool(pool, rpc);
  assert.equal(good.protocol, 'v2');
  assert.equal(good.block, block);
  assert.deepEqual(good.assets, [{ symbol: 'USDC', amount: '12.500001' }, { symbol: 'WETH', amount: '9' }]);
  const mismatched = await inspectPublicPool({ ...pool, tokens: [{ symbol: 'other', address: zero }, pool.tokens[1]] }, rpc);
  assert.equal(mismatched.status, 'unsupported');
  assert.deepEqual(mismatched.assets, []);
});

test('V3 uses token balances at the pool, with price and in-range liquidity separate from balances', async () => {
  const rpc = reader(({ to, data }) => {
    if (data === toFunctionSelector('slot0()')) return words(price, 0, 0, 0, 0, 0, 1);
    if (data.startsWith(toFunctionSelector('balanceOf(address)'))) {
      assert.equal(data.slice(-40), pool.id.slice(2));
      return words(to === tokenA ? 0 : 7n * 10n ** 18n);
    }
    if (data === toFunctionSelector('liquidity()')) return words(44);
    return pairResponse(to, data);
  });
  const result = await inspectPublicPool(pool, rpc);
  assert.equal(result.protocol, 'v3');
  assert.equal(result.activeLiquidity, '44');
  assert.equal(result.sqrtPriceX96, price.toString());
  assert.deepEqual(result.assets, [{ symbol: 'USDC', amount: '0' }, { symbol: 'WETH', amount: '7' }]);
});

test('Curve verifies the market tokens and reads native and ERC-20 coin balances', async () => {
  const rpc = reader(({ to, data }) => {
    const index = Number(BigInt(`0x${data.slice(10) || '0'}`));
    if (data.startsWith(toFunctionSelector('coins(uint256)'))) return index === 0 ? words(nativePlaceholder) : index === 1 ? words(tokenA) : reverted;
    if (data.startsWith(toFunctionSelector('balances(uint256)'))) return index === 0 ? words(10n ** 18n) : index === 1 ? words(2_000_000) : reverted;
    return pairResponse(to, data);
  });
  const result = await inspectPublicPool({ ...pool, dex: 'curve', tokens: [pool.tokens[0], { symbol: 'ETH', address: zero }] }, rpc);
  assert.equal(result.protocol, 'curve');
  assert.deepEqual(result.assets, [{ symbol: 'ETH', amount: '1' }, { symbol: 'USDC', amount: '2' }]);
});

const key = encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
  [tokenA, tokenB, 500, 10, zero]);
const lensSelector = toFunctionSelector('getPoolTVL(address,(address,address,uint24,int24,address))');
const v4Pool: PublicPool = { ...pool, id: keccak256(key), v4: true };

test('V4 verifies the full key and uses the pinned official ReservesLens result', async () => {
  const rpc = reader(({ to, data }) => {
    if (data.startsWith(toFunctionSelector('poolKeys(bytes25)'))) {
      assert.equal(data.slice(10), v4Pool.id.slice(2, 52).padEnd(64, '0'));
      return { result: key };
    }
    if (data.startsWith(lensSelector)) {
      assert.equal(to, '0x0000001b173c3bbf3984d417d8614e3eed34865b');
      assert.ok(data.endsWith(key.slice(2)));
      return words(8_000_000, 10n ** 18n, 0, 0, 0, 0, price, 0, 999, block, zero, 0, 0, 0);
    }
    return pairResponse(to, data);
  });
  const result = await inspectPublicPool(v4Pool, rpc);
  assert.equal(result.protocol, 'v4');
  assert.equal(result.block, block);
  assert.equal(result.activeLiquidity, '999');
  assert.deepEqual(result.assets, [{ symbol: 'USDC', amount: '8' }, { symbol: 'WETH', amount: '1' }]);
});

test('V4 rejects a mismatched full ID and returns active state alone', async () => {
  const rpc = reader(({ data }) => {
    if (data.startsWith(toFunctionSelector('poolKeys(bytes25)'))) return { result: key };
    if (data.startsWith(toFunctionSelector('getSlot0(bytes32)'))) return words(price, 0, 0, 0);
    if (data.startsWith(toFunctionSelector('getLiquidity(bytes32)'))) return words(100);
    return reverted;
  });
  const changedId = `${v4Pool.id.slice(0, 52)}${'00'.repeat(7)}`;
  const result = await inspectPublicPool({ ...v4Pool, id: changedId }, rpc);
  assert.equal(result.protocol, 'v4');
  assert.equal(result.activeLiquidity, '100');
  assert.deepEqual(result.assets, []);
  assert.equal(rpc.calls.includes(lensSelector), false);

  const unknown = reader(() => { throw new Error('RPC must not be used for unknown singletons'); });
  assert.equal((await inspectPublicPool({ ...v4Pool, v4: undefined }, unknown)).status, 'unsupported');
  assert.deepEqual(unknown.calls, []);
});
