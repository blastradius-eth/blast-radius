/**
 * Who pays for fresh control reads, and how many they may start.
 *
 * Probing control is RPC work (about 1.8 JSON-RPC calls per contract: its aggregate3, code, proxy slots and two levels
 * of controllers). The core tells every route, condition and result enricher what its caller may spend (ctx.cost, a
 * CostCtx: `exempt`, and `take(name, amount, perMinute)` on a per-client budget). Exempt are a plain local server, the
 * admin token's holder when an admin token is set, the CLI and jobs; everyone else (API-token readers, a server others
 * can reach without an admin token) is limited:
 *
 *   per query   at most BLAST_CONTROLS_PROBES_PER_QUERY fresh probes (default 200), the condition and the enricher
 *               together
 *   per client  at most BLAST_CONTROLS_PROBES_PER_MINUTE fresh probes a minute (default 600; the core's budget
 *               'controls:probes'), queries and the drawer route together
 *   per read    GET /api/controls/<chain>/<address>: at most READS_IN_FLIGHT reads at once per client, probes only of
 *               contracts the index knows, and an answer at a past block is kept in memory, never in controls_cache
 *
 * Cached answers are always free. What is left unread is reported (a warning from the enricher, ctx.partial from the
 * condition: the core then answers 422 unless the caller accepts a partial list); the admin's controls:refresh job
 * reads a whole list outside any query.
 */
import net from 'node:net';
import type { CostCtx, Ctx, ServerInfo } from '../../core/registry.ts';

const envInt = (k: string, dflt: number, max: number) => {
  const n = Number(process.env[k]);
  return Number.isInteger(n) && n >= 0 && n <= max ? n : dflt;
};
/** Fresh probes one query of a limited caller may start (condition and enricher together). 0: cached answers only. */
export const probesPerQuery = () => envInt('BLAST_CONTROLS_PROBES_PER_QUERY', 200, 100_000);
/** Fresh probes one limited client may start per minute (queries and the drawer route together). */
export const probesPerMinute = () => envInt('BLAST_CONTROLS_PROBES_PER_MINUTE', 600, 1_000_000);
/** The per-client budget's name in the core (CostCtx.take). */
export const PROBE_BUDGET = 'controls:probes';
/** Control reads (GET /api/controls/<chain>/<address>) one limited client may have running at once. */
export const READS_IN_FLIGHT = 4;

/** The caller's cost context, or null when the core passes none (a core without CostCtx: nothing is limited). */
export function costOf(x: unknown): CostCtx | null {
  const c = (x as { cost?: Partial<CostCtx> } | null | undefined)?.cost;
  return c && typeof c.exempt === 'boolean' && typeof c.take === 'function' ? (c as CostCtx) : null;
}

/** Is this caller limited? (Not when the core passes no cost context, or an exempt one.) */
export const limited = (cost: CostCtx | null): cost is CostCtx => !!cost && !cost.exempt;

/**
 * Take up to `wanted` fresh probes from the client's per-minute budget. The core's take() is all or nothing, so a
 * refused amount is halved until one fits. Returns how many were taken.
 */
export function takeProbes(cost: CostCtx, wanted: number): number {
  let want = Math.max(0, Math.floor(wanted));
  const perMinute = probesPerMinute();
  while (want > 0 && !cost.take(PROBE_BUDGET, want, perMinute)) want = want > 1 ? Math.floor(want / 2) : 0;
  return want;
}

/** Fresh probes each query (one cost context: the core passes the same one to the conditions and enrichers of a query) may still start. */
const queryLeft = new WeakMap<CostCtx, { left: number }>();

/**
 * The allowance getControls asks before each wave: how many of `wanted` fresh probes may start now, from the query's
 * allowance and the client's per-minute budget. Undefined when the caller is not limited.
 */
export function allowanceFor(cost: CostCtx | null): ((wanted: number) => number) | undefined {
  if (!limited(cost)) return undefined;
  let q = queryLeft.get(cost);
  if (!q) {
    q = { left: probesPerQuery() };
    queryLeft.set(cost, q);
  }
  const state = q;
  return (wanted) => {
    const got = takeProbes(cost, Math.min(wanted, state.left));
    state.left -= got;
    return got;
  };
}

/** What limited callers may start, for the notes that say why rows were left unread. */
export const allowanceText = () =>
  `callers without the admin token may start ${probesPerQuery()} fresh control reads per query and ${probesPerMinute()} a minute (cached reads are free)`;

/* ------------------------------------------------------------------ the drawer route */

/** A client as the core's rate limits count it: an IPv4 address, or an IPv6 /64. */
export function clientKey(ip: string): string {
  let s = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (s.startsWith('::ffff:') && net.isIPv4(s.slice(7))) s = s.slice(7);
  if (!net.isIPv6(s)) return s;
  const [head, tail = ''] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

const inFlight = new WeakMap<ServerInfo, Map<string, number>>();

/** Count a control read against the client's in-flight cap: the function that ends it, or null when at the cap. */
export function enterRead(ctx: Pick<Ctx, 'server' | 'ip'>): (() => void) | null {
  let m = inFlight.get(ctx.server);
  if (!m) {
    m = new Map();
    inFlight.set(ctx.server, m);
  }
  const key = clientKey(ctx.ip);
  const n = m.get(key) ?? 0;
  if (n >= READS_IN_FLIGHT) return null;
  m.set(key, n + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (m.get(key) ?? 1) - 1;
    if (left > 0) m.set(key, left);
    else m.delete(key);
  };
}
