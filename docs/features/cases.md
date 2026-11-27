# Cases: coordinated disclosure, target by target

A query answers "who else runs this vulnerable code?" with a ranked list and a hash commitment. A **case** turns that
list into the work of coordinated disclosure: every affected deployment becomes a target that is contacted,
acknowledges, and mitigates (or does not), with an accountable, tamper-evident record that can be published once the
embargo ends. This is the part of the RFP ("What replaces Patch Tuesday?") that turns a dependency map into a
disclosure process with a public log.

- `src/features/cases/` (backend), `web/features/cases.js` + `cases.css` (browser), `test/cases*.test.ts`.
- Migrations `110-cases-tables`, `111-cases-log-append-only`, `112-cases-sources-meta`, `113-cases-flag-dismissal`.
- Tables `cases`, `cases_sources`, `cases_targets`, `cases_log` (all private: see "Security").

## How a case works

1. **Open it from a committed list.** From the search results ("Create case", the selected rows or all of them), the
   API (`POST /api/cases {"from": "<commitment id>"}`) or the CLI (`cases create --from <id>`). The rows of the stored
   result become targets (up to 5,000), each with a snapshot: value at risk at the list's block, the contacts, the
   controls (`extras.controls` when the controls enricher ran: the summary, the effective controller and its kind,
   which for a factory-made clone is the factory's admin, pause and kill state, upgradeability and the block; see
   "Snapshots"), name, team and rank. A case can also start empty; targets are added later by address (`chain:0x…`) or
   from another committed list.
   - **Contacts are read when targets are added, not taken from the query.** A stored result carries the contacts its
     enricher had at query time, and on a fresh or cold list that is mostly "pending": by design the enricher resolves
     from its caches and leaves the lookups to a background job. So the targets' contacts are read again from the
     contacts feature as they are now (through its result enricher, found in the core registry by its id: this feature
     imports nothing from it), plus the declared `securityContact`. Without the contacts feature loaded, the stored
     snapshot (or the declared `securityContact` alone) is kept. Each snapshot records when it was read (`asOf`) and the
     lookups still pending then; the answer's `warnings` say how many targets still lacked lookups (and the background
     job looking them up), and **"Refresh contacts"** (`POST /api/cases/<id>/contacts/refresh`, `cases contacts <id>`)
     reads them all again later: each target whose contacts changed gets a `target-updated` entry, its team follows the
     new answer unless a responder set it by hand, and the exports carry the new contacts and when they were read.
   - **A value at open the list did not have completely is left empty.** A bounded valuation adapter (holdings) leaves
     rows for later with the core's `skip()`, and the core then stores no answer for them: the committed figure is
     only part of their value (the alETH+ETH gauge, which holds only LP tokens, committed at $0 while it held $46.1M).
     Such a row, found by the list's own mark (`extras.valuation.incomplete`) or, unless the result says every value was
     `settled`, by an adapter that had answered some of the list's rows (or that a list warning names) having no answer
     for it at the list's block computed by the time the list was generated, gets no value at open but keeps the
     list's block: the next revalue values it **at that block** (see Job). The core's own gaps count the same: a row
     the list marks `valueIncomplete` (a balance or supply read the RPC did not answer, an own-supply price or cap it
     could not get) has no value at open. A list from a core that **lists its incomplete rows** (`unsettled`, present
     even when no row is core-incomplete) needs no check against the index: the rows it names have no value at open,
     every other row keeps its committed value (also when its valuation was never cached, `tokenSelf: false`, or was
     pruned since). In an older list without those marks that says it was not `settled`, a row with no core valuation
     cached at its block by the time the list was generated is treated as incomplete (the core caches only complete
     values, so its committed figure may lack a read). Rows of a chain the list did not value at all (`value: false`)
     have no value at open either. The answer's `unvalued`/`openIncomplete` and `warnings` say so.
   - A target added **by address** takes its name and declared contact from the contract, or for a proxy or clone
     (whose own row has neither) from the implementation it runs, as the query engine does. Its value at open is the
     index's stored valuation at the **newest block whose time is under 6 hours old** (the core's freshness rule for
     "latest"), adapters merged, by the core's value-at-risk rule, when every registered valuation adapter answered for
     it there. Only a valuation the core would reuse counts (`storedValuation`: computed under the current value rules
     with every price source registered now): a row of older rules, which a query would value again, is passed over,
     and the core's "none" is never second-guessed with the raw row. Never "the valuation computed last", which can be
     a historical replay. With no complete recent valuation the value at open stays empty (`unvalued` in the answer)
     and the target's first revaluation sets it; no valuation is fetched over the network while adding (the contacts
     feature may look up the top rows' contacts, within its own few-second budget).
