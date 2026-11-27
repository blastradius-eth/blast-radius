/**
 * Compare two stored runs (commitments): what was added, removed, or changed in value or rank between them, keyed by
 * (chain, address). Works across commitment versions: v1 rows have no chainId and are Ethereum.
 *
 * Rows are only as complete as the stored lists: a list cut at its row limit drops its lowest-value deployments, so a
 * row can show as "removed" because it fell below the cut. Each side's `truncated` flag says when that can happen.
 * Values are only comparable when both runs were valued under the same rule: the notes say when they were not.
 *
 * Values are also only as complete as each run's valuation: a bounded valuation adapter (the valuation feature's
 * holdings lookups) looks at the most valuable addresses first and leaves the rest for a later run, and a run says so
 * (QueryResult.settled false, an adapter's warning, rows marked extras.valuation.incomplete). Two runs at the same
 * block see the same chain, so when one of them was not fully valued, the rows the other valued more are not "changed"
 * or "new": they are listed apart (valuedOnlyInA / valuedOnlyInB) and the notes say why.
 */
import { httpError } from '../../core/registry.ts';
import { getChain } from '../../chains.ts';
import { canonicalJson, csvCell as coreCsvCell } from '../../query/engine.ts';
import { searchIdentity } from './query.ts';
import { COMMITMENT_ID, getRun, readStored, type RunMeta } from './store.ts';

export type CRow = {
  chainId: number;
  address: string;
  rank: number;
  name: string | null;
  usd: number;
  match: string | null;
  role: string | null;
  verified: boolean | null;
  /** What the contract holds and what it issues (token supply x price), when the stored row has them. */
  held: number | null;
  issued: number | null;
  /** The run marked this row as not fully valued (extras.valuation.incomplete: an adapter did not look at it; or the core's valueIncomplete). */
  unvalued: boolean;
};

/** How completely one run was valued, from its stored result. */
export type ValueCoverage = {
  /** QueryResult.settled as stored: false when some values were left out; null when the run does not say (older runs). */
  settled: boolean | null;
  /** The run's warnings that say values were left out (adapters that skipped, timed out or failed; own-supply prices). */
  notes: string[];
  /** Rows the run marked as not fully valued. */
  marked: number;
  /**
   * Present when the run names any: per chain id, the valuation adapters that cannot run on that chain at all, as
   * configured (QueryResult.unavailable: holdings with no Blockscout route there), with why. Every run that shares one
   * lacks the same part, so it is no gap between them: it counts only against a run that valued that chain without it
   * (diffRuns), and a result that is not settled for that reason alone is otherwise complete.
   */
  unavailable?: Record<string, Record<string, string>>;
  /** Some values of this run are missing (any of the above; in a diff, an adapter that could not run counts only as said there). */
  incomplete: boolean;
};
export type Side = { rank: number; usd: number; match: string | null };
export type DiffRow = { chainId: number; address: string; name: string | null; a: Side | null; b: Side | null; deltaUsd: number; deltaPct: number | null; deltaRank: number | null };

export type CompareOptions = {
  /** A common row counts as changed when its value moved by at least this many dollars ... */
  minUsd?: number;
  /** ... and by at least this percentage of the larger of its two values. */
  minPct?: number;
  /** A rank move of at least this many places also counts as changed (0: rank moves alone never do). */
  minRank?: number;
  /** "Drained": common rows worth at least this much in A that lost at least `drainPct`% of it by B. */
  drainMinUsd?: number;
  drainPct?: number;
  /** At most this many rows per list in the answer (the counts and totals always cover every row). */
  limit?: number;
};

export const COMPARE_DEFAULTS = { minUsd: 1000, minPct: 10, minRank: 0, drainMinUsd: 1000, drainPct: 90, limit: 500 } as const;

/** The lists of a diff, in the order the web page and the CSV show them. */
export const DIFF_LISTS = ['drained', 'added', 'removed', 'changed', 'valuedOnlyInB', 'valuedOnlyInA'] as const;
export type DiffList = (typeof DIFF_LISTS)[number];
export const COMPARE_MAX_LIMIT = 5000;

