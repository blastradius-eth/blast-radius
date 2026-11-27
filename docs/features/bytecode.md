# Bytecode: search and compare the code itself

Most deployments that run a vulnerable code pattern are clones, proxies or **unverified copies**. Source-level
conditions (compiler, inheritance, library versions, regexes) only see verified contracts, and the core's expansion
only adds byte-identical copies and clones it can link. This feature makes the runtime bytecode itself searchable and
comparable, so a disclosure list does not stop at verified source:

- **Which functions does it have?** Function selectors read from the dispatcher of every analyzed code, verified or not.
- **Is it a modified fork?** MinHash similarity over opcode 5-grams, with constants and immutables masked.
- **What compiled it?** The compiler metadata the compiler appended (Solidity, Vyper 0.3.4-0.3.9), a verified twin,
  or, as a last resort, the most similar code with a known compiler.
- **Which opcodes does it use?** DELEGATECALL, SELFDESTRUCT, CREATE2, TSTORE, ORIGIN and the rest, for verified and
  unverified code alike.

Folder: `src/features/bytecode/` (backend), `web/features/bytecode.{js,css}` and `web/features/bytecode/logic.js`
(browser; the pure helpers, tested under Node), tests `test/bytecode.test.ts`, `test/bytecode-store.test.ts`,
`test/bytecode-http.test.ts`, `test/bytecode-web.test.ts`.

## What it adds

| Kind | Name | What |
|---|---|---|
| Code analyzer | `bytecode` | analyzes every distinct runtime code once, links each fetched address to it, writes `code:*` features; answers the core's `coverage()` question for `code:*` searches |
| Source analyzer | `bytecode` | marks a new reference for compiler inference when a contract with code gets verified source |
| Job | `bytecode:backfill` | checks and analyzes every indexed contract not checked yet (`{chainId?, limit?, force?}`) |
| Schedule | `bytecode:pending` | in the server, every 10 minutes: `bytecode:backfill {limit: 2000}` (pending addresses, stale analyses, due inferences) |
| Service | `bytecode:catch-up` | in the server, at start: when more than 2,000 contracts are pending (an upgraded index, a large ingest), `bytecode:backfill {limit: 10000}` again and again until none is (`BLAST_BYTECODE_CATCH_UP=off` leaves it to the schedule) |
| Conditions | `selectors`, `similarTo`, `bytecodeCompiler`, `bytecodeFlags` | seed on their own, narrow when combined (fields below) |
| Result enricher | `bytecode` | `row.extras.bytecode = {analyzed, compiler, compilerSource, similarity, flags, selectors, via}` |
| Routes | `GET /api/bytecode/<chain>/<address>`, `GET /api/bytecode/selector/<sel>`, `GET /api/bytecode/stats`, `POST /api/bytecode/backfill` | |
| CLI | `bytecode backfill`, `bytecode show`, `bytecode similar`, `bytecode selector`, `bytecode stats` | group "Bytecode" |
| Migrations | `140-bytecode-tables`, `141-bytecode-proxy-target-index`, `142-bytecode-no-proxy-shell-features` | tables `bytecode_*`; 142 drops `code:*` rows written for minimal-proxy shells |
| Web | drawer section `bytecode` (order 25), search field `bytecode:conditions`, row badge `bytecode:compiler` | |

## The analysis (one per distinct code)

`analyze.ts` turns runtime code into an analysis; `store.ts` persists it keyed by the core's `contracts.code_hash`
(sha256 of the code bytes). Known hashes are skipped, so the hook costs a lookup for the ~75% of fetched addresses
whose code is already known (clones, factory children, redeployments). The raw code is kept once per hash with
`putBlob`, so re-analysis (a new analyzer version) and exact similarity never refetch. Empty code handed over by the
core is recorded as `empty`, not as a settled check (the core also passes `0x` when its `eth_getCode` failed): the
backfill, which runs on a schedule in the server, verifies those addresses.

**Disassembly** (`evm.ts`): a linear sweep that skips PUSH data (a PUSH cut off by the end of the code reads zeros,
as the EVM does). An instruction is *live* when it is reachable by fall-through from offset 0 or a JUMPDEST and no
terminator (STOP, JUMP, RETURN, REVERT, INVALID, SELFDESTRUCT, an unassigned opcode) precedes it in its block, which
drops most appended data (constructor arguments, Vyper data sections and immutables).

**Metadata** (`metadata.ts`, a bounds-checked CBOR reader that never throws):

| Compiler | In the runtime code | Measured on the index |
|---|---|---|
| Solidity 0.4.7-0.5.8 | `{"bzzr0": hash}` + 2-byte length (no version) | |
| Solidity 0.5.9+ | `{"ipfs"\|"bzzr1": hash, "solc": [x, y, z]}` (+ `"experimental": true`), prerelease versions as text | 79 codes |
| Vyper ≤ 0.3.3 | none | 0 of 1,083 codes |
| Vyper 0.3.4 | `{"vyper": [0, 3, 4]}` without a length suffix, immutables appended after it | 20 of 20 codes |
| Vyper 0.3.5-0.3.9 | the same map + `000b` suffix, immutables after it | 631 of 631 codes |
| Vyper 0.3.10+ | none (moved to the initcode); EIP-5202 blueprints, which hold initcode, carry a CBOR array ending in `{"vyper": [...]}` | 41 blueprint codes, 0 of 3,819 runtime codes |

The metadata is cut off before disassembly, so its hash bytes never look like opcodes.

**Selectors** (`selectors.ts`), one matcher per dispatcher generation:

| Compiler | Shape |
|---|---|
| Solidity (legacy and via-IR) | `DUP1 PUSH4 sel EQ PUSH2 dest JUMPI` or `PUSH4 sel DUP2 EQ ...`; binary-search splits (`GT`) use a selector that also gets its own `EQ` |
| Vyper 0.1 | `PUSH4 sel PUSH1 0 MLOAD EQ ISZERO PUSH2 skip JUMPI` |
| Vyper 0.2 | `PUSH4 sel DUP2 EQ ISZERO PUSH2 skip JUMPI` |
| Vyper 0.3.0-0.3.9, 0.3.10+ sparse buckets | `PUSH4 sel DUP2 XOR PUSH2 skip JUMPI` (0.4: a bucket's last check `EQ PUSH1 3 CALLDATASIZE GT AND ISZERO`) |
| Vyper 0.3.10+ dense table | selectors live only in the data section: the prologue's bucket-header load, `codecopy(27, base + (sel % n) * 5, 5)`, is decoded in the three shapes the IR optimizer emits (`PUSH 5 PUSH 5 PUSH n DUP MOD MUL PUSH base ADD PUSH 27 CODECOPY`; `... PUSH n-1 DUP AND ...` when n is a power of two; `PUSH 5 PUSH base PUSH 27 CODECOPY` for one bucket), then the record size, and each 5-byte bucket header `[magic:2][location:2][size:1]` is read; every record's entry label must be a JUMPDEST or the table is rejected |

Selectors with leading zero bytes are pushed with a shorter PUSH (`PUSH3 0xfdd58e`), so PUSH1-4 count; values below
`0x100` are never taken, and below `0x10000` only in a canonical dispatcher shape (`x == 18` in a function body is not a
selector). The dispatcher style is stored (`solc`, `vyper-linear`, `vyper-sparse`, `vyper-dense`, `none`). In the index
only two non-proxy codes have none: a 112- and a 180-byte Vyper contract with no external function but `__default__`.

`ANALYZER_VERSION` is 2 (version 1 did not decode the power-of-two and single-bucket dense shapes: 71 codes, 5.5% of the
dense ones, all Vyper 0.3.10 or 0.4.3, had no selectors). The backfill re-analyzes codes of an older version from
their stored code, without RPC, and rewrites the `code:*` features of the addresses running them; until it has, the
conditions say so in a warning.

**Opcode flags**: `delegatecall`, `callcode`, `selfdestruct`, `create`, `create2`, `tstore`, `tload`, `origin` when the
opcode is live. Written per address to the core `features` table as `code:<flag>`, with the metadata compiler as
`code:solc:<x.y.z>` / `code:vyper:<x.y.z>` (facts only: verified and inferred compilers are not written there). A
minimal proxy (EIP-1167 clone, short forwarder) gets no `code:*` rows of its own: its code is a DELEGATECALL shell,
so `code:delegatecall` would otherwise list every clone in the index as a nameless direct match whatever it runs
(16,613 of them). Like the `bytecodeFlags` condition, a clone is judged by its implementation: the core's `code:*`
search finds the implementation and expands to its clones, which come back as `clone` rows with its name.

**Similarity** (`minhash.ts`): shingles are 5-grams of live opcodes with PUSH data masked (`PUSH2 0x1234` and
`PUSH2 0xabcd` are the same token), so constants, jump offsets and Solidity immutables (inlined PUSH32) do not count.
The signature is one-permutation MinHash with optimal densification (128 bins: each shingle is hashed once, the top 7
bits pick a bin, the low 25 bits compete for its minimum; empty bins borrow along a fixed probe sequence): the same
estimator as 128 independent hashes at 1/128 of the cost. LSH: 32 bands of 4 bins in `bytecode_lsh`. A lookup takes the
codes sharing a band key, keeps those whose MinHash estimate is within 0.15 of the threshold (about 3.4 sigma at 0.5),
and confirms each with the exact Jaccard index of the two shingle sets, recomputed from the stored code (an in-memory
LRU of 48 MB keeps them). Minimal proxies and codes under 16 shingles get no signature (all clones look alike).

**Proxies and blueprints**: EIP-1167 (and its PUSH0 variant ERC-7511) and short forwarders are recognized with their
target; a blueprint's preamble is skipped and its initcode analyzed.

## Conditions

Each one works alone (it seeds candidates) and combined with core conditions (it narrows them). The surviving rows are
expanded by the core to clones, proxies and byte-identical unverified copies as usual. Minimal proxies (EIP-1167
clones, forwarders) are judged by the code they delegate to.

- **`selectors`**: `{ selectors: string[] (≤ 32), selectorsMode?: 'all' | 'any' }` (default `all`). Items are
  `0x` + 8 hex digits or signatures, written any way a person would: `function transfer(address to, uint amount)
  external returns (bool)` is canonicalized to `transfer(address,uint256)`. Solidity's type aliases are spelled out
  before hashing (`uint` → `uint256`, `int` → `int256`, `byte` → `bytes1`, `fixed` → `fixed128x18`, `ufixed` →
  `ufixed128x18`, in arrays and tuples too), because the ABI never uses them: `transfer(address,uint)` hashed as written
  is `0x6cb927d8`, a selector no contract has. After a `function` keyword any modifiers are accepted (`nonReentrant`,
  `onlyRole(ADMIN)`, `override(A, B)`); without it only Solidity's own keywords, so `a(uint256) b(uint256)` is two
  signatures, never one with a "modifier". A string, and each list item, is split at line breaks, semicolons and commas
  outside parentheses, never at spaces (a pasted declaration has them); an item whose space-separated parts are each a
  selector or signature (`0xa9059cbb 0x095ea7b3`) is split into them; anything else is kept whole and named by the
  validation error. Evidence: `has transfer(address,uint256), exchange(...)`.
- **`similarTo`**: `{ similarTo: address, similarChain?: chain, similarity?: 0.5..1 (default 0.85) }`. The example lives
  on `similarChain`, else the searched chain if it is indexed there, else the first chain where it is indexed, else the
  searched chain. A proxy example is compared through its implementation (indexed link, or EIP-1167 / forwarder /
  EIP-1967 slot read from the chain). Code that is not analyzed yet is fetched by RPC once (memoized for a minute, at
  most 200 examples). An indexed contract's code is then stored like the backfill would; **the code of an address that
  is not indexed is analyzed in memory only**: `POST /api/query` is not a write route and a share link runs on open, so a
  query never grows the database, and attacker-chosen code never becomes a stored reference. (The admin-gated
  `GET /api/bytecode/<chain>/<address>` may store one; such codes never lend their compiler, see below.) Evidence:
  `bytecode 93% similar to 0x1234…5678`.
- **`bytecodeCompiler`**: `{ bytecodeCompiler: 'vyper:0.2.15 || 0.2.16 || 0.3.0' | 'solc:^0.8.0' | 'vyper' }`
  (ranges as in the core compiler condition, `solidity` accepted for `solc`). A code's compiler is, in this order: its
  metadata version; else the compiler of a verified contract with identical code (any chain); else an inferred one:
  the compiler of the most similar code that has one and that an indexed contract runs, if at least 90% similar
  (computed by the backfill, or on the fly within a 3 s budget). Inferences are asked again when newer reference code
  appears (a code with a metadata version is stored, a verified contract's code enters the analysis, a contract gets
  verified source: the kv marker `bytecode:reference-at`), so an unverified copy analyzed before its verified original
  still gets the original's compiler: the condition re-checks a stored "nothing similar enough" that predates the
  marker within its budget (past it: a warning), the backfill re-checks every due inference. Minimal proxies have no
  compiler of their own (explorers "verify" clones by their implementation's source); they come in through their
  implementation. Evidence names the source, e.g.
  `vyper 0.2.15 inferred: bytecode 96% similar to verified 0x1234…5678 (no compiler metadata)`.
- **`bytecodeFlags`**: `{ bytecodeFlags: ['delegatecall' | 'callcode' | 'selfdestruct' | 'create' | 'create2' | 'tstore' |
  'tload' | 'origin', ...], bytecodeFlagsMode?: 'all' | 'any' }` (default `all`; a `code:` prefix and any letter case
  are accepted and stored canonical). The opcodes the code uses (live code only), verified or not. A minimal proxy's
  own DELEGATECALL does not count: it is judged by its target, so `selfdestruct` finds an implementation and its
  clones, and `delegatecall` does not list every clone. The same facts are in the core `features` table as
  `code:<flag>`, and the core `features` condition searches unverified contracts too for `code:*` features (minimal
  proxies left out, as here); this condition adds what that search cannot: minimal proxies the index never linked to
  their implementation, the code the backfill found where the index recorded none or other code, and `all` / `any`
  over several flags. Evidence: `bytecode uses SELFDESTRUCT` (`(1 of 2)` in `any` mode).

Shared behavior:

- **What they cannot judge.** Once per chain and query (store.ts `coverage`):
  - contracts with an indexed code hash whose code is not analyzed (and no settled check): the list may be missing
    matches, so the condition calls `ctx.partial` (422 unless `allowPartial`), naming the fix: run the backfill;
  - contracts the index recorded *without* code that no check settled yet (an EOA or a self-destructed contract, or a
    failed code fetch: the core cannot tell): the index itself treats them as code-less, so this is a warning, not a
    partial list, and the next backfill run checks them (the schedule's, at most 10 minutes away, as long as fewer than
    2,000 are pending; the catch-up runs a larger backlog at server start);
  - codes analyzed by an older `ANALYZER_VERSION`: a warning until the backfill re-analyzes them.
  A filter (narrowing a core condition) reports its own candidates the same way: not analyzed is partial, recorded
  without code is a warning.
- **The messages say how to complete it**: start the backfill on the Index page (job `bytecode:backfill`), with
  `POST /api/bytecode/backfill`, or with `bytecode backfill` on the CLI.
- **`code:*` searches through the core** (`features: ['code:delegatecall']`): their rows exist only for contracts the
  analysis has linked, so the code analyzer answers the core's `CodeAnalyzer.coverage(chainId, features)`: when the
  query names a `code:*` feature this feature writes and indexed contracts with code are not linked yet, the core
  reports the list as partial (422 unless `allowPartial`) with "Code features: N indexed contract(s) on Ethereum are
  not checked by the bytecode feature yet …", instead of committing a list that silently misses them.
- **Kept complete as the index grows**: the code analyzer handles every fetched code; the `bytecode:pending` schedule
  (server only) runs the backfill every 10 minutes for what it cannot settle (empty code from the core, failed checks),
  stale analyses and due inferences, at most 2,000 addresses a run. A run with nothing to do makes no RPC call (about
  0.2 s of local work). An index the analysis has not seen (the upgrade to this feature: 24,471 contracts) would take
  the schedule about 2 hours, so at server start the `bytecode:catch-up` service runs the backfill (10,000 addresses a
  run, in the scheduled lane) again and again while more than 2,000 are pending and each run leaves fewer; it stops
  when none is pending, when a run makes no progress (every remaining check fails: the schedule keeps trying), when
  someone cancels its job, or with `BLAST_BYTECODE_CATCH_UP=off` (each check is one `eth_getCode`, about 80 Infura
  credits, which a metered RPC plan may want at the schedule's pace).
- **The index's gaps**: contracts the backfill found to run other code than the index recorded (`mismatch`, mostly
  contracts the index recorded *without* code after a failed fetch) are matched by the code really there, and minimal
  proxies of a match that the index never linked to their implementation are added with the evidence
  `minimal proxy of 0x… (not linked in the index)`. Matches that self-destructed get the evidence line
  `no code at this address any more (checked at block N): self-destructed`.
- `q.language` drops unverified rows (the core filters seeds on the verified language): leave it out to see unverified
  copies; `bytecodeCompiler` already names the language.

## The backfill job

`bytecode:backfill { chainId?, limit?, force? }` (CLI `bytecode backfill [--chain C] [--limit N] [--force]`,
`POST /api/bytecode/backfill`, the drawer's "Start the bytecode backfill", the `bytecode:pending` schedule with
`{limit: 2000}`, and the `bytecode:catch-up` service with `{limit: 10000}`, run by run, at server start).

| Variable | Default | Meaning |
|---|---|---|
| `BLAST_BYTECODE_CATCH_UP` | on | `off` (or `0`): at server start, leave a large backlog to the schedule (2,000 per 10 minutes) instead of running it at once |

1. Codes analyzed by an older `ANALYZER_VERSION` are re-analyzed from their blobs (no RPC); `force` re-analyzes all.
2. Per chain, every fetched contract (status other than `queued`) without a settled check (none, `empty` or `error`;
   everything with `force`) is fetched with `eth_getCode` through the shared, paced RPC pool: batches of 100, 3 in
   flight, at one block number for the whole run. The sha256 of the answer is compared with `contracts.code_hash`:
   `ok`, `mismatch` (also "indexed without code, but has code"), or `nocode`. Items the provider drops under its rate
   limit (Infura's id-less -32005 answers) are asked again up to 4 times; what still fails is recorded as `error` and
   retried by the next run. Each batch commits on its own, so a cancelled or crashed run resumes where it stopped.
3. Codes without a metadata version and without a verified twin get a compiler inference when it is due: never made,
   or made no later than the newest reference code (`bytecode:reference-at`). Each inference is its own statement, so
   no write transaction is held open across the similarity reads.

**One backfill at a time per database.** Job dedupe (key `any`) only works inside one server, so the run also takes a
lease in kv (`bytecode:backfill-lease`: owner, pid, start, expiry 120 s, refreshed after every batch) under
`BEGIN IMMEDIATE`. A job that finds it held ends `done` with `skipped: "another bytecode backfill is running: cli (pid
…), running since …"` and does nothing; the CLI refuses with that message and exits non-zero. A crashed run's lease
expires; a run whose lease was taken over (it stalled past the expiry) stops at its next batch.

Progress goes through `ctx.progress`, the signal is checked between batches, and the result is a summary per chain
(`checked, ok, mismatch, foundCode, nocode, destroyed, errors, newCodes, rpcCalls, retried, batches, block`, and
`error` when the chain could not be worked on: its head block could not be read, its RPC being down, throttled or not
configured; or the index holds contracts under a chain id the chain registry does not know (one dropped from
`src/chains.ts`, or rows another build wrote), which has no RPC at all and is named `chain <id>` in the log. That is one
error in its summary, logged; its contracts stay pending, and the run goes on with the other chains instead of failing
as a whole), plus
`reanalyzed`, `inferred`, `inferChecked`, `aborted`, `ms` and, when the lease was held, `skipped`. Every result (a
skipped one too) also says what is left: `remaining` (indexed contracts on every chain still not checked after the
run) and `remainingNote` ("indexed contracts not checked yet: their code:* features are not written yet").
That is the ops feature's background-work convention: its doctor warns while the newest run of the `bytecode:pending`
schedule's job type left a backlog, and a dataset export records it in its manifest (`background`) and README. The
feature also keeps the live count in kv (`remaining:bytecode:pending` = `{remaining, remainingNote, at}`), written when
the catch-up service starts and after every run (failed and cancelled ones too), so right after an upgrade, before any
run has finished, the doctor already says "24,471 left (counted … ago, before any run finished)" instead of "has not
run yet".

**Two counts, two meanings.** *Not checked yet* is the backfill's to-do list: indexed contracts whose address no check
has settled, so their `code:*` rows are not written yet (`remaining` and the doctor's and an export's
`bytecode:pending`; `pending` in the detail route's `coverage` and in `GET /api/bytecode/stats`; the catch-up service's
log; the core's "Code features: … not checked …" for the contracts with code among them). *Not analyzed yet* counts
only the contracts whose code itself was never analyzed (`coverage.unanalyzed`): what similarity and the bytecode
conditions cannot see (the drawer's "Similarity is incomplete", the CLI's note, a bytecode condition's partial list).
The first includes clones of a code that is analyzed already (each address still needs its own check) and contracts
recorded without code, so it is usually much larger: right after an upgrade both are about the whole index, but once
the shared codes of the clone families are analyzed, thousands can be left to check while few codes are not analyzed.

## Routes

| Route | Answer |
|---|---|
| `GET /api/bytecode/<chain>/<address>[?lookup=1][&fetch=0]` | `{chainId, chain, address, indexed, verified, name, analyzed, fetchedNow, check: {status, checkedAt, block, indexedHash, source, error}, implementation, coverage: {complete, unanalyzed, pending, analyzedCodes, byChain: {"<chainId>": {pending, unanalyzed, unchecked, stale}}} (similar code among unanalyzed contracts is not in `similar`), code: {codeHash, size, analyzedAt, analyzerVersion, current, family, dispatch, proxy, metadata: {compiler, version, hashKind, hash, experimental, offset, format}, verifiedCompiler, agreement: agree\|mismatch\|no-metadata\|no-version\|unverified, compiler: {compiler, version, source, similarity?, from?}, inferred, flags, selectors: [{selector, names, source, codes}], identical, similar: [10 × {codeHash, similarity, exact, chainId, address, name, verified, deployments, compiler}]}, lookup}`. Code not analyzed yet is fetched (one `eth_getCode`) unless `fetch=0`. For an address that is not indexed, fetching (and storing its analysis) needs the admin token when one is set (403 otherwise: index it first), so callers cannot grow the database with arbitrary contracts. 404 for an unknown chain or an address with no code that is not indexed. 60/min. |
| `GET /api/bytecode/selector/<0x + 8 hex>[?chain=C][&limit=N]` | `{selector, names, source, codes, contracts, direct, clones, proxies, verified, byChain, valuation, top: [{chainId, address, name, verified, language, compilerVersion, codeHash, match: direct\|clone\|proxy, implementation, valueUsd, valuedAt}]}`. Every deployment a `{selectors: [sel]}` query would list: contracts whose own code has the selector (indexed code hash, or the code the backfill found), minimal proxies of those the index never linked, and the clones and proxies the index links to any of them (one level, as the engine expands), where factory pools keep most of the value. `codeHash` is the code that has the selector (a clone's: its implementation's). Top 50 (max 200), ranked by the newest stored valuation of each contract through the core's `storedValuation` (value at risk: the larger of held and issued value, valuation adapters included), stated per row with its block (`valuedAt`); nothing is valued by this route; never-valued rows have `null`; then verified first. 30/min. |
| `GET /api/bytecode/stats` | analyzer version, codes (with metadata, signatures, proxies, stale, inferred), distinct selectors, cached signature names, address checks per chain and status, pending per chain |
| `POST /api/bytecode/backfill` | body `{chainId?, limit?, force?}`; 202 `{id, deduped: false}`, 200 when a backfill is already queued or running, 400 on bad params. A write route (admin token when one is set). 10/min. |

Every route has `describe` and `summary`, and JSON Schemas for params, query, body and response.

## Names for selectors

`signatures.ts` holds a built-in dictionary: common interfaces written by hand (ERC-20/721/1155/2612/2981/4626,
Ownable, AccessControl, Pausable, ERC-1967/Transparent/UUPS proxies, Safe, multicall/Multicall3, ERC-2771, Uniswap V2/V3,
Curve pools and gauges) plus `dictionary.ts`, 351 signatures that at least 25 analyzed codes share, named from verified
ABIs. Together they name 87% of the selector occurrences in the index (49% with the hand-written list alone).

Unknown selectors can be looked up in the openchain signature database, now run by Sourcify
(`https://api.4byte.sourcify.dev/signature-database/v1/lookup`; `https://api.openchain.xyz` serves the same API;
override with `BLAST_SIGNATURE_DB`): **opt-in** (`?lookup=1`, `--lookup`, the
drawer's "Look up unknown names"), because it tells a third party which selectors you are looking at while a bug may
still be private. At most 100 selectors per request, in batches of 40, paced at 2 requests/s. Requests carry the
Sourcify client's descriptive User-Agent (`blast-radius/<version>`, with `BLAST_SOURCIFY_CONTACT` appended, or
`BLAST_SOURCIFY_USER_AGENT` as it is: Sourcify asks every API client for one), never follow a redirect (a 3xx is a
failure), and a 429 or 5xx stops the batch: nothing more is asked until its `Retry-After` (else a minute, doubling while
refusals repeat) has passed. A returned name is kept only if it is a canonical signature whose keccak is the selector
(names are attacker-submitted text); names are cached forever, "nothing known" for a day, failures not at all. Names are
labelled with where they came from: `sourcify-4byte` for the default host, the host name for another
(`api.openchain.xyz`); names stored before say `openchain`.

## Web

- **Drawer section "Bytecode"** (order 25): metadata compiler next to the verified compiler with a clear
  `agrees` / `mismatch` badge (or "no metadata"), the effective compiler for unverified code (`inferred`, with the
  code it came from), size, dispatcher, the address check (`matches the index`, `changed since indexing`,
  `indexed without code`, `not checked yet` for empty code from the core, `check failed`), identical deployments,
  opcode flags, the selector table (12 shown, the rest behind "Show N more"; how many codes share each), "Look up
  unknown names" (usable again after every lookup; the section re-renders in place), and the 10 most similar indexed
  contracts with bars. Buttons: **Find similar deployments** with an 85% / 70% / 50% threshold whose default is the
  highest one that still reaches the most similar indexed code (70% for CRV/ETH, whose siblings score 80-82%; when no
  other code is even 50% similar the section says the search finds byte-identical deployments only), and **Find
  contracts with these selectors** (the 32 rarest selectors, mode `all`); both open the search with the condition
  filled in and run it on every chain with data. A minimal proxy shows a note linking its implementation. Look up and
  Start the bytecode backfill stay focusable while they work (busy and `aria-disabled`, a second press ignored), and
  focus comes back to the redrawn section's button.
- **While the analysis does not cover the index** (the detail route's `coverage`): the section says similarity is
  incomplete and how many contracts are not analyzed yet, offers **Start the bytecode backfill** (`POST
  /api/bytecode/backfill`; a write route, so the admin token when the server has one) and a link to the Index page,
  offers the condition's default 85% instead of a threshold derived from the partial set, and never says that
  nothing is similar (right after an upgrade, CRV/ETH's best analyzed match was a 54.6% pool while its 80-82%
  siblings were not analyzed yet).
- **Search field** `bytecode:conditions` (signature tab): a collapsible "Bytecode" group with the selectors list and
  mode (one per line; a pasted declaration stays one item), "Bytecode similar to" with threshold and chain, "Bytecode
  compiler" with examples, and "Opcodes the code uses" (a checkbox per flag, all / any). It owns the keys
  `selectors, selectorsMode, similarTo, similarChain, similarity, bytecodeCompiler, bytecodeFlags, bytecodeFlagsMode` and
  opens itself when a loaded query uses them. The group is `<details class="bc-adv bc-search">`, styled like the
  core's collapsible sections but never with the core's own `adv` class: the core opens "Advanced: regular
  expressions" for a loaded name or source regex by that class, and a feature group carrying it was opened instead,
  leaving the regex hidden.
- **Row badge** `bytecode:compiler`: on unverified rows, the bytecode compiler when it adds something the row does not
  already show (`vyper 0.3.7` from metadata or a verified twin; `≈ vyper 0.2.15` when inferred, with the similarity in
  the tooltip).
- Everything shown (names, signatures, addresses) is escaped through `html```; widths go through `data-w` +
  `applyWidths`; `bytecode.css` uses the design tokens, so light and dark themes both work. The pure helpers (how the
  selectors box splits text, which threshold to offer) live in `web/features/bytecode/logic.js`, which
  `test/bytecode-web.test.ts` runs under Node together with static checks of the web rules.

## Tables

| Table | Key | Indexes | What |
|---|---|---|---|
| `bytecode_code` | `id`, unique `code_hash` | `(meta_compiler, meta_version)`, `(inferred_compiler, inferred_version)`, `(version)`, `(proxy_target)` | one row per distinct code: blob key, metadata, dispatcher, proxy, flags, counts, MinHash (512-byte BLOB), inferred compiler |
| `bytecode_selectors` | `(selector, code_id)` | `(code_id)` | selector → codes and back (INTEGER selectors) |
| `bytecode_lsh` | `(key, code_id)` | `(code_id)` | band key (`band * 2^32 + hash`) → codes |
| `bytecode_addresses` | `(chain_id, address)` | `(code_hash)`, `(chain_id, status)` | what code was seen at an address, when, at which block, status (`ok`, `mismatch`, `nocode` settle it; `empty` = the core handed over no code, `error` = the check failed: both re-checked), the indexed hash when it differs |
| `bytecode_signatures` | `selector` | | remote names (JSON list; `[]` = nothing known) and when they were fetched |

KV keys: `bytecode:reference-at` (unix seconds of the newest reference code for compiler inference) and
`bytecode:backfill-lease` (the running backfill: owner, via, pid, startedAt, expires).

Lookups by code hash on the core `contracts` table select only `address, code_hash` first, so SQLite stays on the
covering index `contracts_code`; asked for more columns, its planner (with no `ANALYZE` statistics) scans the primary
key's `chain_id` prefix instead: 1.8 ms instead of 0.008 ms per lookup on this index (see "Core hooks this feature
uses" below: the core now runs `PRAGMA optimize` at open).

## Live checks (Ethereum index after the Vyper ingest: 24,471 contracts, on a copy)

- **Backfill**: the first full run checked 23,893 contracts in 72.6 s (80.2 s with the inference pass) with 23,894
  `eth_getCode` + 1 `eth_blockNumber` in 240 HTTP requests, 5,616 new codes, peak RSS 254 MB. Infura dropped 337 items
  under its rate limit; they were retried by a second run (the in-run retry was added after this). A third run found
  **278 contracts the index had recorded without code that do have code** (274 of them verified; the core's code fetch
  had stored failed `eth_getCode` answers as "no code"): 71 more codes. Total: all 24,471 contracts checked, 5,920
  distinct codes analyzed, 0 self-destructed, 0 changed. A later `--force --limit 3000` re-check: 3,000 addresses in
  14.6 s, 3,001 calls in 31 HTTP requests, 0 errors.
- **Analyzer speed**: analysis alone, median 0.18 ms per code (p90 0.34, p99 0.46). The hook end to end (analysis,
  blob, selector and LSH rows, link, features) over all 24,471 addresses: median 0.034 ms; 1.02 ms median (p90 3.2 ms)
  for a new code, 0.029 ms for a known one.
- **Selector precision/recall** against verified ABIs (Blockscout), one contract per distinct code, every compiler
  generation in the index, with analyzer version 2: 33 Solidity, 58 Vyper 0.1-0.2 (EQ), 45 Vyper 0.3.0-0.3.9 (XOR),
  26 Vyper 0.3.10+ sparse, 1 linear and 68 dense (63 of them the power-of-two and single-bucket tables version 1
  missed): **9,893 of 9,893 selectors found, 0 false, precision 1.0000, recall 1.0000, 231/231 codes exact**. 0
  Etherscan calls. Version 1 left 71 of the 1,281 dense codes with no selectors (66 `AND` prologues, 5 single-bucket,
  all Vyper 0.3.10 or 0.4.3); after re-analysis all 1,281 decode, and only two non-proxy codes have no dispatcher (a
  112- and a 180-byte contract with nothing but `__default__`). The re-analysis of all 5,920 stored codes from their
  blobs took 9.8 s, 0 RPC calls, peak RSS 218 MB; the LlamaLend V2 AMM `0x0b7e…2971` is now found by its own
  functions (`price_oracle_contract()`, `liquidity_mining_callback()`, `set_admin(address)`: 96 deployments, 88 before).
- **Metadata vs verified compiler**: 1,075 verified contracts carry compiler metadata (78 Solidity, 997 Vyper; 781
  codes): **100% agree**, 0 mismatches. 6,022 verified Vyper contracts have none (≤ 0.3.3 and 0.3.10+ runtime code).
- **similarTo CRV/ETH** (`0x8301…c511`, a Curve v2 crypto pool, Vyper 0.3.0): at the default 0.85 only the pool itself
  (no other code is ≥ 85% the same); at 0.7 the two sibling v2 crypto pools built with the same Vyper 0.3.0
  (`0x9838…427b` 81.9%, `0x98a7…eb8b` 80.4%); at 0.5 all ten v2 crypto pools including the 0.3.1 builds (CVX/ETH
  `0xb576…e0d4` 61.5%, then 57.9% ... 54.6%) and nothing else (the next code is a 0.2.15 pool at 41.8%). The same
  source compiled by another Vyper version changes enough codegen to drop to ~55-62%.
- **LSH recall vs brute force** (151 sampled codes against all 5,682 signed codes): 0.9997 at 0.5, 1.0000 at 0.7 and
  0.85, 0 false matches (the exact check decides); 549 candidates and 6.5 / 11.2 / 27.6 ms per lookup at 0.85 / 0.7 /
  0.5. The busiest code (CurveStableSwapNG, 1,120 near-identical codes) takes 1.2 s cold, 10 ms warm.
- **bytecodeCompiler `vyper:0.2.15 || 0.2.16 || 0.3.0`**: 2,514 deployments, the same set as the core compiler
  condition: **no unverified contract in this index is missed by the core**, and here is why. Every Vyper
  0.2.15-0.3.0 deployment in it is verified or an EIP-1167 clone of a verified implementation (the 2023 victims: CRV/ETH
  verified; alETH/pETH/msETH clones of `0x6326…b43e`), and those versions append no metadata, so an unverified copy
  could only be found by inference: of the 112 unverified, non-proxy codes (132 contracts) 40 have metadata, 1 a
  verified twin, 52 an inferred compiler (Vyper 0.2.11, 0.2.12, 0.3.1, 0.3.3, 0.3.10, 0.4.0, 0.4.3, at 0.91-1.0
  similarity) and 19 none; none of them falls in 0.2.15-0.3.0. Where metadata exists the condition does find what the
  core cannot: `vyper:>=0.3.4 <0.3.10` returns 2,038 deployments against the core's 1,980 (58 unverified contracts
  found by their metadata alone), `solc:^0.8.0` 9,919 against 9,910 (9 unverified).
- **Latency** on the full index (`value: false`; seed time / whole query): selectors `multicall(bytes[])` +
  `isTrustedForwarder(address)` 133 ms / 274 ms (241 seeds, 9,784 deployments, the TIME token included; the core's
  ERC-2771 preset finds verified ones only); selectors `any` of 3 common ones 134 ms (4,211 seeds); similarTo CRV/ETH
  14 ms cold, 7 ms warm / 13 ms; bytecodeCompiler 44-286 ms / 69-312 ms; as filters on the Vyper preset (607
  deployments, 4/4 victims): +similarTo 96 ms, +selectors 17 ms. Measured again after the review fixes, on a machine
  shared with other jobs (whole query, `tookMs`): similarTo CRV/ETH 15 ms warm (43-45 ms at 0.7 / 0.5); selectors
  multicall + isTrustedForwarder 172-233 ms; `any` of 3 common ones 0.9-1.1 s for 13,475 deployments (seed 194 ms;
  the rest is the core's expansion and ranking); bytecodeCompiler 0.37-0.6 s; bytecodeFlags 42 ms (`selfdestruct`) and
  82 ms (`tstore`, `tload`); the coverage check every condition runs once per chain, 8.9 ms.

### After the review fixes (same copy, analyzer version 2)

- **One code-less contract no longer blocks every list.** Reproduced as reported: on a fully backfilled copy served
  with an API and an admin token, `POST /api/index` of `0x…dead` (1 Etherscan call) stored it as `nocode`; the
  hook recorded `empty`. Before the fix all three conditions answered 422; now `selectors`, `similarTo` and
  `bytecodeCompiler` answer 200 with one warning ("1 indexed contract(s) on Ethereum were recorded without bytecode …").
  The backfill with the schedule's params then checked it (2 RPC calls, `nocode`) and the warning is gone. A run with
  nothing pending: 0 RPC calls, 0.22 s.
- **Stale "nothing similar" inferences.** Reproduced the reviewer's sequence on a fresh copy: `bytecode backfill
  --limit 1500` analyzed the unverified `0x10d6…36b3` (inference: nothing similar) but not its verified original
  `0x4cdc…db75`; `bytecode show 0x4cdc…` analyzed the original (a reference: verified code new to the analysis);
  `bytecodeCompiler: "vyper:0.4.3"` then lists `0x10d6…` with `vyper 0.4.3 inferred: bytecode 95% similar to verified
  0x4cdc…db75` (1,211 rows; before the fix 0x10d6 stayed out until a `--force` backfill).
- **Type aliases**: `transfer(address,uint)`, `transfer(address to, uint amount)` and `transfer(address,uint256)` all
  give 3,747 seeds and 6,651 deployments (the alias used to give 0, without an error).
- **Pasted declarations**: `function multicall(bytes[] calldata data) external returns (bytes[] memory results)` plus
  `function isTrustedForwarder(address forwarder) public view returns (bool)`, as typed into the web form: 241 seeds,
  9,784 deployments, the TIME token included (it used to be a 400).
- **similarTo outside the index**: with the API token (not admin), `POST /api/query {similarTo: <Uniswap V2 router>}`
  answers 200 and `bytecode_code`, `bytecode_lsh` and `blobs` keep their row counts (5,920 / 181,824 / 8,717); the GET
  detail route still answers 403 for that address.
- **Selector report** for `exchange(int128,int128,uint256,uint256)` (`0x3df02124`): 1,908 deployments (1,354 direct,
  554 clones), the same number `POST /api/query {selectors: ["0x3df02124"]}` returns; ranked first the $28.4M stETH
  pool clone `0x828b…6056`, the drained alETH 4th and pETH 5th, msETH 20th (none of them was in the old top 200).
  184 ms with 1,908 stored valuations to merge.
- **bytecodeFlags** (`includeProxies: false`, against `features: ['code:<flag>']`): `create` 264 vs 258, `create2` 94 vs
  93, `origin` 289 vs 272 (9 unverified contracts, and 8 "verified" minimal proxies the index recorded without code and
  never linked, judged by their target), `tstore` 372 vs 348 (24 unverified); `selfdestruct` and `callcode` the same.
- **Concurrent backfills**: two `bytecode backfill --limit 200` started together on a fresh copy: the first checked 200
  addresses (201 calls in 3 HTTP requests), the second refused in 0.1 s ("another bytecode backfill is running: cli (pid
  …), running since …"), exit 1; 200 new checks in all.
- **Browser** (own tab on :8860, zero console messages): the CRV/ETH drawer offers 70% (its siblings score 80-82%) and
  "Find similar deployments" lists 3 pools; a contract with no code ≥ 50% similar says so; "Look up unknown names"
  works twice in a row (14 of 15 named, then nothing new to ask); declarations typed into the selectors box run; a share
  link with `bytecodeFlags` restores the opcode checkboxes; light theme at 375 px has no overflow.

## Core hooks this feature uses

All in the core now:

1. **`code:*` features search unverified contracts** (`src/query/engine.ts` `sourceMatches`), minimal proxies left out
   of the base (they come back through the expansion as clones of a matching implementation), and the core asks the
   code analyzers for their **coverage** (`CodeAnalyzer.coverage(chainId, features)`) so such a search is partial
   while contracts are not analyzed yet. This feature answers it (`store.ts featureCoverage`).
2. `src/sources/rpc.ts` `batch` asks again for items a provider drops (Infura answers items over its per-second
   credit limit with id-less -32005 errors). That was the root cause of the 278 contracts stored without code.
3. `src/db/db.ts` `openDb` runs `PRAGMA optimize`, so the planner uses `contracts_code` for
   `chain_id = ? AND code_hash = ?` lookups.
4. Services (`registerService`) for the catch-up, and the jobs API (`submitJob` in the scheduled lane, `waitForJob`).

## Limits

- Compilers: an unverified Vyper ≤ 0.3.3 or 0.3.10+ contract only gets a compiler by inference (≥ 90% similar to
  known code), which can be off by a neighboring version (0.2.15 and 0.2.16 produce near-identical code); evidence and
  the badge say "inferred". Solidity before 0.5.9 names no version.
- Similarity is about code shape: the same source built by another compiler version scores lower (55-62% for the
  Curve v2 pools above), and unrelated contracts from one compiler share boilerplate (most pairs score below 0.3).
- LSH misses about 0.03% of true neighbors at threshold 0.5 (none at ≥ 0.7). With more than 1,500 candidates above
  the estimate cut, the rest are judged by their MinHash estimate (`exact: false`).
- Selectors are found by dispatcher shapes; a hand-written (Huff, assembly) dispatcher or an unknown compiler
  generation yields fewer or none (`dispatch: none`). Dense selector tables inside blueprints are not decoded.
- Flags count live opcodes, including code embedded as data that happens to follow a JUMPDEST (a factory's child
  initcode), so a factory may carry its child's flags.
- The backfill fetches each address (about 80 Infura credits per `eth_getCode`); the analysis itself is free. The
  schedule checks at most 2,000 addresses per 10 minutes, so a fresh index is faster to backfill by hand.
- `similarTo` with a not-indexed example spends one to three RPC calls (code, EIP-1967 slot, implementation code;
  memoized for a minute) and stores nothing (`POST /api/query` is limited to 60 per minute per client).
- The selector report ranks by stored valuations, which may be at different blocks (each row says which); it never
  values anything itself. The query with the same selector values one block per chain.
- Compiler inference is refreshed when references change by a marker with one-second resolution: a "nothing similar"
  stored in the same second as a new reference is simply checked once more.

## How to test

```bash
npx tsc --noEmit -p .          # typecheck
node --disable-warning=ExperimentalWarning --test test/bytecode*.test.ts
BLAST_FEATURES=bytecode BLAST_DB=<copy> npm run cli -- bytecode backfill
BLAST_FEATURES=bytecode BLAST_DB=<copy> npm run cli -- bytecode show 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511
BLAST_FEATURES=bytecode BLAST_DB=<copy> npm run cli -- query --where '{"similarTo": "0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511", "similarity": 0.5}' --no-value
BLAST_FEATURES=bytecode BLAST_DB=<copy> npm run cli -- query --where '{"bytecodeFlags": ["selfdestruct"]}' --no-value
```

After upgrading the feature, the server catches up by itself at start (the `bytecode:catch-up` service, when more
than 2,000 contracts are pending; otherwise the schedule's next run, at most 10 minutes away), or run `bytecode
backfill` once by hand: it checks every contract not checked yet and re-analyzes stored codes of an older analyzer
version from their blobs, without RPC. Until it is done, bytecode conditions and `code:*` searches answer 422
(partial) and the drawer says similarity is incomplete.

The CLI's text output drops control, zero-width and bidi characters from names, compiler strings and errors (they
are chain data or attacker-chosen source); `--json` keeps the data and escapes those characters (`\u202e`).

The tests need no network: RPC (`rpc(1).batch`, `blockNumber`), Etherscan and `fetch` are mocked. They cover the
disassembler and liveness, every metadata format and 3,000 malformed inputs, ten real codes against their verified ABIs
(one per dispatcher generation, plus four dense tables in the `AND` and single-bucket shapes, the LlamaLend V2 AMM
among them) and synthetic dense tables of every shape and record size, MinHash against exact Jaccard, the analyzer
hook inside the core fetch (`empty` for code-less answers), the backfill (dropped items, self-destructed code,
contracts indexed without code, limit, resume, cancel, force, the lease against a second job, the CLI and a takeover,
a chain whose head block cannot be read, and contracts indexed on a chain the registry does not know: each an error in
its summary while the other chains are checked),
the schedule, the four conditions alone and combined, partial lists versus warnings, inference (including refreshes
after newer reference code, and never from code outside the index), in-memory examples, the selector report's clones
and ranking, type aliases and declaration splitting, the enricher, the remote lookup (batched, verified, cached,
bounded), every route (including the admin token on the write route) and the CLI in a child process.
