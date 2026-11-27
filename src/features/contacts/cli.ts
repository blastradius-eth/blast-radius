/**
 * CLI: `contacts show|add|list|remove|import|export|securitytxt|plan|refresh`. Data goes to stdout, logs to stderr.
 */
import fs from 'node:fs';
import { DEFAULT_CHAIN, getChain, isChainId, parseChain, parseChains } from '../../chains.ts';
import type { Command, CommandOption } from '../../core/registry.ts';
import { log } from '../../util/log.ts';
import { termJson, termLine, termText } from '../../util/term.ts';
import { describeContract } from './describe.ts';
import { runRefresh, normalizeParams, validateParams } from './job.ts';
import { buildPlan, planCsv, planMarkdown } from './plan.ts';
import { refreshContacts } from './refresh.ts';
import { fetchSecurityTxt } from './securitytxt.ts';
import { deleteEntry, exportEntries, getEntry, importEntries, listEntries, putSecurityTxt, upsertEntry, validateEntry } from './store.ts';
import { domainInput } from './routes.ts';
import { KEY_KINDS, isAddress, type KeyKind } from './util.ts';

/**
 * Where command output goes (stdout; on a terminal with every control, zero-width and bidi character blanked, newlines
 * and tabs kept). Tests replace io.write instead of patching process.stdout.
 */
export const io = { write: (s: string) => void process.stdout.write(process.stdout.isTTY ? termText(s) : s) };
const out = (s: string) => io.write(s.endsWith('\n') ? s : `${s}\n`);
const GROUP = 'Contacts';
const CHAIN: CommandOption = { type: 'string', multiple: true, describe: 'chain id or name (default ethereum)' };

function oneChain(values: Record<string, any>, allowAny = false): number {
  const list: string[] = values.chain ?? [];
  if (allowAny && list.length === 1 && /^(any|all|0)$/i.test(list[0].trim())) return 0;
  const ids = parseChains(list);
  if (ids.length > 1) throw new Error('give one --chain');
  return ids[0] ?? DEFAULT_CHAIN;
}

