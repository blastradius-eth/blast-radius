/**
 * CLI: `blast-radius cases ...`. Data goes to stdout; errors go to stderr and exit 1. Write commands record the
 * actor 'cli' unless --actor names someone.
 */
import fs from 'node:fs';
import type { Command, CommandOption } from '../../core/registry.ts';
import { getJob, submitJob, type JobRecord } from '../../core/jobs.ts';
import { chainLabel, parseChain } from '../../chains.ts';
import { termJson, termText } from '../../util/term.ts';
import { caseMetrics } from './metrics.ts';
import { describeBody, plain, privateExport, privateMarkdown, publicFor, publicMarkdown } from './export.ts';
import { blockLabel, dedupeConflict } from './revalue.ts';
import { addTargetsWithContacts, createCaseWithContacts, refreshCaseContacts } from './contacts.ts';
import {
  MANUAL_KINDS,
  MITIGATIONS,
  SEVERITIES,
  STATUSES,
  TARGET_STATUSES,
  LIMITS,
  appendManual,
  caseView,
  cleanActor,
  getTarget,
  listCases,
  listLog,
  listTargets,
  parseAnchors,
  parseTargetRef,
  patchCase,
  patchTarget,
  requireCase,
  verifyCase,
} from './model.ts';

const GROUP = 'Cases';
/**
 * Every line this CLI prints: on a terminal every control, zero-width and bidi character is blanked (termText keeps
 * newlines and tabs), so a contract name or a note cannot drive the terminal; piped, the text is written as it is.
 */
const out = (s: string) => {
  const text = s.endsWith('\n') ? s : `${s}\n`;
  process.stdout.write(process.stdout.isTTY ? termText(text) : text);
};
/** JSON with the characters JSON leaves raw (C1 controls, bidi, zero-width, U+2028/9) escaped: lossless, safe to print. */
const json = (v: unknown) => out(termJson(v, 2));
const when = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 16) : '-');
const usd = (n: number | null | undefined) =>
  typeof n !== 'number' ? '-' : n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(0)}`;
/**
 * Terminal-safe: control characters (escape sequences), zero-width characters and bidirectional-text overrides (which
 * can make a line read differently from what it holds) removed from untrusted text (export.ts plain).
 */
const tty = (s: unknown, max = 80) => plain(s, max);
const dur = (s: number | null) => (s === null ? 'n/a' : s < 3600 ? `${Math.round(s / 60)} min` : s < 172_800 ? `${(s / 3600).toFixed(1)} h` : `${(s / 86_400).toFixed(1)} d`);

const ACTOR: CommandOption = { type: 'string', describe: 'who is acting (recorded in the log; default "cli")' };
const JSON_OPT: CommandOption = { type: 'boolean', describe: 'print JSON' };
const actor = (v: Record<string, any>) => cleanActor(v.actor, 'cli');

function needId(positionals: string[], usage: string): string {
  const id = positionals[0];
  if (!id) throw new Error(`usage: ${usage}`);
  return requireCase(id).id;
}

/**
 * Wait for a job to finish, reading its row: the job may run in another process (a revalue the server already had
 * queued or running, which this one joined), whose events never reach this process.
 */
async function untilFinished(jobId: string, timeoutMs: number, everyMs = 300): Promise<JobRecord> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const j = getJob(jobId);
    if (!j) throw new Error(`job ${jobId} is gone`);
    if (j.status === 'done' || j.status === 'failed' || j.status === 'cancelled') return j;
    if (Date.now() > end) throw new Error(`job ${jobId} did not finish within ${Math.round(timeoutMs / 60_000)} min; follow it with: jobs ${jobId}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

function intOpt(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(String(v))) throw new Error(`--${name} must be a whole number`);
  return Number(v);
}

