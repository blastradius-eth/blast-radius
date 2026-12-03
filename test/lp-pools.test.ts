import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAbiParameters, encodeAbiParameters, keccak256, toFunctionSelector, type Hex } from 'viem';
import { prepareEnv } from './helpers.ts';
import type { RpcReq, RpcRes } from '../src/sources/rpc.ts';

const env = prepareEnv({ features: 'none' });
const { discoverPublicPools, DISCOVERY_DEPLOYMENTS, trackedAssets, V3_FEES, V4_TIERS } = await import('../src/features/lp-pools/source.ts');
const realFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error('discovery must use only the supplied pinned RPC reader'); };
after(() => { globalThis.fetch = realFetch; env.cleanup(); assert.equal(networkCalls, 0); });
const ZERO = '0x0000000000000000000000000000000000000000';
const block = 20_000_000;
const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;
const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
const addressResult = (value: string): RpcRes => ({ result: `0x${value.slice(2).padStart(64, '0')}` });
const slot = (price = 0n, tick = 0, protocolFee = 0, lpFee = 0): RpcRes => ({ result: encodeAbiParameters(
  [{ type: 'uint160' }, { type: 'int24' }, { type: 'uint24' }, { type: 'uint24' }], [price, tick, protocolFee, lpFee]) });
const GET_PAIR = toFunctionSelector('getPair(address,address)');
const GET_POOL = toFunctionSelector('getPool(address,address,uint24)');
const GET_SLOT = toFunctionSelector('getSlot0(bytes32)');
const calldata = (request: RpcReq) => request.params[0] as { to: Hex; data: Hex; gas: string };
const empty = (request: RpcReq): RpcRes => calldata(request).data.startsWith(GET_SLOT) ? slot() : addressResult(ZERO);

test('discovery uses a bounded fixed sample at one block and treats observed absences as complete checks', async () => {
  for (const [chainId, expected] of [[1, 110], [10, 110], [137, 90], [8453, 70], [42161, 110]]) {
    let calls = 0, batches = 0;
    const deployment = DISCOVERY_DEPLOYMENTS[chainId];
    const result = await discoverPublicPools(chainId, block, { batch: async (requests) => {
      batches++; assert.ok(requests.length > 0 && requests.length <= 40);
      for (const request of requests) {
        calls++; assert.equal(request.method, 'eth_call'); assert.equal(request.params[1], `0x${block.toString(16)}`);
        const { to, data, gas } = calldata(request);
        assert.ok([deployment.v2Factory, deployment.v3Factory, deployment.v4State].includes(to));
        assert.equal(gas, '0x1d4c0');
        if (to === deployment.v2Factory) assert.ok(data.startsWith(GET_PAIR));
        if (to === deployment.v3Factory) assert.ok(data.startsWith(GET_POOL));
        if (to === deployment.v4State) assert.ok(data.startsWith(GET_SLOT));
      }
      return requests.map(empty);
    } });
    assert.equal(calls, expected); assert.equal(batches, Math.ceil(expected / 40));
    assert.deepEqual(result, { pools: [], partial: false });
  }
  assert.equal(networkCalls, 0);
});

