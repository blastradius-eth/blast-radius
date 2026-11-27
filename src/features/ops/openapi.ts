/**
 * OpenAPI 3.1 document generated from the live registry: every registered route (core and features), with its path
 * converted from the anchored regex to an OpenAPI path template where possible, its describe line as the summary,
 * auth (bearer and cookie schemes; the admin scheme for write routes), rate limits, and hand-written schemas for the
 * core endpoints. Feature routes get their params from the regex and, when the registry carries them, the route's
 * schema metadata.
 *
 * Regex to template: the route regexes use a small subset (literal path text, capture groups for parameters,
 * optional groups, literal alternatives). That subset is parsed here and expanded into concrete templates:
 *   ^\/api\/contract\/(?:([A-Za-z0-9-]{1,24})\/)?(0x[0-9a-fA-F]{40})(\/file)?$
 *     -> /api/contract/{address}, /api/contract/{address}/file, /api/contract/{chain}/{address}, /api/contract/{chain}/{address}/file
 *   ^\/api\/commitments\/([0-9a-f]{16})(\.csv|\.json)?$
 *     -> /api/commitments/{commitmentId}, /api/commitments/{commitmentId}.csv, /api/commitments/{commitmentId}.json
 * Each parameter's JSON Schema `pattern` is its capture group, so the template is exactly as strict as the route.
 * Named groups ((?<exportId>...)) name the parameter; otherwise the name is derived from the path. A regex outside
 * the subset (lookarounds, repeated groups, wildcards outside a capture) is listed under x-blast-unmapped-routes
 * with its pattern. Every operation also carries its regex as x-blast-pattern.
 */
import * as registry from '../../core/registry.ts';
import { conditions, jobs, ownerOf, resultEnrichers, routes, type Condition, type Route } from '../../core/registry.ts';
import { DEFAULT_TABLES, EXPORT_FORMATS, EXPORT_TABLES, OPT_IN, packageVersion } from './export.ts';
import { featureStates, queryLimits } from './platform.ts';

/* ------------------------------------------------------------------ regex -> path templates */

/** index: the capture group's number - 1, i.e. its position in ctx.params. */
export type TemplateParam = { name: string; pattern: string; index: number };
export type PathTemplate = { path: string; params: TemplateParam[] };

class Unsupported extends Error {}

type Param = { name?: string; pattern: string; index: number };
type Node = { t: 'lit'; s: string } | { t: 'param'; p: Param; opt: boolean } | { t: 'alt'; alts: Node[][]; opt: boolean };
type Part = { lit: string } | { param: Param };

const QUANT = /^[*+?{]$/;
/** Escapes that stand for one literal character in a path. */
const LITERAL_ESCAPE = /^[/.\-_~:@!$&'*+,;=?#[\]{}()|^\\%]$/;
/** Unescaped characters that are literal path text. */
const PLAIN_LITERAL = /^[A-Za-z0-9/_\-~:@!&',;=%]$/;
const MAX_VARIANTS = 16;

/** Index of the ')' that closes the group opened at s[open]: escapes, character classes and nesting respected. */
function closeOf(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '[') {
      let j = i + 1;
      while (j < s.length && s[j] !== ']') {
        if (s[j] === '\\') j++;
        j++;
      }
      i = j;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  throw new Unsupported('unbalanced parentheses');
}

/** Position in the source of every capturing '(' -> its index in ctx.params (capture groups count in order). */
function captureIndexes(src: string): Map<number, number> {
  const out = new Map<number, number>();
  let n = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '[') {
      let j = i + 1;
      while (j < src.length && src[j] !== ']') {
        if (src[j] === '\\') j++;
        j++;
      }
      i = j;
      continue;
    }
    if (c === '(' && (src[i + 1] !== '?' || (src[i + 2] === '<' && src[i + 3] !== '=' && src[i + 3] !== '!'))) out.set(i, n++);
  }
  return out;
}

/**
 * Parse a regex source (or part of one, starting at `offset` in the full source) into literal text, parameters
 * (capture groups with a pattern) and alternatives. `caps` maps the position of every capturing '(' in the full
 * source to its index in ctx.params.
 */
function parseAlts(s: string, offset: number, caps: Map<number, number>): Node[][] {
  const alts: Node[][] = [[]];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const cur = alts[alts.length - 1];
    if (c === '|') {
      alts.push([]);
      i++;
      continue;
    }
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined || !LITERAL_ESCAPE.test(n)) throw new Unsupported(`escape \\${n ?? ''} outside a parameter`);
      cur.push({ t: 'lit', s: n });
      i += 2;
      if (QUANT.test(s[i] ?? '')) throw new Unsupported('quantified literal');
      continue;
    }
    if (c === '(') {
      const open = i;
      const end = closeOf(s, open);
      let head = 1; // characters between '(' and the group's content
      let kind: 'cap' | 'noncap' = 'cap';
      let name: string | undefined;
      const body = s.slice(open + 1, end);
      if (body.startsWith('?:')) {
        kind = 'noncap';
        head += 2;
      } else if (/^\?<[A-Za-z_$]/.test(body)) {
        const m = body.match(/^\?<([A-Za-z_$][\w$]*)>/);
        if (!m) throw new Unsupported('group name');
        name = m[1];
        head += m[0].length;
      } else if (body.startsWith('?')) throw new Unsupported('lookaround');
      const inner = s.slice(open + head, end);
      const innerAt = offset + open + head;
      i = end + 1;
      let opt = false;
      if (s[i] === '?') {
        opt = true;
        i++;
      }
      if (QUANT.test(s[i] ?? '')) throw new Unsupported('repeated group');
      if (kind === 'noncap') {
        cur.push({ t: 'alt', alts: parseAlts(inner, innerAt, caps), opt });
        continue;
      }
      // A capture of literal text ((\/file), (\.csv|\.json)) is path variants; anything else is a parameter.
      let lits: Node[][] | null = null;
      try {
        lits = parseAlts(inner, innerAt, caps);
        if (lits.some((a) => a.some((n) => n.t !== 'lit'))) lits = null;
      } catch (e) {
        if (!(e instanceof Unsupported)) throw e;
        lits = null;
      }
      if (lits) cur.push({ t: 'alt', alts: lits, opt });
      else {
        if (!inner) throw new Unsupported('empty group');
        cur.push({ t: 'param', p: { name, pattern: inner, index: caps.get(offset + open) ?? -1 }, opt });
      }
      continue;
    }
    if (PLAIN_LITERAL.test(c)) {
      cur.push({ t: 'lit', s: c });
      i++;
      if (QUANT.test(s[i] ?? '')) throw new Unsupported('quantified literal');
      continue;
    }
    throw new Unsupported(`"${c}" outside a parameter`);
  }
  return alts;
}

function expandSeq(seq: Node[]): Part[][] {
  let out: Part[][] = [[]];
  for (const n of seq) {
    const options: Part[][] = n.t === 'lit' ? [[{ lit: n.s }]] : n.t === 'param' ? [[{ param: n.p }]] : n.alts.flatMap(expandSeq);
    if (n.t !== 'lit' && n.opt) options.unshift([]);
    const next: Part[][] = [];
    for (const a of out) for (const b of options) next.push([...a, ...b]);
    if (next.length > MAX_VARIANTS) throw new Unsupported('too many variants');
    out = next;
  }
  return out;
}

const ADDRESS_PATTERN = /^0x\[(?:0-9a-fA-F|0-9A-Fa-f|a-fA-F0-9|A-Fa-f0-9|0-9a-f|a-f0-9)\]\{40\}$/;
const DIGITS_PATTERN = /^(?:\\d\+|\[0-9\]\+|\\d\{\d+(?:,\d*)?\}|\[0-9\]\{\d+(?:,\d*)?\})$/;

