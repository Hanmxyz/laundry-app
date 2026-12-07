/**
 * HTTP layer for /api/shift-closures (Android: TutupKasir).
 */
import { Request, Response, NextFunction } from 'express';
import { shiftClosureRepository } from '../../data/db/shiftClosureRepository';
import { shiftRecapRepository } from '../../data/db/shiftRecapRepository';
import {
  AutoCloseShiftUsecase,
  CreateShiftClosureUsecase,
  GetShiftClosureUsecase,
  ListShiftClosuresUsecase,
  SettleShiftClosureUsecase,
} from '../../domain/shiftClosures/usecase';
import type {
  AutoShiftClosurePayload,
  CreateShiftClosurePayload,
  SettleShiftClosurePayload,
} from '../../domain/shiftClosures/validation';
import { shiftTemplateRepository } from '../../data/db/shiftTemplateRepository';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listUsecase = new ListShiftClosuresUsecase(shiftClosureRepository);
const getUsecase = new GetShiftClosureUsecase(shiftClosureRepository);
const createUsecase = new CreateShiftClosureUsecase(
  shiftClosureRepository,
  shiftRecapRepository,
  shiftTemplateRepository
);
const autoCloseUsecase = new AutoCloseShiftUsecase(
  shiftClosureRepository,
  shiftRecapRepository,
  shiftTemplateRepository
);
// No recap repository: settling never recomputes the snapshot — it fills the
// drawer count of the row that was already frozen.
const settleUsecase = new SettleShiftClosureUsecase(shiftClosureRepository, shiftTemplateRepository);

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

/** GET /api/shift-closures — scoped, paginated. `?from=` / `?to=` narrow by business date. */
export const listShiftClosures = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(req.query as PaginationQuery, [], 'id', 'desc', ['from', 'to']);
    const { items, total } = await listUsecase.execute(params, req.baseWhere ?? {});
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (error) {
    next(error);
  }
};

/** GET /api/shift-closures/:id — detail; 404 outside scope. */
export const getShiftClosure = async (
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

/** POST /api/shift-closures — close the shift: recompute the recap, freeze it. */
export const createShiftClosure = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createUsecase.execute(
      req.body as CreateShiftClosurePayload,
      writeScope(req),
      actorId(req)
    );
    return void createdResponse(res, row);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/shift-closures/auto — the last staff member clocks the shift end.
 *
 * Guards (both 409): the shift window must have ENDED on the Jakarta clock,
 * and no PENDING void request may block any order of that (branch, date,
 * shift). The closure record is identical to the manual one (recomputed
 * recap, snapshot, closedBy = the caller, no physical cash); the UNIQUE
 * (branch, date, shift) index is the idempotency anchor — a second close
 * (manual or auto, in either order) is a 409.
 */
export const autoCloseShift = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await autoCloseUsecase.execute(
      req.body as AutoShiftClosurePayload,
      writeScope(req),
      actorId(req)
    );
    return void createdResponse(res, row);
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/shift-closures/:id/settle — count the drawer of a shift that was
 * auto-closed at logout.
 *
 * Fills `physicalCash`/`variance`/`settledAt`/`late`/`settledBy` on the
 * EXISTING row (never a second one), so a shift that auto-closed unsettled can
 * finally leave CLOSED_UNSETTLED. 200, not 201: nothing is created. 404 for an
 * id outside the caller's branch, 409 when the row is already settled.
 */
export const settleShiftClosure = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await settleUsecase.execute(
      parseIdParam(req.params.id),
      req.body as SettleShiftClosurePayload,
      writeScope(req),
      actorId(req)
    );
    return void successResponse(res, row);
  } catch (error) {
    next(error);
  }
};
