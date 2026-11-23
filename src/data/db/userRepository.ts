import { prisma } from '../../config/database';
import { UserRepository } from '../../domain/users/repository';
import { USER_SORT_FIELDS, UserListResult, UserRecord } from '../../domain/users/entity';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

/**
 * The projection used by the list endpoint. `password` and `refreshToken` are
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

    const items: UserRecord[] = rows.map((row) => ({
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
    }));

    return { items, total };
  }
}

export const userRepository = new PrismaUserRepository();
