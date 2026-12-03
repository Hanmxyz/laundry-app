/**
 * Prisma implementation of the loyalty repository (Wave 7).
 *
 * Both counters are two COUNT queries — nothing is stored, so an approved
 * void returns a free slot by itself (the order flips to CANCELLED and drops
 * out of the consumed count) and a cancelled nota never earned a stamp
 * either.
 *
 * `countersForTx` takes a transaction client because order create must
 * compute the slot balance INSIDE the transaction that consumes it; the
 * interface method `countersFor` is the plain (non-tx) facade for reads.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { LoyaltyCounters, LoyaltySettingsView } from '../../domain/loyalty/entity';
import { LoyaltyRepository } from '../../domain/loyalty/repository';

/**
 * The two counters, computed against whichever client (root or tx) is passed.
 *
 * Qualified: the customer's own notas that are paid in full, picked up, and
 * were not themselves redeemed — a free nota does not earn the next stamp.
 * Consumed: free notas that are not cancelled.
 */
export async function loyaltyCounters(
  client: Prisma.TransactionClient | typeof prisma,
  customerId: number,
  branchId: number
): Promise<LoyaltyCounters> {
  // Same customer-scoped predicate twice, only the `isFree` leg differs.
  // Wave 11: qualified stamps accrue ONLY for MEMBERS (customers.is_member = 1).
  // The relation filter keeps it inside the same two count() calls, so the
  // read path and the order-create slot balance agree by construction.
  // freeUsedCount stays un-gated: a redeemed slot is consumed regardless.
  const scope = {
    customerId,
    branchId,
    status: 'PICKED_UP' as const,
    bbAmount: 0,
    customer: { isMember: true },
  };

  const [qualifiedCount, freeUsedCount] = await Promise.all([
    client.order.count({ where: { ...scope, isFree: false } }),
    client.order.count({ where: { customerId, branchId, isFree: true, status: { not: 'CANCELLED' } } }),
  ]);

  return { qualifiedCount, freeUsedCount };
}

export class PrismaLoyaltyRepository implements LoyaltyRepository {
  async getSettings(): Promise<{ freeEvery: number }> {
    const row = await prisma.loyaltySettings.findUnique({ where: { id: 1 } });
    // Seeded by the migration's apply script — missing means the migration
    // was not applied, which is a deployment bug worth a loud failure.
    if (!row) throw new Error('loyalty_settings singleton row is missing — apply migration 20261201120000_loyalty_free.');
    return { freeEvery: row.freeEvery };
  }

  async getSettingsView(): Promise<LoyaltySettingsView> {
    const row = await prisma.loyaltySettings.findUnique({ where: { id: 1 } });
    if (!row) throw new Error('loyalty_settings singleton row is missing — apply migration 20261201120000_loyalty_free.');
    return {
      id: row.id,
      freeEvery: row.freeEvery,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy,
    };
  }

  async setFreeEvery(freeEvery: number, updatedBy: number | null): Promise<void> {
    await prisma.loyaltySettings.update({
      where: { id: 1 },
      data: { freeEvery, updatedBy },
    });
  }

  async countersFor(customerId: number, branchId: number): Promise<LoyaltyCounters> {
    return loyaltyCounters(prisma, customerId, branchId);
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const loyaltyRepository = new PrismaLoyaltyRepository();
