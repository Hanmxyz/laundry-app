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
  SetBranchActiveInput,
  UpsertBranchPriceInput,
} from '../../domain/branchPrices/repository';

type OverrideRow = {
  id: number;
  branchId: number;
  serviceId: number;
  price: { toString(): string };
  isActive: boolean;
  updatedAt: Date;
};

/** An override row joined with the identity of the service it prices. */
type OverrideRowWithService = OverrideRow & {
  service: {
    code: string;
    name: string;
    unitType: unknown;
    price: { toString(): string };
    isActive: boolean;
  };
};

function toView(row: OverrideRowWithService): BranchPriceView {
  return {
    id: row.id,
    branchId: row.branchId,
    serviceId: row.serviceId,
    price: row.price.toString(),
    updatedAt: row.updatedAt.toISOString(),
    code: row.service.code,
    name: row.service.name,
    unitType: String(row.service.unitType),
    basePrice: row.service.price.toString(),
    isActive: row.service.isActive,
    branchActive: row.isActive,
  };
}

export class PrismaBranchPriceRepository implements BranchPriceRepository {
  /**
   * The branch's overrides, each carrying its service identity. The join is
   * not decoration: `upsert` refuses a NEW override on a retired service, but
   * an override set while the service was still active survives retirement —
   * and without the join the client would render it as a bare `serviceId` that
   * no other call can name.
   */
  async listByBranch(branchId: number): Promise<BranchPriceListResult> {
    const [rows, total] = await Promise.all([
      prisma.branchServicePrice.findMany({
        where: { branchId },
        orderBy: [{ serviceId: 'asc' }],
        include: {
          service: {
            select: { code: true, name: true, unitType: true, price: true, isActive: true },
          },
        },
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
        // The saved row goes straight back to the client, so it carries the same
        // service identity as a row read from the list — one wire shape, not two.
        include: {
          service: {
            select: { code: true, name: true, unitType: true, price: true, isActive: true },
          },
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
   * `price = override ?? base`, one row per service.
   *
   * Availability is the AND of two flags that belong to two different people:
   * the central office retires a service (`services.is_active`) and a branch
   * stops selling it (`branch_service_prices.is_active`). Neither may override
   * the other — a branch cannot resurrect a retired service, and the central
   * office does not have to retire a service globally just because one outlet
   * stopped offering it. A branch with no override row has no opinion, which
   * reads as active.
   *
   * ACTIVE rows come first so the kasir's list keeps its familiar order when
   * the retired ones are included.
   */
  async listResolved(
    branchId: number,
    options: { includeInactive?: boolean } = {}
  ): Promise<ResolvedPriceView[]> {
    const [services, overrides] = await Promise.all([
      prisma.service.findMany({
        // Central retirement is filtered in SQL; the branch flag can only be
        // decided after the join, so it is applied below.
        //
        // Branch VISIBILITY is filtered here too, and it has to be: a
        // branch-owned service (branch_id non-null) is sellable only in its own
        // branch, so letting another branch's private row into this list would
        // put a line on the kasir's picker that every nota refuses. Same clause
        // as the master catalogue list (`servicesRepository`): global rows plus
        // this branch's own rows, never a sibling's.
        where: {
          // An ARCHIVED service is deleted, not retired: it can never be priced
          // or sold again, so `includeInactive` must not bring it back. The
          // archive clause is therefore unconditional.
          archivedAt: null,
          ...(options.includeInactive ? {} : { isActive: true }),
          OR: [{ branchId: null }, { branchId }],
        },
        orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { code: 'asc' }],
        select: {
          id: true,
          code: true,
          name: true,
          unitType: true,
          category: true,
          price: true,
          isActive: true,
          branchId: true,
        },
      }),
      prisma.branchServicePrice.findMany({
        where: { branchId },
        select: { serviceId: true, price: true, isActive: true },
      }),
    ]);

    const overrideByService = new Map(overrides.map((row) => [row.serviceId, row]));

    const rows: ResolvedPriceView[] = services.map((service) => {
      const override = overrideByService.get(service.id) ?? null;
      const disabledByBranch = override !== null && !override.isActive;
      const price = override === null ? service.price.toString() : override.price.toString();
      return {
        serviceId: service.id,
        code: service.code,
        name: service.name,
        unitType: String(service.unitType),
        category: String(service.category),
        price,
        basePrice: service.price.toString(),
        overridden: override !== null,
        isActive: service.isActive && !disabledByBranch,
        globallyActive: service.isActive,
        disabledByBranch,
        branchOwned: service.branchId !== null,
      };
    });

    return options.includeInactive ? rows : rows.filter((row) => row.isActive);
  }

  /** One resolved row, for the response of a status toggle. */
  async resolvedOne(branchId: number, serviceId: number): Promise<ResolvedPriceView | null> {
    const rows = await this.listResolved(branchId, { includeInactive: true });
    return rows.find((row) => row.serviceId === serviceId) ?? null;
  }

  /**
   * Flip the branch's availability flag.
   *
   * Turning a service OFF on a branch that never priced it must not invent a
   * price: the row is created carrying the CATALOGUE price, so the effective
   * price stays exactly what it was and only the availability moved. Turning
   * one ON writes nothing when there is no row — absence already means active,
   * and a row written just to say "yes" would clutter the override list with a
   * number the branch never chose.
   *
   * No `price_histories` row: availability is not a price change, and logging
   * it there would corrupt the price audit trail with entries whose old and
   * new price are identical.
   */
  async setActive(input: SetBranchActiveInput): Promise<void> {
    const key = { branchId_serviceId: { branchId: input.branchId, serviceId: input.serviceId } };

    await prisma.$transaction(async (tx) => {
      const existing = await tx.branchServicePrice.findUnique({ where: key, select: { id: true } });

      if (existing) {
        await tx.branchServicePrice.update({
          where: key,
          data: { isActive: input.isActive, updatedBy: input.updatedBy },
        });
        return;
      }

      // No row and the caller wants it active: the fallback already says so.
      if (input.isActive) return;

      await tx.branchServicePrice.create({
        data: {
          branchId: input.branchId,
          serviceId: input.serviceId,
          price: input.basePrice,
          isActive: false,
          updatedBy: input.updatedBy,
        },
      });
    });
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const branchPriceRepository = new PrismaBranchPriceRepository();
