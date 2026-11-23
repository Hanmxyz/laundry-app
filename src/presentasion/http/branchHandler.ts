/**
 * HTTP layer for /api/branches.
 *
 * Reads stay exactly as they were in Phase 1 (scope resolved from the session by
 * `resolveScope`). The write handlers are thin: they validate the `:id` segment,
 * call one usecase, and let the usecase own every business rule. Authorization
 * (`checkPermission` + `superAdminOnly`) lives in the router.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreateBranchWithAdminUsecase,
  ListBranchesUsecase,
  SetBranchStatusUsecase,
  UpdateBranchUsecase,
} from '../../domain/branches/usecase';
import { branchRepository } from '../../data/db/branchRepository';
import { userRepository } from '../../data/db/userRepository';
import { BRANCH_FILTER_FIELDS } from '../../domain/branches/entity';
import type {
  BranchStatusPayload,
  CreateBranchWithAdminPayload,
  UpdateBranchPayload,
} from '../../domain/branches/validation';
import {
  getPaginationMeta,
  parsePagination,
  PaginationQuery,
} from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listBranchesUsecase = new ListBranchesUsecase(branchRepository);
const createBranchWithAdminUsecase = new CreateBranchWithAdminUsecase(branchRepository);
const updateBranchUsecase = new UpdateBranchUsecase(branchRepository);
const setBranchStatusUsecase = new SetBranchStatusUsecase(branchRepository, userRepository);

export const listBranches = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // Explicit filter whitelist: only these query keys become exact-match
    // filters. Everything else (notably `branchId`, which `resolveScope` has
    // already consumed and validated) is ignored rather than guessed at.
    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'name'],
      'id',
      'asc',
      [...BRANCH_FILTER_FIELDS]
    );

    // The scope resolved by `resolveScope` travels as `req.baseWhere` — the
    // repository, not this handler, decides how it maps onto this table.
    const { items, total } = await listBranchesUsecase.execute(params, req.baseWhere ?? {});

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/branches — provision a branch AND its ADMIN_CABANG account.
 *
 * `data.temporaryPassword` is present ONLY when the server generated the
 * password (the client omitted it). It is returned here and nowhere else: it is
 * never logged and only its bcrypt hash is stored.
 */
export const createBranch = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const payload = req.body as CreateBranchWithAdminPayload;

    const result = await createBranchWithAdminUsecase.execute({
      branch: {
        code: payload.code,
        name: payload.name,
        address: payload.address,
        phone: payload.phone,
      },
      admin: payload.admin,
    });

    return void createdResponse(
      res,
      result,
      'Branch created. Deliver the temporary password to the branch administrator now — it is shown only once.'
    );
  } catch (err) {
    next(err);
  }
};

export const updateBranch = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'branch id');
    const branch = await updateBranchUsecase.execute(id, req.body as UpdateBranchPayload);

    return void successResponse(res, branch, 'Branch updated');
  } catch (err) {
    next(err);
  }
};

export const setBranchStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'branch id');
    const { status } = req.body as BranchStatusPayload;
    const branch = await setBranchStatusUsecase.execute(id, status);

    return void successResponse(res, branch, `Branch is now ${status}`);
  } catch (err) {
    next(err);
  }
};
