/**
 * The public check's index: the one data file the public server reads (docs/public-check.md). `public-check build`
 * (../build.ts) writes it on the operator's machine; this module reads it and answers one address.
 *
 * This folder is the whole public server. Its .ts files import only node: builtins and each other, never another
 * part of the app, and they log nothing, write no file and make no network call (test/public-check-server.test.ts
 * checks all three). The Vercel function holds these files, stripped of their types, and the data file: nothing else.
 *
 * The data file is JSON, format FORMAT, version VERSION:
 *   snapshotAt   unix seconds: the moment the builder took its consistent copy of the database (the index reflects
 *                the database as committed then)
 *   builtAt      unix seconds: when the file was written
 *   code         { commit, tag }: the code that built it (the deploy script passes them; null when unknown)
 *   kinds        the engine's match kinds, indexed by the third number of each match (src/query/engine.ts MatchKind)
 *   chains[]     per chain: id, name, the names a visitor may use, counts (indexed, verified, checkable and why the
 *                rest is not), whether coverage is thin, what the database records about when it read the chain
 *                (reads, factoryScans: see ChainMeta), and the index itself:
 *                  addresses  base64 of the sorted 20-byte addresses the index holds on that chain
 *                  statuses   base64, one byte per address (same order): STATUS codes
 *                  matches    [address position, signature position, kind position] for each match, sorted
 *   signatures[] the published bug signatures (the presets of src/query/presets.ts): what they look for, what a
 *                match means, sources, and how many deployments match, in all and per chain
 * Nothing else: no source text, values, controls, contacts, cases, watchlists, jobs or keys (parseIndex refuses any
 * other field).
 */

export const FORMAT = 'blast-radius/public-check-index';
export const VERSION = 1;
/** The data file's name, wherever it is (the builder's --out directory, the Vercel function). */
export const DATA_FILE = 'public-check-index.json';
/** The project's public repository: the page links the code it runs, and where to run a private instance. */
export const REPO_URL = 'https://github.com/blastradius-eth/blast-radius';

/** The engine's match kinds (src/query/engine.ts MatchKind), in the order the data file indexes them. */
export const KINDS = ['direct', 'proxy', 'clone', 'same-code', 'same-source'] as const;
export type Kind = (typeof KINDS)[number];

/**
 * One byte per indexed address. 1-3: the signatures' conditions could be evaluated on the code the address runs, and
 * how (for a match: how its first match was found); 16-20: they could not, and why. A proxy or clone is checkable only
 * through the implementation it points at: its own verified source, when it has one, is usually just the proxy. So is
 * a small verified contract whose source only delegates and whose implementation the index never found (a proxy
 * shell, under SHELL_MAX_CODE_SIZE bytes of code: ../build.ts proxyShells), and an unverified copy of a proxy's code.
 */
export const STATUS = {
  /** its own verified source */
  source: 1,
  /** the verified source of the implementation it points at (a proxy, or an EIP-1167 clone) */
  implementation: 2,
  /** unverified, with runtime code byte-identical to a verified contract's */
  'same-code': 3,
  /** its code was read, but no verified source covers it */
  unverified: 16,
  /** a proxy or clone whose implementation the index has no verified source for, or could not identify */
  'implementation-unverified': 17,
  /** found, but its code has not been read yet */
  'not-read': 18,
  /** the last attempt to read it failed */
  'read-failed': 19,
  /** no contract code at this address on this chain */
  'no-code': 20,
} as const;
/**
 * A proxy shell's runtime code is under this many bytes: a forwarder, or a proxy with a small lookup or admin layer
 * (Axelar's TokenManagerProxy is 1,065 bytes, the T-REX proxies 1,604). Above it, verified contracts that delegate
 * mostly run code of their own (DSProxy wallets, from 2,143 bytes, run their owners' scripts), so a larger one is
 * matched on its own source even when it forwards (a Diamond to its facets, a 2.7 KB proxy that looks its
 * implementation up). The page says so, from this value (page.ts), and so does docs/public-check.md.
 */
export const SHELL_MAX_CODE_SIZE = 2048;
export type How = 'source' | 'implementation' | 'same-code';
export type Reason = 'unverified' | 'implementation-unverified' | 'not-read' | 'read-failed' | 'no-code';
export const HOWS: readonly How[] = ['source', 'implementation', 'same-code'];
export const REASONS: readonly Reason[] = ['unverified', 'implementation-unverified', 'not-read', 'read-failed', 'no-code'];
const STATUS_NAME = new Map<number, How | Reason>(Object.entries(STATUS).map(([k, v]) => [v, k as How | Reason]));
export const isCheckable = (status: number): boolean => status >= 1 && status <= 3;

