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
  /** The branch whose notas this cashier row sums (set in consolidated mode). */
  branchId: number | null;
  branchName: string | null;
  cash: string;
  qris: string;
  orderCount: number;
}

export interface ShiftRecap {
  date: string;
  shift: ShiftInfo;
  /**
   * null = CONSOLIDATED recap across every active branch (an ALL-scoped
   * caller that selected no branch). Set to the branch id otherwise.
   */
  branchId: number | null;
  /** null for the consolidated recap; the branch name otherwise. */
  branchName: string | null;
  cash: string;
  qris: string;
  /** Piutang: sum of orders.bb_amount of the in-scope, non-voided orders. */
  receivable: string;
  /** Money out: ACTIVE expenses of the branch on that date (no shift link). */
  expenses: string;
  orderCount: number;
  perCashier: CashierRecap[];
}
