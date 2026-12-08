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
import { NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { optionalReadBranchId, requireWriteBranchId, WriteScope } from '../shared/tenant';
import {
  BranchStockView,
  isStockMovementType,
  RestockStockResult,
  SetStockResult,
  STOCK_MOVEMENT_TYPES,
  StockMovementListResult,
} from './entity';
import { BranchStockRepository } from './repository';
import { RestockStockPayload, SetBranchStockPayload } from './validation';
import { assertNoDuplicateServiceLines, assertRestockableServices } from '../shared/restockable';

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

/**
 * Receive stock into a branch — the shelf-in path with no money attached.
 *
 * The difference from `SetBranchStockUsecase` is the whole point of this class:
 *
 *   * `SetBranchStockUsecase` writes an ABSOLUTE count. It answers "what is on
 *     the shelf now", so it can only ever be as accurate as the person holding
 *     the clipboard, and two people counting at once overwrite each other.
 *   * This one writes a DELTA. It answers "what arrived", which is a fact about
 *     a delivery, not an opinion about a shelf. Adding two receipts always
 *     yields the sum of both, whoever filed them.
 *
 * Nothing here touches money. A branch that PAID for the delivery files
 * `POST /api/expenses` with `kind: "RESTOCK"`, which writes the expense header
 * and the same shelf movement in one transaction. Keeping the two apart means a
 * delivery from the central office does not have to be invented as a fake
 * expense just to raise the counter.
 *
 * The whole payload is validated BEFORE anything is written, so a single bad
 * line rejects the receipt instead of applying half of it.
 */
export class RestockStockUsecase {
  constructor(private readonly repository: BranchStockRepository) {}

  async execute(
    payload: RestockStockPayload,
    scope: WriteScope,
    createdById?: number | null
  ): Promise<RestockStockResult> {
    // The branch comes from the session — never from the payload or the URL.
    const branchId = requireWriteBranchId(scope, 'restocking a branch shelf');

    const items = payload.items;
    assertNoDuplicateServiceLines(items);
    await this.assertRestockable(branchId, items.map((item) => item.serviceId));

    return this.repository.restock({
      branchId,
      items: items.map((item) => ({ serviceId: item.serviceId, quantity: item.quantity })),
      note: payload.note ?? null,
      createdById: createdById ?? null,
    });
  }

  /** The catalogue rules are shared with the expense restock path. */
  private async assertRestockable(branchId: number, serviceIds: readonly number[]): Promise<void> {
    const services = await this.repository.findRestockableServices(branchId, serviceIds);
    assertRestockableServices(services, serviceIds, branchId);
  }
}

/**
 * Raw, still-untrusted movement filters as they arrive from the query string.
 * The usecase is where they become typed or become a 400.
 */
export interface StockMovementQuery {
  type?: string;
  from?: string;
  to?: string;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Read one optional query-string value as a trimmed string. */
function readOptional(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Read the append-only movement history for the caller's scope.
 *
 * `serviceId` and the `type`/`from`/`to` filters are all read EXPLICITLY here
 * rather than through the generic filter whitelist: `type` has to be validated
 * against the enum (an unknown reason must be a 400 naming the allowed values,
 * not an empty page), and `from`/`to` have to become Jakarta day boundaries.
 */
export class ListStockMovementsUsecase {
  constructor(private readonly repository: BranchStockRepository) {}

  async execute(
    params: PaginationParams,
    scope: Record<string, unknown>,
    serviceId?: number,
    query: StockMovementQuery = {}
  ): Promise<StockMovementListResult> {
    const type = readOptional(query.type);
    const from = readOptional(query.from);
    const to = readOptional(query.to);

    if (type !== undefined && !isStockMovementType(type)) {
      throw new ValidationError(
        `type must be one of: ${STOCK_MOVEMENT_TYPES.join(', ')}`
      );
    }
    if (from !== undefined && !DATE_ONLY.test(from)) {
      throw new ValidationError('from must be a YYYY-MM-DD string');
    }
    if (to !== undefined && !DATE_ONLY.test(to)) {
      throw new ValidationError('to must be a YYYY-MM-DD string');
    }
    if (from !== undefined && to !== undefined && from > to) {
      throw new ValidationError('from must not be later than to');
    }

    // Consolidated read: `scope` carries no branchId, so the repository's
    // where clause simply has no branch filter — every branch's movements are
    // listed, each row already carrying its own branchId.
    return this.repository.listMovements(params, scope, serviceId, { type, from, to });
  }
}
