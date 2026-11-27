/**
 * contacts: who is behind each affected contract, and how to reach them.
 *
 * Sources (each cached with provenance): the @custom:security-contact in verified source, Blockscout tags, names and
 * creators, security.txt on the team's website, the contract creator (Blockscout, then Etherscan within a budget),
 * and a manual registry keyed by an exact contract or by a family (implementation, factory, code hash, deployer).
 * resolve.ts ranks them into one team per contract; plan.ts groups a stored result by team (the notification plan).
 *
 * Registers: migration 120, result enricher 'contacts', job 'contacts:refresh', routes under /api/contacts/,
 * commands 'contacts …', and a service that marks "a server is running" (so the enricher queues background lookups
 * there and not in short-lived CLI processes) and restarts a chain's automatic lookup job when searches queued more
 * rows just as it finished. See docs/features/contacts.md.
 */
import { registerCommands, registerJob, registerMigration, registerResultEnricher, registerRoutes, registerService } from '../../core/registry.ts';
import { followAutoJobs } from './auto.ts';
import { commands } from './cli.ts';
import { enrichContacts, setServerMode } from './enrich.ts';
import { refreshJob } from './job.ts';
import { routes } from './routes.ts';
import { migrateTables } from './store.ts';

registerMigration({ id: '120-contacts-tables', up: (db) => migrateTables(db) });

registerResultEnricher({
  id: 'contacts',
  enrich: async (rows, ctx) => {
    await enrichContacts(rows, ctx as typeof ctx & { warn?: (m: string) => void });
  },
});

registerJob(refreshJob);
registerRoutes(routes);
registerCommands(commands);

registerService({
  id: 'contacts:server',
  describe: 'marks that a server runs, so the contacts enricher queues background lookups (one contacts:refresh job per chain) for rows it could not look up during a query',
  start: ({ signal }) => {
    setServerMode(true);
    followAutoJobs(true);
    signal.addEventListener('abort', () => {
      setServerMode(false);
      followAutoJobs(false);
    });
  },
  stop: () => {
    setServerMode(false);
    followAutoJobs(false);
  },
});
