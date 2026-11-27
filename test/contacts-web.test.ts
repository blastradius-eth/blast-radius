// contacts (browser): what can be checked without a browser. The module imports ../lib.js, which needs one, so these
// read the files: the plan's deployment tables scroll inside their card on a phone, and the registry view puts focus
// back after a save or a delete. The live behavior is checked in the browser (docs/features/contacts.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p: string) => fs.readFileSync(new URL(`../web/features/${p}`, import.meta.url), 'utf8');

test("the plan's deployment table scrolls inside its card, and no group card grows past the dialog", () => {
  const plan = read('contacts/plan.js');
  const details = plan.slice(plan.indexOf('<details>'), plan.indexOf('</details>'));
  assert.ok(details, 'the deployments are in a <details>');
  assert.match(details, /<div class="ct-listwrap">\s*<table class="simple">/, 'the table is wrapped in the scrolling container');
  const css = read('contacts.css');
  assert.match(css, /\.ct-listwrap\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(css, /\.ct-listwrap\s*\{[^}]*position:\s*relative/, 'it contains the .sr-only header labels (absolutely positioned), which would widen the dialog');
  assert.match(css, /li\.ct-group\s*\{[^}]*min-width:\s*0/, 'a grid item may shrink below its content width');
});

test('the registry view puts focus back after Add/Edit and after Delete, and says "Entry deleted" in a status region', () => {
  const view = read('contacts/view.js');
  assert.match(view, /<p class="sr-only ct-status" role="status" aria-live="polite"><\/p>/);
  const done = view.slice(view.indexOf('onDone:'), view.indexOf('onCancel:'));
  assert.match(done, /await load\(\);[\s\S]*focusEntry\(saved\?\.id/, 'after saving: the saved entry, once the list is redrawn');
  const del = view.slice(view.indexOf("toast('Entry deleted'"));
  assert.match(del, /await load\(\);[\s\S]*announce\('Entry deleted'\);[\s\S]*focusEntry\(nextId, 'del'\)/, 'after deleting: the next entry');
  assert.match(view, /\(target \?\? \$\('\[data-ct-new\]', el\)\)\?\.focus\(\)/, 'else Add entry');
});
