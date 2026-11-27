/**
 * watch: keep disclosure lists current and alert the responder.
 *
 * A disclosure does not end with the first list: factories keep cloning, forks keep deploying, and values move. A
 * watchlist re-runs a bug signature on a schedule (at 'latest', hash-committed like any query), diffs the list
 * against its baseline by (chain, address) and raises alerts (new-match, value-up, value-down, gone, discovery,
 * error) to an inbox and to signed webhooks. Incremental discovery finds new deployments within an Etherscan budget.
 * See docs/features/watch.md.
 *
 * Registers: migrations 130-watch-tables, 131-watch-epoch-urls-unread and 132-watch-plain-names; jobs watch:run,
 * watch:tick, watch:discover, watch:deliver; the services watch:scheduler and watch:sender (server only); routes under
 * /api/watch/; the `watch ...` CLI commands. All at module top level; nothing starts here.
 */
import { registerCommands, registerJob, registerMigration, registerRoutes, registerService, type JsonSchema } from '../../core/registry.ts';
import { parseChain } from '../../chains.ts';
import { COMMANDS } from './commands.ts';
import { DISCOVERY_LIMITS } from './logic.ts';
import { normalizeDiscoverParams, runDiscovery, validateDiscoverParams, type DiscoverParams } from './discovery.ts';
import { ROUTES } from './routes.ts';
import { TRIGGERS, runWatch, startScheduler, tick, type Trigger } from './run.ts';
import { getWatchRow, migratePlainNames, migrateTables, migrateV2 } from './store.ts';
import { deliverOpen, startSender } from './webhooks.ts';

registerMigration({ id: '130-watch-tables', up: (db) => migrateTables(db) });
registerMigration({ id: '131-watch-epoch-urls-unread', up: (db) => migrateV2(db) });
registerMigration({ id: '132-watch-plain-names', up: (db) => migratePlainNames(db) });

const unknownKeys = (p: Record<string, unknown>, allowed: string[]) =>
  Object.keys(p)
    .filter((k) => !allowed.includes(k))
    .map((k) => `unknown param ${JSON.stringify(k.slice(0, 40))} (allowed: ${allowed.join(', ') || 'none'})`);

const CHAIN_SCHEMA: JsonSchema = { description: 'chain id or name (1, ethereum, base, ...)', oneOf: [{ type: 'integer' }, { type: 'string' }] };

registerJob({
  type: 'watch:run',
  describe: 'Run one watchlist: its query at latest, diffed against the baseline; stores the run and its alerts and delivers them to its webhooks',
  normalize: (p) => ({ ...p, watchId: typeof p.watchId === 'string' && /^\d{1,9}$/.test(p.watchId) ? Number(p.watchId) : p.watchId }),
  // One queued or running run per watchlist, whatever triggered it.
  key: (p) => String(p.watchId),
  validate: (p) => [
    ...unknownKeys(p, ['watchId', 'trigger']),
    ...(Number.isSafeInteger(p.watchId) && p.watchId > 0 ? (getWatchRow(p.watchId) ? [] : [`no watchlist ${p.watchId}`]) : ['watchId must be a watchlist id']),
    ...(p.trigger === undefined || (TRIGGERS as readonly string[]).includes(p.trigger) ? [] : [`trigger must be one of ${TRIGGERS.join(', ')}`]),
  ],
  paramsSchema: {
    type: 'object',
    required: ['watchId'],
    additionalProperties: false,
    properties: { watchId: { type: 'integer', minimum: 1 }, trigger: { enum: [...TRIGGERS], default: 'manual' } },
  },
  run: async (p, ctx) => runWatch(p.watchId, { trigger: (p.trigger ?? 'manual') as Trigger, jobId: ctx.jobId, signal: ctx.signal, log: ctx.log, progress: ctx.progress }),
});

