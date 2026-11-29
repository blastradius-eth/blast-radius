# The public check

A free public page where anyone can check one contract address against the published bug signatures. It runs on
Vercel, under the operator's account, and answers from a snapshot of the index that the operator builds on their own
machine every day. The code is the `public-check` feature (`src/features/public-check/`); this page is its manual.

Contents:

1. [What it does, and what it does not](#1-what-it-does-and-what-it-does-not)
2. [Why a precomputed index](#2-why-a-precomputed-index)
3. [How the index is built](#3-how-the-index-is-built)
4. [The server](#4-the-server)
5. [What the stage writes](#5-what-the-stage-writes)
6. [The first deploy](#6-the-first-deploy)
7. [The daily refresh](#7-the-daily-refresh)
8. [Verifying that it keeps no record](#8-verifying-that-it-keeps-no-record)
9. [Try it locally](#9-try-it-locally)
10. [Vercel facts, with their sources](#10-vercel-facts-with-their-sources)

## 1. What it does, and what it does not

A visitor enters one contract address and, optionally, a chain. For each of Ethereum, Arbitrum One, OP Mainnet and
Base (or the one chain chosen), the answer says:

- **whether the address is in the snapshot's index** on that chain;
- **whether it could be checked**: whether the signatures' conditions could be evaluated on the code it runs, and how
  (its own verified source; the verified source of the implementation a proxy or clone points at; or the verified
  source of a contract with byte-identical runtime code). If not, why not: no verified source covers its code; it is a
  proxy or clone whose implementation the index has no verified source for, or could not identify (a small verified
  contract whose source only delegates, under 2 KB of code, such as a Safe proxy, counts as one; a larger one that
  delegates is checked on its own source only: section 3); its code has not been read yet; the last read failed;
  there is no code at the address;
- **which published bug signatures it matches, and how**: `direct` (its own source), `proxy` (through the
  implementation its proxy points at), `clone` (an EIP-1167 clone of a matching contract), `same-code` (byte-identical
  runtime code to a matching contract): the engine's match kinds (`src/query/engine.ts:79`);
- **for each matching signature, how many deployments in the snapshot match it**, in all and on that chain.

So there are four kinds of answer per chain: a match; checked, no match; in the index but not checkable; not in the
index. The page says in plain words what each means. A match means the code has the pattern the bug needs. It does not
prove the contract can be exploited, that it is still unpatched or that it holds anything. Each signature also says
what its match does not show. For example, the ERC-2771 + Multicall signature matches the combination of the two
libraries, so contracts built on OpenZeppelin's fixed versions match too.

The published bug signatures are the presets in `src/query/presets.ts` (today `vyper-2023` and
`erc2771-multicall-2023`). They are matched on their code conditions, on the four chains, with no valuation and
without the historical block the replays value them at. How the page words each one (summary, conditions, what a
match does not show) is in `src/features/public-check/signatures.ts`. The build refuses a preset that has no wording
there.

Polygon PoS is out of scope, even though the app indexes it. A chain with fewer than a tenth of the best-covered
chain's contracts is marked **thin** (Base today), and the page says that "not in the index" means very little there.

**Nothing else is public**: no ranked lists, no value at risk, no controls (who can pause or upgrade), no contacts, no
code view, no source text, no list of matching addresses, no search. The answer never names another address, not even
the implementation a proxy points at. All of that stays on the private instances that coordinators run.

**No record of a query.** The address goes only in the body of one POST. The server stores nothing, logs nothing,
writes no file and sends nothing to another service. The page never puts the address in the URL, the history, storage
or a cookie, and it loads nothing from any other origin. Section 8 says how to verify this. The host is the exception,
and the page says so: Vercel's runtime logs and firewall traffic keep each request's time, IP address, user agent,
path and status, for up to a day while Observability Plus is off (section 6 turns it off), and Vercel also collects IP
addresses for its own purposes, such as DDoS mitigation. None of it holds the address (section 10).

## 2. Why a precomputed index

The private app is one Node process over a 1 GB SQLite file. It holds source text, values, controls, contacts and
cases, and it calls RPC nodes, explorers and price feeds. Serving it read-only would put all of that one bug away from
the public. It would also need Vercel's beta features for large functions.

The public check needs far less: which addresses the index holds, which of them could be checked, and which match
which signature. A builder on the operator's machine computes exactly that from a copy of the database and writes one
data file. The public server is a small handler that reads only that file:

- **Nothing else to leak.** The deployment carries no SQLite, no viem, no native tool and no other app code. Source
  text, values, controls and contacts are not in it, so a server bug cannot leak them.
- **Small and plain.** The data file is about 2.5 MB today, and the whole upload is about 2.4 MB. That is far below
  the 250 MB function limit, so it needs no beta feature (no large functions, no Blob).
- **Cheap.** A check is a binary search in memory: about 2 µs, measured. A cold start reads and checks the 2.5 MB
  file in about 30 ms.
- **The normal app is unchanged.** The feature adds two small opt-in options to the core, both off by default:
  `Command.openDb` (`src/core/registry.ts:192`, read at `src/cli.ts:122`) and `RunOptions.matchOnly`
  (`src/query/engine.ts:214`, used at `:1027-1028`, `:1145`, `:1161`, `:1171`).

## 3. How the index is built

`blast-radius public-check build --out <dir> [--db <file>] [--commit <sha> [--tag <tag>]] [--allow-stale] [--json]`
(`src/features/public-check/build.ts`). The deploy script runs it. It does six things:

1. **Copy.** It opens the database read-only and takes one consistent copy with `VACUUM INTO`
   (`build.ts:118-124`). That is never a raw file copy. The app may be running and writing: a WAL reader does not block
   the writer, and the copy includes what is still in the WAL. The copy goes into a fresh temporary directory (under
   `TMPDIR`) and is deleted at the end, on errors and on SIGINT or SIGTERM too. That read-only connection is the only
   connection the build makes to the database it is given, so it never writes to it. The command does not let the CLI
   open the configured database first either (`openDb: false`). `test/public-check-build.test.ts` checks that the
   database file and its WAL stay byte-identical. The `-shm` file is SQLite's shared-memory index of the WAL, not part
   of the database, and every reader updates it.
2. **Migrate.** It opens the copy with the app's own `openDb` (`build.ts:281`), which brings it to the current schema.
3. **Match.** For each preset it runs `runQuery` on the four chains, with no block and `value: false`, match-only
   (`build.ts:291`). Match-only means no result enricher runs (controls would read the chain and contacts would look
   teams up), nothing is valued and nothing is stored. It records each match's chain, address and kind, and the
   deployment counts. It refuses a list that is partial or cut off. It also refuses a preset that is a query by
   example, that uses `code:*` features, or that needs a registered condition.
4. **Index.** Per chain, it reads every address the index holds: exactly what `coverage()` counts
   (`src/query/engine.ts:1243`; the build checks that the counts agree). It gives each address a status the way the
   engine reaches code (`statusOf`, `build.ts:138`; `chainRows`, `:192`):
   - **Verified rows** are matched on their own source (`engine.ts:474`). That checks the code a row runs only when the
     row delegates to nothing.
   - **A proxy or clone** comes in through its implementation (`engine.ts:775-782`), one hop and through the
     `implementation` column only, so it is checkable when its implementation has verified source and delegates to
     nothing itself. A proxy's own verified source is usually just the proxy, so it does not count on its own, and a
     proxy whose implementation is itself a proxy is not checkable.
   - **A proxy shell** is a verified row whose source is only a proxy and whose implementation the index never found
     (`proxyShells`, `build.ts`): no `implementation`, under 2 KB of runtime code (`code_size` under
     `SHELL_MAX_CODE_SIZE`, `server/lookup.ts`), and a source that delegates: Solidity with `delegatecall` (the
     `sol:delegatecall` feature, `src/analyze/features.ts:66`), or Vyper with `raw_call` whose code has a live
     DELEGATECALL (`code:delegatecall`, from the bytecode analysis). The engine would match it on the proxy's source
     alone, so it counts as a proxy whose implementation the index could not identify, never as "checked, no match".
     A Safe proxy is the common case: it keeps its singleton's address in storage slot 0, not in the EIP-1967, beacon
     or ZeppelinOS slots the ingest reads (`src/ingest/fetch.ts:41-63`, the slots at `src/analyze/bytecode.ts:11-15`).
     2 KB leaves room for proxies with a small lookup or admin layer, which ask another contract for their
     implementation on every call: Axelar's `TokenManagerProxy` (1,065 bytes) asks the interchain token service, the
     T-REX proxies (1,604 bytes) an implementation authority. Not a shell: a row whose code the bytecode analysis read
     without finding a live DELEGATECALL runs its own code, such as a ProxyAdmin, whose verified files include the
     proxy it administers.
   - **2 KB or more.** A verified row with no `implementation` whose source delegates and whose code is 2 KB or more
     is matched on its own source, and the page says that this covers its own source, not the code it delegates to.
     Nearly all of these run logic of their own and delegate on the side: UUPS implementations, vaults, `DSProxy`
     wallets (from 2,143 bytes) that run their owners' scripts, Safe singletons. A few forward every call through a
     larger lookup layer, and Diamonds delegate to facets: for those, "checked" means their own source only.
   - **An unverified row** with the runtime code of a verified row that delegates to nothing comes in as `same-code`
     (`engine.ts:788-795`). One with the code of a verified proxy or shell is a proxy too.
   - **Every other row** is not checkable, and its status says why.
   - **A match** is checkable by construction. Its status says how its first match was found, so a verified proxy that
     matches on its own source counts as checked on that source.
5. **Fresh enough.** The newest contract read (`reads`, below) must be at most 7 days older than the copy, or the
   build stops with `refusing to build a stale index` and writes nothing. The copy is new on every run, so its time
   alone would let a daily refresh over a stalled ingest republish old data as a fresh snapshot. `--allow-stale`
   builds it anyway (the deploy script passes it for `ALLOW_STALE=1`), and the page then warns.
6. **Write** one file, `<dir>/public-check-index.json`, then read it back. It must parse, and hold exactly the matches
   `runQuery` returned.

It makes no outbound call. The engine path it uses never makes one, `fetch` is refused for the whole build, and an
attempt would fail the build. `test/public-check-build.test.ts` runs it with every way out of the process blocked.

**The data file** (format `blast-radius/public-check-index`, version 1, specified in
`src/features/public-check/server/lookup.ts`) holds only these:

- `snapshotAt`, `builtAt`: when the copy was taken, and when the file was written.
- `code`: the commit and tag passed in.
- Per chain:
  - its names and counts;
  - `addresses`: the sorted 20-byte addresses, packed and base64;
  - `statuses`: one status byte per address;
  - `matches`: position, signature, kind;
  - `reads` and `factoryScans` (below).
- `signatures`: the published wording, sources and counts.

The reader refuses any other field. There is no source text, value, control, contact, case, watchlist, job or key in
it.

**Blocks and age: what the numbers mean.** The index is not taken at one block, and the page says so:

- **Contract reads.** Each contract's code, verified source and proxy implementation were read from the chain head
  when that contract was fetched. The database records when that happened (`contracts.fetched_at`, written at
  `src/ingest/fetch.ts:151`, `:165` and `:233`), not which block. Per chain, the file keeps the oldest and newest read
  (`reads`).
- **Factory scans.** The only block numbers the database records about coverage are the factory scans'. Each factory's
  last scan reached the head block in `factory_scans.to_block` (`src/ingest/discover.ts:225-229`, stored by
  `recordChildren` at `:197`). Per chain, the file keeps how many factories were scanned, and the lowest and highest
  `to_block`. Every scanned factory's children are in the index up to block `min` at least, and the latest scan
  reached `max`. Scans that never finished are not counted.
- **The snapshot.** The snapshot time is when the copy was taken. The page shows it, and the newest contract read in
  it, works out both ages in the browser, and shows a warning when either is more than 7 days old. Both matter: the
  data's age is what a stalled ingest under a running daily refresh would leave behind, and the warning then says
  that the index may have stopped updating. The build already refuses such an index (step 5), so the page's warning
  is for a snapshot that has stopped being replaced, or one built with `--allow-stale`.

**Measured on the copy of the live index** (data read 25 to 27 November 2026, built 28 November; 1.0 GB database
plus a 19.6 MB WAL):

- **Time and size.** The build took 3 to 18 s. The copy is most of it: 2.4 s with the file in the OS cache, 10 to
  12 s without. The matches took 0.3 s and the index 0.2 s. The data file is 2,464,779 bytes, and the whole staged
  upload is 11 files, about 2.4 MB.
- **Index counts per chain:**

  | Chain | In the index | Checkable | Verified | Not checkable, and why |
  |---|---|---|---|---|
  | Ethereum | 46,734 | 38,700 | 24,249 | 1,546 unverified; 3,136 implementation unverified or unidentified; 1,046 not read; 15 read failed; 2,291 no code |
  | Arbitrum One | 20,461 | 17,274 | 16,328 | 1,738 unverified; 1,449 implementation unverified or unidentified |
  | OP Mainnet | 14,241 | 13,445 | 9,997 | 356 unverified; 440 implementation unverified or unidentified |
  | Base (thin) | 2,032 | 1,962 | 2,028 | 4 unverified; 66 implementation unverified or unidentified |

- **Proxy shells.** 3,580 verified rows are proxy shells: 2,535 on Ethereum, 939 on Arbitrum One, 90 on OP Mainnet and
  16 on Base. 2,544 of them are Safe proxies (`SafeProxy`); the others include `ImmutableProxy`, `Proxy`,
  `TokenManagerProxy`, `GnosisSafeProxy`, `UUPSProxy`, the T-REX proxies, Diamonds and 252 Vyper forwarders. 95 of
  them have 1 KB to 2 KB of code. Most of those forward every call through a lookup or admin layer (47
  `TokenManagerProxy`s and 17 T-REX proxies among them); the others, such as factories, a `Multicall_Oz` and
  `ProxyAdmin`s the bytecode analysis has not read, count as not checkable, the safe side. The bytecode analysis kept
  299 verified contracts under 2 KB with `delegatecall` in their source files checkable, because their code has no
  live DELEGATECALL (164 proxy admins, 9 beacons, 4 facets and others). 22 proxies point at an implementation that is
  itself a proxy, and 4 unverified rows run a proxy's code; those are not checkable either. No match changed: every
  one of the 10,449 is the same.
- **2 KB or more.** 1,863 verified rows with no `implementation` have a source that delegates and 2 KB of code or
  more, so they are matched on their own source. 581 of them inherit `UUPSUpgradeable`, and the largest groups are
  `VaultV2` (119), `DSProxy` (92) and `WormholeTransceiver` (54). Some forward every call: `MultiSigStub` (20, 3,152
  bytes), `IsolationModeUpgradeableProxy` (4, about 2.7 KB) and `CxipERC721Proxy` (2, 2,866 bytes) among them.

- **Matching deployments per signature:**

  | Signature | Total | Ethereum | Arbitrum One | OP Mainnet | Base |
  |---|---|---|---|---|---|
  | `vyper-2023` | 702 | 607 | 72 | 23 | 0 |
  | `erc2771-multicall-2023` | 9,747 | 9,747 | 0 | 0 | 0 |

- **Reads and factory scans per chain:**

  | Chain | Contracts read (UTC) | Factory scans: factories, blocks |
  |---|---|---|
  | Ethereum | 2026-11-25 to 2026-11-27 | 2,511, blocks 26,503,291 to 26,503,881 |
  | Arbitrum One | 2026-11-26 to 2026-11-27 | 7,906, blocks 527,779,719 to 527,974,759 |
  | OP Mainnet | 2026-11-26 to 2026-11-27 | 180, blocks 160,056,279 to 160,085,782 |
  | Base | 2026-11-26 | 131, blocks 62,618,718 to 62,621,258 |

## 4. The server

The server is the folder `src/features/public-check/server/`. Its `.ts` files import only `node:` builtins and each
other. They contain no logging, no file writes and no network calls; the test checks all three.

**One handler for both.** `createHandler` (`server/handler.ts`) serves both ways of running it:

- the local serve command, with the page and its files (`server/serve.ts`);
- the Vercel function, without them, since the CDN serves the page there (`server/vercel.ts`).

**Routes:**

| Request | Answer |
|---|---|
| `GET` or `HEAD` `/` (also `/index.html`), `/page.js`, `/page.css`, `/favicon.svg` | The page and its files. |
| `POST /api/check` with `{"address": "0x…", "chain": optional}` | The answer. |
| Any other method on those paths | 405, with `Allow`. There is no GET form of the check: a query string is never read. |
| Anything else | 404. |

**Input:**

- `Content-Type: application/json`, with `charset=utf-8` at most. Anything else gets 415.
- At most 1 KB of body. More gets 413, whether the size is declared or only found by reading.
- A JSON object holding `address` and, optionally, `chain`, and nothing else.
- The address is exactly `0x` and 40 hexadecimal digits, in any case.
- The chain is one of the four ids, or a name. Leave it out for all four.

Every refusal is a fixed sentence that never repeats the input. An unexpected failure is a fixed 500, and nothing is
thrown past the handler. That matters on Vercel, where an uncaught exception would be logged with its message.

**The answer:** `{snapshotAt, chains: [{chainId, chain, inIndex, checkable, how?, reason?, matches: [{signature, title,
kind, deployments: {total, onChain}}]}]}`. It never names another address.

**Headers** on every answer (the Vercel routes add the same ones to the static files):

- `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self';
  connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
- `Referrer-Policy: no-referrer`
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin`
- `Permissions-Policy` with no permission granted
- `Cache-Control: no-store`

It never sets a cookie.

**The limit.** A per-client backstop of 30 checks a minute, kept in memory, answers 429 with `Retry-After`
(`server/limit.ts`).

- **Key.** The key is an HMAC-SHA256 of the client's IP, with a random salt that never leaves the process. The IP
  itself is never kept and nothing is written anywhere. A window's entry is dropped at the first check after its
  minute is up, whoever makes it, or when the instance stops. No timer runs between checks, so on a quiet instance an
  entry can outlive its minute until the next check; the page says exactly that.
- **The client.** On Vercel the client is the first `X-Forwarded-For` value, which Vercel overwrites with the client's
  IP. Locally it is the socket address.
- **Scope.** On Vercel the limit is per function instance. The WAF rule in section 6 is the limit across instances.

**The page** has one input and no framework. Its form posts to `/api/check` only if submitted without the script, and
the input has no `name`, so even then the address would not be sent. Its script, `server/page.js`, sends the address
in the body of one POST, sets all text as text, and never touches location, history, storage or cookies.

## 5. What the stage writes

`blast-radius public-check stage --data <file> --out <dir>` (`src/features/public-check/stage.ts`) writes a
[Build Output API](https://vercel.com/docs/build-output-api) directory. Nothing else goes in it:

```
<dir>/.vercel/output/
  config.json
  static/index.html  static/page.js  static/page.css  static/favicon.svg
  functions/api/check.func/
    .vc-config.json  index.mjs  handler.mjs  lookup.mjs  limit.mjs  public-check-index.json
```

**config.json** ([configuration](https://vercel.com/docs/build-output-api/configuration)) has three routes:

- `version: 3`.
- The security headers on every path, plus `Strict-Transport-Security: max-age=31536000`, with `continue: true`.
- A 405 with `Allow: GET, HEAD` for `POST`, `PUT`, `PATCH`, `DELETE` and `OPTIONS` on the page's files.
- `{"handle": "filesystem"}`.

Other paths get Vercel's own 404. The function is found at `/api/check`, because a directory
`functions/api/check.func` "will be accessible at the URL path `/api/check`"
([primitives](https://vercel.com/docs/build-output-api/primitives)).

**.vc-config.json** ([primitives](https://vercel.com/docs/build-output-api/primitives)):

| Field | Value | Why |
|---|---|---|
| `runtime` | `"nodejs24.x"` | Node 24 is one of the versions Vercel offers ([Node.js versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)). `nodejs24.x` is its runtime id in Vercel's build utilities ([node-version.ts](https://raw.githubusercontent.com/vercel/vercel/main/packages/build-utils/src/fs/node-version.ts)), as `nodejs22.x` is in the primitives' own example. |
| `handler` | `"index.mjs"` | "the initial file where code will be executed". Its default export is the plain `(req, res)` handler ([advanced Node.js](https://vercel.com/docs/functions/runtimes/node-js/advanced-node-configuration): the entry exports a default function). `.mjs` makes it a native ES module ([Node.js runtime](https://vercel.com/docs/functions/runtimes/node-js)). |
| `launcherType` | `"Nodejs"` | Required for Node.js. "Currently only "Nodejs" is supported". |
| `shouldAddHelpers` | `false` | The default, stated explicitly. With helpers on, Vercel would parse `request.body` itself ([Node.js runtime](https://vercel.com/docs/functions/runtimes/node-js), "Request body"). The handler reads and caps the raw body itself. |
| `shouldAddSourcemapSupport` | `false` | The default. |
| `supportsResponseStreaming` | `false` | Answers are a few hundred bytes. |
| `maxDuration` | `10` | Seconds. A check takes microseconds and a cold start about 30 ms; the maximum on Hobby is 300 s ([limits](https://vercel.com/docs/functions/limitations)). |
| `memory` | not set | With Fluid compute the smallest size is the default, 2 GB / 1 vCPU, and on Hobby it is the only one: "On Hobby, they will always execute with 2 GB (1 vCPU)" ([memory](https://vercel.com/docs/functions/configuring-functions/memory)). The process needs about 120 MB, measured with the index loaded. |
| `regions`, `environment` | not set | The default region (iad1) is fine. The function needs no setting and holds no key. |

**How the function finds its data file.** `index.mjs` reads `new URL('./public-check-index.json', import.meta.url)`:
the file beside it, wherever the function runs. Files inside a `.func` directory are included, are not served to the
public, and "can be referenced by code that will be executed by the Vercel Function"
([primitives](https://vercel.com/docs/build-output-api/primitives)).

**The function's code** is `server/{vercel,handler,lookup,limit}.ts` with their types stripped (Node's
`module.stripTypeScriptTypes`, which blanks the types and keeps every line in place), and sibling imports renamed to
`.mjs`. So the deployed code is the reviewed code, and needs no TypeScript support at runtime.

**The allow-list check** (`verifyStage`) runs at the end of every stage, and again as `public-check verify` before the
deploy. It refuses:

- any file not on the list, any symlink, and any dotfile except the two `vercel link` writes (`.vercel/project.json`,
  `.vercel/README.txt`);
- a SQLite file;
- an address, or a script or style from another origin, in a static file;
- a function file (`functionFileProblems`, `stage.ts`) that imports anything but its siblings, `node:fs` and
  `node:crypto`, or uses those two for more than `readFileSync`, and `createHmac` and `randomBytes`. Imports count
  wherever a statement starts, not only at the start of a line. The check also refuses a file that logs, writes
  files, reads the environment or calls out (`FORBIDDEN_CALLS`), and one that names `process`, `globalThis`,
  `global`, `getBuiltinModule`, `console`, `fetch`, `WebSocket`, `EventSource`, `XMLHttpRequest`, `Worker`, `eval`,
  `Function` or `constructor` at all (`FORBIDDEN_NAMES`). That closes the simple ways round the calls:
  `process.getBuiltinModule('node:http')`, an alias such as `const log = console.log`, `const F = Function` or
  `const W = WebSocket` (WebSocket is a global in Node 24, so it connects out with no import), a renamed import.
  Comments do not count: a small scanner blanks them first, keeping strings, templates and regular expressions, and
  refuses a file it cannot follow (an unclosed string, a backslash outside one). These checks stop the ordinary ways
  and their simple variants. They read the text, so they are not a sandbox against code hidden on purpose, such as a
  name put together at run time (`'con' + 'structor'`), which review must catch;
- configs other than the ones above, and a data file that does not parse;
- any value of the checkout's `.env` (8 characters or more) in any staged file. The `.env` is read in memory, and the
  refusal names the variable, never its value.

On a refusal it deletes the staged output.

## 6. The first deploy

The owner does these once, then runs the deploy script. Every Vercel fact here has its source in section 10.

1. **Account and plan.** A Vercel account, on Hobby or Pro. Hobby is free but "only ... for your personal or
   non-commercial use" (section 10). Decide which applies before going live.
2. **The CLI.** Install it and log in: `npm i -g vercel`, then `vercel login`. A scheduled job can use the login, or
   `VERCEL_TOKEN`.
3. **The project.** Create it, with no Git connection: a Git-connected project would build the repository on every
   push.

   ```sh
   vercel project create blast-radius-check
   vercel project update blast-radius-check --framework other --node-version 24.x --yes
   ```

   No `vercel link` is needed: the script passes `--project`, and the staging directory is new on every run.
4. **The bypass secret.** Standard Deployment Protection guards a new deployment's own URL until it is promoted, so
   the smoke test needs a bypass. Run `vercel project protection enable blast-radius-check --protection-bypass`, then
   copy the secret from Settings, Deployment Protection. The script reads it from `VERCEL_AUTOMATION_BYPASS_SECRET`.
5. **The rate-limit rule.** Add the WAF rule. Hobby allows one rate-limit rule, within its 3 custom rules.
   1. Open the project's Firewall, then Configure, then + New Rule.
   2. Name: `public check`.
   3. If: Request Path, Equals, `/api/check`.
   4. Then: Rate Limit, with the Fixed Window algorithm.
   5. Time Window: 60 s. Request Limit: 30. Key: IP. Action: Too Many Requests (429).
   6. Save Rule, then Review Changes, then Publish.

   Counters are kept per region. Traffic the rule stops costs nothing.
6. **Settings to keep off.**
   - Web Analytics: leave it off, or turn it off with `vercel project web-analytics disable blast-radius-check`.
   - Speed Insights: leave it off.
   - Observability Plus (Pro): on by default for teams created or upgraded to Pro on or after 3 April 2026
     ([Observability Plus](https://vercel.com/docs/observability/observability-plus)). Left on, it keeps 30 days of
     runtime logs and firewall traffic, with client IPs, and the page, which says it is off and that the host keeps
     these for up to a day, is untrue. Turn it off for this project before the first deploy:
     `vercel project observability disable blast-radius-check --yes --scope <team>`
     ([`vercel project`](https://vercel.com/docs/cli/project)), or Billing, Observability Plus, Manage projects, and
     toggle the project off. That list shows only the team's top projects by usage: if this project is not in it,
     open the project's Observability page, then the more-options menu, Exclude Project from Plus. Confirm it is off:
     the project's Observability menu then offers Include Project in Plus
     ([Observability Plus](https://vercel.com/docs/observability/observability-plus), "Managing projects").
   - Log Drains (Pro): add none.
   - Project environment variables: add none.

   The page loads no analytics script, so it would collect nothing even with Web Analytics on, but the settings should
   still say what is true.
7. **Deploy, with the domain.** From a clean checkout of a pushed, tagged commit, on the machine that holds the live
   database:

   ```sh
   git tag v0.2.0 && git push origin v0.2.0      # the page names the tag at HEAD, if there is one
   VERCEL_PROJECT=blast-radius-check VERCEL_AUTOMATION_BYPASS_SECRET=... \
     sh scripts/public-check-deploy.sh --domain check.example.org
   ```

   Pass the team with `VERCEL_SCOPE=<team>` when the project is not in your personal account.
8. **DNS.** Point the domain at Vercel, as Settings, Domains says: an A record for an apex domain, or the project's
   CNAME for a subdomain. A domain used by another Vercel account first needs a TXT record. Production domains move
   with every promotion, so later runs leave out `--domain`.

**What the deploy script does** (`scripts/public-check-deploy.sh`). Each step stops the run if it fails, and the live
deployment keeps serving the previous snapshot:

1. It refuses a dirty tree, and a HEAD that no remote branch contains, since the page links that commit. It records
   HEAD's commit and the tag at it (`git describe --tags --exact-match`), or the commit alone.
2. It builds the index from the live database (the app's own, or `PUBLIC_CHECK_DB`), into a temporary directory. It
   stops here when the newest contract read is more than 7 days older than the copy (section 3, step 5), unless
   `ALLOW_STALE=1`.
3. It stages the index and checks the stage against the allow-list.
4. It runs `vercel deploy --prebuilt --prod --skip-domain --yes --cwd <stage> --project <name>`: a production
   deployment, not yet on the domains, made from the staged `.vercel/output` only.
5. It reads the deployment URL from the CLI's output, plain or JSON.
6. It runs `public-check smoke <url>`, which POSTs a known match and an unindexed address and compares the answers
   with the local index. It also checks that the page names this commit, that a GET check gets 405, and that a bad
   address gets a 400 that does not repeat it.
7. It runs `vercel promote <url> --yes`, then, with `--domain`, `vercel domains add <domain> <project>`.

Every variable is quoted. The domain must be a lower-case host name: labels of letters, digits and inner hyphens, a
top-level label that starts with a letter (so never an IP address), at most 253 characters, and not a Vercel name.

## 7. The daily refresh

The refresh is the same command without `--domain`. Here is an example launchd agent for 04:15 every day. It is not
installed for you. Save it as `~/Library/LaunchAgents/eth.blastradius.public-check.plist` with mode 600, since it
holds the bypass secret. Load it with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/eth.blastradius.public-check.plist`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>eth.blastradius.public-check</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>/Users/YOU/blast-radius/scripts/public-check-deploy.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>VERCEL_PROJECT</key><string>blast-radius-check</string>
    <key>VERCEL_AUTOMATION_BYPASS_SECRET</key><string>…</string>
  </dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>4</integer><key>Minute</key><integer>15</integer></dict>
  <key>StandardOutPath</key><string>/Users/YOU/Library/Logs/blast-radius-public-check.log</string>
  <key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/blast-radius-public-check.log</string>
</dict>
</plist>
```

The log holds the step lines, the commit, the deployment URL and the smoke test's check names, never an address.

**What the agent needs:**

- **Tools on PATH.** A launchd agent does not read your shell profile, so `PATH` must reach `node` (24), `vercel` and
  `git`. Alternatively, set `NODE`, `VERCEL` and `GIT` to their full paths, for example when Node comes from nvm.
- **A Vercel login.** The CLI login from `vercel login` works, because the agent runs as you. Otherwise set
  `VERCEL_TOKEN` in the agent's environment.
- **Disk space.** The copy of the database needs about 1 GB free in `TMPDIR` (or `/tmp`) while it runs. It is deleted
  at the end.

**How long it takes.** A run takes under a minute: about 11 s to build and seconds to stage, plus Vercel's upload and
promotion. Hobby allows 100 deployments a day. A missed day only ages the snapshot. The page shows its age and the age
of its newest contract read, and warns when either passes 7 days. A stalled ingest stops the run at step 2 with a
non-zero exit, and the live deployment keeps its snapshot, so the agent's log is where that shows first.

**Noticing a missed refresh.** For this project's own site, `.github/workflows/www-freshness.yml` loads the page and
sends one check every morning. It fails when the snapshot is more than 25 hours old or the site does not answer, and
GitHub then notifies the account (see the file's header for who and when).

**Housekeeping.** Each deployment is about 2.4 MB, so old ones cost almost nothing to keep. You can delete them in the
dashboard.

## 8. Verifying that it keeps no record

**In the code:**

- **Read the server.** `src/features/public-check/server/` is about 900 lines of TypeScript in six files, plus the
  page's script and styles.
- **Run its tests.** `node --test test/public-check-*.test.ts` covers:
  - Imports and calls (`test/public-check-server.test.ts`): every server file imports only `node:` builtins and its
    siblings, and none of them logs, writes a file, reads the environment or calls out. The function's files meet
    the stricter check of section 5, and the test shows it refusing the simple ways round it.
  - No output on any path (same file, in a process of its own):
    - every route, including the refusals;
    - an internal error, raw malformed HTTP, a body cut off, and a body that never finishes;
    - console, stdout and stderr stay empty, no file is written, nothing escapes the handler, and no answer repeats
      the address or an IP.
  - Refusals: GET checks, wrong content types, oversize bodies and bad addresses are refused without echoing the
    input.
  - The page (`test/public-check-page.test.ts`): its script is run in a fake DOM whose location, history, storage
    and cookies are traps. It sends the address only in the body of one POST to `/api/check`, and touches nothing
    else.
- **Check the build.** The staged function is that same code, types stripped. `public-check verify <dir>` re-checks a
  staged directory, and `test/public-check-stage.test.ts` checks the stage.

**In the hosting account:**

- **Logs.** Logs, then filter Request Path `/api/check`. Each request shows only method, path, status, host, user
  agent, region and timings, and no log line. The function prints nothing, so a line there would be a bug.
- **Analytics and observability.** Analytics and Speed Insights are off. Observability Plus is off for this
  project, or the project is excluded from it (it is on by default on Pro teams created or upgraded since 3 April
  2026): the project's Observability menu offers Include Project in Plus (or Billing, Observability Plus, Manage
  projects lists it off; that list shows only the team's top projects by usage). Hobby has no Observability Plus.
  Logs then offers at most one day.
- **Drains and variables.** Settings, Drains has none. Settings, Environment Variables has none.
- **Plan.** On Hobby, runtime logs are kept for an hour and firewall traffic for 24 hours; on Pro, a day and 24 hours,
  or 30 days with Observability Plus.
- **The deployment.** Deployments, then the deployment, then Source shows only the staged files: `.vercel/output`, 11
  files.

## 9. Try it locally

```sh
node src/cli.ts public-check build --out /tmp/pc --commit "$(git rev-parse HEAD)"   # reads the app's database (a copy);
                                                                                   # add --allow-stale for old data
node src/cli.ts public-check serve --data /tmp/pc/public-check-index.json --port 8993
curl -s -X POST http://127.0.0.1:8993/api/check -H 'content-type: application/json' \
  --data '{"address":"0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511"}'
node src/cli.ts public-check stage --data /tmp/pc/public-check-index.json --out /tmp/pc-stage
```

That address is the CRV/ETH Curve pool, a `vyper-2023` direct match on Ethereum. The standalone server
`node src/features/public-check/server/serve.ts --data <file> --port <n>` loads nothing but the server folder.

To dry-run the whole deploy without Vercel, use the stand-ins in `test/fixtures/public-check/fakebin`. The stand-in
`vercel deploy` serves the staged directory on a loopback port; the stand-in `git` answers from `FAKE_GIT_*`:

```sh
PATH="$PWD/test/fixtures/public-check/fakebin:$PATH" FAKE_VERCEL_STATE=/tmp/fv FAKE_VERCEL_LOG=/tmp/fv/calls.log \
  FAKE_GIT_COMMIT="$(git rev-parse HEAD)" VERCEL_PROJECT=blast-radius-check sh scripts/public-check-deploy.sh
```

Then stop the emulator: `kill $(cat /tmp/fv/pids)`.

## 10. Vercel facts, with their sources

All of these were fetched on 28 November 2026.

**What Vercel records for a function request, by default**

- **Request log fields.** Runtime logs record each request with these fields:
  - Request Method, Request Path, Time, Status Code and Host;
  - Request User Agent, Search Params and Region;
  - Firewall and cache state;
  - function metadata;
  - the function's own output, as "Log Messages".

  The "Logs from your browser" filter matches "your IP address and User Agent", so the client's IP is kept with each
  request ([runtime logs](https://vercel.com/docs/logs/runtime)). A drain's record of a request has `proxy.clientIp`,
  `proxy.path` "with query parameters", user agent, referer and status, plus the `message` the function printed
  ([log drains reference](https://vercel.com/docs/drains/reference/logs)).
- **No bodies.** Neither page lists a request or response body. A body is recorded only if the function prints it,
  and this one prints nothing. Since the address is only in the body, it is never in the log. A hand-made
  `GET /api/check?address=…` would put the address in Search Params, which is why there is no GET form of the check
  and the page never sends one.
- **Retention.** Runtime logs are kept for 1 hour on Hobby, 1 day on Pro, 3 days on Enterprise, and 30 days with
  Observability Plus ([runtime logs](https://vercel.com/docs/logs/runtime); [limits](https://vercel.com/docs/limits)).
  Observability Plus is on by default for Pro teams created or upgraded since 3 April 2026, and applies to every
  project of the team unless one is excluded
  ([Observability Plus](https://vercel.com/docs/observability/observability-plus)).
- **Firewall traffic.** The firewall reports requests by client IP, JA4 fingerprint, AS, user agent, path, rule, host,
  bot, country and action. "The activity window is the last 24 hours, which every team plan retains", and
  "Observability Plus extends that retention to 30 days" ([`vercel firewall`](https://vercel.com/docs/cli/firewall)).
- **IP addresses for Vercel's own use.** Hiding IP addresses from the dashboard does not stop their collection: "For
  business purposes, such as DDoS mitigation, Vercel will still collect IP addresses"
  ([Monitoring](https://vercel.com/docs/query/monitoring)). The page says so.
- **Errors.** With Fluid compute, which is on by default for new projects, an uncaught exception or unhandled
  rejection is logged ([Fluid compute](https://vercel.com/docs/fluid-compute)). That is why the handler never lets one
  out. The same page says instances share global state, so the in-memory limit is per instance.
- **Observability.** It is on every plan at no cost, and tracks CDN requests and function invocations
  ([Observability](https://vercel.com/docs/observability)).

**What would record more, and must stay off**

- **Web Analytics** (page views; enabling it adds routes, and a script on the page collects;
  [quickstart](https://vercel.com/docs/analytics/quickstart)).
- **Speed Insights** (web vitals, with the same kind of script;
  [quickstart](https://vercel.com/docs/speed-insights/quickstart)).
- **Observability Plus** (Pro and Enterprise: 30 days of runtime logs and firewall traffic, per-path data; on by
  default for Pro teams created or upgraded since 3 April 2026;
  [Observability Plus](https://vercel.com/docs/observability/observability-plus)).
- **Drains** of logs, traces, analytics or speed insights. They are available on Pro and Enterprise, and send copies
  elsewhere: logs include the client IP ([Drains](https://vercel.com/docs/drains)).

The CLI can turn Web Analytics and Observability Plus off for one project: `vercel project web-analytics disable
<name>` and `vercel project observability disable <name>`. Both ask for confirmation; `--yes` skips it, with `--scope
<team>` for a team's project ([`vercel project`](https://vercel.com/docs/cli/project)).

**The WAF rate-limit rule**

- **Plans.** It is on all plans. Hobby gets 1 rate-limit rule, within its 3 custom rules, and 1,000,000 allowed
  requests.
- **Settings.** Fixed window from 10 s to 10 minutes; key IP or JA4 digest; actions 429, Log, Deny or Challenge;
  counters per region ([rate limiting](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting)).
- **Cost.** "WAF deny, challenge, or rate-limit mitigated traffic does not incur CDN Requests or Fast Data Transfer"
  ([WAF usage and pricing](https://vercel.com/docs/vercel-firewall/vercel-waf/usage-and-pricing)).

**Client IP**

Vercel overwrites `X-Forwarded-For` with "the public IP address of the client" and does not forward external IPs
([request headers](https://vercel.com/docs/headers/request-headers)).

**Hobby or Pro**

- **Hobby's clause.** The terms, section 4: "You shall only use the Services under a Hobby plan for your personal or
  non-commercial use." ([terms](https://vercel.com/legal/terms)).
- **The definition.** Neither the fair use guidelines nor the terms, as fetched, define commercial or non-commercial
  use ([fair use guidelines](https://vercel.com/docs/limits/fair-use-guidelines); [terms](https://vercel.com/legal/terms)).
  Ask Vercel support in writing whether a grant-funded public service may run on Hobby, or choose Pro.
- **What Hobby includes.** Hobby is free: 1,000,000 function invocations, 4 CPU-hours of Active CPU, 360 GB-hours of
  memory and 1,000,000 CDN requests a month. A limit exceeded usually means waiting 30 days; runtime logs are kept for
  1 hour; no Drains ([Hobby](https://vercel.com/docs/plans/hobby)).
- **What Pro costs.** $20 a month, including $20 of usage credit ([Pro](https://vercel.com/docs/plans/pro-plan)). At a
  few microseconds of CPU per check, this function fits in either plan's allowance; the 1,000,000 invocations a month
  are Hobby's real limit.

**Deploying a prebuilt directory**

- **What is uploaded.** `vercel deploy --prebuilt` uploads and deploys "the results of a previous vc build execution
  located in the .vercel/output directory" ([`vercel deploy`](https://vercel.com/docs/cli/deploy)). With `vercel
  build`, that is a deployment "created without sharing the Vercel Project's source code"
  ([`vercel build`](https://vercel.com/docs/cli/build)). The Build Output API says you may create `.vercel/output`
  yourself ([Build Output API](https://vercel.com/docs/build-output-api)).
- **The staged directory.** It holds nothing else anyway: the stand-in CLI refuses a directory with anything else in
  it.
- **Output.** `--prod --skip-domain` makes a production deployment without assigning the domains, and
  [`vercel promote`](https://vercel.com/docs/cli/promote) assigns them later. stdout is the deployment URL, or a JSON
  document "with the --json option or in non-interactive mode" ([`vercel deploy`](https://vercel.com/docs/cli/deploy)).
  Its `deployment.url` is read from Vercel's CLI source
  ([deploy/index.ts](https://raw.githubusercontent.com/vercel/vercel/main/packages/cli/src/commands/deploy/index.ts)).
- **Upload limits.** The CLI upload limit is 100 MB on Hobby and 1 GB on Pro ([limits](https://vercel.com/docs/limits));
  this upload is about 2.4 MB.
- **Linking.** The project is chosen by `--project`, by `VERCEL_ORG_ID` with `VERCEL_PROJECT_ID`, or by
  `.vercel/project.json` from `vercel link`, in that order ([global options](https://vercel.com/docs/cli/global-options)).
  The script uses `--project`.

**Deployment protection**

Standard Protection "protects all domains except production domains", so a deployment's own URL needs the bypass.
The header is `x-vercel-protection-bypass`, available on all plans
([deployment protection](https://vercel.com/docs/deployment-protection);
[protection bypass](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation)).

**Custom domains**

- **CLI.** `vercel domains add <domain> <project>` ([`vercel domains`](https://vercel.com/docs/cli/domains)).
- **DNS.** An A record for an apex domain, or the project's CNAME for a subdomain. A TXT record proves access when
  another Vercel account uses the domain ([add a domain](https://vercel.com/docs/domains/working-with-domains/add-a-domain)).
- **Limits.** Hobby allows 50 domains per project.
