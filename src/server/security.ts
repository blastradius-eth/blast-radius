import crypto from 'node:crypto';
import net from 'node:net';
import { now, stmt } from '../db/db.ts';
import { registerMiddleware, registerRoutes, type CostCtx, type Ctx, type ServerInfo } from '../core/registry.ts';
import { readBody } from './body.ts';

/**
 * Core HTTP security, registered as middleware (orders 0-30) plus the /login and /logout routes.
 *
 *  0  core:host        Loopback servers, and every server without BLAST_API_TOKEN, answer only to loopback Host names
 *                      (localhost, *.localhost, 127.x, [::1]) plus BLAST_ALLOWED_HOSTS (a non-loopback one also to IP
 *                      addresses and its bound HOST), so a DNS-rebinding page cannot read the API; BLAST_ALLOWED_HOSTS,
 *                      when set, applies to every server.
 * 10  core:origin      From another site (Sec-Fetch-Site, else Origin): POST/PUT/PATCH/DELETE, write routes (any
 *                      method) and non-public /api requests that are not top-level navigations are refused (CSRF).
 * 20  core:auth        BLAST_API_TOKEN: every route needs `Authorization: Bearer <token>` or a session cookie from
 *                      POST /login, unless the route is marked public (GET /api/health, /login, /logout, a
 *                      feature's public GET routes); a request that matches no route needs it under /api (any
 *                      letter case). Auth is decided by the route that will answer, never by the path's spelling.
 *                      BLAST_ADMIN_TOKEN: write routes need the admin token (it also works as an API token).
 *                      Cookie-authenticated state-changing requests must prove they are same-origin. Tokens are
 *                      compared in constant time; wrong bearer tokens and failed sign-ins are counted per client
 *                      (20 per minute, then 429 for every token attempt from it).
 * 30  core:rate-limit  Per-client sliding-window limits from Route.rateLimit (POST /api/query 60/min, POST /api/index
 *                      20/min, POST /api/jobs 20/min, /login and /logout 20/min): 429 JSON with Retry-After. On by default
 *                      for servers others can reach (non-loopback, tokens, or behind a proxy); off for a plain local
 *                      server. BLAST_RATE_LIMITS=on|off forces them. Clients are keyed by IPv4 address or IPv6 /64.
 * Sessions: the cookie holds a random id; only its sha256 is stored (table sessions), with the hash of the token it
 * was created with, so rotating a token ends its sessions and /logout revokes one.
 * The server refuses to bind a non-loopback host without BLAST_API_TOKEN unless BLAST_ALLOW_PUBLIC=1 (server.ts).
 */

type Secrets = { apiToken?: string; adminToken?: string; lpViewerToken?: string; allowedHosts: string[] };
type TokenAccess = 'admin' | 'reader' | 'lpViewer';
const secrets = new WeakMap<ServerInfo, Secrets>();

/** Called by startServer: the tokens and host allow-list for one server (kept out of ctx). */
export function configureSecurity(info: ServerInfo, s: Secrets): void {
  secrets.set(info, { ...s, allowedHosts: s.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean) });
}

