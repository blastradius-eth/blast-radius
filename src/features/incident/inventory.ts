import { isChainId } from '../../chains.ts';
import type { Migration } from '../../core/registry.ts';
import { now, stmt } from '../../db/db.ts';

export const MAX_DEPLOYMENTS = 100;
export const MAX_HELD_TOKENS = 24;
export const MAX_MARKET_QUOTE_TOKENS = 8;
export const ADDRESS = /^0x[0-9a-f]{40}$/i;

export type ManagedDeployment = { chainId: number; address: string; heldTokens: string[]; marketQuoteTokens?: string[] };
export class InventoryValidationError extends Error {}
export type InventoryState = {
  entries: ManagedDeployment[];
  source: 'saved' | 'environment' | 'empty';
  maxDeployments: number;
  maxHeldTokens: number;
  maxMarketQuoteTokens: number;
};

export const INVENTORY_MIGRATION: Migration = {
  id: '181-incident-inventory',
  up: (db) => db.exec(`
    CREATE TABLE IF NOT EXISTS incident_inventory (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      entries TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `),
};

/** Validate before storing; errors name fields and limits, never submitted addresses or values. */
export function validateInventoryEntries(items: unknown): ManagedDeployment[] {
  if (!Array.isArray(items) || items.length > MAX_DEPLOYMENTS) {
    throw new InventoryValidationError('Incident inventory must be an array of at most 100 deployments.');
  }
  const seen = new Set<string>();
  return items.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new InventoryValidationError('Invalid incident inventory entry.');
    const { chainId, address, heldTokens = [], marketQuoteTokens = [] } = item;
    if (!isChainId(chainId) || typeof address !== 'string' || !ADDRESS.test(address)
      || !Array.isArray(heldTokens) || heldTokens.length > MAX_HELD_TOKENS
      || heldTokens.some((token) => typeof token !== 'string' || !ADDRESS.test(token))) {
      throw new InventoryValidationError('Each incident inventory entry needs a supported chainId, an address, and at most 24 heldTokens.');
    }
    if (!Array.isArray(marketQuoteTokens) || marketQuoteTokens.length > MAX_MARKET_QUOTE_TOKENS
      || marketQuoteTokens.some((token) => typeof token !== 'string' || !ADDRESS.test(token))) {
      throw new InventoryValidationError('Each incident inventory entry allows at most 8 marketQuoteTokens, all EVM addresses.');
    }
    const normalized = address.toLowerCase();
    const key = `${chainId}:${normalized}`;
    if (seen.has(key)) throw new InventoryValidationError('Incident inventory contains a duplicate deployment.');
    seen.add(key);
    const pairingAssets = [...new Set<string>(marketQuoteTokens.map((token: string) => token.toLowerCase()))];
    return { chainId, address: normalized, heldTokens: [...new Set<string>(heldTokens.map((token: string) => token.toLowerCase()))],
      ...(pairingAssets.length ? { marketQuoteTokens: pairingAssets } : {}) };
  });
}

export function readInventory(raw = process.env.BLAST_INCIDENT_INVENTORY): ManagedDeployment[] {
  if (!raw?.trim()) return [];
  if (raw.length > 200_000) throw new Error('BLAST_INCIDENT_INVENTORY is too large.');
  let items: unknown;
  try {
    items = JSON.parse(raw);
  } catch {
    throw new Error('BLAST_INCIDENT_INVENTORY must be a JSON array.');
  }
  return validateInventoryEntries(items);
}

const state = (entries: ManagedDeployment[], source: InventoryState['source']): InventoryState =>
  ({ entries, source, maxDeployments: MAX_DEPLOYMENTS, maxHeldTokens: MAX_HELD_TOKENS, maxMarketQuoteTokens: MAX_MARKET_QUOTE_TOKENS });

/** A saved empty list is deliberate: only absence of a saved row falls back to the legacy environment value. */
export function loadInventory(): InventoryState {
  const saved = stmt('SELECT entries FROM incident_inventory WHERE singleton = 1').get() as { entries: string } | undefined;
  if (saved) {
    try { return state(validateInventoryEntries(JSON.parse(saved.entries)), 'saved'); }
    catch { throw new Error('The saved incident inventory is invalid. Save a valid inventory to continue.'); }
  }
  const raw = process.env.BLAST_INCIDENT_INVENTORY;
  return state(readInventory(raw), raw?.trim() ? 'environment' : 'empty');
}

export function saveInventory(items: unknown): InventoryState {
  const entries = validateInventoryEntries(items);
  stmt('INSERT INTO incident_inventory (singleton, entries, updated_at) VALUES (1, ?, ?) ON CONFLICT(singleton) DO UPDATE SET entries = excluded.entries, updated_at = excluded.updated_at')
    .run(JSON.stringify(entries), now());
  return state(entries, 'saved');
}
