/**
 * Valuation feature tests, fully offline: a fake chain answers JSON-RPC (Multicall3 aggregate3 included), and
 * DefiLlama and Blockscout are answered by a fetch mock. Covers the EVM helpers, the DEX price source, the four
 * adapters, caching by exact block and failure handling, hostile contracts (self-reported numbers are bounded by real
 * balances), addresses an adapter did not get to (never cached as holding nothing), the query engine integration
 * (enricher and badge rule), the routes, the CLI commands, the warm job (address list and stored result), the
 * discovery service and the price-source hook.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, encodeFunctionResult, parseAbi, type Hex } from 'viem';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'valuation', featuresDir, env: { BLAST_ADAPTER_TIMEOUT_MS: '8000', BLAST_VALUATION_HOLDINGS_MAX: '200' } });
after(env.cleanup);
const { loaded, d } = await bootTest(env);

const reg = await import('../src/core/registry.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const engine = await import('../src/query/engine.ts');
const jobs = await import('../src/core/jobs.ts');
const evm = await import('../src/features/valuation/evm.ts');
const store = await import('../src/features/valuation/store.ts');
const runner = await import('../src/features/valuation/runner.ts');
const dex = await import('../src/features/valuation/dex.ts');
const pricing = await import('../src/features/valuation/pricing.ts');
const explainMod = await import('../src/features/valuation/explain.ts');
const holdings = await import('../src/features/valuation/holdings.ts');
const { curveAdapter } = await import('../src/features/valuation/curve.ts');
const { univ2Adapter } = await import('../src/features/valuation/univ2.ts');
const { erc4626Adapter } = await import('../src/features/valuation/erc4626.ts');
const feature = await import('../src/features/valuation/index.ts');
const valuation = await import('../src/value/valuation.ts');
const { SEL } = evm;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* =============================================================================================== the fake chain */

const MC = '0xca11bde05977b3631167028862be2a173976ca11';
const MC_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const AGG = '0x82ad56cb';
const GET_ETH_BALANCE = '0x4d2301cc';

type Fn = (args: string) => string | null; // hex return data, or null to revert
const code = new Map<string, Record<string, Fn>>();
const tokenBal = new Map<string, bigint>(); // `${token}:${holder}`
const ethBal = new Map<string, bigint>();
const W = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
const A = (a: string) => a.slice(2).toLowerCase().padStart(64, '0');
const ret = (...words: string[]) => `0x${words.join('')}`;
const argAddr = (args: string, i: number) => `0x${args.slice(i * 64 + 24, (i + 1) * 64)}`;
const argUint = (args: string, i: number) => BigInt(`0x${args.slice(i * 64, (i + 1) * 64) || '0'}`);
const strRet = (s: string) => {
  const hex = Buffer.from(s).toString('hex');
  return `0x${W(32)}${W(hex.length / 2)}${hex.padEnd(Math.max(64, Math.ceil(hex.length / 64) * 64), '0')}`;
};
const E18 = 10n ** 18n;
const addr = (hex2: string) => `0x${hex2.repeat(20)}`;

let subcalls = 0;
let rpcFail: ((method: string, to?: string) => boolean) | null = null;
/** A whole aggregate3 eth_call containing a call to one of these fails (as an out-of-gas would). */
const bombs = new Set<string>();

function exec(to: string, data: string): { ok: boolean; data: string } {
  subcalls++;
  if (to === MC && data.startsWith(GET_ETH_BALANCE)) return { ok: true, data: ret(W(ethBal.get(argAddr(data.slice(10), 0)) ?? 0n)) };
  const c = code.get(to.toLowerCase());
  if (!c) return { ok: true, data: '0x' }; // no code
  const h = c[data.slice(0, 10)] ?? c.fallback;
  if (!h) return { ok: false, data: '0x' };
  const r = h(data.slice(10));
  return r === null ? { ok: false, data: '0x' } : { ok: true, data: r };
}

const HEAD = 18_100_000;
const BLOCK = 18_000_000;
const NOW = Math.floor(Date.now() / 1000);
const tsOf = (b: number) => NOW - 30 - (HEAD - b) * 12;

function handle(r: { method: string; params: any[] }): { result?: any; error?: { code: number; message: string } } {
  if (rpcFail?.(r.method, r.params?.[0]?.to)) return { error: { code: -32000, message: 'upstream down' } };
  if (r.method === 'eth_call') {
    const to = String(r.params[0].to).toLowerCase();
    const data = String(r.params[0].data);
    if (to === MC && data.startsWith(AGG)) {
      const { args } = decodeFunctionData({ abi: MC_ABI, data: data as Hex });
      const list = args[0] as readonly { target: string; callData: string }[];
      if (list.some((c) => bombs.has(c.target.toLowerCase()))) return { error: { code: -32000, message: 'out of gas' } };
      const results = list.map((c) => {
        const x = exec(c.target.toLowerCase(), c.callData);
        return { success: x.ok, returnData: x.data as Hex };
      });
      return { result: encodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', result: results }) };
    }
    if (bombs.has(to)) return { error: { code: 3, message: 'execution reverted' } };
    const x = exec(to, data);
    return x.ok ? { result: x.data } : { error: { code: 3, message: 'execution reverted' } };
  }
  if (r.method === 'eth_getBalance' && unansweredBalance.has(String(r.params[0]).toLowerCase())) return { error: { code: -32005, message: 'project ID request rate exceeded' } };
  if (r.method === 'eth_getBalance') return { result: `0x${(ethBal.get(String(r.params[0]).toLowerCase()) ?? 0n).toString(16)}` };
  if (r.method === 'eth_blockNumber') return { result: `0x${HEAD.toString(16)}` };
  if (r.method === 'eth_getBlockByNumber') {
    const n = r.params[0] === 'latest' ? HEAD : Number(r.params[0]);
    return { result: { number: `0x${n.toString(16)}`, timestamp: `0x${tsOf(n).toString(16)}` } };
  }
  return { error: { code: -1, message: `not mocked: ${r.method}` } };
}

/** Addresses whose eth_getBalance the mocked RPC leaves unanswered (rate-limited), as Infura does under load. */
const unansweredBalance = new Set<string>();

const pool = rpc(1);
const real = { batch: pool.batch, call: pool.call, block: pool.block, blockNumber: pool.blockNumber };
let posts = 0;
const ethCallsSeen: string[] = [];
pool.batch = async (reqs) => {
  posts++;
  if (rpcFail?.('batch')) throw new Error('rpc request on chain 1 failed: upstream down');
  for (const q of reqs) if (q.method === 'eth_call') ethCallsSeen.push(String((q.params[0] as { to: string }).to).toLowerCase());
  return reqs.map((q) => handle(q as { method: string; params: any[] }));
};
pool.call = async (method, params) => {
  const r = handle({ method, params });
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};
pool.blockNumber = async () => HEAD;
pool.block = async (tag) => {
  const n = tag === 'latest' ? HEAD : Number(tag);
  return { number: n, timestamp: tsOf(n) };
};

/* ------------------------------------------------------------------------------------- DefiLlama + Blockscout */

const llama = new Map<string, number>();
const llamaDec = new Map<string, number>();
let llamaDown = false;
const blockscout = new Map<string, unknown[] | number>(); // address -> items, or an HTTP status
const slowBlockscout = new Map<string, number>(); // address -> delay in ms before answering
const publicDown = new Set<string>(); // addresses the keyless instance answers with a 500 (the PRO API still answers)
const fetched: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  fetched.push(url);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (url.startsWith('https://coins.llama.fi/prices/')) {
    if (llamaDown) return new Response('down', { status: 500 });
    const m = url.match(/prices\/(?:historical\/\d+|current)\/([^?]+)/);
    const coins: Record<string, unknown> = {};
    for (const id of decodeURIComponent(m?.[1] ?? '').split(',')) if (llama.has(id)) coins[id] = { price: llama.get(id), decimals: llamaDec.get(id) ?? 18, symbol: 'X', confidence: 0.99 };
    return json({ coins });
  }
  // The keyless instance, or (with a key) the PRO API for Ethereum: the same answers.
  const bs = url.match(/^https:\/\/(?:eth\.blockscout\.com|api\.blockscout\.com\/1)\/api\/v2\/addresses\/(0x[0-9a-f]{40})\/token-balances$/);
  if (bs) {
    if (url.startsWith('https://eth.') && publicDown.has(bs[1])) return json({ message: 'Internal Server Error' }, 500);
    const delay = slowBlockscout.get(bs[1]);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const v = blockscout.get(bs[1]);
    if (v === undefined) return json({ message: 'Not found' }, 404);
    if (typeof v === 'number') return new Response(JSON.stringify({ message: 'nope' }), { status: v, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '50' } });
    return json(v);
  }
  throw new Error(`unexpected fetch in test: ${url}`);
}) as typeof fetch;

after(() => {
  Object.assign(pool, real);
  globalThis.fetch = realFetch;
});

/* ------------------------------------------------------------------------------------- contracts */

const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';
const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const UNIV2 = '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f';
const SUSHI = '0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac';
const UNIV3 = '0x1f98431c8ad98523631ae4a59f267346ea31f984';
const ETH_PLACEHOLDER = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

const ALT = addr('a1'); // DefiLlama: $2
const PEG = addr('a2'); // unpriced; only market is the Curve pool against ETH
const MEME = addr('a3'); // unpriced by DefiLlama; Uniswap V2 pair with WETH ($500k) and a V3 pool with USDC
const THIN = addr('a4'); // unpriced; thin V2 pair ($30k)
const SPAM = addr('a5'); // unpriced, no pools
const ODD = addr('a6'); // unpriced; only in a pair of an unknown V2 fork
const DUST = addr('a7'); // unpriced; V2 pair under the minimum liquidity
const LP3 = addr('b1'); // a Curve pool that is its own LP token (DAI / USDC), not priced by DefiLlama
const BADTOK = addr('b2'); // decimals() reverts

const CURVE_ETH = addr('c1'); // factory plain pool [ETH, PEG]: coins(uint256), get_dy(int128)
const CURVE_OLD = addr('c2'); // old pool [DAI, ALT]: coins(int128)
const METAPOOL = addr('c3'); // [ALT, LP3]
const CURVE_BAD = addr('c4'); // [DAI, BADTOK]
const PAIR_MEME = addr('d1');
const PAIR_THIN = addr('d2');
const PAIR_DUST = addr('d3');
const PAIR_FORK = addr('d4'); // [WETH, ODD], factory unknown
const FORK_FACTORY = addr('d9');
const V3_MEME = addr('e1');
const VAULT_DAI = addr('f1');
const VAULT_ALT = addr('f2');
const HOLDER = addr('91');
const HOLDER2 = addr('92');
const HOLDER3 = addr('93');
const CLONES = Array.from({ length: 40 }, (_, i) => `0x${(0x7000 + i).toString(16).padStart(40, '0')}`);
const BOMB = addr('66');

function erc20(a: string, symbol: string, decimals: number, supply = 0n) {
  code.set(a, {
    [SEL.balanceOf]: (args) => ret(W(tokenBal.get(`${a}:${argAddr(args, 0)}`) ?? 0n)),
    [SEL.decimals]: () => ret(W(decimals)),
    [SEL.symbol]: () => strRet(symbol),
    [SEL.totalSupply]: () => ret(W(supply)),
  });
}
const setBal = (token: string, holder: string, raw: bigint) => tokenBal.set(`${token}:${holder}`, raw);

for (const [a, s, dec] of [
  [WETH, 'WETH', 18],
  [USDC, 'USDC', 6],
  [DAI, 'DAI', 18],
  [USDT, 'USDT', 6],
  [ALT, 'ALT', 18],
  [PEG, 'PEG', 18],
  [MEME, 'MEME', 18],
  [THIN, 'THIN', 18],
  [SPAM, 'FREE\u202eCLAIM', 18],
  [ODD, 'ODD', 18],
  [DUST, 'DUST', 18],
] as [string, string, number][])
  // Every token held anywhere has a supply (the DEX source prices only ERC-20s with one at the block).
  erc20(a, s, dec, a === MEME ? 10_000_000n * E18 : 10n ** 9n * 10n ** BigInt(dec));
code.set(BADTOK, { [SEL.balanceOf]: () => ret(W(5n)), [SEL.decimals]: () => null, [SEL.symbol]: () => null });

for (const [id, p] of [
  ['coingecko:ethereum', 2000],
  [`ethereum:${WETH}`, 2000],
  [`ethereum:${USDC}`, 0.999],
  [`ethereum:${DAI}`, 1],
  [`ethereum:${USDT}`, 1],
  [`ethereum:${ALT}`, 2],
  ['ethereum:0x83f20f44975d03b1b09e64809b757c47f942beea', 1.02], // sDAI share
] as [string, number][])
  llama.set(id, p);
llamaDec.set(`ethereum:${USDC}`, 6);
llamaDec.set(`ethereum:${USDT}`, 6);

function curvePool(a: string, coins: string[], variant: 'u' | 'i', opts: { rate?: bigint; vp?: bigint; eth?: boolean } = {}) {
  const coin = (args: string) => {
    const i = Number(argUint(args, 0));
    return i < coins.length ? ret(A(coins[i])) : null;
  };
  const impl: Record<string, Fn> = {
    [variant === 'u' ? SEL.coinsU : SEL.coinsI]: coin,
    // Factory plain pools: get_dy takes int128 whatever coins() takes; rate is j-per-i x 1e18.
    [SEL.getDyI]: (args) => ret(W((argUint(args, 2) * (opts.rate ?? E18)) / E18)),
  };
  if (opts.vp) impl[SEL.getVirtualPrice] = () => ret(W(opts.vp!));
  if (opts.eth) impl.fallback = () => '0x'; // __default__ payable
  code.set(a, impl);
}

curvePool(CURVE_ETH, [ETH_PLACEHOLDER, PEG], 'u', { rate: (98n * E18) / 100n, eth: true });
ethBal.set(CURVE_ETH, 900n * E18);
setBal(PEG, CURVE_ETH, 1000n * E18);

curvePool(CURVE_OLD, [DAI, ALT], 'i');
setBal(DAI, CURVE_OLD, 100n * E18);
setBal(ALT, CURVE_OLD, 50n * E18);

curvePool(LP3, [DAI, USDC], 'u', { vp: (102n * E18) / 100n });
erc20(LP3, 'lp3-f', 18, 1_000_000n * E18); // the pool is also its token (the LP's balanceOf/decimals/symbol/supply)
setBal(DAI, LP3, 520_000n * E18); // real balances: $1,019,500 behind 1M LP tokens
setBal(USDC, LP3, 500_000n * 10n ** 6n);
Object.assign(code.get(LP3)!, { [SEL.coinsU]: (args: string) => ([DAI, USDC][Number(argUint(args, 0))] ? ret(A([DAI, USDC][Number(argUint(args, 0))])) : null), [SEL.getVirtualPrice]: () => ret(W((102n * E18) / 100n)) });

curvePool(METAPOOL, [ALT, LP3], 'u');
setBal(ALT, METAPOOL, 10n * E18);
setBal(LP3, METAPOOL, 1000n * E18);

