/**
 * Contacts: tables and data access. Every table is prefixed contacts_ and created by migration 120 (idempotent DDL).
 *
 *   contacts_registry     manual entries: a team keyed by an exact (chain, address) or by a family key
 *                         (implementation, factory, code hash, deployer); chain 0 means every chain
 *   contacts_sources      cached Blockscout answers per address (address API, metadata service), with provenance
 *   contacts_deployers    who created each contract (deployer account, factory, tx), from Blockscout or Etherscan;
 *                         creation never changes, so rows are kept forever
 *   contacts_securitytxt  security.txt per domain: parsed file, raw text, where it was read, when, cache expiry
 */
import type { DatabaseSync } from 'node:sqlite';
import { now, stmt, tx } from '../../db/db.ts';
import { LIMITS, PUBLIC_DEPLOYERS, cleanNotes, cleanText, normalizeContact, normalizeKey, parseHttpsUrl, parseJson, isKeyKind, type KeyKind, type ManualContact } from './util.ts';
import type { SecurityTxt, SecurityTxtFetch, SecurityTxtStatus } from './securitytxt.ts';

export const MIGRATION_TABLES = `
CREATE TABLE IF NOT EXISTS contacts_registry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_kind TEXT NOT NULL CHECK (key_kind IN ('address', 'implementation', 'factory', 'code-hash', 'deployer')),
  chain_id INTEGER NOT NULL DEFAULT 0,
  key_value TEXT NOT NULL,
  team TEXT NOT NULL,
  website TEXT,
  contacts TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (key_kind, key_value, chain_id)
);
CREATE INDEX IF NOT EXISTS contacts_registry_team ON contacts_registry(team COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS contacts_registry_updated ON contacts_registry(updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS contacts_sources (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT,
  url TEXT,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  error TEXT,
  PRIMARY KEY (chain_id, address, source)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS contacts_sources_expiry ON contacts_sources(source, expires_at);

CREATE TABLE IF NOT EXISTS contacts_deployers (
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  deployer TEXT,
  factory TEXT,
  tx_hash TEXT,
  block INTEGER,
  source TEXT NOT NULL,
  url TEXT,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, address)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS contacts_deployers_deployer ON contacts_deployers(chain_id, deployer);
CREATE INDEX IF NOT EXISTS contacts_deployers_factory ON contacts_deployers(chain_id, factory);

CREATE TABLE IF NOT EXISTS contacts_securitytxt (
  domain TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  url TEXT,
  parsed TEXT,
  raw TEXT,
  error TEXT,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS contacts_securitytxt_expiry ON contacts_securitytxt(expires_at);
`;

export function migrateTables(db: DatabaseSync): void {
  db.exec(MIGRATION_TABLES);
}

/* ---------------------------------------------------------------- registry */

export type RegistryEntry = {
  id: number;
  kind: KeyKind;
  /** 0 = every chain. */
  chainId: number;
  key: string;
  team: string;
  website: string | null;
  contacts: ManualContact[];
  notes: string | null;
  createdAt: number;
  updatedAt: number;
};

type RegistryRow = {
  id: number;
  key_kind: KeyKind;
  chain_id: number;
  key_value: string;
  team: string;
  website: string | null;
  contacts: string;
  notes: string | null;
  created_at: number;
  updated_at: number;
};

