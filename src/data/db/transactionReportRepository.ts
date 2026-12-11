/**
 * Prisma implementation of the per-TRANSACTION recap report ("Rekap" sheet).
 *
 * Scope: EVERY order whose business_date is in [from, to] for the caller's
 * branch (or every branch in consolidated mode) — a CANCELLED nota is listed
 * too, struck through, exactly like the paper form. Rows are ordered by
 * (business_date, daily_seq) and numbered 1..N in that order.
 *
 * Column sources (all batched — four queries for the whole report, never one
 * per nota):
 *   service qty — order_items.qty summed per (nota, service)
 *   Tambah Koin — coin_movements of type JUAL, sign-flipped positive; a coin
 *                 top-up is a WALLET credit, never an order_item
 *   QRIS / CASH — payments.amount by method
 *   BB          — orders.bb_amount
 * A voided nota (voided_at set, or status CANCELLED) keeps its quantities —
 * the goods left the shelf — but contributes 0 to QRIS / CASH / BB: the money
 * went back with the void.
 *
 * Service columns are derived from the DATA: a catalogue row earns a column
 * only when an order_item in range sold it. Printing a column for every active
 * service is what turned the previous sheet into 47 columns of noise.
 *
 * Money is accumulated in integer cents; a DECIMAL through a JS float is how
 * 25000 becomes 24999.999999999996.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import {
  TransactionReport,
  TransactionReportRepository,
  TransactionReportRow,
  TransactionReportServiceColumn,
} from '../../domain/reports/transactionReport';

/** Category -> the merged group header printed on row 2. */
const CATEGORY_GROUP_LABEL: Record<string, string> = {
  ITEM: 'AKSESORIS',
  FULL_SERVICE: 'FULL SERVICE',
  EXPRESS: 'LAYANAN EXPRESS',
  SELF_SERVICE: 'SELF SERVICE',
};

/** Unit suffix printed inside the column header. */
const UNIT_LABEL: Record<string, string> = {
  KG: 'kg',
  LOAD: 'load',
  SASET: 'saset',
  ITEM: 'pcs',
  COIN: 'koin',
  JERIGEN: 'jerigen',
};

function groupLabelOf(category: string): string {
  return CATEGORY_GROUP_LABEL[category] ?? 'AKSESORIS';
}

function unitLabelOf(unitType: string): string {
  return UNIT_LABEL[unitType] ?? unitType.toLowerCase();
}

function toCents(value: Prisma.Decimal | number | string): number {
  return Math.round(Number(value) * 100);
}

