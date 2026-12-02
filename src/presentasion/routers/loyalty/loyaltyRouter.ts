/**
 * Loyalty routes (Wave 7, Android: nota gratis member).
 *
 *   GET /api/loyalty-settings             — the punch-card threshold (any role
 *                                            holding loyalty canRead: the
 *                                            kasir customer screen needs it);
 *   PUT /api/loyalty-settings             — central-office only:
 *                                            `superAdminOnly` ON TOP of
 *                                            `checkPermission('loyalty',
 *                                            'canUpdate')`, so a grant handed
 *                                            out later through an RBAC screen
 *                                            cannot let a branch hand itself a
 *                                            faster free nota;
 *   GET /api/customers/:id/loyalty        — the live per-customer counter,
 *                                            mounted in the CUSTOMERS router
 *                                            (before its /:id catch-alls) and
 *                                            branch-scoped there.
 */
import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { superAdminOnly } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { setFreeEverySchema } from '../../../domain/loyalty/validation';
import { getLoyaltySettings, updateLoyaltySettings } from '../../http/loyaltyHandler';

const router = Router();

/** GET /api/loyalty-settings — one free nota per N qualified orders. */
router.get('/', ...checkPermission('loyalty', 'canRead'), getLoyaltySettings);

/** PUT /api/loyalty-settings — central-office only. */
router.put(
  '/',
  ...checkPermission('loyalty', 'canUpdate'),
  superAdminOnly,
  validateBody(setFreeEverySchema),
  updateLoyaltySettings
);

export default router;