export type CompareResult = {
  a: RunMeta & { truncated: boolean };
  b: RunMeta & { truncated: boolean };
  thresholds: Required<CompareOptions>;
  /**
   * drainEligible: rows in both lists worth at least drainMinUsd in A (the ones that could count as drained).
   * valuedOnlyInB / valuedOnlyInA: rows whose difference comes from one run not valuing them (fully), at the same
   * block; they are not counted as added, removed, changed or drained.
   */
  counts: {
    a: number;
    b: number;
    added: number;
    removed: number;
    changed: number;
    unchanged: number;
    common: number;
    drained: number;
    drainEligible: number;
    valuedOnlyInA: number;
    valuedOnlyInB: number;
  };
  totals: {
    /** Sum of the rows in each stored list. */
    aUsd: number;
    bUsd: number;
    deltaUsd: number;
    addedUsd: number;
    removedUsd: number;
    /** Value change of rows in both lists, split into what was lost and what was gained. */
    commonLostUsd: number;
    commonGainedUsd: number;
    drainedUsd: number;
    /** Value one run counted and the other, valued at the same block, did not: (B - A) of valuedOnlyInB, (A - B) of valuedOnlyInA. */
    valuedOnlyInBUsd: number;
    valuedOnlyInAUsd: number;
    /** Each run's own total (every deployment it matched, before its row limit). */
    aRunUsd: number;
    bRunUsd: number;
  };
  /** How completely each run was valued. */
  coverage: { a: ValueCoverage; b: ValueCoverage };
  added: DiffRow[];
  removed: DiffRow[];
  changed: DiffRow[];
  drained: DiffRow[];
  /** Rows B valued and A did not (fully), at the same block: their difference is valuation coverage, not the chain. */
  valuedOnlyInB: DiffRow[];
  /** Rows A valued and B did not (fully), at the same block. */
  valuedOnlyInA: DiffRow[];
  /** true when a list above was cut at `limit`. */
  more: Record<DiffList, boolean>;
  notes: string[];
};

/** Parsed row lists of recent commitments, with their valuation coverage (they never change, so a small LRU is safe). */
const cache = new Map<string, { rows: CRow[]; coverage: ValueCoverage }>();
const CACHE_MAX = 8;

/**
 * The core's warnings that say a run left values out (src/value/valuation.ts): an adapter that did not get to every
 * address, timed out or failed this time, adapters skipped for a chain, own-supply value without a price this time,
 * balance or supply reads the RPC did not answer. Not "Valuation adapter <id> cannot run on <chain>": an adapter that
 * cannot run there at all leaves the same gap in every run, and is judged against the other run (QueryResult.unavailable).
 */
const VALUATION_GAP = /^(?:Valuation adapter \S+ (?:did not get to|timed out|failed)|Valuation adapters skipped|Own-supply value left out|Balance or supply reads got no answer)/;

/** QueryResult.unavailable as stored (chain id -> adapter id -> why), checked; {} for older runs. */
function unavailableOf(v: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [chain, ids] of Object.entries(v as Record<string, unknown>)) {
    if (!/^\d{1,10}$/.test(chain) || !ids || typeof ids !== 'object' || Array.isArray(ids)) continue;
    const m: Record<string, string> = {};
    for (const [id, why] of Object.entries(ids as Record<string, unknown>)) if (typeof why === 'string') m[id.slice(0, 100)] = why.slice(0, 300);
    if (Object.keys(m).length) out[chain] = m;
  }
  return out;
}

/** A row the valuation feature marked as not fully valued: extras.valuation.incomplete (adapter ids, or true). */
function markedUnvalued(extras: unknown): boolean {
  const v = extras && typeof extras === 'object' ? (extras as Record<string, unknown>).valuation : null;
  const inc = v && typeof v === 'object' ? (v as Record<string, unknown>).incomplete : undefined;
  return inc === true || (Array.isArray(inc) && inc.length > 0);
}

