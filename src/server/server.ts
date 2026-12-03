import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { WEB_DIR, addSecret, config, errText, redact } from '../config.ts';
import { openDb } from '../db/db.ts';
import { featureInStack, loadFeatures } from '../core/features.ts';
import { initJobs, stopJobs } from '../core/jobs.ts';
import { startServices } from '../core/services.ts';
import { httpError, middlewares, ownerOf, routes, type Ctx, type ServerInfo } from '../core/registry.ts';
import { configureSecurity, costFor, isLoopbackHost } from './security.ts';
import { fromBrowser, readJson } from './body.ts';
import { log } from '../util/log.ts';
import { privateFetchEnvNote } from '../util/safe-fetch.ts';
import './routes-core.ts';

export { readJson };

/**
 * The HTTP core: static files from web/, the middleware chain, route dispatch, JSON helpers and error handling.
 * Every endpoint is a registered route (core ones in routes-core.ts and security.ts, the rest from features).
 *
 * Per request: resolve the route (core routes first; HEAD uses GET routes) -> run middlewares in `order` (host
 * check, origin check, auth, rate limits, then feature middleware) -> run the handler, or answer 405 (known path,
 * other method), 404 JSON (unknown /api/ path), or a static file. Errors with a `status` (httpError) answer with
 * that status and their message; anything else is a 500 with a generic message and a reference id that matches the
 * server log line (which has the details). Error text is always redacted, and logged without the query string.
 * A feature middleware that throws is logged and skipped, except on its own feature's routes (500 there).
 */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

/** Sent with every response. CSP and nosniff cannot be overridden by a handler; the others can. */
const BASE_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};
const FIXED_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
};

type Headers = Record<string, string | string[]>;

/** Write a complete response. Objects are JSON; strings and buffers are sent as they are. A second call is ignored. */
export function send(res: http.ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8', extra: Headers = {}) {
  if (res.headersSent || res.writableEnded) return;
  const payload = typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body);
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': type, ...extra, ...FIXED_HEADERS });
  res.end(payload);
}

/** Start a streamed response with the same headers send() adds (CSP and nosniff last, so they cannot be overridden). */
export function stream(res: http.ServerResponse, status: number, type: string, extra: Headers = {}): http.ServerResponse {
  if (res.headersSent) throw new Error('response already started');
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': type, ...extra, ...FIXED_HEADERS });
  return res;
}

/** The status an error carries (httpError), or null for an unexpected error. */
const explicitStatus = (e: unknown): number | null => {
  const s = (e as { status?: unknown })?.status;
  return typeof s === 'number' && Number.isInteger(s) && s >= 400 && s <= 599 ? s : null;
};

/** Headers an error asks to send (Retry-After only). */
const errorHeaders = (e: unknown): Headers => {
  const h = (e as { headers?: Record<string, unknown> })?.headers;
  const ra = h && (h['retry-after'] ?? h['Retry-After']);
  return typeof ra === 'string' && /^\d{1,6}$/.test(ra) ? { 'retry-after': ra } : {};
};

const MAX_ERROR_DETAILS = 8 * 1024;

/**
 * Machine-readable fields an error adds to its JSON body (httpError's `details`): a plain object of JSON values,
 * redacted like the message, at most 8 KB, and never `error` or `ref` (the server sets those).
 */
export function errorDetails(e: unknown): Record<string, unknown> {
  const d = (e as { details?: unknown })?.details;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return {};
  try {
    const s = redact(JSON.stringify(d));
    if (s.length > MAX_ERROR_DETAILS) return {};
    const o = JSON.parse(s) as Record<string, unknown>;
    if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
    delete o.error;
    delete o.ref;
    return o;
  } catch {
    return {};
  }
}

function clientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  let ip = req.socket.remoteAddress ?? '';
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const hops = (Array.isArray(xff) ? xff.join(',') : (xff ?? ''))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // One trusted reverse proxy appends the address it saw: the last hop. Earlier hops are client-controlled.
    if (hops.length) ip = hops[hops.length - 1];
  }
  return ip.replace(/^::ffff:/, '');
}

