/**
 * What the index already knows about a contract's value, read without any network call, and the rule that turns
 * held and issued value into value at risk.
 *
 * A target added by address takes its value at open from here: the stored valuation at the newest block whose time is
 * recent (the core's own freshness rule for 'latest', 6 hours), never "whichever valuation was computed last", which
 * can be a historical replay block. The registered valuation adapters' cached answers at that block are merged the
 * way a query merges them (the core's storedValuation does it; a core without it is served by the same merge here),
 * so the value is comparable with a committed list's totalUsd and with what cases:revalue stores. With no recent
 * valuation the value at open stays empty and the target's first revaluation sets it (revalue.ts).
 */
import { valuationAdapters, type ValuationAdapter } from '../../core/registry.ts';
import { now, stmt } from '../../db/db.ts';
import { getChain } from '../../chains.ts';
import * as valuation from '../../value/valuation.ts';
import { tokensFor } from '../../value/tokens.ts';

/** A stored value counts as "now" when its block is at most this old (the core's default for 'latest'). */
export const RECENT_SEC = 6 * 3600;

const NATIVE_PLACEHOLDERS = ['native', '0x0000000000000000000000000000000000000000', '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'];
const core = valuation as Record<string, unknown>;

/** What the core values for every address on a chain: the native placeholders and the chain's major tokens. */
export const coreCounted = (chainId: number): Set<string> => new Set([...NATIVE_PLACEHOLDERS, ...tokensFor(chainId).map((t) => t.address.toLowerCase())]);

/**
 * Value at risk from what a contract holds (adapters' assets included) and what it issued, by the core's rule
 * (valuation.valueAtRisk: the larger of the two, so a backed token's holdings and supply are not counted twice), which
 * is how a committed list's totalUsd is computed; a core without that rule summed them.
 */
export function valueAtRisk(heldUsd: number, tokenUsd: number): number {
  const rule = core.valueAtRisk;
  return typeof rule === 'function' ? (rule as (h: number, t: number) => number)(heldUsd, tokenUsd) : (heldUsd || 0) + (tokenUsd || 0);
}

/** The adapters' cached extra value of one address at one block (USD), deduplicated like the core's merge. */
export function storedExtrasUsd(chainId: number, address: string, block: number, adapters: Pick<ValuationAdapter, 'id'>[] = valuationAdapters()): number {
  if (!adapters.length) return 0;
  const seen = coreCounted(chainId);
  let usd = 0;
  for (const a of adapters) {
    const row = stmt('SELECT assets FROM valuation_extras WHERE chain_id = ? AND address = ? AND block = ? AND adapter = ?').get(chainId, address, block, a.id) as
      | { assets: string }
      | undefined;
    if (!row) continue;
    let list: unknown;
    try {
      list = JSON.parse(row.assets);
    } catch {
      continue;
    }
    if (!Array.isArray(list)) continue;
    for (const x of list as { usd?: unknown; token?: unknown }[]) {
      if (!x || typeof x.usd !== 'number' || !Number.isFinite(x.usd) || x.usd <= 0) continue;
      const token = typeof x.token === 'string' ? x.token.toLowerCase() : undefined;
      if (token && seen.has(token)) continue;
      if (token) seen.add(token);
      usd += x.usd;
    }
  }
  return usd;
}

/**
 * Whether the core would reuse a stored valuation row: computed under its current value rules with every price source
 * registered now (the core's isCurrentValuation). A core without that rule reuses every row.
 */
function isCurrent(row: Record<string, unknown>): boolean {
  const rule = core.isCurrentValuation;
  return typeof rule === 'function' ? (rule as (row: Record<string, unknown>) => boolean)(row) : true;
}

/**
 * One address's stored value at risk at exactly `block`, with the adapters' cached answers there merged: the core's
 * storedValuation(chain, address, block) when it reads a given block (its own merge and rule, and only a current row:
 * its null is final), else the same here. `adapters` forces the merge here with those adapters (tests). Null when
 * that block was never valued, or its value is not current (older value rules, a price source registered since): a
 * query would value it again, so it is no value at open.
 */