/** How completely a stored result was valued (see ValueCoverage). */
export function valueCoverage(result: Record<string, unknown> | undefined, rows: readonly CRow[]): ValueCoverage {
  const settled = typeof result?.settled === 'boolean' ? result.settled : null;
  const notes = (Array.isArray(result?.warnings) ? (result.warnings as unknown[]) : []).filter((w): w is string => typeof w === 'string' && VALUATION_GAP.test(w)).map((w) => w.slice(0, 300));
  const marked = rows.filter((r) => r.unvalued).length;
  const unavailable = unavailableOf(result?.unavailable);
  const named = Object.keys(unavailable).length > 0;
  // Every other gap leaves a warning that says so (notes) or marks its rows: a result that is not settled with neither,
  // and names adapters that cannot run on a chain at all, is not settled for that reason alone.
  const unexplained = settled === false && !(named && !notes.length && !marked);
  return { settled, notes, marked, ...(named ? { unavailable } : {}), incomplete: unexplained || notes.length > 0 || marked > 0 };
}

/**
 * The adapters `c` says cannot run on a chain at all that the other run (`other`, which valued that chain at
 * `otherBlocks`) does not say so about, per chain id: a part the other run could value there and this one could not.
 * One both runs name is the same gap on both sides, so it is no difference between them.
 */
function unsharedUnavailable(c: ValueCoverage, other: ValueCoverage, otherBlocks: Record<string, unknown> | undefined): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const [chain, ids] of Object.entries(c.unavailable ?? {})) {
    if (typeof otherBlocks?.[chain] !== 'number') continue; // the other run did not value that chain: nothing to compare there
    const theirs = other.unavailable?.[chain] ?? {};
    const own = Object.keys(ids).filter((id) => !Object.prototype.hasOwnProperty.call(theirs, id));
    if (own.length) out.set(Number(chain), own);
  }
  return out;
}

const chainNameOf = (id: number) => {
  try {
    return getChain(id).name;
  } catch {
    return `chain ${id}`;
  }
};

const toNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const numOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * How a stored list turned held and issued value into a row's value at risk: 'sum' (held + issued, what the core did
 * before its integration pass) or 'max' (the larger of the two, the core's rule since: a wrapper or an LP token holds
 * what backs its supply, so adding them counted it twice). null when no row tells them apart (nothing both holds and
 * issues value). Two runs valued under different rules disagree on every such row with nothing changed on chain.
 */
export type ValueRule = 'sum' | 'max' | null;
export function valueRule(rows: readonly CRow[]): ValueRule {
  for (const r of rows) {
    if (r.held === null || r.issued === null || r.held < 1 || r.issued < 1) continue;
    const sum = r.held + r.issued;
    const max = Math.max(r.held, r.issued);
    const near = (x: number) => Math.abs(r.usd - x) <= Math.max(0.01, x * 1e-9);
    if (near(sum) && !near(max)) return 'sum';
    if (near(max) && !near(sum)) return 'max';
  }
  return null;
}

export function loadRows(id: string): CRow[] {
  return loadRun(id).rows;
}

/** A stored run's rows and valuation coverage (parsed once, then served from the LRU). */
export function loadRun(id: string): { rows: CRow[]; coverage: ValueCoverage } {
  const hit = cache.get(id);
  if (hit) {
    cache.delete(id);
    cache.set(id, hit);
    return hit;
  }
  let stored: ReturnType<typeof readStored>;
  try {
    stored = readStored(id);
  } catch {
    throw httpError(500, `Stored run ${id} is not readable`);
  }
  if (!stored) throw httpError(404, `No stored run ${id}`);
  const list: unknown[] = Array.isArray(stored.result?.results) ? (stored.result.results as unknown[]) : [];
  const rows: CRow[] = [];
  for (const [i, r] of list.entries()) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    if (typeof x.address !== 'string') continue;
    rows.push({
      chainId: typeof x.chainId === 'number' ? x.chainId : 1,
      address: x.address.toLowerCase(),
      rank: typeof x.rank === 'number' ? x.rank : i + 1,
      name: typeof x.name === 'string' ? x.name : null,
      usd: toNum(x.totalUsd),
      match: typeof x.match === 'string' ? x.match : null,
      role: typeof x.role === 'string' ? x.role : null,
      verified: typeof x.verified === 'boolean' ? x.verified : null,
      held: numOrNull(x.heldUsd),
      issued: numOrNull(x.tokenUsd),
      // Marked by the valuation feature (an adapter did not look), or by the core (a read, price or cap it could not get).
      unvalued: markedUnvalued(x.extras) || !!x.valueIncomplete,
    });
  }
  const entry = { rows, coverage: valueCoverage(stored.result, rows) };
  cache.set(id, entry);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return entry;
}

