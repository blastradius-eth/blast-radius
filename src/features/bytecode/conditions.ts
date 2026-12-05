/**
 * Query conditions over bytecode, so a disclosure list does not stop at verified source:
 *   selectors         { selectors: ['0xa9059cbb' | 'transfer(address,uint256)', ...], selectorsMode?: 'all' | 'any' }
 *   similarTo         { similarTo: '0x…', similarChain?: chain, similarity?: 0.5..1 (default 0.85) }
 *   bytecodeCompiler  { bytecodeCompiler: 'vyper:0.2.15 || 0.2.16 || 0.3.0' | 'solc:^0.8.0' }
 *   bytecodeFlags     { bytecodeFlags: ['delegatecall', 'selfdestruct', ...], bytecodeFlagsMode?: 'all' | 'any' }
 * Each seeds on its own and narrows when combined. Minimal proxies are judged by the code they delegate to. They
 * see only analyzed code: when indexed contracts on a chain have code that is not analyzed yet, the list may be
 * partial (ctx.partial); contracts the index recorded without code that no check has settled yet are named in a
 * warning (the index itself treats them as code-less, and the backfill's schedule checks them).
 */
import { CANDIDATE_COLUMNS, httpError, type CandidateRow, type Condition, type ConditionCtx } from '../../core/registry.ts';
import { getChain, isChainId, parseChain } from '../../chains.ts';
import { stmt } from '../../db/db.ts';
import { drainPaced, pacer } from '../../util/async.ts';
import { parseVersion, satisfies, validateRange } from '../../util/semver.ts';
import { FLAGS } from './analyze.ts';
import { ensureExample } from './example.ts';
import { canonicalSignature, namesFor, parseSelectorInput, splitSelectorList } from './signatures.ts';
import { selectorHex } from './selectors.ts';
import {
  BACKFILL_HINT,
  SETTLED_STATUSES,
  addressesWithCode,
  chainsWithData,
  compilerOf,
  contractsByAddress,
  coverage,
  exampleAddress,
  inferCompilerPaced,
  inferenceDue,
  similarSteps,
  similarityOf,
  verifiedCompiler,
  type CodeRow,
  type Compiler,
} from './store.ts';

export const MAX_SELECTORS = 32;
export const DEFAULT_SIMILARITY = 0.85;

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pct = (x: number) => `${Math.floor(x * 100)}%`;
const addEvidence = (ctx: ConditionCtx, address: string, line: string) => ctx.evidence.set(address, [...(ctx.evidence.get(address) ?? []), line]);

/** Say the list may miss matches: ctx.partial when the core has it, else a warning. */
function partial(ctx: ConditionCtx, message: string) {
  const p = (ctx as { partial?: (m: string) => void }).partial;
  if (typeof p === 'function') p(message);
  else ctx.warn(message);
}

/** The engine hands every condition of one chain and query the same ctx: say what cannot be judged once per ctx. */
const noted = new WeakSet<object>();

/**
 * What the bytecode conditions cannot judge on this chain (store.ts coverage): code that is not analyzed yet makes
 * the list partial; contracts recorded without code that no check settled are named in a warning.
 */
function coverageNote(ctx: ConditionCtx) {
  if (noted.has(ctx)) return;
  noted.add(ctx);
  const { unanalyzed, unchecked, stale } = coverage(ctx.chainId);
  const chain = getChain(ctx.chainId).name;
  if (unanalyzed > 0)
    partial(
      ctx,
      `Bytecode conditions: ${unanalyzed} indexed contract(s) on ${chain} have bytecode that is not analyzed yet, so matches among them are missing. ${BACKFILL_HINT}`,
    );
  if (unchecked > 0)
    ctx.warn(
      `Bytecode conditions: ${unchecked} indexed contract(s) on ${chain} were recorded without bytecode (no code, or the code fetch failed) and are not checked yet, so they are left out. The bytecode backfill checks them (in the server every 10 minutes). ${BACKFILL_HINT}`,
    );
  if (stale > 0)
    ctx.warn(
      `Bytecode conditions: ${stale} code(s) that contracts on ${chain} run were analyzed by an older version of the analyzer and may lack what the current one finds (selector tables, for one). The bytecode backfill re-analyzes them from their stored code, without RPC (in the server at its next run, at most 10 minutes away). ${BACKFILL_HINT}`,
    );
}

/**
 * Contracts on a chain whose code the backfill found to differ from the index, among n codes: the chain's few
 * 'mismatch' rows are read first, and each one's contract by its key. INDEXED BY and CROSS JOIN fix that plan: with
 * the sampled statistics PRAGMA optimize keeps, the planner would otherwise walk every contract of the chain (through
 * contracts_code) once per chunk of codes.
 */
export const mismatchRowsSql = (n: number) =>
  `SELECT ${CANDIDATE_COLUMNS.split(', ')
    .map((c) => `c.${c}`)
    .join(', ')}, a.code_hash AS seen_hash FROM bytecode_addresses a INDEXED BY bytecode_addresses_status
     CROSS JOIN contracts c ON c.chain_id = a.chain_id AND c.address = a.address
     WHERE a.chain_id = ? AND a.status = 'mismatch' AND a.code_hash IN (${Array(n).fill('?').join(',')})`;

