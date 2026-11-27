# ops: open dataset, API description, doctor, backup, container and CI

**What it is.** The operations side of Blast Radius as a public good:

1. **CC0 dataset exports** of the index (the public part of it), with checksums, a manifest and the CC0 legal code.
2. **OpenAPI 3.1** for every route the server has right now (core and features), generated from the live registry.
3. **An API and data page** in the web app (`#/api`): the endpoints, exports, and the doctor.
4. **A doctor** that says whether an install can do its job (keys, RPC per chain, data sources, SQLite, disk, jobs).
5. **A backup** command that writes a consistent, checked copy of the database.
6. **A container and CI**: Dockerfile, `.dockerignore`, `docker-compose.yml`, `.github/workflows/ci.yml`.

**Why it matters for disclosure.** TheDAO Security Fund asks for open public goods. A dependency map is only useful
to the ecosystem if others can take it, check it and build on it: the export makes the index a dataset anyone may
reuse without asking (CC0), with sha256 checksums so a copy can be verified; the OpenAPI document lets other tools
(dashboards, disclosure bots, the fund's own reviewers) call an instance without reading its code; the doctor,
backup, container and CI make an instance easy to run, keep and audit. None of it ever publishes what must stay
private during a disclosure: stored query results, jobs, sessions and every feature's tables (cases) stay out, and
the query-derived parts of the index (valuations, addresses added by hand) are left out unless asked for by name and
are never served without a token.

## Dataset export

An export is a directory `<BLAST_DATA_DIR>/exports/<UTC timestamp>-<8 hex>/` (for example
`20261125T120000Z-0123abcd`), written by the job `ops:export`, `POST /api/ops/exports`, or `ops export`:

| File | Contents |
|---|---|
| `contracts.<fmt>.gz` | every indexed address: chain, address, status, verified, name, language, compiler (normalised and raw), optimizer, EVM version, license, sources_hash, file_count, code_hash, code_size, proxy_kind, implementation, is_factory, security_contact, and (schema 3) where its verified source came from: `source_origin` (`etherscan` or `sourcify`), `source_match` (Sourcify's `exact_match` or `match`) and `source_check` (`sourcify-pending`, `etherscan-error`, or empty). Two copies of the same code can differ in `sources_hash` across origins (Etherscan keeps a file's CRLF line endings, Sourcify serves LF) |
| `features.<fmt>.gz` | code features per address (`vy:nonreentrant-shared-key`, `sol:delegatecall`, `factory`, ...) |
| `files.<fmt>.gz` | verified source files per address: path, sha256 of the content, library, library file, library version (never the source text) |
| `deployments.<fmt>.gz` | factory -> child, with the block |
| `valuations.<fmt>.gz` | **only when named** (opt-in): value held at a block: block, held_usd, token_usd, assets (top assets) |
| `manifest.json` | dataset id, `schema_version` (3: the source columns of `contracts` were added after the earlier ones), `generated_at`, generator name and version (package.json), license, format, CSV dialect (with the formula rule), snapshot flag, filter (chains, tables, `include_manual`), `sensitive` (the query-derived parts it holds), per-chain coverage (rows per table, verified, by language, and `features_by_prefix`: addresses with at least one feature of each kind, `vy`, `sol`, `code`, ...), `background` (scheduled work that had work left, below), every table with rows, bytes, sha256 and column docs, the other files with bytes and sha256, what is excluded and what is opt-in |
| `SHA256SUMS` | sha256 of every other file, `sha256sum -c SHA256SUMS` format |
| `LICENSE` | the full CC0 1.0 Universal legal code |
| `README.md` | what the dataset is, the license, how to verify and load it, a completeness section (feature kinds per chain, and unfinished background work when there was some), the untrusted-text warning, a privacy section (what it holds, what is opt-in), every column |

Formats: `jsonl` (default; exact values; one JSON object per line, keys in column order, `null` for missing
values, `assets` as a JSON array) or `csv` (RFC 4180: header row, CRLF record separators, fields quoted when they
contain a quote, comma, CR or LF or start/end with whitespace, quotes doubled; an empty field is NULL and `""` is an
empty string; `assets` is JSON text; spreadsheet-safe text, below). Every data file is gzip-compressed.

**What is never exported.** The export reads five tables, each with a fixed column list (a column added to the
index later is never exported by accident):

- source text (the `blobs` table): only file paths and content hashes;
- operational columns of `contracts`: `discovered_via` (which can hold private discovery tags), `discovered_at`,
  `fetched_at`, `priority`, `error`, `hint_balance_wei`;
- `kv`, `jobs`, `sessions`, `cursors`, `replays`, `schema_migrations`, `valuation_extras` (adapter caches);
- `commitments` (stored query results);
- every table a feature adds (disclosure cases are embargoed data);
- in valuations, when they are included: `computed_at` and `block_ts`. This does **not** keep a valuation undated:
  its block dates it (a query at `latest` valued its list at the head block of that moment), which is why the
  table is opt-in, below.

**Query-derived data is opt-in, and never public.** Two parts of the index are traces of what this instance was
asked, not of what generic discovery found. Both are left out of an export unless asked for by name, and an export
that holds either is marked in `manifest.sensitive` and is never served without a token (even with
`BLAST_OPS_PUBLIC_EXPORTS=1`, below):

- **valuations** (`"valuations"`): a by-product of the queries this instance answered. The set of addresses valued at
  one block is the list a query returned (the snapshot this was checked on has 2,401 valuations at block 17802130,
  the Vyper preset's block), and a `latest` block dates the query. Name the table to include it (`tables`,
  `--table ...,valuations`, the unchecked box on the data page).
- **addresses added by hand** (`"manual-addresses"`): `POST /api/index` (which the same-code flow uses for an
  example that is not indexed yet) tags an address `on-demand`, and `discover addresses` tags it `manual` or the
  operator's tag. An address is withheld, with every row about it (features, files, valuations, and deployments that
  name it as factory or child), when its discovery tags include such a tag and none of the generic ones
  (`blockscout:<language>`, `sourcify` (Sourcify's listing), `factory-child`, `replay-*`). `implementation` is neutral: alone it means the address was
  found as the implementation of an indexed proxy (exported); next to a hand-added tag it means that proxy was
  hand-added too (withheld). Tags are matched whole and case-sensitively in SQL (`GLOB` on the space-padded list),
  so the filter streams with the export. `includeManual: true` (`--include-manual`, a box on the page) exports them.
  The operator's log line and the job result say how many were left out; the manifest does not count them.

**Completeness.** Some rows are derived in the background: `code:*` features come from the bytecode analysis, which
covers every indexed address only once its schedule has caught up (after an upgrade that takes a while). An export of
a half-analyzed index would carry `code:*` rows for part of it, and a missing row would then mean "not analyzed yet" as
often as "not present". So the manifest counts, per chain, the addresses that carry each kind of feature
(`features_by_prefix`), and records every schedule whose newest run said it left work (`background`: schedule, job,
`remaining`, its note, as of when; the convention is under Doctor, below); the README says so in a "Completeness"
section, and the operator's log line too. Export again once the doctor reports no unfinished background work.

**Design.**

- *One snapshot.* Rows are read through a read-only connection of the export's own, inside one read transaction:
  in WAL mode every file describes the same moment while the server keeps indexing, and the shared connection that
  other jobs write through is never part of the export's transaction. (A database not in WAL mode is read without a
  transaction, so writers are never blocked; the manifest then says `"consistent": false`.)
- *Streaming, memory-bounded.* `StatementSync.iterate()` yields one row at a time; lines are batched into 64 KiB
  chunks and written through gzip with backpressure (the writer waits for `drain`); sha256 and size are computed on
  the compressed bytes as they reach the disk. The event loop gets a turn every 2,000 rows, so the server stays
  responsive (a test checks timers keep firing during an export).
- *Atomic.* Files are written into a hidden `.tmp-<id>` directory that is renamed into place only once everything,
  including the manifest and SHA256SUMS, is written. A listed export is always complete; a cancelled or failed one
  leaves nothing behind (temp directories older than a day are swept).
- *Spreadsheet-safe CSV, exact JSONL.* CSV is what people double-click into a spreadsheet, and names, paths and
  contacts are attacker-controlled, so a CSV text cell that would begin with `=`, `+`, `-` or `@` (after optional
  whitespace), a TAB or a CR gets a leading `'`: the repo's own CSV rule (`csvCell` in `src/query/engine.ts`,
  ARCHITECTURE section 9; a test checks both agree). Numbers are never touched. The manifest records it
  (`csv.formula_prefix`, `csv.formula_rule`) and the README says how to undo it. On the live index it changes 5,810
  cells, nearly all library paths such as `@openzeppelin/contracts/...` (which a spreadsheet would also try to run);
  JSONL keeps every value exactly as indexed.
