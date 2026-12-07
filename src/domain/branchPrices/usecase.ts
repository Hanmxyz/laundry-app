/**
 * Branch price override usecases (Android: HargaOutlet).
 *
 * The branch comes from the session, never from the payload. The override
 * must point at an EXISTING service — an override for a service id that is
 * not in the catalogue would silently never apply, which is the worst failure
 * mode: the branch believes it set a price and every nota still charges the
 * base one.
 */
import { ForbiddenError, NotFoundError, ValidationError } from '../../config/errors';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { BranchPriceListResult, BranchPriceView, ResolvedPriceView } from './entity';
import { BranchPriceRepository, UpsertBranchPriceInput } from './repository';
import { BranchPriceStatusPayload, UpsertBranchPricePayload } from './validation';
import { ServiceRepository } from '../services/repository';

export class ListBranchPricesUsecase {
  constructor(private readonly repository: BranchPriceRepository) {}

  /**
   * The branch's overrides. A branch is REQUIRED: an override without a branch
   * is a number that describes nothing, so an ALL-scoped caller who has not
   * selected one gets a 400 — the same rule as a stock read.
   */
  async execute(scope: WriteScope): Promise<BranchPriceListResult> {
    const branchId = requireWriteBranchId(scope, 'reading a branch price list');
    return this.repository.listByBranch(branchId);
  }
}

export class ListResolvedPricesUsecase {
  constructor(private readonly repository: BranchPriceRepository) {}

  /**
   * `includeInactive` is passed through, never defaulted to true: the kasir
   * screen consumes this same list to sell, and offering a retired service is
   * a worse failure than an override the branch has to ask to see.
   */
  async execute(
    scope: WriteScope,
    options: { includeInactive?: boolean } = {}
  ): Promise<ResolvedPriceView[]> {
    const branchId = requireWriteBranchId(scope, 'reading the resolved price list');
    return this.repository.listResolved(branchId, options);
  }
}

export class UpsertBranchPriceUsecase {
  constructor(
    private readonly repository: BranchPriceRepository,
    private readonly services: ServiceRepository
  ) {}

  async execute(
    payload: UpsertBranchPricePayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<BranchPriceView> {
    const branchId = requireWriteBranchId(scope, 'setting a branch price');

    // The service must exist — and an INACTIVE service is refused too: an
    // override on a retired row can never fire, so the write is a no-op the
    // branch would mistake for a price change.
    const service = await this.services.findById(payload.serviceId);
    if (!service) {
      throw new NotFoundError('Service');
    }
    if (!service.isActive) {
      throw new ValidationError(
        `Service "${service.name}" is INACTIVE and cannot hold a branch price override.`
      );
    }

    // Phase 3C ownership, restated on the price path: a branch-owned service is
    // sellable only in its own branch, so an override on it from ANOTHER branch
    // would be a live number attached to a line that branch can never ring up.
    // Refused rather than silently written — the row would sit in the override
    // list forever, looking like a price this outlet chose.
    if (service.branchId !== null && service.branchId !== branchId) {
      throw new ForbiddenError(
        `Service "${service.name}" belongs to another branch and cannot be priced here. ` +
          'Only its owning branch can set an override on it.'
      );
    }

    const input: UpsertBranchPriceInput = {
      branchId,
      serviceId: payload.serviceId,
      price: payload.price.toFixed(2),
      updatedBy: actorId,
    };

    return this.repository.upsert(input);
  }
}

/**
 * Switch one service ON or OFF for the caller's branch only.
 *
 * This is the branch-level answer to a problem the global flag could not
 * solve: a service the catalogue still sells, which THIS outlet does not want
 * on its sell list. Retiring it globally would take it away from every other
 * branch, so the decision is stored per branch instead.
 *
 * Two refusals, both 400:
 *
 *   * the service must exist — an availability flag on an unknown id is a
 *     typo that would silently do nothing,
 *   * a CENTRALLY retired service cannot be switched on by a branch. The
 *     central office is the only one who may un-retire it; letting a branch
 *     flip its own flag would produce a row that says "active" while the
 *     catalogue says "retired", and the effective answer would still be no.
 *     Switching OFF is always allowed — including on an already retired
 *     service, which is a harmless no-op.
 */
export class SetBranchPriceStatusUsecase {
  constructor(
    private readonly repository: BranchPriceRepository,
    private readonly services: ServiceRepository
  ) {}

  async execute(
    serviceId: number,
    payload: BranchPriceStatusPayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<ResolvedPriceView> {
    const branchId = requireWriteBranchId(scope, 'changing service availability for a branch');

    const service = await this.services.findById(serviceId);
    if (!service) {
      throw new NotFoundError('Service');
    }

    if (payload.isActive && !service.isActive) {
      throw new ValidationError(
        `Service "${service.name}" is retired by the central office, so a branch cannot re-enable it. ` +
          'Ask the central office to reactivate the service first.'
      );
    }

    // Same ownership rule as the price write: a branch-owned service belongs to
    // exactly one branch, and toggling availability on another branch's private
    // row would write a flag that never has any effect — the service is not even
    // in that branch's resolved list.
    if (service.branchId !== null && service.branchId !== branchId) {
      throw new ForbiddenError(
        `Service "${service.name}" belongs to another branch and cannot be toggled here. ` +
          'Only its owning branch controls its availability.'
      );
    }

    await this.repository.setActive({
      branchId,
      serviceId,
      isActive: payload.isActive,
      basePrice: service.price,
      updatedBy: actorId,
    });

    // Read the row back instead of echoing the request: the effective flags are
    // the AND of two owners' decisions, and the client must render what the
    // server will actually enforce on the next nota.
    const resolved = await this.repository.resolvedOne(branchId, serviceId);
    if (!resolved) {
      throw new NotFoundError('Service');
    }
    return resolved;
  }
}
