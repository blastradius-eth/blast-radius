/**
 * Cases: the data model, validation and every write. Each write runs in one transaction together with the log entry
 * it appends, so the hash-chained log (chain.ts) always describes the state exactly.
 *
 * Case data is embargoed vulnerability information. Error messages here never echo stored values (titles, notes,
 * contacts, addresses), only field names and limits, because the HTTP layer sends them to clients and logs 5xx ones.
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { httpError } from '../../core/registry.ts';
import { getBlob, now, putBlob, sha256, stmt, tx } from '../../db/db.ts';
import { addColumnIfMissing } from '../../db/migrations.ts';
import * as engine from '../../query/engine.ts';
import { parseChain } from '../../chains.ts';
import { canonicalJson } from '../../util/json.ts';
import { GENESIS, committedBody, entryHash, newSalt, verifyEntries, type Body, type Salts, type StoredEntry, type VerifyResult } from './chain.ts';
import { incompleteAtCommit, missingAnswers, recentValuation, uncachedAtCommit } from './stored.ts';

/* ------------------------------------------------------------------ vocabulary and limits */

export const STATUSES = ['draft', 'notifying', 'mitigating', 'disclosed', 'closed'] as const;
export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const TARGET_STATUSES = ['new', 'contacted', 'acknowledged', 'mitigated', 'unreachable', 'declined', 'not-affected'] as const;
export const MITIGATIONS = ['patched', 'paused', 'migrated', 'funds-moved', 'upgraded'] as const;
/** Entries a person adds. */
export const MANUAL_KINDS = ['contact-attempt', 'response', 'note', 'disclosure'] as const;
/** Entries the feature appends on every state change. */
export const AUTO_KINDS = ['case-created', 'case-updated', 'status-changed', 'targets-added', 'target-updated', 'revalue'] as const;

export type Status = (typeof STATUSES)[number];
export type Severity = (typeof SEVERITIES)[number];
export type TargetStatus = (typeof TARGET_STATUSES)[number];
export type Mitigation = (typeof MITIGATIONS)[number];
export type ManualKind = (typeof MANUAL_KINDS)[number];

export const LIMITS = Object.freeze({
  title: 200,
  summaryBytes: 20 * 1024,
  notesBytes: 5 * 1024,
  textBytes: 5 * 1024,
  team: 120,
  actor: 64,
  channel: 40,
  outcome: 200,
  contactTo: 300,
  url: 500,
  /** Targets in one case, and in one request. */
  targets: 5000,
  /** Canonical JSON of a manual entry's body. */
  manualBodyBytes: 16 * 1024,
});

/** Statuses where a case is still being worked (the nav badge counts their 'new' targets). */
export const OPEN_STATUSES: readonly Status[] = ['draft', 'notifying', 'mitigating', 'disclosed'];
/** The public log shows contents (minus private fields) only in these. */
export const PUBLIC_STATUSES: readonly Status[] = ['disclosed', 'closed'];

/** Fields of manual entries that hold private data: committed (salted hash) in the published log, never shown. */
export const PRIVATE_FIELDS: Record<string, string[]> = {
  'case-created': ['summary'],
  'case-updated': ['summary'],
  'target-updated': ['notes', 'team', 'contacts'],
  'contact-attempt': ['to', 'note'],
  response: ['text', 'from'],
  note: ['text'],
  disclosure: [],
};

/** Contact attempt outcomes (an enum, so no contact detail can end up in the published log by way of this field). */
export const OUTCOMES = ['sent', 'delivered', 'bounced', 'no-response', 'replied', 'failed', 'other'] as const;
/** A channel name: letters, digits, space . _ - (no @, : or /, so no address or link fits in it). */
const CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;

/* ------------------------------------------------------------------ schema */

