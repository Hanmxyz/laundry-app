import { ConflictError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  CreateProductInput,
  ProductListResult,
  ProductRecord,
  ProductStatus,
  UpdateProductInput,
} from './entity';
import { ProductRepository } from './repository';

/** Codes are stored upper-case so "acc-sabun" and "ACC-SABUN" collide. */
export function normalizeProductCode(code: string): string {
  return code.trim().toUpperCase();
}

/** The exact wording the zod layer uses, so the client sees one message. */
export const STOCK_NOT_WRITABLE_MESSAGE =
  'Stock cannot be set from the product form. Use a stock adjustment instead.';

/**
 * DEFENCE IN DEPTH for the `stock` rule.
 *
 * `createProductSchema` / `updateProductSchema` already refuse a real `stock`
 * value, but the usecase refuses it again: if a future handler, script or test
 * calls this usecase directly with a hand-built object, the counter still
 * cannot be written. The key is then STRIPPED from the payload, so nothing can
 * leak through to the repository either.
 *
 * WHY: `stock` is the CENTRAL counter and may only move through the stock
 * ledger (Phase 4). Until that exists, a new product starts at 0 and the
 * adjustment path is the only way to change it.
 */
function stripForbiddenStock<T extends object>(input: T): T {
  const raw = input as T & { stock?: unknown };
  if (raw.stock !== undefined) throw new ValidationError(STOCK_NOT_WRITABLE_MESSAGE);

  const { stock: _ignoredStock, ...rest } = raw;
  return rest as T;
}

/** GET /api/products — global list, no tenant scope to apply. */
export class ListProductsUsecase {
  constructor(private readonly repo: ProductRepository) {}

  execute(params: PaginationParams): Promise<ProductListResult> {
    return this.repo.findMany(params);
  }
}

/**
 * Create a product. The counter is NOT part of the input: a new row always
 * starts at `stock = 0` and `minStock` (a threshold) is the only quantity a
 * form may set.
 */
export class CreateProductUsecase {
  constructor(private readonly repo: ProductRepository) {}

  async execute(input: CreateProductInput): Promise<ProductRecord> {
    const safe = stripForbiddenStock(input);
    const code = normalizeProductCode(safe.code);

    if (await this.repo.existsByCode(code)) {
      throw new ConflictError(`Product code "${code}" is already in use`);
    }

    return this.repo.create({ ...safe, code });
  }
}

export class UpdateProductUsecase {
  constructor(private readonly repo: ProductRepository) {}

  async execute(id: number, input: UpdateProductInput): Promise<ProductRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Product');

    const safe = stripForbiddenStock(input);
    const next: UpdateProductInput = { ...safe };

    if (next.code !== undefined) {
      const code = normalizeProductCode(next.code);
      if (await this.repo.existsByCode(code, id)) {
        throw new ConflictError(`Product code "${code}" is already in use`);
      }
      next.code = code;
    }

    return this.repo.update(id, next);
  }
}

/** PATCH /api/products/:id/status — the ONLY retirement path. */
export class SetProductStatusUsecase {
  constructor(private readonly repo: ProductRepository) {}

  async execute(id: number, status: ProductStatus): Promise<ProductRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Product');

    return this.repo.setStatus(id, status);
  }
}
