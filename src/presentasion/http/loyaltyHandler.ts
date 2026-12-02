/**
 * HTTP layer for the loyalty module (Wave 7, Android: nota gratis member).
 *
 * Thin handlers: parse, call one usecase, return the envelope. Authorization
 * lives in the router — the threshold PUT carries `superAdminOnly` ON TOP of
 * `checkPermission('loyalty', 'canUpdate')`, exactly like the promo write
 * side: the punch-card rule is a shop-wide policy, so a branch must never be
 * able to hand itself a faster free nota through an RBAC grant.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CustomerLoyaltyStatusUsecase,
  GetLoyaltySettingsUsecase,
  SetFreeEveryUsecase,
} from '../../domain/loyalty/usecase';
import { loyaltyRepository } from '../../data/db/loyaltyRepository';
import type { SetFreeEveryPayload } from '../../domain/loyalty/validation';
import { NotFoundError } from '../../config/errors';
import { parseIdParam } from '../../utils/params';
import { successResponse } from '../../utils/response';
import { prisma } from '../../config/database';

const getLoyaltySettingsUsecase = new GetLoyaltySettingsUsecase(loyaltyRepository);
const setFreeEveryUsecase = new SetFreeEveryUsecase(loyaltyRepository);
const customerLoyaltyStatusUsecase = new CustomerLoyaltyStatusUsecase(loyaltyRepository);

/** GET /api/loyalty-settings — the global punch-card threshold. */
export const getLoyaltySettings = async (
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const settings = await getLoyaltySettingsUsecase.execute();
    return void successResponse(res, settings);
  } catch (err) {
    next(err);
  }
};

/** PUT /api/loyalty-settings — central-office only (router enforces it). */
export const updateLoyaltySettings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const settings = await setFreeEveryUsecase.execute(
      req.body as SetFreeEveryPayload,
      req.user?.id ?? null
    );
    return void successResponse(res, settings, 'Loyalty settings updated');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/customers/:id/loyalty — the live counter for one customer.
 *
 * Branch-scoped: the customer must live in the caller's branch, otherwise the
 * answer is a 404 (never a 403 that confirms the id exists in another
 * tenant). `req.effectiveBranchId` comes from `resolveScope`.
 */
export const getCustomerLoyalty = async (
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

    // Scope check first: a customer outside the branch sees no counter at all.
    const customer = await loyaltyRepositoryCustomerExistsInBranch(id, branchId);
    if (!customer) throw new NotFoundError('Customer');

    const status = await customerLoyaltyStatusUsecase.execute(id, branchId);
    return void successResponse(res, status);
  } catch (err) {
    next(err);
  }
};

/** Exists probe scoped to the caller's branch — the 404-vs-403 rule. */
async function loyaltyRepositoryCustomerExistsInBranch(
  id: number,
  branchId: number
): Promise<boolean> {
  const row = await prisma.customer.findFirst({
    where: { id, branchId },
    select: { id: true },
  });
  return row !== null;
}