const fromRow = (r: RegistryRow): RegistryEntry => ({
  id: r.id,
  kind: r.key_kind,
  chainId: r.chain_id,
  key: r.key_kind === 'code-hash' ? `0x${r.key_value}` : r.key_value,
  team: r.team,
  website: r.website,
  contacts: parseJson<ManualContact[]>(r.contacts, []),
  notes: r.notes,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** What a registry write needs, already validated. */
export type RegistryInput = { kind: KeyKind; chainId: number; key: string; team: string; website: string | null; contacts: ManualContact[]; notes: string | null };

/**
 * Validate an untrusted registry entry (HTTP body, import file, CLI). `chainOk` decides which chain ids exist (0 is
 * always allowed: every chain). Returns the clean entry or every problem found.
 */
export function validateEntry(b: unknown, chainOk: (id: number) => boolean): { ok: true; entry: RegistryInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { ok: false, errors: ['an entry must be a JSON object'] };
  const o = b as Record<string, unknown>;
  const kind = o.kind ?? 'address';
  if (!isKeyKind(kind)) errors.push('kind must be one of address, implementation, factory, code-hash, deployer');
  const chainId = o.chainId === undefined || o.chainId === null || o.chainId === '' ? 1 : Number(o.chainId);
  if (!Number.isInteger(chainId) || chainId < 0 || (chainId !== 0 && !chainOk(chainId))) errors.push('chainId must be a known chain id, or 0 for every chain');
  const key = isKeyKind(kind) ? normalizeKey(kind, o.key) : null;
  if (isKeyKind(kind) && !key) errors.push(kind === 'code-hash' ? 'key must be a 32-byte code hash (64 hex characters)' : 'key must be a 0x address (40 hex characters)');
  // Anyone deploys through a public CREATE2 deployer: as a family key it would name the team of strangers' contracts.
  if ((kind === 'factory' || kind === 'deployer') && key && PUBLIC_DEPLOYERS.has(key))
    errors.push(`${key} is a public CREATE2 deployer (${PUBLIC_DEPLOYERS.get(key)}): anyone deploys through it, so it cannot name a team; key the entry by the contract, its implementation or the account that deployed it`);
  const team = cleanText(o.team, LIMITS.team + 1);
  if (!team) errors.push('team is required');
  else if (team.length > LIMITS.team) errors.push(`team is longer than ${LIMITS.team} characters`);
  let website: string | null = null;
  if (o.website !== undefined && o.website !== null && o.website !== '') {
    website = parseHttpsUrl(o.website, LIMITS.website);
    if (!website) errors.push(`website must be an https URL of at most ${LIMITS.website} characters`);
  }
  const contacts: ManualContact[] = [];
  if (o.contacts !== undefined && o.contacts !== null) {
    if (!Array.isArray(o.contacts)) errors.push('contacts must be a list');
    else if (o.contacts.length > LIMITS.contactsPerEntry) errors.push(`at most ${LIMITS.contactsPerEntry} contacts per entry`);
    else
      o.contacts.forEach((c, i) => {
        const r = normalizeContact(c);
        if (r.ok) {
          if (!contacts.some((x) => x.kind === r.contact.kind && x.value.toLowerCase() === r.contact.value.toLowerCase())) contacts.push(r.contact);
        } else errors.push(`contact ${i + 1}: ${r.error}`);
      });
  }
  if (typeof o.notes === 'string' && o.notes.length > LIMITS.notes) errors.push(`notes is longer than ${LIMITS.notes} characters`);
  const notes = cleanNotes(o.notes) || null;
  if (errors.length || !isKeyKind(kind) || !key) return { ok: false, errors };
  return { ok: true, entry: { kind, chainId, key, team, website, contacts, notes } };
}

const storedKey = (e: Pick<RegistryInput, 'kind' | 'key'>) => (e.kind === 'code-hash' ? e.key.replace(/^0x/, '') : e.key);

export function getEntry(id: number): RegistryEntry | null {
  const r = stmt('SELECT * FROM contacts_registry WHERE id = ?').get(id) as RegistryRow | undefined;
  return r ? fromRow(r) : null;
}

export function findEntry(kind: KeyKind, key: string, chainId: number): RegistryEntry | null {
  const r = stmt('SELECT * FROM contacts_registry WHERE key_kind = ? AND key_value = ? AND chain_id = ?').get(kind, storedKey({ kind, key }), chainId) as RegistryRow | undefined;
  return r ? fromRow(r) : null;
}

/** Entries for one key on a chain: the chain's own entry first, then the every-chain (0) entry. */
export function entriesFor(kind: KeyKind, key: string, chainId: number): RegistryEntry[] {
  const rows = stmt('SELECT * FROM contacts_registry WHERE key_kind = ? AND key_value = ? AND chain_id IN (?, 0) ORDER BY chain_id DESC').all(
    kind,
    storedKey({ kind, key }),
    chainId,
  ) as RegistryRow[];
  return rows.map(fromRow);
}

export class RegistryConflict extends Error {
  existingId: number;
  constructor(id: number) {
    super(`an entry for this key already exists (id ${id}); edit it instead`);
    this.existingId = id;
  }
}

export function createEntry(e: RegistryInput): RegistryEntry {
  const existing = findEntry(e.kind, e.key, e.chainId);
  if (existing) throw new RegistryConflict(existing.id);
  const t = now();
  const r = stmt(
    'INSERT INTO contacts_registry(key_kind, chain_id, key_value, team, website, contacts, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
  ).get(e.kind, e.chainId, storedKey(e), e.team, e.website, JSON.stringify(e.contacts), e.notes, t, t) as { id: number };
  return getEntry(r.id)!;
}

/** Replace an entry's fields (its key may change too, unless another entry already has that key). */
export function updateEntry(id: number, e: RegistryInput): RegistryEntry | null {
  if (!getEntry(id)) return null;
  const other = findEntry(e.kind, e.key, e.chainId);
  if (other && other.id !== id) throw new RegistryConflict(other.id);
  stmt('UPDATE contacts_registry SET key_kind = ?, chain_id = ?, key_value = ?, team = ?, website = ?, contacts = ?, notes = ?, updated_at = ? WHERE id = ?').run(
    e.kind,
    e.chainId,
    storedKey(e),
    e.team,
    e.website,
    JSON.stringify(e.contacts),
    e.notes,
    now(),
    id,
  );
  return getEntry(id);
}

export function deleteEntry(id: number): boolean {
  return Number(stmt('DELETE FROM contacts_registry WHERE id = ?').run(id).changes) > 0;
}

/** Insert, or update the entry with the same key. Used by import and `contacts add`. */
export function upsertEntry(e: RegistryInput): { entry: RegistryEntry; created: boolean } {
  const existing = findEntry(e.kind, e.key, e.chainId);
  if (!existing) return { entry: createEntry(e), created: true };
  return { entry: updateEntry(existing.id, e)!, created: false };
}

/**
 * Search team, key, website, notes, and each contact's value and note (case-insensitive substring; the contacts
 * column is searched value by value through json_each, never as raw JSON, so "kind" or a quote matches nothing).
 * Newest first.
 */
export function listEntries(opts: { q?: string; kind?: KeyKind; chainId?: number; limit?: number; offset?: number } = {}): { entries: RegistryEntry[]; total: number } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  const q = cleanText(opts.q, LIMITS.search).toLowerCase();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(
      `(lower(team) LIKE ? ESCAPE '\\' OR key_value LIKE ? ESCAPE '\\' OR lower(COALESCE(website, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(notes, '')) LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(contacts) THEN contacts ELSE '[]' END) j
                   WHERE lower(COALESCE(json_extract(j.value, '$.value'), '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(json_extract(j.value, '$.note'), '')) LIKE ? ESCAPE '\\'))`,
    );
    params.push(like, like.replace(/^%0x/, '%'), like, like, like, like);
  }
  if (opts.kind) {
    where.push('key_kind = ?');
    params.push(opts.kind);
  }
  if (opts.chainId !== undefined) {
    where.push('chain_id = ?');
    params.push(opts.chainId);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 100)));
  const offset = Math.max(0, Math.min(1_000_000, Math.floor(Number(opts.offset) || 0)));
  const total = (stmt(`SELECT COUNT(*) n FROM contacts_registry ${w}`).get(...params) as { n: number }).n;
  const rows = stmt(`SELECT * FROM contacts_registry ${w} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as RegistryRow[];
  return { entries: rows.map(fromRow), total };
}

export const EXPORT_FORMAT = 'blast-radius-contacts';

/** Every entry, in a file `importEntries` reads back. */
export function exportEntries() {
  const rows = stmt('SELECT * FROM contacts_registry ORDER BY id').all() as RegistryRow[];
  return {
    format: EXPORT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    entries: rows.map(fromRow).map(({ id: _id, createdAt: _c, ...e }) => e),
  };
}

export type ImportReport = { created: number; updated: number; removed: number; errors: { index: number; errors: string[] }[] };

/**
 * Import entries (an export file, or a bare list). Valid entries are upserted by key in one transaction; invalid
 * ones are reported and skipped. replace: true deletes every existing entry first (only when at least one entry is
 * valid, so a bad file cannot empty the registry).
 */
export function importEntries(body: unknown, chainOk: (id: number) => boolean, opts: { replace?: boolean } = {}): ImportReport {
  const list = Array.isArray(body) ? body : body && typeof body === 'object' && Array.isArray((body as { entries?: unknown }).entries) ? (body as { entries: unknown[] }).entries : null;
  if (!list) throw Object.assign(new Error('send a list of entries, or an export file {"entries": [...]}'), { status: 400 });
  if (list.length > LIMITS.importEntries) throw Object.assign(new Error(`at most ${LIMITS.importEntries} entries per import`), { status: 400 });
  const report: ImportReport = { created: 0, updated: 0, removed: 0, errors: [] };
  const valid: RegistryInput[] = [];
  list.forEach((x, index) => {
    const r = validateEntry(x, chainOk);
    if (r.ok) valid.push(r.entry);
    else report.errors.push({ index, errors: r.errors.slice(0, 5) });
  });
  tx(() => {
    if (opts.replace && valid.length) report.removed = Number(stmt('DELETE FROM contacts_registry').run().changes);
    for (const e of valid) {
      const { created } = upsertEntry(e);
      if (created) report.created++;
      else report.updated++;
    }
  });
  report.errors = report.errors.slice(0, 50);
  return report;
}

/* ----------------------------------------------------------------- sources */

export type SourceName = 'blockscout-address' | 'blockscout-metadata';
export type SourceRow = { status: 'ok' | 'empty' | 'error'; data: unknown; url: string | null; fetchedAt: number; expiresAt: number; error: string | null };

export function getSource(chainId: number, address: string, source: SourceName): SourceRow | null {
  const r = stmt('SELECT status, data, url, fetched_at, expires_at, error FROM contacts_sources WHERE chain_id = ? AND address = ? AND source = ?').get(chainId, address, source) as
    | { status: SourceRow['status']; data: string | null; url: string | null; fetched_at: number; expires_at: number; error: string | null }
    | undefined;
  return r ? { status: r.status, data: parseJson(r.data, null), url: r.url, fetchedAt: r.fetched_at, expiresAt: r.expires_at, error: r.error } : null;
}

export function putSource(chainId: number, address: string, source: SourceName, row: { status: SourceRow['status']; data?: unknown; url: string | null; ttlSec: number; error?: string | null }): void {
  const t = now();
  stmt(
    `INSERT INTO contacts_sources(chain_id, address, source, status, data, url, fetched_at, expires_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chain_id, address, source) DO UPDATE SET status = excluded.status, data = excluded.data, url = excluded.url,
       fetched_at = excluded.fetched_at, expires_at = excluded.expires_at, error = excluded.error`,
  ).run(chainId, address, source, row.status, row.data === undefined ? null : JSON.stringify(row.data), row.url, t, t + row.ttlSec, row.error ? cleanText(row.error, 300) : null);
}

export const isFresh = (row: { expiresAt: number } | null, at = now()) => !!row && row.expiresAt > at;

/**
 * Every cached Blockscout tag set that names a website, on any chain (what the team directory in resolve.ts reads):
 * one pass over the cache, narrowed in SQL to the answers that carry a website at all.
 */
export function taggedWebsites(): { chainId: number; address: string; tags: unknown }[] {
  const rows = stmt(
    `SELECT chain_id, address, data FROM contacts_sources WHERE source = 'blockscout-metadata' AND status = 'ok' AND data LIKE '%"website":"https:%'`,
  ).all() as { chain_id: number; address: string; data: string | null }[];
  return rows.map((r) => ({ chainId: r.chain_id, address: r.address, tags: parseJson<unknown>(r.data, null) }));
}

/** Every registry entry (the team directory reads their teams, websites and contacts). */
export function allEntries(): RegistryEntry[] {
  return (stmt('SELECT * FROM contacts_registry ORDER BY id').all() as RegistryRow[]).map(fromRow);
}

/* --------------------------------------------------------------- deployers */

/** Who created a contract. `source` 'sourcify': read from Sourcify's cached answer (its deployment), never stored here. */
export type CreationRow = { deployer: string | null; factory: string | null; txHash: string | null; block: number | null; source: 'etherscan' | 'blockscout' | 'sourcify'; url: string | null; fetchedAt: number };

export function getCreation(chainId: number, address: string): CreationRow | null {
  const r = stmt('SELECT deployer, factory, tx_hash, block, source, url, fetched_at FROM contacts_deployers WHERE chain_id = ? AND address = ?').get(chainId, address) as
    | { deployer: string | null; factory: string | null; tx_hash: string | null; block: number | null; source: CreationRow['source']; url: string | null; fetched_at: number }
    | undefined;
  return r ? { deployer: r.deployer, factory: r.factory, txHash: r.tx_hash, block: r.block, source: r.source, url: r.url, fetchedAt: r.fetched_at } : null;
}

/** Record who created a contract. Creation never changes, so a row is only replaced by a more complete one. */
export function putCreation(chainId: number, address: string, c: Omit<CreationRow, 'fetchedAt'>): void {
  stmt(
    `INSERT INTO contacts_deployers(chain_id, address, deployer, factory, tx_hash, block, source, url, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chain_id, address) DO UPDATE SET deployer = COALESCE(excluded.deployer, deployer), factory = COALESCE(excluded.factory, factory),
       tx_hash = COALESCE(excluded.tx_hash, tx_hash), block = COALESCE(excluded.block, block), source = excluded.source, url = excluded.url, fetched_at = excluded.fetched_at
     WHERE contacts_deployers.deployer IS NULL OR excluded.deployer IS NOT NULL`,
  ).run(chainId, address, c.deployer, c.factory, c.txHash, c.block, c.source, c.url, now());
}

/** How many indexed contracts the same account created on this chain (the deployer cluster size). */
export function clusterSize(chainId: number, deployer: string): number {
  return (stmt('SELECT COUNT(*) n FROM contacts_deployers WHERE chain_id = ? AND deployer = ?').get(chainId, deployer) as { n: number }).n;
}

/** A few other contracts created by the same account (for the drawer). */
export function clusterSample(chainId: number, deployer: string, except: string, limit = 5): string[] {
  return (stmt('SELECT address FROM contacts_deployers WHERE chain_id = ? AND deployer = ? AND address != ? LIMIT ?').all(chainId, deployer, except, limit) as { address: string }[]).map(
    (r) => r.address,
  );
}

/* ------------------------------------------------------------ security.txt */

export type SecurityTxtRow = { domain: string; status: SecurityTxtStatus; url: string | null; parsed: SecurityTxt | null; error: string | null; fetchedAt: number; expiresAt: number };

const SECURITY_TXT_TTL: Record<SecurityTxtStatus, number> = {
  ok: 7 * 86400,
  'not-found': 3 * 86400,
  invalid: 3 * 86400,
  blocked: 7 * 86400,
  /** Network trouble or a slow site: retried soon (jobs and explicit lookups retry it at once). */
  error: 3600,
};

export function getSecurityTxt(domain: string): SecurityTxtRow | null {
  const r = stmt('SELECT domain, status, url, parsed, error, fetched_at, expires_at FROM contacts_securitytxt WHERE domain = ?').get(domain) as
    | { domain: string; status: SecurityTxtStatus; url: string | null; parsed: string | null; error: string | null; fetched_at: number; expires_at: number }
    | undefined;
  return r ? { domain: r.domain, status: r.status, url: r.url, parsed: parseJson<SecurityTxt | null>(r.parsed, null), error: r.error, fetchedAt: r.fetched_at, expiresAt: r.expires_at } : null;
}

export function getSecurityTxtRaw(domain: string): string | null {
  return (stmt('SELECT raw FROM contacts_securitytxt WHERE domain = ?').get(domain) as { raw: string | null } | undefined)?.raw ?? null;
}

export function putSecurityTxt(f: SecurityTxtFetch): SecurityTxtRow {
  const t = now();
  stmt(
    `INSERT INTO contacts_securitytxt(domain, status, url, parsed, raw, error, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET status = excluded.status, url = excluded.url, parsed = excluded.parsed, raw = excluded.raw,
       error = excluded.error, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`,
  ).run(f.domain, f.status, f.url, f.parsed ? JSON.stringify(f.parsed) : null, f.raw, f.error ? cleanText(f.error, 300) : null, t, t + SECURITY_TXT_TTL[f.status]);
  return getSecurityTxt(f.domain)!;
}
