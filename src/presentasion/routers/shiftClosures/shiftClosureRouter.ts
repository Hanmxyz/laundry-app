import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  autoShiftClosureSchema,
  createShiftClosureSchema,
  settleShiftClosureSchema,
} from '../../../domain/shiftClosures/validation';
import {
  autoCloseShift,
  createShiftClosure,
  getShiftClosure,
  listShiftClosures,
  settleShiftClosure,
} from '../../http/shiftClosureHandler';

const router = Router();

/**
 * Shift closures (Android: TutupKasir) are TENANT-SCOPED and, once settled,
 * IMMUTABLE. There is no delete route and no general update route: the only
 * write-after-create is the settlement transition (PATCH /:id/settle), one-way
 * and owner-agnostic — any cashier of the branch counts the drawer. A closure
 * is created once per (branch, business date, shift template) — a second close
 * is a 409.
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

/**
 * POST /api/shift-closures/auto — the automatic close the Android client
 * calls when the last staff member clocks the shift end. Declared before any
 * generic pattern so `auto` is never read as an id.
 */
router.post(
  '/auto',
  ...checkPermission('shiftClosures', 'canCreate'),
  ...resolveScope,
  validateBody(autoShiftClosureSchema),
  autoCloseShift
);

/**
 * PATCH /api/shift-closures/:id/settle — count the drawer of an auto-closed
 * shift. Fills the settlement columns of the EXISTING row; 409 on a second
 * settle. `canUpdate` (not `canCreate`): this is a one-way edit of a row that
 * already exists, and the till holds it so the cashier who worked the shift
 * can count its money.
 */
router.patch(
  '/:id/settle',
  ...checkPermission('shiftClosures', 'canUpdate'),
  ...resolveScope,
  validateBody(settleShiftClosureSchema),
  settleShiftClosure
);

export default router;
