/**
 * HTTP layer for /api/orders and /api/receivables.
 *
 * Thin handlers: parse, call one usecase, return the envelope. Authorization
 * lives in the router; tenancy comes from `req.baseWhere` (reads) or
 * `writeScope(req)` (writes) — never from the payload or the query string.
 */
import { Request, Response, NextFunction } from 'express';
import { orderRepository } from '../../data/db/orderRepository';
import {
  ApplyPaymentUsecase,
  CreateOrderUsecase,
  GetOrderUsecase,
  GetReceiptUsecase,
  ListOrdersUsecase,
  ListReceivablesUsecase,
  PreviewOrderUsecase,
  SetOrderStatusUsecase,
} from '../../domain/orders/usecase';
import type {
  CreateOrderPayload,
  CreatePaymentPayload,
  OrderStatusPayload,
} from '../../domain/orders/validation';
import { ORDER_PAYMENT_FILTERS } from '../../domain/orders/entity';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { prisma } from '../../config/database';
import { UnauthorizedError, ForbiddenError, ValidationError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listOrdersUsecase = new ListOrdersUsecase(orderRepository);
const getOrderUsecase = new GetOrderUsecase(orderRepository);
const createOrderUsecase = new CreateOrderUsecase(orderRepository);
const previewOrderUsecase = new PreviewOrderUsecase(orderRepository);
const applyPaymentUsecase = new ApplyPaymentUsecase(orderRepository);
const setOrderStatusUsecase = new SetOrderStatusUsecase(orderRepository);
const listReceivablesUsecase = new ListReceivablesUsecase(orderRepository);
const getReceiptUsecase = new GetReceiptUsecase(orderRepository);

function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

function actorId(req: Request): number | null {
  return req.user?.id ?? null;
}

/**
 * Wave 7: redeeming a loyalty slot (`useFree`) is deliberately NOT a kasir
 * action. `POST /api/orders` is guarded by `orders canCreate`, which the kasir
 * holds — so the free path needs its own check ON TOP: the caller must be a
 * superadmin or hold `canUpdate` on the `loyalty` menu key. A kasir reads the
 * counter (loyalty R) but never spends it.
 */
async function assertCanUseFree(req: Request): Promise<void> {
  if (!req.user) throw new UnauthorizedError();
  if (req.user.isSuper) return;

  if (!req.user.roleId) throw new ForbiddenError('You do not have canUpdate access on menu "loyalty"');

  const grant = await prisma.roleMenuGrant.findUnique({
    where: { roleId_menu: { roleId: req.user.roleId, menu: 'loyalty' } },
    select: { canUpdate: true },
  });

  if (!grant?.canUpdate) {
    throw new ForbiddenError(
      'Redeeming a loyalty free nota is not allowed for your role. ' +
        'Only a superadmin or a role with loyalty canUpdate may spend a free slot.'
    );
  }
}

/**
 * GET /api/orders — scoped list. `?status=`, `?payment=`, `?customerId=`,
 * `?from=`, `?to=`, `?search=`.
 *
 * `payment` is the MONEY filter (`all` | `pending` | `paid`), independent of
 * `status`: a nota can be PICKED_UP and still owed. An unknown value is a 400
 * rather than a silent no-op — `?payment=pendingg` quietly listing every nota
 * would look like a working tab that never narrows anything.
 */
export const listOrders = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const rawPayment = req.query.payment;
    if (rawPayment !== undefined) {
      const value = String(rawPayment).toLowerCase();
      if (!(ORDER_PAYMENT_FILTERS as readonly string[]).includes(value)) {
        throw new ValidationError(
          `payment must be one of ${ORDER_PAYMENT_FILTERS.join(', ')}`
        );
      }
    }

    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'customerName'],
      'id',
      'desc',
      ['status', 'payment', 'customerId', 'from', 'to']
    );

    const { items, total } = await listOrdersUsecase.execute(params, req.baseWhere ?? {});
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (error) {
    next(error);
  }
};

/** GET /api/orders/:id — detail with items and payments; 404 outside scope. */
export const getOrder = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const order = await getOrderUsecase.execute(parseIdParam(req.params.id), req.baseWhere ?? {});
    return void successResponse(res, order);
  } catch (error) {
    next(error);
  }
};

/** GET /api/orders/:id/receipt — everything a printer or the Android app needs. */
export const getOrderReceipt = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const receipt = await getReceiptUsecase.execute(
      parseIdParam(req.params.id),
      req.baseWhere ?? {}
    );
    return void successResponse(res, receipt);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/orders — write a nota.
 *
 * Prices come from the catalogue, the shift comes from the branch, and the
 * receipt number is allocated inside the same transaction. Nothing about the
 * money is taken from the client.
 */
export const createOrder = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (req.body?.useFree === true) await assertCanUseFree(req);
    const order = await createOrderUsecase.execute(
      req.body as CreateOrderPayload,
      writeScope(req),
      actorId(req)
    );
    return void createdResponse(res, order);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/orders/preview — price the cart, write nothing.
 *
 * Same body as `POST /api/orders`, and answered with 200 rather than 201 because
 * nothing was created: a 201 here would invite a client to treat the preview as
 * the nota. The `useFree` guard is repeated for the same reason it exists on the
 * create — a kasir who cannot spend a loyalty slot must not be quoted a 0.00 nota
 * either, or the screen would promise a price the create refuses.
 */
export const previewOrder = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (req.body?.useFree === true) await assertCanUseFree(req);
    const preview = await previewOrderUsecase.execute(
      req.body as CreateOrderPayload,
      writeScope(req),
      actorId(req)
    );
    return void successResponse(res, preview);
  } catch (error) {
    next(error);
  }
};

/** POST /api/orders/:id/payments — settle part or all of a nota. */
export const createPayment = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const order = await applyPaymentUsecase.execute(
      parseIdParam(req.params.id),
      req.body as CreatePaymentPayload,
      writeScope(req),
      actorId(req)
    );
    return void createdResponse(res, order);
  } catch (error) {
    next(error);
  }
};

/** PATCH /api/orders/:id/status — move along the chain, or cancel. */
export const updateOrderStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const order = await setOrderStatusUsecase.execute(
      parseIdParam(req.params.id),
      req.body as OrderStatusPayload,
      writeScope(req),
      actorId(req)
    );
    return void successResponse(res, order);
  } catch (error) {
    next(error);
  }
};

/** GET /api/receivables — notas with an unpaid remainder. */
export const listReceivables = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'customerName'],
      'id',
      'asc'
    );

    const { items, total } = await listReceivablesUsecase.execute(params, req.baseWhere ?? {});
    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (error) {
    next(error);
  }
};
