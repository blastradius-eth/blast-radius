/**
 * watch: incremental discovery's sources. Where Blockscout cannot reach a chain (Base and Polygon on the free plan,
 * Arbitrum without a key), discovery lists Sourcify's keyless listing once per chain instead, within its page and daily
 * budgets; a Blockscout refusal (plan, key, challenge, credits) falls back to it the same run. Also: the Etherscan
 * budget never stops the listing (maxEtherscanCalls 0), a chain whose listing fails on every source raises one error
 * alert per failure streak, and a run that found nothing runs no watchlist. Network mocked: fetch (Sourcify, Blockscout)
 * and rpc(chain).batch/blockNumber; nothing leaves the process.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({
  features: 'watch',
  featuresDir,
  env: {
    BLAST_SOURCIFY: '',
    BLAST_SOURCIFY_URL: '',
    BLAST_SOURCIFY_RPS: '1000',
    BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY: '',
    BLAST_SOURCIFY_USER_AGENT: '',
    BLAST_SOURCIFY_CONTACT: '',
    BLAST_WATCH_SCHEDULER: '',
  },
});
after(env.cleanup);
const { d } = await bootTest(env);

const disc = await import('../src/features/watch/discovery.ts');
const sources = await import('../src/features/watch/sources.ts');
const store = await import('../src/features/watch/store.ts');
const lists = await import('../src/features/watch/lists.ts');
const run = await import('../src/features/watch/run.ts');
const bs = await import('../src/sources/blockscout.ts');
const sf = await import('../src/sources/sourcify.ts');
const { rpc } = await import('../src/sources/rpc.ts');

const BASE = 8453;
const addr = (prefix: string, i: number) => `0x${prefix}${String(i).padStart(40 - prefix.length, '0')}`;

for (const chain of [1, BASE]) {
  rpc(chain).blockNumber = async () => 30_000_000;
  rpc(chain).batch = async (reqs) => reqs.map(() => ({ error: { code: -1, message: 'not mocked' } }));
}

/** The Sourcify listing served for Base (newest first), and what each fetch asked for. */
let listing: { matchId: number; address: string }[] = [];
const asked: string[] = [];
/** How eth.blockscout.com answers: an empty listing, or a bot challenge. */
let blockscout: 'ok' | 'challenge' = 'ok';
const realFetch = globalThis.fetch;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  asked.push(`${u.host}${u.pathname}`);
  if (u.host === 'sourcify.dev') {
    const m = u.pathname.match(/^\/server\/v2\/contracts\/(\d+)$/);
    if (!m) throw new Error(`unexpected Sourcify path ${u.pathname}`);
    const after = u.searchParams.get('afterMatchId');
    const limit = Number(u.searchParams.get('limit') ?? 200);
    const page = listing.filter((e) => after === null || e.matchId < Number(after)).slice(0, limit);
    return json(200, {
      results: page.map((e) => ({ matchId: String(e.matchId), match: 'exact_match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', verifiedAt: '2026-11-26T08:25:00Z', chainId: m[1], address: e.address })),
    });
  }
  if (u.host === 'eth.blockscout.com') {
    if (blockscout === 'challenge') return new Response('<html><title>Just a moment...</title></html>', { status: 403, headers: { 'content-type': 'text/html' } });
    return json(200, { items: [], next_page_params: null });
  }
  throw new Error(`fetch ${u.host}${u.pathname}: not mocked`);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const discoveryAlerts = () => store.listAlerts({ kind: 'discovery' }, { limit: 50, offset: 0 }).alerts.map(store.alertJson);
const errorAlerts = () => store.listAlerts({ kind: 'error' }, { limit: 50, offset: 0 }).alerts.map(store.alertJson);

test('discoverySource: Blockscout where its background route reaches the chain; Sourcify where it cannot (Base without a key); nowhere when Sourcify is off', () => {
  assert.deepEqual(sources.discoverySource(1), { via: 'blockscout', reason: null });
  const base = sources.discoverySource(BASE);
  assert.equal(base.via, 'sourcify');
  assert.match(String(base.reason), /Base/);
  assert.equal(sources.effectiveEveryMin(BASE, 10), sources.SOURCIFY_MIN_EVERY_MIN, 'the Sourcify path runs at most every 30 minutes');
  assert.equal(sources.effectiveEveryMin(1, 10), 10);
  process.env.BLAST_SOURCIFY = 'off';
  sf.resetSourcifyState();
  try {
    const none = sources.discoverySource(BASE);
    assert.equal(none.via, null);
    assert.match(String(none.reason), /Sourcify is turned off/);
  } finally {
    delete process.env.BLAST_SOURCIFY;
    sf.resetSourcifyState();
  }
});

