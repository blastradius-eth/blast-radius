/**
 * Team resolution and contact assembly, from the database only (no network): fast enough to run on every row of a
 * result. The network side (refresh.ts) fills the caches this reads.
 *
 * Team, highest first:
 *   1. manual exact          a registry entry for this (chain, address)
 *   2. manual family         implementation > factory > code hash > deployer. A factory-made contract also inherits
 *                            the entries that name its factory (exact, or the factory's own family).
 *   3. Blockscout tag        a protocol tag, a name tag's entity or a "Team: thing" name tag; on the contract itself,
 *                            then on its factory, then on its implementation
 *   4. security-contact      the domain of the @custom:security-contact declared in verified source (not a mailbox
 *                            provider such as gmail.com)
 *   5. deployer cluster      the account that created it, named by its own Blockscout tag when it has one; a
 *                            factory-made contract resolves through the factory (its deployer, else the factory)
 *
 * A public CREATE2 deployer (PUBLIC_DEPLOYERS, or a factory whose Blockscout tags mark a deployment service and name
 * no team) is never the code owner's factory: a contract created through one counts as deployed directly by the
 * account that sent the transaction, and the deployer contract is kept as provenance (`publicDeployer`).
 *
 * A trusted team's channels: the domains its own trusted sources name (tag websites, the registry's website and email
 * domains), and, when those give no channel, the domains other trusted sources name for the same team key anywhere in
 * the caches (the team directory): a pool whose own tag names "Curve.fi" without a website still reaches Curve's
 * security.txt, as every other Curve contract does. So a row resolves the same whatever else is in the result: the
 * results table, the drawer, the notification plan and a case's targets agree.
 *
 * Trust. The registry (people) and Blockscout tags (curated) are trusted names: they group by a name key ("Curve.fi",
 * "Curve" and "Curve Finance" are all "curve"). A security-contact domain is self-declared: anyone can deploy verified
 * code that declares any address, so such a team is keyed by its exact domain ("domain:curve.money") and can never
 * join a trusted team's group. Every contact carries a scope:
 *   team      the registry's contacts, a trusted source's website, the security.txt of a domain a trusted source names
 *             for the team (and, for a domain-named team, that domain's own security.txt), and a declared email at
 *             exactly a trusted team domain
 *   contract  everything else one contract declares about itself: its own security contact and the security.txt of a
 *             domain only that declaration names. It reaches that contract's deployer, not the team, and the
 *             notification plan never merges it into a team's contacts.
 *
 * Confidence says how sure we are that the contacts reach the people responsible:
 *   high    a manual team with a team contact route; a named team with an explicit team channel (a valid unexpired
 *           security.txt on a trusted team domain, or a declared email at such a domain); or a team named by the
 *           contract's own declared security contact
 *   medium  a named team otherwise, or contact routes without a team
 *   low     a bare deployer/factory cluster ("Deployer 0x12…ab"), or nothing
 */
import { now, stmt } from '../../db/db.ts';
import { cachedSourcifyContract } from '../../sources/sourcify.ts';
import { allEntries, getCreation, entriesFor, getSecurityTxt, getSource, isFresh, taggedWebsites, type CreationRow, type RegistryEntry, type SecurityTxtRow } from './store.ts';
import { labelsFromTags, tagTeams, teamFromTags, isDeployerServiceTags, isGenericName, type BsAddress, type BsTag } from './blockscout.ts';
import {
  PUBLIC_DEPLOYERS,
  classifyContact,
  domainKey,
  domainOf,
  isRoute,
  isTeamDomain,
  mergeContacts,
  shortAddr,
  siteDomain,
  teamKey,
  type Contact,
  type ContactScope,
  type KeyKind,
} from './util.ts';

export type TeamSource = 'manual' | 'blockscout' | 'security-contact' | 'deployer';
export type TeamVia = 'exact' | 'implementation' | 'factory' | 'code-hash' | 'deployer' | 'self';

