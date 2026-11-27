import fs from 'node:fs';
import { errText, redact } from '../config.ts';
import { chainLabel, getChain } from '../chains.ts';
import { enqueue, getCursor, now, setCursor, stmt, tx } from '../db/db.ts';
import { listVerified, type BlockscoutPriority } from '../sources/blockscout.ts';
import { etherscan } from '../sources/etherscan.ts';
import { getPrices } from '../sources/prices.ts';
import { rpc } from '../sources/rpc.ts';
import type { RunOpts } from '../util/async.ts';
import { log } from '../util/log.ts';

/**
 * Priority from a balance hint: richer contracts get fetched first. `ethPerNative` converts the chain's native coin
 * to ETH so priorities compare across chains (1 on ETH-native chains).
 */
export function priorityFromWei(wei: string | null | undefined, ethPerNative = 1): number {
  if (!wei) return 0;
  let eth = 0;
  try {
    eth = (Number(BigInt(wei) / 10n ** 14n) / 1e4) * ethPerNative;
  } catch {
    return 0;
  }
  if (!(eth > 0)) return 0;
  return Math.max(1, Math.min(40, Math.round(10 + 5 * Math.log10(eth))));
}

/** Discovery cursor name for one chain and language. */
export const blockscoutCursor = (chainId: number, language: string) => `blockscout:${chainId}:${language}`;

/** ETH per unit of the chain's native coin, from current prices (1 for ETH-native chains, and when prices fail). */
async function nativeInEth(chainId: number): Promise<number> {
  if (getChain(chainId).native.llamaId === 'coingecko:ethereum') return 1;
  try {
    const [n, e] = await Promise.all([getPrices(chainId, ['native']), getPrices(1, ['native'])]);
    const r = (n.get('native')?.price ?? 0) / (e.get('native')?.price ?? 0);
    return Number.isFinite(r) && r > 0 ? r : 1;
  } catch (err) {
    log.warn(`native price for ${chainLabel(chainId)} unavailable, ranking its balances as ETH: ${redact(errText(err))}`);
    return 1;
  }
}

/**
 * Page through Blockscout's verified-contract list for one chain and language, queueing every address. Resumable:
 * the cursor `blockscout:<chain>:<language>` remembers the next page, and 'done' once the end was reached.
 * `restart` begins a new full walk from the first page (later runs continue that walk until it reaches the end
 * again). To pick up contracts verified since the last run, use discoverNewest, which has its own cursor.
 * The public instance and the PRO API page alike, so the cursor holds whichever route served the last page.
 * `priority` is the Blockscout client's: 'background' (default: jobs, schedules, watchers) leaves the credit reserve
 * alone; the CLI passes 'interactive'.
 */
export async function discoverBlockscout(
  chainId: number,
  language: 'vyper' | 'solidity',
  opts: { maxPages?: number; restart?: boolean; priority?: BlockscoutPriority } & RunOpts = {},
) {
  getChain(chainId);
  const name = blockscoutCursor(chainId, language);
  const tag = `blockscout:${language}`; // the row carries the chain; the tag says how it was found
  const saved: Record<string, string> | null | 'done' = JSON.parse(getCursor(name) ?? 'null');
  let cursor: Record<string, string> | null | 'done' = opts.restart ? null : saved;
  if (cursor === 'done') {
    log.info(`${name}: already fully listed (discover newest picks up new contracts; --restart walks the whole listing again)`);
    return { pages: 0, added: 0, done: true, aborted: false };
  }
  if (opts.restart && saved === 'done') log.info(`${name}: walking the whole listing again from the first page; later runs continue this walk until it reaches the end`);
  const weight = await nativeInEth(chainId);
  let pages = 0;
  let added = 0;
  const maxPages = opts.maxPages ?? Number.POSITIVE_INFINITY;
  while (pages < maxPages) {
    if (opts.signal?.aborted) return { pages, added, done: false, aborted: true };
    const { items, next } = await listVerified(chainId, language, cursor, { priority: opts.priority, signal: opts.signal });
    tx(() => {
      for (const it of items) {
        if (!/^0x[0-9a-f]{40}$/.test(it.address)) continue;
        if (enqueue(chainId, it.address, tag, priorityFromWei(it.balanceWei, weight), it.balanceWei)) added++;
      }
    });
    pages++;
    opts.onProgress?.(pages, Number.isFinite(maxPages) ? maxPages : undefined, `${added} new addresses`);
    if (!next) {
      setCursor(name, JSON.stringify('done'));
      log.info(`${name}: reached the end after ${pages} pages, ${added} new addresses`);
      return { pages, added, done: true, aborted: false };
    }
    cursor = next;
    setCursor(name, JSON.stringify(next));
    if (pages % 10 === 0) log.info(`${name}: ${pages} pages, ${added} new addresses`);
  }
  return { pages, added, done: false, aborted: false };
}

