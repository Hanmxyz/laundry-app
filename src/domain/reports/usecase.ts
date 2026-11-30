/**
 * Shift recap usecase (Android: RekapShift).
 *
 * Thin: the branch comes from the session (an ALL-scoped caller must select
 * one — the recap of "all branches merged" is not a supported view), the
 * template must exist in that branch, and the repository does the math.
 */
import { NotFoundError, ValidationError } from '../../config/errors';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { ShiftRecap } from './entity';
import { ShiftRecapRepository } from './repository';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class GetShiftRecapUsecase {
  constructor(private readonly repository: ShiftRecapRepository) {}

  async execute(date: string, shiftTemplateId: number, scope: WriteScope): Promise<ShiftRecap> {
    const branchId = requireWriteBranchId(scope, 'reading a shift recap');
    if (!DATE_RE.test(date)) {
      throw new ValidationError('date must be a YYYY-MM-DD string');
    }
    if (!Number.isInteger(shiftTemplateId) || shiftTemplateId <= 0) {
      throw new ValidationError('shiftTemplateId must be a positive integer');
    }
    const recap = await this.repository.computeShiftRecap(branchId, date, shiftTemplateId);
    if (!recap) throw new NotFoundError('Shift template');
    return recap;
  }
}
