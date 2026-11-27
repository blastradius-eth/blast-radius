# controls: who can pause or upgrade each affected contract

In an incident the first questions after "who is affected?" are **who can pause or upgrade this, and how fast?**

- An **EOA** owner can act within minutes, and one stolen key is enough to abuse the contract.
- A **Safe** needs its signers to agree. A Safe module can act without the signature threshold.
- A **timelock** makes every change wait out its delay.
- A **renounced** contract cannot be fixed, so its users have to exit.

This feature reads that from the chain for every row of a result. It also lets a search narrow on it, so responders can rank who to wake up first. Examples: the EOA-owned pools holding the most value, the pools nobody can pause, the pools that are already paused.

It is all generic RPC: Multicall3, EIP-1967 slots, code and logs. There is no protocol list. The only protocol-shaped probes are the getters the brief names, plus a few common ones: `future_owner()`, `future_admin()`, `is_killed()`, `kill_deadline()` and `factory()` (Curve pools and gauges), `ownership_admin()`, `emergency_admin()` and `parameter_admin()` (Curve's admin proxies), and OpenZeppelin AccessControl's `DEFAULT_ADMIN_ROLE` getters. Each costs one sub-call.

## What it reads

**On each contract, in one Multicall3 `aggregate3` call with `allowFailure` (17 sub-calls):**

- `owner()`, `getOwner()`, `admin()`, `pendingOwner()`, `future_owner()`, `future_admin()`
- `paused()`, `isPaused()`, `is_killed()`, `kill_deadline()`
- `factory()`
- `getRoleAdmin(DEFAULT_ADMIN_ROLE)`, `getRoleMemberCount(DEFAULT_ADMIN_ROLE)`, `getRoleMember(DEFAULT_ADMIN_ROLE, 0..2)`
- a canary selector (`blastRadiusCanary()`). If a contract answers it with data, its fallback answers everything, so none of its getters are trusted.

**Proxy slots, through batched `eth_getStorageAt`:** the EIP-1967 implementation, admin and beacon slots, and the ZeppelinOS implementation and admin slots. Slots are read only for proxies the index knows about (`proxy_kind` `eip1967`, `beacon`, `zos` or `etherscan`) and for addresses it does not know. EIP-1167 clones are reported as not upgradeable.

**Code, through `eth_getCode`:** for addresses the index does not know, and, at a past block, for every address: the index cannot vouch that a contract existed back then. A contract the index knows but which had no code at that block is reported as **Not deployed at this block** (and cached as such, which is correct for good).

**Each controlling address is classified:**

| Kind | How |
|---|---|
| `eoa` | No code at the block. An EIP-7702 delegation designator (`0xef0100 ‖ address`) is still an EOA, reported with its `delegate`. |
| `renounced` | The zero address, `0x…01`, `0x…dEaD`, `0xdEaD00…`. |
| `safe` | `getThreshold()` and `getOwners()` agree. Also `VERSION()` and `getModulesPaginated(0x1, 10)`, so enabled modules are flagged. |
| `timelock` | OpenZeppelin `TimelockController`: `getMinDelay()`. Its controllers are the current `PROPOSER_ROLE` holders, replayed from `RoleGranted`/`RoleRevoked` logs. Compound-style `Timelock`: `delay()` + `GRACE_PERIOD()` + `admin()`. |
| `contract` | Anything else. Its name comes from the index when verified (control characters removed). Its controllers are its `owner()`, `admin()`, first `DEFAULT_ADMIN_ROLE` holder, `ownership_admin()`, `emergency_admin()` and `parameter_admin()`. |

Controllers are followed **two levels** (timelock → Safe, ProxyAdmin → owner, Curve PoolProxy → its admins). The second level is classified but not followed further. A controller the index knows is marked `indexed`, so the app links to it in-app; others get explorer links only.

**AccessControl.** When `getRoleAdmin(DEFAULT_ADMIN_ROLE)` or `getRoleMemberCount` answers, the contract uses OpenZeppelin-style roles (thirdweb contracts, the ERC-2771 + Multicall incident class). Its first three `DEFAULT_ADMIN_ROLE` holders are classified like any controller (`accessControl.admins`), and the count is kept (`accessControl.count`):

- holders listed → the first holder controls it (after `owner()` and `admin()`), e.g. `EOA role admin` or `EOA role admin (+1 more)`;
- a count of 0 → **Admin role renounced** (`renounced`): roles can no longer be granted or revoked;
- roles without enumeration (`getRoleMemberCount` reverts) → **AccessControl roles (holders not listed)** (`unknown`).

**Factories.** A contract with **no admin of its own** (no getter, no AccessControl) reports the `admin()`/`owner()` of its factory as `factoryAdmin`. The factory is what its own `factory()` getter names (what its code checks), else the factory that deployed it (core `deployments` table). The factory admin counts as the contract's controller only when the contract has a pause or kill switch: Curve factory pools and gauges check `Factory(self.factory).admin()` in `kill_me()` / `set_killed()`. Without a switch, the factory admin is shown for information, not taken as control.

**Switches nobody was found to hold.** A contract with a working pause or kill switch but no owner, admin, role holder or factory admin is **Pause/Kill switch, holder unknown** (`unknown`), never "No admin functions found". Live example: Curve swap contracts that check `self.address_provider.admin()`.

### What counts as an answer

Every JSON-RPC error is sorted (`failureOf`):

- **a revert or another EVM error** (code 3, or `execution reverted`, `invalid opcode`, `out of gas`, ... whatever the revert reason says, "Max supply exceeded" and "oracle timeout" included) is an answer: that getter does not work. It is never retried.
- **a call the node aborted** (`execution aborted (timeout = …)`) is not an answer, and is not retried either: the contract made it run too long.
- **anything else is node trouble** (rate limits, `header not found`, dropped batch entries): retried up to 3 times, and if it persists, not an answer.

A contract whose own reads, factory or controllers got no answer comes back with `error` set and the summary **Could not be read**. It is never cached, and the other contracts of the same batch are unaffected. Waves of 200 go on after a failed contract; a wave in which nothing at all could be read means the RPC is down, and the remaining waves are not tried (`stopped: 'rpc'`).

### The full tree: `Controls` (GET /api/controls/<chain>/<address>, the cache, `controls show --json`)

```ts
{
  chainId, address,
  summary: 'EOA owner' | 'Safe 3/5' | 'Timelock 48h -> Safe 4/7' | 'Renounced' | 'Kill switch, holder unknown' | ...,
  ownerKind: 'eoa' | 'safe' | 'timelock' | 'contract' | 'unknown' | 'renounced' | 'none',  // the effective controller's kind
  owner, admin, proxyAdmin, pendingOwner, factoryAdmin,   // Controller | null
  accessControl: { count: number | null, admins: Controller[] } | null,
  paused: boolean | null, killed: boolean | null,          // paused()/isPaused(), is_killed()
  pausable: boolean, killable: boolean, upgradeable: boolean,
  proxy: { kind, implementation, beacon? } | null,
  asOfBlock, asOfTime, latest, probedAt, notes: string[], error?   // error: could not be read (never cached)
}
Controller = { address, kind, role /* 'owner()', 'DEFAULT_ADMIN_ROLE', 'EIP-1967 admin slot', 'PROPOSER_ROLE', ... */,
               name?, label?, indexed?, threshold?, owners? (max 50), ownersTotal?, version?, modules?, delaySec?,
               timelock?, delegate?, controllers?: Controller[], note? }
```

**Effective controller** is the first live one of owner, admin, the first `DEFAULT_ADMIN_ROLE` holder and the proxy admin. Failing that, it is the factory admin when the contract has a switch. The summary describes its chain: `Timelock 48h -> Safe 4/7`, or `Curve StableSwap Owner Proxy -> Contract 0x4090…9968 (factory admin)`. When a **different address** can upgrade the code, ` · upgrades: <chain>` is added, even when both read the same (USDC: `EOA owner · upgrades: EOA`, two different keys).

**Pause and kill.** `killable` is false when `kill_deadline()` has passed (old Curve pools can only be killed for two months after deployment). The condition's `pausable` is `pausable || killable`, its `paused` is `paused || killed`.

### The compact view: `row.extras.controls`

What the enricher stores with every result row is flat and small (about 260 bytes a row; the tree is about 1.5 KB), so the core CSV export gets one readable `extra_controls_<key>` column per key and commitments stay small:

```ts
{ summary, ownerKind, controller, controllerKind, controllerText /* 'Timelock 48h -> Safe 4/7' */,
  paused, killed, pausable /* a pause or kill switch that still works */, upgradeable, asOfBlock,
  error? /* only when it could not be read: summary 'Could not be read', the rest null */ }
```

The drawer reads the full tree from the routes. The web module also accepts stored results that carry a full tree.

## Surfaces

### Enricher `controls`

- Fills `row.extras.controls` (the compact view) for the returned rows **at the latest block**, because control matters now, for notification.
- The cache is read first. Then it probes in waves of 200 within `BLAST_CONTROLS_ENRICH_MS` (default 15 s, at most 19 s; the core stops enrichers at 20 s), and, for callers the cost limits apply to, within their fresh-probe allowance (below).
- Rows not probed keep no `controls`; rows that could not be read get the `error` view.
- What it could not fill is said through `ctx.warn`, one note per reason and chain: "Controls: N of M rows … were not probed within the 15 s budget", "… were not probed: callers without the admin token may start 200 fresh control reads per query and 600 a minute …", or "… could not be read (…)".

### What callers may spend

Probing is RPC work (about 1.8 JSON-RPC calls per contract), so it follows the core's cost split (ARCHITECTURE section 8). The core hands every route, condition and enricher the caller's `ctx.cost` (`src/features/controls/cost.ts` reads it):

- **Exempt**: a plain local server (loopback, no proxy, no tokens), the admin token's holder when an admin token is set, the CLI and jobs. Nothing below applies to them.
- **Limited**: everyone else (API-token readers; a server others can reach without an admin token):
  - at most `BLAST_CONTROLS_PROBES_PER_QUERY` fresh probes per query (default 200), the condition and the enricher together;
  - at most `BLAST_CONTROLS_PROBES_PER_MINUTE` fresh probes per client a minute (default 600; the core's per-client budget `controls:probes`), queries and the drawer route together;
  - cached answers are always free, so each search of a list fills in more of it, and the admin's `controls:refresh` job (Triage by control → *Read them now*, or `POST /api/controls/refresh`) reads a whole list at once;
  - what is left unread is a warning from the enricher, and `ctx.partial` from the condition (a 422 unless the caller accepts a partial list).
- **The drawer route** `GET /api/controls/<chain>/<address>` gives limited callers cached answers for free, and probes only contracts the index knows (another address is a 403 that names the admin token), at most 4 reads at once per client (429), within the per-minute budget (429). A probe at a **past block** for a limited caller is kept in memory (the last 256), never in `controls_cache`, so a reader cannot grow the database by asking for block after block.

Live (2026-11-26, a copy of the full index, a server with both tokens):

- A reader's `{"compiler": ">=0.2.0 <0.3.1", "value": false, "limit": 5000}` (3,963 rows; the query that probed about 1,000 contracts with 1,824 JSON-RPC calls before this rule) returned in 15.2 s with the 607 cached rows filled and a warning for the rest; no fresh row was stored (Infura was answering batches of 40 in about 5 s, then 429, so even the one wave of 200 the allowance granted did not finish in the budget).
- A reader's drawer read of the CRV/ETH pool at block 17,802,131: 200 in 5.6 s, nothing stored, the same read again answered from memory in 4 ms; USDC (not indexed) 403 at once. The admin's read at block 17,802,132 was stored.

### Condition `control` (filter only)

`{ "control": { "owner"?: kind, "pausable"?: bool, "upgradeable"?: bool, "paused"?: bool } }`, with kind one of `eoa`, `safe`, `timelock`, `contract`, `unknown`, `renounced`, `none`. Every given field must hold, read at the latest block.

- It narrows a core source condition and cannot start a search.
- It probes cache-first, within `BLAST_CONTROLS_BUDGET_MS` (default 15 s, 1–120 s).
- Contracts it could not check are left out and reported through `ctx.partial`: the core then answers 422 (with `partial: true`, which the search view offers to accept) unless `allowPartial` is set, and marks the commitment partial.
- Each kept row gets an evidence line, `control: <summary>`.
- `sanitize` accepts form strings (`"yes"`, `"no"`, `"any"`), and keeps wrong values so `validate` rejects them. A dropped filter would widen the list.

**Deployments, not code.** Control belongs to a deployment: every EIP-1167 clone of a Curve pool has its own storage, and so its own owner. A condition's `filter()` sees only the matched code, before the core adds back its clones and proxies. So the condition registers **`filterDeployments`** (the core's hook for properties of a deployment, `CONDITION_HOOKS`): the core calls it with the expanded deployments, and it keeps the ones whose own control matches, one by one: complete and exact. Each kept row gets the evidence line `control: <summary>`.

On a core without that hook it would fail closed instead (`filterCandidates` in `condition.ts`): with `includeProxies: false` each match is checked on its own; otherwise a match is kept only when it and **every** deployment the core will add back for it match, and the matching deployments of a mixed group are reported through `ctx.partial`. A list it commits never holds a deployment that does not match. Its copy of the core's expansion queries carries the core's index hints (`INDEXED BY contracts_impl`, `contracts_code`: `expansionSql`).

Live, on this core (Vyper preset, latest block): `paused: true` lists all 75 paused or killed deployments, with no 422; `owner: none` gives 298 rows and `owner: eoa` 35, all matching and complete.

### Routes

All routes are under `/api/controls/`, with strict captures and a `describe` plus schema metadata on each.

| Route | What | Limits |
|---|---|---|
| `GET /api/controls/<chain>/<address>?block=latest\|N` | The full tree of one contract: cached, else probed (25 s budget). A block past the head is a 400; a contract that could not be read is a 502 with the reason. Limited callers (above): indexed contracts only (403 otherwise), 4 at once (429), within the fresh-probe budget (429); their past-block answers are not stored. | 60/min |
| `GET /api/controls/<chain>?addresses=a,b,…&block=…&full=0\|1` | Cached controls for up to 100 addresses (`null` when not cached): the compact views, or the full trees with `full=1`. Never probes, so the browser can read a list cheaply. | 120/min |
| `POST /api/controls/refresh` `{chainId, addresses (≤ 5000) \| commitmentId, block?}` | Starts job `controls:refresh`: 202, or 200 when an identical job is already queued or running. Bad params are a 400, an unknown or pruned `commitmentId` a 404, a block past the head (or longer than 12 digits) a 400, all before a job is queued. Write route (admin token when configured). | 20/min |

### Job `controls:refresh`

- Probes a list again, bypassing the cache.
- The list comes from addresses, or from every row of a stored result (`readCommitment`). For a stored result, `chainId` limits it to one chain. Validation refuses a stored result that cannot be read.
- It probes in waves of 200, reporting `progress` and checking `signal` between waves; it stops a chain after a wave in which nothing could be read.
- The dedupe key is chain + commitment id or a hash of the address list + block.
- The result is `{ total, probed, failed, byKind, pausedOrKilled, upgradeable, chains: { <id>: { probed, failed, asOfBlock, error, calls, tookMs } } }`.

### CLI (group "Controls")

```bash
blast-radius controls show <address> [--chain C] [--block B] [--json] [--fresh]
blast-radius controls refresh --commitment <id> [--chain C] [--block B] [--json]
blast-radius controls refresh --chain C <address>... [--block B] [--json]
```

`show` prints the control chain, role admins, Safe signers, timelock delay, pause and kill state, and notes. Its timing goes to stderr. `refresh --commitment` ends with the triage table: rows, value and share by kind of control, and the controllers holding the most value.

Names, labels and notes come from chain data and the index, so the text output strips C0 and C1 control characters and bidirectional overrides from every line (`termSafe`): an escape sequence in a contract name cannot recolour the terminal, add a hyperlink or move the cursor. Names are also cleaned when they are read from the index, so the JSON and the web never carry them.

### Web (`web/features/controls.js`, `controls/logic.js`, `controls.css`)

- **Column "Control"** (order 60). It shows the summary with a colour per kind, a `paused`/`killed` badge, and `pausable · upgradeable` flags; "could not read" (with the reason as a tooltip) for a failed read. It is sortable by kind.
- **Drawer section "Admin & pause"** (order 15). It has:
  - **Now / At block** toggle. The block is prefilled with the result's valuation block when that block was historical.
  - **Refresh** button: runs the job and polls it. A refresh job ends `done` even when it read nothing (its result then
    has `failed > 0` and nothing `probed`), so the drawer checks the result for this address (`refreshOutcome` in
    `controls/logic.js`): on success it says "Control read again …"; otherwise it shows and announces "Could not read
    control again: <the chain's error>; showing the cached read from block N." above the cached view.
  - **State**: running, paused, killed, or no code (not deployed at that block).
  - **Control chain**: owner, admin, role admins (with the `DEFAULT_ADMIN_ROLE` count), pending owner and factory admin. In-app links only for addresses the index knows (others would open "Not in the index yet"); explorer links for all. An explorer link next to an in-app link (`↗`) is a 24 × 24 px target at least 8 px away from it, so a tap on a phone cannot hit the wrong one (WCAG 2.5.8). Safe nodes show the threshold, a Safe app link (`https://app.safe.global/home?safe=<eth|oeth|matic|base|arb1>:<address>`), the signers and any modules. Timelock nodes show the delay; EIP-7702 nodes show the delegate.
  - **Upgrades**: the proxy kind, implementation and upgrade authority.
  - **Who can pause**: which switch exists and who most likely holds it, naming the emergency admin when the controller has one. With no switch, it says users have to exit; with a switch nobody was found to hold, it says so instead of guessing "the owner".
  - **Notes**, the as-of block and the read time.
  - **Keyboard**: *Refresh* and the triage dialog's *Read them now* stay focusable while they work (`busy` and `aria-disabled`, presses ignored meanwhile): a disabled button would drop keyboard focus to the page.
  - **For screen readers**: the section body is not a live region (opening the drawer must not read the whole control tree aloud); it is `aria-busy` while it loads, and a read the user asked for (Show, Enter in the block box, Now, Refresh) is summed up in one sentence through a status line of its own: "Control read at block 17,802,130: EOA owner, upgradeable.".
- **Search field** "Control". It sets `control` from four selects (controlled by, pausable, upgradeable, paused now) in both tabs. It owns the `control` key and loads it from share links.
- **Result action "Triage by control"**. A modal `<dialog>` shows, for the current result:
  - Rows, value at risk, share, paused, pausable and upgradeable, by kind: EOA, Safe, timelock, other contract, holder unknown, renounced, no admin functions, not read.
  - The controllers holding the most value, with explorer (and Safe app) links only: an in-app link would open the drawer underneath the modal. A click on an in-app link, should one appear, closes the dialog first.
  - **Read them now** for rows without control data or whose read failed: the refresh job, then cached reads in pages of 100. A refresh job ends `done` even when every read failed, so each chunk's result is read the way the drawer's Refresh reads it (`refreshOutcome`): the toast is an error with the cause when nothing was read ("Could not read control: Ethereum: rpc request on chain 1 failed: …", kept next to the button, which stays usable), "Read control for N of M rows (…)" when only some were, and an ok toast only when all were (`probeToast`).
  - The "Not read" kind is labelled in a text colour (`--muted`, 4.5:1 or more in both themes; a border token read at 1.5:1) with a dashed outline that tells it from "Other contract"; its share bar keeps the quiet border colour.
  - **Copy summary** and **Download CSV** (`csvCell`, formula-safe).

  Escape, Close and a click on the backdrop close it; the backdrop is told apart from the dialog's own padding by the click's position. Focus returns to the button.

All of it is escaped through `html``. Links are built only from validated addresses. External links use `rel="noopener noreferrer"`. There are no inline styles: widths go through `data-w` and `applyWidths`. The colours come from `style.css` tokens, so light and dark themes both work. The pure helpers (`rowOf`, `triage`, `csvRows`, `outsideBox`) live in `controls/logic.js`, which imports nothing and is tested under Node.

### Tables

Migration `160-controls-cache` creates `controls_cache(chain_id, address, at, as_of_block, probed_at, owner_kind, data)`, with primary key `(chain_id, address, at)`. `at = -1` holds the latest probe, reused for an hour. `at = <block>` holds a historical probe, served for good (the past does not change), and at most `BLAST_CONTROLS_HISTORY_MAX` such rows are kept (default 50,000, about 75 MB; the oldest probes go first, checked at most every 10 minutes). Only exempt callers and the refresh job write historical rows. The index `controls_cache_age(at, probed_at)` serves pruning (latest probes older than 7 days, at most every 10 minutes).

Migration `161-controls-cache-version` adds `version`, the `PROBE_VERSION` that wrote each row, and drops the rows of version 1 (that logic cached wrong answers for good, such as pre-deployment reads). Rows of another version are never served, only overwritten; a later change of meaning bumps `PROBE_VERSION`. Reads that failed are never cached.

## Design decisions

- **One `aggregate3` per contract; contracts never share one.** A contract whose fallback burns gas takes 63/64 of what remains, so in a shared aggregate it would silently spoil its neighbours' answers. The aggregates are JSON-RPC batched (40 per post, 8 posts in flight), so this costs about one `eth_call` per contract.

  The core's `multiCall` helper in `src/value/valuation.ts` is deliberately not used, for two reasons:
  - It packs 300 calls from different contracts into one aggregate.
  - It maps RPC errors to `null`, which here would read as "no admin" and be cached for an hour.

  Before the chain's Multicall3 deploy block, the same getters go out as plain batched `eth_call`s.
- **Node trouble is never an answer, and an answer is never node trouble.** A revert, whatever its reason text, is a definitive "this getter does not work"; everything else that is not a result is retried and, if it persists, fails only the contracts that depend on it. One contract's revert reason or one flaky controller cannot blank the rest of a list.
- **Latest means head − 2,** so every node behind a load balancer has the block. Every call in a run uses that one block number.
- **The cache is the scaling story.** The condition and the enricher share it, so a filtered search warms the column. The `refresh` job is the way to read big lists outside a query's time budget.
- **A compact row view, a full tree on demand.** Result rows are stored with every commitment and exported as CSV columns, so they carry the ten fields a triage needs; the tree is one route call away.

## Live checks (2026-11-26, Ethereum, a copy of the live index after the Vyper ingest)

All probes below are at the latest block (≈ 26,495,580), on the Vyper preset (`0.2.15 || 0.2.16 || 0.3.0`, `vy:nonreentrant-shared-key`): 607 deployments, 127 verified source matches, 500 rows returned. Etherscan calls used: 0.

- **Probe timing, 500 rows, cold (`force`):** 5.6 s, 598 RPC requests (1.2 per row) in 28 HTTP posts, 547 `eth_call`s (1.09 per row) carrying about 17 sub-calls each, no failures, no retries.
- **The query with the enricher** (cold cache, valuation included): 18.5 s, all 500 rows filled, no warnings. `extras.controls` is 129 KB of the 418 KB result (257 bytes a row; the tree was 752 KB of 1.04 MB).
- **Before Multicall3** (block 14,000,000, 100 rows, plain calls): 1,762 `eth_call`s, most of them reverts, all read as answers; 100 of 100 probed, 6 dropped entries retried, nothing failed.
- **Curve's ownership admin is `0x40907540d8a6c65c637785e8f8b742ae6b0b9968`**, an Aragon Agent: the `admin()` of veCRV and of the GaugeController, and the `ownership_admin()` of PoolProxy, of the factory OwnerProxy `0x742c…9571` and of the StableSwap Owner Proxy `0x768c…5cff`.
  - **188 of the 500 rows ($84.8M of $108.2M at latest, 78%)** are controlled through it: Curve owner proxies, or factory admins of pools and gauges with a kill switch (`factory()` now finds the gauges' factory, e.g. `0xd8b712d2…`).
  - 221 more rows ($19.1M) have no switch, but their factory admin leads there (parameter powers only).
- **Safes: 11 distinct.** Curve's EmergencyDAO, `0x467947ee…` (Safe 5/9, v1.3.0), is `emergency_admin()` in the chain of 409 rows ($103.9M). Direct Safe admins include `0xb055…c765` (Safe 3/5, with **3 modules enabled**), `0xae37…6cb8` (3/8) and `0xbac0…4d7c` (2/4); `0xbb1c…4051` (a fork's owner proxy) leads to Safe 3/6 `0xfb3b…3814`.
- **Timelocks: none** among these contracts' controllers (two levels).
- **Paused or killed: 63** (62 killed, 1 paused).
- **EOA control: 29 rows, $4.3M.** `0x65ca7dc5…` (`admin()` = EOA `0x7eea…289a`, killable): $4.2M. The exploited CRV/ETH pool `0x8301ae4f…` is owned by EOA `0xbabe6188…`, and its kill window closed on 2022-01-23. Read at block 17,802,130 it shows the same: nobody could pause it when it was drained. Read at block 13,000,000 it is "Not deployed at this block".
- **Holder unknown: 5 rows** with a kill switch and no identifiable holder (they check `self.address_provider.admin()`).
- **Outside the preset:** the thirdweb Marketplace clone `0x006ed877…` is `EOA role admin` (`DEFAULT_ADMIN_ROLE` held by EOA `0x79d6…db94`); the TIME token `0x4b0e9a7d…` is `Admin role renounced`; USDC is `EOA owner · upgrades: EOA`.
- **Spot checks:** 6 contracts read again with plain `eth_call`s (no Multicall3) at the probe block. All matched (owner/admin, `is_killed`, the controller's code, the Safe threshold and owners, the factory admin through `factory()`): `0x8301ae4f` (EOA owner), `0x65ca7dc5` (EOA admin), `0x903da621` (killed factory pool), `0xc126bf16` (Safe 3/5), `0x09943c4f` (renounced), `0xd8b712d2` (gauge, factory admin).
- **Terminal safety:** with a controller name in the DB copy set to `\x1b[31m…\x1b]8;;https://evil.example\x07…`, `controls show … | cat -v` shows no escape or BEL byte, and the JSON name is clean.
- **Browser** (own server and tab): the Control column on 500 rows; the drawer for the gauge, a holder-unknown contract, the thirdweb clone (role admins), the TIME token, the CRV/ETH pool at blocks 13,000,000 and 17,802,130, and Refresh; the search field from a share link (`owner: eoa`, 35 rows, all EOA, with evidence); `paused: true` refused with the reason, then "Show the partial list anyway" listing 19 rows, all paused or killed; the triage dialog (a click on its padding keeps it open, the backdrop and Escape close it, focus returns to the button, no in-app links). No script errors; the only console line is the browser's own log of the intended 422.

## Limits

- **What is detected.** Control is inferred from getters, slots and logs. The code that checks `msg.sender` is not analysed, so "who can pause" names the controller that most likely holds the switch.
- **Roles.** For AccessControl only `DEFAULT_ADMIN_ROLE` is read (up to three holders listed); pauser, minter or upgrader role holders are not listed. OpenZeppelin timelock proposers come from `eth_getLogs` over the whole history of that one address; a provider that refuses the range yields a note instead.
- **Indirect admins.** An admin reached through another registry (Curve's `address_provider.admin()`) is not followed: such contracts show as "holder unknown".
- **Two levels.** Beyond the second level, contracts are named only. For example, the Aragon Agent behind Curve is shown as `Contract 0x4090…9968`.
- **Readers read what is cached first.** For callers the cost limits apply to, a big cold list fills in over a few searches (200 fresh reads a query, 600 a minute), or at once through the admin's refresh job.
- **Latest only for filters.** The condition and the enricher read control at the latest block; historical reads are available through the drawer toggle, the route's `?block=` and `controls show --block`.

## How to test

```bash
npx tsc --noEmit -p .
node --disable-warning=ExperimentalWarning --test test/controls*.test.ts
```

`test/controls.test.ts` (46 tests, about 9 s, no network) replaces `rpc(1).batch`, `blockNumber` and `block` with an in-memory chain. The chain decodes `aggregate3` calldata with viem and answers `eth_getCode`, `eth_getStorageAt` and `eth_getLogs`, with contracts deployed at a given block, reverts with reasons (code 3 and -32000), aborted calls, dropped entries and a dead RPC. The tests cover:

- Every controller kind, proxies, clones, factory admins (deployer and `factory()` getter), AccessControl (listed, several, renounced, not enumerable), switches with no holder, 7702, the canary, pending owners, two EOAs owning and upgrading.
- Error handling: reverts never retried nor failing others (plain and aggregate), one contract or one controller failing alone and never cached, later waves running, aborted calls, a dead RPC stopping after one wave; pre-Multicall3 blocks; a past block before deployment.
- The cache (TTL, historical, force, budget, probe versions) and the compact row view.
- Condition sanitize, validate and match, and the query: the core filters deployments one by one; the fallback for a core without `filterDeployments` fails closed (a group kept whole only when it all matches).
- The enricher (compact extras, CSV columns, failed and slow reads), the job, triage, refresh validation, `termSafe`, the CLI in a child process served from the cache (`runCliChild`, terminal-safe output), and the HTTP routes on an ephemeral port (404/400 refresh checks, `full=1`).
- What callers may spend: the cost helpers (halving an all-or-nothing budget, client keys, the in-flight cap); a limited caller's query (3 fresh probes a query, 5 a minute, the rest warned, cached rows free; the condition's partial note); the history cap; and a server with both tokens, where a reader's query and drawer reads are limited, a reader's past-block read is not stored and is answered again from memory, a non-indexed address is a 403 for a reader, and a fifth read at once is a 429.

`test/controls-web.test.ts` (8 tests) runs `web/features/controls/logic.js` under Node (row views from the flat shape, a tree or a failure; triage; CSV rows; the backdrop test; the status line) and checks the module files statically (no inline handlers or styles, markup only through `setHTML`, no `fetch`, the Safe app as the only outside link, ids and inputs named after the feature, no live region around the drawer section, 24 px external-link targets).

To try it live:

```bash
BLAST_FEATURES=controls BLAST_DB=<copy> \
  node --disable-warning=ExperimentalWarning src/cli.ts controls show 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511
```
