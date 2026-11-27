/**
 * Usecases for shifts and opname.
 *
 * The invariants that matter, all enforced here rather than in the HTTP layer:
 *
 *  1. ONE open shift per branch. Two people counting the same drawer is how
 *     cash goes missing, so a second open is a 409. The database also refuses it
 *     (generated column + unique index), so the rule survives a race.
 *  2. `openingQty` is server-derived. There is no code path that accepts it from
 *     a client, which is what makes the carry-forward chain trustworthy.
 *  3. Only an OPEN shift can be counted or closed. A closed shift is history.
 *  4. `businessDate` is the date in Jakarta, not the server's UTC date — a shift
 *     that starts at 23:30 belongs to that evening, not to tomorrow.
 */
import { ConflictError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { CloseShiftResult, ShiftLineView, ShiftListResult, ShiftView } from './entity';
import { ShiftRepository } from './repository';
import { CloseShiftPayload, OpenShiftPayload } from './validation';

/**
 * The business date for a new shift, in Asia/Jakarta.
 *
 * Computed explicitly with a timezone instead of relying on the process TZ: a
 * server running in UTC would otherwise file every evening shift after 17:00
 * Jakarta time under the following day, and the daily report would be wrong in a
 * way nobody notices until month-end.
 */
export function jakartaBusinessDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function requireReadBranchId(scope: Record<string, unknown>): number {
  const branchId = scope.branchId;

  if (typeof branchId === 'number' && Number.isInteger(branchId) && branchId > 0) {
    return branchId;
  }

  throw new ValidationError(
    'Select a branch before reading shifts: send the X-Branch-Id header (or ?branchId=) with a valid branch id. ' +
      'A shift belongs to exactly one branch.'
  );
}

export class ListShiftsUsecase {
  constructor(private readonly repository: ShiftRepository) {}

  async execute(params: PaginationParams, scope: Record<string, unknown>): Promise<ShiftListResult> {
    requireReadBranchId(scope);
    return this.repository.list(params, scope);
  }
}

export class GetShiftUsecase {
  constructor(private readonly repository: ShiftRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<ShiftView> {
    // Outside the caller's scope this is a 404, never a 403 — a 403 would confirm
    // the shift exists in another branch.
    const shift = await this.repository.findByIdScoped(id, scope);
    if (!shift) throw new NotFoundError('Shift');
    return shift;
  }
}

/** The shift the till is currently on. `null` when the branch has none open. */
export class GetCurrentShiftUsecase {
  constructor(private readonly repository: ShiftRepository) {}

  async execute(scope: Record<string, unknown>): Promise<ShiftView | null> {
    const branchId = requireReadBranchId(scope);
    return this.repository.findOpenByBranch(branchId);
  }
}

export class OpenShiftUsecase {
  constructor(private readonly repository: ShiftRepository) {}

  async execute(payload: OpenShiftPayload, scope: WriteScope, openedById?: number | null): Promise<ShiftView> {
    const branchId = requireWriteBranchId(scope, 'opening a shift');

    // Pre-checked so the operator gets a clear 409 instead of a raw uniqueness
    // error. The database still holds the rule for the concurrent case.
    const existing = await this.repository.findOpenByBranch(branchId);
    if (existing) {
      throw new ConflictError(
        `Shift #${existing.shiftNo} is still OPEN on ${existing.businessDate}. ` +
          'Close it before opening another — two open shifts would mean two counts of the same drawer.'
      );
    }

    return this.repository.open({
      branchId,
      openingCash: payload.openingCash ?? 0,
      openingNote: payload.openingNote,
      openedById: openedById ?? null,
      businessDate: jakartaBusinessDate(),
    });
  }
}

export class SetOpnameLineUsecase {
  constructor(private readonly repository: ShiftRepository) {}

  async execute(
    shiftId: number,
    productId: number,
    closingQty: number,
    scope: WriteScope
  ): Promise<ShiftLineView> {
    const branchId = requireWriteBranchId(scope, 'recording an opname count');

    const line = await this.repository.setLineCount(shiftId, branchId, productId, closingQty);
    if (!line) {
      // Either the shift is not this branch's, has no such line, or is CLOSED.
      throw new NotFoundError('Shift line');
    }

    return line;
  }
}

export class CloseShiftUsecase {
  constructor(private readonly repository: ShiftRepository) {}

  async execute(
    shiftId: number,
    payload: CloseShiftPayload,
    scope: WriteScope,
    closedById?: number | null
  ): Promise<CloseShiftResult> {
    const branchId = requireWriteBranchId(scope, 'closing a shift');

    const result = await this.repository.close({
      shiftId,
      branchId,
      closingCash: payload.closingCash,
      closingNote: payload.closingNote,
      closedById: closedById ?? null,
    });

    if (!result) throw new NotFoundError('Shift');
    return result;
  }
}
