import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeAbiParameters } from 'viem';
import { readUsdQuotes, type QuoteReader } from '../src/features/lp-pools/quotes.ts';
import type { RpcReq, RpcRes } from '../src/sources/rpc.ts';

const BLOCK = 12_345;
const TIME = 1_700_000_000;
const ROUND = [{ type: 'uint80' }, { type: 'int256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint80' }] as const;
const word = (value: bigint) => ({ result: encodeAbiParameters([{ type: 'uint256' }], [value]) });
const round = (answer = 123_456_789n, updatedAt = TIME - 10, roundId = 10n, answeredInRound = 10n): RpcRes => ({
  result: encodeAbiParameters(ROUND, [roundId, answer, BigInt(updatedAt), BigInt(updatedAt), answeredInRound]),
});

function readerFor(change?: (request: RpcReq, response: RpcRes, index: number) => RpcRes): QuoteReader & { calls: RpcReq[][] } {
  const calls: RpcReq[][] = [];
  return { calls, batch: async (requests) => {
    calls.push(requests);
    return requests.map((request, i) => {
      assert.equal(request.method, 'eth_call');
      assert.equal(request.params[1], `0x${BLOCK.toString(16)}`, 'every read uses the supplied block, never latest');
      const call = request.params[0] as { to: string; data: string; gas: string };
      assert.match(call.to, /^0x[0-9a-f]{40}$/);
      assert.equal(call.gas, '0x186a0');
      assert.ok(['0xfeaf968c', '0x313ce567'].includes(call.data));
      const response = call.data === '0xfeaf968c' ? round() : word(8n);
      return change?.(request, response, i) ?? response;
    });
  } };
}

test('all five chains use their own verified USD proxies in one pinned batch; missing Base CRV stays absent', async () => {
  const usdcFeeds: Record<number, string> = {
    1: '0x8fffffd4afb6115b954bd326cbe7b4ba576818f6',
    42161: '0x50834f3163758fcc1df9973b6e91f0f0f0434ad3',
    10: '0x16a9fa2fda030272ce99b29cf780dfa30361e0f3',
    8453: '0x7e860098f58bbfc8648a4311b374b1d669a2bc6b',
    137: '0xfe4a8cc5b5b2366c1b58bea3858e81843581b2f7',
  };
  for (const chainId of [1, 42161, 10, 8453, 137]) {
    const reader = readerFor();
    const quotes = await readUsdQuotes(chainId, BLOCK, TIME, reader);
    assert.equal(reader.calls.length, 1);
    assert.equal(reader.calls[0].length, chainId === 1 ? 14 : chainId === 8453 ? 8 : 10);
    assert.equal(new Set(reader.calls[0].map((r) => (r.params[0] as { to: string }).to)).size, reader.calls[0].length / 2);
    assert.ok(reader.calls[0].some((r) => (r.params[0] as { to: string }).to === usdcFeeds[chainId]));
    assert.deepEqual([...quotes.keys()].sort(), (chainId === 1 ? ['ETH', 'WETH', 'WBTC', 'USDC', 'DAI', 'CRV', 'USDT']
      : chainId === 8453 ? ['ETH', 'WETH', 'WBTC', 'USDC', 'DAI'] : ['ETH', 'WETH', 'WBTC', 'USDC', 'DAI', 'CRV']).sort());
    assert.deepEqual(quotes.get('WETH'), quotes.get('ETH'));
    assert.equal(quotes.has('POL'), false, 'Polygon ETH feed does not price native POL');
  }
});

test('actual feed decimals and depegged stablecoin values are preserved; Ethereum WBTC uses exact ratio arithmetic', async () => {
  const reader = readerFor((request, response) => {
    const { to, data } = request.params[0] as { to: string; data: string };
    if (to === '0xf4030086522a5beea4988f8ca5b36dbc97bee88c' && data === '0xfeaf968c') return round(5_000_012_345_678n);
    if (to === '0xfdfd9c85ad200c506cf9e21f1fd8dd01932fbb23' && data === '0xfeaf968c') return round(99_876_543n);
    if (to === '0x8fffffd4afb6115b954bd326cbe7b4ba576818f6') return data === '0xfeaf968c' ? round(978_000n) : word(6n);
    return response;
  });
  const quotes = await readUsdQuotes(1, BLOCK, TIME, reader);
  assert.deepEqual(quotes.get('USDC'), { answer: 978_000n, decimals: 6 });
  assert.deepEqual(quotes.get('WBTC'), { answer: 5_000_012_345_678n * 99_876_543n, decimals: 16 });
  assert.equal(quotes.has('BTC'), false);
  assert.equal(quotes.has('WBTC_BTC'), false);
  const incomplete = readerFor((request, response) => (request.params[0] as { to: string }).to === '0xfdfd9c85ad200c506cf9e21f1fd8dd01932fbb23'
    ? { error: { code: 3, message: 'execution reverted' } } : response);
  assert.equal((await readUsdQuotes(1, BLOCK, TIME, incomplete)).has('WBTC'), false, 'BTC/USD cannot substitute for missing WBTC/BTC');
});

test('unusable feed data is omitted individually, including signed negatives, stale/future/incomplete rounds and malformed decimals', async () => {
  const bad: RpcRes[] = [
    round(0n), round(-1n), round(1n, TIME + 1), round(1n, TIME - 2401), round(1n, 0),
    round(1n, TIME - 10, 0n, 0n), round(1n, TIME - 10, 10n, 9n),
    { result: '0x' }, { result: '0x' + '00'.repeat(161) }, { error: { code: -32000, message: 'unavailable' } },
  ];
  for (const badRound of bad) {
    const reader = readerFor((_request, response, index) => index === 0 ? badRound : response);
    const quotes = await readUsdQuotes(8453, BLOCK, TIME, reader);
    assert.equal(quotes.has('ETH'), false);
    assert.equal(quotes.has('WETH'), false);
    assert.equal(quotes.size, 3, 'one failed quote does not discard independent valid feeds');
  }
  for (const badDecimals of [word(37n), { result: '0x' }, { result: '0x' + '00'.repeat(64) }]) {
    const reader = readerFor((_request, response, index) => index === 1 ? badDecimals : response);
    assert.equal((await readUsdQuotes(8453, BLOCK, TIME, reader)).has('ETH'), false);
  }
});

test('freshness uses the pinned block timestamp, heartbeat tolerance is bounded at 48 hours, and failed/short batches cannot become zeros', async () => {
  const atLimit = readerFor((_request, response, index) => index === 4 ? round(1n, TIME - 172_800) : response);
  assert.equal((await readUsdQuotes(8453, BLOCK, TIME, atLimit)).get('USDC')?.answer, 1n);
  const stale = readerFor((_request, response, index) => index === 4 ? round(1n, TIME - 172_801) : response);
  assert.equal((await readUsdQuotes(8453, BLOCK, TIME, stale)).has('USDC'), false);
  const short = { batch: async () => [round(), word(8n)] };
  assert.deepEqual([...await readUsdQuotes(8453, BLOCK, TIME, short)].map(([symbol]) => symbol), ['ETH', 'WETH']);
  assert.equal((await readUsdQuotes(1, BLOCK, TIME, { batch: async () => { throw new Error('RPC unavailable'); } })).size, 0);
  const noNetwork = { batch: async () => { throw new Error('must not call'); } };
  assert.equal((await readUsdQuotes(999, BLOCK, TIME, noNetwork)).size, 0);
  await assert.rejects(readUsdQuotes(1, NaN, TIME, noNetwork), RangeError);
  await assert.rejects(readUsdQuotes(1, BLOCK, 0, noNetwork), RangeError);
});
