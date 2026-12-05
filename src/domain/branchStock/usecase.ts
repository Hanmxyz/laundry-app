/**
 * Usecases for the manual per-branch stock counter.
 *
 * Three rules live here, and none of them belong in the HTTP layer:
 *
 *  1. A WRITE without a branch is refused (requireWriteBranchId). READS may
 *     consolidate: an ALL-scoped caller that selected no branch gets rows
 *     from every branch, each tagged with its own branchId — quantities are
 *     never summed across branches, they are listed side by side.
 *  2. A service id from the URL must name a real, ACTIVE, stock-tracked
 *     service. A retired service cannot be counted, and a service that does
 *     not track stock has no shelf to count.
 *  3. Re-submitting the quantity already on file is a SUCCESS with
 *     `changed: false`, and writes no movement row. It is not an error (the
 *     operator did nothing wrong) and not a zero-delta ledger row (which would
 *     claim the shelf moved when it did not).
 */
import { NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { optionalReadBranchId, requireWriteBranchId, WriteScope } from '../shared/tenant';
import { BranchStockView, SetStockResult, StockMovementListResult } from './entity';
import { BranchStockRepository } from './repository';
import { SetBranchStockPayload } from './validation';

/**
 * Resolve the branch a stock read applies to — or null for the CONSOLIDATED
 * view (an ALL-scoped caller that selected no branch). Reads may list rows
 * from every branch; writes never consolidate (`requireWriteBranchId`).
 */
function readBranchId(scope: WriteScope): number | null {
  return optionalReadBranchId(scope);
}

/**
 * Read the matrix. One branch's matrix when a branch is in scope; when the
 * ALL-scope caller selected none, EVERY active branch's rows are listed,
 * each tagged with its branchId/branchName. Quantities are never summed —
 * each row keeps its own branch's number.
 */
export class ListBranchStocksUsecase {
  constructor(private readonly repository: BranchStockRepository) {}

  async execute(scope: Record<string, unknown>): Promise<BranchStockView[]> {
    const branchId = readBranchId(toScope(scope));
    if (branchId != null) {
      return this.repository.listMatrix(branchId);
    }
    return this.repository.listMatrixConsolidated();
  }
}

/** Narrow the loose handler scope into the typed WriteScope shape. */
function toScope(scope: Record<string, unknown>): WriteScope {
  const scopeType = scope.scopeType === 'ALL' ? 'ALL' : 'BRANCH';
  return { scopeType, branchId: (scope.branchId as number | null) ?? null };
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
    // Consolidated read: `scope` carries no branchId, so the repository's
    // where clause simply has no branch filter — every branch's movements are
    // listed, each row already carrying its own branchId.
    return this.repository.listMovements(params, scope, serviceId);
  }
}
