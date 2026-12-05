# Blast Radius architecture

This is the guide for anyone extending Blast Radius. The core (index, query engine, valuation, HTTP server, CLI) is
small and stable. Everything else is a **feature**: a folder that plugs into the core through one registry,
without editing core files. Several teams can build features at the same time, each in its own folder.

Contents:

1. [The plugin model](#1-the-plugin-model)
2. [Layout](#2-layout)
3. [How to add a feature](#3-how-to-add-a-feature)
4. [Register functions, with examples](#4-register-functions-with-examples)
5. [Migrations](#5-migrations)
6. [Jobs](#6-jobs)
7. [HTTP API](#7-http-api)
8. [Auth, security and environment variables](#8-auth-security-and-environment-variables)
9. [Query results and the commitment format (v3)](#9-query-results-and-the-commitment-format-v3)
10. [Web modules](#web-modules) (frontend architecture)
11. [Testing](#11-testing)
12. [What a feature may import](#12-what-a-feature-may-import)
13. [Sourcify](#13-sourcify) (keyless verified sources: client, source fallback, discovery, fair use)

## 1. The plugin model

```
                 src/core/registry.ts  (types + register*/getter functions, no runtime imports)
                          ▲  register at module top level
   src/features/<name>/index.ts   (one folder per feature, loaded in sorted name order)
                          │
 loadFeatures() ──────────┘  core registrations first (migrations, job types, middleware, routes, commands),
                              then every enabled feature; a feature that throws is rolled back and skipped
```

Where the core calls the registry:

| Registry | Called by | When |
|---|---|---|
| `routes`, `middlewares` | `src/server/server.ts` | every HTTP request |
| `commands` | `src/cli.ts` | CLI dispatch and generated `--help` |
| `conditions` | `src/query/engine.ts`, HTTP query sanitizer, CLI `query --where` | `validateQuery`, `runQuery` step 1 |
| `valuationAdapters` | `src/query/engine.ts` | `runQuery`, after the core valuation |
| `resultEnrichers` | `src/query/engine.ts` | `runQuery`, on the returned rows after ranking |
| `codeAnalyzers` | `src/ingest/fetch.ts` `store()` | every address whose code was fetched, clones included |
| `sourceAnalyzers` | `src/ingest/fetch.ts` `store()` | after verified source is stored |
| `migrations` | `src/db/migrations.ts` | `openDb()`, and `runMigrations()` for late registration |
| `jobs` | `src/core/jobs.ts` | `startJob()`, `POST /api/jobs` |
| `services`, `schedules` | `src/core/services.ts` | started by the server only (once per process), stopped on shutdown or when the feature is disabled |
| `healthChecks` | `src/features/ops/doctor.ts` (the ops feature's doctor, through the getter) | `ops doctor`, `POST /api/ops/doctor`: one line of the report each |

Rules the registry enforces:

- **Duplicates throw**: route (method + regex), middleware id, command name, condition key and declared condition
  field, adapter, enricher, analyzer, service, schedule and health check ids, migration id, job type.
- **Ownership**: every registration records its owner, `core` or `feature:<name>`. If a feature's `index.ts`
  throws while loading, or one of its migrations fails, everything it registered is removed and the feature is
  marked disabled. The core and the other features keep running. `GET /api/features` shows the outcome.
- **Core first**: core routes are matched before feature routes, so a feature cannot shadow a core endpoint.
- **Feature limits**: a feature's routes live in its own namespace, `/api/<feature name>[/...]` (a feature cannot be
  named after a core endpoint such as `jobs` or `query`), use only the `s`, `u`, `v` and `d` flags, and are stored
  wrapped so they can never match outside that namespace (a top-level `|` or an optional `\/?` cannot escape it);
  feature `POST`/`PUT`/`PATCH`/`DELETE` routes are always writes; feature middleware uses `order >= 100`; feature
  migration ids are `100-` and up; condition keys and fields may not reuse core query fields; a feature's health
  check ids are `<feature name>:<name>`.
- **Isolation**: while a feature loads, a registration that comes from another feature's folder (an import of that
  feature's `index.ts`) is refused and fails both. To build on another feature, declare it (below).

Loading (`src/core/features.ts`):

- `loadFeatures()` is idempotent (each feature file is imported once per process) and must run **before**
  `openDb()` in every entry point. The CLI (`src/cli.ts`), the server (`startServer`) and the test helper
  (`test/helpers.ts` `bootTest`) already do this. If the database is already open, the new features' migrations
  are applied at once.
- `BLAST_FEATURES=a,b` loads only those features (`none` loads none). `BLAST_FEATURES_DIR` loads from another
  directory (tests use `test/fixtures/features`).
- **Dependencies**: a feature that builds on another lists it in `src/features/<name>/manifest.json`:
  `{"dependsOn": ["contacts"]}`. Dependencies load first, under their own name; a dependency that is missing,
  excluded by `BLAST_FEATURES`, failed, or part of a cycle fails the dependent too. With the dependency declared, its
  `index.ts` may be imported (already evaluated, it registers nothing again); otherwise import only its
  non-registering modules (for example `../contacts/api.ts`). `GET /api/features` shows each feature's `dependsOn`.
- Register at module top level. A registration made later (in a timer, after an `await` outside the module body)
  is attributed to the core and cannot be rolled back with the feature. Never start timers or loops at module top
  level (they would run in every CLI command and test that loads features): use `registerService` or
  `registerSchedule`.

## 2. Layout

```
src/
  cli.ts                 CLI dispatcher over registered commands (generated --help)
  commands/core.ts       the core CLI commands (ingest, discover, fetch, query, contract, value, replay, serve, stats, jobs)
  commands/sourcify.ts   discover sourcify (registered with the core commands)
  core/
    registry.ts          extension types, register*/getter functions, httpError, CANDIDATE_COLUMNS
    features.ts          loadFeatures(), loadedFeatures(), featureFilter() (manifest.json dependsOn)
    jobs.ts              background job runner + the core job types (ingest, fetch, expand-factories, discover-newest,
                         discover-sourcify, prune-caches) and the core schedule core:prune-caches
    services.ts          startServices()/stopServices(): registered services and schedules (server only)
  features/<name>/       one folder per feature (index.ts registers everything); see src/features/README.md
  db/db.ts               SQLite (node:sqlite): base schema, openDb, stmt, tx (nests via savepoints), blobs, kv
  db/migrations.ts       schema_migrations, runMigrations, addColumnIfMissing, the core migrations (section 5)
  server/server.ts       HTTP core: static files, middleware chain, route dispatch, JSON helpers, errors
  server/routes-core.ts  every core endpoint, registered like a feature's
  server/index-counts.ts the index counts behind /api/chains and /api/stats; index-counts-worker.ts counts them in a
                         worker thread through a read-only connection
  server/security.ts     core middleware (host check, origin check, auth, rate limits), sessions, /login, /logout
  server/body.ts         request body reading (size cap, JSON, the Content-Type rule)
  query/engine.ts        the query engine (conditions, expansion, valuation, ranking, commitment)
  query/regex.ts         time-boxed regex scans; query/regex-worker.ts runs them in a worker thread
  ingest/ sources/ analyze/ value/ replay/ chains.ts config.ts util/   (unchanged roles, see README)
web/                     the app (plain HTML/CSS/JS); web/features/<name>.js are browser feature modules
test/                    node:test (npm test); test/helpers.ts; test/fixtures/features/{demo,zz-broken}
docs/ARCHITECTURE.md     this file
```

Repository-level files a feature needs (the ops feature's `Dockerfile` at the root, its CI workflow in
`.github/workflows/`) live where their tools expect them, outside the feature folders; they are reviewed with the
feature.

## 3. How to add a feature

Say the feature is called `owners` (who controls each affected contract).

1. **Create `src/features/owners/index.ts`.** Import from the registry and register what you need:

   ```ts
   import { registerResultEnricher, registerRoutes, registerMigration, httpError } from '../../core/registry.ts';
   import { stmt } from '../../db/db.ts';

   registerMigration({
     id: '110-owners-table',
     up: (db) => db.exec('CREATE TABLE IF NOT EXISTS owners (chain_id INTEGER NOT NULL, address TEXT NOT NULL, owner TEXT, PRIMARY KEY (chain_id, address)) WITHOUT ROWID'),
   });

   registerResultEnricher({
     id: 'owners',
     enrich: async (rows) => {
       const get = stmt('SELECT owner FROM owners WHERE chain_id = ? AND address = ?');
       for (const r of rows) r.extras.owners = (get.get(r.chainId, r.address) as { owner: string } | undefined)?.owner ?? null;
     },
   });

   registerRoutes([
     {
       method: 'GET',
       path: /^\/api\/owners\/(\d+)\/(0x[0-9a-fA-F]{40})$/,
       handler: (ctx) => {
         const [chain, address] = ctx.params;
         const row = stmt('SELECT owner FROM owners WHERE chain_id = ? AND address = ?').get(Number(chain), address.toLowerCase());
         if (!row) throw httpError(404, 'No owner known');
         ctx.send(200, row);
       },
     },
   ]);
   ```

   TypeScript runs directly (Node 24 type stripping): relative imports end in `.ts`, type-only imports use
   `import type`, and there are no enums, namespaces, parameter properties or decorators.

2. **Optional browser module: `web/features/owners.js`.** It is listed by `GET /api/web-modules` and loaded by the
   app; see [Web modules](#web-modules).

3. **Tests: `test/owners.test.ts`.** Use the helper so the test runs on a temp database with dummy keys and only
   your feature loaded (see [Testing](#11-testing)).

4. **Check**: `npx tsc --noEmit -p .` must be clean and `npm test` must pass. Run the CLI or server with
   `BLAST_FEATURES=owners` to try your feature alone.

Never edit core files from a feature. If you need a hook that does not exist, ask for it.

## 4. Register functions, with examples

All types are exported from `src/core/registry.ts`. You may rely on every field listed here; fields are only ever
added, never renamed.

### registerRoutes(routes)

```ts
type Ctx = {
  req, res,                // node:http request and response
  url: URL,                // parsed URL (url.searchParams for the query string)
  params: string[],        // regex capture groups, percent-decoded ('' for a group that did not take part)
  method: string,          // upper case; HEAD requests are answered by GET routes
  ip: string,              // socket address (last X-Forwarded-For hop only with BLAST_TRUST_PROXY=1)
  body: () => Promise<any>,// JSON body, parsed once: 256 KB max, {} when empty (browser requests: Content-Type JSON)
  send: (status, body, type?, headers?) => void,  // objects become JSON; security headers always added
  stream: (status, type, headers?) => ServerResponse, // a streamed answer with the same security headers
  route, auth: { via: 'none'|'bearer'|'cookie', admin: boolean }, server: ServerInfo, state: Record<string, unknown>,
  cost: CostCtx,           // what this caller may spend on shared quotas (below)
};
type CostCtx = {
  exempt: boolean,         // a plain local server, or the admin when BLAST_ADMIN_TOKEN is set (and the CLI, jobs)
  take: (name, amount, perMinute) => boolean, // take from a per-client budget ('<feature>:<what>'); false = over it
};
type Route = {
  method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE', path: RegExp, handler: (ctx) => Promise<void> | void,
  write?: boolean, rateLimit?: number, describe?: string,
  public?: boolean,        // no token needed (GET only, never a write; rateLimit 60 unless set)
  summary?: string, params?: JsonSchema, query?: JsonSchema, body?: JsonSchema, response?: JsonSchema, // documentation
};
```

```ts
registerRoutes([
  { method: 'GET', path: /^\/api\/alerts$/, handler: (ctx) => ctx.send(200, { alerts: [] }) },
  {
    method: 'POST',
    path: /^\/api\/alerts$/,
    rateLimit: 20, // per IP per minute (429 JSON with Retry-After)
    handler: async (ctx) => {
      const body = await ctx.body();
      if (typeof body.address !== 'string') throw httpError(400, 'address is required');
      ctx.send(201, { ok: true });
    },
  },
]);
```

- Paths are anchored regexes over the URL path, matched exactly (letter case included). A feature's paths start with
  `^\/api\/<feature name>` followed by `\/`, `$` or a group, and use only the `s`, `u`, `v` and `d` flags. The
  core stores them wrapped, `^(?=\/api\/<name>(?:\/|$))(?:<your regex>)$`, so whatever the regex says it never
  matches outside the namespace. `ctx.params` are percent-decoded, so `%2F` arrives as `/`: capture with strict
  patterns (`(\d+)`, `(0x[0-9a-fA-F]{40})`) and bind values as SQL parameters, never concatenate them.
- **Auth is decided by the route that answers**: every route needs the API token when one is set, unless it is
  `public: true` (the core marks `GET /api/health`, `GET /api/web-modules`, `/login` and `/logout` public; a feature may mark a GET route
  public, e.g. a public disclosure log or a dataset download). A request that matches no route needs the token under
  `/api` in any letter case. On a public route a valid token is still recognized (`ctx.auth`).
- Throw `httpError(status, message)` for client errors. Any other error is a 500. Error messages are redacted
  (configured secrets removed) before they are sent or logged.
- `POST`, `PUT`, `PATCH` and `DELETE` routes are **write routes** (they need the admin token when one is set).
  Set `write: true` to make a GET route a write route too. Only the core may mark a non-GET route `write: false`
  (`POST /api/query`, `POST /login`).
- A known path with another method answers 405 with `Allow`; an unknown `/api/` path answers 404 JSON.
- `ctx.send` called twice is ignored. A handler that never answers gets a 500. For large exports use
  `ctx.stream(status, type, headers?)`, which writes the security headers and returns the response to `write()` and
  `end()` (the headers are also preset on `ctx.res`, but CSP and nosniff are only guaranteed through `send`/`stream`).
- `summary`, `params`, `query`, `body` and `response` (JSON Schema) are documentation: `GET /api/features` returns them
  with every route, enough to build an OpenAPI description without a hand-written spec. A route that answers other
  than JSON says so in `response`, `{type: 'string', contentMediaType: 'text/plain'}`, and the OpenAPI document lists
  its answer under that media type; `'x-headers': {'X-Name': {description, enum?}}` there lists the headers it adds to
  the answer.
- **`ctx.cost`**: a route that spends a shared quota (RPC probes, lookups on a third-party API) asks first, e.g.
  `if (!ctx.cost.take('controls:probes', n, 1000)) throw httpError(429, ...)` or answers from its cache. It is always
  true for exempt callers. Conditions and result enrichers get the query caller's `cost` the same way (`ctx.cost`;
  the CLI and jobs are exempt). It is **one** CostCtx per query, shared by every condition (on every chain) and every
  enricher of that query, and the budgets it takes from are per client and per minute: what one condition or enricher
  took is gone for the others and for the caller's next request, so take only what you will spend.

### registerMiddleware(mw)

```ts
registerMiddleware({
  id: 'audit:log-writes',
  order: 150, // core: 0 host check, 10 origin check, 20 auth, 30 rate limit; features >= 100
  handle: (ctx) => {
    if (ctx.route?.write) ctx.state['audit:start'] = Date.now();
    return true; // false = stop; you must already have answered with ctx.send
  },
});
```

Middleware runs for every request (API and static files) after the route is resolved (`ctx.route`) and before the
handler. Filter on `ctx.url.pathname` yourself. A feature middleware that throws is logged and skipped, so the core and
other features keep answering; on the feature's own routes the request gets a 500 instead (it fails closed there).

### registerCommands(commands)

```ts
registerCommands([
  {
    name: 'alerts add',                   // one or more words; the longest matching name wins
    summary: 'watch a bug signature for new deployments',
    usage: 'alerts add <preset-id> [--chain C]',
    group: 'Alerts',                      // help section (default 'Features')
    options: { chain: { type: 'string', multiple: true, describe: 'chain id or name' } },
    run: async ({ values, positionals }) => {
      process.stdout.write(`watching ${positionals[0]} on ${values.chain?.join(',') ?? 'ethereum'}\n`);
    },
  },
]);
```

Each command parses only its own options, strictly (unknown options are an error). `--help` is generated:
`blast-radius --help` lists every command by group, `blast-radius alerts add --help` shows the options with their
`describe`. The database is open when `run` is called. Write data to stdout and logs to `log` (stderr).

A command that must not open the configured database sets `openDb: false`: the CLI then calls `run` without
`openDb()` (which migrates the file and refreshes its statistics, so it writes), and the command opens what it
needs itself, or nothing. The public-check feature's commands do this: `public-check build` reads only its own
copy of the database it is given ([docs/public-check.md](public-check.md)), and the others open no database.

### registerCondition(condition)

A query condition stored under `key` in the `Query` object:

```ts
registerCondition({
  key: 'ownerIs',
  label: 'owner address',
  help: 'contracts whose owner() is this address',          // optional, for the query builder
  fields: { ownerIs: { type: 'string', description: 'owner address', example: '0x…' } }, // optional, default [key]
  // copy this condition's fields from an untrusted HTTP body (also used by CLI `query --where '{"ownerIs":"0x.."}'`)
  sanitize: (b) => ({ ownerIs: typeof b.ownerIs === 'string' ? b.ownerIs.trim().toLowerCase().slice(0, 42) : undefined }),
  validate: (q) => (/^0x[0-9a-f]{40}$/.test(q.ownerIs) ? [] : ['ownerIs: not an address']),
  active: (q) => typeof q.ownerIs === 'string' && q.ownerIs !== '',
  seed: (q, ctx) => {
    // candidates on ctx.chainId, as CandidateRow (SELECT ${CANDIDATE_COLUMNS} FROM contracts ...)
    const rows = stmt(`SELECT ${CANDIDATE_COLUMNS} FROM contracts WHERE chain_id = ? AND address IN (SELECT address FROM owners WHERE chain_id = ? AND owner = ?)`)
      .all(ctx.chainId, ctx.chainId, q.ownerIs) as CandidateRow[];
    for (const r of rows) ctx.evidence.set(r.address, [...(ctx.evidence.get(r.address) ?? []), `owned by ${q.ownerIs.slice(0, 10)}…`]);
    return rows;
  },
  filter: (rows, q, ctx) => rows.filter((r) => isOwnedBy(ctx.chainId, r.address, q.ownerIs)),
});
```

Semantics, per chain of the query:

- If a **core source condition** is present (compiler, features, inherits, libraries, sourceRegex, nameRegex,
  sameCodeAs), the core produces the candidates and every active registered condition then narrows them, with its
  `filter()`, or else by intersecting with its `seed()`.
- If **none** is present, the active conditions that have `seed()` produce the candidates (the intersection when
  several do), `q.language` still applies, and the remaining active conditions filter.
- The surviving rows are then expanded exactly like core matches: clones and proxies of them, and unverified
  contracts with byte-identical code. So a condition only has to find the code, not every deployment.
- `validateQuery` accepts a query whose only conditions are registered ones. A query whose only active conditions
  are filter-only is rejected ("can only narrow a search").
- `ctx.cost` (CostCtx, see registerRoutes) is what the query's caller may spend: a condition that probes chains asks
  `ctx.cost.take(...)` before fresh work. `CONDITION_CTX_FIELDS` lists the ctx fields this core passes.
- Add evidence lines through `ctx.evidence` (append), notes through `ctx.warn(message)` (they appear in
  `result.warnings`), and `ctx.partial(message)` when you could not check every candidate: the list may then be
  missing matches, so the query fails with 422 unless the caller passed `allowPartial`, and the commitment records
  `partial: true`. Return rows of `ctx.chainId` only: rows whose `chain_id` is another chain are dropped (a row
  without `chain_id` is taken to be on this chain), and addresses are lower-cased.
- Errors thrown by `seed`/`filter`/`filterDeployments` fail the query (a silently skipped condition would widen the
  results). Use `httpError(400, ...)` for bad input.
- **`filterDeployments(rows, q, ctx)`** (optional) narrows the deployments *after* the expansion to clones, proxies
  and byte-identical copies, and before valuation. Use it for properties of a deployment rather than of its code (who
  controls it, whether it is paused): every EIP-1167 clone has its own storage, so `filter()` (which sees only the
  matched code) cannot decide per clone. Return the rows to keep. A condition with only this hook narrows; it cannot
  start a search. Detect it with `CONDITION_HOOKS.includes('filterDeployments')` (exported by the registry), and
  `GET /api/features` lists `filtersDeployments` per condition.
- **Fields**: `fields` lists the top-level query fields the condition owns (names, or name -> `{type, description,
  example, schema}`); the default is `[key]`. A field belongs to one condition. `sanitize` may return only declared
  fields (anything else is a 500 naming the condition); without `sanitize`, each declared field is copied from the
  body as sent, and `validate` checks it. Any field that is neither a core field nor declared by a registered condition
  is refused: a 400 from `POST /api/query`, CLI `--where` and `runQuery`/`validateQuery` alike. So a misspelled field,
  or one of a feature that is not loaded, can never be committed with a list it did not filter.
- The condition's fields are part of the query, so they are part of the commitment hash.

### registerValuationAdapter(adapter)

```ts
registerValuationAdapter({
  id: 'curve-lp',
  value: async (chainId, addresses, block, { countedFor, timestamp, signal, deadline }) => {
    const out = new Map<string, AssetOut[]>();
    // e.g. LP tokens each address holds, priced at `timestamp` (getPrices(chainId, tokens, timestamp)),
    // read with multiCall(chainId, calls, block) from src/value/valuation.ts
    for (const a of addresses) {
      if (signal.aborted) break;                    // past the deadline: return what you have
      const lp = '0x...';                           // lower-case token address
      if (countedFor(a).has(lp)) continue;          // already counted for this address (the core or an earlier adapter)
      out.set(a, [{ symbol: 'crvUSD-LP', amount: 12.5, usd: 12.6, token: lp }]);
    }
    return out;
  },
});
```

- `countedTokens` is what the core values for **every** address on the chain: `native`, the zero address,
  `0xeeee…eeee` and every token in `TOKENS[chainId]` (`src/value/tokens.ts`). `countedFor(address)` adds the tokens
  earlier adapters reported **for that address**. The core drops an asset when its `token` is already counted for
  the same address (by the core, an earlier adapter, or an earlier asset of your answer), so held value is never
  counted twice, and a token reported for one address is still counted for every other.
- Assets are added to `heldUsd`, before ranking and `minUsd`; a row's `totalUsd` (its value at risk) is
  `max(heldUsd, tokenUsd)`, never the sum (see section 9). They appear in `topAssets` with `source` = your id. Adapters run one after another, at the one block the core valued that chain at; `timestamp`
  is that block's time (for historical prices).
- **Cached and shown everywhere**: answers are stored per (chain, address, block, adapter) in `valuation_extras`, and
  you are only asked for addresses with no stored answer at that block (an address missing from a complete answer is
  stored as holding nothing). Query results, the contract drawer (`GET /api/contract/...`), `POST /api/index` and
  CLI `value` all merge the same stored answers (`valueChain`, `storedValuation` in `src/value/valuation.ts`). When
  your logic changes, change your adapter id (or delete your rows from `valuation_extras`).
- **Deadline**: each adapter has `BLAST_ADAPTER_TIMEOUT_MS` (default 30 s) per chain and query; `deadline` is that
  moment (epoch ms) and `signal` aborts then. A Map returned within 2 s after the abort is kept as a partial answer
  (only the addresses in it are stored; a warning says so). Failures are logged, added to `result.warnings`
  (`Valuation adapter <id> failed on <chain>: ...; its addresses are valued again next time.`), and not stored: a throw
  is a failure of that call (an HTTP 5xx, the network, a time-out, a rate limit, used-up credits, a budget), so its
  addresses did not answer and the next query asks again. An adapter that returned nothing by then is worded apart
  from a failure (`Valuation adapter <id> timed out after <s> s on <chain> and returned nothing; ...`). Adapters never
  run for `value: false` queries.
- **Cannot run here at all**: an adapter that can never value a chain as configured (no route to its data there: the
  valuation feature's holdings on a chain no Blockscout route reaches, or whose key's plan lacks the chain) throws an
  error with `unavailable: true` instead (any class; the property is the contract). The core words it apart
  (`Valuation adapter <id> cannot run on <chain>: ...`) and lists it, with the message, in `ChainValuation.unavailable`
  and `QueryResult.unavailable` (section 9). Its addresses still count as unanswered (`settled`, `unanswered`,
  `unsettled`, `gaps`), but it answers nobody on that chain at any block, so a reader comparing values over time leaves
  it out of its completeness checks there (cases' revaluations; search-ux compare when both runs share it). Never mark
  a refusal that passes by itself so (a rate limit, the credit reserve, an hourly budget, a failing host): treating it
  as "cannot run" would take a value without that adapter's part for the value (a $50,000 holding read as $0).
- **`skip(addresses)`**: say "not looked at this time" (a budget ran out, a source was down). Those addresses are left
  out of the stored answer, so the next query asks again instead of caching "holds nothing", and a warning says how
  many were skipped. This lets a bounded adapter answer at once instead of waiting for the deadline. Addresses arrive
  most valuable first (by the core's value at risk), so a bounded adapter covers the head and leaves the tail.
  `ADAPTER_CTX_FIELDS` (exported by the registry) lists the context fields this core passes, so a feature can
  register a bounded adapter only when `skip` is there.
- **`priority`**: who waits for this valuation, `'interactive'` (a person: a query over HTTP or the CLI, CLI `value`,
  `POST /api/index`) or `'background'` (jobs, schedules, replays, and any caller that does not say: `runQuery`'s
  `RunOptions.priority` and `valueChain`'s `opts.priority` default to it). An adapter that spends a shared reserve
  (Blockscout PRO credits: `blockscoutGet(..., { priority })`) passes it on, so work nobody waits for never spends what
  is kept for people. A job that runs queries passes nothing (or `'background'`).
- **`cost`**: what the caller of this valuation may spend (CostCtx, see registerRoutes): the query caller's over HTTP
  (`runQuery`'s `RunOptions.cost`, the same one its conditions and enrichers get; `valueChain`'s `opts.cost`, which
  `POST /api/index` and the valuation feature's explain route pass), `EXEMPT_COST` for the CLI, jobs, schedules,
  replays and any caller that does not say. An adapter that spends a shared quota for its caller (a PRO lookup on a
  third-party API) takes from it first, `ctx.cost.take('<feature>:<what>', 1, perMinute)`, and hands what the budget
  refused to `skip()` (left for later, never "holds nothing"). The holdings adapter does this for its Blockscout PRO
  lookups (`valuation:holdings-pro`).
- **`bounded: true`** (on the adapter, optional): the adapter looks at a limited number of addresses per call (a lookup
  budget, a rate-limited source), the most valuable first, and skips the rest on most calls of a large list (holdings).
  Its gaps still make values incomplete (`settled`, `unsettled`), but a caller that runs a query again until its
  values settle (replays) does not wait for it, since that would take a run per budget: it judges settledness on the
  core's gaps and the other adapters' (`QueryResult.gaps`) and reports the bounded adapter's coverage apart.
  `GET /api/features` lists `bounded` per adapter.
- **Which addresses it did not answer** is reported per address: `ChainValuation.unanswered` (`valueChain`) and, for
  the returned rows, `QueryResult.unsettled`; counted per adapter over every deployment valued in `QueryResult.gaps`
  (section 9).

### registerPriceSource(source)

```ts
registerPriceSource({
  id: 'valuation-dex',
  prices: async (chainId, tokens, { timestamp, block, signal, deadline, skip }) =>
    new Map([[token, { price: 0.42, decimals: 18, symbol: 'TIME', confidence: 0.6, source: 'dex', liquidityUsd: 80_000, capUsd: 75_000 }]]),
  caps: async (chainId, tokens, ctx) => new Map([[lpToken, 365_969]]), // optional
});
```

`getPrices` / `priceReport` (`src/sources/prices.ts`) ask registered sources, in registration order, **once per call**,
for the tokens DefiLlama did not price (`opts.sources: false` asks DefiLlama only). The core's own-supply valuation
asks once per chain and valuation, for every contract that answered `totalSupply() > 0` (never for the chain's major
tokens: those are priced by DefiLlama only), and passes the block it values at.

- Answer only tokens you can price; a token left out of a complete answer is unpriced. Results are not cached by the
  core (cache them yourself). The price is labelled `<id>:<source>`.
- **Deadline**: each call has `BLAST_PRICE_SOURCE_TIMEOUT_MS` (default 30 s); `deadline` is that moment and `signal`
  aborts then. A Map returned within 2 s after the abort is kept as a partial answer (only the tokens in it count as
  answered). Use `skip(tokens)` to say "not looked at this time" and answer early.
- **Unknown is not zero**: a token your source failed on, timed out on or skipped is *unknown* for that call. A contract
  whose own-supply price is unknown is valued without it for that query only: it is not cached, the query's warnings
  say so, `QueryResult.settled` is false, and the next query values it again.
- A quote is taken only with a finite price in (0, 1e15] and `decimals` absent or an integer 0..77. The core's
  own-supply value (`tokenSelf`) is capped at `capUsd`, so a thin pool cannot make a token look worth more than its
  liquidity can absorb.
- **`caps(chainId, tokens, ctx)`** (optional): for tokens DefiLlama prices, the most each token's whole supply is worth
  by its real backing (a Curve LP token priced at par while its pool's coins depegged: the pool's real balances). The
  core counts `min(supply × price, cap)`; tokens left out are not capped. Same deadline and `skip` rules.
- A `getPrices` call made while your source answers (directly, or through the core) asks DefiLlama only: sources
  never recurse. `PRICE_SOURCE_CTX_FIELDS` lists the ctx fields this core passes.
- Cached valuations record the price sources registered when they were computed (see section 9): registering a new
  source makes the core value the affected contracts again.

### registerResultEnricher(enricher)

```ts
registerResultEnricher({
  id: 'contacts',
  enrich: async (rows, { query, chains, blocks, signal }) => {
    for (const r of rows) r.extras.contacts = await lookupContacts(r.chainId, r.address, signal);
  },
});
```

Runs on the returned rows (after ranking and the row limit), in parallel with the other enrichers. Each enricher gets
**frozen copies** of the rows: setting `row.extras[<your id>]` is the only change that is kept (it must be
JSON-serializable; BigInt becomes a string); writing a committed field (`totalUsd`, `rank`, ...) throws inside your
enricher and becomes a warning, and other `extras` keys are dropped. Failures and timeouts (20 s, `signal` is aborted)
become warnings. `ctx.warn(message)` adds a note to `result.warnings` without failing the enricher: use it for rows
you could not fill, or work you queued for later. `ctx.cost` (CostCtx, see registerRoutes) is what the query's
caller may spend: an enricher that probes chains for every row asks `ctx.cost.take(...)` first and answers from its
cache otherwise (exempt callers always may). `ENRICHER_CTX_FIELDS` lists the ctx fields this core passes. Start the note with your feature's name ("Contacts: ..."); it is
redacted, cut to 500 characters, deduplicated, limited to 10 per enricher and query, and ignored once your time is up. The
commitment is computed before enrichers run, so extras never change the list hash; the stored
result includes them, and the CSV export adds them as trailing columns (`extra_<id>`, or `extra_<id>_<key>` for each
key of an object value).

### registerService(service) and registerSchedule(schedule)

```ts
registerService({
  id: 'alerts:webhooks',
  describe: 'sends queued alert webhooks',
  start: ({ signal, server, log }) => {
    const timer = setInterval(() => void sendPending().catch((e) => log(`send failed: ${e.message}`)), 30_000);
    signal.addEventListener('abort', () => clearInterval(timer));
  },
  stop: async () => flushPending(), // optional
});

registerSchedule({ id: 'alerts:scan', job: 'alerts:scan', everyMs: 15 * 60_000, runAtStart: true, params: { chainId: 1 } });
```

- Services and schedules run **only in the server** (`serve`), started once per process after features, migrations
  and the job runner, so CLI commands and tests that load features never run them. They stop on SIGINT/SIGTERM
  (`stop()` is awaited up to 3 s) and when their feature is disabled (a failed migration): `signal` aborts first.
  `start()` should set things up and return; a throw or rejected promise is logged and shown in
  `GET /api/features` (`services`), never fatal.
- A schedule submits its job type every `everyMs` (at least 10 s) through the job runner's **scheduled lane**, which
  has one reserved slot on top of `BLAST_JOB_CONCURRENCY`, so scheduled work never waits behind long ingest jobs.
  Job dedupe keeps one queued or running job per key. `params` may be a function, called at each tick.
- Never start timers at module top level.

### registerHealthCheck(check)

```ts
registerHealthCheck({
  id: 'alerts:webhook-target',             // <feature name>:<name>
  label: 'Alert webhooks',                 // the doctor's label for the line (1-60 characters)
  check: async () => {
    const pending = countPending();
    if (!webhookUrl()) return { status: 'skip', detail: 'no webhook configured' };
    return pending > 100
      ? { status: 'warn', detail: `${pending} alerts waiting to be sent`, data: { pending } }
      : { status: 'ok', detail: `${pending} waiting`, data: { pending } };
  },
});
```

A line a feature adds to the ops doctor (`ops doctor`, `POST /api/ops/doctor`) without the ops feature importing it:
`runDoctor` (`src/features/ops/doctor.ts`) reads `healthChecks()` and runs every registered check with its own local
checks, in registration order, right after them.

- **The answer** is `HealthResult`: `{status: 'ok' | 'warn' | 'fail' | 'skip', detail, data?}`, synchronous or a promise.
  `detail` is one line for people (the doctor redacts it, blanks control characters and keeps 1,000 characters);
  `data` is a JSON object for scripts (its strings redacted too; data that is not one is left out): counts and
  measurements only, never a secret or a local path, since the report reaches HTTP clients. A status outside the four
  is a `fail` line ("answered no status").
- **Contained**: each check runs through the doctor's `run()` wrapper, so a throw or a rejected promise is a `fail` line
  with the error's message and the other checks run on; the time it took is in `ms`. Each has the doctor's per-check
  time limit (`DoctorOptions.timeoutMs`, default 15 s, the same as a network check): past it the line is a `fail`
  ("the <label> check did not answer within 15 s"). A synchronous check that blocks cannot be cut short: put slow work
  (a subprocess, a file read) behind a promise.
- **Ids**: a feature's are `<feature name>:<name>`, so they never take another feature's, nor one of the doctor's
  plain ones (`env`, `sqlite`, ...); one registered check per id. Should one still equal a doctor id (a feature named
  `rpc` registering `rpc:1`), its line is listed as `registered:<id>`. Removed with its feature when that feature is
  disabled.
- **What it may spend**: the doctor runs when a person asks (the CLI, or the admin's POST), so a check may do a little
  real work (probe a local tool, count rows), never a long or paid one. The bytecode feature registers
  `bytecode:disassembler` (whether the native wjmelements/evm build answers its probe, or the TypeScript port
  disassembles: `docs/features/bytecode.md`).

### registerCodeAnalyzer(analyzer)

```ts
registerCodeAnalyzer({
  id: 'selectors',
  analyze: ({ chainId, address, code, codeHash }) => {
    // sync; runs inside the store transaction for every address whose code was fetched (clones included).
    // code is the runtime bytecode as 0x-hex ('0x' when the address has none).
    if (code.includes('63a9059cbb')) stmt('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (?, ?, ?)').run(chainId, address, 'code:erc20-transfer');
  },
});
```

### registerSourceAnalyzer(analyzer)

```ts
registerSourceAnalyzer({
  id: 'pragmas',
  analyze: ({ chainId, address, files, language, analysis }) => {
    // sync; after verified source is stored (same transaction). analysis = inherits, libs, features, securityContact, ...
    for (const f of files) if (/pragma experimental/.test(f.content)) stmt('INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (?, ?, ?)').run(chainId, address, 'sol:experimental');
  },
});
```

A code analyzer that writes `code:*` features may add **`coverage(chainId, features)`**: the query engine calls it once per
chain when a query's `features` name `code:*` entries (the core `features` condition then also searches unverified
contracts, leaving minimal proxies out: an EIP-1167 shell's own DELEGATECALL says nothing about what it runs, so a
clone comes back through the expansion when its implementation matches). Return `{ pending, message }` when `pending`
indexed contracts are not analyzed yet: the list may be missing matches, so it is partial (422 unless `allowPartial`,
with `message` as the reason). Return null when everything is analyzed or the features are not yours. Sync and fast.

Analyzer rules (both kinds): **synchronous** (a returned promise is reported as an error), fast (they run for
every fetched address), and isolated: each runs in a savepoint, so if it throws, its own writes are rolled back,
the error is logged (the first 5 times, then every 100th) and the contract is still stored.

### registerMigration(migration) — see [Migrations](#5-migrations)

### registerJob(job) — see [Jobs](#6-jobs)

## 5. Migrations

```ts
import { addColumnIfMissing } from '../../db/migrations.ts';

registerMigration({ id: '120-alerts-tables', up: (db) => db.exec('CREATE TABLE IF NOT EXISTS alerts (...)') });
registerMigration({ id: '121-alerts-muted', up: (db) => void addColumnIfMissing(db, 'alerts', 'muted', 'INTEGER NOT NULL DEFAULT 0') });
```

- `openDb()` applies the base schema (idempotent `CREATE ... IF NOT EXISTS` in `src/db/db.ts`), then every
  registered migration not yet recorded in `schema_migrations`, **in id order** (lexicographic), each in its own
  transaction (`BEGIN IMMEDIATE`, re-check, `up(db)`, record). Two processes opening the same file never apply one
  twice. `runMigrations()` applies migrations registered after the database was opened.
- **Id ranges**: the core owns `000-` to `099-`; features use `100-` and up. Put your feature's name in the id
  (`120-alerts-tables`) so ids stay unique across teams. Never change or reuse an applied id: add a new one.
- `up(db)` must not `BEGIN`/`COMMIT` itself and cannot run statements that are illegal in a transaction (VACUUM).
  Prefer idempotent DDL (`IF NOT EXISTS`, `addColumnIfMissing`).
- A failing core migration aborts `openDb()`. A failing feature migration is rolled back, logged loudly, not
  recorded (it is retried on the next start) and its feature is disabled for this process.
- Core migrations so far: `001-chain-cursors` (per-chain discovery cursors), `002-contracts-queue-index`,
  `003-jobs` (the jobs table), `004-valuations-block-ts` (the time of each valuation's block), `005-work-claims`
  (`claimed_at` on contracts and factory_scans), `006-valuation-extras` (cached valuation adapter answers),
  `007-sessions` (browser sessions), `008-commitments-compact` (compressed stored results and their size),
  `009-valuations-rules` (the value rules and price sources each cached valuation was computed under; v0.1 rows become
  rules 1, so they are valued again), `010-kv-price-cache` (drops the pre-multi-chain price keys and stores DefiLlama
  misses as `{"miss": 1}`), `011-valuations-rules-nullable` (`valuations.rules` NULL = not recorded, so a row written
  outside the core stays current across rule bumps; recorded rules are kept, so the rows value rules 3 makes stale are
  valued again),
  `015-sourcify-cache` (`sourcify_contracts`: every Sourcify answer, see
  [Sourcify](#13-sourcify)), `016-sourcify-source-origin` (`contracts.source_origin`, `source_match`: where a verified
  source came from), `017-sourcify-source-check` (`contracts.source_check`: what a source still waits for,
  `sourcify-pending` or `etherscan-error`), `018-sourcify-recheck-unverified` (rows stored `unverified` before the
  Sourcify fallback existed, with code, are marked `sourcify-pending`: each fetch run asks Sourcify about up to 200 of
  them), `019-valuation-reads` (`valuation_reads`: the reads an incomplete valuation got answers for, per chain,
  address and block, so a later pass at that block asks only for the rest; section 9), `020-unknown-code-size` (a
  verified row whose code read failed was stored as 0 bytes: its `code_size` becomes NULL, unknown, and the fetch
  run's code re-read reads it), `021-source-fingerprint` (`contracts.source_fingerprint`, filled from the stored files:
  the same source whichever service served it; section 13). Migrations 012-014 are not used.
- Never write to the live index (`data/blast.sqlite`) from tests or experiments: copy it and set `BLAST_DB`.

## 6. Jobs

Background work runs in the server process through `src/core/jobs.ts`.

```ts
registerJob({
  type: 'alerts:scan',                      // lower case, namespaced by your feature
  describe: 'look for new deployments of watched signatures',
  normalize: (p) => ({ ...p, chainId: p.chainId === undefined ? undefined : parseChain(p.chainId) }), // optional
  key: (p) => String(p.chainId ?? 'all'),   // dedupe key (default: canonical JSON of the params)
  validate: (p) => (p.limit === undefined || Number.isInteger(p.limit) ? [] : ['limit must be a whole number']),
  run: async (p, { log, progress, signal, jobId }) => {
    const items = await listWork(p);
    for (const [i, item] of items.entries()) {
      if (signal.aborted) break;            // check the signal between units of work
      await handle(item);
      progress(i + 1, items.length, item.name);
    }
    log(`scanned ${items.length}`);
    return { scanned: items.length };       // stored as the job's result (JSON)
  },
});
```

- `startJob(type, params) -> id`, `submitJob(type, params) -> { id, deduped }`, `getJob(id)`, `listJobs({limit,
  status, type})`, `cancelJob(id)`, `waitForJob(id, timeoutMs)`; `jobEvents` emits `update` and `finished`.
- Params go through `normalize`, then `validate` (errors are a 400), then the dedupe check: **one queued or running
  job per `type:key`**; a duplicate returns the existing job's id (`deduped: true`).
- **At most 2 jobs run at once** per process (`BLAST_JOB_CONCURRENCY` overrides, max 8); the rest wait in order.
  Jobs submitted by a schedule (`submitJob(type, params, { lane: 'scheduled' })`) run in their own lane with one
  reserved slot.
- `paramsSchema` (JSON Schema, optional) documents the params for forms and `GET /api/features`; `validate` is what
  enforces them.
- Each job is a row in `jobs`: `id, type, key, params, status (queued|running|done|failed|cancelled), progress
  {done,total,note}, log (last 200 lines), result, error, created_at, started_at, finished_at` (plus `runner_id`
  and `heartbeat_at`). Each log line starts with its UTC time in ISO 8601 (`2026-11-25T23:08:35Z fetched 300`), so a
  client can show local time. Anything the job logs through `util/log` also lands in its log tail. Errors are redacted.
- `cancelJob` aborts the job's `signal`; the job ends `cancelled` when it notices. Queued jobs are cancelled at once.
- **Interrupted jobs**: each process has a runner id and refreshes a heartbeat on its jobs every 5 s. Jobs another
  process left queued or running, whose heartbeat is older than 30 s, are marked `failed` with error
  `interrupted` at startup and by a sweep every 5 s (so a second live server on the same database is left alone).
  `serve` marks its own running jobs failed (`interrupted: server stopped (SIGTERM)`) when it is stopped.
- Core job type `prune-caches {keepDays?}` (default 7) deletes cached values nothing reads again: valuations of
  'latest' blocks older than `keepDays` (each address keeps its newest), valuations of older value rules, adapter
  answers whose valuation is gone, DefiLlama 'now' prices older than a day. The core schedule `core:prune-caches`
  runs it every 6 hours in the server (the first run 6 hours after start).
- **Work left for a later run** (the convention the ops doctor and the dataset export read, without knowing any
  feature): a job whose run leaves work for a later run returns `remaining` in its result (a count, 0 when it is done)
  and may add `remainingNote` (a few words on what is left and what it affects). A run that was cancelled or stopped
  part way returns them too when it knows. The doctor looks at the newest finished job of every registered schedule's
  type, so a feature that keeps a backlog makes its scheduled job report it this way.
  A feature that knows its backlog outside a run's result (at server start, before any run finished, as after an
  upgrade; after a run that failed or was interrupted, which returns no result) also keeps the **live count** in kv:
  key `remaining:<schedule id>`, value `{remaining, remainingNote?, at}` (`remaining` a count, 0 when done; `at` unix
  seconds). Write it when the feature's service starts and after every run, cancelled and failed ones included. Readers
  (the ops doctor, the dataset export: `src/features/ops/background.ts`) take the newer of the two, the newest finished
  run's result (by its finish time) or the kv value (by `at`), and word a kv count from before any run finished as
  such. The bytecode feature keeps `remaining:bytecode:pending` this way.
- **Cost in jobs**: jobs are exempt from the per-client cost limits (`EXEMPT_COST`). A query run by a job (watch runs,
  replays, revalues) is `background` for valuation adapters (`RunOptions.priority`, section 4) unless it passes
  `'interactive'`.
- Core job types: `ingest {chainId, language?, pages?, source?}` (`source` `blockscout`, the default, lists one
  `language`; `sourcify` lists the contracts verified on Sourcify since the last walk, every language, keyless: `pages`
  of 200, 1-50, default 5; then both fetch and follow factories), `fetch {chainId?, limit?, retryErrors?}` (one fetch
  job at a time), `expand-factories {chainId, limit?, rescan?}`, `discover-newest {chainId, language, pages?}`. Chain
  names are accepted (`"base"`); anything that is not a chain id or name is a 400. These spend Etherscan calls (discover-newest
  only Blockscout); the key pool paces them process-wide. Their Blockscout calls are `background` priority: they stop
  using the PRO API below the credit reserve or past the hourly background budget, and wait for a rate-limited keyless
  instance instead of moving to PRO (see [What a feature may import](#12-what-a-feature-may-import)).
- Core job type `discover-sourcify {chainId, pages?, backfill?}` queues contracts from Sourcify's listing (pages 1-50,
  default 5; one job per chain), see [Sourcify](#13-sourcify). It spends no Etherscan calls.
- **No work is done twice**: a fetcher claims the queued rows it works on (`status = 'fetching'`, `claimed_at`), and
  a factory expander claims each factory before scanning it, so concurrent jobs, CLI runs and other processes never
  fetch a row or scan a factory twice. Claims a stopped process left behind expire after 30 minutes. A chain no
  configured Etherscan key can serve is skipped with its rows left queued (not marked `error`);
  `fetch --retry-errors` (job param `retryErrors`) queues rows whose fetch failed again.
- HTTP: `GET /api/jobs`, `POST /api/jobs {"type", "params"}` (202, or 200 when deduped), `GET /api/jobs/:id`,
  `POST /api/jobs/:id/cancel`. CLI: `blast-radius jobs [<id>] [--status S] [--type T] [--json]`.

## 7. HTTP API

| Method and path | What | Notes |
|---|---|---|
| `GET /api/health` | `{ok, authRequired}` | never needs a token |
| `GET /api/stats` | index coverage; top level is Ethereum, `byChain` every chain (with `byStatus` and `proxies`) | counts are kept while the index is unchanged; while it changes, a large index is counted again in a worker thread at most about every 20 s, and answers meanwhile use the counts kept until then (a small one is counted again at once); without callers the server starts that count itself once the kept counts are a minute old, so they are never much older after a quiet spell; for 5 minutes after the worker fails (logged), a due count is made on the server's thread instead, as before the worker; `Server-Timing: counts;dur=` says how long the last count took |
| `GET /api/chains` | chain registry with index counts, `byStatus` (rows per status: queued, fetched, unverified, clone, nocode, error), `proxies` and discovery status: `blockscout` (the route Blockscout discovery takes right now, no network) and `sourcify` (`{supported, enabled, blocked, newestMark, resumeAfter, backfill, pending}`: whether Sourcify's keyless listing serves the chain and is on, why a listing page would be refused right now or null, discovery's cursors, contracts waiting for a Sourcify check) | counts are kept while the index is unchanged; while it changes, a large index is counted again in a worker thread at most about every 20 s, and answers meanwhile use the counts kept until then (a small one is counted again at once); without callers the server starts that count itself once the kept counts are a minute old, so they are never much older after a quiet spell; for 5 minutes after the worker fails (logged), a due count is made on the server's thread instead, as before the worker; `Server-Timing: counts;dur=` says how long the last count took |
| `GET /api/presets` | ready-made bug signatures | |
| `POST /api/query` | run a query (body: `Query`, registered condition fields, and the request options `allowPartial` and `progressId`) | 60/min per client; not a write; see below |
| `GET /api/query/progress/<progressId>` | where a running query sent with that `progressId` (8-64 of `A-Za-z0-9_-`) is: `{running: true, stage: matching\|valuing\|adapters\|enriching, chainId?, done?, total?, startedAt, updatedAt}` (`valuing` starts with `done: 0` of the `total` that need a fresh value, before any RPC call, and moves every 50 addresses), or `{running: false}` before it started and once it finished | only the client that sent it; 120/min |
| `POST /api/index` | index up to 25 addresses now `{address(es), chainId}` | write; 20/min; spends Etherscan |
| `GET /api/contract/[<chain>/]<address>[/file?path=]` | one contract, or one source file. Besides the row: `fetched` (false while it is queued, being fetched, or its fetch failed: `POST /api/index` fetches it), `implementationName` (the code a proxy or clone runs), `valuation` (the stored valuation at the newest block, adapters merged; `total_usd` = max(held, issued)) and, with `?block=N`, `valuationAt` (the stored valuation at that block, or null) | chain-less = Ethereum; 404 when the address is not in the index |
| `GET /api/commitments/<id>[.csv\|.json]` | stored result and its canonical string | 404 once pruned |
| `GET /api/replays`, `GET /api/replays/<id>` | replay reports | |
| `GET /api/web-modules` | `{modules: ["/features/<name>.js", ...]}` | never needs a token (it names public static files); see [Web modules](#web-modules) |
| `GET /api/features` | loaded features (with `dependsOn`), conditions (with `fields`, `help`), `codeFeatures` (every code feature id the analyzer records, with a label), adapters, enrichers, job types (with `paramsSchema`), services and schedules, every route with its metadata, web modules | |
| `GET/POST /api/jobs`, `GET /api/jobs/<id>`, `POST /api/jobs/<id>/cancel` | jobs | POST: write; start 20/min |
| `GET /login`, `POST /login`, `GET /logout` | the sign-in form; exchange a posted token for a session cookie; end the session | public; 20/min |

`POST /api/query` answers:

- **400** for a malformed query, any unknown top-level field, a `limit` outside 1-5000, or a regex longer than 300
  (`sourceRegex`) / 200 (`nameRegex`) characters (those caps are for HTTP only; the CLI and `runQuery` are not capped).
  A condition is never cut short or dropped, since that would widen the list: also a 400 (naming the limit) are a
  `compiler` range over 200 characters, more than 20 `features` (each at most 100 characters) or 20 `inherits` lines
  (each at most 300), more than 10 `libraries` (file at most 200 characters, version and lib at most 100), a list item
  that is not a string, a library condition without a `file`, a `language` other than `vyper`/`solidity`, and a
  `sameCodeAs` that is not an address (`QUERY_LIMITS` in `src/server/routes-core.ts`; the web form applies the same).
- **404** when the `sameCodeAs` example has no fetched code or source on the chains it is looked for on
  (`sameCodeChain`, else every chain of the query in order; a queued, fetching, failed or code-less row never serves
  as the example). The body says so: `{error, unfetched: true, address, chains: [the chains looked at], states:
  {"<chainId>": status of each row that exists}}`, so a client can index it on the chain it lives on
  (`POST /api/index`) and run the query again.
- **422** when the list would be **partial** (a regex scan stopped at its time budget, or a condition reported it
  could not check everything) and the body does not set `allowPartial: true`. The body has `partial: true` and the
  `reasons`. With `allowPartial`, the result has `partial: true` and the reasons in `warnings`, and the commitment
  records it. Nothing is committed on a 422.
- **503** with `Retry-After` when no regex scan slot frees up within the query's budget (other queries hold them).
- **422** / **429** from the cost limits (section 8): too many fresh valuations for one query, or for this client
  this minute; **429** when this client already has 4 queries running.
- **400** for a `block` beyond a chain's head (the message names the head).

Everything else under `/api/` is a 404 JSON. Other paths are static files from `web/` (any subfolder:
`views/`, `drawer/`, `features/`); a path without a file extension that is not a file gets `index.html` (the
app), a missing asset gets a plain 404. Dotfiles, `..`, encoded traversal and symlinks out of `web/` are refused.

Every response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy:
no-referrer`, `Cross-Origin-Resource-Policy: same-origin` and the CSP
`default-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none';
base-uri 'none'; object-src 'none'` (CSP and nosniff cannot be overridden through `ctx.send` or `ctx.stream`).

Request bodies are JSON, 256 KB max. Browser requests (they carry `Origin` or `Sec-Fetch-Site`) and cookie-signed-in
ones must say `Content-Type: application/json` (415 otherwise), which keeps cross-site form posts out; scripts may send
JSON under any Content-Type, as `curl -d '{...}'` does.

Errors are JSON `{error}`, plus the machine-readable fields an error was raised with (`httpError(status, message,
headers, details)`: plain JSON, redacted, at most 8 KB; it cannot replace `error` or `ref`), such as `partial` on a 422
or `unfetched` on a same-code 404. A 5xx the server raised on purpose (an upstream failed: 502; busy: 503) keeps its
message; an unexpected one says `Internal error (ref <id>)`, and the server log line with that ref has the details.
Messages never carry stack traces or local paths (also in `contracts.error` and job logs).

## 8. Auth, security and environment variables

The server binds `127.0.0.1` by default and needs no token there. For anything else:

- **`BLAST_API_TOKEN`**: every route except the public ones (`GET /api/health`, `GET /api/web-modules`, `/login`, `/logout`, a feature's
  `public` GET routes) needs `Authorization: Bearer <token>` or a session cookie; so does any unmatched path under
  `/api` in any letter case. Auth follows the route that will answer, never the path's spelling.
- **Signing in**: open `/login` in the browser and paste the token into the form; it is **posted** (never put in a
  URL, where proxy logs and browser history would keep it; `/login?token=` is redirected to the form and ignored).
  The server checks it (constant time) and sets `blast_session` (`HttpOnly; SameSite=Strict; Path=/`, 30 days,
  `Secure` behind an https proxy) to a random session id; only its sha256 is stored (`sessions` table), with the hash
  of the token used. `/logout` revokes the session on the server; rotating a token ends every session made with it.
  Scripts may `POST /login` with `{"token": "..."}` as JSON. Static files stay public so the app can show the
  sign-in page.
- **Guessing is throttled**: wrong bearer tokens and failed sign-ins are counted per client; after 20 in a minute,
  every token attempt from that client gets 429 with `Retry-After` (even a correct one, so the answers tell an
  attacker nothing).
- **`BLAST_ADMIN_TOKEN`**: write routes (GET routes with `write: true`, and every POST/PUT/PATCH/DELETE except
  `POST /api/query` and `POST /login`) need the admin token. It also works as an API token, and for signing in.
- **Cookie-authenticated** state-changing requests must prove they are same-origin (`Sec-Fetch-Site:
  same-origin`, or a matching `Origin`/`Referer`). Scripts should use the bearer header.
- **Cross-site requests** are refused for everyone, with or without a token, when they come with `Sec-Fetch-Site:
  cross-site` / `same-site` (or, from a browser that does not send it, a foreign `Origin`): every POST/PUT/PATCH/DELETE,
  every write route whatever its method (a GET with `write: true` spends or changes something), and every non-public
  `/api` request that is not a top-level navigation (an `<img>` or `fetch()` from another page could make a GET that
  probes a chain or stores rows; a link to an export still opens). Top-level means `Sec-Fetch-Mode: navigate` with
  `Sec-Fetch-Dest: document`: an `<iframe>`, `<embed>` or `<object>` navigates too, as often as the page likes and out
  of the user's sight. 403.
  Behind an https reverse proxy set `BLAST_TRUST_PROXY=1`, so the server knows its public origin.
- **DNS rebinding**: a loopback server, and every server without `BLAST_API_TOKEN` (a container with
  `BLAST_ALLOW_PUBLIC=1` among them: a rebinding page would otherwise get everything), answers only to loopback `Host`
  names (`localhost`, `*.localhost`, `127.x.x.x`, `[::1]`, `0.0.0.0`) plus `BLAST_ALLOWED_HOSTS`, and a non-loopback one
  also to IP addresses and its bound `HOST` (a rebinding page always uses a domain name it controls). When
  `BLAST_ALLOWED_HOSTS` is set it applies to every server.
- **Public binding**: `HOST=0.0.0.0` (or any non-loopback address) without `BLAST_API_TOKEN` refuses to start
  unless `BLAST_ALLOW_PUBLIC=1`, and refuses an API or admin token shorter than 32 characters.
- **Rate limits** (per client, in memory, sliding minute): `POST /api/query` 60, `GET /api/query/progress/<id>` 120,
  `POST /api/index` 20, `POST /api/jobs` 20, `/login` and `/logout` 20, a feature's public route 60, plus any feature
  route's `rateLimit`. 429 JSON with
  `Retry-After`. They are **on** for servers others can reach (a non-loopback address, a token, or
  `BLAST_TRUST_PROXY`) and **off** for a plain local server (loopback, no proxy, no token: one user on their own
  machine); `BLAST_RATE_LIMITS=on|off` forces them. A client is an IPv4 address or an IPv6 /64. Keys are bounded
  (the least recently seen are evicted) and expire in amortized constant time.
- **Behind a proxy**: with `BLAST_TRUST_PROXY=1` the client is the last `X-Forwarded-For` hop, so the proxy must set or
  append that header itself, and the app must be reachable only through the proxy (otherwise clients pick their own
  address).
- **Cost context**: `ctx.cost` on every request (and in conditions, enrichers and valuation adapters, the query
  caller's) says whether the caller is exempt and takes from per-client budgets (see registerRoutes). Features that
  spend shared quotas use it.
- **Query cost limits** (for every caller except a plain local server and, when `BLAST_ADMIN_TOKEN` is set, the admin):
  one query may start at most `BLAST_MAX_VALUATIONS_PER_QUERY` fresh valuations (default 2000; cached values are
  free; 422 beyond, with advice: narrow it, `value: false`, or the admin token), a client at most
  `BLAST_VALUATIONS_PER_MINUTE` (default 5000; 429), and a client at most 4 queries at once (429).
- **Regex conditions** run in a worker thread under one time budget per query (`BLAST_REGEX_BUDGET_MS`, default
  10 s), and at most `BLAST_REGEX_CONCURRENCY` scans (default 2) run at once in the process; a scan waits for a slot
  within its query's budget (503 if none frees up). When the budget runs out the worker is terminated and the list
  would be partial: 422 unless the caller sends `allowPartial: true` (CLI `--allow-partial`). Over HTTP `sourceRegex`
  is at most 300 characters and `nameRegex` 200; the CLI and `runQuery` accept up to 10000.
- **Stored results** (`commitments`) are brotli-compressed and kept under `BLAST_COMMITMENTS_MAX_MB` (default 2048):
  past it, the oldest are deleted first (never the newest, never one a replay report links to). Export the JSON of
  any list whose hash you publish.
- **Untrusted content**: contract names, sources, labels and contacts are attacker-controlled. Escape them on
  output, never execute or `eval` them, and never put them in SQL except as bound parameters.
- **Secrets** live in `.env` (loaded by `src/config.ts`). Never log them; pass error text through `redact()`.
  API tokens are added to the redaction list automatically.
- **Outbound fetches to URLs from data or users** go through `safeFetch` (`src/util/safe-fetch.ts`), which refuses
  loopback, private, link-local and cloud-metadata addresses (SSRF). A caller that means to reach a private address
  passes `allowPrivate` from a setting of its own, scoped to it (watch webhooks: `BLAST_WATCH_WEBHOOK_ALLOW_PRIVATE`).
  The process-wide `BLAST_SAFE_FETCH_ALLOW_PRIVATE=1` is honoured only under the test runner: anywhere else it would
  open every fetch (security.txt lookups for domains taken from chain data included), so a server started with it
  ignores it and says so in its start log.

| Variable | Default | Meaning |
|---|---|---|
| `HOST`, `PORT` | `127.0.0.1`, `8787` | where `serve` listens (`serve --port` overrides PORT) |
| `BLAST_API_TOKEN` | unset | token for `/api/*` (32+ random characters; required that long on a public bind) |
| `BLAST_ADMIN_TOKEN` | unset | token for write routes |
| `BLAST_ALLOW_PUBLIC` | unset | `1` allows a non-loopback bind without an API token |
| `BLAST_TRUST_PROXY` | unset | `1` trusts `X-Forwarded-For/-Proto/-Host` from one reverse proxy |
| `BLAST_ALLOWED_HOSTS` | unset | extra `Host` names a loopback server answers to (comma list) |
| `BLAST_RATE_LIMITS` | auto | `on` / `off` force rate limits (and the sign-in throttle); default: on unless a plain local server |
| `BLAST_REGEX_BUDGET_MS` | `10000` | regex time budget per query |
| `BLAST_REGEX_CONCURRENCY` | `2` | regex scans (worker threads) running at once per process (1-8) |
| `BLAST_COUNTS_EXPENSIVE_MS` | `200` | an index count (GET /api/stats, /api/chains) that took at least this long is kept a while once the index changes and counted again in a worker thread; a quicker one is counted again at once (`0`: every count but the first after a start goes to the worker). For 5 minutes after the worker fails (logged), a due count is made on the server's thread instead |
| `BLAST_MAX_VALUATIONS_PER_QUERY` | `2000` | fresh valuations one query may start (cost-limited callers) |
| `BLAST_VALUATIONS_PER_MINUTE` | `5000` | fresh valuations per client per minute (cost-limited callers) |
| `BLAST_ADAPTER_TIMEOUT_MS` | `30000` | time each valuation adapter has per chain and query |
| `BLAST_PRICE_SOURCE_TIMEOUT_MS` | `30000` | time each registered price source has per call |
| `BLAST_COMMITMENTS_MAX_MB` | `2048` | size cap of stored query results (oldest pruned first) |
| `BLAST_JOB_CONCURRENCY` | `2` | jobs running at once per process (1-8), plus one slot for scheduled jobs |
| `BLAST_FEATURES` | all | comma list of features to load, or `none` |
| `BLAST_FEATURES_DIR` | `src/features` | where features are loaded from |
| `BLAST_DB`, `BLAST_DATA_DIR` | `data/blast.sqlite` | the index database |
| `BLAST_WEB_DIR` | `web` | static directory |
| `ETHERSCAN_PRO_API_KEY`, `ETHERSCAN_API_KEYS`, `INFURA_PROJECT_IDS`, `RPC_URLS`, `RPC_URLS_<chainId>`, `BLOCKSCOUT_API_KEY` | | data sources (see `.env.example`) |
| `BLAST_PUBLIC_RPC` | `fallback` | the RPC pool's public tier (each chain's keyless public endpoints, `Chain.publicRpcs`; section 12, RPC): `fallback` only while the keyed endpoints (Infura, `RPC_URLS`, `RPC_URLS_<chainId>`) are cooling down or rate-limited, never for the pool's own pacing; `on` as their peers; `off` never (any other value is `off`). A public node's operator sees every address and block asked, and the client's IP: `off` for a private investigation, with no public node listed in `RPC_URLS` (keyed, so `off` keeps using it) |
| `BLAST_PUBLIC_RPC_AFTER_MS` | `1000` | in `fallback`: how long the best keyed endpoint's pacer may hold a post, while every keyed endpoint is rate-limited, before a public endpoint that is free sooner takes it |
| `BLAST_BLOCKSCOUT_ROUTE` | `auto` | Blockscout routing: `auto` (keyless instance first where it serves API clients, PRO as its fallback and for the rest), `pro` (PRO first), `public` (never PRO) |
| `BLAST_BLOCKSCOUT_PRO_RPS` | `4` | requests per second to `api.blockscout.com`, shared by every caller in the process (the free plan allows 5) |
| `BLAST_BLOCKSCOUT_CREDIT_RESERVE` | `20000` | PRO credits kept for interactive use: below it, `background` calls stop using PRO |
| `BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR` | `10000` | PRO credits `background` calls may spend in any hour (counted at about 20 a call; `0`: background work never uses PRO) |
| `BLAST_SOURCIFY` | on | `off` turns every Sourcify call off (fallback, discovery, lookups) |
| `BLAST_SOURCIFY_CONTACT` | unset | a contact URL or email for the User-Agent: `blast-radius/<version> (+<contact>)`. Sourcify asks every API client for one |
| `BLAST_SOURCIFY_USER_AGENT` | unset | the whole User-Agent, sent as it is (the contact is then not appended) |
| `BLAST_SOURCIFY_FALLBACK` | on | `off`: fetch never asks Sourcify for contracts Etherscan has no verified source for (tests run with it off) |
| `BLAST_SOURCIFY_URL` | `https://sourcify.dev/server` | API base; https only (http for localhost). Staging: `https://staging.sourcify.dev/server` |
| `BLAST_SOURCIFY_RPS` | `2` | Sourcify requests per second for the process (at most 5) |
| `BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY` | `2000` | `/v2/contract` requests per UTC day, shared through the database; background work stops at 90% |
| `BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY` | 10% of the cap | the part of the cap kept for interactive lookups (drawer, CLI, on-demand indexing), counted on its own; background work gets the rest |
| `BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY` | `400` | listing pages (`discover sourcify`) per UTC day, shared through the database; backfill walks may use a quarter |
| `BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS` | `7` | days before a "not verified on Sourcify" answer is asked again (verified answers are kept for good) |
| `BLAST_SOURCIFY_MAX_BYTES` | `20971520` | largest Sourcify answer read (20 MB); larger ones fail with kind `too_large` |
| `BLAST_SOURCIFY_TIMEOUT_MS` | `30000` | time one Sourcify request may take |
| `BLAST_REPLAY_SETTLE_PASSES`, `BLAST_REPLAY_SETTLE_MINUTES` | `12`, `30` | a replay runs its query again at the same block while values it waits for are incomplete (bounded adapters' gaps are not waited for) and each run completes more: at most this many runs, started within this many minutes after the first run ended |
| `BLAST_SAFE_FETCH_ALLOW_PRIVATE` | unset | `1` lifts safeFetch's private-address check for every fetch: honoured under the test runner only (a server warns and ignores it) |

Features document their own settings (`docs/features/<name>.md`). Every `BLAST_*` setting the code reads, the features'
included, also has its own entry line in `.env.example` (`# NAME=`, commented out, with its default and what it does in
the comment above): `test/env-example.test.ts` fails when one has none (a mention in another setting's comment does not
count), so a feature that adds a setting adds its line there too.

## 9. Query results and the commitment format (v3)

`runQuery(q)` returns `QueryResult` (`src/query/engine.ts`). Since the plugin architecture:

- `results[i].totalUsd`, the value at risk the list is ranked by, is `max(heldUsd, tokenUsd)`, never their sum:
  `heldUsd` is what the contract holds (native coin, the chain's major tokens, never its own token, plus valuation
  adapters' assets) and `tokenUsd` ("issued") its own supply × price when it is a priced token. A backed token holds
  what its supply claims (WETH holds the ETH behind WETH), so adding them would count the same money twice. The list's
  `totalUsd` adds up the rows (layers such as a pool, its LP token and a gauge can hold claims on the same funds;
  `distinctUsd` below leaves out what a row holds in another row's token).
  A deposit receipt ranks on what it issued: a Curve gauge holds only the LP staked in it (not a major token, so
  `heldUsd` is 0), and its receipt supply × price is that stake. In the Vyper 2023 preset at block 17,802,130 the
  MIM-3LP3CRV-f gauge (`0xd8b712d2…`, $51.75M staked) therefore ranks first and the drained CRV/ETH pool
  (`0x8301ae4f…`, $46.5M) second (`test/valuation.test.ts` pins this; `test/replay.test.ts` pins the same order in
  the `vyper-2023` replay, "all within the top 2", in the query and in the CLI). A rank is a position in what the
  index holds, so it moves while the index is being built: before the fetcher reached the gauges, the pool ranked
  first. Compare ranks only between runs over the same index.
- `results[i].extras[<enricher id>]`: whatever each enricher set (always an object, `{}` by default).
- `results[i].topAssets[j].source`: set for assets a valuation adapter added.
- `warnings: string[]`: why a list is partial (first), adapter or enricher failures, condition notes (`ctx.warn`).
- `partial: boolean`: the list may be missing matches (only returned when the caller passed `allowPartial`).
- `distinctUsd` (and `byChain[id].distinctUsd`): `totalUsd` without the value a row holds in another row's token (a
  gauge holding a listed pool's LP token, a metapool holding a listed base pool's LP): each row counts `totalUsd × (1 −
  held in listed tokens / heldUsd)`. A lower bound on the double counting (a layer no adapter reports is still counted
  twice). Not committed.
- `settled`: every value is complete. False when a valuation adapter failed, timed out or skipped addresses, a price
  source did not answer for a contract's own supply, or a balance or supply read got no answer (the RPC dropped or
  rate-limited it even after the pool asked again, or the node could not serve it; see `warnings`): the same query run
  again values those parts again and may rank them higher. Replays re-run at the same block while each run completes
  more of what they wait for (one run without progress allowed; at most `BLAST_REPLAY_SETTLE_PASSES`, default 12,
  started within `BLAST_REPLAY_SETTLE_MINUTES`, default 30, after the first run ended: under HTTP 429s a first run
  alone can take longer than that), printing each run's progress on stderr. They wait for the core's gaps and every
  adapter's except a bounded one's (`ValuationAdapter.bounded`), whose coverage the report states apart; the report
  records the first run's time (`firstRunMs`, the time to a list), every run's (`totalMs`), and why the runs stopped
  (`settleStop`). It records what the runs left for each of its two figures: `pending` (parts the runs wait for, still
  incomplete), `bounded` (per bounded adapter, the deployments it did not get to) and `valued` for the list, and
  `broadPending`, `broadBounded` and `broadValued` for the second figure (the broader signature, or the same-code
  query), so both are worded alike, on the Replays page and in the CLI summary: "not settled" while `pending` parts
  are missing, "may be higher" (bounded adapter coverage) when only a bounded adapter left deployments out. Not
  committed.
- `results[i].valueIncomplete` (added): set when the core's value of that row is incomplete this time, with why:
  `'read'` (a balance, balanceOf or totalSupply read got no answer: the value lacks it), `'price'` (a price source did
  not answer for its own supply: left out, or priced by a later source), `'cap'` (the cap of its own token, which
  DefiLlama prices, is unknown: own supply counted only up to what the contract holds, never at an uncapped DefiLlama
  price). Absent when the core value is complete; also set for queries that do not value own supply (`tokenSelf:
  false`). Such a value can only be too low: a reader comparing it (cases at open, watch, the valuation enricher's
  "unbacked" flag) treats it as unknown, not as the contract's value. Not committed.
- `unsettled` (added): the returned rows whose value is incomplete, per chain id (`{"1": ["0x…", …]}`): the core's
  value (`valueIncomplete`) or a valuation adapter's part did not answer for them this time. Rows not listed are
  complete; `{}` when every value is; always present on results of this core (an older stored result without it has
  only `settled`). A reader comparing values takes it as the core's own list: rows it does not name were complete
  (cases keeps their committed value at open, watch their parts), whether or not any row carries `valueIncomplete`.
  Not committed.
- `gaps` (added): what was left incomplete over every deployment the query valued (all chains, before `minUsd` and the
  row limit, so rows a later run could rank higher count too): `{valued, core, adapters: {<adapter id>: n}}`, `core`
  being how many have an incomplete core value and `adapters` how many each valuation adapter did not answer for. All
  zero and `{}` when settled. Replays judge their settle runs by it. Not committed.
- `unavailable` (added): per chain id, the valuation adapters that cannot run on that chain at all, as configured, with
  why (`{"8453": {"holdings": "the other tokens held on Base cannot be found: ..."}}`; `{}` when none; section 4). Their
  gaps are in `settled`, `unsettled` and `gaps` like any adapter's, but never fill in on that chain. Any other adapter
  failure is of this run only, asked again next time. Not committed.
- **Cached valuations are reused only while current**: computed under the current value rules (`VALUE_RULES` in
  `src/value/valuation.ts`, stored in `valuations.rules`; bumped whenever what a stored value means changes) with every
  price source registered now (`valuations.price_sources`). Anything else is valued again by the next query and is not
  shown as the stored value (`storedValuation(..., { stale: true })` still returns it, with `current: false`). A row
  written outside the core without these columns has neither recorded (NULL) and is taken as it is.
- **Unknown is never zero**: a value is cached only when every read behind it got an answer. An `eth_getBalance`,
  `balanceOf` or `totalSupply()` read the RPC did not answer leaves that value incomplete: it is returned for that
  query only (what was read), a warning says how many contracts it concerns (`Balance or supply reads got no answer for
  N of M contract(s) on <chain>: ...`), `settled` is false, and the next query reads it again. This is value rules 3:
  every row cached under rules 2 is valued again, since those could hold dropped reads as zero balances and supplies
  (TIME and the Vyper 2023 victims at $0 in the replays of a database valued while Infura throttled).
- **Answered reads are kept**: the reads an incomplete value did get an answer for are stored per (chain, address,
  block) in `valuation_reads` (raw chain state at a fixed block never changes), so the next pass at that block (a
  replay's re-run, watch's settle pass, the same query again) asks the RPC only for the missing ones. Each step of
  `PART_SIZE` addresses stores its answered reads, and caches its complete values that need no own-supply price, as
  soon as it finishes, so a run that is interrupted or throttled keeps what it got. A `'latest'` query counts an
  address valued in part at a recent block like a cached one when it picks the block. The rows go once the value is
  complete (prune-caches drops what is older than a week).
- **An unknown cap is not "no cap"**: when a price source with `caps()` fails, times out or skips a token DefiLlama
  prices, that token's own supply counts only up to what the contract holds (`min(supply × price, heldUsd)`), the
  value is incomplete (`'cap'`) and the warning says so (`Own-supply value left out beyond what the contract holds for
  N of M contract(s) on <chain>: cap unknown ...`).
- `blocks`: every value on a chain is taken at **one** block. For `'latest'`, cached values are reused only when
  their block is recent (its time within 6 hours; a historical value computed recently is never taken for
  `'latest'`), the block that covers the most addresses is used, and the rest are valued at that same block.

**Commitment, version 3.** Every query result is hash-committed so responders can later prove who was on the list:

```
listHash = sha256(canonicalJson({ version: 3, query, chains, blocks, generatedAt, list, partial }))
  query        the query as submitted (undefined fields dropped; registered condition fields included; never
               request options such as allowPartial)
  chains       chain ids searched, in query order
  blocks       { "<chainId>": the block every value on that chain was taken at, or null when nothing was valued }
  generatedAt  unix seconds
  list         the returned rows, ranked: [chainId, address (lowercase hex), Math.round(totalUsd)]
  partial      true when the list may be missing matches (accepted with allowPartial; reasons in warnings)
id = the first 16 hex characters of listHash
```

`canonicalJson` (`src/util/json.ts`): object keys sorted by UTF-16 code unit at every level, no whitespace, values
written as `JSON.stringify` writes them, undefined and function members dropped, undefined array items as `null`.
The hash is fixed before enrichers run. The canonical string is stored with the commitment, so anyone can re-hash
it. To recompute from a stored result:

```js
import crypto from 'node:crypto';
import { canonicalJson } from './src/util/json.ts';

const { canonical, result } = await (await fetch(`http://127.0.0.1:8787/api/commitments/${id}`)).json();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
sha(canonical) === result.commitment.listHash;            // the stored string hashes to the published hash
canonicalJson({
  version: 3,
  query: result.query,
  chains: result.chains,
  blocks: result.blocks,
  generatedAt: result.generatedAt,
  list: result.results.map((r) => [r.chainId, r.address, Math.round(r.totalUsd)]),
  partial: result.partial,
}) === canonical;                                         // and it is exactly this result's list
```

Enrichers work on frozen copies of the rows, so no extension can make a stored result disagree with its hash.
Version 2 (multi-chain, before `partial`) hashed the same object without `partial`. Version 1 (Ethereum only, before
multi-chain) hashed `JSON.stringify({ chainId: 1, query, block, generatedAt, list: [[address, usd], ...] })` in
insertion order. Stored results of every version keep working for CSV and JSON export.

**CSV export** (`GET /api/commitments/<id>.csv`, CLI `query --csv`): columns
`rank,address,name,match,role,language,compiler,value_usd,held_usd,token_usd,implementation,factory,security_contact,evidence,chain`
(the original positions; `chain` last), then one column per enricher extra (`extra_<id>` or `extra_<id>_<key>`). A
text cell that a spreadsheet would read as a formula (it starts with `=`, `+`, `-`, `@`, a tab or CR) gets a leading
`'`: names, contacts and evidence are attacker-controlled. The trailer line is
`# list_hash <hash> block <first chain's block> generated_at <ISO time> chains <ids> blocks <id:block ...> partial yes|no|unknown version <n>`.
CLI `--csv` and `--json` print warnings to stderr, so stdout stays machine-readable. The web app's "Download
selected (CSV)" writes the same header (the extras columns of the whole list), the selected rows exactly as this export
writes them, a `# selected <n> of <m> rows` line, and this trailer.

<a id="web-modules"></a>

## 10. Web modules

The browser app is plain ES modules served from `web/` under the strict CSP (section 7). There is no build step and no
framework. A feature adds **one file**, `web/features/<name>.js` (plus optional assets next to it), and never edits a
core web file: everything it adds goes through the registries in `web/lib.js`.

```
web/
  index.html            shell markup: the sidebar (brand, menu button, nav, index pill, sign-out), banners,
                        <main id="app">, drawer, toast (no inline script or style)
  app.js                boot, feature-module loader, hash router, contract drawer, nav and menu, nav badges, index pill
  lib.js                the toolkit and registries every module imports
  style.css             design tokens (light and dark), components
  views/                core views: search.js (#/search), index.js (#/index), replays.js, about.js
  drawer/contract.js    core drawer sections; drawer/highlight-worker.js finds source matches off the main thread
  features/<name>.js    feature modules, listed by GET /api/web-modules
```

### How the app loads a module

1. `index.html` preloads `lib.js` and the core modules (`views/*.js`, `drawer/contract.js`), so they download alongside
   `app.js` instead of after it (a test keeps that list equal to what `app.js` loads first).
2. `app.js` imports the core modules, which register through the same registries, and at the same time fetches
   `/api/web-modules` and imports **every listed feature module at once**, while `/api/health`, `/api/chains` and
   `/api/features` are on their way (they go in the store as `health`, `chains`, `features`). No module waits for those
   answers: a module reads the store when it renders, never while its top-level code runs.
3. Feature modules download in parallel, each with its own helpers and styles, and run as they arrive. A registration
   is attributed to the feature module its call comes from (the innermost `/features/<name>.js` or `/features/<name>/…`
   frame of the call stack), else to the core, so `feature:<name>` owns everything its own code registers. Ties in a
   registry (an equal `order`, and nav badges) sort by owner: the core first, then the feature modules in the listed
   (sorted) order, so the result never depends on which file arrived first.
4. A module that throws or fails to download is **rolled back**, and so is one still loading when the link goes quiet.
   No module fails while files keep arriving (the modules share the link, so on a slow one the last of them may need far
   more than 10 s); once nothing has arrived for 10 s, the first module in the listed order still loading fails, and one
   more after each further quiet 10 s, as when modules loaded one by one; at 10 s per module from the start, every module
   still loading fails. Rolled back: everything it registered is removed and its later registrations are refused (they
   throw inside its own code, even while another module loads); whatever still got in is removed again when its import
   settles. Its hooks go quiet too: `on()` listeners, `store.subscribe()` subscribers, `every()` timers and `listen()`
   DOM listeners that its code made are no longer called (a timer stops, a DOM listener is removed when it would run). A dismissible banner names it and the error, and the rest of the app works. The outcome of every module is
   in `store.get('modules')` and on the About page. Once every module has loaded, a registration that no feature
   module's code makes is refused (it throws).
5. Once every module has settled and the first answers are in, duplicate ids are settled (see the rules below), the nav
   is complete, nav badges start polling and the current URL is rendered, so a deep link to a feature's view
   (`#/watchlist`) works on the first page load. A page already on screen stays as it is unless the registry now lists
   another registration for its view, or none (its module was rolled back). A link followed or a shortcut used during
   startup shows its page as soon as the first answers are in and its view is registered (the core views register
   first): the page has the chain list and the features, but not what a module still loading adds later (a search
   field, a column). A contract URL, an in-page anchor or a view not registered yet waits for the end of startup; a
   contract drawer opened from a page during startup is drawn again then, with every section.

`GET /api/web-modules` lists the `.js` files directly in `web/features/` (no subfolders, dotfiles or other extensions). A
module is left out when `BLAST_FEATURES` is set and does not name it, or when the backend feature with the same name
failed to load. A module may import its own helpers from a subfolder (`./watchlist/table.js`).

### Rules for module authors

- **Register at module top level**, synchronously, the way backend features do. A registration made later (after an
  `await`, in a timer) is still attributed to your module by the call stack, but it is refused once your module failed
  or timed out, and it lands after the app has built its nav and views: register up front.
- **Import only `../lib.js`** (and your own files). `app.js`, the core views and other features' modules are not API.
- **Name ids after your feature**: `watchlist:badge`, `alerts:notify`. View ids are URL segments: lower-case letters,
  digits and `-` (`watchlist`). `contract` and the core view ids are taken. Ids are unique. An id the core holds fails
  at once. When two feature modules register the same id, both are kept until every module has settled (the
  registries list the earlier one); then, as if the modules had loaded one by one, the one earlier in the listed order
  keeps it and the other is rolled back, whichever registered first. After startup a duplicate fails at once.
- **Escape everything.** Build markup with ``html`…` `` (every interpolated value is escaped unless it is itself an
  ``html`…` `` fragment) and insert it with `setHTML(el, fragment)`. Use `raw()` only on constant markup you wrote.
  Quote every attribute. Put untrusted URLs in `href` only through `safeUrl()`, `contactHtml()` or `explorerUrl()`.
  Contract names, sources, labels, contacts, enricher `extras`, and the `query` handed to search fields (it can come
  from a share link) are all attacker-controlled.
- **No inline scripts, styles or `on…=` attributes**: the CSP blocks them. Wire events with `addEventListener`. Set
  sizes through the CSSOM (`el.style.width = '40%'`) or `data-w="40"` plus `applyWidths(el)`. For your own CSS, ship
  `web/features/<name>.css` and call `addStylesheet(new URL('./<name>.css', import.meta.url))`; the classes in
  `style.css` (`card`, `badge ok|warn|hot|info`, `ghost`, `link`, `simple`, `chip`, `hint`, `err`, `muted`, `faint`,
  `mono`, `cbadge`) are yours to use.
- **Same origin only**: call the server with `api('/api/…')`. Third-party hosts are blocked by the CSP
  (`connect-src 'self'`); fetch outside data through a backend feature instead.
- **Show the server's errors.** `api()` rejects with an `ApiError` whose message is the server's (redacted) text: a 401
  says to sign in at `/login` (or that the session expired; a generic sign-in help is the fallback), a 403 names the
  admin token a write route needs, a 429 says when to retry. `body` holds the parsed error body with its
  machine-readable fields (`partial`, `unfetched`, …). Put the message in a toast or next to the control the user
  pressed. Signing in is a form at `/login` (`SIGN_IN_URL`): never put a token in a URL.
- **Listeners on `document` or `window`** that outlive your views go through `listen(target, type, fn)`, not
  `addEventListener`: like `on()` listeners, they stop when your module is rolled back, so a key handler never does half
  of an interaction whose other half (an `on('route')` listener) went quiet. A listener on your own view's elements can
  stay a plain `addEventListener`: the element goes with the view. So can one that only closes something your module
  put on the page (a popup's focusout), so that it still closes after a rollback.
- **Polling** goes through `every(ms, fn)` (paused while the tab is hidden, never overlapping; `ms` may be a function;
  a run skipped while the tab was hidden happens as soon as it is shown), stopped in the cleanup function your view's
  `render` returns. `stop.poke()` runs it now and restarts the wait (after the interval got shorter, or after an action
  whose effect should show at once).
- **Buttons that start work stay focusable**: `setBusy(btn, true)` while it runs (class `busy` and `aria-disabled`),
  `isBusy(btn)` to ignore presses meanwhile, never `disabled` (a disabled button drops keyboard focus to the page).
  When the button or a notice goes away with the work, move focus to the control that owns it.
- Exceptions thrown by your callbacks are caught one call at a time and logged with `console.error`: a column shows a
  dash, a drawer section shows an inline error, a badge is left out. Do not rely on it; a clean console is the bar.
- **Announce sparingly.** The results are not a live region: the search view says one sentence to screen readers when
  a search finishes and after a sort or page change, and the run status announces only stage changes. Do not put
  `aria-live` on large or often-redrawn regions (a table redrawn after every action would be read in full); a `toast()`
  is one polite line.
- **The shell**: from 1100 px wide the nav is a sidebar on the left, always shown, and the page has no header. Below
  that, a top bar with the brand and a menu button sticks to the top of the page, and the menu opens over the page
  (`body.menu-open`; the page behind is `inert`). app.js keeps `--header-h` (CSS) at the top bar's height while it is
  sticky (0 beside the sidebar), and `html { scroll-padding-top }` uses it, so focus and `scrollIntoView` never land
  under it. A sticky element of your own can use the same variable.

### The toolkit (`web/lib.js`)

| Group | Exports |
|---|---|
| Markup | `html`, `raw`, `Raw`, `esc`, `setHTML(el, frag)`, `$`, `$$`, `safeUrl(u)`, `applyWidths(root)`, `addStylesheet(href)` |
| Server | `api(path, {method, body, signal, headers, onHeaders})` (JSON in and out, a text answer as a string, same-origin cookie; `onHeaders(headers)` gets a successful answer's response `Headers` before it resolves), `ApiError` (`status`, `body`), `SIGN_IN_URL` |
| Formatting | `usd`, `num`, `short`, `plural(n, one, many)`, `duration(sec)`, `relTime(unixSec)`, `dateTime(unixSec)`, `isAddr` |
| Chains | `chains()` (GET /api/chains), `chainById`, `chainName`, `chainKey`, `chainBadge(id, {long})`, `explorerUrl(chainId, address)`, `explorerName(chainId)` |
| UI | `icon(name)` (a line icon from `ICON_NAMES`, decorative), `toast(msg, {kind: 'info'\|'ok'\|'error'})`, `showBanner(id, content, {kind, dismissible, force})`, `dismissBanner(id)`, `contactHtml(contact)`, `matchBadge(kind)`, `copyText`, `copyAndToast(text, message)`, `downloadText(name, text, type)`, `csvCell(v)` (formula-safe, the server export's rule), `every(ms, fn)` (returns `stop`, with `stop.poke()`), `setBusy(btn, on)` / `isBusy(btn)` |
| Navigation | `navigate(hash)`, `replaceRoute(hash)`, `openContract(chainId, address)`, `closeDrawer()`, `reloadDrawer()`, `refreshNavBadges()`, `searchHref(query, {preset, run})` (`run: false`: load into the form only), `contractHref(chainId, address)`, `encodeQuery`, `decodeQuery` |
| State | `store.get/set/update/subscribe`, `on(event, fn)` (returns an unsubscribe function), `emit`, `listen(target, type, fn, options)` (`addEventListener` that stops with your module; returns a remove function), `guard(what, fn, fallback)` |
| Data | `codeFeatures()` (the server's `codeFeatures`, else `CODE_FEATURES`), `CODE_FEATURES`, `featureLabel(id)`, `MATCH_LABELS`, `CORE_QUERY_KEYS`, `NAV_GROUPS`, `ICON_NAMES` |

Store keys kept by the core: `chains`, `stats` (GET /api/stats, every 15 s), `features` (GET /api/features), `health`,
`result` (the QueryResult on screen), `query` (the query behind it), `selection` (selected rows), `victims` (replay
victims, `Map` of `"<chainId>:<address>"`), `contract` (the drawer's contract), `modules` (the module load report).

| Event | Payload | When |
|---|---|---|
| `result` | QueryResult | a search finished |
| `route` | `{id, rest, query, hash, el}` | a view was rendered (`el` is its container) |
| `stats` | GET /api/stats body | the index pill refreshed (every 15 s) |
| `contract` | contract detail | the drawer loaded a contract |
| `selection` | ResultRow[] | the selected result rows changed |
| `auth` | `{status, message}` | an API call needed a token this browser does not have (the shell shows the sign-in banner) |

### The registries

**`registerView({ id, title, nav?, order?, group?, icon?, render(el, params) })`**: a page at
`#/<id>[/<rest>][?query]`. `params` is `{ id, rest, query, hash }`: `rest` the decoded path segments after the id,
`query` a `URLSearchParams`. `render` may be async and may return a cleanup function (or a promise of one) that runs
when the user leaves. `nav` is `true` (the title is the nav label, the default), a label, or `false` (reachable by URL
only). `group` is the section of the nav the link goes in, one of `NAV_GROUPS`: `search` (the first, without a
heading), `investigate`, `monitor`, `data`, `more` (the default) or `help` (at the foot of the sidebar). `icon` names
the link's line icon, one of `ICON_NAMES` (`search`, `functions`, `code`, `bookmark`, `history`, `folder`, `contacts`,
`shield`, `replay`, `eye`, `bell`, `droplet`, `database`, `verified`, `terminal`, `help`, `signout`; `dot` is the
default). An unknown group or icon throws, which fails your module. `order` sorts the links within a section. Core
views: search (order 10, group search), index (20, data), replays (30, investigate), about (90, help). A URL change to the same view
with other params renders it again; to change your own URL without that (filters, tabs), call
`replaceRoute('#/<id>?…')`.

**`registerDrawerSection({ id, order?, title?, render(contract), after?(el, contract) })`**: a section of the contract
drawer. `contract` is the `GET /api/contract/<chain>/<address>` body (`chainId`, `address`, `name`, `verified`, `status`,
`fetched`, `language`, `compiler_version`, `implementation`, `implementationName`, `proxy_kind`, `features`, `files`,
`clones`, `sameSource`, `factory`, `children`, `valuation` (newest block), `valuationAt` (at the block of the search on
screen, when it has one for that chain), `security_contact`, `explorerUrl`, …). Core sections: overview 10, features 20, libraries 30,
source 90. `title` is a string or `(contract) => string`. `render` returns a fragment, `''` (the section is left out), or
a promise of either (a spinner shows meanwhile); a failure stays inside the section. `after` runs once the section is in
the page: wire its events there. Call `reloadDrawer()` after your section changed something.

**`registerResultAction({ id, label, order?, title?, enabled?(result, rows), run(result, rows) })`**: a toolbar button
over the results. `rows` are the selected `ResultRow`s in rank order (the selection survives sorting and paging; it is
cleared when filters change). `label` may be a function, re-evaluated as the selection changes; `enabled` defaults to
always. While `run`'s promise is pending the button is busy (`aria-disabled`, not `disabled`, so a dialog it opens returns
focus to it when it closes; a second click is ignored); a rejection becomes an error toast. When it settles the rows
are redrawn, so badges and columns show what the action changed, and focus that fell to the page goes back to the
button (or to "More" when the button is in the closed menu). The buttons stay on one line, in `order`: those that do not
fit go, in their order, under a "More" menu at the line's end, refitted when the line is resized or a label changes.
The two core actions on the selection show only while rows are selected. Core actions: `core:copy-addresses` (10),
`core:csv-selected` (20).

**`registerRowBadge({ id, order?, render(row) })`**: a badge after the contract name. Return
``html`<span class="badge info">watched</span>` `` or `''`. The core puts a comma only screen readers hear before each
badge, so the name and badges are read as "Vyper_contract, exploited, no contact". Core: `core:victim` (order 0, the replay's exploited
contracts).

**`registerResultColumn({ id, title, order?, render(row), sort?(a, b), className?, defaultDir? })`**: a column. Core
columns: rank 0, chain 10, contract 20, value 30, match 40, contact 50; yours default to 100 (after contact). With
`sort`, the header becomes a sort button (ties fall back to rank); `defaultDir: 'desc'` for largest-first columns.
`className` is set on the header and every cell (`num` right-aligns numbers).

**`registerSearchField({ id, order?, mode?, keys?, render(state), read(form), load(query, form), after?(el, state) })`**:
inputs in the search form, usually for a condition your backend feature registered. `mode` is `'signature'` (the Bug
signature tab, the default), `'example'` (the Same code tab) or `'both'` (below both tabs). `render(state)` runs when the
view renders, with `state = { query, chains, mode }`. `read(form)` returns the partial query to merge into the request,
`{}` when the input is empty, and is called for the fields of the active tab and `'both'`. `load(query, form)` fills your
inputs from a query: a preset, a share link, the last search. `keys` lists the query fields you own, so they are left
out of the generic "Extra conditions" JSON box (which otherwise lets users send any registered condition by hand). Your
fields are part of the query, so they are part of the share link and the commitment hash. Name inputs
`<feature>-<what>`.

**Autocomplete hook**: an input may carry `data-suggest="<features|inherits|libraries|libFiles|compiler|names>"` (and
`data-suggest-kind="whole|compiler|inherits|regex-name"`, how a picked value is inserted) to get the search-ux
autocomplete from `GET /api/search-ux/suggest` when that feature is loaded. The core search form declares it on the
compiler, code-feature, inherits, library-file and name-regex inputs; nothing changes when search-ux is not loaded.

**`registerNavBadge({ id, viewId, poll(), everyMs?, kind?, label? })`**: a counter on a nav item. `poll()` returns a
number or a short string; `null`, `0` and `''` hide it. `everyMs` is at least 3000 (default 15000); polling pauses while
the tab is hidden; `refreshNavBadges()` polls every badge now. `kind: 'hot'` makes it red. `label` (a string, or
`(value) => string`) says what the number counts ("500 targets still new in open cases"): it is the badge's tooltip and
what screen readers read instead of a bare number. Core: `core:jobs` on `index` (queued and running jobs).

### URLs

- `#/search?q=<base64url(JSON query)>[&preset=<id>]` is a share link: opening it restores the form (opening the sections
  that hold a non-default value) and runs the query. With `&run=0` (`searchHref(q, { run: false })`) it only restores
  the form, to refine a stored or saved search: nothing runs, and nothing is valued, until the run button is pressed. The search view writes it after every run (`searchHref(query)`
  builds one). A link never spends the server's Etherscan budget by itself: if its same-code example is not indexed
  yet, the user is asked first, and with several chains picked and none named, asked which chain it lives on (the
  answer becomes `sameCodeChain`). A partial list (422) is shown only when the user accepts it; `allowPartial` is a
  request option, never part of the link. A page of the app that the reasons name by its route (a condition's or
  analyzer's message saying "on the Index page (#/index, …)") gets an "Open the Index page" link next to that button:
  routes of registered views only, so a feature names a page by writing `#/<view id>` in its message.
- `#/contract/<chainId>/<address>` opens the drawer over the current view (over the search view on a fresh load).
  In-app links with that `href` and `openContract()` add one history entry, so Back, Escape, the ✕ and a click on the
  backdrop all close it and return to the view as it was. Focus is trapped in the drawer while it is open, and returns
  to what opened it (or to the page's main region). A drawer reached with Back over another view closes onto the entry
  it was opened over, which is rendered again, never overwritten.
- A link to the bare route of the view on screen (the Search nav link, the logo) replaces the history entry instead of
  adding a duplicate. A hash that is not a route (`#app`, the skip link's target) is an in-page anchor: it moves focus
  and leaves the route alone.
- Everything else is `#/<view id>[/<rest>][?query]`.

### Complete example: a watchlist

A watchlist of contracts: a page at `#/watchlist` with a nav counter, a "Watch" button for selected result rows, a
badge and a Note column on watched rows, an "Only contracts on my watchlist" search field, and a drawer section to
watch or unwatch one contract. It is a full-stack feature: two files, no core edits. The code below was run end to end
against a live server (on a copy of the index) when this section was written, with `npx tsc` clean on the server half.

The server half, `src/features/watchlist/index.ts`, owns a table, three routes, a condition and an enricher:

```ts
// src/features/watchlist/index.ts: the server half of the example feature in docs/ARCHITECTURE.md ("Web modules").
import { CANDIDATE_COLUMNS, httpError, registerCondition, registerMigration, registerResultEnricher, registerRoutes, type CandidateRow } from '../../core/registry.ts';
import { now, stmt } from '../../db/db.ts';

registerMigration({
  id: '130-watchlist-table',
  up: (db) =>
    db.exec(
      `CREATE TABLE IF NOT EXISTS watchlist (chain_id INTEGER NOT NULL, address TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
       added_at INTEGER NOT NULL, PRIMARY KEY (chain_id, address)) WITHOUT ROWID`,
    ),
});

const ADDR = /^0x[0-9a-f]{40}$/;
const watched = (chainId: number) => new Set((stmt('SELECT address FROM watchlist WHERE chain_id = ?').all(chainId) as { address: string }[]).map((r) => r.address));

registerRoutes([
  {
    method: 'GET',
    path: /^\/api\/watchlist$/,
    describe: 'Watched contracts',
    handler: (ctx) => ctx.send(200, { items: stmt('SELECT chain_id AS chainId, address, note, added_at AS addedAt FROM watchlist ORDER BY added_at DESC').all() }),
  },
  {
    method: 'POST',
    path: /^\/api\/watchlist$/,
    rateLimit: 60,
    describe: 'Watch contracts: {"items": [{"chainId": 1, "address": "0x...", "note": "..."}]}',
    handler: async (ctx) => {
      const body = await ctx.body();
      const items: unknown[] = Array.isArray(body.items) ? body.items.slice(0, 500) : [];
      let added = 0;
      for (const it of items as { chainId?: unknown; address?: unknown; note?: unknown }[]) {
        const address = typeof it?.address === 'string' ? it.address.toLowerCase() : '';
        if (!Number.isInteger(it?.chainId) || !ADDR.test(address)) throw httpError(400, 'Each item needs a chainId and a 0x address');
        const note = typeof it.note === 'string' ? it.note.slice(0, 200) : '';
        stmt('INSERT OR REPLACE INTO watchlist(chain_id, address, note, added_at) VALUES (?, ?, ?, ?)').run(it.chainId as number, address, note, now());
        added++;
      }
      ctx.send(200, { added });
    },
  },
  {
    method: 'DELETE',
    path: /^\/api\/watchlist\/(\d+)\/(0x[0-9a-fA-F]{40})$/,
    describe: 'Stop watching one contract',
    handler: (ctx) => {
      stmt('DELETE FROM watchlist WHERE chain_id = ? AND address = ?').run(Number(ctx.params[0]), ctx.params[1].toLowerCase());
      ctx.send(200, { ok: true });
    },
  },
]);

/** watchlisted: true starts a search from the watchlist, or narrows another signature to watched contracts. */
registerCondition({
  key: 'watchlisted',
  label: 'on the watchlist',
  sanitize: (b) => ({ watchlisted: b.watchlisted === true ? true : undefined }),
  active: (q) => q.watchlisted === true,
  seed: (_q, ctx) =>
    stmt(`SELECT ${CANDIDATE_COLUMNS} FROM contracts WHERE chain_id = ? AND address IN (SELECT address FROM watchlist WHERE chain_id = ?)`).all(ctx.chainId, ctx.chainId) as CandidateRow[],
  filter: (rows, _q, ctx) => {
    const on = watched(ctx.chainId);
    return rows.filter((r) => on.has(r.address));
  },
});

/** row.extras.watchlist = { note } on watched rows (the web module shows it as a badge and a column). */
registerResultEnricher({
  id: 'watchlist',
  enrich: async (rows) => {
    const get = stmt('SELECT note FROM watchlist WHERE chain_id = ? AND address = ?');
    for (const r of rows) {
      const w = get.get(r.chainId, r.address) as { note: string } | undefined;
      if (w) r.extras.watchlist = { note: w.note };
    }
  },
});
```

The browser half, `web/features/watchlist.js`, uses every registry:

```js
// web/features/watchlist.js: the browser half of the "watchlist" example feature (docs/ARCHITECTURE.md, Web modules).
// Everything is registered at module top level; the app imports this file once, at startup.
import {
  api,
  chainBadge,
  contractHref,
  html,
  on,
  registerDrawerSection,
  registerNavBadge,
  registerResultAction,
  registerResultColumn,
  registerRowBadge,
  registerSearchField,
  registerView,
  refreshNavBadges,
  relTime,
  reloadDrawer,
  setHTML,
  toast,
} from '../lib.js';

/** "<chainId>:<address>" -> { chainId, address, note, addedAt }, refreshed from GET /api/watchlist. */
let watched = new Map();
const key = (chainId, address) => `${chainId}:${String(address).toLowerCase()}`;

async function load() {
  const { items } = await api('/api/watchlist');
  watched = new Map(items.map((w) => [key(w.chainId, w.address), w]));
  return watched;
}

// A page at #/watchlist, with a nav link and a counter on it.
registerView({
  id: 'watchlist',
  title: 'Watchlist',
  nav: 'Watchlist',
  order: 40,
  group: 'monitor',
  icon: 'eye',
  render: async (el) => {
    setHTML(el, html`<h1 class="page-title">Watchlist</h1><p class="lede">Contracts you are keeping an eye on.</p><div class="wl-list"></div>`);
    await load();
    setHTML(
      el.querySelector('.wl-list'),
      watched.size
        ? html`<table class="simple">
            <thead><tr><th>Chain</th><th>Contract</th><th>Note</th><th>Added</th></tr></thead>
            <tbody>
              ${[...watched.values()].map(
                (w) => html`<tr>
                  <td>${chainBadge(w.chainId)}</td>
                  <td><a class="mono" href="${contractHref(w.chainId, w.address)}">${w.address}</a></td>
                  <td>${w.note}</td>
                  <td>${relTime(w.addedAt)}</td>
                </tr>`,
              )}
            </tbody>
          </table>`
        : html`<div class="card empty">Nothing yet. Select rows in a search and press “Watch”.</div>`,
    );
  },
});

registerNavBadge({ id: 'watchlist:count', viewId: 'watchlist', everyMs: 30_000, poll: async () => (await load()).size || null });

// A toolbar button that acts on the selected result rows.
registerResultAction({
  id: 'watchlist:add',
  order: 50,
  label: (_result, rows) => (rows.length ? `Watch ${rows.length}` : 'Watch'),
  enabled: (_result, rows) => rows.length > 0,
  run: async (_result, rows) => {
    const { added } = await api('/api/watchlist', { method: 'POST', body: { items: rows.map((r) => ({ chainId: r.chainId, address: r.address })) } });
    await load(); // the table is redrawn after run() settles, so the badges below update
    refreshNavBadges();
    toast(`Watching ${added} more contracts`, { kind: 'ok' });
  },
});

// A badge next to watched rows (row.extras.watchlist comes from the server's result enricher), and a column.
const watchedRow = (row) => row.extras?.watchlist ?? watched.get(key(row.chainId, row.address));
registerRowBadge({ id: 'watchlist:badge', render: (row) => (watchedRow(row) ? html`<span class="badge info">watched</span>` : '') });
registerResultColumn({
  id: 'watchlist:note',
  title: 'Note',
  order: 45,
  render: (row) => watchedRow(row)?.note ?? '',
  sort: (a, b) => (watchedRow(a)?.note ?? '').localeCompare(watchedRow(b)?.note ?? ''),
});

// A checkbox in the search form for the server's `watchlisted` condition.
registerSearchField({
  id: 'watchlist:only',
  order: 50,
  mode: 'both',
  keys: ['watchlisted'],
  render: () => html`<label class="check"><input type="checkbox" name="watchlist-only" /> Only contracts on my watchlist</label>`,
  read: (form) => (form.elements['watchlist-only']?.checked ? { watchlisted: true } : {}),
  load: (query, form) => {
    form.elements['watchlist-only'].checked = query.watchlisted === true;
  },
});

// A drawer section between the overview (10) and the code features (20).
registerDrawerSection({
  id: 'watchlist',
  order: 15,
  title: 'Watchlist',
  render: async (c) => {
    await load();
    const w = watched.get(key(c.chainId, c.address));
    return html`<p>${w ? html`Watched since ${relTime(w.addedAt)}${w.note ? html`: ${w.note}` : ''}.` : 'Not on your watchlist.'}</p>
      <button type="button" class="ghost" data-watch="${w ? 'remove' : 'add'}">${w ? 'Stop watching' : 'Watch this contract'}</button>`;
  },
  after: (el, c) => {
    el.querySelector('[data-watch]')?.addEventListener('click', async (e) => {
      if (e.currentTarget.dataset.watch === 'add') await api('/api/watchlist', { method: 'POST', body: { items: [{ chainId: c.chainId, address: c.address }] } });
      else await api(`/api/watchlist/${c.chainId}/${c.address}`, { method: 'DELETE' });
      reloadDrawer();
      refreshNavBadges();
    });
  },
});

// React to app events: here, a note when a search returns watched contracts.
on('result', (result) => {
  const n = result.results.filter(watchedRow).length;
  if (n) toast(`${n} watched ${n === 1 ? 'contract is' : 'contracts are'} in this list`);
});
```

To try it, put both files in place and restart `serve`; `BLAST_FEATURES=watchlist` runs it alone. Remove both files to
remove the feature: its table stays in the database, unused.

## 11. Testing

`npm test` runs `test/*.test.ts` with `node:test`, one process per file. Tests never touch the network or the
live index:

```ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const env = prepareEnv({ features: 'owners' });  // temp DB, dummy keys, no tokens; BLAST_FEATURES=owners
after(env.cleanup);
const { d } = await bootTest(env);               // loadFeatures(), then openDb() on the temp file

const engine = await import('../src/query/engine.ts'); // import src modules only after prepareEnv
test('owners enrich rows', async () => { /* ... */ });
```

- Do not import `src/` modules statically in a test file: `config.ts` reads the environment on first load.
- `prepareEnv({ featuresDir })` loads features from another folder; `test/fixtures/features/demo` registers one of
  each extension type and is a working example of every hook.
- Mock the network by replacing methods on the shared clients (`rpc(1).batch = async (reqs) => ...`,
  `etherscan(1).getSourceCode = async () => ...`) and restore them afterwards; see `test/features.test.ts`.
- Start servers with `startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, ... })` (an ephemeral port)
  and close them in `after`; see `test/http.test.ts`. A plain local server has no rate limits: pass
  `trustProxy: true` or a token (or set `BLAST_RATE_LIMITS=on`) to test them.
- Test the CLI with `runCliChild(args)` from `test/helpers.ts` (a child process with the test's environment). Never
  replace `process.stdout.write` in a test: the test runner reports through the same stdout.
- More fixtures: `test/fixtures/conditions` (conditions with and without `sanitize`), `test/fixtures/isolation`
  (feature dependencies and cross-feature imports).
- Under `node --test`, `openDb()` refuses any path inside the repo's `data/` directory.

## 12. What a feature may import

Stable for features:

| Module | Use |
|---|---|
| `src/core/registry.ts` | every register function and type (including `registerService`, `registerSchedule`, `registerHealthCheck` and its `HealthCheck`, `HealthResult`, `HealthStatus`), `httpError`, `CANDIDATE_COLUMNS`, `CORE_QUERY_KEYS`, `REQUEST_OPTION_KEYS`, `declaredFields`, the detection lists `CONDITION_HOOKS`, `CONDITION_CTX_FIELDS`, `ENRICHER_CTX_FIELDS`, `ADAPTER_CTX_FIELDS` (`priority` and `cost` included: section 4), `PRICE_SOURCE_CTX_FIELDS`, and `EXEMPT_COST`; `ValuationAdapter.bounded` (section 4); the read-only getters `valuationAdapters()` and `priceSources()` (what a value is measured with: a feature comparing values over time records them), `healthChecks()` (what the ops doctor runs) and `conditions()` (the registered query conditions: the public check refuses a signature that needs one) |
| `src/db/db.ts` | `stmt`, `tx` (nests), `openDb`, `kvGet`/`kvSet`, `getBlob`/`putBlob`, `getContract`, `enqueue`, `now`, `sha256`, `dbFile` (the database's path: a key file kept next to it), `isDbOpen` and `closeDb` (for a command with `openDb: false` that opens its own copy) |
| `src/db/migrations.ts` | `addColumnIfMissing`, `runMigrations` |
| `src/core/jobs.ts` | `startJob`, `submitJob`, `getJob`, `listJobs`, `cancelJob`, `waitForJob`, `jobEvents` |
| `src/query/engine.ts` | `runQuery(q, { allowPartial, priority, cost, matchOnly })` (`priority` and `cost` for valuation adapters, default `'background'` and exempt: section 4; `matchOnly`, off by default, returns the matches alone: no valuation, no result enricher, nothing stored, `commitment` null), `validateQuery`, `Query`/`QueryResult`/`ResultRow`/`QueryGaps` types (`QueryResult.unsettled`, `QueryResult.gaps`, `QueryResult.unavailable`, `ResultRow.valueIncomplete`: section 9), `toCsv`, `csvCell`, `readCommitment`, `coverage(chains)` (what the index holds per chain: indexed, verified, by language) |
| `src/server/routes-core.ts`, `src/query/presets.ts` | `sanitizeQuery(body)` (the very sanitizer `POST /api/query` uses: a feature storing a query takes it through the same limits), `PRESETS` |
| `src/query/regex.ts` | `scanSources`, `scanNames`: match a user's pattern in a worker under a deadline (there is no SQL `REGEXP`: it would run on the main thread with no budget) |
| `src/chains.ts` | `getChain`, `parseChain`, `parseChains`, `chainIds`, `chainLabel`, `DEFAULT_CHAIN` |
| `src/sources/etherscan.ts`, `src/sources/rpc.ts`, `src/sources/prices.ts` | shared, paced clients: `etherscan(chainId)`, `rpc(chainId)` (paced by request items, not posts; `batch` asks again for items a provider drops or rate-limits, slows down and shrinks its posts when it does, asks on another endpoint the items one could not serve (no state at that block, a node that lags behind the head, a public endpoint's refusal), and returns what is still unanswered as an error, never as an answer, never with code 3; `isRateLimited`; `rpcStats()`: see RPC below), `getPrices(chainId, ...)`, `priceReport(chainId, ...)` (prices plus the tokens a source could not answer for) |
| `src/sources/blockscout.ts` | the Blockscout client (below): `blockscoutGet(chainId, path, {params, signal, timeoutMs, priority, maxBytes})` → `{status, body, via, host, url}`, `blockscoutMetadataGet(params, opts)` (the public tag service), `blockscoutRoute(chainId, priority)` (how the chain would be reached right now, with `confirmed`, and `lasting` when it is unreachable for good as configured: synchronous, no network), `blockscoutStatus()` (routes, refusals learned, PRO rate limit, credits, the background budget, rate-limited endpoints; no secrets), `blockscoutKeySet()`, `BlockscoutError` (`kind`, `status`, `via`, `host`, `sent`, `retryInMs`, `final`), `hostParkedFor(host, path?)`, `METADATA_URL`, and for tests `io` (replace `io.fetch`) and `resetBlockscoutState({reloadCredits?})` (`reloadCredits`: read the stored credit estimate again, as a fresh process would) |
| `src/value/valuation.ts`, `src/value/tokens.ts` | `valueAt`, `valueChain` (core plus adapters, one block; `settled`; per address `incomplete` (the core's ValueGap) and `unanswered` (adapter ids); `unavailable`, the adapters that cannot run on the chain at all, with why (section 4); `opts.priority` and `opts.cost` for adapters, default `'background'` and exempt), `combine`, `storedValuation` (current rows; `{stale: true}` with `current`/`rules`), `VALUE_RULES`, `isCurrentValuation`, `blockTimestamp`, `multiCall` / `plainCalls` (many eth_calls at one block, Multicall3 with a pre-deploy fallback; each answer is the return data, `null` for a call answered with a revert or no data, `undefined` for one that got no answer: never read that as zero), `callAnswer`, `tokensFor` |
| `src/ingest/discover.ts` | for watchers: `discoverNewest(chainId, language)` (contracts verified since the last run; its own cursor, the full listing's is untouched; `addresses` are the ones it queued; a first walk counts already-indexed addresses in a row across runs, so one page per run catches up), `rescanFactory(chainId, address)` and `expandFactories({ rescan: true })` (children deployed since a factory's last scan, which records the block it reached) |
| `src/ingest/fetch.ts` | `fetchAddresses(chainId, addresses)` (index addresses now), `fetchQueued` |
| `src/config.ts`, `src/util/log.ts` | `redact`, `errText` (an error's message, never its stack, for text clients see), `addSecret` (a secret a feature holds joins the redaction list), `config`, `ROOT` (the repo root: package.json), `DATA_DIR`, `DB_PATH` (the database the app opens); `log.info/warn/error` (stderr, redacted) |
| `src/util/term.ts` | `termLine` (one terminal-safe line: C0/C1 controls, DEL, zero-width and bidi characters blanked), `termText` (the same, keeping newlines and tabs), `termJson` (JSON with those characters escaped, lossless): for every attacker-controlled string a CLI command prints |
| `src/core/features.ts` | `loadedFeatures()` (what `GET /api/features` lists: name, ok, error, dependsOn) |
| `src/util/async.ts`, `src/util/json.ts` | `fetchJson(url, {timeoutMs})` for fixed, well-known API hosts (DefiLlama; Blockscout and Sourcify have their own clients), `sleep`; `canonicalJson` (key-order-free JSON, the commitment's); URLs from data or users go through `src/util/safe-fetch.ts` (`safeFetch`, `SafeFetchError`, `isPublicIp`; option `truncate`: an answer longer than `maxBytes` is cut there, with its status and `truncated: true`, instead of failing with `too-large`) |
| `src/sources/sourcify.ts` | the shared Sourcify client: `sourcifyContract`, `cachedSourcifyContract`, `sourcifyCheckedAt` and `cachedSourcifyAllChains` (database only), `sourcifyAllChains`, `sourcifyList` / `sourcifyListPage`, `sourcifyStatus`, `sourcifyCheck` (the health check the ops doctor shows), `sourcifyBlocked` / `sourcifyListBlocked`, `sourcifyEnabled`, `sourcifySupports`, `sourcifyRepoUrl`, `SourcifyError`; `sourcifyVerifySimilar` / `sourcifyVerification` only from an explicit admin action (see [Sourcify](#13-sourcify)) |
| `src/ingest/sourcify.ts` | for watchers: `discoverSourcifyNewest(chainId, language, opts)` (the call shape and result of `discoverNewest`, `addresses` included, plus `stopped`; the language is ignored, so call it once per chain; see section 13 for its budget), `discoverSourcify(chainId, {pages, mode})`; for status pages: `sourcifyDiscoveryState(chainId)` (discovery's cursors), `pendingSourcifyCount(chainId?)` (contracts waiting for a Sourcify check) |

Use the shared clients rather than your own HTTP calls to Etherscan, RPC, Blockscout or Sourcify: rate limits belong to keys, and
the pools pace every caller in the process. Anything else in `src/` is internal and may change.

**RPC.** Every JSON-RPC request in the process goes through `src/sources/rpc.ts`: one pool per chain, `rpc(chainId)`.

- Tiers: keyed endpoints are every Infura project id and every URL in `RPC_URLS` (Ethereum) and `RPC_URLS_<chainId>`.
  The user chose them, and they may be private nodes, so a URL listed there is keyed even when it is also a public
  default (the doctor's `env` check warns about such a URL). Public endpoints are each chain's keyless defaults
  (`Chain.publicRpcs`: `{url, archive, historyFrom?, maxBatch, maxBody?}`, checked 2026-11-26, see the comment in
  `src/chains.ts`), used per `BLAST_PUBLIC_RPC`. `fallback` (the default) sends a public endpoint a post only while the
  keyed providers are refusing work, never because of the pool's own pacing: every keyed endpoint is cooling down after
  a failure (`cooling`), or every one was rate-limited lately (dropped or rate-limited items, or answered HTTP 429, in
  the last 30 s) and the soonest would hold the post longer than `BLAST_PUBLIC_RPC_AFTER_MS` while a public one is free
  sooner (`busy`). Items a keyed endpoint dropped or rate-limited are asked again on a keyed endpoint that was not
  rate-limited lately, and on a public one when every keyed one was, or once keyed endpoints dropped them twice (a
  spent quota; `reask`). `on` makes them peers of the keyed ones, `off` never uses them. A chain with no keyed
  endpoint uses its public ones for everything (`only`; with `off` it has no RPC).
- Privacy and fair use: a public node's operator sees every address and block asked, the client's IP address and the
  timing, so the contracts under investigation are visible to it. With healthy keyed endpoints `fallback` sends it
  nothing; on a day the keyed providers throttle heavily a large share of reads can go public. Run a private
  investigation with `BLAST_PUBLIC_RPC=off` and no public node in `RPC_URLS` or `RPC_URLS_<chainId>`: those are keyed,
  so `off` keeps sending to them, and their operators are third parties too. Requests carry no identifying header (no
  key, no contact: Node's default `User-Agent: node`). A public endpoint is paced at 5 request items a second at
  first, up to 25, with one pacer per provider across chains, takes one post at a time while another endpoint is free,
  and gives up on a post after 10 s. One that fails cools down: 15 s after a 429, 5 s after a 5xx or a network error,
  30 s after a timeout, 60 s after a refusal, doubling with each failure in a row up to 10 minutes. So none is retried
  in a tight loop.
- Failures: while a pool has keyed endpoints, a public endpoint's failure is not theirs. The items avoid that endpoint
  for the rest of the call, go to the keyed endpoints first, and the failure does not count against the retries, so
  `batch()` and `call()` throw only when the keyed endpoints failed too.
- History: a state read (`eth_getBalance`, `eth_getCode`, `eth_getStorageAt`, `eth_call`, ...) at a block more than
  128 below the highest head the pool has seen (any numbered block before it has seen one) goes only to keyed endpoints
  and to public ones marked `archive` (from their `historyFrom` on). `latest`, `pending`, `safe` and `finalized` are
  not history. An answer saying the node lacks the state (`missing trie node`, `historical state ... is not
  available`, `... is pruned`, `Unknown state`, `no state found for block`, `Archive requests require ...`, `header not
  found` for a block that exists) is not an answer: the item is asked on another endpoint, and the one that said it is
  taken to lack the state of that block and older ones for a while (2 minutes for a keyed endpoint, 30 for a public
  one). A revert stays an answer, whatever its reason says. An item no endpoint can serve comes back with that error as
  code -32002, never 3: tenderly sends "missing trie node" with code 3, which `callAnswer` and the controls probe read
  as a revert. "header not found" (or a null block) for a block past the head is a keyed endpoint's answer; a public
  endpoint's is asked once more elsewhere, at no cost to it.
- Lag: a public node may run behind the head, or be stuck, and its answers about `latest` would be stale (an
  `eth_getCode` of `0x` for a contract deployed after its head). So a state read at `latest` sent to a public endpoint
  is pinned to the pool's head minus 2 (the head asked again when older than 10 s), and a node that lags answers
  "header not found" instead. That, or a null for a block lookup (`eth_getBlockByNumber`) at a block the pool knows
  exists, sends the item to another endpoint, and a public endpoint that lags, or reports a head more than 128 blocks
  behind, gets only reads at old blocks for 20 s; such a post does not raise its rate. `block()` reports `notFound`
  only for a block no endpoint has.
- Limits: each endpoint has a largest post in items (`maxBatch`) and in bytes (`maxBody`), from the defaults or learned.
  A batch refused for its size (an HTTP 413, one error naming a limit: "Max batch size is 5", "Batch of more than 3
  requests", "batches over 10 items", "Too many requests in a batch. Max allowed: N", "The batch request was too large"
  with the limit in its `data`; or every answer of a list refused that way, as drpc does with HTTP 400) teaches
  `maxBatch` (the limit it names; with no number, half the post). A public endpoint's 403 page to a body larger than
  any it answered, or a 413 to a single request, teaches `maxBody` (half the body, not below what it answered or 1 KB):
  nodies refuses bodies over about 5 KB with an HTML 403, a Multicall3 call as much as a batch, so its defaults carry
  `maxBody` and such a call never goes there. `batch()` never sends an endpoint more. A cap of 1 means single requests,
  never an array. A refused post is sent again in smaller ones, or elsewhere, and never comes back as answers. Only a
  whole refusal teaches a limit (one item's error never does, and a revert is never a refusal), and a learned limit
  holds for 30 minutes, then the defaults again.
- Errors: a keyed endpoint's other errors are answers, as before. A public endpoint's error that is neither about the
  request (a revert or another EVM failure) nor one of the above ("no longer available", a plan's usage limit) is asked
  on another endpoint, and a public endpoint that answered a whole post that way cools down.
- Status: `rpcStats()` lists per endpoint its `tier`, `calls`, `items` and `ratePerSec`; `archive` (the defaults',
  `null` for a keyed endpoint, which is taken to keep history, and `false` while a learned lack stands, with
  `noStateTo` and `noStateForMs`); `historyFrom`; `maxBatch` and `maxBatchLearned`; `maxBody` and `maxBodyLearned` (when
  it has one); `coolingMs` and `cooldowns`; `rateLimitedMs` (a keyed endpoint rate-limited lately); `laggingMs` (a
  public endpoint seen lagging); and for a public endpoint `why`: its items by reason (`cooling`, `busy`, `reask`,
  `only`, `peer`). The doctor's `rpc:<chain>` check says how many request items went to public endpoints.

**Blockscout.** Every Blockscout request in the process goes through `src/sources/blockscout.ts`; a feature never builds
a Blockscout URL or reads `config.blockscoutKey`.

- Hosts: each chain's keyless public instance (`Chain.blockscout`; Ethereum's `eth.blockscout.com` and OP Mainnet's
  `explorer.optimism.io` serve API clients, Arbitrum's, Base's and Polygon's answer with a Cloudflare challenge and are
  never asked), and the PRO API `https://api.blockscout.com/<chainId>/<path>` (the same `/api/v2/...` and
  Etherscan-compatible `/api` paths). The key goes only in an `Authorization: Bearer` header, only to
  `api.blockscout.com`; no redirect is followed, from any host (PRO, a public instance, the tag service): an answer
  always comes from the host asked, and a 3xx moves the request on to the next hop; the key is never in a URL, an
  error, a log line, a stored row or a response.
- Limits: a public instance limits each endpoint on its own, per IP (2026-11-26: the `/api/v2` lookups and listings
  share 180 requests a minute, `/api/v2/stats` has 10 a second, `/api` 10 an hour); PRO limits the whole key (5 a
  second on the free plan). The client keeps its parks and holds per endpoint (one path of a public instance, all of
  PRO): a 429 parks the endpoint until its reset (at most 15 minutes); a spent window (`x-ratelimit-remaining` 0) holds
  it until the reset; a nearly spent one (at most 5% of `x-ratelimit-limit` left) holds background requests only.
- Routing (`BLAST_BLOCKSCOUT_ROUTE`): `auto` asks the public instance first where it serves API clients, with PRO as the
  fallback; chains whose public instance challenges go straight to PRO. `pro` is PRO first, `public` never PRO, and
  without a key there is only the public instance. A request moves on to the next hop on a challenge, a 5xx, a network
  failure, or no answer within its share of the deadline (half of what is left, at most 10 s, while another hop could
  answer). A rate limit moves it on only from PRO to a public instance, or for an `interactive` call that a 429, a
  spent window or the client's own queue would hold more than 2 s: `background` calls never move to PRO because of a
  rate limit, they wait for the public endpoint up to their deadline or fail with kind `rate`. An answer larger than
  the caller accepts is final (`final`, status 413). The client remembers: a challenge skips that public host for 30
  minutes; edge failures repeated within 30 s (3 network errors, or 3 time-outs, 502/503/504/52x on two endpoints or
  more) skip it for a minute, while a single failure, or one endpoint's 500, only moves that request on; PRO's plan
  refusal for a chain (HTTP 402 "requires one of the following plans") skips PRO for that chain for 6 hours; a refused
  key turns PRO off for 10 minutes. Routing follows these answers, so a key on a plan that includes Base and Polygon
  works there without a change (`Chain.blockscoutPlans` only words messages, and `blockscoutRoute().confirmed` is false
  on those chains until PRO has answered for them in this process).
- Pacing: one pacer per host for every caller (`api.blockscout.com` at `BLAST_BLOCKSCOUT_PRO_RPS`, a public instance at
  3/s, the tag service at 2/s).
- Priority: `interactive` is what a person waits on (a query, the contacts drawer, a CLI command, the doctor);
  `background` (the default, so a caller that does not say leaves the reserve alone) is jobs, schedules, services,
  automatic lookups and CLI discovery walks without `--pages` or over 20 pages (a full listing can be tens of thousands
  of pages). The client keeps the latest `x-credits-remaining` (approximate; stale after an hour or on a new UTC day),
  also in the database (kv `blockscout:credits`, written at most every 15 s and whenever it crosses the reserve), and a
  process with no estimate of its own takes a current one from there at its first need, so a fresh CLI run or server
  start does not spend a background PRO call below the reserve to learn it again; with none current anywhere, one
  background call goes through and brings it. Background calls do not use PRO below `BLAST_BLOCKSCOUT_CREDIT_RESERVE`
  or once they spent `BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR` in the last hour (the public instance serves them if
  the chain has one, else kind `credits`); interactive calls go on until the credits are used up. Plan refusals (402s)
  are not kept across processes: each process learns them again (they cost no credits).
- Hints: on a chain Blockscout will not list (a plan refusal, a challenge, no key), the CLI, the ingest log and the
  Index page point to Sourcify's keyless listing (`discover sourcify --chain <c>`, `ingest --source sourcify`) where
  Sourcify serves the chain, and to queueing known addresses (`discover addresses`) otherwise.
- Errors: `BlockscoutError.kind` is `plan | key | challenge | rate | credits | http | network | timeout | aborted`, with
  a message for people (the API's own text cleaned, truncated and redacted) and, for `rate`, `retryInMs`. When no hop
  answers, an outage met on one hop (5xx, network, time-out) is the error, not the refusal of a hop never asked.
  Answers that are not refusals (2xx, a 404 for an unknown address) are returned for the caller to read. Explanations
  and availability checks call `blockscoutRoute()`, which never sends a request (one endpoint's park is not in it;
  `blockscoutStatus().endpoints` has those). Its `lasting` tells "never, as configured" from "not right now": true when
  no hop is configured at all (no key, and the public instance challenges API clients; or `BLAST_BLOCKSCOUT_ROUTE=public`
  on such a chain) or PRO, every hop configured, refused the chain for the key's plan; the same for every priority.
  Everything else passes by itself (a park, a failing host, a learned challenge, a refused key, used-up credits, the
  credit reserve, the background budget), so a caller must not take it for "cannot run here" (the holdings adapter's
  `unavailable`, section 4).

## 13. Sourcify

[Sourcify](https://docs.sourcify.dev/docs/api/) is an open, keyless source-verification service that serves every
chain in the registry (`sourcify: true` in `src/chains.ts`). The core uses its v2 API (v1 is deprecated and never
called) for a source fallback, for discovery, and for lookups features make. Every call goes through one client,
`src/sources/sourcify.ts`; nothing else in Blast Radius talks to Sourcify's API.

### Fair use, enforced by the client

Sourcify's rules for API clients, and how the client keeps them for every caller in the process:

| Sourcify's rule | What the client does |
|---|---|
| The API serves single contracts; it is not for bulk downloads, do not crawl it | Lookups are per contract, under a daily cap; listing pages are budgeted per run (5, at most 50) and per day across runs (`BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY`, default 400; backfill walks a quarter of it at most), so looping `discover sourcify --backfill` cannot walk a whole listing. For many contracts or the full dataset use the [Parquet export](https://docs.sourcify.dev/docs/repository/download-dataset/) (about 140 GB, updated daily) or BigQuery: a refused listing page says so. Blast Radius does not build that bulk path |
| Request only the fields you need; never `fields=all` or `stdJsonInput` in loops | `SOURCIFY_FIELDS` (`sources`, `abi`, `compilation`, `deployment`, `proxyResolution`, `signatures`) is the whole list: anything else is refused before a request, and no call asks for `all`, `metadata`, `stdJsonInput`, `stdJsonOutput`, storage layouts or bytecode details |
| Store responses; do not fetch the same contract again | Every answer is stored in `sourcify_contracts` (migration 015). A verified answer is permanent: a later call that needs more fields fetches only the missing ones, and one with the fields held makes no request. A 404 is asked again only after `BLAST_SOURCIFY_NOT_FOUND_TTL_DAYS` (default 7), since a contract may be verified later. Two callers asking for one contract at once share one request |
| Send a descriptive User-Agent with a contact | `blast-radius/<version> (+<BLAST_SOURCIFY_CONTACT>)`. Set the contact (a URL or an email) on any instance that calls Sourcify regularly; `sourcifyStatus().contactSet` says whether one is set. `BLAST_SOURCIFY_USER_AGENT` replaces the whole header |
| On 429 or 5xx: stop and wait; back off exponentially; honor Retry-After | One pacer for the process (`BLAST_SOURCIFY_RPS`, default 2/s, at most 5) on the monotonic clock, interactive callers ahead of background ones; a caller's turn is given when the pacer lets it go, so a caller that gives up frees it. After a 429, a 5xx or a network failure every caller waits, also those already queued, and every other process on the database too (the hold and an open breaker are kept in kv `sourcify:pause`, read once per call): Retry-After when Sourcify sent one, else a backoff that doubles with each failure in a row. The pace itself is per process (a server and a CLI fetch on one database can together send twice `BLAST_SOURCIFY_RPS`), so run Sourcify-heavy work from one process at a time. The call itself is retried up to 3 times (429, 5xx and network errors only; any other 4xx is not retried), with exponential backoff and jitter and never sooner than Retry-After. A Retry-After over 30 s is not waited out inside a call. Five failures in a row, or such a Retry-After, open a breaker that stops every call (60 s, doubling while failures continue, up to 15 min; at least Retry-After), with its reason in `sourcifyStatus()` (it names no contract) |
| Do not use `/v2/verify/etherscan` to import many contracts | Never called |

On top of that, a daily cap: `BLAST_SOURCIFY_MAX_LOOKUPS_PER_DAY` (default 2000) `/v2/contract` requests per UTC day,
counted in the database so every process on it shares the budget. It is split, and each part is counted on its own:
interactive lookups (the drawer, the CLI, on-demand indexing) have their allowance (`BLAST_SOURCIFY_MAX_INTERACTIVE_PER_DAY`,
default 10%), background work (the fetch fallback) the rest, so neither can use up the other's (kind `cap`; the message
says it is this install's budget, not a limit Sourcify set). A request that never reached Sourcify (the connection
failed) is not counted. A spent budget refuses at once, without a turn at the pacer. An answer over
`BLAST_SOURCIFY_MAX_BYTES` (20 MB) is dropped (kind `too_large`; those fields are not asked for again for a day).
Requests time out after `BLAST_SOURCIFY_TIMEOUT_MS` (30 s) and honor the caller's `AbortSignal`. Redirects are never
followed: a 3xx is an error (kind `http`), so no request, and no verify POST with its body, goes anywhere but the
configured base URL. `BLAST_SOURCIFY=off` turns every call off (kind `disabled`). Messages are user-facing and
secret-free.

### The client (`src/sources/sourcify.ts`)

- `sourcifyContract(chainId, address, fields, {signal?, priority?, refresh?})`: one contract with the fields asked for,
  or `null` when Sourcify has not verified it (a 404, cached). `priority` is `'background'` (default) or
  `'interactive'` (its own allowance of the cap); `refresh` asks again even for a stored answer. Cache first: when
  the cache holds every field asked for (or a 404 within its TTL), the answer comes from the database with no request
  and nothing counted, also while `BLAST_SOURCIFY=off`, the breaker is open or the cap is used up; only a call that
  needs a request fails with `disabled`, `rate`, `unavailable` or `cap`. When Sourcify answers with a different
  verification than the cache held (a new `matchId`), the fields held for the old one are dropped and asked for in a
  second request, so the answer has every field asked for. A field Sourcify answered with nothing usable (missing,
  null, or its proxy-resolution error) is held for a day and then asked for again; a stored column that does not parse
  is asked for again at once. A proxy resolution Sourcify could not make is absent from the answer: unknown, never
  "not a proxy".
- `cachedSourcifyContract(chainId, address)`: synchronous, database only, never a network call (for badges, enrichers,
  explain, doctor): the match levels, `matchId`, `verifiedAt`, `fetchedAt`, the fields held, the deployment and the
  compilation summary; `'not_found'` for a 404 within the TTL; `null` when nothing is known.
  `sourcifyCheckedAt(chainId, address)` says when Sourcify last answered (a verified answer, or a 404 within its TTL;
  unix seconds), so a page can say "not verified, checked 3 days ago".
- `sourcifyAllChains(address)`: every chain the address is verified on (Sourcify's whole list), cached about a day.
  A registry chain the answer does not list is recorded as "not verified" there (like a 404; a row holding a verified
  answer is left alone), so the per-chain lookup that usually follows costs no request.
  `cachedSourcifyAllChains(address)` returns that cached answer, database only (null when none is cached or it is over
  a day old): a caller can tell whether a request would be needed, and show it while Sourcify is turned off.
- `sourcifyListPage(chainId, {sort?, limit?, afterMatchId?, purpose?})`: one page (1-200) of a chain's verified
  contracts, newest first by default; with `desc`, `afterMatchId` returns older ones. The page is checked, not
  trusted: at most `limit` entries are read, each `matchId` must move away from the cursor and past the entry before
  it, an address repeated on the page counts once (what is left out is logged). It returns `{results, raw, lastMatchId,
  dropped}`: `raw` is how many entries Sourcify sent (0 is the end of the listing), `lastMatchId` where the next page
  starts (also when the last entry itself was left out). `purpose` (`newest` | `backfill`) picks the listing budget.
  `sourcifyList(...)` returns the entries alone.
- `sourcifyStatus()`: `{enabled, baseUrl, userAgent, contactSet, rps, breaker {open, until, reason}, today {lookups, cap,
  background, backgroundCap, interactive, interactiveCap, listPages, listCap, listBackfill, listBackfillCap}, lastError,
  problem}`; `sourcifyBlocked(priority)` and `sourcifyListBlocked(purpose)` say why a lookup or a listing page would be
  refused right now (or null); `sourcifyEnabled()`, `sourcifySupports(chainId)`, `sourcifyRepoUrl(chainId, address)`.
- `sourcifyCheck(status?)`: the health check from that state alone, never a request (`{status, detail, data}`): skip when
  turned off, fail for an unusable `BLAST_SOURCIFY_URL`, warn while the breaker pauses calls, when the cap, its
  background part or its interactive allowance is used up, when the listing budget is used up, or when the User-Agent
  names no contact. The ops doctor shows it as `sourcify`, and the sourcify feature's `GET /api/sourcify/status` adds
  its verify-similar state to it.
- `sourcifyVerifySimilar(chainId, address)` and `sourcifyVerification(verificationId)`: ask Sourcify to verify an
  unverified contract by similarity (candidates share the first 75 bytes of runtime code; shorter code, such as a
  45-byte EIP-1167 clone, is refused with 400 `bytecode_too_short_for_similarity`), then follow the job. These **write
  to Sourcify's public database**: only an explicit admin action may call them, one attempt, never retried. A job that
  verified a contract updates the cache.
- Errors are `SourcifyError {kind, status, retryAfterMs, code}`. `kind` is `disabled`, `unsupported`, `bad_request`,
  `rate`, `unavailable`, `network`, `too_large`, `cap` or `http`; `status` is Sourcify's HTTP status when it answered
  (400, 404, 409, 429, 5xx) and `null` when nothing reached it (turned off, the cap, an open breaker, a network error);
  `code` is Sourcify's `customCode` (`already_verified`, `similarity_recently_failed`, ...); `retryAfterMs` is set
  when the wait is known (and then `headers` carries Retry-After for the HTTP server).
- Table `sourcify_contracts` (chain_id, address): `status` (`verified` | `not_found` | `error`), `match`,
  `creation_match`, `runtime_match`, `match_id`, `verified_at`, `fields` (JSON list of the fields held), `compilation`,
  `deployment`, `proxy` (JSON), `sources` (JSON path to blob hash: files are stored once, in `blobs`, and the same blobs
  serve the contract's `files` rows when the fallback stores it), `abi_hash`, `signatures_hash`, `fetched_at`.
  Listings and all-chains answers record match levels there too (no fields), so badges know about discovered contracts.

### The source fallback (`src/ingest/fetch.ts`, `src/ingest/sourcify.ts`)

- When Etherscan answers "not verified" for a contract that is not a clone, or fails for it, fetch asks Sourcify once
  (cached) for `sources, compilation, deployment, proxyResolution` (no `abi`: the core keeps no ABIs). A verified answer
  is turned into Etherscan's shape (`toEtherscanSource`: standard-JSON sources with every file under the path Sourcify
  has it, `<unknown>` included, as Etherscan serves those verifications; the compiler as Etherscan writes it,
  `v0.8.12+commit...` or `vyper:0.4.3` without a build suffix; optimizer, runs and EVM version from the settings) and
  stored by the same code as an Etherscan answer: language `solidity` | `vyper`, the normalized compiler version, the
  name (none for Sourcify's `<unknown>`), files and blobs, library detection, features, code and source analyzers.
  `sources_hash` stays byte-exact (exports call equal values "identical source"), and the two services rarely serve
  the same bytes: Etherscan keeps web-form verifications with CRLF line endings (6,183 of 7,019 verified Vyper rows hold
  a CRLF file) and stores a plain-text one as `<Name>.sol`, while Sourcify serves the same files with LF under the path
  they were verified with. So matching uses `contracts.source_fingerprint` (migration 021,
  `src/analyze/source.ts` `sourceFingerprint`): every file's text with LF line endings, no trailing whitespace on any
  line, without a leading explorer header ("Submitted for verification at Etherscan.io on ..."), trimmed, hashed with
  its path; a single-file source by its text alone. Query-by-example matches on it (evidence "the same verified source
  as ... (up to line endings and file names)") and the drawer's same-source count includes it; a source regex still
  scans each byte-exact source set (a pattern can tell CRLF from LF). Twins whose files sit
  under other paths in a multi-file source, or differ in content (NatSpec stripped, another compiler build), still
  match only on `code_hash`. `contracts.source_origin` is
  `sourcify` and `source_match` the match level (`exact_match` | `match`); Etherscan-sourced rows say `etherscan`. A
  proxy Sourcify resolves to exactly one implementation gets `proxy_kind = 'sourcify'` (Etherscan's hint is
  `etherscan`) and the implementation is queued.
- An Etherscan failure is not "Etherscan has no source": a contract stored from Sourcify because Etherscan failed for
  it, or because Etherscan could not be asked on its chain at all (no configured key's plan covers it), has
  `contracts.source_check = 'etherscan-error'`, `fetch --retry-errors` puts it back in the queue so Etherscan is asked
  again (once a key's plan covers the chain), and the drawer, the badge and the fetch log say "Etherscan could not be
  asked". A contract that already holds
  Etherscan's verified source is never replaced from Sourcify when Etherscan fails on a re-fetch (it is marked
  `error`, as before).
- Clones (EIP-1167, factory-made proxies) stay clones, with no Sourcify call; an address with no code is not asked either.
  When the code read fails (the RPC batch, or one item of it), what runs there is unknown: Sourcify is asked only when
  its cache already lists the contract as verified (a listing said so), and a contract Etherscan has no source for is
  stored as `error` (`fetch --retry-errors` fetches it again), never as `nocode`. A verified contract (from either
  service) is stored with its code unknown (`code_size` NULL, never 0 bytes, and no code analyzers run on it), and
  every fetch run first reads the code of up to 500 such contracts again (`codeRecheck`, within `--limit`: RPC only,
  no Etherscan call, proxies resolved, analyzers run).
- When Etherscan cannot serve a chain at all (no configured key's plan covers it, or it does not serve the chain),
  Sourcify becomes that chain's primary source for the run: the rest of the batch goes to Sourcify, then fetch walks
  the chain's whole queue once in address order (each row visited once; a row answered 404 within the TTL costs no
  RPC and no request). Contracts Sourcify has verified are stored; clones are stored as clones; the rest stay queued
  for Etherscan, as before. Every call is paced and under the daily cap (background), and the walk stops when the cap
  or the breaker stops it.
- A contract whose Sourcify check could not run (the background budget, the breaker, a network error, an answer
  without its files) is stored with Etherscan's answer and `contracts.source_check = 'sourcify-pending'`; so is every
  contract stored `unverified` before the fallback existed (migration 018). Each fetch
  run first asks Sourcify about up to 200 of those (`RECHECK_PER_RUN`, the ones Sourcify's cache lists as verified
  first, within `--limit` and the budget): a verified one is stored from Sourcify (its code read again, Etherscan not
  asked again), a "not verified" one keeps Etherscan's answer and loses the mark. `--limit` counts every contract asked
  about, stored or not. `POST /api/index` (via `on-demand`) uses the interactive allowance; the fetch queue uses the
  background part. `BLAST_SOURCIFY_FALLBACK=off` turns the fallback off (tests run with it off unless they turn it on).

### Discovery (`discover sourcify`, job `discover-sourcify`)

- `blast-radius discover sourcify [--chain C] [--pages N] [--backfill]` (job `discover-sourcify {chainId, pages?,
  backfill?}`) queues contracts from `GET /v2/contracts/<chainId>`, with `discovered_via` `sourcify`. Sourcify cannot
  filter by language: fetch learns it from the source (Etherscan first, Sourcify when Etherscan has none).
- Budgeted: 5 pages of 200 per run by default, at most 50, and the client's daily listing budget across runs
  (`BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY`, default 400; backfill a quarter of it). The stream is large (on Base,
  several verifications a second at times), so run newest often rather than backfilling far: **full backfills belong
  to Sourcify's Parquet export**, not to the API. A walk the budget, the breaker or the network stops keeps what it
  walked, saves its cursor and says why (`stopped`); one refused before its first page fails with the client's error.
- Pages are followed by the last `matchId` Sourcify sent, so an entry left out of a page still moves the walk on, and
  only an empty page is the end of the listing (a page shorter than asked for is not: a server may cap its pages).
- Newest (default): from the head of the listing down to the highest `matchId` an earlier walk covered (cursor
  `sourcify-newest:<chain>`, JSON `{mark, resume?}`). A walk cut short by its page budget saves where it stopped and
  continues there next run; the mark moves only once a walk has caught up, so nothing verified between runs is
  skipped. The first run sets the mark to the highest `matchId` it saw and the backfill cursor to the lowest.
- Backfill (`--backfill`): older contracts, below the lowest `matchId` seen (cursor `sourcify-backfill:<chain>`, a
  `matchId` string, or `"done"` at the end of the listing).
- A newest walk that finds the head of the listing below its mark (a mark no walk can have reached, from an answer
  that could not be right) starts over from the head as a first run would; known addresses are not queued twice.
- From the ingest job: `ingest {chainId, source: 'sourcify', pages?}` (CLI `ingest --chain base --source sourcify`, the
  Index page's Source choice) runs a newest walk as its discovery step, then fetches and follows factories as with
  Blockscout. The Index page offers it where Blockscout cannot list a chain (or its key's plan is not confirmed there)
  and Sourcify serves it.
- For incremental callers (watchers): `discoverSourcifyNewest(chainId, language, {maxPages, signal, onProgress})` has
  the call shape and result of `discoverNewest` (`{pages, added, caughtUp, aborted, addresses}`, `addresses` being the
  ones it queued), plus `stopped` (why the walk stopped early: the daily listing budget, the breaker, the network; the
  next call continues there). A walk refused before its first page throws the client's `SourcifyError`;
  `sourcifyListBlocked('newest')` tells a scheduled caller beforehand. The language is ignored, so call it once per
  chain, not once per language. Every page counts against the daily listing budget `discover sourcify` shares
  (`BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY`, default 400): a watcher on five chains every 10 minutes would read 720 pages
  a day with one page a run, so cap the pages per run and run the Sourcify path at most every 30 minutes or so. Queued
  rows carry `discovered_via` `sourcify`. The core registers no discovery schedule.
