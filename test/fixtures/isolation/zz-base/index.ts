/** Fixture: a feature other features build on. */
import { registerRoutes } from '../../../../src/core/registry.ts';

export const BASE = 'base';
registerRoutes([{ method: 'GET', path: /^\/api\/zz-base\/ping$/, handler: (ctx) => ctx.send(200, { from: 'zz-base' }) }]);
