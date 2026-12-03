import { CHAINS, chainLabel, isChainId } from '../../chains.ts';
import { getJob, submitJob } from '../../core/jobs.ts';
import { httpError, type Ctx, type Route } from '../../core/registry.ts';
import { stmt } from '../../db/db.ts';
import { filterIndexedDeployments } from '../bytecode/function-search.ts';
import { localTrusted } from '../../server/security.ts';
import { inspectRuntimeCode, renderRuntimeCode } from './code.ts';
import { ADDRESS, InventoryValidationError, loadInventory, saveInventory, type ManagedDeployment, type InventoryState } from './inventory.ts';
import { managedFunctionLiquidity, savedFunctionLiquidity, verifiedManagedDeployments } from './function-liquidity.ts';
import { measureManagedLiquidity } from './managed-market.ts';
import {
  annotateReview, attachReviewJob, createReview, listReviews, reviewView, REVIEW_STATUSES, storedReview,
  type Annotation, type Seed,
} from './store.ts';

const ID = '(ir_[0-9a-f]{24})';
const BLOCK_HASH = /^0x[0-9a-f]{64}$/i;
const CODE_HASH = /^[0-9a-f]{64}$/i;
const FORMATS = ['decompiled', 'disassembly', 'listing'] as const;
const route = (tail: string) => new RegExp(`^/api/incident${tail}$`);

function signedIn(ctx: Ctx): boolean {
  return localTrusted(ctx.server) || ctx.auth.via !== 'none';
}

function mayReview(ctx: Ctx): boolean {
  return localTrusted(ctx.server) || (ctx.server.adminRequired && ctx.auth.admin && ctx.auth.via !== 'none');
}

function requireReviewer(ctx: Ctx): void {
  if (!mayReview(ctx)) throw httpError(403, 'Incident review requires an admin sign-in or a local server.');
}

function requireCodeAccess(ctx: Ctx): void {
  if (!signedIn(ctx)) throw httpError(403, 'Sign in to inspect runtime code.');
  if (!ctx.cost.take('incident:inspect', 1, 16)) throw httpError(429, 'Code inspection limit reached. Try again shortly.');
}

function chainId(value: unknown): number {
  const parsed = typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : value;
  if (!isChainId(parsed)) throw httpError(400, 'Choose a supported chain.');
  return parsed;
}

function address(value: unknown): string {
  if (typeof value !== 'string' || !ADDRESS.test(value)) throw httpError(400, 'Enter a contract address.');
  return value.toLowerCase();
}

function blockNumber(value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value) || BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw httpError(400, 'Enter a valid block number.');
  }
  return BigInt(value);
}

function hash(value: unknown, pattern: RegExp, name: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw httpError(400, `Invalid ${name}.`);
  return value.toLowerCase();
}

function format(ctx: Ctx): (typeof FORMATS)[number] {
  const value = ctx.url.searchParams.get('format') ?? 'decompiled';
  if (value !== 'decompiled' && value !== 'disassembly' && value !== 'listing') throw httpError(400, 'Unknown code view.');
  return value;
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, 'Send a JSON object.');
  return value as Record<string, unknown>;
}

function requireReview(id: string) {
  const review = storedReview(id);
  if (!review) throw httpError(404, 'Review not found.');
  return review;
}

function preserveExpectedBlock(expected: string | null, actual: string): void {
  if (expected !== null && hash(expected, BLOCK_HASH, 'block hash') !== actual) {
    throw httpError(409, 'The block hash changed. Load the snapshot again.');
  }
}

async function codeView(ctx: Ctx): Promise<void> {
  requireCodeAccess(ctx);
  const query = ctx.url.searchParams;
  const target = query.get('target') ?? 'implementation';
  if (target !== 'deployment' && target !== 'implementation') throw httpError(400, 'Unknown code target.');
  const rawBlock = query.get('block');
  const blockHash = query.get('blockHash');
  const codeHash = query.get('codeHash');
  const output = await inspectRuntimeCode({
    chainId: chainId(query.get('chainId')),
    address: address(query.get('address')),
    block: rawBlock === null ? undefined : blockNumber(rawBlock),
    format: format(ctx), target,
  });
  preserveExpectedBlock(blockHash, output.snapshot.blockHash);
  if (codeHash !== null && hash(codeHash, CODE_HASH, 'code hash') !== output.code?.codeHash) {
    throw httpError(409, 'The selected code changed. Load the snapshot again.');
  }
  ctx.send(200, output);
}

