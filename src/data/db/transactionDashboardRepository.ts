/**
 * Prisma implementation of the TRANSACTION DASHBOARD ("Data Transaksi").
 *
 * Four reads for the whole screen — branch, orders (with payments), shift
 * templates, expenses — and then every decision is made by the pure builder in
 * domain/reports/transactionDashboard.ts. No aggregation happens in SQL on
 * purpose: SUM() over DECIMAL returns a decimal this layer would have to parse
 * into a float to use, and the builder's integer-cent arithmetic is the thing
 * the unit tests pin down.
 *
 * Scope mirrors the shift recap report: `businessDate` inside [from, to] in the
 * caller's branch — or in EVERY branch when `branchId` is null (the consolidated
 * view of an ALL-scoped caller who selected no branch). `voided_at` NULL is
 * applied ONLY when the caller did not ask for the cancelled rows: the list
 * variant needs them loaded, and the pure builder is what keeps them out of
 * every money figure.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { jakartaBusinessDate } from '../../domain/shared/jakarta';
import {
  buildTransactionDashboard,
  TransactionDashboard,
  TransactionDashboardExpenseInput,
  TransactionDashboardOrderInput,
  TransactionDashboardPeriod,
  TransactionDashboardRepository,
  TransactionDashboardShiftInput,
} from '../../domain/reports/transactionDashboard';

/** Asia/Jakarta is UTC+7 all year (no DST) — a fixed offset is exact. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The instant the Jakarta calendar day `date` starts. */
function jakartaDayStart(date: string): Date {
  return new Date(`${date}T00:00:00.000+07:00`);
}

/**
 * A DECIMAL(14,2) through `toFixed(2)` — never through a float. `String(dec)`
 * would render `98000` as `"98000"` and `98000.5` as `"98000.5"`; the builder
 * normalises either form, but a fixed 2-decimal string keeps the row types
 * honest for anything else that reads them.
 */
function decimalString(value: Prisma.Decimal): string {
  return value.toFixed(2);
}

/** A TIME(0) column may come back as a Date or a "HH:MM:SS" string. */
function formatHHMM(value: Date | string): string {
  if (value instanceof Date) {
    const hour = String(value.getUTCHours()).padStart(2, '0');
    const minute = String(value.getUTCMinutes()).padStart(2, '0');
    return `${hour}:${minute}`;
  }
  return String(value).slice(0, 5);
}

export class PrismaTransactionDashboardRepository implements TransactionDashboardRepository {
  async computeTransactionDashboard(
    branchId: number | null,
    period: TransactionDashboardPeriod
  ): Promise<TransactionDashboard | null> {
    const consolidated = branchId == null;

    let branch: { id: number; name: string } | null = null;
    if (!consolidated) {
      branch = await prisma.branch.findFirst({
        where: { id: branchId },
        select: { id: true, name: true },
      });
      if (!branch) return null;
    }

    const branchFilter = consolidated ? {} : { branchId };
    // `business_date` is a DATE column, so a UTC-midnight bound matches the
    // calendar day exactly, with no timezone drift at either end.
    const fromDate = new Date(`${period.from}T00:00:00.000Z`);
    const toDate = new Date(`${period.to}T00:00:00.000Z`);

    const [orders, templates, expenses] = await Promise.all([
      prisma.order.findMany({
        where: {
          ...branchFilter,
          businessDate: { gte: fromDate, lte: toDate },
          // A cancelled nota is only READ when the caller asked to list it. The
          // builder excludes it from every figure either way, so loading it can
          // never move a number.
          ...(period.includeVoided ? {} : { voidedAt: null }),
        },
        select: {
          id: true,
          code: true,
          businessDate: true,
          dailySeq: true,
          shiftId: true,
          customerName: true,
          total: true,
          paidAmount: true,
          bbAmount: true,
          status: true,
          voidedAt: true,
          payments: { select: { method: true, amount: true } },
        },
        // Newest first in the database too: the builder sorts, but a truncated
        // read should already be the slice the screen shows.
        orderBy: [{ businessDate: 'desc' }, { dailySeq: 'desc' }],
      }),

      // EVERY template of the branch, active or not: an inactive template that
      // still carries sales in the range must keep its legend entry, and only
      // the builder can tell which ones those are.
      prisma.shiftTemplate.findMany({
        where: branchFilter,
        select: { id: true, name: true, startTime: true, endTime: true, isActive: true },
        orderBy: [{ startTime: 'asc' }, { id: 'asc' }],
      }),

      // Expenses carry NO shift link — they are branch + the Jakarta calendar
      // date of `recorded_at` — so they land in the summary only. ACTIVE rows
      // only: an INACTIVE expense was voided, and a voided cost is not a cost.
      prisma.expense.findMany({
        where: {
          ...branchFilter,
          status: 'ACTIVE',
          recordedAt: {
            gte: jakartaDayStart(period.from),
            lt: new Date(jakartaDayStart(period.to).getTime() + DAY_MS),
          },
        },
        select: { amount: true, recordedAt: true },
      }),
    ]);

    const orderRows: TransactionDashboardOrderInput[] = orders.map((order) => ({
      id: order.id,
      code: order.code,
      businessDate: order.businessDate.toISOString().slice(0, 10),
      dailySeq: order.dailySeq,
      shiftId: order.shiftId,
      customerName: order.customerName,
      total: decimalString(order.total),
      paidAmount: decimalString(order.paidAmount),
      balance: decimalString(order.bbAmount),
      status: order.status,
      // Either signal is enough: a voided nota carries `voided_at`, and a
      // cancelled one is refused by status even if nobody stamped the column.
      voided: order.voidedAt != null || order.status === 'CANCELLED',
      payments: order.payments.map((payment) => ({
        method: payment.method,
        amount: decimalString(payment.amount),
      })),
    }));

    const shiftRows: TransactionDashboardShiftInput[] = templates.map((template) => ({
      id: template.id,
      name: template.name,
      startTime: formatHHMM(template.startTime),
      endTime: formatHHMM(template.endTime),
      isActive: template.isActive,
    }));

    const expenseRows: TransactionDashboardExpenseInput[] = expenses.map((expense) => ({
      amount: decimalString(expense.amount),
      // Jakarta calendar date, computed with a timezone rather than the process
      // clock: a UTC server would otherwise file an 18:00 Jakarta expense on the
      // following day.
      businessDate: jakartaBusinessDate(expense.recordedAt),
    }));

    return buildTransactionDashboard({ branch, period, orders: orderRows, shifts: shiftRows, expenses: expenseRows });
  }
}

export const transactionDashboardRepository = new PrismaTransactionDashboardRepository();
