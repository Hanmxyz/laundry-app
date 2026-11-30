/**
 * Prisma implementation of the expense repository.
 *
 * Soft delete is `status = INACTIVE` — a voided expense stays on the books as
 * an audited row rather than vanishing, and there is deliberately no DELETE
 * path. Default lists hide INACTIVE rows unless `?status=INACTIVE`.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { CreateExpenseInput, ExpenseRepository } from '../../domain/expenses/repository';
import { ExpenseListResult, ExpenseStatus, ExpenseView } from '../../domain/expenses/entity';
import { PaginationParams } from '../../utils/pagination';

function toView(row: Prisma.ExpenseGetPayload<object>): ExpenseView {
  return {
    id: row.id,
    branchId: row.branchId,
    category: row.category,
    amount: String(row.amount),
    note: row.note,
    recordedBy: row.recordedBy,
    recordedAt: row.recordedAt.toISOString(),
    status: row.status as ExpenseStatus,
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

    const row = await prisma.expense.findFirst({ where });
    return row ? toView(row) : null;
  }

  async create(input: CreateExpenseInput): Promise<ExpenseView> {
    const row = await prisma.expense.create({
      data: {
        branchId: input.branchId,
        category: input.category,
        amount: input.amount,
        note: input.note,
        recordedBy: input.recordedBy,
      },
    });
    return toView(row);
  }

  async setStatus(id: number, branchId: number, status: ExpenseStatus): Promise<ExpenseView | null> {
    // A row outside the caller's branch is a 404, not a 403 — the same rule as
    // every other tenant-scoped module.
    const existing = await prisma.expense.findFirst({ where: { id, branchId } });
    if (!existing) return null;

    const row = await prisma.expense.update({ where: { id }, data: { status } });
    return toView(row);
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const expenseRepository = new PrismaExpenseRepository();
