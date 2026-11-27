/**
 * The 'control' query condition: { control: { owner?, pausable?, upgradeable?, paused? } }, all given fields must hold.
 * Control belongs to a deployment, not to its code (every EIP-1167 clone has its own storage, so its own owner), so the
 * condition is filter-only and probes (cache first) the deployments it narrows, at the latest block, under a time
 * budget and, for callers the cost limits apply to, a fresh-probe allowance (cost.ts).
 *
 * With the core's filterDeployments hook it narrows the expanded deployments one by one (filterDeployments below).
 * Without it, it can only keep or drop a piece of matched code before the core adds back every clone and proxy of
 * what it kept, so it fails closed (filterCandidates): a list it commits never holds a deployment that does not match.
 */
import type { CandidateRow, ConditionCtx } from '../../core/registry.ts';
import { stmt } from '../../db/db.ts';
import { allowanceFor, allowanceText, costOf } from './cost.ts';
import type { Controls, OwnerKind } from './probe.ts';
import { getControls, type GetResult } from './store.ts';

export const OWNER_KINDS: readonly OwnerKind[] = ['eoa', 'safe', 'timelock', 'contract', 'unknown', 'renounced', 'none'];
/** How each kind reads after "deployments …" (describeFilter). */
const OWNER_PHRASE: Record<OwnerKind, string> = {
  eoa: 'controlled by an EOA',
  safe: 'controlled by a Safe',
  timelock: 'controlled by a timelock',
  contract: 'controlled by another contract',
  unknown: 'with an admin that was not identified',
  renounced: 'renounced',
  none: 'without admin functions',
};
const FLAGS = ['pausable', 'upgradeable', 'paused'] as const;

export type ControlFilter = { owner?: OwnerKind; pausable?: boolean; upgradeable?: boolean; paused?: boolean };

/**
 * Copy the condition out of an untrusted body. Known fields only; a value of the wrong type is kept as given so
 * validate() rejects it (silently dropping a filter would widen the results). "yes"/"no"/"true"/"false" strings and
 * "any"/"" (no constraint) are accepted from forms.
 */
export function sanitizeControl(v: unknown): unknown {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) return typeof v === 'string' ? v.slice(0, 40) : v;
  const src = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (src.owner !== undefined && src.owner !== null && src.owner !== '' && src.owner !== 'any') out.owner = typeof src.owner === 'string' ? src.owner.trim().toLowerCase().slice(0, 20) : src.owner;
  for (const k of FLAGS) {
    const x = src[k];
    if (x === undefined || x === null || x === '' || x === 'any') continue;
    out[k] = x === 'true' || x === 'yes' ? true : x === 'false' || x === 'no' ? false : x;
  }
  for (const k of Object.keys(src)) if (k !== 'owner' && !(FLAGS as readonly string[]).includes(k)) out[k] = src[k];
  return Object.keys(out).length ? out : undefined;
}

export function controlActive(v: unknown): boolean {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0;
}

export function validateControl(v: unknown): string[] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return ['control: write an object, e.g. {"owner": "eoa", "pausable": true}'];
  const errs: string[] = [];
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'owner' && !(FLAGS as readonly string[]).includes(k)) errs.push(`control: unknown field "${k.slice(0, 30)}" (use owner, pausable, upgradeable, paused)`);
  if (o.owner !== undefined && !(OWNER_KINDS as readonly unknown[]).includes(o.owner)) errs.push(`control.owner: one of ${OWNER_KINDS.join(', ')}`);
  for (const k of FLAGS) if (o[k] !== undefined && typeof o[k] !== 'boolean') errs.push(`control.${k}: true or false`);
  return errs;
}

/** Does this probe satisfy every field of the filter? Contracts that could not be read never do. */
export function controlMatches(c: Controls, f: ControlFilter): boolean {
  if (c.error) return false;
  if (f.owner !== undefined && c.ownerKind !== f.owner) return false;
  if (f.pausable !== undefined && (c.pausable || c.killable) !== f.pausable) return false;
  if (f.upgradeable !== undefined && c.upgradeable !== f.upgradeable) return false;
  if (f.paused !== undefined && (c.paused === true || c.killed === true) !== f.paused) return false;
  return true;
}

