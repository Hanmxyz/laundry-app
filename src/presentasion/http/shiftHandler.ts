/**
 * HTTP layer for /api/shifts.
 *
 * Thin handlers: validate params, call one usecase, return the envelope.
 * Authorization lives in the router; tenancy comes from `req.baseWhere` (reads)
 * or `writeScope(req)` (writes) — never from the payload or the query string.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CloseShiftUsecase,
  GetCurrentShiftUsecase,
  GetShiftUsecase,
  ListShiftsUsecase,
  OpenShiftUsecase,
  SetOpnameLineUsecase,
} from '../../domain/shifts/usecase';
import { shiftRepository } from '../../data/db/shiftRepository';
import type {
  CloseShiftPayload,
  OpenShiftPayload,
  OpnameLinePayload,
} from '../../domain/shifts/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listShiftsUsecase = new ListShiftsUsecase(shiftRepository);
const getShiftUsecase = new GetShiftUsecase(shiftRepository);
const getCurrentShiftUsecase = new GetCurrentShiftUsecase(shiftRepository);
const openShiftUsecase = new OpenShiftUsecase(shiftRepository);
const setOpnameLineUsecase = new SetOpnameLineUsecase(shiftRepository);
const closeShiftUsecase = new CloseShiftUsecase(shiftRepository);

function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

/** GET /api/shifts — scoped list. `?status=OPEN|CLOSED`, `?businessDate=YYYY-MM-DD`. */
export const listShifts = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(
      req.query as PaginationQuery,
      ['openingNote', 'closingNote'],
      'id',
      'desc',
      ['status', 'businessDate']
    );

    const { items, total } = await listShiftsUsecase.execute(params, req.baseWhere ?? {});
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/shifts/current — the branch's OPEN shift.
 *
 * Returns `data: null` with 200 when none is open. That is not an error: a branch
 * before its first shift of the day is in a perfectly valid state, and a 404 would
 * push the client into an error path for an ordinary situation.
 *
 * Declared BEFORE `/:id` — otherwise Express matches "current" as an id.
 */
export const getCurrentShift = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const shift = await getCurrentShiftUsecase.execute(req.baseWhere ?? {});
    return void successResponse(
      res,
      shift,
      shift ? `Shift #${shift.shiftNo} is open` : 'No shift is open in this branch'
    );
  } catch (err) {
    next(err);
  }
};

/** GET /api/shifts/:id — detail with opname lines. 404 outside the caller's scope. */
export const getShift = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'shift id');
    const shift = await getShiftUsecase.execute(id, req.baseWhere ?? {});
    return void successResponse(res, shift, 'Shift fetched');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/shifts/open — start a shift and snapshot the shelf.
 *
 * The body carries only the cash float. `openingQty` per product is read from
 * `branch_stocks` inside the transaction, so the starting point is a fact.
 */
export const openShift = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const shift = await openShiftUsecase.execute(
      req.body as OpenShiftPayload,
      writeScope(req),
      req.user?.id ?? null
    );
    return void createdResponse(res, shift, `Shift #${shift.shiftNo} opened`);
  } catch (err) {
    next(err);
  }
};

/** PUT /api/shifts/:id/opname/:productId — record one counted quantity. */
export const setOpnameLine = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const shiftId = parseIdParam(req.params.id, 'shift id');
    const productId = parseIdParam(req.params.productId, 'product id');
    const { closingQty } = req.body as OpnameLinePayload;

    const line = await setOpnameLineUsecase.execute(shiftId, productId, closingQty, writeScope(req));
    return void successResponse(res, line, `${line.productName} counted at ${line.closingQty}`);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/shifts/:id/close — derive every line, adjust the shelf, seal the cash.
 *
 * The response reports `assumedUnchanged` out loud: lines nobody counted were
 * finalised at the live shelf with a zero difference, and an operator should see
 * that rather than infer a perfect count from silence.
 */
export const closeShift = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'shift id');
    const result = await closeShiftUsecase.execute(
      id,
      req.body as CloseShiftPayload,
      writeScope(req),
      req.user?.id ?? null
    );

    const shifted = result.adjustments.length;
    const message =
      `Shift #${result.shift.shiftNo} closed. ${shifted} product(s) adjusted` +
      (result.assumedUnchanged > 0
        ? `, ${result.assumedUnchanged} line(s) assumed unchanged (never counted)`
        : '');

    return void successResponse(res, result, message);
  } catch (err) {
    next(err);
  }
};
