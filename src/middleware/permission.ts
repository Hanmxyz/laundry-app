/**
 * Permission guard — resource + action, never per-endpoint.
 *
 * A router declares `checkPermission('users', 'canRead')`; the verb-to-action
 * mapping lives at the call site (GET -> canRead, POST -> canCreate,
 * PUT/PATCH -> canUpdate, DELETE -> canDelete). Endpoint strings never appear in
 * RBAC data.
 *
 * Lookup path: user -> role -> role_menu_grants.(role_id, menu). Grants live on
 * the ROLE, so one user needing different rights gets a new role — there is no
 * per-user override row.
 *
 * The guard composes `authenticate`, so a route only has to declare the
 * permission it needs.
 */
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { prisma } from '../config/database';
import { ForbiddenError, UnauthorizedError } from '../config/errors';
import { authenticate } from './auth';
import { isMenuKey } from '../domain/permissions/menus';

/** Column checked on `role_menu_grants` for each action. */
export type PermissionAction = 'canCreate' | 'canRead' | 'canUpdate' | 'canDelete';

export const checkPermission = (menu: string, action: PermissionAction): RequestHandler[] => {
  return [
    authenticate,
    async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) return next(new UnauthorizedError());

        // LOUD failure, not a silent 403. An unregistered key is a deployment
        // bug (a typo at the call site, or a seeder row naming a menu that does
        // not exist) — no amount of RBAC configuration can ever satisfy it, so
        // it must be reported differently from "your role lacks this grant".
        if (!isMenuKey(menu)) {
          return next(
            new ForbiddenError(
              `Unknown permission key "${menu}": it is not registered in MENU_KEYS ` +
                `(src/domain/permissions/menus.ts). This is a deployment bug, not a ` +
                `missing grant — fix the key instead of granting it.`
            )
          );
        }

        // isSuper (a DB flag on the role row) is the only bypass, so a role
        // created through the RBAC screen can be granted the same power.
        if (req.user.isSuper) return next();

        // No linked role -> no grants at all. Fail closed rather than falling
        // through to "no menu rows matched, allow".
        if (!req.user.roleId) {
          return next(
            new ForbiddenError(`You do not have ${action} access on menu "${menu}"`)
          );
        }

        const grant = await prisma.roleMenuGrant.findUnique({
          where: { roleId_menu: { roleId: req.user.roleId, menu } },
          select: { canCreate: true, canRead: true, canUpdate: true, canDelete: true },
        });

        if (!grant || !grant[action]) {
          return next(
            new ForbiddenError(`You do not have ${action} access on menu "${menu}"`)
          );
        }

        next();
      } catch (err) {
        next(err);
      }
    },
  ];
};
