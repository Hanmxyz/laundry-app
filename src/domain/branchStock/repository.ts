/**
 * Persistence contract for per-branch stock.
 *
 * The usecase layer depends on THIS interface, never on Prisma — that is what
 * keeps the domain testable and what the project's layered rule requires.
 */
import { PaginationParams } from '../../utils/pagination';
import {
  BranchStockView,
  SetStockResult,
  StockMovementListResult,
  StockMovementType,
} from './entity';

/**
 * Narrowing filters for the movement history, all optional.
 *
 * `from`/`to` are Jakarta calendar days (`YYYY-MM-DD`) and are applied as
 * `+07:00` day boundaries, not as UTC midnights. They arrive already validated
 * by the usecase, so the repository only has to translate them.
 */
export interface MovementRange {
  /** Only rows of this reason. */
  type?: StockMovementType;
  /** Inclusive lower bound, as a Jakarta day. */
  from?: string;
  /** Inclusive upper bound, as a Jakarta day. */
  to?: string;
}

export interface SetQuantityInput {
  branchId: number;
  serviceId: number;
  /** ABSOLUTE quantity on the shelf, never a delta. */
  quantity: number;
  note?: string;
  /** Who counted — recorded on the movement row for the audit trail. */
  createdById?: number | null;
}

export interface BranchStockRepository {
  /**
   * Every ACTIVE stock-tracked service against one branch's counter.
   *
   * Services with no `branch_stocks` row are returned with `quantity: 0` and
   * `hasCount: false` — the pair is never omitted, otherwise a branch could not
   * tell "we hold none" from "nobody has ever counted this".
   */
  listMatrix(branchId: number): Promise<BranchStockView[]>;

  /**
   * Consolidated matrix: every ACTIVE branch's rows, each tagged with its own
   * branchId/branchName. Quantities are NEVER summed across branches — the
   * same service appears once per branch, side by side, because a shelf count
   * describes exactly one branch's shelf.
   *
   * Served to an ALL-scoped caller that selected no branch. A BRANCH-scoped
   * caller never reaches this method (`toWriteScope` pins its own branch).
   */
  listMatrixConsolidated(): Promise<BranchStockView[]>;

  /**
   * Write a manual count, atomically.
   *
   * The implementation must, in ONE transaction: read the previous quantity,
   * upsert the counter and append the movement row. A crash between the upsert
   * and the movement would leave a number with no explanation, which defeats the
   * entire point of a manual-but-auditable counter.
   */
  setQuantity(input: SetQuantityInput): Promise<SetStockResult>;

  /** One cell, for the response after a write. */
  findView(branchId: number, serviceId: number): Promise<BranchStockView | null>;

  /**
   * Scoped movement history, newest first.
   *
   * `serviceId` stays a positional argument of its own on purpose: it is read
   * outside the filter whitelist so a single item's history can be pinned even
   * when the caller's query string also carries unrelated filters. `range` adds
   * the day window and the reason filter without disturbing that.
   */
  listMovements(
    params: PaginationParams,
    scope: Record<string, unknown>,
    serviceId?: number,
    range?: MovementRange
  ): Promise<StockMovementListResult>;

  /**
   * A service id from the URL must be a real, ACTIVE, stock-tracked service —
   * checked before writing. A non-stock service cannot be counted: its shelf
   * presence is "always available", so a count would describe nothing.
   */
  findStockTrackedService(serviceId: number): Promise<{ id: number; isActive: boolean } | null>;
}
