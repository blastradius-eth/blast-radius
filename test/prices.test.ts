import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv } from './helpers.ts';

// Own-supply pricing and the valuation cache rules: DefiLlama misses are cached, the chain's major tokens are
// priced by DefiLlama only, each registered price source is asked once per valuation (for contracts that have a
// supply), a source that fails, times out or skips leaves those values uncached with a warning, quotes are checked,
// caps bound DefiLlama prices, re-entrant calls ask DefiLlama only, cached rows of older rules (or computed without a
// source registered now) are valued again, and the cache upkeep job deletes what nothing reads. Network mocked.
const env = prepareEnv({ features: 'none', env: { BLAST_PRICE_SOURCE_TIMEOUT_MS: '400' } });
after(env.cleanup);
const { db, d } = await bootTest(env);

const reg = await import('../src/core/registry.ts');
const val = await import('../src/value/valuation.ts');
const prices = await import('../src/sources/prices.ts');
const engine = await import('../src/query/engine.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { TOKENS } = await import('../src/value/tokens.ts');

const HEAD = 20_000_000;
const BLOCK = 13_000_000; // before Multicall3: plain eth_calls, simple to mock
const TS = 1_628_000_000;
const TOK = `0x${'1'.repeat(40)}`; // a token DefiLlama does not price (a source does)
const LP = `0x${'2'.repeat(40)}`; // an LP token DefiLlama prices at par, backed by much less
const E18 = 10n ** 18n;
const supply = new Map<string, bigint>([
  [TOK, 1_000_000n * E18],
  [LP, 1_000n * E18],
]);
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`;

const pool = rpc(1);
const real = { batch: pool.batch, block: pool.block, blockNumber: pool.blockNumber, fetch: globalThis.fetch };
pool.blockNumber = async () => HEAD;
pool.block = async (tag) => ({ number: tag === 'latest' ? HEAD : tag, timestamp: tag === 'latest' ? Math.floor(Date.now() / 1000) : TS });
/** Native balance per address (wei; 0 by default), and the addresses whose eth_getBalance gets no answer (rate-limited). */
const wei = new Map<string, bigint>();
const dropBalance = new Set<string>();
/** Every request the RPC mock answered: `<method> <address>` (eth_call: `<to> <selector>`). */
const rpcLog: string[] = [];
pool.batch = async (reqs) =>
  reqs.map((r) => {
    if (r.method === 'eth_getBalance') {
      const a = String(r.params[0]);
      rpcLog.push(`eth_getBalance ${a}`);
      return dropBalance.has(a) ? { error: { code: -32005, message: 'rate limited' } } : { result: `0x${(wei.get(a) ?? 0n).toString(16)}` };
    }
    const { to, data } = r.params[0] as { to: string; data: string };
    rpcLog.push(`eth_call ${to} ${data.slice(0, 10)}`);
    if (data === '0x18160ddd') return supply.has(to) ? { result: word(supply.get(to)!) } : { result: '0x' };
    return { result: word(0n) };
  });
let llamaCoins: string[] = [];
globalThis.fetch = (async (url: string | URL) => {
  const u = String(url);
  if (!u.startsWith('https://coins.llama.fi/')) throw new Error(`unexpected fetch ${u}`);
  const ids = decodeURIComponent(u.split('/').at(-1)!.split('?')[0]).split(',');
  llamaCoins.push(...ids);
  const coins: Record<string, unknown> = {};
  for (const id of ids) {
    if (id === 'coingecko:ethereum') coins[id] = { price: 2000, symbol: 'ETH', decimals: 18 };
    if (id === `ethereum:${LP}`) coins[id] = { price: 100, symbol: 'LP-f', decimals: 18, confidence: 0.99 };
  }
  return new Response(JSON.stringify({ coins }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
after(() => {
  Object.assign(pool, { batch: real.batch, block: real.block, blockNumber: real.blockNumber });
  globalThis.fetch = real.fetch;
});
db.kvSet(`blockts:1:${BLOCK}`, TS);

beforeEach(() => {
  d.exec('DELETE FROM valuations; DELETE FROM valuation_extras; DELETE FROM valuation_reads');
  wei.clear();
  dropBalance.clear();
  rpcLog.length = 0;
  llamaCoins = [];
  calls.length = 0;
  capsCalls.length = 0;
  mode = 'ok';
});

/* ------------------------------------------------------------------ the price source under test */

type Mode = 'ok' | 'throw' | 'never' | 'slow' | 'skip' | 'junk' | 'recurse' | 'nested' | 'capsThrow' | 'capsSkip';
let mode: Mode = 'ok';
const calls: string[][] = [];
const capsCalls: string[][] = [];
let depth = 0;
let maxDepth = 0;
let seenCtx: Record<string, unknown> = {};

test('DefiLlama misses are cached as misses (not asked again); a getPrices without sources never calls one', async () => {
  const a = await prices.getPrices(1, [TOK, LP], TS, { sources: false });
  assert.deepEqual([...a.keys()], [LP]);
  assert.deepEqual(db.kvGet(`price:1:hist:${TS}:${TOK}`), { miss: 1 }, 'a miss kvGet tells apart from "never asked"');
  llamaCoins = [];
  const again = await prices.getPrices(1, [TOK, LP], TS, { sources: false });
  assert.deepEqual([...again.keys()], [LP]);
  assert.deepEqual(llamaCoins, [], 'both answered from the cache, the miss included');
});

reg.registerPriceSource({
  id: 'src',
  prices: async (chainId, tokens, ctx) => {
    calls.push([...tokens]);
    seenCtx = { ...ctx, signal: typeof ctx.signal, deadline: typeof ctx.deadline, skip: typeof ctx.skip };
    if (mode === 'throw') throw new Error('pool read failed');
    if (mode === 'never') return new Promise(() => {});
    if (mode === 'slow')
      return new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(new Map([[TOK, { price: 0.5, decimals: 18 }]])), { once: true }));
    if (mode === 'skip') {
      ctx.skip([...tokens]);
      return new Map();
    }
    if (mode === 'nested') {
      // A source that values contracts through the core while it answers: those values must not be cached.
      await val.valueAt(chainId, [LP], BLOCK);
      return new Map();
    }
    if (mode === 'recurse') {
      depth++;
      maxDepth = Math.max(maxDepth, depth);
      try {
        await prices.getPrices(chainId, tokens, ctx.timestamp, { block: ctx.block });
      } finally {
        depth--;
      }
      return new Map();
    }
    if (mode === 'junk')
      return new Map([
        [TOK, { price: 0.5, decimals: -400 }],
        [`0x${'3'.repeat(40)}`, { price: 1e300 }],
        [`0x${'4'.repeat(40)}`, { price: Number.NaN }],
        [`0x${'5'.repeat(40)}`, { price: 1, decimals: 1.5 }],
      ]);
    return new Map(tokens.filter((t) => t === TOK).map((t) => [t, { price: 0.5, decimals: 18, symbol: 'TOK', source: 'dex', capUsd: 300_000 }]));
  },
  caps: async (_chainId, tokens, ctx) => {
    capsCalls.push([...tokens]);
    if (mode === 'capsThrow') throw new Error('pool read failed');
    if (mode === 'capsSkip') {
      ctx.skip([...tokens]);
      return new Map();
    }
    return new Map(tokens.filter((t) => t === LP).map((t) => [t, 5_000]));
  },
});

test("each price source is asked once per valuation, for contracts with a supply; the chain's major tokens never go to it", async () => {
  // 450 addresses: three 200-address steps. Only TOK and LP have a supply; DefiLlama prices LP, not TOK.
  const others = Array.from({ length: 448 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '9')}`);
  const v = await val.valueChain(1, [TOK, LP, ...others], BLOCK);
  assert.deepEqual(calls, [[TOK]], 'one call for every step, with only the token DefiLlama has no price for');
  assert.deepEqual(capsCalls, [[LP]], 'caps asked once, for the token DefiLlama priced');
  const majors = new Set(TOKENS[1].map((t) => t.address));
  assert.ok(!calls.flat().some((a) => majors.has(a)), 'held tokens are priced by DefiLlama only');
  assert.ok(llamaCoins.every((c) => !others.some((o) => c.endsWith(o))), 'addresses without a supply are not priced at all');
  assert.equal(v.values.get(TOK)?.tokenUsd, 300_000, '1M × $0.50 = $500k, capped at the source’s capUsd');
  assert.equal(v.values.get(LP)?.tokenUsd, 5_000, '1000 × $100 from DefiLlama, capped at the backing the source reports');
  assert.equal(v.settled, true);
  assert.deepEqual(v.warnings, []);
  assert.deepEqual(Object.keys(seenCtx).sort(), [...reg.PRICE_SOURCE_CTX_FIELDS].sort(), 'the context fields PRICE_SOURCE_CTX_FIELDS announces');
  assert.equal(seenCtx.block, BLOCK);
  const row = { ...d.prepare('SELECT rules, price_sources FROM valuations WHERE address = ?').get(TOK) };
  assert.deepEqual(row, { rules: val.VALUE_RULES, price_sources: 'src' }, 'cached with the rules and the price sources it was computed under');
});

