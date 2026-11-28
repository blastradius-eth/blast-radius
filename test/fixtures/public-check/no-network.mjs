// Loaded with `node --import` before the CLI in a test's child: every way out of the process is refused and recorded
// in $NO_NETWORK_LOG (one line per attempt): fetch, http(s) requests, sockets (net, tls), DNS, UDP and child
// processes. The test then checks the log is empty.
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

const log = process.env.NO_NETWORK_LOG;
const record = (what) => {
  if (log) fs.appendFileSync(log, `${what}\n`);
};
const refuse = (what) =>
  function refused() {
    record(what);
    throw new Error(`network blocked in this test: ${what}`);
  };

globalThis.fetch = async () => {
  record('fetch');
  throw new Error('network blocked in this test: fetch');
};
net.Socket.prototype.connect = refuse('net.Socket.connect');
net.connect = net.createConnection = refuse('net.connect');
tls.connect = refuse('tls.connect');
http.request = http.get = refuse('http.request');
https.request = https.get = refuse('https.request');
dns.lookup = refuse('dns.lookup');
dns.resolve = refuse('dns.resolve');
dns.promises.lookup = refuse('dns.promises.lookup');
dgram.createSocket = refuse('dgram.createSocket');
for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[k] = refuse(`child_process.${k}`);
// named imports of builtins (import { spawn } from 'node:child_process') see the replacements too
syncBuiltinESMExports();
