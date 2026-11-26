import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { superAdminOnly } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createCategorySchema,
  updateCategorySchema,
  categoryStatusSchema,
} from '../../../domain/categories/validation';
import { createCategory, listCategorys, setCategoryStatus, updateCategory } from '../../http/categoriesHandler';

const router = Router();

/**
 * GET /api/categories — readable by every role holding `canRead` on
 * "categories" (ADMIN_CABANG, KASIR and GUDANG all do).
 *
 * NO `resolveScope` HERE ON PURPOSE: `units` is a GLOBAL lookup list with no
 * `branch_id`. There is no tenant dimension to filter on, so injecting a scope
 * would only invite a filter on a column that does not exist.
 */
router.get('/', ...checkPermission('categories', 'canRead'), listCategorys);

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
  ...checkPermission('categories', 'canCreate'),
  superAdminOnly,
  validateBody(createCategorySchema),
  createCategory
);

router.put(
  '/:id',
  ...checkPermission('categories', 'canUpdate'),
  superAdminOnly,
  validateBody(updateCategorySchema),
  updateCategory
);

/** The ONLY retirement path — there is no DELETE route in this family. */
router.patch(
  '/:id/status',
  ...checkPermission('categories', 'canUpdate'),
  superAdminOnly,
  validateBody(categoryStatusSchema),
  setCategoryStatus
);

export default router;
