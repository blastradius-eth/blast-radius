import { config, errText, redact } from '../config.ts';
import { DEFAULT_CHAIN, chainLabel, getChain } from '../chains.ts';
import { Pacer, fetchJson, sleep } from '../util/async.ts';
import { log } from '../util/log.ts';

/**
 * Etherscan V2 client: one API for every chain, selected by `chainid`.
 * Rate limits belong to keys, not chains, so there is ONE process-wide key pool with a pacer per key, and
 * `etherscan(chainId)` returns a thin facade bound to one chain that draws from that shared pool.
 * The paid key is used first; free keys add overflow capacity, each paced to its own limit. A key whose plan does
 * not cover a chain is parked for that chain only, and the call moves on to another key.
 * Keys are only ever placed in the request URL sent to Etherscan and are redacted from every log line.
 */
type Key = {
  key: string;
  label: string;
  pro: boolean;
  pacer: Pacer;
  disabledUntil: number;
  calls: number;
  byChain: Map<number, number>;
  /** chain id -> time until which this key is not used for that chain (its plan does not cover it) */
  parkedOn: Map<number, number>;
};

const BASE = 'https://api.etherscan.io/v2/api';
const PLAN_PARK_MS = 6 * 3600_000;
/** Far past any chain's head (Arbitrum is above 500M); Etherscan's own examples stop at 99,999,999. */
const MAX_BLOCK = 9_999_999_999;

export type EtherscanSource = {
  verified: boolean;
  name: string;
  compiler: string;
  optimization: boolean | null;
  runs: number | null;
  evmVersion: string;
  license: string;
  proxy: string;
  implementation: string;
  sourceCode: string;
  abi: string;
  similarMatch: string;
};

export type InternalTx = {
  blockNumber: string;
  timeStamp: string;
  hash: string;
  from: string;
  to: string;
  contractAddress: string;
  type: string;
  isError: string;
};

export class EtherscanError extends Error {
  fatal: boolean;
  /** No configured key can reach this chain (plan) or Etherscan does not serve it: skip the chain, keep its rows queued. */
  chainUnavailable: boolean;
  status: number | undefined;
  constructor(message: string, fatal = false, chainUnavailable = false) {
    super(message);
    this.fatal = fatal;
    this.chainUnavailable = chainUnavailable;
    this.status = chainUnavailable ? 503 : undefined;
  }
}

/** Every configured key with its own pacer and counters, shared by all chains. */
class KeyPool {
  keys: Key[] = [];

  constructor() {
    // Measured: the paid key is capped at 5 calls/s. Stay just under each key's limit.
    const proRate = Number(process.env.ETHERSCAN_PRO_RATE ?? 4.6);
    const freeRate = Number(process.env.ETHERSCAN_FREE_RATE ?? 2.4);
    const make = (key: string, label: string, pro: boolean, rate: number): Key => ({
      key,
      label,
      pro,
      pacer: new Pacer(rate),
      disabledUntil: 0,
      calls: 0,
      byChain: new Map(),
      parkedOn: new Map(),
    });
    if (config.etherscanProKey) this.keys.push(make(config.etherscanProKey, 'pro', true, proRate));
    config.etherscanKeys.forEach((k, i) => this.keys.push(make(k, `free#${i + 1}`, false, freeRate)));
    if (!this.keys.length) throw new Error('No Etherscan API key configured (set ETHERSCAN_PRO_API_KEY or ETHERSCAN_API_KEYS in .env)');
  }

  /** Pick the key that can send soonest on this chain; the paid key wins ties. Null when no key's plan covers the chain. */
  pick(chainId: number): Key | null {
    const t = Date.now();
    const usable = this.keys.filter((k) => (k.parkedOn.get(chainId) ?? 0) <= t);
    if (!usable.length) return null;
    let best: Key | null = null;
    let bestScore = Infinity;
    for (const k of usable) {
      if (k.disabledUntil > t) continue;
      const score = k.pacer.wait + (k.pro ? 0 : 60);
      if (score < bestScore) {
        best = k;
        bestScore = score;
      }
    }
    // every usable key is cooling down: take the one that recovers first
    return best ?? usable.reduce((a, b) => (a.disabledUntil < b.disabledUntil ? a : b));
  }

