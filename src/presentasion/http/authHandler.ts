/**
 * HTTP layer for /api/auth. Wires the usecase to its Prisma repository and
 * translates the result into the shared response envelope.
 */
import { Request, Response, NextFunction } from 'express';
import { AuthUsecase } from '../../domain/auth/usecase';
import { authRepository } from '../../data/db/authRepository';
import { successResponse } from '../../utils/response';
import { UnauthorizedError } from '../../config/errors';
import { COOKIE_NAME, COOKIE_OPTIONS } from '../../middleware/auth';

const authUsecase = new AuthUsecase(authRepository);

export const login = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const result = await authUsecase.login(req.body);

    // The cookie is a FALLBACK for browser clients only. The Android client
    // cannot read an httpOnly cookie, so the access token MUST also travel in
    // the JSON body (see `token` below).
    res.cookie(COOKIE_NAME, result.token, COOKIE_OPTIONS);

    return void successResponse(
      res,
      {
        token: result.token,
        refreshToken: result.refreshToken,
        user: result.user,
        branches: result.branches,
      },
      'Login successful'
    );
  } catch (err) {
    next(err);
  }
};

export const refresh = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const result = await authUsecase.refresh(req.body.refreshToken);
    res.cookie(COOKIE_NAME, result.token, COOKIE_OPTIONS);
    return void successResponse(res, { token: result.token }, 'Access token refreshed');
  } catch (err) {
    next(err);
  }
};

export const logout = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.user) throw new UnauthorizedError();
    await authUsecase.logout(req.user.id);
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return void successResponse(res, null, 'Logout successful');
  } catch (err) {
    next(err);
  }
};

export const getMe = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.user) throw new UnauthorizedError();
    const result = await authUsecase.me(req.user.id);
    return void successResponse(res, { user: result.user, branches: result.branches }, 'Session profile');
  } catch (err) {
    next(err);
  }
};

/**
 * Self-service password change. The caller is taken from the SESSION, never from
 * the body: an `id` field would turn this into an unauthenticated reset for any
 * account whose current password an attacker happens to know.
 */
export const changePassword = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (!req.user) throw new UnauthorizedError();
    const result = await authUsecase.changePassword(req.user.id, req.body);

    // Same cookie as login: a browser client that authenticated by cookie stays
    // authenticated, now with the replacement token.
    res.cookie(COOKIE_NAME, result.token, COOKIE_OPTIONS);

    return void successResponse(
      res,
      { token: result.token, refreshToken: result.refreshToken },
      'Password changed successfully'
    );
  } catch (err) {
    next(err);
  }
};
