/**
 * Job 'contacts:refresh': the slow lookups (creators, Blockscout names, security.txt) for
 *   {chainId, addresses}        a list of contracts on one chain
 *   {commitmentId, chainId?}    every row of a stored result (the plan's "Look them up now")
 *   {chainId, auto: true}       the chain's queue of rows queries could not finish (auto.ts): one such job per chain
 *                               (dedupe key auto:<chainId>), Etherscan only from the process-wide allowance, no names,
 *                               and never a domain only a contract's own source names
 * Explicit jobs retry cached failures, and fetch the security.txt of domains contracts declare unless declared: false.
 */
import { parseChain } from '../../chains.ts';
import type { Job } from '../../core/registry.ts';
import { canonicalJson } from '../../util/json.ts';
import { AUTO, autoEtherscan, autoQueued, finishAuto, takeAuto } from './auto.ts';
import { loadCommitment } from './plan.ts';
import { refreshContacts, type RefreshReport } from './refresh.ts';
import { resolveRowsAsync } from './resolve.ts';
import { isAddress } from './util.ts';
import type { BlockscoutPriority } from '../../sources/blockscout.ts';

export const JOB_LIMITS = {
  addresses: 5000,
  etherscanBudget: { default: 20, max: 200 },
  addressInfo: { default: 50, max: 500 },
  securityTxt: { default: 25, max: 200 },
};

export type RefreshParams = {
  chainId?: number;
  addresses?: string[];
  commitmentId?: string;
  etherscanBudget?: number;
  addressInfo?: number;
  securityTxt?: number;
  /** Fetch security.txt of domains only contracts' own source names (default true for explicit jobs; never for auto). */
  declared?: boolean;
  /** Drain the chain's automatic-lookup queue (queued by the enricher). */
  auto?: boolean;
  force?: boolean;
};

