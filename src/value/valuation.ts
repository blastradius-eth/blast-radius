import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { errText, redact } from '../config.ts';
import { getChain } from '../chains.ts';
import { kvGet, kvSet, now, stmt, tx } from '../db/db.ts';
import { EXEMPT_COST, httpError, priceSources, valuationAdapters, type AssetOut, type CostCtx, type ValuationAdapter } from '../core/registry.ts';
import { rpc, blockTag, type RpcRes } from '../sources/rpc.ts';
import { getPrices, insidePriceSource, priceReport, type PriceReport } from '../sources/prices.ts';
import { tokensFor } from './tokens.ts';
import { chunk, mapLimit } from '../util/async.ts';
import { log } from '../util/log.ts';

/**
 * Value at risk for a set of contracts on one chain at a block:
 *  - held_usd: the chain's native coin plus that chain's major tokens (tokens.ts) the contract holds, never its own
 *    token (a token's balance of itself is part of its supply, which token_usd already prices)
 *  - token_usd ("issued"): if the contract is itself a priced token, totalSupply × price (what its holders stand to lose)
 *  - plus what registered valuation adapters add to held (valueChain), cached per (chain, address, block, adapter)
 * The value at risk is max(held, issued), never the sum (valueAtRisk): a wrapper or backed token holds what backs its
 * supply (WETH holds the ETH its supply claims), so adding them would count the same money twice.
 *
 * Every value a call returns for one chain is taken at ONE block. A historical block is used as given (values cached
 * per exact block). 'latest' reuses cached values whose block is recent (its time within maxAgeSec, default 6 h):
 * the block that already covers the most of the addresses is chosen and the rest are valued at that same block.
 * When nothing recent is cached, the head (minus 2) is resolved and everything is valued there.
 *
 * A cached value is reused only while it is current: computed under the value rules in force (VALUE_RULES) and with
 * every price source registered now (a row computed before a source existed, or while its feature was not loaded,
 * is valued again). Unknown is never taken for zero: a value whose own-supply price is unknown (a price source failed,
 * timed out or skipped the token), or one with a balance or supply read that got no answer (the RPC dropped or
 * rate-limited it, or the node could not serve the block), is returned for that call only, never cached, and a
 * warning says so.
 */
export type Asset = { symbol: string; amount: number; usd: number };
export type Valuation = { address: string; block: number; heldUsd: number; tokenUsd: number; assets: Asset[] };

/**
 * The value rules a cached valuation was computed under (valuations.rules). Bump it whenever what a stored value
 * means changes (how own supply is priced and capped, which tokens count as held, the value-at-risk rule): rows of an
 * older version are valued again and are not shown as current. 1: v0.1 (own supply priced by DefiLlama only).
 * 2: own supply also priced by registered price sources when DefiLlama has no price (capped at their capUsd) and capped
 * by the sources' caps when it has one; the chain's major tokens priced by DefiLlama only.
 * 3: a balance, balanceOf or totalSupply read that got no answer is unknown, never zero, so such a value is never
 * cached. Rows of rules 2 could hold reads the RPC dropped as zero balances and supplies, so they are valued again.
 */
export const VALUE_RULES = 3;

/** The registered price sources, as a valuation records them (sorted ids). */
const priceSourceIds = (): string[] => priceSources().map((s) => s.id).sort();

/**
 * Whether a cached row is current: computed under VALUE_RULES (or later) and with every price source registered now.
 * A row whose rules or price sources are not recorded (NULL: written outside the core) is taken as it is.
 */
export function isCurrentValuation(row: { rules?: number | null; price_sources?: string | null }, sources: string[] = priceSourceIds()): boolean {
  if ((row.rules ?? VALUE_RULES) < VALUE_RULES) return false;
  if (row.price_sources === null || row.price_sources === undefined) return true;
  const had = new Set(row.price_sources.split(',').filter(Boolean));
  return sources.every((s) => had.has(s));
}

/**
 * A contract's value at risk from what it holds and what it issued: the larger of the two, never their sum. For a
 * backed token (WETH, a vault share, an LP token) the held assets are what the issued supply claims, so they are the
 * same money; for a token that holds nothing the supply is the whole of it; for a pool the holdings are.
 */
export const valueAtRisk = (heldUsd: number, tokenUsd: number): number => Math.max(heldUsd || 0, tokenUsd || 0);

const mcAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)']);
const TOTAL_SUPPLY = encodeFunctionData({ abi: erc20, functionName: 'totalSupply' });

export type Call = { target: string; data: Hex };

/**
 * One eth_call's answer: the return data; null when the call was answered with nothing usable (it reverted or failed in
 * the EVM, or returned no data); undefined when it got no answer at all (the provider dropped or rate-limited it, or
 * the node could not serve it). Only an answer may be read as zero: undefined is unknown.
 */
export type CallAnswer = Hex | null | undefined;

/** The node ran the call and it failed in the EVM (whatever the revert says): an answer about the contract. */
const EVM_FAILURE =
  /revert|invalid opcode|invalid instruction|bad instruction|out of gas|gas uint64 overflow|stack (?:underflow|overflow|limit)|invalid jump|bad jump|write protection|return ?data out of bounds|vm execution error|evm error|static state change|max code size|precompile/i;

/** An eth_call's JSON-RPC answer as a CallAnswer (see there). */
export function callAnswer(r: RpcRes | undefined): CallAnswer {
  if (!r) return undefined;
  if (typeof r.result === 'string') {
    if (r.result === '0x') return null;
    return /^0x[0-9a-fA-F]*$/.test(r.result) ? (r.result as Hex) : undefined;
  }
  const e = r.error;
  return e && (e.code === 3 || EVM_FAILURE.test(String(e.message ?? ''))) ? null : undefined;
}

/**
 * Plain JSON-RPC batches of eth_call at one block, answers in call order (CallAnswer: the return data, null for a
 * revert or an empty answer, undefined for a call that got no answer). Throws when a post fails as a whole (the RPC
 * pool has already tried it on every endpoint).
 */
export async function plainCalls(chainId: number, calls: Call[], block: number): Promise<CallAnswer[]> {
  if (!calls.length) return [];
  const res = await rpc(chainId).batch(calls.map((c) => ({ method: 'eth_call', params: [{ to: c.target, data: c.data }, blockTag(block)] })));
  return calls.map((_, i) => callAnswer(res[i]));
}

/** Sub-calls per Multicall3 aggregate3 call, and aggregate3 calls per post. */
const MC_CHUNK = 300;
const MC_PER_POST = 10;

