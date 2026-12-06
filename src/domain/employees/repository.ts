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
  /** Paginated, tenant-scoped list. INACTIVE rows only when asked for explicitly. */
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

  /** Flip ACTIVE <-> INACTIVE. No physical delete exists in this module. */
  setStatus(id: number, status: EmployeeStatus): Promise<EmployeeRecord>;

  /** Per-branch code probe; `exceptId` excludes the row being edited. */
  existsByCode(branchId: number, code: string, exceptId?: number): Promise<boolean>;

  /** Role lookup by id, for an explicit `account.roleId`. */
  findAccountRoleById(roleId: number): Promise<EmployeeAccountRole | null>;

  /** Role lookup by NAME, for the default KASIR role (the seeder owns role names). */
  findAccountRoleByName(name: string): Promise<EmployeeAccountRole | null>;
}
