/**
 * HTTP layer for /api/customers.
 *
 * Thin handlers: validate `:id`, call one usecase, return the envelope.
 * Authorization lives in the router.
 *
 * TENANCY, IN ONE PARAGRAPH: reads hand `req.baseWhere` (the fragment
 * `resolveScope` built from the SESSION) to the usecase, which hands it to
 * `repository.findScoped` / `findByIdScoped`, which maps it onto the table's own
 * `branch_id`. Writes hand `writeScope(req)` — the branch resolved from the
 * session, never from the payload. A handler NEVER builds a `branchId` filter
 * and NEVER reads `branchId` from `req.query` or `req.body`.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreateCustomerUsecase,
  GetCustomerUsecase,
  ListCustomersUsecase,
  RetireMembershipUsecase,
  SetCustomerStatusUsecase,
  UpdateCustomerUsecase,
} from '../../domain/customers/usecase';
import { customerRepository } from '../../data/db/customerRepository';
import { loyaltyRepository } from '../../data/db/loyaltyRepository';
import { loadPromoRepository } from '../../data/db/loadPromoRepository';
import { CUSTOMER_FILTER_FIELDS } from '../../domain/customers/entity';
import type {
  CreateCustomerPayload,
  CustomerStatusPayload,
  UpdateCustomerPayload,
} from '../../domain/customers/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError, ValidationError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listCustomersUsecase = new ListCustomersUsecase(customerRepository);
const getCustomerUsecase = new GetCustomerUsecase(customerRepository);
const createCustomerUsecase = new CreateCustomerUsecase(customerRepository);
const updateCustomerUsecase = new UpdateCustomerUsecase(customerRepository);
const setCustomerStatusUsecase = new SetCustomerStatusUsecase(customerRepository);
const retireMembershipUsecase = new RetireMembershipUsecase(
  customerRepository,
  loyaltyRepository,
  loadPromoRepository
);

/**
 * The branch a WRITE may target, taken from the SESSION only.
 *
 * A BRANCH-scoped account is pinned to its own branch; a central-office (ALL)
 * account must have selected one with `X-Branch-Id`, otherwise the usecase
 * refuses with a 400 instead of writing a row with no branch.
 */
function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

export const listCustomers = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // `branchId` is intentionally NOT in CUSTOMER_FILTER_FIELDS: it is the tenant
    // selector, resolved from the session by `resolveScope`. Whitelisting it
    // would let a BRANCH-scoped user override its own scope with
    // `?branchId=<other branch>`.
    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'name', 'phone'],
      'name',
      'asc',
      [...CUSTOMER_FILTER_FIELDS]
    );

    const { items, total } = await listCustomersUsecase.execute(params, req.baseWhere ?? {});

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

export const getCustomer = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'customer id');
    // A row outside the caller's scope resolves to 404 inside the usecase —
    // never 403, which would confirm the id exists in another tenant.
    const row = await getCustomerUsecase.execute(id, req.baseWhere ?? {});
    return void successResponse(res, row, 'Customer fetched');
  } catch (err) {
    next(err);
  }
};

export const createCustomer = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const row = await createCustomerUsecase.execute(
      req.body as CreateCustomerPayload,
      writeScope(req)
    );
    return void createdResponse(res, row, 'Customer created');
  } catch (err) {
    next(err);
  }
};

export const updateCustomer = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'customer id');
    const row = await updateCustomerUsecase.execute(
      id,
      req.body as UpdateCustomerPayload,
      writeScope(req)
    );
    return void successResponse(res, row, 'Customer updated');
  } catch (err) {
    next(err);
  }
};

export const setCustomerStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'customer id');
    const { status } = req.body as CustomerStatusPayload;
    const row = await setCustomerStatusUsecase.execute(id, status, writeScope(req));
    return void successResponse(res, row, `Customer is now ${status}`);
  } catch (err) {
    next(err);
  }
};

/**
 * `?force=true` is the only accepted spelling.
 *
 * A query value is a STRING, and `Boolean('false')` is `true` — the classic way
 * a "do not force" request silently forfeits a customer's rewards. So the flag
 * is compared literally and anything else is a 400 rather than a guess.
 */
function parseForceFlag(raw: unknown): boolean {
  if (raw === undefined) return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new ValidationError('force must be exactly "true" or "false"');
}

export const retireMembership = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'customer id');
    const result = await retireMembershipUsecase.execute(
      id,
      writeScope(req),
      parseForceFlag(req.query.force)
    );
    return void successResponse(
      res,
      result,
      `${result.customer.name} is no longer a member — the customer record and its nota are untouched`
    );
  } catch (err) {
    next(err);
  }
};