function singular(w: string): string {
  if (/ies$/i.test(w)) return w.slice(0, -3) + 'y';
  if (/(?:ss|x|ch|sh)es$/i.test(w)) return w.slice(0, -2);
  if (/[^s]s$/i.test(w)) return w.slice(0, -1);
  return w;
}
const camel = (w: string) => w.toLowerCase().replace(/[-_]+([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

/** A readable parameter name from the path text before it and the pattern of the parameter after it. */
function guessName(prefix: string, pattern: string, next: string | undefined): string {
  if (ADDRESS_PATTERN.test(pattern)) return 'address';
  if (next !== undefined && ADDRESS_PATTERN.test(next)) return DIGITS_PATTERN.test(pattern) ? 'chainId' : 'chain';
  const word = prefix.match(/([A-Za-z][A-Za-z0-9_-]*)\/$/)?.[1];
  return word ? `${camel(singular(word))}Id` : 'param';
}

/** True when the source ends with an unescaped `$` (an even number of backslashes before it). */
function endsWithAnchor(src: string): boolean {
  if (!src.endsWith('$')) return false;
  let n = 0;
  for (let i = src.length - 2; i >= 0 && src[i] === '\\'; i--) n++;
  return n % 2 === 0;
}

/**
 * A route's regex as its author wrote it. The core stores feature routes wrapped in a namespace guard,
 * ^(?=\/api\/<feature>(?:\/|$))(?:<pattern>)$, which matches the same paths under that namespace; the guard is
 * dropped here so the pattern can become a path template. Core routes are returned as they are.
 */
export function routePattern(r: Route): RegExp {
  const m = r.path.source.match(/^\^\(\?=\\\/api\\\/[A-Za-z0-9_-]+\(\?:\\\/\|\$\)\)\(\?:([\s\S]*)\)\$$/);
  if (!m) return r.path;
  try {
    return new RegExp(`^${m[1]}$`, r.path.flags);
  } catch {
    return r.path;
  }
}

/**
 * The OpenAPI path templates an anchored route regex matches, or null when the regex is outside the supported
 * subset (then it is documented by its pattern only).
 */
export function routeTemplates(re: RegExp): PathTemplate[] | null {
  const src = re.source;
  if (!src.startsWith('^') || !endsWithAnchor(src) || re.flags.replace(/[suvd]/g, '')) return null;
  try {
    const caps = captureIndexes(src);
    const alts = parseAlts(src.slice(1, -1), 1, caps);
    if (alts.length !== 1) throw new Unsupported('top-level alternation');
    const variants = expandSeq(alts[0]);
    const out: PathTemplate[] = [];
    for (const parts of variants) {
      let path = '';
      const params: TemplateParam[] = [];
      const used = new Set<string>();
      parts.forEach((p, k) => {
        if ('lit' in p) {
          if (/[{}]/.test(p.lit)) throw new Unsupported('brace in a literal');
          path += p.lit;
          return;
        }
        const next = parts.slice(k + 1).find((x): x is { param: Param } => 'param' in x)?.param.pattern;
        let name = p.param.name ?? guessName(path, p.param.pattern, next);
        for (let n = 2; used.has(name); n++) name = `${name.replace(/\d+$/, '')}${n}`;
        used.add(name);
        path += `{${name}}`;
        params.push({ name, pattern: p.param.pattern, index: p.param.index });
      });
      if (!path.startsWith('/')) throw new Unsupported('path must start with /');
      out.push({ path, params });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  } catch (e) {
    if (e instanceof Unsupported) return null;
    throw e;
  }
}

/* ------------------------------------------------------------------ schema helpers */

type Schema = Record<string, unknown>;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str = (description?: string, extra: Schema = {}): Schema => ({ type: 'string', ...(description ? { description } : {}), ...extra });

/** The query limits POST /api/query enforces (the core's QUERY_LIMITS, read in platform.ts): the schema says the same. */
const QL = queryLimits();
const int = (description?: string, extra: Schema = {}): Schema => ({ type: 'integer', ...(description ? { description } : {}), ...extra });
const numS = (description?: string): Schema => ({ type: 'number', ...(description ? { description } : {}) });
const bool = (description?: string): Schema => ({ type: 'boolean', ...(description ? { description } : {}) });
const arr = (items: Schema, description?: string, extra: Schema = {}): Schema => ({ type: 'array', items, ...(description ? { description } : {}), ...extra });
const nullable = (s: Schema): Schema => (s.$ref ? { anyOf: [s, { type: 'null' }] } : { ...s, type: [s.type as string, 'null'] });
const obj = (properties: Record<string, Schema>, required: string[] = [], extra: Schema = {}): Schema => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  ...extra,
});
const map = (values: Schema, description?: string): Schema => ({ type: 'object', additionalProperties: values, ...(description ? { description } : {}) });

const ADDRESS = '^0x[0-9a-fA-F]{40}$';
const EXAMPLE_ADDRESS = '0x8301ae4fc9c624d1d396cbdaa1ed877821d7c511';

/** Component name for a job type's params schema: JobParams.ops.export for ops:export. */
const jobParamsName = (type: string) => `JobParams.${type.replace(/[^A-Za-z0-9._-]/g, '.')}`;

type FieldDoc = { type?: string; description?: string; example?: unknown; schema?: Schema };

/** The query fields a condition owns, with their documentation (registry.declaredFields when the core has it). */
function conditionFields(c: Condition): Record<string, FieldDoc> {
  const fn = (registry as unknown as { declaredFields?: (c: Condition) => Record<string, FieldDoc> }).declaredFields;
  try {
    if (typeof fn === 'function') return fn(c);
  } catch {
    /* fall back to the key */
  }
  return { [c.key]: {} };
}

const JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
/** A ConditionField `type` ("string", "string[]", "address"...) as JSON Schema, when it is one. */
function fieldType(t: unknown): Schema {
  if (typeof t !== 'string' || !t) return {};
  if (JSON_TYPES.has(t)) return { type: t };
  const m = t.match(/^(\w+)\[\]$/);
  if (m && JSON_TYPES.has(m[1])) return { type: 'array', items: { type: m[1] } };
  return { 'x-blast-type': t.slice(0, 60) };
}

function coreSchemas(): Record<string, Schema> {
  const enrichers = resultEnrichers();
  const conds = conditions();
  const condProps: Record<string, Schema> = {};
  for (const c of conds) {
    const owner = ownerOf(c);
    const who = owner === 'core' ? 'the core' : `the ${owner.slice('feature:'.length)} feature`;
    for (const [field, f] of Object.entries(conditionFields(c))) {
      const typed = fieldType(f.type);
      condProps[field] = {
        ...typed,
        ...(f.schema && typeof f.schema === 'object' ? f.schema : {}),
        description: `${f.description ?? (field === c.key ? c.label : `${c.label}: ${field}`)} (condition "${c.key}" from ${who}; ${c.seed ? 'can start a search on its own' : 'only narrows a search'})`,
        ...(f.example !== undefined ? { examples: [f.example] } : {}),
        'x-blast-condition': { key: c.key, owner, seeds: !!c.seed, filters: !!c.filter, filtersDeployments: !!(c as { filterDeployments?: unknown }).filterDeployments, ...(c.help ? { help: String(c.help).slice(0, 500) } : {}) },
      };
    }
  }
  const extrasProps: Record<string, Schema> = {};
  for (const e of enrichers) extrasProps[e.id] = { description: `Set by the ${e.id} result enricher (${ownerOf(e)})` };
  const jobTypes = jobs().map((j) => ({ type: j.type, describe: j.describe, paramsSchema: (j.paramsSchema ?? null) as Schema | null }));
  const typedJobs = jobTypes.filter((t): t is { type: string; describe: string; paramsSchema: Schema } => !!t.paramsSchema && typeof t.paramsSchema === 'object');

  return {
    ErrorResponse: obj(
      {
        error: str('What went wrong (secrets are redacted)'),
        ref: str('On a 5xx: the reference of the server log line with the details'),
      },
      ['error'],
      { description: 'Some errors add machine-readable fields next to error (for example partial: true on a 422 for a partial list).', additionalProperties: true },
    ),
    Health: obj({ ok: bool(), authRequired: bool('BLAST_API_TOKEN is set: /api/* needs a token') }, ['ok', 'authRequired']),
    LibraryCondition: obj(
      {
        lib: str('library package, e.g. @openzeppelin/contracts', { maxLength: QL.libraries.lib }),
        file: str('file inside the library, e.g. utils/Multicall.sol', { maxLength: QL.libraries.file }),
        version: str('version range, e.g. <4.9.4', { maxLength: QL.libraries.version }),
      },
      ['file'],
    ),
    Query: obj(
      {
        chains: {
          description: 'Chains to search (ids or names, or "all"); default [1]',
          oneOf: [arr({ type: ['integer', 'string'] }, undefined, { maxItems: 16 }), str()],
        },
        blocks: map({ oneOf: [int(undefined, { minimum: 0 }), { const: 'latest' }] }, 'Block per chain id: {"1": 17802130, "8453": "latest"}'),
        language: str('Source language', { enum: ['solidity', 'vyper'] }),
        compiler: str('Compiler version range, e.g. "0.2.15 || 0.2.16 || 0.3.0" or ">=0.8.0 <0.8.20"', { maxLength: QL.compiler }),
        features: arr(str(undefined, { maxLength: QL.features.length }), 'Code features every match must have, e.g. vy:nonreentrant-shared-key', { maxItems: QL.features.items }),
        inherits: arr(str(undefined, { maxLength: QL.inherits.length }), 'Contracts every match inherits; "A|B" means either', { maxItems: QL.inherits.items }),
        libraries: arr(ref('LibraryCondition'), 'Library files (and version ranges) every match includes', { maxItems: QL.libraries.items }),
        sourceRegex: str('Regex over the verified source (worker thread, time-boxed)', { maxLength: 300 }),
        nameRegex: str('Regex over contract names', { maxLength: 200 }),
        sameCodeAs: str('Everything running the same code as this address', { pattern: ADDRESS }),
        sameCodeChain: { type: ['integer', 'string'], description: 'Chain the sameCodeAs example lives on' },
        includeProxies: bool('Expand to proxies and clones of matches (default true)'),
        block: { description: 'Block to value at: a number on a single-chain query, or "latest"', oneOf: [int(undefined, { minimum: 0 }), { const: 'latest' }] },
        minUsd: numS('Leave out deployments holding less'),
        limit: int('Rows to return (default 500, at most 5000)', { minimum: 1, maximum: 5000 }),
        value: bool('Value the deployments (default true)'),
        tokenSelf: bool('Count a token contract\'s own total supply value'),
        label: str('Free-text label stored with the result', { maxLength: 120 }),
        ...condProps,
      },
      [],
      {
        description: 'A bug signature. Combine any core conditions with the fields of registered conditions (listed with x-blast-condition).',
        examples: [{ chains: [1], language: 'vyper', compiler: '0.2.15 || 0.2.16 || 0.3.0', features: ['vy:nonreentrant-shared-key'], block: 17802130 }],
      },
    ),
    Asset: obj({ symbol: str(), usd: numS(), source: str('valuation adapter that added it') }, ['symbol', 'usd']),
    ResultRow: obj(
      {
        rank: int(),
        chainId: int(),
        address: str(undefined, { pattern: ADDRESS }),
        name: nullable(str('Contract name (attacker-controlled text)')),
        language: nullable(str()),
        compilerVersion: nullable(str()),
        match: str('How the row matches', { enum: ['direct', 'clone', 'proxy', 'same-code', 'same-source'] }),
        role: str(undefined, { enum: ['deployment', 'implementation'] }),
        implementation: nullable(str()),
        proxyKind: nullable(str()),
        factory: nullable(str()),
        evidence: arr(str()),
        heldUsd: numS(),
        tokenUsd: numS(),
        totalUsd: numS(),
        topAssets: arr(ref('Asset')),
        securityContact: nullable(str('Declared security contact (attacker-controlled text)')),
        verified: bool(),
        extras: obj(extrasProps, [], { description: 'Per-row data from result enrichers, keyed by enricher id', additionalProperties: true }),
        valueIncomplete: str(
          "Set when the core's value of this row is incomplete this time: read (a balance or supply read got no answer: the value lacks it), price (no price source answered for its own supply: left out) or cap (its own-supply cap is unknown). Absent when the core value is complete. Not part of the commitment.",
          { enum: ['read', 'price', 'cap'] },
        ),
      },
      ['rank', 'chainId', 'address', 'match', 'role', 'evidence', 'heldUsd', 'tokenUsd', 'totalUsd', 'topAssets', 'verified', 'extras'],
    ),
    Commitment: obj(
      {
        id: str('First 16 hex characters of listHash', { pattern: '^[0-9a-f]{16}$' }),
        listHash: str(
          'sha256 of the canonical JSON of {version, query, chains, blocks, generatedAt, list, partial} (version 3; version 2 hashed the same without partial)',
          { pattern: '^[0-9a-f]{64}$' },
        ),
        version: int('Commitment format version (3 today)'),
      },
      ['id', 'listHash', 'version'],
    ),
    ChainCoverage: obj({ indexed: int(), verified: int(), byLanguage: map(int()) }),
    QueryResult: obj(
      {
        query: ref('Query'),
        chains: arr(int()),
        blocks: map({ type: ['integer', 'null'] }, 'Block each chain was valued at'),
        block: { type: ['integer', 'null'] },
        generatedAt: int('unix seconds'),
        tookMs: int(),
        counts: obj({ sourceMatches: int(), deployments: int(), withValue: int(), returned: int() }),
        byChain: map(obj({ sourceMatches: int(), deployments: int(), withValue: int(), totalUsd: numS(), distinctUsd: numS() })),
        totalUsd: numS(),
        distinctUsd: numS(
          "totalUsd without the value a row holds in another row's token (a gauge holding a listed pool's LP token): a lower bound on the double counting. Not part of the commitment.",
        ),
        settled: bool(
          'Every value is complete. False when a valuation adapter failed, timed out or skipped addresses, a price source did not answer for a contract\'s own supply, or a balance or supply read got no answer (see warnings): the same query run again values those parts again. Not part of the commitment.',
        ),
        unsettled: map(
          arr(str(undefined, { pattern: '^0x[0-9a-f]{40}$' })),
          "The returned rows whose value is incomplete, per chain id: the core's value (results[i].valueIncomplete) or a valuation adapter's part did not answer this time. Rows not listed are complete; {} when every value is. Not part of the commitment.",
        ),
        gaps: obj(
          {
            valued: int('Deployments valued (every chain, before minUsd and the row limit)'),
            core: int('How many of them have an incomplete core value (a read, an own-supply price or a cap)'),
            adapters: map(int(), 'Per valuation adapter id, how many of them it did not answer for (failed, timed out, skipped)'),
          },
          ['valued', 'core', 'adapters'],
          {
            description:
              'What was left incomplete over every deployment valued, part by part: all zero and {} when settled. Replays judge their settle runs by it (bounded adapters left out). Not part of the commitment.',
          },
        ),
        unavailable: map(
          map(str()),
          "Per chain id, the valuation adapters that cannot run on that chain at all, as configured (no route to their data there), with why: their gaps count in settled, unsettled and gaps like any adapter's, but never fill in on that chain. Any other adapter failure is of this run only. {} when none. Not part of the commitment.",
        ),
        commitment: nullable(ref('Commitment')),
        coverage: { allOf: [ref('ChainCoverage')], properties: { byChain: map(ref('ChainCoverage')) } },
        results: arr(ref('ResultRow')),
        warnings: arr(str()),
        partial: bool('The list may be missing matches (accepted with allowPartial; the reasons are in warnings). Part of the commitment.'),
      },
      ['query', 'chains', 'blocks', 'generatedAt', 'counts', 'totalUsd', 'commitment', 'results', 'warnings'],
    ),
    StoredCommitment: obj({ canonical: str('The canonical string; sha256(canonical) === result.commitment.listHash'), result: ref('QueryResult') }, ['canonical', 'result']),
    Job: obj(
      {
        id: str(undefined, { pattern: '^[0-9a-f]{16}$' }),
        type: str(),
        key: str(),
        params: { type: 'object' },
        status: str(undefined, { enum: ['queued', 'running', 'done', 'failed', 'cancelled'] }),
        progress: obj({ done: int(), total: { type: ['integer', 'null'] }, note: { type: ['string', 'null'] } }),
        log: arr(str(), 'Last 200 log lines (left out of listings)'),
        result: { description: 'What the job returned (JSON)' },
        error: nullable(str()),
        createdAt: int(),
        startedAt: { type: ['integer', 'null'] },
        finishedAt: { type: ['integer', 'null'] },
      },
      ['id', 'type', 'status', 'progress', 'createdAt'],
    ),
    JobType: obj({ type: str(), describe: str(), paramsSchema: { description: 'JSON Schema of the params (documentation), or null', anyOf: [{ type: 'object' }, { type: 'null' }] } }, [
      'type',
      'describe',
    ]),
    JobList: obj({ jobs: arr(ref('Job')), types: arr(ref('JobType')) }, ['jobs', 'types']),
    JobRequest: obj(
      {
        type: str(`Job type: ${jobTypes.map((t) => t.type).join(', ')}`, jobTypes.length ? { enum: jobTypes.map((t) => t.type) } : {}),
        params: typedJobs.length
          ? { description: 'Parameters of that job type (JobParams.<type> documents the ones that declare a schema)', anyOf: [...typedJobs.map((t) => ref(jobParamsName(t.type))), { type: 'object' }] }
          : { type: 'object', description: 'Parameters of that job type' },
      },
      ['type'],
      { examples: [{ type: 'fetch', params: { chainId: 1, limit: 100 } }] },
    ),
    ...Object.fromEntries(typedJobs.map((t) => [jobParamsName(t.type), { ...t.paramsSchema, description: `${t.describe} (params of the ${t.type} job)` }])),
    QueryRequest: {
      allOf: [ref('Query')],
      properties: { allowPartial: bool('Accept a list that may be missing matches (a condition could not check every candidate) instead of a 422') },
      description: 'POST /api/query body: a Query plus request options (options are not part of the committed query)',
    },
    JobAccepted: obj({ job: ref('Job'), deduped: bool('An identical queued or running job was returned instead') }, ['job', 'deduped']),
    Chain: obj(
      {
        id: int(),
        key: str(),
        name: str(),
        short: str(),
        aliases: arr(str()),
        explorer: str(undefined, { format: 'uri' }),
        nativeSymbol: str(),
        etherscan: str(undefined, { enum: ['ok', 'plan', 'error'] }),
        discovery: str("The registry's word on the chain's keyless public Blockscout instance", { enum: ['ok', 'blocked', 'error'] }),
        blockscout: obj(
          {
            available: bool('Discovery (the ingest job: background priority) has a route to the chain right now (see confirmed)'),
            confirmed: bool(
              "False while that route is the PRO API on a chain Blockscout's free plan lacks (Base, Polygon PoS) and PRO has not answered for it since the server started: a key on the free plan is refused there",
            ),
            via: { type: ['string', 'null'], enum: ['public', 'pro', null], description: 'The public instance, or the PRO API (api.blockscout.com, with the API key)' },
            host: nullable(str()),
            kind: {
              type: ['string', 'null'],
              enum: ['plan', 'key', 'challenge', 'rate', 'credits', 'http', 'network', 'timeout', 'aborted', null],
              description: 'Why it cannot, when unavailable (plan: the key plan lacks the chain; credits: below the background reserve)',
            },
            reason: nullable(str('The reason in words')),
            note: nullable(str('A caveat while available')),
          },
          ['available'],
          { description: 'How the Blockscout client routes discovery for this chain right now, from its configuration and what it learned (no network)' },
        ),
        sourcify: obj(
          {
            supported: bool('Sourcify serves the chain (the registry)'),
            enabled: bool('Sourcify is on in this server (BLAST_SOURCIFY)'),
            blocked: nullable(str('Why a newest listing page would be refused right now (the daily listing budget, the breaker), or null')),
            newestMark: nullable(str('The highest matchId a finished newest walk covered')),
            resumeAfter: nullable(str('Where an unfinished newest walk continues')),
            backfill: nullable(str("The lowest matchId backfill reached, or 'done'")),
            pending: int('Contracts waiting for a Sourcify check'),
          },
          [],
          { description: "The keyless Sourcify listing's state for this chain (discover sourcify: every language, no key)", additionalProperties: true },
        ),
        discoveryProgress: map(str()),
        indexed: int(),
        verified: int(),
        byLanguage: map(int()),
        queued: int(),
        byStatus: map(int(), 'Indexed contracts per status (fetched, unverified, clone, queued, ...)'),
        proxies: int('Indexed proxies and clones (an implementation is known)'),
      },
      ['id', 'key', 'name'],
    ),
    Stats: obj(
      {
        chainId: int(),
        indexed: int(),
        verified: int(),
        byLanguage: map(int()),
        byStatus: map(int()),
        proxies: int(),
        factoriesScanned: int(),
        lastFetchedAt: { type: ['integer', 'null'] },
        discovery: map(str()),
        replays: arr({ type: 'object' }),
        byChain: map(obj({ name: str(), indexed: int(), verified: int(), byLanguage: map(int()), queued: int(), byStatus: map(int()), proxies: int(), discovery: map(str()) })),
      },
      ['chainId', 'indexed', 'verified', 'byChain'],
      { description: 'Index coverage: top level is Ethereum, byChain covers every chain' },
    ),
    Contract: obj(
      {
        chainId: int(),
        chain_id: int(),
        address: str(undefined, { pattern: ADDRESS }),
        status: str(),
        verified: { type: ['integer', 'null'] },
        name: nullable(str('attacker-controlled text')),
        language: nullable(str()),
        compiler_version: nullable(str()),
        compiler_raw: nullable(str()),
        code_hash: nullable(str()),
        code_size: { type: ['integer', 'null'] },
        proxy_kind: nullable(str()),
        implementation: nullable(str()),
        sources_hash: nullable(str()),
        security_contact: nullable(str('attacker-controlled text')),
        explorerUrl: str(undefined, { format: 'uri' }),
        features: arr(str()),
        files: arr(obj({ path: str(), hash: str(), lib: nullable(str()), lib_file: nullable(str()), lib_version: nullable(str()) })),
        clones: int(),
        sameSource: int(),
        factory: { anyOf: [obj({ factory: str(), block: { type: ['integer', 'null'] } }), { type: 'null' }] },
        children: int(),
        fetched: bool('The contract was fetched (its code and source state is known)'),
        implementationName: nullable(str('Name of the implementation it runs (attacker-controlled text)')),
        valuation: { description: 'Its newest stored valuation (valuation adapters merged in), or null', anyOf: [ref('StoredValuation'), { type: 'null' }] },
        valuationAt: { description: 'With ?block=N: its stored valuation at that block, or null', anyOf: [ref('StoredValuation'), { type: 'null' }] },
      },
      ['chainId', 'address'],
      { description: 'What the index knows about one contract (the contracts row plus links)', additionalProperties: true },
    ),
    StoredValuation: obj({
      block: int(),
      held_usd: numS(),
      token_usd: numS(),
      total_usd: numS('Value at risk: max(held_usd, token_usd)'),
      assets: arr({ type: 'object' }),
      computed_at: int(),
      rules: int('The value rules it was computed under'),
      price_sources: { ...nullable(arr(str())), description: 'The price sources registered when it was computed (null: not recorded)' },
      current: bool('Computed under the current rules with every price source registered now'),
    }),
    IndexRequest: obj(
      { address: str(undefined, { pattern: ADDRESS }), addresses: arr(str(undefined, { pattern: ADDRESS }), undefined, { maxItems: 25 }), chainId: { type: ['integer', 'string'] } },
      [],
      { examples: [{ address: EXAMPLE_ADDRESS, chainId: 1 }] },
    ),
    IndexResult: obj({ chainId: int(), indexed: arr(nullable(ref('Contract'))) }, ['chainId', 'indexed']),
    Preset: obj({ id: str(), title: str(), date: str(), summary: str(), query: ref('Query') }, ['id', 'query'], { additionalProperties: true }),
    FeaturesListing: obj({
      features: arr(
        obj({
          name: str(),
          ok: bool(),
          error: str('Why it failed to load or was disabled'),
          ms: int(),
          registered: map(int(), 'What it registered, by kind'),
          dependsOn: arr(str(), 'Features it declared in manifest.json (loaded first)'),
        }),
      ),
      conditions: arr(
        obj({
          key: str(),
          label: str(),
          owner: str(),
          seeds: bool(),
          filters: bool(),
          filtersDeployments: bool('Narrows the expanded deployments (filterDeployments) rather than the matched code'),
          help: nullable(str()),
          fields: map({ type: 'object', description: 'ConditionField: {type, description, example, schema}' }, 'Query fields the condition owns'),
        }),
      ),
      valuationAdapters: arr(
        obj({
          id: str(),
          owner: str(),
          bounded: bool('Present (true) for an adapter bounded by design: it looks at a limited number of addresses per call, and replays do not wait for it'),
        }),
      ),
      resultEnrichers: arr(obj({ id: str(), owner: str() })),
      codeFeatures: arr(obj({ id: str(), label: str() }), 'The code feature ids the source analyzer records (query field features), with labels'),
      jobTypes: arr(ref('JobType')),
      services: arr(
        obj({
          id: str(),
          kind: str(undefined, { enum: ['service', 'schedule'] }),
          owner: str(),
          describe: nullable(str()),
          running: bool(),
          error: nullable(str()),
          everyMs: int('schedules only'),
          job: str('schedules only: the job type it submits'),
          lastSubmitted: { type: ['integer', 'null'], description: 'schedules only' },
        }),
        'Registered services and schedules (running in the server only)',
      ),
      routes: arr(ref('RouteInfo'), 'Every registered route with its documentation metadata'),
      webModules: arr(str()),
    }),
    RouteInfo: obj(
      {
        method: str(undefined, { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }),
        path: str('The route regex source as stored (feature routes are wrapped in their namespace guard)'),
        owner: str('core or feature:<name>'),
        write: bool(),
        public: bool(),
        rateLimit: { type: ['integer', 'null'] },
        describe: nullable(str()),
        summary: nullable(str()),
        params: { description: 'JSON Schema of the capture groups, or null' },
        query: { description: 'JSON Schema of the query string, or null' },
        body: { description: 'JSON Schema of the request body, or null' },
        response: { description: 'JSON Schema of a successful response, or null' },
      },
      ['method', 'path', 'owner', 'write', 'public'],
    ),
    WebModules: obj({ modules: arr(str(undefined, { pattern: '^/features/[A-Za-z0-9][A-Za-z0-9._-]*\\.js$' })) }, ['modules']),
    ExportRequest: obj(
      {
        format: str('File format (default jsonl)', { enum: [...EXPORT_FORMATS] }),
        chains: arr({ type: ['integer', 'string'] }, 'Chains to export (default: every chain)', { maxItems: 16 }),
        tables: arr(str(undefined, { enum: [...EXPORT_TABLES] }), `Tables to export (default: ${DEFAULT_TABLES.join(', ')}; valuations only when named: ${OPT_IN.valuations})`, {
          maxItems: EXPORT_TABLES.length,
        }),
        includeManual: bool(`Also export ${OPT_IN['manual-addresses']}`),
      },
      [],
      { examples: [{ format: 'csv', chains: [1] }] },
    ),
    ExportFile: obj({ file: str(), bytes: int(), sha256: str(undefined, { pattern: '^[0-9a-f]{64}$' }) }, ['file', 'bytes', 'sha256']),
    ExportSummary: obj(
      {
        id: str(undefined, { pattern: '^\\d{8}T\\d{6}Z-[0-9a-f]{8}$' }),
        generatedAt: str(undefined, { format: 'date-time' }),
        format: str(undefined, { enum: [...EXPORT_FORMATS] }),
        schemaVersion: int(),
        version: str('blast-radius version that wrote it'),
        consistent: bool('Every file was read from one database snapshot'),
        chains: arr(obj({ chainId: int(), name: nullable(str()), rows: map(int()) })),
        filter: obj({ chains: { oneOf: [arr(int()), { const: 'all' }] }, tables: arr(str()), includeManual: bool() }),
        sensitive: arr(str(undefined, { enum: ['valuations', 'manual-addresses', 'unknown'] }), 'Query-derived parts it holds (unknown: written before schema 2)'),
        publishable: bool('Holds no query-derived data: BLAST_OPS_PUBLIC_EXPORTS=1 serves it without a token'),
        tables: arr({ allOf: [ref('ExportFile')], properties: { table: str(), rows: int() } }),
        files: arr(ref('ExportFile')),
        totalBytes: int(),
      },
      ['id', 'generatedAt', 'format', 'tables', 'files', 'totalBytes'],
    ),
    ExportList: obj(
      {
        exports: arr(ref('ExportSummary'), 'Newest first (anonymous visitors of a public instance: only publishable ones)'),
        jobs: arr(ref('Job'), 'Recent ops:export jobs (none for anonymous visitors)'),
        formats: arr(str()),
        tables: arr(obj({ name: str(), description: str(), default: bool('Exported when no tables are named') })),
        defaultTables: arr(str()),
        optIn: map(str(), 'The query-derived parts that are exported only when asked for, and why'),
        license: obj({ spdx: str(), name: str(), url: str() }),
        publicDownloads: bool('BLAST_OPS_PUBLIC_EXPORTS=1: listing and downloads of publishable exports need no token'),
        viewer: obj({ anonymous: bool('No token on a server that needs one'), canStart: bool('May start and delete exports') }),
      },
      ['exports', 'jobs'],
    ),
    DoctorCheck: obj(
      {
        id: str(),
        label: str(),
        status: str(undefined, { enum: ['ok', 'warn', 'fail', 'skip'] }),
        detail: str(),
        ms: int(),
        data: { type: 'object', description: 'Counts and measurements (never secret values)' },
      },
      ['id', 'label', 'status', 'detail'],
    ),
    DoctorReport: obj(
      {
        ok: bool('No check failed'),
        generatedAt: str(undefined, { format: 'date-time' }),
        counts: obj({ ok: int(), warn: int(), fail: int(), skip: int() }),
        checks: arr(ref('DoctorCheck')),
      },
      ['ok', 'counts', 'checks'],
    ),
  };
}

/* ------------------------------------------------------------------ per-route documentation */

type Doc = {
  summary?: string;
  description?: string;
  query?: { name: string; schema: Schema; required?: boolean; description?: string }[];
  body?: Schema;
  bodyRequired?: boolean;
  ok?: number;
  response?: Schema;
  responseType?: string;
  responses?: Record<string, { description: string; schema?: Schema; type?: string; headers?: Record<string, unknown> }>;
};

const json = (s: Schema) => ({ 'application/json': { schema: s } });

/** Hand-written docs for the core endpoints and this feature's own, keyed by "METHOD /template". */
function knownDocs(): Record<string, Doc> {
  const contractBlock = { name: 'block', schema: str(undefined, { pattern: '^(?:\\d+|latest)$' }), description: 'Also return valuationAt: the stored value at this block' };
  const file: Doc = {
    query: [{ name: 'path', schema: str(), required: true, description: 'Source file path, as listed in the contract\'s files' }],
    response: str('The file content'),
    responseType: 'text/plain; charset=utf-8',
  };
  return {
    'GET /api/health': { response: ref('Health') },
    'GET /api/stats': { response: ref('Stats') },
    'GET /api/chains': { response: arr(ref('Chain')) },
    'GET /api/presets': { response: arr(ref('Preset')) },
    'POST /api/query': {
      body: ref('QueryRequest'),
      bodyRequired: true,
      response: ref('QueryResult'),
      description: 'Not a write route: it needs the API token, never the admin token.',
      responses: {
        '404': {
          description: 'The sameCodeAs example has no fetched code or source on the chains it was looked for on: index it (POST /api/index) and run the query again',
          schema: {
            allOf: [ref('ErrorResponse')],
            properties: {
              unfetched: { const: true },
              address: str(undefined, { pattern: ADDRESS }),
              chains: arr(int(), 'The chains it was looked for on'),
              states: map(str(), 'Status of each row that exists, by chain id'),
            },
          },
        },
        '422': {
          description: 'The list may be missing matches and allowPartial was not set (or a cost limit was hit); nothing was committed',
          schema: { allOf: [ref('ErrorResponse')], properties: { partial: { const: true }, reasons: arr(str(), 'Why the list may be partial') } },
        },
      },
    },
    'POST /api/index': { body: ref('IndexRequest'), bodyRequired: true, response: ref('IndexResult'), description: 'Spends Etherscan calls (about one per address).' },
    'GET /api/contract/{address}': { query: [contractBlock], response: ref('Contract'), description: 'Ethereum (the chain-less legacy form).' },
    'GET /api/contract/{chain}/{address}': { query: [contractBlock], response: ref('Contract') },
    'GET /api/contract/{address}/file': file,
    'GET /api/contract/{chain}/{address}/file': file,
    'GET /api/commitments/{commitmentId}': { response: ref('StoredCommitment') },
    'GET /api/commitments/{commitmentId}.json': { response: ref('StoredCommitment'), description: 'Download (Content-Disposition: attachment).' },
    'GET /api/commitments/{commitmentId}.csv': { response: str('CSV of the ranked list, with a trailing # list_hash line'), responseType: 'text/csv; charset=utf-8' },
    'GET /api/replays': { response: arr({ type: 'object' }) },
    'GET /api/replays/{replayId}': { response: { type: 'object', description: 'Replay report' } },
    'GET /api/web-modules': { response: ref('WebModules') },
    'GET /api/features': { response: ref('FeaturesListing') },
    'GET /api/jobs': {
      query: [
        { name: 'limit', schema: int(undefined, { minimum: 1, maximum: 500 }), description: 'How many (default 50)' },
        { name: 'status', schema: str(undefined, { enum: ['queued', 'running', 'done', 'failed', 'cancelled'] }) },
        { name: 'type', schema: str(), description: 'Job type' },
      ],
      response: ref('JobList'),
    },
    'POST /api/jobs': {
      body: ref('JobRequest'),
      bodyRequired: true,
      ok: 202,
      response: ref('JobAccepted'),
      responses: { '200': { description: 'An identical job was already queued or running: that job', schema: ref('JobAccepted') } },
    },
    'GET /api/jobs/{jobId}': { response: ref('Job') },
    'POST /api/jobs/{jobId}/cancel': {
      response: obj({ job: ref('Job') }, ['job']),
      responses: { '409': { description: 'The job runs in another server process', schema: ref('ErrorResponse') } },
    },
    'GET /login': {
      responseType: 'text/html; charset=utf-8',
      response: str('The sign-in form'),
      responses: { '302': { description: 'The server needs no token: redirect to /' }, '303': { description: 'A token was put in the URL: it is refused and dropped' } },
      description: 'Tokens are posted, never sent in a URL.',
    },
    'POST /login': {
      body: obj({ token: str('The API or admin token') }, ['token']),
      bodyRequired: true,
      response: obj({ ok: bool(), admin: bool('The session may call write routes') }),
      responses: {
        '303': { description: 'Form post accepted: sets the HttpOnly session cookie and redirects to /' },
        '401': { description: 'Wrong or missing token', schema: ref('ErrorResponse') },
      },
      description: 'Send the token as a form field (application/x-www-form-urlencoded) or as JSON {"token"}. Failed attempts are counted per client.',
    },
    'GET /logout': { responses: { '302': { description: 'Revokes the session, clears the cookie and redirects to /' } } },
    // this feature
    'GET /api/ops/openapi.json': { response: { type: 'object', description: 'This OpenAPI 3.1 document' } },
    'GET /api/ops/exports': { response: ref('ExportList') },
    'POST /api/ops/exports': {
      body: ref('ExportRequest'),
      ok: 202,
      response: ref('JobAccepted'),
      responses: { '200': { description: 'The same export is already queued or running: that job', schema: ref('JobAccepted') } },
      description:
        'Starts an ops:export job. Poll GET /api/jobs/{jobId}; the export appears in GET /api/ops/exports when it is complete. Without tables, the default set is exported (no valuations); valuations and addresses added by hand are opt-in, and an export holding them is never served without a token.',
    },
    'GET /api/ops/exports/{exportId}': { response: ref('ExportSummary') },
    'DELETE /api/ops/exports/{exportId}': { response: obj({ deleted: str() }, ['deleted']) },
    'GET /api/ops/exports/{exportId}/{file}': {
      response: { type: 'string', contentEncoding: 'binary', description: 'The file (Content-Disposition: attachment)' },
      responseType: 'application/gzip',
      description:
        'Data files are application/gzip; manifest.json is JSON; README.md is Markdown; LICENSE and SHA256SUMS are plain text. With BLAST_OPS_PUBLIC_EXPORTS=1 the route needs no token, except for exports that hold query-derived data (404 without one).',
    },
    'GET /api/ops/doctor': {
      query: [{ name: 'etherscan', schema: str(undefined, { enum: ['1'] }), description: 'Also check the Etherscan key (spends one call)' }],
      response: ref('DoctorReport'),
    },
  };
}

/** Example values for path parameters (used only when they match the parameter's pattern). */
const EXAMPLES: Record<string, string> = {
  address: EXAMPLE_ADDRESS,
  chainId: '1',
  chain: 'ethereum',
  jobId: '0123456789abcdef',
  commitmentId: '0123456789abcdef',
  replayId: 'vyper-2023',
};

/* ------------------------------------------------------------------ the document */

export type OpenApiOptions = {
  /** The answering server's auth settings (x-blast-server); left out when generated by the CLI. */
  server?: { authRequired: boolean; adminRequired: boolean };
};

/** Route metadata the registry may carry (summary, public, params/query/body/response JSON Schemas). */
type RouteMeta = Route & {
  public?: boolean;
  summary?: string;
  params?: Schema;
  query?: Schema;
  body?: Schema;
  response?: Schema;
};

const isObj = (v: unknown): v is Schema => !!v && typeof v === 'object' && !Array.isArray(v);

/** The JSON Schema of capture group `index` from a route's params schema (an array schema, one item per group). */
function paramSchema(meta: unknown, index: number): Schema | null {
  if (!isObj(meta) || index < 0) return null;
  const items = Array.isArray(meta.prefixItems) ? meta.prefixItems : Array.isArray(meta.items) ? meta.items : null;
  const s = items?.[index];
  return isObj(s) ? s : null;
}

const tagOf = (r: Route) => {
  const o = ownerOf(r);
  return o === 'core' ? 'core' : o.startsWith('feature:') ? o.slice('feature:'.length) : o;
};

/** Mirrors the core auth middleware: a route is a write when it says so, else when its method is not GET. */
export function isWrite(r: Route): boolean {
  return r.write ?? r.method !== 'GET';
}

/** Token-free routes: only those the registry marks public (GET /api/health, /login, /logout, public feature GETs). */
export function isPublic(r: Route): boolean {
  return (r as RouteMeta).public === true;
}

function operationId(method: string, path: string, used: Set<string>): string {
  const words = path
    .replace(/\{([^}]+)\}/g, 'by-$1')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1)));
  let id = method.toLowerCase() + words.map((w) => w[0].toUpperCase() + w.slice(1)).join('');
  for (let n = 2; used.has(id); n++) id = `${id.replace(/_\d+$/, '')}_${n}`;
  used.add(id);
  return id;
}

