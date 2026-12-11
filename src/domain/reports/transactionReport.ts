/**
 * Per-TRANSACTION recap report (Excel sheet "Rekap") — the owner's approved
 * paper form, one line per NOTA.
 *
 * This is the PRIMARY sheet of the shift-recap export: the shop reads it line
 * by line ("nota 3, Tes Sabun, 1 sabun + 2.5 load cuci saja, 14.500 cash"),
 * while the "Shift Recap" sheet beside it answers the cashier question. Both
 * sheets come from the same request but from different repositories — this one
 * never aggregates away a nota.
 *
 * Shape, reproduced faithfully from the prototype
 * (`scripts/temp/export_excel_tryout.py`):
 *   row 1  merged title  "LOUNDRY <BRANCH NAME UPPERCASE>"
 *   row 2  KETERANGAN + one merged group header per service CATEGORY
 *          (AKSESORIS / FULL SERVICE / LAYANAN EXPRESS / SELF SERVICE) and a
 *          final PEMBAYARAN group over QRIS | CASH | BB
 *   row 3  column headers: No. | TANGGAL | SHIFT | STAFF | CUSTOMER |
 *          one column per SOLD service "<name> (<unit>)" |
 *          Tambah Koin (koin) | QRIS | CASH | BB
 *   row 4+ one row per nota, ordered by (business_date, daily_seq)
 *   last   merged JUMLAH row with SUM formulas over QRIS / CASH / BB
 *
 * The service column set is derived from the DATA, never from the catalogue: a
 * service earns a column only when at least one order_item in the requested
 * range sold it. That is what keeps the fixture-garbage catalogue rows
 * ("Wave3 Cuci mx2wjy2il7ql", …) out of the sheet.
 *
 * Money is a STRING on the wire (integer cents); quantities are numbers (KG is
 * fractional).
 */

/** One service column of the sheet, already labelled for printing. */
export interface TransactionReportServiceColumn {
  id: number;
  /** Catalogue name (`services.name`). */
  name: string;
  /** Raw catalogue category (ITEM / FULL_SERVICE / EXPRESS / SELF_SERVICE). */
  category: string;
  /** Group header this column belongs to (AKSESORIS / FULL SERVICE / …). */
  groupLabel: string;
  /** Lower-case unit suffix (kg / load / saset / pcs / koin). */
  unitLabel: string;
  /** Header text on row 3: "<name> (<unit>)". */
  header: string;
}

/** One nota (order) line of the sheet. */
export interface TransactionReportRow {
  /** Running 1..N counter, in sheet order. */
  number: number;
  /** business_date as YYYY-MM-DD. */
  date: string;
  shiftName: string;
  /** Name of the nota's author, or '-' when it has none. */
  staff: string;
  customer: string;
  /**
   * Garment pieces counted on this nota (`orders.garment_count`), printed as
   * its own column. A voided nota keeps the count on its struck-through line —
   * the clothes did exist — but 0 means "the kasir never counted".
   */
  garmentCount: number;
  /** Raw order status (RECEIVED / DONE / PICKED_UP / CANCELLED). */
  status: string;
  /**
   * TRUE when the nota is voided: it is still LISTED (the paper form shows the
   * struck-through line) but contributes nothing to QRIS / CASH / BB.
   */
  voided: boolean;
  /** serviceId -> quantity sold on this nota. Absent = 0. */
  quantities: Record<number, number>;
  /** Coins dispensed by this nota (coin ledger JUAL, sign-flipped positive). */
  coins: number;
  qris: string;
  cash: string;
  bb: string;
}

export interface TransactionReport {
  /** null = consolidated (all branches) report. */
  branchId: number | null;
  /** 'ALL BRANCHES' in consolidated mode; the branch name otherwise. */
  branchName: string;
  from: string;
  to: string;
  /** Service columns with at least one sale in range, in sheet order. */
  columns: TransactionReportServiceColumn[];
  /**
   * Header of the fixed TAMBAH KOIN column, or null when the shop neither
   * offers coin top-ups nor moved a coin in the range.
   */
  coinHeader: string | null;
  rows: TransactionReportRow[];
  /**
   * Column sums over every listed nota (voided ones contribute 0), plus the
   * garment-piece sum over the same rows.
   */
  totals: { qris: string; cash: string; bb: string; garmentCount: number };
}

/** Persistence contract. null = the requested branch does not exist (404). */
export interface TransactionReportRepository {
  computeTransactionReport(
    branchId: number | null,
    from: string,
    to: string
  ): Promise<TransactionReport | null>;
}

import { NotFoundError, ValidationError } from '../../config/errors';
import { optionalReadBranchId, WriteScope } from '../shared/tenant';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Same validation contract as the shift recap report: an ALL-scoped caller may
 * read every branch (consolidated) or pin one with X-Branch-Id; a BRANCH-scoped
 * caller is always pinned to its own branch.
 */
export class GetTransactionReportUsecase {
  constructor(private readonly repository: TransactionReportRepository) {}

  async execute(from: string, to: string, scope: WriteScope): Promise<TransactionReport> {
    const branchId = optionalReadBranchId(scope);

    if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
      throw new ValidationError('from and to must be YYYY-MM-DD strings');
    }
    if (from > to) {
      throw new ValidationError('from must not be later than to');
    }

    const report = await this.repository.computeTransactionReport(branchId, from, to);
    if (!report) throw new NotFoundError('Branch');
    return report;
  }
}
