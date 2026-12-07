import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { NotFoundError } from '../../config/errors';
import {
  BranchStockView,
  deriveStockStatus,
  SetStockResult,
  StockMovementListResult,
  StockMovementRecord,
} from '../../domain/branchStock/entity';
import {
  BranchStockRepository,
  MovementRange,
  SetQuantityInput,
} from '../../domain/branchStock/repository';
import { PaginationParams } from '../../utils/pagination';
import { jakartaDayEnd, jakartaDayStart } from '../../utils/jakartaRange';

/** Shape of a movement row with its service and branch joined in. */
type MovementWithService = Prisma.StockMovementGetPayload<{
  include: {
    service: { select: { code: true; name: true } };
    branch: { select: { name: true } };
  };
}>;

/**
 * Map a persisted row to the API shape.
 *
 * `createdByName` is passed in rather than joined: `stock_movements.created_by_id`
 * carries no foreign key (the ledger must survive an account deletion), so
 * Prisma has no relation to include. The caller resolves the handful of ids in
 * one extra query.
 */
function toMovementRecord(
  row: MovementWithService,
  createdByNameById: Map<number, string>
): StockMovementRecord {
  return {
    id: row.id,
    branchId: row.branchId,
    serviceId: row.serviceId,
    serviceCode: row.service.code,
    serviceName: row.service.name,
    type: row.type,
    quantity: row.quantity,
    quantityBefore: row.quantityBefore,
    quantityAfter: row.quantityAfter,
    note: row.note,
    createdById: row.createdById,
    createdByName:
      row.createdById === null ? null : createdByNameById.get(row.createdById) ?? null,
    branchName: row.branch.name,
    createdAt: row.createdAt.toISOString(),
  };
}

type ServiceWithStocks = Prisma.ServiceGetPayload<{
  include: { branchStocks: true };
}>;

function toView(service: ServiceWithStocks, branchId: number): BranchStockView {
  const counter = service.branchStocks.find((stock) => stock.branchId === branchId);
  const quantity = counter?.quantity ?? 0;

  return {
    serviceId: service.id,
    code: service.code,
    name: service.name,
    unitType: service.unitType,
    // A DECIMAL column is serialised as a STRING — never as a float, which
    // would silently round money.
    price: String(service.price),
    quantity,
    minStock: service.minStock,
    status: deriveStockStatus(quantity, service.minStock),
    belowMinStock: quantity <= service.minStock,
    hasCount: counter !== undefined,
    updatedAt: counter ? counter.updatedAt.toISOString() : null,
  };
}

