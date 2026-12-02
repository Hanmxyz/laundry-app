/**
 * Persistence contract for the loyalty module (Wave 7).
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/loyaltyRepository.ts`, so a usecase never sees Prisma.
 *
 * Branch scope is enforced by the CALLER passing `branchId` where the
 * customer must live: a customer id from another branch simply finds no row
 * and the counts come back as zero (the HTTP layer turns that into a 404).
 *
 * `countersFor` also accepts a Prisma transaction client in the
 * implementation, because order create must compute the slot balance INSIDE
 * the same transaction that consumes it — a count checked outside the write
 * it protects is not a check. That is expressed as an optional `tx` handle on
 * the implementation method, not on this interface (the domain must not name
 * Prisma types); the order repository calls the concrete singleton.
 */
import { LoyaltyCounters, LoyaltySettingsView } from './entity';

export interface LoyaltyRepository {
  /** The singleton settings row (id = 1). Never null — the migration seeds it. */
  getSettings(): Promise<{ freeEvery: number }>;

  /** Full settings view (id, freeEvery, updatedAt, updatedBy). */
  getSettingsView(): Promise<LoyaltySettingsView>;

  /** Update the threshold. `updatedBy` records who moved the counter. */
  setFreeEvery(freeEvery: number, updatedBy: number | null): Promise<void>;

  /**
   * The two live counters for one customer in one branch:
   * qualified (paid + picked up + not free) and consumed (free, not
   * cancelled) orders.
   */
  countersFor(customerId: number, branchId: number): Promise<LoyaltyCounters>;
}
