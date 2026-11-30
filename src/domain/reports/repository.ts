/**
 * Persistence contract for the shift recap computation.
 *
 * The recap reads across orders/payments/expenses/users/shift_templates, so
 * the contract is one wide method rather than per-entity reads — the Prisma
 * implementation resolves it with a handful of grouped aggregates.
 */
import { ShiftRecap } from './entity';

export interface ShiftRecapRepository {
  /**
   * Compute the recap for one branch + business date + shift template.
   * Returns null when the shift template does not exist IN THAT BRANCH (404).
   *
   * Excludes orders voided via an approved void (orders.voided_at NOT NULL)
   * and their payments; excludes INACTIVE expenses.
   */
  computeShiftRecap(branchId: number, date: string, shiftTemplateId: number): Promise<ShiftRecap | null>;
}
