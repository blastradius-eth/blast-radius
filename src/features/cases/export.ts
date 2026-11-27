/**
 * Exports: the full private record (JSON, Markdown) and the public log (JSON, Markdown).
 *
 * The public log is safe to publish at any time:
 *  - before disclosure (status draft, notifying or mitigating) it holds only the committed list hashes, the number of
 *    targets, and the timeline of entry kinds, times and hashes. No title, summary, notes, addresses or contacts.
 *  - from disclosure on, it holds the full log with every private field (summary, notes, contact addresses, replies,
 *    team names) replaced by its salted commitment, plus the targets' public facts. The entry hashes are the same
 *    ones published before, and anyone can recompute them (chain.ts).
 * The case summary, target notes, contacts and controls never appear in it.
 */
import { httpError } from '../../core/registry.ts';
import { now } from '../../db/db.ts';
import { chainLabel } from '../../chains.ts';
import { GENESIS, committedBody, type Body } from './chain.ts';
import { caseMetrics } from './metrics.ts';
import {
  PUBLIC_STATUSES,
  allEntries,
  caseSources,
  caseView,
  getCaseBySlug,
  listTargets,
  requireCase,
  sourceCanonical,
  targetCounts,
  verifyCase,
  type CaseRow,
  type TargetView,
} from './model.ts';

export const HASHING =
  'hash = sha256(canonicalJson({ caseId, seq, at, actor, kind, target, body, prev })), where prev is the previous entry\'s hash (64 zeros for entry 1), canonicalJson sorts object keys and drops undefined members (src/util/json.ts), and each private field of body is replaced by {"$private": sha256(canonicalJson({ salt, value }))}.';

/* ------------------------------------------------------------------ formatting helpers */

const iso = (t: number | null | undefined) => (typeof t === 'number' && t > 0 ? new Date(t * 1000).toISOString().replace('.000Z', 'Z') : '');
const usd = (n: number | null | undefined) => {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
};
const dur = (s: number | null) => {
  if (s === null) return 'n/a';
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86_400 * 2) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86_400).toFixed(1)} days`;
};

/**
 * Characters untrusted text must never carry into an export or a terminal: C0 and C1 controls (terminal escape
 * sequences), zero-width characters and the byte-order mark, line and paragraph separators, and the bidirectional
 * overrides and isolates (U+202A-U+202E, U+2066-U+2069), which make a line read differently from what it holds (a
 * contract name with U+202E reverses the rest of its table row).
 */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_KEEP_LINES = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

/**
 * Untrusted text (contract names, titles, notes) as inert inline Markdown: one line, with every character that could
 * start inline syntax (emphasis, code, links, images), HTML or an entity, or split a table cell backslash-escaped,
 * and the triggers of GFM autolinks broken (http:, www., @), so nothing becomes a link, image, tag or extra cell.
 * Control, zero-width and bidirectional-override characters are removed (UNSAFE).
 */
export function md(v: unknown, max = 500): string {
  const s = String(v ?? '')
    .replace(UNSAFE, ' ')
    .trim()
    .slice(0, max);
  return s
    .replace(/[\\`*_{}[\]()#+!|<>&~@]/g, (c) => `\\${c}`)
    .replace(/\b(https?|ftp|mailto):/gi, '$1\\:')
    .replace(/\b(www)\./gi, '$1\\.');
}

