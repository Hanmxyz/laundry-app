import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { setBranchStockSchema } from '../../../domain/branchStock/validation';
import {
  listBranchStocks,
  listStockMovements,
  setBranchStock,
} from '../../http/branchStockHandler';

const router = Router();

/**
 * Per-branch stock is TENANT-SCOPED and MANUAL (Phase 4 decision): the branch
 * counts its own shelf, so there is no `superAdminOnly` layer here. The central
 * office reads and corrects the same numbers by selecting a branch with
 * `X-Branch-Id`.
 *
 * Two different permission keys are used on purpose:
 *   * `branchStock`  — the numbers on the shelf (read + correct),
 *   * `stockMovements` — the history of why they changed (read).
 * In the seeded matrix GUDANG holds both, ADMIN_CABANG holds both, and KASIR
 * holds neither: a cashier sells accessories through an order, which writes its
 * own SALE movement, rather than editing the shelf count directly.
 */

/**
 * GET /api/branch-stocks/movements — history.
 *
 * MUST be declared BEFORE `/:productId`. Express matches in declaration order,
 * so the reverse order would treat "movements" as a product id.
 */
router.get(
  '/movements',
  ...checkPermission('stockMovements', 'canRead'),
  ...resolveScope,
  listStockMovements
);

/** GET /api/branch-stocks — every active product against this branch's counter. */
router.get('/', ...checkPermission('branchStock', 'canRead'), ...resolveScope, listBranchStocks);

/** PUT /api/branch-stocks/:productId — record a manual count (absolute quantity). */
router.put(
  '/:productId',
  ...checkPermission('branchStock', 'canUpdate'),
  ...resolveScope,
  validateBody(setBranchStockSchema),
  setBranchStock
);

export default router;
