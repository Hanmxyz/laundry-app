/**
 * HTTP layer for /api/branch-stocks.
 *
 * Thin handlers: validate params, call one usecase, return the envelope.
 * Authorization lives in the router.
 *
 * TENANCY: reads hand `req.baseWhere` (session-derived) to the usecase; the
 * write hands `writeScope(req)` — again the session, never the payload. A
 * handler never builds a `branchId` filter and never reads `branchId` from
 * `req.query` or `req.body`.
 */
import { Request, Response, NextFunction } from 'express';
import {
  ListBranchStocksUsecase,
  ListStockMovementsUsecase,
  SetBranchStockUsecase,
} from '../../domain/branchStock/usecase';
import { branchStockRepository } from '../../data/db/branchStockRepository';
import type { SetBranchStockPayload } from '../../domain/branchStock/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { paginatedResponse, successResponse } from '../../utils/response';

const listBranchStocksUsecase = new ListBranchStocksUsecase(branchStockRepository);
const setBranchStockUsecase = new SetBranchStockUsecase(branchStockRepository);
const listStockMovementsUsecase = new ListStockMovementsUsecase(branchStockRepository);

/** The branch a WRITE may target, taken from the SESSION only. */
function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

/**
 * GET /api/branch-stocks
 *
 * Returns EVERY active product for the selected branch — never only the counted
 * ones. A product nobody has counted yet arrives as `quantity: 0,
 * hasCount: false` so the client can prompt for a first count instead of
 * pretending the shelf is empty.
 */
export const listBranchStocks = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const items = await listBranchStocksUsecase.execute(req.baseWhere ?? {});
    return void successResponse(res, items, 'Branch stock fetched');
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/branch-stocks/:productId
 *
 * `quantity` is the ABSOLUTE count on the shelf, not a delta. The service
 * derives the delta itself and appends a movement row, so the client never has
 * to compute one (and can never get it wrong).
 */
export const setBranchStock = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const productId = parseIdParam(req.params.productId, 'product id');
    const result = await setBranchStockUsecase.execute(
      productId,
      req.body as SetBranchStockPayload,
      writeScope(req),
      req.user?.id ?? null
    );

    const message = result.changed
      ? `Stock recorded: ${result.stock.name} now ${result.stock.quantity} ${result.stock.unit}`
      : `Stock unchanged: ${result.stock.name} already ${result.stock.quantity} ${result.stock.unit}`;

    return void successResponse(res, result, message);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/branch-stocks/movements
 *
 * Append-only history, newest first. `?productId=` narrows to one product.
 *
 * IMPORTANT: this route is registered BEFORE the parameterised `/:productId`
 * route in the router, otherwise Express would match "movements" as a product id
 * and the handler would 400 on a non-numeric param.
 */
export const listStockMovements = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(req.query as PaginationQuery, ['note'], 'id', 'desc');

    // Read the product filter explicitly: `productId` is NOT in the filter
    // whitelist because the repository maps it onto the same column it uses for
    // tenancy-adjacent filtering, and a string "abc" must not reach Prisma.
    const rawProductId = req.query.productId;
    let productId: number | undefined;
    if (rawProductId !== undefined && rawProductId !== '') {
      productId = parseIdParam(String(rawProductId), 'product id');
    }

    const { items, total } = await listStockMovementsUsecase.execute(
      params,
      req.baseWhere ?? {},
      productId
    );

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};
