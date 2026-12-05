/**
 * HTTP layer for /api/reports (Android: RekapShift, Laporan Stok Barang).
 */
import { Request, Response, NextFunction } from 'express';
import ExcelJS from 'exceljs';
import { shiftRecapRepository } from '../../data/db/shiftRecapRepository';
import { stockItemReportRepository } from '../../data/db/stockItemReportRepository';
import { GetShiftRecapUsecase } from '../../domain/reports/usecase';
import { GetStockItemReportUsecase } from '../../domain/reports/stockItemReport';
import { StockItemReport } from '../../domain/reports/stockItemReport';
import { toWriteScope, WriteScope } from '../../domain/shared/tenant';
import { UnauthorizedError } from '../../config/errors';
import { successResponse } from '../../utils/response';

const recapUsecase = new GetShiftRecapUsecase(shiftRecapRepository);
const stockItemUsecase = new GetStockItemReportUsecase(stockItemReportRepository);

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

