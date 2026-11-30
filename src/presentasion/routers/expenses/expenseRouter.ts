import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { createExpenseSchema, expenseStatusSchema } from '../../../domain/expenses/validation';
import { createExpense, getExpense, listExpenses, setExpenseStatus } from '../../http/expenseHandler';

const router = Router();

/**
 * Expenses are TENANT-SCOPED: money out of ONE branch, so there is NO
 * `superAdminOnly`. The central office reads the same rows by selecting a
 * branch with `X-Branch-Id`.
 *
 * There is NO PUT and NO DELETE: a line is voided by
 * PATCH /:id/status { status: 'INACTIVE' } and stays on the books.
 */

/** GET /api/expenses — scoped, paginated. `?from=`, `?to=`, `?category=`, `?status=`. */
router.get('/', ...checkPermission('expenses', 'canRead'), ...resolveScope, listExpenses);

/** GET /api/expenses/:id — outside the caller's scope this is a 404, not a 403. */
router.get('/:id', ...checkPermission('expenses', 'canRead'), ...resolveScope, getExpense);

router.post(
  '/',
  ...checkPermission('expenses', 'canCreate'),
  ...resolveScope,
  validateBody(createExpenseSchema),
  createExpense
);

/** The ONLY mutation path: soft delete / re-activate. */
router.patch(
  '/:id/status',
  ...checkPermission('expenses', 'canUpdate'),
  ...resolveScope,
  validateBody(expenseStatusSchema),
  setExpenseStatus
);

export default router;
