/**
 * Names for function selectors: a built-in dictionary of common interfaces, plus an optional, opt-in lookup of
 * unknown selectors in the openchain signature database, now run by Sourcify (api.4byte.sourcify.dev; api.openchain.xyz
 * serves the same API; BLAST_SIGNATURE_DB overrides the host). Requests carry the Sourcify client's descriptive
 * User-Agent (BLAST_SOURCIFY_USER_AGENT / BLAST_SOURCIFY_CONTACT), never follow a redirect, and stop at a 429 or 5xx
 * until its Retry-After (else a minute, doubling while it repeats) has passed. Names are stored with where they came
 * from: 'sourcify-4byte' for the default host, the host name for another; rows from before say 'openchain'.
 *
 * Remote names are attacker-chosen text (anyone can submit a signature), so each one is kept only when it is a
 * well-formed signature whose keccak really is the selector. Answers are cached in bytecode_signatures: names
 * forever, "nothing known" for a day. A lookup is opt-in because it tells a third party which selectors you are
 * looking at, which matters while a bug is still private.
 */
import { keccak256, stringToBytes, toFunctionSelector } from 'viem';
import { now, stmt } from '../../db/db.ts';
import { sourcifyStatus } from '../../sources/sourcify.ts';
import { Pacer, chunk } from '../../util/async.ts';
import { OBSERVED } from './dictionary.ts';
import { selectorHex } from './selectors.ts';

/* ------------------------------------------------------------------ built-in dictionary */

