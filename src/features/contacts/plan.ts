/**
 * The notification plan: the rows of a stored result grouped by team, with each team's contacts and summed value,
 * so one message covers every deployment a team runs. Built from the database only (the contacts resolved now, not
 * the ones stored with the result, so lookups made since the query count).
 *
 * A group is one team identity (resolve.ts TeamRef.key): a trusted name key ("curve", from the registry or Blockscout),
 * an exact self-declared domain ("domain:curve.money"), or a cluster address. Its `contacts` are the team's own
 * channels only (scope 'team'). What a single contract declares about itself (its @custom:security-contact, the
 * security.txt of a domain only it names) stays with that contract, in `declared` and on the row: anyone can deploy
 * verified code that matches a signature and declares an address of their own, so such a contact must never receive a
 * report meant for a whole team.
 */
import zlib from 'node:zlib';
import { stmt } from '../../db/db.ts';
import * as engine from '../../query/engine.ts';
import { Resolver, YIELD_EVERY, yieldNow, type ContactsInfo, type SecurityTxtInfo, type TeamRef } from './resolve.ts';
import { mergeContacts, stripControls, type Contact, type ContactKind } from './util.ts';

export type PlanRow = {
  rank: number;
  chainId: number;
  address: string;
  name: string | null;
  totalUsd: number;
  match: string;
  confidence: ContactsInfo['confidence'];
  reachable: boolean;
  deployer: string | null;
  factory: string | null;
  /** What this contract alone declares (scope 'contract'): it reaches whoever deployed it, not the team. */
  declared: { kind: ContactKind; value: string; source: string }[];
};

/** A contact one or more contracts of the group declare for themselves, with the contracts that declare it. */
export type PlanDeclared = { kind: ContactKind; value: string; source: string; verifiedAt: number | null; count: number; rows: string[] };

export type PlanGroup = {
  /** The team key ("curve", "deployer:0x…"), or "unknown". */
  key: string;
  team: ContactsInfo['team'];
  /** Names the same key went by across rows ("Curve.fi", "Curve"). */
  aliases: string[];
  count: number;
  totalUsd: number;
  chains: number[];
  confidence: ContactsInfo['confidence'];
  reachable: boolean;
  /** The team's own channels only (registry, curated sources, security.txt of the team's domains). */
  contacts: Contact[];
  /** Contacts single contracts declare for themselves; never merged into `contacts`. */
  declared: PlanDeclared[];
  /** The team's own security.txt files. */
  securityTxt: SecurityTxtInfo[];
  related: TeamRef[];
  rows: PlanRow[];
};

export type Plan = {
  commitment: { id: string; listHash: string | null; generatedAt: number | null; label: string | null; chains: number[]; blocks: Record<string, number | null> };
  summary: { rows: number; teams: number; unknownRows: number; unreachableRows: number; totalUsd: number; reachableUsd: number; pendingRows: number };
  groups: PlanGroup[];
};

type StoredRow = { rank?: number; chainId?: number; address?: string; name?: string | null; totalUsd?: number; match?: string; implementation?: string | null; factory?: string | null; securityContact?: string | null };
type Stored = { result?: { query?: { label?: string }; chains?: number[]; blocks?: Record<string, number | null>; block?: number | null; generatedAt?: number; commitment?: { listHash?: string }; results?: StoredRow[] } };

export type LoadedRow = StoredRow & { rank: number; chainId: number; address: string };

/**
 * A stored result as the engine reads it (readCommitment: plain or brotli-compressed rows); a direct read of the
 * row when the engine predates that helper.
 */
function readStored(id: string): Stored | null {
  const read = (engine as { readCommitment?: (id: string) => unknown }).readCommitment;
  try {
    if (typeof read === 'function') return (read(id) as Stored | null) ?? null;
    const row = stmt('SELECT * FROM commitments WHERE id = ?').get(id) as { results: string; results_br?: Uint8Array | null } | undefined;
    if (!row) return null;
    return JSON.parse(row.results_br ? zlib.brotliDecompressSync(row.results_br).toString('utf8') : row.results) as Stored;
  } catch {
    return null;
  }
}

/** The rows of a stored result (Ethereum for results stored before multi-chain), or null when the id is unknown. */
export function loadCommitment(id: string): { rows: LoadedRow[]; meta: Plan['commitment'] } | null {
  if (!/^[0-9a-f]{16}$/.test(id)) return null;
  const parsed = readStored(id);
  if (!parsed) return null;
  const r = parsed.result ?? {};
  const chains = Array.isArray(r.chains) && r.chains.length ? r.chains : [1];
  const rows = (Array.isArray(r.results) ? r.results : [])
    .filter((x) => x && typeof x.address === 'string' && /^0x[0-9a-f]{40}$/.test(x.address))
    .map((x, i) => ({ ...x, rank: Number(x.rank) || i + 1, chainId: Number(x.chainId) || 1, address: x.address as string }));
  return {
    rows,
    meta: {
      id,
      listHash: r.commitment?.listHash ?? null,
      generatedAt: r.generatedAt ?? null,
      label: typeof r.query?.label === 'string' ? r.query.label.slice(0, 120) : null,
      chains,
      blocks: r.blocks ?? { [String(chains[0])]: r.block ?? null },
    },
  };
}

