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
  async computeShiftRecap(branchId: number, date: string, shiftTemplateId: number): Promise<ShiftRecap | null> {
    // The template must belong to the caller's branch — a template from
    // another branch is a 404, never a leak of its window.
    const template = await prisma.shiftTemplate.findFirst({
      where: { id: shiftTemplateId, branchId },
      select: { id: true, name: true, startTime: true, endTime: true },
    });
    if (!template) return null;

    // business_date is a DATE column stored as midnight UTC — the same
    // convention the order repository writes.
    const businessDate = new Date(`${date}T00:00:00.000Z`);

    const orderWhere: Prisma.OrderWhereInput = {
      branchId,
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
          branchId,
          shiftId: shiftTemplateId,
          // The payment inherits its business date from its nota, and a
          // voided nota's payments never count in the drawer.
          order: { businessDate, voidedAt: null },
        },
        select: { method: true, amount: true, receivedById: true },
      }),
      // Expenses carry no shift link: branch + Jakarta calendar date of the
      // record. recorded_at is a DATETIME, so the range is the Jakarta day.
      prisma.expense.findMany({
        where: {
          branchId,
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
