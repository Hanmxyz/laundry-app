/**
 * Shift closure usecases (Android: TutupKasir).
 *
 * The rule that matters: the server RECOMPUTES the recap at close time and
 * stores THAT — the client payload carries only (businessDate,
 * shiftTemplateId, physicalCash?). A closure is one-per-branch+date+shift;
 * a second close is a 409.
 */
import { ConflictError, NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { ShiftRecapRepository } from '../reports/repository';
import { hhmmToMinutes, jakartaBusinessDate, jakartaMinutesOfDay, windowContains } from '../shared/jakarta';
import { ShiftTemplateRepository } from '../shiftTemplates/repository';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { ShiftClosureListResult, ShiftClosureView } from './entity';
import { CreateShiftClosureInput, ShiftClosureRepository } from './repository';
import { CreateShiftClosurePayload } from './validation';

export class ListShiftClosuresUsecase {
  constructor(private readonly repository: ShiftClosureRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<ShiftClosureListResult> {
    return this.repository.list(params, scope);
  }
}

export class GetShiftClosureUsecase {
  constructor(private readonly repository: ShiftClosureRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<ShiftClosureView> {
    const row = await this.repository.findByIdScoped(id, scope);
    if (!row) throw new NotFoundError('Shift closure');
    return row;
  }
}

export class CreateShiftClosureUsecase {
  constructor(
    private readonly repository: ShiftClosureRepository,
    private readonly recapRepository: ShiftRecapRepository
  ) {}

  async execute(
    payload: CreateShiftClosurePayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<ShiftClosureView> {
    const branchId = requireWriteBranchId(scope, 'closing a shift');

    // Recompute the recap NOW — client-supplied takings are never trusted.
    const recap = await this.recapRepository.computeShiftRecap(
      branchId,
      payload.businessDate,
      payload.shiftTemplateId
    );
    if (!recap) throw new NotFoundError('Shift template');

    const input: CreateShiftClosureInput = {
      branchId,
      businessDate: payload.businessDate,
      shiftTemplateId: payload.shiftTemplateId,
      recap,
      physicalCash: payload.physicalCash ?? null,
      closedBy: actorId,
    };

    return this.repository.create(input);
  }
}

/**
 * AUTO shift close (Android session-end): the last staff member of the shift
 * clocks out and the client calls this. The server refuses unless
 *   (a) the Jakarta wall clock is PAST the shift template's end_time window
 *       (the same window resolver order creation uses, inverted), and
 *   (b) no PENDING void request blocks any order of that (branch, date,
 *       shift) — a shift with an unresolved void is not settleable.
 * The closure record is EXACTLY the manual one (recomputed recap, snapshot,
 * closedBy = the calling staff); idempotency is the same UNIQUE
 * (branch, date, shift) index — a second close (manual or auto) is a 409.
 */
export class AutoCloseShiftUsecase {
  constructor(
    private readonly repository: ShiftClosureRepository,
    private readonly recapRepository: ShiftRecapRepository,
    private readonly shiftTemplateRepository: ShiftTemplateRepository
  ) {}

  async execute(
    payload: CreateShiftClosurePayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<ShiftClosureView> {
    const branchId = requireWriteBranchId(scope, 'auto-closing a shift');

    const template = await this.shiftTemplateRepository.listByBranch(branchId).then((rows) =>
      rows.find((row) => row.id === payload.shiftTemplateId)
    );
    if (!template) {
      throw new NotFoundError('Shift template');
    }

    // (a) The shift window must have ENDED. The covering logic used by order
    // creation answers "which window contains now" — auto close needs the
    // inverse: now is NOT inside the window, and the window's Jakarta day
    // matches the payload's business date (or has already passed).
    const minutes = jakartaMinutesOfDay(new Date());
    const start = hhmmToMinutes(template.startTime);
    const end = hhmmToMinutes(template.endTime);
    if (windowContains(start, end, minutes)) {
      throw new ConflictError(
        'Shift window not ended yet — the auto close is only available once the shift ' +
          `${template.name} (${template.startTime}-${template.endTime}) has passed. ` +
          'Close it manually via POST /api/shift-closures if you must close early.'
      );
    }
    // Closing today's shift before its window even started today is refused.
    const today = jakartaBusinessDate();
    if (payload.businessDate === today && minutes < start) {
      throw new ConflictError(
        'Shift window not ended yet — the shift has not even started today (window opens at ' +
          `${template.startTime} Jakarta).`
      );
    }

    // (b) No PENDING void request on any order of that (branch, date, shift).
    await this.repository.assertNoPendingVoid(branchId, payload.businessDate, payload.shiftTemplateId);

    // Recompute the recap NOW — identical to the manual close.
    const recap = await this.recapRepository.computeShiftRecap(
      branchId,
      payload.businessDate,
      payload.shiftTemplateId
    );
    if (!recap) throw new NotFoundError('Shift template');

    const input: CreateShiftClosureInput = {
      branchId,
      businessDate: payload.businessDate,
      shiftTemplateId: payload.shiftTemplateId,
      recap,
      physicalCash: null, // an auto close never carries a drawer count
      closedBy: actorId,
    };

    return this.repository.create(input);
  }
}
