import { test } from 'node:test';
import assert from 'node:assert/strict';
import { incidentExposure, type ExposureDeps } from '../src/features/incident/exposure.ts';
import { call, encAddr, encUint, SEL, type Call, type Res } from '../src/features/valuation/evm.ts';
import type { PriceInfo } from '../src/features/valuation/types.ts';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const TARGET = addr(100), LP = addr(101), COIN = addr(102), QUOTE = addr(103), FACTORY = addr(104), OTHER = addr(105);
const BLOCK = 17_000_000;
const E = 10n ** 18n;
const data = (...xs: bigint[]): Res => ({ ok: true, data: `0x${xs.map((x) => x.toString(16).padStart(64, '0')).join('')}` });
const addressData = (a: string) => data(BigInt(a));
const reverted: Res = { ok: false, data: '0x' };

function fixture() {
  const responses = new Map<string, Res>();
  const seen: { block: number; calls: Call[] }[] = [];
  const set = (c: Call, r: Res) => responses.set(`${c.target}:${c.data}`, r);
  const price: PriceInfo = { usd: 1, source: 'defillama', confidence: 0.99, level: 'high' };
  const deps: ExposureDeps = {
    timestamp: async (chain, block) => { assert.equal(chain, 1); assert.equal(block, BLOCK); return 1_700_000_000; },
    read: async (chain, calls, block) => {
      assert.equal(chain, 1); seen.push({ block, calls });
      return calls.map((c) => responses.has(`${c.target}:${c.data}`) ? responses.get(`${c.target}:${c.data}`)! : c.data.startsWith(SEL.balanceOf) ? data(0n) : reverted);
    },
    code: async (_chain, addresses, block) => { assert.equal(block, BLOCK); return new Map(addresses.map((a) => [a, '0x6000'])); },
    native: async (_chain, addresses, block) => { assert.equal(block, BLOCK); return addresses.map(() => 0n); },
    meta: async (_chain, tokens, block) => { assert.equal(block, BLOCK); return new Map(tokens.map((t) => [t, { symbol: t === QUOTE ? 'USD' : 'ASSET', decimals: 18 }])); },
    prices: async (_chain, tokens, timestamp) => { assert.equal(timestamp, 1_700_000_000); return new Map(tokens.map((t) => [t, price])); },
    cachedTokens: () => [], factories: () => [{ kind: 'v2', name: 'Fixture V2', address: FACTORY }], quotes: () => [QUOTE],
  };
  const pair = (pool: string, t0: string, t1: string, reserve0: bigint, reserve1: bigint) => {
    set(call(pool, SEL.token0), addressData(t0)); set(call(pool, SEL.token1), addressData(t1));
    set(call(pool, SEL.getReserves), data(reserve0, reserve1, 0n)); set(call(pool, SEL.factory), addressData(FACTORY));
    set(call(t0, SEL.balanceOf, encAddr(pool)), data(reserve0)); set(call(t1, SEL.balanceOf, encAddr(pool)), data(reserve1));
  };
  return { deps, set, pair, seen };
}

test('matched-pool reserves are capped by actual balances, with all evidence at the pinned block', async () => {
  const f = fixture();
  f.pair(TARGET, COIN, QUOTE, 1_000n * E, 2_000n * E);
  f.set(call(COIN, SEL.balanceOf, encAddr(TARGET)), data(100n * E));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  assert.equal(out.categories.matchedPool.knownUsd, 2_100);
  assert.equal(out.categories.matchedPool.assets[0].rawReserve, (1_000n * E).toString());
  assert.equal(out.categories.matchedPool.assets[0].rawAmount, (100n * E).toString());
  assert.match(out.categories.matchedPool.assets[0].notes.join(' '), /exceeds the actual balance/);
  assert.ok(f.seen.length > 0);
  assert.ok(f.seen.every((r) => r.block === BLOCK));
  assert.equal('totalUsd' in out, false);
});

