/**
 * HTTP layer for /api/reports (Android: RekapShift, Laporan Stok Barang).
 */
import { Request, Response, NextFunction } from 'express';
import ExcelJS from 'exceljs';
import { shiftRecapRepository } from '../../data/db/shiftRecapRepository';
import { stockItemReportRepository } from '../../data/db/stockItemReportRepository';
import { stockMovementReportRepository } from '../../data/db/stockMovementReportRepository';
import { shiftRecapReportRepository } from '../../data/db/shiftRecapReportRepository';
import { GetShiftRecapUsecase } from '../../domain/reports/usecase';
import { GetStockItemReportUsecase } from '../../domain/reports/stockItemReport';
import { StockItemReport } from '../../domain/reports/stockItemReport';
import { GetStockMovementReportUsecase } from '../../domain/reports/stockMovementReport';
import { StockMovementReport } from '../../domain/reports/stockMovementReport';
import { GetShiftRecapReportUsecase, ShiftRecapReport } from '../../domain/reports/shiftRecapReport';
import { GetTransactionReportUsecase } from '../../domain/reports/transactionReport';
import { transactionReportRepository } from '../../data/db/transactionReportRepository';
import { transactionDashboardRepository } from '../../data/db/transactionDashboardRepository';
import { GetTransactionDashboardUsecase } from '../../domain/reports/transactionDashboard';
import { parseTransactionDashboardQuery } from '../../domain/reports/validation';
import { addRekapSheet } from './transactionReportHandler';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { successResponse } from '../../utils/response';

const recapUsecase = new GetShiftRecapUsecase(shiftRecapRepository);
const stockItemUsecase = new GetStockItemReportUsecase(stockItemReportRepository);
const stockMovementUsecase = new GetStockMovementReportUsecase(stockMovementReportRepository);
const shiftRecapReportUsecase = new GetShiftRecapReportUsecase(shiftRecapReportRepository);
const transactionReportUsecase = new GetTransactionReportUsecase(transactionReportRepository);
const transactionDashboardUsecase = new GetTransactionDashboardUsecase(transactionDashboardRepository);

function writeScope(req: Request): WriteScope {
  if (!req.user) throw new UnauthorizedError();
  return toWriteScope(
    { scopeType: req.user.scopeType, branchId: req.user.branchId },
    req.effectiveBranchId ?? null
  );
}

/**
 * GET /api/reports/shift-recap?date=YYYY-MM-DD&shiftTemplateId=N
 *
 * The recap is computed live from raw data — nothing is stored until the
 * shift is closed via POST /api/shift-closures. An ALL-scoped caller may
 * select a branch with X-Branch-Id, or send none for the CONSOLIDATED recap
 * (branchId/branchName null on the summary; per-cashier rows tagged).
 */
export const getShiftRecap = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const date = String(req.query.date ?? '');
    const shiftTemplateId = Number(req.query.shiftTemplateId);
    const recap = await recapUsecase.execute(date, shiftTemplateId, writeScope(req));
    return void successResponse(res, recap);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/stock-items?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * JSON twin of the Excel export — the Android client renders the paper-form
 * stock ledger without parsing a spreadsheet. Same computation, one repo.
 */
export const getStockItemReport = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    const report = await stockItemUsecase.execute(from, to, writeScope(req));
    return void successResponse(res, report);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/stock-items/excel?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Streams the .xlsx of the same stock item report: merged title row, bold
 * grey headers, per-service Stok/Jual/Sisa/BB/Qris/Cash/Jumlah columns, a
 * TOTAL column per shift row and a grand JUMLAH row with SUM formulas —
 * the handwritten shop sheet, printable.
 */
