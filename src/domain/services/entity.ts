/**
 * Service (laundry service catalogue) domain types.
 *
 * GLOBAL master data: ONE price list for every branch, owned by the central
 * office. There is deliberately no `branchId` anywhere in this module — a price
 * is not a per-branch value, and the router enforces `superAdminOnly` on writes.
 */

export interface ServiceRecord {
  id: number;
  code: string;
  name: string;
  /** 'KG' | 'ITEM' | 'COIN' — kept as a string at the boundary. */
  unitType: string;
  /** 'SELF_SERVICE' | 'FULL_SERVICE' | 'EXPRESS'. */
  category: string;
  /** DECIMAL(14,2) serialized as a STRING — never a JS float. */
  price: string;
  isActive: boolean;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Query keys that may become exact-match filters on GET /api/services.
 *
 * `isActive` is whitelisted so `?isActive=false` is the documented way to see
 * retired services; the list otherwise returns active rows only.
 */
export const SERVICE_FILTER_FIELDS = [
  'code',
  'name',
  'unitType',
  'category',
  'isActive',
] as const;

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
export const SERVICE_UNIT_TYPES = ['KG', 'ITEM', 'COIN'] as const;
export type ServiceUnitType = (typeof SERVICE_UNIT_TYPES)[number];

/** The commercial bucket — mirrors the `ServiceCategory` Prisma enum. */
export const SERVICE_CATEGORIES = ['SELF_SERVICE', 'FULL_SERVICE', 'EXPRESS'] as const;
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
  description?: string | null;
}

/** Every field optional, but the zod schema requires at least one key. */
export interface UpdateServiceInput {
  code?: string;
  name?: string;
  unitType?: ServiceUnitType;
  category?: ServiceCategoryValue;
  price?: number;
  description?: string | null;
}
