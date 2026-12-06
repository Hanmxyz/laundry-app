import { BranchOption, UserWithSecret } from './entity';

/**
 * Persistence contract for the auth module. The usecase depends on this
 * interface only — never on Prisma.
 */
export interface AuthRepository {
  /** Full row including the password hash and refresh token. */
  findUserByEmail(email: string): Promise<UserWithSecret | null>;
  /** Full row including the password hash and refresh token. */
  findUserByUsername(username: string): Promise<UserWithSecret | null>;
  /** Full row including the password hash and refresh token. */
  findUserById(id: number): Promise<UserWithSecret | null>;
  saveRefreshToken(userId: number, token: string): Promise<void>;
  /**
   * Clears the stored refresh token AND increments `token_version`. Bumping the
   * version is what invalidates every access token already in the wild — the
   * stored refresh token alone would only kill the refresh path.
   */
  clearRefreshTokenAndBumpVersion(userId: number): Promise<void>;
  findRefreshToken(userId: number): Promise<string | null>;
  /** Every ACTIVE branch — the central office's profile list. */
  listActiveBranches(): Promise<BranchOption[]>;
  findBranchById(id: number): Promise<BranchOption | null>;
}
