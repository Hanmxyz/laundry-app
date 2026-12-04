import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { getShiftRecap, getStockItemReport, getStockItemReportExcel } from '../../http/reportHandler';

const router = Router();

/**
 * Reports are TENANT-SCOPED reads: a branch recaps its own shift; the central
 * office reads the same numbers by selecting a branch with `X-Branch-Id`.
 * The recap is computed live from raw data — nothing is stored here.
 */

/**
 * `/stock-items/excel` is declared BEFORE `/stock-items` (and any generic
 * pattern) so Express matches in declaration order and never treats `excel`
 * as something else.
 */
router.get(
  '/stock-items/excel',
  ...checkPermission('reports', 'canRead'),
  ...resolveScope,
  getStockItemReportExcel
);

/** GET /api/reports/stock-items?from=YYYY-MM-DD&to=YYYY-MM-DD — JSON twin. */
router.get('/stock-items', ...checkPermission('reports', 'canRead'), ...resolveScope, getStockItemReport);

/** GET /api/reports/shift-recap?date=YYYY-MM-DD&shiftTemplateId=N */
router.get('/shift-recap', ...checkPermission('reports', 'canRead'), ...resolveScope, getShiftRecap);

export default router;
