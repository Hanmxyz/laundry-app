import { ConflictError, NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  CategoryRecord,
  CategoryListResult,
  CategoryStatus,
  CreateCategoryInput,
  UpdateCategoryInput,
} from './entity';
import { CategoryRepository } from './repository';

/** Codes are stored upper-case so "kg" and "KG" collide. */
export function normalizeCategoryCode(code: string): string {
  return code.trim().toUpperCase();
}

/** GET /api/categories — a global list, no tenant scope to apply. */
export class ListCategorysUsecase {
  constructor(private readonly repo: CategoryRepository) {}

  execute(params: PaginationParams): Promise<CategoryListResult> {
    return this.repo.findMany(params);
  }
}

/**
 * Create a category.
 *
 * The only business rule is code uniqueness; units and categories are pure
 * lookup lists, so there is nothing else to validate beyond the zod schema.
 */
export class CreateCategoryUsecase {
  constructor(private readonly repo: CategoryRepository) {}

  async execute(input: CreateCategoryInput): Promise<CategoryRecord> {
    const code = normalizeCategoryCode(input.code);

    if (await this.repo.existsByCode(code)) {
      throw new ConflictError(`Category code "${code}" is already in use`);
    }

    return this.repo.create({ ...input, code });
  }
}

/**
 * Update a category.
 *
 * The uniqueness probe excludes the row being edited, so saving the form
 * without touching the code is not a false conflict.
 */
export class UpdateCategoryUsecase {
  constructor(private readonly repo: CategoryRepository) {}

  async execute(id: number, input: UpdateCategoryInput): Promise<CategoryRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Category');

    const next: UpdateCategoryInput = { ...input };

    if (next.code !== undefined) {
      const code = normalizeCategoryCode(next.code);
      if (await this.repo.existsByCode(code, id)) {
        throw new ConflictError(`Category code "${code}" is already in use`);
      }
      next.code = code;
    }

    return this.repo.update(id, next);
  }
}

/**
 * PATCH /api/categories/:id/status.
 *
 * This is the ONLY retirement path: rows referenced by historical transactions
 * are never deleted, they are deactivated.
 */
export class SetCategoryStatusUsecase {
  constructor(private readonly repo: CategoryRepository) {}

  async execute(id: number, status: CategoryStatus): Promise<CategoryRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Category');

    return this.repo.setStatus(id, status);
  }
}