for (const [m, why] of [
  ['throw', /Price source src on Ethereum failed: pool read failed/],
  ['never', /Price source src on Ethereum failed: timed out after 0\.4 s/],
  ['skip', /did not get to 1 of 1 tokens/],
] as const)
  test(`a price source that ${m === 'never' ? 'never answers' : m === 'throw' ? 'fails' : 'skips a token'}: that own-supply value is not cached, a warning says so, and the next call values it`, async () => {
    mode = m;
    const t0 = Date.now();
    const v = await val.valueChain(1, [TOK, LP], BLOCK);
    assert.ok(Date.now() - t0 < 4_000);
    assert.equal(v.values.get(TOK)?.tokenUsd, 0);
    assert.equal(v.settled, false);
    assert.ok(v.warnings.some((w) => /Own-supply value left out for 1 of 2 contract\(s\) on Ethereum/.test(w) && why.test(w)), v.warnings.join(' | '));
    assert.equal(d.prepare('SELECT 1 FROM valuations WHERE address = ?').get(TOK), undefined, 'never cached as worth nothing');
    assert.ok(d.prepare('SELECT 1 FROM valuations WHERE address = ?').get(LP), 'the rest is cached');
    assert.equal(val.uncachedCount(1, [TOK, LP], BLOCK), 1);
    mode = 'ok';
    const again = await val.valueChain(1, [TOK, LP], BLOCK);
    assert.equal(again.values.get(TOK)?.tokenUsd, 300_000);
    assert.equal(again.settled, true);
    assert.equal(val.uncachedCount(1, [TOK, LP], BLOCK), 0);
  });

