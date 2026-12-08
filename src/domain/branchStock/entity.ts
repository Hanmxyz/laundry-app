/**
 * Types for per-branch stock (Phase 4; re-pointed at SERVICES in Wave 5).
 *
 * THE DESIGN DECISION THIS FILE ENCODES (hanz, 2026-11-27): the branch counts
 * its own shelf. `quantity` is entered MANUALLY — there is no central warehouse
 * pool and therefore no transfer step to derive it from. Manual does not mean
 * unrecorded: every write also appends a `StockMovement` carrying the signed
 * delta plus the before/after counters.
 *
 * WAVE 5: the shelf rows are stock-tracked SERVICES (category ITEM), not a
 * separate product catalogue — the `products` table is retired. A missing
 * `branch_stocks` row means "never counted", which the API presents as 0. The
 * matrix endpoint materialises those pairs instead of omitting them, so an
 * operator never has to distinguish "absent" from "unknown".
 */

/** Sortable columns for the stock matrix. Anything else is clamped away. */
export const BRANCH_STOCK_SORT_FIELDS = ['code', 'name', 'quantity'] as const;

/** Sortable columns for the movement history. */
export const MOVEMENT_SORT_FIELDS = ['id', 'createdAt'] as const;

/**
 * Every reason a movement row can carry.
 *
 * Declared as a runtime array as well as a type so request validation can name
 * the allowed values in a 400 message instead of hand-copying the union and
 * letting the two drift apart.
 */
export const STOCK_MOVEMENT_TYPES = [
  'OPENING',
  'ADJUSTMENT',
  'SALE',
  'RESTORE',
  'TRANSFER_IN',
  'TRANSFER_OUT',
  'PURCHASE',
  'PURCHASE_VOID',
] as const;

export type StockMovementType = (typeof STOCK_MOVEMENT_TYPES)[number];

/** Type guard used by query-string validation. */
export function isStockMovementType(value: unknown): value is StockMovementType {
  return typeof value === 'string' && (STOCK_MOVEMENT_TYPES as readonly string[]).includes(value);
}

/** Shelf status derived from quantity against the service's reorder threshold. */
export type StockStatus = 'HABIS' | 'MENIPIS' | 'AMAN';

/** qty 0 -> HABIS; qty <= minStock -> MENIPIS; otherwise AMAN. */
export function deriveStockStatus(quantity: number, minStock: number): StockStatus {
  if (quantity <= 0) return 'HABIS';
  if (quantity <= minStock) return 'MENIPIS';
  return 'AMAN';
}

/**
 * One cell of the matrix: a stock-tracked service the branch could sell, and
 * how many it says it holds.
 *
 * `hasCount` distinguishes "counted, and the count is 0" from "never counted".
 * Both read as `quantity: 0` for arithmetic, but the UI can prompt for a first
 * count only where it is genuinely missing.
 */
export interface BranchStockView {
  serviceId: number;
  code: string;
  name: string;
  unitType: string;
  /**
   * The branch this row belongs to — present on consolidated rows (an
   * ALL-scoped caller that selected no branch sees every branch's rows side
   * by side, each tagged). Quantities are never summed across branches.
   */
  branchId?: number;
  /** The branch's name, alongside `branchId` on consolidated rows. */
  branchName?: string;
  /** Selling price as a STRING — it is a DECIMAL column. */
  price: string;
  quantity: number;
  minStock: number;
  /** Derived: HABIS (0) / MENIPIS (<= minStock) / AMAN. */
  status: StockStatus;
  /** `quantity <= minStock` — the reorder hint, not a hard block. */
  belowMinStock: boolean;
  hasCount: boolean;
  updatedAt: string | null;
}

/** Append-only ledger row, presented with the service it concerns. */
export interface StockMovementRecord {
  id: number;
  branchId: number;
  serviceId: number;
  serviceCode: string;
  serviceName: string;
  /**
   * `PURCHASE` is a restock expense raising the shelf counter; `PURCHASE_VOID`
   * is that same expense being voided and the counter dropping again.
   */
  type: StockMovementType;
  /** Signed delta: positive counted in, negative counted out. */
  quantity: number;
  quantityBefore: number;
  quantityAfter: number;
  note: string | null;
  createdById: number | null;
  /**
   * Name of the account that wrote the row, or null when the writer is unknown
   * (system-generated openings, deleted accounts). Joined from `createdById`
   * because the ledger stores only the id — and no FK, so it survives a delete.
   */
  createdByName: string | null;
  /** Name of the branch holding the shelf. Present on every row. */
  branchName: string;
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

/**
 * One line of a restock receipt, as the server saw it.
 *
 * `quantityBefore`/`quantityAfter` are returned because the caller just changed
 * a number it never read — without the pair the client has to re-fetch the
 * matrix to show "296 -> 316", and a re-fetch is a second, later snapshot that
 * may already include someone else's write.
 */
export interface RestockLineResult {
  serviceId: number;
  code: string;
  name: string;
  unitType: string;
  /** The delta that was added — always positive. */
  quantity: number;
  quantityBefore: number;
  quantityAfter: number;
  minStock: number;
  /** Derived from `quantityAfter`, so the client can colour the row immediately. */
  status: StockStatus;
  belowMinStock: boolean;
  /** The ledger row that explains this line. */
  movementId: number;
  createdAt: string;
}

/**
 * Outcome of a multi-line restock.
 *
 * The whole payload commits or nothing does, so `items` is always either the
 * full set of lines that were sent or an error — never a partial receipt.
 */
export interface RestockStockResult {
  branchId: number;
  totalLines: number;
  /** Sum of the deltas, NOT the shelf total: 20 + 5 sachets received is 25. */
  totalQuantity: number;
  items: RestockLineResult[];
}
