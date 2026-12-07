import { PaginationParams } from '../../utils/pagination';
import {
  CreateEmployeeInput,
  CreateEmployeeWithAccountInput,
  CreateEmployeeWithAccountResult,
  EmployeeAccountRole,
  EmployeeListResult,
  EmployeeRecord,
  EmployeeStatus,
  UpdateEmployeeInput,
} from './entity';

/**
 * Persistence contract for the employee master data.
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/employeeRepository.ts`, so a usecase never sees Prisma.
 *
 * Every read takes a `scope` and applies it to this table's own `branch_id`
 * column, so tenancy is translated into SQL in exactly one place.
 *
 * The role lookups for the optional login account live HERE rather than on the
 * user repository because the transaction that writes both rows belongs to this
 * module (mirroring `branchRepository.createWithAdmin`): one repository owns the
 * whole provision, so a usecase cannot accidentally split it in two.
 */
export interface EmployeeRepository {
  /**
   * Paginated, tenant-scoped list.
   *
   * Every status by default — the branch list IS the roster, and a retired
   * employee's row still exists (a status flip, never a delete). `?status=`
   * narrows to one value when a screen only wants the live subset.
   */
  findScoped(params: PaginationParams, scope: Record<string, unknown>): Promise<EmployeeListResult>;

  /** Single row INSIDE the scope; a foreign branch's row is `null` -> 404, never 403. */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<EmployeeRecord | null>;

  create(input: CreateEmployeeInput): Promise<EmployeeRecord>;

  /**
   * Employee AND its login account, atomically.
   *
   * The employee row is inserted first, then the `users` row with
   * `employee_id` pointing at it, inside ONE `prisma.$transaction`. Any throw —
   * duplicate employee code, duplicate email, duplicate phone — rolls BOTH back,
   * so a failed provision never leaves an orphan payroll row or a login with no
   * person behind it.
   */
  createWithAccount(input: CreateEmployeeWithAccountInput): Promise<CreateEmployeeWithAccountResult>;

  update(id: number, input: UpdateEmployeeInput): Promise<EmployeeRecord>;

  /**
   * Flip ACTIVE <-> INACTIVE **and carry the linked login with it**.
   *
   * A payroll row that says INACTIVE while its login still authenticates is a
   * fired cashier with a working app; the account is therefore updated in the
   * SAME transaction, and deactivation bumps `users.token_version` so tokens
   * already issued stop verifying on their next request.
   */
  setStatus(id: number, status: EmployeeStatus): Promise<EmployeeRecord>;

  /**
   * Delete the employee row AND its login, atomically.
   *
   * Only called after `countAccountHistory` returned 0 — the caller owns that
   * check, because refusing is a business rule (409) and this method is pure
   * persistence.
   */
  deleteWithAccount(id: number): Promise<void>;

  /**
   * How many rows in OTHER tables point at this login.
   *
   * `users` is the FK target of eight audit tables (expenses, shift closures,
   * coin movements, void requests, price histories, branch service prices,
   * loyalty settings). Deleting a login that any of them references would either
   * fail on the constraint or — worse, with a cascade — erase the trail.
   */
  countAccountHistory(accountId: number): Promise<number>;

  /** Per-branch code probe; `exceptId` excludes the row being edited. */
  existsByCode(branchId: number, code: string, exceptId?: number): Promise<boolean>;

  /** Role lookup by id, for an explicit `account.roleId`. */
  findAccountRoleById(roleId: number): Promise<EmployeeAccountRole | null>;

  /** Role lookup by NAME, for the default KASIR role (the seeder owns role names). */
  findAccountRoleByName(name: string): Promise<EmployeeAccountRole | null>;
}
