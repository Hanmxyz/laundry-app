/**
 * HTTP layer for /api/shift-templates.
 *
 * Thin handlers: validate `:id`, call one usecase, return the envelope.
 * Authorization lives in the router; tenancy comes from `req.baseWhere` (reads)
 * or `writeScope(req)` (writes) — never from the payload or the query string.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreateShiftTemplateUsecase,
  GetShiftTemplateUsecase,
  ListShiftTemplatesUsecase,
  SetShiftTemplateStatusUsecase,
  UpdateShiftTemplateUsecase,
} from '../../domain/shiftTemplates/usecase';
import { shiftTemplateRepository } from '../../data/db/shiftTemplateRepository';
import type {
  CreateShiftTemplatePayload,
  ShiftTemplateStatusPayload,
  UpdateShiftTemplatePayload,
} from '../../domain/shiftTemplates/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listUsecase = new ListShiftTemplatesUsecase(shiftTemplateRepository);
const getUsecase = new GetShiftTemplateUsecase(shiftTemplateRepository);
const createUsecase = new CreateShiftTemplateUsecase(shiftTemplateRepository);
const updateUsecase = new UpdateShiftTemplateUsecase(shiftTemplateRepository);
const setStatusUsecase = new SetShiftTemplateStatusUsecase(shiftTemplateRepository);

/** The branch a WRITE may target, taken from the SESSION only. */
function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

export const listShiftTemplates = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // `branchId` is intentionally NOT a filter: it is the tenant selector and
    // comes from `resolveScope`, never from the query string. The whitelist
    // enforces that — without it every non-reserved query param became an
    // exact-match filter, so `?branchId=` overrode the injected scope and
    // `?isActive=false` handed Prisma the STRING "false" for a boolean column
    // (a 400 from Prisma, not a filtered list).
    const params = parsePagination(
      req.query as PaginationQuery,
      ['name'],
      'startTime',
      'asc',
      ['isActive']
    );

    // Prisma needs a real boolean. Coerce the two accepted spellings and DROP
    // anything else, so a typo widens nothing instead of erroring.
    if (params.filters?.isActive !== undefined) {
      const raw = String(params.filters.isActive).toLowerCase();
      if (raw === 'true' || raw === '1') params.filters.isActive = true;
      else if (raw === 'false' || raw === '0') params.filters.isActive = false;
      else delete params.filters.isActive;
    }

    const { items, total } = await listUsecase.execute(params, req.baseWhere ?? {});
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

export const getShiftTemplate = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'shift template id');
    const row = await getUsecase.execute(id, req.baseWhere ?? {});
    return void successResponse(res, row, 'Shift template fetched');
  } catch (err) {
    next(err);
  }
};

export const createShiftTemplate = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createUsecase.execute(req.body as CreateShiftTemplatePayload, writeScope(req));
    return void createdResponse(res, row, 'Shift template created');
  } catch (err) {
    next(err);
  }
};

export const updateShiftTemplate = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'shift template id');
    const row = await updateUsecase.execute(id, req.body as UpdateShiftTemplatePayload, writeScope(req));
    return void successResponse(res, row, 'Shift template updated');
  } catch (err) {
    next(err);
  }
};

export const setShiftTemplateStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'shift template id');
    const { isActive } = req.body as ShiftTemplateStatusPayload;
    const row = await setStatusUsecase.execute(id, isActive, writeScope(req));
    return void successResponse(res, row, `Shift template is now ${row.isActive ? 'ACTIVE' : 'INACTIVE'}`);
  } catch (err) {
    next(err);
  }
};