const day = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : '-');
const usd = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${Math.round(n)}`);
/** Terminal-safe text on one line: control, zero-width and bidi characters blanked (a name with U+202E cannot reorder the line). */
const t = (s: unknown) => termLine(s);
/** JSON for stdout: the characters JSON leaves raw (C1, bidi, zero-width) escaped, lossless. */
const json = (v: unknown) => out(termJson(v, 2));

export const commands: Command[] = [
  {
    name: 'contacts show',
    group: GROUP,
    summary: 'who runs a contract and how to reach them, with every source',
    usage: 'contacts show <address> [--chain C] [--offline] [--refresh] [--etherscan-budget N] [--json]',
    help: `  Without --offline it looks up what the cache lacks (Blockscout, the team's own domains). --refresh looks
  everything up again, including the security.txt of a domain only the contract's own source names (a request
  that tells that domain's owner someone looked).`,
    options: {
      chain: CHAIN,
      offline: { type: 'boolean', describe: 'use cached data only (no network)' },
      refresh: { type: 'boolean', describe: 'look everything up again, ignoring the cache (declared domains included)' },
      'etherscan-budget': { type: 'string', describe: 'Etherscan calls allowed for the creator when Blockscout lacks it (default 0)' },
      json: { type: 'boolean', describe: 'print every source as JSON' },
    },
    run: async ({ values, positionals }) => {
      const chainId = oneChain(values);
      const address = (positionals[0] ?? '').trim().toLowerCase();
      if (!isAddress(address)) throw new Error('give a 0x address');
      let d = describeContract(chainId, address);
      const declared = !!values.refresh;
      if (!values.offline && (values.refresh || d.contacts.pending.some((p) => p !== 'declared-security.txt'))) {
        const r = await refreshContacts(chainId, [address], {
          force: !!values.refresh,
          retryErrors: true,
          declared,
          deadline: Date.now() + 15_000,
          addressInfo: 1,
          securityTxt: 3,
          etherscanBudget: Number(values['etherscan-budget'] ?? 0) || 0,
          priority: 'interactive',
          log: (m) => log.info(m),
        });
        for (const n of r.notes) log.info(n);
        d = describeContract(chainId, address);
      }
      if (values.json) return json(d);
      const c = d.contacts;
      const lines = [`${address} on ${getChain(chainId).name}${d.sources.contract.name ? ` (${t(d.sources.contract.name)})` : ''}`];
      lines.push(
        c.team
          ? `team:        ${t(c.team.name)}  [${c.team.source}${c.team.via !== 'self' && c.team.via !== 'exact' ? ` via ${c.team.via}` : ''}, key ${t(c.team.key)}]`
          : 'team:        unknown',
      );
      lines.push(`confidence:  ${c.confidence}${c.reachable ? '' : '  (no contact route known)'}`);
      if (c.contacts.length) {
        lines.push('contacts:');
        for (const x of c.contacts)
          lines.push(
            `  ${x.kind.padEnd(13)} ${t(x.value)}  (${x.source}${x.note ? `, ${t(x.note)}` : ''}${x.verifiedAt ? `, ${day(x.verifiedAt)}` : ''})${x.scope === 'contract' ? '  [declared by this contract only: reaches its deployer, not the team]' : ''}`,
          );
      } else lines.push('contacts:    none known');
      if (c.securityTxt)
        lines.push(
          `security.txt: ${t(c.securityTxt.url)}  expires ${t(c.securityTxt.expires ?? 'never (no Expires)')}${c.securityTxt.expired ? ' EXPIRED' : ''}${c.securityTxt.canonicalMismatch ? ', Canonical mismatch' : ''}`,
        );
      const cr = d.sources.creation;
      lines.push(`deployer:    ${c.deployer ?? '-'}${cr?.clusterSize ? `  (${cr.clusterSize} looked-up contract${cr.clusterSize === 1 ? '' : 's'} by this account; from ${cr.source})` : ''}`);
      if (c.factory) lines.push(`factory:     ${c.factory}`);
      if (c.publicDeployer) lines.push(`created via: ${c.publicDeployer} (${t(cr?.publicDeployer ?? 'a public CREATE2 deployer')}; names no team)`);
      if (c.labels.length) lines.push(`labels:      ${c.labels.map(t).join(' · ')}`);
      if (c.related.length) lines.push(`also:        ${c.related.map((r) => `${t(r.name)} (${r.source} via ${r.via})`).join('; ')}`);
      if (d.sources.manual.length) lines.push(`registry:    ${d.sources.manual.map((m) => `#${m.entry.id} ${t(m.entry.team)} (${m.via})`).join('; ')}`);
      if (c.pending.length)
        lines.push(
          `not looked up yet: ${c.pending.join(', ')}${c.pending.includes('declared-security.txt') ? '  (declared-security.txt is the file of the domain its own source declares: fetched only with --refresh, since the request tells that domain someone looked)' : ''}`,
        );
      if (d.sources.blockscout.note) lines.push(`note: ${d.sources.blockscout.note}`);
      out(lines.join('\n'));
    },
  },
  {
    name: 'contacts add',
    group: GROUP,
    summary: 'add (or update) a manual registry entry for a contract or a whole family',
    usage:
      'contacts add --team T (--address A | --implementation A | --factory A | --deployer A | --code-hash H)\n  [--chain C|any] --contact kind:value ... [--website URL] [--notes TEXT]',
    help: `  Families: every clone or proxy of an --implementation, every contract a --factory made, every contract with a
  --code-hash, and every contract a --deployer created inherits the team. --chain any applies on every chain.
  Contact kinds: email, url, security-txt, immunefi, telegram, discord, x, github, other.`,
    options: {
      team: { type: 'string', describe: 'team name' },
      address: { type: 'string', describe: 'this contract only' },
      implementation: { type: 'string', describe: 'every proxy or clone of this implementation' },
      factory: { type: 'string', describe: 'every contract this factory created' },
      deployer: { type: 'string', describe: 'every contract this account created' },
      'code-hash': { type: 'string', describe: 'every contract with this runtime code hash' },
      chain: { type: 'string', multiple: true, describe: 'chain id or name, or "any" for every chain (default ethereum)' },
      contact: { type: 'string', multiple: true, describe: 'kind:value, repeatable (email:security@example.org)' },
      website: { type: 'string', describe: 'https URL' },
      notes: { type: 'string', describe: 'free text' },
    },
    run: async ({ values }) => {
      const keys = (['address', 'implementation', 'factory', 'deployer', 'code-hash'] as const).filter((k) => values[k] !== undefined);
      if (keys.length !== 1) throw new Error('give exactly one of --address, --implementation, --factory, --deployer, --code-hash');
      const kind: KeyKind = keys[0];
      const v = validateEntry(
        { kind, chainId: oneChain(values, true), key: values[kind], team: values.team, website: values.website, contacts: values.contact ?? [], notes: values.notes },
        (id) => isChainId(id),
      );
      if (!v.ok) throw new Error(v.errors.join('; '));
      const { entry, created } = upsertEntry(v.entry);
      out(`${created ? 'added' : 'updated'} #${entry.id}: ${t(entry.team)} for ${entry.kind} ${entry.key} on ${entry.chainId === 0 ? 'every chain' : getChain(entry.chainId).name} (${entry.contacts.length} contacts)`);
    },
  },
  {
    name: 'contacts list',
    group: GROUP,
    summary: 'the manual registry (search team, key, website, notes and contacts)',
    usage: 'contacts list [--search TEXT] [--kind K] [--limit N] [--json]',
    options: {
      search: { type: 'string', describe: 'case-insensitive text' },
      kind: { type: 'string', describe: KEY_KINDS.join(' | ') },
      limit: { type: 'string', describe: 'entries to show (default 100, max 500)' },
      json: { type: 'boolean', describe: 'print JSON' },
    },
    run: async ({ values }) => {
      if (values.kind !== undefined && !(KEY_KINDS as readonly string[]).includes(values.kind)) throw new Error(`--kind must be one of ${KEY_KINDS.join(', ')}`);
      const r = listEntries({ q: values.search, kind: values.kind, limit: Number(values.limit) || 100 });
      if (values.json) return json(r);
      if (!r.entries.length) return out('no entries (add one with: contacts add --team T --address A --contact email:...)');
      for (const e of r.entries)
        out(`#${String(e.id).padEnd(5)} ${t(e.team).padEnd(24)} ${e.kind.padEnd(14)} ${e.key}  ${e.chainId === 0 ? 'any chain' : getChain(e.chainId).short}  ${e.contacts.map((c) => `${c.kind}:${t(c.value)}`).join(', ')}`);
      if (r.total > r.entries.length) out(`(${r.total - r.entries.length} more; use --search or --limit)`);
    },
  },
  {
    name: 'contacts remove',
    group: GROUP,
    summary: 'delete a manual registry entry',
    usage: 'contacts remove <id>',
    run: async ({ positionals }) => {
      const id = Number(positionals[0]);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error('give an entry id (see contacts list)');
      const e = getEntry(id);
      if (!e || !deleteEntry(id)) throw new Error(`no entry #${id}`);
      out(`removed #${id} (${t(e.team)})`);
    },
  },
  {
    name: 'contacts import',
    group: GROUP,
    summary: 'import registry entries from a JSON file (an export, or a list of entries)',
    usage: 'contacts import <file.json> [--replace]',
    options: { replace: { type: 'boolean', describe: 'delete every existing entry first (only when the file has valid entries)' } },
    run: async ({ values, positionals }) => {
      const file = positionals[0];
      if (!file) throw new Error('give a JSON file');
      const st = fs.statSync(file);
      if (st.size > 4 * 1024 * 1024) throw new Error('the file is larger than 4 MB');
      let body: unknown;
      try {
        body = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) {
        throw new Error(`${file} is not JSON: ${(e as Error).message}`);
      }
      const r = importEntries(body, (id) => isChainId(id), { replace: !!values.replace });
      out(`created ${r.created}, updated ${r.updated}${r.removed ? `, removed ${r.removed}` : ''}, skipped ${r.errors.length}`);
      for (const e of r.errors.slice(0, 20)) log.warn(`entry ${e.index}: ${e.errors.join('; ')}`);
    },
  },
  {
    name: 'contacts export',
    group: GROUP,
    summary: 'print every registry entry as JSON (the format import reads)',
    usage: 'contacts export [--out file.json]',
    options: { out: { type: 'string', describe: 'write to this file instead of stdout' } },
    run: async ({ values }) => {
      // termJson escapes only what JSON leaves raw (C1, bidi, zero-width): the file and stdout read back the same.
      const text = termJson(exportEntries(), 2);
      if (values.out) {
        fs.writeFileSync(values.out, `${text}\n`, { mode: 0o600 });
        log.info(`wrote ${values.out}`);
      } else out(text);
    },
  },
  {
    name: 'contacts securitytxt',
    group: GROUP,
    summary: "fetch and check a domain's security.txt (RFC 9116)",
    usage: 'contacts securitytxt <domain> [--json]',
    options: { json: { type: 'boolean', describe: 'print the parsed file as JSON' } },
    run: async ({ values, positionals }) => {
      const domain = domainInput(positionals[0] ?? '');
      if (!domain) throw new Error('give a domain such as example.org');
      const f = await fetchSecurityTxt(domain);
      putSecurityTxt(f);
      if (values.json) return json({ domain: f.domain, status: f.status, url: f.url, error: f.error, file: f.parsed });
      out(`${domain}: ${f.status}${f.url ? `  ${t(f.url)}` : ''}${f.error ? `  (${t(f.error)})` : ''}`);
      const p = f.parsed;
      if (!p) return;
      for (const c of p.contacts) out(`  Contact     ${c.kind.padEnd(8)} ${t(c.value)}`);
      out(`  Expires     ${t(p.expires ?? '(missing)')}${p.expired ? '  EXPIRED' : ''}`);
      for (const [k, list] of [
        ['Policy', p.policy],
        ['Encryption', p.encryption],
        ['Canonical', p.canonical],
        ['Ack', p.acknowledgments],
        ['Languages', p.preferredLanguages],
      ] as const)
        if (list.length) out(`  ${k.padEnd(11)} ${list.map(t).join(', ')}`);
      if (p.signed) out('  PGP-signed (signature not verified)');
      for (const i of p.issues) out(`  ! ${t(i)}`);
    },
  },
  {
    name: 'contacts plan',
    group: GROUP,
    summary: 'notification plan: the rows of a stored result grouped by team, with contacts and value',
    usage: 'contacts plan <list id> [--json | --csv]',
    options: { json: { type: 'boolean', describe: 'print JSON' }, csv: { type: 'boolean', describe: 'print CSV (one line per deployment)' } },
    run: async ({ values, positionals }) => {
      const id = (positionals[0] ?? '').trim().toLowerCase().slice(0, 16);
      if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('give a list id: the first 16 hex characters of a list hash');
      const plan = await buildPlan(id);
      if (!plan) throw new Error(`unknown list ${id}`);
      if (values.json) return json(plan);
      if (values.csv) return out(planCsv(plan));
      out(planMarkdown(plan));
      if (plan.summary.pendingRows) log.info(`${plan.summary.pendingRows} rows still lack lookups: blast-radius contacts refresh --commitment ${id}`);
    },
  },
  {
    name: 'contacts refresh',
    group: GROUP,
    summary: 'look up contacts now for addresses or every row of a stored result (what the contacts:refresh job does)',
    usage: 'contacts refresh (<address> ... | --commitment ID) [--chain C] [--etherscan-budget N] [--names N] [--securitytxt N] [--trusted-only] [--force]',
    options: {
      commitment: { type: 'string', describe: 'a list id: every row of that stored result' },
      'trusted-only': { type: 'boolean', describe: "fetch security.txt only from domains a trusted source names (never a domain only a contract's own source declares)" },
      chain: { type: 'string', multiple: true, describe: 'chain of the addresses (default ethereum); with --commitment, only that chain' },
      'etherscan-budget': { type: 'string', describe: 'Etherscan calls for creators Blockscout lacks (default 20, max 200)' },
      names: { type: 'string', describe: 'Blockscout address lookups for names and ENS (default 50, max 500)' },
      securitytxt: { type: 'string', describe: 'security.txt domains to fetch (default 25, max 200)' },
      force: { type: 'boolean', describe: 'ignore the cache' },
    },
    run: async ({ values, positionals }) => {
      const p = normalizeParams({
        chainId: values.chain?.length ? parseChain(values.chain[0]) : values.commitment ? undefined : DEFAULT_CHAIN,
        addresses: positionals.length ? positionals : undefined,
        commitmentId: values.commitment,
        etherscanBudget: values['etherscan-budget'],
        addressInfo: values.names,
        securityTxt: values.securitytxt,
        declared: values['trusted-only'] === true ? false : undefined,
        force: values.force === true,
      });
      const errs = validateParams(p);
      if (errs.length) throw new Error(errs.join('; '));
      let last = 0;
      const r = await runRefresh(p, {
        priority: 'interactive',
        log: (m) => log.info(m),
        progress: (done, total, note) => {
          if (Date.now() - last > 2000) {
            last = Date.now();
            log.info(`${done}/${total ?? '?'} ${note ?? ''}`);
          }
        },
      });
      out(`${r.rows} contracts: ${r.withTeam} with a team, ${r.reachable} with a contact route${r.aborted ? ' (stopped early)' : ''}`);
      for (const c of r.chains) out(`  ${getChain(c.chainId).name}: ${c.creation.found} creators, ${c.metadata.tagged} tagged, ${c.securityTxt.ok}/${c.securityTxt.fetched} security.txt, ${(c.ms / 1000).toFixed(1)} s`);
    },
  },
];

