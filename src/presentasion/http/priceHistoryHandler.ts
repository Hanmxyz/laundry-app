/**
 * HTTP layer for /api/price-histories (Android: RiwayatHarga).
 *
 * READ-ONLY. There is no create, no update, no delete route and no usecase for
 * one: history rows are written AUTOMATICALLY by the price paths themselves
 * (the service PUT and the branch override upsert), inside their own
 * transactions. A history row a client could fabricate would be worse than no
 * history.
 *
 * TENANCY: the repository derives it from `req.baseWhere` (the session) — a
 * BRANCH caller sees its own rows plus the NULL-branch (base) rows; an ALL
 * caller sees everything.
 */
import { Request, Response, NextFunction } from 'express';
import { ListPriceHistoriesUsecase } from '../../domain/priceHistories/usecase';
import { priceHistoryRepository } from '../../data/db/priceHistoryRepository';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { paginatedResponse } from '../../utils/response';

const listPriceHistoriesUsecase = new ListPriceHistoriesUsecase(priceHistoryRepository);

/**
 * GET /api/price-histories — append-only price history, newest first.
 * `?serviceId=` narrows to one service (validated as a positive integer so a
 * non-numeric value is a 400, never a Prisma crash).
 */
export const listPriceHistories = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(
      req.query as PaginationQuery,
      [],
      'id',
      'desc',
      ['serviceId']
    );

    const { items, total } = await listPriceHistoriesUsecase.execute(
      params,
      req.baseWhere ?? {}
    );

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};
