/**
 * Shift closure usecases (Android: TutupKasir).
 *
 * The rules that matter:
 *
 *   * the server RECOMPUTES the recap at close time and stores THAT — the
 *     client payload carries only (businessDate, shiftTemplateId, physicalCash),
 *   * a close is a SETTLEMENT: it is only accepted once the shift window has
 *     ENDED (409 before that) and it records WHEN the drawer was counted
 *     (`settledAt`) plus whether that count was late (`late`),
 *   * `physicalCash` is REQUIRED for a manual close — the count is the whole
 *     point of the act — and it is exactly what an auto close must not carry,
 *   * a closure is one-per-branch+date+shift; a second close is a 409,
 *   * an auto-closed row is settled LATER, in place: `SettleShiftClosureUsecase`
 *     fills the settlement columns of the existing row exactly once, so the
 *     one-row-per-shift rule survives the CLOSED_UNSETTLED state.
 */
import { ConflictError, NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { ShiftRecapRepository } from '../reports/repository';
import { ShiftTemplateRepository } from '../shiftTemplates/repository';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { ShiftClosureListResult, ShiftClosureView } from './entity';
import { CreateShiftClosureInput, SettleShiftClosureInput, ShiftClosureRepository } from './repository';
import { assertCloseAllowed } from './timing';
import { AutoShiftClosurePayload, CreateShiftClosurePayload, SettleShiftClosurePayload } from './validation';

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

/**
 * MANUAL shift close (POST /api/shift-closures): the operator counted the
 * drawer and submits `physicalCash`. Guard order, all before anything is
 * written:
 *
 *   1. the template must belong to the caller's branch (404 otherwise) — the
 *      close is scoped by branch, so a foreign template is invisible, not
 *      forbidden,
 *   2. the shift window must have ENDED (`assertCloseAllowed`, 409 before
 *      `endAt`); past `endAt + grace` it still succeeds but is flagged `late`,
 *   3. no PENDING void request may block the shift — the same guard the auto
 *      close has always enforced; freezing a recap while a nota may still flip
 *      to CANCELLED would make the snapshot a lie.
 *
 * The row records `settledAt = now` (the count's own instant, never the row's
 * creation time) and the `late` flag computed from it. It is frozen: there is
 * no update route in this phase.
 */
export class CreateShiftClosureUsecase {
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
    const branchId = requireWriteBranchId(scope, 'closing a shift');

    // (1) The template must be one of THIS branch's — a branch can only close
    // its own shifts, and the window below comes from this row, not the client.
    const template = await this.shiftTemplateRepository
      .listByBranch(branchId)
      .then((rows) => rows.find((row) => row.id === payload.shiftTemplateId));
    if (!template) {
      throw new NotFoundError('Shift template');
    }

    // (2) The window must be over. Closing mid-shift would freeze a recap that
    // the remaining transactions of the shift immediately contradict. The date
    // that comes back is the one the close is FILED under: for a
    // midnight-crossing shift closed after midnight the client's calendar date
    // is one day too late, and the shift that just ended opened the day before.
    const now = new Date();
    const timing = assertCloseAllowed(template, payload.businessDate, now);
    const businessDate = timing.businessDate;

    // (3) A shift with an unresolved void is not settleable.
    await this.repository.assertNoPendingVoid(branchId, businessDate, payload.shiftTemplateId);

    // Recompute the recap NOW — client-supplied takings are never trusted.
    const recap = await this.recapRepository.computeShiftRecap(
      branchId,
      businessDate,
      payload.shiftTemplateId
    );
    if (!recap) throw new NotFoundError('Shift template');

    const input: CreateShiftClosureInput = {
      branchId,
      businessDate,
      shiftTemplateId: payload.shiftTemplateId,
      recap,
      physicalCash: payload.physicalCash,
      settledAt: now,
      late: timing.late,
      closedBy: actorId,
    };

    return this.repository.create(input);
  }
}

/**
 * AUTO shift close (Android session-end): the last staff member of the shift
 * clocks out and the client calls this. Guards, both 409:
 *
 *   (a) the shift window must have ENDED (`assertCloseAllowed` — the same rule
 *       the manual close applies, so the two can never disagree about when a
 *       shift is closable),
 *   (b) no PENDING void request blocks any order of that (branch, date, shift).
 *
 * The closure record is the manual one MINUS the settlement: the recap is
 * recomputed and frozen, but no drawer was counted, so `physicalCash`,
 * `variance`, `settledAt` and `late` are all NULL. That is the
 * CLOSED_UNSETTLED state; any cashier of the branch (or its admin) settles it
 * later with PATCH /api/shift-closures/:id/settle. Idempotency is the
 * same UNIQUE (branch, date, shift) index — a second close (manual or auto) is
 * a 409.
 */
export class AutoCloseShiftUsecase {
  constructor(
    private readonly repository: ShiftClosureRepository,
    private readonly recapRepository: ShiftRecapRepository,
    private readonly shiftTemplateRepository: ShiftTemplateRepository
  ) {}

