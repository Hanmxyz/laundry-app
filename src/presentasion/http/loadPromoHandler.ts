/**
 * HTTP layer for the LOAD promo module (Wave 13, Android: promo load gratis).
 *
 * Thin handlers: parse, call one usecase, return the envelope. Authorization
 * lives in the router — the settings PUT carries `superAdminOnly` ON TOP of
 * `checkPermission('loadPromo', 'canUpdate')`, exactly like loyalty and the
 * promo write side: the promo is a shop-wide policy, so a branch must never be
 * able to hand itself a cheaper nota through an RBAC grant.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CustomerLoadPromoStatusUsecase,
  GetLoadPromoSettingsUsecase,
  UpdateLoadPromoSettingsUsecase,
} from '../../domain/loadPromo/usecase';
import { loadPromoRepository } from '../../data/db/loadPromoRepository';
import type { UpdateLoadPromoSettingsPayload } from '../../domain/loadPromo/validation';
import { NotFoundError } from '../../config/errors';
import { parseIdParam } from '../../utils/params';
import { successResponse } from '../../utils/response';
import { prisma } from '../../config/database';

const getLoadPromoSettingsUsecase = new GetLoadPromoSettingsUsecase(loadPromoRepository);
const updateLoadPromoSettingsUsecase = new UpdateLoadPromoSettingsUsecase(loadPromoRepository);
const customerLoadPromoStatusUsecase = new CustomerLoadPromoStatusUsecase(loadPromoRepository);

/** GET /api/load-promo-settings — the global LOAD promo policy. */
export const getLoadPromoSettings = async (
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const settings = await getLoadPromoSettingsUsecase.execute();
    return void successResponse(res, settings);
  } catch (err) {
    next(err);
  }
};

/** PUT /api/load-promo-settings — central-office only (router enforces it). */
export const updateLoadPromoSettings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const settings = await updateLoadPromoSettingsUsecase.execute(
      req.body as UpdateLoadPromoSettingsPayload,
      req.user?.id ?? null
    );
    return void successResponse(res, settings, 'Load promo settings updated');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/customers/:id/load-promo — the live reward status for one customer.
 *
 * Branch-scoped: the customer must live in the caller's branch, otherwise the
 * answer is a 404 (never a 403 that confirms the id exists in another tenant).
 * `req.effectiveBranchId` comes from `resolveScope`.
 *
 * The probe already reads the row, so it hands `isMember` to the usecase — one
 * query instead of two, and the "members only" rule is decided from the row the
 * branch scope was proven against.
 */
export const getCustomerLoadPromo = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'customer id');
    const branchId = req.effectiveBranchId;
    if (typeof branchId !== 'number') {
      return void next(new NotFoundError('Customer'));
    }

    // Scope check first: a customer outside the branch sees no status at all.
    const customer = await loadPromoCustomerInBranch(id, branchId);
    if (!customer) throw new NotFoundError('Customer');

    const status = await customerLoadPromoStatusUsecase.execute(id, branchId, customer.isMember);
    return void successResponse(res, status);
  } catch (err) {
    next(err);
  }
};

/** Exists probe scoped to the caller's branch — the 404-vs-403 rule. */
async function loadPromoCustomerInBranch(
  id: number,
  branchId: number
): Promise<{ id: number; isMember: boolean } | null> {
  return prisma.customer.findFirst({
    where: { id, branchId },
    select: { id: true, isMember: true },
  });
}