export type TeamRef = {
  name: string;
  source: TeamSource;
  /**
   * Grouping key. Trusted names share a name key across sources ("curve"); a team named only by a declared security
   * contact is "domain:<host>"; bare clusters are "deployer:0x…" / "factory:0x…".
   */
  key: string;
  /** Which link led to the team: the contract itself, or its implementation, factory, code hash or deployer. */
  via: TeamVia;
  /** What matched: a registry entry id, a tag, a domain or an address. */
  ref: string | null;
};

export type SecurityTxtInfo = {
  domain: string;
  url: string | null;
  contacts: string[];
  expires: string | null;
  expired: boolean;
  policy: string | null;
  encryption: string | null;
  canonicalMismatch: boolean;
  signed: boolean;
  issues: string[];
  fetchedAt: number;
  /** 'contract' when only this contract's own declaration names the domain. */
  scope: ContactScope;
};

/** Pending lookups: what a later lookup can still add. */
export type PendingLookup = 'blockscout' | 'deployer' | 'security.txt' | 'declared-security.txt';

export type ContactsInfo = {
  team: { name: string; source: TeamSource; key: string; via: TeamVia; ref: string | null } | null;
  /** Best first: team routes, then routes this contract declares for itself (scope 'contract'), websites last. */
  contacts: (Contact & { verifiedAt: number | null; scope: ContactScope })[];
  securityTxt: SecurityTxtInfo | null;
  labels: string[];
  /** The account that created the contract (for a factory-made contract: whoever called the factory, when known). */
  deployer: string | null;
  /** The team's factory that created it (never a public CREATE2 deployer). */
  factory: string | null;
  /** The public CREATE2 deployer it was created through, when one was used (provenance only, never a team). */
  publicDeployer: string | null;
  confidence: 'high' | 'medium' | 'low';
  /** At least one direct contact route, the team's or this contract's own (a website alone is not one). */
  reachable: boolean;
  /** Other teams the sources point at (e.g. the factory's team when the pool carries another team's tag). */
  related: TeamRef[];
  /**
   * Lookups not done yet: 'blockscout' (tags), 'deployer' (creator; also while only Blockscout has answered "unknown"),
   * 'security.txt' (a trusted team domain's file), 'declared-security.txt' (the file of a domain only this contract's
   * own declaration names: fetched only on an explicit lookup, never automatically).
   */
  pending: PendingLookup[];
};

/**
 * A domain whose security.txt matters for a contract: whose channel it is, whether it may be fetched unasked, and
 * (directory) whether it came from the team directory: other trusted sources name it for the same team.
 */
export type DomainRef = { domain: string; scope: ContactScope; auto: boolean; directory?: true };

export type RowHint = { implementation?: string | null; factory?: string | null; securityContact?: string | null };

type ContractBits = { name: string | null; implementation: string | null; code_hash: string | null; security_contact: string | null; fetched_at: number | null };

type Candidate = { team: TeamRef; trusted: boolean; entries?: RegistryEntry[]; website?: string | null };

/** A creation record that only says "Blockscout does not know": Etherscan may still know the creator. */
export const blockscoutOnlyUnknown = (c: CreationRow | null) => !!c && !c.deployer && !c.factory && c.source === 'blockscout';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;

/** The creation Sourcify's cached answer records (database only; null when it holds none, or no deployer). */
export function sourcifyCreation(chainId: number, address: string): CreationRow | null {
  let s: ReturnType<typeof cachedSourcifyContract>;
  try {
    s = cachedSourcifyContract(chainId, address);
  } catch {
    return null; // a core without the Sourcify cache table
  }
  const d = s && s !== 'not_found' ? s.deployment : undefined;
  const deployer = typeof d?.deployer === 'string' && ADDRESS_RE.test(d.deployer) ? d.deployer.toLowerCase() : null;
  if (!s || s === 'not_found' || !deployer) return null;
  const tx = typeof d?.transactionHash === 'string' && TX_RE.test(d.transactionHash) ? d.transactionHash.toLowerCase() : null;
  const block = Number.isSafeInteger(d?.blockNumber) && (d?.blockNumber as number) >= 0 ? (d?.blockNumber as number) : null;
  return { deployer, factory: null, txHash: tx, block, source: 'sourcify', url: null, fetchedAt: s.fetchedAt };
}

