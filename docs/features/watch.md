# watch: keep disclosure lists current and alert the responder

A disclosure does not end with the first list. Factories keep cloning vulnerable code, forks keep deploying it, and
money moves in and out of affected contracts. A list built on Monday is stale by Wednesday, and the deployment it
misses is the one an attacker finds. watch keeps the list current:

- **Watchlists** re-run a bug signature on a schedule (every 5 minutes to every 30 days, 6 hours by default), valued
  fresh at each chain's head and hash-committed like any search, and compare each list with the one before, by
  (chain, address).
- **Alerts** say what changed: `new-match` (a deployment running the watched code appeared), `value-up` /
  `value-down` (value at risk moved past a threshold), `value-unknown` (a row's value could not be measured two runs
  in a row: the RPC did not answer its balance or supply reads), `gone` (a contract left the list: patched, migrated
  or self-destructed), `discovery` (what incremental discovery found) and `error` (a run failed, or discovery could
  not list a chain). They land in an inbox and go to signed webhooks. Values are compared part by part (the core's
  valuation, each valuation adapter): a run asks again for the parts that did not answer, a drop alerts when the new
  value has every part the reference had, and a drop that stays uncertain only because an adapter did not answer is
  looked at again within 15 minutes and alerted anyway (`held: true`) if it is still there, so a part that does not
  answer can never hide a drain. A value without the core's own part was not measured at all: it is never alerted
  as a drop (an unanswered balance read is not a $0 balance).
- **Incremental discovery** finds deployments that appeared since the last look (newly verified contracts on
  Blockscout, or on Sourcify's keyless listing where Blockscout cannot reach the chain, and children of new and known
  factories), indexes them within an Etherscan budget, then runs the chain's watchlists, so a new clone of watched code
  becomes a `new-match` alert without a full re-ingest.
- **Webhooks** POST a watchlist's alerts as signed JSON (HMAC-SHA256 over the delivery id, a timestamp and the body),
  so a responder's pager, chat bot or ticket system hears about a new victim within minutes. A webhook only ever
  receives what its own watchlists produced: alerts about an embargoed finding never leak to a channel set up for
  another one.

Files: `src/features/watch/` (index.ts registers everything; logic.ts is pure logic; values.ts, store.ts, lists.ts,
run.ts, webhooks.ts, discovery.ts, routes.ts, commands.ts), `web/features/watch.js` (+ `watch.css`, `watch/logic.js`),
`test/watch.test.ts`, `test/watch-run.test.ts`, `test/watch-race.test.ts`, `test/watch-values.test.ts`,
`test/watch-http.test.ts`, `test/watch-cli.test.ts`, `test/watch-web.test.ts`, `test/watch-discovery.test.ts`.

## How a run works

Job `watch:run {watchId}` (or `watch run <id>` in the CLI):

1. **Lease.** The run takes a lease on the watchlist row (`running_since`, `running_by`) and refreshes it every 15 s
   while it runs. A second run of the same watchlist, from this process or another one (a CLI cron next to a server),
   is skipped while the lease is fresh; on top of that the job runner keeps one queued or running `watch:run` per
   watchlist (the job key is the watchlist id, whatever triggered it). So two runs of one watchlist never overlap.
   - A process that dies (a crash, a kill) stops refreshing: its lease expires after **2 minutes** and the next tick
     marks its run `interrupted`.
   - A run whose job is **aborted** gives the lease back at once (synchronously, while the database is still open):
     on `SIGTERM` the server aborts its jobs, the run is recorded `failed` (`interrupted: server stopped (SIGTERM)`) and
     the watchlist stays due, so it runs right after a restart. A **cancelled** run is recorded `cancelled`, stores
     nothing, and a due watchlist moves one interval on (the next tick would otherwise start the same run again).
