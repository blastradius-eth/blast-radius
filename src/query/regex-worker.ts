/**
 * Worker thread for the engine's regex conditions (src/query/regex.ts starts it). A regex with catastrophic
 * backtracking cannot be interrupted from inside JavaScript, so the scan runs here and the main thread terminates
 * this worker when the query's time budget runs out. Results stream back in small batches, so whatever was
 * scanned before the deadline still counts.
 *
 * names:   workerData { mode: 'names', pattern, flags, names: string[] }
 *          posts { type: 'batch', hits: number[], scanned }   (indexes of matching names)
 * sources: workerData { mode: 'sources', pattern, flags, dbFile, items: [key, chainId, address][] }
 *          posts { type: 'batch', hits: [key, path][], scanned } (first matching file per key, in path order)
 * then     { type: 'done', scanned }
 */
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

type Data =
  | { mode: 'names'; pattern: string; flags: string; names: string[] }
  | { mode: 'sources'; pattern: string; flags: string; dbFile: string; items: [string, number, string][] };

const data = workerData as Data;
const port = parentPort!;
const re = new RegExp(data.pattern, data.flags);
const BATCH_MS = 40;

let last = Date.now();
let scanned = 0;
let hits: unknown[] = [];
const flush = (force = false) => {
  if (!force && Date.now() - last < BATCH_MS) return;
  port.postMessage({ type: 'batch', hits, scanned });
  hits = [];
  last = Date.now();
};

// A hit is posted at once (the next item may be the one that never finishes); progress every BATCH_MS.
if (data.mode === 'names') {
  data.names.forEach((name, i) => {
    const hit = !!name && re.test(name);
    if (hit) hits.push(i);
    scanned++;
    flush(hit);
  });
} else {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(data.dbFile, { readOnly: true });
  } catch {
    db = new DatabaseSync(data.dbFile);
  }
  const files = db.prepare("SELECT path, hash FROM files WHERE chain_id = ? AND address = ? AND hash != ''");
  const blob = db.prepare('SELECT data FROM blobs WHERE hash = ?');
  for (const [key, chainId, address] of data.items) {
    let hit = false;
    for (const f of files.all(chainId, address) as { path: string; hash: string }[]) {
      const row = blob.get(f.hash) as { data: Uint8Array } | undefined;
      if (!row) continue;
      if (re.test(zlib.brotliDecompressSync(row.data).toString('utf8'))) {
        hits.push([key, f.path]);
        hit = true;
        break;
      }
    }
    scanned++;
    flush(hit);
  }
  db.close();
}
flush(true);
port.postMessage({ type: 'done', scanned });
