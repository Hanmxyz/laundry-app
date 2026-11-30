/**
 * Shift closure usecases (Android: TutupKasir).
 *
 * The rule that matters: the server RECOMPUTES the recap at close time and
 * stores THAT — the client payload carries only (businessDate,
 * shiftTemplateId, physicalCash?). A closure is one-per-branch+date+shift;
 * a second close is a 409.
 */
import { NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { ShiftRecapRepository } from '../reports/repository';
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
