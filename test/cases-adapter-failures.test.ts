// cases: a valuation adapter that could not answer this time is a gap, never "the value without it". An HTTP 5xx from
// an adapter's source, or the Blockscout client's hourly background budget turning the holdings adapter away, leaves
// the targets it did not value as they were (nothing stored, no funds-moved flag) and the next revalue asks again. Only
// an adapter that cannot run on the chain at all, as configured (holdings on Base when the key's plan lacks it), is
// left out of the check, as before. The real core valuation, the valuation feature's holdings adapter and the core's
// Blockscout client; fetch is mocked throughout (no test reaches the network).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({
  features: 'cases,valuation',
  featuresDir,
  // A PRO key (Arbitrum and Base are reached through api.blockscout.com only) and an hourly background budget of one call.
  env: { BLOCKSCOUT_API_KEY: 'test-blockscout-key-cases-4b1d', BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR: '20' },
});
after(env.cleanup);
const { d } = await bootTest(env);

const model = await import('../src/features/cases/model.ts');
const reval = await import('../src/features/cases/revalue.ts');
const registry = await import('../src/core/registry.ts');
const bs = await import('../src/sources/blockscout.ts');
const { kvSet } = await import('../src/db/db.ts');
const { canonicalJson } = await import('../src/util/json.ts');

/* ------------------------------------------------------------------ fetch mock */

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
/** How the price feed behind the 'feed' adapter answers: $50,000 for every address, $0, or an outage (HTTP 503). */
let feed: 'up' | 'zero' | 'down' = 'up';
const requests: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  requests.push(`${u.host}${u.pathname}`);
  if (u.host === 'feed.test') return feed === 'down' ? new Response('<html>502 Bad Gateway</html>', { status: 503 }) : json({ usd: feed === 'zero' ? 0 : 50_000 });
  if (u.host === 'api.blockscout.com') {
    const chain = u.pathname.split('/')[1];
    // Blockscout's free plan does not include Base (since 1 Oct 2026); it answers the other chains.
    if (chain === '8453') return json({ error: 'Featured chain 8453 requires one of the following plans: Builder, Business, Pro' }, 402, { 'x-ratelimit-remaining': '4' });
    if (u.pathname.endsWith('/token-balances')) return json([], 200, { 'x-ratelimit-limit': '5', 'x-ratelimit-remaining': '4', 'x-ratelimit-reset': '500' });
    return json({ total_blocks: '1000' }, 200, { 'x-ratelimit-limit': '5', 'x-ratelimit-remaining': '4', 'x-ratelimit-reset': '500' });
  }
  throw new Error(`unexpected network call in test: ${u.host}`);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

/** An adapter whose source is a price feed over HTTP: a 5xx is a failure of this call, as for any adapter. */
registry.registerValuationAdapter({
  id: 'feed',
  value: async (chainId, addresses) => {
    const r = await fetch(`https://feed.test/v1/value?chain=${chainId}`);
    if (!r.ok) throw new Error(`feed.test answered HTTP ${r.status}`);
    const { usd } = (await r.json()) as { usd: number };
    return new Map(addresses.map((a) => [a, usd > 0 ? [{ symbol: 'FEED', amount: 1, usd }] : []]));
  },
});

/* ------------------------------------------------------------------ the index */

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const LIST_BLOCK = 17_802_130;
const AT = 19_500_000;
const AT2 = 19_500_100;
const nowSec = Math.floor(Date.now() / 1000);
let seq = 0;

/** A stored, settled commitment on one chain: every row's committed value is complete, so it is its value at open. */
function commit(chainId: number, rows: { address: string; totalUsd: number }[]) {
  const generatedAt = 1_795_000_000 + seq++;
  const blocks = { [String(chainId)]: LIST_BLOCK };
  const results = rows.map((r, i) => ({ rank: i + 1, chainId, name: `Row ${i + 1}`, heldUsd: r.totalUsd, tokenUsd: 0, securityContact: null, extras: {}, ...r }));
  const query = { label: `adapter failures ${seq}` };
  const canonical = canonicalJson({ version: 3, query, chains: [chainId], blocks, generatedAt, list: results.map((r) => [chainId, r.address, Math.round(r.totalUsd)]), partial: false });
  const listHash = sha(canonical);
  const id = listHash.slice(0, 16);
  const result = { query, chains: [chainId], blocks, block: LIST_BLOCK, generatedAt, results, commitment: { id, listHash, version: 3 }, warnings: [], partial: false, settled: true, unsettled: {} };
  d.prepare('INSERT OR REPLACE INTO commitments(id, created_at, query, block, count, total_usd, list_hash, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    generatedAt,
    JSON.stringify(query),
    LIST_BLOCK,
    results.length,
    0,
    listHash,
    JSON.stringify({ canonical, result }),
  );
  return id;
}

