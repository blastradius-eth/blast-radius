/**
 * cases: coordinated disclosure, target by target.
 *
 * Turns a ranked, hash-committed list (a query result) into a case that is worked target by target: who was
 * contacted, who acknowledged, who mitigated and how, with an append-only, hash-chained log that can be published
 * once the embargo ends. See docs/features/cases.md.
 *
 * Registers: migrations 110-113 (tables cases, cases_sources, cases_targets, cases_log), routes under /api/cases,
 * the cases:revalue job and the `cases ...` CLI commands. Everything is registered here, at module top level.
 */
import { registerCommands, registerJob, registerMigration, registerRoutes } from '../../core/registry.ts';
import { COMMANDS } from './commands.ts';
import { MIGRATIONS } from './model.ts';
import { normalizeRevalueParams, revalueCase, validateRevalueParams } from './revalue.ts';
import { ROUTES } from './routes.ts';

for (const m of MIGRATIONS) registerMigration(m);

registerRoutes(ROUTES);

registerJob({
  type: 'cases:revalue',
  describe: "Value a case's targets now (or at a block), store the latest values and flag funds-moved candidates (value down >90% since open)",
  normalize: normalizeRevalueParams,
  key: (p) => String(p.caseId),
  validate: validateRevalueParams,
  paramsSchema: {
    type: 'object',
    required: ['caseId'],
    additionalProperties: false,
    properties: {
      caseId: { type: 'string', pattern: '^case_[a-z2-7]{16}$' },
      block: { oneOf: [{ const: 'latest' }, { type: 'integer', minimum: 0 }], default: 'latest', description: 'a block number needs a single-chain case' },
    },
  },
  run: (p, ctx) => revalueCase(p.caseId, p.block, { signal: ctx.signal, progress: ctx.progress, log: ctx.log }),
});

registerCommands(COMMANDS);
