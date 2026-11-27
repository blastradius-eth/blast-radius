/**
 * Blockscout as a contacts source: public name tags and protocol tags (metadata service), names, ENS names and
 * creators (address API), and contract creation (its Etherscan-compatible API).
 *
 * Every request goes through the core client (src/sources/blockscout.ts): it picks each chain's route (the keyless
 * public instance or the PRO API), paces every host for all callers, parks an endpoint that answered 429 until its
 * reset, and holds BLOCKSCOUT_API_KEY. This module never sees the key; the provenance URLs it records are the client's,
 * which never hold it.
 *
 * What answers (checked 2026-11-26):
 *  - metadata.services.blockscout.com/api/v1/metadata?addresses=..&chainId=..: every chain, keyless; up to 200
 *    addresses per call (we send 50). Tags: protocol (with an appID), name ("Curve: alETH+ETH-f Pool",
 *    meta.tooltipUrl = project website, meta.main_entity), generic ("Liquidity Pool"), note (Kleros Scout submissions).
 *  - /api/v2/addresses/<a>: keyless on Ethereum (eth.blockscout.com) and OP Mainnet (explorer.optimism.io), within
 *    the 180 requests a minute per IP that /api/v2 lookups share there; Arbitrum through the PRO API with a key (the
 *    free plan includes it). Base and Polygon: their public instances challenge API clients and the free plan dropped
 *    them on 1 Oct 2026, so creators there come from Etherscan (refresh.ts, within a budget). Busy contracts
 *    (factories) can take longer than 25 s.
 *  - /api?module=contract&action=getcontractcreation: the same routes; 10 addresses per call; the same fields as
 *    Etherscan (contractCreator = the account that sent the creation transaction, contractFactory = the factory). The
 *    keyless /api allows only 10 requests an hour per IP: a 429 there parks that endpoint alone, and a background
 *    lookup then waits for it (or stops the phase) instead of spending PRO credits; the drawer moves on to PRO.
 */
import { getChain } from '../../chains.ts';
import {
  BlockscoutError,
  blockscoutGet,
  blockscoutMetadataGet,
  blockscoutRoute,
  hostParkedFor,
  io,
  METADATA_URL,
  resetBlockscoutState,
  type BlockscoutFailure,
  type BlockscoutPriority,
} from '../../sources/blockscout.ts';
import { chunk, sleep } from '../../util/async.ts';
import { cleanText, isAddress, parseHttpsUrl, teamKey } from './util.ts';

export const METADATA_BATCH = 50;
export const CREATION_BATCH = 10;

/**
 * The core client's error, test seam (io.fetch; globalThis.fetch also works) and endpoint state, under the names this
 * feature has always used. Kinds (see the core): plan | key | challenge | rate (a 429, or an endpoint still parked
 * after one: status 429) | credits | http | network | timeout (our per-request limit ran out) | aborted (the caller's
 * signal: a cancelled job, a query's deadline).
 */
export { BlockscoutError, METADATA_URL, hostParkedFor, io };
export type { BlockscoutFailure };
/** Forget rate limits, challenges and refusals seen so far (tests). */
export const resetHostState = (): void => resetBlockscoutState();

/** Failures after which the rest of a phase would fail the same way: stop it and leave the rest for a later run. */
export const STOP_KINDS: ReadonlySet<BlockscoutFailure> = new Set(['plan', 'key', 'challenge', 'rate', 'credits', 'aborted']);

/** How a chain's address and creation lookups would go right now (no network), or null when Blockscout cannot serve them. */
export function instanceFor(chainId: number, priority: BlockscoutPriority = 'interactive'): { via: 'public' | 'pro'; host: string } | null {
  const r = blockscoutRoute(chainId, priority);
  return r.available && r.via && r.host ? { via: r.via, host: r.host } : null;
}

/** Why a chain has no address/creation lookups right now, for messages (null when it has them). */
export function instanceNote(chainId: number, priority: BlockscoutPriority = 'interactive'): string | null {
  const r = blockscoutRoute(chainId, priority);
  if (r.available) return null;
  return `${r.reason ?? `no Blockscout route for ${getChain(chainId).name}`}. Names need it; creators come from Etherscan instead (within its budget), and tags still from the metadata service`;
}