const ERR = (description: string) => ({ description, content: json(ref('ErrorResponse')) });

/** The OpenAPI 3.1 document for every route registered right now. */
export function buildOpenApi(opts: OpenApiOptions = {}): Record<string, unknown> {
  const schemas = coreSchemas();
  const docs = knownDocs();
  const paths: Record<string, Record<string, unknown>> = {};
  const normalized = new Map<string, string>();
  const unmapped: Record<string, unknown>[] = [];
  const opIds = new Set<string>();
  const tags = new Map<string, string>();

  for (const r of routes() as RouteMeta[]) {
    const tag = tagOf(r);
    if (!tags.has(tag)) {
      const f = featureStates().find((x) => x.name === tag);
      tags.set(tag, tag === 'core' ? 'Core endpoints: index, query, commitments, jobs, sign-in' : `Routes of the ${tag} feature${f && !f.ok ? ' (failed to load)' : ''}`);
    }
    const pattern = routePattern(r);
    const templates = routeTemplates(pattern);
    const write = isWrite(r);
    const common = {
      'x-blast-pattern': pattern.source,
      'x-blast-owner': ownerOf(r),
      'x-blast-write': write,
      ...(r.rateLimit ? { 'x-blast-rate-limit': { requests: r.rateLimit, per: 'minute', scope: 'client IP' } } : {}),
    };
    if (!templates) {
      unmapped.push({ method: r.method, pattern: pattern.source, summary: r.summary ?? r.describe ?? null, tags: [tag], ...common });
      continue;
    }
    for (const t of templates) {
      const key = t.path.replace(/\{[^}]+\}/g, '{}');
      const existing = normalized.get(key);
      let pathKey = t.path;
      let params = t.params;
      if (existing && existing !== t.path) {
        // Same shape as a path we already have, other parameter names: reuse that path's names, in order.
        const names = [...existing.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
        params = t.params.map((p, i) => ({ ...p, name: names[i] ?? p.name }));
        pathKey = existing;
      }
      normalized.set(key, pathKey);
      const item = (paths[pathKey] ??= {});
      const method = r.method.toLowerCase();
      if (item[method]) {
        unmapped.push({ method: r.method, pattern: pattern.source, summary: r.summary ?? r.describe ?? null, tags: [tag], note: `same template as another ${r.method} route: ${pathKey}`, ...common });
        continue;
      }
      const doc: Doc = docs[`${r.method} ${t.path}`] ?? {};
      const pub = isPublic(r);
      const parameters: Record<string, unknown>[] = params.map((p) => {
        const meta = paramSchema(r.params, p.index);
        const { description, example: metaExample, examples, ...rest } = meta ?? {};
        const candidates = [metaExample, Array.isArray(examples) ? examples[0] : undefined, EXAMPLES[p.name]];
        let example: string | undefined;
        for (const ex of candidates) {
          if (typeof ex !== 'string' && typeof ex !== 'number') continue;
          try {
            if (new RegExp(`^(?:${p.pattern})$`, pattern.flags.replace(/d/g, '')).test(String(ex))) {
              example = String(ex);
              break;
            }
          } catch {
            break;
          }
        }
        return {
          name: p.name,
          in: 'path',
          required: true,
          ...(typeof description === 'string' ? { description } : {}),
          // The capture group is what the server matches, so its pattern wins over any documented one.
          schema: { ...rest, type: 'string', pattern: `^(?:${p.pattern})$` },
          ...(example !== undefined ? { example } : {}),
        };
      });
      for (const q of doc.query ?? []) parameters.push({ name: q.name, in: 'query', required: !!q.required, schema: q.schema, ...(q.description ? { description: q.description } : {}) });
      const metaQuery = r.query;
      if (isObj(metaQuery) && isObj(metaQuery.properties)) {
        const required = Array.isArray(metaQuery.required) ? metaQuery.required : [];
        for (const [name, s] of Object.entries(metaQuery.properties)) {
          if (parameters.some((p) => p.name === name && p.in === 'query') || !isObj(s)) continue;
          const { description, ...rest } = s;
          parameters.push({ name, in: 'query', required: required.includes(name), schema: rest, ...(typeof description === 'string' ? { description } : {}) });
        }
      }

      const ok = String(doc.ok ?? 200);
      // the headers a route adds to its answer, from its response schema's 'x-headers' ({name: {description, enum?}}):
      // OpenAPI Header Objects on that answer, and not part of the body's schema
      const { 'x-headers': xHeaders, ...ownResponse } = isObj(r.response) ? r.response : {};
      const declaredHeaders = Object.fromEntries(
        Object.entries(isObj(xHeaders) ? xHeaders : {})
          .filter((e): e is [string, Schema] => /^[A-Za-z0-9-]{1,64}$/.test(e[0]) && isObj(e[1]))
          .map(([name, h]) => [name, { ...(typeof h.description === 'string' ? { description: h.description } : {}), schema: { type: 'string', ...(Array.isArray(h.enum) ? { enum: h.enum } : {}) } }]),
      );
      const responseSchema = doc.response ?? (isObj(r.response) ? ownResponse : undefined);
      // a route that answers other than JSON says so in its own response schema (JSON Schema's contentMediaType)
      const declaredType = isObj(r.response) && typeof r.response.contentMediaType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(r.response.contentMediaType) ? r.response.contentMediaType : undefined;
      const responses: Record<string, unknown> = {};
      if (responseSchema || !doc.responses)
        responses[ok] = {
          description: 'OK',
          content: { [doc.responseType ?? declaredType ?? 'application/json']: { schema: responseSchema ?? {} } },
          ...(Object.keys(declaredHeaders).length ? { headers: declaredHeaders } : {}),
        };
      for (const [code, x] of Object.entries(doc.responses ?? {}))
        responses[code] = { description: x.description, ...(x.schema ? { content: { [x.type ?? 'application/json']: { schema: x.schema } } } : {}), ...(x.headers ? { headers: x.headers } : {}) };
      const hasBody = r.method === 'POST' || r.method === 'PUT' || r.method === 'PATCH';
      if (params.length || doc.query?.length || hasBody) responses['400'] ??= ERR('Bad request (bad parameter, unknown chain, invalid body)');
      if (!pub) responses['401'] = ERR('A token is needed (only when the server sets BLAST_API_TOKEN, or the admin token for write routes)');
      if (write) responses['403'] = ERR('Not the admin token, or a cross-site / cookie request that is not same-origin');
      if (params.length) responses['404'] ??= ERR('Not found');
      if (r.rateLimit)
        responses['429'] = { ...ERR(`More than ${r.rateLimit} requests per minute from this client`), headers: { 'Retry-After': { description: 'Seconds to wait', schema: int() } } };
      responses.default = ERR('Server error (secrets are redacted)');

      const descParts = [
        doc.description,
        write ? 'Write route: needs the admin token when the server sets BLAST_ADMIN_TOKEN.' : undefined,
        r.rateLimit ? `Rate limit: ${r.rateLimit} requests per minute per client IP.` : undefined,
      ].filter(Boolean);
      const body = doc.body ?? (isObj(r.body) ? r.body : undefined);
      paths[pathKey][method] = {
        operationId: operationId(r.method, pathKey, opIds),
        summary: r.summary ?? r.describe ?? `${r.method} ${pathKey}`,
        ...(r.summary && r.describe && r.describe !== r.summary ? { 'x-blast-describe': r.describe } : {}),
        ...(descParts.length ? { description: descParts.join(' ') } : {}),
        tags: [tag],
        ...(parameters.length ? { parameters } : {}),
        ...(hasBody
          ? {
              requestBody: {
                required: !!doc.bodyRequired,
                description: 'JSON (Content-Type: application/json), at most 256 KB',
                content: json(body ?? { type: 'object' }),
              },
            }
          : {}),
        responses,
        security: pub ? [] : write ? [{ adminBearerAuth: [] }, { cookieAuth: [] }] : [{ bearerAuth: [] }, { cookieAuth: [] }],
        ...common,
      };
    }
  }

  const sortedPaths = Object.fromEntries(Object.entries(paths).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const features = featureStates().map((f) => ({ name: f.name, ok: f.ok }));
  return {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://spec.openapis.org/oas/3.1/dialect/base',
    info: {
      title: 'Blast Radius API',
      version: packageVersion(),
      summary: 'Who else runs this vulnerable code? Every deployment of a bug signature, ranked by value at risk.',
      description:
        'Generated from the routes registered in this server (core and features). Path parameters carry the exact patterns the server matches. ' +
        'Requests with a body must send Content-Type: application/json. Contract names, sources and contacts in responses are attacker-controlled text.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    servers: [{ url: '/', description: 'This server' }],
    tags: [...tags.entries()].sort(([a], [b]) => (a === 'core' ? -1 : b === 'core' ? 1 : a < b ? -1 : 1)).map(([name, description]) => ({ name, description })),
    paths: sortedPaths,
    components: {
      schemas,
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'BLAST_API_TOKEN as Authorization: Bearer <token>. Needed by every route not marked public when the server sets BLAST_API_TOKEN.',
        },
        adminBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'BLAST_ADMIN_TOKEN as Authorization: Bearer <token>. Write routes need it when the server sets BLAST_ADMIN_TOKEN (otherwise the API token, if any).',
        },
        cookieAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: 'blast_session',
          description: 'Session cookie set by POST /login (HttpOnly, SameSite=Strict; a random id, revoked by GET /logout). State-changing requests with it must come from the same origin.',
        },
      },
    },
    ...(unmapped.length ? { 'x-blast-unmapped-routes': unmapped } : {}),
    ...(opts.server ? { 'x-blast-server': { authRequired: opts.server.authRequired, adminRequired: opts.server.adminRequired } } : {}),
    'x-blast-features': features,
  };
}

