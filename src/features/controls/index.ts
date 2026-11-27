/**
 * controls: who can pause or upgrade each affected contract, and how fast.
 *
 * In an incident the first questions are "who can pause or upgrade this, and how fast?": an EOA owner can act in
 * minutes, a Safe needs its signers, a timelock imposes a delay, and a renounced contract cannot be fixed (its users
 * have to exit). This feature reads that from the chain for every row of a result and lets a search narrow on it.
 *
 *   enricher   'controls'          row.extras.controls = RowControls (view.ts), at the latest block, cache first
 *   condition  'control'           { control: { owner?, pausable?, upgradeable?, paused? } } (narrows only)
 *   routes     GET  /api/controls/<chain>/<address>?block=latest|N    one contract's full tree (cache, else probe)
 *              GET  /api/controls/<chain>?addresses=a,b&block=&full=   cached controls for up to 100 (never probes)
 *              POST /api/controls/refresh {chainId, addresses | commitmentId, block?}  -> job 'controls:refresh'
 *   job        'controls:refresh'  probe a list again, bypassing the cache
 *   CLI        controls show <address> [--chain C] [--block B] [--json] [--fresh]
 *              controls refresh --commitment <id> | --chain C <address>... [--block B] [--json]
 *   tables     controls_cache (migrations 160, 161)
 */
import * as registry from '../../core/registry.ts';
import {
  httpError,
  registerCommands,
  registerCondition,
  registerJob,
  registerMigration,
  registerResultEnricher,
  registerRoutes,
  type CandidateRow,
  type ConditionCtx,
} from '../../core/registry.ts';
import { chainLabel, getChain, isChainId, parseChain } from '../../chains.ts';
import { termJson } from '../../util/term.ts';
import { getJob, submitJob } from '../../core/jobs.ts';
import { stmt } from '../../db/db.ts';
import { readCommitment } from '../../query/engine.ts';
import { rpc } from '../../sources/rpc.ts';
import { controlActive, filterCandidates, filterDeployments, OWNER_KINDS, sanitizeControl, validateControl, type ControlFilter } from './condition.ts';
import { allowanceFor, allowanceText, costOf, enterRead, limited, READS_IN_FLIGHT, takeProbes } from './cost.ts';
import { isAddress, type Controls } from './probe.ts';
import { formatControls, formatTriage, triage } from './report.ts';
import { MAX_REFRESH_ADDRESSES, normalizeRefresh, refreshKey, runRefresh, storedResultExists, validateRefresh, type RefreshParams } from './refresh.ts';
import { cacheGet, cachedMany, getControls, MIGRATIONS } from './store.ts';
import { failedRow, ROW_KEYS, rowView, type RowControls } from './view.ts';

for (const m of MIGRATIONS) registerMigration(m);

/* ------------------------------------------------------------------ enricher */

/** Time the enricher may spend probing (BLAST_CONTROLS_ENRICH_MS, 1-19 s, default 15 s; the core stops enrichers at 20 s). */
export function enrichBudgetMs(): number {
  const n = Number(process.env.BLAST_CONTROLS_ENRICH_MS);
  return Number.isFinite(n) && n >= 1000 && n <= 19_000 ? n : 15_000;
}

