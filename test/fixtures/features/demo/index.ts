/**
 * Fixture feature for the plugin tests: registers one of each extension type, each with an effect a test can see.
 * Loaded by tests through BLAST_FEATURES_DIR=test/fixtures/features (never by the app).
 */
import {
  CANDIDATE_COLUMNS,
  registerCodeAnalyzer,
  registerCommands,
  registerCondition,
  registerJob,
  registerMiddleware,
  registerMigration,
  registerResultEnricher,
  registerRoutes,
  registerSourceAnalyzer,
  registerValuationAdapter,
  type AssetOut,
  type CandidateRow,
} from '../../../../src/core/registry.ts';
import { stmt } from '../../../../src/db/db.ts';

/** A token the demo adapter "finds" in every contract, and one the core already counts (WETH on Ethereum). */
export const DEMO_TOKEN = '0x00000000000000000000000000000000000de770';
export const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

registerMigration({
  id: '100-demo-seen',
  up: (db) => db.exec('CREATE TABLE IF NOT EXISTS demo_seen (chain_id INTEGER NOT NULL, address TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, PRIMARY KEY (chain_id, address, kind)) WITHOUT ROWID'),
});

registerCodeAnalyzer({
  id: 'demo-code',
  analyze: ({ chainId, address, code, codeHash }) => {
    stmt('INSERT OR REPLACE INTO demo_seen(chain_id, address, kind, detail) VALUES (?, ?, ?, ?)').run(chainId, address, 'code', `${codeHash ?? 'none'}:${code.length}`);
  },
});

registerSourceAnalyzer({
  id: 'demo-source',
  analyze: ({ chainId, address, files, language, analysis }) => {
    stmt('INSERT OR REPLACE INTO demo_seen(chain_id, address, kind, detail) VALUES (?, ?, ?, ?)').run(chainId, address, 'source', `${language}:${files.length}:${analysis.features.length}`);
  },
});

/** demoPrefix: contracts whose name starts with the prefix. Seeds on its own; narrows when a core condition is present. */
registerCondition({
  key: 'demoPrefix',
  label: 'demo name prefix',
  sanitize: (body) => ({ demoPrefix: typeof body.demoPrefix === 'string' ? body.demoPrefix.trim().slice(0, 40) : undefined }),
  validate: (q) => (/^[A-Za-z]+$/.test(q.demoPrefix) ? [] : ['demoPrefix: letters only']),
  active: (q) => typeof q.demoPrefix === 'string' && q.demoPrefix.length > 0,
  seed: (q, ctx) => {
    const rows = stmt(`SELECT ${CANDIDATE_COLUMNS} FROM contracts WHERE chain_id = ? AND verified = 1 AND name LIKE ?`).all(ctx.chainId, `${q.demoPrefix}%`) as CandidateRow[];
    for (const r of rows) ctx.evidence.set(r.address, [...(ctx.evidence.get(r.address) ?? []), `seeded: name starts with ${q.demoPrefix}`]);
    return rows;
  },
  filter: (rows, q, ctx) => {
    const kept = rows.filter((r) => (r.name ?? '').startsWith(q.demoPrefix));
    for (const r of kept) ctx.evidence.set(r.address, [...(ctx.evidence.get(r.address) ?? []), `filtered: name starts with ${q.demoPrefix}`]);
    return kept;
  },
});

/** demoNot: filter-only (cannot start a search): drops one address. */
registerCondition({
  key: 'demoNot',
  label: 'demo exclusion',
  sanitize: (body) => ({ demoNot: typeof body.demoNot === 'string' ? body.demoNot.toLowerCase() : undefined }),
  active: (q) => typeof q.demoNot === 'string',
  filter: (rows, q) => rows.filter((r) => r.address !== q.demoNot),
});

registerValuationAdapter({
  id: 'demo-lp',
  value: async (_chainId, addresses, block, ctx) => {
    const out = new Map<string, AssetOut[]>();
    for (const a of addresses) {
      const assets: AssetOut[] = [{ symbol: 'DEMO-LP', amount: 2, usd: 1_000 + (ctx.timestamp % 10), token: DEMO_TOKEN }];
      // Already counted by the core: the core must drop it even if an adapter forgets to.
      assets.push({ symbol: 'WETH', amount: 1, usd: 999_999, token: WETH });
      if (block > 0) out.set(a, assets);
    }
    return out;
  },
});

registerResultEnricher({
  id: 'demo',
  enrich: async (rows, ctx) => {
    for (const r of rows) r.extras.demo = { rank: r.rank, label: ctx.query.label ?? null };
  },
});

registerRoutes([
  {
    method: 'GET',
    path: /^\/api\/demo\/ping$/,
    handler: (ctx) => ctx.send(200, { pong: true, via: ctx.auth.via, stamped: ctx.state['demo:stamp'] ?? null }),
  },
  {
    method: 'POST',
    path: /^\/api\/demo\/echo$/,
    rateLimit: 3,
    handler: async (ctx) => ctx.send(200, { echo: await ctx.body() }),
  },
]);

registerMiddleware({
  id: 'demo:stamp',
  order: 100,
  handle: (ctx) => {
    if (ctx.url.pathname.startsWith('/api/demo/')) {
      ctx.state['demo:stamp'] = 'yes';
      ctx.res.setHeader('x-demo', '1');
    }
    return true;
  },
});

/** What `demo hello` said (kept here instead of stdout, which belongs to the test runner). */
export const said: string[] = [];

registerCommands([
  {
    name: 'demo hello',
    summary: 'say hello (fixture)',
    options: { loud: { type: 'boolean', describe: 'shout' } },
    run: async ({ values, positionals }) => {
      said.push(`${values.loud ? 'HELLO' : 'hello'} ${positionals.join(' ')}`);
    },
  },
]);

registerJob({
  type: 'demo:count',
  describe: 'count to n (fixture)',
  validate: (p) => (Number.isInteger(p.n) && p.n >= 0 && p.n <= 1000 ? [] : ['n must be a whole number from 0 to 1000']),
  run: async (p, ctx) => {
    for (let i = 1; i <= p.n; i++) ctx.progress(i, p.n, `at ${i}`);
    ctx.log(`counted to ${p.n}`);
    return { counted: p.n };
  },
});
