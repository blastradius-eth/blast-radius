// Presentation derives from recorded evidence only. A limited search finding is never an exhaustive zero balance.
import { num, short, usd } from '../../lib.js';

const count = (n) => Number.isSafeInteger(Number(n)) && Number(n) > 0 ? Number(n) : 0;
const measured = (n) => n !== null && n !== undefined && Number.isFinite(Number(n)) && Number(n) >= 0;
const array = (xs) => Array.isArray(xs) ? xs : [];
const positiveRaw = (raw) => typeof raw === 'string' && /^\d+$/.test(raw) && /[1-9]/.test(raw);
export const positiveAmount = (asset) => Number(asset?.amount) > 0 || positiveRaw(asset?.rawAmount);

/** Preserve small positive balances instead of rounding them to a displayed zero. */
export function tokenAmount(asset) {
  if (measured(asset?.amount) && !(Number(asset.amount) === 0 && positiveRaw(asset.rawAmount))) {
    const n = Number(asset.amount);
    return new Intl.NumberFormat('en-US', {
      maximumSignificantDigits: 8,
      notation: n > 0 && (n < 0.000001 || n >= 1e15) ? 'scientific' : 'standard',
    }).format(n);
  }
  if (typeof asset?.rawAmount === 'string' && /^\d+$/.test(asset.rawAmount)) return `${asset.rawAmount} base units (decimals unavailable)`;
  return 'Amount unavailable';
}

export function assetPriceText(asset) {
  const p = asset?.price;
  if (!p) return positiveAmount(asset) ? 'USD price missing' : measured(asset?.usd) ? 'No positive balance to price' : 'USD valuation unavailable';
  const labels = { defillama: 'Timestamped DefiLlama price', pool: 'Pool-derived estimate', dex: 'DEX-derived estimate', 'curve-lp': 'Pool backing estimate', vault: 'Vault backing estimate' };
  const parts = [labels[p.source] || 'Recorded price'];
  if (Number.isFinite(p.confidence)) {
    const level = ['high', 'medium', 'low'].includes(p.level) ? p.level : p.confidence >= 0.8 ? 'high' : p.confidence >= 0.5 ? 'medium' : 'low';
    parts.push(`${level} confidence (score ${Number(p.confidence.toFixed(3))})`);
  }
  if (p.quoteSymbol) parts.push(`quoted in ${p.quoteSymbol}`);
  if (measured(p.capUsd)) parts.push(`backing cap ${usd(p.capUsd)}`);
  if (asset.capped === true) parts.push('value capped');
  else if (asset.capped === false && measured(p.capUsd)) parts.push('cap not reached');
  if (p.pool) parts.push(`pool ${short(p.pool)}`);
  if (p.note) parts.push(p.note);
  return parts.join(' · ');
}

/** Recorded asset rows, with positive unpriced balances first. No sum or deduplication is implied. */
export function assetHighlights(category) {
  return array(category?.assets).map((asset, index) => ({
    asset, index, amount: tokenAmount(asset),
    symbol: asset.symbol && asset.symbol !== '?' ? asset.symbol : short(asset.token),
    value: measured(asset.usd) ? usd(asset.usd) : positiveAmount(asset) && !asset.price ? 'USD price missing'
      : positiveAmount(asset) && !measured(asset.amount) ? 'Token decimals unavailable' : 'USD valuation incomplete',
    price: assetPriceText(asset),
  })).sort((a, b) => {
    const priority = (row) => positiveAmount(row.asset) && !measured(row.asset.usd) ? 0 : positiveAmount(row.asset) ? 1 : 2;
    return priority(a) - priority(b) || a.index - b.index;
  });
}