/** An aggregate3 answer decoded into its sub-calls' answers, or null when it is not a well-formed answer for n calls. */
function decodeAggregate(r: RpcRes | undefined, n: number): CallAnswer[] | null {
  if (!r || typeof r.result !== 'string' || r.result === '0x') return null;
  try {
    const d = decodeFunctionResult({ abi: mcAbi, functionName: 'aggregate3', data: r.result as Hex }) as readonly { success: boolean; returnData: Hex }[];
    return d.length === n ? d.map((x) => (x.success && x.returnData !== '0x' ? x.returnData : null)) : null;
  } catch {
    return null;
  }
}

/**
 * Run many eth_calls at one block: the chain's Multicall3 from its deploy block on (aggregate3 with allowFailure,
 * MC_CHUNK sub-calls each), plain JSON-RPC batches before that. Answers are in call order, as CallAnswer (the return
 * data, null for a call that reverted or returned nothing, undefined for one that got no answer).
 *  - An aggregate3 call the node answered but that failed as a whole (a sub-call burned the gas) or cannot be decoded
 *    is run again as plain calls, so one hostile contract cannot spoil the others' answers.
 *  - One that got no answer (the provider dropped or rate-limited it even after the RPC pool asked again, or node
 *    trouble) leaves its sub-calls undefined. It is never fanned out into plain calls: that would multiply the load
 *    exactly when the provider is throttling.
 * Throws when a post fails as a whole (the RPC pool has already tried it on every endpoint).
 */
export async function multiCall(chainId: number, calls: Call[], block: number): Promise<CallAnswer[]> {
  const mc = getChain(chainId).multicall3;
  if (block < mc.deployBlock) return plainCalls(chainId, calls, block);
  const out = new Array<CallAnswer>(calls.length).fill(undefined);
  const ranges: [number, number][] = [];
  for (let s = 0; s < calls.length; s += MC_CHUNK) ranges.push([s, Math.min(calls.length, s + MC_CHUNK)]);
  const reqs = ranges.map(([s, e]) => ({
    method: 'eth_call',
    params: [
      {
        to: mc.address,
        data: encodeFunctionData({ abi: mcAbi, functionName: 'aggregate3', args: [calls.slice(s, e).map((c) => ({ target: c.target as Hex, allowFailure: true, callData: c.data }))] }),
      },
      blockTag(block),
    ],
  }));
  const res = reqs.length ? await rpc(chainId).batch(reqs, MC_PER_POST) : [];
  for (const [k, [s, e]] of ranges.entries()) {
    const decoded = decodeAggregate(res[k], e - s);
    if (decoded) decoded.forEach((x, j) => (out[s + j] = x));
    else if (callAnswer(res[k]) !== undefined) (await plainCalls(chainId, calls.slice(s, e), block)).forEach((x, j) => (out[s + j] = x));
  }
  return out;
}

const toUint = (h: CallAnswer): bigint => {
  if (!h || h.length < 66) return 0n;
  try {
    return BigInt(h.slice(0, 66));
  } catch {
    return 0n;
  }
};
const scale = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;

/**
 * A block's number and time ('latest' = the head minus 2). A number beyond the chain's head is a 400 that names the
 * head: block numbers differ a lot between chains, so this is usually a number meant for another chain.
 */
export async function resolveBlock(chainId: number, block: number | 'latest'): Promise<{ number: number; timestamp: number }> {
  let b: { number: number; timestamp: number };
  if (block === 'latest') {
    const head = await rpc(chainId).blockNumber();
    b = await rpc(chainId).block(head - 2);
  } else {
    try {
      b = await rpc(chainId).block(block);
    } catch (e) {
      if (!(e as { notFound?: boolean }).notFound) throw e;
      const head = await rpc(chainId)
        .blockNumber()
        .catch(() => null);
      throw httpError(400, `block ${block} is beyond ${getChain(chainId).name}'s head${head !== null ? ` (${head})` : ''}. Block numbers differ per chain: check which chain this one belongs to.`);
    }
  }
  kvSet(`blockts:${chainId}:${b.number}`, b.timestamp);
  return b;
}

/** Unix timestamp of a block (cached forever: blocks do not change). A block beyond the head is a 400. */
export async function blockTimestamp(chainId: number, block: number): Promise<number> {
  const cached = kvGet<number>(`blockts:${chainId}:${block}`);
  if (typeof cached === 'number') return cached;
  return (await resolveBlock(chainId, block)).timestamp;
}

const DEFAULT_MAX_AGE_SEC = 6 * 3600;
/**
 * Addresses valued per step: one eth_getBalance post and one Multicall3 post at the pool's default sizes, so the
 * progress a query shows ("valued N of M") moves with every pair of RPC posts.
 */
const PART_SIZE = 50;
/** Steps in flight at once (each step's RPC posts go through the chain's shared pool, paced by request items). */
const PARTS_IN_FLIGHT = 3;

type Row = { address: string; block: number; held_usd: number; token_usd: number; assets: string; rules?: number | null; price_sources?: string | null };
const ROW_COLS = 'address, block, held_usd, token_usd, assets, rules, price_sources';
/**
 * A cached valuation row. Rows stored before held value left out a token's balance of itself carry that balance as
 * an asset of the listed token's symbol: it is dropped here (and held recomputed), so old and new rows agree.
 */
function toValuation(chainId: number, r: Row): Valuation {
  let assets = JSON.parse(r.assets) as Asset[];
  let heldUsd = r.held_usd;
  const own = tokensFor(chainId).find((t) => t.address.toLowerCase() === r.address)?.symbol;
  if (own && assets.some((x) => x.symbol === own)) {
    assets = assets.filter((x) => x.symbol !== own);
    heldUsd = assets.reduce((s, x) => s + x.usd, 0);
  }
  return { address: r.address, block: r.block, heldUsd, tokenUsd: r.token_usd, assets };
}

/** Where the values for `addresses` come from: the block to use (null: resolve the head), what is cached there, what is not. */
type Plan = { block: number | null; cached: Map<string, Valuation>; missing: string[] };

