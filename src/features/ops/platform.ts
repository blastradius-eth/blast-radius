/**
 * The few core facts ops needs that the stable feature surface (docs/ARCHITECTURE.md section 12) does not list, read
 * in this one module. Each comes through a namespace import (which can never fail to link, unlike a named import of a
 * renamed export) and is feature-detected with a fallback, so a rename in the core degrades one doctor check or one
 * OpenAPI detail instead of failing the whole feature's load. test/ops-platform.test.ts pins that the core still
 * provides each of them, so a rename is caught by the tests rather than in production.
 *
 *   ROOT, DATA_DIR     src/config.ts         repo root (package.json: version and engines) and the data directory
 *   loadedFeatures()   src/core/features.ts  loaded and failed features (fallback: the owners seen in the registry)
 *   fetchJson()        src/util/async.ts     GET JSON from a fixed, well-known host (DefiLlama), as the ops brief
 *                                            allows (fallback: the same thing on globalThis.fetch). Blockscout goes
 *                                            through the core client, src/sources/blockscout.ts (stable surface)
 *   QUERY_LIMITS       src/server/routes-core.ts  the limits POST /api/query enforces, for the OpenAPI Query schema
 *                                            (fallback: this core's values)
 *
 * Everything else ops uses is on the stable surface (registry, db openDb/stmt/now, jobs, chains, sources, config's
 * config/redact, util/log) or plain SQLite: the database file is DatabaseSync.location() of openDb(), and applied
 * migrations come from the schema_migrations table that ARCHITECTURE section 5 documents.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as configModule from '../../config.ts';
import * as featuresModule from '../../core/features.ts';
import * as asyncModule from '../../util/async.ts';
import * as routesCoreModule from '../../server/routes-core.ts';
import { commands, conditions, disabledOwners, jobs, middlewares, migrations, ownerOf, resultEnrichers, routes, valuationAdapters } from '../../core/registry.ts';
import { openDb, stmt } from '../../db/db.ts';

/** A property of a module namespace, or undefined (never a link error). */
const prop = (ns: object, name: string): unknown => (ns as Record<string, unknown>)[name];

export type QueryLimits = {
  compiler: number;
  features: { items: number; length: number };
  inherits: { items: number; length: number };
  libraries: { items: number; file: number; version: number; lib: number };
};
/** This core's QUERY_LIMITS, for a core without the export. */
export const QUERY_LIMITS_FALLBACK: QueryLimits = Object.freeze({
  compiler: 200,
  features: { items: 20, length: 100 },
  inherits: { items: 20, length: 300 },
  libraries: { items: 10, file: 200, version: 100, lib: 100 },
}) as QueryLimits;

/** The limits POST /api/query enforces (the core's QUERY_LIMITS), so the published schema never refuses a query it takes. */
export function queryLimits(): QueryLimits {
  const v = prop(routesCoreModule, 'QUERY_LIMITS') as Partial<QueryLimits> | undefined;
  const ok =
    !!v &&
    typeof v.compiler === 'number' &&
    typeof v.features?.items === 'number' &&
    typeof v.features?.length === 'number' &&
    typeof v.inherits?.items === 'number' &&
    typeof v.inherits?.length === 'number' &&
    typeof v.libraries?.items === 'number';
  return ok ? (v as QueryLimits) : QUERY_LIMITS_FALLBACK;
}

/** The nearest directory at or above `from` whose package.json is blast-radius's, or null. */
export function findPackageRoot(from: string): string | null {
  let dir = path.resolve(from);
  for (;;) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))?.name === 'blast-radius') return dir;
    } catch {
      /* no package.json here */
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

let root: string | null = null;
/** The repository (or image) root: where package.json is. */
export function repoRoot(): string {
  if (root) return root;
  const fromCore = prop(configModule, 'ROOT');
  if (typeof fromCore === 'string' && fromCore) return (root = fromCore);
  // Fallback: walk up from this file to the blast-radius package.json (works from src/ and from a staging copy).
  return (root = findPackageRoot(path.dirname(fileURLToPath(import.meta.url))) ?? process.cwd());
}

/** <BLAST_DATA_DIR>, resolved: where exports go (the core's DATA_DIR when it has one). */
export function dataDir(): string {
  const fromCore = prop(configModule, 'DATA_DIR');
  return path.resolve(typeof fromCore === 'string' && fromCore ? fromCore : (process.env.BLAST_DATA_DIR ?? path.join(repoRoot(), 'data')));
}

/** The open database's file (null for an in-memory database). */
export function dbPath(): string | null {
  const loc = openDb().location();
  return loc ? loc : null;
}

/** Ids of the applied migrations, in order (the documented schema_migrations table). */
export function appliedMigrationIds(): string[] {
  try {
    return (stmt('SELECT id FROM schema_migrations ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  } catch {
    return [];
  }
}

export type FeatureState = { name: string; ok: boolean; error?: string };

/** Loaded and failed features, as GET /api/features lists them. */
export function featureStates(): FeatureState[] {
  const fn = prop(featuresModule, 'loadedFeatures');
  if (typeof fn === 'function') {
    try {
      const list = fn() as { name?: unknown; ok?: unknown; error?: unknown }[];
      if (Array.isArray(list))
        return list
          .filter((f) => f && typeof f.name === 'string')
          .map((f) => ({ name: f.name as string, ok: f.ok === true, ...(typeof f.error === 'string' ? { error: f.error } : {}) }));
    } catch {
      /* fall back to the registry */
    }
  }
  return featureStatesFromRegistry();
}

/** Fallback for featureStates(): every feature that owns a registration is loaded; disabled owners failed. */
export function featureStatesFromRegistry(): FeatureState[] {
  const owners = new Set<string>();
  for (const list of [routes(), middlewares(), commands(), conditions(), valuationAdapters(), resultEnrichers(), migrations(), jobs()] as object[][])
    for (const x of list) owners.add(ownerOf(x));
  const out: FeatureState[] = [...owners].filter((o) => o.startsWith('feature:')).map((o) => ({ name: o.slice('feature:'.length), ok: true }));
  for (const [o, reason] of disabledOwners()) if (o.startsWith('feature:')) out.push({ name: o.slice('feature:'.length), ok: false, error: reason });
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

type FetchJson = (url: string, init?: RequestInit & { timeoutMs?: number }) => Promise<{ status: number; body: any }>;

/** GET JSON from a fixed, well-known API host (never a URL that came from data: those go through safeFetch). */
export const fetchJson: FetchJson = (url, init = {}) => {
  const fn = prop(asyncModule, 'fetchJson');
  return typeof fn === 'function' ? (fn as FetchJson)(url, init) : plainFetchJson(url, init);
};

/** Fallback for fetchJson(): the same contract on globalThis.fetch (status, and the parsed body or its text). */
export async function plainFetchJson(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; body: any }> {
  const { timeoutMs, ...rest } = init;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs ?? 30_000);
  try {
    const r = await fetch(url, { ...rest, signal: ctl.signal });
    const text = await r.text();
    try {
      return { status: r.status, body: JSON.parse(text) };
    } catch {
      return { status: r.status, body: text };
    }
  } finally {
    clearTimeout(timer);
  }
}
