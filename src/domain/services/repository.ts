import { PaginationParams } from '../../utils/pagination';
import {
  ArchiveServiceResult,
  CreateServiceInput,
  CreateServiceResult,
  ServiceListOptions,
  ServiceListResult,
  ServiceRecord,
  ServiceStatus,
  ServiceUsageCounts,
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
   * ARCHIVED (soft-deleted) rows are excluded from every list unless the caller
   * passes `includeArchived` — `includeInactive` must not surface them, because
   * archived means deleted, not retired.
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

  /**
   * Create the service row AND — when `initialStock` lines are present — the
   * per-branch `branch_stocks` upserts plus one OPENING `stock_movements`
   * row per line, all in ONE transaction: an unknown branch or any other
   * failure rolls the whole create back, leaving no orphan service.
   *
   * The usecase has ALREADY validated that every `branchId` exists and that
   * the caller's scope allows seeding it; the repository re-checks existence
   * only to guard direct callers.
   */
  create(input: CreateServiceInput): Promise<CreateServiceResult>;

  /**
   * Update a service row. When `price` changes, a `price_histories` row
   * (branch_id NULL — a base change) is appended in the SAME transaction.
   * `actorId` is the requesting user, recorded on the history row.
   */
  update(id: number, input: UpdateServiceInput, actorId?: number | null): Promise<ServiceRecord>;

  /** Flip ACTIVE <-> INACTIVE (the `is_active` boolean). No physical delete. */
  setStatus(id: number, status: ServiceStatus): Promise<ServiceRecord>;

  /**
   * How many rows still reference the service, plus the stock still on a shelf.
   * Read-only, and the only way the usecase can run the stock guard BEFORE the
   * archive write.
   */
  usageOf(id: number): Promise<ServiceUsageCounts>;

  /** Soft delete: set archived_at/archived_by. NEVER removes the row (six FKs point at it). */
  archive(id: number, actorId: number | null): Promise<ArchiveServiceResult>;

  /** Unique-code probe; `exceptId` excludes the row being edited. */
  existsByCode(code: string, exceptId?: number): Promise<boolean>;

  /**
   * Branch existence probe for `initialStock` lines on create — a usecase
   * must never import PrismaClient, so the branch check goes through here.
   */
  findBranchById(id: number): Promise<{ id: number; name: string } | null>;
}
