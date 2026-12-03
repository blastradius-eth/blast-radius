/**
 * Private read-only lookup of already recorded LP observations. It never follows public Function Search rows,
 * reads live state, starts a review, values assets or writes analysis caches. Current managed scope is intersected
 * with the last completed observation of each deployment before checking the saved executable's selector.
 */
import { createHash } from 'node:crypto';
import { isChainId } from '../../chains.ts';
import { stmt } from '../../db/db.ts';
import { disassemble, hexToBytes } from '../bytecode/evm.ts';
import { parseMetadata } from '../bytecode/metadata.ts';
import { extractSelectors } from '../bytecode/selectors.ts';
import { ADDRESS, loadInventory, MAX_DEPLOYMENTS } from './inventory.ts';
import type { IncidentExposure } from './exposure.ts';

export const FUNCTION_LIQUIDITY_REVIEW_LIMIT = 25;
const MAX_RECORDED_RUNTIME_BYTES = 24_576; // Same EIP-170 bound as recorded incident code.
const HASH = /^[0-9a-f]{64}$/i;
const BLOCK_HASH = /^0x[0-9a-f]{64}$/i;
const REVIEW_ID = /^ir_[0-9a-f]{24}$/;
const CATEGORIES = ['matchedPool', 'heldLp', 'associatedPools'] as const;
const STATUS = new Set(['complete', 'partial', 'unknown', 'not-applicable']);
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const nullableNumber = (value: unknown) => value === null || nonnegative(value);
const rawAmount = (value: unknown) => value === null || typeof value === 'string' && /^\d{1,78}$/.test(value);
const positiveRaw = (value: unknown) => typeof value === 'string' && rawAmount(value) && /[1-9]/.test(value);
const texts = (value: unknown) => Array.isArray(value) && value.length <= 1_000 && value.every((text) => typeof text === 'string' && text.length <= 2_000);

export type FunctionLiquidityRow = {
  chainId: number;
  address: string;
  block: string;
  blockHash: string;
  reviewId: string;
  recordedAt: number;
  exposureStatus: 'ready' | 'unavailable';
  exposure?: IncidentExposure;
};
type SavedReview = { id: string; created_at: number; finished_at: number | null; seed: string; result: string; snapshot: string };
type Observation = { review: SavedReview; result: ObjectValue; match: ObjectValue };

function validAsset(value: unknown): boolean {
  if (!object(value) || typeof value.token !== 'string' || (value.token !== 'native' && !ADDRESS.test(value.token))
    || typeof value.symbol !== 'string' || value.symbol.length > 128
    || !(value.decimals === null || Number.isInteger(value.decimals) && Number(value.decimals) >= 0 && Number(value.decimals) <= 77)
    || !rawAmount(value.rawAmount) || !rawAmount(value.rawBalance) || !nullableNumber(value.amount) || !nullableNumber(value.usd)
    || !texts(value.provenance) || !texts(value.notes)) return false;
  if (value.price === null) return true;
  return object(value.price) && nonnegative(value.price.usd) && value.price.usd > 0
    && ['defillama', 'pool', 'dex', 'curve-lp', 'vault'].includes(String(value.price.source))
    && nonnegative(value.price.confidence) && value.price.confidence <= 1
    && (value.price.capUsd === undefined || nonnegative(value.price.capUsd));
}
const assets = (value: unknown) => Array.isArray(value) && value.length <= 1_000 && value.every(validAsset);

