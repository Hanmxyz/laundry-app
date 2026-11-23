/**
 * HTTP layer for GET /api/branches — the "profile list" (central office) and a
 * branch user's own single branch.
 */
import { Request, Response, NextFunction } from 'express';
import { ListBranchesUsecase } from '../../domain/branches/usecase';
import { branchRepository } from '../../data/db/branchRepository';
import { BRANCH_FILTER_FIELDS } from '../../domain/branches/entity';
import {
  getPaginationMeta,
  parsePagination,
  PaginationQuery,
} from '../../utils/pagination';
import { paginatedResponse } from '../../utils/response';

const listBranchesUsecase = new ListBranchesUsecase(branchRepository);

export const listBranches = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // Explicit filter whitelist: only these query keys become exact-match
    // filters. Everything else (notably `branchId`, which `resolveScope` has
    // already consumed and validated) is ignored rather than guessed at.
    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'name'],
      'id',
      'asc',
      [...BRANCH_FILTER_FIELDS]
    );

    // The scope resolved by `resolveScope` travels as `req.baseWhere` — the
    // repository, not this handler, decides how it maps onto this table.
    const { items, total } = await listBranchesUsecase.execute(params, req.baseWhere ?? {});

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};
