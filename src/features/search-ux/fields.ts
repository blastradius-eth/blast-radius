/**
 * Query help: every query field (the core's, then each condition registered on this server, with whatever describe /
 * schema metadata the registry exposes), the syntax of ranges and alternatives, and worked examples (the presets plus
 * realistic signatures). Served by GET /api/search-ux/fields and printed by `search-ux fields`.
 */
import * as registry from '../../core/registry.ts';
import { CORE_QUERY_KEYS, conditions, ownerOf } from '../../core/registry.ts';
import type { Query } from '../../query/engine.ts';
import type { SuggestField } from './suggest.ts';
import { QUERY_LIMITS, declaredFields } from './query.ts';

export type FieldDoc = {
  key: string;
  label: string;
  type: string;
  /** signature: describes the bug · example: query by example · where: chains and blocks · output: list options */
  group: 'signature' | 'example' | 'where' | 'output' | 'condition';
  explain: string;
  examples: unknown[];
  /** The GET /api/search-ux/suggest field that completes it. */
  suggest?: SuggestField;
  /** The `query` CLI option that sets it. */
  cli?: string;
  core: boolean;
  owner?: string;
  seeds?: boolean;
  filters?: boolean;
  describe?: string;
  schema?: unknown;
};

export const CORE_FIELDS: FieldDoc[] = [
  {
    key: 'language',
    label: 'Language',
    type: '"vyper" | "solidity"',
    group: 'signature',
    explain: 'Only contracts verified in this language. Combine with a compiler range: version numbers overlap between the two compilers.',
    examples: ['vyper'],
    cli: '--language',
    core: true,
  },
  {
    key: 'compiler',
    label: 'Compiler versions',
    type: 'version range',
    group: 'signature',
    explain: 'The compiler version the contract was verified with, as an npm-style range: list exact versions with ||, or use comparators (>=0.8.0 <0.8.20).',
    examples: ['0.2.15 || 0.2.16 || 0.3.0', '>=0.8.0 <0.8.20'],
    suggest: 'compiler',
    cli: '--compiler',
    core: true,
  },
  {
    key: 'features',
    label: 'Code features',
    type: 'string[]',
    group: 'signature',
    explain: 'Code features the source analyzer recorded (vy:*, sol:*, factory; other features may add code:*). Every listed feature must be present.',
    examples: [['vy:nonreentrant-shared-key'], ['sol:erc2771', 'sol:multicall']],
    suggest: 'features',
    cli: '--feature (repeatable)',
    core: true,
  },
  {
    key: 'inherits',
    label: 'Inherits',
    type: 'string[]',
    group: 'signature',
    explain: 'Contract names in the inheritance tree. Each entry needs one of its |-separated names; every entry must match.',
    examples: [['ERC2771Context|ERC2771ContextUpgradeable', 'Multicall|MulticallUpgradeable']],
    suggest: 'inherits',
    cli: '--inherits (repeatable)',
    core: true,
  },
  {
    key: 'libraries',
    label: 'Library file and version',
    type: '{ file, version?, lib? }[]',
    group: 'signature',
    explain:
      'A library source file by its path inside the package (the Upgradeable variant matches too), optionally a version range and the package name. The version comes from the file header or the package version the contract was built with.',
    examples: [[{ file: 'utils/Multicall.sol', version: '<4.9.4' }], [{ lib: '@openzeppelin/contracts', file: 'utils/cryptography/ECDSA.sol', version: '>=4.1.0 <4.7.3' }]],
    suggest: 'libFiles',
    cli: '--lib FILE@RANGE (repeatable)',
    core: true,
  },
  {
    key: 'sourceRegex',
    label: 'Source matches',
    type: `regular expression (at most ${QUERY_LIMITS.sourceRegex} characters)`,
    group: 'signature',
    explain: 'A JavaScript regular expression (multi-line) over every verified source file. It runs in a worker under a time budget; when the budget runs out the result says it is partial.',
    examples: ['raw_call\\(.*value=', '\\.delegatecall\\('],
    cli: '--source',
    core: true,
  },
  {
    key: 'nameRegex',
    label: 'Contract name matches',
    type: `regular expression (at most ${QUERY_LIMITS.nameRegex} characters)`,
    group: 'signature',
    explain: 'A regular expression over verified contract names (^ and $ anchor the whole name).',
    examples: ['^Curve', '^(Vyper_contract|StableSwap)'],
    suggest: 'names',
    cli: '--name',
    core: true,
  },
  {
    key: 'sameCodeAs',
    label: 'Same code as',
    type: '0x address',
    group: 'example',
    explain:
      'Query by example: every deployment running the same code as this contract — identical verified source, byte-identical runtime code, and every clone or proxy of its implementation — on each chain of the query.',
    examples: ['0x4b0e9a7da8bab813efae92a6651019b8bd6c0a29'],
    cli: '--same-code-as',
    core: true,
  },
  {
    key: 'sameCodeChain',
    label: 'Example lives on',
    type: 'chain id',
    group: 'example',
    explain: 'The chain the sameCodeAs contract lives on. Default: the first chain of the query where it is indexed.',
    examples: [1, 8453],
    core: true,
  },
  {
    key: 'chains',
    label: 'Chains',
    type: 'chain ids or names, or "all"',
    group: 'where',
    explain: 'Chains to search. Default: Ethereum only. Proxy links, factories and blocks never cross chains; only sameCodeAs looks for one example on every chain.',
    examples: [[1], [1, 8453, 42161], 'all'],
    cli: '--chain (repeatable, or all)',
    core: true,
  },
  {
    key: 'block',
    label: 'Value at block',
    type: 'block number | "latest"',
    group: 'where',
    explain: 'The block to value the list at. A number belongs to one chain: with several chains use blocks instead.',
    examples: [17802130, 'latest'],
    cli: '--block N|latest',
    core: true,
  },
  {
    key: 'blocks',
    label: 'Block per chain',
    type: '{ "<chain id>": block number | "latest" }',
    group: 'where',
    explain: 'A block per chain for multi-chain queries; chains it leaves out use block.',
    examples: [{ '1': 17802130, '8453': 'latest' }],
    cli: '--block 1:17802130 --block base:latest',
    core: true,
  },
  {
    key: 'includeProxies',
    label: 'Include clones and proxies',
    type: 'boolean (default true)',
    group: 'output',
    explain: 'Expand every match to the EIP-1167 clones and proxies that run its code, and to unverified contracts with byte-identical code.',
    examples: [false],
    cli: '--no-proxies',
    core: true,
  },
  {
    key: 'value',
    label: 'Value the list',
    type: 'boolean (default true)',
    group: 'output',
    explain: 'false skips valuation: faster, and every row is worth $0.',
    examples: [false],
    cli: '--no-value',
    core: true,
  },
  {
    key: 'tokenSelf',
    label: 'Count token supply',
    type: 'boolean (default true)',
    group: 'output',
    explain: "Count a token contract's own market value (total supply × price) as value at risk, next to what it holds.",
    examples: [false],
    core: true,
  },
  {
    key: 'minUsd',
    label: 'Minimum value',
    type: 'dollars',
    group: 'output',
    explain: 'Drop rows worth less than this.',
    examples: [10000],
    cli: '--min-usd',
    core: true,
  },
  {
    key: 'limit',
    label: 'Rows to return',
    type: 'whole number, 1 to 5000',
    group: 'output',
    explain: 'How many ranked rows the list keeps (default 500 over HTTP, 100 in the CLI). Counts and totals always cover every deployment.',
    examples: [500, 5000],
    cli: '--limit',
    core: true,
  },
  {
    key: 'label',
    label: 'Label',
    type: 'string (at most 120 characters)',
    group: 'output',
    explain: 'A name for the search. It is stored with the result and is part of the commitment hash.',
    examples: ['Vyper 2023 reentrancy lock'],
    core: true,
  },
];

