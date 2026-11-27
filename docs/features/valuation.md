# Valuation

Better value-at-risk numbers, so the ranking calls the right teams first.

The core values each deployment as its native coin, about 40 major tokens it holds, and (when DefiLlama prices
it) its own token supply. That misses most of what a pool, pair or vault is exposed to:

- **long-tail tokens held by pools**: alETH, pETH and msETH in the three Curve factory pools drained on
  2023-07-30 were invisible, so the alETH/ETH pool showed $15.8M when about $22.6M was taken from it;
- **vault and LP positions**: an ERC-4626 vault deploys its assets elsewhere, so balance reads see nothing;
- **tokens DefiLlama does not price**: the TIME token was worth $0 although its Uniswap pool, drained in
  December 2023, held about $197k.

This feature adds four valuation adapters, a price source for the core (DEX, LP and vault prices for tokens
DefiLlama does not price, and caps for Curve LP tokens DefiLlama prices above their backing), price provenance on
every asset, a value breakdown in the contract drawer, and a row badge for values that lean on low-confidence or
unbacked prices.

The ranking is hash-committed and decides who is called first, so the feature follows one rule throughout:
**a contract's report about itself never raises a value past what really backs it.** Anyone can deploy a contract
that matches a public bug signature and reports any reserve, virtual price or `totalAssets()`; real token balances
and DefiLlama's market prices cannot be conjured for free. What a contract reports beyond its backing is shown in
the breakdown as "reported, not counted".

## What a responder sees

- **Results table**: adapter assets join `topAssets` (source `curve`, `univ2`, `erc4626`, `holdings`) and the
  ranking. A **thin price** badge marks rows whose value at risk would drop by at least $1k and 1% without their
  low-confidence prices. Value at risk is `max(held, own supply)`, so a thin-priced held asset under a larger
  own-supply value does not move the ranking and gets no badge. The tooltip says how much of the value rests on them.
  An **unbacked** badge marks a Curve pool that ranks on an own-supply value more than twice what its real balances
  are worth (only on a core that does not take this feature's caps, see Prices).
- **Contract drawer, Value breakdown**: every asset with amount, USD, source, where its price came from
  (DefiLlama coin id; DEX pool, fee tier, quote token and liquidity; an LP pool's real holdings; a vault's own
  holdings) and a confidence badge. Amounts a contract reports beyond what is counted are shown under the counted
  ones ("reports …, not counted"). For the contract's own token: whether the ranking counts it and, when this feature
  prices it but the core's valuation at that block does not, why (the stored valuation predates the price source; or
  the source had no price in time; or the server has no price-source hook). A note names the adapters that did not
  look at the contract at that block yet. A block selector switches between the search's block and the latest block
  ('latest' answers are kept for a minute in the page, historical ones for the session); an error has a Retry button.
  **An unanswered read is no $0**: explain carries the core's gap for the address (`coreGap`: `read`, `price` or
  `cap`, from `valueChain`'s per-address gaps, else from its warnings), and when the RPC did not answer the reads and
  nothing else was found the drawer says "Value unknown at this block: the RPC did not answer the balance and supply
  reads … this is not $0. Try again" (with a Try again button) instead of $0 totals and "Nothing of value found"; any
  other gap shows the totals as a lower bound under "Value incomplete: …". The status line announces "unknown" or
  "incomplete, at least $X" instead of a plain figure, and `valuation explain` prints `VALUE INCOMPLETE: …`. Try again
  keeps keyboard focus in the section.
  The breakdown is not a live region: a refresh the user asks for (block change, Retry) is announced as one sentence
  through a status line, and the section is `aria-busy` while it loads.
- **CSV / JSON exports**: `extra_valuation_*` columns from `row.extras.valuation`: `adapterUsd`, `dexUsd`,
  `lowConfidenceUsd` (held value priced with low confidence), `thinUsd` (how much of the value at risk rests on it, or
  on unbacked own supply), `lowConfidence` (the badge), `unbackedUsd` (a Curve pool's own supply beyond its
  balances), `claimedUsd` (reported by the contracts, not counted), `incomplete` (adapters that did not look at the
  row this time), `unavailable` (adapters that cannot run on the row's chain at all, as configured: running again does
  not change it), `bySource`, `top`.

## Adapters

Registered in this order (each sees what the earlier ones reported for the same address, through `countedFor`):

| id | Finds | Counts | Price chain |
|---|---|---|---|
| `curve` | Curve pools: `coins(uint256)`, or `coins(int128)` on older pools; up to 8 coins | the pool's real holding of each coin, `balanceOf(pool)` (not the `balances()` it reports); ETH (`0xeeee…`) is the core's | DefiLlama, Curve LP derivation (metapool base-LP tokens), ERC-4626 share, DEX pools, then the pool itself: `get_dy(coin -> priced coin)`, capped at the priced coin's real balance |
| `univ2` | Uniswap-V2-style pairs (`token0`, `token1`, `getReserves`); `factory()` names the fork | each side at most what the pair really holds: `min(reserve, token.balanceOf(pair))` (the dedupe drops the side the core already counts) | DefiLlama, LP / vault derivation, DEX pools, then implied by the pair against its priced side, capped at that side's real value |
| `erc4626` | vaults (`asset()`, `totalAssets()`) | `totalAssets()` x asset price as a **position** of the vault, but only as far as it is backed: by the share's market value when DefiLlama prices the share, else by what the vault itself holds of its asset. The rest is "reported, not counted". The idle part is subtracted when the core already counts the asset | DefiLlama, LP / vault derivation, DEX pools |
| `holdings` | what else an address holds, from Blockscout | `balanceOf(address)` of each discovered token **at the query's block** | DefiLlama, LP / vault derivation, DEX pools |

