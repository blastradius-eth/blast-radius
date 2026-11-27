/** The 'controls:refresh' job: probe a list again (bypassing the cache), from addresses or a stored result. */
import { createHash } from 'node:crypto';
import { chainLabel, isChainId, parseChain } from '../../chains.ts';
import { httpError } from '../../core/registry.ts';
import { readCommitment } from '../../query/engine.ts';
import { isAddress, type Controls } from './probe.ts';
import { getControls, WAVE } from './store.ts';

export const MAX_REFRESH_ADDRESSES = 5000;
/** The largest block number accepted (12 digits, like the GET route): anything larger is a typo, not a block. */
export const MAX_BLOCK = 999_999_999_999;

export type RefreshParams = { chainId?: number; addresses?: string[]; commitmentId?: string; block: number | 'latest' };

const COMMITMENT_ID = /^[0-9a-f]{16}$/;

/** True when a stored result with this id can be read (it may have been pruned). */
export function storedResultExists(id: string): boolean {
  try {
    return COMMITMENT_ID.test(id) && readCommitment(id) !== null;
  } catch {
    return false;
  }
}

/** Accepts {chainId | chain, addresses | address, commitmentId | commitment, block}; chain names become ids (400 on unknown). */
export function normalizeRefresh(p: any): RefreshParams {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw httpError(400, 'Send {"chainId": 1, "addresses": ["0x..."]} or {"commitmentId": "<16 hex>"}');
  const out: RefreshParams = { block: 'latest' };
  const chain = p.chainId ?? p.chain;
  if (chain !== undefined && chain !== null && chain !== '') out.chainId = parseChain(typeof chain === 'number' ? chain : String(chain));
  const list = Array.isArray(p.addresses) ? p.addresses : p.address !== undefined ? [p.address] : undefined;
  if (list !== undefined) {
    if (list.length > MAX_REFRESH_ADDRESSES) throw httpError(400, `addresses: at most ${MAX_REFRESH_ADDRESSES} per job`);
    out.addresses = [...new Set(list.map((a: unknown) => (typeof a === 'string' ? a.trim().toLowerCase() : String(a).slice(0, 50))))] as string[];
  }
  const cid = p.commitmentId ?? p.commitment;
  if (cid !== undefined && cid !== null && cid !== '') out.commitmentId = String(cid).trim().toLowerCase().slice(0, 40);
  const b = p.block;
  if (b !== undefined && b !== null && b !== '' && b !== 'latest') out.block = typeof b === 'number' ? b : /^\d+$/.test(String(b)) ? Number(b) : (NaN as number);
  return out;
}

/**
 * Errors in the params (a 400 when the job is submitted). `checkStored` (default true) also refuses a commitmentId
 * whose stored result cannot be read, so the job is never queued just to fail.
 */
export function validateRefresh(p: RefreshParams, { checkStored = true }: { checkStored?: boolean } = {}): string[] {
  const errs: string[] = [];
  if (!p.addresses && !p.commitmentId) errs.push('give addresses (with chainId) or a commitmentId');
  if (p.addresses && p.commitmentId) errs.push('give addresses or a commitmentId, not both');
  if (p.addresses) {
    if (!p.addresses.length) errs.push('addresses: the list is empty');
    const bad = p.addresses.filter((a) => !isAddress(a));
    if (bad.length) errs.push(`addresses: ${bad.length} ${bad.length === 1 ? 'entry is' : 'entries are'} not a 0x address (${String(bad[0]).slice(0, 44)})`);
    if (p.chainId === undefined) errs.push('chainId is required with addresses');
  }
  if (p.chainId !== undefined && !isChainId(p.chainId)) errs.push('chainId: unknown chain');
  if (p.commitmentId && !COMMITMENT_ID.test(p.commitmentId)) errs.push('commitmentId: 16 hex characters');
  else if (p.commitmentId && checkStored && !storedResultExists(p.commitmentId)) errs.push(`commitmentId: no stored result ${p.commitmentId} (unknown, or pruned)`);
  if (p.block !== 'latest' && !(Number.isSafeInteger(p.block) && (p.block as number) >= 1 && (p.block as number) <= MAX_BLOCK)) errs.push('block: "latest" or a block number');
  if (p.block !== 'latest' && p.commitmentId && p.chainId === undefined) errs.push('block: a block number belongs to one chain; give chainId too');
  return errs;
}

export function refreshKey(p: RefreshParams): string {
  const what = p.commitmentId ? `commitment:${p.commitmentId}` : `list:${createHash('sha256').update([...(p.addresses ?? [])].sort().join(',')).digest('hex').slice(0, 24)}`;
  return `${p.chainId ?? 'all'}:${what}:${p.block}`;
}