function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** qty is DECIMAL(10,3); three decimals is exact, no float drift to carry. */
function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export class PrismaTransactionReportRepository implements TransactionReportRepository {
  async computeTransactionReport(
    branchId: number | null,
    from: string,
    to: string
  ): Promise<TransactionReport | null> {
    const consolidated = branchId == null;

    let branchName = 'ALL BRANCHES';
    if (!consolidated) {
      const branch = await prisma.branch.findFirst({
        where: { id: branchId },
        select: { name: true },
      });
      if (!branch) return null;
      branchName = branch.name;
    }

    const branchFilter = consolidated ? {} : { branchId };
    const fromDate = new Date(`${from}T00:00:00.000Z`);
    const toDate = new Date(`${to}T00:00:00.000Z`);

    // ONE read of every nota in range, with its lines and payments. A voided
    // nota is deliberately NOT filtered out: the paper form lists it.
    const orders = await prisma.order.findMany({
      where: { ...branchFilter, businessDate: { gte: fromDate, lte: toDate } },
      select: {
        id: true,
        businessDate: true,
        dailySeq: true,
        customerName: true,
        garmentCount: true,
        status: true,
        voidedAt: true,
        bbAmount: true,
        createdById: true,
        shift: { select: { name: true } },
        items: { select: { serviceId: true, qty: true } },
        payments: { select: { method: true, amount: true } },
      },
      orderBy: [{ businessDate: 'asc' }, { dailySeq: 'asc' }],
    });

    // Column catalogue for exactly the services the range actually sold.
    const soldServiceIds = [...new Set(orders.flatMap((order) => order.items.map((line) => line.serviceId)))];
    const soldServices = soldServiceIds.length
      ? await prisma.service.findMany({
          where: { id: { in: soldServiceIds } },
          select: { id: true, name: true, category: true, unitType: true },
        })
      : [];

    const columns: TransactionReportServiceColumn[] = soldServices
      // A COIN service is a wallet top-up, not a service rendered: it is
      // carried by the fixed TAMBAH KOIN column, fed by the coin ledger.
      .filter((service) => service.unitType !== 'COIN')
      .map((service) => ({
        id: service.id,
        name: service.name,
        category: service.category,
        groupLabel: groupLabelOf(service.category),
        unitLabel: unitLabelOf(service.unitType),
        header: `${service.name} (${unitLabelOf(service.unitType)})`,
      }))
      .sort(
        (a, b) =>
          a.groupLabel.localeCompare(b.groupLabel) ||
          a.name.localeCompare(b.name) ||
          a.id - b.id
      );

    // Coin ledger: ONE grouped read for every nota in range.
    const orderIds = orders.map((order) => order.id);
    const coinRows = orderIds.length
      ? await prisma.coinMovement.findMany({
          where: { orderId: { in: orderIds }, type: 'JUAL' },
          select: { orderId: true, quantity: true },
        })
      : [];
    const coinsByOrder = new Map<number, number>();
    for (const row of coinRows) {
      if (row.orderId == null) continue;
      coinsByOrder.set(row.orderId, (coinsByOrder.get(row.orderId) ?? 0) + -row.quantity);
    }

    // The coin column exists when the shop offers coin top-ups or the range
    // actually moved coins; its header is the catalogue service name.
    const coinService = await prisma.service.findFirst({
      where: {
        unitType: 'COIN',
        isActive: true,
        ...(consolidated ? {} : { OR: [{ branchId: null }, { branchId }] }),
      },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: { name: true, unitType: true },
    });
    const coinHeader =
      coinService || coinRows.length > 0
        ? `${coinService?.name ?? 'Tambah Koin'} (${unitLabelOf(coinService?.unitType ?? 'COIN')})`
        : null;

    // Nota authors in ONE read.
    const staffIds = [
      ...new Set(orders.map((order) => order.createdById).filter((id): id is number => id != null)),
    ];
    const staff = staffIds.length
      ? await prisma.user.findMany({ where: { id: { in: staffIds } }, select: { id: true, name: true } })
      : [];
    const staffNameById = new Map(staff.map((user) => [user.id, user.name]));

    let qrisCents = 0;
    let cashCents = 0;
    let bbCents = 0;
    // Garment pieces, summed the same way as the money: a VOIDED nota keeps its
    // count on the struck-through line (the clothes did leave the shelf) but
    // contributes 0 to the total, exactly like QRIS / CASH / BB.
    let garmentCount = 0;

    const rows: TransactionReportRow[] = orders.map((order, index) => {
      const quantities: Record<number, number> = {};
      for (const line of order.items) {
        quantities[line.serviceId] = round3((quantities[line.serviceId] ?? 0) + Number(line.qty));
      }

      const voided = order.status === 'CANCELLED' || order.voidedAt != null;

      let orderQris = 0;
      let orderCash = 0;
      if (!voided) {
        for (const payment of order.payments) {
          if (payment.method === 'QRIS') orderQris += toCents(payment.amount);
          else if (payment.method === 'CASH') orderCash += toCents(payment.amount);
        }
      }
      const orderBb = voided ? 0 : toCents(order.bbAmount);

      qrisCents += orderQris;
      cashCents += orderCash;
      bbCents += orderBb;
      garmentCount += voided ? 0 : order.garmentCount;

      return {
        number: index + 1,
        date: order.businessDate.toISOString().slice(0, 10),
        shiftName: order.shift?.name ?? '',
        staff: order.createdById != null ? staffNameById.get(order.createdById) ?? '-' : '-',
        customer: order.customerName,
        garmentCount: order.garmentCount,
        status: order.status,
        voided,
        quantities,
        coins: coinsByOrder.get(order.id) ?? 0,
        qris: fromCents(orderQris),
        cash: fromCents(orderCash),
        bb: fromCents(orderBb),
      };
    });

    return {
      branchId: consolidated ? null : branchId,
      branchName,
      from,
      to,
      columns,
      coinHeader,
      rows,
      totals: {
        qris: fromCents(qrisCents),
        cash: fromCents(cashCents),
        bb: fromCents(bbCents),
        garmentCount,
      },
    };
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const transactionReportRepository = new PrismaTransactionReportRepository();
