import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError } from '../../config/errors';
import {
  CloseShiftResult,
  ShiftLineView,
  ShiftListResult,
  ShiftView,
  StockAdjustment,
} from '../../domain/shifts/entity';
import { CloseShiftInput, OpenShiftInput, ShiftRepository } from '../../domain/shifts/repository';
import { fromCents, toCents } from '../../domain/shared/money';
import { PaginationParams } from '../../utils/pagination';

/** A shift row with its opname lines and their product. */
type ShiftWithLines = Prisma.ShiftSessionGetPayload<{
  include: { lines: { include: { product: true } } };
}>;

type OpnameLineWithProduct = Prisma.StockOpnameLineGetPayload<{ include: { product: true } }>;

/**
 * A `DATE` column comes back as a Date at midnight UTC. Slicing the ISO string
 * gives the stored calendar date without shifting it through the process
 * timezone — `toLocaleDateString()` here would turn 2026-11-27 into 2026-11-26
 * for any server east of UTC.
 */
function toBusinessDateString(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function toLineView(row: OpnameLineWithProduct): ShiftLineView {
  return {
    id: row.id,
    productId: row.productId,
    productCode: row.product.code,
    productName: row.product.name,
    unit: row.product.unit,
    openingQty: row.openingQty,
    soldQty: row.soldQty,
    closingQty: row.closingQty,
    difference: row.difference,
  };
}

function toShiftView(row: ShiftWithLines, includeLines: boolean): ShiftView {
  return {
    id: row.id,
    branchId: row.branchId,
    shiftNo: row.shiftNo,
    businessDate: toBusinessDateString(row.businessDate),
    status: row.status,
    openingCash: String(row.openingCash),
    closingCash: row.closingCash === null ? null : String(row.closingCash),
    cashExpected: row.cashExpected === null ? null : String(row.cashExpected),
    cashVariance: row.cashVariance === null ? null : String(row.cashVariance),
    openingNote: row.openingNote,
    closingNote: row.closingNote,
    openedById: row.openedById,
    closedById: row.closedById,
    openedAt: row.openedAt.toISOString(),
    closedAt: row.closedAt === null ? null : row.closedAt.toISOString(),
    ...(includeLines
      ? { lines: [...row.lines].sort((a, b) => a.product.name.localeCompare(b.product.name)).map(toLineView) }
      : {}),
  };
}

const WITH_LINES = { lines: { include: { product: true } } } as const;

export class PrismaShiftRepository implements ShiftRepository {
  async list(params: PaginationParams, scope: Record<string, unknown>): Promise<ShiftListResult> {
    const where: Prisma.ShiftSessionWhereInput = {};

    // Session-derived tenant selector, mapped onto this table's own column.
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const filters = params.filters ?? {};

    const status = String(filters.status ?? '').toUpperCase();
    if (status === 'OPEN' || status === 'CLOSED') where.status = status;

    const businessDate = filters.businessDate;
    if (typeof businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
      where.businessDate = new Date(`${businessDate}T00:00:00.000Z`);
    }

    const [rows, total] = await Promise.all([
      prisma.shiftSession.findMany({
        where,
        include: WITH_LINES,
        orderBy: [{ businessDate: 'desc' }, { shiftNo: 'desc' }],
        skip: params.skip,
        take: params.take,
      }),
      prisma.shiftSession.count({ where }),
    ]);

    return { items: rows.map((row) => toShiftView(row, false)), total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ShiftView | null> {
    const where: Prisma.ShiftSessionWhereInput = { id };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.shiftSession.findFirst({ where, include: WITH_LINES });
    return row ? toShiftView(row, true) : null;
  }

  async findOpenByBranch(branchId: number): Promise<ShiftView | null> {
    const row = await prisma.shiftSession.findFirst({
      where: { branchId, status: 'OPEN' },
      include: WITH_LINES,
    });
    return row ? toShiftView(row, true) : null;
  }

  /**
   * Open a shift and snapshot the shelf atomically.
   *
   * `openingQty` is read from `branch_stocks` INSIDE the transaction, so a sale
   * landing at the same moment either is included in the snapshot or waits — it
   * cannot slip between "we read the shelf" and "we stored the shift".
   */
  async open(input: OpenShiftInput): Promise<ShiftView> {
    const dateOnly = new Date(`${input.businessDate}T00:00:00.000Z`);

    try {
      return await prisma.$transaction(async (tx) => {
        // Race guard. The database also enforces this with a generated column +
        // unique index, so a concurrent double-open fails even past this check.
        const alreadyOpen = await tx.shiftSession.findFirst({
          where: { branchId: input.branchId, status: 'OPEN' },
          select: { id: true },
        });
        if (alreadyOpen) {
          throw new ConflictError('This branch already has an OPEN shift.');
        }

        const last = await tx.shiftSession.findFirst({
          where: { branchId: input.branchId, businessDate: dateOnly },
          orderBy: { shiftNo: 'desc' },
          select: { shiftNo: true },
        });
        const shiftNo = (last?.shiftNo ?? 0) + 1;

        const shift = await tx.shiftSession.create({
          data: {
            branchId: input.branchId,
            shiftNo,
            businessDate: dateOnly,
            status: 'OPEN',
            openingCash: input.openingCash,
            openingNote: input.openingNote ?? null,
            openedById: input.openedById ?? null,
          },
          include: WITH_LINES,
        });

        // The snapshot: every product this branch currently holds a counter for.
        const stocks = await tx.branchStock.findMany({
          where: { branchId: input.branchId },
          orderBy: { productId: 'asc' },
        });

        if (stocks.length > 0) {
          await tx.stockOpnameLine.createMany({
            data: stocks.map((stock) => ({
              branchId: input.branchId,
              shiftId: shift.id,
              productId: stock.productId,
              openingQty: stock.quantity,
            })),
          });
        }

        const fresh = await tx.shiftSession.findUniqueOrThrow({
          where: { id: shift.id },
          include: WITH_LINES,
        });

        return toShiftView(fresh, true);
      });
    } catch (err) {
      // MySQL 1062 on the generated `open_branch_id` index, or on the
      // (branch, date, shift_no) key: both mean "this shift already exists".
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictError('This branch already has an OPEN shift.');
      }
      throw err;
    }
  }

  async setLineCount(
    shiftId: number,
    branchId: number,
    productId: number,
    closingQty: number
  ): Promise<ShiftLineView | null> {
    // Only an OPEN shift can be counted: a CLOSED shift is history and editing it
    // would rewrite a variance somebody already signed off.
    const shift = await prisma.shiftSession.findFirst({
      where: { id: shiftId, branchId, status: 'OPEN' },
      select: { id: true },
    });
    if (!shift) return null;

    const line = await prisma.stockOpnameLine.findFirst({
      where: { shiftId, branchId, productId },
      include: { product: true },
    });
    if (!line) return null;

    const updated = await prisma.stockOpnameLine.update({
      where: { id: line.id },
      data: { closingQty },
      include: { product: true },
    });

    return toLineView(updated);
  }

  /**
   * Close the shift: derive every line, push disagreements into the shelf, seal
   * the cash variance — all in one transaction.
   *
   * `difference` is deliberately allowed to be negative (stock found MORE than the
   * system expected). Hiding that would be as wrong as hiding a shortage.
   */
  async close(input: CloseShiftInput): Promise<CloseShiftResult | null> {
    return prisma.$transaction(async (tx) => {
      const shift = await tx.shiftSession.findFirst({
        where: { id: input.shiftId, branchId: input.branchId },
        include: WITH_LINES,
      });

      if (!shift) return null;
      if (shift.status === 'CLOSED') {
        throw new ConflictError('This shift is already CLOSED. A closed shift is history.');
      }

      const productIds = shift.lines.map((line) => line.productId);

      const stocks = await tx.branchStock.findMany({
        where: { branchId: input.branchId, productId: { in: productIds } },
      });
      const stockByProduct = new Map(stocks.map((stock) => [stock.productId, stock]));

      const products = await tx.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, code: true },
      });
      const codeByProduct = new Map(products.map((product) => [product.id, product.code]));

      const adjustments: StockAdjustment[] = [];
      let assumedUnchanged = 0;

      for (const line of shift.lines) {
        const stock = stockByProduct.get(line.productId);
        const expected = stock?.quantity ?? 0;

        // A line the operator never counted is finalised at the live shelf with a
        // zero difference — and counted below so the response can say so out loud.
        const counted = line.closingQty ?? expected;
        if (line.closingQty === null) assumedUnchanged += 1;

        const soldQty = line.openingQty - expected;
        const difference = counted - expected;

        await tx.stockOpnameLine.update({
          where: { id: line.id },
          data: { soldQty, closingQty: counted, difference },
        });

        if (difference !== 0) {
          await tx.branchStock.upsert({
            where: {
              branchId_productId: { branchId: input.branchId, productId: line.productId },
            },
            update: { quantity: counted },
            create: {
              branchId: input.branchId,
              productId: line.productId,
              quantity: counted,
            },
          });

          await tx.stockMovement.create({
            data: {
              branchId: input.branchId,
              productId: line.productId,
              type: 'ADJUSTMENT',
              quantity: difference,
              quantityBefore: expected,
              quantityAfter: counted,
              note: `Opname shift #${shift.shiftNo} (${toBusinessDateString(shift.businessDate)})`,
              createdById: input.closedById ?? null,
            },
          });

          adjustments.push({
            productId: line.productId,
            productCode: codeByProduct.get(line.productId) ?? '?',
            before: expected,
            counted,
            difference,
          });
        }
      }

      // Expected cash is the float plus every CASH payment written against this
      // shift. QRIS never touches the drawer, so it is excluded by the method
      // filter rather than subtracted afterwards. Integer cents keep the variance
      // exact — a float subtraction here produces variance like -0.0000001 that
      // then prints on a report.
      const cashPayments = await tx.payment.findMany({
        where: { shiftId: shift.id, method: 'CASH' },
        select: { amount: true },
      });

      const cashTakingsCents = cashPayments.reduce(
        (total, payment) => total + toCents(String(payment.amount)),
        0
      );
      const cashExpectedCents = toCents(String(shift.openingCash)) + cashTakingsCents;
      const cashExpected = fromCents(cashExpectedCents);
      const cashVariance = fromCents(toCents(String(input.closingCash)) - cashExpectedCents);

      const closed = await tx.shiftSession.update({
        where: { id: shift.id },
        data: {
          status: 'CLOSED',
          closingCash: input.closingCash,
          cashExpected,
          cashVariance,
          closingNote: input.closingNote ?? null,
          closedById: input.closedById ?? null,
          closedAt: new Date(),
        },
        include: WITH_LINES,
      });

      return {
        shift: toShiftView(closed, true),
        assumedUnchanged,
        adjustments,
      };
    });
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const shiftRepository = new PrismaShiftRepository();
