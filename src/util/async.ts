export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Time slicing for long synchronous work on the server's thread (a backfill pass, a query's inferences): about
 * `slicing.ms` of work, then one turn of the event loop, in which requests are answered. Tests set `ms` to 0, which
 * yields at every step.
 */
export const slicing = { ms: 15 };

/** One turn of the event loop: I/O callbacks (incoming requests) run before this resolves. */
export const yieldNow = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The pace of one loop: `await pace()` between its steps yields to the event loop once `slicing.ms` passed since the
 * last yield (resolving true), and otherwise returns at once (false). A step itself is never cut: keep steps short.
 */
export function pacer(): () => Promise<boolean> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < slicing.ms) return false;
    await yieldNow();
    since = performance.now();
    return true;
  };
}

/**
 * Synchronous work too long for one slice, written as steps: a generator that yields between its steps and returns its
 * answer. `drain` runs it to the end at once (a caller that must answer synchronously); `drainPaced` awaits `pace()`
 * between the steps, so the event loop gets its turns while the work goes on.
 */
export type Steps<T> = Generator<void, T, void>;

export function drain<T>(steps: Steps<T>): T {
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

export async function drainPaced<T>(steps: Steps<T>, pace: () => Promise<boolean>): Promise<T> {
  let done = false;
  try {
    for (;;) {
      const r = steps.next();
      if (r.done) {
        done = true;
        return r.value;
      }
      await pace();
    }
  } finally {
    // never left suspended: its own finally blocks (cleanup) run whatever happened
    if (!done) steps.return(undefined as T);
  }
}

/** Progress callback for long-running jobs: units done so far, the total when known, and a short note. */
export type Progress = (done: number, total?: number, note?: string) => void;
/**
 * Options every long-running ingest job accepts. Jobs check `signal` between batches and pages, stop cleanly
 * (work already stored stays stored, unfinished items stay queued) and report `aborted: true` where they return a summary.
 */
export type RunOpts = { signal?: AbortSignal; onProgress?: Progress };

/**
 * Spaces requests out to a target rate. `take()` resolves when the caller may send; `take(n)` takes n slots at once
 * (a batch of n requests that a provider meters one by one), so the caller after it waits n intervals.
 * `backoff()` pushes the next slot out after a rate-limit response; `slowDown()` and `speedUp()` change the rate.
 */
export class Pacer {
  interval: number;
  next = 0;
  constructor(perSecond: number) {
    this.interval = 1000 / perSecond;
  }
  get wait(): number {
    return Math.max(0, this.next - Date.now());
  }
  /** The current rate, in slots per second. */
  get perSecond(): number {
    return 1000 / this.interval;
  }
  async take(weight = 1): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.next);
    this.next = slot + this.interval * (Number.isFinite(weight) && weight > 1 ? weight : 1);
    if (slot > now) await sleep(slot - now);
  }
  backoff(ms: number) {
    this.next = Math.max(this.next, Date.now() + ms);
  }
  slowDown(factor = 1.25, maxInterval = 2000) {
    this.interval = Math.min(maxInterval, this.interval * factor);
  }
  /** Raise the rate by `step` slots per second, up to `maxPerSecond` (a rate already above it is left alone). */
  speedUp(step: number, maxPerSecond: number) {
    if (this.perSecond >= maxPerSecond) return;
    this.interval = 1000 / Math.min(maxPerSecond, this.perSecond + step);
  }
}

/** Run `fn` over `items` with at most `concurrency` in flight, preserving order. */
export async function mapLimit<T, R>(items: readonly T[], concurrency: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: { retries?: number; baseMs?: number; label?: string } = {}): Promise<T> {
  const retries = opts.retries ?? 4;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      lastErr = e;
      if ((e as { fatal?: boolean })?.fatal) throw e;
      if (attempt < retries) await sleep((opts.baseMs ?? 500) * 2 ** attempt + Math.random() * 250);
    }
  }
  throw lastErr;
}

export async function fetchJson(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; body: any }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), init.timeoutMs ?? 30_000);
  try {
    const r = await fetch(url, { ...init, signal: ctl.signal });
    const text = await r.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* non-JSON body (HTML error page etc.) */
    }
    return { status: r.status, body };
  } finally {
    clearTimeout(timer);
  }
}
