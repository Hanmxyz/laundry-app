/**
 * HTTP layer for /api/services/prices (Android: HargaOutlet).
 *
 * Thin handlers: parse, call one usecase, return the envelope. Authorization
 * lives in the router. TENANCY: the branch ALWAYS comes from the session
 * (`writeScope(req)`), never from the payload — an override is a per-branch
 * number, and a payload-supplied branch would let one branch price another.
 */
import { Request, Response, NextFunction } from 'express';
import {
  ListBranchPricesUsecase,
  ListResolvedPricesUsecase,
  SetBranchPriceStatusUsecase,
  UpsertBranchPriceUsecase,
} from '../../domain/branchPrices/usecase';
import { branchPriceRepository } from '../../data/db/branchPriceRepository';
import { servicesRepository } from '../../data/db/servicesRepository';
import type {
  BranchPriceStatusPayload,
  UpsertBranchPricePayload,
} from '../../domain/branchPrices/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { parseIdParam } from '../../utils/params';
import { successResponse } from '../../utils/response';

const listBranchPricesUsecase = new ListBranchPricesUsecase(branchPriceRepository);
const listResolvedPricesUsecase = new ListResolvedPricesUsecase(branchPriceRepository);
const upsertBranchPriceUsecase = new UpsertBranchPriceUsecase(branchPriceRepository, servicesRepository);
const setBranchPriceStatusUsecase = new SetBranchPriceStatusUsecase(branchPriceRepository, servicesRepository);

/** The branch a request applies to, taken from the SESSION only. */
function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

/**
 * GET /api/services/prices — this branch's override rows. A branch is REQUIRED
 * (an override without a branch is a number that describes nothing), so an
 * ALL-scoped caller must select one with X-Branch-Id.
 */
export const listBranchPrices = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const result = await listBranchPricesUsecase.execute(writeScope(req));
    return void successResponse(res, result.items, 'Branch prices fetched');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/services/prices/resolved — the kasir screen's ONE-CALL price list:
 * `price = override ?? base` for every ACTIVE service.
 *
 * `?includeInactive=true` (or `1`) widens it to retired services, each flagged
 * `isActive: false`. Harga Outlet needs that: an override set before the
 * service was retired still sits in `branch_service_prices`, and a list that
 * hides it makes the branch unable to see a number it is still on file for.
 * Anything else in the query string is ignored — a typo must not silently
 * widen a kasir's sell list, so only an explicit true/1 opts in.
 */
export const listResolvedPrices = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const flag = String(req.query.includeInactive ?? '').toLowerCase();
    const items = await listResolvedPricesUsecase.execute(writeScope(req), {
      includeInactive: flag === 'true' || flag === '1',
    });
    return void successResponse(res, items, 'Resolved prices fetched');
  } catch (err) {
    next(err);
  }
};

/** PUT /api/services/prices — upsert this branch's override for one service. */
export const upsertBranchPrice = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await upsertBranchPriceUsecase.execute(
      req.body as UpsertBranchPricePayload,
      writeScope(req),
      req.user?.id ?? null
    );
    return void successResponse(res, row, 'Branch price saved');
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/services/prices/:serviceId/status — switch ONE service on or off
 * for this branch only.
 *
 * This is not a retirement: `services.is_active` is untouched, so the other
 * branches keep selling the service. The response is the RESOLVED row, because
 * the effective answer is the AND of the central flag and the branch flag, and
 * the client should render what the server will enforce rather than what it
 * just asked for.
 */
export const setBranchPriceStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const serviceId = parseIdParam(req.params.serviceId, 'serviceId');
    const row = await setBranchPriceStatusUsecase.execute(
      serviceId,
      req.body as BranchPriceStatusPayload,
      writeScope(req),
      req.user?.id ?? null
    );
    return void successResponse(res, row, 'Branch service availability updated');
  } catch (err) {
    next(err);
  }
};