/** The session cookie (a random id). The old cookie, which held the raw token, is cleared and never read. */
export const COOKIE = 'blast_session';
const LEGACY_COOKIE = 'blast_token';
const SESSION_DAYS = 30;
const AUTH_FAILURES_PER_MIN = 20;
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/** 127.0.0.0/8, ::1, ::ffff:127.x, 'localhost'. Wildcards (0.0.0.0, ::) are not loopback. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (net.isIPv4(h)) return h.startsWith('127.');
  if (net.isIPv6(h)) return h === '::1' || /^::ffff:127\./.test(h) || /^0:0:0:0:0:0:0:1$/.test(h);
  return false;
}

/** Constant-time comparison (hashing first so lengths do not leak either). */
export function tokenEquals(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * A plain local server: loopback, not behind a proxy, no tokens. One user on their own machine: rate limits and cost
 * limits are off by default there.
 */
export const localTrusted = (s: ServerInfo): boolean => s.loopback && !s.trustProxy && !s.authRequired && !s.adminRequired;

/** Whether rate limits apply on this server: BLAST_RATE_LIMITS=on|off, else on unless the server is local-trusted. */
export function rateLimitsOn(s: ServerInfo): boolean {
  const v = (process.env.BLAST_RATE_LIMITS ?? '').trim().toLowerCase();
  if (v === 'off') return false;
  if (v === 'on') return true;
  return !localTrusted(s);
}

function expandIPv6(a: string): string[] {
  let s = a.split('%')[0];
  const v4 = s.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const p = v4.slice(1).map(Number);
    s = `${s.slice(0, -v4[0].length)}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const double = s.indexOf('::');
  const head = double >= 0 ? s.slice(0, double) : s;
  const tail = double >= 0 ? s.slice(double + 2) : '';
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = double >= 0 ? Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0') : [];
  return [...h, ...fill, ...t].map((g) => (g || '0').toLowerCase().replace(/^0+(?=.)/, ''));
}

/** The key one client is counted under: an IPv4 address, or an IPv6 /64 (one subscriber's whole block). */
export function ipKey(ip: string): string {
  const v = ip.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (!net.isIPv6(v)) return v;
  return `${expandIPv6(v).slice(0, 4).join(':')}::/64`;
}

const header = (ctx: Ctx, name: string): string | undefined => {
  const v = ctx.req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};
const firstHop = (v: string | undefined) => v?.split(',')[0]?.trim() || undefined;

/** The origin this server is reached at, as the browser sees it. */
export function ownOrigin(ctx: Ctx): string | null {
  const proto = (ctx.server.trustProxy && firstHop(header(ctx, 'x-forwarded-proto'))) || 'http';
  const host = (ctx.server.trustProxy && firstHop(header(ctx, 'x-forwarded-host'))) || header(ctx, 'host');
  return host ? `${proto}://${host}`.toLowerCase() : null;
}

/** Positive evidence that a browser request comes from our own pages. */
function sameOriginProven(ctx: Ctx): boolean {
  const own = ownOrigin(ctx);
  const site = header(ctx, 'sec-fetch-site');
  if (site) return site === 'same-origin';
  const origin = header(ctx, 'origin');
  if (origin) return !!own && origin.toLowerCase() === own;
  const referer = header(ctx, 'referer');
  if (referer && own) {
    try {
      return new URL(referer).origin.toLowerCase() === own;
    } catch {
      return false;
    }
  }
  return false;
}

export function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ sessions */

/** Start a session for a valid token: returns the cookie value (only its hash is stored). */
export function createSession(token: string, admin: boolean): string {
  const sid = crypto.randomBytes(32).toString('base64url');
  const t = now();
  stmt('DELETE FROM sessions WHERE expires_at < ?').run(t);
  stmt('INSERT INTO sessions(id_hash, token_hash, admin, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(sha(sid), sha(token), admin ? 1 : 0, t, t + SESSION_DAYS * 86400);
  return sid;
}

function tokenAccess(token: string, sec: Secrets): TokenAccess | null {
  if (!token) return null;
  if (sec.adminToken && tokenEquals(token, sec.adminToken)) return 'admin';
  if (sec.apiToken && tokenEquals(token, sec.apiToken)) return 'reader';
  if (sec.lpViewerToken && tokenEquals(token, sec.lpViewerToken)) return 'lpViewer';
  return null;
}

/** A live session for one of this server's current credentials. */
function lookupSession(sid: string, sec: Secrets): TokenAccess | null {
  if (sid.length > 200) return null;
  const row = stmt('SELECT token_hash, expires_at FROM sessions WHERE id_hash = ?').get(sha(sid)) as { token_hash: string; expires_at: number } | undefined;
  if (!row || row.expires_at < now()) return null;
  if (sec.adminToken && row.token_hash === sha(sec.adminToken)) return 'admin';
  if (sec.apiToken && row.token_hash === sha(sec.apiToken)) return 'reader';
  if (sec.lpViewerToken && row.token_hash === sha(sec.lpViewerToken)) return 'lpViewer';
  return null; // made with a token this server no longer uses
}

const revokeSession = (sid: string) => void stmt('DELETE FROM sessions WHERE id_hash = ?').run(sha(sid));

/** Which credential the request carries, and what it is worth on this server. */
function resolveAuth(ctx: Ctx, sec: Secrets): { via: 'bearer' | 'cookie' | 'none'; access: TokenAccess | null; expired: boolean } {
  const m = header(ctx, 'authorization')?.match(/^Bearer\s+(\S+)\s*$/i);
  if (m) return { via: 'bearer', access: tokenAccess(m[1], sec), expired: false };
  const sid = parseCookies(header(ctx, 'cookie'))[COOKIE];
  if (sid) {
    const access = lookupSession(sid, sec);
    return { via: access ? 'cookie' : 'none', access, expired: !access };
  }
  return { via: 'none', access: null, expired: false };
}

/** A path under /api, whatever its letter case (dispatch decides by route; this is the fallback for unmatched paths). */
const isApi = (p: string) => {
  const l = p.toLowerCase();
  return l === '/api' || l.startsWith('/api/');
};

/** Writes need the admin token: GET routes with write: true, and every other method unless the core marked it write: false. */
export function isWriteRoute(ctx: Ctx): boolean {
  const r = ctx.route;
  if (!r) return false;
  return r.write ?? r.method !== 'GET';
}

const deny = (ctx: Ctx, status: number, error: string, extra: Record<string, string> = {}) => {
  ctx.send(status, { error }, undefined, extra);
  return false;
};

/* ------------------------------------------------------------------ rate limits */

/**
 * Sliding-window counter: at most `limit` (weighted) hits per key in any `windowMs`. Keys are kept in order of their
 * last hit, so expired keys are pruned from the front in amortized O(1), and at most `maxKeys` are kept (the least
 * recently seen go first).
 */
export class RateLimiter {
  private hits = new Map<string, { t: number; n: number }[]>();
  private maxKeys: number;

  constructor(maxKeys = 50_000) {
    this.maxKeys = maxKeys;
  }

  get size(): number {
    return this.hits.size;
  }

  /** Count `weight` hits for key unless that passes `limit` in the window. */
  hit(key: string, limit: number, windowMs = 60_000, weight = 1): { ok: boolean; retryAfterSec: number } {
    const t = Date.now();
    this.prune(t, windowMs);
    const list = (this.hits.get(key) ?? []).filter((x) => x.t > t - windowMs);
    const used = list.reduce((s, x) => s + x.n, 0);
    if (used + weight > limit) {
      this.touch(key, list);
      return { ok: false, retryAfterSec: this.retryAfter(list, used + weight - limit, t, windowMs) };
    }
    list.push({ t, n: weight });
    this.touch(key, list);
    return { ok: true, retryAfterSec: 0 };
  }

  /** Whether one more hit would be allowed now, without counting it. */
  peek(key: string, limit: number, windowMs = 60_000): { ok: boolean; retryAfterSec: number } {
    const t = Date.now();
    const list = (this.hits.get(key) ?? []).filter((x) => x.t > t - windowMs);
    const used = list.reduce((s, x) => s + x.n, 0);
    return used >= limit ? { ok: false, retryAfterSec: this.retryAfter(list, used + 1 - limit, t, windowMs) } : { ok: true, retryAfterSec: 0 };
  }

  private retryAfter(list: { t: number; n: number }[], needed: number, t: number, windowMs: number): number {
    let freed = 0;
    for (const x of list) {
      freed += x.n;
      if (freed >= needed) return Math.max(1, Math.ceil((x.t + windowMs - t) / 1000));
    }
    return Math.max(1, Math.ceil(windowMs / 1000));
  }

  private touch(key: string, list: { t: number; n: number }[]) {
    this.hits.delete(key);
    if (list.length) this.hits.set(key, list);
    while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value as string);
  }

  private prune(t: number, windowMs: number) {
    for (const [k, list] of this.hits) {
      if (list.length && list[list.length - 1].t > t - windowMs) break; // the rest were hit more recently
      this.hits.delete(k);
    }
  }
}

const limiters = new WeakMap<ServerInfo, RateLimiter>();
const failureLimiters = new WeakMap<ServerInfo, RateLimiter>();
const limiterFor = (map: WeakMap<ServerInfo, RateLimiter>, s: ServerInfo) => {
  let l = map.get(s);
  if (!l) {
    l = new RateLimiter();
    map.set(s, l);
  }
  return l;
};

/** Too many failed token attempts from this client: answer 429 (true) before checking another token. */
function guessingBlocked(ctx: Ctx): { blocked: boolean; retryAfterSec: number } {
  if (!rateLimitsOn(ctx.server)) return { blocked: false, retryAfterSec: 0 };
  const r = limiterFor(failureLimiters, ctx.server).peek(ipKey(ctx.ip), AUTH_FAILURES_PER_MIN);
  return { blocked: !r.ok, retryAfterSec: r.retryAfterSec };
}
const countFailure = (ctx: Ctx) => {
  if (rateLimitsOn(ctx.server)) limiterFor(failureLimiters, ctx.server).hit(ipKey(ctx.ip), Number.MAX_SAFE_INTEGER);
};
const tooManyFailures = (ctx: Ctx, retryAfterSec: number) =>
  deny(ctx, 429, `Too many failed sign-in attempts from this address: try again in ${retryAfterSec} s.`, { 'retry-after': String(retryAfterSec) });

/* ------------------------------------------------------------------ middleware */

/** A Host header's name: lower case, without the port and IPv6 brackets. */
const hostName = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '');

