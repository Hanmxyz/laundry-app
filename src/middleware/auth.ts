/**
 * Authentication middleware.
 *
 * Token sources, in priority order:
 *   1. the `access_token` httpOnly cookie (browser clients);
 *   2. `Authorization: Bearer <token>` (the Android client, curl, tests).
 *
 * The Android client cannot read an httpOnly cookie, so the access token is
 * also returned in the JSON body by POST /api/auth/login — the cookie exists
 * only as a fallback for browser clients.
 *
 * Two checks beyond signature verification, both fail-closed:
 *   - the user row must still be ACTIVE;
 *   - the token's `tokenVersion` claim must equal `users.token_version`, so
 *     logout / password rotation invalidates EVERY previously issued access
 *     token without a session table.
 *
 * The role row is loaded in the SAME round-trip as the user (a nested `select`),
 * so authorization never costs a second query per request.
 */
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { UnauthorizedError } from '../config/errors';
import { prisma } from '../config/database';

export interface SessionUser {
  id: number;
  name: string;
  /** Login identity; NULL on rows that predate the username migration. */
  username: string | null;
  /** Optional — a counter-provisioned cashier has no address. */
  email: string | null;
  /** NULL = central office (no branch). */
  branchId: number | null;
  roleId: number | null;
  /** Replaces any `role === 'SUPER_ADMIN'` name comparison. */
  isSuper: boolean;
  /** ALL = no data filtering, BRANCH = filter by this user's branchId. */
  scopeType: 'ALL' | 'BRANCH';
  /** Mirrors users.token_version at verification time. */
  tokenVersion: number;
}

/** Claims carried by an access token. Deliberately minimal and not authoritative. */
export interface AccessTokenPayload {
  id: number;
  type: 'access';
  tokenVersion: number;
}

export const COOKIE_NAME = 'access_token';

export const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
};

/** Cookie first, then the Authorization header. */
function extractToken(req: Request): string | null {
  const fromCookie = req.cookies?.[COOKIE_NAME];
  if (typeof fromCookie === 'string' && fromCookie.length > 0) return fromCookie;

  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim() || null;

  return null;
}

export const authenticate = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // Idempotent: several guards compose `authenticate` (checkPermission does,
    // and resolveScope does), and Express flattens them into one chain. The
    // second call must be a no-op rather than a second identical DB query.
    if (req.user) return next();

    const token = extractToken(req);
    if (!token) {
      throw new UnauthorizedError('Authentication token is missing');
    }

    let payload: AccessTokenPayload;
    try {
      payload = jwt.verify(token, env.JWT_SECRET) as AccessTokenPayload;
    } catch {
      throw new UnauthorizedError('Access token is invalid or has expired');
    }

    // A refresh token is signed with a different secret, but check the claim
    // anyway: fail closed if the token is not an access token.
    if (payload.type !== 'access' || typeof payload.id !== 'number') {
      throw new UnauthorizedError('Access token is invalid or has expired');
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.id },
      select: {
        id: true,
        name: true,
        username: true,
        email: true,
        branchId: true,
        roleId: true,
        status: true,
        tokenVersion: true,
        // The role row travels with the user: one query decides both
        // authorization (isSuper) and data scope (scopeType).
        roleRef: { select: { isSuper: true, scopeType: true } },
      },
    });

    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedError('This account is inactive or no longer exists');
    }

    // Strict equality on purpose: a token minted before the last logout /
    // rotation carries an older version (or none at all) and must be refused.
    if (payload.tokenVersion !== user.tokenVersion) {
      throw new UnauthorizedError('This session is no longer valid — please sign in again');
    }

    req.user = {
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      branchId: user.branchId,
      roleId: user.roleId,
      // FAIL CLOSED: a user with no linked role is NOT super and gets the
      // narrower BRANCH scope, so a half-provisioned row can never grant more
      // than it should.
      isSuper: user.roleRef?.isSuper ?? false,
      scopeType: user.roleRef?.scopeType ?? 'BRANCH',
      tokenVersion: user.tokenVersion,
    };

    next();
  } catch (err) {
    if (err instanceof UnauthorizedError) return next(err);
    next(new UnauthorizedError('Access token is invalid or has expired'));
  }
};

// `requireRole(roleName)` deliberately does NOT exist here. Gating on a role
// NAME cannot express a user-defined role. Use `checkPermission(menu, action)`
// for authorization, `req.user.isSuper` for the superadmin bypass, and
// `resolveScope` for data scoping.