function validExposure(value: unknown, chainId: number, address: string, block: number): value is IncidentExposure {
  if (!object(value) || value.chainId !== chainId || value.address !== address || value.block !== block
    || !Number.isSafeInteger(value.timestamp) || Number(value.timestamp) <= 0 || !object(value.categories)
    || !object(value.coverage) || !Array.isArray(value.overlaps) || !texts(value.notes)) return false;
  for (const key of CATEGORIES) {
    const c = value.categories[key];
    if (!object(c) || !STATUS.has(String(c.status)) || !nullableNumber(c.knownUsd) || !assets(c.assets) || !texts(c.unknowns)
      || !Array.isArray(c.pools) || c.pools.length > 100 || !Array.isArray(c.positions) || c.positions.length > 50) return false;
    for (const pool of c.pools) if (!object(pool) || typeof pool.address !== 'string' || !ADDRESS.test(pool.address)
      || pool.block !== block || !assets(pool.assets) || !nullableNumber(pool.knownUsd) || !texts(pool.unknowns) || !texts(pool.provenance)) return false;
    for (const position of c.positions) if (!object(position) || typeof position.token !== 'string' || !ADDRESS.test(position.token)
      || typeof position.backingPool !== 'string' || !ADDRESS.test(position.backingPool) || !nonnegative(position.share) || position.share > 1
      || !positiveRaw(position.heldRaw) || !positiveRaw(position.supplyRaw)
      || !assets(position.assets) || !nullableNumber(position.knownUsd) || !texts(position.unknowns) || !texts(position.provenance)) return false;
    if (key === 'heldLp') {
      // Held LP totals only include recorded claims. For duplicate claims on one backing pool, retain the largest.
      if (c.pools.length) return false;
      const byPool = new Map<string, number>();
      for (const position of c.positions) {
        const pool = position.backingPool.toLowerCase();
        byPool.set(pool, Math.max(byPool.get(pool) ?? 0, position.knownUsd ?? 0));
      }
      const backingUsd = [...byPool.values()].reduce((sum, value) => sum + value, 0);
      const tolerance = backingUsd * 50 * Number.EPSILON;
      if (typeof c.knownUsd === 'number' && c.knownUsd > backingUsd + tolerance) return false;
    }
    // Older valid observations can lack structured evidence; malformed structured counts cannot become zeroes.
    if (c.evidence !== undefined) {
      const e = c.evidence;
      if (!object(e) || !['assets-observed', 'none-observed', 'unresolved', 'not-applicable'].includes(String(e.finding))
        || !['checkedCandidates', 'nonzeroCandidates', 'excludedNotDeployed', 'unresolvedCandidates', 'unsupportedCandidates', 'unpricedAssets']
          .every((name) => Number.isSafeInteger(e[name]) && Number(e[name]) >= 0)
        || typeof e.scopeIncomplete !== 'boolean' || typeof e.knownUsdIsLowerBound !== 'boolean' || !texts(e.notes)) return false;
    }
  }
  return true;
}

function recordedSelectors(review: SavedReview): { selectors: Set<number>; codeHash: string } | null {
  let seed: unknown;
  let snapshot: unknown;
  try { seed = JSON.parse(review.seed); snapshot = JSON.parse(review.snapshot); } catch { return null; }
  if (!object(seed) || !object(snapshot) || snapshot.complete !== true || snapshot.status !== 'ok' || !object(snapshot.executable)) return null;
  const executable = snapshot.executable;
  if (typeof executable.code !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(executable.code)
    || executable.code.length > 2 + MAX_RECORDED_RUNTIME_BYTES * 2 || /^0xfe71/i.test(executable.code)
    || typeof seed.codeHash !== 'string' || !HASH.test(seed.codeHash) || typeof executable.codeHash !== 'string') return null;
  const bytes = hexToBytes(executable.code);
  const codeHash = createHash('sha256').update(bytes).digest('hex');
  if (codeHash !== seed.codeHash.toLowerCase() || codeHash !== executable.codeHash.toLowerCase()) return null;
  const metadata = parseMetadata(bytes);
  const body = bytes.subarray(0, metadata?.offset ?? bytes.length);
  return { selectors: new Set(extractSelectors(body, disassemble(body)).selectors), codeHash };
}

type HeldLp = IncidentExposure['categories']['heldLp'];

/** Display projections exclude opaque private notes and raw backing-pool balances. */
function viewerAsset(value: HeldLp['assets'][number]) {
  return {
    token: value.token, symbol: value.symbol, decimals: value.decimals, rawAmount: value.rawAmount,
    amount: value.amount, usd: value.usd,
    ...(typeof value.capped === 'boolean' ? { capped: value.capped } : {}),
    price: value.price ? {
      usd: value.price.usd, source: value.price.source, confidence: value.price.confidence,
      ...(nonnegative(value.price.capUsd) ? { capUsd: value.price.capUsd } : {}),
    } : null,
    provenance: [] as string[], notes: [] as string[],
  };
}

function viewerPositions(positions: HeldLp['positions']) {
  return positions.map((position) => ({
    token: position.token, backingPool: position.backingPool,
    kind: ['v2', 'curve'].includes(position.kind) ? position.kind : 'recorded',
    heldRaw: position.heldRaw, supplyRaw: position.supplyRaw, share: position.share,
    ...(position.lpTokenMeta && typeof position.lpTokenMeta.symbol === 'string' && position.lpTokenMeta.symbol.length <= 128
      && Number.isInteger(position.lpTokenMeta.decimals) && position.lpTokenMeta.decimals >= 0 && position.lpTokenMeta.decimals <= 77
      ? { lpTokenMeta: { symbol: position.lpTokenMeta.symbol, decimals: position.lpTokenMeta.decimals } } : {}),
    knownUsd: position.knownUsd, status: STATUS.has(position.status) ? position.status : 'unknown', assets: position.assets.map(viewerAsset),
    unknowns: position.unknowns.length ? ['Some recorded LP position checks were incomplete.'] : [],
    provenance: [] as string[],
  }));
}

