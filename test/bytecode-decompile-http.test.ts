/**
 * The bytecode feature's code view: GET /api/bytecode/<chain>/<address>/disasm and /decompile, the decompiler's worker
 * (killed at the time limit: stub decompilers that sleep, busy-loop, return a partial result at their deadline, throw,
 * or run out of memory), the cache (hits, names that change, results cut short by the clock, the size cap), the names
 * the decompiler gets (local, and the opt-in remote lookup, mocked), which engine printed the evm view (a stand-in for
 * wjmelements/evm, test/fixtures/evm-native/fake-evm.js) and the port's 503 and 500 after it, the OpenAPI entries, the
 * CLI in a child process (terminal-safe output) and the browser module (its pure helpers under Node, the engine hint
 * from mocked answers, and static checks of its escaping). No network: fetch is mocked, the child only reads.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
// The code view's settings are cleared, so a value in the developer's .env cannot change what these tests see; the
// stand-in for wjmelements/evm (a node script, slow to start on a loaded machine) gets 30 s per run, as in
// evm-native.test.ts.
const env = prepareEnv({
  features: 'bytecode,ops',
  featuresDir,
  env: {
    BLAST_DECOMPILE_TIMEOUT_MS: '',
    BLAST_DECOMPILE_MEMORY_MB: '',
    BLAST_DECOMPILE_CONCURRENCY: '',
    BLAST_DECOMPILE_CACHE_MB: '',
    BLAST_SIGNATURE_DB: '',
    BLAST_EVM_BIN: '',
    BLAST_EVM_TIMEOUT_MS: '30000',
  },
});
after(env.cleanup);
const { d } = await bootTest(env);

const { startServer } = await import('../src/server/server.ts');
const reg = await import('../src/core/registry.ts');
const store = await import('../src/features/bytecode/store.ts');
const run = await import('../src/features/bytecode/decompile-run.ts');
const disasm = await import('../src/features/bytecode/disasm.ts');
const { resetSignatureBackoff } = await import('../src/features/bytecode/signatures.ts');
const openapi = await import('../src/features/ops/openapi.ts');

/* ------------------------------------------------------------------ fixtures */

const sha = (hex: string) => crypto.createHash('sha256').update(Buffer.from(hex.slice(2), 'hex')).digest('hex');
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const keccakHex = async (s: string) => (await import('viem')).keccak256((await import('viem')).stringToBytes(s));
const TRANSFER_TOPIC = await keccakHex('Transfer(address,address,uint256)');
const ODD_EVENT = 'Rugged(address,uint256)';
const ODD_TOPIC = await keccakHex(ODD_EVENT);
// selectors no dictionary knows: one with a real signature (looked up later), one whose cached name is a lie
const UNKNOWN_SIG = 'blastRadiusTestOnly(uint256)';
const UNKNOWN_SEL = (await import('viem')).toFunctionSelector(UNKNOWN_SIG).slice(2);
const LIAR_SEL = '0badc0de';
const count = (sql: string, ...args: (string | number)[]) => (d.prepare(sql).get(...args) as { n: number }).n;

/**
 * A Vyper 0.3-style dispatcher (PUSH4 sel DUP2 XOR PUSH2 dest JUMPI) for `sels`, then live constants the decompiler
 * gets names for: a call selector (approve, PUSH4) and two event topics (PUSH32), then a body and STOP.
 */
function code(sels: string[], seed: number): string {
  const disp = sels.map((s) => `63${s}811861000057`).join('');
  const consts = `63095ea7b350` + `7f${TRANSFER_TOPIC.slice(2)}50` + `7f${ODD_TOPIC.slice(2)}50`;
  const body = Array.from({ length: 300 }, (_, i) => ['01', '02', '03', '16', '17', '80', '90', '50'][(i * 7 + seed) % 8]).join('');
  return `0x5f3560e01c${disp}${consts}6001600201${body}00`;
}
// a real Vyper 0.2 contract (434 bytes, 6 functions), for the real decompiler and disassembler end to end
const REAL =
  '0x600436101561000d576101ac565b600035601c52600051341561002157600080fd5b63f217dfa78114156100dd576104206044356004016101403761040060443560040135111561004f57600080fd5b600154610580526020610640604463095ea7b36105a052610580516105c0526024356105e0526105bc60006000545af161008857600080fd5b601f3d1161009557600080fd5b60005061064050610580513b6100aa57600080fd5b60006000604463bcf64e056105a0526024356105c0526004356105e0526105bc6000610580515af16100db57600080fd5b005b6370a1ee1f81141561014a576104206044356004016101403761040060443560040135111561010b57600080fd5b6002543b61011857600080fd5b60006000604463bcf64e05610580526024356105a0526004356105c05261059c60006002545af161014857600080fd5b005b63d775b5f28114156101625760043560005260206000f35b636efe832b81141561017a5760005460005260206000f35b6376b145728114156101925760015460005260206000f35b639e3b9fd58114156101aa5760025460005260206000f35b505b60006000fd';

const A = addr(0xa1); // verified, analyzed
const B = addr(0xb2); // unverified, analyzed (other code)
const R = addr(0xc3); // the real contract
const N = addr(0xd4); // indexed, code not analyzed
const G = addr(0xe5); // indexed, self-destructed (a settled nocode check)
const BIG = addr(0xf6); // stored code over the EIP-170 limit
const CODES: Record<string, string> = {
  [A]: code(['a9059cbb', '18160ddd', UNKNOWN_SEL, LIAR_SEL], 1),
  [B]: code(['70a08231', 'dd62ed3e'], 2),
  [R]: REAL,
};
for (const [a, c] of Object.entries(CODES)) {
  seedContract(d, { chain: 1, address: a, name: a === B ? '' : `C${a.slice(-2)}`, verified: a === B ? 0 : 1, status: a === B ? 'unverified' : 'fetched', code: sha(c) });
  store.analyzeFetched(1, a, c, sha(c));
}
seedContract(d, { chain: 1, address: N, name: 'NotYet', code: sha(code(['a9059cbb'], 9)) });
seedContract(d, { chain: 1, address: G, name: 'Gone', code: sha(CODES[A]) });
store.linkAddress(1, G, { codeHash: null, row: null, status: 'nocode', source: 'backfill', block: 99 });
// 30,000 bytes: stored the way an analysis would store it, larger than any runtime code may be
const bigCode = `0x${'5b'.repeat(30_000)}`;
seedContract(d, { chain: 1, address: BIG, name: 'Big', code: sha(bigCode) });
store.analyzeFetched(1, BIG, bigCode, sha(bigCode));
// a tiny code that test/fixtures/evm-native/fake-evm.js (a stand-in for wjmelements/evm) prints: ADD(2,1)
const T = addr(0x7e);
const TINY = '0x6001600201';
seedContract(d, { chain: 1, address: T, name: 'Tiny', verified: 1, status: 'fetched', code: sha(TINY) });
store.analyzeFetched(1, T, TINY, sha(TINY));

/* ------------------------------------------------------------------ stub decompilers (file: modules the worker loads) */

