/**
 * LOAD promo usecases (Wave 13, Android: promo load gratis).
 *
 * The arithmetic lives HERE, not in the repository or the handler, so the HTTP
 * counter and (Phase 2) the order-create reward check can never disagree.
 *
 * THE COUNTER RULE, with B = paid_loads_before:
 *
 *   rewardsEarned    = totalLoads >= B ? floor((totalLoads - B) / (B + 1)) + 1 : 0
 *   rewardsAvailable = max(0, rewardsEarned - rewardsUsed)
 *
 * WHY `+ 1`: the first reward is earned by REACHING the threshold (B paid loads
 * unlock load number B+1). After that, each further B+1 loads unlock one more.
 * With B = 5 that is "five paid, the sixth free", then "eleven paid, the twelfth
 * free", and so on. Nothing about 5 or 6 is hardcoded — B is operator-owned, so
 * B = 9 gives every tenth load and B = 0 gives every load.
 *
 * Verification table for B = 5 (counting loads 1..18):
 *
 *   totalLoads  5 -> earned 1, used 0 -> available 1   (load 6 is free)
 *   totalLoads  6 -> earned 1, used 1 -> available 0
 *   totalLoads 11 -> earned 2, used 1 -> available 1   (load 12 is free)
 *   totalLoads 12 -> earned 2, used 2 -> available 0
 *   totalLoads 17 -> earned 3, used 2 -> available 1   (load 18 is free)
 *   totalLoads 18 -> earned 3, used 3 -> available 0
 *
 * `superAdminOnly` for the settings update lives on the ROUTER (same pattern as
 * loyalty and the promo write side); what lives here is the domain rule that a
 * negative threshold or a negative reward is refused before any write happens.
 */
import { ValidationError } from '../../config/errors';
import { compareMoney } from '../shared/money';
import { CustomerLoadPromoStatus, LoadPromoSettingsView } from './entity';
import { LoadPromoRepository } from './repository';
import { UpdateLoadPromoSettingsPayload } from './validation';

/**
 * Rewards the customer has qualified for over their lifetime, given the loads
 * they have bought. Shared by every reader so the arithmetic has exactly one
 * home.
 */
export function rewardsEarnedOf(totalLoads: number, paidLoadsBefore: number): number {
  const threshold = Math.trunc(paidLoadsBefore);
  const loads = Math.trunc(totalLoads);
  // A negative threshold is nonsense, and a negative load count cannot happen
  // (the sum of a non-negative column); both degrade to "nothing earned" rather
  // than throwing, so a corrupt row never takes down a read.
  if (threshold < 0 || loads < 0) return 0;
  if (loads < threshold) return 0;
  return Math.floor((loads - threshold) / (threshold + 1)) + 1;
}

/** Rewards redeemable right now: earned minus spent, never below zero. */
export function rewardsAvailableOf(
  totalLoads: number,
  rewardsUsed: number,
  paidLoadsBefore: number
): number {
  const earned = rewardsEarnedOf(totalLoads, paidLoadsBefore);
  const used = Math.max(0, Math.trunc(rewardsUsed));
  return Math.max(0, earned - used);
}

export class GetLoadPromoSettingsUsecase {
  constructor(private readonly repo: LoadPromoRepository) {}

  async execute(): Promise<LoadPromoSettingsView> {
    return this.repo.getSettingsView();
  }
}

export class UpdateLoadPromoSettingsUsecase {
  constructor(private readonly repo: LoadPromoRepository) {}

  /**
   * superAdminOnly is enforced by the router ON TOP of the permission guard;
   * this usecase only refuses a nonsense policy. `actorId` is stamped on the row
   * so "who turned the promo on" is answerable.
   */
  async execute(
    payload: UpdateLoadPromoSettingsPayload,
    actorId: number | null
  ): Promise<LoadPromoSettingsView> {
    if (payload.paidLoadsBefore !== undefined) {
      if (!Number.isInteger(payload.paidLoadsBefore) || payload.paidLoadsBefore < 0) {
        throw new ValidationError('paidLoadsBefore must be an integer >= 0.');
      }
    }
    if (payload.rewardAmount !== undefined) {
      if (compareMoney(payload.rewardAmount, '0.00') < 0) {
        throw new ValidationError('rewardAmount must be >= 0.');
      }
    }
    await this.repo.updateSettings(
      {
        isActive: payload.isActive,
        paidLoadsBefore: payload.paidLoadsBefore,
        rewardAmount: payload.rewardAmount,
      },
      actorId
    );
    return this.repo.getSettingsView();
  }
}

export class CustomerLoadPromoStatusUsecase {
  constructor(private readonly repo: LoadPromoRepository) {}

  /**
   * The live status for one customer.
   *
   * `isMember` is passed in by the handler, which already had to read the
   * customer row to prove it lives in the caller's branch (a customer outside
   * the branch is a 404 there, never a 403 that confirms the id exists).
   *
   * A NON-member gets zeroed counters and no query: the promo never accrues for
   * someone who is not enrolled, so there is nothing to count. `isActive` is
   * still mirrored so the client can hide the block entirely.
   */
  async execute(
    customerId: number,
    branchId: number,
    isMember: boolean
  ): Promise<CustomerLoadPromoStatus> {
    const settings = await this.repo.getSettings();

    if (!isMember) {
      return {
        customerId,
        isMember: false,
        totalLoads: 0,
        rewardsEarned: 0,
        rewardsUsed: 0,
        rewardsAvailable: 0,
        paidLoadsBefore: settings.paidLoadsBefore,
        rewardAmount: settings.rewardAmount,
        isActive: settings.isActive,
      };
    }

    const { totalLoads, rewardsUsed } = await this.repo.countersFor(customerId, branchId);
    return {
      customerId,
      isMember: true,
      totalLoads,
      rewardsEarned: rewardsEarnedOf(totalLoads, settings.paidLoadsBefore),
      rewardsUsed,
      rewardsAvailable: rewardsAvailableOf(totalLoads, rewardsUsed, settings.paidLoadsBefore),
      paidLoadsBefore: settings.paidLoadsBefore,
      rewardAmount: settings.rewardAmount,
      isActive: settings.isActive,
    };
  }
}
