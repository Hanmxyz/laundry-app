/**
 * HTTP layer for /api/categories.
 *
 * Handlers are thin: validate the `:id` segment, call one usecase, return the
 * standard envelope. Authorization (`checkPermission` + `superAdminOnly`) lives
 * in the router. There is no `resolveScope` anywhere in this family — the table
 * is GLOBAL master data with no branch_id.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreateCategoryUsecase,
  ListCategorysUsecase,
  SetCategoryStatusUsecase,
  UpdateCategoryUsecase,
} from '../../domain/categories/usecase';
import { categoriesRepository } from '../../data/db/categoriesRepository';
import { CATEGORY_FILTER_FIELDS } from '../../domain/categories/entity';
import type {
  CategoryStatusPayload,
  CreateCategoryPayload,
  UpdateCategoryPayload,
} from '../../domain/categories/validation';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listCategorysUsecase = new ListCategorysUsecase(categoriesRepository);
const createCategoryUsecase = new CreateCategoryUsecase(categoriesRepository);
const updateCategoryUsecase = new UpdateCategoryUsecase(categoriesRepository);
const setCategoryStatusUsecase = new SetCategoryStatusUsecase(categoriesRepository);

export const listCategorys = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // Explicit filter whitelist: only these query keys become exact-match
    // filters. Everything else is ignored rather than guessed at.
    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'name'],
      'code',
      'asc',
      [...CATEGORY_FILTER_FIELDS]
    );

    const { items, total } = await listCategorysUsecase.execute(params);

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

export const createCategory = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createCategoryUsecase.execute(req.body as CreateCategoryPayload);
    return void createdResponse(res, row, 'Category created');
  } catch (err) {
    next(err);
  }
};

export const updateCategory = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'category id');
    const row = await updateCategoryUsecase.execute(id, req.body as UpdateCategoryPayload);
    return void successResponse(res, row, 'Category updated');
  } catch (err) {
    next(err);
  }
};

export const setCategoryStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'category id');
    const { status } = req.body as CategoryStatusPayload;
    const row = await setCategoryStatusUsecase.execute(id, status);
    return void successResponse(res, row, `Category is now ${status}`);
  } catch (err) {
    next(err);
  }
};
