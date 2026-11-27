/**
 * Contacts: shared types, limits and validation. Everything here is pure (no database, no network), so the parser,
 * the routes, the CLI and the tests all agree on what a valid contact, key or domain is.
 *
 * Contact values come from verified source, Blockscout tags, security.txt files and people. All of it is untrusted:
 * values are normalized and length-capped here, stored as data, and only ever rendered escaped (the web module links
 * https: URLs and validated mailto: addresses, nothing else).
 */

export const CONTACT_KINDS = ['email', 'url', 'security-txt', 'immunefi', 'telegram', 'discord', 'x', 'github', 'other'] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];

/** How a manual registry entry is keyed: one exact contract, or a family that every member inherits. */
export const KEY_KINDS = ['address', 'implementation', 'factory', 'code-hash', 'deployer'] as const;
export type KeyKind = (typeof KEY_KINDS)[number];

export const LIMITS = {
  team: 120,
  website: 200,
  contactValue: 300,
  contactNote: 200,
  notes: 2000,
  contactsPerEntry: 20,
  importEntries: 2000,
  search: 100,
  domain: 253,
  /** security.txt bodies larger than this are refused. */
  securityTxtBytes: 32 * 1024,
} as const;

export type ManualContact = { kind: ContactKind; value: string; note?: string };

/**
 * Whose channel a contact is:
 *   team      the team's own: the registry, a curated source (a Blockscout tag's website), the security.txt of a domain
 *             a curated source names for the team, or an email at exactly such a domain
 *   contract  declared by one contract only: its @custom:security-contact, or the security.txt of a domain only that
 *             declaration names. Anyone can deploy verified code that declares anything, so such a contact reaches
 *             whoever deployed that contract, never "the team"; it is never merged into a team's contact list.
 */
export type ContactScope = 'team' | 'contract';

/** One way to reach a team, with where it came from. */
export type Contact = {
  kind: ContactKind;
  value: string;
  /** manual | security.txt | source-code | blockscout */
  source: string;
  /** Unix seconds when the source was last read (manual: when the entry was saved). */
  verifiedAt: number | null;
  note?: string;
  /** Absent in results stored before scopes existed; read it as 'team' only for manual and Blockscout sources. */
  scope?: ContactScope;
};

export const isAddress = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s.trim());
export const lowerAddr = (s: string) => s.trim().toLowerCase();
/** "0x8301ae…c511" */
export const shortAddr = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** C0/C1 control characters (terminal escape sequences), zero-width and bidirectional-override characters. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

/** Untrusted text for a terminal, a Markdown file or a CSV cell: every control and bidi character becomes a space. */
export const stripControls = (v: unknown): string => String(v ?? '').replace(CONTROLS, ' ');

/** Strip control characters and collapse whitespace; cap the length. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return stripControls(v)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Free-text fields that may keep line breaks (notes). */
export function cleanNotes(v: unknown, max: number = LIMITS.notes): string {
  if (typeof v !== 'string') return '';
  return v
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A plain email address (an optional mailto: prefix is dropped), or null. */
export function parseEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  if (/^mailto:/i.test(s)) s = s.slice(7);
  s = s.split('?')[0];
  try {
    s = decodeURIComponent(s);
  } catch {
    return null;
  }
  return s.length <= 254 && EMAIL.test(s) ? s : null;
}

/** A lower-case DNS name with at least two labels (no IP literals, no single-label hosts), or null. */
export function parseDomain(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  let s = v.trim().toLowerCase();
  if (s.endsWith('.')) s = s.slice(0, -1);
  return DOMAIN.test(s) ? s : null;
}

/**
 * An https URL normalized by the URL parser, or null. A value without a scheme gets https:// in front; any other
 * scheme (http:, javascript:, data:, ...) and URLs with credentials are refused.
 */