export class PrismaBranchStockRepository implements BranchStockRepository {
  async listMatrix(branchId: number): Promise<BranchStockView[]> {
    // A LEFT JOIN in effect: every ACTIVE stock-tracked service is returned,
    // and the branch's counter comes along where it exists. Services never
    // counted are NOT omitted — they arrive with quantity 0 and hasCount
    // false, so "none on the shelf" and "nobody has counted this yet" stay
    // distinguishable.
    const services = await prisma.service.findMany({
      where: { isActive: true, tracksStock: true },
      include: { branchStocks: { where: { branchId } } },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    return services.map((service) => toView(service, branchId));
  }

  async listMatrixConsolidated(): Promise<BranchStockView[]> {
    // Cross-branch matrix: every ACTIVE branch x every ACTIVE stock-tracked
    // service, one row per (branch, service). `branch_stocks` rows are fetched
    // UNFILTERED (a `branchStocks: true` include) and matched per branch.
    // Quantities are never summed — each row keeps its own branch's number,
    // tagged with branchId/branchName so the caller can group the rows.
    const [branches, services] = await Promise.all([
      prisma.branch.findMany({ where: { status: 'ACTIVE' }, select: { id: true, name: true } }),
      prisma.service.findMany({
        where: { isActive: true, tracksStock: true },
        include: { branchStocks: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
    ]);

    const rows: BranchStockView[] = [];
    for (const branch of branches) {
      for (const service of services) {
        rows.push({ ...toView(service, branch.id), branchId: branch.id, branchName: branch.name });
      }
    }
    return rows;
  }

  async findView(branchId: number, serviceId: number): Promise<BranchStockView | null> {
    const service = await prisma.service.findUnique({
      where: { id: serviceId },
      include: { branchStocks: { where: { branchId } } },
    });

    if (!service) return null;
    return toView(service, branchId);
  }

  /**
   * Write a manual count and its ledger row in ONE transaction.
   *
   * Why a transaction and not two awaits: a crash between the counter update and
   * the movement insert would leave a number on the shelf that no history
   * explains. The whole point of a manual counter being trustworthy is that the
   * number and its reason are committed together, or not at all.
   */
  async setQuantity(input: SetQuantityInput): Promise<SetStockResult> {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.branchStock.findUnique({
        where: {
          branchId_serviceId: { branchId: input.branchId, serviceId: input.serviceId },
        },
      });

      const quantityBefore = existing?.quantity ?? 0;
      const quantityAfter = input.quantity;

      // Re-submitting the number already on file: a legitimate success. No
      // movement row, because a zero delta would claim the shelf moved.
      if (quantityBefore === quantityAfter) {
        const unchanged = await tx.service.findUnique({
          where: { id: input.serviceId },
          include: { branchStocks: { where: { branchId: input.branchId } } },
        });
        if (!unchanged) throw new NotFoundError('Service');

        return {
          changed: false,
          stock: toView(unchanged, input.branchId),
          movement: null,
        };
      }

      const delta = quantityAfter - quantityBefore;

      if (existing) {
        await tx.branchStock.update({
          where: { id: existing.id },
          data: { quantity: quantityAfter },
        });
      } else {
        await tx.branchStock.create({
          data: {
            branchId: input.branchId,
            serviceId: input.serviceId,
            quantity: quantityAfter,
          },
        });
      }

      // A first count is an OPENING balance; a later correction is an
      // ADJUSTMENT. Neither is a sale — sales arrive with the order module.
      const movement = await tx.stockMovement.create({
        data: {
          branchId: input.branchId,
          serviceId: input.serviceId,
          type: existing ? 'ADJUSTMENT' : 'OPENING',
          quantity: delta,
          quantityBefore,
          quantityAfter,
          note: input.note ?? null,
          createdById: input.createdById ?? null,
        },
        include: {
          service: { select: { code: true, name: true } },
          branch: { select: { name: true } },
        },
      });

      const service = await tx.service.findUnique({
        where: { id: input.serviceId },
        include: { branchStocks: { where: { branchId: input.branchId } } },
      });
      if (!service) throw new NotFoundError('Service');

      // The writer's display name travels with the response; resolve it here so
      // a fresh movement is not the one row in the ledger with a blank author.
      const writer = movement.createdById
        ? await tx.user.findUnique({ where: { id: movement.createdById }, select: { id: true, name: true } })
        : null;
      const names = new Map<number, string>(writer ? [[writer.id, writer.name]] : []);

      const view = toView(service, input.branchId);

      return {
        changed: true,
        stock: { ...view, quantity: quantityAfter, hasCount: true, updatedAt: movement.createdAt.toISOString() },
        movement: toMovementRecord(movement, names),
      };
    });
  }

  async listMovements(
    params: PaginationParams,
    scope: Record<string, unknown>,
    serviceId?: number,
    range: MovementRange = {}
  ): Promise<StockMovementListResult> {
    const where: Prisma.StockMovementWhereInput = {};

    // `req.baseWhere = { branchId }` mapped onto this table's own column. A
    // cross-tenant id simply matches nothing.
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;
    if (serviceId !== undefined) where.serviceId = serviceId;
    if (range.type !== undefined) where.type = range.type;

    // Day bounds are Jakarta days, not UTC days — see `utils/jakartaRange`.
    if (range.from !== undefined || range.to !== undefined) {
      const createdAt: Prisma.DateTimeFilter = {};
      if (range.from !== undefined) createdAt.gte = jakartaDayStart(range.from);
      if (range.to !== undefined) createdAt.lte = jakartaDayEnd(range.to);
      where.createdAt = createdAt;
    }

    const [rows, total] = await Promise.all([
      prisma.stockMovement.findMany({
        where,
        include: {
          service: { select: { code: true, name: true } },
          branch: { select: { name: true } },
        },
        // Newest first, and stable: the id is monotonic, so two rows written in
        // the same millisecond still come back in a deterministic order.
        orderBy: { id: 'desc' },
        skip: params.skip,
        take: params.take,
      }),
      prisma.stockMovement.count({ where }),
    ]);

    // One extra query for the authors, not one per row. `created_by_id` has no
    // FK relation, so this cannot be an include.
    const authorIds = [...new Set(rows.map((row) => row.createdById).filter((id): id is number => id !== null))];
    const authors = authorIds.length
      ? await prisma.user.findMany({ where: { id: { in: authorIds } }, select: { id: true, name: true } })
      : [];
    const createdByNameById = new Map(authors.map((author) => [author.id, author.name]));

    return { items: rows.map((row) => toMovementRecord(row, createdByNameById)), total };
  }

  async findStockTrackedService(serviceId: number): Promise<{ id: number; isActive: boolean } | null> {
    const row = await prisma.service.findFirst({
      where: { id: serviceId, tracksStock: true },
      select: { id: true, isActive: true },
    });
    return row ?? null;
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const branchStockRepository = new PrismaBranchStockRepository();