/** The rows of a stored result, by chain (rows of other chains dropped when chainId is given). */
export function commitmentTargets(id: string, chainId?: number): Map<number, string[]> {
  let stored: ReturnType<typeof readCommitment>;
  try {
    stored = readCommitment(id);
  } catch {
    throw httpError(500, `Stored result ${id} cannot be read`);
  }
  if (!stored) throw httpError(404, `No stored result ${id} (unknown, or pruned)`);
  const rows: { chainId?: number; address?: string }[] = Array.isArray(stored.result?.results) ? stored.result.results : [];
  const out = new Map<number, string[]>();
  for (const r of rows) {
    const c = Number(r.chainId ?? 1);
    if (chainId !== undefined && c !== chainId) continue;
    if (!isAddress(r.address)) continue;
    out.set(c, [...(out.get(c) ?? []), r.address.toLowerCase()]);
  }
  return out;
}

export type RefreshResult = {
  block: number | 'latest';
  total: number;
  probed: number;
  failed: number;
  byKind: Record<string, number>;
  pausedOrKilled: number;
  upgradeable: number;
  chains: Record<string, { probed: number; failed: number; asOfBlock: number | null; error: string | null; calls: number; tookMs: number }>;
  aborted: boolean;
};

/** Probe everything again (cache bypassed; results stored as they land). Used by the job and the CLI. */
export async function runRefresh(
  p: RefreshParams,
  ctx: { signal?: AbortSignal; progress?: (done: number, total: number, note?: string) => void; log?: (m: string) => void } = {},
): Promise<RefreshResult> {
  const targets = p.commitmentId ? commitmentTargets(p.commitmentId, p.chainId) : new Map([[p.chainId!, p.addresses ?? []]]);
  const total = [...targets.values()].reduce((s, l) => s + l.length, 0);
  const out: RefreshResult = { block: p.block, total, probed: 0, failed: 0, byKind: {}, pausedOrKilled: 0, upgradeable: 0, chains: {}, aborted: false };
  let done = 0;
  ctx.progress?.(0, total, 'starting');
  for (const [chainId, addrs] of targets) {
    if (ctx.signal?.aborted) break;
    ctx.log?.(`${chainLabel(chainId)}: probing ${addrs.length} contracts at ${p.block}`);
    const t0 = Date.now();
    const chainOut: RefreshResult['chains'][string] = { probed: 0, failed: 0, asOfBlock: null, error: null, calls: 0, tookMs: 0 };
    // Waves of WAVE addresses, each its own getControls call, so progress is reported and the signal checked between them.
    for (let i = 0; i < addrs.length; i += WAVE) {
      if (ctx.signal?.aborted) break;
      const wave = addrs.slice(i, i + WAVE);
      const got = await getControls(chainId, wave, p.block, { force: true, signal: ctx.signal });
      chainOut.calls += got.stats.requests;
      for (const c of got.controls.values()) count(out, c);
      chainOut.probed += got.controls.size;
      chainOut.failed += got.missing.length;
      if (got.error && !chainOut.error) {
        chainOut.error = got.error;
        ctx.log?.(`${chainLabel(chainId)}: ${got.error}`);
      }
      const first = got.controls.values().next().value as Controls | undefined;
      if (first) chainOut.asOfBlock = first.asOfBlock;
      done += wave.length;
      ctx.progress?.(done, total, `${chainLabel(chainId)}: ${chainOut.probed} probed`);
      // Nothing of a whole wave could be read: the chain's RPC is down; the other waves would only wait on it.
      if (!got.controls.size && got.error && wave.length > 1) {
        ctx.log?.(`${chainLabel(chainId)}: stopped after a wave in which nothing could be read`);
        break;
      }
    }
    chainOut.tookMs = Date.now() - t0;
    out.chains[String(chainId)] = chainOut;
    out.probed += chainOut.probed;
    out.failed += chainOut.failed + (addrs.length - chainOut.probed - chainOut.failed);
  }
  out.aborted = !!ctx.signal?.aborted;
  ctx.log?.(`probed ${out.probed} of ${total}${out.failed ? `, ${out.failed} failed or skipped` : ''}`);
  return out;
}

function count(out: RefreshResult, c: Controls) {
  out.byKind[c.ownerKind] = (out.byKind[c.ownerKind] ?? 0) + 1;
  if (c.paused || c.killed) out.pausedOrKilled++;
  if (c.upgradeable) out.upgradeable++;
}