- *No local paths in errors.* A failed job's error is stored and shown to API users (`GET /api/jobs/<id>`, the data
  page), so the export rewrites fs errors before they leave it: the data directory reads `<data dir>` (for example
  `export failed: EEXIST: file already exists, mkdir '<data dir>/exports'`), any other quoted absolute path
  `'<path>'`, and the errno code is kept. The CLI keeps the real paths: the operator ran it.
- *Deterministic.* The same data gives byte-identical data files (sorted by primary key).

## Routes

| Method and path | What | Auth | Rate limit |
|---|---|---|---|
| `GET /api/ops/openapi.json` | the OpenAPI 3.1 document of this server | API token | 30/min |
| `GET /api/ops/exports` | exports (newest first, at most 100; each with `sensitive` and `publishable`), recent `ops:export` jobs, formats, tables (with `default`), `defaultTables`, `optIn`, license, `publicDownloads`, `viewer` (`anonymous`, `canStart`) | API token (public with `BLAST_OPS_PUBLIC_EXPORTS=1`) | |
| `POST /api/ops/exports` | start an export: `{"format": "jsonl" \| "csv", "chains"?: [ids or names], "tables"?: [names], "includeManual"?: true}`; 202 with the job, 200 when the same export is already queued or running | admin (write) | 6/min |
| `GET /api/ops/exports/<id>` | one export: files, rows, bytes, sha256, `sensitive` | API token (public with the flag, for publishable exports) | |
| `DELETE /api/ops/exports/<id>` | delete one export directory | admin (write) | |
| `GET /api/ops/exports/<id>/<file>` | download one file; `<file>` must match the allow-list in the route itself and be listed by that export's manifest | API token (public with the flag, for publishable exports) | 60/min |
| `POST /api/ops/doctor` `{"etherscan"?: true}` | run the doctor and answer its report; `etherscan: true` also spends one Etherscan call on the key | admin (write) | 6/min |

`<id>` is `\d{8}T\d{6}Z-[0-9a-f]{8}`; the file allow-list is
`(contracts|features|files|deployments|valuations).(jsonl|csv).gz`, `manifest.json`, `SHA256SUMS`, `LICENSE`,
`README.md`. The export directory and the file must be real (no symlinks), and the file must be named by the
manifest. Downloads answer `Content-Type` (`application/gzip`, `application/json`, `text/markdown`, `text/plain`),
`Content-Disposition: attachment; filename="blast-radius-<id>-<file>"`, `Content-Length` and the core security
headers. They stream through the core's `ctx.stream`; a core without it gets the file read into memory and sent
with `ctx.send` (up to 64 MiB, else 503 with a hint), so the security headers are never bypassed.

