/**
 * Small async helpers of the valuation feature (the core's src/util/async.ts is internal, not part of the plugin
 * contract, so the feature keeps its own copies).
 */

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Lists of at most `size` items, in order. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  const n = Math.max(1, Math.floor(size));
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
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

/** Spaces requests out to a target rate: take() resolves when the caller may send; backoff() pushes the next slot out. */
export class Pacer {
  interval: number;
  next = 0;
  constructor(perSecond: number) {
    this.interval = 1000 / perSecond;
  }
  async take(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.next);
    this.next = slot + this.interval;
    if (slot > now) await sleep(slot - now);
  }
  backoff(ms: number): void {
    this.next = Math.max(this.next, Date.now() + ms);
  }
}
