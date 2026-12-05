/**
 * A value computed from the database, kept while the database is unchanged (`key` returns the same token).
 *
 * Once the database has changed, the value is computed again, unless the last computation was expensive (it took at
 * least `expensiveMs`) and is recent: then the kept value is served, a little stale. A computation that holds the
 * event loop for a second then runs at most about once every `factor` times its own duration, and the value is never
 * older than `maxStaleMs`. A cheap computation (a small database, the tests) is never served stale.
 *
 * `compute` must not write to the database. A computation that throws keeps nothing; the next call tries again.
 * `lastMs()` is how long the last computation took (null before the first): a kept answer is fast, so its own time no
 * longer shows how heavy the computation has become.
 */
export function changeAwareMemo<T>(
  compute: () => T,
  opts: { key: () => string; expensiveMs?: number; factor?: number; maxStaleMs?: number; now?: () => number },
): (() => T) & { lastMs: () => number | null } {
  const { key, expensiveMs = 200, factor = 20, maxStaleMs = 30_000, now = () => performance.now() } = opts;
  let kept: { value: T; key: string; at: number; ms: number } | null = null;
  const get = () => {
    const k = key();
    if (kept && (kept.key === k || (kept.ms >= expensiveMs && now() - kept.at < Math.min(maxStaleMs, kept.ms * factor)))) return kept.value;
    const started = now();
    const value = compute();
    const at = now();
    kept = { value, key: k, at, ms: at - started };
    return value;
  };
  return Object.assign(get, { lastMs: () => kept?.ms ?? null });
}
