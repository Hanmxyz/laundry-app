/**
 * ExcelJS builder for the per-TRANSACTION "Rekap" sheet.
 *
 * Kept out of `reportHandler.ts` on purpose: that file already carries the
 * stock item and shift recap sheets, and this one has its own layout rules
 * (merged category bands, one row per nota, a struck-through cancelled line).
 *
 * The sheet reproduces the owner's approved paper form cell for cell:
 *   row 1  merged "LOUNDRY <BRANCH UPPERCASE>"   bold 28, height 45
 *   row 2  merged KETERANGAN (A:E) + one merged band per category group and
 *          PEMBAYARAN over the money columns    bold 12, grey D9D9D9, height 28
 *   row 3  column headers                        bold 10, grey, height 32
 *   row 4+ one row per nota, thin border, columns >= 6 centred, money #,##0
 *   last   merged "JUMLAH" (A:<ncols-3>) + SUM formulas over QRIS / CASH / BB
 * Column widths: [6, 12, 9, 18, 22] then 16 for every service column.
 * Panes frozen at A4.
 */
import ExcelJS from 'exceljs';
import { TransactionReport } from '../../domain/reports/transactionReport';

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

const CENTER: Partial<ExcelJS.Alignment> = {
  horizontal: 'center',
  vertical: 'middle',
  wrapText: true,
};

/** Columns that are not part of a service band. */
const LEAD_HEADERS = ['No.', 'TANGGAL', 'SHIFT', 'STAFF', 'CUSTOMER'] as const;
/** Fixed garment-piece count column, right after the KETERANGAN block. */
const GARMENT_HEADER = 'POTONG';
const MONEY_HEADERS = ['QRIS', 'CASH', 'BB'] as const;
const LEAD_WIDTHS = [6, 12, 9, 18, 22] as const;
const SERVICE_WIDTH = 16;

/** One merged band of row 2: its label and how many columns it spans. */
interface Band {
  label: string;
  span: number;
}

function bandsOf(report: TransactionReport): Band[] {
  const labels = [
    ...report.columns.map((column) => column.groupLabel),
    ...(report.coinHeader ? ['SELF SERVICE'] : []),
    ...MONEY_HEADERS.map(() => 'PEMBAYARAN'),
  ];

  const bands: Band[] = [];
  for (const label of labels) {
    const last = bands[bands.length - 1];
    // Consecutive columns of the same group share ONE merged header, exactly
    // like the prototype's run-length grouping.
    if (last && last.label === label) last.span += 1;
    else bands.push({ label, span: 1 });
  }
  return bands;
}

/** Apply the grey header look + thin border to a cell. */
function styleHeaderCell(cell: ExcelJS.Cell): void {
  cell.font = { bold: true, size: 12 };
  cell.alignment = CENTER;
  cell.fill = HEADER_FILL;
  cell.border = THIN_BORDER;
}

/**
 * Add the "Rekap" sheet to `workbook` as the FIRST sheet of the export.
 * The caller owns the workbook so the sheet order is explicit.
 */