/**
 * The core's own valuation of `address` at `block` is cached ($0: no native coin, no major token), and every adapter
 * but the ones named in `ask` has answered "holds nothing" there, so a revalue asks only those.
 */
function ready(chainId: number, address: string, block: number, ask: string[]) {
  kvSet(`blockts:${chainId}:${block}`, 1_705_000_000 + (block - AT) * 12);
  d.prepare('INSERT OR REPLACE INTO valuations(chain_id, address, block, held_usd, token_usd, assets, computed_at, block_ts) VALUES (?, ?, ?, 0, 0, ?, ?, ?)').run(
    chainId,
    address,
    block,
    '[]',
    nowSec,
    1_705_000_000,
  );
  for (const a of registry.valuationAdapters())
    if (!ask.includes(a.id))
      d.prepare("INSERT OR REPLACE INTO valuation_extras(chain_id, address, block, adapter, assets, computed_at) VALUES (?, ?, ?, ?, '[]', ?)").run(chainId, address, block, a.id, nowSec);
}

const target = (caseId: string, chainId: number, address: string) => model.getTarget(caseId, chainId, address)!;
const lastRevalue = (caseId: string) => model.listLog(caseId, { order: 'desc', limit: 1 })[0];

test('the adapters the core asks here: the valuation feature registered holdings, the test its feed', () => {
  assert.deepEqual(
    registry.valuationAdapters().map((a) => a.id),
    ['curve', 'univ2', 'erc4626', 'holdings', 'feed'],
  );
});

test('a transient HTTP 5xx: the target its adapter valued at $50,000 is not stored at $0, and raises no flag; the next revalue asks again', async () => {
  const X = A(0xfeed1);
  const { case: c } = model.createCase({ title: 'feed outage', from: commit(1, [{ address: X, totalUsd: 50_000 }]) }, 'x');
  assert.equal(target(c.id, 1, X).value_open_usd, 50_000, 'what the feed valued it at when the list was made');
  ready(1, X, AT, ['feed']);

  feed = 'down';
  const r = await reval.revalueCase(c.id, AT);
  assert.ok(r.warnings.includes('Valuation adapter feed failed on Ethereum: feed.test answered HTTP 503; its addresses are valued again next time.'), r.warnings.join(' | '));
  assert.deepEqual([r.revalued, r.incomplete, r.flagged], [0, 1, 0]);
  assert.deepEqual([target(c.id, 1, X).value_latest_usd, target(c.id, 1, X).funds_moved_flag], [null, 0], 'left as it was: the core alone read $0, which is not its value');
  assert.equal(lastRevalue(c.id).body?.incomplete, 1);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM valuation_extras WHERE adapter = 'feed' AND address = ?").get(X)?.n, 0, 'the failure is not cached as "holds nothing"');

  // The feed is back: the same block is valued again, completely this time.
  feed = 'up';
  const again = await reval.revalueCase(c.id, AT);
  assert.deepEqual([again.revalued, again.incomplete, again.flagged], [1, 0, 0]);
  assert.deepEqual([target(c.id, 1, X).value_latest_usd, target(c.id, 1, X).funds_moved_flag], [50_000, 0]);

  // A real fall, measured completely, is still flagged.
  ready(1, X, AT2, ['feed']);
  feed = 'zero';
  const fell = await reval.revalueCase(c.id, AT2);
  assert.deepEqual([fell.revalued, fell.incomplete, fell.flagged], [1, 0, 1]);
  assert.deepEqual([target(c.id, 1, X).value_latest_usd, target(c.id, 1, X).funds_moved_flag], [0, 1]);
  feed = 'up';
});