**`BLAST_OPS_PUBLIC_EXPORTS=1`** marks the listing, one-export and download routes `public` (token-free even when
`BLAST_API_TOKEN` is set) for an instance that publishes its dataset. Starting and deleting exports, the doctor and
the OpenAPI document keep their tokens, and anonymous visitors of the listing do not see job details. Anonymous
visitors only ever get **publishable** exports: one whose manifest lists a query-derived part, or that predates
schema 2 (it does not say), is left out of their listing and answers 404 to them (the same as a missing export),
files included; with a token it is all there.

*The page for anonymous visitors.* The app loads feature modules from `GET /api/web-modules`, which the core serves
without a token (it only names files under `web/features/`, public static files anyway), so a visitor without a token
loads `ops.js` too: opening `#/api`, they land on the Data tab, with an "Open dataset" card, the publishable exports and
their download links, no form and no Delete. Scripts use the API: `GET /api/ops/exports`, then
`GET /api/ops/exports/<id>/<file>`.

## Job

`ops:export` (params schema registered as `paramsSchema`): `format` (`jsonl` default, case-insensitive), `chains`
(ids or names, deduplicated and sorted; leave out for every chain), `tables` (any of the five; the default is
contracts, features, files and deployments: valuations only when named), `includeManual` (boolean; default false).
Unknown params, tables (`kv`, `commitments`, ...) or chains, or a non-boolean `includeManual`, are a 400. Params are
normalised before the dedupe key (the default table set, named or not, becomes no `tables`; `includeManual: false`
is dropped), so the same export asked twice is one job. The job checks its abort signal every 2,000 rows, reports
progress (`done/total` rows, `<table> n/m`), logs one line per file (and how many hand-added addresses were left
out), and returns `{id, format, rows: {table: n}, bytes, files, sensitive, manualLeftOut, ms}` (no server paths;
a failure's error has none either).

## Commands (group "Operations")

| Command | Options |
|---|---|
| `ops export` | `--chain C` (repeat or comma list; default every chain), `--format jsonl\|csv`, `--table T` (repeat or comma list; default contracts, features, files, deployments; valuations only when named), `--include-manual` (addresses added by hand), `--out DIR` (a new or empty directory; default `<data dir>/exports/<id>/`) |
| `ops openapi` | `--out FILE` (write instead of printing), `--check` (validate the structure; exit 1 and list problems) |
| `ops doctor` | `--etherscan` (spend one Etherscan call to check the key), `--json` |
| `ops backup <file>` | none: `VACUUM INTO` a new file, then print size, sha256, integrity and the contracts count |

`ops export` runs in the CLI process (no job row) and prints every file with rows, size and sha256, how many
hand-added addresses were left out, and whether the export holds query-derived data. Its errors keep real paths.

## OpenAPI 3.1

`buildOpenApi()` walks `routes()`:

- **Path templates from the route regex.** The regex is parsed (a small subset: literal path text, capture groups,
  optional groups, literal alternatives) and expanded into concrete templates. `^\/api\/contract\/(?:([A-Za-z0-9-]{1,24})\/)?(0x[0-9a-fA-F]{40})(\/file)?$`
  becomes four paths (`/api/contract/{address}`, `.../{address}/file`, `.../{chain}/{address}`,
  `.../{chain}/{address}/file`); `(\.csv|\.json)?` becomes `.csv` and `.json` variants. Each parameter's
  `schema.pattern` is its capture group, so the document is as strict as the route. Named groups
  (`(?<exportId>...)`) name parameters; otherwise names come from the path (`address`, `chainId`/`chain` before an
  address, `<singular segment>Id`). The core stores feature routes wrapped in a namespace guard
  (`^(?=\/api\/<feature>(?:\/|$))(?:...)$`); the guard is removed first. A regex outside the subset (lookarounds,
  repeated groups, wildcards outside a capture) is listed under `x-blast-unmapped-routes` with its pattern; every
  operation also carries `x-blast-pattern`, `x-blast-owner` and `x-blast-write`.
- **Metadata.** The route's `summary` (else `describe`), `params` (array schema: one item per capture group, mapped
  by the group's index), `query` (object schema: one query parameter per property), `body`, `response` (its
  `contentMediaType`, when set, is the answer's media type instead of `application/json`: the bytecode disassembly's
  `text/plain`, search-ux's `text/csv`; its `x-headers`, `{name: {description, enum?}}`, become the answer's header
  objects and are left out of the schema) and `public` are used when present. The core endpoints and this feature's
  have hand-written docs and schemas:
  `Query` (with every registered condition's declared fields, marked `x-blast-condition`), `QueryRequest`,
  `QueryResult` (with `partial`), `ResultRow` (`extras` lists every enricher), `Commitment` (`listHash` over
  `{version, query, chains, blocks, generatedAt, list, partial}`, version 3), `StoredCommitment`, `Job`,
  `JobRequest` (`params` is `anyOf` the `JobParams.<type>` schemas jobs declare), `JobType` (with `paramsSchema`),
  `Chain`, `Stats`, `Contract` (with `valuation`/`valuationAt` as `StoredValuation`, and the `?block=` query
  parameter), `FeaturesListing` (features with `dependsOn`, conditions with `help` and `fields`, `codeFeatures`,
  `services`, `routes` as `RouteInfo`), `ExportList`, `ExportSummary`, `DoctorReport` and others.
- **Checked against the server.** `test/ops-openapi-live.test.ts` runs a query, an export and every documented GET
  on a test server, and walks each answer against its documented schema: a field the document does not list, a
  value of another type or outside an enum, or a missing required field fails the test. It caught the core's new
  per-chain `byStatus` and `proxies` the day they landed; keep it green when the core's answers change.
- **Auth.** Security schemes `bearerAuth` (API token), `adminBearerAuth` (admin token), `cookieAuth`
  (`blast_session`, from `POST /login`). Public routes have `security: []`; writes (`write ?? method !== 'GET'`,
  as the core decides) take the admin scheme and document 403; rate-limited routes carry
  `x-blast-rate-limit` and a 429 with `Retry-After`. `x-blast-server` says whether the answering server needs
  tokens.
- **Validation.** `validateOpenApi()` checks the structure without an external validator: version `3.1.x`, info,
  path keys and identical-template clashes, methods, unique operationIds, path parameters against templates
  (required, declared, used), parameter shape and patterns, responses and their codes, request bodies, declared
  tags and security schemes, and that every `$ref` resolves. `ops openapi --check` and the tests use it.

## Web: `#/api` (nav "API")

- **Endpoints**: operations grouped by tag (core first, then each feature) with method badges and public / admin /
  rate-limit badges. Opening one renders (on first open) its description, auth, rate limit, owner and pattern,
  a parameters table (with patterns and examples), the request body and response schemas as trees (`$ref`s
  resolved, cycles cut, repeated success schemas folded), and a curl example with a Copy button. Curl examples use
  `$BLAST_API_TOKEN` (and `$BLAST_ADMIN_TOKEN` for write routes when the server has an admin token): placeholders
  only, the page never sees a token. A filter box (all words must match: path, method, summary, feature, parameter
  names) updates a shareable `#/api?q=` and the per-group counts; Escape clears it. Escape inside an open endpoint
  closes it and returns focus to its summary. "Download openapi.json" and "Expand all" are in the toolbar.
- **Data exports** (`#/api/data`): format, chains (from the chain list, with indexed counts), tables (the server's
  default set checked; valuations unchecked, marked opt-in, with the reason) and "Addresses added by hand"
  (unchecked); "Start export" sends `tables` only when they differ from the default set and `includeManual` only
  when checked, then follows the job (status badge, progress bar sized through the CSSOM, rows done, Cancel; the
  panel is built once and updated in place so focus survives polling); the exports list shows each export's time,
  format, chains, size, schema and version, a "not public" badge with what it holds when it holds query-derived
  data, and every file with rows, size, sha256 (with copy) and a download link; Delete takes two presses (armed
  until focus leaves the button or 10 s). After a delete, focus moves to the export that took its place (the next
  one, else the previous one), else to the "Exports" heading, and a polite live region announces it. Viewers who
  may not start exports (`viewer.canStart` false: an API-token reader, or an anonymous visitor of a public instance)
  get an explanation instead of the form, and no Delete. The CC0 note and verification hint are below the list.
- **Listeners are scoped to a render.** `#ops-panel` outlives every tab render, so each render adds its panel and
  form listeners with an `AbortSignal` that `stopAll()` aborts on the next tab or when the view is left. (Without it,
  switching tabs stacked the listeners: one click armed and confirmed a delete at once, "Expand all" opened and
  closed every endpoint.) `test/ops-web.test.ts` fails if a panel listener is added without the signal.
- **Doctor** (`#/api/doctor`): "Run checks" (optionally with the Etherscan call) posts to the doctor and shows the verdict
  and every check. The report is not a live region (a screen reader would read every row): the verdict is said once,
  through a status line of its own ("No check failed: 0 failed, 1 warnings, 17 ok."), and the report is `aria-busy`
  while it runs. The tab's description names every check the doctor runs (Sourcify: the client's state, breaker,
  daily budgets, User-Agent contact; the data directory; …): `test/ops-web.test.ts` fails when a check is added to the
  doctor without it.