Shared behaviour:

- **One probe per code group.** "Is this a Curve pool / pair / vault?" is asked once per code hash (per code hash
  and implementation for storage-based proxies), from up to three sample addresses (those the core found value at
  first), and cached forever in `valuation_probes`. 10,000 clones of one token cost one probe, not 10,000. A sample
  that cannot tell (no code at that block, a fallback that returns nothing) is followed by the next sample.
- **Multicall3 at the query's block**, 250 calls per chunk, 8 chunks per HTTP post, 4 posts at once; a chunk the
  node answered with a failure as a whole (out of gas, an answer that does not decode) is split in halves down to plain
  batches of 8. Before the chain's Multicall3 deploy block, plain `eth_call` batches (native balances always through
  `eth_getBalance`). A transport failure, and a chunk the provider dropped or rate-limited even after the RPC pool
  asked again, is "unknown" (retried next time, never split into more calls while the provider throttles), never "this
  contract has no such function".
- **Every cache is keyed by the exact block.** A block's state never changes, so an answer computed at one block is
  never served for another (a pair that traded since would otherwise be shown with another block's reserves).
  Prices are read at the block's time: DefiLlama's historical price at its timestamp, current prices only for the
  chain head (a block under 2 minutes old). Rows of blocks under an hour old when computed (usually 'latest' views)
  are pruned after a day; the core reuses a 'latest' block for at most 6 hours.
- **Never an unfinished answer as "holds nothing".** The core caches a complete answer for every address it asked
  (an absent address meaning "holds nothing"), forever for a historical block. An address an adapter did not get
  to (left for later, out of time, an RPC failure, a failed run, a `select()` that threw before choosing any) is never
  in a complete answer: it is handed to the
  core's `ctx.skip()` and the answer comes at once (an older core without `skip`: the answer is held until the core's
  adapter deadline, so the core keeps it as a partial answer and asks again next time). The same holds for prices:
  a token whose LP / vault derivation did not finish (an RPC failure, the budget, a coin it had no time to price) is
  "not looked at", never cached as "no price", so no adapter counts it at $0 as a complete answer.
- **Rows not looked at are marked.** The enricher sets `extras.valuation.incomplete` to the adapters that have no
  stored answer for the row at its block (skipped, timed out, failed this time), and one warning per adapter says how
  many rows that is ("Valuation: holdings did not look at 287 of 607 rows on Ethereum at block 17802130 this time …").
  The same query at the same block can therefore rank such rows higher next time; compare and cases can tell that
  apart from a change on chain. An adapter that cannot run on the row's chain at all, as configured (holdings with no
  Blockscout route there: see Holdings, step 5), is no such gap: it goes to `extras.valuation.unavailable` instead,
  with no "did not look" warning (the core's "cannot run on" warning says why), and explain leaves it out of its "not
  looked at this time" note the same way.
- **Values behind non-DefiLlama prices are capped** at the real money behind the price (`capUsd`): the liquidity a
  DEX price can be sold into, the priced side of a pool for a pool-implied price, an LP pool's real balances, a
  vault's own holdings. Capped assets are marked `capped`.
- **ERC-4626 positions carry no token.** A vault's deployed assets are not a token balance; reporting them without a
  `token` keeps the dedupe from dropping them when the vault is itself on the core token list (sDAI is).

### Holdings

1. At most **N lookups per query** (`BLAST_VALUATION_HOLDINGS_MAX`, default 200): Curve pools, pairs and vaults
   are left to their adapters; the rest are ranked by the value the core already found at this block, then
   verified non-clone contracts first. Addresses whose lookup is cached are answered on top of the N (up to 5 x N:
   they cost balance reads only). The ones past that are **left for later**, never answered.
2. Discovery: `GET /api/v2/addresses/<address>/token-balances` through the core's Blockscout client
   (`src/sources/blockscout.ts`): the keyless instance on Ethereum and OP Mainnet, the PRO API with
   `BLOCKSCOUT_API_KEY` on Arbitrum (and on Base and Polygon with a key on a paid plan), and the PRO API as the keyless
   instance's fallback. Saved as `blockscout` or `blockscout-pro` after the route that answered. A query someone waits
   for (HTTP, CLI, and the explanation behind the drawer and `valuation explain`) looks up as `interactive`; a query no one waits for (the core's `AdapterCtx.priority`:
   `background` for scheduled and discovery-triggered watch runs and their settle passes, case revaluations, replays
   and anything that does not say), the warm job and the background service look up as `background`, which stop using
   the PRO API
   below `BLAST_BLOCKSCOUT_CREDIT_RESERVE` or past `BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR`, and wait for a
   rate-limited keyless instance instead of moving to PRO. A token list larger than 4 MB (an address that collected
   thousands of tokens) is not asked for again for an hour, on any route: the address stays "not looked at", never
   "holds nothing". ERC-20 rows only; tokens Blockscout flags
   (`reputation` other than `ok`) and malformed rows are dropped; at most 50 tokens per address (ones Blockscout knows
   a market for first, then by holder count); symbols are cleaned of control and bidi characters. Cached per address
   for 6 hours.
3. **Clone families.** Once 5 members of one code group hold no ERC-20 at all, the rest of that group is left for
   later. Members looked up by earlier queries count (the cached lookups of the whole index, for 6 hours), so a
   family of 2,000 NFT drops is sampled once, not 200 addresses at a time by every query, and its members do not use
   up the N lookups. The warm job looks at every one.
4. The keyless instance's `/api/v2` lookups share **180 requests a minute per IP** (`x-ratelimit-limit`; other
   endpoints have their own windows), with everything else on the machine. The core client paces every Blockscout
   caller per host (a public instance at 3/s, `api.blockscout.com` at `BLAST_BLOCKSCOUT_PRO_RPS`) and holds an
   endpoint whose window is spent (for background lookups, nearly spent: the last 5% are kept for queries); holdings
   also keeps to its own share, 2.5/s (`BLAST_VALUATION_BLOCKSCOUT_RPS`), and caps the body at 4 MB. In the server a
   query looks up for **about 2 s** itself, ahead of the background service (which waits while a query looks up), and
   hands every address it wanted (those past the N included, up to 5,000 queued) to the
   **`valuation:holdings-discovery` service**, which looks them up at the same pace, so the next query answers from
   the cache. Nothing is queued for it on a chain background work cannot reach right now (no key, the key's plan, PRO
   credits under the reserve or the hourly budget), and when a rate limit turns its lookups away it keeps the queue
   and waits for the window. Without the service (CLI, tests) nothing else would look them up, so discovery gets about
   65% of the adapter's time instead. A lookup that finishes after the cutoff still lands in the cache.