curvePool(CURVE_BAD, [DAI, BADTOK], 'u');
setBal(DAI, CURVE_BAD, 7n * E18);

function v2pair(a: string, t0: string, t1: string, r0: bigint, r1: bigint, factory: string) {
  code.set(a, {
    [SEL.token0]: () => ret(A(t0)),
    [SEL.token1]: () => ret(A(t1)),
    [SEL.getReserves]: () => ret(W(r0), W(r1), W(1)),
    [SEL.factory]: () => ret(A(factory)),
  });
  setBal(t0, a, r0);
  setBal(t1, a, r1);
}
v2pair(PAIR_MEME, MEME, WETH, 1_000_000n * E18, 250n * E18, UNIV2); // $0.50, $500k WETH side
v2pair(PAIR_THIN, THIN, WETH, 1000n * E18, 15n * E18, UNIV2); // $30, $30k WETH side
v2pair(PAIR_DUST, DUST, WETH, 1000n * E18, 5n * E18, UNIV2); // $10k: under the minimum
v2pair(PAIR_FORK, WETH, ODD, 10n * E18, 5000n * E18, FORK_FACTORY); // ODD implied at $4

const pairs = new Map<string, string>([
  [[MEME, WETH].sort().join(), PAIR_MEME],
  [[THIN, WETH].sort().join(), PAIR_THIN],
  [[DUST, WETH].sort().join(), PAIR_DUST],
]);
code.set(UNIV2, { [SEL.getPair]: (args) => ret(A(pairs.get([argAddr(args, 0), argAddr(args, 1)].sort().join()) ?? evm.ZERO)) });
code.set(SUSHI, { [SEL.getPair]: () => ret(A(evm.ZERO)) });
// MEME/USDC 0.3% V3 pool at $0.52: token0 = MEME (0xa3a3.. < 0xa0b8..? no: USDC sorts first), so token0 = USDC.
const v3pools = new Map<string, string>([[[MEME, USDC].sort().join() + ':3000', V3_MEME]]);
code.set(UNIV3, { [SEL.getPool]: (args) => ret(A(v3pools.get([argAddr(args, 0), argAddr(args, 1)].sort().join() + `:${argUint(args, 2)}`) ?? evm.ZERO)) });
{
  // token0 = USDC (6 decimals), token1 = MEME (18): price of USDC in MEME = 1 / 0.52 (whole units).
  const p01 = (1 / 0.52) * 10 ** (6 - 18) ** 1; // placeholder, replaced below
  void p01;
  const humanToken0InToken1 = 1 / 0.52; // MEME per USDC
  const raw = humanToken0InToken1 * 10 ** (18 - 6); // token1 raw per token0 raw
  const sqrtP = BigInt(Math.round(Math.sqrt(raw) * 2 ** 96));
  const L = 10n ** 17n; // virtual USDC reserve = L * 2^96 / sqrtP, about $72k
  code.set(V3_MEME, { [SEL.slot0]: () => ret(W(sqrtP), W(0), W(0), W(0), W(0), W(0), W(1)), [SEL.liquidity]: () => ret(W(L)), [SEL.token0]: () => ret(A(USDC)) });
  setBal(USDC, V3_MEME, 100_000n * 10n ** 6n);
}

/** An ERC-4626 vault: 1 share = 1 asset unless `perShare` (assets per share, x 1e18) says otherwise. */
function vault(a: string, asset: string, total: bigint, supply = total, perShare = E18) {
  code.set(a, {
    [SEL.asset]: () => ret(A(asset)),
    [SEL.totalAssets]: () => ret(W(total)),
    [SEL.convertToShares]: (args) => ret(W((argUint(args, 0) * E18) / perShare)),
    [SEL.convertToAssets]: (args) => ret(W((argUint(args, 0) * perShare) / E18)),
    [SEL.totalSupply]: () => ret(W(supply)),
    [SEL.decimals]: () => ret(W(18)),
    [SEL.symbol]: () => strRet('vTOKEN'),
    [SEL.balanceOf]: (args) => ret(W(tokenBal.get(`${a}:${argAddr(args, 0)}`) ?? 0n)),
  });
}
vault(VAULT_DAI, DAI, 1_000_000n * E18); // deploys its DAI elsewhere; the share has no DefiLlama price
const SDAI = '0x83f20f44975d03b1b09e64809b757c47f942beea'; // on the core token list; DefiLlama prices the share
vault(SDAI, DAI, 2_000_000n * E18);
setBal(DAI, VAULT_DAI, 10_000n * E18); // idle: the core counts this part
vault(VAULT_ALT, ALT, 500n * E18);
setBal(ALT, VAULT_ALT, 500n * E18); // holds all of its ALT itself

for (const h of [HOLDER, HOLDER2, HOLDER3]) code.set(h, { [SEL.decimals]: () => null });
setBal(ALT, HOLDER, 10n * E18);
setBal(MEME, HOLDER, 2000n * E18);
setBal(SPAM, HOLDER, 1_000_000n * E18);
setBal(ALT, HOLDER2, 1n * E18);
setBal(ALT, HOLDER3, 3n * E18);
ethBal.set(HOLDER3, 5n * E18); // the core finds value here: holdings looks at it first

for (const c of CLONES) code.set(c, { [SEL.balanceOf]: () => ret(W(0)), [SEL.decimals]: () => ret(W(18)) });

const bsItem = (token: string, value: bigint, extra: Record<string, unknown> = {}) => ({
  value: value.toString(),
  token_id: null,
  token: { address_hash: token, decimals: '18', symbol: 'SYM', type: 'ERC-20', reputation: 'ok', exchange_rate: null, holders_count: '10', ...extra },
});
blockscout.set(HOLDER, [
  bsItem(ALT, 10n * E18, { exchange_rate: '2' }),
  bsItem(MEME, 2000n * E18),
  bsItem(SPAM, 1_000_000n * E18, { holders_count: '90000' }),
  bsItem(WETH, 1n, { exchange_rate: '2000' }), // the core counts WETH
  bsItem(addr('a8'), 5n, { reputation: 'scam' }),
  { value: '1', token_id: '7', token: { address_hash: addr('a9'), type: 'ERC-721', decimals: null } },
  { value: '1', token: { address_hash: '<script>', type: 'ERC-20', decimals: '18' } },
]);
blockscout.set(HOLDER2, [bsItem(ALT, 1n * E18)]);
blockscout.set(HOLDER3, [bsItem(ALT, 3n * E18)]);

// The index: verified contracts (seedContract) with code hashes for grouping, and 40 clones sharing one hash.
const seed = (a: string, name: string, hash: string, extra: Partial<Parameters<typeof seedContract>[1]> = {}) => seedContract(d, { chain: 1, address: a, name, code: hash, sources: `S-${a}`, ...extra });
seed(CURVE_ETH, 'PlainPool', 'H-curve-eth');
seed(CURVE_OLD, 'OldPool', 'H-curve-old');
seed(METAPOOL, 'MetaPool', 'H-meta');
seed(CURVE_BAD, 'BadPool', 'H-bad');
seed(PAIR_MEME, 'UniswapV2Pair', 'H-pair');
seed(PAIR_THIN, 'UniswapV2Pair', 'H-pair');
seed(PAIR_FORK, 'ForkPair', 'H-fork');
seed(VAULT_DAI, 'Vault', 'H-vault-dai');
seed(VAULT_ALT, 'Vault', 'H-vault-alt');
seed(HOLDER, 'Treasury', 'H-holder');
seed(HOLDER2, 'Treasury2', 'H-holder2');
seed(HOLDER3, 'Treasury3', 'H-holder3');
for (const c of CLONES) seed(c, '', 'H-clone', { verified: 0, status: 'clone', implementation: addr('7f'), proxyKind: 'eip1167' });
for (const a of [CURVE_ETH, PAIR_FORK, VAULT_DAI, VAULT_ALT, HOLDER]) d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'vy:nonreentrant-shared-key')").run(a);

const at = (block = BLOCK) => runner.atFor(1, block, tsOf(block));
const counted = () => runner.baseCounted(1);
const ctxFor = (block = BLOCK) => ({ countedTokens: counted(), timestamp: tsOf(block) });

function clearCaches() {
  for (const t of ['valuation_assets', 'valuation_probes', 'valuation_shapes', 'valuation_holdings', 'valuation_prices', 'valuation_pools', 'valuation_extras', 'valuations']) d.exec(`DELETE FROM ${t}`);
  d.exec("DELETE FROM kv WHERE k LIKE 'price:%'");
}
beforeEach(() => {
  rpcFail = null;
  bombs.clear();
  llamaDown = false;
});

/* =============================================================================================== tests */

