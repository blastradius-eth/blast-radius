/**
 * Tiny version-range matcher for compiler and library versions.
 * Range syntax: alternatives joined by `||`; each alternative is space-separated comparators
 * (`>=0.2.15 <=0.3.0`), an exact version (`0.3.0` or `=0.3.0`), or a prefix (`0.2.x`, `0.2`).
 */
export type Version = [number, number, number];

export function parseVersion(v: string | null | undefined): Version | null {
  if (!v) return null;
  const m = String(v).match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

export function cmp(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function matchComparator(v: Version, token: string): boolean {
  const m = token.match(/^(>=|<=|>|<|=|\^|~)?\s*v?(\d+(?:\.(?:\d+|x|\*))?(?:\.(?:\d+|x|\*))?)$/i);
  if (!m) throw new Error(`Bad version comparator: "${token}"`);
  const op = m[1] ?? '=';
  const raw = m[2];
  const parts = raw.split('.');
  const wildcard = parts.length < 3 || parts.some((p) => p === 'x' || p === '*');
  if (wildcard && (op === '=' || op === '')) {
    return parts.every((p, i) => p === 'x' || p === '*' || Number(p) === v[i]);
  }
  const t = parseVersion(raw.replace(/[x*]/gi, '0'))!;
  const c = cmp(v, t);
  switch (op) {
    case '>=':
      return c >= 0;
    case '<=':
      return c <= 0;
    case '>':
      return c > 0;
    case '<':
      return c < 0;
    case '^':
      return c >= 0 && (t[0] === 0 ? v[0] === 0 && v[1] === t[1] : v[0] === t[0]);
    case '~':
      return c >= 0 && v[0] === t[0] && v[1] === t[1];
    default:
      return c === 0;
  }
}

export function satisfies(version: string | null | undefined, range: string | null | undefined): boolean {
  if (!range || !range.trim() || range.trim() === '*') return true;
  const v = parseVersion(version);
  if (!v) return false;
  return range.split('||').some((alt) => {
    const tokens = alt
      .trim()
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
      .split(/[\s,]+/)
      .filter(Boolean);
    return tokens.length > 0 && tokens.every((t) => matchComparator(v, t));
  });
}

export function validateRange(range: string): string | null {
  try {
    satisfies('0.0.0', range);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}
