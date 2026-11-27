/**
 * Who controls a contract, read from the chain: owner / admin getters, the DEFAULT_ADMIN_ROLE holders of
 * OpenZeppelin-style AccessControl, EIP-1967 proxy slots, pause and kill state, and what each controlling address is
 * (EOA, EIP-7702 delegated EOA, Safe, timelock, renounced, another contract), followed up to two levels
 * (timelock -> Safe, ProxyAdmin -> owner, Curve PoolProxy -> its admins).
 *
 * Every call goes through the shared, paced RPC pool (rpc(chainId).batch). Each contract's getters travel in ONE
 * Multicall3 aggregate3 eth_call (allowFailure), and contracts never share an aggregate: a contract whose fallback
 * burns all the gas can only spoil its own row, not its neighbours'. The eth_calls are JSON-RPC batched. Before the
 * chain's Multicall3 deploy block, the same getters go out as plain batched eth_calls.
 *
 * Errors are sorted three ways (failureOf): a revert or another EVM error is an answer ("this getter does not work");
 * a call the node aborted because it ran too long, and node trouble (rate limits, missing blocks, dropped batch
 * entries: retried first), are not. A contract whose own reads, or whose controllers' reads, got no answer comes back
 * with Controls.error and is never cached; the other contracts of the same call are unaffected.
 *
 * Probing happens in rounds, every round batched across all contracts of the call:
 *   1. targets: getters (aggregate3), proxy slots (eth_getStorageAt, only for proxies the index knows or for addresses
 *      it does not know), code (addresses the index does not know, and every address at a past block), and
 *      admin()/owner() of the factories that deployed them; then of factories named only by a factory() getter
 *   2. level-1 controllers: eth_getCode (EOA / 7702 / contract), then Safe, timelock and role getters (aggregate3),
 *      plus the PROPOSER_ROLE grants of OpenZeppelin timelocks (eth_getLogs)
 *   3. level-2 controllers (the controllers' controllers): classified the same way, not followed further
 */
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { getChain } from '../../chains.ts';
import { stmt } from '../../db/db.ts';
import { rpc, type RpcReq, type RpcRes } from '../../sources/rpc.ts';

/* ------------------------------------------------------------------ types */

export type ControllerKind = 'eoa' | 'safe' | 'timelock' | 'renounced' | 'contract';
/**
 * How a contract is controlled, for the 'control' condition: its effective controller's kind; 'renounced' when every
 * admin found was given up; 'unknown' when it has a working pause or kill switch, or AccessControl roles, but who holds
 * them was not identified; 'none' when no admin function was found.
 */
export type OwnerKind = ControllerKind | 'unknown' | 'none';

export type Controller = {
  address: string;
  kind: ControllerKind;
  /** How it was found: 'owner()', 'admin()', 'DEFAULT_ADMIN_ROLE', 'EIP-1967 admin slot', 'PROPOSER_ROLE', ... */
  role: string;
  /** Verified contract name from the index (control characters removed). */
  name?: string;
  /** What it is when the index has no useful name: 'ProxyAdmin', 'Beacon'. */
  label?: string;
  /** The index knows this address, so the app can open it. */
  indexed?: boolean;
  /** Safe: signatures needed, the owners (at most 50 listed), how many owners there are, version, enabled modules. */
  threshold?: number;
  owners?: string[];
  ownersTotal?: number;
  version?: string;
  modules?: string[];
  /** Timelock: minimum delay in seconds, and which kind. */
  delaySec?: number;
  timelock?: 'openzeppelin' | 'compound';
  /** EOA with an EIP-7702 delegation designator (0xef0100 || address): the code it runs. */
  delegate?: string;
  /** Who controls this controller (one more level; absent at the last level). */
  controllers?: Controller[];
  note?: string;
};

/** OpenZeppelin-style AccessControl (getRoleAdmin answers): who holds DEFAULT_ADMIN_ROLE. */
export type AccessControlInfo = {
  /** getRoleMemberCount(DEFAULT_ADMIN_ROLE); null when the contract does not enumerate role members. */
  count: number | null;
  /** The first holders (at most 3), classified like any other controller. */
  admins: Controller[];
};

export type ProxyInfo = { kind: string; implementation: string | null; beacon?: string | null };

export type Controls = {
  chainId: number;
  address: string;
  /** 'EOA owner' | 'Safe 3/5' | 'Timelock 48h -> Safe 4/7' | 'Renounced' | 'Kill switch, holder unknown' | ... */
  summary: string;
  ownerKind: OwnerKind;
  owner: Controller | null;
  admin: Controller | null;
  /** AccessControl's DEFAULT_ADMIN_ROLE holders; null when the contract has no AccessControl. */
  accessControl: AccessControlInfo | null;
  /** Who can upgrade the code: the EIP-1967 admin (usually a ProxyAdmin) or the beacon. */
  proxyAdmin: Controller | null;
  /** Ownership transfer in progress: pendingOwner(), or Curve's future_owner()/future_admin(). */
  pendingOwner: Controller | null;
  /** Only when the contract has no admin of its own: admin()/owner() of its factory (factory() getter, else deployer). */
  factoryAdmin: Controller | null;
  paused: boolean | null;
  killed: boolean | null;
  pausable: boolean;
  killable: boolean;
  upgradeable: boolean;
  proxy: ProxyInfo | null;
  asOfBlock: number;
  asOfTime: number | null;
  latest: boolean;
  probedAt: number;
  notes: string[];
  /** Set when this contract could not be read (node trouble): nothing else is meaningful then, and it is never cached. */
  error?: string;
};

/** The facts the summary and the effective controller are derived from. */
export type ControlFacts = Pick<Controls, 'owner' | 'admin' | 'proxyAdmin' | 'factoryAdmin' | 'pausable' | 'killable' | 'paused' | 'killed' | 'upgradeable'> & {
  accessControl?: AccessControlInfo | null;
};

export type ProbeStats = { posts: number; requests: number; ethCalls: number; subCalls: number; storageReads: number; codeReads: number; logQueries: number; retries: number };
export type ResolvedBlock = { number: number; timestamp: number | null; latest: boolean };

/* ------------------------------------------------------------------ constants */

export const ZERO = '0x0000000000000000000000000000000000000000';
/** Addresses nobody can sign for: control handed to one of these is renounced. */
export const BURN_ADDRESSES: ReadonlySet<string> = new Set([
  ZERO,
  '0x0000000000000000000000000000000000000001',
  '0x000000000000000000000000000000000000dead',
  '0xdead000000000000000000000000000000000000',
  '0xdead000000000000000042069420694206942069',
]);

/** 4-byte selectors (test/controls.test.ts checks each against viem's toFunctionSelector). */
export const SEL = {
  canary: '0x1d20b76e', // blastRadiusCanary(): nothing implements it, so a contract that answers it answers anything
  owner: '0x8da5cb5b',
  getOwner: '0x893d20e8',
  admin: '0xf851a440',
  pendingOwner: '0xe30c3978',
  future_owner: '0x1ec0cdc1',
  future_admin: '0x17f7182a',
  paused: '0x5c975abb',
  isPaused: '0xb187bd26',
  is_killed: '0x9c868ac0',
  kill_deadline: '0x2a426896',
  factory: '0xc45a0155',
  getRoleAdmin: '0x248a9ca3',
  getRoleMemberCount: '0xca15c873',
  getRoleMember: '0x9010d07c',
  getThreshold: '0xe75235b8',
  getOwners: '0xa0e67e2b',
  VERSION: '0xffa1ad74',
  getModulesPaginated: '0xcc2f8452',
  getMinDelay: '0xf27a0c92',
  delay: '0x6a42b8f8',
  GRACE_PERIOD: '0xc1a287e2',
  ownership_admin: '0x47c8715f',
  emergency_admin: '0x680c7783',
  parameter_admin: '0xa5b0b7e9',
} as const;