test('the feature loads: migration, four adapters in order, enricher, routes, commands, job', () => {
  assert.deepEqual(
    loaded.map((f) => [f.name, f.ok]),
    [['valuation', true]],
  );
  assert.deepEqual(
    reg.valuationAdapters().map((a) => a.id),
    ['curve', 'univ2', 'erc4626', 'holdings'],
  );
  assert.ok(reg.resultEnrichers().some((e) => e.id === 'valuation'));
  assert.ok(reg.commands().some((c) => c.name === 'valuation explain') && reg.commands().some((c) => c.name === 'valuation price'));
  assert.ok(reg.jobs().some((j) => j.type === 'valuation:warm'));
  const routes = reg.routes().filter((r) => ownerIs(r, 'feature:valuation'));
  assert.equal(routes.length, 2);
  for (const r of routes) assert.ok(r.describe && r.rateLimit, 'every route has a describe and a rate limit');
  for (const t of ['valuation_assets', 'valuation_probes', 'valuation_shapes', 'valuation_holdings', 'valuation_tokens', 'valuation_pools', 'valuation_prices'])
    assert.ok(d.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', t), `${t} exists`);
  const applied = (d.prepare("SELECT id FROM schema_migrations WHERE id LIKE '15%' ORDER BY id").all() as { id: string }[]).map((r) => r.id);
  // 153 (when this database first ran with the feature as the core's price source) only with the core's hook.
  assert.deepEqual(applied, ['150-valuation-tables', '151-valuation-exact-blocks', '152-valuation-retry-unfinished', ...(corePriceSources ? ['153-valuation-price-source-since'] : [])]);
  assert.ok((d.prepare('PRAGMA table_info(valuation_prices)').all() as { name: string }[]).some((c) => c.name === 'recent'), 'prices carry a recent flag (pruning only)');
  // Idempotent, and 151 empties the answer caches (here and our rows in the core's valuation_extras), nothing else.
  d.prepare("INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (1, ?, 1, 'curve', '[]', 1), (1, ?, 1, 'other', '[]', 1)").run(HOLDER, HOLDER);
  store.migrate(d);
  store.migrateExactBlocks(d);
  assert.deepEqual((d.prepare('SELECT adapter FROM valuation_extras WHERE address = ? AND block = 1').all(HOLDER) as { adapter: string }[]).map((r) => r.adapter), ['other']);
  d.prepare('DELETE FROM valuation_extras WHERE block = 1').run();
});
const ownerIs = (r: object, o: string) => reg.ownerOf(r) === o;
/** The proposed core hooks (core.patch): the adapter skip() (announced in ADAPTER_CTX_FIELDS) and registerPriceSource. */
const corePriceSources = typeof (reg as unknown as { registerPriceSource?: unknown }).registerPriceSource === 'function';
const coreHasSkip = runner.coreSupportsSkip(reg as unknown as Record<string, unknown>);

test('evm helpers: words, addresses, symbols (string, bytes32, hostile characters)', () => {
  assert.equal(evm.wordAddr({ ok: true, data: ret(A(ALT)) }), ALT);
  assert.equal(evm.wordAddr({ ok: true, data: ret(W(2n ** 200n)) }), null, 'not an address word');
  assert.equal(evm.wordAddr({ ok: false, data: '0x' }), null);
  assert.equal(evm.nonZeroAddr({ ok: true, data: ret(A(evm.ZERO)) }), null);
  assert.equal(evm.word({ ok: true, data: ret(W(5), W(7)) }, 1), 7n);
  assert.equal(evm.word({ ok: true, data: '0x' }), null);
  assert.equal(evm.decodeSymbol({ ok: true, data: strRet('USDC') }), 'USDC');
  assert.equal(evm.decodeSymbol({ ok: true, data: `0x${Buffer.from('MKR').toString('hex').padEnd(64, '0')}` }), 'MKR', 'bytes32 symbols');
  assert.equal(evm.decodeSymbol({ ok: true, data: strRet('FREE\u202eCLAIM\u0007') }), 'FREECLAIM', 'bidi override and control characters dropped');
  assert.equal(evm.cleanSymbol('x'.repeat(100)).length, 24);
  assert.equal(evm.cleanSymbol(''), '?');
});

test('multicall: Multicall3 batches; a failing chunk is split; plain calls before the deploy block; RPC failures are null', async () => {
  const calls = [evm.call(ALT, SEL.decimals), evm.call(BOMB, SEL.decimals), evm.call(addr('77'), SEL.decimals), evm.call(DAI, SEL.symbol)];
  const ok = await evm.multicall(1, calls, BLOCK);
  assert.deepEqual(ok[0], { ok: true, data: ret(W(18)) });
  assert.deepEqual(ok[2], { ok: true, data: '0x' }, 'no code: success with empty data');
  assert.equal(evm.decodeSymbol(ok[3]), 'DAI');

  bombs.add(BOMB);
  const before = evm.evmStats.splits;
  const split = await evm.multicall(1, calls, BLOCK, { chunk: 250 });
  assert.ok(evm.evmStats.splits > before, 'the failing chunk was split');
  assert.deepEqual(split[0], { ok: true, data: ret(W(18)) }, 'the other calls still answered');
  assert.deepEqual(split[1], { ok: false, data: '0x' }, 'the hostile call ends as a revert');

  ethCallsSeen.length = 0;
  const old = await evm.multicall(1, [evm.call(ALT, SEL.decimals)], 1_000);
  assert.deepEqual(old[0], { ok: true, data: ret(W(18)) });
  assert.deepEqual(ethCallsSeen, [ALT], 'before Multicall3 existed: a plain eth_call to the token');

  rpcFail = (m) => m === 'batch';
  const lost = await evm.multicall(1, [evm.call(ALT, SEL.decimals)], BLOCK);
  assert.deepEqual(lost, [null], 'unknown, never mistaken for a revert');
  rpcFail = null;

  // An aggregate3 the provider dropped (the pool's "missing response" after its re-asks) or rate-limited: unknown, and
  // never split into more calls while the provider is throttling.
  const realBatch = pool.batch;
  for (const error of [
    { code: -1, message: 'missing response' },
    { code: -32005, message: 'Too Many Requests' },
  ]) {
    pool.batch = async (reqs) => reqs.map(() => ({ error }));
    const splits = evm.evmStats.splits;
    const posts0 = evm.evmStats.posts;
    try {
      const dropped = await evm.multicall(1, calls, BLOCK, { chunk: 2 });
      assert.deepEqual(dropped, [null, null, null, null], error.message);
    } finally {
      pool.batch = realBatch;
    }
    assert.equal(evm.evmStats.splits, splits, `not split: ${error.message}`);
    assert.equal(evm.evmStats.posts - posts0, 1, 'one post, no plain calls after it');
  }
});

test('DEX price source: deepest pool, quote-side liquidity, minimum, confidence, cached discovery', async () => {
  clearCaches();
  const cands = new Map<string, unknown[]>();
  const p = await dex.dexPrices(at(), [MEME, THIN, DUST, SPAM, WETH], { candidatesOut: cands as never });
  const meme = p.get(MEME)!;
  assert.equal(meme.source, 'dex');
  assert.equal(meme.pool, PAIR_MEME, 'the V2 pair ($500k of WETH) is deeper than the V3 pool');
  assert.equal(meme.dex, 'Uniswap V2');
  assert.ok(Math.abs(meme.usd - 0.5) < 1e-9);
  assert.ok(Math.abs(meme.liquidityUsd! - 500_000) < 1);
  assert.equal(meme.pools, 2, 'the V3 pool qualifies too');
  assert.equal(meme.confidence, 0.7);
  assert.equal(meme.level, 'medium');
  const v3 = meme.candidates.find((c) => c.kind === 'v3')!;
  assert.equal(v3.pool, V3_MEME);
  assert.equal(v3.fee, 3000);
  assert.ok(Math.abs(v3.usd - 0.52 * 0.999) < 1e-3, `V3 price from sqrtPriceX96: ${v3.usd}`);
  assert.ok(v3.liquidityUsd > 25_000 && v3.liquidityUsd < 100_000, `V3 liquidity is the in-range virtual reserve, under the real 100k balance: ${v3.liquidityUsd}`);
  assert.ok(Math.abs(meme.capUsd! - (500_000 + v3.liquidityUsd)) < 1);

  const thin = p.get(THIN)!;
  assert.ok(Math.abs(thin.usd - 30) < 1e-9);
  assert.equal(thin.level, 'low');
  assert.equal(p.get(DUST), null, '$10k of liquidity is under the $25k minimum');
  assert.equal(p.get(SPAM), null, 'no pool at all');
  assert.ok(!p.has(WETH), 'quote tokens are not priced through themselves');
  assert.equal((cands.get(DUST) as { liquidityUsd: number }[])[0].liquidityUsd, 10_000, 'candidates are still reported');

  const n = subcalls;
  await dex.dexPrices(at(), [MEME]);
  assert.ok(subcalls - n <= 8, `discovery is cached: only the pool state is read again (${subcalls - n} calls)`);
  assert.equal(dex.dexConfidence(2e6, true, false), 0.9);
  assert.equal(dex.dexConfidence(30_000, false, true), 0.25);
  assert.equal(dex.factoryName(1, UNIV2.toUpperCase().replace('0X', '0x')), 'Uniswap V2');
});

test('pricing: DefiLlama, Curve LP (real balances / supply), ERC-4626 share (backed), DEX; misses cached, failures not', async () => {
  clearCaches();
  const p = await pricing.priceTokens(at(), [ALT, LP3, VAULT_ALT, MEME, SPAM]);
  assert.equal(p.get(ALT)!.source, 'defillama');
  assert.equal(p.get(ALT)!.id, `ethereum:${ALT}`);
  const lp = p.get(LP3)!;
  assert.equal(lp.source, 'curve-lp');
  assert.ok(Math.abs(lp.usd - 1_019_500 / 1_000_000) < 1e-9, `the pool's real balances ($520k DAI + $499.5k USDC) / 1M LP: ${lp.usd}`);
  assert.ok(Math.abs(lp.capUsd! - 1_019_500) < 1e-6, 'capped at the pool’s real balances');
  assert.equal(lp.claimedUsd, undefined, 'get_virtual_price() x the cheapest coin agrees: nothing to flag');
  assert.equal(lp.level, 'medium', 'derived from on-chain state, not a market: at most medium');
  assert.equal(p.get(VAULT_ALT)!.source, 'vault');
  assert.ok(Math.abs(p.get(VAULT_ALT)!.usd - 2) < 1e-9, 'convertToAssets(1 share) x $2, backed by the ALT the vault holds');
  assert.equal(p.get(VAULT_ALT)!.capUsd, 1000);
  assert.equal(p.get(MEME)!.source, 'dex');
  assert.equal(p.get(SPAM), null);
  assert.deepEqual(store.loadPrices(at(), [SPAM]).get(SPAM), null, 'a miss is cached as a miss');

  clearCaches();
  llamaDown = true;
  const down = await pricing.priceTokens(at(), [ALT]);
  assert.ok(!down.has(ALT), 'DefiLlama down: unknown, not "unpriced"');
  assert.equal(store.loadPrices(at(), [ALT]).size, 0, 'and nothing cached');

  assert.deepEqual(pricing.valueOf(10, { usd: 5, source: 'dex', confidence: 0.4, level: 'low', capUsd: 20 }), { usd: 20, capped: true });
  assert.deepEqual(pricing.valueOf(10, { usd: 5, source: 'defillama', confidence: 0.99, level: 'high' }), { usd: 50, capped: false });
});

test('curve adapter: pool coins at the block, counted coins skipped, pool-implied price capped, int128 pools, base-LP pricing', async () => {
  clearCaches();
  const details = new Map<string, any[]>();
  const n = subcalls;
  const out = await runner.runAdapter(curveAdapter, 1, [CURVE_ETH, CURVE_OLD, METAPOOL, CURVE_BAD, HOLDER, ...CLONES], BLOCK, ctxFor(), { details });
  const peg = details.get(CURVE_ETH)![0];
  assert.equal(peg.token, PEG);
  assert.equal(peg.price.source, 'pool', 'implied by the pool itself: get_dy(int128) although coins() takes uint256');
  assert.equal(peg.price.quoteSymbol, 'ETH');
  assert.ok(Math.abs(peg.price.usd - 0.98 * 2000) < 1e-6);
  assert.equal(peg.capped, true);
  assert.equal(peg.usd, 900 * 2000, 'capped at the ETH side of the pool');
  assert.equal(peg.price.level, 'medium');
  assert.ok(!details.get(CURVE_ETH)!.some((x) => x.token === ETH_PLACEHOLDER), 'ETH is the core’s');

  assert.deepEqual(
    out.get(CURVE_OLD)!.map((x) => [x.symbol, x.usd, x.token, x.source]),
    [['ALT', 100, ALT, 'curve']],
    'old int128 pool: DAI is counted by the core, ALT priced by DefiLlama',
  );
  const meta = details.get(METAPOOL)!;
  assert.deepEqual(meta.map((x) => x.symbol).sort(), ['ALT', 'lp3-f']);
  assert.equal(meta.find((x) => x.token === LP3).price.source, 'curve-lp');
  assert.ok(!out.has(CURVE_BAD), 'a coin without decimals() is skipped');
  assert.ok(!out.has(HOLDER) && !CLONES.some((c) => out.has(c)));
  const probes = d.prepare("SELECT group_key, ok FROM valuation_probes WHERE adapter = 'curve' AND group_key = 'H-clone'").all() as { ok: number }[];
  assert.deepEqual(probes.map((p) => p.ok), [0], 'the 40 clones were probed as one group');
  assert.ok(subcalls - n < 160, `bounded call count for 45 addresses: ${subcalls - n}`);
  assert.equal((d.prepare("SELECT COUNT(*) n FROM valuation_assets WHERE adapter = 'curve' AND address = ?").get(CURVE_BAD) as { n: number }).n, 1, 'complete answers are cached, even an empty one');

  // Cached: the second run reads nothing from the chain.
  const m = subcalls;
  const again = await runner.runAdapter(curveAdapter, 1, [CURVE_ETH, CURVE_OLD, METAPOOL], BLOCK, ctxFor());
  assert.equal(subcalls, m, 'historical answers come from the cache');
  assert.equal(again.get(CURVE_ETH)![0].usd, 1_800_000);
});

test('runner: per-address dedupe (countedFor); RPC failures never throw and are not cached; unfinished answers are held for the core', async () => {
  clearCaches();
  // countedFor: ALT already counted for CURVE_OLD by an earlier adapter -> dropped there only.
  const out = await runner.runAdapter(curveAdapter, 1, [CURVE_OLD, METAPOOL], BLOCK, {
    ...ctxFor(),
    countedFor: (a: string) => new Set([...counted(), ...(a === CURVE_OLD ? [ALT] : [])]),
  });
  assert.ok(!out.has(CURVE_OLD));
  assert.ok(out.get(METAPOOL)!.some((x) => x.token === ALT));

  // RPC down: no throw, nothing cached, nothing reported.
  clearCaches();
  rpcFail = (m) => m === 'batch';
  const down = await runner.runAdapter(curveAdapter, 1, [CURVE_OLD, CURVE_ETH], BLOCK, ctxFor());
  assert.equal(down.size, 0);
  assert.equal((d.prepare('SELECT COUNT(*) n FROM valuation_assets').get() as { n: number }).n, 0);
  assert.equal((d.prepare('SELECT COUNT(*) n FROM valuation_probes').get() as { n: number }).n, 0, 'a failed probe is not a "no"');

  // With a core deadline and no skip(), an unfinished answer is held until the deadline (so the core keeps it as partial).
  rpcFail = (m) => m === 'batch';
  const ac = new AbortController();
  const t0 = Date.now();
  const deadline = Date.now() + 300;
  setTimeout(() => ac.abort(), 300);
  await runner.runAdapter(curveAdapter, 1, [CURVE_OLD], BLOCK, { ...ctxFor(), signal: ac.signal, deadline });
  assert.ok(Date.now() - t0 >= 250, 'held until the deadline');

  // With skip(), the same answer comes back at once and names the unfinished addresses.
  const skipped: string[] = [];
  const t1 = Date.now();
  await runner.runAdapter(curveAdapter, 1, [CURVE_OLD, HOLDER], BLOCK, { ...ctxFor(), signal: new AbortController().signal, deadline: Date.now() + 60_000, skip: (a: string[]) => skipped.push(...a) });
  assert.ok(Date.now() - t1 < 5_000, 'answered without waiting for the deadline');
  assert.deepEqual(skipped.sort(), [CURVE_OLD, HOLDER].sort(), 'every address it could not classify is handed to skip(), none answered as "nothing"');

  // A run that throws leaves every address it was given unfinished (never a complete, empty answer).
  rpcFail = null;
  const boom = { ...curveAdapter, run: async () => Promise.reject(new Error('boom')) };
  const skipped2: string[] = [];
  const r = await runner.runAdapter(boom, 1, [CURVE_OLD], BLOCK, { ...ctxFor(), deadline: Date.now() + 60_000, signal: new AbortController().signal, skip: (a: string[]) => skipped2.push(...a) });
  assert.equal(r.size, 0);
  assert.deepEqual(skipped2, [CURVE_OLD]);

  // So does a select() that throws before choosing anything (a database error): every address it was given, never an
  // empty answer the core would cache as "holds nothing".
  const badSelect = {
    ...holdings.holdingsAdapter,
    select: () => {
      throw new Error('database is locked');
    },
  };
  const skipped3: string[] = [];
  const r3 = await runner.runAdapter(badSelect, 1, [HOLDER, HOLDER2], BLOCK, { ...ctxFor(), deadline: Date.now() + 60_000, signal: new AbortController().signal, skip: (a: string[]) => skipped3.push(...a) });
  assert.equal(r3.size, 0);
  assert.deepEqual(skipped3.sort(), [HOLDER, HOLDER2].sort());
});

test('caches are per exact block: another block is computed again from its own state, and priced at its own time', async () => {
  clearCaches();
  // A pair the factories do not know (no DEX discovery): ALT (DefiLlama) against WETH (the core's). Its state changes.
  const PAIR_X = addr('d5');
  let altReserve = 100n * E18;
  code.set(PAIR_X, {
    [SEL.token0]: () => ret(A(ALT)),
    [SEL.token1]: () => ret(A(WETH)),
    [SEL.getReserves]: () => ret(W(altReserve), W(1n * E18), W(1)),
    [SEL.factory]: () => ret(A(FORK_FACTORY)),
  });
  setBal(ALT, PAIR_X, altReserve);
  setBal(WETH, PAIR_X, 1n * E18);
  const nowSec = () => Math.floor(Date.now() / 1000);
  const head = { countedTokens: counted(), timestamp: nowSec() - 10 }; // the chain head: live
  const older = { countedTokens: counted(), timestamp: nowSec() - 1500 }; // 25 minutes old: recent, not live
  const altOf = (m: Map<string, { token?: string; amount: number }[]>) => m.get(PAIR_X)?.find((x) => x.token === ALT)?.amount;

  fetched.length = 0;
  assert.equal(altOf(await runner.runAdapter(univ2Adapter, 1, [PAIR_X], HEAD, head)), 100);
  assert.ok(fetched.some((u) => u.includes('/prices/current/')), 'the chain head is priced with current prices');
  assert.ok(!fetched.some((u) => u.includes('/prices/historical/')));

  // The pair trades: its state at an earlier block is different. A cache that served "any recent block" would say 100.
  altReserve = 300n * E18;
  setBal(ALT, PAIR_X, altReserve);
  fetched.length = 0;
  assert.equal(altOf(await runner.runAdapter(univ2Adapter, 1, [PAIR_X], HEAD - 100, older)), 300, 'HEAD - 100 is read from the chain, not taken from HEAD');
  assert.ok(fetched.some((u) => u.includes(`/prices/historical/${older.timestamp}/`)), `a recent block that is not the head is priced at its own time: ${fetched.join(' ')}`);

  // The same block again comes from the cache (its answer never changes), and each row is keyed by its block.
  const n = subcalls;
  assert.equal(altOf(await runner.runAdapter(univ2Adapter, 1, [PAIR_X], HEAD, head)), 100, 'HEAD still answers what HEAD held');
  assert.equal(subcalls, n, 'from the cache');
  const rows = d.prepare("SELECT block, recent FROM valuation_assets WHERE adapter = 'univ2' AND address = ? ORDER BY block").all(PAIR_X) as { block: number; recent: number }[];
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { block: HEAD - 100, recent: 1 },
    { block: HEAD, recent: 1 },
  ]);
  assert.deepEqual(
    (d.prepare('SELECT DISTINCT bucket FROM valuation_prices ORDER BY bucket').all() as { bucket: string }[]).map((r) => r.bucket),
    [`b${HEAD - 100}`, `b${HEAD}`],
    'prices are cached per block too',
  );
  // Recent rows are pruned after a day; rows of older blocks stay.
  d.prepare('UPDATE valuation_assets SET computed_at = computed_at - 90000').run();
  d.prepare('UPDATE valuation_prices SET computed_at = computed_at - 90000').run();
  await runner.runAdapter(univ2Adapter, 1, [PAIR_MEME], BLOCK, ctxFor());
  store.pruneRecent(true);
  assert.equal((d.prepare('SELECT COUNT(*) n FROM valuation_assets WHERE address = ?').get(PAIR_X) as { n: number }).n, 0);
  assert.ok((d.prepare('SELECT COUNT(*) n FROM valuation_assets WHERE block = ?').get(BLOCK) as { n: number }).n > 0);
  code.delete(PAIR_X);
});