registerMiddleware({
  id: 'core:host',
  order: 0,
  handle: (ctx) => {
    // DNS rebinding: a page on another site can point its own name at this server's address, and the browser then
    // treats this API as that site's. Guarded: a loopback server, and any server without an API token (a token-less
    // server is only meant to be reached by its operator, so a rebinding page would get everything), plus any server
    // with BLAST_ALLOWED_HOSTS set. A server with a token is safe anyway: the page never has it.
    const allowed = secrets.get(ctx.server)?.allowedHosts ?? [];
    if (!ctx.server.loopback && ctx.server.authRequired && !allowed.length) return true;
    const raw = header(ctx, 'host');
    if (!raw) return true; // HTTP/1.0 clients; browsers always send Host
    const name = hostName(raw);
    if (isLoopbackHost(name) || name === '0.0.0.0' || allowed.includes(name)) return true;
    // Reached by its address or its own bound name: a rebinding page always uses a domain name it controls.
    if (!ctx.server.loopback && (net.isIP(name) || name === hostName(ctx.server.host))) return true;
    return deny(
      ctx,
      403,
      `Host "${name.slice(0, 80)}" is not allowed on this server (DNS rebinding guard: ${ctx.server.loopback ? 'a loopback server' : 'a server without BLAST_API_TOKEN'} answers only to its address, loopback names and BLAST_ALLOWED_HOSTS). Add it to BLAST_ALLOWED_HOSTS if you really use it.`,
    );
  },
});

