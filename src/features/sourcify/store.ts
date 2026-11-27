/**
 * The feature's own table: every similarity verification this install asked Sourcify for (migration 190). It is the
 * audit trail of what was published, and what the guardrails read: one attempt at a time per contract, Sourcify's
 * cooldown after an attempt that found no match, and the daily cap.
 */
import type { DatabaseSync } from 'node:sqlite';
import { now, stmt } from '../../db/db.ts';

export const MIGRATION_ID = '190-sourcify-verifications';

export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sourcify_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id INTEGER NOT NULL,
      address TEXT NOT NULL,
      verification_id TEXT,
      status TEXT NOT NULL,
      match TEXT,
      code TEXT,
      message TEXT,
      via TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER,
      retry_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS sourcify_verifications_contract ON sourcify_verifications(chain_id, address, id);
    CREATE INDEX IF NOT EXISTS sourcify_verifications_requested ON sourcify_verifications(requested_at);
    CREATE UNIQUE INDEX IF NOT EXISTS sourcify_verifications_job ON sourcify_verifications(verification_id) WHERE verification_id IS NOT NULL;
  `);
}

/**
 * pending: Sourcify accepted the request (202) and is working on it · verified: its job found a match ·
 * failed: its job found none (code: no_similar_match_found, ...) · already_verified: Sourcify answered 409 ·
 * refused: Sourcify answered 400 or 429 (code says why) · timeout: still pending when this install stopped asking ·
 * error: the request failed on the way (network, 5xx).
 */
export type VerificationStatus = 'pending' | 'verified' | 'failed' | 'already_verified' | 'refused' | 'timeout' | 'error';

export type VerificationRecord = {
  id: number;
  chainId: number;
  address: string;
  verificationId: string | null;
  status: VerificationStatus;
  match: string | null;
  code: string | null;
  message: string | null;
  via: string;
  requestedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  /** Unix seconds before which Sourcify refuses another similarity attempt for this contract (its cooldown). */
  retryAt: number | null;
};

type Row = {
  id: number;
  chain_id: number;
  address: string;
  verification_id: string | null;
  status: string;
  match: string | null;
  code: string | null;
  message: string | null;
  via: string;
  requested_at: number;
  updated_at: number;
  finished_at: number | null;
  retry_at: number | null;
};

const toRecord = (r: Row): VerificationRecord => ({
  id: r.id,
  chainId: r.chain_id,
  address: r.address,
  verificationId: r.verification_id,
  status: r.status as VerificationStatus,
  match: r.match,
  code: r.code,
  message: r.message,
  via: r.via,
  requestedAt: r.requested_at,
  updatedAt: r.updated_at,
  finishedAt: r.finished_at,
  retryAt: r.retry_at,
});

export function insertVerification(v: { chainId: number; address: string; verificationId?: string | null; status: VerificationStatus; match?: string | null; code?: string | null; message?: string | null; via: string; retryAt?: number | null }): VerificationRecord {
  const t = now();
  const done = v.status === 'pending' ? null : t;
  const r = stmt(
    `INSERT INTO sourcify_verifications(chain_id, address, verification_id, status, match, code, message, via, requested_at, updated_at, finished_at, retry_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(v.chainId, v.address, v.verificationId ?? null, v.status, v.match ?? null, v.code ?? null, v.message?.slice(0, 500) ?? null, v.via, t, t, done, v.retryAt ?? null);
  return getVerification(Number(r.lastInsertRowid))!;
}

/** Update a record; a status other than pending finishes it. */
export function updateVerification(id: number, v: { status?: VerificationStatus; match?: string | null; code?: string | null; message?: string | null; retryAt?: number | null }): VerificationRecord | null {
  const cur = getVerification(id);
  if (!cur) return null;
  const t = now();
  const status = v.status ?? cur.status;
  stmt('UPDATE sourcify_verifications SET status = ?, match = ?, code = ?, message = ?, retry_at = ?, updated_at = ?, finished_at = ? WHERE id = ?').run(
    status,
    v.match !== undefined ? v.match : cur.match,
    v.code !== undefined ? v.code : cur.code,
    v.message !== undefined ? (v.message?.slice(0, 500) ?? null) : cur.message,
    v.retryAt !== undefined ? v.retryAt : cur.retryAt,
    t,
    status === 'pending' ? null : (cur.finishedAt ?? t),
    id,
  );
  return getVerification(id);
}

export function getVerification(id: number): VerificationRecord | null {
  const r = stmt('SELECT * FROM sourcify_verifications WHERE id = ?').get(id) as Row | undefined;
  return r ? toRecord(r) : null;
}

/** The newest attempt for one contract. */
export function latestVerification(chainId: number, address: string): VerificationRecord | null {
  const r = stmt('SELECT * FROM sourcify_verifications WHERE chain_id = ? AND address = ? ORDER BY id DESC LIMIT 1').get(chainId, address.toLowerCase()) as Row | undefined;
  return r ? toRecord(r) : null;
}

/** The latest Sourcify cooldown recorded for one contract (unix seconds), if it is still running. */
export function cooldownUntil(chainId: number, address: string): number | null {
  const r = stmt('SELECT MAX(retry_at) AS t FROM sourcify_verifications WHERE chain_id = ? AND address = ? AND retry_at IS NOT NULL').get(chainId, address.toLowerCase()) as { t: number | null };
  return r.t !== null && r.t > now() ? r.t : null;
}

/** Attempts that reached Sourcify since `since` (unix seconds). */
export function attemptsSince(since: number): number {
  return (stmt('SELECT COUNT(*) AS n FROM sourcify_verifications WHERE requested_at >= ?').get(since) as { n: number }).n;
}

export function pendingCount(): number {
  return (stmt("SELECT COUNT(*) AS n FROM sourcify_verifications WHERE status = 'pending'").get() as { n: number }).n;
}

/** The newest attempts, newest first. */
export function listVerifications(limit = 50): VerificationRecord[] {
  return (stmt('SELECT * FROM sourcify_verifications ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(500, limit))) as Row[]).map(toRecord);
}