function plan(chainId: number, uniq: string[], block: number | 'latest', maxAgeSec: number): Plan {
  const sources = priceSourceIds();
  const rows: Row[] = [];
  for (const part of chunk(uniq, 400)) {
    const marks = part.map(() => '?').join(',');
    const sql =
      block === 'latest'
        ? `SELECT ${ROW_COLS} FROM valuations WHERE chain_id = ? AND block_ts >= ? AND (rules IS NULL OR rules >= ?) AND address IN (${marks})`
        : `SELECT ${ROW_COLS} FROM valuations WHERE chain_id = ? AND block = ? AND (rules IS NULL OR rules >= ?) AND address IN (${marks})`;
    for (const r of stmt(sql).all(chainId, block === 'latest' ? now() - maxAgeSec : block, VALUE_RULES, ...part) as Row[]) if (isCurrentValuation(r, sources)) rows.push(r);
  }
  let target: number | null = block === 'latest' ? null : block;
  if (block === 'latest') {
    // The recent block that already covers the most addresses (the newest on ties): the fewest values to compute. An
    // address an earlier pass valued there in part (valuation_reads) counts too: only its missing reads are asked.
    const counts = new Map<number, number>();
    for (const r of rows) counts.set(r.block, (counts.get(r.block) ?? 0) + 1);
    for (const part of chunk(uniq, 400))
      for (const r of stmt(`SELECT block, COUNT(*) n FROM valuation_reads WHERE chain_id = ? AND block_ts >= ? AND address IN (${part.map(() => '?').join(',')}) GROUP BY block`).all(
        chainId,
        now() - maxAgeSec,
        ...part,
      ) as { block: number; n: number }[])
        counts.set(r.block, (counts.get(r.block) ?? 0) + r.n);
    let bestN = -1;
    for (const [b, n] of counts)
      if (n > bestN || (n === bestN && b > (target ?? -1))) {
        target = b;
        bestN = n;
      }
  }
  const cached = new Map<string, Valuation>();
  for (const r of rows) if (r.block === target) cached.set(r.address, toValuation(chainId, r));
  return { block: target, cached, missing: uniq.filter((a) => !cached.has(a)) };
}

/** How many of `addresses` would need a fresh valuation (RPC and price calls) at `block`: the cost of valuing them. */
export function uncachedCount(chainId: number, addresses: string[], block: number | 'latest', opts: { maxAgeSec?: number } = {}): number {
  const uniq = [...new Set(addresses.map((a) => a.toLowerCase()))];
  return uniq.length ? plan(chainId, uniq, block, opts.maxAgeSec ?? DEFAULT_MAX_AGE_SEC).missing.length : 0;
}

/**
 * Why a fresh value is incomplete this time. Such a value is returned for that call only, never cached, and valued
 * again next time:
 *  - 'read': a balance, balanceOf or totalSupply read got no answer (the RPC dropped or rate-limited it even after the
 *    pool asked again, or the node could not serve it): the value lacks that balance or supply;
 *  - 'price': a registered price source did not answer for the contract's own supply (it failed, timed out or skipped
 *    it): its own supply is left out (or priced by a later source);
 *  - 'cap': a price source with caps() did not give the cap of a token DefiLlama prices: its own supply is counted only
 *    up to what the contract holds.
 */
export type ValueGap = 'read' | 'price' | 'cap';

/** What computing fresh values found besides the values: warnings, and the values left uncached as incomplete (why). */
type Computed = { warnings: string[]; incomplete: Map<string, ValueGap> };

/**
 * Reads answered for one address at one block (table valuation_reads, migration 019): the native balance (b), each
 * major token's balanceOf (t, by lower-case token address) and totalSupply (s), as hex uints (a call answered with a
 * revert or no data is 0x0, as it reads). A missing key is a read that got no answer. Chain state at a fixed block
 * never changes, so a later pass at that block asks only for the missing reads.
 */
type Reads = { b?: string; t?: Record<string, string>; s?: string };
const HEX = /^0x[0-9a-f]{1,64}$/i;

function cleanReads(v: unknown): Reads {
  const x = (v && typeof v === 'object' ? v : {}) as { b?: unknown; s?: unknown; t?: unknown };
  const out: Reads = {};
  if (typeof x.b === 'string' && HEX.test(x.b)) out.b = x.b;
  if (typeof x.s === 'string' && HEX.test(x.s)) out.s = x.s;
  if (x.t && typeof x.t === 'object')
    for (const [k, h] of Object.entries(x.t as Record<string, unknown>)) if (/^0x[0-9a-f]{40}$/.test(k) && typeof h === 'string' && HEX.test(h)) (out.t ??= {})[k] = h;
  return out;
}

/** The answered reads stored for `addresses` at `block` (an earlier pass that left some reads unanswered). */
function loadReads(chainId: number, addresses: string[], block: number): Map<string, Reads> {
  const out = new Map<string, Reads>();
  for (const part of chunk(addresses, 400))
    for (const r of stmt(`SELECT address, reads FROM valuation_reads WHERE chain_id = ? AND block = ? AND address IN (${part.map(() => '?').join(',')})`).all(chainId, block, ...part) as {
      address: string;
      reads: string;
    }[]) {
      try {
        out.set(r.address, cleanReads(JSON.parse(r.reads)));
      } catch {
        /* unreadable: asked again */
      }
    }
  return out;
}

const hexOf = (n: bigint) => `0x${n.toString(16)}`;

/**
 * Value `missing` at block b and add them to `out`:
 *  1. the chain's major tokens priced by DefiLlama (their held balances are not capped, so no price source prices them);
 *  2. balances (native, major tokens) and, with tokenSelf, every address's totalSupply(), PART_SIZE addresses per step
 *     with PARTS_IN_FLIGHT steps at once (progress after each step). Reads an earlier pass at this block got an answer
 *     for (valuation_reads) are not asked again. After each step its answered reads are stored at once, and its rows
 *     that are complete and need no own-supply price (no supply) are cached at once: an interrupted or throttled run
 *     keeps what it got;
 *  3. own supply: the contracts with a supply priced together (priceReport: DefiLlama, then each registered price
 *     source once for what it does not price, and the sources' caps for what it does);
 *  4. the remaining rows cached (one transaction) when valued with tokenSelf, with every read answered and with every
 *     price source answering for them. An incomplete value (ValueGap) is returned for this call only (what was read,
 *     without the rest), its answered reads are kept for the next pass at this block, and a warning says so: unknown is
 *     never cached as zero.
 */
