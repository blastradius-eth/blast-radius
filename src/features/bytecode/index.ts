/**
 * bytecode: make unverified bytecode searchable and comparable, so a disclosure list does not stop at verified source.
 *
 * Every distinct runtime code the index fetches is analyzed once (keyed by the core's code_hash): compiler metadata,
 * dispatcher selectors, opcode flags (written to the core features table as code:<flag> and code:<compiler>:<x.y.z>),
 * and a MinHash signature with LSH bands for similarity. Four query conditions (selectors, similarTo,
 * bytecodeCompiler, bytecodeFlags) find verified and unverified contracts alike. See docs/features/bytecode.md.
 *
 * Migrations 140-149. Tables bytecode_*. Job bytecode:backfill (its 10-minute schedule, and a catch-up service that
 * runs it until nothing is pending when the server starts with a large backlog). The code analyzer also answers the
 * core's coverage question for code:* features. Routes /api/bytecode/*. CLI `bytecode ...`. Health check
 * bytecode:disassembler (a line of the ops doctor: which disassembler runs, evm-native.ts).
 *
 * The code view (decompile-run.ts): stored code disassembled (wjmelements/evm's `evm -d` where it is built and
 * answers, a child process run by evm-native.ts; else disasm.ts, its TypeScript port, which also makes the listing)
 * and decompiled to Dedaub-style pseudo-Solidity (decompile/), each TypeScript run in a worker thread under a time
 * and memory limit, decompiled results cached per code hash and decompiler version (migration 143). Routes
 * .../disasm and .../decompile, CLI `bytecode disasm` and `bytecode decompile`, the drawer's Code panel
 * (web/features/bytecode/decompiled.js).
 */
import {
  registerCodeAnalyzer,
  registerCommands,
  registerCondition,
  registerHealthCheck,
  registerJob,
  registerMigration,
  registerResultEnricher,
  registerRoutes,
  registerSchedule,
  registerService,
  registerSourceAnalyzer,
} from '../../core/registry.ts';
import { parseChain } from '../../chains.ts';
import { getContract } from '../../db/db.ts';
import { CATCH_UP_THRESHOLD, catchUp, runBackfill, validateParams } from './backfill.ts';
import { COMMANDS } from './commands.ts';
import { compilerCondition, flagsCondition, selectorsCondition, similarCondition } from './conditions.ts';
import { evmToolCheckAsync } from './evm-native.ts';
import { rowSummary } from './report.ts';
import { ROUTES } from './routes.ts';
import { MIGRATIONS, analyzeFetched, featureCoverage, forgetLink, getAddress, getCode, markReference } from './store.ts';

for (const m of MIGRATIONS) registerMigration({ id: m.id, up: (db) => db.exec(m.sql) });

// The analyzer, plus the coverage the core asks for when a query names code:* features (CodeAnalyzer.coverage): the
// rows are written per address, so contracts the analysis has not linked yet are missing from such a search, and the
// core then reports the list as partial instead of committing it silently incomplete.
const analyzer = {
  id: 'bytecode',
  analyze: ({ chainId, address, code, codeHash }: { chainId: number; address: string; code: string; codeHash: string | null }) =>
    analyzeFetched(chainId, address.toLowerCase(), code, codeHash),
  coverage: (chainId: number, features: string[]) => featureCoverage(chainId, features),
};
registerCodeAnalyzer(analyzer);

// A contract with code that gets verified source lends its compiler to similar unverified code: the inferences that
// code can change are due again (store.ts markReference). Its code is the indexed one, or the other code the backfill
// found at the address (a mismatch), as verifiedCompiler counts them; code not analyzed yet is marked once it is.
registerSourceAnalyzer({
  id: 'bytecode',
  analyze: ({ chainId, address }) => {
    const hashes = new Set<string>();
    const indexed = getContract(chainId, address)?.code_hash;
    if (indexed) hashes.add(indexed);
    const seen = getAddress(chainId, address.toLowerCase());
    if (seen?.status === 'mismatch' && seen.code_hash) hashes.add(seen.code_hash);
    // Indexed without code now (a re-fetch whose code read failed) while the link names the code it ran before: that
    // code lends this contract's compiler only once the index has the code again, so the link is dropped and the read
    // that finds the code links it anew (store.ts forgetLink, linkAddress).
    else if (!indexed && seen?.status === 'ok') forgetLink(chainId, address);
    for (const h of hashes) markReference(getCode(h));
  },
});