export const MIGRATIONS = [
  {
    id: '110-cases-tables',
    up: (db: DatabaseSync) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS cases (
          id TEXT PRIMARY KEY,                  -- 'case_' + 16 random base32 characters
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',     -- private, never published
          severity TEXT NOT NULL,               -- critical | high | medium | low
          status TEXT NOT NULL,                 -- draft | notifying | mitigating | disclosed | closed
          embargo_until INTEGER,                -- unix seconds, or NULL
          public_slug TEXT NOT NULL,            -- 26 random base32 characters: the public log's address
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          disclosed_at INTEGER,                 -- when the current disclosure began (NULL unless disclosed/closed)
          closed_at INTEGER,
          log_seq INTEGER NOT NULL DEFAULT 0,   -- seq of the last log entry
          log_head TEXT                         -- hash of the last log entry
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX IF NOT EXISTS cases_slug ON cases(public_slug);
        CREATE INDEX IF NOT EXISTS cases_updated ON cases(updated_at DESC);
        CREATE INDEX IF NOT EXISTS cases_status ON cases(status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS cases_severity ON cases(severity, updated_at DESC);

        CREATE TABLE IF NOT EXISTS cases_sources (
          case_id TEXT NOT NULL,
          commitment_id TEXT NOT NULL,
          list_hash TEXT NOT NULL,
          generated_at INTEGER,
          chains TEXT NOT NULL DEFAULT '[]',    -- JSON chain ids
          blocks TEXT NOT NULL DEFAULT '{}',    -- JSON {"<chainId>": block | null}
          row_count INTEGER NOT NULL DEFAULT 0, -- rows in the committed list
          added_at INTEGER NOT NULL,
          PRIMARY KEY (case_id, commitment_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS cases_sources_commitment ON cases_sources(commitment_id);

        CREATE TABLE IF NOT EXISTS cases_targets (
          case_id TEXT NOT NULL,
          chain_id INTEGER NOT NULL,
          address TEXT NOT NULL,
          name TEXT,
          team TEXT,
          rank INTEGER,                         -- rank in the source list
          source_commitment TEXT,
          value_open_usd REAL,                  -- value at risk when the case was opened (from the commitment)
          value_open_block INTEGER,
          value_latest_usd REAL,                -- from the last cases:revalue
          value_latest_block INTEGER,
          value_latest_at INTEGER,
          funds_moved_flag INTEGER NOT NULL DEFAULT 0,  -- value fell >90% since open: a candidate for the user to confirm
          contacts TEXT,                        -- JSON snapshot (private)
          controls TEXT,                        -- JSON snapshot (private)
          status TEXT NOT NULL DEFAULT 'new',
          mitigation TEXT,
          first_contact_at INTEGER,
          acknowledged_at INTEGER,
          mitigated_at INTEGER,
          notes TEXT NOT NULL DEFAULT '',       -- private
          added_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (case_id, chain_id, address)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS cases_targets_addr ON cases_targets(chain_id, address);
        CREATE INDEX IF NOT EXISTS cases_targets_case_status ON cases_targets(case_id, status);
        CREATE INDEX IF NOT EXISTS cases_targets_status ON cases_targets(status, case_id);

        CREATE TABLE IF NOT EXISTS cases_log (
          case_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          at INTEGER NOT NULL,
          actor TEXT NOT NULL,
          kind TEXT NOT NULL,
          target TEXT,                          -- '<chainId>:<address>' or NULL
          body TEXT NOT NULL,                   -- canonical JSON, plaintext (private fields included)
          salts TEXT,                           -- JSON {field: salt} for the private fields, or NULL
          prev_hash TEXT NOT NULL,
          hash TEXT NOT NULL,
          PRIMARY KEY (case_id, seq)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS cases_log_target ON cases_log(case_id, target, seq);
      `),
  },
  {
    // The log is append-only: the database refuses to change or delete an entry. (Anyone with write access to the
    // file can drop these triggers; the hash chain is what makes such tampering evident.)
    id: '111-cases-log-append-only',
    up: (db: DatabaseSync) =>
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS cases_log_no_update BEFORE UPDATE ON cases_log
          BEGIN SELECT RAISE(ABORT, 'cases_log is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS cases_log_no_delete BEFORE DELETE ON cases_log
          BEGIN SELECT RAISE(ABORT, 'cases_log is append-only'); END;
      `),
  },
  {
    // The commitment format version of each source list, and whether the list may be partial (version 3).
    id: '112-cases-sources-meta',
    up: (db: DatabaseSync) => {
      addColumnIfMissing(db, 'cases_sources', 'version', 'INTEGER');
      addColumnIfMissing(db, 'cases_sources', 'partial', 'INTEGER');
    },
  },
  {
    // A dismissed funds-moved flag is remembered (when, and the value it was dismissed at), so a revalue raises it
    // again only after the value recovers and falls again, or falls by another 90% (revalue.ts nextFlag).
    id: '113-cases-flag-dismissal',
    up: (db: DatabaseSync) => {
      addColumnIfMissing(db, 'cases_targets', 'funds_moved_dismissed_at', 'INTEGER');
      addColumnIfMissing(db, 'cases_targets', 'funds_moved_dismissed_usd', 'REAL');
    },
  },
];

/* ------------------------------------------------------------------ rows and views */

export type CaseRow = {
  id: string;
  title: string;
  summary: string;
  severity: Severity;
  status: Status;
  embargo_until: number | null;
  public_slug: string;
  created_at: number;
  updated_at: number;
  disclosed_at: number | null;
  closed_at: number | null;
  log_seq: number;
  log_head: string | null;
};

export type TargetRow = {
  case_id: string;
  chain_id: number;
  address: string;
  name: string | null;
  team: string | null;
  rank: number | null;
  source_commitment: string | null;
  value_open_usd: number | null;
  value_open_block: number | null;
  value_latest_usd: number | null;
  value_latest_block: number | null;
  value_latest_at: number | null;
  funds_moved_flag: number;
  /** When a responder dismissed the funds-moved flag (null: not dismissed, or lifted since). */
  funds_moved_dismissed_at: number | null;
  /** The target's value when the flag was dismissed. */
  funds_moved_dismissed_usd: number | null;
  contacts: string | null;
  controls: string | null;
  status: TargetStatus;
  mitigation: Mitigation | null;
  first_contact_at: number | null;
  acknowledged_at: number | null;
  mitigated_at: number | null;
  notes: string;
  added_at: number;
  updated_at: number;
};

type LogRow = { case_id: string; seq: number; at: number; actor: string; kind: string; target: string | null; body: string; salts: string | null; prev_hash: string; hash: string };

export type LogEntry = {
  seq: number;
  at: number;
  actor: string;
  kind: string;
  target: string | null;
  /** Plaintext body (null when the stored body cannot be parsed). */
  body: Body | null;
  /** The body's private fields. */
  private: string[];
  prev: string;
  hash: string;
};

export type Source = {
  commitmentId: string;
  listHash: string;
  generatedAt: number | null;
  chains: number[];
  blocks: Record<string, number | null>;
  count: number;
  addedAt: number;
  /** Commitment format version (1, 2, 3); null when not recorded. */
  version: number | null;
  /** The list may be missing matches (a version-3 partial commitment); null when unknown. */
  partial: boolean | null;
};

/** Parse stored JSON without ever putting its content into an error message. */
export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export const targetKey = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`;

/* ------------------------------------------------------------------ ids */

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export const CASE_ID_RE = /^case_[a-z2-7]{16}$/;
export const SLUG_RE = /^[a-z2-7]{26}$/;
/** 'case_' + 16 base32 characters: 80 random bits. */
export const newCaseId = () => `case_${base32(crypto.randomBytes(10))}`;
/** 26 base32 characters: 130 random bits. */
export const newSlug = () => base32(crypto.randomBytes(17)).slice(0, 26);

/* ------------------------------------------------------------------ validation */

const bad = (msg: string) => httpError(400, msg);
/** A 503 raised on purpose (an upstream lookup failed): its message, which never quotes case data, reaches the client. */
export const unavailable = (msg: string) => Object.assign(httpError(503, msg), { deliberate: true as const });
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const given = (v: unknown) => v !== undefined;

/** One line of text: control characters removed, whitespace collapsed. */
function line(v: unknown, field: string, max: number, opts: { required?: boolean } = {}): string | undefined {
  if (v === undefined || v === null) {
    if (opts.required) throw bad(`${field} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (opts.required && !s) throw bad(`${field} must not be empty`);
  if (s.length > max) throw bad(`${field}: at most ${max} characters`);
  return s;
}

/** Free text (newlines kept): control characters other than newline and tab removed, size in UTF-8 bytes. */
function textField(v: unknown, field: string, maxBytes: number, opts: { required?: boolean } = {}): string | undefined {
  if (v === undefined || v === null) {
    if (opts.required) throw bad(`${field} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  if (opts.required && !s.trim()) throw bad(`${field} must not be empty`);
  if (bytes(s) > maxBytes) throw bad(`${field}: at most ${Math.round(maxBytes / 1024)} KB`);
  return s;
}

function oneOf<T extends string>(v: unknown, list: readonly T[], field: string): T {
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) throw bad(`${field} must be one of: ${list.join(', ')}`);
  return v as T;
}

const ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:+-]{0,63}$/;
/**
 * Who did it ('web', 'cli', 'api', or a responder's handle). Shown in the published log after disclosure, so no @
 * (an email address does not fit).
 */
export function cleanActor(v: unknown, fallback: string): string {
  if (typeof v !== 'string' || !v.trim()) return fallback;
  const s = v.trim();
  if (!ACTOR_RE.test(s)) throw bad('actor: up to 64 letters, digits, spaces and . _ : + - (no @)');
  return s;
}

function channelOf(v: unknown, required: boolean): string | undefined {
  const s = line(v, 'channel', LIMITS.channel, { required });
  if (s && !CHANNEL_RE.test(s)) throw bad('channel: a name like email, telegram or security-txt (letters, digits, space . _ -; no addresses or links)');
  return s || undefined;
}

const MIN_TS = Date.UTC(2015, 0, 1) / 1000;
const MAX_TS = Date.UTC(2100, 0, 1) / 1000;
/** embargoUntil: unix seconds, an ISO date, or null / '' / 'none' to clear. undefined = not given. */
export function parseEmbargo(v: unknown): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '' || v === 'none') return null;
  let t: number;
  if (typeof v === 'number') t = v;
  else if (typeof v === 'string' && /^\d{9,11}$/.test(v.trim())) t = Number(v.trim());
  else if (typeof v === 'string' && v.length <= 40 && /^\d{4}-\d{2}-\d{2}/.test(v.trim())) t = Date.parse(v.trim()) / 1000;
  else throw bad('embargoUntil must be unix seconds, an ISO date (2026-12-31 or 2026-12-31T12:00:00Z) or null');
  if (!Number.isFinite(t) || t < MIN_TS || t > MAX_TS) throw bad('embargoUntil must be a date between 2015 and 2100');
  return Math.floor(t);
}

/** A chain id from a number or a chain name ('base', '8453'). */
function chainOf(v: unknown): number {
  if (typeof v !== 'number' && typeof v !== 'string') throw bad('chain must be a chain id or name');
  return parseChain(v);
}
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
function addressOf(v: unknown): string {
  if (typeof v !== 'string' || !ADDR_RE.test(v.trim())) throw bad('address must be 0x followed by 40 hex characters');
  return v.trim().toLowerCase();
}

/** A target reference: 'chain:address', [chain, address] or {chainId, address}. */
export function parseTargetRef(v: unknown): { chainId: number; address: string } {
  if (typeof v === 'string') {
    const i = v.lastIndexOf(':');
    if (i <= 0) throw bad('target must look like <chain>:<address>');
    return { chainId: chainOf(v.slice(0, i).trim()), address: addressOf(v.slice(i + 1)) };
  }
  if (Array.isArray(v) && v.length === 2) return { chainId: chainOf(v[0]), address: addressOf(v[1]) };
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    return { chainId: chainOf(o.chainId ?? o.chain), address: addressOf(o.address) };
  }
  throw bad('target must be "<chain>:<address>", [chainId, address] or {chainId, address}');
}

function targetList(v: unknown): { chainId: number; address: string }[] {
  if (!Array.isArray(v)) throw bad('targets must be a list of [chainId, address] pairs');
  if (v.length > LIMITS.targets) throw bad(`targets: at most ${LIMITS.targets} per request`);
  return v.map(parseTargetRef);
}

function rankList(v: unknown): number[] {
  if (!Array.isArray(v)) throw bad('ranks must be a list of row ranks');
  if (v.length > LIMITS.targets) throw bad(`ranks: at most ${LIMITS.targets} per request`);
  return v.map((r) => {
    if (!Number.isInteger(r) || (r as number) < 1 || (r as number) > 1_000_000) throw bad('ranks must be whole numbers from 1');
    return r as number;
  });
}

function limitOf(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'string' ? Number(v) : v;
  if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > LIMITS.targets) throw bad(`limit must be a whole number from 1 to ${LIMITS.targets}`);
  return n as number;
}

/** A bounded deep copy of untrusted JSON (strings, arrays, keys and depth capped), or null if it stays too large. */
export function bounded(v: unknown, maxJson = 16_384): unknown {
  const walk = (x: unknown, depth: number): unknown => {
    if (x === null || typeof x === 'boolean') return x;
    if (typeof x === 'number') return Number.isFinite(x) ? x : null;
    if (typeof x === 'string') return x.slice(0, 500);
    if (depth >= 4) return null;
    if (Array.isArray(x)) return x.slice(0, 50).map((y) => walk(y, depth + 1));
    if (typeof x === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(x as object).slice(0, 50)) out[k.slice(0, 60)] = walk((x as Record<string, unknown>)[k], depth + 1);
      return out;
    }
    return null;
  };
  const out = walk(v, 0);
  const s = JSON.stringify(out) ?? 'null';
  return s.length <= maxJson ? out : null;
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/* ------------------------------------------------------------------ snapshots from a stored result row */

/** One contact of a snapshot. scope 'contract': the contract declares it for itself (it reaches whoever deployed that contract, not the team); note 'website': a website, not a contact route. */
export type SnapshotContact = { kind: string; value: string; source: string; scope?: 'team' | 'contract'; note?: string };

export type ContactSnapshot = {
  /** 'contacts' = the contacts feature's answer (extras.contacts), 'source' = the securityContact the source declares. */
  from: 'contacts' | 'source';
  team: string | null;
  list: SnapshotContact[];
  securityTxt: string | null;
  confidence: string | number | null;
  securityContact: string | null;
  /**
   * When these contacts were read (unix seconds): the time of the query for a snapshot taken from a stored result, the
   * time of the lookup when the contacts feature answered at creation or at a "Refresh contacts". Null: unknown (a
   * snapshot stored before this field existed).
   */
  asOf?: number | null;
  /** Lookups the contacts feature had not done yet when they were read ('blockscout', 'deployer', 'security.txt', ...). */
  pending?: string[];
  /** The contacts feature's background lookup job for this target, when one was running then. */
  job?: string | null;
  /** At least one direct contact route (a website alone is not one); null when unknown. */
  reachable?: boolean | null;
  raw?: unknown;
};

const kindOfContact = (s: string) => (/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(s) ? 'email' : /^https?:\/\//i.test(s) ? 'url' : 'text');

/**
 * The contacts snapshot of a target: from extras.contacts (the contacts feature's answer, stored with a result or read
 * now through its enricher), plus the securityContact the source declares; else the securityContact alone. `asOf`:
 * when the contacts were read.
 */
export function contactSnapshot(row: any, asOf: number | null = null): ContactSnapshot | null {
  const sc = str(row?.securityContact, 300);
  const ex = row?.extras?.contacts;
  if (ex && typeof ex === 'object' && !Array.isArray(ex)) {
    const list: SnapshotContact[] = (Array.isArray(ex.contacts) ? ex.contacts : [])
      .slice(0, 30)
      .map((c: any) => {
        const item: SnapshotContact = { kind: str(c?.kind, 40) ?? 'other', value: str(c?.value, 300) ?? '', source: str(c?.source, 80) ?? '' };
        if (c?.scope === 'team' || c?.scope === 'contract') item.scope = c.scope;
        const note = str(c?.note, 80);
        if (note) item.note = note;
        return item;
      })
      .filter((c: SnapshotContact) => c.value);
    if (sc && !list.some((c) => c.value.toLowerCase() === sc.toLowerCase())) list.push({ kind: kindOfContact(sc), value: sc, source: 'source code', scope: 'contract' });
    const team = ex.team && typeof ex.team === 'object' ? str(ex.team.name, LIMITS.team) : str(ex.team, LIMITS.team);
    const securityTxt = typeof ex.securityTxt === 'string' ? str(ex.securityTxt, 300) : ex.securityTxt && typeof ex.securityTxt === 'object' ? str(ex.securityTxt.url ?? ex.securityTxt.source, 300) : null;
    const confidence = typeof ex.confidence === 'number' && Number.isFinite(ex.confidence) ? ex.confidence : str(ex.confidence, 40);
    const pending = Array.isArray(ex.pending) ? ex.pending.filter((p: unknown): p is string => typeof p === 'string').slice(0, 8).map((p: string) => p.slice(0, 40)) : [];
    const job = typeof ex.job === 'string' && /^[0-9a-f]{16}$/.test(ex.job) ? ex.job : null;
    const reachable = typeof ex.reachable === 'boolean' ? ex.reachable : null;
    return { from: 'contacts', team, list, securityTxt, confidence, securityContact: sc, asOf, pending, job, reachable, raw: bounded(ex) };
  }
  if (!sc) return null;
  return {
    from: 'source',
    team: null,
    list: [{ kind: kindOfContact(sc), value: sc, source: 'source code', scope: 'contract' }],
    securityTxt: null,
    confidence: null,
    securityContact: sc,
    asOf,
    pending: [],
    job: null,
    reachable: true,
  };
}

/**
 * Whether two snapshots name the same team and reach it the same way: the same team, security.txt and contacts (kind,
 * value and, when both say, scope), in the same order. When they were read, the lookups still pending, confidence and
 * the fields a snapshot stored before them lacks (scope) do not count, so reading the same contacts again is no change.
 */
export function sameContacts(a: ContactSnapshot | null, b: ContactSnapshot | null): boolean {
  if (!a || !b) return !a && !b;
  if ((a.team ?? null) !== (b.team ?? null) || (a.securityTxt ?? null) !== (b.securityTxt ?? null)) return false;
  if (a.list.length !== b.list.length) return false;
  return a.list.every((x, i) => {
    const y = b.list[i];
    return x.kind === y.kind && x.value.toLowerCase() === y.value.toLowerCase() && (x.scope === undefined || y.scope === undefined || x.scope === y.scope);
  });
}

/**
 * The extras.controls fields a target's snapshot keeps: who can act on the contract, whether it can be paused or
 * killed (Curve pools are killed, not paused) and is, how it is upgraded, and as of which block. The controls
 * feature's enricher stores its compact row view there (summary, ownerKind, controller, controllerKind,
 * controllerText, paused, killed, pausable, upgradeable, asOfBlock, error): `controller` is the effective controller,
 * which for a factory-made clone with no admin of its own is the factory's admin, often the only party that can act.
 * The full probe shape is accepted too (owner, admin, proxyAdmin, pendingOwner, factoryAdmin, killable, proxy,
 * asOfTime, notes), so a richer extras.controls is kept as well.
 */
export const CONTROL_KEYS = [
  'summary',
  'ownerKind',
  'controller',
  'controllerKind',
  'controllerText',
  'owner',
  'admin',
  'proxyAdmin',
  'pendingOwner',
  'factoryAdmin',
  'paused',
  'pausable',
  'killed',
  'killable',
  'upgradeable',
  'proxy',
  'asOfBlock',
  'asOfTime',
  'notes',
  'error',
];
/** Controller fields dropped first when a snapshot is too large: lists (a Safe's owners, its modules, the controllers' controllers). */
const BULKY_CONTROLLER_KEYS = ['owners', 'controllers', 'modules'];

/** A bounded snapshot of extras.controls (8 KB), losing the long lists first and then every nested object, never the summary. */
export function controlsSnapshot(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const src = v as Record<string, unknown>;
  const pick: Record<string, unknown> = {};
  for (const k of CONTROL_KEYS) if (Object.prototype.hasOwnProperty.call(src, k)) pick[k] = src[k];
  if (!Object.keys(pick).length) return null;
  const slimmer = (x: unknown): unknown => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter(([k]) => !BULKY_CONTROLLER_KEYS.includes(k))) : x);
  const slim = Object.fromEntries(Object.entries(pick).map(([k, x]) => [k, k === 'notes' && Array.isArray(x) ? x.slice(0, 10) : slimmer(x)]));
  const scalars = Object.fromEntries(Object.entries(slim).filter(([k, x]) => x === null || typeof x !== 'object' || k === 'notes'));
  for (const attempt of [pick, slim, scalars]) {
    const out = bounded(attempt, 8_192);
    if (out && typeof out === 'object' && Object.keys(out as object).length) return out as Record<string, unknown>;
  }
  return null;
}

/* ------------------------------------------------------------------ reading */

export const getCase = (id: string): CaseRow | undefined => (CASE_ID_RE.test(id) ? (stmt('SELECT * FROM cases WHERE id = ?').get(id) as CaseRow | undefined) : undefined);
export const getCaseBySlug = (slug: string): CaseRow | undefined =>
  SLUG_RE.test(slug) ? (stmt('SELECT * FROM cases WHERE public_slug = ?').get(slug) as CaseRow | undefined) : undefined;

export function requireCase(id: string): CaseRow {
  const c = getCase(id);
  if (!c) throw httpError(404, 'No such case');
  return c;
}

export function getTarget(caseId: string, chainId: number, address: string): TargetRow | undefined {
  return stmt('SELECT * FROM cases_targets WHERE case_id = ? AND chain_id = ? AND address = ?').get(caseId, chainId, address.toLowerCase()) as TargetRow | undefined;
}

export function caseSources(caseId: string): Source[] {
  const rows = stmt('SELECT * FROM cases_sources WHERE case_id = ? ORDER BY added_at, commitment_id').all(caseId) as {
    commitment_id: string;
    list_hash: string;
    generated_at: number | null;
    chains: string;
    blocks: string;
    row_count: number;
    added_at: number;
    version?: number | null;
    partial?: number | null;
  }[];
  return rows.map((r) => ({
    commitmentId: r.commitment_id,
    listHash: r.list_hash,
    generatedAt: r.generated_at,
    chains: parseJson<number[]>(r.chains, []),
    blocks: parseJson<Record<string, number | null>>(r.blocks, {}),
    count: r.row_count,
    addedAt: r.added_at,
    version: r.version ?? null,
    partial: r.partial === null || r.partial === undefined ? null : r.partial === 1,
  }));
}

/** The canonical commitment string of a source list, kept in the blob store when the case drew from it. */
export const sourceCanonical = (listHash: string): string | null => (/^[0-9a-f]{64}$/.test(listHash) ? getBlob(listHash) : null);

export type TargetCounts = { total: number; byStatus: Record<TargetStatus, number>; flagged: number; valueOpenUsd: number };
export function targetCounts(caseId: string): TargetCounts {
  const byStatus = Object.fromEntries(TARGET_STATUSES.map((s) => [s, 0])) as Record<TargetStatus, number>;
  let total = 0;
  for (const r of stmt('SELECT status, COUNT(*) n FROM cases_targets WHERE case_id = ? GROUP BY status').all(caseId) as { status: TargetStatus; n: number }[]) {
    byStatus[r.status] = r.n;
    total += r.n;
  }
  const agg = stmt('SELECT COALESCE(SUM(value_open_usd), 0) v, COALESCE(SUM(funds_moved_flag), 0) f FROM cases_targets WHERE case_id = ?').get(caseId) as { v: number; f: number };
  return { total, byStatus, flagged: agg.f, valueOpenUsd: agg.v };
}

/** The status moves the workflow allows from here: one step forward, or back to the previous stage (reopen). */
export function transitions(status: Status): { advance: Status | null; back: Status | null } {
  const i = STATUSES.indexOf(status);
  return { advance: STATUSES[i + 1] ?? null, back: i > 0 ? STATUSES[i - 1] : null };
}

export function caseView(c: CaseRow) {
  return {
    id: c.id,
    title: c.title,
    summary: c.summary,
    severity: c.severity,
    status: c.status,
    embargoUntil: c.embargo_until,
    publicSlug: c.public_slug,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    disclosedAt: c.disclosed_at,
    closedAt: c.closed_at,
    log: { entries: c.log_seq, head: c.log_head ?? GENESIS },
    transitions: transitions(c.status),
    sources: caseSources(c.id),
    targets: targetCounts(c.id),
  };
}

export function targetView(t: TargetRow) {
  return {
    chainId: t.chain_id,
    address: t.address,
    key: targetKey(t.chain_id, t.address),
    name: t.name,
    team: t.team,
    rank: t.rank,
    source: t.source_commitment,
    valueOpenUsd: t.value_open_usd,
    valueOpenBlock: t.value_open_block,
    valueLatestUsd: t.value_latest_usd,
    valueLatestBlock: t.value_latest_block,
    valueLatestAt: t.value_latest_at,
    fundsMovedCandidate: t.funds_moved_flag === 1,
    /** A responder dismissed the funds-moved flag (it comes back only after another move: revalue.ts nextFlag). */
    fundsMovedDismissedAt: t.funds_moved_dismissed_at ?? null,
    fundsMovedDismissedUsd: t.funds_moved_dismissed_usd ?? null,
    contacts: parseJson<ContactSnapshot | null>(t.contacts, null),
    controls: parseJson<Record<string, unknown> | null>(t.controls, null),
    status: t.status,
    mitigation: t.mitigation,
    firstContactAt: t.first_contact_at,
    acknowledgedAt: t.acknowledged_at,
    mitigatedAt: t.mitigated_at,
    notes: t.notes,
    addedAt: t.added_at,
    updatedAt: t.updated_at,
  };
}
export type TargetView = ReturnType<typeof targetView>;

const LIST_SORTS: Record<string, string> = {
  rank: 'rank IS NULL, rank, value_open_usd DESC, chain_id, address',
  value: 'COALESCE(value_open_usd, 0) DESC, chain_id, address',
  now: 'COALESCE(value_latest_usd, value_open_usd, 0) DESC, chain_id, address',
  updated: 'updated_at DESC, chain_id, address',
  status: 'status, rank IS NULL, rank, chain_id, address',
};

export function listTargets(
  caseId: string,
  opts: { status?: string | null; flagged?: boolean; limit?: number; offset?: number; sort?: string } = {},
): { targets: TargetView[]; total: number; limit: number; offset: number } {
  const where = ['case_id = ?'];
  const params: (string | number)[] = [caseId];
  if (opts.status) {
    where.push('status = ?');
    params.push(oneOf(opts.status, TARGET_STATUSES, 'status'));
  }
  if (opts.flagged) where.push('funds_moved_flag = 1');
  const limit = Math.max(1, Math.min(LIMITS.targets, Math.floor(Number(opts.limit) || 100)));
  const offset = Math.max(0, Math.min(1_000_000, Math.floor(Number(opts.offset) || 0)));
  // Only the documented sorts: a request value never indexes the object directly (constructor, __proto__, toString).
  const order = LIST_SORTS[oneOf(opts.sort ?? 'rank', Object.keys(LIST_SORTS), 'sort')];
  const w = where.join(' AND ');
  const total = (stmt(`SELECT COUNT(*) n FROM cases_targets WHERE ${w}`).get(...params) as { n: number }).n;
  const rows = stmt(`SELECT * FROM cases_targets WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, limit, offset) as TargetRow[];
  return { targets: rows.map(targetView), total, limit, offset };
}

export function listCases(opts: { status?: string | null; severity?: string | null; limit?: number; offset?: number } = {}) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.status) {
    if (opts.status === 'open') {
      where.push(`c.status IN (${OPEN_STATUSES.map(() => '?').join(', ')})`);
      params.push(...OPEN_STATUSES);
    } else {
      where.push('c.status = ?');
      params.push(oneOf(opts.status, STATUSES, 'status'));
    }
  }
  if (opts.severity) {
    where.push('c.severity = ?');
    params.push(oneOf(opts.severity, SEVERITIES, 'severity'));
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 100)));
  const offset = Math.max(0, Math.min(1_000_000, Math.floor(Number(opts.offset) || 0)));
  const total = (stmt(`SELECT COUNT(*) n FROM cases c ${w}`).get(...params) as { n: number }).n;
  const rows = stmt(
    `SELECT c.*,
       (SELECT COUNT(*) FROM cases_targets t WHERE t.case_id = c.id) AS n_targets,
       (SELECT COUNT(*) FROM cases_targets t WHERE t.case_id = c.id AND t.status = 'new') AS n_new,
       (SELECT COUNT(*) FROM cases_targets t WHERE t.case_id = c.id AND t.status = 'mitigated') AS n_mitigated,
       (SELECT COALESCE(SUM(t.value_open_usd), 0) FROM cases_targets t WHERE t.case_id = c.id) AS value_open
     FROM cases c ${w} ORDER BY c.updated_at DESC, c.id LIMIT ? OFFSET ?`,
  ).all(...params, limit, offset) as (CaseRow & { n_targets: number; n_new: number; n_mitigated: number; value_open: number })[];
  return {
    cases: rows.map((r) => ({
      id: r.id,
      title: r.title,
      severity: r.severity,
      status: r.status,
      embargoUntil: r.embargo_until,
      disclosedAt: r.disclosed_at,
      closedAt: r.closed_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      targets: r.n_targets,
      newTargets: r.n_new,
      mitigated: r.n_mitigated,
      valueOpenUsd: r.value_open,
    })),
    total,
    limit,
    offset,
    counts: caseStats(),
  };
}

/** Counts for listings and the nav badge. */
export function caseStats() {
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  for (const r of stmt('SELECT status, COUNT(*) n FROM cases GROUP BY status').all() as { status: Status; n: number }[]) byStatus[r.status] = r.n;
  for (const r of stmt('SELECT severity, COUNT(*) n FROM cases GROUP BY severity').all() as { severity: Severity; n: number }[]) bySeverity[r.severity] = r.n;
  const open = OPEN_STATUSES.reduce((s, k) => s + byStatus[k], 0);
  const openNewTargets = (
    stmt(
      `SELECT COUNT(*) n FROM cases_targets t JOIN cases c ON c.id = t.case_id WHERE t.status = 'new' AND c.status IN (${OPEN_STATUSES.map(() => '?').join(', ')})`,
    ).get(...OPEN_STATUSES) as { n: number }
  ).n;
  return { total: STATUSES.reduce((s, k) => s + byStatus[k], 0), open, byStatus, bySeverity, openNewTargets };
}

export function casesForTarget(chainId: number, address: string) {
  const rows = stmt(
    `SELECT c.id, c.title, c.status, c.severity, c.updated_at, t.status AS target_status, t.mitigation, t.funds_moved_flag
     FROM cases_targets t JOIN cases c ON c.id = t.case_id WHERE t.chain_id = ? AND t.address = ? ORDER BY c.updated_at DESC LIMIT 50`,
  ).all(chainId, address.toLowerCase()) as {
    id: string;
    title: string;
    status: Status;
    severity: Severity;
    updated_at: number;
    target_status: TargetStatus;
    mitigation: Mitigation | null;
    funds_moved_flag: number;
  }[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    severity: r.severity,
    updatedAt: r.updated_at,
    target: { status: r.target_status, mitigation: r.mitigation, fundsMovedCandidate: r.funds_moved_flag === 1 },
  }));
}

