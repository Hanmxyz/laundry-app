import { prisma } from '../../config/database';
import { ServiceRepository } from '../../domain/services/repository';
import {
  CreateServiceInput,
  SERVICE_SORT_FIELDS,
  ServiceListOptions,
  ServiceListResult,
  ServiceRecord,
  ServiceStatus,
  UpdateServiceInput,
} from '../../domain/services/entity';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

/** The shape Prisma returns for a `services` row (price is a Decimal object). */
interface ServiceRow {
  id: number;
  code: string;
  name: string;
  unitType: string;
  category: string;
  price: { toString(): string };
  branchId: number | null;
  isActive: boolean;
  tracksStock: boolean;
  minStock: number;
  coinOut: number;
  durationMin: number;
  sortOrder: number;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * DECIMAL(14,2) is serialized as a STRING. Handing a float to the Android client
 * (or to JSON.stringify) loses cents; a string keeps the exact value the
 * database holds.
 */
function toRecord(row: ServiceRow): ServiceRecord {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    unitType: row.unitType,
    category: row.category,
    price: row.price.toString(),
    branchId: row.branchId,
    isActive: row.isActive,
    tracksStock: row.tracksStock,
    minStock: row.minStock,
    coinOut: row.coinOut,
    durationMin: row.durationMin,
    sortOrder: row.sortOrder,
    description: row.description,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** `?isActive=` arrives as a string from the query string — normalize it. */
function parseIsActive(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === true || raw === 1 || raw === 'true' || raw === '1') return true;
  if (raw === false || raw === 0 || raw === 'false' || raw === '0') return false;
  return undefined;
}

export class PrismaServiceRepository implements ServiceRepository {
  async findMany(
    params: PaginationParams,
    branchVisibility?: number,
    options?: ServiceListOptions
  ): Promise<ServiceListResult> {
    const scoped = clampSortField(params, SERVICE_SORT_FIELDS, 'id');

    // Active services only by default. `isActive` is whitelisted, so
    // `?isActive=false` merges on top of this base and narrows to retired rows.
    // `includeInactive` drops the base clause entirely, which is the only way to
    // get BOTH states in one page — an exact-match filter cannot express "any".
    const includeInactive = options?.includeInactive === true;
    const where = buildWhereFilter(scoped, includeInactive ? {} : { isActive: true });

    // Phase 3C branch visibility: a BRANCH-scoped caller sees the GLOBAL
    // catalogue (branch_id null) + its OWN rows — never another branch's.
    if (branchVisibility !== undefined) {
      where.OR = [{ branchId: null }, { branchId: branchVisibility }];
    }

    const requested = parseIsActive(
      params.filters?.isActive ?? params.filters?.isactive
    );
    if (requested !== undefined) where.isActive = requested;

    const [items, total] = await Promise.all([
      prisma.service.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.service.count({ where }),
    ]);

    return { items: items.map((row) => toRecord(row as ServiceRow)), total };
  }

  async findById(id: number): Promise<ServiceRecord | null> {
    const row = await prisma.service.findUnique({ where: { id } });
    return row ? toRecord(row as ServiceRow) : null;
  }

  async create(input: CreateServiceInput): Promise<ServiceRecord> {
    const row = await prisma.service.create({
      data: {
        code: input.code,
        name: input.name,
        unitType: input.unitType,
        category: input.category,
        // toFixed(2) keeps the DECIMAL(14,2) scale instead of relying on float
        // formatting.
        price: input.price.toFixed(2),
        // Phase 3C: NULL = global catalogue row, non-null = a branch's own
        // private service. The value is derived from the session scope.
        branchId: input.branchId ?? null,
        description: input.description ?? null,
        isActive: true,
        tracksStock: input.tracksStock ?? false,
        minStock: input.minStock ?? 0,
        coinOut: input.coinOut ?? 0,
        durationMin: input.durationMin ?? 0,
        sortOrder: input.sortOrder ?? 0,
      },
    });
    return toRecord(row as ServiceRow);
  }

  async update(id: number, input: UpdateServiceInput, actorId?: number | null): Promise<ServiceRecord> {
    // A base-price change is HISTORY the moment it lands, so the update and its
    // price_histories row (branch_id NULL — a base change affects every branch)
    // commit in ONE transaction. An update without its history row would be a
    // bug, not a rounding note.
    return prisma.$transaction(async (tx) => {
      if (input.price !== undefined) {
        const existing = await tx.service.findUnique({
          where: { id },
          select: { price: true },
        });

        const oldPrice = existing ? existing.price.toString() : null;
        const newPrice = input.price.toFixed(2);

        // A price that did not move writes no history row — a zero-change entry
        // would claim the price changed when it did not (the same rule as a
        // stock count).
        if (oldPrice === null || oldPrice !== newPrice) {
          await tx.priceHistory.create({
            data: {
              serviceId: id,
              branchId: null,
              oldPrice,
              newPrice,
              changedBy: actorId ?? null,
            },
          });
        }
      }

      const row = await tx.service.update({
        where: { id },
        data: {
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.unitType !== undefined ? { unitType: input.unitType } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
          ...(input.price !== undefined ? { price: input.price.toFixed(2) } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.tracksStock !== undefined ? { tracksStock: input.tracksStock } : {}),
          ...(input.minStock !== undefined ? { minStock: input.minStock } : {}),
          ...(input.coinOut !== undefined ? { coinOut: input.coinOut } : {}),
          ...(input.durationMin !== undefined ? { durationMin: input.durationMin } : {}),
          ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        },
      });
      return toRecord(row as ServiceRow);
    });
  }

  async setStatus(id: number, status: ServiceStatus): Promise<ServiceRecord> {
    const row = await prisma.service.update({
      where: { id },
      data: { isActive: status === 'ACTIVE' },
    });
    return toRecord(row as ServiceRow);
  }

  async existsByCode(code: string, exceptId?: number): Promise<boolean> {
    const row = await prisma.service.findUnique({ where: { code }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }
}

export const servicesRepository = new PrismaServiceRepository();
