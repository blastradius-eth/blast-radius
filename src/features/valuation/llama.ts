/**
 * DefiLlama, as this feature uses it: through the core's shared client (cache, retries), asking DefiLlama only.
 */
import { getPrices } from '../../sources/prices.ts';
import { llamaTime, type At } from './types.ts';

export type LlamaPrice = Awaited<ReturnType<typeof getPrices>> extends Map<string, infer P> ? P : never;
/**
 * DefiLlama only. The core's getPrices also asks registered price sources, this feature's included; { sources: false }
 * turns that off (an older core ignores the argument), and any answer that says it came from a source is dropped, so a
 * DEX price is never mistaken for a DefiLlama one. DefiLlama's misses are cached by the core, so asking again is free.
 */
export async function llamaPrices(chainId: number, tokens: string[], timestamp?: number): Promise<Map<string, LlamaPrice>> {
  const ask = getPrices as unknown as (c: number, a: string[], t?: number, o?: { sources?: boolean }) => ReturnType<typeof getPrices>;
  const got = await ask(chainId, tokens, timestamp, { sources: false });
  for (const [k, p] of got) if ((p as { source?: unknown }).source !== undefined) got.delete(k);
  return got;
}

/** DefiLlama price of the chain's native coin at `at` (for Curve pools that hold ETH as 0xeeee…): at its time, current at the head. */
export async function nativeUsd(at: At): Promise<number | null> {
  const p = await llamaPrices(at.chainId, ['native'], llamaTime(at));
  const v = p.get('native')?.price;
  return typeof v === 'number' && v > 0 ? v : null;
}
