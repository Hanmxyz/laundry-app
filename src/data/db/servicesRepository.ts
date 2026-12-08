import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { NotFoundError, ValidationError } from '../../config/errors';
import { ServiceRepository } from '../../domain/services/repository';
import {
  ArchiveServiceResult,
  CreateServiceInput,
  CreateServiceResult,
  InitialStockResult,
  SERVICE_SORT_FIELDS,
  ServiceListOptions,
  ServiceListResult,
  ServiceRecord,
  ServiceStatus,
  ServiceStatusValue,
  ServiceUsageCounts,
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
  archivedAt: Date | null;
  archivedBy: number | null;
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
    archivedAt: row.archivedAt,
    archivedBy: row.archivedBy,
    status: deriveStatus(row.archivedAt, row.isActive),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** ARCHIVED wins over INACTIVE: a deleted row is never merely "retired". */
function deriveStatus(archivedAt: Date | null, isActive: boolean): ServiceStatusValue {
  if (archivedAt !== null) return 'ARCHIVED';
  return isActive ? 'ACTIVE' : 'INACTIVE';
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
    // `includeInactive` drops the is_active clause entirely, which is the only
    // way to get BOTH states in one page — an exact-match filter cannot express
    // "any".
    //
    // ARCHIVED rows are NOT "inactive": they are DELETED, so `includeInactive`
    // must not surface them. Only `includeArchived` (an audit/trash screen)
    // drops the `archivedAt: null` clause.
    const includeInactive = options?.includeInactive === true;
    const includeArchived = options?.includeArchived === true;
    const where = buildWhereFilter(
      scoped,
      includeArchived ? {} : includeInactive ? { archivedAt: null } : { isActive: true, archivedAt: null }
    );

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

  /**
   * Create the service row — and, when `initialStock` lines are present, the
   * per-branch `branch_stocks` counter plus ONE OPENING movement per line, all
   * in ONE transaction. Any failure (an unknown branch, a CHECK violation)
   * rolls the service row back with everything else: an opening seed can never
   * leave an orphan service behind.
   *
   * `tracksStock` arrives DERIVED from the category (usecase); the repository
   * writes exactly what it was handed and adds no second source of truth.
   */
  async create(input: CreateServiceInput): Promise<CreateServiceResult> {
    const initialStock = input.initialStock ?? [];

    return prisma.$transaction(async (tx) => {
      const row = await tx.service.create({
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
          // DERIVED from category by the usecase — `input.tracksStock` here is
          // the derived value, never a client-supplied flag.
          tracksStock: input.tracksStock ?? false,
          minStock: input.minStock ?? 0,
          coinOut: input.coinOut ?? 0,
          durationMin: input.durationMin ?? 0,
          sortOrder: input.sortOrder ?? 0,
        },
      });

      const seeded: InitialStockResult[] = [];
      for (const line of initialStock) {
        // Re-checked inside the transaction so even a direct repository caller
        // cannot seed a branch that does not exist.
        const branch = await tx.branch.findUnique({
          where: { id: line.branchId },
          select: { id: true },
        });
        if (!branch) {
          throw new ValidationError(
            `initialStock names branch ${line.branchId}, which does not exist.`
          );
        }

        // A brand-new service has no counter anywhere, so the "upsert" is a
        // create — kept as upsert shape so a future re-seed path reuses it.
        const counter = await tx.branchStock.upsert({
          where: {
            branchId_serviceId: { branchId: line.branchId, serviceId: row.id },
          },
          update: { quantity: { set: line.quantity } },
          create: {
            branchId: line.branchId,
            serviceId: row.id,
            quantity: line.quantity,
          },
        });

        const movement = await tx.stockMovement.create({
          data: {
            branchId: line.branchId,
            serviceId: row.id,
            type: 'OPENING',
            quantity: line.quantity,
            quantityBefore: 0,
            quantityAfter: line.quantity,
            note: 'Opening stock at service creation',
            createdById: input.createdById ?? null,
          },
        });

        seeded.push({
          branchId: line.branchId,
          quantity: line.quantity,
          branchStockId: counter.id,
          movementId: movement.id,
        });
      }

      return { service: toRecord(row as ServiceRow), initialStock: seeded };
    });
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
          // DERIVED flag: the usecase recomputes it from the merged category,
          // so it is written whenever the input carries it (a category flip
          // always carries it, keeping the two columns in lockstep).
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

  /**
   * Count everything that points at the service. Six foreign keys reference
   * `services` (all ON DELETE RESTRICT), so these counts are exactly what makes
   * a physical delete impossible — and exactly what the operator is shown back
   * after archiving, as proof nothing was destroyed.
   *
   * `stockOnHand` is the SUM of `branch_stocks.quantity` across every branch: a
   * service that still holds goods on a shelf cannot be archived, because those
   * units would become unmanageable the moment the row stops appearing anywhere.
   */
  async usageOf(id: number): Promise<ServiceUsageCounts> {
    return this.countUsage(prisma, id);
  }

  /** Shared counter, so `usageOf` and `archive` can never disagree. */
  private async countUsage(
    db: Prisma.TransactionClient,
    id: number
  ): Promise<ServiceUsageCounts> {
    const where = { serviceId: id };

    const [notaLines, branchPrices, priceHistories, stockMovements, branchStocks, expenses, stockSum] =
      await Promise.all([
        db.orderItem.count({ where }),
        db.branchServicePrice.count({ where }),
        db.priceHistory.count({ where }),
        db.stockMovement.count({ where }),
        db.branchStock.count({ where }),
        db.expenseItem.count({ where }),
        db.branchStock.aggregate({ where, _sum: { quantity: true } }),
      ]);

    return {
      notaLines,
      branchPrices,
      priceHistories,
      stockMovements,
      branchStocks,
      expenses,
      stockOnHand: stockSum._sum.quantity ?? 0,
    };
  }

  /**
   * SOFT DELETE. Sets `archived_at`/`archived_by` and returns the row plus its
   * usage counts. The row is never removed: six foreign keys are ON DELETE
   * RESTRICT, so a physical delete would fail with MySQL 1451 — and dropping
   * those constraints would orphan every historical nota line instead.
   *
   * Read, count, update and re-read all happen in ONE transaction, so the counts
   * reported back describe exactly the state the archive was written against.
   */
  async archive(id: number, actorId: number | null): Promise<ArchiveServiceResult> {
    return prisma.$transaction(async (tx) => {
      // Re-checked here (the usecase already did) so a direct repository caller
      // gets a clear 404 instead of a Prisma P2025.
      const existing = await tx.service.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError('Service');

      const usage = await this.countUsage(tx, id);

      const row = await tx.service.update({
        where: { id },
        // `isActive` is flipped too, and not for the record: any reader that
        // predates this feature only knows `is_active`, and it must refuse the
        // row as well. `archived_at` is what makes the state terminal; this is
        // the belt to that braces.
        data: { archivedAt: new Date(), archivedBy: actorId ?? null, isActive: false },
      });

      return { service: toRecord(row as ServiceRow), usage };
    });
  }

  async existsByCode(code: string, exceptId?: number): Promise<boolean> {
    const row = await prisma.service.findUnique({ where: { code }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }

  /** Branch existence probe for `initialStock` lines on create. */
  async findBranchById(id: number): Promise<{ id: number; name: string } | null> {
    const row = await prisma.branch.findUnique({
      where: { id },
      select: { id: true, name: true },
    });
    return row ?? null;
  }
}

export const servicesRepository = new PrismaServiceRepository();
