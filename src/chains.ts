/**
 * Chain registry: every chain Blast Radius can index, and what each data source needs to reach it.
 *
 * Live checks, 2026-11-25 (re-run them before adding a chain or trusting a status below):
 *  - Infura: eth_chainId through every subdomain below returned the expected id, for each of the 5 configured
 *    project ids.
 *  - Multicall3 deploy blocks: binary search over archive eth_getCode for the first block with code at
 *    0xca11…ca11 (26-30 calls per chain, no errors). OP Mainnet serves its pre-Bedrock history, so its
 *    4,286,263 is checkable too.
 *  - Etherscan V2: one getsourcecode per L2 with the paid key returned verified source (GMX on Arbitrum,
 *    the OP token on OP Mainnet, AERO on Base, WMATIC/WPOL on Polygon). A free key also answered on Base and Arbitrum.
 *  - Blockscout, 2026-11-26 (src/sources/blockscout.ts routes every request): the keyless public instances of
 *    Ethereum (eth.blockscout.com) and OP Mainnet (explorer.optimism.io; optimism.blockscout.com answers 301 there)
 *    serve /api/v2/smart-contracts?filter=vyper (50 items per page). Their limits are per IP and per endpoint: the
 *    /api/v2 lookups and listings (addresses, token-balances, smart-contracts) share x-ratelimit-limit 180 a minute,
 *    /api/v2/stats has 10 a second, and the Etherscan-compatible /api (getcontractcreation) 10 an hour (a 429 with a
 *    reset of about 53 minutes once spent). Arbitrum, Base and Polygon answer API clients with HTTP 403 and a
 *    Cloudflare "Just a moment..." challenge (`discovery: 'blocked'`). The PRO API (api.blockscout.com/<chainId>/...,
 *    the same /api/v2 and /api paths) answers HTTP 402 without a key; with a free-plan key (Authorization: Bearer) it
 *    serves Ethereum, Arbitrum and OP Mainnet (stats, smart-contracts, addresses, token-balances, getcontractcreation;
 *    about 20 credits a call of 100,000 a day, 5 requests a second for the whole key; Arbitrum lists 1,490,025
 *    verified contracts), and answers Base and Polygon with HTTP 402 "Featured chain <id> requires one of the
 *    following plans: Builder, Business, Pro" (no credits charged): the free plan dropped them on 1 Oct 2026
 *    (`blockscoutPlans`). next_page_params from the public instance and from PRO are the same cursor (page 2 of the
 *    Ethereum Vyper listing was identical both ways). Sourcify v2 lists verified contracts on all
 *    five without a key (no language filter): `discover sourcify`.
 *  - DefiLlama: POL is priced now as coingecko:polygon-ecosystem-token, but before the 2024 MATIC to POL migration
 *    only coingecko:matic-network has prices (checked at 2022-06-01 and 2023-07-30), so Polygon falls back to it.
 *  - Sourcify v2, 2026-11-26: GET /chains lists all five as supported; GET /v2/contract/all-chains/0xca11…ca11
 *    (Multicall3) answers exact_match on each; GET /v2/contracts/<chainId> lists the newest verifications first
 *    (Base: two within one second). It serves single contracts: src/sources/sourcify.ts paces and caps every call.
 *  - Public JSON-RPC endpoints (`publicRpcs`), 2026-11-26, generic User-Agent, at most about 12 posts each: eth_chainId,
 *    eth_getBalance of the chain's wrapped native token at two old blocks (Ethereum 14,000,000 and 17,802,130;
 *    Arbitrum 50,000,000 and 150,000,000; OP 107,000,000 and 110,000,000; Base 2,000,000 and 10,000,000; Polygon
 *    20,000,000 and 40,000,000), its totalSupply() by eth_call at the second, a reverting eth_call, 'latest', and
 *    batches of 10, 50 and 100 (at the old block where it served one, else at 'latest'), or of the size a refusal names.
 *    `archive`: both old balances and the eth_call answered; `maxBatch`: the largest batch answered whole; `maxBody`:
 *    the largest request (bytes) it takes, where it refuses larger ones.
 *    `historyFrom`: Arbitrum's pre-Nitro blocks (before 22,207,817; Multicall3's deploy block is one) and OP's
 *    pre-Bedrock ones (before 105,235,063) have no state there ("missing trie node", "no state found for block").
 *    Notes: tenderly answers "missing trie node" with code 3, the revert code (src/sources/rpc.ts reads the message
 *    first); its gateways answered a batch of 10 sent right after a few calls with "rate limit exceeded", and batches of
 *    2 and 5 after a pause (checked on Base). nodies (same day, follow-up) limits a request's size, not its items: a body
 *    over about 5 KB gets an HTML 403 "Request forbidden by administrative rules" (4,747 bytes answered, 7,883 refused,
 *    a single Multicall3 aggregate3 as much as a batch; Ethereum and Base), and a batch over 10 items gets HTTP 200 with
 *    one error, "Batch too large: maximum allowed is 10 requests per batch"; tenderly, drpc, Blast API and publicnode
 *    answered a single 134 KB aggregate3 (300 calls). mainnet.base.org answers the items past 25 a second with -32007
 *    "25/second request limit reached". mainnet.optimism.io refuses batches over 10 (-32014). drpc's free plan refuses
 *    batches over 3 (Polygon: over 10) item by item, with HTTP 400, and has no history on Arbitrum ("Unknown state").
 *    publicnode answers history with "Archive requests require a personal token" (a single request: HTTP 403). Left
 *    out: Blast API's OP and Polygon endpoints ("Blast API is no longer available", so its other three may follow),
 *    polygon-rpc.com (401, tenant disabled), nodies on Polygon (paid plan), 1rpc.io (usage limit for the plan),
 *    arbitrum.drpc.org ('latest' only, batches of 3), and on Ethereum
 *    (probed the same day) eth.blockscout.com/api/eth-rpc (batches of 5, an hourly allowance, and the per-IP budget of
 *    the Blockscout instance contracts are also listed from), llamarpc (525), ankr and blockpi (need a key), merkle
 *    (429), payload.de (down) and cloudflare-eth.com ("Internal error").
 */
