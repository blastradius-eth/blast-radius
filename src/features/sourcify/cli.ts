/**
 * CLI: `sourcify status | lookup <chain> <address> | chains <address> | verify-similar <chain> <address> --yes`.
 * Data goes to stdout, progress and logs to stderr. Every string that comes from Sourcify (names, paths, compiler
 * strings, messages) is printed through termLine/termJson: it is third-party text.
 */
import { getChain, parseChain } from '../../chains.ts';
import type { Command } from '../../core/registry.ts';
import { log } from '../../util/log.ts';
import { termJson, termLine } from '../../util/term.ts';
import { DRAWER_FIELDS, type SourcifyField } from './client.ts';
import { lookupAllChains, lookupContract, type Answer } from './lookup.ts';
import { statusReport } from './status.ts';
import { BULK, PROXY, isPlaceholder, utc } from './text.ts';
import { VERIFY, VerifyRefusal, pollVerification, submitSimilarity } from './verify.ts';

/** Where command output goes (stdout). Tests replace out.write instead of patching process.stdout. */
export const out = { write: (s: string) => void process.stdout.write(s) };
const print = (s: string) => out.write(s.endsWith('\n') ? s : `${s}\n`);
const t = termLine;
const GROUP = 'Sourcify';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function addressArg(v: string | undefined): string {
  const a = (v ?? '').trim();
  if (!ADDRESS.test(a)) throw new Error(`give a 0x address (40 hex digits)${v ? `, not "${t(v).slice(0, 50)}"` : ''}`);
  return a.toLowerCase();
}

function chainAddress(positionals: string[], usage: string): { chainId: number; address: string } {
  if (positionals.length !== 2) throw new Error(`usage: blast-radius ${usage}`);
  return { chainId: parseChain(positionals[0]), address: addressArg(positionals[1]) };
}

const day = (s: string | null | undefined) => (s ? t(s).slice(0, 10) : '');
const when = (unixSec: number | null) => (unixSec ? utc(unixSec) : 'unknown');
const pad = (s: string) => s.padEnd(14);

