import { PaginationParams } from '../../utils/pagination';
import {
  CategoryRecord,
  CategoryListResult,
  CategoryStatus,
  CreateCategoryInput,
  UpdateCategoryInput,
} from './entity';

/**
 * Persistence contract for the Category lookup list.
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/categoriesRepository.ts`, so a usecase never sees Prisma.
 */
export interface CategoryRepository {
  /**
   * Paginated list. INACTIVE rows are excluded unless the caller filtered on
   * `?status=INACTIVE`; that decision belongs to the data layer so no handler
   * can accidentally reopen retired rows.
   */
  findMany(params: PaginationParams): Promise<CategoryListResult>;

  /** Unscoped single lookup — used to decide existence before a write. */
  findById(id: number): Promise<CategoryRecord | null>;

  /** Insert one row. A duplicate code throws ConflictError (409). */
  create(input: CreateCategoryInput): Promise<CategoryRecord>;

  /** Update one row. Throws NotFoundError when the id does not exist. */
  update(id: number, input: UpdateCategoryInput): Promise<CategoryRecord>;

  /** Flip ACTIVE <-> INACTIVE. There is no physical delete anywhere. */
  setStatus(id: number, status: CategoryStatus): Promise<CategoryRecord>;

  /**
   * Unique-code probe. `exceptId` lets an update ignore the row being edited, so
   * re-saving a category with its own code is not a conflict.
   */
  existsByCode(code: string, exceptId?: number): Promise<boolean>;

  /**
   * Unique-NAME probe (Wave 6): a KATEGORI promo targets the category NAME the
   * app displays, so the promo usecase verifies the name exists before writing.
   */
  existsByName(name: string): Promise<boolean>;
}