test('a budget refusal: holdings turned away by the hourly background budget (a failure of this call, not "cannot run here") leaves the target as it was', async () => {
  bs.resetBlockscoutState();
  const Y = A(0xa4b1);
  const { case: c } = model.createCase({ title: 'budget spent', from: commit(42161, [{ address: Y, totalUsd: 50_000 }]) }, 'x');
  ready(42161, Y, AT, ['holdings']);
  // Another background lookup spent the hour's budget (BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR=20: one call).
  await bs.blockscoutGet(42161, '/api/v2/stats', { priority: 'background' });
  const route = bs.blockscoutRoute(42161, 'background');
  assert.deepEqual([route.available, route.kind, route.lasting], [false, 'credits', false], 'out for now, not for good');
  assert.equal(bs.blockscoutRoute(42161, 'interactive').available, true, 'a person would still be served');

  requests.length = 0;
  const r = await reval.revalueCase(c.id, AT); // a job: background priority
  const w = r.warnings.find((x) => x.startsWith('Valuation adapter holdings'));
  assert.match(w ?? '', /^Valuation adapter holdings failed on Arbitrum One: the other tokens held on Arbitrum One cannot be looked up right now: Background work spent its hourly Blockscout API budget .*; its addresses are valued again next time\.$/);
  assert.deepEqual([r.revalued, r.incomplete, r.flagged], [0, 1, 0]);
  assert.deepEqual([target(c.id, 42161, Y).value_latest_usd, target(c.id, 42161, Y).funds_moved_flag], [null, 0], 'not stored at $0, not flagged');
  assert.deepEqual(requests, [], 'nothing was asked of Blockscout');

  // The hour is over: holdings looks the target up again (it holds nothing now), and the complete value is stored.
  bs.resetBlockscoutState();
  const next = await reval.revalueCase(c.id, AT);
  assert.ok(requests.some((x) => x === `api.blockscout.com/42161/api/v2/addresses/${Y}/token-balances`), requests.join(' '));
  assert.ok(!next.warnings.some((x) => x.startsWith('Valuation adapter holdings')), next.warnings.join(' | '));
  assert.deepEqual([next.revalued, next.incomplete], [1, 0]);
  assert.deepEqual([target(c.id, 42161, Y).value_latest_usd, target(c.id, 42161, Y).funds_moved_flag], [0, 1], 'measured completely: a fall it flags');
});

test('a chain holdings can never serve as configured (the key\'s plan lacks Base) is left out, as before: the value is the rest, stored and flagged', async () => {
  bs.resetBlockscoutState();
  const Z = A(0xba5e);
  const { case: c } = model.createCase({ title: 'no plan for Base', from: commit(8453, [{ address: Z, totalUsd: 50_000 }]) }, 'x');
  ready(8453, Z, AT, ['holdings']);
  const r = await reval.revalueCase(c.id, AT);
  assert.ok(
    r.warnings.some((x) =>
      x.startsWith(
        "Valuation adapter holdings cannot run on Base: the other tokens held on Base cannot be found: Blockscout's free plan no longer includes Base (since 1 Oct 2026; it needs Builder, Business or Pro)",
      ),
    ),
    r.warnings.join(' | '),
  );
  assert.equal(bs.blockscoutRoute(8453, 'interactive').lasting, true, 'the plan refusal holds for every priority');
  assert.deepEqual([r.revalued, r.incomplete, r.flagged], [1, 0, 1]);
  assert.deepEqual([target(c.id, 8453, Z).value_latest_usd, target(c.id, 8453, Z).funds_moved_flag], [0, 1]);

  // No key at all: no route to Base is configured, and holdings says so before any request.
  const { config } = await import('../src/config.ts');
  const key = config.blockscoutKey;
  config.blockscoutKey = undefined;
  try {
    bs.resetBlockscoutState();
    const r2 = bs.blockscoutRoute(8453, 'background');
    assert.deepEqual([r2.available, r2.configured, r2.lasting], [false, false, true]);
    d.prepare("DELETE FROM valuation_extras WHERE adapter = 'holdings' AND address = ?").run(Z);
    requests.length = 0;
    const again = await reval.revalueCase(c.id, AT);
    assert.ok(again.warnings.some((x) => /^Valuation adapter holdings cannot run on Base: the other tokens held on Base cannot be found: Blockscout for Base \(base\.blockscout\.com\) answers API clients with a bot challenge/.test(x)), again.warnings.join(' | '));
    assert.deepEqual([again.revalued, again.incomplete], [1, 0]);
    assert.deepEqual(requests, []);
  } finally {
    config.blockscoutKey = key;
  }
});
