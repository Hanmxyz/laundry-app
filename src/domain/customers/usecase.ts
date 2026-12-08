/**
 * Customer use cases — all business rules for the customer master data.
 *
 * NO PRISMA HERE. The repository is injected, so this file stays unit-testable
 * and the tenancy translation lives in exactly one place (the repository).
 *
 * The rules encoded below:
 *   * `code` is unique PER BRANCH (a duplicate inside one branch is a 409; the
 *     same code in another branch is perfectly fine);
 *   * a phone, when given, is normalised to canonical 08xx before it is stored;
 *   * a row outside the caller's scope is a 404 (never a 403);
 *   * there is no delete — retirement is a status flip.
 */
import { ConflictError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { freeSlotsOf } from '../loyalty/usecase';
import { LoyaltyRepository } from '../loyalty/repository';
import { LoadPromoRepository } from '../loadPromo/repository';
import { rewardsAvailableOf } from '../loadPromo/usecase';
import { normalizeIndonesianPhone } from '../shared/phone';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import {
  CreateCustomerInput,
  CustomerListResult,
  CustomerRecord,
  CustomerStatus,
  MembershipRetirement,
  UpdateCustomerInput,
} from './entity';
import { CustomerRepository } from './repository';

/** Shared by create and update: normalise, or refuse with a 400. */
function normalizePhoneOrThrow(phone: string | null | undefined): string | null {
  if (phone == null) return null;
  if (phone.trim() === '') return null;

  const normalized = normalizeIndonesianPhone(phone);
  if (normalized === null) {
    throw new ValidationError(
      'Phone must be a plausible Indonesian number: 08xx, 628xx or +628xx, 9-15 digits after normalisation'
    );
  }
  return normalized;
}

/** Codes are stored upper-case so `cust-001` and `CUST-001` are one code. */
function normalizeCodeOrThrow(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (normalized === '') throw new ValidationError('Customer code is required');
  return normalized;
}

export class ListCustomersUsecase {
  constructor(private readonly repository: CustomerRepository) {}

  async execute(params: PaginationParams, scope: Record<string, unknown>): Promise<CustomerListResult> {
    return this.repository.findScoped(params, scope);
  }
}

export class GetCustomerUsecase {
  constructor(private readonly repository: CustomerRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<CustomerRecord> {
    const row = await this.repository.findByIdScoped(id, scope);
    if (!row) throw new NotFoundError('Customer');
    return row;
  }
}

export class CreateCustomerUsecase {
  constructor(private readonly repository: CustomerRepository) {}

  /**
   * @param scope the SESSION-derived write scope. A BRANCH caller's own branch,
   *              or the branch a central-office caller selected with X-Branch-Id.
   *              A payload `branchId` never reaches this method — the zod schema
   *              refuses it before the handler is even reached.
   */
  async execute(payload: Omit<CreateCustomerInput, 'branchId'>, scope: WriteScope): Promise<CustomerRecord> {
    const branchId = requireWriteBranchId(scope, 'creating a customer');

    const baseInput = {
      branchId,
      name: payload.name.trim(),
      phone: normalizePhoneOrThrow(payload.phone),
      address: payload.address ?? null,
      notes: payload.notes ?? null,
      // Wave 11: the member flag defaults to false — registering alone does
      // not put a customer on the loyalty punch-card.
      isMember: payload.isMember === true,
    };

    // EXPLICIT code: the classic path — normalise, then refuse a per-branch
    // duplicate with a 409 before the write. `null` is NOT an explicit code: it
    // is the Android form saying "I left the field alone", so it falls through
    // to auto-generation below exactly like an absent key.
    if (payload.code != null) {
      const code = normalizeCodeOrThrow(payload.code);
      if (await this.repository.existsByCode(branchId, code)) {
        throw new ConflictError(`Customer code ${code} already exists in this branch`);
      }
      return this.repository.create({ ...baseInput, code });
    }

    // OMITTED code: the server mints the next free `CUST-<NNN>` for this
    // branch. Two devices may read the same MAX at once, so the create is
    // retried on the unique violation (P2002) — the same pattern as the
    // orderRepository becomeMember walk-in flow — re-generating the code on
    // every attempt.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = await this.repository.nextFreeCode(branchId);
      try {
        return await this.repository.create({ ...baseInput, code });
      } catch (err) {
        // On the LAST attempt the collision is re-thrown as the translated
        // conflict (the repository already maps P2002 to a 409); anything
        // that is not a unique violation is never swallowed.
        if (attempt === 4 || !(err instanceof ConflictError)) throw err;
      }
    }

    // Unreachable: the fifth attempt either returns or throws above.
    throw new ConflictError(
      'Could not allocate the next customer code: another device kept taking it. Try again.'
    );
  }
}

export class UpdateCustomerUsecase {
  constructor(private readonly repository: CustomerRepository) {}

  async execute(id: number, payload: UpdateCustomerInput, scope: WriteScope): Promise<CustomerRecord> {
    const branchId = requireWriteBranchId(scope, 'updating a customer');

    // Scoped lookup first: a row from another branch is a 404 and is never
    // touched. The branch of the EXISTING row is authoritative for the
    // uniqueness probe, so a code stays unique inside the branch that owns it.
    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Customer');

    const data: UpdateCustomerInput = {};

    if (payload.code != null) {
      const code = normalizeCodeOrThrow(payload.code);
      if (code !== existing.code && (await this.repository.existsByCode(existing.branchId, code, id))) {
        throw new ConflictError(`Customer code ${code} already exists in this branch`);
      }
      data.code = code;
    }
    if (payload.name !== undefined) data.name = payload.name.trim();
    if (payload.phone !== undefined) data.phone = normalizePhoneOrThrow(payload.phone);
    if (payload.address !== undefined) data.address = payload.address;
    if (payload.notes !== undefined) data.notes = payload.notes;
    if (payload.isMember !== undefined) data.isMember = payload.isMember;

    if (Object.keys(data).length === 0) {
      throw new ValidationError('At least one field must be supplied');
    }

    return this.repository.update(id, data);
  }
}

export class SetCustomerStatusUsecase {
  constructor(private readonly repository: CustomerRepository) {}

  async execute(id: number, status: CustomerStatus, scope: WriteScope): Promise<CustomerRecord> {
    const branchId = requireWriteBranchId(scope, 'changing a customer status');

    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Customer');

    return this.repository.setStatus(id, status);
  }
}

/**
 * DELETE /api/customers/:id/membership — drop the MEMBERSHIP, keep the customer.
 *
 * The row survives on purpose. `orders.customer_id` is ON DELETE RESTRICT, and
 * the nota's printed name is the `orders.customer_name` snapshot, so a real
 * delete is either refused by the FK or — with SET NULL — cuts the nota off
 * from the member it belongs to. Flipping `is_member` to 0 achieves what the
 * operator asked for (the person stops being a member) while every historical
 * nota still resolves its customer, and the CUST-<NNN> code stays reserved
 * instead of being reissued to a different person by the MAX(suffix) allocator.
 *
 * NOTHING IS ERASED. Loyalty slots and LOAD rewards are DERIVED from `orders`,
 * so they come back identical if the person is enrolled again — the probe that
 * shipped with this route demoted a member with 18 loads and 6 loyalty notas
 * and restored every counter byte-for-byte. What changes is REDEEMABILITY: a
 * non-member is refused at the till.
 *
 * That is exactly why the guard exists. Dropping the flag while a reward is
 * still redeemable takes something away from the customer with no warning, and
 * a mis-tap looks identical to a deliberate one. So the default answer is 409
 * with the counts spelled out, and `force=true` is the operator saying they
 * know. The guard only counts what can be redeemed TODAY: with the LOAD promo
 * switched off, a stored reward is not spendable, so it cannot be forfeited
 * either — and it reappears the moment the promo is turned back on, because
 * the counter is computed from orders and never stored.
 */
export class RetireMembershipUsecase {
  constructor(
    private readonly repository: CustomerRepository,
    private readonly loyalty: LoyaltyRepository,
    private readonly loadPromo: LoadPromoRepository
  ) {}

  async execute(
    id: number,
    scope: WriteScope,
    force: boolean
  ): Promise<MembershipRetirement> {
    const branchId = requireWriteBranchId(scope, 'removing a membership');

    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Customer');

    if (!existing.isMember) {
      throw new ConflictError(
        `Customer ${existing.code} (${existing.name}) is not a member — there is no membership to remove.`
      );
    }

    const promo = await this.loadPromo.getSettings();
    const loadCounters = await this.loadPromo.countersFor(id, branchId);
    // A switched-off promo cannot be redeemed, so it cannot be forfeited.
    const loadRewards = promo.isActive
      ? rewardsAvailableOf(
          loadCounters.totalLoads,
          loadCounters.rewardsUsed,
          promo.paidLoadsBefore
        )
      : 0;

    const loyalty = await this.loyalty.getSettings();
    const loyaltyCounters = await this.loyalty.countersFor(id, branchId);
    const loyaltyFreeSlots = freeSlotsOf(
      loyaltyCounters.qualifiedCount,
      loyalty.freeEvery,
      loyaltyCounters.freeUsedCount
    );

    if (!force && (loadRewards > 0 || loyaltyFreeSlots > 0)) {
      throw new ConflictError(
        `${existing.name} still holds ${loadRewards} unused LOAD reward(s) and ` +
          `${loyaltyFreeSlots} loyalty free nota(s). Redeem them first, or repeat ` +
          `with ?force=true to forfeit them.`
      );
    }

    const customer = await this.repository.update(id, { isMember: false });
    return { customer, forfeited: { loadRewards, loyaltyFreeSlots } };
  }
}
