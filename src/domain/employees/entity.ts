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
 *
 * ── THE LINK IS OPT-IN ──────────────────────────────────────────────────────
 * The default above still holds: creating an employee creates NO login. But a
 * caller may now ask for both rows at once by sending an `account` block to
 * POST /api/employees, and `POST /api/users` may bind an account to an existing
 * employee with `employeeId`. Either way the link lands in `users.employee_id`,
 * so an employee with no account stays the normal case rather than the only one.
 * ────────────────────────────────────────────────────────────────────────────
 */
import type { RoleSummary, UserRecord } from '../users/entity';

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

  // ── DERIVED, not columns ────────────────────────────────────────────────
  // These three are read from `users.employee_id`, NOT from the `employees`
  // table. There is deliberately no Prisma relation between the two models:
  // adding one would force a foreign-key migration on an unmanaged database
  // for a field the API can compose with one extra indexed lookup.
  //
  // They exist because the Android client has to render "sudah punya akun" on
  // the employee list, and `users.employee_id` is invisible from this side of
  // the link. `hasAccount` is the boolean the UI switches on; the id and email
  // are what the "kelola akun" action needs without a second round-trip.
  // ────────────────────────────────────────────────────────────────────────
  /** True when a `users` row points at this employee (`users.employee_id`). */
  hasAccount: boolean;
  /** `users.id` of the linked login, or null when the employee has none. */
  accountId: number | null;
  /** `users.username` of the linked login — the identity the person logs in with. */
  accountUsername: string | null;
  /**
   * `users.email` of the linked login. NULL for every account created through
   * the employee endpoint, and for any row that predates the username
   * migration that had no address. Kept in the payload because the Android
   * employee screen already renders it.
   */
  accountEmail: string | null;
}

/**
 * Query keys that may become exact-match filters on GET /api/employees.
 *
 * `branchId` is DELIBERATELY ABSENT: it is the tenant selector, injected from
 * the session by `resolveScope`. Whitelisting it would let a client merge a
 * foreign branch id on top of the injected scope.
 *
 * `status` IS here, but it only ever NARROWS: the list carries every status by
 * default, so this key exists to ask for one subset, not to widen.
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

/**
 * Statuses reachable through PATCH /api/employees/:id/status.
 *
 * Retirement is a STATUS, not a delete: a person with history keeps their row
 * forever and only loses ACTIVE. DELETE exists but refuses (409) once the linked
 * login has written anything, so the status flip is the normal way out.
 */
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

// ────────────────────────────────────────────────────────────────────────────
// Combined provisioning: employee + login account
//
// The `account` block is the OPT-IN half of the "employees is not users" rule.
// Absent -> the legacy employee-only write. Present -> the employee row AND its
// `users` row are created in ONE transaction, with `users.employee_id` set, so a
// half-provisioned staff member (a payroll row nobody can log in as, or a login
// with no person behind it) cannot exist.
//
// The account speaks the USERS module's vocabulary (`UserRecord`, `RoleSummary`)
// on purpose: the 201 body carries a real user row and the escalation guard
// needs the same role fields the users usecase reads. Re-declaring those shapes
// here would let the two drift apart.
// ────────────────────────────────────────────────────────────────────────────

/** Payload side of the optional account: `roleId` may be omitted (defaults to KASIR). */
export interface EmployeeAccountInput {
  /** Normalised by the usecase before it reaches the repository. */
  username: string;
  /** Plaintext at this layer; hashed before MySQL ever sees it. */
  password?: string;
  /** Omitted -> the usecase resolves the seeder-owned default role by NAME. */
  roleId?: number;
}

/** What the repository writes: the role has already been RESOLVED by the usecase. */
export interface EmployeeAccountRow {
  username: string;
  /** Plaintext; the repository hashes it BEFORE the transaction opens (bcrypt is CPU work). */
  password?: string;
  roleId: number;
}

/** Employee row + the account to attach to it, written atomically. */
export interface CreateEmployeeWithAccountInput extends CreateEmployeeInput {
  account: EmployeeAccountRow;
}

/**
 * The combined 201 body: `{ employee, account, temporaryPassword? }`.
 *
 * `temporaryPassword` is present ONLY when the server generated it, and only in
 * this one response — it is never stored in plaintext and never returned again.
 */
export interface CreateEmployeeWithAccountResult {
  employee: EmployeeRecord;
  account: UserRecord;
  temporaryPassword?: string;
}

/** Re-exported for the repository interface: role lookup shape for the account guard. */
export type EmployeeAccountRole = RoleSummary;