export const SYNTAX: { topic: string; text: string; examples: string[] }[] = [
  {
    topic: 'Version ranges',
    text: 'compiler and library versions take npm-style ranges: exact versions joined by ||, comparators (>=, >, <=, <, =) joined by spaces, and hyphen ranges.',
    examples: ['0.2.15 || 0.2.16 || 0.3.0', '>=0.8.0 <0.8.20', '<4.9.4', '4.1.0 - 4.7.2'],
  },
  {
    topic: 'Alternatives and conjunctions',
    text: 'features, inherits entries and library conditions must all hold (AND). Inside one inherits entry, | lists alternatives (OR).',
    examples: ['inherits: ["ERC2771Context|ERC2771ContextUpgradeable", "Multicall|MulticallUpgradeable"]'],
  },
  {
    topic: 'What a match expands to',
    text: 'A source match also brings in every clone and proxy that runs its code and every unverified contract with byte-identical code (includeProxies: false turns this off). The list is ranked by value at risk and hash-committed.',
    examples: [],
  },
  {
    topic: 'Conditions from features',
    text: 'Conditions registered by features go in the query next to the core fields. A condition that can only narrow needs a core condition (or a seeding condition) next to it.',
    examples: [],
  },
];

export type Example = { id: string; title: string; why: string; query: Query & Record<string, unknown>; source: 'preset' | 'example'; date?: string; tags: string[] };

