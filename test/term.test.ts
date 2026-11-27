import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootTest, prepareEnv, runCliChild, seedContract } from './helpers.ts';

// Contract names, source file names and evidence are attacker-controlled: the core CLI never prints their control
// characters raw (they could erase or forge rows of the ranked list in the operator's terminal).
const env = prepareEnv({ features: 'none' });
after(env.cleanup);
const { d } = await bootTest(env);
const { termLine, termText, termJson } = await import('../src/util/term.ts');

const ch = (...codes: number[]) => String.fromCharCode(...codes);
const ESC = ch(0x1b);
const BEL = ch(0x07);
const RLO = ch(0x202e);
const ZWSP = ch(0x200b);
const C1 = ch(0x9b); // CSI as one C1 byte
const LS = ch(0x2028);
const UNSAFE = new RegExp(`[${ch(0)}-${ch(8)}${ch(0x0b)}-${ch(0x1f)}${ch(0x7f)}-${ch(0x9f)}${ch(0x200b)}-${ch(0x200f)}${ch(0x2028)}-${ch(0x202e)}${ch(0x2066)}-${ch(0x2069)}]`);

test('termLine, termText and termJson', () => {
  const evil = `Pool${ESC}[2K${ch(13)}   1  0x0000  (spoofed row)${ESC}]8;;https://evil.example/${BEL}x${ESC}]8;;${BEL}${RLO}lave${ZWSP}${C1}2J${LS}end\nnext\tcol`;
  assert.ok(!UNSAFE.test(termLine(evil)));
  assert.ok(!termLine(evil).includes('\n') && !termLine(evil).includes('\t'), 'one line');
  assert.ok(!UNSAFE.test(termText(evil)) && termText(evil).includes('\n') && termText(evil).includes('\t'), 'newlines and tabs kept');
  const json = termJson({ name: evil });
  assert.ok(!UNSAFE.test(json), 'nothing raw');
  assert.equal(JSON.parse(json).name, evil, 'lossless: the escapes decode to the same text');
});

test('CLI query: a planted name and evidence cannot reach the terminal raw (text and JSON)', () => {
  const A = `0x${'7'.repeat(40)}`;
  const name = `Pool${ESC}[2K${ch(13)}   1  0x0000000000000000000000000000000000000000  $9.9B  direct  (spoofed row)${RLO}`;
  seedContract(d, { chain: 1, address: A, name, sources: 'S-x', code: 'H-x' });
  d.prepare("INSERT INTO features(chain_id, address, feature) VALUES (1, ?, 'test:planted')").run(A);
  const text = runCliChild(['query', '--feature', 'test:planted', '--no-value']);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes(A));
  assert.ok(!UNSAFE.test(text.stdout), JSON.stringify(text.stdout));
  assert.equal(text.stdout.split('\n').filter((l) => l.includes('spoofed row')).length, 1, 'the name stays on its own row');
  const json = runCliChild(['query', '--feature', 'test:planted', '--no-value', '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.ok(!UNSAFE.test(json.stdout));
  assert.equal(JSON.parse(json.stdout).results[0].name, name, 'JSON keeps the exact name, escaped');
  // Piped CSV is exact (a spreadsheet gets the real data; on a terminal the cells are blanked instead).
  const csv = runCliChild(['query', '--feature', 'test:planted', '--no-value', '--csv']);
  assert.equal(csv.status, 0, csv.stderr);
  assert.ok(csv.stdout.includes(RLO));
});
