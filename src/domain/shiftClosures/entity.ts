/**
 * Shift closure wire shapes (Android: TutupKasir).
 *
 * A closure is the shift recap FROZEN at close time. Money is a string on the
 * wire; `snapshot` is the full rekap (incl. per-cashier) as stored. Closures
 * are immutable history — there is no update and no delete shape.
 */
import { ShiftRecap } from '../reports/entity';

export interface ShiftClosureView {
  id: number;
  branchId: number;
  businessDate: string;
  shiftTemplateId: number;
  shiftName: string | null;
  cash: string;
  qris: string;
  receivable: string;
  expenses: string;
  orderCount: number;
  physicalCash: string | null;
  /** physicalCash - cash; null when no physical count was supplied. */
  variance: string | null;
  /** When the drawer was counted (ISO); null = closed but not settled yet. */
  settledAt: string | null;
  /** Settled past the grace window; null = not settled yet (never "on time"). */
  late: boolean | null;
  /** Derived: the drawer has been counted, i.e. `settledAt != null`. */
  settled: boolean;
  /** Who counted the drawer; null while unsettled. */
  settledBy: number | null;
  settledByName: string | null;
  snapshot: ShiftRecap;
  closedBy: number | null;
  closedByName: string | null;
  closedAt: string;
}

export interface ShiftClosureListResult {
  items: ShiftClosureView[];
  total: number;
}
