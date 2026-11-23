import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError } from '../../config/errors';
import { UserRepository } from '../../domain/users/repository';
import {
  USER_SORT_FIELDS,
  CreateUserInput,
  RoleSummary,
  UserListResult,
  UserRecord,
} from '../../domain/users/entity';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

/**
 * The projection used by the read endpoints. `password` and `refreshToken` are
 * absent from the `select`, so they are never fetched from MySQL — the safe
 * shape is enforced by the query, not by post-processing.
 */
const USER_LIST_SELECT = {
  id: true,
  branchId: true,
  employeeId: true,
  name: true,
  email: true,
  phone: true,
  status: true,
  roleId: true,
  createdAt: true,
  updatedAt: true,
  branch: { select: { id: true, code: true, name: true } },
  roleRef: { select: { id: true, name: true, isSuper: true, scopeType: true } },
} as const;

type UserRow = Prisma.UserGetPayload<{ select: typeof USER_LIST_SELECT }>;

function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    branchId: row.branchId,
    employeeId: row.employeeId,
    name: row.name,
    email: row.email,
    phone: row.phone,
    status: row.status,
    roleId: row.roleId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    branch: row.branch,
    role: row.roleRef,
  };
}

export class PrismaUserRepository implements UserRepository {
  async findScoped(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<UserListResult> {
    const scoped = clampSortField(params, USER_SORT_FIELDS, 'id');

    // The scope goes in as the BASE where-clause. `branchId` is not in the
    // filter whitelist (see USER_FILTER_FIELDS), so a client cannot merge a
    // branchId filter on top of it and widen its own view.
    const where = buildWhereFilter(scoped, { ...scope });

    const [rows, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: USER_LIST_SELECT,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.user.count({ where }),
    ]);

    return { items: rows.map(mapUser), total };
  }

  async create(input: CreateUserInput): Promise<UserRecord> {
    try {
      const row = await prisma.user.create({
        data: {
          name: input.name,
          email: input.email,
          password: input.password,
          phone: input.phone ?? null,
          roleId: input.roleId,
          branchId: input.branchId,
          status: 'ACTIVE',
        },
        select: USER_LIST_SELECT,
      });
      return mapUser(row);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictError('A user with that email address already exists');
      }
      throw err;
    }
  }

  async findById(id: number): Promise<UserRecord | null> {
    const row = await prisma.user.findUnique({ where: { id }, select: USER_LIST_SELECT });
    return row ? mapUser(row) : null;
  }

  async setStatus(id: number, status: 'ACTIVE' | 'INACTIVE'): Promise<UserRecord> {
    const row = await prisma.user.update({
      where: { id },
      data: { status },
      select: USER_LIST_SELECT,
    });
    return mapUser(row);
  }

  async updatePassword(id: number, hash: string): Promise<void> {
    await prisma.user.update({ where: { id }, data: { password: hash } });
  }

  async incrementTokenVersion(id: number): Promise<void> {
    await prisma.user.update({ where: { id }, data: { tokenVersion: { increment: 1 } } });
  }

  async countActiveByBranch(branchId: number): Promise<number> {
    return prisma.user.count({ where: { branchId, status: 'ACTIVE' } });
  }

  async findRoleByName(name: string): Promise<RoleSummary | null> {
    return prisma.role.findUnique({
      where: { name },
      select: { id: true, name: true, isSuper: true, scopeType: true },
    });
  }

  async findRoleById(id: number): Promise<RoleSummary | null> {
    return prisma.role.findUnique({
      where: { id },
      select: { id: true, name: true, isSuper: true, scopeType: true },
    });
  }

  async existsByEmail(email: string, exceptId?: number): Promise<boolean> {
    const row = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }
}

export const userRepository = new PrismaUserRepository();
