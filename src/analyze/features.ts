import { stripSolidity, stripVyper, type Language, type SourceFile } from './source.ts';

/**
 * Extract the "ingredients" of a verified contract: what it inherits, which library files (and versions)
 * it embeds, its declared security contact, notable language features, and whether it deploys other contracts.
 */
export type LibRef = { path: string; lib: string | null; libFile: string | null; libVersion: string | null };
export type Analysis = {
  defs: Map<string, { kind: string; bases: string[] }>;
  inherits: string[];
  libs: LibRef[];
  features: string[];
  securityContact: string | null;
  isFactory: boolean;
};

// Known library layouts: [path regex, canonical package name]
const LIB_PATTERNS: [RegExp, string][] = [
  [/(?:^|\/)@openzeppelin\/contracts-upgradeable\/(?:contracts\/)?(.+\.sol)$/, '@openzeppelin/contracts-upgradeable'],
  [/(?:^|\/)openzeppelin-contracts-upgradeable\/contracts\/(.+\.sol)$/, '@openzeppelin/contracts-upgradeable'],
  [/(?:^|\/)@openzeppelin\/contracts\/(?:contracts\/)?(.+\.sol)$/, '@openzeppelin/contracts'],
  [/(?:^|\/)openzeppelin-solidity\/contracts\/(.+\.sol)$/, '@openzeppelin/contracts'],
  [/(?:^|\/)openzeppelin-contracts\/contracts\/(.+\.sol)$/, '@openzeppelin/contracts'],
  [/(?:^|\/)solmate\/src\/(.+\.sol)$/, 'solmate'],
  [/(?:^|\/)solady\/src\/(.+\.sol)$/, 'solady'],
  [/(?:^|\/)@thirdweb-dev\/contracts\/(.+\.sol)$/, '@thirdweb-dev/contracts'],
  [/(?:^|\/)@uniswap\/([\w-]+)\/contracts\/(.+\.sol)$/, '@uniswap/$1'],
  [/(?:^|\/)@chainlink\/contracts\/src\/(.+\.sol)$/, '@chainlink/contracts'],
  [/(?:^|\/)@(?:gnosis\.pm|safe-global)\/safe-contracts\/contracts\/(.+\.sol)$/, '@safe-global/safe-contracts'],
  [/(?:^|\/)@aave\/([\w-]+)\/contracts\/(.+\.sol)$/, '@aave/$1'],
  [/(?:^|\/)@layerzerolabs\/([\w-]+)\/contracts\/(.+\.sol)$/, '@layerzerolabs/$1'],
];

// "// OpenZeppelin Contracts v4.4.1 (utils/Context.sol)" or "// OpenZeppelin Contracts (last updated v4.9.0) (utils/Context.sol)"
const OZ_HEADER = /OpenZeppelin Contracts(?:\s*\(last updated v(\d+\.\d+\.\d+(?:-rc\.\d+)?)\))?(?:\s+v(\d+\.\d+\.\d+(?:-rc\.\d+)?))?\s*\(([\w/.-]+\.sol)\)/g;
// Flattener markers: "// File: @openzeppelin/contracts/utils/Context.sol" / "// File @openzeppelin/..."
const FLAT_FILE = /^\s*\/\/\s*File:?\s+(\S+\.sol)/gm;

function libFromPath(path: string): { lib: string; libFile: string } | null {
  for (const [re, name] of LIB_PATTERNS) {
    const m = path.match(re);
    if (!m) continue;
    if (name.includes('$1')) return { lib: name.replace('$1', m[1]), libFile: m[2] };
    return { lib: name, libFile: m[1] };
  }
  return null;
}

function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

