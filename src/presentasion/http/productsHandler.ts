/**
 * HTTP layer for /api/products.
 *
 * Thin handlers: validate `:id`, call one usecase, return the envelope.
 * Authorization lives in the router. No `resolveScope` — the accessory
 * catalogue is GLOBAL master data with no branch_id.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreateProductUsecase,
  ListProductsUsecase,
  SetProductStatusUsecase,
  UpdateProductUsecase,
} from '../../domain/products/usecase';
import { productsRepository } from '../../data/db/productsRepository';
import { PRODUCT_FILTER_FIELDS } from '../../domain/products/entity';
import type {
  CreateProductPayload,
  ProductStatusPayload,
  UpdateProductPayload,
} from '../../domain/products/validation';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listProductsUsecase = new ListProductsUsecase(productsRepository);
const createProductUsecase = new CreateProductUsecase(productsRepository);
const updateProductUsecase = new UpdateProductUsecase(productsRepository);
const setProductStatusUsecase = new SetProductStatusUsecase(productsRepository);

export const listProducts = async (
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
      [...PRODUCT_FILTER_FIELDS]
    );

    const { items, total } = await listProductsUsecase.execute(params);

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

export const createProduct = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createProductUsecase.execute(req.body as CreateProductPayload);
    return void createdResponse(res, row, 'Product created');
  } catch (err) {
    next(err);
  }
};

export const updateProduct = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'product id');
    const row = await updateProductUsecase.execute(id, req.body as UpdateProductPayload);
    return void successResponse(res, row, 'Product updated');
  } catch (err) {
    next(err);
  }
};

export const setProductStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'product id');
    const { status } = req.body as ProductStatusPayload;
    const row = await setProductStatusUsecase.execute(id, status);
    return void successResponse(res, row, `Product is now ${status}`);
  } catch (err) {
    next(err);
  }
};