/* ------------------------------------------------------------------ the log */

const stripUndefined = (o: Body): Body => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/**
 * Append one entry (inside the caller's transaction, or its own). seq and prev come from the case row, which is
 * updated in the same transaction, so concurrent writers (the server and a CLI) never fork the chain.
 */
export function appendLog(caseId: string, e: { kind: string; actor: string; target?: string | null; body: Body; at?: number }): LogEntry {
  return tx(() => {
    const c = stmt('SELECT log_seq, log_head FROM cases WHERE id = ?').get(caseId) as { log_seq: number; log_head: string | null } | undefined;
    if (!c) throw httpError(404, 'No such case');
    const seq = c.log_seq + 1;
    const prev = c.log_head ?? GENESIS;
    const at = e.at ?? now();
    const target = e.target ?? null;
    const body = stripUndefined(e.body);
    let salts: Salts = null;
    for (const f of PRIVATE_FIELDS[e.kind] ?? []) {
      const v = body[f];
      if (v !== undefined && v !== null && v !== '') (salts ??= {})[f] = newSalt();
    }
    const hash = entryHash({ caseId, seq, at, actor: e.actor, kind: e.kind, target, body: committedBody(body, salts), prev });
    stmt('INSERT INTO cases_log(case_id, seq, at, actor, kind, target, body, salts, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      caseId,
      seq,
      at,
      e.actor,
      e.kind,
      target,
      canonicalJson(body),
      salts ? JSON.stringify(salts) : null,
      prev,
      hash,
    );
    stmt('UPDATE cases SET log_seq = ?, log_head = ?, updated_at = MAX(updated_at, ?) WHERE id = ?').run(seq, hash, at, caseId);
    return { seq, at, actor: e.actor, kind: e.kind, target, body, private: Object.keys(salts ?? {}), prev, hash };
  });
}

