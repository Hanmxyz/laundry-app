import { ConflictError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  CreateServiceInput,
  ServiceListResult,
  ServiceRecord,
  ServiceStatus,
  UpdateServiceInput,
} from './entity';
import { ServiceRepository } from './repository';

/** Codes are stored upper-case so "ck-lipat" and "CK-LIPAT" collide. */
export function normalizeServiceCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * A price of 0 (or a negative one) is refused HERE as well as in the zod
 * schema. The schema is the client-facing contract; this is the invariant.
 */
function assertPositivePrice(price: number): void {
  if (!Number.isFinite(price) || price <= 0) {
    throw new ValidationError('Service price must be greater than 0');
  }
}

/** GET /api/services — global list, no tenant scope to apply. */
export class ListServicesUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  execute(params: PaginationParams): Promise<ServiceListResult> {
    return this.repo.findMany(params);
  }
}

export class CreateServiceUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  async execute(input: CreateServiceInput): Promise<ServiceRecord> {
    const code = normalizeServiceCode(input.code);

    assertPositivePrice(input.price);

    // The zod schema already refuses tracksStock on a non-ITEM category; this
    // is the invariant restated at the domain boundary, so no caller can ever
    // route around it.
    if (input.tracksStock === true && input.category !== 'ITEM') {
      throw new ValidationError(
        'tracksStock is only allowed for category ITEM (soap/softener and other shelf goods).'
      );
    }

    if (await this.repo.existsByCode(code)) {
      throw new ConflictError(`Service code "${code}" is already in use`);
    }

    return this.repo.create({ ...input, code });
  }
}

export class UpdateServiceUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  async execute(id: number, input: UpdateServiceInput, actorId?: number | null): Promise<ServiceRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Service');

    const next: UpdateServiceInput = { ...input };

    if (next.code !== undefined) {
      const code = normalizeServiceCode(next.code);
      if (await this.repo.existsByCode(code, id)) {
        throw new ConflictError(`Service code "${code}" is already in use`);
      }
      next.code = code;
    }

    if (next.price !== undefined) assertPositivePrice(next.price);

    // Same ITEM-only rule on update, evaluated against the MERGED row: a caller
    // may flip tracksStock and category in either order across two requests,
    // and neither intermediate state may create a stock-tracked non-ITEM row.
    const nextCategory = next.category ?? (existing.category as UpdateServiceInput['category']);
    const nextTracksStock = next.tracksStock ?? existing.tracksStock;
    if (nextTracksStock === true && nextCategory !== 'ITEM') {
      throw new ValidationError(
        'tracksStock is only allowed for category ITEM (soap/softener and other shelf goods).'
      );
    }

    // `actorId` rides along to the repository, which appends the price_histories
    // row in the same transaction when the price actually changes.
    return this.repo.update(id, next, actorId);
  }
}

/**
 * PATCH /api/services/:id/status — the ONLY retirement path.
 *
 * The request body speaks ACTIVE/INACTIVE like every other catalogue family;
 * the repository maps that onto the `is_active` boolean.
 */
export class SetServiceStatusUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  async execute(id: number, status: ServiceStatus): Promise<ServiceRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Service');

    return this.repo.setStatus(id, status);
  }
}
