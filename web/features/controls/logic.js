// controls: the browser module's pure helpers (no DOM, no imports), shared by controls.js and run under Node by
// test/controls.test.ts. Everything here reads data that came from the chain or the index: callers escape it.

/** Kinds of control, in triage order: the owner kinds of the 'control' condition, then rows not read. */
export const KINDS = ['eoa', 'safe', 'timelock', 'contract', 'unknown', 'renounced', 'none', 'unread'];
export const OWNER_KINDS = KINDS.filter((k) => k !== 'unread');
export const KIND_LABEL = {
  eoa: 'EOA (one key)',
  safe: 'Safe multisig',
  timelock: 'Timelock',
  contract: 'Other contract',
  unknown: 'Holder unknown',
  renounced: 'Renounced',
  none: 'No admin functions',
  unread: 'Not read',
};
export const KIND_HINT = {
  eoa: 'one private key can act within minutes',
  safe: 'needs its signers to agree',
  timelock: 'changes wait out a delay',
  contract: 'another contract (a DAO, a proxy) decides',
  unknown: 'it has a pause switch or admin roles, but who holds them was not identified',
  renounced: 'nobody can fix it: users have to exit',
  none: 'no owner, admin or switch found',
  unread: 'control not read yet, or the read failed',
};
/** The 'control' condition's owner kinds, as the search field offers them. */
export const OWNER_OPTIONS = [
  ['eoa', 'an EOA (one key)'],
  ['safe', 'a Safe multisig'],
  ['timelock', 'a timelock'],
  ['contract', 'another contract'],
  ['unknown', 'someone not identified'],
  ['renounced', 'nobody (renounced)'],
  ['none', 'no admin functions'],
];
/** EIP-3770 short names the Safe app uses: https://app.safe.global/home?safe=<short>:<address> */
export const SAFE_PREFIX = { 1: 'eth', 10: 'oeth', 137: 'matic', 8453: 'base', 42161: 'arb1' };

const GENERIC = /^(vyper_contract|contract|proxy|unknown)$/i;
const ADDR_RE = /^0x[0-9a-f]{40}$/;

export const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
export const addrOk = (a) => typeof a === 'string' && ADDR_RE.test(a);
export const shortAddr = (a) => {
  const s = String(a ?? '');
  return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
};

/** "45s", "30m", "48h", "7d" */
export function fmtDelay(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 72 * 3600) return `${Math.round(s / 3600)}h`;
  const d = s / 86400;
  return `${Number.isInteger(d) ? d : d.toFixed(1)}d`;
}

/** A controller in a few words: 'EOA', 'Safe 3/5', 'Timelock 48h', 'Renounced', 'PoolProxy', 'Contract 0x4090…9968'. */
export function describe(c) {
  if (!isObj(c)) return '?';
  switch (c.kind) {
    case 'eoa':
      return c.delegate ? 'EOA (7702)' : 'EOA';
    case 'safe':
      return `Safe ${Number(c.threshold) || '?'}/${Number(c.ownersTotal ?? c.owners?.length) || '?'}`;
    case 'timelock':
      return `Timelock ${fmtDelay(c.delaySec)}`;
    case 'renounced':
      return 'Renounced';
    default: {
      const name = typeof c.name === 'string' && c.name && !GENERIC.test(c.name) ? c.name.slice(0, 40) : null;
      return name ?? `${typeof c.label === 'string' ? c.label.slice(0, 20) : 'Contract'} ${shortAddr(c.address)}`;
    }
  }
}

const live = (x) => isObj(x) && x.kind !== 'renounced';

/**
 * In a full controls tree: the controller that answers "who can act" (the server's effectiveController): owner,
 * else admin, else a DEFAULT_ADMIN_ROLE holder, else whoever can upgrade (renounced ones skipped); for a contract with
 * a switch and no admin of its own, the admin of its factory.
 */