2. **Query.** `runQuery` runs the stored query with the watch row limit (5,000 rows) and `allowPartial: true`, which
   stores a commitment (its id is the run's `commitmentId`). A run that would start more than
   `BLAST_WATCH_MAX_VALUATIONS` (default 20,000) fresh valuations is refused.
   - **Fresh values.** At `'latest'` the core reuses cached values up to 6 hours old, so an hourly watch would compare
     the same stale values for hours and miss a drain in between. When the previous run's block on a chain is older
     than the watch interval (by its block time), the run pins that chain to its head (minus 2 blocks, as the core
     takes for `'latest'`) and values the list fresh; `blocks` in the commitment record it. The same happens when the
     previous run held a drop (a confirmation run, below), whatever the interval. Otherwise (a manual run soon after a
     scheduled one, a run after discovery, a first run) the chain stays at `'latest'` and reuses the previous values.
     A head that cannot be read leaves the chain at `'latest'`.
   - **Settle passes.** At a fresh block, the valuation parts that are bounded or time-limited leave many values
     incomplete: with the valuation feature loaded, its holdings adapter looks up at most 200 addresses per query
     (about 2 s inline in the server, the rest in the background), its curve adapter and the core's own-supply price
     source have 30 s each, and the RPC may drop balance reads. Everything that answered is cached at that block,
     so the run takes the same query again **at the same blocks** (`runnableQuery(stored, result.blocks)`), which asks
     only for what is still missing: up to 3 more passes (`BLAST_WATCH_SETTLE_PASSES`, 0 to 5), each started within
     5 minutes of the first pass's end, stopping as soon as a pass completes nothing more. The last pass is the run's
     list and commitment (each pass is committed, as any query is); `summary.passes` says how many it took. A pass
     that fails leaves the run with the one before; a cancel between passes is a cancel.
3. **Read the watchlist again.** Rules, interval and baseline are read when the query returns, so an edit made while
   it ran applies to this run. The query **epoch** decides whether the run may store anything: changing the query
   bumps it, and a run of the old query that finishes afterwards is recorded `superseded` and stores nothing (no
   baseline, alerts or deliveries); the new query's first run sets its baseline.
4. **Which parts of each value answered** (`values.ts`). A value at risk is made of **parts**: the core's own
   valuation (`core`: balances of the native coin and the major tokens, and own supply × price) and one part per
   registered valuation adapter (by id, sorted; at most 30, beyond that they share one). A part answered for a row when
   it is complete at the run's block. Where that is read from, best first:
   - `QueryResult.settled` true: every part of every row answered.
   - **The core's marks**: `results[i].valueIncomplete` on each row whose own valuation is incomplete (a balance or
     supply read got no answer, an own-supply price or cap was unknown) and `QueryResult.unsettled`, the rows whose
     value is incomplete (present on every result of this core). A row's core part answered unless the row is marked,
     whether or not the query values own supply; a row the list does not name is complete, every part. A listed row's
     adapter parts are read from what the core stored at that block (an adapter's answer is stored only for addresses
     it did not skip, miss or fail on: a `valuation_extras` row); a listed row whose parts all look answered there (an
     answer stored meanwhile) has unknown parts, the core's included.
   - **Without the marks** (a result of an older core): what the core stored at that block. A core valuation is cached
     only when every read was answered and the own supply was priced, so the core part answered when the row's current
     `valuations` row at that block exists; an adapter's part when it has a `valuation_extras` row there. A query that
     does not value own supply (`tokenSelf: false`) caches no core valuation to tell by, so its core part never counts
     as answered then: an unanswered balance read must never pass for a measured $0.

   A row's value is complete when every part answered; an incomplete value can only be too low. An adapter that failed
   this time (`Valuation adapter <id> failed on <chain>: ...`: an HTTP 5xx, the network, a rate limit, used-up credits,
   the Blockscout credit reserve or hourly background budget) did not answer, like one that skipped the row: its part
   is missing, so a drop it could explain is held, never alerted on that run (below). An adapter that cannot run on the
   chain at all, as configured (`QueryResult.unavailable`, `... cannot run on <chain>: ...`: holdings with no Blockscout
   route there) lacks its part in every run on that chain, the reference's included, so drops there are judged on the
   other parts (certain with the core's part) and it never holds one: the same distinction cases makes for funds-moved
   flags.
5. **Diff** against the stored baseline (`logic.ts` `diffRuns`), by (chain, address). Each baseline row keeps the
   value, a **reference value** (what moves are measured from: the value at the last value alert, or the first
   sighting), the reference's block and **which parts answered for it** (a bitmask over the baseline's part list), and
   how many runs in a row held a drop of it. The baseline also records its **valuation setup** (below).
   - The **first run** sets the baseline and raises nothing.
   - `new-match`: in this list, not in the baseline, worth at least `rules.minUsd`. A new row under `minUsd` whose
     value is incomplete is **held** (`heldNew`) until a value passes the threshold (the alert then fires, with
     `heldSinceEarlierRun: true`) or a complete value stays under it.
   - `gone`: in the baseline, not in this list (when `rules.gone`, on by default). A held new row that leaves raises
     nothing (it was never announced).
   - `value-up` / `value-down`: moved at least `rules.changePct` percent (default 50) from the reference, with the
     larger value at least `rules.changeMinUsd` (default $1,000). For drops the threshold is `min(changePct, 90)`, so a
     drain always alerts, whatever `changePct` is. A slow drift alerts once it adds up; one move alerts once.
   - **Only certain moves alert, judged part by part.** The value is monotone in its parts (an adapter that did not
     answer adds nothing; an unanswered core valuation may still have read part of its value). So a **drop is
     certain** when the new value has the core and every part the reference had: the reference's parts then fell at
     least as much as the total did, whatever else is missing (a clone family the holdings adapter never looks up
     still alerts, since neither value has that part). A **rise is certain** when the reference had the core and every
     part the new value has. A complete value is always enough on its side. An alert about an incomplete value says
     `incomplete: true` and which parts were `missing` (and `referenceIncomplete: true` when the reference was).
   - A drop that is not certain is **held** (`heldDown`): the reference stays, and the run brings the next run
     forward to **15 minutes** at most (`HELD_CONFIRM_SEC`, never later than the interval), valued fresh at the head.
     When the new value has the core's part (only an adapter's part is missing), that run either has the missing parts
     (the drop is certain, or gone) or holds the drop a second time, at another block: then it **alerts anyway**, with
     `held: true` and `heldRuns: 2` (`heldAlerted`), rather than let a part that keeps not answering hide a drain. A
     run at the same block is not another observation.
   - A drop to a value **without the core's part** (`unmeasured`: a balance or supply read the RPC did not answer, an
     own supply with no price) measured nothing: it never counts toward a drain, never alerts as `value-down`, and
     never becomes the reference. When two runs in a row, at different blocks, cannot measure it, **one
     `value-unknown` alert** per streak says so (`unknown`; its details: the last measured `referenceUsd`, the lower
     bound `usd` that could be read, `missing` with `core`). The drain itself alerts only once a value with the core's
     part shows it (from the kept reference). Which rows lack the core's part is step 4's rule: with the core's marks,
     the marked rows (`tokenSelf: false` queries included), and the listed rows whose parts all look answered; without them, in a `tokenSelf: false` query, every row of
     an unsettled result, and in other queries, the rows of an unsettled result with no current `valuations` row at
     that block.
   - A rise that is not certain (the new value has a part the reference lacked: an adapter catching up) **re-bases**
     quietly (`rebased`). Two values taken at the reference's block are the same on-chain state, so they never alert
     (`sameBlock`): the measurement with more parts becomes the reference.
   - **The valuation setup** (`values.ts` `valuationSignature`: the core's `VALUE_RULES`, the registered valuation
     adapters and price sources) is stored with the baseline. Values measured under two setups are not comparable (a
     feature that did not load, a cron with other `BLAST_FEATURES` than the server, a core upgrade that bumped the
     value rules): a run under another setup takes every reference again without a value alert (`revalued`;
     `setupChange` says what changed, e.g. `valuation adapters removed: holdings`), and rows kept off the list are
     taken again when they are next seen. New and gone rows still alert. A baseline written before the setup was
     recorded counts as another setup once.
   - **Near a row-limit cut** nothing is trusted: a row that only crossed the cut is counted as `suppressed`, and a
     row that dropped under it is carried in the baseline (so its return is not "new").
   - A **partial list** (a regex scan hit its time budget) reports nothing as gone and carries every unseen row over.
     A baseline that never took in a complete list (`baselinePartial`) may miss matches: a row missing from it is a
     `new-match` only when it was indexed after the previous run started; older ones are taken in quietly (`filled`).
6. **Store**, in one transaction and only under the lease and the epoch the run started with: the run (`watch_runs`),
   its alerts (at most 500 per run, ordered most important first: new matches by value, then value moves by size,
   then values that could not be measured, then rows that left; stored in the reverse order, so the inbox, newest id
   first, shows a run's most important alert on top, and webhook payloads list them most important first), the new
   baseline (brotli JSON on the watchlist row: `{"v": 2, "parts", "sig", "rows"}`), the last
   commitment, and the next run time (one interval later, from the interval as it is now; 15 minutes at most while a
   drop is held). The lease goes back.
7. **Deliver** the run's alerts to the watchlist's enabled webhooks (below): in the server the sender service sends
   them (the run does not wait for receivers); in the CLI the run sends them itself, all its webhooks at once.

A **failed run** (RPC down, a condition whose feature is not loaded, a valuation cap) keeps the previous baseline and
retries sooner than the interval: 15 minutes after the first failure, then 30, 60, ... (never later than one
interval). It raises **one** `error` alert per streak of failures; later failures in the same streak update that
alert (`failures`, `lastAt`, the last message) instead of adding more. A successful run ends the streak. A failure of
a query that changed meanwhile is `superseded` instead (it says nothing about the new query).

The run summary (`watch_runs.summary`, the API's `run.summary`) counts all of it: `new`, `gone`, `up`, `down`,
`suppressed`, `belowMin`, `carried`, `unsettled` (rows with an incomplete value after the last pass), `heldDown`,
`heldAlerted`, `unmeasured`, `unknown`, `rebased`, `sameBlock`, `heldNew`, `filled`, `revalued`, `setupChange`,
`passes`, `confirmAt` (seconds to the confirmation run when a drop is held, else null), `prevPartial`,
`baselinePartial`, `valuesIncomplete`, `settledVia` (`complete`, `core` or `stored`), `alerts`, `alertsDropped`,
`deliveries`, `staleChains`, and the first warnings.

**An RPC outage is recorded.** When a chain's head block cannot be read where the run wanted fresh values (the previous
values are older than the interval), that chain is valued at `latest`, which reuses values up to 6 hours old: the run
lists it in `staleChains` (`{chainId, block, reason}`: the block its values were reused from, and why the head could
not be read), puts a warning in the run's notes (the Watch page's run history shows it), and the CLI prints it. A
drain during the outage shows once the RPC answers again.

