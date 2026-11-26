import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { superAdminOnly } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createProductSchema,
  productStatusSchema,
  updateProductSchema,
} from '../../../domain/products/validation';
import {
  createProduct,
  listProducts,
  setProductStatus,
  updateProduct,
} from '../../http/productsHandler';

const router = Router();

/**
 * GET /api/products — readable by every role holding `canRead` on "products"
 * (ADMIN_CABANG, KASIR and GUDANG all do).
 *
 * NO `resolveScope` HERE ON PURPOSE: the catalogue row is GLOBAL (one central
 * stock counter); per-branch stock lives in its own table in a later phase.
 */
router.get('/', ...checkPermission('products', 'canRead'), listProducts);

/**
 * WRITES ARE CENTRAL-OFFICE ONLY.
 *
 * The central office owns the catalogue and its prices; `superAdminOnly` is the
 * second layer on top of `checkPermission`, so a grant handed out later through
 * an RBAC screen cannot let a branch edit it.
 *
 * NOTE: no payload here may carry `stock` — the counter moves only through the
 * stock ledger. See `src/domain/products/validation.ts`.
 */
router.post(
  '/',
  ...checkPermission('products', 'canCreate'),
  superAdminOnly,
  validateBody(createProductSchema),
  createProduct
);

router.put(
  '/:id',
  ...checkPermission('products', 'canUpdate'),
  superAdminOnly,
  validateBody(updateProductSchema),
  updateProduct
);

/** The ONLY retirement path — there is no DELETE route in this family. */
router.patch(
  '/:id/status',
  ...checkPermission('products', 'canUpdate'),
  superAdminOnly,
  validateBody(productStatusSchema),
  setProductStatus
);

export default router;