/**
 * Indexed contracts on a chain running any of these codes: by their indexed code hash, plus contracts whose code
 * the backfill found to differ from the index (status 'mismatch', e.g. indexed without code after a failed fetch).
 * A row's code_hash is set to the code that matched.
 */
export function rowsForCodes(chainId: number, hashes: Iterable<string>): CandidateRow[] {
  const list = [...new Set(hashes)];
  const out = new Map<string, CandidateRow>();
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    const addrs = addressesWithCode(chainId, part).map((r) => r.address);
    for (const r of contractsByAddress<CandidateRow>(chainId, addrs, CANDIDATE_COLUMNS)) out.set(r.address, r);
    for (const r of stmt(mismatchRowsSql(part.length)).all(chainId, ...part) as (CandidateRow & { seen_hash: string })[]) {
      const { seen_hash, ...row } = r;
      if (!out.has(row.address)) out.set(row.address, { ...row, code_hash: seen_hash });
    }
  }
  return [...out.values()];
}

/**
 * The code each candidate row runs, as far as this feature knows: what the backfill saw when it differs from the
 * index (or the index recorded none), else the indexed code hash; and for a minimal proxy, its target's code.
 * `gone` marks an address the backfill found without code (self-destructed): nothing to judge, nothing missing.
 */
type Seen = { hash: string | null; gone: boolean; settled: boolean };
function effectiveHashes(chainId: number, rows: CandidateRow[]): Map<string, Seen> {
  const out = new Map<string, Seen>();
  for (const r of rows) out.set(r.address, seenHash(chainId, r.address, r.code_hash));
  const codes = codeRowsByHash([...out.values()].map((s) => s.hash).filter((h): h is string => !!h));
  for (const [addr, s] of out) {
    const c = s.hash ? codes.get(s.hash) : undefined;
    if (c && (c.proxy === 'eip1167' || c.proxy === 'forwarder') && c.proxy_target) {
      const t = stmt('SELECT code_hash FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, c.proxy_target) as { code_hash: string | null } | undefined;
      const th = seenHash(chainId, c.proxy_target, t?.code_hash ?? null);
      if (th.hash) out.set(addr, th);
    }
  }
  return out;
}

/** `settled`: a check found what the address runs (ok, mismatch, nocode); otherwise only the index's record counts. */
function seenHash(chainId: number, address: string, indexed: string | null): Seen {
  const seen = stmt('SELECT code_hash, status FROM bytecode_addresses WHERE chain_id = ? AND address = ?').get(chainId, address) as { code_hash: string | null; status: string } | undefined;
  const settled = !!seen && (SETTLED_STATUSES as readonly string[]).includes(seen.status);
  if (seen?.status === 'nocode') return { hash: null, gone: true, settled };
  if (seen?.status === 'mismatch') return { hash: seen.code_hash, gone: false, settled };
  return { hash: indexed ?? (seen?.status === 'ok' ? seen.code_hash : null), gone: false, settled };
}

/**
 * Tally a candidate a filter could not judge: code that is not analyzed (the list may be partial), or no code
 * known and no check that settled it (a warning: the index records it without code).
 */
type Unjudged = { unknown: number; unchecked: number };
function unjudged(t: Unjudged, seen: Seen) {
  if (seen.gone) return;
  if (seen.hash) t.unknown++;
  else if (!seen.settled) t.unchecked++;
}
function unjudgedNote(ctx: ConditionCtx, label: string, t: Unjudged) {
  const chain = getChain(ctx.chainId).name;
  if (t.unknown) partial(ctx, `${label}: ${t.unknown} candidate(s) on ${chain} have bytecode that is not analyzed yet and were left out. ${BACKFILL_HINT}`);
  if (t.unchecked)
    ctx.warn(`${label}: ${t.unchecked} candidate(s) on ${chain} were recorded without bytecode (no code, or the code fetch failed) and are not checked yet, so they were left out. ${BACKFILL_HINT}`);
}

/** Evidence for matches the backfill found without code (self-destructed after they were indexed). */
function goneNote(ctx: ConditionCtx, rows: CandidateRow[]) {
  for (let i = 0; i < rows.length; i += 500) {
    const part = rows.slice(i, i + 500).map((r) => r.address);
    for (const g of stmt(`SELECT address, block FROM bytecode_addresses WHERE chain_id = ? AND status = 'nocode' AND address IN (${part.map(() => '?').join(',')})`).all(ctx.chainId, ...part) as {
      address: string;
      block: number | null;
    }[])
      addEvidence(ctx, g.address, `no code at this address any more${g.block ? ` (checked at block ${g.block})` : ''}: self-destructed`);
  }
}

/**
 * Minimal proxies (EIP-1167 clones, forwarders) of `targets` that the index has not linked to their implementation
 * (for example because its own code fetch failed): the engine only expands to linked clones, so these would be lost.
 * Each comes with the target it delegates to.
 */
export function unlinkedProxies(chainId: number, targets: CandidateRow[]): { row: CandidateRow; target: CandidateRow }[] {
  const byAddress = new Map(targets.map((r) => [r.address, r]));
  const out: { row: CandidateRow; target: CandidateRow }[] = [];
  const seen = new Set<string>(byAddress.keys());
  const list = targets.map((r) => r.address);
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    const proxies = stmt(`SELECT code_hash, proxy_target FROM bytecode_code WHERE proxy IN ('eip1167', 'forwarder') AND proxy_target IN (${part.map(() => '?').join(',')})`).all(...part) as {
      code_hash: string;
      proxy_target: string;
    }[];
    if (!proxies.length) continue;
    const targetOf = new Map(proxies.map((p) => [p.code_hash, p.proxy_target]));
    for (const c of rowsForCodes(chainId, targetOf.keys())) {
      if (seen.has(c.address) || c.implementation) continue; // linked clones are expanded by the engine
      const target = byAddress.get(targetOf.get(c.code_hash!)!);
      if (!target) continue;
      seen.add(c.address);
      out.push({ row: c, target });
    }
  }
  return out;
}

