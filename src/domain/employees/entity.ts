/**
 * Employee domain types.
 *
 * ── WHY `employees` IS NOT `users` ──────────────────────────────────────────
 * An EMPLOYEE is a person on the payroll. A USER is a login credential.
 * Kasir Rina exists as an employee from her first shift, long before — and
 * possibly forever without — an account. Merging the two tables would force a
 * password (and an email) onto every staff member, and would drag auth rows
 * (hashes, refresh tokens, role grants) into the HR list. `users.employee_id`
 * is the optional link between the two: an account MAY point at an employee,
 * and an employee with no account is a perfectly normal row.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Like customers, an employee is TENANT-SCOPED: it belongs to exactly ONE
 * branch, and `code` is unique PER BRANCH.
 */

export interface EmployeeRecord {
  id: number;
  /** The owning branch. Always present — the column is NOT NULL. */
  branchId: number;
  code: string;
  name: string;
  /** Canonical 08xx form (see src/domain/shared/phone.ts), never as typed. */
  phone: string | null;
  address: string | null;
  /** Free-text role label, e.g. 'Kasir', 'Operator'. Not an RBAC role. */
  position: string | null;
  /** Employment start date (date only, no time). Nullable — unknown for old staff. */
  joinedAt: Date | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Query keys that may become exact-match filters on GET /api/employees.
 *
 * `branchId` is DELIBERATELY ABSENT: it is the tenant selector, injected from
 * the session by `resolveScope`. Whitelisting it would let a client merge a
 * foreign branch id on top of the injected scope.
 */
export const EMPLOYEE_FILTER_FIELDS = ['code', 'name', 'phone', 'position', 'status'] as const;

/** Sort keys accepted on GET /api/employees; anything else falls back to `name`. */
export const EMPLOYEE_SORT_FIELDS = [
  'id',
  'code',
  'name',
  'position',
  'joinedAt',
  'status',
  'createdAt',
  'updatedAt',
] as const;

/** Statuses reachable through PATCH /api/employees/:id/status. No DELETE exists. */
export type EmployeeStatus = 'ACTIVE' | 'INACTIVE';

export interface EmployeeListResult {
  items: EmployeeRecord[];
  total: number;
}

/** Row the repository writes. `branchId` is resolved from the SESSION. */
export interface CreateEmployeeInput {
  branchId: number;
  code: string;
  name: string;
  phone?: string | null;
  address?: string | null;
  position?: string | null;
  joinedAt?: Date | null;
}

/** Every field optional; the branch is never updatable — a row cannot change tenant. */
export interface UpdateEmployeeInput {
  code?: string;
  name?: string;
  phone?: string | null;
  address?: string | null;
  position?: string | null;
  joinedAt?: Date | null;
}
