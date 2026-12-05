/**
 * Stock item report (Android: Laporan Stok Barang) — the paper shop ledger.
 *
 * For every (business date, shift) in the range and every stock-tracked ITEM
 * service, the report reconstructs the handwritten sheet columns:
 * Stok (opening), Jual (pcs sold), Sisa (Stok - Jual, cross-checked against
 * the stock ledger), BB / Qris / Cash (pcs split by payment method) and
 * Jumlah (Rp of the sold pieces). The wire shape is shared by the JSON twin
 * (`GET /api/reports/stock-items`) and the Excel export
 * (`GET /api/reports/stock-items/excel`) — one computation, two renders.
 *
 * Money is a STRING on the wire (integer-cents accumulation), quantities are
 * plain numbers (pcs may be fractional when a nota's payments are split
 * proportionally across its item lines).
 */

export interface StockItemService {
  id: number;
  code: string;
  name: string;
}

/** The per-(service, shift-row) cell of the ledger. */
export interface StockItemCell {
  /** Opening quantity for the shift window (from the stock ledger). */
  stok: number;
  /** Pieces sold in that shift (non-voided order lines). */
  jual: number;
  /** stok - jual. */
  sisa: number;
  /**
   * quantityAfter of the LAST stock movement inside the shift window — the
   * ledger's own word on the remaining shelf. NULL when no movement happened
   * in the window. When it disagrees with `sisa` the report still shows the
   * computed value; the caller (Excel/JSON) can surface the mismatch.
   */
  sisaLedger: number | null;
  /** Pieces paid by piutang (bb_amount remainder), proportional per line. */
  bb: number;
  /** Pieces paid by QRIS, proportional per line. */
  qris: number;
  /** Pieces paid by CASH, proportional per line. */
  cash: number;
  /** Rp earned by the sold pieces — sum of order_items.subtotal (cents string). */
  jumlah: string;
}

export interface StockItemRow {
  date: string;
  shiftId: number;
  shiftName: string;
  /**
   * The branch this row belongs to. Rows are one-per (date, shift, branch);
   * in consolidated mode rows from every branch appear, each tagged with its
   * branch.
   */
  branchId: number;
  branchName: string;
  /** Most frequent creator of that shift's notas, else '-'. */
  staff: string;
  /** Cells keyed by stock-tracked service id. */
  cells: Record<number, StockItemCell>;
  /** Sum of every cell's jumlah for this row (cents string). */
  totalJumlah: string;
}

export interface StockItemReport {
  /**
   * null = CONSOLIDATED report across every branch (an ALL-scoped caller that
   * selected no branch). Each row then carries its own branchId/branchName.
   */
  branchId: number | null;
  /** 'ALL BRANCHES' in consolidated mode; the branch name otherwise. */
  branchName: string;
  from: string;
  to: string;
  services: StockItemService[];
  rows: StockItemRow[];
  /** Sum of every row's totalJumlah (cents string). */
  grandJumlah: string;
}

/**
 * Persistence contract for the stock item report. Returns null when the
 * branch does not exist (404) — only possible in the single-branch mode; the
 * consolidated mode (branchId = null) never 404s.
 */
export interface StockItemReportRepository {
  computeStockItemReport(branchId: number | null, from: string, to: string): Promise<StockItemReport | null>;
}

import { NotFoundError, ValidationError } from '../../config/errors';
import { optionalReadBranchId, WriteScope } from '../shared/tenant';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class GetStockItemReportUsecase {
  constructor(private readonly repository: StockItemReportRepository) {}

  async execute(from: string, to: string, scope: WriteScope): Promise<StockItemReport> {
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

    const report = await this.repository.computeStockItemReport(branchId, from, to);
    if (!report) throw new NotFoundError('Branch');
    return report;
  }
}
