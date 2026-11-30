/**
 * Void request wire shapes (Android: PermintaanVoid).
 *
 * A cashier asks for a nota to be voided; an owner-equivalent approves or
 * rejects. The decision is NOT part of the OrderStatus chain: the chain stays
 * RECEIVED/PROCESSING/DONE/PICKED_UP/CANCELLED. An APPROVED decision flips the
 * order to CANCELLED and stamps orders.voided_at / orders.void_request_id so
 * the Wave 4 shift cash rekap can exclude the nota's payments.
 */

export type VoidDecision = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface VoidRequestView {
  id: number;
  branchId: number;
  orderId: number;
  /** The nota code, denormalised for the app list (no join needed client-side). */
  orderCode: string;
  reason: string;
  requestedBy: number | null;
  decision: VoidDecision;
  decidedBy: number | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface VoidRequestListResult {
  items: VoidRequestView[];
  total: number;
}