const COMMON = [
  // ERC-20, ERC-2612, common token extensions
  'totalSupply()', 'balanceOf(address)', 'transfer(address,uint256)', 'transferFrom(address,address,uint256)', 'approve(address,uint256)', 'allowance(address,address)',
  'name()', 'symbol()', 'decimals()', 'increaseAllowance(address,uint256)', 'decreaseAllowance(address,uint256)', 'mint(address,uint256)', 'burn(uint256)', 'burnFrom(address,uint256)',
  'burn(address,uint256)', 'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)', 'nonces(address)', 'DOMAIN_SEPARATOR()', 'eip712Domain()', 'version()',
  // ERC-721
  'ownerOf(uint256)', 'safeTransferFrom(address,address,uint256)', 'safeTransferFrom(address,address,uint256,bytes)', 'setApprovalForAll(address,bool)', 'getApproved(uint256)',
  'isApprovedForAll(address,address)', 'tokenURI(uint256)', 'supportsInterface(bytes4)', 'tokenByIndex(uint256)', 'tokenOfOwnerByIndex(address,uint256)', 'baseURI()', 'contractURI()',
  // ERC-1155
  'balanceOf(address,uint256)', 'balanceOfBatch(address[],uint256[])', 'safeTransferFrom(address,address,uint256,uint256,bytes)',
  'safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)', 'uri(uint256)',
  'onERC721Received(address,address,uint256,bytes)', 'onERC1155Received(address,address,uint256,uint256,bytes)', 'onERC1155BatchReceived(address,address,uint256[],uint256[],bytes)',
  // ERC-2981
  'royaltyInfo(uint256,uint256)',
  // ERC-4626
  'asset()', 'totalAssets()', 'convertToShares(uint256)', 'convertToAssets(uint256)', 'maxDeposit(address)', 'previewDeposit(uint256)', 'deposit(uint256,address)', 'maxMint(address)',
  'previewMint(uint256)', 'mint(uint256,address)', 'maxWithdraw(address)', 'previewWithdraw(uint256)', 'withdraw(uint256,address,address)', 'maxRedeem(address)',
  'previewRedeem(uint256)', 'redeem(uint256,address,address)', 'pricePerShare()', 'deposit(uint256)', 'withdraw(uint256)', 'withdraw()', 'deposit()',
  // Ownable, Ownable2Step, AccessControl, Pausable
  'owner()', 'transferOwnership(address)', 'renounceOwnership()', 'pendingOwner()', 'acceptOwnership()', 'admin()', 'future_admin()', 'commit_transfer_ownership(address)',
  'apply_transfer_ownership()', 'accept_transfer_ownership()', 'revert_transfer_ownership()', 'transfer_ownership(address)',
  'hasRole(bytes32,address)', 'getRoleAdmin(bytes32)', 'grantRole(bytes32,address)', 'revokeRole(bytes32,address)', 'renounceRole(bytes32,address)', 'DEFAULT_ADMIN_ROLE()',
  'getRoleMember(bytes32,uint256)', 'getRoleMemberCount(bytes32)', 'paused()', 'pause()', 'unpause()', 'is_killed()', 'kill_me()', 'unkill_me()',
  // proxies: ERC-1967 / Transparent / UUPS / beacon
  'implementation()', 'upgradeTo(address)', 'upgradeToAndCall(address,bytes)', 'proxiableUUID()', 'changeAdmin(address)', 'getImplementation()', 'getAdmin()',
  'upgrade(address,address)', 'upgradeAndCall(address,address,bytes)', 'getProxyAdmin(address)', 'getProxyImplementation(address)', 'changeProxyAdmin(address,address)',
  'initialize()', 'initialize(address)', 'UPGRADE_INTERFACE_VERSION()',
  // Safe
  'execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)', 'getOwners()', 'getThreshold()', 'nonce()', 'isOwner(address)', 'addOwnerWithThreshold(address,uint256)',
  'removeOwner(address,address,uint256)', 'swapOwner(address,address,address)', 'changeThreshold(uint256)', 'enableModule(address)', 'disableModule(address,address)',
  'execTransactionFromModule(address,uint256,bytes,uint8)', 'setup(address[],uint256,address,bytes,address,address,uint256,address)', 'setGuard(address)', 'setFallbackHandler(address)',
  'getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256)', 'checkSignatures(bytes32,bytes,bytes)', 'masterCopy()',
  // multicall
  'multicall(bytes[])', 'multicall(uint256,bytes[])', 'aggregate((address,bytes)[])', 'tryAggregate(bool,(address,bytes)[])', 'aggregate3((address,bool,bytes)[])',
  // ERC-2771
  'isTrustedForwarder(address)', 'trustedForwarder()', 'execute((address,address,uint256,uint256,uint256,bytes),bytes)', 'verify((address,address,uint256,uint256,uint256,bytes),bytes)',
  'getNonce(address)',
  // Uniswap V2
  'getReserves()', 'token0()', 'token1()', 'factory()', 'kLast()', 'price0CumulativeLast()', 'price1CumulativeLast()', 'swap(uint256,uint256,address,bytes)', 'skim(address)', 'sync()',
  'MINIMUM_LIQUIDITY()', 'getPair(address,address)', 'allPairs(uint256)', 'allPairsLength()', 'createPair(address,address)', 'feeTo()', 'feeToSetter()',
  'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)', 'swapTokensForExactTokens(uint256,uint256,address[],address,uint256)',
  'swapExactETHForTokens(uint256,address[],address,uint256)', 'addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)',
  'removeLiquidity(address,address,uint256,uint256,uint256,address,uint256)', 'WETH()', 'getAmountsOut(uint256,address[])',
  // Uniswap V3
  'slot0()', 'liquidity()', 'fee()', 'tickSpacing()', 'feeGrowthGlobal0X128()', 'feeGrowthGlobal1X128()', 'positions(bytes32)', 'ticks(int24)', 'observe(uint32[])',
  'swap(address,bool,int256,uint160,bytes)', 'mint(address,int24,int24,uint128,bytes)', 'burn(int24,int24,uint128)', 'collect(address,int24,int24,uint128,uint128)',
  'flash(address,uint256,uint256,bytes)', 'getPool(address,address,uint24)', 'createPool(address,address,uint24)', 'uniswapV3SwapCallback(int256,int256,bytes)',
  // Curve pools (stableswap, crypto, NG) and gauges
  'coins(uint256)', 'balances(uint256)', 'A()', 'A_precise()', 'gamma()', 'get_virtual_price()', 'get_dy(int128,int128,uint256)', 'get_dy(uint256,uint256,uint256)',
  'get_dy_underlying(int128,int128,uint256)', 'exchange(int128,int128,uint256,uint256)', 'exchange(uint256,uint256,uint256,uint256)', 'exchange(uint256,uint256,uint256,uint256,bool)',
  'exchange(int128,int128,uint256,uint256,address)', 'exchange(uint256,uint256,uint256,uint256,bool,address)', 'exchange_underlying(int128,int128,uint256,uint256)',
  'exchange_underlying(uint256,uint256,uint256,uint256)', 'add_liquidity(uint256[2],uint256)', 'add_liquidity(uint256[3],uint256)', 'add_liquidity(uint256[4],uint256)',
  'add_liquidity(uint256[2],uint256,bool)', 'add_liquidity(uint256[2],uint256,address)', 'add_liquidity(uint256[],uint256)', 'add_liquidity(uint256[],uint256,address)',
  'remove_liquidity(uint256,uint256[2])', 'remove_liquidity(uint256,uint256[3])', 'remove_liquidity(uint256,uint256[4])', 'remove_liquidity(uint256,uint256[2],bool)',
  'remove_liquidity(uint256,uint256[])', 'remove_liquidity_one_coin(uint256,int128,uint256)', 'remove_liquidity_one_coin(uint256,uint256,uint256)',
  'remove_liquidity_one_coin(uint256,uint256,uint256,bool)', 'remove_liquidity_imbalance(uint256[2],uint256)', 'remove_liquidity_imbalance(uint256[3],uint256)',
  'calc_token_amount(uint256[2],bool)', 'calc_token_amount(uint256[3],bool)', 'calc_token_amount(uint256[2])', 'calc_token_amount(uint256[],bool)',
  'calc_withdraw_one_coin(uint256,int128)', 'calc_withdraw_one_coin(uint256,uint256)', 'fee()', 'admin_fee()', 'lp_token()', 'token()', 'price_oracle()', 'price_scale()',
  'last_prices()', 'virtual_price()', 'xcp_profit()', 'D()', 'claim_admin_fees()', 'withdraw_admin_fees()', 'ramp_A(uint256,uint256)', 'stop_ramp_A()',
  'ramp_A_gamma(uint256,uint256,uint256)', 'stop_ramp_A_gamma()', 'initial_A()', 'future_A()', 'initial_A_time()', 'future_A_time()', 'get_balances()', 'stored_rates()',
  'N_COINS()', 'lp_price()', 'ema_price()', 'get_p()', 'price_oracle(uint256)', 'price_scale(uint256)', 'last_prices(uint256)',
  'deposit(uint256,address,bool)', 'claim_rewards()', 'claim_rewards(address)', 'claimable_tokens(address)', 'working_balances(address)', 'lp_token()', 'reward_tokens(uint256)',
  'user_checkpoint(address)', 'integrate_fraction(address)',
  // Vyper-era vaults and misc
  'governance()', 'guardian()', 'management()', 'strategies(address)', 'setGovernance(address)', 'emergencyShutdown()', 'apiVersion()', 'harvest()', 'want()', 'vault()',
];