async function computeInto(
  out: Map<string, Valuation>,
  chainId: number,
  missing: string[],
  b: { number: number; timestamp: number },
  currentPrices: boolean,
  tokenSelf: boolean,
  progress?: ValueOpts['progress'],
): Promise<Computed> {
  const chain = getChain(chainId);
  const tokens = tokensFor(chainId);
  const at = currentPrices ? undefined : b.timestamp;
  const prices = await getPrices(chainId, ['native', ...tokens.map((t) => t.address)], at, { sources: false });
  const nativePrice = prices.get('native')?.price ?? 0;
  const priced = tokens.filter((t) => prices.get(t.address)?.price).map((t) => ({ ...t, key: t.address.toLowerCase() }));
  const reads = loadReads(chainId, missing, b.number);
  const rec = (a: string): Reads => {
    let r = reads.get(a);
    if (!r) reads.set(a, (r = {}));
    return r;
  };
  /** Every read the value needs got an answer (this pass or an earlier one at this block). */
  const readsComplete = (a: string): boolean => {
    const r = reads.get(a);
    if (!r || r.b === undefined || (tokenSelf && r.s === undefined)) return false;
    return priced.every((t) => t.key === a || r.t?.[t.key] !== undefined);
  };
  // Without tokenSelf the value leaves out the contract's own token: never cache it as the contract's value. Nor one
  // computed while a price source answers (a source valuing contracts through the core): its own-supply prices were
  // DefiLlama's only.
  const sources = priceSourceIds().join(',');
  const cacheable = tokenSelf && !insidePriceSource();
  const putValue = stmt(
    'INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts, rules, price_sources) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const putReads = stmt('INSERT OR REPLACE INTO valuation_reads(chain_id, address, block, block_ts, reads, computed_at) VALUES (?, ?, ?, ?, ?, ?)');
  const dropReads = stmt('DELETE FROM valuation_reads WHERE chain_id = ? AND address = ? AND block = ?');
  const commit = (v: Valuation) => {
    putValue.run(chainId, v.address, v.block, v.heldUsd, v.tokenUsd, JSON.stringify(v.assets), now(), b.timestamp, VALUE_RULES, sources);
    dropReads.run(chainId, v.address, v.block);
  };

  /** A row from its reads; own supply priced from `own` (null: not priced yet, or no address has a supply). */
  const rowOf = (a: string, own: PriceReport | null, unknown: Set<string>): { v: Valuation; gap: ValueGap | null } => {
    const r = reads.get(a) ?? {};
    let unread = r.b === undefined || (tokenSelf && r.s === undefined);
    const assets: Asset[] = [];
    if (r.b !== undefined) {
      const wei = BigInt(r.b);
      if (wei > 0n) {
        const amt = scale(wei, chain.native.decimals);
        assets.push({ symbol: chain.native.symbol, amount: amt, usd: amt * nativePrice });
      }
    }
    for (const t of priced) {
      // A token's balance of itself (DAI holding DAI) is part of its own supply, which tokenUsd prices: not held value.
      if (t.key === a) continue;
      const raw = r.t?.[t.key];
      if (raw === undefined) {
        unread = true;
        continue;
      }
      const n = BigInt(raw);
      if (n > 0n) {
        const p = prices.get(t.address)!;
        const amt = scale(n, p.decimals ?? 18);
        if (amt * p.price >= 1) assets.push({ symbol: t.symbol, amount: amt, usd: amt * p.price });
      }
    }
    assets.sort((x, y) => y.usd - x.usd);
    const heldUsd = assets.reduce((s, x) => s + x.usd, 0);
    const supply = tokenSelf && r.s !== undefined ? BigInt(r.s) : 0n;
    let gap: ValueGap | null = unread ? 'read' : null;
    let tokenUsd = 0;
    const sp = supply > 0n ? own?.prices.get(a) : undefined;
    if (sp && own) {
      // A price from a thin pool (price source) is capped at what its liquidity can absorb (capUsd), and a DefiLlama
      // price at the token's real backing when a source gave a cap. When the cap is unknown this time (a source with
      // caps() failed, timed out or skipped it), own supply counts only up to what the contract holds: an uncapped
      // DefiLlama price could stand for far more than the token's backing. Not a finite number: 0.
      const capUnknown = own.capUnknown.has(a);
      tokenUsd = Math.min(scale(supply, sp.decimals ?? 18) * sp.price, sp.capUsd ?? Infinity, own.caps.get(a) ?? Infinity, capUnknown ? heldUsd : Infinity);
      if (!Number.isFinite(tokenUsd) || tokenUsd < 0) tokenUsd = 0;
      if (!gap && capUnknown) gap = 'cap';
    }
    if (!gap && supply > 0n && unknown.has(a) && !own?.capUnknown.has(a)) gap = 'price';
    return { v: { address: a, block: b.number, heldUsd, tokenUsd, assets }, gap };
  };

  let done = 0;
  const parts = await mapLimit(chunk(missing, PART_SIZE), PARTS_IN_FLIGHT, async (part) => {
    const askBalance = part.filter((a) => reads.get(a)?.b === undefined);
    const balRes = askBalance.length ? await rpc(chainId).batch(askBalance.map((a) => ({ method: 'eth_getBalance', params: [a, blockTag(b.number)] }))) : [];
    const calls: Call[] = [];
    const slots: { a: string; token: string | null }[] = [];
    for (const a of part)
      for (const t of priced) {
        if (t.key === a || reads.get(a)?.t?.[t.key] !== undefined) continue;
        calls.push({ target: t.address, data: encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [a as Hex] }) });
        slots.push({ a, token: t.key });
      }
    // Every address's own supply, so only contracts that have one are priced (and handed to price sources). These run
    // the indexed contracts' own code, which is attacker-controlled: they come after every balanceOf call, so inside
    // a Multicall3 batch a contract that burns its gas can only starve supply reads after it, never a balance.
    if (tokenSelf)
      for (const a of part)
        if (reads.get(a)?.s === undefined) {
          calls.push({ target: a, data: TOTAL_SUPPLY });
          slots.push({ a, token: null });
        }
    const callRes = calls.length ? await multiCall(chainId, calls, b.number) : [];
    askBalance.forEach((a, i) => {
      const wei = quantity(balRes[i]);
      if (wei !== undefined) rec(a).b = hexOf(wei);
    });
    slots.forEach((x, i) => {
      const r = callRes[i];
      if (r === undefined) return; // no answer: asked again next time
      const v = hexOf(toUint(r));
      if (x.token === null) rec(x.a).s = v;
      else (rec(x.a).t ??= {})[x.token] = v;
    });
    // At once, so an interrupted or throttled run keeps what it got: the answered reads of this step, and its rows that
    // are complete and need no own-supply price (no supply: by far most of them).
    const early: Valuation[] = [];
    tx(() => {
      for (const a of part) {
        const r = reads.get(a);
        const complete = readsComplete(a);
        const hasSupply = r?.s !== undefined && BigInt(r.s) > 0n;
        if (cacheable && complete && !hasSupply) {
          const row = rowOf(a, null, new Set()).v;
          commit(row);
          early.push(row);
        } else if (r && (!complete || (cacheable && hasSupply))) putReads.run(chainId, a, b.number, b.timestamp, JSON.stringify(r), now());
      }
    });
    done += part.length;
    progress?.(done, missing.length, 'core');
    return early;
  });
  const settledEarly = new Set<string>();
  for (const list of parts) for (const v of list) settledEarly.add(v.address);

  const supplies = new Map<string, bigint>();
  if (tokenSelf)
    for (const a of missing) {
      const sv = reads.get(a)?.s;
      if (sv !== undefined && BigInt(sv) > 0n) supplies.set(a, BigInt(sv));
    }
  const own = supplies.size ? await priceReport(chainId, [...supplies.keys()], at, { block: b.number, caps: true }) : null;
  const unknown = new Set<string>();
  for (const set of own?.unknown.values() ?? []) for (const a of set) unknown.add(a);

  const incomplete = new Map<string, ValueGap>();
  const rows: { v: Valuation; gap: ValueGap | null }[] = missing.map((a) => rowOf(a, own, unknown));
  tx(() => {
    for (const { v, gap } of rows) {
      out.set(v.address, v);
      if (gap) incomplete.set(v.address, gap);
      if (settledEarly.has(v.address)) continue;
      if (!gap) {
        if (cacheable) commit(v);
        else dropReads.run(chainId, v.address, v.block);
      } else if (gap !== 'read') {
        // Incomplete for its price or cap: every read was answered, and they stay for the next pass at this block.
        const r = reads.get(v.address);
        if (r) putReads.run(chainId, v.address, b.number, b.timestamp, JSON.stringify(r), now());
      }
    }
  });

  const count = (g: ValueGap) => [...incomplete.values()].filter((x) => x === g).length;
  const notes = (own?.notes ?? []).slice(0, 3).join(' ');
  const warnings: string[] = [];
  if (count('read'))
    warnings.push(
      `Balance or supply reads got no answer for ${count('read')} of ${missing.length} contract(s) on ${chain.name}: the RPC dropped or rate-limited them this time, so those values are incomplete (not cached). They are valued again next time.`,
    );
  if (count('price'))
    warnings.push(
      `Own-supply value left out for ${count('price')} of ${missing.length} contract(s) on ${chain.name}: a price source did not answer for them this time (${notes}). They are valued again next time.`.slice(0, 900),
    );
  if (count('cap'))
    warnings.push(
      `Own-supply value left out beyond what the contract holds for ${count('cap')} of ${missing.length} contract(s) on ${chain.name}: cap unknown (a price source did not give the cap this time: ${notes}), so own supply is counted only up to what each contract holds. They are valued again next time.`.slice(
        0,
        900,
      ),
    );
  return { warnings, incomplete };
}

