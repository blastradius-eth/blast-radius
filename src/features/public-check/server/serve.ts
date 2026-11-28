/**
 * The public check served locally, for testing: the very handler the Vercel function runs (handler.ts), plus the page
 * and its files, which on Vercel the CDN serves.
 *
 *   node src/features/public-check/server/serve.ts --data <public-check-index.json> [--port 8993] [--host 127.0.0.1]
 *
 * or `blast-radius public-check serve`. It reads only the data file and its sibling page files, and prints nothing.
 * Imports only node: builtins and its siblings (see lookup.ts).
 */
import fs from 'node:fs';
import http from 'node:http';
import { parseArgs } from 'node:util';
import { createHandler, type Asset } from './handler.ts';
import { parseIndex, type LoadedIndex } from './lookup.ts';
import { renderPage } from './page.ts';

/** The page's own files: served path → [file beside this one, content type]. The Vercel stage copies the same set. */
export const PAGE_FILES: Readonly<Record<string, readonly [string, string]>> = Object.freeze({
  '/page.js': ['page.js', 'text/javascript; charset=utf-8'],
  '/page.css': ['page.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
});

/** The page and its files, by path: what the local handler serves for GET and HEAD. */
export function pageAssets(index: LoadedIndex): Record<string, Asset> {
  const page: Asset = { type: 'text/html; charset=utf-8', body: Buffer.from(renderPage(index.meta), 'utf8') };
  const assets: Record<string, Asset> = { '/': page, '/index.html': page };
  for (const [served, [file, type]] of Object.entries(PAGE_FILES)) assets[served] = { type, body: fs.readFileSync(new URL(`./${file}`, import.meta.url)) };
  return assets;
}

/** Listen on host:port (port 0: any free port) with the handler, the page and the index in `data`. */
export async function startServer(opts: { data: string; port: number; host?: string }): Promise<http.Server> {
  const index = parseIndex(fs.readFileSync(opts.data));
  const server = http.createServer(createHandler({ index, assets: pageAssets(index) }));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' } }, strict: true });
  const port = Number(values.port ?? '8993');
  if (!values.data || !Number.isInteger(port) || port < 0 || port > 65535) process.exitCode = 2;
  else
    startServer({ data: values.data, port, host: values.host }).catch(() => {
      process.exitCode = 1;
    });
}