export function effective(c) {
  if (!isObj(c)) return null;
  const roleAdmin = isObj(c.accessControl) && Array.isArray(c.accessControl.admins) ? c.accessControl.admins[0] : null;
  const own = [c.owner, c.admin, roleAdmin, c.proxyAdmin].find(live);
  if (own) return own;
  const hasSwitch = c.pausable || c.killable || (c.killed !== null && c.killed !== undefined) || (c.paused !== null && c.paused !== undefined);
  return !c.owner && !c.admin && !c.proxyAdmin && !c.accessControl && live(c.factoryAdmin) && hasSwitch ? c.factoryAdmin : null;
}

/** 'Timelock 48h -> Safe 4/7': a controller and the one that speaks for it. */
export function chainText(c) {
  const order = ['PROPOSER_ROLE', 'admin()', 'owner()', 'DEFAULT_ADMIN_ROLE', 'ownership_admin()', 'emergency_admin()', 'parameter_admin()'];
  const rank = (x) => (order.indexOf(x?.role) < 0 ? order.length : order.indexOf(x.role));
  const next = Array.isArray(c?.controllers) ? [...c.controllers].filter(isObj).sort((a, b) => rank(a) - rank(b))[0] : null;
  return next ? `${describe(c)} -> ${describe(next)}` : describe(c);
}

/**
 * The compact view of a row's controls (row.extras.controls, or a GET /api/controls list entry): the flat shape the
 * server writes, or one derived from a full tree (stored results written before the flat shape). null when absent.
 */
export function rowOf(c) {
  if (!isObj(c)) return null;
  if (typeof c.error === 'string' && c.error) return { summary: 'Could not be read', ownerKind: null, controller: null, controllerKind: null, controllerText: null, paused: null, killed: null, pausable: null, upgradeable: null, asOfBlock: Number(c.asOfBlock) || null, error: c.error };
  if ('controller' in c || 'controllerKind' in c) return c;
  const eff = effective(c);
  return {
    summary: String(c.summary ?? ''),
    ownerKind: c.ownerKind ?? null,
    controller: eff?.address ?? null,
    controllerKind: eff?.kind ?? null,
    controllerText: eff ? chainText(eff) : null,
    paused: c.paused ?? null,
    killed: c.killed ?? null,
    pausable: !!(c.pausable || c.killable),
    upgradeable: !!c.upgradeable,
    asOfBlock: Number(c.asOfBlock) || null,
  };
}

/** The triage bucket of a row view: its owner kind, or 'unread' (not read, or the read failed). */
export const kindOf = (v) => (isObj(v) && !v.error && OWNER_KINDS.includes(v.ownerKind) ? v.ownerKind : 'unread');

/** Value at risk by kind of control, and the controllers holding the most of it. */
export function triage(rows) {
  const buckets = new Map(KINDS.map((k) => [k, { kind: k, rows: 0, usd: 0, paused: 0, pausable: 0, upgradeable: 0 }]));
  const top = new Map();
  let total = 0;
  for (const r of rows) {
    const v = Number(r.totalUsd) || 0;
    total += v;
    const c = rowOf(r.extras?.controls);
    const b = buckets.get(kindOf(c));
    b.rows++;
    b.usd += v;
    if (c?.paused === true || c?.killed === true) b.paused++;
    if (c?.pausable === true) b.pausable++;
    if (c?.upgradeable === true) b.upgradeable++;
    if (c && addrOk(c.controller)) {
      const key = `${r.chainId}:${c.controller}`;
      const t = top.get(key) ?? { chainId: r.chainId, address: c.controller, kind: c.controllerKind, text: c.controllerText ?? '', rows: 0, usd: 0 };
      t.rows++;
      t.usd += v;
      top.set(key, t);
    }
  }
  return {
    total,
    buckets: KINDS.map((k) => buckets.get(k)).filter((b) => b.rows),
    top: [...top.values()].sort((a, b) => b.usd - a.usd || b.rows - a.rows).slice(0, 12),
  };
}