for (const m of ['capsThrow', 'capsSkip'] as const)
  test(`a source whose caps() ${m === 'capsThrow' ? 'fails' : 'skips the token'}: own supply counts only up to what the contract holds, the value is incomplete ('cap'), not cached, and the warning says so`, async () => {
    mode = m;
    wei.set(LP, E18); // LP holds 1 ETH ($2,000); its 1,000 supply × DefiLlama's $100 would be $100k uncapped
    const v = await val.valueChain(1, [LP], BLOCK);
    assert.equal(v.values.get(LP)?.heldUsd, 2_000);
    assert.equal(v.values.get(LP)?.tokenUsd, 2_000, 'not $100k: an unknown cap counts own supply only up to what the contract holds');
    assert.equal(v.settled, false);
    assert.deepEqual([...v.incomplete], [[LP, 'cap']]);
    assert.ok(
      v.warnings.some((w) => /^Own-supply value left out beyond what the contract holds for 1 of 1 contract\(s\) on Ethereum: cap unknown/.test(w) && /counted only up to what each contract holds/.test(w)),
      v.warnings.join(' | '),
    );
    assert.ok(!v.warnings.some((w) => /^Own-supply value left out for /.test(w)), 'not worded as a price that did not answer');
    assert.equal(d.prepare('SELECT 1 FROM valuations WHERE address = ?').get(LP), undefined, 'never cached');
    // Through the engine: the row carries the marker, and the list says which rows are incomplete.
    d.exec('DELETE FROM valuation_reads');
    db.kvSet(`blockts:1:${BLOCK}`, TS);
    d.prepare(`INSERT OR REPLACE INTO contracts(chain_id, address, status, discovered_at, verified, name, language, compiler_version, sources_hash) VALUES (1, ?, 'fetched', 0, 1, 'LP', 'vyper', '0.3.0', 'lp-src')`).run(LP);
    const res = await engine.runQuery({ chains: [1], nameRegex: '^LP$', block: BLOCK });
    assert.equal(res.results[0].valueIncomplete, 'cap');
    assert.equal(res.results[0].totalUsd, 2_000);
    assert.deepEqual(res.unsettled, { '1': [LP] });
    assert.equal(res.settled, false);
    mode = 'ok';
    const again = await val.valueChain(1, [LP], BLOCK);
    assert.equal(again.values.get(LP)?.tokenUsd, 5_000, 'the cap answers: capped at the backing the source reports');
    assert.equal(again.settled, true);
    assert.deepEqual([...again.incomplete], []);
    const res2 = await engine.runQuery({ chains: [1], nameRegex: '^LP$', block: BLOCK });
    assert.equal(res2.results[0].valueIncomplete, undefined);
    assert.deepEqual(res2.unsettled, {});
    d.prepare('DELETE FROM contracts WHERE address = ?').run(LP);
  });

