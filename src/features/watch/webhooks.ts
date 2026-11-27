/**
 * Webhooks: where a watchlist's alerts are POSTed, signed, through safeFetch only.
 *
 *  - Secrets are generated here (whsec_ + 32 random bytes), shown once (create, rotate) and stored encrypted
 *    (AES-256-GCM). The key is never in the database: BLAST_WATCH_SECRET_KEY when set, else a key file created next
 *    to the database file (<db>.watch-key, mode 0600). A database export or backup alone never shows a secret.
 *  - The URL is stored encrypted the same way (url_enc): Slack-, Discord- and Teams-style hook URLs are themselves
 *    the credential. The `url` column holds only its masked form, `host` the host for listings and logs.
 *  - Body: {"event": "blast-radius.alerts", "delivery": id, "watch": {"id", "name"}, "alerts": [...], "more": n,
 *    "sentAt": ISO}. Headers: X-Blast-Event, X-Blast-Delivery (one id per delivery, the same on every attempt),
 *    X-Blast-Timestamp (unix seconds of the attempt) and
 *    X-Blast-Signature: sha256=<hex HMAC-SHA256(secret, "<delivery id>.<timestamp>.<raw body>")>. The delivery id is
 *    signed, so a captured delivery cannot be replayed under a fresh id past a receiver's dedupe.
 *  - 5 s per attempt, no redirects (a 3xx is a failed delivery: a signed body is never replayed to another host),
 *    3 attempts with backoff (1 s, 4 s), definitive answers (4xx other than 408/425/429, a refused URL) not retried.
 *    10 failed deliveries in a row disable the webhook (and raise an 'error' alert). Test sends (one attempt) and
 *    answers too large to read the status of do not count.
 *  - In the server a sender service sends deliveries (several at once), so a slow receiver never holds a job slot;
 *    elsewhere (CLI runs) the run sends its own, all its webhooks at once.
 *  - A delivery carries only alerts of the watchlist it belongs to, and only while the webhook is still linked to it.
 *  - The delivery log keeps status, timing, error code and a short excerpt of the answer (control characters
 *    stripped, at most 200 characters): never the secret, never the full URL (it may carry a token).
 */
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { addSecret, errText, redact } from '../../config.ts';
import { dbFile, now, stmt, tx } from '../../db/db.ts';
import { httpError } from '../../core/registry.ts';
import { sleep } from '../../util/async.ts';
import { log } from '../../util/log.ts';
import { SafeFetchError, isPublicIp, safeFetch, type SafeFetchOptions } from '../../util/safe-fetch.ts';
import { MAX_ALERTS_PER_DELIVERY, MAX_WEBHOOKS, NAME_MAX, checkWebhookUrl, isIpLiteral, maskUrl, plainName, webhookHost } from './logic.ts';
import { alertJson, alertsByIds, insertAlert, parseJson } from './store.ts';

export const EVENT_ALERTS = 'blast-radius.alerts';
export const EVENT_TEST = 'blast-radius.test';
export const ATTEMPTS = 3;
export const ATTEMPT_TIMEOUT_MS = 5000;
export const AUTO_DISABLE_AFTER = 10;
const EXCERPT_MAX = 200;
const RESPONSE_MAX_BYTES = 64 * 1024;
/** A delivery claimed longer ago than this was left behind by a stopped process: it may be sent again. */
export const DELIVERY_LEASE_SEC = 10 * 60;

/**
 * Private (loopback, LAN) webhook targets and plain http, for local testing only: BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1.
 * Scoped to webhooks: deliveries pass safeFetch's allowPrivate themselves, so no other outbound fetch (contacts'
 * security.txt lookups, whose domains come from chain data) is opened by it. The core's BLAST_SAFE_FETCH_ALLOW_PRIVATE
 * is not read here: it would lift the guard for every fetch in the process, so the core honours it only under the test
 * runner (a server ignores it).
 */
export const privateTargetsAllowed = () => process.env.BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE === '1';

/** Base of the retry backoff in ms (1 s, then 4x that); BLAST_WATCH_WEBHOOK_BACKOFF_MS overrides it (tests). */
const backoffMs = () => {
  const n = Number(process.env.BLAST_WATCH_WEBHOOK_BACKOFF_MS);
  return Number.isFinite(n) && n >= 0 && n <= 60_000 ? n : 1000;
};

/* ------------------------------------------------------------------ secrets at rest */

const AAD = Buffer.from('blast-radius:watch-webhook-secret:v1');
/** A different AAD for URLs, so an encrypted URL can never be passed off as a secret (or the other way round). */
const URL_AAD = Buffer.from('blast-radius:watch-webhook-url:v1');
let cachedKey: { file: string; key: Buffer } | null = null;

