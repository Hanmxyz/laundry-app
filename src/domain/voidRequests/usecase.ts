/**
 * Void-request usecases.
 *
 * The rules that live here are true regardless of the route: the branch comes
 * from the session, a nota can only be void-requested while it is still
 * voidable (RECEIVED/PROCESSING — never CANCELLED or PICKED_UP), one order
 * carries at most one PENDING request, and a requester may never decide their
 * own request.
 */
import { ConflictError, ForbiddenError, NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { orderRepository } from '../../data/db/orderRepository';
import { VoidRequestListResult, VoidRequestView } from './entity';
import { CreateVoidRequestInput, DecideVoidRequestInput, VoidRequestRepository } from './repository';
import { CreateVoidRequestPayload, DecideVoidRequestPayload } from './validation';

/** Order stages a void may still be requested for / approved from. */
const VOIDABLE_STAGES = ['RECEIVED', 'PROCESSING'] as const;

export class ListVoidRequestsUsecase {
  constructor(private readonly repository: VoidRequestRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<VoidRequestListResult> {
    return this.repository.list(params, scope);
  }
}

export class GetVoidRequestUsecase {
  constructor(private readonly repository: VoidRequestRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<VoidRequestView> {
    const row = await this.repository.findByIdScoped(id, scope);
    if (!row) throw new NotFoundError('Void request');
    return row;
  }
}

export class CreateVoidRequestUsecase {
  constructor(private readonly repository: VoidRequestRepository) {}

  async execute(
    orderId: number,
    payload: CreateVoidRequestPayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<VoidRequestView> {
    const branchId = requireWriteBranchId(scope, 'requesting a void');

    // The order must be in this branch and still voidable. A CANCELLED nota is
    // already void; a PICKED_UP one is out of the shop and cannot be called back.
    const order = await orderRepository.findByIdScoped(orderId, { branchId });
    if (!order) throw new NotFoundError('Order');
    if (!VOIDABLE_STAGES.includes(order.status as (typeof VOIDABLE_STAGES)[number])) {
      throw new ConflictError(
        `Order ${order.code} is ${order.status}. A void can only be requested while the nota is ` +
          `${VOIDABLE_STAGES.join(' or ')}.`
      );
    }

    const input: CreateVoidRequestInput = {
      branchId,
      orderId,
      reason: payload.reason,
      requestedBy: actorId,
    };

    return this.repository.create(input);
  }
}

export class DecideVoidRequestUsecase {
  constructor(private readonly repository: VoidRequestRepository) {}

  async execute(
    id: number,
    payload: DecideVoidRequestPayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<VoidRequestView> {
    const branchId = requireWriteBranchId(scope, 'deciding a void request');

    const current = await this.repository.findByIdScoped(id, { branchId });
    if (!current) throw new NotFoundError('Void request');

    // Separation of duties: the cashier who asked cannot approve their own ask.
    // This holds even for an ADMIN_CABANG who filed the request themselves.
    if (actorId !== null && current.requestedBy !== null && actorId === current.requestedBy) {
      throw new ForbiddenError(
        'You cannot decide your own void request. Another authorised user must approve or reject it.'
      );
    }

    if (current.decision !== 'PENDING') {
      throw new ConflictError(`Void request ${id} is already ${current.decision}.`);
    }

    const input: DecideVoidRequestInput = {
      branchId,
      id,
      decision: payload.decision,
      decidedBy: actorId,
    };

    return this.repository.decide(input);
  }
}
