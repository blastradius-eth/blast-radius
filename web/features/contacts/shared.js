// contacts (browser): shared rendering helpers. Every value shown here comes from contracts, Blockscout tags,
// security.txt files or people, so all of it is untrusted: markup goes through html`` (escaped), and only https: URLs
// and validated mailto: addresses become links (never javascript:, data:, http: or anything else).

import { html, relTime, dateTime, short, csvCell } from '../../lib.js';

/**
 * Mark a button busy while its request runs, without disabling it: a disabled button drops keyboard focus to the page.
 * Handlers ignore a busy button (isBusy).
 */
export function setBusy(b, on) {
  if (!b) return;
  b.classList.toggle('busy', on);
  if (on) b.setAttribute('aria-disabled', 'true');
  else b.removeAttribute('aria-disabled');
}
export const isBusy = (b) => b?.getAttribute('aria-disabled') === 'true';

export const KEY_KINDS = [
  { id: 'address', label: 'This contract only' },
  { id: 'implementation', label: 'Every proxy or clone of an implementation' },
  { id: 'factory', label: 'Every contract a factory created' },
  { id: 'code-hash', label: 'Every contract with a code hash' },
  { id: 'deployer', label: 'Every contract an account created' },
];
export const keyKindLabel = (k) => ({ address: 'contract', implementation: 'implementation', factory: 'factory', 'code-hash': 'code hash', deployer: 'deployer' })[k] ?? String(k ?? '');
export const CONTACT_KINDS = ['email', 'url', 'security-txt', 'immunefi', 'telegram', 'discord', 'x', 'github', 'other'];
export const KIND_LABEL = { email: 'Email', url: 'Web', 'security-txt': 'security.txt', immunefi: 'Immunefi', telegram: 'Telegram', discord: 'Discord', x: 'X', github: 'GitHub', other: 'Other' };

const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

