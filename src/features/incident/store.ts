import { randomBytes } from 'node:crypto';
import { getJob } from '../../core/jobs.ts';
import type { Migration } from '../../core/registry.ts';
import { now, stmt } from '../../db/db.ts';
import type { readDeploymentSnapshot } from './code.ts';
import type { IncidentExposure } from './exposure.ts';
import type { ManagedDeployment } from './inventory.ts';

export const MIGRATION: Migration = {
  id: '180-incident-reviews',
  up: (db) => db.exec(`
    CREATE TABLE IF NOT EXISTS incident_reviews (
      id TEXT PRIMARY KEY,
      job_id TEXT,
      created_at INTEGER NOT NULL,
      seed TEXT NOT NULL,
      inventory TEXT NOT NULL,
      result TEXT NOT NULL,
      snapshot TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS incident_annotations (
      review_id TEXT NOT NULL REFERENCES incident_reviews(id) ON DELETE CASCADE,
      chain_id INTEGER NOT NULL,
      address TEXT NOT NULL,
      annotation TEXT NOT NULL,
      PRIMARY KEY (review_id, chain_id, address)
    );
  `),
};

export const REVIEW_ID = /^ir_[0-9a-f]{24}$/;
export const REVIEW_STATUSES = ['needs-review', 'applicable', 'not-applicable', 'unknown'] as const;
export type Annotation = { status: (typeof REVIEW_STATUSES)[number]; note: string };
export type Seed = {
  chainId: number;
  address: string;
  block: string;
  blockHash: string;
  codeHash: string;
  functionEntry: number;
  evidence: string;
  implementation: string | null;
  functionSignature: string;
};
export type ChainCheck = {
  chainId: number;
  block: string | null;
  blockHash: string | null;
  timestamp: number | null;
  status: 'pending' | 'complete' | 'partial' | 'unavailable';
  checked: number;
  inventoryCount: number;
  matched: number;
  unresolved: number;
  reason?: string;
};
export type Match = {
  chainId: number;
  address: string;
  implementation: string | null;
  proxyKind: string;
  codeHash: string;
  block: string;
  blockHash: string;
  exposureStatus: 'pending' | 'ready' | 'unavailable';
  exposure?: IncidentExposure;
};
export type Result = { phase: 'matching' | 'valuing' | 'complete'; chains: ChainCheck[]; matches: Match[] };
type SeedSnapshot = Awaited<ReturnType<typeof readDeploymentSnapshot>>;
type Row = { id: string; job_id: string | null; created_at: number; seed: string; inventory: string; result: string; snapshot: string };

export function createReview(seed: Seed, snapshot: SeedSnapshot, chainIds: number[], inventory: ManagedDeployment[]): string {
  const id = `ir_${randomBytes(12).toString('hex')}`;
  const chains: ChainCheck[] = chainIds.map((chainId) => ({
    chainId, block: null, blockHash: null, timestamp: null, status: 'pending',
    checked: 0, inventoryCount: inventory.filter((entry) => entry.chainId === chainId).length, matched: 0, unresolved: 0,
  }));
  const result: Result = { phase: 'matching', chains, matches: [] };
  stmt('INSERT INTO incident_reviews (id, created_at, seed, inventory, result, snapshot) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, now(), JSON.stringify(seed), JSON.stringify(inventory), JSON.stringify(result), JSON.stringify(snapshot));
  return id;
}

export function storedReview(id: string) {
  const row = stmt('SELECT * FROM incident_reviews WHERE id = ?').get(id) as Row | undefined;
  if (!row) return null;
  return {
    id, jobId: row.job_id, createdAt: row.created_at, seed: JSON.parse(row.seed) as Seed,
    inventory: JSON.parse(row.inventory) as ManagedDeployment[], result: JSON.parse(row.result) as Result,
    snapshot: JSON.parse(row.snapshot) as SeedSnapshot,
  };
}

export function attachReviewJob(id: string, jobId: string): void {
  stmt('UPDATE incident_reviews SET job_id = ? WHERE id = ? AND job_id IS NULL').run(jobId, id);
}

export function saveResult(id: string, result: Result): void {
  stmt('UPDATE incident_reviews SET result = ? WHERE id = ?').run(JSON.stringify(result), id);
}

export function listReviews() {
  const rows = stmt('SELECT id, job_id, created_at, seed FROM incident_reviews ORDER BY created_at DESC, rowid DESC LIMIT 25')
    .all() as Pick<Row, 'id' | 'job_id' | 'created_at' | 'seed'>[];
  return rows.map((row) => ({
    id: row.id, createdAt: row.created_at, status: (row.job_id && getJob(row.job_id)?.status) || 'failed',
    seed: JSON.parse(row.seed) as Seed,
  }));
}

export function reviewView(id: string) {
  const item = storedReview(id);
  if (!item) return null;
  const status = (item.jobId && getJob(item.jobId)?.status) || 'failed';
  const rows = stmt('SELECT chain_id, address, annotation FROM incident_annotations WHERE review_id = ?')
    .all(id) as { chain_id: number; address: string; annotation: string }[];
  const annotations = new Map(rows.map((row) => [`${row.chain_id}:${row.address}`, JSON.parse(row.annotation) as Annotation]));
  return {
    id, status, createdAt: item.createdAt, seed: item.seed, phase: item.result.phase, chains: item.result.chains,
    matches: item.result.matches.map((match) => ({
      ...match, review: annotations.get(`${match.chainId}:${match.address}`) ?? { status: 'needs-review', note: '' },
    })),
    ...(status === 'failed' ? { error: 'The review did not finish. Available results are kept.' } : {}),
  };
}

export function annotateReview(id: string, chainId: number, address: string, annotation: Annotation): boolean {
  const item = storedReview(id);
  if (!item?.result.matches.some((match) => match.chainId === chainId && match.address === address)) return false;
  stmt(`
    INSERT INTO incident_annotations (review_id, chain_id, address, annotation) VALUES (?, ?, ?, ?)
    ON CONFLICT (review_id, chain_id, address) DO UPDATE SET annotation = excluded.annotation
  `).run(id, chainId, address, JSON.stringify(annotation));
  return true;
}
