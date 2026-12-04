import { config, errText, redact, type PublicRpcMode } from '../config.ts';
import { DEFAULT_CHAIN, getChain, type PublicRpc } from '../chains.ts';
import { Pacer, chunk, fetchJson, sleep } from '../util/async.ts';

/**
 * JSON-RPC pools, one per chain. Each rotates requests across its endpoints, in two tiers:
 *  - keyed: every configured Infura project id (https://<chain's infura subdomain>.infura.io/v3/<id>) and every URL the
 *    user listed: RPC_URLS_<chainId> for any chain, RPC_URLS (no suffix) for Ethereum. The user chose them, and they
 *    may be private nodes; a public default the user listed is keyed too, so BLAST_PUBLIC_RPC=off does not stop it.
 *  - public: the chain's keyless public endpoints (src/chains.ts publicRpcs), per BLAST_PUBLIC_RPC. `fallback` (the
 *    default) sends one a post only when the keyed providers are refusing work, never because of the pool's own pacing:
 *    every keyed endpoint is cooling down after a failure (cooling); or every keyed endpoint was rate-limited lately
 *    (it dropped or rate-limited items, or answered HTTP 429, in the last RATE_LIMITED_MS) and the soonest would hold
 *    the post longer than BLAST_PUBLIC_RPC_AFTER_MS while a public one is free sooner (busy). Items a keyed endpoint
 *    dropped or rate-limited are asked again on a keyed endpoint that was not rate-limited lately, and on a public one
 *    when there is none, or once keyed endpoints dropped them twice (reask). `on` makes public endpoints peers of the
 *    keyed ones; `off` never uses them. A chain with no keyed endpoint uses them as with `on` (only). A public node's
 *    operator sees every address and block asked, and the client's IP address: BLAST_PUBLIC_RPC=off keeps a private
 *    investigation to the keyed endpoints.
 * Supports batching; a failed endpoint is skipped for a cool-down and the request retried elsewhere. Throughput limits
 * belong to an Infura project, not a chain, so every chain's endpoint for the same project shares one pacer; a public
 * provider's endpoints share one too (one operator, one limit per client). Cool-downs stay per endpoint.
 *
 * Pacing counts request items, not HTTP posts: a provider meters every request of a batch (Infura charges each call
 * credits against a per-second limit), so a post of n requests takes n slots of its endpoint's pacer, and a post goes
 * to the endpoint whose pacer frees up first. The rate follows what the provider accepts: a post in which it dropped
 * or rate-limited items (or an HTTP 429) halves that endpoint's rate (at most once a second, never below its tier's
 * minimum), and the pool's next posts get smaller and go one at a time; posts that come back whole raise the rate
 * again in small steps, up to the endpoint's maximum, and a few in a row restore the post size and the posts in flight.
 * A public endpoint's drops and whole posts move its own rate only, while the pool has keyed endpoints.
 *
 * Public endpoints fail politely: one takes a single post at a time while another endpoint is free, gives up after
 * PUBLIC_TIMEOUT_MS, and cools down after a failure (15 s after a 429, 5 s after a 5xx or a network error, 30 s after a
 * timeout, 60 s after a refusal), doubling with each failure in a row up to 10 minutes. While the pool has keyed
 * endpoints, a public failure is not the keyed tier's: the items avoid that endpoint for the rest of the call, go to
 * the keyed endpoints first, and the failure does not count against the retries, so only keyed failures make a call
 * throw.
 *
 * History: a state read (eth_getBalance, eth_getCode, eth_getStorageAt, eth_call, ...) at a block more than
 * HISTORY_MARGIN blocks below the highest head the pool has seen (any numbered block while it has seen none) goes only
 * to an endpoint that keeps that state: a keyed one, or a public one its defaults mark archive (from its historyFrom
 * on). An answer saying the node lacks the state ("missing trie node", "historical state ... is not available", "...
 * is pruned", "Archive requests require ...", "header not found" for a block that exists) is not an answer: the item
 * is asked on another endpoint, and the one that said it is taken to lack the state of that block and older ones for a
 * while (2 minutes for a keyed endpoint, 30 for a public one). A revert stays an answer. An item no endpoint left can
 * answer keeps that error, as code -32002: never code 3, which callers read as a revert (tenderly sends "missing trie
 * node" with code 3). "header not found" (or a null block) for a block past the head is a keyed endpoint's answer; a
 * public endpoint's is asked elsewhere at no cost to it (it may only lag), and stands when every endpoint says so.
 *
 * Lag: a public node may run behind the head (or be stuck), and its answers about 'latest' would be stale. So a state
 * read at 'latest' sent to a public endpoint is pinned to the pool's head minus PIN_BACK (the head asked again when
 * older than HEAD_RECHECK_MS), and a block lookup answered with null for a block the pool knows exists, like "header
 * not found", or a public endpoint's head (eth_blockNumber) more than HISTORY_MARGIN behind the pool's, means that
 * endpoint lags: the item is asked elsewhere, and a public endpoint that lags gets only reads at old blocks for
 * LAG_FOR_MS. Such a post is not a whole one.
 *
 * Limits: every endpoint has a largest post in items (maxBatch) and in bytes (maxBody): a public endpoint's defaults,
 * or learned. A batch refused for its size (an HTTP 413, one error naming a limit: "Max batch size is 5", "Batch of
 * more than 3 requests", "batches over 10 items", "Too many requests in a batch. Max allowed: 10", "The batch request
 * was too large" with the limit in its data; or every answer of a list refused that way, as drpc does with HTTP 400)
 * teaches maxBatch (the limit it names, else half the post). A public endpoint's 403 page (not JSON) to a body larger
 * than any it answered, or a 413 to a single request, teaches maxBody (half the body, not below what it answered):
 * nodies refuses bodies over about 5 KB that way. batch() never sends an endpoint more; one with a cap of 1 gets single
 * requests, never an array; a refused post is sent again in smaller ones (or elsewhere) and never comes back as
 * answers. Only a whole refusal teaches a limit; what was learned holds for LEARNED_FOR_MS, then the defaults again.
 *
 * A public endpoint's error that is not about the request (neither a revert or another EVM failure nor one of the
 * above: "no longer available", a plan's usage limit) is no answer either: the item is asked elsewhere, and a public
 * endpoint that answered a whole post that way cools down. A keyed endpoint's other errors are answers, as before.
 */
type Rate = { pacer: Pacer; max: number; min: number; cutAt: number };
export type RpcTier = 'keyed' | 'public';
/** Why a post went to a public endpoint: fallback's cooling (every keyed endpoint cooling down), busy (every keyed one rate-limited and its pacer full), reask (items keyed ones dropped: twice, or with every keyed one rate-limited), only (no keyed endpoint can take it); peer (on). */
type Why = 'keyed' | 'peer' | 'only' | 'cooling' | 'busy' | 'reask';
type Endpoint = {
  url: string;
  label: string;
  tier: RpcTier;
  rate: Rate;
  pacer: Pacer;
  coolUntil: number;
  calls: number;
  items: number;
  /** Posts sent or waiting for its pacer: a public endpoint with one is not free (it takes one at a time). */
  inFlight: number;
  /** A public endpoint's defaults: whether it keeps old state (null for a keyed endpoint: taken to). */
  archive: boolean | null;
  /** The first block it keeps state for (its defaults; 0: all of them). */
  historyFrom: number;
  /** Learned: it lacks the state of blocks up to noStateTo (Infinity: any old block), until noStateUntil. */
  noStateTo: number;
  noStateUntil: number;
  /** Learned (a public endpoint): it lags behind the head, so it gets only reads at old blocks until then. */
  lagUntil: number;
  /** The largest post it takes, in items (1: single requests only) and in bytes; the defaults they return to. */
  maxBatch: number;
  maxBody: number;
  baseBatch: number;
  baseBody: number;
  /** Whether an answer taught maxBatch or maxBody (until learnedUntil), and the largest body it answered. */
  batchLearned: boolean;
  bodyLearned: boolean;
  learnedUntil: number;
  okBody: number;
  /** Failures in a row (a public endpoint's cool-down doubles with each) and cool-downs so far. */
  failStreak: number;
  cooldowns: number;
  /** Request items a public endpoint was sent, by why. */
  why: Partial<Record<Why, number>>;
};
export type RpcReq = { method: string; params: unknown[] };
export type RpcRes = { result?: any; error?: { code: number; message: string } };
type RateSpec = { start: number; max: number; min: number };

