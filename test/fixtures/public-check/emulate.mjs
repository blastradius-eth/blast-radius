// Serves a staged Build Output API directory (.vercel/output) on a loopback port, the way the stage expects Vercel to
// (tests and dry runs only; never deployed): config.json's routes in order (headers with continue, the 405 rule for
// the page's files), then the filesystem: static/ for GET and HEAD ('/' is index.html), and the one function for
// /api/check, called as Vercel's Node.js launcher does, with the plain (req, res) and helpers off. Like Vercel, it
// overwrites X-Forwarded-For with the client's address. Anything else: 404. FAKE_BROKEN_FUNCTION=1: the function
// answers 500.
//   node emulate.mjs <.vercel/output> <port file>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [out, portFile] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(path.join(out, 'config.json'), 'utf8'));
const funcDir = path.join(out, 'functions', 'api', 'check.func');
const vc = JSON.parse(fs.readFileSync(path.join(funcDir, '.vc-config.json'), 'utf8'));
const fn = (await import(pathToFileURL(path.join(funcDir, vc.handler)).href)).default;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const server = http.createServer((req, res) => {
  const p = (req.url ?? '/').split('?')[0];
  const headers = {};
  for (const r of config.routes) {
    if (r.handle) break;
    if (!new RegExp(`^${r.src}$`).test(p)) continue;
    if (r.methods && !r.methods.includes(req.method)) continue;
    Object.assign(headers, r.headers ?? {});
    if (r.status) {
      res.writeHead(r.status, headers);
      return res.end();
    }
    if (!r.continue) break;
  }
  const file = p === '/' ? 'index.html' : p.slice(1);
  const onDisk = path.join(out, 'static', file);
  if (!file.split('/').includes('..') && fs.existsSync(onDisk) && fs.statSync(onDisk).isFile() && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { ...headers, 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    return res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(onDisk));
  }
  if (p === '/api/check') {
    // a deployment whose function is broken, for the test that the deploy script then refuses to promote it
    if (process.env.FAKE_BROKEN_FUNCTION === '1') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      return res.end('FUNCTION_INVOCATION_FAILED (emulated)');
    }
    req.headers['x-forwarded-for'] = req.socket.remoteAddress ?? '';
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    return fn(req, res);
  }
  res.writeHead(404, { ...headers, 'content-type': 'text/plain; charset=utf-8' });
  res.end('The page could not be found (emulated NOT_FOUND)');
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
