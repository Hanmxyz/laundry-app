/**
 * HTTP layer for /api/employees.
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
  CreateEmployeeUsecase,
  GetEmployeeUsecase,
  ListEmployeesUsecase,
  SetEmployeeStatusUsecase,
  UpdateEmployeeUsecase,
} from '../../domain/employees/usecase';
import { employeeRepository } from '../../data/db/employeeRepository';
import { EMPLOYEE_FILTER_FIELDS } from '../../domain/employees/entity';
import type {
  CreateEmployeePayload,
  EmployeeStatusPayload,
  UpdateEmployeePayload,
} from '../../domain/employees/validation';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { getPaginationMeta, parsePagination, PaginationQuery } from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listEmployeesUsecase = new ListEmployeesUsecase(employeeRepository);
const getEmployeeUsecase = new GetEmployeeUsecase(employeeRepository);
const createEmployeeUsecase = new CreateEmployeeUsecase(employeeRepository);
const updateEmployeeUsecase = new UpdateEmployeeUsecase(employeeRepository);
const setEmployeeStatusUsecase = new SetEmployeeStatusUsecase(employeeRepository);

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

export const listEmployees = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // `branchId` is intentionally NOT in EMPLOYEE_FILTER_FIELDS: it is the tenant
    // selector, resolved from the session by `resolveScope`. Whitelisting it
    // would let a BRANCH-scoped user override its own scope with
    // `?branchId=<other branch>`.
    const params = parsePagination(
      req.query as PaginationQuery,
      ['code', 'name', 'phone', 'position'],
      'name',
      'asc',
      [...EMPLOYEE_FILTER_FIELDS]
    );

    const { items, total } = await listEmployeesUsecase.execute(params, req.baseWhere ?? {});

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

export const getEmployee = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'employee id');
    // A row outside the caller's scope resolves to 404 inside the usecase —
    // never 403, which would confirm the id exists in another tenant.
    const row = await getEmployeeUsecase.execute(id, req.baseWhere ?? {});
    return void successResponse(res, row, 'Employee fetched');
  } catch (err) {
    next(err);
  }
};

export const createEmployee = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const result = await createEmployeeUsecase.execute(
      req.body as CreateEmployeePayload,
      writeScope(req)
    );

    // Two legitimate 201 shapes, discriminated by the field only one of them has:
    //   * no `account` in the request -> the bare employee row, byte-identical to
    //     the contract the Android client already ships against;
    //   * `account` present -> `{ employee, account, temporaryPassword? }`.
    // `temporaryPassword` is in this response and NOWHERE else: the operator has
    // to hand it over, and no later read can produce it again.
    if ('account' in result) {
      return void createdResponse(
        res,
        result,
        result.temporaryPassword
          ? 'Employee and login account created. The temporary password is shown once — deliver it now.'
          : 'Employee and login account created'
      );
    }

    return void createdResponse(res, result, 'Employee created');
  } catch (err) {
    next(err);
  }
};

export const updateEmployee = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'employee id');
    const row = await updateEmployeeUsecase.execute(
      id,
      req.body as UpdateEmployeePayload,
      writeScope(req)
    );
    return void successResponse(res, row, 'Employee updated');
  } catch (err) {
    next(err);
  }
};

export const setEmployeeStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'employee id');
    const { status } = req.body as EmployeeStatusPayload;
    const row = await setEmployeeStatusUsecase.execute(id, status, writeScope(req));
    return void successResponse(res, row, `Employee is now ${status}`);
  } catch (err) {
    next(err);
  }
};