const decodeParam = (s: string | undefined) => {
  if (s === undefined) return '';
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

function serveStatic(ctx: Ctx) {
  const root = ctx.server.webDir;
  let rel: string;
  try {
    rel = decodeURIComponent(ctx.url.pathname);
  } catch {
    throw httpError(400, 'Bad path');
  }
  const parts = rel.split('/').filter(Boolean);
  const notFound = () => ctx.send(404, 'Not found', 'text/plain; charset=utf-8');
  // No traversal, no dotfiles, no NUL or backslash tricks.
  if (parts.some((s) => s === '..' || s.startsWith('.') || s.includes('\\') || s.includes('\0'))) return notFound();
  const file = parts.length ? path.resolve(root, ...parts) : path.join(root, 'index.html');
  if (file !== root && !file.startsWith(root + path.sep)) return notFound();
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = null;
  }
  if (stat?.isFile()) {
    // A symlink inside web/ must not lead outside it.
    const real = fs.realpathSync(file);
    const realRoot = fs.realpathSync(root);
    if (!real.startsWith(realRoot + path.sep)) return notFound();
    return ctx.send(200, fs.readFileSync(real), MIME[path.extname(real).toLowerCase()] ?? 'application/octet-stream');
  }
  // Paths without an extension are app routes: answer with the app. Missing assets are a plain 404.
  if (path.extname(parts.at(-1) ?? '')) return notFound();
  return ctx.send(200, fs.readFileSync(path.join(root, 'index.html')), MIME['.html']);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, info: ServerInfo) {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return send(res, 400, { error: 'Bad request URL' });
  }
  const method = (req.method ?? 'GET').toUpperCase();
  // Every response carries the security headers, also one a handler writes itself (streams through ctx.res).
  for (const [k, v] of Object.entries({ ...BASE_HEADERS, ...FIXED_HEADERS })) res.setHeader(k, v);
  let body: Promise<any> | null = null;
  const ctx: Ctx = {
    req,
    res,
    url,
    params: [],
    method,
    ip: clientIp(req, info.trustProxy),
    // Browsers (and cookie sessions) must send JSON as application/json; scripts may send any Content-Type.
    body: () => (body ??= readJson(req, { strictType: fromBrowser(req) || ctx.auth.via === 'cookie' })),
    send: (status, payload, type, headers) => send(res, status, payload, type, headers),
    stream: (status, type, headers) => stream(res, status, type, headers),
    route: null,
    auth: { via: 'none', admin: !info.adminRequired },
    server: info,
    state: {},
    cost: undefined as unknown as Ctx['cost'],
  };
  ctx.cost = costFor(ctx);

  const lookup = method === 'HEAD' ? 'GET' : method;
  const allowed = new Set<string>();
  for (const r of routes()) {
    const m = r.path.exec(url.pathname);
    if (!m) continue;
    if (r.method !== lookup) {
      allowed.add(r.method);
      continue;
    }
    ctx.route = r;
    ctx.params = m.slice(1).map(decodeParam);
    break;
  }

  for (const mw of middlewares()) {
    const owner = ownerOf(mw);
    let go: boolean;
    if (owner === 'core') go = await mw.handle(ctx);
    else {
      // A feature's middleware runs for every request: its bug must not take down the core or other features.
      try {
        go = await mw.handle(ctx);
      } catch (e) {
        log.error(`middleware ${mw.id} (${owner}) failed on ${method} ${url.pathname}: ${redact(e)}`);
        if (res.headersSent) return;
        if (ctx.route && ownerOf(ctx.route) === owner) return send(res, 500, { error: `${owner.replace(/^feature:/, '')} failed to handle this request` });
        continue;
      }
    }
    if (go) continue;
    if (!res.headersSent) {
      log.warn(`middleware ${mw.id} stopped ${method} ${url.pathname} without answering`);
      send(res, 500, { error: 'Request stopped by middleware' });
    }
    return;
  }

  if (ctx.route) {
    await ctx.route.handler(ctx);
    if (!res.headersSent) send(res, 500, { error: 'The handler sent no response' });
    return;
  }
  if (allowed.size) {
    if (allowed.has('GET')) allowed.add('HEAD');
    return send(res, 405, { error: `Method not allowed. Use ${[...allowed].join(', ')}.` }, undefined, { allow: [...allowed].join(', ') });
  }
  const lower = url.pathname.toLowerCase();
  if (lower === '/api' || lower.startsWith('/api/')) throw httpError(404, 'No such endpoint');
  if (lookup !== 'GET') return send(res, 405, { error: 'Method not allowed. Use GET.' }, undefined, { allow: 'GET, HEAD' });
  return serveStatic(ctx);
}

