/**
 * HTTP layer for /api/coin-movements.
 *
 * Thin handlers: validate, call one usecase, return the envelope. Authorization
 * lives in the router. The branch always comes from the SESSION (resolveScope /
 * writeScope) — never from the payload or the query.
 */
import { Request, Response, NextFunction } from 'express';
import {
  GetCoinBalanceUsecase,
  ListCoinMovementsUsecase,
  RecordCoinMovementUsecase,
} from '../../domain/coinMovements/usecase';
import { CoinMovementFilters } from '../../domain/coinMovements/repository';
import { coinMovementRepository } from '../../data/db/coinMovementRepository';
import type { CreateCoinMovementPayload } from '../../domain/coinMovements/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listUsecase = new ListCoinMovementsUsecase(coinMovementRepository);
const recordUsecase = new RecordCoinMovementUsecase(coinMovementRepository);
const balanceUsecase = new GetCoinBalanceUsecase(coinMovementRepository);

function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

/** GET /api/coin-movements?from&to&type — scoped, paginated history. */
export const listCoinMovements = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(req.query as PaginationQuery, ['note'], 'id', 'desc');

    const filters: CoinMovementFilters = {
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
      type: typeof req.query.type === 'string' ? req.query.type : undefined,
    };

    const { items, total } = await listUsecase.execute(params, req.baseWhere ?? {}, filters);
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

/** GET /api/coin-movements/balance — SUM(quantity) for the selected branch. */
export const getCoinBalance = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const view = await balanceUsecase.execute(req.baseWhere ?? {});
    return void successResponse(res, view, 'Coin balance fetched');
  } catch (err) {
    next(err);
  }
};

/** POST /api/coin-movements — record a manual movement (JUAL is refused by the schema). */
export const createCoinMovement = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await recordUsecase.execute(
      req.body as CreateCoinMovementPayload,
      writeScope(req),
      req.user?.id ?? null
    );
    return void createdResponse(res, row, 'Coin movement recorded');
  } catch (err) {
    next(err);
  }
};
