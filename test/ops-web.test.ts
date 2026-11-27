/**
 * ops: the browser module web/features/ops.js, checked statically under Node (there is no DOM here; the page itself
 * is driven in a real browser for the live check).
 *   - #ops-panel outlives every render of a tab, so each listener a render adds to it (or to the form in it) must be
 *     removed with that render: it passes the render's AbortSignal. Without that, listeners piled up on every tab
 *     switch and a single click armed and confirmed a delete at once.
 *   - the CSP rules that can be read off the source: no inline handlers or styles, no innerHTML writes outside setHTML,
 *     no eval, imports only from ../lib.js, download links only from the strict id and file-name patterns.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(fileURLToPath(new URL('../web/features/ops.js', import.meta.url)), 'utf8');
const css = fs.readFileSync(fileURLToPath(new URL('../web/features/ops.css', import.meta.url)), 'utf8');

/** Every `<target>.addEventListener(...)` call: the target expression (its line up to the call) and the argument text. */
function listenerCalls(code: string): { target: string; args: string; line: number }[] {
  const out: { target: string; args: string; line: number }[] = [];
  for (const m of code.matchAll(/\??\.addEventListener\(/g)) {
    let depth = 1;
    let i = m.index! + m[0].length;
    const start = i;
    for (; i < code.length && depth; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') depth--;
    }
    const lineStart = code.lastIndexOf('\n', m.index) + 1;
    out.push({ target: code.slice(lineStart, m.index).trim(), args: code.slice(start, i - 1), line: code.slice(0, m.index).split('\n').length });
  }
  return out;
}

test('every listener on the long-lived panel (and the form in it) goes away with its render', () => {
  const calls = listenerCalls(src);
  const scoped = calls.filter((c) => /^(panel|form)$/.test(c.target) || c.target === "$('#ops-doc-run', panel)");
  assert.ok(scoped.length >= 6, `found ${scoped.length} panel listeners`);
  for (const c of scoped) assert.match(c.args, /\bsignal\b/, `line ${c.line}: ${c.target}.addEventListener without the render's signal`);
  // the only other listeners: the tab list (rebuilt by render), the filter box (inside the panel), the armed Delete button
  for (const c of calls.filter((x) => !scoped.includes(x))) assert.match(c.target, /^(tablist|q|b)$/, `line ${c.line}: unexpected listener target ${c.target}`);
  assert.match(src, /const ac = new AbortController\(\);\s*\n\s*state\.stops\.add\(\(\) => ac\.abort\(\)\);/, 'showTab aborts the previous render through stopAll');
});

test('CSP and escaping rules that can be read off the source', () => {
  assert.ok(!/\son[a-z]+\s*=\s*["'{$]/.test(src), 'no inline event handler attributes');
  assert.ok(!/\sstyle\s*=\s*["']/.test(src), 'no inline style attributes');
  assert.ok(!/\.innerHTML\s*=/.test(src), 'markup only through setHTML');
  assert.ok(!/\beval\(|new Function\(/.test(src), 'no eval');
  assert.deepEqual([...src.matchAll(/^import .* from '([^']+)';/gm)].map((m) => m[1]), ['../lib.js'], 'imports only ../lib.js');
  assert.ok(!/href="\/api\/ops\/exports\/\$\{/.test(src), 'download links come from downloadHref() only');
  assert.match(src, /const downloadHref = \(id, file\) => \(EXPORT_ID\.test\(String\(id\)\) && EXPORT_FILE\.test\(String\(file\)\)/);
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'ops.css uses the theme tokens, no fixed colours');
});

test('the export form starts with the default tables only: valuations and hand-added addresses are opt-in', () => {
  assert.match(src, /isDefaultTable\(t, listing\) \? 'checked' : ''/, 'table boxes follow the server default set');
  assert.match(src, /<input type="checkbox" name="ops-manual" id="ops-manual" \/>/, 'the hand-added box starts unchecked');
  assert.match(src, /if \(\$\('#ops-manual', form\)\?\.checked\) body\.includeManual = true;/);
});

test('after a delete, focus moves to the next export, else the list heading, and the deletion is announced', () => {
  assert.match(src, /id="ops-exports-title" tabindex="-1"/);
  assert.match(src, /id="ops-exports-status" role="status" aria-live="polite"/);
  assert.match(src, /\(next \?\? \$\('#ops-exports-title', panel\)\)\?\.focus\(\)/);
});

test('buttons stay focusable while their work runs (busy, not disabled: a disabled button drops keyboard focus)', () => {
  const src = fs.readFileSync(new URL('../web/features/ops.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\.disabled = (true|false)/);
  for (const guard of ['if (isBusy(go)) return;', "if (!EXPORT_ID.test(String(id)) || isBusy(b)) return;", 'if (isBusy(b)) return;\n      setBusy(b, true);\n      out.setAttribute']) assert.ok(src.includes(guard), guard);
  assert.match(src, /api\('\/api\/ops\/doctor', \{ method: 'POST', body: \{ etherscan: /, 'the doctor is a POST');
  assert.match(src, /<div id="ops-doc-out"><\/div>\n      <p class="sr-only" id="ops-doc-status" role="status"><\/p>/, 'the report is not a live region; the verdict has a status line');
});

test('small text in ops.css meets AA contrast: never the bare accent (4.3:1 on white), the accent-text token instead', () => {
  assert.doesNotMatch(css, /(?:^|[;{\s])color:\s*var\(--accent\)/m, '--accent is 4.30:1 on --panel and 3.94:1 on --bg in the light theme');
  assert.match(css, /\.ops-type \{[^}]*color: var\(--accent-text\)/);
  // The token is defined for both themes in the core stylesheet (5.95:1 on white; the dark theme keeps its accent).
  const core = fs.readFileSync(fileURLToPath(new URL('../web/style.css', import.meta.url)), 'utf8');
  assert.ok((core.match(/--accent-text:/g) ?? []).length >= 2);
});

test("the Doctor tab's description names every check the doctor runs (Sourcify and the data directory were missing)", () => {
  const doctorSrc = fs.readFileSync(fileURLToPath(new URL('../src/features/ops/doctor.ts', import.meta.url)), 'utf8');
  // The checks runDoctor runs: run('<id>', ...), and run(`rpc:${...}`) / run(`blockscout:${...}`) per chain.
  const ids = [...new Set([...doctorSrc.matchAll(/\brun\(\s*['`]([a-z-]+)/g)].map((m) => m[1]))];
  const tab = src.slice(src.indexOf('function renderDoctor('), src.indexOf('const out = ', src.indexOf('function renderDoctor('))).replace(/\s+/g, ' ');
  const says: Record<string, RegExp> = {
    node: /Node version/,
    env: /which keys are set \(counts only, never values\)/,
    sqlite: /SQLite integrity/,
    migrations: /migrations/,
    wal: /write-ahead log/,
    disk: /disk space/,
    'data-dir': /the data directory \(writable for exports\)/,
    jobs: /stuck jobs/,
    background: /unfinished background work/,
    features: /and features\./,
    rpc: /the RPC of every chain/,
    etherscan: /Also check the Etherscan key \(spends one call\)/,
    blockscout: /Blockscout \(the route each chain takes/,
    defillama: /DefiLlama/,
    sourcify: /Sourcify \(the client's state: breaker, daily budgets, User-Agent contact\)/,
  };
  assert.deepEqual(ids.filter((id) => !(id in says)), [], 'a check the description does not know yet: add it to the Doctor tab and here');
  for (const id of ids) assert.match(tab, says[id], id);
  // ... and the checks features register (registerHealthCheck), which the doctor runs too.
  assert.match(doctorSrc, /\bhealthChecks\(\)/);
  assert.match(tab, /Loaded features add their own checks \(the bytecode feature: which disassembler runs\)/);
});