/** selector -> signatures from the built-in dictionary (common interfaces, then signatures observed in the index). */
export const BUILTIN = new Map<number, string[]>();
for (const sig of [...COMMON, ...OBSERVED]) {
  const s = parseInt(toFunctionSelector(sig).slice(2), 16);
  const list = BUILTIN.get(s) ?? [];
  if (!list.includes(sig)) list.push(sig);
  BUILTIN.set(s, list);
}

/* ------------------------------------------------------------------ parsing user input */

const CANON_RE = /^[A-Za-z_$][A-Za-z0-9_$]*\([A-Za-z0-9_$[\](),]*\)$/;

/** Split at top-level commas. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim() || out.length) out.push(cur);
  return out;
}

/**
 * Solidity's type aliases, which the ABI (and so the selector) always spells out: `transfer(address,uint)` is
 * transfer(address,uint256), 0xa9059cbb, while hashing it as written gives 0x6cb927d8, a selector no contract has.
 */
const TYPE_ALIASES: Record<string, string> = { uint: 'uint256', int: 'int256', byte: 'bytes1', fixed: 'fixed128x18', ufixed: 'ufixed128x18' };

/** One parameter's canonical type: names and data locations dropped, aliases spelled out, tuples written as (a,b). */
function canonType(p: string): string | null {
  let t = p.trim().replace(/^tuple\s*(?=\()/, '');
  if (t.startsWith('(')) {
    let depth = 0;
    let end = -1;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '(') depth++;
      if (t[i] === ')' && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) return null;
    const inner = t.slice(1, end).trim();
    const parts = inner ? splitTop(inner).map(canonType) : [];
    if (parts.some((x) => x === null)) return null;
    // array dimensions right after the tuple, then optionally a data location and a name: `(uint a, int b)[] memory s`
    const m = t.slice(end + 1).match(/^((?:\s*\[\d*\])*)\s*(.*)$/s)!;
    const tail = m[2].trim();
    if (tail && !/^[A-Za-z_$][\w$]*(?:\s+[A-Za-z_$][\w$]*)*$/.test(tail)) return null;
    return `(${parts.join(',')})${m[1].replace(/\s+/g, '')}`;
  }
  const m = t.split(/\s+/)[0].match(/^([a-z][a-z0-9]*)((?:\[\d*\])*)$/);
  return m ? `${TYPE_ALIASES[m[1]] ?? m[1]}${m[2]}` : null;
}