test('discovery on Base lists Sourcify once (no language filter), raises a discovery alert marked "sourcify", and never asks Blockscout', async () => {
  listing = Array.from({ length: 3 }, (_, i) => ({ matchId: 300 - i, address: addr('ba5e', i + 1) }));
  asked.length = 0;
  // A watchlist on Base (valued off: no RPC) runs after a discovery that found something, and only then.
  const w = lists.createList({ name: 'Base clones', query: { chains: [BASE], nameRegex: '^Nothing$', value: false } });
  const r = await disc.runDiscovery({ chainId: BASE, languages: ['vyper', 'solidity'], maxPages: 2, maxFactories: 0, maxFetch: 0, runWatches: true }, { inline: true });
  // A first walk reads to an empty page (a short page is not the end of the listing): 2 pages, within maxPages.
  assert.deepEqual(r.newest, [{ language: 'any', via: 'sourcify', pages: 2, added: 3, caughtUp: true }]);
  assert.deepEqual([r.source.via, r.newVerified, r.newAddresses, r.listingFailed, r.errors, r.stoppedBy], ['sourcify', 3, 3, false, [], null]);
  assert.deepEqual(
    asked.filter((x) => x.startsWith('sourcify.dev')),
    ['sourcify.dev/server/v2/contracts/8453', 'sourcify.dev/server/v2/contracts/8453'],
    'one walk for both languages',
  );
  assert.ok(!asked.some((x) => x.includes('blockscout')), 'Blockscout cannot reach Base: not asked');
  const alert = discoveryAlerts().find((a) => a.id === r.alertId)!;
  assert.deepEqual(
    (alert.details.items as { address: string; via: string }[]).map((x) => [x.address, x.via]),
    listing.map((e) => [e.address, 'sourcify']),
  );
  assert.deepEqual(alert.details.sources, ['sourcify']);
  assert.deepEqual(r.runs.map((x) => x.watchId), [w.id], 'something was found: the chain’s watchlists run');
  assert.equal((d.prepare('SELECT discovered_via FROM contracts WHERE chain_id = ? AND address = ?').get(BASE, listing[0].address) as { discovered_via: string }).discovered_via, 'sourcify watch-discover');

  // Nothing new since: no alert, and no watchlist run either.
  const again = await disc.runDiscovery({ chainId: BASE, maxPages: 2, maxFactories: 0, maxFetch: 0, runWatches: true }, { inline: true });
  assert.deepEqual([again.newVerified, again.alertId, again.runs], [0, null, []]);
  // Two new verifications: only they are new.
  listing = [{ matchId: 302, address: addr('ba5e', 9) }, { matchId: 301, address: addr('ba5e', 8) }, ...listing];
  const third = await disc.runDiscovery({ chainId: BASE, maxPages: 2, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
  assert.deepEqual([third.newVerified, third.newest[0].added], [2, 2]);
  lists.updateList(w.id, { enabled: false });
});

test('discovery on the Sourcify path stays within the daily listing budget: a spent budget is an error, and no page is asked', async () => {
  process.env.BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY = '1';
  sf.resetSourcifyState();
  try {
    assert.ok(sf.sourcifyListBlocked('newest'), 'the earlier runs used up a 1-page budget');
    asked.length = 0;
    const r = await disc.runDiscovery({ chainId: BASE, maxPages: 2, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
    assert.deepEqual([r.listingFailed, r.newVerified, asked.filter((x) => x.startsWith('sourcify.dev')).length], [true, 0, 0]);
    assert.match(r.errors[0], /newest \(Sourcify\): not asked/);
  } finally {
    delete process.env.BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY;
    sf.resetSourcifyState();
  }
});

test('a chain whose listing fails run after run raises one error alert for the streak (updated, not repeated); a listing that answers ends it', async () => {
  for (const a of errorAlerts()) d.prepare('DELETE FROM watch_alerts WHERE id = ?').run(a.id);
  store.updateDiscoveryState(BASE, { failStreak: 0, errorAlertId: null });
  process.env.BLAST_SOURCIFY = 'off';
  sf.resetSourcifyState();
  try {
    const r1 = await disc.runDiscovery({ chainId: BASE, maxPages: 1, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
    const r2 = await disc.runDiscovery({ chainId: BASE, maxPages: 1, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
    assert.deepEqual([r1.listingFailed, r2.listingFailed, r1.source.via], [true, true, null]);
    assert.equal(r1.errorAlertId, r2.errorAlertId);
    const errs = errorAlerts();
    assert.equal(errs.length, 1, 'one alert for the streak');
    assert.deepEqual([errs[0].chainId, errs[0].details.discovery, errs[0].details.failures], [BASE, true, 2]);
    assert.match(String(errs[0].details.message), /^Discovery on Base \(8453\) could not list new contracts: newest: nothing can list Base \(8453\): .*Sourcify is turned off/);
    assert.deepEqual(store.discoveryState()[String(BASE)].lastResult?.errors, r2.errors, 'the card reads them from the stored result');
  } finally {
    delete process.env.BLAST_SOURCIFY;
    sf.resetSourcifyState();
  }
  const ok = await disc.runDiscovery({ chainId: BASE, maxPages: 1, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
  assert.deepEqual([ok.listingFailed, ok.errorAlertId, store.discoveryState()[String(BASE)].failStreak], [false, null, 0]);
  const r3 = await (async () => {
    process.env.BLAST_SOURCIFY = 'off';
    sf.resetSourcifyState();
    try {
      return await disc.runDiscovery({ chainId: BASE, maxPages: 1, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
    } finally {
      delete process.env.BLAST_SOURCIFY;
      sf.resetSourcifyState();
    }
  })();
  assert.equal(errorAlerts().length, 2, 'a new streak, a new alert');
  assert.equal(errorAlerts()[0].id, r3.errorAlertId);
});

test('a Blockscout refusal (a bot challenge) falls back to Sourcify in the same run; the refusal is a note, not an error', async () => {
  // Ethereum's keyless instance challenges this time; Sourcify lists Ethereum.
  bs.resetBlockscoutState();
  blockscout = 'challenge';
  const ETH_LIST = [{ matchId: 900, address: addr('e7', 1) }];
  const savedListing = listing;
  try {
    // The mock serves the same listing for any chain id: the matchIds are Ethereum's here.
    listing = ETH_LIST;
    asked.length = 0;
    const r = await disc.runDiscovery({ chainId: 1, languages: ['vyper', 'solidity'], maxPages: 1, maxFactories: 0, maxFetch: 0, runWatches: false }, { inline: true });
    assert.deepEqual(r.newest, [{ language: 'any', via: 'sourcify', pages: 1, added: 1, caughtUp: true }]);
    assert.deepEqual([r.errors, r.listingFailed, r.newVerified], [[], false, 1]);
    assert.match(r.notes[0], /newest vyper \(Blockscout\): .*bot challenge/);
    assert.equal(asked.filter((x) => x.startsWith('eth.blockscout.com')).length, 1, 'one refusal is enough: solidity is not asked');
  } finally {
    blockscout = 'ok';
    listing = savedListing;
    bs.resetBlockscoutState();
  }
});

test('maxEtherscanCalls 0 means no factory scans and no fetch; the listing (no Etherscan calls) still runs and nothing reports a budget stop', async () => {
  seedContract(d, { chain: 1, address: addr('fac', 1), name: 'Factory', sources: 'S-F', code: 'H-F' });
  d.prepare('UPDATE contracts SET is_factory = 1 WHERE address = ?').run(addr('fac', 1));
  asked.length = 0;
  const t0 = Date.now();
  const r = await disc.runDiscovery({ chainId: 1, language: 'vyper', maxPages: 1, maxFactories: 5, maxFetch: 5, maxEtherscanCalls: 0, runWatches: false }, { inline: true });
  assert.deepEqual([r.stoppedBy, r.factoriesScanned, r.fetched, r.etherscanCalls, r.errors], [null, 0, 0, 0, []]);
  assert.deepEqual(r.newest.map((n) => [n.via, n.pages]), [['blockscout', 1]], 'the Blockscout listing ran');
  assert.match(r.notes.join(' '), /no Etherscan budget this run/);
  assert.ok(Date.now() - t0 < 5_000);
  assert.ok(asked.some((x) => x === 'eth.blockscout.com/api/v2/smart-contracts'));
});

test('the scheduler runs a chain on the Sourcify path at most every 30 minutes, whatever its everyMin', async () => {
  const jobs = await import('../src/core/jobs.ts');
  const tickDiscovery = () => ((run.tick() as { discovery?: { chainId: number; jobId: string }[] }).discovery ?? []).filter((x) => x.chainId === BASE);
  const all = store.getDiscoverySettings();
  store.saveDiscoverySettings({ chains: { ...all.chains, [String(BASE)]: { ...all.chains[String(BASE)], enabled: true, everyMin: 10 } } });
  try {
    const t = Math.floor(Date.now() / 1000);
    store.updateDiscoveryState(BASE, { lastRunAt: t - 15 * 60 });
    assert.deepEqual(tickDiscovery(), [], '15 minutes ago: not due on the Sourcify path (everyMin 10 is raised to 30)');
    store.updateDiscoveryState(BASE, { lastRunAt: t - 31 * 60 });
    const due = tickDiscovery();
    assert.equal(due.length, 1);
    for (const x of due) jobs.cancelJob(x.jobId);
  } finally {
    store.saveDiscoverySettings({ chains: { ...store.getDiscoverySettings().chains, [String(BASE)]: { ...store.getDiscoverySettings().chains[String(BASE)], enabled: false } } });
  }
});