/** Where the encryption key lives when BLAST_WATCH_SECRET_KEY is not set: next to the database file, never inside it. */
export function keyFilePath(): string | null {
  const f = dbFile();
  return f ? `${f}.watch-key` : null;
}

function secretKey(): Buffer {
  const env = process.env.BLAST_WATCH_SECRET_KEY?.trim();
  if (env) {
    if (env.length < 32) throw new Error('BLAST_WATCH_SECRET_KEY must be at least 32 characters');
    addSecret(env);
    return crypto.createHash('sha256').update(env).digest();
  }
  const file = keyFilePath();
  if (!file) throw new Error('webhook secrets need a database file: the key is kept next to it');
  if (cachedKey?.file === file) return cachedKey.key;
  let hex: string;
  try {
    hex = fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`cannot read the webhook key file ${path.basename(file)}: ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
    hex = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(file, `${hex}\n`, { mode: 0o600, flag: 'wx' });
    } catch (e2) {
      if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(`cannot create the webhook key file ${path.basename(file)}: ${(e2 as NodeJS.ErrnoException).code ?? 'error'}`);
      hex = fs.readFileSync(file, 'utf8').trim(); // another process made it first
    }
  }
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`the webhook key file ${path.basename(file)} is malformed`);
  cachedKey = { file, key: Buffer.from(hex, 'hex') };
  return cachedKey.key;
}

export const newSecret = (): string => `whsec_${crypto.randomBytes(32).toString('base64url')}`;

/** v1.<iv>.<tag>.<ciphertext>, base64url, AES-256-GCM. */
function encrypt(plain: string, aad: Buffer): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

function decrypt(enc: string, aad: Buffer, what: string): string {
  const [v, iv, tag, ct] = String(enc).split('.');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error(`unreadable ${what}`);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64url'));
    d.setAAD(aad);
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  } catch {
    throw new Error(`unreadable ${what} (the key changed or the key file was lost)${what === 'secret' ? ': rotate the secret' : ': set the URL again'}`);
  }
}

export const encryptSecret = (secret: string): string => encrypt(secret, AAD);
export function decryptSecret(enc: string): string {
  const s = decrypt(enc, AAD, 'secret');
  addSecret(s);
  return s;
}
export const encryptUrl = (url: string): string => encrypt(url, URL_AAD);
export const decryptUrl = (enc: string): string => decrypt(enc, URL_AAD, 'webhook URL');

/** The string a delivery's signature covers: "<delivery id>.<timestamp>.<raw body>". */
export const signingString = (deliveryId: string, timestamp: number | string, body: string) => `${deliveryId}.${timestamp}.${body}`;

/** The signature header value: sha256=<hex HMAC-SHA256(secret, "<delivery id>.<timestamp>.<raw body>")>. */
export function sign(secret: string, deliveryId: string, timestamp: number | string, body: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(signingString(deliveryId, timestamp, body)).digest('hex')}`;
}

/** What a receiver does: recompute the signature over the raw body and compare in constant time. */
export function verifySignature(secret: string, deliveryId: string, timestamp: string, body: string, header: string): boolean {
  const want = Buffer.from(sign(secret, deliveryId, timestamp, body));
  const got = Buffer.from(String(header ?? ''));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/* ------------------------------------------------------------------ the target, checked when saved */

type Resolver = (host: string) => Promise<string[]>;
const systemResolver: Resolver = async (host) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address);
let resolver: Resolver = systemResolver;
/** Tests only: answer DNS lookups of webhook hosts without the network (null puts the system resolver back). */
export function setResolverForTests(r: Resolver | null): void {
  resolver = r ?? systemResolver;
}
const RESOLVE_TIMEOUT_MS = 5000;

/**
 * A webhook URL as it may be stored: checkWebhookUrl (https, no credentials, no private literal, no single-label or
 * reserved name), then the name resolved once, refusing a name that does not resolve or has any non-public answer.
 * safeFetch resolves, checks and pins every address again at send time (DNS can change): that is the guard that
 * counts; this one catches mistakes and non-public names when the webhook is saved. Skipped, like safeFetch's own
 * check, when private targets are allowed (local testing).
 */
export async function checkWebhookTarget(raw: unknown): Promise<string> {
  const allowPrivate = privateTargetsAllowed();
  const url = checkWebhookUrl(raw, { allowPrivate });
  if (allowPrivate) return url;
  const host = webhookHost(new URL(url));
  if (isIpLiteral(host)) return url;
  let addrs: string[];
  let timer: NodeJS.Timeout | undefined;
  try {
    addrs = await Promise.race([
      resolver(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'ETIMEOUT' })), RESOLVE_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'lookup failed';
    throw httpError(400, `url: the host does not resolve (${String(code).slice(0, 40)}); check the name, or try again if DNS is down`);
  } finally {
    clearTimeout(timer);
  }
  if (!addrs.length) throw httpError(400, 'url: the host does not resolve');
  if (addrs.some((a) => !isPublicIp(a))) throw httpError(400, 'url: the host resolves to an address that is not on the public internet');
  return url;
}

/* ------------------------------------------------------------------ webhook rows */

type HookRow = {
  id: number;
  name: string;
  /** The masked URL (legacy rows from before url_enc: the URL itself). */
  url: string;
  /** The URL, encrypted (null on legacy rows). */
  url_enc: string | null;
  host: string | null;
  secret_enc: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  secret_at: number;
  fail_count: number;
  disabled_reason: string | null;
  last_delivery_at: number | null;
  last_status: string | null;
};

const getHook = (id: number) => stmt('SELECT * FROM watch_webhooks WHERE id = ?').get(id) as HookRow | undefined;
export function requireHook(id: number): HookRow {
  const h = getHook(id);
  if (!h) throw httpError(404, `No webhook ${id}`);
  return h;
}
export const webhookExists = (id: number) => !!stmt('SELECT 1 FROM watch_webhooks WHERE id = ?').get(id);

/** The host of a webhook (for listings and logs: never the path, which may carry a token). */
const hostOf = (h: Pick<HookRow, 'url' | 'host'>): string => {
  if (h.host) return h.host;
  try {
    return new URL(h.url).host;
  } catch {
    return '';
  }
};

/** The webhook's URL, to send to (decrypted; legacy rows hold it in clear until encryptLegacyUrls ran). */
export const hookUrl = (h: Pick<HookRow, 'url' | 'url_enc'>): string => (h.url_enc ? decryptUrl(h.url_enc) : h.url);

/** What a webhook row stores for a URL: its masked form, the encrypted URL, the host. */
const urlColumns = (url: string) => ({ url: maskUrl(url), url_enc: encryptUrl(url), host: new URL(url).host });

/** Encrypt URLs stored in clear by an earlier version (bounded per call; the tick calls it). Returns how many. */
export function encryptLegacyUrls(limit = 50): number {
  const rows = stmt('SELECT id, url FROM watch_webhooks WHERE url_enc IS NULL LIMIT ?').all(limit) as { id: number; url: string }[];
  for (const r of rows) {
    let c: ReturnType<typeof urlColumns>;
    try {
      c = urlColumns(r.url);
    } catch {
      continue; // not a URL: left as it is (deliveries to it fail with bad-url)
    }
    stmt('UPDATE watch_webhooks SET url = ?, url_enc = ?, host = ? WHERE id = ? AND url_enc IS NULL').run(c.url, c.url_enc, c.host, r.id);
  }
  return rows.length;
}

/** A webhook as the API shows it: the URL masked, never the secret. */
export function hookJson(h: HookRow) {
  return {
    id: h.id,
    name: h.name,
    url: h.url_enc ? h.url : maskUrl(h.url),
    host: hostOf(h),
    enabled: h.enabled === 1,
    createdAt: h.created_at,
    updatedAt: h.updated_at,
    secretAt: h.secret_at,
    failCount: h.fail_count,
    disabledReason: h.disabled_reason,
    lastDeliveryAt: h.last_delivery_at,
    lastStatus: h.last_status,
    watchIds: (stmt('SELECT watch_id FROM watch_list_webhooks WHERE webhook_id = ? ORDER BY watch_id').all(h.id) as { watch_id: number }[]).map((r) => r.watch_id),
  };
}
export type HookJson = ReturnType<typeof hookJson>;

export const listHooks = (): HookJson[] => (stmt('SELECT * FROM watch_webhooks ORDER BY id').all() as HookRow[]).map(hookJson);

const cleanName = (v: unknown, fallback: string) => {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v !== 'string') throw httpError(400, 'name must be a string');
  const s = plainName(v);
  if (!s) return fallback;
  if (s.length > NAME_MAX) throw httpError(400, `name: at most ${NAME_MAX} characters`);
  return s;
};

