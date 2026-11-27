// The shipped .env.example names every BLAST_* setting the code reads, so an operator finds each one there (with its
// default and what it does). Reads files only: no src module is loaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO } from './helpers.ts';

function* sources(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (/\.(ts|js)$/.test(e.name)) yield p;
  }
}

/**
 * The settings a .env.example text lists: each by its own entry line, `NAME=` or commented out `# NAME=` (with its
 * default after the `=`), never by a mention in a comment's prose ("... longer than BLAST_X_MS."), which tells an
 * operator nothing they can set.
 */
const entryNames = (text: string): Set<string> => new Set([...text.matchAll(/^#? ?(BLAST_[A-Z0-9_]+)=\S*$/gm)].map((m) => m[1]));

test('.env.example has an entry line for every BLAST_* setting src/ reads', () => {
  const read = new Set<string>();
  // process.env.BLAST_X, and names handed to an env helper as a literal (envInt('BLAST_X', ...), process.env['BLAST_X']).
  for (const f of sources(path.join(REPO, 'src')))
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/process\.env\.(BLAST_[A-Z0-9_]+)|['"`](BLAST_[A-Z0-9_]+)['"`]/g)) read.add(m[1] ?? m[2]);
  assert.ok(read.has('BLAST_WATCH_SCHEDULER') && read.has('BLAST_MAX_VALUATIONS_PER_QUERY'), 'both ways of reading a setting are found');
  const listed = entryNames(fs.readFileSync(path.join(REPO, '.env.example'), 'utf8'));
  const missing = [...read].filter((k) => !listed.has(k)).sort();
  assert.deepEqual(missing, [], `read in src/ but with no entry line (NAME= or # NAME=) in .env.example: ${missing.join(', ')}`);
  // The public RPC settings are also named in the prose around them: their own entry lines are what counts.
  for (const k of ['BLAST_PUBLIC_RPC', 'BLAST_PUBLIC_RPC_AFTER_MS']) assert.ok(read.has(k) && listed.has(k), `${k}: read, and listed on its own line`);
});

test('a setting counts as listed only by its own entry line, not by a mention in comment prose', () => {
  const sample = [
    '# BLAST_PROSE_ONLY says when the pool may use them, and what BLAST_ALSO_PROSE=on would do.',
    '# BLAST_COMMENTED=fallback',
    'BLAST_SET=',
    '#BLAST_TIGHT=1',
    '# see BLAST_INLINE=1 for more',
    '# BLAST_PROSE_EQ=off, and more prose that wraps onto a new comment line',
  ].join('\n');
  assert.deepEqual([...entryNames(sample)].sort(), ['BLAST_COMMENTED', 'BLAST_SET', 'BLAST_TIGHT']);
  // The rule the earlier version of this test used counted every mention.
  const mentioned: string[] = sample.match(/BLAST_[A-Z0-9_]+/g) ?? [];
  assert.ok(mentioned.includes('BLAST_PROSE_ONLY'), 'a mention in prose, which it took for a listing');
});
