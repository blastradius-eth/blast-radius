import { test } from 'node:test';
import assert from 'node:assert/strict';

const W = await import(String(new URL('../web/features/incident/inventory.js', import.meta.url)));
const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

test('inventory draft normalizes addresses, optional held tokens, and duplicate held candidates', () => {
  const upper = `0x${'AB'.repeat(20)}`;
  assert.deepEqual(W.normalizeInventory([{ chainId: 1, address: upper, heldTokens: [upper, upper] }, { chainId: 10, address: upper }]), [
    { chainId: 1, address: upper.toLowerCase(), heldTokens: [upper.toLowerCase()] },
    { chainId: 10, address: upper.toLowerCase(), heldTokens: [] },
  ]);
  assert.deepEqual(W.parseHeldTokens(`${upper},\n${address(2)}\n${upper}`), [upper.toLowerCase(), address(2)]);
});

test('finite deployment and raw held-token limits are validated before saving or deduplication', () => {
  assert.throws(() => W.normalizeInventory(Array.from({ length: 101 }, (_, n) => ({ chainId: 1, address: address(n) }))), /100 approved deployments/);
  assert.throws(() => W.normalizeInventory([{ chainId: 1, address: address(1), heldTokens: Array(25).fill(address(2)) }]), /at most 24/);
  assert.throws(() => W.parseHeldTokens(Array(25).fill(address(2)).join('\n')), /at most 24/);
  assert.throws(() => W.normalizeInventory([{ chainId: 1, address: address(1) }, { chainId: 1, address: address(1) }]), /repeats a deployment/);
  assert.throws(() => W.normalizeInventory([{ chainId: '1', address: address(1) }]), /numeric chainId/);
  assert.throws(() => W.normalizeInventory([{ chainId: 56, address: address(1) }]), /supported numeric/);
  assert.throws(() => W.parseHeldTokens('not-an-address'), /complete 0x address/);
});

test('JSON import supports the bare list and copied inventory response without accepting malformed scope', () => {
  const entries = [{ chainId: 1, address: address(1), heldTokens: [address(2)] }];
  assert.deepEqual(W.parseInventoryImport(JSON.stringify(entries)), entries);
  assert.deepEqual(W.parseInventoryImport(JSON.stringify({ entries, source: 'saved', maxDeployments: 100 })), entries);
  assert.deepEqual(W.parseInventoryImport('[]'), [], 'Explicit empty saved inventory is supported');
  assert.throws(() => W.parseInventoryImport('{ invalid'), /valid JSON/);
  assert.throws(() => W.parseInventoryImport('{}'), /JSON array/);
  assert.throws(() => W.parseInventoryImport(JSON.stringify([{ chainId: 1, address: '0x1234' }])), /complete 0x deployment/);
});

test('additional pairings survive import, count toward the pairing limit, and affect the draft', () => {
  const upper = `0x${'AB'.repeat(20)}`;
  const deployment = { chainId: 1, address: address(1), heldTokens: [address(2)] };
  const marketQuoteTokens = [upper.toLowerCase(), address(3)];
  assert.deepEqual(W.parseMarketQuoteTokens(`${upper}, ${address(3)}\n${upper}`), marketQuoteTokens);
  const got = W.parseInventoryImport(JSON.stringify([{ ...deployment, marketQuoteTokens: [upper, address(3), upper] }]));
  assert.deepEqual(got, [{ ...deployment, marketQuoteTokens }]);
  assert.equal(W.sameInventory(got, [deployment]), false);
  assert.equal(W.sameInventory(got, [{ ...deployment, marketQuoteTokens: marketQuoteTokens.toReversed() }]), true);
  assert.throws(() => W.normalizeInventory([{ ...deployment, marketQuoteTokens: Array(9).fill(address(3)) }]), /at most 8/);
  assert.throws(() => W.parseMarketQuoteTokens('CRV'), /complete 0x address/);
});

test('dirty comparison uses deployment identities and held candidates rather than editor row order', () => {
  const a = [{ chainId: 1, address: address(1), heldTokens: [address(2), address(3)] }, { chainId: 10, address: address(4), heldTokens: [] }];
  const b = [{ ...a[1] }, { ...a[0], heldTokens: [address(3), address(2)] }];
  assert.equal(W.sameInventory(a, b), true);
  assert.equal(W.sameInventory(a, [{ ...a[0], heldTokens: [] }, a[1]]), false);
  assert.equal(W.sameInventory(a, []), false);
});

test('saved review scope includes all five chain counts and excludes only the seed deployment identity', () => {
  const entries = W.normalizeInventory([{ chainId: 1, address: address(1) }, { chainId: 10, address: address(1) }, { chainId: 8453, address: address(3) }]);
  assert.deepEqual(W.inventoryCounts(entries), { 1: 1, 42161: 0, 10: 1, 8453: 1, 137: 0 });
  const seed = { chainId: 1, address: address(1) };
  assert.deepEqual(W.inventoryCandidates(entries, W.INVENTORY_CHAINS, seed).map((entry: { chainId: number }) => entry.chainId), [10, 8453]);
  assert.deepEqual(W.inventoryCandidates(entries, [1], seed), [], 'The seed alone cannot enable comparison');
  assert.deepEqual(W.inventoryCandidates(entries, [], seed), [], 'No selected chain means no candidates');
});
