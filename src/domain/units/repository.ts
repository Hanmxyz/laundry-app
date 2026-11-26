import { PaginationParams } from '../../utils/pagination';
import {
  UnitRecord,
  UnitListResult,
  UnitStatus,
  CreateUnitInput,
  UpdateUnitInput,
} from './entity';

/**
 * Persistence contract for the Unit lookup list.
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/unitsRepository.ts`, so a usecase never sees Prisma.
 */
export interface UnitRepository {
  /**
   * Paginated list. INACTIVE rows are excluded unless the caller filtered on
   * `?status=INACTIVE`; that decision belongs to the data layer so no handler
   * can accidentally reopen retired rows.
   */
  findMany(params: PaginationParams): Promise<UnitListResult>;

  /** Unscoped single lookup — used to decide existence before a write. */
  findById(id: number): Promise<UnitRecord | null>;

  /** Insert one row. A duplicate code throws ConflictError (409). */
  create(input: CreateUnitInput): Promise<UnitRecord>;

  /** Update one row. Throws NotFoundError when the id does not exist. */
  update(id: number, input: UpdateUnitInput): Promise<UnitRecord>;

  /** Flip ACTIVE <-> INACTIVE. There is no physical delete anywhere. */
  setStatus(id: number, status: UnitStatus): Promise<UnitRecord>;

  /**
   * Unique-code probe. `exceptId` lets an update ignore the row being edited, so
   * re-saving a unit with its own code is not a conflict.
   */
  existsByCode(code: string, exceptId?: number): Promise<boolean>;
}