Changing a watchlist's **query** starts over: the baseline is dropped, the epoch moves on and the next run (due at
once) sets a new one. The same query sent back, in any key order (as `GET` returns it), changes nothing: queries are
stored and compared in canonical JSON. Every other change (name, interval, rules, webhooks, on/off) keeps the
baseline. A new interval counts from the last run; a watchlist that never ran stays due at once, and turning one on
that never ran makes it due at once.

## The scheduler

The server runs the service `watch:scheduler`: a tick at start and every 60 s (`BLAST_WATCH_TICK_MS` changes it, at
least 10 s), in the server process itself. It is not a core schedule on purpose: a schedule's job waits for the job
runner's scheduled lane, whose one slot every feature's schedules share, and another feature's scheduled job can hold
it for many minutes (live, a `bytecode:backfill` held it for 14 minutes, and a watchlist due meanwhile waited
9 minutes and more). A tick is a few queries and job submissions, synchronous, so ticks never overlap. Each tick:

- submits a `watch:run` for the enabled watchlists whose `next_run_at` has passed, most overdue first, **at most 3 new
  ones per tick** (`RUNS_PER_TICK`), so a burst of due watchlists is spread over ticks. Runs go to the **default
  lane** (`BLAST_JOB_CONCURRENCY` slots, 2 by default): a run lasts minutes (its query and its settle passes), and in
  the scheduled lane it would hold up every feature's schedules. A watchlist whose run is queued, running, or leased by
  another process is not submitted again;
- submits `watch:discover` for every chain whose discovery is on and due (`everyMin` since its last start; at least
  30 minutes on a chain Sourcify lists, whose daily listing budget every chain and `discover sourcify` share), in the
  default lane too (it is slow; it submits its chain's runs there as well);
- wakes the sender for deliveries left pending for more than a minute (or submits `watch:deliver` when no sender runs
  in this process);
- marks runs left `running` whose watchlist no longer holds a live lease as failed (`interrupted`);
- prunes old rows (below) and encrypts webhook URLs an older version stored in clear.

The tick never waits for the runs it submits. The job `watch:tick` does one tick by hand (`POST /api/jobs`).
`BLAST_WATCH_SCHEDULER=off` pauses all of it (the tick returns `{off: true}`). Without a server, cron can drive the same work: `blast-radius watch run --due` every few minutes and
`blast-radius watch discover --chain ethereum` every hour.

## Incremental discovery

Job `watch:discover {chainId, language? | languages?, maxPages?, maxFactories?, maxFetch?, maxEtherscanCalls?,
runWatches?}` (or `watch discover --chain C`), with defaults from the chain's settings:

1. The newest verified contracts since the last run, from the source that can list the chain now (`sources.ts`
   `discoverySource`, from what the shared clients know, no request; the Discovery card shows it per chain):
   - **Blockscout** where its `background` route reaches the chain and is confirmed (Ethereum and OP on their keyless
     instances; Arbitrum with a key and credits above the reserve): `discoverNewest(chainId, language)` for each
     language, at most `maxPages` pages of 50 (no Etherscan calls). It has its own cursor
     (`blockscout-newest:<chain>:<language>`); the full-ingest cursor is never touched. Its first walk (no mark yet)
     stops after `min(100, 25 × maxPages)` addresses in a row that are already indexed, so even `maxPages: 1` catches
     up and sets the mark (instead of walking the whole history one page per run while new verifications wait).
   - **Sourcify** where Blockscout cannot reach the chain (Base and Polygon on the free plan, Arbitrum without a key or
     below the reserve), and in the same run when Blockscout refuses (plan, key, bot challenge, credits; the refusal is
     then a note, not an error): `discoverSourcifyNewest`, **once per chain** (Sourcify's listing has no language
     filter: every language is listed and queued), at most `min(maxPages, 5)` pages of 200, under the client's daily
     listing budget (`BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY`, shared with `discover sourcify`): a spent budget or an
     open breaker is an error of the run, and no page is asked. Its cursor is `sourcify-newest:<chain>`; a walk cut
     short continues there next run. On this path a chain runs at most every 30 minutes, whatever `everyMin` says.
   - Neither (Sourcify turned off, or not serving the chain): the run fails its listing, with the reason.
   What the run queued is taken from the core's `addresses` when it returns them, else told apart from rows queued
   just before by a snapshot of rows first queued by a listing (`blockscout:*` or `sourcify`).
2. `rescanFactory` for up to `maxFactories` factories: **factories never scanned first** (contracts flagged
   `is_factory` without a finished scan, for example one this or an earlier run fetched: a new factory of watched
   code is exactly where new victims come from; scanned from the start), then factories that made a deployment one of
   the chain's watchlists matched, then the least recently scanned (each from the block its last scan reached: one
   Etherscan `txlistinternal` call, more for a busy factory). A first scan the budget cut short is remembered
   (`cutFactories` in the discovery state) and tried after the others next time, so one huge factory cannot eat
   every run's budget.
3. What this run found is moved to the front of the fetch queue (priority 90, tag `watch-discover`), then the core
   `fetchQueued` runs on that chain for at most `maxFetch` rows (about one Etherscan call per row; clones are linked
   by bytecode for free).
4. One `discovery` alert lists what is new (at most 100 addresses with name, status, compiler, and where it came
   from: `blockscout`, `sourcify` or `factory`; `sources` names the listings), then, **when the run found or indexed
   something**, a `watch:run` is submitted for every enabled watchlist on the chain (run in the process itself for
   the CLI). A run that found nothing runs no watchlist: nothing new can match.