function opt(v: unknown, def: number, { min = 0, max = Number.MAX_SAFE_INTEGER, int = false, name = 'value' } = {}): number {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) throw httpError(400, `${name} must be ${int ? 'a whole number' : 'a number'} from ${min} to ${max}`);
  return n;
}

export function compareOptions(o: Record<string, unknown>): Required<CompareOptions> {
  return {
    minUsd: opt(o.minUsd, COMPARE_DEFAULTS.minUsd, { name: 'minUsd', max: 1e15 }),
    minPct: opt(o.minPct, COMPARE_DEFAULTS.minPct, { name: 'minPct', max: 100 }),
    minRank: opt(o.minRank, COMPARE_DEFAULTS.minRank, { name: 'minRank', max: 100_000, int: true }),
    drainMinUsd: opt(o.drainMinUsd, COMPARE_DEFAULTS.drainMinUsd, { name: 'drainMinUsd', max: 1e15 }),
    drainPct: opt(o.drainPct, COMPARE_DEFAULTS.drainPct, { name: 'drainPct', min: 1, max: 100 }),
    limit: opt(o.limit, COMPARE_DEFAULTS.limit, { name: 'limit', min: 1, max: COMPARE_MAX_LIMIT, int: true }),
  };
}

const key = (r: { chainId: number; address: string }) => `${r.chainId}:${r.address}`;
const side = (r: CRow): Side => ({ rank: r.rank, usd: r.usd, match: r.match });

/** What differs between the searches behind two runs, in one sentence for the reader of a diff. */
export function searchDifference(qa: unknown, qb: unknown): string {
  const a = searchIdentity(qa);
  const b = searchIdentity(qb);
  const same = (k: string) => canonicalJson(a[k]) === canonicalJson(b[k]);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !same(k));
  const where = keys.filter((k) => k === 'chains' || k === 'blocks');
  if (keys.length === where.length) {
    if (!where.includes('chains'))
      return 'Both runs are the same search valued at different blocks: value changes mix real movements (drains, withdrawals, patches) with price moves.';
    return `Both runs have the same signature, searched on different chains${where.includes('blocks') ? ' and valued at different blocks' : ''}: rows on chains only one side searched show up as added or removed.`;
  }
  return `The two runs are different searches (${keys
    .slice(0, 4)
    .map((k) => k.replace(/^x:/, ''))
    .join(', ')} differ), so some differences come from the query itself.`;
}

/** The whole diff, with every row of every list (the JSON answer cuts the lists at `limit`; the CSV writes them all). */
export type FullDiff = Omit<CompareResult, 'more'>;

/** Both runs valued this chain at the same known block: they saw the same chain state there. */
export const sameBlockOn = (a: Pick<RunMeta, 'blocks'>, b: Pick<RunMeta, 'blocks'>, chainId: number): boolean => {
  const x = a.blocks?.[String(chainId)];
  return typeof x === 'number' && x === b.blocks?.[String(chainId)];
};

const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

/**
 * "A was not fully valued: <the first warning>" (and how many more said so); `own`: the adapters that could not run on
 * a chain at all in this run while they did in the other (unsharedUnavailable), with the first one's reason.
 */
function coverageNote(side: 'A' | 'B', c: ValueCoverage, own: Map<number, string[]> = new Map()): string {
  const parts: string[] = [];
  if (c.notes.length) parts.push(`${c.notes[0]}${c.notes.length > 1 ? ` (and ${c.notes.length - 1} more such ${c.notes.length === 2 ? 'warning' : 'warnings'})` : ''}`);
  else if (c.settled === false && !(c.unavailable && !c.marked))
    parts.push('its result says some values were left out (an adapter skipped addresses, timed out or failed, or a price source did not answer).');
  if (own.size) {
    const [chain, ids] = [...own][0];
    const why = c.unavailable?.[String(chain)]?.[ids[0]];
    const list = [...own].map(([ch, xs]) => `${xs.join(', ')} on ${chainNameOf(ch)}`).join('; ');
    parts.push(`Valuation adapters that could not run at all there, as configured then, but did in the other run: ${list}${why ? ` (${why.slice(0, 200)})` : ''}.`);
  }
  if (c.marked) parts.push(`It marks ${c.marked} ${c.marked === 1 ? 'row' : 'rows'} as not fully valued.`);
  return `${side} was not fully valued: ${parts.join(' ')}`;
}

