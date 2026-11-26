import { PaginationParams } from '../../utils/pagination';
import {
  CreateProductInput,
  ProductListResult,
  ProductRecord,
  ProductStatus,
  UpdateProductInput,
} from './entity';

/**
 * Persistence contract for the accessory catalogue.
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/productsRepository.ts`, so a usecase never sees Prisma.
 *
 * There is no method here that writes `stock`: the counter belongs to the stock
 * ledger (Phase 4), so the catalogue has no way to move it.
 */
export interface ProductRepository {
  /** Paginated list; INACTIVE rows are excluded unless `?status=INACTIVE`. */
  findMany(params: PaginationParams): Promise<ProductListResult>;

  findById(id: number): Promise<ProductRecord | null>;

  create(input: CreateProductInput): Promise<ProductRecord>;

  update(id: number, input: UpdateProductInput): Promise<ProductRecord>;

  /** Flip ACTIVE <-> INACTIVE. No physical delete exists. */
  setStatus(id: number, status: ProductStatus): Promise<ProductRecord>;

  existsByCode(code: string, exceptId?: number): Promise<boolean>;
}
