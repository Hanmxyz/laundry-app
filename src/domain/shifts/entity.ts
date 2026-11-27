/**
 * Types for cashier shifts (Phase 5).
 *
 * The handwritten sheet is written one shift at a time and, per accessory,
 * records three numbers: `Stok` (what the shelf held), `Jual` (what was sold) and
 * `Sisa` (what is left). Those three columns are NOT independent — `Sisa` is just
 * `Stok - Jual` — which is why the server derives rather than accepts them:
 *
 *   openingQty  snapshot of branch_stocks.quantity taken at OPEN  (`Stok`)
 *   expected    the live shelf at CLOSE                          (`Sisa`)
 *   soldQty     openingQty - expected                            (`Jual`)
 *   closingQty  what the operator counted                        (the hand count)
 *   difference  closingQty - expected                            (selisih)
 *
 * A client may only ever supply `closingQty`. Everything else is computed, so the
 * chain `shift N closing -> shift N+1 opening` cannot be forged.
 */

export const SHIFT_SORT_FIELDS = ['id', 'shiftNo', 'businessDate', 'openedAt'] as const;

export type ShiftStatusValue = 'OPEN' | 'CLOSED';

export interface ShiftLineView {
  id: number;
  productId: number;
  productCode: string;
  productName: string;
  unit: string;
  /** `Stok` — the shelf when the shift opened. Server-derived, never client input. */
  openingQty: number;
  /** `Jual` — derived at close. NULL while the shift is open. */
  soldQty: number | null;
  /** What the operator counted. NULL until a count is entered. */
  closingQty: number | null;
  /** `selisih` — computed at close. Non-zero means stock or the count is wrong. */
  difference: number | null;
}

export interface ShiftView {
  id: number;
  branchId: number;
  shiftNo: number;
  /** `YYYY-MM-DD` — the business date, in Jakarta time. */
  businessDate: string;
  status: ShiftStatusValue;
  /** Money is DECIMAL, so it serialises as a STRING. */
  openingCash: string;
  closingCash: string | null;
  cashExpected: string | null;
  cashVariance: string | null;
  openingNote: string | null;
  closingNote: string | null;
  openedById: number | null;
  closedById: number | null;
  openedAt: string;
  closedAt: string | null;
  /** Present on the detail endpoint; omitted from lists. */
  lines?: ShiftLineView[];
}

export interface ShiftListResult {
  items: ShiftView[];
  total: number;
}

/** One product whose counted quantity disagreed with the shelf. */
export interface StockAdjustment {
  productId: number;
  productCode: string;
  before: number;
  counted: number;
  difference: number;
}

export interface CloseShiftResult {
  shift: ShiftView;
  /**
   * Lines the operator never counted. They were finalised at the live shelf with
   * a zero difference — reported explicitly so "I forgot to count" is visible
   * instead of silently looking like a perfect match.
   */
  assumedUnchanged: number;
  adjustments: StockAdjustment[];
}