/** Request items per second an endpoint starts at, the most it climbs to while its posts come back whole, and the least after drops. */
const INFURA_RATE: RateSpec = { start: 40, max: 150, min: 2 };
const URL_RATE: RateSpec = { start: 10, max: 50, min: 2 };
const PUBLIC_RATE: RateSpec = { start: 5, max: 25, min: 1 };
/** How much a whole post raises its endpoint's rate (items per second). */
const RATE_STEP = 1;
/** Posts one batch() call keeps in flight while the provider keeps up (re-asks of dropped items go one at a time). */
const BATCH_POSTS_IN_FLIGHT = 3;
/** The largest and the smallest post batch() sends (items), whatever size the caller asks for. */
const MAX_POST = 100;
const MIN_POST = 5;
/** Whole posts in a row after which a shrunk pool doubles its post size and adds a post in flight again. */
const WHOLE_TO_GROW = 3;
/** Times call() asks again for a request the provider rate-limited. */
const CALL_REASKS = 3;
/** Times a post that failed as a whole (HTTP errors) is tried again, on another endpoint when one is free. */
const POST_RETRIES = 5;
/** How long a keyed endpoint may take to answer a post. */
const KEYED_TIMEOUT_MS = 60_000;
/** A public endpoint's cool-down after a failure (ms): doubled with each failure in a row, at most PUBLIC_COOL_MAX. A timeout's is longer than the timeout. */
const PUBLIC_COOL = { rate: 15_000, error: 5_000, timeout: 30_000, refused: 60_000 } as const;
const PUBLIC_COOL_MAX = 10 * 60_000;
/** How long a public endpoint may take to answer a post (live answers took 0.1 to 2.2 s). */
const PUBLIC_TIMEOUT_MS = 10_000;
/** How long an endpoint is taken to lack the state it said it lacks. */
const NO_STATE_FOR: Record<RpcTier, number> = { keyed: 2 * 60_000, public: 30 * 60_000 };
/** Blocks below the head whose state every full node keeps: older ones are history. */
const HISTORY_MARGIN = 128;
/** The pool asks the head again at most this often when an answer depends on it. */
const HEAD_RECHECK_MS = 10_000;
/** A keyed endpoint that dropped or rate-limited items (or answered HTTP 429) this recently is rate-limited (fallback). */
const RATE_LIMITED_MS = 30_000;
/** How long a public endpoint seen lagging gets only reads at old blocks: past at least one move of the pinned block. */
const LAG_FOR_MS = 2 * HEAD_RECHECK_MS;
/** A state read at 'latest' sent to a public endpoint asks this many blocks below the pool's head. */
const PIN_BACK = 2;
/** What an answer taught about an endpoint's limits holds this long; then its defaults again, so a wrong lesson heals. */
const LEARNED_FOR_MS = 30 * 60_000;
/** A refusal of a request body no larger than this is never about its size. */
const MIN_BODY = 1024;

/**
 * An answer that says the provider would not run this request now (a rate or credit limit), as opposed to an answer
 * about the request: it is asked again like a dropped item. Infura's -32005 also refuses log queries over 10,000
 * results, which is an answer (another try gets the same). Base's public node answers -32007 "25/second request
 * limit reached".
 */
const RATE_LIMIT = /rate|too many requests|request limit|credits|capacity|throttl/i;
const RATE_CODES = new Set([-32005, -32007, 429]);
export function isRateLimited(r: RpcRes | undefined): boolean {
  const e = r?.error;
  if (!e || !RATE_CODES.has(e.code)) return false;
  const m = String(e.message ?? '');
  return RATE_LIMIT.test(m) && !/results|block range|response size/i.test(m) && !BATCH_LIMIT.test(m);
}

/** An answer refusing a post for its size (any status): see the class comment. */
const BATCH_LIMIT =
  /max(?:imum)? batch size|batch(?:es)? of more than|batch(?:es)? (?:of )?over \d|batch (?:request |size )?(?:is |was )?too (?:large|big)|batch size (?:exceeds|limit|too)|too many requests in (?:a|the|one) batch|batch (?:request )?limit|exceeds? (?:the )?(?:max(?:imum)? )?batch|batch(?:ing| requests?)? (?:is |are )?not (?:allowed|supported|enabled)/i;
/** The limit such a refusal names: the first number after its words. */
function capIn(s: string): number | null {
  const m = BATCH_LIMIT.exec(s);
  const n = m ? s.slice(m.index).match(/\d{1,5}/) : null;
  return n && Number(n[0]) >= 1 ? Number(n[0]) : null;
}
/** An answer saying the node lacks the state asked for: not an archive node, or one without that part of the chain. */
const NO_STATE =
  /missing trie node|historical state|state (?:is )?(?:not available|unavailable)|no state (?:found|available)|unknown state|first available state|pruned|archive|history (?:is )?(?:not available|unavailable)/i;
/** An answer saying the node has no such block: for a block that exists, it lags behind or lacks that part. */
const NO_BLOCK = /header not found|unknown block|block not found|could not find block|cannot find block|no such block/i;
/** The node ran the request and it failed in the EVM: an answer about the request, whichever endpoint gives it. */
const EXECUTION =
  /revert|invalid opcode|invalid instruction|bad instruction|out of gas|gas uint64 overflow|stack (?:underflow|overflow|limit)|invalid jump|bad jump|write protection|return ?data out of bounds|vm execution error|evm error|static state change|max code size|precompile|insufficient funds|intrinsic gas|gas required exceeds/i;
const REVERT = /revert/i;

/** Where the block is in the parameters of the methods that read state at a block. */
const BLOCK_PARAM: Record<string, number> = {
  eth_getBalance: 1,
  eth_getCode: 1,
  eth_getTransactionCount: 1,
  eth_call: 1,
  eth_estimateGas: 1,
  eth_createAccessList: 1,
  eth_getStorageAt: 2,
  eth_getProof: 2,
};
/** The block a state read is at: its number, 'hash' (asked by block hash: age unknown), or null (a tag such as 'latest', none, or not a state read). */
function stateBlock(req: RpcReq): number | 'hash' | null {
  const i = BLOCK_PARAM[req.method];
  if (i === undefined || !Array.isArray(req.params)) return null;
  let b: unknown = req.params[i];
  if (b && typeof b === 'object') {
    const o = b as { blockHash?: unknown; blockNumber?: unknown };
    if (typeof o.blockHash === 'string') return 'hash';
    b = o.blockNumber;
  }
  if (typeof b !== 'string') return null;
  if (b === 'earliest') return 0;
  if (/^0x[0-9a-f]{1,13}$/i.test(b)) return Number.parseInt(b, 16);
  return /^0x[0-9a-f]{64}$/i.test(b) ? 'hash' : null;
}
/** Whether a request reads state at 'latest' (sent to a public endpoint, it is pinned to a block number). */
function readsLatest(req: RpcReq): boolean {
  const i = BLOCK_PARAM[req.method];
  return i !== undefined && Array.isArray(req.params) && req.params[i] === 'latest';
}
/** The state read at block `tag` instead. */
function atBlock(req: RpcReq, tag: string): RpcReq {
  const params = [...req.params];
  params[BLOCK_PARAM[req.method]] = tag;
  return { method: req.method, params };
}
/** The block a lookup by number asks for (eth_getBlockByNumber), or null. */
function lookupBlock(req: RpcReq): number | null {
  if (req.method !== 'eth_getBlockByNumber' || !Array.isArray(req.params)) return null;
  const b = req.params[0];
  return typeof b === 'string' && /^0x[0-9a-f]{1,13}$/i.test(b) ? Number.parseInt(b, 16) : null;
}
/** A request's size as one item of a post (bytes): an upper bound, for the id, the jsonrpc field and a pinned block. */
const sizeOf = (req: RpcReq): number => JSON.stringify(req).length + 40;

