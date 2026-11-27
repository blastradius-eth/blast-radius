import { valuationAdapters } from '../core/registry.ts';
import { getContract, now, stmt } from '../db/db.ts';
import { ingestLanguage } from '../ingest/pipeline.ts';
import { runQuery, type Query, type QueryResult } from '../query/engine.ts';
import { PRESETS } from '../query/presets.ts';
import { errText, redact } from '../config.ts';
import { log } from '../util/log.ts';

/** Every replay so far is an Ethereum incident. */
const REPLAY_CHAIN = 1;

/**
 * Replays check the tool against history: build the index with generic discovery only (the victims are never
 * added by hand), run the bug signature at a block before the first exploit, and see where the real victims land.
 *
 * A replay records a settled list: a query whose values are not complete yet (a read the RPC did not answer, a
 * valuation adapter skipped addresses or timed out, a price source did not answer: QueryResult.settled false) is run
 * again at the same block while each run completes more of them (settledRun), so the report agrees with what the same
 * query returns afterwards. Each run asks only for what is still missing (answered reads are kept per block). A
 * bounded valuation adapter (ValuationAdapter.bounded: holdings looks at a few hundred contracts per query) is not
 * waited for, since it would take one run per budget on a large list: what it did not get to is reported apart. Its
 * warnings are kept with it, the broader query's too.
 */
export type Victim = { label: string; address: string; exploitedAt: string };
export type ReplayVictim = Victim & {
  indexed: boolean;
  found: boolean;
  /** Its place in the ranked list; null when it is not in the list, or when no value is counted for it (see zeroValueTies). */
  rank: number | null;
  valueUsd: number | null;
  match: string | null;
  /**
   * Added: found, but with no value counted (under $1: it holds nothing, or its value is unknown this time), so its
   * place is only its order among this many rows with no value counted (by address).
   */
  zeroValueTies?: number;
  /** Added: the value counted for it is incomplete (ResultRow.valueIncomplete: a read, price or cap did not answer). */
  valueIncomplete?: string;
};
export type ReplayReport = {
  id: string;
  title: string;
  ranAt: number;
  incidentDate: string;
  block: number | null;
  query: QueryResult['query'];
  counts: QueryResult['counts'];
  totalUsd: number;
  /** Added: totalUsd without value one row holds in another row's token (QueryResult.distinctUsd). */
  distinctUsd?: number;
  listHash: string | null;
  commitmentId: string | null;
  /** The recorded (last) run's time (QueryResult.tookMs); see firstRunMs and totalMs for the time to the list. */
  queryMs: number;
  /** Added: how long the first run took: the time to a first list from a pre-built index. */
  firstRunMs?: number;
  /** Added: wall time of every run at the block, from the start of the first to the end of the last (the recorded one). */
  totalMs?: number;
  victims: ReplayVictim[];
  broad: { deployments: number; totalUsd: number; distinctUsd?: number } | null;
  /** Added: what `broad` is, in words ("broader signature (any @nonreentrant)", "same code as the TIME token"). */
  broadLabel?: string;
  /** Added: the broader query's values were complete (QueryResult.settled), and its warnings. */
  broadSettled?: boolean;
  broadWarnings?: string[];
  /**
   * Added: the broader query's runs, as `pending`, `bounded` and `valued` are the recorded run's: the parts its runs
   * wait for that were still incomplete (0 when only a bounded adapter left gaps: the figure may be higher, but it is
   * not "not settled"), per bounded adapter the deployments it did not get to, and the deployments it valued.
   */
  broadPending?: number;
  broadBounded?: Record<string, number>;
  broadValued?: number;
  top: QueryResult['results'];
  coverage: QueryResult['coverage'];
  /** Added: the recorded run's warnings (QueryResult.warnings). */
  warnings?: string[];
  /** Added: the recorded run's values were complete (QueryResult.settled): false while any part is missing, a bounded adapter's included. */
  settled?: boolean;
  /** Added: how many times the query ran at the block (1, plus the settle runs). */
  passes?: number;
  /**
   * Added: why the runs stopped (SettleStop): 'settled' (nothing left that a run waits for), 'passes' (the limit,
   * BLAST_REPLAY_SETTLE_PASSES), 'window' (no run starts later than BLAST_REPLAY_SETTLE_MINUTES after the first one
   * ended), 'stalled' (two runs in a row completed nothing more), 'failed' (a settle run failed: the one before it
   * is recorded).
   */
  settleStop?: SettleStop;
  /**
   * Added: the parts the runs wait for that were still incomplete in the recorded run, over every deployment valued:
   * core values (a read, a price, a cap) plus each valuation adapter's gaps, bounded adapters left out. 0 when settled.
   */
  pending?: number;
  /** Added: per bounded valuation adapter that left deployments out of the recorded run, how many of `valued` (coverage). */
  bounded?: Record<string, number>;
  /** Added: deployments the recorded run valued (QueryResult.gaps.valued: before the row limit). */
  valued?: number;
  summary: string;
};