/** 'controlled by a Safe, pausable, not upgradeable', 'without admin functions, paused now' */
export function describeFilter(f: ControlFilter): string {
  const parts: string[] = [];
  if (f.owner) parts.push(OWNER_PHRASE[f.owner] ?? String(f.owner));
  if (f.pausable !== undefined) parts.push(f.pausable ? 'pausable' : 'not pausable');
  if (f.upgradeable !== undefined) parts.push(f.upgradeable ? 'upgradeable' : 'not upgradeable');
  if (f.paused !== undefined) parts.push(f.paused ? 'paused now' : 'not paused');
  return parts.join(', ') || 'with any control';
}

/** Time budget for the condition's probes (BLAST_CONTROLS_BUDGET_MS, 1-120 s, default 15 s). */
export function conditionBudgetMs(): number {
  const n = Number(process.env.BLAST_CONTROLS_BUDGET_MS);
  return Number.isFinite(n) && n >= 1000 && n <= 120_000 ? n : 15_000;
}

const addEvidence = (ctx: ConditionCtx, address: string, line: string) => ctx.evidence.set(address, [...(ctx.evidence.get(address) ?? []), line]);

/** Why some contracts could not be checked, for ctx.partial. */
export function uncheckedNote(chainLabel: string, got: GetResult, total: number, budgetMs: number): string {
  const reasons: string[] = [];
  if (got.failed.size) reasons.push(`${got.failed.size} could not be read (${(got.error ?? '').slice(0, 120)})`);
  const skipped = got.missing.length - got.failed.size;
  const why =
    got.stopped === 'rpc' ? 'the RPC answered nothing' : got.stopped === 'allowance' ? `${allowanceText()}` : `the ${Math.round(budgetMs / 1000)} s budget ran out`;
  if (skipped > 0) reasons.push(`${skipped} were not reached because ${why}`);
  const next =
    got.stopped === 'allowance'
      ? 'Run the search again (finished reads are cached for an hour, so each run checks more), or ask an admin to read them all with the controls:refresh job (POST /api/controls/refresh).'
      : 'Run the search again (finished reads are cached for an hour) or raise BLAST_CONTROLS_BUDGET_MS.';
  return `control: ${got.missing.length} of ${total} contracts on ${chainLabel} could not be checked (${reasons.join('; ')}), so they are left out. ${next}`;
}

/** Keep the rows whose own control matches, with an evidence line each; what could not be read is reported partial. */
async function filterOwn(rows: CandidateRow[], f: ControlFilter, ctx: ConditionCtx, chainLabel: string, partial: (m: string) => void): Promise<CandidateRow[]> {
  const budget = conditionBudgetMs();
  const got = await getControls(
    ctx.chainId,
    rows.map((r) => r.address),
    'latest',
    { budgetMs: budget, allowance: allowanceFor(costOf(ctx)) },
  );
  const kept: CandidateRow[] = [];
  for (const r of rows) {
    const c = got.controls.get(r.address.toLowerCase());
    if (c && controlMatches(c, f)) {
      kept.push(r);
      addEvidence(ctx, r.address.toLowerCase(), `control: ${c.summary}`);
    }
  }
  if (got.missing.length) partial(uncheckedNote(chainLabel, got, rows.length, budget));
  return kept;
}

/**
 * Narrow deployments (the core calls this after it added the clones and proxies of the matched code, when it
 * supports the filterDeployments hook): keep the ones whose own control matches.
 */
export async function filterDeployments(rows: CandidateRow[], f: ControlFilter, ctx: ConditionCtx, chainLabel: string, partial: (m: string) => void): Promise<CandidateRow[]> {
  if (!rows.length) return rows;
  return filterOwn(rows, f, ctx, chainLabel, partial);
}

/**
 * The core's expansion queries (src/query/engine.ts matchChain), with its index hints: the sampled planner statistics
 * PRAGMA optimize keeps can make one implementation or code hash look as common as the whole chain, and the planner
 * would then scan the chain's rows instead of using the index.
 */