export function addRekapSheet(workbook: ExcelJS.Workbook, report: TransactionReport): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet('Rekap', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 3 }],
  });

  const headers: string[] = [
    ...LEAD_HEADERS,
    GARMENT_HEADER,
    ...report.columns.map((column) => column.header),
    ...(report.coinHeader ? [report.coinHeader] : []),
    ...MONEY_HEADERS,
  ];
  const columnCount = headers.length;
  const firstMoneyColumn = columnCount - MONEY_HEADERS.length + 1; // 1-based

  // Row 1 — title, merged across the whole table.
  sheet.mergeCells(1, 1, 1, columnCount);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = `LOUNDRY ${report.branchName.toUpperCase()}`;
  titleCell.font = { bold: true, size: 28 };
  titleCell.alignment = CENTER;
  sheet.getRow(1).height = 45;

  // Row 2 — KETERANGAN over the lead columns (the garment count included), then
  // one band per group.
  const keteranganSpan = LEAD_HEADERS.length + 1;
  sheet.mergeCells(2, 1, 2, keteranganSpan);
  sheet.getCell(2, 1).value = 'KETERANGAN';
  for (let column = 1; column <= keteranganSpan; column += 1) {
    styleHeaderCell(sheet.getCell(2, column));
  }

  let bandColumn = keteranganSpan + 1;
  for (const band of bandsOf(report)) {
    // A one-column band stays unmerged: ExcelJS treats a 1x1 merge as a
    // master/slave pair and then refuses the value assignment.
    if (band.span > 1) sheet.mergeCells(2, bandColumn, 2, bandColumn + band.span - 1);
    sheet.getCell(2, bandColumn).value = band.label;
    for (let offset = 0; offset < band.span; offset += 1) {
      styleHeaderCell(sheet.getCell(2, bandColumn + offset));
    }
    bandColumn += band.span;
  }
  sheet.getRow(2).height = 28;

  // Row 3 — the column headers.
  const headerRow = sheet.getRow(3);
  headers.forEach((header, index) => {
    const cell = headerRow.getCell(index + 1);
    cell.value = header;
    cell.font = { bold: true, size: 10 };
    cell.alignment = CENTER;
    cell.fill = HEADER_FILL;
    cell.border = THIN_BORDER;
  });
  sheet.getRow(3).height = 32;

  // Column widths: the five lead columns are fixed, POTONG is narrow, every
  // service column 16.
  LEAD_WIDTHS.forEach((width, index) => {
    sheet.getColumn(index + 1).width = width;
  });
  sheet.getColumn(LEAD_HEADERS.length + 1).width = 9;
  for (let column = LEAD_HEADERS.length + 2; column <= columnCount; column += 1) {
    sheet.getColumn(column).width = SERVICE_WIDTH;
  }

  // Data rows — ONE row per nota, in (business_date, daily_seq) order.
  const firstDataRow = 4;
  for (const row of report.rows) {
    const values: (string | number)[] = [
      row.number,
      row.date,
      row.shiftName,
      row.staff,
      row.customer,
      row.garmentCount,
      ...report.columns.map((column) => row.quantities[column.id] ?? 0),
      ...(report.coinHeader ? [row.coins] : []),
      Number(row.qris),
      Number(row.cash),
      Number(row.bb),
    ];

    const sheetRow = sheet.addRow(values);
    for (let column = 1; column <= columnCount; column += 1) {
      const cell = sheetRow.getCell(column);
      cell.border = THIN_BORDER;
      if (column >= LEAD_HEADERS.length + 1) cell.alignment = { horizontal: 'center' };
      if (column >= firstMoneyColumn) cell.numFmt = '#,##0';
      if (row.status === 'CANCELLED') {
        // Still listed, struck through: the void is part of the day's story.
        cell.font = { strike: true, color: { argb: 'FF808080' }, size: 10 };
      }
    }
  }

  // JUMLAH — one merged label plus SUM formulas over the data rows only.
  // The merge stops BEFORE the garment column: POTONG sits outside the label
  // band (inside the KETERANGAN block) and carries its own SUM, so merging
  // over it made the JUMLAH cell master swallow the formula — the test then
  // read the slave's value as a formula object instead of the label.
  const totalRowNumber = firstDataRow + report.rows.length;
  sheet.mergeCells(totalRowNumber, 1, totalRowNumber, LEAD_HEADERS.length);
  const totalCell = sheet.getCell(totalRowNumber, 1);
  totalCell.value = 'JUMLAH';
  totalCell.font = { bold: true, size: 12 };
  totalCell.alignment = CENTER;

  const lastDataRow = firstDataRow + report.rows.length - 1;
  // POTONG sums the garment pieces exactly like the money columns — a plain
  // integer SUM over the data rows.
  const garmentColumn = LEAD_HEADERS.length + 1;
  {
    const cell = sheet.getCell(totalRowNumber, garmentColumn);
    if (report.rows.length === 0) {
      cell.value = 0;
    } else {
      const letter = sheet.getColumn(garmentColumn).letter;
      cell.value = { formula: `SUM(${letter}${firstDataRow}:${letter}${lastDataRow})` };
    }
    cell.font = { bold: true, size: 11 };
    cell.alignment = CENTER;
  }
  const totals = [report.totals.qris, report.totals.cash, report.totals.bb];
  for (let index = 0; index < MONEY_HEADERS.length; index += 1) {
    const column = firstMoneyColumn + index;
    const cell = sheet.getCell(totalRowNumber, column);
    if (report.rows.length === 0) {
      cell.value = 0;
    } else {
      const letter = sheet.getColumn(column).letter;
      cell.value = { formula: `SUM(${letter}${firstDataRow}:${letter}${lastDataRow})` };
    }
    cell.font = { bold: true, size: 11 };
    cell.numFmt = '#,##0';
    cell.alignment = CENTER;
  }

  for (let column = 1; column <= columnCount; column += 1) {
    const cell = sheet.getCell(totalRowNumber, column);
    cell.border = THIN_BORDER;
    cell.fill = HEADER_FILL;
  }
  sheet.getRow(totalRowNumber).height = 26;

  return sheet;
}
