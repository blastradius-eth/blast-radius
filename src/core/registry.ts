/**
 * Extension registry: the one place feature modules plug into the core.
 *
 * A feature is a folder src/features/<name>/ whose index.ts calls the register functions below at module top level
 * (see src/core/features.ts for loading and docs/ARCHITECTURE.md for the guide). The core reads the registries:
 *   routes / middlewares   src/server/server.ts (HTTP dispatch)
 *   commands               src/cli.ts (CLI dispatch and --help)
 *   conditions             src/query/engine.ts (validateQuery, runQuery) and the HTTP query sanitizer
 *   valuationAdapters      src/query/engine.ts (merged into held value)
 *   resultEnrichers        src/query/engine.ts (row.extras[id] on returned rows)
 *   codeAnalyzers          src/ingest/fetch.ts store(), for every address whose code was fetched
 *   sourceAnalyzers        src/ingest/fetch.ts store(), after verified source is stored
 *   migrations             src/db/migrations.ts (applied by openDb, in id order)
 *   jobs                   src/core/jobs.ts (background job runner, /api/jobs)
 *   services, schedules    src/core/services.ts (started by the server only, stopped on shutdown or when disabled)
 *   healthChecks           src/features/ops/doctor.ts (the ops doctor runs each as a line of its report)
 *
 * Every registration remembers its owner ('core' or 'feature:<name>'), so a feature that fails while loading (or
 * whose migration fails) is removed as a whole. Duplicate ids, names, keys and types throw.
 * This module has no runtime imports, so anything can import it without cycles.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Analysis } from '../analyze/features.ts';
import type { Query, QueryResult, ResultRow } from '../query/engine.ts';

export type { Analysis, Query, QueryResult, ResultRow };

/* ------------------------------------------------------------------ HTTP */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** What the core auth middleware decided for this request. */
export type AuthInfo = {
  /** How the caller authenticated: 'none' when no token was needed or presented. */
  via: 'none' | 'bearer' | 'cookie';
  /** May call write routes (always true when BLAST_ADMIN_TOKEN is not set). */
  admin: boolean;
  /** Authenticated with the scoped LP holdings credential. This does not confer general API access. */
  lpViewer?: true;
};

/** Public facts about the server that answers the request (never secrets). */
export type ServerInfo = {
  host: string;
  port: number;
  /** Bound to a loopback address (127.0.0.0/8, ::1, localhost). */
  loopback: boolean;
  /** BLAST_TRUST_PROXY=1: client IP and origin come from X-Forwarded-* headers. */
  trustProxy: boolean;
  /** BLAST_API_TOKEN is set: /api/* needs a token. */
  authRequired: boolean;
  /** BLAST_ADMIN_TOKEN is set: write routes need the admin token. */
  adminRequired: boolean;
  /** Directory served as static files (web/). */
  webDir: string;
};

export type Ctx = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** The route regex's capture groups, percent-decoded; a group that did not take part is ''. */
  params: string[];
  /** Upper-case request method (HEAD requests are answered by GET routes). */
  method: string;
  /** Client IP (the socket address; the last X-Forwarded-For hop only when BLAST_TRUST_PROXY=1). */
  ip: string;
  /**
   * The JSON request body, parsed once (256 KB cap). {} when there is no body. Browser requests (and cookie-signed-in
   * ones) must send Content-Type: application/json; scripts that send no Origin/Sec-Fetch-Site may send any type.
   */
  body: () => Promise<any>;
  /** Answer the request. Objects are sent as JSON. Security headers (CSP, nosniff, no-store) are always added. */
  send: (status: number, body: unknown, type?: string, headers?: Record<string, string | string[]>) => void;
  /**
   * Added: start a streamed answer (large exports). Writes the status and headers, with the same security headers
   * send() adds, and returns the response to write() chunks to and end(). Use it instead of ctx.res.writeHead.
   */
  stream: (status: number, type: string, headers?: Record<string, string | string[]>) => ServerResponse;
  /** Added: the route this request matched (null for static files and unknown paths). Set before middleware runs. */
  route: Route | null;
  /** Added: set by the core auth middleware. */
  auth: AuthInfo;
  /** Added: the answering server's settings. */
  server: ServerInfo;
  /** Added: per-request scratch space for middleware to hand data to handlers. Prefix keys with your feature name. */
  state: Record<string, unknown>;
  /**
   * Added: what this caller may spend on work that costs RPC, Etherscan or other shared quotas (see CostCtx). Read it
   * in the handler (after the core auth middleware decided who the caller is).
   */
  cost: CostCtx;
};

/**
 * Added: the cost context of a caller, for work outside the core's own limits (RPC probes, lookups). The core's query
 * cost limits apply to every caller except a plain local server and, when BLAST_ADMIN_TOKEN is set, the admin; the
 * CLI and jobs are exempt. Network-bound extensions (enrichers, conditions, routes that probe chains) should ask
 * before spending: `if (!ctx.cost.take('controls:probes', n, 1000)) { ...use the cache, say so... }`.
 */
export type CostCtx = {
  /** The caller is exempt from cost limits (take() always succeeds). */
  exempt: boolean;
  /**
   * Take `amount` units of the per-client budget `name` (prefix it with your feature: 'controls:probes'), at most
   * `perMinute` units per minute per client. False, and nothing taken, when that would pass the limit.
   */
  take: (name: string, amount: number, perMinute: number) => boolean;
};

/** The cost context of the CLI, jobs and other in-process callers: exempt. */
export const EXEMPT_COST: CostCtx = Object.freeze({ exempt: true, take: () => true });

/** A JSON Schema object (draft 2020-12), used only as documentation (OpenAPI, the query builder, job forms). */
export type JsonSchema = Record<string, unknown>;

