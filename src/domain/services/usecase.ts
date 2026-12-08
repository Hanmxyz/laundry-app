import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  ArchiveServiceResult,
  CreateServiceInput,
  ServiceListOptions,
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

/** GET /api/services — list. `branchVisibility` (a branch id) filters a
 * BRANCH-scoped caller down to GLOBAL rows + its OWN rows.
 *
 * `options.includeInactive` widens the list to every status; without it the
 * data layer returns active rows only, which is what a kasir screen wants. */
export class ListServicesUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  execute(
    params: PaginationParams,
    branchVisibility?: number,
    options?: ServiceListOptions
  ): Promise<ServiceListResult> {
    return this.repo.findMany(params, branchVisibility, options);
  }
}

/**
 * Who is writing. `GLOBAL` = the ALL/super caller (branch_id NULL, exactly the
 * pre-Phase-3C behaviour). `BRANCH` = a branch-scoped caller writing its OWN
 * private row — the branch id is FORCED to the caller's branch; a client body
 * can never choose it.
 */
export type ServiceWriteScope =
  | { kind: 'GLOBAL' }
  | { kind: 'BRANCH'; branchId: number };

export class CreateServiceUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  async execute(input: CreateServiceInput, scope: ServiceWriteScope): Promise<ServiceRecord> {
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

    // branchId comes from the SESSION scope, never from the payload — a body
    // value is silently overwritten, not trusted.
    return this.repo.create({ ...input, code, branchId: scope.kind === 'GLOBAL' ? null : scope.branchId });
  }
}

export class UpdateServiceUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  async execute(
    id: number,
    input: UpdateServiceInput,
    actorId?: number | null,
    scope: ServiceWriteScope = { kind: 'GLOBAL' }
  ): Promise<ServiceRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Service');

    // Phase 3C ownership: a BRANCH-scoped caller may only touch rows whose
    // branch_id equals ITS branch. A GLOBAL row (branch_id null) or another
    // branch's private row is central-office territory — 403 either way.
    if (scope.kind === 'BRANCH' && existing.branchId !== scope.branchId) {
      throw new ForbiddenError(
        'This service is not owned by your branch. Only the central office manages global or other branches\' services.'
      );
    }

    // An ARCHIVED row is deleted. Editing it would rewrite history that old nota
    // lines still resolve against, so the write is refused before it happens.
    if (existing.archivedAt !== null) {
      throw new ConflictError(
        `Service "${existing.name}" is archived (deleted) and can no longer be edited.`
      );
    }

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
 * PATCH /api/services/:id/status — the REVERSIBLE retirement path.
 *
 * The request body speaks ACTIVE/INACTIVE like every other catalogue family;
 * the repository maps that onto the `is_active` boolean. A retired row can be
 * brought back by flipping it the other way — unlike DELETE /:id, which is the
 * terminal archive.
 */
export class SetServiceStatusUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  async execute(id: number, status: ServiceStatus, scope: ServiceWriteScope = { kind: 'GLOBAL' }): Promise<ServiceRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Service');

    // Same Phase 3C ownership rule as PUT: a BRANCH-scoped caller may only
    // retire/reactivate its OWN rows.
    if (scope.kind === 'BRANCH' && existing.branchId !== scope.branchId) {
      throw new ForbiddenError(
        'This service is not owned by your branch. Only the central office manages global or other branches\' services.'
      );
    }

    // An ARCHIVED row must not be resurrected by flipping is_active: the archive
    // is terminal, and `archived_at` stays non-NULL whatever is_active says.
    if (existing.archivedAt !== null) {
      throw new ConflictError(
        `Service "${existing.name}" is archived (deleted); its status can no longer be changed.`
      );
    }

    return this.repo.setStatus(id, status);
  }
}

/**
 * DELETE /api/services/:id — SOFT DELETE (archive).
 *
 * No row is removed. Six foreign keys point at `services` (order_items,
 * branch_service_prices, price_histories, stock_movements, branch_stocks,
 * expense_items), all ON DELETE RESTRICT: a physical delete would fail with
 * MySQL 1451, and dropping those constraints to force it would orphan every
 * historical nota line. Setting `archived_at` instead makes the service vanish
 * from every picker and every sell path while old nota keep their line, their
 * name and their price.
 *
 * The archive is TERMINAL — there is no un-archive. That is why the stock guard
 * runs first: archiving a service that still holds goods on a shelf would leave
 * those units unmanaged, with no screen able to reach them.
 */
export class ArchiveServiceUsecase {
  constructor(private readonly repo: ServiceRepository) {}

  async execute(
    id: number,
    actorId: number | null,
    scope: ServiceWriteScope = { kind: 'GLOBAL' }
  ): Promise<ArchiveServiceResult> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Service');

    // Same Phase 3C ownership rule as every other write: a BRANCH-scoped caller
    // may only archive its OWN rows, never a global or another branch's row.
    if (scope.kind === 'BRANCH' && existing.branchId !== scope.branchId) {
      throw new ForbiddenError(
        'This service is not owned by your branch. Only the central office manages global or other branches\' services.'
      );
    }

    if (existing.archivedAt !== null) {
      throw new ConflictError(`Service "${existing.name}" is already archived.`);
    }

    // The guard MUST read the stock before the write, because archiving is
    // terminal: once the row is archived, the units still sitting in
    // branch_stocks would belong to a service no screen can show any more.
    const usage = await this.repo.usageOf(id);
    if (usage.stockOnHand > 0) {
      throw new ConflictError(
        `Service "${existing.name}" still holds ${usage.stockOnHand} unit(s) of stock. ` +
          'Record a stock adjustment to zero it first — archiving a service with goods on ' +
          'the shelf would leave that stock unmanaged.'
      );
    }

    return this.repo.archive(id, actorId);
  }
}
