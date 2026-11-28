/**
 * The public check's one request handler: the local serve command (serve.ts) and the Vercel function (vercel.ts) both
 * run it, as a plain node:http (req, res) handler.
 *
 *   GET  /, /page.js, /page.css, /favicon.svg   the page and its files, when `assets` holds them (local serve; on
 *                                               Vercel the CDN serves them from .vercel/output/static)
 *   POST /api/check                             {"address": "0x…40 hex", "chain"?: id or name} → the answer, per chain
 *   anything else                               404; a known path with another method 405 (no GET form of the check)
 *
 * No record: nothing here prints, logs, writes a file or calls out. A request's body, address and IP are never put in
 * an answer, a header or an error (every refusal is a fixed sentence), and nothing is thrown past the handler: an
 * unexpected failure is a fixed 500. The only state is the rate limiter's (limit.ts): salted hashes in memory, each
 * dropped at the first check after its window is up.
 * Imports only node: builtins and its siblings (see lookup.ts).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkAddress, parseAddress, parseChain, type LoadedIndex } from './lookup.ts';
import { createLimiter, type Limiter } from './limit.ts';

export const CHECK_PATH = '/api/check';
/** Largest request body accepted, in bytes. */
export const MAX_BODY_BYTES = 1024;
/** Checks per client per minute before 429 (per process; on Vercel, per function instance). */
export const CHECKS_PER_MINUTE = 30;
/** How long a request body may take to arrive. */
const BODY_TIMEOUT_MS = 5_000;

/**
 * Sent with every answer (the Vercel routes add the same ones to the static files: see ../stage.ts). The page loads
 * only its own files and talks only to its own origin; nothing may frame it; no referrer leaves it.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
});

export type Asset = { type: string; body: Buffer };
export type HandlerOptions = {
  index: LoadedIndex;
  /** Static files by exact path ('/' is the page). Absent on Vercel, where the CDN serves them. */
  assets?: Record<string, Asset>;
  /** Take the client from X-Forwarded-For (Vercel overwrites it with the client's IP) instead of the socket. */
  trustProxy?: boolean;
  limiter?: Limiter;
};

/** Every refusal, word for word: none of them repeats anything the client sent. */
export const MESSAGES = Object.freeze({
  notFound: 'Not found.',
  checkMethod: 'Send the check as a POST with a JSON body: {"address": "0x…", "chain": optional}.',
  assetMethod: 'Only GET and HEAD are allowed here.',
  contentType: 'The body must be JSON, sent with Content-Type: application/json.',
  tooLarge: `The body must be at most ${MAX_BODY_BYTES} bytes.`,
  slow: 'The request body did not arrive in time.',
  json: 'The body is not valid JSON.',
  shape: 'The body must be a JSON object with "address" and, optionally, "chain", and nothing else.',
  address: 'address must be 0x followed by exactly 40 hexadecimal digits.',
  internal: 'Something went wrong on our side. Nothing about your check was kept. Try again.',
});

const JSON_TYPE = /^application\/json[ \t]*(?:;[ \t]*charset[ \t]*=[ \t]*"?utf-8"?[ \t]*)?$/i;

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    ...extra,
  });
  res.end(text);
}

/** The client a request comes from, for the rate limiter only (it keeps a salted hash, never this). */
function clientOf(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const h = req.headers['x-forwarded-for'];
    const first = (Array.isArray(h) ? h[0] : h)?.split(',')[0]?.trim();
    if (first) return first.slice(0, 100);
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

type Body = { kind: 'ok'; body: Buffer } | { kind: 'too-large' } | { kind: 'slow' } | { kind: 'gone' };

/** Read the body, at most `max` bytes: past that, stop keeping it (the rest is read and dropped). */
function readBody(req: IncomingMessage, max: number): Promise<Body> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (b: Body) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chunks.length = 0;
      resolve(b);
    };
    const timer = setTimeout(() => done({ kind: 'slow' }), BODY_TIMEOUT_MS);
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > max) return done({ kind: 'too-large' });
      chunks.push(chunk);
    });
    req.on('end', () => done({ kind: 'ok', body: Buffer.concat(chunks) }));
    req.on('error', () => done({ kind: 'gone' }));
    req.on('close', () => done({ kind: 'gone' }));
  });
}

