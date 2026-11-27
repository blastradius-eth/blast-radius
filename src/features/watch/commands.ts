/**
 * CLI: `watch add | list | run | alerts | webhook add | webhook list | webhook test | discover`. Runs happen in this
 * process (no server needed), so cron can drive them: `blast-radius watch run --due` every few minutes, and
 * `blast-radius watch discover --chain ethereum` every hour. Output goes to stdout; logs to stderr.
 *
 * Everything printed from data (watchlist and webhook names, query summaries, contract names, errors, URLs) goes
 * through termLine (and --json through termJson): a name or a regex can carry terminal escape sequences, C1 controls
 * or bidi overrides that would rewrite or reorder what the operator sees.
 */
import { parseChain } from '../../chains.ts';
import { now } from '../../db/db.ts';
import type { Command } from '../../core/registry.ts';
import { PRESETS } from '../../query/presets.ts';
import { log } from '../../util/log.ts';
import { termJson, termLine } from '../../util/term.ts';
import { ALERT_KINDS, type AlertKind } from './logic.ts';
import { createList, linkWebhook } from './lists.ts';
import { alertCounts, alertJson, allLists, listAlerts, listJson, markRead, requireWatch } from './store.ts';
import { runDiscovery, normalizeDiscoverParams, validateDiscoverParams, type DiscoverParams } from './discovery.ts';
import { runDue, runWatch, type RunOutcome } from './run.ts';
import { createWebhook, deleteWebhook, listHooks, sendTest } from './webhooks.ts';

