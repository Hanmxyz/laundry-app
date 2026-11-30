import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { createCoinMovementSchema } from '../../../domain/coinMovements/validation';
import {
  createCoinMovement,
  getCoinBalance,
  listCoinMovements,
} from '../../http/coinMovementHandler';

const router = Router();

/**
 * The coin ledger (Android: MutasiKoin) is TENANT-SCOPED and append-only —
 * no `superAdminOnly`: a branch records its own harvests/compensation/purchases;
 * the central office reads the same rows with `X-Branch-Id`.
 *
 * JUAL never appears on a route payload: it is written by the order module when
 * a nota sells coin-dispensing services, and reversed by an approved void.
 *
 * `/balance` is declared BEFORE `/:id`-shaped routes would matter (there are
 * none here), but more importantly alongside `/` — Express matches in
 * declaration order.
 */

/** GET /api/coin-movements/balance — the current signed drawer balance. */
router.get('/balance', ...checkPermission('coinMovements', 'canRead'), ...resolveScope, getCoinBalance);

/** GET /api/coin-movements?from&to&type — scoped history, newest first. */
router.get('/', ...checkPermission('coinMovements', 'canRead'), ...resolveScope, listCoinMovements);

/** POST /api/coin-movements — a manual movement (PANEN/BELI/KOMPENSASI/KOREKSI). */
router.post(
  '/',
  ...checkPermission('coinMovements', 'canCreate'),
  ...resolveScope,
  validateBody(createCoinMovementSchema),
  createCoinMovement
);

export default router;
