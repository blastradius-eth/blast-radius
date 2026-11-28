/**
 * A small index for the public check's tests: every kind of answer on Ethereum, a match and a non-match on Arbitrum
 * One, one contract on OP Mainnet and Base, a match on Polygon PoS (which the public check must leave out), and
 * markers in the private and descriptive columns that must never reach the data file.
 *
 *   import { seed, ADDR } from './fixtures/public-check/seed.ts'    seed(d) on an open database (raw SQL only)
 *   node test/fixtures/public-check/seed.ts <file>                  a new database with the app's schema, seeded
 *
 * This module imports nothing from src/ statically (config.ts reads the environment when it loads).
 */
import type { DatabaseSync } from 'node:sqlite';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

export const ADDR = Object.freeze({
  // Ethereum
  vyper: A(0x1001), // verified Vyper 0.3.0 with a shared @nonreentrant key: vyper-2023, direct
  clone: A(0x1002), // EIP-1167 clone of `vyper`: clone
  proxy: A(0x1003), // unverified EIP-1967 proxy to `vyper`: proxy
  twin: A(0x1004), // unverified, the runtime code of `vyper`: same-code
  erc2771: A(0x2001), // verified Solidity inheriting ERC2771Context and Multicall: erc2771-multicall-2023, direct
  plain: A(0x3001), // verified Solidity, nothing: checked, no match
  unverified: A(0x4001), // unverified, code read: cannot be checked (unverified)
  unverifiedImpl: A(0x4003), // unverified implementation of the next two
  proxyToUnverified: A(0x4002), // unverified proxy to an unverified implementation: implementation-unverified
  verifiedProxyToUnverified: A(0x4004), // a verified proxy (its own source is the proxy) to it: implementation-unverified
  shell: A(0x4005), // a verified proxy the index found no implementation for (171 bytes, source with delegatecall): implementation-unverified
  shellTwin: A(0x4006), // unverified, the runtime code of `shell`: implementation-unverified
  proxyToProxy: A(0x4007), // unverified proxy to `verifiedProxyToUnverified`, itself a proxy: implementation-unverified
  vyperShell: A(0x4008), // a verified Vyper forwarder: raw_call, a live DELEGATECALL, 280 bytes: implementation-unverified
  lookupProxy: A(0x4009), // a verified proxy with a lookup layer, 1,065 bytes, no implementation found: implementation-unverified
  adminLike: A(0x3002), // verified, small, delegatecall in its source files but none in its analyzed code: checked, no match
  wallet: A(0x3003), // a verified DSProxy-like wallet, 2,143 bytes, a live DELEGATECALL to its owner's scripts: checked, no match
  queued: A(0x5001), // found, not read: not-read
  failed: A(0x5002), // the last read failed: read-failed
  nocode: A(0x5003), // no code: no-code
  // other chains
  arbVyper: A(0x6001), // Arbitrum One: verified Vyper 0.2.15 with the shared key: vyper-2023, direct
  arbPlain: A(0x6002), // Arbitrum One: verified, no match
  opPlain: A(0x7001), // OP Mainnet
  basePlain: A(0x8001), // Base
  polygonVyper: A(0x9001), // Polygon PoS: would match vyper-2023, but the public check does not cover the chain
  // nowhere
  absent: A(0xdead01),
});

/** Strings in columns the data file must never hold (source text, names, contacts, code hashes, kv, valuations). */
export const MARKERS = Object.freeze({
  source: 'PUBLIC_CHECK_SOURCE_MARKER',
  name: 'PublicCheckMarkerName',
  contact: 'security@public-check-marker.invalid',
  codeHash: 'c0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0de',
  kv: 'PUBLIC_CHECK_KV_MARKER',
});

/** fetched_at of every read row: the data file's reads run from READ_FIRST to READ_LAST. */
export const READ_FIRST = 1_795_000_000;
export const READ_LAST = 1_795_172_800; // two days later

type Row = {
  chain: number;
  address: string;
  status: string;
  verified: number | null;
  language?: string;
  version?: string;
  code?: string | null;
  /** contracts.code_size (bytes of runtime code); null when not given. */
  codeSize?: number;
  implementation?: string;
  proxyKind?: string;
  fetchedAt?: number | null;
  features?: string[];
  name?: string;
  contact?: string;
};

