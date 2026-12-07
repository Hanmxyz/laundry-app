/**
 * Prisma implementation of the stock movement report (kartu stok).
 *
 * Two `groupBy` passes over the append-only ledger and three plain reads, all
 * merged in memory. No N+1: the ledger is aggregated by the database, and the
 * item/branch/counter metadata is fetched in one query each.
 *
 * The only arithmetic that happens in JS is addition of already-aggregated
 * numbers — no per-row loop over the ledger.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import {
  StockMovementReport,
  StockMovementReportItem,
  StockMovementReportRepository,
  StockMovementTypeBreakdown,
} from '../../domain/reports/stockMovementReport';
import { STOCK_MOVEMENT_TYPES, StockMovementType } from '../../domain/branchStock/entity';
import { jakartaBusinessDate } from '../../domain/shared/jakarta';
import { jakartaDayEnd, jakartaDayStart } from '../../utils/jakartaRange';

/** Metadata every row needs, whatever the mode. */
interface ServiceMeta {
  id: number;
  code: string;
  name: string;
  unitType: string;
  isActive: boolean;
}

/** An all-zero `byType` map, so a client never has to test for a missing key. */
function emptyByType(): Record<StockMovementType, StockMovementTypeBreakdown> {
  const byType = {} as Record<StockMovementType, StockMovementTypeBreakdown>;
  for (const type of STOCK_MOVEMENT_TYPES) {
    byType[type] = { in: 0, out: 0, count: 0 };
  }
  return byType;
}

/** Composite key for the (branch, service) pair. */
function pairKey(branchId: number, serviceId: number): string {
  return `${branchId}:${serviceId}`;
}

