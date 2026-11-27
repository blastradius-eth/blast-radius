# contacts: who runs each affected contract, and how to reach them

A ranked list of vulnerable deployments is only useful if you can reach the people behind each one quickly. The
contacts feature finds, records and ranks contact routes for every contract in a result, names the team behind it,
and groups the list by team, so one message covers every deployment a team runs: the **notification plan**.

It answers, per contract: *which team is this, how sure are we, and what is the fastest way to reach them?* Every fact
carries its provenance (the source, the URL it was read from, when), because a disclosure coordinator has to judge
whether a contact is current before sending an embargoed report to it. And because the list itself is a target list,
the feature never lets a contract's own claims redirect a team's report, never spends more than a fixed amount of
anyone's API quota because of a query, and never tells a contract's author that a private query matched it.

| Part | Where |
|---|---|
| Backend | `src/features/contacts/` (`index.ts` registers everything) |
| Browser | `web/features/contacts.js`, `web/features/contacts.css`, `web/features/contacts/*.js` |
| Tests | `test/contacts.test.ts` (units, resolution, scopes, team factories, the team directory, plan, refresh, automatic lookups, enricher), `test/contacts-http.test.ts` (routes, jobs, CLI), `test/contacts-web.test.ts` (what the browser module must keep) |
| Migration | `120-contacts-tables` |

## Sources

Each source is cached in the feature's tables with its provenance and a TTL.

| Source | What it gives | How | Cache |
|---|---|---|---|
| Verified source | `@custom:security-contact` (the core's `securityContact`; a clone inherits its implementation's) | already in the index | the index |
| Blockscout metadata service | public name tags (`Curve: alETH+ETH-f Pool`), protocol tags (`Curve`, with an `appID`), the project website (`tooltipUrl`), Kleros Scout notes | `metadata.services.blockscout.com/api/v1/metadata?addresses=…&chainId=…`, 50 addresses a call | 7 days (3 days when untagged, 15 minutes after an upstream failure) |
| Blockscout address API | the address's name (token or contract name), ENS name, scam flag | `<instance>/api/v2/addresses/<a>`, one call each; **explicit lookups only** (the drawer, jobs you start) | 14 days |
| Contract creation | the account that created it, the factory when a factory did | Blockscout's Etherscan-compatible `getcontractcreation` (10 a call, free), then `etherscan(chainId).contractCreation` (5 a call) **only within an explicit budget, or the automatic allowance**. Until one of them answered, the deployer and creation transaction **Sourcify's cached answer** holds for the contract (`cachedSourcifyContract(...).deployment`, database only, never a request: `source: 'sourcify'`), so a contract Sourcify verified on a chain Blockscout cannot serve (Base, Polygon) still has its deployer | forever once known; Etherscan's "unknown" is retried after 7 days; Blockscout's "unknown" goes to Etherscan when a budget allows, and back to Blockscout after a day |
| security.txt (RFC 9116) | Contact, Expires, Encryption, Policy, Acknowledgments, Preferred-Languages, Canonical, Hiring | `https://<domain>/.well-known/security.txt`, then `/security.txt`, through `safeFetch` only | 7 days (3 when missing or invalid, 1 hour after a network error) |
| Manual registry | a team, website, contacts and notes, keyed by an exact contract or a family | people, via the view, the API, the CLI or a JSON import | until edited |

Every Blockscout request goes through the core's Blockscout client (`src/sources/blockscout.ts`, see
docs/ARCHITECTURE.md section 12): it picks each chain's route, paces each host for every caller in the process, and
holds the API key, which this feature never sees. What answers (measured 2026-11-26; re-check before relying on it):

| | Ethereum, OP Mainnet | Arbitrum | Base, Polygon |
|---|---|---|---|
| metadata service (tags, websites) | yes | yes | yes (one keyless host for every chain, `chainId` parameter) |
| address API (names, ENS) | keyless (`eth.blockscout.com`, `explorer.optimism.io`; busy contracts such as factories can take over 25 s); the PRO API as the fallback | with `BLOCKSCOUT_API_KEY` (the free plan includes it); keyless: Cloudflare challenge (403) | only with a key on a paid plan (Builder or above: the free plan dropped them on 1 Oct 2026); keyless: Cloudflare challenge |
| `getcontractcreation` | the same routes | the same | the same |

Provenance URLs are the client's and never hold the key. Where Blockscout has no route (Base and Polygon without a
paid plan, Arbitrum without a key), creators come from Etherscan (within the budget or the automatic allowance), tags
from the metadata service, and the drawer's note says why (`sources.blockscout.note`).

Lookups carry a priority for the client: the drawer and the CLI are `interactive`; jobs and the automatic lookups are
`background`, which stops using the PRO API when its credits fall below `BLAST_BLOCKSCOUT_CREDIT_RESERVE` or it spent
`BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR` in the last hour.

