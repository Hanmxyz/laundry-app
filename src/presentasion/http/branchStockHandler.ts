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
  RestockStockUsecase,
  SetBranchStockUsecase,
} from '../../domain/branchStock/usecase';
import { branchStockRepository } from '../../data/db/branchStockRepository';
import type { RestockStockPayload, SetBranchStockPayload } from '../../domain/branchStock/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { paginatedResponse, createdResponse, successResponse } from '../../utils/response';

const listBranchStocksUsecase = new ListBranchStocksUsecase(branchStockRepository);
const setBranchStockUsecase = new SetBranchStockUsecase(branchStockRepository);
const listStockMovementsUsecase = new ListStockMovementsUsecase(branchStockRepository);
const restockStockUsecase = new RestockStockUsecase(branchStockRepository);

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
 * Returns EVERY active stock-tracked service for the selected branch — never
 * only the counted ones. A service nobody has counted yet arrives as
 * `quantity: 0, hasCount: false` so the client can prompt for a first count
 * instead of pretending the shelf is empty.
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
 * PUT /api/branch-stocks/:serviceId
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
    const serviceId = parseIdParam(req.params.serviceId, 'service id');
    const result = await setBranchStockUsecase.execute(
      serviceId,
      req.body as SetBranchStockPayload,
      writeScope(req),
      req.user?.id ?? null
    );

    const message = result.changed
      ? `Stock recorded: ${result.stock.name} now ${result.stock.quantity}`
      : `Stock unchanged: ${result.stock.name} already ${result.stock.quantity}`;

    return void successResponse(res, result, message);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/branch-stocks/restock
 *
 * Stock ARRIVING at the branch. Every line is a positive DELTA and the server
 * does the addition, so the client never sends an absolute count it could only
 * have guessed. Nothing here records money: a paid delivery goes through
 * `POST /api/expenses` with `kind: "RESTOCK"` instead.
 *
 * All lines commit together or none do — the response is never a partial
 * receipt.
 */
export const restockBranchStock = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const result = await restockStockUsecase.execute(
      req.body as RestockStockPayload,
      writeScope(req),
      req.user?.id ?? null
    );

    const message =
      result.totalLines === 1
        ? `Restocked 1 item (+${result.totalQuantity})`
        : `Restocked ${result.totalLines} items (+${result.totalQuantity})`;

    return void createdResponse(res, result, message);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/branch-stocks/movements
 *
 * Append-only history, newest first. `?serviceId=` narrows to one service;
 * `?from=`/`?to=` bound the window as Jakarta days; `?type=` keeps a single
 * reason (PURCHASE, SALE, ADJUSTMENT, ...).
 *
 * IMPORTANT: this route is registered BEFORE the parameterised `/:serviceId`
 * route in the router, otherwise Express would match "movements" as a service id
 * and the handler would 400 on a non-numeric param.
 */
export const listStockMovements = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // `type` is whitelisted as a filter so it is recognised as a legitimate
    // query key, but its value is still read explicitly below and validated
    // against the enum — a whitelist pass-through would let an unknown reason
    // become an empty page instead of a 400.
    const params = parsePagination(req.query as PaginationQuery, ['note'], 'id', 'desc', ['type']);

    // Read the service filter explicitly: `serviceId` is NOT in the filter
    // whitelist because the repository maps it onto the same column it uses for
    // tenancy-adjacent filtering, and a string "abc" must not reach Prisma.
    const rawServiceId = req.query.serviceId;
    let serviceId: number | undefined;
    if (rawServiceId !== undefined && rawServiceId !== '') {
      serviceId = parseIdParam(String(rawServiceId), 'service id');
    }

    const { items, total } = await listStockMovementsUsecase.execute(
      params,
      req.baseWhere ?? {},
      serviceId,
      {
        type: typeof req.query.type === 'string' ? req.query.type : undefined,
        from: typeof req.query.from === 'string' ? req.query.from : undefined,
        to: typeof req.query.to === 'string' ? req.query.to : undefined,
      }
    );

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};