test('held V2 LP position uses pro-rata backing and flags overlap with associated trading pools', async () => {
  const f = fixture();
  f.pair(LP, TARGET, QUOTE, 100n * E, 200n * E);
  f.set(call(LP, SEL.balanceOf, encAddr(TARGET)), data(10n * E));
  f.set(call(LP, SEL.totalSupply), data(100n * E));
  f.set(call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(QUOTE)), addressData(LP));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, heldTokens: [LP] }, f.deps);
  assert.equal(out.categories.heldLp.positions.length, 1);
  assert.equal(out.categories.heldLp.positions[0].share, 0.1);
  assert.equal(out.categories.heldLp.positions[0].knownUsd, 30);
  assert.equal(out.categories.heldLp.positions[0].assets[0].rawAmount, (10n * E).toString());
  assert.equal(out.categories.associatedPools.knownUsd, 300);
  assert.deepEqual(out.overlaps.map((o) => o.pool), [LP]);
  assert.deepEqual(out.overlaps[0].categories, ['heldLp', 'associatedPools']);
  assert.equal(out.coverage.complete, false);
  assert.match(out.categories.heldLp.evidence.notes.join(' '), /omit LP tokens/);
});

test('held LP token metadata is read once in a bounded batch for validated positions at the pinned block', async () => {
  const f = fixture();
  const LP2 = addr(106);
  f.pair(LP, COIN, QUOTE, 100n * E, 200n * E);
  f.pair(LP2, COIN, QUOTE, 400n * E, 500n * E);
  f.set(call(LP, SEL.balanceOf, encAddr(TARGET)), data(1_234_567n));
  f.set(call(LP, SEL.totalSupply), data(10_000_000n));
  f.set(call(LP2, SEL.balanceOf, encAddr(TARGET)), data(25_000_000n));
  f.set(call(LP2, SEL.totalSupply), data(100_000_000n));
  // A positive unrelated token is not added to the validated-position metadata batch.
  f.set(call(OTHER, SEL.balanceOf, encAddr(TARGET)), data(E));
  const metaReads: { chainId: number; tokens: string[]; block: number }[] = [];
  const originalMeta = f.deps.meta;
  f.deps.meta = async (chainId, tokens, block, signal) => {
    metaReads.push({ chainId, tokens: [...tokens], block });
    if (tokens.includes(LP) || tokens.includes(LP2)) {
      assert.ok(f.seen.flatMap(({ calls }) => calls).some((c) => c.target === FACTORY && c.data.startsWith(SEL.getPair)),
        'optional LP labels run after associated-market reads, preserving the financial read budget');
      assert.ok(signal, 'the optional batch receives the remaining-budget cancellation signal');
    }
    const metadata = await originalMeta(chainId, tokens, block, signal);
    if (tokens.includes(LP)) metadata.set(LP, { symbol: 'Fixture LP6', decimals: 6 });
    if (tokens.includes(LP2)) metadata.set(LP2, { symbol: 'Fixture LP8', decimals: 8 });
    return metadata;
  };
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, heldTokens: [LP, LP2, OTHER] }, f.deps);
  assert.deepEqual(out.categories.heldLp.positions.map((position) => [position.token, position.heldRaw, position.lpTokenMeta]), [
    [LP, '1234567', { symbol: 'Fixture LP6', decimals: 6 }],
    [LP2, '25000000', { symbol: 'Fixture LP8', decimals: 8 }],
  ]);
  assert.deepEqual(metaReads.filter(({ tokens }) => tokens.includes(LP) || tokens.includes(LP2)),
    [{ chainId: 1, tokens: [LP, LP2], block: BLOCK }]);
  assert.equal(out.categories.heldLp.evidence.unsupportedCandidates, 1);
  assert.ok(metaReads.every(({ block }) => block === BLOCK));
});

test('unavailable or invalid LP display metadata leaves measured amounts, USD backing and coverage unchanged', async () => {
  const f = fixture();
  f.pair(LP, COIN, QUOTE, 100n * E, 200n * E);
  f.set(call(LP, SEL.balanceOf, encAddr(TARGET)), data(10n * E));
  f.set(call(LP, SEL.totalSupply), data(100n * E));
  const input = { chainId: 1, address: TARGET, block: BLOCK, heldTokens: [LP] };
  const baseline = await incidentExposure(input, f.deps);
  const originalMeta = f.deps.meta;
  for (const missing of ['empty', 'throw', 'invalid'] as const) {
    f.deps.meta = async (chainId, tokens, block, signal) => {
      if (!tokens.includes(LP)) return await originalMeta(chainId, tokens, block, signal);
      if (missing === 'throw') throw new Error('fixture metadata unavailable');
      return missing === 'empty' ? new Map() : new Map([[LP, { symbol: 'Invalid LP', decimals: 78 }]]);
    };
    const out = await incidentExposure(input, f.deps);
    const position = out.categories.heldLp.positions[0];
    assert.equal('lpTokenMeta' in position, false, missing);
    assert.equal(position.heldRaw, (10n * E).toString());
    assert.equal(position.knownUsd, 30);
    assert.deepEqual(out.coverage, baseline.coverage);
    assert.deepEqual(out.categories.heldLp.evidence, baseline.categories.heldLp.evidence);
    assert.deepEqual(out.categories.heldLp.unknowns, baseline.categories.heldLp.unknowns);
  }
});

