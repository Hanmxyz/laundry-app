/**
 * HTTP layer for /api/services.
 *
 * Thin handlers: validate `:id`, call one usecase, return the envelope.
 * Authorization lives in the router. No `resolveScope` — the service catalogue
 * is global-readable; a BRANCH-scoped caller's visibility (GLOBAL + own rows)
 * is derived in `serviceWriteScope`/`serviceBranchVisibility` below straight
 * from `req.user`, which `checkPermission` has already authenticated.
 */
import { Request, Response, NextFunction } from 'express';
import {
  ArchiveServiceUsecase,
  CreateServiceUsecase,
  ListServicesUsecase,
  ServiceWriteScope,
  SetServiceStatusUsecase,
  UpdateServiceUsecase,
} from '../../domain/services/usecase';
import { servicesRepository } from '../../data/db/servicesRepository';
import { SERVICE_FILTER_FIELDS } from '../../domain/services/entity';
import type {
  CreateServicePayload,
  ServiceStatusPayload,
  UpdateServicePayload,
} from '../../domain/services/validation';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';
import { ForbiddenError } from '../../config/errors';

const listServicesUsecase = new ListServicesUsecase(servicesRepository);
const createServiceUsecase = new CreateServiceUsecase(servicesRepository);
const updateServiceUsecase = new UpdateServiceUsecase(servicesRepository);
const setServiceStatusUsecase = new SetServiceStatusUsecase(servicesRepository);
const archiveServiceUsecase = new ArchiveServiceUsecase(servicesRepository);

/**
 * Who is writing. An ALL-scoped (or super) caller writes the GLOBAL catalogue
 * (branch_id null — exactly the pre-Phase-3C behaviour). A BRANCH-scoped caller
 * is pinned to its own branch; a client-supplied `branchId` body value is
 * IGNORED — it never reaches the usecase.
 */
function serviceWriteScope(req: Request): ServiceWriteScope {
  if (req.user?.scopeType === 'BRANCH') {
    if (req.user.branchId == null) {
      throw new ForbiddenError(
        'This account is branch-scoped but has no branch assigned. An administrator ' +
          'must assign a branch before this account can be used.'
      );
    }
    return { kind: 'BRANCH', branchId: req.user.branchId };
  }
  return { kind: 'GLOBAL' };
}

/** A BRANCH-scoped reader sees GLOBAL rows + its OWN rows only. */
function serviceBranchVisibility(req: Request): number | undefined {
  if (req.user?.scopeType !== 'BRANCH') return undefined;
  if (req.user.branchId == null) {
    throw new ForbiddenError(
      'This account is branch-scoped but has no branch assigned. An administrator ' +
        'must assign a branch before this account can be used.'
    );
  }
  return req.user.branchId;
}

/**
 * `?includeInactive=true` (or `1`) is the ONE way to get active AND retired rows
 * in a single page. It exists because `?isActive=false` is an exact-match filter
 * that returns ONLY retired rows, so an owner's catalogue screen had no way to
 * show the whole catalogue — and a retired service still holding an outlet price
 * simply disappeared. Only an explicit true/1 opts in; a typo must never widen a
 * kasir's sell list.
 *
 * `?includeArchived=true` (or `1`) is the ONLY way to see ARCHIVED rows. They are
 * deleted, not retired, so `includeInactive` never surfaces them; this flag is
 * for an audit/trash screen.
 */
export const listServices = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'name'],
      'code',
      'asc',
      [...SERVICE_FILTER_FIELDS]
    );

    const flag = String(req.query.includeInactive ?? '').toLowerCase();
    const archivedFlag = String(req.query.includeArchived ?? '').toLowerCase();

    const { items, total } = await listServicesUsecase.execute(
      params,
      serviceBranchVisibility(req),
      {
        includeInactive: flag === 'true' || flag === '1',
        includeArchived: archivedFlag === 'true' || archivedFlag === '1',
      }
    );

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

export const createService = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // branchId is NEVER taken from the body: the scope alone decides whether
    // the row is GLOBAL (ALL/super caller) or the caller's OWN branch row.
    // `createdById` stamps the session actor onto any OPENING movement an
    // `initialStock` line writes, so the ledger never has an anonymous author.
    const result = await createServiceUsecase.execute(
      { ...(req.body as CreateServicePayload), createdById: req.user?.id ?? null },
      serviceWriteScope(req)
    );
    return void createdResponse(res, result, 'Service created');
  } catch (err) {
    next(err);
  }
};

export const updateService = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'service id');
    const row = await updateServiceUsecase.execute(
      id,
      req.body as UpdateServicePayload,
      req.user?.id ?? null,
      serviceWriteScope(req)
    );
    return void successResponse(res, row, 'Service updated');
  } catch (err) {
    next(err);
  }
};

export const setServiceStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'service id');
    const { status } = req.body as ServiceStatusPayload;
    const row = await setServiceStatusUsecase.execute(id, status, serviceWriteScope(req));
    return void successResponse(res, row, `Service is now ${status}`);
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/services/:id — soft delete. Returns the archived row plus the
 * usage counts, so the operator can see that its nota lines, price history and
 * stock movements all survived.
 */
export const archiveService = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'service id');
    const result = await archiveServiceUsecase.execute(
      id,
      req.user?.id ?? null,
      serviceWriteScope(req)
    );
    return void successResponse(
      res,
      result,
      'Service archived — it can no longer be sold; its nota history is untouched'
    );
  } catch (err) {
    next(err);
  }
};