const SOL_FLAGS: [string, RegExp][] = [
  ['sol:delegatecall', /\.delegatecall\s*\(|\bdelegatecall\s*\(/],
  ['sol:selfdestruct', /\bselfdestruct\s*\(|\bsuicide\s*\(/],
  ['sol:tx-origin', /\btx\.origin\b/],
  ['sol:ecrecover', /\becrecover\s*\(/],
  ['sol:assembly', /\bassembly\s*(?:\(\s*"memory-safe"\s*\)\s*)?\{/],
  ['sol:create2', /\bcreate2\s*\(|new\s+\w+\s*\{\s*salt\s*:/],
  ['sol:unchecked', /\bunchecked\s*\{/],
  ['sol:msg-value-loop', /for\s*\([^)]*\)[^{]*\{[^}]*msg\.value/],
  ['sol:low-level-call', /\.call\s*(?:\{[^}]*\})?\s*\(/],
  ['sol:transient-storage', /\btstore\s*\(|\btload\s*\(|\btransient\b/],
  ['sol:permit', /\bpermit\s*\(/],
  ['sol:erc2771', /ERC2771Context|_msgSender\s*\(\)\s*internal\s+view\s+virtual\s+override/],
  ['sol:multicall', /\bmulticall\s*\(\s*bytes\[\]/],
];
const VY_FLAGS: [string, RegExp][] = [
  ['vy:nonreentrant', /^\s*@nonreentrant\b/m],
  ['vy:raw-call', /\braw_call\s*\(/],
  ['vy:selfdestruct', /\bselfdestruct\s*\(/],
  ['vy:create-forwarder', /\bcreate_forwarder_to\s*\(|\bcreate_minimal_proxy_to\s*\(/],
  ['vy:create-copy', /\bcreate_copy_of\s*\(/],
  ['vy:create-blueprint', /\bcreate_from_blueprint\s*\(/],
  ['vy:default-payable', /@payable\s*\n\s*(?:@\w+\s*\n\s*)*def\s+__default__/],
  ['vy:ecrecover', /\becrecover\s*\(/],
  ['vy:raw-revert', /\braw_revert\s*\(/],
];

/**
 * Every code feature id analyze() records, with a label for people (GET /api/features `codeFeatures`, so the web
 * app's feature picker never drifts from the analyzer). Generated ids are left out: inherits:<Name> (query them
 * with `inherits`) and vy:nonreentrant-key:<key>.
 */
const FEATURE_LABELS: Record<string, string> = {
  'sol:delegatecall': 'Solidity: delegatecall',
  'sol:selfdestruct': 'Solidity: selfdestruct',
  'sol:tx-origin': 'Solidity: tx.origin',
  'sol:ecrecover': 'Solidity: ecrecover',
  'sol:assembly': 'Solidity: inline assembly',
  'sol:create2': 'Solidity: CREATE2',
  'sol:unchecked': 'Solidity: unchecked blocks',
  'sol:msg-value-loop': 'Solidity: msg.value inside a loop',
  'sol:low-level-call': 'Solidity: low-level .call',
  'sol:transient-storage': 'Solidity: transient storage',
  'sol:permit': 'Solidity: permit()',
  'sol:erc2771': 'Solidity: ERC-2771 meta-transactions',
  'sol:multicall': 'Solidity: multicall(bytes[])',
  'vy:nonreentrant': 'Vyper: uses @nonreentrant',
  'vy:nonreentrant-shared-key': 'Vyper: several functions share one lock key',
  'vy:raw-call': 'Vyper: raw_call (can send ETH)',
  'vy:selfdestruct': 'Vyper: selfdestruct',
  'vy:create-forwarder': 'Vyper: deploys forwarder clones',
  'vy:create-copy': 'Vyper: deploys copies (create_copy_of)',
  'vy:create-blueprint': 'Vyper: deploys from blueprints',
  'vy:default-payable': 'Vyper: payable __default__',
  'vy:ecrecover': 'Vyper: ecrecover',
  'vy:raw-revert': 'Vyper: raw_revert',
  factory: 'Deploys other contracts',
};

export const CODE_FEATURES: readonly { id: string; label: string }[] = Object.freeze(
  [...SOL_FLAGS.map(([id]) => id), ...VY_FLAGS.map(([id]) => id), 'vy:nonreentrant-shared-key', 'factory'].map((id) => Object.freeze({ id, label: FEATURE_LABELS[id] ?? id })),
);

export function analyze(language: Language, files: SourceFile[], mainName: string): Analysis {
  const defs = new Map<string, { kind: string; bases: string[] }>();
  const libs: LibRef[] = [];
  const features = new Set<string>();
  let securityContact: string | null = null;
  let isFactory = false;

  for (const f of files) {
    // library + version per real file
    const lp = libFromPath(f.path);
    let headerVersion: string | null = null;
    OZ_HEADER.lastIndex = 0;
    const headers = [...f.content.matchAll(OZ_HEADER)];
    if (lp) {
      const h = headers.find((m) => m[3] && lp.libFile.endsWith(m[3])) ?? headers[0];
      if (h && lp.lib.startsWith('@openzeppelin')) headerVersion = h[1] ?? h[2] ?? null;
      libs.push({ path: f.path, lib: lp.lib, libFile: lp.libFile, libVersion: headerVersion });
    } else if (headers.length > 0) {
      // flattened file: one header per embedded OpenZeppelin file
      const flatPaths = [...f.content.matchAll(FLAT_FILE)].map((m) => m[1]);
      for (const h of headers) {
        const ozFile = h[3];
        const fromFlat = flatPaths.find((p) => p.endsWith(ozFile));
        const lib = fromFlat?.includes('contracts-upgradeable') ? '@openzeppelin/contracts-upgradeable' : '@openzeppelin/contracts';
        libs.push({ path: `${f.path}#${ozFile}`, lib, libFile: ozFile, libVersion: h[1] ?? h[2] ?? null });
      }
    }

    const sc = f.content.match(/@custom:security-contact\s+([^\s*]+)/);
    if (sc && !securityContact) securityContact = sc[1].replace(/[;,.]+$/, '');

    if (language === 'vyper') {
      const code = stripVyper(f.content);
      for (const [name, re] of VY_FLAGS) if (re.test(code)) features.add(name);
      const keyCounts = new Map<string, number>();
      for (const m of code.matchAll(/^\s*@nonreentrant\s*(?:\(\s*["']([\w-]+)["']\s*\))?/gm)) {
        const key = m[1] ?? '(default)';
        keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
        features.add(`vy:nonreentrant-key:${key}`);
      }
      // The 2023 lock bug only matters when several functions share one key (cross-function reentrancy).
      if ([...keyCounts.values()].some((n) => n >= 2)) features.add('vy:nonreentrant-shared-key');
      if (/\b(create_forwarder_to|create_minimal_proxy_to|create_copy_of|create_from_blueprint)\s*\(/.test(code)) isFactory = true;
      continue;
    }

    // Solidity
    const code = stripSolidity(f.content);
    for (const [name, re] of SOL_FLAGS) if (re.test(code)) features.add(name);
    const defRe = /\b(abstract\s+contract|contract|interface|library)\s+([A-Za-z_$][\w$]*)\s*(?:is\s+([^{]*?))?\s*\{/g;
    for (const m of code.matchAll(defRe)) {
      const kind = m[1].replace(/\s+/g, ' ');
      const bases = m[3]
        ? splitTopLevel(m[3])
            .map((b) => b.trim().replace(/\(.*$/s, '').trim().split('.').pop() ?? '')
            .filter(Boolean)
        : [];
      const prev = defs.get(m[2]);
      defs.set(m[2], { kind, bases: prev ? [...new Set([...prev.bases, ...bases])] : bases });
    }
    if (/\bClones\.(clone|cloneDeterministic)\s*\(/.test(code) || /\bcreate2\s*\(/.test(code) || /\bcreate\s*\(\s*(?:0|callvalue\(\)|\w+)\s*,/.test(code)) {
      isFactory = true;
    }
    for (const m of code.matchAll(/\bnew\s+([A-Z][\w$]*)\s*[({]/g)) {
      const d = defs.get(m[1]);
      if (d && d.kind !== 'interface' && d.kind !== 'library') isFactory = true;
      if (!d && !/^(?:bytes|string|uint|int|address|bool)/.test(m[1])) isFactory = true;
    }
  }

  // Transitive bases of the main contract (fall back to every concrete contract if the name is unknown).
  const inherits = new Set<string>();
  const roots = defs.has(mainName) ? [mainName] : [...defs.entries()].filter(([, d]) => d.kind === 'contract').map(([n]) => n);
  const stack = [...roots];
  while (stack.length) {
    const n = stack.pop()!;
    for (const b of defs.get(n)?.bases ?? []) {
      if (!inherits.has(b)) {
        inherits.add(b);
        stack.push(b);
      }
    }
  }
  for (const b of inherits) features.add(`inherits:${b}`);
  if (isFactory) features.add('factory');
  return { defs, inherits: [...inherits], libs, features: [...features], securityContact, isFactory };
}
