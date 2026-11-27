import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, redact } from '../config.ts';
import { log } from '../util/log.ts';
import { beginOwner, countOwned, disableOwner, disabledOwners, endOwner } from './registry.ts';

/**
 * Feature loading. A feature is a directory src/features/<name>/ with an index.ts whose top-level code calls the
 * register functions in src/core/registry.ts. loadFeatures():
 *   1. loads the core registrations first (core migrations, job types, middleware, routes, CLI commands), so a
 *      feature can never shadow or pre-empt them;
 *   2. imports every <dir>/<name>/index.ts in sorted name order, each attributed to owner 'feature:<name>'. A feature
 *      that builds on another lists it in <name>/manifest.json: {"dependsOn": ["other"]}. Dependencies load first,
 *      under their own name; a dependency that is missing, excluded by BLAST_FEATURES or failed fails the dependent
 *      too. A registration made from another feature's folder while a feature loads is refused (that is what an
 *      undeclared import of another feature's index.ts does);
 *   3. if a feature throws while loading, logs it loudly, removes everything it registered, and moves on;
 *   4. if the database is already open, applies the migrations the features just registered.
 * Idempotent: a feature file is imported at most once per process; later calls return the recorded outcome.
 *
 * Env: BLAST_FEATURES   comma list of feature names to load (default: all; "none" loads no feature)
 *      BLAST_FEATURES_DIR  directory to load from (default src/features; relative paths are from the repo root)
 * Call it before openDb() in every entry point: the CLI, the server, and test helpers.
 */

export type FeatureLoad = {
  name: string;
  file: string;
  ok: boolean;
  /** First line of the error (redacted) when the feature failed to load or was disabled later. */
  error?: string;
  ms: number;
  /** What it registered, by kind (empty when it failed). */
  registered: Record<string, number>;
  /** Features it declared in manifest.json (loaded before it). */
  dependsOn: string[];
};

const attempted = new Map<string, FeatureLoad>();
let coreLoaded: Promise<void> | null = null;
let serial: Promise<unknown> = Promise.resolve();

/** Import the core's own registration modules (idempotent). */
export function loadCore(): Promise<void> {
  coreLoaded ??= (async () => {
    await import('../db/migrations.ts');
    await import('./jobs.ts');
    await import('../server/security.ts');
    await import('../server/routes-core.ts');
    await import('../commands/core.ts');
  })();
  return coreLoaded;
}

export function featuresDir(): string {
  const d = process.env.BLAST_FEATURES_DIR?.trim();
  return d ? path.resolve(ROOT, d) : path.join(ROOT, 'src', 'features');
}