/** Solidity keywords that may follow a function's parameter list without changing its selector. */
const AFTER_PARAMS = new Set(['external', 'public', 'view', 'pure', 'payable', 'nonpayable', 'virtual', 'override', 'returns']);

/**
 * Is `rest` (what follows the parameter list) something a declaration may carry: words, each optionally followed by
 * a balanced (...) group (a returns clause, override(A, B), a modifier's arguments), and optionally a final { or ;?
 * Without the `function` keyword (`decl` false) only Solidity's own keywords are allowed. A linear scan, no regex
 * backtracking (the text is the caller's).
 */
function restOk(rest: string, decl: boolean): boolean {
  const n = rest.length;
  let i = 0;
  const skipWs = () => {
    while (i < n && /\s/.test(rest[i])) i++;
  };
  skipWs();
  while (i < n) {
    if (rest[i] === '{' || rest[i] === ';') {
      i++;
      skipWs();
      return i === n;
    }
    const m = /^[A-Za-z_$][\w$]*/.exec(rest.slice(i, i + 80));
    if (!m) return false;
    const word = m[0];
    if (!decl && !AFTER_PARAMS.has(word)) return false;
    i += word.length;
    skipWs();
    if (rest[i] === '(') {
      let depth = 0;
      let closed = false;
      for (; i < n; i++) {
        if (rest[i] === '(') depth++;
        else if (rest[i] === ')' && --depth === 0) {
          i++;
          closed = true;
          break;
        }
      }
      if (!closed) return false;
      skipWs();
    }
  }
  return true;
}

/**
 * A function signature in canonical form ('transfer(address,uint256)'), from what a person may type: an optional
 * "function" keyword, parameter names and data locations, type aliases (uint), a returns clause. After a `function`
 * keyword, modifiers (onlyOwner, nonReentrant, override(A, B)) are allowed too; without it only Solidity's own
 * keywords are, so two signatures in a row ("a(uint256) b(uint256)") are never read as one. null when it does not parse.
 */
export function canonicalSignature(text: string): string | null {
  const raw = text.trim();
  if (raw.length > 300) return null;
  const decl = /^function\s/.test(raw);
  const t = raw.replace(/^function\s+/, '');
  const open = t.indexOf('(');
  if (open <= 0) return null;
  const name = t.slice(0, open).trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) return null;
  let depth = 0;
  let close = -1;
  for (let i = open; i < t.length; i++) {
    if (t[i] === '(') depth++;
    if (t[i] === ')' && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close < 0) return null;
  const rest = t.slice(close + 1).trim();
  if (rest && !restOk(rest, decl)) return null;
  const inner = t.slice(open + 1, close).trim();
  const params = inner ? splitTop(inner).map(canonType) : [];
  if (params.some((x) => x === null)) return null;
  const sig = `${name}(${params.join(',')})`;
  return CANON_RE.test(sig) ? sig : null;
}

