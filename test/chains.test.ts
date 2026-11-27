import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHAINS, DEFAULT_CHAIN, chainIds, getChain, isChainId, parseChain, parseChains } from '../src/chains.ts';
import { TOKENS, tokensFor } from '../src/value/tokens.ts';

test('chain registry: the five chains, with what each source needs', () => {
  assert.equal(DEFAULT_CHAIN, 1);
  assert.deepEqual(chainIds(), [1, 42161, 10, 8453, 137]);
  assert.deepEqual(
    CHAINS.map((c) => [c.key, c.short, c.infura]),
    [
      ['ethereum', 'ETH', 'mainnet'],
      ['arbitrum', 'ARB', 'arbitrum-mainnet'],
      ['optimism', 'OP', 'optimism-mainnet'],
      ['base', 'BASE', 'base-mainnet'],
      ['polygon', 'POL', 'polygon-mainnet'],
    ],
  );
  for (const c of CHAINS) {
    assert.equal(c.multicall3.address, '0xca11bde05977b3631167028862be2a173976ca11');
    assert.ok(c.multicall3.deployBlock > 0);
    // A Blockscout instance origin (OP Mainnet's lives at explorer.optimism.io, where optimism.blockscout.com redirects)
    assert.match(c.blockscout, /^https:\/\/(?:[a-z]+\.blockscout\.com|explorer\.optimism\.io)$/);
    assert.match(c.explorer, /^https:\/\//);
    assert.ok(['ok', 'plan', 'error'].includes(c.etherscan));
    assert.ok(['ok', 'blocked', 'error'].includes(c.discovery));
  }
  assert.equal(getChain(1).multicall3.deployBlock, 14_353_601);
  assert.equal(getChain(8453).native.symbol, 'ETH');
  assert.equal(getChain(137).native.symbol, 'POL');
  assert.deepEqual(getChain(137).native.llamaFallbackIds, ['coingecko:matic-network']);
  assert.throws(() => getChain(56), /Unknown chain id 56/);
  assert.equal(isChainId(10), true);
  assert.equal(isChainId('10'), false);
  assert.equal(isChainId(56), false);
});

test('parseChain: ids, keys, short codes, names and aliases, any case', () => {
  assert.equal(parseChain(1), 1);
  assert.equal(parseChain('8453'), 8453);
  assert.equal(parseChain(' 42161 '), 42161);
  assert.equal(parseChain('base'), 8453);
  assert.equal(parseChain('BASE'), 8453);
  assert.equal(parseChain('mainnet'), 1);
  assert.equal(parseChain('ETH'), 1);
  assert.equal(parseChain('Ethereum'), 1);
  assert.equal(parseChain('arb'), 42161);
  assert.equal(parseChain('Arbitrum One'), 42161);
  assert.equal(parseChain('op'), 10);
  assert.equal(parseChain('Optimism'), 10);
  assert.equal(parseChain('OP Mainnet'), 10);
  assert.equal(parseChain('matic'), 137);
  assert.equal(parseChain('polygon'), 137);
  assert.equal(parseChain('POL'), 137);
  assert.throws(() => parseChain('bsc'), /Unknown chain "bsc"/);
  assert.throws(() => parseChain(56), /Unknown chain/);
  assert.throws(() => parseChain(''), /Unknown chain/);
  // errors are bad requests for the HTTP layer
  try {
    parseChain('nope');
    assert.fail('should throw');
  } catch (e) {
    assert.equal((e as { status?: number }).status, 400);
  }
});

test('parseChains: lists, comma strings, "all", dedupe, order kept', () => {
  assert.deepEqual(parseChains(undefined), []);
  assert.deepEqual(parseChains(null), []);
  assert.deepEqual(parseChains([]), []);
  assert.deepEqual(parseChains('all'), chainIds());
  assert.deepEqual(parseChains(['ALL']), chainIds());
  assert.deepEqual(parseChains(['base', 'all']), chainIds());
  assert.deepEqual(parseChains('1,base'), [1, 8453]);
  assert.deepEqual(parseChains(['base', 1, 'mainnet', '8453']), [8453, 1]);
  assert.deepEqual(parseChains(['arb, op', 137]), [42161, 10, 137]);
  assert.deepEqual(parseChains(10), [10]);
  assert.throws(() => parseChains(['1', 'bsc']), /Unknown chain "bsc"/);
});

test('valuation token lists: every chain has one, lowercase and unique', () => {
  for (const id of chainIds()) {
    const list = tokensFor(id);
    assert.ok(list.length >= 12, `chain ${id} has ${list.length} tokens`);
    if (id !== 1) assert.ok(list.length <= 20, `chain ${id} has ${list.length} tokens`);
    for (const t of list) assert.match(t.address, /^0x[0-9a-f]{40}$/, `${id} ${t.symbol}`);
    assert.equal(new Set(list.map((t) => t.address)).size, list.length, `duplicate address on chain ${id}`);
  }
  assert.equal(TOKENS[1].length, 40, 'the Ethereum list is unchanged');
  assert.deepEqual(tokensFor(56), []);
});
