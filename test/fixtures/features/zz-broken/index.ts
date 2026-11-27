/**
 * Fixture: a feature that registers something and then fails while loading. The loader must log it, roll back what
 * it registered, and keep going. Loaded only by test/features.test.ts.
 */
import { registerCommands, registerRoutes } from '../../../../src/core/registry.ts';

registerCommands([{ name: 'broken-thing', summary: 'must be rolled back', run: async () => {} }]);
registerRoutes([{ method: 'GET', path: /^\/api\/zz-broken$/, handler: (ctx) => ctx.send(200, { broken: false }) }]);

throw new Error('fixture: this feature fails on purpose');
