/** Fixture: declares zz-base in its manifest, so zz-base loads first under its own name. */
import { registerRoutes } from '../../../../src/core/registry.ts';
import { BASE } from '../zz-base/index.ts';
import { helper } from '../zz-base/api.ts';

registerRoutes([{ method: 'GET', path: /^\/api\/bb-declared\/ping$/, handler: (ctx) => ctx.send(200, { base: BASE, helper: helper() }) }]);
