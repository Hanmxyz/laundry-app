import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { getShiftRecap } from '../../http/reportHandler';

const router = Router();

/**
 * Reports are TENANT-SCOPED reads: a branch recaps its own shift; the central
 * office reads the same numbers by selecting a branch with `X-Branch-Id`.
 * The recap is computed live from raw data — nothing is stored here.
 */

/** GET /api/reports/shift-recap?date=YYYY-MM-DD&shiftTemplateId=N */
router.get('/shift-recap', ...checkPermission('reports', 'canRead'), ...resolveScope, getShiftRecap);

export default router;