/* ---------------------------------------------------------------- metadata */

export type BsTag = {
  name: string;
  /** protocol | name | generic | classifier | information | note | ... */
  type: string;
  slug: string;
  appId: string | null;
  website: string | null;
  entity: string | null;
  note: string | null;
};

const metaOf = (m: unknown): Record<string, unknown> => {
  if (m && typeof m === 'object' && !Array.isArray(m)) return m as Record<string, unknown>;
  if (typeof m !== 'string' || m.length > 20_000) return {};
  try {
    const o = JSON.parse(m);
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
};

export function parseTag(t: any): BsTag | null {
  if (!t || typeof t !== 'object') return null;
  const name = cleanText(t.name, 120);
  const type = cleanText(t.tagType, 24).toLowerCase();
  if (!name || !type) return null;
  const meta = metaOf(t.meta);
  const appId = cleanText(meta.appID, 60).toLowerCase() || null;
  const website = parseHttpsUrl(meta.tooltipUrl, 200);
  const entity = cleanText(meta.main_entity ?? meta.projectName, 80) || null;
  const note = type === 'note' ? cleanText(meta.data, 300) || null : null;
  return { name, type, slug: cleanText(t.slug, 80).toLowerCase(), appId, website, entity, note };
}

/** Tag names that are only a contract identifier ("Vyper_contract", "TokenERC20_v2"), not a label. */
/**
 * Names that say nothing about who runs a contract: a contract identifier ("Vyper_contract"), a bare word ("Proxy"),
 * nothing, or an explorer's placeholder for a name it has no record of ("<unknown>", "<unknown>:<unknown>"). Never a
 * label or a team.
 */
export const isGenericName = (n: string) =>
  !n.trim() || /^<[^<>]{0,40}>(?::<[^<>]{0,40}>)?$/.test(n.trim()) || /^[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]*$/.test(n) || /^(proxy|contract|token|unknown)$/i.test(n.trim());

/** The team a set of tags points at: a protocol tag, else a name tag's entity, else the "Team: thing" prefix of a name tag. */
export function teamFromTags(tags: BsTag[]): { name: string; key: string; website: string | null; via: 'protocol' | 'entity' | 'name-tag' } | null {
  const website = tags.find((t) => (t.type === 'protocol' || t.type === 'name') && t.website)?.website ?? null;
  const protocols = tags.filter((t) => t.type === 'protocol');
  if (protocols.length) {
    const p = protocols.find((t) => t.appId && t.slug === t.appId) ?? protocols[0];
    return { name: p.name, key: teamKey(p.appId ?? p.name), website, via: 'protocol' };
  }
  const names = tags.filter((t) => t.type === 'name' && !isGenericName(t.name));
  const withEntity = names.find((t) => t.entity);
  if (withEntity?.entity) return { name: withEntity.entity, key: teamKey(withEntity.entity), website, via: 'entity' };
  for (const t of names) {
    const m = /^([^:]{2,60}):\s+\S/.exec(t.name);
    if (m) return { name: m[1].trim(), key: teamKey(m[1]), website, via: 'name-tag' };
  }
  return null;
}

/** A tag name that is itself a deployment service: "Create2: Factory", "CreateX Factory", "Singletonfactory", ... */
export const DEPLOYER_SERVICE_NAME = /create2|create3|createx|singleton ?factory|deterministic deploy/i;

/**
 * Tags that mark a public deployment service (a CREATE2 factory anyone deploys through), not a team's own factory:
 * Blockscout's generic "Contract Deployer" tag on a contract that creates contracts, or a name such as "Create2:
 * Factory", "CreateX Factory", "ImmutableCreate2Factory", "Singletonfactory". (On an account that sent creation
 * transactions, "Contract Deployer" means a team's deployer; this check is only ever made for factories.)
 *
 * A factory whose tags also name a team is that team's own factory, not a public service: thirdweb's TWFactory carries
 * the generic "Contract Deployer" tag next to the name tag "Thirdweb: TWFactory" (entity thirdweb) and the protocol tag
 * "thirdweb", and every contract it created is thirdweb code. A tag that names a deployment service itself ("Create2:
 * Factory", a "CreateX" protocol tag) names no team. The known public deployers (PUBLIC_DEPLOYERS) stay public whatever
 * their tags say.
 */
export function isDeployerServiceTags(tags: BsTag[]): boolean {
  const marked = tags.some((t) => (t.type === 'generic' && /^contract deployer$/i.test(t.name)) || DEPLOYER_SERVICE_NAME.test(t.name));
  return marked && !teamFromTags(tags.filter((t) => !DEPLOYER_SERVICE_NAME.test(t.name)));
}

/**
 * Every team key the protocol and name tags of one address name on their own, each with that tag's website (what the
 * team directory in resolve.ts reads). Unlike teamFromTags, a website is only ever paired with the key of the tag that
 * carries it, so a pool tagged "Lido" (protocol) and "Curve: stETH Pool" (with Curve's website) never lends Curve's
 * website to Lido. Deployment-service tags name no team.
 */
export function tagTeams(tags: BsTag[]): { key: string; website: string | null }[] {
  const out: { key: string; website: string | null }[] = [];
  for (const t of tags) {
    if (DEPLOYER_SERVICE_NAME.test(t.name)) continue;
    let key: string | null = null;
    if (t.type === 'protocol') key = teamKey(t.appId ?? t.name);
    else if (t.type === 'name' && !isGenericName(t.name)) {
      const m = /^([^:]{2,60}):\s+\S/.exec(t.name);
      key = t.entity ? teamKey(t.entity) : m ? teamKey(m[1]) : null;
    }
    if (key && key !== 'unknown' && !out.some((x) => x.key === key && x.website === t.website)) out.push({ key, website: t.website });
  }
  return out;
}

/** Human labels from tags: name, protocol and generic tags (identifier-like contract names left out). */
export function labelsFromTags(tags: BsTag[]): string[] {
  const out: string[] = [];
  for (const type of ['name', 'protocol', 'generic', 'classifier', 'information']) {
    for (const t of tags) if (t.type === type && !isGenericName(t.name) && !out.includes(t.name)) out.push(t.name);
  }
  return out.slice(0, 10);
}

/**
 * Tags for many addresses on one chain (batched 50 per call). Every requested address gets an entry: [] when
 * Blockscout has no tags for it. Throws BlockscoutError when a batch fails (the caller records the error).
 */
export async function fetchMetadata(
  chainId: number,
  addresses: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number; priority?: BlockscoutPriority } = {},
): Promise<{ tags: Map<string, BsTag[]>; url: string; calls: number }> {
  const out = new Map<string, BsTag[]>();
  let calls = 0;
  const list = [...new Set(addresses.map((a) => a.toLowerCase()).filter((a) => isAddress(a)))];
  for (const part of chunk(list, METADATA_BATCH)) {
    opts.signal?.throwIfAborted();
    calls++;
    const r = await blockscoutMetadataGet({ addresses: part.join(','), chainId: String(chainId) }, { timeoutMs: opts.timeoutMs ?? 15_000, signal: opts.signal, priority: opts.priority });
    if (r.status !== 200 || !r.body || typeof r.body !== 'object') throw new BlockscoutError(`metadata service answered HTTP ${r.status}`, 'http', { status: r.status, chainId, via: r.via, host: r.host });
    const found = new Map<string, BsTag[]>();
    for (const [addr, v] of Object.entries((r.body.addresses ?? {}) as Record<string, any>)) {
      if (!isAddress(addr) || !v || !Array.isArray(v.tags)) continue;
      found.set(addr.toLowerCase(), v.tags.slice(0, 30).map(parseTag).filter((t: BsTag | null): t is BsTag => !!t));
    }
    for (const a of part) out.set(a, found.get(a) ?? []);
  }
  return { tags: out, url: `${METADATA_URL}?chainId=${chainId}`, calls };
}

