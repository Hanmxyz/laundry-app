import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { upsertBranchPriceSchema } from '../../../domain/branchPrices/validation';
import {
  listBranchPrices,
  listResolvedPrices,
  upsertBranchPrice,
} from '../../http/branchPriceHandler';

const router = Router();

/**
 * Branch price overrides (Android: HargaOutlet) — TENANT-SCOPED, exactly like
 * branch_stocks: a branch admin manages its own shop's price list, so there is
 * NO `superAdminOnly` here. The central office reaches the same rows by
 * selecting a branch with X-Branch-Id.
 *
 * MOUNTED AT /api/services/prices — and this router is mounted in `app.ts`
 * BEFORE the /api/services/:id routes, because Express matches in declaration
 * order and the reverse would let `/api/services` treat "prices" as an id.
 *
 * Route ORDER inside this router matters the same way: `/resolved` is declared
 * before the parameterless `/` sibling writes, and this family has no
 * parameterised route of its own (the service is named in the BODY).
 */

/**
 * GET /api/services/prices/resolved — every ACTIVE service with the effective
 * price (`override ?? base`) for the selected branch. The kasir screen's
 * one-call price list; MUST be declared first so a literal segment is never
 * mistaken for anything else.
 */
router.get(
  '/resolved',
  ...checkPermission('branchPrices', 'canRead'),
  ...resolveScope,
  listResolvedPrices
);

/** GET /api/services/prices — this branch's override rows only. */
router.get(
  '/',
  ...checkPermission('branchPrices', 'canRead'),
  ...resolveScope,
  listBranchPrices
);

/**
 * PUT /api/services/prices — upsert the branch's override for one service.
 * `{ serviceId, price }` only: the branch comes from the session, and the
 * validation layer refuses a payload `branchId` outright.
 */
router.put(
  '/',
  ...checkPermission('branchPrices', 'canUpdate'),
  ...resolveScope,
  validateBody(upsertBranchPriceSchema),
  upsertBranchPrice
);

export default router;