test('a read the RPC did not answer: the row is marked (read), and the next pass at that block asks only for that read', async () => {
  dropBalance.add(TOK);
  wei.set(TOK, 5n * E18);
  const v = await val.valueChain(1, [TOK, LP], BLOCK);
  assert.deepEqual([...v.incomplete], [[TOK, 'read']]);
  assert.equal(v.settled, false);
  assert.equal(d.prepare('SELECT 1 FROM valuations WHERE address = ?').get(TOK), undefined, 'not cached');
  assert.ok(d.prepare('SELECT 1 FROM valuations WHERE address = ?').get(LP), 'the complete one is cached');
  const kept = JSON.parse((d.prepare('SELECT reads FROM valuation_reads WHERE address = ? AND block = ?').get(TOK, BLOCK) as { reads: string }).reads);
  assert.equal(kept.b, undefined, 'the unanswered balance is not stored');
  assert.equal(BigInt(kept.s), 1_000_000n * E18, 'the answered supply read is');
  dropBalance.clear();
  rpcLog.length = 0;
  const again = await val.valueChain(1, [TOK, LP], BLOCK);
  assert.deepEqual(rpcLog, [`eth_getBalance ${TOK}`], 'only the read that got no answer is asked again');
  assert.equal(again.settled, true);
  assert.equal(again.values.get(TOK)?.heldUsd, 10_000, '5 ETH at $2,000');
  assert.ok(d.prepare('SELECT 1 FROM valuations WHERE address = ?').get(TOK), 'complete now: cached');
  assert.equal(d.prepare('SELECT 1 FROM valuation_reads WHERE address = ?').get(TOK), undefined, 'and its partial reads are gone');
});

test('without own supply (tokenSelf false), an unanswered balance still marks the row and the result lists it', async () => {
  dropBalance.add(TOK);
  const v = await val.valueChain(1, [TOK, LP], BLOCK, { tokenSelf: false });
  assert.deepEqual([...v.incomplete], [[TOK, 'read']], 'the core says which value is incomplete, though it caches nothing here');
  assert.equal(v.settled, false);
  const add = d.prepare(`INSERT OR REPLACE INTO contracts(chain_id, address, status, discovered_at, verified, name, language, compiler_version, sources_hash) VALUES (1, ?, 'fetched', 0, 1, ?, 'vyper', '0.3.0', ?)`);
  add.run(TOK, 'Tok', 'tok-src');
  add.run(LP, 'Lp', 'lp-src');
  try {
    const res = await engine.runQuery({ chains: [1], nameRegex: '^(Tok|Lp)$', block: BLOCK, tokenSelf: false });
    const byAddr = new Map(res.results.map((r) => [r.address, r]));
    assert.equal(byAddr.get(TOK)?.valueIncomplete, 'read', 'a dropped eth_getBalance is never a complete $0');
    assert.equal(byAddr.get(LP)?.valueIncomplete, undefined);
    assert.deepEqual(res.unsettled, { '1': [TOK] });
    assert.equal(res.settled, false);
  } finally {
    d.prepare('DELETE FROM contracts WHERE address IN (?, ?)').run(TOK, LP);
  }
});