async function startReview(ctx: Ctx): Promise<void> {
  requireReviewer(ctx);
  const body = jsonObject(await ctx.body());
  const raw = jsonObject(body.seed);
  const requested = body.chainIds;
  if (!Array.isArray(requested) || !requested.length || requested.length > CHAINS.length) {
    throw httpError(400, 'Select one or more assessment chains.');
  }
  const chains = [...new Set(requested.map(chainId))];
  const id = chainId(raw.chainId);
  const account = address(raw.address);
  const at = blockNumber(raw.block);
  const expectedBlock = hash(raw.blockHash, BLOCK_HASH, 'block hash');
  const expectedCode = hash(raw.codeHash, CODE_HASH, 'code hash');
  if (typeof raw.functionEntry !== 'number' || !Number.isSafeInteger(raw.functionEntry) || raw.functionEntry < 0) {
    throw httpError(400, 'Select a function from the recorded code.');
  }
  const evidence = typeof raw.evidence === 'string' ? raw.evidence.trim() : '';
  if (!evidence || evidence.length > 1000) throw httpError(400, 'Record the incident code evidence in up to 1000 characters.');

  let inventory: ManagedDeployment[];
  try {
    inventory = loadInventory().entries;
  } catch (e) {
    throw httpError(409, (e as Error).message);
  }
  if (!inventory.length) throw httpError(409, 'Configure an approved deployment inventory to start a review.');
  const candidates = inventory.filter((entry) => chains.includes(entry.chainId) && (entry.chainId !== id || entry.address !== account));
  if (!candidates.length) throw httpError(409, 'There are no other approved deployments on the selected chains.');
  const inFlight = () => stmt(`
    SELECT 1 FROM incident_reviews AS r JOIN jobs AS j ON j.id = r.job_id
    WHERE j.status IN ('queued', 'running') LIMIT 1
  `).get();
  if (inFlight()) throw httpError(409, 'A review is already running. Open it from Recent reviews.');

  const selected = await inspectRuntimeCode({ chainId: id, address: account, block: at, target: 'implementation', format: 'decompiled' });
  const { snapshot, code } = selected;
  preserveExpectedBlock(expectedBlock, snapshot.blockHash);
  if (!snapshot.complete || !snapshot.executable || !code || code.codeHash !== expectedCode) {
    throw httpError(409, 'Could not verify the selected incident implementation. Check the incident code evidence and reload the snapshot.');
  }
  const fn = selected.decompiled?.functions.find((item) => item.entry === raw.functionEntry
    && item.analyzed !== false && item.kind !== 'dispatcher' && item.name !== '__function_selector__');
  if (!fn) throw httpError(422, 'The selected function could not be recovered from this snapshot.');
  if (inFlight()) throw httpError(409, 'A review is already running. Open it from Recent reviews.');

  const seed: Seed = {
    chainId: id, address: account, block: String(snapshot.block), blockHash: snapshot.blockHash,
    codeHash: code.codeHash, functionEntry: fn.entry, functionSignature: fn.signature ?? fn.name,
    evidence, implementation: snapshot.proxy.implementation,
  };
  const reviewId = createReview(seed, snapshot, chains, candidates);
  const job = submitJob('incident:review', { reviewId });
  attachReviewJob(reviewId, job.id);
  ctx.send(202, { id: reviewId, status: getJob(job.id)?.status ?? 'queued' });
}

function managedLiquidityQuery(ctx: Ctx) {
  const admin = ctx.server.adminRequired && ctx.auth.admin && ctx.auth.via !== 'none';
  if (!admin && ctx.auth.lpViewer !== true) throw httpError(403, 'Sign in with an LP viewer or administrator token.');
  const query = ctx.url.searchParams;
  const selector = query.get('selector')?.toLowerCase();
  if (!selector || !/^0x[0-9a-f]{8}$/.test(selector)) throw httpError(400, 'Enter a four-byte hex selector.');
  const chainArg = query.get('chainId');
  if (query.size !== (chainArg === null ? 1 : 2)) throw httpError(400, 'Use only selector and chainId filters.');
  return { selector, chain: chainArg === null ? undefined : chainId(chainArg) };
}