const stubDir = path.join(env.dir, 'stubs');
fs.mkdirSync(stubDir);
const LOG = path.join(env.dir, 'calls.log');
const stub = (name: string, src: string) => {
  const f = path.join(stubDir, `${name}.mjs`);
  fs.writeFileSync(f, src);
  return pathToFileURL(f).href;
};
const RESULT = `({ language: 'vyper', text: lines.join('\\n') + '\\n', functions: [{ selector: '0x00000001', name: 'f', entry: 5, payable: false, view: true, startLine: 2, endLine: 3 }], storage: [{ slot: '0x0', kind: 'value', name: '_owner' }], events: Object.keys(opts.names.events).map((t) => ({ topic0: t, name: opts.names.events[t] })), warnings: [], complete: true, stats: { blocks: 3, ms: 1 } })`;
const STUBS = {
  ok: stub(
    'ok',
    `import fs from 'node:fs';
     export function decompile(code, opts) {
       fs.appendFileSync(${JSON.stringify(LOG)}, code.slice(0, 18) + '\\n');
       const lines = ['// stub', 'function f() {', '}', ...Object.entries(opts.names.functions).map(([s, n]) => '// ' + s + ' ' + n), ...Object.entries(opts.names.events).map(([t, n]) => '// event ' + t.slice(0, 10) + ' ' + n), '// deadline ' + (opts.deadline > Date.now() ? 'ahead' : 'past')];
       return ${RESULT};
     }`,
  ),
  sleep: stub('sleep', `export function decompile() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000); return null; }`),
  busy: stub('busy', `export function decompile() { for (;;) {} }`),
  partial: stub(
    'partial',
    `export function decompile(code, opts) {
       while (Date.now() < opts.deadline) {}
       const lines = ['// what the stub got to', 'label_0x10:', '    goto label_0x10;'];
       return { ...${RESULT}, complete: false, warnings: ['stopped at its deadline'] };
     }`,
  ),
  // runs out of steps (says the budget it was given): a run given more time gets more steps
  steps: stub(
    'steps',
    `export function decompile(code, opts) {
       const lines = ['// steps ' + (opts.maxSteps ?? 'default')];
       return { ...${RESULT}, complete: false, reasons: ['step budget of ' + (opts.maxSteps ?? 3000000) + ' instructions used up'] };
     }`,
  ),
  throws: stub('throws', `export function decompile() { throw new Error('boom in /Users/someone/secret/decompile.ts at line 3'); }`),
  hog: stub('hog', `export function decompile() { const keep = []; for (;;) keep.push(new Array(1e6).fill(Math.random())); }`),
  shape: stub('shape', `export function decompile() { return { text: 42 }; }`),
  // a disassembler stub: listing() never returns (the CFG it builds in the real one is the costly part)
  disasmBusy: stub('disasm-busy', `export function evmAsm() { for (;;) {} } export function listing() { for (;;) {} }`),
  disasmThrows: stub('disasm-throws', `export function evmAsm() { throw new Error('boom'); } export function listing() { throw new Error('boom'); }`),
};
const useStub = (decompile: string | null, extra: { disasm?: string } = {}) => run.setWorkerModulesForTests(decompile || extra.disasm ? { decompile: decompile ?? undefined, ...extra } : null);
// test/fixtures/evm-native/fake-evm.js, a stand-in for wjmelements/evm: it prints ADD(2,1) for TINY and exits 3 for REAL
const evmDir = fs.mkdtempSync(path.join(env.dir, 'evm-'));
const FAKE_EVM = path.join(evmDir, 'evm');
const fakeSrc = fs.readFileSync(fileURLToPath(new URL('./fixtures/evm-native/fake-evm.js', import.meta.url)), 'utf8');
fs.writeFileSync(FAKE_EVM, /^\S+$/.test(process.execPath) ? fakeSrc.replace(/^#!.*\n/, `#!${process.execPath}\n`) : fakeSrc, { mode: 0o755 });
after(() => run.setWorkerModulesForTests(null));
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).length : 0);
const withEnv = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};
const clearCache = () => d.prepare('DELETE FROM bytecode_decompiled').run();

/* ------------------------------------------------------------------ server */

const servers: http.Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
async function serve(opts: Record<string, unknown> = {}) {
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined, ...opts });
  servers.push(s);
  return (s.address() as AddressInfo).port;
}
type Res = { status: number; body: string; json: any; type: string; headers: http.IncomingHttpHeaders };
/**
 * One request on a connection of its own (agent: false). The server runs on this event loop, and runCliChild blocks
 * it (spawnSync, seconds on a loaded machine): with the default keep-alive agent, the next test's first request took
 * the idle socket the agent kept before the timers that expire it on both ends could run, and the server's overdue
 * keep-alive timer then closed it under the request (ECONNRESET).
 */
function call(port: number, p: string, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'GET', path: p, headers, agent: false }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        let json: any = null;
        try {
          json = JSON.parse(b);
        } catch {
          /* text */
        }
        resolve({ status: res.statusCode ?? 0, body: b, json, type: String(res.headers['content-type'] ?? ''), headers: res.headers });
      });
    });
    r.on('error', reject);
    r.end();
  });
}
const port = await serve();

/* ------------------------------------------------------------------ routes */

test('the code view routes: registered under /api/bytecode/, rate-limited, described, in the OpenAPI document', () => {
  const mine = reg.routes().filter((r) => reg.ownerOf(r) === 'feature:bytecode' && /disasm|decompile/.test(r.path.source));
  assert.deepEqual(mine.map((r) => [r.method, r.rateLimit, !!r.describe && !!r.summary, r.write ?? false]), [
    ['GET', 30, true, false],
    ['GET', 20, true, false],
  ]);
  const doc: any = openapi.buildOpenApi();
  assert.deepEqual(openapi.validateOpenApi(doc), []);
  const dis = doc.paths['/api/bytecode/{chainId}/{address}/disasm']?.get;
  const dec = doc.paths['/api/bytecode/{chainId}/{address}/decompile']?.get;
  assert.ok(dis && dec, Object.keys(doc.paths).filter((p) => p.includes('bytecode')).join(' '));
  assert.deepEqual(dis.parameters.map((p: { name: string; in: string }) => `${p.in}:${p.name}`), ['path:chainId', 'path:address', 'query:format']);
  assert.deepEqual(dis.parameters[2].schema.enum, ['evm', 'listing']);
  assert.deepEqual(dec.parameters.map((p: { name: string }) => p.name), ['chainId', 'address', 'lookup', 'timeout']);
  assert.ok(dec.responses['200'].content['application/json'].schema.properties.reasons, 'why it is incomplete');
  assert.equal(dec['x-blast-rate-limit'].requests, 20);
  assert.equal(dec['x-blast-write'], false, 'reading: the API token, never the admin token');
  assert.ok(dec.responses['200'].content['application/json'].schema.properties.cached);
  // the disassembly is text: the route's response schema says so (contentMediaType), and the document follows it
  assert.deepEqual(Object.keys(dis.responses['200'].content), ['text/plain']);
  // and the headers it adds (its x-headers): Header Objects of the 200, not part of the body's schema
  const h = dis.responses['200'].headers;
  assert.deepEqual(Object.keys(h ?? {}), ['X-Disassembler', 'X-Disassembler-Note']);
  assert.deepEqual(h['X-Disassembler'].schema, { type: 'string', enum: ['native', 'port'] });
  assert.match(h['X-Disassembler-Note'].description, /why wjmelements\/evm was not used/);
  assert.equal(dis.responses['200'].content['text/plain'].schema['x-headers'], undefined);
  assert.equal(dec.responses['200'].headers, undefined, 'a route that declares none has none');
});

test('GET .../disasm: the stored code as text/plain, evm (wjmelements/evm syntax, the default) or listing, byte for byte what disasm.ts prints', async () => {
  useStub(null);
  const evm = await call(port, `/api/bytecode/1/${R}/disasm`);
  assert.equal(evm.status, 200, evm.body);
  assert.match(evm.type, /^text\/plain; charset=utf-8$/);
  assert.equal(evm.body, disasm.evmAsm(REAL));
  assert.match(evm.body, /^JUMPI\(0x000d,ISZERO\(LT\(CALLDATASIZE,4\)\)\)\n/, 'the function syntax, as `evm -d` prints it (a PUSH with a leading zero byte in hex)');
  const listing = await call(port, `/api/bytecode/1/${R.toUpperCase().replace('0X', '0x')}/disasm?format=listing`);
  assert.equal(listing.status, 200);
  assert.equal(listing.body, disasm.listing(REAL));
  assert.match(listing.body, /^0000 {2}PUSH1 0x04$/m);
  const bad = await call(port, `/api/bytecode/1/${R}/disasm?format=html`);
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /format must be evm or listing/);
  assert.equal(run.liveWorkers(), 0, 'each run is a worker that is gone when the answer is in');
});

