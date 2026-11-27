/**
 * security.txt (RFC 9116): parse a file, and fetch one from a project's website through safeFetch only.
 *
 * Fetching: https://<domain>/.well-known/security.txt, then https://<domain>/security.txt (the legacy location).
 * https only, public addresses only (safeFetch refuses private, loopback and metadata addresses and re-checks every
 * redirect), at most 32 KB, 5 s per attempt, 3 redirects. An HTML page (a site's soft 404) or a text file without a
 * Contact field is not a security.txt.
 *
 * Parsing tolerates a PGP cleartext-signed file (the signature is reported, not verified), comments, CRLF line ends
 * and unknown fields. It flags an expired or missing Expires, a Canonical list that does not include the URL the file
 * was read from, Contact values that are not mailto:/https:/tel:, and a Content-Type other than text/plain.
 */
import { safeFetch, SafeFetchError, type SafeFetchErrorCode, type SafeFetchOptions, type SafeFetchResponse } from '../../util/safe-fetch.ts';
import { LIMITS, classifyContact, cleanText, parseDomain, parseHttpsUrl, type ContactKind } from './util.ts';

export type SecurityTxt = {
  /** Contact values as written (after trimming), in file order. */
  contacts: { kind: ContactKind; value: string }[];
  expires: string | null;
  /** Unix seconds, when Expires parses. */
  expiresAt: number | null;
  expired: boolean;
  encryption: string[];
  policy: string[];
  acknowledgments: string[];
  preferredLanguages: string[];
  canonical: string[];
  hiring: string[];
  /** The file is PGP cleartext-signed. The signature is not verified. */
  signed: boolean;
  /** Canonical is present and does not list the URL the file was read from. */
  canonicalMismatch: boolean;
  /** Problems a reader should know about, in plain words. */
  issues: string[];
};

export type SecurityTxtStatus = 'ok' | 'not-found' | 'invalid' | 'error' | 'blocked';

export type SecurityTxtFetch = {
  domain: string;
  status: SecurityTxtStatus;
  /** URL the file was read from (after redirects), or the last URL tried. */
  url: string | null;
  parsed: SecurityTxt | null;
  raw: string | null;
  error: string | null;
  /**
   * Why the last attempt failed (safeFetch's code, 'network' for anything else), null when it did not. Lets a caller
   * leave out of the cache a failure that was its own doing: 'aborted', or a 'timeout' it shortened to fit a deadline.
   */
  errorCode?: SafeFetchErrorCode | null;
};

const MAX_VALUES = 10;
const VALUE_MAX = 300;

/** Test seam: tests replace io.safeFetch; the feature never calls safeFetch any other way. */
export const io: { safeFetch: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse> } = { safeFetch };

/** Strip a PGP cleartext signature wrapper: returns the signed text (dash-escaping undone) and whether it was signed. */
export function unwrapPgp(text: string): { body: string; signed: boolean } {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === '-----BEGIN PGP SIGNED MESSAGE-----');
  if (start < 0) return { body: text, signed: false };
  let i = start + 1;
  while (i < lines.length && lines[i].trim() !== '') i++; // armor headers ("Hash: SHA512") up to the blank line
  const out: string[] = [];
  for (i++; i < lines.length; i++) {
    if (lines[i].trim() === '-----BEGIN PGP SIGNATURE-----') break;
    out.push(lines[i].startsWith('- ') ? lines[i].slice(2) : lines[i]);
  }
  return { body: out.join('\n'), signed: true };
}

const sameUrl = (a: string, b: string) => {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.protocol === y.protocol && x.host.toLowerCase() === y.host.toLowerCase() && x.pathname === y.pathname;
  } catch {
    return false;
  }
};

/**
 * Parse a security.txt file. Returns null when the text has no valid Contact field (then it is not a security.txt).
 * `url` is where the file was read from (for the Canonical check); `now` is unix seconds (for Expires).
 */
