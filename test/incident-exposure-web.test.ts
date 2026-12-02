import { test } from 'node:test';
import assert from 'node:assert/strict';

const W = await import(String(new URL('../web/features/incident/exposure-summary.js', import.meta.url)));
const token = `0x${'ab'.repeat(20)}`;
const empty = () => ({ status: 'unknown', knownUsd: null, assets: [], pools: [], positions: [], unknowns: [] });
const evidence = (extra = {}) => ({
  finding: 'none-observed', checkedCandidates: 24, nonzeroCandidates: 0,
  excludedNotDeployed: 0, unresolvedCandidates: 0, unsupportedCandidates: 0,
  unpricedAssets: 0, scopeIncomplete: true, knownUsdIsLowerBound: true, notes: [], ...extra,
});

test('no held LP found is reported within the successful checks without inventing a full holdings zero', () => {
  const c = { ...empty(), evidence: evidence({ unresolvedCandidates: 2, unsupportedCandidates: 1, excludedNotDeployed: 3 }) };
  const summary = W.categorySummary('heldLp', c);
  assert.equal(summary.headline, 'No LP positions found in 24 checked tokens');
  assert.equal(summary.numeric, false);
  assert.doesNotMatch(summary.headline, /\$0|Unknown/);
  assert.match(summary.notes.join(' '), /2 candidate checks remain unresolved/);
  assert.match(summary.notes.join(' '), /1 positive candidate is outside supported LP interfaces/);
  assert.match(summary.notes.join(' '), /3 tokens were not deployed/);
  assert.match(summary.notes.join(' '), /limited to the configured candidates/);
  assert.equal(c.knownUsd, null, 'Presentation must not overwrite recorded values');
  assert.equal(c.status, 'unknown', 'Presentation must not promote raw availability');
});

test('no associated pools is a bounded venue finding with check counts rather than universal zero liquidity', () => {
  const summary = W.categorySummary('associatedPools', { ...empty(), knownUsd: 0, evidence: evidence({ checkedCandidates: 56 }) });
  assert.equal(summary.headline, 'No pools found in checked venues');
  assert.equal(summary.caption, '56 configured venue lookups completed.');
  assert.match(summary.notes.join(' '), /other markets may exist/);
  assert.equal(summary.numeric, false);
});

test('positive unpriced amounts remain visible, including very small tokens and missing decimals', () => {
  const unpriced = { token, symbol: 'pETH', amount: 5315.123456, rawAmount: '5315123456000000000000', usd: null, price: null };
  const c = { ...empty(), status: 'partial', assets: [unpriced], pools: [{}], evidence: evidence({ finding: 'assets-observed', unpricedAssets: 1 }) };
  const summary = W.categorySummary('matchedPool', c);
  assert.equal(summary.headline, 'Amounts available; USD price missing');
  const rows = W.assetHighlights(c);
  assert.equal(rows[0].amount, '5,315.1235');
  assert.equal(rows[0].value, 'USD price missing');
  assert.equal(rows[0].symbol, 'pETH');
  assert.notEqual(W.tokenAmount({ amount: 1e-18, rawAmount: '1' }), '0');
  assert.equal(W.tokenAmount({ amount: null, rawAmount: '123456' }), '123456 base units (decimals unavailable)');
  assert.equal(W.tokenAmount({ amount: 0, rawAmount: '1' }), '1 base units (decimals unavailable)');
});

test('pool-derived values are marked estimated with heuristic confidence, backing cap and applied cap', () => {
  const a = {
    token, symbol: 'pETH', amount: 10, rawAmount: '10000000000000000000', usd: 4000, capped: true,
    price: { usd: 500, source: 'pool', confidence: 0.6, level: 'medium', capUsd: 4000, quoteSymbol: 'ETH', pool: token },
  };
  const summary = W.categorySummary('matchedPool', { ...empty(), status: 'partial', knownUsd: 4000, assets: [a], pools: [{}], evidence: evidence({ finding: 'assets-observed' }) });
  assert.equal(summary.headline, '$4.0k estimated');
  assert.match(summary.notes.join(' '), /Includes pool-derived estimates/);
  assert.match(summary.caption, /does not establish a complete USD total/);
  const text = W.assetPriceText(a);
  assert.match(text, /Pool-derived estimate/);
  assert.match(text, /medium confidence \(score 0.6\)/);
  assert.doesNotMatch(text, /60%/);
  assert.match(text, /backing cap \$4.0k/);
  assert.match(text, /value capped/);
  assert.match(text, /quoted in ETH/);
});

