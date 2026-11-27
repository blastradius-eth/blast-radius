// Finds what to highlight in a source file, off the main thread. The pattern can come from a shared link and the
// source from an attacker's verified contract, so a catastrophic regex must never freeze the page: the drawer
// terminates this worker when it takes too long and shows the file without highlights.
self.onmessage = (e) => {
  const { text, source, flags } = e.data || {};
  let re;
  try {
    const f = String(flags || 'gm').replace(/[^dgimsuvy]/g, '');
    re = new RegExp(String(source), f.includes('g') ? f : `${f}g`);
  } catch (err) {
    self.postMessage({ ok: false, error: String((err && err.message) || err) });
    return;
  }
  const ranges = [];
  for (const m of String(text).matchAll(re)) {
    if (!m[0]) continue;
    ranges.push([m.index, m.index + m[0].length]);
    if (ranges.length >= 5000) break;
  }
  self.postMessage({ ok: true, ranges });
};