/** The diff of run `a` (before) and run `b` (after), every row. */
export function diffRuns(aId: string, bId: string, th: Required<CompareOptions>): FullDiff {
  for (const [k, v] of [
    ['a', aId],
    ['b', bId],
  ] as const)
    if (!COMMITMENT_ID.test(v)) throw httpError(400, `${k} must be a 16-character commitment id`);
  const ma = getRun(aId);
  if (!ma) throw httpError(404, `No stored run ${aId}`);
  const mb = getRun(bId);
  if (!mb) throw httpError(404, `No stored run ${bId}`);
  const { rows: ra, coverage: baseA } = loadRun(aId);
  const { rows: rb, coverage: baseB } = loadRun(bId);
  const ia = new Map(ra.map((r) => [key(r), r]));
  const ib = new Map(rb.map((r) => [key(r), r]));
  const truncA = ma.counts.returned < ma.counts.deployments;
  const truncB = mb.counts.returned < mb.counts.deployments;

  /*
   * Valuation coverage. On a chain both runs valued at the same block nothing changed on chain between them, so when
   * one run left values out, a row the other valued higher (past the change thresholds) is a coverage difference, not
   * a change: it goes to valuedOnlyInB / valuedOnlyInA. A run that marks its rows (extras.valuation.incomplete) says
   * exactly which; an older run only says that it left some out, so then the direction of the move decides. A row only
   * one list holds is a coverage difference too when the other list was cut at its row limit and matched as many
   * deployments: the row was below that list's cut because it was not valued there.
   * An adapter that cannot run on a chain at all, as configured (QueryResult.unavailable), leaves the same gap in both
   * runs when both name it: then it is no gap between them. Named by one run only, on a chain the other valued, it is
   * one for every row of that run on that chain (the other run valued what this one could not).
   */
  const ownA = unsharedUnavailable(baseA, baseB, mb.blocks);
  const ownB = unsharedUnavailable(baseB, baseA, ma.blocks);
  const covA: ValueCoverage = ownA.size ? { ...baseA, incomplete: true } : baseA;
  const covB: ValueCoverage = ownB.size ? { ...baseB, incomplete: true } : baseB;
  // Rows the run marks, and rows on a chain where only it lacked an adapter, when that is all its gaps say; else every row.
  const gapOf = (c: ValueCoverage, base: ValueCoverage, own: Map<number, string[]>) => (r: CRow | undefined) =>
    c.incomplete && (base.marked || !base.incomplete ? !!r && (r.unvalued || own.has(r.chainId)) : true);
  const gapA = gapOf(covA, baseA, ownA);
  const gapB = gapOf(covB, baseB, ownB);
  const sameSet = ma.counts.deployments === mb.counts.deployments;
  const sameBlock = (chainId: number) => sameBlockOn(ma, mb, chainId);

  const added: DiffRow[] = [];
  const removed: DiffRow[] = [];
  const changed: DiffRow[] = [];
  const drained: DiffRow[] = [];
  const valuedOnlyInB: DiffRow[] = [];
  const valuedOnlyInA: DiffRow[] = [];
  let unchanged = 0;
  let commonLost = 0;
  let commonGained = 0;
  let drainedUsd = 0;
  let drainEligible = 0;
  let onlyBUsd = 0;
  let onlyAUsd = 0;
  for (const x of rb) {
    if (ia.has(key(x))) continue;
    const row: DiffRow = { chainId: x.chainId, address: x.address, name: x.name, a: null, b: side(x), deltaUsd: x.usd, deltaPct: null, deltaRank: null };
    if (truncA && sameSet && sameBlock(x.chainId) && covA.incomplete && !(covB.marked && x.unvalued)) {
      valuedOnlyInB.push(row);
      onlyBUsd += x.usd;
    } else added.push(row);
  }
  for (const x of ra) {
    const y = ib.get(key(x));
    if (!y) {
      const row: DiffRow = { chainId: x.chainId, address: x.address, name: x.name, a: side(x), b: null, deltaUsd: -x.usd, deltaPct: null, deltaRank: null };
      if (truncB && sameSet && sameBlock(x.chainId) && covB.incomplete && !(covA.marked && x.unvalued)) {
        valuedOnlyInA.push(row);
        onlyAUsd += x.usd;
      } else removed.push(row);
      continue;
    }
    const d = y.usd - x.usd;
    const big = Math.max(Math.abs(x.usd), Math.abs(y.usd));
    const pct = x.usd > 0 ? (100 * d) / x.usd : y.usd > 0 ? null : 0;
    const row: DiffRow = { chainId: x.chainId, address: x.address, name: y.name ?? x.name, a: side(x), b: side(y), deltaUsd: d, deltaPct: pct, deltaRank: y.rank - x.rank };
    const valueMoved = Math.abs(d) >= th.minUsd && big > 0 && (100 * Math.abs(d)) / big >= th.minPct;
    const atSameBlock = sameBlock(x.chainId);
    // At the same block nothing moved on chain: when either run left this row's value out (marked, or the core's
    // own read gap), a move past the thresholds is what one run managed to value and the other did not, by direction,
    // whether or not the other run marked it too.
    if (valueMoved && atSameBlock && (gapA(x) || gapB(y))) {
      if (d > 0) {
        valuedOnlyInB.push(row);
        onlyBUsd += d;
      } else {
        valuedOnlyInA.push(row);
        onlyAUsd -= d;
      }
      continue;
    }
    if (d < 0) commonLost -= d;
    else commonGained += d;
    const rankMoved = th.minRank > 0 && Math.abs(y.rank - x.rank) >= th.minRank;
    if (valueMoved || rankMoved) changed.push(row);
    else unchanged++;
    // Nothing is drained between two readings of one block.
    if (x.usd >= th.drainMinUsd && !atSameBlock) {
      drainEligible++;
      if (y.usd <= x.usd * (1 - th.drainPct / 100)) {
        drained.push(row);
        drainedUsd += x.usd - y.usd;
      }
    }
  }
  added.sort((p, q) => q.b!.usd - p.b!.usd || p.b!.rank - q.b!.rank);
  removed.sort((p, q) => q.a!.usd - p.a!.usd || p.a!.rank - q.a!.rank);
  changed.sort((p, q) => Math.abs(q.deltaUsd) - Math.abs(p.deltaUsd) || p.a!.rank - q.a!.rank);
  drained.sort((p, q) => p.deltaUsd - q.deltaUsd || p.a!.rank - q.a!.rank);
  valuedOnlyInB.sort((p, q) => q.deltaUsd - p.deltaUsd || (p.b?.rank ?? 0) - (q.b?.rank ?? 0));
  valuedOnlyInA.sort((p, q) => p.deltaUsd - q.deltaUsd || (p.a?.rank ?? 0) - (q.a?.rank ?? 0));

  const sum = (rows: CRow[]) => rows.reduce((s, r) => s + r.usd, 0);
  const addedUsd = added.reduce((s, r) => s + r.b!.usd, 0);
  const removedUsd = removed.reduce((s, r) => s + r.a!.usd, 0);
  const notes: string[] = [];
  if (aId === bId) notes.push('Both sides are the same run.');
  if (truncA || truncB)
    notes.push(
      `${[truncA ? `A holds the top ${ma.counts.returned} of ${ma.counts.deployments} deployments` : '', truncB ? `B holds the top ${mb.counts.returned} of ${mb.counts.deployments}` : '']
        .filter(Boolean)
        .join('; ')}: rows below a list's cut show up as added or removed. Re-run with a higher row limit for a complete diff.`,
    );
  if (ma.queryKey !== mb.queryKey) notes.push(searchDifference(ma.query, mb.query));
  for (const [side, m] of [
    ['A', ma],
    ['B', mb],
  ] as const)
    if (m.partial) notes.push(`${side} is a partial list (a condition or scan could not check every candidate): some rows may be missing from it, so they can show as added or removed.`);
  for (const [name, c, own] of [
    ['A', covA, ownA],
    ['B', covB, ownB],
  ] as const)
    if (c.incomplete) notes.push(coverageNote(name, c, own));
  if (covA.incomplete || covB.incomplete) {
    const shared = [...new Set([...ma.chains, ...mb.chains])].filter((c) => sameBlock(c));
    const moved = valuedOnlyInB.length + valuedOnlyInA.length;
    if (shared.length)
      notes.push(
        `Both runs are valued at the same block${shared.length > 1 ? 's' : ''} (${shared.map((c) => `${c}: ${(ma.blocks[String(c)] as number).toLocaleString('en-US')}`).join(', ')}), so nothing changed on chain between them there: differences in value come from what each run managed to value. ${
          moved
            ? `${[
                valuedOnlyInB.length ? `${valuedOnlyInB.length} ${valuedOnlyInB.length === 1 ? 'row' : 'rows'} B valued and A did not (fully), ${money(onlyBUsd)}, ${valuedOnlyInB.length === 1 ? 'is' : 'are'} listed under "Valued only in B"` : '',
                valuedOnlyInA.length ? `${valuedOnlyInA.length} ${valuedOnlyInA.length === 1 ? 'row' : 'rows'} A valued and B did not (fully), ${money(onlyAUsd)}, under "Valued only in A"` : '',
              ]
                .filter(Boolean)
                .join('; ')}, not as changed, new, gone or drained. `
            : ''
        }Compare with a run of the same search that was fully valued: run it again (it keeps its block), and the values the first run left out are looked up then.`,
      );
    if ([...new Set([...ma.chains, ...mb.chains])].some((c) => !sameBlock(c)))
      notes.push(
        `${covA.incomplete ? 'A' : 'B'} was valued at another block than ${covA.incomplete ? 'B' : 'A'} and not fully: rows it did not value can show as gaining or losing value, or fail to show as drained, for that reason alone. Run ${covA.incomplete ? "A's" : "B's"} search again (a search at a fixed block keeps its block) to value them.`,
      );
  }
  const ruleA = valueRule(ra);
  const ruleB = valueRule(rb);
  if (ruleA && ruleB && ruleA !== ruleB) {
    const rule = (r: ValueRule) => (r === 'sum' ? 'held + issued' : 'the larger of held and issued');
    const both = ra.filter((x) => (x.held ?? 0) >= 1 && (x.issued ?? 0) >= 1 && ib.has(key(x))).length;
    notes.push(
      `A and B were valued under different rules (A: value at risk = ${rule(ruleA)}; B: ${rule(ruleB)}; the core changed it between the two runs). ${both ? `${both} ${both === 1 ? 'row' : 'rows'} in both lists ${both === 1 ? 'holds' : 'hold'} and ${both === 1 ? 'issues' : 'issue'} value (pools, wrappers): their` : 'Rows that hold and issue value: their'} values differ for that reason alone, not because of anything on chain. Run the older search again to compare like with like (a search at a fixed block gets the same block).`,
    );
  }
  const chainsA = new Set(ma.chains);
  const onlyB = mb.chains.filter((c) => !chainsA.has(c));
  if (onlyB.length) notes.push(`B searched chains A did not (${onlyB.join(', ')}): their rows all show as added.`);
  if (ma.createdAt > mb.createdAt) notes.push('A is newer than B: "added" means present in B but not in A, whatever their order in time.');

  return {
    a: { ...ma, truncated: truncA },
    b: { ...mb, truncated: truncB },
    thresholds: th,
    counts: {
      a: ra.length,
      b: rb.length,
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged,
      common: ra.length - removed.length - valuedOnlyInA.filter((r) => !r.b).length,
      drained: drained.length,
      drainEligible,
      valuedOnlyInA: valuedOnlyInA.length,
      valuedOnlyInB: valuedOnlyInB.length,
    },
    totals: {
      aUsd: sum(ra),
      bUsd: sum(rb),
      deltaUsd: sum(rb) - sum(ra),
      addedUsd,
      removedUsd,
      commonLostUsd: commonLost,
      commonGainedUsd: commonGained,
      drainedUsd,
      valuedOnlyInBUsd: onlyBUsd,
      valuedOnlyInAUsd: onlyAUsd,
      aRunUsd: ma.totalUsd,
      bRunUsd: mb.totalUsd,
    },
    coverage: { a: covA, b: covB },
    added,
    removed,
    changed,
    drained,
    valuedOnlyInB,
    valuedOnlyInA,
    notes,
  };
}

