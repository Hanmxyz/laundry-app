import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createEmployeeSchema,
  employeeStatusSchema,
  resetEmployeePasswordSchema,
  updateEmployeeSchema,
} from '../../../domain/employees/validation';
import {
  createEmployee,
  deleteEmployee,
  getEmployee,
  listEmployees,
  resetEmployeePassword,
  setEmployeeStatus,
  updateEmployee,
} from '../../http/employeeHandler';

const router = Router();

/**
 * Employees are TENANT-SCOPED: they belong to one branch, so there is NO
 * `superAdminOnly` here (unlike the global service catalogue). A branch
 * administrator must be able to manage its own employees; the central office
 * reaches the same routes by selecting a branch with `X-Branch-Id`.
 *
 * `resolveScope` runs on every route: it resolves the tenant selector from the
 * SESSION (never from the query string or body) and rejects a BRANCH-scoped
 * account that has no branch.
 */

/**
 * GET /api/employees — scoped list, EVERY status.
 *
 * Active and retired employees both come back, pinned to the caller's branch.
 * A person leaves by a status flip (DELETE refuses once the login has history),
 * so hiding INACTIVE rows would drop staff who were never removed. `?status=`
 * narrows to one value when a screen wants the live subset only.
 */
router.get('/', ...checkPermission('employees', 'canRead'), ...resolveScope, listEmployees);

/** GET /api/employees/:id — outside the caller's scope this is a 404, not a 403. */
router.get('/:id', ...checkPermission('employees', 'canRead'), ...resolveScope, getEmployee);

router.post(
  '/',
  ...checkPermission('employees', 'canCreate'),
  ...resolveScope,
  validateBody(createEmployeeSchema),
  createEmployee
);

router.put(
  '/:id',
  ...checkPermission('employees', 'canUpdate'),
  ...resolveScope,
  validateBody(updateEmployeeSchema),
  updateEmployee
);

router.patch(
  '/:id/status',
  ...checkPermission('employees', 'canUpdate'),
  ...resolveScope,
  validateBody(employeeStatusSchema),
  setEmployeeStatus
);

/**
 * Password reset for the employee's LOGIN, addressed by employee id.
 *
 * `canUpdate` on `employees` is the right grant: whoever may edit the payroll
 * row already controls this person's employment. The super-role guard lives in
 * the shared `ResetPasswordUsecase`, so this route cannot reset a central-office
 * account from a branch session.
 */
router.put(
  '/:id/password',
  ...checkPermission('employees', 'canUpdate'),
  ...resolveScope,
  validateBody(resetEmployeePasswordSchema),
  resetEmployeePassword
);

/**
 * Delete a person who never worked here.
 *
 * Guarded by `canDelete`, which ADMIN_CABANG holds for `employees` only (see the
 * RBAC matrix). The usecase answers 409 — not 500 — when the login has any
 * history, because the correct action then is a status flip, not a delete.
 */
router.delete(
  '/:id',
  ...checkPermission('employees', 'canDelete'),
  ...resolveScope,
  deleteEmployee
);

export default router;