export const getStockItemReportExcel = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    const report = await stockItemUsecase.execute(from, to, writeScope(req));
    const buffer = await buildStockItemWorkbook(report);

    const filename = `stock-items-${sanitizeFilename(report.branchName)}-${from}_${to}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(buffer);
  } catch (error) {
    next(error);
  }
};

/** Keep the download filename a filename — no path separators, no quotes. */
function sanitizeFilename(value: string): string {
  return value.replace(/[^A-Za-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || 'branch';
}

const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin' },
  left: { style: 'thin' },
  bottom: { style: 'thin' },
  right: { style: 'thin' },
};

const HEADER_FILL: ExcelJS.Fill = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFD9D9D9' },
};

/** Column layout of one service block, in sheet order. */
const SUB_COLUMNS = ['Stok', 'Jual', 'Sisa', 'BB', 'Qris', 'Cash', 'Jumlah'] as const;

async function buildStockItemWorkbook(report: StockItemReport): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Stock Item', {
    views: [{ state: 'frozen', ySplit: 2 }],
  });

  const serviceCount = report.services.length;
  const totalColumnIndex = 4 + serviceCount * SUB_COLUMNS.length; // 1-based Excel column
  const lastColumnLetter = sheet.getRow(2).getCell(totalColumnIndex).address.replace(/\d+/, '');

  // Row 1: merged title. Consolidated mode names every branch explicitly.
  sheet.mergeCells(1, 1, 1, totalColumnIndex);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = `STOCK ITEM REPORT - ${report.branchName === 'ALL BRANCHES' ? 'ALL BRANCHES' : report.branchName} ${report.from} s/d ${report.to}`;
  titleCell.font = { bold: true, size: 12 };
  titleCell.alignment = { horizontal: 'center' };

  // Row 2: header. Tgl | Shift | Branch | Staff | <per service: 7 sub columns> | TOTAL.
  const header = sheet.getRow(2);
  header.values = [
    'Tgl',
    'Shift',
    'Branch',
    'Staff',
    ...report.services.flatMap((service) => SUB_COLUMNS.map((sub) => `${service.name} ${sub}`)),
    'TOTAL',
  ];
  for (let column = 1; column <= totalColumnIndex; column += 1) {
    const cell = header.getCell(column);
    cell.font = { bold: true };
    cell.fill = HEADER_FILL;
    cell.border = THIN_BORDER;
    cell.alignment = { horizontal: 'center' };
  }

  // Money column indexes (1-based): each service block's Jumlah + TOTAL.
  const moneyColumns = new Set<number>();
  for (let index = 0; index < serviceCount; index += 1) {
    moneyColumns.add(4 + index * SUB_COLUMNS.length + 6); // 'Jumlah' position
  }
  moneyColumns.add(totalColumnIndex);

  // Data rows.
  for (const row of report.rows) {
    const values: (string | number)[] = [row.date, row.shiftName, row.branchName, row.staff];
    for (const service of report.services) {
      const cell = row.cells[service.id];
      values.push(
        cell?.stok ?? 0,
        cell?.jual ?? 0,
        cell?.sisa ?? 0,
        cell?.bb ?? 0,
        cell?.qris ?? 0,
        cell?.cash ?? 0,
        cell ? Number(cell.jumlah) : 0
      );
    }
    values.push(Number(row.totalJumlah));

    const sheetRow = sheet.addRow(values);
    for (let column = 1; column <= totalColumnIndex; column += 1) {
      const cell = sheetRow.getCell(column);
      cell.border = THIN_BORDER;
      if (moneyColumns.has(column)) cell.numFmt = '#,##0';
    }
  }

  // Grand JUMLAH row: SUM formulas over every money column, like the paper
  // form's total line.
  if (report.rows.length > 0) {
    const firstDataRow = 3;
    const lastDataRow = 2 + report.rows.length;
    const totalRow = sheet.getRow(lastDataRow + 1);
    totalRow.getCell(1).value = 'JUMLAH';
    for (let column = 1; column <= totalColumnIndex; column += 1) {
      const cell = totalRow.getCell(column);
      if (column === 1) cell.font = { bold: true };
      if (moneyColumns.has(column)) {
        const letter = sheet.getRow(2).getCell(column).address.replace(/\d+/, '');
        cell.value = { formula: `SUM(${letter}${firstDataRow}:${letter}${lastDataRow})` };
        cell.numFmt = '#,##0';
        cell.font = { bold: true };
      }
      cell.border = THIN_BORDER;
      cell.fill = HEADER_FILL;
    }
    totalRow.getCell(1).font = { bold: true };
  }

  // Auto-fit-ish widths so the sheet is readable without opening Excel.
  sheet.columns.forEach((column) => {
    let width = 10;
    column.eachCell?.({ includeEmpty: false }, (cell) => {
      width = Math.max(width, String(cell.value ?? '').length + 2);
    });
    column.width = Math.min(width, 28);
  });

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer as ArrayBuffer);
}

// ────────────────────────────────────────────────────────────────────────────
// Stock movement report / kartu stok (JSON twin + Excel export)
// ────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/reports/stock-movements?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * One row per stock-tracked item: opening balance at 00:00 Jakarta on `from`,
 * pieces in, pieces out, closing balance, the per-reason split, and the live
 * counter for cross-check. Pieces only — this report has no rupiah figure.
 *
 * A BRANCH-scoped caller is pinned to its own branch. An ALL-scoped caller may
 * pick one with X-Branch-Id, or read CONSOLIDATED: one row per (branch, item),
 * each tagged with its branch, because quantities from two shelves are never
 * added together.
 */
export const getStockMovementReport = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    const report = await stockMovementUsecase.execute(from, to, writeScope(req));
    return void successResponse(res, report);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/stock-movements/excel?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Streams the .xlsx of the same report: merged title row, bold grey header,
 * thin borders, frozen header, and the ten columns of the paper stock card
 * (code, name, unit, opening, in, out, closing, counter, difference, rows).
 * `Selisih` is `Akhir - Counter` and is left BLANK when the branch has never
 * counted the item — a zero there would read as "counted, and it matched".
 */
export const getStockMovementReportExcel = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    const report = await stockMovementUsecase.execute(from, to, writeScope(req));
    const buffer = await buildStockMovementWorkbook(report);

    const filename = `stock-movements-${sanitizeFilename(report.branchName)}-${from}_${to}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(buffer);
  } catch (error) {
    next(error);
  }
};

