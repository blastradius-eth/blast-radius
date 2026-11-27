import { errText, redact } from '../config.ts';
import { chainLabel, getChain } from '../chains.ts';
import { stmt } from '../db/db.ts';
import { discoverBlockscout, expandFactories } from './discover.ts';
import { BlockscoutError, blockscoutRoute, type BlockscoutPriority } from '../sources/blockscout.ts';
import { fetchQueued } from './fetch.ts';
import { discoverSourcify } from './sourcify.ts';
import { sourcifyEnabled, sourcifySupports } from '../sources/sourcify.ts';
import type { RunOpts } from '../util/async.ts';
import { log } from '../util/log.ts';

/**
 * What to do on a chain Blockscout will not list (CLI words; the web shows the same): list it keylessly with Sourcify
 * where Sourcify serves the chain, else queue the addresses you know.
 */
export const queueByHandHint = (chainId: number) => {
  const key = getChain(chainId).key;
  const byHand = `discover addresses --chain ${key} <file>`;
  return sourcifySupports(chainId) && sourcifyEnabled()
    ? `list it keylessly with: discover sourcify --chain ${key} (or ingest --chain ${key} --source sourcify; every language), or queue known addresses with: ${byHand}`
    : `queue known addresses with: ${byHand}`;
};

/** Where ingestion lists contracts: Blockscout (per language), or Sourcify's keyless listing (every language). */
export type IngestSource = 'blockscout' | 'sourcify';

/** Addresses waiting to be fetched, on one chain or (chainId omitted) on every chain. */
export const queued = (chainId?: number) =>
  (
    (chainId === undefined
      ? stmt(`SELECT COUNT(*) n FROM contracts WHERE status = 'queued'`).get()
      : stmt(`SELECT COUNT(*) n FROM contracts WHERE chain_id = ? AND status = 'queued'`).get(chainId)) as { n: number }
  ).n;

/**
 * Build (or top up) the index for one language on one chain, with no protocol-specific knowledge:
 *   1. list every verified contract of that language (Blockscout), or with `source: 'sourcify'` the contracts verified
 *      on Sourcify since the last walk (keyless, every chain it serves, every language: `pages` of 200, default 5, at
 *      most 50; the fetcher learns each one's language from its source)
 *   2. fetch source + code for each (Etherscan + RPC), resolving proxies to implementations
 *   3. for every contract whose source deploys contracts, list its children and fetch those too
 *   4. repeat 2–3 until nothing new turns up
 * When Blockscout has no route to the chain (its public instance challenges API clients and there is no usable key),
 * or refuses it for a reason that is not an outage (the key's plan does not include the chain, or the credits are
 * below the background reserve), the error is logged and the rest still runs over whatever is queued (for example
 * addresses added with `discover addresses`). On a chain the configuration routes, any other discovery failure fails
 * the ingest (an outage must not pass for a complete run). `priority` is the Blockscout client's (default 'background').
 */
export async function ingestLanguage(
  chainId: number,
  language: 'vyper' | 'solidity',
  opts: { pages?: number; rounds?: number; maxChildren?: number; priority?: BlockscoutPriority; source?: IngestSource } & RunOpts = {},
) {
  getChain(chainId);
  const t0 = Date.now();
  const { signal } = opts;
  const source: IngestSource = opts.source ?? 'blockscout';
  const phase = (name: string) => (opts.onProgress ? (done: number, total?: number, note?: string) => opts.onProgress!(done, total, `${name}${note ? `: ${note}` : ''}`) : undefined);
  const summary = {
    chainId,
    language: source === 'sourcify' ? 'any' : language,
    source,
    discovered: 0,
    pages: 0,
    discoveryError: null as string | null,
    fetched: 0,
    factories: 0,
    children: 0,
    aborted: false,
    minutes: 0,
  };
  const routed = blockscoutRoute(chainId, opts.priority ?? 'background').configured;
  if (source === 'sourcify') {
    try {
      const d = await discoverSourcify(chainId, { pages: opts.pages, mode: 'newest', signal, onProgress: phase('discover') });
      summary.discovered = d.added;
      summary.pages = d.pages;
      if (d.stopped) summary.discoveryError = d.stopped;
      log.info(
        `discovery on ${chainLabel(chainId)} via Sourcify: ${d.added} new addresses from ${d.pages} page(s), every language${
          d.stopped ? `; stopped (${d.stopped}), the next run continues` : d.caughtUp ? '; caught up' : '; the next run continues from there'
        }`,
      );
    } catch (e) {
      // Refused before its first page (turned off, its daily listing budget, the breaker, the network): what is queued
      // is still fetched, as on a chain Blockscout will not list.
      summary.discoveryError = redact(errText(e));
      log.warn(`discovery on ${chainLabel(chainId)} via Sourcify failed, continuing with what is queued: ${summary.discoveryError}`);
    }
  } else {
    try {
      const d = await discoverBlockscout(chainId, language, { maxPages: opts.pages, signal, onProgress: phase('discover'), priority: opts.priority });
      summary.discovered = d.added;
      summary.pages = d.pages;
      log.info(`discovery on ${chainLabel(chainId)}: ${d.added} new addresses from ${d.pages} pages${d.done ? ' (complete)' : ''}`);
    } catch (e) {
      summary.discoveryError = redact(errText(e));
      const refused = e instanceof BlockscoutError && (e.kind === 'plan' || e.kind === 'credits');
      if (routed && !refused && !signal?.aborted)
        throw Object.assign(new Error(`discovery on ${chainLabel(chainId)} failed: ${summary.discoveryError}`), {
          status: e instanceof BlockscoutError ? 503 : ((e as { status?: number }).status ?? 502),
        });
      // A chain Blockscout will not list (the key's plan, a challenge): Sourcify can list it (source 'sourcify'), and
      // known addresses can still be queued by hand.
      const byHand = e instanceof BlockscoutError && (e.kind === 'plan' || e.kind === 'challenge') ? `; ${queueByHandHint(chainId)}` : '';
      log.warn(`discovery on ${chainLabel(chainId)} failed, continuing with what is queued: ${summary.discoveryError}${byHand}`);
    }
  }
  for (let round = 1; round <= (opts.rounds ?? 4); round++) {
    if (signal?.aborted) break;
    const n = await fetchQueued({ chainId, signal, onProgress: phase(`fetch round ${round}`) });
    const f = await expandFactories({ chainId, maxChildren: opts.maxChildren, signal, onProgress: phase(`factories round ${round}`) });
    summary.fetched += n;
    summary.factories += f.factories;
    summary.children += f.children;
    log.info(`round ${round}: fetched ${n}, scanned ${f.factories} factories → ${f.children} children, queue ${queued(chainId)}`);
    if (!f.factories && !queued(chainId)) break;
  }
  if (!signal?.aborted) summary.fetched += await fetchQueued({ chainId, signal, onProgress: phase('fetch') });
  summary.aborted = !!signal?.aborted;
  summary.minutes = +((Date.now() - t0) / 60000).toFixed(1);
  log.info(`ingest ${source === 'sourcify' ? 'via Sourcify' : language} on ${chainLabel(chainId)} ${summary.aborted ? 'stopped' : 'done'} in ${summary.minutes} min`);
  return summary;
}
