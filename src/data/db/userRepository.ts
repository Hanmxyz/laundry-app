import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError } from '../../config/errors';
import { UserRepository } from '../../domain/users/repository';
import { uniqueConstraintIndex } from './prismaUnique';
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
 *
 * Exported because `employeeRepository.createWithAccount` inserts a user in its
 * own transaction and must return the SAME safe shape. One projection, one
 * mapper: a second copy would drift the moment a column is added.
 */
export const USER_LIST_SELECT = {
  id: true,
  branchId: true,
  employeeId: true,
  name: true,
  username: true,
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

export function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    branchId: row.branchId,
    employeeId: row.employeeId,
    name: row.name,
    username: row.username,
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
          username: input.username,
          email: input.email,
          password: input.password,
          phone: input.phone ?? null,
          roleId: input.roleId,
          branchId: input.branchId,
          // `users.employee_id` is UNIQUE, so this is the one-column link
          // between a login and the payroll row it belongs to. NULL for an
          // account that is not tied to an employee (the normal case).
          employeeId: input.employeeId ?? null,
          status: 'ACTIVE',
        },
        select: USER_LIST_SELECT,
      });
      return mapUser(row);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // Four UNIQUE columns can collide here. Naming the RIGHT one matters:
        // a duplicate employee link is a 409 the operator can fix by editing the
        // form, while a duplicate email is a different mistake entirely. The
        // employee_id race (two creates for one employee) is a plain 409, never
        // a 500 — the UNIQUE index is what actually enforces one login per
        // employee.
        //
        // The index name comes from `uniqueConstraintIndex`, NOT from
        // `meta.target`: Prisma 7 with the MariaDB adapter reports
        // `meta.driverAdapterError.cause.constraint.index` and leaves `target`
        // empty, which is why this branch used to always answer "duplicate
        // email" regardless of the real collision.
        const index = uniqueConstraintIndex(err);
        if (/employee_id/.test(index)) {
          throw new ConflictError('That employee already has a login account');
        }
        if (/phone/.test(index)) {
          throw new ConflictError('A user with that phone number already exists');
        }
        if (/username/.test(index)) {
          throw new ConflictError('That username is already taken');
        }
        throw new ConflictError('A user with that email address already exists');
      }
      throw err;
    }
  }

  /**
   * Employee lookup for the optional `employeeId` link on POST /api/users.
   *
   * `branchId` is the caller's EFFECTIVE branch (session-derived): when present
   * the lookup is confined to it, so an employee from another tenant resolves to
   * `null` and the usecase answers 404 — never 403, which would confirm the id
   * exists elsewhere. `null` means an ALL-scoped caller with no branch selected;
   * the employee's own branch then decides where the account lands.
   *
   * `name` and `phone` are selected because the employee is authoritative for
   * them on this door — see `CreateUserUsecase`.
   */
  async findEmployeeForLink(
    employeeId: number,
    branchId: number | null
  ): Promise<{ id: number; branchId: number; name: string; phone: string | null } | null> {
    const row = await prisma.employee.findFirst({
      where: {
        id: employeeId,
        ...(branchId !== null ? { branchId } : {}),
      },
      select: { id: true, branchId: true, name: true, phone: true },
    });
    return row;
  }

  /** `users.employee_id` is UNIQUE: one login per employee, probed before the insert. */
  async existsByEmployeeId(employeeId: number): Promise<boolean> {
    const row = await prisma.user.findUnique({
      where: { employeeId },
      select: { id: true },
    });
    return row !== null;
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

  /** Same probe for the login identity itself. */
  async existsByUsername(username: string, exceptId?: number): Promise<boolean> {
    const row = await prisma.user.findUnique({ where: { username }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }
}

export const userRepository = new PrismaUserRepository();