The keyless instances are rate-limited per IP and per endpoint (2026-11-26): the address lookups share 180 requests a
minute with the other `/api/v2` lookups, while `getcontractcreation` (`/api`) allows 10 an hour, with a reset of
several minutes once spent. A 429 **parks that endpoint** until the `x-ratelimit-reset` it sent (at most 15 minutes):
no request goes to it meanwhile, and the other endpoints carry on. The drawer and the CLI then move on to the PRO API
(with a key); background lookups never spend credits on a rate limit: the phase stops and the rest is left for a
later run (or for Etherscan, within its budget). A refusal (the key's plan lacks the chain, a refused key, low
credits) stops the phase the same way and is never cached.

**What is cached after a failure.** Only upstream failures: an HTTP 5xx, a time-out at the request's natural limit,
DNS or connection trouble, for 15 minutes (security.txt: an hour). A time-out we cut short to fit a query's or a
lookup's deadline, a cancelled job, a rate-limit park, a bot challenge and a request the client did not send (it skips
a host that keeps failing) are never cached, so the next lookup simply tries again. Jobs and explicit lookups retry cached failures at once; only the automatic in-query lookups wait out the
TTL.

## Team resolution

Per contract, highest first (`src/features/contacts/resolve.ts`):

1. **manual exact**: a registry entry for this `(chain, address)`.
2. **manual family**: implementation > factory > code hash > deployer. A factory-made contract also inherits the entries
   that name its factory (an exact entry for the factory, or the factory's own family): *a factory-created contract
   resolves to the factory's team*. An implementation is the root of its own family.
3. **Blockscout tag**: a protocol tag (the one whose slug is its `appID` when there are several), else a name tag's
   `main_entity`/`projectName`, else the `Team: thing` prefix of a name tag; on the contract itself, then on its factory,
   then on its implementation. Identifier-like tags (`Vyper_contract`) never name a team.
4. **security-contact domain**: the domain of the contact declared in verified source, unless it is a mailbox provider
   (gmail.com, proton.me, ...), a shared host (github.com, immunefi.com, ...) or a placeholder (example.com, *.test).
5. **deployer cluster**: the account that created the contract, named by its own Blockscout tag when it has one
   (`Curve: Deployer 2` → Curve.fi); a factory-made contract goes through its factory (the factory's deployer, else the
   factory itself). An untagged cluster is shown as `Deployer 0x12…ab` / `Factory 0x12…ab`.

A name that says nothing about who runs a contract is never a label or a team: a contract identifier
(`Vyper_contract`), a bare word (`Proxy`, `Token`), nothing, or an explorer's placeholder for a name it has no record of
(Blockscout's and Sourcify's `<unknown>`, `<unknown>:<unknown>`).

**Public CREATE2 deployers are no factory.** A contract created through a public deterministic-deployment contract
(the Foundry/Arachnid proxy `0x4e59…956c`, ImmutableCreate2Factory `0x0000…9497` and its keyless/inefficient
predecessors, the Safe singleton factory `0x914d…43d7`, the EIP-2470 singleton factory `0xce00…cf9f`, CreateX
`0xba5e…a5ed`, xdeployer's Create2Deployer `0x13b0…beF2`), or through any factory whose Blockscout tags mark a
deployment service (the generic "Contract Deployer" tag on a contract that creates contracts, or a name such as
"Create2: Factory", "CreateX Factory", "Singletonfactory") **and name no team**, counts as deployed directly by the
account that sent the transaction. A factory whose tags also name a team (a protocol tag, a name tag's entity or a
"Team: thing" prefix; a tag that names a deployment service itself names none) is that team's own factory: thirdweb's
TWFactory `0x5dbc…a2a0` carries "Contract Deployer" next to "Thirdweb: TWFactory" (entity thirdweb) and the protocol tag
"thirdweb", and its ~9,800 indexed children resolve to thirdweb. The list above stays public whatever its members'
tags say. The deployer contract names no team, lends no tags or registry entries, and is shown only as provenance
(`publicDeployer`, "created via" in the drawer and CLI). A registry entry keyed `factory` or `address` at a
tag-detected factory says it is a team's own factory after all; the registry refuses `factory`/`deployer` entries keyed
at a known public deployer (they would name the team of everyone who deploys through it).

**The team directory.** A trusted team (registry, Blockscout tag, tagged deployer) whose own sources name no channel of
theirs (no registry contact, no readable security.txt on a domain they name, no declared email at such a domain) also
gets the domains other trusted sources name for the same team key anywhere in the caches: the websites of cached
Blockscout tags that name the key (on any contract, factory or deployer account, any chain) and the registry's
websites and email domains, most named first, at most 2 after its own (`buildTeamDirectory`, read once per resolution
pass). CRV/ETH's own tags say "Curve.fi" with no website; when its creator is not known yet, nothing of its own leads to
Curve's security.txt, while the tags of hundreds of other Curve contracts name curve.finance and curve.fi. So a row
resolves the same whatever else is in a result: the Team column, the drawer, `GET /api/contacts/...`, the notification
plan and a case's targets agree. Only curated or registry sources feed it (never a contract's own declaration), a tag's
website is paired only with the key that same tag names (`tagTeams`), and the drawer's provenance marks such a domain
"named for this team by other contracts' tags or the registry" (`directory: true`).

Every candidate that names a *different* team is kept in `related` (a Curve factory pool tagged by Blockscout as
"Lido: Curve stETH-ETH Pool" resolves to its factory's team when the registry names it, with Lido related, or to Lido
from its own tag otherwise, with Curve related).

### Trust: whose claim is it?

The registry (people) and Blockscout tags (curated) are **trusted names**. A contract's `@custom:security-contact` is
**self-declared**: anyone can deploy verified code that matches a bug signature and declares any address, including a
lookalike (`security@curve.money`) or, as a third-party proxy of a tagged or registered implementation, an address of
their own next to a real team. So:

- **Grouping keys** (`team.key`). Trusted names share a name key across sources: "Curve.fi", "Curve", "Curve Finance"
  and the domain "curve.finance" all become `curve` (lower case, words joined by `-`, trailing generic words such as
  finance, fi, protocol, labs, dao, network dropped while more than one word is left). A team named only by a declared
  security contact is keyed by its **exact domain**, `domain:curve.money` (only a leading `www.` is dropped), so it can
  never join a trusted team's group, however its name reads. Bare clusters keep `deployer:0x…` / `factory:0x…`.
- **Contact scope** (`contacts[].scope`). `team`: the registry's contacts, a trusted source's website, the security.txt
  of a domain a trusted source names for the team (its websites, the registry's email and security.txt contacts), a
  domain-named team's own security.txt, and a declared **email** at exactly a trusted team domain (an attacker cannot
  receive mail at curve.finance; a URL on such a domain, such as a forum profile, is not promoted). `contract`:
  everything else one contract declares for itself: its own security contact, and the security.txt of a domain only
  that declaration names. A contract-scoped contact reaches whoever deployed that contract, never "the team", and the
  notification plan never merges it into a team's contacts, "Copy contacts" or a group's exports.

**Confidence** says how sure we are that the contacts reach the people responsible:

| | when |
|---|---|
| high | a manual team with a team contact route; a named team with an explicit team channel (a valid, unexpired security.txt on a trusted team domain, or a declared email at such a domain); or a team named by the contract's own declared security contact (it names both the team and the route for that contract) |
| medium | a named team otherwise (a contract's own foreign contact does not raise its team's confidence), or contact routes without a team |
| low | only a bare deployer/factory cluster, or nothing |

**Contacts** are ranked: the team's routes first (manual, then security.txt, then verified source, then Blockscout;
email before security.txt before Immunefi before URLs before chat handles), then what the contract declares for itself,
websites last (a website is not a contact route).