export type ServerOptions = {
  port?: number;
  host?: string;
  /** Default: BLAST_API_TOKEN. Pass undefined explicitly to run without one. */
  apiToken?: string;
  /** Default: BLAST_ADMIN_TOKEN. */
  adminToken?: string;
  /** Default: BLAST_LP_VIEWER_TOKEN, for read-only access to the saved LP ranking. */
  lpViewerToken?: string;
  /** Default: BLAST_TRUST_PROXY=1. */
  trustProxy?: boolean;
  /** Default: BLAST_ALLOW_PUBLIC=1. */
  allowPublic?: boolean;
  /** Extra Host names a loopback server answers to. Default: BLAST_ALLOWED_HOSTS (comma list). */
  allowedHosts?: string[];
  /** Static directory. Default: web/ (BLAST_WEB_DIR). */
  webDir?: string;
};

const envToken = (k: string) => process.env[k]?.trim() || undefined;

/** Load features, open the database, start the job runner, and listen. Resolves with the listening server. */
export async function startServer(opts: number | ServerOptions = {}): Promise<http.Server> {
  const o: ServerOptions = typeof opts === 'number' ? { port: opts } : opts;
  const host = o.host ?? config.host;
  const port = o.port ?? config.port;
  const apiToken = 'apiToken' in o ? o.apiToken?.trim() || undefined : envToken('BLAST_API_TOKEN');
  const adminToken = 'adminToken' in o ? o.adminToken?.trim() || undefined : envToken('BLAST_ADMIN_TOKEN');
  const lpViewerToken = 'lpViewerToken' in o ? o.lpViewerToken?.trim() || undefined : envToken('BLAST_LP_VIEWER_TOKEN');
  const trustProxy = o.trustProxy ?? process.env.BLAST_TRUST_PROXY === '1';
  const allowPublic = o.allowPublic ?? process.env.BLAST_ALLOW_PUBLIC === '1';
  const loopback = isLoopbackHost(host);
  if (!loopback && !apiToken && !allowPublic)
    throw new Error(
      `Refusing to listen on ${host}: that address is reachable from other machines and BLAST_API_TOKEN is not set, so anyone could read the index and run jobs. Set BLAST_API_TOKEN (and BLAST_ADMIN_TOKEN for write access), bind HOST=127.0.0.1, or set BLAST_ALLOW_PUBLIC=1 to accept the risk.`,
    );
  for (const [name, t] of [
    ['BLAST_API_TOKEN', apiToken],
    ['BLAST_ADMIN_TOKEN', adminToken],
  ] as const) {
    if (!t) continue;
    // Reachable from other machines, a short token falls to guessing in seconds (and short ones escape redaction).
    if (!loopback && t.length < MIN_PUBLIC_TOKEN)
      throw new Error(`Refusing to listen on ${host}: ${name} is ${t.length} characters; a server reachable from other machines needs ${MIN_PUBLIC_TOKEN} or more random characters (e.g. openssl rand -hex 24).`);
    addSecret(t);
    if (t.length < MIN_PUBLIC_TOKEN) log.warn(`${name} is only ${t.length} characters; use ${MIN_PUBLIC_TOKEN} or more random characters.`);
  }
  if (apiToken && adminToken && apiToken === adminToken) log.warn('BLAST_API_TOKEN and BLAST_ADMIN_TOKEN are the same, so every API user can write.');
  if (lpViewerToken) {
    if (!adminToken || lpViewerToken === adminToken || lpViewerToken === apiToken || lpViewerToken.length < MIN_PUBLIC_TOKEN)
      throw new Error(`BLAST_LP_VIEWER_TOKEN requires BLAST_ADMIN_TOKEN and a distinct token of at least ${MIN_PUBLIC_TOKEN} characters.`);
    addSecret(lpViewerToken);
  }
  const privateNote = privateFetchEnvNote();
  if (privateNote) log.warn(privateNote);

  await loadFeatures();
  openDb();
  initJobs();

  const info: ServerInfo = {
    host,
    port,
    loopback,
    trustProxy,
    authRequired: !!apiToken,
    adminRequired: !!adminToken,
    webDir: path.resolve(o.webDir ?? WEB_DIR),
  };
  configureSecurity(info, {
    apiToken,
    adminToken,
    lpViewerToken,
    allowedHosts: o.allowedHosts ?? (process.env.BLAST_ALLOWED_HOSTS ?? '').split(','),
  });

  const server = http.createServer((req, res) => {
    handle(req, res, info).catch((e) => {
      const explicit = explicitStatus(e);
      const status = explicit ?? 500;
      let body: Record<string, unknown> & { error: string; ref?: string };
      if (status >= 500) {
        // The stack stays in the server log; the client gets a reference to it (and the message only for errors
        // raised on purpose, which never carry a stack).
        const ref = crypto.randomBytes(4).toString('hex');
        const where = `[ref ${ref}] ${req.method} ${(req.url ?? '').split('?')[0]}`;
        // An error raised on purpose (busy, upstream down) is one line; an unexpected one gets its stack, here only.
        if (explicit) log.warn(`${where}: ${status} ${redact(errText(e))}`);
        else log.error(`${where}: ${redact(e)}`);
        body = explicit ? { ...errorDetails(e), error: redact(errText(e)), ref } : { error: `Internal error (ref ${ref}): the server log has the details.`, ref };
      } else body = { ...errorDetails(e), error: redact(errText(e)) };
      if (res.headersSent) {
        res.destroy();
        return;
      }
      send(res, status, body, undefined, errorHeaders(e));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  info.port = (server.address() as AddressInfo).port;
  const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host.includes(':') ? `[${host}]` : host;
  log.info(`Blast Radius running at http://${shown}:${info.port}${apiToken ? ' (API token required)' : ''}`);
  // Feature services and schedules run in the server only (once per process), after migrations and the job runner.
  startServices(info);
  return server;
}

/** Tokens on a server reachable from other machines must be at least this long. */
export const MIN_PUBLIC_TOKEN = 32;

/**
 * Process-level guards for the server process (`serve`): an unhandled promise rejection (a feature's forgotten
 * await) is logged and the server keeps running; an uncaught exception from a feature's code is logged (naming the
 * feature) and the server keeps running; one from the core is fatal: running jobs are marked interrupted and the
 * process exits so a supervisor can restart it.
 */
export function installProcessGuards(onFatal: (reason: string) => void = () => process.exit(1)): void {
  const who = (e: unknown) => {
    const f = featureInStack(e instanceof Error ? e.stack : undefined);
    return f ? ` in feature "${f}"` : '';
  };
  process.on('unhandledRejection', (reason) => {
    log.error(`unhandled promise rejection${who(reason)} (ignored, server keeps running): ${redact(reason)}`);
  });
  process.on('uncaughtException', (err) => {
    const feature = featureInStack(err?.stack);
    log.error(`uncaught exception${who(err)}: ${redact(err)}`);
    if (feature) return; // a feature's timer or callback threw: the core is unaffected
    const n = stopJobs(`fatal error: ${redact(errText(err)).slice(0, 200)}`);
    if (n) log.error(`${n} running job(s) marked interrupted`);
    onFatal(errText(err));
  });
}