export type Route = {
  method: HttpMethod;
  /**
   * Anchored regex over the URL path (no query string), e.g. /^\/api\/alerts\/(\d+)$/. A feature's routes live under
   * its own namespace: the regex starts with ^\/api\/<feature name> followed by \/, $ or a group, and may only use
   * the s, u, v and d flags. The core stores it wrapped so it can never match outside /api/<feature name>[/...].
   */
  path: RegExp;
  /**
   * Marks a write route: needs BLAST_ADMIN_TOKEN when it is set. GET routes are reads unless write is true;
   * POST/PUT/PATCH/DELETE routes are always writes for features (the core marks POST /api/query write: false).
   */
  write?: boolean;
  /** A private GET route that accepts the scoped LP holdings credential. */
  lpViewer?: true;
  handler: (ctx: Ctx) => Promise<void> | void;
  /** Added: per-IP rate limit in requests per minute, enforced by the core rate-limit middleware (429 JSON). */
  rateLimit?: number;
  /** Added: one line for listings. */
  describe?: string;
  /**
   * Added: answers without a token even when BLAST_API_TOKEN is set (a public log, a dataset download). GET only and
   * never a write; a feature's public route gets rateLimit 60 unless it sets its own. Listed by GET /api/features.
   */
  public?: boolean;
  /** Added: documentation metadata, returned by GET /api/features (enough to build an OpenAPI description). */
  summary?: string;
  /** Added: JSON Schema of ctx.params (an array, one item per capture group). */
  params?: JsonSchema;
  /** Added: JSON Schema of the query string (an object of string values). */
  query?: JsonSchema;
  /** Added: JSON Schema of the request body. */
  body?: JsonSchema;
  /**
   * Added: JSON Schema of a successful response. An answer other than JSON gives its `contentMediaType`, and
   * `'x-headers': {name: {description, enum?}}` lists the headers the route adds to it (the OpenAPI document shows both).
   */
  response?: JsonSchema;
};

/** Runs in ascending `order` for every request, after the route is resolved and before the handler. */
export type Middleware = {
  id: string;
  /** Core uses 0-99 (host check 0, origin check 10, auth 20, rate limit 30). Features should use 100 and up. */
  order: number;
  /** Return true to continue, false to stop (the middleware must already have answered with ctx.send). */
  handle: (ctx: Ctx) => Promise<boolean> | boolean;
};

/* ------------------------------------------------------------------- CLI */

export type CommandOption = {
  type: 'string' | 'boolean';
  multiple?: boolean;
  short?: string;
  /** Added: shown by `<command> --help`. */
  describe?: string;
};

export type Command = {
  /** One or more lower-case words: 'alerts' or 'alerts add'. The longest name matching the leading words wins. */
  name: string;
  summary: string;
  /** Usage line without the program name, e.g. 'alerts add <address> [--chain C]'. Defaults to the name. */
  usage?: string;
  options?: Record<string, CommandOption>;
  run: (args: { values: Record<string, any>; positionals: string[] }) => Promise<void>;
  /** Added: help section. Feature commands default to 'Features'. */
  group?: string;
  /** Added: extra text printed by `<command> --help`. */
  help?: string;
  /** Added: options accepted but not shown in help (the core commands keep accepting every pre-registry option). */
  hiddenOptions?: Record<string, CommandOption>;
  /**
   * Added: false when the CLI must not open the configured database before `run` (it calls openDb() first otherwise,
   * which migrates the file and refreshes its statistics: writes). Such a command opens what it needs itself, or
   * nothing: the public-check feature's commands read a copy of the database, or no database at all.
   */
  openDb?: boolean;
};

/* ----------------------------------------------------------------- query */

/** The row shape the query engine selects for candidates (see CANDIDATE_COLUMNS). */
export type CandidateRow = {
  chain_id: number;
  address: string;
  name: string | null;
  language: string | null;
  compiler_version: string | null;
  sources_hash: string | null;
  security_contact: string | null;
  code_hash: string | null;
  implementation: string | null;
  proxy_kind: string | null;
  verified: number | null;
};

/** SELECT list that yields CandidateRow from the contracts table: `SELECT ${CANDIDATE_COLUMNS} FROM contracts WHERE ...`. */
export const CANDIDATE_COLUMNS = 'chain_id, address, name, language, compiler_version, sources_hash, security_contact, code_hash, implementation, proxy_kind, verified';

/** Query fields owned by the core. A registered condition's key, and its sanitize() output, may not use them. */
export const CORE_QUERY_KEYS: readonly string[] = Object.freeze([
  'chains',
  'blocks',
  'language',
  'compiler',
  'features',
  'inherits',
  'libraries',
  'sourceRegex',
  'nameRegex',
  'sameCodeAs',
  'sameCodeChain',
  'includeProxies',
  'block',
  'minUsd',
  'limit',
  'value',
  'tokenSelf',
  'label',
]);

/**
 * POST /api/query body fields that are options of the request, not part of the Query (so never committed):
 * allowPartial (accept a partial list) and progressId (a key to read the query's progress by while it runs).
 */
export const REQUEST_OPTION_KEYS: readonly string[] = Object.freeze(['allowPartial', 'progressId']);

export type ConditionCtx = {
  chainId: number;
  /** address -> evidence lines shown with the result row. Append, do not replace. */
  evidence: Map<string, string[]>;
  /** Added: attach an informational note to the query result (result.warnings). */
  warn: (message: string) => void;
  /**
   * Added: say the list may be missing matches (the condition could not check every candidate). The query then
   * fails with 422 unless the caller accepts partial lists (allowPartial), and the commitment records partial: true.
   */
  partial: (message: string) => void;
  /** Added: what the query's caller may spend (CostCtx); exempt for the CLI, jobs and the admin. */
  cost: CostCtx;
};

/** The ConditionCtx fields this core passes, so a feature can detect newer ones: CONDITION_CTX_FIELDS.includes('cost'). */
export const CONDITION_CTX_FIELDS: readonly string[] = Object.freeze(['chainId', 'evidence', 'warn', 'partial', 'cost']);

/** Documentation for one query field a condition owns (shown by GET /api/features and the query builder). */
export type ConditionField = { type?: string; description?: string; example?: unknown; schema?: JsonSchema };

/**
 * A query condition contributed by a feature, stored under `key` in the Query.
 * If a core source condition is present (compiler, features, inherits, libraries, sourceRegex, nameRegex, sameCodeAs),
 * the core produces candidates and every active registered condition then narrows them (filter, or else intersection
 * with its seed). If none is present, the active conditions that have seed() produce candidates (intersection when
 * several do) and the remaining active ones filter. The surviving rows are expanded to clones, proxies and
 * byte-identical deployments as usual, then valued and ranked.
 */