/** A request another site's page made the browser send (Sec-Fetch-Site, else a foreign Origin), or null. */
function crossSite(ctx: Ctx): string | null {
  // Browsers set Sec-Fetch-Site themselves (scripts cannot), so when it is there it decides; else Origin does.
  const site = header(ctx, 'sec-fetch-site');
  if (site) return site === 'same-origin' || site === 'none' ? null : `Sec-Fetch-Site: ${site.slice(0, 20)}`;
  const origin = header(ctx, 'origin');
  if (origin && origin.toLowerCase() !== ownOrigin(ctx)) return 'a foreign Origin';
  return null;
}

registerMiddleware({
  id: 'core:origin',
  order: 10,
  handle: (ctx) => {
    // Refused from another site, with or without a token: every state-changing method, every write route (a GET with
    // write: true spends or changes things too), and the page's own requests to the API that are not top-level
    // navigations (an <img> or fetch() can make a GET that probes a chain or stores rows; a link to an export still
    // opens, and reads nothing the page could see). Top-level: an <iframe>, <embed> or <object> navigates too
    // (Sec-Fetch-Mode: navigate), as often as the page likes and out of the user's sight; only a document is the
    // user's own tab.
    const api = !!ctx.route && !ctx.route.public && isApi(ctx.url.pathname);
    const navigate = header(ctx, 'sec-fetch-mode') === 'navigate' && header(ctx, 'sec-fetch-dest') === 'document';
    if (SAFE.has(ctx.method) && !isWriteRoute(ctx) && !(api && !navigate)) return true;
    const why = crossSite(ctx);
    if (!why) return true;
    if (!SAFE.has(ctx.method) || isWriteRoute(ctx)) return deny(ctx, 403, `Cross-site ${ctx.method} refused (${why}).`);
    return deny(ctx, 403, `Cross-site API request refused (${why}): open it from this app, or call it from a script.`);
  },
});

