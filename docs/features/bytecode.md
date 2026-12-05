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
`test/bytecode-http.test.ts`, `test/bytecode-function-search.test.ts`, `test/bytecode-web.test.ts`, `test/evm-native.test.ts`. The code view (disassembler
and decompiler, see "Code: disassembly and decompiler" below) adds `disasm.ts` (the TypeScript disassembler: the port
of `evm -d`, and the listing), `cfg.ts` (the control-flow graph), `decompile/` (the decompiler), `decompile-run.ts`
and `decompile-worker.ts` (running them), the browser's `web/features/bytecode/decompiled.{js,css}`, and
`test/bytecode-disasm.test.ts`, `test/bytecode-disasm-slow.test.ts`, `test/bytecode-cfg.test.ts`,
`test/bytecode-cfg-deadline.test.ts`, `test/bytecode-decompile.test.ts`, `test/bytecode-decompile-storage.test.ts`,
`test/bytecode-decompile-call-overflow.test.ts`, `test/bytecode-decompile-not-analyzed.test.ts`,
`test/bytecode-decompile-limits.test.ts`, `test/bytecode-decompile-review.test.ts`,
`test/bytecode-decompile-http.test.ts`, `test/bytecode-decompile-slots.test.ts`, `test/bytecode-code-panel.test.ts`,
`test/bytecode-decompile-cli.test.ts` with their fixtures in `test/fixtures/evm-disasm/` and
`test/fixtures/decompile/`. The native disassembler, wjmelements/evm, is run by `evm-native.ts`, built by
`scripts/build-evm.sh` into `vendor/evm/`, and tested with `test/fixtures/evm-native/` (`fake-evm.js`, a stand-in,
and `codes.json`, written by `scripts/evm-fixtures.ts`; below).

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
| Routes | `GET /api/bytecode/<chain>/<address>`, `GET /api/bytecode/selector/<sel>`, `GET /api/bytecode/stats`, `POST /api/bytecode/backfill`, `GET /api/bytecode/<chain>/<address>/disasm`, `GET /api/bytecode/<chain>/<address>/decompile` | |
| CLI | `bytecode backfill`, `bytecode show`, `bytecode similar`, `bytecode selector`, `bytecode stats`, `bytecode disasm`, `bytecode decompile` | group "Bytecode" |
| Native tool | `evm -d` of wjmelements/evm, `vendor/evm/bin/evm` (`npm run evm:build`) or `BLAST_EVM_BIN` | the disassembler, run fenced; the TypeScript port where it is not built or fails ("Disassembler: wjmelements/evm") |
| Health check | `bytecode:disassembler` | a line of the ops doctor: which disassembler runs (ok, skip when none is built, warn when one does not answer or is of another commit) |
| Migrations | `140-bytecode-tables`, `141-bytecode-proxy-target-index`, `142-bytecode-no-proxy-shell-features`, `143-bytecode-decompiled`, `144-bytecode-lsh-target` | tables `bytecode_*`; 142 drops `code:*` rows written for minimal-proxy shells; 143 adds the decompiler's cache and the event-name cache; 144 flags the LSH rows of codes that may get an inferred compiler (`target`) and indexes them for marking |
| Web | drawer section `bytecode` (order 25) with its Code panel, search field `bytecode:conditions`, row badges `bytecode:compiler` and `bytecode:decompiled` | |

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

Open **Functions** for a standalone lookup by function name, ABI signature, or four-byte selector. A bare name lists
known signatures from the built-in dictionary and local cache. Select a signature to browse deployments with that
selector. The page shows per-chain counts and paginated results from the analyzed index, including recorded links to
proxy implementations. A shared selector describes an interface and can collide with another signature. Search uses
stored records through `GET /api/bytecode/function-search`.

Select a chain count to drill into that network. **Rank by** orders the deployments by chain and address (the
default) or by **Live holdings (USD)**, which signed-out visitors can use too. That ranking reads what every matching
deployment in scope holds now: its chain's native coin (through Multicall3's `getEthBalance`) and those of the core
token list's main assets the chain has (the wrapped native coin, WETH, USDC and its main bridged forms, USDT or USDT0,
DAI and WBTC; the list has no WBTC on Base), with `balanceOf` at the chain's head minus 2, in Multicall3 batches of
1,000 reads, through `INFURA_PROJECT_IDS` only (no `RPC_URLS` or public endpoints). Amounts are priced with the core's
current USD prices (DefiLlama, kept 15 minutes in the core's price cache, the ranking's only database write). Other
tokens, LP and vault positions and a token's own supply are not counted, so a deployment can hold more than its
figure. Deployments holding a counted asset come first, largest first (ties by chain and address), then those holding
none of them, then those whose read failed (**Unavailable**, never shown as $0), then those not read this time
(**Not read**), each by chain and address. Each row shows its figure, its largest assets and the block read; an asset
held without a current price is named and not counted (`src/features/bytecode/holdings.ts`).

The reads spend the operator's Infura quota for anonymous visitors, so they are bounded. Every post a ranking's reads
send, the RPC pool's own re-sends included, is counted and checked against these limits before it is sent; once one is
reached, the ranking sends nothing more:

- At most `BLAST_FUNCTION_HOLDINGS_CALLS_PER_HOUR` eth_calls (default 600; `0` turns the ranking off) are posted in
  any hour.
- One visitor (an IP address; IPv6 by /64) posts at most half of that in an hour. When its first ranking in the hour
  needs more, it may post what that ranking posted plus the estimate of reading what it left without a figure, so a
  search can finish it. Callers exempt from cost limits (a plain local server; the admin when `BLAST_ADMIN_TOKEN` is
  set) are not limited.
- A ranking posts nothing after 5 minutes (a post already sent may take up to 30 seconds to answer), after its
  visitor leaves (a new search on the page cancels the previous one), or once Infura leaves a chain's head block or a
  whole slice of reads unanswered (its rate limits apply to the project across chains).
- A ranking whose estimate (every post answered) does not fit what is left of the hour's budget, or of what the
  visitor may still post, is refused with a 503 before it waits or reads. The message says whether nothing is left or
  only not enough for this many deployments (then one chain may still fit).
- One ranking reads at a time across visitors, one chain and one post (up to 8 eth_calls) at a time. Four more may
  wait; others get a 503.
- A ranking covers at most 50,000 deployments (400: on all chains, choose one chain).
- Each address's figure is kept for 30 minutes (2 minutes when its read failed or it holds an asset without a price
  now) and serves every selector it matches.

Only a search reads: the first page of a new search. The pager's pages, page 1 included (`read=0`), are pages of the
last ranking made for the same visitor, selector and scope, for 5 minutes after it was made, so paging never reads,
waits or meets the budget; without that ranking, a page ranks the figures kept now (and is not kept itself, so pages
that read nothing never push a visitor's ranking out). What a ranking did not read shows as **Not read**, and the page
says why and when to search again: the time limit or Infura not answering (search again), the hour's budget or the
visitor's share (later in the hour), re-sent requests that used what a visitor's first ranking in the hour was allowed
(search again now: that ranking keeps an allowance to finish, as long as its figures are kept), or a page that found no
ranking to show (search again). A cold ranking of `balanceOf(address)` (about 36,500 matches) takes about 250
eth_calls. Without `INFURA_PROJECT_IDS`, when the budget or the visitor's share cannot cover the ranking, while busy,
when Infura answers nothing (no head block, and no figure in scope to show) or when no USD price is available, the
ranking answers 503 and the address order still works; reads Infura leaves unanswered come back as **Unavailable**
rows. Each read logs one line (`function holdings: read N deployment(s) …`) with what it posted, its estimate, how
long it took, the hour's total and why it stopped.

The **Public LP ranking** appears directly on Function Search.
It loads automatically, including for signed-out visitors, and ranks the configured pool sample by USD liquidity.
Use its **Pool chain** and **Token symbol or pair** filters to explore the snapshot and **Check reserves** to read
the token amounts. The pool sample is independent of the selector and analyzed deployments. [Public LP ranking](lp-pools.md)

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
  `GET /api/bytecode/<chain>/<address>` may store one; such a code lends its compiler only once an indexed contract runs
  it, see below.) The lookup (up
  to 1,500 exact comparisons, about 2 ms each when the code's shingle set is not cached) and the filter (one comparison
  per row) yield to other requests between steps. Evidence: `bytecode 93% similar to 0x1234…5678`.
- **`bytecodeCompiler`**: `{ bytecodeCompiler: 'vyper:0.2.15 || 0.2.16 || 0.3.0' | 'solc:^0.8.0' | 'vyper' }`
  (ranges as in the core compiler condition, `solidity` accepted for `solc`). A code's compiler is, in this order: its
  metadata version; else the compiler of a verified contract with identical code (any chain); else an inferred one:
  the compiler of the most similar code that has one and that an indexed contract runs, if at least 90% similar
  (computed by the backfill, or on the fly within a 3 s budget, yielding to other requests between codes and between
  the steps of one inference). An
  inference is asked again when similar reference code appears: a code with a metadata version is stored or gets its
  first indexed contract (one an admin's lookup stored), a verified
  contract's code enters the analysis or is newly linked to it, a contract gets verified source (a contract the index
  holds no code for at that moment, a re-fetch whose code read failed, has its old link dropped: the read that finds
  the code again links it anew and marks). Each such event marks due (`inferred_at = 0`)
  exactly the stored inferences that code can change: codes that share an LSH band with it and whose MinHash estimate
  clears the similarity lookup's own cut (store.ts `markReference`, which reads only the LSH rows of codes that may get
  an inferred compiler: a partial index, migration 144), never the whole index. So an unverified copy
  analyzed before its verified original still gets the original's compiler: the condition re-checks a marked "nothing
  similar enough" within its budget (past it: a warning), and the backfill re-checks every due inference on its next run
  and every inference once a day (for changes no event marks). Minimal proxies have no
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
   or marked due by similar reference code since (`inferred_at = 0`, see `bytecodeCompiler` above). Once a day
   (`INFER_FULL_SEC`; kv `bytecode:inference-full-at`, the start of the last complete pass) and with `force`, every
   such code is inferred again, which covers what no event marks (a lender that stops lending: its contract runs other
   code now, leaves the index or loses its verification). So does the first run after step 1 re-analyzed anything (step 1
   deletes that record before it starts, and marks nothing itself: new signatures can change any inference, and queries
   run between its slices) and every run while kv `bytecode:reference-at` is there (written by versions before 0.2.6,
   whose references marked nothing per code: an upgrade, or a rollback and upgrade again); the complete pass deletes
   it. A code a verified contract runs needs no inference (its compiler is the verified one); it is stamped instead
   (`inferred_from = 'verified'`, `inferred_at`): no reference marks it, the runs that re-check only the due codes
   skip it, and a complete pass reads it again (and infers it once no verified contract runs it any more). Each
   inference is its own statement, so no write transaction is held open across the similarity reads, and it is stored
   only while the code still has the signature it was computed from, and only when no near reference was stored while
   it was in progress (`store.ts` `inferCompilerPaced`: its lookup may have read the candidates before that code was
   there; the code then stays due). An inference in progress while step 1 re-analyzed codes (a query's, in this
   process) stores nothing either: the complete pass that follows a re-analysis stores every answer.

