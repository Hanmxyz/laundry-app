/**
 * Auth usecase — logic only. It imports NO PrismaClient: persistence goes
 * through the `AuthRepository` interface, which the data layer implements.
 */
import jwt from 'jsonwebtoken';
import type { StringValue } from 'ms';
import bcrypt from 'bcrypt';
import { env } from '../../config/env';
import { UnauthorizedError, ValidationError } from '../../config/errors';
import { hashPassword } from '../../utils/password';
import { AuthRepository } from './repository';
import {
  AccessTokenClaims,
  AuthUser,
  BranchOption,
  ChangePasswordRequest,
  ChangePasswordResult,
  LoginRequest,
  LoginResult,
  MeResult,
  RefreshResult,
  RefreshTokenClaims,
  UserWithSecret,
} from './entity';

/**
 * The ONE message used for every rejected credential. It must not vary with
 * whether the identifier exists, whether the password matched, or whether the
 * row is inactive — otherwise the login endpoint becomes an
 * account-enumeration oracle.
 *
 * It names BOTH identities on purpose: a cashier logs in with a username and
 * would read "invalid email" as a bug in the app.
 */
const INVALID_CREDENTIALS = 'Invalid username/email or password';

export class AuthUsecase {
  constructor(private readonly repo: AuthRepository) {}

  async login(input: LoginRequest): Promise<LoginResult> {
    // `username` wins when both are sent: it is the identity this API creates,
    // and a client that fills both fields is asking to be taken at its newest
    // word. Resolution happens here, not in the repository, so the branch is
    // visible to whoever reads the login flow.
    const user = input.username
      ? await this.repo.findUserByUsername(input.username.trim().toLowerCase())
      : await this.repo.findUserByEmail((input.email as string).trim().toLowerCase());
    if (!user) throw new UnauthorizedError(INVALID_CREDENTIALS);

    const passwordMatches = await bcrypt.compare(input.password, user.password);
    if (!passwordMatches) throw new UnauthorizedError(INVALID_CREDENTIALS);

    // Checked AFTER the password: the caller has proved ownership of the
    // credentials by now, so naming the reason is not an enumeration leak.
    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedError('This account is inactive. Contact an administrator.');
    }

    const token = this.signAccessToken(user);
    const refreshToken = this.signRefreshToken(user.id);
    await this.repo.saveRefreshToken(user.id, refreshToken);

    return { token, refreshToken, user: this.toAuthUser(user), branches: await this.branchesFor(user) };
  }

  async refresh(refreshToken: string): Promise<RefreshResult> {
    let claims: RefreshTokenClaims;
    try {
      claims = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as RefreshTokenClaims;
    } catch {
      throw new UnauthorizedError('Refresh token is invalid or has expired');
    }

    if (claims.type !== 'refresh' || typeof claims.id !== 'number') {
      throw new UnauthorizedError('Refresh token is invalid or has expired');
    }

    // A refresh token only works while it is still the stored one; logout clears
    // it, so a captured token cannot outlive the session it was issued for.
    const stored = await this.repo.findRefreshToken(claims.id);
    if (!stored || stored !== refreshToken) {
      throw new UnauthorizedError('Refresh token has been revoked');
    }

    const user = await this.repo.findUserById(claims.id);
    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedError('This account is inactive or no longer exists');
    }

    return { token: this.signAccessToken(user) };
  }

  async logout(userId: number): Promise<void> {
    await this.repo.clearRefreshTokenAndBumpVersion(userId);
  }

  /**
   * POST /api/auth/change-password — the CASHIER's own door.
   *
   * This is NOT the administrative reset: it needs no `canUpdate` grant on any
   * menu, only a valid session, and it demands the CURRENT password as proof of
   * ownership. Without that proof a stolen device would be enough to lock the
   * real owner out of their own account.
   *
   * The session SURVIVES the change: the write bumps `token_version` (which is
   * what kills every access token issued before it, including the one this
   * request arrived on), and the caller is handed a fresh { token, refreshToken }
   * pair signed from the RE-READ row. Re-reading matters — signing from the row
   * loaded before the write would mint a token carrying the OLD version, which
   * the very next request would reject.
   */
  async changePassword(userId: number, input: ChangePasswordRequest): Promise<ChangePasswordResult> {
    const user = await this.repo.findUserById(userId);
    if (!user) throw new UnauthorizedError('This account is no longer available');

    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedError('This account is inactive. Contact an administrator.');
    }

    const currentMatches = await bcrypt.compare(input.currentPassword, user.password);
    // Named, not folded into a generic message: the caller already holds a valid
    // session for THIS account, so there is nothing left to enumerate.
    if (!currentMatches) throw new UnauthorizedError('Current password is incorrect');

    if (input.currentPassword === input.newPassword) {
      throw new ValidationError('New password must be different from the current password');
    }

    await this.repo.changePassword(userId, await hashPassword(input.newPassword));

    // Re-read so the token carries the version this write produced.
    const updated = await this.repo.findUserById(userId);
    if (!updated) throw new UnauthorizedError('This account is no longer available');

    const token = this.signAccessToken(updated);
    const refreshToken = this.signRefreshToken(updated.id);
    await this.repo.saveRefreshToken(updated.id, refreshToken);

    return { token, refreshToken };
  }

  async me(userId: number): Promise<MeResult> {
    const user = await this.repo.findUserById(userId);
    if (!user) throw new UnauthorizedError('This account is no longer available');
    return { user: this.toAuthUser(user), branches: await this.branchesFor(user) };
  }

  /**
   * The branch switcher's contents.
   *
   * scope_type = ALL  -> every ACTIVE branch (the central office views them all).
   * scope_type BRANCH -> only the user's own branch, or an EMPTY list when the
   *                      account has none. A branch user is never handed the
   *                      full profile list.
   */
  private async branchesFor(user: UserWithSecret): Promise<BranchOption[]> {
    if (user.scopeType === 'ALL') {
      return this.repo.listActiveBranches();
    }
    if (user.branchId == null) return [];

    const own = await this.repo.findBranchById(user.branchId);
    return own ? [own] : [];
  }

  private signAccessToken(user: UserWithSecret): string {
    const claims: AccessTokenClaims = {
      id: user.id,
      type: 'access',
      // Bound into the token so logout / rotation can invalidate it later.
      tokenVersion: user.tokenVersion,
    };
    return jwt.sign(claims, env.JWT_SECRET, {
      expiresIn: env.JWT_EXPIRES_IN as StringValue,
    });
  }

  private signRefreshToken(userId: number): string {
    const claims: RefreshTokenClaims = { id: userId, type: 'refresh' };
    return jwt.sign(claims, env.JWT_REFRESH_SECRET, {
      expiresIn: env.JWT_REFRESH_EXPIRES_IN as StringValue,
    });
  }

  /**
   * Drop every secret before the profile can reach a response body. This is the
   * single choke point that guarantees `password` and `refresh_token` are never
   * serialized.
   */
  private toAuthUser(user: UserWithSecret): AuthUser {
    return {
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      branchId: user.branchId,
      branch: user.branch,
      roleId: user.roleId,
      role: user.role,
      isSuper: user.isSuper,
      scopeType: user.scopeType,
    };
  }
}