/** Discovery cursor of discoverNewest for one chain and language (never the full listing's cursor). */
export const newestCursor = (chainId: number, language: string) => `blockscout-newest:${chainId}:${language}`;

type NewestState = { mark: string | null; resume?: { cursor: Record<string, string>; newest: string; known?: number } };

/**
 * Queue contracts verified since the last run: walk Blockscout's listing from the newest end until reaching the
 * newest verification time seen last time (`mark`). Its own cursor (`blockscout-newest:<chain>:<language>`); the full
 * listing's cursor is never touched, so a finished ingest stays finished. A walk cut short (maxPages, abort) resumes
 * where it stopped next time, and only moves the mark once it has caught up. With no mark yet (first run), it stops
 * after `stopAfterKnown` addresses in a row that were already in the index (counted across runs, so a walk of one
 * page per run catches up too). `addresses` are the ones this call queued. For watchers (with a schedule).
 */
export async function discoverNewest(
  chainId: number,
  language: 'vyper' | 'solidity',
  opts: { maxPages?: number; stopAfterKnown?: number; priority?: BlockscoutPriority } & RunOpts = {},
): Promise<{ pages: number; added: number; caughtUp: boolean; aborted: boolean; addresses: string[] }> {
  getChain(chainId);
  const name = newestCursor(chainId, language);
  const tag = `blockscout:${language}`;
  const state: NewestState = JSON.parse(getCursor(name) ?? 'null') ?? { mark: null };
  const markMs = state.mark ? Date.parse(state.mark) : null;
  let cursor: Record<string, string> | null = state.resume?.cursor ?? null;
  let newest: string | null = state.resume?.newest ?? null;
  const weight = await nativeInEth(chainId);
  const maxPages = opts.maxPages ?? 20;
  const stopAfterKnown = opts.stopAfterKnown ?? 100;
  let pages = 0;
  let added = 0;
  let knownRun = state.resume?.known ?? 0;
  const addresses: string[] = [];
  for (;;) {
    if (opts.signal?.aborted) {
      if (newest && cursor) setCursor(name, JSON.stringify({ mark: state.mark, resume: { cursor, newest, known: knownRun } } satisfies NewestState));
      return { pages, added, caughtUp: false, aborted: true, addresses };
    }
    if (pages >= maxPages) {
      if (newest && cursor) setCursor(name, JSON.stringify({ mark: state.mark, resume: { cursor, newest, known: knownRun } } satisfies NewestState));
      log.info(`${name}: stopped after ${pages} pages, ${added} new addresses; the next run continues from there`);
      return { pages, added, caughtUp: false, aborted: false, addresses };
    }
    const { items, next } = await listVerified(chainId, language, cursor, { priority: opts.priority, signal: opts.signal });
    let reached = false;
    tx(() => {
      for (const it of items) {
        if (it.verifiedAt && (newest === null || Date.parse(it.verifiedAt) > Date.parse(newest))) newest = it.verifiedAt;
        if (markMs !== null && it.verifiedAt && Date.parse(it.verifiedAt) <= markMs) {
          reached = true;
          break;
        }
        if (!/^0x[0-9a-f]{40}$/.test(it.address)) continue;
        if (enqueue(chainId, it.address, tag, priorityFromWei(it.balanceWei, weight), it.balanceWei)) {
          added++;
          addresses.push(it.address);
          knownRun = 0;
        } else knownRun++;
      }
    });
    pages++;
    opts.onProgress?.(pages, maxPages, `${added} new addresses`);
    if (reached || !next || (markMs === null && knownRun >= stopAfterKnown)) break;
    cursor = next;
  }
  setCursor(name, JSON.stringify({ mark: newest ?? state.mark } satisfies NewestState));
  log.info(`${name}: caught up after ${pages} pages, ${added} new addresses`);
  return { pages, added, caughtUp: true, aborted: false, addresses };
}

/** A factory scan claimed longer ago than this belongs to a process that died: another scan may take it over. */
const SCAN_LEASE_SEC = 30 * 60;
/** Rescans re-read this many blocks below the last scan's end, in case the explorer indexed them late. */
const RESCAN_OVERLAP_BLOCKS = 1_000;

/**
 * Claim a factory for one scan, so concurrent expanders (jobs, CLI runs, other processes) never scan it twice.
 * An unscanned factory gets a provisional factory_scans row (children NULL); a scanned one (rescan) gets claimed_at.
 */