Tabs follow the WAI-ARIA tabs pattern (arrow keys, Home, End) and use `replaceRoute`, so they do not add history
entries. Buttons that start work (*Run checks*, *Start export*, *Cancel*, *Delete*) stay focusable while it runs
(`busy` and `aria-disabled`, presses ignored meanwhile): a disabled button would drop keyboard focus to the page. A visitor without a token on a server that needs one (the app could not load `GET /api/features`) starts on
the Data tab when opening `#/api`. Everything from the API is escaped by `html```; download links are built only from ids and file names that
match the same strict patterns as the server. `web/features/ops.css` uses only the design tokens of `style.css`
(light and dark) and has no inline styles. View id `api` (the URL the brief asked for); every other id is `ops-*`.

## Doctor

| Check | ok / warn / fail |
|---|---|
| `node` | fail when `process.versions.node` does not satisfy `engines.node` in package.json |
| `env` | which keys and tokens are set, as counts only (never values); fail exactly when `serve` would refuse to start: `HOST` is not loopback and `BLAST_API_TOKEN` is not set (unless `BLAST_ALLOW_PUBLIC=1`, then warn: anyone who can reach the port can use it, so set a token instead; the server answers only to loopback names, IP addresses, its `HOST` and `BLAST_ALLOWED_HOSTS`, which keeps DNS-rebinding pages out but not other machines or containers), or `HOST` is not loopback and the API or admin token is shorter than 32 characters; fail without any Ethereum RPC; warn without an Etherscan key, for a token under 32 characters on a loopback bind (as the core does), or the same API and admin token; warn while `BLAST_SAFE_FETCH_ALLOW_PRIVATE` is set (the core honours it only under the test runner: anywhere else it is ignored, outbound fetches still refuse loopback, LAN and cloud metadata addresses, and a server says so when it starts; remove it, and for webhooks to a local receiver use their own switch, `BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1`) and while `BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1` is (webhooks may target private addresses and plain http). The loopback rule (127.0.0.0/8, `::1` also written out, `::ffff:127.x`, `localhost`, `*.localhost`) and the 32-character minimum mirror `isLoopbackHost` and `MIN_PUBLIC_TOKEN` in the server, and the tests pin both to the core's (and check that `startServer` refuses the same configurations) |
| `sqlite` | `PRAGMA quick_check` in a worker thread on a read-only connection (the server's event loop stays free; 120 s deadline); size, journal mode (warn if not WAL), SQLite version |
| `migrations` | fail when a registered migration is not applied (a failed feature migration); lists applied ids from features not loaded now |
| `wal` | warn above 512 MiB |
| `disk` | free space for the database and the data directory: fail under 256 MiB, warn under 2 GiB |
| `data-dir` | fail when the data directory is not writable |
| `jobs` | warn for jobs left queued/running with no heartbeat for over 60 s (their process is gone), or running for over 12 h |
| `background` | scheduled work that is not finished: for every registered schedule, the newest finished jobs of its type; warn when the newest successful run said it left work (`remaining` > 0 in its result, with its `remainingNote`: "bytecode:pending: 18,468 left after its last run (11 min ago): indexed contracts not checked yet: their code:* features are not written yet …"), or the newest run failed (a run the server stop interrupted is not a failure); a failed run does not hide the backlog the last complete run reported: both are said ("… left after its last complete run (11 min ago) …; its newest run failed 2 min ago: …"); ok otherwise, skip without schedules |
| `features` | fail when a feature failed to load |
| `<feature>:<name>` | the checks loaded features register (`registerHealthCheck`, `src/core/registry.ts`; docs/ARCHITECTURE.md section 4), right after the local checks, in registration order: the status, detail and data each answers (the detail redacted, one line, at most 1,000 characters; the strings in its data redacted); fail when it throws, rejects, answers no known status or does not answer within the per-check time limit. Ops imports none of them. Today: `bytecode:disassembler` ("Disassembler", the bytecode feature): ok when the pinned wjmelements/evm build (or `BLAST_EVM_BIN`) answers its probe, skip when none is built (the TypeScript port disassembles), warn when one is set or built but does not answer, or is of another commit (docs/features/bytecode.md) |
| `rpc:<chain>` | one batch (`eth_chainId`, `eth_blockNumber`) plus one archive probe (Multicall3's code just after its deployment block, as a single call: Infura's batch endpoint was seen dropping historical items on some L2s); fail on a wrong chain id, fail on errors when the chain has indexed contracts (warn otherwise), warn without archive state; skip without an RPC |
| `etherscan` | only with `--etherscan` / `{"etherscan": true}`: one `proxy eth_blockNumber` call with no retries |
| `blockscout:<chain>` | `/api/v2/stats` through the core's Blockscout client, on the route it takes for the chain right now (the keyless instance, or the PRO API with `BLOCKSCOUT_API_KEY`; about 20 credits a PRO call); ok with the host and route; skip when no route reaches the chain (its public instance challenges API clients and there is no key) or the key's plan lacks it ("Blockscout's free plan no longer includes Base (since 1 Oct 2026; it needs Builder, Business or Pro)"), with no request once the client knows, and with what to do instead: on a chain Sourcify serves, "list it keylessly with: discover sourcify --chain base" (or queue known addresses with `discover addresses`); warn on a refused key, credits used up or a rate limit; fail on an outage (5xx, network, timeout) |
| `blockscout` | the client after those checks (`blockscoutStatus()`, in `data`): the route per chain ("plan not confirmed" on Base and Polygon until PRO has answered for them), plan refusals learned, PRO's pace and last `x-ratelimit-limit`, the credits estimate (`x-credits-remaining`, approximate) against `BLAST_BLOCKSCOUT_CREDIT_RESERVE`, background work's PRO credits this hour against `BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR`, and the endpoints a rate limit holds right now; warn when PRO is off (a refused key), the credits are under the reserve or used up, or background work spent its hourly budget |
| `defillama` | one current price (ETH) |
| `sourcify` | the Sourcify client's own check (`sourcifyCheck` in `src/sources/sourcify.ts`), from its state only, never a request: skip when `BLAST_SOURCIFY=off`, fail for an unusable `BLAST_SOURCIFY_URL`, warn while its breaker pauses calls, when the daily lookup cap, its 90% background part or its interactive allowance is used up, when the daily listing budget is used up, or when the User-Agent names no contact (`BLAST_SOURCIFY_CONTACT`); the detail gives the base URL, lookups today against the cap, the pace and the User-Agent |

Network checks and the registered checks run in parallel with a 15 s deadline each (`timeoutMs`). Every error text
goes through `redact()`; `data` holds counts and measurements only, never secrets or paths. The CLI exits 1 when a
check fails, a registered one included.

**Why a POST.** The checks spend RPC, Blockscout (PRO API credits, where the PRO API is the route) and DefiLlama calls
(and, when asked, one Etherscan call). A GET could
be fired by any page the operator visits (an `<img>`, a no-cors fetch) on a server with no tokens, where everyone is the
admin and rate limits are off; the core refuses cross-site POSTs (and `GET /api/ops/doctor` answers 405).

**The background-work convention.** The doctor and the export read unfinished work generically, from the core's own
records, without knowing any feature: a job whose run leaves work for a later run returns `remaining` (a count, 0 when
done) in its result, and may add `remainingNote` (a few words on what is left and what it affects). The doctor looks at
the newest job of every registered schedule's type that said so, finished or cancelled (a run cut short still says
what it left; `src/features/ops/background.ts`). A feature that knows its backlog before or between runs (at server
start, before any run finished; after a run that failed or was interrupted) also keeps it in kv under
`remaining:<schedule id>` = `{remaining, remainingNote?, at}`: the newer of the two counts, and the doctor words it as
"counted N min ago, before any run finished" when no run has. The bytecode feature's `bytecode:backfill` returns both
(the backlog on every chain after the run; also when it found another run holding its lease) and keeps the live count
(at the catch-up service's start and after every run, failed and cancelled ones included), so its `bytecode:pending`
schedule shows up here while indexed contracts are not checked yet, right after an upgrade too
(`test/ops-bytecode.test.ts` runs the two features together). That count is the bytecode feature's own *not checked
yet* (`coverage.pending`), which is not its *not analyzed yet* (`coverage.unanalyzed`, code never analyzed): see
"Two counts, two meanings" in `docs/features/bytecode.md`. A schedule with neither says nothing about what is left:
the doctor lists it as "has not run yet".

## Backup

`ops backup <file>` creates the target with `O_EXCL` and mode 0600 first (an existing file or symlink is never
overwritten or followed; a backup holds everything, commitments, jobs, sessions and feature tables included), then
runs `VACUUM INTO ?` (a consistent, compact copy even while the server writes), opens the copy read-only for
`PRAGMA quick_check` and a contracts count, and prints the size and sha256. It refuses to write onto the live
database and exits 1 when the copy fails its check.

## Container and CI

- `Dockerfile`: `node:24-slim`; `npm ci --omit=dev --ignore-scripts` (layer cached on `package*.json`); copies only
  `src/ web/ bin/ docs/ package*.json`; app files stay root-owned and read-only to the app; runs as the image's
  unprivileged `node` user; `BLAST_DATA_DIR=/data` (a volume owned by `node`), `BLAST_DB=/data/blast.sqlite`,
  `HOST=0.0.0.0`, `PORT=8787`, `EXPOSE 8787`; `HEALTHCHECK` with Node's own `fetch` on `/api/health` (no curl in
  the slim image); exec-form `CMD` so `serve` receives SIGTERM and marks its jobs interrupted. The comment explains
  pinning the base image by digest for reproducible builds. A first stage, `evm`, builds the bytecode feature's
  disassembler (`scripts/build-evm.sh`: wjmelements/evm's `bin/evm` at its pinned commit, with build-essential,
  ca-certificates and git, which stay in that stage); the final stage adds, after its other layers, the binary
  (root-owned, 0755, `/usr/local/libexec/blast-radius/evm/bin/evm`), `BLAST_EVM_BIN` naming it, and the commit it was
  built from (`.blast-commit`, 0644, two directories up, where the app reads it) (docs/features/bytecode.md,
  "Disassembler: wjmelements/evm").
