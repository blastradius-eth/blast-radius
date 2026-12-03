import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export const DATA_DIR = process.env.BLAST_DATA_DIR ?? path.join(ROOT, 'data');
export const DB_PATH = process.env.BLAST_DB ?? path.join(DATA_DIR, 'blast.sqlite');
/** Static web app directory (BLAST_WEB_DIR overrides it, relative to the repo root; tests point it at a fixture). */
export const WEB_DIR = process.env.BLAST_WEB_DIR?.trim() ? path.resolve(ROOT, process.env.BLAST_WEB_DIR.trim()) : path.join(ROOT, 'web');

/** Extra JSON-RPC URLs per chain: RPC_URLS_<chainId>=url1,url2 (RPC_URLS with no suffix stays Ethereum's). */
const rpcUrlsByChain: Record<number, string[]> = {};
for (const [k, v] of Object.entries(process.env)) {
  const m = k.match(/^RPC_URLS_(\d+)$/);
  if (m) rpcUrlsByChain[Number(m[1])] = list(v);
}

/**
 * BLAST_PUBLIC_RPC: whether the RPC pools also use each chain's keyless public endpoints (src/chains.ts publicRpcs;
 * src/sources/rpc.ts). fallback (default): only while the keyed endpoints (Infura, RPC_URLS, RPC_URLS_<chainId>) are
 * cooling down or rate-limited, never for the pool's own pacing · on: as their peers · off: never (a public URL listed
 * in RPC_URLS is keyed, so off does not stop it). Any other value is off: a typo never sends requests to a public
 * node, whose operator sees every address and block asked.
 */
export type PublicRpcMode = 'fallback' | 'on' | 'off';
function publicRpcMode(v: string | undefined): PublicRpcMode {
  const s = (v ?? '').trim().toLowerCase();
  if (s === '' || s === 'fallback') return 'fallback';
  return s === 'on' ? 'on' : 'off';
}
const msOr = (v: string | undefined, dflt: number) => {
  const n = Number(v?.trim() || NaN);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

export const config = {
  etherscanProKey: process.env.ETHERSCAN_PRO_API_KEY?.trim() || undefined,
  etherscanKeys: list(process.env.ETHERSCAN_API_KEYS),
  infuraIds: list(process.env.INFURA_PROJECT_IDS),
  rpcUrls: list(process.env.RPC_URLS),
  rpcUrlsByChain,
  publicRpc: publicRpcMode(process.env.BLAST_PUBLIC_RPC),
  /** BLAST_PUBLIC_RPC_AFTER_MS (fallback): how long the best keyed endpoint may hold a post, while every keyed one is rate-limited, before a public one that is free sooner takes it. */
  publicRpcAfterMs: msOr(process.env.BLAST_PUBLIC_RPC_AFTER_MS, 1000),
  /** Optional Blockscout PRO API key. Only the Blockscout client (src/sources/blockscout.ts) reads it: a Bearer header to api.blockscout.com. */
  blockscoutKey: process.env.BLOCKSCOUT_API_KEY?.trim() || undefined,
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '127.0.0.1',
};

const SECRETS = [
  config.etherscanProKey,
  ...config.etherscanKeys,
  ...config.infuraIds,
  ...config.rpcUrls,
  ...Object.values(rpcUrlsByChain).flat(),
  config.blockscoutKey,
  // HTTP access tokens (src/server/security.ts)
  process.env.BLAST_API_TOKEN?.trim(),
  process.env.BLAST_ADMIN_TOKEN?.trim(),
  process.env.BLAST_LP_VIEWER_TOKEN?.trim(),
].filter((s): s is string => !!s && s.length >= 8);

/** Add a secret (e.g. a token passed to startServer in code) to the redaction list. Values under 8 characters are ignored. */
export function addSecret(secret: string | undefined | null): void {
  if (secret && secret.length >= 8 && !SECRETS.includes(secret)) SECRETS.push(secret);
}

/**
 * An error's message (plus its cause's), never its stack: for text that is stored or returned to clients, where a
 * stack would disclose local paths. Pass the result through redact().
 */
export function errText(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause;
    const inner = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
    return inner && !e.message.includes(inner) ? `${e.message} (${inner})` : e.message;
  }
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    return String(e);
  }
}

/** Remove every configured secret from text before it is logged, stored or returned over HTTP. */
export function redact(input: unknown): string {
  let s: string;
  if (typeof input === 'string') s = input;
  else if (input instanceof Error) s = input.stack ?? input.message;
  else {
    try {
      s = JSON.stringify(input);
    } catch {
      s = String(input);
    }
  }
  for (const k of SECRETS) s = s.split(k).join('‹redacted›');
  return s;
}