async function liveManagedLiquidity(ctx: Ctx) {
  const { selector, chain } = managedLiquidityQuery(ctx);
  let scoped: ReturnType<typeof verifiedManagedDeployments>;
  try { scoped = verifiedManagedDeployments(); }
  catch {
    throw httpError(409, 'Recorded LP holdings are unavailable because the approved scope could not be loaded.');
  }
  const { scopeStatus, entries } = scoped;
  const matches = new Set<string>();
  for (const { id } of CHAINS) {
    if (chain !== undefined && id !== chain) continue;
    const addresses = entries.filter((entry) => entry.chainId === id).map((entry) => entry.address);
    for (const address of filterIndexedDeployments(id, addresses, selector)) matches.add(`${id}:${address}`);
  }
  // The reader's fixed, cached work is keyed to the verified inventory. The selector only filters this response.
  if (!matches.size) { ctx.send(200, { source: 'Infura', selector, scopeStatus, rows: [] }); return; }
  const measured = await measureManagedLiquidity(entries);
  // An inventory entry removed while the reader was in flight must not be returned.
  const current = verifiedManagedDeployments();
  const currentKeys = new Set(current.entries.map(({ chainId, address }) => `${chainId}:${address}`));
  const rows = measured.filter(({ chainId, address }) => {
    const key = `${chainId}:${address}`;
    return currentKeys.has(key) && matches.has(key);
  });
  ctx.send(200, { source: 'Infura', selector, scopeStatus: current.scopeStatus, rows });
}

