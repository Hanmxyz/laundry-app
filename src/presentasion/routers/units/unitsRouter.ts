import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { superAdminOnly } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createUnitSchema,
  updateUnitSchema,
  unitStatusSchema,
} from '../../../domain/units/validation';
import { createUnit, listUnits, setUnitStatus, updateUnit } from '../../http/unitsHandler';

const router = Router();

/**
 * GET /api/units — readable by every role holding `canRead` on
 * "units" (ADMIN_CABANG, KASIR and GUDANG all do).
 *
 * NO `resolveScope` HERE ON PURPOSE: `units` is a GLOBAL lookup list with no
 * `branch_id`. There is no tenant dimension to filter on, so injecting a scope
 * would only invite a filter on a column that does not exist.
 */
router.get('/', ...checkPermission('units', 'canRead'), listUnits);

/**
 * WRITES ARE CENTRAL-OFFICE ONLY.
 *
 * `checkPermission` alone would let any role granted `canCreate`/`canUpdate`
 * through an RBAC screen edit shared master data, so every write also carries
 * `superAdminOnly` (the role row's `is_super` flag). A branch must never be
 * able to change a value every other branch depends on.
 */
router.post(
  '/',
  ...checkPermission('units', 'canCreate'),
  superAdminOnly,
  validateBody(createUnitSchema),
  createUnit
);

router.put(
  '/:id',
  ...checkPermission('units', 'canUpdate'),
  superAdminOnly,
  validateBody(updateUnitSchema),
  updateUnit
);

/** The ONLY retirement path — there is no DELETE route in this family. */
router.patch(
  '/:id/status',
  ...checkPermission('units', 'canUpdate'),
  superAdminOnly,
  validateBody(unitStatusSchema),
  setUnitStatus
);

export default router;