### `row.extras.contacts`

```jsonc
{
  "team": { "name": "Curve", "source": "blockscout", "key": "curve", "via": "factory", "ref": "protocol:0xb9fc…" } | null,
  "contacts": [{ "kind": "email", "value": "security@curve.finance", "source": "security.txt", "verifiedAt": 1795646000, "scope": "team", "note": "…"? }],
  "securityTxt": { "domain", "url", "contacts": [], "expires", "expired", "policy", "encryption", "canonicalMismatch", "signed", "issues": [], "fetchedAt", "scope" } | null,
  "labels": ["Curve: alETH+ETH-f Pool", "Curve"],
  "deployer": "0xf872…",          // who sent the creation transaction (for a factory pool: who called the factory)
  "factory": "0xb9fc…" | null,    // the team's factory; never a public CREATE2 deployer
  "publicDeployer": "0x4e59…" | null, // the public CREATE2 deployer it was created through (provenance only)
  "confidence": "high" | "medium" | "low",
  "reachable": true,              // at least one direct route, the team's or the contract's own (a website alone is not one)
  "related": [/* other teams the sources point at */],
  "pending": ["blockscout", "deployer", "security.txt", "declared-security.txt"],   // lookups not done yet
  "job": "3f55ee25f5efe99f"       // only on rows the chain's background lookup job is looking up
}
```

`team.source` is `manual | blockscout | security-contact | deployer`; `team.via` is `exact | self | implementation |
factory | code-hash | deployer`. `contacts[].kind` is `email | url | security-txt | immunefi | telegram | discord | x |
github | other`; `contacts[].scope` is `team | contract` (absent in results stored before scopes). `pending`:
`deployer` stays pending while only Blockscout has answered "unknown" (Etherscan may know); `declared-security.txt` is
the file of a domain only this contract's own source names, fetched only by an explicit lookup. The object is stored
with the result (the cases feature reads it from stored results) and the core's CSV export adds it as
`extra_contacts_<key>` columns. The notification plan is the better export for contacting teams: it resolves again from
the current caches, so lookups made after the query count, and it keeps team and contract contacts apart.

## Result enricher `contacts`

It must never hold a query up for long, never cost more than a fixed amount of anyone's quota (an API-token reader may
run queries: `POST /api/query` is not a write), and never tell an outsider what a query matched:

1. every returned row is resolved from the database and caches (500 rows in about 20 ms warm), yielding to the event
   loop every 250 rows so a 5,000-row result never holds up the server's other requests for all of it (the
   notification plan and the jobs resolve the same way);
2. only the top 50 rows whose Blockscout tags are not cached get network lookups during the query: batched metadata
   calls (50 addresses each), then security.txt for at most 3 domains **a trusted source names** for the teams (never a
   domain only a contract declares), all inside a 4.5 s budget (the core's enricher timeout is 20 s);
3. what is still missing (tags, creators, a trusted domain's security.txt) is added to the chain's **automatic-lookup
   queue** (`auto.ts`), drained by **one** `contacts:refresh {chainId, auto: true}` job per chain (dedupe key
   `auto:<chainId>`): a second query adds its rows to the queue the running job is draining instead of starting another
   job. An address already looked up is not queued again for 30 minutes. The auto job makes no Blockscout name calls,
   fetches no declared domain, and spends Etherscan only from **one process-wide allowance** (20 calls an hour by
   default, `BLAST_CONTACTS_AUTO_ETHERSCAN_PER_HOUR`, 0 to never), however many queries arrive. When the job finishes
   with rows queued just as it wrapped up, the `contacts:server` service starts the next one (a cancelled or failed job
   is not restarted). Rows the job is looking up carry `pending` and `job`;
4. `BLAST_CONTACTS_AUTO_LOOKUPS=off` turns 2 and 3 off: queries read the caches only and queue nothing (for private
   instances that must not reveal what they look at to any third party, Blockscout included). Lookups then happen only
   when someone asks: the drawer, "Look them up now", `contacts refresh`.

Jobs are queued only while a server runs: the `contacts:server` service marks server mode (services start only in
`serve`). In a CLI `query` the enricher queues nothing; its note says what to run instead (`contacts refresh
--commitment <list id>`). The note goes to `result.warnings` through the core's `ctx.warn` (on stderr for a caller that
passes none), and the web module also shows the background lookup as a banner from the rows' `job` field.

The cases feature calls this enricher through the core registry (by its id) to read its targets' current contacts when
targets are added and on "Refresh contacts" (docs/features/cases.md); it imports nothing from this feature.

## Job `contacts:refresh`

`POST /api/jobs {"type": "contacts:refresh", "params": {...}}`, the plan's "Look them up now", or (`auto`) the enricher.

| Param | |
|---|---|
| `chainId` + `addresses` | up to 5,000 addresses on one chain (chain names accepted) |
| `commitmentId` (+ optional `chainId`) | every row of a stored result, in rank order (multi-chain results: each chain) |
| `chainId` + `auto: true` | drain the chain's automatic-lookup queue (no other params; queued by the enricher) |
| `etherscanBudget` | Etherscan `getcontractcreation` calls allowed (5 addresses each); default 20, max 200 |
| `addressInfo` | Blockscout address-API calls (names, ENS); default 50, max 500 |
| `securityTxt` | security.txt domains to fetch; default 25, max 200 |
| `declared` | also fetch the security.txt of domains only contracts' own source names (each fetch tells that domain someone looked); default `true` for these explicit jobs, never for `auto` |
| `force` | ignore the caches |

Dedupe: one queued or running job per stored result (`commitment:<id>:<chain|all>`), one auto job per chain
(`auto:<chainId>`), and otherwise one per exact set of params. Order per chain: creation (factories first: they name the
code owner of every child; then direct deployments, then implementations, then factory children, whose creator only
names the pool's own deployer), Blockscout tags for the contracts, their factories, implementations and every creator
account (never a known public deployer), names, then security.txt. A lookup another refresh in the same process is
already making is skipped, so overlapping jobs never pay twice for the same address. Explicit jobs retry cached
failures. The signal is checked between units of work; progress is reported per unit; the result says how many
contracts got a team and a contact route (and, for `auto`, how much of the Etherscan allowance is left).

## HTTP API

All under `/api/contacts/`. Writes (POST, PUT, DELETE) need the admin token when `BLAST_ADMIN_TOKEN` is set, and the
core refuses them cross-site. Reads never reach the network or write to the caches. Every route has `describe`,
`summary` and JSON Schema metadata for the OpenAPI listing.

| Method and path | What | Notes |
|---|---|---|
| `GET /api/contacts/<chain id>/<address>` | the resolved contacts and **every source with its provenance**: the contract's own fields, every registry entry that applies (and through which key), Blockscout tags of the contract, factory, implementation and deployer, the address API answer, the creation record (with the public deployer it went through, if any, and the deployer's cluster size and a sample), and each security.txt domain with its scope, whether it is fetched automatically, and `directory: true` when the team directory named it | caches only (`lookup: {ran: false}`) |
| `POST /api/contacts/<chain id>/<address>/lookup` | look up what the caches lack now (Blockscout tags, creator and name, security.txt of the team's domains), then answer like GET with `lookup: {ran, ms, stoppedEarly, notes}`. `{"declared": true}` also fetches the security.txt of a domain only its own source names; `{"refresh": true}` ignores the caches | write; 8 s; no Etherscan; 20/min |
| `GET /api/contacts/registry?q=&kind=&chain=&limit=&offset=` | registry entries, newest first; `q` searches team, key, website, notes, and each contact's value and note (never the JSON around them) | `limit` up to 500 |
| `POST /api/contacts/registry` | add `{kind, chainId, key, team, website?, contacts?: [{kind, value, note?}], notes?}` | 201; 409 when the key already has an entry; 60/min |
| `GET /api/contacts/registry/<id>` | one entry | |
| `PUT /api/contacts/registry/<id>` | replace an entry (same body) | 404, 409 |
| `DELETE /api/contacts/registry/<id>` | delete | 404 |
| `POST /api/contacts/import[?replace=1]` | an export file `{"entries": [...]}` or a bare list (at most 2,000 entries, and the core's 256 KB body cap: the web view sends bigger files in parts, the CLI reads up to 4 MB); valid entries are upserted by key in one transaction, invalid ones reported by index; `replace=1` deletes the rest first, only when at least one entry is valid | 30/min |
| `GET /api/contacts/export` | every entry as `{"format": "blast-radius-contacts", "version": 1, "exportedAt", "entries"}` (compact JSON, attachment) | |
| `POST /api/contacts/securitytxt` | `{"domain": "curve.finance", "refresh"?: true}` (a host, an https URL or an email address): fetch through safeFetch, parse, cache | 10/min |
| `GET /api/contacts/teams?commitment=<id>[&format=json\|csv\|md]` | **the notification plan**: the rows of a stored result grouped by team identity, with summed value, the team's own contacts and security.txt, what single contracts declare for themselves (apart), related teams, confidence, and a summary (teams, reachable value, rows without a route, rows still pending) | 30/min |

Rate limits apply on servers with tokens or behind a proxy (the core turns them off on a plain local server).

## CLI

| Command | |
|---|---|
| `contacts show <address> [--chain C] [--offline] [--refresh] [--etherscan-budget N] [--json]` | team, confidence, contacts (marked when the contract declares them for itself), security.txt, deployer and its cluster, factory, the public deployer it was created through, labels, related teams, registry entries; looks up what is missing unless `--offline`; `--refresh` looks everything up again, declared domains included |
| `contacts add --team T (--address A \| --implementation A \| --factory A \| --deployer A \| --code-hash H) [--chain C\|any] --contact kind:value ... [--website URL] [--notes TEXT]` | add, or update the entry with the same key |
| `contacts list [--search TEXT] [--kind K] [--limit N] [--json]` | the registry |
| `contacts remove <id>` | delete an entry |
| `contacts import <file.json> [--replace]` | import (4 MB at most) |
| `contacts export [--out file.json]` | export (stdout, or a file written with mode 600) |
| `contacts securitytxt <domain> [--json]` | fetch and check a security.txt |
| `contacts plan <list id> [--json \| --csv]` | the notification plan (Markdown by default; control characters stripped) |
| `contacts refresh (<address> ... \| --commitment ID) [--chain C] [--etherscan-budget N] [--names N] [--securitytxt N] [--trusted-only] [--force]` | what the job does, in the foreground; `--trusted-only` never fetches a domain only a contract's own source names |

## Web

- **Team column** (`contacts:team`, after the core contact column): the team name, a confidence badge, and the best
  contact route: the team's own, else the contract's own, marked "declared:" (a link only when it is an https URL or a
  valid email); sortable by team.
- **"no contact" row badge** (`contacts:no-route`) on rows without a direct contact route, so gaps are visible.
- **Contacts drawer section** (`contacts`, order 15): team, origin, related teams, contacts with copy buttons (a "this
  contract only" badge on what the contract declares for itself), what is not looked up yet, the security.txt
  (expiry, Canonical mismatch, PGP signature, issues), deployer and its cluster, factory, the public deployer it was
  created through, labels, a "Sources and provenance" table, and an inline form to add or edit a registry entry for
  the contract, its implementation, factory, deployer or code hash. It reads the caches (GET); when sources are missing
  it runs one bounded lookup per contract and page (`POST …/lookup`, never a declared domain; a reader without the admin
  token gets a note instead). "Look up again" is the explicit lookup: everything again, the declared domain included.
- **Notification plan** result action (`contacts:plan`): a dialog grouping the result (or the selected rows) by team:
  deployments, value, the team's own contacts with copy buttons, security.txt, related teams, and apart from them a
  "Declared by single contracts only" box (each value with the contracts that declare it); a "Declares" column in each
  group's deployment table. "Copy contacts" copies the team's own contacts only. Copy as Markdown, download Markdown or
  CSV (`team_contacts` and `declared_by_this_contract_only` columns); "Look them up now" starts a `contacts:refresh`
  job for the list (it says it spends Etherscan calls and fetches declared domains) and redraws the plan when it
  finishes. Escape, the ✕ and a click on the backdrop close it; focus returns to the button. A group's deployment
  table scrolls inside its card (`.ct-listwrap`, which also contains the table's `.sr-only` header labels), and a group
  card never grows past the dialog (`min-width: 0` on the grid item), so on a 375 px phone the dialog never scrolls
  sideways, whichever groups are open.
- **Contacts view** (`#/contacts`): the registry, with search (kept in the URL), a filter by key kind, add, edit,
  delete (two presses), import (a JSON file up to 4 MB, sent in parts that fit the 256 KB body cap; importing again is
  safe, entries are upserted by key) and export (compact JSON, which the same view reads back). Focus is never lost:
  after Add/Edit it goes to the saved entry's Edit button (else Add entry), after a delete to the entry that takes its
  place (its Delete button; else Add entry), and "Entry deleted" is said in the view's status region.
- A **banner** while a background lookup job runs for the current result, and a link to the plan when it is done.

## Tables (migration `120-contacts-tables`)

| Table | Key | Indexes | Holds |
|---|---|---|---|
| `contacts_registry` | `id`; unique `(key_kind, key_value, chain_id)` | `team COLLATE NOCASE`, `(updated_at DESC, id DESC)` | manual entries; `chain_id` 0 = every chain; code hashes stored without `0x` |
| `contacts_sources` | `(chain_id, address, source)` | `(source, expires_at)` | Blockscout answers (`blockscout-metadata`, `blockscout-address`): status, normalized data, URL, fetched/expiry times, error |
| `contacts_deployers` | `(chain_id, address)` | `(chain_id, deployer)`, `(chain_id, factory)` | creation: deployer, factory (as recorded, a public deployer included), tx, block, source (`blockscout` or `etherscan`: who answered), URL. A creation read from Sourcify's cache is never stored here (it says `sourcify`) |
| `contacts_securitytxt` | `domain` | `expires_at` | status, final URL, parsed file, raw text (32 KB max), error, fetched/expiry times |

## Security

- **A contract's claims stay its own.** What a contract declares in its verified source (and the security.txt of a
  domain only it names) is contract-scoped: it is shown with that contract and marked, never merged into a team's
  contacts, "Copy contacts" or a group's exports, and a self-declared domain can never join a trusted team's group
  (`domain:<exact host>` keys). This defeats lookalike domains (`curve.money`, `curve-finance.com`) and third-party
  proxies of a tagged or registered implementation that declare an address of their own.
- **Queries reveal nothing to contract authors.** Automatic lookups (during a query, in the auto job, when a drawer
  opens) fetch security.txt only from domains a trusted source names (Blockscout tag websites, registry websites and
  email domains). A domain that only a contract's own source names is fetched only on an explicit action ("Look up
  again", "Look them up now", `contacts show --refresh`, `contacts refresh`, `contacts securitytxt`, a job you start):
  the request tells that domain's owner someone looked. `BLAST_CONTACTS_AUTO_LOOKUPS=off` stops automatic lookups
  altogether (Blockscout learns nothing either).
- **Queries spend a bounded amount.** A query can spend Etherscan calls, but only from the process-wide allowance of
  automatic lookups (20 an hour by default, `BLAST_CONTACTS_AUTO_ETHERSCAN_PER_HOUR`); one job per chain drains every
  query's rows; an address is not looked up again for 30 minutes; no Blockscout name calls. Reads (`GET`) never reach
  the network; the lookup route is a rate-limited write (admin token, never cross-site).
- **Public CREATE2 deployers name no team** (see Team resolution), so contracts strangers deployed through one never
  group under it, and its website is never taken for a team's.
- **Outbound fetches to URLs from data** (security.txt) go through `safeFetch` only: https, public addresses only (the
  check is pinned to the connection and repeated on every redirect), 32 KB, 5 s, 3 redirects.
- **Every contact value is untrusted.** Stored values are normalized and capped (team 120, website 200, contact 300,
  note 200, notes 2,000 characters; 20 contacts an entry; 2,000 entries an import). Email contacts must be addresses,
  URL-like kinds must be https. The web module links only https URLs and validated `mailto:` addresses (and profile URLs
  it builds from validated X, GitHub and Telegram handles), always with `rel="noopener noreferrer"`; everything else is
  escaped text. `javascript:`, `data:` and `http:` never become links. Markdown exports escape markup; Markdown, CSV and
  terminal output strip control and bidi characters; CSV cells neutralize spreadsheet formulas.
- SQL parameters only; LIKE wildcards in searches are escaped. Routes use strict captures and bounded inputs.
- Errors are redacted; provenance URLs never include a key.

## Design decisions

- **Identity by trust, not by name.** Trusted names group across sources by a name heuristic (one Curve group for
  "Curve", "Curve.fi" and "Curve Finance"), because that is what makes one message per team possible; self-declared
  identities group only by their exact domain. The heuristic's risk (two trusted teams whose names reduce to one word)
  is not attacker-controlled; the registry overrides it.
- **Contacts are scoped.** Contacts are the winning team's; a contract's own claims are shown, but apart, and other
  teams are listed in `related`, so a message goes to one team at a time and never to a stranger.
- **Blockscout before Etherscan for creators.** Its `getcontractcreation` answers in Etherscan's format, ten at a time and
  without a key, so Etherscan's shared budget is spent only where Blockscout has no answer, and only within an explicit
  budget or the automatic allowance. A Blockscout "unknown" does not stop Etherscan.
- **A factory child's team is the factory's**, and its own creator is kept as `deployer`: for a Curve factory pool that
  is whoever called the factory (Alchemix for alETH, for example), useful next to the code owner.
- **Manual entries are the authority** (they beat every automatic source) and can cover whole families, so one entry
  for a factory covers every pool it made.
- **Server mode through a service**: the enricher must not start background work in short-lived CLI processes.

## Limits

- Keyless Blockscout is limited per IP and was exhausted repeatedly while building this (many agents share the IP);
  lookups then wait for the reset. Set `BLOCKSCOUT_API_KEY` for production use (the PRO API is then the fallback).
- Names on Arbitrum need `BLOCKSCOUT_API_KEY`; on Base and Polygon a key on a paid Blockscout plan. Creators there come
  from Etherscan within its budget otherwise.
- security.txt signatures are reported, not verified. Many protocols publish none (thirdweb, Alchemix, Aave, Idle,
  Angle, Stake DAO did not on 2026-11-25).
- A multi-tenant mail domain we do not list as a mailbox provider can name a domain team (`domain:mail.example`);
  contracts declaring addresses there group together, but their addresses stay contract-scoped.
- The tag heuristic for public deployers could still take a team's own factory for one when Blockscout tags it
  "Contract Deployer" and nothing else names its team; a registry entry for that factory restores it.
- The team directory trusts the team-key heuristic: two trusted teams whose names reduce to one key share their
  domains (the same risk as the plan's grouping; not attacker-controlled, and the registry overrides it).

## How to test

```bash
npx tsc --noEmit -p .
node --disable-warning=ExperimentalWarning --test test/contacts*.test.ts    # no network
BLAST_FEATURES=contacts BLAST_DB=<copy> node --disable-warning=ExperimentalWarning src/cli.ts contacts show 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511
```

`test/contacts-web.test.ts` checks what the browser module must keep without a browser (the plan's scrolling table,
focus after a save or a delete); the rest is checked in a browser (Live checks).

## Live checks

### Integration fixes (2026-11-26, a copy of the live index; real Blockscout and DefiLlama, archive RPC; no Etherscan)

- **Cases read current contacts.** The Vyper preset at block 17,802,130 on a cold copy (list `e23444afd4926369`,
  500 rows, every row's stored contacts pending). A case opened from it after the background lookup finished, before
  this fix: 115 targets without contacts ($317.5M at open), CRV/ETH "none known"; the plan: 87 unreachable rows. After:
  87 targets without a route, CRV/ETH `security@curve.finance` (team) and Curve's website, exactly the plan. "Refresh
  contacts" on the old case read all 500 again, logged one private `target-updated` per changed target, and its
  Markdown export now has the Curve contact on row 7.
- **thirdweb.** `POST …/lookup` for TWFactory `0x5dbc…a2a0` cached the tag set above; a factory child
  (`0x0000…bf6b`, one of 9,826 indexed) resolved to no team ("created through a public CREATE2 deployer") before, to
  thirdweb via its factory after; the drawer shows it.
- **The team directory.** With CRV/ETH's creator removed from the copy's cache (the replays check's state), its row
  resolves to Curve.fi, reachable, confidence high, through curve.fi and www.curve.finance named by other Curve
  contracts' tags; the drawer marks both domains as named by the directory.
- **Plan on a phone (375 px).** All 7 groups' deployment lists open: the dialog's `scrollWidth` 339 = `clientWidth`
  (521 before), the Curve card at x 38-337 with its value at 258-322. A first fix without `position: relative` on the
  wrapper still let the tables' `.sr-only` header labels widen the dialog to 466.
- **Registry view.** Add entry, Enter: focus on "Edit Focus Test Team"; edit, Enter: on its Edit button again; Delete,
  Enter, Enter: on the next entry's Delete, status "Entry deleted"; deleting the last: on Add entry. No console errors.

### Fixes (2026-11-26, a copy of the index with warm caches; real Blockscout, safeFetch; 2 Etherscan calls)

- **Planted lookalike and proxy.** `security@curve.money` on the rank-19 row (0x65ca…ad35), a forged
  implementation link from rank 7 (0xd8b7…6ddf) to the Curve-tagged CRV/ETH pool with `disclose@attacker-proxy.xyz`
  declared, and `javascript:alert(document.cookie)//@x.com` on a Lido-tagged clone (0x828b…6056). Plan of the 500-row
  Vyper preset: the Curve group (423 rows, $949.5M) lists only `security@curve.finance`, its security.txt and its
  websites; both planted contacts appear only under "Declared by single contracts only" with their contract;
  `curve.money` is its own group (`domain:curve.money`, no team contacts). In the browser, "Copy contacts" on the Curve
  group copied exactly the 4 team contacts; the Markdown's Curve section has no planted value.
- **Public deployers.** Creators of EntryPoint v0.6/v0.7, Permit2, Seaport 1.5 and SafeL2 1.4.1 (one free Blockscout
  call): created through 0x4e59…, 0x0000000000ffe8b4… and 0x914d7fec…; they resolve to their own tags (ERC-4337,
  Uniswap, OpenSea, Safe) with "created via" provenance, and no "Create2" team or related entry anywhere.
- **Automatic lookups** (server, emptied caches, allowance 2/hour): two queries (limits 500 and 450) joined one job
  (`contacts:refresh:auto:1`), which drained 500 rows in three rounds, spent exactly 2 Etherscan calls, parked
  Blockscout's creation API at its 429 (5 calls), fetched security.txt only for curve.finance and stakedao.org, made no
  name calls, contacted no declared domain, and cached no error.
- **Enricher timing.** Warm 500 rows: 24 ms and 16 ms (query 87 and 52 ms), no network. Cold (contacts tables
  emptied): 1.55 s (1.49 s network: 2 metadata calls, 3 security.txt files on trusted domains: curve.fi,
  www.curve.finance, lido.fi); the planted declared domains among the top 50 were not contacted; the CLI note went to
  stderr.
- **Routes.** `GET …/<address>?refresh=1&live=1` answered `lookup: {ran: false}`; `POST …/lookup` from a
  `Sec-Fetch-Site: cross-site` origin got 403.
- **Browser** (own tab): Team column ("declared:" marker on the lookalike), drawer (badge, "fetched only when you press
  Look up again", one automatic lookup on open for an uncached contract and none on reopening, "Look up again" fetched
  yearn.fi's security.txt for a row declaring security@yearn.fi), plan dialog (declared box, Declares column, Copy
  contacts, Markdown, Escape returning focus), Contacts view (search "kind" matches nothing; a 552 KB import went in parts,
  1,200 added; the compact 472 KB export imported back: 1,201 updated). Zero console messages.

### Original feature (2026-11-25/26)

The Vyper preset (`0.2.15 || 0.2.16 || 0.3.0`, `vy:nonreentrant-shared-key`, block 17,802,130), 500 rows.

**Refresh of the 500 rows** (`etherscanBudget` 8, 15 security.txt domains): 25 s; 9 Blockscout creation calls
(90 addresses) before the keyless limit (HTTP 429, `x-ratelimit-limit: 10`) parked the host for 15 minutes, then 8
Etherscan calls (40 addresses, factories and direct deployments first): 130 creators; 9 metadata calls for 450
addresses (30 tagged); 7 security.txt domains (Idle, Unit, Frax, unagii, Angle, Stake DAO, Component publish none).

**Teams for the top 30 rows: 30 of 30 (100%)**, 29 with a contact route. 22 from Blockscout tags (16 inherited from
the factory's tag, 6 on the pool itself), 7 from a tagged deployer (`Curve.fi: Deployer`, `Curve: Deployer 2`), 1 bare
cluster (rank 19, $15.2M, deployer `0x0000…1494`, untagged). All 500 rows: 500 with a team (383 from Blockscout tags),
421 reachable.

**The four victims and the Curve factory clones.**

| Pool | Team | Deployer (who created it) | Factory |
|---|---|---|---|
| CRV/ETH `0x8301…c511` | Curve.fi (Blockscout tag on the pool) | `0xbabe…9f67` (tagged "Curve: Deployer 2") | none |
| alETH/ETH `0xc4c3…784e` | Curve (tag on the pool) | `0xf872…c3c8` (the account that called the factory) | `0xb9fc…90d4` |
| pETH/ETH `0x9848…85c5` | Curve (tag on the pool) | `0x7a27…551b` | `0xb9fc…90d4` |
| msETH/ETH `0xc897…0025` | Curve (tag on its factory) | `0x421a…7dbe` | `0xb9fc…90d4` |

All four: confidence high, contact security@curve.finance. The factory `0xb9fc…90d4` was created by `0x7eea…289a`
(tagged "Curve.fi: Deployer", the largest cluster: 29 looked-up contracts). Its 548 indexed children resolve to Curve
(525 through the factory's tag, 19 through their own), except 2 tagged Lido and 2 tagged Frax Finance, which list
Curve as related. With one registry entry for the factory or Curve's deployer, every child resolves to it with high
confidence.

**security.txt** (`contacts securitytxt`): curve.finance ok (redirects to www.curve.finance; Canonical matches),
lido.fi ok (flagged: no Expires), yearn.fi ok, opensea.io ok (email + Bugcrowd), metamask.io ok (flagged: Canonical
lists metamask.com, not metamask.io); safe.global and thirdweb.com refused (an HTML page over 32 KB, not a
security.txt).