  stats() {
    const t = Date.now();
    return this.keys.map((k) => ({
      key: k.label,
      calls: k.calls,
      ratePerSec: +(1000 / k.pacer.interval).toFixed(2),
      byChain: Object.fromEntries(k.byChain),
      parkedOn: [...k.parkedOn.entries()].filter(([, until]) => until > t).map(([c]) => c),
    }));
  }
}

let pool: KeyPool | null = null;
const keyPool = () => (pool ??= new KeyPool());

/** Etherscan bound to one chain. All facades share the process-wide key pool. */
export class Etherscan {
  readonly chainId: number;

  constructor(chainId = DEFAULT_CHAIN) {
    getChain(chainId); // unknown chains fail here, before any request
    this.chainId = chainId;
    keyPool(); // fail fast when no key is configured
  }

  get keys(): Key[] {
    return keyPool().keys;
  }

  async call<T = any>(params: Record<string, string>, retries = 6): Promise<{ status: string; message: string; result: T }> {
    const keys = keyPool();
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const k = keys.pick(this.chainId);
      if (!k) throw new EtherscanError(`etherscan: no configured key's plan covers ${chainLabel(this.chainId)}`, true, true);
      if (k.disabledUntil > Date.now()) await sleep(k.disabledUntil - Date.now());
      await k.pacer.take();
      const u = new URL(BASE);
      u.searchParams.set('chainid', String(this.chainId));
      for (const [a, b] of Object.entries(params)) u.searchParams.set(a, b);
      u.searchParams.set('apikey', k.key);
      try {
        k.calls++;
        k.byChain.set(this.chainId, (k.byChain.get(this.chainId) ?? 0) + 1);
        const { status, body } = await fetchJson(u.toString(), { timeoutMs: 45_000 });
        if (status === 429 || status >= 500) throw new EtherscanError(`HTTP ${status}`);
        if (typeof body !== 'object' || body === null) throw new EtherscanError(`Unexpected response (HTTP ${status})`);
        const msg = `${body.message ?? ''} ${typeof body.result === 'string' ? body.result : ''}`;
        if (body.status === '0' && /rate limit/i.test(msg)) {
          if (/daily/i.test(msg)) {
            k.disabledUntil = Date.now() + 60 * 60_000;
            log.warn(`etherscan ${k.label}: daily limit reached, parking key for 1h`);
          } else {
            k.pacer.slowDown(1.3);
            k.pacer.backoff(1100);
          }
          throw new EtherscanError('rate limited');
        }
        if (body.status === '0' && /invalid api key|missing\/invalid api key/i.test(msg)) {
          k.disabledUntil = Date.now() + 24 * 3600_000;
          log.warn(`etherscan ${k.label}: key rejected, disabled`);
          throw new EtherscanError('invalid key');
        }
        // e.g. "Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage."
        if (body.status === '0' && /not supported for this chain|upgrade your api plan|plan for full chain coverage/i.test(msg)) {
          k.parkedOn.set(this.chainId, Date.now() + PLAN_PARK_MS);
          log.warn(`etherscan ${k.label}: its plan does not cover ${chainLabel(this.chainId)}; not using it there for 6h`);
          throw new EtherscanError('plan does not cover this chain');
        }
        if (body.status === '0' && /invalid chainid|missing or unsupported chainid|chainid not supported/i.test(msg)) {
          throw new EtherscanError(`etherscan does not serve ${chainLabel(this.chainId)}`, true, true);
        }
        if (body.status === '0' && /api pro endpoint/i.test(msg)) throw new EtherscanError('API Pro endpoint not available on this plan', true);
        return body;
      } catch (e) {
        lastErr = e;
        if ((e as EtherscanError).fatal) throw e;
        await sleep(250 * 2 ** Math.min(attempt, 4));
      }
    }
    // The message only (a stack would disclose local paths to API clients); 502: an upstream failed.
    throw Object.assign(new Error(`etherscan ${params.module}.${params.action} on chain ${this.chainId} failed: ${redact(errText(lastErr))}`), { status: 502 });
  }

  async getSourceCode(address: string): Promise<EtherscanSource> {
    const r = await this.call<any[]>({ module: 'contract', action: 'getsourcecode', address });
    const x = Array.isArray(r.result) ? r.result[0] ?? {} : {};
    const sourceCode: string = x.SourceCode ?? '';
    return {
      verified: sourceCode.length > 0,
      name: x.ContractName ?? '',
      compiler: x.CompilerVersion ?? '',
      optimization: x.OptimizationUsed === undefined || x.OptimizationUsed === '' ? null : x.OptimizationUsed === '1',
      runs: x.Runs ? Number(x.Runs) : null,
      evmVersion: x.EVMVersion ?? '',
      license: x.LicenseType ?? '',
      proxy: String(x.Proxy ?? '0'),
      implementation: (x.Implementation ?? '').toLowerCase(),
      sourceCode,
      abi: x.ABI ?? '',
      similarMatch: (x.SimilarMatch ?? '').toLowerCase(),
    };
  }

  /** All internal transactions of an address in a block window (max 10k per call). */
  async internalTxs(address: string, startBlock: number, endBlock: number): Promise<InternalTx[]> {
    const r = await this.call<InternalTx[] | string>({
      module: 'account',
      action: 'txlistinternal',
      address,
      startblock: String(startBlock),
      endblock: String(endBlock),
      page: '1',
      offset: '10000',
      sort: 'asc',
    });
    return Array.isArray(r.result) ? r.result : [];
  }

  /**
   * Every contract an address created via CREATE/CREATE2 (internal transactions), walking past the 10k window.
   * Throws the signal's reason when aborted between pages, so a partial child list is never mistaken for a full one.
   */
  async createdContracts(address: string, opts: { fromBlock?: number; toBlock?: number; signal?: AbortSignal } = {}): Promise<{ address: string; block: number }[]> {
    const out = new Map<string, number>();
    let start = opts.fromBlock ?? 0;
    const end = opts.toBlock ?? MAX_BLOCK;
    for (let guard = 0; guard < 500; guard++) {
      opts.signal?.throwIfAborted();
      const txs = await this.internalTxs(address, start, end);
      for (const t of txs) {
        if (/^create/i.test(t.type) && t.contractAddress && t.isError !== '1' && t.from.toLowerCase() === address.toLowerCase()) {
          out.set(t.contractAddress.toLowerCase(), Number(t.blockNumber));
        }
      }
      if (txs.length < 10_000) break;
      const last = Number(txs[txs.length - 1].blockNumber);
      if (last <= start) break;
      start = last; // the boundary block is re-read; the Map dedupes it
    }
    return [...out.entries()].map(([a, b]) => ({ address: a, block: b }));
  }

  async blockByTime(timestamp: number, closest: 'before' | 'after' = 'before'): Promise<number> {
    const r = await this.call<string>({ module: 'block', action: 'getblocknobytime', timestamp: String(timestamp), closest });
    return Number(r.result);
  }

  async contractCreation(addresses: string[]): Promise<{ contractAddress: string; contractCreator: string; txHash: string }[]> {
    const r = await this.call<any[]>({ module: 'contract', action: 'getcontractcreation', contractaddresses: addresses.join(',') });
    return Array.isArray(r.result) ? r.result : [];
  }

  /** Per-key counters for the whole pool (calls on every chain, with a per-chain breakdown). */
  stats() {
    return keyPool().stats();
  }
}

const facades = new Map<number, Etherscan>();

/** The Etherscan facade for a chain (default Ethereum). Every facade shares one key pool and its pacers. */
export function etherscan(chainId = DEFAULT_CHAIN): Etherscan {
  let e = facades.get(chainId);
  if (!e) {
    e = new Etherscan(chainId);
    facades.set(chainId, e);
  }
  return e;
}
