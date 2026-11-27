/**
 * Targets' contacts, read from the contacts feature as they are now (not as a stored result knew them).
 *
 * A stored result carries the contacts its enricher had at query time. On a fresh or cold list that is mostly
 * "pending": the enricher resolves from its caches and leaves the lookups to a background job, by design. A case that
 * froze that snapshot would show "none known" for targets the notification plan reaches. So the contacts are read again
 * when targets are added, and "Refresh contacts" reads them again later (logged per target that changed).
 *
 * They come from the contacts feature's result enricher, found in the core registry by its id: this feature imports
 * nothing from that one and works without it (the snapshot of the stored result, or the declared security contact,
 * is kept then). The enricher resolves from the contacts caches, may look up the top rows that lack tags within its own
 * few-second budget, and in a server queues what is still missing to its background lookup job, as it does for a query.
 */
import { httpError, resultEnrichers, type Query, type ResultEnricher, type ResultRow } from '../../core/registry.ts';
import { now } from '../../db/db.ts';
import { redact, errText } from '../../config.ts';
import { log } from '../../util/log.ts';
import {
  applyContacts,
  contactRefs,
  planAdd,
  planCase,
  requireCase,
  storeContacts,
  unavailable,
  writeAdd,
  writeCase,
  type AddInput,
  type AddResult,
  type ContactsRefreshResult,
  type CreateInput,
  type CreateResult,
} from './model.ts';

/** The contacts feature's enricher id (and the extras key its answers are stored under). */
export const CONTACTS_ENRICHER = 'contacts';
/** The core gives an enricher 20 s; so does this. */
const TIMEOUT_MS = 20_000;

export type ContactRef = { chainId: number; address: string; rank?: number | null; implementation?: string | null; factory?: string | null; securityContact?: string | null };

type EnrichCtx = Parameters<ResultEnricher['enrich']>[1];
/** What the caller may spend on lookups (the core's CostCtx): the HTTP caller's ctx.cost; exempt for the CLI and jobs. */
export type Cost = EnrichCtx extends { cost: infer C } ? C : { exempt: boolean; take: (name: string, amount: number, perMinute: number) => boolean };
const EXEMPT: Cost = Object.freeze({ exempt: true, take: () => true }) as Cost;

/** Whether the contacts feature's enricher is registered (the contacts feature is loaded). */
export const contactsAvailable = (): boolean => resultEnrichers().some((e) => e.id === CONTACTS_ENRICHER);

/**
 * The contacts feature's current answer (what it would put in extras.contacts) for each ref, in order, and when it
 * was read. Null when the contacts feature is not loaded, or its enricher failed or timed out: the caller keeps what it
 * has. Refs go most important first: the enricher spends its network lookups on the first rows.
 */
export async function liveContacts(refs: ContactRef[], cost: Cost = EXEMPT): Promise<{ answers: unknown[]; asOf: number; notes: string[] } | null> {
  const enricher = resultEnrichers().find((e) => e.id === CONTACTS_ENRICHER);
  if (!enricher || !refs.length) return null;
  // Frozen rows, as the core hands an enricher: only extras (a fresh object) can be written.
  const rows = refs.map((r, i) =>
    Object.freeze({
      rank: r.rank ?? i + 1,
      chainId: r.chainId,
      address: r.address.toLowerCase(),
      implementation: r.implementation ?? null,
      factory: r.factory ?? null,
      securityContact: r.securityContact ?? null,
      extras: {} as Record<string, unknown>,
    }),
  );
  const notes: string[] = [];
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.resolve(
        enricher.enrich(rows as unknown as ResultRow[], {
          query: {} as Query,
          signal: controller.signal,
          chains: [...new Set(refs.map((r) => r.chainId))],
          blocks: {},
          warn: (m: string) => {
            if (notes.length < 10) notes.push(redact(String(m)).slice(0, 500));
          },
          cost,
        } as EnrichCtx),
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error('timed out'));
          reject(new Error(`timed out after ${TIMEOUT_MS / 1000} s`));
        }, TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    log.warn(`cases: reading contacts from the contacts feature failed: ${redact(errText(e)).slice(0, 200)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
  return { answers: rows.map((r) => r.extras[CONTACTS_ENRICHER] ?? null), asOf: now(), notes };
}

type Seeds = ReturnType<typeof planCase>['seeds'];

/** Read the seeds' contacts from the contacts feature now (when it is loaded) and put them in their snapshots. */
async function withCurrentContacts(seeds: Seeds, cost: Cost): Promise<void> {
  const live = await liveContacts(
    seeds.map((s) => ({ chainId: s.chainId, address: s.address, rank: s.rank, ...s.hint })),
    cost,
  );
  if (live) applyContacts(seeds, live.answers, live.asOf);
}

/**
 * Create a case (model.ts createCase) with each target's contacts read from the contacts feature now. The request is
 * validated and its rows picked first, so a bad request costs no lookup.
 */
export async function createCaseWithContacts(input: CreateInput, actor: string, cost: Cost = EXEMPT): Promise<CreateResult> {
  const plan = planCase(input);
  await withCurrentContacts(plan.seeds, cost);
  return writeCase(plan, actor);
}

/** Add targets (model.ts addTargets), with their contacts read from the contacts feature now. */
export async function addTargetsWithContacts(caseId: string, input: AddInput, actor: string, cost: Cost = EXEMPT): Promise<AddResult> {
  const plan = planAdd(caseId, input);
  if (requireCase(caseId).status === 'closed') throw httpError(409, 'This case is closed; reopen it first');
  await withCurrentContacts(plan.seeds, cost);
  return writeAdd(caseId, plan, actor);
}

/**
 * "Refresh contacts": read every target's contacts from the contacts feature again and store them (model.ts
 * storeContacts: one target-updated entry per target whose contacts changed). 409 for a closed case or when the
 * contacts feature is not loaded; 503 when its lookup failed or timed out (nothing is stored then).
 */
export async function refreshCaseContacts(caseId: string, actor: string, cost: Cost = EXEMPT): Promise<ContactsRefreshResult & { notes: string[] }> {
  const c = requireCase(caseId);
  if (c.status === 'closed') throw httpError(409, 'This case is closed; reopen it first');
  if (!contactsAvailable()) throw httpError(409, 'The contacts feature is not loaded, so there is nothing to read the contacts from');
  const refs = contactRefs(caseId);
  if (!refs.length) return { targets: 0, changed: 0, pending: 0, jobs: [], asOf: now(), notes: [] };
  const live = await liveContacts(refs, cost);
  if (!live) throw unavailable('Reading the contacts failed or timed out (details are in the server log); nothing was changed. Try again.');
  const res = storeContacts(
    caseId,
    refs.map((r, i) => ({ chainId: r.chainId, address: r.address, securityContact: r.securityContact, answer: live.answers[i] })),
    live.asOf,
    actor,
  );
  return { ...res, notes: live.notes };
}