/* ------------------------------------------------------------ address info */

export type BsAddress = {
  name: string | null;
  ens: string | null;
  creator: string | null;
  creationTx: string | null;
  isContract: boolean;
  isScam: boolean;
  reputation: string | null;
  tokenName: string | null;
  tokenSymbol: string | null;
};

export function parseAddressInfo(b: any): BsAddress {
  const addr = (v: unknown) => (isAddress(v) ? (v as string).toLowerCase() : null);
  return {
    name: cleanText(b?.name, 120) || null,
    ens: cleanText(b?.ens_domain_name, 120) || null,
    creator: addr(b?.creator_address_hash),
    creationTx: typeof b?.creation_transaction_hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(b.creation_transaction_hash) ? b.creation_transaction_hash.toLowerCase() : null,
    isContract: b?.is_contract === true,
    isScam: b?.is_scam === true,
    reputation: cleanText(b?.reputation, 24) || null,
    tokenName: cleanText(b?.token?.name, 120) || null,
    tokenSymbol: cleanText(b?.token?.symbol, 40) || null,
  };
}

/** One address from the v2 API on the chain's route. null when Blockscout does not know the address (404). */
export async function fetchAddressInfo(
  chainId: number,
  address: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; priority?: BlockscoutPriority } = {},
): Promise<{ info: BsAddress | null; url: string }> {
  const r = await blockscoutGet(chainId, `/api/v2/addresses/${address.toLowerCase()}`, {
    timeoutMs: opts.timeoutMs ?? 10_000,
    signal: opts.signal,
    priority: opts.priority,
    maxBytes: 1_000_000,
  });
  if (r.status === 404) return { info: null, url: r.url };
  if (r.status !== 200 || !r.body || typeof r.body !== 'object') throw new BlockscoutError(`${r.host} answered HTTP ${r.status}`, 'http', { status: r.status, chainId, via: r.via, host: r.host });
  return { info: parseAddressInfo(r.body), url: r.url };
}

