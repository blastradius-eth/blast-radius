import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as reg from '../src/core/registry.ts';

// Only registry.ts is loaded here (it has no runtime imports), so the registry starts empty.

const noop = () => {};
const handler = (ctx: reg.Ctx) => ctx.send(200, {});

test('duplicates throw, for every kind', () => {
  reg.registerRoutes([{ method: 'GET', path: /^\/api\/x$/, handler }]);
  assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/x$/, handler }), /duplicate route GET/);
  reg.registerRoutes({ method: 'POST', path: /^\/api\/x$/, handler }); // another method is another route

  reg.registerMiddleware({ id: 'm1', order: 1, handle: () => true });
  assert.throws(() => reg.registerMiddleware({ id: 'm1', order: 2, handle: () => true }), /duplicate middleware m1/);

  reg.registerCommands([{ name: 'thing', summary: 's', run: async () => {} }]);
  assert.throws(() => reg.registerCommands([{ name: 'thing', summary: 's', run: async () => {} }]), /duplicate command "thing"/);
  reg.registerCommands([{ name: 'thing add', summary: 's', run: async () => {} }]);

  reg.registerCondition({ key: 'ownerIs', label: 'owner', active: () => false, filter: (r) => r });
  assert.throws(() => reg.registerCondition({ key: 'ownerIs', label: 'owner 2', active: () => false, seed: () => [] }), /duplicate condition "ownerIs"/);

  reg.registerValuationAdapter({ id: 'lp', value: async () => new Map() });
  assert.throws(() => reg.registerValuationAdapter({ id: 'lp', value: async () => new Map() }), /duplicate valuation adapter "lp"/);

  reg.registerResultEnricher({ id: 'owners', enrich: async () => {} });
  assert.throws(() => reg.registerResultEnricher({ id: 'owners', enrich: async () => {} }), /duplicate result enricher "owners"/);

  reg.registerCodeAnalyzer({ id: 'sel', analyze: noop });
  assert.throws(() => reg.registerCodeAnalyzer({ id: 'sel', analyze: noop }), /duplicate code analyzer "sel"/);

  reg.registerSourceAnalyzer({ id: 'pragma', analyze: noop });
  assert.throws(() => reg.registerSourceAnalyzer({ id: 'pragma', analyze: noop }), /duplicate source analyzer "pragma"/);

  reg.registerMigration({ id: '050-core-thing', up: noop });
  assert.throws(() => reg.registerMigration({ id: '050-core-thing', up: noop }), /duplicate migration "050-core-thing"/);

  reg.registerJob({ type: 'reindex', describe: 'd', run: async () => null });
  assert.throws(() => reg.registerJob({ type: 'reindex', describe: 'd', run: async () => null }), /duplicate job type "reindex"/);

  assert.equal(reg.routes().length, 2);
  assert.equal(reg.commands().length, 2);
});

test('registrations are validated up front', () => {
  assert.throws(() => reg.registerRoutes({ method: 'GET', path: /\/api\/y/, handler }), /anchored/);
  assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/y$/g, handler }), /g and y flags/);
  assert.throws(() => reg.registerRoutes({ method: 'FETCH' as 'GET', path: /^\/api\/y$/, handler }), /method/);
  assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/api\/y$/, handler, rateLimit: 0 }), /rateLimit/);
  assert.throws(() => reg.registerCommands({ name: 'Bad Name', summary: 's', run: async () => {} }), /lower-case/);
  assert.throws(() => reg.registerCommands({ name: 'ok', summary: 's', options: { help: { type: 'boolean' } }, run: async () => {} }), /reserved/);
  assert.throws(() => reg.registerCondition({ key: 'compiler', label: 'x', active: () => false, filter: (r) => r }), /core query field/);
  assert.throws(() => reg.registerCondition({ key: 'nothing', label: 'x', active: () => false }), /seed\(\) or filter\(\)/);
  assert.throws(() => reg.registerMigration({ id: 'no-number', up: noop }), /migration id/);
  assert.throws(() => reg.registerMigration({ id: '150-core-too-high', up: noop }), /core migration ids are 000-099/);
  assert.throws(() => reg.registerJob({ type: 'Bad Type', describe: 'd', run: async () => null }), /job type/);
});

