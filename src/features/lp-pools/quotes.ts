import type { RpcReq, RpcRes } from '../../sources/rpc.ts';

/** Exact USD per whole canonical token: answer / 10**decimals. */
export type UsdQuote = { answer: bigint; decimals: number };
export type QuoteReader = { batch(requests: RpcReq[]): Promise<RpcRes[]> };
type Feed = { symbol: string; address: string; heartbeat: number };

// Standard AggregatorV3 proxies, checked against Chainlink's published directory.
// https://docs.chain.link/data-feeds/price-feeds/addresses
// https://docs.chain.link/data-feeds/api-reference
// https://reference-data-directory.vercel.app/feeds-mainnet.json
// https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-arbitrum-1.json
// https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-optimism-1.json
// https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json
// https://reference-data-directory.vercel.app/feeds-matic-mainnet.json
// These are canonical asset identities, not arbitrary ERC-20 symbol matches.
// In particular, Polygon's native POL is not ETH, and Base has no listed CRV/USD.
const FEEDS: Readonly<Record<number, readonly Feed[]>> = {
  1: [
    { symbol: 'ETH', address: '0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419', heartbeat: 3600 },
    { symbol: 'BTC', address: '0xf4030086522a5beea4988f8ca5b36dbc97bee88c', heartbeat: 3600 },
    { symbol: 'WBTC_BTC', address: '0xfdfd9c85ad200c506cf9e21f1fd8dd01932fbb23', heartbeat: 86400 },
    { symbol: 'USDC', address: '0x8fffffd4afb6115b954bd326cbe7b4ba576818f6', heartbeat: 82800 },
    { symbol: 'DAI', address: '0xaed0c38402a5d19df6e4c03f4e2dced6e29c1ee9', heartbeat: 3600 },
    { symbol: 'CRV', address: '0xcd627aa160a6fa45eb793d19ef54f5062f20f33f', heartbeat: 86400 },
    { symbol: 'USDT', address: '0x3e7d1eab13ad0104d2750b8863b489d65364e32d', heartbeat: 86400 },
  ],
  42161: [
    { symbol: 'ETH', address: '0x639fe6ab55c921f74e7fac1ee960c0b6293ba612', heartbeat: 1755 },
    { symbol: 'WBTC', address: '0xd0c7101eacbb49f3decccc166d238410d6d46d57', heartbeat: 86400 },
    { symbol: 'USDC', address: '0x50834f3163758fcc1df9973b6e91f0f0f0434ad3', heartbeat: 255 },
    { symbol: 'DAI', address: '0xc5c8e77b397e531b8ec06bfb0048328b30e9ecfb', heartbeat: 86400 },
    { symbol: 'CRV', address: '0xaebda2c976cfd1ee1977eac079b4382acb849325', heartbeat: 3600 },
  ],
  10: [
    { symbol: 'ETH', address: '0x13e3ee699d1909e989722e753853ae30b17e08c5', heartbeat: 1200 },
    { symbol: 'WBTC', address: '0x718a5788b89454aae3a028ae9c111a29be6c2a6f', heartbeat: 1200 },
    { symbol: 'USDC', address: '0x16a9fa2fda030272ce99b29cf780dfa30361e0f3', heartbeat: 86400 },
    { symbol: 'DAI', address: '0x8dba75e83da73cc766a7e5a0ee71f656bab470d6', heartbeat: 86400 },
    { symbol: 'CRV', address: '0xbd92c6c284271c227a1e0bf1786f468b539f51d9', heartbeat: 1200 },
  ],
  8453: [
    // The directory's eth-usd-shared-svr-2 row publishes this complementary
    // Standard proxy as secondaryProxyAddress, secondaryProxyEns = eth-usd.
    { symbol: 'ETH', address: '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70', heartbeat: 1200 },
    { symbol: 'WBTC', address: '0xccadc697c55bbb68dc5bcdf8d3cbe83cdd4e071e', heartbeat: 1200 },
    { symbol: 'USDC', address: '0x7e860098f58bbfc8648a4311b374b1d669a2bc6b', heartbeat: 86400 },
    { symbol: 'DAI', address: '0x591e79239a7d679378ec8c847e5038150364c78f', heartbeat: 86400 },
  ],
  137: [
    { symbol: 'ETH', address: '0xf9680d99d6c9589e2a93a78a04a279e509205945', heartbeat: 27 },
    { symbol: 'WBTC', address: '0xde31f8bfbd8c84b5360cfacca3539b938dd78ae6', heartbeat: 300 },
    { symbol: 'USDC', address: '0xfe4a8cc5b5b2366c1b58bea3858e81843581b2f7', heartbeat: 27 },
    { symbol: 'DAI', address: '0x4746dec9e833a82ec7c2c1356372ccf2cfcd2f3d', heartbeat: 27 },
    { symbol: 'CRV', address: '0x336584c8e6dc19637a5b36206b1c79923111b405', heartbeat: 300 },
  ],
};