/** An eth_getBalance answer as wei, or undefined when it got none (an error, a dropped item, or not a hex quantity). */
const quantity = (r: RpcRes | undefined): bigint | undefined => {
  const v = r?.result;
  if (typeof v !== 'string' || !/^0x[0-9a-f]+$/i.test(v)) return undefined;
  try {
    return BigInt(v);
  } catch {
    return undefined;
  }
};

export type ValueOpts = {
  /** Count a contract's own token supply × price (default true). */
  tokenSelf?: boolean;
  /** 'latest' reuses cached values whose block is at most this old (seconds, default 6 h). */
  maxAgeSec?: number;
  /**
   * Called as fresh values are computed ('core': how many of the addresses that needed one are done; 0 of them as soon
   * as it is known how many need one, then after every step of PART_SIZE addresses), and once before the valuation
   * adapters run ('adapters', valueChain only).
   */
  progress?: (done: number, total: number, phase: 'core' | 'adapters') => void;
  /**
   * Added: who waits for these values, handed to valuation adapters as ctx.priority: 'interactive' (a person: a query
   * over HTTP or the CLI, CLI value, on-demand indexing) or 'background' (jobs, schedules, replays). Default
   * 'background', so a caller that does not say leaves shared reserves (the Blockscout credit reserve) alone.
   */
  priority?: 'interactive' | 'background';
  /**
   * Added: what the caller may spend (CostCtx), handed to valuation adapters as ctx.cost: a query's caller over HTTP
   * (runQuery passes its RunOptions.cost), a reader of the contract drawer. Default EXEMPT_COST (the CLI, jobs,
   * schedules, replays).
   */
  cost?: CostCtx;
};

type CoreValues = { block: number | null; values: Map<string, Valuation>; warnings: string[]; incomplete: Map<string, ValueGap> };

async function valueCore(chainId: number, addresses: string[], block: number | 'latest', opts: ValueOpts): Promise<CoreValues> {
  getChain(chainId);
  const uniq = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (!uniq.length) return { block: null, values: new Map(), warnings: [], incomplete: new Map() };
  const tokenSelf = opts.tokenSelf !== false;
  const p = plan(chainId, uniq, block, opts.maxAgeSec ?? DEFAULT_MAX_AGE_SEC);
  const out = new Map(p.cached);
  if (!tokenSelf) for (const v of out.values()) v.tokenUsd = 0;
  if (!p.missing.length) return { block: p.block, values: out, warnings: [], incomplete: new Map() };
  // Valuing starts now (the block and the prices come first, and can take a while): say so before any RPC call.
  opts.progress?.(0, p.missing.length, 'core');
  // The head when nothing recent is cached (valued with current prices); otherwise the plan's block (prices at its time).
  const b = p.block === null ? await resolveBlock(chainId, 'latest') : { number: p.block, timestamp: await blockTimestamp(chainId, p.block) };
  const r = await computeInto(out, chainId, p.missing, b, p.block === null, tokenSelf, opts.progress);
  return { block: b.number, values: out, warnings: r.warnings, incomplete: r.incomplete };
}

/** Core value of `addresses` at `block` (no adapters), keyed by lower-case address. Every value shares one block. */
export async function valueAt(chainId: number, addresses: string[], block: number | 'latest', opts: ValueOpts = {}): Promise<Map<string, Valuation>> {
  return (await valueCore(chainId, addresses, block, opts)).values;
}

/* --------------------------------------------------------------- valuation adapters */

const NATIVE_PLACEHOLDERS = ['native', '0x0000000000000000000000000000000000000000', '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'];
const GRACE_MS = 2_000;

