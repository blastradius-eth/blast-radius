import { config } from '../config.ts';
import { DEFAULT_CHAIN, chainIds, getChain, parseChain, parseChains } from '../chains.ts';
import { getContract, stmt } from '../db/db.ts';
import { discoverAddresses, discoverBlockscout, discoverNewest, expandFactories } from '../ingest/discover.ts';
import { fetchQueued } from '../ingest/fetch.ts';
import { ingestLanguage, queueByHandHint, queued } from '../ingest/pipeline.ts';
import { compilerEvidence, conditionFields, coverage, runQuery, toCsv, unknownQueryFields, type LibCond, type Query, type ResultRow } from '../query/engine.ts';
import { combine, valueChain } from '../value/valuation.ts';
import { etherscan } from '../sources/etherscan.ts';
import { BlockscoutError, blockscoutRoute, blockscoutStatus, blockscoutUsageLine, CREDITS_PER_CALL, type BlockscoutPriority } from '../sources/blockscout.ts';
import { getJob, listJobs } from '../core/jobs.ts';
import { CORE_QUERY_KEYS, registerCommands, type Command, type CommandOption } from '../core/registry.ts';
import { log } from '../util/log.ts';
import { termJson, termLine, termText } from '../util/term.ts';
import { SOURCIFY_COMMANDS } from './sourcify.ts';

/**
 * The core CLI commands, registered like any feature's. Names, options and output are the ones the CLI had before
 * the registry; `jobs` is new. Every core command still accepts every option the old single parser accepted
 * (LEGACY_OPTIONS, hidden from help), so existing scripts keep working.
 */

/** The option set of the pre-registry CLI (one parser for every command). */
export const LEGACY_OPTIONS: Record<string, CommandOption> = {
  language: { type: 'string' },
  chain: { type: 'string', multiple: true },
  pages: { type: 'string' },
  restart: { type: 'boolean' },
  limit: { type: 'string' },
  tag: { type: 'string' },
  compiler: { type: 'string' },
  feature: { type: 'string', multiple: true },
  inherits: { type: 'string', multiple: true },
  lib: { type: 'string', multiple: true },
  source: { type: 'string' },
  name: { type: 'string' },
  'same-code-as': { type: 'string' },
  block: { type: 'string', multiple: true },
  'min-usd': { type: 'string' },
  'no-value': { type: 'boolean' },
  'no-proxies': { type: 'boolean' },
  json: { type: 'boolean' },
  csv: { type: 'boolean' },
  port: { type: 'string' },
  'skip-ingest': { type: 'boolean' },
};

const CHAIN_ONE: CommandOption = { type: 'string', multiple: true, describe: 'chain id, key or alias (default ethereum)' };
const CHAIN_ANY: CommandOption = { type: 'string', multiple: true, describe: 'one chain, or "all" (default: every chain)' };

