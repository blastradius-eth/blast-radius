# Code and Incident Review

Open **Code** to inspect a deployed address on Ethereum, Arbitrum One, OP Mainnet, Base, or Polygon PoS. The view accepts unindexed addresses. It reads runtime code without changing the address index.

Enter a block for historical code, or leave it blank to pin a recent block. For a supported proxy, switch between the deployment and its resolved code. The function list links to local Dedaub-style pseudo-Solidity. The **Disassembly** tab uses wjmelements/evm when installed and its TypeScript port otherwise. The **Instruction listing** and **Raw bytecode** tabs show the original runtime in other formats. Code can remain available when function recovery is partial.

## Set up your inventory in the UI

Enable the `incident`, `bytecode`, and `valuation` features if using an explicit `BLAST_FEATURES` list. Open **Incident Review** and use the inventory editor to add deployments you manage. Choose a chain and enter each contract address. Optional held-token candidates help the reader check known LP positions. Add pairing-token addresses, such as CRV, if you want to check markets against those assets in addition to the chain's default pairings. You can edit existing deployments and import the same entries as a JSON array.

Save the inventory before starting a review. The server stores it in the private SQLite database; no environment edit or restart is required. The editor shows counts for Ethereum, Arbitrum One, OP Mainnet, Base, and Polygon PoS. The inventory supports up to 100 deployments, with up to 24 optional held-token candidates per deployment. The same address on different chains is a separate deployment.

For deployment setup, `BLAST_INCIDENT_INVENTORY` can supply the initial list until an inventory has been saved in the UI. Each JSON entry has a numeric `chainId`, an EVM `address`, and an optional `heldTokens` array. The supported chain IDs are 1, 42161, 10, 8453, and 137. Replace the illustrative address before using this example.

```dotenv
BLAST_INCIDENT_INVENTORY='[{"chainId":1,"address":"0x0000000000000000000000000000000000001001"}]'
```

The saved list takes precedence over that environment variable, including an explicitly saved empty list. Each entry can also contain `marketQuoteTokens`, with up to eight additional pairing-token addresses. Editing the inventory affects new reviews. A review already started keeps its original deployment list and pairing configuration.

Code inspection works with an empty inventory. Saving inventory and starting Incident Review require either a direct, token-free loopback server or an admin sign-in using `BLAST_ADMIN_TOKEN`. Read-only sign-ins cannot inspect or edit the private inventory. Use a private database and trusted RPC providers for sensitive reviews. The decompiler runs locally. RPC providers see state queries and the price provider sees asset price requests.

## Review an incident

1. In **Incident Review**, load the affected deployment and block, then select the affected function. Record the evidence that the displayed code was active during the incident. The default RPC snapshot represents the end of the block. When an upgrade happened in the same block, verify the implementation against a reliable incident record before proceeding. If the code active during the incident cannot be established, leave the seed unresolved.
2. Save your inventory and select the networks to check. All five are selected initially. The server compares only saved deployments on those networks, excluding the incident seed itself on its original chain. Networks with no other saved deployments are reported explicitly. Exact reuse means equal runtime bytes, including compiler metadata. For a supported proxy or clone the comparison uses the resolved runtime bytes, while exposure belongs to the deployment address. An unsupported or unresolved proxy appears in the coverage counts.
3. Review results as chains finish. Each checked chain has its own recorded assessment block and hash. A match can appear before valuation finishes. Record applicability and a note on each deployment after reviewing its configuration.
4. Reopen a saved review to inspect the preserved seed code or recorded results. The seed includes the selected function, code bytes, resolved implementation, block hash, and the analyst's evidence note.

## Read LP exposure

- **Matched pool reserves** are assets held by a matched deployment recognized as a supported pool.
- **Held LP positions** are shares of underlying assets for validated V2 or Curve LP tokens held by a match.
- **Associated trading liquidity** is the measured token balance in covered pools that trade a matched token. It describes a market relationship.

Read each category separately. Pool reserves can overlap with claims on those reserves. The review identifies known overlap and shows price sources, unknowns, and defined coverage. Market discovery checks configured factories, quote tokens, and V3 fee tiers. It can miss venues, pools, and holdings outside those bounds. V3 pool balances are supported where the pool can be read. V3 position NFTs and unrecognized pool interfaces require further coverage. Unpriced amounts stay visible with unknown USD value.

Each category reports its observed finding and coverage. A completed balance check can establish that no supported LP position was found among the checked tokens while broader holdings discovery remains incomplete. The view shows failed checks and excludes candidate tokens whose code did not exist at the historical block. A market lookup that returns no pools states which venues were checked.

### Managed TVL and LP holdings in Functions

Run a selector search and open **Managed TVL and LP holdings**. After sign-in, the panel reads the latest
cached Infura snapshot for deployments in both the current inventory and the server operator's verified list.
It filters that scope using the recorded local selector index. A completed incident review is optional for this view.

Rank by **Held LP value** or **Pool TVL** separately. Pool TVL uses the matched pool's on-chain USD estimate in the
configured public pool sample. For holdings, the service measures supported fungible LP tokens held by a scoped
deployment and values its share of pool backing at the same block. V3 and V4 position NFTs are outside the fungible
LP sample. Missing readings stay unavailable and stale snapshots are marked. [Pool and price coverage](lp-pools.md)

For a self-hosted instance, generate a read-only viewer credential with `openssl rand -hex 32`. Put it in
`BLAST_LP_VIEWER_TOKEN` in the protected service environment and restart the service. Keep it distinct from the
admin and API tokens, and keep `BLAST_ADMIN_TOKEN` configured. Give the viewer credential to the intended reader
through a private channel. They can sign in directly in the managed panel or at `/login`. Viewer access opens the managed
rankings. Opening full reviews and editing the inventory use administrator access.

After independently verifying control for each deployment, set `BLAST_MANAGED_LP_SCOPE` in the protected service
environment to a JSON array with its `chainId` and `address` and restart. Missing and empty lists return no rankings.
The UI exposes how to request a viewer credential. Server-side configuration controls issuance and scope.

Start a new review after changing pairing tokens to record observations for those pairs at its assessment blocks. Matched pool reserves and associated markets remain separate categories in Incident Review.

Historical DefiLlama quotes are the first USD source. If a Curve asset has no quote, the reader can derive a pool-specific estimate from a small exchange quote against a priced coin at the same block. It records the source pool, quote asset, confidence score, and backing cap. The screen labels derived estimates and keeps positive token amounts visible whenever a USD estimate is unavailable.

Incident Review preserves the recorded snapshots in the private SQLite database. It does not publish reviews through the public checker. A historical read requires an RPC provider with the relevant archive state.
