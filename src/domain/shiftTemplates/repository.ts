import { PaginationParams } from '../../utils/pagination';
import {
  CreateShiftTemplateInput,
  ShiftTemplateListResult,
  ShiftTemplateRecord,
  UpdateShiftTemplateInput,
} from './entity';

/**
 * Persistence contract for shift templates.
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/shiftTemplateRepository.ts`, so a usecase never sees Prisma.
 *
 * Every read takes a `scope` and applies it to this table's own `branch_id`
 * column; tenancy is translated to SQL in exactly one place.
 */
export interface ShiftTemplateRepository {
  /** Paginated, tenant-scoped list, ordered by window start then name. */
  findScoped(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<ShiftTemplateListResult>;

  /** Single row INSIDE the scope. Outside -> null, which the usecase reports as 404. */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ShiftTemplateRecord | null>;

  create(input: CreateShiftTemplateInput): Promise<ShiftTemplateRecord>;

  update(id: number, input: UpdateShiftTemplateInput): Promise<ShiftTemplateRecord>;

  /** Flip is_active. No physical delete exists in this module. */
  setActive(id: number, isActive: boolean): Promise<ShiftTemplateRecord>;

  /**
   * Every template of the branch (active and inactive), used by the usecase's
   * overlap probe. Small by nature — a branch runs a handful of shifts.
   */
  listByBranch(branchId: number, exceptId?: number): Promise<ShiftTemplateRecord[]>;

  /**
   * The ACTIVE templates of the branch whose [start_time, end_time) window
   * contains `minutes` (Jakarta wall clock, midnight-crossing honoured).
   * Returns every match so the usecase can refuse an ambiguous resolution.
   */
  findActiveCovering(branchId: number, minutes: number): Promise<ShiftTemplateRecord[]>;
}
