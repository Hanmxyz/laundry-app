/**
 * Prisma implementation of the expense repository.
 *
 * Soft delete is `status = INACTIVE` — a voided expense stays on the books as
 * an audited row rather than vanishing, and there is deliberately no DELETE
 * path. Default lists hide INACTIVE rows unless `?status=INACTIVE`.
 *
 * A RESTOCK expense writes three things at once: the expense header, its
 * `expense_items` lines and one `stock_movements` row per line. All of it is
 * committed in ONE transaction — money recorded without the stock it bought is
 * the exact failure this feature exists to prevent.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError } from '../../config/errors';
import {
  CreateExpenseInput,
  CreateExpenseItemInput,
  ExpenseRepository,
  RestockServiceInfo,
} from '../../domain/expenses/repository';
import {
  ExpenseItemView,
  ExpenseKind,
  ExpenseListResult,
  ExpenseStatus,
  ExpenseView,
} from '../../domain/expenses/entity';
import { fromCents, toCents } from '../../domain/shared/money';
import { PaginationParams } from '../../utils/pagination';

/** Every read joins the lines and their service — a restock row without them is unreadable. */
const expenseInclude = {
  items: {
    include: { service: { select: { code: true, name: true, unitType: true } } },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.ExpenseInclude;

type ExpenseRow = Prisma.ExpenseGetPayload<{ include: typeof expenseInclude }>;

/** `quantity x unitCost` in integer cents, so the subtotal can never disagree with its inputs. */
function subtotalOf(quantity: number, unitCost: string): string {
  return fromCents(quantity * toCents(unitCost));
}

function toItemView(item: ExpenseRow['items'][number]): ExpenseItemView {
  // A DECIMAL column arrives as a Decimal/string — normalise it to exactly two
  // decimals without ever going through a float.
  const unitCost = fromCents(toCents(String(item.unitCost)));

  return {
    serviceId: item.serviceId,
    code: item.service.code,
    name: item.service.name,
    unitType: item.service.unitType,
    quantity: item.quantity,
    unitCost,
    subtotal: subtotalOf(item.quantity, unitCost),
  };
}

/**
 * The per-unit figure to store in `expense_items.unit_cost` for a totalCost
 * line.
 *
 * The column is NOT NULL and is the audit's per-unit record, but the receipt's
 * money is the LINE total: 15 pieces totalling 10000 divides to
 * 666.666... which must be rounded to a 2-decimal column value (666.67). The
 * stored figure is therefore an ESTIMATE — quantity x unit_cost reproduces the
 * money only when the total divides evenly. The authoritative money is the
 * expense's `amount`, and the create response's `subtotal` carries the exact
 * line total so `amount = sum(subtotal)` holds there. Read-backs recompute the
 * subtotal from the stored estimate, so a totalCost line whose total does not
 * divide evenly reads back a rupiah (or cent) different from what was paid —
 * the header amount, not the line estimate, is what the ledger reconciles on.
 */
function storedUnitCostFor(line: CreateExpenseItemInput): string {
  if (line.totalCost !== undefined) {
    return fromCents(Math.round(toCents(line.totalCost) / line.quantity));
  }
  return line.unitCost as string;
}

/**
 * One line's exact money: the line total when the client sent one, otherwise
 * the quantity x unitCost product. The create response must satisfy
 * `amount = sum(items[].subtotal)` in every mode — for a totalCost line that
 * means the receipt figure EXACTLY, never the rounded per-unit estimate times
 * the quantity (15 x 666.67 = 10000.05 would contradict the header).
 */
function lineSubtotalFor(line: CreateExpenseItemInput): string {
  if (line.totalCost !== undefined) {
    return fromCents(toCents(line.totalCost));
  }
  return subtotalOf(line.quantity, line.unitCost as string);
}

/** A restock line as the create path needs it: the stored estimate plus the exact money. */
function toRestockLine(line: CreateExpenseItemInput): {
  serviceId: number;
  quantity: number;
  unitCost: string;
  subtotal: string;
} {
  return {
    serviceId: line.serviceId,
    quantity: line.quantity,
    unitCost: storedUnitCostFor(line),
    subtotal: lineSubtotalFor(line),
  };
}

function toView(row: ExpenseRow): ExpenseView {
  return {
    id: row.id,
    branchId: row.branchId,
    kind: row.expenseKind as ExpenseKind,
    category: row.category,
    // DECIMAL arrives as a Decimal/string; normalise to exactly two decimals so
    // the wire shape matches every other money field (never "50000").
    amount: fromCents(toCents(String(row.amount))),
    note: row.note,
    recordedBy: row.recordedBy,
    recordedAt: row.recordedAt.toISOString(),
    status: row.status as ExpenseStatus,
    // OPERATIONAL rows have no lines and must serialise as `[]`, never null.
    items: row.items.map(toItemView),
  };
}

export class PrismaExpenseRepository implements ExpenseRepository {
  async list(params: PaginationParams, scope: Record<string, unknown>): Promise<ExpenseListResult> {
    const where: Prisma.ExpenseWhereInput = {};
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const filters = params.filters ?? {};

    const status = String(filters.status ?? '').toUpperCase();
    if (['ACTIVE', 'INACTIVE'].includes(status)) {
      where.status = status as ExpenseStatus;
    } else {
      // Default list hides voided rows, matching the catalogue convention.
      where.status = 'ACTIVE';
    }

    // `?kind=` is a convenience filter, not a contract: an unknown value is
    // ignored rather than 400-ing, so a stale client bookmark keeps working.
    const kind = String(filters.kind ?? '').toUpperCase();
    if (['OPERATIONAL', 'RESTOCK'].includes(kind)) {
      where.expenseKind = kind as ExpenseKind;
    }

    const category = typeof filters.category === 'string' ? filters.category.trim() : '';
    if (category) where.category = category;

    const from = filters.from;
    const to = filters.to;
    if (typeof from === 'string' || typeof to === 'string') {
      const range: Prisma.DateTimeFilter = {};
      if (typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
        range.gte = new Date(`${from}T00:00:00.000Z`);
      }
      if (typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
        // Inclusive end date: the whole day, not midnight of it.
        range.lt = new Date(`${to}T00:00:00.000Z`);
        range.lt.setUTCDate(range.lt.getUTCDate() + 1);
      }
      where.recordedAt = range;
    }

    const search = params.search?.trim();
    if (search) {
      where.OR = [{ category: { contains: search } }, { note: { contains: search } }];
    }

    const [rows, total] = await Promise.all([
      prisma.expense.findMany({
        where,
        include: expenseInclude,
        orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
        skip: params.skip,
        take: params.take,
      }),
      prisma.expense.count({ where }),
    ]);

    return { items: rows.map(toView), total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ExpenseView | null> {
    const where: Prisma.ExpenseWhereInput = { id };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.expense.findFirst({ where, include: expenseInclude });
    return row ? toView(row) : null;
  }

  async findRestockServices(
    branchId: number,
    serviceIds: readonly number[]
  ): Promise<RestockServiceInfo[]> {
    if (serviceIds.length === 0) return [];

    // A branch may buy the GLOBAL catalogue (branch_id NULL) and its OWN private
    // rows — nothing else. A foreign branch's item therefore does not resolve,
    // which is what makes the lookup branch-filtered.
    const rows = await prisma.service.findMany({
      where: {
        id: { in: [...serviceIds] },
        OR: [{ branchId: null }, { branchId }],
      },
      select: {
        id: true,
        code: true,
        name: true,
        unitType: true,
        tracksStock: true,
        isActive: true,
        branchId: true,
      },
    });

    return rows;
  }

  /**
   * Create the expense, its lines and the shelf movements in ONE transaction.
   *
   * CONCURRENCY: two restocks of the same item racing both read `quantityBefore`
   * before either writes, so the recorded `quantityBefore`/`quantityAfter` of the
   * loser can be stale while the counter itself stays correct (the second write
   * sets an absolute value computed from its own read). This is the same shape as
   * the SALE path in orderRepository and this repo has no `SELECT … FOR UPDATE`
   * anywhere — consistency with the existing ledger beats row locking for one
   * path. The movement rows still sum correctly.
   */
  async create(input: CreateExpenseInput): Promise<ExpenseView> {
    return prisma.$transaction(async (tx) => {
      const created = await tx.expense.create({
        data: {
          branchId: input.branchId,
          expenseKind: input.kind,
          category: input.category,
          amount: input.amount,
          note: input.note,
          recordedBy: input.recordedBy,
        },
      });

      const lines = input.items ?? [];

      const restockLines = lines.map(toRestockLine);

      if (input.kind === 'RESTOCK' && restockLines.length > 0) {
        await tx.expenseItem.createMany({
          data: restockLines.map((line) => ({
            expenseId: created.id,
            serviceId: line.serviceId,
            quantity: line.quantity,
            // For a totalCost line this is the rounded per-unit ESTIMATE; the
            // authoritative money is the header amount (see storedUnitCostFor).
            unitCost: line.unitCost,
          })),
        });

        for (const line of restockLines) {
          const counter = await tx.branchStock.findUnique({
            where: {
              branchId_serviceId: { branchId: input.branchId, serviceId: line.serviceId },
            },
          });

          const quantityBefore = counter?.quantity ?? 0;
          const quantityAfter = quantityBefore + line.quantity;

          await tx.branchStock.upsert({
            where: {
              branchId_serviceId: { branchId: input.branchId, serviceId: line.serviceId },
            },
            create: {
              branchId: input.branchId,
              serviceId: line.serviceId,
              quantity: quantityAfter,
            },
            update: { quantity: quantityAfter },
          });

          await tx.stockMovement.create({
            data: {
              branchId: input.branchId,
              serviceId: line.serviceId,
              type: 'PURCHASE',
              quantity: line.quantity,
              quantityBefore,
              quantityAfter,
              note: `Restock expense #${created.id}`,
              createdById: input.recordedBy,
            },
          });
        }
      }

      const row = await tx.expense.findUniqueOrThrow({
        where: { id: created.id },
        include: expenseInclude,
      });

      const view = toView(row);

      // The create response must carry the EXACT line money: a read-back
      // recomputes subtotals from the stored per-unit estimate, but the client
      // that just filed the receipt needs `amount = sum(subtotal)` to hold on
      // the values it sent (see lineSubtotalFor).
      const exactSubtotals = new Map(restockLines.map((line) => [line.serviceId, line.subtotal]));
      view.items = view.items.map((item) => {
        const exact = exactSubtotals.get(item.serviceId);
        return exact === undefined ? item : { ...item, subtotal: exact };
      });

      return view;
    });
  }

  /**
   * Flip the status, reversing the shelf movement when the row is a RESTOCK.
   *
   * VOID (ACTIVE -> INACTIVE) refuses with 409 when any line's stock is no longer
   * on the shelf: you cannot un-buy what you already sold, and a negative counter
   * would corrupt every stock report from that day on. The operator fixes the
   * shelf with a manual count (PUT /api/branch-stocks/:serviceId) and voids after.
   *
   * RE-ACTIVATE (INACTIVE -> ACTIVE) is symmetric: add the quantity back and
   * append a second PURCHASE row.
   *
   * Same status -> no movement rows at all (idempotent). The status write and the
   * stock writes share one transaction, so a failure leaves neither behind.
   */
  async setStatus(
    id: number,
    branchId: number,
    status: ExpenseStatus,
    actorId: number | null
  ): Promise<ExpenseView | null> {
    return prisma.$transaction(async (tx) => {
      // A row outside the caller's branch is a 404, not a 403 — the same rule as
      // every other tenant-scoped module.
      const existing = await tx.expense.findFirst({
        where: { id, branchId },
        include: expenseInclude,
      });
      if (!existing) return null;

      // Idempotent: re-sending the current status claims nothing moved.
      if (existing.status === status) return toView(existing);

      if (existing.expenseKind === 'RESTOCK' && existing.items.length > 0) {
        const lines = existing.items.map((item) => ({
          serviceId: item.serviceId,
          code: item.service.code,
          name: item.service.name,
          quantity: item.quantity,
        }));

        const counters = await tx.branchStock.findMany({
          where: { branchId, serviceId: { in: lines.map((line) => line.serviceId) } },
        });
        const quantityByService = new Map<number, number>(
          counters.map((counter) => [counter.serviceId, counter.quantity])
        );

        if (status === 'INACTIVE') {
          // Guard EVERY line before writing anything: a partial reversal is worse
          // than a refused one.
          for (const line of lines) {
            const current = quantityByService.get(line.serviceId) ?? 0;
            if (current < line.quantity) {
              throw new ConflictError(
                `Cannot void restock expense #${id}: ${line.name} (${line.code}) still has only ` +
                  `${current} on the shelf but the expense added ${line.quantity}. ` +
                  'The stock was already sold or counted down — record a manual shelf count for ' +
                  'this item first, then void the expense.'
              );
            }
          }

          for (const line of lines) {
            const current = quantityByService.get(line.serviceId) ?? 0;
            const quantityAfter = current - line.quantity;

            await tx.branchStock.update({
              where: { branchId_serviceId: { branchId, serviceId: line.serviceId } },
              data: { quantity: quantityAfter },
            });

            await tx.stockMovement.create({
              data: {
                branchId,
                serviceId: line.serviceId,
                type: 'PURCHASE_VOID',
                quantity: -line.quantity,
                quantityBefore: current,
                quantityAfter,
                note: `Void restock expense #${id}`,
                createdById: actorId,
              },
            });
          }
        } else {
          for (const line of lines) {
            const quantityBefore = quantityByService.get(line.serviceId) ?? 0;
            const quantityAfter = quantityBefore + line.quantity;

            await tx.branchStock.upsert({
              where: { branchId_serviceId: { branchId, serviceId: line.serviceId } },
              create: { branchId, serviceId: line.serviceId, quantity: quantityAfter },
              update: { quantity: quantityAfter },
            });

            await tx.stockMovement.create({
              data: {
                branchId,
                serviceId: line.serviceId,
                type: 'PURCHASE',
                quantity: line.quantity,
                quantityBefore,
                quantityAfter,
                note: `Re-activated restock expense #${id}`,
                createdById: actorId,
              },
            });
          }
        }
      }

      const row = await tx.expense.update({
        where: { id },
        data: { status },
        include: expenseInclude,
      });

      return toView(row);
    });
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const expenseRepository = new PrismaExpenseRepository();