2. **The first log entry records the list hash**, so the published log proves which list was committed, and when.
   The list's canonical commitment string is kept in the blob store (its sha256 is the list hash), so the case can
   still prove what the list held after the core prunes old stored results.
3. **Work the targets.** Status `new → contacted → acknowledged → mitigated`, or `unreachable`, `declined`,
   `not-affected`. A mitigated target names how: `patched`, `paused`, `migrated`, `funds-moved`, `upgraded`. Private
   notes and the team name are kept per target. Contact attempts, responses, notes and the disclosure itself are log
   entries; logging a contact attempt for a `new` target moves it to `contacted`.
4. **Move the case through its workflow**: `draft → notifying → mitigating → disclosed → closed`, one stage at a time;
   a step back (reopen) is allowed only to the previous stage and is logged as a reopen. Disclosure waits for the
   embargo (`embargoUntil`) unless forced, and the log records a forced disclosure. Closed cases are read-only.
5. **Revalue** (`cases:revalue` job) to see what is still exposed: it values every target at the latest block (or a
   given one), stores the values, and flags **funds-moved candidates**: targets whose value fell by more than 90%
   since the case opened. A flag is a suggestion for the responder to confirm (mitigation `funds-moved`) or dismiss;
   nothing is mitigated automatically, because a 90% drop can also mean the contract was drained (most of the 2023
   Vyper pools were). **A dismissal sticks**: the target is flagged again only when its value falls by more than 90%
   from its value when the flag was dismissed (another move of funds), or recovers to 10% of its value at open and
   then falls again. The case page shows "flag dismissed at $X" on such targets.
6. **Publish.** The public log (`/api/cases/public/<slug>`) shows only hashes until disclosure, then the full log with
   every private field replaced by a salted commitment. The private record exports as JSON or Markdown.

## The hash-chained log

Every state change appends an entry automatically (`case-created`, `case-updated`, `status-changed`, `targets-added`,
`target-updated`, `revalue`); people add `contact-attempt`, `response`, `note` and `disclosure` entries. Entries are
never updated or deleted: two SQLite triggers refuse it (anyone with write access to the file can drop them; the hash
chain is what makes that evident).

```
hash = sha256(canonicalJson({ caseId, seq, at, actor, kind, target, body, prev }))
  prev    the previous entry's hash (64 zeros for entry 1)
  target  "<chainId>:<address>" or null
  body    the entry's body with each private field replaced by { "$private": sha256(canonicalJson({ salt, value })) }
```

`canonicalJson` is the core's (`src/util/json.ts`). Private fields hold plaintext in the database with a 128-bit
random salt each, so:

- after disclosure anyone can recompute **every** hash from the public JSON (private fields included, as their
  commitments) without learning what they said; the salt keeps short values (an email, "ok") from being guessed;
- the operator can still prove a private field later by revealing its value and salt (both are in the private export).

A dismissal is a `target-updated` entry `{fundsMovedFlag: "dismissed", dismissedAtUsd}` (the value it was dismissed
at); a revalue entry adds `dismissedCandidates` (candidates left down because they were dismissed) and `openValuesSet`
(targets whose value at open it set) when they are not zero.

A contacts refresh is a `target-updated` entry `{contacts: "<team (confidence): kind value; ...>", team?: [old, new]}`
per target whose contacts changed. A `targets-added` entry adds `openIncomplete` (list rows whose committed value was
incomplete; their value at open is `null` in `targets`), and a revalue entry `incomplete` (values only partly known:
not stored) and `openPending` (rows still without a value at open) when they are not zero.

Private fields: `summary` (case-created, case-updated), `notes`, `team` and `contacts` (target-updated), `to` and
`note` (contact-attempt), `text` and `from` (response), `text` (note). Contact attempt `outcome` is an enum and `channel` a
plain name (no `@`, `:` or `/`), so no contact detail reaches the published log through them; `actor` may not contain
`@` either.

