/**
 * The valuation feature's tables and caches (migration 150). Every lookup has an index (most are primary keys).
 *
 *  valuation_assets    adapter output per (chain, address, adapter, block), with price provenance, read back for that
 *                      exact block only (a block's state never changes). Rows of blocks under an hour old when
 *                      computed ("recent", usually 'latest' views) are pruned after a day; older blocks are kept.
 *  valuation_probes    does a group of identical code answer an adapter's interface (Curve coins(), a V2 pair,
 *                      ERC-4626)? One probe per code hash (per code hash + implementation for storage proxies), so a
 *                      result set of 10,000 clones of one token costs one probe, not 10,000.
 *  valuation_shapes    per-address structure that never changes once set: Curve coins, a pair's tokens, a vault's asset.
 *  valuation_holdings  tokens Blockscout says an address holds now (discovery only; amounts are read on-chain at the
 *                      query's block). Fresh for 6 hours.
 *  valuation_tokens    ERC-20 symbol and decimals.
 *  valuation_pools     DEX pools found for a token (discovered at the chain head; valid for every earlier block).
 *  valuation_prices    final prices with provenance (DefiLlama, LP, vault or DEX) per exact block (bucket 'b<block>'),
 *                      including "no price" answers so unpriced tokens are not asked again; recent blocks' rows are
 *                      pruned after a day.
 */
import type { DatabaseSync } from 'node:sqlite';
import { now, stmt, tx } from '../../db/db.ts';
import { addColumnIfMissing } from '../../db/migrations.ts';
import type { AssetDetail, At, PriceInfo } from './types.ts';

export const RECENT_SEC = 3600;
export const HOLDINGS_TTL_SEC = 6 * 3600;
export const POOLS_TTL_SEC = 6 * 3600;
/** A negative probe for an address we know nothing about (no code hash) is retried after a day. */
const ADDRESS_PROBE_TTL_SEC = 86_400;

export const DDL = `
CREATE TABLE IF NOT EXISTS valuation_assets (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  adapter TEXT NOT NULL,
  block INTEGER NOT NULL,
  recent INTEGER NOT NULL DEFAULT 0,
  assets TEXT NOT NULL,
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, address, adapter, block)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS valuation_assets_recent ON valuation_assets(chain_id, address, adapter, recent, computed_at);
CREATE INDEX IF NOT EXISTS valuation_assets_age ON valuation_assets(recent, computed_at);

CREATE TABLE IF NOT EXISTS valuation_probes (
  chain_id INTEGER NOT NULL,
  adapter TEXT NOT NULL,
  group_key TEXT NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, adapter, group_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS valuation_shapes (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  adapter TEXT NOT NULL,
  detail TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, address, adapter)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS valuation_holdings (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  tokens TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, address)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS valuation_tokens (
  chain_id INTEGER NOT NULL,
  token TEXT NOT NULL,
  symbol TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, token)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS valuation_pools (
  chain_id INTEGER NOT NULL,
  token TEXT NOT NULL,
  pools TEXT NOT NULL,
  checked_block INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, token)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS valuation_prices (
  chain_id INTEGER NOT NULL,
  token TEXT NOT NULL,
  bucket TEXT NOT NULL,
  price TEXT,
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, token, bucket)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS valuation_prices_age ON valuation_prices(bucket, computed_at);
`;

export function migrate(db: DatabaseSync): void {
  db.exec(DDL);
}

/** This feature's adapter ids, as the core stores their answers in valuation_extras. */
const OUR_ADAPTERS = ['curve', 'univ2', 'erc4626', 'holdings'];

/**
 * Migration 151: every cache is read by exact block, and self-reported numbers are bounded by real balances. Answers
 * computed before that may belong to another block (the old "recent" reuse) or count a contract's unchecked reports,
 * so this feature's answer caches are emptied, here and in the core's valuation_extras (the core asks again). Prices
 * gain a `recent` column for pruning (bucket is always 'b<block>' now). Discovery caches (probes, shapes, holdings,
 * token metadata, pools) do not depend on either and are kept. Idempotent; runs after 150 (which creates the tables).
 */
