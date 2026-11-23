/**
 * HTTP layer for GET /api/users — the tenant-isolation canary.
 *
 * The projection carries no `password` and no `refresh_token` (see
 * USER_LIST_SELECT), and the rows are scoped at the repository base layer.
 */
import { Request, Response, NextFunction } from 'express';
import { ListUsersUsecase } from '../../domain/users/usecase';
import { userRepository } from '../../data/db/userRepository';
import { USER_FILTER_FIELDS } from '../../domain/users/entity';
import {
  getPaginationMeta,
  parsePagination,
  PaginationQuery,
} from '../../utils/pagination';
import { paginatedResponse } from '../../utils/response';

const listUsersUsecase = new ListUsersUsecase(userRepository);

export const listUsers = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // `branchId` is intentionally NOT whitelisted: it is the tenant selector and
    // is resolved from the session by `resolveScope`. Whitelisting it would let a
    // BRANCH-scoped user override its own scope with `?branchId=<other branch>`.
    const params = parsePagination(
      req.query as PaginationQuery,
      ['name', 'email'],
      'id',
      'asc',
      [...USER_FILTER_FIELDS]
    );

    const { items, total } = await listUsersUsecase.execute(params, req.baseWhere ?? {});

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};