/**
 * A single request's answer as an RpcRes. A body with neither a result nor an error (Infura answers a refusal with a
 * bare {code, message}) is an error, never a missing result.
 */
function asResponse(body: any): RpcRes {
  if (body && typeof body === 'object' && !Array.isArray(body) && ('result' in body || 'error' in body)) return body as RpcRes;
  return { error: { code: Number(body?.code ?? -1), message: String(body?.message ?? 'no result in the answer') } };
}

const hasResult = (r: RpcRes | undefined): boolean => !!r && r.result !== undefined && !r.error;

type Refusal = { message: string; data?: unknown };
/** The error of a refusal that is not a list of answers (a text body, one error object, or a bare {code, message}). */
function refusalOf(res: unknown): Refusal | null {
  if (typeof res === 'string') return { message: res.slice(0, 500) };
  if (!res || typeof res !== 'object' || Array.isArray(res)) return null;
  const o = res as { error?: unknown; message?: unknown; data?: unknown };
  if (typeof o.error === 'string') return { message: o.error.slice(0, 500) };
  const e = (o.error && typeof o.error === 'object' ? o.error : o) as { message?: unknown; data?: unknown };
  return typeof e.message === 'string' ? { message: e.message.slice(0, 500), data: e.data } : null;
}
/** The limit a size refusal names: the first number after its words, else one in its data ("Exceeded max limit of 10"). */
function limitOf(e: Refusal): number | null {
  const named = capIn(e.message);
  if (named !== null) return named;
  const n = typeof e.data === 'string' && /limit|max|exceed/i.test(e.data) ? e.data.match(/\d{1,5}/) : null;
  return n && Number(n[0]) >= 1 ? Number(n[0]) : null;
}
/**
 * A refusal of a whole batch for its size (any status), with the limit it names (null: none): one error, or text,
 * naming a batch limit, or a list in which every answer is such a refusal (drpc, with HTTP 400). A revert or another
 * EVM failure is never one, whatever its words. Null when the answer is no such refusal.
 */
function sizeRefusal(res: unknown): { cap: number | null } | null {
  const refuses = (e: Refusal | null): e is Refusal => !!e && BATCH_LIMIT.test(e.message) && !EXECUTION.test(e.message);
  if (!Array.isArray(res)) {
    const e = refusalOf(res);
    return refuses(e) ? { cap: limitOf(e) } : null;
  }
  const errs = res.map((r): Refusal | null => {
    const e = (r as { error?: { message?: unknown; data?: unknown } } | null)?.error;
    return e ? { message: String(e.message ?? ''), data: e.data } : null;
  });
  if (!errs.length || !errs.every(refuses)) return null;
  let cap: number | null = null;
  for (const e of errs as Refusal[]) {
    const n = limitOf(e);
    if (n !== null) cap = cap === null ? n : Math.min(cap, n);
  }
  return { cap };
}
/** Whether an answer (one, or a list) says the node lacks the state asked for. */
const saysNoState = (res: unknown): boolean =>
  (Array.isArray(res) ? res : [res]).some((r) => {
    const m = (r as RpcRes | null)?.error?.message;
    return typeof m === 'string' && !REVERT.test(m) && NO_STATE.test(m);
  });

/**
 * The answer an item keeps when no endpoint is left to ask: an error that is not about the request (the node lacks
 * the state, an endpoint's refusal) as code -32002, never code 3 (callers read 3 as a revert); none at all says so.
 */
function settled(r: RpcRes | undefined): RpcRes {
  if (!r) return { error: { code: -32002, message: 'no RPC endpoint left that can serve this request' } };
  const e = r.error;
  if (!e || EXECUTION.test(String(e.message ?? ''))) return r;
  return { error: { code: -32002, message: redact(String(e.message ?? 'no answer')).slice(0, 300) } };
}

const sharedRates = new Map<string, Rate>();
const rateFor = (id: string, r: RateSpec): Rate => {
  let s = sharedRates.get(id);
  if (!s) {
    s = { pacer: new Pacer(r.start), max: r.max, min: r.min, cutAt: 0 };
    sharedRates.set(id, s);
  }
  return s;
};

/** Forget the shared rates (tests): pools created afterwards start at the configured rates again. */
export const resetRpcRates = () => sharedRates.clear();

/** The operator of a public endpoint (its registrable domain): its endpoints on every chain share one pacer. */
const providerOf = (url: string): string => {
  try {
    return new URL(url).hostname.split('.').slice(-2).join('.');
  } catch {
    return url;
  }
};
/** A public endpoint's label: its host and path (a public URL holds no secret). */
const publicLabel = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url;
  }
};
const sameUrl = (a: string, b: string) => a.replace(/\/+$/, '').toLowerCase() === b.replace(/\/+$/, '').toLowerCase();

/** Whether `e` keeps the state of block n (null: asked by hash, of unknown age) as far as the pool knows at time t. */
function keepsState(e: Endpoint, n: number | null, t: number): boolean {
  if (e.archive === false) return false;
  if (n === null ? e.historyFrom > 0 : n < e.historyFrom) return false;
  return !(e.noStateUntil > t && (n === null || n <= e.noStateTo));
}
/** A keyed endpoint that dropped or rate-limited items (or answered HTTP 429) lately: its provider is refusing work. */
const rateLimited = (e: Endpoint, t: number): boolean => t - e.rate.cutAt < RATE_LIMITED_MS;
/** What answers taught about an endpoint's limits, forgotten once LEARNED_FOR_MS passed: its defaults again. */
function forgetLimits(e: Endpoint, t: number) {
  if ((e.batchLearned || e.bodyLearned) && t >= e.learnedUntil) {
    e.maxBatch = e.baseBatch;
    e.maxBody = e.baseBody;
    e.batchLearned = e.bodyLearned = false;
  }
}
/**
 * The free endpoint (not cooling down; a public one with no post in flight) whose pacer frees up first, the first of
 * the list on ties; null when none is free.
 */
function soonest(list: Endpoint[], t: number): Endpoint | null {
  let best: Endpoint | null = null;
  for (const e of list) {
    if (e.coolUntil > t || (e.tier === 'public' && e.inFlight > 0)) continue;
    if (!best || Math.max(t, e.pacer.next) < Math.max(t, best.pacer.next)) best = e;
  }
  return best;
}
const coolest = (list: Endpoint[]): Endpoint => list.reduce((a, b) => (a.coolUntil < b.coolUntil ? a : b));

/** What a post's requests need from an endpoint. */
type Need = {
  /** They read state at an old block: the oldest of them (null: one asked by hash). */
  history?: boolean;
  block?: number | null;
  /** Endpoints that could not answer them: never asked for them again. */
  avoid?: ReadonlySet<Endpoint>;
  /**
   * Times a keyed endpoint dropped or rate-limited them (fallback; 0: none): once, a keyed endpoint that was not
   * rate-limited lately takes them, else a public one; twice or more, a public one first.
   */
  reask?: number;
  /** The size of the first of them (bytes): an endpoint whose maxBody is smaller cannot take it. */
  bytes?: number;
};
type Sent = { kind: 'answer'; res: any } | { kind: 'too-large' } | { kind: 'failed'; error: unknown } | { kind: 'held' };
/**
 * A caller's limit on what one read may post, re-sends and head re-checks included. It is asked twice for each post:
 * with 0 before the endpoint's cool-down and pacing (may the read go on at all?), then with the post's item count right
 * before it is sent (counted when it answers true). When it answers false the post is not sent, and no other is tried
 * for those items: batch() returns them unanswered (NOT_SENT), call() throws (notSent).
 */
