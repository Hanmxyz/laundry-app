/**
 * Prisma implementation of `AuthRepository`. This is one of only two layers
 * allowed to touch PrismaClient (the other is src/middleware/).
 */
import { prisma } from '../../config/database';
import { AuthRepository } from '../../domain/auth/repository';
import { AuthUser, BranchOption, RoleSummary, ScopeType, UserWithSecret } from '../../domain/auth/entity';

/** Columns read for authentication. `password`/`refresh_token` are read here and nowhere else. */
const USER_SELECT = {
  id: true,
  name: true,
  username: true,
  email: true,
  branchId: true,
  roleId: true,
  status: true,
  tokenVersion: true,
  refreshToken: true,
  password: true,
  branch: { select: { id: true, code: true, name: true } },
  roleRef: { select: { id: true, name: true, isSuper: true, scopeType: true } },
} as const;

type SelectedUser = {
  id: number;
  name: string;
  username: string | null;
  email: string | null;
  branchId: number | null;
  roleId: number | null;
  status: string;
  tokenVersion: number;
  refreshToken: string | null;
  password: string;
  branch: BranchOption | null;
  roleRef: RoleSummary | null;
};

export class PrismaAuthRepository implements AuthRepository {
  async findUserByEmail(email: string): Promise<UserWithSecret | null> {
    const row = await prisma.user.findUnique({ where: { email }, select: USER_SELECT });
    return row ? toUserWithSecret(row) : null;
  }

  /**
   * The identity a cashier actually has. `username` is UNIQUE, so this is the
   * same single-row lookup `findUserByEmail` performs — no scan, no fallback
   * chain, and no chance of two accounts answering one identifier.
   */
  async findUserByUsername(username: string): Promise<UserWithSecret | null> {
    const row = await prisma.user.findUnique({ where: { username }, select: USER_SELECT });
    return row ? toUserWithSecret(row) : null;
  }

  async findUserById(id: number): Promise<UserWithSecret | null> {
    const row = await prisma.user.findUnique({ where: { id }, select: USER_SELECT });
    return row ? toUserWithSecret(row) : null;
  }

  async saveRefreshToken(userId: number, token: string): Promise<void> {
    await prisma.user.update({ where: { id: userId }, data: { refreshToken: token } });
  }

  async clearRefreshTokenAndBumpVersion(userId: number): Promise<void> {
    await prisma.user.update({
      where: { id: userId },
      data: { refreshToken: null, tokenVersion: { increment: 1 } },
    });
  }

  async findRefreshToken(userId: number): Promise<string | null> {
    const row = await prisma.user.findUnique({
      where: { id: userId },
      select: { refreshToken: true },
    });
    return row?.refreshToken ?? null;
  }

  /**
   * Hash + version bump in a SINGLE update. Two updates would leave a window in
   * which the new password is stored but the old tokens still verify.
   */
  async changePassword(userId: number, hash: string): Promise<void> {
    await prisma.user.update({
      where: { id: userId },
      data: { password: hash, tokenVersion: { increment: 1 } },
    });
  }

  async listActiveBranches(): Promise<BranchOption[]> {
    return prisma.branch.findMany({
      where: { status: 'ACTIVE' },
      select: { id: true, code: true, name: true },
      orderBy: { id: 'asc' },
    });
  }

  async findBranchById(id: number): Promise<BranchOption | null> {
    return prisma.branch.findUnique({
      where: { id },
      select: { id: true, code: true, name: true },
    });
  }
}

/**
 * Flatten the joined row into the domain shape, applying the fail-closed
 * defaults in ONE place: no role row means isSuper = false and scope BRANCH.
 */
function toUserWithSecret(row: SelectedUser): UserWithSecret {
  const scopeType: ScopeType = row.roleRef?.scopeType === 'ALL' ? 'ALL' : 'BRANCH';

  const user: AuthUser = {
    id: row.id,
    name: row.name,
    username: row.username,
    email: row.email,
    branchId: row.branchId,
    branch: row.branch,
    roleId: row.roleId,
    role: row.roleRef,
    isSuper: row.roleRef?.isSuper ?? false,
    scopeType,
  };

  return {
    ...user,
    password: row.password,
    status: row.status,
    refreshToken: row.refreshToken,
    tokenVersion: row.tokenVersion,
  };
}

/** Single instance shared by the HTTP layer. */
export const authRepository = new PrismaAuthRepository();