/** Stock card column layout, in sheet order (1-based column = index + 1). */
const MOVEMENT_COLUMNS = [
  'Kode',
  'Nama',
  'Satuan',
  'Awal',
  'Masuk',
  'Keluar',
  'Akhir',
  'Counter',
  'Selisih',
  'Gerakan',
] as const;

/** First numeric column of the stock card sheet (Awal). */
const MOVEMENT_FIRST_NUMERIC = 4;

async function buildStockMovementWorkbook(report: StockMovementReport): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Stock Movements', {
    views: [{ state: 'frozen', ySplit: 2 }],
  });

  const lastColumnIndex = MOVEMENT_COLUMNS.length;

  // Row 1: merged title.
  sheet.mergeCells(1, 1, 1, lastColumnIndex);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = `STOCK MOVEMENT REPORT - ${report.branchName} ${report.from} to ${report.to}`;
  titleCell.font = { bold: true, size: 12 };
  titleCell.alignment = { horizontal: 'center' };

  // Row 2: header.
  const header = sheet.getRow(2);
  header.values = [...MOVEMENT_COLUMNS];
  for (let column = 1; column <= lastColumnIndex; column += 1) {
    const cell = header.getCell(column);
    cell.font = { bold: true };
    cell.fill = HEADER_FILL;
    cell.border = THIN_BORDER;
    cell.alignment = { horizontal: 'center' };
  }

  for (const item of report.items) {
    // Pieces are integers, so the diff is only meaningful where a counter
    // exists; otherwise the cell stays empty rather than claiming 0.
    const difference = item.counterQuantity === null ? null : item.closing - item.counterQuantity;

    const sheetRow = sheet.addRow([
      item.code,
      item.name,
      item.unitType,
      item.opening,
      item.in,
      item.out,
      item.closing,
      item.counterQuantity,
      difference,
      item.movements,
    ]);

    for (let column = 1; column <= lastColumnIndex; column += 1) {
      const cell = sheetRow.getCell(column);
      cell.border = THIN_BORDER;
      if (column >= MOVEMENT_FIRST_NUMERIC) cell.numFmt = '#,##0';
    }
  }

  // Auto-fit-ish widths so the sheet is readable without opening Excel.
  sheet.columns.forEach((column) => {
    let width = 10;
    column.eachCell?.({ includeEmpty: false }, (cell) => {
      width = Math.max(width, String(cell.value ?? '').length + 2);
    });
    column.width = Math.min(width, 28);
  });

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer as ArrayBuffer);
}