registerMiddleware({
  id: 'core:auth',
  order: 20,
  handle: (ctx) => {
    const sec = secrets.get(ctx.server);
    if (!sec || (!sec.apiToken && !sec.adminToken)) {
      ctx.auth = { via: 'none', admin: true };
      return true;
    }
    const r = ctx.route;
    // Decided by the route that will answer (not by how the path is spelled): every route unless marked public.
    const needsToken = r ? !r.public : isApi(ctx.url.pathname);
    if (!r && !needsToken) return true; // static files: public, so the app can show the sign-in page
    const auth = resolveAuth(ctx, sec);
    const bearer = auth.via === 'bearer';
    if (bearer) {
      const g = guessingBlocked(ctx);
      if (g.blocked) return tooManyFailures(ctx, g.retryAfterSec);
      if (!auth.access) countFailure(ctx);
    }
    const generalAccess = auth.access === 'admin' || auth.access === 'reader';
    // Keep an LP-only session anonymous for general handlers. Its credential applies only to opted-in GET reads.
    ctx.auth = { via: generalAccess ? auth.via : 'none', admin: !sec.adminToken || auth.access === 'admin' };
    if (auth.access === 'lpViewer' && r?.lpViewer && (ctx.method === 'GET' || ctx.method === 'HEAD') && !isWriteRoute(ctx)) {
      ctx.auth.lpViewer = true;
      return true;
    }
    if (!needsToken) return true; // a public route: the handler may look at ctx.auth, nobody is turned away
    if (sec.apiToken && !generalAccess)
      return deny(
        ctx,
        401,
        auth.access === 'lpViewer' ? 'This endpoint requires a general access or admin token.' : bearer ? 'Invalid token.' : auth.expired ? 'Your session expired or was signed out: sign in again at /login.' : 'Authentication required: send Authorization: Bearer <token>, or sign in at /login in the browser.',
        { 'www-authenticate': 'Bearer realm="blast-radius"' },
      );
    const write = isWriteRoute(ctx);
    if (write && sec.adminToken && !ctx.auth.admin)
      return deny(ctx, auth.access ? 403 : 401, 'This action needs the admin token (BLAST_ADMIN_TOKEN): send it as Authorization: Bearer <token>, or sign in with it at /login.');
    if (ctx.auth.via === 'cookie' && (write || !SAFE.has(ctx.method)) && !sameOriginProven(ctx))
      return deny(ctx, 403, 'Cookie-authenticated requests that change state must come from this site (same-origin). Scripts should use Authorization: Bearer.');
    return true;
  },
});

registerMiddleware({
  id: 'core:rate-limit',
  order: 30,
  handle: (ctx) => {
    const r = ctx.route;
    if (!r?.rateLimit || !rateLimitsOn(ctx.server)) return true;
    const { ok, retryAfterSec } = limiterFor(limiters, ctx.server).hit(`${ipKey(ctx.ip)}|${r.method} ${r.path.source}`, r.rateLimit);
    if (ok) return true;
    return deny(ctx, 429, `Too many requests: at most ${r.rateLimit} per minute for ${r.method} ${ctx.url.pathname.slice(0, 80)}. Try again in ${retryAfterSec} s.`, {
      'retry-after': String(retryAfterSec),
    });
  },
});

/** A weighted per-client budget on one server (e.g. fresh valuations per minute). Throws nothing: returns the verdict. */
export function takeBudget(server: ServerInfo, name: string, ip: string, amount: number, perMinute: number): { ok: boolean; retryAfterSec: number } {
  let byName = budgets.get(server);
  if (!byName) {
    byName = new Map();
    budgets.set(server, byName);
  }
  let l = byName.get(name);
  if (!l) {
    l = new RateLimiter();
    byName.set(name, l);
  }
  return l.hit(ipKey(ip), perMinute, 60_000, amount);
}
const budgets = new WeakMap<ServerInfo, Map<string, RateLimiter>>();

/**
 * Callers exempt from cost limits: everyone on a plain local server, and the admin token's holder when an admin token
 * is configured. Everyone else (API-token readers, a public token-less server) is limited.
 */
export const costExempt = (ctx: Ctx): boolean => localTrusted(ctx.server) || (ctx.server.adminRequired && ctx.auth.admin);

/** ctx.cost for one request: read once auth is decided (the handler runs after the core auth middleware). */
export function costFor(ctx: Ctx): CostCtx {
  return {
    get exempt() {
      return costExempt(ctx);
    },
    take: (name, amount, perMinute) => {
      if (costExempt(ctx)) return true;
      const n = Number(amount);
      const limit = Number(perMinute);
      if (!(Number.isFinite(n) && n > 0)) return true;
      if (!(Number.isFinite(limit) && limit > 0)) return false;
      return takeBudget(ctx.server, `ext:${String(name).slice(0, 80)}`, ctx.ip, n, limit).ok;
    },
  };
}

/* ------------------------------------------------------------------ login */

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/style.css"></head><body><main class="login"><h1>${title}</h1>${body}</main></body></html>`;

