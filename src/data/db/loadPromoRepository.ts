/**
 * Prisma implementation of the LOAD promo repository (Wave 13).
 *
 * Both counters come from the LEDGER, nothing is stored:
 *
 *   totalLoads  — SUM(order_items.qty) over the customer's LOAD lines in this
 *                 branch, on notas that are not CANCELLED;
 *   rewardsUsed — COUNT(order_items) carrying a LOAD reward LABEL on those same
 *                 notas (at most one reward per nota by rule, so counting rows
 *                 equals counting notas).
 *
 * Because both legs share the "not CANCELLED" predicate, an approved void drops
 * the nota out of BOTH counts at once: the reward returns by itself, with no
 * compensating write to forget.
 *
 * `order_items` does NOT snapshot the unit type (it snapshots `name` only), so
 * the LOAD filter has to join `services` — `service: { unitType: 'LOAD' }`. That
 * is also why a LOAD service retired later still counts: the row is filtered on
 * the service's CURRENT unit type, which is a property of the catalogue entry,
 * not of the sale.
 *
 * `countersForTx` takes a transaction client because Phase 2 must compute the
 * reward balance INSIDE the transaction that spends it; the interface method
 * `countersFor` is the plain (non-tx) facade for reads.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { LoadPromoCounters, LoadPromoSettingsView } from '../../domain/loadPromo/entity';
import { LoadPromoRepository } from '../../domain/loadPromo/repository';
import { toThousandths } from '../../domain/shared/money';

/**
 * The two counters, computed against whichever client (root or tx) is passed.
 *
 * `totalLoads` is an integer count of LOAD units — the promo is sold by the
 * load, so a fractional qty is not a thing this feature has to model (the order
 * write path refuses a fractional LOAD qty before it gets here).
 */
export async function loadPromoCounters(
  client: Prisma.TransactionClient | typeof prisma,
  customerId: number,
  branchId: number
): Promise<LoadPromoCounters> {
  // Shared scope: this customer's notas in this branch that still stand.
  const orderScope = {
    customerId,
    branchId,
    status: { not: 'CANCELLED' as const },
  };

  const [loadAggregate, rewardsUsed] = await Promise.all([
    client.orderItem.aggregate({
      where: {
        order: orderScope,
        service: { unitType: 'LOAD' },
      },
      _sum: { qty: true },
    }),
    // Counted by the LABEL, not by `discount_amount > 0`: since Phase 2 a line
    // can carry a catalogue promo discount without being a reward, and counting
    // those would silently consume the member's balance. `discount_label` is
    // written ONLY when a LOAD reward lands on the line, so it is the exact
    // marker of "this nota spent a reward". Not filtered on unit_type either:
    // the rule is "one reward per nota", and the label follows the reward.
    client.orderItem.count({
      where: {
        order: orderScope,
        discountLabel: { not: null },
      },
    }),
  ]);

  const summed = loadAggregate._sum.qty;
  // DECIMAL(10,3) on the wire: convert through integer thousandths so the sum
  // never becomes a binary float, then collapse to whole loads.
  const totalLoads = summed === null ? 0 : Math.round(toThousandths(summed.toString()) / 1000);

  return { totalLoads, rewardsUsed };
}

export class PrismaLoadPromoRepository implements LoadPromoRepository {
  async getSettings(): Promise<{
    isActive: boolean;
    paidLoadsBefore: number;
    rewardAmount: string;
  }> {
    const row = await prisma.loadPromoSettings.findUnique({ where: { id: 1 } });
    // Seeded by the migration — missing means it was not applied, which is a
    // deployment bug worth a loud failure rather than a silent default.
    if (!row) {
      throw new Error(
        'load_promo_settings singleton row is missing — apply migration 20261208150000_load_promo.'
      );
    }
    return {
      isActive: row.isActive,
      paidLoadsBefore: row.paidLoadsBefore,
      rewardAmount: row.rewardAmount.toFixed(2),
    };
  }

  async getSettingsView(): Promise<LoadPromoSettingsView> {
    const row = await prisma.loadPromoSettings.findUnique({ where: { id: 1 } });
    if (!row) {
      throw new Error(
        'load_promo_settings singleton row is missing — apply migration 20261208150000_load_promo.'
      );
    }
    return {
      id: row.id,
      isActive: row.isActive,
      paidLoadsBefore: row.paidLoadsBefore,
      rewardAmount: row.rewardAmount.toFixed(2),
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy,
    };
  }

  async updateSettings(
    payload: {
      isActive?: boolean;
      paidLoadsBefore?: number;
      rewardAmount?: string;
    },
    updatedBy: number | null
  ): Promise<void> {
    await prisma.loadPromoSettings.update({
      where: { id: 1 },
      data: {
        // Only the keys the caller sent are written: an absent key must never
        // reset the policy to a default the operator did not choose.
        ...(payload.isActive !== undefined ? { isActive: payload.isActive } : {}),
        ...(payload.paidLoadsBefore !== undefined ? { paidLoadsBefore: payload.paidLoadsBefore } : {}),
        ...(payload.rewardAmount !== undefined
          ? { rewardAmount: new Prisma.Decimal(payload.rewardAmount) }
          : {}),
        updatedBy,
      },
    });
  }

  async countersFor(customerId: number, branchId: number): Promise<LoadPromoCounters> {
    return loadPromoCounters(prisma, customerId, branchId);
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const loadPromoRepository = new PrismaLoadPromoRepository();