test('univ2 adapter: counted side dropped, DEX price for the other, implied price for an unknown fork pair, reserves bounded by balances', async () => {
  clearCaches();
  const details = new Map<string, any[]>();
  // A pair whose getReserves() claims 1,000 ALT while it holds 10: the real balance counts.
  const PAIR_LIAR = addr('d6');
  code.set(PAIR_LIAR, { [SEL.token0]: () => ret(A(ALT)), [SEL.token1]: () => ret(A(WETH)), [SEL.getReserves]: () => ret(W(1000n * E18), W(1n * E18), W(1)), [SEL.factory]: () => ret(A(FORK_FACTORY)) });
  setBal(ALT, PAIR_LIAR, 10n * E18);
  setBal(WETH, PAIR_LIAR, 1n * E18);
  const liar = await runner.runAdapter(univ2Adapter, 1, [PAIR_LIAR], BLOCK, ctxFor(), { details });
  assert.deepEqual(liar.get(PAIR_LIAR)!.map((x) => [x.symbol, x.amount, x.usd]), [['ALT', 10, 20]]);
  assert.deepEqual(details.get(PAIR_LIAR)![0].claimed, { amount: 1000, usd: 2000 }, 'the reported reserve is shown, not counted');
  code.delete(PAIR_LIAR);
  const out = await runner.runAdapter(univ2Adapter, 1, [PAIR_MEME, PAIR_FORK, CURVE_OLD, VAULT_DAI], BLOCK, ctxFor(), { details });
  assert.deepEqual(
    out.get(PAIR_MEME)!.map((x) => [x.symbol, Math.round(x.usd), x.token]),
    [['MEME', 500_000, MEME]],
  );
  assert.equal(details.get(PAIR_MEME)![0].price.source, 'dex');
  const odd = details.get(PAIR_FORK)![0];
  assert.equal(odd.token, ODD);
  assert.equal(odd.price.source, 'pool');
  assert.equal(odd.price.dex, 'V2 fork');
  assert.equal(odd.price.quoteSymbol, 'WETH');
  assert.equal(odd.usd, 20_000, 'equal to the priced side');
  assert.equal(odd.price.level, 'low', 'under $25k of depth');
  assert.ok(!out.has(CURVE_OLD) && !out.has(VAULT_DAI), 'not pairs');
  const shape = d.prepare("SELECT detail FROM valuation_shapes WHERE adapter = 'univ2' AND address = ?").get(PAIR_FORK) as { detail: string };
  assert.deepEqual(JSON.parse(shape.detail), { t0: WETH, t1: ODD, factory: FORK_FACTORY });
});

test('erc4626 adapter: counts what backs totalAssets (the share’s DefiLlama value, or the vault’s own balance); the rest is shown, not counted', async () => {
  clearCaches();
  const details = new Map<string, any[]>();
  const out = await runner.runAdapter(erc4626Adapter, 1, [VAULT_DAI, VAULT_ALT, PAIR_MEME], BLOCK, ctxFor(), { details });
  // VAULT_DAI reports 1M DAI but holds 10k itself, and DefiLlama has no price for its share: 10k is backed, and the
  // core already counts those 10k DAI, so nothing is added; the reported 1M is shown as reported.
  assert.ok(!out.has(VAULT_DAI), 'nothing counted beyond what the core counts');
  const dai = details.get(VAULT_DAI)![0];
  assert.equal(dai.token, VAULT_DAI);
  assert.equal(dai.position, true);
  assert.equal(dai.underlying, DAI);
  assert.equal(dai.amount, 0, 'the backed 10k minus the idle 10k the core counts');
  assert.deepEqual(dai.claimed, { amount: 1_000_000, usd: 1_000_000 });
  assert.match(dai.note, /only what the vault itself holds/);
  // VAULT_ALT holds all 500 of its ALT itself (not on the core list): all counted.
  assert.deepEqual(
    out.get(VAULT_ALT)!.map((x) => [x.symbol, x.usd, x.token]),
    [['ALT', 1000, undefined]],
    'a position, not a token balance: no token for the core to deduplicate on',
  );
  assert.equal(details.get(VAULT_ALT)![0].claimed, undefined);
  assert.ok(!out.has(PAIR_MEME));
  // A vault whose share DefiLlama prices (sDAI, itself on the core token list): backed by the share's market value.
  const sdaiDetails = new Map<string, any[]>();
  const sdai = await runner.runAdapter(erc4626Adapter, 1, [SDAI], BLOCK, ctxFor(), { details: sdaiDetails });
  assert.equal(sdai.get(SDAI)![0].usd, 2_000_000, '2M shares x $1.02 covers the 2M DAI it reports');
  assert.match(sdaiDetails.get(SDAI)![0].note, /backed by DefiLlama/);
});

test("holdings lookups take the core's priority: background for queries no one waits for (scheduled watch runs, case revaluations), interactive for a person", async () => {
  const modes: unknown[] = [];
  const probe = { id: 'holdings' as const, select: (_at: unknown, a: string[], mode: unknown) => (modes.push(mode), { chosen: [], later: a }), run: async () => new Map() };
  await runner.runAdapter(probe as never, 1, [HOLDER], BLOCK, { ...ctxFor(), priority: 'background' });
  await runner.runAdapter(probe as never, 1, [HOLDER], BLOCK, { ...ctxFor(), priority: 'interactive' });
  await runner.runAdapter(probe as never, 1, [HOLDER], BLOCK, ctxFor()); // an older core that does not say
  assert.deepEqual(
    modes.map((m) => holdings.lookupPriority(m as never)),
    ['background', 'interactive', 'interactive'],
  );
  assert.equal(holdings.lookupPriority({ exhaustive: true, priority: 'interactive' }), 'background', 'the warm job is always background');
});

test('holdings adapter: Blockscout discovery, balances at the block, spam and flagged tokens dropped, top-N selection, 6 h cache', async () => {
  clearCaches();
  await runner.runAdapter(curveAdapter, 1, [HOLDER, CURVE_OLD], BLOCK, ctxFor()); // as in a query: curve runs first
  fetched.length = 0;
  const details = new Map<string, any[]>();
  const out = await runner.runAdapter(holdings.holdingsAdapter, 1, [HOLDER, CURVE_OLD], BLOCK, ctxFor(), { details });
  assert.ok(fetched.some((u) => u.endsWith(`/addresses/${HOLDER}/token-balances`)));
  assert.ok(!fetched.some((u) => u.includes(CURVE_OLD)), 'pools are left to their own adapter');
  assert.deepEqual(
    out.get(HOLDER)!.map((x) => [x.symbol, Math.round(x.usd)]),
    [
      ['MEME', 1000],
      ['ALT', 20],
    ],
  );
  const spam = details.get(HOLDER)!.find((x) => x.token === SPAM);
  assert.equal(spam.usd, 0, 'listed but unpriced: $0');
  assert.equal(spam.symbol, 'FREECLAIM', 'cleaned symbol');
  assert.ok(!details.get(HOLDER)!.some((x) => x.token === WETH || x.token === addr('a8')), 'core tokens and flagged tokens skipped');

  fetched.length = 0;
  d.exec("DELETE FROM valuation_assets WHERE adapter = 'holdings'");
  await runner.runAdapter(holdings.holdingsAdapter, 1, [HOLDER], BLOCK, ctxFor());
  assert.equal(fetched.filter((u) => u.includes('blockscout')).length, 0, 'discovery cached for 6 hours');

  // Top N: the address the core found value at comes first, then verified non-clone contracts; the rest are left
  // for later (never answered as holding nothing); pools, pairs and vaults are not holdings' to value.
  process.env.BLAST_VALUATION_HOLDINGS_MAX = '2';
  d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, 10000, 0, ?, 1, ?)').run(HOLDER3, BLOCK, '[]', tsOf(BLOCK));
  try {
    const sel = holdings.holdingsAdapter.select!(at(), [CLONES[0], HOLDER2, HOLDER3, HOLDER, CURVE_OLD], {});
    // HOLDER's lookup is cached (balance reads only), so it does not take one of the 2 lookups: HOLDER2 gets it.
    assert.deepEqual(sel, { chosen: [HOLDER3, HOLDER, HOLDER2], later: [CLONES[0]] });
    d.exec('DELETE FROM valuation_holdings');
    assert.deepEqual(holdings.holdingsAdapter.select!(at(), [CLONES[0], HOLDER2, HOLDER3, HOLDER, CURVE_OLD], {}), { chosen: [HOLDER3, HOLDER], later: [HOLDER2, CLONES[0]] }, 'nothing cached: the top 2');
    assert.deepEqual(holdings.holdingsAdapter.select!(at(), [CLONES[0], HOLDER2, HOLDER3, HOLDER], { exhaustive: true }).later, [], 'the warm job looks at every one');
    process.env.BLAST_VALUATION_HOLDINGS_MAX = '0';
    assert.throws(() => holdings.holdingsAdapter.select!(at(), [HOLDER], {}), runner.AdapterUnavailable, '0 turns the adapter off');
  } finally {
    process.env.BLAST_VALUATION_HOLDINGS_MAX = '200';
  }
  // Without a Blockscout route to the chain the adapter cannot run there: the core shows why (nothing is cached, and
  // no request is sent: the client knows Base's public instance challenges API clients and there is no key).
  const before = fetched.length;
  await assert.rejects(
    runner.runAdapter(holdings.holdingsAdapter, 8453, [HOLDER], BLOCK, ctxFor()),
    /the other tokens held on Base cannot be found: Blockscout for Base \(base\.blockscout\.com\) answers API clients with a bot challenge, and Blockscout's API needs a paid plan for Base since 1 Oct 2026/,
  );
  assert.equal(fetched.length, before, 'no request for an unreachable chain');
  // Registration: on by default only when the core passes skip(); BLAST_VALUATION_HOLDINGS_MAX decides when set.
  const prevMax = process.env.BLAST_VALUATION_HOLDINGS_MAX;
  try {
    delete process.env.BLAST_VALUATION_HOLDINGS_MAX;
    assert.deepEqual([holdings.holdingsOn(false), holdings.holdingsOn(true)], [false, true]);
    process.env.BLAST_VALUATION_HOLDINGS_MAX = '0';
    assert.deepEqual([holdings.holdingsOn(false), holdings.holdingsOn(true)], [false, false]);
    process.env.BLAST_VALUATION_HOLDINGS_MAX = '50';
    assert.deepEqual([holdings.holdingsOn(false), holdings.holdingsOn(true)], [true, true]);
  } finally {
    process.env.BLAST_VALUATION_HOLDINGS_MAX = prevMax;
  }
  assert.equal(runner.coreSupportsSkip({ ADAPTER_CTX_FIELDS: ['countedFor', 'skip'] }), true);
  assert.equal(runner.coreSupportsSkip({}), false);
  assert.deepEqual(holdings.parseBalances([{ value: '5', token: { address_hash: ALT, decimals: '99', type: 'ERC-20' } }]), [], 'implausible decimals dropped');
  blockscout.set(HOLDER2, 429);
  assert.equal(await holdings.fetchHeldTokens(1, HOLDER2), null, 'rate limited: unknown');
  blockscout.set(HOLDER2, [bsItem(ALT, 1n * E18)]);
  assert.match(holdings.holdingsUnavailable(8453) ?? '', /bot challenge/, 'no route to Base without a key');
  assert.equal(holdings.holdingsUnavailable(1), null, 'the keyless instance serves Ethereum');
  assert.deepEqual(await holdings.fetchHeldTokens(1, HOLDER2), { tokens: [{ token: ALT, symbol: 'SYM', decimals: 18 }], source: 'blockscout' }, 'labelled by the route that answered');

  // Background discovery (server service): queued only while the service runs; it fills the 6 h cache.
  assert.equal(holdings.queueDiscovery(1, [HOLDER2]), 0, 'no service, no queue');
  d.exec("DELETE FROM valuation_holdings");
  const ac = new AbortController();
  const loop = holdings.discoveryLoop(ac.signal);
  assert.equal(holdings.queueDiscovery(1, [HOLDER2, HOLDER3]), 2);
  for (let i = 0; i < 100 && store.loadHoldings(1, [HOLDER2, HOLDER3]).size < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.loadHoldings(1, [HOLDER2, HOLDER3]).size, 2, 'discovered in the background');
  ac.abort();
  await loop;
  assert.equal(holdings.pendingDiscovery(), 0);
});

test('query engine: adapter assets join the ranking; the enricher marks rows priced from thin liquidity', async () => {
  clearCaches();
  const res = await engine.runQuery({ features: ['vy:nonreentrant-shared-key'], block: BLOCK } as never);
  const row = (a: string) => res.results.find((r) => r.address === a)!;
  assert.ok(row(CURVE_ETH).topAssets.some((x) => x.symbol === 'PEG' && x.source === 'curve'));
  assert.equal(row(CURVE_ETH).heldUsd, 900 * 2000 + 900 * 2000, 'core ETH plus the capped PEG');
  assert.ok(row(VAULT_ALT).topAssets.some((x) => x.source === 'erc4626' && x.usd === 1000));
  assert.ok(!row(VAULT_DAI).topAssets.some((x) => x.source === 'erc4626'), 'an unbacked totalAssets() is not counted');
  assert.equal((row(VAULT_DAI).extras.valuation as any).claimedUsd, 1_000_000, 'but the export says what it reports');
  assert.ok(row(HOLDER).topAssets.some((x) => x.source === 'holdings'));
  const fork = row(PAIR_FORK).extras.valuation as any;
  assert.equal(fork.lowConfidence, true, 'ODD is priced only by a $20k pair');
  assert.equal(Math.round(fork.lowConfidenceUsd), 20_000);
  assert.equal(Math.round(fork.thinUsd), 20_000, 'and the value at risk would drop by that much without it');
  assert.deepEqual(fork.top[0], { symbol: 'ODD', usd: 20_000, adapter: 'univ2', price: 'pool', level: 'low' });
  assert.equal((row(CURVE_ETH).extras.valuation as any).lowConfidence, false, 'medium confidence is not flagged');
  assert.ok(!res.warnings.some((w) => /valuation/i.test(w)), `no adapter warnings: ${res.warnings.join(' | ')}`);
  assert.deepEqual(feature.rowSummary([], { heldUsd: 0, tokenUsd: 0, totalUsd: 0 }).lowConfidence, false);
});

