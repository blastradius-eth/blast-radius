/**
 * `public-check stage`: a clean directory for `vercel deploy --prebuilt` (docs/public-check.md), and `verifyStage`,
 * the allow-list check that refuses anything else in it.
 *
 *   <dir>/.vercel/output/config.json             Build Output API v3: the security headers on every answer, 405 for
 *                                                other methods on the page's files, then the files and the function
 *   <dir>/.vercel/output/static/                 index.html (the page, its metadata inlined), page.js, page.css,
 *                                                favicon.svg: served by the CDN
 *   <dir>/.vercel/output/functions/api/check.func/
 *                                                the one Node.js function, for /api/check: .vc-config.json, index.mjs,
 *                                                handler.mjs, lookup.mjs, limit.mjs (server/*.ts with their types
 *                                                stripped) and the data file
 *
 * No other file: no source of the app, no node_modules, no database, no .env. Field by field, with the Vercel pages
 * they follow, in docs/public-check.md ("What the stage writes").
 */
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { ROOT } from '../../config.ts';
import { SECURITY_HEADERS } from './server/handler.ts';
import { DATA_FILE, parseIndex } from './server/lookup.ts';
import { renderPage } from './server/page.ts';
import { PAGE_FILES } from './server/serve.ts';

/** The public server's folder: what the function and the static files are made from. */
export const SERVER = fileURLToPath(new URL('./server', import.meta.url));
const OUTPUT = path.join('.vercel', 'output');
const FUNC = path.join(OUTPUT, 'functions', 'api', 'check.func');
const STATIC = path.join(OUTPUT, 'static');

/** The function's files: staged name ← server source (types stripped, sibling imports renamed). */
export const FUNCTION_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  'index.mjs': 'vercel.ts',
  'handler.mjs': 'handler.ts',
  'lookup.mjs': 'lookup.ts',
  'limit.mjs': 'limit.ts',
});

/** Every file a staged directory holds (paths relative to it, with /), and the two `vercel link` may add. */
export const STAGED_FILES: readonly string[] = Object.freeze([
  '.vercel/output/config.json',
  '.vercel/output/static/index.html',
  ...Object.values(PAGE_FILES).map(([file]) => `.vercel/output/static/${file}`),
  '.vercel/output/functions/api/check.func/.vc-config.json',
  ...Object.keys(FUNCTION_SOURCES).map((f) => `.vercel/output/functions/api/check.func/${f}`),
  `.vercel/output/functions/api/check.func/${DATA_FILE}`,
]);
export const LINK_FILES: readonly string[] = Object.freeze(['.vercel/project.json', '.vercel/README.txt']);

/** Seconds a check may run before Vercel stops it (it takes about a millisecond; a cold start reads the data file). */
export const MAX_DURATION = 10;

/**
 * The function's .vc-config.json (https://vercel.com/docs/build-output-api/primitives). No `memory`: with Fluid
 * compute the smallest size is the default, 2 GB / 1 vCPU, and on Hobby the only one
 * (https://vercel.com/docs/functions/configuring-functions/memory). No `regions` (the default, iad1), no `environment`
 * (the function needs no setting and holds no key).
 */
export function functionConfig(): Record<string, unknown> {
  return {
    runtime: 'nodejs24.x',
    handler: 'index.mjs',
    launcherType: 'Nodejs',
    shouldAddHelpers: false,
    shouldAddSourcemapSupport: false,
    supportsResponseStreaming: false,
    maxDuration: MAX_DURATION,
  };
}

/** config.json (https://vercel.com/docs/build-output-api/configuration). */
export function outputConfig(): Record<string, unknown> {
  const files = ['index.html', ...Object.values(PAGE_FILES).map(([f]) => f)].map((f) => f.replace(/\./g, '\\.'));
  return {
    version: 3,
    routes: [
      // every answer, static or the function's, gets the security headers (the function also sets them itself)
      { src: '/(.*)', headers: { ...SECURITY_HEADERS, 'strict-transport-security': 'max-age=31536000' }, continue: true },
      // the page's files answer only GET and HEAD
      { src: `/(?:${files.join('|')})?`, methods: ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], status: 405, headers: { allow: 'GET, HEAD' } },
      { handle: 'filesystem' },
    ],
  };
}

