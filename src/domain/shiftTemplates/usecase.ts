/**
 * Shift template usecases.
 *
 * The invariants that matter:
 *
 *  1. The branch comes from the SESSION, never the payload (zod refuses it).
 *  2. A window may cross midnight (end < start) but may not be empty
 *     (end == start refused by the schema).
 *  3. Two templates in the SAME branch may not overlap — an order resolved at
 *     an overlapping instant would have two candidate shifts, which is not a
 *     choice the server may make silently. Overlap is a 409, checked against
 *     every existing template of the branch with midnight-crossing honoured.
 *  4. A row outside the caller's scope is a 404, never a 403.
 */
import { ConflictError, NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { hhmmToMinutes, windowsOverlap } from '../shared/jakarta';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import {
  CreateShiftTemplateInput,
  ShiftTemplateListResult,
  ShiftTemplateRecord,
  UpdateShiftTemplateInput,
} from './entity';
import { ShiftTemplateRepository } from './repository';
import { CreateShiftTemplatePayload, UpdateShiftTemplatePayload } from './validation';

export class ListShiftTemplatesUsecase {
  constructor(private readonly repository: ShiftTemplateRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<ShiftTemplateListResult> {
    return this.repository.findScoped(params, scope);
  }
}

export class GetShiftTemplateUsecase {
  constructor(private readonly repository: ShiftTemplateRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<ShiftTemplateRecord> {
    const row = await this.repository.findByIdScoped(id, scope);
    if (!row) throw new NotFoundError('Shift template');
    return row;
  }
}

/**
 * Refuse the write when the candidate window overlaps any other template of
 * the branch. `exceptId` keeps a template from colliding with itself on update.
 */
async function assertNoOverlap(
  repository: ShiftTemplateRepository,
  branchId: number,
  startTime: string,
  endTime: string,
  exceptId?: number
): Promise<void> {
  const start = hhmmToMinutes(startTime);
  const end = hhmmToMinutes(endTime);

  const others = await repository.listByBranch(branchId, exceptId);
  const hit = others.find((other) =>
    windowsOverlap(start, end, hhmmToMinutes(other.startTime), hhmmToMinutes(other.endTime))
  );

  if (hit) {
    throw new ConflictError(
      `The window ${startTime}-${endTime} overlaps shift "${hit.name}" (${hit.startTime}-${hit.endTime}) ` +
        'in this branch. Two shifts may not cover the same time of day.'
    );
  }
}

export class CreateShiftTemplateUsecase {
  constructor(private readonly repository: ShiftTemplateRepository) {}

  async execute(payload: CreateShiftTemplatePayload, scope: WriteScope): Promise<ShiftTemplateRecord> {
    const branchId = requireWriteBranchId(scope, 'creating a shift template');
    const name = payload.name.trim();

    await assertNoOverlap(this.repository, branchId, payload.startTime, payload.endTime);

    const input: CreateShiftTemplateInput = {
      branchId,
      name,
      startTime: payload.startTime,
      endTime: payload.endTime,
      ...(payload.closeGraceMinutes !== undefined
        ? { closeGraceMinutes: payload.closeGraceMinutes }
        : {}),
    };

    return this.repository.create(input);
  }
}

export class UpdateShiftTemplateUsecase {
  constructor(private readonly repository: ShiftTemplateRepository) {}

  async execute(
    id: number,
    payload: UpdateShiftTemplatePayload,
    scope: WriteScope
  ): Promise<ShiftTemplateRecord> {
    const branchId = requireWriteBranchId(scope, 'updating a shift template');

    // Scoped lookup first: a row from another branch is a 404 and is never
    // touched. The branch of the EXISTING row is authoritative for the overlap
    // probe.
    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Shift template');

    const data: UpdateShiftTemplateInput = {};
    if (payload.name !== undefined) data.name = payload.name.trim();
    if (payload.startTime !== undefined) data.startTime = payload.startTime;
    if (payload.endTime !== undefined) data.endTime = payload.endTime;
    if (payload.closeGraceMinutes !== undefined) data.closeGraceMinutes = payload.closeGraceMinutes;

    const newStart = data.startTime ?? existing.startTime;
    const newEnd = data.endTime ?? existing.endTime;
    if (newStart === newEnd) {
      throw new ConflictError(
        'startTime and endTime cannot be equal — a shift window must cover at least one minute.'
      );
    }

    await assertNoOverlap(this.repository, existing.branchId, newStart, newEnd, id);

    return this.repository.update(id, data);
  }
}

export class SetShiftTemplateStatusUsecase {
  constructor(private readonly repository: ShiftTemplateRepository) {}

  async execute(id: number, isActive: boolean, scope: WriteScope): Promise<ShiftTemplateRecord> {
    const branchId = requireWriteBranchId(scope, 'changing a shift template status');

    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Shift template');

    return this.repository.setActive(id, isActive);
  }
}
