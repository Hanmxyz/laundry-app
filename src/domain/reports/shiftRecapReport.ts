/**
 * Shift recap REPORT (Android: RekapShift, Excel: "Shift Recap") — the paper
 * sheet the owner reads at the end of a shift, now one line per CASHIER.
 *
 * Row granularity is (business_date, shift, branch, cashier): the cashier set
 * of a (date, shift, branch) group is the union of the nota creators
 * (`orders.created_by_id`) and the money receivers (`payments.received_by_id`)
 * of that shift's non-voided orders. A user who both wrote a nota and took its
 * cash is ONE row.
 *
 * Columns, in sheet order: Tgl | Shift | Branch | Kasir | Cash | QRIS | Piutang
 * | Nota | Expenses, then one 7-column block per stock-tracked ITEM service
 * (Stok / Jual / Sisa / BB / Qris / Cash / Jumlah), then one 2-column block per
 * non-stock SERVICE (Qty / Jumlah), then TOTAL.
 *
 * Two facts are deliberately NOT divided across cashiers, because neither
 * belongs to one person:
 *   - Stok / Sisa (the shelf at the start and end of the shift) — a shift-level
 *     stock fact, carried on the group SUBTOTAL row; cashier rows leave it
 *     null.
 *   - Expenses — expenses have NO shift link at all (they are branch + Jakarta
 *     calendar date of recorded_at), so they are reported once per shift group
 *     on the SUBTOTAL row and the cashier rows leave the cell empty. Splitting
 *     them per cashier would be a number nobody could defend.
 *
 * Money is a STRING on the wire (integer-cents accumulation), quantities are
 * plain numbers (pieces may be fractional when a nota's settlement is split
 * proportionally across its lines). Same contract as the stock item report.
 */

/** A catalogue column: one stock-tracked ITEM, or one non-stock SERVICE. */
export interface ShiftRecapServiceColumn {
  id: number;
  code: string;
  name: string;
}

/** One stock-tracked ITEM block cell (7 columns on the sheet). */
export interface ShiftRecapItemCell {
  /**
   * Opening quantity of the shift window. NULL on a cashier row: the shelf
   * count is a fact of the shift, not of the person, so it lives on the group
   * SUBTOTAL row only.
   */
  stok: number | null;
  /** Pieces sold by this cashier / in this group. */
  jual: number;
  /** stok - jual. NULL wherever `stok` is NULL. */
  sisa: number | null;
  /** Pieces settled by piutang (bb_amount remainder), proportional per line. */
  bb: number;
  /** Pieces settled by QRIS, proportional per line. */
  qris: number;
  /** Pieces settled by CASH, proportional per line. */
  cash: number;
  /** Rp of the sold pieces — sum of order_items.subtotal (cents string). */
  jumlah: string;
}

/** One non-stock SERVICE block cell (2 columns on the sheet). */
export interface ShiftRecapServiceCell {
  /** Quantity rendered (KG may be fractional). */
  qty: number;
  /** Rp of the rendered quantity — sum of order_items.subtotal (cents string). */
  jumlah: string;
}

/** One (date, shift, branch, cashier) row of the sheet. */
export interface ShiftRecapCashierRow {
  date: string;
  shiftId: number;
  shiftName: string;
  branchId: number;
  branchName: string;
  cashierUserId: number;
  cashierName: string;
  /** Cash received by this cashier (payments.received_by_id). */
  cash: string;
  /** QRIS received by this cashier. */
  qris: string;
  /** Piutang of this cashier's notas (orders.bb_amount by created_by_id). */
  receivable: string;
  /** Count of that cashier's non-voided notas. */
  orderCount: number;
  /**
   * Garment pieces of that cashier's non-voided notas — a per-nota HEADER
   * fact (`orders.garment_count`), summed like `orderCount`, never derived
   * from the item blocks.
   */
  garmentCount: number;
  /** Item cells keyed by stock-tracked service id. */
  items: Record<number, ShiftRecapItemCell>;
  /** Service cells keyed by non-stock service id (only the row branch's own). */
  services: Record<number, ShiftRecapServiceCell>;
  /** Sum of every item Jumlah + every service Jumlah on this row. */
  total: string;
}

