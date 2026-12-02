import { registerJob, registerMigration, registerRoutes } from '../../core/registry.ts';
import { runReview } from './review.ts';
import { ROUTES } from './routes.ts';
import { MIGRATION, REVIEW_ID, storedReview } from './store.ts';
import { INVENTORY_MIGRATION } from './inventory.ts';

registerMigration(MIGRATION);
registerMigration(INVENTORY_MIGRATION);
registerRoutes(ROUTES);
registerJob({
  type: 'incident:review',
  describe: 'Check an already approved private incident review',
  normalize: (p) => ({ reviewId: p.reviewId }),
  key: (p) => String(p.reviewId),
  validate: (p) => {
    const item = typeof p.reviewId === 'string' && REVIEW_ID.test(p.reviewId) ? storedReview(p.reviewId) : null;
    return item && !item.jobId ? [] : ['Review is unavailable.'];
  },
  run: (p, ctx) => runReview(String(p.reviewId), ctx),
});
