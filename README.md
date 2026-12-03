<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.png">
    <img alt="Blast Radius: who else runs this bug?" src=".github/assets/banner-light.png" width="100%">
  </picture>
</p>

<p align="center">
  <b>When a bug hits shared code, who else is exposed?</b><br>
  Every deployed contract that runs a vulnerable compiler, library or code pattern, ranked by value at risk.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-FF5B1F?labelColor=0B1118"></a>
  <img alt="Node 24 or later" src="https://img.shields.io/badge/node-%E2%89%A524-3E4F68?labelColor=0B1118">
  <img alt="Chains: Ethereum, Arbitrum One, OP Mainnet, Base, Polygon PoS" src="https://img.shields.io/badge/chains-Ethereum%20%C2%B7%20Arbitrum%20%C2%B7%20OP%20%C2%B7%20Base%20%C2%B7%20Polygon-3E4F68?labelColor=0B1118">
  <a href="https://x.com/blastradius_eth"><img alt="X: @blastradius_eth" src="https://img.shields.io/badge/%40blastradius__eth-0B1118?logo=x&logoColor=white"></a>
</p>

# Blast Radius

**Who else runs this vulnerable code?**

When a bug turns up in shared code (a compiler, a library, a contract everyone copied), the urgent question is who else runs it, and how much money sits behind each copy. Today nobody holds that list, so responders rebuild it by hand while attackers race them.

Blast Radius builds that map **before** any bug appears. You describe the bug, and it lists every deployment that runs the code on Ethereum, Arbitrum One, OP Mainnet, Base and Polygon PoS, ranked by value at risk at any block, within minutes. The list comes with a hash commitment, so responders can later prove exactly who was on it and when they were told. Then it helps work the list:
- who the team behind each contract is, and how to reach them;
- who can pause or upgrade it;
- a tamper-evident disclosure case per incident;
- alerts when new copies of the vulnerable code appear.

