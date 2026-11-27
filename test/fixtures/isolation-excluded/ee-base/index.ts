/** Fixture: a dependency that BLAST_FEATURES leaves out. */
import { registerRoutes } from '../../../../src/core/registry.ts';

registerRoutes([{ method: 'GET', path: /^\/api\/ee-base\/ping$/, handler: (ctx) => ctx.send(200, { from: 'ee-base' }) }]);
