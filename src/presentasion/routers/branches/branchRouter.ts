import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { listBranches } from '../../http/branchHandler';

const router = Router();

/**
 * GET /api/branches — read-only in Phase 1.
 *
 * scope ALL + no X-Branch-Id -> every ACTIVE branch (the central office's
 * "profile list"). scope BRANCH -> exactly the caller's own branch.
 *
 * `resolveScope` runs AFTER the permission guard and injects `req.baseWhere`,
 * so the filter is applied at the repository base layer. It reuses the
 * session `authenticate` already loaded by the guard (idempotent), so the
 * request costs one user query, not two.
 */
router.get('/', ...checkPermission('branches', 'canRead'), ...resolveScope, listBranches);

export default router;