function viewerExposure(exposure: IncidentExposure) {
  const held = exposure.categories.heldLp;
  const positions = viewerPositions(held.positions);
  const e = held.evidence;
  const evidence = e ? {
    finding: e.finding, checkedCandidates: e.checkedCandidates, nonzeroCandidates: e.nonzeroCandidates,
    excludedNotDeployed: e.excludedNotDeployed, unresolvedCandidates: e.unresolvedCandidates,
    unsupportedCandidates: e.unsupportedCandidates, unpricedAssets: e.unpricedAssets,
    scopeIncomplete: e.scopeIncomplete, knownUsdIsLowerBound: e.knownUsdIsLowerBound,
    notes: [
      ...(e.scopeIncomplete ? ['LP token discovery is limited to the recorded candidates.'] : []),
      ...(e.unpricedAssets ? ['Some positive backing assets have no recorded USD price.'] : []),
      ...(new Set(positions.map((position) => position.backingPool.toLowerCase())).size < positions.length
        ? ['Only the largest recorded claim per backing pool enters the known holdings value.'] : []),
    ],
  } : undefined;
  const c = exposure.coverage;
  const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
  return {
    chainId: exposure.chainId, address: exposure.address, block: exposure.block, timestamp: exposure.timestamp,
    categories: { heldLp: {
      status: held.status, knownUsd: held.knownUsd, positions, pools: [], assets: held.assets.map(viewerAsset),
      unknowns: held.unknowns.length ? ['Some recorded LP holdings checks were incomplete.'] : [],
      ...(evidence ? { evidence } : {}),
    } },
    coverage: {
      complete: false,
      ...(count(c.heldCandidates) ? { heldCandidates: c.heldCandidates } : {}),
      ...(count(c.heldCandidatesChecked) ? { heldCandidatesChecked: c.heldCandidatesChecked } : {}),
      ...(count(c.heldCandidatesTruncated) ? { heldCandidatesTruncated: c.heldCandidatesTruncated } : {}),
      ...(c.limits && count(c.limits.heldTokens) ? { limits: { heldTokens: c.limits.heldTokens } } : {}),
    },
  };
}

function viewerRow(row: FunctionLiquidityRow) {
  return {
    chainId: row.chainId, address: row.address, block: row.block, recordedAt: row.recordedAt,
    exposureStatus: row.exposureStatus,
    ...(row.exposure ? { exposure: viewerExposure(row.exposure) } : {}),
  };
}

function inventoryKeys(chainId?: number, scope?: ReadonlySet<string>) {
  const keys = new Set<string>();
  for (const entry of loadInventory().entries) {
    const key = `${entry.chainId}:${entry.address}`;
    if ((chainId === undefined || entry.chainId === chainId) && (!scope || scope.has(key))) keys.add(key);
  }
  return keys;
}