/* ---------------------------------------------------------------- creation */

export type Creation = { address: string; deployer: string | null; factory: string | null; txHash: string | null; block: number | null };

/** Etherscan-format creation records (Etherscan and Blockscout share it) into Creation, invalid fields dropped. */
export function parseCreations(result: unknown): Creation[] {
  if (!Array.isArray(result)) return [];
  const addr = (v: unknown) => (isAddress(v) ? (v as string).toLowerCase() : null);
  const out: Creation[] = [];
  for (const x of result.slice(0, 50)) {
    const a = addr(x?.contractAddress);
    if (!a) continue;
    const block = Number(x?.blockNumber);
    out.push({
      address: a,
      deployer: addr(x?.contractCreator),
      factory: addr(x?.contractFactory),
      txHash: typeof x?.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(x.txHash) ? x.txHash.toLowerCase() : null,
      block: Number.isInteger(block) && block > 0 ? block : null,
    });
  }
  return out;
}

/** Contract creation for many addresses through Blockscout's Etherscan-compatible API (10 per call). */
export async function fetchCreations(
  chainId: number,
  addresses: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number; maxCalls?: number; priority?: BlockscoutPriority } = {},
): Promise<{ found: Creation[]; url: string; calls: number }> {
  const found: Creation[] = [];
  let calls = 0;
  let url: string | null = null;
  for (const part of chunk(addresses, CREATION_BATCH)) {
    if (opts.maxCalls !== undefined && calls >= opts.maxCalls) break;
    opts.signal?.throwIfAborted();
    calls++;
    const r = await blockscoutGet(chainId, '/api', {
      params: { module: 'contract', action: 'getcontractcreation', contractaddresses: part.join(',') },
      timeoutMs: opts.timeoutMs ?? 20_000,
      signal: opts.signal,
      priority: opts.priority,
    });
    if (r.status !== 200 || !r.body || typeof r.body !== 'object') throw new BlockscoutError(`${r.host} answered HTTP ${r.status}`, 'http', { status: r.status, chainId, via: r.via, host: r.host });
    // Provenance: the route that answered, without the address list.
    const u = new URL(r.url);
    u.searchParams.delete('contractaddresses');
    url = u.toString();
    // "No data found" (status 0) is a normal answer for addresses Blockscout has no creation for.
    found.push(...parseCreations(r.body.result));
    if (calls % 5 === 0) await sleep(50);
  }
  return { found, url: url ?? `${getChain(chainId).blockscout}/api?module=contract&action=getcontractcreation`, calls };
}
