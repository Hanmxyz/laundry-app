/**
 * HTTP layer for /api/units.
 *
 * Handlers are thin: validate the `:id` segment, call one usecase, return the
 * standard envelope. Authorization (`checkPermission` + `superAdminOnly`) lives
 * in the router. There is no `resolveScope` anywhere in this family — the table
 * is GLOBAL master data with no branch_id.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreateUnitUsecase,
  ListUnitsUsecase,
  SetUnitStatusUsecase,
  UpdateUnitUsecase,
} from '../../domain/units/usecase';
import { unitsRepository } from '../../data/db/unitsRepository';
import { UNIT_FILTER_FIELDS } from '../../domain/units/entity';
import type {
  UnitStatusPayload,
  CreateUnitPayload,
  UpdateUnitPayload,
} from '../../domain/units/validation';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listUnitsUsecase = new ListUnitsUsecase(unitsRepository);
const createUnitUsecase = new CreateUnitUsecase(unitsRepository);
const updateUnitUsecase = new UpdateUnitUsecase(unitsRepository);
const setUnitStatusUsecase = new SetUnitStatusUsecase(unitsRepository);

export const listUnits = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // Explicit filter whitelist: only these query keys become exact-match
    // filters. Everything else is ignored rather than guessed at.
    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'name'],
      'code',
      'asc',
      [...UNIT_FILTER_FIELDS]
    );

    const { items, total } = await listUnitsUsecase.execute(params);

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

export const createUnit = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createUnitUsecase.execute(req.body as CreateUnitPayload);
    return void createdResponse(res, row, 'Unit created');
  } catch (err) {
    next(err);
  }
};

export const updateUnit = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'unit id');
    const row = await updateUnitUsecase.execute(id, req.body as UpdateUnitPayload);
    return void successResponse(res, row, 'Unit updated');
  } catch (err) {
    next(err);
  }
};

export const setUnitStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'unit id');
    const { status } = req.body as UnitStatusPayload;
    const row = await setUnitStatusUsecase.execute(id, status);
    return void successResponse(res, row, `Unit is now ${status}`);
  } catch (err) {
    next(err);
  }
};
