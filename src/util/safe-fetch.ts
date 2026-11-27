/**
 * safeFetch: outbound HTTP for URLs that come from data or users (security.txt on a project's website, webhook
 * targets, links found in labels). It refuses to reach anything that is not a public internet address, so a hostile
 * URL cannot make the server talk to itself, the local network, or a cloud metadata endpoint (SSRF).
 *
 * - https only, unless allowHttp. URLs with credentials, or schemes other than http(s), are refused.
 * - The host name is resolved once; EVERY address it resolves to must be public, and the connection is pinned to the
 *   checked address (no second lookup, so DNS rebinding cannot swap in a private address between check and connect).
 *   TLS still verifies the certificate against the host name.
 * - Redirects are followed by hand (default 3 hops); each hop is checked the same way. An https -> http downgrade is
 *   refused unless allowHttp. Authorization and Cookie headers are dropped when a redirect changes origin.
 * - One deadline for the whole request including redirects (default 8 s), and a body cap (default 256 KiB).
 * - allowPrivate lifts the address check for that call: a caller that means to reach a private address (a local
 *   test receiver) passes it from its own, scoped setting (watch: BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE). The process-wide
 *   env BLAST_SAFE_FETCH_ALLOW_PRIVATE=1 is honoured only under the test runner (node --test sets NODE_TEST_CONTEXT):
 *   anywhere else it would open every fetch, security.txt lookups for domains taken from chain data included, to
 *   loopback, LAN and cloud-metadata addresses. The server warns at start when it is set (privateFetchEnvNote).
 *
 * Fixed, well-known API hosts (DefiLlama) can keep using fetchJson from util/async.ts; Blockscout goes through its own
 * client, src/sources/blockscout.ts.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

export type SafeFetchOptions = {
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Deadline for the whole request, redirects included. Default 8000. */
  timeoutMs?: number;
  /** Largest response body accepted (after decompression). Default 262144 (256 KiB). */
  maxBytes?: number;
  /** Redirect hops to follow. Default 3; 0 returns the 3xx response itself. */
  maxRedirects?: number;
  /** Allow plain http: URLs (and https -> http redirects). Default false. */
  allowHttp?: boolean;
  /** Allow loopback, private, link-local and other non-public addresses. Default false. Tests only. */
  allowPrivate?: boolean;
  /**
   * An answer longer than maxBytes is cut there instead of failing with 'too-large': the response carries its status
   * with the first maxBytes bytes (a compressed body that was cut is returned empty) and `truncated: true`. For callers
   * that need the status line and only an excerpt of the body (webhook deliveries).
   */
  truncate?: boolean;
  signal?: AbortSignal;
};

export type SafeFetchResponse = {
  status: number;
  ok: boolean;
  /** Final URL, after redirects. */
  url: string;
  redirected: boolean;
  /** Lower-case header names; repeated headers joined with ', '. */
  headers: Record<string, string>;
  body: Buffer;
  /** The body was cut at maxBytes (only with the truncate option). */
  truncated?: boolean;
  text: () => string;
  json: () => unknown;
};

export type SafeFetchErrorCode = 'bad-url' | 'blocked' | 'dns' | 'timeout' | 'too-large' | 'redirects' | 'network' | 'aborted';