registerResultEnricher({
  id: 'controls',
  enrich: async (rows, ctx) => {
    const byChain = new Map<number, string[]>();
    for (const r of rows) byChain.set(r.chainId, [...(byChain.get(r.chainId) ?? []), r.address]);
    const budget = enrichBudgetMs();
    // A limited caller's fresh probes (cost.ts), shared with the condition and across the chains of this query.
    const allowance = allowanceFor(costOf(ctx));
    const notes: string[] = [];
    const results = await Promise.all(
      [...byChain].map(async ([chainId, addrs]) => {
        try {
          return { chainId, total: addrs.length, got: await getControls(chainId, addrs, 'latest', { signal: ctx.signal, budgetMs: budget, allowance }) };
        } catch (e) {
          return { chainId, total: addrs.length, got: null, err: String((e as Error)?.message ?? e).slice(0, 200) };
        }
      }),
    );
    const views = new Map<string, RowControls>();
    for (const r of results) {
      if (!r.got) {
        notes.push(`Controls could not be read on ${chainLabel(r.chainId)}: ${r.err}`);
        continue;
      }
      for (const [a, c] of r.got.controls) views.set(`${r.chainId}:${a}`, rowView(c));
      for (const [a, why] of r.got.failed) views.set(`${r.chainId}:${a}`, failedRow(why));
      const unread = r.got.failed.size;
      const skipped = r.got.missing.length - unread;
      const chain = chainLabel(r.chainId);
      if (unread) notes.push(`Controls: ${unread} of ${r.total} rows on ${chain} could not be read (${(r.got.error ?? '').slice(0, 120)}); refresh controls for this list to try again.`);
      if (skipped > 0)
        notes.push(
          r.got.stopped === 'allowance'
            ? `Controls: ${skipped} of ${r.total} rows on ${chain} were not probed: ${allowanceText()}. They fill in as the list is searched again (reads are cached for an hour), or an admin can read the whole list at once (Triage by control, or job controls:refresh).`
            : `Controls: ${skipped} of ${r.total} rows on ${chain} were not probed ${r.got.stopped === 'rpc' ? `because the RPC answered nothing (${(r.got.error ?? '').slice(0, 120)})` : `within the ${Math.round(budget / 1000)} s budget`}; open a row, or refresh controls for this list, to read them.`,
        );
    }
    for (const r of rows) {
      const v = views.get(`${r.chainId}:${r.address.toLowerCase()}`);
      if (v) r.extras.controls = v;
    }
    for (const n of notes) ctx.warn(n);
  },
});

/* ------------------------------------------------------------------ condition */

/** True when the core narrows expanded deployments through filterDeployments (CONDITION_HOOKS; this core does). */
const DEPLOYMENT_FILTERS = (() => {
  const hooks = (registry as unknown as { CONDITION_HOOKS?: unknown }).CONDITION_HOOKS;
  return Array.isArray(hooks) && hooks.includes('filterDeployments');
})();

const CONTROL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    owner: {
      enum: [...OWNER_KINDS],
      description:
        'kind of the effective controller (owner, else admin, else a DEFAULT_ADMIN_ROLE holder, else proxy admin); unknown: a switch or roles whose holder was not identified; none: no admin function found',
    },
    pausable: { type: 'boolean', description: 'has paused()/isPaused(), or a Curve kill switch that still works' },
    upgradeable: { type: 'boolean', description: 'EIP-1967 / beacon / ZeppelinOS proxy (or marked a proxy by Etherscan)' },
    paused: { type: 'boolean', description: 'paused or killed right now' },
  },
};

const conditionChain = (ctx: ConditionCtx) => (isChainId(ctx.chainId) ? chainLabel(ctx.chainId) : `chain ${ctx.chainId}`);

const conditionBase = {
  key: 'control',
  label: 'control structure',
  help: 'Keep deployments by who controls them, at the latest block: owner kind (eoa, safe, timelock, contract, unknown, renounced, none), pausable, upgradeable, paused now. It narrows another condition.',
  fields: { control: { type: 'object', description: 'who controls each deployment (all given fields must hold)', example: { owner: 'eoa', pausable: true }, schema: CONTROL_SCHEMA } },
  sanitize: (b: any) => ({ control: sanitizeControl(b?.control) }),
  validate: (q: any) => validateControl(q.control),
  active: (q: any) => controlActive(q.control),
};

/** Unchecked or dropped matches make the list partial: ctx.partial says so when the core has it, else ctx.warn. */
const reporter = (ctx: ConditionCtx) => {
  const corePartial = (ctx as { partial?: unknown }).partial;
  return typeof corePartial === 'function' ? (m: string) => (corePartial as (m: string) => void)(m) : (m: string) => ctx.warn(m);
};

