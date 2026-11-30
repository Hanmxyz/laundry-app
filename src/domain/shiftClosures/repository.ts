/**
 * Persistence contract for shift closures (Android: TutupKasir).
 */
import { PaginationParams } from '../../utils/pagination';
import { ShiftRecap } from '../reports/entity';
import { ShiftClosureListResult, ShiftClosureView } from './entity';

export interface CreateShiftClosureInput {
  branchId: number;
  /** YYYY-MM-DD (Asia/Jakarta business date). */
  businessDate: string;
  shiftTemplateId: number;
  /** The server-recomputed recap, frozen at close time. */
  recap: ShiftRecap;
  /** Uang fisik counted by the operator; null when not supplied. */
  physicalCash: string | null;
  closedBy: number | null;
}

export interface ShiftClosureRepository {
  /** Scoped, paginated list. `?from=` / `?to=` narrow by business date. */
  list(params: PaginationParams, scope: Record<string, unknown>): Promise<ShiftClosureListResult>;

  /** Scoped detail; outside the caller's scope -> null (404). */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ShiftClosureView | null>;

  /**
   * Insert the snapshot. Throws ConflictError when a closure for the same
   * (branch, date, shift) already exists (the UNIQUE index is the backstop).
   */
  create(input: CreateShiftClosureInput): Promise<ShiftClosureView>;
}