export type PostGate = (items: number) => boolean;
const NOT_SENT: RpcRes = { error: { code: -1, message: 'not sent: the caller stopped the read' } };
/**
 * What an item's answer means: an answer; dropped (asked again later); sent again in smaller posts; asked elsewhere
 * now, because the endpoint lacks that state (noState: the block), lags behind the head (lag), refused it (refused: a
 * public endpoint's error not about the request), or none of these: a second opinion (a public endpoint's "no such
 * block" past the head the pool knows).
 */
type Verdict = { kind: 'answer' } | { kind: 'drop' } | { kind: 'split' } | { kind: 'elsewhere'; noState?: number; lag?: boolean; refused?: boolean };
type Part = { items: number[]; fails: number };

/** Run `fn` on the parts of a queue that `fn` may add to (at the front), at most `n` at once; rejects on the first error. */
function drain(initial: Part[], n: number, fn: (part: Part, add: (p: Part) => void) => Promise<void>): Promise<void> {
  const queue = [...initial];
  return new Promise<void>((resolve, reject) => {
    let active = 0;
    let done = false;
    const pump = () => {
      while (!done && active < n && queue.length) {
        const part = queue.shift()!;
        active++;
        fn(part, add).then(
          () => {
            active--;
            pump();
          },
          (e) => {
            done = true;
            reject(e);
          },
        );
      }
      if (!done && !active && !queue.length) {
        done = true;
        resolve();
      }
    };
    const add = (p: Part) => {
      queue.unshift(p);
      pump();
    };
    pump();
  });
}

const postFailed = (chainId: number, e: unknown) => Object.assign(new Error(`rpc request on chain ${chainId} failed: ${redact(errText(e))}`), { status: 502 });

export type RpcPoolOptions = {
  /** Use only the configured Infura project IDs and their shared pacing. */
  infuraOnly?: boolean;
  /** BLAST_PUBLIC_RPC for this pool (default: the environment's). */
  publicRpc?: PublicRpcMode;
  /** Its public endpoints (default: the chain's publicRpcs). */
  publicRpcs?: readonly PublicRpc[];
  /** How long a public endpoint may take to answer a post (default PUBLIC_TIMEOUT_MS; tests shorten it). */
  publicTimeoutMs?: number;
  /** How long a keyed endpoint may take to answer a post (default KEYED_TIMEOUT_MS, 60 s). */
  keyedTimeoutMs?: number;
  /** Times a post that failed as a whole is tried again (default POST_RETRIES, 5). */
  postRetries?: number;
};

export class RpcPool {
  readonly chainId: number;
  readonly publicRpc: PublicRpcMode;
  endpoints: Endpoint[] = [];
  private rr = 0;
  /** The largest post batch() sends now, and how many at once: shrunk after a post with drops, restored by whole ones. */
  private postSize = MAX_POST;
  private postsInFlight = BATCH_POSTS_IN_FLIGHT;
  private whole = 0;
  private shrunkAt = 0;
  private readonly hasKeyed: boolean;
  private readonly publicTimeoutMs: number;
  private readonly keyedTimeoutMs: number;
  private readonly postRetries: number;
  /** The highest head seen (eth_blockNumber, the 'latest' block) and when, and the highest block known to exist. */
  private head: number | null = null;
  private headSeenAt = 0;
  private known = -1;
  private headAskedAt = 0;
  private headCheck: Promise<void> | null = null;

  constructor(chainId = DEFAULT_CHAIN, opts: RpcPoolOptions = {}) {
    const chain = getChain(chainId);
    this.chainId = chainId;
    this.publicRpc = opts.infuraOnly ? 'off' : opts.publicRpc ?? config.publicRpc;
    this.publicTimeoutMs = opts.publicTimeoutMs ?? PUBLIC_TIMEOUT_MS;
    this.keyedTimeoutMs = opts.keyedTimeoutMs !== undefined && opts.keyedTimeoutMs > 0 ? opts.keyedTimeoutMs : KEYED_TIMEOUT_MS;
    this.postRetries = opts.postRetries !== undefined && Number.isSafeInteger(opts.postRetries) && opts.postRetries >= 0 ? opts.postRetries : POST_RETRIES;
    const add = (url: string, label: string, tier: RpcTier, rate: Rate, more: Partial<Endpoint> = {}) =>
      this.endpoints.push({
        url,
        label,
        tier,
        rate,
        pacer: rate.pacer,
        coolUntil: 0,
        calls: 0,
        items: 0,
        inFlight: 0,
        archive: null,
        historyFrom: 0,
        noStateTo: -1,
        noStateUntil: 0,
        lagUntil: 0,
        maxBatch: MAX_POST,
        maxBody: Infinity,
        baseBatch: MAX_POST,
        baseBody: Infinity,
        batchLearned: false,
        bodyLearned: false,
        learnedUntil: 0,
        okBody: 0,
        failStreak: 0,
        cooldowns: 0,
        why: {},
        ...more,
      });
    config.infuraIds.forEach((id, i) => add(`https://${chain.infura}.infura.io/v3/${id}`, `infura#${i + 1}`, 'keyed', rateFor(`infura#${i + 1}`, INFURA_RATE)));
    const extra = opts.infuraOnly ? [] : [...new Set([...(chainId === 1 ? config.rpcUrls : []), ...(config.rpcUrlsByChain[chainId] ?? [])])];
    extra.forEach((u, i) => add(u, `rpc#${i + 1}`, 'keyed', rateFor(`url ${u}`, URL_RATE)));
    if (this.publicRpc !== 'off')
      for (const p of opts.publicRpcs ?? chain.publicRpcs) {
        const cap = Math.max(1, Math.floor(p.maxBatch) || 1);
        const body = p.maxBody && p.maxBody > 0 ? p.maxBody : Infinity;
        // A public default the user listed stays theirs (keyed), with what is known about its limits.
        const mine = this.endpoints.find((e) => sameUrl(e.url, p.url));
        if (mine) {
          mine.maxBatch = mine.baseBatch = Math.min(mine.maxBatch, cap);
          mine.maxBody = mine.baseBody = Math.min(mine.maxBody, body);
        } else
          add(p.url, publicLabel(p.url), 'public', rateFor(`public ${providerOf(p.url)}`, PUBLIC_RATE), {
            archive: p.archive,
            historyFrom: p.historyFrom ?? 0,
            maxBatch: cap,
            baseBatch: cap,
            maxBody: body,
            baseBody: body,
          });
      }
    if (!this.endpoints.length)
      throw new Error(`No RPC configured for ${chain.name} (set INFURA_PROJECT_IDS, or RPC_URLS_${chainId}, in .env${this.publicRpc === 'off' ? '; BLAST_PUBLIC_RPC is off' : ''})`);
    this.hasKeyed = this.endpoints.some((e) => e.tier === 'keyed');
  }

  /** Fallback with both tiers: items a keyed endpoint dropped may go to a public one (see pick()). */
  private get fallbackPublic(): boolean {
    return this.publicRpc === 'fallback' && this.hasKeyed && this.endpoints.some((e) => e.tier === 'public');
  }