/**
 * A public or external function with an `address x` (or `address payable x`) parameter whose body (up to its first
 * closing brace) calls `x.delegatecall(`. The lookahead after the parameter list requires public or external before
 * the body opens, which keeps out internal and private library helpers (without it the example matched nearly every
 * OpenZeppelin or thirdweb contract, through Address.functionDelegateCall and its copies).
 */
export const DELEGATECALL_PARAM_RE = String.raw`function\s+\w+\s*\([^)]*\baddress(?:\s+payable)?\s+(\w+)[^)]*\)(?=[^{;]*\b(?:public|external)\b)[^{;]*\{[^}]*?\b\1\.delegatecall\(`;

/** Realistic bug signatures (each one passes validateQuery; see test/search-ux.test.ts). */
export const EXAMPLES: Example[] = [
  {
    id: 'erc2771-multicall-code',
    title: 'ERC-2771 + Multicall, by code features',
    why: 'A trusted forwarder appends the sender to calldata, and a delegatecall-based multicall lets a caller append any sender, spoofing _msgSender() (thirdweb, December 2023). Matching the code features also catches forks that renamed the contracts.',
    query: { chains: [1], language: 'solidity', features: ['sol:erc2771', 'sol:multicall'], label: 'ERC-2771 + Multicall (code features)' },
    source: 'example',
    tags: ['erc2771', 'multicall', 'features'],
  },
  {
    id: 'erc2771-unfixed-oz-multicall',
    title: 'ERC-2771 with an unfixed OpenZeppelin Multicall',
    why: 'OpenZeppelin fixed Multicall for ERC-2771 contexts in 4.9.4 / 5.0.1: contracts that inherit ERC2771Context and ship an older utils/Multicall.sol are exposed.',
    query: { chains: [1], language: 'solidity', inherits: ['ERC2771Context|ERC2771ContextUpgradeable'], libraries: [{ file: 'utils/Multicall.sol', version: '<4.9.4' }] },
    source: 'example',
    tags: ['erc2771', 'multicall', 'library'],
  },
  {
    id: 'vyper-shared-lock',
    title: 'Vyper reentrancy lock (0.2.15, 0.2.16, 0.3.0)',
    why: 'These compilers gave each @nonreentrant function its own storage slot, so functions sharing one key were not protected from each other. Valued the morning of the July 2023 Curve exploits.',
    query: { chains: [1], language: 'vyper', compiler: '0.2.15 || 0.2.16 || 0.3.0', features: ['vy:nonreentrant-shared-key'], block: 17802130 },
    source: 'example',
    tags: ['vyper', 'compiler', 'reentrancy'],
  },
  {
    id: 'delegatecall-arbitrary-target',
    title: 'delegatecall to a caller-supplied address',
    why: 'A public or external function that takes an address parameter and delegatecalls it runs whatever code the caller names, with the contract’s storage and balance. The regex wants the parameter as the delegatecall target in the same function, and a public or external function: the internal and private helpers of libraries (OpenZeppelin Address.functionDelegateCall, TWAddress, Multicall’s _functionDelegateCall) are only reachable through their callers, so they are left out. Read each match: an owner-only check makes it a privilege question, not an open door.',
    query: {
      chains: [1],
      language: 'solidity',
      features: ['sol:delegatecall'],
      sourceRegex: DELEGATECALL_PARAM_RE,
    },
    source: 'example',
    tags: ['delegatecall', 'regex'],
  },
  {
    id: 'oz-ecdsa-malleability',
    title: 'OpenZeppelin ECDSA signature malleability',
    why: 'ECDSA.recover in OpenZeppelin 4.1.0 to 4.7.2 accepted both the 65-byte and the 64-byte (EIP-2098) form of a signature, so code that marks signatures as used could be replayed with the other form (CVE-2022-35961, fixed in 4.7.3).',
    query: { chains: [1], libraries: [{ lib: '@openzeppelin/contracts', file: 'utils/cryptography/ECDSA.sol', version: '>=4.1.0 <4.7.3' }] },
    source: 'example',
    tags: ['openzeppelin', 'library', 'signatures'],
  },
  {
    id: 'selfdestruct-implementation',
    title: 'selfdestruct reachable in an implementation',
    why: 'An implementation or library that can selfdestruct takes every proxy and clone pointing at it down with it (the Parity multisig library, November 2017). The clone and proxy expansion lists the deployments that depend on it.',
    query: { chains: [1], language: 'solidity', features: ['sol:selfdestruct'], includeProxies: true },
    source: 'example',
    tags: ['selfdestruct', 'proxy'],
  },
  {
    id: 'same-code-time-token',
    title: 'Same code as the TIME token',
    why: 'TIME (a thirdweb TokenERC20 clone) was drained on 2023-12-07 through ERC-2771 + multicall. Everything running the same implementation shares the bug.',
    query: { chains: [1], sameCodeAs: '0x4b0e9a7da8bab813efae92a6651019b8bd6c0a29', block: 18709288 },
    source: 'example',
    tags: ['same code', 'thirdweb'],
  },
  {
    id: 'vyper-raw-call-payable',
    title: 'Vyper contracts that take ETH and make raw calls',
    why: 'A payable __default__ plus raw_call is the shape of ETH-callback reentrancy: a starting point when a new Vyper lock or callback bug is reported.',
    query: { chains: [1], language: 'vyper', features: ['vy:default-payable', 'vy:raw-call'] },
    source: 'example',
    tags: ['vyper', 'reentrancy'],
  },
];

