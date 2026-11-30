/**
 * Prisma implementation of the branch price override repository (Android:
 * HargaOutlet).
 *
 * The upsert and its `price_histories` row commit in ONE transaction — an
 * override change without its history row is a bug, not a rounding note.
 */
import { prisma } from '../../config/database';
import { compareMoney } from '../../domain/shared/money';
import {
  BranchPriceListResult,
  BranchPriceView,
  ResolvedPriceView,
} from '../../domain/branchPrices/entity';
import {
  BranchPriceRepository,
  UpsertBranchPriceInput,
} from '../../domain/branchPrices/repository';

type OverrideRow = {
  id: number;
  branchId: number;
  serviceId: number;
  price: { toString(): string };
  updatedAt: Date;
};

function toView(row: OverrideRow): BranchPriceView {
  return {
    id: row.id,
    branchId: row.branchId,
    serviceId: row.serviceId,
    price: row.price.toString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class PrismaBranchPriceRepository implements BranchPriceRepository {
  async listByBranch(branchId: number): Promise<BranchPriceListResult> {
    const [rows, total] = await Promise.all([
      prisma.branchServicePrice.findMany({
        where: { branchId },
        orderBy: [{ serviceId: 'asc' }],
      }),
      prisma.branchServicePrice.count({ where: { branchId } }),
    ]);

    return { items: rows.map(toView), total };
  }

  /**
   * Insert or replace the branch's override for one service, appending the
   * price history row in the SAME transaction. Re-submitting the price already
   * on file is a no-op with NO history row — a zero-change history entry would
   * claim the price moved when it did not (the same rule as a stock count).
   */
  async upsert(input: UpsertBranchPriceInput): Promise<BranchPriceView> {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.branchServicePrice.findUnique({
        where: {
          branchId_serviceId: { branchId: input.branchId, serviceId: input.serviceId },
        },
        select: { price: true },
      });

      const oldPrice = existing ? existing.price.toString() : null;

      const row = await tx.branchServicePrice.upsert({
        where: {
          branchId_serviceId: { branchId: input.branchId, serviceId: input.serviceId },
        },
        update: { price: input.price, updatedBy: input.updatedBy },
        create: {
          branchId: input.branchId,
          serviceId: input.serviceId,
          price: input.price,
          updatedBy: input.updatedBy,
        },
      });

      // The no-op rule: compare as MONEY (integer cents), never `!==` on the
      // raw values — `oldPrice` is a Decimal string ('8000') while `price`
      // is a normalized decimal string; a loose comparison would log a
      // history row for a price that did not move.
      const priceUnchanged = oldPrice !== null && compareMoney(oldPrice, input.price) === 0;
      if (!priceUnchanged) {
        await tx.priceHistory.create({
          data: {
            serviceId: input.serviceId,
            branchId: input.branchId,
            oldPrice,
            newPrice: input.price,
            changedBy: input.updatedBy,
          },
        });
      }

      return toView(row);
    });
  }

  /**
   * Every ACTIVE service with the effective price for the branch:
   * `price = override ?? base`. One call, so the kasir screen never has to
   * merge the catalogue and the overrides itself.
   */
  async listResolved(branchId: number): Promise<ResolvedPriceView[]> {
    const [services, overrides] = await Promise.all([
      prisma.service.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
        select: { id: true, code: true, name: true, unitType: true, category: true, price: true },
      }),
      prisma.branchServicePrice.findMany({
        where: { branchId },
        select: { serviceId: true, price: true },
      }),
    ]);

    const overrideByService = new Map(overrides.map((row) => [row.serviceId, row.price.toString()]));

    return services.map((service) => {
      const override = overrideByService.get(service.id) ?? null;
      return {
        serviceId: service.id,
        code: service.code,
        name: service.name,
        unitType: String(service.unitType),
        category: String(service.category),
        price: override ?? service.price.toString(),
        basePrice: service.price.toString(),
        overridden: override !== null,
      };
    });
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const branchPriceRepository = new PrismaBranchPriceRepository();
