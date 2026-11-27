/**
 * Shared types of the valuation feature. Prices carry their provenance so a responder can see why an asset is worth
 * what the ranking says: a DefiLlama coin id, or the DEX pool, its quote-side liquidity and a confidence score.
 */

/** Confidence bands: high >= 0.8, medium >= 0.5, low below. */
export type Level = 'high' | 'medium' | 'low';

/**
 * Where a price came from:
 *  defillama  DefiLlama coins API (id = "<chain>:<token>")
 *  dex        the deepest qualifying Uniswap V2 / SushiSwap / Uniswap V3 pool (dex.ts)
 *  curve-lp   a Curve LP token: the pool's real coin balances x their prices / the LP token's supply
 *  vault      an ERC-4626 share: convertToAssets(one share) x the asset's price, at most what the vault really holds
 *             of the asset per share
 *  pool       implied by the pool being valued itself (a Uniswap V2 pair's priced side, or Curve get_dy)
 * Every price that is not DefiLlama's carries capUsd: the real money behind it (pool liquidity, pool balances, the
 * vault's own holdings). A contract's own reports (reserves, virtual price, totalAssets) never raise a value past it.
 */
export type PriceKind = 'defillama' | 'dex' | 'curve-lp' | 'vault' | 'pool';

export type PriceInfo = {
  /** USD per whole token. */
  usd: number;
  source: PriceKind;
  /** 0..1 */
  confidence: number;
  level: Level;
  /** DefiLlama coin id. */
  id?: string;
  /** dex / pool: the pool the price was read from. */
  pool?: string;
  /** dex: 'Uniswap V2', 'SushiSwap', 'Uniswap V3', ...; pool: 'Curve' or the pair's factory label. */
  dex?: string;
  /** dex / pool: the token the price is quoted against. */
  quote?: string;
  quoteSymbol?: string;
  /** Uniswap V3 fee tier (500, 3000, 10000). */
  fee?: number;
  /** dex / pool: quote-side liquidity of the chosen pool, in USD. */
  liquidityUsd?: number;
  /**
   * The most an amount priced this way can be worth, in USD (valueOf caps at it): dex the sum of qualifying pools'
   * quote-side liquidity; pool the priced side's real balance; curve-lp the pool's real balances (its TVL); vault
   * what the vault really holds of its asset.
   */
  capUsd?: number;
  /** dex: how many pools met the minimum liquidity. */
  pools?: number;
  /** curve-lp: the pool behind the LP token; vault: the underlying asset. */
  via?: string;
  /**
   * curve-lp / vault: the price the contract's own report implies (get_virtual_price() x the cheapest coin,
   * convertToAssets()), when it is higher than the price its real holdings back. Shown, never used.
   */
  claimedUsd?: number;
  /** One line about how the price was bounded (shown with the provenance). */
  note?: string;
};

/** One asset an adapter found, with its price provenance. `usd` is 0 when the token could not be priced. */
export type AssetDetail = {
  adapter: string;
  /** Lower-case token address (erc4626: the vault, see `position`). */
  token: string;
  symbol: string;
  decimals: number;
  amount: number;
  usd: number;
  price: PriceInfo | null;
  /** usd was capped at what the pool liquidity can absorb (DEX and pool-implied prices only). */
  capped?: boolean;
  note?: string;
  /** erc4626: part of `amount` sitting idle in the vault as `token` (the core counts it when it counts that token). */
  idle?: { token: string; amount: number };
  /** erc4626: the underlying asset. */
  underlying?: string;
  /**
   * erc4626: a position (the assets a vault manages), not a token balance. Never deduplicated by token (a vault such
   * as sDAI is itself on the core token list) and reported to the core without a token; `token` names the vault.
   */
  position?: boolean;
  /**
   * What the contract reports about itself when that is more than what is counted (erc4626: totalAssets(); univ2:
   * getReserves() above the pair's real balance). Shown in the breakdown, never counted: anyone can deploy a contract
   * that reports any number.
   */
  claimed?: { amount: number; usd: number };
};

/**
 * The block an adapter values at. Every cache is keyed by this exact block. `recent` (block time under an hour old)
 * only marks cache rows to prune after a day; `live` (block time within LIVE_SEC of now, the chain head) asks
 * DefiLlama for current prices, any other block for the prices at its timestamp.
 */
export type At = { chainId: number; block: number; timestamp: number; recent: boolean; live: boolean };

/** A block this close to now (seconds) is the chain head: priced with DefiLlama's current prices. */
export const LIVE_SEC = 120;

/** The timestamp to ask DefiLlama for at `at`: undefined (current prices) at the chain head, else the block's time. */
export const llamaTime = (at: At): number | undefined => (at.live ? undefined : at.timestamp);

/** A price that is not DefiLlama's and has low confidence: the ranked value may be overstated by it. */
export const isThin = (p: PriceInfo | null | undefined): boolean => !!p && p.source !== 'defillama' && p.level === 'low';

/**
 * How much of a row's value at risk (max(held, own supply)) rests on low-confidence prices: what it would drop by
 * without them. 0 when the own-supply value is larger anyway.
 */
export const thinDrop = (heldUsd: number, tokenUsd: number, thinUsd: number): number =>
  Math.max(0, Math.max(heldUsd || 0, tokenUsd || 0) - Math.max((heldUsd || 0) - (thinUsd || 0), tokenUsd || 0));

/** A drop worth a badge: at least $1k and 1% of the value at risk. */
export const thinMaterial = (drop: number, totalUsd: number): boolean => drop >= 1_000 && drop >= 0.01 * Math.max(totalUsd || 0, 1);

/** Budget for one adapter run: stop starting new work after `deadline` (ms epoch) or when `signal` aborts. */
export type Budget = { signal?: AbortSignal; deadline: number };

export const levelOf = (confidence: number): Level => (confidence >= 0.8 ? 'high' : confidence >= 0.5 ? 'medium' : 'low');

export const ADAPTER_IDS = ['curve', 'univ2', 'erc4626', 'holdings'] as const;
export type AdapterId = (typeof ADAPTER_IDS)[number];

/** This feature's price source, as registered with the core (registerPriceSource). */
export const SOURCE_ID = 'valuation-dex';
/** kv: unix time this database first ran with that price source (migration 153; see explain's tokenSelf). */
export const SOURCE_SINCE_KEY = 'valuation:price-source-since';

/**
 * An own-supply value counts as "not backed" when it is more than this many times what the pool's real balances are
 * worth (a Curve pool is its own LP token, so its coin balances are what that supply claims). The core takes the
 * LP price from DefiLlama, whose LP prices assume the coins are at par.
 */
export const UNBACKED_RATIO = 2;

/**
 * The part of a Curve pool's own-supply value (supply x DefiLlama's LP price, as the core counts it) that its real
 * coin balances do not back, or 0 when the supply is within UNBACKED_RATIO of them. `backedUsd` is the pool's held
 * value (core plus adapter assets: its coins).
 */
export const unbackedOwnSupply = (backedUsd: number, tokenUsd: number): number =>
  tokenUsd > 0 && tokenUsd > UNBACKED_RATIO * Math.max(0, backedUsd || 0) ? tokenUsd - Math.max(0, backedUsd || 0) : 0;

/** BLAST_VALUATION_DEBUG=1: phase timings on stderr (log.info), for cost reports. */
export const debugOn = () => process.env.BLAST_VALUATION_DEBUG === '1';