export type ChainKey = 'ethereum' | 'arbitrum' | 'optimism' | 'base' | 'polygon';
/** ok: works with the configured keys · plan: needs a plan upgrade · error: failed for another reason. */
export type EtherscanStatus = 'ok' | 'plan' | 'error';
/**
 * The chain's keyless public Blockscout instance: ok: it serves API clients · blocked: it answers them with a bot
 * challenge, so requests for the chain go through the PRO API (BLOCKSCOUT_API_KEY) or nowhere · error: other failure.
 * What a request does right now (the route, what the client learned) is src/sources/blockscout.ts blockscoutRoute().
 */
export type DiscoveryStatus = 'ok' | 'blocked' | 'error';

/**
 * A keyless public JSON-RPC endpoint: the RPC pool's 'public' tier (src/sources/rpc.ts, BLAST_PUBLIC_RPC). What it did
 * when last checked (see the live checks above); the pool learns from what it answers now.
 */
export type PublicRpc = {
  url: string;
  /** It served state at old blocks (balances, eth_call). false: 'latest' and recent blocks only. */
  archive: boolean;
  /** The first block it has state for, when it lacks an older part of the chain (default 0: all of it). */
  historyFrom?: number;
  /** The largest batch (items) it answered whole; 1: single requests only, never a batch. */
  maxBatch: number;
  /** The largest request body (bytes) it takes, when it refuses larger ones (default: no limit known). */
  maxBody?: number;
};

export type Chain = {
  id: number;
  key: ChainKey;
  name: string;
  short: string;
  /** Extra names accepted by parseChain (the id, key, short code and name always work). */
  aliases: readonly string[];
  /** Infura subdomain: https://<infura>.infura.io/v3/<project id>. */
  infura: string;
  /** Public Blockscout instance (keyless). */
  blockscout: string;
  /** DefiLlama coin prefix: <llama>:<token address>. */
  llama: string;
  /** Native coin. Priced through llamaId, then each fallback id in turn when a timestamp has no price. */
  native: { symbol: string; decimals: number; llamaId: string; llamaFallbackIds: readonly string[] };
  multicall3: { address: string; deployBlock: number };
  /** Block explorer for links: <explorer>/address/<address>. */
  explorer: string;
  /** Sourcify v2 serves this chain (GET /chains: supported): source fallback, discovery, lookups (src/sources/sourcify.ts). */
  sourcify: boolean;
  etherscan: EtherscanStatus;
  discovery: DiscoveryStatus;
  /**
   * Blockscout PRO API plans that include this chain, as last checked (2026-11-26): [] means every plan, the free one
   * included; otherwise the paid plans it needs. For messages before the first request only: routing follows what the
   * API answers, so a key on a plan that includes the chain works without a change here.
   */
  blockscoutPlans: readonly string[];
  /**
   * Keyless public JSON-RPC endpoints, as last checked (2026-11-26): extra capacity for the RPC pool per
   * BLAST_PUBLIC_RPC, never sent anything when it is off. Their operators see every address and block asked.
   */
  publicRpcs: readonly PublicRpc[];
};