**Errors are said.** Every error (a listing refused, a factory scan or the fetch failing) is written to the job log as
it happens and kept in the result (`errors`; `notes` for what the run did instead, e.g. "Blockscout refused, Sourcify
listed"); the Discovery card shows the first error with a count (the others in its tooltip) next to the last run's
counts, and which source listed the chain. A run whose listing failed on every source (`listingFailed`) raises **one
`error` alert per failure streak** of the chain (`details.discovery: true`; later failures update its `failures`,
`lastAt` and message); a run that lists again ends the streak.

**Budget.** Discovery spends Etherscan calls, so it is opt-in: off for every chain until turned on (kv
`watch:discovery`, `PUT /api/watch/settings`, or the Discovery card). `maxEtherscanCalls` is a hard stop for the steps
that spend them (factory scans and the fetch): such a step is aborted when the process-wide Etherscan call counter
grew by that much (checked between steps and every 200 ms). The listing spends none, so the budget never stops it;
`maxEtherscanCalls: 0` means "no factory scans and no fetch this run" (a note says so), not a stopped run. The count
is process-wide, so other jobs running at the same time count against it too (it stops early, never late). The
result says what it found and spent (`etherscanCalls`), how many factories were scanned for the first time
(`firstScans`) and why it stopped (`stoppedBy`). The card's **Run now** starts the job with the budgets its row shows,
saved or not (the languages too: `languages` when both are checked).

| Setting (per chain) | Default | Range |
|---|---|---|
| `enabled` | false | |
| `languages` | `["vyper"]` | vyper, solidity |
| `everyMin` | 60 | 10 to 10080 |
| `maxPages` | 2 | 1 to 20 (Blockscout pages of 50 per language; Sourcify pages of 200 per chain, at most 5) |
| `maxFactories` | 10 | 0 to 200 |
| `maxFetch` | 25 | 0 to 2000 |
| `maxEtherscanCalls` | 60 | 0 to 5000 |
| `runWatches` | true | |

## Webhooks

**Payload** (`Content-Type: application/json`):

```json
{
  "event": "blast-radius.alerts",
  "delivery": "a3e3bc7822f8d80ad0858601",
  "watch": { "id": 1, "name": "Vyper 2023 reentrancy lock" },
  "alerts": [
    {
      "id": 1, "kind": "new-match", "chainId": 1, "address": "0xc897b98272aa23714464ea2a0bd5180f1b8c0025",
      "details": { "name": "Vyper_contract", "match": "clone", "rank": 497, "factory": "0xb9fc…", "usd": 0, "block": 26496632 },
      "runId": 2, "commitmentId": "8f9b6dafd5102687", "createdAt": "2026-11-26T03:28:41.000Z"
    }
  ],
  "more": 0,
  "sentAt": "2026-11-26T03:28:41.000Z"
}
```

A delivery carries at most 200 alerts; `more` says how many more the run raised (the inbox has them all). A test send
(`POST /api/watch/webhooks/<id>/test`) posts `{"event": "blast-radius.test", "delivery": ..., "watch": null,
"alerts": [], "more": 0, "test": true, "sentAt": ...}`. Contract names in `details` are attacker-controlled: receivers
must treat them as text. A value alert's `details` add `previousUsd`, `referenceUsd`, `referenceBlock` and
`changePct`. Any alert about a row whose value was incomplete has `incomplete: true` and `missing` (the parts that did
not answer, e.g. `["holdings"]`); a value alert measured from an incomplete reference has `referenceIncomplete: true`;
a drop alerted after two runs in a row held it has `held: true` and `heldRuns` (check it: the value may only have
looked lower). A `value-unknown` alert has `usd` (what could be read), `previousUsd`, `referenceUsd`,
`referenceBlock`, `runs`, `incomplete: true` and `missing` (with `core`): the value was not measured, so it is not a
drain until a reading with the core's part shows one. Alerts are in order, most important first.

**Headers**: `X-Blast-Event` (the event), `X-Blast-Delivery` (one id per delivery, the same on every attempt: dedupe
on it), `X-Blast-Timestamp` (unix seconds of this attempt), `X-Blast-Signature`.

**Signing string**: `"<X-Blast-Delivery>.<X-Blast-Timestamp>.<raw body>"`, and
`X-Blast-Signature: sha256=<hex of HMAC-SHA256(secret, signing string)>`. The delivery id is signed (and in the body),
so a captured delivery cannot be replayed under a fresh id past a receiver's dedupe; the timestamp is signed, so it
cannot be refreshed. Verify before parsing, in constant time, reject timestamps more than 5 minutes old, and drop a
delivery id you already handled:

```js
import crypto from 'node:crypto';
const seen = new Set(); // keep ids for at least the 5-minute window (a store shared by your workers)
function verify(secret, headers, rawBody) {
  const id = String(headers['x-blast-delivery'] ?? '');
  const ts = String(headers['x-blast-timestamp'] ?? '');
  if (!/^[0-9a-f]{24}$/.test(id) || !/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const want = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(`${id}.${ts}.${rawBody}`).digest('hex')}`);
  const got = Buffer.from(String(headers['x-blast-signature'] ?? ''));
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got) || seen.has(id)) return false;
  seen.add(id);
  return true;
}
```

**Sending.** Only through `safeFetch` (`src/util/safe-fetch.ts`): https only, every resolved address must be public
(the connection is pinned to it), 5 s per attempt, and **no redirects** (a 3xx is a failed delivery, so a signed body
is never replayed to another host). Up to 3 attempts, backing off 1 s then 4 s; an answer that will not change (a 4xx
other than 408, 425 and 429; a refused URL; a redirect) is not retried. **10 failed deliveries in a row turn the
webhook off** and raise an `error` alert; turning it on again starts the count over.

- In the server the **sender service** (`watch:sender`) keeps up to 4 deliveries in flight at all times: a run's
  wake-up fills free slots at once, and each delivery that finishes frees its slot for the next one waiting, so a
  delivery queued while a dead receiver holds one slot (about 20 s of attempts) goes out at once on another, never
  after the slowest of a batch. It looks again every 30 s for deliveries left behind; it holds no job slot, so a slow
  or dead receiver delays nobody's scheduled work. In the CLI, a run sends its own deliveries, all of its webhooks at
  once.
- A **test send** is one attempt (5 s at most) and never counts toward turning a webhook off.
- An answer over 64 KiB is read to its status line from its first 64 KiB (`safeFetch`'s `truncate` option): its
  status decides, and the excerpt is cut there. An answer that cannot be read even so (a compressed answer that
  decodes to more than 64 KiB) makes the delivery `unconfirmed` (the receiver may have accepted it): not retried and
  not counted as a failure.
- A delivery for a webhook that was turned off, deleted or unlinked from the watchlist is `skipped` (nothing is
  sent, no failure is counted).

**Private targets.** Loopback, LAN, link-local and other non-public targets, and plain http, are refused. When a
webhook is saved: an IP literal must be public; a name must have a dot (no single-label `metadata`), may not end in a
reserved suffix (`localhost`, `.local`, `.internal`, `.home.arpa`, `.invalid`, `.test`, ...; a trailing dot changes
nothing), and is **resolved once**: a name that does not resolve, or has any non-public answer, is refused. When it is
sent, `safeFetch` resolves, checks and pins every address again (DNS can change: that is the guard that counts); a
delivery refused there says so without the address the name resolved to. `BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1` lifts
all of it for webhooks only, for local testing (a receiver on 127.0.0.1); never set it on a server others use (the ops
doctor warns while it is set). It does not read the core's `BLAST_SAFE_FETCH_ALLOW_PRIVATE`, which would lift the
guard for every outbound fetch of the process (the core honours it only under the test runner; a server ignores it).

**The secret** (`whsec_` + 32 random bytes) is shown once, when the webhook is created or its secret rotated, and is
never returned again. It is stored encrypted (AES-256-GCM) with a key that is not in the database:
`BLAST_WATCH_SECRET_KEY` (at least 32 characters) when set, else a key file created next to the database file
(`<db>.watch-key`, mode 0600). Keep the key file with the database: without it the secrets cannot be read and each
webhook needs a new secret (`rotate`; deliveries fail with `errorCode: "secret"` until then). Secrets are added to the
log redaction list when used.

**The URL** is often the credential itself (Slack-, Discord- and Teams-style hooks), so it is stored **encrypted** the
same way (`url_enc`, a separate AAD), with only its masked form (`https://hooks.slack.com/…OKEN`) and its host in the
clear for listings and logs. A database export or backup alone never shows a secret or a usable hook URL. URLs an
older version stored in clear are encrypted by the next tick. The delivery log keeps status, HTTP status, duration,
error code and message, the attempts, and at most 200 characters of the answer (control characters removed; escape
it on output, it comes from the receiver).

## HTTP API

Every route is under `/api/watch/`, documented with `describe` and JSON Schemas (`params`, `query`, `body`,
`response`, which the ops feature turns into OpenAPI). Reads need the API token when one is set; POST, PUT, PATCH and
DELETE are write routes (the admin token when one is set). Captures are bounded digit runs, every list and page is
capped, and every value reaches SQL as a bound parameter. Rate limits are per client per minute (when the core's
limits are on).

