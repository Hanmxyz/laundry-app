import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { validateBody } from '../../../middleware/validate';
import {
  createServiceSchema,
  serviceStatusSchema,
  updateServiceSchema,
} from '../../../domain/services/validation';
import {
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

/** The ONLY retirement path — there is no DELETE route in this family. */
router.patch(
  '/:id/status',
  ...checkPermission('services', 'canUpdate'),
  validateBody(serviceStatusSchema),
  setServiceStatus
);

export default router;