/** '0x' + 8 hex, or a function signature hashed with keccak. null when it is neither. */
export function parseSelectorInput(s: string): number | null {
  const t = String(s ?? '').trim();
  if (/^0x[0-9a-fA-F]{8}$/.test(t)) return parseInt(t.slice(2), 16);
  const sig = canonicalSignature(t);
  return sig ? parseInt(toFunctionSelector(sig).slice(2), 16) : null;
}

/** Split at line breaks, semicolons and commas outside parentheses (never at spaces: a declaration has them). */
function splitItems(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === '\n' || ch === '\r' || ch === ';' || (ch === ',' && depth === 0)) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Split at whitespace outside parentheses. */
function splitSpaces(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Free text (or one list item) to selector items. Items are separated by line breaks, semicolons and commas outside
 * parentheses, so `function multicall(bytes[] calldata data) external returns (bytes[] memory)` stays one item. An
 * item that does not parse as a whole but whose space-separated parts all do (`0xa9059cbb 0x095ea7b3`,
 * `a(uint256) b(address)`) is split into those parts; anything else is kept whole, for validation to name it.
 */
export function splitSelectorList(text: string, limit = Number.POSITIVE_INFINITY): string[] {
  const out: string[] = [];
  for (const item of splitItems(String(text ?? ''))) {
    if (out.length >= limit) break;
    if (parseSelectorInput(item) !== null) {
      out.push(item);
      continue;
    }
    const parts = splitSpaces(item);
    if (parts.length > 1 && parts.every((p) => parseSelectorInput(p) !== null)) out.push(...parts);
    else out.push(item);
  }
  return out.slice(0, limit);
}

/* ------------------------------------------------------------------ names: dictionary, cache, remote */

/** Where names came from: 'builtin', the signature database they were looked up in ('sourcify-4byte', a host name, or 'openchain' for rows from before), or null. */
export type Named = { names: string[]; source: string | null };

const NEGATIVE_TTL = 86_400;

/** Names for selectors from the dictionary and the lookup cache (no network). */
export function namesFor(selectors: number[]): Map<number, Named> {
  const out = new Map<number, Named>();
  const rest: number[] = [];
  for (const s of selectors) {
    const b = BUILTIN.get(s);
    if (b) out.set(s, { names: b, source: 'builtin' });
    else rest.push(s);
  }
  for (const part of chunk(rest, 400)) {
    for (const r of stmt(`SELECT selector, names, source FROM bytecode_signatures WHERE selector IN (${part.map(() => '?').join(',')})`).all(...part) as {
      selector: number;
      names: string;
      source: string | null;
    }[]) {
      let names: string[] = [];
      try {
        names = (JSON.parse(r.names) as unknown[]).filter((n): n is string => typeof n === 'string');
      } catch {
        names = [];
      }
      if (names.length) out.set(r.selector, { names, source: typeof r.source === 'string' && r.source ? r.source.slice(0, 80) : 'openchain' });
    }
  }
  for (const s of selectors) if (!out.has(s)) out.set(s, { names: [], source: null });
  return out;
}

/** Selectors that a remote lookup could still help with (not in the dictionary, no cached name, no fresh "unknown"). */
export function lookupCandidates(selectors: number[]): number[] {
  const rest = [...new Set(selectors)].filter((s) => !BUILTIN.has(s));
  const fresh = new Set<number>();
  for (const part of chunk(rest, 400))
    for (const r of stmt(`SELECT selector, names, fetched_at FROM bytecode_signatures WHERE selector IN (${part.map(() => '?').join(',')})`).all(...part) as {
      selector: number;
      names: string;
      fetched_at: number;
    }[])
      if (r.names !== '[]' || now() - r.fetched_at < NEGATIVE_TTL) fresh.add(r.selector);
  return rest.filter((s) => !fresh.has(s));
}

const DEFAULT_DB = 'https://api.4byte.sourcify.dev/signature-database/v1/lookup';
const signatureDb = () => {
  const v = process.env.BLAST_SIGNATURE_DB?.trim();
  return v && /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[\w./-]*$/.test(v) ? v : DEFAULT_DB;
};
const pacer = new Pacer(2);
export const LOOKUP_BATCH = 40;

/** The label names looked up in `db` are stored with: 'sourcify-4byte' for Sourcify's (the default), else its host. */
export function sourceLabel(db: string): string {
  if (db === DEFAULT_DB) return 'sourcify-4byte';
  try {
    return new URL(db).host.toLowerCase().slice(0, 80);
  } catch {
    return 'signature-db';
  }
}

/** After a 429 or 5xx no request goes out until then (Retry-After, else a minute, doubling while refusals repeat). */
const backoff = { until: 0, ms: 0 };
/** Tests only: forget a backoff. */
export function resetSignatureBackoff(): void {
  backoff.until = 0;
  backoff.ms = 0;
}
const retryAfterMs = (v: string | null): number | null => {
  if (!v) return null;
  if (/^\d{1,6}$/.test(v.trim())) return Number(v.trim()) * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
};

/** One lookup request: the descriptive User-Agent, no redirects, a deadline. Returns the status, the JSON body and Retry-After. */
async function ask(url: string, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; body: any; retryAfter: number | null }> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const r = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': sourcifyStatus().userAgent },
    redirect: 'manual',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await r.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: r.status, body, retryAfter: retryAfterMs(r.headers.get('retry-after')) };
}

