/**
 * ops and the core: what ops reads beyond the stable feature surface (docs/ARCHITECTURE.md section 12) goes through
 * src/features/ops/platform.ts, with namespace imports and fallbacks. These tests pin that the core still provides
 * each fact (so a rename fails here, not in production), that the fallbacks give the same answers, and that no other
 * ops module imports anything outside the stable surface.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO, bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'ops', featuresDir });
after(env.cleanup);
await bootTest(env);

const platform = await import('../src/features/ops/platform.ts');

test('the core still provides what platform.ts reads, and platform.ts reads it right', async () => {
  const config = await import('../src/config.ts');
  const features = await import('../src/core/features.ts');
  const asyncUtil = await import('../src/util/async.ts');
  const migrations = await import('../src/db/migrations.ts');
  const db = await import('../src/db/db.ts');
  assert.equal(typeof config.ROOT, 'string', 'config.ts ROOT');
  assert.equal(typeof config.DATA_DIR, 'string', 'config.ts DATA_DIR');
  assert.equal(typeof features.loadedFeatures, 'function', 'core/features.ts loadedFeatures');
  assert.equal(typeof asyncUtil.fetchJson, 'function', 'util/async.ts fetchJson');
  const routesCore = await import('../src/server/routes-core.ts');
  assert.equal(typeof routesCore.QUERY_LIMITS, 'object', 'server/routes-core.ts QUERY_LIMITS');
  assert.deepEqual(platform.queryLimits(), routesCore.QUERY_LIMITS, 'the limits the sanitizer enforces');
  assert.deepEqual(platform.QUERY_LIMITS_FALLBACK, routesCore.QUERY_LIMITS, 'the fallback is this core’s');

  assert.equal(platform.repoRoot(), config.ROOT);
  assert.equal(platform.dataDir(), path.resolve(config.DATA_DIR));
  assert.equal(platform.dataDir(), path.resolve(env.dir));
  assert.equal(platform.dbPath(), db.dbFile(), 'DatabaseSync.location() is the core dbFile()');
  assert.equal(platform.dbPath(), fs.realpathSync(env.dbFile), 'SQLite reports the real path');
  assert.deepEqual(
    platform.appliedMigrationIds(),
    migrations.appliedMigrations().map((m) => m.id),
    'the documented schema_migrations table',
  );
  assert.deepEqual(
    platform.featureStates(),
    features.loadedFeatures().map((f) => ({ name: f.name, ok: f.ok, ...(f.error ? { error: f.error } : {}) })),
  );
});

test('the fallbacks give the same answers as the core', async () => {
  assert.equal(platform.findPackageRoot(fileURLToPath(new URL('../src/features/ops', import.meta.url))), REPO, 'found from the feature folder, in src/ or wip/');
  assert.equal(platform.findPackageRoot(path.parse(REPO).root), null);
  assert.deepEqual(
    platform.featureStatesFromRegistry().map((f) => [f.name, f.ok]),
    platform.featureStates().map((f) => [f.name, f.ok]),
    'loaded features as the registry sees them',
  );
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    seen.push(String(url));
    return String(url).endsWith('/json') ? new Response('{"a":1}', { status: 200 }) : new Response('<html>no</html>', { status: 503 });
  }) as typeof fetch;
  try {
    assert.deepEqual(await platform.plainFetchJson('https://coins.llama.fi/json'), { status: 200, body: { a: 1 } });
    assert.deepEqual(await platform.plainFetchJson('https://coins.llama.fi/html', { timeoutMs: 1000 }), { status: 503, body: '<html>no</html>' });
    assert.deepEqual(await platform.fetchJson('https://coins.llama.fi/json'), { status: 200, body: { a: 1 } }, 'the core fetchJson, same contract');
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(seen.length, 3);
});

/** What docs/ARCHITECTURE.md section 12 lists as stable for features (plus safe-fetch, which the brief prescribes). */
const STABLE: Record<string, string[] | '*'> = {
  'core/registry.ts': '*',
  'db/db.ts': ['stmt', 'tx', 'openDb', 'kvGet', 'kvSet', 'getBlob', 'putBlob', 'getContract', 'enqueue', 'now', 'sha256'],
  'db/migrations.ts': ['addColumnIfMissing', 'runMigrations'],
  'core/jobs.ts': ['startJob', 'submitJob', 'getJob', 'listJobs', 'cancelJob', 'waitForJob', 'jobEvents'],
  'query/engine.ts': ['runQuery', 'validateQuery', 'toCsv', 'csvCell', 'readCommitment'],
  'query/regex.ts': ['scanSources', 'scanNames'],
  'chains.ts': ['getChain', 'parseChain', 'parseChains', 'chainIds', 'chainLabel', 'DEFAULT_CHAIN'],
  'sources/etherscan.ts': ['etherscan'],
  'sources/rpc.ts': ['rpc'],
  'sources/prices.ts': ['getPrices'],
  'sources/blockscout.ts': ['blockscoutGet', 'blockscoutMetadataGet', 'blockscoutRoute', 'blockscoutStatus', 'blockscoutKeySet', 'BlockscoutError', 'hostParkedFor', 'io', 'METADATA_URL', 'resetBlockscoutState'],
  // The Sourcify client's read side (section 12); never sourcifyVerifySimilar / sourcifyVerification from ops.
  'sources/sourcify.ts': [
    'sourcifyContract',
    'cachedSourcifyContract',
    'sourcifyCheckedAt',
    'cachedSourcifyAllChains',
    'sourcifyAllChains',
    'sourcifyList',
    'sourcifyStatus',
    'sourcifyCheck',
    'sourcifyEnabled',
    'sourcifySupports',
    'sourcifyRepoUrl',
    'SourcifyError',
  ],
  'config.ts': ['redact', 'errText', 'config'],
  'util/term.ts': ['termLine', 'termText', 'termJson'],
  'util/log.ts': ['log'],
  'util/safe-fetch.ts': ['safeFetch', 'SafeFetchError', 'isPublicIp'],
};
/** platform.ts alone may read these modules, through namespace imports (feature-detected). */
const NAMESPACE_ONLY = ['config.ts', 'core/features.ts', 'util/async.ts', 'server/routes-core.ts'];

test('ops imports only the stable core surface (platform.ts feature-detects the rest)', () => {
  const dir = fileURLToPath(new URL('../src/features/ops/', import.meta.url));
  const problems: string[] = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const m of src.matchAll(/^import\s+(type\s+)?([\s\S]*?)\s+from\s+'([^']+)';/gm)) {
      const [, typeOnly, what, from] = m;
      if (!from.startsWith('../../')) continue; // node: built-ins and the feature's own modules
      const mod = from.slice('../../'.length);
      if (typeOnly) continue; // erased: no runtime link
      const ns = what.match(/^\*\s+as\s+\w+$/);
      if (ns) {
        if (mod === 'core/registry.ts' || (file === 'platform.ts' && NAMESPACE_ONLY.includes(mod))) continue;
        problems.push(`${file}: namespace import of ${mod}`);
        continue;
      }
      const allowed = STABLE[mod];
      if (!allowed) {
        problems.push(`${file}: imports ${mod}, which is not on the stable surface`);
        continue;
      }
      if (allowed === '*') continue;
      const names = what
        .replace(/^\{|\}$/g, '')
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x && !x.startsWith('type '))
        .map((x) => x.split(/\s+as\s+/)[0]);
      for (const n of names) if (!allowed.includes(n)) problems.push(`${file}: imports ${n} from ${mod}, which is not on the stable surface`);
    }
  }
  assert.deepEqual(problems, []);
});
