# sourcify: what Sourcify knows about a contract

[Sourcify](https://sourcify.dev) is an open, keyless source-verification service. It covers all five chains Blast
Radius indexes. For "who else runs this vulnerable code?" it adds what Etherscan alone cannot give:

- **An independent verification signal.** `exact_match` means the same sources and metadata as deployed: recompiling
  them gives the deployed bytecode, metadata hash included. `match` means the deployed bytecode: recompiling the files
  gives the code that runs, but Sourcify could not confirm they are the exact original files (comments, whitespace or
  file names may differ). It does not mean they differ. For a Vyper contract the meaning adds that Vyper before 0.4.1
  records no hash of its sources, so for most Vyper contracts `match` is the best result Sourcify gives; a Solidity
  contract's `match` does not get that sentence (Solidity records the hash: there `match` is no ceiling).
- **Source, compiler and language for code Etherscan has no source for.** Whether a deployment runs the vulnerable
  compiler or library version is often the whole question.
- **Deployment facts:** the deployer, the creation transaction and its block. The deployer is often the fastest route
  to the team.
- **Proxy resolution:** Sourcify's own reading of the proxy type and its implementations.
- **The same address verified on other chains.** CREATE2 and same-nonce deployments put a protocol at one address on
  many chains. The code there can still differ, and the drawer says so.
- **Optionally, publishing a verification** of an unverified clone by similarity to a verified contract. This is an
  explicit admin action, off by default.

For disclosure this means fewer "unverified, unknown compiler" rows, a second opinion on what a deployment runs, and a
deployer to contact. The feature only reads and shows. Every request goes through the core client
(`src/sources/sourcify.ts`), which enforces Sourcify's fair-use rules for every caller in the process.

| Part | Where |
|---|---|
| Backend | `src/features/sourcify/` (`index.ts` registers everything; `client.ts` is the one door to the core client) |
| Browser | `web/features/sourcify.js`, `web/features/sourcify.css`, `web/features/sourcify/render.js` (pure markup, also run under Node in the tests) |
| Tests | `test/sourcify-feature.test.ts` (routes, auth, states, verify guardrails, CLI, enricher, web markup and escaping; the core client replaced through `io`), `test/sourcify-feature-core.test.ts` (end to end through the real core client, Sourcify mocked at `fetch`) |
| Migration | `190-sourcify-verifications` (the verify-similar attempts; the answers themselves live in the core's `sourcify_contracts`, migration 015) |

## What it registers

- **Drawer section "Sourcify"** (order 26, after Bytecode). See [Web](#web).
- **View** `sourcify` (`#/sourcify`, nav "Sourcify"): discovery from Sourcify's listing, chain by chain. See [Web](#web).
- **Row badge** `sourcify:match` (order 35), built from `row.extras.sourcify`.
- **Result enricher** `sourcify`: `row.extras.sourcify = { match, language, compiler, checkedAt, origin, check }` from the
  cache only, never a request. `match` is null when Sourcify answered "not verified" when it was last asked. `origin`
  is where the index's verified source came from (`etherscan`, or `sourcify` when Etherscan had none or failed: core
  migration 016); `check` what that source still waits for (`etherscan-error`: Etherscan could not be asked: it failed,
  or no configured key's plan covers the chain; `sourcify-pending`: Sourcify could not be asked yet; core migration
  017). Rows nobody looked up get no
  `extras.sourcify`. The CSV export adds the columns `extra_sourcify_<key>`.
- **Routes** under `/api/sourcify/`, **commands** `sourcify …`, the **migration**, and a **service**
  `sourcify:verify-jobs` that stops following verification jobs when the server stops.
- No job and no schedule. A query never asks Sourcify anything, and verify-similar is never run in the background.

## HTTP API

| Method and path | What | Auth and limits |
|---|---|---|
| `GET /api/sourcify/status` | the client's state (enabled, base URL, User-Agent, pace, breaker, today's lookups and listing pages against the budgets, last error), the chains it supports with discovery's cursors (`discovery {newestMark, resumeAfter, backfill}`) and the contracts waiting for a Sourcify check (`pendingChecks`), verify-similar settings and today's attempts, a health `check` (the core's `sourcifyCheck`, the one `ops doctor` shows, plus verify-similar's state: `ok`/`warn`/`fail`/`skip` with a detail), the fair-use rules. A reader (not the admin token's holder) gets the last error and the breaker's reason without addresses, and the User-Agent without its contact | API token; 60/min |
| `GET /api/sourcify/<chain>/<address>` | one contract: `state` (`verified`, `not_verified`, `unknown`, `disabled`, `unsupported`), `match`, `creationMatch`, `runtimeMatch`, `verifiedAt`, `meaning`, `compilation`, `deployment`, `proxyResolution` (absent when Sourcify could not resolve it), `checkedAt`, `lookup {ran, error}`, `index` (what the index holds: `sourceOrigin`, `sourceCheck`, `delegates`, ...), `compare` (index against Sourcify: verification, compiler, language, a note), `repoUrl`, `links` (explorer links), `verify` (whether verify-similar could be asked for, and why not; `allowed`: whether this caller may publish) | API token; 120/min. It asks Sourcify only for what the cache lacks: `?cached=1` never asks, `?refresh=1` asks again (admin), `?fields=` adds `abi`, `sources` or `signatures` (never `all`, metadata or the standard JSON). An address the index does not hold on that chain needs the admin token, `?cached=1` included |
| `GET /api/sourcify/all-chains/<address>` | every chain Sourcify has the address verified on: the indexed chains first, then the others by id (`known`, `name`); `cached` when the core's cache answered (no request). With Sourcify turned off, a cached answer still comes back (`state: ok`, `lookup.error.kind: disabled`) | API token; 60/min. An address the index holds on no chain needs the admin token, cached or not |
| `POST /api/sourcify/<chain>/<address>/verify-similar` | **publishes** a similarity verification (body `{"confirm": true}`). 202 `{status: "pending", id, verificationId}` (the server then follows the job), or 200 `{status: "already_verified"}`. Errors carry `code`: `verify_disabled` 403, `admin_token_required` 403, `confirm_required` 400, `bytecode_too_short_for_similarity` / `no_code` 400, `in_progress` 409, `cooldown` / `similarity_recently_failed` / `daily_cap` 429 with `Retry-After`, Sourcify's own 400 codes | the admin token, for real: BLAST_ADMIN_TOKEN must be set and sent (an API token alone is not enough, even where the core treats every token holder as admin); on a plain local server (loopback, no tokens) anyone. Refused cross-site by the core; 6/min |
| `GET /api/sourcify/verifications/<id>` | one verify-similar attempt: `pending`, `verified`, `failed` (Sourcify's `code` and `message`), `already_verified`, `refused`, `timeout`, `error`; `retryAt` while Sourcify's cooldown runs; `following` while this server polls the job | API token; 120/min. A reader sees attempts for indexed contracts only (404 otherwise) |

Reads come from the cache when it holds the answer: the core answers a contract whose shown fields it holds, and an
all-chains answer under a day old (`cachedSourcifyAllChains`), without a request, also while Sourcify is turned off or
paused. Only a lookup Sourcify must be asked for:

- spends the caller's budgets: 30 a minute (`ctx.cost` `sourcify:lookups`) and 100 a UTC day per client
  (`readerLimits`), for cost-limited callers (not the admin token's holder, not a plain local server). The install's
  interactive allowance is shared by everyone, and one reader must not spend all of it. Over a budget, the answer is
  the cached one with `lookup.error.kind = 'client_rate'`;
- for an address the index does not hold on that chain, needs the admin token. Otherwise any reader could make the
  server look up, and store, arbitrary addresses. The same holds for what the cache holds about such an address
  (`?cached=1`, all-chains, verify attempts): it is an admin's lookup, and it would tell a reader which addresses are
  under investigation.

A failure to reach Sourcify is part of a 200 answer, next to what the cache holds: `lookup.error` with `kind` `cap`
(the daily cap), `rate` / `unavailable` (the breaker, with `retryAfterMs`), `network`, `disabled` (with the reason),
or `client_rate`. Unknown chains, bad fields and a refresh without the admin token are 400 / 403.

## CLI

```
blast-radius sourcify status [--json]
blast-radius sourcify lookup <chain> <address> [--cached] [--refresh] [--sources] [--abi] [--json]
blast-radius sourcify chains <address> [--json]
blast-radius sourcify verify-similar <chain> <address> --yes [--json]
```

`<chain>` is an id or a name (`ethereum`, `base`, ...). `lookup` prints the status and its meaning, the contract
name, compiler, deployer, creation tx and block (with explorer links), proxy resolution, how the index compares, the
repository link, and whether the answer came from the cache. `--sources` also fetches the source files (listed by
path; in full with `--json`). `chains` lists the indexed chains first, then the other chain ids. `verify-similar`
refuses without `--yes` and explains what it would publish. With `--yes` it runs every local check first (verify
turned on, code of at least 75 bytes, no attempt running, Sourcify's cooldown, the daily cap) and only then says
"asking Sourcify to verify … (this publishes to its public database)", sends the request and follows the job for at
most two minutes: an attempt refused before any request never claims it asked. The exit code is 1 when the attempt did not verify the contract. Strings from Sourcify are
printed terminal-safe (`termLine` / `termJson`).

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `BLAST_SOURCIFY_VERIFY` | off | `on` allows verify-similar (the CLI command and the admin route). Read at every request: turning it off needs no restart |

The client's own settings are in the core (`src/sources/sourcify.ts`; see docs/ARCHITECTURE.md, "13. Sourcify"). The feature only
reads them: `BLAST_SOURCIFY=off` turns every request off, `BLAST_SOURCIFY_URL` (the base URL), `BLAST_SOURCIFY_CONTACT`
and `BLAST_SOURCIFY_USER_AGENT` (the User-Agent), `BLAST_SOURCIFY_RPS` (default 2/s), `BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY`
(default 2000), `BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY` (default 10% of it: the drawer's and the CLI's own allowance,
counted apart from background work), `BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY` (default 400), `BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS`
(default 7), `BLAST_SOURCIFY_TIMEOUT_MS` and `BLAST_SOURCIFY_MAX_BYTES`.

## Fair use

Sourcify's API serves single contracts. The feature keeps to that, and the core client enforces it:

- One contract per request. It asks only for the fields it shows: `compilation`, `deployment` and `proxyResolution`,
  plus `abi` / `sources` / `signatures` when someone asks for them. It never asks for `fields=all`, the metadata or the
  standard JSON input/output.
- Every answer is stored. A verified contract is never fetched again, and a later request for more fields fetches only
  those. A 404 is asked again only after the core's TTL, because a contract may get verified later. All-chains answers
  are reused for about a day.
- The result enricher and the row badge read the cache only, so a query of 5,000 rows makes no request. Lookups happen
  when someone opens a contract, at interactive priority, paced by the core with the daily cap and the breaker
  (after a 429 or a 5xx every caller waits, Retry-After is honored). The drawer asks for all chains first: a contract
  Sourcify does not list on this chain then costs one request, not two. An EIP-1167 clone is not looked up at all.
- The client follows no redirect, and discovery's listing pages have a daily budget of their own.
- A descriptive User-Agent names the tool, its version and a contact (`sourcify status` warns when no contact is set).
  During development runs, `BLAST_SOURCIFY_USER_AGENT` was set to a generic client name instead.
- `/v2/verify/etherscan` is never called. No discovery crawls the contract endpoint.
- **For many contracts or the full dataset**, use Sourcify's Parquet export (about 140 GB, updated daily) or its
  BigQuery dataset, never a loop over this API. That bulk path is not built here.

## verify-similar: the guardrails

`POST /v2/verify/similarity/<chain>/<address>` makes Sourcify look for already verified contracts whose runtime
bytecode starts with the same 75 bytes, recompile their source and, when one reproduces this contract's bytecode,
publish this contract as verified. That **writes to Sourcify's public database** and cannot be undone. It also makes
the source readable by anyone, which matters while a bug is private.

- **Off unless `BLAST_SOURCIFY_VERIFY=on`.** It is the admin route (`{"confirm": true}`) or the CLI command (`--yes`),
  one contract per request. The route needs the admin token for real: on a server with `BLAST_API_TOKEN` but no
  `BLAST_ADMIN_TOKEN` it refuses every caller (`admin_token_required`), the drawer offers nothing, and the server says
  so in its log at start. It is never called from a job, a schedule, an enricher or a loop. The drawer offers it only
  when the server allows it and the contract is eligible, behind a confirmation that says what it publishes. Escape or
  Cancel closes the confirmation, not the drawer.
- **Refused before any Sourcify request**:
  - when the cache, or the index (its source came from Sourcify), already knows the contract is verified;
  - while an attempt for it is still running;
  - during Sourcify's cooldown after an attempt that found no match (10 minutes by default, or its Retry-After);
  - past 20 attempts a day (UTC, per database);
  - when the runtime code is empty or shorter than 75 bytes, with Sourcify's own reason. For an EIP-1167 minimal proxy
    (45 bytes) the message names the implementation to verify instead. The length comes from the index, or from one
    `eth_getCode` for an address it does not hold.
- **202**: the job is followed (`GET /v2/verify/<id>`) with a growing pause (2, 3, 5, 8, 12, then 15 s, at least
  Sourcify's Retry-After) for at most two minutes, then left as `timeout`. When it verifies, the cache is refreshed
  first and the attempt is then marked `verified`, so the drawer reloads onto the full answer. A job that finds no
  match records `no_similar_match_found` and the cooldown.
- **409** (already verified): recorded, and the cache is refreshed. **429** (`duplicate_verification_request`,
  `similarity_recently_failed`): recorded with its Retry-After, so the next request is refused locally. These per-contract
  answers do not open the core's breaker.
- Every attempt that reached Sourcify is a row in `sourcify_verifications`: the audit trail of what this install
  published.

## Web

The drawer section looks the contract up when it opens: the same address on every chain first, then the contract (a
contract Sourcify does not list on this chain is then answered from the cache), and the server answers both from its
cache when it can. An EIP-1167 clone is not looked up: the section says it runs its implementation's code and links
to it. It shows:

- the status badge (`exact match`, `match`, `not verified`) with its meaning in plain language, and the runtime and
  creation match (Sourcify's null is "not verified by Sourcify", not "no match");
- a note when the index and Sourcify disagree (Sourcify has source the index lacks, the index took its source from
  Sourcify, or a different compiler);
- the contract name and fully qualified name (for Sourcify's `<unknown>`, the index's name, said to be the index's),
  the language, and the compiler with `agrees` / `differs` against the index;
- the deployer, creation transaction and block, as explorer links;
- proxy resolution, with each implementation opening in Blast Radius. A non-proxy reads "Sourcify detected no known
  proxy pattern" (what it checked), not "not a proxy", and when the code delegates (DELEGATECALL, or a proxy the index
  resolved) the section says to check where it delegates;
- other chains: the indexed ones with their status and an "Open in Blast Radius" link, the rest as ids in a collapsed
  list, with the warning that the same address can hold different code;
- "Open on Sourcify" (`https://repo.sourcify.dev/<chainId>/<address>`), and whether the answer came from the cache.

States:

| State | What the section says |
|---|---|
| loading | "Looking this contract up on Sourcify…" (`aria-busy`) |
| not verified | not verified on this chain; the verify action, or why not |
| cap or breaker | why nothing was asked (the server's own pause, or the HTTP status Sourcify just answered), and when to try again; the cached answer when there is one |
| turned off | the reason (`BLAST_SOURCIFY=off`); the cached answer when there is one, and the other chains the cache holds |

The row badge reads `row.extras.sourcify` only:

| Badge | When |
|---|---|
| `Sourcify ✓ exact` (green) | an exact match |
| `Sourcify ✓ bytecode` (blue) | a match (not "match": the results table's "source match" means something else) |
| `source on Sourcify` (amber) | the index has no verified source, but Sourcify has one (the title says when its check waits for the daily budget) |
| `source from Sourcify` | the index took the source from Sourcify because Etherscan had none, or could not be asked |

The title carries the meaning and the compiler.

The view `#/sourcify` shows, per chain, where discovery from Sourcify's listing stands (the newest walk "reached
matchId N; newer contracts are picked up next": the mark is the highest matchId it covered, not a floor; where an
unfinished walk continues; the backfill cursor), how many contracts wait for a Sourcify check, and today's budgets,
with "Discover newest" and "Backfill" buttons that start a `discover-sourcify` job (5 pages of 200; the Index page
follows it). The page follows the job it started (`GET /api/jobs/<id>`) and, when it ends, says what it found and shows
where the walk stands; keyboard focus stays on the button pressed through the redraw. Each button's accessible name
begins with its visible label ("Discover newest on Base", WCAG 2.5.3). It reads `GET /api/sourcify/status` only.

Rules kept:

- Every string from Sourcify is escaped by ``html`…` ``.
- URLs are built from checked parts: the repository link from the chain id and address, the explorer links from the
  chain registry and a validated hash, block or address.
- No inline script, style or handler (CSP); only `../lib.js` and the module's own files are imported.
- Mobile layout below 640 px with no horizontal scroll, and the style.css tokens for light and dark mode.
- Keyboard: the confirmation takes focus, Escape returns focus to its button, and focus moves to the status line after
  publishing.
- The per-chain links carry the chain in their accessible name.

## Tables (migration `190-sourcify-verifications`)

`sourcify_verifications(id, chain_id, address, verification_id, status, match, code, message, via, requested_at,
updated_at, finished_at, retry_at)`, indexed by contract, by request time and by Sourcify's job id.

## Limits

- The drawer section shows for indexed contracts only, because the core drawer shows "Not in the index yet" for any
  other address.
- The health check is the core client's (`sourcifyCheck`): `ops doctor` shows it as `sourcify` (tested in
  `test/ops-sourcify.test.ts`), and this feature's status adds verify-similar's state. It reads state only; nothing
  probes Sourcify's `/health`.
- A pending verification is followed by the process that started it. If that process stops, the attempt reads as
  `timeout` after 3 minutes: look the contract up again to see whether it got verified.
- Sourcify's keyless listing is where Blockscout cannot list a chain (Base and Polygon on the free plan, Arbitrum
  without a key): `#/sourcify`, `discover sourcify`, the core's Index page (its chain cards and ingestion form, from
  `GET /api/chains` `sourcify`), the ops doctor's Blockscout rows ("list it keylessly with: discover sourcify --chain
  base") and watch's incremental discovery (which lists Sourcify once per chain there) all use it.
- `sources_hash` is a sha256 over each file's path and content hash, so the same files from Sourcify and from Etherscan
  match only when they are byte-identical. They often are not: Etherscan keeps a Vyper file's CRLF line endings where
  Sourcify serves LF (6,183 of the 7,019 verified Vyper rows in the snapshot index hold a CRLF file; the CRV/ETH pool's
  `Vyper_contract.vy` is 42,245 characters with 1,345 CRs on Etherscan, 40,900 on Sourcify, equal once CRLF becomes LF),
  and Etherscan names a single-file Solidity source `<Name>.sol` itself. `sources_hash` stays byte-exact (the dataset
  publishes it as "identical source"); for matching, the core keeps `contracts.source_fingerprint` (migration 021),
  the same for the same files whichever service served them (line endings, trailing whitespace, the explorer's
  verification header and a single file's name do not count), which query-by-example and the drawer match on. Twins
  also match on `code_hash` (the same bytecode, when no immutables differ). Etherscan's "Submitted for verification at
  Etherscan.io" header was not the cause in this index: no stored file carries it (0 of 20,016).

## How to test

```
npx tsc --noEmit -p .
node --test test/sourcify-feature.test.ts test/sourcify-feature-core.test.ts
```

No test reaches the network. `sourcify-feature.test.ts` replaces the core client's calls through `io` in `client.ts`
and fails on any `fetch`. `sourcify-feature-core.test.ts` runs the real client with Sourcify mocked at `fetch`, and
checks that requests carry the User-Agent, never ask for `fields=all` or call `/v2/verify/etherscan`, and are never
repeated for cached answers.

For a manual run, use a copy of an index, never `data/blast.sqlite`:

```
BLAST_DB=/tmp/copy.sqlite BLAST_FEATURES=sourcify BLAST_SOURCIFY_USER_AGENT='your-tool/1.0 (+contact)' \
  node --disable-warning=ExperimentalWarning src/cli.ts sourcify lookup ethereum 0xcA11bde05977b3631167028862bE2a173976CA11
```

Never try verify-similar against the live service to test it: the tests cover it with mocks.

## Live checks (2026-11-26)

Run on a copy of the Ethereum snapshot index, with `BLAST_FEATURES=sourcify`, the generic User-Agent
`evm-code-research/0.1`, and a server on 127.0.0.1. It made 9 Sourcify requests (8 single-contract API lookups, plus 1
to its signature database), no verify request, and 1 Etherscan call (to index Multicall3).

- `sourcify lookup ethereum 0xcA11…CA11` (Multicall3): `exact_match` (runtime and creation), Solidity solc
  0.8.12+commit.f00d7308 (agrees with the index), deployer 0x05f3…63f2, block 14,353,601, not a proxy. Asked again:
  from the cache, no request.
- `sourcify chains 0xcA11…CA11`: 64 chains, `exact_match` on all five indexed chains, 59 others listed by id.
- The CRV/ETH pool `0x8301…c511`: `match` (Sourcify could not confirm they are the exact original files; for this
  Vyper 0.3.0 contract, the best result there is), Vyper 0.3.0+commit.8a23feb (agrees with the index's 0.3.0), verified
  on Sourcify 2025-01-13.
- An unverified 24 KB contract and an EIP-1167 clone: not verified. With `BLAST_SOURCIFY_VERIFY=on`, `lookup` gives the
  clone Sourcify's 75-byte reason and names its implementation.
- Browser, all with zero console errors:
  - the drawers for Multicall3, the pool, the clone and the unverified contract (dark, desktop), and Multicall3 again
    in light mode at 375 px, with no horizontal overflow;
  - the "Sourcify exact" badge on a search result;
  - the cap state (`BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY=1`, on a contract nothing was cached for);
  - the turned-off state (`BLAST_SOURCIFY=off`), with nothing cached and with Multicall3's full cached answer;
  - the verify confirmation, Escape, and the pending and failed states. These ran with the verify requests answered by
    an in-page stub, on a server with verify off.
- Integration run (core client and feature together, every feature loaded, a copy of the snapshot index, the same
  generic User-Agent): the drawer for Multicall3 on Arbitrum (`exact_match`, solc 0.8.12 agreeing with the index,
  deployer, creation tx, block 7,654,707, 63 other chains) took 2 requests; `sourcify lookup arbitrum` and `sourcify
  chains` then answered from the cache with none, also with `BLAST_SOURCIFY=off` (the cached chains, marked as such).
  `discover sourcify --chain polygon --pages 1` queued 200 contracts (1 request); fetching 5 of them stored 4 from
  Etherscan and 1 (an ERC1967Proxy Etherscan had no source for) from Sourcify with 1 request, and its drawer says the
  index took the source from Sourcify. `ops doctor` shows the `sourcify` row (warn: that User-Agent names no
  contact). 6 Sourcify requests in all; the client's own day counter agreed (5 lookups, 1 listing page, 0
  verifications).
- The signature database at `api.4byte.sourcify.dev` answered a lookup with the openchain shape
  (`{ok, result: {event, function: {<selector>: [{name, filtered}] | null}}}`). It is now the bytecode feature's
  default host (`BLAST_SIGNATURE_DB` still overrides it); its requests carry this client's User-Agent, follow no
  redirect, and stop at a 429 or 5xx until `Retry-After` (see bytecode.md).
