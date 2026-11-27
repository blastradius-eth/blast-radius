/**
 * sourcify: what Sourcify (sourcify.dev, open and keyless source verification) knows about a contract, for people
 * deciding who runs vulnerable code and how to reach them. An independent verification signal (exact_match: the same
 * sources and metadata as deployed; match: the same bytecode), the compiler and language for code Etherscan has no
 * source for, the deployer, creation transaction and block, proxy resolution, and the same address verified on other
 * chains. Optionally, an explicit admin action asks Sourcify to verify an unverified clone by similarity.
 *
 * Every request goes through the core client (src/sources/sourcify.ts), which keeps Sourcify's fair-use rules: single
 * contracts only, the few fields shown, every answer cached, paced, a daily cap, and a breaker on 429 and 5xx. For
 * many contracts, Sourcify's Parquet export or BigQuery dataset is the bulk path, never this API.
 *
 * Registers: migration 190 (verify-similar attempts), result enricher 'sourcify' (cache only: never a request),
 * routes under /api/sourcify/, commands 'sourcify …', and a service that stops following verification jobs when the
 * server stops. See docs/features/sourcify.md.
 */
import { registerCommands, registerMigration, registerResultEnricher, registerRoutes, registerService } from '../../core/registry.ts';
import { commands } from './cli.ts';
import { enrichRows } from './enrich.ts';
import { routes } from './routes.ts';
import { MIGRATION_ID, migrate } from './store.ts';
import { stopFollowing, verifyEnabled } from './verify.ts';

registerMigration({ id: MIGRATION_ID, up: (db) => migrate(db) });

registerResultEnricher({ id: 'sourcify', enrich: (rows, ctx) => enrichRows(rows, ctx) });

registerRoutes(routes);
registerCommands(commands);

registerService({
  id: 'sourcify:verify-jobs',
  describe: 'follows the Sourcify verification jobs POST /api/sourcify/<chain>/<address>/verify-similar started (at most two minutes each), and stops following them when the server stops',
  start: ({ signal, server, log }) => {
    signal.addEventListener('abort', () => stopFollowing());
    // Publishing needs the admin token on any server others can reach (routes.ts mayPublish): say so at start.
    const local = !!server && server.loopback && !server.trustProxy && !server.authRequired && !server.adminRequired;
    if (verifyEnabled() && server && !local && !server.adminRequired)
      log(
        'BLAST_SOURCIFY_VERIFY=on, but this server has no BLAST_ADMIN_TOKEN: verify-similar (which publishes to Sourcify\'s public database) is refused for every caller until one is set',
      );
  },
  stop: () => stopFollowing(),
});
