import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bootTest, prepareEnv } from './helpers.ts';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const headerHash = (chain: number, block: number) => `0x${(BigInt(chain) * 1_000_000n + BigInt(block)).toString(16).padStart(64, '0')}`;
const hex = (n: number) => `0x${n.toString(16)}`;
const seed = address(1), match = address(2), changed = address(3), unresolved = address(4);
const originalImpl = address(5), fixedImpl = address(6), outsideInventory = address(7);
const code = '0x60003560e01c806318160ddd14601457600080fd5b600160005260206000f3';
const patched = code.replace('5b6001', '5b6002');
const proxyShell = '0x60006000f4'; // Identical shell, different implementations selected by storage.
const reader = 'incident-test-reader-token-012345';
const admin = 'incident-test-admin-token-0123456';

const env = prepareEnv({
  features: 'incident,bytecode,valuation',
  featuresDir: fileURLToPath(new URL('../src/features', import.meta.url)),
  env: {
    BLAST_INCIDENT_INVENTORY: JSON.stringify([
      { chainId: 8453, address: match }, { chainId: 8453, address: changed },
      { chainId: 42161, address: unresolved }, { chainId: 137, address: address(8) },
    ]),
  },
});
const { loaded, db, d } = await bootTest(env);
const { EIP1967_IMPL_SLOT } = await import('../src/analyze/bytecode.ts');
const { rpc } = await import('../src/sources/rpc.ts');
const { startServer } = await import('../src/server/server.ts');
const inspected: { chainId: number; account: string; tag: string }[] = [];
let archived = true;
let reorganizeBase = false;
let baseBlockChecks = 0;
for (const chainId of [1, 42161, 10, 8453, 137]) {
  const pool = rpc(chainId);
  pool.call = async <T>(method: string, params: unknown[]): Promise<T> => {
    assert.equal(method, 'eth_getBlockByNumber');
    const tag = params?.[0];
    if (chainId === 137) throw new Error('test provider unavailable');
    if (tag === hex(100) && !archived) throw new Error('test archive unavailable');
    const block = tag === 'latest' ? 200 + chainId : Number(tag);
    const changedHash = chainId === 8453 && reorganizeBase && tag !== 'latest' && ++baseBlockChecks >= 2;
    return { number: hex(block), hash: headerHash(chainId, block + Number(changedHash)), timestamp: hex(1_700_000_000) } as T;
  };
  pool.batch = async (reqs) => reqs.map((req) => {
    if (req.method === 'eth_getCode') {
      const [account, tag] = req.params as [string, string];
      inspected.push({ chainId, account, tag });
      if (account === unresolved) return { error: { code: -32000, message: 'test state unavailable' } };
      if (account === seed || account === match || account === changed) return { result: proxyShell };
      if (account === originalImpl || account === outsideInventory) return { result: code };
      if (account === fixedImpl) return { result: patched };
      return { result: '0x' };
    }
    if (req.method === 'eth_getStorageAt') {
      const [account, slot, tag] = req.params as [string, string, string];
      const implementation = account === match || (account === seed && tag === hex(100)) ? originalImpl : fixedImpl;
      return { result: `0x${(slot === EIP1967_IMPL_SLOT ? implementation.slice(2) : '').padStart(64, '0')}` };
    }
    if (req.method === 'eth_getBalance') return { result: '0x0' };
    assert.equal(req.method, 'eth_call');
    return { error: { code: 3, message: 'execution reverted' } };
  });
  pool.block = async (block) => ({ number: Number(block), timestamp: 1_700_000_000 });
}
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  assert.match(url, /^http:\/\/127\.0\.0\.1:/, 'the HTTP test must stay offline');
  return originalFetch(input, init);
};
const server = await startServer({ port: 0, host: '127.0.0.1', apiToken: reader, adminToken: admin });
after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  globalThis.fetch = originalFetch;
  db.closeDb();
  env.cleanup();
});
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/incident`;

async function request(path: string, token = admin, method = 'GET', body?: unknown) {
  const res = await fetch(base + path, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() as any };
}

async function finishedReview(path: string) {
  let result = (await request(path)).data;
  for (let tries = 0; !['done', 'failed', 'cancelled'].includes(result.status) && tries < 200; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    result = (await request(path)).data;
  }
  assert.equal(result.status, 'done', JSON.stringify(result));
  return result;
}

test('private incident review pins historical code, checks only approved candidates and keeps their assessments', async () => {
  assert.ok(loaded.some((feature) => feature.name === 'incident' && feature.ok));
  const config = await request('/config');
  assert.equal(config.data.chains.length, 5);
  assert.equal(config.data.enabled, true);
  const readerConfig = await request('/config', reader);
  assert.equal(readerConfig.data.canReview, false);
  assert.equal(readerConfig.data.chains.every((chain: { inventoryCount: number }) => chain.inventoryCount === 0), true);

  const path = `/code?chainId=1&address=${seed}`;
  const historical = await request(path + '&block=100', reader);
  assert.equal(historical.status, 200);
  assert.equal(historical.data.snapshot.proxy.implementation, originalImpl);
  assert.equal(historical.data.snapshot.statePosition, 'end-of-block');
  const recent = await request(path);
  assert.equal(recent.data.snapshot.proxy.implementation, fixedImpl);
  assert.notEqual(historical.data.code.codeHash, recent.data.code.codeHash);
  const fn = historical.data.decompiled.functions.find((item: { selector: string }) => item.selector === '0x18160ddd');
  assert.ok(fn, 'the local decompiler recovered the selected function');
  assert.equal((d.prepare('SELECT count(*) AS n FROM contracts').get() as { n: number }).n, 0,
    'the standalone viewer accepts unindexed addresses without rewriting the index');

  const params = {
    seed: { chainId: 1, address: seed, block: '100', blockHash: headerHash(1, 100),
      codeHash: historical.data.code.codeHash, functionEntry: fn.entry, evidence: 'Reviewed fixture incident code' },
    chainIds: [1, 42161, 10, 8453, 137], candidates: [{ chainId: 8453, address: outsideInventory }],
  };
  assert.equal((await request('/reviews', reader, 'POST', params)).status, 403);
  assert.equal((await request('/reviews', admin, 'POST', {
    ...params, seed: { ...params.seed, evidence: '' },
  })).status, 400);
  assert.equal((await request('/reviews', admin, 'POST', {
    ...params, seed: { ...params.seed, codeHash: recent.data.code.codeHash },
  })).status, 409);
  const launched = await request('/reviews', admin, 'POST', params);
  assert.equal(launched.status, 202, JSON.stringify(launched.data));
  const review = `/reviews/${launched.data.id}`;
  assert.equal((await request(review, reader)).status, 403);
  const result = await finishedReview(review);
  assert.equal(result.phase, 'complete');
  assert.equal(result.matches.length, 1);
  const [hit] = result.matches;
  assert.equal(hit.address, match);
  assert.equal(hit.implementation, originalImpl);
  assert.equal(hit.block, String(200 + 8453));
  assert.equal(hit.blockHash, headerHash(8453, 200 + 8453));
  assert.equal(hit.review.status, 'needs-review');
  assert.equal(hit.exposureStatus, 'ready');
  assert.deepEqual(Object.keys(hit.exposure.categories).sort(), ['associatedPools', 'heldLp', 'matchedPool']);
  assert.equal(result.chains.find((chain: { chainId: number }) => chain.chainId === 42161).status, 'partial');
  assert.equal(result.chains.find((chain: { chainId: number }) => chain.chainId === 137).status, 'unavailable');
  assert.ok(inspected.every((x) => x.account !== outsideInventory));

  const decision = { status: 'not-applicable', note: 'Fixture review decision' };
  const annotate = `${review}/matches/8453/${match}`;
  assert.equal((await request(annotate, reader, 'PATCH', decision)).status, 403);
  assert.deepEqual((await request(annotate, admin, 'PATCH', decision)).data.review, decision);
  assert.deepEqual((await request(review)).data.matches[0].review, decision);

  archived = false;
  const saved = await request(review + '/code?format=disassembly');
  assert.equal(saved.status, 200);
  assert.equal(saved.data.code.codeHash, historical.data.code.codeHash);
  assert.ok(saved.data.text.length);

  archived = true;
  reorganizeBase = true;
  const rerun = await request('/reviews', admin, 'POST', { ...params, chainIds: [8453] });
  assert.equal(rerun.status, 202, JSON.stringify(rerun.data));
  const afterReorg = await finishedReview(`/reviews/${rerun.data.id}`);
  assert.equal(afterReorg.matches.length, 0, 'a block change during valuation invalidates the previously reported match');
  assert.equal(afterReorg.chains[0].status, 'unavailable');
  assert.equal(afterReorg.chains[0].unresolved, 2);
});

test('managed inventory saves all five chains privately, persists normalization, validates limits and lets saved empty override the environment', async () => {
  const fallback = process.env.BLAST_INCIDENT_INVENTORY;
  const initial = await request('/inventory');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.source, 'environment');
  assert.equal(initial.data.entries.length, 4);
  assert.equal(initial.data.maxDeployments, 100);
  assert.equal(initial.data.maxHeldTokens, 24);
  assert.equal((await request('/inventory', reader)).status, 403);
  assert.equal((await request('/inventory', reader, 'PUT', { entries: [] })).status, 403);
  assert.equal('inventorySource' in (await request('/config', reader)).data, false);

  const mixed = `0x${'0'.repeat(36)}AbCd`;
  const held = `0x${'0'.repeat(36)}EfAb`;
  const entries = [1, 42161, 10, 8453, 137].map((chainId) => ({ chainId, address: mixed, heldTokens: [held, held.toLowerCase()] }));
  const normalized = entries.map((entry) => ({ ...entry, address: mixed.toLowerCase(), heldTokens: [held.toLowerCase()] }));
  const saved = await request('/inventory', admin, 'PUT', { entries });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.entries, normalized);
  assert.equal(saved.data.source, 'saved');
  assert.deepEqual((await request('/inventory')).data.entries, normalized);
  const config = await request('/config');
  assert.equal(config.data.inventorySource, 'saved');
  assert.equal(config.data.enabled, true);
  assert.ok(config.data.chains.every((chain: { inventoryCount: number }) => chain.inventoryCount === 1));

  // The saved row, rather than a process-only cache, survives closing and reopening this disposable database.
  db.closeDb();
  db.openDb(env.dbFile);
  assert.deepEqual((await request('/inventory')).data.entries, normalized);

  const secretText = 'private-invalid-inventory-value';
  const invalid = [
    undefined, null, {}, [null], [{ chainId: '1', address: mixed }],
    [{ chainId: 31337, address: mixed }], [{ chainId: 1, address: secretText }],
    [{ chainId: 1, address: mixed, heldTokens: 'invalid' }],
    [{ chainId: 1, address: mixed, heldTokens: Array.from({ length: 25 }, (_, i) => address(100 + i)) }],
    [{ chainId: 1, address: mixed }, { chainId: 1, address: mixed.toLowerCase() }],
    Array.from({ length: 101 }, (_, i) => ({ chainId: 1, address: address(100 + i) })),
  ];
  for (const value of invalid) {
    const response = await request('/inventory', admin, 'PUT', { entries: value });
    assert.equal(response.status, 400, JSON.stringify(response.data));
    assert.equal(JSON.stringify(response.data).includes(secretText), false, 'validation errors never echo submitted values');
  }
  assert.deepEqual((await request('/inventory')).data.entries, normalized, 'rejected writes preserve the saved inventory');

  try {
    assert.equal((await request('/inventory', admin, 'PUT', { entries: [] })).status, 200);
    process.env.BLAST_INCIDENT_INVENTORY = 'invalid environment JSON';
    const empty = await request('/inventory');
    assert.deepEqual(empty.data.entries, []);
    assert.equal(empty.data.source, 'saved', 'even an empty save overrides the legacy environment');
    const emptyConfig = await request('/config');
    assert.equal(emptyConfig.data.enabled, false);
    assert.equal(emptyConfig.data.inventorySource, 'saved');
    assert.ok(emptyConfig.data.chains.every((chain: { inventoryCount: number }) => chain.inventoryCount === 0));

    // No saved row means the legacy environment is used; an absent environment is explicitly empty.
    db.openDb().prepare('DELETE FROM incident_inventory').run();
    process.env.BLAST_INCIDENT_INVENTORY = fallback;
    assert.equal((await request('/inventory')).data.source, 'environment');
    process.env.BLAST_INCIDENT_INVENTORY = '';
    const absent = await request('/inventory');
    assert.equal(absent.data.source, 'empty');
    assert.deepEqual(absent.data.entries, []);
  } finally {
    if (fallback === undefined) delete process.env.BLAST_INCIDENT_INVENTORY;
    else process.env.BLAST_INCIDENT_INVENTORY = fallback;
  }
});

test('a review freezes the saved inventory and does not accept replacement candidates from the client', async () => {
  archived = true;
  reorganizeBase = false;
  const savedEntry = { chainId: 8453, address: match, heldTokens: [address(90)], marketQuoteTokens: [address(91)] };
  assert.equal((await request('/inventory', admin, 'PUT', { entries: [savedEntry] })).status, 200);
  const historical = (await request(`/code?chainId=1&address=${seed}&block=100`)).data;
  const fn = historical.decompiled.functions.find((item: { selector: string }) => item.selector === '0x18160ddd');
  const params = {
    seed: { chainId: 1, address: seed, block: '100', blockHash: headerHash(1, 100),
      codeHash: historical.code.codeHash, functionEntry: fn.entry, evidence: 'Saved inventory snapshot fixture' },
    chainIds: [8453], candidates: [{ chainId: 8453, address: outsideInventory }],
  };
  const launched = await request('/reviews', admin, 'POST', params);
  assert.equal(launched.status, 202, JSON.stringify(launched.data));
  assert.equal((await request('/inventory', admin, 'PUT', { entries: [] })).status, 200);
  const { storedReview } = await import('../src/features/incident/store.ts');
  assert.deepEqual(storedReview(launched.data.id)?.inventory, [savedEntry]);
  const result = await finishedReview(`/reviews/${launched.data.id}`);
  assert.deepEqual(result.matches.map((item: { address: string }) => item.address), [match]);
  assert.deepEqual(result.matches[0].exposure?.coverage.marketQuoteTokens, [address(91)]);
  assert.ok(result.matches[0].exposure.coverage.quoteTokens.includes(address(91)));
  assert.ok(inspected.every((x) => x.account !== outsideInventory));
  const next = await request('/reviews', admin, 'POST', params);
  assert.equal(next.status, 409);
  assert.match(next.data.error, /inventory/);
});

test('a token-free loopback instance can edit its managed inventory locally', async () => {
  const local = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
  try {
    const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}/api/incident/inventory`;
    const response = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entries: [{ chainId: 10, address: address(100) }] }) });
    assert.equal(response.status, 200);
    const loaded = await (await fetch(url)).json() as { source: string; entries: unknown[] };
    assert.equal(loaded.source, 'saved');
    assert.deepEqual(loaded.entries, [{ chainId: 10, address: address(100), heldTokens: [] }]);
  } finally {
    await new Promise<void>((resolve, reject) => local.close((error) => error ? reject(error) : resolve()));
  }
});