/**
 * A remote name is kept only if it is a well-formed signature that really hashes to the selector, and canonical: the
 * text as given hashes to what viem's parser reads it as (withdraw()nonReentrant() parses as withdraw(), whose selector
 * it would otherwise borrow).
 */
export function acceptName(selector: number, name: unknown): name is string {
  if (typeof name !== 'string' || name.length > 300 || !CANON_RE.test(name)) return false;
  try {
    const sel = toFunctionSelector(name);
    return keccak256(stringToBytes(name)).slice(0, 10) === sel && parseInt(sel.slice(2), 16) === selector;
  } catch {
    return false;
  }
}

/**
 * Look unknown selectors up remotely (at most `max` per call, in batches of LOOKUP_BATCH) and cache the answers.
 * Returns how many were asked and how many got a name. Network failures are reported, never cached.
 */
export async function lookupRemote(selectors: number[], opts: { max?: number; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ asked: number; named: number; failed: number }> {
  const todo = lookupCandidates(selectors).slice(0, Math.max(0, opts.max ?? 100));
  let named = 0;
  let failed = 0;
  const db = signatureDb();
  const label = sourceLabel(db);
  const parts = chunk(todo, LOOKUP_BATCH);
  for (const [i, part] of parts.entries()) {
    if (opts.signal?.aborted) break;
    // Refused a moment ago (429 or 5xx): ask nothing until the wait is over; what is left counts as failed (not cached).
    if (Date.now() < backoff.until) {
      failed += parts.slice(i).reduce((n, p) => n + p.length, 0);
      break;
    }
    await pacer.take();
    const url = `${db}?function=${part.map(selectorHex).join(',')}&filter=false`;
    let body: any;
    try {
      const r = await ask(url, opts.timeoutMs ?? 10_000, opts.signal);
      if (r.status === 429 || r.status >= 500) {
        backoff.ms = Math.min(15 * 60_000, backoff.ms ? backoff.ms * 2 : 60_000);
        backoff.until = Date.now() + Math.max(r.retryAfter ?? 0, r.retryAfter === null ? backoff.ms : 0);
        throw new Error(`HTTP ${r.status}`);
      }
      if (r.status !== 200 || !r.body || typeof r.body !== 'object' || r.body.ok === false) throw new Error(`HTTP ${r.status}`);
      backoff.ms = 0;
      body = r.body;
    } catch {
      failed += part.length;
      continue;
    }
    const fn = body?.result?.function && typeof body.result.function === 'object' ? body.result.function : {};
    const t = now();
    for (const s of part) {
      const list = Array.isArray(fn[selectorHex(s)]) ? fn[selectorHex(s)] : [];
      const names = [...new Set(list.map((x: any) => x?.name).filter((n: unknown): n is string => acceptName(s, n)))].slice(0, 8);
      if (names.length) named++;
      stmt('INSERT INTO bytecode_signatures(selector, names, source, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT(selector) DO UPDATE SET names = excluded.names, source = excluded.source, fetched_at = excluded.fetched_at').run(
        s,
        JSON.stringify(names),
        label,
        t,
      );
    }
  }
  return { asked: todo.length, named, failed };
}