/** The text form of one lookup. */
export function formatAnswer(d: Answer, opts: { sources?: boolean } = {}): string {
  const chain = getChain(d.chainId);
  const lines = [`${d.address} on ${chain.name}`];
  const row = (k: string, v: string) => lines.push(`${pad(`${k}:`)}${v}`);
  if (d.state === 'unsupported') row('sourcify', `Sourcify does not verify contracts on ${chain.name}`);
  else if (d.state === 'disabled') row('sourcify', `lookups are turned off on this server: ${t(d.lookup.error?.message ?? 'Sourcify is turned off')} (nothing cached for this contract)`);
  else if (d.state === 'unknown') row('sourcify', `unknown: ${t(d.lookup.error?.message ?? 'not looked up yet (nothing cached)')}`);
  else if (d.state === 'not_verified') row('sourcify', `not verified${d.checkedAt ? ` (checked ${when(d.checkedAt)})` : ''}`);
  else {
    // Sourcify's null runtime or creation match is "not verified by Sourcify" (not checked, or not matched), not a mismatch.
    const level = (m: string | null) => m ?? 'not verified by Sourcify';
    row('sourcify', `${d.match}  (runtime ${level(d.runtimeMatch)}, creation ${level(d.creationMatch)})${d.verifiedAt ? `, verified ${day(d.verifiedAt)}` : ''}`);
    row('meaning', d.meaning);
    const c = d.compilation;
    if (c) {
      // Sourcify's '<unknown>' placeholders are no name: the index's name stands in, said to be the index's.
      const name = isPlaceholder(c.name) ? null : c.name;
      const fq = isPlaceholder(c.fullyQualifiedName) ? null : c.fullyQualifiedName;
      if (name || fq) row('contract', `${t(name ?? '')}${fq ? `  (${t(fq)})` : ''}`.trim());
      else if (d.index.name) row('contract', `${t(d.index.name)}  (the index's name; Sourcify recorded none)`);
      row('compiler', `${t(c.language ?? '?')}, ${t(c.compiler ?? '?')} ${t(c.compilerVersion ?? '')}`);
    }
    const dep = d.deployment;
    if (dep) {
      if (dep.deployer) row('deployer', `${t(dep.deployer).toLowerCase()}${d.links.deployer ? `  ${d.links.deployer}` : ''}`);
      if (dep.transactionHash) row('creation tx', `${t(dep.transactionHash).toLowerCase()}${d.links.transaction ? `  ${d.links.transaction}` : ''}`);
      if (dep.blockNumber !== null && dep.blockNumber !== undefined) row('block', `${Number(dep.blockNumber).toLocaleString('en-US')}${d.links.block ? `  ${d.links.block}` : ''}`);
    }
    const p = d.proxyResolution;
    // "No known proxy pattern" is what Sourcify checked, not "not a proxy": when the code delegates, say where to look.
    const delegates = d.index.delegates ? `; ${PROXY.delegates}` : '';
    if (p)
      row(
        'proxy',
        p.isProxy
          ? `${t(p.proxyType ?? 'a proxy')} -> ${(p.implementations ?? []).map((i) => `${t(i.address).toLowerCase()}${i.name ? ` (${t(i.name)})` : ''}`).join(', ') || 'implementation unknown'}`
          : `${PROXY.none}${delegates}`,
      );
    else if (d.index.delegates) row('proxy', `${PROXY.unknown}${delegates}`);
  }
  if (d.index.indexed) {
    const cmp = d.compare;
    const facts = [
      d.index.verified
        ? `verified source in the index (${t(d.index.language ?? '?')} ${t(d.index.compilerVersion ?? '?')}${d.index.sourceOrigin ? `, from ${d.index.sourceOrigin === 'sourcify' ? 'Sourcify' : 'Etherscan'}` : ''})`
        : `no verified source in the index (${t(d.index.status ?? '?')})`,
      cmp.compiler ? `compiler ${cmp.compiler === 'agree' ? 'agrees' : 'DIFFERS'}` : '',
    ].filter(Boolean);
    row('index', facts.join('; '));
    if (cmp.note) row('note', cmp.note);
  } else row('index', 'not in the index');
  if (d.repoUrl && d.state !== 'not_verified' && d.state !== 'disabled') row('repository', d.repoUrl);
  if (d.state === 'verified' || d.state === 'not_verified')
    row('looked up', d.lookup.ran ? 'just now (asked Sourcify)' : `from the cache${d.checkedAt ? `, checked ${when(d.checkedAt)}` : ''}`);
  if (d.lookup.error && d.state !== 'unknown') row('lookup', `failed, showing the cache: ${t(d.lookup.error.message)}`);
  if (d.state === 'not_verified') {
    const v = d.verify;
    row(
      'verify',
      !v.enabled
        ? 'verify-similar is off on this server (BLAST_SOURCIFY_VERIFY=on allows it)'
        : v.eligible === false
          ? `not possible: ${t(v.reason ?? '')}`
          : `blast-radius sourcify verify-similar ${d.chainId} ${d.address} --yes  (publishes to Sourcify)`,
    );
    if (v.last) row('last attempt', `#${v.last.id} ${v.last.status}${v.last.code ? ` (${t(v.last.code)})` : ''}, ${utc(v.last.requestedAt)}`);
  }
  if (opts.sources && d.sources) {
    const files = Object.entries(d.sources);
    lines.push(`sources:      ${files.length} file(s)`);
    for (const [path, f] of files) lines.push(`  ${t(path)}  (${(typeof f?.content === 'string' ? f.content.length : 0).toLocaleString('en-US')} chars)`);
  }
  return lines.join('\n');
}

