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
  UpsertBranchPriceUsecase,
} from '../../domain/branchPrices/usecase';
import { branchPriceRepository } from '../../data/db/branchPriceRepository';
import { servicesRepository } from '../../data/db/servicesRepository';
import type { UpsertBranchPricePayload } from '../../domain/branchPrices/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { parseIdParam } from '../../utils/params';
import { successResponse } from '../../utils/response';

const listBranchPricesUsecase = new ListBranchPricesUsecase(branchPriceRepository);
const listResolvedPricesUsecase = new ListResolvedPricesUsecase(branchPriceRepository);
const upsertBranchPriceUsecase = new UpsertBranchPriceUsecase(branchPriceRepository, servicesRepository);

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
 * every ACTIVE service with `price = override ?? base`.
 */
export const listResolvedPrices = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const items = await listResolvedPricesUsecase.execute(writeScope(req));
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
