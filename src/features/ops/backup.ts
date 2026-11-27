/**
 * Backup: CLI `ops backup <file>`. VACUUM INTO writes a compact, consistent copy of the whole database (a snapshot
 * even while the server writes, since the database is in WAL mode) to a new file, which is then checked and hashed.
 *
 * - The target is created with O_EXCL (fs 'wx') before SQLite writes to it, so an existing file (or symlink) is never
 *   overwritten, and with mode 0600: a backup holds everything, including commitments, jobs and feature tables such
 *   as embargoed disclosure cases.
 * - The copy is opened read-only afterwards: PRAGMA quick_check and a contracts count confirm it is usable.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../../db/db.ts';
import { dbPath } from './platform.ts';

export type BackupResult = { file: string; bytes: number; sha256: string; integrity: string; contracts: number; ms: number };

export async function sha256OfFile(file: string): Promise<{ bytes: number; sha256: string }> {
  const h = crypto.createHash('sha256');
  let bytes = 0;
  for await (const c of fs.createReadStream(file)) {
    h.update(c as Buffer);
    bytes += (c as Buffer).length;
  }
  return { bytes, sha256: h.digest('hex') };
}

export async function backupDb(target: string): Promise<BackupResult> {
  if (typeof target !== 'string' || !target.trim()) throw new Error('name the backup file: ops backup <file>');
  const t0 = Date.now();
  const file = path.resolve(target.trim());
  const db = openDb();
  const live = dbPath();
  if (live && path.resolve(live) === file) throw new Error('refusing to back up the database onto itself');
  if (db.isTransaction) throw new Error('cannot back up from inside a transaction');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${file} already exists; refusing to overwrite it (pick a new name)`);
    throw e;
  }
  try {
    db.prepare('VACUUM INTO ?').run(file);
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  let integrity = 'unknown';
  let contracts = 0;
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    const lines = (copy.prepare('PRAGMA quick_check(5)').all() as Record<string, unknown>[]).map((r) => String(Object.values(r)[0]));
    integrity = lines.length === 1 && lines[0] === 'ok' ? 'ok' : lines.join('; ').slice(0, 300);
    contracts = Number((copy.prepare('SELECT COUNT(*) AS n FROM contracts').get() as { n: number } | undefined)?.n ?? 0);
  } finally {
    copy.close();
  }
  const { bytes, sha256 } = await sha256OfFile(file);
  return { file, bytes, sha256, integrity, contracts, ms: Date.now() - t0 };
}