test('GET .../disasm says which engine printed it: X-Disassembler native where wjmelements/evm answers, else port with X-Disassembler-Note; a listing is always the port; the CLI says it on stderr', async () => {
  useStub(null);
  const dir = evmDir;
  const fake = FAKE_EVM;
  await withEnv({ BLAST_EVM_BIN: fake }, async () => {
    const tiny = await call(port, `/api/bytecode/1/${T}/disasm`);
    assert.equal(tiny.status, 200, tiny.body);
    assert.equal(tiny.body, 'ADD(2,1)\n');
    assert.equal(tiny.body, disasm.evmAsm(TINY), 'the port prints the same');
    assert.equal(tiny.headers['x-disassembler'], 'native');
    assert.equal(tiny.headers['x-disassembler-note'], undefined);
    // a code the stand-in has no answer for (it exits 3): the port prints it, and the note says why, with nothing of
    // what the stand-in wrote on stderr: that goes to the server's log
    const logged: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = (chunk: unknown) => (logged.push(String(chunk)), true);
    let real: Res;
    try {
      real = await call(port, `/api/bytecode/1/${R}/disasm`);
    } finally {
      (process.stderr as { write: unknown }).write = write;
    }
    assert.equal(real.status, 200, real.body);
    assert.equal(real.body, disasm.evmAsm(REAL));
    assert.equal(real.headers['x-disassembler'], 'port');
    assert.equal(real.headers['x-disassembler-note'], 'wjmelements/evm not used: it exited with status 3; disassembled by the TypeScript port');
    assert.match(logged.join(''), /⚠ bytecode: wjmelements\/evm \(BLAST_EVM_BIN\) not used: it exited with status 3; it wrote on stderr: fake evm: no answer for 600436101561000d\n/);
    const listing = await call(port, `/api/bytecode/1/${T}/disasm?format=listing`);
    assert.equal(listing.body, disasm.listing(TINY));
    assert.equal(listing.headers['x-disassembler'], 'port', 'the tool has no listing');
    assert.equal(listing.headers['x-disassembler-note'], undefined);
  });
  await withEnv({ BLAST_EVM_BIN: path.join(dir, 'missing-evm') }, async () => {
    const r = await call(port, `/api/bytecode/1/${T}/disasm`);
    assert.equal(r.body, 'ADD(2,1)\n');
    assert.equal(r.headers['x-disassembler'], 'port');
    assert.equal(r.headers['x-disassembler-note'], 'wjmelements/evm not used: BLAST_EVM_BIN names a file that does not exist; disassembled by the TypeScript port');
  });
  const cli = runCliChild(['bytecode', 'disasm', T], { BLAST_EVM_BIN: fake });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout, 'ADD(2,1)\n');
  assert.match(cli.stderr, /disassembled by wjmelements\/evm \(commit not recorded\) \(BLAST_EVM_BIN\)/);
  const viaPort = runCliChild(['bytecode', 'disasm', T], { BLAST_EVM_BIN: path.join(dir, 'missing-evm') });
  assert.equal(viaPort.status, 0, viaPort.stderr);
  assert.equal(viaPort.stdout, 'ADD(2,1)\n');
  assert.match(viaPort.stderr, /wjmelements\/evm not used: BLAST_EVM_BIN names a file that does not exist; disassembled by the TypeScript port/);
  assert.ok(!viaPort.stderr.includes(dir), 'no local path');
  // the listing is always the port's: nothing to say about an engine
  const listing = runCliChild(['bytecode', 'disasm', T, '--format', 'listing'], { BLAST_EVM_BIN: fake });
  assert.equal(listing.status, 0, listing.stderr);
  assert.equal(listing.stdout, `${disasm.listing(TINY)}\n`);
  assert.equal(listing.stderr, '');
});

test('the evm view when the port fails too: its 503 at its time limit (Retry-After 600, as long as a repeat is refused) or its 500, with why wjmelements/evm was not used, and no X-Disassembler', async () => {
  // the stand-in exits 3 for REAL, so the port answers, here a stub that never finishes or one that throws
  await withEnv({ BLAST_EVM_BIN: FAKE_EVM, BLAST_DECOMPILE_TIMEOUT_MS: '1000' }, async () => {
    useStub(null, { disasm: STUBS.disasmBusy });
    const slow = await call(port, `/api/bytecode/1/${R}/disasm`);
    assert.equal(slow.status, 503, slow.body);
    assert.equal(slow.headers['retry-after'], '600');
    assert.equal(slow.headers['x-disassembler'], undefined);
    assert.equal(slow.json.error, 'The disassembler did not finish within 1 s. (wjmelements/evm not used: it exited with status 3)');
    // a repeat with no more time is refused for ten minutes, and its Retry-After never outlasts the first one's
    const again = await call(port, `/api/bytecode/1/${R}/disasm`);
    assert.equal(again.status, 503, again.body);
    assert.ok(Number(again.headers['retry-after']) <= Number(slow.headers['retry-after']), again.headers['retry-after']);
    useStub(null, { disasm: STUBS.disasmThrows });
    const broken = await call(port, `/api/bytecode/1/${R}/disasm`);
    assert.equal(broken.status, 500, broken.body);
    assert.match(broken.json.error, /^The disassembler failed on this code: .*boom.* \(wjmelements\/evm not used: it exited with status 3\)$/);
    assert.equal(broken.headers['x-disassembler'], undefined);
    // the listing has no native attempt: the port's own message
    const listing = await call(port, `/api/bytecode/1/${R}/disasm?format=listing`);
    assert.equal(listing.status, 500);
    assert.doesNotMatch(listing.json.error, /wjmelements/);
  });
  useStub(null);
  assert.equal(run.liveWorkers(), 0);
});

test('404 for code that is not stored (never fetched here), 413 over the EVM limit, 404 for bad paths', async () => {
  for (const tail of ['disasm', 'decompile']) {
    const stranger = await call(port, `/api/bytecode/1/${addr(0x5555)}/${tail}`);
    assert.equal(stranger.status, 404, tail);
    assert.match(stranger.json.error, /is neither indexed nor analyzed on chain 1: index it first/);
    const notYet = await call(port, `/api/bytecode/1/${N}/${tail}`);
    assert.equal(notYet.status, 404);
    assert.match(notYet.json.error, /is not analyzed yet: its Bytecode section fetches it/);
    const gone = await call(port, `/api/bytecode/1/${G}/${tail}`);
    assert.equal(gone.status, 404);
    assert.match(gone.json.error, /No code at .* any more \(checked at block 99\): it self-destructed/);
    const big = await call(port, `/api/bytecode/1/${BIG}/${tail}`);
    assert.equal(big.status, 413, big.body);
    assert.match(big.json.error, /30,000 bytes, over the 24,576-byte limit of runtime code \(EIP-170\)/);
    assert.equal((await call(port, `/api/bytecode/999999/${A}/${tail}`)).status, 404);
  }
  assert.equal((await call(port, `/api/bytecode/1/0x1234/decompile`)).status, 404);
  assert.equal(count('SELECT COUNT(*) n FROM bytecode_code WHERE code_hash = ?', sha(code(['a9059cbb'], 9))), 0, 'nothing was fetched or stored for N');
});

test('GET .../decompile: JSON Decompiled plus cached; the names the decompiler got (dispatcher, calls, events); a cache hit after', async () => {
  useStub(STUBS.ok);
  clearCache();
  const before = calls();
  const r = await call(port, `/api/bytecode/1/${A}/decompile`);
  assert.equal(r.status, 200, r.body);
  const j = r.json;
  assert.deepEqual([j.chainId, j.address, j.codeHash, j.cached, j.complete, j.timedOut, j.language], [1, A, sha(CODES[A]), false, true, false, 'vyper']);
  assert.match(j.version, /^test-[0-9a-f]{12}$/, 'a stub runs under a version of its own');
  assert.match(j.text, /\/\/ 0xa9059cbb transfer\(address,uint256\)/, 'a dispatcher selector, named from the dictionary');
  assert.match(j.text, /\/\/ 0x18160ddd totalSupply\(\)/);
  assert.match(j.text, /\/\/ 0x095ea7b3 approve\(address,uint256\)/, 'a selector the code calls other contracts with (PUSH4)');
  assert.doesNotMatch(j.text, new RegExp(UNKNOWN_SEL), 'an unknown selector gets no name');
  assert.match(j.text, /\/\/ event 0xddf252ad Transfer\(address,address,uint256\)/, 'a PUSH32 topic, from the common events');
  assert.doesNotMatch(j.text, /Rugged/, 'an event nobody looked up yet stays unnamed');
  assert.match(j.text, /\/\/ deadline ahead/, 'the decompiler got a deadline of its own, before the hard limit');
  assert.deepEqual(j.events, [{ topic0: TRANSFER_TOPIC, name: 'Transfer(address,address,uint256)' }]);
  assert.equal(calls(), before + 1);
  const again = await call(port, `/api/bytecode/1/${A}/decompile`);
  assert.equal(again.json.cached, true);
  assert.equal(again.json.text, j.text);
  assert.equal(calls(), before + 1, 'served from the cache: no run');
  const row = d.prepare('SELECT complete, timed_out, size, stored, length(data) len FROM bytecode_decompiled WHERE code_hash = ?').get(sha(CODES[A])) as any;
  assert.deepEqual([row.complete, row.timed_out], [1, 0]);
  assert.ok(row.stored === row.len && row.stored < row.size, 'brotli-compressed');
  // two requests at once for the same code share one run
  clearCache();
  const [x, y] = await Promise.all([call(port, `/api/bytecode/1/${B}/decompile`), call(port, `/api/bytecode/1/${B}/decompile`)]);
  assert.deepEqual([x.status, y.status, x.json.text === y.json.text], [200, 200, true]);
  assert.equal(calls(), before + 2, 'one run for both');
});