/** Only this bounded completed-history query is read; timestamps and saved values remain historical evidence. */
function savedFunctionRows(selector: string, managed: ReadonlySet<string>): FunctionLiquidityRow[] {
  if (!managed.size) return [];
  const selectorNumber = parseInt(selector.slice(2), 16);
  const reviews = stmt(`SELECT r.id, recent.created_at, recent.finished_at, r.seed, r.result, r.snapshot
    FROM (
      SELECT r.rowid AS record_rowid, r.created_at, j.finished_at
      FROM incident_reviews r JOIN jobs j ON j.id = r.job_id
      WHERE j.type = 'incident:review' AND j.status = 'done'
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?
    ) recent JOIN incident_reviews r ON r.rowid = recent.record_rowid
    ORDER BY recent.created_at DESC, recent.record_rowid DESC`).all(FUNCTION_LIQUIDITY_REVIEW_LIMIT) as SavedReview[];
  const latest = new Map<string, Observation>();
  for (const review of reviews) {
    let result: unknown;
    try { result = JSON.parse(review.result); } catch { continue; }
    if (!object(result) || result.phase !== 'complete' || !Array.isArray(result.matches) || result.matches.length > MAX_DEPLOYMENTS) continue;
    for (const match of result.matches) {
      if (!object(match) || !isChainId(match.chainId) || typeof match.address !== 'string' || !ADDRESS.test(match.address)) continue;
      const key = `${match.chainId}:${match.address.toLowerCase()}`;
      // Do not filter by selector, exposure availability or snapshot validity before choosing the newest record.
      if (managed.has(key) && !latest.has(key)) latest.set(key, { review, result, match });
    }
  }
  const analyzed = new Map<string, ReturnType<typeof recordedSelectors>>();
  const rows: FunctionLiquidityRow[] = [];
  for (const { review, result, match } of latest.values()) {
    if (!REVIEW_ID.test(review.id) || !isChainId(match.chainId) || typeof match.address !== 'string'
      || typeof match.block !== 'string' || !/^\d{1,16}$/.test(match.block) || !Number.isSafeInteger(Number(match.block))
      || typeof match.blockHash !== 'string' || !BLOCK_HASH.test(match.blockHash) || !Array.isArray(result.chains)) continue;
    const checked = result.chains.find((entry) => object(entry) && entry.chainId === match.chainId);
    if (!object(checked) || !['complete', 'partial'].includes(String(checked.status)) || checked.block !== match.block
      || typeof checked.blockHash !== 'string' || checked.blockHash.toLowerCase() !== match.blockHash.toLowerCase()) continue;
    if (!analyzed.has(review.id)) analyzed.set(review.id, recordedSelectors(review));
    const executable = analyzed.get(review.id);
    if (!executable || typeof match.codeHash !== 'string' || match.codeHash.toLowerCase() !== executable.codeHash || !executable.selectors.has(selectorNumber)) continue;
    const address = match.address.toLowerCase();
    const recordedAt = Number.isSafeInteger(review.finished_at) && Number(review.finished_at) >= 0 ? review.finished_at! : review.created_at;
    if (!Number.isSafeInteger(recordedAt) || recordedAt < 0) continue;
    const row: FunctionLiquidityRow = { chainId: match.chainId, address, block: match.block, blockHash: match.blockHash.toLowerCase(),
      reviewId: review.id, recordedAt, exposureStatus: 'unavailable' };
    if (match.exposureStatus === 'ready' && validExposure(match.exposure, match.chainId, address, Number(match.block))) {
      row.exposureStatus = 'ready';
      row.exposure = match.exposure;
    }
    rows.push(row);
  }
  rows.sort((a, b) => a.chainId - b.chainId || a.address.localeCompare(b.address));
  return rows;
}

export function savedFunctionLiquidity(selector: string, chainId?: number, options: { canOpenReview?: boolean } = {}) {
  const normalized = selector.toLowerCase();
  const canOpenReview = options.canOpenReview !== false;
  const rows = savedFunctionRows(normalized, inventoryKeys(chainId));
  return { selector: normalized, reviewLimit: FUNCTION_LIQUIDITY_REVIEW_LIMIT, canOpenReview, rows: canOpenReview ? rows : rows.map(viewerRow) };
}

/** Operators verify control independently before listing deployments in the server configuration. */
function managedScope(): Set<string> | null {
  const raw = process.env.BLAST_MANAGED_LP_SCOPE?.trim();
  if (!raw || raw.length > 16_384) return null;
  let entries: unknown;
  try { entries = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(entries) || !entries.length || entries.length > MAX_DEPLOYMENTS) return null;
  const keys = new Set<string>();
  for (const entry of entries) {
    if (!object(entry) || Object.keys(entry).length !== 2 || !isChainId(entry.chainId)
      || typeof entry.address !== 'string' || !ADDRESS.test(entry.address)) return null;
    const key = `${entry.chainId}:${entry.address.toLowerCase()}`;
    if (keys.has(key)) return null;
    keys.add(key);
  }
  return keys;
}

/** The live reader receives only the intersection of the managed inventory and the verified operator scope. */
export function verifiedManagedDeployments() {
  const scope = managedScope();
  if (!scope) return { scopeStatus: 'unconfigured' as const, entries: [] };
  return {
    scopeStatus: 'ready' as const,
    entries: loadInventory().entries.filter(({ chainId, address }) => scope.has(`${chainId}:${address}`)),
  };
}

export function managedFunctionLiquidity(selector: string, chainId?: number) {
  const normalized = selector.toLowerCase();
  const scope = managedScope();
  if (!scope) return { selector: normalized, scopeStatus: 'unconfigured', rows: [] };
  const rows = savedFunctionRows(normalized, inventoryKeys(chainId, scope)).map(({ chainId, address, block, recordedAt, exposureStatus, exposure }) => ({
    chainId, address, block, recordedAt, exposureStatus,
    matchedPoolUsd: exposure?.categories.matchedPool.knownUsd ?? null,
    heldLpUsd: exposure?.categories.heldLp.knownUsd ?? null,
    ...(exposure ? { positions: viewerPositions(exposure.categories.heldLp.positions) } : {}),
  }));
  return { selector: normalized, scopeStatus: 'ready', rows };
}
