// Display and ordering of private, previously recorded observations only. No combined exposure total is produced.
import { num, short, usd } from '../../lib.js';

const array = (rows) => Array.isArray(rows) ? rows : [];
const measured = (n) => n !== null && n !== undefined && Number.isFinite(Number(n)) && Number(n) >= 0;
const positive = (asset) => Number(asset?.amount) > 0 || (typeof asset?.rawAmount === 'string' && /^\d+$/.test(asset.rawAmount) && /[1-9]/.test(asset.rawAmount));
const money = (value) => Number(value) > 0 && Number(value) < 1 ? '<$1' : usd(value);

export function recordedHeldLp(row) {
  const category = row.exposureStatus === 'ready' ? row.exposure?.categories?.heldLp : null;
  if (!category) return { category: null, value: null, headline: 'Not recorded', detail: 'No saved LP holdings assessment.', tone: 'faint' };
  const evidence = category.evidence;
  const assets = array(category.assets);
  const positions = array(category.positions);
  const known = measured(category.knownUsd);
  const unpriced = evidence?.unpricedAssets || assets.filter((a) => positive(a) && !a.price).length;
  const incompleteZero = known && Number(category.knownUsd) === 0 && assets.some((a) => a.rawAmount === null);
  const checked = evidence?.checkedCandidates ?? row.exposure?.coverage?.heldCandidatesChecked;
  const noFinding = evidence?.finding === 'none-observed' || (!evidence && !positions.length && Number(checked) > 0);
  const limitations = [];
  if (Number(evidence?.unresolvedCandidates) > 0) limitations.push(`${num(evidence.unresolvedCandidates)} unresolved checks`);
  if (noFinding) return {
    category, value: Number(checked) > 0 || (known && !incompleteZero) ? 0 : null,
    headline: 'No LP positions found',
    detail: [Number(checked) > 0 ? `${num(checked)} tokens checked` : 'Recorded checks only', ...limitations].join(' · '), tone: '',
  };
  if (incompleteZero) return { category, value: null, headline: 'Balance reads incomplete', detail: 'Only a subset of balances was available.', tone: 'warn-text' };
  if (known && (Number(category.knownUsd) > 0 || (!unpriced && positions.length))) {
    const estimated = assets.some((a) => positive(a) && measured(a.usd) && a.price?.source === 'pool');
    const partial = evidence?.knownUsdIsLowerBound || category.status !== 'complete';
    return { category, value: Number(category.knownUsd), headline: `${money(category.knownUsd)}${estimated ? ' estimated' : partial ? ' known' : ''}`,
      detail: [unpriced ? `${num(unpriced)} positive unpriced asset${unpriced === 1 ? '' : 's'}` : '', estimated ? 'Includes pool-derived estimates' : '', partial ? 'Incomplete or limited evidence' : 'Recorded backing', ...limitations].filter(Boolean).join(' · '), tone: '' };
  }
  if (assets.some((a) => a.rawAmount !== null && a.rawAmount !== undefined)) return { category, value: null, headline: unpriced ? 'USD price missing' : 'USD value unavailable', detail: '', tone: 'warn-text' };
  if (category.status === 'not-applicable' || evidence?.finding === 'not-applicable') return { category, value: null, headline: 'No supported pool interface', detail: 'No category value was inferred.', tone: 'faint' };
  return { category, value: null, headline: 'Checks incomplete', detail: limitations.join(' · ') || 'No reliable saved USD value.', tone: 'warn-text' };
}

/** Use the saved held-LP category's deduplicated pro-rata value, never a sum of position claims. */
export function sortRecordedRows(rows) {
  return [...array(rows)].sort((a, b) => {
    const x = recordedHeldLp(a).value;
    const y = recordedHeldLp(b).value;
    if (x === null && y !== null) return 1;
    if (x !== null && y === null) return -1;
    if (x !== null && y !== null && x !== y) return y - x;
    return Number(a.chainId) - Number(b.chainId) || String(a.address).localeCompare(String(b.address)) || Number(b.block) - Number(a.block);
  });
}

export function recordedAmount(asset) {
  if (measured(asset?.amount) && !(Number(asset.amount) === 0 && positive(asset))) return new Intl.NumberFormat('en-US', { maximumSignificantDigits: 7, notation: Number(asset.amount) > 0 && Number(asset.amount) < 0.000001 ? 'scientific' : 'standard' }).format(Number(asset.amount));
  return typeof asset?.rawAmount === 'string' ? `${asset.rawAmount} base units` : 'amount unavailable';
}

export const recordedSymbol = (asset) => asset?.symbol && asset.symbol !== '?' ? asset.symbol : short(asset?.token);
export const poolPair = (pool) => array(pool?.assets).map(recordedSymbol).join(' / ') || 'Tokens not recorded';

/** Decimal placement uses strings, retaining every raw LP unit even beyond JavaScript number precision. */
export function lpTokenBalance(position) {
  const raw = position?.heldRaw;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return 'Balance not recorded';
  const digits = raw.replace(/^0+(?=\d)/, '');
  const group = (s) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const decimals = position.lpTokenMeta?.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return `${group(digits)} base units`;
  if (decimals === 0) return group(digits);
  const padded = digits.padStart(decimals + 1, '0');
  const fraction = padded.slice(-decimals).replace(/0+$/, '');
  return `${group(padded.slice(0, -decimals))}${fraction ? `.${fraction}` : ''}`;
}

export function lpOwnership(position) {
  const share = position?.share;
  if (!Number.isFinite(share) || share < 0 || share > 1) return 'Not recorded';
  if (share === 0 && typeof position.heldRaw === 'string' && /[1-9]/.test(position.heldRaw)) return 'Below recorded precision';
  const percent = share * 100;
  return `${new Intl.NumberFormat('en-US', { maximumSignificantDigits: 7, notation: percent > 0 && percent < 0.000001 ? 'scientific' : 'standard' }).format(percent)}%`;
}

export function lpPositionBacking(position) {
  if (!measured(position?.knownUsd)) return { headline: 'USD backing unavailable', detail: 'Underlying amounts or prices are incomplete.' };
  const estimated = array(position.assets).some((a) => positive(a) && a.price?.source === 'pool');
  const partial = position.status !== 'complete' || array(position.unknowns).length > 0;
  return { headline: `${money(position.knownUsd)}${estimated ? ' estimated' : partial ? ' known' : ''}`, detail: estimated ? 'Pro-rata backing includes pool-derived estimates.' : partial ? 'Known pro-rata backing; evidence is incomplete.' : 'Recorded pro-rata share of pool backing.' };
}
