# search-ux: re-run, refine and compare searches

Responders work under time pressure. Once a bug is public they run the same signature again and again: at the block
before the first exploit, then now; with one more condition; on one more chain. search-ux makes that loop fast and
makes its output comparable:

- **Saved searches** keep a signature with a name, notes and a pin, and remember their last run. *Run now* runs one on
  the index as it is now and opens what changed since its last run.
- **Recent runs** lists every stored query result (the core's hash commitments), newest first.
- **Compare** shows exactly what changed between two runs, matched by (chain, address): which deployments are new,
  which are gone, whose value moved, and which lost at least 90% of it (patched, emptied or drained). That is the
  disclosure question "who still needs to be told?" and the post-mortem question "who was hit?".
- **Suggestions** complete the search form from the index itself (features, inherited contracts, library files and
  versions, compilers, contract names), with how many contracts carry each value.
- **Query help** documents every query field (core and registered conditions) with examples you can run.
- **Keyboard**: `/` focuses the form, `g s|i|r|v|h` jump between pages, `j`/`k` move a row cursor, `o`/Enter open,
  `x` selects, `?` lists everything, Escape closes.

Files: `src/features/search-ux/` (index.ts registers everything; query.ts, store.ts, compare.ts, suggest.ts,
fields.ts), `web/features/search-ux.js` (+ `search-ux.css`, `search-ux/`), `test/search-ux*.test.ts`.

## HTTP API

Every route is under `/api/search-ux/`, documented with `describe`, `summary` and JSON Schemas (`params`, `query`,
`body`, `response`), and rate-limited per client (when the core's limits are on). POST/PATCH/DELETE are write routes:
they need `BLAST_ADMIN_TOKEN` when one is set. Running a search is not a route of this feature: the web app posts the
query to the core's `POST /api/query`, so the core's checks, rate limits and cost limits apply to it.

| Method and path | What | Limit/min |
|---|---|---|
| `GET /api/search-ux/saved` | `{saved: [...], pending}`, pinned first, then most recently updated (at most 1,000) | 240 |
| `POST /api/search-ux/saved` | create: `{name, query, notes?, pinned?, lastRunId?}` → 201 `{saved}` | 60 |
| `GET /api/search-ux/saved/<id>` | one saved search with its last run | 240 |
| `PATCH /api/search-ux/saved/<id>` | change any of `name, query, notes, pinned, lastRunId` | 120 |
| `DELETE /api/search-ux/saved/<id>` | delete (its runs stay: they are commitments) | 60 |
| `GET /api/search-ux/runs?limit=&before=&sameAs=` | recent runs, newest first; `limit` 1-200 (default 50); `before` = the last id of the previous page; `sameAs` = only runs of the same search as that run. `{runs, next, pending}` | 240 |
| `GET /api/search-ux/runs/<id>` | one run's metadata (no rows) and `prevId`: `{run, pending}` | 240 |
| `GET /api/search-ux/compare?a=&b=` | the diff of run `a` (before) and run `b` (after), see below | 30 |
| `GET /api/search-ux/compare.csv?a=&b=` | the full diff as CSV (attachment, streamed): every row, whatever `limit` says | 30 |
| `GET /api/search-ux/suggest?field=&prefix=&chain=&limit=` | autocomplete values with counts | 600 |
| `GET /api/search-ux/fields` | query help: fields, conditions, syntax, examples | 120 |

A saved search: `{id, name, query, notes, pinned, createdAt, updatedAt, lastRunId, lastRunAt, summary, queryKey,
lastRun}`. A run: `{id, createdAt, version, label, chains, blocks, block, counts {sourceMatches, deployments,
withValue, returned}, totalUsd, rowCount, listHash, summary, query, queryKey, partial, prevId}`. `pending` is the
number of stored runs the run index has not read yet (see Storage): 0 in steady state; after an install or an upgrade
it counts down while the background indexer works, and meanwhile older runs, a `prevId` among them, or a saved
search's `lastRun` details (its `lastRunId` stays) may be missing.

Saved queries are cleaned strictly (see Design decisions) and must pass the core `validateQuery`; `sourceRegex` and
`nameRegex` are capped at the lengths `POST /api/query` accepts (`REGEX_LIMITS` from `src/query/regex.ts`: 300 and
200), so every saved search can be run from the web app.

**Compare** parameters: `minUsd` (default 1000) and `minPct` (default 10): a row in both lists counts as *changed*
when its value moved by at least that many dollars and that percentage of the larger value; `minRank` (default 0,
off): or when it moved that many places; `drainPct` (default 90) and `drainMinUsd` (default 1000): *drained* rows
are rows in both lists worth at least `drainMinUsd` in A that lost at least `drainPct`% by B; `limit` (default 500,
max 5000) rows per list in the JSON answer. The answer: `{a, b (run metadata + truncated), thresholds, counts {a, b,
added, removed, changed, unchanged, common, drained, drainEligible, valuedOnlyInA, valuedOnlyInB}, totals {aUsd, bUsd,
deltaUsd, addedUsd, removedUsd, commonLostUsd, commonGainedUsd, drainedUsd, valuedOnlyInBUsd, valuedOnlyInAUsd,
aRunUsd, bRunUsd}, coverage {a, b}, added, removed, changed, drained, valuedOnlyInB, valuedOnlyInA, more, notes}`.
Counts and totals always cover every row, and every row's difference is in exactly one of the totals (so A − removed −
lost + gained + added − valued only in A + valued only in B = B); `more.<list>` says a list was cut at `limit`. Each
diff row: `{chainId, address, name, a {rank, usd, match} | null, b | null, deltaUsd, deltaPct, deltaRank}`. `notes`
explain what can distort a diff: a list cut at its row limit, two different searches (and what differs: blocks only,
chains, or the signature), chains only one side searched, a partial list, A newer than B, a run that was not fully
valued (below), and two runs valued under different rules (the core's value at risk was held + issued, and is now the
larger of the two: a pool or wrapper that holds and issues value then differs with nothing changed on chain; the rule
is read from each stored row's `heldUsd`, `tokenUsd` and `totalUsd`).

**Valuation coverage.** A run may leave values out: a bounded valuation adapter (the valuation feature's holdings
lookups, paced to Blockscout) looks at the most valuable addresses first and leaves the rest for a later run; an
adapter can time out or fail; a price source may not answer for a contract's own supply. The first run after an
upgrade then lists a $46M gauge at $0. `coverage.a` / `coverage.b` say what each stored run says about it: `settled`
(the core's `QueryResult.settled`; null for older runs), `notes` (its warnings that say values were left out: an
adapter that skipped addresses, timed out or failed this time, an own-supply price, an unanswered read), `marked` (rows
marked `extras.valuation.incomplete`, or by the core's `valueIncomplete`: a read, price or cap it could not get),
`unavailable` (when the run names any: the core's `QueryResult.unavailable`, adapters that cannot run on a chain at all
as configured, such as holdings on a chain no Blockscout route reaches) and `incomplete`. An adapter that cannot run on
a chain lacks the same part in every run there, so it is **no gap between two runs that both name it** (a result not
`settled` for that reason alone is complete as far as it can be); named by one run only, on a chain the other valued, it
is one for every row of that run on that chain (the other run valued what this one could not), and the notes say so.
When one run was not fully valued:

- on a chain both runs valued at the **same block**, nothing changed on chain between them: **no row is ever drained
  there**, and a row either run did not value fully (its mark, or any row of an older run that only says it left values
  out) whose value moved past the change thresholds is listed under **valuedOnlyInB** when B has more and
  **valuedOnlyInA** when A has more, whether or not the other run marked it too (two runs that both left the same row
  out still disagree only on what each managed to value), not as changed; so is a row only one list holds when the
  other list was cut at its row limit and matched as many deployments (it was below that cut because it was not valued
  there);
- the notes say which run was not fully valued and why (its first such warning), and, at the same block, how many rows
  and how much value were put apart; at different blocks, that rows the incomplete run did not value can show as
  gaining value, or fail to show as drained, for that reason alone. Run that search again (a search at a fixed block
  keeps its block) to value them.

The CSV has one line per added, removed and changed row, per drained row whose move stayed under the "changed"
thresholds, and per row valued only in B or only in A (`change` = `valued-only-in-b` / `valued-only-in-a`; columns
`change, chain, address, name, a_rank, b_rank, rank_delta, a_usd, b_usd, delta_usd, delta_pct, drained, a_match,
b_match`), for lists of any length (a CLI or `runQuery` list can hold more than 5,000 rows). It is computed before the
answer starts (a bad id is still a 400, an unknown run a 404) and streamed in chunks. The `#` footer has both list
hashes, the thresholds, the unchanged count and `rows written: added N, removed N, changed N, drained below the change
thresholds N, valued only in B N, valued only in A N`, so a reader can check nothing is missing. Cells follow the core export's rule (formulas
neutralised, also after leading spaces); amounts stay numbers.

**Suggest** fields: `features` (code features, `inherits:` entries excluded), `inherits` (contract names in
inheritance trees), `libraries` (packages, counted in contracts), `libFiles` (library files, with the versions and
packages seen), `compiler` (versions, with the language), `names` (contract names). `prefix` at most 120 characters;
matching is case-insensitive: values that start with the prefix first, then values with a word that starts with it
(after `: / - _ . @` or a space, or at a capital: `nonre` finds `vy:nonreentrant`, `Multicall` finds
`utils/Multicall.sol`, `upgradeable` finds `ERC2771ContextUpgradeable`), each group by count. `chain` (id or name)
limits to one chain. `limit` 1-50 (default 10).

## CLI

```
search-ux saved list [--json]
search-ux saved add <name> (--query '<json>' | --preset <id> | --from-run <commitment id>) [--notes T] [--pin] [--json]
search-ux saved rm <id|name>
search-ux saved run <id|name> [--allow-partial] [--json]   run it now and record the run (prints the compare command)
search-ux runs [--limit N] [--before ID] [--same-as ID] [--json]
search-ux compare <a> <b> [--min-usd N] [--min-pct P] [--min-rank R] [--drain-pct P] [--drain-min-usd N] [--limit N] [--json|--csv]
search-ux suggest <features|inherits|libraries|libFiles|compiler|names> [prefix] [--chain C] [--limit N] [--json]
search-ux fields [--json]
```

`saved list|add|run` and `runs` index every stored run before they answer (the CLI is its own process, so nobody
waits on it); with more than 200 to read they say so on stderr, once. `compare --csv` prints every row. Every line the
CLI prints goes through one helper: on a terminal, every control, zero-width and bidi character is blanked (`termText`;
a contract name with ESC, OSC or BEL sequences, C1 controls or U+202E cannot set the window title, clear the screen,
erase or forge rows, or reorder a line); piped to a file or another program, the CSV and JSON are written byte-exact.
Table cells use `termLine`; JSON is printed through `termJson` (those characters escaped, lossless).

## Web

- **Saved** (`#/search-ux-saved`, nav "Saved"): pin (★), rename and notes inline, delete with an inline confirm, last
  run with value and a link to every run of the same search. On a phone the table scrolls sideways and the Search
  column keeps at least 14rem (it was squeezed to a few characters a line). *Run now* posts the saved query to `POST /api/query`
  (busy state on the button), then opens the comparison of the new run with the saved search's last run, or with the
  previous stored run of the same search; a search's first run gets a toast and its row shows the new run.
  *Open in search* opens the search view with the query loaded into its form, to refine it: a load-only link (the
  core's `searchHref(query, { run: false })`, `#/search?q=…&run=0`), so nothing runs and nothing is valued until the
  run button is pressed (a tab that already shows that very result shows it). A saved search can take minutes to
  value: opening a saved 733-row search when this link still ran it took 306 s of valuations. *Run now* runs it.
- **Runs** (`#/search-ux-runs[?sameAs=<id>]`, nav "Runs"): pick two (checkbox or `x`) and *Compare* (older → newer);
  per row *vs previous* (the previous run of the same search), *Run again* (runs that search now and compares the new
  list with that run), *Open in search* (load-only), *Save*, CSV, *same search*; *Load more*. While stored runs are still being
  indexed a note says how many, with *Refresh*.
- **Compare** (`#/search-ux-compare/<a>/<b>[?minUsd=&minPct=&minRank=]`): both runs side by side (each with CSV, *Run
  again* and *Open in search*, and a "not fully valued" badge on a run that left values out), summary cards (value
  change, lost ≥ 90%, new, gone, changed, and "valued in one run only" when there are such rows), the notes, a value
  waterfall (A total, minus rows gone and value lost, plus value gained and new rows, then what only one run valued,
  hatched, B total), the thresholds form, tables for drained / new / gone / changed / valued only in B / valued only
  in A rows with chain badges and drawer links (first 100, *Show all*; the page loads at most 1,000 per list and says
  so), *Download the diff (CSV)* (every row), *Swap A and B*.
- Buttons that start work (*Run now*, *Run again*, *Load more*, *Refresh*, the Save dialog's *Save*) stay focusable
  while it runs (`busy` and `aria-disabled`, a second press ignored): a disabled button would drop keyboard focus to the
  page.
- **Query help** (`#/search-ux-help`): every field grouped (signature, same code, where/when, the list), registered
  conditions with their declared fields, range syntax, example cards (*Run in search*: an example runs at once in the
  search view; *Copy JSON*), keys.
- **Results toolbar**: *Save search* (a dialog: name, notes, pin; the run becomes its last run; when the dialog closes,
  by Save, Cancel, ✕ or Escape, focus goes back to the button: the toolbar keeps it disabled while the dialog is up, so
  the dialog alone would drop focus on the page body) and *What changed since last run* (opens the comparison with the
  previous run of the same search; while older runs are still being indexed it says so instead of calling this the
  first run).
- **Search form**: autocomplete on the compiler range (the version under the caret, after any operator), the feature
  box (replaces its datalist), the inherits box (the alternative under the caret, per line), library files, and the
  name regex (a picked name is inserted as `^<escaped name>$`; no suggestions once the value is a real pattern). It is
  an ARIA combobox: ArrowDown opens/moves, ArrowUp, Home/End, Enter picks, Escape closes; counts are shown, and the
  number of suggestions is announced. Feature labels come from the core's `codeFeatures()`. A line of links under the
  form leads to help, saved searches, runs and the keys.
- **Keyboard shortcuts** (`keyDecision` in `search-ux/logic.js`, tested under Node): never while typing in a field;
  never with Ctrl, Alt or Meta (AltGr, which some layouts need for `/` or `?`, is not a modifier here); Shift refuses
  letters only, so `/` typed with Shift (German, Swiss, Nordic, Spanish, Italian, French layouts) works; Caps Lock
  does not matter; nothing while any modal is up (a `<dialog>` of any module, such as the Save dialog, or the contract
  drawer) or focus is inside a dialog, so nothing acts on the inert page behind it; nothing while suggestions show.
  While the `?` list is open only `?` (close) acts; the dialog handles Escape and Tab. The row cursor works on the
  search results and on every search-ux table; each move is announced through an `aria-live` region ("Row 6 of 100:
  Vyper_contract (exploited, no contact) 0xd8b7…6ddf, $51.7M": the badges are read apart from the name, which the
  results table writes without a space between them). A row the cursor moves to is scrolled out from under sticky
  headers (the app's header, besides the core's `scroll-padding-top`, which `scrollIntoView` already honours).

## Storage and services

Migrations `180-search-ux-saved`, `181-search-ux-runs`, `182-search-ux-runs-partial` (idempotent DDL).

- `search_ux_saved(id, name, query, query_key, notes, pinned, created_at, updated_at, last_run_id, last_run_at)`;
  indexes: `search_ux_saved_name` (unique, `COLLATE NOCASE`: names are unique ignoring case), `search_ux_saved_order`
  (pinned, updated_at, id: the listing), `search_ux_saved_key` (query_key: linking runs).
- `search_ux_runs` (WITHOUT ROWID): one small row per commitment (id, created_at, version, label, chains, blocks,
  counts, total_usd, row_count, list_hash, query, query_key, summary, partial); indexes `search_ux_runs_created`
  (created_at, id: newest-first paging) and `search_ux_runs_key` (query_key, created_at, id: runs of one search,
  previous run).

`search_ux_runs` is a derived cache of the core `commitments` table, so listing runs never parses the stored results
(up to several MB each). Reading one stored result costs a brotli decompression and a JSON parse (about 10 ms for a
5,000-row list), and after an install, or after migration 182 emptied the cache, every stored result needs it. So:

- **Reads are bounded.** Every read (saved searches, runs, one run, compare) first drops runs whose commitment the
  core deleted (an anti-join over primary keys), then reads new commitments **newest first** for at most 50 ms (at
  least one per call, so every call makes progress), and answers with `pending`. The runs a user just made are always
  the first read. A saved-search listing may spend up to another 50 ms on its last runs.
- **The background indexer** (`registerService` `search-ux:runs-index`, started by the server only) catches up in
  40 ms slices with 20 ms pauses, so other requests are served in between. It runs at server start and whenever a read
  leaves work behind; when idle it holds no timer. `GET /api/features` lists it under `services`.
- **A run asked for by id** (compare, `GET /runs/<id>`, `lastRunId`, `before`, `sameAs`) is read on demand if it is
  stored but not indexed yet.
- **The CLI** reads everything before answering (above).
- Each new run is linked to the saved searches with the same search key if it is newer than their last run (newer
  wins, whatever order runs are read in). A saved search loses its link only when its commitment is gone from the
  core table, never because the run is not indexed yet.

## Design decisions

- **Search identity.** `queryKey` hashes what makes two queries the same search: the signature (language, compiler
  with normalised spacing, features and inherits alternatives sorted, libraries, regexes, same-code example, every
  registered condition field), the chains (sorted) and each chain's block, plus list-changing options that differ
  from the core defaults (`includeProxies: false`, `value: false`, `tokenSelf: false`, `minUsd`). Labels and row
  limits are left out. So the form's minimal query, the server's sanitized copy (with defaults filled in), a v1
  commitment's query (no chains) and a CLI run share one key, and "the previous run of this search" works across them.
- **Strict cleaning of saved queries.** A saved search is replayed later, so `cleanQuery` rejects wrong types,
  unknown fields (`feature` instead of `features`), bad chains and oversized lists with a 400 instead of silently
  dropping them (a dropped condition would widen the search), and keeps regexes within the HTTP limits. Registered
  conditions' declared fields go through their `sanitize()`; request options (`allowPartial`) are accepted and never
  stored. The core `validateQuery` must pass.
- **Run now posts the query itself.** The search view shows the result it already holds when a link opens the same
  query again in the same tab (whatever its age), so a link cannot re-run a search. *Run now* and *Run again* post to
  `POST /api/query` and go straight to the comparison; *Open in search* only loads it into the search form. A same-code
  example that is not indexed yet (404) or a partial list (422) get a message pointing to the search form, which has
  its own flows for both.
- **Keyed by (chain, address)**: the same address on two chains is two deployments; v1 rows (no `chainId`) are
  Ethereum.
- **Thresholds**: a value move must clear both an absolute and a relative bar, so dust moves on tiny contracts and
  1% wobbles on large pools do not flood "changed". Rank moves alone are off by default (every change above shifts
  ranks). "Drained" is reported separately, because it is the disclosure signal.
- **Suggestions in memory**: one GROUP BY per (field, chain), cached for 60 s and capped at 50,000 values (most common
  first); when the cap cut values off, a LIKE-escaped prefix query fills in rarer ones. Warm lookups are a scan of a
  small array, so no new index on core tables is needed.
- **Autocomplete attaches by delegation** (focusin/input/keydown on the document), so inputs the search view
  re-renders (library rows) are covered without re-wiring. It reads the `data-suggest` / `data-suggest-kind`
  attributes the core search form declares (ARCHITECTURE, "Autocomplete hook"; feature inputs can use them too), and
  falls back to the core form's input names on a core without them.
- **View ids are namespaced** (`search-ux-saved`, `search-ux-runs`, `search-ux-compare`, `search-ux-help`) per the web
  module rules, so the compare page is `#/search-ux-compare/<a>/<b>`.
- **Untrusted text everywhere**: names, labels, notes and queries are escaped (html templates from `web/lib.js`),
  links built with `searchHref` / `contractHref`, CSV formulas neutralised, terminal control characters stripped in
  the CLI, SQL always parameterised (the LIKE prefix escaped with `ESCAPE '\'`).

## Limits

- Compare only sees what each stored list holds: a list cut at its row limit (default 500) drops its lowest rows, and
  they show as added/removed. The answer's notes and each side's `truncated` say so; re-run with `limit: 5000`.
- Different searches can be compared, but differences then come from the query too (the notes say what differs).
  Runs valued under different core rules are flagged, not re-based: run the older search again to compare like with
  like (a search at a fixed block gets the same block).
- A run that was not fully valued is not re-valued by the comparison: at the same block its gaps are put apart
  ("valued only in"), at another block they are only noted. An older run that does not mark its rows is classified by
  the direction of each move.
- *Open in search* shows the search view's result for that query if the tab already holds one (the core's behaviour),
  else it only fills the form; the help page's *Run in search* runs an example at once; *Run now* / *Run again* always
  run.
- Right after an install or an upgrade, Recent runs fills in over a few seconds (about 3 s for 300 stored 5,000-row
  results on a laptop); `pending` and a note on the page say so.
- Saved searches are server-wide (no per-user ownership); at most 1,000.
- Suggestions can be up to 60 s behind the index.

## How to test

```
npx tsc --noEmit -p .
node --disable-warning=ExperimentalWarning --test test/search-ux*.test.ts
```

- `test/search-ux.test.ts`: query cleaning (regex caps equal `REGEX_LIMITS`), identity, saved searches, the run index
  for v1/v2/v3 and compressed commitments, bounded indexing (newest first, `pending`, on-demand reads, links kept,
  slice timing), compare and CSV (every row past 5,000, footer counts, the core cell rule), the value-rule note,
  valuation coverage (two runs at one block, the first not fully valued: the gauge and the row below the cut are
  "valued only in B", nothing changed or drained, the totals still add up, both directions; rows marked
  `extras.valuation.incomplete` and `settled: false`; another block only noted; an adapter that cannot run on a chain,
  no gap when both runs name it and one against the run that valued the chain without it, while one that failed this
  time is a gap either way), suggestions including LIKE escaping,
  help (the delegatecall example against OpenZeppelin, thirdweb and Multicall helpers).
- `test/search-ux-http.test.ts`: every route, errors, admin token, rate limits, `pending`, the streamed CSV, the
  background indexer working through 80 compressed results in slices without reads while the event loop keeps
  turning, and the CLI in a child process.
- `test/search-ux-web.test.ts`: the browser helpers (token editing, regex escaping, shortcut sequences, `keyDecision`
  with modals, shifted punctuation, AltGr and Caps Lock, the waterfall with its coverage steps, row labels with
  badges) and static checks of the web files (no search link promises a run, the row cursor's reveal, the Save
  search focus return, the Search column's minimum width).

Live checks (a copy of the full index, 24.5k contracts, real RPC and DefiLlama, no Etherscan calls):

- The Vyper preset (vyper, `0.2.15 || 0.2.16 || 0.3.0`, `vy:nonreentrant-shared-key`, limit 5000) at block
  17,802,130 vs at latest (26,495,230), under the core's current value rule: $912.6M → $107.9M over the same 607
  deployments; 166 changed, 441 unchanged; 130 of the 156 rows worth at least $1k lost at least 90% ($663.5M; 62 of
  them were worth at least $1M, 102 at least $100k), all four pools drained on 2023-07-30 among them (CRV/ETH #7
  $46.5M → $57k, alETH/ETH #16 $15.8M → $0, pETH/ETH #20 $11.5M → $8.7k, msETH/ETH #63 $1.6M → $0). Under the old
  rule (held + issued) the same pair gave $965.1M → $120.5M and 129 rows.
- A 9,754-row Solidity list compared with a 5-row one: the CSV has all 9,754 added rows; the JSON answer is cut at
  5,000 with `more.added`.
- 311 stored results (300 of them 5,000-row lists) with an empty run index: the first read answered in 88 ms with
  `pending: 293`; the background indexer finished in 3.4 s; health checks meanwhile waited at most 98 ms (median
  2 ms). The CLI read all of them once in 2.2 s.
- Valuation coverage (2026-11-26, the same copy, never valued by the valuation feature yet): the Vyper preset at block
  17,802,130 run four times. The first run (holdings "did not get to 325 of 607 addresses", `settled: false`, 325 rows
  marked) listed $947.1M with the alETH+ETH gauge `0x12dc…5342` at $0, #270; the fourth (`settled: true`) $1.04B with
  the gauge at $46.1M, #9. Compared: 0 changed, 0 new, 0 drained, 18 rows "Valued only in B" (+$89.9M, the gauge
  first), 589 unchanged, the notes saying A was not fully valued and that nothing changed on chain at that block; the
  page shows the "not fully valued" badge on A, the sixth summary card and the hatched waterfall step.
- Browser (1024 × 768, then 375 px): *Save search* by keyboard, then Escape, and then a name and Enter: focus is back on
  the button both times; `j` 31 times then `k` from a row scrolled under the header: row 30 lands at y = 66, below the
  58 px header (also with the page's `scroll-padding-top` forced to 0); the cursor announces "Row 31 of 100:
  Vyper_contract (no contact) 0x5c07…5f43, $7.4M"; at 375 px the Saved table's Search column is 224 px (a row 149 px
  tall) and the Runs table's 309 px (rows 193 px), with no horizontal page scroll.
- Browser: *Run now* twice on a saved `latest` search stored two new runs and opened each comparison; *Run again*
  from Recent runs and from a compare side card; inside the Save dialog `g s`, `g i`, `g r`, `j`, `k`, `x`, `o` did
  nothing; Shift+7 `/` and AltGr `/` focused the search form; light and dark themes; no console messages.
