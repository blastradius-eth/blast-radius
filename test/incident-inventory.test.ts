/** Saved inventory pairing assets are private, bounded input to per-match exposure reads; no network is used. */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const env = prepareEnv({
  features: 'incident,bytecode,valuation',
  featuresDir: fileURLToPath(new URL('../src/features', import.meta.url)),
  env: { BLAST_INCIDENT_INVENTORY: '' },
});
const { db } = await bootTest(env);
const { validateInventoryEntries, loadInventory, readInventory, saveInventory, InventoryValidationError } = await import('../src/features/incident/inventory.ts');
const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const upper = (account: string) => account.toUpperCase().replace('0X', '0x');
const savedFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('inventory tests must stay offline'); };
after(() => { globalThis.fetch = savedFetch; db.closeDb(); env.cleanup(); });

test('optional market pairing assets normalize and dedupe independently from held LP candidates on all five chains', () => {
  const entries = [1, 42161, 10, 8453, 137].map((chainId) => ({
    chainId, address: upper(address(0xabcd)), heldTokens: [upper(address(0xcdef))],
    marketQuoteTokens: [upper(address(0xface)), address(0xface), address(0xbeef)],
  }));
  assert.deepEqual(validateInventoryEntries(entries), entries.map((entry) => ({
    chainId: entry.chainId, address: address(0xabcd), heldTokens: [address(0xcdef)],
    marketQuoteTokens: [address(0xface), address(0xbeef)],
  })));
  const eight = Array.from({ length: 8 }, (_, i) => address(100 + i));
  assert.deepEqual(validateInventoryEntries([{ chainId: 1, address: address(1), marketQuoteTokens: eight }])[0].marketQuoteTokens, eight);
});

test('legacy entries and explicitly empty pairing lists preserve the old serialized entry shape', () => {
  const old = [{ chainId: 1, address: address(1), heldTokens: [] }];
  assert.deepEqual(validateInventoryEntries([{ chainId: 1, address: address(1) }]), old);
  assert.deepEqual(validateInventoryEntries([{ ...old[0], marketQuoteTokens: [] }]), old);
  assert.deepEqual(readInventory(JSON.stringify(old)), old);
  assert.equal('marketQuoteTokens' in validateInventoryEntries(old)[0], false);
});

test('saved optional quotes survive database reopen and saved empty still overrides environment inventory', () => {
  const entries = [{ chainId: 8453, address: address(1), heldTokens: [], marketQuoteTokens: [address(2)] }];
  const saved = saveInventory(entries);
  assert.equal(saved.maxMarketQuoteTokens, 8);
  assert.equal(saved.maxHeldTokens, 24);
  assert.equal(saved.source, 'saved');
  assert.deepEqual(saved.entries, entries);
  db.closeDb();
  db.openDb(env.dbFile);
  assert.deepEqual(loadInventory(), saved);
  process.env.BLAST_INCIDENT_INVENTORY = JSON.stringify([{ chainId: 10, address: address(20), marketQuoteTokens: [address(21)] }]);
  saveInventory([]);
  assert.deepEqual(loadInventory().entries, []);
  assert.equal(loadInventory().source, 'saved');
  assert.equal(loadInventory().maxMarketQuoteTokens, 8);
  delete process.env.BLAST_INCIDENT_INVENTORY;
});

test('invalid optional pairing assets fail before changing saved entries and never echo submitted values', () => {
  const original = [{ chainId: 1, address: address(1), heldTokens: [], marketQuoteTokens: [address(2)] }];
  saveInventory(original);
  const privateText = 'private-invalid-market-quote';
  for (const marketQuoteTokens of [null, privateText, {}, [privateText], [23], Array.from({ length: 9 }, (_, i) => address(100 + i))]) {
    assert.throws(() => saveInventory([{ chainId: 1, address: address(1), marketQuoteTokens }]), (error) => {
      assert.ok(error instanceof InventoryValidationError);
      assert.match(error.message, /at most 8 marketQuoteTokens/);
      assert.equal(error.message.includes(privateText), false);
      return true;
    });
    assert.deepEqual(loadInventory().entries, original);
  }
  assert.equal((db.openDb().prepare('SELECT count(*) AS n FROM contracts').get() as { n: number }).n, 0,
    'saving pairing assets does not index contracts');
});
