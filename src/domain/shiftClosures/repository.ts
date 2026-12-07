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
  /** Uang fisik counted by the operator; null only for an auto close. */
  physicalCash: string | null;
  /** When the drawer was counted. NULL = closed but not settled (auto close). */
  settledAt: Date | null;
  /** Whether that count fell past the grace window. NULL = not settled yet. */
  late: boolean | null;
  closedBy: number | null;
}

export interface SettleShiftClosureInput {
  id: number;
  physicalCash: string;
  /** physicalCash - cash, computed server-side. */
  variance: string;
  settledAt: Date;
  late: boolean;
  settledBy: number | null;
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

  /**
   * Fill the settlement of an ALREADY CLOSED row. Never inserts. Throws
   * NotFoundError when the row is outside the scope, ConflictError when it is
   * already settled.
   */
  settle(input: SettleShiftClosureInput, scope: Record<string, unknown>): Promise<ShiftClosureView>;

  /**
   * AUTO-close guard: refuse (ConflictError) while any order of the
   * (branch, date, shift) carries a PENDING void request — a shift with an
   * unresolved void is not settleable. No insert/update happens here.
   */
  assertNoPendingVoid(branchId: number, businessDate: string, shiftTemplateId: number): Promise<void>;
}
