/**
 * PURE LOAD-reward decision — which line of a nota the free load lands on.
 *
 * NO DATABASE, NO HTTP: the caller (the order repository) has already resolved
 * the lines and read the policy inside its own transaction, so this file only
 * answers the one question the money depends on: WHICH line is discounted, and
 * by how much.
 *
 * The rules, in order (they are the owner's, not a guess):
 *
 *   1. only a line whose service `unit_type` is `LOAD` is a candidate — KG,
 *      ITEM, COIN, SASET and JERIGEN are never counted and never discounted;
 *   2. the MOST EXPENSIVE candidate wins, so a fixed nominal is used as fully
 *      as possible instead of being wasted on a cheap load. Tie-break: the
 *      higher unit price, then the earliest line (the array order the caller
 *      resolved, which is the order the nota prints);
 *   3. the cut is capped at what that line still owes AFTER its own catalogue
 *      promo — a line may never go negative, and the residue is FORFEITED. It
 *      is never carried to a sibling line: one reward, one line.
 *
 * The reward is a FIXED NOMINAL (`load_promo_settings.reward_amount`), never a
 * percentage. A 10.000 reward on a 7.000 load zeroes that load and gives no
 * change; a 10.000 reward on a 45.000 load cuts 10.000 and bills 35.000.
 */
import { compareMoney, subtractMoney } from '../shared/money';

/** The part of a resolved order line this decision needs. */
export interface LoadRewardCandidateLine {
  unitType: string;
  /** qty x unit price, BEFORE any discount. */
  grossSubtotal: string;
  /** The catalogue promo that won this line (never the LOAD reward). */
  promoDiscount: string;
  unitPrice: string;
}

/** Which line to cut, and how much to take off it. */
export interface LoadRewardPlan {
  /** Index into the caller's `lines` array. */
  index: number;
  /** The amount to take off that line: `rewardAmount`, capped at what it owes. */
  applied: string;
}

/**
 * Plan the reward, or return null when no line can take it.
 *
 * `rewardAmount` is a money string. A zero/negative reward is not a reward, so
 * it plans nothing — that also keeps a mis-seeded settings row from writing a
 * `discount_label` for a 0.00 cut, which would burn a reward for free.
 */
export function planLoadReward(
  lines: ReadonlyArray<LoadRewardCandidateLine>,
  rewardAmount: string
): LoadRewardPlan | null {
  if (compareMoney(rewardAmount, '0.00') <= 0) return null;

  let winner: { index: number; remaining: string } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.unitType !== 'LOAD') continue;

    const remaining = subtractMoney(line.grossSubtotal, line.promoDiscount);
    // A line already zeroed by a catalogue promo has nothing left to take.
    if (compareMoney(remaining, '0.00') <= 0) continue;

    if (winner === null) {
      winner = { index, remaining };
      continue;
    }

    // Strictly greater on purpose: on a tie the line seen FIRST wins, which is
    // both the earliest line and the stable answer.
    const byGross = compareMoney(line.grossSubtotal, lines[winner.index].grossSubtotal);
    if (byGross > 0) {
      winner = { index, remaining };
      continue;
    }
    if (byGross === 0) {
      const byUnitPrice = compareMoney(line.unitPrice, lines[winner.index].unitPrice);
      if (byUnitPrice > 0) winner = { index, remaining };
    }
  }

  if (winner === null) return null;

  // Capped at the line, never spread: whatever does not fit is forfeited.
  const applied = compareMoney(rewardAmount, winner.remaining) > 0 ? winner.remaining : rewardAmount;
  if (compareMoney(applied, '0.00') <= 0) return null;

  return { index: winner.index, applied };
}