const ROWS: Row[] = [
  { chain: 1, address: ADDR.vyper, status: 'fetched', verified: 1, language: 'vyper', version: '0.3.0', code: MARKERS.codeHash, features: ['vy:nonreentrant', 'vy:nonreentrant-shared-key'], name: MARKERS.name, contact: MARKERS.contact },
  { chain: 1, address: ADDR.clone, status: 'clone', verified: 0, code: 'h-clone', implementation: ADDR.vyper, proxyKind: 'eip1167' },
  { chain: 1, address: ADDR.proxy, status: 'unverified', verified: 0, code: 'h-proxy', implementation: ADDR.vyper, proxyKind: 'eip1967' },
  { chain: 1, address: ADDR.twin, status: 'unverified', verified: 0, code: MARKERS.codeHash },
  { chain: 1, address: ADDR.erc2771, status: 'fetched', verified: 1, language: 'solidity', version: '0.8.19', code: 'h-2771', features: ['inherits:ERC2771Context', 'inherits:Multicall'] },
  // delegatecall in its source, but 5 KB of its own code: no proxy shell
  { chain: 1, address: ADDR.plain, status: 'fetched', verified: 1, language: 'solidity', version: '0.8.20', code: 'h-plain', codeSize: 5000, features: ['sol:delegatecall'] },
  { chain: 1, address: ADDR.unverified, status: 'unverified', verified: 0, code: 'h-unverified' },
  { chain: 1, address: ADDR.unverifiedImpl, status: 'unverified', verified: 0, code: 'h-impl' },
  { chain: 1, address: ADDR.proxyToUnverified, status: 'unverified', verified: 0, code: 'h-p2u', implementation: ADDR.unverifiedImpl, proxyKind: 'eip1967' },
  { chain: 1, address: ADDR.verifiedProxyToUnverified, status: 'fetched', verified: 1, language: 'solidity', version: '0.8.21', code: 'h-vp2u', implementation: ADDR.unverifiedImpl, proxyKind: 'eip1967' },
  // proxy shells (src/features/public-check/build.ts proxyShells), what runs their code, and one that is not a shell
  { chain: 1, address: ADDR.shell, status: 'fetched', verified: 1, language: 'solidity', version: '0.7.6', code: 'h-shell', codeSize: 171, features: ['sol:delegatecall'] },
  { chain: 1, address: ADDR.shellTwin, status: 'unverified', verified: 0, code: 'h-shell', codeSize: 171 },
  { chain: 1, address: ADDR.proxyToProxy, status: 'unverified', verified: 0, code: 'h-p2p', implementation: ADDR.verifiedProxyToUnverified, proxyKind: 'eip1967' },
  { chain: 1, address: ADDR.vyperShell, status: 'fetched', verified: 1, language: 'vyper', version: '0.3.7', code: 'h-vyper-shell', codeSize: 280, features: ['vy:raw-call', 'code:delegatecall', 'code:vyper:0.3.7'] },
  // a proxy that looks its implementation up (as Axelar's TokenManagerProxy does): over 1 KB, still a shell
  { chain: 1, address: ADDR.lookupProxy, status: 'fetched', verified: 1, language: 'solidity', version: '0.8.27', code: 'h-lookup-proxy', codeSize: 1065, features: ['sol:delegatecall', 'code:delegatecall', 'code:solc:0.8.27'] },
  { chain: 1, address: ADDR.adminLike, status: 'fetched', verified: 1, language: 'solidity', version: '0.8.20', code: 'h-admin', codeSize: 900, features: ['sol:delegatecall', 'code:solc:0.8.20'] },
  // 2 KB or more of code that delegates: no shell, matched on its own source (what the page says of larger contracts)
  { chain: 1, address: ADDR.wallet, status: 'fetched', verified: 1, language: 'solidity', version: '0.4.23', code: 'h-wallet', codeSize: 2143, features: ['sol:delegatecall', 'code:delegatecall', 'code:solc:0.4.23'] },
  { chain: 1, address: ADDR.queued, status: 'queued', verified: null, code: null, fetchedAt: null },
  { chain: 1, address: ADDR.failed, status: 'error', verified: null, code: null },
  { chain: 1, address: ADDR.nocode, status: 'nocode', verified: 0, code: null },
  { chain: 42161, address: ADDR.arbVyper, status: 'fetched', verified: 1, language: 'vyper', version: '0.2.15', code: 'h-arb-vyper', features: ['vy:nonreentrant-shared-key'] },
  { chain: 42161, address: ADDR.arbPlain, status: 'fetched', verified: 1, language: 'solidity', version: '0.8.20', code: 'h-arb-plain' },
  { chain: 10, address: ADDR.opPlain, status: 'fetched', verified: 1, language: 'solidity', version: '0.8.20', code: 'h-op' },
  { chain: 8453, address: ADDR.basePlain, status: 'fetched', verified: 1, language: 'solidity', version: '0.8.20', code: 'h-base' },
  { chain: 137, address: ADDR.polygonVyper, status: 'fetched', verified: 1, language: 'vyper', version: '0.3.0', code: 'h-poly', features: ['vy:nonreentrant-shared-key'] },
];

