/**
 * Branch scope resolution — the core of the "switch branch profile" behaviour.
 *
 * Scope NEVER comes from the client. It comes from the authenticated session
 * (the role row's `scope_type` plus `users.branch_id`). The one exception is a
 * scope_type = ALL user (the central office), who may pick WHICH branch to view
 * with the `X-Branch-Id` header or `?branchId=` — and even that is only ever
 * used for reads; the write side carries its own explicit guard.
 *
 *   scope_type = BRANCH -> effectiveBranchId = req.user.branchId
 *                          (a client-supplied branchId is IGNORED entirely)
 *   scope_type = ALL    -> effectiveBranchId = X-Branch-Id | ?branchId | null
 *                          (null = consolidated, i.e. no branch filter)
 *
 * `req.baseWhere` is the where-fragment repositories merge into their list
 * queries, so a handler cannot forget the filter: the scope is injected at the
 * data layer, not re-derived per route.
 *
 * Everything here fails closed. A BRANCH-scoped user with a NULL branchId is
 * REFUSED rather than promoted to an unfiltered user, and an unparseable or
 * unknown branchId is a 400 — never a silent fallback to "everything".
 */
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { prisma } from '../config/database';
import { ForbiddenError, UnauthorizedError, ValidationError } from '../config/errors';
import { authenticate } from './auth';

function readRawBranchId(req: Request): { raw: string; source: string } | null {
  const headerValue = req.headers['x-branch-id'];
  if (headerValue !== undefined) {
    const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (raw !== undefined && String(raw).trim() !== '') {
      return { raw: String(raw).trim(), source: 'X-Branch-Id header' };
    }
  }

  const queryValue = req.query.branchId;
  if (queryValue !== undefined && queryValue !== null && String(queryValue).trim() !== '') {
    return { raw: String(queryValue).trim(), source: 'branchId query parameter' };
  }

  return null;
}

export const resolveScopeHandler = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (!req.user) return next(new UnauthorizedError());

    let effectiveBranchId: number | null;

    if (req.user.scopeType === 'BRANCH') {
      // The client's branchId is not read AT ALL on this path.
      if (req.user.branchId == null) {
        return next(
          new ForbiddenError(
            'This account is branch-scoped but has no branch assigned. An administrator ' +
              'must assign a branch before this account can be used.'
          )
        );
      }
      effectiveBranchId = req.user.branchId;
    } else {
      const picked = readRawBranchId(req);

      if (!picked) {
        // Consolidated view: aggregates across every branch.
        effectiveBranchId = null;
      } else {
        const { raw, source } = picked;
        if (!/^\d+$/.test(raw)) {
          return next(
            new ValidationError(
              `Invalid branchId "${raw}" from the ${source}: it must be a positive integer.`
            )
          );
        }

        const branchId = Number(raw);
        if (!Number.isInteger(branchId) || branchId <= 0) {
          return next(
            new ValidationError(
              `Invalid branchId "${raw}" from the ${source}: it must be a positive integer.`
            )
          );
        }

        // A numeric-but-unknown id must be a loud 400 rather than a silently
        // empty result set, which would be indistinguishable from "this branch
        // has no rows".
        const branch = await prisma.branch.findUnique({
          where: { id: branchId },
          select: { id: true },
        });
        if (!branch) {
          return next(
            new ValidationError(`Unknown branchId ${branchId} from the ${source}: no such branch exists.`)
          );
        }

        effectiveBranchId = branch.id;
      }
    }

    req.effectiveBranchId = effectiveBranchId;
    req.baseWhere = effectiveBranchId == null ? {} : { branchId: effectiveBranchId };

    next();
  } catch (err) {
    next(err);
  }
};

/**
 * `resolveScope` composes `authenticate` (which is idempotent), so a route can
 * mount it directly after `checkPermission(...)` without a second DB round-trip.
 */
export const resolveScope: RequestHandler[] = [authenticate, resolveScopeHandler];

/**
 * Central-office-only guard for routes that move central counters or provision
 * tenants. Reads `req.user.isSuper` — the role row's flag — and NEVER a role
 * name string, because a name cannot express a user-defined role.
 */
export const superAdminOnly: RequestHandler = (
  req: Request,
  _res: Response,
  next: NextFunction
): void => {
  if (!req.user) return next(new UnauthorizedError());
  if (!req.user.isSuper) {
    return next(
      new ForbiddenError('This action is restricted to central administrators.')
    );
  }
  next();
};
