import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError } from '../../config/errors';
import {
  CUSTOMER_SORT_FIELDS,
  CreateCustomerInput,
  CustomerListResult,
  CustomerRecord,
  CustomerStatus,
  UpdateCustomerInput,
} from '../../domain/customers/entity';
import { CustomerRepository } from '../../domain/customers/repository';
import { nextCustomerCode } from './customerCode';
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
    throw new ConflictError('A customer with that code already exists in this branch');
  }
  throw err;
}

export class PrismaCustomerRepository implements CustomerRepository {
  async findScoped(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<CustomerListResult> {
    // `sort` comes from the query string and is interpolated into a Prisma
    // orderBy key, so it is clamped to this table's sortable columns first.
    const scoped = clampSortField(params, CUSTOMER_SORT_FIELDS, 'name');

    // ── THE TENANT MAPPING ──────────────────────────────────────────────────
    // `req.baseWhere = { branchId: 4 }` is the session-derived selector; on this
    // table it lands on the table's OWN `branch_id` column. This is the only
    // place tenancy becomes SQL for customers — a handler never builds it.
    // ────────────────────────────────────────────────────────────────────────
    const scopeWhere: Record<string, unknown> = {};
    if (typeof scope.branchId === 'number') scopeWhere.branchId = scope.branchId;

    // Wave 11: `?isMember=true|false` — a BOOLEAN filter must never reach
    // `buildWhereFilter` as the raw string 'true' (the numeric conversion in
    // `parsePagination` keeps it a string, and Prisma would 400 on the type
    // mismatch — the same lesson as the Wave-6 promo status filter). Consume
    // it here, translate it, then set the where key explicitly AFTER
    // `buildWhereFilter`. Any other value is ignored so the list stays the
    // unfiltered default.
    let memberFilter: boolean | undefined;
    if (scoped.filters && 'isMember' in scoped.filters) {
      const rawMember = String(scoped.filters.isMember ?? '').toLowerCase();
      delete scoped.filters.isMember;
      if (rawMember === 'true' || rawMember === 'false') {
        memberFilter = rawMember === 'true';
      }
    }

    // Default list = ACTIVE only. `status` IS a whitelisted client filter here
    // (unlike branches), so `?status=INACTIVE` is the documented way to see
    // retired rows; the value is re-validated below so a typo cannot reach the
    // enum column and blow up as a 500.
    const where = buildWhereFilter(scoped, { ...scopeWhere, status: 'ACTIVE' });
    if (memberFilter !== undefined) where.isMember = memberFilter;

    const requestedStatus = String(scoped.filters?.status ?? '').toUpperCase();
    if (FILTERABLE_STATUSES.has(requestedStatus)) {
      where.status = requestedStatus;
    } else if ('status' in where) {
      where.status = 'ACTIVE';
    }

    const [items, total] = await Promise.all([
      prisma.customer.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.customer.count({ where }),
    ]);

    return { items: items as CustomerRecord[], total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<CustomerRecord | null> {
    const where: Prisma.CustomerWhereInput = { id };

    // Same mapping as findScoped, so a cross-tenant id simply matches nothing
    // and the usecase reports 404.
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.customer.findFirst({ where });
    return (row as CustomerRecord | null) ?? null;
  }

  async create(input: CreateCustomerInput): Promise<CustomerRecord> {
    try {
      const row = await prisma.customer.create({
        data: {
          branchId: input.branchId,
          // Optional since the server can generate it: default here is a
          // placeholder the usecase never relies on (it always supplies a
          // code — explicit or generated — before calling create).
          code: input.code ?? '',
          name: input.name,
          phone: input.phone ?? null,
          address: input.address ?? null,
          notes: input.notes ?? null,
          status: 'ACTIVE',
          isMember: input.isMember ?? false,
        },
      });
      return row as CustomerRecord;
    } catch (err) {
      translateUniqueViolation(err);
    }
  }

  async update(id: number, input: UpdateCustomerInput): Promise<CustomerRecord> {
    try {
      const row = await prisma.customer.update({
        where: { id },
        data: {
          // `null` never reaches Prisma: the domain type allows it so the
          // usecase can say "the form sent null", and the column is NOT NULL,
          // so a null here means "leave the code alone" — same as absent.
          ...(input.code != null ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.address !== undefined ? { address: input.address } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...(input.isMember !== undefined ? { isMember: input.isMember } : {}),
        },
      });
      return row as CustomerRecord;
    } catch (err) {
      translateUniqueViolation(err);
    }
  }

  async setStatus(id: number, status: CustomerStatus): Promise<CustomerRecord> {
    const row = await prisma.customer.update({ where: { id }, data: { status } });
    return row as CustomerRecord;
  }

  async existsByCode(branchId: number, code: string, exceptId?: number): Promise<boolean> {
    const found = await prisma.customer.findFirst({
      where: {
        branchId,
        code,
        ...(exceptId !== undefined ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    return found !== null;
  }

  async nextFreeCode(branchId: number): Promise<string> {
    // One allocator for both minting flows — see `customerCode.ts`. This method
    // exists so the domain port stays the same; the rule lives in the module.
    return nextCustomerCode(prisma, branchId);
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const customerRepository = new PrismaCustomerRepository();
