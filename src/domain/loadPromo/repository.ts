/**
 * Persistence contract for the LOAD promo module (Wave 13).
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/loadPromoRepository.ts`, so a usecase never sees Prisma.
 *
 * Branch scope is enforced by the CALLER passing `branchId`: the counters are
 * per-branch by construction (a customer id from another branch simply finds no
 * load lines and the counts come back as zero, which the HTTP layer turns into a
 * 404 because the customer is not in the caller's branch at all).
 *
 * `countersFor` also accepts a Prisma transaction client in the IMPLEMENTATION,
 * because Phase 2 must compute the reward balance INSIDE the same transaction
 * that spends it — a count checked outside the write it protects is not a check.
 * That is expressed as an optional `tx` handle on the implementation method, not
 * on this interface (the domain must not name Prisma types); the order
 * repository calls the concrete singleton, exactly like `loyaltyCounters`.
 */
import { LoadPromoCounters, LoadPromoSettingsView } from './entity';

export interface LoadPromoRepository {
  /** The singleton settings row (id = 1). Never null — the migration seeds it. */
  getSettings(): Promise<{
    isActive: boolean;
    paidLoadsBefore: number;
    rewardAmount: string;
  }>;

  /** Full settings view (id, isActive, paidLoadsBefore, rewardAmount, audit). */
  getSettingsView(): Promise<LoadPromoSettingsView>;

  /** Patch the policy. `updatedBy` records who moved the threshold. */
  updateSettings(
    payload: {
      isActive?: boolean;
      paidLoadsBefore?: number;
      rewardAmount?: string;
    },
    updatedBy: number | null
  ): Promise<void>;

  /**
   * The two live counters for one customer in one branch: whole LOAD units
   * bought (cancelled notas excluded) and rewards already spent.
   */
  countersFor(customerId: number, branchId: number): Promise<LoadPromoCounters>;
}