/** A server .ts file as the function runs it: types stripped (positions kept), sibling imports pointing at .mjs. */
export function functionFile(source: string): string {
  const code = stripTypeScriptTypes(fs.readFileSync(path.join(SERVER, source), 'utf8'), { mode: 'strip' });
  const renamed = new Map(Object.entries(FUNCTION_SOURCES).map(([staged, src]) => [`./${src}`, `./${staged}`]));
  return code.replace(/(\bfrom\s*)(['"])(\.\/[A-Za-z0-9_-]+\.ts)\2/g, (whole, from: string, q: string, spec: string) => {
    const to = renamed.get(spec);
    if (!to) throw new Error(`${source} imports ${spec}, which the function does not hold`);
    return `${from}${q}${to}${q}`;
  });
}

const rel = (dir: string, p: string) => path.relative(dir, p).split(path.sep).join('/');

/** Write the staged directory (see the module comment), then check it; on any problem nothing deployable is left. */
export function stage(opts: { data: string; out: string; envFile?: string }): { dir: string; files: string[] } {
  const dir = path.resolve(opts.out);
  const root = path.resolve(ROOT);
  if (dir === root || dir.startsWith(root + path.sep) || root.startsWith(dir + path.sep))
    throw new Error('stage outside the checkout: its .env holds keys and its data/ the live database (use a directory of its own)');
  if (fs.existsSync(dir)) {
    const stray = fs.readdirSync(dir).filter((e) => e !== '.vercel');
    if (stray.length) throw new Error(`${dir} is not empty (and not an earlier stage): pick an empty or new directory`);
  }
  const raw = fs.readFileSync(path.resolve(opts.data));
  const index = parseIndex(raw);
  if (!index.meta.code.commit) throw new Error('the index records no commit: build it with --commit (the deploy script passes HEAD’s)');
  fs.rmSync(path.join(dir, OUTPUT), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, FUNC), { recursive: true });
  fs.mkdirSync(path.join(dir, STATIC), { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, OUTPUT, 'config.json'), `${JSON.stringify(outputConfig(), null, 2)}\n`);
    fs.writeFileSync(path.join(dir, STATIC, 'index.html'), renderPage(index.meta));
    for (const [file] of Object.values(PAGE_FILES)) fs.copyFileSync(path.join(SERVER, file), path.join(dir, STATIC, file));
    fs.writeFileSync(path.join(dir, FUNC, '.vc-config.json'), `${JSON.stringify(functionConfig(), null, 2)}\n`);
    for (const [staged, source] of Object.entries(FUNCTION_SOURCES)) fs.writeFileSync(path.join(dir, FUNC, staged), functionFile(source));
    fs.writeFileSync(path.join(dir, FUNC, DATA_FILE), raw);
    const problems = verifyStage(dir, { envFile: opts.envFile });
    if (problems.length) throw new Error(`refusing to finish the stage:\n  ${problems.join('\n  ')}`);
  } catch (e) {
    fs.rmSync(path.join(dir, OUTPUT), { recursive: true, force: true });
    throw e;
  }
  return { dir, files: [...STAGED_FILES] };
}