const toEntry = (r: LogRow): LogEntry => {
  const salts = parseJson<Record<string, string> | null>(r.salts, null);
  const body = parseJson<Body | null>(r.body, null);
  return {
    seq: r.seq,
    at: r.at,
    actor: r.actor,
    kind: r.kind,
    target: r.target,
    body: body && typeof body === 'object' && !Array.isArray(body) ? body : null,
    private: Object.keys(salts ?? {}),
    prev: r.prev_hash,
    hash: r.hash,
  };
};

/** Entries with after < seq < before, oldest first (order 'desc': newest first), optionally about one target. */
export function listLog(caseId: string, opts: { after?: number; before?: number; limit?: number; target?: string | null; order?: 'asc' | 'desc' } = {}): LogEntry[] {
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(opts.limit) || 200)));
  const after = Math.max(0, Math.floor(Number(opts.after) || 0));
  const before = Math.max(1, Math.floor(Number(opts.before) || 2 ** 31));
  const dir = opts.order === 'desc' ? 'DESC' : 'ASC';
  const rows = opts.target
    ? (stmt(`SELECT * FROM cases_log WHERE case_id = ? AND target = ? AND seq > ? AND seq < ? ORDER BY seq ${dir} LIMIT ?`).all(caseId, opts.target, after, before, limit) as LogRow[])
    : (stmt(`SELECT * FROM cases_log WHERE case_id = ? AND seq > ? AND seq < ? ORDER BY seq ${dir} LIMIT ?`).all(caseId, after, before, limit) as LogRow[]);
  return rows.map(toEntry);
}

/** Every entry in order, as stored (for verification and exports). */
export function allEntries(caseId: string): (LogEntry & { salts: Record<string, string> | null })[] {
  return (stmt('SELECT * FROM cases_log WHERE case_id = ? ORDER BY seq').all(caseId) as LogRow[]).map((r) => ({ ...toEntry(r), salts: parseJson<Record<string, string> | null>(r.salts, null) }));
}

