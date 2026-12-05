/**
 * The example of a similarTo query (or of `bytecode similar`): which code to compare against.
 *
 * The example's chain is `similarChain` when given, else the chain being searched when the example is indexed
 * there, else the first chain where it is indexed, else the chain being searched. A proxy is compared through the
 * code it runs (contracts.implementation when indexed; otherwise EIP-1167 clones, short forwarders and EIP-1967
 * proxies are resolved from their code and storage). Code that is not analyzed yet is fetched by RPC once. The code
 * of an indexed contract is then analyzed and stored (as the backfill would); the code of an address that is not
 * indexed is analyzed in memory only (store.ts ephemeralCode): a query (POST /api/query is not a write route, and a
 * share link runs on open) never grows the database or adds attacker-chosen code to it. Answers are memoized for a
 * minute (at most MEMO_MAX examples), so a query over several chains fetches once.
 */
import { httpError } from '../../core/registry.ts';
import { getChain } from '../../chains.ts';
import { getContract, stmt, tx } from '../../db/db.ts';
import { rpc } from '../../sources/rpc.ts';
import { hexToBytes } from './evm.ts';
import { ANALYZER_VERSION } from './analyze.ts';
import { chainsWithData, codeBytes, codeHashOf, ensureCode, ephemeralCode, getAddress, getCode, linkAddress, onDemandLink, type CodeRow } from './store.ts';

export const EIP1967_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

export type Example = {
  /** Chain the example lives on. */
  chainId: number;
  /** The address whose code is compared (the implementation when the requested address is a proxy). */
  address: string;
  /** The address that was asked for. */
  requested: string;
  /** Set when the requested address is a proxy: how its code was resolved. */
  via: string | null;
  code: CodeRow;
};

const memo = new Map<string, { at: number; p: Promise<Example> }>();
const MEMO_MS = 60_000;
const MEMO_MAX = 200;

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

async function fetchCode(chainId: number, address: string): Promise<Uint8Array> {
  let res;
  try {
    res = await rpc(chainId).batch([{ method: 'eth_getCode', params: [address, 'latest'] }]);
  } catch (e) {
    throw httpError(502, `Could not fetch the code of ${address} on ${getChain(chainId).name}: ${(e as Error).message ?? e}`);
  }
  const r = res[0];
  if (!r || typeof r.result !== 'string') throw httpError(502, `Could not fetch the code of ${address} on ${getChain(chainId).name}: ${r?.error?.message ?? 'no result'}`);
  return hexToBytes(r.result);
}

async function readImplSlot(chainId: number, address: string): Promise<string | null> {
  try {
    const [r] = await rpc(chainId).batch([{ method: 'eth_getStorageAt', params: [address, EIP1967_SLOT, 'latest'] }]);
    const w = typeof r?.result === 'string' ? r.result : '';
    if (!/^0x[0-9a-fA-F]{64}$/.test(w) || !/^0x0{24}/.test(w)) return null;
    const a = `0x${w.slice(26).toLowerCase()}`;
    return /^0x0{40}$/.test(a) ? null : a;
  } catch {
    return null;
  }
}

/** A stored analysis that can serve as an example (current analyzer version, code kept). */
const usable = (row: CodeRow | undefined): CodeRow | null => (row && row.blob && row.version >= ANALYZER_VERSION ? row : null);

/**
 * The analyzed code at an address: stored when the index (or a check) knows its code (re-analyzed from the stored
 * code when an older analyzer made it: no RPC), else fetched now. An indexed contract's code is stored and its
 * address check recorded; an address that is not indexed gets an in-memory analysis, unless the code itself is
 * already stored (a byte-identical indexed contract).
 */
async function codeAt(chainId: number, address: string): Promise<CodeRow> {
  const c = getContract(chainId, address);
  const seen = getAddress(chainId, address);
  const known = seen && (seen.status === 'ok' || seen.status === 'mismatch') ? seen.code_hash : (c?.code_hash ?? null);
  const storedRow = known ? getCode(known) : undefined;
  if (usable(storedRow)) return storedRow!;
  const kept = storedRow ? codeBytes(storedRow) : null;
  if (storedRow && kept) return tx(() => ensureCode(storedRow.code_hash, kept).row);
  const bytes = await fetchCode(chainId, address);
  const hash = codeHashOf(bytes);
  if (!hash) throw httpError(404, `${address} has no code on ${getChain(chainId).name}.`);
  if (!c) return usable(getCode(hash)) ?? ephemeralCode(hash, bytes);
  return tx(() => {
    const { row, analyzed } = ensureCode(hash, bytes);
    // the contract as it is now: the core may have stored its code while this read was in flight
    linkAddress(chainId, address, { codeHash: hash, row, ...onDemandLink(getContract(chainId, address) ?? c, hash), source: 'on-demand', fresh: analyzed });
    return row;
  });
}

async function resolve(chainId: number, requested: string): Promise<Example> {
  const indexed = getContract(chainId, requested);
  if (indexed?.implementation && /^0x[0-9a-f]{40}$/.test(indexed.implementation) && indexed.implementation !== requested) {
    return { chainId, address: indexed.implementation, requested, via: `${indexed.proxy_kind ?? 'proxy'} ${short(requested)}`, code: await codeAt(chainId, indexed.implementation) };
  }
  const code = await codeAt(chainId, requested);
  if (!indexed) {
    // not indexed: resolve minimal proxies and EIP-1967 proxies from the code itself
    let target: string | null = null;
    let how = '';
    if ((code.proxy === 'eip1167' || code.proxy === 'forwarder') && code.proxy_target) {
      target = code.proxy_target;
      how = code.proxy;
    } else if (code.size < 4096 && code.flags.split(' ').includes('delegatecall')) {
      target = await readImplSlot(chainId, requested);
      how = 'eip1967';
    }
    if (target && target !== requested) return { chainId, address: target, requested, via: `${how} ${short(requested)}`, code: await codeAt(chainId, target) };
  }
  return { chainId, address: requested, requested, via: null, code };
}

/** Where the example lives: see the module comment. */
export function exampleChain(address: string, similarChain: number | undefined, searching: number): number {
  if (similarChain !== undefined) return similarChain;
  const on = (c: number) => !!stmt('SELECT 1 FROM contracts WHERE chain_id = ? AND address = ?').get(c, address);
  if (on(searching)) return searching;
  return chainsWithData().sort((a, b) => a - b).find(on) ?? searching;
}

export function ensureExample(address: string, similarChain: number | undefined, searching: number): Promise<Example> {
  const a = String(address).toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return Promise.reject(httpError(400, 'similarTo: not an address'));
  const chainId = exampleChain(a, similarChain, searching);
  const k = `${chainId}:${a}`;
  const hit = memo.get(k);
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.p;
  const p = resolve(chainId, a);
  memo.delete(k);
  memo.set(k, { at: Date.now(), p });
  p.catch(() => memo.delete(k));
  if (memo.size > MEMO_MAX) {
    for (const [key, v] of memo) if (Date.now() - v.at >= MEMO_MS) memo.delete(key);
    // still full of fresh entries (many examples within a minute): the oldest go first
    for (const key of memo.keys()) {
      if (memo.size <= MEMO_MAX) break;
      memo.delete(key);
    }
  }
  return p;
}

/** Forget memoized examples (tests). */
export const clearExamples = () => memo.clear();
