import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { setBranchStockSchema, restockStockSchema } from '../../../domain/branchStock/validation';
import {
  listBranchStocks,
  listStockMovements,
  restockBranchStock,
  setBranchStock,
} from '../../http/branchStockHandler';

const router = Router();

/**
 * Per-branch stock is TENANT-SCOPED and MANUAL (Phase 4 decision): the branch
 * counts its own shelf, so there is no `superAdminOnly` layer here. The central
 * office reads and corrects the same numbers by selecting a branch with
 * `X-Branch-Id`.
 *
 * Wave 5: the shelf rows are stock-tracked SERVICES (category ITEM), keyed by
 * service id — the `products` table is retired.
 *
 * Two different permission keys are used on purpose:
 *   * `branchStock`  — the numbers on the shelf (read + correct),
 *   * `stockMovements` — the history of why they changed (read).
 * In the seeded matrix GUDANG holds both, ADMIN_CABANG holds both, and KASIR
 * reads the shelf: a cashier sells accessories through an order, which writes
 * its own SALE movement, rather than editing the shelf count directly.
 */

/**
 * GET /api/branch-stocks/movements — history.
 *
 * MUST be declared BEFORE `/:serviceId`. Express matches in declaration order,
 * so the reverse order would treat "movements" as a service id.
 */
router.get(
  '/movements',
  ...checkPermission('stockMovements', 'canRead'),
  ...resolveScope,
  listStockMovements
);

/** GET /api/branch-stocks — every active stock-tracked service against this branch's counter. */
router.get('/', ...checkPermission('branchStock', 'canRead'), ...resolveScope, listBranchStocks);

/**
 * POST /api/branch-stocks/restock — stock ARRIVING, as a positive delta per line.
 *
 * Declared BEFORE `/:serviceId` for the same reason as `/movements`: Express
 * matches in declaration order, and a future `POST /:serviceId` would otherwise
 * swallow the literal "restock" as an id.
 *
 * Permission is `branchStock.canUpdate` — the same key as the manual count, and
 * the only shelf-write key that exists. In the seeded matrix that is GUDANG and
 * ADMIN_CABANG. KASIR deliberately does NOT get it: a cashier sells accessories
 * (which writes its own SALE movement) but must not be able to invent stock.
 *
 * No `branchExpenses` key here on purpose. This endpoint moves the SHELF ONLY —
 * no money, so no expense permission. A paid delivery goes through
 * `POST /api/expenses` with `kind: "RESTOCK"`, which does check
 * `branchExpenses.canCreate`.
 */
router.post(
  '/restock',
  ...checkPermission('branchStock', 'canUpdate'),
  ...resolveScope,
  validateBody(restockStockSchema),
  restockBranchStock
);

/** PUT /api/branch-stocks/:serviceId — record a manual count (absolute quantity). */
router.put(
  '/:serviceId',
  ...checkPermission('branchStock', 'canUpdate'),
  ...resolveScope,
  validateBody(setBranchStockSchema),
  setBranchStock
);

export default router;