/** Multi-line untrusted text as an indented code block: shown literally, and no line can leave the block. */
export function mdBlock(v: unknown, maxLines = 400): string {
  return String(v ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(UNSAFE_KEEP_LINES, ' ')
    .replace(/\t/g, '  ')
    .split('\n')
    .slice(0, maxLines)
    .map((l) => `    ${l}`)
    .join('\n');
}

/** How describeBody writes one untrusted value: md() for Markdown, plain() for a terminal or plain text. */
export type Fmt = (v: unknown, max?: number) => string;

/** Untrusted text as one plain line (no Markdown escaping): control, zero-width and bidirectional-override characters removed. */
export const plain: Fmt = (v, max = 500) =>
  String(v ?? '')
    .replace(UNSAFE, ' ')
    .trim()
    .slice(0, max);

/** A body value for a log line: private commitments as "(private)", [from, to] pairs as "from → to". */
function brief(v: unknown, f: Fmt): string {
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Record<string, unknown>).$private === 'string') return '(private)';
  if (Array.isArray(v) && v.length === 2 && v.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x))) return `${f(v[0] ?? '—', 120)} → ${f(v[1] ?? '—', 120)}`;
  if (v === null) return '—';
  if (['string', 'number', 'boolean'].includes(typeof v)) return f(v, 300);
  return f(JSON.stringify(v), 300);
}

/**
 * One line describing an entry's body. Long lists are summarised. Markdown-safe by default; pass plain for text
 * that is not Markdown (the CLI), which would otherwise show the escaping backslashes.
 */
export function describeBody(kind: string, body: Body | null, f: Fmt = md): string {
  if (!body) return '(unreadable body)';
  if (kind === 'targets-added') return `${f(body.count, 12)} targets${body.listHash ? ` from list ${f(body.listHash, 64)}` : ''}`;
  if (kind === 'case-created') {
    const sources = Array.isArray(body.sources) ? body.sources : [];
    const lists = sources.map((s: any) => f(s?.listHash, 64)).join(', ');
    const rest = Object.entries(body)
      .filter(([k]) => k !== 'sources')
      .map(([k, v]) => `${f(k, 40)}: ${brief(v, f)}`)
      .join('; ');
    return `${rest}${lists ? `; list ${lists}` : ''}`;
  }
  return Object.entries(body)
    .map(([k, v]) => `${f(k, 40)}: ${brief(v, f)}`)
    .join('; ');
}

/* ------------------------------------------------------------------ private exports */

/** The full private record: case, sources, metrics, every target (notes, contacts, controls), every entry with its salts. */
export function privateExport(caseId: string) {
  const c = caseView(requireCase(caseId));
  const entries = allEntries(caseId);
  const targets = listTargets(caseId, { limit: 5000 }).targets;
  return {
    format: 'blast-radius-case',
    version: 1,
    private: true,
    exportedAt: now(),
    case: c,
    metrics: caseMetrics(caseId),
    targets,
    // when the targets' contacts were read from the contacts feature, and how many still had lookups pending then
    contactsRead: contactsAsOf(targets),
    log: entries.map((e) => ({ seq: e.seq, at: e.at, actor: e.actor, kind: e.kind, target: e.target, body: e.body, salts: e.salts, prev: e.prev, hash: e.hash })),
    verify: verifyCase(caseId),
    hashing: HASHING,
    // Each source list's canonical commitment string (sha256 of it = the list hash): proof of what the list held,
    // kept even after the core prunes the stored result.
    lists: c.sources.map((s) => ({ commitmentId: s.commitmentId, listHash: s.listHash, canonical: sourceCanonical(s.listHash) })),
  };
}

/**
 * A target's contacts for the Markdown table: the routes first (what one contract declares for itself marked, a website
 * marked), "none known" when there is none, and the lookups that were still pending when they were read.
 */
function contactCell(t: TargetView): string {
  const list = t.contacts?.list ?? [];
  const pending = t.contacts?.pending?.length ? ' (lookups pending)' : '';
  if (!list.length) return t.contacts ? `none known${pending}` : '';
  return `${list
    .slice(0, 4)
    .map((x) => `${md(x.value, 120)}${x.scope === 'contract' ? ' (declared by this contract)' : x.note === 'website' ? ' (website)' : ''}`)
    .join(', ')}${list.length > 4 ? `, and ${list.length - 4} more` : ''}${pending}`;
}

