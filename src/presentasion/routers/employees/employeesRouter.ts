import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createEmployeeSchema,
  employeeStatusSchema,
  updateEmployeeSchema,
} from '../../../domain/employees/validation';
import {
  createEmployee,
  getEmployee,
  listEmployees,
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

/** GET /api/employees — scoped list. INACTIVE rows only with `?status=INACTIVE`. */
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

/** The ONLY retirement path: there is no DELETE route in this family. */
router.patch(
  '/:id/status',
  ...checkPermission('employees', 'canUpdate'),
  ...resolveScope,
  validateBody(employeeStatusSchema),
  setEmployeeStatus
);

export default router;