/** The BLAST_FEATURES allow-list: null when every feature may load. */
export function featureFilter(): Set<string> | null {
  const raw = process.env.BLAST_FEATURES?.trim();
  if (!raw) return null;
  if (raw.toLowerCase() === 'none') return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** A feature's manifest.json (optional): {"dependsOn": ["name", ...]}. Throws on a malformed file. */
function readManifest(dir: string, name: string): { dependsOn: string[] } {
  const file = path.join(dir, name, 'manifest.json');
  if (!fs.existsSync(file)) return { dependsOn: [] };
  let m: unknown;
  try {
    m = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${name}/manifest.json is not valid JSON: ${(e as Error).message}`);
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error(`${name}/manifest.json must be a JSON object`);
  const deps = (m as { dependsOn?: unknown }).dependsOn ?? [];
  if (!Array.isArray(deps) || deps.length > 16 || !deps.every((d) => typeof d === 'string' && NAME.test(d))) throw new Error(`${name}/manifest.json: dependsOn must be a list of feature names`);
  return { dependsOn: [...new Set(deps as string[])].filter((d) => d !== name) };
}

/**
 * The features directory as a path and as a file URL, each with a trailing separator, also through its real path
 * (ESM resolves symlinks in module URLs): what the registry's folder check looks for in stack frames.
 */
function rootsOf(dir: string): string[] {
  const out = new Set<string>();
  const abs = path.resolve(dir);
  let real = abs;
  try {
    real = fs.realpathSync(abs);
  } catch {
    /* not there (yet): the given path only */
  }
  for (const d of new Set([abs, real])) {
    const p = d + path.sep;
    out.add(p);
    out.add(p.split(path.sep).join('/'));
    out.add(pathToFileURL(d).href.replace(/\/?$/, '/'));
  }
  return [...out];
}

async function loadAll(opts: { dir?: string; only?: string[] | null }): Promise<FeatureLoad[]> {
  await loadCore();
  const dir = opts.dir ? path.resolve(ROOT, opts.dir) : featuresDir();
  const only = opts.only !== undefined ? (opts.only ? new Set(opts.only) : null) : featureFilter();
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(dir, { withFileTypes: true })
      // A symlink to a feature folder counts too (a staging or test directory that links features from elsewhere).
      .filter((d) => (d.isDirectory() || (d.isSymbolicLink() && isDir(path.join(dir, d.name)))) && NAME.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.error(`features: cannot read ${dir}: ${redact(e instanceof Error ? e.message : e)}`);
  }
  if (only) for (const n of only) if (!names.includes(n)) log.warn(`features: BLAST_FEATURES names "${n.slice(0, 64)}", but ${dir} has no such feature`);
  const roots = rootsOf(dir);

  const out: FeatureLoad[] = [];
  const visiting = new Set<string>();
  const results = new Map<string, FeatureLoad | null>(); // null: no index.ts (skipped)

  const failed = (name: string, file: string, error: string, dependsOn: string[]): FeatureLoad => {
    log.error(`FEATURE "${name}" FAILED TO LOAD and is skipped: ${error}`);
    disableOwner(`feature:${name}`, error);
    return { name, file, ok: false, error: error.slice(0, 500), ms: 0, registered: {}, dependsOn };
  };

  const load = async (name: string): Promise<FeatureLoad | null> => {
    if (results.has(name)) return results.get(name)!;
    const file = path.join(dir, name, 'index.ts');
    const prev = attempted.get(file);
    if (prev) {
      results.set(name, prev);
      return prev;
    }
    if (!fs.existsSync(file)) {
      log.warn(`features: ${path.join(dir, name)} has no index.ts; skipped`);
      results.set(name, null);
      return null;
    }
    let rec: FeatureLoad;
    let deps: string[] = [];
    try {
      deps = readManifest(dir, name).dependsOn;
    } catch (e) {
      rec = failed(name, file, redact((e as Error).message), []);
      attempted.set(file, rec);
      results.set(name, rec);
      return rec;
    }
    visiting.add(name);
    let depError: string | null = null;
    for (const d of deps) {
      if (visiting.has(d)) depError = `depends on "${d}", which depends back on it (a cycle)`;
      else if (!names.includes(d)) depError = `depends on "${d}", which ${dir} does not have`;
      else if (only && !only.has(d)) depError = `depends on "${d}", which BLAST_FEATURES does not enable`;
      else {
        const r = await load(d);
        if (!r) depError = `depends on "${d}", which has no index.ts`;
        else if (!r.ok) depError = `depends on "${d}", which failed to load`;
      }
      if (depError) break;
    }
    visiting.delete(name);
    if (results.has(name)) return results.get(name)!; // reached again through a cycle
    if (depError) {
      rec = failed(name, file, depError, deps);
    } else {
      const owner = `feature:${name}`;
      const t0 = Date.now();
      beginOwner(owner, { folder: name, roots });
      try {
        await import(pathToFileURL(file).href);
        rec = { name, file, ok: true, ms: Date.now() - t0, registered: countOwned(owner), dependsOn: deps };
      } catch (e) {
        const msg = redact(e instanceof Error ? (e.stack ?? e.message) : e);
        const removed = disableOwner(owner, msg.split('\n')[0]);
        log.error(`FEATURE "${name}" FAILED TO LOAD and is skipped; ${removed} registration(s) rolled back.\n${msg}`);
        rec = { name, file, ok: false, error: msg.split('\n')[0].slice(0, 500), ms: Date.now() - t0, registered: {}, dependsOn: deps };
      } finally {
        endOwner();
      }
    }
    attempted.set(file, rec);
    results.set(name, rec);
    return rec;
  };

  for (const name of names) {
    if (only && !only.has(name)) continue;
    await load(name);
  }
  // Report in sorted name order (dependencies may have loaded earlier than their name sorts).
  for (const name of names) {
    if (only && !only.has(name)) continue;
    const r = results.get(name);
    if (r) out.push(r);
  }

  // Features loaded after the database was opened: apply their migrations now.
  const { isDbOpen } = await import('../db/db.ts');
  if (isDbOpen()) {
    const { runMigrations } = await import('../db/migrations.ts');
    runMigrations();
  }
  return out;
}

/** Load the core registrations, then every enabled feature. Concurrent calls run one after another. */
export function loadFeatures(opts: { dir?: string; only?: string[] | null } = {}): Promise<FeatureLoad[]> {
  const run = () => loadAll(opts);
  const p = serial.then(run, run);
  serial = p.catch(() => undefined);
  return p;
}

/** Every feature this process tried to load, with its outcome (a feature disabled later by a failed migration shows ok: false). */
export function loadedFeatures(): FeatureLoad[] {
  const off = disabledOwners();
  return [...attempted.values()].map((f) => {
    const why = off.get(`feature:${f.name}`);
    return why && f.ok ? { ...f, ok: false, error: why.slice(0, 500), registered: {} } : f;
  });
}

/** The feature whose folder a stack trace runs through (innermost frame first), or null: for crash reports. */
export function featureInStack(stack: string | undefined): string | null {
  if (!stack) return null;
  const roots = rootsOf(featuresDir());
  for (const line of stack.split('\n')) {
    for (const root of roots) {
      const i = line.indexOf(root);
      if (i < 0) continue;
      const m = line.slice(i + root.length).match(/^([^/\\:]+)[/\\]/);
      if (m) return decodeURIComponent(m[1]);
    }
  }
  return null;
}