export function migrateExactBlocks(db: DatabaseSync): void {
  addColumnIfMissing(db, 'valuation_prices', 'recent', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    DELETE FROM valuation_assets;
    DELETE FROM valuation_prices;
    DROP INDEX IF EXISTS valuation_assets_recent;
    DROP INDEX IF EXISTS valuation_prices_age;
    CREATE INDEX IF NOT EXISTS valuation_prices_recent ON valuation_prices(recent, computed_at);
  `);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'valuation_extras'").get())
    db.prepare(`DELETE FROM valuation_extras WHERE adapter IN (${OUR_ADAPTERS.map(() => '?').join(', ')})`).run(...OUR_ADAPTERS);
}

/**
 * Migration 152: answers that may rest on a miss cached for an unfinished derivation. Before this migration a token
 * whose LP / vault derivation hit an RPC failure or ran out of time was cached as "no price" at that block (forever,
 * for a historical block), and adapter answers holding it at $0 were cached as complete. So every cached miss goes
 * (each is looked up again once, now only cached when every route finished), and so does every adapter answer of
 * this feature that holds an unpriced asset, here and in the core's valuation_extras (the core asks again).
 */
export function migrateRetryUnfinished(db: DatabaseSync): void {
  db.exec('DELETE FROM valuation_prices WHERE price IS NULL');
  const stale = db.prepare(`SELECT chain_id, address, adapter, block FROM valuation_assets WHERE instr(assets, '"price":null') > 0`).all() as {
    chain_id: number;
    address: string;
    adapter: string;
    block: number;
  }[];
  const hasExtras = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'valuation_extras'").get();
  const dropAsset = db.prepare('DELETE FROM valuation_assets WHERE chain_id = ? AND address = ? AND adapter = ? AND block = ?');
  const dropExtra = hasExtras ? db.prepare('DELETE FROM valuation_extras WHERE chain_id = ? AND address = ? AND block = ? AND adapter = ?') : null;
  for (const r of stale) {
    dropAsset.run(r.chain_id, r.address, r.adapter, r.block);
    dropExtra?.run(r.chain_id, r.address, r.block, r.adapter);
  }
}

/**
 * Which of `adapters` the core holds an answer from for each address at `block` (its valuation_extras: a complete
 * answer covers every address asked; an address an adapter skipped, timed out on or failed for has no row). Used to
 * say which rows were not looked at this time.
 */
export function answeredBy(chainId: number, block: number, addresses: string[], adapters: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!addresses.length || !adapters.length) return out;
  const list = [...new Set(addresses)];
  for (let i = 0; i < list.length; i += 400) {
    const part = list.slice(i, i + 400);
    const rows = stmt(
      `SELECT address, adapter FROM valuation_extras WHERE chain_id = ? AND block = ? AND address IN (${part.map(() => '?').join(',')}) AND adapter IN (${adapters.map(() => '?').join(',')})`,
    ).all(chainId, block, ...part, ...adapters) as { address: string; adapter: string }[];
    for (const r of rows) {
      const s = out.get(r.address) ?? new Set<string>();
      s.add(r.adapter);
      out.set(r.address, s);
    }
  }
  return out;
}

/** Addresses the 'curve' adapter knows as Curve pools (their coins are in valuation_shapes). */
export function curvePools(chainId: number, addresses: string[]): Set<string> {
  const out = new Set<string>();
  const get = stmt("SELECT 1 FROM valuation_shapes WHERE chain_id = ? AND address = ? AND adapter = 'curve'");
  for (const a of new Set(addresses)) if (get.get(chainId, a)) out.add(a);
  return out;
}

const parse = <T>(s: string | null | undefined, fallback: T): T => {
  if (typeof s !== 'string') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

/* --------------------------------------------------------------------------------------------- adapter output */

/** Cached adapter output for each address that has one at exactly this block (never another block's answer). */
export function loadAssets(at: At, adapter: string, addresses: string[]): Map<string, AssetDetail[]> {
  const out = new Map<string, AssetDetail[]>();
  const exact = stmt('SELECT assets FROM valuation_assets WHERE chain_id = ? AND address = ? AND adapter = ? AND block = ?');
  for (const a of addresses) {
    const row = exact.get(at.chainId, a, adapter, at.block) as { assets: string } | undefined;
    if (row) out.set(a, parse<AssetDetail[]>(row.assets, []));
  }
  return out;
}

export function saveAssets(at: At, adapter: string, rows: Map<string, AssetDetail[]>): void {
  if (!rows.size) return;
  const put = stmt('INSERT OR REPLACE INTO valuation_assets(chain_id, address, adapter, block, recent, assets, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const t = now();
  tx(() => {
    for (const [a, assets] of rows) put.run(at.chainId, a, adapter, at.block, at.recent ? 1 : 0, JSON.stringify(assets), t);
  });
}

/* --------------------------------------------------------------------------------------------- probes + shapes */

export type Probe = { ok: boolean; detail: string | null };

export function loadProbes(chainId: number, adapter: string, keys: string[]): Map<string, Probe> {
  const out = new Map<string, Probe>();
  const get = stmt('SELECT ok, detail, checked_at FROM valuation_probes WHERE chain_id = ? AND adapter = ? AND group_key = ?');
  const t = now();
  for (const k of keys) {
    const r = get.get(chainId, adapter, k) as { ok: number; detail: string | null; checked_at: number } | undefined;
    if (!r) continue;
    // Groups keyed by a bare address (no code hash known) are re-probed after a day when negative.
    if (!r.ok && k.startsWith('addr:') && t - r.checked_at > ADDRESS_PROBE_TTL_SEC) continue;
    out.set(k, { ok: r.ok === 1, detail: r.detail });
  }
  return out;
}

export function saveProbes(chainId: number, adapter: string, rows: Map<string, Probe>): void {
  if (!rows.size) return;
  const put = stmt('INSERT OR REPLACE INTO valuation_probes(chain_id, adapter, group_key, ok, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?)');
  const t = now();
  tx(() => {
    for (const [k, p] of rows) put.run(chainId, adapter, k, p.ok ? 1 : 0, p.detail, t);
  });
}

export function loadShapes<T>(chainId: number, adapter: string, addresses: string[]): Map<string, T> {
  const out = new Map<string, T>();
  const get = stmt('SELECT detail FROM valuation_shapes WHERE chain_id = ? AND address = ? AND adapter = ?');
  for (const a of addresses) {
    const r = get.get(chainId, a, adapter) as { detail: string } | undefined;
    if (r) {
      const d = parse<T | null>(r.detail, null);
      if (d !== null) out.set(a, d);
    }
  }
  return out;
}

export function saveShapes(chainId: number, adapter: string, rows: Map<string, unknown>): void {
  if (!rows.size) return;
  const put = stmt('INSERT OR REPLACE INTO valuation_shapes(chain_id, address, adapter, detail, checked_at) VALUES (?, ?, ?, ?, ?)');
  const t = now();
  tx(() => {
    for (const [a, d] of rows) put.run(chainId, a, adapter, JSON.stringify(d), t);
  });
}

/** Addresses already valued structurally (a Curve pool, a V2 pair or an ERC-4626 vault): holdings skips them. */
export function structuralAddresses(chainId: number, addresses: string[]): Set<string> {
  const out = new Set<string>();
  const get = stmt("SELECT 1 FROM valuation_shapes WHERE chain_id = ? AND address = ? AND adapter IN ('curve', 'univ2', 'erc4626') LIMIT 1");
  for (const a of addresses) if (get.get(chainId, a)) out.add(a);
  return out;
}

/* --------------------------------------------------------------------------------------------- holdings discovery */

export type HeldToken = { token: string; symbol: string; decimals: number };

export function loadHoldings(chainId: number, addresses: string[], maxAgeSec = HOLDINGS_TTL_SEC): Map<string, HeldToken[]> {
  const out = new Map<string, HeldToken[]>();
  const get = stmt('SELECT tokens FROM valuation_holdings WHERE chain_id = ? AND address = ? AND fetched_at > ?');
  const since = now() - maxAgeSec;
  for (const a of addresses) {
    const r = get.get(chainId, a, since) as { tokens: string } | undefined;
    if (r) out.set(a, parse<HeldToken[]>(r.tokens, []));
  }
  return out;
}

export function saveHoldings(chainId: number, rows: Map<string, HeldToken[]>, source: string): void {
  if (!rows.size) return;
  const put = stmt('INSERT OR REPLACE INTO valuation_holdings(chain_id, address, tokens, source, fetched_at) VALUES (?, ?, ?, ?, ?)');
  const t = now();
  tx(() => {
    for (const [a, list] of rows) put.run(chainId, a, JSON.stringify(list), source, t);
  });
}

/**
 * Per group of identical code (runner.ts groupKeys: a code hash, with the implementation for storage-based proxies),
 * how many members anywhere in the index have a fresh holdings lookup, and how many of those hold any ERC-20. Lets a
 * query skip a clone family whose sampled members hold nothing without looking them up again (the members asked in
 * an earlier query count too). Keys of addresses the index does not know ('addr:') have no group.
 */
export function groupHoldings(chainId: number, keys: Iterable<string>, maxAgeSec = HOLDINGS_TTL_SEC): Map<string, { checked: number; holding: number }> {
  const out = new Map<string, { checked: number; holding: number }>();
  const since = now() - maxAgeSec;
  const plain = stmt(
    `SELECT COUNT(*) AS checked, COALESCE(SUM(h.tokens != '[]'), 0) AS holding FROM contracts c JOIN valuation_holdings h ON h.chain_id = c.chain_id AND h.address = c.address
     WHERE c.chain_id = ? AND c.code_hash = ? AND (c.proxy_kind IS NULL OR c.proxy_kind = 'eip1167') AND h.fetched_at > ?`,
  );
  const proxied = stmt(
    `SELECT COUNT(*) AS checked, COALESCE(SUM(h.tokens != '[]'), 0) AS holding FROM contracts c JOIN valuation_holdings h ON h.chain_id = c.chain_id AND h.address = c.address
     WHERE c.chain_id = ? AND c.code_hash = ? AND c.proxy_kind IS NOT NULL AND c.proxy_kind != 'eip1167' AND COALESCE(c.implementation, '') = ? AND h.fetched_at > ?`,
  );
  for (const k of new Set(keys)) {
    if (k.startsWith('addr:')) continue;
    const bar = k.indexOf('|');
    const r = (bar < 0 ? plain.get(chainId, k, since) : proxied.get(chainId, k.slice(0, bar), k.slice(bar + 1), since)) as { checked: number; holding: number };
    out.set(k, { checked: Number(r.checked), holding: Number(r.holding) });
  }
  return out;
}

/* --------------------------------------------------------------------------------------------- token metadata */

export type TokenMeta = { symbol: string; decimals: number };

export function loadTokenMeta(chainId: number, tokens: string[]): Map<string, TokenMeta> {
  const out = new Map<string, TokenMeta>();
  const get = stmt('SELECT symbol, decimals FROM valuation_tokens WHERE chain_id = ? AND token = ?');
  for (const t of tokens) {
    const r = get.get(chainId, t) as TokenMeta | undefined;
    if (r) out.set(t, { symbol: r.symbol, decimals: r.decimals });
  }
  return out;
}

export function saveTokenMeta(chainId: number, rows: Map<string, TokenMeta>): void {
  if (!rows.size) return;
  const put = stmt('INSERT OR REPLACE INTO valuation_tokens(chain_id, token, symbol, decimals, checked_at) VALUES (?, ?, ?, ?, ?)');
  const t = now();
  tx(() => {
    for (const [k, m] of rows) put.run(chainId, k, m.symbol, m.decimals, t);
  });
}

/* --------------------------------------------------------------------------------------------- DEX pool discovery */

export type PoolRef = { pool: string; dex: string; kind: 'v2' | 'v3'; quote: string; fee?: number };
export type PoolsEntry = { pools: PoolRef[]; checkedBlock: number; checkedAt: number };

/**
 * Cached pool lists usable at `block`: discovery ran at the chain head, so it covers every earlier block. For a recent
 * block the list must be under 6 hours old (new pools may have appeared since).
 */
export function loadPools(chainId: number, tokens: string[], block: number, recent: boolean): Map<string, PoolRef[]> {
  const out = new Map<string, PoolRef[]>();
  const get = stmt('SELECT pools, checked_block, checked_at FROM valuation_pools WHERE chain_id = ? AND token = ?');
  const t = now();
  for (const tok of tokens) {
    const r = get.get(chainId, tok) as { pools: string; checked_block: number; checked_at: number } | undefined;
    if (!r) continue;
    if (block > r.checked_block && (!recent || t - r.checked_at > POOLS_TTL_SEC)) continue;
    out.set(tok, parse<PoolRef[]>(r.pools, []));
  }
  return out;
}

export function savePools(chainId: number, rows: Map<string, PoolRef[]>, checkedBlock: number): void {
  if (!rows.size) return;
  const put = stmt('INSERT OR REPLACE INTO valuation_pools(chain_id, token, pools, checked_block, checked_at) VALUES (?, ?, ?, ?, ?)');
  const t = now();
  tx(() => {
    for (const [tok, pools] of rows) put.run(chainId, tok, JSON.stringify(pools), checkedBlock, t);
  });
}

/* --------------------------------------------------------------------------------------------- prices */

/** Prices are cached per exact block: a price is the state of pools and markets at one block. */
export const priceBucket = (at: At) => `b${at.block}`;

/** Cached prices at exactly this block: a PriceInfo, or null when the token is known to have no price there. Absent = unknown. */
export function loadPrices(at: At, tokens: string[]): Map<string, PriceInfo | null> {
  const out = new Map<string, PriceInfo | null>();
  const get = stmt('SELECT price FROM valuation_prices WHERE chain_id = ? AND token = ? AND bucket = ?');
  const bucket = priceBucket(at);
  for (const t of tokens) {
    const r = get.get(at.chainId, t, bucket) as { price: string | null } | undefined;
    if (!r) continue;
    out.set(t, r.price === null ? null : parse<PriceInfo | null>(r.price, null));
  }
  return out;
}

export function savePrices(at: At, rows: Map<string, PriceInfo | null>): void {
  if (!rows.size) return;
  const put = stmt('INSERT OR REPLACE INTO valuation_prices(chain_id, token, bucket, price, computed_at, recent) VALUES (?, ?, ?, ?, ?, ?)');
  const bucket = priceBucket(at);
  const t = now();
  tx(() => {
    for (const [tok, p] of rows) put.run(at.chainId, tok, bucket, p === null ? null : JSON.stringify(p), t, at.recent ? 1 : 0);
  });
}

/* --------------------------------------------------------------------------------------------- housekeeping */

let lastPrune = 0;
/**
 * Drop cache rows of recent blocks (usually 'latest' views) computed over a day ago, at most once an hour per process.
 * The core reuses a 'latest' block for up to 6 hours, so its rows outlive that; rows of older blocks are kept.
 */
export function pruneRecent(force = false): number {
  const t = now();
  if (!force && t - lastPrune < RECENT_SEC) return 0;
  lastPrune = t;
  let n = 0;
  tx(() => {
    n += Number(stmt('DELETE FROM valuation_assets WHERE recent = 1 AND computed_at < ?').run(t - 86_400).changes);
    n += Number(stmt('DELETE FROM valuation_prices WHERE recent = 1 AND computed_at < ?').run(t - 86_400).changes);
  });
  return n;
}

/** Row counts per table (CLI and doc numbers). */
export function tableCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of ['valuation_assets', 'valuation_probes', 'valuation_shapes', 'valuation_holdings', 'valuation_tokens', 'valuation_pools', 'valuation_prices'])
    out[t] = (stmt(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  return out;
}
