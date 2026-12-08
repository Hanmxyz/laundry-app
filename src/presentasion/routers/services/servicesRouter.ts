import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { validateBody } from '../../../middleware/validate';
import {
  createServiceSchema,
  serviceStatusSchema,
  updateServiceSchema,
} from '../../../domain/services/validation';
import {
  archiveService,
  createService,
  listServices,
  setServiceStatus,
  updateService,
} from '../../http/servicesHandler';

const router = Router();

/**
 * GET /api/services — readable by every role holding `canRead` on "services"
 * (ADMIN_CABANG, KASIR and GUDANG all do).
 *
 * NO `resolveScope` HERE: the catalogue is global-readable. The Phase 3C
 * branch VISIBILITY (a BRANCH-scoped caller sees GLOBAL rows + its OWN rows
 * only) is applied in the handler from `req.user` — see servicesHandler.
 */
router.get('/', ...checkPermission('services', 'canRead'), listServices);

/**
 * BRANCH-OWNED SERVICES (Phase 3C).
 *
 * There is no `superAdminOnly` any more, but the GLOBAL catalogue is still
 * central-office property: the usecase derives the branch from the SESSION —
 * an ALL/super caller writes a GLOBAL row (branch_id null, exactly as
 * before), a BRANCH-scoped caller writes its OWN row with branch_id FORCED
 * to its branch (a body branchId is ignored) and can only update/retire rows
 * whose branch_id equals its branch. Touching a global or another branch's
 * row is a 403, so the RBAC grant is never the only line of defence.
 */
router.post(
  '/',
  ...checkPermission('services', 'canCreate'),
  validateBody(createServiceSchema),
  createService
);

router.put(
  '/:id',
  ...checkPermission('services', 'canUpdate'),
  validateBody(updateServiceSchema),
  updateService
);

/**
 * PATCH /:id/status — the REVERSIBLE retirement.
 *
 * This flips `is_active` and can be undone by flipping it back; the row stays in
 * the catalogue, still resolvable by old nota. DELETE /:id (below) is the other,
 * TERMINAL action: it archives the row so it can never be sold again.
 */
router.patch(
  '/:id/status',
  ...checkPermission('services', 'canUpdate'),
  validateBody(serviceStatusSchema),
  setServiceStatus
);

/**
 * DELETE /api/services/:id — SOFT DELETE.
 *
 * No row is removed: six foreign keys point at `services` (order_items,
 * branch_service_prices, price_histories, stock_movements, branch_stocks,
 * expense_items), all ON DELETE RESTRICT, so a physical delete would either
 * fail with MySQL 1451 or, if the constraints were dropped, orphan every
 * historical nota line. Archiving sets archived_at instead: the service
 * disappears from every picker and every sell path forever, while old nota
 * keep their line, their name and their price.
 */
router.delete('/:id', ...checkPermission('services', 'canDelete'), archiveService);

export default router;