  /**
   * The endpoint for the next post (see the class comment), in turn on ties, and why it is a public one; null when no
   * endpoint may take it (every one that keeps the state asked for could not answer these requests, or cannot take a
   * request that large).
   */
  private pick(need: Need): { ep: Endpoint; why: Why } | null {
    const t = Date.now();
    const n = this.endpoints.length;
    const cands: Endpoint[] = [];
    const lagging: Endpoint[] = [];
    for (let i = 0; i < n; i++) {
      const e = this.endpoints[(this.rr + i) % n];
      forgetLimits(e, t);
      if (need.avoid?.has(e)) continue;
      if (need.history && !keepsState(e, need.block ?? null, t)) continue;
      if (need.bytes !== undefined && need.bytes > e.maxBody) continue;
      // A public endpoint seen lagging serves reads at old blocks only (their state does not change), unless no other can.
      if (!need.history && e.lagUntil > t) lagging.push(e);
      else cands.push(e);
    }
    this.rr++;
    if (!cands.length) cands.push(...lagging);
    if (!cands.length) return null;
    const keyed = cands.filter((e) => e.tier === 'keyed');
    if (this.publicRpc === 'on' || !keyed.length) {
      const ep = soonest(cands, t) ?? coolest(cands);
      return { ep, why: ep.tier === 'keyed' ? 'keyed' : keyed.length ? 'peer' : 'only' };
    }
    const pub = cands.filter((e) => e.tier === 'public');
    const k = soonest(keyed, t);
    if (!k) {
      // Every keyed endpoint is cooling down: a free public one, else whichever cools down first (no second post to a
      // public endpoint that has one in flight).
      const p = soonest(pub, t);
      if (p) return { ep: p, why: 'cooling' };
      const idle = cands.filter((e) => e.tier === 'keyed' || !e.inFlight);
      const ep = coolest(idle.length ? idle : cands);
      return { ep, why: ep.tier === 'keyed' ? 'keyed' : 'cooling' };
    }
    if (need.reask) {
      // Items a keyed endpoint dropped or rate-limited: once, a keyed endpoint whose provider is not refusing work takes
      // them (whenever its pacer frees up), and a public one only when every keyed endpoint was rate-limited lately;
      // dropped twice (the keyed tier is overloaded, or a project's quota is spent), a free public one first.
      if (need.reask < 2) {
        const calm = soonest(
          keyed.filter((e) => !rateLimited(e, t)),
          t,
        );
        if (calm) return { ep: calm, why: 'keyed' };
      }
      const p = soonest(pub, t);
      if (p) return { ep: p, why: 'reask' };
    }
    // The pool's own pacing never sends a post public: only when every keyed endpoint was rate-limited lately (or is
    // cooling down) and the soonest would hold it past BLAST_PUBLIC_RPC_AFTER_MS, while a public one is free sooner.
    const wait = k.pacer.next - t;
    if (wait > config.publicRpcAfterMs && keyed.every((e) => e.coolUntil > t || rateLimited(e, t))) {
      const p = soonest(pub, t);
      if (p && p.pacer.next - t < wait) return { ep: p, why: 'busy' };
    }
    return { ep: k, why: 'keyed' };
  }

  /**
   * The provider dropped or rate-limited items: halve the endpoint's rate and the pool's post size (each at most once a
   * second, so the posts in flight during one overload count once), and send one post at a time. A public endpoint's
   * limit says nothing about what the keyed ones take: while the pool has keyed endpoints, only its own rate moves.
   * A keyed endpoint counts as rate-limited for RATE_LIMITED_MS after (rate.cutAt).
   */
  private throttled(ep: Endpoint) {
    const t = Date.now();
    if (t - ep.rate.cutAt >= 1000) {
      ep.rate.cutAt = t;
      ep.pacer.slowDown(2, 1000 / ep.rate.min);
    }
    if (ep.tier === 'public' && this.hasKeyed) return;
    if (t - this.shrunkAt >= 1000) {
      this.shrunkAt = t;
      this.postSize = Math.max(MIN_POST, Math.floor(this.postSize / 2));
    }
    this.postsInFlight = 1;
    this.whole = 0;
  }

  /** A post came back whole: a little faster, and after a few in a row, larger posts and more of them at once again. */
  private kept(ep: Endpoint) {
    ep.pacer.speedUp(RATE_STEP, ep.rate.max);
    if (ep.tier === 'public' && this.hasKeyed) return;
    if (++this.whole < WHOLE_TO_GROW) return;
    this.whole = 0;
    this.postSize = Math.min(MAX_POST, this.postSize * 2);
    this.postsInFlight = Math.min(BATCH_POSTS_IN_FLIGHT, this.postsInFlight + 1);
  }

  /** A post failed as a whole: the endpoint cools down (a public one longer, doubling with each failure in a row). */
  private failed(ep: Endpoint, kind: keyof typeof PUBLIC_COOL, attempt: number) {
    const t = Date.now();
    ep.cooldowns++;
    if (ep.tier === 'keyed') {
      ep.coolUntil = t + 2_000 * (attempt + 1);
      return;
    }
    ep.failStreak++;
    ep.coolUntil = t + Math.min(PUBLIC_COOL_MAX, PUBLIC_COOL[kind] * 2 ** Math.min(ep.failStreak - 1, 10));
  }

  /** The endpoint refused a post of `sent` items for its size: its cap goes below that (to `cap` when it named one). */
  private learnCap(ep: Endpoint, cap: number | null, sent: number) {
    const c = Math.max(1, Math.min(cap ?? Math.floor(sent / 2), sent - 1));
    if (c < ep.maxBatch) {
      ep.maxBatch = c;
      ep.batchLearned = true;
      ep.learnedUntil = Date.now() + LEARNED_FOR_MS;
    }
  }

  /** The endpoint refused a request body of `bytes` for its size: its limit goes to half that, not below what it answered. */
  private learnBody(ep: Endpoint, bytes: number) {
    const c = Math.max(ep.okBody, MIN_BODY, Math.floor(bytes / 2));
    if (c < ep.maxBody) {
      ep.maxBody = c;
      ep.bodyLearned = true;
      ep.learnedUntil = Date.now() + LEARNED_FOR_MS;
    }
  }

  /** The endpoint lacks the state of block n (Infinity: of any old block) and older ones, for a while. */
  private lacksState(ep: Endpoint, n: number) {
    const t = Date.now();
    ep.noStateTo = ep.noStateUntil > t ? Math.max(ep.noStateTo, n) : n;
    ep.noStateUntil = t + NO_STATE_FOR[ep.tier];
  }

  /** A public endpoint lags behind the head: only reads at old blocks for LAG_FOR_MS (a keyed one is only avoided per item). */
  private lagged(ep: Endpoint) {
    if (ep.tier === 'public') ep.lagUntil = Date.now() + LAG_FOR_MS;
  }

  /** A head `ep` reported (eth_blockNumber, the 'latest' block). A public endpoint far behind lags: its head says nothing about the chain's. */
  private sawHead(n: number, ep?: Endpoint) {
    if (!Number.isSafeInteger(n) || n <= 0) return;
    if (ep?.tier === 'public' && this.head !== null && n < this.head - HISTORY_MARGIN) {
      this.lagged(ep);
      return;
    }
    if (this.head === null || n >= this.head) this.headSeenAt = Date.now();
    this.head = Math.max(this.head ?? 0, n);
    this.known = Math.max(this.known, n);
  }

  /** Whether the head is unknown or older than HEAD_RECHECK_MS (a pinned 'latest' read asks it again first). */
  private get headStale(): boolean {
    return this.head === null || Date.now() - this.headSeenAt > HEAD_RECHECK_MS;
  }