export const ROUTES: Route[] = [
  {
    method: 'GET', path: route('/function-liquidity'), rateLimit: 30, lpViewer: true,
    describe: 'Read private saved LP observations for a selector within the current managed inventory; no live work',
    handler(ctx) {
      const canOpenReview = mayReview(ctx);
      if (!canOpenReview && ctx.auth.lpViewer !== true) requireReviewer(ctx);
      const selector = ctx.url.searchParams.get('selector');
      if (selector === null || !/^0x[0-9a-f]{8}$/i.test(selector)) throw httpError(400, 'Enter a four-byte hex selector.');
      const chainArg = ctx.url.searchParams.get('chainId');
      const selectedChain = chainArg === null ? undefined : chainId(chainArg);
      try { ctx.send(200, savedFunctionLiquidity(selector, selectedChain, { canOpenReview })); }
      catch (e) {
        if (e instanceof InventoryValidationError || e instanceof Error && (e.message.startsWith('BLAST_INCIDENT_INVENTORY') || e.message.startsWith('The saved incident inventory'))) {
          throw httpError(409, canOpenReview ? e.message : 'Recorded LP holdings are unavailable because the approved scope could not be loaded.');
        }
        throw e;
      }
    },
  },
  {
    method: 'GET', path: route('/managed-liquidity'), rateLimit: 30, lpViewer: true,
    describe: 'Read recorded pool and LP values for the operator-verified managed scope',
    handler(ctx) {
      const { selector, chain } = managedLiquidityQuery(ctx);
      try { ctx.send(200, managedFunctionLiquidity(selector, chain)); }
      catch (e) {
        if (e instanceof InventoryValidationError || e instanceof Error && (e.message.startsWith('BLAST_INCIDENT_INVENTORY') || e.message.startsWith('The saved incident inventory'))) {
          throw httpError(409, 'Recorded LP holdings are unavailable because the approved scope could not be loaded.');
        }
        throw e;
      }
    },
  },
  {
    method: 'GET', path: route('/managed-liquidity-live'), rateLimit: 30, lpViewer: true,
    describe: 'Read Infura pool TVL and LP balances for the operator-verified managed scope',
    handler: liveManagedLiquidity,
  },
  {
    method: 'GET', path: route('/inventory'), rateLimit: 60, describe: 'Read the private managed deployment inventory',
    handler(ctx) {
      requireReviewer(ctx);
      try { ctx.send(200, loadInventory()); }
      catch (e) { throw httpError(409, (e as Error).message); }
    },
  },
  {
    method: 'PUT', path: route('/inventory'), rateLimit: 30, describe: 'Save the private managed deployment inventory',
    async handler(ctx) {
      requireReviewer(ctx);
      const body = jsonObject(await ctx.body());
      let inventory: InventoryState;
      try { inventory = saveInventory(body.entries); }
      catch (e) {
        if (e instanceof InventoryValidationError) throw httpError(400, e.message);
        throw e;
      }
      ctx.send(200, inventory);
    },
  },
  {
    method: 'GET', path: route('/config'), rateLimit: 60, describe: 'Checks whether the private incident review workspace is configured',
    handler(ctx) {
      const canReview = mayReview(ctx);
      let inventory: ManagedDeployment[] = [];
      let inventorySource: InventoryState['source'] = 'empty';
      let reason = 'Configure an approved deployment inventory to start a review.';
      if (canReview) {
        try {
          const current = loadInventory();
          inventory = current.entries;
          inventorySource = current.source;
        } catch (e) {
          reason = (e as Error).message;
        }
      } else {
        reason = 'Sign in as an admin to use incident review.';
      }
      ctx.send(200, {
        canReview, enabled: inventory.length > 0, ...(canReview ? { inventorySource } : {}), ...(inventory.length ? {} : { reason }),
        chains: CHAINS.map(({ id }) => ({
          chainId: id, name: chainLabel(id), inventoryCount: inventory.filter((entry) => entry.chainId === id).length,
        })),
      });
    },
  },
  {
    method: 'GET', path: route('/code'), rateLimit: 20, describe: 'Inspect deployed runtime code at a recorded block',
    handler: codeView,
  },
  {
    method: 'GET', path: route('/reviews'), rateLimit: 60, describe: 'List recent private incident reviews',
    handler(ctx) {
      requireReviewer(ctx);
      ctx.send(200, { reviews: listReviews() });
    },
  },
  {
    method: 'POST', path: route('/reviews'), rateLimit: 6, describe: 'Start a private review of the configured deployment inventory',
    handler: startReview,
  },
  {
    method: 'GET', path: route(`/reviews/${ID}`), rateLimit: 60, describe: 'Read private incident evidence and exposure progress',
    handler(ctx) {
      requireReviewer(ctx);
      const review = reviewView(ctx.params[0]);
      if (!review) throw httpError(404, 'Review not found.');
      ctx.send(200, review);
    },
  },
  {
    method: 'GET', path: route(`/reviews/${ID}/code`), rateLimit: 20, describe: 'Inspect the preserved incident code without a fresh RPC read',
    async handler(ctx) {
      requireReviewer(ctx);
      requireCodeAccess(ctx);
      const { snapshot } = requireReview(ctx.params[0]);
      const code = snapshot.executable;
      if (!code) throw httpError(404, 'The incident code was not recorded.');
      const view = await renderRuntimeCode(code.code, format(ctx));
      ctx.send(200, { snapshot, target: 'implementation', code, ...view });
    },
  },
  {
    method: 'PATCH', path: route(`/reviews/${ID}/matches/(\\d{1,10})/(0x[0-9a-fA-F]{40})`),
    rateLimit: 30, describe: 'Record an analyst decision about a matched deployment',
    async handler(ctx) {
      requireReviewer(ctx);
      const value = jsonObject(await ctx.body());
      const status = REVIEW_STATUSES.find((s) => s === value.status);
      const note = value.note === undefined ? '' : value.note;
      if (!status || typeof note !== 'string' || note.length > 2000) throw httpError(400, 'Send a review status and an optional note up to 2000 characters.');
      const review: Annotation = { status, note: note.trim() };
      if (!annotateReview(ctx.params[0], chainId(ctx.params[1]), address(ctx.params[2]), review)) throw httpError(404, 'Match not found.');
      ctx.send(200, { review });
    },
  },
];