test('a failed backing read and an unpriced asset stay unknown rather than becoming measured zeros', async () => {
  const f = fixture();
  f.pair(TARGET, COIN, QUOTE, 100n * E, 200n * E);
  f.set(call(COIN, SEL.balanceOf, encAddr(TARGET)), null);
  f.deps.prices = async () => new Map();
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  assert.equal(out.categories.matchedPool.status, 'partial');
  assert.equal(out.categories.matchedPool.knownUsd, null);
  assert.equal(out.categories.matchedPool.assets[0].amount, null);
  assert.equal(out.categories.matchedPool.assets[0].usd, null);
  assert.equal(out.categories.matchedPool.assets[1].amount, 200);
  assert.equal(out.categories.matchedPool.assets[1].usd, null);
});

test('a recognized pool with no backing balance observations stays unresolved rather than none observed', async () => {
  const f = fixture();
  f.pair(TARGET, COIN, QUOTE, 100n * E, 200n * E);
  f.set(call(COIN, SEL.balanceOf, encAddr(TARGET)), null);
  f.set(call(QUOTE, SEL.balanceOf, encAddr(TARGET)), null);
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  const c = out.categories.matchedPool;
  assert.equal(c.pools.length, 1, 'the supported pool shape was recognized');
  assert.equal(c.assets.every((a) => a.rawAmount === null), true);
  assert.equal(c.knownUsd, null);
  assert.equal(c.evidence.finding, 'unresolved');
});

test('a supported pool with successful zero backing reads can report none observed', async () => {
  const f = fixture();
  f.pair(TARGET, COIN, QUOTE, 0n, 0n);
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  const c = out.categories.matchedPool;
  assert.equal(c.assets.every((a) => a.rawAmount === '0'), true);
  assert.equal(c.knownUsd, 0);
  assert.equal(c.evidence.finding, 'none-observed');
});

test('an old-style LP token cannot borrow another pool backing without the reciprocal link', async () => {
  const f = fixture();
  f.set(call(LP, SEL.balanceOf, encAddr(TARGET)), data(10n * E));
  f.set(call(LP, SEL.minter), addressData(OTHER));
  f.set(call(OTHER, SEL.lpToken), addressData(COIN));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, heldTokens: [LP] }, f.deps);
  assert.equal(out.categories.heldLp.positions.length, 0);
  assert.equal(out.categories.heldLp.knownUsd, 0);
  assert.equal(out.categories.heldLp.evidence.unsupportedCandidates, 1);
});

test('associated pools must identify both lookup assets and the configured factory', async () => {
  const f = fixture();
  f.pair(LP, COIN, QUOTE, 100n * E, 200n * E); // managed token is absent
  f.set(call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(QUOTE)), addressData(LP));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  assert.equal(out.categories.associatedPools.pools.length, 0);
  assert.equal(out.categories.associatedPools.knownUsd, null);
  assert.equal(out.categories.associatedPools.evidence.unresolvedCandidates, 1);
  assert.match(out.categories.associatedPools.unknowns.join(' '), /relationship could not be validated/);
});

test('saved optional market pairing assets discover only the matched token relationship at the pinned block', async () => {
  const f = fixture();
  f.pair(LP, TARGET, COIN, 4n * E, 6n * E);
  f.set(call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(QUOTE)), data(0n));
  f.set(call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(COIN)), addressData(LP));
  const defaultsOnly = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  assert.equal(defaultsOnly.categories.associatedPools.pools.length, 0);
  const before = f.seen.length;
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, marketQuoteTokens: [COIN] }, f.deps);
  assert.equal(out.categories.associatedPools.pools.length, 1);
  assert.equal(out.categories.associatedPools.pools[0].address, LP);
  assert.equal(out.categories.associatedPools.knownUsd, 10);
  assert.deepEqual(out.coverage.defaultQuoteTokens, [QUOTE]);
  assert.deepEqual(out.coverage.marketQuoteTokens, [COIN]);
  assert.deepEqual(out.coverage.quoteTokens, [QUOTE, COIN]);
  assert.equal(out.coverage.limits.marketQuoteTokens, 8);
  const lookups = f.seen.slice(before).flatMap(({ calls }) => calls).filter((c) => c.target === FACTORY);
  assert.deepEqual(lookups, [call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(QUOTE)), call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(COIN))]);
  assert.ok(f.seen.every(({ block }) => block === BLOCK));
  assert.ok(out.categories.associatedPools.evidence.scopeIncomplete, 'extra pairing assets do not imply exhaustive market coverage');
});