**Verify** (`GET /api/cases/<id>/verify`, `cases verify <id>`) recomputes the chain and reports the first broken link:
a missing or out-of-order entry, a `prev` that is not the previous hash, a hash that does not match its content, or a
case row whose recorded head disagrees with the log (entries removed or added at the end). A consistent rewrite of the
whole chain is caught by **anchors**: hashes published earlier (`?anchor=<seq>:<hash>`, `--anchor`) must still be in it,
which is why the public log publishes the entry hashes from the start.

## The public log

`GET /api/cases/public/<slug>` (JSON), `.json` (download), `.md` (plain text). The slug is 26 random base32
characters (130 bits), unrelated to the case id. It is a **public route** (no API token needed), GET only, 60 requests
per minute per IP.

| | Before disclosure (draft, notifying, mitigating) | After (disclosed, closed) |
|---|---|---|
| shown | committed list hashes and times, target count, entry `seq`, `at`, `kind`, `hash`, head | title, severity, status, dates, lists (hash, rows, blocks, version, partial), targets (chain, address, name, status, mitigation, values at open and now, timestamps), every entry with its committed body, `caseId` (needed to recompute hashes), the hashing rule |
| never | title, summary, notes, addresses, names, contacts, actors, case id | summary, notes, team names, contacts, contact-attempt `to`/`note`, response `text`/`from` (only their commitments), controls |

Stepping a case back from `disclosed` to `mitigating` hides the contents again. The canonical list itself is not
published (it may name deployments outside the case); the private export carries it.

## Metrics

`GET /api/cases/<id>/metrics`, the case page, `cases show`:

- counts by target status and by mitigation;
- **time to first contact, acknowledgement and mitigation**: median and p90 (linear interpolation), measured from when
  the target entered the case, so a slow start counts too. First contact is set the first time a target becomes
  contacted, acknowledged, declined or mitigated; acknowledgement on acknowledged, declined or mitigated; mitigation
  while mitigated (cleared if it stops being mitigated);
- **value**: at open (sum of the committed values), now (the latest revalue where there is one, else the value at
  open), still exposed (latest value of targets neither mitigated nor not-affected), mitigated (value at open of the
  mitigated targets), number revalued, funds-moved candidates;
- a **daily series** of cumulative contacted, acknowledged and mitigated value (and counts), from the day the case was
  opened to today (or the day it closed); cases older than 400 days use wider buckets. The case page draws it as
  stacked columns (mitigated, acknowledged but not mitigated, contacted without an answer), with a keyboard-readable
  readout and a table view.

## HTTP API

All under `/api/cases`. POST and PATCH are writes (admin token when `BLAST_ADMIN_TOKEN` is set). Every route has a
`describe` and JSON Schema metadata (`params`, `query`, `body`, `response`) for the OpenAPI listing. Write bodies may
carry `actor` (who is acting; default `api`, or `web` for the signed-in browser).

| Method and path | What |
|---|---|
| `GET /api/cases?status=&severity=&limit=&offset=` | list (status may be `open`), with counts; each case has `embargoUntil`, `disclosedAt`, `closedAt` |
| `POST /api/cases` | create: `{title, severity?, summary?, embargoUntil?, from?, targets?: [[chainId, address]], ranks?: [n], limit?}` → `{case, added, capped, unvalued, openIncomplete, contactsPending, contactsJobs, warnings}` (rate 30/min) |
| `GET /api/cases/stats` | counts by status and severity, `openNewTargets` (the nav badge) |
| `GET /api/cases/by-target/<chain>/<address>` | the cases that include a contract, with its status in each |
| `GET /api/cases/public/<slug>[.json\|.md]` | the public log (public route, 60/min) |
| `GET /api/cases/<id>` | the case: fields, sources, target counts, allowed moves |
| `PATCH /api/cases/<id>` | `{title?, summary?, severity?, status?, embargoUntil?, force?}` |
| `GET /api/cases/<id>/targets?status=&flagged=1&sort=rank\|value\|now\|updated\|status&limit=&offset=` | targets, paged; any other `sort` is a 400 |
| `POST /api/cases/<id>/targets` | add `{from, targets?, ranks?, limit?}` or `{targets}` → `{added, skipped, total, unvalued, openIncomplete, contactsPending, contactsJobs, warnings}` (30/min) |
| `POST /api/cases/<id>/contacts/refresh` | read every target's contacts again from the contacts feature → `{targets, changed, pending, jobs, asOf, notes}`; **409** for a closed case or without the contacts feature, **503** when the lookup failed (nothing stored) (10/min) |
| `PATCH /api/cases/<id>/targets/<chain>/<address>` | `{status?, mitigation?, notes?, team?, dismissFlag?}`; targets carry `fundsMovedCandidate`, `fundsMovedDismissedAt`, `fundsMovedDismissedUsd` |
| `GET /api/cases/<id>/log?after=&before=&limit=&order=asc\|desc&target=<chain>:<address>` | entries (plaintext: private view) |
| `POST /api/cases/<id>/log` | `{kind, target?, body}`: contact-attempt `{channel, to?, outcome, note?}`, response `{text, channel?, from?}`, note `{text}`, disclosure `{text?, url? (https)}` (120/min) |
| `GET /api/cases/<id>/metrics` | metrics and the daily series |
| `POST /api/cases/<id>/revalue` | start `cases:revalue` `{block?: "latest" \| number}`: 202 with the job; 200 `{deduped: true}` with the same revalue already queued or running; **409** for a closed case, or when a revalue at another block is queued or running (`{error, job, jobStatus, block}`); 400 for a block number on a multi-chain case or a case without targets (10/min) |
| `GET /api/cases/<id>/export.json`, `.md` | the full private record, as a download (30/min) |
| `GET /api/cases/<id>/verify?anchor=<seq>:<hash>` | recompute the chain (30/min) |