- **The token rule.** Inside the container the server listens on `0.0.0.0`, and the core refuses a non-loopback
  bind without `BLAST_API_TOKEN`: set it (32+ random characters; `openssl rand -hex 24`) in `.env`, plus
  `BLAST_ADMIN_TOKEN` for writes. `BLAST_ALLOW_PUBLIC=1` starts it without a token, so everything that can reach the
  port (other containers on the network, other machines if the port is not published on loopback only) can use it;
  the core then answers only to loopback names, IP addresses, its `HOST` and `BLAST_ALLOWED_HOSTS`, which keeps
  DNS-rebinding web pages out (list in `BLAST_ALLOWED_HOSTS` any other name you reach it by). The doctor warns about
  this mode; prefer the token.
- `.dockerignore`: an allow-list (`*`, then `!src !web !bin !docs !package.json !package-lock.json`, and
  `!scripts/build-evm.sh` for the evm stage), plus `**/.env*`, SQLite files and `vendor/` (a local build of the
  disassembler, for the host's OS): `.env`, `data/`, `wip/`, `.git` and `node_modules` never enter the build context.
- `docker-compose.yml`: `env_file: .env`, the named volume `blast-data:/data`, port published on the host's
  loopback only (`127.0.0.1:8787:8787`), `init: true`, `read_only: true` with a `/tmp` tmpfs, `cap_drop: [ALL]`,
  `no-new-privileges`, `restart: unless-stopped`.
- `.github/workflows/ci.yml`: on push and pull_request; `permissions: contents: read`; concurrency cancels
  superseded runs; `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1, `persist-credentials: false`)
  and `actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1` (v7.1.0), both resolved from their tags with
  `gh api` (lightweight tags pointing at those commits); Node 24 with the npm cache; `npm ci --ignore-scripts`,
  `npm run evm:build` (the native disassembler, so its tests run against the real tool), `npx tsc --noEmit -p .`,
  `npm test`. A second job builds the image (`docker build --pull`, never pushed) and smoke-tests it: without a token
  it must print the refusal; with a random token (masked) it must turn healthy through its own HEALTHCHECK, answer
  `/api/health`, refuse `/api/stats` without the token (401), answer it with the token, and not run as root; its
  disassembler must be root-owned with mode 755 and answer the probe, its `.blast-commit` must be the script's pin,
  and no compiler, make or git may be in it.

Docker is not installed on the machine this was written on: the Dockerfile, `.dockerignore` and compose file were
checked by reading (and the YAML files with a YAML parser), not by building. The CI's docker job is the first build.

## What ops reads from the core

Everything comes from the stable feature surface (ARCHITECTURE section 12: the registry, `openDb`/`stmt`/`now`, the
job functions, `chainIds`/`getChain`/`parseChains`, the shared `rpc` and `etherscan` clients, `config`/`redact`,
`log`) or from plain SQLite (the database file is `DatabaseSync.location()` of `openDb()`; applied migrations come
from the documented `schema_migrations` table). The few other facts it needs are read in one module,
`src/features/ops/platform.ts` (the repo root and data directory, loaded features, `fetchJson`, and the core's
`QUERY_LIMITS`, which the OpenAPI Query schema publishes so it never refuses a query the server takes), through
namespace imports (which cannot fail to link) with fallbacks, so a rename in
the core degrades one doctor check or one OpenAPI detail instead of disabling the feature (ARCHITECTURE section 12
lists all four, so the core keeps them stable):

| Fact | From | Fallback |
|---|---|---|
| repo root (package.json version and engines) | `ROOT`, `src/config.ts` | walk up from the feature folder to the `blast-radius` package.json |
| data directory (exports) | `DATA_DIR`, `src/config.ts` | `BLAST_DATA_DIR`, else `<root>/data` |
| loaded and failed features | `loadedFeatures()`, `src/core/features.ts` | the owners seen in the registry, and `disabledOwners()` |
| GET JSON from DefiLlama | `fetchJson()`, `src/util/async.ts` (the ops brief allows it for fixed hosts) | the same contract on `globalThis.fetch` |

Blockscout goes through the core's Blockscout client, `src/sources/blockscout.ts`, which is on the stable surface
(`blockscoutGet`, `blockscoutRoute`, `blockscoutStatus`, `blockscoutKeySet`, `BlockscoutError`): the doctor never
builds a Blockscout URL or reads the key.

`test/ops-platform.test.ts` pins that the core still provides each of them (a rename fails there, not in
production), that each fallback gives the core's answer, and that no ops module imports anything else outside the
stable surface. The server's loopback rule and token minimum are mirrored in the doctor and pinned by
`test/ops-doctor.test.ts`, which also checks the core's Host guard the `env` warning describes.

## Tables, migrations, conditions

None. Exports live on disk, described by their own `manifest.json`, so there is nothing to keep in sync; no KV keys.

## Limits

- Exports cover the five public tables; the source text itself is not exported (paths and hashes are, so files can
  be matched against Sourcify or a block explorer).
- Withholding addresses added by hand works from their discovery tags. It cannot see every trace of an
  investigation: a public clone that points at a withheld implementation still names it in its `implementation`
  column (that link is on chain anyway), and the children of a hand-added factory that a factory scan found are
  exported (the link to the factory is not). An instance that investigates unpublished bugs should publish exports
  from a separate public instance, or not at all.
- Without the core's `ctx.stream`, downloads over 64 MiB answer 503 (copy the files from the data directory or use
  `ops export --out`).
- Unfinished background work is seen only for schedules whose jobs report `remaining` (or whose feature keeps the live
  count in kv); a feature that keeps derived rows complete in the background should do both.
- The OpenAPI regex subset covers every core and staged feature route today; anything else is documented by its
  pattern under `x-blast-unmapped-routes`. Response schemas for feature routes come from their `response` metadata.
  The hand-written core schemas follow the core's answers; `test/ops-openapi-live.test.ts` fails when they drift.
- The doctor's network checks make one small request each (two per RPC chain); the Etherscan check spends one call
  and only runs when asked.

## How to test

```sh
npx tsc --noEmit -p .
node --disable-warning=ExperimentalWarning --test test/ops*.test.ts
```

- `test/ops-export.test.ts`: exports on a temp database seeded with hostile names (quotes, commas, LF, CRLF, a
  leading `=`, padding, empty string), secrets that must never appear (source text, stored results, kv, discovery
  tags, fetch errors, balance hints, a feature table) and addresses added by hand (`on-demand`, `manual`,
  `implementation on-demand`, a hand-added factory with a public child, and generic or listed ones that stay):
  row counts (everything but the withheld rows), sha256 and SHA256SUMS, gzip, exact columns, a strict RFC 4180
  reader (CRLF, quoting, NULL vs `""`), the CC0 text, README columns and privacy section; valuations and hand-added
  addresses only on request (no `block_ts`/`computed_at`, `sensitive` set); the CSV formula rule (the same cells
  as the core's `csvCell`, numbers and JSONL untouched); filters, param errors, streaming (timers keep firing),
  cancellation (nothing left), `--out`, path-free errors (a job that fails on the data directory stores
  `<data dir>`, the CLI keeps the path), the job (normalisation, canonical defaults, dedupe, result), listing,
  public-only filtering (schema-1 manifests are never public) and the download allow-list (symlinks, traversal),
  removal, encoders; feature kinds per chain, and a schedule that left work in the manifest, the README and the log.
- `test/ops-openapi.test.ts`: template conversion (variants, names, capture indexes, unsupported regexes, the
  namespace guard), the generated document (structure, every route present, tags, auth, rate limits, examples
  matching patterns, condition fields, enricher extras, job params), route metadata, the validator on broken
  documents, the CLI.
- `test/ops-openapi-live.test.ts`: every documented answer of a test server (the core's GET endpoints, a query
  result and its commitment, a contract with `?block=`, jobs, the ops routes, the doctor's POST) walked against its
  schema, and the walker itself on broken values. It caught the core's `settled` and `distinctUsd` and the stored
  valuation's `rules`, `price_sources` and `current` the day they landed.
- `test/ops-http.test.ts`: over HTTP: the OpenAPI route, an export from start to every download (types,
  disposition, length, security headers, sha256, HEAD), 404s for names off the allow-list and traversal attempts,
  delete, bad requests, the doctor (a POST: one Etherscan call only when asked, no secrets, bad bodies 400, a GET 405,
  cross-site and same-site POSTs 403 with nothing spent), API vs admin tokens and the `viewer` they get, the rate limit,
  and the download fallback without `ctx.stream`.
- `test/ops-public.test.ts`: `BLAST_OPS_PUBLIC_EXPORTS=1` opens the listing and downloads of publishable exports
  and nothing else; exports with valuations or hand-added addresses stay token-only (not listed, 404, files too).
- `test/ops-doctor.test.ts`: every check with mocked RPC, Blockscout, DefiLlama and Etherscan (wrong chain id, RPC
  errors on used and unused chains, no archive, failed archive probe, timeouts, stuck jobs, a public bind without
  a token), registered checks (one line per id, in order after the local checks; a throw, a rejection and an unknown
  status as fail lines while the other checks answer as before; a check that never answers stopped at the time limit;
  redaction; an id equal to the doctor's own listed apart), the public-bind rules against the core (`MIN_PUBLIC_TOKEN`, `isLoopbackHost` on 19 hosts, `startServer`
  refusing the configurations the doctor fails, and the Host guard of a token-less public bind), background work (a
  schedule whose newest run left work, an interrupted run, a failed one, control characters in a note), redaction,
  engines ranges, the CLI's output and exit code, backup (mode 0600, sha256, integrity, no overwrite, no symlink
  following, not onto itself) and the CLI's `ops backup` and `ops export` output.
- `test/ops-platform.test.ts`: the core facts `platform.ts` reads, its fallbacks, and that ops imports nothing else
  outside the stable surface.
- `test/ops-web.test.ts`: the browser module, statically: every panel and form listener carries the render's
  signal, CSP rules (no inline handlers or styles, no `innerHTML` writes, no eval, imports only `../lib.js`), the
  form's opt-in defaults and the focus handling after a delete.

## Live checks (2026-11-26, on a copy of the live index after the Vyper ingest)

- **Export, full copy (24,471 contracts), default set.** JSONL: 93,532 rows in 0.5 s (0.77 s wall), 3.3 MiB:
  contracts 24,471 (1.6 MiB), features 28,390 (240.7 KiB), files 20,823 (828.0 KiB), deployments 19,848
  (620.1 KiB); no valuations file. CSV: 93,532 rows in 0.3 s, 2.8 MiB. With `--table ...,valuations
  --include-manual`: 105,670 rows, valuations 12,138 (285.0 KiB, columns `chain_id, address, block, held_usd,
  token_usd, assets`), `sensitive: ["valuations", "manual-addresses"]`, and the CLI says it is never served without a
  token. For all three: every row count equals `SELECT COUNT(*)` and the manifest (this index has no hand-added
  addresses), `shasum -a 256 -c SHA256SUMS` OK, `gzip -t` OK, Python's strict `csv` and `json` parse every file with
  exactly the documented columns. CSV: 0 cells a spreadsheet would run, 5,810 neutralised (library paths starting
  with `@`); the contracts file is byte-identical to the earlier run (no contract text starts a formula).
- **OpenAPI with every staged feature loaded** (bytecode, cases, contacts, controls, ops, search-ux, valuation;
  watch had no index.ts yet): 66 paths, 80 operations (core 24, cases 19, search-ux 11, contacts 10, ops 7,
  bytecode 4, controls 3, valuation 2), 0 unmapped routes, structure valid; condition fields from bytecode and
  controls, extras from bytecode, contacts, controls and valuation; `QueryResult.partial` documented.
- **Doctor against the real services** (one Etherscan call): 0 failed, 0 warnings, 18 ok, 3 skipped (Blockscout's
  challenged instances), 1.5 s wall, exit 0; RPC on all five chains with the right chain id and archive state
  (Ethereum head 26,495,586 in 533 ms; the L2s 614-693 ms). With `HOST=0.0.0.0` and a 20-character token the env
  check fails ("BLAST_API_TOKEN is 20 characters; ... serve will refuse to start", exit 1) and `serve` refuses with
  the same reason; with `HOST=::ffff:127.0.0.1` it is a loopback bind and only warns.
- **Browser** (own tab, then closed): after Data, Endpoints, Data, one click on Delete only arms it (the export
  stays on the server); the confirming Enter deletes it and focus moves to the next export's Delete button (the
  previous one when the last was deleted, the "Exports" heading when none is left), announced in the live region;
  after a round trip "Expand all" opens 31 of 31 endpoints. The form starts with valuations and hand-added
  addresses unchecked; a default export from the page sent no tables (4 data files, publishable) and one with
  valuations checked shows "not public: holds valuations". Light and dark themes, 375 px without horizontal
  scroll, no console messages. With `BLAST_OPS_PUBLIC_EXPORTS=1` on a server with tokens (the core serves
  `GET /api/web-modules` without one), a visitor without a token opening `#/api` lands on the Data tab ("Open dataset", the
  one publishable export, downloads with a matching sha256, no form or Delete), and the export with valuations
  answers 404; the only console lines are the core shell's own 401s (`/api/chains`, `/api/features`, `/api/jobs`,
  `/api/stats`).
- **Backup** (2026-11-25): 52.9 MiB in 0.2 s, mode 0600, sha256 equal to `shasum -a 256`, quick_check ok, 24,471
  contracts; a second run refused to overwrite (exit 1).
- **Doctor as a POST, completeness** (2026-11-26, the same copy, a plain local server): the Doctor tab posts and shows
  the report ("No check failed: 0 failed, 3 warnings, 15 ok." said once through its status line; the warnings were
  Infura's "missing response" on three L2s at the time); `GET /api/ops/doctor` 405; a cross-site POST with
  `{"etherscan": true}` 403, nothing spent; with tokens, the API token's POST 403. A default export's manifest lists
  `features_by_prefix` for Ethereum (factory 368, inherits 250, sol 250, vy 5,302: no `code`, the bytecode analysis had
  not run on that copy) and `background: []`, and its README says it holds no `code:` features.
