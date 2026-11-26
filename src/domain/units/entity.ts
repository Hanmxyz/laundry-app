/**
 * Unit domain types.
 *
 * GLOBAL master data: a shared lookup list with NO branch_id, so nothing here
 * carries a tenant key and no read path needs a branch scope.
 */

export interface UnitRecord {
  id: number;
  code: string;
  name: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Query keys that may become exact-match filters on GET /api/units.
 *
 * `status` IS whitelisted: the list hides INACTIVE rows by default, and
 * `?status=INACTIVE` is the documented way to see the retired ones.
 */
export const UNIT_FILTER_FIELDS = ['code', 'name', 'status'] as const;

/** Sort keys accepted on GET /api/units; anything else falls back to `id`. */
export const UNIT_SORT_FIELDS = ['id', 'code', 'name', 'createdAt', 'updatedAt'] as const;

export interface UnitListResult {
  items: UnitRecord[];
  total: number;
}

/** Statuses reachable through PATCH /api/units/:id/status. */
export type UnitStatus = 'ACTIVE' | 'INACTIVE';

/** Fields accepted when creating a Unit. */
export interface CreateUnitInput {
  code: string;
  name: string;
}

/**
 * Fields accepted when updating a Unit. Every field is optional, but the
 * zod schema requires at least one key.
 */
export interface UpdateUnitInput {
  code?: string;
  name?: string;
}