export const expansionSql = {
  implementations: (n: number) => `SELECT address, implementation FROM contracts INDEXED BY contracts_impl WHERE chain_id = ? AND implementation IN (${Array(n).fill('?').join(',')})`,
  sameCode: (n: number) =>
    `SELECT address, code_hash FROM contracts INDEXED BY contracts_code WHERE chain_id = ? AND (verified IS NULL OR verified = 0) AND code_hash IN (${Array(n).fill('?').join(',')})`,
};

/**
 * For a core without filterDeployments: narrow the matched code before the core expands it.
 *  - With includeProxies off nothing is added back, so each match is kept on its own control: exact.
 *  - Otherwise a match is kept only when it and every deployment the core will add back for it (clones and proxies
 *    pointing at it, unverified byte-identical copies) match. A match whose deployments disagree is dropped with all
 *    of them, and the matching ones among them are reported through ctx.partial: the list may then miss matches (the
 *    query answers 422 unless the caller accepts a partial list), but it never holds a deployment that does not match.
 */
export async function filterCandidates(
  rows: CandidateRow[],
  f: ControlFilter,
  ctx: ConditionCtx,
  chainLabel: string,
  partial: (m: string) => void,
  includeProxies: boolean,
): Promise<CandidateRow[]> {
  if (!rows.length) return rows;
  if (!includeProxies) return filterOwn(rows, f, ctx, chainLabel, partial);
  // The same expansion as the core's matchChain: implementation IN (matches), and unverified code_hash IN (theirs).
  const groups = new Map<string, Set<string>>();
  for (const r of rows) groups.set(r.address.toLowerCase(), new Set([r.address.toLowerCase()]));
  const keys = [...groups.keys()];
  for (let i = 0; i < keys.length; i += 400) {
    const part = keys.slice(i, i + 400);
    for (const d of stmt(expansionSql.implementations(part.length)).all(ctx.chainId, ...part) as { address: string; implementation: string }[]) groups.get(d.implementation)?.add(d.address);
  }
  const hashes = new Map<string, string[]>();
  for (const r of rows) if (r.code_hash) hashes.set(r.code_hash, [...(hashes.get(r.code_hash) ?? []), r.address.toLowerCase()]);
  const hashList = [...hashes.keys()];
  for (let i = 0; i < hashList.length; i += 400) {
    const part = hashList.slice(i, i + 400);
    const same = stmt(expansionSql.sameCode(part.length)).all(ctx.chainId, ...part) as { address: string; code_hash: string }[];
    for (const d of same) for (const owner of hashes.get(d.code_hash) ?? []) groups.get(owner)?.add(d.address);
  }
  const all = [...new Set([...groups.values()].flatMap((s) => [...s]))];
  const budget = conditionBudgetMs();
  const got = await getControls(ctx.chainId, all, 'latest', { budgetMs: budget, allowance: allowanceFor(costOf(ctx)) });
  const kept: CandidateRow[] = [];
  const lost = new Set<string>();
  for (const r of rows) {
    const a = r.address.toLowerCase();
    const members = [...groups.get(a)!];
    const hits = members.filter((m) => {
      const c = got.controls.get(m);
      return !!c && controlMatches(c, f);
    });
    if (hits.length === members.length) {
      kept.push(r);
      // The core copies a match's evidence to its clones, so this line must hold for each of them.
      addEvidence(ctx, a, members.length > 1 ? `control: all ${members.length} deployments of this code are ${describeFilter(f)}` : `control: ${got.controls.get(a)!.summary}`);
    } else for (const m of hits) lost.add(m);
  }
  if (lost.size)
    partial(
      `control: ${lost.size} deployment(s) on ${chainLabel} that are ${describeFilter(f)} were left out, because they share code with deployments that are not. This server's core can only keep or drop a piece of code together with all its clones and proxies (it lacks the filterDeployments hook the controls feature asks for), so it drops the code rather than list deployments that do not match. Accept the partial list to see the rest.`,
    );
  if (got.missing.length) partial(uncheckedNote(chainLabel, got, all.length, budget));
  return kept;
}