test('known reserve value does not conceal additional unpriced assets and observations sort first', () => {
  const priced = { token, symbol: 'ETH', amount: 2, rawAmount: '2000000000000000000', usd: 4000, price: { source: 'defillama', confidence: 0.99 } };
  const unpriced = { token, symbol: 'ASSET', amount: 100, rawAmount: '100', usd: null, price: null };
  const c = { ...empty(), status: 'partial', knownUsd: 4000, assets: [priced, unpriced], pools: [{}], evidence: evidence({ finding: 'assets-observed', unpricedAssets: 1 }) };
  const summary = W.categorySummary('matchedPool', c);
  assert.equal(summary.headline, '$4.0k known');
  assert.match(summary.notes.join(' '), /1 positive asset balance has no USD price/);
  assert.equal(W.assetHighlights(c)[0].symbol, 'ASSET');
  const zeroPricedSide = W.categorySummary('matchedPool', { ...c, knownUsd: 0 });
  assert.equal(zeroPricedSide.headline, 'Amounts available; USD price missing', 'A zero priced subset is not presented as a zero total while positive unpriced balances exist');
});

test('a known price with missing token decimals is not mislabeled as a missing USD price', () => {
  const a = { token, symbol: 'ASSET', amount: null, rawAmount: '1000', usd: null, price: { usd: 1, source: 'defillama' } };
  const c = { ...empty(), assets: [a], pools: [{}], evidence: evidence({ finding: 'assets-observed' }) };
  assert.equal(W.categorySummary('matchedPool', c).headline, 'Raw balances available; token decimals missing');
  assert.equal(W.assetHighlights(c)[0].value, 'Token decimals unavailable');
  assert.doesNotMatch(W.assetPriceText(a), /price missing/);
});

test('a zero measured subset with an unread backing balance never becomes a numeric zero headline', () => {
  const zero = { token, symbol: 'ZERO', amount: 0, rawAmount: '0', usd: 0, price: null };
  const unread = { token, symbol: 'UNREAD', amount: null, rawAmount: null, usd: null, price: null };
  const c = { ...empty(), status: 'partial', knownUsd: 0, assets: [zero, unread], pools: [{}], evidence: evidence({ finding: 'assets-observed', unpricedAssets: 0, scopeIncomplete: false }) };
  const summary = W.categorySummary('matchedPool', c);
  assert.equal(summary.headline, 'Pool balance reads incomplete');
  assert.equal(summary.numeric, false);
  assert.equal(summary.tone, 'warn');
  assert.match(summary.caption, /backing balance could not be read/);
  assert.doesNotMatch(summary.headline, /\$0/);
  const { evidence: _evidence, ...legacy } = c;
  assert.equal(W.categorySummary('matchedPool', legacy).numeric, false, 'Old saved reviews receive the same unread-backing protection');
  const confirmedZero = W.categorySummary('matchedPool', { ...c, status: 'complete', assets: [zero], evidence: evidence({ finding: 'assets-observed', scopeIncomplete: false, knownUsdIsLowerBound: false }) });
  assert.equal(confirmedZero.headline, '$0');
  assert.equal(confirmedZero.numeric, true, 'A fully measured zero remains a valid numeric result');
});

test('old saved reviews show useful findings while missing reads remain distinct from checked absence', () => {
  const old = W.categorySummary('heldLp', { ...empty(), unknowns: ['Discovery bounded', 'Some calls failed'] }, { heldCandidatesChecked: 20 });
  assert.equal(old.headline, 'No LP positions found in 20 checked tokens');
  assert.match(old.notes.join(' '), /predates structured findings/);
  const missing = W.categorySummary('heldLp', { ...empty(), unknowns: ['RPC unavailable'] }, { heldCandidatesChecked: 0 });
  assert.equal(missing.headline, 'LP position checks incomplete');
  assert.doesNotMatch(missing.headline, /No LP|\$0/);
  const noMarkets = W.categorySummary('associatedPools', { ...empty(), status: 'complete', knownUsd: 0 });
  assert.equal(noMarkets.headline, 'No pools found in checked venues');
});