export const SLOTS = {
  impl: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', // keccak256('eip1967.proxy.implementation') - 1
  admin: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103', // keccak256('eip1967.proxy.admin') - 1
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50', // keccak256('eip1967.proxy.beacon') - 1
  zosImpl: '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3', // keccak256('org.zeppelinos.proxy.implementation')
  zosAdmin: '0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b', // keccak256('org.zeppelinos.proxy.admin')
} as const;

export const TOPICS = {
  roleGranted: '0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d', // RoleGranted(bytes32,address,address)
  roleRevoked: '0xf6391f5c32d9c69d2a47ea670b442974b53935d1edc7fd64eb21e047a839171b', // RoleRevoked(bytes32,address,address)
  proposerRole: '0xb09aa5aeb3702cfd50b6b62bc4532604938f21248a27a1d5ca736082b6819cc1', // keccak256('PROPOSER_ROLE')
} as const;

/** AccessControl's admin role: bytes32(0). */
export const DEFAULT_ADMIN_ROLE = `0x${'0'.repeat(64)}` as Hex;

const SENTINEL = '0x0000000000000000000000000000000000000001';
const MC_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const SAFE_ABI = parseAbi([
  'function getOwners() view returns (address[])',
  'function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)',
  'function VERSION() view returns (string)',
]);
const ROLE_ABI = parseAbi([
  'function getRoleAdmin(bytes32 role) view returns (bytes32)',
  'function getRoleMemberCount(bytes32 role) view returns (uint256)',
  'function getRoleMember(bytes32 role, uint256 index) view returns (address)',
]);
const roleMember = (i: bigint): Hex => encodeFunctionData({ abi: ROLE_ABI, functionName: 'getRoleMember', args: [DEFAULT_ADMIN_ROLE, i] });

/** Calls by name, in order, with the index of each name. */
function callList(named: Record<string, Hex>): { calls: Hex[]; at: Record<string, number> } {
  const names = Object.keys(named);
  return { calls: names.map((k) => named[k]), at: Object.fromEntries(names.map((k, i) => [k, i])) };
}

/** Getters probed on every contract asked about (one aggregate3 each). */
const TARGET = callList({
  canary: SEL.canary,
  owner: SEL.owner,
  getOwner: SEL.getOwner,
  admin: SEL.admin,
  pendingOwner: SEL.pendingOwner,
  future_owner: SEL.future_owner,
  future_admin: SEL.future_admin,
  paused: SEL.paused,
  isPaused: SEL.isPaused,
  is_killed: SEL.is_killed,
  kill_deadline: SEL.kill_deadline,
  factory: SEL.factory,
  roleAdmin: encodeFunctionData({ abi: ROLE_ABI, functionName: 'getRoleAdmin', args: [DEFAULT_ADMIN_ROLE] }),
  roleCount: encodeFunctionData({ abi: ROLE_ABI, functionName: 'getRoleMemberCount', args: [DEFAULT_ADMIN_ROLE] }),
  roleMember0: roleMember(0n),
  roleMember1: roleMember(1n),
  roleMember2: roleMember(2n),
});
/** How many sub-calls each target's aggregate carries. */
export const TARGET_CALLS = TARGET.calls.length;

/** Getters probed on every controlling contract: Safe, timelocks, and the roles that control it in turn. */
const CONTROLLER = callList({
  canary: SEL.canary,
  getThreshold: SEL.getThreshold,
  getOwners: SEL.getOwners,
  VERSION: SEL.VERSION,
  modules: encodeFunctionData({ abi: SAFE_ABI, functionName: 'getModulesPaginated', args: [SENTINEL, 10n] }),
  getMinDelay: SEL.getMinDelay,
  delay: SEL.delay,
  GRACE_PERIOD: SEL.GRACE_PERIOD,
  admin: SEL.admin,
  owner: SEL.owner,
  roleMember0: roleMember(0n),
  ownership_admin: SEL.ownership_admin,
  emergency_admin: SEL.emergency_admin,
  parameter_admin: SEL.parameter_admin,
});
/** Role getters of a controlling contract, in the order the summary prefers them. */
const ROLE_GETTERS: { key: string; role: string }[] = [
  { key: 'owner', role: 'owner()' },
  { key: 'admin', role: 'admin()' },
  { key: 'roleMember0', role: 'DEFAULT_ADMIN_ROLE' },
  { key: 'ownership_admin', role: 'ownership_admin()' },
  { key: 'emergency_admin', role: 'emergency_admin()' },
  { key: 'parameter_admin', role: 'parameter_admin()' },
];
const FACTORY = callList({ canary: SEL.canary, admin: SEL.admin, owner: SEL.owner });

/** Index proxy kinds whose code can change (EIP-1167 clones cannot). */
const UPGRADEABLE_KINDS = new Set(['eip1967', 'beacon', 'zos', 'etherscan']);
const MAX_DELAY_SEC = 10n * 365n * 86400n;
const MAX_OWNERS_LISTED = 50;
const MAX_ROLE_ADMINS = 3;
const MAX_NEXT = 8;
const BATCH = 40;
const CONCURRENCY = 8;
const RETRIES = 3;

/* ------------------------------------------------------------------ small helpers */

const lower = (a: string) => a.toLowerCase();
export const isAddress = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);
export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const hexBlock = (n: number) => `0x${n.toString(16)}`;

/** Control characters (C0, DEL, C1) and bidirectional overrides: never part of a name worth showing. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g;
/** Text from chain data or the index (a contract name), with unprintable characters removed, trimmed and capped. */
export function plainText(s: unknown, max = 80): string {
  return String(s ?? '')
    .replace(UNPRINTABLE, '')
    .trim()
    .slice(0, max);
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw Object.assign(new Error('probe aborted'), { name: 'AbortError' });
}

/** One 32-byte word, or null when the data is not exactly one word (a getter that is absent returns nothing). */
export function word(data: Hex | string | null | undefined): bigint | null {
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(data)) return null;
  return BigInt(data);
}
/** An address returned by a getter (a word whose top 12 bytes are zero). */
export function wordAddress(data: Hex | string | null | undefined): string | null {
  const w = word(data);
  if (w === null || w >> 160n !== 0n) return null;
  return `0x${w.toString(16).padStart(40, '0')}`;
}
export function wordBool(data: Hex | string | null | undefined): boolean | null {
  const w = word(data);
  return w === 0n ? false : w === 1n ? true : null;
}
/** An address in a storage slot, or null when the slot is empty or holds something else. */
export function slotAddress(data: unknown): string | null {
  const a = wordAddress(typeof data === 'string' ? data : null);
  return a && a !== ZERO ? a : null;
}

/** "45s", "30m", "48h", "7d" */
export function fmtDelay(sec: number | undefined): string {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 72 * 3600) return `${Math.round(s / 3600)}h`;
  const d = s / 86400;
  return `${Number.isInteger(d) ? d : d.toFixed(1)}d`;
}

