/**
 * Service (laundry service catalogue) domain types.
 *
 * BRANCH-OWNED since Phase 3C: `branchId` is NULL for a GLOBAL central-office
 * catalogue row (the shared price list, exactly the pre-Phase-3C behaviour) and
 * NON-NULL for a branch's OWN private service. The write side derives
 * `branchId` from the SESSION, never from the payload: a BRANCH-scoped caller
 * is pinned to its own branch, an ALL/super caller writes the global catalogue.
 */

export interface ServiceRecord {
  id: number;
  code: string;
  name: string;
  /** 'KG' | 'ITEM' | 'COIN' | 'SASET' | 'LOAD' | 'JERIGEN' — kept as a string at the boundary. */
  unitType: string;
  /** 'SELF_SERVICE' | 'FULL_SERVICE' | 'EXPRESS' | 'ITEM'. */
  category: string;
  /** DECIMAL(14,2) serialized as a STRING — never a JS float. */
  price: string;
  /** NULL = the GLOBAL central-office catalogue row; non-null = that branch's own private service. */
  branchId: number | null;
  isActive: boolean;
  /** TRUE for a stock-tracked ITEM (soap/softener): the shelf count lives in branch_stocks. */
  tracksStock: boolean;
  /** Reorder threshold for a stock-tracked ITEM; 0 disables the MENIPIS hint. */
  minStock: number;
  /** Coins the machine returns per unit sold (self-service coin laundry). */
  coinOut: number;
  /** Expected processing duration in minutes (Android: durasiMenit). */
  durationMin: number;
  /** Row order in the POS picker (Android: urutan). */
  sortOrder: number;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Query keys that may become exact-match filters on GET /api/services.
 *
 * `isActive` is whitelisted so `?isActive=false` is the documented way to see
 * ONLY retired services; the list otherwise returns active rows only. That is a
 * status filter, not a widening — a screen that must show BOTH states at once
 * (an owner's catalogue, where a retired service still holds an outlet price)
 * asks for `includeInactive` instead.
 */
export const SERVICE_FILTER_FIELDS = [
  'code',
  'name',
  'unitType',
  'category',
  'isActive',
] as const;

/**
 * Read options that are NOT filters, so they never reach the `where` builder.
 *
 * `includeInactive` widens the base query to every status. It does not override
 * an explicit `?isActive=` — a caller that asked for one status still gets that
 * one status, which keeps the two flags from contradicting each other.
 */
export interface ServiceListOptions {
  includeInactive?: boolean;
}

/** Sort keys accepted on GET /api/services; anything else falls back to `id`. */
export const SERVICE_SORT_FIELDS = [
  'id',
  'code',
  'name',
  'category',
  'price',
  'createdAt',
  'updatedAt',
] as const;

/** The measurement basis of a service — mirrors the `UnitType` Prisma enum. */
export const SERVICE_UNIT_TYPES = ['KG', 'ITEM', 'COIN', 'SASET', 'LOAD', 'JERIGEN'] as const;
export type ServiceUnitType = (typeof SERVICE_UNIT_TYPES)[number];

/** The commercial bucket — mirrors the `ServiceCategory` Prisma enum. */
export const SERVICE_CATEGORIES = ['SELF_SERVICE', 'FULL_SERVICE', 'EXPRESS', 'ITEM'] as const;
export type ServiceCategoryValue = (typeof SERVICE_CATEGORIES)[number];

export interface ServiceListResult {
  items: ServiceRecord[];
  total: number;
}

/** Statuses reachable through PATCH /api/services/:id/status (mapped to isActive). */
export type ServiceStatus = 'ACTIVE' | 'INACTIVE';

export interface CreateServiceInput {
  code: string;
  name: string;
  unitType: ServiceUnitType;
  category: ServiceCategoryValue;
  price: number;
  /**
   * Branch scoping — DERIVED SERVER-SIDE from the session, never from the body:
   * NULL = the global central-office catalogue row (ALL/super caller), a branch
   * id = that branch's own private service (BRANCH-scoped caller, forced to the
   * caller's branch; any client-supplied branchId is ignored).
   */
  branchId?: number | null;
  tracksStock?: boolean;
  minStock?: number;
  coinOut?: number;
  durationMin?: number;
  sortOrder?: number;
  description?: string | null;
}

/** Every field optional, but the zod schema requires at least one key. */
export interface UpdateServiceInput {
  code?: string;
  name?: string;
  unitType?: ServiceUnitType;
  category?: ServiceCategoryValue;
  price?: number;
  tracksStock?: boolean;
  minStock?: number;
  coinOut?: number;
  durationMin?: number;
  sortOrder?: number;
  description?: string | null;
}
