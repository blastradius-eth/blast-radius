// Function Search URL and pagination helpers. The server alone resolves ABI signatures and reads the local index.
export const FUNCTION_SEARCH_CHAINS = [1, 42161, 10, 8453, 137];

export function functionSearchParams(q, chainId = '', page = 1) {
  const query = String(q || '').trim();
  if (!query) throw new Error('Enter a function name, exact ABI signature, or 4-byte selector.');
  if (query.length > 300) throw new Error('Use a function query of at most 300 characters.');
  const chain = chainId === '' || chainId === null || chainId === undefined ? null : Number(chainId);
  if (chain !== null && (!/^\d+$/.test(String(chainId)) || !FUNCTION_SEARCH_CHAINS.includes(chain))) throw new Error('Choose one of the five supported chains, or all supported chains.');
  const at = Number(page);
  if (!Number.isSafeInteger(at) || at < 1) throw new Error('The result page must be a positive whole number.');
  return { q: query, chainId: chain, page: at };
}

export function functionSearchUrl(params) {
  const q = new URLSearchParams({ q: params.q, page: String(params.page) });
  if (params.chainId !== null) q.set('chainId', String(params.chainId));
  return `/api/bytecode/function-search?${q}`;
}

export function functionSearchHref(params) {
  const q = new URLSearchParams({ q: params.q });
  if (params.chainId !== null) q.set('chainId', String(params.chainId));
  if (params.page > 1) q.set('page', String(params.page));
  return `#/functions?${q}`;
}

export function functionSearchPage(data) {
  const total = Number.isSafeInteger(data.total) && data.total >= 0 ? data.total : 0;
  const pageSize = Number.isSafeInteger(data.pageSize) && data.pageSize > 0 ? data.pageSize : 50;
  const page = Number.isSafeInteger(data.page) && data.page > 0 ? data.page : 1;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const rows = Array.isArray(data.rows) ? data.rows : [];
  return { total, pageSize, page, pages, first: rows.length ? (page - 1) * pageSize + 1 : 0, last: rows.length ? (page - 1) * pageSize + rows.length : 0, previous: page > 1 ? Math.min(page - 1, pages) : null, next: page < pages ? page + 1 : null };
}