const VYPER_VICTIMS: Victim[] = [
  { label: 'pETH/ETH pool (JPEG’d)', address: '0x9848482da3ee3076165ce6497eda906e66bb85c5', exploitedAt: '2023-07-30 13:10 UTC' },
  { label: 'msETH/ETH pool (Metronome)', address: '0xc897b98272aa23714464ea2a0bd5180f1b8c0025', exploitedAt: '2023-07-30 14:50 UTC' },
  { label: 'alETH/ETH pool (Alchemix)', address: '0xc4c319e2d4d66cca4464c0c2b32c9bd23ebe784e', exploitedAt: '2023-07-30 15:34 UTC' },
  { label: 'CRV/ETH pool (Curve)', address: '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511', exploitedAt: '2023-07-30 ~19:00 UTC' },
];

const usd = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(0)}`);

// The TIME token (thirdweb TokenERC20 clone) drained through ERC-2771 + Multicall spoofing on 2023-12-07.
const TIME_TOKEN = '0x4b0e9a7da8bab813efae92a6651019b8bd6c0a29';

/**
 * Runs of one query until its values settle: another run starts while the last one completed more of what the runs
 * wait for than the one before (one run without progress is allowed: a throttled RPC may answer the next time), at most
 * SETTLE_PASSES runs (BLAST_REPLAY_SETTLE_PASSES), and only within SETTLE_MINUTES after the first run ended
 * (BLAST_REPLAY_SETTLE_MINUTES; counted from its end, as watch's settle passes are, since under HTTP 429s a first run
 * alone can take longer than that). Each run asks only for the values (and reads) still missing at the same block, so
 * a run is much cheaper than the first.
 *
 * What the runs wait for (pendingGaps): the core's incomplete values (a balance or supply read, an own-supply price or
 * a cap: price sources answer through it) and the gaps of every valuation adapter that is not bounded, over every
 * deployment valued (QueryResult.gaps). A bounded adapter (ValuationAdapter.bounded) is not waited for: it looks at a
 * few hundred contracts per query, so a 5,000-row list would take a run per budget. Its coverage is reported apart.
 */
export const SETTLE_PASSES = 12;
const SETTLE_MINUTES = 30;
const envInt = (name: string, def: number, max: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : def;
};

/** Why the runs of a query stopped (see settledRun). */
export type SettleStop = 'settled' | 'passes' | 'window' | 'stalled' | 'failed';

/** One query's runs at its block: the recorded (last) run, how they went, and what is left. */
type SettledRun = {
  res: QueryResult;
  passes: number;
  /** The first run's time (QueryResult.tookMs). */
  firstMs: number;
  /** From the start of the first run to the end of the last. */
  totalMs: number;
  stop: SettleStop;
  /** pendingGaps of the recorded run. */
  pending: number;
  /** Per bounded adapter, the deployments it did not get to in the recorded run (only those that left some). */
  bounded: Record<string, number>;
  maxPasses: number;
  windowMin: number;
};

/** The rows of a result whose value is incomplete (QueryResult.unsettled; for results without it, all or none). */
const incompleteRows = (res: QueryResult): number =>
  res.unsettled ? Object.values(res.unsettled).reduce((n, l) => n + l.length, 0) : res.settled ? 0 : res.results.length;

/** The registered valuation adapters that are bounded by design (ValuationAdapter.bounded). */
const boundedAdapters = (): Set<string> => new Set(valuationAdapters().filter((a) => a.bounded === true).map((a) => a.id));

/**
 * What the runs wait for in a result: incomplete core values plus every unbounded adapter's gaps, over every deployment
 * valued (QueryResult.gaps). A result without gaps (an older core): its incomplete rows.
 */
function pendingGaps(res: QueryResult, bounded: ReadonlySet<string>): number {
  const g = res.gaps;
  if (!g) return incompleteRows(res);
  return g.core + Object.entries(g.adapters).reduce((n, [id, c]) => n + (bounded.has(id) ? 0 : c), 0);
}

/** Per bounded adapter, the deployments it did not get to (those that left some out). */
const boundedGaps = (res: QueryResult, bounded: ReadonlySet<string>): Record<string, number> =>
  Object.fromEntries(Object.entries(res.gaps?.adapters ?? {}).filter(([id, n]) => bounded.has(id) && n > 0));

/** The incomplete parts of a run on stderr: "core 12, curve 3; not waited for: holdings 4077 (bounded)". */
function gapText(res: QueryResult, bounded: ReadonlySet<string>): string {
  const g = res.gaps;
  if (!g) return '';
  const waited = [...(g.core ? [`core ${g.core}`] : []), ...Object.entries(g.adapters).filter(([id, n]) => !bounded.has(id) && n > 0).map(([id, n]) => `${id} ${n}`)];
  const apart = Object.entries(boundedGaps(res, bounded)).map(([id, n]) => `${id} ${n} (bounded)`);
  if (!waited.length && !apart.length) return '';
  return `; incomplete over the ${g.valued} valued: ${waited.length ? waited.join(', ') : 'nothing waited for'}${apart.length ? `; not waited for: ${apart.join(', ')}` : ''}`;
}

/** Run a query until its values are settled, within the bounds above: the last run counts. */
async function settledRun(q: Query, what: string): Promise<SettledRun> {
  const maxPasses = envInt('BLAST_REPLAY_SETTLE_PASSES', SETTLE_PASSES, 100);
  const windowMin = envInt('BLAST_REPLAY_SETTLE_MINUTES', SETTLE_MINUTES, 24 * 60);
  const bounded = boundedAdapters();
  const t0 = Date.now();
  let shown = 0;
  const run = (pass: number) =>
    runQuery(q, {
      progress: (p) => {
        // Progress on stderr, at most every 5 s: a cold replay values thousands of contracts over a throttled RPC.
        if (p.stage !== 'valuing' || Date.now() - shown < 5_000) return;
        shown = Date.now();
        log.info(`replay ${what}: pass ${pass}, valuing: ${p.done ?? 0} of ${p.total ?? '?'} fresh values computed`);
      },
    });
  let res = await run(1);
  const firstMs = res.tookMs;
  // The settle window opens when the first run ends: a first run slowed down by a throttled RPC (49 minutes for the
  // ERC-2771 signature under HTTP 429s) must still get its settle runs, or the report records victims unvalued.
  const settleUntil = Date.now() + windowMin * 60_000;
  let passes = 1;
  let left = pendingGaps(res, bounded);
  let stalls = 0;
  const say = () => {
    const rows = incompleteRows(res);
    log.info(`replay ${what}: pass ${passes}: ${res.results.length - rows} of ${res.results.length} values complete${rows ? `, ${rows} incomplete` : ''}${gapText(res, bounded)}`);
  };
  say();
  let stop: SettleStop = 'settled';
  while (left > 0) {
    if (stalls >= 2) stop = 'stalled';
    else if (passes >= maxPasses) stop = 'passes';
    else if (Date.now() >= settleUntil) stop = 'window';
    if (stop !== 'settled') break;
    log.info(`replay ${what}: values not settled yet (${left} incomplete part(s)); running the query again at the same block`);
    let next: QueryResult;
    try {
      next = await run(passes + 1);
    } catch (e) {
      // A settle run that fails (a 503, an outage) never costs the runs before it: the report keeps the last one.
      log.warn(`replay ${what}: settle run ${passes + 1} failed (${redact(errText(e)).slice(0, 200)}); the report keeps run ${passes}`);
      stop = 'failed';
      break;
    }
    passes++;
    const now = pendingGaps(next, bounded);
    stalls = now < left ? 0 : stalls + 1;
    res = next;
    left = now;
    say();
  }
  if (left > 0) log.warn(`replay ${what}: ${left} incomplete part(s) left after ${passes} run(s) (${stopText(stop, passes, maxPasses, windowMin)}); the report says so (run the replay again to value the rest)`);
  return { res, passes, firstMs, totalMs: Date.now() - t0, stop, pending: left, bounded: boundedGaps(res, bounded), maxPasses, windowMin };
}

/** Why the runs stopped while parts were still incomplete, in words. */
function stopText(stop: SettleStop, passes: number, maxPasses: number, windowMin: number): string {
  if (stop === 'stalled') return 'the last two runs completed nothing more';
  if (stop === 'failed') return `run ${passes + 1} failed, so the report keeps run ${passes}`;
  if (stop === 'window') return `no run starts later than ${windowMin} min after the first one ended, BLAST_REPLAY_SETTLE_MINUTES`;
  if (stop === 'passes') return passes <= 1 ? 'the list got no settle run: BLAST_REPLAY_SETTLE_PASSES is 1' : `the limit of ${maxPasses} runs, BLAST_REPLAY_SETTLE_PASSES`;
  return 'settled';
}

/** What bounded adapters left out, in words: "holdings did not get to 4,077 of 9,737 deployments". */
const boundedText = (s: SettledRun): string =>
  Object.entries(s.bounded)
    .map(([id, n]) => `${id} did not get to ${n.toLocaleString('en-US')} of ${(s.res.gaps?.valued ?? s.res.counts.deployments).toLocaleString('en-US')} deployments`)
    .join(', ');

/**
 * The summary's line on the values, when there is something to say: how many runs, and whether they settled (and if
 * not, why not, so a list that got no settle run says so).
 */
function valuesLine(s: SettledRun): string | null {
  const apart = boundedText(s);
  if (s.pending > 0) {
    const rows = incompleteRows(s.res);
    return `Values not settled after ${s.passes} run(s) (${stopText(s.stop, s.passes, s.maxPasses, s.windowMin)}): ${rows} of ${s.res.results.length} listed values incomplete${
      apart ? `; ${apart} (bounded, not waited for)` : ''
    }. Run the replay again to value the rest.`;
  }
  if (apart) return `Values settled after ${s.passes} run(s), except what a bounded adapter did not get to: ${apart}, whose values may be higher.`;
  return s.passes > 1 ? `Values settled after ${s.passes} runs at the same block.` : null;
}

/**
 * A figure's caveat after its value, worded as valuesLine words the recorded run's: nothing when settled; "not settled"
 * while parts the runs wait for are missing (with what a bounded adapter did not get to, when it also left some); "may
 * be higher" when only a bounded adapter left gaps.
 */
function figureNote(s: SettledRun): string {
  if (s.res.settled) return '';
  const apart = boundedText(s);
  if (s.pending > 0 || !apart) return ` (not settled: some values incomplete${apart ? `; ${apart}, bounded, not waited for` : ''})`;
  return ` (may be higher: ${apart}, bounded)`;
}

/** Milliseconds as seconds for people: "37.6 s". */
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** A victim in the list: found, with its rank, unless it is worth nothing there (then its place is only an order among ties). */
function victimRow(v: Victim, res: QueryResult): ReplayVictim {
  const row = res.results.find((r) => r.address === v.address);
  const base = {
    ...v,
    indexed: !!getContract(REPLAY_CHAIN, v.address),
    found: !!row,
    valueUsd: row?.totalUsd ?? null,
    match: row?.match ?? null,
    ...(row?.valueIncomplete ? { valueIncomplete: row.valueIncomplete } : {}),
  };
  if (!row) return { ...base, rank: null };
  if (row.totalUsd >= 1) return { ...base, rank: row.rank };
  return { ...base, rank: null, zeroValueTies: res.counts.deployments - res.counts.withValue };
}

const victimLine = (v: ReplayVictim, extra = '') =>
  `  ${v.found ? '✓' : v.indexed ? '✗ (indexed, not matched)' : '✗ (not in index)'}  ${v.rank !== null ? `#${v.rank}` : v.found ? 'found, no value counted' : '#-'}  ${v.label}  ${
    v.zeroValueTies !== undefined ? `(one of ${v.zeroValueTies} rows with no value counted)` : v.valueUsd != null ? usd(v.valueUsd) : ''
  }${v.valueIncomplete ? ' (value incomplete)' : ''}${extra}`;

/** "N found, all within the top K" counting only victims with a rank (a victim with no value counted has none). */
function foundLine(victims: ReplayVictim[], noun: string): string {
  const found = victims.filter((v) => v.found);
  const ranked = found.filter((v) => v.rank !== null);
  const worst = Math.max(0, ...ranked.map((v) => v.rank ?? 0));
  const unvalued = found.length - ranked.length;
  return `Exploited ${noun} found: ${found.length}/${victims.length}${ranked.length ? `, ${ranked.length === found.length ? 'all ' : ''}within the top ${worst}` : ''}${
    unvalued ? `${ranked.length ? '; ' : ', '}${unvalued} with no value counted` : ''
  }.`;
}

/**
 * The value line of a summary: the rows added up, and without one row's holdings of another row's token; then how long
 * the first run took (the time to a list) and, after settle runs, every run at the block in all.
 */
const valueLine = (s: SettledRun, holding: string) =>
  `${s.res.counts.deployments} deployments match (${s.res.counts.withValue} ${holding}), ${usd(s.res.totalUsd)} at risk${
    Math.round(s.res.distinctUsd) < Math.round(s.res.totalUsd) ? ` (${usd(s.res.distinctUsd)} without the value rows hold in other rows' tokens)` : ''
  }. Query took ${s.firstMs} ms${s.passes > 1 ? ` (the first run; its ${s.passes} runs at the block took ${secs(s.totalMs)} in all)` : ''}.`;

/** The notes of a report (ReplayReport.warnings, before the recorded run's own warnings). */
function settleNotes(main: SettledRun, broad: SettledRun, broadLabel: string): string[] {
  const notes: string[] = [];
  if (main.pending > 0)
    notes.push(
      `Values did not settle in ${main.passes} run(s) (${stopText(main.stop, main.passes, main.maxPasses, main.windowMin)}): ${main.pending} incomplete part(s) left. Run the replay again to value the rest.`,
    );
  else if (!main.res.settled && !Object.keys(main.bounded).length) notes.push(`Values did not settle in ${main.passes} run(s): run the replay again to value the rest.`);
  for (const [id, n] of Object.entries(main.bounded))
    notes.push(
      `Valuation adapter ${id} is bounded (it looks at a limited number of contracts per query, the most valuable first) and did not get to ${n.toLocaleString('en-US')} of ${(
        main.res.gaps?.valued ?? main.res.counts.deployments
      ).toLocaleString('en-US')} deployments, so their values may be higher. The replay does not wait for it; running the replay again covers more.`,
    );
  if (broad.res.settled === false)
    notes.push(
      broad.pending > 0 || !Object.keys(broad.bounded).length
        ? `The ${broadLabel} figure is not settled: some of its values are incomplete${Object.keys(broad.bounded).length ? ` (and ${boundedText(broad)}, bounded)` : ''}, so it may be higher (see broadWarnings).`
        : `The ${broadLabel} figure leaves out what a bounded adapter did not get to (${boundedText(broad)}), so it may be higher.`,
    );
  return notes;
}

function report(id: string, title: string, incidentDate: string, main: SettledRun, victims: ReplayVictim[], broad: SettledRun, broadLabel: string, lines: string[]): ReplayReport {
  const res = main.res;
  const notes = settleNotes(main, broad, broadLabel);
  const r: ReplayReport = {
    id,
    title,
    ranAt: now(),
    incidentDate,
    block: res.block,
    query: res.query,
    counts: res.counts,
    totalUsd: res.totalUsd,
    distinctUsd: res.distinctUsd,
    listHash: res.commitment?.listHash ?? null,
    commitmentId: res.commitment?.id ?? null,
    queryMs: res.tookMs,
    firstRunMs: main.firstMs,
    totalMs: main.totalMs,
    victims,
    broad: { deployments: broad.res.counts.deployments, totalUsd: broad.res.totalUsd, distinctUsd: broad.res.distinctUsd },
    broadLabel,
    broadSettled: broad.res.settled,
    broadWarnings: broad.res.warnings,
    broadPending: broad.pending,
    broadBounded: broad.bounded,
    broadValued: broad.res.gaps?.valued ?? broad.res.counts.deployments,
    top: res.results.slice(0, 50),
    coverage: res.coverage,
    warnings: [...notes, ...res.warnings],
    settled: res.settled,
    passes: main.passes,
    settleStop: main.stop,
    pending: main.pending,
    bounded: main.bounded,
    valued: res.gaps?.valued ?? res.counts.deployments,
    summary: lines.join('\n'),
  };
  stmt('INSERT OR REPLACE INTO replays(id, ran_at, report) VALUES (?, ?, ?)').run(r.id, r.ranAt, JSON.stringify(r));
  log.info(`replay ${id} stored`);
  return r;
}

/**
 * Query by example, the way most disclosures start: a responder holds one drained contract and asks who else runs it.
 * Index the example, find the factory that deployed it, index everything that factory deployed, then run the
 * ERC-2771 + Multicall signature across the result, valued at the preset's block (before the vendor's disclosure).
 */
async function replayErc2771(opts: { skipIngest?: boolean }): Promise<ReplayReport> {
  const preset = PRESETS.find((p) => p.id === 'erc2771-multicall-2023')!;
  if (!opts.skipIngest) {
    const { fetchAddresses } = await import('../ingest/fetch.ts');
    const { expandFactory } = await import('../ingest/discover.ts');
    const { etherscan } = await import('../sources/etherscan.ts');
    await fetchAddresses(REPLAY_CHAIN, [TIME_TOKEN], 'replay-example');
    const creation = await etherscan(REPLAY_CHAIN).contractCreation([TIME_TOKEN]);
    const factory = ((creation[0] as { contractFactory?: string } | undefined)?.contractFactory ?? '').toLowerCase();
    if (/^0x[0-9a-f]{40}$/.test(factory)) {
      await fetchAddresses(REPLAY_CHAIN, [factory], 'replay-example-factory');
      const children = await expandFactory(REPLAY_CHAIN, factory, 20_000);
      log.info(`indexing ${children.length} contracts deployed by the same factory`);
      await fetchAddresses(REPLAY_CHAIN, children, 'factory-child');
    }
  }
  const main = await settledRun({ ...preset.query, limit: 5000 }, `${preset.id} (signature)`);
  const res = main.res;
  const example = await settledRun(
    { chains: [REPLAY_CHAIN], sameCodeAs: TIME_TOKEN, block: res.block ?? preset.query.block, limit: 5000, value: true },
    `${preset.id} (same code as the TIME token)`,
  );
  const victims = [victimRow({ label: 'TIME token (thirdweb TokenERC20 clone)', address: TIME_TOKEN, exploitedAt: '2023-12-07' }, res)];
  const broadLabel = 'same code as the TIME token';
  const values = valuesLine(main);
  const lines = [
    `Replay: ${preset.title} (${preset.date}), query by example from the TIME token`,
    `Signature: inherits ${(res.query.inherits ?? []).join(' AND ')}, valued at block ${res.block}`,
    valueLine(main, 'holding or issuing value'),
    ...(values ? [values] : []),
    `Same code as the TIME token: ${example.res.counts.deployments} deployments, ${usd(example.res.totalUsd)}${figureNote(example)}.`,
    foundLine(victims, 'contracts'),
    ...victims.map((v) => victimLine(v)),
    `List hash: ${res.commitment?.listHash}`,
  ];
  return report(preset.id, preset.title, preset.date, main, victims, example, broadLabel, lines);
}

export async function runReplay(id: string, opts: { skipIngest?: boolean } = {}): Promise<ReplayReport> {
  if (id === 'erc2771-multicall-2023' || id === 'erc2771-2023') return replayErc2771(opts);
  if (id !== 'vyper-2023') throw new Error(`Unknown replay "${id}". Available: vyper-2023, erc2771-multicall-2023`);
  const preset = PRESETS.find((p) => p.id === 'vyper-2023')!;
  if (!opts.skipIngest) await ingestLanguage(REPLAY_CHAIN, 'vyper');

  const main = await settledRun({ ...preset.query, limit: 5000 }, `${preset.id} (signature)`);
  const res = main.res;
  const broad = await settledRun({ ...preset.query, features: ['vy:nonreentrant'], limit: 5000 }, `${preset.id} (broader signature)`);
  const victims = VYPER_VICTIMS.map((v) => victimRow(v, res));
  const broadLabel = 'broader signature (any @nonreentrant)';
  const values = valuesLine(main);
  const lines = [
    `Replay: ${preset.title} (${preset.date})`,
    `Signature: ${res.query.language} ${res.query.compiler} + ${(res.query.features ?? []).join(', ')}, valued at block ${res.block}`,
    valueLine(main, 'holding value'),
    ...(values ? [values] : []),
    `Broader signature (any @nonreentrant): ${broad.res.counts.deployments} deployments, ${usd(broad.res.totalUsd)}${figureNote(broad)}.`,
    foundLine(victims, 'pools'),
    ...victims.map((v) => victimLine(v, `  exploited ${v.exploitedAt}`)),
    `List hash: ${res.commitment?.listHash}`,
  ];
  return report(id, preset.title, preset.date, main, victims, broad, broadLabel, lines);
}

export function getReplay(id: string): ReplayReport | null {
  const r = stmt('SELECT report FROM replays WHERE id = ?').get(id) as { report: string } | undefined;
  return r ? (JSON.parse(r.report) as ReplayReport) : null;
}
export function listReplays(): { id: string; ranAt: number; title: string }[] {
  return (stmt('SELECT id, ran_at, report FROM replays ORDER BY ran_at DESC').all() as { id: string; ran_at: number; report: string }[]).map((r) => ({
    id: r.id,
    ranAt: r.ran_at,
    title: (JSON.parse(r.report) as ReplayReport).title,
  }));
}