| Method and path | What | Limit/min |
|---|---|---|
| `GET /api/watch/lists` | watchlists with last/next run, last status and error, unread alerts, webhooks, `baselinePartial`; limits | |
| `POST /api/watch/lists` | create `{name, query, interval?, rules?, enabled?, webhookIds?, runNow?}` (201) | 30 |
| `GET /api/watch/lists/<id>` | one watchlist and its 10 latest runs | |
| `PATCH /api/watch/lists/<id>` | change any create field; a new query drops the baseline; `rules.minUsd: null` resets it | 60 |
| `DELETE /api/watch/lists/<id>` | delete with its runs, alerts and delivery log (commitments stay) | |
| `POST /api/watch/lists/<id>/run` | run now: a `watch:run` job (202; 200 with `deduped` when one is queued or running) | 20 |
| `GET /api/watch/lists/<id>/runs` | runs, newest first (`?limit=1-100&before=<run id>`) | |
| `GET /api/watch/runs/<id>` | one run with its alerts (at most 200) and deliveries | |
| `GET /api/watch/alerts` | unread first, then newest (`?unread=1&kind=&watch=&chain=&address=&limit=1-200&offset=0-100000`); `total` stops counting at 100,000 (`capped`) | |
| `GET /api/watch/alerts/count` | `{unread, byKind}` (the nav badge) | |
| `POST /api/watch/alerts/read` | `{ids: [...]}` (at most 500), or `{all: true, kind?, watch?}` | 60 |
| `GET /api/watch/webhooks` | webhooks (URL masked, never the secret) and the signing scheme | |
| `POST /api/watch/webhooks` | add `{url, name?, enabled?, watchIds?}` (201, the secret shown once) | 20 |
| `PATCH /api/watch/webhooks/<id>` | `{name?, url?, enabled?}`; turning it on resets the failure count | 60 |
| `DELETE /api/watch/webhooks/<id>` | delete (unlinked everywhere, its delivery log goes) | |
| `POST /api/watch/webhooks/<id>/test` | send a signed test event now, one attempt; returns the delivery | 10 |
| `POST /api/watch/webhooks/<id>/rotate` | a new secret, shown once; the old one stops working | 10 |
| `GET /api/watch/deliveries` | delivery log (`?webhook=&watch=&run=&limit=1-200`) | |
| `GET /api/watch/settings` | discovery settings per chain, defaults, limits, last discovery per chain, scheduler | |
| `PUT /api/watch/settings` | `{discovery: {chains: {"<id or name>": {...}}}}` (fields left out keep their value) | 30 |

The **query** of a watchlist goes through the very sanitizer `POST /api/query` uses (`sanitizeQuery`): the same
limits, registered condition fields kept (their own `sanitize`), unknown fields refused, nothing cut short (a
truncated condition would widen the list). Then `block`, `blocks` and `limit` are dropped (runs pick their blocks as
above, with the watch row limit), and a `minUsd` becomes `rules.minUsd` (as a filter it would make rows flap between
gone and new). Then `validateQuery`. A query naming a condition whose feature is not loaded is refused when saved, and
fails its runs (one `error` alert) if the feature goes away later.

