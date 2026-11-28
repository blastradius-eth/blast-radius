/**
 * public-check: a free public check of one address against the published bug signatures (docs/public-check.md).
 *
 * The public server (server/) is a zero-dependency handler that reads one precomputed data file. This feature's CLI
 * commands make that file and ship it; none of them opens the configured database (Command.openDb: false):
 *
 *   public-check build    the index, from a safe copy of the database (build.ts); never writes to the database
 *   public-check serve    the public server on a local port, for testing (server/serve.ts)
 *   public-check stage    the Vercel Build Output directory, checked against the allow-list (stage.ts)
 *   public-check verify   that check again, on a staged directory
 *   public-check smoke    check a deployment answers as the index says (smoke.ts)
 *   public-check deployment-url   the deployment URL in the saved output of `vercel deploy`
 *
 * scripts/public-check-deploy.sh runs them in order on the operator's machine. The feature registers no route,
 * migration, job or service: the private app is unchanged.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH } from '../../config.ts';
import { registerCommands } from '../../core/registry.ts';
import { buildIndex } from './build.ts';
import { DATA_FILE } from './server/lookup.ts';
import { startServer } from './server/serve.ts';
import { smoke, deploymentUrl } from './smoke.ts';
import { stage, verifyStage } from './stage.ts';

const GROUP = 'Public check';

registerCommands([
  {
    name: 'public-check build',
    group: GROUP,
    openDb: false,
    usage: 'public-check build --out <dir> [--db <file>] [--commit <sha> [--tag <tag>]] [--allow-stale] [--json]',
    summary: 'build the public check index from a safe copy of the database (never writes to it)',
    help:
      '  Copies the database with VACUUM INTO from a read-only connection (the app may be running), migrates the copy,\n' +
      `  matches every published signature on Ethereum, Arbitrum One, OP Mainnet and Base, and writes <dir>/${DATA_FILE}.\n` +
      '  The copy goes to the temporary directory (TMPDIR) and is deleted at the end. No outbound request. It refuses\n' +
      '  an index whose newest contract read is more than 7 days older than the copy (a stalled ingest), unless --allow-stale.',
    options: {
      out: { type: 'string', describe: `directory to write ${DATA_FILE} into` },
      db: { type: 'string', describe: 'the database to read (default: the app’s own, BLAST_DB)' },
      commit: { type: 'string', describe: 'the commit the code is at (the deploy script passes HEAD)' },
      tag: { type: 'string', describe: 'the tag pointing at that commit, if any' },
      'allow-stale': { type: 'boolean', describe: 'build even when the newest contract read is more than 7 days old (the page warns)' },
      json: { type: 'boolean', describe: 'print what was built as JSON on stdout' },
    },
    run: async ({ values }) => {
      if (!values.out) throw new Error('--out <dir> is required');
      const summary = await buildIndex({
        db: values.db ?? DB_PATH,
        out: values.out,
        commit: values.commit ?? null,
        tag: values.tag ?? null,
        allowStale: values['allow-stale'] === true,
      });
      if (values.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    },
  },
  {
    name: 'public-check serve',
    group: GROUP,
    openDb: false,
    usage: 'public-check serve --data <file> [--port <n>] [--host <host>]',
    summary: 'serve the public check locally, for testing: the handler the Vercel function runs, plus the page',
    options: {
      data: { type: 'string', describe: `the ${DATA_FILE} to serve` },
      port: { type: 'string', describe: 'port to listen on (default 8993)' },
      host: { type: 'string', describe: 'address to listen on (default 127.0.0.1)' },
    },
    run: async ({ values }) => {
      if (!values.data) throw new Error('--data <file> is required');
      const port = Number(values.port ?? '8993');
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be a port number');
      const server = await startServer({ data: values.data, port, host: values.host ?? '127.0.0.1' });
      const a = server.address();
      process.stderr.write(`public check: serving ${path.basename(values.data)} on port ${typeof a === 'object' && a ? a.port : port}; Ctrl-C stops it\n`);
      await new Promise<void>((resolve) => {
        const stop = () => server.close(() => resolve());
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    },
  },
  {
    name: 'public-check stage',
    group: GROUP,
    openDb: false,
    usage: 'public-check stage --data <file> --out <dir> [--env-file <file>]',
    summary: 'write the Vercel Build Output directory for the public check, and check it against the allow-list',
    help: '  <dir> must be outside the checkout, and empty or an earlier stage. --env-file (default: the checkout’s .env)\n  is read in memory: no value of it may appear in a staged file.',
    options: {
      data: { type: 'string', describe: `the ${DATA_FILE} to ship` },
      out: { type: 'string', describe: 'the directory to stage into (vercel deploy --prebuilt --cwd <dir>)' },
      'env-file': { type: 'string', describe: 'env file whose values must not appear in the stage (default: .env)' },
    },
    run: async ({ values }) => {
      if (!values.data || !values.out) throw new Error('--data <file> and --out <dir> are required');
      const r = stage({ data: values.data, out: values.out, envFile: values['env-file'] });
      process.stderr.write(`staged ${r.files.length} files in ${r.dir} (allow-list check passed)\n`);
    },
  },
  {
    name: 'public-check verify',
    group: GROUP,
    openDb: false,
    usage: 'public-check verify <dir> [--env-file <file>]',
    summary: 'check a staged directory against the allow-list (no other file, no secret, no database)',
    options: { 'env-file': { type: 'string', describe: 'env file whose values must not appear (default: .env)' } },
    run: async ({ values, positionals }) => {
      if (positionals.length !== 1) throw new Error('give the staged directory');
      const problems = verifyStage(positionals[0], { envFile: values['env-file'] });
      if (problems.length) throw new Error(`the staged directory fails the allow-list check:\n  ${problems.join('\n  ')}`);
      process.stderr.write('allow-list check passed\n');
    },
  },
  {
    name: 'public-check smoke',
    group: GROUP,
    openDb: false,
    usage: 'public-check smoke <deployment-url> --data <file>',
    summary: 'check a deployment of the public check answers exactly as its index says',
    help: '  VERCEL_AUTOMATION_BYPASS_SECRET, when set, is sent as x-vercel-protection-bypass (Deployment Protection).',
    options: { data: { type: 'string', describe: `the ${DATA_FILE} the deployment serves` } },
    run: async ({ values, positionals }) => {
      if (positionals.length !== 1 || !values.data) throw new Error('give the deployment URL and --data <file>');
      const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim() || undefined;
      const r = await smoke(positionals[0], { data: values.data, bypass });
      for (const c of r.checks) process.stderr.write(`${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : `: ${c.detail}`}\n`);
      if (!r.ok) throw new Error('the deployment failed its smoke test');
    },
  },
  {
    name: 'public-check deployment-url',
    group: GROUP,
    openDb: false,
    usage: 'public-check deployment-url <file>',
    summary: 'print the deployment URL found in the saved stdout of vercel deploy (text or JSON)',
    run: async ({ positionals }) => {
      if (positionals.length !== 1) throw new Error('give the file holding the output of vercel deploy');
      const u = deploymentUrl(fs.readFileSync(positionals[0], 'utf8'));
      if (!u) throw new Error('no deployment URL in that output');
      process.stdout.write(`${u}\n`);
    },
  },
]);
