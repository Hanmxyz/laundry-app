/**
 * Shift recap wire shapes (Android: RekapShift).
 *
 * The recap is COMPUTED from raw orders/payments/expenses — nothing is stored
 * until the shift is closed (see shiftClosures). Money is a STRING on the
 * wire, always: a DECIMAL round-trip through a JS float is how 25000 becomes
 * 24999.999999999996.
 */

export interface ShiftInfo {
  id: number;
  name: string;
  /** `HH:MM` Jakarta wall clock. */
  startTime: string;
  endTime: string;
}

export interface CashierRecap {
  userId: number;
  name: string;
  cash: string;
  qris: string;
  orderCount: number;
}

export interface ShiftRecap {
  date: string;
  shift: ShiftInfo;
  cash: string;
  qris: string;
  /** Piutang: sum of orders.bb_amount of the in-scope, non-voided orders. */
  receivable: string;
  /** Money out: ACTIVE expenses of the branch on that date (no shift link). */
  expenses: string;
  orderCount: number;
  perCashier: CashierRecap[];
}