export async function createWebhook(input: { name?: unknown; url?: unknown; enabled?: unknown }): Promise<{ webhook: HookJson; secret: string }> {
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw httpError(400, 'enabled must be true or false');
  const url = await checkWebhookTarget(input.url);
  const name = cleanName(input.name, new URL(url).host);
  const secret = newSecret();
  const enc = encryptSecret(secret);
  addSecret(secret);
  const u = urlColumns(url);
  const t = now();
  const id = tx(() => {
    const n = (stmt('SELECT COUNT(*) n FROM watch_webhooks').get() as { n: number }).n;
    if (n >= MAX_WEBHOOKS) throw httpError(400, `At most ${MAX_WEBHOOKS} webhooks; delete one first`);
    return Number(
      stmt('INSERT INTO watch_webhooks(name, url, url_enc, host, secret_enc, enabled, created_at, updated_at, secret_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        name,
        u.url,
        u.url_enc,
        u.host,
        enc,
        input.enabled === false ? 0 : 1,
        t,
        t,
        t,
      ).lastInsertRowid,
    );
  });
  return { webhook: hookJson(requireHook(id)), secret };
}

export async function updateWebhook(id: number, input: Record<string, unknown>): Promise<HookJson> {
  const h = requireHook(id);
  const unknown = Object.keys(input).filter((k) => !['name', 'url', 'enabled'].includes(k));
  if (unknown.length) throw httpError(400, `unknown field ${JSON.stringify(unknown[0].slice(0, 40))} (name, url, enabled)`);
  const name = input.name === undefined ? h.name : cleanName(input.name, h.name);
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw httpError(400, 'enabled must be true or false');
  const u = input.url === undefined ? null : urlColumns(await checkWebhookTarget(input.url));
  const cur = requireHook(id); // as it is after the lookup
  const enabled = input.enabled === undefined ? cur.enabled : input.enabled ? 1 : 0;
  // Turning a webhook (back) on starts its failure count over.
  const reenabled = enabled === 1 && (cur.enabled === 0 || input.enabled === true);
  stmt(
    'UPDATE watch_webhooks SET name = ?, url = COALESCE(?, url), url_enc = COALESCE(?, url_enc), host = COALESCE(?, host), enabled = ?, updated_at = ?, fail_count = ?, disabled_reason = ? WHERE id = ?',
  ).run(
    name,
    u?.url ?? null,
    u?.url_enc ?? null,
    u?.host ?? null,
    enabled,
    now(),
    reenabled ? 0 : cur.fail_count,
    enabled === 1 ? null : (cur.disabled_reason ?? (input.enabled === false ? 'turned off' : null)),
    id,
  );
  return hookJson(requireHook(id));
}

