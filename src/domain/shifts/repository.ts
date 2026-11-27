/**
 * Persistence contract for shifts. The usecase layer never sees Prisma.
 */
import { PaginationParams } from '../../utils/pagination';
import { CloseShiftResult, ShiftLineView, ShiftListResult, ShiftView } from './entity';

export interface OpenShiftInput {
  branchId: number;
  /** The cash float in the drawer at open. */
  openingCash: number;
  openingNote?: string;
  openedById?: number | null;
  /** `YYYY-MM-DD` in Asia/Jakarta, computed by the usecase. */
  businessDate: string;
}

export interface CloseShiftInput {
  shiftId: number;
  branchId: number;
  closingCash: number;
  closingNote?: string;
  closedById?: number | null;
}

export interface ShiftRepository {
  list(params: PaginationParams, scope: Record<string, unknown>): Promise<ShiftListResult>;

  /** Detail, including opname lines. Outside the caller's scope -> null (404). */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ShiftView | null>;

  /** The branch's single OPEN shift, or null. */
  findOpenByBranch(branchId: number): Promise<ShiftView | null>;

  /**
   * Open a shift and snapshot the shelf in ONE transaction.
   *
   * The snapshot is the whole point: `openingQty` must be read and stored
   * atomically with the shift row, otherwise a sale landing between the two would
   * produce a shift whose starting point never existed.
   */
  open(input: OpenShiftInput): Promise<ShiftView>;

  /**
   * Record a counted quantity on one line.
   *
   * Returns `null` when the line does not belong to the shift/branch or the shift
   * is already CLOSED — the usecase turns that into a 404 or a 409.
   */
  setLineCount(
    shiftId: number,
    branchId: number,
    productId: number,
    closingQty: number
  ): Promise<ShiftLineView | null>;

  /**
   * Close the shift in ONE transaction: derive `soldQty` and `difference` per
   * line, push every disagreement into `branch_stocks` as an ADJUSTMENT movement,
   * and seal the cash variance.
   */
  close(input: CloseShiftInput): Promise<CloseShiftResult | null>;
}
