/**
 * Prisma implementation of the shift recap computation.
 *
 * Scope: orders/payments whose business_date = date AND shift_id =
 * shiftTemplateId, in the caller's branch. Orders cancelled via an approved
 * void (orders.voided_at NOT NULL) and their payments are EXCLUDED — the
 * money left the drawer when the void was granted. Expenses have no shift
 * link, so they are scoped by branch + Jakarta calendar date of recorded_at,
 * INACTIVE rows excluded.
 *
 * Money is summed in integer cents: a DECIMAL through a JS float accumulator
 * is how 25000 becomes 24999.999999999996.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { CashierRecap, ShiftRecap } from '../../domain/reports/entity';
import { ShiftRecapRepository } from '../../domain/reports/repository';

/** Decimal | number | string -> integer cents. */
function toCents(value: Prisma.Decimal | number | string): number {
  return Math.round(Number(value) * 100);
}

function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** A TIME(0) column may come back as a Date or a "HH:MM:SS" string. */
function formatTime(value: Date | string): string {
  if (value instanceof Date) {
    const h = String(value.getUTCHours()).padStart(2, '0');
    const m = String(value.getUTCMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }
  return String(value).slice(0, 5);
}

export class PrismaShiftRecapRepository implements ShiftRecapRepository {
  async computeShiftRecap(branchId: number | null, date: string, shiftTemplateId: number): Promise<ShiftRecap | null> {
    // The template must belong to the caller's branch — a template from
    // another branch is a 404, never a leak of its window. In the CONSOLIDATED
    // mode (branchId = null) the template lookup keeps its per-branch shape:
    // shift templates are per-branch, so the shiftTemplateId still identifies
    // exactly one template belonging to exactly one branch — the row itself
    // carries the branch, and the orders/payments below aggregate without the
    // branch constraint (orders of that shiftId are by construction in that
    // branch's window; expenses have no shift link and sum across every
    // active branch on that date).
    const template = await prisma.shiftTemplate.findFirst({
      where: { id: shiftTemplateId, ...(branchId == null ? {} : { branchId }) },
      select: { id: true, name: true, startTime: true, endTime: true, branchId: true },
    });
    if (!template) return null;

    // In single-branch mode resolve the branch name for the summary; in the
    // consolidated mode the summary reports null/null — null MEANS consolidated.
    // The TEMPLATE's branch is still resolved: per-cashier detail rows are
    // tagged with it, because a shift template belongs to exactly one branch,
    // so every order/payment under that shiftId is that branch's by construction.
    const templateBranch = await prisma.branch.findUnique({
      where: { id: template.branchId },
      select: { id: true, name: true },
    });
    const branch =
      branchId != null
        ? await prisma.branch.findUnique({
            where: { id: branchId },
            select: { id: true, name: true },
          })
        : null;

    // business_date is a DATE column stored as midnight UTC — the same
    // convention the order repository writes.
    const businessDate = new Date(`${date}T00:00:00.000Z`);

    const branchFilter = branchId == null ? {} : { branchId };

    const orderWhere: Prisma.OrderWhereInput = {
      ...branchFilter,
      businessDate,
      shiftId: shiftTemplateId,
      voidedAt: null,
    };

    const [orders, payments, expenses] = await Promise.all([
      prisma.order.findMany({
        where: orderWhere,
        select: { id: true, bbAmount: true, createdById: true },
      }),
      prisma.payment.findMany({
        where: {
          ...branchFilter,
          shiftId: shiftTemplateId,
          // The payment inherits its business date from its nota, and a
          // voided nota's payments never count in the drawer.
          order: { businessDate, voidedAt: null },
        },
        select: { method: true, amount: true, receivedById: true },
      }),
      // Expenses carry no shift link: branch + Jakarta calendar date of the
      // record. recorded_at is a DATETIME, so the range is the Jakarta day.
      // Consolidated mode: the branch filter is dropped — expenses of every
      // active branch on that date are the money out.
      prisma.expense.findMany({
        where: {
          ...branchFilter,
          status: 'ACTIVE',
          recordedAt: {
            gte: new Date(`${date}T00:00:00.000+07:00`),
            lt: new Date(new Date(`${date}T00:00:00.000+07:00`).getTime() + 24 * 60 * 60 * 1000),
          },
        },
        select: { amount: true },
      }),
    ]);

    let cashCents = 0;
    let qrisCents = 0;
    // In consolidated mode each per-cashier row is tagged with the TEMPLATE's
    // branch (a template belongs to exactly one branch, so all of its shift's
    // notas are that branch's); in single-branch mode the tag is the branch
    // itself.
    const cashierBranch =
      branchId != null
        ? { id: branchId, name: branch?.name ?? `Branch #${branchId}` }
        : { id: templateBranch?.id ?? template.branchId, name: templateBranch?.name ?? null };
    const perCashier = new Map<number, { cash: number; qris: number; orderCount: number }>();

    const bucket = (userId: number) => {
      let row = perCashier.get(userId);
      if (!row) {
        row = { cash: 0, qris: 0, orderCount: 0 };
        perCashier.set(userId, row);
      }
      return row;
    };

    for (const payment of payments) {
      const cents = toCents(payment.amount);
      if (payment.method === 'CASH') cashCents += cents;
      else if (payment.method === 'QRIS') qrisCents += cents;
      if (payment.receivedById != null) {
        const row = perCashier.get(payment.receivedById) ?? { cash: 0, qris: 0, orderCount: 0 };
        if (payment.method === 'CASH') row.cash += cents;
        else if (payment.method === 'QRIS') row.qris += cents;
        perCashier.set(payment.receivedById, row);
      }
    }

    let receivableCents = 0;
    for (const order of orders) {
      receivableCents += toCents(order.bbAmount);
      if (order.createdById != null) bucket(order.createdById).orderCount += 1;
    }

    let expenseCents = 0;
    for (const expense of expenses) expenseCents += toCents(expense.amount);

    // Resolve cashier display names in one query.
    const userIds = [...perCashier.keys()];
    const users = userIds.length
      ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })
      : [];
    const nameById = new Map(users.map((user) => [user.id, user.name]));

    const perCashierView: CashierRecap[] = [...perCashier.entries()]
      .map(([userId, row]) => ({
        userId,
        name: nameById.get(userId) ?? `User #${userId}`,
        branchId: cashierBranch?.id ?? null,
        branchName: cashierBranch?.name ?? null,
        cash: fromCents(row.cash),
        qris: fromCents(row.qris),
        orderCount: row.orderCount,
      }))
      .sort((a, b) => a.userId - b.userId);

    return {
      date,
      shift: {
        id: template.id,
        name: template.name,
        startTime: formatTime(template.startTime),
        endTime: formatTime(template.endTime),
      },
      branchId,
      branchName: branch?.name ?? null,
      cash: fromCents(cashCents),
      qris: fromCents(qrisCents),
      receivable: fromCents(receivableCents),
      expenses: fromCents(expenseCents),
      orderCount: orders.length,
      perCashier: perCashierView,
    };
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const shiftRecapRepository = new PrismaShiftRecapRepository();