/** What the database records about when the index read a chain (see docs/public-check.md, "Blocks and age"). */
export type ChainMeta = {
  id: number;
  name: string;
  /** Lower-case names a visitor may give for the chain (its id, key, short code, name, aliases). */
  names: string[];
  /** Contracts the index holds on the chain (the engine's coverage().indexed). */
  indexed: number;
  /** Of those, with verified source (coverage().verified). */
  verified: number;
  /** Of those, checkable: STATUS 1-3. */
  checkable: number;
  /** The others, by reason. */
  notCheckable: Record<Reason, number>;
  /** Far fewer contracts than the best-covered chain (under a tenth): "not in the index" says little there. */
  thin: boolean;
  /** contracts.fetched_at, unix seconds: the oldest and newest read of a contract's code and source on the chain. */
  reads: { first: number; last: number } | null;
  /**
   * factory_scans.to_block: the head block each factory's last scan reached. Every scanned factory's children are in
   * the index up to block `min` at least; the most recent scan reached `max`.
   */
  factoryScans: { factories: number; min: number; max: number } | null;
};

export type Signature = {
  id: string;
  title: string;
  /** The day the bug was exploited or disclosed (YYYY-MM-DD). */
  date: string;
  summary: string;
  /** What the signature looks for, in plain words. */
  conditions: string;
  /** What a match does not show, for this signature. */
  caveat: string;
  sources: { label: string; url: string }[];
  /** Matching deployments in the snapshot: in all, and per chain id. */
  deployments: { total: number; byChain: Record<string, number> };
};

/** Everything in the data file but the index itself: what the page shows (signatures, counts, coverage, blocks, age, code). */
export type PublicMeta = {
  format: string;
  version: number;
  snapshotAt: number;
  builtAt: number;
  code: { commit: string | null; tag: string | null };
  chains: ChainMeta[];
  signatures: Signature[];
};

export type IndexChain = ChainMeta & { addresses: string; statuses: string; matches: [number, number, number][] };
export type IndexFile = Omit<PublicMeta, 'chains'> & { kinds: string[]; chains: IndexChain[] };

type LoadedChain = { meta: ChainMeta; addresses: Buffer; count: number; statuses: Buffer; matches: Map<number, [number, number][]> };
export type LoadedIndex = { meta: PublicMeta; chains: LoadedChain[]; byId: Map<number, LoadedChain>; byName: Map<string, number> };

export type ChainAnswer = {
  chainId: number;
  chain: string;
  /** The address is one the index holds on this chain. */
  inIndex: boolean;
  /** The signatures' conditions could be evaluated on the code it runs (always true for a match). */
  checkable: boolean;
  /** How it was checked, when checkable. */
  how?: How;
  /** Why it could not be checked, when it is in the index but not checkable. */
  reason?: Reason;
  /** The signatures it matches, how, and how many deployments match each (never another address). */
  matches: { signature: string; title: string; kind: Kind; deployments: { total: number; onChain: number } }[];
};
export type Answer = { snapshotAt: number; chains: ChainAnswer[] };

