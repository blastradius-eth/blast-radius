/**
 * The case log's hash chain (pure functions, no database).
 *
 * Every log entry is hashed together with the previous entry's hash:
 *
 *   hash = sha256(canonicalJson({ caseId, seq, at, actor, kind, target, body, prev }))
 *
 * `prev` is the previous entry's hash (GENESIS for seq 1), so changing, removing or reordering any entry breaks every
 * link after it. `body` here is the entry's body as it is published: a field that holds private data (a note, the
 * address a contact attempt went to, a team's reply) is replaced by a salted commitment
 *
 *   { "$private": sha256(canonicalJson({ salt, value })) }
 *
 * The plaintext and its salt stay in the private database. So once a case is disclosed, anyone can recompute every
 * entry hash from the published log, private fields included, without learning what those fields said; and the
 * operator can still prove a private field's content later by revealing its value and salt. The 128-bit random salt
 * keeps short values (an email address, "ok") from being guessed by hashing candidates.
 */
import crypto from 'node:crypto';
import { canonicalJson } from '../../util/json.ts';

/** prev of the first entry. */
export const GENESIS = '0'.repeat(64);

export const sha256hex = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

/** A fresh random salt for one private field (128 bits, hex). */
export const newSalt = (): string => crypto.randomBytes(16).toString('hex');

/** Commitment to one private value. */
export const commitValue = (salt: string, value: unknown): string => sha256hex(canonicalJson({ salt, value }));

export type Body = Record<string, unknown>;
/** field name -> salt, for the body's private fields (null when it has none). */
export type Salts = Record<string, string> | null;

/** The body as it is hashed and published: each private field replaced by its commitment. */
export function committedBody(body: Body, salts: Salts): Body {
  if (!salts) return body;
  const out: Body = { ...body };
  for (const [field, salt] of Object.entries(salts)) {
    if (Object.prototype.hasOwnProperty.call(out, field)) out[field] = { $private: commitValue(salt, out[field]) };
  }
  return out;
}

export type HashInput = { caseId: string; seq: number; at: number; actor: string; kind: string; target: string | null; body: Body; prev: string };

/** The entry hash over the committed body. */
export const entryHash = (e: HashInput): string =>
  sha256hex(canonicalJson({ caseId: e.caseId, seq: e.seq, at: e.at, actor: e.actor, kind: e.kind, target: e.target, body: e.body, prev: e.prev }));

/** One stored entry, as the verifier sees it (body = plaintext; null when it could not be parsed). */
export type StoredEntry = { seq: number; at: number; actor: string; kind: string; target: string | null; body: Body | null; salts: Salts; prev: string; hash: string };

export type VerifyResult = {
  ok: boolean;
  entries: number;
  /** Hash of the last entry (GENESIS for an empty log). */
  head: string;
  /** The first link that does not hold, or null. */
  firstBroken: { seq: number; reason: string } | null;
  /** Published (seq, hash) pairs that were checked against the chain. */
  anchors: { seq: number; hash: string; ok: boolean }[];
};

/**
 * Recompute the chain. `recorded` is what the case row says the head is (seq and hash), which catches entries removed
 * from or added to the end outside the log API. `anchors` are (seq, hash) pairs published earlier: each must still
 * be in the chain, which catches a rewrite of the whole chain.
 */
export function verifyEntries(
  caseId: string,
  entries: StoredEntry[],
  recorded?: { seq: number; head: string | null },
  anchors: { seq: number; hash: string }[] = [],
): VerifyResult {
  let prev = GENESIS;
  let broken: VerifyResult['firstBroken'] = null;
  const bySeq = new Map<number, string>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const want = i + 1;
    if (!broken) {
      if (e.seq !== want) broken = { seq: want, reason: e.seq > want ? `entry ${want} is missing` : `entry ${e.seq} appears twice or out of order` };
      else if (e.prev !== prev) broken = { seq: e.seq, reason: "prev_hash is not the previous entry's hash" };
      else if (!e.body || typeof e.body !== 'object' || Array.isArray(e.body)) broken = { seq: e.seq, reason: 'body is not a JSON object' };
      else if (entryHash({ caseId, seq: e.seq, at: e.at, actor: e.actor, kind: e.kind, target: e.target, body: committedBody(e.body, e.salts), prev: e.prev }) !== e.hash)
        broken = { seq: e.seq, reason: "hash does not match the entry's content" };
    }
    bySeq.set(e.seq, e.hash);
    prev = e.hash;
  }
  const head = entries.length ? entries[entries.length - 1].hash : GENESIS;
  if (!broken && recorded && (recorded.seq !== entries.length || (recorded.head ?? GENESIS) !== head)) {
    broken = {
      seq: Math.min(recorded.seq, entries.length) + 1,
      reason: `the case records ${recorded.seq} entries ending in ${String(recorded.head ?? GENESIS).slice(0, 12)}…, but the log holds ${entries.length} (entries were added or removed outside the log)`,
    };
  }
  const checked = anchors.map((a) => ({ seq: a.seq, hash: a.hash, ok: bySeq.get(a.seq) === a.hash }));
  if (!broken) {
    const bad = checked.find((a) => !a.ok);
    if (bad) broken = { seq: bad.seq, reason: `entry ${bad.seq} no longer has the hash published earlier (${bad.hash.slice(0, 12)}…)` };
  }
  return { ok: !broken, entries: entries.length, head, firstBroken: broken, anchors: checked };
}
