// Function Search links and pagination. The server alone resolves ABI signatures and reads the local index.
import { explorerName, explorerUrl, html } from '../../lib.js';

export const FUNCTION_SEARCH_CHAINS = [1, 42161, 10, 8453, 137];
/** address: by chain and address (the default); holdings: by what each match holds now, read live (GET /api/bytecode/function-search rank). */
export const FUNCTION_SEARCH_RANKS = ['address', 'holdings'];

export function functionExplorerAddress(chainId, address, label = address) {
  const href = explorerUrl(chainId, address);
  if (!href) return html`<span class="mono function-explorer-address">${label}</span>`;
  const destination = `on ${explorerName(chainId)} (opens in a new tab)`;
  return html`<a class="mono function-explorer-address" href="${href}" target="_blank" rel="noopener noreferrer" title="${address} ${destination}" aria-label="${label} ${destination}">${label}</a>`;
}

export function functionSearchParams(q, chainId = '', page = 1, rank = 'address') {
  const query = String(q || '').trim();
  if (!query) throw new Error('Enter a function name, exact ABI signature, or 4-byte selector.');
  if (query.length > 300) throw new Error('Use a function query of at most 300 characters.');
  const chain = chainId === '' || chainId === null || chainId === undefined ? null : Number(chainId);
  if (chain !== null && (!/^\d+$/.test(String(chainId)) || !FUNCTION_SEARCH_CHAINS.includes(chain))) throw new Error('Choose one of the five supported chains, or all supported chains.');
  const at = Number(page);
  if (!Number.isSafeInteger(at) || at < 1) throw new Error('The result page must be a positive whole number.');
  const order = rank === '' || rank === null || rank === undefined ? 'address' : String(rank);
  if (!FUNCTION_SEARCH_RANKS.includes(order)) throw new Error('Rank by chain and address, or by live holdings.');
  return { q: query, chainId: chain, page: at, rank: order };
}

export function functionSearchUrl(params) {
  const q = new URLSearchParams({ q: params.q, page: String(params.page) });
  if (params.chainId !== null) q.set('chainId', String(params.chainId));
  if (params.rank === 'holdings') q.set('rank', 'holdings');
  // read=0: a page of the ranking already made, reading nothing (the pager going back to page 1).
  if (params.rank === 'holdings' && params.read === false) q.set('read', '0');
  return `/api/bytecode/function-search?${q}`;
}

export function functionSearchHref(params) {
  const q = new URLSearchParams();
  if (params.q) q.set('q', params.q);
  if (params.chainId !== null) q.set('chainId', String(params.chainId));
  if (params.page > 1) q.set('page', String(params.page));
  if (params.rank === 'holdings') q.set('rank', 'holdings');
  return `#/functions${q.size ? `?${q}` : ''}`;
}

export function functionSearchPage(data) {
  const total = Number.isSafeInteger(data.total) && data.total >= 0 ? data.total : 0;
  const pageSize = Number.isSafeInteger(data.pageSize) && data.pageSize > 0 ? data.pageSize : 50;
  const page = Number.isSafeInteger(data.page) && data.page > 0 ? data.page : 1;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const rows = Array.isArray(data.rows) ? data.rows : [];
  return { total, pageSize, page, pages, first: rows.length ? (page - 1) * pageSize + 1 : 0, last: rows.length ? (page - 1) * pageSize + rows.length : 0, previous: page > 1 ? Math.min(page - 1, pages) : null, next: page < pages ? page + 1 : null };
}

/** Global counts stay useful while drilling into one chain; absent filtered counts remain unknown. */
export function functionChainCounts(data, chainId, cached = null) {
  const global = Array.isArray(data.allChainCounts) ? data.allChainCounts : chainId === null ? data.byChain : null;
  const counts = Object.fromEntries(FUNCTION_SEARCH_CHAINS.map((id) => [id, global ? 0 : cached?.counts?.[id] ?? null]));
  for (const row of global || data.byChain || []) {
    if (FUNCTION_SEARCH_CHAINS.includes(row.chainId) && Number.isSafeInteger(row.count) && row.count >= 0) counts[row.chainId] = row.count;
  }
  if (!global && chainId !== null && Number.isSafeInteger(data.total) && data.total >= 0) counts[chainId] = data.total;
  const complete = FUNCTION_SEARCH_CHAINS.every((id) => counts[id] !== null);
  return { counts, total: complete ? FUNCTION_SEARCH_CHAINS.reduce((sum, id) => sum + counts[id], 0) : null, cached: !global && FUNCTION_SEARCH_CHAINS.some((id) => id !== chainId && counts[id] !== null) };
}