export function categorySummary(key, category, coverage = {}) {
  const c = category || {};
  const evidence = c.evidence || null;
  const assets = array(c.assets);
  const pools = array(c.pools);
  const positions = array(c.positions);
  const hasAmounts = assets.some((a) => measured(a.amount) || typeof a.rawAmount === 'string');
  const wholeAmounts = assets.some((a) => measured(a.amount));
  const unpriced = evidence ? count(evidence.unpricedAssets) : assets.filter((a) => positiveAmount(a) && !a.price).length;
  const estimated = assets.some((a) => positiveAmount(a) && measured(a.usd) && a.price?.source === 'pool');
  const checked = evidence ? count(evidence.checkedCandidates) : key === 'heldLp' ? count(coverage.heldCandidatesChecked) : 0;
  const unresolved = count(evidence?.unresolvedCandidates);
  const unsupported = count(evidence?.unsupportedCandidates);
  const excluded = count(evidence?.excludedNotDeployed);
  const lowerBound = evidence ? evidence.knownUsdIsLowerBound === true : c.status !== 'complete' || unpriced > 0;
  const limited = evidence ? evidence.scopeIncomplete === true : key !== 'matchedPool' || c.status !== 'complete';
  const rawStatus = c.status || 'unknown';
  const notes = [];
  let headline;
  let caption = '';
  let numeric = false;
  let tone = '';

  const noneObserved = evidence?.finding === 'none-observed' || (!evidence && !pools.length && !positions.length &&
    ((key === 'heldLp' && checked > 0) || (key === 'associatedPools' && c.status === 'complete' && measured(c.knownUsd) && Number(c.knownUsd) === 0)));
  if (noneObserved && key === 'heldLp') {
    headline = checked > 0 ? `No LP positions found in ${num(checked)} checked tokens` : 'No LP positions identified in available checks';
    caption = 'No supported LP position was identified among the token balances successfully checked.';
  } else if (noneObserved && key === 'associatedPools') {
    headline = 'No pools found in checked venues';
    caption = checked ? `${num(checked)} configured venue lookups completed.` : 'No pool was returned by the recorded configured venue checks.';
  } else if (measured(c.knownUsd) && Number(c.knownUsd) === 0 && assets.some((a) => a.rawAmount === null)) {
    headline = 'Pool balance reads incomplete';
    caption = 'A backing balance could not be read; the measured subset does not establish a complete USD total.';
    tone = 'warn';
  } else if (measured(c.knownUsd) && (Number(c.knownUsd) > 0 || !unpriced) && (hasAmounts || pools.length || positions.length)) {
    headline = `${usd(c.knownUsd)}${estimated ? ' estimated' : lowerBound ? ' known' : ''}`;
    numeric = true;
    caption = lowerBound ? 'Known backing only; the recorded evidence does not establish a complete USD total.' : 'Observed backing at the recorded block.';
  } else if (hasAmounts) {
    headline = unpriced ? 'Amounts available; USD price missing' : !wholeAmounts ? 'Raw balances available; token decimals missing' : 'Amounts available; USD valuation incomplete';
    caption = 'The recorded token balances are shown below without a fabricated dollar total.';
    tone = 'warn';
  } else if (rawStatus === 'not-applicable' || evidence?.finding === 'not-applicable') {
    headline = key === 'matchedPool' ? 'No supported pool interface identified' : 'Not applicable to the recorded evidence';
    caption = 'No value is inferred from this result.';
  } else {
    headline = key === 'matchedPool' ? 'Pool balance reads incomplete' : key === 'heldLp' ? 'LP position checks incomplete' : 'Market venue checks incomplete';
    caption = 'The available reads do not establish balances or an absence of exposure.';
    tone = 'warn';
  }
  if (estimated) notes.push('Includes pool-derived estimates; these are not independent market prices.');
  if (unpriced) notes.push(`${num(unpriced)} positive asset balance${unpriced === 1 ? ' has' : 's have'} no USD price; amounts remain visible below.`);
  if (unresolved) notes.push(`${num(unresolved)} candidate check${unresolved === 1 ? ' remains' : 's remain'} unresolved.`);
  if (unsupported) notes.push(key === 'associatedPools'
    ? `${num(unsupported)} venue response${unsupported === 1 ? ' could' : 's could'} not be interpreted as a supported pool.`
    : `${num(unsupported)} positive candidate${unsupported === 1 ? ' is' : 's are'} outside supported LP interfaces.`);
  if (excluded) notes.push(`${num(excluded)} token${excluded === 1 ? ' was' : 's were'} not deployed at this historical block and excluded.`);
  if (limited) notes.push(key === 'heldLp' ? 'Token discovery is limited to the configured candidates.' : key === 'associatedPools' ? 'Venue and quote-token coverage is limited; other markets may exist.' : 'Backing evidence or USD pricing is incomplete.');
  if (!evidence && rawStatus !== 'complete' && array(c.unknowns).length) notes.push('This saved result predates structured findings; some reads or classifications were unavailable.');
  return { headline, caption, notes, numeric, tone, rawStatus, estimated, lowerBound, finding: evidence?.finding || (noneObserved ? 'none-observed' : hasAmounts ? 'assets-observed' : 'unresolved') };
}
