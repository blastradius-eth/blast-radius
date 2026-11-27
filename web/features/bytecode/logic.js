// Bytecode feature, browser half: pure helpers (no DOM, no imports), so they run under Node in the tests too.

/** The thresholds the drawer offers for "Find similar deployments", highest first. */
export const THRESHOLDS = [0.85, 0.7, 0.5];

/**
 * The search threshold to offer first: the highest of 85 / 70 / 50% that still reaches the most similar indexed code
 * (pools built from one source by one compiler often score 80-82%, so 85% would find the example alone). Null when
 * no other indexed code is even 50% similar.
 */
export function defaultThreshold(code) {
  const best = Math.max(0, ...(Array.isArray(code?.similar) ? code.similar : []).map((s) => Number(s?.similarity) || 0));
  return THRESHOLDS.find((t) => best >= t) ?? null;
}

/** Whether the analysis covers the whole index (the detail route's `coverage`; a server that sends none: yes). */
export function coverageComplete(coverage) {
  return !coverage || typeof coverage !== 'object' || coverage.complete !== false;
}

/**
 * What the drawer offers for "Find similar deployments": the threshold (`value`) and whether "no other code is even
 * 50% similar" may be said (`alone`). Both are derived from the most similar indexed code only when the analysis covers
 * the whole index: while code is still unanalyzed, a closer match may sit among it, so the condition's default (85%)
 * is offered and nothing is said about being alone.
 */
export function offerThreshold(code, coverage) {
  if (!coverageComplete(coverage)) return { value: THRESHOLDS[0], alone: false };
  const best = defaultThreshold(code);
  return { value: best ?? THRESHOLDS[0], alone: best === null };
}

/**
 * Free text to selector items: line breaks, semicolons and commas outside parentheses separate them, never spaces, so a
 * pasted declaration (`function multicall(bytes[] calldata data) external returns (bytes[] memory)`) stays one item.
 * The server splits an item further when its space-separated parts are each a selector (`0xa9059cbb 0x095ea7b3`).
 */
export function splitList(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of String(text ?? '')) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === '\n' || ch === '\r' || ch === ';' || (ch === ',' && depth === 0)) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