/** The diff of run `a` (before) and run `b` (after), each list cut at `limit` rows (counts and totals cover every row). */
export function compareRuns(aId: string, bId: string, options: CompareOptions = {}): CompareResult {
  const th = compareOptions(options as Record<string, unknown>);
  const d = diffRuns(aId, bId, th);
  const out = { ...d, more: {} as Record<DiffList, boolean> };
  for (const k of DIFF_LISTS) {
    out[k] = d[k].slice(0, th.limit);
    out.more[k] = d[k].length > th.limit;
  }
  return out;
}

/**
 * One CSV cell, by the core export's rule (src/query/engine.ts csvCell: quoted when needed, and a text cell a
 * spreadsheet would read as a formula, = + - @ tab or CR first after any leading whitespace, gets a leading ').
 * The one addition: an amount this module formatted with fixed decimals ("-49000000.00") stays a number.
 */
export function csvCell(v: unknown): string {
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return v;
  return coreCsvCell(v);
}

export const CSV_HEADER = ['change', 'chain', 'address', 'name', 'a_rank', 'b_rank', 'rank_delta', 'a_usd', 'b_usd', 'delta_usd', 'delta_pct', 'drained', 'a_match', 'b_match'];

/**
 * The whole diff as CSV lines: every added, removed and changed row, the drained rows whose move stayed under the
 * "changed" thresholds, and the rows valued only in B or only in A, however long the stored lists are (`limit` does not
 * apply), then a `#` footer with both list
 * hashes, the thresholds and how many rows of each kind were written, so a reader can check nothing is missing.
 * The diff is computed before this returns, so bad ids (400) and unknown runs (404) throw here, not mid-stream.
 */