5. **When it runs.** Being bounded, holdings leaves addresses for later on almost every query, so it needs the
   core's `ctx.skip()` to say "not looked at" without stalling. It is registered with the core by default when the
   core announces `skip` in `ADAPTER_CTX_FIELDS` (this core does). `BLAST_VALUATION_HOLDINGS_MAX=N` turns it on on a
   core without it (queries then wait for the adapter deadline while lookups are pending); `0` turns it off. On a
   chain Blockscout cannot reach it fails with the client's reason, so nothing is cached there, and it tells two cases
   apart by the client's `blockscoutRoute().lasting` (no request), which the explanation shows too:
   - **for good, as configured**: no route is configured at all (no key, and the chain's public instance challenges API
     clients) or the key's plan lacks the chain. Its error carries the core's `unavailable` marker, so the core words
     it "Valuation adapter holdings cannot run on Base: the other tokens held on Base cannot be found: Blockscout's free
     plan no longer includes Base (since 1 Oct 2026; it needs Builder, Business or Pro) ..." and lists it in
     `QueryResult.unavailable`: readers comparing values over time (cases, search-ux compare) leave holdings out on that
     chain, and the enricher marks its rows `unavailable`. It runs once a route exists;
   - **only for now**: a rate-limit park, a failing host, a challenge the public instance answered with, a refused
     key, used-up credits, or (for background work) the credit reserve and the hourly background budget. That is a
     failure of this call ("Valuation adapter holdings failed on Arbitrum One: the other tokens held on Arbitrum One
     cannot be looked up right now: Background work spent its hourly Blockscout API budget ...; its addresses are valued
     again next time."): its addresses are unanswered, so cases leaves those targets as they were (no funds-moved flag
     from a $0 that only means "not looked up"), and the next query or revalue asks again. With
     `BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR=0` that holds for every background valuation on a chain only PRO
     reaches (Arbitrum): still not "cannot run here", since a person's query does reach it, and a value at open taken
     from such a query has holdings' part.

   It registers as **bounded** (`ValuationAdapter.bounded`): a replay does not run its query again to wait for it (on a
   5,000-row list that took all 12 runs and still ended unsettled) and states its coverage apart ("holdings did not get
   to N of M deployments").
6. **Who pays for PRO lookups.** A lookup through the PRO API (`api.blockscout.com`, about 20 of the key's credits)
   made for a caller who is not exempt from the core's cost limits (an API-token reader's query, or its explain
   request; the core's `AdapterCtx.cost`) is taken from that caller's per-minute budget `valuation:holdings-pro`
   (`BLAST_VALUATION_HOLDINGS_PRO_PER_MINUTE`, default 30): before the lookup when the chain's route starts at PRO
   (Arbitrum always), after it when a keyless lookup fell back to PRO. Once the budget says no, that query looks
   nothing more up: the rest is left for later (`skip()`, never "holds nothing") and queued for the background
   service, whose PRO use the core bounds (the credit reserve, the hourly background budget). Exempt callers (the CLI,
   jobs, the admin token's holder, a plain local server) are not counted.

## Prices

`pricing.ts`, for each token at the block: this feature's cache (per exact block, misses included), DefiLlama,
derived prices, then the DEX source.

- **Curve LP token**: the pool's real balances of its coins (`balanceOf`, `eth_getBalance` for ETH) x their prices,
  divided by the LP token's `totalSupply()`. A new-style pool is its own LP token; an old-style LP token names its
  pool through `minter()` and the pool must name it back (`lp_token()` or `token()`), so a token cannot borrow a
  real pool's balances. Coins without a price are left out (the price is then lower, never higher, and its
  confidence drops). `get_virtual_price()` x the cheapest coin is shown as `claimedUsd` when it is above the backed
  price, never used. `capUsd` = the pool's real balances.
- **ERC-4626 share**: `convertToAssets(one share)` x the asset price, at most what the vault itself holds of its asset
  per share (assets reported as deployed elsewhere cannot be checked); the share's own report is shown as
  `claimedUsd` when higher. `capUsd` = the vault's holdings. (A share DefiLlama prices never gets here.)
- **DEX** (`dex.ts`), for tokens DefiLlama does not price:
  0. Only ERC-20s with a supply at the block go on: one `decimals()` / `totalSupply()` probe per group of identical
     code (cached forever, like the adapters' probes), then each token's `totalSupply()` at the block. NFT drops,
     splits and marketplaces (most of a large clone list: 1,973 DropERC721 of the top 5,000 ERC-2771 rows) have no
     `decimals()`, so they never cost the ~20 discovery calls a token does; a token with nothing issued at the block
     has nothing to price.
  1. Discovery at the chain head, cached in `valuation_pools`: `getPair(token, quote)` on every V2 factory of the
     chain and `getPool(token, quote, fee)` on Uniswap V3 for fees 500 / 3000 / 10000, against the chain's quote
     tokens (WETH, USDC, USDT, DAI and the bridged USDC.e / USDbC / USDT0, WPOL on Polygon, from the core token list).
     Pools are never removed, so a list found at the head serves every earlier block; for recent blocks it is
     refreshed after 6 hours.
  2. State at the query's block: V2 `getReserves()` (canonical factories only, so Uniswap's own code); V3 `slot0()`,
     `liquidity()` and the quote token's balance in the pool. A pool created after the block yields nothing.
  3. Price = pool price in the quote token x the quote's DefiLlama price at the block's time. Quote-side liquidity:
     V2 the quote reserve; V3 the smaller of the real quote balance and the in-range virtual reserve.
  4. Pools under **$25k** of quote-side liquidity are ignored (`BLAST_VALUATION_DEX_MIN_LIQUIDITY`); the deepest
     remaining pool sets the price; `capUsd` is the sum of qualifying pools' liquidity.

A token whose derivation could not finish is never cached as a miss (see "Never an unfinished answer" above).

### The core's price source (`valuation-dex`)

Registered through the core's `registerPriceSource`. The core asks it, once per valuation, for the contracts with a
supply that DefiLlama does not price (their own-supply value), and for caps on the ones it does.

- **prices()**: LP / vault derivation and DEX pools only: by the hook's contract every token is a DefiLlama miss, so
  DefiLlama is not asked again (its misses found by this path are not cached either). Decimals come with every answer
  (the core scales the supply with them). New work stops 4 s before the core's deadline, so the answer arrives in
  time; whatever it could not settle (the budget, an RPC failure) goes to the core's `skip()`, so the core does not
  cache that contract's value as $0 and values it again next time. A past timestamp without its block is not priced at
  all: the chain head's pools say nothing about an old block.
- **caps()** (`backing.ts`): DefiLlama prices Curve LP tokens assuming the coins are at par, so a pool whose coin
  depegged keeps an LP price its balances no longer back. For a Curve LP token (a new-style pool is its own; an
  old-style token must be named back by its pool) the cap is what the pool's coins are worth, read and priced at the
  block exactly as the `curve` adapter values the pool (pool-implied prices for coins nothing else prices, at most the
  other side's value). It is given only when the supply at DefiLlama's price is more than **2x** that backing (a
  margin for this feature's own pricing gaps), and never for a pool with a coin nothing prices (its backing is not
  known, not zero). The core then counts `min(supply x price, cap)`. The curve answers computed on the way are stored
  as the adapter's, so the adapter (which runs after the core's valuation) reads them instead of computing them again.
  On a core without the caps hook, the enricher marks such a pool **unbacked** instead (`unbackedUsd`, thin).

Factories, verified on-chain on 2026-11-25 (code present, `allPairsLength()`, a WETH/USDC pool from
`getPair`/`getPool`, `feeAmountTickSpacing(500) = 10`):

| Chain | Uniswap V2 | SushiSwap | Uniswap V3 | Other |
|---|---|---|---|---|
| Ethereum | `0x5c69bee7…aa6f` | `0xc0aee478…f2ac` | `0x1f98431c…f984` | |
| Arbitrum One | `0xf1d7cc64…bcf9` | `0xc35dadb6…74c4` | `0x1f98431c…f984` | |
| OP Mainnet | `0x0c3c1c53…74bf` | `0xfbc12984…303c` | `0x1f98431c…f984` | |
| Base | `0x8909dc15…8ec6` | `0x71524b4f…2859` | `0x33128a8f…fdfd` | |
| Polygon PoS | `0x9e5a52f5…799c` | `0xc35dadb6…74c4` | `0x1f98431c…f984` | QuickSwap `0x57573714…ab32` |

### Confidence

| Price | Confidence |
|---|---|
| DefiLlama | DefiLlama's own (0.99 when it gives none) |
| Curve LP | 0.75 x the weakest priced coin's confidence (x 0.7 when coins were left out unpriced): read from on-chain state, not a market, so at most medium |
| ERC-4626 share | 0.75 x the asset's confidence |
| DEX | by the chosen pool's depth: >= $1M 0.85, >= $250k 0.7, >= $100k 0.55, else 0.4; +0.05 when another qualifying pool agrees within 3%, -0.15 when one disagrees by more than 10% |
| Pool-implied | by the priced side's depth: >= $250k 0.6, >= $25k 0.4, else 0.2 |

Bands: high >= 0.8, medium >= 0.5, low below. "Thin" means a low-confidence price that is not DefiLlama's.

## Routes

| Method and path | What | Notes |
|---|---|---|
| `GET /api/valuation/<chain>/<address>?block=latest\|N` | the core valuation plus every adapter's assets, each with its price provenance (and `claimed` when a contract reports more than is counted); `tokenSelf` (own supply, and a DEX / LP / vault estimate when DefiLlama has no price); totals (`heldUsd`, `tokenUsd`, `totalUsd` = max of the two, `dexUsd`, `lowConfidenceUsd`, `thinUsd`, `claimedUsd`); notes (why holdings did not look); cost stats | 30/min per IP; at most 4 at once (429 with Retry-After) |
| `GET /api/valuation/price/<chain>/<token>?block=latest\|N` | the price used (DefiLlama, else LP / vault, else DEX), DefiLlama's answer, the DEX quote and every pool considered with its price and liquidity, the minimum liquidity | 30/min per IP |

`<chain>` is a chain id, `<address>` 40 hex digits; `block` is `latest` or up to 10 digits (`17,802,130` works).
A block past the chain head, an unknown chain or a malformed block is a 400; an upstream failure is a 502 with a
redacted message.

Both routes cost RPC calls and keep what they compute (forever, for a historical block), so:

- a **cross-site or same-site browser request** (`Sec-Fetch-Site`) is refused (403), with or without a token: a page
  elsewhere could otherwise make a local server without a token spend RPC calls and grow its database through GETs
  it cannot even read;
- a **reader** (not admin, on a server with `BLAST_ADMIN_TOKEN`) may explain an indexed contract only, price an
  indexed token or one this server already knows, and only at `latest` or at a block a stored valuation or search
  already used (403 otherwise, saying so). Its GETs then grow the caches only within what the index and the stored
  searches span. The admin, and everyone on a server without an admin token, is not limited beyond the rate limits. Both routes carry `describe`, `summary` and JSON Schema metadata (`params`, `query`, `response`).
With the core's adapter cache, the breakdown at a search's block is exactly what that search counted.

## CLI

```
valuation explain <address> [--chain C] [--block N|latest] [--json]
valuation price <token> [--chain C] [--block N|latest] [--json]
```

Text output strips control characters from chain data before printing; it prints the thin-price and
reported-not-counted totals when there are any. `--json` keeps the data as it is but escapes bidi, zero-width and
C1 characters (`\u202e`), so the output cannot drive the terminal either.

## Job, service, enricher

- **Job `valuation:warm`** `{chainId, block, commitment | addresses[], adapters?}`: runs the registered adapters over
  up to 10,000 addresses, or a stored result's addresses at its block (read through the core's `readCommitment`,
  so compressed results of every version work; an unknown or pruned id fails with "No stored result"), without the
  per-query time limit and **exhaustively** (holdings looks at every address: no top N, no clone-group sampling), in
  parts of 2,000 (500 for holdings) with progress and the signal checked between parts. Only complete answers are
  cached, so the next query is answered from cache.
- **Service `valuation:holdings-discovery`** (server only, registered with the holdings adapter): background
  Blockscout discovery for addresses a query had no time for; at most 5,000 queued; one abort listener for its
  whole life; an idle loop never keeps a process alive.
- **Enricher `valuation`**: `row.extras.valuation` (see the exports above), rebuilt from this feature's cache with the
  core's per-address dedupe (so it also works when the core answered from its own cache), using the row's own
  `heldUsd`, `tokenUsd` and `totalUsd` for the badge rule. An own-supply value the core priced through this feature's
  source with low confidence counts as thin too, and so does a Curve pool's own supply beyond twice its balances
  (`unbackedUsd`), except on a row whose core value is incomplete (`results[i].valueIncomplete`: a balance read the
  RPC did not answer leaves its held value short, which says nothing about its backing). `incomplete` lists the
  adapters with no stored answer for the row at its block, `unavailable` those of them that cannot run on its chain at
  all (holdings with no Blockscout route there); the enricher adds one warning per adapter of `incomplete` with the
  count, and one for unbacked pools. It yields to other work every 250 rows.

## Tables (migrations `150-valuation-tables`, `151-valuation-exact-blocks`, `152-valuation-retry-unfinished`, `153-valuation-price-source-since`)

| Table | Key | Holds | Kept |
|---|---|---|---|
| `valuation_assets` | chain, address, adapter, block | each adapter's answer with price provenance | read by exact block; rows of recent blocks pruned after a day, others kept |
| `valuation_probes` | chain, adapter, code group | does this code answer the adapter's interface | forever (negative answers for unknown-code addresses: 1 day) |
| `valuation_shapes` | chain, address, adapter | Curve coins, a pair's tokens and factory, a vault's asset | forever (only once complete) |
| `valuation_holdings` | chain, address | tokens Blockscout lists | 6 h |
| `valuation_tokens` | chain, token | symbol, decimals | forever |
| `valuation_pools` | chain, token | DEX pools found at the head | every earlier block; 6 h for recent blocks |
| `valuation_prices` | chain, token, bucket `b<block>` | final price with provenance, or a known miss; `recent` flag | read by exact block; recent rows pruned after a day |

Migration 151 empties the answer caches computed before every cache was keyed by exact block and self-reports were
bounded (`valuation_assets`, `valuation_prices`, and this feature's rows in the core's `valuation_extras`, which the
core then asks for again), adds `valuation_prices.recent`, and replaces the old `recent` lookup indexes with
`valuation_prices(recent, computed_at)` for pruning (`valuation_assets(recent, computed_at)` already exists).
Migration 152 drops every cached price miss and every adapter answer holding an unpriced asset (here and in the
core's `valuation_extras`): before it, a derivation that hit an RPC failure or ran out of time was cached as "no
price" and the answers holding that token at $0 as complete; each is looked up again once. Migration 153 (only on a
core with `registerPriceSource`) records in kv `valuation:price-source-since` when this database first ran with this
feature as the core's price source, which explain uses to say that a stored valuation predates it.
Every lookup is a primary-key or index lookup.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `BLAST_VALUATION_HOLDINGS_MAX` | unset: 200 when the core has `skip()`, else off | addresses per query the holdings adapter looks at; set it to turn holdings on without the core hook, `0` = off, max 5,000 |
| `BLAST_VALUATION_BLOCKSCOUT_RPS` | 2.5 | holdings' own share of the Blockscout rate, lookups per second (max 20); the core client's per-host pacing (`BLAST_BLOCKSCOUT_PRO_RPS` for the PRO API) still applies |
| `BLAST_VALUATION_HOLDINGS_PRO_PER_MINUTE` | 30 | Blockscout PRO lookups the holdings adapter may make per minute for one cost-limited caller (an API-token reader; per-client budget `valuation:holdings-pro`); `0`: none, such callers get cached and keyless answers only; max 10,000 |
| `BLAST_VALUATION_DEX_MIN_LIQUIDITY` | 25000 | minimum quote-side liquidity (USD) for a DEX price |
| `BLAST_VALUATION_DEBUG` | unset | `1` logs phase timings and cache hits (stderr) |
| `BLOCKSCOUT_API_KEY` | unset | (core) the Blockscout PRO API: Arbitrum on the free plan, Base and Polygon on a paid one; the fallback elsewhere |
| `BLAST_BLOCKSCOUT_ROUTE`, `BLAST_BLOCKSCOUT_PRO_RPS`, `BLAST_BLOCKSCOUT_CREDIT_RESERVE`, `BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR` | `auto`, 4, 20000, 10000 | (core) see docs/ARCHITECTURE.md |

## Live results

Measured on a copy of the live index (24.5k Ethereum contracts), Infura archive RPC, DefiLlama and keyless Blockscout,
on 2026-11-26, after the fixes below. Drained amounts are approximate public post-mortem figures.

**The July 2023 Curve pools at block 17,802,130** (13 hours before the first exploit), Vyper preset (607
deployments), core value rule `max(held, own supply)`:

| Pool | Core only | With adapters | What the adapters add | Rank, core only -> with adapters | Drained |
|---|---|---|---|---|---|
| CRV/ETH `0x8301…c511` | $46.54M | $46.54M | nothing: ETH and CRV are on the core list | 7 -> 7 | about $24M of ETH and CRV |
| alETH/ETH `0xc4c3…784e` | $15.85M | $46.29M | 16,396.9 alETH, $30.44M (DefiLlama, high) | 16 -> 8 | about $22.6M (7,258 ETH + 4,821 alETH) |
| pETH/ETH `0x9848…85c5` | $11.50M | $21.43M | 5,028.3 pETH, $9.93M (pool-implied `get_dy` vs ETH, medium) | 20 -> 15 | about $11.4M (6,106 ETH) |
| msETH/ETH `0xc897…0025` | $1.56M | $3.12M | 1,250 msETH, $1.56M (pool-implied, medium, capped at the ETH side) | 63 -> 46 | about $3.4M (866.55 WETH, ~$1.6M, and 959.71 msETH, ~$1.8M, per LlamaRisk) |

With the adapters, alETH/ETH and pETH/ETH show at least what was taken from them (alETH/ETH did not before). msETH/ETH
does not: the adapters count 1,250 msETH at most at the pool's ETH side ($1.56M), the cap that keeps a pool-implied
price from inflating a value, so $3.12M is counted against about $3.4M taken. The preset's
total went from $912.6M (184 contracts with value) to $969.9M (224) with `curve`, `univ2` and `erc4626`; 7 rows carry
the thin-price badge (for example the ibGBP/sGBP pool: $83.4k of its $166.8k rests on ibGBP priced by the pool itself
and capped at the sGBP side). With the core's `skip()`, `holdings` on and Blockscout keyless, three successive queries
answered in 52 s (cold), 19 s and 22 s without waiting for the deadline, leaving 287, 244 and 198 addresses for later
(warning "holdings did not get to … this time"), and the total grew to $999.0M as coverage grew (mostly gauges and
wrappers holding Curve LP tokens that DefiLlama prices; one, crvCRVETH, priced from the pool's real balances). Those
runs looked up holdings for about 17 s each (65% of the adapter's budget, behind the background service's lookups);
a server query now looks up for about 2 s and leaves the rest to the background service, which the next query
answers from. Rows a run did not get to are marked `incomplete` (see above), so two runs at the same block that
differ only by that are told apart from a change on chain.

**Cache per exact block** (the reviewer's case): the MOG/WETH pair `0xc2ea…539d` explained at the head
(26,495,730) and 200 blocks earlier gives 24,119,216,551,961 and 24,042,792,235,919 MOG, each equal to
`getReserves()` and `balanceOf` at that block (before the fix the earlier block showed the head's amount).

**TIME (`0x4b0e…0a29`) at block 18,709,288**: DefiLlama has no price; the DEX source finds the Uniswap V2 TIME/WETH
pair `0x760dc1e043d99394a10605b2fa08f123d60faf84`: $0.000002993 per TIME, 89.79 WETH ($196.6k) of quote-side
liquidity, confidence 0.55 (medium), one qualifying pool. Through the price-source hook the core counts it: on a copy
of the live index whose stored valuation at that block predated the source (token value $0), `valuation explain`
now shows "own token: $196.6k — totalSupply x dex price (core, through this feature's price source)", because the
core values rows computed before a price source existed again (its versioned valuation cache). On a core that
reused such a row, the drawer and explain say so ("the core's stored valuation at this block … predates this DEX /
LP / vault price source") instead of blaming a missing hook.

**USDM3CRV-f (`0x5b3b…29f1`) at block 17,802,130**: DefiLlama prices the LP token at $1.12 (as if USDM were at par),
so the core used to count its supply at $21.90M and rank it above the drained pETH/ETH pool ($21.43M). The pool really
held 21.74M USDM (`get_dy` USDM->3Crv: 0.077) and 178,347 3Crv: $366.0k as the `curve` adapter values it. With the
caps hook the core now counts $366.0k ("totalSupply x DefiLlama's price would be $21.90M; the core counts $366.0k,
capped at what really backs the supply").

**That TIME/WETH pair** at the same block: core $196.6k (WETH) -> $393.3k with `univ2` (the TIME side, $196.6k,
DEX-priced, medium).

**ERC-4626 vaults**: sDAI (`0x83f2…beea`) at 18,709,288 counts 1.176B DAI ($1.18B), backed by DefiLlama's price of
sDAI, matching its own-supply value. At the head, Steakhouse USDC (`0xbeef…64cb`, MetaMorpho) counts $64.67M the same
way, and sUSDe (`0x9d39…3497`) adds nothing: its USDe sits in the vault and the core already counts it.

**Values cached from dropped reads, valued again** (2026-11-26, on a copy of a database the integration check valued
while Infura throttled): it held reads the RPC had dropped as zeros, cached under value rules 2 (TIME at 18,709,288 at
$0; at 17,802,130 pETH/ETH, msETH/ETH, alETH/ETH and the MIM-3LP3CRV-f gauge at $0, CRV/ETH at $23.09M without its
ETH). The core now values such rows again (value rules 3, docs/ARCHITECTURE.md "Unknown is never zero"): pETH/ETH
$11,500,436, msETH/ETH $1,557,631, alETH/ETH $15,847,554, CRV/ETH $46,541,662 (ETH $23.45M and CRV $23.09M) and the
gauge $51,753,985 in 2 RPC posts, and TIME $196,644 through this feature's DEX price source in 11 RPC items, all
stored under rules 3. While the provider was still refusing most items, a search of 54 deployments at that block came
back unsettled, with 49 of them left uncached and a warning ("Balance or supply reads got no answer for 49 of 54
contract(s) …"), not as zeros.

## Cost

Cold means empty caches; warm answers come from the core's adapter cache and this feature's tables.

| Set | curve | univ2 | erc4626 | holdings |
|---|---|---|---|---|
| Vyper preset, 607 addresses, 93 code groups (80 probed), 278 pools | 24.8-29.5 s (139 pools with value) | 0.9-1.1 s | 0.9-6.0 s (RPC latency) | Blockscout-bound: about 40-45 of the top 200 per query; the rest left for later |
| 2,000 ERC-2771 thirdweb clones (block 18,709,288) | 0.94 s | 0.37 s | 0.25 s | clone families sampled once (5 lookups), then skipped by every query |

Per 1,000 addresses, cold: curve about 41-49 s on a pool-heavy set (probes, coin balances, pricing 168 coins
including LP derivation from real pool balances) and 0.5 s on a clone set; univ2 0.2-1.8 s; erc4626 0.1-1.5 s;
holdings about 6.7 minutes of Blockscout time at the keyless rate (bounded by N per query). Whole Vyper preset query:
0.7 s core only, 32 s cold with the three structural adapters, 0.18 s warm. RPC latency at old blocks dominates and
varies by a factor of two between runs.

## Limits

- **Deployed vault assets are counted only when the market backs them.** For a vault whose share DefiLlama does not
  price, the ranking counts what the vault itself holds of its asset; the rest of `totalAssets()` is shown as
  reported, not counted. Likewise an LP token's price leaves out coins nobody prices, and a pair's side counts at most
  its real balance. The ranking can undercount such contracts; it cannot be inflated by them.
- **Tokens held at the block but sold since** are a known miss of `holdings`: Blockscout lists current balances (the
  alETH/ETH pool no longer holds alETH, so holdings would not find it; the `curve` adapter does). Full-history
  discovery from Transfer logs is not possible on Infura (`eth_getLogs` is limited to 10,000 blocks per call).
- **Blockscout coverage**: keyless only on Ethereum and OP Mainnet; Arbitrum needs `BLOCKSCOUT_API_KEY` (the free plan
  includes it), Base and Polygon a key on a paid plan (Builder or above since 1 Oct 2026). Without a route, holdings
  fails there with that reason (the other adapters run).
- **Holdings needs the core's `skip()`** to be fast and correct at once; on an older core without it, holdings is off
  by default, and turning it on costs a wait for the adapter deadline on queries with addresses left for later.
- **Caps cover Curve LP tokens only**, and only beyond twice their backing: a token whose backing this feature cannot
  price completely (a coin nothing prices) is not capped, and an ERC-4626 share is never capped at what the vault holds
  itself (its deployed assets cannot be checked, and sDAI would drop to almost nothing).
- **Not covered**: Uniswap V3 LP positions (NFTs), Balancer, Aerodrome / Velodrome and other DEXes; Curve lending
  pools' wrapped coins are priced only when DefiLlama or the LP / vault derivation knows them.
- **DEX prices can be manipulated** by a well-funded fake pool: the $25k minimum, confidence, the agreement check,
  the caps at real liquidity and the thin-price badge limit the damage, and the cap is per contract (an attacker's
  real $25k can back a token airdropped to many listed contracts, up to $25k each).
- **ERC-4626 detection** is `asset()` plus `totalAssets()`: a contract with both is treated as a vault (and counted
  only as far as it is backed).
- **A cold query values in rounds**: a price source or adapter that runs out of time answers what it has and says
  what it did not reach (`skip()`), and the core neither caches those values nor counts them as $0 for good; the rows
  are marked `incomplete`, and the same query at the same block fills them in. On a fresh copy, a 120-pool "same code
  as" search at 17,802,130 took 183 s the first time with 20 own-supply values and the curve answers left for the
  next run (Infura archive latency dominates).
- **Held and issued value overlap**: for a vault or wrapper whose own token DefiLlama prices, the adapters' held
  value and the core's own-supply value are the same money; the core's `max(heldUsd, tokenUsd)` counts it once.

## Core hooks this feature uses

All in the core now; the feature detects each at load time and keeps working without it:

1. **Price sources** (`registerPriceSource`): `prices()` for the tokens DefiLlama does not price, once per valuation,
   with a deadline and `skip()` (announced in `PRICE_SOURCE_CTX_FIELDS`), own supply capped at the quote's `capUsd`;
   and `caps()` for the tokens DefiLlama prices. This feature registers `valuation-dex` with both. Its own DefiLlama
   calls ask DefiLlama only (`sources: false`), so pricing never recurses.
2. **`ctx.skip(addresses)` for adapters**, announced in `ADAPTER_CTX_FIELDS`: addresses not looked at this time are left
   out of the stored answer, so a budget-bound adapter answers at once.
3. **Most valuable first**: `valueChain` hands adapters their addresses sorted by core value at risk, so a bounded
   adapter (with `skip()`) leaves the tail, not the head, for the next query or the `valuation:warm` job.
4. **A versioned valuation cache**: rows computed under older value rules, or before a price source was registered,
   are valued again (so TIME is counted at 18,709,288 on an upgraded index), and `storedValuation(…, {stale: true})`
   says which rows are not current (explain's "predates the price source").

## How to test

```
npx tsc --noEmit -p .
node --disable-warning=ExperimentalWarning --test test/valuation-feature.test.ts
```

The tests live in `test/valuation-feature.test.ts` (the core has its own `test/valuation.test.ts`).

The tests are offline: a fake chain answers JSON-RPC (Multicall3 `aggregate3` decoded and executed call by call) with
Curve pools (both `coins()` flavours, `get_dy(int128)`, a base-LP pool with real balances), V2 pairs and factories,
a V3 pool, ERC-4626 vaults (one priced by DefiLlama) and ERC-20s; DefiLlama and Blockscout are answered by a `fetch`
mock. They cover the EVM helpers (hostile symbols), Multicall3 splitting and failure handling, the DEX source, pricing
(DefiLlama, LP from real balances, backed vault shares, DEX, cached misses, outages), each adapter, caching by exact
block (state changed between blocks; historical vs current DefiLlama prices; pruning), hostile contracts (forged
reserves, `totalAssets()`, virtual prices, a forged `minter()` link, a self-reported share price), the
never-unfinished protocol (top N, clone-group sampling, failed runs; held without `skip()`, at once with it),
per-address dedupe, the query engine and enricher, the badge rule under `max(held, own supply)`, explain, both
routes, both CLI commands, the warm job (addresses, and a stored compressed result), the discovery service's abort
listener, the drawer's response cache and the web module's static rules (no live region), the price-source hook
(no DefiLlama re-ask, decimals, `skip()`, no head prices for a past time), the ERC-20 supply prefilter (30 NFT drops
probed as one group, no pool discovery for them), caps for a depegged pool (and none for a healthy one), derivations
that could not finish (never cached as a miss; a pool whose `get_dy` was not read is not cached at $0), the
enricher's `incomplete`, `unavailable` and `unbacked` marks, holdings telling "cannot run on this chain at all" (no
route configured) from "not right now" (a challenge the keyless instance answered with), a `select()` that throws
(every address left for later, never "holds nothing"), explain's reasons, the reader guard (and cross-site refusal over
HTTP), holdings' memory of barren clone families and its 2 s inline lookup, migration 152 and terminal-safe JSON. Live:
`BLAST_FEATURES=valuation BLAST_DB=<copy> node --disable-warning=ExperimentalWarning src/cli.ts valuation explain
0xc4c319e2d4d66cca4464c0c2b32c9bd23ebe784e --block 17802130`.
