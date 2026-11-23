import { Request, Response, NextFunction } from 'express';
import { ListRolesUsecase } from '../../domain/roles/usecase';
import { roleRepository } from '../../data/db/roleRepository';
import { successResponse } from '../../utils/response';

const listRolesUsecase = new ListRolesUsecase(roleRepository);

/** GET /api/roles — `[{ id, name, isSuper, scopeType }]` for the role picker. */
export const listRoles = async (
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const roles = await listRolesUsecase.execute();
    return void successResponse(res, roles);
  } catch (err) {
    next(err);
  }
};