export function compareCsvLines(aId: string, bId: string, options: CompareOptions = {}): Iterable<string> {
  const th = compareOptions(options as Record<string, unknown>);
  const r = diffRuns(aId, bId, th);
  const drained = new Set(r.drained.map((x) => key(x)));
  const changedKeys = new Set(r.changed.map((x) => key(x)));
  const drainedOnly = r.drained.filter((x) => !changedKeys.has(key(x)));
  const fix = (n: number | null | undefined, d = 2) => (n === null || n === undefined ? '' : n.toFixed(d));
  return (function* () {
    yield CSV_HEADER.join(',');
    for (const [kind, rows] of [
      ['added', r.added],
      ['removed', r.removed],
      ['changed', r.changed],
      // drained rows whose move stayed under the "changed" thresholds still belong in the diff
      ['drained', drainedOnly],
      // differences that come from one run not valuing a row (fully), at the same block
      ['valued-only-in-b', r.valuedOnlyInB],
      ['valued-only-in-a', r.valuedOnlyInA],
    ] as const)
      for (const x of rows)
        yield [
          kind,
          x.chainId,
          x.address,
          x.name,
          x.a?.rank ?? '',
          x.b?.rank ?? '',
          x.deltaRank ?? '',
          fix(x.a?.usd),
          fix(x.b?.usd),
          fix(x.deltaUsd),
          fix(x.deltaPct, 1),
          drained.has(key(x)) ? 'yes' : '',
          x.a?.match ?? '',
          x.b?.match ?? '',
        ]
          .map(csvCell)
          .join(',');
    yield `# a ${r.a.id} list_hash ${r.a.listHash} created ${new Date(r.a.createdAt * 1000).toISOString()} | b ${r.b.id} list_hash ${r.b.listHash} created ${new Date(r.b.createdAt * 1000).toISOString()} | changed: >= $${r.thresholds.minUsd} and >= ${r.thresholds.minPct}%${r.thresholds.minRank ? ` or rank >= ${r.thresholds.minRank}` : ''} | unchanged rows: ${r.counts.unchanged} | rows written: added ${r.added.length}, removed ${r.removed.length}, changed ${r.changed.length}, drained below the change thresholds ${drainedOnly.length}, valued only in B ${r.valuedOnlyInB.length}, valued only in A ${r.valuedOnlyInA.length}`;
  })();
}

/** compareCsvLines as one string. */
export const compareCsv = (aId: string, bId: string, options: CompareOptions = {}): string => [...compareCsvLines(aId, bId, options)].join('\n');
