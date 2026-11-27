/**
 * Where watch discovery lists a chain's newest contracts (Blockscout or Sourcify), decided from what the shared clients
 * know right now, without a request. Used by the run (discovery.ts), the scheduler tick (run.ts) and the settings
 * API (routes.ts), so the card shows the source a run would use.
 */
import { chainLabel } from '../../chains.ts';
import { blockscoutRoute } from '../../sources/blockscout.ts';
import { sourcifyEnabled, sourcifySupports } from '../../sources/sourcify.ts';

/** Sourcify listing pages (200 contracts each) one run reads at most: its daily listing budget is shared by every chain and `discover sourcify`. */
export const SOURCIFY_PAGES_PER_RUN = 5;
/** On the Sourcify path a chain is discovered at most this often (minutes), whatever its everyMin: 5 chains every 10 minutes would spend the daily listing budget. */
export const SOURCIFY_MIN_EVERY_MIN = 30;

export type DiscoverySource = {
  /** Where the newest step lists the chain now: Blockscout (per language), Sourcify (once per chain, every language), or nowhere. */
  via: 'blockscout' | 'sourcify' | null;
  /** Why Blockscout is not the source (or is not confirmed): its route's reason or caveat; null when it is. */
  reason: string | null;
};

/**
 * Where watch discovery lists a chain's newest contracts right now, from what the clients know (no network):
 * Blockscout where its background route reaches the chain and is confirmed; else Sourcify where it is on and serves
 * the chain; else Blockscout where it is available but not confirmed yet (PRO on a chain the free plan lacks: the
 * first request tells); else nowhere, with the reason.
 */
export function discoverySource(chainId: number): DiscoverySource {
  const bs = blockscoutRoute(chainId, 'background');
  const sourcify = sourcifyEnabled() && sourcifySupports(chainId);
  if (bs.available && bs.confirmed) return { via: 'blockscout', reason: null };
  if (sourcify) return { via: 'sourcify', reason: bs.available ? bs.note : bs.reason };
  if (bs.available) return { via: 'blockscout', reason: bs.note };
  return {
    via: null,
    reason: `${bs.reason ?? `Blockscout cannot reach ${chainLabel(chainId)}`}; ${sourcifySupports(chainId) ? 'Sourcify is turned off (BLAST_SOURCIFY=off)' : 'Sourcify does not serve this chain'}`,
  };
}

/** Minutes between scheduled runs of a chain's discovery: its everyMin, at least SOURCIFY_MIN_EVERY_MIN on the Sourcify path. */
export const effectiveEveryMin = (chainId: number, everyMin: number): number => (discoverySource(chainId).via === 'sourcify' ? Math.max(everyMin, SOURCIFY_MIN_EVERY_MIN) : everyMin);
