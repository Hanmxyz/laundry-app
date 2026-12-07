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
  DeleteEmployeeUsecase,
  GetEmployeeUsecase,
  ListEmployeesUsecase,
  ResetEmployeePasswordUsecase,
  SetEmployeeStatusUsecase,
  UpdateEmployeeUsecase,
} from '../../domain/employees/usecase';
import { employeeRepository } from '../../data/db/employeeRepository';
import { userRepository } from '../../data/db/userRepository';
import { ResetPasswordUsecase } from '../../domain/users/usecase';
import type { CallerScope } from '../../domain/users/entity';
import { EMPLOYEE_FILTER_FIELDS } from '../../domain/employees/entity';
import type {
  CreateEmployeePayload,
  EmployeeStatusPayload,
  ResetEmployeePasswordPayload,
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
const deleteEmployeeUsecase = new DeleteEmployeeUsecase(employeeRepository);
const resetEmployeePasswordUsecase = new ResetEmployeePasswordUsecase(
  employeeRepository,
  new ResetPasswordUsecase(userRepository)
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

/**
 * The caller as the USERS domain expects it, derived from the session.
 *
 * The employee password reset delegates to `ResetPasswordUsecase`, which guards
 * branch scope and super-role escalation on this shape — building it from
 * `req.user` (and never from the body) is what keeps that guard meaningful.
 */
function callerScope(req: Request): CallerScope {
  if (!req.user) throw new UnauthorizedError();
  return {
    userId: req.user.id,
    scopeType: req.user.scopeType,
    branchId: req.user.branchId,
    effectiveBranchId: req.effectiveBranchId ?? null,
  };
}

/**
 * NOTE on `?includeInactive`: it is not in EMPLOYEE_FILTER_FIELDS, so it is
 * dropped by the whitelist above and has no effect. That is deliberate — the
 * list carries every status by default, and a client written against the older
 * contract that still sends the flag keeps working instead of getting a 400.
 */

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

/**
 * PUT /api/employees/:id/password
 *
 * The temporary password is in THIS response and nowhere else: it is generated,
 * hashed, and only the plaintext copy in the body remains. A later read can
 * never reproduce it, which is why the message tells the operator to deliver it
 * now.
 */
export const resetEmployeePassword = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'employee id');
    const command = (req.body ?? {}) as ResetEmployeePasswordPayload;

    const result = await resetEmployeePasswordUsecase.execute(
      id,
      command,
      writeScope(req),
      callerScope(req)
    );

    return void successResponse(
      res,
      result,
      result.temporaryPassword
        ? 'Password reset. The temporary password is shown once — deliver it now.'
        : 'Password reset'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/employees/:id — 200 with an explicit body.
 *
 * A 204 would leave the Android client parsing an empty response and guessing;
 * the envelope is the same shape every other write returns.
 */
export const deleteEmployee = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'employee id');
    await deleteEmployeeUsecase.execute(id, writeScope(req));
    return void successResponse(res, { id }, 'Employee deleted');
  } catch (err) {
    next(err);
  }
};