const CONF = { high: 0, medium: 1, low: 2 } as const;

/**
 * Group the rows of a stored result by team. null when the commitment is unknown. Yields to the event loop every 250
 * rows, so a 5,000-row plan never holds up the server's other requests for all of it.
 */
export async function buildPlan(id: string): Promise<Plan | null> {
  const c = loadCommitment(id);
  if (!c) return null;
  const R = new Resolver();
  const groups = new Map<string, PlanGroup>();
  let unknownRows = 0;
  let unreachableRows = 0;
  let pendingRows = 0;
  let totalUsd = 0;
  let reachableUsd = 0;
  let n = 0;
  for (const row of c.rows) {
    if (n++ > 0 && n % YIELD_EVERY === 0) await yieldNow();
    const info = R.resolve(row.chainId, row.address, { implementation: row.implementation, factory: row.factory, securityContact: row.securityContact });
    const usd = Number(row.totalUsd) || 0;
    totalUsd += usd;
    if (!info.team) unknownRows++;
    if (!info.reachable) unreachableRows++;
    else reachableUsd += usd;
    if (info.pending.length) pendingRows++;
    const key = info.team?.key ?? 'unknown';
    let g = groups.get(key);
    if (!g) {
      g = { key, team: info.team, aliases: [], count: 0, totalUsd: 0, chains: [], confidence: 'low', reachable: false, contacts: [], declared: [], securityTxt: [], related: [], rows: [] };
      groups.set(key, g);
    }
    if (info.team && !g.aliases.includes(info.team.name)) g.aliases.push(info.team.name);
    // Prefer the strongest source's view of the team as the group's name (manual over Blockscout over clusters).
    if (info.team && g.team && rankSource(info.team.source) < rankSource(g.team.source)) g.team = info.team;
    g.count++;
    g.totalUsd += usd;
    if (!g.chains.includes(row.chainId)) g.chains.push(row.chainId);
    if (CONF[info.confidence] < CONF[g.confidence] || g.count === 1) g.confidence = info.confidence;
    g.reachable ||= info.reachable;
    // Only the team's own channels join the group; what one contract declares for itself stays with that contract.
    const own = info.contacts.filter((x) => x.scope === 'contract');
    g.contacts = mergeContacts([...g.contacts, ...info.contacts.filter((x) => x.scope !== 'contract')], 20);
    for (const x of own) {
      const d = g.declared.find((y) => y.kind === x.kind && y.value.toLowerCase() === x.value.toLowerCase());
      if (d) {
        d.count++;
        if (d.rows.length < 10 && !d.rows.includes(row.address)) d.rows.push(row.address);
      } else if (g.declared.length < 20) g.declared.push({ kind: x.kind, value: x.value, source: x.source, verifiedAt: x.verifiedAt, count: 1, rows: [row.address] });
    }
    // Several domains often serve one file (curve.fi and curve.finance both end at www.curve.finance): list it once.
    const txt = info.securityTxt;
    if (txt && txt.scope !== 'contract' && !g.securityTxt.some((s) => (s.url ?? s.domain) === (txt.url ?? txt.domain))) g.securityTxt.push(txt);
    // Related teams are named by trusted sources only: a domain one contract declares is shown with that contract.
    for (const t of info.related)
      if (t.source !== 'security-contact' && t.key !== key && !g.related.some((x) => x.key === t.key) && g.related.length < 5) g.related.push(t);
    g.rows.push({
      rank: row.rank,
      chainId: row.chainId,
      address: row.address,
      name: typeof row.name === 'string' ? row.name.slice(0, 120) : null,
      totalUsd: usd,
      match: String(row.match ?? ''),
      confidence: info.confidence,
      reachable: info.reachable,
      deployer: info.deployer,
      factory: info.factory,
      declared: own.slice(0, 5).map((x) => ({ kind: x.kind, value: x.value, source: x.source })),
    });
  }
  const list = [...groups.values()].sort((a, b) => (a.key === 'unknown' ? 1 : 0) - (b.key === 'unknown' ? 1 : 0) || b.totalUsd - a.totalUsd || b.count - a.count);
  return {
    commitment: c.meta,
    summary: {
      rows: c.rows.length,
      teams: list.filter((g) => g.key !== 'unknown').length,
      unknownRows,
      unreachableRows,
      totalUsd,
      reachableUsd,
      pendingRows,
    },
    groups: list,
  };
}

const rankSource = (s: string) => ({ manual: 0, blockscout: 1, 'security-contact': 2, deployer: 3 })[s] ?? 4;

