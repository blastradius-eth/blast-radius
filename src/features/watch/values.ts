/**
 * How complete a watch run's values are, row by row and part by part; the valuation setup a baseline is measured
 * under; and which block each chain of a run is valued at.
 *
 * A row's value at risk is made of PARTS: the core's own valuation (balances of the native coin and the major tokens,
 * and own supply × price) and one part per registered valuation adapter. A part "answered" for a row when it is
 * complete at the run's block: the core's valuation had every read answered and a price for the own supply (when it
 * has one), an adapter did not skip the address, time out or fail on it. The value is complete when every part
 * answered. An incomplete value can only be too low; the diff (logic.ts diffRuns) compares values part by part, so a
 * drop is certain when the new value has every part the reference had (and the core), whatever else is missing.
 *
 * Where the answer comes from, best first:
 *  1. result.settled === true: every value of the run is complete (core QueryResult.settled);
 *  2. the core's marks: results[i].valueIncomplete on each row whose own valuation is incomplete (a read got no
 *     answer, a price or a cap was unknown) and result.unsettled, the rows whose value is incomplete (present on every
 *     result of this core). A row's core part answered unless the row is marked (tokenSelf: false queries included),
 *     and a row the list does not name is complete, every part. A listed row's adapter parts are read from what the
 *     core stored for the run's block (an adapter's answer is stored only for addresses it did not skip or miss: a
 *     `valuation_extras` row there); a listed row whose parts were all stored meanwhile has unknown parts;
 *  3. without the marks (a result of an older core), what the core stored for the run's block: a core valuation is
 *     cached only when it is complete, and an adapter's answer only for addresses it did not skip or miss. So a row's
 *     core part answered when its current `valuations` row at that block exists, and an adapter's part when it has a
 *     `valuation_extras` row there. A query that does not value own supply (tokenSelf: false) caches no core
 *     valuation to tell by, so its core part never counts as answered then (an unanswered balance read must never
 *     pass for a measured $0).
 * A query valuing the same addresses at the same block meanwhile could fill a part this run missed: rare (a run takes
 * its own extra passes at the same block first, run.ts), and it can only make a drop look certain one run early.
 */
import { VALUE_RULES, blockTimestamp, isCurrentValuation } from '../../value/valuation.ts';
import { errText, redact } from '../../config.ts';
import { priceSources, valuationAdapters, type QueryResult } from '../../core/registry.ts';
import { now, stmt } from '../../db/db.ts';
import { rpc } from '../../sources/rpc.ts';
import { PARTS_UNKNOWN, rowKey } from './logic.ts';

export type Settledness = {
  /** The parts of a value, bit by bit (valuationParts()). */
  parts: string[];
  /** The mask of a complete value (every part). */
  full: number;
  /** Which parts answered for a row: a mask over `parts`, or PARTS_UNKNOWN. */
  mask: (chainId: number, address: string) => number;
  /** Whether the row's value is complete. */
  settled: (chainId: number, address: string) => boolean;
  /** How many rows of the result are not. */
  unsettled: number;
  /** Where the answer came from (see the module comment). */
  via: 'complete' | 'core' | 'stored';
};

/** At most this many parts get a bit of their own; beyond it the adapters share one ('*': all of them answered). */
const MAX_PARTS = 31;

const adapterIds = (): string[] => [...new Set(valuationAdapters().map((a) => a.id))].sort();

/**
 * The parts of a value at risk as baseline masks index them: 'core' (bit 0), then every registered valuation adapter
 * by id, sorted (the same adapters always give the same bits). With 31 adapters or more they share one part, '*'.
 */
export function valuationParts(): string[] {
  const ids = adapterIds();
  return ids.length < MAX_PARTS ? ['core', ...ids] : ['core', '*'];
}

/**
 * The valuation setup values are measured under: the core's value rules, the registered valuation adapters and the
 * registered price sources (each sorted). Values measured under two setups are not comparable: a run whose setup
 * differs from its baseline's takes every reference again, quietly (a feature that did not load, BLAST_FEATURES
 * differing between the server and a cron, a core upgrade that bumped VALUE_RULES).
 */
export function valuationSignature(): string {
  const adapters = [...new Set(valuationAdapters().map((a) => a.id))].sort();
  const sources = [...new Set(priceSources().map((s) => s.id))].sort();
  return `rules=${VALUE_RULES};adapters=${adapters.join(',')};prices=${sources.join(',')}`;
}