const GROUP = 'Watch';
/** One line of output: the caller passes data-derived parts through t() (termLine). */
const out = (s: string) => void process.stdout.write(`${s}\n`);
const t = termLine;
const json = (v: unknown) => out(termJson(v));
const when = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 16) : '-');
const usd = (n: number | null | undefined) => {
  const v = Number(n ?? 0);
  return v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(0)}`;
};
const positiveInt = (v: string | undefined, what: string): number | undefined => {
  if (v === undefined) return undefined;
  if (!/^\d{1,9}$/.test(v.trim()) || Number(v) < 0) throw new Error(`${what} must be a whole number`);
  return Number(v);
};

function runLine(r: RunOutcome): string {
  if (r.status === 'skipped') return `watchlist ${r.watchId}: skipped (${t(r.reason ?? '')})`;
  if (r.status === 'failed') return `watchlist ${r.watchId}: FAILED run ${r.runId ?? '-'}: ${t(r.error ?? '')}`;
  if (r.status === 'cancelled') return `watchlist ${r.watchId}: cancelled`;
  if (r.status === 'superseded') return `watchlist ${r.watchId}: run ${r.runId ?? '-'} superseded (${t(r.reason ?? '')})`;
  const s = r.summary;
  const changes = r.status === 'baseline' ? 'baseline set (no alerts on a first run)' : `${s?.new ?? 0} new, ${s?.gone ?? 0} gone, ${s?.up ?? 0} up, ${s?.down ?? 0} down`;
  const passes = s && s.passes > 1 ? ` after ${s.passes} passes` : '';
  const held = s?.unsettled
    ? `; ${s.unsettled} values incomplete${passes} (${s.heldDown} drops held${s.unmeasured ? `, ${s.unmeasured} of them not measured` : ''}, ${s.heldAlerted} alerted after two held runs, ${s.unknown ?? 0} values not measurable alerted, ${s.rebased} rises re-based, ${s.heldNew} new matches waiting)${s.confirmAt ? `; next run in ${Math.round(s.confirmAt / 60)} min to confirm held drops` : ''}`
    : passes
      ? `; values complete${passes}`
      : '';
  const setup = s?.revalued ? `; ${s.revalued} values re-based (${t(s.setupChange ?? 'the valuation setup changed')})` : '';
  const stale = (s?.staleChains ?? []).map((c) => `; chain ${c.chainId}: head unreadable, values reused${c.block !== null ? ` from block ${c.block}` : ''} (may be hours old)`).join('');
  const del = r.deliveries.length ? `; webhooks: ${r.deliveries.map((d) => `${d.webhookId} ${d.status}${d.httpStatus ? ` ${d.httpStatus}` : ''}`).join(', ')}` : '';
  return `watchlist ${r.watchId}: run ${r.runId} ${r.status}, ${r.deployments} deployments, ${usd(r.totalUsd)}, ${changes}, commitment ${r.commitmentId}${r.truncated ? ' (cut at the row limit)' : ''}${r.partial ? ' (partial list)' : ''}${held}${setup}${stale}${del}`;
}

function alertLine(a: ReturnType<typeof alertJson>): string {
  const d = a.details;
  const target = a.address ? `${a.chainId}:${a.address}` : a.chainId ? `chain ${a.chainId}` : '';
  let what = '';
  if (a.kind === 'new-match') what = `${d.name ?? 'unverified'} ${usd(d.usd as number)}`;
  else if (a.kind === 'value-up' || a.kind === 'value-down')
    what = `${d.name ?? ''} ${usd(d.referenceUsd as number)} -> ${usd(d.usd as number)} (${d.changePct === null ? 'from 0' : `${d.changePct}%`})${
      d.held ? ` [held ${d.heldRuns ?? 2} runs: check it]` : d.incomplete ? ` [incomplete${Array.isArray(d.missing) && d.missing.length ? `: no answer from ${d.missing.join(', ')}` : ''}]` : ''
    }`;
  else if (a.kind === 'value-unknown')
    what = `${d.name ?? ''} not measured ${d.runs ?? 2} runs in a row (was ${usd(d.referenceUsd as number)}, read ${usd(d.usd as number)}${Array.isArray(d.missing) && d.missing.length ? `; no answer from ${d.missing.join(', ')}` : ''}): check it`;
  else if (a.kind === 'gone') what = `${d.name ?? ''} was ${usd(d.previousUsd as number)}`;
  else if (a.kind === 'discovery') what = `${d.newVerified ?? 0} verified, ${d.newChildren ?? 0} factory children, ${d.fetched ?? 0} fetched`;
  else if (a.kind === 'error') what = `${String(d.message ?? '').slice(0, 160)}${Number(d.failures) > 1 ? ` (${d.failures} in a row)` : ''}`;
  return `${String(a.id).padStart(6)}  ${when(a.createdAt)}  ${a.readAt ? ' ' : '*'} ${a.kind.padEnd(13)}  ${t(a.watchName ?? '-').slice(0, 24).padEnd(24)}  ${target.padEnd(44)}  ${t(what)}`;
}

export const COMMANDS: Command[] = [
  {
    name: 'watch add',
    group: GROUP,
    usage: 'watch add --name N (--preset P | --query JSON) [--every 6h] [--min-usd X] [--change-pct P] [--webhook ID ...] [--disabled] [--run]',
    summary: 'watch a bug signature: re-run it on a schedule and alert on new deployments, value moves and rows that leave',
    options: {
      name: { type: 'string', describe: 'watchlist name' },
      preset: { type: 'string', describe: `a preset id (${PRESETS.map((p) => p.id).join(', ')}); its block is dropped: watches value at latest` },
      query: { type: 'string', describe: 'the query as JSON, as POST /api/query takes it (registered condition fields included)' },
      every: { type: 'string', describe: 'interval: 5m, 1h, 6h (default), 1d ...; at least 5 minutes' },
      'min-usd': { type: 'string', describe: 'new-match alerts only for deployments worth at least this much (USD, default 0)' },
      'change-pct': { type: 'string', describe: 'value alerts when a row moves this many percent (default 50; "off" turns them off)' },
      webhook: { type: 'string', multiple: true, describe: 'webhook id to deliver this watchlist’s alerts to (repeatable)' },
      disabled: { type: 'boolean', describe: 'create it turned off' },
      run: { type: 'boolean', describe: 'run it now in this process (sets the baseline)' },
    },
    run: async ({ values }) => {
      if (!values.preset === !values.query) throw new Error('give exactly one of --preset or --query');
      let query: unknown;
      if (values.preset) {
        const p = PRESETS.find((x) => x.id === values.preset);
        if (!p) throw new Error(`unknown preset ${JSON.stringify(String(values.preset).slice(0, 40))} (known: ${PRESETS.map((x) => x.id).join(', ')})`);
        query = p.query;
      } else {
        try {
          query = JSON.parse(values.query);
        } catch {
          throw new Error('--query must be JSON, e.g. --query \'{"language": "vyper", "compiler": "0.3.0"}\'');
        }
      }
      const rules: Record<string, unknown> = {};
      if (values['min-usd'] !== undefined) rules.minUsd = values['min-usd'];
      if (values['change-pct'] !== undefined) rules.changePct = values['change-pct'];
      const list = createList({
        name: values.name,
        query,
        interval: values.every,
        rules,
        enabled: !values.disabled,
        webhookIds: (values.webhook ?? []).map((x: string) => positiveInt(x, '--webhook')),
      });
      out(`watchlist ${list.id} "${t(list.name)}": ${t(list.summary)} on chains ${list.chains.join(', ')}, every ${list.interval}${list.enabled ? '' : ' (turned off)'}`);
      if (values.run) out(runLine(await runWatch(list.id, { trigger: 'cli' })));
      else if (list.enabled) out('due now: the next `watch run --due` (or the server’s scheduler) sets its baseline');
    },
  },
  {
    name: 'watch list',
    group: GROUP,
    usage: 'watch list [--json]',
    summary: 'watchlists with their last and next run and unread alerts',
    options: { json: { type: 'boolean', describe: 'print JSON' } },
    run: async ({ values }) => {
      const lists = allLists().map(listJson);
      if (values.json) return json(lists);
      if (!lists.length) return out('no watchlists yet: watch add --name N --preset vyper-2023');
      out(`${'id'.padStart(4)}  ${'name'.padEnd(28)}  ${'every'.padEnd(6)}  ${'on'.padEnd(3)}  ${'last run (UTC)'.padEnd(16)}  ${'status'.padEnd(8)}  ${'next run (UTC)'.padEnd(16)}  unread  query`);
      for (const l of lists)
        out(
          `${String(l.id).padStart(4)}  ${t(l.name).slice(0, 28).padEnd(28)}  ${l.interval.padEnd(6)}  ${(l.enabled ? 'yes' : 'no').padEnd(3)}  ${when(l.lastRunAt).padEnd(16)}  ${(l.running ? 'running' : (l.lastStatus ?? '-')).padEnd(8)}  ${when(l.nextRunAt).padEnd(16)}  ${String(l.unread).padStart(6)}  ${t(l.summary).slice(0, 60)}`,
        );
    },
  },
  {
    name: 'watch run',
    group: GROUP,
    usage: 'watch run <id> | --due [--no-deliver]',
    summary: 'run one watchlist now, or every due one (for cron), in this process',
    options: {
      due: { type: 'boolean', describe: 'run every enabled watchlist whose next run is due' },
      'no-deliver': { type: 'boolean', describe: 'store alerts but leave webhook deliveries for later' },
    },
    run: async ({ values, positionals }) => {
      const deliver = !values['no-deliver'];
      if (values.due) {
        if (positionals.length) throw new Error('give a watchlist id or --due, not both');
        const runs = await runDue({ deliver });
        if (!runs.length) return out(`nothing due (${when(now())} UTC)`);
        for (const r of runs) out(runLine(r));
        if (runs.some((r) => r.status === 'failed')) process.exitCode = 1;
        return;
      }
      const id = positiveInt(positionals[0], 'the watchlist id');
      if (!id) throw new Error('watch run <id> | --due');
      requireWatch(id);
      const r = await runWatch(id, { trigger: 'cli', deliver });
      out(runLine(r));
      if (r.status === 'failed') process.exitCode = 1;
    },
  },
  {
    name: 'watch alerts',
    group: GROUP,
    usage: 'watch alerts [--unread] [--kind K] [--watch ID] [--limit N] [--mark-read] [--json]',
    summary: 'the alert inbox, unread first (* marks unread)',
    options: {
      unread: { type: 'boolean', describe: 'only unread alerts' },
      kind: { type: 'string', describe: ALERT_KINDS.join(' | ') },
      watch: { type: 'string', describe: 'only this watchlist' },
      limit: { type: 'string', describe: 'how many (default 50, at most 500)' },
      'mark-read': { type: 'boolean', describe: 'mark the alerts shown as read' },
      json: { type: 'boolean', describe: 'print JSON' },
    },
    run: async ({ values }) => {
      if (values.kind !== undefined && !(ALERT_KINDS as readonly string[]).includes(values.kind)) throw new Error(`--kind must be one of ${ALERT_KINDS.join(', ')}`);
      const limit = Math.min(500, positiveInt(values.limit, '--limit') ?? 50);
      const { alerts, total } = listAlerts({ unread: !!values.unread, kind: values.kind as AlertKind | undefined, watchId: positiveInt(values.watch, '--watch') }, { limit, offset: 0 });
      const list = alerts.map(alertJson);
      if (values['mark-read']) markRead({ ids: list.map((a) => a.id) });
      if (values.json) return json({ alerts: list, total, ...alertCounts() });
      if (!list.length) return out(values.unread ? 'no unread alerts' : 'no alerts yet');
      for (const a of list) out(alertLine(a));
      out(`${list.length} of ${total} shown; ${alertCounts().unread} unread${values['mark-read'] ? ' (the ones shown are now read)' : ''}`);
    },
  },
  {
    name: 'watch webhook add',
    group: GROUP,
    usage: 'watch webhook add <url> [--name N] [--watch ID ...]',
    summary: 'add a webhook (https); prints its signing secret once',
    options: { name: { type: 'string', describe: 'a label (default: the host)' }, watch: { type: 'string', multiple: true, describe: 'watchlist id to link it to (repeatable)' } },
    run: async ({ values, positionals }) => {
      if (positionals.length !== 1) throw new Error('watch webhook add <url> [--name N] [--watch ID ...]');
      const watchIds = (values.watch ?? []).map((x: string) => positiveInt(x, '--watch')!);
      for (const w of watchIds) requireWatch(w);
      const { webhook, secret } = await createWebhook({ url: positionals[0], name: values.name });
      if (watchIds.length) {
        try {
          linkWebhook(webhook.id, watchIds);
        } catch (e) {
          deleteWebhook(webhook.id);
          throw e;
        }
      }
      out(`webhook ${webhook.id} "${t(webhook.name)}" -> ${t(webhook.url)}${watchIds.length ? ` for watchlists ${watchIds.join(', ')}` : ''}`);
      out(`secret (shown once, store it now): ${secret}`);
      out('verify: X-Blast-Signature = "sha256=" + hex(HMAC-SHA256(secret, X-Blast-Delivery + "." + X-Blast-Timestamp + "." + raw body))');
    },
  },
  {
    name: 'watch webhook list',
    group: GROUP,
    usage: 'watch webhook list [--json]',
    summary: 'webhooks (URLs masked) with their last delivery',
    options: { json: { type: 'boolean', describe: 'print JSON' } },
    run: async ({ values }) => {
      const hooks = listHooks();
      if (values.json) return json(hooks);
      if (!hooks.length) return out('no webhooks yet: watch webhook add https://...');
      for (const h of hooks)
        out(
          `${String(h.id).padStart(4)}  ${t(h.name).slice(0, 24).padEnd(24)}  ${t(h.url).padEnd(40)}  ${h.enabled ? 'on ' : 'off'}  last ${h.lastStatus ?? '-'} ${when(h.lastDeliveryAt)}  fails ${h.failCount}  watchlists ${h.watchIds.join(',') || '-'}${h.disabledReason ? `  (${t(h.disabledReason)})` : ''}`,
        );
    },
  },
  {
    name: 'watch webhook test',
    group: GROUP,
    usage: 'watch webhook test <id>',
    summary: 'send a signed test event to a webhook now',
    run: async ({ positionals }) => {
      const id = positiveInt(positionals[0], 'the webhook id');
      if (!id) throw new Error('watch webhook test <id>');
      const d = await sendTest(id);
      out(`delivery ${d.id}: ${d.status}${d.httpStatus ? ` HTTP ${d.httpStatus}` : ''}${d.errorCode ? ` (${d.errorCode}: ${t(d.error ?? '')})` : ''} in ${d.durationMs ?? 0} ms`);
      if (d.status !== 'ok') process.exitCode = 1;
    },
  },
  {
    name: 'watch discover',
    group: GROUP,
    usage: 'watch discover --chain C [--language L] [--pages N] [--factories N] [--fetch N] [--max-calls N] [--no-runs]',
    summary: 'find new deployments now (newest verified + new factory children), index them within a budget, run the chain’s watchlists',
    options: {
      chain: { type: 'string', describe: 'chain id or name (required)' },
      language: { type: 'string', describe: 'vyper | solidity (default: the chain’s discovery settings; Sourcify lists every language)' },
      pages: { type: 'string', describe: 'pages of newest verified contracts: Blockscout (50 each, per language), or Sourcify (200 each, at most 5) where Blockscout cannot reach the chain' },
      factories: { type: 'string', describe: 'known factories to rescan for new children' },
      fetch: { type: 'string', describe: 'queued addresses to fetch (about one Etherscan call each)' },
      'max-calls': { type: 'string', describe: 'stop when this run has made this many Etherscan calls' },
      'no-runs': { type: 'boolean', describe: 'do not run the chain’s watchlists afterwards' },
    },
    run: async ({ values }) => {
      if (!values.chain) throw new Error('--chain is required (an id or name)');
      const p = normalizeDiscoverParams({
        chainId: parseChain(values.chain),
        language: values.language,
        maxPages: values.pages,
        maxFactories: values.factories,
        maxFetch: values.fetch,
        maxEtherscanCalls: values['max-calls'],
        runWatches: values['no-runs'] ? false : undefined,
        trigger: 'cli',
      });
      for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
      const errs = validateDiscoverParams(p);
      if (errs.length) throw new Error(errs.join('; '));
      // Errors are logged once, as warnings (the run logs each one as it happens).
      const r = await runDiscovery(p as unknown as DiscoverParams, {
        inline: true,
        log: (m) => (m.startsWith('error: ') ? log.warn(`watch discover: ${t(m.slice(7))}`) : log.info(`watch discover: ${t(m)}`)),
      });
      out(
        `chain ${r.chainId}: ${r.newAddresses} new (${r.newVerified} verified from ${r.newest.map((n) => `${n.via === 'sourcify' ? 'Sourcify (every language)' : `Blockscout ${n.language}`} ${n.pages} page(s)`).join(', ') || 'no listing'}, ${r.newChildren} children of ${r.factoriesScanned} factories${r.firstScans ? `, ${r.firstScans} scanned for the first time` : ''}), fetched ${r.fetched}, ${r.etherscanCalls} Etherscan calls${r.stoppedBy ? `, stopped by ${r.stoppedBy}` : ''} in ${(r.tookMs / 1000).toFixed(1)} s`,
      );
      if (r.listingFailed) {
        out(`  could not list chain ${r.chainId}: ${t(r.errors[0] ?? r.source.reason ?? 'no source')}`);
        process.exitCode = 1;
      }
      for (const run of r.runs) out(`  ran watchlist ${run.watchId}: ${run.status}`);
      if (r.alertId) out(`  discovery alert ${r.alertId} lists what is new (watch alerts --kind discovery)`);
    },
  },
];