/** BLAST_ADAPTER_TIMEOUT_MS: how long each valuation adapter may take per chain and query (default 30 s). */
export function adapterTimeoutMs(): number {
  const n = Number(process.env.BLAST_ADAPTER_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

/** What the core values for every address on a chain: native placeholders and every token in TOKENS[chainId]. */
export const coreCountedTokens = (chainId: number): Set<string> => new Set([...NATIVE_PLACEHOLDERS, ...tokensFor(chainId).map((t) => t.address.toLowerCase())]);

/** An adapter's answer for one address, cleaned: positive finite usd, lower-case token, bounded strings. */
function cleanAssets(list: unknown, adapterId: string): AssetOut[] {
  if (!Array.isArray(list)) return [];
  const out: AssetOut[] = [];
  for (const x of list as Partial<AssetOut>[]) {
    if (!x || typeof x.usd !== 'number' || !Number.isFinite(x.usd) || x.usd <= 0) continue;
    const token = typeof x.token === 'string' ? x.token.toLowerCase() : undefined;
    const amount = Number(x.amount);
    out.push({
      symbol: String(x.symbol ?? '?').slice(0, 40),
      amount: Number.isFinite(amount) ? amount : 0,
      usd: x.usd,
      ...(token ? { token } : {}),
      source: typeof x.source === 'string' ? x.source.slice(0, 60) : adapterId,
    });
  }
  return out;
}

function cachedAnswers(chainId: number, addresses: string[], block: number, adapterId: string): Map<string, AssetOut[]> {
  const out = new Map<string, AssetOut[]>();
  for (const part of chunk(addresses, 400))
    for (const r of stmt(`SELECT address, assets FROM valuation_extras WHERE chain_id = ? AND block = ? AND adapter = ? AND address IN (${part.map(() => '?').join(',')})`).all(
      chainId,
      block,
      adapterId,
      ...part,
    ) as { address: string; assets: string }[])
      out.set(r.address, cleanAssets(JSON.parse(r.assets), adapterId));
  return out;
}

function storeAnswers(chainId: number, block: number, adapterId: string, answers: Map<string, AssetOut[]>, addresses: string[]) {
  tx(() => {
    for (const a of addresses)
      stmt('INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        chainId,
        a,
        block,
        adapterId,
        JSON.stringify(answers.get(a) ?? []),
        now(),
      );
  });
}

/**
 * Merges adapter answers per address in adapter order. An asset is dropped when its token is already counted for
 * that address: by the core (for every address), by an earlier adapter, or by an earlier asset of the same answer.
 */
function merger(chainId: number) {
  const core = coreCountedTokens(chainId);
  const counted = new Map<string, Set<string>>();
  const out = new Map<string, AssetOut[]>();
  return {
    core,
    out,
    countedFor: (address: string): ReadonlySet<string> => new Set([...core, ...(counted.get(String(address).toLowerCase()) ?? [])]),
    add(answers: Map<string, AssetOut[]>) {
      for (const [addr, list] of answers) {
        const seen = counted.get(addr) ?? new Set<string>();
        for (const x of list) {
          if (x.token && (core.has(x.token) || seen.has(x.token))) continue;
          if (x.token) seen.add(x.token);
          const l = out.get(addr) ?? [];
          l.push(x);
          out.set(addr, l);
        }
        counted.set(addr, seen);
      }
    },
  };
}

/** Wait for p until `deadline`: its value, or 'timeout'. A rejection is thrown. */
async function settleBy<T>(p: Promise<T>, deadline: number): Promise<{ value: T } | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p.then((value) => ({ value })), new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()))))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An adapter's error that says it cannot run on the chain at all, as configured (`unavailable: true`, see
 * ValuationAdapter.value), rather than a failure of this call.
 */
const cannotRun = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { unavailable?: unknown }).unavailable === true;

/**
 * One adapter on the addresses it has no cached answer for. Null when it failed (the reason is in warnings); an adapter
 * that cannot run on this chain at all (cannotRun) is also put in `unavailable`, with why.
 */
async function runAdapter(
  a: ValuationAdapter,
  chainId: number,
  ask: string[],
  block: number,
  ctx: { timestamp: number; core: Set<string>; countedFor: (address: string) => ReadonlySet<string>; priority: 'interactive' | 'background'; cost: CostCtx },
  warnings: string[],
  unavailable: Map<string, string>,
): Promise<{ answers: Map<string, AssetOut[]>; complete: boolean; skipped: Set<string> } | null> {
  const chain = getChain(chainId).name;
  const timeout = adapterTimeoutMs();
  const deadline = Date.now() + timeout;
  const controller = new AbortController();
  const skipped = new Set<string>();
  const skip = (list: string[]) => {
    for (const x of Array.isArray(list) ? list : []) skipped.add(String(x).toLowerCase());
  };
  const p = Promise.resolve().then(() =>
    a.value(chainId, [...ask], block, {
      countedTokens: new Set(ctx.core),
      countedFor: ctx.countedFor,
      timestamp: ctx.timestamp,
      signal: controller.signal,
      deadline,
      skip,
      priority: ctx.priority,
      cost: ctx.cost,
    }),
  );
  p.catch(() => undefined); // settled below; never an unhandled rejection
  try {
    let got = await settleBy(p, deadline);
    let complete = true;
    if (got === 'timeout') {
      // Ask it to stop, and keep a partial answer it returns within the grace period.
      controller.abort(new Error(`valuation adapter ${a.id} timed out`));
      complete = false;
      try {
        got = await settleBy(p, Date.now() + GRACE_MS);
      } catch {
        got = 'timeout';
      }
      if (got === 'timeout') throw Object.assign(new Error(`timed out after ${timeout / 1000} s`), { timeout: true });
    }
    if (!(got.value instanceof Map)) throw new Error('value() must resolve to a Map<address, AssetOut[]>');
    const wanted = new Set(ask);
    const answers = new Map<string, AssetOut[]>();
    for (const [addr, assets] of got.value) {
      const key = String(addr).toLowerCase();
      if (wanted.has(key)) answers.set(key, cleanAssets(assets, a.id));
    }
    if (!complete) warnings.push(`Valuation adapter ${a.id} timed out after ${timeout / 1000} s on ${chain}; kept the partial answer it returned (${answers.size} of ${ask.length} addresses).`);
    else if (skipped.size) warnings.push(`Valuation adapter ${a.id} did not get to ${skipped.size} of ${ask.length} addresses on ${chain} this time; they are valued again next time.`);
    for (const x of skipped) answers.delete(x);
    return { answers, complete, skipped };
  } catch (e) {
    const full = redact(errText(e));
    const msg = full.length > 300 ? `${full.slice(0, 299).replace(/\s+\S*$/, '')}…` : full;
    log.warn(`valuation adapter ${a.id} on chain ${chainId}: ${msg}`);
    // Three wordings, which readers of these warnings tell apart (cases holds an adapter to answering unless it cannot
    // run on the chain at all): a timeout says nothing about whether the adapter can run here; a failure is of this call
    // only (a 5xx, the network, a rate limit, credits, a budget: asked again next time); an adapter that says it cannot
    // run on this chain at all, as configured (holdings with no Blockscout route to it), fails there every time.
    if ((e as { timeout?: boolean })?.timeout) warnings.push(`Valuation adapter ${a.id} timed out after ${timeout / 1000} s on ${chain} and returned nothing; its addresses are valued again next time.`);
    else if (cannotRun(e)) {
      unavailable.set(a.id, msg);
      warnings.push(`Valuation adapter ${a.id} cannot run on ${chain}: ${msg}`);
    } else warnings.push(`Valuation adapter ${a.id} failed on ${chain}: ${msg.replace(/[\s.;]+$/, '')}; its addresses are valued again next time.`);
    return null;
  }
}

