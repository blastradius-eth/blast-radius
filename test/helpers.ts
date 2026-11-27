/**
 * Test helpers. This module must not import anything from src/ statically: config.ts reads the environment when it
 * is first loaded, so the temp database and dummy keys have to be in place before any src module loads.
 *
 *   const env = prepareEnv({ features: 'demo' });   // temp DB, dummy keys, fixture features
 *   const { loaded } = await bootTest(env);          // loadFeatures() before openDb(), as every entry point does
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE_FEATURES = path.join(REPO, 'test', 'fixtures', 'features');

export type TestEnv = { dir: string; dbFile: string; cleanup: () => void };

/**
 * Every chain id in the registry (src/chains.ts chainIds(); test/rpc.test.ts checks they match). Listed here because
 * this module imports nothing from src/: config.ts reads RPC_URLS_<chainId> for each when it loads.
 */
export const REGISTRY_CHAIN_IDS = [1, 42161, 10, 8453, 137] as const;

/**
 * A throwaway data directory and database, dummy API keys (a stray network call fails instead of spending a shared
 * key's budget), no extra RPC URLs and no public RPC endpoints (BLAST_PUBLIC_RPC=off: a test that wants them builds
 * its own pool and mocks fetch), no HTTP tokens, and the fixture features unless told otherwise.
 */
export function prepareEnv(opts: { featuresDir?: string; features?: string; env?: Record<string, string> } = {}): TestEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-test-'));
  const dbFile = path.join(dir, 'test.sqlite');
  const set: Record<string, string> = {
    BLAST_DATA_DIR: dir,
    BLAST_DB: dbFile,
    ETHERSCAN_PRO_API_KEY: 'test-etherscan-key',
    ETHERSCAN_API_KEYS: 'test-free-key',
    INFURA_PROJECT_IDS: 'test-infura-id-1',
    RPC_URLS: '',
    ...Object.fromEntries(REGISTRY_CHAIN_IDS.map((id) => [`RPC_URLS_${id}`, ''])),
    BLAST_PUBLIC_RPC: 'off',
    BLAST_PUBLIC_RPC_AFTER_MS: '',
    BLOCKSCOUT_API_KEY: '',
    BLAST_BLOCKSCOUT_ROUTE: '',
    BLAST_BLOCKSCOUT_PRO_RPS: '',
    BLAST_BLOCKSCOUT_CREDIT_RESERVE: '',
    BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR: '',
    // Sourcify is keyless, so a stray call would reach sourcify.dev: fetch never consults it unless a test turns the
    // fallback on (and mocks fetch). Discovery and lookups are only ever called explicitly.
    BLAST_SOURCIFY_FALLBACK: 'off',
    BLAST_API_TOKEN: '',
    BLAST_ADMIN_TOKEN: '',
    BLAST_ALLOW_PUBLIC: '',
    BLAST_TRUST_PROXY: '',
    BLAST_ALLOWED_HOSTS: '',
    BLAST_RATE_LIMITS: '',
    BLAST_WEB_DIR: '',
    BLAST_FEATURES_DIR: opts.featuresDir ?? FIXTURE_FEATURES,
    BLAST_FEATURES: opts.features ?? '',
    ...opts.env,
  };
  for (const [k, v] of Object.entries(set)) process.env[k] = v;
  return { dir, dbFile, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Load features, then open the temp database (refusing to run if config resolved any other path). */
export async function bootTest(env: TestEnv) {
  const { DB_PATH } = await import('../src/config.ts');
  if (DB_PATH !== env.dbFile) throw new Error(`test database mismatch: ${DB_PATH} (src/config.ts was loaded before prepareEnv)`);
  const { loadFeatures } = await import('../src/core/features.ts');
  const loaded = await loadFeatures();
  const db = await import('../src/db/db.ts');
  const d = db.openDb(env.dbFile);
  return { loaded, db, d };
}

/** Insert a verified contract (and optionally its source files) into the temp index. */
export function seedContract(
  d: import('node:sqlite').DatabaseSync,
  row: { chain: number; address: string; name: string; language?: string; version?: string; sources?: string; code?: string; implementation?: string; proxyKind?: string; verified?: number; status?: string },
) {
  d.prepare(
    `INSERT OR REPLACE INTO contracts(chain_id, address, status, discovered_at, verified, name, language, compiler_version, sources_hash, code_hash, implementation, proxy_kind)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.chain,
    row.address,
    row.status ?? 'fetched',
    row.verified ?? 1,
    row.name,
    row.language ?? 'vyper',
    row.version ?? '0.3.0',
    row.sources ?? null,
    row.code ?? null,
    row.implementation ?? null,
    row.proxyKind ?? null,
  );
}

/**
 * Run the CLI in a child process with this test's environment (temp database, dummy keys, the same features), so a
 * test can read its stdout and stderr without touching the test runner's own stdout.
 */
export function runCliChild(args: string[], extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  delete childEnv.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'src', 'cli.ts'), ...args], {
    env: childEnv as NodeJS.ProcessEnv,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
