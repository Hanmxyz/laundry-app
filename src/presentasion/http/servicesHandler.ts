/**
 * HTTP layer for /api/services.
 *
 * Thin handlers: validate `:id`, call one usecase, return the envelope.
 * Authorization lives in the router. No `resolveScope` — the service catalogue
 * is GLOBAL master data with no branch_id.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreateServiceUsecase,
  ListServicesUsecase,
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

const listServicesUsecase = new ListServicesUsecase(servicesRepository);
const createServiceUsecase = new CreateServiceUsecase(servicesRepository);
const updateServiceUsecase = new UpdateServiceUsecase(servicesRepository);
const setServiceStatusUsecase = new SetServiceStatusUsecase(servicesRepository);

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

    const { items, total } = await listServicesUsecase.execute(params);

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
    const row = await createServiceUsecase.execute(req.body as CreateServicePayload);
    return void createdResponse(res, row, 'Service created');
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
      req.user?.id ?? null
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
    const row = await setServiceStatusUsecase.execute(id, status);
    return void successResponse(res, row, `Service is now ${status}`);
  } catch (err) {
    next(err);
  }
};
