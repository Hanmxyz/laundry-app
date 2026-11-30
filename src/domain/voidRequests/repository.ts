/**
 * Persistence contract for void requests.
 *
 * A void request and the order state it implies must commit together, so both
 * the create (one PENDING per order) and the decide (flip the order, stamp the
 * void) live behind one repository — never two transactions that could drift.
 */
import { PaginationParams } from '../../utils/pagination';
import { VoidDecision, VoidRequestListResult, VoidRequestView } from './entity';

export interface CreateVoidRequestInput {
  branchId: number;
  orderId: number;
  reason: string;
  requestedBy: number | null;
}

export interface DecideVoidRequestInput {
  branchId: number;
  id: number;
  decision: Exclude<VoidDecision, 'PENDING'>;
  decidedBy: number | null;
}

export interface VoidRequestRepository {
  /** Scoped list, `?status=PENDING|APPROVED|REJECTED` narrows it. */
  list(params: PaginationParams, scope: Record<string, unknown>): Promise<VoidRequestListResult>;

  /** Scoped detail; outside the caller's scope -> null (404). */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<VoidRequestView | null>;

  /**
   * File a void request. Throws ConflictError (409) when the order is not in
   * scope, is already CANCELLED/PICKED_UP, or already has a PENDING request.
   */
  create(input: CreateVoidRequestInput): Promise<VoidRequestView>;

  /**
   * Approve or reject a PENDING request. APPROVED flips the order to CANCELLED
   * (allowed only from RECEIVED/PROCESSING) and stamps voided_at /
   * void_request_id on it, all in ONE transaction. Throws ConflictError (409)
   * when the request is not PENDING anymore or the order has moved past the
   * voidable stages; NotFoundError when the id is not in the branch.
   */
  decide(input: DecideVoidRequestInput): Promise<VoidRequestView>;
}
