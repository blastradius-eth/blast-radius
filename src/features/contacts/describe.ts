/**
 * Everything known about one contract's contacts, source by source, with provenance (where each fact came from and
 * when it was read). Used by GET /api/contacts/<chain>/<address>, `contacts show` and the drawer section.
 */
import { stmt } from '../../db/db.ts';
import { Resolver, type ContactsInfo } from './resolve.ts';
import { PUBLIC_DEPLOYERS } from './util.ts';
import { clusterSample, clusterSize, getSecurityTxt, getSource, type RegistryEntry, type SourceRow } from './store.ts';
import { instanceNote } from './blockscout.ts';
import type { SecurityTxt } from './securitytxt.ts';
import type { KeyKind } from './util.ts';

type SourceView = { status: string; url: string | null; fetchedAt: number; expiresAt: number; error: string | null; data: unknown } | null;
const view = (s: SourceRow | null): SourceView => (s ? { status: s.status, url: s.url, fetchedAt: s.fetchedAt, expiresAt: s.expiresAt, error: s.error, data: s.data } : null);

export type ContractContacts = {
  chainId: number;
  address: string;
  contacts: ContactsInfo;
  sources: {
    contract: { indexed: boolean; name: string | null; securityContact: string | null; implementation: string | null; factory: string | null; codeHash: string | null; fetchedAt: number | null };
    manual: { via: KeyKind | 'factory-entry'; matched: string; entry: RegistryEntry }[];
    blockscout: { metadata: SourceView; address: SourceView; factory: SourceView; implementation: SourceView; deployer: SourceView; note: string | null };
    creation: {
      deployer: string | null;
      /** The contract that created it, as the creation record says (a public CREATE2 deployer included). */
      factory: string | null;
      /** Set when that contract is a public CREATE2 deployer (provenance only: it names no team): its name. */
      publicDeployer: string | null;
      txHash: string | null;
      block: number | null;
      source: string;
      url: string | null;
      fetchedAt: number;
      clusterSize: number;
      clusterSample: string[];
    } | null;
    /**
     * Each domain whose security.txt matters. scope 'contract': only this contract's own declaration names it.
     * auto false: fetched only on an explicit lookup (POST …/lookup {"declared": true}), never by searches.
     */
    securityTxt: {
      domain: string;
      scope: 'team' | 'contract';
      auto: boolean;
      /** Named for the same team by other trusted sources (the team directory), not by this contract's own. */
      directory?: true;
      status: string;
      url: string | null;
      fetchedAt: number;
      expiresAt: number;
      error: string | null;
      file: SecurityTxt | null;
    }[];
  };
};

export function describeContract(chainId: number, addressIn: string): ContractContacts {
  const address = addressIn.toLowerCase();
  const R = new Resolver();
  const { info: contacts, domains } = R.resolveWithDomains(chainId, address);
  const c = R.contract(chainId, address);
  const impl = c?.implementation && c.implementation !== address ? c.implementation : null;
  const factory = R.factoryOf(chainId, address);
  const cr = R.creation(chainId, address);
  const implRow = impl ? R.contract(chainId, impl) : null;

  // Every registry entry that applies to this contract, and through which key.
  const manual: ContractContacts['sources']['manual'] = [];
  const add = (via: ContractContacts['sources']['manual'][number]['via'], kind: KeyKind, key: string | null) => {
    for (const entry of R.entries(kind, key, chainId)) if (!manual.some((m) => m.entry.id === entry.id)) manual.push({ via, matched: key!, entry });
  };
  add('address', 'address', address);
  add('implementation', 'implementation', impl);
  add('implementation', 'implementation', address);
  add('factory', 'factory', factory);
  add('factory-entry', 'address', factory);
  add('factory', 'factory', address);
  add('code-hash', 'code-hash', c?.code_hash ?? null);
  add('deployer', 'deployer', cr?.deployer ?? null);
  if (factory) add('deployer', 'deployer', R.creation(chainId, factory)?.deployer ?? null);

  const owner = R.codeOwnerAccount(chainId, address);
  const indexed = !!(stmt('SELECT 1 FROM contracts WHERE chain_id = ? AND address = ?').get(chainId, address) as unknown);

  return {
    chainId,
    address,
    contacts,
    sources: {
      contract: {
        indexed,
        name: c?.name ?? null,
        securityContact: c?.security_contact ?? implRow?.security_contact ?? null,
        implementation: impl,
        factory,
        codeHash: c?.code_hash ?? null,
        fetchedAt: c?.fetched_at ?? null,
      },
      manual,
      blockscout: {
        metadata: view(getSource(chainId, address, 'blockscout-metadata')),
        address: view(getSource(chainId, address, 'blockscout-address')),
        factory: factory ? view(getSource(chainId, factory, 'blockscout-metadata')) : null,
        implementation: impl ? view(getSource(chainId, impl, 'blockscout-metadata')) : null,
        deployer: owner.account ? view(getSource(chainId, owner.account, 'blockscout-metadata')) : null,
        note: instanceNote(chainId),
      },
      creation: cr
        ? {
            ...cr,
            publicDeployer: cr.factory && R.isPublicDeployer(chainId, cr.factory) ? (PUBLIC_DEPLOYERS.get(cr.factory) ?? 'a public deployment service (Blockscout tags)') : null,
            clusterSize: cr.deployer ? clusterSize(chainId, cr.deployer) : 0,
            clusterSample: cr.deployer ? clusterSample(chainId, cr.deployer, address) : [],
          }
        : null,
      securityTxt: domains.map(({ domain: d, scope, auto, directory }) => {
        const s = getSecurityTxt(d);
        const ref = directory ? { domain: d, scope, auto, directory } : { domain: d, scope, auto };
        return s
          ? { ...ref, status: s.status, url: s.url, fetchedAt: s.fetchedAt, expiresAt: s.expiresAt, error: s.error, file: s.parsed }
          : { ...ref, status: 'not looked up', url: null, fetchedAt: 0, expiresAt: 0, error: null, file: null };
      }),
    },
  };
}