/** An https URL normalized by the URL parser, or null (no other scheme, no credentials, no quotes or spaces). */
export function httpsUrl(v) {
  const s = String(v ?? '').trim();
  if (!/^https:\/\/[^\s"'<>`\\]+$/i.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname.includes('.') ? u.href : null;
  } catch {
    return null;
  }
}
export const isEmail = (v) => EMAIL.test(String(v ?? '').trim());

/** The link a contact may get, or null: https URLs, mailto for valid addresses, and profile URLs built from valid handles. */
export function contactHref(c) {
  const v = String(c?.value ?? '').trim();
  if (c?.kind === 'email') return isEmail(v) ? `mailto:${v}` : null;
  const u = httpsUrl(v);
  if (u) return u;
  const handle = v.replace(/^@/, '');
  if (c?.kind === 'x' && /^[A-Za-z0-9_]{1,15}$/.test(handle)) return `https://x.com/${handle}`;
  if (c?.kind === 'github' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(handle)) return `https://github.com/${handle}`;
  if (c?.kind === 'telegram' && /^[A-Za-z0-9_]{5,32}$/.test(handle)) return `https://t.me/${handle}`;
  return null;
}

/** A contact value as a safe link when it may be one, else as text. */
export function contactLink(c, { max = 60 } = {}) {
  const v = String(c?.value ?? '');
  const shown = v.length > max ? `${v.slice(0, max - 1)}…` : v;
  const href = contactHref(c);
  if (!href) return html`<span class="ct-val" title="${v}">${shown}</span>`;
  return href.startsWith('mailto:')
    ? html`<a class="ct-val" href="${href}" title="${v}">${shown}</a>`
    : html`<a class="ct-val" href="${href}" target="_blank" rel="noopener noreferrer" title="${v}">${shown}</a>`;
}

const SOURCE_LABEL = { manual: 'registry', 'security.txt': 'security.txt', 'source-code': 'verified source', blockscout: 'Blockscout' };
export const sourceLabel = (s) => SOURCE_LABEL[s] ?? String(s ?? '');

/**
 * Declared by this one contract only (its own @custom:security-contact, or the security.txt of a domain only it names):
 * anyone can deploy verified code that declares anything, so it reaches whoever deployed the contract, not the team.
 */
export const isContractScoped = (c) => c?.scope === 'contract';
export const DECLARED_TITLE =
  "Declared by this contract alone (its own verified source, or a domain only it names). It reaches whoever deployed this contract, not necessarily the team: never send it a report meant for the whole team.";
export const declaredBadge = () => html`<span class="badge warn ct-declared" title="${DECLARED_TITLE}">this contract only</span>`;

/** One contact as a list item: kind, safe value, provenance, copy button (and a warning when one contract declares it). */
export function contactItem(c) {
  return html`<li class="ct-contact ${isContractScoped(c) ? 'ct-own' : ''}">
    <span class="ct-kind">${KIND_LABEL[c.kind] ?? c.kind}</span>
    ${contactLink(c)}
    ${isContractScoped(c) ? declaredBadge() : ''}
    <span class="faint small" title="${c.verifiedAt ? `read ${dateTime(c.verifiedAt)}` : ''}"
      >${sourceLabel(c.source)}${c.note && c.note !== 'website' ? ` · ${c.note}` : ''}${c.note === 'website' ? ' · website' : ''}${c.verifiedAt ? ` · ${relTime(c.verifiedAt)}` : ''}</span
    >
    <button type="button" class="link ct-copy" data-copy="${c.value}" aria-label="${`Copy ${c.value}`}">copy</button>
  </li>`;
}

const VIA = { exact: 'this contract', self: 'this contract', implementation: 'its implementation', factory: 'its factory', 'code-hash': 'its code hash', deployer: 'its deployer' };
/** Where a team name came from, in words: "a Blockscout tag on its factory", "the registry entry for its deployer". */
export function teamOrigin(t) {
  if (!t) return '';
  const via = VIA[t.via] ?? String(t.via ?? '');
  const key = String(t.key ?? '');
  switch (t.source) {
    case 'manual':
      return `the registry entry for ${via}`;
    case 'blockscout':
      return `a Blockscout tag on ${via}`;
    case 'security-contact':
      return t.via === 'self' ? 'the security contact in its verified source' : "the security contact in its implementation's verified source";
    case 'deployer':
      if (key.startsWith('factory:')) return 'its factory (nothing names the factory yet)';
      if (key.startsWith('deployer:')) return t.via === 'factory' ? 'the account that deployed its factory (untagged)' : 'the account that deployed it (untagged)';
      return t.via === 'factory' ? 'a Blockscout tag on the account that deployed its factory' : 'a Blockscout tag on the account that deployed it';
    default:
      return String(t.source ?? '');
  }
}

export function confBadge(conf) {
  const k = conf === 'high' ? 'ok' : conf === 'medium' ? 'info' : 'warn';
  const title = { high: 'Contacts very likely reach the people responsible', medium: 'A named team, or contacts without a team', low: 'Only a deployer cluster, or nothing' }[conf] ?? '';
  return html`<span class="badge ${k} ct-conf" title="${title}">${conf === 'high' || conf === 'medium' || conf === 'low' ? conf : '?'}</span>`;
}

/**
 * The best contact route for a compact cell: the team's own route, else the one this contract declares for itself,
 * else a website.
 */
export const bestContact = (info) => {
  const list = info?.contacts ?? [];
  return list.find((c) => c.note !== 'website' && !isContractScoped(c)) ?? list.find((c) => c.note !== 'website') ?? list[0] ?? null;
};

/** C0/C1 control characters (terminal escapes), zero-width and bidi-override characters. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
export const stripControls = (s) => String(s ?? '').replace(CONTROLS, ' ');

/** Untrusted text inside Markdown: no control characters, no markup, no links, tables intact. */
export const mdEsc = (s) =>
  stripControls(s)
    .replace(/[\\`*_{}[\]()<>#+!|~]/g, (c) => `\\${c}`)
    .slice(0, 300);

/** A CSV cell from untrusted text: control characters removed, then the core's formula-safe quoting. */
const csv = (v) => csvCell(typeof v === 'string' ? stripControls(v) : v);

const usdPlain = (n) => {
  const v = Number(n) || 0;
  return v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${Math.round(v)}`;
};
const day = (t) => (Number(t) > 0 ? new Date(Number(t) * 1000).toISOString().slice(0, 10) : '');

/** The notification plan as Markdown (same layout as the server's ?format=md). */
export function planToMarkdown(p) {
  const out = [`# Notification plan for list ${p.commitment.id}`, ''];
  if (p.commitment.label) out.push(`Signature: ${mdEsc(p.commitment.label)}`);
  out.push(`List hash \`${p.commitment.listHash ?? ''}\` · ${p.summary.rows} deployments · ${usdPlain(p.summary.totalUsd)} at risk · ${p.summary.teams} teams`);
  out.push(`Reachable: ${usdPlain(p.summary.reachableUsd)} of ${usdPlain(p.summary.totalUsd)}; ${p.summary.unreachableRows} deployments have no contact route yet.`);
  p.groups.forEach((g, i) => {
    out.push('', `## ${i + 1}. ${g.team ? mdEsc(g.team.name) : 'Unknown team'}: ${usdPlain(g.totalUsd)} across ${g.count} deployment${g.count === 1 ? '' : 's'} (confidence ${g.confidence})`);
    if (g.team) out.push(`Team from ${teamOrigin(g.team)}.`);
    if (g.related?.length) out.push(`Also involved: ${g.related.map((t) => mdEsc(t.name)).join(', ')}.`);
    out.push('');
    if (g.contacts.length) {
      out.push("Contacts (the team's own channels):");
      for (const c of g.contacts) out.push(`- ${c.kind}: ${mdEsc(c.value)} (${sourceLabel(c.source)}${c.verifiedAt ? `, ${day(c.verifiedAt)}` : ''})`);
    } else out.push("Contacts: none of the team's own known yet.");
    for (const s of g.securityTxt ?? []) out.push(`security.txt: ${mdEsc(s.url ?? s.domain)}${s.expired ? ' (EXPIRED)' : ''}${s.canonicalMismatch ? ' (Canonical mismatch)' : ''}`);
    if (g.declared?.length) {
      out.push('', 'Declared by single contracts only (unverified: each reaches whoever deployed that contract, not the team; do not send them the team-wide report):');
      for (const x of g.declared) out.push(`- ${x.kind}: ${mdEsc(x.value)} (${sourceLabel(x.source)}; declared by ${x.count} contract${x.count === 1 ? '' : 's'}: ${x.rows.join(', ')}${x.count > x.rows.length ? ', …' : ''})`);
    }
    out.push('', '| # | Chain | Address | Name | Value |', '|---:|---:|---|---|---:|');
    for (const r of g.rows) out.push(`| ${r.rank} | ${r.chainId} | ${r.address} | ${mdEsc(r.name ?? '')} | ${usdPlain(r.totalUsd)} |`);
  });
  return `${out.join('\n')}\n`;
}

/**
 * The notification plan as CSV, one line per deployment (formula-safe cells): the team's own contacts, and separately
 * what that one contract declares for itself.
 */
export function planToCsv(p) {
  const head = ['team', 'team_key', 'team_source', 'confidence', 'team_value_usd', 'rank', 'chain', 'address', 'name', 'value_usd', 'reachable', 'team_contacts', 'security_txt', 'declared_by_this_contract_only'];
  const lines = [head.join(',')];
  for (const g of p.groups) {
    const contacts = g.contacts.map((c) => `${c.kind}:${c.value}`).join(' | ');
    const txt = (g.securityTxt ?? []).map((s) => s.url ?? s.domain).join(' | ');
    for (const r of g.rows)
      lines.push(
        [
          g.team?.name ?? '',
          g.key,
          g.team?.source ?? '',
          g.confidence,
          Number(g.totalUsd).toFixed(2),
          r.rank,
          r.chainId,
          r.address,
          r.name ?? '',
          Number(r.totalUsd).toFixed(2),
          r.reachable ? 'yes' : 'no',
          contacts,
          txt,
          (r.declared ?? []).map((c) => `${c.kind}:${c.value}`).join(' | '),
        ]
          .map(csv)
          .join(','),
      );
  }
  lines.push(`# notification plan for list ${p.commitment.id} (hash ${p.commitment.listHash ?? ''})`);
  return `${lines.join('\n')}\n`;
}

/** Contacts textarea lines ("email: a@b.example") <-> [{kind, value}]. */
export function parseContactLines(text) {
  const out = [];
  const errors = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(':');
    if (i < 1) {
      errors.push(`"${line.slice(0, 40)}" must look like kind: value`);
      continue;
    }
    out.push({ kind: line.slice(0, i).trim().toLowerCase(), value: line.slice(i + 1).trim() });
  }
  return { contacts: out, errors };
}
export const contactLines = (list) => (list ?? []).map((c) => `${c.kind}: ${c.value}`).join('\n');

/**
 * Split registry entries into import requests that each fit the server's body cap (256 KB): a list of arrays, each
 * at most `maxBytes` of JSON once wrapped in {"entries": [...]} and at most `maxCount` entries. An entry bigger than that on its own is a part by itself
 * (the server then refuses that part, and says why).
 */
export function chunkEntries(entries, maxBytes = 240 * 1024, maxCount = 1000) {
  const parts = [];
  let cur = [];
  let size = 14; // {"entries":[]}
  for (const e of entries) {
    const n = new TextEncoder().encode(JSON.stringify(e)).length + 1;
    if (cur.length && (size + n > maxBytes || cur.length >= maxCount)) {
      parts.push(cur);
      cur = [];
      size = 14;
    }
    cur.push(e);
    size += n;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

export const shortAddr = short;