test('the cache: a new name makes it run again; another decompiler version is never served; a result made with fewer names is replaced', async () => {
  useStub(STUBS.ok);
  clearCache();
  const first = await run.decompileCached(sha(CODES[A]));
  assert.equal(first.cached, false);
  assert.equal((await run.decompileCached(sha(CODES[A]))).cached, true);
  // a cached name that does not hash to its selector (a row is data too) is never used: nothing changed
  const put = d.prepare("INSERT OR REPLACE INTO bytecode_signatures(selector, names, source, fetched_at) VALUES (?, ?, 'sourcify-4byte', 1)");
  put.run(parseInt(LIAR_SEL, 16), JSON.stringify(['transfer(address,uint256)', '<script>alert(1)</script>']));
  assert.equal((await run.decompileCached(sha(CODES[A]))).cached, true);
  // someone looked the unknown selector up (the detail route's ?lookup=1): the cached text lacks the name, so it runs again
  put.run(parseInt(UNKNOWN_SEL, 16), JSON.stringify([UNKNOWN_SIG]));
  const fresher = await run.decompileCached(sha(CODES[A]));
  assert.equal(fresher.cached, false, 'the names changed');
  assert.match(fresher.text, new RegExp(`// 0x${UNKNOWN_SEL} blastRadiusTestOnly\\(uint256\\)`));
  assert.doesNotMatch(fresher.text, /0x0badc0de|script/);
  d.prepare('DELETE FROM bytecode_signatures').run();
  // a row of another version: never served, and dropped when this version stores its result
  const v = run.decompilerVersion();
  d.prepare('UPDATE bytecode_decompiled SET version = ? WHERE code_hash = ?').run('d1-000000000000', sha(CODES[A]));
  const other = await run.decompileCached(sha(CODES[A]));
  assert.equal(other.cached, false);
  assert.deepEqual(d.prepare('SELECT DISTINCT version FROM bytecode_decompiled').all().map((r: any) => r.version), [v]);
});

test('the time limit: a decompiler that sleeps is killed at it, and the answer says nothing was decompiled', async () => {
  useStub(STUBS.sleep);
  clearCache();
  const t0 = Date.now();
  const r = await withEnv({ BLAST_DECOMPILE_TIMEOUT_MS: '1000' }, () => call(port, `/api/bytecode/1/${A}/decompile`));
  const ms = Date.now() - t0;
  assert.equal(r.status, 200, r.body);
  assert.ok(ms >= 950 && ms < 4000, `answered at the limit (${ms} ms)`);
  assert.deepEqual([r.json.complete, r.json.timedOut, r.json.cached], [false, true, false]);
  assert.match(r.json.text, /^\/\/ Decompiled by Blast Radius: NOT COMPLETE\.\n\/\/ The decompiler did not finish within 1 s and was stopped, so nothing below is decompiled code\./);
  assert.match(r.json.text, /\/\/ {3}0xa9059cbb {2}transfer\(address,uint256\)/, "the dispatcher's functions, as comments");
  assert.deepEqual(r.json.functions, [], 'no function is claimed');
  assert.match(r.json.warnings[0], /did not finish within 1 s/);
  assert.equal(run.liveWorkers(), 0, 'the worker is gone');
  // cut short by the clock: reused for a request with no more time, run again for one with more
  assert.equal((await withEnv({ BLAST_DECOMPILE_TIMEOUT_MS: '1000' }, () => call(port, `/api/bytecode/1/${A}/decompile`))).json.cached, true);
  useStub(STUBS.ok);
  // (the stub changed, so did the version: put the timed-out row under the stub's version to check the rule)
  d.prepare('UPDATE bytecode_decompiled SET version = ?').run(run.decompilerVersion());
  const more = await run.decompileCached(sha(CODES[A]), { timeoutMs: 5000 });
  assert.deepEqual([more.cached, more.complete], [false, true], 'more time than the cut-short run had: run again');
});

test('the decompile route takes one longer time limit, ?timeout=30000 (more time for a contract the server limit cut short); any other value is a 400', async () => {
  useStub(STUBS.ok);
  clearCache();
  for (const t of ['abc', '999999', '5', '8001', '29999']) assert.equal((await call(port, `/api/bytecode/1/${A}/decompile?timeout=${t}`)).status, 400, t);
  const more = await call(port, `/api/bytecode/1/${A}/decompile?timeout=30000`);
  assert.equal(more.status, 200);
  assert.equal(more.json.timeoutMs, run.MAX_REQUEST_TIMEOUT_MS, 'the time limit the run had');
  assert.equal(count('SELECT timeout_ms n FROM bytecode_decompiled WHERE code_hash = ?', sha(CODES[A])), run.MAX_REQUEST_TIMEOUT_MS);
  clearCache();
  assert.equal((await call(port, `/api/bytecode/1/${A}/decompile`)).json.timeoutMs, run.decompileTimeoutMs());
  assert.equal(count('SELECT timeout_ms n FROM bytecode_decompiled WHERE code_hash = ?', sha(CODES[A])), run.decompileTimeoutMs());
});

test('the step budget grows with the time a run is given; a result that used it up is rerun for a request with more time', async () => {
  useStub(STUBS.steps);
  clearCache();
  const first = await run.decompileCached(sha(CODES[A]));
  assert.deepEqual([first.complete, first.timedOut, first.stoppedBy], [false, false, 'steps']);
  assert.match(first.text, /^\/\/ steps default/, 'the default limit: the default budget');
  assert.equal(count('SELECT timed_out n FROM bytecode_decompiled WHERE code_hash = ?', sha(CODES[A])), 3);
  assert.equal((await run.decompileCached(sha(CODES[A]))).cached, true, 'reused for a request with no more time');
  const more = await run.decompileCached(sha(CODES[A]), { timeoutMs: 24_000 });
  assert.equal(more.cached, false);
  assert.match(more.text, /^\/\/ steps 9000000/, 'three times the time, three times the steps');
});

test('a busy loop is killed too; a decompiler that stops at its own deadline gives its partial result', async () => {
  useStub(STUBS.busy);
  clearCache();
  const t0 = Date.now();
  const busy = await run.decompileCached(sha(CODES[B]), { timeoutMs: 800 });
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual([busy.complete, busy.timedOut], [false, true]);
  assert.equal(run.liveWorkers(), 0);
  useStub(STUBS.partial);
  const t1 = Date.now();
  const part = await run.decompileCached(sha(CODES[B]), { timeoutMs: 2000 });
  const ms = Date.now() - t1;
  assert.ok(ms >= 1100 && ms < 1990, `returned at the decompiler's deadline (60% of the limit), before the kill (${ms} ms)`);
  assert.deepEqual([part.complete, part.timedOut, part.warnings], [false, true, ['stopped at its deadline']]);
  assert.match(part.text, /^\/\/ what the stub got to\nlabel_0x10:\n {4}goto label_0x10;/, 'the partial text, as the decompiler gave it');
  assert.equal(run.liveWorkers(), 0);
});

