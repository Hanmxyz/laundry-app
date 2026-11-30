/**
 * HTTP layer for /api/void-requests and POST /api/orders/:id/void-requests.
 *
 * Thin handlers: parse, call one usecase, return the envelope. Authorization
 * lives in the router; tenancy comes from `req.baseWhere` (reads) or
 * `writeScope(req)` (writes) — never from the payload.
 */
import { Request, Response, NextFunction } from 'express';
import { voidRequestRepository } from '../../data/db/voidRequestRepository';
import {
  CreateVoidRequestUsecase,
  DecideVoidRequestUsecase,
  GetVoidRequestUsecase,
  ListVoidRequestsUsecase,
} from '../../domain/voidRequests/usecase';
import type {
  CreateVoidRequestPayload,
  DecideVoidRequestPayload,
} from '../../domain/voidRequests/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listUsecase = new ListVoidRequestsUsecase(voidRequestRepository);
const getUsecase = new GetVoidRequestUsecase(voidRequestRepository);
const createUsecase = new CreateVoidRequestUsecase(voidRequestRepository);
const decideUsecase = new DecideVoidRequestUsecase(voidRequestRepository);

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

/** GET /api/void-requests — scoped list, `?status=PENDING|APPROVED|REJECTED`. */
export const listVoidRequests = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(req.query as PaginationQuery, [], 'id', 'desc', ['status']);
    const { items, total } = await listUsecase.execute(params, req.baseWhere ?? {});
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (error) {
    next(error);
  }
};

/** GET /api/void-requests/:id — detail; 404 outside scope. */
export const getVoidRequest = async (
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

/** POST /api/orders/:id/void-requests — the cashier asks to void a nota. */
export const createVoidRequest = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createUsecase.execute(
      parseIdParam(req.params.id),
      req.body as CreateVoidRequestPayload,
      writeScope(req),
      actorId(req)
    );
    return void createdResponse(res, row);
  } catch (error) {
    next(error);
  }
};

/** POST /api/void-requests/:id/decide — approve or reject (never the requester). */
export const decideVoidRequest = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await decideUsecase.execute(
      parseIdParam(req.params.id),
      req.body as DecideVoidRequestPayload,
      writeScope(req),
      actorId(req)
    );
    return void successResponse(res, row);
  } catch (error) {
    next(error);
  }
};