export const DEFAULT_CHAIN = 1;

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
/** Featured chains Blockscout's free plan dropped on 1 Oct 2026 (HTTP 402 names these plans). */
const PAID_PLANS = ['Builder', 'Business', 'Pro'] as const;
const ETH = { symbol: 'ETH', decimals: 18, llamaId: 'coingecko:ethereum', llamaFallbackIds: [] };

export const CHAINS: readonly Chain[] = Object.freeze([
  {
    id: 1,
    key: 'ethereum',
    name: 'Ethereum',
    short: 'ETH',
    aliases: ['eth', 'mainnet', 'ethereum-mainnet', 'l1'],
    infura: 'mainnet',
    blockscout: 'https://eth.blockscout.com',
    llama: 'ethereum',
    native: ETH,
    multicall3: { address: MULTICALL3, deployBlock: 14_353_601 },
    explorer: 'https://etherscan.io',
    sourcify: true,
    etherscan: 'ok',
    discovery: 'ok',
    blockscoutPlans: [],
    publicRpcs: [
      { url: 'https://eth-mainnet.public.blastapi.io', archive: true, maxBatch: 100 },
      { url: 'https://mainnet.gateway.tenderly.co', archive: true, maxBatch: 5 },
      { url: 'https://eth-pokt.nodies.app', archive: true, maxBatch: 10, maxBody: 4_700 },
      { url: 'https://eth.drpc.org', archive: true, maxBatch: 3 },
      { url: 'https://ethereum-rpc.publicnode.com', archive: false, maxBatch: 100 },
    ],
  },
  {
    id: 42161,
    key: 'arbitrum',
    name: 'Arbitrum One',
    short: 'ARB',
    aliases: ['arb', 'arb1', 'arbitrum-one', 'arbitrum-mainnet'],
    infura: 'arbitrum-mainnet',
    blockscout: 'https://arbitrum.blockscout.com',
    llama: 'arbitrum',
    native: ETH,
    multicall3: { address: MULTICALL3, deployBlock: 7_654_707 },
    explorer: 'https://arbiscan.io',
    sourcify: true,
    etherscan: 'ok',
    discovery: 'blocked',
    blockscoutPlans: [],
    publicRpcs: [
      { url: 'https://arbitrum-one.public.blastapi.io', archive: true, maxBatch: 100 },
      { url: 'https://arbitrum.gateway.tenderly.co', archive: true, historyFrom: 22_207_817, maxBatch: 5 },
      { url: 'https://arb-pokt.nodies.app', archive: true, historyFrom: 22_207_817, maxBatch: 10, maxBody: 4_700 },
      { url: 'https://arb1.arbitrum.io/rpc', archive: false, maxBatch: 50 },
      { url: 'https://arbitrum-one-rpc.publicnode.com', archive: false, maxBatch: 100 },
    ],
  },
  {
    id: 10,
    key: 'optimism',
    name: 'OP Mainnet',
    short: 'OP',
    aliases: ['op', 'opt', 'op-mainnet', 'optimism-mainnet'],
    infura: 'optimism-mainnet',
    blockscout: 'https://explorer.optimism.io',
    llama: 'optimism',
    native: ETH,
    multicall3: { address: MULTICALL3, deployBlock: 4_286_263 },
    explorer: 'https://optimistic.etherscan.io',
    sourcify: true,
    etherscan: 'ok',
    discovery: 'ok',
    blockscoutPlans: [],
    publicRpcs: [
      { url: 'https://mainnet.optimism.io', archive: true, maxBatch: 10 },
      { url: 'https://optimism.drpc.org', archive: true, maxBatch: 3 },
      { url: 'https://optimism.gateway.tenderly.co', archive: true, historyFrom: 105_235_063, maxBatch: 5 },
      { url: 'https://optimism-rpc.publicnode.com', archive: false, maxBatch: 100 },
      { url: 'https://op-pokt.nodies.app', archive: false, maxBatch: 10, maxBody: 4_700 },
    ],
  },
  {
    id: 8453,
    key: 'base',
    name: 'Base',
    short: 'BASE',
    aliases: ['base-mainnet'],
    infura: 'base-mainnet',
    blockscout: 'https://base.blockscout.com',
    llama: 'base',
    native: ETH,
    multicall3: { address: MULTICALL3, deployBlock: 5_022 },
    explorer: 'https://basescan.org',
    sourcify: true,
    etherscan: 'ok',
    discovery: 'blocked',
    blockscoutPlans: PAID_PLANS,
    publicRpcs: [
      { url: 'https://base-mainnet.public.blastapi.io', archive: true, maxBatch: 100 },
      { url: 'https://mainnet.base.org', archive: true, maxBatch: 10 },
      { url: 'https://base-pokt.nodies.app', archive: true, maxBatch: 10, maxBody: 4_700 },
      { url: 'https://base.gateway.tenderly.co', archive: true, maxBatch: 5 },
      { url: 'https://base.drpc.org', archive: true, maxBatch: 3 },
      { url: 'https://base-rpc.publicnode.com', archive: false, maxBatch: 100 },
    ],
  },
  {
    id: 137,
    key: 'polygon',
    name: 'Polygon PoS',
    short: 'POL',
    aliases: ['matic', 'poly', 'polygon-pos', 'polygon-mainnet'],
    infura: 'polygon-mainnet',
    blockscout: 'https://polygon.blockscout.com',
    llama: 'polygon',
    native: { symbol: 'POL', decimals: 18, llamaId: 'coingecko:polygon-ecosystem-token', llamaFallbackIds: ['coingecko:matic-network'] },
    multicall3: { address: MULTICALL3, deployBlock: 25_770_160 },
    explorer: 'https://polygonscan.com',
    sourcify: true,
    etherscan: 'ok',
    discovery: 'blocked',
    blockscoutPlans: PAID_PLANS,
    publicRpcs: [
      { url: 'https://polygon.drpc.org', archive: true, maxBatch: 10 },
      { url: 'https://polygon.gateway.tenderly.co', archive: true, maxBatch: 5 },
      { url: 'https://polygon-bor-rpc.publicnode.com', archive: false, maxBatch: 100 },
    ],
  },
] satisfies Chain[]);