It was built for [TheDAO Security Fund's](https://thedao.fund) coordinated-disclosure RFP, ["What Replaces Patch Tuesday?"](https://initiatives.thedao.fund/initiative/rfp-stop-patches-from-becoming-exploits-coordinated-fixes-fo). That RFP's own example hypothesis is a dependency map built ahead of time, which lets one person list every affected team within 24 hours.

## What it does

1. **Collect.** It enumerates verified contracts, pulls each one's source and compiler settings, follows factories to every clone they deployed, and reads the runtime bytecode of everything, verified or not. It needs no protocol-specific knowledge.
2. **Fingerprint.** It records each contract's ingredients:
   - compiler version, from verified settings or from the metadata the compiler appended to the bytecode
   - inheritance tree and library files (OpenZeppelin, solmate, solady, thirdweb, and others), with OpenZeppelin versions read from its file headers
   - notable code features in the source, and opcode flags in the bytecode (DELEGATECALL, SELFDESTRUCT, CREATE2, TSTORE, ...)
   - function selectors read from the dispatcher, and a similarity signature of the code
   - declared security contact, bytecode hash, and which implementation each proxy or clone runs
3. **Ask.** Describe the bug as a signature, or point at one affected contract. You get every deployment running that code, including unverified copies and modified forks, valued at a chosen block, ranked, hash-committed and exportable.
4. **Act.** Turn the list into a disclosure:
   - **who to call**: the team behind each contract, with contact routes and their provenance, grouped into a notification plan;
   - **who can act**: the owner, admin, Safe signers or timelock behind each contract, and whether it can be paused;
   - **the record**: a case per incident, worked target by target, with a hash-chained log you can publish after the embargo;
   - **what changes**: watchlists that re-run the search, compare runs and alert on new matches, newly verified copies and moved funds.

## Quick start

You need Node.js 24 or later. It runs TypeScript directly and includes SQLite, so there's no build step.

```bash
npm install --ignore-scripts
cp .env.example .env          # add an Etherscan key and Infura project IDs; a free Blockscout API key adds Arbitrum
npm run cli -- ingest --language vyper
npm run serve                 # http://127.0.0.1:8787
```

Sourcify and public RPC nodes need no key: Blast Radius uses them as fallbacks when Etherscan has no verified source, a chain has no keyless Blockscout listing, or Infura is rate-limiting. See [Security and responsible use](#security-and-responsible-use) for what that means for privacy.

`.env` is in `.gitignore`. Keys are only ever sent to the service they belong to, and every log line and API error passes through a redactor.

Optionally, `npm run evm:build` builds the disassembler of [wjmelements/evm](https://github.com/wjmelements/evm) from a pinned commit into `vendor/evm/`. It fetches two pinned commits from github.com, needs git, make, a C compiler, ar, perl and bash, and takes about ten seconds. Without it, a byte-exact TypeScript port prints the same assembly. The Docker image builds it.

With Docker (the server then needs `BLAST_API_TOKEN` in `.env`, because it listens beyond loopback inside the container):

```bash
docker compose up -d --build  # http://127.0.0.1:8787, sign in with the token
```

## Features

The core indexes, matches and values. Everything else is a feature: a folder under `src/features/` plus a browser module under `web/features/`, loaded at start and removable (`BLAST_FEATURES=a,b` keeps only those).

| Feature | What it gives a responder | Doc |
|---|---|---|
| bytecode | Searches the code itself: function selectors, opcode flags, compiler metadata and MinHash similarity, so unverified copies and modified forks join the list. Reads it too: a Dedaub-style decompiler, and wjmelements/evm's disassembler, in the drawer's Code panel | [bytecode.md](docs/features/bytecode.md) |
| incident | A standalone Code workspace and private incident review. Preserve a selected function at the incident block, check approved deployments for exact code reuse on five chains, and inspect three kinds of LP exposure | [incident.md](docs/features/incident.md) |
| valuation | Better value at risk: Curve, Uniswap V2 and ERC-4626 adapters, token holdings via Blockscout, and an on-chain DEX price source for tokens DefiLlama does not price, with price provenance on every asset | [valuation.md](docs/features/valuation.md) |
| lp-pools | Public DEX pools ranked by on-chain USD liquidity estimates, with chain and pair filters | [lp-pools.md](docs/features/lp-pools.md) |
| contacts | The team behind each contract (manual registry, Blockscout tags, security contact, `security.txt`, deployer), contact routes with provenance, and a notification plan grouped by team | [contacts.md](docs/features/contacts.md) |
| controls | Who can pause or upgrade each contract (EOA, Safe m/n, timelock, renounced), read from the chain, as a column, a drawer section, a search condition and a triage summary | [controls.md](docs/features/controls.md) |
| cases | Coordinated disclosure as a case: targets with status and mitigation, metrics, revaluation, and an append-only hash-chained log with a public view that reveals nothing before disclosure | [cases.md](docs/features/cases.md) |
| watch | Watchlists that re-run a search on a schedule, alert on new matches, moved value and newly verified deployments on every chain (Blockscout where it reaches, Sourcify elsewhere), and deliver signed webhooks | [watch.md](docs/features/watch.md) |
| sourcify | [Sourcify](https://sourcify.dev), the open verification service, on all five chains without a key: its verification status in the drawer and as a badge, deployer and creation facts, the same address on other chains, a discovery page, and an opt-in, admin-only request to verify an unverified clone by similarity | [sourcify.md](docs/features/sourcify.md) |
| search-ux | Saved searches, recent runs, compare two runs (who is new, gone, drained), autocomplete from the index, query help and keyboard shortcuts | [search-ux.md](docs/features/search-ux.md) |
| ops | CC0 dataset exports with checksums, OpenAPI 3.1 for every route, a doctor, backups, Docker and CI | [ops.md](docs/features/ops.md) |
| public-check | A free public page that checks one contract address against the published bug signatures, served on Vercel from a daily precomputed index of the four main chains (no lists, values or contacts), and its deploy script | [public-check.md](docs/public-check.md) |

## The web app

- **Bug signature.** Combine any of the following:
  - compiler range, such as `0.2.15 || 0.2.16 || 0.3.0` or `>=0.8.0 <0.8.20`
  - code features, such as `vy:nonreentrant-shared-key`, `sol:delegatecall` or `code:selfdestruct` (bytecode)
  - inheritance, such as `ERC2771Context|ERC2771ContextUpgradeable`
  - library file and version, such as `utils/Multicall.sol` with `<4.9.4`
  - source or name regex, function selectors, bytecode similarity, bytecode compiler, control (owner kind, pausable, paused)
- **Same code as a contract.** Paste one affected address and get identical verified source, byte-identical bytecode, and every clone or proxy of its implementation. Addresses that aren't indexed yet are fetched on demand.
- **Function Search.** Enter a name such as `balanceOf`, pick a known signature, or paste a complete signature or four-byte selector. Browse deployments with that public interface in the analyzed local index across all five chains. The results describe selector presence. Review the code separately to understand its behavior.
- **Chains and value at.** Search one chain or all five, and price the list now or at any historical block, for example just before an exploit. A value the RPC could not read is marked incomplete, never counted as zero.
- **Incident Review.** Add and save your contract inventory in the UI, load an incident contract at a historical block, select its recovered function, and compare exact executable code across all five chains. Each match shows pool reserves, held LP positions, and associated market pools separately, with pinned snapshots and pricing evidence. See [the incident workflow](docs/features/incident.md).
- **Results.** A ranked table with the evidence for each match, the team and control columns, value concentration, list hash, and CSV or JSON export. Click a row for the contract's features, library versions, source with the matched pattern highlighted, bytecode (decompiled, disassembled or as a listing, even for unverified code), value breakdown, contacts, admin and pause, Sourcify's verification, and the cases it is in.
- **Work the list.** Create a case, open the notification plan, triage by control, save or watch the search, compare it with an earlier run.
- **Index, replays, API and data.** The Index page shows each chain's discovery route (Blockscout or Sourcify) and starts ingestion; replays check the tool against real incidents (see below); the API page documents every endpoint and offers the CC0 exports.

## CLI

```bash
# build or top up the index (resumable), on any of the five chains
npm run cli -- ingest --language vyper
npm run cli -- ingest --chain base --source sourcify --pages 5     # keyless, any chain
npm run cli -- discover addresses list.txt --chain base --tag my-protocols && npm run cli -- fetch
npm run cli -- bytecode backfill            # analyze the bytecode of everything indexed

# the 2023 Vyper lock bug, valued the morning of the exploit
npm run cli -- query --language vyper --compiler "0.2.15 || 0.2.16 || 0.3.0" \
  --feature vy:nonreentrant-shared-key --block 17802130

# ERC-2771 + Multicall spoofing, using an unfixed OpenZeppelin Multicall, on every chain
npm run cli -- query --chain all --inherits "ERC2771Context|ERC2771ContextUpgradeable" \
  --inherits "Multicall|MulticallUpgradeable" --lib "utils/Multicall.sol@<4.9.4" --csv

# everything running the same code as one contract, and its unverified look-alikes
npm run cli -- query --same-code-as 0x4b0e9a7da8bab813efae92a6651019b8bd6c0a29
npm run cli -- bytecode similar 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511 --min 0.8
npm run cli -- bytecode decompile 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511   # Dedaub-style pseudo-Solidity
npm run cli -- bytecode disasm 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511      # wjmelements/evm's evm -d
npm run cli -- sourcify lookup ethereum 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511

# from list to disclosure
npm run cli -- contacts plan <commitmentId>
npm run cli -- controls refresh --commitment <commitmentId>
npm run cli -- cases create --from <commitmentId> --title "Vyper lock bug" --severity critical
npm run cli -- watch add --name vyper-locks --preset vyper-2023 --every 6h

npm run cli -- replay vyper-2023
npm run cli -- ops export --format csv
npm run cli -- ops backup data/blast-backup.sqlite
npm run cli -- ops doctor
```

Run `npm run cli -- --help` for every command and option.

## Replays

A replay builds the index with **generic discovery only**, so the victims are never added by hand (the ERC-2771 replay starts from the exploited TIME token and the factory that deployed it, the way a disclosure starts from one affected contract). It then runs the incident's bug signature at a block before the first exploit and checks where the contracts that were really drained land.

Results on the current Ethereum index, 26 November 2026 (`replay <id> --skip-ingest`, which reuses the index instead of rebuilding it):

| Replay | Signature | Block | Matches | Value at risk | Drained contracts found |
|---|---|---|---|---|---|
| `vyper-2023`: the Vyper reentrancy lock bug, exploited 30 July 2023 | Vyper `0.2.15 \|\| 0.2.16 \|\| 0.3.0` with a shared `@nonreentrant` key (`vy:nonreentrant-shared-key`) | 17,802,130 | 607 deployments, 224 of them holding value | $947.5M | **4 of 4**, all in the top 45: CRV/ETH #7 ($46.5M), alETH/ETH #8 ($46.3M), pETH/ETH #14 ($21.4M), msETH/ETH #45 ($3.1M) |
| `erc2771-multicall-2023`: ERC-2771 + Multicall address spoofing, disclosed 8 December 2023 | Solidity, inheriting both `ERC2771Context` and `Multicall` (or their upgradeable versions) | 18,709,288 | 9,737 deployments, 102 of them holding or issuing value | $46.5M | **1 of 1**: the TIME token (a thirdweb TokenERC20 clone) #3 ($196.6k); 501 deployments run its exact code |

- **Speed:** each replay took 4 to 8 minutes, while Infura was rate-limiting.
- **No victim valued at $0:** values a run could not read were read again by the next run at the same block, until none was missing. That took 2 runs for the Vyper replay and 3 for ERC-2771.
- **Ranks can move by a few places between runs,** because the holdings lookup is bounded per run. Earlier runs on the same index put pETH/ETH at #15–16 and msETH/ETH at #46–49.
- **The broader Vyper signature** (any `@nonreentrant` in an affected compiler) matches 2,401 deployments.
- **The top ERC-2771 row** is a token contract valued by its own supply.

## How the index is built

| Step | Source | What it gives |
|---|---|---|
| Discover | Blockscout `/api/v2/smart-contracts?filter=<language>` (keyless on Ethereum and OP Mainnet, Arbitrum with a free API key), and Sourcify's listing on all five chains (keyless, newest first, within a daily budget), newest-first for watchers | every verified contract of a language (Etherscan's API cannot enumerate) |
| Source | Etherscan V2 `getsourcecode` (one key, every chain), with Sourcify v2 as the fallback when Etherscan has no verified source or cannot be reached | canonical source in all four formats, compiler settings, proxy hints, Sourcify's match level |
| Code | RPC per chain (`eth_getCode`, EIP-1967/beacon/ZOS slots): Infura first, and keyless public nodes only while Infura refuses work. The public nodes are Blast API, Tenderly, POKT (Nodies), dRPC, PublicNode and the chains' own endpoints, each checked for archive state and batch size | bytecode hash, EIP-1167 clone targets, proxy implementations, selectors, opcode flags, similarity signature |
| Factories | Etherscan `txlistinternal` | every contract a factory created, so clones get indexed with no protocol knowledge |
| Value | RPC at any block (Multicall3), DefiLlama prices, on-chain DEX pools | native coin plus about 40 major tokens held, protocol positions (Curve, Uniswap V2, ERC-4626, other holdings), and the token's own supply × price |

Everything lives in one SQLite file, `data/blast.sqlite`. Source files are stored once, deduplicated by sha256 and brotli-compressed. Factory children that are EIP-1167 clones are linked by their bytecode alone and never cost an Etherscan call: in the current Ethereum index that is 16,995 of 19,848 factory children (86%), and 97% of the 17,513 contracts found only through factories.

## Architecture

A small core (chains, index, query engine, valuation, jobs, HTTP API, web shell) with registries that features plug into:
- on the server: routes, CLI commands, query conditions, valuation adapters, price sources, result enrichers, code and source analyzers, migrations, jobs, services and schedules, and health checks for the ops doctor;
- in the browser: views, drawer sections, result actions and columns, row and nav badges, and search fields.

The core holds one shared client per outside service (Etherscan, the RPC pools, Blockscout, Sourcify, DefiLlama). Each paces every caller in the process and keeps that service's rules. A feature that fails to load is rolled back and the rest keeps working. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is the contract.

## Security and responsible use

- **The list is also a target list.** Run queries about unpublished bugs on a private instance, and share results only with verified contacts. The server binds to `127.0.0.1` by default and refuses a public bind without `BLAST_API_TOKEN`; `BLAST_ADMIN_TOKEN` additionally guards every write.
- **What outside services see.** Etherscan, Blockscout, Sourcify and your RPC providers see the addresses you look up. Keyless public RPC nodes are used only while Infura refuses work (`BLAST_PUBLIC_RPC=fallback`, the default). For a private investigation:
  - set `BLAST_PUBLIC_RPC=off`, and list no public node in `RPC_URLS`, because URLs you list there are always used;
  - set `BLAST_SOURCIFY=off` too, if Sourcify should not see your lookups either.
- **Keys stay with their service.** The Blockscout key goes only in an `Authorization` header to `api.blockscout.com`, never in a URL. Sourcify and the public RPC nodes get no key and no identifying header. Set `BLAST_SOURCIFY_CONTACT` if you want Sourcify to be able to reach you, as its fair-use rules ask.
- **Hash commitments.** Every query result is hashed (query, chains, blocks, time and ranked list). Publish the hash before you notify teams, and the list only once no deployment on it is left unpatched: until then it is a list of targets. A case's public log shows only hashes, counts and timestamps until disclosure, then the full log without private notes or contact details.
- **Untrusted content.** Contract names, sources, labels, contacts and `security.txt` files are attacker-controlled.
  - The web app escapes all of it and sends a strict CSP. Contacts are linked only as validated `mailto:` or `https:` URLs.
  - Outbound requests to URLs that come from data or users (`security.txt`, webhooks) go through a fetcher that refuses private and metadata addresses, pins the checked address and re-checks every redirect.
  - A contract's own claims never redirect a team's report.
- **Nothing is published on your behalf.** The one action that writes to a public database, asking Sourcify to verify an unverified clone by similarity, is off unless `BLAST_SOURCIFY_VERIFY=on`. It is admin-only and asks before it sends.
- **Minimal dependencies.** The runtime's only npm dependency is `viem`; everything else is Node built-ins, with installs pinned and run with `--ignore-scripts`. The one native program, the optional disassembler (below), is built only by `npm run evm:build`, never by an install.
- **Bytecode is attacker-controlled too.** The decompiler runs in a worker thread under time and memory limits. The optional native disassembler is built from a pinned commit and runs as a child process: no shell, a bare environment, a two-second time limit (a code that reaches it goes to the port for an hour), at most four runs at once, its output checked against the code, and never looked up on PATH. Anything unexpected falls back to the TypeScript port. It is not sandboxed: it runs as the server's user.

## Open data and API

- **Dataset.** `ops export` (or the Data page) writes the public part of the index as gzip-compressed JSONL or CSV with a manifest, sha256 checksums and the CC0 1.0 legal code. It never exports keys, jobs, stored query results or any feature's tables (cases are embargoed data).
- **API.** `GET /api/ops/openapi.json` describes every route the server has, core and features, generated from the live registry; the API page renders it with copyable examples.

## Limits and roadmap

- **Coverage.**
  - Vyper discovery is complete on Ethereum, Arbitrum One and OP Mainnet; Solidity discovery is paged and still running.
  - Blockscout lists verified contracts by language on Ethereum and OP Mainnet without a key, and on Arbitrum with a free key. Base and Polygon left Blockscout's free plan on 1 October 2026.
  - Sourcify lists verified contracts on all five chains without a key, but not by language, and only within a daily budget. Its rules forbid crawling the API. A complete backfill would take its bulk export (about 140 GB), which Blast Radius deliberately does not download.
- **Unverified contracts** are found through byte-identical code, proxy links, selectors and bytecode similarity. Similarity is sensitive to compiler codegen: the same source built by another compiler version can score low.
- **Value** is a best estimate at a block:
  - Positions the adapters do not know (Uniswap V3 LP NFTs, Balancer, lending markets) are missing.
  - DEX prices from thin pools are capped at what their liquidity can absorb, and marked low-confidence.
  - A read the RPC did not answer is marked incomplete, never zero; later runs fill it in.
- **Decompiled code** is a reading aid, not source. On a copy of the Ethereum index, 5,893 to 5,898 of 5,920 stored codes (99.5 to 99.6%) decompiled completely within the time limit, depending on the machine's load. Control flow it cannot structure is shown as labelled blocks with `goto`, with a comment and a warning that say so (about 2% of codes); what it could not finish (the time limit, a jump it could not resolve) is marked incomplete. The Listing is always exact.
- **Contacts** come from public sources and are only as current as those. Blockscout lookups on Ethereum and OP Mainnet use the keyless public explorers. On Arbitrum, the free key's 100,000 daily credits (about 5,000 calls, 5 a second) are spent with a reserve kept for interactive use, so long lists take longer.
- **Next:** EAS attestations for list commitments, SEAL directory contacts, a bulk Solidity index, more valuation adapters.

## Layout

```
src/
  cli.ts                 command line
  config.ts              env, secret redaction
  chains.ts              the chain registry (Ethereum, Arbitrum One, OP Mainnet, Base, Polygon PoS)
  core/                  plugin registries, feature loader, jobs
  sources/               Etherscan (key pool + pacing), RPC pools (Infura, public fallback), Blockscout, Sourcify, DefiLlama
  ingest/                discovery (Blockscout, Sourcify, factories), fetch + proxy resolution
  analyze/               source formats, features/inheritance/library versions, bytecode
  value/                 balances at a block, token lists
  query/                 query engine, presets
  replay/                historical replays
  server/                HTTP API + static app
  features/<name>/       bytecode, cases, contacts, controls, incident, ops, public-check, search-ux, sourcify, valuation, watch
web/                     the app shell (plain HTML/CSS/JS, no build); web/features/ holds the feature modules
docs/                    ARCHITECTURE.md and one doc per feature
test/                    node:test tests (npm test)
scripts/                 build-evm.sh (the pinned wjmelements/evm build) and its test-fixture generator
```

## License

MIT for the code. Dataset exports are released under CC0 1.0. The optional disassembler, [wjmelements/evm](https://github.com/wjmelements/evm) by William Morriss, is public domain under the Unlicense; it is built from source on your machine, not shipped in this repository. The decompiler's output follows the shape of [Dedaub's](https://app.dedaub.com), which security people already read; it is our own code, and Dedaub's service is never called.
