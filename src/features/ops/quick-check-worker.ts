/**
 * Worker thread for the doctor's SQLite check (doctor.ts starts it). PRAGMA quick_check reads every page, which on a
 * large index takes seconds; running it here on a read-only connection of its own keeps the server's event loop free.
 *   workerData { file }  ->  posts { ok: true, lines, journalMode, pageSize, pageCount, freelist, sqliteVersion }
 *                            or   { ok: false, error }
 */
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const { file } = workerData as { file: string };
const port = parentPort!;

try {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const one = (sql: string) => Object.values((db.prepare(sql).get() as Record<string, unknown> | undefined) ?? {})[0];
    const lines = (db.prepare('PRAGMA quick_check(20)').all() as Record<string, unknown>[]).map((r) => String(Object.values(r)[0] ?? ''));
    port.postMessage({
      ok: true,
      lines,
      journalMode: String(one('PRAGMA journal_mode') ?? ''),
      pageSize: Number(one('PRAGMA page_size') ?? 0),
      pageCount: Number(one('PRAGMA page_count') ?? 0),
      freelist: Number(one('PRAGMA freelist_count') ?? 0),
      sqliteVersion: String(one('SELECT sqlite_version()') ?? ''),
    });
  } finally {
    db.close();
  }
} catch (e) {
  port.postMessage({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 500) });
}
