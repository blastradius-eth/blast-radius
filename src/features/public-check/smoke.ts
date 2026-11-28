/**
 * `public-check smoke`: check a deployment of the public check before it goes live (the deploy script runs it on the
 * new deployment's own URL, then promotes it). It POSTs a known match and an address the index does not hold, and
 * compares the answers with what the local data file says; it checks the page names this build's commit, that a GET
 * check is refused and that a bad address is refused without being echoed. Its output names checks, never an address.
 * Deployment Protection guards the deployment's own URL: VERCEL_AUTOMATION_BYPASS_SECRET, when set, is sent as
 * x-vercel-protection-bypass (https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { checkAddress, entries, parseIndex, type LoadedIndex } from './server/lookup.ts';

export type SmokeCheck = { label: string; ok: boolean; detail: string };

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The deployment's base URL: https, or http on a loopback host (a local dry run). */
export function deploymentBase(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('the deployment URL is not a URL');
  }
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname)))) throw new Error('the deployment URL must be https (http only on a loopback host)');
  if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new Error('the deployment URL must be an origin, with no path, query or credentials');
  return new URL(u.origin);
}

/** A match to ask about (a direct one when there is one), and an address no chain of the index holds. */
export function probes(index: LoadedIndex): { match: string | null; absent: string } {
  let match: string | null = null;
  for (const e of entries(index)) {
    if (!e.matches.length) continue;
    if (e.matches.some((m) => m.kind === 'direct')) {
      match = e.address;
      break;
    }
    match ??= e.address;
  }
  for (;;) {
    const absent = `0x${crypto.randomBytes(20).toString('hex')}`;
    const bytes = Buffer.from(absent.slice(2), 'hex');
    if (checkAddress(index, bytes).chains.every((c) => !c.inIndex)) return { match, absent };
  }
}

/** Run the checks against `base` (see the module comment). */
export async function smoke(base: string, opts: { data: string; bypass?: string; fetch?: typeof fetch }): Promise<{ ok: boolean; checks: SmokeCheck[] }> {
  const origin = deploymentBase(base);
  const index = parseIndex(fs.readFileSync(opts.data));
  const f = opts.fetch ?? fetch;
  const headers: Record<string, string> = opts.bypass ? { 'x-vercel-protection-bypass': opts.bypass } : {};
  const url = (p: string) => new URL(p, origin).href;
  const post = (body: string) => f(url('/api/check'), { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body, redirect: 'manual' });
  const checks: SmokeCheck[] = [];
  const check = async (label: string, run: () => Promise<string | null>) => {
    try {
      const problem = await run();
      checks.push({ label, ok: problem === null, detail: problem ?? 'ok' });
    } catch (e) {
      checks.push({ label, ok: false, detail: e instanceof Error ? e.message.slice(0, 200) : 'failed' });
    }
  };
  const { match, absent } = probes(index);

  await check('GET / serves the page of this build', async () => {
    const r = await f(url('/'), { headers, redirect: 'manual' });
    if (r.status !== 200) return `HTTP ${r.status}`;
    const t = await r.text();
    if (!t.includes('id="check-form"')) return 'not the public check page';
    if (index.meta.code.commit && !t.includes(index.meta.code.commit)) return 'the page names another commit';
    if (!t.includes(new Date(index.meta.snapshotAt * 1000).toISOString())) return 'the page shows another snapshot';
    return null;
  });
  await check('POST /api/check answers a known match as the index does', async () => {
    if (!match) return 'the index holds no match to ask about';
    const r = await post(JSON.stringify({ address: match }));
    if (r.status !== 200) return `HTTP ${r.status}`;
    const got = await r.json();
    const want = checkAddress(index, Buffer.from(match.slice(2), 'hex'));
    if (JSON.stringify(got) !== JSON.stringify(want)) return 'the answer differs from the index';
    return want.chains.some((c) => c.matches.length) ? null : 'the known match did not match';
  });
  await check('POST /api/check answers an unindexed address: not in the index', async () => {
    const r = await post(JSON.stringify({ address: absent }));
    if (r.status !== 200) return `HTTP ${r.status}`;
    const got = (await r.json()) as { chains?: { inIndex: boolean }[] };
    if (!Array.isArray(got.chains) || got.chains.length !== index.chains.length) return 'not an answer for every chain';
    return got.chains.every((c) => c.inIndex === false) ? null : 'an unindexed address was found';
  });
  await check('GET /api/check is refused (405)', async () => {
    const r = await f(url('/api/check'), { headers, redirect: 'manual' });
    await r.text().catch(() => '');
    return r.status === 405 ? null : `HTTP ${r.status}`;
  });
  await check('a bad address is refused (400) without being echoed', async () => {
    const bad = `0x${'g'.repeat(40)}`;
    const r = await post(JSON.stringify({ address: bad }));
    const t = await r.text();
    if (r.status !== 400) return `HTTP ${r.status}`;
    return t.includes(bad) ? 'the refusal echoes the input' : null;
  });
  return { ok: checks.every((c) => c.ok), checks };
}

/** The deployment URL in what `vercel deploy` printed: its JSON document (non-interactive mode) or the URL line. */
export function deploymentUrl(output: string): string | null {
  const text = output.trim();
  if (text.startsWith('{')) {
    try {
      const doc = JSON.parse(text) as { deployment?: { url?: unknown } };
      const u = doc.deployment?.url;
      if (typeof u === 'string' && u) return /^https?:\/\//.test(u) ? u : `https://${u}`;
    } catch {
      /* not one JSON document: read it as lines */
    }
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) if (/^https?:\/\/[^\s/]+\/?$/.test(lines[i])) return lines[i].replace(/\/$/, '');
  return null;
}
