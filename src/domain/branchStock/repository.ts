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
} from './entity';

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

  /** Scoped movement history, newest first. */
  listMovements(
    params: PaginationParams,
    scope: Record<string, unknown>,
    serviceId?: number
  ): Promise<StockMovementListResult>;

  /**
   * A service id from the URL must be a real, ACTIVE, stock-tracked service —
   * checked before writing. A non-stock service cannot be counted: its shelf
   * presence is "always available", so a count would describe nothing.
   */
  findStockTrackedService(serviceId: number): Promise<{ id: number; isActive: boolean } | null>;
}
