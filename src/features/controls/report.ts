/** Plain-text views of control data for the CLI, and the triage roll-up shared with the job result. */
import { chainLabel } from '../../chains.ts';
import { chainText, describeController, effectiveController, fmtDelay, type Controller, type Controls, type OwnerKind } from './probe.ts';

/** Triage buckets: the owner kinds, plus 'unread' for rows whose control was not read. */
export type TriageKind = OwnerKind | 'unread';

const KIND_TEXT: Record<TriageKind, string> = {
  eoa: 'EOA (one key)',
  safe: 'Safe multisig',
  timelock: 'Timelock',
  contract: 'Other contract',
  unknown: 'Holder unknown',
  renounced: 'Renounced',
  none: 'No admin functions',
  unread: 'Not read',
};

/**
 * Text safe to print on a terminal: names, labels and notes come from chain data and the index (attacker-controlled),
 * and an escape sequence in them could recolour the output, add a hyperlink or move the cursor over the summary.
 * Removes C0 and C1 control characters, DEL and bidirectional overrides.
 */
export const termSafe = (s: unknown): string => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, '');

/** Lines joined for the terminal, every line made safe (our own text has no control characters to lose). */
const printable = (lines: string[]) => `${lines.map(termSafe).join('\n')}\n`;

function controllerLines(c: Controller, indent: string): string[] {
  const lines: string[] = [];
  let head = `${describeController(c)}  ${c.address}  via ${c.role}`;
  if (c.kind === 'contract' && c.name) head += `  (${c.name})`;
  if (c.kind === 'timelock') head += `  [${c.timelock === 'compound' ? 'Compound-style' : 'OpenZeppelin'} timelock, minimum delay ${fmtDelay(c.delaySec)}]`;
  if (c.kind === 'safe' && c.version) head += `  [Safe ${c.version}]`;
  if (c.delegate) head += `  [EIP-7702 delegation to ${c.delegate}]`;
  lines.push(`${indent}${head}`);
  if (c.kind === 'safe') {
    lines.push(`${indent}  signers (${c.threshold} of ${c.ownersTotal ?? c.owners?.length ?? 0} must sign):`);
    for (const o of c.owners ?? []) lines.push(`${indent}    ${o}`);
    if ((c.ownersTotal ?? 0) > (c.owners?.length ?? 0)) lines.push(`${indent}    … and ${(c.ownersTotal ?? 0) - (c.owners?.length ?? 0)} more`);
    if (c.modules?.length) lines.push(`${indent}  modules: ${c.modules.join(', ')}`);
  }
  if (c.note) lines.push(`${indent}  note: ${c.note}`);
  for (const n of c.controllers ?? []) {
    const sub = controllerLines(n, `${indent}    `);
    sub[0] = `${indent}  ↳ ${sub[0].trimStart()}`;
    lines.push(...sub);
  }
  return lines;
}

/** A readable report of one contract's controls (terminal-safe). */
export function formatControls(c: Controls, name?: string | null): string {
  const out: string[] = [];
  const when = c.asOfTime ? new Date(c.asOfTime * 1000).toISOString().replace('.000Z', 'Z') : '';
  out.push(`${c.address}${name ? `  ${termSafe(name).slice(0, 80)}` : ''}`);
  out.push(`${chainLabel(c.chainId)}, block ${c.asOfBlock}${c.latest ? ' (latest)' : ''}${when ? `, ${when}` : ''}`);
  out.push('');
  out.push(`Summary      ${c.summary}`);
  if (c.error) {
    out.push(`! could not be read: ${c.error}`);
    return printable(out);
  }
  const state = c.killed ? 'KILLED' : c.paused ? 'PAUSED' : c.paused === false || c.killed === false ? 'running (not paused)' : 'no pause state found';
  out.push(`State        ${state}`);
  out.push(`Pause        ${c.pausable ? 'pausable (paused()/isPaused() found)' : 'no paused()/isPaused() getter'}${c.killed !== null ? `; ${c.killable ? 'killable (is_killed())' : 'kill switch present but no longer usable'}` : ''}`);
  out.push(`Upgradeable  ${c.upgradeable ? `yes${c.proxy ? ` (${c.proxy.kind} proxy -> ${c.proxy.implementation ?? 'unknown implementation'})` : ''}` : c.proxy ? `no (${c.proxy.kind} -> ${c.proxy.implementation})` : 'no'}`);
  const ac = c.accessControl;
  if (ac) out.push(`Roles        AccessControl; DEFAULT_ADMIN_ROLE held by ${ac.count === null ? 'addresses it does not list' : ac.count === 0 ? 'nobody' : `${ac.count} address(es)`}`);
  const roles: [string, Controller | null][] = [
    ['Owner', c.owner],
    ['Admin', c.admin],
    ...(ac?.admins ?? []).map((x): [string, Controller] => ['Role admin', x]),
    ['Proxy admin', c.proxyAdmin],
    ['Pending', c.pendingOwner],
    ['Factory', c.factoryAdmin],
  ];
  for (const [label, ctl] of roles) {
    if (!ctl) continue;
    const lines = controllerLines(ctl, '');
    out.push(`${label.padEnd(12)} ${lines[0]}`);
    for (const l of lines.slice(1)) out.push(`${''.padEnd(13)}${l}`);
  }
  if (c.notes.length) {
    out.push('');
    for (const n of c.notes) out.push(`- ${n}`);
  }
  return printable(out);
}

