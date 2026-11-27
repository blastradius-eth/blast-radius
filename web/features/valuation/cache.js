// Response cache of the "Value breakdown" drawer section (a plain module, also run by the Node tests): one promise per
// key, so switching the block selector back and forth costs nothing. Entries marked volatile ('latest': the head
// moves) expire after ttlMs; a failed request is dropped, so the next try asks the server again.

export function responseCache({ ttlMs = 60_000, max = 200, now = () => Date.now() } = {}) {
  const map = new Map();
  return {
    /** The cached promise for key, or load() (fresh: always load). */
    get(key, load, { volatile = false, fresh = false } = {}) {
      const hit = map.get(key);
      if (hit && !fresh && (!volatile || now() - hit.at < ttlMs)) return hit.p;
      const p = Promise.resolve().then(load);
      const entry = { p, at: now() };
      map.delete(key);
      map.set(key, entry);
      p.catch(() => {
        if (map.get(key) === entry) map.delete(key);
      });
      while (map.size > max) map.delete(map.keys().next().value);
      return p;
    },
    get size() {
      return map.size;
    },
  };
}