test('thin-price badge: only when the value at risk (max of held and own supply) would drop without the low-confidence prices', () => {
  const thin = { adapter: 'holdings', token: ODD, symbol: 'ODD', decimals: 18, amount: 1, usd: 142_000, price: { usd: 1, source: 'pool', confidence: 0.2, level: 'low' } } as any;
  const solid = { ...thin, token: ALT, symbol: 'ALT', usd: 142_000, price: { usd: 2, source: 'defillama', confidence: 0.99, level: 'high' } };
  // The reviewer's case: held $284k ($142k of it thin), own supply $1.14M: the ranked value does not use the thin price.
  const a = feature.rowSummary([thin, solid], { heldUsd: 284_000, tokenUsd: 1_140_000, totalUsd: 1_140_000 });
  assert.equal(a.lowConfidenceUsd, 142_000);
  assert.equal(a.thinUsd, 0);
  assert.equal(a.lowConfidence, false);
  // No own supply: the value at risk is the held value, half of it thin.
  const b = feature.rowSummary([thin, solid], { heldUsd: 284_000, tokenUsd: 0, totalUsd: 284_000 });
  assert.equal(b.thinUsd, 142_000);
  assert.equal(b.lowConfidence, true);
  // Own supply between the two: only the part above it counts.
  const c = feature.rowSummary([thin, solid], { heldUsd: 284_000, tokenUsd: 200_000, totalUsd: 284_000 });
  assert.equal(c.thinUsd, 84_000);
  // Below $1k or 1% of the value: no badge.
  assert.equal(feature.rowSummary([{ ...thin, usd: 900 }], { heldUsd: 900, tokenUsd: 0, totalUsd: 900 }).lowConfidence, false);
  assert.equal(feature.rowSummary([{ ...thin, usd: 5_000 }], { heldUsd: 1_000_000, tokenUsd: 0, totalUsd: 1_000_000 }).lowConfidence, false);
  // Derived prices with low confidence count as thin too; DefiLlama never does.
  assert.equal(feature.rowSummary([{ ...thin, price: { ...thin.price, source: 'curve-lp' } }], { heldUsd: 142_000, tokenUsd: 0, totalUsd: 142_000 }).lowConfidence, true);
  // An own-supply value priced by this feature's price source with low confidence (core.patch) is thin as a whole.
  const own = feature.rowSummary([], { heldUsd: 2_000, tokenUsd: 500_000, totalUsd: 500_000 }, true);
  assert.equal(own.thinUsd, 498_000);
  assert.equal(own.lowConfidence, true);
});

test('a partial answer under the core deadline: held until the core gives up, incomplete addresses left out (not cached as nothing)', async () => {
  clearCaches();
  const SLOW = HOLDER2;
  const prev = process.env.BLAST_ADAPTER_TIMEOUT_MS;
  process.env.BLAST_ADAPTER_TIMEOUT_MS = '7000'; // 3 s of budget: discovery stops at about 2 s
  slowBlockscout.set(SLOW, 4_000);
  d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'vy:nonreentrant')").run(SLOW);
  d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'vy:nonreentrant')").run(HOLDER);
  try {
    const t0 = Date.now();
    const res = await engine.runQuery({ features: ['vy:nonreentrant'], block: BLOCK } as never);
    if (coreHasSkip) {
      assert.ok(res.warnings.some((w) => /holdings did not get to 1 of/.test(w)), res.warnings.join(' | '));
      assert.ok(Date.now() - t0 < 6_000, 'with the skip hook the adapter answers without waiting for the deadline');
    } else assert.ok(res.warnings.some((w) => /holdings timed out .* kept the partial answer/.test(w)), res.warnings.join(' | '));
    const stored = (a: string) => d.prepare("SELECT assets FROM valuation_extras WHERE adapter = 'holdings' AND address = ? AND block = ?").get(a, BLOCK);
    assert.ok(stored(HOLDER), 'the finished address is stored');
    assert.equal(stored(SLOW), undefined, 'the unfinished one is not stored as "holds nothing": it is asked again next time');
  } finally {
    slowBlockscout.delete(SLOW);
    if (prev === undefined) delete process.env.BLAST_ADAPTER_TIMEOUT_MS;
    else process.env.BLAST_ADAPTER_TIMEOUT_MS = prev;
    d.prepare("DELETE FROM features WHERE feature = 'vy:nonreentrant' AND address IN (?, ?)").run(SLOW, HOLDER);
  }
});

test('holdings never answers an address it did not look at: past the top N and sampled-out clone members are not cached as holding nothing', async () => {
  clearCaches();
  const prevTimeout = process.env.BLAST_ADAPTER_TIMEOUT_MS;
  process.env.BLAST_ADAPTER_TIMEOUT_MS = '7000';
  process.env.BLAST_VALUATION_HOLDINGS_MAX = '2';
  fetched.length = 0;
  const lookedUp = () => new Set(fetched.map((u) => u.match(/addresses\/(0x[0-9a-f]{40})\/token-balances/)?.[1]).filter((x): x is string => !!x));
  try {
    // Through the core: the top 2 are answered; the 40 clones past them are not cached for holdings at all.
    const all = [HOLDER, HOLDER2, ...CLONES];
    const t0 = Date.now();
    const cv = await valuation.valueChain(1, all, BLOCK, { tokenSelf: true });
    const stored = (d.prepare("SELECT address FROM valuation_extras WHERE adapter = 'holdings' AND block = ?").all(BLOCK) as { address: string }[]).map((r) => r.address);
    assert.deepEqual(stored.sort(), [HOLDER, HOLDER2].sort());
    for (const a of stored) assert.ok(lookedUp().has(a), `${a} is cached, so it was looked at`);
    if (coreHasSkip) assert.ok(Date.now() - t0 < 6_000, 'with skip() the answer comes at once');
    else assert.ok(cv.warnings.some((w) => /holdings timed out .* kept the partial answer it returned \(2 of 42 addresses\)/.test(w)), cv.warnings.join(' | '));

    // Clone-group sampling: once 5 clones hold nothing, the rest of the group is left for later, not answered.
    process.env.BLAST_VALUATION_HOLDINGS_MAX = '200';
    fetched.length = 0;
    const later: string[] = [];
    await runner.runAdapter(holdings.holdingsAdapter, 1, CLONES, BLOCK, { ...ctxFor(), signal: new AbortController().signal, deadline: Date.now() + 60_000, skip: (a: string[]) => later.push(...a) });
    const seen = lookedUp();
    const ours = (d.prepare("SELECT address FROM valuation_assets WHERE adapter = 'holdings' AND block = ?").all(BLOCK) as { address: string }[]).map((r) => r.address);
    assert.ok(seen.size >= 5 && seen.size < 12, `a handful of clones were looked up (${seen.size})`);
    for (const a of ours) assert.ok(seen.has(a) || a === HOLDER || a === HOLDER2, `${a} is cached, so it was looked at`);
    assert.equal(later.length, CLONES.length - seen.size, 'every other clone is handed back as not looked at');
    assert.ok(later.every((a) => !seen.has(a)));
  } finally {
    if (prevTimeout === undefined) delete process.env.BLAST_ADAPTER_TIMEOUT_MS;
    else process.env.BLAST_ADAPTER_TIMEOUT_MS = prevTimeout;
    process.env.BLAST_VALUATION_HOLDINGS_MAX = '200';
  }
});

test('hostile contracts: self-reported reserves, totalAssets, virtual prices and LP links never raise a value past real balances', async () => {
  clearCaches();
  const FAKE_VAULT = addr('f9'); // asset USDC, totalAssets 1e24 USDC, holds nothing
  const FAKE_PAIR = addr('d8'); // reserves 1e30 ALT, holds nothing
  const FAKE_LP = addr('b8'); // new-style "pool": get_virtual_price 1e30, coins DAI/USDC, holds nothing
  const FORGED_LP = addr('b9'); // old-style LP token naming a real pool (LP3) as its minter; LP3 does not name it back
  const FAKE_SHARE = addr('fa'); // ERC-4626-like share: 1 share = 1e24 USDC by its own account, nothing behind it
  const INFLATED = addr('bb'); // a real little pool ($1,000 of DAI and USDC, 1,000 LP) whose get_virtual_price says 1e6
  const VICTIM = addr('9f'); // a listed contract the attacker airdrops all of these to
  code.set(FAKE_VAULT, { [SEL.asset]: () => ret(A(USDC)), [SEL.totalAssets]: () => ret(W(10n ** 30n)), [SEL.totalSupply]: () => ret(W(E18)), [SEL.decimals]: () => ret(W(18)), [SEL.symbol]: () => strRet('fUSDC') });
  code.set(FAKE_PAIR, { [SEL.token0]: () => ret(A(ALT)), [SEL.token1]: () => ret(A(WETH)), [SEL.getReserves]: () => ret(W(10n ** 30n * E18), W(1n), W(0)), [SEL.factory]: () => ret(A(FORK_FACTORY)) });
  const lpToken = (a: string, symbol: string, supply: bigint, extra: Record<string, Fn>) => {
    erc20(a, symbol, 18, supply);
    Object.assign(code.get(a)!, extra);
  };
  const coinsOf = (list: string[]) => (args: string) => (list[Number(argUint(args, 0))] ? ret(A(list[Number(argUint(args, 0))])) : null);
  lpToken(FAKE_LP, '3Crv', E18, { [SEL.getVirtualPrice]: () => ret(W(10n ** 30n * E18)), [SEL.coinsU]: coinsOf([DAI, USDC]) });
  lpToken(FORGED_LP, 'lp3-f', 1n, { [SEL.minter]: () => ret(A(LP3)) });
  lpToken(INFLATED, 'tiny-f', 1000n * E18, { [SEL.getVirtualPrice]: () => ret(W(10n ** 6n * E18)), [SEL.coinsU]: coinsOf([DAI, USDC]) });
  setBal(DAI, INFLATED, 500n * E18);
  setBal(USDC, INFLATED, 500n * 10n ** 6n);
  vault(FAKE_SHARE, USDC, 10n ** 30n, E18, 10n ** 24n * E18);
  for (const [t, amt] of [[FAKE_LP, E18], [FORGED_LP, E18], [FAKE_SHARE, E18], [INFLATED, 10n * E18]] as [string, bigint][]) setBal(t, VICTIM, amt);
  blockscout.set(VICTIM, [bsItem(FAKE_LP, E18), bsItem(FORGED_LP, E18), bsItem(FAKE_SHARE, E18), bsItem(INFLATED, 10n * E18)]);
  try {
    const cv = await valuation.valueChain(1, [FAKE_VAULT, FAKE_PAIR, VICTIM], BLOCK, { tokenSelf: true });
    const total = (a: string) => valuation.combine(cv.values.get(a), cv.extras.get(a) ?? []).totalUsd;
    assert.equal(total(FAKE_VAULT), 0, 'erc4626: totalAssets() with nothing behind it counts nothing');
    assert.equal(total(FAKE_PAIR), 0, 'univ2: getReserves() with nothing held counts nothing');
    assert.ok(Math.abs(total(VICTIM) - 10 * 0.9995) < 1e-6, `holdings: only the inflated pool's real backing ($999.50 / 1,000 LP) counts: ${total(VICTIM)}`);
    const rep = runner.replay(at(), [FAKE_VAULT, FAKE_PAIR, VICTIM]);
    // What the vault reports is kept for the breakdown, bounded by its asset's whole supply (1e9 USDC here).
    assert.equal(rep.get(FAKE_VAULT)![0].claimed!.amount, 1e9, 'what the vault reports is kept for the breakdown (at most the asset supply)');
    assert.ok(rep.get(FAKE_PAIR)!.find((x) => x.token === ALT)!.claimed!.amount > 1e20);
    const victim = new Map(rep.get(VICTIM)!.map((x) => [x.token, x]));
    for (const t of [FAKE_LP, FORGED_LP, FAKE_SHARE]) assert.equal(victim.get(t)!.usd, 0, `${t} is unpriced`);
    const inflated = victim.get(INFLATED)!;
    assert.equal(inflated.price!.source, 'curve-lp');
    assert.ok(Math.abs(inflated.price!.usd - 0.9995) < 1e-9 && Math.abs(inflated.price!.capUsd! - 999.5) < 1e-9);
    assert.ok(inflated.price!.claimedUsd! > 1e5, 'the virtual price it reports is shown, not used');
    // Directly: the derived prices of the forged tokens are misses, not a price.
    const p = await pricing.priceTokens(at(), [FAKE_LP, FORGED_LP, FAKE_SHARE]);
    for (const t of [FAKE_LP, FORGED_LP, FAKE_SHARE]) assert.equal(p.get(t), null, t);
  } finally {
    for (const a of [FAKE_VAULT, FAKE_PAIR, FAKE_LP, FORGED_LP, FAKE_SHARE, INFLATED]) code.delete(a);
    blockscout.delete(VICTIM);
  }
});

test('explain: a balance read the RPC did not answer is a gap of the core, never a measured $0 (coreGap, and the drawer says the value is unknown)', async () => {
  const LONELY = addr('7e');
  unansweredBalance.add(LONELY);
  try {
    const e = await explainMod.explain(1, LONELY, BLOCK + 7);
    assert.equal(e.coreGap, 'read');
    assert.equal(e.totals.totalUsd, 0);
    assert.match(explainMod.formatExplanation(e), /VALUE INCOMPLETE: the RPC did not answer some balance or supply reads at this block/);
  } finally {
    unansweredBalance.delete(LONELY);
  }
  const ok = await explainMod.explain(1, LONELY, BLOCK + 8);
  assert.equal(ok.coreGap, null, 'answered: complete');
  const fsMod = await import('node:fs');
  const src = fsMod.readFileSync(new URL('../web/features/valuation.js', import.meta.url), 'utf8');
  assert.match(src, /Value unknown at this block:<\/b> the RPC did not answer/);
  assert.match(src, /incomplete, at least \$\{usd\(t\.totalUsd\)\}/, 'announced as incomplete, not as $0');
});

test('explain: core plus adapter assets with provenance, totals as max(held, own supply); token-self DEX estimate', async () => {
  const e = await explainMod.explain(1, CURVE_ETH, BLOCK);
  assert.equal(e.block, BLOCK);
  assert.deepEqual(
    e.core.assets.map((a) => [a.symbol, a.token, a.price?.id]),
    [['ETH', 'native', 'coingecko:ethereum']],
  );
  assert.equal(e.adapters[0].id, 'curve');
  assert.equal(e.adapters[0].assets[0].price!.source, 'pool');
  assert.equal(e.totals.heldUsd, 3_600_000);
  assert.equal(e.totals.totalUsd, 3_600_000);
  assert.equal(e.totals.dexUsd, 1_800_000);
  const m = await explainMod.explain(1, MEME, BLOCK);
  if (corePriceSources) {
    // core.patch applied: the core prices MEME's own supply through this feature's DEX source, capped at liquidity.
    assert.equal(m.tokenSelf?.counted, true);
    assert.ok(m.core.tokenUsd > 0 && m.core.tokenUsd <= 600_000, `own supply capped at the pools' quote-side liquidity: ${m.core.tokenUsd}`);
  } else {
    assert.equal(m.tokenSelf?.counted, false);
    assert.equal(m.tokenSelf?.price?.source, 'dex');
    assert.ok(m.tokenSelf!.usd > 0 && m.tokenSelf!.usd <= m.tokenSelf!.price!.capUsd!, 'own supply at the DEX price, capped at pool liquidity');
  }
  const text = explainMod.formatExplanation(e);
  assert.match(text, /curve\s+PEG/);
  assert.match(text, /pool Curve/);
  assert.match(text, /Other tokens held: not looked up \(it is a pool, pair or vault/);
  assert.equal(explainMod.parseBlock('latest'), 'latest');
  assert.equal(explainMod.parseBlock('17,802,130'), 17_802_130);
  assert.throws(() => explainMod.parseBlock('1e9'), /block must be/);
  await assert.rejects(explainMod.resolveAt(1, HEAD + 100), /past the chain head/);
});

/* ------------------------------------------------------------------------------------- HTTP */

const { startServer } = await import('../src/server/server.ts');
const services = await import('../src/core/services.ts');
const servers: http.Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  await services.stopServices('test done');
});
function get(port: number, p: string): Promise<{ status: number; json: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          let json: any = null;
          try {
            json = JSON.parse(body);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
        });
      })
      .on('error', reject);
  });
}