export class PrismaStockMovementReportRepository implements StockMovementReportRepository {
  async computeStockMovementReport(
    branchId: number | null,
    from: string,
    to: string
  ): Promise<StockMovementReport | null> {
    const consolidated = branchId === null;

    // Single-branch mode: a branch id that does not exist is a 404, not an
    // empty report. Consolidated mode has no such check.
    const branch = consolidated
      ? null
      : await prisma.branch.findUnique({ where: { id: branchId }, select: { id: true, name: true } });
    if (!consolidated && !branch) return null;

    const fromDate = jakartaDayStart(from);
    const toDate = jakartaDayEnd(to);
    const branchFilter: Prisma.StockMovementWhereInput = consolidated ? {} : { branchId: branchId as number };

    // (1) Opening balance: everything written strictly before the window.
    const openingGroups = await prisma.stockMovement.groupBy({
      by: ['branchId', 'serviceId'],
      where: { ...branchFilter, createdAt: { lt: fromDate } },
      _sum: { quantity: true },
    });

    // (2) In-range deltas, split by reason AND by SIGN. The sign split cannot
    // happen after the aggregate: one reason (ADJUSTMENT) carries both a
    // correction up and a correction down inside the same window, and summing
    // them first would net +2 and -1 into +1 — reporting "1 in, 0 out" for a
    // day that actually had both. So the database groups positives, negatives
    // and no-ops separately.
    const rangeWhere: Prisma.StockMovementWhereInput = {
      ...branchFilter,
      createdAt: { gte: fromDate, lte: toDate },
    };
    const [positiveGroups, negativeGroups, zeroGroups] = await Promise.all([
      prisma.stockMovement.groupBy({
        by: ['branchId', 'serviceId', 'type'],
        where: { ...rangeWhere, quantity: { gt: 0 } },
        _sum: { quantity: true },
        _count: { _all: true },
      }),
      prisma.stockMovement.groupBy({
        by: ['branchId', 'serviceId', 'type'],
        where: { ...rangeWhere, quantity: { lt: 0 } },
        _sum: { quantity: true },
        _count: { _all: true },
      }),
      prisma.stockMovement.groupBy({
        by: ['branchId', 'serviceId', 'type'],
        where: { ...rangeWhere, quantity: { equals: 0 } },
        _count: { _all: true },
      }),
    ]);

    // Every (branch, service) the ledger mentions, in either window.
    const pairs = new Map<string, { branchId: number; serviceId: number }>();
    for (const group of openingGroups) {
      pairs.set(pairKey(group.branchId, group.serviceId), {
        branchId: group.branchId,
        serviceId: group.serviceId,
      });
    }
    for (const group of positiveGroups) {
      pairs.set(pairKey(group.branchId, group.serviceId), {
        branchId: group.branchId,
        serviceId: group.serviceId,
      });
    }
    for (const group of negativeGroups) {
      pairs.set(pairKey(group.branchId, group.serviceId), {
        branchId: group.branchId,
        serviceId: group.serviceId,
      });
    }
    for (const group of zeroGroups) {
      pairs.set(pairKey(group.branchId, group.serviceId), {
        branchId: group.branchId,
        serviceId: group.serviceId,
      });
    }

    const openingByPair = new Map<string, number>();
    for (const group of openingGroups) {
      openingByPair.set(pairKey(group.branchId, group.serviceId), group._sum.quantity ?? 0);
    }

    // `in`/`out`/`count` per (pair, reason). A reason can land on BOTH sides:
    // ADJUSTMENT is used for a correction up and a correction down.
    const typeByPair = new Map<string, Record<StockMovementType, StockMovementTypeBreakdown>>();
    const movementsByPair = new Map<string, number>();

    const bucketFor = (branchId: number, serviceId: number) => {
      const key = pairKey(branchId, serviceId);
      let bucket = typeByPair.get(key);
      if (!bucket) {
        bucket = emptyByType();
        typeByPair.set(key, bucket);
      }
      return { key, bucket };
    };

    for (const group of positiveGroups) {
      const { key, bucket } = bucketFor(group.branchId, group.serviceId);
      const count = group._count._all;
      bucket[group.type].in += group._sum.quantity ?? 0;
      bucket[group.type].count += count;
      movementsByPair.set(key, (movementsByPair.get(key) ?? 0) + count);
    }

    for (const group of negativeGroups) {
      const { key, bucket } = bucketFor(group.branchId, group.serviceId);
      const count = group._count._all;
      bucket[group.type].out += -(group._sum.quantity ?? 0);
      bucket[group.type].count += count;
      movementsByPair.set(key, (movementsByPair.get(key) ?? 0) + count);
    }

    // A no-op row (delta 0) is still a movement: it happened, it just moved
    // nothing. Counting it keeps `movements` honest.
    for (const group of zeroGroups) {
      const { key, bucket } = bucketFor(group.branchId, group.serviceId);
      const count = group._count._all;
      bucket[group.type].count += count;
      movementsByPair.set(key, (movementsByPair.get(key) ?? 0) + count);
    }

    // Which branches and services do we need metadata for?
    const branchIds = consolidated
      ? [...new Set([...pairs.values()].map((pair) => pair.branchId))]
      : [branchId as number];
    const touchedServiceIds = [...new Set([...pairs.values()].map((pair) => pair.serviceId))];

    // Active stock-tracked services (the stock matrix's list) UNION anything
    // that moved in range. A deactivated item must not vanish from a report
    // about history — it is flagged `isActive: false` instead.
    const [activeServices, branches, counters] = await Promise.all([
      prisma.service.findMany({
        where: { tracksStock: true, isActive: true },
        select: { id: true, code: true, name: true, unitType: true, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      consolidated
        ? prisma.branch.findMany({
            where: { id: { in: branchIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
      prisma.branchStock.findMany({
        where: consolidated ? { branchId: { in: branchIds } } : { branchId: branchId as number },
        select: { branchId: true, serviceId: true, quantity: true },
      }),
    ]);

    const knownServiceIds = new Set(activeServices.map((service) => service.id));
    const missingServiceIds = touchedServiceIds.filter((id) => !knownServiceIds.has(id));
    const retiredServices: ServiceMeta[] = missingServiceIds.length
      ? await prisma.service.findMany({
          where: { id: { in: missingServiceIds } },
          select: { id: true, code: true, name: true, unitType: true, isActive: true },
        })
      : [];

    const serviceById = new Map<number, ServiceMeta>();
    for (const service of [...activeServices, ...retiredServices]) {
      serviceById.set(service.id, service);
    }
    // Deterministic item order: the matrix order first, then any retired items.
    const serviceOrder = [...activeServices, ...retiredServices].map((service) => service.id);

    const branchNameById = new Map(branches.map((row) => [row.id, row.name]));
    const counterByPair = new Map<string, number>();
    for (const counter of counters) {
      counterByPair.set(pairKey(counter.branchId, counter.serviceId), counter.quantity);
    }

    // Which (branch, service) rows to emit.
    //
    // Single-branch: every active stock-tracked service (so an untouched item
    // still shows a card) plus anything that moved.
    // Consolidated: only pairs that actually have a ledger row or a counter —
    // one row per (branch, service), NEVER a merge of two branches' quantities.
    const rowPairs: { branchId: number; serviceId: number }[] = [];
    if (consolidated) {
      const seen = new Set<string>();
      for (const pair of pairs.values()) {
        seen.add(pairKey(pair.branchId, pair.serviceId));
        rowPairs.push(pair);
      }
      for (const counter of counters) {
        const key = pairKey(counter.branchId, counter.serviceId);
        if (seen.has(key)) continue;
        seen.add(key);
        rowPairs.push({ branchId: counter.branchId, serviceId: counter.serviceId });
      }
    } else {
      for (const service of [...activeServices, ...retiredServices]) {
        rowPairs.push({ branchId: branchId as number, serviceId: service.id });
      }
    }

    // `counterMismatch` only means something when the window reaches today: for
    // a window ending last month, the live counter has moved on and comparing it
    // to a historical closing balance would raise a false alarm every time.
    const coversToday = to >= jakartaBusinessDate();

    const items: StockMovementReportItem[] = [];
    const orderedPairs = rowPairs.slice().sort((a, b) => {
      if (a.branchId !== b.branchId) return a.branchId - b.branchId;
      return serviceOrder.indexOf(a.serviceId) - serviceOrder.indexOf(b.serviceId);
    });

    for (const pair of orderedPairs) {
      const key = pairKey(pair.branchId, pair.serviceId);
      const service = serviceById.get(pair.serviceId);
      // A ledger row pointing at a deleted service has no card to render.
      if (!service) continue;

      const opening = openingByPair.get(key) ?? 0;
      const byType = typeByPair.get(key) ?? emptyByType();
      const inPieces = STOCK_MOVEMENT_TYPES.reduce((sum, type) => sum + byType[type].in, 0);
      const outPieces = STOCK_MOVEMENT_TYPES.reduce((sum, type) => sum + byType[type].out, 0);
      const closing = opening + inPieces - outPieces;
      const counterQuantity = counterByPair.get(key) ?? null;

      items.push({
        serviceId: service.id,
        code: service.code,
        name: service.name,
        unitType: service.unitType,
        branchId: pair.branchId,
        branchName: branchNameById.get(pair.branchId) ?? branch?.name ?? `Branch #${pair.branchId}`,
        isActive: service.isActive,
        opening,
        in: inPieces,
        out: outPieces,
        closing,
        counterQuantity,
        counterMismatch:
          counterQuantity === null || !coversToday ? null : closing !== counterQuantity,
        movements: movementsByPair.get(key) ?? 0,
        byType,
        hasCount: counterQuantity !== null,
      });
    }

    const totals = items.reduce(
      (acc, item) => ({
        opening: acc.opening + item.opening,
        in: acc.in + item.in,
        out: acc.out + item.out,
        closing: acc.closing + item.closing,
        movements: acc.movements + item.movements,
      }),
      { opening: 0, in: 0, out: 0, closing: 0, movements: 0 }
    );

    return {
      branchId: consolidated ? null : (branchId as number),
      branchName: consolidated ? 'ALL BRANCHES' : branch?.name ?? '',
      from,
      to,
      totals,
      items,
    };
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const stockMovementReportRepository = new PrismaStockMovementReportRepository();
