import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { listUsers } from '../../http/userHandler';

const router = Router();

/**
 * GET /api/users — read-only in Phase 1. This route exists specifically as the
 * tenant-isolation canary: a BRANCH-scoped user must never be able to see
 * (or widen its way into) another branch's users, whatever it sends.
 */
router.get('/', ...checkPermission('users', 'canRead'), ...resolveScope, listUsers);

export default router;