/** A domain trusted sources name for a team key: the website that named it (if any) and how many sources do. */
export type TeamDomain = { domain: string; website: string | null; sources: number };

/** Domains the directory adds to a team whose own sources name no channel (after its own, at most 3). */
const DIRECTORY_DOMAINS = 2;

/**
 * The team directory: for every trusted team key, the domains trusted sources name for it anywhere in the caches,
 * most named first (at most 3): the websites of cached Blockscout tags that name the key (a protocol tag, a name tag's
 * entity or "Team: thing" prefix, on any contract, factory or deployer account, on any chain), and the websites,
 * email and security.txt contacts of registry entries whose team has the key. Every source here is curated (Blockscout
 * tags) or people (the registry): nothing a contract declares about itself. One pass over the cached tag sets that
 * carry a website, and over the registry.
 */
export function buildTeamDirectory(): Map<string, TeamDomain[]> {
  const seen = new Map<string, Map<string, { website: string | null; sources: Set<string> }>>();
  const add = (key: string, domain: string | null, website: string | null, source: string) => {
    if (!key || key === 'unknown' || key.includes(':') || !isTeamDomain(domain)) return;
    let m = seen.get(key);
    if (!m) seen.set(key, (m = new Map()));
    const x = m.get(domain);
    if (x) {
      x.sources.add(source);
      x.website ??= website;
    } else m.set(domain, { website, sources: new Set([source]) });
  };
  for (const r of taggedWebsites()) {
    if (!Array.isArray(r.tags)) continue;
    for (const t of tagTeams(r.tags as BsTag[])) if (t.website) add(t.key, domainOf(t.website), t.website, `${r.chainId}:${r.address}`);
  }
  for (const e of allEntries()) {
    const key = teamKey(e.team);
    add(key, domainOf(e.website), e.website, `registry:${e.id}`);
    for (const c of e.contacts) if (c.kind === 'email' || c.kind === 'security-txt') add(key, domainOf(c.value), null, `registry:${e.id}`);
  }
  const out = new Map<string, TeamDomain[]>();
  for (const [key, m] of seen)
    out.set(
      key,
      [...m.entries()]
        .map(([domain, x]) => ({ domain, website: x.website, sources: x.sources.size }))
        .sort((a, b) => b.sources - a.sources || a.domain.localeCompare(b.domain))
        .slice(0, 3),
    );
  return out;
}

/** Rows resolved between two yields to the event loop (resolveRowsAsync, the plan). */
export const YIELD_EVERY = 250;
/** Let the event loop run (other requests, timers) before going on. */
export const yieldNow = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Per-call memo over the tables resolution reads, so a 5,000-row plan reads each factory and deployer once. */
export class Resolver {
  readonly at: number;
  private m = new Map<string, unknown>();
  constructor(at = now()) {
    this.at = at;
  }
  private memo<T>(k: string, f: () => T): T {
    if (this.m.has(k)) return this.m.get(k) as T;
    const v = f();
    this.m.set(k, v);
    return v;
  }

