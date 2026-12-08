/**
 * LOAD promo routes (Wave 13, Android: promo load gratis).
 *
 *   GET /api/load-promo-settings          — the promo policy (any role holding
 *                                           loadPromo canRead: the kasir customer
 *                                           screen prints "1 load gratis
 *                                           tersedia");
 *   PUT /api/load-promo-settings          — central-office only:
 *                                           `superAdminOnly` ON TOP of
 *                                           `checkPermission('loadPromo',
 *                                           'canUpdate')`, so a grant handed
 *                                           out later through an RBAC screen
 *                                           cannot let a branch switch the promo
 *                                           on or move its threshold;
 *   GET /api/customers/:id/load-promo     — the live per-customer status, mounted
 *                                           in the CUSTOMERS router (before its
 *                                           /:id catch-alls) and branch-scoped
 *                                           there.
 */
import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { superAdminOnly } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { updateLoadPromoSettingsSchema } from '../../../domain/loadPromo/validation';
import { getLoadPromoSettings, updateLoadPromoSettings } from '../../http/loadPromoHandler';

const router = Router();

/** GET /api/load-promo-settings — the global LOAD promo policy. */
router.get('/', ...checkPermission('loadPromo', 'canRead'), getLoadPromoSettings);

/** PUT /api/load-promo-settings — central-office only. */
router.put(
  '/',
  ...checkPermission('loadPromo', 'canUpdate'),
  superAdminOnly,
  validateBody(updateLoadPromoSettingsSchema),
  updateLoadPromoSettings
);

export default router;
