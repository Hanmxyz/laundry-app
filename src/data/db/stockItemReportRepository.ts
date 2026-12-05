/**
 * Prisma implementation of the stock item report (paper-form ledger).
 *
 * Scope: one branch, business_date in [from, to]. Rows come from DISTINCT
 * (business_date, shift_id) of the branch's orders in range. `stock_movements`
 * carries no order link (a SALE row is written in the nota's transaction, so
 * its created_at lands INSIDE the shift's wall-clock window), so the sheet
 * columns are reconstructed as:
 *
 *   Stok  — quantityAfter of the last movement BEFORE the shift window on
 *           that date; fallback quantityBefore of the first movement in the
 *           window; fallback branch_stocks.quantity minus every movement
 *           delta at/after the window end (the counter run backwards).
 *   Jual  — pieces of the non-voided order lines in that (date, shift),
 *           the same source as the money columns so the row adds up.
 *   Sisa  — Stok - Jual, cross-checked against quantityAfter of the last
 *           movement inside the window (reported as sisaLedger).
 *   BB/Qris/Cash — pieces of the row's item lines split by how the nota was
 *           settled: each line contributes qty x (method money / nota
 *           subtotal), the proportional split of the paper sheet.
 *   Jumlah — sum of order_items.subtotal of the row's non-voided lines
 *           (the price at order time, integer cents).
 *
 * Money is accumulated in integer cents; piece splits are exact divisions
 * rounded to 2 decimals only at the wire.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import {
  StockItemReport,
  StockItemReportRepository,
  StockItemRow,
  StockItemCell,
  StockItemService,
} from '../../domain/reports/stockItemReport';

function toCents(value: Prisma.Decimal | number | string): number {
  return Math.round(Number(value) * 100);
}

function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** A TIME(0) column may come back as a Date or a "HH:MM:SS" string. */
function formatHHMM(value: Date | string): string {
  if (value instanceof Date) {
    const h = String(value.getUTCHours()).padStart(2, '0');
    const m = String(value.getUTCMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }
  return String(value).slice(0, 5);
}

function hhmmToMinutes(hhmm: string): number {
  const [hour, minute] = hhmm.split(':').map(Number);
  return hour * 60 + minute;
}

/** Jakarta-day wall-clock helpers: the sheet is a Jakarta document. */
function jakartaDayStart(date: string): Date {
  return new Date(`${date}T00:00:00.000+07:00`);
}

function shiftWindow(date: string, startHHMM: string, endHHMM: string): { start: Date; end: Date } {
  const startMin = hhmmToMinutes(startHHMM);
  const endMin = hhmmToMinutes(endHHMM);
  // Midnight-crossing (end <= start) runs into the next day; equal start/end
  // is an empty window — treat it as a full day so the report degrades
  // gracefully instead of matching nothing.
  const durationMin = endMin > startMin ? endMin - startMin : (1440 - startMin + endMin) % 1440 || 1440;
  const start = new Date(`${date}T${startHHMM}:00.000+07:00`);
  return { start, end: new Date(start.getTime() + durationMin * 60 * 1000) };
}

interface MovementFacts {
  /** Opening quantity for the window (see the header comment for the ladder). */
  stok: number;
  /** quantityAfter of the last movement INSIDE the window, else null. */
  sisaLedger: number | null;
}

export class PrismaStockItemReportRepository implements StockItemReportRepository {
  async computeStockItemReport(branchId: number | null, from: string, to: string): Promise<StockItemReport | null> {
    // Consolidated mode (branchId = null): the report covers EVERY branch —
    // row identity becomes (business_date, shift, branch), each row tagged
    // with branchId/branchName, and the summary reports
    // branchId: null / branchName: 'ALL BRANCHES'. The where clauses simply
    // drop the branch filter; the per-row movement facts are still computed
    // per branch (the shelf numbers are per-branch by design, never summed).
    const consolidated = branchId == null;

    if (!consolidated) {
      const branch = await prisma.branch.findFirst({
        where: { id: branchId },
        select: { id: true, name: true, code: true },
      });
      if (!branch) return null;
    }

    const branchFilter = consolidated ? {} : { branchId };

    const services: StockItemService[] = await prisma.service.findMany({
      where: { category: 'ITEM', tracksStock: true, isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });

    const fromDate = new Date(`${from}T00:00:00.000Z`);
    const toDate = new Date(`${to}T00:00:00.000Z`);

    // Rows: distinct (business_date, shift) of the branch's orders in range —
    // (business_date, shift, branch) in consolidated mode.
    const groups = await prisma.order.groupBy({
      by: ['businessDate', 'shiftId', 'branchId'],
      where: { ...branchFilter, businessDate: { gte: fromDate, lte: toDate } },
      _count: { id: true },
      orderBy: [{ businessDate: 'asc' }, { shiftId: 'asc' }, { branchId: 'asc' }],
    });
    const rowDefs = groups.map((group) => ({
      date: group.businessDate.toISOString().slice(0, 10),
      shiftId: group.shiftId,
      branchId: group.branchId,
    }));

    const branchIds = [...new Set(rowDefs.map((row) => row.branchId))];
    const branches = branchIds.length
      ? await prisma.branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } })
      : [];
    const branchNameById = new Map(branches.map((branch) => [branch.id, branch.name]));

    const templateIds = [...new Set(rowDefs.map((row) => row.shiftId))];
    const templates = templateIds.length
      ? await prisma.shiftTemplate.findMany({
          where: { id: { in: templateIds } },
          select: { id: true, name: true, startTime: true, endTime: true },
        })
      : [];
    const templateById = new Map(
      templates.map((template) => [
        template.id,
        {
          name: template.name,
          start: formatHHMM(template.startTime),
          end: formatHHMM(template.endTime),
        },
      ])
    );

    // Staff: most frequent order creator per (business_date, shift, branch).
    const creators = await prisma.order.groupBy({
      by: ['businessDate', 'shiftId', 'branchId', 'createdById'],
      where: { ...branchFilter, businessDate: { gte: fromDate, lte: toDate } },
      _count: { id: true },
    });
    const creatorCount = new Map<string, Map<number, number>>();
    for (const row of creators) {
      if (row.createdById == null) continue;
      const key = `${row.businessDate.toISOString().slice(0, 10)}|${row.shiftId}|${row.branchId}`;
      let inner = creatorCount.get(key);
      if (!inner) {
        inner = new Map();
        creatorCount.set(key, inner);
      }
      inner.set(row.createdById, (inner.get(row.createdById) ?? 0) + row._count.id);
    }
    const creatorIds = new Set<number>();
    for (const inner of creatorCount.values()) for (const id of inner.keys()) creatorIds.add(id);
    const users = creatorIds.size
      ? await prisma.user.findMany({ where: { id: { in: [...creatorIds] } }, select: { id: true, name: true } })
      : [];
    const userName = new Map(users.map((user) => [user.id, user.name]));

    // Movement facts per (branch, service, row) — see computeMovements.
    const movementFacts = new Map<string, MovementFacts>(); // `date|shiftId|branchId|serviceId`
    await Promise.all(
      rowDefs.flatMap(({ date, shiftId, branchId: rowBranchId }) =>
        services.map(async (service) => {
          const template = templateById.get(shiftId);
          const window = template ? shiftWindow(date, template.start, template.end) : null;
          const facts = await this.computeMovements(rowBranchId, service.id, date, window);
          movementFacts.set(`${date}|${shiftId}|${rowBranchId}|${service.id}`, facts);
        })
      )
    );

    // Item lines of every in-range NON-VOIDED order, with the order's money
    // (subtotal / bb / payments) for the proportional method split.
    const orderLines = await prisma.orderItem.findMany({
      where: {
        ...branchFilter,
        serviceId: { in: services.map((service) => service.id) },
        order: { businessDate: { gte: fromDate, lte: toDate }, voidedAt: null },
      },
      select: {
        branchId: true,
        serviceId: true,
        qty: true,
        subtotal: true,
        order: {
          select: {
            businessDate: true,
            shiftId: true,
            createdById: true,
            subtotal: true,
            bbAmount: true,
            payments: { select: { method: true, amount: true } },
          },
        },
      },
    });

    interface Accum {
      jual: number;
      bb: number;
      qris: number;
      cash: number;
      jumlahCents: number;
    }
    const lineAcc = new Map<string, Accum>(); // `date|shiftId|branchId|serviceId`

    for (const line of orderLines) {
      const order = line.order;
      const date = order.businessDate.toISOString().slice(0, 10);
      const key = `${date}|${order.shiftId}|${line.branchId}|${line.serviceId}`;
      let acc = lineAcc.get(key);
      if (!acc) {
        acc = { jual: 0, bb: 0, qris: 0, cash: 0, jumlahCents: 0 };
        lineAcc.set(key, acc);
      }

      const qty = Number(line.qty);
      acc.jual += qty;
      acc.jumlahCents += toCents(line.subtotal);

      // Split the nota's settlement across its item lines, proportional to
      // each line's share of the nota total: pieces paid by method =
      // qty x (method money / nota subtotal). A free nota (subtotal 0) has
      // no money to split — its pieces still count in Jual.
      const subtotalCents = toCents(order.subtotal);
      if (subtotalCents > 0) {
        const bbCents = toCents(order.bbAmount);
        let qrisCents = 0;
        let cashCents = 0;
        for (const payment of order.payments) {
          if (payment.method === 'QRIS') qrisCents += toCents(payment.amount);
          else if (payment.method === 'CASH') cashCents += toCents(payment.amount);
        }
        acc.bb += (qty * bbCents) / subtotalCents;
        acc.qris += (qty * qrisCents) / subtotalCents;
        acc.cash += (qty * cashCents) / subtotalCents;
      }
    }

    const rows: StockItemRow[] = rowDefs.map(({ date, shiftId, branchId: rowBranchId }) => {
      const cells: Record<number, StockItemCell> = {};
      let rowTotalCents = 0;
      for (const service of services) {
        const facts =
          movementFacts.get(`${date}|${shiftId}|${rowBranchId}|${service.id}`) ?? { stok: 0, sisaLedger: null };
        const acc = lineAcc.get(`${date}|${shiftId}|${rowBranchId}|${service.id}`);
        const jual = acc?.jual ?? 0;
        rowTotalCents += acc?.jumlahCents ?? 0;
        cells[service.id] = {
          stok: facts.stok,
          jual,
          sisa: facts.stok - jual,
          sisaLedger: facts.sisaLedger,
          bb: Math.round((acc?.bb ?? 0) * 100) / 100,
          qris: Math.round((acc?.qris ?? 0) * 100) / 100,
          cash: Math.round((acc?.cash ?? 0) * 100) / 100,
          jumlah: fromCents(acc?.jumlahCents ?? 0),
        };
      }

      const inner = creatorCount.get(`${date}|${shiftId}|${rowBranchId}`);
      let staff = '-';
      if (inner && inner.size > 0) {
        let bestId: number | null = null;
        let bestCount = -1;
        for (const [id, count] of [...inner.entries()].sort((a, b) => a[0] - b[0])) {
          if (count > bestCount) {
            bestCount = count;
            bestId = id;
          }
        }
        if (bestId != null) staff = userName.get(bestId) ?? `User #${bestId}`;
      }

      return {
        date,
        shiftId,
        shiftName: templateById.get(shiftId)?.name ?? `Shift #${shiftId}`,
        branchId: rowBranchId,
        branchName: branchNameById.get(rowBranchId) ?? `Branch #${rowBranchId}`,
        staff,
        cells,
        totalJumlah: fromCents(rowTotalCents),
      };
    });

    let grandCents = 0;
    for (const row of rows) grandCents += toCents(row.totalJumlah);

    if (consolidated) {
      return {
        branchId: null,
        branchName: 'ALL BRANCHES',
        from,
        to,
        services,
        rows,
        grandJumlah: fromCents(grandCents),
      };
    }

    return {
      branchId,
      branchName: branchNameById.get(branchId) ?? `Branch #${branchId}`,
      from,
      to,
      services,
      rows,
      grandJumlah: fromCents(grandCents),
    };
  }

  /**
   * Movement facts (opening quantity + in-window ledger remainder) for one
   * (branch, service, shift row). Movements of the Jakarta day are scanned in
   * created_at order; a window is only known when the template exists.
   */
  private async computeMovements(
    branchId: number,
    serviceId: number,
    date: string,
    window: { start: Date; end: Date } | null
  ): Promise<MovementFacts> {
    if (!window) return { stok: 0, sisaLedger: null };

    const dayStart = jakartaDayStart(date);
    const movements = await prisma.stockMovement.findMany({
      where: { branchId, serviceId, createdAt: { gte: dayStart, lt: window.end } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { createdAt: true, quantity: true, quantityBefore: true, quantityAfter: true },
    });

    const before = movements.filter((m) => m.createdAt < window.start);
    const inWindow = movements.filter((m) => m.createdAt >= window.start);

    if (before.length > 0) {
      const stok = before[before.length - 1].quantityAfter;
      return { stok, sisaLedger: inWindow.length ? inWindow[inWindow.length - 1].quantityAfter : null };
    }
    if (inWindow.length > 0) {
      // Nobody counted the shelf before the window opened — the first
      // movement's quantityBefore is the opening count by definition.
      return { stok: inWindow[0].quantityBefore, sisaLedger: inWindow[inWindow.length - 1].quantityAfter };
    }

    // No movement that day at all: run the counter backwards from today's
    // branch_stocks.quantity by every movement delta at/after the window end.
    const [stock, after] = await Promise.all([
      prisma.branchStock.findUnique({
        where: { branchId_serviceId: { branchId, serviceId } },
        select: { quantity: true },
      }),
      prisma.stockMovement.aggregate({
        where: { branchId, serviceId, createdAt: { gte: window.end } },
        _sum: { quantity: true },
      }),
    ]);
    return { stok: (stock?.quantity ?? 0) - (after._sum.quantity ?? 0), sisaLedger: null };
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const stockItemReportRepository = new PrismaStockItemReportRepository();
