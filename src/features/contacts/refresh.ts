/**
 * The network side of contacts: fill the caches resolve.ts reads, for a list of contracts on one chain.
 *
 *   1. creation   who created each contract and its factory/implementation (Blockscout's Etherscan-compatible API,
 *                 10 per call, free; then Etherscan contractCreation, 5 per call, only within an explicit budget or
 *                 allowance). Factories go first (they name the code owner of every child), then direct deployments,
 *                 then implementations, then factory children (whose creator only names the pool's own deployer).
 *   2. metadata   Blockscout tags for the contracts, their factories, implementations and creators (50 per call)
 *   3. address    Blockscout names and ENS names (one call each, only where Blockscout has a route to the chain, and
 *                 only up to a limit: busy contracts can be slow)
 *   4. security   security.txt for the domains a trusted source names for the teams (safeFetch, 3 at a time), and for
 *                 the domains contracts declare in their own source only when `declared` (an explicit lookup): a
 *                 fetch tells that domain's owner someone looked, so queries never trigger one
 *
 * Every step checks the abort signal and the deadline between units of work. Only upstream failures (HTTP 5xx, a
 * natural timeout, DNS or connection trouble) are cached, briefly; a timeout we shortened to fit a deadline, a
 * cancellation, a rate-limit park and a refusal (plan, key, credits) are never cached, so the next lookup tries again.
 * Blockscout calls carry `priority` (default 'background'): the drawer and the CLI pass 'interactive'. Jobs and
 * explicit lookups pass `retryErrors` and retry cached failures at once. Lookups already running in another refresh of this process are
 * skipped, so overlapping jobs never pay twice for the same address. Nothing here throws for network trouble.
 */
import { now } from '../../db/db.ts';
import { etherscan } from '../../sources/etherscan.ts';
import { chunk, mapLimit } from '../../util/async.ts';
import { redact } from '../../config.ts';
import { BlockscoutError, fetchAddressInfo, fetchCreations, fetchMetadata, instanceFor, instanceNote, parseCreations, METADATA_BATCH, STOP_KINDS, type Creation } from './blockscout.ts';
import type { BlockscoutPriority } from '../../sources/blockscout.ts';
import { fetchSecurityTxt } from './securitytxt.ts';
import { getCreation, getSecurityTxt, getSource, isFresh, putCreation, putSecurityTxt, putSource } from './store.ts';
import { Resolver, blockscoutOnlyUnknown } from './resolve.ts';
import { PUBLIC_DEPLOYERS, isAddress } from './util.ts';

export type RefreshOptions = {
  signal?: AbortSignal;
  /** Epoch ms after which no new unit of work starts. */
  deadline?: number;
  /** Blockscout tags (default true). */
  metadata?: boolean;
  /** Creation lookups through Blockscout (default true). */
  creation?: boolean;
  /** Etherscan contractCreation calls allowed (5 addresses each). Default 0: Etherscan is only spent when asked. */
  etherscanBudget?: number;
  /** A shared allowance instead of a budget: called before each Etherscan call, which is made only when it says yes. */
  etherscanTake?: () => boolean;
  /** Blockscout address-API calls allowed (names, ENS). Default 0. */
  addressInfo?: number;
  /** security.txt domains to fetch. Default 0. */
  securityTxt?: number;
  /** Also fetch security.txt of domains only a contract's own declaration names (explicit lookups only). */
  declared?: boolean;
  /** Retry cached failures now instead of waiting out their TTL (jobs and explicit lookups). */
  retryErrors?: boolean;
  /** Ignore cache freshness. */
  force?: boolean;
  /** For the Blockscout client: 'interactive' (a person waits: the drawer, the CLI) or 'background' (default: jobs, automatic lookups). */
  priority?: BlockscoutPriority;
  log?: (m: string) => void;
  progress?: (done: number, total?: number, note?: string) => void;
};

export type RefreshReport = {
  chainId: number;
  addresses: number;
  creation: { blockscoutCalls: number; etherscanCalls: number; found: number; unknown: number };
  metadata: { calls: number; looked: number; tagged: number };
  addressInfo: { calls: number; ok: number; failed: number };
  securityTxt: { fetched: number; ok: number; domains: string[] };
  notes: string[];
  stoppedEarly: boolean;
  ms: number;
};

