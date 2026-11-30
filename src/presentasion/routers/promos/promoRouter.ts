import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { superAdminOnly } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createPromoSchema,
  promoStatusSchema,
  updatePromoSchema,
} from '../../../domain/promos/validation';
import {
  createPromo,
  listPromos,
  setPromoStatus,
  updatePromo,
} from '../../http/promoHandler';

const router = Router();

/**
 * Promos are CENTRAL (Android: Promo) — a promo changes what every branch's
 * nota charges, so the write side is central-office only:
 *
 *   * READ is open to every role holding `canRead` on "promos"
 *     (ADMIN_CABANG and PUSAT_AUDITOR both do — a branch must SEE the rules
 *     its notas are priced by);
 *   * WRITE carries `superAdminOnly` ON TOP of `checkPermission`, so a
 *     `canCreate`/`canUpdate` grant handed out later through an RBAC screen
 *     cannot let a branch mint a marketing rule for every other branch.
 *
 * NO `resolveScope`: `promos` is a GLOBAL table with no branch_id — there is
 * no tenant dimension to filter on.
 */

/** GET /api/promos — ACTIVE only by default; `?status=INACTIVE` reopens retired rows. */
router.get('/', ...checkPermission('promos', 'canRead'), listPromos);

/** POST /api/promos — central-office only. */
router.post(
  '/',
  ...checkPermission('promos', 'canCreate'),
  superAdminOnly,
  validateBody(createPromoSchema),
  createPromo
);

/** PUT /api/promos/:id — central-office only. */
router.put(
  '/:id',
  ...checkPermission('promos', 'canUpdate'),
  superAdminOnly,
  validateBody(updatePromoSchema),
  updatePromo
);

/** PATCH /api/promos/:id/status — the ONLY retirement path; no DELETE route. */
router.patch(
  '/:id/status',
  ...checkPermission('promos', 'canUpdate'),
  superAdminOnly,
  validateBody(promoStatusSchema),
  setPromoStatus
);

export default router;