const usd = (n: number) =>
  n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(0)}`;
const num = (s?: string) => (s === undefined ? undefined : Number(s));
/** "1 deployment", "39 deployments": a count with its noun. */
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The details column of the query table: name, compiler, role, and the first evidence line that adds something. A
 * compiler condition's evidence repeats the version shown here ('vyper 0.2.15 within "…"'), so it is skipped and the
 * next line (the feature, library, inheritance or clone link that explains the match) is shown instead.
 */
function rowDetails(r: ResultRow, q: Query): string {
  const version = r.compilerVersion ? `${r.language} ${r.compilerVersion}` : null;
  const repeatsVersion = (e: string) => version !== null && !!q.compiler && e === compilerEvidence(r.language, r.compilerVersion, q.compiler);
  const why = r.evidence.find((e) => !repeatsVersion(e));
  // Names and evidence (source file names among them) are attacker-controlled: one terminal-safe line.
  return termLine([r.name, version, r.role === 'implementation' ? 'implementation' : null, why].filter(Boolean).join(' · '));
}

/** One line on how many Etherscan calls this run made, per key and chain (keys shown by label only). */
function logEtherscanUsage() {
  try {
    const used = etherscan()
      .stats()
      .filter((k) => k.calls > 0);
    if (used.length) log.info(`etherscan calls this run: ${used.map((k) => `${k.key} ${k.calls} (${Object.entries(k.byChain).map(([c, n]) => `chain ${c}: ${n}`).join(', ')})`).join('; ')}`);
  } catch {
    /* no key configured: nothing was called */
  }
}

/** One line on this run's Blockscout requests per route, and the PRO credits estimate when PRO answered. */
function logBlockscoutUsage() {
  const line = blockscoutUsageLine();
  if (line) log.info(line);
}

/** A CLI discovery walk runs as 'interactive' Blockscout work when it is this short or shorter (pages). */
export const CLI_INTERACTIVE_PAGES = 20;

/**
 * The Blockscout priority of a CLI discovery walk. A bounded one (--pages N with N at most CLI_INTERACTIVE_PAGES, or
 * --newest, 20 pages by default) is 'interactive': someone runs it and waits. A walk without --pages (the whole
 * listing: Arbitrum lists about 1.5 million verified contracts, some 30,000 pages at about 20 credits each through the
 * PRO API) or a longer one runs as 'background' work, so it stops at the credit reserve and the hourly background
 * budget instead of spending what is kept for people (the cursor resumes it on the next run).
 */
export function cliWalkPriority(pages: number | undefined, newest = false): BlockscoutPriority {
  const n = pages ?? (newest ? 20 : undefined);
  return n !== undefined && Number.isFinite(n) && n <= CLI_INTERACTIVE_PAGES ? 'interactive' : 'background';
}

/** Before a CLI walk that goes through the PRO API: the credits estimate and what the walk may spend. */
function logWalkCost(chainId: number, pages: number | undefined, priority: BlockscoutPriority) {
  const r = blockscoutRoute(chainId, priority);
  if (r.via !== 'pro') return;
  const c = blockscoutStatus().credits;
  const left = c.remaining !== null && !c.stale ? `; about ${c.remaining.toLocaleString('en-US')} credits left` : '';
  const name = getChain(chainId).name;
  log.info(
    priority === 'interactive'
      ? `discovery on ${name} goes through api.blockscout.com: up to ${pages ?? 20} page${(pages ?? 20) === 1 ? '' : 's'}, about ${CREDITS_PER_CALL} API credits each${left}`
      : `discovery on ${name} goes through api.blockscout.com (about ${CREDITS_PER_CALL} API credits a page${left}): a walk of more than ${CLI_INTERACTIVE_PAGES} pages runs as background work, so it stops at the credit reserve (BLAST_BLOCKSCOUT_CREDIT_RESERVE) and the hourly background budget (BLAST_BLOCKSCOUT_BACKGROUND_CREDITS_PER_HOUR); --pages N (up to ${CLI_INTERACTIVE_PAGES}) runs as interactive work`,
  );
}

/** What a CLI user can do about a discovery refusal, appended to its message. */
function discoveryAdvice(e: unknown, chainId: number, priority: BlockscoutPriority) {
  if (!(e instanceof BlockscoutError)) return;
  if (e.kind === 'plan' || e.kind === 'challenge') e.message += `; ${queueByHandHint(chainId)}`;
  else if (e.kind === 'credits' && priority === 'background')
    e.message += `; the next run continues the walk from here (--pages N, up to ${CLI_INTERACTIVE_PAGES}, runs as interactive work)`;
}

function parseLib(s: string): LibCond {
  const at = s.lastIndexOf('@');
  const body = at > 0 ? s.slice(0, at) : s;
  const version = at > 0 ? s.slice(at + 1) : undefined;
  const colon = body.indexOf(':');
  return colon > 0 ? { lib: body.slice(0, colon), file: body.slice(colon + 1), version } : { file: body, version };
}

/** --chain for single-chain commands (default Ethereum). */
function oneChain(name: string, values: Record<string, any>): number {
  const ids = parseChains(values.chain ?? []);
  if (ids.length > 1) throw new Error(`${name} works on one chain at a time; pass a single --chain`);
  return ids[0] ?? DEFAULT_CHAIN;
}
/** --chain where omitted (or "all") means every chain. */
function anyChain(name: string, values: Record<string, any>): number | undefined {
  const args: string[] = values.chain ?? [];
  return args.length && !args.some((c) => c.trim().toLowerCase() === 'all') ? oneChain(name, values) : undefined;
}
/** --block: "N" or "latest" (block), or "<chain>:<N|latest>" (blocks, per chain). */
function parseBlocks(values: Record<string, any>): { block: number | 'latest'; blocks: Record<string, number | 'latest'> } {
  const blockValue = (s: string): number | 'latest' => (s.trim() === 'latest' ? 'latest' : Number(s.replace(/[,_\s]/g, '')));
  let block: number | 'latest' = 'latest';
  const blocks: Record<string, number | 'latest'> = {};
  for (const b of (values.block ?? []) as string[]) {
    const m = b.match(/^([^:]+):(.+)$/);
    if (m) blocks[String(parseChain(m[1]))] = blockValue(m[2]);
    else block = blockValue(b);
  }
  return { block, blocks };
}

const BUILD = 'Build the index';
const ASK = 'Ask the question';
const APP = 'Replays and app';
const JOBS = 'Jobs';

const core = (c: Command): Command => ({ ...c, hiddenOptions: LEGACY_OPTIONS });

const CORE_COMMANDS: Command[] = [
  {
    name: 'ingest',
    group: BUILD,
    usage: 'ingest [--chain C] --language vyper|solidity [--pages N]\ningest [--chain C] --source sourcify [--pages N]',
    summary: 'discover + fetch + expand factories until done',
    options: {
      chain: CHAIN_ONE,
      language: { type: 'string', describe: 'vyper (default) or solidity (Blockscout lists one language)' },
      source: { type: 'string', describe: 'blockscout (default) or sourcify: Sourcify lists every language, keyless, on every chain it serves' },
      pages: {
        type: 'string',
        describe: `stop discovery after N pages (Blockscout: up to ${CLI_INTERACTIVE_PAGES} is interactive work, more or none background; Sourcify: pages of 200, 1-50, default 5)`,
      },
    },
    run: async ({ values }) => {
      const chainId = oneChain('ingest', values);
      const pages = num(values.pages);
      const source = (values.source ?? 'blockscout').trim().toLowerCase();
      if (source !== 'blockscout' && source !== 'sourcify') throw new Error('--source must be blockscout or sourcify');
      if (source === 'sourcify') {
        if (pages !== undefined && !(Number.isInteger(pages) && pages >= 1 && pages <= 50))
          throw new Error("--pages must be a whole number from 1 to 50 with --source sourcify (Sourcify's API serves single contracts; for a full backfill use its Parquet export)");
        if (values.language) log.info('--source sourcify lists every language: --language is not used for discovery');
        await ingestLanguage(chainId, 'vyper', { pages, source: 'sourcify' });
        logEtherscanUsage();
        return;
      }
      // Someone runs it and waits ('interactive'), unless the walk is unbounded or long (background: see cliWalkPriority).
      const priority = cliWalkPriority(pages);
      logWalkCost(chainId, pages, priority);
      try {
        await ingestLanguage(chainId, (values.language ?? 'vyper') as 'vyper' | 'solidity', { pages, priority });
      } finally {
        logBlockscoutUsage();
      }
      logEtherscanUsage();
    },
  },
  {
    name: 'discover',
    group: BUILD,
    usage:
      'discover blockscout [--chain C] --language L [--pages N] [--restart | --newest]\ndiscover factories [--chain C] [--limit N] [--rescan]\ndiscover addresses <file|0xabc,0xdef> [--chain C] [--tag name]',
    summary: 'queue addresses: the Blockscout listing, factory children, or a file or list',
    options: {
      chain: { type: 'string', multiple: true, describe: 'chain (factories: omitted means every chain)' },
      language: { type: 'string', describe: 'blockscout: vyper (default) or solidity' },
      pages: { type: 'string', describe: `blockscout: stop after N pages (up to ${CLI_INTERACTIVE_PAGES}: interactive Blockscout work; more, or none: background)` },
      restart: { type: 'boolean', describe: 'blockscout: walk the whole listing again from the first page' },
      newest: { type: 'boolean', describe: 'blockscout: only contracts verified since the last --newest run (own cursor)' },
      limit: { type: 'string', describe: 'factories: at most N factories' },
      rescan: { type: 'boolean', describe: 'factories: also look for new children of factories scanned before' },
      tag: { type: 'string', describe: 'addresses: discovery tag (default manual)' },
    },
    run: async ({ values, positionals }) => {
      const [sub, ...rest] = positionals;
      if (sub === 'blockscout') {
        const chainId = oneChain('discover blockscout', values);
        const language = (values.language ?? 'vyper') as 'vyper' | 'solidity';
        if (values.newest && values.restart) throw new Error('--newest and --restart do different things; pick one');
        const pages = num(values.pages);
        const priority = cliWalkPriority(pages, !!values.newest);
        logWalkCost(chainId, pages, priority);
        try {
          if (values.newest) {
            const r = await discoverNewest(chainId, language, { maxPages: pages, priority });
            log.info(`added ${r.added} from ${r.pages} pages (${getChain(chainId).name})${r.caughtUp ? '; caught up' : '; the next run continues'}`);
          } else {
            const r = await discoverBlockscout(chainId, language, { maxPages: pages, restart: values.restart, priority });
            log.info(`added ${r.added} from ${r.pages} pages (${getChain(chainId).name})${r.done ? '; the listing is complete' : ''}`);
          }
        } catch (e) {
          discoveryAdvice(e, chainId, priority);
          throw e;
        } finally {
          logBlockscoutUsage();
        }
      } else if (sub === 'factories') {
        log.info(await expandFactories({ chainId: anyChain('discover factories', values), limit: num(values.limit), rescan: values.rescan }));
        logEtherscanUsage();
      } else if (sub === 'addresses') {
        const chainId = oneChain('discover addresses', values);
        const n = discoverAddresses(chainId, [...rest].join(','), values.tag ?? 'manual');
        log.info(`queued ${n} new addresses on ${getChain(chainId).name} (queue: ${queued(chainId)})`);
      } else throw new Error('discover what? blockscout | factories | addresses');
    },
  },
  {
    name: 'fetch',
    group: BUILD,
    usage: 'fetch [--chain C] [--limit N] [--retry-errors]',
    summary: 'work through the queue (every chain unless --chain)',
    options: {
      chain: CHAIN_ANY,
      limit: { type: 'string', describe: 'stop after N addresses' },
      'retry-errors': { type: 'boolean', describe: "queue rows whose fetch failed ('error') again first" },
    },
    run: async ({ values }) => {
      const chainId = anyChain('fetch', values);
      const n = await fetchQueued({ chainId, limit: num(values.limit), retryErrors: values['retry-errors'] });
      log.info(`processed ${n}; queue ${queued(chainId)}`);
      logEtherscanUsage();
    },
  },
  {
    name: 'query',
    group: ASK,
    usage: 'query [conditions] [--chain C ...|--chain all] [--block N|latest|C:N ...] [--min-usd N] [--limit N] [--allow-partial] [--json|--csv]',
    summary: 'every deployment running the described code, ranked by value at risk',
    options: {
      chain: { type: 'string', multiple: true, describe: 'repeatable, or "all"; default ethereum' },
      block: { type: 'string', multiple: true, describe: 'N or latest (one chain), or per chain: --block 1:17802130 --block base:latest' },
      language: { type: 'string', describe: 'vyper | solidity' },
      compiler: { type: 'string', describe: 'range, e.g. "0.2.15 || 0.2.16 || 0.3.0" or ">=0.8.0 <0.8.20"' },
      feature: { type: 'string', multiple: true, describe: 'repeatable, e.g. vy:nonreentrant-shared-key, sol:delegatecall' },
      inherits: { type: 'string', multiple: true, describe: 'repeatable "A|B": each needs one of the names' },
      lib: { type: 'string', multiple: true, describe: 'repeatable FILE@RANGE, e.g. utils/Multicall.sol@<4.9.4' },
      source: { type: 'string', describe: 'regex over verified source' },
      name: { type: 'string', describe: 'regex over contract name' },
      'same-code-as': { type: 'string', describe: 'everything running the same code as one contract' },
      'same-code-chain': { type: 'string', describe: 'chain the --same-code-as contract is indexed on (it may be a chain the query does not search)' },
      where: { type: 'string', describe: 'fields for registered (feature) conditions, as JSON: --where \'{"key": ...}\'' },
      'allow-partial': { type: 'boolean', describe: 'accept a partial list (a regex scan hit its time budget) instead of failing' },
      'min-usd': { type: 'string', describe: 'drop rows worth less' },
      limit: { type: 'string', describe: 'rows to return (default 100)' },
      'no-value': { type: 'boolean', describe: 'skip valuation' },
      'no-proxies': { type: 'boolean', describe: 'do not expand to clones and proxies' },
      json: { type: 'boolean', describe: 'print the full result as JSON' },
      csv: { type: 'boolean', describe: 'print CSV' },
    },
    run: async ({ values: o }) => {
      const { block, blocks } = parseBlocks(o);
      const chainArgs: string[] = o.chain ?? [];
      const q: Query = {
        chains: chainArgs.length ? parseChains(chainArgs) : undefined,
        blocks: Object.keys(blocks).length ? blocks : undefined,
        language: o.language as Query['language'],
        compiler: o.compiler,
        features: o.feature,
        inherits: o.inherits,
        libraries: o.lib?.map(parseLib),
        sourceRegex: o.source,
        nameRegex: o.name,
        sameCodeAs: o['same-code-as'],
        sameCodeChain: o['same-code-chain'] !== undefined ? parseChain(o['same-code-chain']) : undefined,
        includeProxies: !o['no-proxies'],
        block,
        minUsd: num(o['min-usd']),
        limit: num(o.limit) ?? 100,
        value: !o['no-value'],
      };
      if (o.where !== undefined) {
        let extra: unknown;
        try {
          extra = JSON.parse(o.where);
        } catch {
          throw new Error('--where must be a JSON object, e.g. --where \'{"key": "value"}\'');
        }
        if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new Error('--where must be a JSON object');
        const core = Object.keys(extra).filter((k) => CORE_QUERY_KEYS.includes(k));
        if (core.length) throw new Error(`--where takes fields of registered conditions only; use the options for ${core.join(', ')}`);
        const unknown = unknownQueryFields(extra as Record<string, unknown>);
        if (unknown.length) throw new Error(`--where: unknown field${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} (no registered condition uses it; is its feature loaded?)`);
        Object.assign(q, conditionFields(extra));
      }
      const res = await runQuery(q, { allowPartial: !!o['allow-partial'], priority: 'interactive' });
      // Machine-readable output keeps stdout clean; what the reader must know goes to stderr.
      if (o.json || o.csv) for (const w of res.warnings) log.warn(termLine(w));
      if (o.json) return void process.stdout.write(`${termJson(res)}\n`);
      // On a terminal, control characters in cells are blanked (newlines stay: CSV quotes them); piped, the CSV is exact.
      if (o.csv) return void process.stdout.write(`${process.stdout.isTTY ? termText(toCsv(res)) : toCsv(res)}\n`);
      const out: string[] = [];
      const multi = res.chains.length > 1;
      const at = multi
        ? ` at blocks ${res.chains.map((c) => `${getChain(c).short} ${res.blocks[String(c)] ?? '-'}`).join(', ')}`
        : res.block
          ? ` at block ${res.block}`
          : '';
      // A run with valuation skipped (--no-value) has no values: "not valued", never "$0 at risk".
      const valued = res.query.value !== false;
      out.push(
        valued
          ? `\n${plural(res.counts.deployments, 'deployment')} (${plural(res.counts.sourceMatches, 'source match', 'source matches')}), ${res.counts.withValue} holding value — ${usd(res.totalUsd)} at risk${at}  [${res.tookMs} ms]`
          : `\n${plural(res.counts.deployments, 'deployment')} (${plural(res.counts.sourceMatches, 'source match', 'source matches')}), not valued (--no-value)  [${res.tookMs} ms]`,
      );
      if (valued && Math.round(res.distinctUsd ?? res.totalUsd) < Math.round(res.totalUsd))
        out.push(`${usd(res.distinctUsd)} without the value rows hold in other rows' tokens (a gauge holding a listed pool's LP token)`);
      if (multi || res.chains[0] !== DEFAULT_CHAIN)
        out.push(
          `chains: ${res.chains
            .map((c) => `${getChain(c).name} ${plural(res.byChain[String(c)]?.deployments ?? 0, 'deployment')}${valued ? `, ${usd(res.byChain[String(c)]?.totalUsd ?? 0)}` : ''}`)
            .join(' · ')}`,
        );
      if (res.partial) out.push('PARTIAL LIST: matches may be missing (see the warnings)');
      for (const w of res.warnings) out.push(`warning: ${termLine(w)}`);
      if (res.settled === false) {
        const n = res.unsettled ? Object.values(res.unsettled).reduce((t, l) => t + l.length, 0) : 0;
        out.push(`note: ${n ? `${plural(n, 'value')} (marked *) are` : 'some values are'} not complete yet (see the warnings); the same query run again values the rest`);
      }
      out.push(`list hash ${res.commitment?.listHash}\n`);
      const chainCol = (c: number) => (multi ? `${getChain(c).short.padEnd(5)}  ` : '');
      out.push(`${'#'.padStart(4)}  ${multi ? `${'chain'.padEnd(5)}  ` : ''}${'address'.padEnd(42)}  ${'value'.padStart(9)}  ${'match'.padEnd(9)}  details`);
      const incomplete = new Set(Object.entries(res.unsettled ?? {}).flatMap(([c, l]) => l.map((a) => `${c}:${a}`)));
      for (const r of res.results) {
        // '*' after a value that is not complete yet (QueryResult.unsettled), '-' when nothing was valued.
        const value = `${(valued ? usd(r.totalUsd) : '-').padStart(9)}${incomplete.has(`${r.chainId}:${r.address}`) ? '*' : ' '}`;
        out.push(`${String(r.rank).padStart(4)}  ${chainCol(r.chainId)}${r.address}  ${value} ${r.match.padEnd(9)}  ${rowDetails(r, res.query)}`);
      }
      process.stdout.write(`${out.join('\n')}\n`);
    },
  },
  {
    name: 'contract',
    group: ASK,
    usage: 'contract <address> [--chain C]',
    summary: 'what the index knows about one contract',
    options: { chain: CHAIN_ONE },
    run: async ({ values, positionals }) => {
      const chainId = oneChain('contract', values);
      const addr = (positionals[0] ?? '').toLowerCase();
      const c = getContract(chainId, addr);
      const flag = chainId === DEFAULT_CHAIN ? '' : ` --chain ${getChain(chainId).key}`;
      if (!c) throw new Error(`${addr} is not indexed on ${getChain(chainId).name}. Run: discover addresses ${addr}${flag} && fetch${flag}`);
      const feats = (stmt('SELECT feature FROM features WHERE chain_id = ? AND address = ?').all(chainId, addr) as { feature: string }[]).map((f) => f.feature);
      const files = stmt('SELECT path, lib, lib_file, lib_version FROM files WHERE chain_id = ? AND address = ?').all(chainId, addr);
      process.stdout.write(`${termJson({ ...c, features: feats, files })}\n`);
    },
  },
  {
    name: 'value',
    group: ASK,
    usage: 'value <address...> [--chain C] [--block N]',
    summary: 'value at risk of addresses at a block (core valuation plus valuation adapters)',
    options: { chain: CHAIN_ONE, block: { type: 'string', multiple: true, describe: 'N or latest, or <chain>:<N> for the --chain chain' } },
    run: async ({ values, positionals }) => {
      const chainId = oneChain('value', values);
      const { block, blocks } = parseBlocks(values);
      const other = Object.keys(blocks).filter((c) => c !== String(chainId));
      if (other.length)
        throw new Error(`--block names ${other.map((c) => getChain(Number(c)).name).join(', ')}, but value works on ${getChain(chainId).name} (--chain): pass --chain ${getChain(Number(other[0])).key} to value there`);
      const addrs = positionals.filter(Boolean).map((a) => a.toLowerCase());
      const v = await valueChain(chainId, addrs, blocks[String(chainId)] ?? block, { tokenSelf: true, priority: 'interactive' });
      for (const w of v.warnings) log.warn(termLine(w));
      for (const [a, x] of v.values) {
        const c = combine(x, v.extras.get(a));
        // Token symbols are attacker-controlled.
        process.stdout.write(`${a}  ${usd(c.totalUsd)}  block ${x.block}  ${termLine(c.assets.map((s) => `${s.symbol} ${usd(s.usd)}${s.source ? ` (${s.source})` : ''}`).join(', '))}\n`);
      }
    },
  },
  {
    name: 'replay',
    group: APP,
    usage: 'replay vyper-2023|erc2771-multicall-2023 [--skip-ingest]',
    summary: 'check the tool against a real incident',
    options: { 'skip-ingest': { type: 'boolean', describe: 'use the index as it is' } },
    run: async ({ values, positionals }) => {
      const { runReplay } = await import('../replay/replays.ts');
      const report = await runReplay(positionals[0] ?? 'vyper-2023', { skipIngest: values['skip-ingest'] });
      const notes = (report.warnings ?? []).map((w) => `warning: ${termLine(w)}`);
      process.stdout.write(`${termText(report.summary)}\n${notes.length ? `${notes.join('\n')}\n` : ''}`);
    },
  },
  {
    name: 'serve',
    group: APP,
    usage: 'serve [--port N]',
    summary: `web app and API (http://${config.host}:${config.port})`,
    help: '  Env: HOST, PORT, BLAST_API_TOKEN, BLAST_ADMIN_TOKEN, BLAST_ALLOW_PUBLIC, BLAST_TRUST_PROXY, BLAST_ALLOWED_HOSTS (see docs/ARCHITECTURE.md).',
    options: { port: { type: 'string', describe: `port (default ${config.port})` } },
    run: async ({ values }) => {
      const { installProcessGuards, startServer } = await import('../server/server.ts');
      const { stopJobs } = await import('../core/jobs.ts');
      const { stopServices } = await import('../core/services.ts');
      installProcessGuards();
      const server = await startServer(num(values.port) ?? config.port);
      const stop = async (sig: string) => {
        const n = stopJobs(`server stopped (${sig})`);
        if (n) log.warn(`${sig}: ${n} running job(s) marked interrupted`);
        // Give feature services a moment to stop cleanly, but never hang the shutdown on them.
        await Promise.race([stopServices(`server stopped (${sig})`), new Promise((r) => setTimeout(r, 3_000))]);
        server.close();
        process.exit(0);
      };
      process.once('SIGINT', () => void stop('SIGINT'));
      process.once('SIGTERM', () => void stop('SIGTERM'));
    },
  },
  {
    name: 'stats',
    group: APP,
    usage: 'stats [--chain C]',
    summary: 'index coverage',
    options: { chain: CHAIN_ONE },
    run: async ({ values }) => {
      const chainId = oneChain('stats', values);
      const { byChain: _, ...cov } = coverage([chainId]);
      const byStatus = stmt('SELECT status, COUNT(*) n FROM contracts WHERE chain_id = ? GROUP BY status').all(chainId);
      const all = coverage(chainIds()).byChain;
      const byChain = Object.fromEntries(
        Object.entries(all)
          .filter(([, c]) => c.indexed > 0)
          .map(([id, c]) => [id, { name: getChain(Number(id)).name, ...c, queue: queued(Number(id)) }]),
      );
      process.stdout.write(`${termJson({ chainId, ...cov, byStatus, queue: queued(chainId), byChain })}\n`);
    },
  },
  {
    name: 'jobs',
    group: JOBS,
    usage: 'jobs [<id>] [--limit N] [--status S] [--type T] [--json]',
    summary: 'recent background jobs (started through the API), or one job with its log',
    options: {
      limit: { type: 'string', describe: 'how many (default 20)' },
      status: { type: 'string', describe: 'queued | running | done | failed | cancelled' },
      type: { type: 'string', describe: 'job type, e.g. fetch' },
      json: { type: 'boolean', describe: 'print JSON' },
    },
    run: async ({ values, positionals }) => {
      if (positionals[0]) {
        const j = getJob(positionals[0]);
        if (!j) throw new Error(`no job ${positionals[0].slice(0, 32)}`);
        return void process.stdout.write(`${termJson(j)}\n`);
      }
      const list = listJobs({ limit: num(values.limit) ?? 20, status: values.status, type: values.type });
      if (values.json) return void process.stdout.write(`${termJson(list)}\n`);
      if (!list.length) return void process.stdout.write('no jobs yet (start one with POST /api/jobs)\n');
      const when = (t: number | null) => (t ? new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 19) : '-');
      const lines = [`${'id'.padEnd(16)}  ${'type'.padEnd(16)}  ${'status'.padEnd(9)}  ${'progress'.padEnd(13)}  ${'created (UTC)'.padEnd(19)}  note / error`];
      for (const j of list) {
        const prog = `${j.progress.done}${j.progress.total !== null ? `/${j.progress.total}` : ''}`;
        lines.push(`${j.id}  ${termLine(j.type).padEnd(16)}  ${j.status.padEnd(9)}  ${prog.padEnd(13)}  ${when(j.createdAt)}  ${termLine(j.error ?? j.progress.note ?? '').slice(0, 80)}`);
      }
      process.stdout.write(`${lines.join('\n')}\n`);
    },
  },
];

registerCommands(CORE_COMMANDS.map(core));
registerCommands(SOURCIFY_COMMANDS);
