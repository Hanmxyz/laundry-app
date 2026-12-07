import { PaginationParams } from '../../utils/pagination';
import {
  CreateServiceInput,
  ServiceListOptions,
  ServiceListResult,
  ServiceRecord,
  ServiceStatus,
  UpdateServiceInput,
} from './entity';

/**
 * Persistence contract for the service catalogue.
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/servicesRepository.ts`, so a usecase never sees Prisma.
 */
export interface ServiceRepository {
  /**
   * Paginated list. Inactive services are excluded unless the caller asked for
   * them explicitly (`?isActive=false` for ONLY retired rows, or
   * `includeInactive` for every status at once); that default belongs to the
   * data layer.
   *
   * `branchVisibility` (Phase 3C): when supplied (a BRANCH-scoped caller), the
   * list shows GLOBAL rows (branch_id null) + that branch's OWN rows only.
   */
  findMany(
    params: PaginationParams,
    branchVisibility?: number,
    options?: ServiceListOptions
  ): Promise<ServiceListResult>;

  /** Unscoped single lookup — used to decide existence before a write. */
  findById(id: number): Promise<ServiceRecord | null>;

  create(input: CreateServiceInput): Promise<ServiceRecord>;

  /**
   * Update a service row. When `price` changes, a `price_histories` row
   * (branch_id NULL — a base change) is appended in the SAME transaction.
   * `actorId` is the requesting user, recorded on the history row.
   */
  update(id: number, input: UpdateServiceInput, actorId?: number | null): Promise<ServiceRecord>;

  /** Flip ACTIVE <-> INACTIVE (the `is_active` boolean). No physical delete. */
  setStatus(id: number, status: ServiceStatus): Promise<ServiceRecord>;

  /** Unique-code probe; `exceptId` excludes the row being edited. */
  existsByCode(code: string, exceptId?: number): Promise<boolean>;
}