if (DEPLOYMENT_FILTERS)
  registerCondition({
    ...conditionBase,
    filterDeployments: (rows: CandidateRow[], q: any, ctx: ConditionCtx) => filterDeployments(rows, q.control as ControlFilter, ctx, conditionChain(ctx), reporter(ctx)),
  } as registry.Condition);
else
  registerCondition({
    ...conditionBase,
    filter: (rows, q, ctx) => filterCandidates(rows, q.control as ControlFilter, ctx, conditionChain(ctx), reporter(ctx), q.includeProxies !== false),
  });

/* ------------------------------------------------------------------ routes */

const ADDRESS_LIST_MAX = 100;

/** A limited caller's answers at past blocks: kept in memory only (they never grow the database), most recent last. */
const pastReads = new Map<string, Controls>();
const PAST_READS_MAX = 256;

/**
 * One contract's controls for GET /api/controls/<chain>/<address>. Exempt callers (cost.ts: a plain local server, the
 * admin) get the cache, else a probe that is cached. Everyone else gets cached answers for free, and fresh probes only
 * of contracts the index knows, at most READS_IN_FLIGHT at a time and within the client's fresh-probe budget; a probe
 * at a past block is kept in memory, not in controls_cache, so a reader cannot grow the database by asking for block
 * after block.
 */
