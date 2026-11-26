import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError } from '../../config/errors';
import {
  CreateEmployeeInput,
  EmployeeListResult,
  EmployeeRecord,
  EmployeeStatus,
  EMPLOYEE_SORT_FIELDS,
  UpdateEmployeeInput,
} from '../../domain/employees/entity';
import { EmployeeRepository } from '../../domain/employees/repository';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

/** Statuses a `?status=` filter may legitimately name. Anything else is ignored. */
const FILTERABLE_STATUSES = new Set(['ACTIVE', 'INACTIVE', 'PENDING']);

/** Turn a MySQL unique-constraint failure into the 409 the API contract promises. */
function translateUniqueViolation(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    throw new ConflictError('An employee with that code already exists in this branch');
  }
  throw err;
}

export class PrismaEmployeeRepository implements EmployeeRepository {
  async findScoped(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<EmployeeListResult> {
    // `sort` comes from the query string and is interpolated into a Prisma
    // orderBy key, so it is clamped to this table's sortable columns first.
    const scoped = clampSortField(params, EMPLOYEE_SORT_FIELDS, 'name');

    // ── THE TENANT MAPPING ──────────────────────────────────────────────────
    // `req.baseWhere = { branchId: 4 }` is the session-derived selector; on this
    // table it lands on the table's OWN `branch_id` column. This is the only
    // place tenancy becomes SQL for employees — a handler never builds it.
    // ────────────────────────────────────────────────────────────────────────
    const scopeWhere: Record<string, unknown> = {};
    if (typeof scope.branchId === 'number') scopeWhere.branchId = scope.branchId;

    // Default list = ACTIVE only; `?status=INACTIVE` reopens retired rows. The
    // value is re-validated so a typo cannot reach the enum column as a 500.
    const where = buildWhereFilter(scoped, { ...scopeWhere, status: 'ACTIVE' });

    const requestedStatus = String(scoped.filters?.status ?? '').toUpperCase();
    if (FILTERABLE_STATUSES.has(requestedStatus)) {
      where.status = requestedStatus;
    } else if ('status' in where) {
      where.status = 'ACTIVE';
    }

    const [items, total] = await Promise.all([
      prisma.employee.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.employee.count({ where }),
    ]);

    return { items: items as EmployeeRecord[], total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<EmployeeRecord | null> {
    const where: Prisma.EmployeeWhereInput = { id };

    // Same mapping as findScoped: a cross-tenant id matches nothing -> 404.
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.employee.findFirst({ where });
    return (row as EmployeeRecord | null) ?? null;
  }

  async create(input: CreateEmployeeInput): Promise<EmployeeRecord> {
    try {
      const row = await prisma.employee.create({
        data: {
          branchId: input.branchId,
          code: input.code,
          name: input.name,
          phone: input.phone ?? null,
          address: input.address ?? null,
          position: input.position ?? null,
          joinedAt: input.joinedAt ?? null,
          status: 'ACTIVE',
        },
      });
      return row as EmployeeRecord;
    } catch (err) {
      translateUniqueViolation(err);
    }
  }

  async update(id: number, input: UpdateEmployeeInput): Promise<EmployeeRecord> {
    try {
      const row = await prisma.employee.update({
        where: { id },
        data: {
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.address !== undefined ? { address: input.address } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          ...(input.joinedAt !== undefined ? { joinedAt: input.joinedAt } : {}),
        },
      });
      return row as EmployeeRecord;
    } catch (err) {
      translateUniqueViolation(err);
    }
  }

  async setStatus(id: number, status: EmployeeStatus): Promise<EmployeeRecord> {
    const row = await prisma.employee.update({ where: { id }, data: { status } });
    return row as EmployeeRecord;
  }

  async existsByCode(branchId: number, code: string, exceptId?: number): Promise<boolean> {
    const found = await prisma.employee.findFirst({
      where: {
        branchId,
        code,
        ...(exceptId !== undefined ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    return found !== null;
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const employeeRepository = new PrismaEmployeeRepository();