/**
 * Seed rows for matching codes, with an evidence line each (`why(code hash)`), plus the minimal proxies of matches
 * that the index never linked (unlinkedProxies).
 */
function matchRows(ctx: ConditionCtx, hashes: Iterable<string>, why: (codeHash: string) => string): CandidateRow[] {
  const rows = rowsForCodes(ctx.chainId, hashes);
  for (const r of rows) addEvidence(ctx, r.address, why(r.code_hash!));
  goneNote(ctx, rows);
  for (const { row, target } of unlinkedProxies(ctx.chainId, rows)) {
    addEvidence(ctx, row.address, `minimal proxy of ${short(target.address)} (not linked in the index)`);
    addEvidence(ctx, row.address, why(target.code_hash!));
    rows.push(row);
  }
  return rows;
}

const codeRowsByHash = (hashes: string[]): Map<string, CodeRow> => {
  const out = new Map<string, CodeRow>();
  const list = [...new Set(hashes)];
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    for (const r of stmt(`SELECT * FROM bytecode_code WHERE code_hash IN (${part.map(() => '?').join(',')})`).all(...part) as CodeRow[]) out.set(r.code_hash, r);
  }
  return out;
};

/* ------------------------------------------------------------------ selectors */

export function selectorItems(q: any): { text: string; selector: number | null }[] {
  return (Array.isArray(q.selectors) ? q.selectors : []).map((t: unknown) => ({ text: String(t), selector: typeof t === 'string' ? parseSelectorInput(t) : null }));
}

/** How a selector reads in evidence: the signature the user typed, else the dictionary's name, else the hex. */
function selectorLabels(items: { text: string; selector: number | null }[]): Map<number, string> {
  const names = namesFor(items.map((i) => i.selector!).filter((s) => s !== null));
  const out = new Map<number, string>();
  for (const it of items) {
    if (it.selector === null || out.has(it.selector)) continue;
    const typed = /^0x[0-9a-fA-F]{8}$/.test(it.text.trim()) ? null : canonicalSignature(it.text);
    const named = names.get(it.selector)?.names[0];
    out.set(it.selector, typed ?? (named ? `${named}` : selectorHex(it.selector)));
  }
  return out;
}

const listLabel = (labels: string[]) => (labels.length > 6 ? `${labels.slice(0, 6).join(', ')} and ${labels.length - 6} more` : labels.join(', '));

/** code_hash -> the requested selectors it has. */
function codesWithSelectors(sels: number[]): Map<string, Set<number>> {
  const byId = new Map<number, Set<number>>();
  for (const r of stmt(`SELECT selector, code_id FROM bytecode_selectors WHERE selector IN (${sels.map(() => '?').join(',')})`).all(...sels) as { selector: number; code_id: number }[]) {
    const set = byId.get(r.code_id) ?? new Set<number>();
    set.add(r.selector);
    byId.set(r.code_id, set);
  }
  const out = new Map<string, Set<number>>();
  const ids = [...byId.keys()];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    for (const r of stmt(`SELECT id, code_hash FROM bytecode_code WHERE id IN (${part.map(() => '?').join(',')})`).all(...part) as { id: number; code_hash: string }[])
      out.set(r.code_hash, byId.get(r.id)!);
  }
  return out;
}

