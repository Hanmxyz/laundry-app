import { NextFunction, Request, RequestHandler, Router } from 'express';
import { prisma } from '../../../config/database';
import { ForbiddenError, UnauthorizedError } from '../../../config/errors';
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
 *
 * RESTOCK lines move the shelf, so they carry a SECOND grant on top of
 * `expenses`: `branchExpenses`, held by the branch owner (ADMIN_CABANG) only.
 * A cashier holds `expenses canCreate` and must not be able to add stock by
 * filing an expense, which is exactly what the extra guards below enforce.
 */

/**
 * Resolve one grant flag for the caller, exactly the way `checkPermission` does:
 * `roles.is_super` bypasses the lookup, a user with no role fails closed, and
 * the grant lives on the ROLE in `role_menu_grants`.
 *
 * There is no exported helper in `middleware/permission.ts` to reuse — the guard
 * inlines this same `findUnique` — so the query is duplicated here verbatim
 * rather than inventing a second source of truth for what a grant means.
 */
async function hasGrant(req: Request, action: 'canCreate' | 'canUpdate'): Promise<boolean> {
  if (!req.user) return false;
  if (req.user.isSuper) return true;
  if (!req.user.roleId) return false;

  const grant = await prisma.roleMenuGrant.findUnique({
    where: { roleId_menu: { roleId: req.user.roleId, menu: 'branchExpenses' } },
    select: { canCreate: true, canRead: true, canUpdate: true, canDelete: true },
  });

  return grant?.[action] === true;
}

/**
 * POST /api/expenses — a RESTOCK body needs `branchExpenses canCreate`.
 *
 * Runs AFTER `validateBody` because the kind only exists on the parsed body; an
 * absent kind is OPERATIONAL and skips the extra lookup entirely, so the
 * pre-existing path costs nothing.
 */
const requireRestockCreateGrant: RequestHandler = async (
  req: Request,
  _res,
  next: NextFunction
): Promise<void> => {
  try {
    if (!req.user) return next(new UnauthorizedError());

    const kind = String((req.body as { kind?: unknown } | undefined)?.kind ?? 'OPERATIONAL');
    if (kind !== 'RESTOCK') return next();

    if (!(await hasGrant(req, 'canCreate'))) {
      return next(
        new ForbiddenError(
          'A restock expense moves branch stock, so it needs canCreate access on menu "branchExpenses". ' +
            'Record an operational expense instead if no stock was received.'
        )
      );
    }

    next();
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/expenses/:id/status — only a RESTOCK row needs the extra grant.
 *
 * The kind is not in the body, so it is read from the stored row by primary key
 * (one indexed read). A non-RESTOCK row, an unknown id, or an unparseable id
 * skips the check entirely: existing `expenses canUpdate` callers keep working
 * and the handler still produces the usual 404/400.
 */
const requireRestockUpdateGrant: RequestHandler = async (
  req: Request,
  _res,
  next: NextFunction
): Promise<void> => {
  try {
    if (!req.user) return next(new UnauthorizedError());

    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return next();

    const row = await prisma.expense.findUnique({
      where: { id },
      select: { expenseKind: true },
    });
    if (!row || row.expenseKind !== 'RESTOCK') return next();

    if (!(await hasGrant(req, 'canUpdate'))) {
      return next(
        new ForbiddenError(
          'Voiding or re-activating a restock expense moves branch stock, so it needs canUpdate ' +
            'access on menu "branchExpenses".'
        )
      );
    }

    next();
  } catch (err) {
    next(err);
  }
};

/** GET /api/expenses — scoped, paginated. `?from=`, `?to=`, `?category=`, `?status=`, `?kind=`. */
router.get('/', ...checkPermission('expenses', 'canRead'), ...resolveScope, listExpenses);

/** GET /api/expenses/:id — outside the caller's scope this is a 404, not a 403. */
router.get('/:id', ...checkPermission('expenses', 'canRead'), ...resolveScope, getExpense);

router.post(
  '/',
  ...checkPermission('expenses', 'canCreate'),
  ...resolveScope,
  validateBody(createExpenseSchema),
  requireRestockCreateGrant,
  createExpense
);

/** The ONLY mutation path: soft delete / re-activate. */
router.patch(
  '/:id/status',
  ...checkPermission('expenses', 'canUpdate'),
  ...resolveScope,
  validateBody(expenseStatusSchema),
  requireRestockUpdateGrant,
  setExpenseStatus
);

export default router;
