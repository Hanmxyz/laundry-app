/**
 * Wire shapes for the loyalty module (Wave 7, Android: nota gratis member).
 *
 * The loyalty programme is ONE global policy: one free nota per N qualified
 * orders per customer. Both counters are DERIVED, never stored:
 *
 *   qualified order = customerId set AND LUNAS (bb = 0) AND PICKED_UP AND
 *                     NOT free — a nota that was redeemed does not itself
 *                     earn the next free nota;
 *   consumed slot   = is_free AND status <> CANCELLED — an approved void
 *                     flips the order to CANCELLED, so the slot returns by
 *                     itself and no extra state is maintained.
 *
 * `loyalty_settings` is a GLOBAL singleton (id = 1, seeded by the migration's
 * apply script): the paper punch-card is a shop-wide policy, so a per-branch
 * threshold would be a number that describes nothing.
 */

export interface LoyaltySettingsView {
  /** The singleton row's id — always 1. */
  id: number;
  /** One free nota per N qualified orders (>= 1). */
  freeEvery: number;
  updatedAt: string;
  updatedBy: number | null;
}

/** The live counter for one customer, computed from the orders table. */
export interface LoyaltyCustomerStatus {
  customerId: number;
  /** Orders that earned a stamp: paid, picked up, not themselves free. */
  qualifiedCount: number;
  /** The global threshold (mirrored here so the client needs one call). */
  freeEvery: number;
  /**
   * Slots redeemable right now:
   * `max(0, floor(qualifiedCount / freeEvery) - consumedSlots)`.
   */
  freeSlotsAvailable: number;
}

/** How the repository computes the two counters. Prisma-free on purpose. */
export interface LoyaltyCounters {
  qualifiedCount: number;
  freeUsedCount: number;
}