// ────────────────────────────────────────────────────────────────────────────
// Shift recap report (JSON twin + Excel export)
// ────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/reports/shift-recap-rows?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * JSON twin of the export. `rows` mirror the "Shift Recap" sheet (one row per
 * date, shift, branch, cashier, each group carrying its SUBTOTAL line) and
 * `transactions` mirror the "Rekap" sheet (one row per NOTA).
 */
export const getShiftRecapRows = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    const scope = writeScope(req);
    const [report, transactions] = await Promise.all([
      shiftRecapReportUsecase.execute(from, to, scope),
      transactionReportUsecase.execute(from, to, scope),
    ]);
    return void successResponse(res, { ...report, transactions: transactions.rows });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/transaction-dashboard?from=&to=|preset=&bucketDays=&limit=&includeVoided=
 *
 * ONE response for the whole Android "Data Transaksi" screen: the summary card,
 * the per-shift legend, the stacked 7-day chart series and the newest notas. The
 * screen used to need four reads and rendered four disagreeing snapshots; this
 * computes every figure from a single pass over the same orders.
 *
 * Query contract:
 *   from/to        explicit inclusive business-date range (`YYYY-MM-DD`)
 *   preset         today | 7d | 30d | month, resolved in Asia/Jakarta — mutually
 *                  exclusive with from/to, and the default when neither is sent
 *   bucketDays     chart slice width, 1..31 (default 7)
 *   limit          caps `orders.items` only, 1..500 (default 50)
 *   includeVoided  true|1|false|0 (default false). With it set, voided
 *                  (cancelled) notas are also LISTED in `orders.items`, flagged
 *                  `voided: true`. They are excluded from every money figure
 *                  (cash/qris/billed/receivable/netProfit), from the chart and
 *                  from the shift legend no matter what this flag says — it only
 *                  widens the nota list, never a total.
 *
 * Scope matches the shift recap report: a BRANCH caller is pinned to its branch,
 * an ALL caller may pick one with X-Branch-Id or read consolidated (`branch: null`).
 */
