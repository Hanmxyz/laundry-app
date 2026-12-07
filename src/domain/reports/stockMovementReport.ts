/**
 * Stock movement report — the "kartu stok" (item stock card) behind the
 * Android "Laporan Stok" screen.
 *
 * The branch already knows what is on the shelf right now
 * (`GET /api/branch-stocks`) and can page a flat ledger
 * (`GET /api/branch-stocks/movements`). Neither answers the questions an owner
 * asks: how much did we start the month with, how much came in, how much went
 * out, and by which reason. This report answers them per item.
 *
 * WHY OPENING COMES FROM THE LEDGER AND NOT FROM THE COUNTER
 * `stock_movements.quantity` is a SIGNED DELTA on an append-only table, so:
 *
 *   opening(service, from) = sum(quantity) where created_at <  from
 *   closing(service, to)   = opening + sum(quantity) where from <= created_at <= to
 *
 * Exact, no heuristics, no dependence on shift windows. This is deliberately
 * NOT the `computeMovements` ladder used by `stockItemReportRepository`: that
 * one reconstructs a per-SHIFT opening inside a day and needs fallbacks because
 * it must place a movement in a wall-clock window. A date-range ledger has no
 * such problem.
 *
 * `closing` is the ledger's word. The counter (`branch_stocks.quantity`) is a
 * separate fact, so both are shipped and the client surfaces the disagreement —
 * that disagreement IS the audit signal.
 *
 * Pieces, not money: every number here is an integer count. No rupiah, no
 * cents, no string amounts.
 */
import { NotFoundError, ValidationError } from '../../config/errors';
import { inclusiveDayCount } from '../../utils/jakartaRange';
import { StockMovementType } from '../branchStock/entity';
import { optionalReadBranchId, WriteScope } from '../shared/tenant';

/** Pieces in / pieces out / row count for one movement reason. */
export interface StockMovementTypeBreakdown {
  /** Sum of positive deltas of this reason. */
  in: number;
  /** Sum of |negative deltas| of this reason. Positive number. */
  out: number;
  /** How many ledger rows carried this reason. */
  count: number;
}

/** One row of the stock card: a stock-tracked item in one branch. */
export interface StockMovementReportItem {
  serviceId: number;
  code: string;
  name: string;
  unitType: string;
  /**
   * The branch this row describes. Present on EVERY row: a stock card belongs
   * to exactly one shelf. In consolidated mode the same item appears once per
   * branch, each row tagged with its own branch — never merged.
   */
  branchId: number;
  /** That branch's name, alongside `branchId`. */
  branchName: string;
  /**
   * False when the item was deactivated but still moved inside the range. Such
   * rows are kept so history does not silently lose an item the moment someone
   * retires it; the client greys them out.
   */
  isActive: boolean;
  /** Ledger balance at 00:00 Jakarta on `from`. Signed sum of every earlier delta. */
  opening: number;
  /** Sum of positive deltas in range. */
  in: number;
  /** Sum of |negative deltas| in range. Positive number, so `in - out` is the net. */
  out: number;
  /** `opening + in - out`. */
  closing: number;
  /** Live counter at query time; null when the branch never counted this item. */
  counterQuantity: number | null;
  /** `closing !== counterQuantity`, and `to` covers today. Null when not comparable. */
  counterMismatch: boolean | null;
  /** Number of movement rows in range — 0 means "nothing happened", not "no data". */
  movements: number;
  /** Per-reason split, keys always present, all zero when nothing moved. */
  byType: Record<StockMovementType, StockMovementTypeBreakdown>;
  /** Whether a `branch_stocks` row exists — distinguishes "counted 0" from "never counted". */
  hasCount: boolean;
}

export interface StockMovementReport {
  /** null = CONSOLIDATED report across every branch (an ALL-scoped caller with no branch). */
  branchId: number | null;
  /** 'ALL BRANCHES' in consolidated mode; the branch name otherwise. */
  branchName: string;
  from: string;
  to: string;
  /**
   * Grand totals across every row — pieces, not money. In consolidated mode
   * this is the sum of all rows and is therefore a cross-branch figure; it is
   * labelled as such on the wire. The ROWS are never merged.
   */
  totals: { opening: number; in: number; out: number; closing: number; movements: number };
  items: StockMovementReportItem[];
}

/**
 * Persistence contract for the stock movement report.
 *
 * Returns null when the branch does not exist (404) — only possible in
 * single-branch mode; consolidated mode (`branchId = null`) never 404s.
 */
export interface StockMovementReportRepository {
  computeStockMovementReport(
    branchId: number | null,
    from: string,
    to: string
  ): Promise<StockMovementReport | null>;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Hard ceiling on the window. The groupBy is cheap; the Excel render is not. */
const MAX_RANGE_DAYS = 366;

export class GetStockMovementReportUsecase {
  constructor(private readonly repository: StockMovementReportRepository) {}

  async execute(from: string, to: string, scope: WriteScope): Promise<StockMovementReport> {
    // Reads may consolidate: an ALL-scoped caller that selected no branch gets
    // every branch's rows (each tagged with its branch); a BRANCH-scoped caller
    // is always pinned to its own branch.
    const branchId = optionalReadBranchId(scope);

    if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
      throw new ValidationError('from and to must be YYYY-MM-DD strings');
    }
    if (from > to) {
      throw new ValidationError('from must not be later than to');
    }
    // An unbounded range is always a bug, not a feature request.
    if (inclusiveDayCount(from, to) > MAX_RANGE_DAYS) {
      throw new ValidationError('the stock report range cannot exceed 366 days');
    }

    const report = await this.repository.computeStockMovementReport(branchId, from, to);
    if (!report) throw new NotFoundError('Branch');
    return report;
  }
}