/** A refusal with a fixed message: never a piece of the input, never a piece of the file. */
class IndexError extends Error {}
const bad = (what: string): never => {
  throw new IndexError(`the public check index is not valid: ${what}`);
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isInt = (v: unknown, min = 0): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min;
const isStr = (v: unknown, max = 4000): v is string => typeof v === 'string' && v.length <= max;
const exactKeys = (o: Record<string, unknown>, keys: readonly string[], what: string) => {
  const have = Object.keys(o);
  if (have.length !== keys.length || !keys.every((k) => Object.hasOwn(o, k))) bad(`${what} must hold exactly ${keys.join(', ')}`);
};

const FILE_KEYS = ['format', 'version', 'snapshotAt', 'builtAt', 'code', 'kinds', 'chains', 'signatures'] as const;
const CHAIN_KEYS = ['id', 'name', 'names', 'indexed', 'verified', 'checkable', 'notCheckable', 'thin', 'reads', 'factoryScans', 'addresses', 'statuses', 'matches'] as const;
const SIGNATURE_KEYS = ['id', 'title', 'date', 'summary', 'conditions', 'caveat', 'sources', 'deployments'] as const;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const HTTPS = /^https:\/\/[^\s"'<>]{1,500}$/;

function readChain(c: unknown, signatures: number): { meta: ChainMeta; loaded: LoadedChain } {
  if (!isObj(c)) bad('a chain entry is not an object');
  const o = c as Record<string, unknown>;
  exactKeys(o, CHAIN_KEYS, 'a chain entry');
  if (!isInt(o.id, 1) || !isStr(o.name, 60)) bad('a chain needs an id and a name');
  if (!Array.isArray(o.names) || !o.names.every((n) => isStr(n, 60) && n === n.toLowerCase())) bad('chain names must be lower-case strings');
  for (const k of ['indexed', 'verified', 'checkable'] as const) if (!isInt(o[k])) bad(`chain ${k} must be a count`);
  const nc = o.notCheckable;
  if (!isObj(nc)) bad('chain notCheckable must be an object');
  exactKeys(nc as Record<string, unknown>, REASONS, 'chain notCheckable');
  for (const r of REASONS) if (!isInt((nc as Record<string, unknown>)[r])) bad('chain notCheckable counts must be counts');
  if (typeof o.thin !== 'boolean') bad('chain thin must be true or false');
  if (o.reads !== null) {
    if (!isObj(o.reads)) bad('chain reads must be null or an object');
    const r = o.reads as Record<string, unknown>;
    exactKeys(r, ['first', 'last'], 'chain reads');
    if (!isInt(r.first) || !isInt(r.last) || r.first > r.last) bad('chain reads must be two times, first before last');
  }
  if (o.factoryScans !== null) {
    if (!isObj(o.factoryScans)) bad('chain factoryScans must be null or an object');
    const f = o.factoryScans as Record<string, unknown>;
    exactKeys(f, ['factories', 'min', 'max'], 'chain factoryScans');
    if (!isInt(f.factories, 1) || !isInt(f.min) || !isInt(f.max) || f.min > f.max) bad('chain factoryScans must be a count and two blocks, min before max');
  }
  if (!isStr(o.addresses, 1e9) || !isStr(o.statuses, 1e9)) bad('chain addresses and statuses must be base64 strings');
  const addresses = Buffer.from(o.addresses as string, 'base64');
  const statuses = Buffer.from(o.statuses as string, 'base64');
  if (addresses.length % 20 !== 0) bad('chain addresses must be 20 bytes each');
  const count = addresses.length / 20;
  if (statuses.length !== count) bad('chain statuses must hold one byte per address');
  if (count !== o.indexed) bad('chain indexed must count the addresses');
  // (buf.compare(target, tStart, tEnd, sStart, sEnd) compares buf[sStart, sEnd) with target[tStart, tEnd): the previous
  // address with this one, which must sort strictly after it)
  for (let i = 1; i < count; i++) if (addresses.compare(addresses, i * 20, i * 20 + 20, (i - 1) * 20, i * 20) >= 0) bad('chain addresses must be sorted and distinct');
  let checkable = 0;
  const why = Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<Reason, number>;
  for (const s of statuses) {
    const name = STATUS_NAME.get(s);
    if (!name) bad('a status byte is not a known status');
    if (isCheckable(s)) checkable++;
    else why[name as Reason]++;
  }
  if (checkable !== o.checkable || REASONS.some((r) => why[r] !== (nc as Record<Reason, number>)[r])) bad('chain counts must agree with the statuses');
  if (!Array.isArray(o.matches)) bad('chain matches must be a list');
  const matches = new Map<number, [number, number][]>();
  let last = -1;
  for (const m of o.matches as unknown[]) {
    if (!Array.isArray(m) || m.length !== 3 || !m.every((x) => isInt(x))) bad('a match must be three positions');
    const [a, s, k] = m as [number, number, number];
    if (a >= count || s >= signatures || k >= KINDS.length || a < last) bad('a match points outside the index or is out of order');
    if (!isCheckable(statuses[a])) bad('a matching address must be checkable');
    last = a;
    const list = matches.get(a) ?? [];
    if (list.some(([sig]) => sig === s)) bad('an address matches a signature once');
    list.push([s, k]);
    matches.set(a, list);
  }
  const meta: ChainMeta = {
    id: o.id as number,
    name: o.name as string,
    names: [...(o.names as string[])],
    indexed: o.indexed as number,
    verified: o.verified as number,
    checkable,
    notCheckable: why,
    thin: o.thin as boolean,
    reads: o.reads === null ? null : { first: (o.reads as { first: number }).first, last: (o.reads as { last: number }).last },
    factoryScans: o.factoryScans === null ? null : { ...(o.factoryScans as { factories: number; min: number; max: number }) },
  };
  return { meta, loaded: { meta, addresses, count, statuses, matches } };
}

function readSignature(s: unknown, chainIds: number[]): Signature {
  if (!isObj(s)) bad('a signature is not an object');
  const o = s as Record<string, unknown>;
  exactKeys(o, SIGNATURE_KEYS, 'a signature');
  if (!isStr(o.id, 100) || !/^[a-z0-9][a-z0-9-]*$/.test(o.id as string)) bad('a signature id must be a slug');
  if (!isStr(o.date, 10) || !/^\d{4}-\d{2}-\d{2}$/.test(o.date as string)) bad('a signature date must be YYYY-MM-DD');
  for (const k of ['title', 'summary', 'conditions', 'caveat'] as const) if (!isStr(o[k]) || !(o[k] as string).trim()) bad(`a signature needs a ${k}`);
  if (!Array.isArray(o.sources) || !o.sources.length) bad('a signature needs its sources');
  const sources = (o.sources as unknown[]).map((x) => {
    if (!isObj(x)) bad('a source is not an object');
    exactKeys(x as Record<string, unknown>, ['label', 'url'], 'a source');
    const { label, url } = x as { label: unknown; url: unknown };
    if (!isStr(label, 200) || !isStr(url, 500) || !HTTPS.test(url as string)) bad('a source needs a label and an https URL');
    return { label: label as string, url: url as string };
  });
  const d = o.deployments;
  if (!isObj(d)) bad('signature deployments must be an object');
  exactKeys(d as Record<string, unknown>, ['total', 'byChain'], 'signature deployments');
  const { total, byChain } = d as { total: unknown; byChain: unknown };
  if (!isInt(total) || !isObj(byChain)) bad('signature deployments need a total and per-chain counts');
  exactKeys(byChain as Record<string, unknown>, chainIds.map(String), 'signature deployments.byChain');
  const per = byChain as Record<string, unknown>;
  if (!chainIds.every((c) => isInt(per[String(c)])) || chainIds.reduce((n, c) => n + (per[String(c)] as number), 0) !== total) bad('signature deployments must add up');
  return {
    id: o.id as string,
    title: o.title as string,
    date: o.date as string,
    summary: o.summary as string,
    conditions: o.conditions as string,
    caveat: o.caveat as string,
    sources,
    deployments: { total: total as number, byChain: Object.fromEntries(chainIds.map((c) => [String(c), per[String(c)] as number])) },
  };
}

/**
 * Read and check the data file. Throws an Error with a fixed message (never a piece of the file) when anything in it
 * is not exactly what the builder writes, or when it holds anything else.
 */
export function parseIndex(raw: Buffer | string): LoadedIndex {
  let file: unknown;
  try {
    file = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    // (JSON.parse's own message quotes the text near the error)
    bad('not JSON');
  }
  if (!isObj(file)) bad('not an object');
  const f = file as Record<string, unknown>;
  exactKeys(f, FILE_KEYS, 'the file');
  if (f.format !== FORMAT || f.version !== VERSION) bad(`format must be ${FORMAT} version ${VERSION}`);
  if (!isInt(f.snapshotAt, 1) || !isInt(f.builtAt, 1) || f.builtAt < f.snapshotAt) bad('snapshotAt and builtAt must be times, the snapshot first');
  if (!isObj(f.code)) bad('code must be an object');
  exactKeys(f.code as Record<string, unknown>, ['commit', 'tag'], 'code');
  const { commit, tag } = f.code as { commit: unknown; tag: unknown };
  if (!(commit === null || (typeof commit === 'string' && COMMIT.test(commit)))) bad('code.commit must be a commit hash or null');
  if (!(tag === null || (typeof tag === 'string' && TAG.test(tag)))) bad('code.tag must be a tag name or null');
  if (!Array.isArray(f.kinds) || f.kinds.length !== KINDS.length || !KINDS.every((k, i) => (f.kinds as unknown[])[i] === k)) bad('kinds must be the engine match kinds');
  if (!Array.isArray(f.signatures) || !Array.isArray(f.chains) || !f.chains.length) bad('chains and signatures must be lists');
  const signatureCount = (f.signatures as unknown[]).length;
  const read = (f.chains as unknown[]).map((c) => readChain(c, signatureCount));
  const chainIds = read.map((c) => c.meta.id);
  if (new Set(chainIds).size !== chainIds.length) bad('a chain appears twice');
  const signatures = (f.signatures as unknown[]).map((s) => readSignature(s, chainIds));
  if (new Set(signatures.map((s) => s.id)).size !== signatures.length) bad('a signature appears twice');
  // each signature's counts are the matches the index holds for it
  for (const [si, s] of signatures.entries())
    for (const c of read) {
      let n = 0;
      for (const list of c.loaded.matches.values()) for (const [sig] of list) if (sig === si) n++;
      if (n !== s.deployments.byChain[String(c.meta.id)]) bad('signature deployments must count its matches');
    }
  const byName = new Map<string, number>();
  for (const c of read)
    for (const n of new Set([String(c.meta.id), ...c.meta.names])) {
      if (byName.has(n) && byName.get(n) !== c.meta.id) bad('a chain name names two chains');
      byName.set(n, c.meta.id);
    }
  const meta: PublicMeta = {
    format: FORMAT,
    version: VERSION,
    snapshotAt: f.snapshotAt as number,
    builtAt: f.builtAt as number,
    code: { commit: commit as string | null, tag: tag as string | null },
    chains: read.map((c) => c.meta),
    signatures,
  };
  return { meta, chains: read.map((c) => c.loaded), byId: new Map(read.map((c) => [c.meta.id, c.loaded])), byName };
}

/** The 20 bytes of an address given exactly as 0x and 40 hex digits (any case); null for anything else. */
export function parseAddress(v: unknown): Buffer | null {
  if (typeof v !== 'string' || v.length !== 42 || !/^0x[0-9a-fA-F]{40}$/.test(v)) return null;
  return Buffer.from(v.slice(2), 'hex');
}

/**
 * The chain a visitor asked for: undefined (or null) for every chain of the index, the chain id for one of its ids
 * (a number or a numeric string) or names (any case), or false for anything else.
 */
export function parseChain(index: LoadedIndex, v: unknown): number | undefined | false {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number') return Number.isInteger(v) && index.byId.has(v) ? v : false;
  if (typeof v !== 'string' || v.length > 40) return false;
  return index.byName.get(v.trim().toLowerCase()) ?? false;
}

/** Binary search of the sorted 20-byte addresses: the position of `a`, or -1. */
function position(c: LoadedChain, a: Buffer): number {
  let lo = 0;
  let hi = c.count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = c.addresses.compare(a, 0, 20, mid * 20, mid * 20 + 20);
    if (cmp === 0) return mid;
    if (cmp < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/** The answer for one address (20 bytes, from parseAddress) on the given chains (default: every chain of the index). */
export function checkAddress(index: LoadedIndex, address: Buffer, chainId?: number): Answer {
  const chains = chainId === undefined ? index.chains : [index.byId.get(chainId)!];
  return {
    snapshotAt: index.meta.snapshotAt,
    chains: chains.map((c) => {
      const at = position(c, address);
      if (at < 0) return { chainId: c.meta.id, chain: c.meta.name, inIndex: false, checkable: false, matches: [] };
      const status = c.statuses[at];
      const name = STATUS_NAME.get(status)!;
      const matches = (c.matches.get(at) ?? []).map(([s, k]) => {
        const sig = index.meta.signatures[s];
        return { signature: sig.id, title: sig.title, kind: KINDS[k], deployments: { total: sig.deployments.total, onChain: sig.deployments.byChain[String(c.meta.id)] } };
      });
      return isCheckable(status)
        ? { chainId: c.meta.id, chain: c.meta.name, inIndex: true, checkable: true, how: name as How, matches }
        : { chainId: c.meta.id, chain: c.meta.name, inIndex: true, checkable: false, reason: name as Reason, matches };
    }),
  };
}

/** Every address the index holds, as lower-case hex, with its status and matches: for the builder's own checks and tests. */
export function* entries(index: LoadedIndex): Generator<{ chainId: number; address: string; status: How | Reason; matches: { signature: string; kind: Kind }[] }> {
  for (const c of index.chains)
    for (let i = 0; i < c.count; i++)
      yield {
        chainId: c.meta.id,
        address: `0x${c.addresses.toString('hex', i * 20, i * 20 + 20)}`,
        status: STATUS_NAME.get(c.statuses[i])!,
        matches: (c.matches.get(i) ?? []).map(([s, k]) => ({ signature: index.meta.signatures[s].id, kind: KINDS[k] })),
      };
}