export const selectorsCondition: Condition = {
  key: 'selectors',
  label: 'function selectors',
  help: 'Contracts whose bytecode dispatcher has these functions (verified or not). Give up to 32 selectors (0x + 8 hex digits) or signatures such as transfer(address,uint256); selectorsMode "all" (default) needs every one, "any" at least one.',
  fields: {
    selectors: {
      type: 'string[]',
      description: 'up to 32 function selectors (0x + 8 hex) or signatures like transfer(address,uint256)',
      example: ['multicall(bytes[])', 'isTrustedForwarder(address)'],
      schema: { type: 'array', maxItems: MAX_SELECTORS, items: { type: 'string', maxLength: 300 } },
    },
    selectorsMode: { type: 'string', description: '"all" (default) or "any"', example: 'all', schema: { enum: ['all', 'any'] } },
  },
  sanitize: (b) => {
    // A string is a list in free text; a list item may hold several too (one pasted line): both are split the same
    // way (splitSelectorList: line breaks, semicolons, commas outside parentheses; never inside a declaration).
    const list: unknown = typeof b.selectors === 'string' ? [b.selectors] : b.selectors;
    let items: string[] | undefined;
    if (Array.isArray(list)) {
      items = [];
      for (const x of list.slice(0, 200)) {
        if (typeof x !== 'string') continue;
        items.push(...splitSelectorList(x.slice(0, 20_000), MAX_SELECTORS + 1 - items.length));
        if (items.length > MAX_SELECTORS) break;
      }
      items = items.slice(0, MAX_SELECTORS + 1).map((x) => x.slice(0, 300));
    }
    return {
      selectors: items,
      selectorsMode: b.selectorsMode === 'any' || b.selectorsMode === 'all' ? b.selectorsMode : b.selectorsMode === undefined || b.selectorsMode === null || b.selectorsMode === '' ? undefined : String(b.selectorsMode).slice(0, 20),
    };
  },
  validate: (q) => {
    const errs: string[] = [];
    const items = selectorItems(q);
    if (items.length > MAX_SELECTORS) errs.push(`selectors: at most ${MAX_SELECTORS} (got ${items.length})`);
    for (const it of items) if (it.selector === null) errs.push(`selectors: ${JSON.stringify(it.text.slice(0, 60))} is neither 0x followed by 8 hex digits nor a function signature like transfer(address,uint256)`);
    if (q.selectorsMode !== undefined && q.selectorsMode !== 'all' && q.selectorsMode !== 'any') errs.push('selectorsMode: "all" or "any"');
    return errs;
  },
  active: (q) => Array.isArray(q.selectors) && q.selectors.length > 0,
  seed: (q, ctx) => {
    const items = selectorItems(q);
    const sels = [...new Set(items.map((i) => i.selector).filter((s): s is number => s !== null))];
    const all = q.selectorsMode !== 'any';
    const codes = codesWithSelectors(sels);
    const keep = [...codes.entries()].filter(([, has]) => (all ? has.size === sels.length : has.size > 0));
    const labels = selectorLabels(items);
    const has = new Map(keep);
    const rows = matchRows(ctx, has.keys(), (h) => {
      const got = sels.filter((s) => has.get(h)?.has(s));
      return `has ${listLabel(got.map((s) => labels.get(s)!))}${all ? '' : ` (${got.length} of ${sels.length})`}`;
    });
    coverageNote(ctx);
    return rows;
  },
  filter: (rows, q, ctx) => {
    const items = selectorItems(q);
    const sels = [...new Set(items.map((i) => i.selector).filter((s): s is number => s !== null))];
    const all = q.selectorsMode !== 'any';
    const codes = codesWithSelectors(sels);
    const hashes = effectiveHashes(ctx.chainId, rows);
    const analyzed = codeRowsByHash([...hashes.values()].map((x) => x.hash).filter((h): h is string => !!h));
    const labels = selectorLabels(items);
    const t: Unjudged = { unknown: 0, unchecked: 0 };
    const kept = rows.filter((r) => {
      const seen = hashes.get(r.address)!;
      const h = seen.hash;
      if (!h || !analyzed.has(h)) {
        unjudged(t, seen);
        return false;
      }
      const got = sels.filter((s) => codes.get(h)?.has(s));
      const ok = all ? got.length === sels.length : got.length > 0;
      if (ok) addEvidence(ctx, r.address, `has ${listLabel(got.map((s) => labels.get(s)!))}${all ? '' : ` (${got.length} of ${sels.length})`}`);
      return ok;
    });
    unjudgedNote(ctx, 'Selectors', t);
    return kept;
  },
};

/* ------------------------------------------------------------------ similarTo */

export function similarityOfQuery(q: any): number {
  return q.similarity === undefined || q.similarity === null ? DEFAULT_SIMILARITY : Number(q.similarity);
}