export type Condition = {
  key: string;
  label: string;
  /**
   * Added: the top-level Query fields this condition owns (default: [key]), as a list of names or as name ->
   * documentation. Only declared fields are taken from untrusted bodies, and validateQuery rejects any field that is
   * neither a core field nor declared by a registered condition, so a condition is never silently ignored.
   */
  fields?: readonly string[] | Record<string, ConditionField>;
  /** Added: help text for the query builder. */
  help?: string;
  /**
   * Pick this condition's fields out of an untrusted HTTP body (and CLI --where). Copied into the Query. It may only
   * return declared fields. Without sanitize, each declared field is copied as sent (validate() checks it).
   */
  sanitize?: (body: any) => Record<string, unknown>;
  /** Error messages for a malformed query; called only when active(q) is true. */
  validate?: (q: any) => string[];
  active: (q: any) => boolean;
  seed?: (q: any, ctx: ConditionCtx) => Promise<CandidateRow[]> | CandidateRow[];
  filter?: (rows: CandidateRow[], q: any, ctx: ConditionCtx) => Promise<CandidateRow[]> | CandidateRow[];
  /**
   * Added: narrow the deployments, after the core expanded the matches to their clones, proxies and byte-identical
   * copies (and before valuation). For properties of a deployment rather than of its code: who controls it, whether
   * it is paused. Return the rows to keep. A condition with only this hook narrows (it cannot start a search).
   */
  filterDeployments?: (rows: CandidateRow[], q: any, ctx: ConditionCtx) => Promise<CandidateRow[]> | CandidateRow[];
};

/** Condition hooks this core calls, so a feature can detect newer ones: CONDITION_HOOKS.includes('filterDeployments'). */
export const CONDITION_HOOKS: readonly string[] = Object.freeze(['seed', 'filter', 'filterDeployments']);

/* ----------------------------------------------------------------- value */

export type AssetOut = {
  symbol: string;
  amount: number;
  usd: number;
  /**
   * Lower-case token address. An asset is dropped when its token is already counted for the same address: by the
   * core (countedTokens), by an earlier adapter, or by an earlier asset in your own answer.
   */
  token?: string;
  /** Defaults to the adapter id. */
  source?: string;
};

export type AdapterCtx = {
  /**
   * What the core values for every address on this chain: 'native', the zero and 0xeeee… placeholders, and every
   * token in TOKENS[chainId]. Skip those. (Tokens earlier adapters reported are per address: see countedFor.)
   */
  countedTokens: Set<string>;
  /** Added: every token already counted for one address (the core's, plus what earlier adapters reported for it). */
  countedFor: (address: string) => ReadonlySet<string>;
  /** Unix time of `block`, for historical prices. */
  timestamp: number;
  /** Added: aborted at the deadline. */
  signal: AbortSignal;
  /**
   * Added: epoch ms by which to answer (BLAST_ADAPTER_TIMEOUT_MS, default 30 s). When the signal aborts, resolve
   * with what you have: a partial Map returned within a short grace period is kept (and noted in the warnings).
   */
  deadline: number;
  /**
   * Added: these addresses were not looked at this time (a budget ran out, a source was down). They are left out of
   * the cached answer, so the next query asks again, instead of being cached as "holds nothing". Lets an adapter
   * answer early with a partial result instead of waiting for the deadline.
   */
  skip?: (addresses: string[]) => void;
  /**
   * Added: who waits for this valuation. 'interactive': a person (a query over HTTP or the CLI, CLI value, on-demand
   * indexing); 'background': jobs, schedules, replays and anything that does not say (runQuery's RunOptions.priority,
   * valueChain's opts.priority). An adapter spending a shared reserve (Blockscout PRO credits) passes it on, so work
   * nobody waits for never spends what is kept for people.
   */
  priority?: 'interactive' | 'background';
  /**
   * Added: what the caller of this valuation may spend (CostCtx): a query's caller over HTTP (runQuery's
   * RunOptions.cost, the same one its conditions and enrichers get), or EXEMPT_COST for the CLI, jobs, schedules,
   * replays and any caller that does not say (valueChain's opts.cost). An adapter that spends a shared quota for a
   * caller (PRO lookups on a third-party API) takes from it first, `if (!ctx.cost.take('<feature>:<what>', 1, perMinute))`,
   * and hands what it could not afford to skip(): left for later, never "holds nothing".
   */
  cost?: CostCtx;
};

/**
 * The AdapterCtx fields this core passes to valuation adapters, so a feature can tell at load time what it may rely
 * on (an adapter that is bounded by design registers only when it can say "not looked at" with skip()).
 */
export const ADAPTER_CTX_FIELDS: readonly string[] = Object.freeze(['countedTokens', 'countedFor', 'timestamp', 'signal', 'deadline', 'skip', 'priority', 'cost']);

export type ValuationAdapter = {
  id: string;
  /**
   * Extra held value per address at `block`. Called with the addresses whose answer at this block is not cached yet;
   * answers are cached per (chain, address, block, adapter), and an address missing from a complete answer is cached
   * as holding nothing. Failures and timeouts are logged, become warnings, and are not cached.
   *
   * A throw is a failure of this call (an HTTP 5xx, the network, a time-out, a rate limit, used-up credits, a budget):
   * its addresses did not answer and are asked again next time ("Valuation adapter <id> failed on <chain>: ...").
   * Added: an adapter that cannot run on a chain at all, as configured (no route to its data there: the valuation
   * feature's holdings on a chain no Blockscout route reaches), throws an error with `unavailable: true` instead. The
   * core words it apart ("Valuation adapter <id> cannot run on <chain>: ...") and lists it in
   * ChainValuation.unavailable and QueryResult.unavailable: its addresses still count as unanswered (settled, unsettled,
   * gaps), but it answers nobody there at any block, so a reader comparing values over time leaves it out of its checks
   * on that chain (cases' revaluations, search-ux compare). Never mark a failure that may pass by itself so.
   */
  value: (chainId: number, addresses: string[], block: number, ctx: AdapterCtx) => Promise<Map<string, AssetOut[]>>;
  /**
   * Added: bounded by design. The adapter looks at a limited number of addresses per call (a lookup budget, a
   * rate-limited source), the most valuable first, and skips the rest (ctx.skip) on most calls of a large list. Its
   * gaps still make a value incomplete (QueryResult.settled, unsettled), but a caller that runs a query again until its
   * values settle (replays) does not wait for it: it would take one run per budget. Such a caller judges settledness on
   * the core's gaps and the other adapters' (QueryResult.gaps) and reports this adapter's coverage apart.
   */
  bounded?: boolean;
};