export const commands: Command[] = [
  {
    name: 'sourcify status',
    group: GROUP,
    summary: "the Sourcify client: enabled, pace, breaker, today's lookups against the cap, verify-similar settings",
    usage: 'sourcify status [--json]',
    options: { json: { type: 'boolean', describe: 'print JSON' } },
    run: async ({ values }) => {
      const r = statusReport();
      if (values.json) return print(termJson(r));
      const yes = (b: boolean) => (b ? 'yes' : 'no');
      const n = (x: number) => x.toLocaleString('en-US');
      const lines = [
        `Sourcify: ${r.enabled ? 'enabled' : 'turned off'}  (${t(r.baseUrl)})`,
        `${pad('user agent:')}${t(r.userAgent)}${r.contactSet ? '' : '  (no contact: set one, Sourcify asks API clients for it)'}`,
        `${pad('pace:')}${r.rps} request(s)/s`,
        `${pad('breaker:')}${r.breaker.open ? `open${r.breaker.reason ? ` (${t(r.breaker.reason)})` : ''}${r.breaker.until ? ` until ${new Date(r.breaker.until).toISOString().slice(0, 19)}Z` : ''}` : 'closed'}`,
        `${pad('today:')}${n(r.today.lookups)} lookups of ${n(r.today.cap)} allowed (background ${n(r.today.background)} of ${n(r.today.backgroundCap)}, interactive ${n(r.today.interactive)} of ${n(r.today.interactiveCap)}), ${n(r.today.listPages)} of ${n(r.today.listCap)} listing page(s)`,
        `${pad('pending:')}${n(r.chains.reduce((x, c) => x + c.pendingChecks, 0))} contract(s) wait for a Sourcify check (a later fetch asks)`,
        `${pad('last error:')}${r.lastError ? t(r.lastError) : 'none'}`,
        `${pad('chains:')}${r.chains.map((c) => `${c.name}${c.supported ? '' : ' (not supported)'}`).join(', ')}`,
        `${pad('verify:')}${r.verify.enabled ? `on: ${r.verify.today} of ${r.verify.dailyCap} attempts today, ${r.verify.pending} pending` : 'off (BLAST_SOURCIFY_VERIFY=on allows verify-similar; it publishes to Sourcify)'}`,
        `${pad('check:')}${r.check.status}: ${t(r.check.detail)}`,
        `${pad('contact set:')}${yes(r.contactSet)}`,
        '',
        BULK,
      ];
      print(lines.join('\n'));
    },
  },
  {
    name: 'sourcify lookup',
    group: GROUP,
    summary: 'one contract on Sourcify: verification status and its meaning, compiler, deployer, creation tx and block, proxy',
    usage: 'sourcify lookup <chain> <address> [--cached] [--refresh] [--sources] [--abi] [--json]',
    help: `  Asks Sourcify only for what the cache lacks (a verified contract is never fetched twice). <chain> is an id or a
  name (ethereum, arbitrum, optimism, base, polygon). --sources also fetches the source files (listed by path; with
  --json, in full).`,
    options: {
      cached: { type: 'boolean', describe: 'answer from the cache only (no request)' },
      refresh: { type: 'boolean', describe: 'ask Sourcify again even when cached' },
      sources: { type: 'boolean', describe: 'also fetch the source files' },
      abi: { type: 'boolean', describe: 'also fetch the ABI (shown with --json)' },
      json: { type: 'boolean', describe: 'print JSON' },
    },
    run: async ({ values, positionals }) => {
      const { chainId, address } = chainAddress(positionals, 'sourcify lookup <chain> <address>');
      const fields: SourcifyField[] = [...DRAWER_FIELDS, ...(values.sources ? (['sources'] as const) : []), ...(values.abi ? (['abi'] as const) : [])];
      const d = await lookupContract(chainId, address, { network: !values.cached, refresh: !!values.refresh, fields, priority: 'interactive' });
      print(values.json ? termJson(d) : formatAnswer(d, { sources: !!values.sources }));
      if (d.state === 'unknown' && d.lookup.error) process.exitCode = 1;
    },
  },
  {
    name: 'sourcify chains',
    group: GROUP,
    summary: 'every chain Sourcify has this address verified on (the same address can hold different code elsewhere)',
    usage: 'sourcify chains <address> [--json]',
    options: { json: { type: 'boolean', describe: 'print JSON' } },
    run: async ({ values, positionals }) => {
      if (positionals.length !== 1) throw new Error('usage: blast-radius sourcify chains <address>');
      const address = addressArg(positionals[0]);
      const r = await lookupAllChains(address, { priority: 'interactive' });
      if (values.json) return print(termJson(r));
      if (r.state === 'disabled') return print(`${address}: Sourcify lookups are turned off on this server (${t(r.lookup.error?.message ?? 'Sourcify is turned off')})`);
      if (r.state === 'unknown') {
        process.exitCode = 1;
        return print(`${address}: lookup failed: ${t(r.lookup.error?.message ?? 'unknown error')}`);
      }
      // Sourcify turned off: the cached answer, said to be one.
      const note = r.lookup.error ? `  (from the cache: ${t(r.lookup.error.message)})` : '';
      if (!r.count) return print(`${address}: not verified on any chain Sourcify knows${note ? `\n${note}` : ''}`);
      const known = r.results.filter((x) => x.known);
      const other = r.results.filter((x) => !x.known);
      const lines = [`${address}: verified on Sourcify on ${r.count} chain${r.count === 1 ? '' : 's'}`];
      for (const x of known) lines.push(`  ${`${x.name} (${x.chainId})`.padEnd(24)}${(x.match ?? '-').padEnd(13)}${day(x.verifiedAt)}`);
      if (other.length) lines.push(`  ${known.length ? 'and ' : ''}${other.length} chain${other.length === 1 ? '' : 's'} Blast Radius does not index: ${other.map((x) => x.chainId).join(', ')}`);
      lines.push('  (an address on another chain can hold different code: same deployer and nonce, another contract)');
      if (note) lines.push(note);
      print(lines.join('\n'));
    },
  },
  {
    name: 'sourcify verify-similar',
    group: GROUP,
    summary: "publish a verification of one contract to Sourcify's public database, by similarity to a verified contract",
    usage: 'sourcify verify-similar <chain> <address> --yes [--json]',
    help: `  WRITES to Sourcify's public database and cannot be undone: Sourcify looks for verified contracts whose runtime
  bytecode starts with the same ${VERIFY.minBytes} bytes, recompiles their source and, when one reproduces this contract's
  bytecode, publishes this contract as verified, so anyone can read its source. While a bug is private, think about
  whether that helps someone find it. Off unless BLAST_SOURCIFY_VERIFY=on. Refused before any request for code under
  ${VERIFY.minBytes} bytes (EIP-1167 minimal proxies: verify the implementation), a contract already verified, an attempt
  still running, Sourcify's cooldown after a failed attempt (10 min), and past ${VERIFY.dailyCap} attempts a day. The job
  is followed for at most ${Math.round(VERIFY.pollBudgetMs / 1000)} s.`,
    options: {
      yes: { type: 'boolean', describe: "yes: publish it to Sourcify's public database" },
      json: { type: 'boolean', describe: 'print the final attempt as JSON' },
    },
    run: async ({ values, positionals }) => {
      const { chainId, address } = chainAddress(positionals, 'sourcify verify-similar <chain> <address> --yes');
      if (!values.yes)
        throw new Error(
          `verify-similar publishes a verification of ${address} on ${getChain(chainId).name} to Sourcify's public database, which cannot be undone. Run it again with --yes to go ahead.`,
        );
      let outcome;
      try {
        // Said only once every local check passed (verify turned on, the code long enough, no cooldown or cap): an
        // attempt refused here never claims it asked Sourcify.
        outcome = await submitSimilarity(chainId, address, 'cli', {
          onSend: () => log.info(`sourcify: asking Sourcify to verify ${address} on ${getChain(chainId).name} by similarity (this publishes to its public database)`),
        });
      } catch (e) {
        if (e instanceof VerifyRefusal) throw new Error(`${e.code}: ${e.message}`);
        throw e;
      }
      if (outcome.status === 'already_verified') {
        if (values.json) return print(termJson(outcome));
        return print(`${address}: already verified on Sourcify${outcome.match ? ` (${outcome.match})` : ''}; nothing was published`);
      }
      log.info(`sourcify: Sourcify accepted it (job ${outcome.record.verificationId}, attempt #${outcome.record.id}); following it for at most ${Math.round(VERIFY.pollBudgetMs / 1000)} s`);
      const rec = await pollVerification(outcome.record.id, { onUpdate: (_r, note) => log.info(`sourcify: ${note}`) });
      if (values.json) return print(termJson(rec));
      if (!rec) throw new Error('the attempt disappeared from the database');
      if (rec.status === 'verified') return print(`${address}: verified on Sourcify (${rec.match}) by similarity; attempt #${rec.id}`);
      process.exitCode = 1;
      print(`${address}: ${rec.status}${rec.code ? ` (${t(rec.code)})` : ''}: ${t(rec.message ?? '')}${rec.retryAt ? `; Sourcify accepts another attempt after ${utc(rec.retryAt)}` : ''}`);
    },
  },
];
