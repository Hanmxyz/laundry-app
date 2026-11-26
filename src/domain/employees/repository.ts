import { PaginationParams } from '../../utils/pagination';
import {
  CreateEmployeeInput,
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
 */
export interface EmployeeRepository {
  /** Paginated, tenant-scoped list. INACTIVE rows only when asked for explicitly. */
  findScoped(params: PaginationParams, scope: Record<string, unknown>): Promise<EmployeeListResult>;

  /** Single row INSIDE the scope; a foreign branch's row is `null` -> 404, never 403. */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<EmployeeRecord | null>;

  create(input: CreateEmployeeInput): Promise<EmployeeRecord>;

  update(id: number, input: UpdateEmployeeInput): Promise<EmployeeRecord>;

  /** Flip ACTIVE <-> INACTIVE. No physical delete exists in this module. */
  setStatus(id: number, status: EmployeeStatus): Promise<EmployeeRecord>;

  /** Per-branch code probe; `exceptId` excludes the row being edited. */
  existsByCode(branchId: number, code: string, exceptId?: number): Promise<boolean>;
}
