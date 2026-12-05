/**
 * A value computed from the database, kept while the database is unchanged (`key` returns the same token).
 *
 * Once the database has changed, the value is computed again, unless the last computation was expensive (it took at
 * least `expensiveMs`) and is recent: then the kept value is served, a little stale. An expensive computation then runs
 * at most about once every `factor` times its own duration, and never later than `maxStaleMs` after the last one for a
 * caller who asks. A cheap computation (a small database, the tests) is never served stale.
 *
 * With `background`, an expensive value that is due is computed off this thread instead: the call that finds it due
 * starts `background()` and still answers with the kept value, as does every call until the new value arrives (it then
 * counts as computed when it arrived, under the key read when it started). So no caller waits for an expensive
 * computation after the first one. `background` returns null when it cannot run now (the value is then computed here,
 * as without it); one that fails or throws is not tried again for `retryMs`, and meanwhile a due value is computed here.
 * The kept value is as old as the last call that found it due, so a caller after a quiet spell would get a value from
 * before that spell: `refresh(olderThanMs)`, called from a timer, starts the background computation without a caller
 * once the value is due and older than `olderThanMs`, which bounds that.
 *
 * `compute` must not write to the database. A computation that throws keeps nothing; the next call tries again.
 * `lastMs()` is how long the last computation took (null before the first): a kept answer is fast, so its own time no
 * longer shows how heavy the computation has become.
 */
export function changeAwareMemo<T>(
  compute: () => T,
  opts: {
    key: () => string;
    expensiveMs?: number;
    factor?: number;
    maxStaleMs?: number;
    now?: () => number;
    background?: () => Promise<{ value: T; ms: number }> | null;
    retryMs?: number;
  },
): (() => T) & { lastMs: () => number | null; refreshing: () => boolean; refresh: (olderThanMs?: number) => boolean } {
  const { key, expensiveMs = 200, factor = 20, maxStaleMs = 30_000, now = () => performance.now(), background, retryMs = 300_000 } = opts;
  let kept: { value: T; key: string; at: number; ms: number } | null = null;
  let running = false;
  let failedAt: number | null = null;
  const window = (k: { ms: number }) => Math.min(maxStaleMs, k.ms * factor);
  /** Starts the background computation for key `k`: false when there is none, it failed lately, or it cannot run now. */
  const startBackground = (k: string): boolean => {
    if (!background || (failedAt !== null && now() - failedAt < retryMs)) return false;
    let p: Promise<{ value: T; ms: number }> | null;
    try {
      p = background();
    } catch {
      failedAt = now();
      return false;
    }
    if (!p) return false;
    running = true;
    p.then(
      (r) => {
        kept = { value: r.value, key: k, at: now(), ms: r.ms };
        failedAt = null;
      },
      () => {
        failedAt = now();
      },
    ).finally(() => {
      running = false;
    });
    return true;
  };
  const get = () => {
    const k = key();
    if (kept && kept.key === k) return kept.value;
    if (kept && kept.ms >= expensiveMs && (running || now() - kept.at < window(kept) || startBackground(k))) return kept.value;
    const started = now();
    const value = compute();
    const at = now();
    kept = { value, key: k, at, ms: at - started };
    return value;
  };
  const refresh = (olderThanMs = 0) => {
    if (!kept || running || !background || kept.ms < expensiveMs) return false;
    if (now() - kept.at < Math.max(olderThanMs, window(kept))) return false;
    const k = key();
    return kept.key !== k && startBackground(k);
  };
  return Object.assign(get, { lastMs: () => kept?.ms ?? null, refreshing: () => running, refresh });
}