export const similarCondition: Condition = {
  key: 'similarTo',
  label: 'similar bytecode',
  help: 'Contracts whose runtime bytecode is at least `similarity` (default 0.85) similar to the example: Jaccard index of opcode 5-grams with constants masked, found through MinHash LSH and confirmed exactly. Finds modified forks and unverified copies. A proxy example is compared through its implementation.',
  fields: {
    similarTo: { type: 'address', description: 'the example contract', example: '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511', schema: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' } },
    similarChain: { type: 'chain', description: 'chain the example lives on (default: where it is indexed, else the chain being searched)', example: 1 },
    similarity: { type: 'number', description: 'minimum similarity, 0.5 to 1 (default 0.85)', example: 0.85, schema: { type: 'number', minimum: 0.5, maximum: 1 } },
  },
  sanitize: (b) => {
    const out: Record<string, unknown> = {};
    if (typeof b.similarTo === 'string' && b.similarTo.trim()) out.similarTo = b.similarTo.trim().toLowerCase().slice(0, 64);
    if (b.similarChain !== undefined && b.similarChain !== null && b.similarChain !== '') {
      if (typeof b.similarChain !== 'string' && typeof b.similarChain !== 'number') throw httpError(400, 'similarChain must be a chain id or name');
      try {
        out.similarChain = parseChain(typeof b.similarChain === 'string' ? b.similarChain.slice(0, 40) : b.similarChain);
      } catch (e) {
        throw httpError(400, `similarChain: ${(e as Error).message}`);
      }
    }
    if (b.similarity !== undefined && b.similarity !== null && b.similarity !== '') out.similarity = typeof b.similarity === 'number' ? b.similarity : Number(String(b.similarity).slice(0, 20));
    return out;
  },
  validate: (q) => {
    const errs: string[] = [];
    if (!/^0x[0-9a-f]{40}$/.test(String(q.similarTo))) errs.push('similarTo: not an address');
    if (q.similarChain !== undefined && !isChainId(q.similarChain)) errs.push(`similarChain: unknown chain ${String(q.similarChain).slice(0, 24)}`);
    const s = similarityOfQuery(q);
    if (!(Number.isFinite(s) && s >= 0.5 && s <= 1)) errs.push('similarity: a number from 0.5 to 1');
    return errs;
  },
  active: (q) => typeof q.similarTo === 'string' && q.similarTo !== '',
  seed: async (q, ctx) => {
    const ex = await ensureExample(q.similarTo, q.similarChain, ctx.chainId);
    const threshold = similarityOfQuery(q);
    const sims = new Map<string, number>([[ex.code.code_hash, 1]]);
    if (ex.code.minhash) {
      // up to EXACT_LIMIT exact comparisons (about 2 ms each when not cached): in steps, the event loop in between
      const { list } = await drainPaced(similarSteps(ex.code, threshold), pacer());
      for (const s of list) sims.set(s.codeHash, s.similarity);
    } else ctx.warn(`similarTo: ${short(ex.address)} is too small to compare by similarity (${ex.code.size} bytes); only byte-identical code matches.`);
    const ref = `${short(ex.address)}${ex.chainId === ctx.chainId ? '' : ` on ${getChain(ex.chainId).name}`}`;
    const rows = matchRows(ctx, sims.keys(), (h) => (h === ex.code.code_hash ? `bytecode identical to ${ref}` : `bytecode ${pct(sims.get(h) ?? 0)} similar to ${ref}`));
    coverageNote(ctx);
    return rows;
  },
  filter: async (rows, q, ctx) => {
    const ex = await ensureExample(q.similarTo, q.similarChain, ctx.chainId);
    const threshold = similarityOfQuery(q);
    const hashes = effectiveHashes(ctx.chainId, rows);
    const codes = codeRowsByHash([...hashes.values()].map((x) => x.hash).filter((h): h is string => !!h));
    const ref = `${short(ex.address)}${ex.chainId === ctx.chainId ? '' : ` on ${getChain(ex.chainId).name}`}`;
    const t: Unjudged = { unknown: 0, unchecked: 0 };
    // an exact comparison per row (about 2 ms when not cached): a turn of the event loop between slices
    const pace = pacer();
    const kept: CandidateRow[] = [];
    for (const r of rows) {
      await pace();
      const seen = hashes.get(r.address)!;
      const h = seen.hash;
      if (!h) {
        unjudged(t, seen);
        continue;
      }
      if (h === ex.code.code_hash) {
        addEvidence(ctx, r.address, `bytecode identical to ${ref}`);
        kept.push(r);
        continue;
      }
      const c = codes.get(h);
      if (!c) {
        unjudged(t, seen);
        continue;
      }
      const s = similarityOf(ex.code, c);
      if (!s || s.similarity < threshold) continue;
      addEvidence(ctx, r.address, `bytecode ${pct(s.similarity)} similar to ${ref}`);
      kept.push(r);
    }
    unjudgedNote(ctx, 'Similar bytecode', t);
    return kept;
  },
};

/* ------------------------------------------------------------------ bytecodeCompiler */

export function parseCompilerSpec(spec: unknown): { kind: 'solc' | 'vyper'; range: string } | { error: string } {
  if (typeof spec !== 'string') return { error: 'bytecodeCompiler: write it as "vyper:<range>" or "solc:<range>"' };
  const m = spec.trim().match(/^(solc|solidity|vyper)\s*(?::\s*(.*))?$/i);
  if (!m) return { error: `bytecodeCompiler: ${JSON.stringify(spec.slice(0, 60))} should look like "vyper:0.2.15 || 0.2.16 || 0.3.0" or "solc:^0.8.0"` };
  const kind = m[1].toLowerCase() === 'vyper' ? 'vyper' : 'solc';
  const range = (m[2] ?? '').trim() || '*';
  const err = validateRange(range);
  if (err) return { error: `bytecodeCompiler: ${err}` };
  return { kind, range };
}

const INFER_BUDGET_MS = 3000;
const xyz = (v: string | null) => (parseVersion(v) ?? []).join('.') || null;

/**
 * Inference work of one condition call: a shared time budget, answers per code, the tallies, and the pace of its work
 * (the condition yields to the event loop between codes, and between the steps of one inference, once a slice is used
 * up: util/async.ts pacer, store.ts inferCompilerPaced).
 */
type InferState = { t0: number; memo: Map<number, Compiler | null>; skipped: number; stale: number; pace: () => Promise<boolean> };
const inferState = (): InferState => ({ t0: Date.now(), memo: new Map(), skipped: 0, stale: 0, pace: pacer() });

/**
 * The compiler a code was built with, for the bytecodeCompiler condition: compilerOf (metadata version, verified
 * twin, stored inference), inferring now when that is due and the time budget allows:
 *   - never inferred: inferred now; past the budget the code is counted in `skipped` (the list is partial)
 *   - "nothing similar enough" marked due by similar reference code indexed since (store.ts markReference): inferred
 *     again (that code may be the original of this unverified copy); past the budget the stored answer stands,
 *     counted in `stale` (a warning)
 * A stored positive inference is kept (the backfill refreshes the due ones every run).
 */
async function effectiveCompiler(row: CodeRow, st: InferState, verified?: ReturnType<typeof verifiedCompiler>): Promise<Compiler | null> {
  const known = compilerOf(row, verified);
  if (known && known.source !== 'inferred' && known.version) return known;
  if (row.proxy || !row.minhash || row.meta_version) return known;
  if (st.memo.has(row.id)) return st.memo.get(row.id)!;
  const never = row.inferred_at === null;
  const due = never || (row.inferred_compiler === null && inferenceDue(row));
  if (!due) return known;
  if (Date.now() - st.t0 > INFER_BUDGET_MS) {
    if (never) st.skipped++;
    else st.stale++;
    st.memo.set(row.id, known);
    return known;
  }
  const c = (await inferCompilerPaced(row, st.pace)) ?? (known?.source === 'metadata' ? known : null);
  st.memo.set(row.id, c);
  return c;
}

function inferNotes(ctx: ConditionCtx, st: InferState) {
  if (st.skipped) partial(ctx, `Bytecode compiler: ${st.skipped} unverified code(s) without metadata could not be checked within the time budget. The bytecode backfill precomputes them: ${BACKFILL_HINT}`);
  if (st.stale)
    ctx.warn(
      `Bytecode compiler: ${st.stale} unverified code(s) without metadata had no similar reference when last checked, and similar reference code was indexed since; there was no time to check them again in this query. The bytecode backfill (every 10 minutes in the server) re-checks them.`,
    );
}

export const compilerCondition: Condition = {
  key: 'bytecodeCompiler',
  label: 'bytecode compiler',
  help: 'Contracts compiled by this compiler and version range, verified or not. The compiler comes from the bytecode metadata (Solidity 0.5.9+, Vyper 0.3.4-0.3.9), else from a verified contract with identical code, else it is inferred from the most similar code with a known compiler (at least 90% similar; marked "inferred").',
  fields: {
    bytecodeCompiler: {
      type: 'string',
      description: '"vyper:<range>" or "solc:<range>", ranges as in the compiler condition',
      example: 'vyper:0.2.15 || 0.2.16 || 0.3.0',
      schema: { type: 'string', maxLength: 120 },
    },
  },
  sanitize: (b) => ({ bytecodeCompiler: typeof b.bytecodeCompiler === 'string' && b.bytecodeCompiler.trim() ? b.bytecodeCompiler.trim().slice(0, 120) : undefined }),
  validate: (q) => {
    const p = parseCompilerSpec(q.bytecodeCompiler);
    return 'error' in p ? [p.error] : [];
  },
  active: (q) => typeof q.bytecodeCompiler === 'string' && q.bytecodeCompiler !== '',
  seed: async (q, ctx) => {
    const p = parseCompilerSpec(q.bytecodeCompiler);
    if ('error' in p) throw httpError(400, p.error);
    const chains = chainsWithData();
    const why = new Map<string, string>();
    // 1. metadata (it wins over everything else for the codes that have a version in it)
    for (const r of stmt('SELECT code_hash, meta_version FROM bytecode_code WHERE meta_compiler = ? AND meta_version IS NOT NULL').all(p.kind) as { code_hash: string; meta_version: string }[]) {
      const v = xyz(r.meta_version);
      if (v && satisfies(v, p.range)) why.set(r.code_hash, `bytecode metadata: ${p.kind} ${v}`);
    }
    // 2. verified source on this chain, for code without a metadata version: by indexed code hash, and for verified
    //    contracts the index recorded without code (failed fetch), by the code the backfill found
    const lang = p.kind === 'solc' ? 'solidity' : 'vyper';
    const verifiedCodes = [
      ...(stmt('SELECT DISTINCT code_hash, compiler_version FROM contracts WHERE chain_id = ? AND verified = 1 AND language = ? AND code_hash IS NOT NULL').all(ctx.chainId, lang) as {
        code_hash: string;
        compiler_version: string | null;
      }[]),
      ...(stmt(
        `SELECT DISTINCT a.code_hash, c.compiler_version FROM bytecode_addresses a JOIN contracts c ON c.chain_id = a.chain_id AND c.address = a.address
         WHERE a.chain_id = ? AND a.status = 'mismatch' AND a.code_hash IS NOT NULL AND c.verified = 1 AND c.language = ?`,
      ).all(ctx.chainId, lang) as { code_hash: string; compiler_version: string | null }[]),
    ].filter((r) => satisfies(r.compiler_version, p.range));
    const known = codeRowsByHash(verifiedCodes.map((r) => r.code_hash));
    for (const r of verifiedCodes) {
      const code = known.get(r.code_hash);
      if (why.has(r.code_hash) || code?.meta_version) continue; // a metadata version decided above
      // a minimal proxy's bytecode has no compiler: explorers verify clones by their implementation's source
      if (code?.proxy === 'eip1167' || code?.proxy === 'forwarder') continue;
      why.set(r.code_hash, `${p.kind} ${r.compiler_version} (verified source; no version in the bytecode metadata)`);
    }
    // 3. inferred, for code on this chain with neither (computed now when the backfill has not done it yet, or when
    //    similar reference code indexed since may change a "nothing similar enough")
    const st = inferState();
    // codes run by unverified contracts on this chain (by indexed hash, or as the backfill saw them)
    const unverifiedHashes = new Set(
      (
        stmt('SELECT DISTINCT code_hash FROM contracts WHERE chain_id = ? AND (verified IS NULL OR verified = 0) AND code_hash IS NOT NULL').all(ctx.chainId) as { code_hash: string }[]
      ).map((r) => r.code_hash),
    );
    for (const r of stmt(
      `SELECT DISTINCT a.code_hash FROM bytecode_addresses a JOIN contracts c ON c.chain_id = a.chain_id AND c.address = a.address
       WHERE a.chain_id = ? AND a.status = 'mismatch' AND a.code_hash IS NOT NULL AND (c.verified IS NULL OR c.verified = 0)`,
    ).all(ctx.chainId) as { code_hash: string }[])
      unverifiedHashes.add(r.code_hash);
    const open = [...codeRowsByHash([...unverifiedHashes]).values()].filter((b) => b.meta_version === null && b.proxy === null && b.minhash !== null).sort((a, b) => a.id - b.id);
    for (const row of open) {
      if (why.has(row.code_hash)) continue;
      await st.pace();
      const v = verifiedCompiler(row.code_hash, chains);
      if (v) {
        // verified on another chain (verified twins on this chain were handled above)
        if (v.compiler === p.kind && satisfies(v.version, p.range)) why.set(row.code_hash, `${p.kind} ${v.version} (a verified contract has identical code)`);
        continue;
      }
      const c = await effectiveCompiler(row, st, null);
      if (c && c.source === 'inferred' && c.compiler === p.kind && c.version && satisfies(c.version, p.range)) {
        const ex = c.from ? exampleAddress(c.from, [ctx.chainId, ...chains.filter((x) => x !== ctx.chainId)]) : null;
        why.set(row.code_hash, `${p.kind} ${c.version} inferred: bytecode ${pct(c.similarity ?? 0)} similar to ${ex ? `${ex.verified ? 'verified ' : ''}${short(ex.address)}` : 'known code'} (no compiler metadata)`);
      }
    }
    inferNotes(ctx, st);
    const rows = matchRows(ctx, why.keys(), (h) => why.get(h) ?? '');
    coverageNote(ctx);
    return rows;
  },
  filter: async (rows, q, ctx) => {
    const p = parseCompilerSpec(q.bytecodeCompiler);
    if ('error' in p) throw httpError(400, p.error);
    const hashes = effectiveHashes(ctx.chainId, rows);
    const codes = codeRowsByHash([...hashes.values()].map((x) => x.hash).filter((h): h is string => !!h));
    const t: Unjudged = { unknown: 0, unchecked: 0 };
    const st = inferState();
    const kept: CandidateRow[] = [];
    for (const r of rows) {
      await st.pace();
      const seen = hashes.get(r.address)!;
      const h = seen.hash;
      const c = h ? codes.get(h) : undefined;
      let comp: Compiler | null = null;
      if (c) comp = await effectiveCompiler(c, st);
      else if (r.verified === 1 && r.compiler_version && (r.language === 'solidity' || r.language === 'vyper')) {
        // not analyzed: a verified row's own compiler still decides
        comp = { compiler: r.language === 'solidity' ? 'solc' : 'vyper', version: r.compiler_version, source: 'verified' };
      } else unjudged(t, seen);
      if (!comp || comp.compiler !== p.kind || !comp.version || !satisfies(comp.version, p.range)) continue;
      addEvidence(
        ctx,
        r.address,
        comp.source === 'metadata'
          ? `bytecode metadata: ${p.kind} ${comp.version}`
          : comp.source === 'verified'
            ? `${p.kind} ${comp.version} (verified source)`
            : `${p.kind} ${comp.version} inferred from ${pct(comp.similarity ?? 0)} similar code`,
      );
      kept.push(r);
    }
    unjudgedNote(ctx, 'Bytecode compiler', t);
    inferNotes(ctx, st);
    return kept;
  },
};

/* ------------------------------------------------------------------ bytecodeFlags */

export const FLAGS_MAX = FLAGS.length;

/** One flag as written ('SELFDESTRUCT', 'code:selfdestruct') in its canonical form ('selfdestruct'). */
const canonFlag = (f: unknown) =>
  String(f)
    .trim()
    .toLowerCase()
    .replace(/^code:/, '')
    .slice(0, 40);
/** The requested flags, canonical (lower case, no code: prefix, no duplicates). sanitize() stores them this way. */
export const flagsOfQuery = (q: any): string[] => (Array.isArray(q.bytecodeFlags) ? [...new Set<string>(q.bytecodeFlags.map(canonFlag))] : []);

/** code_hash -> the requested flags its code uses. Minimal proxies are left out: they are judged by their target. */
function codesWithFlags(flags: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of stmt(`SELECT code_hash, flags FROM bytecode_code WHERE flags != '' AND (proxy IS NULL OR proxy NOT IN ('eip1167', 'forwarder'))`).all() as { code_hash: string; flags: string }[]) {
    const has = new Set(r.flags.split(' '));
    const got = flags.filter((f) => has.has(f));
    if (got.length) out.set(r.code_hash, got);
  }
  return out;
}