export type ResultEnricher = {
  id: string;
  /**
   * Runs on the returned rows after ranking and the commitment. The rows are frozen copies: set row.extras[id] (the
   * only writable spot; other extras keys are dropped). Failures and >20 s timeouts are logged and ignored.
   */
  enrich: (
    rows: ResultRow[],
    ctx: {
      query: Query;
      /** added */ signal: AbortSignal;
      /** added */ chains: number[];
      /** added */ blocks: Record<string, number | null>;
      /** Added: a note for result.warnings (rows this enricher could not fill, and why), without failing the enricher. */
      warn: (message: string) => void;
      /** Added: what the query's caller may spend (CostCtx); exempt for the CLI, jobs and the admin. */
      cost: CostCtx;
    },
  ) => Promise<void>;
};

/** The enricher ctx fields this core passes, so a feature can detect newer ones: ENRICHER_CTX_FIELDS.includes('cost'). */
export const ENRICHER_CTX_FIELDS: readonly string[] = Object.freeze(['query', 'signal', 'chains', 'blocks', 'warn', 'cost']);

/* ---------------------------------------------------------------- prices */

/** A price a registered price source returns: USD per whole token. */
export type PriceQuote = {
  price: number;
  decimals?: number;
  symbol?: string;
  /** 0..1 */
  confidence?: number;
  /** Where the price came from, e.g. 'dex' (shown as '<source id>:<source>'). */
  source?: string;
  /** Quote-side liquidity behind the price, in USD. */
  liquidityUsd?: number;
  /** Most the token can be sold for (thin pools): own-supply value is capped at this. */
  capUsd?: number;
};

/** What a price source is called with. */
export type PriceSourceCtx = {
  /** Unix time the prices are for (undefined: now). */
  timestamp?: number;
  /** The block the prices are for (read on-chain pools there); undefined: your own idea of "now". */
  block?: number;
  /** Aborted at the deadline. */
  signal: AbortSignal;
  /**
   * Added: epoch ms by which to answer (BLAST_PRICE_SOURCE_TIMEOUT_MS, default 30 s per call). The signal aborts then;
   * a Map returned within 2 s after that is kept as a partial answer (only the tokens in it count as answered).
   */
  deadline: number;
  /**
   * Added: these tokens were not looked at this time (a budget ran out, a source was down). The core then does not
   * take them as unpriced: a contract valued for its own supply is not cached and is valued again next time.
   */
  skip: (tokens: string[]) => void;
};

/** The PriceSourceCtx fields this core passes, so a feature can detect newer ones: PRICE_SOURCE_CTX_FIELDS.includes('skip'). */
export const PRICE_SOURCE_CTX_FIELDS: readonly string[] = Object.freeze(['timestamp', 'block', 'signal', 'deadline', 'skip']);

/**
 * A feature's price source: getPrices (src/sources/prices.ts) asks it, in registration order, once per call, for the
 * tokens DefiLlama did not price. Answer only tokens you can price (a token left out of a complete answer is
 * unpriced). Results are not cached by the core (cache them yourself). A failure or a timeout makes every token it
 * was asked about unknown for that call (see skip): the core values them again next time and says so in a warning.
 * A getPrices call made while your source answers asks DefiLlama only (no recursion).
 */
export type PriceSource = {
  id: string;
  prices: (chainId: number, tokens: string[], ctx: PriceSourceCtx) => Promise<Map<string, PriceQuote>>;
  /**
   * Added, optional: caps for tokens DefiLlama prices, asked for contracts the core values for their own supply: the
   * most the token's whole supply is worth by its real backing, in USD (a Curve LP token: the pool's real balances;
   * a vault share: its assets). The core counts min(supply × price, cap). Tokens left out are not capped.
   */
  caps?: (chainId: number, tokens: string[], ctx: PriceSourceCtx) => Promise<Map<string, number>>;
};

/* ---------------------------------------------------------------- ingest */

/** Sync. Runs inside the store transaction for every address whose code was fetched, clones included. Errors are caught and logged, and the analyzer's writes rolled back. */
export type CodeAnalyzer = {
  id: string;
  analyze: (a: { chainId: number; address: string; code: string; codeHash: string | null }) => void;
  /**
   * Added, optional: how complete the code:* features this analyzer writes are on a chain. The query engine calls it
   * once per chain when a query's `features` name code:* entries (`features` is that list): return `{ pending,
   * message }` when `pending` indexed contracts are not analyzed yet (their features are missing, so the list may be
   * missing matches: the core reports it as partial, 422 unless allowPartial, with `message`), or null when everything
   * is analyzed or none of the features is this analyzer's. Sync and fast (one or two counts).
   */
  coverage?: (chainId: number, features: string[]) => { pending: number; message?: string } | null;
};

/** Sync. Runs inside the store transaction after verified source is stored. Errors are caught and logged, and the analyzer's writes rolled back. */
export type SourceAnalyzer = {
  id: string;
  analyze: (a: { chainId: number; address: string; files: { path: string; content: string }[]; language: string; analysis: Analysis }) => void;
};

/* ------------------------------------------------------------- db + jobs */

/** Applied once per database in id order, each in its own transaction. Core ids '000-'..'099-', features '100-' and up. */
export type Migration = { id: string; up: (db: DatabaseSync) => void };

export type JobCtx = {
  log: (m: string) => void;
  progress: (done: number, total?: number, note?: string) => void;
  signal: AbortSignal;
  /** Added. */
  jobId: string;
};

export type Job = {
  type: string;
  describe: string;
  /** Dedupe key: one queued or running job per type + key. Default: the canonical JSON of the params. */
  key?: (params: any) => string;
  validate?: (params: any) => string[];
  run: (params: any, ctx: JobCtx) => Promise<unknown>;
  /** Added: turn accepted inputs into canonical params (e.g. chain names into ids) before key/validate/run. May throw a 400. */
  normalize?: (params: any) => any;
  /** Added: JSON Schema of the params (documentation; validate() is what enforces them). */
  paramsSchema?: JsonSchema;
};

/* -------------------------------------------------------- services, schedules */

