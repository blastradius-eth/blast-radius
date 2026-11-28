#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { redact } from './config.ts';
import { loadFeatures } from './core/features.ts';
import { commands, ownerOf, type Command, type CommandOption } from './core/registry.ts';
import { openDb } from './db/db.ts';
import { log } from './util/log.ts';

/**
 * The CLI: a thin dispatcher over registered commands (core ones in src/commands/core.ts, others from features).
 *   blast-radius <command words> [options] [args]
 * The longest registered command name matching the leading words wins ('alerts add' before 'alerts'). Each command
 * parses only its own options (strict), and --help is generated from the registry.
 */

const PROG = 'blast-radius';
const INTRO = `${PROG} — who else runs this vulnerable code?`;
const CHAINS_NOTE = `Chains: --chain takes an id, key or alias (1, ethereum, mainnet, 42161, arb, 10, op, 8453, base, 137, polygon).
Commands that work on one chain default to Ethereum. fetch and discover factories without --chain cover every chain.`;
const GROUPS = ['Build the index', 'Ask the question', 'Replays and app', 'Jobs'];
const HELP_OPTION: CommandOption = { type: 'boolean', short: 'h', describe: 'show help' };

const groupOf = (c: Command) => c.group ?? (ownerOf(c) === 'core' ? 'Other' : 'Features');

export function generalHelp(): string {
  const all = commands();
  const groups = [...new Set([...GROUPS, ...all.map(groupOf)])].filter((g) => all.some((c) => groupOf(c) === g));
  const lines = [INTRO, '', `Usage: ${PROG} <command> [options]      ${PROG} <command> --help for its options`, '', CHAINS_NOTE];
  for (const g of groups) {
    lines.push('', g);
    for (const c of all.filter((x) => groupOf(x) === g)) {
      const usage = (c.usage ?? c.name).split('\n');
      if (usage.length === 1 && usage[0].length <= 46) lines.push(`  ${usage[0].padEnd(46)}  ${c.summary}`);
      else lines.push(...usage.map((u) => `  ${u}`), `        ${c.summary}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function commandHelp(c: Command): string {
  const lines = [...(c.usage ?? c.name).split('\n').map((u, i) => `${i ? '       ' : 'Usage: '}${PROG} ${u}`), '', c.summary];
  if (c.help) lines.push('', c.help);
  const opts = Object.entries(c.options ?? {});
  if (opts.length) {
    lines.push('', 'Options:');
    for (const [k, o] of opts) {
      const flag = `${o.short ? `-${o.short}, ` : ''}--${k}${o.type === 'string' ? ' <value>' : ''}${o.multiple ? ' ...' : ''}`;
      lines.push(`  ${flag.padEnd(30)}  ${o.describe ?? ''}`.trimEnd());
    }
  }
  if (/--chain/.test(c.usage ?? '') || 'chain' in (c.options ?? {})) lines.push('', CHAINS_NOTE);
  return `${lines.join('\n')}\n`;
}

/**
 * Find the command: the longest registered name equal to the leading positional words. Options may come before the
 * words; a --flag whose option takes a value (in any command) skips that value.
 */
export function findCommand(argv: string[], all: Command[] = commands()): { cmd: Command; args: string[] } | null {
  const valued = new Set<string>();
  const shortValued = new Set<string>();
  for (const c of all)
    for (const [k, o] of Object.entries({ ...(c.hiddenOptions ?? {}), ...(c.options ?? {}) }))
      if (o.type === 'string') {
        valued.add(k);
        if (o.short) shortValued.add(o.short);
      }
  const positional: number[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--') break;
    if (t.startsWith('--')) {
      if (!t.includes('=') && valued.has(t.slice(2))) i++;
    } else if (t.startsWith('-') && t.length > 1) {
      if (t.length === 2 && shortValued.has(t[1])) i++;
    } else positional.push(i);
  }
  const words = positional.map((i) => argv[i]);
  let best: Command | null = null;
  let bestLen = 0;
  for (const c of all) {
    const parts = c.name.split(' ');
    if (parts.length > bestLen && parts.every((p, k) => words[k] === p)) {
      best = c;
      bestLen = parts.length;
    }
  }
  if (!best) return null;
  const drop = new Set(positional.slice(0, bestLen));
  return { cmd: best, args: argv.filter((_, i) => !drop.has(i)) };
}

/** Run the CLI; resolves with the exit code. */
export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  await loadFeatures();
  const wantsHelp = argv.includes('--help') || argv.includes('-h');
  const found = findCommand(argv);
  if (!found) {
    process.stdout.write(generalHelp());
    const first = argv.find((a) => !a.startsWith('-'));
    return first ? 1 : 0;
  }
  const { cmd, args } = found;
  if (wantsHelp) {
    process.stdout.write(commandHelp(cmd));
    return 0;
  }
  let parsed: { values: Record<string, any>; positionals: string[] };
  try {
    parsed = parseArgs({
      args,
      options: { ...(cmd.hiddenOptions ?? {}), ...(cmd.options ?? {}), help: HELP_OPTION },
      allowPositionals: true,
      strict: true,
    }) as { values: Record<string, any>; positionals: string[] };
  } catch (e) {
    log.error(`${(e as Error).message}\nRun: ${PROG} ${cmd.name} --help`);
    return 1;
  }
  if (cmd.openDb !== false) openDb();
  await cmd.run({ values: parsed.values, positionals: parsed.positionals });
  return 0;
}

/**
 * Whether this module is the program's entry point. import.meta.main exists from Node 24.2 on; on 24.0 and 24.1 it is
 * undefined, so compare this module's URL with the script Node was started with (symlinks resolved).
 */
export function isEntryPoint(meta: { url: string; main?: boolean } = import.meta, argv1: string | undefined = process.argv[1]): boolean {
  if (typeof meta.main === 'boolean') return meta.main;
  if (!argv1) return false;
  try {
    return meta.url === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  runCli().then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (e) => {
      log.error(redact(e instanceof Error ? e.message : e));
      process.exitCode = 1;
    },
  );
}
