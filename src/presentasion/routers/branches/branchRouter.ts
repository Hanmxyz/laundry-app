import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope, superAdminOnly } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  branchStatusSchema,
  createBranchWithAdminSchema,
  updateBranchSchema,
} from '../../../domain/branches/validation';
import {
  createBranch,
  listBranches,
  setBranchStatus,
  updateBranch,
} from '../../http/branchHandler';

const router = Router();

/**
 * GET /api/branches — scope ALL + no X-Branch-Id -> every ACTIVE branch (the
 * central office's "profile list"). scope BRANCH -> exactly the caller's own
 * branch.
 *
 * `resolveScope` runs AFTER the permission guard and injects `req.baseWhere`,
 * so the filter is applied at the repository base layer. It reuses the
 * session `authenticate` already loaded by the guard (idempotent), so the
 * request costs one user query, not two.
 */
router.get('/', ...checkPermission('branches', 'canRead'), ...resolveScope, listBranches);

/**
 * PROVISIONING IS CENTRAL-OFFICE ONLY.
 *
 * `checkPermission` alone would let any role granted `canCreate` on `branches`
 * mint tenants, so every write below also carries `superAdminOnly` (the role
 * row's `is_super` flag). Creating a branch also creates its ADMIN_CABANG
 * account in the same transaction — see CreateBranchWithAdminUsecase.
 */
router.post(
  '/',
  ...checkPermission('branches', 'canCreate'),
  superAdminOnly,
  validateBody(createBranchWithAdminSchema),
  createBranch
);

router.put(
  '/:id',
  ...checkPermission('branches', 'canUpdate'),
  superAdminOnly,
  validateBody(updateBranchSchema),
  updateBranch
);

/** Deactivating a branch that still has ACTIVE users is a 409 — see the usecase. */
router.patch(
  '/:id/status',
  ...checkPermission('branches', 'canUpdate'),
  superAdminOnly,
  validateBody(branchStatusSchema),
  setBranchStatus
);

export default router;
