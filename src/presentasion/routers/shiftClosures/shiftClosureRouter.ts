import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { createShiftClosureSchema } from '../../../domain/shiftClosures/validation';
import { createShiftClosure, getShiftClosure, listShiftClosures } from '../../http/shiftClosureHandler';

const router = Router();

/**
 * Shift closures (Android: TutupKasir) are TENANT-SCOPED and IMMUTABLE:
 * there is NO update and NO delete route. A closure is created once per
 * (branch, business date, shift template) — a second close is a 409.
 */

/** GET /api/shift-closures — scoped, paginated. `?from=` / `?to=` by business date. */
router.get('/', ...checkPermission('shiftClosures', 'canRead'), ...resolveScope, listShiftClosures);

/** GET /api/shift-closures/:id — outside the caller's scope this is a 404, not a 403. */
router.get('/:id', ...checkPermission('shiftClosures', 'canRead'), ...resolveScope, getShiftClosure);

/** POST /api/shift-closures — close the shift; the server recomputes the recap. */
router.post(
  '/',
  ...checkPermission('shiftClosures', 'canCreate'),
  ...resolveScope,
  validateBody(createShiftClosureSchema),
  createShiftClosure
);

export default router;
