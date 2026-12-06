/**
 * Auth module types. Runtime-free: no Prisma, no Express.
 */

/** A branch the client may render in its branch switcher / profile list. */
export interface BranchOption {
  id: number;
  code: string;
  name: string;
}

export interface RoleSummary {
  id: number;
  name: string;
  isSuper: boolean;
  scopeType: ScopeType;
}

export type ScopeType = 'ALL' | 'BRANCH';

/**
 * The session profile returned by login / me. NEVER carries `password` or
 * `refresh_token` — those exist only on `UserWithSecret`, which never leaves the
 * data layer.
 */
export interface AuthUser {
  id: number;
  name: string;
  /** Login identity. NULL on rows that predate the username migration. */
  username: string | null;
  /** Optional: a cashier provisioned at the counter has no address. */
  email: string | null;
  branchId: number | null;
  branch: BranchOption | null;
  roleId: number | null;
  role: RoleSummary | null;
  isSuper: boolean;
  scopeType: ScopeType;
}

/** What the repository reads for authentication. Contains secrets by design. */
export interface UserWithSecret extends AuthUser {
  password: string;
  status: string;
  refreshToken: string | null;
  tokenVersion: number;
}

export interface LoginRequest {
  /** At least one of the two identities is required; `username` wins when both are sent. */
  username?: string;
  email?: string;
  password: string;
}

/** The login / refresh response payload. `token` is in the BODY on purpose. */
export interface LoginResult {
  token: string;
  refreshToken: string;
  user: AuthUser;
  branches: BranchOption[];
}

export interface MeResult {
  user: AuthUser;
  branches: BranchOption[];
}

export interface RefreshResult {
  token: string;
}

/**
 * The cashier's own door: prove the current password, choose a new one.
 *
 * Deliberately NOT `ResetPasswordCommand` — that one is the operator's door and
 * carries no proof of ownership. Here the proof IS the payload.
 */
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/**
 * A fresh pair, because the change bumps `token_version`: the caller must not be
 * logged out by its own action, so it is handed the replacement immediately.
 */
export interface ChangePasswordResult {
  token: string;
  refreshToken: string;
}

/** Claims of an access token. */
export interface AccessTokenClaims {
  id: number;
  type: 'access';
  tokenVersion: number;
}

/** Claims of a refresh token. */
export interface RefreshTokenClaims {
  id: number;
  type: 'refresh';
}