test('optional market quotes merge with defaults once and do not become held LP candidates', async () => {
  const f = fixture();
  const OPTIONAL = addr(0xabcd);
  const upper = OPTIONAL.toUpperCase().replace('0X', '0x');
  f.set(call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(QUOTE)), data(0n));
  f.set(call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(OPTIONAL)), data(0n));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, marketQuoteTokens: [QUOTE, upper, OPTIONAL] }, f.deps);
  assert.deepEqual(out.coverage.marketQuoteTokens, [QUOTE, OPTIONAL]);
  assert.deepEqual(out.coverage.quoteTokens, [QUOTE, OPTIONAL]);
  const calls = f.seen.flatMap(({ calls }) => calls);
  assert.equal(calls.filter((c) => c.target === FACTORY && c.data.startsWith(SEL.getPair)).length, 2);
  assert.equal(calls.some((c) => c.target === OPTIONAL && c.data === call(OPTIONAL, SEL.balanceOf, encAddr(TARGET)).data), false,
    'a pairing asset is not an assertion that the deployment holds that asset');
});

test('optional market quotes retain the eight-asset bound and unavailable lookup evidence', async () => {
  const f = fixture();
  f.deps.quotes = () => [];
  const optional = Array.from({ length: 9 }, (_, i) => addr(500 + i));
  for (const token of optional.slice(0, 7)) f.set(call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(token)), data(0n));
  f.set(call(FACTORY, SEL.getPair, encAddr(TARGET), encAddr(optional[7])), null);
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, marketQuoteTokens: optional }, f.deps);
  assert.deepEqual(out.coverage.marketQuoteTokens, optional.slice(0, 8));
  assert.equal(f.seen.flatMap(({ calls }) => calls).filter((c) => c.target === FACTORY && c.data.startsWith(SEL.getPair)).length, 8);
  assert.equal(out.categories.associatedPools.evidence.unresolvedCandidates, 1);
  assert.match(out.categories.associatedPools.unknowns.join(' '), /lookup was unavailable/);
  assert.equal(out.categories.associatedPools.evidence.scopeIncomplete, true);
});

test('reciprocal Curve LP links value only the held share and deduplicate claims on one backing pool', async () => {
  const f = fixture();
  const LP2 = addr(106);
  for (const [token, balance] of [[LP, 10n * E], [LP2, 20n * E]] as const) {
    f.set(call(token, SEL.balanceOf, encAddr(TARGET)), data(balance));
    f.set(call(token, SEL.minter), addressData(OTHER));
    f.set(call(token, SEL.totalSupply), data(100n * E));
  }
  f.set(call(OTHER, SEL.lpToken), addressData(LP));
  f.set(call(OTHER, SEL.token), addressData(LP2));
  f.set(call(OTHER, SEL.coinsU, encUint(0)), addressData(COIN));
  f.set(call(OTHER, SEL.coinsU, encUint(1)), addressData(QUOTE));
  f.set(call(COIN, SEL.balanceOf, encAddr(OTHER)), data(100n * E));
  f.set(call(QUOTE, SEL.balanceOf, encAddr(OTHER)), data(200n * E));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, heldTokens: [LP, LP2] }, f.deps);
  assert.equal(out.categories.heldLp.positions.length, 2);
  assert.deepEqual(out.categories.heldLp.positions.map((p) => p.knownUsd), [30, 60]);
  assert.equal(out.categories.heldLp.knownUsd, 60, 'overlapping claims are not added');
  assert.ok(out.overlaps.some((o) => o.pool === OTHER && o.categories.length === 1));
});

