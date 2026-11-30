import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { listPriceHistories } from '../../http/priceHistoryHandler';

const router = Router();

/**
 * Price history (Android: RiwayatHarga) — READ-ONLY, tenant-scoped through
 * `resolveScope`:
 *
 *   * a BRANCH caller sees its own branch's override rows PLUS the NULL-branch
 *     rows, because a base (catalogue) price change affects every branch;
 *   * an ALL caller (the central office) sees everything, with or without a
 *     branch selected.
 *
 * There is exactly ONE route. History is written by the price paths
 * themselves, in their own transactions — never through this API.
 */
router.get('/', ...checkPermission('priceHistories', 'canRead'), ...resolveScope, listPriceHistories);

export default router;
