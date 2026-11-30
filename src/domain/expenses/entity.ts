/**
 * Expense wire shapes (Android: Pengeluaran).
 *
 * Money OUT of the branch. The category is free text as the app types it
 * (LISTRIK/AIR/GAS/GAJI/LAINNYA) — no lookup table. Soft delete is
 * status = INACTIVE; there is no DELETE route and no PUT.
 *
 * MONEY IS A STRING ON THE WIRE, ALWAYS — same rule as orders: a DECIMAL
 * round-trip through a JS float is how 25000 becomes 24999.999999999996.
 */

export type ExpenseStatus = 'ACTIVE' | 'INACTIVE';

export interface ExpenseView {
  id: number;
  branchId: number;
  category: string;
  amount: string;
  note: string | null;
  recordedBy: number | null;
  recordedAt: string;
  status: ExpenseStatus;
}

export interface ExpenseListResult {
  items: ExpenseView[];
  total: number;
}
