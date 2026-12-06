/**
 * Restock arithmetic and line checks — pure, no Prisma, no Express.
 *
 * WHY THIS FILE IS SEPARATE
 *
 * A restock expense's `amount` is DERIVED, never accepted from the client. The
 * only thing standing between a delivery note and the general ledger is
 * `sum(quantity x unitCost)`, so that sum lives in one small function that a
 * unit test can hammer without a database. If it ever disagreed with the lines
 * stored in `expense_items`, the per-unit cost would be unprovable and the
 * stock ledger unauditable.
 *
 * Every amount is an integer-cent computation (`toCents` / `fromCents`) — a
 * float round-trip is how 20 x 7500 becomes 150000.00000000003.
 */
import { ValidationError } from '../../config/errors';
import { fromCents, isZeroMoney, toCents } from '../shared/money';

/** One line of a restock expense, as much as the amount builder needs. */
export interface RestockLine {
  quantity: number;
  unitCost: string;
}

/**
 * `sum(quantity x unitCost)` as a 2-decimal string.
 *
 * Throws when the total is zero: `expenses.amount` carries a `CHECK amount > 0`,
 * so a delivery of free samples is refused here with a readable message instead
 * of surfacing a raw database constraint error. A delivery fee or a rounding
 * difference is a separate OPERATIONAL expense — that is what `category` is for.
 */
export function computeRestockAmount(items: ReadonlyArray<RestockLine>): string {
  const totalCents = items.reduce(
    (total, item) => total + item.quantity * toCents(item.unitCost),
    0
  );
  const amount = fromCents(totalCents);

  if (isZeroMoney(amount)) {
    throw new ValidationError(
      'a restock expense must cost more than zero: every line has a unit cost of 0.00. ' +
        'Record a delivery fee or a free sample as a separate operational expense.'
    );
  }

  return amount;
}

/**
 * Reject a payload that names the same service twice.
 *
 * `expense_items` has a UNIQUE (expense_id, service_id) key, so a duplicate
 * would fail at INSERT with an opaque Prisma error — after the expense header
 * was already written. Naming the offending id up front is the difference
 * between a fixable 400 and a 500 the operator cannot act on.
 */
export function assertNoDuplicateServices(items: ReadonlyArray<{ serviceId: number }>): void {
  const seen = new Set<number>();

  for (const item of items) {
    if (seen.has(item.serviceId)) {
      throw new ValidationError(`duplicate serviceId ${item.serviceId} in items`);
    }
    seen.add(item.serviceId);
  }
}
