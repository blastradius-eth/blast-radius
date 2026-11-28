// The stand-in Vercel CLI behind fakebin/vercel, for tests and dry runs of scripts/public-check-deploy.sh. It never
// contacts Vercel. Every call is appended to $FAKE_VERCEL_LOG. It knows the three commands the script runs:
//   deploy --prebuilt --prod --skip-domain --yes --cwd <dir> --project <p> [--scope <s>]
//       refuses a directory that holds anything but .vercel/output (what --prebuilt uploads), serves that output on a
//       loopback port with emulate.mjs (pid recorded in $FAKE_VERCEL_STATE/pids) and prints its URL: a plain line, or
//       with FAKE_VERCEL_JSON=1 the JSON document of non-interactive mode
//   promote <url> --yes [--scope <s>]
//   domains add <domain> <project> [--scope <s>]
// Anything else exits 3. FAKE_VERCEL_FAIL=<command> makes that command fail (exit 1).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
if (process.env.FAKE_VERCEL_LOG) fs.appendFileSync(process.env.FAKE_VERCEL_LOG, `vercel ${args.join(' ')}\n`);
const die = (m, code = 3) => {
  process.stderr.write(`fake vercel: ${m}\n`);
  process.exit(code);
};
const has = (f) => args.includes(f);
const value = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};
if (process.env.FAKE_VERCEL_FAIL && args[0] === process.env.FAKE_VERCEL_FAIL) die(`${args[0]} failed (FAKE_VERCEL_FAIL)`, 1);

if (args[0] === 'deploy') {
  for (const f of ['--prebuilt', '--prod', '--skip-domain', '--yes']) if (!has(f)) die(`deploy without ${f}`);
  const cwd = value('--cwd');
  if (!cwd || !value('--project')) die('deploy without --cwd or --project');
  const top = fs.readdirSync(cwd);
  if (top.join(',') !== '.vercel') die(`the deploy directory holds ${top.join(', ')}`);
  const inner = fs.readdirSync(path.join(cwd, '.vercel')).filter((e) => e !== 'project.json' && e !== 'README.txt');
  if (inner.join(',') !== 'output') die(`.vercel holds ${inner.join(', ')}`);
  const state = process.env.FAKE_VERCEL_STATE;
  if (!state) die('set FAKE_VERCEL_STATE');
  fs.mkdirSync(state, { recursive: true });
  const portFile = path.join(state, `port-${process.pid}`);
  const child = spawn(process.execPath, [path.join(here, 'emulate.mjs'), path.join(cwd, '.vercel', 'output'), portFile], { detached: true, stdio: 'ignore' });
  child.unref();
  fs.appendFileSync(path.join(state, 'pids'), `${child.pid}\n`);
  const t0 = Date.now();
  while (!fs.existsSync(portFile)) {
    if (Date.now() - t0 > 20_000) die('the emulator did not start');
    await new Promise((r) => setTimeout(r, 50));
  }
  const url = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').trim()}`;
  process.stderr.write('Inspect: https://vercel.example.invalid/inspect (fake)\n');
  if (process.env.FAKE_VERCEL_JSON === '1')
    process.stdout.write(`${JSON.stringify({ status: 'ok', deployment: { id: 'dpl_fake', url, productionUrl: 'fake.example.invalid', inspectorUrl: 'https://vercel.example.invalid/inspect', readyState: 'READY', target: 'production' }, message: `Deployment ${url} ready.` })}\n`);
  else process.stdout.write(`${url}\n`);
} else if (args[0] === 'promote') {
  if (!/^https?:\/\//.test(args[1] ?? '') || !has('--yes')) die('promote <url> --yes');
  process.stdout.write('Success! (fake promote)\n');
} else if (args[0] === 'domains' && args[1] === 'add') {
  if (!args[2] || !args[3]) die('domains add <domain> <project>');
  process.stdout.write(`Success! ${args[2]} added to ${args[3]} (fake)\n`);
} else die(`unexpected: ${args.slice(0, 2).join(' ')}`);