export function parseHttpsUrl(v: unknown, max: number = LIMITS.contactValue): string | null {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  if (!s || s.length > max || /[\s"'<>`\\]/.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!parseDomain(u.hostname)) return null;
  const out = u.href;
  return out.length <= max ? out : null;
}

/** The host of an https URL or the domain of an email address, or null. */
export function domainOf(v: string | null | undefined): string | null {
  if (!v) return null;
  const email = parseEmail(v);
  if (email) return parseDomain(email.slice(email.indexOf('@') + 1));
  const url = parseHttpsUrl(v, 2000);
  if (url) return parseDomain(new URL(url).hostname);
  return null;
}

/** Mailbox providers: their domain says nothing about the team, and their security.txt is not the team's. */
const FREE_MAIL = new Set([
  'gmail.com',
  'googlemail.com',
  'protonmail.com',
  'protonmail.ch',
  'proton.me',
  'pm.me',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'mail.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'yandex.com',
  'yandex.ru',
  'aol.com',
  'zoho.com',
  'tutanota.com',
  'tuta.io',
  'tutamail.com',
  'hey.com',
  'fastmail.com',
  'qq.com',
  '163.com',
  '126.com',
  'duck.com',
  'skiff.com',
]);
/** Hosts that serve many unrelated projects: never a team's domain. */
const SHARED_HOSTS = /(^|\.)(github\.com|github\.io|gitlab\.com|medium\.com|twitter\.com|x\.com|t\.me|telegram\.me|discord\.gg|discord\.com|immunefi\.com|hackenproof\.com|bugcrowd\.com|hackerone\.com|notion\.site|notion\.so|gitbook\.io|linktr\.ee|vercel\.app|netlify\.app|pages\.dev|etherscan\.io|blockscout\.com|google\.com|docs\.google\.com|youtube\.com|substack\.com|mirror\.xyz|ipfs\.io)$/;

/** True for a domain that can stand for one team (not a mailbox provider, not a shared host). */
/** Placeholder and special-use names (RFC 2606, 6761): example.com/net/org and the .test, .invalid, .localhost, .local TLDs. */
const RESERVED = /(^|\.)(example\.(com|net|org)|test|invalid|localhost|local)$/;

export function isTeamDomain(domain: string | null): domain is string {
  return !!domain && !FREE_MAIL.has(domain) && !SHARED_HOSTS.test(domain) && !RESERVED.test(domain);
}

/** "www.curve.finance" -> "curve.finance" (for team names and grouping; fetches keep the exact host). */
export const siteDomain = (d: string) => d.replace(/^www\./, '');

/**
 * The grouping key of a team named only by the domain a contract declares ("domain:curve.money"). It is never a
 * name-heuristic key: a self-declared lookalike (curve.money, curve-finance.com) must not group with a team that a
 * curated source names ("curve").
 */
export const domainKey = (d: string) => `domain:${siteDomain(d)}`;

/**
 * Public deterministic-deployment contracts (the same address on most EVM chains): anyone deploys through them, so a
 * contract created by one says nothing about who owns its code. Their creations count as direct deployments by the
 * account that sent the transaction; the deployer contract is kept as provenance only.
 */
export const PUBLIC_DEPLOYERS: ReadonlyMap<string, string> = new Map([
  ['0x4e59b44847b379578588920ca78fbf26c0b4956c', 'Deterministic Deployment Proxy (Foundry default CREATE2 deployer)'],
  ['0x0000000000ffe8b47b3e2130213b802212439497', 'ImmutableCreate2Factory'],
  ['0xcfa3a7637547094ff06246817a35b8333c315196', 'ImmutableCreate2Factory (inefficient)'],
  ['0x7a0d94f55792c434d74a40883c6ed8545e406d12', 'KeylessCreate2Factory'],
  ['0x914d7fec6aac8cd542e72bca78b30650d45643d7', 'Safe Singleton Factory'],
  ['0xce0042b868300000d44a59004da54a005ffdcf9f', 'EIP-2470 Singleton Factory'],
  ['0xba5ed099633d3b313e4d5f7bdc1305d3c28ba5ed', 'CreateX'],
  ['0x13b0d85ccb8bf860b6b79af3029fca081ae9bef2', 'Create2Deployer (xdeployer)'],
]);

const SUFFIX_WORDS = new Set(['finance', 'fi', 'protocol', 'labs', 'dao', 'foundation', 'network', 'xyz', 'io', 'org', 'com', 'app', 'money', 'exchange', 'eth', 'official']);

/**
 * A grouping key for a team name: "Curve.fi", "Curve", "Curve Finance" and "curve.finance" all become "curve", so one
 * notification covers every deployment of the team whatever source named it. Trailing generic words are dropped
 * while more than one word is left.
 */
export function teamKey(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/^www\./, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  while (words.length > 1 && SUFFIX_WORDS.has(words[words.length - 1])) words.pop();
  return words.join('-').slice(0, 80) || 'unknown';
}

/** Kind for a contact value found in data (security.txt Contact, @custom:security-contact): email, url or other. */
export function classifyContact(raw: string): { kind: ContactKind; value: string } | null {
  const s = cleanText(raw, LIMITS.contactValue);
  if (!s) return null;
  const email = parseEmail(s);
  if (email) return { kind: 'email', value: email };
  if (/^https:\/\//i.test(s)) {
    const url = parseHttpsUrl(s);
    if (!url) return { kind: 'other', value: s };
    const host = new URL(url).hostname;
    if (/(^|\.)immunefi\.com$/.test(host)) return { kind: 'immunefi', value: url };
    if (/\/security\.txt$/i.test(new URL(url).pathname)) return { kind: 'security-txt', value: url };
    return { kind: 'url', value: url };
  }
  return { kind: 'other', value: s };
}

/**
 * Validate one contact of a manual entry. email must be an address; url, security-txt and immunefi must be https
 * URLs (https:// is added when the scheme is missing); the chat and code-host kinds are free text.
 */
export function normalizeContact(input: unknown): { ok: true; contact: ManualContact } | { ok: false; error: string } {
  let kind: string;
  let value: unknown;
  let note: unknown;
  if (typeof input === 'string') {
    const i = input.indexOf(':');
    if (i < 1) return { ok: false, error: `contact "${cleanText(input, 40)}" must look like kind:value` };
    kind = input.slice(0, i).trim().toLowerCase();
    value = input.slice(i + 1);
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    kind = typeof o.kind === 'string' ? o.kind.trim().toLowerCase() : '';
    value = o.value;
    note = o.note;
  } else return { ok: false, error: 'each contact must be {kind, value, note?} or "kind:value"' };
  if (kind === 'mail' || kind === 'mailto') kind = 'email';
  if (kind === 'twitter') kind = 'x';
  if (kind === 'web' || kind === 'website') kind = 'url';
  if (!(CONTACT_KINDS as readonly string[]).includes(kind)) return { ok: false, error: `contact kind must be one of ${CONTACT_KINDS.join(', ')}` };
  const k = kind as ContactKind;
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return { ok: false, error: `${k} contact needs a value` };
  if (raw.length > LIMITS.contactValue) return { ok: false, error: `${k} contact is longer than ${LIMITS.contactValue} characters` };
  let v: string | null;
  if (k === 'email') {
    v = parseEmail(raw);
    if (!v) return { ok: false, error: `"${cleanText(raw, 60)}" is not an email address` };
  } else if (k === 'url' || k === 'security-txt' || k === 'immunefi') {
    v = parseHttpsUrl(raw);
    if (!v) return { ok: false, error: `${k} contact must be an https URL` };
  } else {
    v = cleanText(raw, LIMITS.contactValue);
    if (!v) return { ok: false, error: `${k} contact needs a value` };
  }
  const n = cleanText(note, LIMITS.contactNote);
  return { ok: true, contact: n ? { kind: k, value: v, note: n } : { kind: k, value: v } };
}

/** A family key value: a lower-case address, or for code-hash 64 lower-case hex characters (an 0x prefix is dropped). */
export function normalizeKey(kind: KeyKind, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (kind === 'code-hash') {
    const h = s.startsWith('0x') ? s.slice(2) : s;
    return /^[0-9a-f]{64}$/.test(h) ? h : null;
  }
  return /^0x[0-9a-f]{40}$/.test(s) ? s : null;
}

export const isKeyKind = (k: unknown): k is KeyKind => typeof k === 'string' && (KEY_KINDS as readonly string[]).includes(k);

/** Quality order of contact routes: the team's direct security channels, then one contract's own, a website last. */
export function contactRank(c: Pick<Contact, 'kind' | 'source' | 'note' | 'scope'>): number {
  const src = c.source === 'manual' ? 0 : c.source === 'security.txt' ? 1 : c.source === 'source-code' ? 2 : 3;
  const kind = { email: 0, 'security-txt': 1, immunefi: 2, url: 3, telegram: 4, discord: 4, x: 5, github: 5, other: 6 }[c.kind] ?? 7;
  const website = c.note === 'website' ? 1 : 0;
  const contract = c.scope === 'contract' ? 1 : 0;
  return website * 1000 + contract * 100 + src * 10 + kind;
}

/** True when a contact reaches people (a website alone does not). */
export const isRoute = (c: Pick<Contact, 'note'>) => c.note !== 'website';

/** Dedupe by kind + value (case-insensitive), keep the best-ranked copy (a team-scoped one wins), best first. */
export function mergeContacts(list: Contact[], max = 12): Contact[] {
  const best = new Map<string, Contact>();
  for (const c of list) {
    const k = `${c.kind}|${c.value.toLowerCase()}`;
    const prev = best.get(k);
    if (!prev || contactRank(c) < contactRank(prev)) best.set(k, c);
  }
  return [...best.values()].sort((a, b) => contactRank(a) - contactRank(b)).slice(0, max);
}

/** Parse a JSON column, falling back on bad data. */
export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