export function rotateSecret(id: number): { webhook: HookJson; secret: string } {
  requireHook(id);
  const secret = newSecret();
  addSecret(secret);
  stmt('UPDATE watch_webhooks SET secret_enc = ?, secret_at = ?, updated_at = ? WHERE id = ?').run(encryptSecret(secret), now(), now(), id);
  return { webhook: hookJson(requireHook(id)), secret };
}

export function deleteWebhook(id: number): boolean {
  return tx(() => {
    const r = stmt('DELETE FROM watch_webhooks WHERE id = ?').run(id);
    if (!Number(r.changes)) return false;
    stmt('DELETE FROM watch_list_webhooks WHERE webhook_id = ?').run(id);
    stmt("DELETE FROM watch_deliveries WHERE webhook_id = ? AND status != 'sending'").run(id);
    return true;
  });
}

/* ------------------------------------------------------------------ deliveries */

type DeliveryRow = {
  id: string;
  webhook_id: number;
  watch_id: number | null;
  run_id: number | null;
  event: string;
  alert_ids: string;
  alert_count: number;
  more: number;
  /** unconfirmed: sent, but the answer was too large to read its status (the receiver may have accepted it). */
  status: 'pending' | 'sending' | 'ok' | 'failed' | 'skipped' | 'unconfirmed';
  attempts: number;
  http_status: number | null;
  duration_ms: number | null;
  error_code: string | null;
  error: string | null;
  response_excerpt: string | null;
  attempt_log: string | null;
  created_at: number;
  claimed_at: number | null;
  finished_at: number | null;
};

export type Attempt = { at: number; ms: number; httpStatus: number | null; code: string | null };

export function deliveryJson(d: DeliveryRow) {
  return {
    id: d.id,
    webhookId: d.webhook_id,
    watchId: d.watch_id,
    runId: d.run_id,
    event: d.event,
    alertCount: d.alert_count,
    more: d.more,
    status: d.status,
    attempts: d.attempts,
    httpStatus: d.http_status,
    durationMs: d.duration_ms,
    errorCode: d.error_code,
    error: d.error,
    responseExcerpt: d.response_excerpt,
    attemptLog: parseJson<Attempt[]>(d.attempt_log, []),
    createdAt: d.created_at,
    finishedAt: d.finished_at,
  };
}
export type DeliveryJson = ReturnType<typeof deliveryJson>;

const getDelivery = (id: string) => stmt('SELECT * FROM watch_deliveries WHERE id = ?').get(id) as DeliveryRow | undefined;
/** One delivery as the API shows it, or null. */
export const getDeliveryJson = (id: string): DeliveryJson | null => {
  const d = getDelivery(id);
  return d ? deliveryJson(d) : null;
};