/** The import specifiers of a module (static imports and re-exports), and whether it has a dynamic import or require. */
export function importsOf(code: string): { specifiers: string[]; dynamic: boolean } {
  const specifiers = [...code.matchAll(/^\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm)].map((m) => m[1] ?? m[2]);
  return { specifiers, dynamic: /\bimport\s*\(|\brequire\s*\(/.test(code) };
}

/** Calls a module of the public server must never make: logging, file writes, network, other processes. */
export const FORBIDDEN_CALLS: readonly [RegExp, string][] = Object.freeze([
  [/\bconsole\s*\./, 'console output'],
  [/\bprocess\s*\.\s*(?:stdout|stderr)\b/, 'process output'],
  [/\bprocess\s*\.\s*env\b/, 'environment variables'],
  [
    /\b(?:writeFile|writeFileSync|writeSync|writev|writevSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|open|openSync)\s*\(/,
    'file writes',
  ],
  [/\bfetch\s*\(/, 'fetch'],
  [/\b(?:https?|http2|net|tls|dgram|dns|child_process|worker_threads|cluster)\b\s*\.\s*(?:request|get|connect|createConnection|lookup|resolve\w*|spawn|exec\w*|fork)\s*\(/, 'network or processes'],
  [/\bnew\s+(?:WebSocket|EventSource|XMLHttpRequest|Worker)\b/, 'network or workers'],
  [/\beval\s*\(|\bnew\s+Function\s*\(/, 'eval'],
]);

/**
 * Names the function's staged files must not use at all, in code or strings (comments do not count): the ways to reach
 * the process, the global object, another builtin, the console, the network or code built from a string without a call
 * FORBIDDEN_CALLS names, such as `process.getBuiltinModule('node:http')`, `const log = console.log`,
 * `const F = Function` or `const W = WebSocket`. Each global of Node 24 that reaches outside the process or runs a
 * string as code is here (WebSocket is one, with no import; EventSource, XMLHttpRequest and Worker are not globals in
 * Node 24, but are in browsers and other runtimes). None of them is needed to answer a check.
 */
export const FORBIDDEN_NAMES: readonly [RegExp, string][] = Object.freeze([
  [/\bprocess\b/, 'the process object'],
  [/\bglobalThis\b|\bglobal\b/, 'the global object'],
  [/\bgetBuiltinModule\b/, 'builtin loading'],
  [/\bconsole\b/, 'the console'],
  [/\bfetch\b/, 'fetch'],
  [/\b(?:WebSocket|EventSource|XMLHttpRequest|Worker)\b/, 'network or workers'],
  [/\beval\b|\bFunction\b|\bconstructor\b/, 'eval or the Function constructor'],
]);

/**
 * Builtins the function's staged files may import, and the only members of each they may use: index.mjs reads its
 * data file, limit.mjs hashes client addresses. Nothing else of node:fs (no write of any kind) or node:crypto.
 */
export const FUNCTION_BUILTINS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'node:fs': Object.freeze(['readFileSync']),
  'node:crypto': Object.freeze(['createHmac', 'randomBytes']),
});

/** Builtins the server's source files may import: the function's, plus node:http and node:util for the local server (serve.ts). */
export const ALLOWED_BUILTINS: readonly string[] = Object.freeze([...Object.keys(FUNCTION_BUILTINS), 'node:http', 'node:util']);

/**
 * `code` with its comments blanked (every character a space, newlines kept), so that the checks read code and strings
 * only. A small JavaScript scanner: strings, template literals (with `${}` nesting) and regular-expression literals are
 * kept as they are. It throws on what it cannot follow (anything left open, a backslash outside a string, which could
 * spell a name with an escape), so that such a file is refused, never read wrongly.
 */
export function stripComments(code: string): string {
  const out: string[] = [];
  const n = code.length;
  // per open `${` of a template literal, the brace depth outside it
  const templates: number[] = [];
  let depth = 0;
  // whether a `/` here starts a regular expression (after an operator, `(`, `,`, a keyword...) or divides
  let regexOk = true;
  let last = '';
  let i = 0;
  const KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  // past the escape at `j`: one character, or the two of a CRLF line continuation
  const skipEscape = (j: number) => (code[j + 1] === '\r' && code[j + 2] === '\n' ? j + 2 : j + 1);
  const template = (from: number) => {
    for (let j = from + 1; j < n; j++) {
      const c = code[j];
      if (c === '\\') j = skipEscape(j);
      else if (c === '`') {
        out.push(code.slice(from, j + 1));
        i = j + 1;
        regexOk = false;
        last = '`';
        return;
      } else if (c === '$' && code[j + 1] === '{') {
        out.push(code.slice(from, j + 2));
        i = j + 2;
        templates.push(depth);
        depth = 0;
        regexOk = true;
        last = '{';
        return;
      }
    }
    throw new Error('a template literal is never closed');
  };
  while (i < n) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      const j = end < 0 ? n : end;
      out.push(blank(code.slice(i, j)));
      i = j;
    } else if (c === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end < 0) throw new Error('a comment is never closed');
      out.push(blank(code.slice(i, end + 2)));
      i = end + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      for (; j < n && code[j] !== c; j++) {
        if (code[j] === '\\') j = skipEscape(j);
        else if (code[j] === '\n' || code[j] === '\r') throw new Error('a string is never closed');
      }
      if (j >= n) throw new Error('a string is never closed');
      out.push(code.slice(i, j + 1));
      i = j + 1;
      regexOk = false;
      last = c;
    } else if (c === '`') template(i);
    else if (c === '/' && regexOk) {
      let j = i + 1;
      let inClass = false;
      for (; j < n; j++) {
        const d = code[j];
        if (d === '\\') j++;
        else if (d === '\n' || d === '\r') throw new Error('a regular expression is never closed');
        else if (inClass) inClass = d !== ']';
        else if (d === '[') inClass = true;
        else if (d === '/') break;
      }
      if (j >= n) throw new Error('a regular expression is never closed');
      j++;
      while (j < n && /[A-Za-z]/.test(code[j])) j++;
      out.push(code.slice(i, j));
      i = j;
      regexOk = false;
      last = '/';
    } else if (c === '}' && depth === 0 && templates.length) {
      // the end of a template literal's ${...}: back into the template
      depth = templates.pop()!;
      template(i);
    } else if (/\s/.test(c)) {
      out.push(c);
      i++;
    } else if (/[\w$]/.test(c) || c > '\u007f') {
      let j = i + 1;
      while (j < n && (/[\w$]/.test(code[j]) || code[j] > '\u007f')) j++;
      const word = code.slice(i, j);
      out.push(word);
      i = j;
      // a keyword before an operand, unless it is a property name (`x.return`)
      regexOk = KEYWORDS.has(word) && last !== '.';
      last = 'w';
    } else if (c === '\\') throw new Error('a backslash outside a string (an escaped name?)');
    else {
      const op = (c === '+' || c === '-') && next === c ? c + c : c;
      if (op === '{') depth++;
      else if (op === '}') depth = Math.max(0, depth - 1);
      out.push(op);
      i += op.length;
      // an operand ended: `)`, `]`, a postfix ++ or --, or a member's dot (`a.b / 2`)
      regexOk = !(op === ')' || op === ']' || op === '++' || op === '--' || op === '.');
      last = op;
    }
  }
  if (templates.length) throw new Error('a template literal is never closed');
  return out.join('');
}

/** A static import declaration where a statement starts: its clause (`x`, `* as x`, `{ a, b as c }`, or none) and specifier. */
const STATIC_IMPORT = /(?<=^|[;}])([ \t]*)import(?:\s+([^'";]+?)\s+from)?\s*(['"])([^'"\n]+)\3/gm;

/**
 * What is wrong with one of the function's staged files (`file` names it in the problems): an import other than a
 * sibling's or a FUNCTION_BUILTINS member's, a builtin used beyond its listed members, a dynamic import or require, any of
 * FORBIDDEN_CALLS, or any of FORBIDDEN_NAMES outside comments. Empty when it is clean.
 */
export function functionFileProblems(file: string, code: string): string[] {
  let bare: string;
  try {
    bare = stripComments(code);
  } catch (e) {
    return [`${file} cannot be checked: ${(e as Error).message}`];
  }
  const problems = new Set<string>();
  const siblings = new Set(Object.keys(FUNCTION_SOURCES).map((f) => `./${f}`));
  const ways = [importsOf(code), importsOf(bare)];
  if (ways.some((w) => w.dynamic)) problems.add(`${file} has a dynamic import or require`);
  // imports and re-exports wherever a statement starts, not only at the start of a line
  const declarations = [...bare.matchAll(STATIC_IMPORT)];
  const reexports = [...bare.matchAll(/\bexport\b[^;'"]*?\bfrom\s*(['"])([^'"\n]+)\1/g)].map((m) => m[2]);
  for (const s of new Set([...ways.flatMap((w) => w.specifiers), ...declarations.map((m) => m[4]), ...reexports]))
    if (!siblings.has(s) && !Object.hasOwn(FUNCTION_BUILTINS, s)) problems.add(`${file} imports ${s}`);
  if (reexports.some((s) => Object.hasOwn(FUNCTION_BUILTINS, s))) problems.add(`${file} re-exports a builtin`);
  // every `import` is a static declaration or import.meta; every builtin binding is used for its listed members only
  let rest = bare;
  for (const m of declarations) rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
  for (const m of declarations) {
    const [, , clause = '', , spec] = m;
    const members = Object.hasOwn(FUNCTION_BUILTINS, spec) ? FUNCTION_BUILTINS[spec] : null;
    if (!members) continue;
    const named = clause.match(/\{([^}]*)\}/);
    for (const part of named ? named[1].split(',') : []) {
      const name = part.trim().split(/\s+as\s+/)[0];
      if (name && !members.includes(name)) problems.add(`${file} imports ${name} from ${spec}, which the function may not use (only ${members.join(', ')})`);
    }
    const binding = clause.replace(/\{[^}]*\}/, '').replace(/^\s*\*\s*as\s+/, '').replace(/,/g, ' ').trim();
    if (!binding) continue;
    if (!/^[A-Za-z_$][\w$]*$/.test(binding)) {
      problems.add(`${file} imports ${spec} in a way the check cannot read`);
      continue;
    }
    for (const u of bare.matchAll(new RegExp(`(?<![\\w$.])${binding.replace(/\$/g, '\\$')}(?![\\w$])(\\s*\\.\\s*([A-Za-z_$][\\w$]*))?`, 'g'))) {
      if (u.index >= m.index && u.index < m.index + m[0].length) continue;
      if (!u[2] || !members.includes(u[2])) problems.add(`${file} uses ${spec} for more than ${members.join(', ')}`);
    }
  }
  if (/\bimport\b(?!\s*\.\s*meta\b)/.test(rest)) problems.add(`${file} has an import that is not a static declaration`);
  for (const [re, what] of FORBIDDEN_CALLS) if (re.test(code) || re.test(bare)) problems.add(`${file} makes ${what}`);
  for (const [re, what] of FORBIDDEN_NAMES) if (re.test(bare)) problems.add(`${file} uses ${what}`);
  return [...problems];
}