export const TTL = {
  metadataOk: 7 * 86400,
  metadataEmpty: 3 * 86400,
  /** An upstream failure (5xx, a natural timeout, network trouble) is retried after this. */
  error: 15 * 60,
  addressOk: 14 * 86400,
  addressEmpty: 7 * 86400,
  /** A creation lookup that Etherscan answered with nothing is retried after this. */
  creationRetry: 7 * 86400,
  /** A creation lookup only Blockscout answered with nothing is retried through Blockscout after this. */
  creationRetryBlockscout: 86400,
};

/** Per-request time limits when no deadline is closer. */
const NATURAL = { creation: 20_000, metadata: 15_000, address: 10_000, securityTxt: 5_000 };

const msg = (e: unknown) => redact(e instanceof Error ? e.message : String(e)).slice(0, 200);

/**
 * Whether a failed Blockscout request says something about the upstream worth remembering for a while: an HTTP 5xx,
 * a timeout we did not shorten, DNS or connection trouble. Never a cancellation, a timeout cut short by our own
 * deadline, a rate limit (the host is parked instead), a challenge or a refusal (the client remembers those itself),
 * and never a request the client did not send (it skipped a failing host: nothing was learned about this address).
 */
export function cacheableFailure(e: unknown, shortened: boolean): boolean {
  if (!(e instanceof BlockscoutError) || !e.sent) return false;
  if (e.kind === 'http') return e.status >= 500;
  if (e.kind === 'timeout') return !shortened;
  return e.kind === 'network';
}

/** What another refresh in this process is looking up right now: `${phase}:${chainId}:${address}` or `txt:${domain}`. */
const inflight = new Set<string>();
/** Mark keys as in flight for the duration of fn (keys already in flight elsewhere are left to their owner). */
async function claim<T>(keys: string[], fn: (mine: Set<string>) => Promise<T>): Promise<T> {
  const mine = new Set(keys.filter((k) => !inflight.has(k)));
  for (const k of mine) inflight.add(k);
  try {
    return await fn(mine);
  } finally {
    for (const k of mine) inflight.delete(k);
  }
}

