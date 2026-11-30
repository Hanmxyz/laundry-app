/**
 * HTTP layer for /api/reports (Android: RekapShift).
 */
import { Request, Response, NextFunction } from 'express';
import { shiftRecapRepository } from '../../data/db/shiftRecapRepository';
import { GetShiftRecapUsecase } from '../../domain/reports/usecase';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { successResponse } from '../../utils/response';

const recapUsecase = new GetShiftRecapUsecase(shiftRecapRepository);

function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

/**
 * GET /api/reports/shift-recap?date=YYYY-MM-DD&shiftTemplateId=N
 *
 * The recap is computed live from raw data — nothing is stored until the
 * shift is closed via POST /api/shift-closures. An ALL-scoped caller must
 * select a branch with X-Branch-Id (a merged recap is not a supported view).
 */
export const getShiftRecap = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const date = String(req.query.date ?? '');
    const shiftTemplateId = Number(req.query.shiftTemplateId);
    const recap = await recapUsecase.execute(date, shiftTemplateId, writeScope(req));
    return void successResponse(res, recap);
  } catch (error) {
    next(error);
  }
};
