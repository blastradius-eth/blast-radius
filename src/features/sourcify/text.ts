/**
 * Plain-language wording shared by the routes and the CLI (the web module keeps the same sentences in
 * web/features/sourcify/render.js).
 */

/** What a Sourcify verification status means. */
export const MEANING = {
  exact_match: 'the same sources and metadata as deployed: recompiling them gives the deployed bytecode, metadata hash included',
  // 'match' does not say the metadata differs: Sourcify could not confirm it is the same. Vyper before 0.4.1 records no
  // hash of its sources at all, so for most Vyper contracts 'match' is the best Sourcify can give.
  match: 'the deployed bytecode: recompiling these files gives the code that runs, but Sourcify could not confirm they are the exact original files (comments, whitespace or file names may differ)',
  none: 'not verified on Sourcify',
} as const;

/** Added to 'match' for a Vyper contract only (Solidity records a hash of its sources: a 'match' there is no ceiling). */
export const VYPER_MATCH_NOTE = 'for Vyper before 0.4.1, which records no hash of its sources, this is the best result Sourcify gives';

export const isMatch = (m: unknown): m is 'exact_match' | 'match' => m === 'exact_match' || m === 'match';

/** A status in words; `language` (Sourcify's compilation.language, or the index's) adds the Vyper note to 'match' for Vyper. */
export const meaningOf = (m: unknown, language?: unknown): string =>
  m === 'exact_match' ? MEANING.exact_match : m === 'match' ? (isVyper(language) ? `${MEANING.match}; ${VYPER_MATCH_NOTE}` : MEANING.match) : MEANING.none;

const isVyper = (language: unknown): boolean => typeof language === 'string' && language.trim().toLowerCase() === 'vyper';

/** A runtime or creation match level in words: Sourcify's null is "not verified by Sourcify" (not checked, or not matched), not a mismatch. */
export const levelText = (m: unknown): string => (m === 'exact_match' ? 'exact match' : m === 'match' ? 'match' : 'not verified by Sourcify');

/** Sourcify's placeholder for a name or path it has no record of ('<unknown>'), or nothing at all. */
export const isPlaceholder = (s: unknown): boolean => typeof s !== 'string' || !s.trim() || /^<unknown>(:<unknown>)?$/i.test(s.trim());

/** What Sourcify's proxy resolution says, without claiming more than it checked. */
export const PROXY = {
  none: 'Sourcify detected no known proxy pattern',
  unknown: 'Sourcify could not resolve it',
  delegates: 'the bytecode delegates (DELEGATECALL): check where it delegates',
} as const;

/** Sourcify's bulk paths: what to use instead of this API for many contracts. */
export const BULK =
  "Sourcify's API serves single contracts. For many contracts or the whole dataset use its Parquet export (about 140 GB, updated daily) or its BigQuery dataset, never a loop over the API.";

/** "0.8.12" from "0.8.12+commit.f00d7308", "v0.8.12" or "vyper:0.3.10"; null when there is no x.y.z. */
export function semver(v: unknown): string | null {
  const m = String(v ?? '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}` : null;
}

/** A UTC time for messages: "2026-11-26 10:42 UTC". */
export const utc = (unixSec: number): string => `${new Date(unixSec * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