export type ServiceCtx = {
  /** Aborted when the service must stop: server shutdown, or its feature was disabled. */
  signal: AbortSignal;
  /** The server that started the services (null when started without one). */
  server: ServerInfo | null;
  /** A log line tagged with the service id (stderr, redacted). */
  log: (message: string) => void;
};

/**
 * A long-lived piece of work owned by a feature (a watcher, a webhook sender). Started only by the server (after
 * features, migrations and the job runner), once per process; stopped on shutdown or when its feature is disabled.
 * start() should set things up and return quickly; errors (thrown, or a rejected promise) are logged, never fatal.
 * Never start timers at module top level: they would run in every CLI command and test that loads features.
 */
export type Service = {
  id: string;
  describe?: string;
  start: (ctx: ServiceCtx) => void | Promise<void>;
  stop?: () => void | Promise<void>;
};

/**
 * Submit a registered job every `everyMs` while the server runs (dedupe keeps one per job key). Scheduled jobs run in
 * their own lane with one reserved slot, so they never wait behind long ingest jobs.
 */
export type Schedule = {
  id: string;
  describe?: string;
  /** At least 10 seconds. */
  everyMs: number;
  /** A registered job type. */
  job: string;
  /** Params for each run (or a function returning them). */
  params?: Record<string, unknown> | (() => Record<string, unknown>);
  /** Also submit once right after the server starts. */
  runAtStart?: boolean;
};

/* ---------------------------------------------------------- health checks */

export type HealthStatus = 'ok' | 'warn' | 'fail' | 'skip';

/**
 * A health check's answer: one line of the ops doctor. `detail` is a sentence for people (the doctor redacts it, puts
 * it on one line and keeps the first 1,000 characters); `data` is a JSON object for scripts (its strings are redacted
 * too), counts and measurements only: never secrets, never local paths (the report goes to HTTP clients).
 */
export type HealthResult = { status: HealthStatus; detail: string; data?: Record<string, unknown> };

/**
 * A line a feature adds to the ops doctor (`ops doctor`, POST /api/ops/doctor) without the ops feature importing it.
 * The doctor runs every registered check alongside its own, each through its run() wrapper (a throw or a rejected
 * promise is a `fail` line with the error's message; the time taken is measured) and within its per-check time limit
 * (DoctorOptions.timeoutMs, default 15 s; past it the line is a `fail`). A feature's ids are `<feature name>:<what>`.
 * The doctor runs when a person asks for it, so a check may do a little real work (probe a tool, ask a local file),
 * never much: an answer that can block the event loop belongs behind a promise.
 */
export type HealthCheck = {
  id: string;
  /** The doctor's label for the line (at most 60 characters). */
  label: string;
  check: () => HealthResult | Promise<HealthResult>;
};

/* ----------------------------------------------------------- the registry */

type Kind =
  | 'routes'
  | 'middlewares'
  | 'commands'
  | 'conditions'
  | 'valuationAdapters'
  | 'resultEnrichers'
  | 'codeAnalyzers'
  | 'sourceAnalyzers'
  | 'migrations'
  | 'jobs'
  | 'services'
  | 'schedules'
  | 'priceSources'
  | 'healthChecks';

const store: { [K in Kind]: object[] } = {
  routes: [],
  middlewares: [],
  commands: [],
  conditions: [],
  valuationAdapters: [],
  resultEnrichers: [],
  codeAnalyzers: [],
  sourceAnalyzers: [],
  migrations: [],
  jobs: [],
  services: [],
  schedules: [],
  priceSources: [],
  healthChecks: [],
};

const owners = new WeakMap<object, string>();
const seq = new WeakMap<object, number>();
let counter = 0;
let currentOwner = 'core';
/** While a feature loads: its folder name, and the features directory as a path and as a file URL (both end in a separator). */
let currentFolder: string | null = null;
let featureRoots: string[] = [];
/** Owners that were removed (feature failed to load, or its migration failed), with the reason. */
const disabled = new Map<string, string>();
const disableListeners: ((owner: string, reason: string) => void)[] = [];

/**
 * An Error the HTTP layer answers with `status` (the message is sent to the client, redacted). Added: `details` are
 * machine-readable fields sent next to `error` in the JSON body (plain JSON values, redacted; `error` and `ref`
 * cannot be overridden), so a client can act on an error without parsing its text: `{partial: true}` on the 422 for
 * a partial list, `{unfetched: true, address, chains, states}` on the 404 for a same-code example that is not
 * fetched yet.
 */
export function httpError(
  status: number,
  message: string,
  headers?: Record<string, string>,
  details?: Record<string, unknown>,
): Error & { status: number; headers?: Record<string, string>; details?: Record<string, unknown> } {
  return Object.assign(new Error(message), { status }, headers ? { headers } : {}, details ? { details } : {});
}

const fail = (msg: string): never => {
  throw new Error(`registry: ${msg}`);
};
const isFn = (f: unknown) => typeof f === 'function';
const isId = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/.test(s);
const featureName = (owner: string) => owner.replace(/^feature:/, '');

/**
 * The feature folder the registration call comes from (the innermost stack frame inside the features directory), or
 * null when none of the frames is (core code, tests).
 */
function registeringFolder(): string | null {
  if (!featureRoots.length) return null;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 64;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  for (const line of stack.split('\n').slice(1)) {
    for (const root of featureRoots) {
      const i = line.indexOf(root);
      if (i < 0) continue;
      const rest = line.slice(i + root.length);
      const m = rest.match(/^([^/\\:]+)[/\\]/);
      if (m) return decodeURIComponent(m[1]);
    }
  }
  return null;
}

/**
 * While a feature loads, refuse registrations coming from another feature's folder: that is what importing another
 * feature's index.ts does, and its registrations would be attributed to (and rolled back with) this feature, and
 * would bypass BLAST_FEATURES.
 */
function guardFolder(label: string) {
  if (currentFolder === null) return;
  const from = registeringFolder();
  if (from !== null && from !== currentFolder)
    fail(
      `${label} is registered from feature "${from}"'s folder while "${currentFolder}" loads. A feature may import only another feature's non-registering modules (for example ../${from}/api.ts); to build on "${from}", add {"dependsOn": ["${from}"]} to ${currentFolder}/manifest.json so it loads first, under its own name.`,
    );
}

