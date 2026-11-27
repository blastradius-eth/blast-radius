/**
 * verify-similar: ask Sourcify to verify ONE contract by similarity (POST /v2/verify/similarity/<chain>/<address>).
 * Sourcify looks for verified contracts whose runtime bytecode starts with the same 75 bytes, recompiles their source
 * with their settings, and when one reproduces this contract's bytecode it publishes this contract as verified.
 *
 * That WRITES to Sourcify's public database, so this is an explicit admin action and nothing else:
 *   - off unless BLAST_SOURCIFY_VERIFY=on; one contract per request, from the CLI command (`--yes`) or the admin route
 *     (`{"confirm": true}`); never called from a job, a schedule, an enricher or a loop;
 *   - refused before any Sourcify call when the cache already knows the contract is verified, while an attempt for it is
 *     still running, during Sourcify's cooldown after an attempt that found no match, past a daily cap of attempts, and
 *     when the runtime code is shorter than 75 bytes (an EIP-1167 minimal proxy is 45) or empty;
 *   - 202: the job is polled (GET /v2/verify/<id>) with a growing pause, for at most two minutes, and a match refreshes
 *     the cache; 409 (already verified): the cache is refreshed; 429 (already running, or the cooldown after a failed
 *     attempt): refused with Sourcify's Retry-After, which is recorded so the next request is refused locally.
 * Every attempt that reached Sourcify is a row in sourcify_verifications (store.ts).
 */
import { getChain, isChainId } from '../../chains.ts';
import { errText, redact } from '../../config.ts';
import { getContract, now } from '../../db/db.ts';
import { log } from '../../util/log.ts';
import { DRAWER_FIELDS, SourcifyError, io, sourcifyCode } from './client.ts';
import { attemptsSince, cooldownUntil, getVerification, insertVerification, latestVerification, updateVerification, type VerificationRecord } from './store.ts';
import { isMatch, utc } from './text.ts';

/** BLAST_SOURCIFY_VERIFY=on allows verify-similar (read at every request, so turning it off needs no restart). */
export const verifyEnabled = (): boolean => /^(on|1|true|yes)$/i.test(process.env.BLAST_SOURCIFY_VERIFY?.trim() ?? '');

