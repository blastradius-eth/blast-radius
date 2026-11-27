/** Fixture: imports another feature's index.ts without declaring it (loads before it, by name). Must be refused. */
import { registerRoutes } from '../../../../src/core/registry.ts';
import '../yy-victim/index.ts';

registerRoutes([{ method: 'GET', path: /^\/api\/aa-undeclared\/ping$/, handler: (ctx) => ctx.send(200, { from: 'aa' }) }]);