export const getTransactionDashboard = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const period = parseTransactionDashboardQuery(req.query);
    const dashboard = await transactionDashboardUsecase.execute(period, writeScope(req));
    return void successResponse(res, dashboard);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/shift-recap/export?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Streams the .xlsx of the same report. Sheet order matters: "Rekap" (one line
 * per NOTA — the owner's paper form, the sheet staff actually read) comes
 * first, then "Shift Recap" (the per-shift aggregate with its SUBTOTAL lines).
 */
export const getShiftRecapExport = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    const scope = writeScope(req);
    const [report, transactions] = await Promise.all([
      shiftRecapReportUsecase.execute(from, to, scope),
      transactionReportUsecase.execute(from, to, scope),
    ]);

    const workbook = new ExcelJS.Workbook();
    addRekapSheet(workbook, transactions);
    addShiftRecapSheet(workbook, report);
    const buffer = Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer);

    const filename = `shift-recap-${sanitizeFilename(report.branchName)}-${from}_${to}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(buffer);
  } catch (error) {
    next(error);
  }
};

/** Item block layout, in sheet order. */
const RECAP_ITEM_COLUMNS = ['Stok', 'Jual', 'Sisa', 'BB', 'Qris', 'Cash', 'Jumlah'] as const;
/** Service (layanan) block layout, in sheet order. */
const RECAP_SERVICE_COLUMNS = ['Qty', 'Jumlah'] as const;
/** Tgl | Shift | Branch | Kasir | Cash | QRIS | Piutang | Nota | Expenses. */
const RECAP_LEAD_COLUMNS = 9;

function addShiftRecapSheet(workbook: ExcelJS.Workbook, report: ShiftRecapReport): void {
  const sheet = workbook.addWorksheet('Shift Recap', {
    views: [{ state: 'frozen', ySplit: 2 }],
  });

  const itemBlockStart = RECAP_LEAD_COLUMNS + 1; // first Stok column
  const serviceBlockStart = itemBlockStart + report.itemServices.length * RECAP_ITEM_COLUMNS.length;
  const totalColumnIndex =
    serviceBlockStart + report.services.length * RECAP_SERVICE_COLUMNS.length; // 1-based Excel column

  // Row 1: merged title. Consolidated mode names every branch explicitly.
  sheet.mergeCells(1, 1, 1, totalColumnIndex);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = `SHIFT RECAP - ${report.branchName} ${report.from} s/d ${report.to}`;
  titleCell.font = { bold: true, size: 12 };
  titleCell.alignment = { horizontal: 'center' };

  // Row 2: header. Tgl | Shift | Branch | Kasir | Cash | QRIS | Piutang | Nota |
  // Expenses | <per item: 7 sub columns> | <per service: Qty, Jumlah> | TOTAL.
  const header = sheet.getRow(2);
  header.values = [
    'Tgl',
    'Shift',
    'Branch',
    'Kasir',
    'Cash',
    'QRIS',
    'Piutang',
    'Nota',
    'Expenses',
    ...report.itemServices.flatMap((service) =>
      RECAP_ITEM_COLUMNS.map((sub) => `${service.name} ${sub}`)
    ),
    ...report.services.flatMap((service) =>
      RECAP_SERVICE_COLUMNS.map((sub) => `${service.name} ${sub}`)
    ),
    'TOTAL',
  ];
  for (let column = 1; column <= totalColumnIndex; column += 1) {
    const cell = header.getCell(column);
    cell.font = { bold: true };
    cell.fill = HEADER_FILL;
    cell.border = THIN_BORDER;
    cell.alignment = { horizontal: 'center' };
  }

  // Money column indexes (1-based): Cash, QRIS, Piutang, Expenses, every item
  // Jumlah, every service Jumlah, TOTAL.
  const moneyColumns = new Set<number>([5, 6, 7, 9]);
  report.itemServices.forEach((_service, index) => {
    moneyColumns.add(itemBlockStart + index * RECAP_ITEM_COLUMNS.length + 6); // 'Jumlah'
  });
  report.services.forEach((_service, index) => {
    moneyColumns.add(serviceBlockStart + index * RECAP_SERVICE_COLUMNS.length + 1); // 'Jumlah'
  });
  moneyColumns.add(totalColumnIndex);

  const applyFrame = (row: ExcelJS.Row): void => {
    for (let column = 1; column <= totalColumnIndex; column += 1) {
      const cell = row.getCell(column);
      cell.border = THIN_BORDER;
      if (moneyColumns.has(column)) cell.numFmt = '#,##0';
    }
  };

  const dataRowNumbers: number[] = [];
  // One SUBTOTAL line per (branch, date): the first group of a pair owns the
  // Expenses figure, so the grand total sums each branch-date exactly once.
  const expenseOwnerRowByBranchDate = new Map<string, number>();

  for (const group of report.groups) {
    for (const row of group.cashierRows) {
      const values: (string | number | null)[] = [
        row.date,
        row.shiftName,
        row.branchName,
        row.cashierName,
        Number(row.cash),
        Number(row.qris),
        Number(row.receivable),
        row.orderCount,
        // Expenses are branch+date scoped: they are reported once on the
        // SUBTOTAL line, never divided across the group's cashiers, so a
        // cashier row leaves this cell EMPTY.
        null,
      ];
      for (const service of report.itemServices) {
        const cell = row.items[service.id];
        values.push(
          cell?.stok ?? null,
          cell?.jual ?? 0,
          cell?.sisa ?? null,
          cell?.bb ?? 0,
          cell?.qris ?? 0,
          cell?.cash ?? 0,
          cell ? Number(cell.jumlah) : 0
        );
      }
      for (const service of report.services) {
        const cell = row.services[service.id];
        // A service the row's branch does not offer is blank, not a zero.
        values.push(cell ? cell.qty : null, cell ? Number(cell.jumlah) : null);
      }
      values.push(Number(row.total));

      const sheetRow = sheet.addRow(values);
      applyFrame(sheetRow);
      dataRowNumbers.push(sheetRow.number);
    }

    const subtotal = group.subtotal;
    const subtotalValues: (string | number | null)[] = [
      'SUBTOTAL',
      null,
      null,
      null,
      Number(subtotal.cash),
      Number(subtotal.qris),
      Number(subtotal.receivable),
      subtotal.orderCount,
      Number(subtotal.expenses),
    ];
    for (const service of report.itemServices) {
      const cell = subtotal.items[service.id];
      subtotalValues.push(
        cell?.stok ?? null,
        cell?.jual ?? 0,
        cell?.sisa ?? null,
        cell?.bb ?? 0,
        cell?.qris ?? 0,
        cell?.cash ?? 0,
        cell ? Number(cell.jumlah) : 0
      );
    }
    for (const service of report.services) {
      const cell = subtotal.services[service.id];
      subtotalValues.push(cell ? cell.qty : null, cell ? Number(cell.jumlah) : null);
    }
    subtotalValues.push(Number(subtotal.total));

    const subtotalRow = sheet.addRow(subtotalValues);
    applyFrame(subtotalRow);
    for (let column = 1; column <= totalColumnIndex; column += 1) {
      const cell = subtotalRow.getCell(column);
      cell.font = { bold: true };
      cell.fill = HEADER_FILL;
    }

    const ownerKey = `${group.branchId}|${group.date}`;
    if (!expenseOwnerRowByBranchDate.has(ownerKey)) {
      expenseOwnerRowByBranchDate.set(ownerKey, subtotalRow.number);
    }
  }

  // Grand JUMLAH row: SUM formulas over the CASHIER data rows (the SUBTOTAL
  // lines are skipped on purpose — summing a contiguous range would count them
  // twice). Expenses is the one column that sums SUBTOTAL cells instead, one
  // per branch-date, because it is a shift-level fact.
  if (dataRowNumbers.length > 0 || report.groups.length > 0) {
    const grandRow = sheet.getRow((sheet.lastRow?.number ?? 2) + 1);
    grandRow.getCell(1).value = 'JUMLAH';

    const columnLetter = (column: number): string =>
      sheet.getRow(2).getCell(column).address.replace(/\d+/, '');
    const sumOf = (column: number, rows: number[]): ExcelJS.CellFormulaValue | number =>
      rows.length === 0
        ? 0
        : { formula: `SUM(${rows.map((row) => `${columnLetter(column)}${row}`).join(',')})` };

    for (let column = 1; column <= totalColumnIndex; column += 1) {
      const cell = grandRow.getCell(column);
      if (column === 1) {
        cell.font = { bold: true };
      } else if (column === 9) {
        cell.value = sumOf(column, [...expenseOwnerRowByBranchDate.values()]);
        cell.numFmt = '#,##0';
        cell.font = { bold: true };
      } else if (column === 8) {
        cell.value = sumOf(column, dataRowNumbers);
        cell.font = { bold: true };
      } else if (moneyColumns.has(column)) {
        cell.value = sumOf(column, dataRowNumbers);
        cell.numFmt = '#,##0';
        cell.font = { bold: true };
      }
      cell.border = THIN_BORDER;
      cell.fill = HEADER_FILL;
    }
  }

  // Auto-fit-ish widths so the sheet is readable without opening Excel.
  sheet.columns.forEach((column) => {
    let width = 10;
    column.eachCell?.({ includeEmpty: false }, (cell) => {
      width = Math.max(width, String(cell.value ?? '').length + 2);
    });
    column.width = Math.min(width, 28);
  });
}

