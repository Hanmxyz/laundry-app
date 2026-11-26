/**
 * Product (accessory catalogue) domain types.
 *
 * GLOBAL master data: ONE central catalogue and ONE central stock counter,
 * owned by the central office. Per-branch stock arrives in a later phase
 * (`branch_stock`), so there is no `branchId` here.
 *
 * `stock` is READ-ONLY from this API's point of view. It is absent from both
 * input types below on purpose: the counter may only move through the stock
 * ledger (Phase 4), never through a create/update payload.
 */

export interface ProductRecord {
  id: number;
  code: string;
  name: string;
  /** Free-form unit label, e.g. 'pcs'. */
  unit: string;
  /** DECIMAL(14,2) SELLING price, serialized as a STRING. */
  price: string;
  /** DECIMAL(14,2) purchase price, serialized as a STRING, nullable. */
  cost: string | null;
  /** The CENTRAL stock counter. Never writable through this API. */
  stock: number;
  /** A reorder THRESHOLD, not a counter. Writable. */
  minStock: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Query keys that may become exact-match filters on GET /api/products.
 *
 * `status` is whitelisted so `?status=INACTIVE` shows retired products; the
 * default list hides them.
 */
export const PRODUCT_FILTER_FIELDS = ['code', 'name', 'unit', 'status'] as const;

/** Sort keys accepted on GET /api/products; anything else falls back to `id`. */
export const PRODUCT_SORT_FIELDS = [
  'id',
  'code',
  'name',
  'unit',
  'price',
  'stock',
  'minStock',
  'createdAt',
  'updatedAt',
] as const;

export interface ProductListResult {
  items: ProductRecord[];
  total: number;
}

/** Statuses reachable through PATCH /api/products/:id/status. */
export type ProductStatus = 'ACTIVE' | 'INACTIVE';

/**
 * Create payload. NOTE the absence of `stock`: a new product always starts at 0
 * and the adjustment path is the only way to move the counter.
 */
export interface CreateProductInput {
  code: string;
  name: string;
  unit: string;
  price: number;
  cost?: number | null;
  minStock?: number;
}

/** Update payload — also without `stock`, for the same reason. */
export interface UpdateProductInput {
  code?: string;
  name?: string;
  unit?: string;
  price?: number;
  cost?: number | null;
  minStock?: number;
}