async function check(req: IncomingMessage, res: ServerResponse, opts: HandlerOptions, limiter: Limiter): Promise<void> {
  const allowed = limiter.take(clientOf(req, opts.trustProxy === true));
  if (!allowed.ok) {
    req.resume();
    return send(res, 429, { error: `Too many checks from your network. Try again in ${allowed.retryAfter} s.` }, { 'retry-after': String(allowed.retryAfter) });
  }
  const type = req.headers['content-type'];
  if (typeof type !== 'string' || !JSON_TYPE.test(type.trim())) {
    req.resume();
    return send(res, 415, { error: MESSAGES.contentType });
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    req.resume();
    return send(res, 413, { error: MESSAGES.tooLarge }, { connection: 'close' });
  }
  const got = await readBody(req, MAX_BODY_BYTES);
  if (got.kind === 'gone') return void res.destroy();
  if (got.kind === 'too-large') {
    req.resume();
    return send(res, 413, { error: MESSAGES.tooLarge }, { connection: 'close' });
  }
  if (got.kind === 'slow') return send(res, 408, { error: MESSAGES.slow }, { connection: 'close' });
  let body: unknown;
  try {
    body = JSON.parse(got.body.toString('utf8'));
  } catch {
    // (JSON.parse's own message quotes the body: it never leaves this block)
    return send(res, 400, { error: MESSAGES.json });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'address' && k !== 'chain'))
    return send(res, 400, { error: MESSAGES.shape });
  const b = body as { address?: unknown; chain?: unknown };
  const address = parseAddress(b.address);
  if (!address) return send(res, 400, { error: MESSAGES.address });
  const chain = parseChain(opts.index, b.chain);
  if (chain === false) return send(res, 400, { error: `chain must be one of ${opts.index.meta.chains.map((c) => `${c.id} (${c.name})`).join(', ')}, or left out for all of them.` });
  return send(res, 200, checkAddress(opts.index, address, chain));
}

/** The request handler (see the module comment). It never throws and never rejects. */
export function createHandler(opts: HandlerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const limiter = opts.limiter ?? createLimiter({ perWindow: CHECKS_PER_MINUTE });
  const assets = opts.assets ?? {};
  const fail = (res: ServerResponse) => {
    try {
      if (!res.headersSent) send(res, 500, { error: MESSAGES.internal });
      else res.destroy();
    } catch {
      /* the connection is gone: nothing to tell anyone */
    }
  };
  return (req, res) => {
    try {
      req.on('error', () => {});
      res.on('error', () => {});
      const url = typeof req.url === 'string' ? req.url : '';
      const cut = url.search(/[?#]/);
      const path = cut >= 0 ? url.slice(0, cut) : url;
      const method = req.method ?? '';
      if (path === CHECK_PATH) {
        if (method !== 'POST') {
          req.resume();
          return send(res, 405, { error: MESSAGES.checkMethod }, { allow: 'POST' });
        }
        check(req, res, opts, limiter).catch(() => fail(res));
        return;
      }
      req.resume();
      const asset = Object.hasOwn(assets, path) ? assets[path] : undefined;
      if (!asset) return send(res, 404, { error: MESSAGES.notFound });
      if (method !== 'GET' && method !== 'HEAD') return send(res, 405, { error: MESSAGES.assetMethod }, { allow: 'GET, HEAD' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'cache-control': 'no-store', 'content-type': asset.type, 'content-length': String(asset.body.length) });
      res.end(method === 'HEAD' ? undefined : asset.body);
    } catch {
      fail(res);
    }
  };
}