/** The SUBTOTAL line printed after a (date, shift, branch) group. */
export interface ShiftRecapSubtotal {
  date: string;
  shiftId: number;
  shiftName: string;
  branchId: number;
  branchName: string;
  cash: string;
  qris: string;
  receivable: string;
  orderCount: number;
  /**
   * Garment pieces of the group's non-voided notas (`orders.garment_count`).
   * A header fact, so it is reported once per shift group on the SUBTOTAL
   * line, like Expenses — it belongs to no cashier and no service block.
   */
  garmentCount: number;
  /**
   * ACTIVE expenses of the branch on that Jakarta calendar date. Reported ONCE
   * per shift group — expenses carry no shift link, so a per-cashier split
   * would invent a number.
   */
  expenses: string;
  items: Record<number, ShiftRecapItemCell>;
  services: Record<number, ShiftRecapServiceCell>;
  total: string;
}

/** One (date, shift, branch) group: its cashier rows plus the SUBTOTAL line. */
export interface ShiftRecapGroup {
  date: string;
  shiftId: number;
  shiftName: string;
  branchId: number;
  branchName: string;
  cashierRows: ShiftRecapCashierRow[];
  subtotal: ShiftRecapSubtotal;
}

/** The JUMLAH line at the bottom of the sheet. */
export interface ShiftRecapGrandTotal {
  cash: string;
  qris: string;
  receivable: string;
  orderCount: number;
  /** Sum of `orders.garment_count` over the report's cashier rows. */
  garmentCount: number;
  /**
   * Expenses summed over DISTINCT (branch, date) pairs. Summing the per-group
   * subtotals instead would count a date's expenses twice when that branch ran
   * two shifts.
   */
  expenses: string;
  items: Record<number, ShiftRecapItemCell>;
  services: Record<number, ShiftRecapServiceCell>;
  total: string;
}

export interface ShiftRecapReport {
  /**
   * null = CONSOLIDATED report across every branch (an ALL-scoped caller that
   * selected no branch). Each row then carries its own branchId/branchName.
   */
  branchId: number | null;
  /** 'ALL BRANCHES' in consolidated mode; the branch name otherwise. */
  branchName: string;
  from: string;
  to: string;
  /** Stock-tracked ITEM services — one 7-column block each. */
  itemServices: ShiftRecapServiceColumn[];
  /**
   * Non-stock services — one 2-column block each. In consolidated mode this is
   * the UNION of every branch's applicable services (global + that branch's
   * private rows); a row only ever fills the blocks its own branch offers.
   */
  services: ShiftRecapServiceColumn[];
  /** Flat cashier rows, in sheet order. */
  rows: ShiftRecapCashierRow[];
  /** Grouped view with the SUBTOTAL line — what the Excel builder walks. */
  groups: ShiftRecapGroup[];
  grand: ShiftRecapGrandTotal;
}

/**
 * Persistence contract for the shift recap report. Returns null when the
 * branch does not exist (404) — only possible in single-branch mode; the
 * consolidated mode (branchId = null) never 404s.
 */
export interface ShiftRecapReportRepository {
  computeShiftRecapReport(branchId: number | null, from: string, to: string): Promise<ShiftRecapReport | null>;
}

import { NotFoundError, ValidationError } from '../../config/errors';
import { optionalReadBranchId, WriteScope } from '../shared/tenant';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class GetShiftRecapReportUsecase {
  constructor(private readonly repository: ShiftRecapReportRepository) {}

  async execute(from: string, to: string, scope: WriteScope): Promise<ShiftRecapReport> {
    // Reads may consolidate: an ALL-scoped caller that selected no branch gets
    // every branch's rows (each tagged with its branch); a BRANCH-scoped
    // caller is always pinned to its own branch.
    const branchId = optionalReadBranchId(scope);

    if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
      throw new ValidationError('from and to must be YYYY-MM-DD strings');
    }
    if (from > to) {
      throw new ValidationError('from must not be later than to');
    }

    const report = await this.repository.computeShiftRecapReport(branchId, from, to);
    if (!report) throw new NotFoundError('Branch');
    return report;
  }
}