/** The presets, when the core module that holds them is there (it is internal, so a move only drops them). */
async function presetExamples(): Promise<Example[]> {
  try {
    const { PRESETS } = (await import('../../query/presets.ts')) as { PRESETS: { id: string; title: string; summary: string; date: string; query: Query }[] };
    return (Array.isArray(PRESETS) ? PRESETS : []).map((p) => ({
      id: `preset:${p.id}`,
      title: p.title,
      why: p.summary,
      query: p.query as Query & Record<string, unknown>,
      source: 'preset' as const,
      date: p.date,
      tags: ['preset'],
    }));
  } catch {
    return [];
  }
}

/** Conditions registered by features: one entry per query field each declares, with the docs the registry carries. */
export function conditionDocs(): FieldDoc[] {
  const out: FieldDoc[] = [];
  for (const c of conditions()) {
    const meta = c as typeof c & { fields?: unknown; help?: unknown; describe?: unknown; schema?: unknown };
    const help = typeof meta.help === 'string' ? meta.help : typeof meta.describe === 'string' ? meta.describe : undefined;
    const coreDocs = (registry as { declaredFields?: unknown }).declaredFields;
    const docs: Record<string, unknown> =
      typeof coreDocs === 'function'
        ? ((coreDocs as (x: unknown) => Record<string, unknown>)(c) ?? {})
        : meta.fields && typeof meta.fields === 'object' && !Array.isArray(meta.fields)
          ? (meta.fields as Record<string, unknown>)
          : {};
    for (const name of declaredFields(c)) {
      const d = (docs[name] && typeof docs[name] === 'object' ? docs[name] : {}) as { type?: unknown; description?: unknown; example?: unknown; schema?: unknown };
      const schema = d.schema ?? (name === c.key ? meta.schema : undefined);
      const schemaType = schema && typeof schema === 'object' ? (schema as { type?: unknown }).type : undefined;
      out.push({
        key: name,
        label: name === c.key ? c.label : `${c.label}: ${name}`,
        type: typeof d.type === 'string' ? d.type : typeof schemaType === 'string' ? schemaType : 'see the feature',
        group: 'condition',
        explain:
          (typeof d.description === 'string' ? d.description : help) ??
          `${c.label}. Registered by ${ownerOf(c)}${c.seed ? '' : '; it can only narrow a search, so add a core condition next to it'}.`,
        examples: d.example !== undefined ? [d.example] : [],
        core: false,
        owner: ownerOf(c),
        seeds: !!c.seed,
        filters: !!c.filter,
        ...(help ? { describe: help } : {}),
        ...(schema !== undefined ? { schema } : {}),
      });
    }
  }
  return out;
}

export async function fieldsHelp() {
  const known = new Set(CORE_FIELDS.map((f) => f.key));
  // Any core key this list does not document yet still shows up, so the help never hides a field.
  const extraCore = CORE_QUERY_KEYS.filter((k) => !known.has(k)).map(
    (k): FieldDoc => ({ key: k, label: k, type: 'see docs/ARCHITECTURE.md', group: 'output', explain: 'A core query field.', examples: [], core: true }),
  );
  return {
    fields: [...CORE_FIELDS, ...extraCore],
    conditions: conditionDocs(),
    syntax: SYNTAX,
    examples: [...(await presetExamples()), ...EXAMPLES],
  };
}