/** Seed an open database that has the app's schema (raw SQL only). */
export function seed(d: DatabaseSync): void {
  const ins = d.prepare(
    `INSERT INTO contracts(chain_id, address, status, discovered_at, fetched_at, verified, name, language, compiler_version, sources_hash, code_hash, code_size, implementation, proxy_kind, security_contact)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const feat = d.prepare('INSERT INTO features(chain_id, address, feature) VALUES (?, ?, ?)');
  let i = 0;
  for (const r of ROWS) {
    const fetchedAt = r.fetchedAt === undefined ? READ_FIRST + Math.round(((READ_LAST - READ_FIRST) * i) / (ROWS.length - 1)) : r.fetchedAt;
    i++;
    ins.run(
      r.chain,
      r.address,
      r.status,
      READ_FIRST - 100,
      fetchedAt,
      r.verified,
      r.name ?? (r.verified ? `Contract${i}` : null),
      r.language ?? null,
      r.version ?? null,
      r.verified ? `sources-${i}` : null,
      r.code ?? null,
      r.codeSize ?? null,
      r.implementation ?? null,
      r.proxyKind ?? null,
      r.contact ?? null,
    );
    for (const f of r.features ?? []) feat.run(r.chain, r.address, f);
  }
  // Ethereum's reads run from READ_FIRST (its first row) to READ_LAST (its last read row)
  d.prepare('UPDATE contracts SET fetched_at = ? WHERE chain_id = 1 AND address = ?').run(READ_LAST, ADDR.nocode);
  // verified source text and the private side of the index: none of it may reach the data file
  const text = Buffer.from(`# @nonreentrant("lock")\n# ${MARKERS.source}\n`);
  d.prepare("INSERT OR REPLACE INTO blobs(hash, size, data) VALUES ('blob-marker', ?, ?)").run(text.length, text);
  d.prepare("INSERT OR REPLACE INTO files(chain_id, address, path, hash) VALUES (1, ?, 'Pool.vy', 'blob-marker')").run(ADDR.vyper);
  d.prepare('INSERT OR REPLACE INTO kv(k, v, updated_at) VALUES (?, ?, 0)').run('price:marker', JSON.stringify(MARKERS.kv));
  // factory scans: what the data file reports as the blocks the index reflects
  const scan = d.prepare('INSERT INTO factory_scans(chain_id, address, scanned_at, to_block, children) VALUES (?, ?, ?, ?, ?)');
  scan.run(1, ADDR.vyper, READ_LAST, 21_000_100, 1);
  scan.run(1, ADDR.plain, READ_LAST, 21_000_200, 0);
  scan.run(1, ADDR.erc2771, READ_LAST, null, null); // a claimed scan that never finished: not counted
  scan.run(42161, ADDR.arbPlain, READ_LAST, 300_000_000, 0);
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw new Error('usage: node test/fixtures/public-check/seed.ts <file>');
  process.env.BLAST_DB = file;
  process.env.BLAST_FEATURES = 'none';
  const { loadFeatures } = await import('../../../src/core/features.ts');
  await loadFeatures();
  const db = await import('../../../src/db/db.ts');
  const d = db.openDb(file);
  seed(d);
  db.closeDb();
}