export function storedValueAt(chainId: number, address: string, block: number, adapters?: Pick<ValuationAdapter, 'id'>[]): number | null {
  const a = address.toLowerCase();
  const read = core.storedValuation;
  if (!adapters && typeof read === 'function') {
    const r = (read as (chainId: number, address: string, block?: number) => { block?: unknown; total_usd?: unknown } | null)(chainId, a, block);
    return r && r.block === block && typeof r.total_usd === 'number' && Number.isFinite(r.total_usd) && r.total_usd >= 0 ? r.total_usd : null;
  }
  const v = stmt('SELECT * FROM valuations WHERE chain_id = ? AND address = ? AND block = ?').get(chainId, a, block) as
    | ({ held_usd: number; token_usd: number } & Record<string, unknown>)
    | undefined;
  if (!v || !isCurrent(v)) return null;
  const usd = valueAtRisk(v.held_usd + storedExtrasUsd(chainId, a, block, adapters ?? valuationAdapters()), v.token_usd);
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** Stored answers per adapter at one block: adapter id -> the addresses it answered for (and when). */
function storedAnswers(chainId: number, addresses: string[], block: number, adapterId: string, computedBy?: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < addresses.length; i += 400) {
    const part = addresses.slice(i, i + 400);
    const sql = `SELECT address FROM valuation_extras WHERE chain_id = ? AND block = ? AND adapter = ?${computedBy === undefined ? '' : ' AND computed_at <= ?'} AND address IN (${part.map(() => '?').join(',')})`;
    const args = computedBy === undefined ? [chainId, block, adapterId, ...part] : [chainId, block, adapterId, computedBy, ...part];
    for (const r of stmt(sql).all(...args) as { address: string }[]) out.add(r.address);
  }
  return out;
}

const chainName = (chainId: number) => {
  try {
    return getChain(chainId).name;
  } catch {
    return `chain ${chainId}`;
  }
};

/**
 * A core warning that says adapter `id` ran on the chain but left addresses out: it skipped them on purpose (a bounded
 * adapter's budget ran out: "did not get to N of M addresses on <chain>") or ran out of time, with a partial answer
 * ("timed out after S s on <chain>; kept the partial answer") or with none ("timed out after S s on <chain> and
 * returned nothing"; a core before that wording said "failed on <chain>: timed out after S s"). The core words these
 * in src/value/valuation.ts.
 */
const ranWithGaps = (w: unknown, id: string, chain: string) =>
  typeof w === 'string' && w.startsWith(`Valuation adapter ${id} `) && /did not get to|timed out/.test(w) && w.includes(` on ${chain}`);

/**
 * The adapters a valuation says cannot run on its chain at all, as configured: the core's ChainValuation.unavailable
 * (`structured`, when the core gives it), or its warnings "Valuation adapter <id> cannot run on <chain>: ..." (the
 * adapter threw an error with `unavailable: true`: holdings on a chain no Blockscout route reaches). Such an adapter
 * answers nobody there at any block, and treating it as a gap would leave every value on that chain unstored for good,
 * so it is left out of the checks below (the value is then what the other sources give, as before these checks).
 *
 * Every other adapter that did not answer is held to answering, whatever the reason: one that failed this time
 * ("Valuation adapter <id> failed on <chain>: ...": an HTTP 5xx, the network, a rate limit, used-up credits, the
 * background budget, a refused key) or ran out of time ("timed out after S s ..."; an older core's "failed on <chain>:
 * timed out after S s") leaves the values it did not reach incomplete: not stored, never flagged, valued again next
 * time. (A core older than the `unavailable` marker worded every failure "failed on": its by-design ones are then taken
 * as failures of the call, which only leaves those values unstored, never flags them.)
 */
export function unavailableAdapters(warnings: readonly unknown[], adapters: Pick<ValuationAdapter, 'id'>[] = valuationAdapters(), structured?: unknown): Set<string> {
  const named = structured instanceof Map ? new Set([...structured.keys()].map(String)) : new Set<string>();
  return new Set(
    adapters
      .filter((a) => named.has(a.id) || warnings.some((w) => typeof w === 'string' && w.startsWith(`Valuation adapter ${a.id} cannot run on `)))
      .map((a) => a.id),
  );
}