**The run never holds the server.** The backfill runs on the server's thread, next to the requests it answers, so every
step works in time slices (`src/util/async.ts` `slicing`, 15 ms): re-analysis and the recording of each `eth_getCode`
batch in short transactions of their own, and the inference pass one code at a time, each inference in steps of its own
(a read of up to 500 candidate rows, one exact comparison, one lender check: about 4 ms in all for most codes, a few
hundred for code with thousands of near twins), with a turn of the event loop between slices, and one between the
chains' backlog counts (a read of each chain's contracts). What is left in one piece is a single statement, one code's
analysis with the code:* features of the addresses that run it (in step 1 too: a forced run or an analyzer upgrade
re-analyzes a code that thousands of addresses run in one piece, about 90 ms for the largest on a laptop), or one
code's own shingle set: on a copy of the live index (24k codes) a run with nothing to do holds the thread for at most
about 30 ms at a time, a run after new references about 20 ms, a re-check of every inference about 65 ms (85 ms with
`force`, which re-analyzes every code too; 390 ms, 1.1 s and 15.4 s before 0.2.6).
Each run says how long the event loop was held at most while it ran (`loopMaxMs`, below): how long it took (`ms`)
says nothing about that, since it yields to requests throughout. Before 0.2.6 one global
marker (kv `bytecode:reference-at`, which the first complete pass now removes) made every inference due whenever any
reference appeared, so every 10-minute run re-inferred all of them in one synchronous loop: 4.5 to 12 s during which
the server answered nothing.

**One backfill at a time per database.** Job dedupe (key `any`) only works inside one server, so the run also takes a
lease in kv (`bytecode:backfill-lease`: owner, pid, start, expiry 120 s, refreshed after every batch of step 2 and
every 5 s in steps 1 and 3) under
`BEGIN IMMEDIATE`. A job that finds it held ends `done` with `skipped: "another bytecode backfill is running: cli (pid
…), running since …"` and does nothing; the CLI refuses with that message and exits non-zero. A crashed run's lease
expires; a run whose lease was taken over (it stalled past the expiry) stops at its next batch, slice or code (and
records in full the batches it was already answered: their answers are paid for).

