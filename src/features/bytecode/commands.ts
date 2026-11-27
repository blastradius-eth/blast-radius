/**
 * CLI commands (group "Bytecode"):
 *   bytecode backfill [--chain C] [--limit N] [--force]
 *   bytecode show <address> [--chain C] [--lookup] [--json]
 *   bytecode similar <address> [--chain C] [--min 0.85] [--limit N] [--json]
 *   bytecode selector <0x12345678|signature> [--chain C] [--limit N] [--json]
 *   bytecode stats
 */
import type { Command, CommandOption } from '../../core/registry.ts';
import { DEFAULT_CHAIN, getChain, parseChains } from '../../chains.ts';
import { rpcStats } from '../../sources/rpc.ts';
import { log } from '../../util/log.ts';
import { runBackfill } from './backfill.ts';
import { ensureExample } from './example.ts';
import { analysisCoverage, bytecodeDetail, selectorReport, stats, topSimilar, type Coverage } from './report.ts';
import { parseSelectorInput } from './signatures.ts';
import { selectorHex } from './selectors.ts';

const GROUP = 'Bytecode';
const CHAIN: CommandOption = { type: 'string', multiple: true, describe: 'chain id, key or alias (default ethereum)' };
const JSON_OPT: CommandOption = { type: 'boolean', describe: 'print JSON' };

function oneChain(values: Record<string, any>): number {
  const ids = parseChains(values.chain ?? []);
  if (ids.length > 1) throw new Error('pass a single --chain');
  return ids[0] ?? DEFAULT_CHAIN;
}
const address = (positionals: string[]): string => {
  const a = (positionals[0] ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) throw new Error('give a contract address (0x followed by 40 hex digits)');
  return a;
};
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const out = (s: string): void => {
  process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);
};
/**
 * Text for a terminal: names, compiler strings and errors come from chain data, verified sources and remote services
 * (attacker-chosen), so control characters (C0 but newline and tab, DEL, C1), zero-width and bidi characters are
 * dropped: an ESC sequence could erase or forge rows of the operator's list, an OSC 8 one plant a link.
 */
export const tty = (v: unknown): string => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '');
/** JSON for a terminal: the same data, with those characters escaped (\\uXXXX) instead of written raw. */
export const jsonOut = (v: unknown): string =>
  JSON.stringify(v, null, 2).replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
/** One line about an analysis that does not cover the whole index yet (similarity and selector counts are partial). */
const coverageLine = (c: Coverage): string | null =>
  c.complete ? null : `note            ${c.unanalyzed} indexed contract(s) have bytecode that is not analyzed yet: similar code among them is not listed (run "bytecode backfill")`;
