/**
 * Loyalty usecases (Wave 7, Android: nota gratis member).
 *
 * The arithmetic rule lives HERE, not in the repository or the handler, so the
 * HTTP counter and the order-create slot check can never disagree:
 *
 *   freeSlots = max(0, floor(qualifiedCount / freeEvery) - freeUsedCount)
 *
 * `superAdminOnly` for the threshold update lives on the ROUTER (same pattern
 * as the promo write side); what lives here is the domain rule that a
 * threshold below 1 is refused before any write happens.
 */
import { ValidationError } from '../../config/errors';
import {
  LoyaltyCustomerStatus,
  LoyaltySettingsView,
} from './entity';
import { LoyaltyRepository } from './repository';
import { SetFreeEveryPayload } from './validation';

/** Shared by every reader so the slot arithmetic has exactly one home. */
export function freeSlotsOf(qualifiedCount: number, freeEvery: number, freeUsedCount: number): number {
  if (freeEvery < 1) return 0;
  return Math.max(0, Math.floor(qualifiedCount / freeEvery) - freeUsedCount);
}

export class GetLoyaltySettingsUsecase {
  constructor(private readonly repo: LoyaltyRepository) {}

  async execute(): Promise<LoyaltySettingsView> {
    return this.repo.getSettingsView();
  }
}

export class SetFreeEveryUsecase {
  constructor(private readonly repo: LoyaltyRepository) {}

  /**
   * superAdminOnly is enforced by the router ON TOP of the permission guard;
   * this usecase only refuses a nonsense threshold. `actorId` is stamped on
   * the row so "who changed the punch card" is answerable.
   */
  async execute(payload: SetFreeEveryPayload, actorId: number | null): Promise<LoyaltySettingsView> {
    if (!Number.isInteger(payload.freeEvery) || payload.freeEvery < 1) {
      throw new ValidationError('freeEvery must be an integer >= 1.');
    }
    await this.repo.setFreeEvery(payload.freeEvery, actorId);
    return this.repo.getSettingsView();
  }
}

export class CustomerLoyaltyStatusUsecase {
  constructor(private readonly repo: LoyaltyRepository) {}

  /**
   * The live counter for one customer. `branchId` is the caller's scope — a
   * customer id outside it simply has no qualified orders here, which the
   * handler surfaces as a 404 (never a 403 that confirms the id exists).
   */
  async execute(customerId: number, branchId: number): Promise<LoyaltyCustomerStatus> {
    const { freeEvery } = await this.repo.getSettings();
    const { qualifiedCount, freeUsedCount } = await this.repo.countersFor(customerId, branchId);
    return {
      customerId,
      qualifiedCount,
      freeEvery,
      freeSlotsAvailable: freeSlotsOf(qualifiedCount, freeEvery, freeUsedCount),
    };
  }
}
