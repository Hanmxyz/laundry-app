import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  closeShiftSchema,
  openShiftSchema,
  opnameLineSchema,
} from '../../../domain/shifts/validation';
import {
  closeShift,
  getCurrentShift,
  getShift,
  listShifts,
  openShift,
  setOpnameLine,
} from '../../http/shiftHandler';

const router = Router();

/**
 * Shifts are TENANT-SCOPED: a shift belongs to exactly one branch, so there is no
 * `superAdminOnly` layer. The central office reads the same rows by selecting a
 * branch with `X-Branch-Id`.
 *
 * Route ORDER matters here: `/current` is declared before `/:id`, otherwise
 * Express matches the literal word "current" as a numeric id and the parser 400s.
 */

/** GET /api/shifts/current — MUST stay above `/:id`. */
router.get('/current', ...checkPermission('shifts', 'canRead'), ...resolveScope, getCurrentShift);

/** GET /api/shifts — scoped list. */
router.get('/', ...checkPermission('shifts', 'canRead'), ...resolveScope, listShifts);

/**
 * POST /api/shifts/open — start a shift.
 *
 * A second open in the same branch is a 409: two open shifts would mean two
 * counts of one drawer. The database refuses it too (generated column + unique
 * index), so the rule survives a race between two devices.
 */
router.post(
  '/open',
  ...checkPermission('shifts', 'canCreate'),
  ...resolveScope,
  validateBody(openShiftSchema),
  openShift
);

/** GET /api/shifts/:id — detail plus opname lines; 404 outside scope. */
router.get('/:id', ...checkPermission('shifts', 'canRead'), ...resolveScope, getShift);

/** PUT /api/shifts/:id/opname/:productId — record one count while the shift is OPEN. */
router.put(
  '/:id/opname/:productId',
  ...checkPermission('shifts', 'canUpdate'),
  ...resolveScope,
  validateBody(opnameLineSchema),
  setOpnameLine
);

/** POST /api/shifts/:id/close — derive lines, adjust the shelf, seal the cash. */
router.post(
  '/:id/close',
  ...checkPermission('shifts', 'canUpdate'),
  ...resolveScope,
  validateBody(closeShiftSchema),
  closeShift
);

export default router;