  async execute(
    payload: AutoShiftClosurePayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<ShiftClosureView> {
    const branchId = requireWriteBranchId(scope, 'auto-closing a shift');

    const template = await this.shiftTemplateRepository
      .listByBranch(branchId)
      .then((rows) => rows.find((row) => row.id === payload.shiftTemplateId));
    if (!template) {
      throw new NotFoundError('Shift template');
    }

    // (a) The shift window must have ENDED. Lateness is irrelevant here: an
    // auto close carries no drawer count, so there is nothing to be late about.
    // The returned date is authoritative — a post-midnight auto close of a
    // crossing shift is filed under the day the window opened.
    const businessDate = assertCloseAllowed(template, payload.businessDate, new Date()).businessDate;

    // (b) No PENDING void request on any order of that (branch, date, shift).
    await this.repository.assertNoPendingVoid(branchId, businessDate, payload.shiftTemplateId);

    // Recompute the recap NOW — identical to the manual close.
    const recap = await this.recapRepository.computeShiftRecap(
      branchId,
      businessDate,
      payload.shiftTemplateId
    );
    if (!recap) throw new NotFoundError('Shift template');

    const input: CreateShiftClosureInput = {
      branchId,
      businessDate,
      shiftTemplateId: payload.shiftTemplateId,
      recap,
      physicalCash: null, // an auto close never carries a drawer count
      settledAt: null, // ... and therefore settles nothing
      late: null,
      closedBy: actorId,
    };

    return this.repository.create(input);
  }
}

/**
 * SETTLE an auto-closed shift (PATCH /api/shift-closures/:id/settle).
 *
 * The problem this exists for: the auto close at logout writes the row with
 * `physicalCash`/`settledAt`/`late` NULL, and the UNIQUE (branch, date, shift)
 * index means a second POST is a 409 — so without this transition every
 * auto-closed shift would sit in CLOSED_UNSETTLED forever and no variance
 * would ever be recorded. The drawer is counted by the CASHIER who worked the
 * shift (or the branch admin), so the fill-in is not owner-only.
 *
 * Flow, in order:
 *
 *   1. scope -> branch (400 when the session pins no branch),
 *   2. the row must be VISIBLE to that branch — a foreign-branch id is a 404,
 *      exactly like the GET route (it is not a 403: the row does not exist for
 *      this caller),
 *   3. it must still be UNSETTLED. The count is written ONCE: a settled
 *      closure is immutable history, so a second settle is a 409,
 *   4. the template is resolved from the branch to re-check the window,
 *   5. `assertCloseAllowed` — the same rule the manual and auto close apply, so
 *      the `late` flag can never drift between the three. An auto-closed row
 *      already passed it, so in practice this never throws; a hand-inserted
 *      row gets the same 409 as everywhere else,
 *   6. variance is physicalCash - cash in CENTS, mirroring `create()`,
 *   7. the repository UPDATEs that row. Nothing is recomputed: the snapshot was
 *      frozen at close time and settling must not rewrite history.
 */
export class SettleShiftClosureUsecase {
  constructor(
    private readonly repository: ShiftClosureRepository,
    private readonly shiftTemplateRepository: ShiftTemplateRepository
  ) {}

  async execute(
    id: number,
    payload: SettleShiftClosurePayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<ShiftClosureView> {
    const branchId = requireWriteBranchId(scope, 'settling a shift closure');

    // (2) Foreign branch = invisible, not forbidden.
    const row = await this.repository.findByIdScoped(id, { branchId });
    if (!row) throw new NotFoundError('Shift closure');

    // (3) Written once. A settled drawer count is history, not a draft.
    if (row.settledAt != null) {
      throw new ConflictError(
        `Shift closure #${row.id} is already settled (${row.settledAt}). The drawer count is written ` +
          'once — a settled closure is immutable history, so it can never be re-counted or corrected ' +
          'through this route.'
      );
    }

    // (4) The window belongs to the row's template, resolved within the branch.
    const template = await this.shiftTemplateRepository
      .listByBranch(branchId)
      .then((rows) => rows.find((candidate) => candidate.id === row.shiftTemplateId));
    if (!template) throw new NotFoundError('Shift template');

    // (5) Same rule as the manual close, so `late` cannot drift.
    const now = new Date();
    const { late } = assertCloseAllowed(template, row.businessDate, now);

    // (6) Cents arithmetic — never float subtraction on money.
    const varianceCents =
      Math.round(Number(payload.physicalCash) * 100) - Math.round(Number(row.cash) * 100);
    const variance = (varianceCents / 100).toFixed(2);

    const input: SettleShiftClosureInput = {
      id: row.id,
      physicalCash: payload.physicalCash,
      variance,
      settledAt: now,
      late,
      settledBy: actorId,
    };

    return this.repository.settle(input, { branchId });
  }
}