function claimFactory(chainId: number, factory: string, rescan: boolean): boolean {
  const t = now();
  if (rescan) {
    const r = stmt('UPDATE factory_scans SET claimed_at = ? WHERE chain_id = ? AND address = ? AND children IS NOT NULL AND (claimed_at IS NULL OR claimed_at < ?)').run(t, chainId, factory, t - SCAN_LEASE_SEC);
    return Number(r.changes) > 0;
  }
  const r = stmt(
    `INSERT INTO factory_scans(chain_id, address, scanned_at, to_block, children, claimed_at) VALUES (?, ?, ?, NULL, NULL, ?)
     ON CONFLICT(chain_id, address) DO UPDATE SET claimed_at = excluded.claimed_at
     WHERE factory_scans.children IS NULL AND (factory_scans.claimed_at IS NULL OR factory_scans.claimed_at < ?)`,
  ).run(chainId, factory, t, t, t - SCAN_LEASE_SEC);
  return Number(r.changes) > 0;
}

/** Give a claim back after a failed scan: a provisional row goes away (the factory counts as unscanned again). */
function releaseFactory(chainId: number, factory: string) {
  stmt('DELETE FROM factory_scans WHERE chain_id = ? AND address = ? AND children IS NULL').run(chainId, factory);
  stmt('UPDATE factory_scans SET claimed_at = NULL WHERE chain_id = ? AND address = ?').run(chainId, factory);
}

/**
 * Store a factory's children (queued for fetching) and its scan: `toBlock` is the last block the scan covered (the
 * next rescan continues from there), `children` the total known for this factory.
 */
function recordChildren(chainId: number, factory: string, children: { address: string; block: number }[], priority: number, toBlock: number | null, found: number) {
  tx(() => {
    const before = (stmt('SELECT children FROM factory_scans WHERE chain_id = ? AND address = ?').get(chainId, factory) as { children: number | null } | undefined)?.children ?? null;
    let fresh = 0;
    for (const ch of children) {
      if (!stmt('SELECT 1 FROM deployments WHERE chain_id = ? AND child = ?').get(chainId, ch.address)) fresh++;
      enqueue(chainId, ch.address, 'factory-child', priority);
      stmt('INSERT OR REPLACE INTO deployments(chain_id, child, factory, block) VALUES (?, ?, ?, ?)').run(chainId, ch.address, factory, ch.block);
    }
    // A first scan records what Etherscan reported (more than kept when capped); a rescan adds the new children.
    const total = before === null ? found : before + fresh;
    stmt(
      `INSERT INTO factory_scans(chain_id, address, scanned_at, to_block, children, claimed_at) VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(chain_id, address) DO UPDATE SET scanned_at = excluded.scanned_at, to_block = excluded.to_block, children = excluded.children, claimed_at = NULL`,
    ).run(chainId, factory, now(), toBlock, total);
  });
}

/** The block a factory's next scan starts at: just below where the last one ended (0 for a factory never scanned). */
function rescanFrom(chainId: number, factory: string): number {
  const s = stmt('SELECT to_block, children FROM factory_scans WHERE chain_id = ? AND address = ?').get(chainId, factory) as { to_block: number | null; children: number | null } | undefined;
  if (!s || s.children === null) return 0;
  // Scans from before to_block was recorded: continue from the newest child seen.
  const last = s.to_block ?? (stmt('SELECT MAX(block) b FROM deployments WHERE chain_id = ? AND factory = ?').get(chainId, factory) as { b: number | null }).b ?? 0;
  return Math.max(0, last - RESCAN_OVERLAP_BLOCKS);
}

/** Scan one factory (claimed) from `fromBlock` to the chain head; returns the children found in that window. */
async function scanFactory(chainId: number, factory: string, fromBlock: number, maxChildren: number, priority: number, signal?: AbortSignal) {
  const head = await rpc(chainId).blockNumber();
  const children = await etherscan(chainId).createdContracts(factory, { fromBlock, toBlock: head, signal });
  const capped = children.slice(0, maxChildren);
  recordChildren(chainId, factory, capped, priority, head, children.length);
  return { children, capped };
}

/**
 * For every indexed contract whose source deploys other contracts, list what it created (Etherscan internal txs)
 * and queue the children. This is how clones (e.g. factory pools) get found without knowing any protocol in advance.
 * `chainId` omitted means every chain, richest factories first. Each factory is claimed before it is scanned, so
 * concurrent expanders never scan one twice. `rescan` also continues every scanned factory from the block its last
 * scan reached (new children since then); each scan records the head block it covered.
 */
