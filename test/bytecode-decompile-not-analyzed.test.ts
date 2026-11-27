/**
 * A result cut short before its functions were analyzed (the time limit, the step budget) says what it does not know:
 * its storage and events sections once said "// (none)" (and no events) when no function had been read at all
 * (ux check F7: 51 of 51 functions not analyzed at a 1 s limit, 18 storage variables at 60 s).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';

const { decompile } = await import('../src/features/bytecode/decompile/index.ts');

const hex = zlib.brotliDecompressSync(fs.readFileSync(new URL('./fixtures/decompile/curve-vyper0215.hex.br', import.meta.url))).toString('utf8').trim();
/** The lines from the storage section's header to the first function. */
const head = (text: string) => text.slice(text.indexOf('// Data structures'), text.indexOf('\nfunction ')).split('\n');

test('no function analyzed: storage and events are "not known", never "(none)"', () => {
  const r = decompile(hex, { deadline: Date.now() - 1 });
  const n = r.functions.filter((f) => f.kind !== 'dispatcher').length;
  assert.ok(n > 10 && r.functions.every((f) => f.kind === 'dispatcher' || f.analyzed === false));
  assert.deepEqual(head(r.text), [
    '// Data structures and variables inferred from the use of storage instructions',
    `// (not known: ${n} of ${n} functions were not analyzed)`,
    '',
    '// Events',
    `// (not known: ${n} of ${n} functions were not analyzed)`,
    '',
  ]);
  assert.doesNotMatch(r.text, /\(none\)/);
});

test('some functions analyzed: what they use is listed, and the sections say they are not complete', () => {
  const part = decompile(hex, { maxSteps: 60_000, deadline: Date.now() + 30_000 });
  const own = part.functions.filter((f) => f.kind !== 'dispatcher');
  const stubs = own.filter((f) => f.analyzed === false).length;
  assert.ok(stubs > 0 && stubs < own.length, `${stubs} of ${own.length}`);
  const lines = head(part.text);
  assert.ok(part.storage.length > 0 && part.events.length > 0);
  assert.equal(lines.filter((l) => l === `// (not complete: ${stubs} of ${own.length} functions were not analyzed)`).length, 2);
  // a whole result says neither
  const whole = decompile(hex, { deadline: Date.now() + 30_000 });
  assert.equal(whole.complete, true);
  assert.doesNotMatch(whole.text, /\/\/ \(not (known|complete):/);
});