/** When the targets' contacts were read: the oldest and newest times, and how many still had lookups pending then. */
export function contactsAsOf(targets: TargetView[]): { oldest: number | null; newest: number | null; pending: number; unknown: number } {
  let oldest: number | null = null;
  let newest: number | null = null;
  let pending = 0;
  let unknown = 0;
  for (const t of targets) {
    const a = t.contacts?.asOf;
    if (typeof a === 'number' && a > 0) {
      oldest = oldest === null ? a : Math.min(oldest, a);
      newest = newest === null ? a : Math.max(newest, a);
    } else if (t.contacts) unknown++;
    if (t.contacts?.pending?.length || t.contacts?.job) pending++;
  }
  return { oldest, newest, pending, unknown };
}

export function privateMarkdown(caseId: string): string {
  const x = privateExport(caseId);
  const c = x.case;
  const m = x.metrics;
  const out: string[] = [];
  out.push(`# ${md(c.title, 200)}`, '');
  out.push('> PRIVATE: embargoed vulnerability information. Do not share outside the response team.', '');
  out.push(`- Case: ${md(c.id)}`);
  out.push(`- Severity: ${md(c.severity)} · Status: ${md(c.status)}`);
  out.push(`- Opened: ${iso(c.createdAt)} · Updated: ${iso(c.updatedAt)}${c.disclosedAt ? ` · Disclosed: ${iso(c.disclosedAt)}` : ''}${c.closedAt ? ` · Closed: ${iso(c.closedAt)}` : ''}`);
  out.push(`- Embargo until: ${c.embargoUntil ? iso(c.embargoUntil) : 'not set'}`);
  out.push(`- Public log slug: ${md(c.publicSlug)}`);
  out.push(`- Log: ${c.log.entries} entries, head ${md(c.log.head)} · chain ${x.verify.ok ? 'verified' : `BROKEN at entry ${x.verify.firstBroken?.seq}: ${md(x.verify.firstBroken?.reason ?? '')}`}`, '');
  if (c.summary) out.push('## Summary (private)', '', mdBlock(c.summary), '');
  out.push('## Source lists', '');
  if (!c.sources.length) out.push('None: targets were added by address.', '');
  for (const s of c.sources)
    out.push(
      `- ${md(s.commitmentId)}: list hash ${md(s.listHash)}, ${s.count} rows, generated ${iso(s.generatedAt)}, blocks ${md(JSON.stringify(s.blocks))}${s.version ? `, commitment v${s.version}` : ''}${s.partial ? ', PARTIAL list (may be missing matches)' : ''}`,
    );
  if (c.sources.length) out.push('', 'The JSON export carries each list\'s canonical commitment string: its sha256 is the list hash.');
  out.push('', '## Metrics', '');
  out.push(`- Targets: ${m.targets} (${Object.entries(m.byStatus).filter(([, n]) => n).map(([k, n]) => `${md(k)} ${n}`).join(', ') || 'none'})`);
  out.push(`- Value at risk at open: ${usd(m.value.openUsd)} · now: ${usd(m.value.nowUsd)} (${m.value.revalued} revalued) · still exposed: ${usd(m.value.exposedNowUsd)} · mitigated: ${usd(m.value.mitigatedUsd)}`);
  out.push(`- Funds-moved candidates to confirm: ${m.value.fundsMovedCandidates}`);
  out.push(`- Time to first contact: median ${dur(m.timeTo.firstContact.median)}, p90 ${dur(m.timeTo.firstContact.p90)} (${m.timeTo.firstContact.n} targets)`);
  out.push(`- Time to acknowledgement: median ${dur(m.timeTo.acknowledgement.median)}, p90 ${dur(m.timeTo.acknowledgement.p90)} (${m.timeTo.acknowledgement.n})`);
  out.push(`- Time to mitigation: median ${dur(m.timeTo.mitigation.median)}, p90 ${dur(m.timeTo.mitigation.p90)} (${m.timeTo.mitigation.n})`, '');
  out.push('## Targets', '');
  const asOf = contactsAsOf(x.targets);
  if (asOf.oldest !== null)
    out.push(
      `Contacts as read from the contacts feature ${asOf.oldest === asOf.newest ? `at ${iso(asOf.oldest)}` : `between ${iso(asOf.oldest)} and ${iso(asOf.newest)}`}${asOf.pending ? `; ${asOf.pending} targets still had lookups pending then (refresh the case's contacts for newer ones)` : ''}.`,
      '',
    );
  out.push('| # | Chain | Address | Name | Team | Status | Mitigation | Value at open | Value now | Contacts | Notes |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const t of x.targets)
    out.push(
      `| ${t.rank ?? ''} | ${md(chainLabel(t.chainId))} | ${md(t.address)} | ${md(t.name ?? '', 80)} | ${md(t.team ?? '', 60)} | ${md(t.status)}${t.fundsMovedCandidate ? ' (funds moved?)' : t.fundsMovedDismissedAt ? ' (funds-moved flag dismissed)' : ''} | ${md(t.mitigation ?? '')} | ${t.valueOpenUsd === null ? (t.valueOpenBlock !== null ? 'not valued yet (at the list\'s block)' : 'not valued yet') : usd(t.valueOpenUsd)} | ${usd(t.valueLatestUsd)} | ${contactCell(t)} | ${md(t.notes, 300)} |`,
    );
  out.push('', '## Log', '');
  out.push('| # | Time (UTC) | Actor | Entry | Target | Details | Hash |', '|---|---|---|---|---|---|---|');
  for (const e of x.log) out.push(`| ${e.seq} | ${iso(e.at)} | ${md(e.actor, 64)} | ${md(e.kind)} | ${md(e.target ?? '')} | ${describeBody(e.kind, e.body)} | ${md(e.hash)} |`);
  out.push('', '## How the log is hashed', '', md(HASHING, 1000), '');
  return `${out.join('\n')}\n`;
}

/* ------------------------------------------------------------------ the public log */

export type PublicLog = Record<string, unknown> & { disclosed: boolean; slug: string; head: string };

/** What the public may see of the case behind `slug` (see the top of this file). */
export function publicView(slug: string): PublicLog {
  const c = getCaseBySlug(slug);
  if (!c) throw httpError(404, 'No such public log');
  return publicFor(c);
}

export function publicFor(c: CaseRow): PublicLog {
  const entries = allEntries(c.id);
  const head = c.log_head ?? GENESIS;
  const sources = caseSources(c.id);
  const base = { format: 'blast-radius-public-log', version: 1, slug: c.public_slug, generatedAt: now(), head, entryCount: entries.length };
  if (!PUBLIC_STATUSES.includes(c.status)) {
    return {
      ...base,
      disclosed: false,
      note: 'This case is under embargo. Only the committed list hashes, the number of targets and the timeline of entry hashes are shown; the same hashes will be published with their contents at disclosure.',
      lists: sources.map((s) => ({ listHash: s.listHash, generatedAt: s.generatedAt })),
      targets: targetCounts(c.id).total,
      entries: entries.map((e) => ({ seq: e.seq, at: e.at, kind: e.kind, hash: e.hash })),
    };
  }
  const v = verifyCase(c.id);
  return {
    ...base,
    disclosed: true,
    caseId: c.id,
    title: c.title,
    severity: c.severity,
    status: c.status,
    createdAt: c.created_at,
    disclosedAt: c.disclosed_at,
    closedAt: c.closed_at,
    embargoUntil: c.embargo_until,
    lists: sources.map((s) => ({ commitmentId: s.commitmentId, listHash: s.listHash, generatedAt: s.generatedAt, chains: s.chains, blocks: s.blocks, rows: s.count, version: s.version, partial: s.partial })),
    targets: listTargets(c.id, { limit: 5000 }).targets.map((t) => ({
      chainId: t.chainId,
      address: t.address,
      name: t.name,
      status: t.status,
      mitigation: t.mitigation,
      valueOpenUsd: t.valueOpenUsd,
      valueOpenBlock: t.valueOpenBlock,
      valueLatestUsd: t.valueLatestUsd,
      valueLatestBlock: t.valueLatestBlock,
      firstContactAt: t.firstContactAt,
      acknowledgedAt: t.acknowledgedAt,
      mitigatedAt: t.mitigatedAt,
    })),
    entries: entries.map((e) => ({ seq: e.seq, at: e.at, actor: e.actor, kind: e.kind, target: e.target, body: e.body ? committedBody(e.body, e.salts) : null, prev: e.prev, hash: e.hash })),
    chainVerified: v.ok,
    hashing: HASHING,
  };
}

export function publicMarkdown(view: PublicLog): string {
  const out: string[] = [];
  const entries = (view.entries as { seq: number; at: number; kind: string; hash: string; actor?: string; target?: string | null; body?: Body | null }[]) ?? [];
  const lists = (view.lists as { listHash: string; generatedAt: number | null; rows?: number }[]) ?? [];
  if (!view.disclosed) {
    out.push('# Coordinated disclosure log (embargoed)', '');
    out.push(md(view.note, 400), '');
    out.push(`- Log: ${md(view.slug)}`);
    for (const l of lists) out.push(`- Committed list: ${md(l.listHash)} (generated ${iso(l.generatedAt)})`);
    out.push(`- Targets: ${Number(view.targets) || 0}`);
    out.push(`- Entries: ${entries.length}, head ${md(view.head)}`, '');
    out.push('| # | Time (UTC) | Entry | Hash |', '|---|---|---|---|');
    for (const e of entries) out.push(`| ${e.seq} | ${iso(e.at)} | ${md(e.kind)} | ${md(e.hash)} |`);
    return `${out.join('\n')}\n`;
  }
  out.push(`# ${md(view.title, 200)}`, '');
  out.push(`- Severity: ${md(view.severity)} · Status: ${md(view.status)}`);
  out.push(`- Opened ${iso(view.createdAt as number)} · Disclosed ${iso(view.disclosedAt as number)}${view.closedAt ? ` · Closed ${iso(view.closedAt as number)}` : ''}`);
  for (const l of lists) out.push(`- Committed list: ${md(l.listHash)} (${l.rows ?? '?'} rows, generated ${iso(l.generatedAt)})`);
  out.push(`- Log: ${entries.length} entries, head ${md(view.head)} · ${view.chainVerified ? 'hash chain verified' : 'HASH CHAIN BROKEN'}`, '');
  const targets = (view.targets as { chainId: number; address: string; name: string | null; status: string; mitigation: string | null; valueOpenUsd: number | null; mitigatedAt: number | null }[]) ?? [];
  out.push('## Targets', '', '| Chain | Address | Name | Status | Mitigation | Value at open | Mitigated |', '|---|---|---|---|---|---|---|');
  for (const t of targets) out.push(`| ${md(chainLabel(t.chainId))} | ${md(t.address)} | ${md(t.name ?? '', 80)} | ${md(t.status)} | ${md(t.mitigation ?? '')} | ${usd(t.valueOpenUsd)} | ${iso(t.mitigatedAt)} |`);
  out.push('', '## Log', '', '| # | Time (UTC) | Actor | Entry | Target | Details | Hash |', '|---|---|---|---|---|---|---|');
  for (const e of entries) out.push(`| ${e.seq} | ${iso(e.at)} | ${md(e.actor ?? '', 64)} | ${md(e.kind)} | ${md(e.target ?? '')} | ${describeBody(e.kind, e.body ?? null)} | ${md(e.hash)} |`);
  out.push('', '## Verify it yourself', '', md(HASHING, 1000), '', `Case id for the hash: ${md(view.caseId)}. Private fields show as (private); the JSON form of this log carries their commitments.`, '');
  return `${out.join('\n')}\n`;
}