Ids are `case_` + 16 random base32 characters (80 bits). Path captures are strict (`case_[a-z2-7]{16}`, `\d{1,10}`,
`0x[0-9a-fA-F]{40}`), every value is bound as an SQL parameter, and every write checks sizes: title 200 characters,
summary 20 KB, notes 5 KB, entry text 5 KB, a manual entry's body 16 KB, 5,000 targets per case and per request.

## Job

`cases:revalue {caseId, block?: "latest" | number}`: one per case at a time (dedupe key: the case id). The same request
joins the queued or running job; one for another block is refused (409 over HTTP, an error in the CLI) rather than
answered with the other block's job. Submission checks what would otherwise fail at run time: the case exists, is not
closed, has targets, and a block number goes with a single-chain case (400).

- **Values.** 100 targets at a time per chain with the core's `valueChain` (core value plus the registered valuation
  adapters, cached; on a core without it, `valueAt` plus the adapters run in the feature), combined the way a query
  combines a row (adapters' assets are held value; value at risk is the larger of held and issued, the core's
  `valueAtRisk`), so they compare with the committed values at open.
- **Incomplete values are not values.** A value some registered adapter did not answer for (the core names it in
  `unanswered`, or there is no stored answer at that block: it skipped the address, timed out, or failed this time) is
  only part of the address's value: it is not stored, raises no flag, and is counted as `incomplete` (the next revalue
  asks again). The core's own gaps count too: a value the core reports incomplete (`valueChain`'s `incomplete`: a
  balance, `balanceOf` or `totalSupply` read the RPC did not answer, an own-supply price or cap it could not get) is
  what was read, not what the address holds (a dropped `eth_getBalance` reads as $0), so it is not stored, raises no
  flag and counts as `incomplete` the same way; a list row still without a value at open whose value at the list's
  block is such a value stays `openPending`.