/**
 * Registered adapters' extra assets for `addresses` at `block`: cached answers, plus fresh ones for the rest.
 * `settled` is false when an adapter failed, timed out or skipped addresses (a later call may add value); `unanswered`
 * names, per address, the adapters that did not answer for it this time; `unavailable`, the adapters that cannot run on
 * this chain at all (their addresses are in `unanswered` too), with why.
 */
async function adapterExtras(
  chainId: number,
  addresses: string[],
  block: number,
  warnings: string[],
  priority: 'interactive' | 'background',
  cost: CostCtx,
): Promise<{ out: Map<string, AssetOut[]>; settled: boolean; unanswered: Map<string, string[]>; unavailable: Map<string, string> }> {
  const adapters = valuationAdapters();
  const m = merger(chainId);
  const unanswered = new Map<string, string[]>();
  const unavailable = new Map<string, string>();
  const missed = (id: string, list: Iterable<string>) => {
    for (const a of list) unanswered.set(a, [...(unanswered.get(a) ?? []), id]);
  };
  if (!adapters.length || !addresses.length) return { out: m.out, settled: true, unanswered, unavailable };
  let settled = true;
  let timestamp: number | null = null;
  let noTimestamp = false;
  for (const a of adapters) {
    const answers = cachedAnswers(chainId, addresses, block, a.id);
    const ask = addresses.filter((x) => !answers.has(x));
    if (ask.length && timestamp === null && !noTimestamp) {
      try {
        timestamp = await blockTimestamp(chainId, block);
      } catch (e) {
        noTimestamp = true;
        warnings.push(`Valuation adapters skipped on ${getChain(chainId).name}: block ${block} timestamp unavailable (${redact(errText(e)).slice(0, 200)}).`);
      }
    }
    if (ask.length && timestamp === null) {
      // Not asked this time: their cached answers still count, the rest is unanswered.
      settled = false;
      missed(a.id, ask);
    } else if (ask.length && timestamp !== null) {
      const r = await runAdapter(a, chainId, ask, block, { timestamp, core: m.core, countedFor: m.countedFor, priority, cost }, warnings, unavailable);
      if (r) {
        for (const [addr, assets] of r.answers) answers.set(addr, assets);
        // A complete answer covers every address asked (missing = holds nothing); a partial one only what it returned.
        const stored = (r.complete ? ask : [...r.answers.keys()]).filter((x) => !r.skipped.has(x));
        storeAnswers(chainId, block, a.id, r.answers, stored);
        if (!r.complete || r.skipped.size) {
          settled = false;
          const kept = new Set(stored);
          missed(
            a.id,
            ask.filter((x) => !kept.has(x)),
          );
        }
      } else {
        settled = false;
        missed(a.id, ask);
      }
    }
    m.add(answers);
  }
  return { out: m.out, settled, unanswered, unavailable };
}

export type ChainValuation = {
  /** The one block every value on this chain was taken at (null when nothing was valued). */
  block: number | null;
  /** Core value per lower-case address. */
  values: Map<string, Valuation>;
  /** Assets valuation adapters add per address (deduplicated against the core and each other; `source` set). */
  extras: Map<string, AssetOut[]>;
  /**
   * Adapter failures and timeouts, own-supply values a price source did not answer for, and balance or supply reads the
   * RPC did not answer.
   */
  warnings: string[];
  /**
   * Added: every value is complete. False when an adapter failed, timed out or skipped addresses, a price source did
   * not answer for a contract's own supply, or a balance or supply read got no answer: those parts are valued again
   * next time (none of them is cached), so a later call may add value.
   */
  settled: boolean;
  /**
   * Added: per address whose core value is incomplete this time, why (ValueGap: 'read', 'price' or 'cap'). Such a
   * value is not cached; the next call values it again. Covers queries without own supply (tokenSelf false) too.
   */
  incomplete: Map<string, ValueGap>;
  /** Added: per address, the valuation adapters that did not answer for it this time (failed, timed out, skipped). */
  unanswered: Map<string, string[]>;
  /**
   * Added: the valuation adapters that cannot run on this chain at all, as configured (they threw an error with
   * `unavailable: true`: holdings on a chain no Blockscout route reaches), with why ("Valuation adapter <id> cannot run
   * on <chain>: ..." in warnings). Their addresses are in `unanswered` and `settled` is false, as for any adapter that
   * did not answer; but such an adapter answers nobody on this chain at any block, so a reader comparing values over
   * time leaves it out of its checks here. Any other failure is of this call only (a 5xx, the network, a rate limit,
   * credits, a budget: "... failed on <chain>: ...; its addresses are valued again next time.").
   */
  unavailable: Map<string, string>;
};

/**
 * Everything a view shows for addresses on one chain: the core valuation plus the registered valuation adapters, at
 * one block. Used by the query engine, CLI `value`, POST /api/index and (through storedValuation) contract details.
 */