/** Recompute the hash chain. anchors: (seq, hash) pairs published earlier that must still be in it. */
export function verifyCase(caseId: string, anchors: { seq: number; hash: string }[] = []): VerifyResult {
  const c = requireCase(caseId);
  const entries: StoredEntry[] = allEntries(caseId).map((e) => ({ seq: e.seq, at: e.at, actor: e.actor, kind: e.kind, target: e.target, body: e.body, salts: e.salts, prev: e.prev, hash: e.hash }));
  return verifyEntries(caseId, entries, { seq: c.log_seq, head: c.log_head }, anchors);
}

/** (seq, hash) anchors from 'SEQ:HASH' strings. */
export function parseAnchors(list: unknown[]): { seq: number; hash: string }[] {
  if (list.length > 20) throw bad('at most 20 anchors');
  return list.map((a) => {
    const m = typeof a === 'string' ? a.trim().match(/^(\d{1,9}):([0-9a-f]{64})$/) : null;
    if (!m) throw bad('an anchor looks like <seq>:<64 hex hash>');
    return { seq: Number(m[1]), hash: m[2] };
  });
}

/* ------------------------------------------------------------------ creating cases and adding targets */

type Seed = {
  chainId: number;
  address: string;
  name: string | null;
  team: string | null;
  rank: number | null;
  source: string | null;
  valueOpenUsd: number | null;
  valueOpenBlock: number | null;
  contacts: ContactSnapshot | null;
  controls: Record<string, unknown> | null;
  /** What the contacts feature resolves a target from: the row's links and its declared security contact. */
  hint: { implementation: string | null; factory: string | null; securityContact: string | null };
  /**
   * The list's value for this row lacked some valuation adapter's answer (stored.ts incompleteAtCommit): its value at
   * open stays empty until a revalue values it at the list's block (valueOpenBlock).
   */
  openIncomplete: boolean;
};

type Picked = { source: Source; seeds: Seed[]; capped: boolean; canonical: string | null; generatedAt: number; warnings: string[] };

let commitmentCols: Set<string> | null = null;
/**
 * A stored commitment: its list hash and time, and its JSON ({canonical, result}) when it can be read. The core's
 * readCommitment() reads every storage format; on a core without it, the text (results) or brotli (results_br,
 * core migration 008) column is read here. Read errors never put the stored text into a message.
 */