- **A failure is a gap; only "cannot run here at all" is left out.** An adapter that failed this time
  (`Valuation adapter <id> failed on <chain>: ...; its addresses are valued again next time.`: an HTTP 5xx, the
  network, a rate limit, used-up credits, the Blockscout credit reserve or hourly background budget, a refused key) or
  ran out of time (`... timed out after S s on <chain> and returned nothing`, or an older core's `failed on <chain>:
  timed out after S s`) is held to answering: the values it did not reach are incomplete, in a revalue as at case open.
  Its part can be most of a value (a target holdings valued at $50,000 would read $0 without it, and be flagged). Only
  an adapter the core says cannot run on the chain at all, as configured (`ChainValuation.unavailable`, warning
  `Valuation adapter <id> cannot run on <chain>: ...`: holdings with no Blockscout route to the chain, no key and a
  public instance that challenges, or a key whose plan lacks the chain) is left out of the adapter checks: it answers
  nobody there at any block, so holding it to answering would leave every value on that chain unstored for good; the
  value is then what the other sources give. On a core without `valueChain` the feature runs the adapters itself and
  reads the same marker (`unavailable: true` on the adapter's error). A core older than the marker words every
  failure `failed on`: those values are then left as they were, never flagged.
- **Values at open at the list's block.** A list row with no value at open but a list block (its committed value was
  incomplete) is first valued at that block (the same values when the revalue is at that block); a complete value
  there becomes its value at open, and this run's value can flag it at once. Still incomplete there: `openPending`, no
  value at open, no flag. A target added by address with no value at open takes this run's value (and is not flagged
  by this run), as before.
- **One block per chain.** The first chunk resolves `latest` and every later chunk of that chain is valued at that same
  block (a head that moves between chunks would otherwise split one case across blocks). A value that comes back at
  another block is not stored (a warning says so). The entry's `blocks` is therefore exact.
- **Responders keep working while it runs.** The values are written in one transaction that re-reads the case and each
  target first: a target mitigated or set not-affected meanwhile is not flagged, a flag dismissed meanwhile stays
  dismissed, and a case closed meanwhile gets nothing written (the job fails: "The case was closed while it was being
  revalued, so nothing was stored").
- **Flags** (`nextFlag`): never for mitigated or not-affected targets or under $1 at open; raised below 10% of the value
  at open unless dismissed; a dismissed one comes back only after another fall of more than 90% from the dismissed
  value, or after recovering to 10% of open and falling again. A target with no value at open gets this run's value
  as its value at open and is not flagged by it.
- It checks the signal between chunks, reports progress, and appends one `revalue` entry (`requested`, `blocks`,
  `targets`, `revalued`, `failed`, `openUsd`, `nowUsd` (over the targets with a value at open), `fundsMovedCandidates`,
  and `dismissedCandidates`, `openValuesSet`, `incomplete`, `openPending`, `aborted` when set). A chain that fails is reported in `warnings` and skipped. The job's result and
  log carry counts, never addresses. It spends no Etherscan calls.

## CLI

Group "Cases". Write commands record the actor `cli` unless `--actor` names someone.

```
cases list [--status S] [--severity S] [--json]
cases create [--from <commitmentId>] --title T [--severity S] [--limit N] [--target C:ADDR ...] [--summary S|--summary-file F] [--embargo DATE]
cases show <id> [--limit N] [--json]
cases set <id> [--status S] [--title T] [--severity S] [--summary S] [--embargo DATE|none] [--force]
cases add <id> [--from <commitmentId>] [--limit N] [--target C:ADDR ...]
cases contacts <id> [--json]                            # read every target's contacts again (Refresh contacts)
cases target <id> <chain> <address> [--status S] [--mitigation M] [--note N] [--team T] [--dismiss-flag]
cases log <id> [--kind K --body JSON [--target C:ADDR]] [--limit N] [--json]
cases revalue <id> [--block B]
cases export <id> [--public] [--format md|json]
cases verify <id> [--anchor SEQ:HASH ...] [--json]      # exit 1 at the first broken link
```

`cases target --note` appends a dated line to the private notes; `cases log` without `--kind` prints the log as plain
text (control and bidirectional-override characters removed; the Markdown escaping is for the exports only). JSON
(`--json`, `cases export --format json`) is printed with the characters JSON leaves raw (C1 controls, bidi and
zero-width characters, U+2028/9) escaped (`termJson`: lossless, and nothing in a contract name can drive the terminal);
on a terminal every line is printed through `termText` too.
`cases revalue` runs the job and waits for it by reading its row, so it also follows a revalue of the same case and
block that the server (another process) already had queued or running, and prints its result; a revalue at another
block in progress is an error naming that job.

## Web

- **Result action "Create case"** (`cases:create`): the selected rows, or every row when none is selected, of the
  committed list on screen; a dialog asks for title, severity, embargo and private summary, then opens the case.
- **View `#/cases`**: the cases with status and severity filters and counts; the Embargo column says "disclosed <when>"
  (and "before the embargo ended" when it did) once a case is disclosed. **`#/cases/<id>`**: the workflow stepper and
  buttons (disclosure and closing ask for a second click), embargo countdown and editor, metrics tiles, the chart
  (stacked columns, hover or arrow keys for a day's numbers, a table view), the targets table (inline status and
  mitigation selects, funds-moved Confirm/Dismiss and "flag dismissed at $X" with when it comes back, "not valued yet"
  with why for a target with no value at open, the controls line under each contract (summary, what can be done, the
  controller as a tooltip), private notes, contacts: the team's routes first, what one contract declares for itself
  marked "declared:", websites marked, "lookups pending" when they were, links that are only `mailto:` or `https:`;
  over the table when the contacts were read and **Refresh contacts**; paging, filters, add targets, with the answer's
  warnings in a toast), the log (add entries, hashes with copy, "Verify chain", older entries; logged contacts shown
  as private text), exports, and the public link ("Copy public link" says what the log shows at the case's status).
  No horizontal page scroll at 375 px: the table scrolls inside its frame and long private notes in the log are
  clipped to the column.
- **Keyboard**: buttons that start work (Revalue now, Refresh contacts, Verify chain, the workflow buttons, older log
  entries, the forms' Save and Add) stay focusable while it runs (busy and `aria-disabled`; a second press is ignored),
  and focus comes back to the same control after the page is redrawn ("Revalue now" when its job ends), never to the
  page body. A target's stacked contact links (an email above a website) are each at least 24 px tall (WCAG 2.5.8).
- **Screen readers**: the page's sections are not live regions (a re-render would read whole blocks aloud, as the
  head used to on every load); they are `aria-busy` while they load, actions report through the app's toast, and a
  one-line status reports filter and paging changes ("12 targets shown, page 1 of 1").
- **Drawer section "Cases"**: the cases that include the contract, with its status in each.
- **Nav badge** on Cases: targets still `new` in open (not closed) cases; its label ("1,000 targets still new in open
  cases") is the badge's tooltip and screen-reader text where the core supports badge labels.

Everything is escaped through `html`; the module and stylesheet follow the app's CSP (no inline styles or scripts) and
light/dark tokens. The chart uses a one-hue ordinal ramp (validated: monotone lightness, one hue, light end at least
2:1 against the card in each mode).

## Security

Case data is embargoed vulnerability information.

- The public route shows only what the table above allows; tests assert that titles, summaries, notes, contacts,
  replies, team names, addresses, names, actors and the case id do not appear in its JSON or Markdown before
  disclosure, and that private fields do not appear after.
- Error messages never quote stored values. Non-HTTP errors in a handler are logged without their message (SQLite
  messages excepted: they name tables, never values) and answered with a generic 500. Job logs and results hold
  counts only.
- Contract names, contacts and labels are attacker-controlled: escaped in the web module, backslash-escaped in
  Markdown exports (no live links, images, HTML or extra table cells; multi-line text as code blocks), and stripped of
  C0 and C1 control, zero-width and bidirectional-override characters in the Markdown exports (the public `.md` log
  is served as text/plain: a name with U+202E would reverse the rest of its table row) and in CLI output.
- Contacts read again are a private field of the log (published only as a salted hash); the contacts feature is called
  through the registry and never sees anything but the targets' chain and address (and their declared contact).
- The `cases*` tables are private. Dataset exports must leave them out; backups that include them must be protected
  like the embargoed information they hold.

## Snapshots

- **Contacts**: `{from, team, list: [{kind, value, source, scope?, note?}], securityTxt, confidence, securityContact,
  asOf, pending, job, reachable}` from the contacts feature's answer (`extras.contacts`, read when the target was added
  or at the last refresh; from the stored result when the contacts feature is not loaded), plus the declared
  `securityContact`; else the `securityContact` alone. `scope: 'contract'` marks what one contract declares for itself
  (it reaches whoever deployed it, not the team); `note: 'website'` a website. Snapshots stored before `asOf` existed
  lack it and the fields after it.
- **Controls**: from `extras.controls`, the keys `summary`, `ownerKind`, `controller`, `controllerKind`,
  `controllerText`, `paused`, `killed`, `pausable`, `upgradeable`, `asOfBlock`, `error` (the controls enricher's row
  view), and the full probe shape's `owner`, `admin`, `proxyAdmin`, `pendingOwner`, `factoryAdmin`, `killable`,
  `proxy`, `asOfTime`, `notes` when present. At most 8 KB: long lists (a Safe's owners, nested controllers) are dropped
  first, then nested objects; the summary is always kept.

## Limits

- 5,000 targets per case (a longer list is capped to its top 5,000; the response says `capped`).
- Commitment lists over the request size cap: the web sends ranks instead of pairs above 2,000 selected rows.
- "Value now" for a target never revalued is its value at open.
- The time-to metrics measure from when a target entered the case, not from when notification began.
- Mitigations reflect the current state: a target that stops being mitigated leaves the mitigated series.
- Revalue does not run on closed cases. Nothing schedules it; run it from the case page, the API or the CLI.
- Values at open are the committed values, except rows the list did not value completely (see "How a case works").
  Lists committed before the core counted value at risk as the larger of held and issued (it used to add them) carry
  the summed figure, up to twice what a revalue now reports for pools and backed tokens whose own token is priced;
  open a case from a fresh query to compare like with like.
- A list committed before the core stored adapter answers per block, or whose answers were cleared since, cannot show
  which rows an adapter skipped: its rows keep their committed values (unless the valuation feature marked them).
- Contacts are as last read: nothing refreshes them on its own ("Refresh contacts" when a background lookup is done).

## Testing

```
node --disable-warning=ExperimentalWarning --test test/cases*.test.ts
npx tsc --noEmit -p .
```

- `test/cases.test.ts`: the model (creation from commitments of every storage format, subsets, caps, validation,
  workflow, embargo, target lifecycle, manual entries, targets by address: newest recent valuation, clones named after
  their implementation, adapters merged, the value-at-risk rule), the hash chain (independent recomputation,
  tampering: an edited body, a re-hashed entry, removed entries, anchors), metrics, revalue (flags, dismissals that
  stick, changes made while a revalue runs, a case closed meanwhile, one block per chain, values at open set by the
  first revalue, submission checks, adapters, failures, the job on the real valuation served from its cache), the
  controls snapshot, plain-text log lines, exports and the public log's privacy.
- `test/cases-http.test.ts`: every route over HTTP, revalue's answers (409 for a closed case or another block in
  progress, with details; 200 joining the same one; 400 for a block on a multi-chain case), the public route's
  privacy, tokens (private routes need the API token, writes the admin token, the public log none), and that internal
  errors leak nothing.
- `test/cases-cli.test.ts`: the CLI end to end in child processes (help, lifecycle, plain-text log, revalue, joining a
  revalue another process queued and refusing one for another block, export, verify exit codes).
- `test/cases-contacts.test.ts` (cases and contacts loaded): contacts read now at creation instead of the stored
  result's pending snapshot (the team directory's Curve route included), the warnings, Refresh contacts (what changed,
  one private entry per changed target, a hand-set team kept, the public log's salted hashes, closed cases), over HTTP.
- `test/cases-valuation.test.ts` (registers a valuation adapter): rows an adapter had not answered for by the time
  the list was made get no value at open (and the creation says so), lists that show no sign of an adapter and
  `settled` results are left alone, the valuation feature's own mark, the revalue's pass at the list's block and its
  flags, incomplete values neither stored nor flagged, targets added by address, and which adapters are left out of the
  checks (only one that cannot run on the chain at all: `stored.ts` `unavailableAdapters`).
- `test/cases-valuation-unsettled.test.ts`: a list from a core that lists its incomplete rows (`unsettled`): the rows it
  names have no value at open, the others keep their committed value.
- `test/cases-revalue-core-gaps.test.ts` (mocks the RPC): the core's own gaps in a revalue on the real valuation. A
  dropped `eth_getBalance` is no value: not stored, no flag (the latest value stays as it was), a list row without a
  value at open stays `openPending`, and the next revalue asks again.
- `test/cases-adapter-failures.test.ts` (cases and valuation loaded, fetch mocked): adapters that could not answer this
  time on the real valuation, the real holdings adapter and the core's Blockscout client. An adapter's HTTP 5xx and
  holdings turned away by the hourly background budget leave a target valued at $50,000 as it was (not stored at $0,
  no flag), and the next revalue asks again (a complete value is stored, and a real fall flagged); holdings on Base,
  which the key's plan lacks (or with no key at all), is left out as before.
- `test/cases-web.test.ts`: what the browser module must keep without a browser (no live sections, the badge label,
  the disclosure wording, the contacts cell and Refresh button).

Try it on a copy of the index: `BLAST_FEATURES=cases BLAST_DB=<copy> npm run serve`, run the Vyper 2023 preset, select
rows and press "Create case".

## Live check of the integration fixes (2026-11-26, on a copy of the live index; cases, contacts and valuation loaded)

- The Vyper preset at block 17,802,130 on a cold copy: list `e23444afd4926369`, 500 rows, $970.3M, "holdings did not
  get to 287 of 607", every row's stored contacts pending (job `a6a7…c747`). A case opened 2 minutes later with the
  old code: 115 targets without contacts ($317.5M at open), CRV/ETH "none known", the alETH+ETH gauge `0x12dc…5342` at
  $0; the plan for the same list: 87 unreachable rows.
- The same list with the fixes: the creation answered `openIncomplete: 227` (rows holdings had not answered for by
  then) and `contactsPending: 84` with both warnings; 87 targets without a route, as the plan; CRV/ETH reaches
  `security@curve.finance`. The first "Revalue now" (latest block 26,496,436, real RPC and Blockscout): value at open set
  for all 227 at block 17,802,130, the gauge at $46,083,946 (what `GET /api/contract/1/0x12dc…?block=17802130` says)
  and flagged at $0 now, the four drained pools flagged, 71 values left as they were because holdings did not finish
  them at the latest block, $1.058B at open in all.
- "Refresh contacts" on the old case: 500 read again, the Curve contact on row 7 of its Markdown export, one private
  `target-updated` per changed target, chain verified; after an early disclosure the public JSON has every logged
  contact as `{"$private": …}` and no contact string. The list's Embargo column read "disclosed just now (before the
  embargo ended)" and "Copy public link" said the log shows the full record.
- Browser (own tab): live regions on the case page are only the one-line status and the app's toast; a filter change
  announced "500 targets shown, page 1 of 5." (31 characters, where the head used to read 425); no horizontal scroll
  at 375 px; the nav badge reads "1,000 targets still new in open cases". No console errors. Etherscan calls: none.

## Live check (2026-11-25, on a copy of the live index)

- The Vyper preset at block 17,802,130 through `POST /api/query`: 607 deployments, 500 returned, $965.1M, commitment
  `f1410ac866db3a7b` (stored compressed, read through `readCommitment`). A case from it: 500 targets, $965.05M at open.
- Worked six targets through contact, acknowledgement and mitigation (API and browser), then `cases:revalue` at the
  latest block (26,495,257): 500 of 500 valued in 14.1 s, $965.1M at open → $120.5M now, **145 funds-moved
  candidates** ($629.4M at open → $6.7M). All four pools drained on 2023-07-30 were flagged: CRV/ETH $46.54M → $57.0k,
  alETH/ETH $15.85M → $0, pETH/ETH $11.50M → $8.7k, msETH/ETH $1.56M → $0. 316 targets under $1 at open are never
  flagged, and the two mitigated targets were not flagged (one fell from $80.5M to $31.6k).
- Tampering: the triggers refused a direct edit; with them dropped, changing entry 5's outcome made `verify` (API and
  CLI, exit 1) report "broken at entry 5: hash does not match the entry's content"; restoring it verified again.