/** Look up everything the caches lack for these contracts. See the module comment for the order. */
export async function refreshContacts(chainId: number, input: string[], opts: RefreshOptions = {}): Promise<RefreshReport> {
  const t0 = Date.now();
  const at = now();
  const report: RefreshReport = {
    chainId,
    addresses: 0,
    creation: { blockscoutCalls: 0, etherscanCalls: 0, found: 0, unknown: 0 },
    metadata: { calls: 0, looked: 0, tagged: 0 },
    addressInfo: { calls: 0, ok: 0, failed: 0 },
    securityTxt: { fetched: 0, ok: 0, domains: [] },
    notes: [],
    stoppedEarly: false,
    ms: 0,
  };
  const log = opts.log ?? (() => {});
  const priority = opts.priority ?? 'background';
  const stop = () => {
    if (opts.signal?.aborted || (opts.deadline !== undefined && Date.now() >= opts.deadline)) {
      report.stoppedEarly = true;
      return true;
    }
    return false;
  };
  /** The per-request limit, and whether the deadline made it shorter than the natural one. */
  const limit = (natural: number) => {
    const left = opts.deadline !== undefined ? Math.max(500, opts.deadline - Date.now()) : natural;
    return { timeoutMs: Math.min(natural, left), shortened: left < natural };
  };
  /** A cached row that may be skipped: fresh, and not a failure when the caller retries failures. */
  const fresh = (row: { status: string; expiresAt: number } | null) => !opts.force && isFresh(row, at) && !(opts.retryErrors && row!.status === 'error');
  const targets = [...new Set(input.filter((a) => isAddress(a)).map((a) => a.toLowerCase()))];
  report.addresses = targets.length;
  if (!targets.length) return report;

  // The family: factories and implementations matter for every member. Public CREATE2 deployers are no family.
  let R = new Resolver(at);
  const factories: string[] = [];
  const impls: string[] = [];
  const children = new Set<string>();
  for (const a of targets) {
    const f = R.factoryOf(chainId, a);
    if (f) {
      children.add(a);
      if (!factories.includes(f)) factories.push(f);
    }
    const i = R.contract(chainId, a)?.implementation;
    if (i && i !== a && !impls.includes(i)) impls.push(i);
  }
  const direct = targets.filter((a) => !children.has(a));
  const family = [...new Set([...factories, ...direct, ...impls, ...children])];

  // Progress in units of work (one address looked up, one domain fetched); planned grows as each phase starts.
  let done = 0;
  let planned = 0;
  const plan = (n: number) => {
    planned += n;
  };
  const progress = (note: string) => opts.progress?.(done, Math.max(planned, done), note);

  /* 1. creation */
  const budget = Math.max(0, Math.floor(opts.etherscanBudget ?? 0));
  const canEtherscan = budget > 0 || typeof opts.etherscanTake === 'function';
  if (opts.creation !== false || canEtherscan) {
    // Blockscout first for what nobody answered yet (or a Blockscout "unknown" older than a day); Etherscan next for
    // what Blockscout does not know, including a Blockscout "unknown" Etherscan was never asked about.
    const askBlockscout = (a: string) => {
      const c = getCreation(chainId, a);
      if (!c || opts.force) return true;
      return blockscoutOnlyUnknown(c) && c.fetchedAt < at - TTL.creationRetryBlockscout;
    };
    const askEtherscan = (a: string) => {
      const c = getCreation(chainId, a);
      if (!c || opts.force) return true;
      if (c.deployer || c.factory) return false;
      return c.source === 'blockscout' || c.fetchedAt < at - TTL.creationRetry;
    };
    await claim(
      family.map((a) => `creation:${chainId}:${a}`),
      async (mine) => {
        const free = family.filter((a) => mine.has(`creation:${chainId}:${a}`));
        const needBs = opts.creation !== false ? free.filter(askBlockscout) : [];
        plan(new Set([...needBs, ...(canEtherscan ? free.filter(askEtherscan) : [])]).size);
        const foundNow = new Set<string>();
        const store = (list: Creation[], source: 'blockscout' | 'etherscan', url: string) => {
          for (const c of list) {
            putCreation(chainId, c.address, { deployer: c.deployer, factory: c.factory, txHash: c.txHash, block: c.block, source, url });
            foundNow.add(c.address);
            report.creation.found++;
          }
        };
        const answered = new Set<string>();
        if (needBs.length && !stop()) {
          if (instanceFor(chainId, priority)) {
            for (const part of chunk(needBs, 10)) {
              if (stop()) break;
              try {
                const r = await fetchCreations(chainId, part, { signal: opts.signal, timeoutMs: limit(NATURAL.creation).timeoutMs, priority });
                report.creation.blockscoutCalls += r.calls;
                store(r.found, 'blockscout', r.url);
                for (const a of part) {
                  answered.add(a);
                  // Blockscout knows no creation for it: remember that. Etherscan may still know (askEtherscan), so
                  // the creator stays pending until Etherscan has answered too.
                  if (!foundNow.has(a) && !getCreation(chainId, a)?.deployer) {
                    putCreation(chainId, a, { deployer: null, factory: null, txHash: null, block: null, source: 'blockscout', url: null });
                    report.creation.unknown++;
                  }
                }
              } catch (e) {
                report.notes.push(`Blockscout creation lookup failed: ${msg(e)}`);
                // Refused (plan, key, credits), challenged, rate-limited or cancelled: the rest of this phase would fail the same way.
                if (e instanceof BlockscoutError && STOP_KINDS.has(e.kind)) break;
              }
              done += part.length;
              progress('creators (Blockscout)');
            }
          } else report.notes.push(instanceNote(chainId, priority) ?? '');
        }
        // Etherscan: what is still unknown, including what Blockscout just said it does not know.
        const needEs = free.filter((a) => !foundNow.has(a) && askEtherscan(a));
        const asked = new Set<string>();
        if (needEs.length && canEtherscan && !stop()) {
          const take = opts.etherscanTake ?? (() => report.creation.etherscanCalls < budget);
          for (const part of chunk(needEs, 5)) {
            if (stop() || !take()) break;
            try {
              report.creation.etherscanCalls++;
              const res = await etherscan(chainId).contractCreation(part);
              const url = `https://api.etherscan.io/v2/api?chainid=${chainId}&module=contract&action=getcontractcreation`;
              store(parseCreations(res), 'etherscan', url);
              // Etherscan answered for these and knows no creation: remember that (retried after a week).
              for (const a of part) {
                asked.add(a);
                if (!foundNow.has(a)) {
                  putCreation(chainId, a, { deployer: null, factory: null, txHash: null, block: null, source: 'etherscan', url: null });
                  report.creation.unknown++;
                }
              }
              done += part.length;
              progress('creators (Etherscan)');
            } catch (e) {
              report.notes.push(`Etherscan creation lookup failed: ${msg(e)}`);
              break;
            }
          }
        }
        // Nobody could answer these yet (Blockscout failed or was skipped, Etherscan not asked).
        const unanswered = new Set([...needBs.filter((a) => !answered.has(a)), ...needEs].filter((a) => !foundNow.has(a) && !asked.has(a)));
        if (unanswered.size) report.notes.push(`${unanswered.size} creation lookups left for later${canEtherscan ? '' : ' (no Etherscan budget given)'}`);
      },
    );
  }

  /* 2. metadata: the family plus every creator account (a tagged deployer names a team) */
  if (opts.metadata !== false && !stop()) {
    R = new Resolver(at);
    const accounts = new Set<string>();
    for (const a of family) {
      const c = R.creation(chainId, a);
      if (c?.deployer) accounts.add(c.deployer);
      // A factory's tags name its team, or mark it as a public deployment service; the well-known ones need no lookup.
      if (c?.factory && !PUBLIC_DEPLOYERS.has(c.factory)) accounts.add(c.factory);
    }
    const all = [...new Set([...family, ...accounts])];
    await claim(
      all.map((a) => `metadata:${chainId}:${a}`),
      async (mine) => {
        const need = all.filter((a) => mine.has(`metadata:${chainId}:${a}`) && !fresh(getSource(chainId, a, 'blockscout-metadata')));
        plan(need.length);
        for (const part of chunk(need, METADATA_BATCH)) {
          if (stop()) break;
          const lim = limit(NATURAL.metadata);
          try {
            const r = await fetchMetadata(chainId, part, { signal: opts.signal, timeoutMs: lim.timeoutMs, priority });
            report.metadata.calls += r.calls;
            for (const [a, tags] of r.tags) {
              putSource(chainId, a, 'blockscout-metadata', { status: tags.length ? 'ok' : 'empty', data: tags, url: r.url, ttlSec: tags.length ? TTL.metadataOk : TTL.metadataEmpty });
              report.metadata.looked++;
              if (tags.length) report.metadata.tagged++;
            }
          } catch (e) {
            report.metadata.calls++;
            report.notes.push(`Blockscout metadata failed: ${msg(e)}`);
            if (cacheableFailure(e, lim.shortened)) {
              for (const a of part) {
                // keep an older good answer; otherwise remember the upstream failure briefly
                const prev = getSource(chainId, a, 'blockscout-metadata');
                if (!prev || prev.status === 'error') putSource(chainId, a, 'blockscout-metadata', { status: 'error', url: null, ttlSec: TTL.error, error: msg(e) });
              }
            }
            if (opts.signal?.aborted || (e instanceof BlockscoutError && STOP_KINDS.has(e.kind))) break;
          }
          done += part.length;
          progress('Blockscout tags');
        }
      },
    );
  }

  /* 3. address API: names and ENS names, for the contracts themselves (rank order) */
  const maxAddr = Math.max(0, Math.floor(opts.addressInfo ?? 0));
  if (maxAddr > 0 && !stop()) {
    if (!instanceFor(chainId, priority)) report.notes.push(instanceNote(chainId, priority) ?? '');
    else {
      await claim(
        targets.map((a) => `address:${chainId}:${a}`),
        async (mine) => {
          const need = targets.filter((a) => mine.has(`address:${chainId}:${a}`) && !fresh(getSource(chainId, a, 'blockscout-address'))).slice(0, maxAddr);
          plan(need.length);
          let rateLimited = false;
          await mapLimit(need, 2, async (a) => {
            if (stop() || rateLimited) return;
            report.addressInfo.calls++;
            const lim = limit(NATURAL.address);
            try {
              const r = await fetchAddressInfo(chainId, a, { signal: opts.signal, timeoutMs: lim.timeoutMs, priority });
              if (r.info) {
                putSource(chainId, a, 'blockscout-address', { status: 'ok', data: r.info, url: r.url, ttlSec: TTL.addressOk });
                // Blockscout's creator is the factory (or the public CREATE2 deployer) for a contract another contract
                // created: only record a creator we can place.
                const known = getCreation(chainId, a);
                const creatorContract = new Resolver(at).creatorContract(chainId, a);
                if (!known && r.info.creator && r.info.creator !== creatorContract && !PUBLIC_DEPLOYERS.has(r.info.creator))
                  putCreation(chainId, a, { deployer: r.info.creator, factory: null, txHash: r.info.creationTx, block: null, source: 'blockscout', url: r.url });
              } else putSource(chainId, a, 'blockscout-address', { status: 'empty', url: r.url, ttlSec: TTL.addressEmpty });
              report.addressInfo.ok++;
            } catch (e) {
              report.addressInfo.failed++;
              if (e instanceof BlockscoutError && STOP_KINDS.has(e.kind)) {
                rateLimited = true;
                if (e.kind !== 'aborted' && !report.notes.some((n) => n.startsWith('Blockscout names stopped'))) report.notes.push(`Blockscout names stopped: ${msg(e)}`);
                return; // not this address's fault: ask again on a later run
              }
              const prev = getSource(chainId, a, 'blockscout-address');
              if (cacheableFailure(e, lim.shortened) && (!prev || prev.status !== 'ok'))
                putSource(chainId, a, 'blockscout-address', { status: 'error', url: null, ttlSec: TTL.error, error: msg(e) });
            }
            done++;
            progress('Blockscout names');
          });
        },
      );
    }
  }

  /* 4. security.txt for the domains the teams point at (and the declared ones, when asked) */
  const maxTxt = Math.max(0, Math.floor(opts.securityTxt ?? 0));
  if (maxTxt > 0 && !stop()) {
    R = new Resolver(at);
    const domains: string[] = [];
    for (const a of targets) {
      for (const d of R.domainsFor(chainId, a, {}, { declared: opts.declared })) if (!domains.includes(d)) domains.push(d);
      if (domains.length >= maxTxt * 4) break;
    }
    await claim(
      domains.map((d) => `txt:${d}`),
      async (mine) => {
        const need = domains.filter((d) => mine.has(`txt:${d}`) && !fresh(getSecurityTxt(d))).slice(0, maxTxt);
        plan(need.length);
        await mapLimit(need, 3, async (d) => {
          if (stop()) return;
          const lim = limit(NATURAL.securityTxt);
          const f = await fetchSecurityTxt(d, { signal: opts.signal, timeoutMs: lim.timeoutMs });
          // Our own doing, not the site's: a cancellation, or a timeout we cut short. Ask again next time.
          if (f.status === 'error' && (f.errorCode === 'aborted' || opts.signal?.aborted || (f.errorCode === 'timeout' && lim.shortened))) return;
          putSecurityTxt(f);
          report.securityTxt.fetched++;
          report.securityTxt.domains.push(d);
          if (f.status === 'ok') report.securityTxt.ok++;
          log(`security.txt ${d}: ${f.status}${f.url ? ` (${f.url})` : ''}`);
          done++;
          progress('security.txt');
        });
      },
    );
  }

  // Each note once: the creation and the names steps meet the same refusal of a chain's Blockscout route.
  report.notes = [...new Set(report.notes.filter(Boolean))].slice(0, 10);
  report.ms = Date.now() - t0;
  return report;
}
