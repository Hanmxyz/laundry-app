/**
 * Expense wire shapes (Android: Pengeluaran).
 *
 * Money OUT of the branch. The category is free text as the app types it
 * (LISTRIK/AIR/GAS/GAJI/LAINNYA) — no lookup table. Soft delete is
 * status = INACTIVE; there is no DELETE route and no PUT.
 *
 * Two KINDS share this resource:
 *
 *   - OPERATIONAL — money out, stock untouched. `items` is an empty array.
 *   - RESTOCK     — money out AND the branch's shelf counter rises, one
 *                   `items[]` row per purchased service.
 *
 * MONEY IS A STRING ON THE WIRE, ALWAYS — same rule as orders: a DECIMAL
 * round-trip through a JS float is how 25000 becomes 24999.999999999996.
 */

export type ExpenseStatus = 'ACTIVE' | 'INACTIVE';

export type ExpenseKind = 'OPERATIONAL' | 'RESTOCK';

/** One purchased line of a RESTOCK expense. `subtotal` is computed, never stored. */
export interface ExpenseItemView {
  serviceId: number;
  code: string;
  name: string;
  unitType: string;
  quantity: number;
  /** 2-decimal string. */
  unitCost: string;
  /** `quantity x unitCost`, 2-decimal string. */
  subtotal: string;
}

export interface ExpenseView {
  id: number;
  branchId: number;
  kind: ExpenseKind;
  category: string;
  amount: string;
  note: string | null;
  recordedBy: number | null;
  recordedAt: string;
  status: ExpenseStatus;
  /** Always an array — empty for OPERATIONAL, never null. */
  items: ExpenseItemView[];
}

export interface ExpenseListResult {
  items: ExpenseView[];
  total: number;
}
