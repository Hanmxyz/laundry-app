/**
 * Prisma implementation of the void-request repository.
 *
 * The two invariants this file owns:
 *
 *   - AT MOST ONE PENDING request per order. MySQL has no partial unique
 *     index, so the rule is enforced inside the create transaction by locking
 *     the order row FOR UPDATE and re-checking — two cashiers filing at the
 *     same instant cannot both succeed.
 *   - An APPROVED decision flips the order to CANCELLED and stamps voided_at /
 *     void_request_id on it in the SAME transaction, so a voided nota can never
 *     exist without the decision that explains it (and vice versa).
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError, NotFoundError } from '../../config/errors';
import {
  CreateVoidRequestInput,
  DecideVoidRequestInput,
  VoidRequestRepository,
} from '../../domain/voidRequests/repository';
import {
  VoidDecision,
  VoidRequestListResult,
  VoidRequestView,
} from '../../domain/voidRequests/entity';
import { PaginationParams } from '../../utils/pagination';

type VoidRequestWithOrder = Prisma.VoidRequestGetPayload<{
  include: { order: { select: { code: true } } };
}>;

function toView(row: VoidRequestWithOrder): VoidRequestView {
  return {
    id: row.id,
    branchId: row.branchId,
    orderId: row.orderId,
    orderCode: row.order.code,
    reason: row.reason,
    requestedBy: row.requestedBy,
    decision: row.decision as VoidDecision,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt === null ? null : row.decidedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

const WITH_ORDER = { order: { select: { code: true } } } as const;

export class PrismaVoidRequestRepository implements VoidRequestRepository {
  async list(params: PaginationParams, scope: Record<string, unknown>): Promise<VoidRequestListResult> {
    const where: Prisma.VoidRequestWhereInput = {};
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const status = String(params.filters?.status ?? '').toUpperCase();
    if (['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
      where.decision = status as VoidDecision;
    }

    const [rows, total] = await Promise.all([
      prisma.voidRequest.findMany({
        where,
        include: WITH_ORDER,
        orderBy: [{ id: 'desc' }],
        skip: params.skip,
        take: params.take,
      }),
      prisma.voidRequest.count({ where }),
    ]);

    return { items: rows.map(toView), total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<VoidRequestView | null> {
    const where: Prisma.VoidRequestWhereInput = { id };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.voidRequest.findFirst({ where, include: WITH_ORDER });
    return row ? toView(row) : null;
  }

  async create(input: CreateVoidRequestInput): Promise<VoidRequestView> {
    return prisma.$transaction(async (tx) => {
      // Lock the order row: the "one PENDING per order" check below is only as
      // strong as this lock. A peer transaction filing at the same instant
      // waits here and then sees the request we are about to insert.
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${input.orderId} FOR UPDATE`;

      const order = await tx.order.findFirst({
        where: { id: input.orderId, branchId: input.branchId },
        select: { id: true, code: true, status: true },
      });
      if (!order) throw new NotFoundError('Order');

      if (order.status === 'CANCELLED' || order.status === 'PICKED_UP') {
        throw new ConflictError(
          `Order ${order.code} is ${order.status}. A void can only be requested while the nota is ` +
            'RECEIVED or PROCESSING.'
        );
      }

      const pending = await tx.voidRequest.findFirst({
        where: { orderId: input.orderId, decision: 'PENDING' },
        select: { id: true },
      });
      if (pending) {
        throw new ConflictError(
          `Order ${order.code} already has a PENDING void request (#${pending.id}). ` +
            'Decide that one first.'
        );
      }

      const row = await tx.voidRequest.create({
        data: {
          branchId: input.branchId,
          orderId: input.orderId,
          reason: input.reason,
          requestedBy: input.requestedBy,
        },
        include: WITH_ORDER,
      });

      return toView(row);
    });
  }

  async decide(input: DecideVoidRequestInput): Promise<VoidRequestView> {
    return prisma.$transaction(async (tx) => {
      const row = await tx.voidRequest.findFirst({
        where: { id: input.id, branchId: input.branchId },
        include: { order: { select: { id: true, code: true, status: true } } },
      });
      if (!row) throw new NotFoundError('Void request');

      if (row.decision !== 'PENDING') {
        throw new ConflictError(`Void request ${input.id} is already ${row.decision}.`);
      }

      if (input.decision === 'APPROVED') {
        // Only a nota still in RECEIVED/PROCESSING may be voided into CANCELLED.
        if (row.order.status !== 'RECEIVED' && row.order.status !== 'PROCESSING') {
          throw new ConflictError(
            `Order ${row.order.code} is ${row.order.status} — too late to void. ` +
              'A void can only be approved from RECEIVED or PROCESSING.'
          );
        }

        const now = new Date();
        await tx.order.update({
          where: { id: row.order.id },
          data: { status: 'CANCELLED', voidedAt: now, voidRequestId: row.id },
        });
      }

      const updated = await tx.voidRequest.update({
        where: { id: row.id },
        data: {
          decision: input.decision,
          decidedBy: input.decidedBy,
          decidedAt: new Date(),
        },
        include: WITH_ORDER,
      });

      return toView(updated);
    });
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const voidRequestRepository = new PrismaVoidRequestRepository();
