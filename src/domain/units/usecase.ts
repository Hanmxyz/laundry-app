import { ConflictError, NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  UnitRecord,
  UnitListResult,
  UnitStatus,
  CreateUnitInput,
  UpdateUnitInput,
} from './entity';
import { UnitRepository } from './repository';

/** Codes are stored upper-case so "kg" and "KG" collide. */
export function normalizeUnitCode(code: string): string {
  return code.trim().toUpperCase();
}

/** GET /api/units — a global list, no tenant scope to apply. */
export class ListUnitsUsecase {
  constructor(private readonly repo: UnitRepository) {}

  execute(params: PaginationParams): Promise<UnitListResult> {
    return this.repo.findMany(params);
  }
}

/**
 * Create a unit.
 *
 * The only business rule is code uniqueness; units and categories are pure
 * lookup lists, so there is nothing else to validate beyond the zod schema.
 */
export class CreateUnitUsecase {
  constructor(private readonly repo: UnitRepository) {}

  async execute(input: CreateUnitInput): Promise<UnitRecord> {
    const code = normalizeUnitCode(input.code);

    if (await this.repo.existsByCode(code)) {
      throw new ConflictError(`Unit code "${code}" is already in use`);
    }

    return this.repo.create({ ...input, code });
  }
}

/**
 * Update a unit.
 *
 * The uniqueness probe excludes the row being edited, so saving the form
 * without touching the code is not a false conflict.
 */
export class UpdateUnitUsecase {
  constructor(private readonly repo: UnitRepository) {}

  async execute(id: number, input: UpdateUnitInput): Promise<UnitRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Unit');

    const next: UpdateUnitInput = { ...input };

    if (next.code !== undefined) {
      const code = normalizeUnitCode(next.code);
      if (await this.repo.existsByCode(code, id)) {
        throw new ConflictError(`Unit code "${code}" is already in use`);
      }
      next.code = code;
    }

    return this.repo.update(id, next);
  }
}

/**
 * PATCH /api/units/:id/status.
 *
 * This is the ONLY retirement path: rows referenced by historical transactions
 * are never deleted, they are deactivated.
 */
export class SetUnitStatusUsecase {
  constructor(private readonly repo: UnitRepository) {}

  async execute(id: number, status: UnitStatus): Promise<UnitRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Unit');

    return this.repo.setStatus(id, status);
  }
}