test('routes: GET /api/valuation/<chain>/<address> and /api/valuation/price/<chain>/<token>, strict inputs', async () => {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
  servers.push(s);
  const port = (s.address() as AddressInfo).port;
  const ok = await get(port, `/api/valuation/1/${CURVE_ETH}?block=${BLOCK}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.address, CURVE_ETH);
  assert.equal(ok.json.adapters[0].assets[0].symbol, 'PEG');
  assert.equal(ok.json.adapters[0].assets[0].price.pool, CURVE_ETH);
  const upper = await get(port, `/api/valuation/1/${CURVE_ETH.toUpperCase().replace('0X', '0x')}?block=${BLOCK}`);
  assert.equal(upper.json.address, CURVE_ETH, 'addresses are lower-cased');

  const price = await get(port, `/api/valuation/price/1/${MEME}?block=${BLOCK}`);
  assert.equal(price.status, 200);
  assert.equal(price.json.price.source, 'dex');
  assert.equal(price.json.defillama, null);
  assert.ok(price.json.candidates.length >= 2);
  assert.equal(price.json.minLiquidityUsd, 25_000);
  const weth = await get(port, `/api/valuation/price/1/${WETH}?block=${BLOCK}`);
  assert.equal(weth.json.defillama.id, `ethereum:${WETH}`);

  assert.equal((await get(port, `/api/valuation/1/${CURVE_ETH}?block=abc`)).status, 400);
  assert.equal((await get(port, `/api/valuation/1/${CURVE_ETH}?block=${HEAD + 1000}`)).status, 400);
  assert.equal((await get(port, `/api/valuation/999/${CURVE_ETH}`)).status, 400);
  assert.equal((await get(port, `/api/valuation/1/0x1234`)).status, 404, 'not a route');
  assert.equal((await get(port, `/api/valuation/1/${CURVE_ETH}%2F..`)).status, 404);
  const feats = await get(port, '/api/features');
  assert.equal(feats.status, 200);
  assert.ok(JSON.stringify(feats.json).includes('valuation:holdings-discovery'), 'the background discovery service is registered');
});

/* ------------------------------------------------------------------------------------- CLI */

async function runCommand(name: string, values: Record<string, unknown>, positionals: string[]): Promise<string> {
  const cmd = reg.commands().find((c) => c.name === name)!;
  const write = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string) => {
    out += chunk;
    return true;
  }) as typeof process.stdout.write;
  try {
    await cmd.run({ values, positionals });
  } finally {
    process.stdout.write = write;
  }
  return out;
}

test('CLI: valuation explain and valuation price (text and --json), bad input rejected', async () => {
  const text = await runCommand('valuation explain', { block: String(BLOCK) }, [CURVE_ETH]);
  assert.match(text, /held \$3\.60M/);
  assert.match(text, /curve\s+PEG\s+1000\.00/);
  const json = JSON.parse(await runCommand('valuation explain', { block: String(BLOCK), json: true }, [VAULT_DAI]));
  assert.equal(json.adapters[0].id, 'erc4626');
  const price = await runCommand('valuation price', { block: String(BLOCK) }, [THIN]);
  assert.match(price, /DEX:\s+\$30\.00 \(low/);
  assert.match(price, /Uniswap V2 0x(d2){20} vs WETH/);
  await assert.rejects(runCommand('valuation price', {}, ['0x12']), /must be a 0x address/);
  await assert.rejects(runCommand('valuation explain', { chain: ['1', 'base'] }, [CURVE_ETH]), /single --chain/);
  const cmd = reg.commands().find((c) => c.name === 'valuation explain')!;
  assert.ok(cmd.group && cmd.usage && Object.values(cmd.options ?? {}).every((o) => o.describe));
});

/* ------------------------------------------------------------------------------------- job + hook */

test('job valuation:warm: validates params and fills the caches for a list of addresses', async () => {
  assert.throws(() => jobs.submitJob('valuation:warm', { chainId: 1, block: BLOCK }), /commitment id or a list of addresses/);
  assert.throws(() => jobs.submitJob('valuation:warm', { chainId: 1, addresses: ['nope'] }), /addresses/);
  assert.throws(() => jobs.submitJob('valuation:warm', { chainId: 1, addresses: [HOLDER], adapters: ['x'] }), /adapters/);
  clearCaches();
  const { id } = jobs.submitJob('valuation:warm', { chainId: 1, block: BLOCK, addresses: [CURVE_OLD, PAIR_MEME, VAULT_ALT, HOLDER] });
  const job = await jobs.waitForJob(id, 20_000);
  assert.equal(job.status, 'done', job.error ?? '');
  const result = job.result as { block: number; summary: Record<string, { withValue: number }> };
  assert.equal(result.block, BLOCK);
  assert.equal(result.summary.curve.withValue, 1);
  assert.equal(result.summary.univ2.withValue, 1);
  assert.equal(result.summary.erc4626.withValue, 1);
  assert.equal(result.summary.holdings.withValue, 1);
  assert.ok((d.prepare('SELECT COUNT(*) n FROM valuation_assets').get() as { n: number }).n >= 4);
});

test('job valuation:warm with a stored result: read through the core (compressed results), warmed at its block', async () => {
  clearCaches();
  const res = await engine.runQuery({ features: ['vy:nonreentrant-shared-key'], block: BLOCK } as never);
  const cid = res.commitment!.id;
  const stored = d.prepare('SELECT results, length(results_br) AS br FROM commitments WHERE id = ?').get(cid) as { results: string; br: number };
  assert.equal(stored.results, '', 'the core keeps stored results compressed (results_br), not in results');
  assert.ok(stored.br > 0);
  assert.deepEqual(feature.commitmentAddresses(cid, 1), { addresses: res.results.map((r) => r.address), block: BLOCK });
  d.exec('DELETE FROM valuation_assets');
  const { id } = jobs.submitJob('valuation:warm', { commitment: cid, adapters: ['curve', 'erc4626'] });
  const job = await jobs.waitForJob(id, 20_000);
  assert.equal(job.status, 'done', job.error ?? '');
  const result = job.result as { block: number; summary: Record<string, { addresses: number; withValue: number }> };
  assert.equal(result.block, BLOCK, "the stored result's block");
  assert.equal(result.summary.curve.addresses, res.results.length);
  assert.ok(result.summary.curve.withValue >= 1 && result.summary.erc4626.withValue >= 1);
  assert.ok(d.prepare("SELECT 1 FROM valuation_assets WHERE adapter = 'curve' AND address = ? AND block = ?").get(CURVE_ETH, BLOCK), 'the pool in the stored result was valued again');
  const missing = jobs.submitJob('valuation:warm', { commitment: 'ffffffffffffffff' });
  const failed = await jobs.waitForJob(missing.id, 20_000);
  assert.equal(failed.status, 'failed');
  assert.match(String(failed.error), /No stored result ffffffffffffffff/);
});

test('discovery service: one abort listener for its whole life, however often it wakes up', async () => {
  const { getEventListeners } = (await import('node:events')) as unknown as { getEventListeners: (t: EventTarget, name: string) => unknown[] };
  const ac = new AbortController();
  const loop = holdings.discoveryLoop(ac.signal);
  for (let i = 0; i < 6; i++) {
    const a = `0x${(0x5000 + i).toString(16).padStart(40, '0')}`;
    assert.equal(holdings.queueDiscovery(1, [a]), 1);
    for (let k = 0; k < 200 && !store.loadHoldings(1, [a]).has(a); k++) await sleep(10);
    assert.ok(store.loadHoldings(1, [a]).has(a), 'looked up');
    await sleep(20); // idle again
    assert.ok(getEventListeners(ac.signal, 'abort').length <= 1, `after wake-up ${i + 1}: ${getEventListeners(ac.signal, 'abort').length} listeners`);
  }
  ac.abort();
  await loop;
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, 'removed when the service stops');
});

test('web module: response cache (latest expires, failures and Retry ask again) and the static rules', async () => {
  const { responseCache } = await import('../web/features/valuation/cache.js' as string);
  let t = 0;
  const c = responseCache({ ttlMs: 60_000, now: () => t });
  let calls = 0;
  const load = () => Promise.resolve(++calls);
  assert.equal(await c.get('1:a:17802130', load), 1);
  assert.equal(await c.get('1:a:17802130', load), 1, 'a historical block is kept');
  assert.equal(await c.get('1:a:latest', load, { volatile: true }), 2);
  t += 30_000;
  assert.equal(await c.get('1:a:latest', load, { volatile: true }), 2, 'latest within a minute');
  t += 31_000;
  assert.equal(await c.get('1:a:latest', load, { volatile: true }), 3, 'latest after a minute: asked again');
  assert.equal(await c.get('1:a:17802130', load), 1, 'historical still kept');
  assert.equal(await c.get('1:a:17802130', load, { fresh: true }), 4, 'Retry asks again');
  await assert.rejects(c.get('1:b:latest', () => Promise.reject(new Error('busy')), { volatile: true }), /busy/);
  await sleep(0);
  assert.equal(await c.get('1:b:latest', load, { volatile: true }), 5, 'a failure is not kept');
  const small = responseCache({ max: 2 });
  for (const k of ['x', 'y', 'z']) await small.get(k, load);
  assert.equal(small.size, 2, 'bounded');

  const fsMod = await import('node:fs');
  for (const f of ['../web/features/valuation.js', '../web/features/valuation/cache.js']) {
    const src = fsMod.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(src), `${f}: markup only through html\`\` and setHTML`);
    assert.ok(!/\son[a-z]+\s*=\s*["'$]/i.test(src) && !/style\s*=\s*["']/.test(src), `${f}: no inline handlers or styles (CSP)`);
    for (const m of src.matchAll(/^import .* from '([^']+)';$/gm)) assert.ok(['../lib.js', './valuation/cache.js'].includes(m[1]), `${f} imports ${m[1]}`);
  }
});

test('price-source hook: DEX / LP / vault prices for tokens DefiLlama misses; nothing for priced or unknown tokens', async () => {
  const got = await feature.dexPriceSource(1, [MEME, SPAM, ALT, LP3], { block: BLOCK, timestamp: tsOf(BLOCK) });
  assert.equal(got.get(MEME)?.source, 'dex');
  assert.equal(got.get(MEME)?.decimals, 18);
  assert.ok(got.get(MEME)!.capUsd! > 0);
  assert.equal(got.get(LP3)?.source, 'curve-lp');
  assert.ok(!got.has(SPAM) && !got.has(ALT), 'unpriced, or already a DefiLlama price (the core has those)');
  const registered = typeof (reg as unknown as { priceSources?: () => { id: string }[] }).priceSources === 'function';
  if (registered) assert.ok((reg as unknown as { priceSources: () => { id: string }[] }).priceSources().some((p) => p.id === 'valuation-dex'));
});

/* ------------------------------------------------------------------------------------- integration fixes */

const backing = await import('../src/features/valuation/backing.ts');
/** A pool's coins(uint256) answer for a fixed list. */
const coinsList = (list: string[]) => (args: string) => (list[Number(argUint(args, 0))] ? ret(A(list[Number(argUint(args, 0))])) : null);

test('pricing: a derivation that could not finish (an RPC failure) is not cached as "no price", and an adapter holding the token does not cache $0', async () => {
  clearCaches();
  bombs.add(LP3);
  rpcFail = (m, to) => m === 'eth_call' && to === LP3;
  const down = await pricing.priceTokens(at(), [LP3]);
  assert.ok(!down.has(LP3), 'not looked at to the end: absent ("not looked at"), never null ("no price")');
  assert.equal(store.loadPrices(at(), [LP3]).size, 0, 'and nothing cached for it');
  await runner.runAdapter(curveAdapter, 1, [METAPOOL], BLOCK, ctxFor());
  assert.equal(d.prepare("SELECT COUNT(*) n FROM valuation_assets WHERE adapter = 'curve' AND address = ?").get(METAPOOL)!.n, 0, 'the metapool holding it is asked again next time');
  bombs.clear();
  rpcFail = null;
  assert.equal((await pricing.priceTokens(at(), [LP3])).get(LP3)?.source, 'curve-lp', 'priced once the RPC answers');

  // Past its deadline the derivation starts no new round: the token is "not looked at", nothing is cached.
  clearCaches();
  const late = await pricing.priceTokens(at(), [LP3], { llama: false, deadline: Date.now() - 1 });
  assert.ok(!late.has(LP3));
  assert.equal(store.loadPrices(at(), [LP3]).size, 0);

  // A pool-implied price the curve adapter could not read (an RPC failure on get_dy) is not "no price": the pool's
  // answer is not cached with its coin at $0.
  clearCaches();
  await runner.runAdapter(curveAdapter, 1, [CURVE_ETH], BLOCK, ctxFor()); // its coins are known now
  d.prepare("DELETE FROM valuation_assets WHERE adapter = 'curve' AND address = ?").run(CURVE_ETH);
  bombs.add(CURVE_ETH);
  rpcFail = (m, to) => m === 'eth_call' && to === CURVE_ETH; // after the shape is cached, only get_dy goes to the pool
  try {
    const skipped: string[] = [];
    const out = await runner.runAdapter(curveAdapter, 1, [CURVE_ETH], BLOCK, { ...ctxFor(), signal: new AbortController().signal, deadline: Date.now() + 60_000, skip: (x: string[]) => skipped.push(...x) });
    assert.ok(!out.has(CURVE_ETH));
    assert.deepEqual(skipped, [CURVE_ETH], 'asked again next time');
    assert.equal(d.prepare("SELECT COUNT(*) n FROM valuation_assets WHERE adapter = 'curve' AND address = ?").get(CURVE_ETH)!.n, 0);
  } finally {
    bombs.clear();
    rpcFail = null;
  }
});

test('DEX source: only ERC-20s with a supply at the block reach the pool discovery, one decimals() / totalSupply() probe per code group', async () => {
  clearCaches();
  const NFT_IMPL = addr('7e');
  const ZERO_SUP = addr('5e'); // an ERC-20 with nothing issued at the block
  erc20(ZERO_SUP, 'ZS', 18, 0n);
  const NFTS = Array.from({ length: 30 }, (_, i) => `0x${(0x7800 + i).toString(16).padStart(40, '0')}`);
  for (const a of NFTS) {
    code.set(a, { [SEL.totalSupply]: () => ret(W(500)), [SEL.balanceOf]: () => ret(W(1)) }); // an NFT drop: no decimals()
    seed(a, '', 'H-nft', { verified: 0, status: 'clone', implementation: NFT_IMPL, proxyKind: 'eip1167' });
  }
  const uni = code.get(UNIV2)!;
  const realPair = uni[SEL.getPair];
  let pairAsks = 0;
  uni[SEL.getPair] = (args) => {
    pairAsks++;
    return realPair(args);
  };
  try {
    const p = await dex.dexPrices(at(), [...NFTS, ZERO_SUP, MEME]);
    for (const a of NFTS) assert.equal(p.get(a), null, 'no decimals(): nothing to price (a definitive answer)');
    assert.equal(p.get(ZERO_SUP), null, 'nothing issued at the block: nothing to price');
    assert.equal(p.get(MEME)?.source, 'dex');
    assert.equal(pairAsks, 4, `only MEME is looked for in pools (4 quote tokens on Uniswap V2), not the 30 drops: ${pairAsks}`);
    assert.deepEqual(
      (d.prepare("SELECT ok FROM valuation_probes WHERE adapter = 'erc20' AND group_key = 'H-nft'").all() as { ok: number }[]).map((x) => x.ok),
      [0],
      'the 30 drops were probed as one code group',
    );
  } finally {
    uni[SEL.getPair] = realPair;
    for (const a of [...NFTS, ZERO_SUP]) {
      code.delete(a);
      d.prepare('DELETE FROM contracts WHERE address = ?').run(a);
    }
  }
});

test('price source: DefiLlama not asked again, decimals in every answer, skip() for what it could not settle, nothing for a past time without its block', async () => {
  clearCaches();
  fetched.length = 0;
  const skipped: string[] = [];
  const ctx = (extra = {}) => ({ block: BLOCK, timestamp: tsOf(BLOCK), signal: new AbortController().signal, deadline: Date.now() + 20_000, skip: (t: string[]) => skipped.push(...t), ...extra });
  const got = await feature.dexPriceSource(1, [MEME, THIN, SPAM], ctx());
  assert.equal(got.get(MEME)?.source, 'dex');
  assert.equal(got.get(MEME)?.decimals, 18);
  assert.equal(got.get(THIN)?.decimals, 18);
  assert.ok(!got.has(SPAM), 'no pool: unpriced (left out of a complete answer)');
  assert.ok(!fetched.some((u) => [MEME, THIN, SPAM].some((t) => u.includes(`ethereum:${t}`))), `the core hands over DefiLlama misses only: not asked again (${fetched.join(' ')})`);
  assert.deepEqual(skipped, []);
  // An RPC failure on THIN's pool: THIN goes to skip() (the core asks again), never answered as unpriced.
  clearCaches();
  bombs.add(PAIR_THIN);
  rpcFail = (m, to) => m === 'eth_call' && to === PAIR_THIN;
  try {
    const again = await feature.dexPriceSource(1, [MEME, THIN], ctx());
    assert.equal(again.get(MEME)?.source, 'dex');
    assert.ok(!again.has(THIN));
    assert.deepEqual(skipped, [THIN]);
  } finally {
    bombs.clear();
    rpcFail = null;
  }
  // A historical time without its block: the chain head's pools say nothing about it.
  const before = posts;
  assert.equal((await feature.dexPriceSource(1, [MEME], { timestamp: tsOf(BLOCK) })).size, 0);
  assert.equal(posts, before, 'no RPC call at all');
});

test('caps: a Curve pool that DefiLlama prices at par after a coin depegged is capped at what its balances back; a healthy pool is not', async () => {
  clearCaches();
  const USDM_T = addr('ac');
  const DEPEG = addr('bd');
  erc20(USDM_T, 'USDM', 18, 50_000_000n * E18);
  erc20(DEPEG, 'USDM3CRV-f', 18, 1_000_000n * E18);
  // the pool is its own LP token: coins [USDM, DAI]; USDM sells for 0.08 DAI in it (get_dy), DefiLlama still says $1.12 per LP
  Object.assign(code.get(DEPEG)!, { [SEL.coinsU]: coinsList([USDM_T, DAI]), [SEL.getVirtualPrice]: () => ret(W(E18)), [SEL.getDyI]: (args: string) => ret(W((argUint(args, 2) * 8n) / 100n)) });
  setBal(USDM_T, DEPEG, 1_000_000n * E18);
  setBal(DAI, DEPEG, 10_000n * E18);
  llama.set(`ethereum:${DEPEG}`, 1.12);
  llama.set(`ethereum:${LP3}`, 1.02);
  seed(DEPEG, 'USDM3CRV-f', 'H-depeg');
  try {
    const { caps, unknown } = await backing.lpCaps(at(), [DEPEG, LP3, ALT], { deadline: Date.now() + 20_000 });
    assert.equal(unknown.size, 0);
    assert.ok(Math.abs(caps.get(DEPEG)! - 20_000) < 1e-6, `$10k of DAI plus the USDM priced by the pool itself, at most the DAI side: ${caps.get(DEPEG)}`);
    assert.ok(!caps.has(LP3), 'a healthy pool: 1M LP x $1.02 is within the margin of its $1.02M of balances');
    assert.ok(!caps.has(ALT), 'not an LP token: not capped');
    assert.ok(d.prepare("SELECT 1 FROM valuation_assets WHERE adapter = 'curve' AND address = ? AND block = ?").get(DEPEG, BLOCK), 'the curve answer computed on the way is kept for the adapter');
    // Through the core, when it asks price sources for caps: the own-supply value is the backing, not 1M x $1.12.
    const coreCaps = Array.isArray((reg as unknown as { PRICE_SOURCE_CTX_FIELDS?: unknown }).PRICE_SOURCE_CTX_FIELDS);
    if (coreCaps) {
      const v = (await valuation.valueAt(1, [DEPEG], BLOCK)).get(DEPEG)!;
      assert.ok(Math.abs(v.tokenUsd - 20_000) < 1e-6, `own supply capped at its backing: ${v.tokenUsd}`);
    }
  } finally {
    llama.delete(`ethereum:${DEPEG}`);
    llama.delete(`ethereum:${LP3}`);
    code.delete(DEPEG);
    code.delete(USDM_T);
    d.prepare('DELETE FROM contracts WHERE address = ?').run(DEPEG);
  }
});

test('enricher: rows an adapter did not look at are marked (extras.valuation.incomplete) and counted; a Curve pool ranked on unbacked own supply is marked', async () => {
  clearCaches();
  const prevMax = process.env.BLAST_VALUATION_HOLDINGS_MAX;
  process.env.BLAST_VALUATION_HOLDINGS_MAX = '1';
  for (const a of [HOLDER, HOLDER2, HOLDER3]) d.prepare("INSERT OR IGNORE INTO features(chain_id, address, feature) VALUES (1, ?, 'test:incomplete')").run(a);
  try {
    const res = await engine.runQuery({ features: ['test:incomplete'], block: BLOCK } as never);
    const inc = res.results.filter((r) => ((r.extras.valuation as { incomplete?: string[] } | undefined)?.incomplete ?? []).includes('holdings'));
    assert.equal(inc.length, 2, 'holdings looked at one of the three (the one the core found value at)');
    assert.ok(!inc.some((r) => r.address === HOLDER3));
    assert.ok(
      res.warnings.some((w) => /^Valuation: holdings did not look at 2 of 3 rows on Ethereum at block 18000000 this time/.test(w)),
      res.warnings.join(' | '),
    );
  } finally {
    process.env.BLAST_VALUATION_HOLDINGS_MAX = prevMax;
    d.prepare("DELETE FROM features WHERE feature = 'test:incomplete'").run();
  }
  // A Curve pool whose own supply (as a core without caps counts it) is far above its balances: marked, and noted.
  await valuation.valueChain(1, [LP3], BLOCK, { tokenSelf: true }); // the curve adapter's answer and the pool's coins
  const enricher = reg.resultEnrichers().find((e) => e.id === 'valuation')!;
  const row = { chainId: 1, address: LP3, heldUsd: 20_000, tokenUsd: 1_120_000, totalUsd: 1_120_000, extras: {} as Record<string, unknown> };
  const notes: string[] = [];
  await enricher.enrich([row] as never, { query: {}, chains: [1], blocks: { '1': BLOCK }, signal: new AbortController().signal, warn: (m: string) => notes.push(m) } as never);
  const v = row.extras.valuation as { unbackedUsd: number; thinUsd: number; lowConfidence: boolean };
  assert.equal(v.unbackedUsd, 1_100_000);
  assert.equal(v.thinUsd, 1_100_000);
  assert.equal(v.lowConfidence, true, 'the badge');
  assert.ok(notes.some((n) => /1 Curve pool row\(s\) on Ethereum rank on an own-supply value/.test(n)), notes.join(' | '));
  const fine = { ...row, heldUsd: 1_019_500, tokenUsd: 1_020_000, totalUsd: 1_020_000, extras: {} as Record<string, unknown> };
  await enricher.enrich([fine] as never, { query: {}, chains: [1], blocks: { '1': BLOCK }, signal: new AbortController().signal, warn: () => undefined } as never);
  assert.equal((fine.extras.valuation as { unbackedUsd?: number } | undefined)?.unbackedUsd ?? 0, 0, 'a pool whose balances back its supply is not marked');
  // The core could not read its balances (results[i].valueIncomplete): its held value says nothing about its backing.
  const unread = { ...row, valueIncomplete: 'read', extras: {} as Record<string, unknown> };
  const notes2: string[] = [];
  await enricher.enrich([unread] as never, { query: {}, chains: [1], blocks: { '1': BLOCK }, signal: new AbortController().signal, warn: (m: string) => notes2.push(m) } as never);
  assert.equal((unread.extras.valuation as { unbackedUsd?: number } | undefined)?.unbackedUsd ?? 0, 0, 'never flagged unbacked on an incomplete core value');
  assert.ok(!notes2.some((n) => /rank on an own-supply value/.test(n)), notes2.join(' | '));
});

test('explain: why an own-supply value is not counted (no price source, a stored valuation from before the source, or no price in time)', () => {
  const cols = (d.prepare('PRAGMA table_info(valuations)').all() as { name: string }[]).map((c) => c.name);
  const since = JSON.parse((d.prepare("SELECT v FROM kv WHERE k = 'valuation:price-source-since'").get() as { v: string } | undefined)?.v ?? 'null');
  const T = addr('c9');
  const put = (computedAt: number, sources: string | null) => {
    d.prepare('DELETE FROM valuations WHERE address = ?').run(T);
    if (cols.includes('price_sources'))
      d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts, rules, price_sources) VALUES (1, ?, ?, 0, 0, ?, ?, ?, ?, ?)').run(
        T,
        BLOCK,
        '[]',
        computedAt,
        tsOf(BLOCK),
        (valuation as unknown as { VALUE_RULES?: number }).VALUE_RULES ?? 1,
        sources,
      );
    else d.prepare('INSERT INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (1, ?, ?, 0, 0, ?, ?, ?)').run(T, BLOCK, '[]', computedAt, tsOf(BLOCK));
  };
  if (!corePriceSources) {
    assert.equal(explainMod.notCounted(1, T, BLOCK).reason, 'no-source');
    return;
  }
  assert.equal(typeof since, 'number', 'migration 153 recorded when this database first ran with the price source');
  assert.equal(explainMod.notCounted(1, T, BLOCK).reason, 'not-priced-then', 'no stored valuation: the core asked the source, which had no price in time');
  put(since - 100, null);
  const old = explainMod.notCounted(1, T, BLOCK);
  assert.equal(old.reason, 'predates-source', 'a stored valuation from before the source, reused as it is');
  assert.match(old.text, /predates this DEX \/ LP \/ vault price source/);
  if (cols.includes('price_sources')) {
    put(since - 100, 'valuation-dex');
    assert.equal(explainMod.notCounted(1, T, BLOCK).reason, 'not-priced-then', 'it was computed with the source registered');
  }
  d.prepare('DELETE FROM valuations WHERE address = ?').run(T);
});

