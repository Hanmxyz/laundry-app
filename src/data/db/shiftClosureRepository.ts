/**
 * Prisma implementation of the shift closure repository.
 *
 * Closures are IMMUTABLE: this repository exposes create + reads only. The
 * duplicate-close guard is the UNIQUE(branch_id, business_date,
 * shift_template_id) index — a P2002 on it becomes a 409.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError } from '../../config/errors';
import { ShiftRecap } from '../../domain/reports/entity';
import { ShiftClosureListResult, ShiftClosureView } from '../../domain/shiftClosures/entity';
import { CreateShiftClosureInput, ShiftClosureRepository } from '../../domain/shiftClosures/repository';
import { PaginationParams } from '../../utils/pagination';

const closureInclude = {
  shiftTemplate: { select: { name: true } },
  closer: { select: { name: true } },
} satisfies Prisma.ShiftClosureInclude;

type ClosureRow = Prisma.ShiftClosureGetPayload<{ include: typeof closureInclude }>;

function toView(row: ClosureRow): ShiftClosureView {
  return {
    id: row.id,
    branchId: row.branchId,
    // DATE column stored as midnight UTC — slice the ISO date back out.
    businessDate: row.businessDate.toISOString().slice(0, 10),
    shiftTemplateId: row.shiftTemplateId,
    shiftName: row.shiftTemplate?.name ?? null,
    cash: String(row.cash),
    qris: String(row.qris),
    receivable: String(row.receivable),
    expenses: String(row.expenses),
    orderCount: row.orderCount,
    physicalCash: row.physicalCash == null ? null : String(row.physicalCash),
    variance: row.variance == null ? null : String(row.variance),
    settledAt: row.settledAt == null ? null : row.settledAt.toISOString(),
    // NOT `Boolean(row.late)`: NULL means "not settled yet", which is a third
    // state, not "on time".
    late: row.late,
    settled: row.settledAt != null,
    snapshot: row.snapshot as unknown as ShiftRecap,
    closedBy: row.closedBy,
    closedByName: row.closer?.name ?? null,
    closedAt: row.closedAt.toISOString(),
  };
}

function isDuplicateClosure(error: unknown): boolean {
  // shift_closures carries exactly ONE unique constraint besides the PK —
  // (branch_id, business_date, shift_template_id) — so any P2002 from its
  // insert IS a duplicate close. (Prisma 7's meta.target shape varies between
  // drivers: index name on one, column list on another.)
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export class PrismaShiftClosureRepository implements ShiftClosureRepository {
  async list(params: PaginationParams, scope: Record<string, unknown>): Promise<ShiftClosureListResult> {
    const where: Prisma.ShiftClosureWhereInput = {};
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const filters = params.filters ?? {};
    const from = filters.from;
    const to = filters.to;
    if (typeof from === 'string' || typeof to === 'string') {
      const range: Prisma.DateTimeFilter = {};
      if (typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
        range.gte = new Date(`${from}T00:00:00.000Z`);
      }
      if (typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
        range.lte = new Date(`${to}T00:00:00.000Z`);
      }
      where.businessDate = range;
    }

    const [rows, total] = await Promise.all([
      prisma.shiftClosure.findMany({
        where,
        include: closureInclude,
        orderBy: [{ businessDate: 'desc' }, { id: 'desc' }],
        skip: params.skip,
        take: params.take,
      }),
      prisma.shiftClosure.count({ where }),
    ]);

    return { items: rows.map(toView), total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ShiftClosureView | null> {
    const where: Prisma.ShiftClosureWhereInput = { id };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.shiftClosure.findFirst({ where, include: closureInclude });
    return row ? toView(row) : null;
  }

  async create(input: CreateShiftClosureInput): Promise<ShiftClosureView> {
    const recap = input.recap;
    const cashCents = Math.round(Number(recap.cash) * 100);

    // variance = physical_cash - cash, computed SERVER-side. NULL when the
    // operator did not count the drawer (an auto close settles nothing).
    let variance: string | null = null;
    if (input.physicalCash != null) {
      const physicalCents = Math.round(Number(input.physicalCash) * 100);
      variance = ((physicalCents - cashCents) / 100).toFixed(2);
    }

    try {
      const row = await prisma.shiftClosure.create({
        data: {
          branchId: input.branchId,
          businessDate: new Date(`${input.businessDate}T00:00:00.000Z`),
          shiftTemplateId: input.shiftTemplateId,
          cash: recap.cash,
          qris: recap.qris,
          receivable: recap.receivable,
          expenses: recap.expenses,
          orderCount: recap.orderCount,
          physicalCash: input.physicalCash,
          variance,
          settledAt: input.settledAt,
          late: input.late,
          snapshot: recap as unknown as Prisma.InputJsonValue,
          closedBy: input.closedBy,
        },
        include: closureInclude,
      });
      return toView(row);
    } catch (error) {
      if (isDuplicateClosure(error)) {
        throw new ConflictError(
          'This shift is already closed for that branch and date. Closures are immutable history — ' +
            'a second close is never written.'
        );
      }
      throw error;
    }
  }

  /**
   * AUTO-close guard (read-only): a PENDING void request on any order of the
   * (branch, date, shift) blocks the close — the recap cannot be frozen while
   * a nota may still flip to CANCELLED and return its money.
   */
  async assertNoPendingVoid(branchId: number, businessDate: string, shiftTemplateId: number): Promise<void> {
    const pending = await prisma.voidRequest.findFirst({
      where: {
        branchId,
        decision: 'PENDING',
        order: {
          branchId,
          shiftId: shiftTemplateId,
          businessDate: new Date(`${businessDate}T00:00:00.000Z`),
        },
      },
      select: { id: true, orderId: true },
    });
    if (pending) {
      throw new ConflictError(
        `Pending void request blocks the close: order in this shift has a PENDING void request ` +
          `(#${pending.id}) awaiting a decision. Resolve it first, then auto-close again.`
      );
    }
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const shiftClosureRepository = new PrismaShiftClosureRepository();