const intOpt = (v: string | undefined, name: string, min: number, max: number): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} must be a whole number from ${min} to ${max}`);
  return n;
};
const RPC_TOTAL = () => rpcStats().reduce((s, e) => s + e.calls, 0);

export const COMMANDS: Command[] = [
  {
    name: 'bytecode backfill',
    group: GROUP,
    usage: 'bytecode backfill [--chain C] [--limit N] [--force]',
    summary: 'fetch (eth_getCode), check and analyze every indexed contract not checked yet (resumable)',
    help: '  Runs in this process (Ctrl-C stops after the current batches; run it again to resume). The server runs the same work as the bytecode:backfill job (POST /api/bytecode/backfill), and every 10 minutes for pending addresses. One backfill runs at a time per database: this refuses to start while another holds the lease.',
    options: {
      chain: { type: 'string', multiple: true, describe: 'one chain (default: every chain with indexed contracts)' },
      limit: { type: 'string', describe: 'check at most N addresses' },
      force: { type: 'boolean', describe: 're-check every address and re-analyze every stored code' },
    },
    run: async ({ values }) => {
      const chainId = values.chain?.length ? oneChain(values) : undefined;
      const limit = intOpt(values.limit, 'limit', 1, 10_000_000);
      const ac = new AbortController();
      const onSig = () => {
        log.warn('stopping after the batches in flight (run the command again to resume)');
        ac.abort();
      };
      process.once('SIGINT', onSig);
      let last = 0;
      const rpc0 = RPC_TOTAL();
      try {
        const r = await runBackfill(
          { chainId, limit, force: values.force === true ? true : undefined },
          {
            signal: ac.signal,
            log: (m) => log.info(m),
            progress: (done, total, note) => {
              if (Date.now() - last < 2000 && done !== total) return;
              last = Date.now();
              log.info(note ?? `${done}${total ? `/${total}` : ''}`);
            },
          },
          { via: 'cli' },
        );
        // one backfill at a time per database (the lease): never a second fetch of the same addresses
        if (r.skipped) throw new Error(`${r.skipped}. Wait for it to finish (or cancel the job: POST /api/jobs/<id>/cancel), then run this again.`);
        out(jsonOut({ ...r, httpRequests: RPC_TOTAL() - rpc0 }));
      } finally {
        process.off('SIGINT', onSig);
      }
    },
  },
  {
    name: 'bytecode show',
    group: GROUP,
    usage: 'bytecode show <address> [--chain C] [--lookup] [--json]',
    summary: "a contract's bytecode: compiler metadata vs verified compiler, selectors, opcode flags, most similar contracts",
    options: { chain: CHAIN, lookup: { type: 'boolean', describe: 'name unknown selectors through the remote signature database' }, json: JSON_OPT },
    run: async ({ values, positionals }) => {
      const chainId = oneChain(values);
      const d = await bytecodeDetail(chainId, address(positionals), { lookup: values.lookup === true });
      if (values.json) return out(jsonOut(d));
      const lines = [`${d.address} on ${d.chain}${d.indexed ? (d.verified ? ` · verified ${tty(d.name)}` : ' · unverified') : ' · not indexed'}`];
      if (d.implementation) lines.push(`runs code from  ${d.implementation.address} (${tty(d.implementation.kind ?? 'proxy')})`);
      if (d.check) lines.push(`checked         ${d.check.status}${d.check.block ? ` at block ${d.check.block}` : ''}${d.check.indexedHash ? ` (indexed code hash ${d.check.indexedHash.slice(0, 12)}…)` : ''}${d.check.error ? ` (${tty(d.check.error)})` : ''}`);
      const c = d.code;
      if (!c) {
        lines.push('code            none analyzed (no code at this address, or it could not be fetched)');
        return out(lines.join('\n'));
      }
      lines.push(`code            ${c.size.toLocaleString('en-US')} bytes · sha256 ${c.codeHash.slice(0, 16)}… · dispatcher ${c.dispatch}${c.proxy ? ` · ${c.proxy.kind}${c.proxy.target ? ` → ${c.proxy.target}` : ''}` : ''}`);
      lines.push(
        `metadata        ${c.metadata ? `${tty(c.metadata.compiler)} ${tty(c.metadata.version ?? '(no version)')}${c.metadata.hashKind ? ` · ${tty(c.metadata.hashKind)} ${tty(c.metadata.hash)}` : ''}${c.metadata.experimental ? ' · experimental' : ''}` : 'none in the bytecode'}`,
      );
      const AGREE: Record<string, string> = {
        agree: 'agrees with the metadata',
        mismatch: 'DOES NOT MATCH the metadata',
        'no-metadata': 'no metadata in the bytecode to compare',
        'no-version': 'the metadata names no version',
      };
      if (c.verifiedCompiler) lines.push(`verified with   ${tty(c.verifiedCompiler.compiler)} ${tty(c.verifiedCompiler.version)} (${AGREE[c.agreement] ?? c.agreement})`);
      if (c.compiler) lines.push(`compiler        ${tty(c.compiler.compiler)} ${tty(c.compiler.version ?? '?')} (from ${c.compiler.source}${c.compiler.similarity ? `, ${pct(c.compiler.similarity)} similar code` : ''})`);
      lines.push(`flags           ${c.flags.length ? c.flags.join(', ') : '—'}`);
      lines.push(`selectors       ${c.selectors.length}${d.lookup ? ` (remote lookup: ${d.lookup.named} of ${d.lookup.asked} named${d.lookup.failed ? `, ${d.lookup.failed} failed` : ''})` : ''}`);
      for (const s of c.selectors) lines.push(`  ${s.selector}  ${s.names.length ? s.names.map(tty).join(' | ') : '?'}${s.codes > 1 ? `   (${s.codes} codes)` : ''}`);
      if (c.identical) lines.push(`identical       ${c.identical} other indexed contract(s) on ${d.chain} run byte-identical code`);
      if (c.similar.length) {
        lines.push('most similar');
        for (const s of c.similar)
          lines.push(`  ${pct(s.similarity).padStart(6)}  ${s.address ?? s.codeHash}${s.chainId !== chainId && s.chainId ? ` (${getChain(s.chainId).short})` : ''}  ${tty(s.name)}${s.verified ? '' : ' (unverified)'}  ${tty(s.compiler)}  ${s.deployments} deployment(s)`);
      }
      const cov = coverageLine(d.coverage);
      if (cov) lines.push(cov);
      out(lines.join('\n'));
    },
  },
  {
    name: 'bytecode similar',
    group: GROUP,
    usage: 'bytecode similar <address> [--chain C] [--min 0.85] [--limit N] [--json]',
    summary: 'indexed contracts whose bytecode is similar to this one (MinHash LSH, exact Jaccard)',
    options: {
      chain: CHAIN,
      min: { type: 'string', describe: 'minimum similarity, 0.5 to 1 (default 0.85)' },
      limit: { type: 'string', describe: 'distinct codes to list (default 50)' },
      json: JSON_OPT,
    },
    run: async ({ values, positionals }) => {
      const chainId = oneChain(values);
      const min = values.min === undefined ? 0.85 : Number(values.min);
      if (!(Number.isFinite(min) && min >= 0.5 && min <= 1)) throw new Error('--min must be a number from 0.5 to 1');
      const limit = intOpt(values.limit, 'limit', 1, 1000) ?? 50;
      const ex = await ensureExample(address(positionals), chainId, chainId);
      const list = ex.code.minhash ? topSimilar(ex.code, chainId, { min, limit }) : [];
      const coverage = analysisCoverage();
      if (values.json) return out(jsonOut({ example: { chainId: ex.chainId, address: ex.address, requested: ex.requested, via: ex.via, codeHash: ex.code.code_hash }, min, similar: list, coverage }));
      const lines = [`similar to ${ex.address}${ex.via ? ` (via ${ex.via})` : ''} on ${getChain(ex.chainId).name}, at least ${pct(min)}:`];
      if (!ex.code.minhash) lines.push('  this code is too small to compare by similarity');
      for (const s of list) lines.push(`  ${pct(s.similarity).padStart(6)}${s.exact ? ' ' : '~'} ${s.address ?? s.codeHash}  ${tty(s.name)}${s.verified ? '' : ' (unverified)'}  ${tty(s.compiler)}  ${s.deployments} deployment(s)`);
      if (!list.length && ex.code.minhash) lines.push(coverage.complete ? '  none' : '  none among the analyzed code');
      lines.push(`(${list.length} distinct code(s); ~ marks a MinHash estimate where the exact check was skipped)`);
      const cov = coverageLine(coverage);
      if (cov) lines.push(cov);
      out(lines.join('\n'));
    },
  },
  {
    name: 'bytecode selector',
    group: GROUP,
    usage: 'bytecode selector <0x12345678|signature> [--chain C] [--limit N] [--json]',
    summary: 'how many indexed contracts have a function selector, and the top ones',
    options: { chain: { type: 'string', multiple: true, describe: 'only this chain (default: every chain)' }, limit: { type: 'string', describe: 'rows to list (default 50, max 200)' }, json: JSON_OPT },
    run: async ({ values, positionals }) => {
      const input = positionals.join(' ').trim();
      const sel = parseSelectorInput(input);
      if (sel === null) throw new Error('give a selector (0x followed by 8 hex digits) or a signature such as "transfer(address,uint256)"');
      const chainId = values.chain?.length ? oneChain(values) : undefined;
      const r = selectorReport(sel, { chainId, limit: intOpt(values.limit, 'limit', 1, 200) ?? 50 });
      if (values.json) return out(jsonOut(r));
      const lines = [
        `${selectorHex(sel)}${r.names.length ? `  ${r.names.map(tty).join(' | ')}` : /^0x/.test(input) ? '' : `  ${tty(input)}`}`,
        `${r.contracts} indexed contract(s) (${r.verified} verified) running ${r.codes} distinct code(s) with this selector${Object.keys(r.byChain).length > 1 ? `: ${Object.entries(r.byChain).map(([c, n]) => `${getChain(Number(c)).short} ${n}`).join(', ')}` : ''}`,
      ];
      if (r.clones || r.proxies) lines.push(`  ${r.direct} with the selector in their own code, ${r.clones} clone(s) and ${r.proxies} proxy(ies) running such code`);
      for (const h of r.top)
        lines.push(
          `  ${h.address}  ${h.chainId !== DEFAULT_CHAIN ? `${getChain(h.chainId).short} ` : ''}${h.valueUsd !== null ? `$${Math.round(h.valueUsd).toLocaleString('en-US')}`.padStart(14) : '             -'}${h.valuedAt ? ` @${h.valuedAt}` : ''}  ${h.match === 'direct' ? '' : `${h.match} of ${h.implementation} `}${tty(h.name)}${h.verified ? '' : ' (unverified)'}`,
        );
      lines.push('(value: the newest stored valuation of each contract, at the block after @; - never valued)');
      out(lines.join('\n'));
    },
  },
  {
    name: 'bytecode stats',
    group: GROUP,
    usage: 'bytecode stats',
    summary: 'coverage of the bytecode analysis',
    run: async () => out(jsonOut(stats())),
  },
];
