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
   * Compute the recap for one branch + business date + shift template, or —
   * when `branchId` is null — the CONSOLIDATED recap across every active
   * branch for that date + template. Returns null when the shift template
   * does not exist (404).
   *
   * Consolidated note: shift templates are PER BRANCH, and the
   * `shiftTemplateId` still identifies exactly one template which belongs to
   * exactly one branch — so the template lookup keeps its per-branch shape
   * (the template row itself carries the branch), while the
   * orders/payments/expenses aggregates simply drop the branch constraint and
   * sum across every active branch.
   *
   * Excludes orders voided via an approved void (orders.voided_at NOT NULL)
   * and their payments; excludes INACTIVE expenses.
   */
  computeShiftRecap(branchId: number | null, date: string, shiftTemplateId: number): Promise<ShiftRecap | null>;
}
