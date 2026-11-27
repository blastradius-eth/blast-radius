/**
 * Fixture: query conditions for test/query.test.ts (loaded through BLAST_FEATURES_DIR=test/fixtures/conditions, also
 * by the CLI child processes that test spawns). Never loaded by the app.
 */
import { registerCondition } from '../../../../src/core/registry.ts';

// No sanitize(): its declared field is copied from bodies and --where as sent; validate() checks it.
registerCondition({
  key: 'zzExcludeName',
  label: 'exclude a name',
  validate: (q) => (typeof q.zzExcludeName === 'string' ? [] : ['zzExcludeName: must be a string']),
  active: (q) => q.zzExcludeName !== undefined,
  filter: (rows, q) => rows.filter((r) => r.name !== q.zzExcludeName),
});

// Two documented fields.
registerCondition({
  key: 'zzOwner',
  label: 'owner',
  help: 'contracts owned by an address',
  fields: { zzOwner: { type: 'string', description: 'owner address' }, zzOwnerChain: { type: 'integer', description: 'chain of the owner' } },
  sanitize: (b) => ({ zzOwner: b.zzOwner, zzOwnerChain: b.zzOwnerChain }),
  active: (q) => typeof q.zzOwner === 'string',
  filter: (rows) => rows,
});

// A buggy one: sanitize() returns a field it does not declare.
registerCondition({
  key: 'zzBuggy',
  label: 'buggy',
  sanitize: (b) => (b.zzBuggy ? { zzBuggy: b.zzBuggy, zzSurprise: 1 } : {}),
  active: () => false,
  filter: (rows) => rows,
});
