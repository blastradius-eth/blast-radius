import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO } from './helpers.ts';

// The core views' layout rules that keep the pages tidy at every width, checked in the source (the web tests run
// without a browser): the result actions stay on one line with a "More" menu, the bulk actions show with a selection,
// the jobs table stacks in a narrow card, and the About page lists the loaded features as a table.
const WEB = path.join(REPO, 'web');
const read = (p: string) => fs.readFileSync(path.join(WEB, p), 'utf8');
const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (selector: string) => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `style.css has a rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at));
};

test('search results: the actions stay on one line; those that do not fit go under "More"; bulk actions show with a selection', () => {
  const js = read('views/search.js');
  assert.match(js, /<div class="tactions resactions" data-tactions>/);
  assert.match(js, /<details class="moremenu" data-moremenu hidden>\s*<summary class="ghost">More<span class="sr-only"> actions<\/span><\/summary>\s*<div class="menu"><\/div>\s*<\/details>/);
  assert.match(js, /const BULK_ACTIONS = new Set\(\['core:copy-addresses', 'core:csv-selected'\]\);/);
  assert.match(js, /if \(BULK_ACTIONS\.has\(a\.id\)\) b\.hidden = !enabled;\n[^\n]*\n  \}\n  fitActions\(\);/, 'syncSelection refits the line after a label or a bulk action changes');
  assert.match(js, /function fitActions\(\) \{[\s\S]*?while \(row\.scrollWidth > row\.clientWidth \+ 1 && shown\.length\) menu\.prepend\(shown\.pop\(\)\);/, 'the line may empty: a last action that does not fit goes under "More" too');
  assert.match(js, /function fitActions\(\) \{[\s\S]*?if \(b\.parentElement !== row \|\| b\.nextElementSibling !== next\) row\.insertBefore\(b, next\);/, 'only buttons out of place move (moving the focused one drops focus)');
  assert.match(css, /@media \(max-width: 640px\) \{ \.resactions > \.moremenu \{ margin-left: auto; \} \}/, 'on phones "More" ends the line, so its menu opens inside the card');
  assert.match(js, /b\.closest\('\[data-moremenu\]'\)\?\.removeAttribute\('open'\); \/\/ a menu item closes its menu/);
  assert.match(js, /if \(lost && V\) focusAction\(a\.id\);/, 'focus goes back to the action, or to "More" when the action is in the closed menu');
  assert.match(js, /document\.removeEventListener\('click', closeMenus\);\n    mine\.ro\?\.disconnect\(\);/, 'leaving the view drops the listener and the observer');
  assert.match(rule('.resactions'), /flex: 1 1 100%; flex-wrap: nowrap; min-width: 0;/);
  assert.match(rule('.moremenu .menu'), /position: absolute;/);
  assert.doesNotMatch(css, /\.restable \{[^}]*overflow: hidden/, 'the results card does not clip the open menu');
  assert.match(css, /button\.ghost, a\.ghost, summary\.ghost \{/, '"More" looks like the buttons beside it');
});

test('index: the jobs table stacks when its card is narrow; a job time wraps between its two phrases', () => {
  assert.match(css, /\.jobs \{ container: jobs \/ inline-size; \}\n@container jobs \(max-width: 560px\) \{\n  \.jobtable, \.jobtable tbody \{ display: block; \}/);
  assert.match(rule('.jobtable .nw'), /white-space: nowrap;/);
  assert.match(read('views/index.js'), /<span class="nw">ran \$\{ran\}<\/span> · ` : ''\}<span class="nw" title=/);
});

test('about: the loaded features are a table, one row per feature with its server part and its browser module', () => {
  const js = read('views/about.js');
  assert.match(js, /function featureTable\(features, modules\) \{/);
  assert.match(js, /<thead><tr><th scope="col">Feature<\/th><th scope="col">Server<\/th><th scope="col">Browser module<\/th><\/tr><\/thead>/);
  assert.match(js, /<th scope="row">\$\{n\}<\/th>/);
});