const usd = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${Math.round(n)}`);
/** Untrusted text inside Markdown: no control characters (terminal escapes), no markup, no tables broken, no links. */
const md = (s: unknown) =>
  stripControls(s)
    .replace(/[\\`*_{}[\]()<>#+!|~]/g, (c) => `\\${c}`)
    .slice(0, 300);
const day = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : '');

/** The plan as Markdown, to paste into an advisory draft or a ticket. Every untrusted value is escaped. */
export function planMarkdown(p: Plan): string {
  const out: string[] = [];
  out.push(`# Notification plan for list ${p.commitment.id}`);
  out.push('');
  if (p.commitment.label) out.push(`Signature: ${md(p.commitment.label)}`);
  out.push(
    `List hash \`${p.commitment.listHash ?? ''}\` · generated ${day(p.commitment.generatedAt)} · ${p.summary.rows} deployments · ${usd(p.summary.totalUsd)} at risk · ${p.summary.teams} teams`,
  );
  out.push(`Reachable: ${usd(p.summary.reachableUsd)} of ${usd(p.summary.totalUsd)}; ${p.summary.unreachableRows} deployments have no contact route yet; ${p.summary.unknownRows} have no team.`);
  p.groups.forEach((g, i) => {
    out.push('');
    const name = g.team ? md(g.team.name) : 'Unknown team';
    out.push(`## ${i + 1}. ${name}: ${usd(g.totalUsd)} across ${g.count} deployment${g.count === 1 ? '' : 's'} (confidence ${g.confidence})`);
    if (g.team) out.push(`Team from ${g.team.source}${g.team.via !== 'self' && g.team.via !== 'exact' ? ` (via ${g.team.via})` : ''}${g.aliases.length > 1 ? `; also named ${g.aliases.slice(1).map(md).join(', ')}` : ''}.`);
    if (g.related.length) out.push(`Also involved: ${g.related.map((t) => `${md(t.name)} (${t.source}, via ${t.via})`).join('; ')}.`);
    out.push('');
    if (g.contacts.length) {
      out.push("Contacts (the team's own channels):");
      for (const c of g.contacts) out.push(`- ${c.kind}: ${md(c.value)} (${c.source}${c.verifiedAt ? `, ${day(c.verifiedAt)}` : ''}${c.note ? `, ${md(c.note)}` : ''})`);
    } else out.push("Contacts: none of the team's own known yet.");
    for (const s of g.securityTxt) out.push(`security.txt: ${md(s.url ?? s.domain)}${s.expires ? ` (expires ${md(s.expires)}${s.expired ? ', EXPIRED' : ''})` : ' (no Expires)'}${s.canonicalMismatch ? ', Canonical mismatch' : ''}`);
    if (g.declared.length) {
      out.push('');
      out.push('Declared by single contracts only (unverified: each reaches whoever deployed that contract, not the team; do not send them the team-wide report):');
      for (const x of g.declared)
        out.push(`- ${x.kind}: ${md(x.value)} (${x.source}; declared by ${x.count} contract${x.count === 1 ? '' : 's'}: ${x.rows.join(', ')}${x.count > x.rows.length ? ', …' : ''})`);
    }
    out.push('');
    out.push('| # | Chain | Address | Name | Value | Match |');
    out.push('|---:|---:|---|---|---:|---|');
    for (const r of g.rows) out.push(`| ${r.rank} | ${r.chainId} | ${r.address} | ${md(r.name ?? '')} | ${usd(r.totalUsd)} | ${md(r.match)} |`);
  });
  out.push('');
  return out.join('\n');
}

/** One CSV cell: control characters removed, quoted when needed, spreadsheet formulas neutralised. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : stripControls(v);
  if (/^\s*[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The plan as CSV: one line per deployment, with its team, the team's own contacts, and (separately) what that one
 * contract declares for itself.
 */
export function planCsv(p: Plan): string {
  const head = ['team', 'team_key', 'team_source', 'team_confidence', 'team_value_usd', 'rank', 'chain', 'address', 'name', 'value_usd', 'match', 'reachable', 'team_contacts', 'security_txt', 'declared_by_this_contract_only'];
  const lines = [head.join(',')];
  for (const g of p.groups) {
    const contacts = g.contacts.map((c) => `${c.kind}:${c.value}`).join(' | ');
    const txt = g.securityTxt.map((s) => s.url ?? s.domain).join(' | ');
    for (const r of g.rows)
      lines.push(
        [
          g.team?.name ?? '',
          g.key,
          g.team?.source ?? '',
          g.confidence,
          g.totalUsd.toFixed(2),
          r.rank,
          r.chainId,
          r.address,
          r.name ?? '',
          r.totalUsd.toFixed(2),
          r.match,
          r.reachable ? 'yes' : 'no',
          contacts,
          txt,
          r.declared.map((c) => `${c.kind}:${c.value}`).join(' | '),
        ]
          .map(csvCell)
          .join(','),
      );
  }
  lines.push(`# notification plan for list ${p.commitment.id} (hash ${p.commitment.listHash ?? ''})`);
  return lines.join('\n');
}