test('V3 associated exposure counts actual balances rather than virtual price liquidity', async () => {
  const f = fixture();
  f.deps.factories = () => [{ kind: 'v3', name: 'Fixture V3', address: FACTORY }];
  f.set(call(FACTORY, SEL.getPool, encAddr(TARGET), encAddr(QUOTE), encUint(500)), addressData(LP));
  for (const fee of [3_000, 10_000]) f.set(call(FACTORY, SEL.getPool, encAddr(TARGET), encAddr(QUOTE), encUint(fee)), data(0n));
  f.set(call(LP, SEL.token0), addressData(TARGET)); f.set(call(LP, SEL.token1), addressData(QUOTE));
  f.set(call(LP, SEL.slot0), data(2n ** 96n, 0n)); f.set(call(LP, SEL.factory), addressData(FACTORY));
  f.set(call(TARGET, SEL.balanceOf, encAddr(LP)), data(4n * E)); f.set(call(QUOTE, SEL.balanceOf, encAddr(LP)), data(6n * E));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  assert.equal(out.categories.associatedPools.knownUsd, 10);
  assert.ok(f.seen.every(({ calls }) => calls.every((c) => c.data !== SEL.liquidity)));
});

test('Curve custody includes observed native ETH even when declared coins name an ERC-20', async () => {
  const f = fixture();
  f.set(call(TARGET, SEL.coinsU, encUint(0)), addressData(COIN));
  f.set(call(TARGET, SEL.coinsU, encUint(1)), addressData(QUOTE));
  f.set(call(COIN, SEL.balanceOf, encAddr(TARGET)), data(0n));
  f.set(call(QUOTE, SEL.balanceOf, encAddr(TARGET)), data(200n * E));
  f.deps.native = async (_chain, addresses, block) => { assert.equal(block, BLOCK); return addresses.map(() => 100n * E); };
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  assert.equal(out.categories.matchedPool.knownUsd, 300);
  const eth = out.categories.matchedPool.assets.filter((a) => a.token === 'native');
  assert.equal(eth.length, 1);
  assert.equal(eth[0].amount, 100);
  assert.ok(eth[0].provenance.includes('observed native pool balance'));
});

test('a declared Curve native placeholder is counted once, and an unavailable native read stays partial', async () => {
  const f = fixture();
  const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  f.set(call(TARGET, SEL.coinsU, encUint(0)), addressData(native));
  f.set(call(TARGET, SEL.coinsU, encUint(1)), addressData(QUOTE));
  f.set(call(QUOTE, SEL.balanceOf, encAddr(TARGET)), data(200n * E));
  f.deps.native = async (_chain, addresses) => addresses.map(() => 100n * E);
  const first = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  assert.equal(first.categories.matchedPool.assets.filter((a) => a.token === 'native').length, 1);
  assert.equal(first.categories.matchedPool.knownUsd, 300);
  f.deps.native = async (_chain, addresses) => addresses.map(() => null);
  const unavailable = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  assert.equal(unavailable.categories.matchedPool.status, 'partial');
  assert.equal(unavailable.categories.matchedPool.assets.find((a) => a.token === 'native')?.usd, null);
});

test('rejects moving blocks and stops without reads when cancelled', async () => {
  const f = fixture();
  await assert.rejects(incidentExposure({ chainId: 1, address: TARGET, block: NaN }, f.deps), /pinned/);
  const signal = AbortSignal.abort();
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, signal }, f.deps);
  assert.equal(f.seen.length, 0);
  assert.equal(out.categories.matchedPool.status, 'unknown');
});

test('successful zero holding checks report an observed zero while undeployed historical tokens are excluded', async () => {
  const f = fixture();
  f.set(call(COIN, SEL.balanceOf, encAddr(TARGET)), null);
  const codeChecks: string[][] = [];
  f.deps.code = async (_chain, addresses, block) => { assert.equal(block, BLOCK); codeChecks.push(addresses); return new Map(addresses.map((a) => [a, '0x'])); };
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, heldTokens: [COIN] }, f.deps);
  const c = out.categories.heldLp;
  assert.equal(c.knownUsd, 0);
  assert.equal(c.status, 'partial', 'holding inventory is still bounded');
  assert.equal(c.evidence.finding, 'none-observed');
  assert.ok(c.evidence.checkedCandidates > 0);
  assert.equal(c.evidence.excludedNotDeployed, 1);
  assert.equal(c.evidence.unresolvedCandidates, 0);
  assert.equal(c.unknowns.length, 0, 'coverage caveats and historical absence are not read failures');
  assert.deepEqual(codeChecks, [[COIN]]);
  assert.equal(c.evidence.scopeIncomplete, true);
  assert.equal(c.evidence.knownUsdIsLowerBound, true);
});