test('reader guard: cross-site requests are refused; a reader values only indexed contracts (or known tokens) at latest or at a block already used', async () => {
  const ctx = (site: string | undefined, admin: boolean) => ({ req: { headers: site ? { 'sec-fetch-site': site } : {} }, auth: { via: 'bearer', admin } }) as never;
  const g = explainMod.readerGuard;
  assert.throws(() => g(ctx('cross-site', true), 1, 'latest', { address: CURVE_ETH }), /Cross-site requests are refused/);
  assert.throws(() => g(ctx('same-site', true), 1, 'latest', { address: CURVE_ETH }), /Cross-site requests are refused/);
  g(ctx('same-origin', true), 1, 12_345, { address: addr('ee') }); // the admin: anything
  g(ctx('none', true), 1, 'latest', { token: addr('ee') });
  assert.throws(() => g(ctx(undefined, false), 1, 'latest', { address: addr('ee') }), /is not indexed on Ethereum/);
  g(ctx(undefined, false), 1, 'latest', { address: CURVE_ETH });
  g(ctx(undefined, false), 1, BLOCK, { address: CURVE_ETH }); // a block stored valuations used
  assert.throws(() => g(ctx(undefined, false), 1, 1_234, { address: CURVE_ETH }), /No stored valuation or search used block 1234/);
  g(ctx(undefined, false), 1, 'latest', { token: WETH }); // the core token list
  g(ctx(undefined, false), 1, 'latest', { token: MEME }); // priced before (token metadata known)
  assert.throws(() => g(ctx(undefined, false), 1, 'latest', { token: addr('ef') }), /neither indexed nor a token this server has priced before/);
  // Over HTTP, on a server with an API and an admin token: the reader is held to it, cross-site is refused for anyone.
  const api = `reader-${'r'.repeat(40)}`;
  const admin = `admin-${'a'.repeat(40)}`;
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: api, adminToken: admin });
  servers.push(s);
  const port = (s.address() as AddressInfo).port;
  const req = (p: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => (res.resume(), resolve(res.statusCode ?? 0))).on('error', reject));
  assert.equal(await req(`/api/valuation/1/${CURVE_ETH}?block=1234`, { authorization: `Bearer ${api}` }), 403, 'reader, new block');
  assert.equal(await req(`/api/valuation/1/${CURVE_ETH}?block=${BLOCK}`, { authorization: `Bearer ${api}` }), 200, 'reader, a block already used');
  assert.equal(await req(`/api/valuation/1/${CURVE_ETH}?block=${BLOCK}`, { authorization: `Bearer ${admin}`, 'sec-fetch-site': 'cross-site' }), 403, 'cross-site, even with the admin token');
});

test('holdings: a clone family whose looked-up members hold nothing is not looked up again by later queries; in the server a query looks up for ~2 s', async () => {
  clearCaches();
  // 5 members looked up by an earlier query (cached, empty): the family is barren for this query.
  store.saveHoldings(1, new Map(CLONES.slice(0, 5).map((c) => [c, []])), 'blockscout');
  const sel = holdings.holdingsAdapter.select!(at(), CLONES.slice(5), {});
  assert.deepEqual(sel.chosen, [], 'no lookup for the rest of the family');
  assert.equal(sel.later.length, 35, 'left for later (never answered as holding nothing)');
  assert.equal(holdings.holdingsAdapter.select!(at(), CLONES.slice(5), { exhaustive: true }).chosen.length, 35, 'the warm job looks at every one');
  // With the background service running, a query stops looking up after about INLINE_DISCOVERY_MS and hands the rest on.
  d.exec('DELETE FROM valuation_holdings');
  const ac = new AbortController();
  const loop = holdings.discoveryLoop(ac.signal);
  slowBlockscout.set(HOLDER2, 3_500);
  try {
    const skipped: string[] = [];
    const t0 = Date.now();
    await runner.runAdapter(holdings.holdingsAdapter, 1, [HOLDER2], BLOCK, { ...ctxFor(), signal: new AbortController().signal, deadline: Date.now() + 30_000, skip: (a: string[]) => skipped.push(...a) });
    const ms = Date.now() - t0;
    assert.ok(ms >= holdings.INLINE_DISCOVERY_MS - 100 && ms < 3_400, `answered after the inline lookup time, not 65% of the 30 s budget: ${ms} ms`);
    assert.deepEqual(skipped, [HOLDER2], 'not looked up in time: not answered');
    await sleep(2_000); // the lookup still lands in the cache for the next query
    assert.ok(store.loadHoldings(1, [HOLDER2]).has(HOLDER2));
  } finally {
    slowBlockscout.delete(HOLDER2);
    ac.abort();
    await loop;
  }
});

