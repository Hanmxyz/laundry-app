/**
 * Branch price override usecases (Android: HargaOutlet).
 *
 * The branch comes from the session, never from the payload. The override
 * must point at an EXISTING service — an override for a service id that is
 * not in the catalogue would silently never apply, which is the worst failure
 * mode: the branch believes it set a price and every nota still charges the
 * base one.
 */
import { NotFoundError, ValidationError } from '../../config/errors';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { BranchPriceListResult, BranchPriceView, ResolvedPriceView } from './entity';
import { BranchPriceRepository, UpsertBranchPriceInput } from './repository';
import { UpsertBranchPricePayload } from './validation';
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

    const input: UpsertBranchPriceInput = {
      branchId,
      serviceId: payload.serviceId,
      price: payload.price.toFixed(2),
      updatedBy: actorId,
    };

    return this.repository.upsert(input);
  }
}
