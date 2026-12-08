/**
 * Customer domain types.
 *
 * A customer is TENANT-SCOPED: it belongs to exactly ONE branch. Every field
 * here is branch-local, including `code`, which is unique PER BRANCH — Istiqomah
 * and Paiton may each run a CUST-001.
 *
 * There is no `branchId` in `CreateCustomerInput`'s payload counterpart: the
 * zod schema refuses it, and the usecase takes the branch from the session.
 * The row type below DOES carry `branchId` because the repository has to write
 * it and the client has to see which tenant it landed in.
 */

export interface CustomerRecord {
  id: number;
  /** The owning branch. Always present — the column is NOT NULL. */
  branchId: number;
  code: string;
  name: string;
  /** Canonical 08xx form (see src/domain/shared/phone.ts), never as typed. */
  phone: string | null;
  address: string | null;
  notes: string | null;
  /** 'ACTIVE' | 'INACTIVE' | 'PENDING'. */
  status: string;
  /**
   * Wave 11: the loyalty punch-card member flag. Only a member (is_member=1)
   * accrues qualified free slots — a plain registered customer does not.
   */
  isMember: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * What `DELETE /api/customers/:id/membership` returns.
 *
 * The customer ROW is untouched — only `is_member` flips to 0 — so every nota
 * ever printed still resolves its `customer_id`, and the code stays reserved.
 * `forfeited` reports the benefits that stop being redeemable the moment the
 * flag drops, so the till can show the operator exactly what is being given up
 * instead of silently zeroing a counter the customer earned.
 */
export interface MembershipRetirement {
  customer: CustomerRecord;
  forfeited: {
    /** LOAD rewards redeemable right now (0 when the promo is switched off). */
    loadRewards: number;
    /** Loyalty free notas available right now. */
    loyaltyFreeSlots: number;
  };
}

/**
 * Query keys that may become exact-match filters on GET /api/customers.
 *
 * `branchId` is DELIBERATELY ABSENT — it is the tenant selector and comes from
 * the session via `resolveScope`. Whitelisting it would let a BRANCH-scoped user
 * merge `?branchId=<other branch>` ON TOP of the injected scope and read another
 * tenant's customers, which is the exact bug this design exists to prevent.
 *
 * `status` IS whitelisted so `?status=INACTIVE` is the documented way to see
 * retired rows; the list returns ACTIVE only by default.
 */
export const CUSTOMER_FILTER_FIELDS = ['code', 'name', 'phone', 'status', 'isMember'] as const;

/** Sort keys accepted on GET /api/customers; anything else falls back to `name`. */
export const CUSTOMER_SORT_FIELDS = [
  'id',
  'code',
  'name',
  'status',
  'createdAt',
  'updatedAt',
] as const;

/** Statuses reachable through PATCH /api/customers/:id/status. No DELETE exists. */
export type CustomerStatus = 'ACTIVE' | 'INACTIVE';

export interface CustomerListResult {
  items: CustomerRecord[];
  total: number;
}

/** Row the repository writes. `branchId` is resolved from the SESSION. */
export interface CreateCustomerInput {
  branchId: number;
  /**
   * Optional: absent OR `null` means the server generates the next free
   * `CUST-NNN` for the branch. `null` is what the Android form sends when the
   * operator left the field alone, so it must mean "generate", never "write a
   * null code" — the column is NOT NULL.
   */
  code?: string | null;
  name: string;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
  /** Wave 11: default false — a plain customer accrues no loyalty slots. */
  isMember?: boolean;
}

/** Every field optional; the branch is never updatable — a row cannot change tenant. */
export interface UpdateCustomerInput {
  /** `null`/absent means "leave the code alone"; only a real string changes it. */
  code?: string | null;
  name?: string;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
  /** Wave 11: flipping the member flag on an existing customer. */
  isMember?: boolean;
}
