/**
 * Price history wire shapes (Android: PerubahanHarga / RiwayatHarga).
 *
 * Append-only. Rows are written AUTOMATICALLY by the service PUT (a base
 * change: branchId NULL) and the branch override upsert (branchId set), in the
 * same transaction. There is no write route: a client-fabricated history row
 * would be worse than no history.
 */

export interface PriceHistoryView {
  id: number;
  serviceId: number;
  /** NULL = a BASE (catalogue) change — visible to every branch. */
  branchId: number | null;
  oldPrice: string | null;
  newPrice: string;
  changedBy: number | null;
  effectiveAt: string;
}

export interface PriceHistoryListResult {
  items: PriceHistoryView[];
  total: number;
}