test('migration 152: misses, and answers holding an unpriced asset, cached before unfinished derivations were told apart are dropped', () => {
  d.prepare("INSERT OR REPLACE INTO valuation_prices(chain_id, token, bucket, price, computed_at, recent) VALUES (1, ?, 'b1', NULL, 1, 0), (1, ?, 'b1', ?, 1, 0)").run(SPAM, DAI, JSON.stringify({ usd: 1, source: 'defillama', confidence: 0.99, level: 'high' }));
  const unpriced = JSON.stringify([{ adapter: 'holdings', token: SPAM, symbol: 'S', decimals: 18, amount: 5, usd: 0, price: null }]);
  const priced = JSON.stringify([{ adapter: 'holdings', token: ALT, symbol: 'ALT', decimals: 18, amount: 1, usd: 2, price: { usd: 2, source: 'defillama', confidence: 0.99, level: 'high' } }]);
  d.prepare("INSERT OR REPLACE INTO valuation_assets(chain_id, address, adapter, block, recent, assets, computed_at) VALUES (1, ?, 'holdings', 1, 0, ?, 1), (1, ?, 'holdings', 1, 0, ?, 1)").run(HOLDER, unpriced, HOLDER2, priced);
  d.prepare("INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (1, ?, 1, 'holdings', '[]', 1), (1, ?, 1, 'holdings', '[]', 1)").run(HOLDER, HOLDER2);
  store.migrateRetryUnfinished(d);
  assert.deepEqual((d.prepare("SELECT token FROM valuation_prices WHERE bucket = 'b1'").all() as { token: string }[]).map((r) => r.token), [DAI]);
  assert.deepEqual((d.prepare('SELECT address FROM valuation_assets WHERE block = 1').all() as { address: string }[]).map((r) => r.address), [HOLDER2]);
  assert.deepEqual((d.prepare('SELECT address FROM valuation_extras WHERE block = 1').all() as { address: string }[]).map((r) => r.address), [HOLDER2], 'the core asks again for the dropped one');
  for (const t of ['valuation_prices', 'valuation_assets', 'valuation_extras']) d.prepare(`DELETE FROM ${t} WHERE ${t === 'valuation_prices' ? "bucket = 'b1'" : 'block = 1'}`).run();
});

test('drawer and CLI output: no live region around the breakdown, a status line instead; JSON for a terminal escapes bidi and C1 characters', async () => {
  const fsMod = await import('node:fs');
  const src = fsMod.readFileSync(new URL('../web/features/valuation.js', import.meta.url), 'utf8');
  assert.ok(!/aria-live/.test(src), 'no live region: the whole breakdown would be read out whenever it changes');
  assert.match(src, /role="status"/);
  assert.match(src, /setAttribute\('aria-busy', 'true'\)/);
  assert.ok(!/core\.patch/.test(src), 'no stale core.patch wording');
  const hostile = { name: 'A\u202eB\u0085C\u200bD' };
  const out = explainMod.jsonSafe(hostile);
  assert.ok(!/[\u0080-\u009f\u200b-\u200f\u202a-\u202e]/.test(out), 'nothing raw that could drive a terminal');
  assert.match(out, /A\\u202eB\\u0085C\\u200bD/);
  assert.deepEqual(JSON.parse(out), hostile, 'the same data');
});

test("holdings' PRO lookups are paid by a caller who is not exempt ('valuation:holdings-pro'); past its budget the rest is left for later; exempt callers are not counted", async () => {
  const { config } = await import('../src/config.ts');
  const bsMod = await import('../src/sources/blockscout.ts');
  const savedKey = config.blockscoutKey;
  config.blockscoutKey = 'test-key-holdings-0123456789abcdef';
  process.env.BLAST_BLOCKSCOUT_PRO_RPS = '50';
  process.env.BLAST_BLOCKSCOUT_ROUTE = 'pro'; // Ethereum's route starts at PRO, as Arbitrum's always does
  bsMod.resetBlockscoutState();
  const taken: [string, number, number][] = [];
  let allowance = 1;
  const reader = {
    exempt: false,
    take: (name: string, n: number, perMinute: number) => {
      taken.push([name, n, perMinute]);
      if (allowance < n) return false;
      allowance -= n;
      return true;
    },
  };
  const proCalls = () => fetched.filter((u) => u.startsWith('https://api.blockscout.com/')).length;
  try {
    clearCaches();
    fetched.length = 0;
    const skipped: string[] = [];
    const ctx = { ...ctxFor(), priority: 'interactive' as const, cost: reader, signal: new AbortController().signal, deadline: Date.now() + 20_000, skip: (a: string[]) => skipped.push(...a) };
    await runner.runAdapter(holdings.holdingsAdapter, 1, [HOLDER, HOLDER2, HOLDER3], BLOCK, ctx);
    assert.equal(proCalls(), 1, 'one PRO lookup: the budget allowed one');
    assert.deepEqual(taken, [
      ['valuation:holdings-pro', 1, 30],
      ['valuation:holdings-pro', 1, 30],
    ], 'one taken, the next refused: nothing more is looked up for this query');
    assert.equal(skipped.length, 2, 'the two it could not pay for are left for later (skip), never "holds nothing"');
    assert.equal(store.loadHoldings(1, [HOLDER, HOLDER2, HOLDER3]).size, 1);

    // The CLI, jobs, the admin: exempt, so not counted, and the rest is looked up.
    taken.length = 0;
    fetched.length = 0;
    await runner.runAdapter(holdings.holdingsAdapter, 1, skipped, BLOCK, { ...ctxFor(), priority: 'interactive', cost: reg.EXEMPT_COST, signal: new AbortController().signal, deadline: Date.now() + 20_000, skip: () => {} });
    assert.deepEqual([taken.length, proCalls()], [0, 2]);

    // A keyless route first: only a lookup a fallback took to PRO is counted (after it: it is spent already).
    process.env.BLAST_BLOCKSCOUT_ROUTE = 'auto';
    bsMod.resetBlockscoutState();
    d.exec('DELETE FROM valuation_holdings');
    d.exec("DELETE FROM valuation_assets WHERE adapter = 'holdings'");
    publicDown.add(HOLDER2);
    taken.length = 0;
    fetched.length = 0;
    allowance = 5;
    await runner.runAdapter(holdings.holdingsAdapter, 1, [HOLDER, HOLDER2], BLOCK, { ...ctx, skip: () => {} });
    assert.deepEqual([proCalls(), taken.length], [1, 1], 'HOLDER from the keyless instance (free), HOLDER2 through PRO (counted)');
    assert.equal(store.loadHoldings(1, [HOLDER, HOLDER2]).size, 2);
    assert.equal(holdings.holdingsProPerMinute(), 30);
    process.env.BLAST_VALUATION_HOLDINGS_PRO_PER_MINUTE = '0';
    assert.equal(holdings.holdingsProPerMinute(), 0, '0: a cost-limited caller gets no PRO lookups');
  } finally {
    publicDown.clear();
    delete process.env.BLAST_VALUATION_HOLDINGS_PRO_PER_MINUTE;
    delete process.env.BLAST_BLOCKSCOUT_ROUTE;
    delete process.env.BLAST_BLOCKSCOUT_PRO_RPS;
    config.blockscoutKey = savedKey;
    bsMod.resetBlockscoutState();
  }
});

test('the holdings adapter registers as bounded (replays do not wait for it), the others do not', () => {
  const ids = reg.valuationAdapters().filter((a) => a.bounded === true).map((a) => a.id);
  assert.deepEqual(ids, ['holdings']);
  assert.ok(reg.ADAPTER_CTX_FIELDS.includes('cost'), 'the core passes the caller\'s cost to adapters');
});

test("holdings tells 'cannot run on this chain at all' (the core's unavailable) from 'not right now'; the enricher marks the first apart from rows not looked at", async () => {
  const bsMod = await import('../src/sources/blockscout.ts');
  bsMod.resetBlockscoutState();
  const thrown = (chainId: number) => {
    try {
      holdings.holdingsAdapter.select!(runner.atFor(chainId, BLOCK, tsOf(BLOCK)), [HOLDER], { priority: 'background' });
    } catch (e) {
      return e as InstanceType<typeof runner.AdapterUnavailable>;
    }
    return null;
  };
  // Base without a key: no route is configured at all, so holdings can never run there as configured.
  const base = thrown(8453)!;
  assert.ok(base instanceof runner.AdapterUnavailable);
  assert.equal(base.unavailable, true, "the core's marker: it cannot run here at all");
  assert.match(base.message, /^the other tokens held on Base cannot be found: /);
  assert.match(holdings.holdingsNever(8453) ?? '', /^the other tokens held on Base cannot be found: /);
  assert.equal(holdings.holdingsNever(1), null);

  // Ethereum's keyless instance answers with a bot challenge for now: out for now only, a failure of this call.
  const prev = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.startsWith('https://eth.blockscout.com/api/v2/stats'))
      return new Response('<!DOCTYPE html><title>Just a moment...</title>cf-chl', { status: 403, headers: { 'content-type': 'text/html' } });
    return prev(input);
  }) as typeof fetch;
  try {
    await assert.rejects(bsMod.blockscoutGet(1, '/api/v2/stats', { priority: 'background' }), /bot challenge/);
  } finally {
    globalThis.fetch = prev;
  }
  const eth = thrown(1)!;
  assert.ok(eth instanceof runner.AdapterUnavailable);
  assert.equal(eth.unavailable, false, 'it passes: the core takes it as a failure of this call, asked again next time');
  assert.match(eth.message, /^the other tokens held on Ethereum cannot be looked up right now: Blockscout for Ethereum \(eth\.blockscout\.com\) answers API clients with a bot challenge/);
  assert.equal(holdings.holdingsNever(1), null, 'not "never"');
  // Through the core: worded apart, and only the lasting one is listed as unavailable.
  d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, 1)').run(`blockts:1:${BLOCK + 40}`, JSON.stringify(tsOf(BLOCK + 40)));
  d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (?, ?, ?, 0, 0, ?, 1, ?)').run(1, PAIR_DUST, BLOCK + 40, '[]', tsOf(BLOCK + 40));
  for (const id of ['curve', 'univ2', 'erc4626'])
    d.prepare("INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (1, ?, ?, ?, '[]', 1)").run(PAIR_DUST, BLOCK + 40, id);
  const v = await valuation.valueChain(1, [PAIR_DUST], BLOCK + 40);
  assert.ok(v.warnings.some((w) => /^Valuation adapter holdings failed on Ethereum: the other tokens held on Ethereum cannot be looked up right now: .*; its addresses are valued again next time\.$/.test(w)), v.warnings.join(' | '));
  assert.deepEqual([...v.unavailable.keys()], []);
  assert.deepEqual(v.unanswered.get(PAIR_DUST), ['holdings']);
  bsMod.resetBlockscoutState();

  // The enricher: on Base, holdings is no gap a later run fills in (unavailable); on Ethereum it is (incomplete).
  const enricher = reg.resultEnrichers().find((e) => e.id === 'valuation')!;
  d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, 1)').run(`blockts:8453:${BLOCK}`, JSON.stringify(tsOf(BLOCK)));
  for (const id of ['curve', 'univ2', 'erc4626'])
    for (const [chain, a] of [
      [8453, HOLDER3],
      [1, PAIR_DUST],
    ] as const)
      d.prepare("INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (?, ?, ?, ?, '[]', 1)").run(chain, a, BLOCK, id);
  const onBase = { chainId: 8453, address: HOLDER3, heldUsd: 10, tokenUsd: 0, totalUsd: 10, extras: {} as Record<string, unknown> };
  const onEth = { chainId: 1, address: PAIR_DUST, heldUsd: 10, tokenUsd: 0, totalUsd: 10, extras: {} as Record<string, unknown> };
  d.prepare("DELETE FROM valuation_extras WHERE adapter = 'holdings' AND address IN (?, ?)").run(HOLDER3, PAIR_DUST);
  const notes: string[] = [];
  await enricher.enrich([onBase, onEth] as never, { query: {}, chains: [8453, 1], blocks: { '8453': BLOCK, '1': BLOCK }, signal: new AbortController().signal, warn: (m: string) => notes.push(m) } as never);
  const vb = onBase.extras.valuation as { incomplete: string[]; unavailable: string[] };
  const ve = onEth.extras.valuation as { incomplete: string[]; unavailable: string[] };
  assert.deepEqual([vb.incomplete, vb.unavailable], [[], ['holdings']]);
  assert.deepEqual([ve.incomplete, ve.unavailable], [['holdings'], []]);
  assert.ok(notes.some((n) => /^Valuation: holdings did not look at 1 of 1 rows on Ethereum/.test(n)), notes.join(' | '));
  assert.ok(!notes.some((n) => /on Base/.test(n)), 'nothing on Base a later run would fill in');
});

// Registers an adapter with the core: keep it the last test of this file.
test("explain values for a person: the adapters get priority 'interactive' and the caller's cost, from the drawer's route and the CLI's call alike", async () => {
  const seen: { priority: unknown; cost: unknown }[] = [];
  reg.registerValuationAdapter({
    id: 'zz-spy',
    value: async (_c, _a, _b, ctx) => {
      seen.push({ priority: ctx.priority, cost: ctx.cost });
      return new Map();
    },
  });
  const WHO = addr('7d');
  await explainMod.explain(1, WHO, BLOCK + 20); // as the CLI calls it
  assert.equal(seen.at(-1)?.priority, 'interactive', 'a person waits on it: not background routing for its holdings lookups');
  const readerCost = { exempt: false, take: () => true };
  const route = reg.routes().find((r) => r.method === 'GET' && r.path.test(`/api/valuation/1/${WHO}`))!;
  let sent: { status: number; body: any } | null = null;
  await route.handler({
    params: ['1', WHO],
    url: new URL(`http://127.0.0.1/api/valuation/1/${WHO}?block=${BLOCK + 21}`),
    req: { headers: {} },
    auth: { via: 'bearer', admin: true },
    cost: readerCost,
    send: (status: number, body: unknown) => (sent = { status, body }),
  } as never);
  assert.equal(sent!.status, 200);
  assert.equal(seen.at(-1)?.priority, 'interactive');
  assert.equal(seen.at(-1)?.cost, readerCost, "the route hands its caller's cost to the adapters (a reader's PRO lookups are taken from its budget)");
});