  contract(chainId: number, a: string): ContractBits | null {
    return this.memo(`c:${chainId}:${a}`, () => {
      const r = stmt('SELECT name, implementation, code_hash, security_contact, fetched_at FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, a) as ContractBits | undefined;
      return r ?? null;
    });
  }
  /**
   * Who created `a`: the creation record this feature looked up (Blockscout, Etherscan), else what Sourcify's cached
   * answer for the contract says (its deployment: the deployer and the creation transaction), database only, at no
   * network cost: a contract Sourcify verified on a chain Blockscout cannot serve still gets its deployer.
   */
  creation(chainId: number, a: string): CreationRow | null {
    return this.memo(`d:${chainId}:${a}`, () => {
      const c = getCreation(chainId, a);
      if (c && !blockscoutOnlyUnknown(c)) return c;
      return sourcifyCreation(chainId, a) ?? c;
    });
  }
  /** The contract that created `a` (the core's factory link, else the creation record), public deployers included. */
  creatorContract(chainId: number, a: string): string | null {
    return this.memo(`rf:${chainId}:${a}`, () => {
      const r = stmt('SELECT factory FROM deployments WHERE chain_id = ? AND child = ?').get(chainId, a) as { factory: string } | undefined;
      return r?.factory?.toLowerCase() ?? this.creation(chainId, a)?.factory ?? null;
    });
  }
  /**
   * A public deployment service rather than a team's factory: a known public CREATE2 deployer, or a factory whose
   * Blockscout tags mark a deployment service, unless the registry names it as a team's factory or contract.
   */
  isPublicDeployer(chainId: number, f: string | null): boolean {
    if (!f) return false;
    if (PUBLIC_DEPLOYERS.has(f)) return true;
    return this.memo(`pd:${chainId}:${f}`, () => {
      const tags = this.tags(chainId, f);
      if (!tags || !isDeployerServiceTags(tags)) return false;
      return !this.entries('factory', f, chainId).length && !this.entries('address', f, chainId).length;
    });
  }
  /** The team's factory that created `a`, or null (also when it was created through a public CREATE2 deployer). */
  factoryOf(chainId: number, a: string): string | null {
    const f = this.creatorContract(chainId, a);
    return f && !this.isPublicDeployer(chainId, f) ? f : null;
  }
  /** The public CREATE2 deployer `a` was created through, or null. */
  publicDeployerOf(chainId: number, a: string): string | null {
    const f = this.creatorContract(chainId, a);
    return f && this.isPublicDeployer(chainId, f) ? f : null;
  }
  entries(kind: KeyKind, key: string | null, chainId: number): RegistryEntry[] {
    if (!key) return [];
    return this.memo(`r:${kind}:${chainId}:${key}`, () => entriesFor(kind, key, chainId));
  }
  /** The cached Blockscout tag lookup for an address (one read serves tags() and tagsFresh()). */
  private metadata(chainId: number, a: string) {
    return this.memo(`t:${chainId}:${a}`, () => getSource(chainId, a, 'blockscout-metadata'));
  }
  /** Blockscout tags for an address: null when never looked up; [] when Blockscout has none. */
  tags(chainId: number, a: string | null): BsTag[] | null {
    if (!a) return null;
    const s = this.metadata(chainId, a);
    if (!s || s.status === 'error') return null;
    return Array.isArray(s.data) ? (s.data as BsTag[]) : [];
  }
  tagsFresh(chainId: number, a: string): boolean {
    const s = this.metadata(chainId, a);
    return !!s && s.status !== 'error' && isFresh(s, this.at);
  }
  addressInfo(chainId: number, a: string): BsAddress | null {
    return this.memo(`a:${chainId}:${a}`, () => {
      const s = getSource(chainId, a, 'blockscout-address');
      return s && s.status === 'ok' ? (s.data as BsAddress) : null;
    });
  }
  securityTxt(domain: string): SecurityTxtRow | null {
    return this.memo(`s:${domain}`, () => getSecurityTxt(domain));
  }
  /** A readable security.txt with at least one contact is cached for this domain. */
  private hasChannel(domain: string): boolean {
    const row = this.securityTxt(domain);
    return !!row && row.status === 'ok' && !!row.parsed && row.parsed.contacts.length > 0;
  }
  private directory: Map<string, TeamDomain[]> | null = null;
  /** The domains trusted sources name for a team key anywhere in the caches (buildTeamDirectory), read on first use. */
  teamDomains(key: string): TeamDomain[] {
    this.directory ??= buildTeamDirectory();
    return this.directory.get(key) ?? [];
  }

  /** The deployer account behind a contract: its creator, or for a factory-made contract the factory's creator. */
  codeOwnerAccount(chainId: number, a: string): { account: string | null; factory: string | null } {
    const f = this.factoryOf(chainId, a);
    if (f) return { account: this.creation(chainId, f)?.deployer ?? null, factory: f };
    return { account: this.creation(chainId, a)?.deployer ?? null, factory: null };
  }

  resolve(chainId: number, addressIn: string, hint: RowHint = {}): ContactsInfo {
    return this.resolveWithDomains(chainId, addressIn, hint).info;
  }

  /** resolve(), plus the domains whose security.txt matters for the contract (what refresh fetches, and when). */
  resolveWithDomains(chainId: number, addressIn: string, hint: RowHint = {}): { info: ContactsInfo; domains: DomainRef[] } {
    const A = addressIn.toLowerCase();
    const c = this.contract(chainId, A);
    const implRaw = hint.implementation ?? c?.implementation ?? null;
    const I = implRaw && implRaw.toLowerCase() !== A ? implRaw.toLowerCase() : null;
    // The row's factory (the core's link) unless it is a public deployer; else what the caches say.
    const hintF = hint.factory ? hint.factory.toLowerCase() : null;
    const hintPublic = this.isPublicDeployer(chainId, hintF);
    const F = hintF && !hintPublic ? hintF : this.factoryOf(chainId, A);
    const P = hintPublic ? hintF : this.publicDeployerOf(chainId, A);
    const H = c?.code_hash ?? null;
    const cr = this.creation(chainId, A);
    const D = cr?.deployer ?? null;
    const implRow = I ? this.contract(chainId, I) : null;
    const securityContact = hint.securityContact ?? c?.security_contact ?? implRow?.security_contact ?? null;

    const candidates: Candidate[] = [];
    const manual = (via: TeamVia, list: RegistryEntry[]) => {
      for (const e of list) candidates.push({ team: { name: e.team, source: 'manual', key: teamKey(e.team), via, ref: `registry:${e.id}` }, trusted: true, entries: [e], website: e.website });
    };

    // 1. manual exact
    manual('exact', this.entries('address', A, chainId));
    // 2. manual family: implementation > factory > code hash > deployer
    manual('implementation', [...this.entries('implementation', I, chainId), ...this.entries('implementation', A, chainId)]);
    if (F) {
      const fc = this.contract(chainId, F);
      const fImpl = fc?.implementation && fc.implementation !== F ? fc.implementation : null;
      manual('factory', [
        ...this.entries('factory', F, chainId),
        ...this.entries('address', F, chainId),
        ...this.entries('implementation', fImpl, chainId),
        ...this.entries('code-hash', fc?.code_hash ?? null, chainId),
        ...this.entries('deployer', this.creation(chainId, F)?.deployer ?? null, chainId),
      ]);
    }
    manual('factory', this.entries('factory', A, chainId));
    manual('code-hash', this.entries('code-hash', H, chainId));
    manual('deployer', this.entries('deployer', D, chainId));

    // 3. Blockscout tags: the contract, then its factory, then its implementation
    const tagTeam = (addr: string | null, via: TeamVia) => {
      const tags = this.tags(chainId, addr);
      const t = tags ? teamFromTags(tags) : null;
      if (t) candidates.push({ team: { name: t.name, source: 'blockscout', key: t.key, via, ref: `${t.via}:${addr}` }, trusted: true, website: t.website });
    };
    tagTeam(A, 'self');
    tagTeam(F, 'factory');
    tagTeam(I, 'implementation');

    // 4. the domain of the security contact declared in verified source (self-declared: keyed by the exact domain)
    const scDomain = domainOf(securityContact);
    if (isTeamDomain(scDomain))
      candidates.push({
        team: { name: siteDomain(scDomain), source: 'security-contact', key: domainKey(scDomain), via: c?.security_contact ? 'self' : 'implementation', ref: siteDomain(scDomain) },
        trusted: false,
      });

    // 5. deployer cluster (a factory-made contract resolves through its factory)
    const owner = this.codeOwnerAccount(chainId, A);
    if (owner.account) {
      const tags = this.tags(chainId, owner.account);
      const t = tags ? teamFromTags(tags) : null;
      const via: TeamVia = owner.factory ? 'factory' : 'deployer';
      candidates.push(
        t
          ? { team: { name: t.name, source: 'deployer', key: t.key, via, ref: owner.account }, trusted: true, website: t.website }
          : { team: { name: `Deployer ${shortAddr(owner.account)}`, source: 'deployer', key: `deployer:${owner.account}`, via, ref: owner.account }, trusted: false },
      );
    } else if (owner.factory) {
      candidates.push({ team: { name: `Factory ${shortAddr(owner.factory)}`, source: 'deployer', key: `factory:${owner.factory}`, via: 'factory', ref: owner.factory }, trusted: false });
    }

    const win = candidates[0] ?? null;
    const team = win?.team ?? null;
    // The candidates that speak for the winning team: the same key from a trusted source.
    const same = win?.trusted ? candidates.filter((x) => x.trusted && x.team.key === team!.key) : [];

    // Domains a trusted source names for the team: its websites, and the registry's email and security.txt contacts.
    const trustedDomains: string[] = [];
    const addTrusted = (d: string | null) => {
      if (isTeamDomain(d) && !trustedDomains.includes(d)) trustedDomains.push(d);
    };
    for (const x of same) {
      for (const e of x.entries ?? []) {
        addTrusted(domainOf(e.website));
        for (const mc of e.contacts) if (mc.kind === 'email' || mc.kind === 'security-txt') addTrusted(domainOf(mc.value));
      }
      if (!x.entries) addTrusted(domainOf(x.website ?? null));
    }
    const onTrustedDomain = (d: string | null) => !!d && trustedDomains.some((t) => siteDomain(t) === siteDomain(d));
    const ownDomains = trustedDomains.slice(0, 3);
    // A trusted team whose own sources name no channel of theirs (no registry contact, no readable security.txt on a
    // domain they name, no declared email at such a domain) also gets the domains other trusted sources name for the
    // same team key (the team directory): CRV/ETH's own tags say "Curve.fi" without a website, while the tags of
    // hundreds of other Curve contracts name Curve's, so the pool reaches Curve the way the plan's Curve group does.
    let directorySite: string | null = null;
    const directoryDomains: string[] = [];
    const declaredParsed = securityContact ? classifyContact(securityContact) : null;
    const ownChannel =
      (team?.source === 'manual' && same.some((x) => (x.entries ?? []).some((e) => e.contacts.length > 0))) ||
      ownDomains.some((d) => this.hasChannel(d)) ||
      (!!declaredParsed && declaredParsed.kind === 'email' && onTrustedDomain(domainOf(declaredParsed.value)));
    if (win?.trusted && team && !ownChannel) {
      for (const k of this.teamDomains(team.key)) {
        if (directoryDomains.length >= DIRECTORY_DOMAINS) break;
        if (onTrustedDomain(k.domain)) continue;
        directoryDomains.push(k.domain);
        trustedDomains.push(k.domain); // trusted from here on: a declared email there reaches the team
        directorySite ??= k.website;
      }
    }

    const related: TeamRef[] = [];
    for (const x of candidates.slice(1)) {
      if (team && x.team.key === team.key) continue;
      if (related.some((r) => r.key === x.team.key)) continue;
      if (x.team.source === 'deployer' && x.team.key.includes(':')) continue; // bare clusters say little next to a named team
      if (x.team.source === 'security-contact' && onTrustedDomain(x.team.ref)) continue; // the team's own domain
      related.push(x.team);
      if (related.length >= 3) break;
    }

    // contacts: the winning team's manual entries (every entry of the same team), the source-declared contact, the
    // security.txt of the domains that matter, and the team's website last
    const contacts: Contact[] = [];
    if (team?.source === 'manual') {
      for (const e of same.flatMap((x) => (x.team.source === 'manual' ? (x.entries ?? []) : []))) {
        for (const mc of e.contacts) contacts.push({ kind: mc.kind, value: mc.value, source: 'manual', verifiedAt: e.updatedAt, scope: 'team', ...(mc.note ? { note: mc.note } : {}) });
        if (e.website) contacts.push({ kind: 'url', value: e.website, source: 'manual', verifiedAt: e.updatedAt, note: 'website', scope: 'team' });
      }
    }
    let declaredOnTeamDomain = false;
    if (securityContact) {
      const sc = classifyContact(securityContact);
      const at = c?.security_contact ? c.fetched_at : (implRow?.fetched_at ?? null);
      // An email at exactly a domain a trusted source names for the team reaches the team; anything else reaches only
      // whoever deployed this contract.
      const teamScoped = !!sc && sc.kind === 'email' && onTrustedDomain(domainOf(sc.value));
      declaredOnTeamDomain = teamScoped;
      if (sc) contacts.push({ kind: sc.kind, value: sc.value, source: 'source-code', verifiedAt: at ?? null, note: '@custom:security-contact', scope: teamScoped ? 'team' : 'contract' });
    }
    // The team's website: from the winning source, else from any other trusted source naming the same team (a pool's
    // tags may lack one while its deployer's tag has it), else from the team directory.
    const site = same.find((x) => x.team.source !== 'manual' && x.website)?.website ?? directorySite;
    if (site) contacts.push({ kind: 'url', value: site, source: 'blockscout', verifiedAt: null, note: 'website', scope: 'team' });

    // Domains whose security.txt matters, trusted ones first (at most 3 the team's own sources name, then at most 2 from
    // the team directory, plus the declared one).
    const domains: DomainRef[] = [];
    const addDomain = (d: string | null, scope: ContactScope, auto: boolean, directory = false) => {
      if (!isTeamDomain(d) || domains.some((x) => x.domain === d)) return;
      domains.push(directory ? { domain: d, scope, auto, directory: true } : { domain: d, scope, auto });
    };
    for (const d of ownDomains) addDomain(d, 'team', true);
    for (const d of directoryDomains) addDomain(d, 'team', true, true);
    // A domain-named team's own file is that team's channel, but the domain is self-declared: never fetched unasked.
    // Otherwise a declared domain that is not the team's own is this contract's alone.
    if (team?.source === 'security-contact') addDomain(scDomain, 'team', false);
    else if (!onTrustedDomain(scDomain)) addDomain(scDomain, 'contract', false);

    let securityTxt: SecurityTxtInfo | null = null;
    const pending: PendingLookup[] = [];
    for (const dm of domains) {
      const row = this.securityTxt(dm.domain);
      if (!row) {
        const p: PendingLookup = dm.auto ? 'security.txt' : 'declared-security.txt';
        if (!pending.includes(p)) pending.push(p);
        continue;
      }
      if (row.status !== 'ok' || !row.parsed) continue;
      for (const x of row.parsed.contacts)
        contacts.push({ kind: x.kind, value: x.value, source: 'security.txt', verifiedAt: row.fetchedAt, scope: dm.scope, ...(row.parsed.expired ? { note: 'security.txt expired' } : {}) });
      // the first readable file, trusted domains first
      securityTxt ??= {
        domain: dm.domain,
        url: row.url,
        contacts: row.parsed.contacts.map((x) => x.value),
        expires: row.parsed.expires,
        expired: row.parsed.expired || (row.parsed.expiresAt !== null && row.parsed.expiresAt < this.at),
        policy: row.parsed.policy[0] ?? null,
        encryption: row.parsed.encryption[0] ?? null,
        canonicalMismatch: row.parsed.canonicalMismatch,
        signed: row.parsed.signed,
        issues: row.parsed.issues,
        fetchedAt: row.fetchedAt,
        scope: dm.scope,
      };
    }
    const merged = mergeContacts(contacts) as ContactsInfo['contacts'];
    const reachable = merged.some(isRoute);

    // labels: this contract's own tags, names and ENS; the factory's when it has none of its own
    const own = this.tags(chainId, A) ?? [];
    const labels = labelsFromTags(own);
    const info = this.addressInfo(chainId, A);
    for (const l of [info?.ens, info?.name && !isGenericName(info.name) && info.name !== c?.name ? info.name : null]) if (l && !labels.includes(l)) labels.push(l);
    if (info?.isScam) labels.unshift('Blockscout: flagged as scam');
    if (!own.length && F) for (const l of labelsFromTags(this.tags(chainId, F) ?? []).slice(0, 2)) labels.push(`factory: ${l}`);
    if (P) labels.push(`created through ${PUBLIC_DEPLOYERS.get(P) ?? 'a public CREATE2 deployer'}`);

    if (!this.tagsFresh(chainId, A)) pending.push('blockscout');
    // The creator is known when someone answered with one, or Etherscan said it knows none; a Blockscout "unknown"
    // leaves it to Etherscan. A factory child is covered by its factory's creation.
    const known = (x: CreationRow | null) => !!x && !blockscoutOnlyUnknown(x);
    if (!known(cr) && !(F && known(this.creation(chainId, F)))) pending.push('deployer');

    // A bare cluster ("Deployer 0x12…ab") is not a team name; a deployer with a Blockscout tag ("Curve") is.
    const named = !!team && !(team.source === 'deployer' && team.key.includes(':'));
    const teamRoute = merged.some((x) => isRoute(x) && x.scope === 'team');
    const teamChannel = (!!securityTxt && securityTxt.scope === 'team' && !securityTxt.expired && securityTxt.contacts.length > 0) || declaredOnTeamDomain;
    const ownDeclaration = team?.source === 'security-contact' && !!securityContact;
    const confidence: ContactsInfo['confidence'] =
      team?.source === 'manual' && teamRoute ? 'high' : named && (teamChannel || ownDeclaration) ? 'high' : named || reachable ? 'medium' : 'low';

    return {
      info: {
        team: team ? { ...team } : null,
        contacts: merged,
        securityTxt,
        labels: labels.slice(0, 8),
        deployer: D,
        factory: F,
        publicDeployer: P,
        confidence,
        reachable,
        related,
        pending,
      },
      domains,
    };
  }

  /**
   * The domains whose security.txt matters for a contract (what refresh fetches): the trusted team domains (at most 3),
   * plus the self-declared one only when `declared` (an explicit lookup).
   */
  domainsFor(chainId: number, address: string, hint: RowHint = {}, opts: { declared?: boolean } = {}): string[] {
    return this.resolveWithDomains(chainId, address, hint)
      .domains.filter((d) => d.auto || opts.declared)
      .map((d) => d.domain);
  }
}

export type RowRef = { chainId: number; address: string; implementation?: string | null; factory?: string | null; securityContact?: string | null };

/** Resolve many rows at once (one memo for all of them). */
export function resolveRows(rows: RowRef[], at = now()): ContactsInfo[] {
  const r = new Resolver(at);
  return rows.map((x) => r.resolve(x.chainId, x.address, { implementation: x.implementation, factory: x.factory, securityContact: x.securityContact }));
}

/**
 * resolveRows for long lists on the server: the same answers, with a yield to the event loop every `every` rows, so
 * resolving a 5,000-row result (a few hundred ms of point reads) never holds up other requests for all of it.
 */
export async function resolveRowsAsync(rows: RowRef[], at = now(), every = YIELD_EVERY): Promise<ContactsInfo[]> {
  const r = new Resolver(at);
  const out: ContactsInfo[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && i % every === 0) await yieldNow();
    const x = rows[i];
    out.push(r.resolve(x.chainId, x.address, { implementation: x.implementation, factory: x.factory, securityContact: x.securityContact }));
  }
  return out;
}