export async function expandFactories(opts: { chainId?: number; limit?: number; maxChildren?: number; language?: string; rescan?: boolean } & RunOpts = {}) {
  const t = now();
  const where = [
    'c.is_factory = 1',
    opts.rescan
      ? '(s.address IS NULL OR s.claimed_at IS NULL OR s.claimed_at < ?)'
      : '(s.address IS NULL OR (s.children IS NULL AND (s.claimed_at IS NULL OR s.claimed_at < ?)))',
  ];
  const params: (string | number)[] = [t - SCAN_LEASE_SEC];
  if (opts.chainId !== undefined) {
    where.push('c.chain_id = ?');
    params.push(opts.chainId);
  }
  if (opts.language) {
    where.push('c.language = ?');
    params.push(opts.language);
  }
  const rows = stmt(
    `SELECT c.chain_id, c.address, c.priority, c.name, s.children IS NOT NULL AS scanned FROM contracts c
     LEFT JOIN factory_scans s ON s.chain_id = c.chain_id AND s.address = c.address
     WHERE ${where.join(' AND ')}
     ORDER BY scanned ASC, c.priority DESC LIMIT ?`,
  ).all(...params, opts.limit ?? 1000) as { chain_id: number; address: string; priority: number; name: string | null; scanned: number }[];
  let total = 0;
  for (const [i, f] of rows.entries()) {
    if (opts.signal?.aborted) return { factories: i, children: total, aborted: true };
    const rescan = f.scanned === 1;
    if (!claimFactory(f.chain_id, f.address, rescan)) continue; // another expander has it
    try {
      const { children, capped } = await scanFactory(f.chain_id, f.address, rescan ? rescanFrom(f.chain_id, f.address) : 0, opts.maxChildren ?? 50_000, Math.max(1, f.priority - 1), opts.signal);
      total += capped.length;
      if (children.length) log.info(`factory ${i + 1}/${rows.length} ${f.name ?? ''} ${f.address} (chain ${f.chain_id}): ${children.length} children${rescan ? ' in the blocks since its last scan' : ''}`);
    } catch (e) {
      releaseFactory(f.chain_id, f.address);
      if (opts.signal?.aborted) return { factories: i, children: total, aborted: true };
      // The message only: job logs are returned by the API, and a stack would disclose local paths.
      log.warn(`factory ${f.address} (chain ${f.chain_id}): ${redact(errText(e))}`);
    }
    opts.onProgress?.(i + 1, rows.length, `${total} children`);
  }
  return { factories: rows.length, children: total, aborted: false };
}

/**
 * Look for children a scanned factory deployed since its last scan (from the block that scan reached), queue them,
 * and record the new end block. A factory never scanned is scanned from the start. Returns the new children found.
 */
export async function rescanFactory(chainId: number, address: string, opts: { maxChildren?: number } & RunOpts = {}): Promise<string[]> {
  const a = address.toLowerCase();
  const scanned = !!(stmt('SELECT 1 FROM factory_scans WHERE chain_id = ? AND address = ? AND children IS NOT NULL').get(chainId, a));
  if (!claimFactory(chainId, a, scanned)) throw new Error(`factory ${a} on ${chainLabel(chainId)} is being scanned by another process right now`);
  try {
    const before = new Set((stmt('SELECT child FROM deployments WHERE chain_id = ? AND factory = ?').all(chainId, a) as { child: string }[]).map((r) => r.child));
    const { capped } = await scanFactory(chainId, a, scanned ? rescanFrom(chainId, a) : 0, opts.maxChildren ?? 50_000, 5, opts.signal);
    return capped.map((c) => c.address).filter((c) => !before.has(c));
  } catch (e) {
    releaseFactory(chainId, a);
    throw e;
  }
}

/** Expand one known factory now, whether or not its source was flagged as a factory. */
export async function expandFactory(chainId: number, address: string, maxChildren = 50_000, opts: RunOpts = {}): Promise<string[]> {
  const a = address.toLowerCase();
  const children = await etherscan(chainId).createdContracts(a, { signal: opts.signal });
  const capped = children.slice(0, maxChildren);
  recordChildren(chainId, a, capped, 5, null, children.length);
  log.info(`factory ${a} (chain ${chainId}): ${children.length} children${children.length > capped.length ? ` (kept ${capped.length})` : ''}`);
  return capped.map((c) => c.address);
}

/** Queue addresses on one chain from a file (one per line, CSV first column, or JSON array) or a comma list. */
export function discoverAddresses(chainId: number, input: string, tag = 'manual', priority = 20): number {
  getChain(chainId);
  let text = input;
  if (fs.existsSync(input)) text = fs.readFileSync(input, 'utf8');
  const addrs = [...new Set((text.match(/0x[0-9a-fA-F]{40}/g) ?? []).map((a) => a.toLowerCase()))];
  let added = 0;
  tx(() => {
    for (const a of addrs) if (enqueue(chainId, a, tag, priority)) added++;
  });
  return added;
}
