import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createUserSchema,
  resetPasswordSchema,
  userStatusSchema,
} from '../../../domain/users/validation';
import {
  createUser,
  getUser,
  listUsers,
  resetUserPassword,
  setUserStatus,
} from '../../http/userHandler';

const router = Router();

/**
 * GET /api/users — the tenant-isolation canary: a BRANCH-scoped user must never
 * be able to see (or widen its way into) another branch's users.
 */
router.get('/', ...checkPermission('users', 'canRead'), ...resolveScope, listUsers);

/**
 * GET /api/users/:id — single row. Outside the caller's scope it is a 404, not a
 * 403, so the endpoint cannot be used to probe for ids in other tenants.
 */
router.get('/:id', ...checkPermission('users', 'canRead'), ...resolveScope, getUser);

/**
 * Writes carry `resolveScope` so the caller's scope is resolved (and a
 * BRANCH-scoped account with no branch is refused) BEFORE the handler runs. The
 * handler then passes that scope into the usecase, which enforces the
 * own-branch rule, the no-central-office-account rule for branch admins, and the
 * no-super-role-grant rule.
 */
router.post(
  '/',
  ...checkPermission('users', 'canCreate'),
  ...resolveScope,
  validateBody(createUserSchema),
  createUser
);

/** Resets the hash AND bumps token_version: every existing session dies. */
router.put(
  '/:id/password',
  ...checkPermission('users', 'canUpdate'),
  ...resolveScope,
  validateBody(resetPasswordSchema),
  resetUserPassword
);

/** Deactivation bumps token_version and refuses self-deactivation (400). */
router.patch(
  '/:id/status',
  ...checkPermission('users', 'canUpdate'),
  ...resolveScope,
  validateBody(userStatusSchema),
  setUserStatus
);

export default router;
