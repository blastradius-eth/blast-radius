import type http from 'node:http';
import { httpError } from '../core/registry.ts';

/** Request bodies are capped at 256 KB (413 beyond). */
export const MAX_BODY_BYTES = 256 * 1024;

/** The raw request body, read once by the caller (413 past the cap). */
export async function readBody(req: http.IncomingMessage, max = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw httpError(413, 'Request body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;

/**
 * The request body as JSON ({} when there is none). With `strictType` (browser requests and cookie-signed-in ones)
 * it must be sent as application/json: browsers cannot send that cross-site without a CORS preflight (which this
 * server never grants), so a cross-site form post can never reach a handler. Scripts (no Origin and no
 * Sec-Fetch-Site header) may send any Content-Type, as `curl -d` does.
 */
export async function readJson(req: http.IncomingMessage, opts: { strictType?: boolean } = {}): Promise<any> {
  const buf = await readBody(req);
  if (!buf.length) return {};
  if (opts.strictType !== false && !JSON_TYPE.test(String(req.headers['content-type'] ?? ''))) throw httpError(415, 'Send the request body as JSON with Content-Type: application/json.');
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw httpError(400, 'Body is not valid JSON');
  }
}

/** A request a browser sent: browsers add Origin to POSTs and Sec-Fetch-Site to everything; scripts send neither. */
export const fromBrowser = (req: http.IncomingMessage): boolean => req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined;
