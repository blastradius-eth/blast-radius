/**
 * Worker thread that counts the index for GET /api/chains and /api/stats (index-counts.ts starts it): the same
 * countIndex() the server's thread runs, through a read-only connection of its own, so the server's event loop never
 * waits for a count (about a second on the public server's index).
 *   workerData { file }; message { id, ids, chainId }  ->  posts { id, ok: true, value, ms } or { id, ok: false, error }
 */
import { parentPort, workerData } from 'node:worker_threads';
import { useReadOnlyDb } from '../db/db.ts';

const { file } = workerData as { file: string };
const port = parentPort!;
const db = useReadOnlyDb(file);
// Loaded once the read-only connection is this thread's database, so nothing the counting modules do as they load can
// open the index for writing (or run its migrations).
const { countIndex } = await import('./index-counts.ts');

port.on('message', (m: { id: number; ids: number[]; chainId: number }) => {
  const started = performance.now();
  try {
    // One read transaction: every count comes from the same snapshot of the index.
    db.exec('BEGIN');
    try {
      const value = countIndex(m.ids, m.chainId);
      port.postMessage({ id: m.id, ok: true, value, ms: performance.now() - started });
    } finally {
      db.exec('ROLLBACK');
    }
  } catch (e) {
    port.postMessage({ id: m.id, ok: false, error: String((e as Error)?.message ?? e).slice(0, 500) });
  }
});
