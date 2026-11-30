/**
 * Promo usecases (Android: Promo).
 *
 * Promos are CENTRAL: no branch resolution, no `superAdminOnly` here — that
 * guard lives on the router. The rules that live here are the ones that must be
 * true regardless of which route reached them:
 *
 *   * a promo name is unique (the owner's list must stay unambiguous);
 *   * the target must EXIST: a LAYANAN target is a live service code, a
 *     KATEGORI target is a live category name — a promo pointing at nothing
 *     would silently never fire, which is the worst failure mode because the
 *     price on the nota just stays the base price and nobody is told;
 *   * PERSENTASE is re-capped at 100 (the schema caps it too).
 */
import { ConflictError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  CreatePromoInput,
  PromoListResult,
  PromoRecord,
  PromoStatus,
  PromoTargetType,
  UpdatePromoInput,
} from './entity';
import { PromoRepository } from './repository';
import { ServiceRepository } from '../services/repository';
import { CategoryRepository } from '../categories/repository';
import { CreatePromoPayload, PromoStatusPayload, UpdatePromoPayload } from './validation';

export class ListPromosUsecase {
  constructor(private readonly repo: PromoRepository) {}
  execute(params: PaginationParams): Promise<PromoListResult> {
    return this.repo.findMany(params);
  }
}

export class CreatePromoUsecase {
  constructor(
    private readonly repo: PromoRepository,
    private readonly services: ServiceRepository,
    private readonly categories: CategoryRepository
  ) {}

  async execute(input: CreatePromoPayload): Promise<PromoRecord> {
    const name = input.name.trim();

    if (await this.repo.existsByName(name)) {
      throw new ConflictError(`A promo named "${name}" already exists`);
    }

    await this.assertTargetExists(input.targetType, input.targetRef);

    if (input.type === 'PERSENTASE' && input.value > 100) {
      throw new ValidationError('A PERSENTASE promo cannot exceed 100 percent.');
    }

    const record: CreatePromoInput = {
      name,
      type: input.type,
      value: input.value.toFixed(2),
      targetType: input.targetType,
      targetRef: input.targetRef.trim(),
      days: input.days ?? [],
      timeStart: input.timeStart ?? null,
      timeEnd: input.timeEnd ?? null,
      dateStart: input.dateStart ?? null,
      dateEnd: input.dateEnd ?? null,
      isActive: input.isActive ?? true,
    };

    return this.repo.create(record);
  }

  /**
   * A promo whose target no longer exists must be REFUSED at write time, not
   * discovered at the cash register. LAYANAN matches a service code;
   * KATEGORI matches a category NAME (the app types the display name).
   */
  private async assertTargetExists(targetType: PromoTargetType, targetRef: string): Promise<void> {
    const ref = targetRef.trim();

    if (targetType === 'LAYANAN') {
      // The service repository probes by id, not by code, so probe by code via
      // the repository's findMany filter — one page is enough to decide.
      const code = ref.toUpperCase();
      const found = await this.services.existsByCode(code);
      if (!found) {
        throw new ValidationError(
          `targetRef "${ref}" is not a known service code. A LAYANAN promo must point at an existing service.`
        );
      }
      return;
    }

    const found = await this.categories.existsByName(ref);
    if (!found) {
      throw new ValidationError(
        `targetRef "${ref}" is not a known category name. A KATEGORI promo must point at an existing category.`
      );
    }
  }
}

export class UpdatePromoUsecase {
  constructor(
    private readonly repo: PromoRepository,
    private readonly services: ServiceRepository,
    private readonly categories: CategoryRepository
  ) {}

  async execute(id: number, input: UpdatePromoPayload): Promise<PromoRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Promo');

    const { value: valueNumber, ...rest } = input;
    const next: UpdatePromoInput = { ...rest };
    // UpdatePromoInput carries the Decimal-string convention, while the zod
    // schema coerces the wire number — convert explicitly on the way in.
    if (valueNumber !== undefined) {
      next.value = valueNumber.toFixed(2);
    }

    if (next.name !== undefined) {
      const name = next.name.trim();
      if (name !== existing.name && (await this.repo.existsByName(name, id))) {
        throw new ConflictError(`A promo named "${name}" already exists`);
      }
      next.name = name;
    }

    // The MERGED target must still exist — a caller may flip either side of
    // the pair in one request, and the intermediate state may not dangle.
    const nextTargetType = next.targetType ?? existing.targetType;
    const nextTargetRef = (next.targetRef ?? existing.targetRef).trim();
    next.targetRef = nextTargetRef;

    if (
      next.targetType !== undefined ||
      (next.targetRef !== undefined && nextTargetRef !== existing.targetRef)
    ) {
      await this.assertTargetExists(nextTargetType, nextTargetRef);
    }

    // Re-cap PERSENTASE on the MERGED (type, value) pair — a caller may flip
    // the type to PERSENTASE without re-sending the value, or vice versa.
    const nextType = next.type ?? existing.type;
    const nextValue =
      next.value !== undefined ? Number(next.value) : Number(existing.value);
    if (nextType === 'PERSENTASE' && nextValue > 100) {
      throw new ValidationError('A PERSENTASE promo cannot exceed 100 percent.');
    }

    return this.repo.update(id, next);
  }

  private async assertTargetExists(targetType: PromoTargetType, targetRef: string): Promise<void> {
    const ref = targetRef.trim();

    if (targetType === 'LAYANAN') {
      const found = await this.services.existsByCode(ref.toUpperCase());
      if (!found) {
        throw new ValidationError(
          `targetRef "${ref}" is not a known service code. A LAYANAN promo must point at an existing service.`
        );
      }
      return;
    }

    const found = await this.categories.existsByName(ref);
    if (!found) {
      throw new ValidationError(
        `targetRef "${ref}" is not a known category name. A KATEGORI promo must point at an existing category.`
      );
    }
  }
}

export class SetPromoStatusUsecase {
  constructor(private readonly repo: PromoRepository) {}

  async execute(id: number, payload: PromoStatusPayload): Promise<PromoRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Promo');

    const status: PromoStatus = payload.status;
    return this.repo.setStatus(id, status);
  }
}