test('every successful fixed-sample pool is returned without an address-based cap, with verified V4 keys', async () => {
  let nextAddress = 1;
  const expectedV4 = new Map<string, { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string }>();
  const assets = [{ symbol: 'ETH', address: ZERO }, ...trackedAssets(1)];
  for (let i = 0; i < assets.length; i++) for (let j = i + 1; j < assets.length; j++) for (const tier of V4_TIERS) {
    const currencies = [assets[i].address, assets[j].address].sort();
    const key = { currency0: currencies[0], currency1: currencies[1], fee: tier.fee, tickSpacing: tier.tickSpacing, hooks: ZERO };
    const id = keccak256(encodeAbiParameters([{ type: 'tuple', components: [
      { type: 'address', name: 'currency0' }, { type: 'address', name: 'currency1' }, { type: 'uint24', name: 'fee' },
      { type: 'int24', name: 'tickSpacing' }, { type: 'address', name: 'hooks' },
    ] }], [key as any]));
    expectedV4.set(id, key);
  }
  const fees = new Set<number>();
  const result = await discoverPublicPools(1, block, { batch: async (requests) => requests.map((request) => {
    const { data } = calldata(request);
    if (data.startsWith(GET_SLOT)) {
      const id = `0x${data.slice(10)}`;
      assert.ok(expectedV4.has(id)); return slot(2n ** 96n, 0, 0, expectedV4.get(id)!.fee);
    }
    const args = `0x${data.slice(10)}` as Hex;
    if (data.startsWith(GET_POOL)) {
      const [a, b, fee] = decodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }], args);
      assert.ok(a.toLowerCase() < b.toLowerCase()); fees.add(fee);
    } else {
      const [a, b] = decodeAbiParameters([{ type: 'address' }, { type: 'address' }], args);
      assert.ok(a.toLowerCase() < b.toLowerCase());
    }
    return addressResult(address(nextAddress++));
  }) });
  assert.equal(result.partial, false); assert.equal(result.pools.length, 110);
  assert.equal(new Set(result.pools.map((pool) => pool.id)).size, 110);
  assert.equal(result.pools.filter((pool) => pool.dex === 'Uniswap V2').length, 10);
  assert.equal(result.pools.filter((pool) => pool.dex === 'Uniswap V3').length, 40);
  assert.equal(result.pools.filter((pool) => pool.dex === 'Uniswap V4').length, 60);
  assert.deepEqual([...fees].sort((a, b) => a - b), [...V3_FEES]);
  for (const pool of result.pools) {
    assert.equal(pool.chainId, 1); assert.equal(pool.liquidityUsd, 0, 'discovery does not fabricate a USD valuation');
    assert.equal(pool.tokens.length, 2);
    if (pool.v4) {
      assert.deepEqual(pool.v4Key, expectedV4.get(pool.id));
      assert.deepEqual(pool.tokens.map((token) => token.address), [pool.v4Key!.currency0, pool.v4Key!.currency1]);
    } else assert.equal(pool.v4Key, undefined);
  }
});

test('malformed, reverted and missing reads are incomplete coverage while valid discoveries survive', async () => {
  let index = 0;
  const result = await discoverPublicPools(1, block, { batch: async (requests) => requests.map((request) => {
    const at = index++;
    if (at === 0) return addressResult(address(800));
    if (at === 1) return { result: '0x1234' };
    if (at === 2) return { result: `0x1${'0'.repeat(63)}` };
    if (at === 3) return { error: { code: -32005, message: 'rate limited' } };
    if (calldata(request).data.startsWith(GET_SLOT)) return { result: `0x${word(2n ** 96n)}` };
    return empty(request);
  }) });
  assert.equal(result.partial, true); assert.deepEqual(result.pools.map((pool) => pool.id), [address(800)]);
  const missing = await discoverPublicPools(1, block, { batch: async () => [] });
  assert.deepEqual(missing, { pools: [], partial: true });
  const failed = await discoverPublicPools(1, block, { batch: async () => { throw new Error('unavailable fixture'); } });
  assert.deepEqual(failed, { pools: [], partial: true });
  const corrupt = await discoverPublicPools(1, block, { batch: async () => null as any });
  assert.deepEqual(corrupt, { pools: [], partial: true });
});

test('V4 initialized state requires canonical four-word ABI and a valid tick, not merely a nonzero prefix', async () => {
  const malformed = [
    `0x${word(2n ** 96n)}`,
    `0x${word(2n ** 160n)}${word(0)}${word(0)}${word(500)}`,
    slot(2n ** 96n, 887273).result,
    slot(0n, 1).result,
    `${slot(2n ** 96n).result}${word(0)}`,
  ];
  for (const data of malformed) {
    const result = await discoverPublicPools(8453, block, { batch: async (requests) => requests.map((request) =>
      calldata(request).data.startsWith(GET_SLOT) ? { result: data } : empty(request)) });
    assert.deepEqual(result, { pools: [], partial: true });
  }
});

test('duplicate factory observations are deduplicated and invalid scope never starts RPC', async () => {
  const result = await discoverPublicPools(1, block, { batch: async (requests) => requests.map((request) =>
    calldata(request).data.startsWith(GET_SLOT) ? slot() : addressResult(address(900))) });
  assert.equal(result.pools.length, 1); assert.equal(result.pools[0].id, address(900));
  let calls = 0;
  for (const [chain, at] of [[31337, block], [1, 0], [1, -1], [1, 1.5], [1, Number.MAX_SAFE_INTEGER + 1]])
    await assert.rejects(discoverPublicPools(chain, at, { batch: async () => { calls++; return []; } }), /supported chain and a positive pinned block/);
  assert.equal(calls, 0); assert.equal(networkCalls, 0);
});
