/** Fixture: the feature aa-undeclared imports. */
import { registerRoutes } from '../../../../src/core/registry.ts';

registerRoutes([{ method: 'GET', path: /^\/api\/yy-victim\/ping$/, handler: (ctx) => ctx.send(200, { from: 'yy-victim' }) }]);