test('a partial answer a source returns after its deadline counts for the tokens in it', async () => {
  mode = 'slow';
  const v = await val.valueChain(1, [TOK], BLOCK);
  assert.equal(v.values.get(TOK)?.tokenUsd, 500_000, 'answered within the grace period (this answer has no capUsd)');
  assert.equal(v.settled, true);
  assert.ok(v.warnings.length === 0, v.warnings.join(' | '));
});

test('quotes are checked: bad decimals, absurd or non-finite prices are ignored; toCsv tolerates missing numbers', async () => {
  mode = 'junk';
  const r = await prices.priceReport(1, [TOK, `0x${'3'.repeat(40)}`, `0x${'4'.repeat(40)}`, `0x${'5'.repeat(40)}`], TS, { block: BLOCK });
  assert.deepEqual([...r.prices.keys()], [], 'decimals -400, a price of 1e300, NaN and 1.5 decimals are all refused');
  const v = await val.valueAt(1, [TOK], BLOCK);
  assert.equal(v.get(TOK)?.tokenUsd, 0);
  const csv = engine.toCsv({
    query: {},
    chains: [1],
    blocks: { '1': BLOCK },
    block: BLOCK,
    generatedAt: 1,
    results: [{ rank: 1, chainId: 1, address: TOK, totalUsd: null, heldUsd: null, tokenUsd: null, evidence: [], extras: {} }],
    commitment: null,
  } as never);
  assert.match(csv.split('\n')[1], /^1,0x1{40},,,,,,,,,/, 'a null value is an empty cell, not a crash');
});

test('a getPrices call made while a source answers asks DefiLlama only (no recursion)', async () => {
  mode = 'recurse';
  maxDepth = 0;
  await prices.getPrices(1, [TOK], TS, { block: BLOCK });
  assert.equal(maxDepth, 1);
});

test('only current cached values are reused: older rules, or computed without a source registered now, are valued again', async () => {
  const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts, rules, price_sources) VALUES (1, ?, ?, 0, 0, ?, ?, ?, ?, ?)');
  const now = Math.floor(Date.now() / 1000);
  put.run(TOK, BLOCK, '[]', now, TS, 1, null); // v0.1: DefiLlama only
  assert.equal(val.uncachedCount(1, [TOK], BLOCK), 1, 'rules 1 is not reused');
  assert.equal(val.storedValuation(1, TOK, BLOCK), null, 'and not shown as the stored value');
  assert.deepEqual(
    (({ rules, current }) => ({ rules, current }))(val.storedValuation(1, TOK, BLOCK, { stale: true })!),
    { rules: 1, current: false },
    'unless asked for (to say the stored value predates the price sources)',
  );
  const RULES = val.VALUE_RULES;
  put.run(TOK, BLOCK, '[]', now, TS, RULES, ''); // computed while no price source was registered
  assert.equal(val.uncachedCount(1, [TOK], BLOCK), 1, 'computed without "src", which is registered now');
  put.run(TOK, BLOCK, '[]', now, TS, RULES, 'other,src');
  assert.equal(val.uncachedCount(1, [TOK], BLOCK), 0, 'computed with every source registered now (and more)');
  put.run(TOK, BLOCK, '[]', now, TS, 2, 'other,src');
  assert.equal(val.uncachedCount(1, [TOK], BLOCK), 1, 'rules 2 (a read the RPC dropped could be cached as a zero) is valued again');
  put.run(TOK, BLOCK, '[]', now, TS, RULES, null);
  assert.equal(val.uncachedCount(1, [TOK], BLOCK), 0, 'price sources not recorded (written outside the core): taken as they are');
  put.run(TOK, BLOCK, '[]', now, TS, null, null);
  assert.equal(val.uncachedCount(1, [TOK], BLOCK), 0, 'neither rules nor price sources recorded (written outside the core): taken as they are');
  assert.equal(val.storedValuation(1, TOK, BLOCK)?.rules, RULES, 'and shown as current');
  put.run(TOK, BLOCK, '[]', now, TS, 1, null);
  const v = await val.valueChain(1, [TOK], BLOCK);
  assert.equal(v.values.get(TOK)?.tokenUsd, 300_000, 'the stale row was valued again with the source');
  assert.deepEqual(val.storedValuation(1, TOK, BLOCK)?.current, true);
});