registerJob({
  type: 'watch:tick',
  describe:
    'One scheduler tick: submit a watch:run for each due watchlist (one per watchlist), discovery for chains where it is on and due, and deliveries left behind (the server’s watch:scheduler service does this every minute; submitted by hand it ticks once)',
  key: () => 'tick',
  validate: (p) => unknownKeys(p, []),
  paramsSchema: { type: 'object', additionalProperties: false, properties: {} },
  run: async (_p, ctx) => tick({ log: ctx.log }),
});

registerJob({
  type: 'watch:discover',
  describe:
    'Incremental discovery on one chain: newest verified contracts since the last run (Blockscout, or Sourcify where Blockscout cannot reach the chain), new children of known factories, the core fetch for what was queued (within an Etherscan budget), then a run of the chain’s watchlists when something was found',
  normalize: (p) => normalizeDiscoverParams(p),
  key: (p) => String(p.chainId),
  validate: (p) => validateDiscoverParams(p),
  paramsSchema: {
    type: 'object',
    required: ['chainId'],
    additionalProperties: false,
    properties: {
      chainId: CHAIN_SCHEMA,
      language: { enum: ['vyper', 'solidity'], description: 'one language (default: the chain’s discovery settings)' },
      languages: { type: 'array', items: { enum: ['vyper', 'solidity'] }, minItems: 1, maxItems: 2, description: 'the languages to list (default: the chain’s discovery settings); not with language' },
      maxPages: {
        type: 'integer',
        minimum: DISCOVERY_LIMITS.maxPages[0],
        maximum: DISCOVERY_LIMITS.maxPages[1],
        description: 'Blockscout pages per language (50 contracts each), or Sourcify pages (200 each, at most 5) where Sourcify lists the chain',
      },
      maxFactories: { type: 'integer', minimum: DISCOVERY_LIMITS.maxFactories[0], maximum: DISCOVERY_LIMITS.maxFactories[1], description: 'known factories rescanned for new children' },
      maxFetch: { type: 'integer', minimum: DISCOVERY_LIMITS.maxFetch[0], maximum: DISCOVERY_LIMITS.maxFetch[1], description: 'queued addresses fetched (about one Etherscan call each)' },
      maxEtherscanCalls: { type: 'integer', minimum: DISCOVERY_LIMITS.maxEtherscanCalls[0], maximum: DISCOVERY_LIMITS.maxEtherscanCalls[1], description: 'hard stop for this run' },
      runWatches: { type: 'boolean', description: 'run the enabled watchlists on this chain afterwards (default: the chain’s settings)' },
      trigger: { enum: ['schedule', 'manual', 'cli'] },
    },
  },
  run: async (p, ctx) => runDiscovery({ ...(p as DiscoverParams), chainId: parseChain(p.chainId) }, { signal: ctx.signal, log: ctx.log, progress: ctx.progress, jobId: ctx.jobId }),
});

registerJob({
  type: 'watch:deliver',
  describe: 'Send webhook deliveries that are waiting (left behind by a run that stopped before sending them)',
  key: () => 'open',
  validate: (p) => unknownKeys(p, []),
  paramsSchema: { type: 'object', additionalProperties: false, properties: {} },
  run: async (_p, ctx) => deliverOpen({ signal: ctx.signal, log: ctx.log }),
});

// The scheduler is a service, not a registerSchedule: a schedule's job waits for the job runner's one scheduled slot,
// which every feature's schedules share, so another feature's long scheduled job (a bytecode backfill takes minutes)
// would hold due watchlists back. The tick itself is a few queries and job submissions, done in the server process.
registerService({
  id: 'watch:scheduler',
  describe: 'every minute (BLAST_WATCH_TICK_MS) and at start: submits due watchlist runs and discovery, wakes the webhook sender, prunes old rows; BLAST_WATCH_SCHEDULER=off pauses it',
  start: (ctx) => startScheduler(ctx),
});

registerService({
  id: 'watch:sender',
  describe: 'sends webhook deliveries as runs queue them, a few at a time, so a slow receiver never holds a job slot',
  start: (ctx) => startSender(ctx),
});

registerRoutes(ROUTES);
registerCommands(COMMANDS);