function add(kind: Kind, item: object, id: string, label: string) {
  if (disabled.has(currentOwner)) fail(`${currentOwner} is disabled; not registering ${label}`);
  guardFolder(label);
  const clash = store[kind].find((x) => keyOf(kind, x) === id);
  if (clash) fail(`duplicate ${label} (already registered by ${ownerOf(clash)})`);
  owners.set(item, currentOwner);
  seq.set(item, counter++);
  store[kind].push(item);
}

function keyOf(kind: Kind, x: any): string {
  switch (kind) {
    case 'routes':
      return `${x.method} ${x.path.source} /${x.path.flags}`;
    case 'commands':
      return x.name;
    case 'conditions':
      return x.key;
    case 'jobs':
      return x.type;
    default:
      return x.id;
  }
}

/** Who registered an item: 'core' or 'feature:<name>'. */
export const ownerOf = (item: object): string => owners.get(item) ?? 'core';

/** The first path segment of every core /api route (/api/<segment>...): a feature may not use these names. */
function coreApiSegments(): Set<string> {
  const out = new Set<string>();
  for (const r of store.routes as Route[]) {
    if (ownerOf(r) !== 'core') continue;
    const m = r.path.source.match(/^\^\\\/api\\\/([A-Za-z0-9_-]+)(?:\\\/|\$|\(|\?)/);
    if (m) out.add(m[1].toLowerCase());
  }
  return out;
}

/** True when the last character of a regex source is an unescaped `$` (an even number of backslashes before it). */
function endsWithAnchor(src: string): boolean {
  if (!src.endsWith('$')) return false;
  let n = 0;
  for (let i = src.length - 2; i >= 0 && src[i] === '\\'; i--) n++;
  return n % 2 === 0;
}

/** Escapes regex syntax characters only (escaping anything else, such as -, is an error under the u and v flags). */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

export function registerRoutes(routes: Route | Route[]): void {
  for (const r of Array.isArray(routes) ? routes : [routes]) {
    if (!r || typeof r !== 'object') fail('route must be an object');
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method)) fail(`route method must be GET, POST, PUT, PATCH or DELETE, not ${String(r.method)}`);
    if (!(r.path instanceof RegExp)) fail(`route path must be a RegExp (${r.method})`);
    const src = r.path.source;
    if (/[gy]/.test(r.path.flags)) fail(`route ${r.method} /${src}/: the g and y flags make a RegExp stateful; drop them`);
    if (!src.startsWith('^') || !endsWithAnchor(src)) fail(`route ${r.method} /${src}/ must be anchored with ^ and $`);
    if (!isFn(r.handler)) fail(`route ${r.method} /${src}/ needs a handler function`);
    if (r.rateLimit !== undefined && !(Number.isInteger(r.rateLimit) && r.rateLimit > 0)) fail(`route ${r.method} /${src}/: rateLimit must be a positive integer (per minute)`);
    if (r.public && (r.write || (currentOwner !== 'core' && r.method !== 'GET'))) fail(`route ${r.method} /${src}/: only GET routes that are not writes can be public`);
    let stored: Route = r;
    if (currentOwner !== 'core') {
      guardFolder(`route ${r.method} /${src}/`);
      const ns = featureName(currentOwner);
      // Flags that change what ^, $ or the letters match would let a route escape its namespace (or the auth check).
      if (!/^[suvd]*$/.test(r.path.flags)) fail(`feature route ${r.method} /${src}/${r.path.flags}: only the s, u, v and d flags are allowed (no i or m: paths are matched exactly)`);
      if (r.method !== 'GET' && r.write === false) fail(`feature route ${r.method} /${src}/: POST, PUT, PATCH and DELETE routes are always writes`);
      if (coreApiSegments().has(ns.toLowerCase())) fail(`feature "${ns}": /api/${ns} belongs to the core; rename the feature`);
      const prefix = `^\\/api\\/${ns}`;
      const next = src.slice(prefix.length, prefix.length + 2);
      if (!src.startsWith(prefix) || !(next.startsWith('\\/') || next.startsWith('$') || next.startsWith('(')))
        fail(`feature route ${r.method} /${src}/ must live under /api/${ns}/ (start the regex with ^\\/api\\/${ns}\\/ or make it ^\\/api\\/${ns}$)`);
      // Stored wrapped: the lookahead pins the namespace and the group anchors every alternative, whatever the rest says.
      const wrapped = new RegExp(`^(?=\\/api\\/${escapeRe(ns)}(?:\\/|$))(?:${src.slice(1, -1)})$`, r.path.flags);
      stored = Object.assign(Object.create(r) as Route, { path: wrapped, rateLimit: r.rateLimit ?? (r.public ? 60 : undefined) });
    }
    add('routes', stored, keyOf('routes', stored), `route ${r.method} /${src}/`);
  }
}

export function registerMiddleware(mw: Middleware): void {
  if (!mw || !isId(mw.id)) fail('middleware needs an id (letters, digits, : . _ -)');
  if (typeof mw.order !== 'number' || !Number.isFinite(mw.order)) fail(`middleware ${mw.id} needs a numeric order`);
  if (currentOwner !== 'core' && mw.order < 100) fail(`middleware ${mw.id}: feature middleware must use order >= 100 (0-99 is the core's)`);
  if (!isFn(mw.handle)) fail(`middleware ${mw.id} needs a handle function`);
  add('middlewares', mw, mw.id, `middleware ${mw.id}`);
}

export function registerCommands(commands: Command | Command[]): void {
  for (const c of Array.isArray(commands) ? commands : [commands]) {
    if (!c || typeof c.name !== 'string' || !/^[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)*$/.test(c.name)) fail(`command name must be lower-case words, got ${JSON.stringify(c?.name)}`);
    if (typeof c.summary !== 'string' || !c.summary) fail(`command ${c.name} needs a summary`);
    if (!isFn(c.run)) fail(`command ${c.name} needs a run function`);
    for (const [k, o] of Object.entries({ ...(c.options ?? {}), ...(c.hiddenOptions ?? {}) })) {
      if (!/^[a-z][a-z0-9-]*$/.test(k)) fail(`command ${c.name}: option --${k} must be lower-case (letters, digits, -)`);
      if (k === 'help') fail(`command ${c.name}: --help is reserved`);
      if (o.type !== 'string' && o.type !== 'boolean') fail(`command ${c.name}: option --${k} needs type 'string' or 'boolean'`);
      if (o.short !== undefined && (!/^[A-Za-z]$/.test(o.short) || o.short === 'h')) fail(`command ${c.name}: option --${k} short must be one letter other than h`);
    }
    add('commands', c, c.name, `command "${c.name}"`);
  }
}