export function parseSecurityTxt(text: string, opts: { url?: string | null; now?: number } = {}): SecurityTxt | null {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const { body, signed } = unwrapPgp(String(text ?? '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n'));
  const fields = new Map<string, string[]>();
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const m = /^([A-Za-z][A-Za-z0-9-]{0,40})\s*:\s*(.*)$/.exec(t);
    if (!m) continue;
    const name = m[1].toLowerCase();
    const value = m[2].trim();
    if (!value) continue;
    const list = fields.get(name) ?? [];
    if (list.length < MAX_VALUES * 2) list.push(value.slice(0, 2000));
    fields.set(name, list);
  }
  const issues: string[] = [];
  const get = (name: string) => fields.get(name) ?? [];
  const urls = (name: string, label: string, schemes: RegExp = /^https:/i) => {
    const out: string[] = [];
    for (const v of get(name)) {
      if (!schemes.test(v)) {
        issues.push(`${label} "${cleanText(v, 60)}" is not an https URL`);
        continue;
      }
      const u = /^https:/i.test(v) ? parseHttpsUrl(v, VALUE_MAX) : cleanText(v, VALUE_MAX);
      if (u && out.length < MAX_VALUES) out.push(u);
    }
    return out;
  };

  const contacts: { kind: ContactKind; value: string }[] = [];
  for (const v of get('contact')) {
    if (contacts.length >= MAX_VALUES) break;
    if (/^mailto:/i.test(v) || /^https:/i.test(v)) {
      const c = classifyContact(v);
      if (c && c.kind !== 'other') contacts.push(c);
      else issues.push(`Contact "${cleanText(v, 60)}" is not a valid mailto: or https: URI`);
    } else if (/^tel:/i.test(v)) {
      contacts.push({ kind: 'other', value: cleanText(v, VALUE_MAX) });
    } else if (/^http:/i.test(v)) {
      issues.push(`Contact "${cleanText(v, 60)}" uses http: (RFC 9116 asks for https:)`);
      contacts.push({ kind: 'other', value: cleanText(v, VALUE_MAX) });
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(v) && !parseEmailLike(v)) {
      issues.push(`Contact "${cleanText(v, 60)}" is not a valid mailto: or https: URI (dropped)`);
    } else {
      // A bare address or URL is common in the wild; keep it, but say the file does not follow the RFC.
      const c = classifyContact(v);
      if (c) {
        contacts.push(c);
        issues.push(`Contact "${cleanText(v, 60)}" has no URI scheme (mailto:, https: or tel:)`);
      }
    }
  }
  if (!contacts.length) return null;

  const expiresRaw = get('expires');
  let expires: string | null = null;
  let expiresAt: number | null = null;
  let expired = false;
  if (!expiresRaw.length) issues.push('no Expires field (RFC 9116 requires one)');
  else {
    if (expiresRaw.length > 1) issues.push('Expires appears more than once');
    expires = cleanText(expiresRaw[0], 64);
    const t = Date.parse(expires);
    if (Number.isFinite(t)) {
      expiresAt = Math.floor(t / 1000);
      expired = expiresAt < now;
      if (expired) issues.push(`expired on ${new Date(t).toISOString().slice(0, 10)}`);
      else if (expiresAt - now > 366 * 86400) issues.push('Expires is more than a year away (RFC 9116 recommends less)');
    } else issues.push(`Expires "${expires}" is not a date`);
  }

  const canonical = urls('canonical', 'Canonical');
  const url = opts.url ?? null;
  const canonicalMismatch = !!url && canonical.length > 0 && !canonical.some((c) => sameUrl(c, url));
  if (canonicalMismatch) issues.push(`Canonical does not list ${cleanText(url, 120)}, where the file was read from`);

  const langs = get('preferred-languages')
    .flatMap((v) => v.split(','))
    .map((s) => cleanText(s, 16))
    .filter((s) => /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/.test(s))
    .slice(0, MAX_VALUES);

  return {
    contacts,
    expires,
    expiresAt,
    expired,
    encryption: urls('encryption', 'Encryption', /^(https:|openpgp4fpr:|dns:)/i),
    policy: urls('policy', 'Policy'),
    acknowledgments: urls('acknowledgments', 'Acknowledgments').concat(urls('acknowledgements', 'Acknowledgements')).slice(0, MAX_VALUES),
    preferredLanguages: langs,
    canonical,
    hiring: urls('hiring', 'Hiring'),
    signed,
    canonicalMismatch,
    issues: issues.slice(0, 20),
  };
}