const GENERIC_NAMES = /^(vyper_contract|contract|proxy|unknown)$/i;

/** A controller in a few words: 'EOA', 'Safe 3/5', 'Timelock 48h', 'Renounced', 'ProxyAdmin', 'Contract 0xecb4…b347'. */
export function describeController(c: Controller): string {
  switch (c.kind) {
    case 'eoa':
      return c.delegate ? 'EOA (7702)' : 'EOA';
    case 'safe':
      return `Safe ${c.threshold ?? '?'}/${c.ownersTotal ?? c.owners?.length ?? '?'}`;
    case 'timelock':
      return `Timelock ${fmtDelay(c.delaySec)}`;
    case 'renounced':
      return 'Renounced';
    default: {
      const n = plainText(c.name, 40);
      const name = n && !GENERIC_NAMES.test(n) ? n : null;
      return name ?? (c.label ? `${c.label} ${shortAddr(c.address)}` : `Contract ${shortAddr(c.address)}`);
    }
  }
}

/** The controller that speaks for a controller in a summary: a timelock's proposer or admin, a contract's owner first. */
export function primaryNext(c: Controller): { next: Controller; more: number } | null {
  const list = c.controllers ?? [];
  if (!list.length) return null;
  const order = ['PROPOSER_ROLE', 'admin()', 'owner()', 'DEFAULT_ADMIN_ROLE', 'ownership_admin()', 'emergency_admin()', 'parameter_admin()'];
  const rank = (x: Controller) => {
    const i = order.indexOf(x.role);
    return i < 0 ? order.length : i;
  };
  const sorted = [...list].sort((a, b) => rank(a) - rank(b));
  const first = sorted[0];
  const more = first.role === 'PROPOSER_ROLE' ? list.filter((x) => x.role === 'PROPOSER_ROLE').length - 1 : 0;
  return { next: first, more };
}

/** 'Timelock 48h -> Safe 4/7', 'ProxyAdmin 0x12ab…cdef -> EOA', 'Safe 3/5'. */
export function chainText(c: Controller): string {
  const n = primaryNext(c);
  return n ? `${describeController(c)} -> ${describeController(n.next)}${n.more > 0 ? ` (+${n.more})` : ''}` : describeController(c);
}

const roleWord = (role: string) =>
  role === 'DEFAULT_ADMIN_ROLE' ? 'role admin' : /owner/i.test(role) ? 'owner' : /slot/.test(role) ? 'proxy admin' : /admin/i.test(role) ? 'admin' : 'controller';

const live = (x: Controller | null | undefined): x is Controller => !!x && x.kind !== 'renounced';

/** The live controller that answers "who can act": owner, else admin, else a DEFAULT_ADMIN_ROLE holder, else whoever can upgrade. */
export function effectiveController(c: ControlFacts): Controller | null {
  const own = [c.owner, c.admin, c.accessControl?.admins[0], c.proxyAdmin].find(live);
  if (own) return own;
  return factoryRuns(c) ? c.factoryAdmin : null;
}

/**
 * A contract with a pause or kill switch but no admin of its own (no getter, no AccessControl) is run by someone
 * else; when it has a factory, the factory's admin is the likely caller (Curve factory pools and gauges check
 * Factory(self.factory).admin()). Without a switch, the factory admin is reported but not taken to control it.
 */
export function factoryRuns(c: ControlFacts): c is ControlFacts & { factoryAdmin: Controller } {
  const hasSwitch = c.pausable || c.killable || c.killed !== null || c.paused !== null;
  return !c.owner && !c.admin && !c.proxyAdmin && !c.accessControl && live(c.factoryAdmin) && hasSwitch;
}

/** A pause or kill switch that can still be used (or undone: it is paused or killed now). */
export const usableSwitch = (c: Pick<Controls, 'pausable' | 'killable' | 'paused' | 'killed'>) => c.pausable || c.killable || c.paused === true || c.killed === true;

/** The one-line summary and the kind the 'control' condition filters on. */
export function summarize(c: ControlFacts): { summary: string; ownerKind: OwnerKind } {
  const primary = effectiveController(c);
  const up = c.upgradeable ? ' · upgradeable' : '';
  if (primary) {
    let s =
      primary === c.factoryAdmin
        ? `${chainText(primary)} (factory admin)`
        : primary.kind === 'eoa' && !primary.controllers?.length
          ? `${describeController(primary)} ${roleWord(primary.role)}`
          : chainText(primary);
    const admins = c.accessControl?.count ?? 0;
    if (primary.role === 'DEFAULT_ADMIN_ROLE' && admins > 1) s += ` (+${admins - 1} more)`;
    if (c.upgradeable && primary !== c.proxyAdmin) {
      // A different address that can replace the code is worth naming, even when it reads the same ('EOA').
      if (c.proxyAdmin) {
        if (live(c.proxyAdmin) && c.proxyAdmin.address !== primary.address) s += ` · upgrades: ${chainText(c.proxyAdmin)}`;
      } else s += up;
    }
    return { summary: s, ownerKind: primary.kind };
  }
  if ([c.owner, c.admin, c.proxyAdmin].some((x) => x?.kind === 'renounced')) return { summary: `Renounced${up}`, ownerKind: 'renounced' };
  if (c.accessControl?.count === 0) return { summary: `Admin role renounced${up}`, ownerKind: 'renounced' };
  if (c.accessControl) return { summary: `AccessControl roles (holders not listed)${up}`, ownerKind: 'unknown' };
  if (usableSwitch(c)) return { summary: `${c.pausable ? 'Pause' : 'Kill'} switch, holder unknown${up}`, ownerKind: 'unknown' };
  return { summary: `No admin functions found${up}`, ownerKind: 'none' };
}

/* ------------------------------------------------------------------ RPC plumbing */

type ProbeCtx = {
  chainId: number;
  block: ResolvedBlock;
  tag: string;
  signal?: AbortSignal;
  stats: ProbeStats;
  /** Classification of every address seen as a controller in this run. */
  base: Map<string, Base>;
  names: Map<string, string>;
  /** Addresses the index knows (looked up with the names). */
  indexed: Set<string>;
  /** Addresses whose reads got no answer in this run, and why: whatever depends on them is not reported (nor cached). */
  failed: Map<string, string>;
};
/** One call's outcome: data, a revert (ok false), or no answer at all (err: node trouble, or aborted by the node). */
type CallOut = { ok: boolean; data: Hex; err?: string };
type Hop = { address: string; role: string };
type Base = {
  kind: ControllerKind;
  delegate?: string;
  threshold?: number;
  owners?: string[];
  ownersTotal?: number;
  version?: string;
  modules?: string[];
  delaySec?: number;
  timelock?: 'openzeppelin' | 'compound';
  next: Hop[];
  note?: string;
};

export const newStats = (): ProbeStats => ({ posts: 0, requests: 0, ethCalls: 0, subCalls: 0, storageReads: 0, codeReads: 0, logQueries: 0, retries: 0 });

/** The EVM ran the call and it failed: a definitive answer about the contract (whatever its revert reason says). */
const REVERT =
  /revert|invalid opcode|invalid instruction|out of gas|stack (?:underflow|overflow|limit)|invalid jump|bad jump|write protection|return ?data out of bounds|vm execution error|evm error|static state change|max code size|precompile/i;
