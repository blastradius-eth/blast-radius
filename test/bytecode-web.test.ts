/**
 * The bytecode browser module's pure helpers (web/features/bytecode/logic.js), run under Node: how the selectors box
 * splits what people paste, and which similarity threshold the drawer offers first; and Function Search's links
 * (web/features/bytecode/function-search-logic.js): the API URL and the page link keep the chain, page and rank. Also
 * checks the module files follow the web rules that can be checked statically.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const L = await import(String(new URL('../web/features/bytecode/logic.js', import.meta.url)));
const F = await import(String(new URL('../web/features/bytecode/function-search-logic.js', import.meta.url)));
const webDir = fileURLToPath(new URL('../web/features/', import.meta.url));

test('the selectors box splits at line breaks, semicolons and commas outside parentheses, never at spaces', () => {
  const decl = 'function multicall(bytes[] calldata data) external returns (bytes[] memory results)';
  assert.deepEqual(L.splitList(decl), [decl], 'a pasted declaration stays one item');
  assert.deepEqual(L.splitList(`${decl}\nisTrustedForwarder(address forwarder) public view returns (bool);0xa9059cbb, approve(address,uint256)`), [
    decl,
    'isTrustedForwarder(address forwarder) public view returns (bool)',
    '0xa9059cbb',
    'approve(address,uint256)',
  ]);
  assert.deepEqual(L.splitList('foo((uint256,address)[],bytes)\r\n\n  ;  bar()'), ['foo((uint256,address)[],bytes)', 'bar()']);
  // space-separated selectors stay together here: the server splits an item whose parts each parse
  assert.deepEqual(L.splitList('0xa9059cbb 0x095ea7b3'), ['0xa9059cbb 0x095ea7b3']);
  assert.deepEqual(L.splitList(''), []);
  assert.deepEqual(L.splitList(undefined), []);
  assert.deepEqual(L.splitList('a(b,(c,d)), e)'), ['a(b,(c,d))', 'e)'], 'an unbalanced ) does not hide later separators');
});

test('Function Search links keep the chain, page and rank; the default rank adds nothing to them', () => {
  const plain = F.functionSearchParams(' 0x70a08231 ', '1', '3');
  assert.deepEqual(plain, { q: '0x70a08231', chainId: 1, page: 3, rank: 'address' });
  assert.equal(F.functionSearchUrl(plain), '/api/bytecode/function-search?q=0x70a08231&page=3&chainId=1');
  assert.equal(F.functionSearchHref(plain), '#/functions?q=0x70a08231&chainId=1&page=3');
  const ranked = F.functionSearchParams('balanceOf(address)', null, 1, 'holdings');
  assert.deepEqual(ranked, { q: 'balanceOf(address)', chainId: null, page: 1, rank: 'holdings' });
  assert.equal(F.functionSearchUrl(ranked), '/api/bytecode/function-search?q=balanceOf%28address%29&page=1&rank=holdings');
  assert.equal(F.functionSearchHref(ranked), '#/functions?q=balanceOf%28address%29&rank=holdings');
  assert.equal(F.functionSearchHref({ q: '', chainId: 10, page: 1, rank: 'holdings' }), '#/functions?chainId=10&rank=holdings');
  // The pager asks for a page of the ranking already made (read=0); the link never carries it, and nor does the address order.
  assert.equal(F.functionSearchUrl({ ...ranked, read: false }), '/api/bytecode/function-search?q=balanceOf%28address%29&page=1&rank=holdings&read=0');
  assert.equal(F.functionSearchUrl({ ...ranked, read: true }), '/api/bytecode/function-search?q=balanceOf%28address%29&page=1&rank=holdings');
  assert.equal(F.functionSearchHref({ ...ranked, read: false }), '#/functions?q=balanceOf%28address%29&rank=holdings');
  assert.equal(F.functionSearchUrl({ ...plain, read: false }), '/api/bytecode/function-search?q=0x70a08231&page=3&chainId=1');
  for (const rank of [undefined, null, ''])assert.equal(F.functionSearchParams('x()', null, 1, rank).rank, 'address');
  for (const rank of ['HOLDINGS', 'value', 'holdings ']) assert.throws(() => F.functionSearchParams('x()', null, 1, rank), /Rank by chain and address, or by live holdings/);
  assert.deepEqual(F.FUNCTION_SEARCH_RANKS, ['address', 'holdings']);
});

test('the drawer offers the highest threshold that still reaches the most similar code', () => {
  const sims = (...xs: number[]) => ({ similar: xs.map((similarity) => ({ similarity })) });
  assert.equal(L.defaultThreshold(sims(0.95, 0.6)), 0.85);
  assert.equal(L.defaultThreshold(sims(0.819, 0.804, 0.615)), 0.7, 'CRV/ETH: its siblings score 80-82%');
  assert.equal(L.defaultThreshold(sims(0.62)), 0.5);
  assert.equal(L.defaultThreshold(sims(0.85)), 0.85, 'inclusive, as the condition is');
  assert.equal(L.defaultThreshold(sims()), null, 'nothing at least 50% similar: the drawer says so');
  assert.equal(L.defaultThreshold({}), null);
  assert.equal(L.defaultThreshold(null), null);
  assert.deepEqual(L.THRESHOLDS, [0.85, 0.7, 0.5]);
});

test('while part of the index is not analyzed, the drawer neither derives the threshold nor says nothing is similar', () => {
  const sims = (...xs: number[]) => ({ similar: xs.map((similarity) => ({ similarity })) });
  const done = { complete: true, unanalyzed: 0 };
  const partial = { complete: false, unanalyzed: 24_190 };
  assert.equal(L.coverageComplete(done), true);
  assert.equal(L.coverageComplete(partial), false);
  assert.equal(L.coverageComplete(undefined), true, 'an older server sends no coverage');
  assert.deepEqual(L.offerThreshold(sims(0.546), done), { value: 0.5, alone: false });
  assert.deepEqual(L.offerThreshold(sims(), done), { value: 0.85, alone: true }, 'complete and nothing similar: it may say so');
  assert.deepEqual(L.offerThreshold(sims(0.546), partial), { value: 0.85, alone: false }, 'CRV/ETH right after an upgrade: its 80-82% siblings are not analyzed yet');
  assert.deepEqual(L.offerThreshold(sims(), partial), { value: 0.85, alone: false });
  const js = fs.readFileSync(`${webDir}bytecode.js`, 'utf8');
  assert.match(js, /data-bc-backfill/, 'the drawer offers the backfill');
  assert.match(js, /href="#\/index"/, 'and the Index page');
});

test('the module files follow the static web rules: no inline handlers, styles or scripts; only lib.js and own files imported', () => {
  const js = fs.readFileSync(`${webDir}bytecode.js`, 'utf8');
  const logic = fs.readFileSync(`${webDir}bytecode/logic.js`, 'utf8');
  const css = fs.readFileSync(`${webDir}bytecode.css`, 'utf8');
  for (const [name, src] of [
    ['bytecode.js', js],
    ['bytecode/logic.js', logic],
  ] as const) {
    assert.doesNotMatch(src, /\son[a-z]+\s*=\s*["'`$]/i, `${name}: no on…= attributes`);
    assert.doesNotMatch(src, /\sstyle\s*=\s*["'`$]/i, `${name}: no style attributes`);
    assert.doesNotMatch(src, /<script/i, `${name}: no script tags`);
    assert.doesNotMatch(src, /\binnerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, `${name}: markup only through setHTML(html\`…\`)`);
    const imports = [...src.matchAll(/^import\s[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);
    for (const i of imports) assert.ok(i === '../lib.js' || i.startsWith('./bytecode/'), `${name} imports ${i}`);
  }
  assert.doesNotMatch(logic, /^import\s/m, 'logic.js has no imports (it runs under Node)');
  assert.doesNotMatch(css, /@import|url\(/, 'the stylesheet loads nothing else');
  // every registry id is named after the feature
  for (const m of js.matchAll(/register\w+\(\{\s*id:\s*'([^']+)'/g)) assert.match(m[1], /^bytecode(:|$)/, m[1]);
  // every input the search field reads is named after the feature
  for (const m of js.matchAll(/name="([^"]+)"/g)) assert.match(m[1], /^bytecode-/, m[1]);
});

test('docs/features/bytecode.md points only at sections it has ("see ... below")', () => {
  const doc = fs.readFileSync(fileURLToPath(new URL('../docs/features/bytecode.md', import.meta.url)), 'utf8');
  const headings = new Set([...doc.matchAll(/^#+ (.+)$/gm)].map((m) => m[1].trim()));
  assert.doesNotMatch(doc, /see the core request below/, 'that section is "Core hooks this feature uses" now');
  for (const m of doc.replace(/\n/g, ' ').matchAll(/see "([^"]+)" below/g)) assert.ok(headings.has(m[1]), `no section "${m[1]}"`);
});

test('docs/features/bytecode.md names every test of the feature, and "How to test the code view" runs and describes each of the code view’s', () => {
  const doc = fs.readFileSync(fileURLToPath(new URL('../docs/features/bytecode.md', import.meta.url)), 'utf8');
  const folder = (/^Folder: [\s\S]*?\n\n/m.exec(doc)?.[0] ?? '').replace(/\s+/g, ' ');
  const tests = fs.readdirSync(fileURLToPath(new URL('.', import.meta.url))).filter((f) => /^(bytecode[\w-]*|evm-native)\.test\.ts$/.test(f));
  for (const f of tests) assert.ok(folder.includes(`\`test/${f}\``), `the Folder paragraph names test/${f}`);
  // the code view's tests, as the Folder paragraph lists them
  const own = [...(/The code view [\s\S]*?The native disassembler/.exec(folder)?.[0] ?? '').matchAll(/`(test\/[\w-]+\.test\.ts)`/g)].map((m) => m[1]);
  const [, command = '', prose = ''] = /^### How to test the code view\n+```bash\n([\s\S]*?)```([\s\S]*?)^## /m.exec(doc) ?? [];
  const runs = new Set(command.split(/\s+/));
  assert.ok(own.includes('test/bytecode-decompile-http.test.ts') && runs.has('--test'), 'the doc reads as expected');
  for (const f of own) {
    assert.ok(runs.has(f), `the code view's test command runs ${f}`);
    assert.ok(prose.includes(`\`${f}\``), `the code view's tests paragraph says what ${f} checks`);
  }
});

test('web/features/bytecode/decompiled.js names every test that imports it, where it says its pure helpers run under Node', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const src = fs.readFileSync(`${webDir}bytecode/decompiled.js`, 'utf8');
  const header = src.slice(0, src.indexOf('\nimport ')).replace(/\s*\n\/\/\s*/g, ' ');
  const tests = fs.readdirSync(dir).filter((f) => f.endsWith('.test.ts'));
  const importers = tests.filter((f) => /\bimport\(String\(new URL\('\.\.\/web\/features\/bytecode\/decompiled\.js'|from '\.\.\/web\/features\/bytecode\/decompiled\.js'/.test(fs.readFileSync(`${dir}${f}`, 'utf8')));
  assert.ok(importers.includes('bytecode-decompile-http.test.ts'), importers.join(' '));
  for (const f of importers) assert.ok(header.includes(`test/${f}`), `the header names test/${f}`);
});

test('the search section does not carry the core’s "adv" class (the core opens its own regex section by it), and buttons stay focusable while busy', () => {
  const js = fs.readFileSync(new URL('../web/features/bytecode.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../web/features/bytecode.css', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /class="adv[ "]/, 'no details.adv of its own');
  assert.match(js, /<details class="bc-adv bc-search"/);
  assert.match(css, /details\.bc-adv summary \{ cursor: pointer;/, 'the same look, under its own class');
  assert.doesNotMatch(js, /\.disabled = (true|false)/, 'busy + aria-disabled, never disabled (focus would drop to the page)');
});