export const COMMANDS: Command[] = [
  {
    name: 'cases list',
    group: GROUP,
    usage: 'cases list [--status S] [--severity S] [--json]',
    summary: 'disclosure cases, newest activity first',
    options: {
      status: { type: 'string', describe: `${STATUSES.join(' | ')} | open` },
      severity: { type: 'string', describe: SEVERITIES.join(' | ') },
      limit: { type: 'string', describe: 'how many (default 100)' },
      json: JSON_OPT,
    },
    run: async ({ values }) => {
      const res = listCases({ status: values.status ?? null, severity: values.severity ?? null, limit: intOpt(values.limit, 'limit') });
      if (values.json) return json(res);
      if (!res.cases.length) return out('no cases yet (create one with: cases create --from <commitment id> --title "...")');
      out(`${'id'.padEnd(21)}  ${'severity'.padEnd(8)}  ${'status'.padEnd(10)}  ${'targets'.padStart(7)}  ${'new'.padStart(5)}  ${'mitig.'.padStart(6)}  ${'value'.padStart(8)}  ${'updated'.padEnd(16)}  title`);
      for (const c of res.cases)
        out(
          `${c.id.padEnd(21)}  ${c.severity.padEnd(8)}  ${c.status.padEnd(10)}  ${String(c.targets).padStart(7)}  ${String(c.newTargets).padStart(5)}  ${String(c.mitigated).padStart(6)}  ${usd(c.valueOpenUsd).padStart(8)}  ${when(c.updatedAt).padEnd(16)}  ${tty(c.title)}`,
        );
      out(`\n${res.total} cases · ${res.counts.open} open · ${res.counts.openNewTargets} targets still new in open cases`);
    },
  },
  {
    name: 'cases create',
    group: GROUP,
    usage: 'cases create [--from <commitmentId>] --title T [--severity S] [--limit N] [--target C:ADDR ...] [--summary S] [--embargo DATE]',
    summary: 'open a case from a committed list (all rows, the top N, or chosen targets), or an empty one',
    options: {
      from: { type: 'string', describe: 'commitment id of a query result (16 hex characters, as printed with its list hash)' },
      title: { type: 'string', describe: 'short title (private until disclosure)' },
      severity: { type: 'string', describe: `${SEVERITIES.join(' | ')} (default medium)` },
      limit: { type: 'string', describe: 'take only the top N rows of the list' },
      target: { type: 'string', multiple: true, describe: 'chain:address to take (repeatable); with --from they must be on the list' },
      summary: { type: 'string', describe: 'private summary (up to 20 KB)' },
      'summary-file': { type: 'string', describe: 'read the private summary from a file' },
      embargo: { type: 'string', describe: 'embargo end, e.g. 2026-12-31 or 2026-12-31T12:00:00Z' },
      actor: ACTOR,
      json: JSON_OPT,
    },
    run: async ({ values }) => {
      if (!values.title) throw new Error('--title is required');
      const summary = values['summary-file'] ? fs.readFileSync(values['summary-file'], 'utf8') : values.summary;
      const targets = values.target?.map((t: string) => parseTargetRef(t));
      const { case: c, ...res } = await createCaseWithContacts(
        { title: values.title, severity: values.severity, summary, embargoUntil: values.embargo, from: values.from, targets: targets?.map((t: { chainId: number; address: string }) => [t.chainId, t.address]), limit: intOpt(values.limit, 'limit') },
        actor(values),
      );
      if (values.json) return json({ case: caseView(c), ...res });
      out(`created ${c.id} with ${res.added} targets${res.capped ? ` (capped at ${LIMITS.targets})` : ''}`);
      for (const w of res.warnings) out(`note: ${tty(w, 400)}`);
      if (res.unvalued) out(`(cases revalue ${c.id} sets the missing values at open)`);
      out(`public log: /api/cases/public/${c.public_slug}  (embargoed: hashes only until the case is disclosed)`);
    },
  },
  {
    name: 'cases show',
    group: GROUP,
    usage: 'cases show <id> [--limit N] [--json]',
    summary: 'one case: status, metrics, targets and the latest log entries',
    options: { limit: { type: 'string', describe: 'targets to print (default 50)' }, json: JSON_OPT },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases show <id>');
      const c = caseView(requireCase(id));
      const m = caseMetrics(id);
      const targets = listTargets(id, { limit: intOpt(values.limit, 'limit') ?? (values.json ? 5000 : 50) });
      const entries = listLog(id, { order: 'desc', limit: values.json ? 1000 : 15 }).reverse();
      if (values.json) return json({ case: c, metrics: m, targets: targets.targets, log: entries });
      out(`${c.id}  ${tty(c.title, 200)}`);
      out(`severity ${c.severity} · status ${c.status} (next: ${c.transitions.advance ?? '-'}, back: ${c.transitions.back ?? '-'}) · embargo ${c.embargoUntil ? when(c.embargoUntil) : 'none'}`);
      out(`opened ${when(c.createdAt)} · updated ${when(c.updatedAt)} · log ${c.log.entries} entries, head ${c.log.head.slice(0, 16)}…`);
      for (const s of c.sources) out(`list ${s.commitmentId}  hash ${s.listHash}  (${s.count} rows)`);
      out(`\ntargets ${m.targets}: ${Object.entries(m.byStatus).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
      out(`value at open ${usd(m.value.openUsd)} · now ${usd(m.value.nowUsd)} (${m.value.revalued} revalued) · still exposed ${usd(m.value.exposedNowUsd)} · mitigated ${usd(m.value.mitigatedUsd)}`);
      out(`funds-moved candidates to confirm: ${m.value.fundsMovedCandidates}`);
      out(`time to first contact median ${dur(m.timeTo.firstContact.median)} p90 ${dur(m.timeTo.firstContact.p90)} · acknowledgement ${dur(m.timeTo.acknowledgement.median)} / ${dur(m.timeTo.acknowledgement.p90)} · mitigation ${dur(m.timeTo.mitigation.median)} / ${dur(m.timeTo.mitigation.p90)}`);
      out(`\n${'#'.padStart(4)}  ${'chain'.padEnd(6)}  ${'address'.padEnd(42)}  ${'open'.padStart(8)}  ${'now'.padStart(8)}  ${'status'.padEnd(13)}  name`);
      for (const t of targets.targets)
        out(
          `${String(t.rank ?? '').padStart(4)}  ${String(t.chainId).padEnd(6)}  ${t.address}  ${usd(t.valueOpenUsd).padStart(8)}  ${usd(t.valueLatestUsd).padStart(8)}  ${`${t.status}${t.mitigation ? `:${t.mitigation}` : ''}${t.fundsMovedCandidate ? '!' : ''}`.padEnd(13)}  ${tty(t.name, 40)}`,
        );
      if (targets.total > targets.targets.length) out(`… ${targets.total - targets.targets.length} more (--limit)`);
      out('\nlatest log entries:');
      for (const e of entries) out(`${String(e.seq).padStart(4)}  ${when(e.at)}  ${e.kind.padEnd(15)}  ${tty(e.actor, 20).padEnd(10)}  ${tty(e.target ?? '', 50)}  ${e.hash.slice(0, 12)}…`);
    },
  },
  {
    name: 'cases set',
    group: GROUP,
    usage: 'cases set <id> [--status S] [--title T] [--severity S] [--summary S] [--embargo DATE|none] [--force]',
    summary: 'change a case: status (one stage forward or back), title, severity, private summary, embargo',
    options: {
      status: { type: 'string', describe: STATUSES.join(' -> ') },
      title: { type: 'string', describe: 'new title' },
      severity: { type: 'string', describe: SEVERITIES.join(' | ') },
      summary: { type: 'string', describe: 'new private summary' },
      'summary-file': { type: 'string', describe: 'read the private summary from a file' },
      embargo: { type: 'string', describe: 'embargo end (date) or "none"' },
      force: { type: 'boolean', describe: 'disclose before the embargo ends (recorded in the log)' },
      actor: ACTOR,
      json: JSON_OPT,
    },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases set <id> [--status S] ...');
      const summary = values['summary-file'] ? fs.readFileSync(values['summary-file'], 'utf8') : values.summary;
      const c = patchCase(id, { title: values.title, summary, severity: values.severity, status: values.status, embargoUntil: values.embargo, force: values.force ? true : undefined }, actor(values));
      if (values.json) return json({ case: caseView(c) });
      out(`${c.id}: status ${c.status} · severity ${c.severity} · embargo ${c.embargo_until ? when(c.embargo_until) : 'none'} · log ${c.log_seq} entries`);
    },
  },
  {
    name: 'cases add',
    group: GROUP,
    usage: 'cases add <id> [--from <commitmentId>] [--limit N] [--target C:ADDR ...]',
    summary: 'add targets to a case: rows of a committed list, or addresses',
    options: {
      from: { type: 'string', describe: 'commitment id: add its rows (all, the top N, or the --target ones)' },
      limit: { type: 'string', describe: 'only the top N rows of the list' },
      target: { type: 'string', multiple: true, describe: 'chain:address (repeatable)' },
      actor: ACTOR,
    },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases add <id> [--from C] [--target C:ADDR ...]');
      const targets = values.target?.map((t: string) => {
        const r = parseTargetRef(t);
        return [r.chainId, r.address];
      });
      const res = await addTargetsWithContacts(id, { from: values.from, targets, limit: intOpt(values.limit, 'limit') }, actor(values));
      out(`added ${res.added} targets (${res.skipped} already in the case); ${res.total} in all`);
      for (const w of res.warnings) out(`note: ${tty(w, 400)}`);
      if (res.unvalued) out(`(cases revalue ${id} sets the missing values at open)`);
    },
  },
  {
    name: 'cases contacts',
    group: GROUP,
    usage: 'cases contacts <id> [--json]',
    summary: "read every target's contacts again from the contacts feature and store them (logged for each target whose contacts changed)",
    options: { actor: ACTOR, json: JSON_OPT },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases contacts <id>');
      const r = await refreshCaseContacts(id, actor(values));
      if (values.json) return json(r);
      out(`contacts of ${r.targets} targets read again: ${r.changed} changed${r.pending ? `; ${r.pending} still lack some lookups` : ''}`);
      if (r.pending) out(r.jobs.length ? `background lookup job ${r.jobs.join(', ')} is looking them up; run this again when it is done` : 'look them up with: contacts refresh <address> ..., then run this again');
    },
  },
  {
    name: 'cases target',
    group: GROUP,
    usage: 'cases target <id> <chain> <address> [--status S] [--mitigation M] [--note N] [--team T] [--dismiss-flag]',
    summary: "update one target: status, mitigation kind, private note, team; or dismiss a funds-moved flag",
    options: {
      status: { type: 'string', describe: TARGET_STATUSES.join(' | ') },
      mitigation: { type: 'string', describe: `${MITIGATIONS.join(' | ')} (implies status mitigated)` },
      note: { type: 'string', describe: 'append a dated line to the private notes' },
      team: { type: 'string', describe: 'team or protocol name (private)' },
      'dismiss-flag': { type: 'boolean', describe: 'dismiss a funds-moved candidate flag (it stays down until the value moves again)' },
      actor: ACTOR,
      json: JSON_OPT,
    },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases target <id> <chain> <address> ...');
      if (positionals.length < 3) throw new Error('usage: cases target <id> <chain> <address> [--status S] [--mitigation M] [--note N]');
      const chainId = parseChain(positionals[1]);
      const address = parseTargetRef(`${chainId}:${positionals[2]}`).address;
      let notes: string | undefined;
      if (values.note !== undefined) {
        const t = getTarget(id, chainId, address);
        if (!t) throw new Error('That contract is not a target of this case');
        const lineText = `${new Date().toISOString().slice(0, 10)} ${String(values.note).trim()}`;
        notes = t.notes ? `${t.notes}\n${lineText}` : lineText;
      }
      const t = patchTarget(id, chainId, address, { status: values.status, mitigation: values.mitigation, notes, team: values.team, dismissFlag: values['dismiss-flag'] ? true : undefined }, actor(values));
      if (values.json) return json(t);
      out(
        `${chainLabel(t.chain_id)} ${t.address}: ${t.status}${t.mitigation ? ` (${t.mitigation})` : ''}${t.funds_moved_flag ? ' · funds-moved candidate' : t.funds_moved_dismissed_at ? ' · funds-moved flag dismissed' : ''}`,
      );
    },
  },
  {
    name: 'cases log',
    group: GROUP,
    usage: 'cases log <id> [--kind K --body JSON [--target C:ADDR]] [--limit N] [--json]',
    summary: 'print the log, or append an entry (contact-attempt, response, note, disclosure)',
    options: {
      kind: { type: 'string', describe: `${MANUAL_KINDS.join(' | ')}; without it the log is printed` },
      body: { type: 'string', describe: 'JSON, e.g. \'{"channel":"email","to":"security@x.org","outcome":"sent"}\'' },
      target: { type: 'string', describe: 'chain:address the entry is about' },
      limit: { type: 'string', describe: 'entries to print (default 50, newest last)' },
      actor: ACTOR,
      json: JSON_OPT,
    },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases log <id> ...');
      if (values.kind) {
        let body: unknown;
        try {
          body = JSON.parse(values.body ?? '{}');
        } catch {
          throw new Error('--body must be JSON');
        }
        const e = appendManual(id, { kind: values.kind, target: values.target, body }, actor(values));
        if (values.json) return json(e);
        return out(`appended entry ${e.seq} (${e.kind}) ${e.hash}`);
      }
      const entries = listLog(id, { order: 'desc', limit: intOpt(values.limit, 'limit') ?? 50 }).reverse();
      if (values.json) return json(entries);
      for (const e of entries)
        out(`${String(e.seq).padStart(4)}  ${when(e.at)}  ${tty(e.actor, 24).padEnd(12)}  ${e.kind.padEnd(15)}  ${tty(e.target ?? '-', 50)}\n      ${tty(describeBody(e.kind, e.body, plain), 300)}\n      ${e.hash}`);
    },
  },
  {
    name: 'cases revalue',
    group: GROUP,
    usage: 'cases revalue <id> [--block B]',
    summary: 'value every target now (or at a block), store it and flag funds-moved candidates (runs the cases:revalue job)',
    options: { block: { type: 'string', describe: 'latest (default) or a block number (single-chain cases)' }, json: JSON_OPT },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases revalue <id> [--block B]');
      const block = values.block === undefined || values.block === 'latest' ? 'latest' : intOpt(values.block, 'block');
      const { id: jobId, deduped } = submitJob('cases:revalue', { caseId: id, block });
      if (deduped) {
        // One revalue per case at a time: join the same request, refuse one for another block.
        const conflict = dedupeConflict(getJob(jobId), block);
        if (conflict) throw new Error(conflict);
        process.stderr.write(`a revalue of this case at ${blockLabel(block)} is already queued or running (job ${jobId}); waiting for it\n`);
      }
      const j = await untilFinished(jobId, 30 * 60_000);
      if (j.status !== 'done') throw new Error(`revalue ${j.status}: ${j.error ?? ''}`);
      if (values.json) return json(j.result);
      const r = j.result as {
        revalued: number;
        targets: number;
        failed: number;
        flagged: number;
        newlyFlagged: number;
        dismissed?: number;
        openFilled?: number;
        openUsd: number;
        nowUsd: number;
        blocks: Record<string, number | null>;
        warnings: string[];
      };
      out(`revalued ${r.revalued} of ${r.targets} targets at ${Object.entries(r.blocks).map(([c, b]) => `${chainLabel(Number(c))} block ${b ?? '-'}`).join(', ') || '-'}`);
      out(
        `value at open ${usd(r.openUsd)} -> now ${usd(r.nowUsd)} · funds-moved candidates ${r.flagged} (${r.newlyFlagged} new)${r.dismissed ? ` · ${r.dismissed} dismissed earlier, still down` : ''}${r.openFilled ? ` · value at open set for ${r.openFilled}` : ''}${r.failed ? ` · ${r.failed} failed` : ''}`,
      );
      for (const w of r.warnings ?? []) out(`warning: ${tty(w, 300)}`);
    },
  },
  {
    name: 'cases export',
    group: GROUP,
    usage: 'cases export <id> [--public] [--format md|json]',
    summary: 'the full private record, or (--public) exactly what the public log shows',
    options: {
      public: { type: 'boolean', describe: 'the public log (hashes only until disclosure)' },
      format: { type: 'string', describe: 'json (default) or md' },
    },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases export <id> [--public] [--format md|json]');
      const format = values.format ?? 'json';
      if (format !== 'json' && format !== 'md') throw new Error('--format must be json or md');
      if (values.public) {
        const view = publicFor(requireCase(id));
        return format === 'md' ? out(publicMarkdown(view)) : json(view);
      }
      return format === 'md' ? out(privateMarkdown(id)) : json(privateExport(id));
    },
  },
  {
    name: 'cases verify',
    group: GROUP,
    usage: 'cases verify <id> [--anchor SEQ:HASH ...] [--json]',
    summary: 'recompute the log hash chain; exit 1 at the first broken link',
    options: { anchor: { type: 'string', multiple: true, describe: 'an entry hash published earlier, as seq:hash (repeatable)' }, json: JSON_OPT },
    run: async ({ values, positionals }) => {
      const id = needId(positionals, 'cases verify <id>');
      const v = verifyCase(id, parseAnchors(values.anchor ?? []));
      if (values.json) json(v);
      else if (v.ok) out(`ok: ${v.entries} entries, head ${v.head}${v.anchors.length ? `; ${v.anchors.length} published hashes match` : ''}`);
      else out(`BROKEN at entry ${v.firstBroken?.seq}: ${v.firstBroken?.reason}`);
      if (!v.ok) process.exitCode = 1;
    },
  },
];