export class SafeFetchError extends Error {
  code: SafeFetchErrorCode;
  constructor(code: SafeFetchErrorCode, message: string) {
    super(message);
    this.name = 'SafeFetchError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------------------------------- address checks */

type Cidr = { bytes: number[]; bits: number };

function ipv4Bytes(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function ipv6Bytes(input: string): number[] | null {
  let ip = input;
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  // An embedded dotted IPv4 tail (::ffff:1.2.3.4) becomes two hextets.
  const lastColon = ip.lastIndexOf(':');
  if (ip.includes('.', lastColon)) {
    const v4 = ipv4Bytes(ip.slice(lastColon + 1));
    if (!v4) return null;
    ip = `${ip.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string) => (s === '' ? [] : s.split(':'));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    out.push(n >> 8, n & 0xff);
  }
  return out.length === 16 ? out : null;
}

function cidr(spec: string): Cidr {
  const [addr, bits] = spec.split('/');
  const bytes = addr.includes(':') ? ipv6Bytes(addr) : ipv4Bytes(addr);
  if (!bytes) throw new Error(`bad CIDR ${spec}`);
  return { bytes, bits: Number(bits) };
}

function inCidr(bytes: number[], c: Cidr): boolean {
  if (bytes.length !== c.bytes.length) return false;
  let bits = c.bits;
  for (let i = 0; i < bytes.length && bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((bytes[i] & mask) !== (c.bytes[i] & mask)) return false;
  }
  return true;
}

/** IPv4 ranges that are not the public internet (RFC 6890 special-purpose registry, plus multicast and reserved). */
const V4_BLOCKED = [
  '0.0.0.0/8', // "this network"
  '10.0.0.0/8', // private
  '100.64.0.0/10', // carrier-grade NAT (also Alibaba's metadata 100.100.100.200)
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local (cloud metadata 169.254.169.254)
  '172.16.0.0/12', // private
  '192.0.0.0/24', // IETF protocol assignments
  '192.0.2.0/24', // TEST-NET-1
  '192.88.99.0/24', // 6to4 relay anycast (deprecated)
  '192.168.0.0/16', // private
  '198.18.0.0/15', // benchmarking
  '198.51.100.0/24', // TEST-NET-2
  '203.0.113.0/24', // TEST-NET-3
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved, and 255.255.255.255 broadcast
].map(cidr);

/** IPv6 ranges that are not the public internet. IPv4-mapped and NAT64 addresses are judged by their IPv4 part. */
const V6_BLOCKED = [
  '::/128', // unspecified
  '::1/128', // loopback
  '::/96', // IPv4-compatible (deprecated)
  '64:ff9b:1::/48', // local-use NAT64
  '100::/64', // discard-only
  '2001::/23', // IETF protocol assignments (Teredo, ORCHID, ...)
  '2001:db8::/32', // documentation
  '2002::/16', // 6to4
  'fc00::/7', // unique local (AWS metadata fd00:ec2::254)
  'fe80::/10', // link-local
  'fec0::/10', // site-local (deprecated)
  'ff00::/8', // multicast
].map(cidr);
const V4_MAPPED = cidr('::ffff:0:0/96');
const NAT64 = cidr('64:ff9b::/96');

/** True when `ip` (an IPv4 or IPv6 literal) is a public internet address. Anything unparsable is not. */
export function isPublicIp(ip: string): boolean {
  const s = String(ip ?? '').trim().replace(/^\[|\]$/g, '');
  const kind = net.isIP(s.split('%')[0]);
  if (kind === 4) {
    const b = ipv4Bytes(s);
    return !!b && !V4_BLOCKED.some((c) => inCidr(b, c));
  }
  if (kind === 6) {
    const b = ipv6Bytes(s);
    if (!b) return false;
    if (inCidr(b, V4_MAPPED) || inCidr(b, NAT64)) return isPublicIp(b.slice(12).join('.'));
    return !V6_BLOCKED.some((c) => inCidr(b, c));
  }
  return false;
}

/* ------------------------------------------------------------------------------------------------ fetching */

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const DEFAULTS = { timeoutMs: 8000, maxBytes: 256 * 1024, maxRedirects: 3 };
const UA = 'blast-radius/1 (+safe-fetch)';

/** BLAST_SAFE_FETCH_ALLOW_PRIVATE=1, under the test runner only (see the module comment). */
const envAllowsPrivate = () => process.env.BLAST_SAFE_FETCH_ALLOW_PRIVATE === '1' && !!process.env.NODE_TEST_CONTEXT;
const privateAllowed = (o: SafeFetchOptions) => o.allowPrivate === true || envAllowsPrivate();

/**
 * A line for the server's start log when BLAST_SAFE_FETCH_ALLOW_PRIVATE is set outside the test runner (it has no
 * effect there), else null.
 */
export function privateFetchEnvNote(): string | null {
  if (!process.env.BLAST_SAFE_FETCH_ALLOW_PRIVATE || envAllowsPrivate()) return null;
  return 'BLAST_SAFE_FETCH_ALLOW_PRIVATE is set, but it is honoured only by the test runner: outbound fetches (security.txt lookups, webhooks) still refuse loopback, LAN and cloud-metadata addresses. To send watch webhooks to a local receiver, set BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1 instead (webhooks only).';
}

function checkUrl(raw: string | URL, o: SafeFetchOptions): URL {
  let u: URL;
  try {
    u = new URL(String(raw));
  } catch {
    throw new SafeFetchError('bad-url', 'not a valid URL');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && o.allowHttp)) {
    throw new SafeFetchError('bad-url', `scheme ${u.protocol.replace(/:$/, '')} is not allowed${u.protocol === 'http:' ? ' (https only)' : ''}`);
  }
  if (u.username || u.password) throw new SafeFetchError('bad-url', 'URLs with credentials are not allowed');
  if (!u.hostname) throw new SafeFetchError('bad-url', 'URL has no host');
  return u;
}

type Pinned = { address: string; family: 4 | 6 }[];

/** Resolve the URL's host and return the addresses to connect to (all checked), refusing non-public ones. */
async function resolveHost(u: URL, o: SafeFetchOptions): Promise<Pinned> {
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const literal = net.isIP(host);
  let addrs: { address: string; family: number }[];
  if (literal) addrs = [{ address: host, family: literal }];
  else {
    try {
      addrs = await dns.promises.lookup(host, { all: true });
    } catch (e) {
      throw new SafeFetchError('dns', `cannot resolve ${host}: ${(e as NodeJS.ErrnoException).code ?? 'lookup failed'}`);
    }
  }
  if (!addrs.length) throw new SafeFetchError('dns', `cannot resolve ${host}`);
  if (!privateAllowed(o)) {
    const bad = addrs.find((a) => !isPublicIp(a.address));
    if (bad) throw new SafeFetchError('blocked', `${host} resolves to a non-public address (${bad.address})`);
  }
  return addrs.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
}

type Hop = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; truncated?: boolean };

function requestOnce(
  u: URL,
  pinned: Pinned,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  maxBytes: number,
  signal: AbortSignal,
  truncate = false,
): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    // Every lookup Node makes for this request (one, for the host name) returns the checked addresses, so the
    // connection can only go to them (Node's happy-eyeballs tries them in order when asked for all).
    const lookup = (_host: string, opts: { all?: boolean } | number | undefined, cb: (...a: unknown[]) => void) => {
      if (typeof opts === 'object' && opts?.all) cb(null, pinned.map((p) => ({ address: p.address, family: p.family })));
      else cb(null, pinned[0].address, pinned[0].family);
    };
    const req = lib.request(
      {
        protocol: u.protocol,
        host: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port || undefined,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        agent: false,
        lookup: lookup as never,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (REDIRECTS.has(status) || method === 'HEAD') {
          res.resume();
          res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.alloc(0) }));
          res.on('error', reject);
          return;
        }
        const declared = Number(res.headers['content-length']);
        if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          reject(new SafeFetchError('too-large', `response is ${declared} bytes (limit ${maxBytes})`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          if (size + c.length > maxBytes) {
            if (truncate) {
              chunks.push(c.subarray(0, maxBytes - size));
              res.destroy();
              resolve({ status, headers: res.headers, body: Buffer.concat(chunks), truncated: true });
              return;
            }
            res.destroy();
            reject(new SafeFetchError('too-large', `response exceeds ${maxBytes} bytes`));
            return;
          }
          size += c.length;
          chunks.push(c);
        });
        res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function decode(body: Buffer, encoding: string | undefined, maxBytes: number): Buffer {
  const enc = String(encoding ?? '').trim().toLowerCase();
  if (!enc || enc === 'identity') return body;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(body, { maxOutputLength: maxBytes });
    if (enc === 'deflate') return zlib.inflateSync(body, { maxOutputLength: maxBytes });
    if (enc === 'br') return zlib.brotliDecompressSync(body, { maxOutputLength: maxBytes });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') throw new SafeFetchError('too-large', `decoded response exceeds ${maxBytes} bytes`);
    throw new SafeFetchError('network', `cannot decode ${enc} response`);
  }
  throw new SafeFetchError('network', `unsupported content-encoding ${enc}`);
}

const flatHeaders = (h: http.IncomingHttpHeaders): Record<string, string> =>
  Object.fromEntries(Object.entries(h).filter(([, v]) => v !== undefined).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v)]));

/** Fetch a URL that came from data or a user, refusing non-public destinations. See the module comment. */
export async function safeFetch(url: string | URL, opts: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
  const timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULTS.timeoutMs);
  const maxBytes = Math.max(1, opts.maxBytes ?? DEFAULTS.maxBytes);
  const maxRedirects = Math.max(0, opts.maxRedirects ?? DEFAULTS.maxRedirects);
  let method: string = opts.method ?? 'GET';
  if (!['GET', 'HEAD', 'POST'].includes(method)) throw new SafeFetchError('bad-url', `method ${method} is not allowed`);
  let body = method === 'POST' ? (opts.body ?? '') : undefined;

  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const onAbort = () => ctl.abort();
  if (opts.signal?.aborted) ctl.abort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });

  const baseHeaders: Record<string, string> = { 'user-agent': UA, accept: '*/*', 'accept-encoding': 'identity' };
  for (const [k, v] of Object.entries(opts.headers ?? {})) baseHeaders[k.toLowerCase()] = String(v);

  try {
    let current = checkUrl(url, opts);
    let headers = { ...baseHeaders };
    for (let hop = 0; ; hop++) {
      if (ctl.signal.aborted) throw new SafeFetchError(timedOut ? 'timeout' : 'aborted', timedOut ? `timed out after ${timeoutMs} ms` : 'aborted');
      const pinned = await resolveHost(current, opts);
      const sendHeaders = { ...headers };
      if (body !== undefined) sendHeaders['content-length'] = String(Buffer.byteLength(body));
      let res: Hop;
      try {
        res = await requestOnce(current, pinned, method, sendHeaders, body, maxBytes, ctl.signal, opts.truncate === true);
      } catch (e) {
        if (e instanceof SafeFetchError) throw e;
        if (ctl.signal.aborted) throw new SafeFetchError(timedOut ? 'timeout' : 'aborted', timedOut ? `timed out after ${timeoutMs} ms` : 'aborted');
        const err = e as NodeJS.ErrnoException;
        throw new SafeFetchError('network', `${current.host}: ${err.code ?? err.message}`);
      }

      if (REDIRECTS.has(res.status) && maxRedirects > 0) {
        if (hop >= maxRedirects) throw new SafeFetchError('redirects', `more than ${maxRedirects} redirects`);
        const loc = res.headers.location;
        if (!loc) throw new SafeFetchError('network', `redirect ${res.status} without a Location header`);
        let next: URL;
        try {
          next = new URL(String(loc), current);
        } catch {
          throw new SafeFetchError('bad-url', 'redirect to an invalid URL');
        }
        if (current.protocol === 'https:' && next.protocol === 'http:' && !opts.allowHttp) throw new SafeFetchError('bad-url', 'redirect from https to http refused');
        next = checkUrl(next, opts);
        if (next.origin !== current.origin) {
          delete headers.authorization;
          delete headers.cookie;
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
          delete headers['content-type'];
        }
        current = next;
        continue;
      }

      const enc = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      // A compressed body that was cut cannot be decoded: its status is what the caller asked for.
      const decoded = res.truncated && enc && enc !== 'identity' ? Buffer.alloc(0) : decode(res.body, res.headers['content-encoding'] as string | undefined, maxBytes);
      const out: SafeFetchResponse = {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        url: current.toString(),
        redirected: hop > 0,
        headers: flatHeaders(res.headers),
        body: decoded,
        ...(res.truncated ? { truncated: true } : {}),
        text: () => decoded.toString('utf8'),
        json: () => JSON.parse(decoded.toString('utf8')),
      };
      return out;
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
