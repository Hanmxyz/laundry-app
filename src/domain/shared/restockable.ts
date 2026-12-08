/**
 * The one rule both stock-in paths share: which services a branch is allowed to
 * put on its shelf.
 *
 * Two endpoints raise a branch counter, and they must agree exactly or the
 * catalogue becomes a place where one path accepts an id the other rejects:
 *
 *   * `POST /api/expenses` with `kind: RESTOCK` — stock arrived and the branch
 *     paid for it (movement `PURCHASE`, plus an expense header).
 *   * `POST /api/branch-stocks/restock` — stock arrived and the branch paid
 *     nothing (movement `TRANSFER_IN`, no money).
 *
 * The money differs; the shelf does not. So the id lookup and the four rejection
 * reasons live here instead of being copy-pasted into both usecases, where they
 * would drift the first time someone loosens one side.
 *
 * THE RULE: a line must name a service that is
 *   1. visible to this branch — GLOBAL (`branch_id NULL`) or its own private row,
 *   2. stock-tracked — a service with no shelf has nothing to raise,
 *   3. ACTIVE — an archived service can no longer be sold or stocked.
 */

import { ValidationError } from '../../config/errors';

/** The columns the rule needs. Structurally matches both repository lookups. */
export interface RestockableService {
  id: number;
  code: string;
  name: string;
  unitType: string;
  tracksStock: boolean;
  isActive: boolean;
  branchId: number | null;
}

/**
 * Throw a `ValidationError` for the first line that may not be restocked.
 *
 * Takes the resolved rows and the ids that were asked for, so a service that did
 * not resolve at all (unknown id, or another branch's private row) is reported by
 * id rather than silently skipped.
 *
 * `branchId` is re-checked even though the repository already filters to
 * global + own rows: defence in depth costs one comparison and stops a future
 * unfiltered lookup from turning this into a cross-tenant write.
 */
export function assertRestockableServices(
  services: readonly RestockableService[],
  serviceIds: readonly number[],
  branchId: number
): void {
  const byId = new Map<number, RestockableService>(services.map((service) => [service.id, service]));

  for (const serviceId of serviceIds) {
    const service = byId.get(serviceId);

    if (!service) {
      throw new ValidationError(
        `serviceId ${serviceId} is not available in this branch: no such service, ` +
          'or it belongs to another branch.'
      );
    }
    if (!service.tracksStock) {
      throw new ValidationError(
        `serviceId ${serviceId} (${service.code} ${service.name}) does not track stock, ` +
          'so it cannot be restocked.'
      );
    }
    if (!service.isActive) {
      throw new ValidationError(
        `serviceId ${serviceId} (${service.code} ${service.name}) is inactive and cannot be restocked.`
      );
    }
    if (service.branchId !== null && service.branchId !== branchId) {
      throw new ValidationError(
        `serviceId ${serviceId} (${service.code} ${service.name}) belongs to another branch.`
      );
    }
  }
}

/**
 * Reject a payload that names the same service twice.
 *
 * A duplicate is refused rather than summed: two lines for one service would
 * write two movements against a counter the caller believed was a single
 * decision, and "20 + 5" is impossible to audit as one receipt.
 */
export function assertNoDuplicateServiceLines(
  items: readonly { serviceId: number }[]
): void {
  const seen = new Set<number>();
  for (const item of items) {
    if (seen.has(item.serviceId)) {
      throw new ValidationError(`duplicate serviceId ${item.serviceId} in items`);
    }
    seen.add(item.serviceId);
  }
}