export async function readOne(ctx: Pick<registry.Ctx, 'server' | 'ip'> & { cost?: registry.CostCtx }, chainId: number, address: string, block: number | 'latest'): Promise<Controls> {
  const probe = async (persist: boolean) => {
    const got = await getControls(chainId, [address], block, { budgetMs: 25_000, persist });
    const c = got.controls.get(address);
    if (!c) throw httpError(502, `Could not read the contract's controls: ${got.error ?? 'the probe timed out'}`);
    return c;
  };
  const cost = costOf(ctx);
  if (!limited(cost)) return probe(true);
  const cached = cacheGet(chainId, address, block);
  if (cached) return cached;
  const memo = `${chainId}:${address}:${block}`;
  const hit = pastReads.get(memo);
  if (hit) {
    pastReads.delete(memo);
    pastReads.set(memo, hit);
    return hit;
  }
  if (!stmt('SELECT 1 FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, address))
    throw httpError(
      403,
      'Reading the control of an address that is not in the index needs the admin token on this server (other callers get cached answers only). Index the contract first, or ask an admin to read it.',
    );
  const leave = enterRead(ctx);
  if (!leave) throw httpError(429, `At most ${READS_IN_FLIGHT} control reads at once per client: wait for one to finish.`, { 'retry-after': '2' });
  try {
    if (!takeProbes(cost, 1)) throw httpError(429, `No fresh control reads left for now: ${allowanceText()}. Try again in a minute.`, { 'retry-after': '60' });
    const c = await probe(block === 'latest');
    if (block !== 'latest') {
      pastReads.set(memo, c);
      while (pastReads.size > PAST_READS_MAX) pastReads.delete(pastReads.keys().next().value as string);
    }
    return c;
  } finally {
    leave();
  }
}

function chainOf(param: string): number {
  const id = Number(param);
  if (!isChainId(id)) throw httpError(400, `Unknown chain id ${param.slice(0, 12)}`);
  return id;
}

/** ?block= : 'latest' (default) or a positive block number. */
export function blockParam(v: string | null): number | 'latest' {
  if (v === null || v === '' || v === 'latest') return 'latest';
  if (!/^\d{1,12}$/.test(v) || Number(v) < 1) throw httpError(400, 'block must be "latest" or a block number');
  return Number(v);
}

const CONTROLLER_SCHEMA = {
  type: 'object',
  description: 'a controlling address: {address, kind (eoa|safe|timelock|renounced|contract), role, name?, label?, indexed?, threshold?, owners?, ownersTotal?, version?, modules?, delaySec?, timelock?, delegate?, controllers?, note?}',
};
const CONTROLS_RESPONSE = {
  type: 'object',
  description:
    'Controls: summary, ownerKind, owner, admin, accessControl {count, admins}, proxyAdmin, pendingOwner, factoryAdmin (Controller trees), paused, killed, pausable, killable, upgradeable, proxy, asOfBlock, asOfTime, latest, probedAt, notes',
  properties: { owner: CONTROLLER_SCHEMA, admin: CONTROLLER_SCHEMA, proxyAdmin: CONTROLLER_SCHEMA, pendingOwner: CONTROLLER_SCHEMA, factoryAdmin: CONTROLLER_SCHEMA },
};
const ROW_RESPONSE = { type: 'object', description: `the compact view of row.extras.controls: ${ROW_KEYS.join(', ')} (and error when it could not be read)` };

registerRoutes([
  {
    method: 'GET',
    path: /^\/api\/controls\/(\d{1,10})\/(0x[0-9a-fA-F]{40})$/,
    rateLimit: 60,
    describe:
      'Who controls one contract (owner, admin, role admins, proxy admin, Safe signers, timelock delay, pause state) at ?block=latest|N; cached, probed when missing (callers without the admin token: indexed contracts only, within a fresh-read budget)',
    summary: 'Controls of one contract',
    params: { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d+$', description: 'chain id' }, { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }] },
    query: { type: 'object', properties: { block: { type: 'string', pattern: '^(latest|\\d+)$', description: 'default latest' } } },
    response: CONTROLS_RESPONSE,
    handler: async (ctx) => {
      const chainId = chainOf(ctx.params[0]);
      const address = ctx.params[1].toLowerCase();
      const block = blockParam(ctx.url.searchParams.get('block'));
      ctx.send(200, await readOne(ctx, chainId, address, block));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/controls\/(\d{1,10})$/,
    rateLimit: 120,
    describe: `Cached controls for up to ${ADDRESS_LIST_MAX} addresses (?addresses=0x..,0x..&block=latest|N&full=1); never probes (null when not cached). Compact row views unless full=1`,
    summary: 'Cached controls for a list',
    params: { type: 'array', prefixItems: [{ type: 'string', pattern: '^\\d+$', description: 'chain id' }] },
    query: {
      type: 'object',
      required: ['addresses'],
      properties: {
        addresses: { type: 'string', description: `comma-separated, at most ${ADDRESS_LIST_MAX}` },
        block: { type: 'string', pattern: '^(latest|\\d+)$' },
        full: { type: 'string', enum: ['0', '1'], description: '1: the full trees (default: the compact row views)' },
      },
    },
    response: { type: 'object', properties: { chainId: { type: 'integer' }, block: {}, controls: { type: 'object', additionalProperties: { oneOf: [ROW_RESPONSE, CONTROLS_RESPONSE, { type: 'null' }] } } } },
    handler: (ctx) => {
      const chainId = chainOf(ctx.params[0]);
      const block = blockParam(ctx.url.searchParams.get('block'));
      const full = ctx.url.searchParams.get('full');
      if (full !== null && full !== '0' && full !== '1') throw httpError(400, 'full: 0 or 1');
      const raw = (ctx.url.searchParams.get('addresses') ?? '').slice(0, ADDRESS_LIST_MAX * 43 + 10);
      const list = [...new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
      if (!list.length) throw httpError(400, 'addresses: give up to 100 comma-separated 0x addresses');
      if (list.length > ADDRESS_LIST_MAX) throw httpError(400, `addresses: at most ${ADDRESS_LIST_MAX}`);
      const bad = list.find((a) => !/^0x[0-9a-f]{40}$/.test(a));
      if (bad) throw httpError(400, `addresses: not an address: ${bad.slice(0, 44)}`);
      const out: Record<string, Controls | RowControls | null> = {};
      for (const [a, c] of cachedMany(chainId, list, block)) out[a] = c && full !== '1' ? rowView(c) : c;
      ctx.send(200, { chainId, block, controls: out });
    },
  },
  {
    method: 'POST',
    path: /^\/api\/controls\/refresh$/,
    rateLimit: 20,
    describe: `Probe again, bypassing the cache: {"chainId", "addresses": [...] (at most ${MAX_REFRESH_ADDRESSES})} or {"commitmentId"}, optional "block"; starts job controls:refresh (202)`,
    summary: 'Refresh controls (job)',
    body: {
      type: 'object',
      properties: {
        chainId: { type: ['integer', 'string'] },
        addresses: { type: 'array', items: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }, maxItems: MAX_REFRESH_ADDRESSES },
        commitmentId: { type: 'string', pattern: '^[0-9a-f]{16}$' },
        block: { oneOf: [{ const: 'latest' }, { type: 'integer', minimum: 1, maximum: 999_999_999_999 }, { type: 'string', pattern: '^\\d{1,12}$' }] },
      },
    },
    response: { type: 'object', properties: { job: { type: 'object' }, deduped: { type: 'boolean' } } },
    handler: async (ctx) => {
      const body = await ctx.body();
      // The checks a job would otherwise fail on, answered now: bad params 400, an unknown result 404, a block past the head 400.
      const p = normalizeRefresh(body);
      const errs = validateRefresh(p, { checkStored: false });
      if (errs.length) throw httpError(400, errs.join('; '));
      if (p.commitmentId && !storedResultExists(p.commitmentId)) throw httpError(404, `No stored result ${p.commitmentId} (unknown, or pruned)`);
      if (typeof p.block === 'number' && p.chainId !== undefined) {
        const head = await rpc(p.chainId)
          .blockNumber()
          .catch(() => null);
        if (head !== null && p.block > head) throw httpError(400, `Block ${p.block} is past ${getChain(p.chainId).name}'s head (${head}).`);
      }
      const { id, deduped } = submitJob('controls:refresh', body);
      ctx.send(deduped ? 200 : 202, { job: getJob(id), deduped });
    },
  },
]);

/* ------------------------------------------------------------------ job */

registerJob({
  type: 'controls:refresh',
  describe: 'Probe owner, admin, role admins, proxy admin, Safe signers, timelock delay and pause state again for a list (bypasses the cache)',
  normalize: normalizeRefresh,
  validate: (p: RefreshParams) => validateRefresh(p),
  key: (p: RefreshParams) => refreshKey(p),
  paramsSchema: {
    type: 'object',
    properties: {
      chainId: { type: 'integer' },
      addresses: { type: 'array', items: { type: 'string' }, maxItems: MAX_REFRESH_ADDRESSES },
      commitmentId: { type: 'string', pattern: '^[0-9a-f]{16}$' },
      block: { oneOf: [{ const: 'latest' }, { type: 'integer', minimum: 1, maximum: 999_999_999_999 }] },
    },
  },
  run: (p: RefreshParams, ctx) => runRefresh(p, { signal: ctx.signal, progress: ctx.progress, log: ctx.log }),
});

/* ------------------------------------------------------------------ CLI */

function cliChain(v: unknown): number {
  return v === undefined ? 1 : parseChain(String(v));
}
function cliBlock(v: unknown): number | 'latest' {
  if (v === undefined || v === 'latest') return 'latest';
  if (!/^\d{1,12}$/.test(String(v)) || Number(v) < 1) throw new Error('--block takes "latest" or a block number');
  return Number(v);
}

registerCommands([
  {
    name: 'controls show',
    summary: 'who can pause or upgrade a contract: owner, admin, role admins, proxy admin, Safe signers, timelock delay, pause state',
    usage: 'controls show <address> [--chain C] [--block B] [--json] [--fresh]',
    group: 'Controls',
    help: 'Reads the chain (Multicall3 + proxy slots), follows controllers two levels deep, and caches the answer (latest: one hour; a block: for good).',
    options: {
      chain: { type: 'string', describe: 'chain id or name (default ethereum)' },
      block: { type: 'string', describe: 'block number, or latest (default)' },
      json: { type: 'boolean', describe: 'print the result as JSON' },
      fresh: { type: 'boolean', describe: 'ignore the cache and probe again' },
    },
    run: async ({ values, positionals }) => {
      const address = String(positionals[0] ?? '').trim().toLowerCase();
      if (!isAddress(address)) throw new Error('Usage: controls show <0x address> [--chain C] [--block B]');
      const chainId = cliChain(values.chain);
      const block = cliBlock(values.block);
      const got = await getControls(chainId, [address], block, { force: !!values.fresh });
      const c = got.controls.get(address);
      if (!c) throw new Error(`Could not read controls: ${got.error ?? 'no answer'}`);
      if (values.json) {
        process.stdout.write(`${termJson(c, 2)}\n`);
        return;
      }
      const row = stmt('SELECT name FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, address) as { name: string | null } | undefined;
      process.stdout.write(formatControls(c, row?.name ?? null));
      process.stderr.write(`${got.fromCache ? 'from the cache' : `probed in ${got.tookMs} ms with ${got.stats.requests} RPC requests (${got.stats.posts} HTTP posts)`}\n`);
    },
  },
  {
    name: 'controls refresh',
    summary: 'probe control again for every row of a stored result, or for addresses (bypasses the cache)',
    usage: 'controls refresh --commitment <id> [--block B] [--json]\ncontrols refresh --chain C <address>... [--block B] [--json]',
    group: 'Controls',
    options: {
      commitment: { type: 'string', describe: 'id of a stored result (the 16-hex list id)' },
      chain: { type: 'string', describe: 'chain id or name (with addresses; with --commitment, only that chain)' },
      block: { type: 'string', describe: 'block number, or latest (default)' },
      json: { type: 'boolean', describe: 'print the job result as JSON' },
    },
    run: async ({ values, positionals }) => {
      const p = normalizeRefresh({
        commitmentId: values.commitment,
        chainId: values.chain ?? (positionals.length ? 1 : undefined),
        addresses: positionals.length ? positionals : undefined,
        block: values.block,
      });
      const errs = validateRefresh(p);
      if (errs.length) throw new Error(errs.join('; '));
      let last = 0;
      const res = await runRefresh(p, {
        progress: (done, total) => {
          if (Date.now() - last > 1000 || done === total) {
            last = Date.now();
            process.stderr.write(`  ${done}/${total}\n`);
          }
        },
        log: (m) => process.stderr.write(`${m}\n`),
      });
      if (values.json) {
        process.stdout.write(`${termJson(res, 2)}\n`);
        return;
      }
      process.stdout.write(`Probed ${res.probed} of ${res.total} at ${res.block}${res.failed ? ` (${res.failed} failed)` : ''}.\n`);
      if (p.commitmentId) {
        const rows = (readCommitment(p.commitmentId)?.result?.results ?? []) as { chainId?: number; address: string; totalUsd?: number }[];
        const byChain = new Map<number, string[]>();
        for (const r of rows) byChain.set(Number(r.chainId ?? 1), [...(byChain.get(Number(r.chainId ?? 1)) ?? []), r.address]);
        const lookup = new Map<string, Controls | null>();
        for (const [c, list] of byChain) for (const [a, v] of cachedMany(c, list, p.block)) lookup.set(`${c}:${a}`, v);
        process.stdout.write(`\n${formatTriage(triage(rows.map((r) => ({ chainId: Number(r.chainId ?? 1), address: r.address, totalUsd: r.totalUsd, controls: lookup.get(`${Number(r.chainId ?? 1)}:${r.address.toLowerCase()}`) ?? null }))))}`);
      } else {
        for (const [k, n] of Object.entries(res.byKind)) process.stdout.write(`  ${k.padEnd(10)} ${n}\n`);
      }
    },
  },
]);