The inbox and the badge never scan the alerts table: unread alerts have their own partial indexes (by id, and by kind
for the badge's counts), the read part of a page is read by id, and counts run on indexes alone, capped at 100,000.
At most 10,000 unread alerts are kept per watchlist; older ones beyond that are marked read (`autoRead` in their
details), and read alerts go after 180 days.

## CLI

```
blast-radius watch add --name N (--preset P | --query JSON) [--every 6h] [--min-usd X] [--change-pct P] [--webhook ID ...] [--disabled] [--run]
blast-radius watch list [--json]
blast-radius watch run <id> | --due [--no-deliver]
blast-radius watch alerts [--unread] [--kind K] [--watch ID] [--limit N] [--mark-read] [--json]
blast-radius watch webhook add <url> [--name N] [--watch ID ...]
blast-radius watch webhook list [--json]
blast-radius watch webhook test <id>
blast-radius watch discover --chain C [--language L] [--pages N] [--factories N] [--fetch N] [--max-calls N] [--no-runs]
```

Runs, discovery and deliveries happen in the CLI process itself (no server needed); the lease keeps a CLI run and a
server run of the same watchlist apart. A cron next to a server must load the same features (`BLAST_FEATURES`):
under another valuation setup a run takes every reference again instead of comparing. `watch webhook add` prints the
secret once. A failed run exits with 1. Everything printed from data (watchlist and webhook names, query summaries
with their regexes, contract names, errors, URLs) goes through `termLine` (`--json` through `termJson`), so escape
sequences, C1 controls and bidi overrides in a name or a regex can never rewrite or reorder what the operator sees.

**Names** (watchlists, webhooks; from HTTP, the CLI, or the web form prefilled from a share link's label) are stored
plain (`plainName`): control, zero-width and bidi control characters (U+202A-U+202E, U+2066-U+2069, C1, ...) become
spaces. Escaped HTML still applies an override, so a name could otherwise reorder the lists showing it. Migration
`132-watch-plain-names` rewrites names an earlier version stored.

## Jobs, services, tables, keys

| Job | Params | Key (dedupe) |
|---|---|---|
| `watch:run` | `{watchId, trigger?}` (`schedule`, `manual`, `cli`, `discovery`, `create`); default lane | the watchlist id |
| `watch:tick` | `{}`: one tick by hand (the server's `watch:scheduler` service ticks by itself) | one at a time |
| `watch:discover` | `{chainId, language?, maxPages?, maxFactories?, maxFetch?, maxEtherscanCalls?, runWatches?, trigger?}`; default lane | the chain |
| `watch:deliver` | `{}` | one at a time |

Services (server only): `watch:scheduler` (the tick, every 60 s and at start) and `watch:sender` (sends webhook
deliveries). No core schedule (see the scheduler). Migrations (idempotent): `130-watch-tables` creates the tables, `131-watch-epoch-urls-unread` adds the
query epoch, the partial-baseline columns, the encrypted URL and host of webhooks, and the partial indexes for unread
alerts, `132-watch-plain-names` rewrites stored names through `plainName`.

| Table | What | Indexes |
|---|---|---|
| `watch_lists` | name, query (canonical JSON), interval, rules (JSON), enabled, next/last run, last status/error/commitment, the baseline (brotli JSON: rows with their reference value, block and parts, held-drop count; the part list; the valuation setup), its cut, whether it is partial and when the run that wrote it started, factories seen, failure streak, lease, query epoch | `(enabled, next_run_at)` |
| `watch_list_chains` | the chains each watchlist searches (for "watchlists on chain C") | PK `(chain_id, watch_id)`, `(watch_id)` |
| `watch_list_webhooks` | which webhooks get which watchlist's alerts | PK `(watch_id, webhook_id)`, `(webhook_id)` |
| `watch_runs` | one row per run: status (`running`, `baseline`, `ok`, `failed`, `cancelled`, `superseded`), trigger, job, times, commitment and the previous one, blocks, counts, summary, error | `(watch_id, id)`, `(status, started_at)` |
| `watch_alerts` | kind, chain, address, details (JSON), run, created/read time | `(watch_id, id)`, `(kind, id)`, `(run_id)`, `(chain_id, address)`; unread only: `(watch_id, id)`, `(kind, id)`, `(id)`; read only: `(read_at)` |
| `watch_webhooks` | name, masked URL, encrypted URL, host, encrypted secret, enabled, failure count, why it was turned off, last delivery | PK |
| `watch_deliveries` | one row per delivery: webhook, watchlist, run, event, alert ids, status (`pending`, `sending`, `ok`, `failed`, `skipped`, `unconfirmed`), attempts, HTTP status, duration, error code, answer excerpt, attempt log | `(webhook_id, created_at)`, `(run_id)`, partial open `(status, created_at)`, `(created_at)` |

KV: `watch:discovery` (settings per chain), `watch:discovery:state` (last start, job and result per chain, first
scans cut short by the budget, the listing failure streak and its `error` alert).

**Retention** (each tick, bounded): delivery log rows older than 30 days, read alerts older than 180 days, runs
older than 180 days beyond each watchlist's newest 50 (a run an alert points to is kept), and unread alerts beyond
10,000 per watchlist (marked read).

## Web

- **Results toolbar: "Watch this search"** opens a form (name, interval, minimum value for new matches, value change
  threshold, webhooks, run now) and creates a watchlist from the query on screen (its block is dropped). "Run it now to
  set the baseline" starts the baseline run whether or not the list runs on a schedule (an explicit request; the toast
  says whether a run started). The form's "add one on the Watch page" link closes the form first.
- **`#/watch`**: watchlists (query, chains, last run with status and error, next run, unread alerts, an on/off switch,
  Run now, History, Edit, Delete; a "baseline partial" badge when it applies); each watchlist's run history with its
  commitment (JSON, CSV), a note on what it did besides its alerts (passes taken, values still incomplete, drops held
  and held drops alerted, new matches waiting, rows taken in after a partial list, values re-based and what changed in
  the valuation setup) and, when the search-ux feature is loaded, a "compare with previous" link to
  `#/search-ux-compare/<previous>/<this>`; webhooks (masked URL, status, last delivery, Send test, Deliveries log,
  Turn off/on, New secret, Delete; the secret is shown once with a Copy button); discovery settings per chain (on,
  languages, budgets, the source that lists the chain now (Blockscout, Sourcify, or a warning that nothing can), the
  last result with its errors (the first one, a count, the rest in its tooltip) and notes, Save, and Run now with the
  row's budgets, saved or not). Every row button names its item for screen readers ("Run now: Peg keepers", "Delete:
  hooks.example.org"), beginning with its visible label. Buttons that start work stay focusable while it runs (busy
  and `aria-disabled`; a second press is ignored), and a watchlist's Run now while it runs is `aria-disabled`, not
  disabled, so keyboard focus never drops to the page.
- The **Edit** form: an empty field means what its label says (minimum value: any; value moves: 50%), so clearing a
  field really clears it; while a run is in progress it says what a query change does to that run.
- **`#/watch-alerts`**: the inbox, unread first, with filters (unread, kind, watchlist; kept in the URL; long names
  clipped so the row fits a phone), mark read one by one, by selection, or all (matching the filters; keyboard focus
  stays on a usable button); each alert links to the contract drawer and to its run's commitment; a value alert about
  an incomplete value says which parts did not answer, and a held one says to check it; a `value-unknown` alert says
  the value could not be measured (and that it is no drain until a complete reading shows one); discovery alerts list
  what was found (a contract's name and short address, or its short address once while it has no name yet, and
  "newly verified (Sourcify)" for what Sourcify's listing found); a discovery `error` alert names the chain. A run's
  alerts are listed most important first. Contract names are
  attacker-controlled: control and bidi characters are dropped and the rest is isolated (`<bdi>`), so a right-to-left
  name never reorders the line around it.
- **Nav badge** on Alerts: the unread count (`GET /api/watch/alerts/count`, every 30 s, paused while the tab is
  hidden).

Everything from the API is escaped through ``html`…` `` (watchlist and webhook names are user input; contract names
are attacker-controlled). No inline scripts, styles or handlers; colors come from the theme variables, so light and
dark both work. Controls are real buttons, the on/off control is a `role="switch"` button, dialogs are native
`<dialog>`s (Escape closes them and focus returns), and polling keeps keyboard focus on the control it was on.

## Design decisions

- **Diff by (chain, address), against a stored baseline**, not against the previous commitment: commitments can be
  pruned (`BLAST_COMMITMENTS_MAX_MB`), the baseline cannot, and it carries each row's reference value.
- **A reference value per row** instead of comparing with the last run: a pool draining 10% a day alerts when the
  total passes the threshold, and one move alerts once.
- **Incomplete values are lower bounds, judged per row and part by part.** A whole run is rarely complete with
  bounded adapters (the valuation feature's holdings adapter leaves addresses for later on most queries), so a
  run-level flag would either hold back every drop (including a drained pool the core valued completely) or let an
  adapter catching up look like a rise. Per row and complete-or-not was the next step, but at a fresh block most rows
  are incomplete (418 of 606 on the live Vyper preset with all features), so drains of those rows were held with no
  alert at all. Part by part, a drop is certain whenever the new value covers the parts the reference had (and the
  core), so a row that one adapter never reaches still alerts; settle passes make most values complete in the run
  itself; and a drop that stays uncertain is looked at again within 15 minutes and alerted anyway when it is still
  there. The same block never alerts. A run-level rule would have raised 22 false `value-up` alerts on the live preset
  (values filling in at one block); this raises none.
- **Settle passes at the same blocks** rather than waiting for the next scheduled run: the next run is at a new block,
  where the bounded parts start over, so values filled in at one block never help the next one.
- **A held drop alerts after two observations** (`held: true`), not after one: a part that did not answer looks like
  a fall of up to 100%, so one observation is not enough; holding forever would hide a real drain. The second
  observation comes 15 minutes later, at a new block, instead of one interval later.
- **A value without the core's part is not an observation.** Under sustained RPC rate limits an `eth_getBalance` the
  pool could not get answered reads as a lower bound of $0: alerting it as `value-down` (-100%) and moving the
  reference there paged a false drain, and when the read answered again the real value came back with no correction.
  Such a run raises one `value-unknown` alert per streak instead, keeps the measured reference, and leaves the drain
  verdict to the first reading that has the core's part.
- **The valuation setup is part of the baseline**: without it, a feature that failed to load, or a core upgrade that
  changed what a stored value means, would show up as a wave of false drains and rises.
- **Runs in the default lane, the tick in a service**: runs take minutes, and the scheduled lane has one slot for every
  feature's schedules, so neither may wait for it nor hold it.
- **Fresh values for scheduled runs** (the head when the previous block is older than the interval): the interval is
  the freshness the user asked for; `'latest'` alone would reuse values up to 6 hours old.
- **minUsd is a threshold, not a filter**: filtering would make a row hovering around it leave and rejoin the list,
  raising gone/new pairs.
- **Row-limit cuts and partial lists are explicit** in the diff, so a cut at 5,000 rows or a regex that hit its time
  budget never shows up as a wave of false gone/new alerts.
- **One error alert per failure streak** and sooner retries: a flapping RPC does not flood the inbox, and a short
  outage does not cost a whole interval.
- **A lease plus job dedupe** rather than either alone: dedupe covers one process, the lease also covers a CLI cron
  next to a server. The lease is a heartbeat (15 s refresh, 2 minutes to expire) and is given back on abort, so a
  crash or a restart never leaves a watchlist "running" for long.
- **A query epoch** rather than blocking edits: an edit never waits for a run, and a run of the old query can never
  become the new query's baseline.
- **Deliveries in a sender service** (server) or the run (CLI): a slow receiver never holds a job slot. One delivery
  per (webhook, run), never batched across watchlists: alerts about an embargoed finding only reach the webhooks of
  the watchlist that found them.
- **Discovery works with the core's own tools** (`discoverNewest`, `discoverSourcifyNewest`, `rescanFactory`,
  `fetchQueued`) and their own cursors, so a finished full ingest stays finished; new factories and factories that
  made watched deployments are scanned first, because that is where new victims of a known bug come from. Sourcify
  lists the chains Blockscout's free plan does not serve (Base, Polygon) without a key, so turning discovery on there
  finds contracts instead of failing quietly every hour.
- **Secrets and hook URLs encrypted, with the key outside the database**, so backups and exports (the ops feature's
  included) never carry a usable secret or hook URL.

## Limits

| What | Limit |
|---|---|
| watchlists | 200 |
| webhooks | 20 (10 per watchlist) |
| interval | 5 minutes to 30 days |
| rows a run keeps | 5,000 (more matches: the list is cut, and changes near the cut are suppressed) |
| fresh valuations per run | `BLAST_WATCH_MAX_VALUATIONS` (default 20,000) |
| passes per run | 1 + `BLAST_WATCH_SETTLE_PASSES` (default 3), started within 5 minutes of the first one's end |
| a held drop | looked at again within 15 minutes; alerted (`held: true`) at the second run that holds it with the core's part |
| a value without the core's part | never a drop; one `value-unknown` alert after two such runs in a row (per streak) |
| discovery on the Sourcify path | at most every 30 minutes per chain, at most 5 pages of 200 a run, under the daily listing budget |
| new scheduled runs per tick | 3 (the rest go out at the next ticks) |
| alerts stored per run | 500 (the rest counted in the run's summary) |
| alerts per delivery | 200 (`more` says how many the inbox has besides) |
| unread alerts kept per watchlist | 10,000 (older ones are marked read) |
| names | 120 characters; URLs 2,000 |

- **Runs take minutes.** Every scheduled run values a fresh block (the head), and at a fresh block every cache of the
  valuation feature starts over. With all eight features, the Vyper preset (607 rows) measured:
  - a first pass of 4 to 7.5 minutes, leaving 395 to 591 rows incomplete;
  - settle passes of 2 to 4 minutes each, which brought the incomplete rows down to 292, 181 and 28;
  - whole runs of 10 to 14 minutes.

  Incomplete values recur at every fresh block. The settle passes are what complete them, not the background
  services: values filled in at one block never help the next one.
- **When a value alert can wait.** A drop is held when the new value lacks a part the reference had, or the core's own
  valuation (an own-supply price a source did not answer for, a balance read the RPC dropped) after every pass: it is
  alerted at the next run, at most 15 minutes later (`held: true`), unless the parts answer there. A rise measured
  with a part the reference lacked only re-bases, so a row whose core part never answers (an own supply that is never
  priced) raises no `value-up`; its drops still alert, held, after two runs.
- A part that answers at the reference's run but not since (or the other way) is judged as above; a held drop that is
  really a part going missing for good (an adapter that stopped answering for a row) is alerted once with `held: true`
  and then measured from the new value.
- Completeness is read from what the core stored at the run's block: a query valuing the same addresses at the same
  block meanwhile could fill a part this run missed (rare; it can only make a drop look certain one run early).
- Each pass of a run stores a commitment, as any query does; the run links the last one. Older ones are pruned with
  every other stored result (`BLAST_COMMITMENTS_MAX_MB`).
- The Etherscan budget of discovery is measured on the process-wide counter (other jobs count too).
- Value alerts depend on prices: a long-tail token without a price shows $0 and never moves.
- `gone` means "no longer matched by the query as indexed now": a contract re-verified with another compiler, or
  whose implementation changed, also leaves the list.
- Runs wait in the default lane behind long jobs when every default slot is taken (an ingest and a fetch, say): raise
  `BLAST_JOB_CONCURRENCY` on a server that ingests while it watches. A cancelled run stops at the next pass; a pass in
  progress cannot be stopped (`runQuery` has no signal), so its slot is held until that query returns.

| Variable | Default | Meaning |
|---|---|---|
| `BLAST_WATCH_SCHEDULER` | on | `off` pauses scheduled runs and discovery |
| `BLAST_WATCH_TICK_MS` | 60000 | how often the server looks for due work (at least 10000) |
| `BLAST_WATCH_MAX_VALUATIONS` | 20000 | fresh valuations one run may start (per pass) |
| `BLAST_WATCH_SETTLE_PASSES` | 3 | passes a run may take at the same blocks after its first one while values are incomplete (0 to 5; 0 turns them off) |
| `BLAST_WATCH_SECRET_KEY` | unset | key for webhook secrets and URLs (32+ characters); else `<db>.watch-key` |
| `BLAST_WATCH_WEBHOOK_BACKOFF_MS` | 1000 | base of the retry backoff (tests set it to 1) |
| `BLAST_WATCH_LEASE_REFRESH_MS` | 15000 | how often a run refreshes its lease (tests set it lower) |
| `BLAST_WATCH_SENDER_IDLE_MS` | 30000 | how long the sender sleeps when nothing woke it |
| `BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE` | unset | `1` allows loopback/LAN webhook targets and plain http: local testing only. Scoped to webhooks (deliveries pass `safeFetch`'s `allowPrivate` themselves); the ops doctor warns while it is set. The core's `BLAST_SAFE_FETCH_ALLOW_PRIVATE` is not read here: it would lift the outbound-fetch guard for **every** fetch of the process (contacts' security.txt lookups, whose domains come from chain data, would then reach loopback, LAN and cloud metadata addresses), so the core honours it only under the test runner, a server ignores it, and the ops doctor warns while it is set |

## How to test

```
npx tsc --noEmit -p .
node --disable-warning=ExperimentalWarning --test test/watch*.test.ts
```

- `test/watch.test.ts`: the pure logic (intervals, rules, the query sanitizer and canonical query identity, every diff
  case: cuts, partial lists and baselines, incomplete values as lower bounds, certainty part by part, held drops and
  their alert after two runs, values without the core's part (never a drop, one `value-unknown` per streak, the
  reference kept), alert order, the valuation setup changing, same-block values, held new matches, the drop cap; the
  stored baseline format, names stored plain, discovery settings, webhook URL checks and the save-time DNS check) and
  the crypto (secrets and URLs encrypted at rest under their own AAD, the key file and its mode, tampering, signing
  with the delivery id).
- `test/watch-run.test.ts`: runs end to end on a temp database with cached values (baseline, new, value-up, gone), a
  failure streak with one error alert and the baseline kept, overlap (lease, job dedupe), webhooks to a local receiver
  (signature with the delivery id, retries, no redirects, 4xx, auto-disable, skipped, rotation, leftovers, one-attempt
  tests, a long answer read from its first 64 KiB, `unconfirmed` answers (a compressed one that decodes past 64 KiB)
  and the webhook's last status after a test send, blocked names, legacy URLs encrypted,
  several deliveries at once, the sender service and its slots kept busy past a slow receiver), an adapter that fails
  in one run (the drop held, then alerted), one that cannot run on the chain at all (its part missing on both sides:
  the fall of the rest alerts at once),
  the tick (exactly once, discovery due, interrupted runs), discovery against mocked Blockscout/Etherscan/RPC (exact
  Etherscan count, the budget as a hard stop, cursors, a first walk catching up with one page, no re-listing, new
  factories first) and the server's scheduler service (a due watchlist runs once, even while another feature's job holds
  the scheduled lane).
- `test/watch-race.test.ts`: a run held inside its query by a gated adapter while the query changes (superseded), the
  rules or interval change (applied), the job is cancelled (lease back at once, next run moved; also during a settle
  pass), the server stops (SIGTERM: lease back, still due), a lease is refreshed or left by a dead process; PATCH with
  the query as GET returns it; intervals of watchlists that never ran; the per-tick cap; runs in the default lane (a
  scheduled-lane job finishes while a run is held in its query).
- `test/watch-values.test.ts`: a bounded adapter that skips addresses: a drain on a complete row alerts while another
  row is incomplete, an adapter catching up at the same block raises nothing; settle passes (a part that answers on
  the second pass: the drain alerts in the same run; `BLAST_WATCH_SETTLE_PASSES=0`); a part that never answers for a
  row (the drain alerts, `incomplete`, `missing`); a held drop alerted at its second run (and the 15-minute
  confirmation run, pinned to the head); an adapter that went away (no false drain: `revalued`, `setupChange`); which
  parts answered (from the core, from its list, from its per-row marks, from what was stored; `tokenSelf: false`);
  pinning runs to the head, and a head that cannot be read (`staleChains`); alerts stored most important first;
  partial baselines end to end.
- `test/watch-discovery.test.ts`: discovery's sources: Sourcify on Base (once per chain, the alert's items marked
  `sourcify`, no Blockscout request, the chain's watchlists run only when something was found), the daily listing
  budget (no page asked when spent), a listing failure streak (one `error` alert, updated, ended by a run that lists),
  a Blockscout refusal falling back to Sourcify in the same run, `maxEtherscanCalls: 0`, and the 30-minute minimum
  between Sourcify-path runs.
- `test/watch-http.test.ts`: every route through a real server (validation, bounds, auth, cross-site writes, rate
  limits, secrets never listed, URLs encrypted, names stored plain and migration 132, route metadata).
- `test/watch-cli.test.ts`: every command in a child process, including terminal-unsafe characters in names and
  regexes.
- `test/watch-web.test.ts`: the browser module's helpers (edit-form semantics, run notes, held, incomplete and
  unmeasured alert texts, discovery item labels and the card's last run with its errors, Run now's params, names from
  a share link's label) and its static rules (no inline handlers or styles, own ids and imports, theme colors, no
  control disabled during a request, row buttons named after their item).

Live, on a copy of the index (`BLAST_DB=<copy>`): `watch add --name V --preset vyper-2023 --run`, then index a
missing clone (`discover addresses <address>` and `fetch --limit 1`, or `POST /api/index`) and `watch run <id>`; for
webhooks, run a receiver on 127.0.0.1 with `BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE=1` for that run only. Results of the last
live checks (2026-11-26, Ethereum, all eight features loaded).

Drains with incomplete values, the valuation setup, the scheduler (the Vyper preset every 5 minutes, scheduled runs,
each at a fresh head block):

- Baseline at block 26,498,567: 607 deployments, $98.8M, **3 passes** took the incomplete values from 591 to 519 to
  292 (cold caches, 10 minutes in all).
- Drains simulated by raising 9 baseline references 50x: head and tail rows, Curve pools and other contracts, clones
  and not, among them `0x79f21bc3…` ($15.5M, the one a single-pass run held) and two rows that kept their incomplete
  parts (one without holdings, one without the core's own valuation).
  - Run 2, at block 26,498,687: 3 passes (516, 251, 181 incomplete), **6 drains alerted** from complete values, 3
    held. The next run was brought forward to the 5-minute interval (15 minutes at most).
  - Run 3, the confirmation run at block 26,498,771: 4 passes (395, 194, 82, 28 incomplete), **the 3 held drains
    alerted** (their values were complete by then).
  - Every simulated drain was alerted within two runs. A single pass, holding every drop to an incomplete value, had
    left 410 to 513 rows incomplete per run and raised nothing for most of them.
  - Run times: 10, 11.7 and 13.8 minutes.
- `watch run 1` in the CLI with `BLAST_FEATURES=watch` (the valuation adapters and price source gone): 4 passes,
  **607 references taken again** (`valuation adapters removed: curve, erc4626, holdings, univ2; price sources removed:
  valuation-dex`), **0 value alerts**. Between the two stored lists, the earlier rule would have alerted **14 false
  drains** ($328k: rows whose value came from an adapter, such as `0x2fc52c61…`, $13.7k to $0).
- The scheduler is a service now. Under the earlier schedule, the tick sat queued in the scheduled lane behind
  another feature's `bytecode:backfill`, which had held it for 14 minutes and was not done. A watchlist due at 10:02
  was still waiting at 10:11. After the restart, the service submitted it at start (0.3 s). The next backfill ran
  beside the watch runs, which are in the default lane.
- Webhooks:
  - A test send to a receiver answering 1 MiB (plain `text/html`): read from its first 64 KiB, delivery `ok` (HTTP 200,
    1 attempt, the excerpt cut at 200 characters), failure count 0. To one answering a gzip body that decodes to 1 MiB
    (1,051 bytes on the wire): delivery `unconfirmed` (`too-large`: its status could not be read, the receiver may have
    accepted it), the webhook's last status `unconfirmed` (`failed` before that fix), failure count 0. Rechecked
    2026-11-26 on a local receiver (`watch webhook test`, a copy of the index); `test/watch-run.test.ts` pins both.
  - A signed test send to `/hook` verified; a tampered body and another delivery id did not.
- Discovery: `watch discover --chain ethereum --language vyper --pages 1 --factories 0 --fetch 0 --max-calls 1
  --no-runs` queued 2 newly verified contracts with **0 Etherscan calls**. Its alert lists each unnamed item by its
  short address once (`0x0424…88a9 newly verified · queued`).
- Names:
  - A watchlist created over HTTP with `evil\u202eRTL\u009bname\u001b[31m` was stored as `evil RTL name [31m`.
  - A share link whose label held U+202E prefilled "Watch this search" with `recheck evil label`.
- In the browser (my own tab, dark and light, desktop and 375 px):
  - the run notes (passes, values incomplete, drops held, values re-based and what changed) and the held-drop alert
    text;
  - no horizontal scroll at 375 px; Escape closes the dialog and gives focus back;
  - zero console messages.

Earlier checks (the same day):

- The Vyper 2023 preset with the drained msETH/ETH pool (`0xc897…0025`, an EIP-1167 clone) hidden: baseline of 606
  deployments ($92.6M at risk) at block 26,496,632, cold caches (8 minutes: two adapters timed out, so every value was
  incomplete: `unsettled` 606). The pool re-indexed through the queue (RPC only, no Etherscan call); the next run, at
  the same block: 607 deployments, exactly one `new-match` (the pool, clone of `0x6326…b43e`, factory
  `0xb9fc…90d4`), and no value alert although 114 values changed as the adapters filled in ($97.0M); the old
  run-level rule would have raised 22 false `value-up` alerts. Its webhook reached a local receiver (HTTP 200, 5 ms,
  1 attempt); the signature over `"<delivery>.<timestamp>.<body>"` verified, a tampered body and a replay under
  another delivery id did not.
- `watch discover --chain ethereum --language vyper --pages 1 --factories 2 --fetch 3 --max-calls 6`: the first walk
  caught up after one page (mark set), 2 newly verified contracts (two CurveStableSwapNG pools, Vyper 0.3.10), 1
  factory rescanned, 2 fetched, **3 Etherscan calls**, 76 s; the watchlist run it triggered found nothing new (0.3.10
  is outside the vulnerable range).
- In a running server (tick every 15 s): a new due watchlist was submitted by exactly one of four ticks (one
  `watch:run` job). That run failed on an RPC rate limit (HTTP 429, while another feature's backfill service used the
  same RPC key): one `error` alert, the retry set 15 minutes out. A `SIGTERM` during a run gave its lease back at once
  (the run recorded `interrupted: server stopped (SIGTERM)`); after the restart the watchlist was not "running" and
  Run now started at once.
