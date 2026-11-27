/**
 * The 'sourcify' result enricher: row.extras.sourcify from what the core's cache already holds, so the web app can
 * badge rows verified on Sourcify. It never makes a request: a query must not turn into a crawl of Sourcify's API (its
 * fair-use rules), and rendering results must stay instant. Rows nobody looked up yet get nothing.
 */
import type { ResultRow } from '../../core/registry.ts';
import { getContract } from '../../db/db.ts';
import { io } from './client.ts';
import { isMatch } from './text.ts';

/**
 * What a row carries: `match` null means Sourcify answered "not verified" when it was last asked; `origin` is where the
 * index's verified source came from ('sourcify' when Etherscan had none or failed), from the contracts table; `check`
 * what that source still waits for ('etherscan-error': Etherscan could not be asked, 'sourcify-pending': Sourcify could
 * not be asked yet; core migration 017).
 */
export type RowExtra = { match: 'exact_match' | 'match' | null; language: string | null; compiler: string | null; checkedAt: number | null; origin: string | null; check: string | null };

const YIELD_EVERY = 250;

/** The row extra for one contract, from the cache only; null when Sourcify was never asked about it. */
export function rowExtra(chainId: number, address: string): RowExtra | null {
  const a = address.toLowerCase();
  const row = getContract(chainId, a);
  const origin = row?.source_origin === 'sourcify' || row?.source_origin === 'etherscan' ? row.source_origin : null;
  const check = row?.source_check === 'etherscan-error' || row?.source_check === 'sourcify-pending' ? row.source_check : null;
  const c = io.cached(chainId, a);
  if (c === null || c === undefined) {
    // Not in the client's cache, but the index took this contract's source from Sourcify: that says it is verified there.
    return origin === 'sourcify' && isMatch(row?.source_match) ? { match: row.source_match, language: null, compiler: null, checkedAt: null, origin, check } : null;
  }
  if (c === 'not_found') return { match: null, language: null, compiler: null, checkedAt: io.checkedAt(chainId, a), origin, check };
  const comp = c.compilation;
  const compiler = comp && (comp.compiler || comp.compilerVersion) ? `${comp.compiler ?? ''} ${comp.compilerVersion ?? ''}`.trim().slice(0, 120) : null;
  return {
    match: isMatch(c.match) ? c.match : null,
    language: typeof comp?.language === 'string' && comp.language ? comp.language.slice(0, 40) : null,
    compiler,
    checkedAt: typeof c.fetchedAt === 'number' ? c.fetchedAt : null,
    origin,
    check,
  };
}

export async function enrichRows(rows: ResultRow[], ctx: { signal: AbortSignal }): Promise<void> {
  for (const [i, r] of rows.entries()) {
    // a 5,000-row result must not hold every other request up while it reads the cache
    if (i && i % YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (ctx.signal.aborted) break;
    const x = rowExtra(r.chainId, r.address);
    if (x) r.extras.sourcify = x;
  }
}