/**
 * Check a staged directory: exactly the allow-listed files (and the two `vercel link` may add), no symlink, no SQLite
 * file, no address list in a static file, function files that import only each other and the listed members of
 * FUNCTION_BUILTINS and use none of FORBIDDEN_CALLS and FORBIDDEN_NAMES (functionFileProblems), the exact configs
 * `stage` writes, a data file that parses, and no value of the env file (the checkout's .env by default) anywhere.
 * Returns the problems, naming files and variables, never a value.
 */
export function verifyStage(dir: string, opts: { envFile?: string } = {}): string[] {
  const root = path.resolve(dir);
  const problems: string[] = [];
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) problems.push(`${rel(root, p)} is a symbolic link`);
      else if (st.isDirectory()) walk(p);
      else if (st.isFile()) files.push(rel(root, p));
      else problems.push(`${rel(root, p)} is not a regular file`);
    }
  };
  if (!fs.existsSync(root)) return [`${root} does not exist`];
  walk(root);
  const allowed = new Set([...STAGED_FILES, ...LINK_FILES]);
  const extra = files.filter((f) => !allowed.has(f));
  if (extra.length) problems.push(`not on the allow-list: ${extra.slice(0, 20).join(', ')}${extra.length > 20 ? ` and ${extra.length - 20} more` : ''}`);
  const missing = STAGED_FILES.filter((f) => !files.includes(f));
  if (missing.length) problems.push(`missing: ${missing.join(', ')}`);
  const read = (f: string) => fs.readFileSync(path.join(root, f));
  const present = files.filter((f) => allowed.has(f));
  for (const f of present) {
    const b = read(f);
    if (b.subarray(0, 16).equals(Buffer.from('SQLite format 3\u0000', 'latin1'))) problems.push(`${f} is a SQLite database`);
    if (b.length > 50 * 1024 * 1024) problems.push(`${f} is larger than 50 MB`);
  }
  for (const f of present.filter((x) => x.startsWith('.vercel/output/static/'))) {
    const t = read(f).toString('utf8');
    if (/0x[0-9a-fA-F]{40}/.test(t)) problems.push(`${f} holds an address`);
    if (/<(?:script|link|img|iframe|source|video|audio|embed|object)\b[^>]*\b(?:src|href|data)\s*=\s*["']?(?:https?:)?\/\//i.test(t) || /@import|url\(\s*["']?(?:https?:)?\/\//i.test(t))
      problems.push(`${f} loads something from another origin`);
  }
  const funcDir = '.vercel/output/functions/api/check.func/';
  for (const f of present.filter((x) => x.startsWith(funcDir) && x.endsWith('.mjs'))) problems.push(...functionFileProblems(f, read(f).toString('utf8')));
  const sameJson = (f: string, want: unknown) => {
    if (!present.includes(f)) return;
    try {
      if (JSON.stringify(JSON.parse(read(f).toString('utf8'))) !== JSON.stringify(want)) problems.push(`${f} is not the configuration the stage writes`);
    } catch {
      problems.push(`${f} is not JSON`);
    }
  };
  sameJson('.vercel/output/config.json', outputConfig());
  sameJson(`${funcDir}.vc-config.json`, functionConfig());
  if (present.includes(`${funcDir}${DATA_FILE}`)) {
    try {
      const index = parseIndex(read(`${funcDir}${DATA_FILE}`));
      if (!index.meta.code.commit) problems.push(`${funcDir}${DATA_FILE} records no commit`);
    } catch (e) {
      problems.push(`${funcDir}${DATA_FILE}: ${(e as Error).message}`);
    }
  }
  // no value of the checkout's .env, anywhere (values under 8 characters are too common to mean anything)
  const envFile = opts.envFile ?? path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) {
    const env = parseEnv(fs.readFileSync(envFile, 'utf8'));
    const secrets: [string, string][] = [];
    for (const [name, v] of Object.entries(env)) if (typeof v === 'string' && v.trim().length >= 8) secrets.push([name, v.trim()]);
    for (const f of present) {
      const text = read(f).toString('utf8');
      for (const [name, value] of secrets) if (text.includes(value)) problems.push(`${f} contains the value of ${name} from ${path.basename(envFile)}`);
    }
  }
  return problems;
}
