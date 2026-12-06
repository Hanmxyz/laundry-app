/**
 * HTTP layer for /api/expenses (Android: Pengeluaran).
 */
import { Request, Response, NextFunction } from 'express';
import { expenseRepository } from '../../data/db/expenseRepository';
import {
  CreateExpenseUsecase,
  GetExpenseUsecase,
  ListExpensesUsecase,
  SetExpenseStatusUsecase,
} from '../../domain/expenses/usecase';
import type { CreateExpensePayload, ExpenseStatusPayload } from '../../domain/expenses/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listUsecase = new ListExpensesUsecase(expenseRepository);
const getUsecase = new GetExpenseUsecase(expenseRepository);
const createUsecase = new CreateExpenseUsecase(expenseRepository);
const setStatusUsecase = new SetExpenseStatusUsecase(expenseRepository);

function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

function actorId(req: Request): number | null {
  return req.user?.id ?? null;
}

/**
 * GET /api/expenses — scoped, paginated.
 * `?from=`, `?to=`, `?category=`, `?status=`, `?kind=OPERATIONAL|RESTOCK`.
 */
export const listExpenses = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(
      req.query as PaginationQuery,
      ['category', 'note'],
      'id',
      'desc',
      ['from', 'to', 'category', 'status', 'kind']
    );
    const { items, total } = await listUsecase.execute(params, req.baseWhere ?? {});
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (error) {
    next(error);
  }
};

/** GET /api/expenses/:id — detail; 404 outside scope. */
export const getExpense = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await getUsecase.execute(parseIdParam(req.params.id), req.baseWhere ?? {});
    return void successResponse(res, row);
  } catch (error) {
    next(error);
  }
};

/** POST /api/expenses — record money out of the branch. */
export const createExpense = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createUsecase.execute(
      req.body as CreateExpensePayload,
      writeScope(req),
      actorId(req)
    );
    return void createdResponse(res, row);
  } catch (error) {
    next(error);
  }
};

/** PATCH /api/expenses/:id/status — INACTIVE voids the line; no DELETE exists. */
export const setExpenseStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await setStatusUsecase.execute(
      parseIdParam(req.params.id),
      req.body as ExpenseStatusPayload,
      writeScope(req),
      actorId(req)
    );
    return void successResponse(res, row);
  } catch (error) {
    next(error);
  }
};
