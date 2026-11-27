/**
 * The feature's status and its health check: GET /api/sourcify/status and `sourcify status`. The health check is the
 * core client's own (`sourcifyCheck` in src/sources/sourcify.ts, the one the ops doctor shows as 'sourcify'), with this
 * feature's verify-similar state added. It reads state only: no request to Sourcify.
 */
import { chainIds, getChain } from '../../chains.ts';
import { now } from '../../db/db.ts';
import { pendingSourcifyCount, sourcifyDiscoveryState } from '../../ingest/sourcify.ts';
import { io, sourcifyCheck as clientCheck, type SourcifyCheck, type SourcifyStatus } from './client.ts';
import { attemptsSince, pendingCount } from './store.ts';
import { BULK } from './text.ts';
import { VERIFY, verifyEnabled } from './verify.ts';

export type CheckStatus = SourcifyCheck['status'];
export type Check = SourcifyCheck;

export function verifyState() {
  const dayStart = Math.floor(now() / 86400) * 86400;
  return {
    enabled: verifyEnabled(),
    setting: 'BLAST_SOURCIFY_VERIFY',
    minBytes: VERIFY.minBytes,
    dailyCap: VERIFY.dailyCap,
    today: attemptsSince(dayStart),
    pending: pendingCount(),
  };
}

/** Whether Sourcify lookups work on this install: the client's check (no request), plus verify-similar's state. */
export function sourcifyCheck(s: SourcifyStatus = io.status()): Check {
  const c = clientCheck(s);
  const verify = verifyState();
  const data = { ...c.data, verify: verify.enabled };
  if (!verify.enabled || c.status === 'skip' || c.status === 'fail') return { ...c, data };
  return { ...c, detail: `${c.detail}; verify-similar on (${verify.today} of ${verify.dailyCap} attempts today)`, data };
}

/**
 * The status as a reader may see it: no addresses (the last error names the contract an admin looked up, which may be
 * one under investigation) and no contact (the User-Agent's, which may be a person's address).
 */
function forReaders(s: SourcifyStatus): SourcifyStatus {
  const scrub = (t: string | null) => (t === null ? null : t.replace(/0x[0-9a-fA-F]{40}/g, '0x…').replace(/\(\+[^)]*\)/g, '(+contact)').replace(/[^\s()]+@[^\s()]+/g, '…@…'));
  return { ...s, userAgent: scrub(s.userAgent) ?? '', lastError: scrub(s.lastError), breaker: { ...s.breaker, reason: scrub(s.breaker.reason) } };
}

/** Everything GET /api/sourcify/status answers. `full`: the admin's view (the last error and the contact as they are). */
export function statusReport(opts: { full?: boolean } = {}) {
  const raw = io.status();
  const s = opts.full === false ? forReaders(raw) : raw;
  return {
    ...s,
    chains: chainIds().map((id) => ({
      chainId: id,
      name: getChain(id).name,
      supported: io.supports(id),
      // discover sourcify's cursors on the chain, and the contracts whose Sourcify check waits for the daily budget
      discovery: sourcifyDiscoveryState(id),
      pendingChecks: pendingSourcifyCount(id),
    })),
    verify: verifyState(),
    check: sourcifyCheck(s),
    fairUse: {
      bulk: BULK,
      rules: [
        'one contract per request, only the fields shown (never fields=all, metadata or the standard JSON)',
        'every answer is cached: a verified contract is never fetched again, a 404 is asked again only after a while',
        'paced, with daily budgets for lookups (part of it kept for interactive lookups) and for listing pages; a 429 or a 5xx makes every caller wait (exponential backoff, Retry-After honored)',
        'a descriptive User-Agent naming the tool, its version and a contact',
        'no Etherscan imports (/v2/verify/etherscan), no discovery crawl through the contract endpoint, and no redirects followed',
      ],
    },
  };
}