/** Limits and timing (tests shorten the timing). */
export const VERIFY = {
  /** Sourcify finds candidates by the first 75 bytes of runtime code: shorter code is refused. */
  minBytes: 75,
  /** Attempts that may reach Sourcify per UTC day, for this database. */
  dailyCap: 20,
  /** Pauses between job-status requests; the last one repeats. */
  pollDelaysMs: [2000, 3000, 5000, 8000, 12000, 15000],
  /** How long a job is followed before it is left as `timeout`. */
  pollBudgetMs: 120_000,
  /** A pending attempt not updated for this long has no one following it (the process stopped). */
  pendingStaleSec: 180,
  /** Sourcify's default cooldown after no_similar_match_found, used when it sends no Retry-After. */
  cooldownSec: 600,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EIP1167 = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i;
const msgOf = (e: unknown) => redact(errText(e)).split('\n')[0].slice(0, 300);
/** The index took this contract's verified source from Sourcify (core migration 016): it is verified there. */
const sourceFromSourcify = (chainId: number, address: string): string | null => {
  const c = getContract(chainId, address);
  return c?.source_origin === 'sourcify' ? (isMatch(c.source_match) ? c.source_match : 'match') : null;
};
const isAbort = (e: unknown) => (e as { name?: string } | null)?.name === 'AbortError';

/** A refusal, before Sourcify or from it: the HTTP status for the route, a code (Sourcify's customCode when it gave one) and a sentence. */
export class VerifyRefusal extends Error {
  status: number;
  code: string;
  retryAfterSec: number | null;
  record: VerificationRecord | null;
  constructor(status: number, code: string, message: string, extra: { retryAfterSec?: number | null; record?: VerificationRecord | null } = {}) {
    super(message);
    this.name = 'VerifyRefusal';
    this.status = status;
    this.code = code;
    this.retryAfterSec = extra.retryAfterSec ?? null;
    this.record = extra.record ?? null;
  }
}

/* ------------------------------------------------------------------ the code-length check */

export type CodeFacts = { size: number; proxyKind: string | null; implementation: string | null; from: 'index' | 'chain' };

/** The runtime code's length: from the index when it fetched the code, else one eth_getCode. */
export async function codeFacts(chainId: number, address: string): Promise<CodeFacts> {
  const c = getContract(chainId, address);
  if (c?.code_hash) return { size: c.code_size ?? 0, proxyKind: c.proxy_kind, implementation: c.implementation, from: 'index' };
  const raw = await io.getCode(chainId, address);
  const hex = typeof raw === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(raw) ? raw : '0x';
  const target = hex.match(EIP1167)?.[1]?.toLowerCase() ?? null;
  return { size: (hex.length - 2) / 2, proxyKind: target ? 'eip1167' : (c?.proxy_kind ?? null), implementation: target ? `0x${target}` : (c?.implementation ?? null), from: 'chain' };
}

/** Sourcify's own reason for code that is too short (bytecode_too_short_for_similarity), with what to do instead. */
export function tooShort(chainId: number, address: string, code: Pick<CodeFacts, 'size' | 'proxyKind' | 'implementation'>): string {
  const base = `The bytecode at ${address} on chain ${chainId} is only ${code.size} bytes long. Similarity verification requires at least ${VERIFY.minBytes} bytes.`;
  if (code.proxyKind === 'eip1167') return `${base} It is an EIP-1167 minimal proxy${code.implementation ? ` running the code of ${code.implementation}` : ''}: verify that contract instead.`;
  return base;
}

/* ------------------------------------------------------------------ what the drawer and the CLI may offer */

export type Eligibility = {
  /** BLAST_SOURCIFY_VERIFY=on on this server. */
  enabled: boolean;
  /**
   * Set by the HTTP route for its caller: whether this caller may publish (the admin token when BLAST_ADMIN_TOKEN is
   * set, or anyone on a plain local server). Absent outside a request (the CLI may).
   */
  allowed?: boolean;
  /** true: a request would be sent · false: it would be refused (reason) · null: the code length is checked when asked. */
  eligible: boolean | null;
  reason: string | null;
  minBytes: number;
  codeSize: number | null;
  /** Sourcify's cooldown for this contract (unix seconds), while it runs. */
  retryAt: number | null;
  /** The newest attempt for this contract. */
  last: VerificationRecord | null;
  dailyCap: number;
};

/** Whether verify-similar could be asked for now, from the database only (no network). */
export function eligibility(chainId: number, address: string, verifiedOnSourcify: boolean | null): Eligibility {
  const a = address.toLowerCase();
  const last = currentVerification(latestVerification(chainId, a));
  const retryAt = cooldownUntil(chainId, a);
  const c = getContract(chainId, a);
  const codeSize = c?.code_hash ? (c.code_size ?? 0) : null;
  const out: Eligibility = { enabled: verifyEnabled(), eligible: codeSize === null ? null : true, reason: null, minBytes: VERIFY.minBytes, codeSize, retryAt, last, dailyCap: VERIFY.dailyCap };
  const no = (reason: string) => ({ ...out, eligible: false, reason });
  if (verifiedOnSourcify || sourceFromSourcify(chainId, a)) return no('It is already verified on Sourcify.');
  if (codeSize === 0) return no('The index found no contract code at this address.');
  if (codeSize !== null && codeSize < VERIFY.minBytes) return no(tooShort(chainId, a, { size: codeSize, proxyKind: c?.proxy_kind ?? null, implementation: c?.implementation ?? null }));
  if (last?.status === 'pending') return no(`A similarity verification of this contract is running (attempt #${last.id}).`);
  if (retryAt) return no(`Sourcify refuses another similarity attempt for this contract until ${utc(retryAt)}.`);
  return out;
}

/* ------------------------------------------------------------------ the request */

export type SubmitOutcome = { status: 'pending'; record: VerificationRecord } | { status: 'already_verified'; record: VerificationRecord | null; match: string | null };

/** Refresh the cache after Sourcify verified the contract (best effort): returns the match it now holds. */
async function refreshCache(chainId: number, address: string): Promise<string | null> {
  try {
    const c = await io.contract(chainId, address, DRAWER_FIELDS, { refresh: true, priority: 'interactive' });
    return c?.match ?? null;
  } catch (e) {
    log.warn(`sourcify: could not refresh the cached answer for ${address} on chain ${chainId}: ${msgOf(e)}`);
    return null;
  }
}

/** Contracts a request is being prepared or sent for in this process: two at once never both reach Sourcify. */
const inFlight = new Set<string>();

/**
 * Check everything that can be checked without Sourcify, then send the one request. Resolves with the pending attempt
 * (follow it with pollVerification) or with already_verified; rejects with a VerifyRefusal.
 */
export async function submitSimilarity(
  chainId: number,
  address: string,
  via: 'cli' | 'http',
  opts: { signal?: AbortSignal; /** Called once every local check passed, just before the request is sent. */ onSend?: () => void } = {},
): Promise<SubmitOutcome> {
  const key = `${chainId}:${address.toLowerCase()}`;
  if (inFlight.has(key)) throw new VerifyRefusal(409, 'in_progress', 'A similarity verification of this contract is being requested right now');
  inFlight.add(key);
  try {
    return await submitOnce(chainId, address, via, opts);
  } finally {
    inFlight.delete(key);
  }
}

async function submitOnce(chainId: number, address: string, via: 'cli' | 'http', opts: { signal?: AbortSignal; onSend?: () => void }): Promise<SubmitOutcome> {
  const a = address.toLowerCase();
  if (!verifyEnabled())
    throw new VerifyRefusal(403, 'verify_disabled', "verify-similar is off on this server: it publishes verifications to Sourcify's public database. Set BLAST_SOURCIFY_VERIFY=on to allow it.");
  if (!isChainId(chainId) || !io.supports(chainId)) throw new VerifyRefusal(400, 'unsupported_chain', `Sourcify does not verify contracts on chain ${chainId}`);
  if (!io.enabled()) throw new VerifyRefusal(503, 'sourcify_disabled', 'Sourcify is turned off on this server');

  // What the cache (or the index, when it took the source from Sourcify) already knows: a verified contract needs no request.
  const cached = io.cached(chainId, a);
  if (cached && cached !== 'not_found' && isMatch(cached.match)) return { status: 'already_verified', record: null, match: cached.match };
  const fromSourcify = sourceFromSourcify(chainId, a);
  if (fromSourcify) return { status: 'already_verified', record: null, match: fromSourcify };

  // One attempt at a time, Sourcify's cooldown, and the daily cap.
  const last = currentVerification(latestVerification(chainId, a));
  if (last?.status === 'pending') throw new VerifyRefusal(409, 'in_progress', `A similarity verification of this contract is already running (attempt #${last.id})`, { record: last });
  const until = cooldownUntil(chainId, a);
  if (until)
    throw new VerifyRefusal(429, 'cooldown', `Sourcify refuses another similarity attempt for this contract until ${utc(until)}${last?.code ? ` (${last.code})` : ''}`, { retryAfterSec: until - now(), record: last });
  const dayStart = Math.floor(now() / 86400) * 86400;
  if (attemptsSince(dayStart) >= VERIFY.dailyCap)
    throw new VerifyRefusal(429, 'daily_cap', `This install already asked Sourcify for ${VERIFY.dailyCap} similarity verifications today (the daily cap); the next is allowed after ${utc(dayStart + 86400)}`, {
      retryAfterSec: dayStart + 86400 - now(),
    });

  // Sourcify finds candidates by the first 75 bytes of runtime code: refuse shorter code before asking it.
  let code: CodeFacts;
  try {
    code = await codeFacts(chainId, a);
  } catch (e) {
    throw new VerifyRefusal(502, 'code_unavailable', `Could not read the contract's code to check its length: ${msgOf(e)}`);
  }
  if (code.size === 0) throw new VerifyRefusal(400, 'no_code', `There is no contract code at ${a} on ${getChain(chainId).name}`);
  if (code.size < VERIFY.minBytes) throw new VerifyRefusal(400, 'bytecode_too_short_for_similarity', tooShort(chainId, a, code));

  // The request: the only call in Blast Radius that writes to Sourcify.
  try {
    opts.onSend?.();
    const r = await io.verifySimilar(chainId, a, { signal: opts.signal });
    const verificationId = typeof r?.verificationId === 'string' && UUID.test(r.verificationId) ? r.verificationId.toLowerCase() : null;
    if (!verificationId) {
      const record = insertVerification({ chainId, address: a, status: 'error', code: 'no_verification_id', message: 'Sourcify accepted the request but sent no verification id to follow', via });
      throw new VerifyRefusal(502, 'no_verification_id', 'Sourcify accepted the request but sent no verification id to follow; look the contract up again in a few minutes', { record });
    }
    const record = insertVerification({ chainId, address: a, verificationId, status: 'pending', via });
    log.info(`sourcify: similarity verification of ${a} on chain ${chainId} submitted (job ${verificationId}, attempt #${record.id})`);
    return { status: 'pending', record };
  } catch (e) {
    if (e instanceof VerifyRefusal || isAbort(e)) throw e;
    const status = e instanceof SourcifyError ? e.status : null;
    const code = sourcifyCode(e);
    const msg = msgOf(e);
    if (status === 409) {
      const record = insertVerification({ chainId, address: a, status: 'already_verified', code: code ?? 'already_verified', message: msg, via });
      return { status: 'already_verified', record, match: await refreshCache(chainId, a) };
    }
    if (status === 429) {
      // Retry-After when Sourcify sent one; else its default cooldown after a failed attempt, or a minute while another
      // request for the contract is running there.
      const after =
        e instanceof SourcifyError && e.retryAfterMs
          ? Math.ceil(e.retryAfterMs / 1000)
          : code === 'similarity_recently_failed'
            ? VERIFY.cooldownSec
            : code === 'duplicate_verification_request'
              ? 60
              : null;
      const record = insertVerification({ chainId, address: a, status: 'refused', code: code ?? 'too_many_requests', message: msg, via, retryAt: after ? now() + after : null });
      const why =
        code === 'duplicate_verification_request'
          ? 'Sourcify is already verifying this contract'
          : code === 'similarity_recently_failed'
            ? 'A recent similarity attempt for this contract found no match'
            : 'Sourcify refused the request for now (HTTP 429)';
      throw new VerifyRefusal(429, code ?? 'too_many_requests', `${why}${after ? `; it accepts another after ${utc(now() + after)}` : ''}`, { retryAfterSec: after, record });
    }
    if (status === 400) {
      const record = insertVerification({ chainId, address: a, status: 'refused', code: code ?? 'bad_request', message: msg, via });
      throw new VerifyRefusal(400, code ?? 'bad_request', `Sourcify refused the request: ${msg}`, { record });
    }
    if (e instanceof SourcifyError && status === null && ['cap', 'disabled', 'unsupported', 'rate', 'unavailable'].includes(e.kind)) {
      // The core refused before sending anything (its daily cap, its breaker): nothing reached Sourcify.
      const retry = e.retryAfterMs ? Math.ceil(e.retryAfterMs / 1000) : null;
      throw new VerifyRefusal(e.kind === 'cap' ? 429 : 503, e.kind, `Not sent to Sourcify: ${msg}`, { retryAfterSec: retry });
    }
    const record = insertVerification({ chainId, address: a, status: 'error', code, message: msg, via });
    throw new VerifyRefusal(502, code ?? 'sourcify_error', `The request to Sourcify failed: ${msg}`, { record });
  }
}

/* ------------------------------------------------------------------ following the job */

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) return abort();
    const onAbort = () => {
      clearTimeout(t);
      abort();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Follow a pending attempt until Sourcify's job completes or VERIFY.pollBudgetMs passes (then `timeout`), with a
 * growing pause between requests (and at least Sourcify's Retry-After). Resolves with the final record.
 */
export async function pollVerification(id: number, opts: { signal?: AbortSignal; onUpdate?: (r: VerificationRecord, note: string) => void } = {}): Promise<VerificationRecord | null> {
  let rec = getVerification(id);
  if (!rec || rec.status !== 'pending' || !rec.verificationId) return rec;
  const jobId = rec.verificationId;
  const deadline = Date.now() + VERIFY.pollBudgetMs;
  let step = 0;
  let atLeast = 0;
  for (;;) {
    const delay = Math.max(VERIFY.pollDelaysMs[Math.min(step++, VERIFY.pollDelaysMs.length - 1)], atLeast);
    atLeast = 0;
    if (Date.now() + delay > deadline) break;
    await pause(delay, opts.signal);
    let s: Awaited<ReturnType<typeof io.verification>>;
    try {
      s = await io.verification(jobId, { signal: opts.signal });
    } catch (e) {
      if (isAbort(e) || opts.signal?.aborted) throw e;
      if (e instanceof SourcifyError && e.status === 404) {
        return updateVerification(rec.id, { status: 'error', code: 'job_not_found', message: 'Sourcify no longer knows this verification job' });
      }
      if (e instanceof SourcifyError && e.retryAfterMs) atLeast = e.retryAfterMs;
      opts.onUpdate?.(rec, `asking Sourcify for the job status failed (${msgOf(e)}); asking again`);
      continue;
    }
    if (!s?.isJobCompleted) {
      rec = updateVerification(rec.id, {}) ?? rec;
      opts.onUpdate?.(rec, 'Sourcify is still working on it');
      continue;
    }
    if (s.contract && isMatch(s.contract.match)) {
      // Refresh the cache first: whoever waits for `verified` (the drawer reloads on it) then reads the full answer.
      await refreshCache(rec.chainId, rec.address);
      rec = updateVerification(rec.id, { status: 'verified', match: s.contract.match, code: null, message: null }) ?? rec;
      log.info(`sourcify: ${rec.address} on chain ${rec.chainId} is now verified on Sourcify (${s.contract.match}, attempt #${rec.id})`);
      opts.onUpdate?.(rec, 'verified');
      return rec;
    }
    const code = typeof s.error?.customCode === 'string' ? s.error.customCode.slice(0, 64) : null;
    rec =
      updateVerification(rec.id, {
        status: 'failed',
        code,
        message: typeof s.error?.message === 'string' ? s.error.message : 'Sourcify finished without a match',
        retryAt: code === 'no_similar_match_found' ? now() + VERIFY.cooldownSec : null,
      }) ?? rec;
    opts.onUpdate?.(rec, 'finished without a match');
    return rec;
  }
  return updateVerification(rec.id, {
    status: 'timeout',
    message: `Sourcify was still working after ${Math.round(VERIFY.pollBudgetMs / 1000)} s; its job may still finish: look the contract up again later`,
  });
}

/** Jobs this server process follows in the background (started by POST …/verify-similar). */
const pollers = new Map<number, AbortController>();

/** Follow a pending attempt in the background (the HTTP route answers 202 at once). */
export function followInBackground(id: number): void {
  if (pollers.has(id)) return;
  const ctl = new AbortController();
  pollers.set(id, ctl);
  void pollVerification(id, { signal: ctl.signal })
    .catch((e) => {
      if (!isAbort(e)) log.warn(`sourcify: following verification attempt #${id} failed: ${msgOf(e)}`);
    })
    .finally(() => {
      if (pollers.get(id) === ctl) pollers.delete(id);
    });
}

export const isFollowing = (id: number): boolean => pollers.has(id);

/** Stop following every job (the server is stopping). Their records stay pending and read as timeout later. */
export function stopFollowing(): void {
  for (const c of pollers.values()) c.abort();
  pollers.clear();
}

/** A record as shown: a pending attempt that nobody follows any more (its process stopped) is finished as `timeout`. */
export function currentVerification(r: VerificationRecord | null): VerificationRecord | null {
  if (r && r.status === 'pending' && !pollers.has(r.id) && now() - r.updatedAt >= VERIFY.pendingStaleSec)
    return updateVerification(r.id, { status: 'timeout', message: 'Nobody followed this job to its end (the process that asked stopped); look the contract up again to see whether it got verified' });
  return r;
}

export const verificationById = (id: number): VerificationRecord | null => currentVerification(getVerification(id));