const IDENT = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Each condition's declared fields, normalized to name -> documentation (registration order of the names kept). */
const conditionFieldDocs = new WeakMap<object, Record<string, ConditionField>>();

/** The query fields a registered condition owns, with their documentation. */
export function declaredFields(c: Condition): Record<string, ConditionField> {
  return { ...(conditionFieldDocs.get(c) ?? { [c.key]: {} }) };
}

/** Every query field a registered condition owns, mapped to that condition. */
export function conditionFieldOwners(): Map<string, Condition> {
  const out = new Map<string, Condition>();
  for (const c of conditions()) for (const f of Object.keys(declaredFields(c))) out.set(f, c);
  return out;
}

export function registerCondition(c: Condition): void {
  if (!c || typeof c.key !== 'string' || !IDENT.test(c.key)) fail(`condition key must be an identifier, got ${JSON.stringify(c?.key)}`);
  if (CORE_QUERY_KEYS.includes(c.key) || REQUEST_OPTION_KEYS.includes(c.key)) fail(`condition key "${c.key}" is a core query field`);
  if (typeof c.label !== 'string' || !c.label) fail(`condition ${c.key} needs a label`);
  if (!isFn(c.active)) fail(`condition ${c.key} needs an active(q) function`);
  if (!isFn(c.seed) && !isFn(c.filter) && !isFn(c.filterDeployments)) fail(`condition ${c.key} needs seed() or filter() (or filterDeployments())`);
  if (c.filterDeployments !== undefined && !isFn(c.filterDeployments)) fail(`condition ${c.key}: filterDeployments must be a function`);
  if (c.sanitize !== undefined && !isFn(c.sanitize)) fail(`condition ${c.key}: sanitize must be a function`);
  if (c.help !== undefined && typeof c.help !== 'string') fail(`condition ${c.key}: help must be a string`);
  let docs: Record<string, ConditionField>;
  if (c.fields === undefined) docs = { [c.key]: {} };
  else if (Array.isArray(c.fields)) docs = Object.fromEntries(c.fields.map((f) => [f, {}]));
  else if (typeof c.fields === 'object' && c.fields) docs = { ...(c.fields as Record<string, ConditionField>) };
  else return fail(`condition ${c.key}: fields must be a list of names or an object of name -> documentation`);
  const names = Object.keys(docs);
  if (!names.length) fail(`condition ${c.key}: declare at least one field`);
  const taken = conditionFieldOwners();
  for (const f of names) {
    if (typeof f !== 'string' || !IDENT.test(f)) fail(`condition ${c.key}: field ${JSON.stringify(f)} must be an identifier`);
    if (CORE_QUERY_KEYS.includes(f) || REQUEST_OPTION_KEYS.includes(f)) fail(`condition ${c.key}: field "${f}" is a core query field`);
    const other = taken.get(f);
    if (other && other.key !== c.key) fail(`condition ${c.key}: field "${f}" is already declared by condition "${other.key}" (${ownerOf(other)})`);
  }
  add('conditions', c, c.key, `condition "${c.key}"`);
  conditionFieldDocs.set(c, docs);
}

export function registerValuationAdapter(a: ValuationAdapter): void {
  if (!a || !isId(a.id) || !isFn(a.value)) fail('valuation adapter needs an id and a value function');
  add('valuationAdapters', a, a.id, `valuation adapter "${a.id}"`);
}

export function registerResultEnricher(e: ResultEnricher): void {
  if (!e || !isId(e.id) || !isFn(e.enrich)) fail('result enricher needs an id and an enrich function');
  add('resultEnrichers', e, e.id, `result enricher "${e.id}"`);
}

export function registerCodeAnalyzer(a: CodeAnalyzer): void {
  if (!a || !isId(a.id) || !isFn(a.analyze)) fail('code analyzer needs an id and an analyze function');
  if (a.coverage !== undefined && !isFn(a.coverage)) fail(`code analyzer ${a.id}: coverage must be a function`);
  add('codeAnalyzers', a, a.id, `code analyzer "${a.id}"`);
}

export function registerSourceAnalyzer(a: SourceAnalyzer): void {
  if (!a || !isId(a.id) || !isFn(a.analyze)) fail('source analyzer needs an id and an analyze function');
  add('sourceAnalyzers', a, a.id, `source analyzer "${a.id}"`);
}

export function registerMigration(m: Migration): void {
  if (!m || typeof m.id !== 'string' || !/^\d{3}-[a-z0-9][a-z0-9._-]{0,79}$/.test(m.id)) fail(`migration id must look like "120-alerts-tables", got ${JSON.stringify(m?.id)}`);
  if (!isFn(m.up)) fail(`migration ${m.id} needs an up(db) function`);
  const core = currentOwner === 'core';
  if (core && m.id >= '100') fail(`core migration ids are 000-099 (${m.id})`);
  if (!core && m.id < '100') fail(`feature migration ids start at 100 (${m.id}); 000-099 belong to the core`);
  add('migrations', m, m.id, `migration "${m.id}"`);
}

export function registerJob(j: Job): void {
  if (!j || typeof j.type !== 'string' || !/^[a-z][a-z0-9:._-]{0,63}$/.test(j.type)) fail(`job type must be lower-case (letters, digits, : . _ -), got ${JSON.stringify(j?.type)}`);
  if (typeof j.describe !== 'string' || !j.describe) fail(`job ${j.type} needs a describe line`);
  if (!isFn(j.run)) fail(`job ${j.type} needs a run function`);
  if (j.paramsSchema !== undefined && (typeof j.paramsSchema !== 'object' || j.paramsSchema === null)) fail(`job ${j.type}: paramsSchema must be a JSON Schema object`);
  add('jobs', j, j.type, `job type "${j.type}"`);
}

