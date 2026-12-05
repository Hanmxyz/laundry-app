/**
 * Shift recap usecase (Android: RekapShift).
 *
 * Thin: the branch comes from the session — a BRANCH-scoped caller always
 * reads its own branch, and an ALL-scoped caller that selected none gets the
 * CONSOLIDATED view (branchId = null) instead of a 400: reads may aggregate
 * across branches, writes never. The template must exist, and the repository
 * does the math.
 */
import { NotFoundError, ValidationError } from '../../config/errors';
import { optionalReadBranchId, WriteScope } from '../shared/tenant';
import { ShiftRecap } from './entity';
import { ShiftRecapRepository } from './repository';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class GetShiftRecapUsecase {
  constructor(private readonly repository: ShiftRecapRepository) {}

  async execute(date: string, shiftTemplateId: number, scope: WriteScope): Promise<ShiftRecap> {
    const branchId = optionalReadBranchId(scope);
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