const intOpt = (v: unknown, name: string, max: number): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${name} must be a whole number from 0 to ${max}`);
  return n;
};

export function normalizeParams(p: any): RefreshParams {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('params must be an object');
  const out: RefreshParams = {};
  if (p.chainId !== undefined && p.chainId !== null && p.chainId !== '') out.chainId = parseChain(p.chainId);
  if (p.addresses !== undefined) {
    if (!Array.isArray(p.addresses)) throw new Error('addresses must be a list of 0x addresses');
    if (p.addresses.length > JOB_LIMITS.addresses) throw new Error(`at most ${JOB_LIMITS.addresses} addresses per job`);
    const bad = p.addresses.find((a: unknown) => !isAddress(a));
    if (bad !== undefined) throw new Error(`not an address: ${String(bad).slice(0, 50)}`);
    out.addresses = [...new Set((p.addresses as string[]).map((a) => a.trim().toLowerCase()))];
  }
  if (p.commitmentId !== undefined) out.commitmentId = String(p.commitmentId).slice(0, 32);
  const e = intOpt(p.etherscanBudget, 'etherscanBudget', JOB_LIMITS.etherscanBudget.max);
  if (e !== undefined) out.etherscanBudget = e;
  const a = intOpt(p.addressInfo, 'addressInfo', JOB_LIMITS.addressInfo.max);
  if (a !== undefined) out.addressInfo = a;
  const s = intOpt(p.securityTxt, 'securityTxt', JOB_LIMITS.securityTxt.max);
  if (s !== undefined) out.securityTxt = s;
  if (p.declared !== undefined && p.declared !== null) {
    if (typeof p.declared !== 'boolean') throw new Error('declared must be true or false');
    out.declared = p.declared;
  }
  if (p.auto === true) out.auto = true;
  if (p.force === true) out.force = true;
  return out;
}

export function validateParams(p: RefreshParams): string[] {
  const errs: string[] = [];
  if (p.auto) {
    if (p.chainId === undefined) errs.push('chainId is required with auto');
    if (p.addresses || p.commitmentId) errs.push('auto takes no addresses or commitmentId (it drains the queue queries filled)');
    if (p.etherscanBudget !== undefined || p.addressInfo !== undefined || p.declared || p.force) errs.push('auto takes only chainId');
  } else if (p.commitmentId !== undefined) {
    if (!/^[0-9a-f]{16}$/.test(p.commitmentId)) errs.push('commitmentId must be a list id (16 hex characters)');
    if (p.addresses) errs.push('give addresses or commitmentId, not both');
  } else {
    if (!p.addresses?.length) errs.push('give addresses (with chainId) or commitmentId');
    if (p.chainId === undefined) errs.push('chainId is required with addresses');
  }
  return errs;
}

/**
 * Dedupe key: one auto job per chain, one job per stored result (and chain filter), and otherwise the exact params.
 */
export const jobKey = (p: RefreshParams): string =>
  p.auto ? `auto:${p.chainId}` : p.commitmentId ? `commitment:${p.commitmentId}:${p.chainId ?? 'all'}` : `params:${canonicalJson(p)}`;

export type RefreshJobResult = { chains: RefreshReport[]; rows: number; withTeam: number; reachable: number; aborted: boolean; auto?: boolean; etherscanLeft?: number };

/** `priority` is the Blockscout client's: jobs and the auto queue are 'background' (the default); the CLI passes 'interactive'. */
type Ctx = { signal?: AbortSignal; log: (m: string) => void; progress: (done: number, total?: number, note?: string) => void; priority?: BlockscoutPriority };

const summary = (chainId: number, r: RefreshReport) =>
  `chain ${chainId}: creation ${r.creation.found} found (Blockscout ${r.creation.blockscoutCalls} calls, Etherscan ${r.creation.etherscanCalls}), tags ${r.metadata.tagged}/${r.metadata.looked}, names ${r.addressInfo.ok}/${r.addressInfo.calls}, security.txt ${r.securityTxt.ok}/${r.securityTxt.fetched}${r.stoppedEarly ? ' (stopped early)' : ''}`;

/** Drain the chain's auto queue, in rounds, until it is empty or the job is cancelled. */
async function runAuto(chainId: number, ctx: Ctx): Promise<RefreshJobResult> {
  const out: RefreshJobResult = { chains: [], rows: 0, withTeam: 0, reachable: 0, aborted: false, auto: true };
  for (;;) {
    if (ctx.signal?.aborted) {
      out.aborted = true;
      break;
    }
    const batch = takeAuto(chainId, AUTO.batch);
    if (!batch.length) break;
    const base = out.rows;
    out.rows += batch.length;
    try {
      ctx.log(`chain ${chainId}: ${batch.length} contracts queued by searches`);
      const report = await refreshContacts(chainId, batch, {
        signal: ctx.signal,
        etherscanTake: autoEtherscan.take,
        priority: 'background',
        addressInfo: 0,
        securityTxt: AUTO.securityTxt,
        declared: false,
        log: ctx.log,
        progress: (d, t, note) => ctx.progress(base + Math.min(d, batch.length), out.rows + autoQueued(chainId), note ?? ''),
      });
      ctx.log(summary(chainId, report));
      for (const n of report.notes) ctx.log(n);
      out.chains.push(report);
      const infos = await resolveRowsAsync(batch.map((address) => ({ chainId, address })));
      out.withTeam += infos.filter((i) => i.team).length;
      out.reachable += infos.filter((i) => i.reachable).length;
    } finally {
      finishAuto(chainId, batch);
    }
  }
  out.etherscanLeft = autoEtherscan.left();
  return out;
}

/** The work itself (also used by `contacts refresh` in the CLI). */
export async function runRefresh(p: RefreshParams, ctx: Ctx): Promise<RefreshJobResult> {
  if (p.auto) return runAuto(p.chainId!, ctx);
  const work = new Map<number, string[]>();
  if (p.commitmentId) {
    const c = loadCommitment(p.commitmentId);
    if (!c) throw new Error(`unknown list ${p.commitmentId}`);
    for (const r of c.rows) if (p.chainId === undefined || r.chainId === p.chainId) work.set(r.chainId, [...(work.get(r.chainId) ?? []), r.address]);
  } else work.set(p.chainId!, p.addresses ?? []);
  const total = [...work.values()].reduce((s, l) => s + l.length, 0);
  const out: RefreshJobResult = { chains: [], rows: total, withTeam: 0, reachable: 0, aborted: false };
  let base = 0;
  for (const [chainId, addrs] of work) {
    if (ctx.signal?.aborted) {
      out.aborted = true;
      break;
    }
    ctx.log(`chain ${chainId}: ${addrs.length} contracts`);
    const report = await refreshContacts(chainId, addrs, {
      signal: ctx.signal,
      force: p.force,
      retryErrors: true,
      declared: p.declared !== false,
      etherscanBudget: p.etherscanBudget ?? JOB_LIMITS.etherscanBudget.default,
      addressInfo: p.addressInfo ?? JOB_LIMITS.addressInfo.default,
      securityTxt: p.securityTxt ?? JOB_LIMITS.securityTxt.default,
      priority: ctx.priority ?? 'background',
      log: ctx.log,
      progress: (d, t, note) => ctx.progress(d, t, `chain ${chainId} (${base + addrs.length} of ${total} contracts): ${note ?? ''}`),
    });
    base += addrs.length;
    ctx.log(summary(chainId, report));
    for (const n of report.notes) ctx.log(n);
    out.chains.push(report);
    const infos = await resolveRowsAsync(addrs.map((address) => ({ chainId, address })));
    out.withTeam += infos.filter((i) => i.team).length;
    out.reachable += infos.filter((i) => i.reachable).length;
    if (report.stoppedEarly && ctx.signal?.aborted) {
      out.aborted = true;
      break;
    }
  }
  return out;
}

export const refreshJob: Job = {
  type: 'contacts:refresh',
  describe:
    'Look up contacts for contracts, a stored result, or (auto) the rows searches left: Blockscout tags, creators (Etherscan only within etherscanBudget, or the automatic allowance), names and security.txt',
  paramsSchema: {
    type: 'object',
    properties: {
      chainId: { type: ['integer', 'string'], description: 'chain id or name (required with addresses and with auto)' },
      addresses: { type: 'array', items: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }, maxItems: JOB_LIMITS.addresses },
      commitmentId: { type: 'string', pattern: '^[0-9a-f]{16}$', description: 'every row of a stored result (optionally only chainId)' },
      etherscanBudget: { type: 'integer', minimum: 0, maximum: JOB_LIMITS.etherscanBudget.max, default: JOB_LIMITS.etherscanBudget.default },
      addressInfo: { type: 'integer', minimum: 0, maximum: JOB_LIMITS.addressInfo.max, default: JOB_LIMITS.addressInfo.default },
      securityTxt: { type: 'integer', minimum: 0, maximum: JOB_LIMITS.securityTxt.max, default: JOB_LIMITS.securityTxt.default },
      declared: {
        type: 'boolean',
        default: true,
        description: 'also fetch the security.txt of domains only contracts’ own source names (each fetch tells that domain someone looked)',
      },
      auto: { type: 'boolean', description: 'drain the queue searches filled for chainId (one such job per chain; queued by the enricher)' },
      force: { type: 'boolean' },
    },
  },
  normalize: normalizeParams,
  validate: validateParams,
  key: jobKey,
  run: (p: RefreshParams, ctx) => runRefresh(p, ctx),
};
