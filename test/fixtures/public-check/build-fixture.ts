/**
 * The public check's fixture index for tests that need one: a seeded database (seed.ts) and the data file
 * `public-check build` makes from it, both in child processes, as the operator runs them. Imports nothing from src/.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { REPO } from '../../helpers.ts';

export const COMMIT = '0123456789abcdef0123456789abcdef01234567';
export const TAG = 'v9.9.9-test';
export const FEATURES_DIR = path.join(REPO, 'src', 'features');
export const CLI = path.join(REPO, 'src', 'cli.ts');

/** The environment of a child: this test's (temp paths, dummy keys), the real features, nothing that calls out. */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    ...process.env,
    BLAST_FEATURES_DIR: FEATURES_DIR,
    BLAST_FEATURES: 'public-check',
    BLAST_PUBLIC_RPC: 'off',
    BLAST_SOURCIFY: 'off',
    BLAST_SOURCIFY_FALLBACK: 'off',
    ...extra,
  };
  delete env.NODE_TEST_CONTEXT;
  return env as NodeJS.ProcessEnv;
}

/** Run node with `args` in a child (stdout and stderr captured). */
export function node(args: string[], env: NodeJS.ProcessEnv, timeout = 120_000) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: REPO, env, encoding: 'utf8', timeout });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Seed a database at `db` (the app's schema, then seed.ts's rows). */
export function seedDb(db: string): void {
  const r = node([path.join(REPO, 'test', 'fixtures', 'public-check', 'seed.ts'), db], childEnv({ BLAST_DB: db }));
  if (r.status !== 0) throw new Error(`seeding failed: ${r.stderr}`);
}

/**
 * Move every contract read of `db` by the same amount, so that its newest one is at `newest` (unix seconds): the seed's
 * reads are fixed in November 2026, and the build refuses an index whose newest read is more than 7 days older than its
 * copy (src/features/public-check/build.ts, step 5).
 */
export function shiftReads(db: string, newest: number): void {
  const d = new DatabaseSync(db);
  try {
    const { last } = d.prepare('SELECT MAX(fetched_at) AS last FROM contracts').get() as { last: number };
    d.prepare('UPDATE contracts SET fetched_at = fetched_at + ? WHERE fetched_at IS NOT NULL').run(newest - last);
  } finally {
    d.close();
  }
}

/**
 * Build the index of `db` into `out` with the CLI; returns the data file's path and the build summary. allowStale
 * (default true) passes --allow-stale: the seed's reads are fixed in time, so they age past 7 days.
 */
export function buildIndexFile(db: string, out: string, opts: { commit?: string | null; tag?: string | null; allowStale?: boolean; env?: Record<string, string> } = {}) {
  const args = [CLI, 'public-check', 'build', '--db', db, '--out', out, '--json'];
  const commit = opts.commit === undefined ? COMMIT : opts.commit;
  const tag = opts.tag === undefined ? TAG : opts.tag;
  if (commit) args.push('--commit', commit);
  if (tag) args.push('--tag', tag);
  if (opts.allowStale !== false) args.push('--allow-stale');
  const r = node(args, childEnv({ BLAST_DB: path.join(out, 'never-opened.sqlite'), ...opts.env }));
  if (r.status !== 0) throw new Error(`the build failed: ${r.stderr}`);
  return { file: path.join(out, 'public-check-index.json'), summary: JSON.parse(r.stdout), stderr: r.stderr };
}

/** A seeded database and its index, in `dir`. */
export function fixtureIndex(dir: string, opts: { commit?: string | null; tag?: string | null } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'live.sqlite');
  if (!fs.existsSync(db)) seedDb(db);
  return { db, ...buildIndexFile(db, path.join(dir, 'index'), opts) };
}