/** A signature's pieces (see valuationSignature); null for anything else. */
function readSignature(sig: string | null): { rules: string; adapters: string[]; prices: string[] } | null {
  const m = typeof sig === 'string' ? sig.match(/^rules=([^;]*);adapters=([^;]*);prices=([^;]*)$/) : null;
  if (!m) return null;
  const list = (s: string) => s.split(',').filter(Boolean);
  return { rules: m[1], adapters: list(m[2]), prices: list(m[3]) };
}

/** What changed between two valuation setups, in words ("value rules 2 → 3; adapters added: holdings"). */
export function describeSetupChange(before: string | null, after: string): string {
  const a = readSignature(before);
  const b = readSignature(after);
  if (!a || !b) return 'the baseline was measured before the valuation setup was recorded';
  const out: string[] = [];
  if (a.rules !== b.rules) out.push(`value rules ${a.rules || '?'} → ${b.rules || '?'}`);
  const diff = (what: string, x: string[], y: string[]) => {
    const added = y.filter((i) => !x.includes(i));
    const removed = x.filter((i) => !y.includes(i));
    if (added.length) out.push(`${what} added: ${added.join(', ')}`);
    if (removed.length) out.push(`${what} removed: ${removed.join(', ')}`);
  };
  diff('valuation adapters', a.adapters, b.adapters);
  diff('price sources', a.prices, b.prices);
  return (out.join('; ') || 'the valuation setup changed').slice(0, 500);
}

const PART = 400;
const chunks = <T>(xs: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += PART) out.push(xs.slice(i, i + PART));
  return out;
};

/** Which parts answered for each row of a run (see the module comment). */
export function settledness(result: QueryResult): Settledness {
  const parts = valuationParts();
  const full = 2 ** parts.length - 1;
  const r = result as QueryResult & { settled?: unknown; unsettled?: unknown };
  const all = (via: Settledness['via']): Settledness => ({ parts, full, mask: () => full, settled: () => true, unsettled: 0, via });
  if (r.settled === true || result.query.value === false || !result.results.length) return all('complete');

  // From what the core stored at each chain's block (or marked on the rows).
  const ids = adapterIds();
  const folded = ids.length >= MAX_PARTS;
  const ownSupply = result.query.tokenSelf !== false;
  // A core that marks its own gaps (results[i].valueIncomplete, only on incomplete rows) also lists the unsettled rows
  // (QueryResult.unsettled, always present on its results): then an unmarked row's core part is complete.
  const coreMarks = (!!r.unsettled && typeof r.unsettled === 'object' && !Array.isArray(r.unsettled)) || result.results.some((row) => 'valueIncomplete' in row);
  const coreGap = new Set<string>();
  if (coreMarks) for (const row of result.results) if ((row as { valueIncomplete?: unknown }).valueIncomplete) coreGap.add(rowKey(row.chainId, row.address));
  const masks = new Map<string, number>();
  const byChain = new Map<number, string[]>();
  for (const row of result.results) {
    const list = byChain.get(row.chainId) ?? [];
    list.push(row.address.toLowerCase());
    byChain.set(row.chainId, list);
  }
  for (const [chainId, addresses] of byChain) {
    const block = result.blocks[String(chainId)];
    if (typeof block !== 'number') {
      for (const a of addresses) masks.set(rowKey(chainId, a), full); // nothing valued on this chain: nothing incomplete
      continue;
    }
    const core = new Set<string>();
    const answered = new Map<string, Set<string>>();
    for (const part of chunks(addresses)) {
      const marks = part.map(() => '?').join(',');
      if (ownSupply && !coreMarks)
        for (const v of stmt(`SELECT address, rules, price_sources FROM valuations WHERE chain_id = ? AND block = ? AND address IN (${marks})`).all(chainId, block, ...part) as {
          address: string;
          rules: number | null;
          price_sources: string | null;
        }[])
          if (isCurrentValuation(v)) core.add(v.address);
      if (ids.length)
        for (const x of stmt(
          `SELECT address, adapter FROM valuation_extras WHERE chain_id = ? AND block = ? AND adapter IN (${ids.map(() => '?').join(',')}) AND address IN (${marks})`,
        ).all(chainId, block, ...ids, ...part) as { address: string; adapter: string }[]) {
          const s = answered.get(x.address) ?? new Set<string>();
          s.add(x.adapter);
          answered.set(x.address, s);
        }
    }
    for (const a of addresses) {
      let m = (coreMarks ? !coreGap.has(rowKey(chainId, a)) : ownSupply && core.has(a)) ? 1 : 0;
      const got = answered.get(a);
      if (folded) {
        if (ids.every((id) => got?.has(id))) m |= 2;
      } else ids.forEach((id, i) => (got?.has(id) ? (m |= 1 << (i + 1)) : 0));
      masks.set(rowKey(chainId, a), m);
    }
  }

  // The core's own list of incomplete rows, when it gives one: the rows it does not list are complete.
  const listed = r.unsettled;
  let via: Settledness['via'] = 'stored';
  if (listed && typeof listed === 'object' && !Array.isArray(listed)) {
    via = 'core';
    const named = new Set<string>();
    for (const [c, list] of Object.entries(listed as Record<string, unknown>))
      if (Array.isArray(list)) for (const a of list) if (typeof a === 'string') named.add(rowKey(Number(c), a));
    for (const [k, m] of masks) masks.set(k, !named.has(k) ? full : m === full ? PARTS_UNKNOWN : m);
  }
  let unsettled = 0;
  for (const m of masks.values()) if (m !== full) unsettled++;
  const mask = (c: number, a: string) => masks.get(rowKey(c, a)) ?? PARTS_UNKNOWN;
  return { parts, full, mask, settled: (c, a) => mask(c, a) === full, unsettled, via };
}