const flagLabel = (got: string[], all: boolean, n: number) => `bytecode uses ${got.map((f) => f.toUpperCase()).join(', ')}${all ? '' : ` (${got.length} of ${n})`}`;

/**
 * bytecodeFlags: opcodes the runtime code uses (the analyzer's flags), verified or not. The same facts are in the core
 * features table as code:<flag>, which the core features condition also searches on unverified contracts (minimal
 * proxies left out, as here); this condition adds what that cannot: minimal proxies the index never linked to their
 * implementation, the code the backfill found where the index recorded none, and "all" / "any" over several flags.
 */
export const flagsCondition: Condition = {
  key: 'bytecodeFlags',
  label: 'opcode flags',
  help: `Contracts whose runtime bytecode uses these opcodes, verified or not: ${FLAGS.join(', ')} (live code only, PUSH data and appended data ignored). bytecodeFlagsMode "all" (default) needs every one, "any" at least one. Minimal proxies are judged by the code they delegate to.`,
  fields: {
    bytecodeFlags: {
      type: 'string[]',
      description: `opcode flags: ${FLAGS.join(', ')} (a code: prefix is accepted)`,
      example: ['delegatecall', 'selfdestruct'],
      schema: { type: 'array', maxItems: FLAGS_MAX, items: { type: 'string', enum: [...FLAGS, ...FLAGS.map((f) => `code:${f}`)] } },
    },
    bytecodeFlagsMode: { type: 'string', description: '"all" (default) or "any"', example: 'all', schema: { enum: ['all', 'any'] } },
  },
  sanitize: (b) => {
    const raw: unknown[] | undefined = typeof b.bytecodeFlags === 'string' ? b.bytecodeFlags.slice(0, 400).split(/[\s,;]+/) : Array.isArray(b.bytecodeFlags) ? b.bytecodeFlags.slice(0, 32) : undefined;
    const list = raw?.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(canonFlag);
    return {
      bytecodeFlags: list ? [...new Set(list)] : undefined,
      bytecodeFlagsMode:
        b.bytecodeFlagsMode === 'any' || b.bytecodeFlagsMode === 'all'
          ? b.bytecodeFlagsMode
          : b.bytecodeFlagsMode === undefined || b.bytecodeFlagsMode === null || b.bytecodeFlagsMode === ''
            ? undefined
            : String(b.bytecodeFlagsMode).slice(0, 20),
    };
  },
  validate: (q) => {
    const errs: string[] = [];
    const flags = flagsOfQuery(q);
    if (flags.length > FLAGS_MAX) errs.push(`bytecodeFlags: at most ${FLAGS_MAX}`);
    for (const f of flags) if (!FLAGS.includes(f)) errs.push(`bytecodeFlags: ${JSON.stringify(f.slice(0, 40))} is not one of ${FLAGS.join(', ')}`);
    if (q.bytecodeFlagsMode !== undefined && q.bytecodeFlagsMode !== 'all' && q.bytecodeFlagsMode !== 'any') errs.push('bytecodeFlagsMode: "all" or "any"');
    return errs;
  },
  active: (q) => Array.isArray(q.bytecodeFlags) && q.bytecodeFlags.length > 0,
  seed: (q, ctx) => {
    const flags = flagsOfQuery(q);
    const all = q.bytecodeFlagsMode !== 'any';
    const codes = new Map([...codesWithFlags(flags)].filter(([, got]) => (all ? got.length === flags.length : got.length > 0)));
    const rows = matchRows(ctx, codes.keys(), (h) => flagLabel(codes.get(h) ?? [], all, flags.length));
    coverageNote(ctx);
    return rows;
  },
  filter: (rows, q, ctx) => {
    const flags = flagsOfQuery(q);
    const all = q.bytecodeFlagsMode !== 'any';
    const hashes = effectiveHashes(ctx.chainId, rows);
    const codes = codeRowsByHash([...hashes.values()].map((x) => x.hash).filter((h): h is string => !!h));
    const t: Unjudged = { unknown: 0, unchecked: 0 };
    const kept = rows.filter((r) => {
      const seen = hashes.get(r.address)!;
      const c = seen.hash ? codes.get(seen.hash) : undefined;
      if (!c) {
        unjudged(t, seen);
        return false;
      }
      const has = new Set(c.flags.split(' '));
      const got = flags.filter((f) => has.has(f));
      const ok = all ? got.length === flags.length : got.length > 0;
      if (ok) addEvidence(ctx, r.address, flagLabel(got, all, flags.length));
      return ok;
    });
    unjudgedNote(ctx, 'Opcode flags', t);
    return kept;
  },
};