/** The node stopped a call that ran too long: caused by the contract, but not an answer. Not retried. */
const ABORTED = /execution aborted|execution timeout|evm timeout/i;
/** Entries of a JSON-RPC post that failed as a whole (the pool has already retried it). */
const POST_FAILED = 'RPC post failed';
/** A log query the provider refuses for its size: a lasting limit, not node trouble. */
const LOG_LIMIT = /more than \d+ results|block range|response size|too large|query exceeds|range is too/i;

export type Failure = 'revert' | 'aborted' | 'node';

/** Why a JSON-RPC answer carries no result: null when it has one. Anything that is not an EVM failure is node trouble. */
export function failureOf(r: RpcRes | undefined): Failure | null {
  if (r && r.result !== undefined) return null;
  const e = r?.error;
  if (!e) return 'node';
  const msg = String(e.message ?? '');
  if (e.code === 3 || REVERT.test(msg)) return 'revert';
  if (ABORTED.test(msg)) return 'aborted';
  return 'node';
}
const errText = (r: RpcRes | undefined) => plainText(r?.error?.message ?? 'no answer', 160);
const retryable = (r: RpcRes | undefined) => failureOf(r) === 'node' && !errText(r).startsWith(POST_FAILED);

function markFailed(p: ProbeCtx, address: string, why: string) {
  if (!p.failed.has(address)) p.failed.set(address, plainText(why, 240));
}

async function postAll(p: ProbeCtx, reqs: RpcReq[]): Promise<RpcRes[]> {
  const parts = await mapLimited(chunks(reqs, BATCH), CONCURRENCY, async (part) => {
    throwIfAborted(p.signal);
    p.stats.posts++;
    p.stats.requests += part.length;
    try {
      return await rpc(p.chainId).batch(part, part.length);
    } catch (e) {
      // The pool retried this post already: every entry of it is unanswered, and only the contracts in it are affected.
      const message = `${POST_FAILED}: ${plainText((e as Error)?.message ?? e, 200)}`;
      return part.map((): RpcRes => ({ error: { code: -1, message } }));
    }
  });
  throwIfAborted(p.signal);
  return parts.flat();
}

/**
 * JSON-RPC requests in batches of BATCH, a few batches in flight; result order matches the input. Providers drop or
 * rate-limit single entries of a batch now and then: those (and only those: never a revert) are sent again, up to
 * RETRIES times. What still has no answer is returned as is, for the caller to attribute to its contract.
 */
async function send(p: ProbeCtx, reqs: RpcReq[]): Promise<RpcRes[]> {
  if (!reqs.length) return [];
  const out = await postAll(p, reqs);
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    const again = out.flatMap((r, i) => (retryable(r) ? [i] : []));
    if (!again.length) break;
    p.stats.retries += again.length;
    await new Promise((r) => setTimeout(r, 200 * attempt));
    const res = await postAll(
      p,
      again.map((i) => reqs[i]),
    );
    again.forEach((i, k) => (out[i] = res[k]));
  }
  return out;
}

/** Plain eth_calls: the returned data, a revert as ok: false, no answer as err. */
async function plainCalls(p: ProbeCtx, groups: { target: string; calls: Hex[] }[]): Promise<CallOut[][]> {
  const flat = groups.flatMap((g) => g.calls.map((data) => ({ method: 'eth_call', params: [{ to: g.target, data }, p.tag] })));
  p.stats.ethCalls += flat.length;
  const res = await send(p, flat);
  let i = 0;
  return groups.map((g) =>
    g.calls.map((): CallOut => {
      const r = res[i++];
      if (typeof r?.result === 'string') return { ok: true, data: r.result as Hex };
      const f = failureOf(r);
      if (f === 'revert') return { ok: false, data: '0x' };
      return { ok: false, data: '0x', err: `eth_call to ${g.target} ${f === 'aborted' ? 'was aborted by the node' : 'got no answer'}: ${errText(r)}` };
    }),
  );
}

/**
 * Each group (one contract's getters) in its own Multicall3 aggregate3 eth_call with allowFailure. A group whose
 * aggregate reverts (a sub-call burned the gas), is aborted or cannot be decoded is retried as plain eth_calls; one
 * the node did not answer is reported as unanswered. Before Multicall3 existed every call is plain.
 */
async function aggregate(p: ProbeCtx, groups: { target: string; calls: Hex[] }[]): Promise<CallOut[][]> {
  if (!groups.length) return [];
  const mc = getChain(p.chainId).multicall3;
  if (p.block.number < mc.deployBlock) return plainCalls(p, groups);
  const reqs = groups.map((g) => ({
    method: 'eth_call',
    params: [
      { to: mc.address, data: encodeFunctionData({ abi: MC_ABI, functionName: 'aggregate3', args: [g.calls.map((callData) => ({ target: g.target as Hex, allowFailure: true, callData }))] }) },
      p.tag,
    ],
  }));
  p.stats.ethCalls += reqs.length;
  p.stats.subCalls += groups.reduce((s, g) => s + g.calls.length, 0);
  const res = await send(p, reqs);
  const out: CallOut[][] = new Array(groups.length);
  const retry: number[] = [];
  res.forEach((r, i) => {
    if (failureOf(r) === 'node') {
      const err = `Multicall3 eth_call for ${groups[i].target} got no answer: ${errText(r)}`;
      out[i] = groups[i].calls.map(() => ({ ok: false, data: '0x', err }));
      return;
    }
    let decoded: readonly { success: boolean; returnData: Hex }[] | null = null;
    if (typeof r?.result === 'string' && r.result !== '0x') {
      try {
        decoded = decodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', data: r.result as Hex }) as readonly { success: boolean; returnData: Hex }[];
      } catch {
        decoded = null;
      }
    }
    if (decoded && decoded.length === groups[i].calls.length) out[i] = decoded.map((d) => ({ ok: d.success, data: d.returnData }));
    else retry.push(i);
  });
  if (retry.length) {
    const again = await plainCalls(
      p,
      retry.map((i) => groups[i]),
    );
    retry.forEach((i, k) => (out[i] = again[k]));
  }
  return out;
}

const firstErr = (r: CallOut[] | undefined) => r?.find((x) => x.err)?.err;
/** True when a contract returned data for a function nobody implements: its getters cannot be trusted. */
const answersAnything = (canary: CallOut | undefined) => !!canary?.ok && canary.data.length >= 66;
const got = (r: CallOut | undefined): Hex | null => (r?.ok ? r.data : null);

/** Which addresses the index knows, and the verified names it has for them. */
function loadNames(p: ProbeCtx, addrs: string[]) {
  const want = addrs.filter((a) => !p.indexed.has(a) && !p.names.has(a));
  for (const part of chunks(want, 400)) {
    const rows = stmt(`SELECT address, name, verified FROM contracts WHERE chain_id = ? AND address IN (${part.map(() => '?').join(',')})`).all(p.chainId, ...part) as {
      address: string;
      name: string | null;
      verified: number | null;
    }[];
    for (const r of rows) {
      p.indexed.add(r.address);
      const name = r.verified === 1 ? plainText(r.name) : '';
      if (name) p.names.set(r.address, name);
    }
  }
}

/* ------------------------------------------------------------------ controllers */