function storedCommitment(id: string): { created_at: number; list_hash: string; stored: any } | undefined {
  const meta = stmt('SELECT created_at, list_hash FROM commitments WHERE id = ?').get(id) as { created_at: number; list_hash: string } | undefined;
  if (!meta) return undefined;
  const read = (engine as Record<string, unknown>).readCommitment;
  if (typeof read === 'function') {
    try {
      return { ...meta, stored: (read as (id: string) => unknown)(id) };
    } catch {
      return { ...meta, stored: null };
    }
  }
  commitmentCols ??= new Set((stmt('PRAGMA table_info(commitments)').all() as { name: string }[]).map((c) => c.name));
  const row = stmt(`SELECT results${commitmentCols.has('results_br') ? ', results_br' : ''} FROM commitments WHERE id = ?`).get(id) as
    | { results: string | null; results_br?: Uint8Array | null }
    | undefined;
  let text = row?.results || null;
  if (!text && row?.results_br) {
    try {
      text = zlib.brotliDecompressSync(row.results_br, { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8');
    } catch {
      text = null;
    }
  }
  return { ...meta, stored: parseJson<any>(text, null) };
}

/**
 * A row the list itself marks as not completely valued: the valuation feature's extras.valuation.incomplete (an
 * adapter did not answer), or the core's results[i].valueIncomplete (a balance or supply read, an own-supply price or
 * a cap it could not get).
 */
const markedIncomplete = (r: any): boolean => {
  const v = r?.extras?.valuation?.incomplete;
  return v === true || (Array.isArray(v) && v.length > 0) || !!r?.valueIncomplete;
};

/**
 * The rows a stored result lists as incomplete (the core's QueryResult.unsettled: `{"<chainId>": [address, ...]}`, as
 * targetKey), or null when the result has no such list (a core from before it). Present, it covers every returned row:
 * the rows it does not name had every part of their value (the core's and each adapter's) answered.
 */
function unsettledRows(v: unknown): Set<string> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = new Set<string>();
  for (const [chain, list] of Object.entries(v as Record<string, unknown>)) {
    const chainId = Number(chain);
    if (!Number.isInteger(chainId) || !Array.isArray(list)) continue;
    for (const a of list) if (typeof a === 'string' && ADDR_RE.test(a)) out.add(targetKey(chainId, a));
  }
  return out;
}

/**
 * Rows of a stored commitment: all of them, a subset ([chainId, address] pairs or ranks), or the top `limit`. Each
 * row's value at open is its committed value, except for a row the list did not value completely: on a chain the list
 * did not value at all (block null) it has none, and when a valuation adapter had not answered for it at the list's
 * block (it skipped the row, timed out or failed) it has none yet and keeps the list's block, so a revalue values it
 * there (revalue.ts).
 */
export function pickFromCommitment(commitmentId: unknown, sel: { targets?: unknown; ranks?: unknown; limit?: unknown } = {}): Picked {
  if (typeof commitmentId !== 'string' || !/^[0-9a-f]{16}$/.test(commitmentId)) throw bad('from must be a commitment id (16 hex characters)');
  const row = storedCommitment(commitmentId);
  if (!row) throw httpError(404, 'Unknown commitment');
  const stored = row.stored;
  const result = stored?.result;
  if (!result || !Array.isArray(result.results)) throw httpError(422, 'The stored commitment has no readable result');
  const chains: number[] = Array.isArray(result.chains) ? result.chains.filter((c: unknown) => Number.isInteger(c)) : [1];
  const blocks: Record<string, number | null> =
    result.blocks && typeof result.blocks === 'object' ? result.blocks : { [String(chains[0] ?? 1)]: Number.isInteger(result.block) ? result.block : null };
  const generatedAt: number = Number.isInteger(result.generatedAt) ? result.generatedAt : row.created_at;
  const warnings: string[] = Array.isArray(result.warnings) ? result.warnings.filter((w: unknown): w is string => typeof w === 'string').slice(0, 200) : [];
  const marked = new Set<string>();
  // A core that marks its own gaps (results[i].valueIncomplete, set only on incomplete rows) also lists every incomplete
  // row (result.unsettled, present even when no row is core-incomplete: an adapter that skipped a row is enough). With
  // that list, rows it does not name were complete and keep their value, and the rows it names have none at open: no
  // check against the index is needed (one would take a complete row whose valuation was never cached, tokenSelf
  // false, or pruned since, for an incomplete one). A list with marks and no `unsettled` came from a core in between.
  const listed = unsettledRows(result.unsettled);
  for (const k of listed ?? []) marked.add(k);
  /** The list carries the core's per-row marks (valueIncomplete), or its list of incomplete rows: unmarked rows had every core read answered. */
  const coreMarks = listed !== null || (result.results as any[]).some((r) => r && typeof r === 'object' && 'valueIncomplete' in r);
  const all: Seed[] = [];
  for (const r of result.results as any[]) {
    if (!r || typeof r.address !== 'string' || !ADDR_RE.test(r.address)) continue;
    const chainId = Number.isInteger(r.chainId) ? (r.chainId as number) : 1; // version-1 lists are Ethereum only
    const contacts = contactSnapshot(r, generatedAt);
    // The block every value on the row's chain was taken at; null when the list valued nothing there (value: false).
    const blk = Object.prototype.hasOwnProperty.call(blocks, String(chainId)) ? blocks[String(chainId)] : result.block;
    const listBlock = Number.isInteger(blk) ? (blk as number) : null;
    const address = r.address.toLowerCase();
    if (markedIncomplete(r)) marked.add(targetKey(chainId, address));
    all.push({
      chainId,
      address,
      name: str(r.name, 200),
      team: contacts?.team ?? null,
      rank: Number.isInteger(r.rank) ? r.rank : null,
      source: commitmentId,
      valueOpenUsd: listBlock === null ? null : finite(r.totalUsd),
      valueOpenBlock: listBlock,
      contacts,
      controls: controlsSnapshot(r.extras?.controls),
      hint: {
        implementation: typeof r.implementation === 'string' && ADDR_RE.test(r.implementation) ? r.implementation.toLowerCase() : null,
        factory: typeof r.factory === 'string' && ADDR_RE.test(r.factory) ? r.factory.toLowerCase() : null,
        securityContact: str(r.securityContact, 300),
      },
      openIncomplete: false,
    });
  }
  let seeds = all;
  if (given(sel.targets) && sel.targets !== null) {
    const want = targetList(sel.targets);
    const keys = new Set(want.map((t) => targetKey(t.chainId, t.address)));
    seeds = all.filter((s) => keys.has(targetKey(s.chainId, s.address)));
    const missing = keys.size - seeds.length;
    if (missing > 0) throw bad(`${missing} of the requested targets are not in this list`);
  } else if (given(sel.ranks) && sel.ranks !== null) {
    const want = new Set(rankList(sel.ranks));
    seeds = all.filter((s) => s.rank !== null && want.has(s.rank));
    if (seeds.length < want.size) throw bad(`${want.size - seeds.length} of the requested ranks are not in this list`);
  }
  seeds = seeds.slice().sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
  const limit = limitOf(sel.limit);
  if (limit !== undefined) seeds = seeds.slice(0, limit);
  const capped = seeds.length > LIMITS.targets;
  if (capped) seeds = seeds.slice(0, LIMITS.targets);
  // A result that says every value was complete (the core's `settled`), or that lists its incomplete rows (`unsettled`),
  // needs no check against the index.
  markIncomplete(seeds, generatedAt, warnings, marked, result.settled === true || listed !== null, result.settled === false && !coreMarks);
  return {
    source: {
      commitmentId,
      listHash: row.list_hash,
      generatedAt,
      chains,
      blocks,
      count: result.results.length,
      addedAt: now(),
      version: Number.isInteger(result.commitment?.version) ? result.commitment.version : null,
      partial: typeof result.partial === 'boolean' ? result.partial : null,
    },
    seeds,
    capped,
    canonical: typeof stored?.canonical === 'string' ? stored.canonical : null,
    generatedAt,
    warnings,
  };
}

/**
 * Seeds whose committed value was incomplete get no value at open yet (they keep the list's block, so a revalue
 * values them there): the list marks them (extras.valuation.incomplete, the core's valueIncomplete, or the core's list
 * of incomplete rows, unsettled), or, unless the result says every value was complete (`settled`) or lists its
 * incomplete rows, the index shows a valuation adapter had not answered for them when the list was generated (stored.ts
 * incompleteAtCommit). `coreGaps`: the list says it was not settled but neither marks nor lists the core's own gaps (a
 * list from before the core did): a row with no core valuation cached at its block by then may lack a balance or
 * supply read (stored.ts uncachedAtCommit).
 */
function markIncomplete(seeds: Seed[], generatedAt: number, warnings: string[], marked: Set<string>, settled: boolean, coreGaps = false): void {
  const groups = new Map<string, Seed[]>();
  for (const s of seeds) {
    if (s.valueOpenBlock === null || s.valueOpenUsd === null) continue;
    const k = `${s.chainId}:${s.valueOpenBlock}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  for (const list of groups.values()) {
    const { chainId, valueOpenBlock } = list[0];
    const addresses = list.map((s) => s.address);
    const missing = settled ? new Set<string>() : incompleteAtCommit(chainId, valueOpenBlock as number, addresses, generatedAt, warnings);
    const uncached = coreGaps ? uncachedAtCommit(chainId, valueOpenBlock as number, addresses, generatedAt) : new Set<string>();
    for (const s of list)
      if (missing.has(s.address) || uncached.has(s.address) || marked.has(targetKey(s.chainId, s.address))) {
        s.valueOpenUsd = null;
        s.openIncomplete = true;
      }
  }
}

type ContractInfo = { name: string | null; security_contact: string | null; implementation: string | null };
const contractInfo = (chainId: number, address: string) =>
  stmt('SELECT name, security_contact, implementation FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, address) as ContractInfo | undefined;

/**
 * Targets named by address: what the index knows about each. The name and declared security contact come from the
 * contract, or for a proxy or clone (whose own row has neither) from the implementation it runs, as the query engine
 * does. The value at open is the index's newest recent valuation (adapters merged: stored.ts), when every registered
 * valuation adapter has answered for it there; otherwise it stays empty until the target's first revaluation sets it.
 */
function manualSeeds(refs: { chainId: number; address: string }[]): Seed[] {
  const seen = new Set<string>();
  const out: Seed[] = [];
  for (const { chainId, address } of refs) {
    const k = targetKey(chainId, address);
    if (seen.has(k)) continue;
    seen.add(k);
    const c = contractInfo(chainId, address);
    const implAddr = c?.implementation && c.implementation.toLowerCase() !== address ? c.implementation.toLowerCase() : null;
    const impl = implAddr ? contractInfo(chainId, implAddr) : undefined;
    const recent = recentValuation(chainId, address);
    const v = recent && !missingAnswers(chainId, [address], recent.block).size ? recent : null;
    const securityContact = str(c?.security_contact ?? impl?.security_contact ?? null, 300);
    out.push({
      chainId,
      address,
      name: str(c?.name, 200) ?? str(impl?.name, 200),
      team: null,
      rank: null,
      source: null,
      valueOpenUsd: v?.usd ?? null,
      valueOpenBlock: v?.block ?? null,
      contacts: contactSnapshot({ securityContact }, now()),
      controls: null,
      hint: { implementation: implAddr, factory: null, securityContact },
      openIncomplete: false,
    });
  }
  return out;
}

/**
 * Give seeds the contacts feature's current answers (extras.contacts for each, in seed order; null = no answer for that
 * one), read at `asOf`. cases/contacts.ts gets them through the contacts feature's enricher.
 */
export function applyContacts(seeds: Seed[], answers: readonly unknown[], asOf: number): void {
  seeds.forEach((s, i) => {
    const a = answers[i];
    if (!a || typeof a !== 'object') return;
    const snap = contactSnapshot({ securityContact: s.hint.securityContact, extras: { contacts: a } }, asOf);
    if (!snap) return;
    s.contacts = snap;
    s.team = snap.team ?? s.team;
  });
}

/**
 * Record a source list. Its canonical commitment string goes into the blob store (keyed by its sha256, which is the
 * list hash), so the case can still prove what the list held after the core prunes old stored results.
 */
function insertSource(caseId: string, s: Source, canonical: string | null) {
  stmt(
    'INSERT OR IGNORE INTO cases_sources(case_id, commitment_id, list_hash, generated_at, chains, blocks, row_count, added_at, version, partial) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(caseId, s.commitmentId, s.listHash, s.generatedAt, JSON.stringify(s.chains), JSON.stringify(s.blocks), s.count, s.addedAt, s.version, s.partial === null ? null : s.partial ? 1 : 0);
  if (canonical && sha256(canonical) === s.listHash) putBlob(canonical);
}

/** Insert the seeds that are not targets yet; returns the ones added. */
function insertTargets(caseId: string, seeds: Seed[], at: number): Seed[] {
  const have = (stmt('SELECT COUNT(*) n FROM cases_targets WHERE case_id = ?').get(caseId) as { n: number }).n;
  const ins = stmt(
    `INSERT OR IGNORE INTO cases_targets(case_id, chain_id, address, name, team, rank, source_commitment, value_open_usd, value_open_block, contacts, controls, status, notes, added_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', '', ?, ?)`,
  );
  const added: Seed[] = [];
  for (const s of seeds) {
    const r = ins.run(
      caseId,
      s.chainId,
      s.address,
      s.name,
      s.team,
      s.rank,
      s.source,
      s.valueOpenUsd,
      s.valueOpenBlock,
      s.contacts ? JSON.stringify(s.contacts) : null,
      s.controls ? JSON.stringify(s.controls) : null,
      at,
      at,
    );
    if (Number(r.changes) > 0) added.push(s);
  }
  if (have + added.length > LIMITS.targets) throw bad(`a case holds at most ${LIMITS.targets} targets (it has ${have})`);
  return added;
}

function logTargetsAdded(caseId: string, added: Seed[], source: Source | null, actor: string, at: number) {
  if (!added.length) return;
  appendLog(caseId, {
    kind: 'targets-added',
    actor,
    at,
    body: {
      source: source?.commitmentId ?? null,
      listHash: source?.listHash ?? null,
      count: added.length,
      // the commitment list format: [chainId, address, Math.round(value at open)]; null: no value at open yet
      targets: added.map((s) => [s.chainId, s.address, s.valueOpenUsd === null ? null : Math.round(s.valueOpenUsd)]),
      // rows whose committed value lacked a valuation adapter's answer: valued at the list's block by a revalue
      openIncomplete: added.filter((s) => s.openIncomplete).length || undefined,
    },
  });
}

export type CreateInput = {
  title?: unknown;
  severity?: unknown;
  summary?: unknown;
  embargoUntil?: unknown;
  from?: unknown;
  targets?: unknown;
  ranks?: unknown;
  limit?: unknown;
};

/** What adding targets reports, besides the counts: what is still missing, so the caller can say so. */
export type AddedReport = {
  /** Added targets with no value at open yet (their first revalue sets it). */
  unvalued: number;
  /** Of those, the list rows a valuation adapter had not finished: a revalue values them at the list's block. */
  openIncomplete: number;
  /** Added targets whose contacts still lacked some lookups when they were read. */
  contactsPending: number;
  /** The contacts feature's background lookup jobs for them. */
  contactsJobs: string[];
  /** Plain sentences about the above, for the response and the CLI. */
  warnings: string[];
};

function addedReport(added: Seed[], caseId: string): AddedReport {
  const unvalued = added.filter((s) => s.valueOpenUsd === null).length;
  const incomplete = added.filter((s) => s.openIncomplete);
  const pending = added.filter((s) => (s.contacts?.pending?.length ?? 0) > 0 || !!s.contacts?.job);
  const jobs = [...new Set(pending.map((s) => s.contacts?.job).filter((j): j is string => !!j))].slice(0, 5);
  const warnings: string[] = [];
  if (incomplete.length) {
    const at = [...new Set(incomplete.map((s) => s.valueOpenBlock))].filter((b) => b !== null).slice(0, 3);
    warnings.push(
      `Value: ${incomplete.length} of ${added.length} targets had only part of their value in the list (a valuation adapter had not answered for them at block ${at.join(', ')}), so their value at open is left empty: the next revalue values them at the list's block.`,
    );
  }
  const otherUnvalued = unvalued - incomplete.length;
  if (otherUnvalued > 0)
    warnings.push(`Value: ${otherUnvalued} of ${added.length} targets have no value at open yet (no complete recent value, or the list valued nothing on their chain): their first revalue sets it.`);
  if (pending.length)
    warnings.push(
      `Contacts: ${pending.length} of ${added.length} targets still lacked some lookups when their contacts were read${jobs.length ? ` (background job ${jobs.join(', ')} is looking them up)` : ''}. Refresh the case's contacts once the lookups are done ("Refresh contacts" on the case page, or: cases contacts ${caseId}).`,
    );
  return { unvalued, openIncomplete: incomplete.length, contactsPending: pending.length, contactsJobs: jobs, warnings };
}

/** A case ready to be written: the validated fields and the targets it starts with. Nothing is written yet. */
export type CasePlan = { title: string; severity: Severity; summary: string; embargo: number | null; picked: Picked | null; seeds: Seed[] };

/** Validate a create request and pick its targets (no writes): throws the client errors before anything is looked up. */
export function planCase(input: CreateInput): CasePlan {
  const title = line(input.title, 'title', LIMITS.title, { required: true })!;
  const severity = input.severity === undefined || input.severity === null || input.severity === '' ? 'medium' : oneOf(input.severity, SEVERITIES, 'severity');
  const summary = textField(input.summary, 'summary', LIMITS.summaryBytes) ?? '';
  const embargo = parseEmbargo(input.embargoUntil) ?? null;
  const fromGiven = input.from !== undefined && input.from !== null && input.from !== '';
  const picked = fromGiven ? pickFromCommitment(input.from, { targets: input.targets, ranks: input.ranks, limit: input.limit }) : null;
  if (!fromGiven && given(input.ranks) && input.ranks !== null) throw bad('ranks need from (a commitment id)');
  const manual = !fromGiven && given(input.targets) && input.targets !== null ? manualSeeds(targetList(input.targets)) : [];
  return { title, severity, summary, embargo, picked, seeds: picked ? picked.seeds : manual };
}

export type CreateResult = { case: CaseRow; added: number; capped: boolean } & AddedReport;

/** Write a planned case in one transaction: the case, its source list, the first log entries and its targets. */
export function writeCase(plan: CasePlan, actor: string): CreateResult {
  const { title, severity, summary, embargo, picked } = plan;
  const id = newCaseId();
  const slug = newSlug();
  const t = now();
  let added: Seed[] = [];
  tx(() => {
    stmt(
      `INSERT INTO cases(id, title, summary, severity, status, embargo_until, public_slug, created_at, updated_at, log_seq)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, 0)`,
    ).run(id, title, summary, severity, embargo, slug, t, t);
    if (picked) insertSource(id, picked.source, picked.canonical);
    appendLog(id, {
      kind: 'case-created',
      actor,
      at: t,
      body: {
        title,
        severity,
        embargoUntil: embargo,
        // The list this case works from: the published log proves which list was committed, and when.
        sources: picked ? [sourceBody(picked.source)] : [],
        summary: summary || undefined,
      },
    });
    added = insertTargets(id, plan.seeds, t);
    logTargetsAdded(id, added, picked?.source ?? null, actor, t);
  });
  return { case: requireCase(id), added: added.length, capped: !!picked?.capped, ...addedReport(added, id) };
}

/**
 * Create a case: from a commitment (all rows, a subset, or the top `limit`), or empty / from addresses. Contacts are
 * the ones stored with the list (or the declared security contact); cases/contacts.ts createCaseWithContacts reads them
 * from the contacts feature now instead. `unvalued` counts targets that have no value at open yet: their first
 * revaluation sets it.
 */
export function createCase(input: CreateInput, actor: string): CreateResult {
  return writeCase(planCase(input), actor);
}

const sourceBody = (s: Source) => ({
  commitmentId: s.commitmentId,
  listHash: s.listHash,
  generatedAt: s.generatedAt,
  chains: s.chains,
  blocks: s.blocks,
  count: s.count,
  version: s.version ?? undefined,
  partial: s.partial ?? undefined,
});

export type AddInput = { from?: unknown; targets?: unknown; ranks?: unknown; limit?: unknown };
/** Targets to add, picked and validated (no writes). */
export type AddPlan = { picked: Picked | null; seeds: Seed[] };

export function planAdd(caseId: string, input: AddInput): AddPlan {
  requireCase(caseId);
  const fromGiven = input.from !== undefined && input.from !== null && input.from !== '';
  const picked = fromGiven ? pickFromCommitment(input.from, input) : null;
  if (!fromGiven && !(Array.isArray(input.targets) && input.targets.length)) throw bad('send from (a commitment id) or targets ([chainId, address] pairs)');
  return { picked, seeds: picked ? picked.seeds : manualSeeds(targetList(input.targets)) };
}

export type AddResult = { added: number; skipped: number; total: number } & AddedReport;

export function writeAdd(caseId: string, plan: AddPlan, actor: string): AddResult {
  const { picked, seeds } = plan;
  let added: Seed[] = [];
  tx(() => {
    const c = requireCase(caseId);
    if (c.status === 'closed') throw httpError(409, 'This case is closed; reopen it first');
    const t = now();
    if (picked) insertSource(caseId, picked.source, picked.canonical);
    added = insertTargets(caseId, seeds, t);
    // targets-added names the source list and its hash, so the log records every list the case drew from
    logTargetsAdded(caseId, added, picked?.source ?? null, actor, t);
  });
  return { added: added.length, skipped: seeds.length - added.length, total: targetCounts(caseId).total, ...addedReport(added, caseId) };
}

/** Add targets to an existing case: from a commitment (all, a subset or the top `limit`), or by address. */
export function addTargets(caseId: string, input: AddInput, actor: string): AddResult {
  return writeAdd(caseId, planAdd(caseId, input), actor);
}

/* ------------------------------------------------------------------ refreshing contacts */

/** A contacts snapshot as one private line for the log: team, confidence and every contact with its scope. */
export function contactsLine(s: ContactSnapshot | null): string {
  if (!s) return 'none known';
  const items = s.list.map((c) => `${c.kind} ${c.value}${c.scope === 'contract' ? ' (declared by this contract)' : c.note === 'website' ? ' (website)' : ''}`);
  const head = `${s.team ?? 'no team'}${s.confidence !== null && s.confidence !== undefined ? ` (${s.confidence})` : ''}`;
  const text = `${head}: ${items.length ? items.join('; ') : 'none known'}${s.pending?.length ? ` [lookups pending: ${s.pending.join(', ')}]` : ''}`;
  return text.slice(0, 2000);
}

export type ContactsUpdate = { chainId: number; address: string; securityContact: string | null; answer: unknown };
export type ContactsRefreshResult = { targets: number; changed: number; pending: number; jobs: string[]; asOf: number };

/**
 * Store the contacts feature's current answers for a case's targets (cases/contacts.ts refreshCaseContacts reads them),
 * in one transaction that re-reads the case and every target. A target whose contacts changed gets a target-updated
 * entry with them (a private field: published only as a salted hash), and its team follows the new answer unless a
 * responder set it by hand; an unchanged one only records when it was read.
 */
export function storeContacts(caseId: string, updates: ContactsUpdate[], asOf: number, actor: string): ContactsRefreshResult {
  let changed = 0;
  let pending = 0;
  const jobs = new Set<string>();
  tx(() => {
    const c = requireCase(caseId);
    if (c.status === 'closed') throw httpError(409, 'This case is closed; reopen it first');
    const at = now();
    for (const u of updates) {
      if (!u.answer || typeof u.answer !== 'object') continue; // no answer for this one: keep what it has
      const t = getTarget(caseId, u.chainId, u.address);
      if (!t) continue;
      const before = parseJson<ContactSnapshot | null>(t.contacts, null);
      const next = contactSnapshot({ securityContact: u.securityContact, extras: { contacts: u.answer } }, asOf) ?? before;
      if (!next) continue;
      if ((next.pending?.length ?? 0) > 0 || next.job) pending++;
      if (next.job) jobs.add(next.job);
      if (sameContacts(before, next)) {
        stmt('UPDATE cases_targets SET contacts = ? WHERE case_id = ? AND chain_id = ? AND address = ?').run(JSON.stringify(next), caseId, t.chain_id, t.address);
        continue;
      }
      // The team follows the contacts unless a responder changed it (it no longer is what the last snapshot said).
      const keepTeam = t.team !== null && t.team !== (before?.team ?? null);
      const team = keepTeam ? t.team : (next.team ?? t.team);
      const body: Body = { contacts: contactsLine(next) };
      if (team !== t.team) body.team = [t.team, team];
      stmt('UPDATE cases_targets SET contacts = ?, team = ?, updated_at = ? WHERE case_id = ? AND chain_id = ? AND address = ?').run(JSON.stringify(next), team, at, caseId, t.chain_id, t.address);
      appendLog(caseId, { kind: 'target-updated', actor, at, target: targetKey(t.chain_id, t.address), body });
      changed++;
    }
  });
  return { targets: updates.length, changed, pending, jobs: [...jobs].slice(0, 5), asOf };
}

/** Every target of a case, most important first (rank, then value at open), with what the contacts feature needs. */
export function contactRefs(caseId: string): { chainId: number; address: string; rank: number | null; securityContact: string | null }[] {
  const rows = stmt('SELECT chain_id, address, rank, contacts FROM cases_targets WHERE case_id = ? ORDER BY rank IS NULL, rank, COALESCE(value_open_usd, 0) DESC, chain_id, address').all(caseId) as {
    chain_id: number;
    address: string;
    rank: number | null;
    contacts: string | null;
  }[];
  return rows.map((r) => ({ chainId: r.chain_id, address: r.address, rank: r.rank, securityContact: parseJson<ContactSnapshot | null>(r.contacts, null)?.securityContact ?? null }));
}

/* ------------------------------------------------------------------ changing a case */

export type CasePatch = { title?: unknown; summary?: unknown; severity?: unknown; status?: unknown; embargoUntil?: unknown; force?: unknown };

/**
 * Change title, summary (private), severity, embargo and status. Status moves one stage forward, or back to the
 * previous stage (a reopen, logged as such). Disclosure waits for the embargo unless force is true (logged).
 */
export function patchCase(caseId: string, p: CasePatch, actor: string): CaseRow {
  const title = line(p.title, 'title', LIMITS.title, { required: given(p.title) });
  const summary = textField(p.summary, 'summary', LIMITS.summaryBytes);
  const severity = given(p.severity) ? oneOf(p.severity, SEVERITIES, 'severity') : undefined;
  const status = given(p.status) ? oneOf(p.status, STATUSES, 'status') : undefined;
  const embargo = parseEmbargo(p.embargoUntil);
  if (given(p.force) && typeof p.force !== 'boolean') throw bad('force must be true or false');
  const force = p.force === true;
  tx(() => {
    const c = requireCase(caseId);
    const t = now();
    const changes: Body = {};
    if (title !== undefined && title !== c.title) changes.title = [c.title, title];
    if (severity !== undefined && severity !== c.severity) changes.severity = [c.severity, severity];
    if (embargo !== undefined && embargo !== c.embargo_until) changes.embargoUntil = [c.embargo_until, embargo];
    if (summary !== undefined && summary !== c.summary) changes.summary = summary;
    if (Object.keys(changes).length) {
      if (c.status === 'closed') throw httpError(409, 'This case is closed; reopen it first');
      stmt('UPDATE cases SET title = ?, summary = ?, severity = ?, embargo_until = ?, updated_at = ? WHERE id = ?').run(
        title ?? c.title,
        summary ?? c.summary,
        severity ?? c.severity,
        embargo === undefined ? c.embargo_until : embargo,
        t,
        caseId,
      );
      appendLog(caseId, { kind: 'case-updated', actor, at: t, body: changes });
    }
    if (status !== undefined && status !== c.status) {
      const { advance, back } = transitions(c.status);
      if (status !== advance && status !== back)
        throw httpError(409, `A ${c.status} case can move to ${[advance, back].filter(Boolean).join(' or ')} only (one stage forward, or back to the previous stage)`);
      const until = embargo === undefined ? c.embargo_until : embargo;
      const early = status === 'disclosed' && status === advance && until !== null && t < until;
      if (early && !force) throw httpError(409, 'The embargo has not ended yet. Disclose after it ends, or send force: true to disclose early (the log records it).');
      const disclosedAt = status === 'disclosed' ? (c.status === 'closed' ? c.disclosed_at : t) : status === 'closed' ? c.disclosed_at : null;
      const closedAt = status === 'closed' ? t : null;
      stmt('UPDATE cases SET status = ?, disclosed_at = ?, closed_at = ?, updated_at = ? WHERE id = ?').run(status, disclosedAt, closedAt, t, caseId);
      appendLog(caseId, {
        kind: 'status-changed',
        actor,
        at: t,
        body: { from: c.status, to: status, reopen: status === back ? true : undefined, forced: early ? true : undefined },
      });
    }
  });
  return requireCase(caseId);
}

/* ------------------------------------------------------------------ changing a target */

const CONTACTED = new Set<TargetStatus>(['contacted', 'acknowledged', 'mitigated', 'declined']);
const ACKNOWLEDGED = new Set<TargetStatus>(['acknowledged', 'mitigated', 'declined']);

export type TargetPatch = { status?: unknown; mitigation?: unknown; notes?: unknown; team?: unknown; dismissFlag?: unknown };

/**
 * Change a target's status, mitigation kind, team or private notes. 'mitigated' needs a mitigation kind (giving only
 * a mitigation kind sets the status to mitigated); leaving 'mitigated' clears it. First contact and acknowledgement
 * times are set once; the mitigation time while mitigated. A mitigated or not-affected target loses its funds-moved
 * flag. dismissFlag clears a raised flag and remembers the dismissal (when, and the value then), so revaluing does
 * not raise it again unless the value moves again (revalue.ts nextFlag).
 */
export function patchTarget(caseId: string, chainId: number, address: string, p: TargetPatch, actor: string): TargetRow {
  const status = given(p.status) ? oneOf(p.status, TARGET_STATUSES, 'status') : undefined;
  const mitigation = given(p.mitigation) && p.mitigation !== null && p.mitigation !== '' ? oneOf(p.mitigation, MITIGATIONS, 'mitigation') : given(p.mitigation) ? null : undefined;
  const notes = textField(p.notes, 'notes', LIMITS.notesBytes);
  const team = given(p.team) ? (line(p.team, 'team', LIMITS.team) ?? '') : undefined;
  if (given(p.dismissFlag) && typeof p.dismissFlag !== 'boolean') throw bad('dismissFlag must be true or false');
  const addr = address.toLowerCase();
  tx(() => {
    const c = requireCase(caseId);
    if (c.status === 'closed') throw httpError(409, 'This case is closed; reopen it first');
    const t0 = getTarget(caseId, chainId, addr);
    if (!t0) throw httpError(404, 'That contract is not a target of this case');
    const at = now();
    let next: TargetStatus = status ?? t0.status;
    if (mitigation && status === undefined) next = 'mitigated';
    let mit: Mitigation | null = mitigation === undefined ? t0.mitigation : mitigation;
    if (next === 'mitigated') {
      if (!mit) throw bad(`a mitigated target needs a mitigation kind: ${MITIGATIONS.join(', ')}`);
    } else {
      if (mitigation) throw bad('a mitigation kind applies only to status mitigated');
      mit = null;
    }
    const firstContact = t0.first_contact_at ?? (CONTACTED.has(next) ? at : null);
    const acknowledged = t0.acknowledged_at ?? (ACKNOWLEDGED.has(next) ? at : null);
    const mitigatedAt = next === 'mitigated' ? (t0.status === 'mitigated' && t0.mitigated_at ? t0.mitigated_at : at) : null;
    const settled = next === 'mitigated' || next === 'not-affected';
    // Dismissing applies to a raised flag only (nothing to dismiss otherwise, and no dismissing in advance).
    const dismissing = p.dismissFlag === true && t0.funds_moved_flag === 1 && !settled;
    const flag = settled || dismissing ? 0 : t0.funds_moved_flag;
    const dismissedAt = dismissing ? at : (t0.funds_moved_dismissed_at ?? null);
    const dismissedUsd = dismissing ? (t0.value_latest_usd ?? t0.value_open_usd) : (t0.funds_moved_dismissed_usd ?? null);
    const newTeam = team === undefined ? t0.team : team || null;
    const newNotes = notes === undefined ? t0.notes : notes;
    const body: Body = {};
    if (next !== t0.status) body.status = [t0.status, next];
    if (mit !== t0.mitigation) body.mitigation = [t0.mitigation, mit];
    if (newTeam !== t0.team) body.team = [t0.team, newTeam];
    if (flag !== t0.funds_moved_flag) {
      body.fundsMovedFlag = dismissing ? 'dismissed' : 'cleared';
      if (dismissing && dismissedUsd !== null) body.dismissedAtUsd = Math.round(dismissedUsd);
    }
    if (newNotes !== t0.notes) body.notes = newNotes || '(cleared)';
    if (!Object.keys(body).length) return;
    stmt(
      `UPDATE cases_targets SET status = ?, mitigation = ?, team = ?, notes = ?, funds_moved_flag = ?, funds_moved_dismissed_at = ?, funds_moved_dismissed_usd = ?,
         first_contact_at = ?, acknowledged_at = ?, mitigated_at = ?, updated_at = ?
       WHERE case_id = ? AND chain_id = ? AND address = ?`,
    ).run(next, mit, newTeam, newNotes, flag, dismissedAt, dismissedUsd, firstContact, acknowledged, mitigatedAt, at, caseId, chainId, addr);
    appendLog(caseId, { kind: 'target-updated', actor, at, target: targetKey(chainId, addr), body });
  });
  return getTarget(caseId, chainId, addr)!;
}

/* ------------------------------------------------------------------ manual log entries */

const HTTPS_RE = /^https:\/\/[^\s"'<>`]{1,490}$/i;

/** Validate a manual entry's body against its kind's fields. */
export function manualBody(kind: ManualKind, b: unknown): Body {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('body must be a JSON object');
  const o = b as Record<string, unknown>;
  const allowed: Record<ManualKind, string[]> = {
    'contact-attempt': ['channel', 'to', 'outcome', 'note'],
    response: ['text', 'channel', 'from'],
    note: ['text'],
    disclosure: ['text', 'url'],
  };
  if (Object.keys(o).some((k) => !allowed[kind].includes(k))) throw bad(`a ${kind} body takes only: ${allowed[kind].join(', ')}`);
  let out: Body;
  switch (kind) {
    case 'contact-attempt':
      out = {
        channel: channelOf(o.channel, true),
        to: line(o.to, 'to', LIMITS.contactTo),
        outcome: oneOf(o.outcome, OUTCOMES, 'outcome'),
        note: textField(o.note, 'note', LIMITS.textBytes),
      };
      break;
    case 'response':
      out = { text: textField(o.text, 'text', LIMITS.textBytes, { required: true }), channel: channelOf(o.channel, false), from: line(o.from, 'from', LIMITS.contactTo) };
      break;
    case 'note':
      out = { text: textField(o.text, 'text', LIMITS.textBytes, { required: true }) };
      break;
    case 'disclosure': {
      const url = line(o.url, 'url', LIMITS.url);
      if (url && !HTTPS_RE.test(url)) throw bad('url must be an https:// link');
      out = { text: textField(o.text, 'text', LIMITS.textBytes), url: url || undefined };
      if (!out.text && !out.url) throw bad('a disclosure needs text or url');
      break;
    }
  }
  const clean = stripUndefined(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v === '' ? undefined : v])));
  if (bytes(canonicalJson(clean)) > LIMITS.manualBodyBytes) throw bad(`body: at most ${LIMITS.manualBodyBytes / 1024} KB`);
  return clean;
}

/**
 * Append a manual entry: contact-attempt {channel, to, outcome, note?}, response {text, channel?, from?},
 * note {text}, disclosure {text?, url?}. A contact attempt for a target that is still 'new' also moves it to
 * 'contacted' (its own automatic entry).
 */
export function appendManual(caseId: string, input: { kind?: unknown; target?: unknown; body?: unknown }, actor: string): LogEntry {
  const kind = oneOf(input.kind, MANUAL_KINDS, 'kind');
  const body = manualBody(kind, input.body);
  const ref = input.target === undefined || input.target === null || input.target === '' ? null : parseTargetRef(input.target);
  return tx(() => {
    const c = requireCase(caseId);
    if (c.status === 'closed') throw httpError(409, 'This case is closed; reopen it first');
    const t = ref ? getTarget(caseId, ref.chainId, ref.address) : null;
    if (ref && !t) throw httpError(404, 'That contract is not a target of this case');
    const entry = appendLog(caseId, { kind, actor, target: ref ? targetKey(ref.chainId, ref.address) : null, body });
    if (kind === 'contact-attempt' && t && t.status === 'new') patchTarget(caseId, t.chain_id, t.address, { status: 'contacted' }, actor);
    return entry;
  });
}