- The public log before disclosure had only list hash, target count and 28 entry kinds, times and hashes (no title,
  summary, notes, contacts, addresses, actors or case id). After an early (forced) disclosure in the browser it had
  35 entries, the first 34 with the hashes published before, no private string, and all 35 hashes recomputed in the
  browser with WebCrypto.
- Etherscan calls: none.

## Live check of the fixes (2026-11-26, on a copy of the live index)

- A case of the top 250 of the Vyper list (`f1410ac866db3a7b`), revalued at the latest block through real RPC in
  6.9 s: all 250 targets at one block (26,495,547). CRV/ETH, set mitigated while the job ran, was not flagged; asking
  again joined the job (200), asking for block 18,000,000 got a 409 naming it. 145 candidates, alETH/ETH and pETH/ETH
  among them.
- alETH/ETH's flag dismissed (at $0): the next revalues left it down (`dismissed: 1`). pETH/ETH dismissed in the
  browser at its block-19,000,000 value ($13.2k) stayed down at the latest value ($8.7k).
- Added by address: the pETH/ETH clone took its implementation's name and its recent value ($8.7k); an address with no
  recent valuation came back `unvalued: 1` and its first revalue set its value at open.
- A block on a Base + Ethereum case: 400; a closed case: 409. While the server revalued at block 19,000,000, the CLI
  `cases revalue` for the same block waited for that job and printed its result; for `latest` it exited 1 naming it.
- The Vyper preset (top 25) with the controls feature loaded: 19 of the 25 targets' snapshots keep the effective
  controller, its kind and its chain (16 of those summaries end at the pools' factory admin); the earlier key list
  kept none of the controller fields.
- At 375 px the case page no longer scrolls sideways (scrollWidth 375; the old rules gave 819 and 526).