/**
 * The addresses some registered valuation adapter has no stored answer for at `block`: it skipped them (a bounded
 * adapter's budget ran out: the core's skip()), timed out before reaching them, or failed this time. The core stores
 * every answer an adapter gives, "holds nothing" included, so a missing one means the value there is only part of the
 * address's value (the core's plus the adapters that did answer). Pass the adapters to check (an adapter that cannot
 * run on that chain at all is left out by the caller: unavailableAdapters). Reads only.
 */
export function missingAnswers(chainId: number, addresses: string[], block: number, adapters: Pick<ValuationAdapter, 'id'>[] = valuationAdapters()): Set<string> {
  const out = new Set<string>();
  const list = [...new Set(addresses.map((a) => a.toLowerCase()))];
  for (const a of adapters) {
    const have = storedAnswers(chainId, list, block, a.id);
    for (const x of list) if (!have.has(x)) out.add(x);
  }
  return out;
}

/**
 * The rows of a committed list whose committed value lacked some valuation adapter's answer at the list's block, so
 * the committed figure is only part of their value (a gauge holding only LP tokens committed at $0 because the bounded
 * holdings adapter did not get to it). A row lacked an adapter's answer when there is none at that block, or the one
 * there was computed after the list was generated (a later query at the same block filled it in). An adapter is held to
 * this only when the list shows it ran on that chain then: it had answered some of the list's rows by then, or a list
 * warning says it left addresses out there (skipped them, or timed out). An adapter registered since, whose cached
 * answers were cleared since, or that answered none of them (it could not run there: see unavailableAdapters) is left
 * out. Used for lists from before the core listed its incomplete rows (QueryResult.unsettled). Reads only.
 */
export function incompleteAtCommit(
  chainId: number,
  block: number,
  addresses: string[],
  generatedAt: number,
  warnings: readonly string[],
  adapters: Pick<ValuationAdapter, 'id'>[] = valuationAdapters(),
): Set<string> {
  const out = new Set<string>();
  const list = [...new Set(addresses.map((a) => a.toLowerCase()))];
  const chain = chainName(chainId);
  for (const a of adapters) {
    const answered = storedAnswers(chainId, list, block, a.id, generatedAt);
    const ran = answered.size > 0 || warnings.some((w) => ranWithGaps(w, a.id, chain));
    if (!ran) continue;
    for (const x of list) if (!answered.has(x)) out.add(x);
  }
  return out;
}

/**
 * The rows of a committed list that have no core valuation stored at the list's block from before the list was
 * generated. The core caches its own valuation of an address only when every read behind it was answered (and its
 * own-supply price known), so in a list that says it was not settled such a row's committed value may lack balances
 * or supply the RPC did not answer: for lists from before the core marked those rows (results[i].valueIncomplete).
 * Any value rules count (a row cached under rules since bumped was complete then). Reads only.
 */
export function uncachedAtCommit(chainId: number, block: number, addresses: string[], generatedAt: number): Set<string> {
  const list = [...new Set(addresses.map((a) => a.toLowerCase()))];
  const have = new Set<string>();
  for (let i = 0; i < list.length; i += 400) {
    const part = list.slice(i, i + 400);
    for (const r of stmt(`SELECT address FROM valuations WHERE chain_id = ? AND block = ? AND computed_at <= ? AND address IN (${part.map(() => '?').join(',')})`).all(
      chainId,
      block,
      generatedAt + 5,
      ...part,
    ) as { address: string }[])
      have.add(r.address);
  }
  return new Set(list.filter((a) => !have.has(a)));
}

/**
 * The value at risk of one address from the newest current stored valuation whose block time is within `maxAgeSec`
 * (see storedValueAt: a row of older value rules, or computed without a price source registered now, is passed over,
 * as a query would value it again), or null when the index has no recent current value. Reads only.
 */
export function recentValuation(
  chainId: number,
  address: string,
  maxAgeSec = RECENT_SEC,
  at = now(),
  adapters?: Pick<ValuationAdapter, 'id'>[],
): { usd: number; block: number } | null {
  const a = address.toLowerCase();
  const rows = stmt('SELECT block FROM valuations WHERE chain_id = ? AND address = ? AND block_ts >= ? ORDER BY block DESC LIMIT 50').all(chainId, a, at - maxAgeSec) as { block: number }[];
  for (const { block } of rows) {
    const usd = storedValueAt(chainId, a, block, adapters);
    if (usd !== null) return { usd, block };
  }
  return null;
}