/** "user@host" has no scheme even though it may contain a colon later on. */
const parseEmailLike = (v: string) => /^[^\s:@]+@/.test(v);

const looksLikeHtml = (ct: string, text: string) => /html|xml/i.test(ct) || /^\s*</.test(text);

/**
 * Fetch and parse a domain's security.txt: the RFC location first, then the legacy one. Never throws for network
 * trouble: the outcome is in `status` (ok, not-found, invalid, error, blocked).
 */
export async function fetchSecurityTxt(domainInput: string, opts: { signal?: AbortSignal; timeoutMs?: number; now?: number } = {}): Promise<SecurityTxtFetch> {
  const domain = parseDomain(domainInput);
  if (!domain) return { domain: cleanText(domainInput, LIMITS.domain), status: 'invalid', url: null, parsed: null, raw: null, error: 'not a domain name' };
  let status: SecurityTxtStatus = 'not-found';
  let lastUrl: string | null = null;
  let error: string | null = null;
  let errorCode: SafeFetchErrorCode | null = null;
  for (const path of ['/.well-known/security.txt', '/security.txt']) {
    if (opts.signal?.aborted) return { domain, status: 'error', url: lastUrl, parsed: null, raw: null, error: 'aborted', errorCode: 'aborted' };
    const url = `https://${domain}${path}`;
    lastUrl = url;
    let res: SafeFetchResponse;
    try {
      res = await io.safeFetch(url, {
        timeoutMs: opts.timeoutMs ?? 5000,
        maxBytes: LIMITS.securityTxtBytes,
        maxRedirects: 3,
        signal: opts.signal,
        headers: { accept: 'text/plain, */*;q=0.1' },
      });
    } catch (e) {
      const code: SafeFetchErrorCode = e instanceof SafeFetchError ? e.code : opts.signal?.aborted ? 'aborted' : 'network';
      const msg = cleanText((e as Error)?.message ?? String(e), 200);
      if (code === 'blocked' || code === 'bad-url') return { domain, status: 'blocked', url, parsed: null, raw: null, error: msg, errorCode: code };
      if (code === 'dns') return { domain, status: 'error', url, parsed: null, raw: null, error: msg, errorCode: code };
      if (code === 'aborted' || opts.signal?.aborted) return { domain, status: 'error', url, parsed: null, raw: null, error: 'aborted', errorCode: 'aborted' };
      if (code === 'too-large') {
        status = 'invalid';
        error = `larger than ${LIMITS.securityTxtBytes / 1024} KB`;
        errorCode = null;
      } else {
        if (status !== 'invalid') {
          status = 'error';
          errorCode = code;
        }
        error = msg;
      }
      continue;
    }
    lastUrl = res.url;
    if (res.status !== 200) {
      if (status !== 'invalid' && status !== 'error') status = 'not-found';
      continue;
    }
    const ct = res.headers['content-type'] ?? '';
    const text = res.text();
    if (looksLikeHtml(ct, text)) {
      if (status !== 'invalid' && status !== 'error') status = 'not-found';
      continue;
    }
    const parsed = parseSecurityTxt(text, { url: res.url, now: opts.now });
    if (!parsed) {
      status = 'invalid';
      error = 'no valid Contact field';
      continue;
    }
    if (!/^text\/plain\b/i.test(ct)) parsed.issues.push(`served as ${cleanText(ct, 60) || 'no content type'}, not text/plain`);
    return { domain, status: 'ok', url: res.url, parsed, raw: text.slice(0, LIMITS.securityTxtBytes), error: null, errorCode: null };
  }
  return { domain, status, url: lastUrl, parsed: null, raw: null, error, errorCode: status === 'error' ? errorCode : null };
}
