/**
 * Types for per-branch stock (Phase 4).
 *
 * THE DESIGN DECISION THIS FILE ENCODES (hanz, 2026-11-27): the branch counts
 * its own shelf. `quantity` is entered MANUALLY — there is no central warehouse
 * pool and therefore no transfer step to derive it from. Manual does not mean
 * unrecorded: every write also appends a `StockMovement` carrying the signed
 * delta plus the before/after counters.
 *
 * A missing `branch_stocks` row means "never counted", which the API presents
 * as 0. The matrix endpoint materialises those pairs instead of omitting them,
 * so an operator never has to distinguish "absent" from "unknown".
 */

/** Sortable columns for the stock matrix. Anything else is clamped away. */
export const BRANCH_STOCK_SORT_FIELDS = ['code', 'name', 'quantity'] as const;

/** Sortable columns for the movement history. */
export const MOVEMENT_SORT_FIELDS = ['id', 'createdAt'] as const;

/**
 * One cell of the matrix: a product the branch could sell, and how many it says
 * it holds.
 *
 * `hasCount` distinguishes "counted, and the count is 0" from "never counted".
 * Both read as `quantity: 0` for arithmetic, but the UI can prompt for a first
 * count only where it is genuinely missing.
 */
export interface BranchStockView {
  productId: number;
  code: string;
  name: string;
  unit: string;
  /** Selling price as a STRING — it is a DECIMAL column. */
  price: string;
  quantity: number;
  minStock: number;
  /** `quantity <= minStock` — the reorder hint, not a hard block. */
  belowMinStock: boolean;
  hasCount: boolean;
  updatedAt: string | null;
}

/** Append-only ledger row, presented with the product it concerns. */
export interface StockMovementRecord {
  id: number;
  branchId: number;
  productId: number;
  productCode: string;
  productName: string;
  type: 'OPENING' | 'ADJUSTMENT' | 'SALE' | 'TRANSFER_IN' | 'TRANSFER_OUT';
  /** Signed delta: positive counted in, negative counted out. */
  quantity: number;
  quantityBefore: number;
  quantityAfter: number;
  note: string | null;
  createdById: number | null;
  createdAt: string;
}

export interface StockMovementListResult {
  items: StockMovementRecord[];
  total: number;
}

/**
 * Outcome of a manual count.
 *
 * `changed: false` is a legitimate success: the operator re-submitted the number
 * already on file. No movement row is written in that case, because a
 * zero-quantity movement would be a lie — it would claim the shelf moved when it
 * did not.
 */
export interface SetStockResult {
  changed: boolean;
  stock: BranchStockView;
  movement: StockMovementRecord | null;
}