const LATEST_ROUND = '0xfeaf968c'; // latestRoundData()
const DECIMALS = '0x313ce567'; // decimals()
const MAX_ROUND = (1n << 80n) - 1n;
const MAX_AGE_SECONDS = 48 * 60 * 60;

function words(response: RpcRes | undefined, count: number): bigint[] | null {
  if (response?.error || typeof response?.result !== 'string'
    || !new RegExp(`^0x[0-9a-f]{${count * 64}}$`, 'i').test(response.result)) return null;
  return Array.from({ length: count }, (_, i) => BigInt(`0x${response.result.slice(2 + i * 64, 2 + (i + 1) * 64)}`));
}

function quoteAt(round: RpcRes | undefined, decimals: RpcRes | undefined, timestamp: number, heartbeat: number): UsdQuote | null {
  const data = words(round, 5);
  const places = words(decimals, 1)?.[0];
  if (!data || places === undefined || places > 36n) return null;
  const [roundId, encodedAnswer, startedAt, updatedAt, answeredInRound] = data;
  const answer = BigInt.asIntN(256, encodedAnswer);
  const time = BigInt(timestamp);
  // Two published heartbeat intervals allow ordinary update/block skew. Never
  // allow more than 48 hours; fast feeds get a five-minute minimum tolerance.
  const maxAge = BigInt(Math.min(MAX_AGE_SECONDS, Math.max(300, heartbeat * 2)));
  if (roundId === 0n || roundId > MAX_ROUND || answeredInRound < roundId || answeredInRound > MAX_ROUND
    || answer <= 0n || startedAt === 0n || startedAt > updatedAt || updatedAt > time || time - updatedAt > maxAge) return null;
  return { answer, decimals: Number(places) };
}

/**
 * One bounded batch of pinned-block eth_call reads; no REST pricing or $1 pegs.
 * Missing, reverted, malformed or stale feeds are omitted, never priced at zero.
 * Only use these symbol keys after matching the chain's canonical token address.
 * WBTC on Ethereum is WBTC/BTC × BTC/USD, preserving its observed exchange rate.
 */
export async function readUsdQuotes(chainId: number, block: number, blockTimestamp: number, reader: QuoteReader): Promise<Map<string, UsdQuote>> {
  if (!Number.isSafeInteger(block) || block < 0 || !Number.isSafeInteger(blockTimestamp) || blockTimestamp <= 0)
    throw new RangeError('USD quote reads require an explicit safe block and timestamp');
  const feeds = FEEDS[chainId];
  if (!feeds) return new Map();
  const blockTag = `0x${block.toString(16)}`;
  const requests = feeds.flatMap((feed) => [LATEST_ROUND, DECIMALS].map((data): RpcReq => ({
    method: 'eth_call', params: [{ to: feed.address, data, gas: '0x186a0' }, blockTag],
  })));
  let responses: RpcRes[];
  try { responses = await reader.batch(requests); } catch { return new Map(); }
  const quotes = new Map<string, UsdQuote>();
  for (const [i, feed] of feeds.entries()) {
    const quote = quoteAt(responses[i * 2], responses[i * 2 + 1], blockTimestamp, feed.heartbeat);
    if (quote) quotes.set(feed.symbol, quote);
  }
  const btc = quotes.get('BTC');
  const wbtcBtc = quotes.get('WBTC_BTC');
  if (btc && wbtcBtc) quotes.set('WBTC', { answer: btc.answer * wbtcBtc.answer, decimals: btc.decimals + wbtcBtc.decimals });
  quotes.delete('BTC');
  quotes.delete('WBTC_BTC');
  const eth = quotes.get('ETH');
  if (eth) quotes.set('WETH', eth);
  return quotes;
}