Progress goes through `ctx.progress`, the signal is checked between batches, and the result is a summary per chain
(`checked, ok, mismatch, foundCode, nocode, destroyed, errors, newCodes, rpcCalls, retried, batches, block`, and
`error` when the chain could not be worked on: its head block could not be read, its RPC being down, throttled or not
configured; or the index holds contracts under a chain id the chain registry does not know (one dropped from
`src/chains.ts`, or rows another build wrote), which has no RPC at all and is named `chain <id>` in the log. That is one
error in its summary, logged; its contracts stay pending, and the run goes on with the other chains instead of failing
as a whole), plus
`reanalyzed`, `inferred`, `inferChecked`, `inferFull` (step 3 re-checked every inference to the end, not only the
due ones: the daily re-check, the first run after a re-analysis or after a version before 0.2.6 ran, or `force`; a
re-check stopped part-way is false, and the next run starts it again), `aborted`, `ms`, `loopMaxMs` (the longest the
server's event loop was held while the run went on, in ms: how late a timer due every 10 ms fired at most, whatever
held it, so within about a slice of the longest hold; the number to judge a run's effect on the server by, shown in the
jobs list as "server held at most") and,
when the lease was held, `skipped`. Every result (a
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
| `GET /api/bytecode/function-search?q=Q[&chainId=C][&page=N][&rank=address\|holdings][&read=0\|1]` | `q`: a function name, an ABI signature (canonicalized as for `selectors`) or a four-byte selector, up to 300 characters. A name answers `{kind: 'signatures', name, signatures: [{signature, selector}] (≤ 50), truncated}`: the overloads known here (built-in names and cached signatures). A signature or selector answers `{kind: 'matches', selector, signature, rank, total, page, pageSize: 50, byChain: [{chainId, count}], rows: [{chainId, address, name, match: direct\|clone\|proxy, implementation}], coverage: {complete, unanalyzed, unchecked, stale, byChain}}`: the deployments whose analyzed code has the selector, then the minimal proxies and proxies linked to them (one level), ordered by chain and address, 50 per page, with `rank: 'address'`: stored records only, no network request. With `rank=holdings` (`rank: 'holdings'`) the matches in scope are ranked by what they hold now (see "Function Search" above: read through Infura, priced with DefiLlama, kept 30 minutes per address): each row adds `heldUsd`, `heldAt` (the block read), `heldAssets` (`[{symbol, usd}]`, its largest assets of $1 or more, at most 3), `heldUnpriced` (assets held without a current price, not counted) and `heldStatus` (`read`, `failed` or `unread`: not read this time), `heldUsd` and `heldAt` null unless read; the answer adds `holdings: {basis, held, none, unavailable, unread, stopped, chains: [{chainId, assets, unpriced}]}` (how many hold a counted asset, hold none, are unavailable (failed or not read), were not read this time and why: `time` (the time limit), `infura` (Infura stopped answering), `budget` (the hour's budget ran out), `share` (this client's share of it ran out), `resent` (requests Infura made it send again used what this client's first ranking in the hour was allowed; a search now reads the rest) or `kept` (a page that read nothing, a later one or `read=0`, and found no ranking of this search for this client, so it ranks the figures kept now), `null` when all were read; per chain the assets read and those that the figures shown hold without a price). Page 1 reads what is not kept, unless `read=0` (the pager going back to page 1); a later page, and page 1 with `read=0`, is a page of the last ranking made for the same client, selector and scope (for 5 minutes after it was made), else ranks the figures kept now, and reads nothing. 400 when more than 50,000 matches are in scope; 503 when the ranking is off, Infura is not configured or answers nothing (no head block and no figure in scope), other reads keep it busy, what is left of the hourly budget or of this client's share of it cannot cover the ranking, or no USD price is available; reads Infura leaves unanswered come back as unavailable rows (200). The server keeps each chain's matches and coverage for a selector for 5 minutes (at most 200,000 rows in 500 lists), so newly analyzed code can take that long to appear. 400 for a bad `q`, `chainId`, `page`, `rank` or `read`. 30/min. |
| `GET /api/bytecode/stats` | analyzer version, codes (with metadata, signatures, proxies, stale, inferred), distinct selectors, cached signature names, address checks per chain and status, pending per chain, and `disassembler`: `{engine: native\|port, available, via: env\|vendor\|null, commit, pinned, problem}` (which disassembler runs; no local path). `bytecode stats` prints the same |
| `POST /api/bytecode/backfill` | body `{chainId?, limit?, force?}`; 202 `{id, deduped: false}`, 200 when a backfill is already queued or running, 400 on bad params. A write route (admin token when one is set). 10/min. |
| `GET /api/bytecode/<chain>/<address>/disasm[?format=evm\|listing]` | the stored code as assembly, `text/plain` (see "Code: disassembly and decompiler"). 30/min. |
| `GET /api/bytecode/<chain>/<address>/decompile[?lookup=1][&timeout=30000]` | the stored code decompiled, JSON (see "Code: disassembly and decompiler"). 20/min. |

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

## Disassembler: wjmelements/evm

The bytecode feature's disassembler is `evm -d` of [wjmelements/evm](https://github.com/wjmelements/evm), William
Morriss's EVM toolkit in C (an assembler, this disassembler, an interpreter); he is a core contributor to Ethereum.
It prints "function syntax" assembly that its own assembler reads back: `33ff` is `SELFDESTRUCT(CALLER)`, and each
opcode takes the statements before it as its arguments when there are enough (`JUMPI(0x0010,ISZERO(DUP1))`). The
tool is public domain under the Unlicense
([LICENSE](https://github.com/wjmelements/evm/blob/4c832fe5b45e13eb2f978ffa5c6822b2a2e03057/LICENSE) at the pinned
commit): nothing is owed, and it is credited here anyway.

**Native first, the port as the fallback.** `src/features/bytecode/evm-native.ts` runs the real binary wherever it is
built and answers the probe; everywhere else (no C compiler, a failed run) the TypeScript port, `evmAsm` in
`disasm.ts` (a byte-exact port of `evm -d`, also the oracle the differential test compares with), answers instead.
A caller passes the port in:

```ts
import { disasmEvm } from './evm-native.ts';
import { evmAsm } from './disasm.ts';

const r = await disasmEvm(code, evmAsm);       // { text, via: 'native' | 'port', warning? }
// r.warning: "wjmelements/evm not used: <why>; disassembled by the TypeScript port"
```

`disasmEvm(codeHex, fallback, opts?)` takes hex with or without `0x`; input that is not hex, has an odd number of
digits or is over 49,152 bytes (the initcode limit, EIP-3860) is a 400 (`httpError`) before anything runs. The
fallback gets the same input the tool would (lower-case hex without `0x`). A tool failure never throws: it is the
warning.

**The pin.** wjmelements/evm `4c832fe5b45e13eb2f978ffa5c6822b2a2e03057` (2026-10-30, upstream HEAD on 2026-11-26, a
commit GitHub shows as verified (signed): "fix(disassemble): preserve leading zeroes in push constants"), in
`scripts/build-evm.sh` and `EVM_COMMIT` in `evm-native.ts` (a test checks that they agree). `bin/evm` links
libsecp256k1 for the ECRECOVER precompile; the evm tree pins it as a submodule, bitcoin-core/secp256k1
`6e2c8bc4ecdc6e71dbe7a368f360d8d453ce435d` (2026-08-03, "release: prepare for 0.8.0"), pinned by the script too.

**Building it.** `npm run evm:build` (`sh scripts/build-evm.sh`, POSIX sh, `set -eu`; `npm run evm:build -- --force`
fetches and builds again even when the installed build is current). Installs never build it (npm runs with
`--ignore-scripts`): only this command does. It needs git, make, a C compiler (gcc, else cc; or `CC`), ar, perl and
bash, and network to github.com for two fetches:

1. `git fetch --depth 1` of the exact evm commit into a fresh directory next to `vendor/evm`, and a stop with an error
   unless `HEAD` is that sha; then the same for the secp256k1 commit, after checking that the evm tree's gitlink is
   the one pinned.
2. libsecp256k1 compiled straight from the three sources its own build compiles, with the recovery module and the
   table sizes its configure defaults to (no autotools needed), and `make bin/evm` with `SECP256K1=` naming that
   archive and `MAKES=.make/bin/evm.d` (the Makefile otherwise generates dependency files for every program and test,
   and those for `dio` and the websocket client need libcurl's headers; `bin/evm` needs neither).
3. The new binary must answer the probe. Then it is installed alone: the new `vendor/evm` holds `bin/evm` (mode
   0755) and `.blast-commit` (the sha), nothing else. The checkout it was built in (the sources, `.git`, the secp256k1
   tree, the objects, a macOS `bin/evm.dSYM`, upstream's own docs and its `CLAUDE.md`, which a coding agent reading
   files under `vendor/evm` would load as instructions) is deleted first, and the installed copy must answer the probe
   again without it: the binary needs nothing from its build tree at runtime (libsecp256k1 is linked in statically
   and the Makefile adds no shared library: `otool -L` lists only `libSystem` on macOS; on Linux that leaves the C
   library). That directory then
   replaces `vendor/evm`. A failed build, at any step, leaves the previous one in place (the script says so) and
   nothing next to it.

Run again, it is a no-op (0.01 s here: one probe) while `.blast-commit` is the pin, `bin/evm` answers the probe and
`vendor/evm` holds nothing else; there is no checkout left to ask for its `HEAD`. A current build made before the
checkout was pruned (the whole tree, with the pinned stamp and a binary that answers) is pruned without a fetch: its
binary is installed alone as above. What a run killed outright (SIGKILL, a power cut) leaves next to `vendor/evm`
(`vendor/.evm-build.*`, which holds a checkout, and `vendor/.evm-old.*`, which holds the previous build when the run
stopped in the middle of the swap) is removed by the next run of the script, before its no-op check, so an up-to-date
run clears it too; a previous build with nothing in `vendor/evm`'s place is put back first. A run names those
directories after its pid (`.evm-build.<pid>.XXXXXX`), so another run never removes those of a run still going; a
leftover that cannot be removed (a root-owned one of a killed `sudo` run) is reported and left. On the Mac this was
written on (arm64, Apple clang 21, GNU make 3.81) a whole build takes about 7 s. `vendor/` is in `.gitignore` and
`.dockerignore`.

**Moving the pin.** `EVM_COMMIT` in the script and in `evm-native.ts`, `SECP_COMMIT` to the gitlink of the new tree
(the build stops with both values when they differ); then build, and regenerate the expected outputs (**Regenerating
`codes.json`**):

```bash
npm run evm:build
node --disable-warning=ExperimentalWarning scripts/evm-fixtures.ts <copy of an index .sqlite> [<out.json>]
node --disable-warning=ExperimentalWarning --test test/evm-native.test.ts
```

**Regenerating `codes.json`.** `scripts/evm-fixtures.ts` writes `test/fixtures/evm-native/codes.json` (or
`<out.json>`) with the pinned vendor build, whatever `BLAST_EVM_BIN` says, and refuses to run when that build is
missing or of another commit. It reads the ten Ethereum codes `test/bytecode.test.ts` checks (one per dispatcher
generation) from the index copy it is given, read-only (`bytecode_code` and `blobs`, each checked against its code
hash): a copy whose bytecode analysis holds them (run `bytecode backfill` on it with `BLAST_DB=<the copy>` if it does
not). It needs nothing else: never `data/` (a path inside it is refused: copy the index first), no `BLAST_DB`. The
synthetic codes are assembled by the script. Each code is disassembled four times through `disasmEvm`; it is kept when
the four outputs agree and no line is a statement the pinned tool can leave without its NUL (a bare hex constant of 7,
11, ..., 31 bytes; a statement of 30, 60, 120, ... characters), so its expected output is the same on every allocator;
the script lists the codes it leaves out, and why. The `about` text gives the counts it kept. Review the diff: an
expected output that changed is the new tool's change. Run twice on the same build and copy, it writes the same bytes.
At the pin above it keeps 5 of the 10 mainnet codes (four print stray heap bytes on macOS, one has statements of 30
characters) and all 25 synthetic ones.

**Where it runs from.** `BLAST_EVM_BIN` (an absolute path, or one relative to the repo root), else
`vendor/evm/bin/evm`. It is never looked up on PATH: go-ethereum ships another program called `evm`. The Docker
image builds it in a stage of its own (`evm`, `node:24-slim` with build-essential and git) and copies what the script
keeps: the binary, owned by root with mode 0755, to `/usr/local/libexec/blast-radius/evm/bin/evm`, named in
`BLAST_EVM_BIN`, and its `.blast-commit` (0644) two directories up, to `/usr/local/libexec/blast-radius/evm/`, where
the status reads the commit, so `GET /api/bytecode/stats`, `bytecode stats` and the doctor name it in the image too.
CI's docker job checks the owner, the mode, the probe, that the stamp is the script's pin, and that no compiler came
along. CI's test job runs `npm run evm:build` before the tests, so the tests below run against the real tool there.

**Guardrails.** Bytecode is attacker-chosen, so the tool runs as any external tool fed such input should:

| Guard | What |
|---|---|
| Which binary | `BLAST_EVM_BIN` or the vendor build, never PATH; it must be a regular, executable file |
| The probe | `33ff` on stdin must print exactly `SELFDESTRUCT(CALLER)` and a newline, with status 0 (go-ethereum's `evm`, say, does not). Asked once per binary (path, inode, size, times) and cached: an answer for as long as the file is the same, a failure for a minute |
| No shell | `execFile(bin, ['-d'])`: the code goes to stdin, never into argv, and only after the input check, so a shell metacharacter can neither be passed nor matter |
| Time | `BLAST_EVM_TIMEOUT_MS` (1-600000, default 2000), then SIGKILL. Real codes take milliseconds: the slowest of 3,742 fuzzed codes (every opcode, random and code-like bytes up to 49,152) took 137 ms. The tool is quadratic in a nested chain, which a hostile code can be: 49,150 nested CALLDATALOAD (the longest name of a one-argument opcode, so the worst such chain), the most it is given, took 4.6 s here (as many ISZERO: 2.7 s here, about 9 s on a loaded machine). The code view never passes more than 24,576 bytes (the most runtime code can hold): as many nested CALLDATALOAD took 1.2 s, 3 to 5 s on a loaded machine (ISZERO: 0.7 s). Such a code holds a run slot 2 s at most, and the port answers; then it is remembered (by the binary and the code, up to 1,000 codes, for an hour) and goes straight to the port, unless a request gives the tool more time than it had. `evmToolStatus()` probes synchronously when nothing is cached, for at most 2 s (the doctor's check probes asynchronously first) |
| Output size | 16 MB (`maxBuffer`), then the tool is killed |
| Environment | `PATH` alone: no keys, no tokens; a fresh temporary directory as its working directory, removed after the run. That keeps the keys out of its environment, not out of its reach: it is not sandboxed and runs as the server's user, so it could read the server's environment (`ps -E` on macOS, `/proc/<pid>/environ` on Linux), that user's files (`.env`, the database) and the network. What stands between attacker bytecode and those is the memory safety of `evm -d`: at the pin it reads past its buffers (the bug below), and no write out of bounds was found on its `-d` path |
| At once | at most 4 runs; at most 8 more wait their turn, none for longer than its time limit (`BLAST_EVM_TIMEOUT_MS`, the probe's wait and the run's together); past either the port answers at once ("every one of its 4 run slots was busy"), and a probe that found no slot is not remembered as a failure. The doctor's probe is not turned away by that count: it waits its turn (with no time limit but the doctor's), so its check never falls back to the synchronous probe. These slots are the tool's own: `BLAST_DECOMPILE_CONCURRENCY` sizes the worker pools (the decompiler's, and the TypeScript disassembler's: the port and the listing), not these |
| Output | taken only when it passes `evmOutputProblem`: nothing but the characters `evm -d` prints (terminal control characters are refused), well-formed statements (atoms and `NAME(arguments)`, one per line), and exactly the code's tokens (opcode names, PUSH constants, JUMPDEST labels), each as many times as the code holds it. That is a grammar plus a token count, not proof that the text is `evm -d`'s rendering of the code: the same tokens in another order or nesting pass (`ADD(1,2)`, or `2`, `1`, `ADD` on three lines, for `ADD(2,1)`). It is there for the pinned commit's bug (below), whose stray heap bytes are characters the tool never prints or tokens the code does not hold |
| Paths | none in `problem`, warnings (the disasm route's `X-Disassembler-Note`), the stats route or the doctor's line: they name a failure by its kind and the exit status or signal alone ("it exited with status 1", "it was killed by SIGABRT"), never by what the tool wrote on stderr, which can name a local path in more shapes than a scrub catches. That goes to the local log (the server's, or a CLI's stderr: `bytecode: ... it wrote on stderr: ...`), once per binary and failure, scrubbed: its first 4 KB, with its own path (a loader error or a crash names its argv[0], the absolute path), its working directory and the repo root replaced by `<evm>`, `<cwd>` and `<repo>` where each ends (so a root of `/app` is not the start of `/application`), as given and as resolved; then every other word that holds a slash or a backslash (a library a loader names, a `file:` URL, a relative or a Windows path) by `<path>`, but for one under those three and a URL with a host, which stays whole; before redaction. Words end at spaces, so a path with a space in it loses only its pieces that hold a slash (`/Users/John Smith` becomes `<path> Smith`). Of what the tool printed, they quote only the tokens the output check names (no slash or space in them); a wrong answer to the probe goes to the local log the same way (`bytecode: ... it printed: ...`). `evmToolStatus().path` keeps the path for the CLI |

Every failure (no binary, a probe mismatch, a timeout, a non-zero exit or a signal, too much output, output refused,
every run slot busy, a code it ran out of time on before) uses the port, with the warning naming why.

**A bug of the pinned commit, and what it costs.** `evm -d` allocates a hex PUSH constant's text with no byte for its
NUL (`2 * width + 2`), and grows a statement in buffers of 15, 30, 60, ... characters without a NUL once one is full;
`puts` then prints whatever follows in the heap. It shows for a hex constant printed on its own line when the
allocator leaves no slack after it (PUSH7, PUSH15, PUSH23, PUSH31 on macOS; PUSH11, PUSH19, PUSH27 on glibc) and,
depending on stale heap contents, for statements of exactly 30, 60, 120, ... characters. On this Mac it printed stray
bytes for 4 of the 10 Ethereum mainnet codes in `test/bytecode.test.ts` (the Solidity 0.8.12 code and three Vyper
0.4.3 ones; for one of them "0x4ec4025a05bdb09f2e0094252dd310" was followed by a space): the output check refused each
and the port answered. So expect the port's answer, with that warning, for a good share of real codes until upstream
fixes it (one more byte for the NUL in `disassemblePushHex`, and a NUL kept after a full statement in
`statement_append`). The port prints those statements alone.

**Status.** `evmToolStatus()` is `{available, path, commit, via: 'env' | 'vendor' | null, problem}` (`via` and `path`
null when nothing is built or set; `commit` from `.blast-commit` two directories up from the binary, where the build
and the Docker image put it, null for a binary without one). `GET /api/bytecode/stats` and `bytecode stats` add
`disassembler` (`evmToolPublicStatus()`: `{engine: native|port, available, via, commit, pinned, problem}`, no path).
`evmToolSummary()` is one line for people: `wjmelements/evm 4c832fe5b45e (vendor/evm/bin/evm)`, or `the TypeScript
port of evm -d (wjmelements/evm: not built: run npm run evm:build ...)`.

**The doctor.** The feature registers the health check `bytecode:disassembler` ("Disassembler"; `registerHealthCheck`
in the core registry, docs/ARCHITECTURE.md section 4), which the ops doctor runs with its local checks, without ops
importing this feature. Its check is `evmToolCheckAsync()`: the probe asynchronously (the same probe and cache as
`disasmEvm`'s, so a binary slow to answer never holds the event loop, and the doctor's time limit applies), then
`evmToolCheck()`, a `HealthResult` (`{status, detail, data}`, data without paths): ok when the pinned build answers;
skip when none is built or set (the port covers it); warn when `BLAST_EVM_BIN` or the build does not answer the probe,
or the build is of another commit than the pin.

**In the code view.** `decompile-run.ts` `disasmCode(codeHash, format)` calls `disasmEvm` for the evm view, with
the port run in a worker (its time limit and run slots) as the fallback, which may be async; the listing is always the
port's. The tool's time comes first: a wait for one of its run slots and the run, each up to `BLAST_EVM_TIMEOUT_MS`
(and as long again for the probe on first use), and only then the port's own wait for a run slot and its time limit.
What the port throws (its 503s, its 500) is thrown on with its status and `Retry-After`, and with why the tool was not
used added to the message, since that time was spent first. The disasm route sends `X-Disassembler: native|port` and,
when there is one, the warning as `X-Disassembler-Note` (never `evmToolStatus().path`); `bytecode disasm` prints the
text on stdout and `disassembled by ${evmToolSummary()}` or the warning on stderr; the Code panel's evm view says under
the text which one printed it (`evmHint` in `web/features/bytecode/decompiled.js`).

**Tests** (`test/evm-native.test.ts`). Copies of `test/fixtures/evm-native/fake-evm.js` (a node script, mode 0755, in
a directory whose name holds spaces, `;`, `$(...)`, `&`, `|` and quotes) answer the probe and then misbehave on cue:
sleep past the time limit, exit 1, print 20 MB, print what the pinned tool prints after an unterminated PUSH7, print
terminal control characters, die by a signal; a copy named `geth-evm` answers like go-ethereum's `evm`. Each falls
back with its own warning; the runs show argv `-d` only, `PATH` alone in the environment, a removed temporary working
directory, this process as the parent (no shell), the probe asked once per binary and again for a rebuilt one, an
`evm` on PATH never started, and at most 4 runs at once. Inputs with shell metacharacters are 400s that start nothing.
A copy whose stderr names its own path (started through a symlink too, so it names both), its working directory (as the
tool sees it: resolved) and the repo root, on the probe (asynchronous and synchronous) and on a run, leaves only its
exit status in the warnings, `problem`, the public status and the doctor's check, and what it wrote in the log, once per
binary and failure, with `<evm>`, `<cwd>` and `<repo>` and no path. One whose loader names a library outside those (the
`dylib` variant) leaves `<path>` for it in the log, and so do 13 other shapes a path comes in (`fe0aNN`, each with an
exit status of its own: with a space, a `file:` URL, relative, Windows, curly-quoted, bracketed, glued to a word, under
a name that starts like the repo root's). The run slots: a run gives up its wait at its time limit, a ninth waiting run
is not queued, a code killed at the limit is not run again (a run of it already waiting included) unless a request gives
it more time, a probe that found no slot is not kept (the build is probed and runs once one is free), the doctor's probe
waits past the 8 places without holding the event loop, and what the fallback throws with a status is thrown on with why
the tool was not used. A copy of `scripts/build-evm.sh` in a repo of its own, with a current `vendor/evm` that still
holds a checkout (and a killed run's leftovers), prunes it to `bin/evm` and `.blast-commit` without a fetch, then is a
no-op, one that still removes a killed run's `vendor/.evm-build.*` and `vendor/.evm-old.*` (named after a pid no process
has, or by an older script without one), leaves those named after a live pid, reports one it cannot remove and goes on,
and puts back a previous build left in `vendor/.evm-old.*/evm`. When
`vendor/evm/bin/evm` is built (CI builds it), the real tool must answer the probe and print the pinned output of each
of the 30 snapshot-like codes in `codes.json` (5 Ethereum mainnet codes from `test/bytecode.test.ts`, 25 synthetic ones
in the index's shapes: clones, proxies, dispatchers, metadata tails, a blueprint, initcode, every PUSH width, Cancun
and Osaka opcodes; each printing no statement the tool leaves unterminated, so the output is the same on every
allocator); otherwise that test is skipped, saying so. A test checks that the counts in the fixture's `about` and
here are the ones it holds. Where the port exists it is checked against the same outputs. The port written alongside
matched all 30 on 2026-11-26.

**Settings.** `BLAST_EVM_BIN` (default: `vendor/evm/bin/evm`) and `BLAST_EVM_TIMEOUT_MS` (1-600000 ms, default 2000),
both in `.env.example`.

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

## Code: disassembly and decompiler

A responder looking at an unverified copy or a modified fork of a vulnerable contract needs to read what it does: does
the fork still have the vulnerable function, who can call it, which storage it touches. The drawer's Bytecode section
has a **Code** panel for that, with three views of the contract's stored runtime code:

| View | What it shows | Made by |
|---|---|---|
| **Decompiled** | Dedaub-style pseudo-Solidity: a header comment; the state variables inferred from storage use (`uint256 _totalSupply; // STORAGE[0x2]`, `mapping (address => uint256) _balanceOf; // STORAGE[0x0]`, packed fields with their byte range); the events; one function per selector, named from the signature cache (`function transfer(address varg0, uint256 varg1) public payable { ... }`), with `require(...)`, `revert(...)` with decoded `Error(string)` reasons, `msg.sender`, `msg.value`, storage as `_var` / `_map[key]` (`keccak256(key . slot)` for Solidity, `keccak256(slot . key)` for Vyper HashMaps), `MEM[...]` where memory cannot be explained, `emit`, external calls, `if`/`else`/`while` and return values; internal functions shared by public ones (`function 0x1234(...) private`); and the dispatcher as `__function_selector__`. Control flow it cannot structure is printed as labelled blocks with `goto`, and it says so (a comment in the function, a warning) | `decompile/` |
| **Disassembly (evm)** | the "function syntax" of the disassembler of [wjmelements/evm](https://github.com/wjmelements/evm) (`evm -d`): each opcode with its arguments nested (`MSTORE(64,128)`, `SELFDESTRUCT(CALLER)`), a PUSH of up to 3 bytes without a leading zero byte in decimal, others in hex at full width, a JUMPDEST as `<pc>:`. Its own assembler reads it back | `evm -d` itself where it is built and answers (`evm-native.ts`), else its port, `disasm.ts` `evmAsm` |
| **Listing** | one instruction per line: pc in hex, mnemonic, push data, a label before every JUMPDEST, the targets the CFG resolved for each JUMP/JUMPI, `~` on code no path reaches, and the metadata tail as `.data` | `disasm.ts` `listing` |

**Credit.** The evm view is printed by the disassembler of [wjmelements/evm](https://github.com/wjmelements/evm), a C
toolkit (assembler, disassembler, EVM interpreter) released into the public domain under the
[Unlicense](https://unlicense.org/): by the tool itself where `npm run evm:build` has built it (a child process under a
time limit, never looked up on PATH, its output checked; "Disassembler: wjmelements/evm" above), else by its
TypeScript port, checked byte for byte against the tool's output. The answer says which (below). viem stays the only
runtime npm dependency. The decompiled view follows the shape of [Dedaub's decompiler](https://app.dedaub.com) output,
which security people already read every day; it is our own decompiler, and Dedaub's service is never called.

### The three parts

**The disassembler** (`disasm.ts`). `disassemble2` decodes the program proper (instructions up to the compiler
metadata; a PUSH cut off by the end of the code is zero-padded as the EVM reads it, and flagged). `evmAsm` is the port
of `evm -d`: every opcode pops `argCount` earlier statements as its arguments (the tool's own tables from
`include/ops.h`, its names `SHA3`, `ASSERT_0xNN`), statements whose `retCount` is not 1 flush the pending ones one per
line, a PUSH of up to 3 bytes without a leading zero byte prints in decimal, a JUMPDEST as `<pc>:`, and a string input
is read as the tool reads stdin (non-hex characters and `0x` skipped, a NUL ends it, an odd last digit pairs with the
terminator). It was checked against the C tool built from source (commit 4c832fe, 2026-10-30) on 8,876 inputs (143 of
the tool's own test vectors, 2,632 edge cases, 6,101 real codes): byte for byte the same, but for two C bugs the port
does not copy (`test/fixtures/evm-disasm/c-bugs.json`): the tool prints heap bytes after a bare PUSH7/15/23/31
constant (a buffer without its NUL; 2,574 of the real codes show it), and cuts a JUMPDEST label at pc >= 1,000,000 to
7 characters. `listing` prints the instructions with the targets `cfg.ts` resolved on every JUMP/JUMPI (`?` unresolved,
`not a JUMPDEST`, `never taken`; past 20,000 targets in all, which crafted code reaches and no stored code comes near,
a jump with more than 16 says how many), `~` on code no path reaches, and the metadata and immutables tail as `.data`.

**The control-flow graph** (`cfg.ts`, `buildCfg`). Basic blocks, with jump targets resolved by abstract interpretation
of the stack over constants, sets and strided ranges, through PUSH, DUP, SWAP, exact 256-bit arithmetic, PC, CODESIZE
and memory at constant offsets; context-sensitive (the code addresses on the stack, and in Vyper 0.1/0.2 return slots,
key a block's contexts, so an internal function returns to each caller), with Vyper 0.3.10+ sparse and dense jump
tables, JUMPI edge refinement (solc's try/catch tests a call's flag twice), recursion folding and bounded degradation
past 512 contexts per block (64 for code that returns through memory). On the 6,101 distinct codes of the index it is
complete on all within its default budget and resolves every jump in 6,069 (all Solidity, all Vyper 0.3/0.4; the rest
are Vyper 0.1/0.2, which push a runtime number of items in loops). It was checked for soundness against the C tool's
interpreter on the 5,776 codes that are not proxies (161M executed steps, 13.4M jumps): no executed pc or edge is
missing from the graph. Budgets: `maxSteps` (default 2M), a deadline and `MAX_CELLS`, its memory budget (16 M cells of
kept state; see "How it runs" below); `complete: false` says one of them stopped it.

**The decompiler** (`decompile/`): `code.ts` decodes the program, `ir.ts` holds the values (expression trees with
EVM-exact folding), `memory.ts` the symbolic memory that answers reads from earlier writes (what makes Vyper and ABI
encoding readable), `lift.ts` executes a block symbolically, `explore.ts` explores each function per calling context
(internal calls found the way solc and Vyper make them, each callee summarized once; the dispatcher's selector
compares, solc's binary search and Vyper's jump-table buckets give the public entries), `functions.ts` picks which
internal functions print as private ones (called from two places and not tiny, or recursive; the rest are inlined) and
decides payable and view, `structure.ts` lifts each function again into `require`, `if`/`else`, `while` (or labelled
blocks with `goto`), `storage.ts` names the storage (mappings, arrays, packed fields, getters, owner checks, EIP-1967
and ERC-7201 slots, Vyper `@nonreentrant` locks with the functions that take them, and a note when functions hold
different lock slots: the 2023 Vyper lock bug), and `render.ts` prints. It never throws, and every line of the text
carries the pc it comes from (`lineMap`).

How the parts meet, and what keeps the result honest:

- **The decompiler on the CFG.** `decompile()` runs `buildCfg` first on a small share of its budget: the CFG's block
  count is `stats.blocks`, and a jump the decompiler cannot resolve in some context is reported with what the CFG
  (what the listing shows) resolved it to over every context, in the text and the warnings: `jump target not resolved
  at 0x3d05 (the listing's analysis resolves it, over every context, to 0x2d4, 0x705, 0xaf2)`. The decompiler resolves
  jumps itself, per context: it explores more contexts than the CFG keeps, and refines each JUMPI edge as the CFG does
  (solc's try/catch shape left 53 large solc 0.8.12/0.8.13 contracts with one unresolved jump each before).
- **The lifting agrees with the exploration.** The walker that prints a function re-runs the blocks the exploration
  found and looks each one up by its context key; where paths meet, around loops and at a labelled block it keeps what
  the exploration's joins keep (a return address Vyper 0.1/0.2 saved at a constant offset, even past a write at a
  symbolic address on one path). Before, 56 codes printed "code here was not explored" where the two disagreed.
- **Bounded output.** A Vyper 0.1/0.2 loop that pushes a memory frame onto the stack is unrolled by the exploration
  one context per iteration; printed as nested branches it reached 1,088 levels and 296 MB of text (or a stack
  overflow), well past the time limit. Branches and loops now nest at most 48 deep (compiled functions
  stay under 23), past which the function is printed as labelled blocks with `goto`; such a function stops after 30,000
  statements, and the whole text after 100,000 lines (seven times the longest complete one), each time saying so and
  marking the result incomplete. The work after the deadline is bounded with it.
- **Incomplete means incomplete.** `complete: false` with the reason in the text's last line and in `reasons` (the
  reason for the whole result first, then each function's: `function transfer: more than 6,000 blocks in context`):
  the deadline, the step budget, a function with more than 6,000 contexts (or whose contexts hold more than 3 M stack
  items and memory words), a jump it could not resolve, code it did not explore, a text cut short, a stack underflow
  in its analysis or a stack that grew past 1,024 items in a loop (a compiled contract does neither: the decompiler
  lost track of the stack, and says so where it happens), an expression nested past 512 levels (crafted code: printed
  as `?`), or a function the decompiler failed on (that function alone, the others are printed). Labelled blocks with
  `goto` alone do not make a result incomplete. A function cut short before it was analyzed is a stub that claims
  nothing: its header reads `public /* not analyzed */`, `analyzed: false`, neither payable nor view; the storage and
  events sections then say `(not known: 51 of 51 functions were not analyzed)`, or `(not complete: ...)` after what the
  others use, never `(none)`.
- **What halts the EVM halts here.** A push past 1,024 stack items is `invalid(); // stack overflow` (a 1,025-push
  "withdraw" that always reverts never reads as a drain), in a private function too: a call whose callee, with what it
  calls, could take the caller's stack past the limit is followed into the callee instead of summarized, so each path
  halts where it overflows (1,000 pushes, then a call to a function that pushes 30, once printed the call and the drain
  after it as complete code). A recursive function counts one level of its recursion beyond the call (directly or
  through the functions of its cycle: one that calls itself once more, from 1,000 items deep, once read the same way),
  and no more: a recursion fixed by constants that goes deeper still is summarized when two of its levels fit on the
  stack. RETURNDATACOPY of any byte before a call has been made halts
  (EIP-211); a JUMPI to a byte that is not a JUMPDEST fails the call only when taken, so it reads as
  `require(!c); // otherwise a jump to 0x1 (not a JUMPDEST) fails the call` and the code after it is shown (it once hid
  everything behind a 7-byte prefix, marked complete).
- **Memory copies are copies.** MCOPY of any constant length up to 1,024 bytes copies the known words (a last partial
  word merged with the bytes it lands on: Vyper 0.4 copies a string as len + 32 bytes), else only its destination
  becomes unknown and the copy is printed where it happens; and a call with no value to the identity precompile
  (address 4: how Vyper <= 0.3 copies memory) is that copy, not an external call (it once read as
  `address(4).transferFrom(...)` next to real calls, made view functions non-view, and in Vyper 0.2 lost the loop
  counters kept in memory). Other precompiles print by name (`ecrecover(...)`) and change no state.
- **Storage reads as what it is.** `slot + i` is an array at the slot only when `i` is an index (no keccak hash and no
  huge offset in it): `keccak256(k . addr) + epoch * 4 + 1` is member 1 of element `epoch` of the struct array a
  mapping holds (`_m[varg0][varg1].field1`), never `_lock1[...]`. A mapping may sit at a huge slot (Vyper places what
  follows `Point[10**29]` past it; OpenZeppelin 5 namespaces) and Vyper <= 0.2 hashes a HashMap's struct value once
  more (`keccak256(keccak256(slot . key)) + k`: `_locked[varg0].field1`). Once every function is read, the arrays are
  fitted together: a Vyper DynArray (length at k, item i at k + 1 + i, the index checked against the length) reads
  `_a[i]` and `_a.length`; an array at k + 1 indexed by what the array at k is indexed by is that array, index plus one
  (`period_timestamp[v0 + 1]`, the + 1 folded into the slot), unless the bounds check right before the access says
  otherwise: after `v0 = varg1 - 1; require(v0 < 4);` slot 4 + varg1 is `_array5[v0]` (Vyper's `base_coins[i - 1]` at
  slot 5, once `_coins[varg1 + 1]`); the members of a struct array (slots k .. k + s - 1 with stride s) are one
  `struct[]`; an index on a mapping or a lock prints as `STORAGE[...]`. Packed fields take the narrowest width they are
  masked or written with and never overlap (`uint8`, `uint8`, `address` at bytes 0, 1, 2-21), the code's own masks and
  shifts only: a word read back from memory at another offset (Vyper 0.2 and 0.3 copy a stored word after a 4-byte
  selector) reads `v >> 32` and `uint32(v) << 224`, which once declared its slot `uint32` + `uint224`.
- **Printed as it runs.** Where paths meet after a loop, what each exit assigns or must write goes before its `break`
  (it once came after it: 54% of a sample of stored codes printed unreachable statements). A packed field read before
  a write of its slot prints as that read (`uint16(v0 >> 8)`), never as the field's name after the write. A word written
  at an address only one path has is printed on that path. Indices the storage model builds itself (`i + 1`) and words
  of return data that are not a call's results never get a name without a definition. Memory addresses and storage
  slots print in hex (`MEM[0x40]`, `MEM[v0 + 0x24]`, `MEM[(v3 << 5) + 0x1e0]`, `STORAGE[0x2]`) and arithmetic in
  decimal while it is small or round, so the words of one memory layout read alike (`MEM[2720]` once sat next to
  `MEM[0xac0]`, and `MEM[992]` next to `MEM[0x400]`).
- **Names.** With names from `signatures.ts`, a public function's header has the signature's parameters, and each
  calldata word prints as the parameter, or the element of a static array, it is: `add_liquidity(uint256[2] varg0,
  uint256 varg1)` reads `varg0[0]`, `varg0[1]` and `varg1`. A shared solc ABI decoder (`abi_decode_tuple` printed as a
  private function, called as `f(msg.data.length, 4)`) gives the header its parameter count and types, and its results
  that are calldata words print as the parameters: `varg0, varg1 = 0x43af(msg.data.length, 4); // decodes the
  arguments`. The decoder's own check of an address keeps its cast (`require(varg0 == address(varg0))`). A word the
  code checks to fit 64 bits and adds to 4, where the arguments start, is the offset of a dynamic parameter and types
  as `bytes` (solc's `require(varg2 <= 0xffffffffffffffff); v0, v1 = 0x36dd(msg.data.length, varg2 + 4);`); a word
  only checked against `type(uint64).max` stays `uint256`.

### How it runs

`decompile-run.ts` runs both on **stored code only**: the code the analysis kept for the address (`bytecode_code` and
its blob, by the detail route's rule: a settled check names the code there, else the index's code hash). Nothing is
fetched, so these routes write nothing but the caches below.

- **A worker per run.** The decompiler interprets attacker-controlled bytecode and its work grows with the code, so it
  never runs on the main thread: each run (and each run of the TypeScript disassembler: every listing, which builds a
  CFG, and the evm view when wjmelements/evm is not used; the tool itself is a child process under its own limit,
  "Disassembler: wjmelements/evm") gets its own worker thread (`decompile-worker.ts`), as `src/query/regex.ts` does
  for regexes. The worker is terminated at the hard time limit (`BLAST_DECOMPILE_TIMEOUT_MS`, default 8 s) whatever it
  is doing (a busy loop or a blocking sleep included) and its heap is capped (`BLAST_DECOMPILE_MEMORY_MB`, default
  512 MB; past it the run is stopped). Its console output is dropped (the CLI's stdout carries data).
- **The limit counts the run.** It starts when the worker has loaded its modules and starts the run (it says so), not
  when the worker is started: loading the decompiler is our own code, not the contract's doing, and on a busy machine
  it took seconds of an 8 s limit (a run cut short after 1.4 s of decompiling). Loading has a limit of its own, 20 s or
  the run's time limit when that is longer (30 s for a `?timeout=30000` run); a worker that does not start by then
  answers 503 ("the server is busy"), and nothing is cached.
- **Partial results.** The decompiler gets a deadline of its own at 60% of the limit, so a large contract comes back
  cut short (`complete: false`, `timedOut: true`, `stoppedBy: 'time'`, with what it got to) instead of being killed
  with nothing; one that used up its step budget (3 M instructions at the default limit, more with more time) says so
  (`stoppedBy: 'steps'`, `timedOut: false`). A run that gives no answer by the hard limit, runs out of memory
  (`stoppedBy: 'memory'`, `timedOut: false`: more time would not help it) or crashes is answered with a header that
  says so and the dispatcher's functions as comments, never with text that could be read as decompiled code
  (`functions: []`).
- **Run slots.** At most `BLAST_DECOMPILE_CONCURRENCY` decompiles at once per process (default 2), one more given
  more time (`?timeout=30000`) in a slot of its own (so such runs never take every decompile slot), and as many
  disassemblies in a pool of their own (two slow decompiles never hold up the evm view); a request waits for a slot
  within its time limit, then gets a 503 with `Retry-After: 5` (its message names no server setting). Two requests for
  the same code at once share one run, the disassembly's included (a decompile shares one with at least its time
  limit, and one with more time only once that run has its slot), and the assembly texts are kept in memory (32 MB,
  newest first, none over 8 MB; a listing whose CFG was cut short, for ten minutes), since the CFG of crafted code can
  take a listing's whole deadline (60% of the limit, as the decompiler's) or its memory budget (16 M cells kept: stack
  items, memory writes, and the values of the sets and code copies they hold; at most about 250 MB of heap; past it
  the listing's first line says so, as at the deadline: 2.7 to 12 KB of crafted code once filled the worker's 512 MB
  first, a 500 on every request). A disassembly stopped at the hard limit all the same is remembered for ten minutes
  (by code and view, up to 1,000 of them): a request that gives it no more time gets the 503 at once, without a run
  slot, and one that ran out of memory gets its 500 at once until the server gives a run more
  (`BLAST_DECOMPILE_MEMORY_MB`). The evm view tries wjmelements/evm first: its runs are child processes with slots of
  their own, outside this setting (at most 4 at once and 8 waiting, none waiting longer than `BLAST_EVM_TIMEOUT_MS`;
  past that the evm view goes to the port, in the disassembly pool), and what they print is not kept: a run takes
  milliseconds, and evm-native.ts remembers the codes it ran out of time on.
- **A spare worker.** Loading the decompiler's modules takes a fresh worker 0.3-1 s, most of a typical run. So the
  routes (the drawer's Bytecode section, whose Code panel is opened next, and every code view request) have one spare
  worker load the decompiler and the disassembler ahead of need; the next run takes it, and a new spare is started
  after each run. A spare still runs exactly one job and is gone after it, so nothing carries over from one contract
  to the next; it never keeps a process alive (unreferenced while it waits), goes after two minutes unused, and is used
  only by a run with the same modules and memory limit. The CLI never starts one.
- **The cache** (`bytecode_decompiled`, migration 143): one result per (code hash, decompiler version),
  brotli-compressed JSON. The version is a hash of the decompiler's sources (`decompile/`, `cfg.ts`, `disasm.ts`,
  `evm.ts`, the analysis it starts from: `analyze.ts`, `selectors.ts`, `metadata.ts`, and the runner and its worker), so
  any change to them makes every cached result stale without anyone bumping a number; storing a result deletes the rows
  of other versions. A result is served only when it was made with the same names (`names_hash`: a lookup that names
  more makes it run again). A result cut short by the clock is reused for ten minutes, and only for a request that gives
  it no more time than its run had (the route's `?timeout=30000`, the panel's "Try again with more time" and the CLI's
  `--timeout` ask for more); one that ran out of memory likewise, and only while the server gives a run no more memory
  (`timed_out` 2, with the memory it had); a crash, or a result whose decompilation failed as a whole (`internal
  error`), is never cached. A request with no result to reuse shares a run in flight that has at least its time limit
  (one with more time once that run has its slot). `BLAST_DECOMPILE_CACHE_MB` (default 256) caps the stored bytes,
  oldest first out; `0` caches nothing.
- **Names.** The decompiler gets names for the code's function selectors (its dispatcher's, the PUSH4 constants it calls
  other contracts with, and PUSH32 constants with a selector in their top 4 bytes) and for its event topics (PUSH32
  constants that look like a hash), from the built-in dictionary and the signature cache (`signatures.ts`), and from a
  list of 93 common events (ERC-20/721/1155/4626, Ownable, AccessControl, proxies, Uniswap V2/V3, Curve pools and
  gauges, Safe). Every name is checked against its hash again before the decompiler sees it: a cache row is data too.
  Nothing goes to the network unless the caller asks (`?lookup=1`, `--lookup`, the panel's "Look up unknown names":
  the same opt-in as the detail route, since it tells a third party which selectors and events you look at): then the
  dispatcher's unknown selectors (at most 100, through `signatures.ts`) and the code's unknown topic-like constants (at
  most 60, `?event=` on the same signature database, `BLAST_SIGNATURE_DB`) are looked up first, with the same manners
  (the descriptive User-Agent, no redirects, a 10 s deadline, a pause after a 429 or 5xx). Event names are kept in
  `bytecode_event_signatures` (names forever, "nothing known" for a day, failures not at all).
- **Limits on input.** Stored code over 24,576 bytes (EIP-170, the largest runtime code a contract can have) is refused
  with a 413, never disassembled; initcode is not accepted.

### Routes, CLI, settings

| Route | Answer |
|---|---|
| `GET /api/bytecode/<chain>/<address>/disasm[?format=evm\|listing]` | `text/plain; charset=utf-8`: `evm` (the default) prints what `evm -d` prints, `listing` the listing. Header `X-Disassembler` says which engine printed it: `native` (wjmelements/evm itself) or `port` (the TypeScript port, which also makes every listing); `X-Disassembler-Note`, when present, says why the tool was not used (not built, a failed probe, a time limit, every one of its run slots busy, output that does not match the code). 404 when the address's code is not stored (not indexed: index it first; not analyzed yet: its Bytecode section fetches it, or the backfill; no code any more: self-destructed), 413 over 24,576 bytes, 503 while every run slot is busy or when the TypeScript disassembler does not finish within its time limit. For the evm view such a 503 (or a 500) comes after the tool's own time (a wait for one of its run slots and the run, each up to `BLAST_EVM_TIMEOUT_MS`, and as long again for the probe on first use: up to 4 s more with the defaults, 6 s on first use), and its message ends with why the tool was not used. 30/min. |
| `GET /api/bytecode/<chain>/<address>/decompile[?lookup=1][&timeout=30000]` | JSON: the decompiler's `{language, text, functions: [{selector, name, signature?, entry, payable, view, startLine, endLine, kind?, analyzed?}], storage: [{slot, kind, name, type?, offset?, bytes?}], events: [{topic0, name?}], warnings, complete, reasons?, stats: {blocks, ms}, lineMap}` (`lineMap`: per line, the pc range `[first, last]` it comes from, or null; `analyzed: false`: a function cut short before it was analyzed, so its payable and view are not known; `reasons`: why an incomplete result is incomplete) plus `chainId`, `address`, `codeHash`, `version` (the decompiler's), `timedOut`, `stoppedBy?` (`time`, `steps` or `memory`; `steps`: its step budget, which grows with the time limit, so more time can help), `timeoutMs` (the time limit of the run that made the result: more than the request's when a run with more time made it), `cached`, and with `lookup=1` what the lookup did, `lookup: {functions, events: {asked, named, failed}}`. `timeout=30000`: a run with 30 s (the server's own limit when that is longer) for a contract the server's limit cut short, in one run slot of its own when the server's own limit is shorter; the one value taken (400 for any other), so every such request shares the result of one run. 404, 413 and 503 as above. 20/min. |

Both are reads (the API token when the server has one, never the admin token), rate-limited per client like the other
compute-heavy bytecode routes, and described (`describe`, `summary`, JSON Schemas) for the OpenAPI document the ops
feature builds (`GET /api/ops/openapi.json`).

```bash
blast-radius bytecode disasm <address> [--chain C] [--format evm|listing]
blast-radius bytecode decompile <address> [--chain C] [--lookup] [--json] [--timeout MS]
```

`bytecode disasm` prints the text on stdout and, for the evm view, which engine printed it on stderr
(`disassembled by wjmelements/evm 4c832fe5b45e (vendor/evm/bin/evm)`, or the note saying why the port did).
`bytecode decompile` prints the text on stdout and what it is on stderr, in the panel's words (language, public
functions + internal ones, the dispatcher being neither; storage variables and events, or "N of M functions not
analyzed" when the clock cut functions short; complete, or `INCOMPLETE:` and why), then its reasons (the first 10,
and how many more; the first is in that line when no limit stopped the run) and its warnings (the first 20, and how
many more); `--json` prints the whole answer. Code that is not stored yet is fetched first (one `eth_getCode`), as
`bytecode show` does. Text output is terminal-safe (`src/util/term.ts`): control,
zero-width and bidi characters, which a revert string or a name could carry, are blanked; `--json` escapes them.

| Variable | Default | Meaning |
|---|---|---|
| `BLAST_DECOMPILE_TIMEOUT_MS` | `8000` | hard time limit of one run (1000-120000 ms); the decompiler's own deadline is 60% of it |
| `BLAST_DECOMPILE_MEMORY_MB` | `512` | the worker's heap (64-4096 MB) |
| `BLAST_DECOMPILE_CONCURRENCY` | `2` | runs at once per process of each kind (1-8): this many decompiles, as many TypeScript disassemblies in a pool of their own, and one more decompile given more time (`?timeout=30000`) in a slot of its own: up to twice this many plus one worker threads, each with `BLAST_DECOMPILE_MEMORY_MB`, and a spare |
| `BLAST_DECOMPILE_CACHE_MB` | `256` | the cache's size cap, compressed (0-100000 MB); `0` caches nothing |

The evm view's native tool has two settings of its own, `BLAST_EVM_BIN` and `BLAST_EVM_TIMEOUT_MS` (default 2000), and
run slots of its own ("Disassembler: wjmelements/evm" above): `BLAST_DECOMPILE_TIMEOUT_MS` and the run slots above
apply to the evm view only when the TypeScript port prints it.

### In the drawer

- The **Code** panel sits at the end of the Bytecode section, closed; nothing loads until it is opened, and each view
  loads when its tab is first chosen (with a loading line; the decompiler can take a few seconds on a large contract).
  The panel remembers its state while the drawer is redrawn (the section's "Look up unknown names" forgets the loaded
  decompiled text, whose names change).
- One monospace viewer for the three views: line numbers, colours for keywords, types, numbers, strings, comments,
  opcodes and labels, **find** (case-insensitive; Enter / Shift+Enter or the arrows step through the matches, a count
  says where you are; Ctrl/Cmd+F in the viewer goes to it; Escape clears it instead of closing the drawer),
  **copy** and **download** (`<address>.decompiled.sol`, `<address>.evm`, `<address>.listing.txt`), and in the
  decompiled view a **Go to function** list, foldable functions (the arrow in the gutter, Collapse all / Expand all,
  or the arrow keys) and **Show in listing**: select a line (click, or the arrow keys) and press it, or double-click
  the line, and the Listing opens at the pc the line comes from (the decompiler's own line map when its answer has
  one, else the entry of the function the line is in), highlighted.
- **Fast on large contracts**: only the rows in view (plus a margin) are in the page, positioned by a fixed row height,
  so a 20,000-line view scrolls as fast as a short one; find works on the text, not the page.
- An **incomplete** result says so above the code, and why: the decompiler's reasons first (the deadline, a function
  with too many contexts, ...), how many functions were not analyzed (their headers claim nothing), and for a result
  the clock or the step budget cut short a **Try again with more time** button (the route's `?timeout=30000`) and the
  CLI command that gives it a minute; when its run had 30 s or more already (the answer's `timeoutMs`), the server
  gives no more, so only the CLI command is offered. Then its warnings, the first eight and how many more. Functions
  printed with `goto` are counted among the notes of a complete result.
- **The place is kept** per view (scroll, selected line, folds, find query) across tab switches and redraws: from a
  decompiled line to the listing and back lands on that line again. The open view is in the address bar
  (`#/contract/<chain>/<address>?code=<view>`, written with `history.replaceState`, the app's history state kept), so
  the page can be shared or reloaded as it is, and a `?code=` typed for the contract on screen opens that view.
- A failed load is announced (`role="alert"`) with a Try again button; Collapse all / Expand all show only when a
  function folds.
- Under the evm view, a line says which engine printed it (the route's `X-Disassembler`): wjmelements/evm itself, or its
  TypeScript port and why not the tool (`X-Disassembler-Note`); `hintFor` and `evmHint` in `decompiled.js`.
- **Escaping**: code lines are text nodes only (`textContent`, never markup), the controls around them are built with
  `html```, and control, zero-width and bidi characters are shown as visible `⟨U+202E⟩` marks (in the copy and the
  download too), since they could make a line read as other code than it is ("Trojan Source").
- **Keyboard and screen readers**: the tabs follow the ARIA tabs pattern (arrows, Home, End); the viewer is a labelled
  listbox whose active line (`aria-activedescendant`, with its position in the whole text) is read as you move; the
  find count is a polite live region. Mobile widths wrap the toolbar; light and dark themes use the design tokens.
- **"Decompiled" links**: in the results of a "Find similar" search (a `similarTo` query), every unverified row whose
  own code is analyzed and has no verified twin gets a small **Decompiled** link (row badge `bytecode:decompiled`); it
  opens the drawer with the Code panel on the decompiled view. A link to `#/contract/<chain>/<address>?code=decompiled`
  (or `evm`, `listing`) does the same on a fresh page.

### Limits of the code view

- What the decompiler cannot structure it prints as labelled blocks with `goto`, and says so (a comment in the
  function and a warning; about 2% of codes have such a function); read the Listing for the exact instructions. Its
  names are the dictionary's or the signature database's: a selector with several known signatures gets the first, and a
  name is a claim about a hash, not proof of intent.
- The jump from a decompiled line to the listing is as precise as the decompiler's line map: without one it lands on
  the entry of the function the line is in.
- A result cut short by the time limit is reused for ten minutes; press **Try again with more time** (30 s), or run
  `bytecode decompile <address> --timeout 60000` for a complete one (the CLI runs in its own process and caches what
  it gets, for every later request).
- What the storage model fits together is inferred: a fixed array at k + 1 indexed like the one at k is read as that
  array (index plus one), which is the same slot but may be another variable of the source when no bounds check right
  before the access says which; a struct array's first member is the lowest slot the code touches;
  a Vyper string's words read `.data[i]` with its length word first; a value read from a mapping and used as an index
  is an index.
- The decompiler's memory model relies on compiler conventions (in Solidity a constant address below 0x80 never meets
  a symbolic one; base + k is never below k; a return address saved at a constant offset is never overwritten with
  data), assumes a call fills its whole output buffer, and infers types that can be wrong (storage is `uint256` unless
  masked, compared with `msg.sender`, packed or a string getter). Vyper 0.3.10+ passes internal functions' arguments in
  memory, so private functions read `MEM[0x240]` and their call sites write it. `a && b` short-circuits read as a
  variable assigned on both sides; no `returns (...)` clause is printed.
- Vyper 0.1/0.2 code that passes dynamic bytes through the stack in loops is where both analyses stop short: 32 of the
  6,101 codes keep unresolved jumps in the CFG, and 22 to 27 of 5,920 stored codes come back incomplete from the
  decompiler (5,893 to 5,898 complete, 99.5 to 99.6%), all Vyper with a linear dispatcher except, on a loaded machine,
  one with a sparse dispatcher that the time limit cut short (in the last run 15 at the time limit, 9 with a function
  of more than 6,000 contexts and 1 with code it did not explore; how far such a run gets before the limit depends on
  the machine's load, and more time does not finish the hardest of them). EIP-5202 blueprints print a two-line note:
  their initcode is not decompiled.
- A run given more time than the default gets proportionally more steps (3 M instructions per 8 s): a contract that
  ran out of steps comes back the same however long it is given otherwise.
- `evm.ts` (the analysis) does not know CLZ (0x1e, live since Fusaka) while `disasm.ts` and `cfg.ts` do; teaching it
  changes the analyzer's output and needs an `ANALYZER_VERSION` bump.
- A spare worker holds the decompiler's modules in memory (tens of MB) for up to two minutes after the last use.

### Measured (on a copy of the Ethereum index: 5,920 stored codes; a machine shared with other jobs)

- **Disassembly**, in process over all 5,920 codes, 0 failures: `evmAsm` 0.45 ms median (p99 2.1 ms, max 10 ms); the
  listing, whose CFG resolves the jump targets, 5.9 ms median (p90 33 ms, p99 146 ms, max 2.1 s); listings run to
  17,299 lines (286 KB). Through the route's worker (start, load, run, answer): 71 ms median on a sample, 84 ms median
  and 356 ms at most on the 40 largest codes.
- **Decompiling all 5,920 stored codes** in process with the production deadline (4.8 s, the 60% share of 8 s), eight
  at a time on a machine that other jobs kept busy: 0 errors; 5,889 complete (99.5%); the 31 incomplete are all Vyper
  with a linear dispatcher (25 at the deadline, 3 with a function too large to print, 2 with a function of more than
  6,000 contexts, 1 with a jump it could not resolve). 121 codes have a function printed with `goto` (2%). Time per
  code 82 ms median, p90 331 ms, p99 1.4 s; no answer came more than 0.44 s after the deadline. Texts run to 14,703
  lines (362 KB; 1,707 lines median), at most 22 levels deep. Before the three parts were fitted together the same run
  gave 5,774 complete (53 large solc 0.8.12/0.8.13 contracts with an unresolved jump, 56 with code not explored), texts
  of up to 296 MB nested 1,088 levels deep, and answers up to 13.7 s after the deadline (killed at 8 s with nothing).
- **After the review fixes** (the same copy; the accuracy reviewer's own scripts on its corpus of 61 codes and a seeded
  sample of 400 stored ones): statements printed after a `break` or `continue`, 190 in 20 outputs and 2,919 in 216 of
  the 400 (54%) before, are 0; fixed arrays at consecutive slots (the phantom-array signature) in 1 of the 400, 143
  before; packed-field reads printed as fresh reads after their slot's write, 8 lines before, 0; variables used and
  never assigned, 11 before (2 in the sample), 0; functions without a known name whose header has the wrong number of
  parameters, 43 of 749 (35 with none) before, 10 (3); Solidity argument counts without names 99.8% (93.4%) and the
  types of their words 99.7% (89.0%: the 120 dynamic parameters once typed `uint256` are `bytes`), Vyper 0.4
  `Error("...")` reasons decoded 1,135 on 60 codes (15 before, 1,184 left as raw memory writes then, 0 now); view flags
  of Vyper functions 957 of 957; adjacent lines whose memory addresses print in different bases, 7,083 pairs in 69
  outputs before, 0. Over all 5,920 stored codes: 0 errors, 5,895 complete (5,889 before; no code went from complete to
  incomplete); the Vyper 0.2.3 frame-push contract that once printed 53 MB comes back complete in under 0.1 s (its
  identity-precompile copies read as copies). The decompiler and the CFG run as fast as before: on the same codes in one
  process, one after the other, 8.67 s against 8.60 s for 300 decompiles and 5.07 s against 4.96 s for 600 CFGs (the
  same 321,651 blocks). The robustness reviewer's twelve hostile cases (crafted 7 to 24,576-byte codes: bad JUMPIs,
  1,025 pushes, stack-growing loops in 512 MB, a 7,000-deep expression, EXP and MLOAD over sets in one block) all pass,
  the 24 KB listing in 36 ms where it once took more than 8 s.
- **After the check of those fixes** (the same copy): 0 errors, 5,893 to 5,898 complete (99.5 to 99.6%), the same
  codes as for the code before the check. A sweep of all 5,920 in 8 processes at a load of 20 to 30 gave 5,893, 2
  fewer than the code before the check on a quieter machine: a5fe04518573 and 3b34556ac16c (a Vyper code with a sparse
  dispatcher) stopped at the deadline there and complete alone. A paired run in 4 processes, without the 86 blueprints
  (they print a note and count as complete), each code decompiled by the code before and after the last of these
  fixes, one after the other, gave 5,895, the same codes for both; run one at a time, 448ba57aa22c, cfc2e36308f8 and
  d40de96fbc18 finish within the 4.8 s deadline too, but only on a quiet machine. 255 codes no longer declare packed
  fields that were the memory model's own shifts (removed slots: 210 `uint32` + `uint224` after a 4-byte selector, 60
  `uint16` + `uint240` after EIP-712's prefix, 19 others; none gained one), 16 read an index checked as `i - 1` at the
  array it belongs to (Curve's `base_coins`, the gauge controller's `time_type_weight`, Vyper 0.4's swap-and-pop), and 2
  incomplete Vyper codes (stack-growing loops) follow 5 more calls whose callee could overflow the stack. The robustness
  check's crafted codes (2 to 9 KB: 1,000 copies of a set of 1,024 jump targets; the same with every target jumping to
  the whole set again, a million edges; a table of 1,024 code addresses read with CODECOPY, every entry jumping to the
  whole table) finish or stop at the deadline: their CFGs took 0.06 s, 3.9 s and 2.0 s on a 4.8 s deadline (before:
  14 s, more than a minute, and 5 to 11 s).
- **The live check** (a copy of the snapshot with the stored codes, all features loaded, no RPC): `bytecode decompile`
  on the CRV/ETH pool (Vyper 0.3.0, 22,389 bytes: 65 public and 12 private functions, 44 storage variables including
  its eight `@nonreentrant` lock slots and the note that they do not exclude each other, 11 events) in 0.49 s from the
  shell, a verified ERC-20 (solc 0.8.12, 18,427 bytes, 47 public functions) in 0.42 s, a Vyper beacon proxy in 0.22 s,
  an EIP-1167 clone and a Vyper forwarder in 0.33 s, each about 0.22 s again from the cache (Node's start included);
  `bytecode disasm` 0.25-0.36 s. The worst Vyper 0.2 codes come back in 2-3.3 s with 160-310 KB of text, incomplete
  and saying why. In the drawer, a cold decompile of a 21 KB solc contract answered in 126 ms (the spare worker had
  loaded), a cached one in 27 ms, the listing in 74 ms and the evm view in 20 ms.
- **The spare worker**: the same 30 codes with a fresh worker each, 377 ms median (p90 951 ms), and with a spare that
  had loaded the modules, 77 ms median (p90 146 ms); the decompiler's own time is 71 ms median.
- **The cache**: those 300 results hold 33.9 MB of JSON in 4.2 MB (brotli, about 14 KB a result); a hit answers in
  3.2 ms median (26 ms at most). Peak RSS of the process with its worker: 346 MB.
- **The viewer**: the 13,836-line listing of CRV/ETH keeps 86 rows in the page (2,793 elements in the whole page); a
  PageDown redraw takes 9 ms median (23 ms p95). The Find similar search for an unverified Vyper 0.3.1 pool lists its
  "Decompiled" links, and one opens the drawer on the decompiled view; at 375 px nothing overflows; zero console
  messages.

### How to test the code view

```bash
node --disable-warning=ExperimentalWarning --test test/bytecode-disasm.test.ts test/bytecode-disasm-slow.test.ts \
  test/bytecode-cfg.test.ts test/bytecode-cfg-deadline.test.ts test/bytecode-decompile.test.ts \
  test/bytecode-decompile-storage.test.ts test/bytecode-decompile-call-overflow.test.ts \
  test/bytecode-decompile-not-analyzed.test.ts test/bytecode-decompile-limits.test.ts \
  test/bytecode-decompile-review.test.ts test/bytecode-decompile-http.test.ts test/bytecode-decompile-slots.test.ts \
  test/bytecode-code-panel.test.ts test/bytecode-decompile-cli.test.ts
BLAST_FEATURES=bytecode BLAST_DB=<copy> npm run cli -- bytecode disasm 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511 --format listing
BLAST_FEATURES=bytecode BLAST_DB=<copy> npm run cli -- bytecode decompile 0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511
```

`test/bytecode-disasm.test.ts` holds `evmAsm` to what the C tool printed: the fixtures in `test/fixtures/evm-disasm/`
were made by building wjmelements/evm (`make bin/evm`, with a stub secp256k1 so that nothing but local sources was
compiled) and running `evm -d` on the tool's own test vectors (`tst-vectors.json`), hand-made edge cases
(`edge-vectors.json`: every opcode alone and with arguments pending, PUSHes cut off, odd digits, whitespace, NUL) and
the smallest real code of every compiler version, dispatcher and proxy kind (`real.json`, `large.json`); `ops.json`
is the tool's opcode tables dumped from the compiled C, `c-bugs.json` the two deliberate differences, and
`cfg-traces.json` jumps the tool's interpreter executed on 47 contracts, which `test/bytecode-cfg.test.ts` requires to
be CFG edges (with hand-made shapes and `solc-shapes.sol` compiled by solc 0.8.28, legacy, optimized and via-IR).
`test/bytecode-decompile.test.ts` covers the idioms on hand-made contracts and real codes of solc 0.4 and Vyper
0.2.15, 0.3.7, 0.3.10 and 0.4 (`test/fixtures/decompile/`, listed in `fixtures.json` with their addresses);
`test/bytecode-decompile-limits.test.ts` the shapes that broke the parts apart: the try/catch refinement, a return
address in memory past a symbolic write, a loop that grows the stack (the nesting limit), the CFG's targets for a jump
the decompiler cannot resolve, static-array parameters, and the real Vyper 0.2.3 contract
(0xfe83dc9fc5490c8d778331798c6ceceb1707d0dd) whose frame-push loops once printed 53 MB (its identity-precompile copies
read as copies, it now comes back whole). `test/bytecode-decompile-review.test.ts` pins what the reviews of the code
view found, each on a hand-made contract or a real one (the Vyper 0.3.1 LP token's string getter and the Vyper 0.2.7
Fee Distributor's binary search, whose loop exits once printed statements after their `break`): storage (a mapping of
struct arrays past a huge array, an index plus one, a DynArray, packed widths), a packed field read before its slot's
write, the shared ABI decoder, the unaligned MCOPY, a word written on one path, the identity precompile, the address
check's cast, a JUMPI into PUSH data, the stack limit and RETURNDATACOPY, a loop that grows the stack, a 7,000-deep
expression, the CFG's deadline inside one block (and the listing it cut short), and stubs that claim nothing.

`test/bytecode-cfg-deadline.test.ts` holds the CFG to its budgets on crafted codes of 2-12 KB: a set of 1,024 jump
targets copied 1,000 times on the stack (each set is worked out once, so the CFG finishes), a million edges between
deep stacks (the clock is read between the successors of a jump, so the deadline holds), a listing whose jumps have a
million targets (it says how many each has), and contexts that each keep a deep stack, or sets of 1,024 values on the
stack, in memory writes and in code copies, which once filled the code view's 512 MB heap (the analysis now stops at
its memory budget, `MAX_CELLS`, in a worker with that heap). `test/bytecode-disasm-slow.test.ts` checks that a
listing stopped at the hard time limit is remembered: for ten minutes a repeat that gives it no more time gets the
503 at once, without a worker or a run slot; one that ran out of the worker's memory gets its 500 at once likewise,
until the server gives a run more memory. `test/bytecode-decompile-storage.test.ts` pins the storage section on what
the check of the review fixes found: a whole stored word read back from memory at another offset stays one word, not
packed fields (also on the Fee Distributor's `recover_balance`, where it is named by its getter), an index checked as
`i - 1 < 4` just before is element `i - 1` of the array at slot 5, and `keccak256(...) + i * 2 + 1` is not an element
of an array at slot 1. `test/bytecode-decompile-call-overflow.test.ts` covers the stack limit across a call to a
summarized private function: a callee that always takes the stack past 1,024 items, by itself or through its
recursion, leaves the code after the call unreached instead of printed as running; below the limit, or with room for
its recursion, it is still a call, and a callee that overflows on one path only leaves the other.
`test/bytecode-decompile-not-analyzed.test.ts` checks that a result cut short before any function was analyzed says
its storage and events are not known (never "(none)"), and that one cut short after some says its sections are not
complete.

The tests need no network (fetch is mocked). `test/bytecode-decompile-http.test.ts` covers both routes (text/plain and
JSON, 400, 404 for every way code can be missing, 413, the API token; which engine printed the evm view:
`X-Disassembler: native` from a stand-in for wjmelements/evm, `port` with `X-Disassembler-Note` when it has no answer
(the note gives its exit status, the server's log what it wrote on stderr) or is missing, `port` for every listing, and
the CLI's stderr line, none for a listing; the port's 503 at its time limit and its 500 after the stand-in failed, with
why it was not used and no `X-Disassembler`), the cache (hits, two requests sharing one run, names that change, other
versions, results cut short by the clock, the size cap), the
worker's limits with stub decompilers loaded in the worker (one that sleeps and one that busy-loops are killed at the
limit, one that stops at its own deadline gives its partial result, one that throws is shown without its paths and
never cached, one that runs out of memory is stopped, a busy disassembler too), the spare worker (loaded ahead of
need, one job, never shared across modules), the run slots' 503, the names (dictionary, calls, events; a cached name
that does not hash to its selector is dropped) and the opt-in lookup (mocked: what is asked, the User-Agent, no
redirects, hostile names dropped, a 429), the OpenAPI entries (the disassembly's `text/plain` and its two headers), the
real decompiler and disassembler on a real Vyper 0.2 contract, the CLI in a child process (byte for byte what
`disasm.ts` prints, `--json`, terminal-safe output from a hostile cached text), and the browser module: its pure
helpers under Node (folds, rows, find, the listing index, the jump to a pc, the link rule, deep links, file names, the
evm view's engine hint, also from mocked answers through `fetchView` and `api()`'s `onHeaders`) and static checks of
its escaping (hostile names and warnings stay text, code lines are text nodes, no inline handlers or styles, only
`lib.js` imported, the ARIA roles). `test/bytecode-decompile-slots.test.ts` covers the runs given more time than the
server's limit: the slot of their own (a decompile with the server's limit still runs while one holds it, and a second
one is answered busy), and a request that shares a run in flight with at least its time limit, never one with less.
`test/bytecode-code-panel.test.ts` checks the Code panel: when **Try again with more time** is offered (`statusHtml`
under Node: not when the run had 30 s already), and statically the wiring that needs a DOM (`openOn`, `savePlace`,
the re-mount after "Look up unknown names", the `?code=` hashchange, a double-click on a decompiled line opening the
Listing on its second click, since Chromium sends no `dblclick` once the first click has redrawn the rows).
`test/bytecode-decompile-cli.test.ts` checks the reasons `bytecode decompile` prints on stderr for an incomplete
result (the first 10 and how many more, the first in the summary line only when no limit stopped the run): the CLI in
a child process on a cached result, and `reasonLines` itself.

## Tables

| Table | Key | Indexes | What |
|---|---|---|---|
| `bytecode_code` | `id`, unique `code_hash` | `(meta_compiler, meta_version)`, `(inferred_compiler, inferred_version)`, `(version)`, `(proxy_target)` | one row per distinct code: blob key, metadata, dispatcher, proxy, flags, counts, MinHash (512-byte BLOB), inferred compiler |
| `bytecode_selectors` | `(selector, code_id)` | `(code_id)` | selector → codes and back (INTEGER selectors) |
| `bytecode_lsh` | `(key, code_id)` | `(code_id)`, `(key, target) WHERE target IS NOT 0` | band key (`band * 2^32 + hash`) → codes; `target` 1 for a code that may get an inferred compiler (no metadata version, not a proxy), 0 otherwise, NULL for rows a version before 0.2.6 wrote (a possible target) |
| `bytecode_addresses` | `(chain_id, address)` | `(code_hash)`, `(chain_id, status)` | what code was seen at an address, when, at which block, status (`ok`, `mismatch`, `nocode` settle it; `empty` = the core handed over no code, `error` = the check failed: both re-checked), the indexed hash when it differs |
| `bytecode_signatures` | `selector` | | remote names (JSON list; `[]` = nothing known) and when they were fetched |
| `bytecode_decompiled` | `(code_hash, version)` | `(created_at)` | one decompiled result per code and decompiler version: brotli JSON (`data`, `stored` bytes, `size` before compression), the names it was made with (`names_hash`), `complete`, `timed_out` and the `timeout_ms` it had, run time `ms`, `created_at` |
| `bytecode_event_signatures` | `topic` | | event names looked up remotely (JSON list; `[]` = nothing known), their source and when |

KV keys: `bytecode:inference-full-at` (unix seconds at which the last complete re-check of every compiler inference
started) and `bytecode:backfill-lease` (the running backfill: owner, via, pid, startedAt, expires). Column
`bytecode_code.inferred_at`: when the inference was made (or found unneeded: a verified twin, `inferred_from =
'verified'`), NULL = never, 0 = due.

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

- Native disassembly: the pinned wjmelements/evm can print stray heap bytes after a statement it leaves without a NUL
  (a bare PUSH7/15/23/31 constant on macOS, PUSH11/19/27 on glibc, statements of 30, 60, 120, ... characters); that
  output is refused and the port answers, with a warning (4 of the 10 mainnet codes in the tests on macOS). See
  "Disassembler: wjmelements/evm".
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
- A reference stored by another process (a CLI ingest next to the server) does not stop an inference in progress in
  the server from storing an answer that misses it; the daily re-check of every inference covers that rare overlap.

## How to test

```bash
npx tsc --noEmit -p .          # typecheck
node --disable-warning=ExperimentalWarning --test test/bytecode*.test.ts
npm run evm:build              # the native disassembler (wjmelements/evm), so its tests run against the real tool
node --disable-warning=ExperimentalWarning --test test/evm-native.test.ts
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
after newer reference code, exactly which inferences a reference marks, verified twins stamped and never marked, the
pass triggers, answers left unstored when a near reference or a re-analysis came meanwhile, and never from code
outside the index), time slicing (a turn of the event loop per code, per recorded answer, per step of one inference,
stops in every step on a cancel or a lost lease, `loopMaxMs`), the shingle-set cache's accounting, in-memory examples, the selector report's clones
and ranking, type aliases and declaration splitting, the enricher, the remote lookup (batched, verified, cached,
bounded), every route (including the admin token on the write route) and the CLI in a child process.