const BY_ID = new Map<number, Chain>(CHAINS.map((c) => [c.id, c]));
const BY_NAME = new Map<string, Chain>();
for (const c of CHAINS) for (const n of [String(c.id), c.key, c.short, c.name, ...c.aliases]) BY_NAME.set(n.toLowerCase(), c);

const known = () => CHAINS.map((c) => `${c.key} (${c.id})`).join(', ');
/** Errors carry status 400 so the HTTP server answers them as bad requests. */
const badChain = (msg: string) => Object.assign(new Error(msg), { status: 400 });

/** The registry entry for a chain id. Throws on chains the registry does not know. */
export function getChain(id: number): Chain {
  const c = BY_ID.get(id);
  if (!c) throw badChain(`Unknown chain id ${String(id).slice(0, 24)}. Known chains: ${known()}.`);
  return c;
}

export const chainIds = (): number[] => CHAINS.map((c) => c.id);
export const isChainId = (id: unknown): id is number => typeof id === 'number' && BY_ID.has(id);

/** A chain id from an id, key, short code, name or alias ("8453", "base", "BASE", "mainnet", "matic"; any case). */
export function parseChain(input: string | number): number {
  const c = typeof input === 'number' ? BY_ID.get(input) : BY_NAME.get(String(input).trim().toLowerCase());
  if (!c) throw badChain(`Unknown chain "${String(input).slice(0, 40)}". Known chains: ${known()}.`);
  return c.id;
}

/**
 * Chain ids from a list ("1,base", ["arb", 10]) or "all". Deduplicated, in the order given; empty input gives [].
 * "all" anywhere in the list means every chain in the registry.
 */
export function parseChains(input: string | number | readonly (string | number)[] | null | undefined): number[] {
  if (input === null || input === undefined) return [];
  const items: readonly (string | number)[] = Array.isArray(input) ? input : [input as string | number];
  const parts: (string | number)[] = [];
  for (const x of items) {
    if (typeof x !== 'string') parts.push(x);
    else for (const s of x.split(',')) if (s.trim()) parts.push(s.trim());
  }
  if (parts.some((x) => typeof x === 'string' && x.toLowerCase() === 'all')) return chainIds();
  return [...new Set(parts.map((x) => parseChain(x)))];
}

/** "Base (8453)", for messages. */
export const chainLabel = (id: number): string => {
  const c = BY_ID.get(id);
  return c ? `${c.name} (${c.id})` : `chain ${id}`;
};
