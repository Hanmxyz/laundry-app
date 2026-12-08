import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  ArchiveServiceResult,
  CreateServiceInput,
  CreateServiceResult,
  InitialStockLine,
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
 * THE single derivation rule (Wave 5, option 1): stock tracking is a FACT of
 * the category, not a client choice. A category-ITEM service (soap/softener
 * shelf goods) is ALWAYS tracked; every other category is NEVER tracked. With
 * one source of truth an ITEM row can never again be born silently untracked.
 */
export function deriveTracksStock(category: string): boolean {
  return category === 'ITEM';
}

/**
 * A NEGATIVE price (or a non-finite one) is refused HERE as well as in the zod
 * schema. The schema is the client-facing contract; this is the invariant.
 *
 * Zero is deliberately allowed: a free service is a real catalogue line (a
 * complimentary add-on, an item bundled into a package), and the nota maths
 * already handles a 0-priced line — the `useFree` path prices every line at 0.
 */
function assertNonNegativePrice(price: number): void {
  if (!Number.isFinite(price) || price < 0) {
    throw new ValidationError('Service price cannot be negative');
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

  async execute(input: CreateServiceInput, scope: ServiceWriteScope): Promise<CreateServiceResult> {
    const code = normalizeServiceCode(input.code);

    assertNonNegativePrice(input.price);

    if (await this.repo.existsByCode(code)) {
      throw new ConflictError(`Service code "${code}" is already in use`);
    }

    // branchId comes from the SESSION scope, never from the payload — a body
    // value is silently overwritten, not trusted.
    const branchId = scope.kind === 'GLOBAL' ? null : scope.branchId;

    // tracksStock is DERIVED from the category — one source of truth. The
    // zod schema already refuses a client that sends the key explicitly.
    const tracksStock = deriveTracksStock(input.category);

    // Opening stock (initialStock) is a category-ITEM concept, same rule as
    // minStock. The schema already refused it for other categories; this is
    // the invariant restated at the domain boundary.
    const initialStock = input.initialStock ?? [];
    if (initialStock.length > 0 && input.category !== 'ITEM') {
      throw new ValidationError(
        'initialStock is only allowed for category ITEM (soap/softener and other shelf goods).'
      );
    }

    // Phase 3C branch rule applied to the seed lines too: a BRANCH-scoped
    // caller may only seed its OWN branch; an ALL/scope caller may name any
    // branch. An unknown branch is a 400 naming it — and the whole create
    // rolls back inside the repository transaction, so no orphan service.
    for (const line of initialStock) {
      if (scope.kind === 'BRANCH' && line.branchId !== scope.branchId) {
        throw new ForbiddenError(
          `initialStock for branch ${line.branchId} is outside your branch. ` +
            'A branch-scoped caller may only seed its own branch.'
        );
      }
      const branch = await this.repo.findBranchById(line.branchId);
      if (!branch) {
        throw new ValidationError(
          `initialStock names branch ${line.branchId}, which does not exist.`
        );
      }
    }

    return this.repo.create({
      ...input,
      code,
      branchId,
      tracksStock,
      // Empty array means "absent" — no seed lines reach the repository.
      initialStock: initialStock.length > 0 ? initialStock : undefined,
    });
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

    if (next.price !== undefined) assertNonNegativePrice(next.price);

    // tracksStock is DERIVED, never accepted: when the category moves, the
    // flag moves with it. Evaluated against the MERGED row so a category flip
    // in either direction lands with the correct derived value in ONE write —
    // there is no flip-dance any more, because there is one source of truth.
    const nextCategory = next.category ?? existing.category;
    next.tracksStock = deriveTracksStock(nextCategory);

    // A service that stops being ITEM stops tracking stock, so its reorder
    // threshold is no longer meaningful — reset it rather than leave a stale
    // number the stock screens can never reach again.
    if (nextCategory !== 'ITEM' && next.minStock === undefined) {
      next.minStock = 0;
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
