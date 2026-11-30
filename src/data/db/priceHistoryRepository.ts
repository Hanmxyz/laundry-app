/**
 * Prisma implementation of the price history repository (Android: RiwayatHarga).
 *
 * READ PATH ONLY. There is no create/update/delete method on the domain
 * interface, and none here: the only writers are the price paths themselves
 * (the service PUT and the branch override upsert), inside their own
 * transactions. A client-fabricated history row would be worse than no history.
 *
 * TENANCY, derived from the session scope:
 *   * a BRANCH caller sees its own branch's override rows PLUS the NULL-branch
 *     rows — a base (catalogue) change affects every branch, so hiding it from
 *     the branch that charges the new price would make the ledger lie;
 *   * an ALL caller (the central office) sees everything, with or without a
 *     branch selected — `?branchId=` narrowing is the scope selector's job, never
 *     a filter whitelist entry.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { PriceHistoryListResult, PriceHistoryView } from '../../domain/priceHistories/entity';
import { PriceHistoryRepository } from '../../domain/priceHistories/repository';
import { buildOrderBy, clampSortField, PaginationParams } from '../../utils/pagination';

const PRICE_HISTORY_SORT_FIELDS = ['id', 'effectiveAt', 'serviceId'] as const;

type HistoryRow = Prisma.PriceHistoryGetPayload<object>;

function toView(row: HistoryRow): PriceHistoryView {
  return {
    id: row.id,
    serviceId: row.serviceId,
    branchId: row.branchId,
    oldPrice: row.oldPrice === null ? null : row.oldPrice.toString(),
    newPrice: row.newPrice.toString(),
    changedBy: row.changedBy,
    effectiveAt: row.effectiveAt.toISOString(),
  };
}

export class PrismaPriceHistoryRepository implements PriceHistoryRepository {
  async list(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<PriceHistoryListResult> {
    const scoped = clampSortField(params, PRICE_HISTORY_SORT_FIELDS, 'id');

    const where: Prisma.PriceHistoryWhereInput = {};

    // Session-derived tenancy. A BRANCH caller's scope always carries its own
    // branch id; an ALL caller's carries one only after selecting a branch.
    if (typeof scope.branchId === 'number') {
      where.OR = [{ branchId: scope.branchId }, { branchId: null }];
    }

    // Optional service narrowing. `serviceId` is NOT in the handler's filter
    // whitelist — it is parsed with `parseIdParam` upstream so a non-numeric
    // value is a 400, never a Prisma crash.
    const serviceId = params.filters?.serviceId;
    if (typeof serviceId === 'number' && Number.isInteger(serviceId) && serviceId > 0) {
      where.serviceId = serviceId;
    }

    const [rows, total] = await Promise.all([
      prisma.priceHistory.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.priceHistory.count({ where }),
    ]);

    return { items: rows.map(toView), total };
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const priceHistoryRepository = new PrismaPriceHistoryRepository();
