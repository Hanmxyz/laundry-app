/**
 * Usecases for the manual per-branch stock counter.
 *
 * Three rules live here, and none of them belong in the HTTP layer:
 *
 *  1. A stock matrix without a branch is MEANINGLESS. Quantities differ per
 *     branch, so an ALL-scoped caller that has not selected one gets a 400, not
 *     a consolidated number that would be the sum of things that are not the
 *     same thing.
 *  2. A service id from the URL must name a real, ACTIVE, stock-tracked
 *     service. A retired service cannot be counted, and a service that does not
 *     track stock has no shelf to count.
 *  3. Re-submitting the quantity already on file is a SUCCESS with
 *     `changed: false`, and writes no movement row. It is not an error (the
 *     operator did nothing wrong) and not a zero-delta ledger row (which would
 *     claim the shelf moved when it did not).
 */
import { NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { BranchStockView, SetStockResult, StockMovementListResult } from './entity';
import { BranchStockRepository } from './repository';
import { SetBranchStockPayload } from './validation';

/**
 * Resolve the branch a stock read applies to.
 *
 * Shared by both read usecases because the failure is the same one: a stock
 * matrix without a branch is meaningless. It is a 400 (an incomplete request),
 * not a 404 — nothing is missing from the database, the caller simply has not
 * said which shelf to read.
 */
function requireReadBranchId(scope: Record<string, unknown>): number {
  const branchId = scope.branchId;

  if (typeof branchId === 'number' && Number.isInteger(branchId) && branchId > 0) {
    return branchId;
  }

  throw new ValidationError(
    'Select a branch before reading stock: send the X-Branch-Id header (or ?branchId=) with a valid branch id. ' +
      'Stock levels differ per branch, so there is no consolidated number to show.'
  );
}

/**
 * Read the matrix for one branch.
 *
 * `baseWhere.branchId` is the SESSION-derived selector. A BRANCH-scoped caller
 * always has one; an ALL-scoped caller must have selected a branch with
 * `X-Branch-Id`. When it is absent the request is incomplete → 400.
 */
export class ListBranchStocksUsecase {
  constructor(private readonly repository: BranchStockRepository) {}

  async execute(scope: Record<string, unknown>): Promise<BranchStockView[]> {
    const branchId = requireReadBranchId(scope);
    return this.repository.listMatrix(branchId);
  }
}

/** Record a manual count for one stock-tracked service in one branch. */
export class SetBranchStockUsecase {
  constructor(private readonly repository: BranchStockRepository) {}

  async execute(
    serviceId: number,
    payload: SetBranchStockPayload,
    scope: WriteScope,
    createdById?: number | null
  ): Promise<SetStockResult> {
    // The branch comes from the session — never from the payload or the URL.
    const branchId = requireWriteBranchId(scope, 'recording a stock count');

    const service = await this.repository.findStockTrackedService(serviceId);
    if (!service || !service.isActive) {
      throw new NotFoundError('Service');
    }

    const result = await this.repository.setQuantity({
      branchId,
      serviceId,
      quantity: payload.quantity,
      note: payload.note,
      createdById: createdById ?? null,
    });

    return result;
  }
}

/** Read the append-only movement history for the caller's scope. */
export class ListStockMovementsUsecase {
  constructor(private readonly repository: BranchStockRepository) {}

  async execute(
    params: PaginationParams,
    scope: Record<string, unknown>,
    serviceId?: number
  ): Promise<StockMovementListResult> {
    requireReadBranchId(scope);
    return this.repository.listMovements(params, scope, serviceId);
  }
}
