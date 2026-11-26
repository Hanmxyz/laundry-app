import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { superAdminOnly } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createServiceSchema,
  serviceStatusSchema,
  updateServiceSchema,
} from '../../../domain/services/validation';
import {
  createService,
  listServices,
  setServiceStatus,
  updateService,
} from '../../http/servicesHandler';

const router = Router();

/**
 * GET /api/services — readable by every role holding `canRead` on "services"
 * (ADMIN_CABANG, KASIR and GUDANG all do).
 *
 * NO `resolveScope` HERE ON PURPOSE: `services` is GLOBAL master data with no
 * `branch_id`. There is no tenant dimension to filter on.
 */
router.get('/', ...checkPermission('services', 'canRead'), listServices);

/**
 * WRITES ARE CENTRAL-OFFICE ONLY.
 *
 * The central office owns the price list: a branch must never be able to change
 * a price every other branch charges. The RBAC matrix already gives branch roles
 * read-only here, and `superAdminOnly` is the SECOND layer — so a `canCreate`
 * grant handed out later through an RBAC screen cannot reopen the hole.
 */
router.post(
  '/',
  ...checkPermission('services', 'canCreate'),
  superAdminOnly,
  validateBody(createServiceSchema),
  createService
);

router.put(
  '/:id',
  ...checkPermission('services', 'canUpdate'),
  superAdminOnly,
  validateBody(updateServiceSchema),
  updateService
);

/** The ONLY retirement path — there is no DELETE route in this family. */
router.patch(
  '/:id/status',
  ...checkPermission('services', 'canUpdate'),
  superAdminOnly,
  validateBody(serviceStatusSchema),
  setServiceStatus
);

export default router;
