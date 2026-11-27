// cases: a revalue on the core's valuation counts the core's own gaps. A balance read the RPC did not answer (an
// eth_getBalance dropped even after the pool asked again) leaves the core's value of that address incomplete
// (ChainValuation.incomplete, 'read'): what was read, $0 here, not what the address holds. Such a value is not stored,
// raises no funds-moved flag, and a list row still without a value at open stays pending; the next revalue asks again.
// Its own process: it replaces the RPC pool's methods and fetch.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'cases', featuresDir });
after(env.cleanup);
const { d } = await bootTest(env);

const engine = await import('../src/query/engine.ts');
const model = await import('../src/features/cases/model.ts');
const reval = await import('../src/features/cases/revalue.ts');
const { rpc } = await import('../src/sources/rpc.ts');

const X = `0x${'1'.repeat(40)}`;
const Z = `0x${'3'.repeat(40)}`;
const E18 = 10n ** 18n;
const BLOCK = 13_000_000;
const TS = 1_628_000_000;

// The chain: every address holds 5 ETH at $2,000 ($10,000), but the RPC drops eth_getBalance for the addresses in
// `dropped` (no answer, as a rate-limited batch item stays after the pool asked again). Nothing else holds value.
const dropped = new Set<string>();
const pool = rpc(1);
const saved = { blockNumber: pool.blockNumber, block: pool.block, batch: pool.batch, fetch: globalThis.fetch };
pool.blockNumber = async () => BLOCK + 1_000;
pool.block = async (tag) => ({ number: tag === 'latest' ? BLOCK + 1_000 : (tag as number), timestamp: TS }) as never;
pool.batch = async (reqs) =>
  reqs.map((r) =>
    r.method !== 'eth_getBalance'
      ? { result: '0x' }
      : dropped.has(String(r.params[0]).toLowerCase())
        ? { error: { code: 429, message: 'Too Many Requests' } }
        : { result: `0x${(5n * E18).toString(16)}` },
  ) as never;
globalThis.fetch = (async (url: string | URL) => {
  const ids = decodeURIComponent(String(url).split('/').at(-1)!.split('?')[0]).split(',');
  const coins: Record<string, unknown> = {};
  for (const id of ids) if (id === 'coingecko:ethereum') coins[id] = { price: 2000, symbol: 'ETH', decimals: 18 };
  return new Response(JSON.stringify({ coins }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
after(() => {
  Object.assign(pool, { blockNumber: saved.blockNumber, block: saved.block, batch: saved.batch });
  globalThis.fetch = saved.fetch;
});

seedContract(d, { chain: 1, address: X, name: 'Ex', sources: 'src-x', code: 'code-x' });
seedContract(d, { chain: 1, address: Z, name: 'Zed', sources: 'src-z', code: 'code-z' });

test("a balance read the RPC did not answer is no value: not stored, no flag, and a row without a value at open stays pending", async () => {
  // The list: Z's balance read is dropped at the list's block, so the core marks Z incomplete and it has no value at open.
  dropped.add(Z);
  const res = await engine.runQuery({ chains: [1], nameRegex: '^(Ex|Zed)$', block: BLOCK });
  assert.deepEqual(res.unsettled, { '1': [Z] }, 'the core lists Z as incomplete');
  assert.equal(res.results.find((r) => r.address === Z)?.valueIncomplete, 'read');
  const created = model.createCase({ title: 'core gaps', from: res.commitment!.id }, 'x');
  const c = created.case;
  const t = (a: string) => model.getTarget(c.id, 1, a)!;
  assert.deepEqual([t(X).value_open_usd, t(X).value_open_block], [10_000, BLOCK]);
  assert.deepEqual([t(Z).value_open_usd, t(Z).value_open_block], [null, BLOCK], 'no value at open, the list block kept');

  // Revalue 1: X answers ($10,000, no flag). Z's read is still dropped, now and at the list's block: no value stored,
  // and its value at open stays pending (a $0 there would have been taken for its value at open).
  const r1 = await reval.revalueCase(c.id, BLOCK + 50);
  assert.deepEqual([t(X).value_latest_usd, t(X).value_latest_block, t(X).funds_moved_flag], [10_000, BLOCK + 50, 0]);
  assert.deepEqual([t(Z).value_latest_usd, t(Z).value_open_usd, t(Z).value_open_block, t(Z).funds_moved_flag], [null, null, BLOCK, 0], 'Z: nothing stored');
  assert.deepEqual([r1.revalued, r1.incomplete, r1.openPending, r1.openFilled, r1.flagged], [1, 1, 1, 0, 0]);
  assert.match(r1.warnings.join(' '), /Balance or supply reads got no answer for 1 of \d+ contract\(s\) on Ethereum/);

  // Revalue 2: X's balance read is dropped too. Its $0 is what was read, not a fall of the funds: no flag, and its
  // latest value stays the one revalue 1 stored.
  dropped.add(X);
  const r2 = await reval.revalueCase(c.id, BLOCK + 60);
  assert.deepEqual([t(X).value_latest_usd, t(X).value_latest_block, t(X).funds_moved_flag], [10_000, BLOCK + 50, 0], 'X: unchanged, not flagged');
  assert.deepEqual([t(Z).value_open_usd, t(Z).value_latest_usd], [null, null], 'Z: still pending');
  assert.deepEqual([r2.revalued, r2.incomplete, r2.openPending, r2.flagged, r2.newlyFlagged], [0, 2, 1, 0, 0]);
  const entry = model.listLog(c.id, { order: 'desc', limit: 1 })[0];
  assert.deepEqual([entry.kind, entry.body?.incomplete, entry.body?.openPending, entry.body?.fundsMovedCandidates], ['revalue', 2, 1, 0]);

  // Revalue 3: the RPC answers again. Both are asked again: Z's value at the list's block becomes its value at open.
  dropped.clear();
  const r3 = await reval.revalueCase(c.id, BLOCK + 70);
  assert.deepEqual([t(X).value_latest_usd, t(X).value_latest_block], [10_000, BLOCK + 70]);
  assert.deepEqual([t(Z).value_open_usd, t(Z).value_open_block, t(Z).value_latest_usd, t(Z).funds_moved_flag], [10_000, BLOCK, 10_000, 0]);
  assert.deepEqual([r3.revalued, r3.incomplete, r3.openPending, r3.openFilled, r3.flagged], [2, 0, 0, 1, 0]);
});