function decodeOwners(r: CallOut | undefined): string[] | null {
  if (!r?.ok || r.data.length < 130) return null;
  try {
    const list = decodeFunctionResult({ abi: SAFE_ABI, functionName: 'getOwners', data: r.data }) as readonly string[];
    return list.length <= 10_000 ? list.map(lower) : null;
  } catch {
    return null;
  }
}
function decodeModules(r: CallOut | undefined): string[] {
  if (!r?.ok || r.data.length < 130) return [];
  try {
    const [list] = decodeFunctionResult({ abi: SAFE_ABI, functionName: 'getModulesPaginated', data: r.data }) as readonly [readonly string[], string];
    return list.slice(0, 10).map(lower);
  } catch {
    return [];
  }
}
function decodeVersion(r: CallOut | undefined): string | undefined {
  if (!r?.ok || r.data.length < 130) return undefined;
  try {
    const v = decodeFunctionResult({ abi: SAFE_ABI, functionName: 'VERSION', data: r.data }) as string;
    return /^[0-9A-Za-z.+-]{1,20}$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Classify a controlling contract from its controller getters (in CONTROLLER order). */
export function classifyContract(r: CallOut[]): Base {
  const c = (k: string) => r[CONTROLLER.at[k]];
  if (answersAnything(c('canary'))) return { kind: 'contract', next: [], note: 'answers calls to functions it does not have, so its getters were not trusted' };
  const threshold = word(got(c('getThreshold')));
  const owners = decodeOwners(c('getOwners'));
  if (threshold !== null && threshold >= 1n && threshold <= 1000n && owners && owners.length >= Number(threshold)) {
    return {
      kind: 'safe',
      threshold: Number(threshold),
      owners: owners.slice(0, MAX_OWNERS_LISTED),
      ownersTotal: owners.length,
      version: decodeVersion(c('VERSION')),
      modules: decodeModules(c('modules')),
      next: [],
    };
  }
  const minDelay = word(got(c('getMinDelay')));
  if (minDelay !== null && minDelay <= MAX_DELAY_SEC) return { kind: 'timelock', timelock: 'openzeppelin', delaySec: Number(minDelay), next: [] };
  const delay = word(got(c('delay')));
  const grace = word(got(c('GRACE_PERIOD')));
  const tlAdmin = wordAddress(got(c('admin')));
  if (delay !== null && delay <= MAX_DELAY_SEC && grace !== null && tlAdmin) return { kind: 'timelock', timelock: 'compound', delaySec: Number(delay), next: [{ address: tlAdmin, role: 'admin()' }] };
  const next: Hop[] = [];
  for (const g of ROLE_GETTERS) {
    const a = wordAddress(got(c(g.key)));
    if (a && !(g.role === 'DEFAULT_ADMIN_ROLE' && a === ZERO) && !next.some((h) => h.address === a && h.role === g.role)) next.push({ address: a, role: g.role });
  }
  return { kind: 'contract', next };
}

/** Current PROPOSER_ROLE holders of OpenZeppelin timelocks, from their RoleGranted / RoleRevoked logs. */
async function loadProposers(p: ProbeCtx, timelocks: string[]) {
  const reqs = timelocks.flatMap((t) =>
    [TOPICS.roleGranted, TOPICS.roleRevoked].map((topic) => ({ method: 'eth_getLogs', params: [{ address: t, fromBlock: '0x0', toBlock: p.tag, topics: [topic, TOPICS.proposerRole] }] })),
  );
  p.stats.logQueries += reqs.length;
  const res = await send(p, reqs);
  timelocks.forEach((t, i) => {
    const b = p.base.get(t)!;
    const granted = res[i * 2];
    const revoked = res[i * 2 + 1];
    if (!Array.isArray(granted?.result) || !Array.isArray(revoked?.result)) {
      const bad = Array.isArray(granted?.result) ? revoked : granted;
      // A provider that refuses the range will always refuse it: say so. Anything else is node trouble.
      if (LOG_LIMIT.test(errText(bad))) b.note = 'its proposers could not be read (the provider refused the log query)';
      else markFailed(p, t, `eth_getLogs for the timelock ${t} got no answer: ${errText(bad)}`);
      return;
    }
    type Log = { topics?: string[]; blockNumber?: string; logIndex?: string };
    const ev = [...(granted.result as Log[]).map((l) => ({ l, on: true })), ...(revoked.result as Log[]).map((l) => ({ l, on: false }))]
      .filter((x) => Array.isArray(x.l.topics) && typeof x.l.topics[2] === 'string')
      .sort((a, b) => Number(BigInt(a.l.blockNumber ?? '0x0') - BigInt(b.l.blockNumber ?? '0x0')) || Number(BigInt(a.l.logIndex ?? '0x0') - BigInt(b.l.logIndex ?? '0x0')));
    const holders = new Set<string>();
    for (const { l, on } of ev) {
      const a = wordAddress(l.topics![2]);
      if (!a) continue;
      if (on) holders.add(a);
      else holders.delete(a);
    }
    b.next = [...holders].slice(0, MAX_NEXT).map((address) => ({ address, role: 'PROPOSER_ROLE' }));
    if (!holders.size) b.note = 'no address holds PROPOSER_ROLE';
  });
}

/** Classify addresses not seen yet in this run (code, then Safe / timelock / role getters). */
async function ensureBase(p: ProbeCtx, addrs: Iterable<string>, withNext: boolean) {
  const todo = [...new Set(addrs)].filter((a) => !p.base.has(a));
  const alive: string[] = [];
  for (const a of todo) {
    if (BURN_ADDRESSES.has(a)) p.base.set(a, { kind: 'renounced', next: [] });
    else alive.push(a);
  }
  if (!alive.length) return;
  loadNames(p, alive);
  p.stats.codeReads += alive.length;
  const codes = await send(
    p,
    alive.map((a) => ({ method: 'eth_getCode', params: [a, p.tag] })),
  );
  const unread: Base = { kind: 'contract', next: [], note: 'could not be read' };
  const contracts: string[] = [];
  alive.forEach((a, i) => {
    const r = codes[i];
    if (typeof r?.result !== 'string') {
      markFailed(p, a, `eth_getCode for ${a} got no answer: ${errText(r)}`);
      p.base.set(a, unread);
      return;
    }
    const code = r.result.toLowerCase();
    if (code === '0x') p.base.set(a, { kind: 'eoa', next: [] });
    else if (/^0xef0100[0-9a-f]{40}$/.test(code)) p.base.set(a, { kind: 'eoa', delegate: `0x${code.slice(8)}`, next: [] });
    else contracts.push(a);
  });
  const res = await aggregate(
    p,
    contracts.map((target) => ({ target, calls: CONTROLLER.calls })),
  );
  const oz: string[] = [];
  contracts.forEach((a, i) => {
    const err = firstErr(res[i]);
    if (err) {
      markFailed(p, a, err);
      p.base.set(a, unread);
      return;
    }
    const b = classifyContract(res[i]);
    p.base.set(a, b);
    if (b.timelock === 'openzeppelin' && withNext) oz.push(a);
  });
  if (oz.length) await loadProposers(p, oz);
}

/** A Controller for an address already classified, with its own controllers down to `depth` more levels. */
function build(p: ProbeCtx, address: string, role: string, depth: number, label?: string): Controller {
  const b = p.base.get(address);
  if (!b) return { address, kind: 'contract', role, note: 'not classified' };
  const c: Controller = { address, kind: b.kind, role };
  const name = p.names.get(address);
  if (name) c.name = name;
  if (label && b.kind === 'contract') c.label = label;
  if (p.indexed.has(address)) c.indexed = true;
  if (b.delegate) c.delegate = b.delegate;
  if (b.kind === 'safe') Object.assign(c, { threshold: b.threshold, owners: b.owners, ownersTotal: b.ownersTotal, version: b.version, modules: b.modules });
  if (b.kind === 'timelock') Object.assign(c, { delaySec: b.delaySec, timelock: b.timelock });
  for (const k of Object.keys(c) as (keyof Controller)[]) if (c[k] === undefined) delete c[k];
  if (b.note) c.note = b.note;
  if (depth > 0 && b.next.length) {
    const next = b.next.filter((h) => h.address !== address).slice(0, MAX_NEXT);
    if (next.length) c.controllers = next.map((h) => build(p, h.address, h.role, depth - 1));
    if (b.next.some((h) => h.address === address)) c.note = [c.note, 'controls itself'].filter(Boolean).join('; ');
  }
  return c;
}

/** Why a controller tree cannot be reported: the first address in it whose reads got no answer. */
function treeFailure(p: ProbeCtx, c: Controller | null | undefined): string | null {
  if (!c) return null;
  const why = p.failed.get(c.address);
  if (why) return `its controller ${c.address} could not be read (${why})`;
  for (const x of c.controllers ?? []) {
    const w = treeFailure(p, x);
    if (w) return w;
  }
  return null;
}

/* ------------------------------------------------------------------ targets */

type IndexRow = { address: string; status: string | null; proxy_kind: string | null; implementation: string | null; code_size: number | null };
type Target = {
  address: string;
  row: IndexRow | null;
  /** Code read this run (addresses the index cannot vouch for, and every address at a past block). */
  code?: string;
  calls?: CallOut[];
  slots?: { impl: string | null; admin: string | null; beacon: string | null; zosImpl: string | null; zosAdmin: string | null };
  /** The factory that deployed it (core deployments table). */
  deployedBy?: string;
};

/** The block to read at: 'latest' resolves to head - 2 (so every node behind the load balancer has it). */
export async function resolveAt(chainId: number, block: number | 'latest'): Promise<ResolvedBlock> {
  const pool = rpc(chainId);
  if (block === 'latest') {
    const head = await pool.blockNumber();
    const n = Math.max(0, head - 2);
    const b = await pool.block(n);
    return { number: b.number, timestamp: b.timestamp, latest: true };
  }
  let b: { number: number; timestamp: number };
  try {
    b = await pool.block(block);
  } catch (e) {
    // A block past the head is the caller's mistake (often a block number meant for another chain): a 400, not a 502.
    const head = await pool.blockNumber().catch(() => null);
    if (head !== null && block > head) throw Object.assign(new Error(`Block ${block} is past ${getChain(chainId).name}'s head (${head}).`), { status: 400 });
    throw e;
  }
  return { number: b.number, timestamp: b.timestamp, latest: false };
}

/** The Controls of a contract that could not be read: only `error` is meaningful. Never cached. */
export function unreadControls(chainId: number, address: string, at: ResolvedBlock, error: string, probedAt = Math.floor(Date.now() / 1000)): Controls {
  return { ...blankControls(chainId, address, at, 'Could not be read', probedAt), error };
}

/** Controls with nothing found: no controllers, no switch, not a proxy. */
function blankControls(chainId: number, address: string, at: ResolvedBlock, summary: string, probedAt: number, notes: string[] = []): Controls {
  return {
    chainId,
    address,
    summary,
    ownerKind: 'none',
    owner: null,
    admin: null,
    accessControl: null,
    proxyAdmin: null,
    pendingOwner: null,
    factoryAdmin: null,
    paused: null,
    killed: null,
    pausable: false,
    killable: false,
    upgradeable: false,
    proxy: null,
    asOfBlock: at.number,
    asOfTime: at.timestamp,
    latest: at.latest,
    probedAt,
    notes,
  };
}

/**
 * Probe who controls each address at `block` (all on one chain). Every round is batched across the whole list.
 * A contract that could not be read comes back with `error` set (the others are unaffected); this throws only when
 * the block cannot be resolved or `signal` aborts (between rounds and RPC batches).
 */
export async function probeMany(
  chainId: number,
  addresses: string[],
  block: number | 'latest' | ResolvedBlock,
  opts: { signal?: AbortSignal; stats?: ProbeStats } = {},
): Promise<Map<string, Controls>> {
  const out = new Map<string, Controls>();
  const addrs = [...new Set(addresses.filter(isAddress).map(lower))];
  if (!addrs.length) return out;
  const at = typeof block === 'object' ? block : await resolveAt(chainId, block);
  const p: ProbeCtx = {
    chainId,
    block: at,
    tag: hexBlock(at.number),
    signal: opts.signal,
    stats: opts.stats ?? newStats(),
    base: new Map(),
    names: new Map(),
    indexed: new Set(),
    failed: new Map(),
  };
  throwIfAborted(p.signal);

  // What the index knows: proxy kind and implementation (core columns), and the factory that deployed each one.
  const rows = new Map<string, IndexRow>();
  const deployedBy = new Map<string, string>();
  for (const part of chunks(addrs, 400)) {
    const qs = part.map(() => '?').join(',');
    for (const r of stmt(`SELECT address, status, proxy_kind, implementation, code_size FROM contracts WHERE chain_id = ? AND address IN (${qs})`).all(chainId, ...part) as IndexRow[])
      rows.set(r.address, r);
    for (const d of stmt(`SELECT child, factory FROM deployments WHERE chain_id = ? AND child IN (${qs})`).all(chainId, ...part) as { child: string; factory: string }[])
      deployedBy.set(d.child, lower(d.factory));
  }
  const targets: Target[] = addrs.map((a) => ({ address: a, row: rows.get(a) ?? null, deployedBy: deployedBy.get(a) }));
  const known = (t: Target) => !!t.row && t.row.status !== 'nocode' && (t.row.status === 'clone' || (t.row.code_size ?? 0) > 0);
  // At a past block the index cannot vouch for any code: the contract may not have been deployed yet.
  const needsCode = targets.filter((t) => !at.latest || !known(t));
  const needsSlots = targets.filter((t) => !known(t) || UPGRADEABLE_KINDS.has(t.row?.proxy_kind ?? ''));
  const deployers = [...new Set(targets.map((t) => t.deployedBy).filter((f): f is string => !!f))];

  // Round 1: getters, slots, code, factory admins (independent, in parallel).
  const slotNames = ['impl', 'admin', 'beacon', 'zosImpl', 'zosAdmin'] as const;
  const [calls, slotRes, codeRes, facRes] = await Promise.all([
    aggregate(
      p,
      targets.map((t) => ({ target: t.address, calls: TARGET.calls })),
    ),
    (async () => {
      p.stats.storageReads += needsSlots.length * slotNames.length;
      return send(
        p,
        needsSlots.flatMap((t) => slotNames.map((s) => ({ method: 'eth_getStorageAt', params: [t.address, SLOTS[s], p.tag] }))),
      );
    })(),
    (async () => {
      p.stats.codeReads += needsCode.length;
      return send(
        p,
        needsCode.map((t) => ({ method: 'eth_getCode', params: [t.address, p.tag] })),
      );
    })(),
    aggregate(
      p,
      deployers.map((target) => ({ target, calls: FACTORY.calls })),
    ),
  ]);
  targets.forEach((t, i) => {
    t.calls = calls[i];
    const err = firstErr(calls[i]);
    if (err) markFailed(p, t.address, err);
  });
  needsSlots.forEach((t, i) => {
    const v = (k: number) => {
      const r = slotRes[i * slotNames.length + k];
      if (typeof r?.result === 'string') return slotAddress(r.result);
      markFailed(p, t.address, `eth_getStorageAt ${t.address} got no answer: ${errText(r)}`);
      return null;
    };
    t.slots = { impl: v(0), admin: v(1), beacon: v(2), zosImpl: v(3), zosAdmin: v(4) };
  });
  needsCode.forEach((t, i) => {
    const r = codeRes[i];
    if (typeof r?.result === 'string') t.code = r.result.toLowerCase();
    else markFailed(p, t.address, `eth_getCode ${t.address} got no answer: ${errText(r)}`);
  });
  const factoryAdmin = new Map<string, Hop>();
  const readFactories = (list: string[], res: CallOut[][]) =>
    list.forEach((f, i) => {
      const r = res[i];
      const err = firstErr(r);
      if (err) return markFailed(p, f, err);
      if (answersAnything(r[FACTORY.at.canary])) return;
      const admin = wordAddress(got(r[FACTORY.at.admin]));
      const owner = wordAddress(got(r[FACTORY.at.owner]));
      if (admin) factoryAdmin.set(f, { address: admin, role: `admin() of factory ${shortAddr(f)}` });
      else if (owner) factoryAdmin.set(f, { address: owner, role: `owner() of factory ${shortAddr(f)}` });
    });
  readFactories(deployers, facRes);

  // Decode each target's own getters.
  type Own = {
    owner: Hop | null;
    admin: Hop | null;
    pending: Hop | null;
    proxyAdmin: (Hop & { label: string }) | null;
    roleAdmins: Hop[];
    roleCount: number | null;
    accessControl: boolean;
    /** Its factory: what its own factory() getter says (what its code checks), else the factory that deployed it. */
    factory: string | null;
    factoryFromGetter: boolean;
    trusted: boolean;
  };
  const own = new Map<string, Own>();
  for (const t of targets) {
    const r = t.calls ?? [];
    const trusted = !p.failed.has(t.address) && !answersAnything(r[TARGET.at.canary]) && t.code !== '0x';
    const val = (k: string) => (trusted ? got(r[TARGET.at[k]]) : null);
    const a = (k: string) => wordAddress(val(k));
    const ownerAddr = a('owner') ?? a('getOwner');
    const owner = ownerAddr ? { address: ownerAddr, role: a('owner') ? 'owner()' : 'getOwner()' } : null;
    const adminAddr = a('admin');
    const admin = adminAddr ? { address: adminAddr, role: 'admin()' } : null;
    let pending: Hop | null = null;
    const po = a('pendingOwner');
    const fo = a('future_owner');
    const fa = a('future_admin');
    if (po && po !== ZERO) pending = { address: po, role: 'pendingOwner()' };
    else if (fo && fo !== ZERO && fo !== ownerAddr) pending = { address: fo, role: 'future_owner()' };
    else if (fa && fa !== ZERO && fa !== adminAddr) pending = { address: fa, role: 'future_admin()' };
    const s = t.slots;
    let proxyAdmin: Own['proxyAdmin'] = null;
    if (s?.admin) proxyAdmin = { address: s.admin, role: 'EIP-1967 admin slot', label: 'ProxyAdmin' };
    else if (s?.beacon) proxyAdmin = { address: s.beacon, role: 'EIP-1967 beacon slot', label: 'Beacon' };
    else if (s?.zosAdmin) proxyAdmin = { address: s.zosAdmin, role: 'ZeppelinOS admin slot', label: 'ProxyAdmin' };
    // AccessControl: getRoleAdmin(DEFAULT_ADMIN_ROLE) answers; holders listed only when it enumerates role members.
    const countWord = word(val('roleCount'));
    const accessControl = word(val('roleAdmin')) !== null || countWord !== null;
    const roleCount = countWord !== null && countWord <= 1_000_000n ? Number(countWord) : null;
    const roleAdmins: Hop[] = [];
    if (accessControl)
      for (const k of ['roleMember0', 'roleMember1', 'roleMember2']) {
        const m = a(k);
        if (m && m !== ZERO && !roleAdmins.some((h) => h.address === m)) roleAdmins.push({ address: m, role: 'DEFAULT_ADMIN_ROLE' });
      }
    if (roleCount !== null) roleAdmins.splice(Math.min(roleCount, MAX_ROLE_ADMINS));
    const fg = a('factory');
    const factory = fg && fg !== ZERO ? fg : (t.deployedBy ?? null);
    own.set(t.address, { owner, admin, pending, proxyAdmin, roleAdmins, roleCount, accessControl, factory, factoryFromGetter: !!fg && fg !== ZERO, trusted });
  }
  /** Contracts with no admin of their own look to their factory's admin. */
  const usesFactory = (o: Own) => !o.owner && !o.admin && !o.proxyAdmin && !o.accessControl && !!o.factory;

  // Round 1b: factories named only by a factory() getter.
  const more = [...new Set([...own.values()].filter((o) => usesFactory(o) && !deployers.includes(o.factory!)).map((o) => o.factory!))];
  if (more.length)
    readFactories(
      more,
      await aggregate(
        p,
        more.map((target) => ({ target, calls: FACTORY.calls })),
      ),
    );

  // Round 2: level-1 controllers (and the admins of factories, for contracts with no admin of their own).
  const level1 = new Set<string>();
  for (const t of targets) {
    const o = own.get(t.address)!;
    for (const h of [o.owner, o.admin, o.pending, o.proxyAdmin, ...o.roleAdmins]) if (h) level1.add(h.address);
    if (usesFactory(o) && factoryAdmin.has(o.factory!)) level1.add(factoryAdmin.get(o.factory!)!.address);
  }
  await ensureBase(p, level1, true);
  throwIfAborted(p.signal);

  // Round 3: level-2 controllers (classified, not followed further).
  const level2 = new Set<string>();
  for (const a of level1) for (const h of p.base.get(a)?.next ?? []) level2.add(h.address);
  await ensureBase(p, level2, false);
  throwIfAborted(p.signal);

  // Assemble.
  const probedAt = Math.floor(Date.now() / 1000);
  for (const t of targets) {
    const o = own.get(t.address)!;
    const r = t.calls ?? [];
    const notes: string[] = [];
    const noCode = t.code === '0x';
    const delegated = t.code && /^0xef0100[0-9a-f]{40}$/.test(t.code) ? `0x${t.code.slice(8)}` : null;
    if (delegated) notes.push(`An EOA with an EIP-7702 delegation to ${delegated}: whoever holds its key controls it.`);
    if (!o.trusted && !noCode && !p.failed.has(t.address)) notes.push('It answers calls to functions it does not have (a catch-all fallback), so its getters were not trusted.');
    const ok = (k: string) => (o.trusted ? got(r[TARGET.at[k]]) : null);

    const owner = o.owner ? build(p, o.owner.address, o.owner.role, 1) : null;
    const admin = o.admin ? build(p, o.admin.address, o.admin.role, 1) : null;
    const roleAdmins = o.roleAdmins.map((h) => build(p, h.address, h.role, 1));
    const pendingOwner = o.pending ? build(p, o.pending.address, o.pending.role, 0) : null;
    const proxyAdmin = o.proxyAdmin ? build(p, o.proxyAdmin.address, o.proxyAdmin.role, 1, o.proxyAdmin.label) : null;
    const fa = usesFactory(o) ? factoryAdmin.get(o.factory!) : undefined;
    const factoryAdminC = fa ? build(p, fa.address, fa.role, 1) : null;

    // Nothing is reported for a contract when any read it depends on got no answer: a guess would be cached.
    const why =
      p.failed.get(t.address) ??
      (usesFactory(o) && p.failed.has(o.factory!) ? `its factory ${o.factory} could not be read (${p.failed.get(o.factory!)})` : null) ??
      [owner, admin, ...roleAdmins, pendingOwner, proxyAdmin, factoryAdminC].reduce<string | null>((w, c) => w ?? treeFailure(p, c), null);
    if (why) {
      out.set(t.address, unreadControls(chainId, t.address, at, why, probedAt));
      continue;
    }
    if (noCode) {
      // Only read at a past block, or for an address the index does not vouch for.
      out.set(
        t.address,
        known(t)
          ? blankControls(chainId, t.address, at, 'Not deployed at this block', probedAt, [
              `No code at block ${at.number}: the index knows it as a contract, so it was not deployed yet (or had been destroyed by then).`,
            ])
          : blankControls(chainId, t.address, at, 'Not a contract', probedAt, ['No code at this block: an EOA, or a contract that is not deployed yet.']),
      );
      continue;
    }

    const pausedRaw = wordBool(ok('paused'));
    const isPausedRaw = wordBool(ok('isPaused'));
    const killed = wordBool(ok('is_killed'));
    const killDeadline = word(ok('kill_deadline'));
    const paused = pausedRaw ?? isPausedRaw;
    const pausable = pausedRaw !== null || isPausedRaw !== null;
    let killable = killed !== null;
    if (killed !== null && killDeadline !== null && at.timestamp !== null) {
      const when = new Date(Number(killDeadline) * 1000).toISOString().slice(0, 10);
      if (killDeadline <= BigInt(at.timestamp)) {
        killable = false;
        notes.push(`Its kill window closed on ${when}: kill_me() can no longer be called, so it cannot be paused.`);
      } else notes.push(`kill_me() can be called until ${when}.`);
    }
    if (killed === true) notes.push('It is killed (is_killed() is true): most functions are stopped.');
    if (paused === true) notes.push('It is paused right now.');

    const s = t.slots;
    const kind = t.row?.proxy_kind ?? null;
    let proxy: ProxyInfo | null = null;
    let upgradeable = false;
    if (s?.impl || s?.beacon || s?.zosImpl) {
      upgradeable = true;
      proxy = { kind: s.beacon ? 'beacon' : s.impl ? 'eip1967' : 'zos', implementation: s.impl ?? s.zosImpl ?? t.row?.implementation ?? null, ...(s.beacon ? { beacon: s.beacon } : {}) };
      if (!o.proxyAdmin) notes.push('A proxy with no admin slot (UUPS-style): upgrades are authorised by its implementation, usually by owner().');
    } else if (kind === 'eip1167') {
      proxy = { kind, implementation: t.row?.implementation ?? null };
      notes.push(`An EIP-1167 clone of ${t.row?.implementation ?? 'its implementation'}: its code cannot be changed.`);
    } else if (kind === 'etherscan') {
      upgradeable = true;
      proxy = { kind, implementation: t.row?.implementation ?? null };
      notes.push('Etherscan marks it as a proxy, but no standard admin slot was found: who can upgrade it is unknown.');
    } else if (kind && UPGRADEABLE_KINDS.has(kind)) {
      // The index recorded a proxy, but at this block its slots are empty (not initialised yet, or not a standard proxy).
      proxy = { kind, implementation: t.row?.implementation ?? null };
      notes.push(`The index records it as a ${kind} proxy, but its slots are empty at this block.`);
    }

    const accessControl: AccessControlInfo | null = o.accessControl ? { count: o.roleCount, admins: roleAdmins } : null;
    if (accessControl) {
      if (accessControl.count === 0)
        notes.push('No address holds DEFAULT_ADMIN_ROLE (getRoleMemberCount is 0): roles can no longer be granted or revoked. Holders of other roles (pauser, minter, upgrader) keep theirs; they are not listed.');
      else if (accessControl.count === null) notes.push('It uses AccessControl roles but does not list their holders (no getRoleMemberCount), so who holds DEFAULT_ADMIN_ROLE is not known.');
      else if (!roleAdmins.length) notes.push(`getRoleMemberCount says ${accessControl.count} address(es) hold DEFAULT_ADMIN_ROLE, but getRoleMember did not name them.`);
      else if (accessControl.count > roleAdmins.length) notes.push(`${accessControl.count} addresses hold DEFAULT_ADMIN_ROLE; the first ${roleAdmins.length} are listed.`);
    }
    if (pendingOwner) notes.push(`Ownership transfer pending to ${describeController(pendingOwner)} ${pendingOwner.address} (${pendingOwner.role}).`);
    if (factoryAdminC) {
      const whose = o.factoryFromGetter ? `the factory its factory() getter names (${shortAddr(o.factory!)})` : `the factory that deployed it (${shortAddr(o.factory!)})`;
      notes.push(
        killable || pausable || killed !== null || paused !== null
          ? `No admin getter of its own, but it has a ${pausable ? 'pause' : 'kill'} switch: the admin of ${whose}, ${describeController(factoryAdminC)}, is the likely caller.`
          : `No admin of its own; ${whose} is run by ${describeController(factoryAdminC)}. Factory admins often hold parameter powers over what they deploy.`,
      );
    }
    for (const c of [owner, admin, ...roleAdmins, proxyAdmin]) {
      if (c?.kind === 'safe' && c.modules?.length) notes.push(`The Safe ${shortAddr(c.address)} has ${c.modules.length} module(s) enabled; a module can act without the signature threshold.`);
      if (c?.kind === 'eoa' && c.delegate) notes.push(`Its controller ${shortAddr(c.address)} is an EOA delegating to ${c.delegate} (EIP-7702).`);
    }

    const base: Omit<Controls, 'summary' | 'ownerKind'> = {
      chainId,
      address: t.address,
      owner,
      admin,
      accessControl,
      proxyAdmin,
      pendingOwner,
      factoryAdmin: factoryAdminC,
      paused,
      killed,
      pausable,
      killable,
      upgradeable,
      proxy,
      asOfBlock: at.number,
      asOfTime: at.timestamp,
      latest: at.latest,
      probedAt,
      notes,
    };
    const sum = summarize(base);
    if (sum.ownerKind === 'unknown' && !accessControl)
      notes.push(
        `It has a ${pausable ? 'pause' : 'kill'} switch, but no owner(), admin(), role holder or factory admin was found: who can use it was not identified (read its code).`,
      );
    out.set(t.address, { ...base, ...sum });
  }
  return out;
}
