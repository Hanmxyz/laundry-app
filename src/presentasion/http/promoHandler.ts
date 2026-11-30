/**
 * HTTP layer for /api/promos (Android: Promo).
 *
 * Thin handlers: parse, call one usecase, return the envelope. Authorization
 * lives in the router — and the WRITE side carries `superAdminOnly` ON TOP of
 * `checkPermission`, because a promo changes what every branch's nota charges,
 * so it is a central-office marketing rule, exactly like the catalogue.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreatePromoUsecase,
  ListPromosUsecase,
  SetPromoStatusUsecase,
  UpdatePromoUsecase,
} from '../../domain/promos/usecase';
import { promoRepository } from '../../data/db/promoRepository';
import { servicesRepository } from '../../data/db/servicesRepository';
import { categoriesRepository } from '../../data/db/categoriesRepository';
import type {
  CreatePromoPayload,
  PromoStatusPayload,
  UpdatePromoPayload,
} from '../../domain/promos/validation';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listPromosUsecase = new ListPromosUsecase(promoRepository);
const createPromoUsecase = new CreatePromoUsecase(promoRepository, servicesRepository, categoriesRepository);
const updatePromoUsecase = new UpdatePromoUsecase(promoRepository, servicesRepository, categoriesRepository);
const setPromoStatusUsecase = new SetPromoStatusUsecase(promoRepository);

/** GET /api/promos — ACTIVE only by default; `?status=INACTIVE` reopens retired rows. */
export const listPromos = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(
      req.query as PaginationQuery,
      ['name'],
      'id',
      'asc',
      ['status']
    );

    const { items, total } = await listPromosUsecase.execute(params);
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

export const createPromo = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createPromoUsecase.execute(req.body as CreatePromoPayload);
    return void createdResponse(res, row, 'Promo created');
  } catch (err) {
    next(err);
  }
};

export const updatePromo = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'promo id');
    const row = await updatePromoUsecase.execute(id, req.body as UpdatePromoPayload);
    return void successResponse(res, row, 'Promo updated');
  } catch (err) {
    next(err);
  }
};

export const setPromoStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'promo id');
    const { status } = req.body as PromoStatusPayload;
    const row = await setPromoStatusUsecase.execute(id, { status });
    return void successResponse(res, row, `Promo is now ${status}`);
  } catch (err) {
    next(err);
  }
};