test('failed holding reads remain unknown and historical existence probes have a five-address bound', async () => {
  const f = fixture();
  f.deps.read = async (_chain, calls, block) => { assert.equal(block, BLOCK); return calls.map(() => null); };
  const codeChecks: string[][] = [];
  f.deps.code = async (_chain, addresses, block) => { assert.equal(block, BLOCK); codeChecks.push(addresses); return new Map(addresses.map((a) => [a, null])); };
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  const c = out.categories.heldLp;
  assert.equal(c.knownUsd, null);
  assert.equal(c.status, 'unknown');
  assert.equal(c.evidence.finding, 'unresolved');
  assert.equal(c.evidence.checkedCandidates, 0);
  assert.ok(c.evidence.unresolvedCandidates > 0);
  assert.equal(c.evidence.excludedNotDeployed, 0);
  assert.equal(codeChecks.length, 1);
  assert.equal(codeChecks[0].length, 5);
});

test('positive holdings outside supported LP interfaces are counted separately from read failures', async () => {
  const f = fixture();
  f.set(call(COIN, SEL.balanceOf, encAddr(TARGET)), data(E));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK, heldTokens: [COIN] }, f.deps);
  const c = out.categories.heldLp;
  assert.equal(c.knownUsd, 0);
  assert.equal(c.evidence.finding, 'none-observed');
  assert.equal(c.evidence.nonzeroCandidates, 1);
  assert.equal(c.evidence.unsupportedCandidates, 1);
  assert.equal(c.evidence.unresolvedCandidates, 0);
});

test('Curve pool-implied estimates use pinned get_dy output, actual quote backing, confidence and applied cap', async () => {
  const f = fixture();
  const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  f.set(call(TARGET, SEL.coinsU, encUint(0)), addressData(native));
  f.set(call(TARGET, SEL.coinsU, encUint(1)), addressData(COIN));
  f.set(call(COIN, SEL.balanceOf, encAddr(TARGET)), data(2_000_000n * E));
  f.deps.native = async (_chain, addresses, block) => { assert.equal(block, BLOCK); return addresses.map(() => 1_000_000n * E); };
  f.deps.prices = async () => new Map([['native', { usd: 1, source: 'defillama', confidence: 0.99, level: 'high' }]]);
  f.set(call(TARGET, SEL.getDyI, encUint(1), encUint(0), encUint(200n * E)), data(400n * E));
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  const c = out.categories.matchedPool;
  const coin = c.assets.find((a) => a.token === COIN)!;
  assert.equal(coin.price?.usd, 2);
  assert.equal(coin.price?.source, 'pool');
  assert.equal(coin.price?.pool, TARGET);
  assert.equal(coin.price?.capUsd, 1_000_000);
  assert.equal(coin.price?.confidence, 0.6);
  assert.equal(coin.capped, true);
  assert.equal(coin.usd, 1_000_000);
  assert.equal(c.knownUsd, 2_000_000);
  assert.equal(c.evidence.unpricedAssets, 0);
  assert.equal(c.evidence.knownUsdIsLowerBound, true);
  assert.match(coin.price!.note!, /not an independent market price/);
  assert.ok(f.seen.every((r) => r.block === BLOCK));
});

test('zero or unavailable Curve quotes do not invent a peg or hide an unpriced positive balance', async () => {
  const f = fixture();
  const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  f.set(call(TARGET, SEL.coinsU, encUint(0)), addressData(native));
  f.set(call(TARGET, SEL.coinsU, encUint(1)), addressData(COIN));
  f.set(call(COIN, SEL.balanceOf, encAddr(TARGET)), data(100n * E));
  f.deps.native = async (_chain, addresses) => addresses.map(() => 100n * E);
  f.deps.prices = async () => new Map([['native', { usd: 1, source: 'defillama', confidence: 0.99, level: 'high' }]]);
  f.set(call(TARGET, SEL.getDyI, encUint(1), encUint(0), encUint(E / 100n)), data(0n));
  f.set(call(TARGET, SEL.getDyU, encUint(1), encUint(0), encUint(E / 100n)), null);
  const out = await incidentExposure({ chainId: 1, address: TARGET, block: BLOCK }, f.deps);
  const c = out.categories.matchedPool;
  assert.equal(c.knownUsd, 100);
  assert.equal(c.status, 'partial');
  assert.equal(c.evidence.finding, 'assets-observed');
  assert.equal(c.evidence.unpricedAssets, 1);
  assert.equal(c.assets.find((a) => a.token === COIN)?.usd, null);
  assert.equal(c.assets.find((a) => a.token === COIN)?.price, null);
});
