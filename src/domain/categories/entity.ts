/**
 * Category domain types.
 *
 * GLOBAL master data: a shared lookup list with NO branch_id, so nothing here
 * carries a tenant key and no read path needs a branch scope.
 */

export interface CategoryRecord {
  id: number;
  code: string;
  name: string;
  description: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Query keys that may become exact-match filters on GET /api/categories.
 *
 * `status` IS whitelisted: the list hides INACTIVE rows by default, and
 * `?status=INACTIVE` is the documented way to see the retired ones.
 */
export const CATEGORY_FILTER_FIELDS = ['code', 'name', 'status'] as const;

/** Sort keys accepted on GET /api/categories; anything else falls back to `id`. */
export const CATEGORY_SORT_FIELDS = ['id', 'code', 'name', 'createdAt', 'updatedAt'] as const;

export interface CategoryListResult {
  items: CategoryRecord[];
  total: number;
}

/** Statuses reachable through PATCH /api/categories/:id/status. */
export type CategoryStatus = 'ACTIVE' | 'INACTIVE';

/** Fields accepted when creating a Category. */
export interface CreateCategoryInput {
  code: string;
  name: string;
  description?: string | null;
}

/**
 * Fields accepted when updating a Category. Every field is optional, but the
 * zod schema requires at least one key.
 */
export interface UpdateCategoryInput {
  code?: string;
  name?: string;
  description?: string | null;
}
