import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import {
  getShiftRecap,
  getShiftRecapExport,
  getShiftRecapRows,
  getStockItemReport,
  getStockItemReportExcel,
  getStockMovementReport,
  getStockMovementReportExcel,
  getTransactionDashboard,
} from '../../http/reportHandler';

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

/**
 * Stock movement report (kartu stok) — opening / in / out / closing per item
 * for a date range, with the per-reason split and the live counter for
 * cross-check. `/stock-movements/excel` is declared BEFORE `/stock-movements`
 * for the same reason as `/stock-items/excel` above: Express matches in
 * declaration order.
 */
router.get(
  '/stock-movements/excel',
  ...checkPermission('reports', 'canRead'),
  ...resolveScope,
  getStockMovementReportExcel
);

/** GET /api/reports/stock-movements?from=YYYY-MM-DD&to=YYYY-MM-DD — JSON twin. */
router.get(
  '/stock-movements',
  ...checkPermission('reports', 'canRead'),
  ...resolveScope,
  getStockMovementReport
);

/**
 * Shift recap REPORT (one row per date + shift + branch + cashier).
 *
 * `/shift-recap/export` and `/shift-recap-rows` are declared BEFORE the
 * single-shift `/shift-recap` recap below: they are longer, more specific
 * paths, and declaring them first keeps the match unambiguous.
 */
router.get(
  '/shift-recap/export',
  ...checkPermission('reports', 'canRead'),
  ...resolveScope,
  getShiftRecapExport
);

/** GET /api/reports/shift-recap-rows?from=YYYY-MM-DD&to=YYYY-MM-DD — JSON twin. */
router.get(
  '/shift-recap-rows',
  ...checkPermission('reports', 'canRead'),
  ...resolveScope,
  getShiftRecapRows
);

/** GET /api/reports/shift-recap?date=YYYY-MM-DD&shiftTemplateId=N */
router.get('/shift-recap', ...checkPermission('reports', 'canRead'), ...resolveScope, getShiftRecap);

/**
 * Data Transaksi dashboard — ONE read for the whole Android screen (summary
 * card, shift legend, stacked chart, nota list). A read-only aggregate over
 * notas/payments/expenses, so it shares the report permission and scope
 * middleware with the recaps above.
 */
router.get(
  '/transaction-dashboard',
  ...checkPermission('reports', 'canRead'),
  ...resolveScope,
  getTransactionDashboard
);

export default router;