  /**
   * Ask the head again (at most every HEAD_RECHECK_MS; callers in the meantime share the one request). `gate`: the
   * gate of the read that needs it, which the re-check passes like the read's own posts.
   */
  private refreshHead(gate?: PostGate): Promise<void> {
    if (this.headCheck) return this.headCheck;
    if (Date.now() - this.headAskedAt < HEAD_RECHECK_MS) return Promise.resolve();
    this.headAskedAt = Date.now();
    this.headCheck = this.blockNumber({ gate })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.headCheck = null;
      });
    return this.headCheck;
  }

  /** Whether a request reads state at an old block (more than HISTORY_MARGIN below the head; any numbered one before the pool saw a head). */
  private historical(req: RpcReq): boolean {
    const b = stateBlock(req);
    if (b === null) return false;
    if (b === 'hash' || this.head === null) return true;
    return b < this.head - HISTORY_MARGIN;
  }

  /** The 'latest' state read `req` as sent to `ep`: pinned below the head for a public endpoint (see the class comment). */
  private sendable(req: RpcReq, ep: Endpoint, latest: boolean): RpcReq {
    return latest && ep.tier === 'public' && this.head !== null ? atBlock(req, toHex(Math.max(0, this.head - PIN_BACK))) : req;
  }

  /**
   * What an item's answer from `ep` means (see the class comment). `batched`: it came in a post of several; `gate`: the
   * read's (a head re-check passes it).
   */
  private async verdict(r: RpcRes | undefined, req: RpcReq, ep: Endpoint, batched: boolean, gate?: PostGate): Promise<Verdict> {
    if (!r) return { kind: 'drop' };
    const e = r.error;
    if (!e) {
      // A public endpoint's head far behind the pool's: it lags (a stuck node), and its head is no answer.
      const behind = req.method === 'eth_blockNumber' && ep.tier === 'public' && this.head !== null && Number(r.result) < this.head - HISTORY_MARGIN;
      if (behind) return { kind: 'elsewhere', lag: true };
      // A block looked up and answered null: for one the pool knows exists, this endpoint lags behind (or lacks that
      // part); for one past the head, see pastHead().
      const n = r.result === null ? lookupBlock(req) : null;
      if (n !== null) {
        if (n > this.known) await this.refreshHead(gate);
        if (n <= this.known) return { kind: 'elsewhere', lag: true };
        return this.pastHead(ep);
      }
      return { kind: 'answer' };
    }
    const msg = String(e.message ?? '');
    // The EVM ran it and it failed: an answer about the request, whatever its words (a revert reason may quote a limit).
    if (EXECUTION.test(msg)) return { kind: 'answer' };
    if (isRateLimited(r)) return { kind: 'drop' };
    // Some items of a batch refused for its size (a whole refusal is caught as the post comes back): sent again smaller.
    if (batched && BATCH_LIMIT.test(msg)) return { kind: 'split' };
    const b = stateBlock(req);
    let lacks = NO_STATE.test(msg);
    if (!lacks && typeof b === 'number' && NO_BLOCK.test(msg)) {
      // "header not found" for a block that exists: this node lags or lacks it; for one past the head, see pastHead().
      if (b > this.known) await this.refreshHead(gate);
      if (b > this.known) return this.pastHead(ep);
      lacks = true;
    }
    if (lacks) {
      if (typeof b === 'number' && !this.historical(req)) await this.refreshHead(gate);
      if (b !== null && this.historical(req)) return { kind: 'elsewhere', noState: b === 'hash' ? Infinity : b };
      return { kind: 'elsewhere', lag: true };
    }
    if (ep.tier === 'keyed') return { kind: 'answer' };
    return { kind: 'elsewhere', refused: true };
  }

  /**
   * "No such block" for a block past the head the pool knows (asked again): a keyed endpoint's is the answer. A public
   * one's is asked elsewhere, at no cost to it (no cool-down, no lag): it may only lag behind a head the pool has not
   * seen, and when every endpoint says so, the last answer stands (block() then throws notFound).
   */
  private pastHead(ep: Endpoint): Verdict {
    return ep.tier === 'keyed' ? { kind: 'answer' } : { kind: 'elsewhere' };
  }

  /** One HTTP post to one endpoint, paced by its item count, unless `gate` holds it. Never retried here. */
  private async postOnce(ep: Endpoint, body: unknown, attempt: number, why: Why, gate?: PostGate): Promise<Sent> {
    // Counted before the first await, so a pick() made meanwhile sees this endpoint busy.
    ep.inFlight++;
    try {
      const batched = Array.isArray(body);
      const items = batched ? Math.max(1, (body as unknown[]).length) : 1;
      const text = JSON.stringify(body);
      // A read its caller has stopped waits for nothing: no cool-down, no pacer slot.
      if (gate && !gate(0)) return { kind: 'held' };
      if (ep.coolUntil > Date.now()) await sleep(ep.coolUntil - Date.now());
      await ep.pacer.take(items);
      if (gate && !gate(items)) return { kind: 'held' };
      ep.calls++;
      ep.items += items;
      if (ep.tier === 'public') ep.why[why] = (ep.why[why] ?? 0) + items;
      const timeoutMs = ep.tier === 'public' ? this.publicTimeoutMs : this.keyedTimeoutMs;
      const sentAt = Date.now();
      let status: number;
      let res: any;
      try {
        ({ status, body: res } = await fetchJson(ep.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text, timeoutMs }));
      } catch (e) {
        if (ep.tier === 'public') this.failed(ep, Date.now() - sentAt >= timeoutMs - 50 ? 'timeout' : 'error', attempt);
        return { kind: 'failed', error: e };
      }
      if (status < 300 && res !== null && typeof res === 'object') ep.okBody = Math.max(ep.okBody, text.length);
      // Refused for its size: an HTTP 413 (a batch's size, else the body's), a refusal naming a batch limit, or a public
      // endpoint's 403 page to a body larger than any it answered (its limit on a request's size).
      if (status === 413) {
        if (batched) this.learnCap(ep, limitOf(refusalOf(res) ?? { message: '' }), items);
        else this.learnBody(ep, text.length);
        return { kind: 'too-large' };
      }
      const refusal = batched ? sizeRefusal(res) : null;
      if (refusal) {
        this.learnCap(ep, refusal.cap, items);
        return { kind: 'too-large' };
      }
      if (status === 403 && ep.tier === 'public' && typeof res === 'string' && text.length > Math.max(ep.okBody, MIN_BODY)) {
        this.learnBody(ep, text.length);
        return { kind: 'too-large' };
      }
      if (status === 429 || status >= 500) {
        if (status === 429) this.throttled(ep);
        this.failed(ep, status === 429 ? 'rate' : 'error', attempt);
        return { kind: 'failed', error: new Error(`HTTP ${status}`) };
      }
      // A public endpoint's other refusals (401, 402, 403, 404 ..., a page or JSON) fail the post, unless they are
      // answers saying the node lacks the state asked for (publicnode answers a single historical request with a 403
      // that says so).
      if (status >= 400 && ep.tier === 'public' && !saysNoState(res)) {
        this.failed(ep, 'refused', attempt);
        return { kind: 'failed', error: new Error(`HTTP ${status}`) };
      }
      if (typeof res !== 'object' || res === null) {
        this.failed(ep, 'error', attempt);
        return { kind: 'failed', error: new Error(`HTTP ${status}`) };
      }
      return { kind: 'answer', res };
    } finally {
      ep.inFlight--;
    }
  }

  /**
   * One HTTP post (a single request), paced by its item count, tried on another endpoint when it fails: up to `retries`
   * more times, where a refusal for its size, or a public endpoint's failure while the pool has keyed endpoints, does
   * not count (that endpoint is avoided for this request from then on, and the keyed endpoints come first). A state
   * read at 'latest' sent to a public endpoint is pinned below the head. Returns the answer, its endpoint and the
   * request as sent. Throws when it fails as a whole; `noEndpoint` when no endpoint was left to ask; `notSent` when
   * `gate` held it.
   */
  private async post(
    body: { jsonrpc: string; id: number; method: string; params: unknown[] },
    retries = this.postRetries,
    need: Need = {},
    gate?: PostGate,
  ): Promise<{ res: any; ep: Endpoint; sent: RpcReq }> {
    const req: RpcReq = { method: body.method, params: body.params };
    const latest = readsLatest(req);
    const avoid = new Set(need.avoid ?? []);
    const ask: Need = { ...need, avoid };
    let lastErr: unknown;
    for (let attempt = 0; ; ) {
      let got = this.pick(ask);
      if (got?.ep.tier === 'public' && latest && this.headStale) {
        await this.refreshHead(gate);
        got = this.pick(ask);
      }
      if (!got) {
        // The message only (a stack would disclose local paths to API clients); 502: an upstream failed.
        const none = () => Object.assign(new Error(`rpc request on chain ${this.chainId} failed: no RPC endpoint left that can serve it`), { status: 502 });
        throw Object.assign(lastErr === undefined ? none() : postFailed(this.chainId, lastErr), { noEndpoint: true });
      }
      const { ep, why } = got;
      const sentReq = this.sendable(req, ep, latest);
      const sent = await this.postOnce(ep, { ...body, params: sentReq.params }, attempt, why, gate);
      if (sent.kind === 'answer') return { res: sent.res, ep, sent: sentReq };
      if (sent.kind === 'held') throw Object.assign(new Error(`rpc request on chain ${this.chainId} not sent: the caller stopped the read`), { status: 503, notSent: true });
      lastErr = sent.kind === 'failed' ? sent.error : new Error('the request is too large for the endpoint');
      if (sent.kind === 'too-large' || (ep.tier === 'public' && this.hasKeyed)) {
        avoid.add(ep);
        ask.reask = 0;
        continue;
      }
      if (attempt >= retries) throw postFailed(this.chainId, lastErr);
      await sleep(200 * 2 ** Math.min(attempt, 4));
      attempt++;
    }
  }

  /**
   * One request. A rate-limited answer is asked again (up to CALL_REASKS times, with a growing pause); one saying the
   * node lacks the state or the block (or a public endpoint's refusal) is asked on another endpoint; other errors
   * throw. A block lookup that no endpoint left has answers null. `gate`: see PostGate.
   */
  async call<T = any>(method: string, params: unknown[], opts: { gate?: PostGate } = {}): Promise<T> {
    const req: RpcReq = { method, params };
    const b = stateBlock(req);
    const avoid = new Set<Endpoint>();
    const need: Need = { history: this.historical(req), block: typeof b === 'number' ? b : null, avoid, bytes: sizeOf(req) };
    let last: RpcRes | null = null;
    for (let attempt = 0; ; ) {
      let got: { res: any; ep: Endpoint; sent: RpcReq };
      try {
        got = await this.post({ jsonrpc: '2.0', id: 1, method, params }, this.postRetries, need, opts.gate);
      } catch (e) {
        // No endpoint left that could answer: the last answer stands (an error not about the request; a lookup's null).
        if (last && (e as { noEndpoint?: boolean }).noEndpoint) {
          if (last.error) throw new Error(`${method}: ${redact(last.error.message)}`);
          return last.result as T;
        }
        throw e;
      }
      const { res: body, ep, sent } = got;
      const res = asResponse(body);
      const v = await this.verdict(res, sent, ep, false, opts.gate);
      if (v.kind === 'drop' && attempt < CALL_REASKS) {
        this.throttled(ep);
        if (ep.tier === 'keyed' && this.fallbackPublic) need.reask = (need.reask ?? 0) + 1;
        await sleep(500 * 2 ** attempt);
        attempt++;
        continue;
      }
      if (v.kind === 'elsewhere') {
        avoid.add(ep);
        if (v.noState !== undefined) this.lacksState(ep, v.noState);
        else if (v.lag) this.lagged(ep);
        else if (v.refused) this.failed(ep, 'refused', 0);
        last = settled(res);
        continue;
      }
      ep.failStreak = 0;
      if (res.error) throw new Error(`${method}: ${redact(res.error.message)}`);
      this.kept(ep);
      if (method === 'eth_blockNumber') this.sawHead(Number(res.result), ep);
      return res.result as T;
    }
  }

  /**
   * Batch requests: posts of at most `size` items (and at most the pool's current post size, and the endpoint's caps),
   * a few in flight; every post waits for its endpoint's pacer, one slot per item. Result order matches the input;
   * per-request errors are returned, not thrown. Items a provider drops or rate-limits are asked again (up to 3 more
   * times, in smaller posts, one at a time, with a growing pause): Infura answers the items of a batch that exceed its
   * per-second credit limit with id-less -32005 errors, so they match no request. Items an endpoint could not serve
   * (see the class comment) are asked on another one at once. What is still unanswered after that comes back as
   * `{error: {code: -1, message: 'missing response'}}` (or the rate-limit error, or code -32002 when no endpoint left
   * could serve it): no answer, never to be read as one. Throws when a post fails as a whole on the keyed endpoints
   * (HTTP errors on every one it was tried on; a public endpoint's failures do not count while there are keyed ones).
   * `gate` (see PostGate): the items of a post it holds come back unanswered too, and are not asked again.
   */
  async batch(reqs: RpcReq[], size = 50, opts: { gate?: PostGate } = {}): Promise<RpcRes[]> {
    const out: RpcRes[] = new Array(reqs.length);
    const blocks = reqs.map(stateBlock);
    const hist = reqs.map((r) => this.historical(r));
    const latest = reqs.map(readsLatest);
    const sizes = reqs.map(sizeOf);
    const avoid = new Map<number, Set<Endpoint>>();
    const avoidOf = (i: number) => {
      let s = avoid.get(i);
      if (!s) avoid.set(i, (s = new Set()));
      return s;
    };
    /** Times a keyed endpoint dropped or rate-limited each item (fallback): see Need.reask. */
    const reask = new Map<number, number>();
    let todo = reqs.map((_, i) => i);
    for (let attempt = 0; attempt < 4 && todo.length; attempt++) {
      if (attempt) await sleep(500 * 2 ** (attempt - 1));
      const dropped: number[] = [];
      const per = Math.max(1, Math.min(size, this.postSize, attempt ? 25 : MAX_POST));
      // Old-state reads apart from the rest (fewer endpoints keep their state), and items a keyed endpoint dropped apart.
      const groups = new Map<string, number[]>();
      for (const i of todo) {
        const k = `${hist[i] ? 'h' : ''}${Math.min(2, reask.get(i) ?? 0)}`;
        const g = groups.get(k);
        if (g) g.push(i);
        else groups.set(k, [i]);
      }
      const parts: Part[] = [];
      for (const g of groups.values()) for (const items of chunk(g, per)) parts.push({ items, fails: 0 });
      await drain(parts, attempt ? 1 : this.postsInFlight, async (part, add) => {
        let oldest: number | null = Infinity;
        for (const i of part.items) {
          const b = blocks[i];
          if (b === 'hash') oldest = null;
          else if (oldest !== null && typeof b === 'number') oldest = Math.min(oldest, b);
        }
        const skip = new Set<Endpoint>();
        for (const i of part.items) for (const e of avoid.get(i) ?? []) skip.add(e);
        const need: Need = { history: hist[part.items[0]], block: oldest === Infinity ? null : oldest, avoid: skip, reask: reask.get(part.items[0]) ?? 0, bytes: sizes[part.items[0]] };
        let got = this.pick(need);
        // 'latest' reads go to a public endpoint pinned below a head no older than HEAD_RECHECK_MS: ask it first if need be.
        if (got?.ep.tier === 'public' && this.headStale && part.items.some((i) => latest[i])) {
          await this.refreshHead(opts.gate);
          got = this.pick(need);
        }
        if (!got) {
          // No endpoint left that could answer them: each keeps the answer it got, as no answer.
          for (const idx of part.items) out[idx] = settled(out[idx]);
          return;
        }
        const { ep, why } = got;
        // The post: at most the endpoint's caps in items and bytes (the first item always fits: pick() checked).
        const take: number[] = [];
        const sentReqs: RpcReq[] = [];
        let bytes = 2;
        for (const idx of part.items) {
          if (take.length >= ep.maxBatch) break;
          const r = this.sendable(reqs[idx], ep, latest[idx]);
          if (ep.maxBody !== Infinity) {
            const b = JSON.stringify({ jsonrpc: '2.0', id: take.length, method: r.method, params: r.params }).length + 1;
            if (take.length && bytes + b > ep.maxBody) break;
            bytes += b;
          }
          take.push(idx);
          sentReqs.push(r);
        }
        const payload = sentReqs.map((r, i) => ({ jsonrpc: '2.0', id: i, method: r.method, params: r.params }));
        const single = ep.maxBatch === 1;
        // Started before the rest of the part is queued, so this post takes its pacer slot first.
        const sending = this.postOnce(ep, single ? payload[0] : payload, part.fails, why, opts.gate);
        if (take.length < part.items.length) add({ items: part.items.slice(take.length), fails: part.fails });
        const sent = await sending;
        if (sent.kind === 'held') {
          for (const idx of take) out[idx] = NOT_SENT;
          return;
        }
        if (sent.kind === 'failed') {
          if (ep.tier === 'public' && this.hasKeyed) {
            // A public endpoint's failure: these items avoid it for the rest of this call and go to the keyed endpoints
            // first; it does not count against the part's retries (the keyed tier stays the backstop).
            for (const idx of take) {
              avoidOf(idx).add(ep);
              reask.delete(idx);
            }
            add({ items: take, fails: part.fails });
            return;
          }
          if (part.fails >= this.postRetries) throw postFailed(this.chainId, sent.error);
          await sleep(200 * 2 ** Math.min(part.fails, 4));
          add({ items: take, fails: part.fails + 1 });
          return;
        }
        if (sent.kind === 'too-large') {
          // Sent again smaller; a single request refused for its size never goes to that endpoint again in this call.
          if (single) avoidOf(take[0]).add(ep);
          add({ items: take, fails: part.fails });
          return;
        }
        const res = sent.res;
        let answers: (RpcRes | undefined)[];
        if (single) answers = [asResponse(res)];
        else if (!Array.isArray(res)) {
          // Some providers answer a failed batch with a single error object: it stands for every item.
          const error = { code: Number(res?.error?.code ?? -1), message: redact(String(res?.error?.message ?? 'batch failed')) };
          answers = take.map(() => ({ error }));
        } else {
          const byId = new Map<number, RpcRes>(res.filter((r: any) => r && typeof r.id === 'number').map((r: any) => [r.id, r]));
          answers = take.map((_, i) => byId.get(i));
        }
        const verdicts = await Promise.all(take.map((_, i) => this.verdict(answers[i], sentReqs[i], ep, !single, opts.gate)));
        let lost = 0;
        let refused = 0;
        let lags = 0;
        let answered = 0;
        const split: number[] = [];
        const again: number[] = [];
        take.forEach((idx, i) => {
          const r = answers[i];
          const v = verdicts[i];
          if (v.kind === 'drop') {
            out[idx] = r ?? { error: { code: -1, message: 'missing response' } };
            dropped.push(idx);
            lost++;
            if (ep.tier === 'keyed' && this.fallbackPublic) reask.set(idx, (reask.get(idx) ?? 0) + 1);
            return;
          }
          out[idx] = r!;
          if (v.kind === 'answer') answered++;
          else if (v.kind === 'split') split.push(idx);
          else {
            avoidOf(idx).add(ep);
            if (v.noState !== undefined) this.lacksState(ep, v.noState);
            else if (v.lag) lags++;
            else if (v.refused) refused++;
            again.push(idx);
          }
        });
        // Items refused for the batch's size while others were answered: sent again in smaller posts (only a whole
        // refusal teaches a cap, so one item's words never do).
        if (split.length) add({ items: split, fails: part.fails });
        if (again.length) add({ items: again, fails: part.fails });
        if (lags) this.lagged(ep);
        if (lost) this.throttled(ep);
        else if (!refused && !split.length && !lags) this.kept(ep);
        // A public endpoint that answered a whole post with errors that are not about the requests cools down (longer
        // with each such post in a row); an answer ends its streak of failures.
        if (refused && refused === take.length) this.failed(ep, 'refused', part.fails);
        else if (answered) ep.failStreak = 0;
        for (const [i, idx] of take.entries()) if (reqs[idx].method === 'eth_blockNumber' && hasResult(answers[i])) this.sawHead(Number(answers[i]!.result), ep);
      });
      todo = dropped.sort((x, y) => x - y);
    }
    return out;
  }

  async blockNumber(opts: { gate?: PostGate } = {}): Promise<number> {
    return Number(await this.call<string>('eth_blockNumber', [], opts));
  }

  async block(tag: number | 'latest'): Promise<{ number: number; timestamp: number }> {
    const b = await this.call<any>('eth_getBlockByNumber', [typeof tag === 'number' ? toHex(tag) : tag, false]);
    if (!b) throw Object.assign(new Error(`chain ${this.chainId}: block ${tag} not found`), { notFound: true });
    const out = { number: Number(b.number), timestamp: Number(b.timestamp) };
    if (tag === 'latest') this.sawHead(out.number);
    else if (Number.isSafeInteger(out.number)) this.known = Math.max(this.known, out.number);
    return out;
  }

  /** What batch() sends now: the largest post (items) and the posts in flight (both shrink after drops). */
  postLimits(): { postSize: number; postsInFlight: number } {
    return { postSize: this.postSize, postsInFlight: this.postsInFlight };
  }

  /**
   * Per endpoint: its tier, posts and request items sent, the rate (items per second) its pacer allows now, whether it
   * keeps old state (a public endpoint's defaults; keyed: null, taken to; false while a learned "lacks the state"
   * stands, with the newest block it lacks and for how long), its batch cap and request size limit (and whether an
   * answer taught them), its cool-down, for a keyed endpoint how long it still counts as rate-limited, for a public one
   * how long it still counts as lagging, and the items it was sent by why.
   */
  stats() {
    const t = Date.now();
    return this.endpoints.map((e) => {
      forgetLimits(e, t);
      const lacks = e.noStateUntil > t;
      return {
        chainId: this.chainId,
        endpoint: e.label,
        tier: e.tier,
        calls: e.calls,
        items: e.items,
        ratePerSec: Math.round(e.pacer.perSecond * 10) / 10,
        archive: lacks ? false : e.archive,
        ...(lacks ? { noStateTo: Number.isFinite(e.noStateTo) ? e.noStateTo : null, noStateForMs: e.noStateUntil - t } : {}),
        ...(e.historyFrom ? { historyFrom: e.historyFrom } : {}),
        maxBatch: e.maxBatch,
        maxBatchLearned: e.batchLearned,
        ...(Number.isFinite(e.maxBody) ? { maxBody: e.maxBody, maxBodyLearned: e.bodyLearned } : {}),
        coolingMs: Math.max(0, e.coolUntil - t),
        cooldowns: e.cooldowns,
        ...(e.tier === 'keyed' && rateLimited(e, t) ? { rateLimitedMs: e.rate.cutAt + RATE_LIMITED_MS - t } : {}),
        ...(e.lagUntil > t ? { laggingMs: e.lagUntil - t } : {}),
        ...(e.tier === 'public' ? { why: { ...e.why } } : {}),
      };
    });
  }
}

export const toHex = (n: number | bigint) => `0x${n.toString(16)}`;
export const blockTag = (b: number | 'latest') => (b === 'latest' ? 'latest' : toHex(b));

const pools = new Map<number, RpcPool>();

/** The RPC pool for a chain (default Ethereum), created on first use. */
export function rpc(chainId = DEFAULT_CHAIN): RpcPool {
  let p = pools.get(chainId);
  if (!p) {
    p = new RpcPool(chainId);
    pools.set(chainId, p);
  }
  return p;
}

/** Call counters for every pool created so far. */
export const rpcStats = () => [...pools.values()].flatMap((p) => p.stats());