/** Rows that need reading: no controls yet, or the last read failed. */
export function unreadRows(rows) {
  return rows.filter((r) => kindOf(rowOf(r.extras?.controls)) === 'unread' && addrOk(String(r.address).toLowerCase()));
}

export const CSV_HEAD = ['rank', 'chain', 'address', 'name', 'value_usd', 'control', 'summary', 'controller', 'controller_kind', 'controller_chain', 'paused', 'killed', 'pausable', 'upgradeable', 'as_of_block', 'error'];

/** The triage CSV's rows (values only; the caller makes each cell formula-safe). */
export function csvRows(rows) {
  return rows.map((r) => {
    const c = rowOf(r.extras?.controls);
    return [
      r.rank,
      r.chainId,
      r.address,
      r.name,
      (Number(r.totalUsd) || 0).toFixed(2),
      kindOf(c),
      c?.summary,
      c?.controller,
      c?.controllerKind,
      c?.controllerText,
      c?.paused,
      c?.killed,
      c?.pausable,
      c?.upgradeable,
      c?.asOfBlock,
      c?.error,
    ];
  });
}

/** True when a click at (x, y) on a modal dialog element landed outside its box: on the backdrop, not its padding. */
export function outsideBox(rect, x, y) {
  return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
}

/**
 * What a finished controls:refresh job did for the one address the drawer asked it to read again, from the job's
 * result: `{ok: true}` when the address was read; otherwise `{ok: false, error}` with the chain's error when there is
 * one. A refresh whose every read failed still ends 'done' (with failed > 0 and nothing probed), so the job's status
 * alone says nothing about the read.
 */
export function refreshOutcome(result, chainId) {
  const chain = isObj(result) && isObj(result.chains) && isObj(result.chains[String(chainId)]) ? result.chains[String(chainId)] : null;
  const probed = Number((chain ?? result)?.probed ?? 0);
  const failed = Number((chain ?? result)?.failed ?? 0);
  if (probed > 0 && !failed) return { ok: true, error: null };
  const error = typeof chain?.error === 'string' && chain.error.trim() ? chain.error.trim().slice(0, 300) : failed > 0 ? 'the read failed' : 'nothing was read';
  return { ok: false, error };
}

/**
 * The toast after the triage's "Read them now", worded by what its refresh jobs read (each job's refreshOutcome): an
 * error with the cause when nothing was read (a job ends 'done' even when every read failed), "N of M" when only some
 * were, ok when all were.
 */
export function probeToast({ filled, asked, errors }) {
  const rows = (n) => `${n} ${n === 1 ? 'row' : 'rows'}`;
  const first = Array.isArray(errors) && errors.length ? errors[0] : null;
  if (!(filled > 0)) return { msg: `Could not read control: ${first ?? 'nothing was read'}`, kind: 'error' };
  if (filled < asked) return { msg: `Read control for ${filled} of ${rows(asked)}${first ? ` (${first})` : ''}`, kind: 'info' };
  return { msg: `Read control for ${rows(filled)}`, kind: 'ok' };
}

/**
 * One short sentence for screen readers after a read the user asked for (Show, a block change, Refresh): what was
 * read and at which block. `fmt` formats the block number (the app passes num()).
 */
export function statusLine(c, fmt = String) {
  if (!isObj(c)) return '';
  const at = c.latest ? `now (block ${fmt(c.asOfBlock)})` : `at block ${fmt(c.asOfBlock)}`;
  const flags = [c.killed === true ? 'killed' : c.paused === true ? 'paused' : '', c.pausable || c.killable ? 'pausable' : '', c.upgradeable ? 'upgradeable' : ''].filter(Boolean);
  return `Control read ${at}: ${String(c.summary ?? 'unknown')}${flags.length ? `, ${flags.join(', ')}` : ''}.`;
}
