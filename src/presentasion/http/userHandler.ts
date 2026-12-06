/**
 * HTTP layer for /api/users.
 *
 * The list projection carries no `password` and no `refresh_token` (see
 * USER_LIST_SELECT) and is scoped at the repository base layer. The write
 * handlers derive the caller's scope from `req.user` — never from the body — and
 * hand it to the usecase, which is where the cross-tenant and escalation rules
 * are enforced.
 */
import { Request, Response, NextFunction } from 'express';
import {
  CreateUserUsecase,
  GetUserUsecase,
  ListUsersUsecase,
  ResetPasswordUsecase,
  SetUserStatusUsecase,
} from '../../domain/users/usecase';
import { userRepository } from '../../data/db/userRepository';
import { USER_FILTER_FIELDS, CallerScope } from '../../domain/users/entity';
import type {
  CreateUserPayload,
  ResetPasswordPayload,
  UserStatusPayload,
} from '../../domain/users/validation';
import { UnauthorizedError } from '../../config/errors';
import {
  getPaginationMeta,
  parsePagination,
  PaginationQuery,
} from '../../utils/pagination';
import { parseIdParam } from '../../utils/params';
import { createdResponse, paginatedResponse, successResponse } from '../../utils/response';

const listUsersUsecase = new ListUsersUsecase(userRepository);
const getUserUsecase = new GetUserUsecase(userRepository);
const createUserUsecase = new CreateUserUsecase(userRepository);
const resetPasswordUsecase = new ResetPasswordUsecase(userRepository);
const setUserStatusUsecase = new SetUserStatusUsecase(userRepository);

/**
 * The caller's scope, taken from the SESSION.
 *
 * Every write usecase receives this instead of reading `branchId` from the
 * payload, so a branch administrator cannot widen its reach by editing a request.
 *
 * `effectiveBranchId` is the branch `resolveScope` resolved for THIS request —
 * the caller's own branch for a BRANCH account, the `X-Branch-Id` selection for a
 * central-office account. The optional `employeeId` link needs it to confine the
 * employee lookup to the branch being worked in.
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

export const listUsers = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // `branchId` is intentionally NOT whitelisted: it is the tenant selector and
    // is resolved from the session by `resolveScope`. Whitelisting it would let a
    // BRANCH-scoped user override its own scope with `?branchId=<other branch>`.
    const params = parsePagination(
      req.query as PaginationQuery,
      ['name', 'email'],
      'id',
      'asc',
      [...USER_FILTER_FIELDS]
    );

    const { items, total } = await listUsersUsecase.execute(params, req.baseWhere ?? {});

    return void paginatedResponse(res, items, getPaginationMeta(params, total));
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/users/:id — a row outside the caller's branch is a 404, not a 403:
 * a 403 would confirm that the id exists in another tenant.
 */
export const getUser = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'user id');
    const user = await getUserUsecase.execute(id, callerScope(req));

    return void successResponse(res, user);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/users — provision a staff account.
 *
 * `data.temporaryPassword` is present ONLY when the server generated it, and is
 * never returned by any other endpoint.
 *
 * `employeeId` is optional: with it the account is bound to that payroll row
 * (`users.employee_id`), and when `branchId` is omitted the account inherits the
 * employee's branch — the branch still comes from the server, never the body.
 * The same row also supplies `name` and `phone`, so a client that binds an
 * existing employee may omit both; sending a DIFFERENT value is a 400, which is
 * why they are forwarded as-is instead of being defaulted here.
 */
export const createUser = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const payload = req.body as CreateUserPayload;

    const result = await createUserUsecase.execute(
      {
        name: payload.name,
        username: payload.username,
        email: payload.email,
        password: payload.password,
        phone: payload.phone,
        roleId: payload.roleId,
        branchId: payload.branchId ?? null,
        employeeId: payload.employeeId,
      },
      callerScope(req)
    );

    return void createdResponse(
      res,
      result,
      'User created. Deliver the temporary password now if one was generated — it is shown only once.'
    );
  } catch (err) {
    next(err);
  }
};

export const resetUserPassword = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'user id');
    const payload = req.body as ResetPasswordPayload;

    const result = await resetPasswordUsecase.execute(
      id,
      { password: payload.password },
      callerScope(req)
    );

    return void successResponse(
      res,
      result,
      'Password reset. Every existing session for this user has been invalidated.'
    );
  } catch (err) {
    next(err);
  }
};

export const setUserStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = parseIdParam(req.params.id, 'user id');
    const { status } = req.body as UserStatusPayload;

    const user = await setUserStatusUsecase.execute(id, status, callerScope(req));

    return void successResponse(res, user, `User is now ${status}`);
  } catch (err) {
    next(err);
  }
};
