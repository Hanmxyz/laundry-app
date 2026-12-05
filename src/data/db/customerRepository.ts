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
          ...(input.code !== undefined ? { code: input.code } : {}),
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
    // Same lookup as the orderRepository becomeMember walk-in flow: the
    // highest CUST-* code in THIS branch (codes are unique per branch), the
    // numeric suffix parsed and incremented, padded to three digits. The
    // caller retries on P2002 — two devices may read the same MAX at once.
    // A branch may also hold EXPLICIT codes like `CUST-B19B92D1` (an
    // operator-typed code that merely happens to start with CUST-); those
    // sort AHEAD of the numeric series but carry no parsable suffix, so the
    // scan skips them instead of collapsing to CUST-001 and colliding.
    const candidates = await prisma.customer.findMany({
      where: { branchId, code: { startsWith: 'CUST-' } },
      orderBy: { code: 'desc' },
      select: { code: true },
      take: 50,
    });
    const numeric = candidates.find((row) => /^CUST-\d+$/.test(row.code));
    const lastSeq = numeric ? Number.parseInt(numeric.code.slice('CUST-'.length), 10) : 0;
    return `CUST-${String(lastSeq + 1).padStart(3, '0')}`;
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const customerRepository = new PrismaCustomerRepository();