export type TriageBucket = { kind: TriageKind; label: string; rows: number; usd: number; paused: number; pausable: number; upgradeable: number };
export type TopController = { address: string; chainId: number; text: string; kind: string; rows: number; usd: number };

/** Value at risk by kind of control, and the controllers that hold the most of it. */
export function triage(rows: { chainId: number; address: string; totalUsd?: number; controls: Controls | null }[]): { buckets: TriageBucket[]; top: TopController[]; totalUsd: number } {
  const order: TriageKind[] = ['eoa', 'safe', 'timelock', 'contract', 'unknown', 'renounced', 'none', 'unread'];
  const buckets = new Map<string, TriageBucket>(order.map((k) => [k, { kind: k, label: KIND_TEXT[k], rows: 0, usd: 0, paused: 0, pausable: 0, upgradeable: 0 }]));
  const top = new Map<string, TopController>();
  let totalUsd = 0;
  for (const r of rows) {
    const usd = Number(r.totalUsd) || 0;
    totalUsd += usd;
    const c = r.controls && !r.controls.error ? r.controls : null;
    const b = buckets.get(c && buckets.has(c.ownerKind) ? c.ownerKind : 'unread')!;
    b.rows++;
    b.usd += usd;
    if (c?.paused || c?.killed) b.paused++;
    if (c?.pausable || c?.killable) b.pausable++;
    if (c?.upgradeable) b.upgradeable++;
    const eff = c ? effectiveController(c) : null;
    if (eff) {
      const key = `${r.chainId}:${eff.address}`;
      const t = top.get(key) ?? { address: eff.address, chainId: r.chainId, text: chainText(eff), kind: eff.kind, rows: 0, usd: 0 };
      t.rows++;
      t.usd += usd;
      top.set(key, t);
    }
  }
  return {
    buckets: order.map((k) => buckets.get(k)!).filter((b) => b.rows > 0),
    top: [...top.values()].sort((a, b) => b.usd - a.usd || b.rows - a.rows).slice(0, 15),
    totalUsd,
  };
}

const money = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(0)}`);

/** The triage table for the terminal (terminal-safe). */
export function formatTriage(t: ReturnType<typeof triage>): string {
  const lines = ['Control            rows       value  share  paused  pausable  upgradeable'];
  for (const b of t.buckets)
    lines.push(
      `${b.label.padEnd(18)} ${String(b.rows).padStart(5)}  ${money(b.usd).padStart(10)}  ${(t.totalUsd > 0 ? `${Math.round((100 * b.usd) / t.totalUsd)}%` : '-').padStart(5)}  ${String(b.paused).padStart(6)}  ${String(b.pausable).padStart(8)}  ${String(b.upgradeable).padStart(11)}`,
    );
  if (t.top.length) {
    lines.push('', 'Controllers holding the most value');
    for (const c of t.top.slice(0, 10)) lines.push(`  ${c.address}  ${termSafe(c.text).padEnd(44)}  ${String(c.rows).padStart(5)} rows  ${money(c.usd)}`);
  }
  return printable(lines);
}