const form = (note: string) =>
  `${note ? `<p>${note}</p>` : ''}<form method="post" action="/login"><label for="token">Access token</label> <input id="token" name="token" type="password" autocomplete="current-password" required autofocus> <button type="submit">Sign in</button></form><p>Signing in sets an HttpOnly session cookie holding a random id, never the token itself.</p>`;

function cookieHeader(ctx: Ctx, name: string, value: string, maxAge: number): string {
  const secure = ctx.server.trustProxy && firstHop(header(ctx, 'x-forwarded-proto')) === 'https' ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

const HTML = 'text/html; charset=utf-8';

/** The token from a sign-in post: a form field, or {"token": "..."} as JSON. */
async function postedToken(ctx: Ctx): Promise<{ token: string; json: boolean }> {
  const buf = await readBody(ctx.req, 16 * 1024);
  const type = String(ctx.req.headers['content-type'] ?? '').toLowerCase();
  const text = buf.toString('utf8');
  if (type.startsWith('application/json')) {
    try {
      const b = JSON.parse(text);
      return { token: typeof b?.token === 'string' ? b.token.trim() : '', json: true };
    } catch {
      return { token: '', json: true };
    }
  }
  return { token: (new URLSearchParams(text).get('token') ?? '').trim(), json: false };
}

registerRoutes([
  {
    method: 'GET',
    path: /^\/login$/,
    public: true,
    rateLimit: 20,
    describe: 'The sign-in form (tokens are posted, never put in a URL)',
    handler: (ctx) => {
      const sec = secrets.get(ctx.server);
      if (!sec || (!sec.apiToken && !sec.adminToken)) return ctx.send(302, '', 'text/plain; charset=utf-8', { location: '/' });
      // A token in the URL ends up in proxy logs and browser history: never use it, and get it out of the address bar.
      if (ctx.url.searchParams.has('token')) return ctx.send(303, '', 'text/plain; charset=utf-8', { location: '/login?moved=1' });
      const note = ctx.url.searchParams.has('moved') ? 'Tokens in links are not accepted (they end up in logs and browser history). Paste the token here instead.' : '';
      ctx.send(200, page('Sign in', form(note)), HTML);
    },
  },
  {
    method: 'POST',
    path: /^\/login$/,
    public: true,
    write: false,
    rateLimit: 20,
    describe: 'Exchange a posted token (form field or JSON {"token"}) for an HttpOnly session cookie',
    handler: async (ctx) => {
      const sec = secrets.get(ctx.server);
      if (!sec || (!sec.apiToken && !sec.adminToken)) return ctx.send(303, '', 'text/plain; charset=utf-8', { location: '/' });
      const g = guessingBlocked(ctx);
      if (g.blocked) return void tooManyFailures(ctx, g.retryAfterSec);
      const { token, json } = await postedToken(ctx);
      const access = tokenAccess(token, sec);
      if (!access) {
        if (token) countFailure(ctx);
        return json
          ? ctx.send(401, { error: token ? 'That token is not valid for this server.' : 'Send {"token": "..."}' })
          : ctx.send(401, page('Sign in failed', form(token ? 'That token is not valid for this server.' : 'Enter the access token.')), HTML);
      }
      const sid = createSession(token, access === 'admin');
      const cookies = [cookieHeader(ctx, COOKIE, sid, SESSION_DAYS * 86400), cookieHeader(ctx, LEGACY_COOKIE, '', 0)];
      const lpViewer = access === 'lpViewer';
      if (json) return ctx.send(200, { ok: true, admin: !lpViewer && (access === 'admin' || !sec.adminToken), ...(lpViewer ? { lpViewer: true } : {}) }, undefined, { 'set-cookie': cookies });
      ctx.send(303, '', 'text/plain; charset=utf-8', { location: lpViewer ? '/#/functions' : '/', 'set-cookie': cookies });
    },
  },
  {
    method: 'GET',
    path: /^\/logout$/,
    public: true,
    rateLimit: 20,
    describe: 'End the session (revoked on the server), clear the cookie, then go to /',
    handler: (ctx) => {
      const sid = parseCookies(header(ctx, 'cookie'))[COOKIE];
      if (sid && secrets.get(ctx.server)) revokeSession(sid);
      ctx.send(302, '', 'text/plain; charset=utf-8', { location: '/', 'set-cookie': [cookieHeader(ctx, COOKIE, '', 0), cookieHeader(ctx, LEGACY_COOKIE, '', 0)] });
    },
  },
]);