export function listDeliveries(f: { webhookId?: number; watchId?: number; runId?: number; limit: number }): DeliveryJson[] {
  const where: string[] = [];
  const params: number[] = [];
  if (f.webhookId !== undefined) {
    where.push('webhook_id = ?');
    params.push(f.webhookId);
  }
  if (f.watchId !== undefined) {
    where.push('watch_id = ?');
    params.push(f.watchId);
  }
  if (f.runId !== undefined) {
    where.push('run_id = ?');
    params.push(f.runId);
  }
  const rows = stmt(`SELECT * FROM watch_deliveries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, f.limit) as DeliveryRow[];
  return rows.map(deliveryJson);
}

const deliveryId = () => crypto.randomBytes(12).toString('hex');

function insertDelivery(d: { webhookId: number; watchId: number | null; runId: number | null; event: string; alertIds: number[]; more: number }): string {
  const id = deliveryId();
  stmt(
    "INSERT INTO watch_deliveries(id, webhook_id, watch_id, run_id, event, alert_ids, alert_count, more, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
  ).run(id, d.webhookId, d.watchId, d.runId, d.event, JSON.stringify(d.alertIds), d.alertIds.length, d.more, now());
  return id;
}

/** Queue one delivery per enabled webhook of the watchlist for the alerts a run stored. Returns the delivery ids. */
export function queueDeliveries(watchId: number, runId: number | null, alertIds: number[]): string[] {
  if (!alertIds.length) return [];
  const hooks = stmt('SELECT h.id FROM watch_list_webhooks l JOIN watch_webhooks h ON h.id = l.webhook_id WHERE l.watch_id = ? AND h.enabled = 1 ORDER BY h.id').all(watchId) as { id: number }[];
  const ids = alertIds.slice(0, MAX_ALERTS_PER_DELIVERY);
  const more = alertIds.length - ids.length;
  return tx(() => hooks.map((h) => insertDelivery({ webhookId: h.id, watchId, runId, event: EVENT_ALERTS, alertIds: ids, more })));
}

/** Claim a delivery for sending (pending, or left 'sending' by a stopped process). */
function claim(id: string): boolean {
  const t = now();
  const r = stmt("UPDATE watch_deliveries SET status = 'sending', claimed_at = ? WHERE id = ? AND (status = 'pending' OR (status = 'sending' AND claimed_at < ?))").run(t, id, t - DELIVERY_LEASE_SEC);
  return Number(r.changes) > 0;
}

const excerpt = (s: string) =>
  s
    .replace(/[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]+/gu, ' ')
    .trim()
    .slice(0, EXCERPT_MAX);

/** One attempt's outcome: ok, or why not (and whether trying again could help, and whether it counts as a failure). */
type Outcome = { ok: boolean; httpStatus: number | null; code: string | null; error: string | null; excerpt: string | null; retry: boolean; counts: boolean; ms: number };

/**
 * safeFetch options for a delivery. `truncate` makes safeFetch return the status with the first maxBytes of an answer
 * that is longer, instead of failing with too-large. An answer it still cannot read (a compressed one that decodes past
 * maxBytes; or any long answer, on a safeFetch without the option) is recorded as 'too-large': unconfirmed, never
 * counted as a failure.
 */
const fetchOptions = (headers: Record<string, string>, body: string, signal: AbortSignal | undefined): SafeFetchOptions =>
  ({
    method: 'POST',
    headers,
    body,
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    maxRedirects: 0,
    maxBytes: RESPONSE_MAX_BYTES,
    allowHttp: privateTargetsAllowed(),
    allowPrivate: privateTargetsAllowed(),
    signal,
    truncate: true,
  }) as SafeFetchOptions;

async function attempt(url: string, headers: Record<string, string>, body: string, signal: AbortSignal | undefined): Promise<Outcome> {
  const t0 = Date.now();
  try {
    const res = await safeFetch(url, fetchOptions(headers, body, signal));
    const ms = Date.now() - t0;
    const text = res.status >= 300 && res.status < 400 ? '' : excerpt(res.text());
    if (res.ok) return { ok: true, httpStatus: res.status, code: null, error: null, excerpt: text || null, retry: false, counts: false, ms };
    if (res.status >= 300 && res.status < 400)
      return { ok: false, httpStatus: res.status, code: 'redirect', error: `answered ${res.status} (a redirect): webhooks never follow redirects`, excerpt: null, retry: false, counts: true, ms };
    const retry = res.status >= 500 || res.status === 408 || res.status === 425 || res.status === 429;
    return { ok: false, httpStatus: res.status, code: 'http', error: `answered HTTP ${res.status}`, excerpt: text || null, retry, counts: true, ms };
  } catch (e) {
    const ms = Date.now() - t0;
    if (e instanceof SafeFetchError) {
      if (e.code === 'too-large')
        // The receiver answered with more than 64 KiB, so its status line could not be read: it may well have accepted
        // the delivery. Not retried (the receiver got it), and not held against the webhook.
        return {
          ok: false,
          httpStatus: null,
          code: 'too-large',
          error: `the answer was larger than ${RESPONSE_MAX_BYTES / 1024} KiB, so its status could not be read (the receiver may have accepted it)`,
          excerpt: null,
          retry: false,
          counts: false,
          ms,
        };
      const retry = e.code === 'dns' || e.code === 'timeout' || e.code === 'network';
      // A name that resolves to a private address: say so without the address it resolved to.
      const error = e.code === 'blocked' ? 'the host resolves to an address that is not on the public internet' : redact(e.message).slice(0, 300);
      return { ok: false, httpStatus: null, code: e.code, error, excerpt: null, retry, counts: true, ms };
    }
    return { ok: false, httpStatus: null, code: 'network', error: redact(errText(e)).slice(0, 300), excerpt: null, retry: true, counts: true, ms };
  }
}

/** The JSON body of a delivery (built at send time from the stored alerts; sentAt is the attempt's time). */
function payload(d: DeliveryRow, sentAt: number): string {
  if (d.event === EVENT_TEST) return JSON.stringify({ event: EVENT_TEST, delivery: d.id, watch: null, alerts: [], more: 0, test: true, sentAt: new Date(sentAt * 1000).toISOString() });
  const w = d.watch_id === null ? undefined : (stmt('SELECT id, name FROM watch_lists WHERE id = ?').get(d.watch_id) as { id: number; name: string } | undefined);
  // In the order the run queued them: most important first (run.ts), whatever their ids.
  const ids = parseJson<number[]>(d.alert_ids, []);
  const at = new Map(ids.map((id, i) => [id, i]));
  const rows = alertsByIds(ids, d.watch_id).sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0));
  const alerts = rows.map((a) => {
    const j = alertJson(a);
    return {
      id: j.id,
      kind: j.kind,
      chainId: j.chainId,
      address: j.address,
      details: j.details,
      runId: j.runId,
      commitmentId: j.commitmentId,
      createdAt: new Date(j.createdAt * 1000).toISOString(),
    };
  });
  return JSON.stringify({ event: d.event, delivery: d.id, watch: w ? { id: w.id, name: w.name } : null, alerts, more: d.more, sentAt: new Date(sentAt * 1000).toISOString() });
}

/** A delivery's final status: ok; unconfirmed when the answer was too large to read its status; else failed. */
const finalStatus = (o: Outcome): 'ok' | 'unconfirmed' | 'failed' => (o.ok ? 'ok' : o.code === 'too-large' ? 'unconfirmed' : 'failed');

function finishDelivery(d: DeliveryRow, o: Outcome & { attempts: number; log: Attempt[] }) {
  const t = now();
  const status = finalStatus(o);
  tx(() => {
    stmt(
      'UPDATE watch_deliveries SET status = ?, attempts = ?, http_status = ?, duration_ms = ?, error_code = ?, error = ?, response_excerpt = ?, attempt_log = ?, finished_at = ?, claimed_at = NULL WHERE id = ?',
    ).run(status, o.attempts, o.httpStatus, o.ms, o.code, o.error, o.excerpt, JSON.stringify(o.log), t, d.id);
    if (d.event === EVENT_TEST) {
      // The webhook's last status says what this send's delivery says (an unreadable answer is unconfirmed, not failed).
      stmt('UPDATE watch_webhooks SET last_delivery_at = ?, last_status = ? WHERE id = ?').run(t, status, d.webhook_id);
      return; // test sends never change the failure count
    }
    if (o.ok) {
      stmt("UPDATE watch_webhooks SET fail_count = 0, last_delivery_at = ?, last_status = 'ok' WHERE id = ?").run(t, d.webhook_id);
      return;
    }
    if (!o.counts) {
      // Not the endpoint's fault, or not known to be (an answer too large to read): no failure counted.
      stmt('UPDATE watch_webhooks SET last_delivery_at = ?, last_status = ? WHERE id = ?').run(t, status, d.webhook_id);
      return;
    }
    stmt("UPDATE watch_webhooks SET fail_count = fail_count + 1, last_delivery_at = ?, last_status = 'failed' WHERE id = ?").run(t, d.webhook_id);
    const h = getHook(d.webhook_id);
    if (h && h.enabled === 1 && h.fail_count >= AUTO_DISABLE_AFTER) {
      const reason = `turned off after ${h.fail_count} failed deliveries in a row (last: ${o.code ?? 'error'}${o.httpStatus ? ` ${o.httpStatus}` : ''})`;
      stmt('UPDATE watch_webhooks SET enabled = 0, disabled_reason = ?, updated_at = ? WHERE id = ?').run(reason, t, h.id);
      insertAlert({ watchId: null, runId: null, kind: 'error', chainId: null, address: null, details: { webhookId: h.id, webhookName: h.name, message: `Webhook "${h.name}" ${reason}` } });
      log.warn(`watch: webhook ${h.id} ${reason}`);
    }
  });
}

/** Give a claimed delivery back (the job stopped before it finished): a later watch:deliver sends it. */
const release = (id: string) => stmt("UPDATE watch_deliveries SET status = 'pending', claimed_at = NULL WHERE id = ? AND status = 'sending'").run(id);

/**
 * Send one delivery: up to ATTEMPTS attempts with backoff, signed, through safeFetch. Returns the delivery as stored
 * afterwards (null when another sender has it, or it is gone).
 */
export async function deliver(id: string, opts: { signal?: AbortSignal; log?: (m: string) => void; attempts?: number } = {}): Promise<DeliveryJson | null> {
  if (typeof id !== 'string' || !/^[0-9a-f]{24}$/.test(id) || !claim(id)) return null;
  const d = getDelivery(id);
  if (!d) return null;
  const h = getHook(d.webhook_id);
  /** Not sent, and not the endpoint's fault (deleted, turned off, unlinked): 'skipped', no failure counted. */
  const skip = (code: string, error: string) => {
    stmt("UPDATE watch_deliveries SET status = 'skipped', error_code = ?, error = ?, finished_at = ?, claimed_at = NULL WHERE id = ?").run(code, error, now(), id);
    return deliveryJson(getDelivery(id)!);
  };
  if (!h) return skip('gone', 'the webhook was deleted');
  if (h.enabled !== 1 && d.event !== EVENT_TEST) return skip('disabled', 'the webhook is turned off');
  if (d.watch_id !== null && !stmt('SELECT 1 FROM watch_list_webhooks WHERE watch_id = ? AND webhook_id = ?').get(d.watch_id, h.id)) return skip('unlinked', 'the webhook is no longer linked to this watchlist');
  let secret: string;
  let url: string;
  try {
    secret = decryptSecret(h.secret_enc);
    url = hookUrl(h);
  } catch (e) {
    // A secret or URL this server cannot read is the webhook's fault: a failed delivery (rotating the secret, or
    // setting the URL again, fixes it).
    finishDelivery(d, { ok: false, httpStatus: null, code: 'secret', error: redact(errText(e)).slice(0, 300), excerpt: null, retry: false, counts: true, ms: 0, attempts: 0, log: [] });
    return deliveryJson(getDelivery(id)!);
  }
  const host = hostOf(h);
  const tries = Math.max(1, Math.min(ATTEMPTS, opts.attempts ?? ATTEMPTS));
  const attempts: Attempt[] = parseJson<Attempt[]>(d.attempt_log, []);
  let last: Outcome | null = null;
  for (let i = 0; i < tries; i++) {
    if (opts.signal?.aborted) {
      release(id);
      return deliveryJson(getDelivery(id)!);
    }
    const ts = now();
    const body = payload(d, ts);
    const headers = {
      'content-type': 'application/json',
      'x-blast-event': d.event,
      'x-blast-delivery': d.id,
      'x-blast-timestamp': String(ts),
      'x-blast-signature': sign(secret, d.id, ts, body),
    };
    last = await attempt(url, headers, body, opts.signal);
    attempts.push({ at: ts, ms: last.ms, httpStatus: last.httpStatus, code: last.code });
    if (last.code === 'aborted' && opts.signal?.aborted) {
      release(id);
      return deliveryJson(getDelivery(id)!);
    }
    opts.log?.(`webhook ${h.id} (${host}) delivery ${d.id} attempt ${i + 1}: ${last.ok ? `ok ${last.httpStatus}` : `${last.code}${last.httpStatus ? ` ${last.httpStatus}` : ''}`}`);
    if (last.ok || !last.retry || i === tries - 1) break;
    const wait = backoffMs() * 4 ** i;
    if (wait > 0) await sleep(wait);
  }
  finishDelivery(d, { ...last!, attempts: attempts.length, log: attempts.slice(-10) });
  return deliveryJson(getDelivery(id)!);
}

/** Send a test event to one webhook now (even a turned-off one), in one attempt (5 s at most). Returns the delivery. */
export async function sendTest(webhookId: number, opts: { signal?: AbortSignal } = {}): Promise<DeliveryJson> {
  requireHook(webhookId);
  const id = insertDelivery({ webhookId, watchId: null, runId: null, event: EVENT_TEST, alertIds: [], more: 0 });
  const d = await deliver(id, { ...opts, attempts: 1 });
  return d ?? deliveryJson(getDelivery(id)!);
}

/** Deliveries waiting to be sent: pending ones, and those a stopped process left 'sending'. */
export function openDeliveries(limit = 50): string[] {
  const t = now();
  return (
    stmt("SELECT id FROM watch_deliveries WHERE (status = 'pending' OR (status = 'sending' AND claimed_at < ?)) ORDER BY created_at LIMIT ?").all(t - DELIVERY_LEASE_SEC, limit) as { id: string }[]
  ).map((r) => r.id);
}

/** Pending deliveries older than `olderThanSec` (left by a run that stopped before sending them). */
export function staleDeliveryCount(olderThanSec = 60): number {
  const t = now();
  return (
    stmt("SELECT COUNT(*) n FROM watch_deliveries WHERE (status = 'pending' AND created_at < ?) OR (status = 'sending' AND claimed_at < ?)").get(t - olderThanSec, t - DELIVERY_LEASE_SEC) as {
      n: number;
    }
  ).n;
}

/** Deliveries sent at once by deliverOpen (each with its own attempts): one slow receiver does not hold up the rest. */
export const SEND_CONCURRENCY = 4;

/** Send what is waiting (bounded), SEND_CONCURRENCY at a time. */
export async function deliverOpen(
  opts: { signal?: AbortSignal; log?: (m: string) => void; limit?: number; concurrency?: number } = {},
): Promise<{ sent: number; ok: number; failed: number }> {
  let ok = 0;
  let failed = 0;
  let sent = 0;
  const queue = openDeliveries(opts.limit ?? 50);
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      if (opts.signal?.aborted) return;
      const d = await deliver(id, opts).catch(() => null);
      if (!d) continue;
      sent++;
      if (d.status === 'ok') ok++;
      else if (d.status === 'failed') failed++;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(8, opts.concurrency ?? SEND_CONCURRENCY)) }, worker));
  return { sent, ok, failed };
}

/* ------------------------------------------------------------------ the sender service (server only) */

let sender: { wake: () => void } | null = null;

/** Whether the sender service runs in this process (then runs hand their deliveries to it instead of sending them). */
export const senderActive = (): boolean => sender !== null;
/** Ask the sender to look for waiting deliveries now. */
export const wakeSender = (): void => sender?.wake();

/** BLAST_WATCH_SENDER_IDLE_MS: how long the sender sleeps when nothing woke it (default 30 s; tests set it lower). */
const idleMs = () => {
  const n = Number(process.env.BLAST_WATCH_SENDER_IDLE_MS);
  return Number.isFinite(n) && n >= 100 ? Math.min(n, 600_000) : 30_000;
};

/**
 * The 'watch:sender' service (registered in index.ts, started by the server only): a pool of up to SEND_CONCURRENCY
 * deliveries in flight at all times. A run's wake() fills free slots at once, and every delivery that finishes frees
 * its slot for the next one waiting, so a delivery queued while a dead receiver holds one slot (about 20 s of attempts)
 * goes out at once on another. It looks again every 30 s for deliveries left behind. It never holds a job slot, so a
 * slow or dead receiver delays nobody else's scheduled work.
 */
export function startSender(ctx: { signal: AbortSignal; log: (m: string) => void }): void {
  const inFlight = new Set<string>();
  const fill = () => {
    if (ctx.signal.aborted) return;
    const room = SEND_CONCURRENCY - inFlight.size;
    if (room <= 0) return;
    let ids: string[];
    try {
      // Claimed deliveries are 'sending', so the in-flight ones are not listed again (the filter covers the window
      // before a delivery's claim).
      ids = openDeliveries(room + inFlight.size)
        .filter((id) => !inFlight.has(id))
        .slice(0, room);
    } catch (e) {
      ctx.log(`sending failed: ${redact(errText(e)).slice(0, 200)}`);
      return;
    }
    for (const id of ids) {
      inFlight.add(id);
      void deliver(id, { signal: ctx.signal, log: ctx.log })
        .then((d) => {
          if (d && d.status !== 'ok') ctx.log(`delivery ${d.id} to webhook ${d.webhookId}: ${d.status}${d.errorCode ? ` (${d.errorCode})` : ''}`);
        })
        .catch((e) => ctx.log(`sending failed: ${redact(errText(e)).slice(0, 200)}`))
        .finally(() => {
          inFlight.delete(id);
          fill();
        });
    }
  };
  const me = { wake: fill };
  sender = me;
  const timer = setInterval(fill, idleMs());
  timer.unref();
  ctx.signal.addEventListener(
    'abort',
    () => {
      clearInterval(timer);
      if (sender === me) sender = null;
    },
    { once: true },
  );
  setImmediate(fill);
}