test('prune-caches deletes what nothing reads again and keeps the rest', () => {
  const now = 2_000_000_000;
  const day = 86_400;
  const put = d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts, rules) VALUES (1, ?, ?, 1, 0, ?, ?, ?, ?)');
  const A = `0x${'a'.repeat(40)}`;
  const B = `0x${'b'.repeat(40)}`;
  const RULES = val.VALUE_RULES;
  put.run(A, 100, '[]', now - 30 * day, now - 30 * day - 60, RULES); // an old 'latest' block, and A has a newer one: pruned
  put.run(A, 200, '[]', now - 1 * day, now - 1 * day - 60, RULES); // A's newest: kept
  put.run(B, 100, '[]', now - 30 * day, now - 30 * day - 60, RULES); // B's only (newest) valuation: kept for the drawer
  put.run(B, 50, '[]', now - 30 * day, now - 900 * day, RULES); // a historical block (valued long after it): kept
  put.run(B, 60, '[]', now - 30 * day, now - 900 * day, 1); // older rules, a month ago: pruned
  put.run(B, 70, '[]', now - 30 * day, now - 900 * day, null); // rules not recorded (written outside the core): kept
  const extra = d.prepare("INSERT INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (1, ?, ?, 'x', '[]', ?)");
  extra.run(A, 100, now - 30 * day); // its valuation goes: pruned
  extra.run(B, 50, now - 30 * day); // kept with its valuation
  db.kvSet('price:1:now:1:0x0000000000000000000000000000000000000001', { price: 1 });
  d.prepare("UPDATE kv SET updated_at = ? WHERE k = 'price:1:now:1:0x0000000000000000000000000000000000000001'").run(now - 2 * day);
  db.kvSet(`price:1:hist:${TS}:0x0000000000000000000000000000000000000001`, { price: 1 });
  const reads = d.prepare("INSERT INTO valuation_reads(chain_id, address, block, block_ts, reads, computed_at) VALUES (1, ?, ?, ?, '{}', ?)");
  reads.run(A, 300, now - 30 * day, now - 30 * day); // reads of an incomplete value a month ago: pruned
  reads.run(B, 300, now - 60, now - 60); // a minute ago: kept for the next pass at that block
  const r = val.pruneValuationCaches({ now });
  assert.deepEqual(r, { valuations: 2, extras: 1, prices: 1, reads: 1 });
  assert.deepEqual((d.prepare('SELECT address FROM valuation_reads').all() as { address: string }[]).map((x) => x.address), [B]);
  d.exec('DELETE FROM valuation_reads');
  assert.deepEqual(
    (d.prepare('SELECT address, block FROM valuations ORDER BY address, block').all() as { address: string; block: number }[]).map((x) => [x.address.slice(0, 4), x.block]),
    [
      ['0xaa', 200],
      ['0xbb', 50],
      ['0xbb', 70],
      ['0xbb', 100],
    ],
  );
  assert.ok(db.kvGet(`price:1:hist:${TS}:0x0000000000000000000000000000000000000001`), 'historical prices stay cached');
});

test('a value computed while a price source answers (a source valuing through the core) is never cached', async () => {
  mode = 'nested';
  await val.valueChain(1, [TOK], BLOCK);
  assert.equal(d.prepare('SELECT 1 FROM valuations WHERE address = ?').get(LP), undefined, 'LP was valued inside the source: DefiLlama prices only, not cached');
  mode = 'ok';
  await val.valueAt(1, [LP], BLOCK);
  assert.ok(d.prepare('SELECT 1 FROM valuations WHERE address = ?').get(LP), 'valued normally, it is cached');
});