/* ------------------------------------------------------------------ structural validation */

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/**
 * Structural checks of an OpenAPI 3.1 document (no external validator): required top-level fields, path keys,
 * operations, unique operationIds, path parameters matching the templates, response objects, security requirements
 * naming declared schemes, declared tags, and every $ref resolving inside the document. Returns the problems found.
 */
export function validateOpenApi(doc: any): string[] {
  const errs: string[] = [];
  const err = (m: string) => errs.push(m);
  if (!doc || typeof doc !== 'object') return ['document is not an object'];
  if (typeof doc.openapi !== 'string' || !/^3\.1\.\d+$/.test(doc.openapi)) err('openapi must be "3.1.x"');
  if (typeof doc.info?.title !== 'string' || !doc.info.title) err('info.title is required');
  if (typeof doc.info?.version !== 'string' || !doc.info.version) err('info.version is required');
  if (doc.info?.license && typeof doc.info.license.name !== 'string') err('info.license.name is required');
  if (doc.info?.license?.identifier && doc.info.license.url) err('info.license: identifier and url are mutually exclusive');
  if (!doc.paths && !doc.components && !doc.webhooks) err('one of paths, components, webhooks is required');
  for (const s of doc.servers ?? []) if (typeof s?.url !== 'string') err('servers[].url must be a string');

  const schemes = doc.components?.securitySchemes ?? {};
  for (const [name, s] of Object.entries<any>(schemes)) {
    if (!['apiKey', 'http', 'mutualTLS', 'oauth2', 'openIdConnect'].includes(s?.type)) err(`securitySchemes.${name}: bad type`);
    if (s?.type === 'http' && typeof s.scheme !== 'string') err(`securitySchemes.${name}: http needs scheme`);
    if (s?.type === 'apiKey' && (typeof s.name !== 'string' || !['query', 'header', 'cookie'].includes(s.in))) err(`securitySchemes.${name}: apiKey needs name and in`);
  }
  for (const name of Object.keys(doc.components?.schemas ?? {})) if (!/^[a-zA-Z0-9.\-_]+$/.test(name)) err(`components.schemas key ${name} is not allowed`);
  const tagNames = new Set((doc.tags ?? []).map((t: any) => t?.name));
  if (tagNames.size !== (doc.tags ?? []).length) err('tags must have unique names');

  const checkSecurity = (where: string, sec: unknown) => {
    if (sec === undefined) return;
    if (!Array.isArray(sec)) return err(`${where}: security must be an array`);
    for (const req of sec) for (const name of Object.keys(req ?? {})) if (!schemes[name]) err(`${where}: security names undeclared scheme ${name}`);
  };
  checkSecurity('root', doc.security);

  const ids = new Set<string>();
  const shapes = new Map<string, string>();
  for (const [p, item] of Object.entries<any>(doc.paths ?? {})) {
    if (!p.startsWith('/')) err(`path ${p} must start with /`);
    const shape = p.replace(/\{[^}]*\}/g, '{}');
    if (shapes.has(shape)) err(`paths ${p} and ${shapes.get(shape)} are identical templates`);
    shapes.set(shape, p);
    const names = [...p.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
    if (names.some((n) => !n)) err(`path ${p}: empty template expression`);
    if (new Set(names).size !== names.length) err(`path ${p}: repeated template name`);
    if (/[{}]/.test(p.replace(/\{[^{}]+\}/g, ''))) err(`path ${p}: unbalanced braces`);
    for (const [k, op] of Object.entries<any>(item ?? {})) {
      if (['summary', 'description', 'servers', 'parameters', '$ref'].includes(k) || k.startsWith('x-')) continue;
      if (!METHODS.includes(k)) {
        err(`path ${p}: unknown field ${k}`);
        continue;
      }
      const where = `${k.toUpperCase()} ${p}`;
      if (op.operationId !== undefined) {
        if (typeof op.operationId !== 'string') err(`${where}: operationId must be a string`);
        else if (ids.has(op.operationId)) err(`${where}: duplicate operationId ${op.operationId}`);
        else ids.add(op.operationId);
      }
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])];
      const seen = new Set<string>();
      for (const prm of params) {
        if (prm?.$ref) continue;
        if (typeof prm?.name !== 'string' || !['query', 'header', 'path', 'cookie'].includes(prm.in)) {
          err(`${where}: parameter needs name and in`);
          continue;
        }
        const key = `${prm.in}:${prm.name}`;
        if (seen.has(key)) err(`${where}: duplicate parameter ${key}`);
        seen.add(key);
        if (!prm.schema && !prm.content) err(`${where}: parameter ${prm.name} needs schema or content`);
        if (prm.in === 'path') {
          if (prm.required !== true) err(`${where}: path parameter ${prm.name} must be required`);
          if (!names.includes(prm.name)) err(`${where}: path parameter ${prm.name} is not in the template`);
        }
        if (prm.schema?.pattern !== undefined) {
          try {
            new RegExp(prm.schema.pattern, 'u');
          } catch {
            try {
              new RegExp(prm.schema.pattern);
            } catch {
              err(`${where}: parameter ${prm.name} has an invalid pattern`);
            }
          }
        }
      }
      for (const n of names) if (!params.some((x: any) => x?.in === 'path' && x.name === n)) err(`${where}: template {${n}} has no path parameter`);
      if (op.requestBody && (typeof op.requestBody.content !== 'object' || !Object.keys(op.requestBody.content).length)) err(`${where}: requestBody needs content`);
      if (!op.responses || typeof op.responses !== 'object' || !Object.keys(op.responses).length) err(`${where}: responses are required`);
      for (const [code, res] of Object.entries<any>(op.responses ?? {})) {
        if (code !== 'default' && !/^[1-5](?:\d\d|XX)$/.test(code)) err(`${where}: bad response code ${code}`);
        if (!res?.$ref && typeof res?.description !== 'string') err(`${where}: response ${code} needs a description`);
      }
      for (const t of op.tags ?? []) if (!tagNames.has(t)) err(`${where}: tag ${t} is not declared`);
      checkSecurity(where, op.security);
    }
  }

  // every $ref resolves
  const resolve = (pointer: string): boolean => {
    if (!pointer.startsWith('#/')) return false;
    let cur: any = doc;
    for (const raw of pointer.slice(2).split('/')) {
      const k = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      if (cur === null || typeof cur !== 'object' || !(k in cur)) return false;
      cur = cur[k];
    }
    return true;
  };
  const walk = (v: unknown, at: string, depth: number) => {
    if (depth > 64 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${at}/${i}`, depth + 1));
    for (const [k, x] of Object.entries(v)) {
      if (k === '$ref') {
        if (typeof x !== 'string' || !resolve(x)) err(`${at}: unresolved $ref ${String(x)}`);
      } else walk(x, `${at}/${k}`, depth + 1);
    }
  };
  walk(doc, '#', 0);
  return errs;
}