/** The blocks a run's chains were valued at (chains valued at no block left out): what its extra passes pin to. */
export function valuedBlocks(blocks: Record<string, number | null>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [c, b] of Object.entries(blocks)) if (typeof b === 'number' && Number.isSafeInteger(b) && b > 0) out[c] = b;
  return out;
}

/** When a block was mined: from the stored valuations at it, else the core's block-time cache (or RPC), else null. */
async function blockTime(chainId: number, block: number): Promise<number | null> {
  const row = stmt('SELECT MAX(block_ts) t FROM valuations WHERE chain_id = ? AND block = ?').get(chainId, block) as { t: number | null } | undefined;
  if (typeof row?.t === 'number' && row.t > 0) return row.t;
  try {
    return await blockTimestamp(chainId, block);
  } catch {
    return null;
  }
}

/**
 * The blocks a run pins its chains to. At 'latest' the core reuses cached values up to 6 hours old, so a watch that
 * runs every hour would compare the same stale values for hours and miss a drain in between. For each chain whose
 * previous run's block is older than the watch interval (or of unknown age), the run is pinned to the chain's head
 * (minus 2 blocks, as the core takes for 'latest'), so it values the list fresh; the other chains stay at 'latest',
 * which reuses the previous run's values (a manual run soon after a scheduled one costs nothing). With `fresh` (the
 * previous run held a drop, which needs an observation at a new block) every chain is pinned to its head. A first run
 * (no previous block) stays at 'latest'. A chain whose head cannot be read stays at 'latest' (noted in the log, and
 * listed in `opts.unreadable` with the reason, so the run records that its values there may be hours old).
 */
export async function pinnedBlocks(
  chains: number[],
  prevBlocks: Record<string, number | null>,
  intervalSec: number,
  log: (m: string) => void = () => {},
  opts: { fresh?: boolean; unreadable?: { chainId: number; reason: string }[] } = {},
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const t = now();
  for (const chainId of chains) {
    const prev = prevBlocks[String(chainId)];
    if (typeof prev !== 'number' || !Number.isSafeInteger(prev)) continue;
    if (!opts.fresh) {
      const ts = await blockTime(chainId, prev);
      if (ts !== null && t - ts < intervalSec) continue;
    }
    try {
      const head = await rpc(chainId).blockNumber();
      if (Number.isSafeInteger(head) && head - 2 > prev) out[String(chainId)] = head - 2;
    } catch (e) {
      const reason = redact(errText(e)).slice(0, 200);
      log(`chain ${chainId}: could not read the head block (${reason}); valued at latest`);
      opts.unreadable?.push({ chainId, reason });
    }
  }
  return out;
}