test('feature registrations: owner attribution, /api-only routes, middleware order >= 100, migration ids >= 100, rollback', () => {
  reg.beginOwner('feature:alpha');
  try {
    assert.throws(() => reg.registerRoutes({ method: 'GET', path: /^\/admin$/, handler }), /must live under \/api\//);
    assert.throws(() => reg.registerMiddleware({ id: 'early', order: 5, handle: () => true }), /order >= 100/);
    assert.throws(() => reg.registerMigration({ id: '099-sneaky', up: noop }), /start at 100/);
    reg.registerRoutes({ method: 'GET', path: /^\/api\/alpha$/, handler });
    reg.registerMigration({ id: '120-alpha-tables', up: noop });
    reg.registerJob({ type: 'alpha:sync', describe: 'd', run: async () => null });
  } finally {
    reg.endOwner();
  }
  // Stored wrapped (pinned to /api/alpha), so it can never match outside the feature's namespace.
  const route = reg.routes().find((r) => r.path.test('/api/alpha'))!;
  assert.equal(reg.ownerOf(route), 'feature:alpha');
  assert.equal(route.path.source, '^(?=\\/api\\/alpha(?:\\/|$))(?:\\/api\\/alpha)$');
  assert.deepEqual(reg.countOwned('feature:alpha'), { routes: 1, migrations: 1, jobs: 1 });
  // core routes come first in dispatch order, whatever the registration order
  reg.registerRoutes({ method: 'GET', path: /^\/api\/late-core$/, handler });
  assert.equal(reg.ownerOf(reg.routes().at(-1)!), 'feature:alpha');
  // migrations sort by id
  assert.deepEqual(
    reg.migrations().map((m) => m.id),
    ['050-core-thing', '120-alpha-tables'],
  );

  assert.equal(reg.disableOwner('feature:alpha', 'test'), 3);
  assert.deepEqual(reg.countOwned('feature:alpha'), {});
  assert.equal(reg.disabledOwners().get('feature:alpha'), 'test');
  reg.beginOwner('feature:alpha');
  try {
    assert.throws(() => reg.registerJob({ type: 'alpha:again', describe: 'd', run: async () => null }), /disabled/);
  } finally {
    reg.endOwner();
  }
  assert.equal(reg.disableOwner('core', 'never'), 0, 'the core cannot be removed');
});

test('getters return copies; httpError carries a status', () => {
  const list = reg.routes();
  list.length = 0;
  assert.ok(reg.routes().length > 0);
  const e = reg.httpError(418, 'teapot');
  assert.equal(e.status, 418);
  assert.equal(e.message, 'teapot');
  assert.ok(reg.CORE_QUERY_KEYS.includes('sameCodeAs'));
  assert.match(reg.CANDIDATE_COLUMNS, /^chain_id, address, /);
});

test('health checks (registerHealthCheck): one per id, validated, namespaced per feature, removed with their feature', () => {
  const ok = () => ({ status: 'ok' as const, detail: 'fine' });
  reg.registerHealthCheck({ id: 'core-check', label: 'Core check', check: ok });
  assert.throws(() => reg.registerHealthCheck({ id: 'core-check', label: 'Again', check: ok }), /duplicate health check "core-check" \(already registered by core\)/);
  assert.throws(() => reg.registerHealthCheck({ id: 'bad id', label: 'x', check: ok }), /health check needs an id/);
  assert.throws(() => reg.registerHealthCheck({ id: 'no-label', label: ' ', check: ok }), /needs a label of 1-60 characters/);
  assert.throws(() => reg.registerHealthCheck({ id: 'long-label', label: 'x'.repeat(61), check: ok }), /needs a label of 1-60 characters/);
  assert.throws(() => reg.registerHealthCheck({ id: 'no-fn', label: 'x', check: 'ok' as never }), /needs a check function/);
  reg.beginOwner('feature:gamma');
  try {
    // a feature's ids live under its own name: never the doctor's own (env, rpc:1, ...) or another feature's
    for (const id of ['env', 'rpc:1', 'beta:x', 'gamma', 'gamma:', 'gammas:x'])
      assert.throws(() => reg.registerHealthCheck({ id, label: 'x', check: ok }), /a feature's health check ids are "gamma:<name>"/, id);
    reg.registerHealthCheck({ id: 'gamma:tool', label: 'Gamma tool', check: async () => ({ status: 'warn', detail: 'slow' }) });
    reg.registerHealthCheck({ id: 'gamma:disk', label: 'Gamma disk', check: ok });
  } finally {
    reg.endOwner();
  }
  assert.deepEqual(
    reg.healthChecks().map((h) => [h.id, reg.ownerOf(h)]),
    [
      ['core-check', 'core'],
      ['gamma:tool', 'feature:gamma'],
      ['gamma:disk', 'feature:gamma'],
    ],
    'in registration order',
  );
  const list = reg.healthChecks();
  list.length = 0;
  assert.equal(reg.healthChecks().length, 3, 'the getter returns a copy');
  assert.deepEqual(reg.countOwned('feature:gamma'), { healthChecks: 2 });
  assert.equal(reg.disableOwner('feature:gamma', 'test'), 2);
  assert.deepEqual(
    reg.healthChecks().map((h) => h.id),
    ['core-check'],
  );
});