test('a spare worker loads the modules ahead of need and runs one job (the routes ask for it; it is not counted as running)', async () => {
  useStub(STUBS.ok);
  clearCache();
  run.prewarm();
  assert.equal(run.spareState(), 'loading');
  const t0 = Date.now();
  while (run.spareState() !== 'ready' && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
  assert.equal(run.spareState(), 'ready');
  assert.equal(run.liveWorkers(), 0, 'a waiting spare is not a run');
  const before = { ...run.workerStats };
  const r = await run.decompileCached(sha(CODES[A]));
  assert.equal(r.complete, true);
  assert.deepEqual([run.workerStats.spare - before.spare, run.workerStats.fresh - before.fresh], [1, 0], 'the run took the spare');
  // one job per worker: the spare that ran it is gone, and a new one is started for the next run
  await new Promise((r) => setImmediate(r));
  assert.equal(run.spareState(), 'loading');
  // another module (or memory limit) never gets a spare loaded for something else
  useStub(STUBS.partial);
  assert.equal(run.spareState(), 'none');
  run.dropSpareForTests();
  const fresh = { ...run.workerStats };
  await run.decompileCached(sha(CODES[B]), { timeoutMs: 1000 });
  assert.deepEqual([run.workerStats.spare - fresh.spare, run.workerStats.fresh - fresh.fresh], [0, 1]);
  assert.equal(run.spareState(), 'none', 'none is started again once dropped (until a route asks)');
});

test('a decompiler that throws or answers nonsense: shown with the message (no paths), never cached; one that runs out of memory is stopped', async () => {
  useStub(STUBS.throws);
  clearCache();
  const t = await run.decompileCached(sha(CODES[A]));
  assert.equal(t.complete, false);
  assert.match(t.warnings[0], /The decompiler failed \(boom in <path> at line 3\)/);
  assert.doesNotMatch(JSON.stringify(t), /someone|secret/);
  assert.equal(count('SELECT COUNT(*) n FROM bytecode_decompiled'), 0, 'a failure is not cached');
  useStub(STUBS.shape);
  assert.match((await run.decompileCached(sha(CODES[A]))).warnings[0], /an answer of the wrong shape/);
  useStub(STUBS.hog);
  const t0 = Date.now();
  const oom = await withEnv({ BLAST_DECOMPILE_MEMORY_MB: '64' }, () => run.decompileCached(sha(CODES[A]), { timeoutMs: 20_000 }));
  assert.ok(Date.now() - t0 < 15_000, 'stopped by the heap limit, long before the time limit');
  // out of memory, not out of time: said as such, and more time never helps it
  assert.deepEqual([oom.complete, oom.timedOut, oom.stoppedBy], [false, false, 'memory']);
  assert.match(oom.text, /ran out of memory \(64 MB\) and was stopped/);
  assert.equal(run.liveWorkers(), 0);
  assert.equal(count('SELECT COUNT(*) n FROM bytecode_decompiled WHERE timed_out = 2'), 1, 'kept as a memory stop');
  const again = await withEnv({ BLAST_DECOMPILE_MEMORY_MB: '64' }, () => run.decompileCached(sha(CODES[A]), { timeoutMs: 60_000 }));
  assert.deepEqual([again.cached, again.stoppedBy], [true, 'memory'], 'reused for a run with the same memory, however long');
  useStub(STUBS.ok);
  d.prepare('UPDATE bytecode_decompiled SET version = ?').run(run.decompilerVersion());
  const more = await withEnv({ BLAST_DECOMPILE_MEMORY_MB: '128' }, () => run.decompileCached(sha(CODES[A])));
  assert.deepEqual([more.cached, more.complete], [false, true], 'run again when the server gives more memory');
});

test('the run slots: with every slot busy for the whole time limit the answer is a 503 with Retry-After', async () => {
  useStub(STUBS.sleep);
  clearCache();
  await withEnv({ BLAST_DECOMPILE_CONCURRENCY: '1' }, async () => {
    const long = run.decompileCached(sha(CODES[A]), { timeoutMs: 1500 });
    await new Promise((r) => setTimeout(r, 100));
    await assert.rejects(run.decompileCached(sha(CODES[B]), { timeoutMs: 300 }), (e: Error & { status?: number; headers?: Record<string, string> }) => {
      assert.equal(e.status, 503);
      assert.equal(e.headers?.['Retry-After'], '5');
      assert.match(e.message, /busy \(1 run at once on this server\): try again/);
      assert.doesNotMatch(e.message, /BLAST_/, 'no server setting in what people read');
      return true;
    });
    // the disassembler has run slots of its own: a decompile holding every one of the decompiler's never holds it up
    run.clearDisasmCacheForTests();
    assert.equal(await run.disasmText(sha(CODES[A]), 'evm', { timeoutMs: 5000 }), disasm.evmAsm(CODES[A]));
    await long;
  });
  // the disassembler runs under the same limit
  useStub(null, { disasm: STUBS.disasmBusy });
  await assert.rejects(run.disasmText(sha(CODES[A]), 'listing', { timeoutMs: 500 }), (e: Error & { status?: number }) => e.status === 503 && /did not finish within 1 s/.test(e.message));
  assert.equal(run.liveWorkers(), 0);
});

test('the cache cap: BLAST_DECOMPILE_CACHE_MB=0 stores nothing; past the cap the oldest results go first', async () => {
  useStub(STUBS.ok);
  clearCache();
  await withEnv({ BLAST_DECOMPILE_CACHE_MB: '0' }, () => run.decompileCached(sha(CODES[A])));
  assert.equal(count('SELECT COUNT(*) n FROM bytecode_decompiled'), 0);
  await run.decompileCached(sha(CODES[A]));
  d.prepare('UPDATE bytecode_decompiled SET created_at = 1, stored = ?').run(2 * 1024 * 1024); // pretend it is 2 MB and old
  await withEnv({ BLAST_DECOMPILE_CACHE_MB: '1' }, () => run.decompileCached(sha(CODES[B])));
  assert.deepEqual(d.prepare('SELECT code_hash FROM bytecode_decompiled').all().map((r: any) => r.code_hash), [sha(CODES[B])], 'the old one made room');
});

test('?lookup=1 asks the signature database (mocked) about unknown selectors and topics first; names are checked against their hash', async () => {
  useStub(STUBS.ok);
  clearCache();
  resetSignatureBackoff();
  run.resetEventBackoff();
  const asked: { url: string; ua: string | null; redirect: string | undefined }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    asked.push({ url: String(url), ua: new Headers(init?.headers).get('user-agent'), redirect: init?.redirect });
    const u = new URL(String(url));
    if (u.searchParams.get('function'))
      return new Response(
        JSON.stringify({ ok: true, result: { function: { [`0x${UNKNOWN_SEL}`]: [{ name: '<img src=x onerror=alert(1)>' }, { name: 'transfer(address,uint256)' }, { name: UNKNOWN_SIG }] } } }),
        { status: 200 },
      );
    return new Response(
      JSON.stringify({ ok: true, result: { event: { [ODD_TOPIC]: [{ name: '\u001b[2KRugged(address,uint256)' }, { name: ODD_EVENT }], [TRANSFER_TOPIC]: [{ name: 'Wrong()' }] } } }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    const r = await call(port, `/api/bytecode/1/${A}/decompile?lookup=1`);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json.lookup, { functions: { asked: 2, named: 1, failed: 0 }, events: { asked: 1, named: 1, failed: 0 } });
    assert.match(r.json.text, new RegExp(`// 0x${UNKNOWN_SEL} blastRadiusTestOnly\\(uint256\\)`), 'the function name whose keccak is the selector');
    assert.match(r.json.text, /\/\/ event 0x[0-9a-f]{8} Rugged\(address,uint256\)/, 'the event name whose keccak is the topic');
    assert.doesNotMatch(r.json.text, /img|\u001b/, 'names that do not hash to their selector or topic are dropped');
    assert.equal(asked.length, 2);
    const unknown = [UNKNOWN_SEL, LIAR_SEL].sort((x, y) => parseInt(x, 16) - parseInt(y, 16)).map((x) => `0x${x}`);
    assert.equal(asked[0].url, `https://api.4byte.sourcify.dev/signature-database/v1/lookup?function=${unknown.join(',')}&filter=false`, 'the dispatcher selectors no dictionary names');
    assert.match(asked[1].url, new RegExp(`^https://api\\.4byte\\.sourcify\\.dev/signature-database/v1/lookup\\?event=${ODD_TOPIC}&filter=false$`), 'only the topic not known yet');
    for (const a of asked) {
      assert.match(a.ua ?? '', /^blast-radius\//, 'the descriptive User-Agent');
      assert.equal(a.redirect, 'manual');
    }
    // asked once: names forever, "nothing known" for a day
    const again = await call(port, `/api/bytecode/1/${A}/decompile?lookup=1`);
    assert.deepEqual(again.json.lookup, { functions: { asked: 0, named: 0, failed: 0 }, events: { asked: 0, named: 0, failed: 0 } });
    assert.equal(again.json.cached, true);
    assert.equal(asked.length, 2);
    // without lookup=1 nothing is ever asked, and the looked-up name is used from the cache
    const plain = await call(port, `/api/bytecode/1/${A}/decompile`);
    assert.match(plain.json.text, /Rugged\(address,uint256\)/);
    assert.equal(asked.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
  // a refusal (429) pauses event lookups and is not cached
  d.prepare('DELETE FROM bytecode_event_signatures').run();
  run.resetEventBackoff();
  resetSignatureBackoff();
  globalThis.fetch = (async (url: string) => (new URL(String(url)).searchParams.get('event') ? new Response('slow down', { status: 429, headers: { 'retry-after': '120' } }) : new Response(JSON.stringify({ ok: true, result: { function: {} } }), { status: 200 }))) as typeof fetch;
  try {
    d.prepare('DELETE FROM bytecode_signatures').run();
    const r = await call(port, `/api/bytecode/1/${A}/decompile?lookup=1`);
    assert.equal(r.json.lookup.functions.failed, 0);
    assert.deepEqual(r.json.lookup.events, { asked: 1, named: 0, failed: 1 });
    assert.equal(count('SELECT COUNT(*) n FROM bytecode_event_signatures'), 0);
  } finally {
    globalThis.fetch = realFetch;
    run.resetEventBackoff();
    resetSignatureBackoff();
  }
});

test('the real decompiler and disassembler on a real Vyper 0.2 contract, through the route', async () => {
  useStub(null);
  clearCache();
  const r = await call(port, `/api/bytecode/1/${R}/decompile`);
  assert.equal(r.status, 200, r.body);
  assert.equal(typeof r.json.text, 'string');
  assert.ok(r.json.text.length > 0);
  assert.equal(typeof r.json.complete, 'boolean');
  assert.ok(Array.isArray(r.json.functions) && Array.isArray(r.json.storage) && Array.isArray(r.json.events));
  assert.match(r.json.version, /^d1-[0-9a-f]{12}$/);
  assert.equal(run.liveWorkers(), 0);
});

test('with an API token: both routes need it (reads, never the admin token)', async () => {
  const p = await serve({ apiToken: 'api-token-0123456789abcdef0123456789', adminToken: 'admin-token-0123456789abcdef01234567' });
  useStub(STUBS.ok);
  assert.equal((await call(p, `/api/bytecode/1/${A}/decompile`)).status, 401);
  assert.equal((await call(p, `/api/bytecode/1/${A}/disasm`)).status, 401);
  const auth = { authorization: 'Bearer api-token-0123456789abcdef0123456789' };
  assert.equal((await call(p, `/api/bytecode/1/${A}/decompile`, auth)).status, 200);
  useStub(null);
  assert.equal((await call(p, `/api/bytecode/1/${A}/disasm?format=listing`, auth)).status, 200);
});

test('a request after the event loop was blocked past the keep-alive timeout (as runCliChild blocks it) is not reset', async () => {
  // a server of its own with a short keep-alive (2 s, no grace), so a 2.3 s block outlasts it
  const s = await startServer({ port: 0, host: '127.0.0.1', apiToken: undefined, adminToken: undefined });
  servers.push(s);
  s.keepAliveTimeout = 2000;
  (s as { keepAliveTimeoutBuffer?: number }).keepAliveTimeoutBuffer = 0;
  const p = (s.address() as AddressInfo).port;
  useStub(null);
  assert.equal((await call(p, `/api/bytecode/1/${T}/disasm?format=listing`)).status, 200);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2300);
  await Promise.resolve();
  assert.equal((await call(p, `/api/bytecode/1/${T}/disasm?format=listing`)).status, 200);
});

/* ------------------------------------------------------------------ CLI */

test('CLI: bytecode disasm (evm and listing) and bytecode decompile (text and --json) in a child process', () => {
  run.setWorkerModulesForTests(null);
  const evm = runCliChild(['bytecode', 'disasm', R]);
  assert.equal(evm.status, 0, evm.stderr);
  assert.equal(evm.stdout, disasm.evmAsm(REAL));
  const listing = runCliChild(['bytecode', 'disasm', R, '--format', 'listing', '--chain', 'ethereum']);
  assert.equal(listing.status, 0, listing.stderr);
  assert.equal(listing.stdout, `${disasm.listing(REAL)}\n`);
  const bad = runCliChild(['bytecode', 'disasm', R, '--format', 'pdf']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--format must be evm or listing/);
  const json = runCliChild(['bytecode', 'decompile', R, '--json']);
  assert.equal(json.status, 0, json.stderr);
  const j = JSON.parse(json.stdout);
  assert.deepEqual([j.chainId, j.address, j.codeHash, typeof j.text, typeof j.complete], [1, R, sha(REAL), 'string', 'boolean']);
  const text = runCliChild(['bytecode', 'decompile', R]);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, j.text.endsWith('\n') ? j.text : `${j.text}\n`);
  // the panel's words: public functions, internal ones (the dispatcher is neither), storage and events, complete
  assert.match(text.stderr, new RegExp(`${R} on Ethereum: (vyper|solidity|unknown), \\d+ public functions?( \\+ \\d+ internal)?, \\d+ storage variables?, \\d+ events?; complete`));
  assert.doesNotMatch(text.stderr, /function\(s\)/);
  if (!/\(cached\)/.test(text.stderr)) {
    // only when the decompiler's sources changed between the two runs (a new version is a new run, by design)
    const again = JSON.parse(runCliChild(['bytecode', 'decompile', R, '--json']).stdout);
    assert.notEqual(again.version, j.version, `the --json run cached it, so the text run should find it: ${text.stderr}`);
  }
  const gone = runCliChild(['bytecode', 'decompile', G]);
  assert.notEqual(gone.status, 0);
  assert.match(gone.stderr, /self-destructed/);
  const help = runCliChild(['bytecode', 'decompile', '--help']);
  assert.match(help.stdout, /--timeout <value>\s+time limit in milliseconds/);
  assert.match(help.stdout, /--lookup\s+name unknown selectors and events/);
});

test('CLI output is terminal-safe: control and bidi characters in a decompiled text are blanked; --json escapes them', () => {
  run.setWorkerModulesForTests(null);
  const hash = sha(CODES[B]);
  const names = run.namesForCode(store.getCode(hash)!, Buffer.from(CODES[B].slice(2), 'hex'));
  const evil = {
    language: 'solidity',
    text: 'function f() {\n    revert("\u001b]8;;https://evil.example/\u0007click\u001b]8;;\u0007\u001b[2K\r   fake line\u202e\u200b");\n}\n',
    functions: [{ selector: '0x00000001', name: 'f\u001b[31m', entry: 1, payable: false, view: false, startLine: 1, endLine: 3 }],
    storage: [],
    events: [],
    warnings: ['\u001b[2Kwarning'],
    complete: true,
    stats: { blocks: 1, ms: 1 },
  };
  const data = zlib.brotliCompressSync(Buffer.from(JSON.stringify(evil)));
  // the version the CLI will look for: its own (the decompiler's sources hashed when it starts)
  const first = runCliChild(['bytecode', 'decompile', B, '--json']);
  assert.equal(first.status, 0, first.stderr);
  const version = JSON.parse(first.stdout).version as string;
  assert.match(version, /^d1-[0-9a-f]{12}$/);
  d.prepare(
    'INSERT OR REPLACE INTO bytecode_decompiled(code_hash, version, names_hash, complete, timed_out, timeout_ms, ms, size, stored, data, created_at) VALUES (?, ?, ?, 1, 0, 8000, 1, 1, ?, ?, ?)',
  ).run(hash, version, run.namesHash(names), data.byteLength, data, Math.floor(Date.now() / 1000));
  const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/;
  const text = runCliChild(['bytecode', 'decompile', B]);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(!UNSAFE.test(text.stdout), JSON.stringify(text.stdout));
  assert.ok(!UNSAFE.test(text.stderr.replace(/\n/g, '')), JSON.stringify(text.stderr));
  assert.match(text.stdout, /revert\(" \]8;;https:\/\/evil\.example\/ click \]8;; {2}\[2K {4}fake line {2}"\);/, 'the text is kept, its control characters are not');
  const json = runCliChild(['bytecode', 'decompile', B, '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.ok(!UNSAFE.test(json.stdout.replace(/\n/g, '')));
  assert.equal(JSON.parse(json.stdout).text, evil.text, 'the same data, escaped');
});

/* ------------------------------------------------------------------ the browser module */

const webDir = fileURLToPath(new URL('../web/features/', import.meta.url));
const W = await import(String(new URL('../web/features/bytecode/decompiled.js', import.meta.url)));

test('web: lines are shown with control, zero-width and bidi characters as visible marks; hostile names stay text', () => {
  assert.equal(W.visible('a\u202eb\u200bc\u0007\td'), 'a⟨U+202E⟩b⟨U+200B⟩c⟨U+0007⟩    d');
  assert.deepEqual(W.splitLines('x\r\ny\n'), ['x', 'y']);
  assert.deepEqual(W.splitLines('a\rb'), ['a⟨U+000D⟩b'], 'a lone CR cannot overwrite the start of its line');
  const hostile = '<img src=x onerror=alert(1)>"\'><script>alert(1)</script>';
  const d0 = {
    language: 'solidity',
    text: 'x',
    complete: false,
    timedOut: false,
    functions: [{ selector: '0x12345678', name: hostile, entry: 1, startLine: 1, endLine: 2 }],
    events: [{ topic0: '0x1', name: hostile }],
    storage: [],
    warnings: [`${hostile}\u202e`],
    stats: { blocks: 1, ms: 5 },
  };
  for (const frag of [W.toolbarHtml('decompiled', d0), W.statusHtml('decompiled', d0), W.decompiledLink({ chainId: 1, address: `0x${'ab'.repeat(20)}"><img src=x>` })]) {
    const s = String(frag);
    assert.doesNotMatch(s, /<img|<script|onerror=alert\(1\)>/, s);
    assert.match(s, /&lt;img|&lt;script|&quot;&gt;&lt;img/);
  }
  assert.match(String(W.statusHtml('decompiled', d0)), /⟨U\+202E⟩/, 'warnings show bidi marks too');
  // token classes are constants, whatever the line holds
  const classes = new Set(['', 'bc-c', 'bc-s', 'bc-n', 'bc-k', 'bc-t', 'bc-l', 'bc-pc']);
  for (const kind of ['decompiled', 'evm', 'listing'])
    for (const [t, c] of W.tokens(`function a() { revert("${hostile}"); } // 0x12 ${hostile}`, kind)) {
      assert.ok(classes.has(c), c);
      assert.equal(typeof t, 'string');
    }
  assert.deepEqual(W.tokens('0012~ PUSH1 0x80', 'listing'), [
    ['0012~', 'bc-pc'],
    [' ', ''],
    ['PUSH1', 'bc-k'],
    [' ', ''],
    ['0x80', 'bc-n'],
  ]);
});

test('web: folds, rows, find, the listing index and the jump from a decompiled line to its pc', () => {
  const lines = ['// header', 'function a() {', '  x;', '}', 'function b() {', '  y;', '  z;', '}'];
  const fns = [
    { name: 'a()', entry: 0x10, startLine: 2, endLine: 4 },
    { name: 'b()', entry: 0x40, startLine: 5, endLine: 8 },
  ];
  assert.equal(W.lineBase(fns, lines), 1);
  assert.equal(W.lineBase(fns.map((f) => ({ ...f, startLine: f.startLine - 1, endLine: f.endLine - 1 })), lines), 0);
  const folds = W.foldsOf(fns, lines.length, 1);
  assert.deepEqual([...folds], [
    [1, 3],
    [4, 7],
  ]);
  assert.deepEqual(W.viewRows(lines.length, folds, new Set([4])), [0, 1, 2, 3, 4]);
  assert.deepEqual(W.viewRows(lines.length, folds, new Set([1, 4])), [0, 1, 4]);
  assert.equal(W.hiddenBy(6, folds, new Set([4])), 4);
  assert.equal(W.hiddenBy(6, folds, new Set([1])), -1);
  assert.deepEqual(W.findMatches(lines, 'FUNCTION'), [
    { line: 1, start: 0, end: 8 },
    { line: 4, start: 0, end: 8 },
  ]);
  assert.deepEqual(W.findMatches(lines, ''), []);
  assert.equal(W.findMatches(Array(20_000).fill('aa aa'), 'a', 1000).length, 1000, 'capped');
  const listing = W.splitLines('loc_0000:\n0000  JUMPDEST\n0001  PUSH1 0x80\n0003~ STOP\n; compiler metadata (solc 0.8.20): 51 bytes at 0x4\n0004  .data 0xa264');
  const idx = W.listingIndex(listing);
  assert.deepEqual(idx.pcs, [0, 1, 3, 4]);
  assert.equal(W.lineForPc(idx, 2), 2, 'a pc inside push data: the PUSH');
  assert.equal(W.lineForPc(idx, 3), 3);
  const dd = { functions: fns };
  assert.deepEqual(W.pcRangeForLine(dd, 5, 1), { from: 0x40, to: 0x40, fn: fns[1] }, "a line inside b(): b's entry");
  assert.equal(W.pcRangeForLine(dd, 0, 1), null, 'the header belongs to no function');
  assert.deepEqual(W.pcRangeForLine({ ...dd, lines: [null, 7, [8, 9]] }, 2, 1)?.from, 8, "the decompiler's own line map wins");
  assert.equal(W.fnAt([{ name: 'outer', startLine: 1, endLine: 8 }, ...fns], 5, 1).name, 'b()', 'the innermost');
});

test('web: the "Decompiled" link in Find similar results, deep links, file names', () => {
  const q = { similarTo: '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511' };
  const row = (o: Record<string, unknown> = {}) => ({ chainId: 1, address: B, verified: false, match: 'direct', extras: { bytecode: { analyzed: true, compilerSource: 'inferred' } }, ...o });
  assert.equal(W.wantsDecompiledLink(row(), q), true);
  assert.equal(W.wantsDecompiledLink(row(), { selectors: ['0xa9059cbb'] }), false, 'only in a Find similar search');
  assert.equal(W.wantsDecompiledLink(row({ verified: true }), q), false, 'verified: its source is there');
  assert.equal(W.wantsDecompiledLink(row({ match: 'clone' }), q), false, 'a clone runs another contract');
  assert.equal(W.wantsDecompiledLink(row({ extras: { bytecode: { analyzed: true, compilerSource: 'verified' } } }), q), false, 'a verified twin has the source');
  assert.equal(W.wantsDecompiledLink(row({ extras: { bytecode: { analyzed: false } } }), q), false, 'not analyzed: nothing to decompile yet');
  assert.equal(W.wantsDecompiledLink(row({ extras: {} }), q), false);
  assert.equal(W.codeHref(1, B), `#/contract/1/${B}?code=decompiled`);
  assert.equal(W.codeTabFromHash(`#/contract/1/${B.toUpperCase().replace('0X', '0x')}?code=listing`, 1, B), 'listing');
  assert.equal(W.codeTabFromHash(`#/contract/1/${B}?code=<script>`, 1, B), null);
  assert.equal(W.codeTabFromHash(`#/contract/8453/${B}?code=evm`, 1, B), null, 'another contract');
  assert.equal(W.fileName(`0x${'ab'.repeat(20)}`, 'decompiled'), `0x${'ab'.repeat(20)}.decompiled.sol`);
  assert.equal(W.fileName('../../etc/passwd', 'listing'), 'contract.listing.txt');
  assert.match(W.summaryLine({ language: 'vyper', functions: [{ selector: '0x1' }, { selector: null }], storage: [{}], events: [], stats: { ms: 1500 }, cached: true }), /^Vyper · 1 public function \+ 1 internal · 1 storage variable · 0 events · decompiled in 1\.5 s · from the cache$/);
  // the dispatcher is not an internal function (kind from the decompiler, else its name): a clone has none of either
  const fn = (selector: string | null, kind: string, name = 'f') => ({ selector, kind, name });
  assert.match(W.summaryLine({ language: 'solidity', functions: [fn('0x1', 'public'), fn(null, 'private'), fn(null, 'dispatcher', '__function_selector__')], storage: [], events: [] }), /^Solidity · 1 public function \+ 1 internal · 0 storage variables/);
  assert.match(W.summaryLine({ language: 'unknown', functions: [{ selector: null, name: '__function_selector__' }], storage: [], events: [] }), /^compiler unknown · 0 public functions · 0 storage variables/);
});

test('web: an incomplete result says why, counts what was not analyzed, offers more time; folds only when something folds', () => {
  const fn = (selector: string | null, kind: string, analyzed?: boolean, name = 'f') => ({ selector, kind, name, entry: 1, startLine: 1, endLine: 1, ...(analyzed === false ? { analyzed } : {}) });
  // cut short by the clock: the stubs are counted, and no storage or event count is claimed for them
  const cut = {
    language: 'vyper',
    complete: false,
    timedOut: true,
    stoppedBy: 'time',
    functions: [fn('0x1', 'public'), fn('0x2', 'public', false), fn('0x3', 'public', false), fn(null, 'private', false), fn(null, 'dispatcher', false, '__function_selector__')],
    storage: [],
    events: [],
    warnings: Array.from({ length: 11 }, (_, i) => `note ${i}`),
    reasons: ['deadline reached', '3 of 4 functions were not analyzed (deadline reached)'],
  };
  assert.match(W.summaryLine(cut), /^Vyper · 3 public functions \+ 1 internal · 3 of 4 functions not analyzed$/);
  const st = String(W.statusHtml('decompiled', cut, `0x${'ab'.repeat(20)}`));
  assert.match(st, /stopped at its time limit: 3 of 4 functions were not analyzed/);
  assert.match(st, /<ul class="bc-reasons"><li>deadline reached<\/li><li>3 of 4 functions were not analyzed \(deadline reached\)<\/li><\/ul>/, 'the reasons, first');
  assert.match(st, /data-bc-more>Try again with more time</);
  assert.match(st, new RegExp(`bytecode decompile 0x${'ab'.repeat(20)} --timeout 60000`));
  assert.match(st, /\+3 more/, '8 warnings shown, the rest counted');
  assert.doesNotMatch(st, /goto/, 'goto is not why it is incomplete');
  // something it could not follow: its reasons, no offer of more time
  const lost = { ...cut, timedOut: false, stoppedBy: undefined, functions: [fn('0x1', 'public')], warnings: [], reasons: ['some code was not explored', 'function transfer: some code was not explored'] };
  const s2 = String(W.statusHtml('decompiled', lost));
  assert.match(s2, /could not follow all of this contract/);
  assert.match(s2, /function transfer: some code was not explored/);
  assert.doesNotMatch(s2, /data-bc-more|time limit/);
  // the step budget (it grows with the time a run is given): more time is offered
  const stepped = { ...cut, timedOut: false, stoppedBy: 'steps', reasons: ['step budget of 3,000,000 instructions used up'] };
  assert.match(String(W.statusHtml('decompiled', stepped)), /stopped at its step budget: 3 of 4 functions were not analyzed/);
  assert.match(String(W.statusHtml('decompiled', stepped)), /data-bc-more/);
  // out of memory: said so, and more time is not offered (it would not help)
  const oom = { ...cut, timedOut: false, stoppedBy: 'memory', functions: [], reasons: undefined, warnings: ['The decompiler ran out of memory (512 MB) and was stopped'] };
  assert.match(String(W.statusHtml('decompiled', oom)), /ran out of memory and was stopped: nothing below is decompiled code/);
  assert.doesNotMatch(String(W.statusHtml('decompiled', oom)), /data-bc-more/);
  // a complete result printed partly with goto says so among its notes
  const ok = { ...cut, complete: true, timedOut: false, stoppedBy: undefined, reasons: undefined, warnings: ['function at 0x10: control flow printed with goto'] };
  assert.match(String(W.statusHtml('decompiled', ok)), /1 note from the decompiler \(1 printed with goto/);
  // Collapse all / Expand all only when a function folds
  assert.doesNotMatch(String(W.toolbarHtml('decompiled', cut, 0)), /data-bc-fold/);
  assert.match(String(W.toolbarHtml('decompiled', cut, 2)), /data-bc-fold="all"/);
  assert.match(String(W.toolbarHtml('decompiled', cut)), /data-bc-tolisting/, 'Show in listing stays');
});

test('web: the panel keeps the place in each view, writes ?code= to the address bar, announces a failed load, forgets detached panels', () => {
  const js = fs.readFileSync(`${webDir}bytecode/decompiled.js`, 'utf8');
  assert.match(js, /<p class="err" role="alert">/, 'a failed load is read out');
  assert.match(js, /st\.views\[shown\.tab\] = \{\s*scrollTop/, 'the place of the view left');
  assert.match(js, /history\.replaceState\(history\.state, '', want\)/, 'the open view in the address bar, the app\'s state kept');
  assert.match(js, /listen\(window, 'hashchange'/, 'a ?code= change for the contract on screen (a listener that stops with the module)');
  assert.match(js, /for \(const \[k, m\] of mounted\) if \(!m\.box\.isConnected\) mounted\.delete\(k\);/, 'detached panels are let go');
  assert.doesNotMatch(js, /BLAST_[A-Z_]+/, 'no server setting in what people read');
});

test('web: static rules for the Code panel: text nodes only for code, no inline handlers or styles, own imports, focusable while busy', () => {
  const js = fs.readFileSync(`${webDir}bytecode/decompiled.js`, 'utf8');
  const css = fs.readFileSync(`${webDir}bytecode/decompiled.css`, 'utf8');
  const main = fs.readFileSync(`${webDir}bytecode.js`, 'utf8');
  assert.doesNotMatch(js, /\binnerHTML\b|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(|createContextualFragment|DOMParser/, 'markup only through setHTML(html`…`); code lines as text nodes');
  assert.match(js, /node\.textContent = piece;/, 'each piece of a code line is a text node');
  assert.doesNotMatch(js, /\son[a-z]+\s*=\s*["'`$]/i, 'no on…= attributes');
  assert.doesNotMatch(js, /\sstyle\s*=\s*["'`$]/i, 'no style attributes (sizes go through the CSSOM)');
  assert.doesNotMatch(js, /<script/i);
  assert.doesNotMatch(js, /\.disabled = (true|false)/, 'busy + aria-disabled, never disabled');
  const imports = [...js.matchAll(/^import\s[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);
  assert.deepEqual(imports, ['../../lib.js']);
  assert.doesNotMatch(css, /@import|url\(/, 'the stylesheet loads nothing else');
  assert.match(css, /prefers-reduced-motion/);
  // the panel is part of the Bytecode section, its row badge named after the feature
  assert.match(main, /\$\{codePanel\(c, d\)\}/);
  assert.match(main, /wireCodePanel\(body\);/);
  assert.match(main, /registerRowBadge\(\{\n {2}id: 'bytecode:decompiled'/);
  // the tabs follow the ARIA tabs pattern; the viewer is labelled
  for (const s of ['role="tablist"', 'role="tab"', 'role="tabpanel"', 'aria-selected', 'aria-controls', "setAttribute('role', 'listbox')", 'aria-activedescendant', 'aria-live="polite"'])
    assert.ok(js.includes(s), s);
});

test('web: the evm view says which engine printed it (the disasm route\'s X-Disassembler and X-Disassembler-Note)', () => {
  const syntax = "wjmelements/evm's function syntax: each opcode with its arguments nested, JUMPDESTs as <pc>:.";
  assert.equal(W.evmHint('native', null), `${syntax} Printed by wjmelements/evm itself.`);
  assert.equal(
    W.evmHint('port', 'wjmelements/evm not used: not built: run npm run evm:build (needs git, make and a C compiler); disassembled by the TypeScript port'),
    `${syntax} Printed by its TypeScript port; not by wjmelements/evm itself: not built: run npm run evm:build (needs git, make and a C compiler).`,
  );
  assert.equal(W.evmHint('port', null), `${syntax} Printed by its TypeScript port.`);
  assert.equal(W.evmHint(null, null), syntax, 'a server without the header');
  assert.match(W.hintFor('listing', { text: '' }), /^pc in hex/);
  assert.match(W.hintFor('decompiled', { text: '', d: {} }), /^Select a line/);
  // the panel shows that line under every view, for what fetchView got (next test)
  const js = fs.readFileSync(fileURLToPath(new URL('../web/features/bytecode/decompiled.js', import.meta.url)), 'utf8');
  assert.match(js, /<p class="hint bc-hint">\$\{hintFor\(tab, got\)\}<\/p>/);
});

test("web: the route's engine headers reach the hint under the evm view (fetchView through api()'s onHeaders, mocked fetch)", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  let headers: Record<string, string> = {};
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return new Response('ADD(2,1)\n', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
  }) as typeof fetch;
  try {
    const syntax = "wjmelements/evm's function syntax: each opcode with its arguments nested, JUMPDESTs as <pc>:.";
    headers = { 'x-disassembler': 'native' };
    const native = await W.fetchView(1, T, 'evm', false);
    assert.deepEqual(native, { text: 'ADD(2,1)\n', engine: 'native', note: null });
    assert.equal(W.hintFor('evm', native), `${syntax} Printed by wjmelements/evm itself.`);
    headers = { 'x-disassembler': 'port', 'x-disassembler-note': 'wjmelements/evm not used: it did not finish within 2000 ms (killed); disassembled by the TypeScript port' };
    const viaPort = await W.fetchView(1, T, 'evm', false);
    assert.equal(W.hintFor('evm', viaPort), `${syntax} Printed by its TypeScript port; not by wjmelements/evm itself: it did not finish within 2000 ms (killed).`);
    assert.equal((await W.fetchView(1, T, 'listing', false)).engine, 'port');
    assert.deepEqual(asked, [`/api/bytecode/1/${T}/disasm?format=evm`, `/api/bytecode/1/${T}/disasm?format=evm`, `/api/bytecode/1/${T}/disasm?format=listing`]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