export async function valueChain(chainId: number, addresses: string[], block: number | 'latest', opts: ValueOpts & { adapters?: boolean } = {}): Promise<ChainValuation> {
  const core = await valueCore(chainId, addresses, block, opts);
  const warnings: string[] = [...core.warnings];
  // Most valuable first: an adapter that runs out of budget (and says so with skip()) leaves the tail, not the head.
  const byValue = [...core.values.values()].sort((x, y) => valueAtRisk(y.heldUsd, y.tokenUsd) - valueAtRisk(x.heldUsd, x.tokenUsd)).map((v) => v.address);
  if (core.block !== null && opts.adapters !== false && valuationAdapters().length) opts.progress?.(byValue.length, byValue.length, 'adapters');
  const ex =
    core.block === null || opts.adapters === false
      ? { out: new Map<string, AssetOut[]>(), settled: true, unanswered: new Map<string, string[]>(), unavailable: new Map<string, string>() }
      : await adapterExtras(chainId, byValue, core.block, warnings, opts.priority ?? 'background', opts.cost ?? EXEMPT_COST);
  return {
    block: core.block,
    values: core.values,
    extras: ex.out,
    warnings,
    settled: core.incomplete.size === 0 && ex.settled,
    incomplete: core.incomplete,
    unanswered: ex.unanswered,
    unavailable: ex.unavailable,
  };
}

/** Core value plus adapter assets, as one figure: what every view shows (totalUsd = max(held, issued), see valueAtRisk). */
export function combine(v: Valuation | undefined, extra: AssetOut[] = []): { heldUsd: number; tokenUsd: number; totalUsd: number; assets: (Asset & { source?: string })[] } {
  const exUsd = extra.reduce((s, x) => s + x.usd, 0);
  const heldUsd = (v?.heldUsd ?? 0) + exUsd;
  const tokenUsd = v?.tokenUsd ?? 0;
  const assets = [...(v?.assets ?? []), ...extra.map((x) => ({ symbol: x.symbol, amount: x.amount, usd: x.usd, source: x.source }))].sort((x, y) => y.usd - x.usd);
  return { heldUsd, tokenUsd, totalUsd: valueAtRisk(heldUsd, tokenUsd), assets };
}

export type StoredValuation = {
  block: number;
  held_usd: number;
  token_usd: number;
  /** Value at risk: max(held_usd, token_usd). */
  total_usd: number;
  assets: (Asset & { source?: string })[];
  computed_at: number;
  /** Added: the value rules it was computed under (VALUE_RULES when current). */
  rules: number;
  /** Added: the price sources registered when it was computed (null: not recorded). */
  price_sources: string[] | null;
  /** Added: computed under the current rules with every price source registered now (see isCurrentValuation). */
  current: boolean;
};

/**
 * A stored valuation of one address, with the cached adapter answers at its block merged in exactly as a query merges
 * them. Reads only: nothing is computed. Without `block`: the valuation at the newest block (the chain's latest known
 * state, however long ago it was priced), never a historical value just because it was computed last. With `block`:
 * the valuation at exactly that block. Null when there is none.
 * Only current valuations count (a query would value the others again); `opts.stale` also returns one that is not,
 * with `current: false` (for "the stored value predates the price sources" notes).
 */
export function storedValuation(chainId: number, address: string, block?: number, opts: { stale?: boolean } = {}): StoredValuation | null {
  const a = address.toLowerCase();
  const cols = `SELECT ${ROW_COLS}, computed_at FROM valuations WHERE chain_id = ? AND address = ?`;
  const rows = (block === undefined ? stmt(`${cols} ORDER BY block DESC, computed_at DESC`).all(chainId, a) : stmt(`${cols} AND block = ?`).all(chainId, a, block)) as (Row & {
    computed_at: number;
  })[];
  const sources = priceSourceIds();
  const v = rows.find((r) => opts.stale || isCurrentValuation(r, sources));
  if (!v) return null;
  const m = merger(chainId);
  for (const ad of valuationAdapters()) m.add(cachedAnswers(chainId, [a], v.block, ad.id));
  const c = combine(toValuation(chainId, v), m.out.get(a) ?? []);
  return {
    block: v.block,
    held_usd: c.heldUsd,
    token_usd: c.tokenUsd,
    total_usd: c.totalUsd,
    assets: c.assets,
    computed_at: v.computed_at,
    rules: v.rules ?? VALUE_RULES,
    price_sources: typeof v.price_sources === 'string' ? v.price_sources.split(',').filter(Boolean) : null,
    current: isCurrentValuation(v, sources),
  };
}

/* --------------------------------------------------------------- cache upkeep */

/** Valuations of a 'latest' block are kept this long after that block (the drawer keeps each address's newest one). */
export const VALUATION_KEEP_DAYS = 7;
/** A valuation counts as one of a 'latest' block when it was computed within this long after the block (6 h + slack). */
const LATEST_WINDOW_SEC = 6 * 3600 + 900;

/**
 * Delete cached values nothing reads again (the core job 'prune-caches', every 6 hours in the server):
 *  - valuations of 'latest' blocks older than `keepDays` (a 'latest' query reuses a block for at most 6 hours), except
 *    each address's newest valuation (what the contract drawer shows); historical-block valuations are kept;
 *  - valuations computed under older value rules more than `keepDays` ago (never reused; a query values them again);
 *  - adapter answers older than `keepDays` whose valuation is gone;
 *  - reads of incomplete values (valuation_reads) older than `keepDays`;
 *  - DefiLlama 'now' price buckets older than a day (a bucket is read for 15 minutes).
 */
export function pruneValuationCaches(opts: { keepDays?: number; now?: number } = {}): { valuations: number; extras: number; prices: number; reads: number } {
  const t = opts.now ?? now();
  const cutoff = t - (opts.keepDays ?? VALUATION_KEEP_DAYS) * 86400;
  return tx(() => {
    const latest = stmt(
      `DELETE FROM valuations WHERE block_ts IS NOT NULL AND block_ts < ? AND computed_at - block_ts <= ?
         AND EXISTS (SELECT 1 FROM valuations w WHERE w.chain_id = valuations.chain_id AND w.address = valuations.address AND w.block > valuations.block)`,
    ).run(cutoff, LATEST_WINDOW_SEC).changes;
    const stale = stmt('DELETE FROM valuations WHERE rules < ? AND computed_at < ?').run(VALUE_RULES, cutoff).changes;
    const extras = stmt(
      `DELETE FROM valuation_extras WHERE computed_at < ?
         AND NOT EXISTS (SELECT 1 FROM valuations v WHERE v.chain_id = valuation_extras.chain_id AND v.address = valuation_extras.address AND v.block = valuation_extras.block)`,
    ).run(cutoff).changes;
    const prices = stmt("DELETE FROM kv WHERE k >= 'price:' AND k < 'price;' AND instr(k, ':now:') > 0 AND updated_at < ?").run(t - 86400).changes;
    const reads = stmt('DELETE FROM valuation_reads WHERE computed_at < ?').run(cutoff).changes;
    return { valuations: Number(latest) + Number(stale), extras: Number(extras), prices: Number(prices), reads: Number(reads) };
  });
}
