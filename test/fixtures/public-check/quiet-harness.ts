/**
 * Runs the public check's handler on every path in a process of its own (test/public-check-server.test.ts), and records
 * anything it prints (console, stdout, stderr), any file it writes and anything that escapes it (uncaught exceptions,
 * unhandled rejections). The findings go to the file named by argv[3], written after the handler is done; this process
 * itself prints nothing, so the test can also require its stdout and stderr to be empty.
 *   node quiet-harness.ts <public-check-index.json> <findings.json> <address>
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';

const [indexFile, findingsFile, address] = process.argv.slice(2);
const FORWARDED_IP = '203.0.113.77';
const printed: string[] = [];
const written: string[] = [];
const escaped: string[] = [];
const con = console as unknown as Record<string, (...a: unknown[]) => void>;
for (const k of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table']) con[k] = (...a: unknown[]) => void printed.push(`console.${k}: ${a.map(String).join(' ')}`);
const realStdout = process.stdout.write.bind(process.stdout);
const realStderr = process.stderr.write.bind(process.stderr);
process.stdout.write = ((c: unknown) => (printed.push(`stdout: ${String(c)}`), true)) as typeof process.stdout.write;
process.stderr.write = ((c: unknown) => (printed.push(`stderr: ${String(c)}`), true)) as typeof process.stderr.write;
process.on('uncaughtException', (e) => void escaped.push(`uncaught: ${String((e as Error)?.message)}`));
process.on('unhandledRejection', (e) => void escaped.push(`unhandled: ${String((e as Error)?.message)}`));

const { createHandler } = await import('../../../src/features/public-check/server/handler.ts');
const { createLimiter } = await import('../../../src/features/public-check/server/limit.ts');
const { parseIndex } = await import('../../../src/features/public-check/server/lookup.ts');
const { pageAssets } = await import('../../../src/features/public-check/server/serve.ts');
const index = parseIndex(fs.readFileSync(indexFile));
const assets = pageAssets(index);

// from here on, record any file write (the handler must make none)
const fsAny = fs as unknown as Record<string, unknown>;
const saved = new Map<string, unknown>();
for (const k of ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream', 'mkdir', 'mkdirSync', 'rm', 'rmSync', 'unlink', 'unlinkSync', 'rename', 'renameSync', 'copyFile', 'copyFileSync']) {
  saved.set(k, fsAny[k]);
  fsAny[k] = (...a: unknown[]) => {
    written.push(`fs.${k}(${String(a[0])})`);
    throw new Error('no file writes in the public server');
  };
}

const listen = (h: http.RequestListener) =>
  new Promise<http.Server>((resolve) => {
    const s = http.createServer(h);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
const servers = {
  plain: await listen(createHandler({ index, assets })),
  proxied: await listen(createHandler({ index, assets, trustProxy: true })),
  limited: await listen(createHandler({ index, limiter: createLimiter({ perWindow: 1 }) })),
  broken: await listen(
    createHandler({
      index,
      limiter: {
        take: () => {
          throw new Error(`the limiter broke while counting ${address}`);
        },
        size: () => 0,
      },
    }),
  ),
};
const port = (s: http.Server) => (s.address() as net.AddressInfo).port;

type Ask = { name: string; server: keyof typeof servers; method: string; path: string; headers?: Record<string, string>; body?: string };
const json = { 'content-type': 'application/json' };
const asks: Ask[] = [
  { name: 'page', server: 'plain', method: 'GET', path: '/' },
  { name: 'page HEAD', server: 'plain', method: 'HEAD', path: '/' },
  { name: 'script', server: 'plain', method: 'GET', path: '/page.js' },
  { name: 'page POST', server: 'plain', method: 'POST', path: '/', headers: json, body: JSON.stringify({ address }) },
  { name: 'unknown', server: 'plain', method: 'GET', path: `/api/${address}` },
  { name: 'GET check', server: 'plain', method: 'GET', path: `/api/check?address=${address}` },
  { name: 'check', server: 'plain', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address }) },
  { name: 'check one chain', server: 'plain', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address, chain: 'arbitrum' }) },
  { name: 'text/plain', server: 'plain', method: 'POST', path: '/api/check', headers: { 'content-type': 'text/plain' }, body: address },
  { name: 'form', server: 'plain', method: 'POST', path: '/api/check', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `address=${address}` },
  { name: 'oversize', server: 'plain', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address, pad: 'x'.repeat(2000) }) },
  { name: 'bad JSON', server: 'plain', method: 'POST', path: '/api/check', headers: json, body: `{"address": "${address}"` },
  { name: 'extra field', server: 'plain', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address, [address]: 1 }) },
  { name: 'bad address', server: 'plain', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address: `${address}00` }) },
  { name: 'bad chain', server: 'plain', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address, chain: address }) },
  { name: 'proxied check', server: 'proxied', method: 'POST', path: '/api/check', headers: { ...json, 'x-forwarded-for': FORWARDED_IP }, body: JSON.stringify({ address }) },
  { name: 'limited 1', server: 'limited', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address }) },
  { name: 'limited 2', server: 'limited', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address }) },
  { name: 'internal error', server: 'broken', method: 'POST', path: '/api/check', headers: json, body: JSON.stringify({ address }) },
];

const answers: { name: string; status: number; body: string; headers: http.IncomingHttpHeaders }[] = [];
for (const a of asks) {
  const r = await new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: port(servers[a.server]), method: a.method, path: a.path, headers: a.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.end(a.body);
  });
  answers.push({ name: a.name, ...r });
}

/** Raw sockets: malformed HTTP, a body cut off mid-way, a body that never finishes arriving. */
const raw = (send: (s: net.Socket) => void, waitMs: number) =>
  new Promise<string>((resolve) => {
    const s = net.connect(port(servers.plain), '127.0.0.1', () => send(s));
    let got = '';
    s.on('data', (c) => (got += c.toString('utf8')));
    s.on('error', () => {});
    s.on('close', () => resolve(got));
    setTimeout(() => s.destroy(), waitMs);
  });
const garbage = await raw((s) => s.write(`GARBAGE ${address} \u0000\r\n\r\n`), 500);
const cut = await raw((s) => {
  s.write(`POST /api/check HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"address": "${address}`);
  setTimeout(() => s.destroy(), 50);
}, 300);
const slow = await raw((s) => s.write(`POST /api/check HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 60\r\n\r\n{"address": "${address.slice(0, 10)}`), 6_500);
await new Promise((r) => setTimeout(r, 200));

for (const s of Object.values(servers)) s.close();
for (const [k, v] of saved) fsAny[k] = v;
process.stdout.write = realStdout;
process.stderr.write = realStderr;
fs.writeFileSync(findingsFile, JSON.stringify({ printed, written, escaped, answers, raw: { garbage, cut, slow } }));
process.exit(0);