const normInt = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v);

registerJob({
  type: 'bytecode:backfill',
  describe: 'Fetch (eth_getCode), check against the indexed code hash and analyze every indexed contract not checked yet; resumable',
  normalize: (p) => ({
    ...p,
    chainId: p.chainId === undefined || p.chainId === null || p.chainId === '' ? undefined : typeof p.chainId === 'string' || typeof p.chainId === 'number' ? parseChain(p.chainId) : p.chainId,
    limit: p.limit === null || p.limit === '' ? undefined : normInt(p.limit),
    force: p.force === 'true' ? true : p.force === 'false' || p.force === null ? undefined : p.force,
  }),
  // one backfill at a time, whatever its params (two would fetch the same rows)
  key: () => 'any',
  validate: (p) => validateParams(p),
  paramsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      chainId: { description: 'chain id or name; default every chain with indexed contracts' },
      limit: { type: 'integer', minimum: 1, maximum: 10_000_000, description: 'check at most this many addresses' },
      force: { type: 'boolean', description: 're-check every address and re-analyze every stored code' },
    },
  },
  run: (p, ctx) => runBackfill(p, ctx, { via: `job ${ctx.jobId}` }),
});

/** Addresses each scheduled run checks at most (eth_getCode calls; about 80 Infura credits each). */
export const SCHEDULE_LIMIT = CATCH_UP_THRESHOLD;

// In the server: keep the analysis complete as the index grows. The code analyzer handles every fetched code; this
// picks up what it cannot settle (addresses the core recorded without code, which is also what a failed eth_getCode
// looks like; checks that failed), codes of an older analyzer version (from their blobs) and due compiler
// inferences. A run with nothing to do costs no RPC call. Dedupe and the lease keep it to one backfill at a time.
registerSchedule({
  id: 'bytecode:pending',
  describe: `every 10 minutes: bytecode:backfill of pending addresses (at most ${SCHEDULE_LIMIT} per run), stale analyses and due compiler inferences`,
  job: 'bytecode:backfill',
  everyMs: 10 * 60_000,
  params: { limit: SCHEDULE_LIMIT },
});

// In the server, at start: after an upgrade (an index analyzed by nobody yet) or a large ingest, more contracts are
// pending than the schedule checks in one run (2,000 per 10 minutes is about 2 hours for 24,000). Run the backfill
// right away, again and again in the scheduled lane, until none is pending; the schedule then keeps up.
registerService({
  id: 'bytecode:catch-up',
  describe: `when more than ${SCHEDULE_LIMIT} indexed contracts are not checked at server start: run bytecode:backfill again and again until none is pending`,
  start: ({ signal, log }) => {
    void catchUp(signal, log).catch((e) => log(`stopped: ${String((e as Error)?.message ?? e).slice(0, 200)}`));
  },
});

registerCondition(selectorsCondition);
registerCondition(similarCondition);
registerCondition(compilerCondition);
registerCondition(flagsCondition);

/** Rows between event-loop yields: the summary reads a few rows per result row, synchronously. */
const YIELD_EVERY = 250;

registerResultEnricher({
  id: 'bytecode',
  enrich: async (rows, ctx) => {
    const memo = new Map<string, unknown>();
    for (const [i, r] of rows.entries()) {
      // A 5,000-row result must not hold up every other request for half a second.
      if (i && i % YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      if (ctx.signal.aborted) break;
      const s = rowSummary(r.chainId, r.address, memo);
      if (s) r.extras.bytecode = s;
    }
  },
});

registerRoutes(ROUTES);
registerCommands(COMMANDS);

// A line of the ops doctor: whether the native disassembler (wjmelements/evm, the pinned build or BLAST_EVM_BIN)
// answers the probe, or the TypeScript port disassembles (evmToolCheck: ok, skip when none is built, warn when one is
// set or built but does not answer, or is of another commit). Probed asynchronously, so it never holds the event loop.
registerHealthCheck({ id: 'bytecode:disassembler', label: 'Disassembler', check: () => evmToolCheckAsync() });
