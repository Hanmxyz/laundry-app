import { PaginationParams } from '../../utils/pagination';
import {
  CreateCustomerInput,
  CustomerListResult,
  CustomerRecord,
  CustomerStatus,
  UpdateCustomerInput,
} from './entity';

/**
 * Persistence contract for the customer master data.
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/customerRepository.ts`, so a usecase never sees Prisma.
 *
 * EVERY read method takes a `scope` and applies it to this table's own
 * `branch_id` column. A caller (handler or usecase) never builds the branch
 * filter itself, so there is exactly ONE place where tenancy is translated into
 * SQL — the same discipline as `branchRepository.findScoped`.
 */
export interface CustomerRepository {
  /**
   * Paginated, tenant-scoped list. INACTIVE rows are excluded unless the caller
   * asked for them explicitly (`?status=INACTIVE`); that default belongs to the
   * data layer so no route can forget it.
   */
  findScoped(params: PaginationParams, scope: Record<string, unknown>): Promise<CustomerListResult>;

  /**
   * Single row INSIDE the scope. A row belonging to another branch returns
   * `null`, which the usecase reports as 404 — never 403, because a 403 would
   * confirm that the id exists in another tenant.
   */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<CustomerRecord | null>;

  create(input: CreateCustomerInput): Promise<CustomerRecord>;

  update(id: number, input: UpdateCustomerInput): Promise<CustomerRecord>;

  /** Flip ACTIVE <-> INACTIVE. No physical delete exists in this module. */
  setStatus(id: number, status: CustomerStatus): Promise<CustomerRecord>;

  /**
   * Per-branch code probe. `exceptId` excludes the row being edited. The
   * branchId argument is what makes CUST-001 legal in two branches at once.
   */
  existsByCode(branchId: number, code: string, exceptId?: number): Promise<boolean>;

  /**
   * The next free `CUST-<NNN>` for the branch: reads the highest existing
   * `CUST-*` code and returns MAX+1 padded to three digits (CUST-001 when
   * none exists). Callers must still retry the create on a unique violation,
   * because two devices may read the same MAX at once.
   */
  nextFreeCode(branchId: number): Promise<string>;
}
