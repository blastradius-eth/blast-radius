/**
 * The public check's per-client limit: a backstop kept in memory (on Vercel, one per function instance: the WAF rule
 * in docs/public-check.md is the limit across instances). A fixed window per client, keyed by a salted hash of the
 * client's IP: the salt is random per process and never leaves it, the IP itself is never kept, and nothing is written
 * anywhere. A window's entry is dropped at the first check after its window is up, whoever makes that check (or when
 * the process stops): no timer runs between checks, so on a quiet instance an entry can outlive its window until then.
 * Imports only node: builtins (see lookup.ts).
 */
import crypto from 'node:crypto';

export type Limiter = {
  /** Count one request from `client` (nowMs: milliseconds on a clock that never goes back; default performance.now()); ok, or how many seconds until its window ends. */
  take: (client: string, nowMs?: number) => { ok: true } | { ok: false; retryAfter: number };
  /** Clients with a live window (for tests). */
  size: () => number;
};

export function createLimiter(opts: { perWindow: number; windowMs?: number; maxClients?: number; salt?: Buffer }): Limiter {
  const windowMs = opts.windowMs ?? 60_000;
  const maxClients = opts.maxClients ?? 50_000;
  const salt = opts.salt ?? crypto.randomBytes(32);
  // insertion order is start order (the clock never goes back): a window is added when it starts, and a client's next
  // window is added anew
  const windows = new Map<string, { start: number; count: number }>();
  const key = (client: string) => crypto.createHmac('sha256', salt).update(client).digest('base64url').slice(0, 22);
  /** Drop every window that is up: the oldest come first, so this stops at the first live one. */
  const sweep = (now: number) => {
    for (const [k, w] of windows) {
      if (now - w.start < windowMs) break;
      windows.delete(k);
    }
  };
  return {
    take(client, nowMs = performance.now()) {
      sweep(nowMs);
      const k = key(client);
      let w = windows.get(k);
      if (w && nowMs - w.start >= windowMs) {
        windows.delete(k);
        w = undefined;
      }
      if (!w) {
        // a full table (that many clients in one window) refuses newcomers until windows pass: memory stays bounded
        if (windows.size >= maxClients) return { ok: false, retryAfter: Math.max(1, Math.ceil(windowMs / 1000)) };
        w = { start: nowMs, count: 0 };
        windows.set(k, w);
      }
      w.count++;
      if (w.count <= opts.perWindow) return { ok: true };
      return { ok: false, retryAfter: Math.max(1, Math.ceil((w.start + windowMs - nowMs) / 1000)) };
    },
    size: () => windows.size,
  };
}
