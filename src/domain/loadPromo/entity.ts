/**
 * Wire shapes for the LOAD promo module (Wave 13, Android: promo load gratis).
 *
 * The promo is ONE global policy: every `paidLoadsBefore` PAID loads, the next
 * load is free — up to a FIXED NOMINAL reward. Both counters are DERIVED from
 * the ledger, never stored:
 *
 *   totalLoads   = SUM(order_items.qty) over the customer's LOAD lines in this
 *                  branch, on notas whose status is not CANCELLED;
 *   rewardsUsed  = COUNT of order_items rows carrying discount_amount > 0 on
 *                  those same notas (at most one reward per nota by rule, so
 *                  counting rows equals counting notas).
 *
 * WHY DERIVED MATTERS: a voided nota drops out of `totalLoads` AND out of
 * `rewardsUsed` in the same query, so an approved void returns the reward by
 * itself — exactly the property `loyalty_settings` relies on. There is no
 * "give the reward back" path to forget to call.
 *
 * MEMBERS ONLY: a walk-in (customer_id NULL) and a non-member never accrue and
 * never receive a reward. The membership flag lives on `customers.is_member` and
 * is mirrored in `CustomerLoadPromoStatus` so the cashier screen needs one call.
 *
 * `load_promo_settings` is a GLOBAL singleton (id = 1, seeded by the migration):
 * the promo is a shop-wide policy, so a per-branch threshold would be a number
 * that describes nothing.
 */

/** The singleton settings row as the API returns it. */
export interface LoadPromoSettingsView {
  /** The singleton row's id — always 1. */
  id: number;
  /** FALSE = the promo does nothing anywhere; the client hides the feature. */
  isActive: boolean;
  /**
   * Paid loads a member must complete before the next one is free. 5 means the
   * sixth load is free; 9 means the tenth is free. Operator-owned, never
   * hardcoded in the code.
   */
  paidLoadsBefore: number;
  /** The fixed nominal reward, as a 2-decimal money string. */
  rewardAmount: string;
  updatedAt: string;
  updatedBy: number | null;
}

/** The two live counters for one customer, computed from the ledger. */
export interface LoadPromoCounters {
  /** Whole loads bought by this customer in this branch (cancelled notas excluded). */
  totalLoads: number;
  /** Rewards already spent: order_items rows with discount_amount > 0. */
  rewardsUsed: number;
}

/** Everything the cashier screen needs to decide whether a load is free. */
export interface CustomerLoadPromoStatus {
  customerId: number;
  /** FALSE for a walk-in-style customer row that is not enrolled in the promo. */
  isMember: boolean;
  totalLoads: number;
  /** How many rewards the customer has qualified for over their lifetime. */
  rewardsEarned: number;
  rewardsUsed: number;
  /** `max(0, rewardsEarned - rewardsUsed)` — the rewards redeemable right now. */
  rewardsAvailable: number;
  /** The global threshold, mirrored here so the client needs one call. */
  paidLoadsBefore: number;
  /** The global reward, mirrored here as a 2-decimal money string. */
  rewardAmount: string;
  /** Mirrored so the client can hide the whole block when the promo is off. */
  isActive: boolean;
}
