/**
 * The feature's one door to the core's Sourcify client (src/sources/sourcify.ts). Every call that reaches the client
 * goes through `io`, so a test can replace one call at a time (`io.verifySimilar = async () => ...`), the way the
 * contacts feature's `io` is replaced, and a change in the core's interface is adapted here only. By default every
 * entry is the core's own function: nothing here answers on its own.
 *
 * The core does the fair-use work for every caller in the process: it paces requests, keeps the daily lookup cap and
 * the breaker (429 and 5xx stop it, Retry-After is honored), sends the descriptive User-Agent, asks only for the fields
 * it does not hold yet, and caches every answer (a verified contract for good, a 404 for a while). A call whose fields
 * are all cached is answered from the database with no request, also while Sourcify is turned off or paused.
 */
import {
  SOURCIFY_FIELDS,
  SourcifyError,
  cachedSourcifyAllChains,
  cachedSourcifyContract,
  sourcifyAllChains,
  sourcifyCheck,
  sourcifyCheckedAt,
  sourcifyContract,
  sourcifyEnabled,
  sourcifyRepoUrl,
  sourcifyStatus,
  sourcifySupports,
  sourcifyVerification,
  sourcifyVerifySimilar,
  type SourcifyCheck,
  type SourcifyCompilation,
  type SourcifyContract,
  type SourcifyDeployment,
  type SourcifyField,
  type SourcifyMatch,
  type SourcifyMinimal,
  type SourcifyProxy,
  type SourcifyStatus,
} from '../../sources/sourcify.ts';
import { rpc } from '../../sources/rpc.ts';

export { SourcifyError, sourcifyCheck };
export type { SourcifyCheck, SourcifyCompilation, SourcifyContract, SourcifyDeployment, SourcifyField, SourcifyMatch, SourcifyMinimal, SourcifyProxy, SourcifyStatus };

/** The fields the drawer, the CLI and the HTTP route ask for by default: small, and all that is shown. */
export const DRAWER_FIELDS: SourcifyField[] = ['compilation', 'deployment', 'proxyResolution'];
/** Every field a caller may ask for: the core's own list (never `all`, metadata, stdJsonInput/Output, storage layout or bytecode details). */
export const ALLOWED_FIELDS: readonly SourcifyField[] = SOURCIFY_FIELDS;

/** What the core's cache holds for one contract: a verified contract, 'not_found' (a cached 404), or null (never asked). */
export type CachedContract = ReturnType<typeof cachedSourcifyContract>;

export const io = {
  enabled: (): boolean => sourcifyEnabled(),
  supports: (chainId: number): boolean => sourcifySupports(chainId),
  repoUrl: (chainId: number, address: string): string => sourcifyRepoUrl(chainId, address),
  /** One contract with these fields (null: not verified on Sourcify). Network only for what the cache lacks. */
  contract: (chainId: number, address: string, fields: SourcifyField[], opts?: Parameters<typeof sourcifyContract>[3]) => sourcifyContract(chainId, address, fields, opts),
  /** The cache only, synchronously: never a network call. */
  cached: (chainId: number, address: string): CachedContract => cachedSourcifyContract(chainId, address),
  /** When Sourcify last answered for the contract (a verified answer, or a 404 within its TTL), from the cache; null when unknown. */
  checkedAt: (chainId: number, address: string): number | null => sourcifyCheckedAt(chainId, address),
  /** Every chain the address is verified on (cached about a day). */
  allChains: (address: string, opts?: Parameters<typeof sourcifyAllChains>[1]) => sourcifyAllChains(address, opts),
  /** The cached all-chains answer, synchronously (never a network call); null when none is cached or it is over a day old. */
  cachedAllChains: (address: string): SourcifyMinimal[] | null => cachedSourcifyAllChains(address),
  status: (): SourcifyStatus => sourcifyStatus(),
  /** WRITES to Sourcify's public database: only verify.ts calls it, for one contract an admin asked for. */
  verifySimilar: (chainId: number, address: string, opts?: { signal?: AbortSignal }) => sourcifyVerifySimilar(chainId, address, opts),
  /** The status of a verification job Sourcify accepted. */
  verification: (verificationId: string, opts?: { signal?: AbortSignal }) => sourcifyVerification(verificationId, opts),
  /** Runtime code of an address the index holds no code for (one eth_getCode), for the 75-byte check. */
  getCode: (chainId: number, address: string): Promise<string> => rpc(chainId).call<string>('eth_getCode', [address, 'latest']),
};

/** Sourcify's customCode on a core error (bytecode_too_short_for_similarity, similarity_recently_failed, ...), if it sent one. */
export const sourcifyCode = (e: unknown): string | null => (e instanceof SourcifyError ? e.code : null);