export function registerService(s: Service): void {
  if (!s || !isId(s.id) || !isFn(s.start)) fail('service needs an id and a start function');
  if (s.stop !== undefined && !isFn(s.stop)) fail(`service ${s.id}: stop must be a function`);
  add('services', s, s.id, `service "${s.id}"`);
}

export function registerSchedule(s: Schedule): void {
  if (!s || !isId(s.id)) fail('schedule needs an id');
  if (!(Number.isFinite(s.everyMs) && s.everyMs >= 10_000)) fail(`schedule ${s.id}: everyMs must be at least 10000`);
  if (typeof s.job !== 'string' || !s.job) fail(`schedule ${s.id} needs a job type`);
  if (s.params !== undefined && !isFn(s.params) && (typeof s.params !== 'object' || s.params === null || Array.isArray(s.params))) fail(`schedule ${s.id}: params must be an object or a function`);
  add('schedules', s, s.id, `schedule "${s.id}"`);
}

export function registerPriceSource(p: PriceSource): void {
  if (!p || !isId(p.id) || !isFn(p.prices)) fail('price source needs an id and a prices function');
  if (p.caps !== undefined && !isFn(p.caps)) fail(`price source ${p.id}: caps must be a function`);
  add('priceSources', p, p.id, `price source "${p.id}"`);
}

export function registerHealthCheck(h: HealthCheck): void {
  if (!h || !isId(h.id)) fail('health check needs an id (letters, digits, : . _ -)');
  if (typeof h.label !== 'string' || !h.label.trim() || h.label.length > 60) fail(`health check ${h.id} needs a label of 1-60 characters`);
  if (!isFn(h.check)) fail(`health check ${h.id} needs a check function`);
  if (currentOwner !== 'core') {
    // A feature's live under its own name: never another feature's, nor one of the doctor's plain ids (env, sqlite,
    // ...). Only a feature named rpc or blockscout could take one of its per-chain ids; the doctor lists that apart.
    const ns = featureName(currentOwner);
    if (!h.id.startsWith(`${ns}:`) || h.id.length === ns.length + 1) fail(`health check ${h.id}: a feature's health check ids are "${ns}:<name>"`);
  }
  add('healthChecks', h, h.id, `health check "${h.id}"`);
}

/* getters: copies, so callers cannot change the registry by mutating the array */

const bySeq = (a: object, b: object) => (seq.get(a) ?? 0) - (seq.get(b) ?? 0);
const coreFirst = (a: object, b: object) => (ownerOf(a) === 'core' ? 0 : 1) - (ownerOf(b) === 'core' ? 0 : 1) || bySeq(a, b);

/** Core routes first (they cannot be shadowed), then features in registration order. */
export const routes = (): Route[] => (store.routes as Route[]).slice().sort(coreFirst);
export const middlewares = (): Middleware[] => (store.middlewares as Middleware[]).slice().sort((a, b) => a.order - b.order || bySeq(a, b));
export const commands = (): Command[] => (store.commands as Command[]).slice().sort(bySeq);
export const conditions = (): Condition[] => (store.conditions as Condition[]).slice().sort(bySeq);
export const valuationAdapters = (): ValuationAdapter[] => (store.valuationAdapters as ValuationAdapter[]).slice().sort(bySeq);
export const resultEnrichers = (): ResultEnricher[] => (store.resultEnrichers as ResultEnricher[]).slice().sort(bySeq);
export const codeAnalyzers = (): CodeAnalyzer[] => (store.codeAnalyzers as CodeAnalyzer[]).slice().sort(bySeq);
export const sourceAnalyzers = (): SourceAnalyzer[] => (store.sourceAnalyzers as SourceAnalyzer[]).slice().sort(bySeq);
/** Sorted by id (lexicographic), which is the order they are applied in. */
export const migrations = (): Migration[] => (store.migrations as Migration[]).slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
export const jobs = (): Job[] => (store.jobs as Job[]).slice().sort(bySeq);
export const services = (): Service[] => (store.services as Service[]).slice().sort(bySeq);
export const schedules = (): Schedule[] => (store.schedules as Schedule[]).slice().sort(bySeq);
export const priceSources = (): PriceSource[] => (store.priceSources as PriceSource[]).slice().sort(bySeq);
/** In registration order: the order of their lines in the doctor. */
export const healthChecks = (): HealthCheck[] => (store.healthChecks as HealthCheck[]).slice().sort(bySeq);

/* ownership: used by the feature loader and the migration runner */

/**
 * Attribute registrations to `owner` until endOwner(). The feature loader brackets each feature's import with these,
 * passing the feature's folder name and the features directory (as a path and a file URL, each ending in a
 * separator) so a registration coming from another feature's folder is refused.
 */
export function beginOwner(owner: string, where: { folder: string; roots: string[] } | null = null): void {
  currentOwner = owner;
  currentFolder = where?.folder ?? null;
  featureRoots = where?.roots ?? [];
}
export function endOwner(): void {
  currentOwner = 'core';
  currentFolder = null;
  featureRoots = [];
}

/** Call `listener(owner, reason)` whenever an owner is disabled (the services runner stops that owner's services). */
export function onOwnerDisabled(listener: (owner: string, reason: string) => void): void {
  disableListeners.push(listener);
}

/** How many items `owner` registered, per kind (kinds with none left out). */
export function countOwned(owner: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const kind of Object.keys(store) as Kind[]) {
    const n = store[kind].filter((x) => ownerOf(x) === owner).length;
    if (n) out[kind] = n;
  }
  return out;
}

/** Remove everything `owner` registered. Returns how many items were removed. The core cannot be removed. */
export function removeOwned(owner: string): number {
  if (owner === 'core') return 0;
  let n = 0;
  for (const kind of Object.keys(store) as Kind[]) {
    const keep = store[kind].filter((x) => ownerOf(x) !== owner);
    n += store[kind].length - keep.length;
    store[kind] = keep;
  }
  return n;
}

/** Remove an owner's registrations and remember why (it may not register again in this process). */
export function disableOwner(owner: string, reason: string): number {
  if (owner === 'core') return 0;
  disabled.set(owner, reason);
  const n = removeOwned(owner);
  for (const l of disableListeners) {
    try {
      l(owner, reason);
    } catch {
      /* a listener must never stop the others */
    }
  }
  return n;
}

/** Owners disabled in this process, with the reason. */
export const disabledOwners = (): Map<string, string> => new Map(disabled);
